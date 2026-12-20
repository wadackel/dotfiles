import { useReducer, useRef } from "react";

export interface LiveState<T> {
  // The state as the last `set` left it, which a render may not show yet.
  get(): T;
  set(patch: Partial<T> | ((state: T) => Partial<T>)): void;
}

// State that every reader sees at once. Ink hands each event of one stdin read
// to its handlers before React re-renders, so useState would show all of them
// the render's values, and each used to need a ref mirroring its state (`j`
// then Enter jumped to the row `j` left). Here a write is read back at once,
// and the re-render it asks for is scheduled as useState's would be.
export function useLiveState<T extends object>(initial: () => T): LiveState<T> {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const store = useRef<LiveState<T> | null>(null);
  if (store.current === null) {
    let state = initial();
    store.current = {
      get: () => state,
      set: (patch) => {
        const next = typeof patch === "function" ? patch(state) : patch;
        const changed = (Object.keys(next) as (keyof T)[]).some((k) =>
          !Object.is(state[k], next[k])
        );
        if (!changed) return;
        state = { ...state, ...next };
        rerender();
      },
    };
  }
  return store.current;
}
