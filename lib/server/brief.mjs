// The project brief: reference material the document is written against,
// configured as `brief.call` (the call for proposals, its review criteria, or
// whatever requirements the document must meet) and `brief.work` (the
// author's own papers, earlier proposals and notes). Each setting lists files
// or folders inside the project; by default `brief/call` and `brief/work`.
//
// Paper Pal only reads these files. Their text is split into passages and
// searched by keyword (lib/search.mjs); the passages that best match a
// comment go to the agent with it. Text is cached in the state folder by
// file size and modification time, so a PDF is read once.

import { promises as fs } from "node:fs";
import path from "node:path";
import { readDocx } from "../documents/docx.mjs";
import { createIndex, passagesOf, search } from "../search.mjs";
import { sha } from "../util.mjs";
import { config, realPathInside, realRepoRoot, relativeRepo, repoRoot, reviewRoot } from "./context.mjs";
import { atomicWrite } from "./storage.mjs";
import { pdfPages } from "./pdf-text.mjs";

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
