// Versions of a manuscript file: the text after every write Paper Pal makes
// (with the reason), versions the author saves by name, and, in a git
// repository, the file at each recent commit (read-only). Any two can be
// compared; a saved or committed version can be restored, which is an author
// action like Accept and can be undone.
//
// Saved versions are kept by lib/server/version-store.mjs.

import { promises as fs } from "node:fs";
import path from "node:path";
import { childEnvironment } from "../../agent-providers.mjs";
import { decodeSource } from "../documents/index.mjs";
import { alignTexts } from "../text-diff.mjs";
import { sha } from "../util.mjs";
import { scheduleCompile } from "./compile.mjs";
import { HttpError, repoRoot, resolveDocument } from "./context.mjs";
import { emit } from "./http.mjs";
import { execFilePromise } from "./processes.mjs";
import { readSourceText, writeSource } from "./sources.mjs";
import { pushUndoAction } from "./storage.mjs";
import { folderOf, recordVersion, savedVersions } from "./version-store.mjs";

const GIT_VERSIONS = 20;
const SAVED_ID = /^saved:(\d{13}-[0-9a-f]{8})$/;
const GIT_ID = /^git:([0-9a-f]{7,40})$/;

async function git(args, options = {}) {
  return execFilePromise("git", args, { cwd: repoRoot, env: childEnvironment(), ...options });
}

async function gitVersions(relativePath) {
  const result = await git(["log", `-n${GIT_VERSIONS}`, "--format=%H%x1f%cI%x1f%an%x1f%s", "--", relativePath]);
  if (result.code !== 0) return [];
  return result.stdout.split("\n").filter(Boolean).map((line) => {
    const [hash, createdAt, author, subject] = line.split("\x1f");
    return { id: `git:${hash}`, createdAt, reason: "Git commit", name: subject, author, commit: hash.slice(0, 7) };
  });
}

// Newest first: the file as it is now, then saved versions and commits by date.
export async function listVersions(relativePath) {
  resolveDocument(relativePath);
  const current = await readSourceText(relativePath);
  const saved = (await savedVersions(relativePath)).map(({ text, ...meta }) => meta);
  const commits = await gitVersions(relativePath);
  const versions = [...saved, ...commits].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return {
    path: relativePath,
    versions: [{ id: "current", createdAt: null, reason: "Current file", name: null, etag: sha(current) }, ...versions],
  };
}

async function versionText(relativePath, id) {
  if (id === "current") return readSourceText(relativePath);
  const saved = SAVED_ID.exec(String(id || ""));
  if (saved) {
    const value = JSON.parse(await fs.readFile(path.join(folderOf(relativePath), `${saved[1]}.json`), "utf8").catch(() => "null"));
    if (!value || typeof value.text !== "string") throw new HttpError(404, "That version no longer exists. Reload the list of versions.");
    return value.text;
  }
  const commit = GIT_ID.exec(String(id || ""));
  if (commit) {
    // "./" makes the path relative to repoRoot, the folder git runs in.
    const result = await git(["show", `${commit[1]}:./${relativePath}`], { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
    if (result.code !== 0) throw new HttpError(404, "The file is not in that commit.");
    return decodeSource(relativePath, result.stdout);
  }
  throw new HttpError(400, "Unknown version. Reload the list of versions.");
}

// Changed passages between two texts, whole lines on each side, in order:
// [{ line, before, after }], `line` counting from 1 in `before`.
export function changedPassages(before, after) {
  const { segments } = alignTexts(before, after);
  const sorted = [...segments].sort((a, b) => a[0] - b[0]);
  const raw = [];
  let oldAt = 0;
  let newAt = 0;
  for (const [oldStart, newStart, length] of [...sorted, [before.length, after.length, 0]]) {
    if (oldStart > oldAt || newStart > newAt) raw.push({ oldStart: oldAt, oldEnd: oldStart, newStart: newAt, newEnd: newStart });
    oldAt = oldStart + length;
    newAt = newStart + length;
  }
  // Widen each change to whole lines. Text between changes is equal in both
  // versions, so moving a line edge moves it by the same amount on both sides.
  const lineStart = (text, index) => text.lastIndexOf("\n", index - 1) + 1;
  const lineEnd = (text, index) => {
    const next = text.indexOf("\n", index);
    return next === -1 ? text.length : next;
  };
  const passages = [];
  for (const change of raw) {
    const back = change.oldStart - lineStart(before, change.oldStart);
    const forward = lineEnd(before, change.oldEnd) - change.oldEnd;
    const widened = {
      oldStart: change.oldStart - back,
      oldEnd: change.oldEnd + forward,
      newStart: change.newStart - back,
      newEnd: change.newEnd + forward,
    };
    const previous = passages.at(-1);
    if (previous && previous.oldEnd >= widened.oldStart) {
      previous.oldEnd = Math.max(previous.oldEnd, widened.oldEnd);
      previous.newEnd = Math.max(previous.newEnd, widened.newEnd);
    } else {
      passages.push(widened);
    }
  }
  return passages.map((passage) => ({
    line: before.slice(0, passage.oldStart).split("\n").length,
    before: before.slice(passage.oldStart, passage.oldEnd),
    after: after.slice(passage.newStart, passage.newEnd),
  }));
}

export async function compareVersions(relativePath, fromId, toId) {
  resolveDocument(relativePath);
  const [before, after] = await Promise.all([versionText(relativePath, fromId), versionText(relativePath, toId)]);
  return { path: relativePath, from: fromId, to: toId, same: before === after, passages: changedPassages(before, after) };
}

export async function saveNamedVersion(body) {
  const relativePath = String(body?.path || "");
  resolveDocument(relativePath);
  const name = String(body?.name || "").trim().slice(0, 120);
  if (!name) throw new HttpError(400, "Give the version a name.");
  const version = await recordVersion(relativePath, await readSourceText(relativePath), { reason: "Saved by you", name });
  emit("versions", { path: relativePath });
  const { text, ...meta } = version;
  return meta;
}

// Write an earlier version's text as the file's text. Open comments follow the
// text (writeSource), and the step can be undone.
export async function restoreVersion(body) {
  const relativePath = String(body?.path || "");
  resolveDocument(relativePath);
  if (!body?.id || body.id === "current") throw new HttpError(400, "Choose an earlier version to restore.");
  const target = await versionText(relativePath, body.id);
  const current = await readSourceText(relativePath);
  if (target === current) return { restored: false, path: relativePath };
  await writeSource(relativePath, target, { previous: current, reason: "Restored an earlier version" });
  await pushUndoAction({
    kind: "restore",
    label: `Restore a version of ${path.basename(relativePath)}`,
    path: relativePath,
    beforeSource: current,
    afterSource: target,
    afterEtag: sha(target),
  });
  scheduleCompile();
  emit("document", { path: relativePath, reason: "restore" });
  emit("versions", { path: relativePath });
  return { restored: true, path: relativePath };
}
