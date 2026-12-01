// Direct edits and reading progress: merging a saved block with the disk,
// locating an edited paragraph, review selections, confirmations and tracked
// changes.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TEMP_PREFIX } from "../../names.mjs";
import { blocksOf, renderOf } from "../documents/index.mjs";
import { assertNoNestedHeadingCommands } from "../latex/blocks.mjs";
import { nearestBlock, selectionAnchorBlock } from "../latex/blocks.mjs";
import { trackedChangeGroups } from "../latex/display.mjs";
import { sha } from "../util.mjs";
import { scheduleCompile } from "./compile.mjs";
import { HttpError, resolveDocument } from "./context.mjs";
import { cachedProjectReferences, documentMacros, documentPayload } from "./document.mjs";
import { emit } from "./http.mjs";
import { execFilePromise } from "./processes.mjs";
import { readSourceText, writeSource } from "./sources.mjs";
import {
  assertSourcesWritable,
  pushUndoAction,
  readState,
  reviewStateSnapshot,
  sameSnapshot,
  writeState,
} from "./storage.mjs";

function singleChangeSpan(baseText, changedText) {
  let start = 0;
  while (start < baseText.length && start < changedText.length && baseText[start] === changedText[start]) start += 1;
  let suffix = 0;
  while (
    suffix < baseText.length - start &&
    suffix < changedText.length - start &&
    baseText[baseText.length - 1 - suffix] === changedText[changedText.length - 1 - suffix]
  ) suffix += 1;
  return {
    start,
    end: baseText.length - suffix,
    replacement: changedText.slice(start, changedText.length - suffix),
  };
}

function mergeDisjointTextChanges(baseText, localText, diskText) {
  const local = singleChangeSpan(baseText, localText);
  const disk = singleChangeSpan(baseText, diskText);
  if (local.start === disk.start && local.end === disk.end && local.replacement === disk.replacement) return localText;
  const overlaps = (left, right) => {
    const leftInsertion = left.start === left.end;
    const rightInsertion = right.start === right.end;
    if (leftInsertion && rightInsertion) return left.start === right.start;
    if (leftInsertion) return left.start >= right.start && left.start <= right.end;
    if (rightInsertion) return right.start >= left.start && right.start <= left.end;
    return left.start < right.end && right.start < left.end;
  };
  if (overlaps(local, disk)) return null;
  let merged = baseText;
  for (const change of [local, disk].sort((left, right) => right.start - left.start)) {
    merged = `${merged.slice(0, change.start)}${change.replacement}${merged.slice(change.end)}`;
  }
  return merged;
}

async function mergeBlockText(baseText, localText, diskText) {
  if (localText === diskText) return { clean: true, text: localText };
  if (localText === baseText) return { clean: true, text: diskText };
  if (diskText === baseText) return { clean: true, text: localText };
  const disjointMerge = mergeDisjointTextChanges(baseText, localText, diskText);
  if (disjointMerge !== null) return { clean: true, text: disjointMerge };
  const mergeRoot = await fs.mkdtemp(path.join(tmpdir(), `${TEMP_PREFIX}merge-`));
  const localPath = path.join(mergeRoot, "local.txt");
  const basePath = path.join(mergeRoot, "base.txt");
  const diskPath = path.join(mergeRoot, "disk.txt");
  try {
    await Promise.all([
      fs.writeFile(localPath, localText, "utf8"),
      fs.writeFile(basePath, baseText, "utf8"),
      fs.writeFile(diskPath, diskText, "utf8"),
    ]);
    const result = await execFilePromise("git", ["merge-file", "--stdout", localPath, basePath, diskPath], { cwd: mergeRoot });
    if (result.code === 0) return { clean: true, text: result.stdout };
    // git merge-file exits with the number of conflicts (capped at 127), so
    // two conflicting hunks exit with 2; only a missing git or a crash is not
    // a conflict.
    if (Number.isInteger(result.code) && result.code > 0 && result.code < 128) return { clean: false, text: result.stdout };
    throw new Error((result.stderr || "Automatic merge is unavailable.").trim());
  } finally {
    await fs.rm(mergeRoot, { recursive: true, force: true });
  }
}

function contiguousEdit(oldText, newText) {
  if (oldText === newText) return null;
  let start = 0;
  while (start < oldText.length && start < newText.length && oldText[start] === newText[start]) start += 1;
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return { oldStart: start, oldEnd, newStart: start, newEnd };
}

function selectionMatchesBlock(selection, relativePath, block, blocks) {
  return selection.path === relativePath && selectionAnchorBlock(selection, blocks)?.id === block.id;
}

function reviewSelection(relativePath, block, start, end, status, template = {}) {
  const now = new Date().toISOString();
  const prefix = status === "human" ? "human" : "accept";
  return {
    ...template,
    id: `${prefix}_${Date.now()}_${randomBytes(3).toString("hex")}`,
    path: relativePath,
    blockId: block.id,
    blockIndex: block.index,
    start,
    end,
    quote: block.raw.slice(start, end),
    prefix: block.raw.slice(Math.max(0, start - 48), start),
    suffix: block.raw.slice(end, Math.min(block.raw.length, end + 48)),
    status,
    // A rebased range keeps the time it was confirmed or written.
    ...(status === "human" ? { updatedAt: template.updatedAt || now } : { acceptedAt: template.acceptedAt || now }),
  };
}

export function splitAbsoluteReviewRange(relativePath, blocks, absoluteStart, absoluteEnd, status, template = {}) {
  const ranges = [];
  for (const block of blocks) {
    const start = Math.max(absoluteStart, block.start);
    const end = Math.min(absoluteEnd, block.end);
    if (end <= start) continue;
    ranges.push(reviewSelection(relativePath, block, start - block.start, end - block.start, status, template));
  }
  return ranges;
}

export function rebaseDocumentReviewSelections(state, relativePath, oldBlocks, newBlocks, absoluteStart, absoluteEnd, replacementEnd) {
  const next = [];
  for (const selection of state.selections) {
    if (selection.path !== relativePath || !["accepted", "human"].includes(selection.status)) {
      next.push(selection);
      continue;
    }
    const oldBlock = selectionAnchorBlock(selection, oldBlocks);
    if (!oldBlock) {
      next.push(selection);
      continue;
    }
    const selectionStart = oldBlock.start + selection.start;
    const selectionEnd = oldBlock.start + selection.end;
    // A range outside the edit only moves. While it stays in one piece it is
    // the same confirmation and keeps its id.
    const moved = (pieces) => (pieces.length === 1 && pieces[0].end - pieces[0].start === selection.end - selection.start
      ? [{ ...pieces[0], id: selection.id }]
      : pieces);
    if (selectionEnd <= absoluteStart) {
      next.push(...moved(splitAbsoluteReviewRange(relativePath, newBlocks, selectionStart, selectionEnd, selection.status, selection)));
      continue;
    }
    if (selectionStart >= absoluteEnd) {
      const delta = replacementEnd - absoluteEnd;
      next.push(...moved(splitAbsoluteReviewRange(relativePath, newBlocks, selectionStart + delta, selectionEnd + delta, selection.status, selection)));
      continue;
    }
    if (selectionStart < absoluteStart) {
      next.push(...splitAbsoluteReviewRange(relativePath, newBlocks, selectionStart, absoluteStart, selection.status, selection));
    }
    if (selectionEnd > absoluteEnd) {
      next.push(...splitAbsoluteReviewRange(
        relativePath,
        newBlocks,
        replacementEnd,
        replacementEnd + (selectionEnd - absoluteEnd),
        selection.status,
        selection,
      ));
    }
  }
  state.selections = next;
}

export async function resolveTrackedChange(body) {
  const absolutePath = resolveDocument(body.path);
  await assertSourcesWritable([body.path]);
  const currentSource = await readSourceText(body.path);
  const blocks = blocksOf(body.path, currentSource);
  let block = blocks[body.blockIndex];
  if (!block || block.id !== body.blockId) block = blocks.find((candidate) => candidate.id === body.blockId);
  if (!block) throw new Error("The paragraph changed. Reload the document and try again.");
  // Block ids are index plus content hash, so after a paragraph above was
  // removed on disk, the id of one copy of a repeated paragraph names the
  // next copy. With a stale page that is only safe when the text is unique.
  if (body.etag !== sha(currentSource) && blocks.filter((candidate) => candidate.raw === block.raw).length > 1) {
    throw new HttpError(409, "The file changed on disk. Reload the document and try again.");
  }
  // The page names the group by its source range and text. Anything that does
  // not match a group of the current source is refused, never mapped onto
  // another change.
  const { start, end } = body;
  if (!Number.isInteger(start) || !Number.isInteger(end) || typeof body.text !== "string") {
    throw new HttpError(400, "Reload the page to resolve this tracked change: the request has no source range.");
  }
  if (block.raw.slice(start, end) !== body.text) throw new Error("This tracked change changed on disk. Reload the document.");
  const references = await cachedProjectReferences();
  const rendered = renderOf(body.path, block.raw, block.kind, documentMacros(currentSource, references), references);
  const group = trackedChangeGroups(rendered).find((candidate) => candidate.start === start && candidate.end === end);
  if (!group) throw new Error("This tracked change no longer exists. Reload the document.");
  const accept = body.action === "accept";
  let resolved = "";
  let cursor = group.start;
  for (const macro of group.macros) {
    resolved += block.raw.slice(cursor, macro.start);
    resolved += (accept ? macro.command === "chadd" : macro.command === "chdel") ? block.raw.slice(macro.innerStart, macro.end - 1) : "";
    cursor = macro.end;
  }
  const before = block.raw.slice(0, group.start);
  let after = block.raw.slice(group.end);
  // A "~" that joined two macros is a space too: next to a kept space it
  // would double the gap.
  if (/\s$/.test(before) && /^[ \t~]/.test(resolved)) resolved = resolved.replace(/^[ \t~]+/, "");
  if (/[\s~]$/.test(resolved) && /^[ \t]/.test(after)) resolved = resolved.replace(/[ \t~]+$/, "");
  if (!resolved && /\s$/.test(before) && /^[ \t]/.test(after)) after = after.replace(/^[ \t]+/, "");
  return saveBlock({
    path: body.path,
    etag: sha(currentSource),
    blockIndex: block.index,
    blockId: block.id,
    blockKind: block.kind,
    baseText: block.raw,
    text: `${before}${resolved}${after}`,
  });
}

// The page treats these messages as "the edit cannot be placed": no save can
// put the text anywhere, so they tell the author to copy it rather than to use
// the disk version, which would drop it.
const EDITED_PARAGRAPH_GONE = "The paragraph you were editing no longer exists on disk. Copy your text, then reload the document.";

const EDITED_PARAGRAPH_AMBIGUOUS = "The document changed and more than one paragraph on disk now looks like the one you were editing. Copy your text, then reload the document.";

const EDITED_PARAGRAPH_UNPLACED = "The paragraph you were editing moved and changed on disk, so Keep my edit cannot tell which paragraph to replace. Copy your text, then reload the document.";

// Tokens for telling whether two texts are versions of one paragraph: runs of
// letters and digits, case-folded, with punctuation dropped, and every Han,
// kana or Hangul character on its own, because those scripts do not put
// spaces between words.
const SPACELESS_SCRIPTS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";

const PARAGRAPH_TOKEN_PATTERN = new RegExp(`[${SPACELESS_SCRIPTS}]|(?:(?![${SPACELESS_SCRIPTS}])[\\p{L}\\p{N}\\p{M}])+`, "gu");

// Dice coefficient over the token multisets: 1 for the same words, 0 for none
// in common. A co-author's edit keeps most of a paragraph; a different
// paragraph shares few of its tokens.
function paragraphSimilarity(left, right) {
  const leftTokens = left.toLowerCase().match(PARAGRAPH_TOKEN_PATTERN) || [];
  const rightTokens = right.toLowerCase().match(PARAGRAPH_TOKEN_PATTERN) || [];
  if (!leftTokens.length || !rightTokens.length) return 0;
  const counts = new Map();
  for (const token of leftTokens) counts.set(token, (counts.get(token) || 0) + 1);
  let shared = 0;
  for (const token of rightTokens) {
    const count = counts.get(token);
    if (!count) continue;
    shared += 1;
    counts.set(token, count - 1);
  }
  return (2 * shared) / (leftTokens.length + rightTokens.length);
}

const SAME_PARAGRAPH_MIN_SIMILARITY = 0.6;

// How far the best match must be ahead of the next one. Two near-identical
// paragraphs (one setting changed, say) otherwise decide by a single token.
const SAME_PARAGRAPH_MIN_LEAD = 0.05;

// Blocks searched on each side of the old position. Wider than any realistic
// number of paragraphs a co-author adds or removes above while one is open.
const SAME_PARAGRAPH_SEARCH_RADIUS = 25;

// The block with this exact text nearest `position`, within the search radius;
// null when there is none or two are equally near.
function nearbyBlockWithText(blocks, text, position) {
  if (typeof text !== "string" || !Number.isFinite(position)) return null;
  const matches = blocks.filter((block) => block.raw === text && Math.abs(block.index - position) <= SAME_PARAGRAPH_SEARCH_RADIUS);
  return matches.length ? nearestBlock(matches, position) : null;
}

// Where the edited paragraph belongs now: between the neighbours the editor
// saw (previousText, nextText), wherever they sit after paragraphs were added
// or removed above. `located` when both were found, which pins the place. With
// one neighbour the place is next to it; with none, the old position.
function mappedEditedRegion(blocks, body) {
  const position = Number.isInteger(Number(body.blockIndex)) ? Number(body.blockIndex) : NaN;
  const previous = nearbyBlockWithText(blocks, body.previousText, position - 1);
  const next = nearbyBlockWithText(blocks, body.nextText, position + 1);
  if (previous && next && previous.index < next.index) {
    return { region: blocks.slice(previous.index + 1, next.index), located: true, anchored: true, position: (previous.index + next.index) / 2 };
  }
  if (previous) return { region: blocks.slice(previous.index + 1, previous.index + 2), located: false, anchored: true, position: previous.index + 1 };
  if (next) return { region: blocks.slice(Math.max(0, next.index - 1), next.index), located: false, anchored: true, position: next.index - 1 };
  return { region: Number.isFinite(position) && blocks[position] ? [blocks[position]] : [], located: false, anchored: false, position };
}

function pickNearest(candidates, position) {
  if (!candidates.length) return null;
  const nearest = nearestBlock(candidates, position);
  if (!nearest) throw new Error(EDITED_PARAGRAPH_AMBIGUOUS);
  return nearest;
}

function rankedBySimilarity(candidates, baseText) {
  return candidates
    .map((block) => ({ block, similarity: paragraphSimilarity(baseText, block.raw) }))
    .sort((left, right) => right.similarity - left.similarity);
}

// The block the author edited, after the file changed on disk. Position comes
// first, because a look-alike elsewhere (the same text, or a paragraph that
// differs by one setting) can be closer to the old text than the edited
// paragraph is after a co-author's change:
// 1. where the paragraph belongs (mappedEditedRegion), its unchanged text;
// 2. there, the block still similar to it (a co-author edited it);
// 3. elsewhere, the nearest unchanged copy of it (it was moved);
// 4. unless the neighbours pinned the place, the clearly most similar block
//    nearby; "Keep my edit" never writes there, since it is a judgement.
// Anything ambiguous is refused, never guessed. `placed` is false for 4.
function locateEditedBlock(blocks, body) {
  if (typeof body.baseText !== "string") throw new Error(EDITED_PARAGRAPH_GONE);
  const baseText = body.baseText;
  const sameKind = (block) => !body.blockKind || block.kind === body.blockKind;
  const neighbour = (block) => block.raw === body.previousText || block.raw === body.nextText;
  const { region, located, anchored, position } = mappedEditedRegion(blocks, body);
  const inPlace = pickNearest(region.filter((block) => block.raw === baseText), position);
  if (inPlace) return { block: inPlace, placed: true };
  const [best, runnerUp] = rankedBySimilarity(region.filter(sameKind), baseText);
  if (best && best.similarity >= SAME_PARAGRAPH_MIN_SIMILARITY) {
    if (runnerUp && best.similarity - runnerUp.similarity < SAME_PARAGRAPH_MIN_LEAD) throw new Error(EDITED_PARAGRAPH_AMBIGUOUS);
    // Without either neighbour the old position is a guess (paragraphs may
    // have been added above), so a closer match nearby makes it ambiguous.
    if (!anchored && nearbyBlocks(blocks, position).some((block) =>
      block !== best.block && sameKind(block) && paragraphSimilarity(baseText, block.raw) > best.similarity
    )) throw new Error(EDITED_PARAGRAPH_AMBIGUOUS);
    return { block: best.block, placed: true };
  }
  const copy = pickNearest(blocks.filter((block) => block.raw === baseText), position);
  if (copy) return { block: copy, placed: true };
  // Both neighbours are where they were and the paragraph between them is
  // gone or rewritten; a similar block elsewhere is some other paragraph.
  if (located) throw new Error(EDITED_PARAGRAPH_GONE);
  const [found, next] = rankedBySimilarity(nearbyBlocks(blocks, position).filter((block) => sameKind(block) && !neighbour(block)), baseText);
  if (!found || found.similarity < SAME_PARAGRAPH_MIN_SIMILARITY) throw new Error(EDITED_PARAGRAPH_GONE);
  if (next && found.similarity - next.similarity < SAME_PARAGRAPH_MIN_LEAD) throw new Error(EDITED_PARAGRAPH_AMBIGUOUS);
  return { block: found.block, placed: false };
}

function nearbyBlocks(blocks, position) {
  if (!Number.isFinite(position)) return blocks;
  return blocks.slice(Math.max(0, Math.floor(position) - SAME_PARAGRAPH_SEARCH_RADIUS), Math.ceil(position) + SAME_PARAGRAPH_SEARCH_RADIUS + 1);
}

export async function saveBlock(body) {
  const absolutePath = resolveDocument(body.path);
  await assertSourcesWritable([body.path]);
  const currentSource = await readSourceText(body.path);
  const blocks = blocksOf(body.path, currentSource);
  if (typeof body.text !== "string") throw new Error("Replacement text is required.");
  const fileChanged = sha(currentSource) !== body.etag;
  let block = blocks[body.blockIndex];
  let replacementText = body.text;
  let mergeApplied = false;
  if (fileChanged) {
    // Paragraphs above the edited one may have been added or removed, so the
    // old position alone does not say which block the author edited. This
    // holds for "Keep my edit" (force) too: it overrides the co-author's
    // version of this paragraph, never a different paragraph.
    const located = locateEditedBlock(blocks, body);
    block = located.block;
    if (block.raw !== body.baseText) {
      if (body.force && !located.placed) throw new Error(EDITED_PARAGRAPH_UNPLACED);
      if (!body.force) {
        const merged = await mergeBlockText(String(body.baseText || ""), body.text, block.raw);
        if (!merged.clean) {
          throw new Error("The paragraph changed in overlapping text. Automatic merge could not safely combine both versions; choose which version to keep.");
        }
        replacementText = merged.text;
        mergeApplied = true;
      }
    }
  }
  if (!block) throw new Error(EDITED_PARAGRAPH_GONE);
  if (!body.force && !mergeApplied && block.id !== body.blockId && block.raw !== body.baseText) {
    throw new Error("The paragraph changed while you were editing. Choose which version to keep.");
  }
  if (body.force && body.blockKind && block.kind !== body.blockKind) {
    throw new Error("The document structure changed at this location. Use the disk version and edit it again.");
  }
  const savedBlockIndex = block.index;
  const savedBlock = block;
  const nextSource = `${currentSource.slice(0, block.start)}${replacementText}${currentSource.slice(block.end)}`;
  assertNoNestedHeadingCommands(nextSource);
  const sourceEdit = { start: block.start, end: block.end, replacementEnd: block.start + replacementText.length };
  const nextBlocks = blocksOf(body.path, nextSource);
  await writeSource(body.path, nextSource, { previous: currentSource, edit: sourceEdit, previousBlocks: blocks, blocks: nextBlocks });

  const state = await readState();
  const beforeReview = reviewStateSnapshot(state, body.path);
  state.paragraphs[body.path] ||= {};
  const nextBlock = nextBlocks[Math.min(savedBlockIndex, nextBlocks.length - 1)];
  if (nextBlock) {
    const edit = contiguousEdit(savedBlock.raw, replacementText);
    if (edit) {
      // Rebase in file offsets: an edit that adds a blank line splits the
      // paragraph, and text after the split belongs to the next block.
      const offset = savedBlock.start;
      rebaseDocumentReviewSelections(state, body.path, blocks, nextBlocks, offset + edit.oldStart, offset + edit.oldEnd, offset + edit.newEnd);
      if (edit.newEnd > edit.newStart) {
        state.selections.push(...splitAbsoluteReviewRange(body.path, nextBlocks, offset + edit.newStart, offset + edit.newEnd, "human"));
      }
    }
    delete state.paragraphs[body.path][savedBlock.id];
    delete state.paragraphs[body.path][nextBlock.id];
  }
  const afterReview = reviewStateSnapshot(state, body.path);
  await writeState(state);
  if (currentSource !== nextSource || !sameSnapshot(beforeReview, afterReview)) {
    await pushUndoAction({
      kind: "edit",
      label: `Edit P${savedBlockIndex + 1} in ${path.basename(body.path)}`,
      path: body.path,
      beforeSource: currentSource,
      afterSource: nextSource,
      afterEtag: sha(nextSource),
      beforeReview,
      afterReview,
      edit: sourceEdit,
    });
  }
  scheduleCompile();
  emit("document", { path: body.path, reason: "saved" });
  return { ...await documentPayload(body.path), merge: { applied: mergeApplied } };
}

export function validatedSelectionSegments(payload, body, errorMessage) {
  const supplied = Array.isArray(body.segments) && body.segments.length
    ? body.segments
    : [{ blockIndex: body.blockIndex, blockId: body.blockId, start: body.start, end: body.end }];
  const segments = supplied.map((item) => {
    // A malformed request, not a stale selection: 400 rather than the 409 that
    // "The selected passage changed." maps to.
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, "Each selection segment must be an object with blockIndex, blockId, start and end.");
    }
    const blockIndex = Number(item.blockIndex);
    const block = payload.blocks[blockIndex];
    const start = Number(item.start);
    const end = Number(item.end);
    if (!block || block.id !== item.blockId || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > block.raw.length) {
      throw new Error(errorMessage);
    }
    return { block, start, end };
  });
  for (let index = 1; index < segments.length; index += 1) {
    if (segments[index - 1].block.index >= segments[index].block.index) throw new Error(errorMessage);
  }
  return segments;
}

function acceptedRangesByBlock(state, relativePath, segments, blocks) {
  return Object.fromEntries(segments.map(({ block }) => [
    block.index,
    state.selections
      .filter((item) => item.path === relativePath && item.status === "accepted" && selectionMatchesBlock(item, relativePath, block, blocks))
      .map((item) => ({ id: item.id, start: item.start, end: item.end, quote: item.quote })),
  ]));
}

export async function confirmSelection(body) {
  const payload = await documentPayload(body.path);
  if (payload.etag !== body.etag) throw new Error("The file changed. Reload before confirming text.");
  const segments = validatedSelectionSegments(payload, body, "The selected passage changed.");
  const state = await readState();
  const beforeReview = reviewStateSnapshot(state, body.path);
  const acceptedSelections = [];
  for (const { block, start, end } of segments) {
    const quote = block.raw.slice(start, end);
    let selection = state.selections.find((item) =>
      item.path === body.path && item.status === "accepted" && selectionMatchesBlock(item, body.path, block, payload.blocks) &&
      item.start === start && item.end === end && item.quote === quote
    );
    if (!selection) {
      selection = reviewSelection(body.path, block, start, end, "accepted");
      state.selections.push(selection);
    }
    acceptedSelections.push(selection);
  }
  const afterReview = reviewStateSnapshot(state, body.path);
  await writeState(state);
  if (!sameSnapshot(beforeReview, afterReview)) {
    const first = segments[0].block.index + 1;
    const last = segments.at(-1).block.index + 1;
    await pushUndoAction({
      kind: "confirm",
      label: `Confirm ${first === last ? `P${first}` : `P${first}–P${last}`} in ${path.basename(body.path)}`,
      path: body.path,
      afterEtag: payload.etag,
      beforeReview,
      afterReview,
    });
  }
  emit("state", { path: body.path, reason: "confirmed" });
  return {
    ...acceptedSelections[0],
    selections: acceptedSelections,
    acceptedRangesByBlock: acceptedRangesByBlock(state, body.path, segments, payload.blocks),
  };
}

export async function unconfirmSelection(body) {
  const payload = await documentPayload(body.path);
  if (payload.etag !== body.etag) throw new Error("The file changed. Reload before changing confirmation.");
  const segments = validatedSelectionSegments(payload, body, "Select confirmed text before removing confirmation.");
  const state = await readState();
  const beforeReview = reviewStateSnapshot(state, body.path);
  const nextSelections = [];
  const removedIds = [];
  let splitCounter = 0;
  for (const selection of state.selections) {
    const segment = segments.find(({ block }) => selectionMatchesBlock(selection, body.path, block, payload.blocks));
    const sameBlock = selection.path === body.path && selection.status === "accepted" && segment;
    const overlaps = sameBlock && selection.end > segment.start && selection.start < segment.end;
    if (!overlaps) {
      nextSelections.push(selection);
      continue;
    }
    removedIds.push(selection.id);
    const { block, start, end } = segment;
    const pieces = [
      { start: selection.start, end: Math.min(selection.end, start) },
      { start: Math.max(selection.start, end), end: selection.end },
    ].filter((piece) => piece.end > piece.start);
    for (const piece of pieces) {
      splitCounter += 1;
      nextSelections.push({
        ...selection,
        id: `accept_${Date.now()}_${splitCounter}_${randomBytes(2).toString("hex")}`,
        start: piece.start,
        end: piece.end,
        quote: block.raw.slice(piece.start, piece.end),
        prefix: block.raw.slice(Math.max(0, piece.start - 48), piece.start),
        suffix: block.raw.slice(piece.end, Math.min(block.raw.length, piece.end + 48)),
        acceptedAt: new Date().toISOString(),
      });
    }
  }
  if (!removedIds.length) throw new Error("The selected text is not explicitly confirmed.");
  state.selections = nextSelections;
  const afterReview = reviewStateSnapshot(state, body.path);
  await writeState(state);
  const first = segments[0].block.index + 1;
  const last = segments.at(-1).block.index + 1;
  await pushUndoAction({
    kind: "unconfirm",
    label: `Unconfirm ${first === last ? `P${first}` : `P${first}–P${last}`} in ${path.basename(body.path)}`,
    path: body.path,
    afterEtag: payload.etag,
    beforeReview,
    afterReview,
  });
  const acceptedRangesByBlockValue = acceptedRangesByBlock(state, body.path, segments, payload.blocks);
  const acceptedRanges = acceptedRangesByBlockValue[segments[0].block.index] || [];
  emit("state", { path: body.path, reason: "unconfirmed" });
  return { removedIds, acceptedRanges, acceptedRangesByBlock: acceptedRangesByBlockValue };
}
