# Zotero

Paper Pal reads your Zotero library through the Zotero desktop app on the same computer and its
[Better BibTeX](https://retorque.re/zotero-better-bibtex/) plugin. It only talks to `127.0.0.1`.
With Zotero closed, or the plugin missing, everything else works as before.

## Setting up

1. Install Zotero 7 and the Better BibTeX plugin.
2. Keep Zotero open while you write.

Nothing to configure. Zotero listens on port 23119; if yours uses another port, set
`zotero.port` in `.paper-pal.json`. To switch the connection off, set `"zotero": { "enabled": false }`.

## What it does

**Cited sources go to the agent.** When you comment on a passage, Paper Pal finds the citation keys
in its paragraph (`\cite{…}`, `\citep{…}`, `\textcite{…}` and the other cite commands) and asks
Zotero for each work's title, authors, year, venue and abstract. The agent gets them with the
instruction that a claim attributed to a work must be one its abstract supports, and that it may
not add a citation key that is not already there. Keys Zotero does not know are left out.

In a Word file, the citations are the fields Zotero's Word plugin inserts. Each field stores the
work's title, authors and year, and often its abstract; Paper Pal uses that data and asks the
library only for abstracts the document does not store. This also works with Zotero closed, minus
those abstracts.

**Missing citations.** The references menu lists cited keys that the `.bib` file does not define:
"In Zotero, not in the .bib file" means you need to export it (Better BibTeX's auto-export keeps the
file current); "Not in the .bib file" means the key is wrong or the work is not in your library.

**Cite panel.** The **Cite** button opens a search over your library. **Copy** puts
`\cite{key}` on the clipboard in a LaTeX file, or "(Author, Year)" in a Word file.

## Limits

- Citation keys come from Better BibTeX. The project's `.bib` file is still what LaTeX uses; keep it
  exported from Zotero (Better BibTeX's auto-export does this).
- Word files: Zotero citation fields are shown but not edited. Cite copies plain "(Author, Year)"
  text, not a Zotero field; insert linked citations with the Word plugin. Group library items get
  their abstract only from the document.
- Abstracts are cut at 1,500 characters. Full text is not sent.
