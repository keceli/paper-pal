// The LaTeX format: a source file is UTF-8 text, split into blocks by the
// LaTeX block parser and rendered by the LaTeX display converter. `.md` and
// `.bib` files go through the same code, as they always have.

import { parseBlocks } from "../latex/blocks.mjs";
import { latexToDisplay } from "../latex/display.mjs";

export const latexFormat = Object.freeze({
  id: "latex",
  extensions: Object.freeze([".tex", ".md", ".bib"]),
  // Same text as fs.readFile(path, "utf8"): bytes that are not UTF-8 decode
  // lossily. Encoding problems are reported separately (readSourceEncoding).
  decode(bytes) {
    return Buffer.from(bytes).toString("utf8");
  },
  // The text is the file.
  encode(text) {
    return text;
  },
  blocks(text) {
    return parseBlocks(text);
  },
  render(raw, kind, macros, references) {
    return latexToDisplay(raw, kind, macros, references);
  },
});
