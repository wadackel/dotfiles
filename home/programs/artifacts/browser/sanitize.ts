/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import DOMPurify from "dompurify";

// FortuneSheet writes cell values and formulas into innerHTML (formula bar, cell editor,
// validation hints, copy buffer). Cell values come from imported files and agents, so
// sanitize every string assigned through innerHTML before the browser parses it.

const ALLOWED_TAGS = [
  "span",
  "b",
  "i",
  "em",
  "strong",
  "br",
  "div",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "colgroup",
  "col",
];

const ALLOWED_ATTR = [
  "class",
  "style",
  "dir",
  "rangeindex",
  "colspan",
  "rowspan",
  "width",
  "height",
  "align",
  "valign",
  "border",
  "cellpadding",
  "cellspacing",
];

let installed = false;

export function installHtmlSanitizer(): void {
  if (installed) return;
  installed = true;
  const descriptor = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "innerHTML",
  );
  if (!descriptor?.set) return;
  Object.defineProperty(Element.prototype, "innerHTML", {
    configurable: descriptor.configurable,
    enumerable: descriptor.enumerable,
    get: descriptor.get,
    set(this: Element, value: unknown) {
      if (typeof value === "string") {
        const clean = DOMPurify.sanitize(value, {
          ALLOWED_TAGS,
          ALLOWED_ATTR,
          ALLOW_DATA_ATTR: false,
          KEEP_CONTENT: true,
        });
        descriptor.set!.call(this, clean);
      } else {
        descriptor.set!.call(this, value);
      }
    },
  });
}
