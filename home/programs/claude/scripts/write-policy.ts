#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null

// A fixture that already carries the identifier stays editable because several tests
// pin the real project path as an expected value; "write-policy: allow" in the new
// content is the explicit escape. Only node: built-ins are imported: the hook runs
// on every edit, and the shared yaml / glob helpers would add startup cost for two
// constant lists.

// The skill hint rides on this hook instead of a hook of its own, so editing a
// SKILL.md starts no extra process; a line in CLAUDE.md would be paid in every
// session for an edit that a few sessions make.

import { closeSync, mkdirSync, openSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

const IDENTIFIERS = [
  "wadackels-MacBook",
  "tsuyoshiwadas",
  "tsuyoshi.wada",
  "wadackel",
] as const;
const ALLOW_MARKER = "write-policy: allow";
const TOOLS = new Set(["Write", "Edit", "MultiEdit"]);
const FIXTURE_DIR =
  /(^|\/)(tests?|__tests__|fixtures?|__fixtures__|testdata)\//;
// `<slug>.spec.md` is a feature spec written by the spec skill, not test data.
const FIXTURE_NAME = /(_test\.|\.test\.|\.spec\.(?!md$))/;

export const SKILL_HINT = [
  "[skill-design] This edit touches a skill. Load the `skill-design` skill before continuing if you have not read it in this session.",
  "- Body: pass goals, constraints, verification, and reasons (Why)—not step-by-step recipes; cut scaffolding whose reason no longer holds, and keep env/path/privacy guards unless code covers every agent path.",
  "- Frontmatter: keep `description` under ~250 chars as pure routing (task + domain nouns, no workflow summary or implementation names); use `[arg]`, not `<arg>`, and keep `argument-hint` where args apply.",
].join("\n");

type HookInput = {
  cwd?: string;
  session_id?: string;
  agent_id?: string;
  tool_name?: string;
  tool_input?: {
    command?: string;
    file_path?: string;
    content?: string;
    new_string?: string;
    edits?: Array<{ new_string?: string }>;
  };
};

const HEREDOC_HEADER = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_]\w*))/;
const INLINE_PYTHON_CMD =
  /(?:^|[;&|]\s*)(?:(?:[A-Za-z_]\w*=\S*|env(?:\s+-[a-zA-Z0-9]+|\s+[A-Za-z_]\w*=\S*)*)\s+)*python3?(?:\.\d+)?(?:\s+-[a-zA-Z0-9]+)*\s+(?:-c\b|-(?:\s|$)|<<)/;
const INLINE_PYTHON_C =
  /(?:^|[;&|]\s*)(?:(?:[A-Za-z_]\w*=\S*|env(?:\s+-[a-zA-Z0-9]+|\s+[A-Za-z_]\w*=\S*)*)\s+)*python3?(?:\.\d+)?(?:\s+-[a-zA-Z0-9]+)*\s+-c\b/;
const PYTHON_FILE_WRITE =
  /open\s*\([^)]*,\s*['"][wax+rbt]*[wax+][wax+rbt]*['"]|open\s*\([^)]*\bmode\s*=\s*['"][wax+rbt]*[wax+][wax+rbt]*['"]|\.write_text\s*\(|\.write_bytes\s*\(|fileinput\.input\s*\([^)]*\binplace\s*=\s*True/;

const SCRATCH = /^(\/private)?\/(tmp|var\/folders)\//;
const isScratch = (path: string) =>
  SCRATCH.test(path + "/") && !path.split("/").includes("..");

const PY_PATH_LITERAL =
  /^(?:(?:pathlib\.)?Path\s*\(\s*)?(['"])([^'"]*)\1(?:\s*\))?\s*$/;

// Reads the plain assignments only. A target it cannot follow counts as outside
// scratch, so an unusual spelling is refused rather than let through.
function writesOnlyToScratch(
  { before, body, cwd }: { before: string; body: string; cwd: string },
): boolean {
  const vars = new Map([["TMPDIR", tmpdir()]]);
  const expand = (s: string) =>
    s.replace(/["']/g, "").replace(
      /\$\{?(\w+)\}?/g,
      (all, name: string) => vars.get(name) ?? all,
    );
  for (const m of before.matchAll(/(?:^|[\s;&(])([A-Za-z_]\w*)=([^\s;&]+)/g)) {
    vars.set(m[1], expand(m[2]));
  }
  let dir = cwd;
  for (const m of before.matchAll(/(?:^|[\s;&(])cd\s+([^\s;&)]+)/g)) {
    const to = expand(m[1]);
    dir = to.startsWith("/") ? to : /^[~$-]/.test(to) ? "" : `${dir}/${to}`;
  }
  const literals = [...body.matchAll(/(['"])([^'"\n]*)\1/g)].map((m) =>
    expand(m[2])
  );
  if (literals.some((s) => /^(~|\/[\w.]+\/|\.\.\/)/.test(s) && !isScratch(s))) {
    return false;
  }
  if (isScratch(dir)) return true;
  const targets = [
    ...body.matchAll(
      /open\s*\(\s*([^,)]+),\s*(?:mode\s*=\s*)?['"][rbt+]*[wax+]/g,
    ),
    ...body.matchAll(/([\w.]+(?:\([^)]*\))?)\.write_(?:text|bytes)\s*\(/g),
  ].map((m) => m[1].trim());
  return targets.length > 0 && targets.every((t) => {
    const lit = t.match(PY_PATH_LITERAL)?.[2];
    if (lit !== undefined) return isScratch(expand(lit));
    const name = t.match(/^\w+/)?.[0] ?? "";
    const from = [
      ...body.matchAll(
        new RegExp(`(?:^|[\\s;])${name}\\s*=\\s*([^\\n;]*)`, "g"),
      ),
    ];
    return from.length > 0 && from.every((m) => {
      const v = m[1].trim().match(PY_PATH_LITERAL)?.[2];
      return v !== undefined && isScratch(expand(v));
    });
  });
}

// Inspects only inline python code (-c or heredoc body) rather than the full command
// string, so non-python heredocs (git commit messages, docs) that quote python3 do not trip.
export function hasInlinePythonFileWrite(command: string, cwd = ""): boolean {
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hd = HEREDOC_HEADER.exec(line);
    const isPyLine = INLINE_PYTHON_CMD.test(line);
    if (hd) {
      const delim = hd[1] ?? hd[2] ?? hd[3];
      const bodyStart = i + 1;
      let bodyEnd = lines.length;
      for (let j = bodyStart; j < lines.length; j++) {
        if (lines[j].trim() === delim) {
          bodyEnd = j;
          break;
        }
      }
      if (isPyLine) {
        const body = lines.slice(bodyStart, bodyEnd).join("\n");
        const before = lines.slice(0, bodyStart).join("\n");
        if (
          PYTHON_FILE_WRITE.test(body) &&
          !writesOnlyToScratch({ before, body, cwd })
        ) return true;
      }
      i = bodyEnd;
      continue;
    }
    if (INLINE_PYTHON_C.test(line) && PYTHON_FILE_WRITE.test(line)) {
      const at = line.search(/\s-c\b/);
      const before = [...lines.slice(0, i), line.slice(0, at)].join("\n");
      if (!writesOnlyToScratch({ before, body: line.slice(at), cwd })) {
        return true;
      }
    }
  }
  return false;
}

export function isFixturePath(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return FIXTURE_DIR.test(path) || FIXTURE_NAME.test(base);
}

// A package or import line names the code's own namespace (dev.wadackel.app, @wadackel/pkg),
// which ships with the code rather than being a value a test pins; without this every new test
// file in such a repository is refused. A home path or hostname on any other line still counts.
const DECLARATION_LINE = /^[ \t]*(package|import)\b.*$/gm;

export function findIdentifiers(text: string): string[] {
  const body = text.replace(DECLARATION_LINE, "");
  return IDENTIFIERS.filter((id) => body.includes(id));
}

export function isSkillFile(path: string): boolean {
  return path === "SKILL.md" || path.endsWith("/SKILL.md");
}

// A subagent's hook input carries its parent's session_id, so the marker is keyed on
// agent_id too, or a subagent editing after the main session would never see the hint.
export function hintKey(input: HookInput): string | undefined {
  if (!input.session_id) return undefined;
  return `${input.session_id}-${input.agent_id ?? "main"}`;
}

// "wx" creates the marker exclusively, so concurrent edits show the hint once.
export function takeSkillHint(
  path: string,
  key: string | undefined,
  markerDir = join(tmpdir(), "claude-skill-hint"),
): string | null {
  if (!isSkillFile(path)) return null;
  if (!key) return SKILL_HINT;
  try {
    mkdirSync(markerDir, { recursive: true });
    closeSync(
      openSync(join(markerDir, key.replace(/[^\w-]/g, "_")), "wx"),
    );
    return SKILL_HINT;
  } catch {
    return null;
  }
}

export function newContent(input: HookInput): string {
  const t = input.tool_input ?? {};
  switch (input.tool_name) {
    case "Write":
      return t.content ?? "";
    case "Edit":
      return t.new_string ?? "";
    case "MultiEdit":
      return (t.edits ?? []).map((e) => e.new_string ?? "").join("\n");
    default:
      return "";
  }
}

if (import.meta.main) {
  let input: HookInput;
  try {
    input = JSON.parse(await text(process.stdin));
  } catch {
    process.exit(0);
  }
  if (input.tool_name === "Bash") {
    const command = input.tool_input?.command ?? "";
    if (
      command &&
      !command.includes(ALLOW_MARKER) &&
      hasInlinePythonFileWrite(command, input.cwd ?? "")
    ) {
      console.error(
        [
          "[write-policy] Inline python file write in Bash",
          "Use Edit or Write instead (Bash python writes bypass write-policy and file-history, and trigger auto-mode denials).",
          `Add "# ${ALLOW_MARKER}" to the command only if an inline python write is genuinely required.`,
        ].join("\n"),
      );
      process.exit(2);
    }
    process.exit(0);
  }
  if (!input.tool_name || !TOOLS.has(input.tool_name)) process.exit(0);
  const filePath = input.tool_input?.file_path ?? "";
  const allow = (): never => {
    // A replay that compares skill-design itself sets this, or its no-skill arm
    // would receive the guidance it is meant to run without.
    const hint = process.env.CLAUDE_SKILL_HINT_SKIP === "1"
      ? null
      : takeSkillHint(filePath, hintKey(input));
    if (hint) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: hint,
        },
      }));
    }
    process.exit(0);
  };
  if (!isFixturePath(filePath)) allow();
  const content = newContent(input);
  if (content.includes(ALLOW_MARKER)) allow();
  const found = findIdentifiers(content);
  if (found.length === 0) allow();
  // The path comes straight from the tool call; only a regular file of sane size is
  // read, so a FIFO or a device cannot stall the hook.
  let existing = "";
  try {
    const info = await stat(filePath);
    if (info.isFile() && info.size <= 1_000_000) {
      existing = await readFile(filePath, "utf8");
    }
  } catch {
    existing = "";
  }
  const missing = found.filter((id) => !existing.includes(id));
  if (missing.length === 0) allow();
  console.error(
    [
      `[write-policy] Personal identifier "${missing[0]}" in a test fixture`,
      `Use a placeholder (alice, /Users/me, example-host), or add "${ALLOW_MARKER}" to the content if the real value is the point of the test`,
      `Blocked: ${filePath}`,
    ].join("\n"),
  );
  process.exit(2);
}
