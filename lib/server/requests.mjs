// Comments and proposals: creating rewrite requests, linked comments and
// linked changes, reviewing proposal units, accept, reject, undo and listing.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { blocksOf, renderOf, validateSource } from "../documents/index.mjs";
import { HEADING_COMMAND_PATTERN } from "../latex/blocks.mjs";
import { reverseEdit } from "../text-diff.mjs";
import { sha } from "../util.mjs";
import {
  activeCodexChild,
  activeCodexRequestId,
  cancelledCodexRequests,
  codexQueue,
  codexRuns,
  persistedCodexRunPayload,
  queueCodexProposal,
  writeCodexRunJson,
} from "./agent.mjs";
import {
  COMMENTED_TEXT_EDITED,
  anchorLookup,
  findSelectionAnchor,
  proposalLookup,
  selectionMatchFromAbsolute,
  selectionSpanFromAbsoluteRange,
} from "./anchors.mjs";
import { scheduleCompile } from "./compile.mjs";
import {
  HttpError,
  config,
  realRepoRoot,
  relativeRepo,
  requestIdPattern,
  requestsRoot,
  resolveDocument,
  resolveModel,
  resolveProvider,
} from "./context.mjs";
import { cachedProjectReferences, documentMacros, documentPayload } from "./document.mjs";
import { emit } from "./http.mjs";
import { terminateChild } from "./processes.mjs";
import {
  rebaseDocumentReviewSelections,
  splitAbsoluteReviewRange,
  validatedSelectionSegments,
} from "./review.mjs";
import { readSourceText, writeSource } from "./sources.mjs";
import {
  assertSourcesWritable,
  atomicWrite,
  pushUndoAction,
  readState,
  readUndoStack,
  rememberSource,
  restoreReviewStateSnapshot,
  reviewStateSnapshot,
  sameSnapshot,
  undoStatus,
  writeState,
  writeUndoStack,
} from "./storage.mjs";
import { publicStructurePlan, readStructurePlan, writeStructurePlan } from "./structure.mjs";

export async function refreshRewriteRequestAnchor(target, request) {
  const hostPayload = await documentPayload(request.path);
  const captionRedirect = await captionRewriteRedirect(hostPayload, request, request.comment);
  if (captionRedirect) {
    const { payload, span, origin } = captionRedirect;
    request.path = payload.path;
    request.documentEtag = payload.etag;
    request.blockId = span.startBlock.id;
    request.blockIndex = span.startBlock.index;
    request.start = span.start;
    request.end = span.end;
    request.endBlockId = span.endBlock.id;
    request.endBlockIndex = span.endBlock.index;
    request.absoluteStart = span.absoluteStart;
    request.absoluteEnd = span.absoluteEnd;
    request.selectedText = payload.source.slice(span.absoluteStart, span.absoluteEnd);
    request.prefix = payload.source.slice(Math.max(0, span.absoluteStart - 120), span.absoluteStart);
    request.suffix = payload.source.slice(span.absoluteEnd, Math.min(payload.source.length, span.absoluteEnd + 120));
    request.blockText = payload.source.slice(span.startBlock.start, span.endBlock.end);
    request.origin = origin;
  }
  const source = await readSourceText(request.path);
  const blocks = blocksOf(request.path, source);
  const selectedText = String(request.selectedText || "");
  if (!selectedText) throw new Error("This comment no longer has a selected passage.");
  const { match } = findSelectionAnchor(source, blocks, request);
  if (!match) throw new Error(COMMENTED_TEXT_EDITED);
  const spansMultipleBlocks = match.startBlock.index !== match.endBlock.index;
  const structuralKinds = new Set(["heading", "paragraph-heading"]);
  const snappedStart = spansMultipleBlocks && structuralKinds.has(match.startBlock.kind) ? 0 : match.start;
  const snappedEnd = spansMultipleBlocks && structuralKinds.has(match.endBlock.kind) ? match.endBlock.raw.length : match.end;
  const snappedAbsoluteStart = match.startBlock.start + snappedStart;
  const snappedAbsoluteEnd = match.endBlock.start + snappedEnd;
  request.blockId = match.block.id;
  request.blockIndex = match.block.index;
  request.start = snappedStart;
  request.end = snappedEnd;
  request.endBlockId = match.endBlock.id;
  request.endBlockIndex = match.endBlock.index;
  request.absoluteStart = snappedAbsoluteStart;
  request.absoluteEnd = snappedAbsoluteEnd;
  request.selectedText = source.slice(snappedAbsoluteStart, snappedAbsoluteEnd);
  request.prefix = source.slice(Math.max(0, snappedAbsoluteStart - 120), snappedAbsoluteStart);
  request.suffix = source.slice(snappedAbsoluteEnd, Math.min(source.length, snappedAbsoluteEnd + 120));
  request.blockText = source.slice(match.startBlock.start, match.endBlock.end);
  request.documentEtag = sha(source);
  delete request.anchorChanged;
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  return request;
}

export function exactTextMatches(source, selectedText) {
  const matches = [];
  let cursor = 0;
  while (selectedText && cursor <= source.length) {
    const start = source.indexOf(selectedText, cursor);
    if (start < 0) break;
    matches.push(start);
    cursor = start + Math.max(1, selectedText.length);
  }
  return matches;
}

// Resolve the locations returned by link mode into anchored comment targets.
// Unlike related proposal changes these carry no replacement text, may share a
// file with each other, and are capped only by the output schema.
export async function validateLinkedCommentTargets(rawTargets, source) {
  const targets = [];
  const warnings = [];
  const seen = new Set();
  // A follow-up runs the search again. A location that already has an active
  // linked comment from this source is matched to it (the newest, if several),
  // so createLinkedCommentRequests can update it rather than add a duplicate.
  const existing = new Map();
  for (const id of Array.isArray(source.links) ? source.links : []) {
    try {
      const linked = await readRewriteRequest(id);
      const { value } = linked;
      if (value.origin?.sourceRequestId === source.id && ["pending", "proposed", "discussed"].includes(value.status)) {
        existing.set(`${value.path}:${value.absoluteStart}:${value.absoluteEnd}`, linked);
      }
    } catch {
      // A link whose file is gone cannot be reused.
    }
  }
  for (const [index, raw] of (Array.isArray(rawTargets) ? rawTargets : []).entries()) {
    try {
      const suppliedPath = String(raw?.path || "").trim();
      if (!suppliedPath) throw new Error("the target path is empty");
      const sourcePrefix = config.sourceRoot === "." ? "" : `${config.sourceRoot}/`;
      const candidatePath = sourcePrefix && suppliedPath.startsWith(sourcePrefix)
        ? suppliedPath
        : path.posix.join(config.sourceRoot, suppliedPath.replace(/^[/]+/, ""));
      const absolutePath = resolveDocument(candidatePath);
      const targetPath = relativeRepo(absolutePath);
      if (path.extname(absolutePath).toLowerCase() !== ".tex") {
        throw new Error("linked comments are limited to LaTeX source files");
      }
      const selectedText = String(raw?.selectedText || "");
      if (!selectedText.trim()) throw new Error("the source anchor is empty");
      const comment = String(raw?.comment || "").trim();
      const reason = String(raw?.reason || "").trim();
      if (!comment || !reason) throw new Error("the target needs a comment and a reason");
      const fileSource = await readSourceText(targetPath);
      const matches = exactTextMatches(fileSource, selectedText);
      if (matches.length !== 1) {
        throw new Error(`the source anchor matched ${matches.length} locations`);
      }
      const absoluteStart = matches[0];
      const absoluteEnd = absoluteStart + selectedText.length;
      if (targetPath === source.path && absoluteStart < source.absoluteEnd && absoluteEnd > source.absoluteStart) {
        throw new Error("the target overlaps the commented passage");
      }
      const key = `${targetPath}:${absoluteStart}:${absoluteEnd}`;
      if (seen.has(key)) throw new Error("the target duplicates an earlier one");
      const blocks = blocksOf(targetPath, fileSource);
      const span = selectionMatchFromAbsolute(blocks, absoluteStart, absoluteEnd)
        || selectionSpanFromAbsoluteRange(blocks, absoluteStart, absoluteEnd);
      if (!span) throw new Error("the source anchor does not map to a reviewable source range");
      seen.add(key);
      const linked = existing.get(`${targetPath}:${span.absoluteStart}:${span.absoluteEnd}`);
      targets.push({ path: targetPath, span, comment, reason, ...(linked ? { existing: linked } : {}) });
    } catch (error) {
      warnings.push(`Linked location ${index + 1} was not attached: ${error.message}`);
    }
  }
  return { targets, warnings };
}

// Create one comment per resolved target and link it to its source comment in
// both directions. Each is an ordinary comment at that location, so it can be
// run for a proposal later; it just does not draft one on arrival, because the
// author asked to be shown the locations first. A target that already has a
// linked comment from an earlier search reuses it: unchanged when the
// instruction is the same, rewritten when the agent has not worked on it yet.
// One the agent has already answered keeps its answer, and the new
// instruction gets a comment of its own beside it. Nothing is written here:
// the caller writes the returned comments after their source (finishCodexRun),
// so no reader sees a linked comment whose source does not list it yet.
export async function createLinkedCommentRequests(sourceRequest, targets) {
  const created = [];
  const writes = [];
  for (const target of targets) {
    if (target.existing) {
      const { target: linkedPath, value: linked } = target.existing;
      const untouched = linked.status === "pending" && !linked.proposal && !linked.discussion
        && !linked.proposalHistory?.length && !linked.discussionHistory?.length
        && (!Array.isArray(linked.conversation) || linked.conversation.length <= 1)
        && !codexQueue.includes(linked.id) && !["queued", "running", "validating"].includes(codexRuns.get(linked.id)?.status);
      if (linked.comment === target.comment || untouched) {
        if (linked.comment !== target.comment) {
          linked.comment = target.comment;
          linked.conversation = [{ role: "user", content: target.comment, createdAt: new Date().toISOString() }];
          linked.origin = { ...linked.origin, reason: target.reason };
          writes.push({ target: linkedPath, request: linked, event: { id: linked.id, path: linked.path, status: linked.status, reason: "linked-updated" } });
        }
        created.push({ id: linked.id, path: linked.path, reason: target.reason });
        continue;
      }
    }
    const payload = await documentPayload(target.path);
    const request = buildRewriteRequest({
      payload,
      span: target.span,
      comment: target.comment,
      rewriteScope: "selection",
      contextMode: sourceRequest.contextMode || "smart",
      origin: {
        type: "linked-comment",
        sourceRequestId: sourceRequest.id,
        sourcePath: sourceRequest.path,
        reason: target.reason,
      },
    });
    request.provider = sourceRequest.provider;
    request.links = [sourceRequest.id];
    writes.push({
      target: path.join(requestsRoot, `${request.id}.json`),
      request,
      event: { id: request.id, path: request.path, status: "pending" },
    });
    created.push({ id: request.id, path: request.path, reason: target.reason });
  }
  return { created, writes };
}

export async function validateRelatedProposalChanges(rawChanges, primaryPath) {
  const changes = [];
  const warnings = [];
  // Compared by real path: a symlink or another letter case would otherwise
  // let a second change into a file that already has one.
  const seenFiles = new Set([await fs.realpath(resolveDocument(primaryPath)).catch(() => resolveDocument(primaryPath))]);
  for (const [index, raw] of (Array.isArray(rawChanges) ? rawChanges.slice(0, 3) : []).entries()) {
    try {
      const suppliedPath = String(raw?.path || "").trim();
      const sourcePrefix = config.sourceRoot === "." ? "" : `${config.sourceRoot}/`;
      const candidatePath = sourcePrefix && suppliedPath.startsWith(sourcePrefix)
        ? suppliedPath
        : path.posix.join(config.sourceRoot, suppliedPath.replace(/^[/]+/, ""));
      const absolutePath = resolveDocument(candidatePath);
      const relatedPath = relativeRepo(absolutePath);
      if (path.extname(absolutePath).toLowerCase() !== ".tex") {
        throw new Error("linked changes are limited to LaTeX source files");
      }
      const selectedText = String(raw?.selectedText || "");
      if (!selectedText) throw new Error("the related source anchor is empty");
      const source = await readSourceText(relatedPath);
      const realFile = await fs.realpath(absolutePath);
      if (seenFiles.has(realFile)) {
        throw new Error("each linked change must target a different file");
      }
      const matches = exactTextMatches(source, selectedText);
      if (matches.length !== 1) {
        throw new Error(`the related source anchor matched ${matches.length} locations`);
      }
      const absoluteStart = matches[0];
      const absoluteEnd = absoluteStart + selectedText.length;
      const blocks = blocksOf(relatedPath, source);
      const match = selectionMatchFromAbsolute(blocks, absoluteStart, absoluteEnd)
        || selectionSpanFromAbsoluteRange(blocks, absoluteStart, absoluteEnd);
      if (!match) throw new Error("the related source anchor does not map to a reviewable source range");
      const replacementText = String(raw?.replacementText ?? "");
      const summary = String(raw?.summary || "").trim();
      const reason = String(raw?.reason || "").trim();
      if (!summary || !reason) throw new Error("the related change needs a summary and reason");
      const id = `linked_${index + 1}_${sha(`${relatedPath}:${selectedText}`).slice(0, 10)}`;
      changes.push({
        id,
        path: relatedPath,
        status: "pending",
        required: Boolean(raw?.required),
        reason,
        summary,
        sourceEtag: rememberSource(source),
        absoluteStart,
        absoluteEnd,
        blockIndex: match.startBlock.index,
        endBlockIndex: match.endBlock.index,
        selectedText,
        replacementText,
      });
      seenFiles.add(realFile);
    } catch (error) {
      warnings.push(`Related change ${index + 1} was not attached: ${error.message}`);
    }
  }
  return { changes, warnings };
}

// A model asked to rewrite part of a sentence sometimes repeats what stands
// just outside the selection: "the evidence for it is" + "is weaker than…", the
// rest of a sentence whose first half was selected, or a full stop that is
// already there. Accepting that would double the text in the source. An echo
// is removed when the replacement begins (ends) with the text right before
// (after) the selection and the selected text itself did not: either up to
// three whole words, or any run of 12 or more characters. A repeated "that"
// or "had" can also be meant ("argued that" + "that claim…", "we had" +
// "had to…"), so that one-word echo needs more evidence before it goes.
function trimBoundaryEcho(replacementText, originalText, before, after) {
  let result = replacementText;
  const overlap = (longest, candidate, original) => {
    for (let length = longest; length >= 12; length -= 1) {
      const echo = candidate(length);
      if (echo && !original(echo)) return echo.length;
    }
    return 0;
  };
  const longLead = overlap(
    Math.min(before.length, result.length),
    (length) => (result.startsWith(before.slice(-length)) ? before.slice(-length) : ""),
    (echo) => originalText.startsWith(echo),
  );
  if (longLead) result = result.slice(longLead);
  const longTail = overlap(
    Math.min(after.length, result.length),
    (length) => (result.endsWith(after.slice(0, length)) ? after.slice(0, length) : ""),
    (echo) => originalText.endsWith(echo),
  );
  if (longTail) result = result.slice(0, -longTail);

  const lead = longLead || /^\s/.test(result) ? "" : before.match(/(?:^|\s)((?:\S+[ \t]+){1,3})$/)?.[1] || "";
  const leadWords = lead.split(/(?<=[ \t])(?=\S)/);
  let leadEcho = "";
  for (let count = leadWords.length; count >= 1 && !leadEcho; count -= 1) {
    const echo = leadWords.slice(-count).join("");
    if (/\w/.test(echo) && result.startsWith(echo) && !originalText.startsWith(echo)) leadEcho = echo;
  }
  const rest = result.slice(leadEcho.length);
  const tail = longTail || /\s$/.test(rest) ? "" : after.match(/^((?:[ \t]+\S+){1,3})(?=\s|$)/)?.[1] || "";
  const tailWords = tail.split(/(?<=\S)(?=[ \t])/);
  let tailEcho = "";
  for (let count = tailWords.length; count >= 1 && !tailEcho; count -= 1) {
    const echo = tailWords.slice(0, count).join("");
    if (/\w/.test(echo) && rest.endsWith(echo) && !originalText.endsWith(echo)) tailEcho = echo;
  }
  const mark = longTail ? null : after.match(/^[.,;:!?]/)?.[0];
  const markEcho = Boolean(mark && result.endsWith(mark) && !originalText.endsWith(mark));
  // English prose doubles "that" and "had" on purpose ("argued that that
  // claim", "we had had to"). Such a one-word echo stays unless the other edge
  // echoes too or the rest begins (ends) with the selection's own edge word.
  const edgeWord = (text, last) => {
    const words = String(text).trim().split(/\s+/);
    return (last ? words.at(-1) : words[0]).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
  };
  const echoes = (trimmed, last, echo) => !/^(?:that|had)$/i.test(echo.trim())
    || (Boolean(edgeWord(trimmed, last)) && edgeWord(trimmed, last) === edgeWord(originalText, last));
  if (leadEcho && (longTail || tailEcho || markEcho || echoes(rest, false, leadEcho))) result = rest;
  if (tailEcho) {
    const trimmed = result.slice(0, -tailEcho.length);
    if (longLead || leadEcho || echoes(trimmed, true, tailEcho)) result = trimmed;
  }
  if (mark && result.trim() && result.endsWith(mark) && !originalText.endsWith(mark)) result = result.slice(0, -1);
  return result;
}

// Sets the agent's proposal on the request in memory. The caller adds the
// reply and the linked changes and writes the request once, so no reader sees
// a proposal without them.
export async function attachGeneratedProposal(request, replacementText, summary) {
  const unitRevision = request.status === "proposed"
    && request.pendingUnitRevision
    && request.proposal;
  if (request.status !== "pending" && !unitRevision) {
    throw new Error(`This review request is no longer waiting for a proposal: ${request.id}`);
  }
  const absolutePath = resolveDocument(request.path);
  const source = await readSourceText(request.path);
  const blocks = blocksOf(request.path, source);
  const { match } = findSelectionAnchor(source, blocks, request);
  if (!match) throw new Error(COMMENTED_TEXT_EDITED);
  const originalText = source.slice(match.absoluteStart, match.absoluteEnd);
  replacementText = trimBoundaryEcho(
    replacementText, originalText,
    source.slice(Math.max(0, match.absoluteStart - 200), match.absoluteStart),
    source.slice(match.absoluteEnd, match.absoluteEnd + 200),
  );
  if (replacementText === originalText) {
    // Usually the agent's way of saying "this is fine": its reason is the answer
    // the author was waiting for, so it must not be lost behind a bare error.
    throw new Error(`The agent proposed no change${summary ? `: ${summary}` : "."} Retry with a more specific instruction, or delete the comment.`);
  }
  request.status = "proposed";
  request.proposal = {
    proposedAt: new Date().toISOString(),
    summary,
    sourceEtag: sha(source),
    absoluteStart: match.absoluteStart,
    absoluteEnd: match.absoluteEnd,
    originalText,
    replacementText,
  };
  delete request.rejectedAt;
  return request;
}

export async function processRewriteRequest(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (request.status !== "pending") throw new Error("Only pending comments can be sent to the agent.");
  const provider = resolveProvider(body.provider);
  if (provider !== request.provider) {
    request.provider = provider;
    await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  }
  queueCodexProposal(request.id);
  return { ...request, agentStatus: codexRuns.get(request.id)?.status || "queued" };
}

export async function restorePendingUnitRevision(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  const pending = request.pendingUnitRevision;
  if (!pending?.previousProposal) {
    throw new Error("This comment has no interrupted unit revision to restore.");
  }
  request.status = "proposed";
  request.proposal = pending.previousProposal;
  request.proposalUnitReviews = pending.proposalUnitReviews || {};
  delete request.pendingUnitRevision;
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", {
    id: request.id,
    path: request.path,
    status: "proposed",
    reason: "unit-revision-restored",
  });
  return request;
}

export async function followupRewriteRequest(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (!["pending", "proposed", "discussed"].includes(request.status)) throw new Error("This comment thread is already resolved.");
  const message = String(body.message || "").trim();
  if (!message) throw new Error("Write a follow-up instruction first.");
  const unitId = String(body.unitId || "");
  let pendingUnitRevision = null;
  if (unitId) {
    if (request.status !== "proposed" || !request.proposal || request?.origin?.type !== "structure") {
      throw new Error("This proposal unit is no longer available for revision.");
    }
    if (request.pendingUnitRevision) {
      throw new Error("The agent is already revising a unit in this proposal.");
    }
    const units = proposalReviewUnits(request, await cachedProjectReferences());
    const unit = units.find((item) => item.id === unitId);
    if (!unit) throw new Error("This proposal unit changed. Refresh and select it again.");
    pendingUnitRevision = {
      unitId,
      unitIndex: unit.index,
      unitKind: unit.kind,
      previousProposal: structuredClone(request.proposal),
      proposalUnitReviews: structuredClone(request.proposalUnitReviews || {}),
    };
  }
  request.conversation = Array.isArray(request.conversation) && request.conversation.length
    ? request.conversation
    : [{ role: "user", content: request.comment, createdAt: request.createdAt }];
  request.conversation.push({ role: "user", content: message, createdAt: new Date().toISOString() });
  if (request.proposal) {
    request.proposalHistory = Array.isArray(request.proposalHistory) ? request.proposalHistory : [];
    request.proposalHistory.push({ ...request.proposal, supersededAt: new Date().toISOString() });
  }
  if (request.discussion) {
    request.discussionHistory = Array.isArray(request.discussionHistory) ? request.discussionHistory : [];
    request.discussionHistory.push({ ...request.discussion, continuedAt: new Date().toISOString() });
    delete request.discussion;
  }
  if (pendingUnitRevision) {
    // Keep the complete grouped proposal visible while the agent revises one unit.
    // The proposal is replaced only after the generated unit has been validated
    // and spliced back into the previous version.
    request.status = "proposed";
    request.pendingUnitRevision = pendingUnitRevision;
  } else {
    request.status = "pending";
    delete request.proposal;
    delete request.proposalUnitReviews;
    // A plain follow-up asks for a whole new answer. Left in place, a unit
    // revision still running would make the rerun keep only one unit of it.
    delete request.pendingUnitRevision;
  }
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", {
    id: request.id,
    path: request.path,
    status: request.status,
    reason: pendingUnitRevision ? "unit-followup" : "followup",
  });
  queueCodexProposal(request.id, { rerunIfActive: true });
  return { ...request, agentStatus: codexRuns.get(request.id)?.status || "queued" };
}

export async function regenerateRewriteRequest(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (request.status === "discussed" && request.discussion) {
    request.discussionHistory = Array.isArray(request.discussionHistory) ? request.discussionHistory : [];
    request.discussionHistory.push({ ...request.discussion, regeneratedAt: new Date().toISOString() });
    delete request.discussion;
  } else if (request.status === "proposed" && request.proposal) {
    request.proposalHistory = Array.isArray(request.proposalHistory) ? request.proposalHistory : [];
    request.proposalHistory.push({ ...request.proposal, regeneratedAt: new Date().toISOString() });
    delete request.proposal;
  } else {
    throw new Error("This comment has no agent response to regenerate.");
  }
  request.regenerationCount = (Number(request.regenerationCount) || 0) + 1;
  request.regenerationRequestedAt = new Date().toISOString();
  request.status = "pending";
  request.provider = resolveProvider(body.provider);
  request.model = resolveModel(request.provider, body.model);
  delete request.proposalUnitReviews;
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", { id: request.id, path: request.path, status: "pending", reason: "regenerate" });
  if (body.autoProcess !== false) queueCodexProposal(request.id);
  const agent = codexRuns.get(request.id);
  return agent ? { ...request, agentStatus: agent.status } : request;
}

export async function generateProposalFromDiscussion(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (request.status !== "discussed" || !request.discussion) {
    throw new Error("Finish the discussion before generating a proposal.");
  }
  request.responseMode = "rewrite";
  request.proposalRequestedAt = new Date().toISOString();
  request.status = "pending";
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", { id: request.id, path: request.path, status: "pending", reason: "generate-proposal" });
  if (body.autoProcess !== false) queueCodexProposal(request.id);
  const agent = codexRuns.get(request.id);
  return agent ? { ...request, agentStatus: agent.status } : request;
}

export async function deleteRewriteRequest(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (!["pending", "proposed", "discussed"].includes(request.status)) {
    throw new Error("Only an active comment can be deleted.");
  }
  const queuedIndex = codexQueue.indexOf(request.id);
  if (queuedIndex >= 0) codexQueue.splice(queuedIndex, 1);
  const runStatus = codexRuns.get(request.id)?.status;
  const active = activeCodexRequestId === request.id || ["running", "validating"].includes(runStatus);
  if (active) cancelledCodexRequests.add(request.id);
  if (activeCodexRequestId === request.id) terminateChild(activeCodexChild);
  request.status = "deleted";
  request.deletedAt = new Date().toISOString();
  request.deletedWhile = runStatus || (queuedIndex >= 0 ? "queued" : request.proposal ? "proposed" : request.discussion ? "discussed" : "pending");
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  if (!active) {
    codexRuns.delete(request.id);
    cancelledCodexRequests.delete(request.id);
    await writeCodexRunJson(request.id, "STATUS.json", {
      taskId: request.id,
      state: "CANCELLED",
      finishedAt: request.deletedAt,
    });
  }
  emit("request", { id: request.id, path: request.path, status: "deleted", reason: "deleted" });
  await syncStructurePlanRequestState(request.id);
  return { id: request.id, path: request.path, status: "deleted", deletedAt: request.deletedAt };
}

function rewriteSpan(payload, body, rewriteScope = "selection") {
  const suppliedSegments = validatedSelectionSegments(payload, body, "The selected passage changed.");
  const first = suppliedSegments[0];
  const last = suppliedSegments.at(-1);
  if (rewriteScope === "paragraph" && suppliedSegments.length === 1) {
    return {
      startBlock: first.block,
      endBlock: first.block,
      start: 0,
      end: first.block.raw.length,
      absoluteStart: first.block.start,
      absoluteEnd: first.block.end,
    };
  }
  const spansMultipleBlocks = suppliedSegments.length > 1;
  const structuralKinds = new Set(["heading", "paragraph-heading"]);
  const start = spansMultipleBlocks && structuralKinds.has(first.block.kind) ? 0 : first.start;
  const end = spansMultipleBlocks && structuralKinds.has(last.block.kind) ? last.block.raw.length : last.end;
  return {
    startBlock: first.block,
    endBlock: last.block,
    start,
    end,
    absoluteStart: first.block.start + start,
    absoluteEnd: last.block.start + end,
  };
}

function requestsCaptionRewrite(comment) {
  return /(?:\bcaption\b|图注|表注|figure\s+title|table\s+title)/iu.test(String(comment || ""));
}

async function captionRewriteRedirect(payload, selection, comment) {
  if (!requestsCaptionRewrite(comment) || selection?.origin?.type === "caption-selection") return null;
  const blockIndex = Number(selection?.blockIndex);
  const block = payload.blocks.find((candidate) =>
    candidate.id === selection?.blockId || (Number.isInteger(blockIndex) && candidate.index === blockIndex)
  );
  if (!block?.semantic?.captionSource) return null;
  const start = Number(selection?.start);
  const end = Number(selection?.end);
  const selectsWholeArtifact = Number.isFinite(start) && Number.isFinite(end) && start <= 0 && end >= block.raw.length;
  if (!selectsWholeArtifact) return null;
  const source = block.semantic.captionSource;
  const targetPayload = source.path === payload.path ? payload : await documentPayload(source.path);
  if (source.etag && targetPayload.etag !== source.etag) {
    throw new Error("The caption source changed. Reload before commenting.");
  }
  const targetBlock = targetPayload.blocks.find((candidate) =>
    candidate.id === source.blockId || candidate.index === source.blockIndex
  );
  if (!targetBlock) throw new Error("The caption source moved. Reload before commenting.");
  const captionStart = Number(source.start);
  const captionEnd = Number(source.end);
  if (!Number.isInteger(captionStart) || !Number.isInteger(captionEnd) || captionEnd <= captionStart ||
      targetBlock.raw.slice(captionStart, captionEnd) !== source.raw) {
    throw new Error("The caption source changed. Reload before commenting.");
  }
  return {
    payload: targetPayload,
    span: {
      startBlock: targetBlock,
      endBlock: targetBlock,
      start: captionStart,
      end: captionEnd,
      absoluteStart: targetBlock.start + captionStart,
      absoluteEnd: targetBlock.start + captionEnd,
    },
    origin: {
      type: "caption-selection",
      hostPath: payload.path,
      hostBlockIndex: block.index,
      hostBlockId: block.id,
    },
  };
}

export function buildRewriteRequest({ payload, span, comment, rewriteScope = "selection", contextMode = "smart", conversation = null, origin = null }) {
  // A proposal for a file that is never written could not be accepted.
  if (payload.readOnly) throw new HttpError(409, payload.encoding?.message || "Paper Pal will not modify this file.");
  const now = new Date().toISOString();
  const id = `rw_${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}_${randomBytes(3).toString("hex")}`;
  return {
    version: 1,
    id,
    status: "pending",
    createdAt: now,
    path: payload.path,
    documentEtag: payload.etag,
    blockId: span.startBlock.id,
    blockIndex: span.startBlock.index,
    endBlockId: span.endBlock.id,
    endBlockIndex: span.endBlock.index,
    rewriteScope,
    contextMode,
    requestedResponseMode: "rewrite",
    responseMode: "rewrite",
    start: span.start,
    end: span.end,
    absoluteStart: span.absoluteStart,
    absoluteEnd: span.absoluteEnd,
    selectedText: payload.source.slice(span.absoluteStart, span.absoluteEnd),
    prefix: payload.source.slice(Math.max(0, span.absoluteStart - 120), span.absoluteStart),
    suffix: payload.source.slice(span.absoluteEnd, Math.min(payload.source.length, span.absoluteEnd + 120)),
    blockText: payload.source.slice(span.startBlock.start, span.endBlock.end),
    comment,
    conversation: Array.isArray(conversation) && conversation.length
      ? conversation
      : [{ role: "user", content: comment, createdAt: now }],
    ...(origin ? { origin } : {}),
    constraints: [
      "Modify only the selected passage unless the comment explicitly requires adjacent text.",
      "Preserve LaTeX commands, citations, labels, equations, and accepted surrounding text.",
      "Do not invent evidence, results, citations, or numerical values."
    ]
  };
}

export async function persistRewriteRequest(request, { autoProcess = true } = {}) {
  await atomicWrite(path.join(requestsRoot, `${request.id}.json`), `${JSON.stringify(request, null, 2)}\n`);
  emit("request", { id: request.id, path: request.path, status: "pending" });
  if (autoProcess && config.agent?.enabled !== false && config.codex?.autoProcessComments !== false) queueCodexProposal(request.id);
  const agent = codexRuns.get(request.id);
  return agent ? { ...request, agentStatus: agent.status } : request;
}

export async function createRewriteRequest(body) {
  const payload = await documentPayload(body.path);
  if (payload.etag !== body.etag) throw new Error("The file changed. Reload before commenting.");
  const multiBlock = Array.isArray(body.segments) && body.segments.length > 1;
  const rewriteScope = body.rewriteScope === "paragraph" && !multiBlock ? "paragraph" : "selection";
  const contextMode = new Set(["local", "smart", "project"]).has(body.contextMode) ? body.contextMode : "smart";
  const responseMode = new Set(["discuss", "link"]).has(body.responseMode) ? body.responseMode : "rewrite";
  const comment = String(body.comment || "").trim();
  if (!comment) throw new Error("Write a rewrite instruction first.");
  const captionRedirect = await captionRewriteRedirect(payload, body, comment);
  if (captionRedirect) {
    const request = buildRewriteRequest({
      payload: captionRedirect.payload,
      span: captionRedirect.span,
      comment,
      rewriteScope: "selection",
      contextMode,
      origin: captionRedirect.origin,
    });
    request.requestedResponseMode = responseMode;
    request.responseMode = responseMode;
    request.provider = resolveProvider(body.provider);
    request.model = resolveModel(request.provider, body.model);
    return persistRewriteRequest(request, { autoProcess: body.autoProcess !== false });
  }
  const span = rewriteSpan(payload, body, rewriteScope);
  if (span.absoluteEnd <= span.absoluteStart) throw new Error("Select the text that should be rewritten.");
  const origin = body.origin?.type === "caption-selection" && body.origin.hostPath
    ? {
        type: "caption-selection",
        hostPath: String(body.origin.hostPath),
        hostBlockIndex: Number(body.origin.hostBlockIndex),
        hostBlockId: body.origin.hostBlockId ? String(body.origin.hostBlockId) : null,
      }
    : null;
  const request = buildRewriteRequest({ payload, span, comment, rewriteScope, contextMode, origin });
  request.requestedResponseMode = responseMode;
  request.responseMode = responseMode;
  request.provider = resolveProvider(body.provider);
  request.model = resolveModel(request.provider, body.model);
  return persistRewriteRequest(request, { autoProcess: body.autoProcess !== false });
}

export async function createStructureSectionRequests(body = {}) {
  const plan = await readStructurePlan();
  if (!plan || !["confirmed", "applying"].includes(plan.status)) {
    throw new Error("Confirm a structure plan before generating section rewrites.");
  }
  const section = plan.sections.find((item) => item.sectionId === String(body.sectionId || ""));
  const proposed = plan.proposal?.sections?.find((item) => item.sectionId === section?.sectionId);
  if (!section || !proposed) throw new Error("This section is not part of the confirmed structure plan.");
  const existingRequests = await listRequests();
  const active = existingRequests.filter((request) =>
    section.requestIds?.includes(request.id) && ["pending", "discussed", "proposed"].includes(request.status)
  );
  if (active.length) throw new Error("This section already has an active reviewable rewrite.");

  const plannedRanges = (section.sources || []).filter((source) =>
    Number.isInteger(source.start) && Number.isInteger(source.end) && source.end > source.start
  );
  const substantiveRanges = plannedRanges.filter((source) => source.end - source.start >= 80);
  const sourceRanges = substantiveRanges.length
    ? substantiveRanges
    : plannedRanges.length
      ? plannedRanges
      : (section.paths || []).map((sourcePath) => ({ path: sourcePath, start: 0, end: null }));
  const prepared = [];
  for (const sourceRange of sourceRanges) {
    const sourcePath = sourceRange.path;
    const payload = await documentPayload(sourcePath);
    const blocks = blocksOf(sourcePath, payload.source);
    if (!blocks.length) continue;
    const absoluteStart = Math.max(0, Number(sourceRange.start) || 0);
    const absoluteEnd = sourceRange.end == null
      ? payload.source.length
      : Math.min(payload.source.length, Number(sourceRange.end));
    const span = selectionSpanFromAbsoluteRange(blocks, absoluteStart, absoluteEnd);
    if (!span) throw new Error(`The planned source range is no longer valid in ${sourcePath}. Regenerate the structure proposal.`);
    const comment = [
      "Implement this approved paper-structure section as a reviewable source-range proposal.",
      `Confirmed plan: ${plan.proposal.summary}`,
      `Target logical section: ${section.number} ${proposed.title}`,
      `Target tree: ${JSON.stringify(proposed)}`,
      `This source range is one part of the section: ${sourcePath} [${absoluteStart}, ${absoluteEnd})`,
      "Preserve every supported claim, numerical result, citation, equation, label, and figure/table include, and keep each piece of evidence in the role it plays in the argument. Move or rewrite prose only as required by the approved tree. Treat text outside this exact range as locked. If another source range carries part of this logical section, keep the boundary coherent and do not duplicate it. Do not introduce claims or decisions the author has not made.",
    ].join("\n\n");
    const request = buildRewriteRequest({
      payload,
      span,
      comment,
      rewriteScope: "selection",
      contextMode: "project",
      origin: { type: "structure", planId: plan.id, sectionId: section.sectionId },
    });
    prepared.push(request);
  }
  const created = [];
  for (const request of prepared) {
    created.push(await persistRewriteRequest(request, { autoProcess: body.autoProcess !== false }));
  }
  if (!created.length) throw new Error("No source files were found for this section.");
  section.requestIds = [...new Set([...(section.requestIds || []), ...created.map((request) => request.id)])];
  section.status = "reviewing";
  section.updatedAt = new Date().toISOString();
  plan.status = "applying";
  plan.updatedAt = section.updatedAt;
  await writeStructurePlan(plan);
  return { plan: publicStructurePlan(plan), requests: created };
}

async function syncStructurePlanRequestState(requestId) {
  const plan = await readStructurePlan();
  if (!plan || plan.status === "reverted") return;
  const section = plan.sections.find((item) => item.requestIds?.includes(requestId));
  if (!section) return;
  const requests = await Promise.all(section.requestIds.map(async (id) => {
    try {
      return (await readRewriteRequest(id)).value;
    } catch {
      return null;
    }
  }));
  const present = requests.filter(Boolean);
  if (present.length && present.every((request) => request.status === "resolved")) {
    section.status = "applied";
    section.appliedAt = new Date().toISOString();
  } else if (present.some((request) => ["pending", "discussed", "proposed"].includes(request.status))) {
    section.status = "reviewing";
  } else section.status = "pending";
  plan.appliedEtags ||= {};
  for (const sourcePath of section.paths) {
    const source = await readSourceText(sourcePath);
    plan.appliedEtags[sourcePath] = sha(source);
  }
  plan.status = plan.sections.every((item) => item.status === "applied") ? "applied" : "applying";
  plan.updatedAt = new Date().toISOString();
  if (plan.status === "applied") plan.appliedAt = plan.updatedAt;
  await writeStructurePlan(plan);
}

function resolveRequestPath(requestId) {
  if (!requestIdPattern.test(String(requestId || ""))) throw new Error("Invalid rewrite request ID.");
  return path.join(requestsRoot, `${requestId}.json`);
}

export async function readRewriteRequest(requestId) {
  const target = resolveRequestPath(requestId);
  const value = JSON.parse(await fs.readFile(target, "utf8"));
  return { target, value };
}

export function proposalReviewUnits(request, referenceContext = { labels: {}, citations: {} }) {
  if (request?.origin?.type !== "structure" || !request?.proposal) return [];
  const replacement = String(request.proposal.replacementText || "");
  const macros = documentMacros(replacement, referenceContext);
  const units = [];
  for (const block of blocksOf(request.path, replacement)) {
    let rendered = renderOf(request.path, block.raw, block.kind, macros, referenceContext);
    if (block.kind === "math") {
      const environment = block.raw.trim().match(/^\\begin\{([^}]+)\}([\s\S]*?)\\end\{\1\}$/);
      const latex = environment
        ? environment[2].replace(/\\label\{[^}]+\}/g, "").trim()
        : block.raw.trim().replace(/^\\\[/, "").replace(/\\\]$/, "").trim();
      const displayLatex = environment && /^(?:align|alignat|gather|multline)/.test(environment[1])
        ? `\\begin{aligned}${latex}\\end{aligned}`
        : latex;
      rendered = {
        display: displayLatex,
        displayStarts: Array(displayLatex.length).fill(0),
        displayEnds: Array(displayLatex.length).fill(block.raw.length),
        annotations: [{
          type: "math",
          latex: displayLatex,
          display: true,
          start: 0,
          end: displayLatex.length,
        }],
        hidden: false,
      };
    }
    const display = String(rendered.display || "").trim();
    if (!display || rendered.hidden) continue;
    if (["math", "table", "figure"].includes(block.kind) && units.length) {
      const previous = units.at(-1);
      const offset = previous.display.length + 2;
      previous.display = `${previous.display}\n\n${display}`;
      previous.annotations.push(...(rendered.annotations || []).map((annotation) => ({
        ...annotation,
        start: annotation.start + offset,
        end: annotation.end + offset,
      })));
      previous.sourceKey += block.raw;
      previous.rawEnd = block.end;
      previous.editable = false;
      continue;
    }
    const command = block.raw.trim().match(HEADING_COMMAND_PATTERN)?.[1]?.toLowerCase();
    units.push({
      index: block.index,
      kind: block.kind,
      level: { section: 1, subsection: 2, subsubsection: 3, paragraph: 4, subparagraph: 5 }[command] || null,
      display,
      annotations: rendered.annotations || [],
      sourceKey: block.raw,
      sourceIndex: block.index,
      rawStart: block.start,
      rawEnd: block.end,
      raw: block.raw,
      displayStarts: rendered.displayStarts,
      displayEnds: rendered.displayEnds,
      editable: ["heading", "paragraph-heading", "paragraph"].includes(block.kind),
    });
  }
  return units.map((unit, index) => {
    const id = `unit_${unit.sourceIndex}`;
    const legacyId = Object.keys(request.proposalUnitReviews || {})
      .find((key) => key.startsWith(`unit_${unit.sourceIndex}_`));
    const review = request.proposalUnitReviews?.[id] || (legacyId ? request.proposalUnitReviews?.[legacyId] : null);
    return {
      id,
      index,
      kind: unit.kind,
      level: unit.level,
      display: unit.display,
      annotations: unit.annotations,
      rawStart: unit.rawStart,
      rawEnd: unit.rawEnd,
      raw: unit.raw,
      displayStarts: unit.displayStarts,
      displayEnds: unit.displayEnds,
      editable: unit.editable,
      status: review?.status === "confirmed" ? "confirmed" : "pending",
      reviewKind: review?.reviewKind || null,
      reviewedAt: review?.reviewedAt || null,
    };
  });
}

export async function reviewProposalUnit(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (request.status !== "proposed" || !request.proposal || request?.origin?.type !== "structure") {
    throw new Error("This structure proposal is no longer waiting for review.");
  }
  if (request.pendingUnitRevision) {
    throw new Error("Wait for the current unit revision before changing review states.");
  }
  const units = proposalReviewUnits(request, await cachedProjectReferences());
  const unit = units.find((item) => item.id === body.unitId);
  if (!unit) throw new Error("This proposal unit no longer exists. Refresh the review page.");
  request.proposalUnitReviews ||= {};
  for (const key of Object.keys(request.proposalUnitReviews)) {
    if (key === unit.id || key.startsWith(`${unit.id}_`)) delete request.proposalUnitReviews[key];
  }
  if (body.status === "confirmed") {
    request.proposalUnitReviews[unit.id] = {
      status: "confirmed",
      reviewedAt: new Date().toISOString(),
    };
  } else if (body.status === "pending") {
    // Removing both current and legacy unit keys above reopens this unit.
  } else {
    throw new Error("Choose confirmed or pending for this proposal unit.");
  }
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", { id: request.id, path: request.path, status: request.status, reason: "proposal-unit-review" });
  return {
    id: request.id,
    unitId: unit.id,
    status: request.proposalUnitReviews[unit.id]?.status || "pending",
  };
}

function hasLinkedChangeSet(request) {
  return request?.status === "proposed"
    && request?.proposal
    && Array.isArray(request.proposal.linkedChanges)
    && request.proposal.linkedChanges.length > 0;
}

export async function reviewLinkedChange(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (!hasLinkedChangeSet(request)) throw new Error("This comment has no linked change set waiting for review.");
  const status = String(body.status || "");
  if (!["pending", "confirmed", "rejected"].includes(status)) {
    throw new Error("Choose pending, confirmed, or rejected for this linked change.");
  }
  if (body.changeId === "primary") {
    if (status === "rejected") throw new Error("Discard the whole change set instead of skipping its primary passage.");
    request.proposal.primaryReviewStatus = status;
  } else {
    const change = request.proposal.linkedChanges.find((item) => item.id === body.changeId);
    if (!change) throw new Error("This linked proposal no longer exists.");
    if (status === "rejected" && change.required) {
      throw new Error("This change is required for consistency. Revise or discard the whole change set instead of skipping it.");
    }
    change.status = status;
    change.reviewedAt = status === "pending" ? null : new Date().toISOString();
  }
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", { id: request.id, path: request.path, status: request.status, reason: "linked-change-review" });
  return request;
}

export async function confirmAllLinkedChanges(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (!hasLinkedChangeSet(request)) throw new Error("This comment has no linked change set waiting for review.");
  request.proposal.primaryReviewStatus = "confirmed";
  for (const change of request.proposal.linkedChanges) {
    change.status = "confirmed";
    change.reviewedAt = new Date().toISOString();
  }
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", { id: request.id, path: request.path, status: request.status, reason: "linked-change-review-all" });
  return request;
}

// `change` is a path, a replacement and an anchor lookup (anchorLookup).
function prepareSourceReplacement(change) {
  const { path: relativePath, replacementText } = change;
  return readSourceText(relativePath).then((source) => {
    const sourceBlocks = blocksOf(relativePath, source);
    const { match } = findSelectionAnchor(source, sourceBlocks, change);
    if (!match) {
      throw new Error(change.primary
        ? COMMENTED_TEXT_EDITED
        : `The passage this change set rewrites in ${path.basename(relativePath)} was edited, so run the comment again.`);
    }
    const start = match.absoluteStart;
    const end = match.absoluteEnd;
    const sourceMatch = selectionMatchFromAbsolute(sourceBlocks, start, end)
      || selectionSpanFromAbsoluteRange(sourceBlocks, start, end);
    if (!sourceMatch) throw new Error(`${path.basename(relativePath)} no longer contains a reviewable target range.`);
    const replacement = String(replacementText ?? "");
    const nextSource = `${source.slice(0, start)}${replacement}${source.slice(end)}`;
    validateSource(relativePath, nextSource);
    return {
      path: relativePath,
      source,
      sourceBlocks,
      start,
      end,
      replacement,
      nextSource,
    };
  });
}

function updateReviewStateForReplacement(reviewState, prepared) {
  const beforeReview = reviewStateSnapshot(reviewState, prepared.path);
  reviewState.paragraphs[prepared.path] ||= {};
  const nextBlocks = blocksOf(prepared.path, prepared.nextSource);
  const replacementEnd = prepared.start + prepared.replacement.length;
  rebaseDocumentReviewSelections(
    reviewState,
    prepared.path,
    prepared.sourceBlocks,
    nextBlocks,
    prepared.start,
    prepared.end,
    replacementEnd,
  );
  if (prepared.replacement.length) {
    reviewState.selections.push(...splitAbsoluteReviewRange(
      prepared.path,
      nextBlocks,
      prepared.start,
      replacementEnd,
      "accepted",
    ));
  }
  for (const block of prepared.sourceBlocks.filter((block) => block.end > prepared.start && block.start < prepared.end)) {
    delete reviewState.paragraphs[prepared.path][block.id];
  }
  for (const block of nextBlocks.filter((block) => block.end > prepared.start && block.start < replacementEnd)) {
    delete reviewState.paragraphs[prepared.path][block.id];
  }
  return {
    beforeReview,
    afterReview: reviewStateSnapshot(reviewState, prepared.path),
  };
}

export async function applyLinkedChangeSet(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (!hasLinkedChangeSet(request)) throw new Error("This comment has no linked change set waiting for application.");
  const primaryStatus = request.proposal.primaryReviewStatus || "pending";
  const pending = request.proposal.linkedChanges.filter((change) => (change.status || "pending") === "pending");
  if (primaryStatus !== "confirmed" || pending.length) {
    throw new Error("Confirm the primary passage and decide every linked change before applying this set.");
  }
  const rejectedRequired = request.proposal.linkedChanges.filter((change) => change.required && change.status !== "confirmed");
  if (rejectedRequired.length) throw new Error("A required linked change is not confirmed.");

  const selected = [{
    ...proposalLookup(request),
    primary: true,
    path: request.path,
    replacementText: request.proposal.replacementText,
  }, ...request.proposal.linkedChanges.filter((change) => change.status === "confirmed").map((change) => ({
    ...anchorLookup({ kind: "linked", target: change, field: "selectedText" }, request),
    path: change.path,
    replacementText: change.replacementText,
  }))];
  // All or nothing: one target that cannot be written refuses the whole set.
  await assertSourcesWritable(selected.map((change) => change.path));
  const prepared = await Promise.all(selected.map(prepareSourceReplacement));
  // Several changes can target one file, also under two spellings (a symlink,
  // or another letter case on a case-insensitive disk). Each was anchored in
  // the same original text, so they are applied to one copy of the file, the
  // last one first so the offsets before it stay valid, and the file is
  // written once. Writing each change from the original would keep only the
  // last one and leave an undo entry that no longer matches the file.
  // Each file is named by its real path, so its review marks are rebased and
  // stored under the name the page uses, whatever spelling a change gave.
  const byFile = new Map();
  for (const change of prepared) {
    const key = await fs.realpath(resolveDocument(change.path));
    if (!byFile.has(key)) {
      byFile.set(key, { path: path.relative(realRepoRoot, key).split(path.sep).join("/"), changes: [] });
    }
    byFile.get(key).changes.push(change);
  }
  for (const { path: filePath, changes } of byFile.values()) {
    const name = path.basename(filePath);
    if (changes.some((change) => change.source !== changes[0].source)) {
      throw new Error(`${name} changed while the set was being applied. Apply it again.`);
    }
    const ordered = [...changes].sort((a, b) => b.start - a.start);
    for (let index = 1; index < ordered.length; index += 1) {
      if (ordered[index].end > ordered[index - 1].start || ordered[index].start === ordered[index - 1].start) {
        throw new Error(`Two linked changes in ${name} overlap. Reject one of them and apply the set again.`);
      }
    }
  }
  const beforeRequest = structuredClone(request);
  const reviewState = await readState();
  const beforeState = structuredClone(reviewState);
  const files = [...byFile.values()].map(({ path: filePath, changes }) => {
    let current = changes[0].source;
    let beforeReview = null;
    let afterReview = null;
    for (const change of [...changes].sort((a, b) => b.start - a.start)) {
      const nextSource = `${current.slice(0, change.start)}${change.replacement}${current.slice(change.end)}`;
      const snapshots = updateReviewStateForReplacement(reviewState, {
        ...change,
        path: filePath,
        source: current,
        sourceBlocks: blocksOf(filePath, current),
        nextSource,
      });
      beforeReview ??= snapshots.beforeReview;
      afterReview = snapshots.afterReview;
      current = nextSource;
    }
    validateSource(filePath, current);
    return {
      path: filePath,
      beforeSource: changes[0].source,
      afterSource: current,
      afterEtag: sha(current),
      // One range over all changes in the file: the open comments outside it
      // shift exactly, and the text inside it is aligned word by word.
      edit: {
        start: Math.min(...changes.map((change) => change.start)),
        end: Math.max(...changes.map((change) => change.end)),
        replacementEnd: Math.max(...changes.map((change) => change.end)) + current.length - changes[0].source.length,
      },
      beforeReview,
      afterReview,
    };
  });

  request.status = "resolved";
  request.acceptedAt = new Date().toISOString();
  request.resolutionSummary = `Applied linked change set across ${files.length} file${files.length === 1 ? "" : "s"}`;
  request.resolutionEtags = Object.fromEntries(files.map((file) => [file.path, file.afterEtag]));
  const written = [];
  try {
    for (const file of files) {
      await writeSource(file.path, file.afterSource, { previous: file.beforeSource, edit: file.edit, exceptIds: [request.id], reason: "Accepted linked changes" });
      written.push(file);
    }
    await writeState(reviewState);
    await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  } catch (error) {
    for (const file of [...written].reverse()) {
      await writeSource(file.path, file.beforeSource, { previous: file.afterSource, edit: reverseEdit(file.edit), reason: "Rolled back a failed change" }).catch(() => {});
    }
    await writeState(beforeState).catch(() => {});
    throw error;
  }

  await pushUndoAction({
    kind: "linked-change-set",
    label: `Apply linked writing changes across ${files.length} file${files.length === 1 ? "" : "s"}`,
    path: request.path,
    files,
    requestId: request.id,
    beforeRequest,
    afterRequest: structuredClone(request),
  });
  scheduleCompile();
  for (const file of files) {
    emit("document", { path: file.path, reason: "linked-change-set-applied" });
    emit("state", { path: file.path, reason: "linked-change-set-applied" });
  }
  emit("request", { id: request.id, path: request.path, status: "resolved" });
  return request;
}

export async function editProposalUnit(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (request.status !== "proposed" || !request.proposal || request?.origin?.type !== "structure") {
    throw new Error("This structure proposal is no longer waiting for review.");
  }
  if (request.pendingUnitRevision) {
    throw new Error("Wait for the current unit revision before editing another proposal unit.");
  }
  const references = await cachedProjectReferences();
  const units = proposalReviewUnits(request, references);
  const unit = units.find((item) => item.id === body.unitId);
  if (!unit) throw new Error("This proposal unit no longer exists. Refresh the review page.");
  if (!unit.editable) throw new Error("This unit contains a formula, figure, or table. Revise it through the comment so its LaTeX structure stays intact.");
  if (String(body.baseText || "") !== unit.raw) {
    throw new Error("This proposal unit changed while you were editing. Refresh and try again.");
  }
  const nextRaw = String(body.text ?? "");
  const parsed = blocksOf(request.path, nextRaw).filter((block) => {
    const rendered = renderOf(request.path, block.raw, block.kind, documentMacros(nextRaw, references), references);
    return !rendered.hidden && String(rendered.display || "").trim();
  });
  if (parsed.length !== 1 || parsed[0].kind !== unit.kind) {
    throw new Error("Keep this edit within the current paragraph or heading. Use the structure proposal to add or remove blocks.");
  }
  const replacement = String(request.proposal.replacementText || "");
  if (replacement.slice(unit.rawStart, unit.rawEnd) !== unit.raw) {
    throw new Error("This proposal unit could not be merged safely. Refresh and try again.");
  }
  request.proposal.replacementText = `${replacement.slice(0, unit.rawStart)}${nextRaw}${replacement.slice(unit.rawEnd)}`;
  request.proposal.replacementDisplay = renderOf(request.path, request.proposal.replacementText, "paragraph").display;
  request.proposalUnitReviews ||= {};
  for (const key of Object.keys(request.proposalUnitReviews)) {
    if (key === unit.id || key.startsWith(`${unit.id}_`)) delete request.proposalUnitReviews[key];
  }
  request.proposalUnitReviews[unit.id] = {
    status: "confirmed",
    reviewKind: "human",
    reviewedAt: new Date().toISOString(),
  };
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  emit("request", { id: request.id, path: request.path, status: request.status, reason: "proposal-unit-edit" });
  return { id: request.id, unitId: unit.id, status: "confirmed", reviewKind: "human" };
}

export async function acceptRewriteProposal(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (request.status !== "proposed" || !request.proposal) throw new Error("This comment has no proposal waiting for confirmation.");
  if (hasLinkedChangeSet(request)) {
    throw new Error("Review and apply this linked change set as one atomic manuscript update.");
  }
  if (request.pendingUnitRevision) {
    throw new Error("Wait for the agent to finish revising the current unit before applying this structure group.");
  }
  const reviewUnits = proposalReviewUnits(request, await cachedProjectReferences());
  if (reviewUnits.length > 1 && reviewUnits.some((unit) => unit.status !== "confirmed")) {
    const remaining = reviewUnits.filter((unit) => unit.status !== "confirmed").length;
    throw new Error(`Review all ${reviewUnits.length} structure units before applying this grouped rewrite (${remaining} remaining).`);
  }
  const beforeRequest = structuredClone(request);
  const absolutePath = resolveDocument(request.path);
  await assertSourcesWritable([request.path]);
  const source = await readSourceText(request.path);
  const sourceBlocks = blocksOf(request.path, source);
  const { match } = findSelectionAnchor(source, sourceBlocks, proposalLookup(request));
  if (!match) throw new Error(COMMENTED_TEXT_EDITED);
  const start = match.absoluteStart;
  const end = match.absoluteEnd;
  const sourceMatch = selectionMatchFromAbsolute(sourceBlocks, start, end)
    || selectionSpanFromAbsoluteRange(sourceBlocks, start, end);
  if (!sourceMatch) throw new Error("The proposed source range no longer belongs to the selected passage.");
  const replacement = String(request.proposal.replacementText || "");
  const nextSource = `${source.slice(0, start)}${replacement}${source.slice(end)}`;
  validateSource(request.path, nextSource);
  const edit = { start, end, replacementEnd: start + replacement.length };
  await writeSource(request.path, nextSource, { previous: source, edit, exceptIds: [request.id], reason: "Accepted a proposal" });
  request.status = "resolved";
  request.acceptedAt = new Date().toISOString();
  request.resolutionSummary = request.proposal.summary || "Accepted Paper Pal proposal";
  request.resolutionEtag = sha(nextSource);
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);

  const reviewState = await readState();
  const beforeReview = reviewStateSnapshot(reviewState, request.path);
  reviewState.paragraphs[request.path] ||= {};
  const nextBlocks = blocksOf(request.path, nextSource);
  const replacementEnd = start + replacement.length;
  rebaseDocumentReviewSelections(reviewState, request.path, sourceBlocks, nextBlocks, start, end, replacementEnd);
  if (replacement.length) {
    reviewState.selections.push(...splitAbsoluteReviewRange(request.path, nextBlocks, start, replacementEnd, "accepted"));
  }
  for (const block of sourceBlocks.filter((block) => block.end > start && block.start < end)) {
    delete reviewState.paragraphs[request.path][block.id];
  }
  for (const block of nextBlocks.filter((block) => block.end > start && block.start < replacementEnd)) {
    delete reviewState.paragraphs[request.path][block.id];
  }
  const afterReview = reviewStateSnapshot(reviewState, request.path);
  await writeState(reviewState);
  await pushUndoAction({
    kind: "accept-proposal",
    label: `Accept proposal in ${path.basename(request.path)}`,
    path: request.path,
    beforeSource: source,
    afterSource: nextSource,
    afterEtag: sha(nextSource),
    beforeReview,
    afterReview,
    edit,
    requestId: request.id,
    beforeRequest,
    afterRequest: structuredClone(request),
  });
  scheduleCompile();
  emit("document", { path: request.path, reason: "proposal-accepted" });
  emit("request", { id: request.id, path: request.path, status: "resolved" });
  await syncStructurePlanRequestState(request.id);
  return request;
}

export async function undoLastAction() {
  const actions = await readUndoStack();
  const action = actions.at(-1);
  if (!action) throw new Error("Nothing to undo.");

  const state = await readState();
  const files = Array.isArray(action.files) && action.files.length
    ? action.files
    : [{
        path: action.path,
        beforeSource: action.beforeSource,
        afterSource: action.afterSource,
        afterEtag: action.afterEtag,
        beforeReview: action.beforeReview,
        afterReview: action.afterReview,
        edit: action.edit,
      }];
  for (const file of files) {
    const currentSource = await readSourceText(file.path);
    if (file.afterEtag && sha(currentSource) !== file.afterEtag) {
      throw new Error(`${path.basename(file.path)} changed after this action. Undo was not applied.`);
    }
    const currentReview = reviewStateSnapshot(state, file.path);
    if (file.afterReview && !sameSnapshot(currentReview, file.afterReview)) {
      throw new Error(`The review state for ${path.basename(file.path)} changed after this action. Undo was not applied.`);
    }
  }

  if (action.requestId && action.afterRequest) {
    const stored = await readRewriteRequest(action.requestId);
    if (JSON.stringify(stored.value) !== JSON.stringify(action.afterRequest)) {
      throw new Error("The proposal changed after this action. Undo was not applied.");
    }
  }
  if (action.beforePlan) {
    const plan = await readStructurePlan();
    if (plan?.id !== action.structurePlanId || plan.status !== "reverted") {
      throw new Error("The structure plan changed after this action. Undo was not applied.");
    }
  }

  await assertSourcesWritable(files.filter((file) => typeof file.beforeSource === "string").map((file) => file.path));
  // Open comments follow the text back (writeSource). The action's own
  // request is resolved until it is restored below with its earlier anchor.
  for (const file of files) {
    if (typeof file.beforeSource === "string") {
      await writeSource(file.path, file.beforeSource, {
        previous: typeof file.afterSource === "string" ? file.afterSource : null,
        edit: reverseEdit(file.edit),
        reason: "Undo",
      });
    }
    if (file.beforeReview) restoreReviewStateSnapshot(state, file.path, file.beforeReview);
  }
  if (files.some((file) => file.beforeReview)) {
    await writeState(state);
  }
  if (action.requestId && action.beforeRequest) {
    await atomicWrite(resolveRequestPath(action.requestId), `${JSON.stringify(action.beforeRequest, null, 2)}\n`);
  }
  if (action.beforePlan) await writeStructurePlan(action.beforePlan);

  actions.pop();
  await writeUndoStack(actions);
  if (files.some((file) => typeof file.beforeSource === "string")) scheduleCompile();
  for (const file of files) {
    emit("document", { path: file.path, reason: "undo" });
    emit("state", { path: file.path, reason: "undo" });
  }
  if (action.requestId) {
    emit("request", {
      id: action.requestId,
      path: action.path,
      reason: "undo",
      status: action.beforeRequest?.status || "proposed",
    });
    await syncStructurePlanRequestState(action.requestId);
  }
  const undo = await undoStatus();
  emit("undo", undo);
  return { undone: { id: action.id, kind: action.kind, label: action.label, path: action.path }, undo };
}

export async function rejectRewriteProposal(body) {
  const { target, value: request } = await readRewriteRequest(body.id);
  if (request.status !== "proposed" || !request.proposal) throw new Error("This comment has no proposal waiting for confirmation.");
  request.proposalHistory ||= [];
  request.proposalHistory.push({ ...request.proposal, rejectedAt: new Date().toISOString() });
  delete request.proposal;
  request.status = "rejected";
  request.rejectedAt = new Date().toISOString();
  await atomicWrite(target, `${JSON.stringify(request, null, 2)}\n`);
  codexRuns.delete(request.id);
  await writeCodexRunJson(request.id, "STATUS.json", {
    taskId: request.id,
    state: "REJECTED",
    finishedAt: request.rejectedAt,
  });
  emit("request", { id: request.id, path: request.path, status: "rejected" });
  await syncStructurePlanRequestState(request.id);
  return request;
}

export async function listRequests() {
  const entries = await fs.readdir(requestsRoot, { withFileTypes: true });
  const requests = [];
  const documentCache = new Map();
  const proposalReferences = await cachedProjectReferences();

  async function anchorFor(request) {
    if (!request?.path || !request?.selectedText) return { anchorValid: false };
    let document = documentCache.get(request.path);
    if (!document) {
      try {
        const source = await readSourceText(request.path);
        document = { source, blocks: blocksOf(request.path, source) };
      } catch {
        document = { source: "", blocks: [] };
      }
      documentCache.set(request.path, document);
    }
    const { match } = findSelectionAnchor(document.source, document.blocks, request);
    return match
      ? {
          anchorValid: true,
          resolvedBlockIndex: match.startBlock.index,
          resolvedEndBlockIndex: match.endBlock.index,
          resolvedStart: match.start,
          resolvedEnd: match.end,
          resolvedAbsoluteStart: match.absoluteStart,
          resolvedAbsoluteEnd: match.absoluteEnd,
        }
      : { anchorValid: false };
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const request = JSON.parse(await fs.readFile(path.join(requestsRoot, entry.name), "utf8"));
      // Preserve requests from superseded manuscripts on disk, but keep them
      // out of the active review surface for the configured source root.
      resolveDocument(request.path);
      if (request.proposal) {
        const linkedChanges = await Promise.all((request.proposal.linkedChanges || []).map(async (change) => ({
          ...change,
          originalDisplay: renderOf(change.path || request.path, String(change.selectedText || ""), "paragraph", new Map(), proposalReferences).display,
          replacementDisplay: renderOf(change.path || request.path, String(change.replacementText || ""), "paragraph", new Map(), proposalReferences).display,
          ...(await anchorFor({
            path: change.path,
            ...anchorLookup({ kind: "linked", target: change, field: "selectedText" }, request),
          })),
        })));
        request.proposal = {
          ...request.proposal,
          originalDisplay: renderOf(request.path, String(request.proposal.originalText || ""), "paragraph", new Map(), proposalReferences).display,
          replacementDisplay: renderOf(request.path, String(request.proposal.replacementText || ""), "paragraph", new Map(), proposalReferences).display,
          reviewUnits: proposalReviewUnits(request, proposalReferences),
          linkedChanges,
        };
      }
      if (["pending", "proposed", "discussed"].includes(request.status)) Object.assign(request, await anchorFor(request));
      const agent = codexRuns.get(request.id) || await persistedCodexRunPayload(request);
      if (agent) {
        request.agentStatus = agent.status;
        if (agent.error) request.agentError = agent.error;
        // When the current state began; the page counts the seconds of a run from it.
        if (agent.updatedAt) request.agentUpdatedAt = agent.updatedAt;
      }
      requests.push(request);
    } catch {
      // Keep one malformed request from breaking the UI.
    }
  }
  return requests.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
