# Design: a lean paper assistant built on Paper Pal

Status: draft, 1 December 2026. Owner: Murat Keçeli.

This fork turns Paper Pal into a personal writing assistant for papers and, later, proposals. It
adds Word files, Zotero, a knowledge base, version comparison and Argonne model endpoints. It keeps
what makes Paper Pal worth forking: one runtime dependency, no build step, and nothing written to
the manuscript without an explicit click.

## Goals

1. **Review loop.** Select a passage, say what is wrong, get a word-level diff, then accept, reject,
   regenerate or reply. This exists today for LaTeX.
2. **LaTeX and Word.** The same loop on `.tex` and `.docx`. Edits to a `.docx` are saved as Word
   tracked changes, so coauthors review them in Word.
3. **Version comparison.** Compare any two saved versions of a file, not just the last edit.
4. **Zotero.** Insert and check citations against the author's own library.
5. **Knowledge base.** The agent reads the papers and notes the author points it to, and cites only
   what it found there.
6. **Argonne endpoints.** Argo and the ALCF inference endpoints work as backends, next to Claude
   Code, Codex, Ollama and the hosted APIs.

## Non-goals

- Multi-user hosting, accounts or real-time co-editing. It is a local app for one author.
- Writing whole papers unattended. The agent proposes; the author decides.
- A rich text editor for Word. Formatting, figures and layout stay in Word.
- Plugins for VS Code, Claude Code or OpenCode. They can drive the app through its API later.

## Principles

- **Lean.** A feature that needs a new dependency, a build step or a background service needs a
  written reason in this file first. Prefer Node built-ins and small in-house code.
- **Every feature can be switched off** in the configuration, and the app works without it.
- **Pure core, thin shell.** Format handling, diffing and retrieval are pure modules under `lib/`
  with their own tests. File access, HTTP and child processes stay in the server layer.
- **Keep the upstream invariants** in [AGENTS.md](../AGENTS.md): loopback only, writes only on an
  author action, keys only from the environment, no third-party requests from the page.

## Architecture

```
Browser (public/: plain ES modules, no framework)
   |  HTTP + SSE on 127.0.0.1
Server (server.mjs: start-up, route table)
   |-- lib/server/*      state, requests, agent queue, chat, compile, versions, security
   |-- lib/documents/    one interface, two formats
   |      |-- latex      uses lib/latex/*
   |      `-- docx       uses lib/docx/*
   |-- lib/zotero.mjs    Zotero local API + Better BibTeX
   |-- lib/kb/           knowledge base: index and search
   `-- agent-providers.mjs, api-adapter.mjs
          Claude Code / Codex CLI (read-only), OpenAI-compatible APIs:
          Argo, ALCF, Ollama, hosted providers
```

### Module layout (target)

| Path | Role | State |
|---|---|---|
| `lib/util.mjs` | Hash, regexp escape, line endings | Pure, done |
| `lib/latex/scan.mjs`, `display.mjs`, `blocks.mjs`, `bib.mjs` | LaTeX parsing and display | Pure, done |
| `lib/text-diff.mjs` | Line and word alignment, range mapping | Pure, done |
| `lib/documents/index.mjs` | The document interface and format lookup by extension | Done |
| `lib/documents/latex.mjs` | LaTeX behind the interface | Done |
| `lib/docx/zip.mjs`, `xml.mjs`, `paragraphs.mjs`, `revisions.mjs` | `.docx` reading and tracked-change writing | Done |
| `lib/documents/docx.mjs`, `lib/server/word-document.mjs` | The Word format and its page payload | Done |
| `lib/server/context.mjs` | Configuration, paths, provider helpers, path safety; loaded first | Done |
| `lib/server/*.mjs` | Storage, HTTP, processes, document, anchors, review, requests, agent, chat, structure, compile | Done |
| `lib/server/versions.mjs`, `version-store.mjs` | Versions: record, list, compare, save by name, restore | Done |
| `lib/server/zotero.mjs` | Zotero client (Better BibTeX JSON-RPC) | Done |
| `lib/kb/*.mjs` | Knowledge-base index and search | Planned |

`lib/` modules never import `server.mjs`. `tests/lib.test.mjs` checks that the pure modules use no
file system, child processes or network, and that imports have no cycles except one known group.

**Known debt:** `agent`, `chat`, `requests` and `structure` import each other, because the features
call each other (a proposal starts an agent run, a chat turn creates a proposal, a structure plan
creates requests). It is safe at run time, because these modules have no top-level code that uses
another module's values. To break it later: the agent queue takes a callback for "proposal ready"
instead of importing `requests`, and `chat` and `structure` go through a small `requests` API.

## Document interface

Everything above the format layer (comments, anchors, proposals, diffs, review progress) works on
the editable text of a file and character offsets in it. A format (`lib/documents/`) supplies:

```js
{
  id: "latex",
  extensions: [".tex", ".md", ".bib"],
  decode(bytes) -> text,                      // the editable text
  encode(text, previousBytes) -> string | bytes,
  blocks(text) -> blocks that tile the text,
  render(raw, kind, macros, references) -> { display, displayStarts, displayEnds, ... },
}
```

The server reaches it only through `formatFor(path)`, `blocksOf`, `renderOf` (`lib/documents/index.mjs`)
and `readSourceText` / `writeSource` (`lib/server/sources.mjs`). Writes pass the file's current bytes
to `encode`, so a format can keep what is not text.

- **LaTeX:** `text` is the file; `decode` and `encode` are the identity on UTF-8. This is the old
  behaviour behind the interface.
- **Word:** `text` is the paragraph text of `word/document.xml`, one paragraph per line, with a map
  from text offsets back to runs. `encode` diffs the new text against the old (`lib/text-diff.mjs`)
  and rewrites only the touched runs: old text goes into `<w:del>`, new text into `<w:ins>`,
  carrying the first touched run's formatting.

Formats may also supply `check(bytes)` (can this file be read and written safely; the LaTeX UTF-8
check lives here), `validate(text)` (refuse an edited text, for example a LaTeX heading command
inside a paragraph) and `snapshots: true` (keep byte snapshots, see below).

Still LaTeX-only: the structure view, linked comments and changes (limited to `.tex`), references
and citations, and the PDF compile. A Word manuscript gets an outline from its heading styles
(`wordOutline` in `lib/server/document.mjs`) and the same review progress as LaTeX.

### Word specifics (done, step 5)

User-facing behaviour and limits are in [word.md](word.md).

- **Zip:** `fflate` 0.8.2 (no dependencies of its own), pinned exactly, in `lib/docx/zip.mjs`, with a
  256 MB cap on uncompressed size.
- **XML:** `lib/docx/xml.mjs`, a tokenizer that keeps every token's exact span, so untouched XML is
  copied byte for byte. Word writes well-formed XML, so no XML library.
- **Model:** `lib/docx/paragraphs.mjs`. Outermost paragraphs in order (table cells included); runs,
  runs inside existing `<w:ins>`, zero-width parts (properties, bookmarks, deletions, comment marks)
  and locked parts (fields, hyperlinks, equations, content controls, objects). Paragraphs in text
  boxes belong to their picture.
- **Writing:** `lib/docx/revisions.mjs`. Per changed paragraph, the word-level diff
  (`lib/text-diff.mjs`) widened to whole words; touched runs are split; removed text goes into
  `<w:del>`, new text into `<w:ins>` with the previous character's run properties. The result must
  read back as the requested text, or nothing is written.
- **Undo:** writing a text whose snapshot Paper Pal holds restores those bytes, if the file on disk is
  itself a Paper Pal snapshot (so edits made in Word are never thrown away). `lib/server/sources.mjs`.
- **Comments** stay in `.paper-pal/`; writing them into `word/comments.xml` is a later option.

## Versions and comparison (done, step 6)

- `writeSource` records the text after every write with a reason ("Accepted a proposal", "Edited
  directly", "Undo", "Restored an earlier version" and so on), and once the text before Paper Pal's
  first change. Versions are JSON files of the editable text in `.paper-pal/versions/`
  (`lib/server/version-store.mjs`).
- The author can save the current text by name. Unnamed versions are pruned to 50 per file; named
  ones are kept.
- In a git repository, the last 20 commits that touched the file are listed too (`git log`, `git
  show`; read-only). A Word file in git is decoded like any other version.
- **Compare** takes any two and returns changed passages widened to whole lines
  (`changedPassages`); the page draws each with the same word diff as a proposal. For Word a line
  is a paragraph, and only text is compared, not formatting.
- **Restore** writes an earlier text through `writeSource`, so open comments follow and Word gets
  tracked changes, or its exact earlier bytes when the file is still a Paper Pal snapshot. It is an
  author action and can be undone.
- The panel shares the paper preview's sliding layout and is hidden below 900 px with the rest of
  the side pane.

## Models and endpoints

Paper Pal already speaks the OpenAI protocol through `api-adapter.mjs`, and the `custom` provider
takes a base URL from the app's `.env`. That covers any OpenAI-compatible endpoint without code.

- **Argo:** add a preset row in `PROVIDER_TABLE` (`argo`), protocol `openai`, base URL and key
  variable from `.env`. To check: which OpenAI-compatible route to use (Argo's own, or a local
  `argo-proxy`), and whether it needs the Argonne network or VPN.
- **ALCF inference endpoints:** add a preset (`alcf`). Access tokens come from Globus and expire, so
  the key cannot sit in `.env` for long. Add one app-level setting, `tokenCommand`: a command that
  prints a fresh token (ALCF's token script). It runs at most once per request and only when the
  last token is older than its lifetime. Like every command setting it is allowed only from the app
  folder's `.env`, never from a project file (invariant 6).
- Model ids stay in configuration, never in code (invariant 8).
- The CLI agents (Claude Code, Codex) keep working as they do. They read the repository themselves.
  API backends get the context that the server assembles.

## Zotero

User-facing description: [zotero.md](zotero.md).

- One endpoint: Better BibTeX's JSON-RPC in the Zotero app, `http://127.0.0.1:<port>/better-bibtex/json-rpc`
  (`api.ready`, `item.search`, `item.export` with "Better CSL JSON"). Not the Zotero local API: it needs
  a setting switched on and has no citation keys. Only `zotero.port` is configurable; the host is fixed.
- 3 s timeout per call; status cached 30 s, entries 5 min. Better BibTeX refuses a whole export when
  one key is unknown, so a failed batch is retried key by key.
- **Done (step 7a):** `task.citedSources` for every agent run whose paragraph cites something
  (title, authors, year, venue, abstract up to 1,500 characters), with an instruction in both prompt
  forms; nothing changes in the prompt without citations. The Cite panel: search and copy
  `\cite{key}` or "(Author, Year)".
- **Done (step 7b):** Word passages get cited sources from the CSL data in Zotero's Word fields
  (`lib/docx/zotero-fields.mjs`); `item.citationkey` maps item keys to citation keys, and only
  abstracts the document lacks are exported. Cited keys missing from the `.bib` are listed in the
  references menu, marked when Zotero has them (`references.unresolved[].inZotero`).
- **Later, if needed:** title or year mismatches between the `.bib` and Zotero.

## Knowledge base

The knowledge base is what the agent may cite or rely on beyond the manuscript.

- **Sources:** a Zotero collection (metadata, abstracts, notes, and full text from Zotero's index),
  plus a project folder of notes and PDFs' extracted text (for example `notes/`).
- **v1, keyword search:** an in-house BM25 index over chunks of about 300 words, stored as one JSON
  file in `.paper-pal/kb/`. No dependency, rebuilt on demand. Good enough for "what did my 2023
  paper say about X".
- **v2, only if v1 falls short:** embeddings from the configured OpenAI-compatible endpoint (Argo or
  ALCF), stored with `node:sqlite` (needs Node 22, so the minimum version moves from 20). No
  separate vector database.
- **Use in prompts:** for a request, the top passages go to the agent with their source keys. The
  prompt tells it to cite only from these passages and to say "[no source]" otherwise. Findings
  without a source are flagged in the review view.
- **PDF text:** pdf.js (`pdfjs-dist`), in a child process with a time limit and memory cap
  (`lib/server/pdf-text.mjs`). Chosen over Zotero's full-text index so that a call or a paper works
  without Zotero.
- **Done (step 8a, the brief):** `brief.call` and `brief.work` folders; PDF, Word, LaTeX, Markdown and
  text; passages of about 1,200 characters, BM25 (`lib/search.mjs`), cached text in
  `.paper-pal/brief/`; the top 3 call and top 5 work passages go to every agent run as `task.brief`.
  See [brief.md](brief.md).
- **Next:** "Review against the call": the whole call next to the whole document, findings as
  comments on the passages they concern. Then a Zotero collection as a third source.

## Interface changes

- A file list that shows `.tex` and `.docx` together.
- A version bar: pick two versions, see the diff, restore one.
- A Sources panel: Zotero search and knowledge-base search, with "insert citation" and "attach to
  this comment".
- `public/app.js` (about 7,600 lines) is split into native ES modules under `public/js/` before
  these are added. Browsers load modules directly, so there is still no build step.

## Dependency policy

| Dependency | Why | Status |
|---|---|---|
| `katex` | Math rendering (upstream) | Kept |
| `fflate` | Zip for `.docx`; zero dependencies | Added in step 5 (exact; 0.8.3 fixes a ZIP64 loop) |
| `pdfjs-dist` | PDF text for the brief; Mozilla's pdf.js | Added in step 8a (exact). Its optional native canvas package is not installed (`.npmrc`: `omit=optional`); text extraction does not use it. Needs Node 22.13, so the minimum moved from 20. |

Rules: exact versions in `package-lock.json`, `npm ci` in CI, `npm audit` in CI, and every upgrade
read before merging. Development-only tools (for example Playwright for screenshots) stay out of
`package.json`, as upstream already does.

## Work plan

Each step is its own change: tests pass, no behaviour change unless the step says so.

| Step | Change | Status |
|---|---|---|
| 1a | Move pure LaTeX and text-diff code to `lib/`; add `tests/lib.test.mjs` | Done |
| 1b | Split the stateful server code into `lib/server/*` around a context module | Done |
| 2 | Introduce the document interface; move LaTeX behind it | Done |
| 3 | Split `public/app.js` into ES modules | |
| 4 | `argo` and `alcf` presets, `tokenCommand` | |
| 5 | Word support: read, display, tracked-change writes | Done |
| 6 | Versions and the compare view | Done |
| 7 | Zotero: picker, citation check, cited sources as context | Done: cited sources (LaTeX and Word), Cite panel, missing-citation list |
| 8 | Knowledge base v1 (keyword search) | 8a done: the brief (call and own work, PDF reader); review against the call next |
| 9 | Proposal templates (DOE, NSF) on the same review loop | Later |

Steps 4 and 6 do not depend on 2 and 3 and can move earlier if they are wanted sooner.

## Open questions

1. **Upstream.** After step 1b, upstream fixes will not merge cleanly. Proposal: merge upstream
   until 1b, then port fixes by hand when they matter.
2. **Argo route.** Which OpenAI-compatible route, and from which machines.
3. **ALCF token lifetime** and the exact token script to call.
4. **Word citations.** Is plain "(Author Year)" text acceptable for v1, or are Zotero field codes
   needed from the start?
5. **Sharing later.** If others at Argonne use it, packaging (a single `npx` command, or a container
   on a shared machine) and a name.
