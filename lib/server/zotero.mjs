// The author's Zotero library, through the Zotero desktop app on this
// computer and its Better BibTeX plugin (JSON-RPC at
// http://127.0.0.1:<port>/better-bibtex/json-rpc). Two uses:
//   - searching the library by text, to cite an item by its citation key;
//   - the title, authors, year and abstract of the works a passage cites,
//     which go to the agent so it does not claim more than a source says.
// Only 127.0.0.1 is contacted. When Zotero is closed, the plugin is missing
// or zotero.enabled is false, every function returns an empty result and the
// rest of the app works as before.

import { promises as fs } from "node:fs";
import { readDocx } from "../documents/docx.mjs";
import { formatFor } from "../documents/index.mjs";
import { zoteroCitations } from "../docx/zotero-fields.mjs";
import { citationKeys } from "../latex/display.mjs";
import { config, resolveDocument } from "./context.mjs";

const TIMEOUT_MS = 3000;
const STATUS_TTL_MS = 30 * 1000;
const SOURCE_TTL_MS = 5 * 60 * 1000;
const ABSTRACT_CHARS = 1500;
const MAX_CITED = 30;

export function zoteroEnabled() {
  return config.zotero?.enabled !== false;
}

function endpoint() {
  const port = Number(config.zotero?.port) || 23119;
  return `http://127.0.0.1:${port}/better-bibtex/json-rpc`;
}

async function rpc(method, params) {
  const response = await fetch(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Zotero answered ${response.status}.`);
  const value = await response.json();
  if (value?.error) throw new Error(value.error.message || "Zotero returned an error.");
  return value?.result;
}

const UNAVAILABLE = "Zotero is not reachable. Start Zotero with the Better BibTeX plugin to search your library.";
let statusCache = null;

export async function zoteroStatus({ fresh = false } = {}) {
  if (!zoteroEnabled()) return { enabled: false, available: false };
  if (!fresh && statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.value;
  let value;
  try {
    const ready = await rpc("api.ready", []);
    value = { enabled: true, available: true, zotero: ready?.zotero || null, betterBibtex: ready?.betterbibtex || null };
  } catch {
    value = { enabled: true, available: false, message: UNAVAILABLE };
  }
  statusCache = { at: Date.now(), value };
  return value;
}

// "Smith", "Smith and Lee", "Smith et al." from Zotero creators or CSL authors.
function authorLabel(people) {
  const names = (Array.isArray(people) ? people : [])
    .map((person) => person?.lastName || person?.family || person?.name || person?.literal || "")
    .filter(Boolean);
  if (names.length <= 1) return names[0] || "";
  return names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} et al.`;
}

function yearOf(item) {
  const year = item?.year
    ?? item?.issued?.["date-parts"]?.[0]?.[0]
    ?? /\b(1[5-9]\d\d|20\d\d)\b/.exec(String(item?.date || item?.issued?.raw || ""))?.[1];
  return year ? String(year) : "";
}

export async function searchZotero(query, limit = 20) {
  const status = await zoteroStatus();
  const text = String(query || "").trim().slice(0, 200);
  if (!status.available || !text) return { status, items: [] };
  try {
    const result = await rpc("item.search", [text]);
    const items = (Array.isArray(result) ? result : [])
      .filter((item) => item?.citekey)
      .slice(0, Math.max(1, Math.min(50, Number(limit) || 20)))
      .map((item) => ({ key: String(item.citekey), title: String(item.title || ""), authors: authorLabel(item.creators || item.author), year: yearOf(item) }));
    return { status, items };
  } catch {
    statusCache = null;
    return { status: { enabled: true, available: false, message: UNAVAILABLE }, items: [] };
  }
}

const sourceCache = new Map(); // citation key -> { at, value: source | null }

function sourceFromCsl(entry) {
  const abstract = String(entry?.abstract || "").replace(/\s+/g, " ").trim();
  return {
    key: String(entry?.["citation-key"] || entry?.id || ""),
    title: String(entry?.title || ""),
    authors: authorLabel(entry?.author),
    year: yearOf(entry),
    venue: String(entry?.["container-title"] || ""),
    abstract: abstract.length > ABSTRACT_CHARS ? `${abstract.slice(0, ABSTRACT_CHARS)}…` : abstract,
  };
}

async function exportCsl(keys) {
  const text = await rpc("item.export", [keys, "Better CSL JSON"]);
  const entries = JSON.parse(typeof text === "string" ? text : JSON.stringify(text ?? []));
  return Array.isArray(entries) ? entries : [];
}

// Library entries for citation keys, in the order given; keys Zotero does not
// know are left out.
export async function sourcesForKeys(keys) {
  const wanted = [...new Set((keys || []).map(String).filter(Boolean))].slice(0, MAX_CITED);
  if (!wanted.length || !(await zoteroStatus()).available) return [];
  const fresh = (key) => sourceCache.has(key) && Date.now() - sourceCache.get(key).at < SOURCE_TTL_MS;
  const missing = wanted.filter((key) => !fresh(key));
  const remember = (entries, asked) => {
    const found = new Map(entries.map((entry) => sourceFromCsl(entry)).filter((source) => source.key).map((source) => [source.key, source]));
    for (const key of asked) sourceCache.set(key, { at: Date.now(), value: found.get(key) || null });
  };
  if (missing.length) {
    try {
      remember(await exportCsl(missing), missing);
    } catch {
      // Better BibTeX refuses the whole export when one key is unknown: ask
      // one key at a time so the others still come back.
      for (const key of missing) {
        try {
          remember(await exportCsl([key]), [key]);
        } catch {
          sourceCache.set(key, { at: Date.now(), value: null });
        }
      }
    }
  }
  return wanted.map((key) => sourceCache.get(key)?.value).filter(Boolean);
}

async function citationKeysForItems(itemKeys) {
  try {
    const result = await rpc("item.citationkey", [itemKeys]);
    return result && typeof result === "object" ? result : {};
  } catch {
    return {};
  }
}

// The works cited in the paragraphs a comment's selection spans: for LaTeX
// the citation keys in the paragraph text, for Word the Zotero citation
// fields, whose stored data is used as is and whose missing abstracts come
// from the library. Null when nothing is cited.
export async function citedSourcesForRequest(request) {
  if (formatFor(request.path)?.id !== "docx") return citedSourcesForPassage(request.blockText || request.selectedText);
  let document;
  try {
    document = readDocx(await fs.readFile(resolveDocument(request.path)));
  } catch {
    return null;
  }
  // Paragraphs are the lines of the editable text.
  const lineAt = (offset) => document.text.slice(0, Math.max(0, offset)).split("\n").length - 1;
  const start = Number(request.absoluteStart) || 0;
  const end = Math.max(start, (Number(request.absoluteEnd) || start) - 1);
  const citations = zoteroCitations(document.paragraphs.slice(lineAt(start), lineAt(end) + 1).flatMap((paragraph) => paragraph.fields));
  if (!citations.length) return null;
  // One call names every cited item by its citation key; only items whose
  // abstract the document does not store are exported from the library.
  const itemKeys = citations.map((citation) => citation.itemKey).filter(Boolean);
  const keyOfItem = itemKeys.length && zoteroEnabled() && (await zoteroStatus()).available ? await citationKeysForItems(itemKeys) : {};
  const needLibrary = citations.filter((citation) => keyOfItem[citation.itemKey] && !citation.data?.abstract).map((citation) => keyOfItem[citation.itemKey]);
  const library = new Map((await sourcesForKeys(needLibrary)).map((source) => [source.key, source]));
  const sources = citations.map((citation) => {
    const fromLibrary = library.get(keyOfItem[citation.itemKey]) || null;
    if (!citation.data) return fromLibrary;
    const fromDocument = sourceFromCsl(citation.data);
    return {
      ...fromDocument,
      key: (citation.data["citation-key"] ? fromDocument.key : null) || keyOfItem[citation.itemKey] || citation.itemKey || "",
      venue: fromDocument.venue || fromLibrary?.venue || "",
      abstract: fromDocument.abstract || fromLibrary?.abstract || "",
    };
  }).filter(Boolean);
  return sources.length ? sources : null;
}

// The works cited in a passage of LaTeX source (the selection and the rest of
// its paragraph), for the agent. Null when there are none or Zotero is off.
export async function citedSourcesForPassage(text) {
  const keys = citationKeys(text);
  if (!keys.length || !zoteroEnabled()) return null;
  const sources = await sourcesForKeys(keys);
  return sources.length ? sources : null;
}
