import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import { api, apiOk, appRoot, cleanupAll, makeProject, makeTempDir, rawRequest, startServer, testEnvironment } from "./helpers.mjs";

function wordFile(text) {
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  return Buffer.from(zipSync({
    "[Content_Types].xml": strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "_rels/.rels": strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    "word/document.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`),
  }));
}

// Runs a script of the app (the start screen, or npm start's supervisor) and
// follows its output: `next()` resolves with the port of each "running at"
// line in turn, `exit` with the exit code.
function runApp(script, localDirectory) {
  const child = spawn(process.execPath, [path.join(appRoot, script), "--port", "0"], {
    cwd: appRoot,
    env: { ...process.env, ...testEnvironment, PAPER_PAL_LOCAL_DIR: localDirectory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let seen = 0;
  const waiters = [];
  const check = () => {
    const ports = [...output.matchAll(/running at http:\/\/[^\s:]+:(\d+)/g)].map((match) => Number(match[1]));
    while (waiters.length && ports.length > seen) waiters.shift()(ports[seen++]);
  };
  child.stdout.on("data", (chunk) => { output += chunk; check(); });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exit = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  return {
    child,
    exit,
    output: () => output,
    next: () => Promise.race([
      new Promise((resolve) => { waiters.push(resolve); check(); }),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`no new server started:\n${output}`)), 20_000)),
    ]),
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await exit;
    },
  };
}

const at = (port) => ({ port, baseUrl: `http://127.0.0.1:${port}` });

describe("start screen", () => {
  after(cleanupAll);

  it("opens a Word file: sets up its folder, names the project after it, and remembers it", async () => {
    const local = await makeTempDir();
    const folder = await makeTempDir();
    await fs.writeFile(path.join(folder, "Proposal v4.docx"), wordFile("Aims."));
    await fs.writeFile(path.join(folder, "notes.docx"), wordFile("Notes."));
    const launcher = runApp("scripts/launcher.mjs", local);
    try {
      const screen = at(await launcher.next());
      assert.deepEqual(await apiOk(screen, "/api/health"), { ok: true, startScreen: true });
      const start = await apiOk(screen, "/api/start");
      assert.deepEqual(start.recent, []);
      assert.ok(start.providers.some((provider) => provider.id === "claude"));
      const inspected = await apiOk(screen, "/api/start/inspect", { method: "POST", body: { path: path.join(folder, "Proposal v4.docx") } });
      assert.equal(inspected.configured, false);
      assert.equal(inspected.otherDocuments, 1);
      // An API agent needs its model id.
      const noModel = await api(screen, "/api/start/open", { method: "POST", body: { path: path.join(folder, "Proposal v4.docx"), provider: "openai" } });
      assert.equal(noModel.status, 400);
      assert.match(noModel.value.error, /model id/);
      assert.deepEqual(await apiOk(screen, "/api/start/open", { method: "POST", body: { path: path.join(folder, "Proposal v4.docx"), provider: "claude" } }), { opened: path.join(folder, "Proposal v4.docx") });
      assert.equal(await launcher.exit, 76);
    } finally {
      await launcher.stop();
    }
    const config = JSON.parse(await fs.readFile(path.join(folder, ".paper-pal.json"), "utf8"));
    assert.equal(config.title, "Proposal v4");
    assert.equal(config.defaultDocument, "Proposal v4.docx");
    assert.equal(config.agent.provider, "claude");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(local, "paper-pal.local.json"), "utf8")), { repo: folder });
    const recent = JSON.parse(await fs.readFile(path.join(local, "paper-pal.recent.json"), "utf8")).documents;
    assert.deepEqual(recent.map((item) => item.path), [path.join(folder, "Proposal v4.docx")]);
  });

  it("opens another file of a folder set up before with the agent chosen, changing nothing else", async () => {
    const local = await makeTempDir();
    const project = await makeProject({ files: { "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n", "appendix.tex": "More.\n" }, config: { title: "Kept", agent: { provider: "codex" } } });
    const launcher = runApp("scripts/launcher.mjs", local);
    try {
      const screen = at(await launcher.next());
      const inspected = await apiOk(screen, "/api/start/inspect", { method: "POST", body: { path: path.join(project.root, "appendix.tex") } });
      assert.equal(inspected.configured, true);
      assert.equal(inspected.provider, "codex");
      await apiOk(screen, "/api/start/open", { method: "POST", body: { path: path.join(project.root, "appendix.tex"), provider: "ollama", model: "llama-test" } });
      assert.equal(await launcher.exit, 76);
    } finally {
      await launcher.stop();
    }
    const config = JSON.parse(await fs.readFile(project.configPath, "utf8"));
    assert.equal(config.title, "Kept");
    assert.equal(config.ui.initialDocument, "appendix.tex");
    assert.equal(config.agent.provider, "ollama");
    assert.equal(config.ollama.model, "llama-test");
    assert.equal(config.defaultDocument, "main.tex");
  });

  it("refuses other files, other hosts and other sites", async () => {
    const local = await makeTempDir();
    const folder = await makeTempDir();
    await fs.writeFile(path.join(folder, "data.csv"), "a,b\n");
    const launcher = runApp("scripts/launcher.mjs", local);
    try {
      const screen = at(await launcher.next());
      assert.equal((await api(screen, "/api/start/inspect", { method: "POST", body: { path: path.join(folder, "data.csv") } })).status, 415);
      assert.equal((await api(screen, "/api/start/inspect", { method: "POST", body: { path: path.join(folder, "missing.docx") } })).status, 404);
      assert.equal((await api(screen, "/api/start/open", { method: "POST", body: { path: path.join(folder, "data.csv") }, headers: { Origin: "https://example.com" } })).status, 403);
      const wrongHost = await rawRequest(screen, { path: "/api/start", headers: { Host: "evil.example:80" } });
      assert.equal(wrongHost.status, 421);
      // Pages of the app are sent to the start screen; its API is not there.
      assert.equal((await rawRequest(screen, { path: "/sections/intro" })).status, 302);
      assert.equal((await api(screen, "/api/bootstrap")).status, 404);
    } finally {
      await launcher.stop();
    }
  });
});

describe("npm start", () => {
  after(cleanupAll);

  it("shows the start screen, opens the chosen document, and goes back to the start screen on Open", async () => {
    const local = await makeTempDir();
    const folder = await makeTempDir();
    await fs.writeFile(path.join(folder, "proposal.docx"), wordFile("Aims."));
    const app = runApp("scripts/start.mjs", local);
    try {
      const screen = at(await app.next());
      assert.equal((await apiOk(screen, "/api/health")).startScreen, true);
      await apiOk(screen, "/api/start/open", { method: "POST", body: { path: path.join(folder, "proposal.docx"), provider: "claude" } });
      const paperPal = at(await app.next());
      const bootstrap = await apiOk(paperPal, "/api/bootstrap");
      assert.equal(bootstrap.canSwitch, true);
      assert.equal(bootstrap.initialDocument, "proposal.docx");
      assert.deepEqual(await apiOk(paperPal, "/api/project/switch", { method: "POST" }), { switching: true });
      const again = at(await app.next());
      const start = await apiOk(again, "/api/start");
      assert.deepEqual(start.recent.map((item) => item.name), ["proposal.docx"]);
    } finally {
      await app.stop();
    }
    assert.equal(app.child.exitCode !== null || app.child.signalCode !== null, true);
  });

  it("opens the remembered document directly", async () => {
    const local = await makeTempDir();
    const project = await makeProject({ files: { "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n" } });
    await fs.writeFile(path.join(local, "paper-pal.local.json"), JSON.stringify({ repo: project.root }));
    const app = runApp("scripts/start.mjs", local);
    try {
      const paperPal = at(await app.next());
      assert.equal((await apiOk(paperPal, "/api/bootstrap")).defaultDocument, "main.tex");
    } finally {
      await app.stop();
    }
  });

  it("refuses to switch documents when the server was not started by npm start", async () => {
    const project = await makeProject({ files: { "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n" } });
    const server = await startServer(project.root);
    assert.equal((await apiOk(server, "/api/bootstrap")).canSwitch, false);
    assert.equal((await api(server, "/api/project/switch", { method: "POST" })).status, 409);
    assert.ok(server.alive());
  });
});
