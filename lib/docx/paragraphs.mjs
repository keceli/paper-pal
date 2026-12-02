// The paragraph model of a .docx body (word/document.xml).
//
// The editable text of a Word file is its outermost paragraphs, in document
// order (table cells included), joined by "\n". Inside a paragraph:
//   - text in runs, including runs inside existing tracked insertions, is text;
//   - a tab is "\t", a line break U+2028, a non-breaking hyphen U+2011, a soft
//     hyphen U+00AD;
//   - tracked deletions, bookmarks, proofing marks and properties take no
//     space and are copied through unchanged;
//   - content Paper Pal must not rewrite (fields, hyperlinks, equations,
//     content controls, drawings, footnote references, symbols, page breaks)
//     is locked: it shows as its text, or as U+FFFC for an object, and an edit
//     that touches it is refused.
//
// Every unit keeps its exact XML so a paragraph can be written back with only
// the edited runs changed (see revisions.mjs).

import { attribute, decodeText, matchElements, tokenize } from "./xml.mjs";

export const LINE_BREAK = "\u2028";
export const OBJECT = "\uFFFC";

// Paragraph children that are shown but locked.
const LOCKED_CONTAINERS = new Set([
  "w:hyperlink", "w:fldSimple", "w:sdt", "w:smartTag", "w:customXml", "w:moveTo",
  "m:oMath", "m:oMathPara", "w:dir", "w:bdo",
]);
// Paragraph children that are deleted text: no space, copied through.
const DELETED_CONTAINERS = new Set(["w:del", "w:moveFrom"]);
// Run children that stand for one locked object character.
const OBJECT_ELEMENTS = new Set([
  "w:drawing", "w:pict", "w:object", "w:sym", "w:footnoteReference", "w:endnoteReference",
  "w:ptab", "w:separator", "w:continuationSeparator", "w:ruby",
  "w:pgNum", "w:dayShort", "w:monthShort", "w:yearShort", "w:dayLong", "w:monthLong", "w:yearLong",
  "w:annotationRef", "w:footnoteRef", "w:endnoteRef", "w:alternateContent", "mc:AlternateContent",
]);
const CHAR_ELEMENTS = { "w:tab": "\t", "w:cr": LINE_BREAK, "w:noBreakHyphen": "\u2011", "w:softHyphen": "\u00AD" };

// Direct children of the element opened at `openIndex`, as [first, last]
// token index pairs.
function* childRanges(tokens, closing, openIndex) {
  const end = closing.get(openIndex) ?? openIndex;
  for (let index = openIndex + 1; index < end;) {
    const token = tokens[index];
    if (token.type === "open") {
      const close = closing.get(index) ?? index;
      yield [index, close];
      index = close + 1;
    } else {
      yield [index, index];
      index += 1;
    }
  }
}

// Visible text of a locked container, for display. Objects count as one
// U+FFFC; deleted and hidden text is skipped.
function visibleText(xml, tokens, closing, first, last) {
  let text = "";
  for (let index = first; index <= last; index += 1) {
    const token = tokens[index];
    if (token.type === "open" && (OBJECT_ELEMENTS.has(token.name) || DELETED_CONTAINERS.has(token.name) || token.name === "w:instrText" || token.name === "w:delText")) {
      if (OBJECT_ELEMENTS.has(token.name)) text += OBJECT;
      index = closing.get(index) ?? index;
    } else if (token.type === "open" && (token.name === "w:t" || token.name === "m:t")) {
      const close = closing.get(index) ?? index;
      for (let inner = index + 1; inner < close; inner += 1) if (tokens[inner].type === "text") text += decodeText(xml.slice(tokens[inner].start, tokens[inner].end));
      index = close;
    } else if (token.type === "empty") {
      if (OBJECT_ELEMENTS.has(token.name)) text += OBJECT;
      else if (token.name === "w:br") text += attribute(xml.slice(token.start, token.end), "w:type") ? OBJECT : LINE_BREAK;
      else if (CHAR_ELEMENTS[token.name]) text += CHAR_ELEMENTS[token.name];
    }
  }
  return text;
}

function parseRun(xml, tokens, closing, openIndex, wrapper, field) {
  const open = tokens[openIndex];
  const unit = {
    type: "run",
    wrapper,
    openTag: xml.slice(open.start, open.end),
    rPr: "",
    items: [],
    locked: field.depth > 0,
  };
  if (open.type === "empty") return { ...unit, openTag: xml.slice(open.start, open.end).replace(/\s*\/>$/, ">") };
  for (const [first, last] of childRanges(tokens, closing, openIndex)) {
    const token = tokens[first];
    const raw = xml.slice(token.start, tokens[last].end);
    if (token.type === "text") {
      // Whitespace between run children is not text in WordprocessingML.
      unit.items.push({ kind: "raw", text: "", raw });
    } else if (token.name === "w:rPr") {
      unit.rPr = raw;
    } else if (token.name === "w:t") {
      let text = "";
      for (let index = first + 1; index < last; index += 1) if (tokens[index].type === "text") text += decodeText(xml.slice(tokens[index].start, tokens[index].end));
      unit.items.push({ kind: "text", text, raw });
    } else if (token.name === "w:fldChar") {
      const type = attribute(raw, "w:fldCharType");
      if (type === "begin") field.depth += 1;
      else if (type === "end") field.depth = Math.max(0, field.depth - 1);
      unit.locked = true;
      unit.items.push({ kind: "raw", text: "", raw });
    } else if (token.name === "w:instrText" || token.name === "w:delInstrText") {
      unit.locked = true;
      unit.items.push({ kind: "raw", text: "", raw });
    } else if (token.name === "w:br") {
      const pageOrColumn = Boolean(attribute(raw, "w:type")) && attribute(raw, "w:type") !== "textWrapping";
      unit.items.push({ kind: "char", text: pageOrColumn ? OBJECT : LINE_BREAK, raw, locked: pageOrColumn });
    } else if (CHAR_ELEMENTS[token.name] !== undefined) {
      unit.items.push({ kind: "char", text: CHAR_ELEMENTS[token.name], raw });
    } else if (OBJECT_ELEMENTS.has(token.name)) {
      unit.items.push({ kind: "char", text: OBJECT, raw, locked: true });
    } else {
      // A comment's reference mark, lastRenderedPageBreak and anything
      // unknown: no text, copied through.
      unit.items.push({ kind: "raw", text: "", raw });
    }
  }
  return unit;
}

function parseParagraph(xml, tokens, closing, openIndex) {
  const open = tokens[openIndex];
  const paragraph = {
    start: open.start,
    end: open.type === "empty" ? open.end : tokens[closing.get(openIndex)].end,
    openTag: open.type === "empty" ? xml.slice(open.start, open.end).replace(/\s*\/>$/, ">") : xml.slice(open.start, open.end),
    units: [],
    style: null,
  };
  const field = { depth: 0 };
  const addChildren = (parentIndex, wrapper) => {
    for (const [first, last] of childRanges(tokens, closing, parentIndex)) {
      const token = tokens[first];
      const raw = xml.slice(token.start, tokens[last].end);
      if (token.type === "text") {
        paragraph.units.push({ type: "opaque", wrapper, raw, text: "", locked: false });
      } else if (token.name === "w:r") {
        paragraph.units.push(parseRun(xml, tokens, closing, first, wrapper, field));
      } else if (token.name === "w:ins" && !wrapper && token.type === "open") {
        addChildren(first, { openTag: xml.slice(token.start, token.end), name: "w:ins" });
      } else if (token.name === "w:pPr") {
        const style = /<w:pStyle\b[^>]*\bw:val\s*=\s*"([^"]*)"/.exec(raw);
        paragraph.style = style ? decodeText(style[1]) : null;
        paragraph.units.push({ type: "opaque", wrapper, raw, text: "", locked: false });
      } else if (DELETED_CONTAINERS.has(token.name)) {
        paragraph.units.push({ type: "opaque", wrapper, raw, text: "", locked: false });
      } else if (LOCKED_CONTAINERS.has(token.name) || token.name === "w:ins") {
        paragraph.units.push({ type: "opaque", wrapper, raw, text: visibleText(xml, tokens, closing, first, last), locked: true });
      } else {
        // Bookmarks, comment ranges, proofing marks, permissions: no text.
        paragraph.units.push({ type: "opaque", wrapper, raw, text: "", locked: false });
      }
    }
  };
  if (open.type === "open") addChildren(openIndex, null);
  paragraph.fields = open.type === "open" ? fieldInstructions(xml, tokens, openIndex, closing.get(openIndex) ?? openIndex) : [];
  paragraph.text = paragraph.units.map(unitText).join("");
  paragraph.locked = lockedRanges(paragraph.units);
  return paragraph;
}

// The instructions of the fields in a paragraph, in order: the text between a
// field's begin and separate marks (`w:instrText`, possibly over several
// runs, innermost field first when nested) and `w:fldSimple`'s `w:instr`.
// Zotero's Word plugin keeps each citation's data here.
function fieldInstructions(xml, tokens, first, last) {
  const done = [];
  const open = [];
  for (let index = first; index <= last; index += 1) {
    const token = tokens[index];
    if (token.type !== "open" && token.type !== "empty") continue;
    const tag = xml.slice(token.start, token.end);
    if (token.name === "w:fldChar") {
      const type = attribute(tag, "w:fldCharType");
      if (type === "begin") open.push("");
      else if (type === "end" && open.length) done.push(open.pop());
    } else if (token.name === "w:instrText" && token.type === "open" && open.length) {
      for (let inner = index + 1; tokens[inner] && tokens[inner].type === "text"; inner += 1) {
        open[open.length - 1] += decodeText(xml.slice(tokens[inner].start, tokens[inner].end));
      }
    } else if (token.name === "w:fldSimple") {
      const instruction = attribute(tag, "w:instr");
      if (instruction) done.push(instruction);
    }
  }
  return done.map((instruction) => instruction.trim()).filter(Boolean);
}

export function unitText(unit) {
  return unit.type === "run" ? unit.items.map((item) => item.text).join("") : unit.text;
}

// [start, end) ranges of the paragraph text that must not be edited.
function lockedRanges(units) {
  const ranges = [];
  let offset = 0;
  const add = (start, end) => {
    if (end <= start) return;
    const last = ranges.at(-1);
    if (last && last[1] >= start) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  };
  for (const unit of units) {
    if (unit.type === "run") {
      for (const item of unit.items) {
        if (unit.locked || item.locked) add(offset, offset + item.text.length);
        offset += item.text.length;
      }
    } else {
      if (unit.locked) add(offset, offset + unit.text.length);
      offset += unit.text.length;
    }
  }
  return ranges;
}

// Parse word/document.xml. Returns { xml, paragraphs, text }.
export function parseDocumentXml(xml) {
  const tokens = tokenize(xml);
  const closing = matchElements(tokens);
  const paragraphs = [];
  let skipUntil = -1;
  tokens.forEach((token, index) => {
    if (index <= skipUntil || token.name !== "w:p" || (token.type !== "open" && token.type !== "empty")) return;
    paragraphs.push(parseParagraph(xml, tokens, closing, index));
    // Paragraphs nested in this one (text boxes) belong to its locked content.
    if (token.type === "open") skipUntil = closing.get(index) ?? index;
  });
  return { xml, paragraphs, text: paragraphs.map((paragraph) => paragraph.text).join("\n") };
}

// Heading level from a paragraph style id ("Heading1", "Title"), or 0.
export function headingLevel(style) {
  if (!style) return 0;
  if (/^title$/i.test(style)) return 1;
  const match = /^heading\s*(\d)$/i.exec(style);
  return match ? Number(match[1]) : 0;
}
