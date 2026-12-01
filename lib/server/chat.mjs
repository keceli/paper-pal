// Project chat: sessions and their archive, selection and structure context,
// the chat queue and turns, and proposals made from a chat.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildAgentInvocation, captureAgentOutput, childEnvironment, providerLabel, providerModel } from "../../agent-providers.mjs";
import { TEMP_PREFIX } from "../../names.mjs";
import {
  assertAgentEnabled,
  codexEntryPoints,
  codexRuns,
  createContextBudget,
  inlinedProjectContext,
  providerReadsRepo,
  terminologyForTask,
} from "./agent.mjs";
import { findSelectionAnchor, selectionAnchorPayload } from "./anchors.mjs";
import {
  assertProviderReady,
  chatArchiveRoot,
  chatIdPattern,
  chatSessionPath,
  config,
  defaultProvider,
  repoRoot,
  resolveDocument,
  resolveProvider,
} from "./context.mjs";
import { documentPayload, paperStructure } from "./document.mjs";
import { emit, publicErrorMessage } from "./http.mjs";
import { agentFailureMessage, spawnCaptured, terminateChild } from "./processes.mjs";
import { buildRewriteRequest, persistRewriteRequest, readRewriteRequest } from "./requests.mjs";
import { atomicWrite, withProjectLock } from "./storage.mjs";
import { activeStructurePrompt, extractStructureProposal } from "./structure.mjs";

let currentChatSessionId = null;

const chatQueue = [];

export const activeChatRuns = new Map();

// Stopped runs whose child may still be exiting; shutdown signals them too.
export const stoppedChatRuns = new Set();

export const maxConcurrentChatTurns = Math.max(1, Number(config.codex?.chatConcurrency) || 1);

let chatQueueDraining = false;

async function normalizeChatSelectionContext(value, message = null, { requireEtag = true, editedMessage = null } = {}) {
  if (!value || typeof value !== "object") return null;
  const pathValue = String(value.path || message?.activePath || "");
  const selectedText = String(value.selectedText || "");
  if (!pathValue || !selectedText) throw new Error("The chat selection is incomplete. Reselect the passage and try again.");
  const payload = await documentPayload(pathValue);
  const suppliedEtag = String(value.etag || value.documentEtag || "");
  if (requireEtag && suppliedEtag && suppliedEtag !== payload.etag) {
    throw new Error("The source changed after you selected this passage. Reselect it before opening Chat.");
  }
  const { match, matchCount } = findSelectionAnchor(payload.source, payload.blocks, {
    ...value,
    selectedText,
  });
  if (!match) {
    throw new Error(editedMessage || (matchCount > 1
      ? "The selected text appears more than once, so reselect the passage and try again."
      : "The selected text was edited, so reselect the passage and try again."));
  }
  return selectionAnchorPayload(pathValue, payload.etag, payload.source, match, selectedText, message);
}

async function normalizeChatStructureContext(value, message = null, { requireSnapshot = true } = {}) {
  if (!value || typeof value !== "object") return null;
  const requestedIds = [...new Set(Array.isArray(value.sectionIds) ? value.sectionIds.map(String) : [])];
  if (!requestedIds.length) throw new Error("Choose at least one section for Structure Chat.");
  const structure = await paperStructure();
  if (requireSnapshot && value.snapshotHash && value.snapshotHash !== structure.snapshotHash) {
    throw new Error("The paper structure changed after you selected these sections. Refresh Structure and try again.");
  }
  const sections = requestedIds.map((id) => structure.sections.find((section) => section.id === id)).filter(Boolean);
  if (sections.length !== requestedIds.length) throw new Error("One of the selected sections no longer exists. Refresh Structure and try again.");
  return {
    sectionIds: sections.map((section) => section.id),
    snapshotHash: structure.snapshotHash,
    label: sections.map((section) => `${section.number} ${section.title}`).join(" · "),
    sections: sections.map((section) => ({
      id: section.id,
      number: section.number,
      title: section.title,
      paths: [...new Set(section.sources.map((source) => source.path))],
      snapshotHash: section.snapshotHash,
    })),
    selectedAt: message?.createdAt || new Date().toISOString(),
    messageId: message?.id || null,
  };
}

function legacySelectionFromMessage(message) {
  if (message?.role !== "user") return null;
  const content = String(message.content || "");
  const source = content.match(/(?:^|\n)Source:\s*([^\n]+)\s*(?:\n|$)/);
  const passage = content.match(/<selected_passage>\s*\n([\s\S]*?)\n\s*<\/selected_passage>/);
  if (!source || !passage) return null;
  return {
    path: source[1].trim(),
    selectedText: passage[1].trim(),
  };
}

async function hydrateChatSelectionLinks(session) {
  let currentSelection = null;
  let currentStructure = null;
  let changed = false;
  for (const message of session.messages) {
    if (message.role === "user") {
      if (message.selectionContext?.selectedText) {
        currentSelection = message.selectionContext;
        currentStructure = null;
      } else if (message.structureContext?.sectionIds?.length) {
        currentStructure = message.structureContext;
        currentSelection = null;
      } else {
        const legacy = legacySelectionFromMessage(message);
        if (legacy) {
          try {
            currentSelection = await normalizeChatSelectionContext(legacy, message, { requireEtag: false });
            message.selectionContext = currentSelection;
            changed = true;
          } catch {
            currentSelection = null;
          }
        }
      }
    } else if (message.role === "assistant") {
      if (currentSelection?.messageId && !message.selectionMessageId) {
        message.selectionMessageId = currentSelection.messageId;
        changed = true;
      }
      if (currentStructure?.messageId && !message.structureMessageId) {
        message.structureMessageId = currentStructure.messageId;
        changed = true;
      }
    }
  }
  if (currentSelection && JSON.stringify(session.activeSelection || null) !== JSON.stringify(currentSelection)) {
    session.activeSelection = currentSelection;
    changed = true;
  } else if (!currentSelection && session.activeSelection) {
    delete session.activeSelection;
    changed = true;
  }
  if (currentStructure && JSON.stringify(session.activeStructure || null) !== JSON.stringify(currentStructure)) {
    session.activeStructure = currentStructure;
    changed = true;
  } else if (!currentStructure && session.activeStructure) {
    delete session.activeStructure;
    changed = true;
  }
  return changed;
}

function createEmptyChatSession() {
  const now = new Date().toISOString();
  return {
    version: 1,
    id: `chat_${Date.now()}_${randomBytes(3).toString("hex")}`,
    createdAt: now,
    updatedAt: now,
    status: "idle",
    // The provider's own default model is used when none is configured; the
    // model that actually answered is recorded on each assistant message.
    provider: defaultProvider,
    model: providerModel(defaultProvider, config, { chat: true }),
    reasoningEffort: config.codex?.chatReasoningEffort || "medium",
    messages: [],
  };
}

function chatArchivePath(sessionId) {
  if (!chatIdPattern.test(String(sessionId || ""))) throw new Error("Invalid chat session ID.");
  return path.join(chatArchiveRoot, `${sessionId}.json`);
}

async function ensureCurrentChatSessionId() {
  if (currentChatSessionId) return currentChatSessionId;
  try {
    const current = JSON.parse(await fs.readFile(chatSessionPath, "utf8"));
    if (chatIdPattern.test(String(current?.id || ""))) currentChatSessionId = current.id;
  } catch {
    // A first session will be created by readChatSession.
  }
  return currentChatSessionId;
}

async function writeChatSession(session, { makeCurrent = false, preserveUpdatedAt = false } = {}) {
  if (!chatIdPattern.test(String(session?.id || ""))) throw new Error("Invalid chat session ID.");
  if (!preserveUpdatedAt) session.updatedAt = new Date().toISOString();
  if (makeCurrent) currentChatSessionId = session.id;
  await ensureCurrentChatSessionId();
  const isCurrent = session.id === currentChatSessionId;
  const target = isCurrent ? chatSessionPath : chatArchivePath(session.id);
  await atomicWrite(target, `${JSON.stringify(session, null, 2)}\n`);
  emit("chat", { id: session.id, status: session.status, updatedAt: session.updatedAt, isCurrent });
  return session;
}

export async function readChatSession({ id = null, create = true, normalize = true } = {}) {
  await ensureCurrentChatSessionId();
  let session;
  const requestedId = id ? String(id) : currentChatSessionId;
  try {
    const target = requestedId && requestedId !== currentChatSessionId
      ? chatArchivePath(requestedId)
      : chatSessionPath;
    session = JSON.parse(await fs.readFile(target, "utf8"));
  } catch {
    if (!create || id) return null;
    session = createEmptyChatSession();
    currentChatSessionId = session.id;
    await writeChatSession(session, { makeCurrent: true });
  }
  session.messages = Array.isArray(session.messages) ? session.messages : [];
  let changed = await hydrateChatSelectionLinks(session);
  const runIsMissing = !activeChatRuns.has(session.id) && !chatQueue.includes(session.id);
  if (normalize && ["queued", "running"].includes(session.status) && runIsMissing) {
    session.status = "interrupted";
    session.error = "The previous chat run was interrupted when the local server restarted. Your messages are preserved; send another message to continue.";
    changed = true;
  }
  if (changed) await writeChatSession(session);
  return session;
}

export async function newChatSession() {
  const current = await readChatSession({ create: false, normalize: false });
  const next = createEmptyChatSession();
  currentChatSessionId = next.id;
  if (current?.id) {
    await atomicWrite(chatArchivePath(current.id), `${JSON.stringify(current, null, 2)}\n`);
  }
  return writeChatSession(next, { makeCurrent: true });
}

export async function selectChatSession(body) {
  const sessionId = String(body.id || "");
  if (!chatIdPattern.test(sessionId)) throw new Error("Choose a valid chat session.");
  await ensureCurrentChatSessionId();
  if (sessionId === currentChatSessionId) return readChatSession({ id: sessionId });
  const selected = await readChatSession({ id: sessionId, create: false });
  if (!selected) throw new Error("This chat session no longer exists.");
  const current = await readChatSession({ create: false, normalize: false });
  currentChatSessionId = selected.id;
  if (current?.id) {
    await atomicWrite(chatArchivePath(current.id), `${JSON.stringify(current, null, 2)}\n`);
  }
  await writeChatSession(selected, { makeCurrent: true, preserveUpdatedAt: true });
  // The current file is now the only copy. A stale archive copy would list the
  // chat as interrupted (it still says "running") once this run has finished.
  await fs.rm(chatArchivePath(selected.id), { force: true });
  emit("chats", { currentId: selected.id, reason: "selected" });
  return selected;
}

function chatSessionTitle(session) {
  const userMessages = (session.messages || []).filter((message) => message.role === "user");
  if (!userMessages.length) return "New chat";
  const selectionQuestion = [...userMessages].reverse()
    .map((message) => String(message.content || "").match(/(?:^|\n)My question:\s*\n([\s\S]*?)(?:\n\n|$)/i)?.[1]?.trim())
    .find(Boolean);
  const shortQuestion = userMessages
    .map((message) => String(message.content || "").replace(/\s+/g, " ").trim())
    .find((content) => content.length > 3 && content.length <= 220 && !/^(?:continue|go on|继续)$/i.test(content));
  const candidate = selectionQuestion || shortQuestion || String(userMessages[0].content || "");
  const title = candidate.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return title.slice(0, 72) || "New chat";
}

export async function listChatSessions() {
  await ensureCurrentChatSessionId();
  const byId = new Map();
  const readSummary = async (target, isCurrent = false) => {
    try {
      const session = JSON.parse(await fs.readFile(target, "utf8"));
      if (!chatIdPattern.test(String(session?.id || ""))) return;
      // The current session is read from its own file; an archive copy of it
      // is left over from before it was selected.
      if (!isCurrent && session.id === currentChatSessionId) return;
      const runIsMissing = !activeChatRuns.has(session.id) && !chatQueue.includes(session.id);
      if (["queued", "running"].includes(session.status) && runIsMissing) {
        session.status = "interrupted";
        session.error = "The saved chat no longer has an active agent process. Your messages are preserved; send another message to continue.";
        session.updatedAt = new Date().toISOString();
        await atomicWrite(target, `${JSON.stringify(session, null, 2)}\n`);
      }
      const previous = byId.get(session.id);
      if (previous && !isCurrent && String(previous.updatedAt || "") >= String(session.updatedAt || "")) return;
      byId.set(session.id, {
        id: session.id,
        title: chatSessionTitle(session),
        status: session.status || "idle",
        createdAt: session.createdAt || null,
        updatedAt: session.updatedAt || session.createdAt || null,
        messageCount: Array.isArray(session.messages) ? session.messages.length : 0,
        isCurrent: isCurrent || session.id === currentChatSessionId,
      });
    } catch {
      // One malformed or concurrently replaced session should not break the list.
    }
  };
  await readSummary(chatSessionPath, true);
  const entries = await fs.readdir(chatArchiveRoot, { withFileTypes: true });
  await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => readSummary(path.join(chatArchiveRoot, entry.name))));
  return [...byId.values()].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

function boundedChatHistory(messages, maxCharacters = 100000) {
  const selected = [];
  let characters = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const size = String(message.content || "").length;
    if (selected.length && characters + size > maxCharacters) break;
    selected.unshift({ role: message.role, content: String(message.content || ""), activePath: message.activePath || null });
    characters += size;
  }
  return selected;
}

function sameChatSelection(left, right) {
  if (!left || !right) return false;
  return left.path === right.path &&
    Number(left.absoluteStart) === Number(right.absoluteStart) &&
    Number(left.absoluteEnd) === Number(right.absoluteEnd) &&
    String(left.selectedText || "") === String(right.selectedText || "");
}

function queueChatTurn(sessionId) {
  assertAgentEnabled();
  if (!chatIdPattern.test(String(sessionId || ""))) throw new Error("Invalid chat session ID.");
  if (activeChatRuns.has(sessionId) || chatQueue.includes(sessionId)) return;
  chatQueue.push(sessionId);
  void drainChatQueue();
}

function drainChatQueue() {
  if (chatQueueDraining) return;
  chatQueueDraining = true;
  try {
    // A stopped run counts until its child has exited, so Stop followed by a
    // new message never has more agent processes alive than chatConcurrency.
    while (chatQueue.length && activeChatRuns.size + stoppedChatRuns.size < maxConcurrentChatTurns) {
      const sessionId = chatQueue.shift();
      const run = { child: null, cancelled: false };
      activeChatRuns.set(sessionId, run);
      void runChatTurn(sessionId).finally(() => {
        if (activeChatRuns.get(sessionId) === run) activeChatRuns.delete(sessionId);
        stoppedChatRuns.delete(run);
        drainChatQueue();
      });
    }
  } finally {
    chatQueueDraining = false;
  }
}

async function runChatTurn(sessionId) {
  const temporaryRoot = await fs.mkdtemp(path.join(tmpdir(), `${TEMP_PREFIX}chat-`));
  const outputPath = path.join(temporaryRoot, "answer.txt");
  const reasoningEffort = config.codex?.chatReasoningEffort || "medium";
  const timeoutMs = Number(config.codex?.chatTimeoutMs) || 300000;
  let provider = defaultProvider;
  let model = providerModel(provider, config, { chat: true });
  // Stop removes this run from activeChatRuns so the next message can start
  // its own; from then on only this object says the run was cancelled.
  const run = activeChatRuns.get(sessionId);
  try {
    if (!run || run.cancelled) return;
    const session = await withProjectLock(async () => {
      const stored = await readChatSession({ id: sessionId, create: false, normalize: false });
      if (!stored || stored.id !== sessionId || stored.status === "stopped" || run.cancelled) return null;
      stored.status = "running";
      delete stored.error;
      await writeChatSession(stored);
      return stored;
    });
    if (!session || run.cancelled) return;
    provider = resolveProvider(session.provider);
    model = providerModel(provider, config, { chat: true });
    assertProviderReady(provider);
    const history = boundedChatHistory(session.messages);
    const latestPath = [...history].reverse().find((message) => message.activePath)?.activePath || config.defaultDocument;
    const structureScope = await activeStructurePrompt(session.activeStructure);
    const readsRepo = providerReadsRepo(provider);
    // No repository access: inline the visible document, the outline, the
    // guidance and terminology files and then as much of the rest of the
    // manuscript as the budget allows.
    let chatContext = null;
    if (!readsRepo) {
      const budget = createContextBudget();
      const terminology = await terminologyForTask(budget);
      const projectContext = await inlinedProjectContext({
        budget, activeDocument: latestPath, includeOutline: true, includeManuscript: true,
      });
      chatContext = { ...(projectContext || {}), ...(terminology ? { terminology } : {}) };
    }
    const prompt = [
      "You are the author's project chat inside a local manuscript-review app. The project is an academic manuscript written in LaTeX; it may belong to any field.",
      readsRepo
        ? "Understand the user's intent, inspect the repository when useful, and give a direct, evidence-grounded answer in the user's language."
        : "Understand the user's intent and give a direct, evidence-grounded answer in the user's language.",
      readsRepo
        ? "This chat is read-only. You may inspect the manuscript and anything else in the repository that helps (notes, data, code, analysis outputs, local guidance), but do not edit, create, delete, accept, or reject files or review proposals."
        : "This chat is read-only, and you cannot open files or run commands. The project material you can see is in the PROJECT CONTEXT JSON near the end of this prompt (files may be truncated; the truncation is marked). If the answer depends on something that is not shown, say so instead of guessing.",
      "If the user wants a change to the manuscript or to another file, reason through it fully and describe the recommended change. Actual manuscript edits are made through reviewable inline comments in the app.",
      "Distinguish observed evidence from interpretation. Do not invent citations, results, numbers, or facts.",
      readsRepo
        ? "Avoid generic advice: inspect relevant local sources before answering whenever the question depends on this project."
        : "Avoid generic advice: ground the answer in the supplied project material whenever the question depends on this project.",
      readsRepo
        ? "For a focused selected-passage question, begin with the selected text and its source section. Inspect only directly relevant files; do not scan large or unrelated files unless the question actually requires them."
        : "For a focused selected-passage question, begin with the selected text and its source section.",
      readsRepo ? "Repository root: . (your working directory)" : "",
      `Manuscript entry point: ${config.defaultDocument}`,
      `Document visible when the latest message was sent: ${latestPath}`,
      session.activeSelection
        ? `Active selected-passage anchor: ${JSON.stringify(session.activeSelection)}`
        : "No selected-passage anchor is active in this conversation.",
      structureScope
        ? `Active paper-structure scope follows. Treat its claims, evidence roles, terminology, citations, labels, equations, and numerical results as constraints rather than opportunities to invent or silently redefine them:\n${JSON.stringify(structureScope)}`
        : "No paper-structure scope is active in this conversation.",
      structureScope
        ? [
            "For this structure-scoped reply, first explain the structural diagnosis conversationally in the user's language.",
            "Then end the reply with exactly one fenced block labelled structure-proposal containing valid JSON and no commentary inside the fence.",
            "Schema: {\"summary\":\"...\",\"sections\":[{\"sectionId\":\"an id from selectedSections\",\"title\":\"...\",\"reason\":\"...\",\"nodes\":[{\"id\":\"stable proposal id\",\"title\":\"paragraph or subsection role\",\"kind\":\"section|subsection|paragraph\",\"change\":\"keep|move|split|merge|new|remove|rewrite\",\"reason\":\"...\",\"sourceNodeIds\":[\"current node ids when applicable\"],\"children\":[]}]}]}.",
            "The JSON is a reviewable proposed outline, not manuscript prose. Preserve decisions the author has left open as open and make any inferred rhetorical link explicit in the conversational diagnosis.",
          ].join("\n")
        : "Do not emit a structure-proposal block unless a paper-structure scope is active.",
      readsRepo ? `Useful entry points: ${codexEntryPoints(latestPath).join(", ") || latestPath}.` : "",
      chatContext ? `PROJECT CONTEXT JSON:\n${JSON.stringify(chatContext)}` : "",
      "Conversation JSON follows. The final item is the latest user message. Reply only with the conversational answer, not JSON and not a tool trace.",
      JSON.stringify(history),
    ].filter(Boolean).join("\n");
    const invocation = await buildAgentInvocation({
      provider,
      config,
      prompt,
      outputPath,
      repoRoot,
      model,
      reasoningEffort,
      timeoutMs,
    });
    if (run.cancelled) return;
    const result = await spawnCaptured(invocation.command, invocation.args, {
      cwd: repoRoot,
      env: childEnvironment({ provider, config }),
      input: invocation.input,
      timeoutMs,
      label: `${providerLabel(provider)} chat`,
      onChild: (child) => {
        if (run.cancelled) {
          terminateChild(child);
          return;
        }
        run.child = child;
      },
    });
    await captureAgentOutput({ invocation, result, outputPath });
    run.child = null;
    if (run.cancelled) return;
    if (result.code !== 0) throw new Error(agentFailureMessage(result, `${providerLabel(provider)} chat could not answer.`, { timeoutSetting: "agent.chatTimeoutMs" }));
    const rawContent = (await fs.readFile(outputPath, "utf8")).trim();
    if (!rawContent) throw new Error(`${providerLabel(provider)} chat returned an empty answer.`);
    await withProjectLock(async () => {
      const current = await readChatSession({ id: sessionId, create: false, normalize: false });
      if (!current || current.id !== sessionId || current.status === "stopped" || run.cancelled) return;
      const structured = extractStructureProposal(rawContent, current.activeStructure);
      current.messages.push({
        id: `msg_${Date.now()}_${randomBytes(3).toString("hex")}`,
        role: "assistant",
        content: structured.content,
        createdAt: new Date().toISOString(),
        provider,
        model,
        reasoningEffort,
        ...(current.activeSelection?.messageId ? { selectionMessageId: current.activeSelection.messageId } : {}),
        ...(current.activeStructure?.messageId ? { structureMessageId: current.activeStructure.messageId } : {}),
        ...(structured.proposal ? { structureProposal: structured.proposal } : {}),
      });
      current.status = "idle";
      delete current.error;
      await writeChatSession(current);
    });
  } catch (error) {
    if (run) run.child = null;
    // A stopped run's error (the killed child's output) is not news, and the
    // session may already carry a newer message.
    if (run?.cancelled) return;
    await withProjectLock(async () => {
      const current = await readChatSession({ id: sessionId, create: false, normalize: false });
      if (current?.id === sessionId && current.status !== "stopped" && !run?.cancelled) {
        current.status = "failed";
        current.error = publicErrorMessage(error instanceof Error ? error.message : String(error)).slice(-1600);
        await writeChatSession(current);
      }
    }).catch(() => {});
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
}

export async function sendChatMessage(body) {
  const content = String(body.message || "").trim();
  if (!content) throw new Error("Write a message first.");
  let session = await readChatSession({ id: body.sessionId || null, create: !body.sessionId });
  if (!session) throw new Error("This chat session no longer exists.");
  if (["queued", "running"].includes(session.status) && body.newSessionIfBusy === true) {
    session = await newChatSession();
  } else if (["queued", "running"].includes(session.status)) {
    throw new Error(`${providerLabel(resolveProvider(body.provider))} is still answering in this chat. Open another chat to continue separately.`);
  }
  let activePath = null;
  if (body.activePath) {
    resolveDocument(body.activePath);
    activePath = body.activePath;
  }
  const message = {
    id: `msg_${Date.now()}_${randomBytes(3).toString("hex")}`,
    role: "user",
    content,
    activePath,
    createdAt: new Date().toISOString(),
  };
  const selectionContext = await normalizeChatSelectionContext(body.selectionContext, message);
  if (selectionContext && body.newSessionForNewSelection === true &&
      session.messages.length && !sameChatSelection(session.activeSelection, selectionContext)) {
    session = await newChatSession();
  }
  if (selectionContext) {
    message.selectionContext = selectionContext;
    session.activeSelection = selectionContext;
    delete session.activeStructure;
  }
  const structureContext = await normalizeChatStructureContext(body.structureContext, message);
  if (structureContext) {
    message.structureContext = structureContext;
    session.activeStructure = structureContext;
    delete session.activeSelection;
  }
  session.provider = resolveProvider(body.provider);
  session.messages.push(message);
  session.status = "queued";
  delete session.error;
  await writeChatSession(session);
  if (body.autoProcess !== false) queueChatTurn(session.id);
  return session;
}

export async function stopChatTurn(body = {}) {
  const session = await readChatSession({ id: body.sessionId || null, create: !body.sessionId });
  if (!session) throw new Error("This chat session no longer exists.");
  const queuedIndex = chatQueue.indexOf(session.id);
  if (queuedIndex >= 0) {
    chatQueue.splice(queuedIndex, 1);
    session.status = "stopped";
    session.error = "Queued reply cancelled. Your conversation is preserved.";
    return writeChatSession(session);
  }
  const activeRun = activeChatRuns.get(session.id);
  if (!activeRun) {
    if (["queued", "running"].includes(session.status)) {
      session.status = "interrupted";
      session.error = "The chat run is no longer active. Send another message to continue.";
      return writeChatSession(session);
    }
    return session;
  }
  session.status = "stopped";
  session.error = "Generation stopped. Your conversation is preserved.";
  activeRun.cancelled = true;
  // Free the session at once: a message sent right after Stop starts a new run
  // instead of being skipped while the old child is still exiting.
  activeChatRuns.delete(session.id);
  stoppedChatRuns.add(activeRun);
  await writeChatSession(session);
  terminateChild(activeRun.child);
  return session;
}

function chatDiscussionForAssistant(session, assistantMessageId) {
  const assistantIndex = session.messages.findIndex((message) => message.id === assistantMessageId);
  const assistant = session.messages[assistantIndex];
  if (!assistant || assistant.role !== "assistant") throw new Error("Choose an assistant reply to turn into a proposal.");
  const selectionMessageId = assistant.selectionMessageId;
  const selectionIndex = session.messages.findIndex((message) => message.id === selectionMessageId);
  const selectionMessage = session.messages[selectionIndex];
  if (!selectionMessage?.selectionContext || selectionIndex < 0 || selectionIndex >= assistantIndex) {
    throw new Error("This reply is not linked to a selected passage. Select text and use Ask in Chat first.");
  }
  const conversation = session.messages.slice(selectionIndex, assistantIndex + 1).map((message) => ({
    role: message.role,
    content: String(message.content || ""),
    createdAt: message.createdAt || null,
  }));
  conversation.push({
    role: "user",
    content: "Create a reviewable proposal for the selected passage now. Apply the writing recommendation reached by this point in the discussion, return the exact replacement for the selection, and do not change surrounding text.",
    createdAt: new Date().toISOString(),
  });
  return { assistant, assistantIndex, selectionMessage, selectionMessageId, conversation };
}

async function activeProposalForSelection(session, selectionMessageId) {
  const linkedIds = session.messages
    .filter((message) => message.selectionMessageId === selectionMessageId && message.proposalRequestId)
    .map((message) => message.proposalRequestId)
    .reverse();
  for (const id of [...new Set(linkedIds)]) {
    try {
      const stored = await readRewriteRequest(id);
      if (["pending", "proposed", "discussed"].includes(stored.value.status)) return stored;
    } catch {
      // A deleted or manually removed proposal should not block a new one.
    }
  }
  return null;
}

export async function createProposalFromChat(body) {
  const session = await readChatSession({ id: body.sessionId || null, create: !body.sessionId });
  if (!session) throw new Error("This chat session no longer exists.");
  if (["queued", "running"].includes(session.status)) throw new Error("Wait for this Chat reply before creating a proposal.");
  const discussion = chatDiscussionForAssistant(session, String(body.assistantMessageId || ""));
  // The stored selection names the version of the file it was made on, so
  // findSelectionAnchor maps it to the current text and refuses it only when
  // the discussed text itself was edited; edits around it do not matter.
  const anchor = await normalizeChatSelectionContext(
    discussion.selectionMessage.selectionContext,
    discussion.selectionMessage,
    { requireEtag: false, editedMessage: "The discussed text was edited during the chat, so select the passage again before creating a proposal." },
  );
  const payload = await documentPayload(anchor.path);
  const block = payload.blocks[anchor.blockIndex];
  const endBlock = payload.blocks[anchor.endBlockIndex];
  if (!block || !endBlock || payload.source.slice(anchor.absoluteStart, anchor.absoluteEnd) !== anchor.selectedText) {
    throw new Error("The discussed text was edited during the chat, so select the passage again before creating a proposal.");
  }
  const comment = "Apply the writing decision reached in Project Chat to this selected passage. Use the discussion through the chosen assistant reply as the authority, preserve the surrounding text, and avoid unsupported claims.";
  const origin = {
    type: "project-chat",
    chatSessionId: session.id,
    selectionMessageId: discussion.selectionMessageId,
    assistantMessageId: discussion.assistant.id,
  };
  const chatDecision = {
    assistantMessageId: discussion.assistant.id,
    content: String(discussion.assistant.content || ""),
    chosenAt: new Date().toISOString(),
  };
  let stored = await activeProposalForSelection(session, discussion.selectionMessageId);
  let request;
  let created = false;
  if (stored && discussion.assistant.proposalRequestId === stored.value.id && stored.value.origin?.assistantMessageId === discussion.assistant.id) {
    request = stored.value;
  } else if (stored) {
    const runStatus = codexRuns.get(stored.value.id)?.status;
    if (["queued", "running", "validating"].includes(runStatus)) {
      throw new Error("The existing proposal for this passage is still being generated.");
    }
    request = stored.value;
    if (request.proposal) {
      request.proposalHistory = Array.isArray(request.proposalHistory) ? request.proposalHistory : [];
      request.proposalHistory.push({ ...request.proposal, supersededAt: new Date().toISOString() });
    }
    if (request.discussion) {
      request.discussionHistory = Array.isArray(request.discussionHistory) ? request.discussionHistory : [];
      request.discussionHistory.push({ ...request.discussion, continuedAt: new Date().toISOString() });
    }
    Object.assign(request, {
      status: "pending",
      path: anchor.path,
      documentEtag: payload.etag,
      blockId: block.id,
      blockIndex: block.index,
      endBlockId: endBlock.id,
      endBlockIndex: endBlock.index,
      rewriteScope: "selection",
      contextMode: "project",
      requestedResponseMode: "rewrite",
      responseMode: "rewrite",
      start: anchor.start,
      end: anchor.end,
      absoluteStart: anchor.absoluteStart,
      absoluteEnd: anchor.absoluteEnd,
      selectedText: anchor.selectedText,
      prefix: anchor.prefix,
      suffix: anchor.suffix,
      blockText: payload.source.slice(block.start, endBlock.end),
      comment,
      conversation: discussion.conversation,
      origin,
      chatDecision,
    });
    delete request.proposal;
    delete request.discussion;
    delete request.rejectedAt;
    delete request.anchorChanged;
    request = await persistRewriteRequest(request, { autoProcess: body.autoProcess !== false });
  } else {
    request = buildRewriteRequest({
      payload,
      span: {
        startBlock: block,
        endBlock,
        start: anchor.start,
        end: anchor.end,
        absoluteStart: anchor.absoluteStart,
        absoluteEnd: anchor.absoluteEnd,
      },
      comment,
      rewriteScope: "selection",
      contextMode: "project",
      conversation: discussion.conversation,
      origin,
    });
    request.chatDecision = chatDecision;
    request = await persistRewriteRequest(request, { autoProcess: body.autoProcess !== false });
    created = true;
  }
  for (const message of session.messages) {
    if (message.selectionMessageId === discussion.selectionMessageId) delete message.proposalRequestId;
  }
  discussion.assistant.proposalRequestId = request.id;
  await writeChatSession(session);
  return { session, request, created };
}
