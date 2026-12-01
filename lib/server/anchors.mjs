// Keeping comments attached to their text: finding a selection in a source,
// placing anchors, and rebasing open anchors when the source changes.

import { promises as fs } from "node:fs";
import path from "node:path";
import { blocksOf } from "../documents/index.mjs";
import { alignEdit, alignTexts, carriedOver, commonPrefixLength, commonSuffixLength, mapRangeThrough } from "../text-diff.mjs";
import { withoutCarriageReturns } from "../util.mjs";
import { requestsRoot } from "./context.mjs";
import { atomicWrite, rememberSource, sourceVersions } from "./storage.mjs";

export function selectionMatchFromAbsolute(blocks, absoluteStart, absoluteEnd) {
  const startBlock = blocks.find((block) => absoluteStart >= block.start && absoluteStart < block.end);
  const endProbe = Math.max(absoluteStart, absoluteEnd - 1);
  const endBlock = blocks.find((block) => endProbe >= block.start && endProbe < block.end);
  if (!startBlock || !endBlock) return null;
  return {
    block: startBlock,
    startBlock,
    endBlock,
    start: absoluteStart - startBlock.start,
    end: absoluteEnd - endBlock.start,
    absoluteStart,
    absoluteEnd,
  };
}

export function selectionSpanFromAbsoluteRange(blocks, absoluteStart, absoluteEnd) {
  const startBlock = blocks.find((block) => block.end > absoluteStart) || blocks.at(-1);
  const endBlock = [...blocks].reverse().find((block) => block.start < absoluteEnd) || blocks[0];
  if (!startBlock || !endBlock || endBlock.index < startBlock.index) return null;
  return {
    block: startBlock,
    startBlock,
    endBlock,
    start: Math.max(0, absoluteStart - startBlock.start),
    end: Math.max(0, absoluteEnd - endBlock.start),
    absoluteStart,
    absoluteEnd,
  };
}

// Where an open comment's passage is in `source` now. The anchor's offsets
// refer to the version of the file named by its etag. When that is the
// current text, or a version this server has seen and can align with it, the
// passage is valid exactly when the text at its (mapped) range is still the
// selected text, whatever changed around it; when that text differs, the
// commented text was edited (`edited`), and the answer is no match, never
// another place with the same words. When the alignment cannot follow the
// range (the text was cut and pasted elsewhere, or the change was too large
// to align), that is no evidence either way, and the strict search in
// anchorWithoutHistory decides, as it does for an anchor whose version is
// unknown (the file changed while the server was stopped).
export function findSelectionAnchor(source, blocks, selection) {
  const selectedText = String(selection?.selectedText || "");
  if (!selectedText) return { match: null, matchCount: 0 };
  const start = Number(selection?.absoluteStart);
  const end = Number(selection?.absoluteEnd);
  const hasRange = Number.isInteger(start) && Number.isInteger(end) && end > start;
  const version = String(selection?.documentEtag || selection?.sourceEtag || selection?.etag || "");
  if (hasRange && version && version === rememberSource(source)) return passageAt(source, blocks, start, end, selectedText);
  const previous = hasRange && version ? sourceVersions.get(version) : undefined;
  if (previous === undefined) return anchorWithoutHistory(source, blocks, selection, selectedText);
  const alignment = cachedAlignment(previous, source);
  const mapped = mapRangeThrough(alignment, start, end);
  if (mapped.status === "mapped") return passageAt(source, blocks, mapped.start, mapped.end, selectedText);
  // A server edit rewrote this passage (rebaseOpenAnchors): never searched for.
  if (selection.anchorChanged) return { match: null, matchCount: 0 };
  return anchorWithoutHistory(source, blocks, selection, selectedText, alignment);
}

function sameAnchorText(a, b) {
  return a === b || withoutCarriageReturns(a) === withoutCarriageReturns(b);
}

function passageAt(source, blocks, start, end, selectedText) {
  if (!sameAnchorText(source.slice(start, end), selectedText)) return { match: null, matchCount: 0, edited: true };
  const match = selectionMatchFromAbsolute(blocks, start, end) || selectionSpanFromAbsoluteRange(blocks, start, end);
  return match ? { match, matchCount: 1 } : { match: null, matchCount: 0 };
}

// `alignment`, when given, is the alignment of the anchor's own version with
// `source`: a hit that is text carried over unchanged from that version is
// another copy that was already there, not the passage moved, so it is
// never taken.
function anchorWithoutHistory(source, blocks, selection, selectedText, alignment = null) {
  const suppliedAbsoluteStart = Number(selection?.absoluteStart);
  const suppliedAbsoluteEnd = Number(selection?.absoluteEnd);
  if (Number.isInteger(suppliedAbsoluteStart) && Number.isInteger(suppliedAbsoluteEnd) && suppliedAbsoluteEnd > suppliedAbsoluteStart &&
      source.slice(suppliedAbsoluteStart, suppliedAbsoluteEnd) === selectedText) {
    const directMatch = selectionMatchFromAbsolute(blocks, suppliedAbsoluteStart, suppliedAbsoluteEnd) ||
      selectionSpanFromAbsoluteRange(blocks, suppliedAbsoluteStart, suppliedAbsoluteEnd);
    const stableStart = !selection.blockId || directMatch?.startBlock.id === selection.blockId;
    const stableEnd = !selection.endBlockId || directMatch?.endBlock.id === selection.endBlockId;
    // Same paragraph is not enough: offsets shifted by the distance between
    // two copies in it would point at the other copy.
    const sameOffsetInBlock = !Number.isInteger(selection.start) || directMatch?.start === Number(selection.start);
    if (directMatch && stableStart && stableEnd && sameOffsetInBlock) return { match: directMatch, matchCount: 1 };
  }
  const direct = Number.isInteger(selection?.blockIndex)
    ? blocks[selection.blockIndex]
    : blocks.find((block) => block.id === selection?.blockId);
  if (direct) {
    const start = Number(selection.start);
    const end = Number(selection.end);
    const exactRange = Number.isInteger(start) && Number.isInteger(end) && end > start &&
      direct.raw.slice(start, end) === selectedText;
    const stableBlock = !selection.blockId || direct.id === selection.blockId;
    const prefixMatches = !selection.prefix || direct.raw.slice(Math.max(0, start - selection.prefix.length), start) === selection.prefix;
    const suffixMatches = !selection.suffix || direct.raw.slice(end, end + selection.suffix.length) === selection.suffix;
    if (exactRange && (stableBlock || (prefixMatches && suffixMatches))) {
      return { match: selectionMatchFromAbsolute(blocks, direct.start + start, direct.start + end), matchCount: 1 };
    }
  }

  // Last resort: the text must occur once, with the stored context agreeing
  // on both sides. A stored side shorter than the agreement length means the
  // passage sat that close to the file's edge.
  const prefix = withoutCarriageReturns(selection.prefix || "");
  const suffix = withoutCarriageReturns(selection.suffix || "");
  // Only a selection with no stored range and no context (an old chat
  // message) is taken on its text alone, as before.
  const textOnly = !prefix && !suffix && !selection.blockId && !Number.isInteger(suppliedAbsoluteStart);
  const matches = [];
  let cursor = 0;
  while (cursor <= source.length) {
    const absoluteStart = source.indexOf(selectedText, cursor);
    if (absoluteStart < 0) break;
    const absoluteEnd = absoluteStart + selectedText.length;
    const match = selectionMatchFromAbsolute(blocks, absoluteStart, absoluteEnd);
    if (match) matches.push(match);
    cursor = absoluteStart + Math.max(1, selectedText.length);
  }
  if (matches.length !== 1) return { match: null, matchCount: matches.length };
  const [only] = matches;
  if (alignment && carriedOver(alignment, only.absoluteStart, only.absoluteEnd)) return { match: null, matchCount: 1 };
  // Twice the length, so a CRLF file still yields as many characters.
  const before = withoutCarriageReturns(source.slice(Math.max(0, only.absoluteStart - 2 * prefix.length), only.absoluteStart));
  const after = withoutCarriageReturns(source.slice(only.absoluteEnd, only.absoluteEnd + 2 * suffix.length));
  // Text moved by cut and paste (a hit in new text, see above) keeps its own
  // line but not what surrounded it, so there agreement up to a line break
  // is enough.
  const toLineBreak = (agreedText) => Boolean(alignment) && agreedText.includes("\n");
  const prefixAgreement = commonSuffixLength(prefix, before);
  const suffixAgreement = commonPrefixLength(suffix, after);
  const sideAgrees = (stored, agreement, available, agreedText) => toLineBreak(agreedText) || (stored.length >= ANCHOR_CONTEXT_AGREEMENT
    ? agreement >= ANCHOR_CONTEXT_AGREEMENT
    : agreement === stored.length && available === stored.length);
  const agrees = textOnly || (
    sideAgrees(prefix, prefixAgreement, before.length, prefix.slice(prefix.length - prefixAgreement)) &&
    sideAgrees(suffix, suffixAgreement, after.length, suffix.slice(0, suffixAgreement))
  );
  return { match: agrees ? only : null, matchCount: 1 };
}

// Characters of stored context that must still read the same on each side
// before the last-resort search takes a hit. A sentence end or a paragraph
// break (". ", "\n\n") agrees next to almost any sentence.
const ANCHOR_CONTEXT_AGREEMENT = 32;

const alignmentCache = new Map();

function cachedAlignment(oldText, newText) {
  const key = `${rememberSource(oldText)}>${rememberSource(newText)}`;
  let alignment = alignmentCache.get(key);
  if (!alignment) {
    alignment = alignTexts(oldText, newText);
    alignmentCache.set(key, alignment);
    while (alignmentCache.size > 32) alignmentCache.delete(alignmentCache.keys().next().value);
  }
  return alignment;
}

// The anchors of one comment that live in `relativePath`: its own passage,
// its proposal, and the linked changes of that proposal. `field` holds the
// anchor's text.
function commentAnchors(request, relativePath) {
  const anchors = [];
  if (request.path === relativePath) {
    anchors.push({ kind: "request", target: request, field: "selectedText" });
    if (request.proposal && Number.isInteger(request.proposal.absoluteStart)) {
      anchors.push({ kind: "proposal", target: request.proposal, field: "originalText" });
    }
  }
  for (const change of request.proposal?.linkedChanges || []) {
    if (change.path === relativePath) anchors.push({ kind: "linked", target: change, field: "selectedText" });
  }
  return anchors;
}

// What findSelectionAnchor needs for one anchor. A proposal or a linked
// change has only a range, its text and the etag of its version; the
// request's block position helps the no-history fallback for a proposal.
export function anchorLookup({ kind, target, field }, request) {
  if (kind === "request") return target;
  return {
    blockIndex: kind === "linked" ? target.blockIndex : request.blockIndex,
    ...(kind === "proposal" ? { start: request.start, end: request.end } : {}),
    selectedText: String(target[field] ?? ""),
    absoluteStart: target.absoluteStart,
    absoluteEnd: target.absoluteEnd,
    documentEtag: target.documentEtag || target.sourceEtag,
    anchorChanged: Boolean(target.anchorChanged),
  };
}

export function proposalLookup(request) {
  return anchorLookup({ kind: "proposal", target: request.proposal, field: "originalText" }, request);
}

const rangeOf = (match) => ({ start: match.absoluteStart, end: match.absoluteEnd });

// Stores `range` of `source` (version `etag`) as the anchor's place, with
// `changed` as its anchorChanged mark. Returns false, and changes nothing,
// when the stored position is already that one: the request file is then
// not rewritten, and the old etag keeps naming a version these offsets fit.
function placeAnchor(anchor, source, blocks, range, etag, changed = false) {
  const { kind, target, field } = anchor;
  const span = selectionMatchFromAbsolute(blocks, range.start, range.end) || selectionSpanFromAbsoluteRange(blocks, range.start, range.end);
  if (!span) return false;
  const position = {
    absoluteStart: range.start,
    absoluteEnd: range.end,
    [field]: source.slice(range.start, range.end),
    ...(kind === "request" ? {
      blockId: span.startBlock.id,
      blockIndex: span.startBlock.index,
      start: span.start,
      end: span.end,
      endBlockId: span.endBlock.id,
      endBlockIndex: span.endBlock.index,
    } : {}),
    ...(kind === "linked" ? { blockIndex: span.startBlock.index, endBlockIndex: span.endBlock.index } : {}),
  };
  // Moved offsets are always stored: after a restart the stored offsets are
  // all there is, and stale ones can point at another copy of the passage.
  const same = Object.entries(position).every(([name, value]) => target[name] === value) && Boolean(target.anchorChanged) === changed;
  if (same && (!changed || (target.documentEtag || target.sourceEtag) === etag)) return false;
  Object.assign(target, position, { documentEtag: etag });
  if (kind === "request") {
    target.prefix = source.slice(Math.max(0, range.start - 120), range.start);
    target.suffix = source.slice(range.end, Math.min(source.length, range.end + 120));
    target.blockText = source.slice(span.startBlock.start, span.endBlock.end);
  }
  if (changed) target.anchorChanged = true;
  else delete target.anchorChanged;
  return true;
}

// Keeps the stored offsets of every open comment in a file current when the
// file changes, the way rebaseDocumentReviewSelections does for confirmations.
// With `oldSource` (a write by this server) each anchor is found in the old
// text and moved through the edit; without it (an edit in another program,
// noticed by the change watcher) it is mapped from the version it names.
// Only evidence marks a passage anchorChanged: its range was followed and the
// text there differs, or the server's own edit (a known range) rewrote it and
// it is nowhere else. It is then refused, never moved to other text, and keeps
// the offsets of the last version that held it, so an Undo restores it. When
// the alignment cannot follow a range, the strict search decides, and a
// passage it does not find is left as it was.
// `oldBlocks` and `newBlocks` are the parsed texts when the caller has them.
export async function rebaseOpenAnchors(relativePath, oldSource, newSource, { edit = null, exceptIds = [], ...parsed } = {}) {
  const newEtag = rememberSource(newSource);
  const newBlocks = parsed.newBlocks || blocksOf(relativePath, newSource);
  const oldEtag = oldSource === null ? null : rememberSource(oldSource);
  const oldBlocks = oldSource === null ? null : parsed.oldBlocks || blocksOf(relativePath, oldSource);
  const alignment = oldSource === null ? null : alignEdit(oldSource, newSource, edit);
  const entries = (await fs.readdir(requestsRoot).catch(() => [])).filter((entry) => entry.endsWith(".json"));
  const contents = await Promise.all(entries.map((name) => fs.readFile(path.join(requestsRoot, name), "utf8").catch(() => null)));
  const writes = [];
  for (const [index, name] of entries.entries()) {
    const target = path.join(requestsRoot, name);
    let request;
    try {
      request = JSON.parse(contents[index]);
    } catch {
      continue;
    }
    if (!request || exceptIds.includes(request.id) || ["resolved", "deleted"].includes(request.status)) continue;
    let changed = false;
    for (const anchor of commentAnchors(request, relativePath)) {
      const lookup = anchorLookup(anchor, request);
      const text = lookup.selectedText;
      if (oldSource === null) {
        if ((lookup.documentEtag || lookup.sourceEtag) === newEtag) continue;
        const found = findSelectionAnchor(newSource, newBlocks, lookup);
        if (found.match) changed = placeAnchor(anchor, newSource, newBlocks, rangeOf(found.match), newEtag) || changed;
        else if (found.edited && !anchor.target.anchorChanged) {
          anchor.target.anchorChanged = true;
          changed = true;
        }
        continue;
      }
      const found = findSelectionAnchor(oldSource, oldBlocks, lookup);
      if (!found.match) continue;
      const range = rangeOf(found.match);
      const mapped = mapRangeThrough(alignment, range.start, range.end);
      if (mapped.status === "mapped") {
        changed = (sameAnchorText(newSource.slice(mapped.start, mapped.end), text)
          ? placeAnchor(anchor, newSource, newBlocks, mapped, newEtag)
          : placeAnchor(anchor, oldSource, oldBlocks, range, oldEtag, true)) || changed;
        continue;
      }
      const searched = anchorWithoutHistory(newSource, newBlocks, { ...lookup, absoluteStart: range.start, absoluteEnd: range.end }, text, alignment);
      if (searched.match) changed = placeAnchor(anchor, newSource, newBlocks, rangeOf(searched.match), newEtag) || changed;
      else if (edit && mapped.status === "changed") changed = placeAnchor(anchor, oldSource, oldBlocks, range, oldEtag, true) || changed;
    }
    if (changed) writes.push([target, `${JSON.stringify(request, null, 2)}\n`]);
  }
  // One pass over the changed files, side by side: every comment of a long
  // file moves when an edit near its start changes its length. The
  // manuscript write has already happened; a file that could not be written
  // is mapped again when it is next read.
  await Promise.all(writes.map(([target, text]) => atomicWrite(target, text).catch(() => {})));
}

// The message for a passage findSelectionAnchor no longer finds.
export const COMMENTED_TEXT_EDITED = "The commented text was edited, so select the passage again and leave a new comment.";

export function selectionAnchorPayload(pathValue, documentEtag, source, match, selectedText, message = null) {
  return {
    path: pathValue,
    documentEtag,
    blockId: match.block.id,
    blockIndex: match.block.index,
    start: match.start,
    end: match.end,
    endBlockId: match.endBlock.id,
    endBlockIndex: match.endBlock.index,
    absoluteStart: match.absoluteStart,
    absoluteEnd: match.absoluteEnd,
    selectedText,
    prefix: source.slice(Math.max(0, match.absoluteStart - 120), match.absoluteStart),
    suffix: source.slice(match.absoluteEnd, Math.min(source.length, match.absoluteEnd + 120)),
    selectedAt: message?.createdAt || new Date().toISOString(),
    messageId: message?.id || null,
  };
}
