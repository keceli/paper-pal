// Text alignment between two versions of a source: line then word matching,
// edit spans, and mapping ranges from the old text to the new one.
// Pure functions: no file system, no server state.

import { withoutCarriageReturns } from "./util.mjs";

export function commonPrefixLength(a, b) {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length += 1;
  return length;
}

export function commonSuffixLength(a, b) {
  let length = 0;
  while (length < a.length && length < b.length && a[a.length - 1 - length] === b[b.length - 1 - length]) length += 1;
  return length;
}

// How two versions of a text line up: `segments` are equal stretches
// [oldStart, newStart, length]; `unknown` are regions [oldStart, oldEnd,
// newStart, newEnd] too large to align, where nothing is known. Everything
// else was compared and changed. The shared head and tail come first, then
// lines (a line ending converted between CRLF and LF still matches), then
// words inside the lines that differ, with the page's word tokens. Pieces
// are matched by unique pieces first (patience diff), so the work grows with
// the size of the changes, not of the file.
export function alignTexts(oldText, newText) {
  const alignment = { segments: [], unknown: [] };
  const head = commonPrefixLength(oldText, newText);
  const tail = commonSuffixLength(oldText.slice(head), newText.slice(head));
  if (head) alignment.segments.push([0, 0, head]);
  alignLines(oldText, newText, head, oldText.length - tail, head, newText.length - tail, alignment);
  if (tail) alignment.segments.push([oldText.length - tail, newText.length - tail, tail]);
  return alignment;
}

function textPieces(text, from, to, pattern) {
  const pieces = [];
  pattern.lastIndex = 0;
  const slice = text.slice(from, to);
  for (const found of slice.matchAll(pattern)) pieces.push({ at: from + found.index, text: found[0] });
  return pieces;
}

const LINE_PIECES = /[^\n]*\n|[^\n]+$/g;

const WORD_PIECES = /\s+|[A-Za-z0-9]+(?:[-’'][A-Za-z0-9]+)*|./gu;

function alignLines(oldText, newText, oldFrom, oldTo, newFrom, newTo, alignment) {
  const oldLines = textPieces(oldText, oldFrom, oldTo, LINE_PIECES);
  const newLines = textPieces(newText, newFrom, newTo, LINE_PIECES);
  const key = (line) => withoutCarriageReturns(line.text);
  const { pairs } = matchPieces(oldLines.map(key), newLines.map(key));
  let oldAt = oldFrom;
  let newAt = newFrom;
  const gap = (oldStop, newStop) => {
    if (oldStop > oldAt && newStop > newAt) alignWords(oldText, newText, oldAt, oldStop, newAt, newStop, alignment);
  };
  for (const [i, j] of pairs) {
    const oldLine = oldLines[i];
    const newLine = newLines[j];
    gap(oldLine.at, newLine.at);
    if (oldLine.text === newLine.text) {
      alignment.segments.push([oldLine.at, newLine.at, oldLine.text.length]);
    } else {
      // Same line with another ending: the text, then the "\n".
      const content = key(oldLine).length - 1;
      if (content > 0) alignment.segments.push([oldLine.at, newLine.at, content]);
      alignment.segments.push([oldLine.at + oldLine.text.length - 1, newLine.at + newLine.text.length - 1, 1]);
    }
    oldAt = oldLine.at + oldLine.text.length;
    newAt = newLine.at + newLine.text.length;
  }
  gap(oldTo, newTo);
}

function alignWords(oldText, newText, oldFrom, oldTo, newFrom, newTo, alignment) {
  const oldWords = textPieces(oldText, oldFrom, oldTo, WORD_PIECES);
  const newWords = textPieces(newText, newFrom, newTo, WORD_PIECES);
  const { pairs, unresolved } = matchPieces(oldWords.map((word) => word.text), newWords.map((word) => word.text));
  for (const [i, j] of pairs) {
    const last = alignment.segments.at(-1);
    const oldAt = oldWords[i].at;
    const newAt = newWords[j].at;
    if (last && last[0] + last[2] === oldAt && last[1] + last[2] === newAt) last[2] += oldWords[i].text.length;
    else alignment.segments.push([oldAt, newAt, oldWords[i].text.length]);
  }
  const edge = (pieces, index, to) => (index < pieces.length ? pieces[index].at : to);
  for (const [a0, a1, b0, b1] of unresolved) {
    alignment.unknown.push([edge(oldWords, a0, oldTo), edge(oldWords, a1, oldTo), edge(newWords, b0, newTo), edge(newWords, b1, newTo)]);
  }
}

// Index pairs of equal pieces, in order. Shared ends are matched directly; a
// small remainder by a longest-common-subsequence table; a large one by the
// pieces that occur once on each side and keep their order, and then the
// stretches between those. A large stretch with no such piece is unresolved.
const MATCH_TABLE_CELLS = 250000;

function matchPieces(oldPieces, newPieces) {
  const pairs = [];
  const unresolved = [];
  const stack = [[0, oldPieces.length, 0, newPieces.length]];
  while (stack.length) {
    let [a0, a1, b0, b1] = stack.pop();
    while (a0 < a1 && b0 < b1 && oldPieces[a0] === newPieces[b0]) pairs.push([a0++, b0++]);
    while (a1 > a0 && b1 > b0 && oldPieces[a1 - 1] === newPieces[b1 - 1]) pairs.push([--a1, --b1]);
    if (a0 === a1 || b0 === b1) continue;
    if ((a1 - a0) * (b1 - b0) <= MATCH_TABLE_CELLS) {
      pairs.push(...tablePairs(oldPieces, newPieces, a0, a1, b0, b1));
      continue;
    }
    const anchors = uniqueAnchors(oldPieces, newPieces, a0, a1, b0, b1);
    if (!anchors.length) {
      unresolved.push([a0, a1, b0, b1]);
      continue;
    }
    let previousA = a0;
    let previousB = b0;
    for (const [i, j] of anchors) {
      pairs.push([i, j]);
      stack.push([previousA, i, previousB, j]);
      previousA = i + 1;
      previousB = j + 1;
    }
    stack.push([previousA, a1, previousB, b1]);
  }
  pairs.sort((x, y) => x[0] - y[0]);
  return { pairs, unresolved };
}

function tablePairs(oldPieces, newPieces, a0, a1, b0, b1) {
  const rows = a1 - a0;
  const columns = b1 - b0;
  const table = Array.from({ length: rows + 1 }, () => new Uint16Array(columns + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      table[i][j] = oldPieces[a0 + i] === newPieces[b0 + j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (oldPieces[a0 + i] === newPieces[b0 + j]) {
      pairs.push([a0 + i, b0 + j]);
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
    else j += 1;
  }
  return pairs;
}

// Pieces that occur exactly once in both ranges, reduced to the longest run
// that keeps the same order on both sides.
function uniqueAnchors(oldPieces, newPieces, a0, a1, b0, b1) {
  const counts = new Map();
  for (let i = a0; i < a1; i += 1) {
    const entry = counts.get(oldPieces[i]) || { old: 0, new: 0, i: -1, j: -1 };
    entry.old += 1;
    entry.i = i;
    counts.set(oldPieces[i], entry);
  }
  for (let j = b0; j < b1; j += 1) {
    const entry = counts.get(newPieces[j]);
    if (!entry) continue;
    entry.new += 1;
    entry.j = j;
  }
  const candidates = [...counts.values()].filter((entry) => entry.old === 1 && entry.new === 1).sort((x, y) => x.i - y.i);
  // Longest increasing subsequence of j (patience sorting).
  const tails = [];
  const previous = new Array(candidates.length);
  for (const [index, entry] of candidates.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (candidates[tails[middle]].j < entry.j) low = middle + 1;
      else high = middle;
    }
    previous[index] = low > 0 ? tails[low - 1] : -1;
    tails[low] = index;
  }
  const anchors = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]) anchors.push([candidates[index].i, candidates[index].j]);
  return anchors.reverse();
}

// An edit whose range is known keeps everything outside it in place; only
// the replaced text and its replacement are aligned.
export function alignEdit(oldText, newText, edit) {
  if (!edit) return alignTexts(oldText, newText);
  const inner = alignTexts(oldText.slice(edit.start, edit.end), newText.slice(edit.start, edit.replacementEnd));
  const alignment = {
    segments: [
      ...(edit.start ? [[0, 0, edit.start]] : []),
      ...inner.segments.map(([oldStart, newStart, length]) => [edit.start + oldStart, edit.start + newStart, length]),
      ...(oldText.length > edit.end ? [[edit.end, edit.replacementEnd, oldText.length - edit.end]] : []),
    ],
    unknown: inner.unknown.map(([o0, o1, n0, n1]) => [edit.start + o0, edit.start + o1, edit.start + n0, edit.start + n1]),
  };
  return alignment;
}

// The same edit seen from the new text back to the old one (Undo, rollback).
export function reverseEdit(edit) {
  return edit ? { start: edit.start, end: edit.replacementEnd, replacementEnd: edit.end } : null;
}

// "mapped" when both ends fall in equal stretches (whether the text between
// them survived is the caller's check), "unknown" when an end falls where the
// alignment gave up, "changed" when an end's text was compared and changed.
export function mapRangeThrough(alignment, start, end) {
  const locate = (offset, isEnd) => {
    const inside = (from, length) => (isEnd ? offset > from && offset <= from + length : offset >= from && offset < from + length);
    const segment = alignment.segments.find(([oldStart, , length]) => inside(oldStart, length));
    if (segment) return { offset: segment[1] + offset - segment[0] };
    return { unknown: alignment.unknown.some(([oldStart, oldEnd]) => inside(oldStart, oldEnd - oldStart)) };
  };
  const from = locate(start, false);
  const to = locate(end, true);
  if (from.offset !== undefined && to.offset !== undefined && to.offset > from.offset) {
    return { status: "mapped", start: from.offset, end: to.offset };
  }
  return { status: from.unknown || to.unknown ? "unknown" : "changed" };
}

// True when [start, end) of the new text is old text carried over unchanged.
export function carriedOver(alignment, start, end) {
  return alignment.segments.some(([, newStart, length]) => start >= newStart && end <= newStart + length);
}
