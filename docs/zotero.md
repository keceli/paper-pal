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

**Cite panel.** The **Cite** button opens a search over your library. **Copy** puts
`\cite{key}` on the clipboard in a LaTeX file, or "(Author, Year)" in a Word file.

## Limits

- Citation keys come from Better BibTeX. The project's `.bib` file is still what LaTeX uses; keep it
  exported from Zotero (Better BibTeX's auto-export does this).
- Word files: Zotero citations inserted by the Word plugin are fields, which Paper Pal does not
  edit, and they are not yet sent to the agent as sources.
- Abstracts are cut at 1,500 characters. Full text is not sent.
