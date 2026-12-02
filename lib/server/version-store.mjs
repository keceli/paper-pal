// Where versions of a manuscript file are kept: one JSON file per version
// under .paper-pal/versions/<file key>/, holding the editable text. Unnamed
// versions are pruned to the newest VERSIONS_PER_FILE; named ones are kept.
// lib/server/versions.mjs lists, compares and restores them.

import { promises as fs } from "node:fs";
import path from "node:path";
import { sha } from "../util.mjs";
import { reviewRoot } from "./context.mjs";
import { atomicWrite } from "./storage.mjs";

const versionsRoot = path.join(reviewRoot, "versions");
const VERSIONS_PER_FILE = 50;

export function folderOf(relativePath) {
  return path.join(versionsRoot, sha(relativePath).slice(0, 16));
}

export async function savedVersions(relativePath) {
  const folder = folderOf(relativePath);
  const names = await fs.readdir(folder).catch(() => []);
  const versions = [];
  for (const name of names.filter((item) => /^\d{13}-[0-9a-f]{8}\.json$/.test(item)).sort().reverse()) {
    const value = JSON.parse(await fs.readFile(path.join(folder, name), "utf8").catch(() => "null"));
    if (value && typeof value.text === "string") versions.push({ ...value, id: `saved:${name.slice(0, -5)}` });
  }
  return versions;
}

// Record `text` as the newest version of the file, unless it is the same text
// as the newest one (a name is still added then).
export async function recordVersion(relativePath, text, { reason = "Saved", name = null } = {}) {
  const versions = await savedVersions(relativePath);
  const latest = versions[0];
  const etag = sha(text);
  const folder = folderOf(relativePath);
  if (latest && latest.etag === etag) {
    if (!name || latest.name) return latest;
    const named = { ...latest, name };
    delete named.id;
    await atomicWrite(path.join(folder, `${latest.id.slice(6)}.json`), `${JSON.stringify(named)}\n`);
    return { ...named, id: latest.id };
  }
  await fs.mkdir(folder, { recursive: true });
  // Two writes in the same millisecond still get ordered, distinct names.
  const stamp = Math.max(Date.now(), latest ? Number(latest.id.slice(6, 19)) + 1 : 0);
  const key = `${stamp}-${etag.slice(0, 8)}`;
  const value = { path: relativePath, createdAt: new Date(stamp).toISOString(), reason, name, etag, text };
  await atomicWrite(path.join(folder, `${key}.json`), `${JSON.stringify(value)}\n`);
  const unnamed = versions.filter((version) => !version.name);
  for (const old of unnamed.slice(VERSIONS_PER_FILE - 1)) {
    await fs.rm(path.join(folder, `${old.id.slice(6)}.json`), { force: true });
  }
  return { ...value, id: `saved:${key}` };
}


// After a write: the text before it (once, as the first version, when the
// file has none yet) and the text after it, with the reason.
export async function recordWrite(relativePath, before, after, reason) {
  if (typeof before === "string" && !(await savedVersions(relativePath)).length) {
    await recordVersion(relativePath, before, { reason: "Before Paper Pal's first change" });
  }
  await recordVersion(relativePath, after, { reason });
}
