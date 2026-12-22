// The list's keys, in one table that the key handler, the hint bar and the
// burst split all read, so a key is added or changed in one place and has to
// say there what it does on each screen.

import type { Key } from "ink";

// "agents" lists the panes an agent runs in; "free" lists the tmux windows
// none runs in.
export type ListScreen = "agents" | "free";

// What the free windows lack next to the agent list. A free window is a pane
// with every `@pane_*` value blanked: no state for the preview's bottom edge
// to show, and the auto-cycle's pill never runs there.
export interface ScreenProfile {
  footer: boolean;
  // The pill the hint bar leads with on this screen.
  pill: string | null;
}

export const SCREENS = {
  agents: { footer: true, pill: null },
  free: { footer: false, pill: " free windows " },
} as const satisfies Record<ListScreen, ScreenProfile>;

export interface HintState {
  filterEnabled: boolean;
  // Seconds until the auto-cycle's next move, or null while it is off.
  autoRemaining: number | null;
  screen: ListScreen;
  empty: boolean;
}

export type KeyFlag =
  | "escape"
  | "return"
  | "upArrow"
  | "downArrow"
  | "leftArrow"
  | "rightArrow";

// Pick rather than a structural literal, so an Ink rename fails the build
// here instead of silently never matching.
export type KeyFlags = Pick<Key, KeyFlag | "ctrl" | "meta">;

export interface HintLabel {
  full: string;
  // The one-word label of the compact row; `full` when it is one word.
  compact?: string;
  // Named only in the room the other keys leave: it never turns a full row
  // compact.
  spare?: true;
}

export interface KeyBinding {
  chars: readonly string[];
  flags: readonly KeyFlag[];
  // Whether the key acts on each screen. Off, it does nothing there.
  on: Record<ListScreen, boolean>;
  // Whether it splits out of a run of printable characters one read carries
  // (isKeyBurst). A key that writes to tmux stays out, so a short paste
  // writes nothing.
  burst: boolean;
  // Takes its character only with neither Ctrl nor Alt held. Ink reports
  // Ctrl+X as `x`, and `prefix C-x` is tmux's own kill-pane here.
  bare?: true;
  // What the hint bar names it, on the screens it acts on; null leaves it off.
  // The chip shows `chars[0]`.
  hint: ((state: HintState) => HintLabel | null) | null;
}

const BOTH = { agents: true, free: true } as const;
const AGENTS = { agents: true, free: false } as const;

// The order is the hint bar's, which is its priority: what does not fit is
// dropped from the right. Enter, j / k and q are left off it, since every
// list moves and closes that way.
export const KEYMAP = {
  quit: { chars: ["q"], flags: [], on: BOTH, burst: true, hint: null },
  escape: { chars: [], flags: ["escape"], on: BOTH, burst: false, hint: null },
  // `\n` is an Enter typed before raw mode.
  jump: {
    chars: ["\r", "\n"],
    flags: ["return"],
    on: BOTH,
    burst: true,
    hint: null,
  },
  up: { chars: ["k"], flags: ["upArrow"], on: BOTH, burst: true, hint: null },
  down: {
    chars: ["j"],
    flags: ["downArrow"],
    on: BOTH,
    burst: true,
    hint: null,
  },
  nextWait: {
    chars: ["n"],
    flags: [],
    on: AGENTS,
    burst: true,
    hint: ({ empty }) => empty ? null : { full: "next wait", compact: "wait" },
  },
  // On an empty list only `clear` still shows something.
  filter: {
    chars: ["w"],
    flags: [],
    on: AGENTS,
    burst: true,
    hint: ({ empty, filterEnabled }) =>
      filterEnabled ? { full: "clear" } : empty ? null : { full: "filter" },
  },
  screen: {
    chars: ["f"],
    flags: [],
    on: BOTH,
    burst: true,
    hint: ({ screen }) => ({ full: screen === "free" ? "agents" : "free" }),
  },
  labelNext: {
    chars: ["m"],
    flags: ["rightArrow"],
    on: AGENTS,
    burst: false,
    hint: ({ empty }) => empty ? null : { full: "label" },
  },
  labelPrev: {
    chars: [],
    flags: ["leftArrow"],
    on: AGENTS,
    burst: false,
    hint: null,
  },
  labelClear: { chars: ["M"], flags: [], on: AGENTS, burst: false, hint: null },
  preview: {
    chars: ["p"],
    flags: [],
    on: BOTH,
    burst: true,
    hint: ({ empty }) => empty ? null : { full: "preview" },
  },
  auto: {
    chars: ["a"],
    flags: [],
    on: AGENTS,
    burst: true,
    hint: ({ empty, autoRemaining }) =>
      empty ? null : { full: autoRemaining === null ? "auto" : "stop" },
  },
  // Off the bar while the auto-cycle runs, whose own key reads `stop` then.
  stop: {
    chars: ["x"],
    flags: [],
    on: AGENTS,
    burst: false,
    bare: true,
    hint: ({ empty, autoRemaining }) =>
      empty || autoRemaining !== null ? null : { full: "stop", spare: true },
  },
  close: {
    chars: ["X"],
    flags: [],
    on: BOTH,
    burst: false,
    bare: true,
    hint: ({ empty }) => empty ? null : { full: "close", spare: true },
  },
} as const satisfies Record<string, KeyBinding>;

export type KeyAction = keyof typeof KEYMAP;

const BINDINGS = Object.entries(KEYMAP) as [KeyAction, KeyBinding][];

// A flag wins over the characters: an arrow or Escape arrives with whatever
// text Ink attached to it.
export function keyActionFor(
  input: string,
  key: KeyFlags,
): KeyAction | null {
  const byFlag = BINDINGS.find(([, b]) => b.flags.some((f) => key[f]));
  const found = byFlag ??
    BINDINGS.find(([, b]) =>
      b.chars.includes(input) && !(b.bare && (key.ctrl || key.meta))
    );
  return found ? found[0] : null;
}

export function hintKeys(state: HintState): [string, HintLabel][] {
  return BINDINGS.flatMap(([, b]) => {
    if (!b.on[state.screen] || !b.hint) return [];
    const label = b.hint(state);
    return label ? [[b.chars[0], label]] : [];
  });
}

const BURST_RE = new RegExp(
  `^[${
    BINDINGS.filter(([, b]) => b.burst)
      .flatMap(([, b]) => b.chars)
      .map((c) => c.replace(/[\\\]^-]/g, "\\$&"))
      .join("")
  }]{2,8}$`,
);

// One stdin read can carry several keypresses, as keys typed while the popup
// starts do: Ink splits off escape sequences but hands a run of printable
// characters over whole. Only a run made entirely of keys splits, so a terminal
// reply parseMouse does not claim stays whole (`[0n`, whose `n` would jump).
export function isKeyBurst(input: string): boolean {
  return BURST_RE.test(input);
}

// A character peeled out of a burst carries no modifier state of its own.
export const NO_MODIFIERS: KeyFlags = {
  escape: false,
  return: false,
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  ctrl: false,
  meta: false,
};
