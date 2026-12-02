// Source formats, chosen by file extension. A format turns the bytes of a
// file into the editable text that comments, anchors and diffs work on, splits
// that text into blocks, renders a block for the page, and turns edited text
// back into bytes. See docs/DESIGN.md, "Document interface".
//
// A format object:
//   id          short name ("latex")
//   extensions  lower-case extensions it handles, with the dot
//   check(bytes, path) -> { valid } or { valid: false, reason, message }:
//                 whether the file can be read and written safely
//   decode(bytes) -> text
//   encode(text, previousBytes) -> string | Uint8Array, written as the file
//   blocks(text) -> blocks that tile `text` (see lib/latex/blocks.mjs)
//   render(raw, kind, macros, references) -> { display, displayStarts, ... }
//   validate(text) optional; throws when an edited text must not be written
//   snapshots   optional; true when the bytes hold more than the text, so the
//               server keeps byte snapshots to restore exact versions

import path from "node:path";
import { docxFormat } from "./docx.mjs";
import { latexFormat } from "./latex.mjs";

const FORMATS = [latexFormat, docxFormat];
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

export function checkSource(sourcePath, bytes) {
  return requireFormat(sourcePath).check(bytes, sourcePath);
}

export function validateSource(sourcePath, text) {
  requireFormat(sourcePath).validate?.(text);
}

export function decodeSource(sourcePath, bytes) {
  return requireFormat(sourcePath).decode(bytes);
}

export function encodeSource(sourcePath, text, previousBytes = null) {
  return requireFormat(sourcePath).encode(text, previousBytes);
}
