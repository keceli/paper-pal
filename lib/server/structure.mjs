// The structure plan: proposed section outlines, confirming, applying and
// reverting a plan.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { sha } from "../util.mjs";
import { readChatSession } from "./chat.mjs";
import { scheduleCompile } from "./compile.mjs";
import { HttpError, resolveDocument, structurePlanPath } from "./context.mjs";
import { documentPayload, paperStructure } from "./document.mjs";
import { emit } from "./http.mjs";
import { listRequests } from "./requests.mjs";
import { readSourceText, writeSource } from "./sources.mjs";
import {
  assertSourcesWritable,
  atomicWrite,
  pushUndoAction,
  readState,
  restoreReviewStateSnapshot,
  reviewStateSnapshot,
  sameSnapshot,
  writeState,
} from "./storage.mjs";

export async function activeStructurePrompt(context) {
  if (!context?.sectionIds?.length) return null;
  const structure = await paperStructure();
  const sections = context.sectionIds
    .map((id) => structure.sections.find((section) => section.id === id))
    .filter(Boolean);
  if (!sections.length) return null;
  return {
    snapshotHash: structure.snapshotHash,
    selectedSections: sections.map((section) => ({
      id: section.id,
      number: section.number,
      title: section.title,
      currentTree: section.nodes,
      sources: section.sources.map((source) => ({
        path: source.path,
        start: source.start,
        end: source.end,
        etag: source.etag,
        text: source.text,
      })),
    })),
    paperOutline: structure.sections
      .filter((section) => !section.appendix)
      .map((section) => ({ id: section.id, number: section.number, title: section.title })),
  };
}

function normalizeProposedStructureNode(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 6) return null;
  const title = String(value.title || value.role || "").trim();
  if (!title) return null;
  const allowedChanges = new Set(["keep", "move", "split", "merge", "new", "remove", "rewrite"]);
  return {
    id: String(value.id || `proposal_${randomBytes(4).toString("hex")}`),
    title: title.slice(0, 240),
    kind: new Set(["section", "subsection", "paragraph"]).has(value.kind) ? value.kind : "paragraph",
    change: allowedChanges.has(value.change) ? value.change : "rewrite",
    reason: String(value.reason || "").trim().slice(0, 800),
    sourceNodeIds: Array.isArray(value.sourceNodeIds) ? value.sourceNodeIds.map(String).slice(0, 12) : [],
    children: Array.isArray(value.children)
      ? value.children.map((child) => normalizeProposedStructureNode(child, depth + 1)).filter(Boolean).slice(0, 40)
      : [],
  };
}

export function publicStructurePlan(plan) {
  if (!plan) return null;
  const { sourceSnapshots, reviewSnapshots, appliedEtags, ...visible } = plan;
  return {
    ...visible,
    sources: (sourceSnapshots || []).map(({ path: sourcePath, etag }) => ({ path: sourcePath, etag })),
  };
}

export async function readStructurePlan({ publicOnly = false } = {}) {
  try {
    const plan = JSON.parse(await fs.readFile(structurePlanPath, "utf8"));
    return publicOnly ? publicStructurePlan(plan) : plan;
  } catch {
    return null;
  }
}

export async function writeStructurePlan(plan) {
  await atomicWrite(structurePlanPath, `${JSON.stringify(plan, null, 2)}\n`);
  const visible = publicStructurePlan(plan);
  emit("structure-plan", visible);
  return visible;
}

function latestStructureProposal(session) {
  return [...(session?.messages || [])].reverse().find((message) => message.structureProposal)?.structureProposal || null;
}

function normalizedConfirmedProposal(value, structure) {
  if (!value || typeof value !== "object") throw new Error("No structure proposal is available to confirm.");
  const allowedIds = new Set(structure.sections.map((section) => section.id));
  const sections = (Array.isArray(value.sections) ? value.sections : [])
    .filter((section) => section && typeof section === "object")
    .map((section) => ({
      sectionId: String(section.sectionId || ""),
      title: String(section.title || "").trim().slice(0, 240),
      reason: String(section.reason || "").trim().slice(0, 1200),
      nodes: (Array.isArray(section.nodes) ? section.nodes : [])
        .map((node) => normalizeProposedStructureNode(node))
        .filter(Boolean),
    }))
    .filter((section) => allowedIds.has(section.sectionId) && section.title && section.nodes.length);
  if (!sections.length) throw new Error("The proposed structure does not match the current paper sections.");
  return {
    summary: String(value.summary || "Confirmed paper restructuring plan").trim().slice(0, 1600),
    sections,
    basedOnSnapshot: String(value.basedOnSnapshot || ""),
    createdAt: value.createdAt || new Date().toISOString(),
  };
}

export async function confirmStructurePlan(body = {}) {
  const structure = await paperStructure();
  const session = await readChatSession({ id: body.sessionId || null, create: false });
  const proposal = normalizedConfirmedProposal(body.proposal || latestStructureProposal(session), structure);
  const stale = Boolean(proposal.basedOnSnapshot && proposal.basedOnSnapshot !== structure.snapshotHash);
  if (stale && body.force !== true) {
    throw new Error("The paper changed after this structure was proposed. Review the current tree and generate or explicitly reconfirm the plan.");
  }
  const currentById = new Map(structure.sections.map((section) => [section.id, section]));
  const involvedPaths = [...new Set(proposal.sections.flatMap((section) =>
    (currentById.get(section.sectionId)?.sources || []).map((source) => source.path)
  ))];
  const reviewState = await readState();
  const sourceSnapshots = [];
  const reviewSnapshots = {};
  for (const sourcePath of involvedPaths) {
    const payload = await documentPayload(sourcePath);
    sourceSnapshots.push({ path: sourcePath, etag: payload.etag, source: payload.source });
    reviewSnapshots[sourcePath] = reviewStateSnapshot(reviewState, sourcePath);
  }
  const now = new Date().toISOString();
  const plan = {
    version: 1,
    id: `structure_${Date.now()}_${randomBytes(3).toString("hex")}`,
    status: "confirmed",
    createdAt: now,
    confirmedAt: now,
    chatSessionId: session?.id || null,
    basedOnSnapshot: structure.snapshotHash,
    proposal,
    staleAtConfirmation: stale,
    sourceSnapshots,
    reviewSnapshots,
    appliedEtags: {},
    sections: proposal.sections.map((section) => {
      const current = currentById.get(section.sectionId);
      return {
        sectionId: section.sectionId,
        number: current?.number || "",
        title: section.title,
        status: "pending",
        paths: [...new Set((current?.sources || []).map((source) => source.path))],
        sources: (current?.sources || []).map((source) => ({
          path: source.path,
          start: source.start,
          end: source.end,
        })),
        requestIds: [],
      };
    }),
  };
  return writeStructurePlan(plan);
}

export async function markStructurePlanApplied(body = {}) {
  const plan = await readStructurePlan();
  if (!plan || plan.status === "reverted") throw new Error("There is no active structure plan to mark as applied.");
  const requested = new Set(Array.isArray(body.sectionIds) && body.sectionIds.length
    ? body.sectionIds.map(String)
    : plan.sections.map((section) => section.sectionId));
  for (const section of plan.sections) {
    if (requested.has(section.sectionId)) {
      section.status = "applied";
      section.appliedAt = new Date().toISOString();
    }
  }
  plan.appliedEtags ||= {};
  for (const snapshot of plan.sourceSnapshots || []) {
    const source = await readSourceText(snapshot.path);
    plan.appliedEtags[snapshot.path] = sha(source);
  }
  plan.status = plan.sections.every((section) => section.status === "applied") ? "applied" : "applying";
  plan.updatedAt = new Date().toISOString();
  if (plan.status === "applied") plan.appliedAt = plan.updatedAt;
  return writeStructurePlan(plan);
}

export async function revertStructurePlan(body = {}) {
  const plan = await readStructurePlan();
  if (!plan || plan.status === "reverted") throw new Error("There is no active restructuring to revert.");
  const activeRequests = (await listRequests()).filter((request) =>
    ["pending", "discussed", "proposed"].includes(request.status) &&
    plan.sections.some((section) => section.requestIds?.includes(request.id))
  );
  if (activeRequests.length) throw new Error("Resolve or delete the active structure rewrite proposals before reverting the whole plan.");
  const beforePlan = structuredClone(plan);
  // A file that still holds its snapshot is left alone, so a read-only
  // (non-UTF-8) file the plan never changed does not block the revert.
  const unchanged = new Set();
  const currentSources = new Map();
  for (const snapshot of plan.sourceSnapshots || []) {
    const current = await fs.readFile(resolveDocument(snapshot.path), "utf8");
    currentSources.set(snapshot.path, current);
    if (current === snapshot.source) unchanged.add(snapshot.path);
  }
  await assertSourcesWritable((plan.sourceSnapshots || []).map((snapshot) => snapshot.path).filter((item) => !unchanged.has(item)));
  const reviewState = await readState();
  // Edits and confirmations made after the plan was applied (or, for a file
  // the plan has not touched yet, after it was approved) would be replaced by
  // the snapshot, so the author has to confirm that explicitly. A file that is
  // back at its snapshot loses no text. Review state is compared only before
  // the plan touched the file: accepting its proposals changes review state.
  if (body.force !== true) {
    const editedPaths = [];
    const reviewedPaths = [];
    let sinceApplied = true;
    for (const snapshot of plan.sourceSnapshots || []) {
      const expected = plan.appliedEtags?.[snapshot.path];
      const edited = !unchanged.has(snapshot.path) && (!expected || sha(currentSources.get(snapshot.path)) !== expected);
      const reviewed = !expected && !sameSnapshot(
        reviewStateSnapshot(reviewState, snapshot.path),
        plan.reviewSnapshots?.[snapshot.path] || { selections: [], paragraphs: {} },
      );
      if (edited) editedPaths.push(snapshot.path);
      if (reviewed) reviewedPaths.push(snapshot.path);
      if ((edited || reviewed) && !expected) sinceApplied = false;
    }
    const changedPaths = [...new Set([...editedPaths, ...reviewedPaths])];
    if (changedPaths.length) {
      const names = changedPaths.length === 1 ? changedPaths[0]
        : changedPaths.length === 2 ? `${changedPaths[0]} and ${changedPaths[1]}`
          : `${changedPaths[0]} and ${changedPaths.length - 1} more files`;
      const when = `after this structure plan was ${sinceApplied ? "applied" : "approved"}`;
      const lead = editedPaths.length
        ? `${names} changed ${when}, and reverting would discard those ${reviewedPaths.length ? "edits and confirmations" : "edits"}.`
        : `Confirmations in ${names} changed ${when}, and reverting would discard them.`;
      throw new HttpError(409, `${lead} Confirm the revert to replace them; Undo can bring them back.`);
    }
  }
  const beforeState = structuredClone(reviewState);
  const undoFiles = [];
  const written = [];
  try {
    for (const snapshot of plan.sourceSnapshots || []) {
      const beforeReview = reviewStateSnapshot(reviewState, snapshot.path);
      if (!unchanged.has(snapshot.path)) {
        await writeSource(snapshot.path, snapshot.source, { previous: currentSources.get(snapshot.path), reason: "Reverted a structure plan" });
        written.push(snapshot.path);
      }
      restoreReviewStateSnapshot(reviewState, snapshot.path, plan.reviewSnapshots?.[snapshot.path]);
      const afterReview = reviewStateSnapshot(reviewState, snapshot.path);
      if (unchanged.has(snapshot.path) && sameSnapshot(beforeReview, afterReview)) continue;
      undoFiles.push({
        path: snapshot.path,
        ...(unchanged.has(snapshot.path) ? {} : { beforeSource: currentSources.get(snapshot.path), afterSource: snapshot.source }),
        afterEtag: sha(snapshot.source),
        beforeReview,
        afterReview,
      });
    }
    await writeState(reviewState);
    // The revert replaces whole files, so it must be undoable like every other
    // source write; Undo also makes the plan active again.
    if (undoFiles.length) {
      await pushUndoAction({
        kind: "structure-revert",
        label: "Revert structure plan",
        path: undoFiles[0].path,
        files: undoFiles,
        structurePlanId: plan.id,
        beforePlan,
      });
    }
  } catch (error) {
    // All files or none: a write that fails partway (a read-only folder, a
    // full disk) must not leave some files reverted with no undo entry.
    for (const sourcePath of [...written].reverse()) {
      await writeSource(sourcePath, currentSources.get(sourcePath), { reason: "Rolled back a failed change" }).catch(() => {});
    }
    await writeState(beforeState).catch(() => {});
    throw error;
  }
  plan.status = "reverted";
  plan.revertedAt = new Date().toISOString();
  plan.updatedAt = plan.revertedAt;
  scheduleCompile();
  for (const snapshot of plan.sourceSnapshots || []) {
    emit("document", { path: snapshot.path, reason: "structure-reverted" });
    emit("state", { path: snapshot.path, reason: "structure-reverted" });
  }
  return writeStructurePlan(plan);
}

export function extractStructureProposal(content, activeStructure) {
  const fence = /```structure-proposal\s*\n([\s\S]*?)\n```/i;
  const match = String(content || "").match(fence);
  if (!match) return { content: String(content || "").trim(), proposal: null };
  try {
    const parsed = JSON.parse(match[1]);
    const allowedIds = new Set(activeStructure?.sectionIds || []);
    const sections = (Array.isArray(parsed.sections) ? parsed.sections : [])
      .filter((section) => section && typeof section === "object")
      .map((section) => ({
        sectionId: String(section.sectionId || ""),
        title: String(section.title || "").trim().slice(0, 240),
        reason: String(section.reason || "").trim().slice(0, 1200),
        nodes: (Array.isArray(section.nodes) ? section.nodes : [])
          .map((node) => normalizeProposedStructureNode(node))
          .filter(Boolean),
      }))
      .filter((section) => allowedIds.has(section.sectionId) && section.nodes.length);
    if (!sections.length) return { content: String(content || "").trim(), proposal: null };
    return {
      content: String(content || "").replace(fence, "").trim(),
      proposal: {
        summary: String(parsed.summary || "Proposed paper structure").trim().slice(0, 1600),
        sections,
        basedOnSnapshot: activeStructure?.snapshotHash || null,
        createdAt: new Date().toISOString(),
      },
    };
  } catch {
    return { content: String(content || "").trim(), proposal: null };
  }
}
