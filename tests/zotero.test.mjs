import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import { apiOk, cleanupAll, commentOn, makeProject, startServer, stateDirectory, waitForRequest } from "./helpers.mjs";

// A stand-in for Better BibTeX's JSON-RPC endpoint in the Zotero desktop app.
// Like the real one, item.export fails as a whole when one key is unknown.
const LIBRARY = {
  hartwell2009urban: {
    search: { citekey: "hartwell2009urban", title: "Urban light and dawn song", creators: [{ lastName: "Hartwell", firstName: "A." }, { lastName: "Moss" }, { lastName: "Ito" }], year: "2009" },
    csl: { id: "hartwell2009urban", "citation-key": "hartwell2009urban", title: "Urban light and dawn song", author: [{ family: "Hartwell", given: "A." }, { family: "Moss" }, { family: "Ito" }], issued: { "date-parts": [[2009]] }, "container-title": "Ibis", abstract: "Blackbirds near street lights   sang earlier.\nThe effect was small." },
  },
  okafor2015light: {
    search: { citekey: "okafor2015light", title: "Light, noise and song", creators: [{ lastName: "Okafor" }], year: "2015" },
    csl: { id: "okafor2015light", title: "Light, noise and song", author: [{ family: "Okafor" }], issued: { "date-parts": [[2015]] }, abstract: "Noise, not light, predicted song onset." },
  },
};

function startMockBetterBibtex() {
  const calls = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const { method, params, id } = JSON.parse(body);
      calls.push({ path: request.url, method, params });
      const reply = (value) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...value }));
      };
      if (request.url !== "/better-bibtex/json-rpc") return reply({ error: { code: -32601, message: "no endpoint" } });
      if (method === "api.ready") return reply({ result: { zotero: "7.0.11", betterbibtex: "7.0.5" } });
      if (method === "item.search") {
        const term = String(params[0]).toLowerCase();
        return reply({ result: Object.values(LIBRARY).map((item) => item.search).filter((item) => `${item.title} ${item.citekey}`.toLowerCase().includes(term)) });
      }
      if (method === "item.citationkey") {
        const known = { HART2009: "hartwell2009urban", OKAF2015: "okafor2015light" };
        return reply({ result: Object.fromEntries(params[0].filter((key) => known[key]).map((key) => [key, known[key]])) });
      }
      if (method === "item.export") {
        const [keys, translator] = params;
        if (translator !== "Better CSL JSON") return reply({ error: { code: 1, message: "unknown translator" } });
        if (keys.some((key) => !LIBRARY[key])) return reply({ error: { code: 1, message: "citekey not found" } });
        return reply({ result: JSON.stringify(keys.map((key) => LIBRARY[key].csl)) });
      }
      return reply({ error: { code: -32601, message: "Method not found" } });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, calls, close: () => new Promise((done) => server.close(done)) })));
}

const MAIN = String.raw`\documentclass{article}
\begin{document}
Street lights make birds sing early \citep{hartwell2009urban, okafor2015light, missing2020}.

A paragraph without citations.
\end{document}
`;

describe("Zotero", () => {
  let zotero;
  let project;
  let server;

  before(async () => {
    zotero = await startMockBetterBibtex();
    project = await makeProject({ files: { "main.tex": MAIN }, config: { zotero: { port: zotero.port } }, fakeAgent: true });
    server = await startServer(project.root);
  });
  after(async () => {
    await zotero.close();
    await cleanupAll();
  });

  it("reports that Zotero with Better BibTeX is available", async () => {
    const status = await apiOk(server, "/api/zotero/status?fresh=1");
    assert.deepEqual(status, { enabled: true, available: true, zotero: "7.0.11", betterBibtex: "7.0.5" });
  });

  it("searches the library and labels authors the way a citation does", async () => {
    const { items } = await apiOk(server, "/api/zotero/search?q=light");
    assert.deepEqual(items, [
      { key: "hartwell2009urban", title: "Urban light and dawn song", authors: "Hartwell et al.", year: "2009" },
      { key: "okafor2015light", title: "Light, noise and song", authors: "Okafor", year: "2015" },
    ]);
    assert.deepEqual((await apiOk(server, "/api/zotero/search?q=")).items, []);
  });

  it("gives the agent the cited works' abstracts, skipping keys Zotero does not know", async () => {
    const created = await commentOn(server, "main.tex", "Street lights make birds sing early", "Tighten this.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    const task = JSON.parse(await fs.readFile(path.join(project.root, stateDirectory, "runs", created.id, "TASK.json"), "utf8"));
    assert.deepEqual(task.citedSources, [
      { key: "hartwell2009urban", title: "Urban light and dawn song", authors: "Hartwell et al.", year: "2009", venue: "Ibis", abstract: "Blackbirds near street lights sang earlier. The effect was small." },
      { key: "okafor2015light", title: "Light, noise and song", authors: "Okafor", year: "2015", venue: "", abstract: "Noise, not light, predicted song onset." },
    ]);
    // The whole export failed on the unknown key, so each key was asked alone.
    const exports = zotero.calls.filter((call) => call.method === "item.export").map((call) => call.params[0]);
    assert.deepEqual(exports, [["hartwell2009urban", "okafor2015light", "missing2020"], ["hartwell2009urban"], ["okafor2015light"], ["missing2020"]]);
  });

  it("sends no cited sources for a passage without citations", async () => {
    const created = await commentOn(server, "main.tex", "A paragraph without citations.", "Tighten this.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    const task = JSON.parse(await fs.readFile(path.join(project.root, stateDirectory, "runs", created.id, "TASK.json"), "utf8"));
    assert.equal(task.citedSources, null);
  });

  it("marks cited keys missing from the .bib file that Zotero has", async () => {
    const document = await apiOk(server, "/api/document?path=main.tex");
    assert.deepEqual(document.references.unresolved, [
      { type: "citation", key: "hartwell2009urban", inZotero: true },
      { type: "citation", key: "okafor2015light", inZotero: true },
      { type: "citation", key: "missing2020" },
    ]);
  });
});

describe("Zotero when it is not running", () => {
  it("says so instead of failing, and the agent still runs", async () => {
    // A port nothing listens on: open a server, note its port, close it.
    const closed = http.createServer();
    const port = await new Promise((resolve) => closed.listen(0, "127.0.0.1", () => resolve(closed.address().port)));
    await new Promise((resolve) => closed.close(resolve));
    const project = await makeProject({ files: { "main.tex": MAIN }, config: { zotero: { port } }, fakeAgent: true });
    const server = await startServer(project.root);
    const status = await apiOk(server, "/api/zotero/status?fresh=1");
    assert.equal(status.available, false);
    assert.match(status.message, /Start Zotero with the Better BibTeX plugin/);
    assert.deepEqual((await apiOk(server, "/api/zotero/search?q=light")).items, []);
    const created = await commentOn(server, "main.tex", "Street lights make birds sing early", "Tighten this.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    await cleanupAll();
  });

  it("can be switched off in the project file", async () => {
    const project = await makeProject({ files: { "main.tex": MAIN }, config: { zotero: { enabled: false } } });
    const server = await startServer(project.root);
    assert.deepEqual(await apiOk(server, "/api/zotero/status"), { enabled: false, available: false });
    await cleanupAll();
  });
});

// A Word file whose paragraph cites two works with Zotero's Word plugin. The
// document stores Okafor's abstract but not Hartwell's.
function wordWithZoteroCitations() {
  const citation = {
    citationID: "c1",
    properties: { formattedCitation: "(Hartwell et al., 2009; Okafor, 2015)" },
    citationItems: [
      { id: 1, uris: ["http://zotero.org/users/local/ab12CD34/items/HART2009"], itemData: { id: 1, type: "article-journal", title: "Urban light and dawn song", author: [{ family: "Hartwell" }, { family: "Moss" }, { family: "Ito" }], issued: { "date-parts": [["2009"]] } } },
      { id: 2, uris: ["http://zotero.org/users/local/ab12CD34/items/OKAF2015"], itemData: { id: 2, type: "article-journal", title: "Light, noise and song", author: [{ family: "Okafor" }], issued: { "date-parts": [["2015"]] }, abstract: "Stored in the document." } },
    ],
  };
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const run = (inner) => `<w:r>${inner}</w:r>`;
  const field = [
    run('<w:fldChar w:fldCharType="begin"/>'),
    run(`<w:instrText xml:space="preserve"> ADDIN ZOTERO_ITEM CSL_CITATION ${escape(JSON.stringify(citation))} </w:instrText>`),
    run('<w:fldChar w:fldCharType="separate"/>'),
    run("<w:t>(Hartwell et al., 2009; Okafor, 2015)</w:t>"),
    run('<w:fldChar w:fldCharType="end"/>'),
  ].join("");
  const body = `<w:p>${run('<w:t xml:space="preserve">Street lights make birds sing early </w:t>')}${field}${run("<w:t>.</w:t>")}</w:p><w:p>${run("<w:t>No citations here.</w:t>")}</w:p>`;
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  return Buffer.from(zipSync({
    "[Content_Types].xml": strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "_rels/.rels": strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    "word/document.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>${body}<w:sectPr/></w:body></w:document>`),
  }));
}

describe("Zotero citations in a Word file", () => {
  let zotero;
  let project;
  let server;
  const taskOf = async (id) => JSON.parse(await fs.readFile(path.join(project.root, stateDirectory, "runs", id, "TASK.json"), "utf8"));

  before(async () => {
    zotero = await startMockBetterBibtex();
    project = await makeProject({ files: { "paper.docx": wordWithZoteroCitations() }, setupArgs: ["--main", "paper.docx"], config: { zotero: { port: zotero.port } }, fakeAgent: true });
    server = await startServer(project.root);
  });
  after(async () => {
    await zotero.close();
    await cleanupAll();
  });

  it("gives the agent the cited works, with abstracts from the document or else from the library", async () => {
    const created = await commentOn(server, "paper.docx", "Street lights make birds sing early", "Tighten this.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    assert.deepEqual((await taskOf(created.id)).citedSources, [
      { key: "hartwell2009urban", title: "Urban light and dawn song", authors: "Hartwell et al.", year: "2009", venue: "Ibis", abstract: "Blackbirds near street lights sang earlier. The effect was small." },
      { key: "okafor2015light", title: "Light, noise and song", authors: "Okafor", year: "2015", venue: "", abstract: "Stored in the document." },
    ]);
    const asked = zotero.calls.filter((call) => call.method === "item.citationkey").map((call) => call.params[0]);
    assert.deepEqual(asked, [["HART2009", "OKAF2015"]]);
    const exported = zotero.calls.filter((call) => call.method === "item.export").map((call) => call.params[0]);
    assert.deepEqual(exported, [["hartwell2009urban"]], "only the item without a stored abstract is exported");
  });

  it("gives none for a paragraph without citations", async () => {
    const created = await commentOn(server, "paper.docx", "No citations here.", "Tighten this.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    assert.equal((await taskOf(created.id)).citedSources, null);
  });
});
