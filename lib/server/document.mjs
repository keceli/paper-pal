// The LaTeX project as the page sees it: references and macros across files,
// source listing, blocks with display text, outline, structure and the
// document payload.

import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { isInside } from "../../config.mjs";
import { formatFor } from "../documents/index.mjs";
import { notUtf8Message, sourceEncoding } from "../documents/latex.mjs";
import { bibVerbatim, parseBibEntries, splitBibTopLevel } from "../latex/bib.mjs";
import { HEADING_COMMAND_PATTERN, HEADING_OPEN_PATTERN, includeCommands, parseBlocks } from "../latex/blocks.mjs";
import { selectionAnchorBlock } from "../latex/blocks.mjs";
import {
  LABEL_PREFIX_TYPES,
  REFERENCE_COMMANDS,
  auxGroups,
  citationKeys,
  collectMacros,
  commandArgument,
  katexMacros,
  latexToDisplay,
  mathWithExplicitOptionals,
  normalizeCaptionDisplay,
  renderTex,
  stripTex,
} from "../latex/display.mjs";
import { trackedChangeGroups } from "../latex/display.mjs";
import { braceGroupAt, bracketEnd, environmentEnd, escapedAt, maskLatex } from "../latex/scan.mjs";
import { escapeRegExp, sha } from "../util.mjs";
import { config, insideSourceRoot, relativeRepo, repoRoot, resolveDocument, sourceRoot } from "./context.mjs";
import { insideBrief } from "./brief.mjs";
import { readState, rememberSource, } from "./storage.mjs";
import { wordDocumentPayload } from "./word-document.mjs";
import { sourcesForKeys } from "./zotero.mjs";

async function projectReferences() {
  const compileRoot = path.resolve(repoRoot, config.latex.cwd);
  const mainArgument = [...config.latex.args].reverse().find((value) => String(value).endsWith(".tex")) || "main.tex";
  const auxPath = path.join(compileRoot, `${path.basename(mainArgument, ".tex")}.aux`);
  const labels = {};
  const citations = {};
  try {
    let aux = await fs.readFile(auxPath, "utf8");
    // \include{chapter} writes chapter.aux and names it in the main .aux.
    for (const match of [...aux.matchAll(/^\\@input\{([^{}]+[.]aux)\}/gm)].slice(0, 200)) {
      const included = path.resolve(compileRoot, match[1]);
      if (!isInside(compileRoot, included)) continue;
      try {
        aux += `\n${await fs.readFile(included, "utf8")}`;
      } catch {
        // Not compiled yet.
      }
    }
    for (const line of aux.split("\n")) {
      if (line.startsWith("\\newlabel{")) {
        const keyGroup = braceGroupAt(line, line.indexOf("{"));
        const payloadOpen = keyGroup ? line.indexOf("{", keyGroup.end) : -1;
        const payload = payloadOpen >= 0 ? braceGroupAt(line, payloadOpen) : null;
        const groups = payload ? auxGroups(payload.value, 0) : [];
        const key = keyGroup?.value;
        if (key) {
          const prefix = key.split(":")[0];
          labels[key] = {
            key,
            number: stripTex(groups[0] || "?"),
            page: Number.parseInt(groups[1], 10) || null,
            type: prefix === "fig" ? "figure" : prefix === "tab" ? "table" : prefix === "eq" ? "equation" : prefix === "sec" ? "section" : LABEL_PREFIX_TYPES[prefix.toLowerCase()] || "reference",
          };
        }
      } else if (line.startsWith("\\bibcite{")) {
        const keyGroup = braceGroupAt(line, line.indexOf("{"));
        const payloadOpen = keyGroup ? line.indexOf("{", keyGroup.end) : -1;
        const payload = payloadOpen >= 0 ? braceGroupAt(line, payloadOpen) : null;
        const groups = payload ? auxGroups(payload.value, 0) : [];
        if (keyGroup?.value) {
          citations[keyGroup.value] = {
            key: keyGroup.value,
            number: stripTex(groups[0] || ""),
            year: stripTex(groups[1] || ""),
            author: stripTex(groups[2] || "").replace(/^\{+|\}+$/g, ""),
          };
        }
      }
    }
  } catch {
    // A source-only project can still render unresolved reference keys.
  }

  // Bibliographies may sit next to the main file or anywhere under the source
  // root. A missing latex.cwd must not break every document request.
  const bibFiles = new Set();
  try {
    for (const entry of await fs.readdir(compileRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".bib")) bibFiles.add(path.join(compileRoot, entry.name));
    }
  } catch {
    // No compile directory: fall back to the source tree below.
  }
  for (const found of await walkSourceFiles((name) => name.toLowerCase().endsWith(".bib"))) bibFiles.add(found);
  for (const bibFile of bibFiles) {
    let bib;
    try {
      bib = await fs.readFile(bibFile, "utf8");
    } catch {
      continue;
    }
    for (const { key, fields } of parseBibEntries(bib)) {
      const field = (name) => fields[name] || "";
      citations[key] ||= { key };
      citations[key].title = stripTex(field("title"));
      citations[key].year ||= stripTex(field("year"));
      const authorField = field("author");
      const authorNames = splitBibTopLevel(authorField, /\s+and\s+/gi).map((name) => name.trim()).filter(Boolean);
      citations[key].authors = authorNames.map((name) => stripTex(name)).join(", ");
      citations[key].venue = stripTex(field("journal") || field("booktitle"));
      // Only web links leave the server: a .bib pasted from elsewhere must not
      // be able to hand the browser a javascript: or data: URL.
      citations[key].url = safeHttpUrl(bibVerbatim(field("url")));
      citations[key].doi = bibVerbatim(field("doi")).replace(/^https?:\/\/(?:dx[.])?doi[.]org\//i, "");
      if (!/^10[.]\d{4,9}\/\S+$/.test(citations[key].doi)) citations[key].doi = "";
      citations[key].abstract = stripTex(field("abstract"));
      const paperUrl = citations[key].url;
      if (/^https?:\/\/arxiv[.]org\/abs\//i.test(paperUrl)) {
        citations[key].pdfUrl = `${paperUrl.replace(/\/abs\//i, "/pdf/").replace(/\/$/, "")}.pdf`;
      } else if (/^https?:\/\/openreview[.]net\/forum[?]/i.test(paperUrl)) {
        citations[key].pdfUrl = paperUrl.replace("/forum?", "/pdf?");
      } else if (/^https?:\/\/aclanthology[.]org\/[^/]+\/$/i.test(paperUrl)) {
        citations[key].pdfUrl = `${paperUrl.slice(0, -1)}.pdf`;
      } else if (/[.]pdf(?:[?#]|$)/i.test(paperUrl)) {
        citations[key].pdfUrl = paperUrl;
      }
      if (!citations[key].author) {
        // "Family, Given" or "Given Family"; a wholly braced name such as
        // {Open Pasture Collective} is one family name.
        const firstAuthor = authorNames[0] || "";
        const commaParts = splitBibTopLevel(firstAuthor, /,/g);
        const family = commaParts.length > 1 ? commaParts[0] : splitBibTopLevel(firstAuthor, /\s+/g).at(-1);
        citations[key].author = stripTex(family || key);
      }
    }
  }
  for (const absolute of await walkSourceFiles((name) => name.toLowerCase().endsWith(".tex"))) {
    let source;
    try {
      source = await fs.readFile(absolute, "utf8");
    } catch {
      continue;
    }
    for (const block of parseBlocks(source)) {
      const pattern = /\\label\{([^}]+)\}/g;
      const liveBlock = maskLatex(block.raw);
      let labelMatch;
      while ((labelMatch = pattern.exec(liveBlock)) !== null) {
        labels[labelMatch[1]] ||= { key: labelMatch[1], number: "?", page: null, type: "reference" };
        labels[labelMatch[1]].path = relativeRepo(absolute);
        labels[labelMatch[1]].blockIndex = block.index;
        labels[labelMatch[1]].blockId = block.id;
      }
      // A hand-written \begin{thebibliography}: entries cite by number.
      if (block.kind === "bibliography") {
        for (const [position, item] of bibliographyItems(block.raw).entries()) {
          citations[item.key] ||= { key: item.key, number: item.label || String(position + 1), numeric: true };
          citations[item.key].title ||= stripTex(item.raw).slice(0, 600);
          citations[item.key].path ||= relativeRepo(absolute);
        }
      }
    }
  }
  return { labels, citations, macros: await projectMacros() };
}

// \bibitem[label]{key} text ... of one thebibliography block.
function bibliographyItems(raw) {
  const items = [];
  const masked = maskLatex(raw);
  const endAt = masked.lastIndexOf("\\end{thebibliography}");
  const pattern = /\\bibitem(?![A-Za-z@])\s*(?:\[([^\]\n]*)\])?\s*\{([^{}\n]*)\}/g;
  const found = [...masked.matchAll(pattern)];
  for (const [position, match] of found.entries()) {
    const start = match.index + match[0].length;
    const end = position + 1 < found.length ? found[position + 1].index : (endAt >= 0 ? endAt : raw.length);
    const key = match[2].trim();
    if (key) items.push({ key, label: (match[1] || "").trim(), raw: raw.slice(start, Math.max(start, end)).trim() });
  }
  return items;
}

// Macros defined in the main file and in whatever it pulls in with \input,
// \include and friends (or a local .sty/.cls named by \usepackage). They only
// affect how text is displayed; no offset depends on them.
async function projectMacros() {
  const compileRoot = path.resolve(repoRoot, config.latex.cwd);
  const mainArgument = [...config.latex.args].reverse().find((value) => String(value).endsWith(".tex")) || "main.tex";
  const macros = new Map();
  const visited = new Set();
  async function visit(absolutePath, depth) {
    const normalized = path.resolve(absolutePath);
    if (depth > 12 || visited.size > 200 || visited.has(normalized)) return;
    if (!existsSync(normalized) || !insideSourceRoot(normalized)) return;
    visited.add(normalized);
    let source;
    try {
      const stat = await fs.stat(normalized);
      if (!stat.isFile() || stat.size > 2_000_000) return;
      source = await fs.readFile(normalized, "utf8");
    } catch {
      return;
    }
    const masked = maskLatex(source);
    const events = includeCommands(masked).map((item) => ({ index: item.index, targets: [path.extname(item.target) ? item.target : `${item.target}.tex`] }));
    for (const match of masked.matchAll(/\\(?:usepackage|RequirePackage|documentclass)\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/g)) {
      const extension = /documentclass/.test(match[0]) ? ".cls" : ".sty";
      events.push({ index: match.index, targets: match[1].split(",").map((name) => `${name.trim()}${extension}`).filter((name) => name.length > 4) });
    }
    events.sort((left, right) => left.index - right.index);
    // Definitions and included files in source order: a later one wins.
    let cursor = 0;
    for (const event of events) {
      for (const [name, macro] of collectMacros(source.slice(cursor, event.index), macros)) {
        if (!(macro.provide && macros.has(name))) macros.set(name, macro);
      }
      cursor = event.index;
      for (const target of event.targets) {
        for (const base of [compileRoot, path.dirname(normalized)]) await visit(path.resolve(base, target), depth + 1);
      }
    }
    for (const [name, macro] of collectMacros(source.slice(cursor), macros)) {
      if (!(macro.provide && macros.has(name))) macros.set(name, macro);
    }
  }
  await visit(path.resolve(compileRoot, mainArgument), 0);
  return macros;
}

// The macros that apply to one file: the project's, then the file's own.
export function documentMacros(source, references) {
  const macros = new Map(references?.macros || []);
  for (const [name, macro] of collectMacros(source, macros)) {
    if (!(macro.provide && macros.has(name))) macros.set(name, macro);
  }
  return macros;
}

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

const skippedDirectories = new Set(["build", "__pycache__", "node_modules"]);

// Every regular file under the source root whose name passes `accept`.
// Symbolic links are never followed, so a link cannot pull files from outside
// the project into the document list, the label index or the bibliography.
export async function walkSourceFiles(accept) {
  const found = [];
  async function walk(directory) {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      // The brief is reference material, not part of the manuscript.
      if (insideBrief(absolute)) continue;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !skippedDirectories.has(entry.name)) await walk(absolute);
      } else if (entry.isFile() && accept(entry.name)) found.push(absolute);
    }
  }
  await walk(sourceRoot);
  return found;
}

let projectReferencesCache = null;

let projectReferencesCachedAt = 0;

let projectReferencesInFlight = null;

export async function cachedProjectReferences() {
  if (projectReferencesCache && Date.now() - projectReferencesCachedAt < 5000) return projectReferencesCache;
  if (projectReferencesInFlight) return projectReferencesInFlight;
  projectReferencesInFlight = projectReferences()
    .then((references) => {
      projectReferencesCache = references;
      projectReferencesCachedAt = Date.now();
      return references;
    })
    .finally(() => {
      projectReferencesInFlight = null;
    });
  return projectReferencesInFlight;
}

function tableRows(raw, macros, references) {
  // A table this parser cannot read (no tabular, or one that is cut off)
  // has no rows: the page then shows the compiled-PDF note.
  const unreadable = { rows: [], formattedRows: [], headerRows: 1 };
  // Rows and cells are found in a masked copy of the same length, so a
  // commented-out row ("% A & B \\") or an "&" in a trailing comment does not
  // split anything; the cell text is then taken from the source.
  const live = maskLatex(raw);
  const begin = /\\begin\{(tabular\*?|tabularx|longtable\*?)\}/i.exec(live);
  if (!begin) return unreadable;
  let cursor = begin.index + begin[0].length;
  if (/^(?:tabular\*|tabularx)$/i.test(begin[1])) {
    while (/\s/.test(live[cursor] || "")) cursor += 1;
    const width = braceGroupAt(live, cursor);
    if (!width) return unreadable;
    cursor = width.end;
  }
  while (/\s/.test(live[cursor] || "")) cursor += 1;
  if (live[cursor] === "[") {
    // \begin{tabular}[t]{ll}
    const positionEnd = live.indexOf("]", cursor);
    if (positionEnd >= 0 && positionEnd - cursor < 12) cursor = positionEnd + 1;
    while (/\s/.test(live[cursor] || "")) cursor += 1;
  }
  const columns = braceGroupAt(live, cursor);
  if (!columns) return unreadable;
  const endAt = live.indexOf(`\\end{${begin[1]}}`, columns.end);
  if (endAt < 0) return unreadable;
  const body = raw.slice(columns.end, endAt);
  const liveBody = live.slice(columns.end, endAt);
  // \multicolumn{n}{spec}{text} and \multirow{n}{width}{text}: found in the
  // masked cell, so a commented-out one is not a span; the text is the source's.
  const spanValue = (cell, command) => {
    const found = new RegExp(`\\\\${command}\\s*`).exec(cell.live);
    if (!found) return null;
    let at = found.index + found[0].length;
    const groups = [];
    for (let index = 0; index < 3; index += 1) {
      while (/\s/.test(cell.live[at] || "")) at += 1;
      const group = braceGroupAt(cell.live, at);
      if (!group) return null;
      groups.push(cell.text.slice(group.start, group.contentEnd));
      at = group.end;
    }
    return { value: groups[2], span: Number.parseInt(groups[0], 10) || 1 };
  };
  // Rules with their optional width or trim, row and cell colours, and
  // longtable's caption, label and head/foot markers are not cell text. They
  // are blanked, not removed, in both copies so that offsets keep matching.
  const notCellText = new RegExp([
    /\\(?:toprule|midrule|bottomrule)(?![A-Za-z])(?:\s*\[[^\]]*\])?/.source,
    /\\cmidrule(?![A-Za-z])(?:\s*\[[^\]]*\])?(?:\s*\([^)]*\))?(?:\s*\{[^}]*\})?/.source,
    /\\specialrule(?![A-Za-z])(?:\s*\{[^}]*\}){0,3}/.source,
    /\\(?:rowcolor|cellcolor|arrayrulecolor)(?![A-Za-z])(?:\s*\[[^\]]*\])?(?:\s*\{[^}]*\})?/.source,
    /\\(?:hhline|Xhline)(?![A-Za-z])(?:\s*\{[^}]*\})?|\\morecmidrules(?![A-Za-z])/.source,
    /\\(?:caption|label)\s*(?:\[[^\]]*\])?\s*\{(?:[^{}]|\{[^{}]*\})*\}|\\end(?:first)?head(?![A-Za-z])|\\end(?:last)?foot(?![A-Za-z])/.source,
  ].join("|"), "g");
  const cleanRow = ({ text, live: liveText }) => {
    let cleanText = text;
    let cleanLive = liveText;
    for (const match of liveText.matchAll(notCellText)) {
      const end = match.index + match[0].length;
      const blank = " ".repeat(match[0].length);
      cleanText = `${cleanText.slice(0, match.index)}${blank}${cleanText.slice(end)}`;
      cleanLive = `${cleanLive.slice(0, match.index)}${blank}${cleanLive.slice(end)}`;
    }
    return { text: cleanText, live: cleanLive };
  };
  // Row ranges of the masked body, applied to both copies.
  const splitRows = (value, source) => {
    const rows = [];
    const push = (from, to) => rows.push({ text: source.slice(from, to), live: value.slice(from, to) });
    let start = 0;
    let depth = 0;
    for (let index = 0; index < value.length; index += 1) {
      const character = value[index];
      if (character === "{" && value[index - 1] !== "\\") {
        depth += 1;
        continue;
      }
      if (character === "}" && value[index - 1] !== "\\") {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (character !== "\\" || value[index + 1] !== "\\" || depth !== 0) continue;
      push(start, index);
      index += 1;
      if (value[index + 1] === "[") {
        const optionalEnd = value.indexOf("]", index + 2);
        if (optionalEnd >= 0) index = optionalEnd;
      }
      start = index + 1;
    }
    push(start, value.length);
    return rows;
  };
  const headerBoundary = liveBody.indexOf("\\midrule");
  const headerRowCount = headerBoundary < 0 ? 1 : splitRows(liveBody.slice(0, headerBoundary), body.slice(0, headerBoundary))
    .map(cleanRow)
    .filter((row) => row.live.trim()).length;
  const cells = (row) => {
    const found = [];
    let start = 0;
    for (const match of [...row.live.matchAll(/(?<!\\)&/g), { index: row.live.length }]) {
      found.push({ text: row.text.slice(start, match.index), live: row.live.slice(start, match.index) });
      start = match.index + 1;
    }
    return found;
  };
  const formattedRows = splitRows(liveBody, body)
    .map(cleanRow)
    .filter((row) => row.live.trim())
    .map((row) => cells(row).map((cell) => {
      const multicolumn = spanValue(cell, "multicolumn");
      const multirow = spanValue(cell, "multirow");
      const quad = /^\s*\\quad\s*/.exec(cell.live);
      const source = multicolumn?.value || multirow?.value || (quad ? ` ${cell.text.slice(quad[0].length)}` : cell.text.trim());
      const rendered = renderTex(source, macros, references);
      return {
        text: rendered.display,
        annotations: rendered.annotations || [],
        styles: rendered.styles || [],
        colspan: multicolumn?.span || 1,
        rowspan: multirow?.span || 1,
      };
    }))
    .filter((row) => row.some((cell) => cell.text));
  return {
    rows: formattedRows.map((row) => row.map((cell) => cell.text.replace(/\s+/g, " ").trim())),
    formattedRows,
    headerRows: Math.max(1, headerRowCount),
  };
}

async function resolveGraphic(relativePath, target) {
  if (!target) return null;
  const documentDirectory = path.dirname(resolveDocument(relativePath));
  const compileRoot = path.resolve(repoRoot, config.latex.cwd);
  const extensions = path.extname(target) ? [""] : [".pdf", ".png", ".jpg", ".jpeg", ".webp", ".svg"];
  for (const base of [documentDirectory, compileRoot]) {
    for (const extension of extensions) {
      const candidate = path.resolve(base, `${target}${extension}`);
      if (existsSync(candidate) && insideSourceRoot(candidate)) {
        return { path: relativeRepo(candidate), type: path.extname(candidate).slice(1).toLowerCase() };
      }
    }
  }
  return null;
}

async function resolveIncludedArtifact(relativePath, target, macros, references, { onlyArtifacts = false } = {}) {
  if (!target) return null;
  const documentDirectory = path.dirname(resolveDocument(relativePath));
  const compileRoot = path.resolve(repoRoot, config.latex.cwd);
  const candidates = [];
  for (const base of [documentDirectory, compileRoot, sourceRoot]) {
    for (const extension of path.extname(target) ? [""] : [".tex", ""]) {
      candidates.push(path.resolve(base, `${target}${extension}`));
    }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !insideSourceRoot(candidate)) continue;
    let includedSource;
    try {
      includedSource = await fs.readFile(candidate, "utf8");
    } catch {
      continue;
    }
    const includedBlocks = parseBlocks(includedSource);
    const artifact = includedBlocks.find((item) => ["table", "figure"].includes(item.kind));
    if (!artifact) continue;
    // Without a telling file name, only a file that holds nothing but the
    // float counts: a section file that happens to contain a figure does not.
    if (onlyArtifacts && includedBlocks.some((item) => !["table", "figure", "structure"].includes(item.kind))) continue;
    const includedMacros = new Map([...macros, ...collectMacros(includedSource, macros)]);
    const includedPath = relativeRepo(candidate);
    const semantic = await semanticBlock(artifact, includedPath, includedMacros, references);
    if (!semantic) continue;
    return {
      ...semantic,
      artifactType: artifact.kind,
      embedded: true,
      sourcePath: includedPath,
      sourceEtag: sha(includedSource),
      sourceBlockIndex: artifact.index,
      captionSource: semantic.captionSource
        ? { ...semantic.captionSource, etag: sha(includedSource) }
        : null,
    };
  }
  return null;
}

// True when \input{target} names a readable file inside the source root.
async function includeResolves(relativePath, target) {
  const documentDirectory = path.dirname(resolveDocument(relativePath));
  const compileRoot = path.resolve(repoRoot, config.latex.cwd);
  for (const base of [documentDirectory, compileRoot, sourceRoot]) {
    for (const extension of path.extname(target) ? [""] : [".tex", ""]) {
      const candidate = path.resolve(base, `${target}${extension}`);
      try {
        if (insideSourceRoot(candidate) && (await fs.stat(candidate)).isFile()) return true;
      } catch {
        // Try the next place LaTeX would look.
      }
    }
  }
  return false;
}

// \captionof{table}{...} / \captionof{figure}{...} (caption package) captions
// outside a float; returns the same shape as commandArgument.
function captionOfArgument(value) {
  const match = /\\captionof\s*\{[^}]*\}\s*\{/.exec(value);
  if (!match) return null;
  return braceGroupAt(value, match.index + match[0].length - 1);
}

// The caption of a float itself, not of a subfigure or a minipage inside it:
// the same shape as commandArgument, found in a copy with those inner
// environments blanked.
function floatCaptionArgument(raw) {
  let outer = maskLatex(raw);
  const inner = /\\begin\{(subfigure|subtable|minipage|subcaptionblock)\}/g;
  let match;
  while ((match = inner.exec(outer)) !== null) {
    const end = environmentEnd(outer, match[1], inner.lastIndex);
    if (end < 0) break;
    outer = `${outer.slice(0, match.index)}${outer.slice(match.index, end).replace(/[^\n]/g, " ")}${outer.slice(end)}`;
    inner.lastIndex = end;
  }
  return commandArgument(outer, "caption") || captionOfArgument(outer) || commandArgument(maskLatex(raw), "caption");
}

// Pseudo-code of algorithmic / algpseudocode as indented plain lines.
function algorithmText(body) {
  const lines = [];
  let indent = 0;
  const openers = /^\\(?:If|For|ForAll|While|Loop|Repeat|Function|Procedure|IF|FOR|FORALL|WHILE|LOOP|REPEAT)(?![A-Za-z])/;
  const closers = /^\\(?:EndIf|EndFor|EndWhile|EndLoop|Until|EndFunction|EndProcedure|ENDIF|ENDFOR|ENDWHILE|ENDLOOP|UNTIL)(?![A-Za-z])/;
  const middles = /^\\(?:Else|ElsIf|ELSE|ELSIF)(?![A-Za-z])/;
  const groups = (text) => {
    const found = [];
    let at = 0;
    while (/\s/.test(text[at] || "")) at += 1;
    while (text[at] === "{") {
      const group = braceGroupAt(text, at);
      if (!group) break;
      found.push(group.value);
      at = group.end;
    }
    return { found, rest: text.slice(at) };
  };
  const words = {
    If: (a) => `\\textbf{if} ${a[0] || ""} \\textbf{then}`, ElsIf: (a) => `\\textbf{else if} ${a[0] || ""} \\textbf{then}`,
    Else: () => "\\textbf{else}", For: (a) => `\\textbf{for} ${a[0] || ""} \\textbf{do}`, ForAll: (a) => `\\textbf{for all} ${a[0] || ""} \\textbf{do}`,
    While: (a) => `\\textbf{while} ${a[0] || ""} \\textbf{do}`, Loop: () => "\\textbf{loop}",
    Repeat: () => "\\textbf{repeat}", Until: (a) => `\\textbf{until} ${a[0] || ""}`,
    Function: (a) => `\\textbf{function} \\textsc{${a[0] || ""}}(${a[1] || ""})`, Procedure: (a) => `\\textbf{procedure} \\textsc{${a[0] || ""}}(${a[1] || ""})`,
    EndIf: () => "\\textbf{end if}", EndFor: () => "\\textbf{end for}", EndWhile: () => "\\textbf{end while}",
    EndLoop: () => "\\textbf{end loop}", EndFunction: () => "\\textbf{end function}", EndProcedure: () => "\\textbf{end procedure}",
  };
  // The upper-case spellings of the older algorithmic package.
  for (const [upper, name] of Object.entries({ IF: "If", ELSIF: "ElsIf", ELSE: "Else", FOR: "For", FORALL: "ForAll", WHILE: "While", LOOP: "Loop", REPEAT: "Repeat", UNTIL: "Until", ENDIF: "EndIf", ENDFOR: "EndFor", ENDWHILE: "EndWhile", ENDLOOP: "EndLoop" })) words[upper] = words[name];
  const tidy = (text) => text
    .replace(/\\Comment\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, "  ▷ $1")
    .replace(/\\COMMENT\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, "  ▷ $1")
    .replace(/\\Call\s*\{([^{}]*)\}\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, "\\text{$1}($2)")
    .replace(/\\(?:Return|RETURN)(?![A-Za-z])/g, "\\textbf{return}")
    .replace(/\\(?:State|Statex|STATE)(?![A-Za-z])\s*/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
  const statements = maskLatex(body)
    .replace(/\\(?=(?:State|Statex|STATE|If|IF|ElsIf|ELSIF|Else|ELSE|EndIf|ENDIF|For|FOR|ForAll|FORALL|EndFor|ENDFOR|While|WHILE|EndWhile|ENDWHILE|Loop|LOOP|EndLoop|ENDLOOP|Repeat|REPEAT|Until|UNTIL|Function|EndFunction|Procedure|EndProcedure|Require|Ensure|REQUIRE|ENSURE|Input|Output)(?![A-Za-z]))/g, "\n\\")
    .split("\n").map((line) => line.trim()).filter(Boolean);
  for (const statement of statements) {
    if (/^\[[^\]]*\]$/.test(statement)) continue;
    let text = statement;
    const keyword = /^\\([A-Za-z]+)/.exec(statement)?.[1];
    if (closers.test(statement) || middles.test(statement)) indent = Math.max(0, indent - 1);
    if (keyword && words[keyword]) {
      const { found, rest } = groups(statement.slice(keyword.length + 1));
      text = `${words[keyword](found.map(tidy))} ${tidy(rest)}`;
    } else if (/^\\(?:Require|REQUIRE|Input)(?![A-Za-z])/.test(statement)) text = `\\textbf{Require:} ${tidy(statement.replace(/^\\[A-Za-z]+/, ""))}`;
    else if (/^\\(?:Ensure|ENSURE|Output)(?![A-Za-z])/.test(statement)) text = `\\textbf{Ensure:} ${tidy(statement.replace(/^\\[A-Za-z]+/, ""))}`;
    else text = tidy(statement);
    if (text.trim()) lines.push({ indent, latex: text.trim() });
    if (openers.test(statement) || middles.test(statement)) indent += 1;
  }
  return lines;
}

// Program text of a verbatim-like block: common indentation and empty first
// and last lines removed.
function dedentCode(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").replace(/\t/g, "    ").split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const margin = Math.min(...lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length), 80);
  return lines.map((line) => line.slice(Math.min(margin, line.length - line.trimStart().length))).join("\n");
}

async function semanticBlock(block, relativePath, macros, references) {
  // Found in the masked copy: a commented-out "% \label{old}" above the real
  // one must not pick the number.
  const label = commandArgument(maskLatex(block.raw), "label")?.value || null;
  const reference = label ? references.labels[label] : null;
  const common = { label, number: reference?.number || null, page: reference?.page || null };
  if (block.kind === "math") {
    const environment = block.raw.match(/\\begin\{([^}]+)\}/)?.[1] || "display";
    let latex = block.raw
      .replace(/^\s*\\begin\{(?:equation|align|alignat|flalign|gather|multline|eqnarray|displaymath)\*?\}/, "")
      .replace(/\\end\{(?:equation|align|alignat|flalign|gather|multline|eqnarray|displaymath)\*?\}\s*$/, "")
      .replace(/^\s*\\\[/, "").replace(/\\\]\s*$/, "").replace(/\\label\{[^}]+\}/g, "").trim();
    // Multi-line environments need an environment KaTeX knows; the starred
    // forms keep KaTeX from inventing equation numbers of its own.
    const base = environment.replace(/\*$/, "");
    if (base === "align" || base === "flalign") latex = `\\begin{align*}\n${latex}\n\\end{align*}`;
    else if (base === "alignat") latex = `\\begin{alignat*}${latex}\n\\end{alignat*}`;
    else if (base === "gather" || base === "multline") latex = `\\begin{gather*}\n${latex}\n\\end{gather*}`;
    else if (base === "eqnarray") latex = `\\begin{array}{rcl}\n${latex}\n\\end{array}`;
    return { ...common, latex: mathWithExplicitOptionals(latex, macros), environment, fallback: false };
  }
  if (block.kind === "code") {
    const environment = block.raw.match(/\\begin\{([^}]+)\}/)?.[1] || "verbatim";
    const open = new RegExp(`^\\s*\\\\begin\\{${escapeRegExp(environment)}\\}`).exec(block.raw);
    const closeAt = block.raw.lastIndexOf(`\\end{${environment}}`);
    let body = block.raw.slice(open ? open[0].length : 0, closeAt >= 0 ? closeAt : block.raw.length);
    let options = "";
    let language = "";
    if (/^(?:lstlisting|minted|Verbatim\*?|algorithm\*?|algorithmic|algorithm2e)$/.test(environment) && body[0] === "[") {
      const close = bracketEnd(body, 0);
      if (close >= 0) {
        options = body.slice(1, close);
        body = body.slice(close + 1);
      }
    }
    if (environment === "minted") {
      const group = braceGroupAt(body, 0);
      if (group) {
        language = group.value.trim();
        body = body.slice(group.end);
      }
    }
    language ||= /(?:^|,)\s*language\s*=\s*\{?\s*(?:\[[^\]]*\])?\s*([A-Za-z+#0-9 ]+)/.exec(options)?.[1]?.trim() || "";
    const pseudo = /^algorithm/.test(environment);
    let captionRaw = "";
    if (pseudo) captionRaw = commandArgument(maskLatex(block.raw), "caption")?.value || "";
    else {
      const optionCaption = /(?:^|,)\s*caption\s*=\s*/.exec(options);
      if (optionCaption) {
        const rest = options.slice(optionCaption.index + optionCaption[0].length);
        captionRaw = rest[0] === "{" ? braceGroupAt(rest, 0)?.value || "" : rest.split(",")[0];
      }
    }
    if (pseudo) {
      const inner = /\\begin\{algorithmic\}(?:\[[^\]]*\])?/.exec(body);
      const innerEnd = body.lastIndexOf("\\end{algorithmic}");
      if (inner && innerEnd > inner.index) body = body.slice(inner.index + inner[0].length, innerEnd);
      body = body.replace(/\\caption\s*(?:\[[^\]]*\])?\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g, "").replace(/\\label\{[^{}]*\}/g, "");
    }
    // Pseudo-code lines carry typeset math and bold keywords; program text is literal.
    const lines = pseudo
      ? algorithmText(body).slice(0, 400).map((line) => {
        const rendered = renderTex(line.latex, macros, references);
        return { indent: line.indent, text: rendered.display, annotations: rendered.annotations || [], styles: rendered.styles || [] };
      })
      : null;
    return {
      ...common,
      environment,
      language,
      pseudo,
      caption: stripTex(captionRaw, macros, references),
      text: (lines ? lines.map((line) => `${"  ".repeat(line.indent)}${line.text}`).join("\n") : dedentCode(body)).slice(0, 60000),
      ...(lines ? { lines } : {}),
      fallback: false,
    };
  }
  if (block.kind === "bibliography") {
    const items = bibliographyItems(block.raw).slice(0, 2000).map((item, position) => {
      const rendered = renderTex(item.raw.replace(/\\newblock(?![A-Za-z])/g, " "), macros, references);
      return {
        key: item.key,
        label: item.label || String(position + 1),
        text: rendered.display,
        annotations: rendered.annotations || [],
        styles: rendered.styles || [],
      };
    });
    return { ...common, items, fallback: false };
  }
  if (block.kind === "table") {
    // As for figures: the float's own caption, not a subtable's, at offsets
    // from the masked copy, so that a commented-out "% \caption{Old}" is
    // neither shown nor the target of a caption edit.
    const foundCaption = floatCaptionArgument(block.raw);
    const captionArgument = foundCaption ? { ...foundCaption, value: block.raw.slice(foundCaption.start, foundCaption.contentEnd) } : null;
    const captionRaw = captionArgument?.value || "";
    const captionRendered = normalizeCaptionDisplay(renderTex(captionRaw, macros, references));
    const table = tableRows(block.raw, macros, references);
    return {
      ...common,
      caption: stripTex(captionRaw, macros, references),
      captionDisplay: captionRendered.display,
      captionSource: captionArgument ? {
        path: relativePath,
        blockIndex: block.index,
        blockId: block.id,
        start: captionArgument.start,
        end: captionArgument.contentEnd,
        absoluteStart: block.start + captionArgument.start,
        absoluteEnd: block.start + captionArgument.contentEnd,
        raw: captionRaw,
        display: captionRendered.display,
        displayStarts: captionRendered.displayStarts,
        displayEnds: captionRendered.displayEnds,
      } : null,
      ...table,
      fallback: table.rows.length === 0,
    };
  }
  if (block.kind === "figure") {
    const foundCaption = floatCaptionArgument(block.raw);
    // Offsets come from a masked copy of the same length; the text is the source's.
    const captionArgument = foundCaption ? { ...foundCaption, value: block.raw.slice(foundCaption.start, foundCaption.contentEnd) } : null;
    const captionRaw = captionArgument?.value || "";
    const captionRendered = normalizeCaptionDisplay(renderTex(captionRaw, macros, references));
    const live = maskLatex(block.raw);
    const graphicPattern = /\\includegraphics(?:\[([^\]]*)\])?\s*\{([^}]+)\}/g;
    const graphicMatches = [...live.matchAll(graphicPattern)].slice(0, 12);
    const graphicMatch = graphicMatches[0] || null;
    const graphic = await resolveGraphic(relativePath, graphicMatch?.[2]);
    // Subfigures: every further image with the caption that follows it.
    const panels = [];
    if (graphicMatches.length > 1) {
      for (const [position, match] of graphicMatches.entries()) {
        const until = position + 1 < graphicMatches.length ? graphicMatches[position + 1].index : block.raw.length;
        const panelCaption = commandArgument(live.slice(match.index, until), "caption");
        const own = panelCaption && (!captionArgument || match.index + panelCaption.start !== captionArgument.start)
          ? block.raw.slice(match.index + panelCaption.start, match.index + panelCaption.contentEnd)
          : "";
        panels.push({ graphic: await resolveGraphic(relativePath, match[2]), caption: stripTex(own, macros, references) });
      }
    }
    return {
      ...common,
      caption: stripTex(captionRaw, macros, references),
      captionDisplay: captionRendered.display,
      captionSource: captionArgument ? {
        path: relativePath,
        blockIndex: block.index,
        blockId: block.id,
        start: captionArgument.start,
        end: captionArgument.contentEnd,
        absoluteStart: block.start + captionArgument.start,
        absoluteEnd: block.start + captionArgument.contentEnd,
        raw: captionRaw,
        display: captionRendered.display,
        displayStarts: captionRendered.displayStarts,
        displayEnds: captionRendered.displayEnds,
      } : null,
      graphic,
      ...(panels.length ? { panels } : {}),
      options: graphicMatch?.[1] || "",
      fallback: !graphic,
    };
  }
  if (block.kind === "structure") {
    const includes = /^\s*\\(?:input|include|subfile|import|subimport|inputfrom|subinputfrom|includefrom|subincludefrom)(?![A-Za-z@])/.test(block.raw)
      ? includeCommands(maskLatex(block.raw))
      : [];
    const input = includes[0]?.target || null;
    if (input) {
      // A name such as figures/overview or tab_results is a strong hint; any
      // other included file is shown inline when a float is all it contains.
      const named = /(?:figure|figs?[_\/-]|table|tabs?[_\/-]|plot|diagram|chart)/i.test(input);
      const included = await resolveIncludedArtifact(relativePath, input, macros, references, { onlyArtifacts: !named });
      if (included) return { ...included, input };
      // A file that cannot be followed (missing, or outside the source root)
      // gets a read-only note instead of silence.
      const resolvable = await includeResolves(relativePath, input);
      if (named && resolvable) return { ...common, input, fallback: true, artifactType: /tab/i.test(input) ? "table" : "figure" };
      if (!resolvable) return { ...common, input, fallback: true, missing: true, artifactType: "include" };
    }
  }
  return null;
}

export async function listDocuments() {
  const results = [];
  const hiddenDocuments = new Set(config.ui?.hiddenDocuments || []);
  // Manuscripts the page opens: LaTeX and Markdown sources and Word files.
  // Word's lock files ("~$name.docx") are not documents.
  for (const absolute of await walkSourceFiles((name) => [".tex", ".md", ".docx"].includes(path.extname(name).toLowerCase()) && !name.startsWith("~$"))) {
    const relative = relativeRepo(absolute);
    if (hiddenDocuments.has(relative)) continue;
    results.push({
      path: relative,
      label: sourceLabel(relative),
      approvedByDefault: config.approvedDocuments.includes(relative),
    });
  }
  return results.sort((a, b) => a.label.localeCompare(b.label));
}

// Path shown in the UI: relative to the source root rather than the repository.
function sourceLabel(relative) {
  const prefix = config.sourceRoot === "." ? "" : `${config.sourceRoot}/`;
  return prefix && relative.startsWith(prefix) ? relative.slice(prefix.length) : relative;
}

function headingLevel(raw) {
  const command = raw.trim().match(HEADING_COMMAND_PATTERN)?.[1]?.toLowerCase();
  return { section: 1, subsection: 2, subsubsection: 3, paragraph: 3, subparagraph: 3 }[command] || 1;
}

function headingTitle(raw, macros = new Map()) {
  const match = raw.match(HEADING_OPEN_PATTERN);
  if (!match) return "";
  const open = match[0].lastIndexOf("{");
  // Braces are matched where TeX reads them: not inside \verb or a comment.
  const scan = maskLatex(raw);
  let depth = 0;
  for (let cursor = open; cursor < raw.length; cursor += 1) {
    if (scan[cursor] === "{" && !escapedAt(scan, cursor)) depth += 1;
    if (scan[cursor] === "}" && !escapedAt(scan, cursor)) {
      depth -= 1;
      if (depth === 0) return latexToDisplay(raw.slice(open + 1, cursor), "paragraph", macros).display.trim();
    }
  }
  return "";
}

function structureHeadingLevel(raw) {
  const command = raw.trim().match(HEADING_COMMAND_PATTERN)?.[1]?.toLowerCase();
  return { section: 1, subsection: 2, subsubsection: 3, paragraph: 4, subparagraph: 5 }[command] || 1;
}

function structureHeadingKind(raw) {
  return raw.trim().match(HEADING_COMMAND_PATTERN)?.[1]?.toLowerCase() || "section";
}

// True when `position` sits behind an unescaped % on its own line.
function isCommentedOut(source, position) {
  const lineStart = source.lastIndexOf("\n", position - 1) + 1;
  return /(?:^|[^\\])%/.test(source.slice(lineStart, position));
}

// A file that \input / \include may pull into the outline and the structure
// view: an existing .tex file inside the source root (symlinks resolved).
function isIncludableSource(absolutePath) {
  return path.extname(absolutePath).toLowerCase() === ".tex"
    && existsSync(absolutePath)
    && insideSourceRoot(absolutePath);
}

function mergeStructureFragments(fragments) {
  const byPath = new Map();
  for (const fragment of fragments) {
    if (fragment.blank || fragment.end <= fragment.start) continue;
    const list = byPath.get(fragment.path) || [];
    const previous = list.at(-1);
    if (previous && previous.end === fragment.start) previous.end = fragment.end;
    else list.push({ path: fragment.path, start: fragment.start, end: fragment.end });
    byPath.set(fragment.path, list);
  }
  return [...byPath.values()].flat();
}

export async function paperStructure() {
  // The structure view maps LaTeX files and \input; a Word manuscript is one
  // file and has none yet.
  if (formatFor(config.defaultDocument)?.id === "docx") {
    return { root: config.defaultDocument, generatedAt: new Date().toISOString(), sections: [], snapshotHash: sha("") };
  }
  const compileRoot = path.resolve(repoRoot, config.latex.cwd);
  const mainArgument = [...config.latex.args].reverse().find((value) => String(value).endsWith(".tex")) || "main.tex";
  const mainPath = path.resolve(compileRoot, mainArgument);
  const stream = [];
  const visited = new Set();
  const projectWide = await cachedProjectReferences();

  const pushFragment = (relativePath, source, start, end) => {
    stream.push({ type: "fragment", path: relativePath, start, end, blank: !source.slice(start, end).trim() });
  };

  async function visit(absolutePath) {
    const normalized = path.resolve(absolutePath);
    if (visited.has(normalized) || !isIncludableSource(normalized)) return;
    visited.add(normalized);
    let source;
    try {
      source = await fs.readFile(normalized, "utf8");
    } catch {
      // A directory called x.tex, or a file that vanished: nothing to follow.
      return;
    }
    const relativePath = relativeRepo(normalized);
    const macros = documentMacros(source, projectWide);
    const parsedBlocks = parseBlocks(source);
    const events = parsedBlocks
      .filter((block) => ["heading", "paragraph-heading"].includes(block.kind))
      .map((block) => ({ type: "heading", position: block.start, end: block.end, block }));
    // Commands are looked for in the masked text: a commented-out \input, or
    // one inside verbatim or \iffalse text, is not followed.
    const masked = maskLatex(source);
    const liveCommand = (position) => !isCommentedOut(source, position);
    for (const include of includeCommands(masked)) {
      events.push({ type: "include", position: include.index, end: include.end, target: include.target });
    }
    const appendixPattern = /\\appendix\b|\\begin\{appendices\}/g;
    let appendixMatch;
    while ((appendixMatch = appendixPattern.exec(masked)) !== null) {
      if (!liveCommand(appendixMatch.index)) continue;
      events.push({ type: "appendix", position: appendixMatch.index, end: appendixMatch.index + appendixMatch[0].length });
    }
    // The bibliography and \end{document} close the last section: what follows
    // them in the root file is not part of its text.
    const closingPattern = /\\(?:bibliographystyle|bibliography|printbibliography)(?![A-Za-z@])|\\end\{document\}/g;
    let closingMatch;
    while ((closingMatch = closingPattern.exec(masked)) !== null) {
      if (!liveCommand(closingMatch.index)) continue;
      const lineEnd = source.indexOf("\n", closingMatch.index);
      events.push({ type: "close", position: closingMatch.index, end: lineEnd < 0 ? source.length : lineEnd + 1 });
    }
    events.sort((left, right) => left.position - right.position || left.end - right.end);

    let cursor = 0;
    for (const event of events) {
      if (event.position > cursor) pushFragment(relativePath, source, cursor, event.position);
      if (event.type === "heading") {
        stream.push({ type: "heading", path: relativePath, block: event.block, macros, source });
      } else if (event.type === "appendix") {
        stream.push({ type: "appendix" });
      } else if (event.type === "close") {
        stream.push({ type: "close" });
      } else {
        let target = event.target.trim();
        if (!path.extname(target)) target = `${target}.tex`;
        const candidates = [path.resolve(compileRoot, target), path.resolve(path.dirname(normalized), target)];
        // Any .tex file inside the source root is followed, whatever its
        // directory is called (sections/, chapters/, content/, or none).
        const included = candidates.find((candidate) => !visited.has(path.resolve(candidate)) && isIncludableSource(candidate));
        if (included) await visit(included);
        else pushFragment(relativePath, source, event.position, event.end);
      }
      cursor = Math.max(cursor, event.end);
    }
    if (cursor < source.length) pushFragment(relativePath, source, cursor, source.length);
  }

  await visit(mainPath);
  const sections = [];
  const stack = [];
  let currentSection = null;
  let appendix = false;
  let sectionNumber = 0;
  let appendixNumber = 0;

  for (const item of stream) {
    if (item.type === "close") {
      currentSection = null;
      stack.length = 0;
      continue;
    }
    if (item.type === "appendix") {
      appendix = true;
      currentSection = null;
      stack.length = 0;
      continue;
    }
    if (item.type === "heading") {
      const level = structureHeadingLevel(item.block.raw);
      const kind = structureHeadingKind(item.block.raw);
      const title = headingTitle(item.block.raw, item.macros);
      if (!title) continue;
      if (level === 1) {
        const starred = /^\s*\\section\*/i.test(item.block.raw);
        if (!starred) {
          if (appendix) appendixNumber += 1;
          else sectionNumber += 1;
        }
        const number = starred ? "" : appendix ? String.fromCharCode(64 + appendixNumber) : String(sectionNumber);
        const id = `section_${sha(`${item.path}:${item.block.id}:${title}`).slice(0, 14)}`;
        currentSection = {
          id,
          number,
          title,
          appendix,
          path: item.path,
          blockIndex: item.block.index,
          blockId: item.block.id,
          nodes: [],
          fragments: [],
        };
        sections.push(currentSection);
        stack.length = 0;
      }
      if (!currentSection) continue;
      const node = {
        id: `node_${sha(`${item.path}:${item.block.id}:${title}`).slice(0, 14)}`,
        title,
        kind,
        level,
        path: item.path,
        blockIndex: item.block.index,
        blockId: item.block.id,
        children: [],
      };
      while (stack.length && stack.at(-1).level >= level) stack.pop();
      if (level === 1) currentSection.nodes.push(node);
      else if (stack.length) stack.at(-1).children.push(node);
      else currentSection.nodes.push(node);
      stack.push(node);
      currentSection.fragments.push({ path: item.path, start: item.block.start, end: item.block.end });
      continue;
    }
    if (item.type === "fragment" && currentSection) {
      currentSection.fragments.push({ path: item.path, start: item.start, end: item.end, blank: item.blank });
    }
  }

  for (const section of sections) {
    section.fragments = mergeStructureFragments(section.fragments);
    section.sources = [];
    for (const fragment of section.fragments) {
      const source = await fs.readFile(resolveDocument(fragment.path), "utf8");
      section.sources.push({
        path: fragment.path,
        start: fragment.start,
        end: fragment.end,
        etag: sha(source),
        text: source.slice(fragment.start, fragment.end),
      });
    }
    section.characterCount = section.sources.reduce((sum, source) => sum + source.text.length, 0);
    section.snapshotHash = sha(section.sources.map((source) => `${source.path}:${source.start}:${source.end}:${source.etag}`).join("|"));
    delete section.fragments;
  }
  return {
    root: relativeRepo(mainPath),
    generatedAt: new Date().toISOString(),
    sections,
    snapshotHash: sha(sections.map((section) => `${section.id}:${section.snapshotHash}`).join("|")),
  };
}

export async function compiledOutline() {
  if (formatFor(config.defaultDocument)?.id === "docx") return wordOutline();
  const compileRoot = path.resolve(repoRoot, config.latex.cwd);
  const mainArgument = [...config.latex.args].reverse().find((value) => String(value).endsWith(".tex")) || "main.tex";
  const mainPath = path.resolve(compileRoot, mainArgument);
  const outline = [];
  const visited = new Set();
  const counters = { section: 0, subsection: 0, subsubsection: 0 };
  let appendixMode = false;
  const projectWide = await cachedProjectReferences();

  function appendixLetter(value) {
    let number = value;
    let label = "";
    while (number > 0) {
      number -= 1;
      label = String.fromCharCode(65 + (number % 26)) + label;
      number = Math.floor(number / 26);
    }
    return label || "A";
  }

  function nextHeadingNumber(level, starred) {
    if (starred) return "";
    if (level === 1) {
      counters.section += 1;
      counters.subsection = 0;
      counters.subsubsection = 0;
    } else if (level === 2) {
      counters.subsection += 1;
      counters.subsubsection = 0;
    } else {
      counters.subsubsection += 1;
    }
    const section = appendixMode ? appendixLetter(counters.section) : String(counters.section);
    if (level === 1) return section;
    if (level === 2) return `${section}.${counters.subsection}`;
    return `${section}.${counters.subsection}.${counters.subsubsection}`;
  }

  async function visit(absolutePath) {
    const normalized = path.resolve(absolutePath);
    if (visited.has(normalized) || !isIncludableSource(normalized)) return;
    visited.add(normalized);
    let source;
    try {
      source = await fs.readFile(normalized, "utf8");
    } catch {
      // A directory called x.tex, or a file that vanished: nothing to follow.
      return;
    }
    const relativePath = relativeRepo(normalized);
    const macros = documentMacros(source, projectWide);
    const parsedBlocks = parseBlocks(source);
    const masked = maskLatex(source);
    // The first visible block inside \begin{abstract}...\end{abstract}.
    const abstractBlock = parsedBlocks.find((block) => block.role === "abstract" && block.kind !== "structure") || null;
    if (abstractBlock) {
      outline.push({
        path: relativePath,
        fileLabel: sourceLabel(relativePath),
        blockIndex: abstractBlock.index,
        blockId: abstractBlock.id,
        title: "Abstract",
        level: 1,
        number: "",
        reviewIncludesBlock: true,
      });
    }
    const events = parsedBlocks
      .filter((block) => block.kind === "heading")
      .map((block) => ({ type: "heading", position: block.start, block }));
    for (const include of includeCommands(masked)) {
      events.push({ type: "include", position: include.index, target: include.target });
    }
    const appendixPattern = /\\appendix\b|\\begin\{appendices\}/g;
    let appendixMatch;
    while ((appendixMatch = appendixPattern.exec(masked)) !== null) {
      if (isCommentedOut(source, appendixMatch.index)) continue;
      events.push({ type: "appendix", position: appendixMatch.index });
    }
    events.sort((a, b) => a.position - b.position);

    for (const event of events) {
      if (event.type === "appendix") {
        appendixMode = true;
        counters.section = 0;
        counters.subsection = 0;
        counters.subsubsection = 0;
        continue;
      }
      if (event.type === "heading") {
        const rendered = headingTitle(event.block.raw, macros);
        const level = headingLevel(event.block.raw);
        if (rendered.trim()) {
          outline.push({
            path: relativePath,
            fileLabel: sourceLabel(relativePath),
            blockIndex: event.block.index,
            blockId: event.block.id,
            title: rendered,
            level,
            number: nextHeadingNumber(level, /^\s*\\(?:section|subsection|subsubsection|paragraph|subparagraph)\*/i.test(event.block.raw)),
          });
        }
        continue;
      }
      let target = event.target.trim();
      if (!path.extname(target)) target = `${target}.tex`;
      const candidates = [path.resolve(compileRoot, target), path.resolve(path.dirname(normalized), target)];
      const included = candidates.find((candidate) => isIncludableSource(candidate));
      if (included) await visit(included);
    }
  }

  await visit(mainPath);
  if (!outline.some((item) => item.title === "Abstract")) {
    const mainSource = await fs.readFile(mainPath, "utf8");
    const abstractInput = includeCommands(maskLatex(mainSource)).find((include) => /abstract/i.test(include.target))?.target;
    if (abstractInput) {
      const target = path.extname(abstractInput) ? abstractInput : `${abstractInput}.tex`;
      const candidates = [path.resolve(compileRoot, target), path.resolve(path.dirname(mainPath), target)];
      const abstractPath = candidates.find((candidate) => existsSync(candidate));
      if (abstractPath) {
        const abstractSource = await fs.readFile(abstractPath, "utf8");
        const abstractBlock = parseBlocks(abstractSource).find((block) =>
          block.kind !== "structure" && block.raw?.trim()
        );
        if (abstractBlock) {
          const relativePath = relativeRepo(abstractPath);
          outline.unshift({
            path: relativePath,
            fileLabel: sourceLabel(relativePath),
            blockIndex: abstractBlock.index,
            blockId: abstractBlock.id,
            title: "Abstract",
            level: 1,
            number: "",
            reviewIncludesBlock: true,
          });
        }
      }
    }
  }
  return outlineProgress(outline, relativeRepo(mainPath));
}

// The outline of a Word manuscript: its heading paragraphs, numbered in order.
async function wordOutline() {
  const payload = await documentPayload(config.defaultDocument);
  const counters = [];
  const outline = payload.blocks.filter((block) => block.headingLevel).map((block) => {
    const level = block.headingLevel;
    counters.length = level;
    counters[level - 1] = (counters[level - 1] || 0) + 1;
    return {
      path: payload.path,
      fileLabel: sourceLabel(payload.path),
      blockIndex: block.index,
      blockId: block.id,
      title: block.display,
      level,
      number: Array.from(counters, (value) => value || 0).join("."),
    };
  });
  return outlineProgress(outline, payload.path);
}

// Review progress per outline item and overall: the share of each section's
// blocks that the author confirmed or wrote.
async function outlineProgress(outline, root) {
  const payloads = new Map();
  const directMetrics = [];
  for (const item of outline) {
    if (!payloads.has(item.path)) payloads.set(item.path, await documentPayload(item.path));
    const payload = payloads.get(item.path);
    const sameFileItems = outline.filter((candidate) => candidate.path === item.path && candidate.blockIndex > item.blockIndex);
    const nextHeadingIndex = sameFileItems.length ? sameFileItems[0].blockIndex : payload.blocks.length;
    const reviewable = payload.blocks.filter((block) =>
      block.index >= (item.reviewIncludesBlock ? item.blockIndex : item.blockIndex + 1) &&
      block.index < nextHeadingIndex && block.kind !== "heading" && block.kind !== "structure" && !block.hidden
    );
    let points = 0;
    for (const block of reviewable) {
      if (["accepted", "human"].includes(block.status)) {
        points += 1;
        continue;
      }
      // Measured over the block's text without the white space at its edges: a
      // selection can never cover that, so an abstract block that begins with a
      // newline stopped at 99% after its whole text was accepted.
      const textStart = block.raw.length - block.raw.trimStart().length;
      const textEnd = Math.max(textStart, block.raw.trimEnd().length);
      const ranges = [...(block.acceptedRanges || []), ...(block.humanRanges || [])]
        .map((range) => ({ start: Math.max(textStart, range.start), end: Math.min(textEnd, range.end) }))
        .filter((range) => range.end > range.start)
        .sort((a, b) => a.start - b.start);
      const merged = [];
      for (const range of ranges) {
        const previous = merged.at(-1);
        if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
        else merged.push({ ...range });
      }
      const acceptedLength = merged.reduce((sum, range) => sum + range.end - range.start, 0);
      points += Math.min(1, acceptedLength / Math.max(1, textEnd - textStart));
    }
    directMetrics.push({ points, total: reviewable.length });
  }

  for (let index = 0; index < outline.length; index += 1) {
    let end = index + 1;
    while (end < outline.length && outline[end].level > outline[index].level) end += 1;
    const metrics = directMetrics.slice(index, end);
    const points = metrics.reduce((sum, metric) => sum + metric.points, 0);
    const total = metrics.reduce((sum, metric) => sum + metric.total, 0);
    outline[index].reviewedPercent = total ? Math.round((points / total) * 100) : 0;
    outline[index].reviewedBlocks = Math.round(points * 10) / 10;
    outline[index].totalBlocks = total;
  }
  const overallPoints = directMetrics.reduce((sum, metric) => sum + metric.points, 0);
  const overallTotal = directMetrics.reduce((sum, metric) => sum + metric.total, 0);
  return {
    root,
    overallProgress: overallTotal ? Math.round((overallPoints / overallTotal) * 100) : 0,
    items: outline,
  };
}

export async function documentPayload(relativePath) {
  const absolutePath = resolveDocument(relativePath);
  const bytes = await fs.readFile(absolutePath);
  if (formatFor(relativePath)?.id === "docx") return wordDocumentPayload(relativePath, bytes);
  // Same text as readFile(..., "utf8"): a lossy decoding when the file is not UTF-8.
  const source = bytes.toString("utf8");
  // Comments made on this text name its etag; keep it to map them later.
  rememberSource(source);
  const checked = sourceEncoding(bytes);
  const encoding = checked.valid
    ? { valid: true }
    : { valid: false, reason: checked.reason, message: notUtf8Message(relativePath) };
  const stat = await fs.stat(absolutePath);
  const state = await readState();
  const selections = state.selections.filter((item) => item.path === relativePath && ["accepted", "human"].includes(item.status));
  const paragraphStates = state.paragraphs[relativePath] || {};
  const approvedByDefault = config.approvedDocuments.includes(relativePath);
  const references = await cachedProjectReferences();
  const macros = documentMacros(source, references);
  const parsedBlocks = parseBlocks(source);
  const anchorIds = new Map(selections.map((item) => [item, selectionAnchorBlock(item, parsedBlocks)?.id]));
  const blocks = await Promise.all(parsedBlocks.map(async (block) => {
    const rawSemantic = await semanticBlock(block, relativePath, macros, references);
    const semantic = rawSemantic?.captionSource && !rawSemantic.captionSource.etag
      ? { ...rawSemantic, captionSource: { ...rawSemantic.captionSource, etag: sha(source) } }
      : rawSemantic;
    let rendered = latexToDisplay(block.raw, block.kind, macros, references);
    if (semantic && ["math", "table", "figure", "code", "bibliography"].includes(block.kind)) {
      const noun = { table: "Table", figure: "Figure", code: semantic.pseudo ? "Algorithm" : "Code listing", bibliography: "References" }[block.kind];
      const display = block.kind === "math"
        ? semantic.latex
        : semantic.caption || `${noun}${semantic.number ? ` ${semantic.number}` : ""}`;
      rendered = {
        display,
        displayStarts: Array(display.length).fill(0),
        displayEnds: Array(display.length).fill(block.raw.length),
        annotations: [],
        hidden: false,
      };
    } else if (semantic && block.kind === "structure") {
      const display = semantic.missing ? `File not found: ${semantic.input}` : `Included ${semantic.artifactType}: ${semantic.input}`;
      rendered = {
        display,
        displayStarts: Array(display.length).fill(0),
        displayEnds: Array(display.length).fill(block.raw.length),
        annotations: [],
        hidden: false,
      };
    }
    // Source range of each ✓/✕ group; the page posts it back to resolve one.
    const trackedChanges = trackedChangeGroups(rendered)
      .map((group) => ({ start: group.start, end: group.end, displayEnd: group.displayEnd }));
    // "Theorem 2": the number LaTeX gave the environment, when it has a label.
    const environmentNumber = block.environmentLabel ? references.labels[block.environmentLabel]?.number : null;
    return {
      ...block,
      ...rendered,
      ...(environmentNumber && environmentNumber !== "?" ? { environmentNumber } : {}),
      ...(block.environmentTitle ? { environmentTitle: stripTex(block.environmentTitle, macros, references) } : {}),
      semantic,
      trackedChanges,
      // False for every block of a file that Paper Pal will not write.
      editable: encoding.valid,
      status: paragraphStates[block.id]?.status || (approvedByDefault ? "accepted" : "draft"),
      acceptedRanges: selections
        .filter((item) => item.status === "accepted" && anchorIds.get(item) === block.id)
        .map((item) => ({ id: item.id, start: item.start, end: item.end, quote: item.quote })),
      humanRanges: selections
        .filter((item) => item.status === "human" && anchorIds.get(item) === block.id)
        .map((item) => ({ id: item.id, start: item.start, end: item.end, quote: item.quote })),
    };
  }));
  const liveSource = maskLatex(source);
  const usedCitationKeys = citationKeys(source);
  const usedLabelKeys = [...liveSource.matchAll(new RegExp(`\\\\(?:${[...REFERENCE_COMMANDS].join("|")})\\*?\\{([^}]+)\\}`, "g"))]
    .flatMap((match) => match[1].split(",").map((key) => key.trim())).filter(Boolean);
  // Cited keys the .bib does not define: whether Zotero has them tells the
  // author to export rather than to look for the source.
  const missingCitations = [...new Set(usedCitationKeys.filter((key) => !references.citations[key]))];
  const inZotero = new Set(missingCitations.length ? (await sourcesForKeys(missingCitations)).map((source) => source.key) : []);
  return {
    path: relativePath,
    etag: sha(source),
    modifiedAt: stat.mtime.toISOString(),
    source,
    encoding,
    readOnly: !encoding.valid,
    approvedByDefault,
    blocks,
    // The author's macros for KaTeX, so formulas that use them render.
    mathMacros: katexMacros(macros),
    frontMatter: frontMatterOf(source, macros, references),
    references: {
      labels: Object.values(references.labels),
      citations: Object.values(references.citations),
      usedCitationKeys,
      usedLabelKeys,
      unresolved: [
        ...usedCitationKeys.filter((key) => !references.citations[key]).map((key) => ({ type: "citation", key, ...(inZotero.has(key) ? { inZotero: true } : {}) })),
        ...usedLabelKeys.filter((key) => !references.labels[key]).map((key) => ({ type: "reference", key })),
      ],
    },
  };
}

// \title, \author and \date of the file, for a read-only title block above the
// manuscript. Blocks are untouched: every entry carries the absolute source
// offsets of its argument, so source.slice(start, end) is the LaTeX inside the
// braces. Commented-out commands are ignored; the last live one wins, as in
// LaTeX. Returns null when the file has no \title.
function frontMatterOf(source, macros = new Map(), references = { labels: {}, citations: {} }) {
  // Commented-out and verbatim text is blanked, offsets unchanged.
  const live = maskLatex(source);
  const limit = (() => {
    const end = live.search(/\\end\{document\}/);
    return end < 0 ? source.length : end;
  })();
  const argumentsOf = (command) => {
    const pattern = new RegExp(`(?<!\\\\)\\\\${command}(?![A-Za-z@])\\s*(?:\\[[^\\]\\n]*\\]\\s*)?\\{`, "g");
    const found = [];
    let match;
    while ((match = pattern.exec(live)) !== null) {
      if (match.index >= limit) break;
      const group = braceGroupAt(live, match.index + match[0].length - 1);
      if (group) found.push({ start: group.start, end: group.contentEnd });
    }
    return found;
  };
  // Footnote-like material, affiliations and marks are not part of a name or
  // the title: blank them (same length) before the text is converted.
  const withoutMarks = (text) => {
    let result = text;
    const pattern = /\\(?:thanks|footnote|footnotemark|footnotetext|orcidlink|orcidID|orcid|inst|IEEEauthorblockA|IEEEauthorrefmark|affiliation|email|textsuperscript|authornote|authornotemark|fnmark|fnref|corref|tnoteref)(?![A-Za-z@])\s*(?:\[[^\]]*\]\s*)?/g;
    let match;
    while ((match = pattern.exec(result)) !== null) {
      const group = result[match.index + match[0].length] === "{" ? braceGroupAt(result, match.index + match[0].length) : null;
      const end = group ? group.end : match.index + match[0].length;
      result = `${result.slice(0, match.index)}${" ".repeat(end - match.index)}${result.slice(end)}`;
      pattern.lastIndex = end;
    }
    return result;
  };
  const textOf = (start, end) => {
    const raw = withoutMarks(source.slice(start, end)).replace(/\\\\(?:\s*\[[^\]]*\])?/g, (value) => " ".repeat(value.length));
    return latexToDisplay(raw, "paragraph", macros, references).display.replace(/\s+/g, " ").trim();
  };
  const entry = (range) => {
    if (!range) return null;
    const text = textOf(range.start, range.end);
    return text ? { text, start: range.start, end: range.end } : null;
  };
  // The last live \title wins, as in LaTeX. Some conference styles have a
  // title command of their own.
  const title = entry(argumentsOf("title").at(-1)) || entry(argumentsOf("icmltitle").at(-1));
  if (!title) return null;
  const authors = [];
  // One \author{A \and B}, or one \author per person (acmart, revtex).
  for (const authorRange of argumentsOf("author")) {
    const raw = source.slice(authorRange.start, authorRange.end);
    const separator = /\\(?:and|And|AND)(?![A-Za-z@])/g;
    let cursor = 0;
    const pieces = [];
    let match;
    while ((match = separator.exec(raw)) !== null) {
      pieces.push([cursor, match.index]);
      cursor = match.index + match[0].length;
    }
    pieces.push([cursor, raw.length]);
    for (const [from, to] of pieces) {
      const piece = raw.slice(from, to);
      const lead = piece.length - piece.trimStart().length;
      const start = authorRange.start + from + lead;
      const end = authorRange.start + from + piece.trimEnd().length;
      if (end <= start) continue;
      // The first line is the name; affiliation lines after \\ are kept in
      // the offsets but not in the display text.
      const firstLine = withoutMarks(source.slice(start, end)).split(/\\\\/)[0];
      const text = textOf(start, start + firstLine.length);
      if (text) authors.push({ text, start, end });
    }
  }
  if (!authors.length) {
    for (const range of argumentsOf("icmlauthor")) {
      const author = entry(range);
      if (author) authors.push(author);
    }
  }
  const dateRange = argumentsOf("date").at(-1);
  const date = dateRange && !/\\today\b/.test(source.slice(dateRange.start, dateRange.end)) ? entry(dateRange) : null;
  return { title, authors, date };
}
