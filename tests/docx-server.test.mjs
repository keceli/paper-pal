import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import { docxFormat } from "../lib/documents/docx.mjs";
import { api, apiOk, cleanupAll, commentOn, getDocument, makeProject, saveBlock, startServer, waitForRequest } from "./helpers.mjs";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const run = (text, rPr = "") => `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const paragraph = (inner, style = null) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}${inner}</w:p>`;

function wordFile(paragraphs) {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${paragraphs.join("")}<w:sectPr/></w:body></w:document>`;
  return Buffer.from(zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/document.xml": strToU8(document),
  }));
}

const original = wordFile([
  paragraph(run("A Study of Sparse Things"), "Heading1"),
  paragraph(`${run("We use a ")}${run("simple threshold", "<w:rPr><w:b/></w:rPr>")}${run(" on every input.")}`),
  paragraph(`${run("See ")}<w:hyperlink r:id="rId9">${run("the site")}</w:hyperlink>${run(" for data.")}`),
]);

describe("a Word manuscript", () => {
  let project;
  let server;
  const file = () => path.join(project.root, "paper.docx");

  before(async () => {
    project = await makeProject({ files: { "paper.docx": original }, setupArgs: ["--main", "paper.docx"], fakeAgent: true });
    server = await startServer(project.root);
  });
  after(cleanupAll);

  it("is set up without LaTeX and listed with its paragraphs as blocks", async () => {
    assert.equal(project.config.defaultDocument, "paper.docx");
    assert.equal(project.config.latex.enabled, false);
    const { documents, latex, projectLabel } = await apiOk(server, "/api/bootstrap");
    assert.ok(documents.some((item) => item.path === "paper.docx"));
    assert.equal(latex.enabled, false);
    assert.equal(projectLabel, "Local Word document");
    const document = await getDocument(server, "paper.docx");
    assert.equal(document.readOnly, false);
    assert.deepEqual(document.blocks.map((block) => block.display), ["A Study of Sparse Things", "We use a simple threshold on every input.", "See the site for data."]);
    assert.equal(document.blocks[0].headingLevel, 1);
  });

  it("writes an accepted proposal as a tracked change, and Undo restores the exact file", async () => {
    const created = await commentOn(server, "paper.docx", "simple threshold", "Make this louder.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    assert.deepEqual(await fs.readFile(file()), original, "nothing is written before the author accepts");

    await apiOk(server, "/api/request/accept", { method: "POST", body: { id: created.id } });
    const written = await fs.readFile(file());
    assert.equal(docxFormat.decode(written), "A Study of Sparse Things\nWe use a SIMPLE THRESHOLD on every input.\nSee the site for data.");
    const xml = written.toString("latin1");
    assert.ok(written.length > 0 && !xml.includes("SIMPLE THRESHOLD"), "the document part is compressed");

    const undone = await apiOk(server, "/api/undo", { method: "POST" });
    assert.equal(undone.undone.kind, "accept-proposal");
    assert.deepEqual(await fs.readFile(file()), original, "Undo puts back the file byte for byte");
  });

  it("saves a direct edit of a paragraph", async () => {
    const document = await getDocument(server, "paper.docx");
    const block = document.blocks.find((item) => item.raw.startsWith("We use"));
    await saveBlock(server, document, block, "We use a simple threshold on each input.");
    assert.equal(docxFormat.decode(await fs.readFile(file())).split("\n")[1], "We use a simple threshold on each input.");
  });

  it("refuses an edit of a link with a message the author can act on", async () => {
    const document = await getDocument(server, "paper.docx");
    const block = document.blocks.find((item) => item.raw.startsWith("See"));
    const response = await api(server, "/api/save", {
      method: "POST",
      body: { path: "paper.docx", etag: document.etag, blockIndex: block.index, blockId: block.id, blockKind: block.kind, baseText: block.raw, text: "See our site for data." },
    });
    assert.equal(response.status, 400);
    assert.match(response.value.error, /field, link, equation or object/);
  });

  it("keeps versions with reasons, and restoring the first one puts back the original file exactly", async () => {
    const { versions } = await apiOk(server, "/api/versions?path=paper.docx");
    const reasons = versions.map((version) => version.reason);
    for (const reason of ["Accepted a proposal", "Undo", "Edited directly", "Before Paper Pal's first change"]) assert.ok(reasons.includes(reason), reason);
    const first = versions.find((version) => version.reason === "Before Paper Pal's first change");
    const compared = await apiOk(server, `/api/versions/compare?path=paper.docx&from=${encodeURIComponent(first.id)}&to=current`);
    assert.deepEqual(compared.passages, [{ line: 2, before: "We use a simple threshold on every input.", after: "We use a simple threshold on each input." }]);
    await apiOk(server, "/api/versions/restore", { method: "POST", body: { path: "paper.docx", id: first.id } });
    assert.deepEqual(await fs.readFile(file()), original);
  });
});
