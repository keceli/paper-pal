// The LaTeX format: a source file is UTF-8 text, split into blocks by the
// LaTeX block parser and rendered by the LaTeX display converter. `.md` and
// `.bib` files go through the same code, as they always have.

import path from "node:path";
import { assertNoNestedHeadingCommands, parseBlocks } from "../latex/blocks.mjs";
import { latexToDisplay } from "../latex/display.mjs";

export const latexFormat = Object.freeze({
  id: "latex",
  extensions: Object.freeze([".tex", ".md", ".bib"]),
  // Same text as fs.readFile(path, "utf8"): bytes that are not UTF-8 decode
  // lossily. check() reports that, and such a file is never written.
  decode(bytes) {
    return Buffer.from(bytes).toString("utf8");
  },
  // The text is the file.
  encode(text) {
    return text;
  },
  check(bytes, relativePath) {
    const checked = sourceEncoding(bytes);
    return checked.valid ? { valid: true } : { valid: false, reason: checked.reason, message: notUtf8Message(relativePath) };
  },
  // A heading command inside a paragraph would turn the rest of it into a
  // section title.
  validate(text) {
    assertNoNestedHeadingCommands(text);
  },
  blocks(text) {
    return parseBlocks(text);
  },
  render(raw, kind, macros, references) {
    return latexToDisplay(raw, kind, macros, references);
  },
});

// Source is read as UTF-8 text and written back whole, so a file in another
// encoding (Latin-1, Windows-1252) would come back with every non-ASCII byte
// turned into U+FFFD, in blocks the author never touched. Such a file is
// read-only: it is shown with the lossy decoding and never written. A BOM is
// valid UTF-8 and survives, because readFile keeps it in the text.
export function sourceEncoding(bytes) {
  const decodes = (length, stream) => {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length), { stream });
      return true;
    } catch {
      return false;
    }
  };
  if (decodes(bytes.length, false)) return { valid: true };
  // The shortest prefix that no longer decodes ends on the line of the first bad byte.
  let low = 0;
  let high = bytes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (decodes(middle + 1, true)) low = middle + 1;
    else high = middle;
  }
  const offset = Math.min(low, bytes.length - 1);
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (bytes[index] === 0x0a) line += 1;
  return {
    valid: false,
    line,
    reason: `Line ${line} contains bytes that are not valid UTF-8.`,
  };
}

export function notUtf8Message(relativePath) {
  const name = path.basename(relativePath);
  const converted = name.replace(/(\.[^.]*)?$/, ".utf8$1");
  return `This file is not UTF-8, so Paper Pal will not modify it. Convert it to UTF-8 to edit: iconv -f latin1 -t utf-8 ${name} > ${converted}`;
}
