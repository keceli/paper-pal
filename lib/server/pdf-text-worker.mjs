// Reads the text of one PDF with pdf.js and writes it as JSON,
// { pages: ["text of page 1", ...] }, to the output path.
//
//   node pdf-text-worker.mjs <input.pdf> <output.json>
//
// It runs as its own process (see pdf-text.mjs) so that a malformed or hostile
// PDF can only hang or exhaust this process, which the parent kills, and never
// the server. pdf.js is told not to compile font code with eval, not to load
// fonts, and not to fetch anything: the only files it reads besides the input
// are its own character maps and standard font data.

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Total text kept per file; the rest of a very long PDF is not searched.
const MAX_CHARS = 2_000_000;

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: pdf-text-worker.mjs <input.pdf> <output.json>");
  process.exit(2);
}

// pdf.js warns about missing canvas support when it loads; text extraction
// does not need a canvas, and stderr is only read when the run fails.
const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
const distRoot = path.resolve(path.dirname(fileURLToPath(import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs"))), "..", "..");

try {
  const data = new Uint8Array(await fs.readFile(input));
  const loading = getDocument({
    data,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    isOffscreenCanvasSupported: false,
    // pdf.js requires these to end in "/" (a backslash is refused) and
    // appends file names to them; Node reads "C:\x\cmaps/name" fine.
    cMapUrl: `${path.join(distRoot, "cmaps")}/`,
    cMapPacked: true,
    standardFontDataUrl: `${path.join(distRoot, "standard_fonts")}/`,
    verbosity: 0,
  });
  const document = await loading.promise;
  const pages = [];
  let total = 0;
  for (let number = 1; number <= document.numPages && total < MAX_CHARS; number += 1) {
    const page = await document.getPage(number);
    const content = await page.getTextContent();
    // An item ends a line when hasEOL is set; pdf.js marks a blank line with
    // an empty item that ends one, which keeps paragraph breaks.
    const text = content.items.map((item) => `${item.str || ""}${item.hasEOL ? "\n" : ""}`).join("");
    pages.push(text.slice(0, MAX_CHARS - total));
    total += text.length;
    page.cleanup();
  }
  await loading.destroy();
  const temporary = `${output}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify({ pages }), "utf8");
  await fs.rename(temporary, output);
} catch (error) {
  // One line the parent can show: pdf.js names password protection and
  // broken files plainly.
  const name = error?.name || "Error";
  console.error(name === "PasswordException" ? "PDF_PASSWORD" : `${name}: ${error?.message || error}`);
  process.exit(1);
}
