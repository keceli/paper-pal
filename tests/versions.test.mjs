import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { api, apiOk, cleanupAll, getDocument, makeProject, saveBlock, startServer } from "./helpers.mjs";

const MAIN = String.raw`\documentclass{article}
\begin{document}
\section{Intro}
The first paragraph says one thing.

The second paragraph says another.
\end{document}
`;

const versionsOf = (server) => apiOk(server, "/api/versions?path=main.tex");

describe("versions of a file", () => {
  let project;
  let server;
  const file = () => path.join(project.root, "main.tex");
  const git = (...args) => execFileSync("git", args, { cwd: project.root, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.org", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.org" } });

  before(async () => {
    project = await makeProject({ files: { "main.tex": MAIN } });
    git("init", "-q");
    git("add", "main.tex");
    git("commit", "-q", "-m", "First draft");
    server = await startServer(project.root);
  });
  after(cleanupAll);

  it("lists the current file and the git commits before Paper Pal writes anything", async () => {
    const { versions } = await versionsOf(server);
    assert.equal(versions[0].id, "current");
    const commit = versions.find((version) => version.id.startsWith("git:"));
    assert.equal(commit.name, "First draft");
    assert.equal(commit.reason, "Git commit");
    assert.equal(versions.filter((version) => version.id.startsWith("saved:")).length, 0);
  });

  it("records the text before the first write and after every write, with the reason", async () => {
    const document = await getDocument(server, "main.tex");
    const block = document.blocks.find((item) => item.raw.startsWith("The second"));
    await saveBlock(server, document, block, block.raw.replace("another", "something else"));
    const saved = (await versionsOf(server)).versions.filter((version) => version.id.startsWith("saved:"));
    assert.deepEqual(saved.map((version) => version.reason), ["Edited directly", "Before Paper Pal's first change"]);
    assert.ok(saved.every((version) => version.text === undefined), "the list carries no text");
  });

  it("compares two versions as changed passages of whole lines", async () => {
    const { versions } = await versionsOf(server);
    const first = versions.find((version) => version.reason === "Before Paper Pal's first change");
    const compared = await apiOk(server, `/api/versions/compare?path=main.tex&from=${encodeURIComponent(first.id)}&to=current`);
    assert.equal(compared.same, false);
    assert.deepEqual(compared.passages, [{ line: 6, before: "The second paragraph says another.", after: "The second paragraph says something else." }]);
    const commit = versions.find((version) => version.id.startsWith("git:"));
    const sameAsCommit = await apiOk(server, `/api/versions/compare?path=main.tex&from=${encodeURIComponent(commit.id)}&to=${encodeURIComponent(first.id)}`);
    assert.equal(sameAsCommit.same, true);
    assert.deepEqual(sameAsCommit.passages, []);
  });

  it("saves a named version once, and names the latest version when the text is unchanged", async () => {
    const named = await apiOk(server, "/api/versions", { method: "POST", body: { path: "main.tex", name: "Sent to Ann" } });
    assert.equal(named.name, "Sent to Ann");
    const saved = (await versionsOf(server)).versions.filter((version) => version.id.startsWith("saved:"));
    assert.equal(saved.length, 2, "no copy of unchanged text");
    assert.equal(saved[0].name, "Sent to Ann");
    const empty = await api(server, "/api/versions", { method: "POST", body: { path: "main.tex", name: "  " } });
    assert.equal(empty.status, 400);
  });

  it("restores an earlier version as an author action that Undo reverses", async () => {
    const { versions } = await versionsOf(server);
    const commit = versions.find((version) => version.id.startsWith("git:"));
    const restored = await apiOk(server, "/api/versions/restore", { method: "POST", body: { path: "main.tex", id: commit.id } });
    assert.equal(restored.restored, true);
    assert.equal(await fs.readFile(file(), "utf8"), MAIN);
    const latest = (await versionsOf(server)).versions.find((version) => version.id.startsWith("saved:"));
    assert.equal(latest.reason, "Restored an earlier version");

    const undone = await apiOk(server, "/api/undo", { method: "POST" });
    assert.equal(undone.undone.kind, "restore");
    assert.match(await fs.readFile(file(), "utf8"), /says something else/);
  });

  it("refuses unknown versions and versions of files outside the project", async () => {
    assert.equal((await api(server, "/api/versions/compare?path=main.tex&from=saved:nope&to=current")).status, 400);
    assert.equal((await api(server, "/api/versions/compare?path=main.tex&from=git:0000000&to=current")).status, 404);
    assert.equal((await api(server, "/api/versions/restore", { method: "POST", body: { path: "main.tex", id: "current" } })).status, 400);
    const outside = await api(server, "/api/versions?path=../secret.tex");
    assert.ok(outside.status >= 400 && outside.status < 500);
  });
});
