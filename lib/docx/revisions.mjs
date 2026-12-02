// Writing edited paragraph text back into word/document.xml as tracked
// changes. Only paragraphs whose text changed are rewritten, and inside them
// only the runs an edit touches are split: removed text goes into <w:del>,
// new text into <w:ins> with the formatting of the text before it. Text that
// was itself a tracked insertion is simply removed, as Word does when you
// delete inserted text. Everything else is copied byte for byte.

import { alignTexts } from "../text-diff.mjs";
import { LINE_BREAK, OBJECT, parseDocumentXml, unitText } from "./paragraphs.mjs";
import { encodeAttribute, encodeText } from "./xml.mjs";

const NOT_SAFE = "Paper Pal could not write this change into the Word file safely, so nothing was saved. Make this change in Word.";

const WORD = /[\p{L}\p{N}_'\u2019-]/u;
const isWord = (character) => Boolean(character) && WORD.test(character);

// Changed stretches of one paragraph: { start, end, insert } in old offsets,
// widened to whole words so that a reviewer sees "sparse" -> "dense" rather
// than "spar" -> "den" around a kept "se".
function hunks(oldText, newText) {
  const { segments } = alignTexts(oldText, newText);
  const sorted = [...segments].sort((a, b) => a[0] - b[0]);
  const raw = [];
  let oldAt = 0;
  let newAt = 0;
  for (const [oldStart, newStart, length] of [...sorted, [oldText.length, newText.length, 0]]) {
    if (oldStart > oldAt || newStart > newAt) raw.push({ start: oldAt, end: oldStart, insert: newText.slice(newAt, newStart) });
    oldAt = oldStart + length;
    newAt = newStart + length;
  }
  const result = [];
  raw.forEach((hunk, index) => {
    let { start, end, insert } = hunk;
    // Text between hunks is the same in both versions, so widening a hunk
    // moves that text into both its removed and its inserted part. A hunk
    // never widens past its neighbours, whose text is not the old text.
    const leftLimit = result.at(-1)?.end ?? 0;
    const rightLimit = raw[index + 1]?.start ?? oldText.length;
    while (start > leftLimit && isWord(oldText[start - 1]) && (isWord(oldText[start]) && start < end || isWord(insert[0]))) {
      start -= 1;
      insert = oldText[start] + insert;
    }
    while (end < rightLimit && isWord(oldText[end]) && (isWord(oldText[end - 1]) && end > start || isWord(insert.at(-1)))) {
      insert += oldText[end];
      end += 1;
    }
    const previous = result.at(-1);
    if (previous && previous.end === start) {
      previous.insert += insert;
      previous.end = end;
    } else {
      result.push({ start, end, insert });
    }
  });
  return result;
}

function assertEditable(paragraph, edits) {
  for (const edit of edits) {
    if (edit.insert.includes(OBJECT)) throw new Error("The new text contains an object placeholder. Pictures, equations and other objects can only be added in Word.");
    // Word refuses control characters other than tab in text.
    if (/[\u0000-\u0008\u000B-\u001F]/.test(edit.insert)) throw new Error("The new text contains a control character that a Word file cannot hold.");
    for (const [lockStart, lockEnd] of paragraph.locked) {
      const touches = edit.end > edit.start
        ? edit.start < lockEnd && lockStart < edit.end
        : lockStart < edit.start && edit.start < lockEnd;
      if (touches) {
        throw new Error("This change touches a field, link, equation or object in the Word file. Paper Pal leaves those alone: edit the text around it, or make this change in Word.");
      }
    }
  }
}

function runContent(text) {
  return text.split(/(\t|\u2028|\u2011|\u00AD)/).filter(Boolean).map((piece) => {
    if (piece === "\t") return "<w:tab/>";
    if (piece === LINE_BREAK) return "<w:br/>";
    if (piece === "\u2011") return "<w:noBreakHyphen/>";
    if (piece === "\u00AD") return "<w:softHyphen/>";
    return `<w:t xml:space="preserve">${encodeText(piece)}</w:t>`;
  }).join("");
}

function rewriteParagraph(paragraph, edits, revision) {
  // Old-text offset where each unit starts.
  const starts = [];
  let offset = 0;
  for (const unit of paragraph.units) {
    starts.push(offset);
    offset += unitText(unit).length;
  }
  const runAt = (position) => {
    for (let index = paragraph.units.length - 1; index >= 0; index -= 1) {
      const unit = paragraph.units[index];
      const length = unitText(unit).length;
      if (unit.type === "run" && length && starts[index] <= position && position < starts[index] + length) return unit;
    }
    return null;
  };
  const insertion = (edit) => {
    const source = (edit.start > 0 ? runAt(edit.start - 1) : null) || runAt(edit.start);
    return `<w:ins ${revision.attributes()}><w:r>${source?.rPr || ""}${runContent(edit.insert)}</w:r></w:ins>`;
  };
  const deletedAt = (position) => edits.some((edit) => edit.start <= position && position < edit.end);

  let out = paragraph.openTag;
  let wrapper = null;
  const opened = new Set();
  const put = (xml, nextWrapper) => {
    if (nextWrapper !== wrapper) {
      if (wrapper) out += "</w:ins>";
      if (nextWrapper) {
        out += opened.has(nextWrapper) ? revision.freshId(nextWrapper.openTag) : nextWrapper.openTag;
        opened.add(nextWrapper);
      }
      wrapper = nextWrapper;
    }
    out += xml;
  };
  let pending = edits.filter((edit) => edit.insert);
  // Insertions due before text at `position`: those whose removed range ends there or before.
  const flush = (position) => {
    const due = pending.filter((edit) => edit.end <= position);
    for (const edit of due) put(insertion(edit), null);
    pending = pending.filter((edit) => edit.end > position);
  };

  paragraph.units.forEach((unit, index) => {
    const start = starts[index];
    const length = unitText(unit).length;
    if (unit.type !== "run") {
      if (length) flush(start);
      put(unit.raw, unit.wrapper);
      return;
    }
    const end = start + length;
    const cuts = edits.flatMap((edit) => [edit.start, edit.end]).filter((cut) => cut > start && cut < end).sort((a, b) => a - b);
    const touched = edits.some((edit) => edit.end > edit.start && edit.start < end && start < edit.end);
    if (!touched && !cuts.length) {
      if (length) flush(start);
      put(`${unit.openTag}${unit.rPr}${unit.items.map((item) => item.raw).join("")}</w:r>`, unit.wrapper);
      return;
    }
    // Split text items at the cuts, then group neighbours by removed or kept.
    const groups = [];
    let position = start;
    for (const item of unit.items) {
      const pieces = [];
      if (item.kind === "text" && item.text) {
        let from = 0;
        for (const cut of cuts) {
          if (cut > position + from && cut < position + item.text.length) {
            pieces.push(item.text.slice(from, cut - position));
            from = cut - position;
          }
        }
        pieces.push(item.text.slice(from));
      } else {
        pieces.push(null);
      }
      for (const piece of pieces) {
        const text = piece ?? item.text;
        const removed = text.length > 0 && deletedAt(position);
        const last = groups.at(-1);
        const entry = { item, piece, text, at: position };
        // A cut starts a new group, so an insertion due there lands in place.
        const boundary = text.length > 0 && cuts.includes(position);
        if (last && !boundary && (last.removed === removed || !text.length)) last.entries.push(entry);
        else groups.push({ removed, start: position, entries: [entry] });
        position += text.length;
      }
    }
    for (const group of groups) {
      const groupLength = group.entries.reduce((sum, entry) => sum + entry.text.length, 0);
      if (groupLength) flush(group.start);
      if (group.removed && unit.wrapper) {
        // Removing tracked-inserted text deletes it, but marks in the run
        // (a comment reference, a bookmark) stay, or Word would lose them.
        const marks = group.entries.filter(({ item }) => item.kind === "raw" && item.raw.trim()).map(({ item }) => item.raw).join("");
        if (marks) put(`${unit.openTag}${unit.rPr}${marks}</w:r>`, unit.wrapper);
        continue;
      }
      const content = group.entries.map(({ item, piece, text }) => {
        if (item.kind !== "text") return item.raw;
        if (group.removed) return `<w:delText xml:space="preserve">${encodeText(text)}</w:delText>`;
        return piece === null || piece === item.text ? item.raw : `<w:t xml:space="preserve">${encodeText(text)}</w:t>`;
      }).join("");
      const run = `${unit.openTag}${unit.rPr}${content}</w:r>`;
      if (group.removed) put(`<w:del ${revision.attributes()}>${run}</w:del>`, null);
      else put(run, unit.wrapper);
    }
  });
  flush(Infinity);
  put("", null);
  return `${out}</w:p>`;
}

// Apply `newText` (the editable text of the document, see paragraphs.mjs) to
// `xml` as tracked changes. Returns the new XML.
export function applyTextAsRevisions(xml, newText, { author = "Paper Pal", date = new Date() } = {}) {
  const document = parseDocumentXml(xml);
  const newParagraphs = String(newText).split("\n");
  if (newParagraphs.length !== document.paragraphs.length) {
    throw new Error("Adding or removing paragraphs in a Word file is not supported yet. Make that change in Word, then reload.");
  }
  // Above every id in the part. A loop, not Math.max(...ids): a long
  // document can hold more ids than a call takes arguments.
  let nextId = 1;
  for (const match of xml.matchAll(/\bw:id\s*=\s*"(\d+)"/g)) nextId = Math.max(nextId, Number(match[1]) + 1);
  const stamp = `${date.toISOString().slice(0, 19)}Z`;
  const revision = {
    attributes: () => `w:id="${nextId++}" w:author="${encodeAttribute(author)}" w:date="${stamp}"`,
    freshId: (openTag) => openTag.replace(/(\sw:id\s*=\s*")[^"]*(")/, `$1${nextId++}$2`),
  };
  let out = "";
  let cursor = 0;
  document.paragraphs.forEach((paragraph, index) => {
    const next = newParagraphs[index];
    if (next === paragraph.text) return;
    const edits = hunks(paragraph.text, next);
    assertEditable(paragraph, edits);
    out += xml.slice(cursor, paragraph.start) + rewriteParagraph(paragraph, edits, revision);
    cursor = paragraph.end;
  });
  out += xml.slice(cursor);
  // The written file must read back as exactly the text that was asked for.
  if (parseDocumentXml(out).text !== newText) throw new Error(NOT_SAFE);
  return out;
}
