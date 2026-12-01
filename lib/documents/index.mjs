// Source formats, chosen by file extension. A format turns the bytes of a
// file into the editable text that comments, anchors and diffs work on, splits
// that text into blocks, renders a block for the page, and turns edited text
// back into bytes. See docs/DESIGN.md, "Document interface".
//
// A format object:
//   id          short name ("latex")
//   extensions  lower-case extensions it handles, with the dot
//   decode(bytes) -> text
//   encode(text, previousBytes) -> string | Uint8Array, written as the file
//   blocks(text) -> blocks that tile `text` (see lib/latex/blocks.mjs)
//   render(raw, kind, macros, references) -> { display, displayStarts, ... }

import path from "node:path";
import { latexFormat } from "./latex.mjs";

const FORMATS = [latexFormat];
const byExtension = new Map(FORMATS.flatMap((format) => format.extensions.map((extension) => [extension, format])));

export function supportedExtensions() {
  return new Set(byExtension.keys());
}

// The format of a source path, or null for a file no format handles.
export function formatFor(sourcePath) {
  return byExtension.get(path.extname(String(sourcePath || "")).toLowerCase()) ?? null;
}

function requireFormat(sourcePath) {
  const format = formatFor(sourcePath);
  if (!format) throw new Error(`No source format handles ${path.extname(String(sourcePath || "")) || "this file"}.`);
  return format;
}

export function blocksOf(sourcePath, text) {
  return requireFormat(sourcePath).blocks(text);
}

export function renderOf(sourcePath, raw, kind, macros, references) {
  return requireFormat(sourcePath).render(raw, kind, macros, references);
}

export function decodeSource(sourcePath, bytes) {
  return requireFormat(sourcePath).decode(bytes);
}

export function encodeSource(sourcePath, text, previousBytes = null) {
  return requireFormat(sourcePath).encode(text, previousBytes);
}
