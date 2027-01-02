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
  apiJson,
  type HostEvent,
  pageConfig,
  subscribeEvents,
} from "./common.ts";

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
    () => (globalThis.crypto?.randomUUID?.() ??
      `client-${Math.random().toString(36).slice(2)}`),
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
  const mountedRef = useRef(true);
  const pendingRef = useRef<Sheet[] | null>(null);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const savingRef = useRef(false);
  const flushRef = useRef<() => Promise<void>>(async () => {});
  const workbookRef = useRef<WorkbookInstance | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await apiJson<
        { version: number; sheets: Sheet[]; meta: { title: string } }
      >(
        token,
        `/api/artifacts/${encodeURIComponent(artifact.id)}/sheet`,
      );
      if (!mountedRef.current) return;
      versionRef.current = data.version;
      setSheets(data.sheets);
      setReloadKey((key) => key + 1);
      setLoadError(null);
      if (data.meta?.title) setTitle(data.meta.title);
    } catch (error) {
      if (!mountedRef.current) return;
      setLoadError((error as Error).message);
    }
  }, [token, artifact.id]);

  flushRef.current = async () => {
    if (savingRef.current) return;
    const snapshot = pendingRef.current;
    if (!snapshot) return;
    pendingRef.current = null;
    savingRef.current = true;
    setSaving(true);
    try {
      const result = await apiJson<{ version: number; changed: boolean }>(
        token,
        `/api/artifacts/${encodeURIComponent(artifact.id)}/sheet`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sheets: snapshot, clientId }),
        },
      );
      versionRef.current = result.version;
      setSaveError(null);
    } catch (error) {
      setSaveError((error as Error).message);
      setNotice("保存できませんでした。再接続後に再度編集してください。");
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
      if (pendingRef.current) void flushRef.current();
    }
  };

  const scheduleSave = useCallback((data: any[]) => {
    pendingRef.current = data as Sheet[];
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void flushRef.current();
    }, 300);
  }, []);

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    mountedRef.current = true;
    void load();
    let hadDisconnect = false;
    const stop = subscribeEvents(
      token,
      (event: HostEvent) => {
        if (event.type === "sheet" && event.artifactId === artifact.id) {
          if (
            event.clientId !== clientId && event.version !== versionRef.current
          ) {
            void loadRef.current();
          }
          return;
        }
        if (
          event.type === "artifact.updated" && event.artifact.id === artifact.id
        ) {
          if (typeof event.artifact.title === "string") {
            setTitle(event.artifact.title);
          }
          return;
        }
        if (event.type === "artifact.deleted" && event.id === artifact.id) {
          setLoadError("この artifact は削除されました。");
        }
      },
      (ok) => {
        if (!mountedRef.current) return;
        setConnected(ok);
        if (!ok) {
          hadDisconnect = true;
        } else if (hadDisconnect) {
          hadDisconnect = false;
          void loadRef.current();
        }
      },
    );
    return () => {
      mountedRef.current = false;
      stop();
      window.clearTimeout(saveTimerRef.current);
    };
  }, [token, artifact.id, clientId]);

  const inputSheets = useMemo(() => (sheets ? toFortuneInput(sheets) : []), [
    sheets,
  ]);

  const importFile = async (file: File) => {
    setImporting(true);
    setNotice(null);
    try {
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
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        setNotice(result.warnings.join(" / "));
      }
      await load();
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const exportSheet = async (format: "xlsx" | "csv" | "tsv") => {
    setNotice(null);
    try {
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
      setNotice((error as Error).message);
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
