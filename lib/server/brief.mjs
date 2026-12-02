// The project brief: reference material the document is written against,
// configured as `brief.call` (the call for proposals, its review criteria, or
// whatever requirements the document must meet) and `brief.work` (the
// author's own papers, earlier proposals and notes). Each setting lists files
// or folders inside the project; by default `brief/call` and `brief/work`.
//
// Paper Pal reads these files; the Brief panel can also add a file to the
// first folder of a role and move one out of the brief (into the state folder,
// not deleted). It never edits one. Their text is split into passages and
// searched by keyword (lib/search.mjs); the passages that best match a
// comment go to the agent with it. Text is cached in the state folder by
// file size and modification time, so a PDF is read once.

import { promises as fs } from "node:fs";
import path from "node:path";
import { readDocx } from "../documents/docx.mjs";
import { createIndex, passagesOf, search } from "../search.mjs";
import { sha } from "../util.mjs";
import { config, HttpError, realPathInside, realRepoRoot, relativeRepo, repoRoot, reviewRoot } from "./context.mjs";
import { atomicWrite } from "./storage.mjs";
import { MAX_PDF_BYTES, pdfPages } from "./pdf-text.mjs";

export const BRIEF_EXTENSIONS = [".pdf", ".docx", ".tex", ".md", ".txt"];
const ROLES = ["call", "work"];
const MAX_FILES = 200;
const MAX_DEPTH = 4;
const MAX_TEXT_BYTES = 20 * 1024 * 1024;
const cacheRoot = path.join(reviewRoot, "brief");

// The configured brief paths, absolute, with their role.
export function briefRoots() {
  return ROLES.flatMap((role) => (config.brief?.[role] || []).map((relative) => ({ role, absolute: path.resolve(repoRoot, relative), relative })));
}

// Whether an absolute path is one of the brief's files or folders, or inside
// one. The manuscript listing skips these, so an earlier proposal in
// brief/work does not show up as a document to edit.
export function insideBrief(absolute) {
  return briefRoots().some((root) => absolute === root.absolute || absolute.startsWith(`${root.absolute}${path.sep}`));
}

// Every brief file: regular files with a known extension, found by walking
// the configured paths without following symbolic links. A path outside the
// project, or that resolves outside it, is ignored.
export async function briefFiles() {
  const files = [];
  const seen = new Set();
  const add = (role, absolute, stat) => {
    if (files.length >= MAX_FILES || seen.has(absolute)) return;
    if (!BRIEF_EXTENSIONS.includes(path.extname(absolute).toLowerCase()) || path.basename(absolute).startsWith("~$")) return;
    seen.add(absolute);
    files.push({ role, path: relativeRepo(absolute), absolute, size: stat.size, modified: stat.mtimeMs });
  };
  async function walk(role, directory, depth) {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH) await walk(role, absolute, depth + 1);
      else if (entry.isFile()) add(role, absolute, await fs.stat(absolute));
    }
  }
  for (const root of briefRoots()) {
    if (!realPathInside(realRepoRoot, root.absolute)) continue;
    let stat;
    try {
      stat = await fs.lstat(root.absolute);
    } catch {
      continue;
    }
    if (stat.isDirectory()) await walk(root.role, root.absolute, 1);
    else if (stat.isFile()) add(root.role, root.absolute, stat);
  }
  return files;
}

// Plain text of one file, as pages.
async function readPages(file) {
  const extension = path.extname(file.absolute).toLowerCase();
  if (extension === ".pdf") return pdfPages(file.absolute, path.join(cacheRoot, "tmp"));
  if (file.size > MAX_TEXT_BYTES) throw new Error(`${path.basename(file.absolute)} is larger than 20 MB.`);
  const bytes = await fs.readFile(file.absolute);
  if (extension === ".docx") {
    // One paragraph per line in the Word text model; blank lines between them
    // keep paragraphs apart when the text is split into passages.
    return [readDocx(bytes).text.replace(/[\u2028\uFFFC]/g, " ").split("\n").join("\n\n")];
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (text.includes("�") && !/�/.test(new TextDecoder("latin1").decode(bytes))) throw new Error(notUtf8Message(file.path));
  return [text];
}

// Cached pages of one file, read again when its size or time changes.
async function cachedPages(file) {
  const cachePath = path.join(cacheRoot, `${sha(file.path).slice(0, 24)}.json`);
  const signature = `${file.size}:${file.modified}`;
  try {
    const cached = JSON.parse(await fs.readFile(cachePath, "utf8"));
    if (cached.path === file.path && cached.signature === signature) return cached;
  } catch {
    // Not cached yet.
  }
  let value;
  try {
    value = { path: file.path, signature, pages: await readPages(file), error: null };
  } catch (error) {
    value = { path: file.path, signature, pages: [], error: error?.message || String(error) };
  }
  await fs.mkdir(cacheRoot, { recursive: true });
  await atomicWrite(cachePath, JSON.stringify(value));
  return value;
}

// One index per set of file signatures; rebuilt when a file changes.
let indexCache = { key: "", value: null };
let indexInFlight = null;

async function loadBrief() {
  const files = await briefFiles();
  const key = files.map((file) => `${file.role}:${file.path}:${file.size}:${file.modified}`).join("|");
  if (indexCache.key === key && indexCache.value) return indexCache.value;
  if (indexInFlight?.key === key) return indexInFlight.promise;
  const promise = (async () => {
    const read = [];
    // One file at a time: a folder of PDFs would otherwise start one reader
    // process each.
    for (const file of files) read.push({ file, cached: await cachedPages(file) });
    const status = read.map(({ file, cached }) => ({
      role: file.role,
      path: file.path,
      pages: cached.pages.length,
      characters: cached.pages.reduce((sum, page) => sum + page.length, 0),
      error: cached.error,
    }));
    const indexes = Object.fromEntries(ROLES.map((role) => [role, createIndex(read
      .filter(({ file }) => file.role === role)
      .flatMap(({ file, cached }) => passagesOf(cached.pages).map((passage) => ({
        file: file.path,
        // A page number only means something in a PDF.
        page: path.extname(file.path).toLowerCase() === ".pdf" ? passage.page : null,
        text: passage.text,
      }))))]));
    const value = { status, indexes };
    indexCache = { key, value };
    return value;
  })();
  indexInFlight = { key, promise };
  try {
    return await promise;
  } finally {
    if (indexInFlight?.promise === promise) indexInFlight = null;
  }
}

// What the brief holds, for GET /api/brief: every file with its role, page
// count, characters of text and any reading error.
export async function briefStatus() {
  const { status } = await loadBrief();
  return { roots: briefRoots().map((root) => ({ role: root.role, path: root.relative })), files: status };
}

// The passages of the brief that best match a comment: up to three from the
// call and five from the author's work. Null when the brief is empty or
// nothing matches.
export async function briefForRequest(request) {
  const { indexes } = await loadBrief();
  const query = [request.comment, request.selectedText, request.blockText].filter(Boolean).join("\n");
  const pick = (role, limit) => search(indexes[role], query, { limit }).map(({ file, page, text }) => ({ file, ...(page ? { page } : {}), text }));
  const call = pick("call", 3);
  const work = pick("work", 5);
  return call.length || work.length ? { call, work } : null;
}

// Where an added file of this role goes: the first configured path of the
// role that is a folder, or does not exist yet and has no file extension.
async function uploadFolder(role) {
  for (const root of briefRoots().filter((item) => item.role === role)) {
    if (!realPathInside(realRepoRoot, root.absolute)) continue;
    const stat = await fs.lstat(root.absolute).catch(() => null);
    if (stat?.isDirectory() || (!stat && !path.extname(root.absolute))) return root;
  }
  throw new HttpError(409, `brief.${role} lists no folder to add files to; add one in .paper-pal.json or put the file there yourself.`);
}

// A file name the brief can hold: the last path segment, without control
// characters or characters Windows refuses, with a readable extension.
function safeFileName(name) {
  const base = String(name || "").split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(-150);
  if (!base || base.startsWith("~$")) throw new HttpError(400, "The file needs a name.");
  if (!BRIEF_EXTENSIONS.includes(path.extname(base).toLowerCase())) {
    throw new HttpError(415, `Add a ${BRIEF_EXTENSIONS.join(", ")} file.`);
  }
  return base;
}

// Copy an uploaded file (the raw request body) into the role's folder. A name
// that is taken gets " (2)", " (3)" and so on, so nothing is overwritten.
export async function addBriefFile(role, name, request) {
  if (!ROLES.includes(role)) throw new HttpError(400, "role must be call or work.");
  const fileName = safeFileName(name);
  const declared = Number(request.headers["content-length"]);
  if (declared > MAX_PDF_BYTES) throw new HttpError(413, "Files in the brief can be at most 50 MB.");
  const root = await uploadFolder(role);
  await fs.mkdir(root.absolute, { recursive: true });
  if (!realPathInside(realRepoRoot, root.absolute)) throw new HttpError(403, "The brief folder must be inside the project.");
  const temporary = path.join(root.absolute, `.upload-${process.pid}-${Date.now()}`);
  let size = 0;
  const handle = await fs.open(temporary, "wx");
  try {
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_PDF_BYTES) throw new HttpError(413, "Files in the brief can be at most 50 MB.");
      await handle.write(chunk);
    }
  } catch (error) {
    await handle.close();
    await fs.rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  if (!size) {
    await fs.rm(temporary, { force: true });
    throw new HttpError(400, "The file is empty.");
  }
  const extension = path.extname(fileName);
  const stem = fileName.slice(0, -extension.length);
  for (let number = 1; number < 1000; number += 1) {
    const target = path.join(root.absolute, number === 1 ? fileName : `${stem} (${number})${extension}`);
    if (await fs.lstat(target).then(() => true, () => false)) continue;
    await fs.rename(temporary, target);
    return { role, path: relativeRepo(target) };
  }
  await fs.rm(temporary, { force: true });
  throw new HttpError(409, "Too many files with that name; rename it first.");
}

// Take a file out of the brief. It is moved, not deleted, to
// .paper-pal/brief-removed/, where it can be picked up again.
export async function removeBriefFile(relativePath) {
  const file = (await briefFiles()).find((item) => item.path === String(relativePath || ""));
  if (!file) throw new HttpError(404, "That file is not in the brief.");
  const removed = path.join(reviewRoot, "brief-removed");
  await fs.mkdir(removed, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await fs.rename(file.absolute, path.join(removed, `${stamp} ${path.basename(file.absolute)}`)).catch(async (error) => {
    // Another drive: copy, then remove the original.
    if (error?.code !== "EXDEV") throw error;
    await fs.copyFile(file.absolute, path.join(removed, `${stamp} ${path.basename(file.absolute)}`));
    await fs.rm(file.absolute);
  });
  return { removed: file.path };
}
