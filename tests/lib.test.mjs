import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { blocksOf, decodeSource, encodeSource, formatFor, renderOf, supportedExtensions } from "../lib/documents/index.mjs";
import { parseBibEntries } from "../lib/latex/bib.mjs";
import { parseBlocks } from "../lib/latex/blocks.mjs";
import { renderTex } from "../lib/latex/display.mjs";
import { alignEdit, carriedOver } from "../lib/text-diff.mjs";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const libRoot = path.join(appRoot, "lib");
const samplePaper = path.join(appRoot, "examples", "sample-paper");

async function libFiles(directory = libRoot) {
  const found = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await libFiles(absolute));
    else if (entry.name.endsWith(".mjs")) found.push(absolute);
  }
  return found;
}

// Imports between files under lib/, as absolute paths.
async function importGraph() {
  const edges = new Map();
  for (const file of await libFiles()) {
    const source = await fs.readFile(file, "utf8");
    edges.set(file, [...source.matchAll(/from\s+"(\.[^"]+)"/g)].map((match) => path.resolve(path.dirname(file), match[1])));
  }
  return edges;
}

// Groups of files that import each other (strongly connected, size > 1).
function importCycles(edges) {
  let counter = 0;
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];
  const connect = (file) => {
    index.set(file, counter);
    low.set(file, counter);
    counter += 1;
    stack.push(file);
    onStack.add(file);
    for (const target of edges.get(file) ?? []) {
      if (!index.has(target)) {
        connect(target);
        low.set(file, Math.min(low.get(file), low.get(target)));
      } else if (onStack.has(target)) low.set(file, Math.min(low.get(file), index.get(target)));
    }
    if (low.get(file) !== index.get(file)) return;
    const group = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      group.push(path.relative(libRoot, member));
    } while (member !== file);
    if (group.length > 1) cycles.push(group.sort());
  };
  for (const file of edges.keys()) if (!index.has(file)) connect(file);
  return cycles;
}

const isServerModule = (file) => path.relative(libRoot, file).startsWith(`server${path.sep}`);

describe("lib modules", () => {
  it("outside lib/server/ stay pure: no file system, child processes, network or server code", async () => {
    // Importing this test file already loaded those modules without a project
    // or a configuration, which is the other half of the check.
    const forbidden = /from\s+"(?:[./]*server\.mjs|[./]*server\/[^"]*|node:fs|node:fs\/promises|node:child_process|node:http|node:https|node:net)"/;
    for (const file of (await libFiles()).filter((value) => !isServerModule(value))) {
      const source = await fs.readFile(file, "utf8");
      assert.doesNotMatch(source, forbidden, `${path.relative(appRoot, file)} imports something a pure lib/ module must not use`);
    }
  });

  it("never import server.mjs", async () => {
    for (const file of await libFiles()) {
      const source = await fs.readFile(file, "utf8");
      assert.doesNotMatch(source, /from\s+"[./]*server\.mjs"/, `${path.relative(appRoot, file)} imports server.mjs`);
    }
  });

  it("have no import cycles except the known feature group in lib/server/", async () => {
    // agent, chat, requests and structure call each other (a proposal starts
    // an agent run, a chat creates proposals, a structure plan creates
    // requests). docs/DESIGN.md tracks breaking this group up. Any other
    // cycle, or a wider group, fails here.
    const known = ["server/agent.mjs", "server/chat.mjs", "server/requests.mjs", "server/structure.mjs"].map((value) => value.split("/").join(path.sep));
    assert.deepEqual(importCycles(await importGraph()), [known]);
  });

  it("parseBlocks tiles every sample source: blocks in order, exact slices, only whitespace between", async () => {
    const files = [];
    const walk = async (directory) => {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(absolute);
        else if (entry.name.endsWith(".tex")) files.push(absolute);
      }
    };
    await walk(samplePaper);
    assert.ok(files.length > 0);
    for (const file of files) {
      const source = await fs.readFile(file, "utf8");
      const blocks = parseBlocks(source);
      let cursor = 0;
      for (const block of blocks) {
        assert.ok(block.start >= cursor, `${path.basename(file)}: block ${block.index} overlaps the previous one`);
        assert.equal(source.slice(cursor, block.start).trim(), "", `${path.basename(file)}: text lost before block ${block.index}`);
        assert.equal(block.raw, source.slice(block.start, block.end));
        cursor = block.end;
      }
      assert.equal(source.slice(cursor).trim(), "", `${path.basename(file)}: text lost after the last block`);
    }
  });

  it("display.mjs carries its own text-command table", () => {
    // The table used to be filled by server.mjs at start-up, so the module
    // rendered \textbf and \LaTeX wrongly when used on its own.
    const rendered = renderTex(String.raw`\textbf{bold} \LaTeX`);
    assert.equal(rendered.display, "bold LaTeX");
    assert.deepEqual(rendered.styles, [{ type: "strong", start: 0, end: 4 }]);
  });

  it("render, BibTeX and alignment work without a running server", () => {
    assert.equal(renderTex(String.raw`\emph{sparse} things`).display, "sparse things");
    const entries = parseBibEntries("@article{key1, title = {A Title}, year = 2020}");
    assert.equal(entries.length, 1);
    const oldText = "One two three.\nFour five six.\n";
    const newText = "One two three.\nFour 5 six.\n";
    const alignment = alignEdit(oldText, newText);
    assert.ok(carriedOver(alignment, 0, 15), "the unchanged first line is carried over");
    assert.ok(!carriedOver(alignment, 15, newText.length), "the edited line is not");
  });
});

describe("source formats", () => {
  it("pick a format by extension, case-insensitively, and none for other files", () => {
    for (const name of ["paper.tex", "sections/Intro.TEX", "notes.md", "refs.bib"]) assert.equal(formatFor(name)?.id, "latex", name);
    assert.equal(formatFor("figure.png"), null);
    assert.equal(formatFor("Makefile"), null);
    assert.deepEqual([...supportedExtensions()].sort(), [".bib", ".docx", ".md", ".tex"]);
  });

  it("refuse to parse a file no format handles", () => {
    assert.throws(() => blocksOf("figure.png", "x"), /No source format handles \.png/);
  });

  it("LaTeX: decode and encode are the identity on UTF-8 text, and blocks and render match lib/latex", () => {
    const text = "\\section{Intro}\nCafé text with \\emph{stress}.\n";
    assert.equal(decodeSource("a.tex", Buffer.from(text, "utf8")), text);
    assert.equal(encodeSource("a.tex", text, Buffer.from("old")), text);
    assert.deepEqual(blocksOf("a.tex", text), parseBlocks(text));
    assert.deepEqual(renderOf("a.tex", "\\emph{stress}", "paragraph"), renderTex("\\emph{stress}"));
  });
});
