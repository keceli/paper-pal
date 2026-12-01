// Writing a manuscript source file: the guarded write itself, then carrying
// the file's open comments over to the new text.

import { promises as fs } from "node:fs";
import { rebaseOpenAnchors } from "./anchors.mjs";
import { HttpError, resolveDocument } from "./context.mjs";
import { assertSourcesWritable, atomicWrite, fileSignature, recentWrites, rememberSource, sourceSignatures } from "./storage.mjs";

// `previous` is the text the caller changed and `edit` the range it replaced
// ({ start, end } in `previous`, `replacementEnd` in `text`), when known. The
// open comments in the file are moved with the edit before this returns;
// `exceptIds` are comments the caller rewrites itself (the one being accepted).
export async function writeSource(relativePath, text, { previous = null, edit = null, exceptIds = [], previousBlocks = null, blocks = null } = {}) {
  const absolutePath = resolveDocument(relativePath);
  await assertSourcesWritable([relativePath]);
  // A lone surrogate (a selection that split an emoji) would be written as U+FFFD.
  if (typeof text !== "string" || !text.isWellFormed()) {
    throw new HttpError(422, "The new text contains half of a character pair (for example a split emoji), so it was not saved. Reload the document and try again.");
  }
  const before = typeof previous === "string" ? previous : await fs.readFile(absolutePath, "utf8").catch(() => null);
  recentWrites.set(relativePath, Date.now());
  await atomicWrite(absolutePath, text);
  recentWrites.set(relativePath, Date.now());
  sourceSignatures.set(relativePath, await fileSignature(absolutePath));
  rememberSource(text);
  if (typeof before === "string" && before !== text) {
    await rebaseOpenAnchors(relativePath, before, text, { edit, exceptIds, oldBlocks: previousBlocks, newBlocks: blocks });
  }
}
