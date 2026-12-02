import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { docxFormat, readDocx } from "../lib/documents/docx.mjs";
import { blocksOf, formatFor } from "../lib/documents/index.mjs";
import { parseDocumentXml } from "../lib/docx/paragraphs.mjs";
import { applyTextAsRevisions } from "../lib/docx/revisions.mjs";
import { itemKeyFromUri, zoteroCitations } from "../lib/docx/zotero-fields.mjs";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function documentXml(body) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}<w:sectPr/></w:body></w:document>`;
}

export function makeDocx(body, { part = "word/document.xml" } = {}) {
  return zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${part}"/></Relationships>`),
    [part]: strToU8(documentXml(body)),
  });
}

const p = (inner, pPr = "") => `<w:p>${pPr}${inner}</w:p>`;
const r = (text, rPr = "") => `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const BOLD = "<w:rPr><w:b/></w:rPr>";
const ins = (inner, id = 90) => `<w:ins w:id="${id}" w:author="Ann" w:date="2026-01-01T00:00:00Z">${inner}</w:ins>`;
const del = (text, id = 91) => `<w:del w:id="${id}" w:author="Ann" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>${text}</w:delText></w:r></w:del>`;
const options = { author: "Paper Pal", date: new Date("2026-12-01T12:00:00Z") };

describe("Word reading", () => {
  it("reads paragraphs, table cells, tabs and line breaks, with inserted text in and deleted text out", () => {
    const body = [
      p(r("Title"), `<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>`),
      p(`${r("Tab")}<w:r><w:tab/></w:r>${r("and")}<w:r><w:br/></w:r>${r("break")}`),
      p(""),
      `<w:tbl><w:tr><w:tc>${p(r("Cell &amp; more"))}</w:tc></w:tr></w:tbl>`,
      p(`${r("Kept ")}${ins(r("added "))}${del("gone ")}${r("end.")}`),
    ].join("");
    const { text, paragraphs } = parseDocumentXml(documentXml(body));
    assert.equal(text, "Title\nTab\tand break\n\nCell & more\nKept added end.");
    assert.equal(paragraphs[0].style, "Heading1");
    assert.deepEqual(paragraphs.map((paragraph) => paragraph.locked), [[], [], [], [], []]);
  });

  it("shows fields, links and objects but locks them", () => {
    const field = `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r("7")}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const link = `<w:hyperlink r:id="rId9">${r("site")}</w:hyperlink>`;
    const picture = "<w:r><w:drawing><wp:inline xmlns:wp=\"x\"><w:p><w:r><w:t>inside a text box</w:t></w:r></w:p></wp:inline></w:drawing></w:r>";
    const { text, paragraphs } = parseDocumentXml(documentXml(p(`${r("Page ")}${field}${r(" see ")}${link}${r(" ")}${picture}`)));
    assert.equal(text, "Page 7 see site ￼");
    assert.deepEqual(paragraphs[0].locked, [[5, 6], [11, 15], [16, 17]]);
    assert.equal(paragraphs.length, 1, "the text box paragraph is part of the picture, not a paragraph of its own");
  });

  it("keeps Word comments out of the text and in the file", () => {
    const commented = `<w:commentRangeStart w:id="3"/>${r("noted")}<w:commentRangeEnd w:id="3"/><w:r><w:commentReference w:id="3"/></w:r>`;
    const xml = documentXml(p(`${r("Some ")}${commented}${r(" text.")}`));
    assert.equal(parseDocumentXml(xml).text, "Some noted text.");
    const out = applyTextAsRevisions(xml, "Some noted words.", options);
    assert.equal(parseDocumentXml(out).text, "Some noted words.");
    for (const mark of ['<w:commentRangeStart w:id="3"/>', '<w:commentRangeEnd w:id="3"/>', '<w:commentReference w:id="3"/>']) assert.ok(out.includes(mark), mark);
  });

  it("collects field instructions over split runs, nested fields and simple fields", () => {
    const begin = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>';
    const separate = '<w:r><w:fldChar w:fldCharType="separate"/></w:r>';
    const end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
    const instr = (text) => `<w:r><w:instrText xml:space="preserve">${text}</w:instrText></w:r>`;
    const body = p(`${begin}${instr(" ADDIN ZOTERO_ITEM ")}${instr("CSL_CITATION {&quot;a&quot;:1} ")}${separate}${r("(A, 2001)")}${end}${r(" and ")}${begin}${instr("REF x ")}${begin}${instr("PAGE")}${separate}${r("3")}${end}${separate}${r("x")}${end}<w:fldSimple w:instr=" SEQ Figure "><w:r><w:t>1</w:t></w:r></w:fldSimple>`);
    assert.deepEqual(parseDocumentXml(documentXml(body)).paragraphs[0].fields, ['ADDIN ZOTERO_ITEM CSL_CITATION {"a":1}', "PAGE", "REF x", "SEQ Figure"]);
  });

  it("reads Zotero citations from field instructions, each item once", () => {
    const field = (items) => `ADDIN ZOTERO_ITEM CSL_CITATION ${JSON.stringify({ citationID: "c", citationItems: items })}`;
    const hartwell = { uris: ["http://zotero.org/users/local/ab12CD34/items/HART2009"], itemData: { title: "Urban light" } };
    const group = { uris: ["http://zotero.org/groups/77/items/GRP00001"] };
    const citations = zoteroCitations([field([hartwell, group]), "PAGE", field([hartwell]), "ADDIN ZOTERO_ITEM CSL_CITATION {broken"]);
    assert.deepEqual(citations, [
      { uri: hartwell.uris[0], itemKey: "HART2009", data: { title: "Urban light" } },
      { uri: group.uris[0], itemKey: null, data: null },
    ]);
    assert.equal(itemKeyFromUri("http://zotero.org/users/12345/items/ABCD1234"), "ABCD1234");
  });

  it("finds the main part through the package relationships", () => {
    const bytes = makeDocx(p(r("Elsewhere")), { part: "word/main.xml" });
    assert.equal(docxFormat.decode(bytes), "Elsewhere");
  });

  it("refuses bytes that are not a Word package, in words a person can act on", () => {
    assert.throws(() => docxFormat.decode(Buffer.from("not a zip")), /not a readable Word document/);
  });

  it("is picked for .docx and makes one block per non-empty paragraph, tiling the text", () => {
    assert.equal(formatFor("Paper.DOCX").id, "docx");
    const text = "First\n\nSecond one\nThird";
    const blocks = blocksOf("paper.docx", text);
    assert.deepEqual(blocks.map((block) => [block.start, block.end, block.raw, block.index]), [[0, 5, "First", 0], [7, 17, "Second one", 1], [18, 23, "Third", 2]]);
    for (const block of blocks) assert.equal(text.slice(block.start, block.end), block.raw);
  });

  it("renders one display character per text character", () => {
    const rendered = docxFormat.render("a b￼");
    assert.equal(rendered.display, "a\nb□");
    assert.deepEqual(rendered.displayStarts, [0, 1, 2, 3]);
    assert.deepEqual(rendered.displayEnds, [1, 2, 3, 4]);
  });
});

describe("Word writing", () => {
  const twoParagraphs = documentXml(p(r("The cat sat on the mat.")) + p(r("Untouched paragraph.")));

  it("writes a word change as a tracked deletion and insertion, and nothing else", () => {
    const out = applyTextAsRevisions(twoParagraphs, "The dog sat on the mat.\nUntouched paragraph.", options);
    assert.equal(parseDocumentXml(out).text, "The dog sat on the mat.\nUntouched paragraph.");
    assert.match(out, /<w:del w:id="\d+" w:author="Paper Pal" w:date="2026-12-01T12:00:00Z"><w:r><w:delText xml:space="preserve">cat<\/w:delText><\/w:r><\/w:del>/);
    assert.match(out, /<w:ins w:id="\d+" w:author="Paper Pal" w:date="2026-12-01T12:00:00Z"><w:r><w:t xml:space="preserve">dog<\/w:t><\/w:r><\/w:ins>/);
    assert.ok(out.includes(p(r("Untouched paragraph."))), "the other paragraph is byte for byte the same");
  });

  it("gives inserted text the formatting of the text before it", () => {
    const xml = documentXml(p(`${r("Bold start", BOLD)}${r(" plain end.")}`));
    // "start" becomes "opening": the new word follows "Bold ", which is bold.
    const out = applyTextAsRevisions(xml, "Bold opening plain end.", options);
    assert.match(out, /<w:ins [^>]*><w:r><w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">opening<\/w:t><\/w:r><\/w:ins>/);
    assert.equal(parseDocumentXml(out).text, "Bold opening plain end.");
    // After the plain space, an inserted word is plain.
    assert.match(applyTextAsRevisions(xml, "Bold start more plain end.", options), /<w:ins [^>]*><w:r><w:t xml:space="preserve">more <\/w:t><\/w:r><\/w:ins>/);
  });

  it("removes text that was itself a tracked insertion instead of marking it deleted", () => {
    const xml = documentXml(p(`${r("Keep ")}${ins(r("drop this "))}${r("tail.")}`));
    const out = applyTextAsRevisions(xml, "Keep tail.", options);
    assert.equal(parseDocumentXml(out).text, "Keep tail.");
    assert.doesNotMatch(out, /<w:del /);
    assert.doesNotMatch(out, /drop this/);
  });

  it("keeps a comment mark when removing tracked-inserted text around it", () => {
    const xml = documentXml(p(`${r("Keep ")}${ins('<w:r><w:t xml:space="preserve">drop</w:t><w:commentReference w:id="4"/></w:r>')}${r(" tail.")}`));
    const out = applyTextAsRevisions(xml, "Keep  tail.", options);
    assert.equal(parseDocumentXml(out).text, "Keep  tail.");
    assert.ok(out.includes('<w:commentReference w:id="4"/>'));
  });

  it("keeps existing deletions and gives every revision its own id", () => {
    const xml = documentXml(p(`${r("Alpha ")}${del("old ", 5)}${r("beta.")}`));
    const out = applyTextAsRevisions(xml, "Alpha gamma.", options);
    assert.match(out, /<w:delText>old <\/w:delText>/);
    const ids = [...out.matchAll(/<w:(?:ins|del) w:id="(\d+)"/g)].map((match) => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    const added = [...out.matchAll(/<w:(?:ins|del) w:id="(\d+)" w:author="Paper Pal"/g)].map((match) => Number(match[1]));
    assert.ok(added.length >= 2 && added.every((id) => id > 5), "new ids start above the file's highest id");
  });

  it("can edit a paragraph again after its first tracked change", () => {
    const once = applyTextAsRevisions(twoParagraphs, "The dog sat on the mat.\nUntouched paragraph.", options);
    const twice = applyTextAsRevisions(once, "The dog sat on a rug.\nUntouched paragraph.", options);
    assert.equal(parseDocumentXml(twice).text, "The dog sat on a rug.\nUntouched paragraph.");
  });

  it("refuses edits that touch locked content, add paragraphs or add objects", () => {
    const xml = documentXml(p(`${r("See ")}<w:hyperlink r:id="rId9">${r("site")}</w:hyperlink>${r(" now.")}`));
    assert.throws(() => applyTextAsRevisions(xml, "See page now.", options), /field, link, equation or object/);
    assert.equal(parseDocumentXml(applyTextAsRevisions(xml, "See site today.", options)).text, "See site today.");
    assert.throws(() => applyTextAsRevisions(twoParagraphs, "A\nB\nC", options), /Adding or removing paragraphs/);
    assert.throws(() => applyTextAsRevisions(twoParagraphs, "The ￼.\nUntouched paragraph.", options), /object placeholder/);
  });

  it("records changes as whole words, also when two changes fall in one word", () => {
    const xml = documentXml(p(r("they are sparse today")));
    const out = applyTextAsRevisions(xml, "they are dense today", options);
    assert.match(out, /<w:delText xml:space="preserve">sparse<\/w:delText>/);
    assert.match(out, /<w:t xml:space="preserve">dense<\/w:t><\/w:r><\/w:ins>/);
    const twice = applyTextAsRevisions(documentXml(p(r("abcdef ghi"))), "aXcdYf ghi", options);
    assert.equal(parseDocumentXml(twice).text, "aXcdYf ghi");
    assert.match(twice, /<w:delText xml:space="preserve">abcdef<\/w:delText>/);
  });

  it("writes tabs and line breaks as Word elements", () => {
    const out = applyTextAsRevisions(documentXml(p(r("a b"))), "a\tb c", options);
    assert.match(out, /<w:tab\/>/);
    assert.match(out, /<w:br\/>/);
    assert.equal(parseDocumentXml(out).text, "a\tb c");
  });

  it("encodes through the package: other parts are unchanged and the result reads back", () => {
    const bytes = makeDocx(p(r("One two three.")));
    const next = docxFormat.encode("One 2 three.", bytes);
    assert.equal(docxFormat.decode(next), "One 2 three.");
    const before = unzipSync(bytes);
    const after = unzipSync(next);
    assert.deepEqual(Object.keys(after), Object.keys(before));
    assert.deepEqual(after["_rels/.rels"], before["_rels/.rels"]);
    assert.equal(readDocx(next).part, "word/document.xml");
    assert.throws(() => docxFormat.encode("x", null), /edits existing Word files only/);
  });
});
