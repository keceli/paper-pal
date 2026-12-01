// Start-up context shared by every server module: the configuration, the
// project and state paths, the agent provider helpers and path safety.
// Importing this module loads the configuration and creates the state
// folders, exactly once, before anything else runs.

import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PROVIDERS, describeProvider, normalizeProvider, providerModel, providerModelChoices as configuredModelChoices, rememberConfig, resolveExecutable } from "../../agent-providers.mjs";
import { isInside, loadReviewConfig } from "../../config.mjs";
import { loadEnvFile } from "../../env.mjs";
import { APP_NAME, hostFromEnvironment, resolveStateDir } from "../../names.mjs";
import { supportedExtensions } from "../documents/index.mjs";

// This file is lib/server/context.mjs; the app root is two folders up.
export const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// API keys and app-local switches come from <appRoot>/.env (never from the
// project directory). Variables already set in the shell win.
loadEnvFile(appRoot);

// A missing or invalid configuration is the most common first-run mistake: say
// what to do in plain words, without a stack trace around it.
export const { repoRoot, configPath, config, port } = await loadReviewConfig({ appRoot }).catch((error) => {
  console.error(`${APP_NAME} could not start.\n${error instanceof Error ? error.message : error}`);
  process.exit(1);
});

rememberConfig(config);

// Only the app-specific variable is honoured. Many shells and CI images export
// a generic HOST=<machine name>, which would silently expose this
// unauthenticated server on the network.
// PAPER_PAL_HOST, or DRAFT_REVIEW_HOST from before the rename.
export const host = hostFromEnvironment(process.env);

const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const hostIsLoopback = loopbackHosts.has(host);

export const publicRoot = path.join(appRoot, "public");

export const sourceRoot = path.resolve(repoRoot, config.sourceRoot);

// .paper-pal/, unless the project still has only a pre-rename .draft-review/.
export const reviewRoot = resolveStateDir(repoRoot);

export const statePath = path.join(reviewRoot, "state.json");

export const undoPath = path.join(reviewRoot, "undo.json");

export const requestsRoot = path.join(reviewRoot, "requests");

export const codexRunsRoot = path.join(reviewRoot, "runs");

const chatRoot = path.join(reviewRoot, "chat");

export const chatArchiveRoot = path.join(chatRoot, "sessions");

export const chatSessionPath = path.join(chatRoot, "current.json");

export const structurePlanPath = path.join(reviewRoot, "structure-plan.json");

// The extensions some source format handles (lib/documents/).
const allowedExtensions = supportedExtensions();

export const requestIdPattern = /^rw_[A-Za-z0-9_]{1,120}$/;

export const chatIdPattern = /^chat_[A-Za-z0-9_-]+$/;

await Promise.all([
  fs.mkdir(requestsRoot, { recursive: true }),
  fs.mkdir(codexRunsRoot, { recursive: true }),
  fs.mkdir(chatArchiveRoot, { recursive: true }),
]);

// The state directory holds chats, traces and review history. Make sure it can
// never be committed by accident, even when setup was skipped.
try {
  await fs.writeFile(path.join(reviewRoot, ".gitignore"), "*\n", { encoding: "utf8", flag: "wx" });
} catch (error) {
  if (error?.code !== "EEXIST") console.warn(`Could not write ${path.join(path.basename(reviewRoot), ".gitignore")}: ${error.message}`);
}

export const realRepoRoot = realpathSync(repoRoot);

const realSourceRoot = realpathSync(sourceRoot);

export const defaultProvider = normalizeProvider(config.agent?.provider, "codex");

// A request or chat session may name the agent it wants. Honour it only when
// the project allows overrides, so a shared configuration can pin one provider.
export function resolveProvider(requested) {
  if (!requested || config.agent?.allowOverride === false) return defaultProvider;
  return normalizeProvider(requested, defaultProvider);
}

// Models a provider may be switched to from the UI. The configured default is
// always allowed; anything else must be listed, so a request body cannot name
// an arbitrary model.
export function providerModelChoices(provider) {
  return configuredModelChoices(provider, config);
}

// One sentence explaining why a provider cannot run, as an error the UI shows.
export function assertProviderReady(provider) {
  const state = describeProvider(provider, config);
  if (!state.available) throw new HttpError(409, `${state.label} is not ready. ${state.reason}`);
}

export function providerSummaries() {
  return AGENT_PROVIDERS.map((id) => describeProvider(id, config));
}

export function latexAvailable() {
  return config.latex?.enabled !== false && Boolean(resolveExecutable(config.latex.command));
}

export function resolveModel(provider, requested) {
  const fallback = providerModel(provider, config);
  if (!requested || config.agent?.allowOverride === false) return fallback;
  const candidate = String(requested);
  return providerModelChoices(provider).includes(candidate) ? candidate : fallback;
}

export function relativeRepo(absolutePath) {
  return path.relative(repoRoot, absolutePath).split(path.sep).join("/");
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Lexical containment plus a realpath re-check, so a symlink inside the source
// root cannot be used to read or write a file outside it. A path that does not
// exist yet is checked through its nearest existing ancestor.
export function realPathInside(realParent, absolutePath) {
  let probe = absolutePath;
  for (;;) {
    try {
      const real = realpathSync(probe);
      return isInside(realParent, path.join(real, path.relative(probe, absolutePath)));
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return false;
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
}

export function insideSourceRoot(absolutePath) {
  return isInside(sourceRoot, absolutePath) && realPathInside(realSourceRoot, absolutePath);
}

export function resolveDocument(relativePath) {
  if (!relativePath || typeof relativePath !== "string") {
    throw new HttpError(400, "A document path is required.");
  }
  const absolutePath = path.resolve(repoRoot, relativePath);
  if (!insideSourceRoot(absolutePath)) {
    throw new HttpError(403, "Document is outside the configured source root.");
  }
  if (!allowedExtensions.has(path.extname(absolutePath).toLowerCase())) {
    throw new HttpError(400, "Unsupported document type.");
  }
  return absolutePath;
}
