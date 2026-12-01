import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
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

describe("lib modules", () => {
  it("stay pure: no server import, no file system, no child processes, no network", async () => {
    // Importing this test file already loaded the modules without a project or
    // a configuration, which is the other half of the check.
    const forbidden = /from\s+"(?:[./]*server\.mjs|node:fs|node:fs\/promises|node:child_process|node:http|node:https|node:net)"/;
    for (const file of await libFiles()) {
      const source = await fs.readFile(file, "utf8");
      assert.doesNotMatch(source, forbidden, `${path.relative(appRoot, file)} imports something lib/ must not use`);
    }
  });

  it("import in one direction only", async () => {
    const edges = new Map();
    for (const file of await libFiles()) {
      const source = await fs.readFile(file, "utf8");
      const targets = [...source.matchAll(/from\s+"(\.[^"]+)"/g)].map((match) => path.resolve(path.dirname(file), match[1]));
      edges.set(file, targets);
    }
    const visiting = new Set();
    const done = new Set();
    const visit = (file, trail) => {
      if (done.has(file)) return;
      assert.ok(!visiting.has(file), `import cycle: ${[...trail, file].map((f) => path.relative(appRoot, f)).join(" -> ")}`);
      visiting.add(file);
      for (const target of edges.get(file) ?? []) visit(target, [...trail, file]);
      visiting.delete(file);
      done.add(file);
    };
    for (const file of edges.keys()) visit(file, []);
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
