// The Word format. The editable text is the document's paragraphs, one per
// line (see lib/docx/paragraphs.mjs); edits are written back as tracked
// changes (lib/docx/revisions.mjs). Each non-empty paragraph is one block.

import { LINE_BREAK, OBJECT, parseDocumentXml } from "../docx/paragraphs.mjs";
import { applyTextAsRevisions } from "../docx/revisions.mjs";
import { attribute, tokenize } from "../docx/xml.mjs";
import { entryText, readPackage, setEntryText, writePackage } from "../docx/zip.mjs";
import { sha } from "../util.mjs";

// The main document part named by the package relationships, normally
// word/document.xml.
function mainPart(entries) {
  try {
    const source = entryText(entries, "_rels/.rels");
    for (const token of tokenize(source)) {
      if (token.name !== "Relationship" || (token.type !== "empty" && token.type !== "open")) continue;
      const tag = source.slice(token.start, token.end);
      if (/\/officeDocument$/.test(attribute(tag, "Type") || "")) {
        const target = String(attribute(tag, "Target") || "").replace(/^\//, "");
        if (target && entries.has(target)) return target;
      }
    }
  } catch {
    // Fall back to the usual name below.
  }
  return "word/document.xml";
}

export function readDocx(bytes) {
  const entries = readPackage(bytes);
  const part = mainPart(entries);
  return { entries, part, ...parseDocumentXml(entryText(entries, part)) };
}

export const docxFormat = Object.freeze({
  id: "docx",
  extensions: Object.freeze([".docx"]),
  // Keep byte snapshots of written versions (lib/server/sources.mjs), so Undo
  // restores the file exactly.
  snapshots: true,
  decode(bytes) {
    return readDocx(bytes).text;
  },
  encode(text, previousBytes) {
    if (!previousBytes) throw new Error("Paper Pal edits existing Word files only. Create the file in Word first.");
    const { entries, part, xml } = readDocx(previousBytes);
    setEntryText(entries, part, applyTextAsRevisions(xml, text));
    return writePackage(entries);
  },
  check(bytes) {
    try {
      readDocx(bytes);
      return { valid: true };
    } catch (error) {
      return { valid: false, reason: error.message, message: `${error.message} Paper Pal will not modify it.` };
    }
  },
  // One block per non-empty paragraph, so blocks tile the text with only
  // newlines between them.
  blocks(text) {
    const blocks = [];
    let start = 0;
    for (const line of String(text).split("\n")) {
      const end = start + line.length;
      if (line.trim()) {
        const index = blocks.length;
        blocks.push({ index, start, end, raw: line, id: `${index}-${sha(line).slice(0, 12)}`, kind: "paragraph" });
      }
      start = end + 1;
    }
    return blocks;
  },
  // Display is the text itself, one display character per source character:
  // a line break shows as a newline and an object as a box.
  render(raw) {
    const display = String(raw).replaceAll(LINE_BREAK, "\n").replaceAll(OBJECT, "□");
    return {
      display,
      displayStarts: Array.from(display, (_, index) => index),
      displayEnds: Array.from(display, (_, index) => index + 1),
      annotations: [],
      styles: [],
      hidden: false,
    };
  },
});
