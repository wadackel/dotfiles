/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { Workbook, type WorkbookInstance } from "@fortune-sheet/react";
import "@fortune-sheet/react/dist/index.css";
import "./sheet.css";
import {
  api,
  ApiError,
  apiJson,
  type HostEvent,
  pageConfig,
  subscribeEvents,
} from "./common.ts";
import { installHtmlSanitizer } from "./sanitize.ts";

installHtmlSanitizer();

type Cell = Record<string, any>;
type SheetData = (Cell | null)[][];
interface Sheet {
  id: string;
  name: string;
  order: number;
  data: SheetData;
  config?: Record<string, any>;
  [key: string]: any;
}

interface SheetPageConfig {
  page: "sheet";
  token: string;
  artifact: { id: string; title: string; kind: "sheet"; version: number };
}

function cellEditorActive(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  return active.id === "luckysheet-rich-text-editor" ||
    active.closest(".luckysheet-input-box") !== null;
}

function friendlyImportError(message: string): string {
  if (/Unable to (read|parse) XLSX/i.test(message)) {
    return "XLSX ファイルを読み込めませんでした。ファイルが壊れているか、対応していない形式です。";
  }
  if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
    return "接続できませんでした。artifact ホストが起動しているか確認してください。";
  }
  return message;
}

function friendlyExportError(message: string): string {
  if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
    return "書き出しに失敗しました。接続を確認してください。";
  }
  return message;
}

function toFortuneInput(sheets: Sheet[]): any[] {
  return sheets.map((sheet) => {
    const { data, celldata: _celldata, ...rest } = sheet;
    const celldata: { r: number; c: number; v: any }[] = [];
    if (Array.isArray(data)) {
      for (let r = 0; r < data.length; r++) {
        const row = data[r];
        if (!row) continue;
        for (let c = 0; c < row.length; c++) {
          const cell = row[c];
          if (cell) celldata.push({ r, c, v: cell });
        }
      }
    }
    return {
      ...rest,
      celldata,
      luckysheet_select_save: rest.luckysheet_select_save ?? [{
        row: [0, 0],
        column: [0, 0],
        row_focus: 0,
        column_focus: 0,
      }],
    };
  });
}

function SheetApp({ config }: { config: SheetPageConfig }) {
  const { token } = config;
  const artifact = config.artifact;
  const clientId = useMemo(
    () =>
      globalThis.crypto?.randomUUID?.() ??
        `client-${Math.random().toString(36).slice(2)}`,
    [],
  );
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [connected, setConnected] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [title, setTitle] = useState(artifact.title);

  const versionRef = useRef(artifact.version);
  const remoteVersionRef = useRef(artifact.version);
  const mountedRef = useRef(true);
  const baseRef = useRef<{ version: number; sheets: Sheet[] } | null>(null);
  const pendingRef = useRef<Sheet[] | null>(null);
  const importingRef = useRef(false);
  const loadingRef = useRef(false);
  const reloadNeededRef = useRef(false);
  const ignoreInitialChangeRef = useRef(false);
  const editWaitTimerRef = useRef<number | undefined>(undefined);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const retryTimerRef = useRef<number | undefined>(undefined);
  const retryDelayRef = useRef(500);
  const networkFailedRef = useRef(false);
  const savingRef = useRef(false);
  const savePromiseRef = useRef<Promise<void> | null>(null);
  const flushRef = useRef<() => Promise<void>>(async () => {});
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const workbookRef = useRef<WorkbookInstance | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const clearRetry = () => {
    if (retryTimerRef.current !== undefined) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    }
  };
  const scheduleRetry = () => {
    if (retryTimerRef.current !== undefined) return;
    const delay = retryDelayRef.current;
    retryDelayRef.current = Math.min(delay * 2, 3000);
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = undefined;
      if (!importingRef.current && pendingRef.current) {
        void flushRef.current();
      }
    }, delay);
  };
  const markReachable = () => {
    if (!networkFailedRef.current) return;
    networkFailedRef.current = false;
    if (mountedRef.current) setConnected(true);
  };
  const markDeleted = () => {
    window.clearTimeout(saveTimerRef.current);
    if (editWaitTimerRef.current !== undefined) {
      window.clearTimeout(editWaitTimerRef.current);
      editWaitTimerRef.current = undefined;
    }
    clearRetry();
    pendingRef.current = null;
    if (mountedRef.current) {
      setSheets(null);
      setSaveError(null);
      setNotice(null);
      setLoadError("この artifact は削除されました。");
    }
  };

  const load = useCallback(async () => {
    if (cellEditorActive()) {
      reloadNeededRef.current = true;
      const waitForEditor = () => {
        if (editWaitTimerRef.current !== undefined) return;
        editWaitTimerRef.current = window.setTimeout(() => {
          editWaitTimerRef.current = undefined;
          if (!mountedRef.current) return;
          if (cellEditorActive()) {
            reloadNeededRef.current = true;
            waitForEditor();
            return;
          }
          if (reloadNeededRef.current) void loadRef.current();
        }, 150);
      };
      waitForEditor();
      return;
    }
    if (loadingRef.current) {
      reloadNeededRef.current = true;
      return;
    }
    if (savingRef.current || pendingRef.current || importingRef.current) {
      reloadNeededRef.current = true;
      return;
    }
    loadingRef.current = true;
    reloadNeededRef.current = false;
    let succeeded = false;
    try {
      const data = await apiJson<
        { version: number; sheets: Sheet[]; meta: { title: string } }
      >(
        token,
        `/api/artifacts/${encodeURIComponent(artifact.id)}/sheet`,
      );
      if (!mountedRef.current) return;
      if (
        savingRef.current || pendingRef.current || importingRef.current ||
        data.version < remoteVersionRef.current
      ) {
        reloadNeededRef.current = true;
        succeeded = true;
        return;
      }
      window.clearTimeout(saveTimerRef.current);
      clearRetry();
      retryDelayRef.current = 500;
      pendingRef.current = null;
      versionRef.current = data.version;
      remoteVersionRef.current = Math.max(
        remoteVersionRef.current,
        data.version,
      );
      markReachable();
      baseRef.current = {
        version: data.version,
        sheets: structuredClone(data.sheets),
      };
      ignoreInitialChangeRef.current = true;
      setSheets(data.sheets);
      setReloadKey((key) => key + 1);
      setLoadError(null);
      setSaveError(null);
      reloadNeededRef.current = false;
      succeeded = true;
      if (data.meta?.title) {
        setTitle(data.meta.title);
        document.title = data.meta.title;
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 404) {
        markDeleted();
      } else {
        setLoadError((error as Error).message);
      }
    } finally {
      loadingRef.current = false;
      if (
        succeeded && reloadNeededRef.current && mountedRef.current &&
        !savingRef.current && !pendingRef.current && !importingRef.current
      ) {
        queueMicrotask(() => void loadRef.current());
      }
    }
  }, [token, artifact.id]);
  loadRef.current = load;

  flushRef.current = async () => {
    if (savingRef.current) {
      await savePromiseRef.current;
      return;
    }
    if (!pendingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    const run = (async () => {
      try {
        for (;;) {
          const snapshot = pendingRef.current;
          if (!snapshot) break;
          pendingRef.current = null;
          window.clearTimeout(saveTimerRef.current);
          const base = baseRef.current;
          try {
            const result = await apiJson<
              {
                version: number;
                changed: boolean;
                merged?: boolean;
                rewritten?: boolean;
                sheets?: Sheet[];
              }
            >(
              token,
              `/api/artifacts/${encodeURIComponent(artifact.id)}/sheet`,
              {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  sheets: snapshot,
                  clientId,
                  baseVersion: base?.version,
                  baseSheets: base?.sheets,
                }),
              },
            );
            versionRef.current = result.version;
            remoteVersionRef.current = Math.max(
              remoteVersionRef.current,
              result.version,
            );
            retryDelayRef.current = 500;
            clearRetry();
            markReachable();
            const hasPending = pendingRef.current !== null;
            if (
              (result.merged || result.rewritten) &&
              Array.isArray(result.sheets)
            ) {
              if (!hasPending) {
                baseRef.current = {
                  version: result.version,
                  sheets: structuredClone(result.sheets),
                };
                ignoreInitialChangeRef.current = true;
                if (mountedRef.current) {
                  setSheets(result.sheets);
                  setReloadKey((key) => key + 1);
                }
                if (remoteVersionRef.current <= result.version) {
                  reloadNeededRef.current = false;
                }
              }
            } else {
              baseRef.current = {
                version: result.version,
                sheets: structuredClone(snapshot),
              };
            }
            if (mountedRef.current) {
              setSaveError(null);
              setNotice(null);
            }
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) {
              markDeleted();
              break;
            }
            if (!pendingRef.current) pendingRef.current = snapshot;
            const retryable = !(error instanceof ApiError) ||
              error.status >= 500;
            if (!(error instanceof ApiError)) {
              networkFailedRef.current = true;
              if (mountedRef.current) setConnected(false);
            }
            if (retryable) scheduleRetry();
            if (mountedRef.current) {
              setSaveError((error as Error).message);
              setNotice(
                retryable
                  ? "保存できませんでした。接続が戻ると再試行します。"
                  : "保存できませんでした。",
              );
            }
            break;
          }
        }
      } finally {
        savingRef.current = false;
        savePromiseRef.current = null;
        if (mountedRef.current) setSaving(false);
        if (
          mountedRef.current && !pendingRef.current &&
          !importingRef.current && reloadNeededRef.current
        ) {
          queueMicrotask(() => void loadRef.current());
        }
      }
    })();
    savePromiseRef.current = run;
    await run;
  };

  const scheduleSave = useCallback((data: any[]) => {
    // FortuneSheet fires onChange once while hydrating the initial workbook.
    // Ignoring that hydration call avoids an unnecessary (and for large
    // workbooks, oversized) autosave before the user edits anything.
    if (ignoreInitialChangeRef.current) {
      ignoreInitialChangeRef.current = false;
      return;
    }
    if (importingRef.current) {
      pendingRef.current = data as Sheet[];
      window.clearTimeout(saveTimerRef.current);
      return;
    }
    pendingRef.current = data as Sheet[];
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void flushRef.current();
    }, 300);
  }, []);

  const flushNow = async () => {
    window.clearTimeout(saveTimerRef.current);
    for (;;) {
      if (savingRef.current) {
        await (savePromiseRef.current ?? Promise.resolve());
        continue;
      }
      if (!pendingRef.current) break;
      await flushRef.current();
      if (pendingRef.current) break;
    }
    if (pendingRef.current || savingRef.current) {
      throw new Error(
        "保存できていない変更があるため書き出せません。保存エラーを確認してください。",
      );
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void load();
    let hadDisconnect = false;
    const onOnline = () => {
      retryDelayRef.current = 500;
      clearRetry();
      if (pendingRef.current && !importingRef.current) {
        void flushRef.current();
      }
    };
    window.addEventListener("online", onOnline);
    const stop = subscribeEvents(
      token,
      (event: HostEvent) => {
        if (event.type === "sheet" && event.artifactId === artifact.id) {
          if (event.clientId !== clientId) {
            remoteVersionRef.current = Math.max(
              remoteVersionRef.current,
              event.version,
            );
            if (event.version > versionRef.current) {
              reloadNeededRef.current = true;
              void loadRef.current();
            }
          }
          return;
        }
        if (
          event.type === "artifact.updated" && event.artifact.id === artifact.id
        ) {
          if (typeof event.artifact.title === "string") {
            setTitle(event.artifact.title);
            document.title = event.artifact.title;
          }
          return;
        }
        if (
          event.type === "artifact.deleted" && event.id === artifact.id
        ) {
          markDeleted();
        }
      },
      (ok) => {
        if (!mountedRef.current) return;
        setConnected(ok);
        if (!ok) {
          hadDisconnect = true;
        } else if (hadDisconnect) {
          hadDisconnect = false;
          void (async () => {
            if (savingRef.current) await savePromiseRef.current;
            if (pendingRef.current) await flushRef.current();
            if (!pendingRef.current) {
              reloadNeededRef.current = true;
              void loadRef.current();
            }
          })();
        }
      },
    );
    return () => {
      mountedRef.current = false;
      stop();
      window.removeEventListener("online", onOnline);
      window.clearTimeout(saveTimerRef.current);
      if (editWaitTimerRef.current !== undefined) {
        window.clearTimeout(editWaitTimerRef.current);
        editWaitTimerRef.current = undefined;
      }
      clearRetry();
    };
  }, [token, artifact.id, clientId]);

  const inputSheets = useMemo(
    () => (sheets ? toFortuneInput(sheets) : []),
    [sheets],
  );

  const importFile = async (file: File) => {
    importingRef.current = true;
    setImporting(true);
    setNotice(null);
    let pendingBeforeImport: Sheet[] | null = null;
    try {
      window.clearTimeout(saveTimerRef.current);
      clearRetry();
      retryDelayRef.current = 500;
      if (savingRef.current) {
        await (savePromiseRef.current ?? Promise.resolve());
      }
      pendingBeforeImport = pendingRef.current;
      pendingRef.current = null;
      const res = await api(
        token,
        `/api/artifacts/${
          encodeURIComponent(artifact.id)
        }/sheet/import?filename=${encodeURIComponent(file.name)}`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: await file.arrayBuffer(),
        },
      );
      if (!res.ok) {
        let message = `インポートに失敗しました (${res.status})`;
        try {
          const payload = await res.json();
          if (payload && typeof payload.error === "string") {
            message = payload.error;
          }
        } catch {
          // Keep the status message above.
        }
        throw new Error(message);
      }
      const result = (await res.json()) as {
        version: number;
        warnings?: string[];
      };
      pendingRef.current = null;
      importingRef.current = false;
      remoteVersionRef.current = Math.max(
        remoteVersionRef.current,
        result.version,
      );
      reloadNeededRef.current = true;
      await loadRef.current();
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        setNotice(result.warnings.join(" / "));
      }
    } catch (error) {
      if (!pendingRef.current && pendingBeforeImport) {
        pendingRef.current = pendingBeforeImport;
      }
      setNotice(friendlyImportError((error as Error).message));
    } finally {
      importingRef.current = false;
      setImporting(false);
      if (pendingRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => {
          void flushRef.current();
        }, 300);
      }
    }
  };

  const exportSheet = async (format: "xlsx" | "csv" | "tsv") => {
    setNotice(null);
    try {
      await flushNow();
      let sheetName: string | undefined;
      if (format !== "xlsx") {
        const current = (workbookRef.current as any)?.getSheet?.();
        if (current?.name) sheetName = current.name;
      }
      const query = new URLSearchParams({ format });
      if (sheetName) query.set("sheet", sheetName);
      const res = await api(
        token,
        `/api/artifacts/${
          encodeURIComponent(artifact.id)
        }/sheet/export?${query.toString()}`,
      );
      if (!res.ok) {
        let message = `書き出しに失敗しました (${res.status})`;
        try {
          const payload = await res.json();
          if (payload && typeof payload.error === "string") {
            message = payload.error;
          }
        } catch {
          // Keep the status message above.
        }
        throw new Error(message);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${
        title.replace(/[\\/:*?"<>|]/g, "_") || "sheet"
      }.${format}`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (error) {
      setNotice(friendlyExportError((error as Error).message));
    }
  };

  if (loadError && !sheets) {
    return (
      <div className="sheet-error-page">
        <h1>シートを開けません</h1>
        <p>{loadError}</p>
        <a href="/">ライブラリへ戻る</a>
      </div>
    );
  }

  const statusText = !connected
    ? "再接続中…"
    : saving
    ? "保存中…"
    : saveError
    ? "保存エラー"
    : "保存済み";

  return (
    <div className="sheet-app">
      <header className="sheet-header">
        <a className="sheet-back" href="/" aria-label="ライブラリへ戻る">
          ← 一覧
        </a>
        <h1 className="sheet-title">{title}</h1>
        <span
          className={`sheet-status${connected ? "" : " offline"}${
            saveError ? " error" : ""
          }`}
        >
          {statusText}
        </span>
        <div className="sheet-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.csv,.tsv"
            className="sheet-file-input"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void importFile(file);
            }}
          />
          <button
            type="button"
            className="sheet-button"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            {importing ? "取込中…" : "インポート"}
          </button>
          <button
            type="button"
            className="sheet-button"
            onClick={() => void exportSheet("xlsx")}
          >
            XLSX
          </button>
          <button
            type="button"
            className="sheet-button"
            onClick={() => void exportSheet("csv")}
          >
            CSV
          </button>
        </div>
      </header>
      {notice && (
        <div className="sheet-notice" role="status">
          <span>{notice}</span>
          <button
            type="button"
            aria-label="閉じる"
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      )}
      {saveError && (
        <div className="sheet-notice error" role="alert">{saveError}</div>
      )}
      <main className="sheet-stage">
        {!sheets && !loadError && <p className="sheet-loading">読み込み中…</p>}
        {sheets && (
          <div className="sheet-workbook">
            <Workbook
              key={reloadKey}
              ref={workbookRef}
              data={inputSheets}
              onChange={scheduleSave}
            />
          </div>
        )}
      </main>
      {!connected && (
        <div className="sheet-connection" role="status">再接続中…</div>
      )}
    </div>
  );
}

function main(): void {
  const raw = pageConfig();
  if (raw.page !== "sheet" || !raw.token || !raw.artifact) {
    throw new Error("Missing sheet page configuration");
  }
  const config = raw as SheetPageConfig;
  createRoot(document.getElementById("root")!).render(
    <SheetApp config={config} />,
  );
}

main();
