# Local HTTP API

**Status: internal and unstable before 1.0.** This is the API between Paper
Pal's server and its own page. It is documented so that contributors, tests
and local scripts can use it. Routes, fields and status codes may change in
any release without a deprecation period. The one endpoint meant for outside
use is `GET /api/health`.

Base URL: `http://127.0.0.1:4317` (or the port you started with).

## Security model

The API has **no authentication**. It relies on being reachable only from
your own machine, and on these checks, applied in this order:

1. **Loopback bind.** The server listens on `127.0.0.1` unless
   `PAPER_PAL_HOST` says otherwise (a non-loopback bind prints a warning).
2. **Host allow-list.** The `Host` header must be `127.0.0.1:<port>`,
   `localhost:<port>` or `[::1]:<port>` with the port the server listens on
   (plus an explicitly configured non-loopback `PAPER_PAL_HOST`). Anything
   else gets `421`. This blocks DNS rebinding.
3. **Origin check on every request that is not GET or HEAD.** If the request
   has an `Origin` header, it must be `http://` plus an allowed host, otherwise
   `403`. If it has no `Origin` (curl, scripts), it must carry the header
   `X-Paper-Pal: 1`, otherwise `403`. A cross-site form cannot set that header.
4. **JSON only.** A request with a body must have
   `Content-Type: application/json`, otherwise `415`. The body must be a JSON
   object. The server never answers CORS preflights, so a cross-origin page
   cannot send such a request. The one exception is `PUT /api/brief/file`,
   which takes the file's bytes as `application/octet-stream`; that type also
   needs a preflight cross-origin, and the route still needs rule 3.
5. **Body cap.** Bodies larger than 2 MB (2,000,000 bytes) get `413`; a file
   added to the brief may be up to 50 MB.

Responses carry `X-Content-Type-Options: nosniff`. The page is served with a
Content-Security-Policy (`default-src 'none'`, scripts from `'self'` only),
`X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. Files under
`/api/asset` are served with a sandboxing CSP.

Absolute paths of your machine and API key values are removed from every
error message and never appear in `/api/health` or `/api/bootstrap`.

Example of a scripted write:

```sh
curl -s -X POST http://127.0.0.1:4317/api/compile -H 'X-Paper-Pal: 1'

curl -s -X POST http://127.0.0.1:4317/api/chat/stop \
  -H 'X-Paper-Pal: 1' -H 'Content-Type: application/json' -d '{}'
```

## Errors

Every error is JSON: `{ "error": "One sentence." }`. Static-file errors are
plain text.

| Status | Meaning |
|---|---|
| 400 | Invalid input: missing field, malformed JSON or URL, validation message. |
| 403 | Origin not allowed, `X-Paper-Pal` header missing, or a path outside `sourceRoot` / the project. |
| 404 | Unknown `/api/*` route, or the file does not exist. |
| 405 | Request to a static path that is not GET or HEAD. |
| 409 | Conflict: the file or passage changed since it was read, something is already running, the backend is not ready, agents are disabled, or the target file is not UTF-8 (read-only). |
| 413 | Body too large. |
| 415 | Body is not `application/json`. |
| 421 | `Host` header not allowed. |
| 422 | A PDF figure could not be rasterised (no `pdftoppm` or `sips`), or the text to write contains half of a surrogate pair. |
| 500 | Internal error. Details are in the server log, not in the response. |
| 502 | The agent failed or returned an unusable answer (section review). |

Writes use optimistic concurrency: send the `etag` you got from
`GET /api/document`. A stale `etag` gives `409`.

A source file that is not valid UTF-8 is read-only. `GET /api/document` still
returns it (decoded with U+FFFD in place of the bad bytes) with
`readOnly: true`, `encoding: { valid: false, reason, message }` and
`editable: false` on every block. Every route marked "Writes source", and
every route that creates a comment or proposal for that file, answers `409`
with the conversion hint and leaves the file untouched. A linked change set,
an undo or a structure revert that includes such a file is refused as a whole.
A write changes only the bytes of the edited span: BOM, line endings, final
newline and Unicode normalisation form are kept.

## Routes

"Writes source" marks the only routes that can modify manuscript files.
Relative paths are relative to the project folder. Every GET route except
`/api/events` also answers `HEAD` with the same status and headers and no body.

### Status and project

| Method | Path | Purpose | Notes |
|---|---|---|---|
| GET | `/api/health` | Is the app up, and what can it do. | See below. No paths, no secrets. |
| GET | `/api/bootstrap` | Everything the page needs at load: title, document list, PDF presence, LaTeX and compile state, undo status, git status, chat and agent settings with the provider list, current structure plan, and `canSwitch` (started by `npm start`). | `configPath` and `repoRoot` are base names only. |
| POST | `/api/project/switch` | Stop, so that `npm start` shows the start screen on the same address. Returns `{ switching: true }`, then the server exits with code 75. | `409` when the server was not started by `npm start`. |
| GET | `/api/git` | `git status --short` summary. | `{ available, clean, count, lines }`. |
| GET | `/api/events` | Server-Sent Events stream. | See "Events". |

`GET /api/health`:

```json
{
  "ok": true,
  "name": "paper-pal",
  "version": "0.1.0",
  "project": { "title": "my-paper", "defaultDocument": "main.tex" },
  "latex": { "enabled": true, "available": true },
  "providers": [
    { "id": "codex", "label": "Codex", "kind": "cli", "available": false, "reason": "codex CLI not found on PATH. Install it, or set CODEX_BIN in .env." },
    { "id": "claude", "label": "Claude", "kind": "cli", "available": true, "reason": null },
    { "id": "openai", "label": "OpenAI API", "kind": "api", "available": false, "reason": "Set OPENAI_API_KEY in .env." }
  ],
  "defaultProvider": "claude"
}
```

`providers` always lists all eight backends (three shown here).
`latex.available` is `false` whenever `latex.enabled` is `false`. In
`/api/bootstrap`, each entry of `agent.providers` also has `model`, `models`
and `capabilities: { readRepo }`.

### Documents

| Method | Path | Purpose | Notes |
|---|---|---|---|
| GET | `/api/document?path=` | One parsed file: `source`, `etag`, `blocks` (kind, raw text, display text, offsets, inline `styles`, list and environment hints, review status, `trackedChanges`: one `{ start, end, displayEnd }` per `\chadd`/`\chdel` group, `start`/`end` in the block's raw text), `mathMacros` (the author's macros for KaTeX), `frontMatter`, `references` (labels, citations, unresolved keys; an unresolved citation has `inZotero: true` when Zotero has the key), `encoding` (`{ valid: true }`, or `{ valid: false, reason, message }`), `readOnly`; each block has `editable` (`false` when the file is read-only). | `path` must be a `.tex`, `.md` or `.bib` file inside `sourceRoot`. |
| GET | `/api/outline` | Outline compiled from the main file through `\input`/`\include`, with numbering and review progress. | |
| GET | `/api/structure` | Section tree with source ranges and snapshot hashes. | |
| GET | `/api/pdf` | The compiled PDF (`pdf` in the configuration). | |
| GET | `/api/asset?path=` | An image or PDF inside `sourceRoot` (`pdf png jpg jpeg gif webp svg`). | Sandboxed by CSP. |
| GET | `/api/asset-preview?path=` | PNG rendering of a PDF figure, cached in the state folder. | Needs `pdftoppm` or macOS `sips`; else `422`. |
| POST | `/api/save` | Save the author's edit of one block. **Writes source.** | `path`, `etag`, `blockIndex`, `blockId`, `blockKind`, `baseText`, `previousText`, `nextText` (the raw text of the blocks before and after, as loaded), `text`, `force`. When the file changed elsewhere, the block is found by position first: the place between the blocks equal to `previousText` and `nextText` (or the old `blockIndex`), if it still holds `baseText` or a block similar to it; else the nearest unchanged copy of `baseText`; else, unless both neighbours are still in place, the block nearby that is clearly the most similar. A normal save merges into that block. `force` ("Keep my edit") writes only to a block found by position or an unchanged copy. `409` when the changes overlap, when the paragraph was deleted or rewritten, or when the choice is ambiguous. |
| POST | `/api/tracked-change/resolve` | Accept or reject one `\chadd`/`\chdel` group. **Writes source.** | `path`, `etag`, `blockIndex`, `blockId`, `start`, `end` (a group from the block's `trackedChanges`), `text` (the raw text in that range), `action` (`"accept"`; anything else rejects). `409` when the range is not a group of the current source or its text differs, or when `etag` is stale and the file has another block with the same text. |
| POST | `/api/confirm` | Mark a selection as confirmed. State only. | `path`, `etag`, and `segments: [{ blockIndex, blockId, start, end }]` or the same four fields at top level. Offsets index the block's raw text. |
| POST | `/api/unconfirm` | Remove confirmation. State only. | Same body. |
| GET | `/api/undo` | Undo status: `available`, `label`, `kind`, `path`, `createdAt`, `depth`. | |
| POST | `/api/undo` | Undo the last action (edit, confirm, unconfirm, accepted proposal, linked change set, structure revert, restored version). **Writes source** when the action did. Undoing a structure revert makes the plan active again. | No body. |
| PUT | `/api/brief/file?role=&name=` | Add a file to the brief. Body: the file's bytes, `Content-Type: application/octet-stream`, at most 50 MB. `role` is `call` or `work`; the file goes into the first configured folder of that role, named after the last part of `name`, with " (2)" and so on when the name is taken. Returns `201 { role, path }`. | `415` for other extensions; `409` when the role lists no folder. |
| POST | `/api/brief/remove` | `{ path }`: take a brief file out of the brief. It is moved to `.paper-pal/brief-removed/`, not deleted. Returns `{ removed }`. | `404` when `path` is not a brief file. |
| GET | `/api/brief` | The project brief: `{ roots: [{ role, path }], files: [{ role, path, pages, characters, error }] }`. `role` is `call` or `work`; `error` is a sentence when the file could not be read. Reading new or changed files (PDFs in a child process) happens on this call or the next agent run. | |
| GET | `/api/zotero/status` | Whether the Zotero desktop app with Better BibTeX answers on `127.0.0.1`: `{ enabled, available, zotero, betterBibtex }`, or `{ enabled, available: false, message }`. Cached for 30 s; `?fresh=1` asks again. | |
| GET | `/api/zotero/search?q=&limit=` | Search the Zotero library (Better BibTeX `item.search`): `{ status, items: [{ key, title, authors, year }] }`, at most `limit` (default 20, at most 50). Empty `items` when Zotero is not available. | |
| GET | `/api/versions?path=` | Versions of a file, newest first: `current`, then saved versions (`saved:<key>`: every write Paper Pal made, with `reason`, and named ones with `name`) and, in a git repository, the last 20 commits that touched it (`git:<hash>`, read-only). Each has `id`, `createdAt`, `reason`, `name`. | |
| GET | `/api/versions/compare?path=&from=&to=` | Changed passages between two versions, whole lines on each side: `passages: [{ line, before, after }]`, `same`. `from` and `to` are version ids. | |
| POST | `/api/versions` | Save the current text as a named version. | `{ path, name }` |
| POST | `/api/versions/restore` | Make an earlier version the file's text. **Writes source**; open comments follow the text; can be undone. A Word file gets the difference as tracked changes. | `{ path, id }` |

### Comments and proposals

A "request" is one comment with its conversation, proposal and history.

| Method | Path | Purpose | Body |
|---|---|---|---|
| GET | `/api/requests` | All requests with proposals, renderings, anchor validity and agent status. | |
| POST | `/api/rewrite` | Create a comment on a selection and, by default, queue the agent. `201`. | `path`, `etag`, `segments` (as for confirm), `comment`, `responseMode` (`rewrite` default, `discuss`, `link`), `contextMode` (`local`, `smart` default, `project`), `rewriteScope` (`selection` default, `paragraph`), `provider`, `model`, `autoProcess`, `origin`. |
| POST | `/api/request/process` | Queue a pending request. `202`. | `id`, `provider` |
| POST | `/api/request/followup` | Add an instruction (optionally for one unit) and queue again. Sent during a run, it runs again when that run ends and that run's answer is discarded. `202`. | `id`, `message`, `unitId` |
| POST | `/api/request/regenerate` | Move the current answer to history and queue again. `202`. | `id`, `provider`, `model`, `autoProcess` |
| POST | `/api/request/generate-proposal` | Turn a finished discussion into a rewrite run. `202`. | `id`, `autoProcess` |
| POST | `/api/request/accept` | Apply the proposal to the file and push an undo entry. **Writes source.** | `id` |
| POST | `/api/request/reject` | Reject the proposal. | `id` |
| POST | `/api/request/delete` | Delete the comment; cancels a queued or running agent job. | `id` |
| POST | `/api/request/review-unit` | Set the status of one unit of a grouped proposal. | `id`, `unitId`, `status` |
| POST | `/api/request/edit-unit` | Hand-edit one unit of a grouped proposal. | `id`, `unitId`, `baseText`, `text` |
| POST | `/api/request/restore-unit-revision` | Restore the previous proposal after an interrupted unit revision. | `id` |
| POST | `/api/request/review-linked-change` | Set the status of the primary or one linked (cross-file) change. | `id`, `changeId`, `status` |
| POST | `/api/request/confirm-all-linked` | Confirm the primary and all linked changes. | `id` |
| POST | `/api/request/apply-linked` | Apply the confirmed linked change set across files in one step and push one undo entry. Changes to one file are applied together and the file is written once, under its real path. `400` when the comment has no set, when the primary or a linked change is still undecided or a required one is rejected, when two changes in one file overlap, or when a change would put a heading command inside a heading. `409` when a target file is not UTF-8, when a target changed and its passage cannot be found again, or when a file changed while the set was being applied. `400` for a malformed `id`, `404` for an unknown one. A refused set writes nothing; a write that fails partway restores the files already written. **Writes source.** | `id` |

### Section review

| Method | Path | Purpose | Body |
|---|---|---|---|
| POST | `/api/document/review` | Run an AI review of one file. Synchronous: the response arrives when the agent finishes. One at a time (`409`). | `path`, `provider`, `model` |
| POST | `/api/document/review/accept` | Turn one finding into a comment. | `path`, `selectedText`, `comment`, `level`, `principle`, `provider`, `model` |

### Structure plan

| Method | Path | Purpose | Body |
|---|---|---|---|
| GET | `/api/structure/plan` | The confirmed restructuring plan, public view. | |
| POST | `/api/structure/confirm` | Confirm a structure proposal from chat as the plan; snapshots sources and review state. `201`. | `sessionId`, `proposal`, `force` |
| POST | `/api/structure/section-rewrite` | Create rewrite requests for one section of the plan. `202`. | `sectionId`, `autoProcess` |
| POST | `/api/structure/mark-applied` | Mark plan sections as applied. | `sectionIds` |
| POST | `/api/structure/revert` | Restore every source file and the review state captured by the plan. Pushes an undo entry when a file or its review state changed. `409` when a file's text or confirmations changed after the plan was approved (or, once applied, its text changed after it was applied), unless `force` is `true`. A write that fails partway restores the files already written. **Writes source.** | `force` |

### Chat

| Method | Path | Purpose | Body |
|---|---|---|---|
| GET | `/api/chat?id=` | The current chat session, or the one with `id`. | |
| GET | `/api/chats` | Session summaries. | |
| POST | `/api/chat/message` | Append a user message and queue a turn. `202`. | `message`, `sessionId`, `provider`, `activePath`, `selectionContext`, `structureContext`, `newSessionIfBusy`, `newSessionForNewSelection`, `autoProcess` |
| POST | `/api/chat/new` | Archive the current chat and start a new one. `201`. | none |
| POST | `/api/chat/select` | Make an archived chat current. | `id` |
| POST | `/api/chat/stop` | Cancel the queued or running turn. | `sessionId` |
| POST | `/api/chat/create-proposal` | Turn a chat reply tied to a selection into a rewrite request. `202`. | `sessionId`, `assistantMessageId`, `autoProcess` |

### Compile

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/compile` | Start a LaTeX compile. `202` with the compile state. A request during a running compile triggers one more compile afterwards. |
| GET | `/api/compile` | `{ status, startedAt, finishedAt, exitCode, log, pdfVersion }`. |

### Static files

| Method | Path | Purpose |
|---|---|---|
| GET | `/vendor/katex/*` | KaTeX files from `node_modules/katex/dist` (`.js .css .woff .woff2 .ttf`). |
| GET | `/*` | Files from `public/`. `/` is `index.html`. |

## Start screen

When `npm start` has no project, `scripts/launcher.mjs` answers on the same address with the
same Host, Origin and JSON rules. It serves `public/start.html` and these routes; any other page
redirects to `/`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | `{ ok: true, startScreen: true }`. |
| GET | `/api/start` | `{ recent: [{ path, name, folder, openedAt, exists }], providers: [{ id, label, kind, ready, reason, needsModel }], suggestedProvider, dialog }`. Ready providers first. |
| POST | `/api/start/choose` | Opens the system's file dialog; `{ path }` or `{ cancelled: true }`. `501` when there is none. |
| POST | `/api/start/inspect` | `{ path }` of a `.docx`, `.tex` or `.md` file: `{ path, name, folder, configured, provider, otherDocuments }`. |
| POST | `/api/start/open` | `{ path, provider, model }`: sets the folder up (or, when it is set up, opens this document first with that agent), remembers it, answers `{ opened }`, then exits with code 76 so that `npm start` starts Paper Pal on it. An API provider needs `model`. |

## Events

`GET /api/events` is a Server-Sent Events stream. The payloads are small
hints; the page reacts by fetching the matching GET route again.

| Event | Sent when | Payload |
|---|---|---|
| `ready` | The stream opens. | `{ "ok": true }` |
| `document` | A file was saved, changed by an accepted proposal or an undo, or changed outside Paper Pal (detected by a file watcher and a 1.5 s poll). | `{ path, reason }`, for example `"saved"` or `"external-change"` |
| `state` | Review marks changed. | `{ path, reason }` |
| `request` | A comment was created or changed, or its agent status changed. | `{ id, reason }`, sometimes with status fields |
| `chat` | A chat session changed. | `{ id, status, updatedAt, isCurrent }` |
| `chats` | Another session became current. | `{ currentId, reason }` |
| `compile` | Compile state changed. | the compile state |
| `undo` | The undo stack changed. | the undo status |
| `structure-plan` | The structure plan changed. | the public plan |

## Keeping this page current

The route table is the `if (request.method === ... && url.pathname === ...)`
chain near the end of `server.mjs`. A pull request that adds or changes a
route updates this page in the same change.
