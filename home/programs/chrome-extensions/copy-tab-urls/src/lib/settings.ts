import { DEFAULT_FORMAT, type Format, isFormat } from "./format.ts";

const KEY = "menuFormat";

export async function readMenuFormat(): Promise<Format> {
  const stored = (await chrome.storage.sync.get(KEY))[KEY];
  return isFormat(stored) ? stored : DEFAULT_FORMAT;
}

export const writeMenuFormat = (format: Format): Promise<void> =>
  chrome.storage.sync.set({ [KEY]: format });

export function onMenuFormatChange(listener: (format: Format) => void): void {
  chrome.storage.sync.onChanged.addListener((changes) => {
    const next = changes[KEY]?.newValue;
    if (isFormat(next)) listener(next);
  });
}
