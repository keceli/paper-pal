// Paper Pal's HTTP server: the route table, the source and request watchers,
// start-up and shutdown. Everything else lives in lib/server/ (stateful) and
// lib/latex/, lib/text-diff.mjs, lib/util.mjs (pure). Importing
// lib/server/context.mjs loads the configuration first.

import { spawn } from "node:child_process";
import { existsSync, promises as fs, watch } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import {
  childEnvironment,
  describeProvider,
  providerLabel,
  providerModel,
} from "./agent-providers.mjs";
import { checkSource, decodeSource } from "./lib/documents/index.mjs";
import { acceptReviewFinding, activeCodexChild, activeReviewChild, runSectionReview } from "./lib/server/agent.mjs";
import { rebaseOpenAnchors } from "./lib/server/anchors.mjs";
import {
  activeChatRuns,
  createProposalFromChat,
  listChatSessions,
  maxConcurrentChatTurns,
  newChatSession,
  readChatSession,
  selectChatSession,
  sendChatMessage,
  stopChatTurn,
  stoppedChatRuns,
} from "./lib/server/chat.mjs";
import { compilePdf, compileState, gitStatus } from "./lib/server/compile.mjs";
import {
  HttpError,
  appRoot,
  config,
  configPath,
  defaultProvider,
  host,
  hostIsLoopback,
  latexAvailable,
  port,
  providerModelChoices,
  providerSummaries,
  realPathInside,
  realRepoRoot,
  relativeRepo,
  repoRoot,
  requestsRoot,
  sourceRoot,
} from "./lib/server/context.mjs";
import { compiledOutline, documentPayload, listDocuments, paperStructure, walkSourceFiles } from "./lib/server/document.mjs";
import {
  assertAllowedHost,
  assertLocalOrigin,
  emit,
  errorResponse,
  json,
  readJson,
  serveAsset,
  serveAssetPreview,
  serveKatex,
  serveStatic,
  sseClients,
} from "./lib/server/http.mjs";
import { terminateChild } from "./lib/server/processes.mjs";
import {
  acceptRewriteProposal,
  applyLinkedChangeSet,
  confirmAllLinkedChanges,
  createRewriteRequest,
  createStructureSectionRequests,
  deleteRewriteRequest,
  editProposalUnit,
  followupRewriteRequest,
  generateProposalFromDiscussion,
  listRequests,
  processRewriteRequest,
  regenerateRewriteRequest,
  rejectRewriteProposal,
  restorePendingUnitRevision,
  reviewLinkedChange,
  reviewProposalUnit,
  undoLastAction,
} from "./lib/server/requests.mjs";
import { confirmSelection, resolveTrackedChange, saveBlock, unconfirmSelection } from "./lib/server/review.mjs";
import {
  fileSignature,
  recentWrites,
  sourceSignatures,
  undoStatus,
  withProjectLock,
} from "./lib/server/storage.mjs";
import {
  confirmStructurePlan,
  markStructurePlanApplied,
  readStructurePlan,
  revertStructurePlan,
} from "./lib/server/structure.mjs";
import { compareVersions, listVersions, restoreVersion, saveNamedVersion } from "./lib/server/versions.mjs";
import { searchZotero, zoteroStatus } from "./lib/server/zotero.mjs";
import { addBriefFile, briefStatus, removeBriefFile } from "./lib/server/brief.mjs";
import { APP_ID, APP_NAME, ENV, appVersion, truthyEnv } from "./names.mjs";
import { recordRecentDocument } from "./config.mjs";

// Exit code that asks scripts/start.mjs for the start screen.
const SWITCH_EXIT_CODE = 75;

const server = createServer(async (request, response) => {
  try {
    assertAllowedHost(request);
    let url;
    try {
      // The Host header was validated above; the base only anchors the parse.
      url = new URL(request.url || "/", `http://127.0.0.1:${port}`);
    } catch {
      throw new HttpError(400, "Malformed request URL.");
    }
    const readOnly = request.method === "GET" || request.method === "HEAD";
    // HEAD (curl -I, uptime probes) is answered by the GET route. Node decided
    // when it created `response` that a HEAD reply carries no body, so the
    // route's body is dropped. The event stream is left out: it would stay open.
    if (request.method === "HEAD" && url.pathname !== "/api/events") request.method = "GET";
    if (!readOnly) {
      assertLocalOrigin(request);
      const hasBody = Number(request.headers["content-length"]) > 0 || request.headers["transfer-encoding"];
      // Adding a file to the brief sends the file's bytes. Like a JSON type,
      // application/octet-stream cannot be sent cross-site without a CORS
      // preflight, which this server never answers.
      const fileUpload = request.method === "PUT" && url.pathname === "/api/brief/file"
        && /^application\/octet-stream\b/i.test(String(request.headers["content-type"] || ""));
      if (hasBody && !fileUpload && !/^application\/json\b/i.test(String(request.headers["content-type"] || ""))) {
        throw new HttpError(415, "Request bodies must be sent as application/json.");
      }
    }

    if (request.method === "GET" && url.pathname === "/api/bootstrap") {
      json(response, 200, {
        title: config.title,
        projectLabel: config.projectLabel,
        // Names only: absolute paths carry the OS user name and are not needed
        // by the page.
        configPath: path.basename(configPath),
        repoRoot: path.basename(repoRoot),
        defaultDocument: config.defaultDocument,
        initialDocument: config.ui?.initialDocument || config.defaultDocument,
        // Started by `npm start`, which can show the start screen to open
        // another document (POST /api/project/switch).
        canSwitch: truthyEnv(process.env[ENV.supervised]),
        documents: await listDocuments(),
        pdfExists: existsSync(path.resolve(repoRoot, config.pdf)),
        latex: { enabled: config.latex?.enabled !== false, available: latexAvailable() },
        compile: compileState,
        undo: await undoStatus(),
        git: await gitStatus(),
        chat: {
          enabled: config.agent?.enabled !== false,
          model: providerModel(defaultProvider, config, { chat: true }) || `${providerLabel(defaultProvider)} default`,
          reasoningEffort: config.codex?.chatReasoningEffort || "medium",
          concurrency: maxConcurrentChatTurns,
        },
        agent: {
          enabled: config.agent?.enabled !== false,
          provider: defaultProvider,
          allowOverride: config.agent?.allowOverride !== false,
          // id/label/model/models are the original contract; kind, available,
          // reason and capabilities were added with the API providers.
          providers: providerSummaries().map((entry) => ({
            id: entry.id,
            label: entry.label,
            model: providerModel(entry.id, config, { chat: true }) || `${entry.label} default`,
            models: providerModelChoices(entry.id),
            kind: entry.kind,
            available: entry.available,
            reason: entry.reason,
            capabilities: entry.capabilities,
          })),
        },
        structurePlan: await readStructurePlan({ publicOnly: true }),
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/health") {
      // For scripts, agents and the page: is the app up and what can it do?
      // No absolute paths and nothing secret.
      json(response, 200, {
        ok: true,
        name: APP_ID,
        version: appVersion(),
        project: { title: config.title, defaultDocument: config.defaultDocument },
        latex: { enabled: config.latex?.enabled !== false, available: latexAvailable() },
        providers: providerSummaries().map(({ id, label, kind, available, reason }) => ({ id, label, kind, available, reason })),
        defaultProvider,
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/document") {
      json(response, 200, await documentPayload(url.searchParams.get("path")));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/outline") {
      json(response, 200, await compiledOutline());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/document/review") {
      json(response, 200, await runSectionReview(await readJson(request)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/document/review/accept") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => acceptReviewFinding(body)));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/structure") {
      json(response, 200, await paperStructure());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/structure/plan") {
      json(response, 200, await readStructurePlan({ publicOnly: true }));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/structure/confirm") {
      const body = await readJson(request);
      json(response, 201, await withProjectLock(() => confirmStructurePlan(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/structure/section-rewrite") {
      const body = await readJson(request);
      json(response, 202, await withProjectLock(() => createStructureSectionRequests(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/structure/mark-applied") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => markStructurePlanApplied(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/structure/revert") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => revertStructurePlan(body)));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/undo") {
      json(response, 200, await undoStatus());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/undo") {
      json(response, 200, await withProjectLock(() => undoLastAction()));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/zotero/status") {
      json(response, 200, await zoteroStatus({ fresh: url.searchParams.get("fresh") === "1" }));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/zotero/search") {
      json(response, 200, await searchZotero(url.searchParams.get("q"), url.searchParams.get("limit")));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/project/switch") {
      if (!truthyEnv(process.env[ENV.supervised])) throw new HttpError(409, "Start Paper Pal with \"npm start\" to open another document from the page.");
      json(response, 200, { switching: true });
      // Answer first, then stop; npm start shows the start screen.
      response.on("finish", () => shutdown(SWITCH_EXIT_CODE));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/brief") {
      json(response, 200, await briefStatus());
      return;
    }
    if (request.method === "PUT" && url.pathname === "/api/brief/file") {
      json(response, 201, await addBriefFile(url.searchParams.get("role"), url.searchParams.get("name"), request));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/brief/remove") {
      const body = await readJson(request);
      json(response, 200, await removeBriefFile(body.path));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/versions") {
      json(response, 200, await listVersions(url.searchParams.get("path")));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/versions/compare") {
      json(response, 200, await compareVersions(url.searchParams.get("path"), url.searchParams.get("from"), url.searchParams.get("to")));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/versions") {
      const body = await readJson(request);
      json(response, 201, await withProjectLock(() => saveNamedVersion(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/versions/restore") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => restoreVersion(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/save") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => saveBlock(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/tracked-change/resolve") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => resolveTrackedChange(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/confirm") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => confirmSelection(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/unconfirm") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => unconfirmSelection(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/rewrite") {
      const body = await readJson(request);
      json(response, 201, await withProjectLock(() => createRewriteRequest(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/accept") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => acceptRewriteProposal(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/review-unit") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => reviewProposalUnit(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/review-linked-change") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => reviewLinkedChange(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/confirm-all-linked") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => confirmAllLinkedChanges(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/apply-linked") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => applyLinkedChangeSet(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/edit-unit") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => editProposalUnit(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/reject") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => rejectRewriteProposal(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/process") {
      const body = await readJson(request);
      json(response, 202, await withProjectLock(() => processRewriteRequest(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/restore-unit-revision") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => restorePendingUnitRevision(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/followup") {
      const body = await readJson(request);
      json(response, 202, await withProjectLock(() => followupRewriteRequest(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/regenerate") {
      const body = await readJson(request);
      json(response, 202, await withProjectLock(() => regenerateRewriteRequest(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/generate-proposal") {
      const body = await readJson(request);
      json(response, 202, await withProjectLock(() => generateProposalFromDiscussion(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/request/delete") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => deleteRewriteRequest(body)));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/requests") {
      json(response, 200, await listRequests());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/chat") {
      // Reading a chat may normalise and rewrite it, so it takes the lock too.
      json(response, 200, await withProjectLock(() => readChatSession({ id: url.searchParams.get("id") || null })));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/chats") {
      json(response, 200, await withProjectLock(() => listChatSessions()));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat/message") {
      const body = await readJson(request);
      json(response, 202, await withProjectLock(() => sendChatMessage(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat/new") {
      json(response, 201, await withProjectLock(() => newChatSession()));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat/select") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => selectChatSession(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat/stop") {
      const body = await readJson(request);
      json(response, 200, await withProjectLock(() => stopChatTurn(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat/create-proposal") {
      const body = await readJson(request);
      json(response, 202, await withProjectLock(() => createProposalFromChat(body)));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/compile") {
      await compilePdf();
      json(response, 202, compileState);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/compile") {
      json(response, 200, compileState);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/git") {
      json(response, 200, await gitStatus());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/pdf") {
      const pdfPath = path.resolve(repoRoot, config.pdf);
      if (!realPathInside(realRepoRoot, pdfPath)) throw new HttpError(403, "The configured PDF is outside the project.");
      const pdf = await fs.readFile(pdfPath);
      response.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": pdf.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(pdf);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/asset") {
      await serveAsset(url.searchParams.get("path"), response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/asset-preview") {
      await serveAssetPreview(url.searchParams.get("path"), response);
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/vendor/katex/")) {
      await serveKatex(url.pathname, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Content-Type-Options": "nosniff",
      });
      response.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      sseClients.add(response);
      request.on("close", () => sseClients.delete(response));
      return;
    }
    if (url.pathname.startsWith("/api/")) throw new HttpError(404, "Unknown API endpoint.");
    if (!readOnly) throw new HttpError(405, "Method not allowed.");
    await serveStatic(url.pathname, response);
  } catch (error) {
    // Once headers are out there is nothing valid left to send; answering again
    // would throw from inside this handler.
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const { status, message } = errorResponse(error);
    try {
      json(response, status, { error: message });
    } catch {
      response.destroy();
    }
  }
});

// External-change detection. fs.watch gives prompt notice where it works, but
// recursive watching is not available everywhere and, on Linux, stops reporting
// a file once it has been replaced by rename (which is how this app and most
// editors save). A slow poll of modification times covers both gaps; the
// signature map keeps the two from reporting the same edit twice.
const watchedSourcePattern = /[.](?:tex|bib|md|docx)$/i;

async function noteSourceChange(absolutePath) {
  const relativePath = relativeRepo(absolutePath);
  const signature = await fileSignature(absolutePath);
  if (signature === null) {
    sourceSignatures.delete(relativePath);
    return;
  }
  if (sourceSignatures.get(relativePath) === signature) return;
  sourceSignatures.set(relativePath, signature);
  if (Date.now() - (recentWrites.get(relativePath) || 0) < 2000) return;
  // Store the open comments' mapped offsets, so they survive a restart that
  // forgets the old text.
  void withProjectLock(async () => {
    const bytes = await fs.readFile(absolutePath);
    if (checkSource(relativePath, bytes).valid) await rebaseOpenAnchors(relativePath, null, decodeSource(relativePath, bytes));
  }).catch(() => {});
  emit("document", { path: relativePath, reason: "external-change" });
}

async function pollSourceChanges({ silent = false } = {}) {
  for (const absolutePath of await walkSourceFiles((name) => watchedSourcePattern.test(name))) {
    if (silent) sourceSignatures.set(relativeRepo(absolutePath), await fileSignature(absolutePath));
    else await noteSourceChange(absolutePath);
  }
}

await pollSourceChanges({ silent: true });
let sourcePollRunning = false;
setInterval(() => {
  if (sourcePollRunning) return;
  sourcePollRunning = true;
  pollSourceChanges().catch(() => {}).finally(() => { sourcePollRunning = false; });
}, 1500).unref();

try {
  const watcher = watch(sourceRoot, { recursive: true }, (_event, filename) => {
    if (!filename || !watchedSourcePattern.test(String(filename))) return;
    // Same repository-relative path as the document list, also when
    // sourceRoot is "." (the default).
    void noteSourceChange(path.join(sourceRoot, String(filename))).catch(() => {});
  });
  watcher.on("error", () => {});
} catch {
  // File watching is an enhancement; the poll above and manual reload remain.
}

try {
  const requestWatcher = watch(requestsRoot, (_event, filename) => {
    if (!filename || !String(filename).endsWith(".json")) return;
    emit("request", { id: String(filename).replace(/[.]json$/, ""), reason: "request-file-changed" });
  });
  requestWatcher.on("error", () => {});
} catch {
  // The UI also refreshes requests after local actions.
}

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.error(`Port ${port} is already in use. Stop the existing Paper Pal instance or start with --port <number>.`);
    process.exit(1);
  }
  console.error(`The server could not start: ${error?.message || error}`);
  process.exit(1);
});

// Last-resort guards, installed only once start-up (configuration, state
// directory) has succeeded: from here on a bug in one request must not take the
// local server, and any agent run in flight, down with it.
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason instanceof Error ? reason.stack || reason.message : reason);
});
process.on("uncaughtException", (error) => {
  console.error("[uncaughtException]", error instanceof Error ? error.stack || error.message : error);
});

server.listen(port, host, () => {
  const shownHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const address = `http://${shownHost}:${server.address()?.port ?? port}`;
  const providerState = describeProvider(defaultProvider, config);
  console.log([
    `${APP_NAME} ${appVersion()} is running at ${address}`,
    `  Project:  ${config.title} (${config.defaultDocument})`,
    `  Folder:   ${repoRoot}`,
    `  Agent:    ${providerState.label} - ${providerState.available ? "ready" : `not ready. ${providerState.reason}`}`,
    ...(providerState.warning ? [`  WARNING:  ${providerState.warning}`] : []),
    `  PDF:      ${config.latex?.enabled === false ? "compilation disabled" : latexAvailable() ? `${config.latex.command} found` : `${config.latex.command} not found on PATH`}`,
    "  Press Ctrl+C to stop.",
  ].join("\n"));
  // For the start screen's list of recent documents (npm start only, so tests
  // and scripts leave no trace); best effort.
  if (truthyEnv(process.env[ENV.supervised])) void recordRecentDocument(appRoot, path.resolve(repoRoot, config.ui?.initialDocument || config.defaultDocument)).catch(() => {});
  if (process.argv.includes("--open")) openBrowser(address.replace(/\/\/(0[.]0[.]0[.]0|\[?::\]?)(?=:)/, "//127.0.0.1"));
  if (!hostIsLoopback) {
    console.warn([
      "",
      "  ********************************************************************",
      `  WARNING: listening on ${host}, which is NOT a loopback address.`,
      "  This server has no authentication. Anyone who can reach this address",
      "  can read and edit the manuscript and start agent runs with your",
      `  credentials. Unset ${ENV.host} unless you really mean this.`,
      "  ********************************************************************",
      "",
    ].join("\n"));
  }
});

// Best effort: a missing opener is not an error, the URL is printed anyway.
function openBrowser(address) {
  const [command, args] = process.platform === "darwin"
    ? ["open", [address]]
    : process.platform === "win32"
      ? ["cmd.exe", ["/d", "/s", "/c", "start", "", address]]
      : ["xdg-open", [address]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true, env: childEnvironment() });
    child.on("error", () => console.log(`  (Could not open a browser automatically; open ${address} yourself.)`));
    child.unref();
  } catch {
    console.log(`  (Could not open a browser automatically; open ${address} yourself.)`);
  }
}

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (typeof exitCode !== "number") exitCode = 0;
  if (shuttingDown) process.exit(exitCode);
  shuttingDown = true;
  const children = [activeCodexChild, activeReviewChild, ...[...activeChatRuns.values(), ...stoppedChatRuns].map((run) => run.child)]
    .filter((child) => child && child.exitCode === null && !child.signalCode);
  for (const child of children) terminateChild(child, 1500);
  for (const client of sseClients) client.end();
  server.close();
  server.closeAllConnections?.();
  // Give children a moment to exit (terminateChild escalates to SIGKILL), then
  // leave whether or not every connection has drained.
  const waitForChildren = Promise.all(children.map((child) => new Promise((resolve) => child.once("exit", resolve))));
  Promise.race([waitForChildren, new Promise((resolve) => setTimeout(resolve, 2500))]).then(() => process.exit(exitCode));
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
