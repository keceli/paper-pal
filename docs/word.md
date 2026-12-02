# Word documents

Paper Pal opens `.docx` files next to LaTeX. You comment, the agent proposes, you accept, and the
accepted edit is saved into the Word file as a **tracked change** by "Paper Pal". Co-authors see it
in Word's Review pane and accept or reject it there.

## Setting up

A folder with no LaTeX and exactly one Word file is detected by setup:

```sh
npm run setup -- /path/to/paper-folder
```

With several Word files, or a LaTeX project that also has one, name it:

```sh
npm run setup -- /path/to/paper-folder --main paper.docx
```

A Word manuscript has nothing to compile, so setup turns PDF compilation off. Word files in a
LaTeX project are listed in the file menu as well.

## What Paper Pal reads

- Every paragraph of the document body, in order, including paragraphs in table cells.
- Text in tracked insertions counts as text; text in tracked deletions does not.
- Tabs and line breaks are kept. A heading style (`Heading 1` to `Heading 9`, `Title`) puts the
  paragraph in the outline.
- Bold, italic and other formatting are not shown in the page yet. They are kept in the file.

## What Paper Pal writes

- Only the words that changed, as `<w:del>` and `<w:ins>` revisions. Changes are widened to whole
  words, so a reviewer sees "sparse" → "dense", not "spar" → "den".
- New text takes the formatting of the text just before it.
- Deleting text that was itself a tracked insertion removes it, as Word does.
- Everything else in the file is copied byte for byte: styles, headers, footers, images, comments,
  other parts of the package.
- After writing, Paper Pal reads the file back and checks that it holds exactly the new text. If not,
  nothing is saved.

**Undo**, and restoring an earlier version from the Versions panel, put back the exact earlier
file, not a second set of tracked changes. This works while the file is unchanged since Paper Pal
wrote it. Snapshots are kept in `.paper-pal/snapshots/`, 50 per file.

## What Paper Pal leaves alone

An edit that touches any of these is refused with a message; edit the text around them, or in Word:

- fields (page numbers, cross-references, citations inserted by Zotero or EndNote),
- hyperlinks, equations, content controls,
- pictures, text boxes, footnote references, symbols, page and column breaks (shown as □).

Adding or removing paragraphs is refused for now. So is a file that is not a readable Word package,
or one over 256 MB uncompressed.

## Not supported yet

Formatting in the page, Word comments, linked changes across files, the structure view and
section numbers from Word's own numbering. See [DESIGN.md](DESIGN.md).
