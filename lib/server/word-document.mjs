// A Word manuscript as the page sees it: the same payload shape as a LaTeX
// document (lib/server/document.mjs), built from the paragraphs of the .docx.
// Blocks keep kind "paragraph" (the kind the format's blocks() gives, which the
// save path compares against); a heading paragraph also carries
// `headingLevel` from its Word style, which the page uses for the outline.

import { promises as fs } from "node:fs";
import { readDocx } from "../documents/docx.mjs";
import { blocksOf, checkSource, renderOf } from "../documents/index.mjs";
import { headingLevel } from "../docx/paragraphs.mjs";
import { selectionAnchorBlock } from "../latex/blocks.mjs";
import { sha } from "../util.mjs";
import { config, resolveDocument } from "./context.mjs";
import { readState, rememberSource } from "./storage.mjs";

export async function wordDocumentPayload(relativePath, bytes) {
  const checked = checkSource(relativePath, bytes);
  const { text: source, paragraphs } = checked.valid ? readDocx(bytes) : { text: "", paragraphs: [] };
  // Comments made on this text name its etag; keep it to map them later.
  rememberSource(source);
  const stat = await fs.stat(resolveDocument(relativePath));
  const state = await readState();
  const selections = state.selections.filter((item) => item.path === relativePath && ["accepted", "human"].includes(item.status));
  const paragraphStates = state.paragraphs[relativePath] || {};
  const approvedByDefault = config.approvedDocuments.includes(relativePath);
  const parsedBlocks = blocksOf(relativePath, source);
  const anchorIds = new Map(selections.map((item) => [item, selectionAnchorBlock(item, parsedBlocks)?.id]));
  // Paragraph number of each block: paragraphs are the lines of the text.
  const lineStarts = [0];
  for (let index = source.indexOf("\n"); index !== -1; index = source.indexOf("\n", index + 1)) lineStarts.push(index + 1);
  const paragraphAt = (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return paragraphs[low];
  };
  const ranges = (block, status) => selections
    .filter((item) => item.status === status && anchorIds.get(item) === block.id)
    .map((item) => ({ id: item.id, start: item.start, end: item.end, quote: item.quote }));
  const blocks = parsedBlocks.map((block) => {
    const level = headingLevel(paragraphAt(block.start)?.style);
    return {
      ...block,
      ...renderOf(relativePath, block.raw, block.kind),
      ...(level ? { headingLevel: level } : {}),
      semantic: null,
      trackedChanges: [],
      editable: checked.valid,
      status: paragraphStates[block.id]?.status || (approvedByDefault ? "accepted" : "draft"),
      acceptedRanges: ranges(block, "accepted"),
      humanRanges: ranges(block, "human"),
    };
  });
  return {
    path: relativePath,
    format: "docx",
    etag: sha(source),
    modifiedAt: stat.mtime.toISOString(),
    source,
    encoding: checked.valid ? { valid: true } : { valid: false, reason: checked.reason, message: checked.message },
    readOnly: !checked.valid,
    approvedByDefault,
    blocks,
    mathMacros: {},
    frontMatter: null,
    references: { labels: [], citations: [], usedCitationKeys: [], usedLabelKeys: [], unresolved: [] },
  };
}
