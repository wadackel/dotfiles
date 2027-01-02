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

const SANITIZE_OPTIONS = {
  ALLOWED_TAGS,
  ALLOWED_ATTR,
  ALLOW_DATA_ATTR: false,
  KEEP_CONTENT: true,
};

function sanitizeMarkup(value: string): string {
  return DOMPurify.sanitize(value, SANITIZE_OPTIONS);
}

let installed = false;

export function installHtmlSanitizer(): void {
  if (installed) return;
  installed = true;
  for (const property of ["innerHTML", "outerHTML"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      property,
    );
    if (!descriptor?.set) continue;
    Object.defineProperty(Element.prototype, property, {
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(this: Element, value: unknown) {
        descriptor.set!.call(
          this,
          typeof value === "string" ? sanitizeMarkup(value) : value,
        );
      },
    });
  }
}
