import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import { createIndex, passagesOf, search } from "../lib/search.mjs";
import { apiOk, cleanupAll, commentOn, makeProject, startServer, stateDirectory, waitForRequest } from "./helpers.mjs";

// A minimal PDF with one text line per entry on each page, in Helvetica.
function simplePdf(pages) {
  const escape = (text) => text.replace(/[\\()]/g, (character) => `\\${character}`);
  const objects = [];
  const add = (body) => objects.push(body) && objects.length;
  const catalog = add("");
  const pageTree = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = pages.map((lines) => {
    const stream = `BT /F1 11 Tf 14 TL 72 720 Td ${lines.map((line) => `(${escape(line)}) Tj T*`).join(" ")} ET`;
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    return add(`<< /Type /Page /Parent ${pageTree} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`);
  });
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pageTree} 0 R >>`;
  objects[pageTree - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

// A Word file with one paragraph per entry.
function simpleDocx(paragraphs) {
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const body = paragraphs.map((text) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`).join("");
  return Buffer.from(zipSync({
    "[Content_Types].xml": strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "_rels/.rels": strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    "word/document.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>${body}<w:sectPr/></w:body></w:document>`),
  }));
}

describe("passages and keyword search", () => {
  it("packs paragraphs into passages, joins hyphenated words and keeps page numbers", () => {
    const passages = passagesOf(["First para-\ngraph here.\n\nSecond one.", "Page two."], { maxChars: 40 });
    assert.deepEqual(passages, [
      { page: 1, text: "First paragraph here. Second one." },
      { page: 2, text: "Page two." },
    ]);
  });

  it("cuts a long paragraph at sentence ends", () => {
    const passages = passagesOf("One two three. Four five six. Seven eight nine.", { maxChars: 30 });
    assert.deepEqual(passages.map((passage) => passage.text), ["One two three. Four five six.", "Seven eight nine."]);
    assert.ok(passagesOf("x".repeat(95), { maxChars: 30 }).every((passage) => passage.text.length <= 30));
  });

  it("ranks the passage that shares the rarer words first and leaves out unrelated ones", () => {
    const index = createIndex([
      { id: "a", text: "The project trains a machine learning potential on DFT data." },
      { id: "b", text: "Broader impacts: the project trains students and releases software." },
      { id: "c", text: "Budget justification for travel." },
    ]);
    const hits = search(index, "How does the potential use DFT data?");
    assert.deepEqual(hits.map((hit) => hit.id), ["a"]);
    assert.deepEqual(search(index, "the and of"), []);
  });
});

const MAIN = String.raw`\documentclass{article}
\begin{document}
Our team will train a machine learning potential and release it to the community.

The budget covers two students.
\end{document}
`;

describe("project brief", () => {
  let project;
  let server;

  before(async () => {
    project = await makeProject({
      files: {
        "main.tex": MAIN,
        "brief/call/solicitation.pdf": simplePdf([
          ["Program Solicitation 99-123", "Deadline: March 3."],
          ["Review criteria", "Broader impacts: describe community software release and student training."],
        ]),
        "brief/work/notes.md": "# Notes\n\nOur MACE potential reached 2 meV/atom error on the benchmark.\n\nUnrelated: coffee machine schedule.",
        "brief/work/old-proposal.tex": "An earlier proposal about community software.\n",
        "brief/work/broken.pdf": "not a pdf",
        "brief/work/earlier-proposal.docx": simpleDocx(["Results from prior support", "The earlier award trained forty undergraduate students in simulation."]),
      },
      fakeAgent: true,
    });
    server = await startServer(project.root);
  });
  after(cleanupAll);

  it("lists the brief's files with their pages, and reports a file it cannot read", async () => {
    const brief = await apiOk(server, "/api/brief");
    assert.deepEqual(brief.roots, [{ role: "call", path: "brief/call" }, { role: "work", path: "brief/work" }]);
    const byPath = Object.fromEntries(brief.files.map((file) => [file.path, file]));
    assert.deepEqual(Object.keys(byPath).sort(), ["brief/call/solicitation.pdf", "brief/work/broken.pdf", "brief/work/earlier-proposal.docx", "brief/work/notes.md", "brief/work/old-proposal.tex"]);
    assert.equal(byPath["brief/call/solicitation.pdf"].role, "call");
    assert.equal(byPath["brief/call/solicitation.pdf"].pages, 2);
    assert.equal(byPath["brief/call/solicitation.pdf"].error, null);
    assert.match(byPath["brief/work/broken.pdf"].error, /could not be read as a PDF/);
    assert.equal(byPath["brief/work/earlier-proposal.docx"].error, null);
    assert.ok(byPath["brief/work/earlier-proposal.docx"].characters > 50);
  });

  it("keeps brief files out of the manuscript's document list", async () => {
    const { documents } = await apiOk(server, "/api/bootstrap");
    assert.ok(documents.some((document) => document.path === "main.tex"));
    assert.ok(!documents.some((document) => document.path.startsWith("brief/")));
  });

  it("gives the agent the passages of the call and of the author's work that match the comment", async () => {
    const created = await commentOn(server, "main.tex", "release it to the community", "Tie this to the broader impacts criterion and our potential's benchmark error.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    const run = path.join(project.root, stateDirectory, "runs", created.id);
    const task = JSON.parse(await fs.readFile(path.join(run, "TASK.json"), "utf8"));
    assert.equal(task.brief.call.length, 1);
    assert.equal(task.brief.call[0].file, "brief/call/solicitation.pdf");
    assert.equal(task.brief.call[0].page, 2);
    assert.match(task.brief.call[0].text, /Broader impacts: describe community software release/);
    assert.equal(task.brief.work[0].file, "brief/work/notes.md");
    assert.match(task.brief.work[0].text, /2 meV\/atom/);
    // The comment mentions neither students nor prior support.
    assert.ok(!task.brief.work.some((passage) => passage.file.endsWith(".docx")));
  });
});

describe("project without a brief", () => {
  it("sends no brief and lists no files", async () => {
    const project = await makeProject({ files: { "main.tex": MAIN }, fakeAgent: true });
    const server = await startServer(project.root);
    assert.deepEqual((await apiOk(server, "/api/brief")).files, []);
    const created = await commentOn(server, "main.tex", "The budget covers two students.", "Tighten this.");
    await apiOk(server, "/api/request/process", { method: "POST", body: { id: created.id } });
    await waitForRequest(server, created.id, (request) => request.status === "proposed", "proposal");
    const task = JSON.parse(await fs.readFile(path.join(project.root, stateDirectory, "runs", created.id, "TASK.json"), "utf8"));
    assert.equal(task.brief, null);
    await cleanupAll();
  });

  it("refuses a brief path outside the project", async () => {
    const project = await makeProject({ files: { "main.tex": MAIN }, config: { brief: { work: ["../elsewhere"] } } });
    await assert.rejects(startServer(project.root), /brief\.work\[\] must stay inside the configured project/);
    await cleanupAll();
  });
});
