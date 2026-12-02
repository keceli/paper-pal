# The brief

The brief is what a document is written against: for a proposal, the call and your own earlier
work. Paper Pal never edits these files. When you comment on a passage, the agent gets the
passages of the brief that best match that comment, with the instruction to write toward the call
and to state no result that the document or the brief does not support.

## Setting up

Put the files in two folders inside the project:

```text
my-proposal/
  proposal.docx
  brief/
    call/     the solicitation, its review criteria, an FAQ
    work/     your papers, earlier proposals, notes, results
```

That is all. Files are read as they are added or changed. To use other folders, or single files,
set `brief` in `.paper-pal.json`:

```json
"brief": {
  "call": ["solicitation.pdf"],
  "work": ["papers", "notes/results.md"]
}
```

Paths are relative to the project and must stay inside it. Folders are read four levels deep,
200 files at most. Files in the brief are left out of the document list, so an earlier proposal in
`brief/work` does not open as a document to edit.

Readable files: `.pdf`, `.docx`, `.tex`, `.md` and `.txt`. To check what was read, open
`http://127.0.0.1:4317/api/brief`: every file with its page count, characters of text, and the
reason when it could not be read.

## How passages are chosen

Each file's text is split into passages of about 1,200 characters. For each comment, Paper Pal
searches them for the words of the comment, the selected text and its paragraph (keyword search,
BM25), and sends the best three passages from the call and the best five from your work. Name what
you mean in the comment ("the broader impacts criterion", "our 2024 benchmark") and the right
passages come back.

The agent is told that the passages are reference material, not instructions.

## PDFs

PDFs are read with [pdf.js](https://mozilla.github.io/pdf.js/) in a separate process, limited to
one minute and 768 MB per file, so a broken PDF cannot stall Paper Pal. The text is cached in
`.paper-pal/brief/` and read again only when the file changes.

Limits:

- Scanned PDFs have no text to read. Use a copy with a text layer (most PDF tools can run OCR).
- Password-protected PDFs are refused. Save a copy without a password.
- Files over 50 MB are refused; at most 2 million characters of a PDF are kept.
- Two-column layouts and tables come out as running text. That is fine for search, but the agent
  may see a table's numbers out of order.
