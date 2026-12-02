// Reading and writing a manuscript source file through its format (see
// lib/documents/): the text that comments and diffs work on, the guarded
// write, then carrying the file's open comments over to the new text.

import { promises as fs } from "node:fs";
import path from "node:path";
import { decodeSource, encodeSource, formatFor } from "../documents/index.mjs";
import { sha } from "../util.mjs";
import { rebaseOpenAnchors } from "./anchors.mjs";
import { HttpError, resolveDocument, reviewRoot } from "./context.mjs";
import { assertSourcesWritable, atomicWrite, fileSignature, recentWrites, rememberSource, sourceSignatures } from "./storage.mjs";
import { recordWrite } from "./version-store.mjs";

// The editable text of a source file. Throws like fs.readFile when the file
// is missing.
export async function readSourceText(relativePath) {
  return decodeSource(relativePath, await fs.readFile(resolveDocument(relativePath)));
}

// Snapshots of files whose bytes are more than their text (Word): every
// version Paper Pal reads before a write or writes, keyed by the hash of its
// text. Writing a text the file had before (Undo, a reverted plan) puts back
// those exact bytes instead of recording the reversal as new tracked changes.
const snapshotsRoot = path.join(reviewRoot, "snapshots");
const SNAPSHOTS_PER_FILE = 50;

function snapshotPath(relativePath, text) {
  return path.join(snapshotsRoot, sha(relativePath).slice(0, 16), `${sha(text)}.bin`);
}

async function saveSnapshot(relativePath, text, bytes) {
  const target = snapshotPath(relativePath, text);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await atomicWrite(target, bytes);
  const folder = path.dirname(target);
  const entries = await Promise.all((await fs.readdir(folder)).map(async (name) => ({ name, time: (await fs.stat(path.join(folder, name))).mtimeMs })));
  for (const old of entries.sort((a, b) => b.time - a.time).slice(SNAPSHOTS_PER_FILE)) {
    await fs.rm(path.join(folder, old.name), { force: true });
  }
}

// The saved bytes for `text`, but only when the file on disk is itself a
// version Paper Pal saved: if the author changed it in Word since, restoring
// old bytes would throw that work away.
async function restorableSnapshot(relativePath, text, currentBytes) {
  if (!currentBytes) return null;
  const current = await fs.readFile(snapshotPath(relativePath, decodeSource(relativePath, currentBytes))).catch(() => null);
  if (!current || !Buffer.from(current).equals(Buffer.from(currentBytes))) return null;
  const saved = await fs.readFile(snapshotPath(relativePath, text)).catch(() => null);
  return saved && decodeSource(relativePath, saved) === text ? saved : null;
}

// `previous` is the text the caller changed and `edit` the range it replaced
// ({ start, end } in `previous`, `replacementEnd` in `text`), when known. The
// open comments in the file are moved with the edit before this returns;
// `exceptIds` are comments the caller rewrites itself (the one being accepted).
// `reason` is recorded with the new version (lib/server/version-store.mjs).
export async function writeSource(relativePath, text, { previous = null, edit = null, exceptIds = [], previousBlocks = null, blocks = null, reason = "Edited" } = {}) {
  const absolutePath = resolveDocument(relativePath);
  await assertSourcesWritable([relativePath]);
  // A lone surrogate (a selection that split an emoji) would be written as U+FFFD.
  if (typeof text !== "string" || !text.isWellFormed()) {
    throw new HttpError(422, "The new text contains half of a character pair (for example a split emoji), so it was not saved. Reload the document and try again.");
  }
  // A format may need the file as it is now to write the new version (a Word
  // file keeps everything that is not paragraph text).
  const previousBytes = await fs.readFile(absolutePath).catch(() => null);
  const before = typeof previous === "string" ? previous : previousBytes && decodeSource(relativePath, previousBytes);
  const snapshots = Boolean(formatFor(relativePath)?.snapshots);
  const output = (snapshots && await restorableSnapshot(relativePath, text, previousBytes)) || encodeSource(relativePath, text, previousBytes);
  if (snapshots && previousBytes) await saveSnapshot(relativePath, decodeSource(relativePath, previousBytes), previousBytes);
  recentWrites.set(relativePath, Date.now());
  await atomicWrite(absolutePath, output);
  recentWrites.set(relativePath, Date.now());
  if (snapshots) await saveSnapshot(relativePath, text, output);
  sourceSignatures.set(relativePath, await fileSignature(absolutePath));
  rememberSource(text);
  await recordWrite(relativePath, before, text, reason);
  if (typeof before === "string" && before !== text) {
    await rebaseOpenAnchors(relativePath, before, text, { edit, exceptIds, oldBlocks: previousBlocks, newBlocks: blocks });
  }
}
