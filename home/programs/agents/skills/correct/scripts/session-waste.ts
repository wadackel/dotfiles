#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// Counts four kinds of token waste in one Claude Code session and the
// subagents it started: runs of searches, large tool output, asks for
// information the agent could not see, and the instruction files it loaded.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const SEARCH_RUN = 6;
export const LARGE_CHARS = 20_000;
const CHARS_PER_TOKEN = 4;
const TOP = 10;

const USAGE = `usage: session-waste.ts [--session <id|path>] [--list] [--json]

Without --session it reads the session in CLAUDE_CODE_SESSION_ID.
--list shows the recent sessions of the project in the current directory.
Exit 2: no session to read.`;

export type ToolUse = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};
export type Result = { toolUseId: string; chars: number; text: string };
export type Turn = {
  index: number;
  timestamp: string;
  segment: number;
  tools: ToolUse[];
  text: string;
  endTurn: boolean;
  usage: Record<string, number>;
};
export type Transcript = {
  label: string;
  agentType: string | null;
  turns: Turn[];
  results: Map<string, Result>;
  cwd: string | null;
  firstUserText: string;
  lastTimestamp: string;
  userTextsAfter: Map<number, string>;
  skillDirs: string[];
};

const resultChars = (content: unknown): { chars: number; text: string } => {
  if (typeof content === "string") {
    return { chars: content.length, text: content };
  }
  if (Array.isArray(content)) {
    let chars = 0;
    let text = "";
    for (const block of content) {
      if (block?.type === "text") {
        chars += block.text?.length ?? 0;
        text += block.text ?? "";
      } else if (block?.type === "image") chars += 4000;
      else chars += JSON.stringify(block).length;
    }
    return { chars, text };
  }
  return { chars: 0, text: "" };
};

const userText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === "text")
      .map((b) => b.text ?? "")
      .join("");
  }
  return "";
};

export const parseTranscript = (
  raw: string,
  label: string,
  agentType: string | null,
): Transcript => {
  const t: Transcript = {
    label,
    agentType,
    turns: [],
    results: new Map(),
    cwd: null,
    firstUserText: "",
    lastTimestamp: "",
    userTextsAfter: new Map(),
    skillDirs: [],
  };
  const byMessageId = new Map<string, Turn>();
  let segment = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof d.timestamp === "string" && d.timestamp > t.lastTimestamp) {
      t.lastTimestamp = d.timestamp;
    }
    if (!t.cwd && typeof d.cwd === "string") t.cwd = d.cwd;
    if (d.type === "system" && d.subtype === "compact_boundary") {
      segment++;
      continue;
    }
    if (d.type === "assistant" && d.message) {
      const m = d.message;
      const key = m.id ?? d.uuid;
      let turn = byMessageId.get(key);
      if (!turn) {
        turn = {
          index: t.turns.length,
          timestamp: d.timestamp ?? "",
          segment,
          tools: [],
          text: "",
          endTurn: false,
          usage: {},
        };
        byMessageId.set(key, turn);
        t.turns.push(turn);
      }
      if (m.usage) turn.usage = m.usage;
      if (m.stop_reason === "end_turn") turn.endTurn = true;
      for (const b of m.content ?? []) {
        if (b.type === "tool_use") {
          turn.tools.push({ id: b.id, name: b.name, input: b.input ?? {} });
        } else if (b.type === "text") turn.text += b.text ?? "";
      }
    } else if (d.type === "user" && d.message) {
      const content = d.message.content;
      if (
        Array.isArray(content) && content.some((b) => b?.type === "tool_result")
      ) {
        for (const b of content) {
          if (b?.type !== "tool_result") continue;
          t.results.set(b.tool_use_id, {
            toolUseId: b.tool_use_id,
            ...resultChars(b.content),
          });
        }
      } else {
        const text = userText(content);
        for (
          const m of text.matchAll(/Base directory for this skill: (\S+)/g)
        ) t.skillDirs.push(basename(m[1]));
        if (!t.firstUserText) t.firstUserText = text;
        if (t.turns.length) t.userTextsAfter.set(t.turns.length - 1, text);
      }
    }
  }
  return t;
};

const tokens = (chars: number) => Math.round(chars / CHARS_PER_TOKEN);
// A result stays in the context and is read again on every later call until
// the next compaction, so its cost is its size times those calls.
const laterCalls = (t: Transcript, turn: Turn) =>
  t.turns.filter((x) => x.index > turn.index && x.segment === turn.segment)
    .length;

const SEARCH_COMMAND =
  /^(rg|fd|find|grep|egrep|ls|tree|git grep|git ls-files)\b/;
export const stripCommand = (command: string) =>
  command
    .trim()
    .replace(/^cd\s+[^;&|]+(&&|;)\s*/, "")
    .replace(/^(\w+=\S+\s+)+/, "")
    .replace(/^rtk\s+/, "");
export const isSearch = (tool: ToolUse) =>
  tool.name === "Grep" ||
  tool.name === "Glob" ||
  (tool.name === "Bash" &&
    SEARCH_COMMAND.test(stripCommand(String(tool.input.command ?? ""))));

export const describeTool = (tool: ToolUse): string => {
  const i = tool.input;
  if (tool.name === "Bash") {
    return `Bash: ${
      String(i.command ?? "").replace(/\s+/g, " ").slice(0, 100)
    }`;
  }
  if (tool.name === "Read" || tool.name === "Edit" || tool.name === "Write") {
    return `${tool.name}: ${String(i.file_path ?? "")}`;
  }
  if (tool.name === "Grep") {
    return `Grep: ${String(i.pattern ?? "")}${i.path ? ` in ${i.path}` : ""}`;
  }
  if (tool.name === "Glob") return `Glob: ${String(i.pattern ?? "")}`;
  if (tool.name === "Agent" || tool.name === "Task") {
    return `${tool.name}: ${String(i.description ?? "")}`;
  }
  if (tool.name === "Skill") return `Skill: ${String(i.skill ?? "")}`;
  if (tool.name === "WebFetch") return `WebFetch: ${String(i.url ?? "")}`;
  return tool.name;
};

type Flat = { turn: Turn; tool: ToolUse };
const flatten = (t: Transcript): Flat[] =>
  t.turns.flatMap((turn) => turn.tools.map((tool) => ({ turn, tool })));

export type SearchRun = {
  where: string;
  agentType: string | null;
  at: string;
  searches: string[];
  endedWith: string;
  resultTokens: number;
};
export const findSearchRuns = (t: Transcript): SearchRun[] => {
  const runs: SearchRun[] = [];
  let run: Flat[] = [];
  const flush = (next: Flat | null) => {
    if (run.length >= SEARCH_RUN) {
      runs.push({
        where: t.label,
        agentType: t.agentType,
        at: run[0].turn.timestamp,
        searches: run.map((x) => describeTool(x.tool)),
        endedWith: next ? describeTool(next.tool) : "(end of transcript)",
        resultTokens: run.reduce(
          (a, x) => a + tokens(t.results.get(x.tool.id)?.chars ?? 0),
          0,
        ),
      });
    }
    run = [];
  };
  for (const x of flatten(t)) {
    if (isSearch(x.tool)) run.push(x);
    else flush(x);
  }
  flush(null);
  return runs;
};

export type LargeOutput = {
  where: string;
  at: string;
  call: string;
  tokens: number;
  carriedTokens: number;
  timesInTranscript: number;
};
export const findLargeOutputs = (t: Transcript): LargeOutput[] => {
  const found: LargeOutput[] = [];
  const counts = new Map<string, number>();
  for (const { tool } of flatten(t)) {
    const r = t.results.get(tool.id);
    if (r && r.chars > LARGE_CHARS) {
      counts.set(describeTool(tool), (counts.get(describeTool(tool)) ?? 0) + 1);
    }
  }
  for (const { turn, tool } of flatten(t)) {
    const r = t.results.get(tool.id);
    if (!r || r.chars <= LARGE_CHARS) continue;
    const size = tokens(r.chars);
    found.push({
      where: t.label,
      at: turn.timestamp,
      call: describeTool(tool),
      tokens: size,
      carriedTokens: size * laterCalls(t, turn),
      timesInTranscript: counts.get(describeTool(tool)) ?? 1,
    });
  }
  return found;
};

const ASK =
  /(貼って|貼り付けて|貼りつけて|共有して|見せて|送って|実行して|確認して)(ください|もらえ|いただ|ほしい|くれ)|(paste|share|send|show) (me )?(the |this |your )?(output|logs?|screenshot|error|result)|could you (run|paste|share|check)|please (run|paste|share)/i;
export type InfoAsk = { at: string; ask: string; reply: string };
export const findInfoAsks = (t: Transcript): InfoAsk[] =>
  t.turns
    .filter((turn) => turn.endTurn && ASK.test(turn.text))
    .map((turn) => {
      const m = turn.text.match(ASK);
      const i = m?.index ?? 0;
      return {
        at: turn.timestamp,
        ask: turn.text.slice(Math.max(0, i - 120), i + 80).replace(/\s+/g, " ")
          .trim(),
        reply: (t.userTextsAfter.get(turn.index) ?? "").replace(/\s+/g, " ")
          .slice(0, 120),
      };
    });

export type Totals = {
  where: string;
  agentType: string | null;
  calls: number;
  outputTokens: number;
  readTokens: number;
  firstCallContext: number;
};
export const totals = (t: Transcript): Totals => {
  const sum = (k: string) => t.turns.reduce((a, x) => a + (x.usage[k] ?? 0), 0);
  const first = t.turns[0]?.usage ?? {};
  return {
    where: t.label,
    agentType: t.agentType,
    calls: t.turns.length,
    outputTokens: sum("output_tokens"),
    readTokens: sum("input_tokens") + sum("cache_read_input_tokens") +
      sum("cache_creation_input_tokens"),
    firstCallContext: (first.input_tokens ?? 0) +
      (first.cache_read_input_tokens ?? 0) +
      (first.cache_creation_input_tokens ?? 0),
  };
};

const INSTRUCTION_NAMES = [
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  ".claude/CLAUDE.md",
];
export const instructionFiles = (
  cwd: string | null,
  configDir: string,
): { path: string; lines: number }[] => {
  const paths: string[] = [join(configDir, "CLAUDE.md")];
  if (cwd) {
    let dir = resolve(cwd);
    const chain: string[] = [];
    while (true) {
      chain.unshift(dir);
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    for (const d of chain) {
      for (const n of INSTRUCTION_NAMES) paths.push(join(d, n));
    }
  }
  return [...new Set(paths)]
    .filter((p) => existsSync(p) && statSync(p).isFile())
    .map((p) => ({
      path: p,
      lines: readFileSync(p, "utf8").split("\n").length,
    }));
};

// A skill the user starts with a slash command makes no Skill call; its body
// arrives as a user message. The command name alone would also list built-in
// commands such as /effort.
const skillsUsed = (ts: Transcript[]) =>
  [
    ...new Set(
      ts.flatMap((t) => [
        ...t.skillDirs,
        ...flatten(t)
          .filter((x) => x.tool.name === "Skill")
          .map((x) => String(x.tool.input.skill ?? "")),
      ]),
    ),
  ].filter(Boolean);

export const encodeProject = (cwd: string) =>
  resolve(cwd).replace(/[^A-Za-z0-9-]/g, "-");

export type Located = {
  main: string;
  subagents: { path: string; agentType: string | null; description: string }[];
};
export const locateSession = (
  session: string,
  projectsDir: string,
): Located | null => {
  let main: string | null = null;
  if (session.endsWith(".jsonl") && existsSync(session)) {
    main = resolve(session);
  } else if (existsSync(projectsDir)) {
    for (const p of readdirSync(projectsDir)) {
      const candidate = join(projectsDir, p, `${session}.jsonl`);
      if (existsSync(candidate)) {
        main = candidate;
        break;
      }
    }
  }
  if (!main) return null;
  const subDir = join(main.replace(/\.jsonl$/, ""), "subagents");
  const subagents = existsSync(subDir)
    ? readdirSync(subDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .map((f) => {
        const metaPath = join(subDir, f.replace(/\.jsonl$/, ".meta.json"));
        let meta: any = {};
        try {
          meta = JSON.parse(readFileSync(metaPath, "utf8"));
        } catch {}
        return {
          path: join(subDir, f),
          agentType: meta.agentType ?? null,
          description: meta.description ?? "",
        };
      })
    : [];
  return { main, subagents };
};

export type Report = {
  session: string;
  cwd: string | null;
  totals: Totals[];
  searchRuns: SearchRun[];
  largeOutputs: LargeOutput[];
  infoAsks: InfoAsk[];
  instructionFiles: { path: string; lines: number }[];
  skillsUsed: string[];
};
export const analyze = (located: Located, configDir: string): Report => {
  const main = parseTranscript(
    readFileSync(located.main, "utf8"),
    "main",
    null,
  );
  const subs = located.subagents.map((s) =>
    parseTranscript(
      readFileSync(s.path, "utf8"),
      `subagent ${s.agentType ?? "?"}${
        s.description ? ` "${s.description}"` : ""
      }`,
      s.agentType,
    )
  );
  const all = [main, ...subs];
  return {
    session: located.main,
    cwd: main.cwd,
    totals: all.map(totals),
    searchRuns: all.flatMap(findSearchRuns),
    largeOutputs: all.flatMap(findLargeOutputs).sort((a, b) =>
      b.carriedTokens + b.tokens - (a.carriedTokens + a.tokens)
    ),
    infoAsks: findInfoAsks(main),
    instructionFiles: instructionFiles(main.cwd, configDir),
    skillsUsed: skillsUsed(all),
  };
};

const k = (
  n: number,
) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString("en-US"));

export const formatReport = (r: Report): string => {
  const out: string[] = [];
  out.push(`session: ${r.session}`, `cwd: ${r.cwd ?? "?"}`, "");
  out.push("## Totals (tokens read includes cache reads)");
  for (const t of r.totals) {
    out.push(
      `- ${t.where}: ${t.calls} calls, ${k(t.readTokens)} read, ${
        k(t.outputTokens)
      } output, first call context ${k(t.firstCallContext)}`,
    );
  }
  out.push("", `## Search runs (${SEARCH_RUN}+ searches in a row)`);
  if (!r.searchRuns.length) out.push("- none");
  for (const s of r.searchRuns) {
    out.push(
      `- ${s.where} at ${s.at}: ${s.searches.length} searches, ${
        k(s.resultTokens)
      } result tokens, ended with ${s.endedWith}`,
    );
    for (const q of s.searches.slice(0, 8)) out.push(`    ${q}`);
    if (s.searches.length > 8) {
      out.push(`    ... ${s.searches.length - 8} more`);
    }
  }
  out.push(
    "",
    `## Large tool output (over ${
      LARGE_CHARS.toLocaleString("en-US")
    } chars; carried = size x later calls before compaction)`,
  );
  if (!r.largeOutputs.length) out.push("- none");
  for (const l of r.largeOutputs.slice(0, TOP)) {
    out.push(
      `- ${l.where} at ${l.at}: ${l.call} — ${k(l.tokens)} tokens, carried ${
        k(l.carriedTokens)
      }${
        l.timesInTranscript > 1
          ? `, same call ${l.timesInTranscript}x in this transcript`
          : ""
      }`,
    );
  }
  if (r.largeOutputs.length > TOP) {
    out.push(`- ... ${r.largeOutputs.length - TOP} more`);
  }
  out.push(
    "",
    "## Asks to the user (main conversation; keyword match, check each)",
  );
  if (!r.infoAsks.length) out.push("- none");
  for (const a of r.infoAsks) {
    out.push(`- ${a.at}: "${a.ask}"`, `    reply: "${a.reply}"`);
  }
  out.push(
    "",
    "## Instruction files in scope (read them for lines that change nothing)",
  );
  for (const f of r.instructionFiles) {
    out.push(`- ${f.path} (${f.lines} lines)`);
  }
  out.push(
    `- skills loaded: ${
      r.skillsUsed.length ? r.skillsUsed.join(", ") : "none"
    }`,
  );
  return out.join("\n");
};

export type SessionSummary = {
  id: string;
  last: string;
  firstPrompt: string;
  subagents: number;
  current: boolean;
};
export const listSessions = (
  cwd: string,
  projectsDir: string,
  currentId: string | undefined,
): SessionSummary[] => {
  const dir = join(projectsDir, encodeProject(cwd));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const id = f.replace(/\.jsonl$/, "");
      const t = parseTranscript(
        readFileSync(join(dir, f), "utf8"),
        "main",
        null,
      );
      const subDir = join(dir, id, "subagents");
      return {
        id,
        last: t.lastTimestamp,
        firstPrompt: t.firstUserText.replace(/\s+/g, " ").slice(0, 80),
        subagents: existsSync(subDir)
          ? readdirSync(subDir).filter((x) => x.endsWith(".jsonl")).length
          : 0,
        current: id === currentId,
      };
    })
    .sort((a, b) => (a.last < b.last ? 1 : -1))
    .slice(0, 10);
};

export const main = (
  argv: string[],
  env: Record<string, string | undefined>,
  cwd: string,
): { code: number; out: string } => {
  const configDir = env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const projectsDir = join(configDir, "projects");
  if (argv.includes("--help") || argv.includes("-h")) {
    return { code: 0, out: USAGE };
  }
  if (argv.includes("--list")) {
    const rows = listSessions(cwd, projectsDir, env.CLAUDE_CODE_SESSION_ID);
    if (!rows.length) {
      return { code: 2, out: `no sessions recorded for ${cwd}` };
    }
    return {
      code: 0,
      out: rows.map((s) =>
        `${s.id}  ${s.last}  subagents: ${s.subagents}${
          s.current ? "  (current)" : ""
        }  ${s.firstPrompt}`
      ).join("\n"),
    };
  }
  const i = argv.indexOf("--session");
  const session = i >= 0 ? argv[i + 1] : env.CLAUDE_CODE_SESSION_ID;
  if (!session) {
    return {
      code: 2,
      out: `no session: pass --session <id|path> (see --list)\n\n${USAGE}`,
    };
  }
  const located = locateSession(session, projectsDir);
  if (!located) {
    return { code: 2, out: `session not found: ${session} (see --list)` };
  }
  const report = analyze(located, configDir);
  return {
    code: 0,
    out: argv.includes("--json")
      ? JSON.stringify(report, null, 2)
      : formatReport(report),
  };
};

if (import.meta.main) {
  const { code, out } = main(process.argv.slice(2), process.env, process.cwd());
  (code === 0 ? process.stdout : process.stderr).write(out + "\n");
  process.exit(code);
}
