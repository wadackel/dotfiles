import { formatLabel, formats, isFormat } from "./lib/format.ts";
import { readMenuFormat, writeMenuFormat } from "./lib/settings.ts";

const form = document.querySelector<HTMLFormElement>("#format")!;
const status = document.querySelector<HTMLElement>("#status")!;

const current = await readMenuFormat();
for (const format of formats) {
  const label = document.createElement("label");
  const input = document.createElement("input");
  input.type = "radio";
  input.name = "format";
  input.value = format;
  input.checked = format === current;
  label.append(input, ` ${formatLabel[format]}`);
  form.append(label);
}

form.addEventListener("change", async (event) => {
  const value = (event.target as HTMLInputElement).value;
  if (!isFormat(value)) return;
  await writeMenuFormat(value);
  status.textContent = "Saved";
  setTimeout(() => (status.textContent = ""), 1500);
});
