// Whether a message that closes a turn asks the user for something only they
// can do now: an answer, an approval, a command to run, a look at a screen.
// The agents report no such signal, so a small model reads the message. Its
// files hold weights trained on private sessions and stay out of this
// repository; a machine without them only recognizes a closing question.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const modelDir = () =>
  process.env.AGENTOWER_ASKS_DIR ??
    join(homedir(), ".local/share/agentower/asks");
// A cold start took 0.2 s; past this the hook goes on without an answer.
const TIMEOUT_MS = 3000;

let last: { message: string; asks: boolean } | null = null;

// The answer to the last message is kept, so that a hook can ask before it
// takes the pane's lock and use the answer while it holds it.
export function asksUser(message: string): boolean {
  if (last?.message !== message) {
    last = { message, asks: judge(message) ?? closesWithQuestion(message) };
  }
  return last.asks;
}

function judge(message: string): boolean | null {
  const dir = modelDir();
  const program = join(dir, "asks");
  if (!message.trim() || !existsSync(program)) return null;
  const { status, stdout } = spawnSync(program, [dir], {
    input: JSON.stringify(units(message)),
    encoding: "utf8",
    timeout: TIMEOUT_MS,
  });
  const score = Number.parseFloat(stdout);
  const threshold = Number.parseFloat(
    readFileSync(join(dir, "threshold"), "utf8"),
  );
  return status === 0 && Number.isFinite(score) && Number.isFinite(threshold)
    ? score >= threshold
    : null;
}

function closesWithQuestion(message: string): boolean {
  const closing = message.trim().split(/\n\s*\n/).at(-1) ?? "";
  const prose = closing.replace(/`[^`]*`/g, "").replace(/https?:\/\/\S+/g, "");
  return /[？?](?=$|[\s*_)）」』"'。])/.test(prose);
}

const BLOCK_CHARS = 160;

// What the model was trained on: a sentence, a table row, or the start of a
// code block each, in order.
export function units(message: string): string[] {
  const out: string[] = [];
  let fence = "";
  let block: string[] = [];
  const closeBlock = () => {
    out.push("```" + [...block.join(" ")].slice(0, BLOCK_CHARS).join(""));
    fence = "";
    block = [];
  };
  for (const raw of message.split("\n")) {
    const mark = raw.match(/^\s*(`{3,}|~{3,})/)?.[1] ?? "";
    const line = raw.trim();
    if (fence) {
      if (mark.startsWith(fence)) closeBlock();
      else block.push(line);
    } else if (mark) fence = mark;
    else if (/^[-|:\s*_=]*$/.test(line)) continue;
    else if (line.startsWith("|")) out.push(line);
    else {
      out.push(
        ...line.split(
          /(?<=[。？！])(?![」』）)])|(?<=[.?!])\s+(?=[A-Z"'`])/,
        ).map((s) => s.trim()).filter(Boolean),
      );
    }
  }
  if (block.length > 0) closeBlock();
  return out.map((u) => u.replace(/https?:\/\/\S+/g, "URL"));
}
