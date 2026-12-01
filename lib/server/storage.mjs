// Writing source files and review state safely: atomic writes, file
// signatures, encodings, source versions, the project lock, state.json and
// the undo stack.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { renameIntoPlace } from "../../config.mjs";
import { APP_ID } from "../../names.mjs";
import { sha } from "../util.mjs";
import { HttpError, resolveDocument, statePath, undoPath } from "./context.mjs";
import { emit } from "./http.mjs";

export const recentWrites = new Map();

// Write-temp-then-rename. The temp name is random, so two writers can never
// share it. When the target is a symlink the link is kept and its target is
// replaced (callers have already checked the target stays inside the project);
// the previous file mode is carried over.
export async function atomicWrite(target, text) {
  let destination = target;
  let mode = null;
  try {
    destination = await fs.realpath(target);
    mode = (await fs.stat(destination)).mode & 0o7777;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const temporary = `${destination}.${APP_ID}-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, text, { encoding: "utf8", ...(mode === null ? {} : { mode }) });
    if (mode !== null) await fs.chmod(temporary, mode);
    await renameIntoPlace(temporary, destination);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

// Every manuscript write made by this app goes through here, so the change
// watcher can tell its own writes from edits made in another program.
export const sourceSignatures = new Map();

export async function fileSignature(absolutePath) {
  try {
    const stat = await fs.stat(absolutePath);
    return stat.isFile() ? `${stat.mtimeMs}:${stat.size}` : null;
  } catch {
    return null;
  }
}

// Source is read as UTF-8 text and written back whole, so a file in another
// encoding (Latin-1, Windows-1252) would come back with every non-ASCII byte
// turned into U+FFFD, in blocks the author never touched. Such a file is
// read-only: it is shown with the lossy decoding and never written. A BOM is
// valid UTF-8 and survives, because readFile keeps it in the text.
export function sourceEncoding(bytes) {
  const decodes = (length, stream) => {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length), { stream });
      return true;
    } catch {
      return false;
    }
  };
  if (decodes(bytes.length, false)) return { valid: true };
  // The shortest prefix that no longer decodes ends on the line of the first bad byte.
  let low = 0;
  let high = bytes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (decodes(middle + 1, true)) low = middle + 1;
    else high = middle;
  }
  const offset = Math.min(low, bytes.length - 1);
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (bytes[index] === 0x0a) line += 1;
  return {
    valid: false,
    line,
    reason: `Line ${line} contains bytes that are not valid UTF-8.`,
  };
}

export function notUtf8Message(relativePath) {
  const name = path.basename(relativePath);
  const converted = name.replace(/(\.[^.]*)?$/, ".utf8$1");
  return `This file is not UTF-8, so Paper Pal will not modify it. Convert it to UTF-8 to edit: iconv -f latin1 -t utf-8 ${name} > ${converted}`;
}

async function readSourceEncoding(relativePath) {
  let bytes;
  try {
    bytes = await fs.readFile(resolveDocument(relativePath));
  } catch (error) {
    // A file that does not exist yet has no bytes to damage.
    if (error?.code === "ENOENT") return { valid: true };
    throw error;
  }
  return sourceEncoding(bytes);
}

// Call this for every target before the first write of a multi-file action,
// so the action is refused as a whole. writeSource checks again on its own.
export async function assertSourcesWritable(relativePaths) {
  for (const relativePath of new Set(relativePaths)) {
    if (!(await readSourceEncoding(relativePath)).valid) throw new HttpError(409, notUtf8Message(relativePath));
  }
}

// Recent versions of the source files by etag. Every open comment stores the
// etag of the version its offsets refer to (documentEtag, or the sourceEtag of
// a proposal or linked change), so after an edit in another program its range
// can be mapped from that version to the current text instead of searched
// for. In memory only: after a restart, anchorWithoutHistory is the fallback.
// Bounded by characters, not entries: a project with many small files must
// not push out the version its comments were made on.
const SOURCE_VERSION_CHAR_LIMIT = 32 * 1024 * 1024;

export const sourceVersions = new Map();

let sourceVersionChars = 0;

// The same few texts are looked up for every comment of a file, and hashing
// a large file each time would cost more than the lookup.
const recentEtags = [];

export function rememberSource(source) {
  let etag = recentEtags.find(([text]) => text === source)?.[1];
  if (!etag) {
    etag = sha(source);
    recentEtags.unshift([source, etag]);
    recentEtags.length = Math.min(recentEtags.length, 4);
  }
  if (sourceVersions.has(etag)) sourceVersions.delete(etag);
  else sourceVersionChars += source.length;
  sourceVersions.set(etag, source);
  while (sourceVersionChars > SOURCE_VERSION_CHAR_LIMIT && sourceVersions.size > 1) {
    const [oldest, text] = sourceVersions.entries().next().value;
    sourceVersions.delete(oldest);
    sourceVersionChars -= text.length;
  }
  return etag;
}

// One async mutex per key. Every read-modify-write of the review state files
// (state.json, undo.json, requests/*.json, chat sessions, the structure plan)
// runs under the single "project" key, so an agent run finishing while the
// author clicks cannot lose either update. Not re-entrant: take it at the
// outermost caller only.
const lockTails = new Map();

function withLock(key, task) {
  const previous = lockTails.get(key) || Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => {}, () => {});
  lockTails.set(key, tail);
  tail.then(() => {
    if (lockTails.get(key) === tail) lockTails.delete(key);
  });
  return run;
}

export const withProjectLock = (task) => withLock("project", task);

export async function readState() {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, "utf8"));
    return {
      version: 1,
      selections: Array.isArray(parsed.selections) ? parsed.selections : [],
      paragraphs: parsed.paragraphs && typeof parsed.paragraphs === "object" ? parsed.paragraphs : {},
    };
  } catch {
    return { version: 1, selections: [], paragraphs: {} };
  }
}

export async function writeState(state) {
  await atomicWrite(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

export async function readUndoStack() {
  try {
    const parsed = JSON.parse(await fs.readFile(undoPath, "utf8"));
    return Array.isArray(parsed.actions) ? parsed.actions : [];
  } catch {
    return [];
  }
}

export async function writeUndoStack(actions) {
  await atomicWrite(undoPath, `${JSON.stringify({ version: 1, actions: actions.slice(-50) }, null, 2)}\n`);
}

export function reviewStateSnapshot(state, relativePath) {
  return {
    selections: state.selections.filter((item) => item.path === relativePath),
    paragraphs: structuredClone(state.paragraphs[relativePath] || {}),
  };
}

export function restoreReviewStateSnapshot(state, relativePath, snapshot) {
  state.selections = state.selections.filter((item) => item.path !== relativePath);
  state.selections.push(...structuredClone(snapshot?.selections || []));
  if (snapshot?.paragraphs && Object.keys(snapshot.paragraphs).length) {
    state.paragraphs[relativePath] = structuredClone(snapshot.paragraphs);
  } else delete state.paragraphs[relativePath];
}

export function sameSnapshot(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function undoStatus() {
  const actions = await readUndoStack();
  const action = actions.at(-1) || null;
  return {
    available: Boolean(action),
    label: action?.label || null,
    kind: action?.kind || null,
    path: action?.path || null,
    createdAt: action?.createdAt || null,
    depth: actions.length,
  };
}

export async function pushUndoAction(action) {
  const actions = await readUndoStack();
  actions.push({
    id: `undo_${Date.now()}_${randomBytes(3).toString("hex")}`,
    createdAt: new Date().toISOString(),
    ...action,
  });
  await writeUndoStack(actions);
  emit("undo", await undoStatus());
}
