// ANSI escape sanitization + ANSI-aware line truncation.
// Pure module — extracted from agentower.tsx so that non-React tooling and
// e2e harnesses can import these helpers without dragging in react /
// ink at parse time.

import { charCells } from "./cell_width.ts";

// tmux capture-pane -e emits ANSI. ink <Text> passes SGR (color) through
// cleanly, but cursor-move CSI corrupts the layout AND OSC/DCS/APC/PM can
// smuggle titles, hyperlinks, and device control into the host terminal
// (terminal-injection surface). Strip every ESC sequence except SGR CSI.
//
// Order matters: handle string-terminated families (OSC/DCS/APC/PM) first
// because their payload may incidentally contain `[` that would otherwise be
// eaten by the CSI matcher. Then strip non-SGR CSI. Then strip simple
// single-char escapes that are neither CSI introducer nor string intros.
// Parameter byte range per ECMA-48 is 0x30-0x3F (covers `<`, `=`, `>`, `?`
// in addition to digits and `;:`). Using the full range prevents e.g.
// `\x1b[>0c` (primary device attributes request) from bypassing the sanitizer.
export const OSC_LIKE = /\x1b[\]P_^][\s\S]*?(?:\x07|\x1b\\)/g;
export const CSI_SEQUENCE = /\x1b\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]/g;
export const SIMPLE_ESC = /\x1b[^\[\]P_^]/g;

export function sanitizeAnsi(input: string): string {
  return input
    .replace(OSC_LIKE, "")
    .replace(CSI_SEQUENCE, (match) => (match.endsWith("m") ? match : ""))
    .replace(SIMPLE_ESC, "");
}

// The OSC 8 hyperlink sequences Agentower writes itself (issue_links.ts),
// ST-terminated; the only OSC truncateAnsiLine lets through.
export const OSC8_SEQUENCE = /^\x1b\]8;[^\x07\x1b]*\x1b\\/;
export const OSC8_CLOSE = "\x1b]8;;\x1b\\";

// ANSI-aware line truncation. After sanitizeAnsi, only SGR CSI sequences
// remain, plus the OSC 8 links Agentower adds afterwards; if a raw .slice(0, N)
// happens to cut mid-escape, Ink would render a dangling ESC and leak terminal
// control into the host. This truncator
// counts display cells (East Asian Wide / Fullwidth = 2 cells, via
// `charCells`) toward the column budget while passing escape sequences
// through intact. If truncation occurs mid-SGR-span, a reset `\x1b[0m` is
// appended so no color leaks to the next line, and a link cut short is closed
// so it does not run on into the next line.
//
// Cell-aware semantics are load-bearing for Agentower's preview: Ink wraps a
// `<Text>` line whose visual width exceeds the box, which pushes the bottom
// rows (where AI-agent chat input sits) out of view. Counting CJK as 2
// cells keeps the rendered width within `maxCols` even on Japanese pane
// content. Surrogate-pair handling lets CJK Extension B (U+20000+) code
// points stay atomic instead of being split mid-character.
export function truncateAnsiLine(line: string, maxCols: number): string {
  let out = "";
  let used = 0;
  let hasOpenSgr = false;
  let hasOpenLink = false;
  let i = 0;
  // Past the budget only zero-width code points are still taken, so a combining
  // mark stays with the base character it follows.
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\x1b") {
      if (used >= maxCols) break;
      const rest = line.slice(i);
      const link = rest.match(OSC8_SEQUENCE);
      if (link) {
        out += link[0];
        hasOpenLink = link[0] !== OSC8_CLOSE;
        i += link[0].length;
        continue;
      }
      const m = rest.match(/^\x1b\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]/);
      if (m) {
        out += m[0];
        // Track open SGR: any SGR other than a plain reset opens a span.
        if (m[0].endsWith("m")) {
          const params = m[0].slice(2, -1);
          hasOpenSgr = params !== "" && params !== "0";
        }
        i += m[0].length;
        continue;
      }
      i++;
      continue;
    }
    // capture-pane returns a tab as a literal \t where the pane drew blanks up
    // to the next stop; left in, the terminal would expand it after the width
    // was counted. tmux's tab stops default to every 8 columns.
    if (ch === "\t") {
      const w = Math.min(8 - (used % 8), maxCols - used);
      if (w <= 0) break;
      out += " ".repeat(w);
      used += w;
      i++;
      continue;
    }
    // Read one code point, joining a UTF-16 surrogate pair atomically so a
    // wide CJK Ext B char is never split mid-codepoint.
    const code = line.charCodeAt(i);
    const isHighSurrogate = code >= 0xD800 && code <= 0xDBFF &&
      i + 1 < line.length;
    const cp = isHighSurrogate ? line.substring(i, i + 2) : ch;
    const advance = isHighSurrogate ? 2 : 1;
    const w = charCells(cp);
    if (used + w > maxCols) break;
    out += cp;
    used += w;
    i += advance;
  }
  if (hasOpenLink) out += OSC8_CLOSE;
  if (hasOpenSgr) out += "\x1b[0m";
  return out;
}
