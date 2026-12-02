#!/usr/bin/env node
// The start screen: what `npm start` shows when no document is open. It lists
// recent documents, opens the system's file dialog to choose one, lets the
// author pick the agent, sets the document's folder up (scripts/setup.mjs), and
// then exits with OPENED so that scripts/start.mjs starts Paper Pal on it.
//
// It serves only public/start.html, start.js, styles.css and the fonts, and
// answers on 127.0.0.1 with the same Host, Origin and content-type checks as
// the app.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, promises as fs, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PROVIDERS, API_PROVIDERS, PROVIDER_TABLE, childEnvironment, describeProvider, firstUsableProvider } from "../agent-providers.mjs";
import { portFromArguments, readRecentDocuments, recordRecentDocument } from "../config.mjs";
import { loadEnvFile } from "../env.mjs";
import { APP_NAME, CONFIG_NAME, LOCAL_POINTER_NAME, localDir, resolveConfigPath } from "../names.mjs";

export const OPENED = 76;
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicRoot = path.join(appRoot, "public");
const DOCUMENT_EXTENSIONS = [".docx", ".tex", ".md"];

loadEnvFile(appRoot);
let port;
try {
  port = portFromArguments();
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

class LauncherError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---- Recent documents and the remembered project ----

async function remember(documentPath) {
  await recordRecentDocument(appRoot, documentPath);
  await fs.mkdir(localDir(appRoot), { recursive: true });
  await fs.writeFile(path.join(localDir(appRoot), LOCAL_POINTER_NAME), `${JSON.stringify({ repo: path.dirname(documentPath) }, null, 2)}\n`, "utf8");
}

// ---- Documents ----

// A manuscript the author chose: an existing .docx, .tex or .md file.
function documentAt(value) {
  const raw = String(value || "").trim().replace(/^~(?=$|[\\/])/, process.env.HOME || process.env.USERPROFILE || "~");
  if (!raw) throw new LauncherError(400, "Choose a document first.");
  const absolute = path.resolve(raw);
  if (!DOCUMENT_EXTENSIONS.includes(path.extname(absolute).toLowerCase())) throw new LauncherError(415, "Choose a Word (.docx), LaTeX (.tex) or Markdown (.md) file.");
  if (path.basename(absolute).startsWith("~$")) throw new LauncherError(400, "That is Word's lock file; choose the document itself.");
  if (!statSync(absolute, { throwIfNoEntry: false })?.isFile()) throw new LauncherError(404, "That file does not exist.");
  return absolute;
}

// What opening this document means: its folder becomes the project. Other
// manuscripts in the same folder appear in the document list too, which is
// worth a warning in a folder such as Downloads.
function describeDocument(absolute) {
  const folder = path.dirname(absolute);
  const configured = existsSync(resolveConfigPath(folder));
  let others = 0;
  try {
    others = readdirSync(folder).filter((name) => name !== path.basename(absolute) && !name.startsWith("~$") && DOCUMENT_EXTENSIONS.includes(path.extname(name).toLowerCase())).length;
  } catch {
    // An unreadable folder is reported when the document is opened.
  }
  let provider = null;
  if (configured) {
    try {
      provider = JSON.parse(readFileSync(resolveConfigPath(folder), "utf8"))?.agent?.provider || null;
    } catch {
      provider = null;
    }
  }
  return { path: absolute, name: path.basename(absolute), folder, configured, provider, otherDocuments: others };
}

// ---- The agent ----

// Ready agents first, in the table's order.
function providerChoices() {
  const choices = AGENT_PROVIDERS.map((id) => {
    const row = PROVIDER_TABLE[id];
    // An API provider is judged with a placeholder model: the model is what
    // the author types here, so its absence is not a reason to show.
    const state = describeProvider(id, row.kind === "api" ? { [id]: { model: "-" } } : {});
    return { id, label: state.label, kind: row.kind, ready: state.available, reason: state.reason, needsModel: row.kind === "api" };
  });
  return [...choices.filter((item) => item.ready), ...choices.filter((item) => !item.ready)];
}

// ---- The system's file dialog ----

function dialogCommand() {
  const title = `Choose a document for ${APP_NAME}`;
  if (process.platform === "darwin") {
    // Asked of the frontmost application (the browser), so the dialog opens
    // in front of it instead of behind.
    return ["osascript", [
      "-e", "tell application (path to frontmost application as text)",
      "-e", `set chosen to choose file with prompt "${title}" of type {"org.openxmlformats.wordprocessingml.document", "docx", "public.tex", "tex", "net.daringfireball.markdown", "md"}`,
      "-e", "end tell",
      "-e", "POSIX path of chosen",
    ]];
  }
  if (process.platform === "win32") {
    return ["powershell.exe", ["-NoProfile", "-STA", "-Command",
      `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = '${title}'; $d.Filter = 'Documents|*.docx;*.tex;*.md'; if ($d.ShowDialog() -eq 'OK') { $d.FileName }`]];
  }
  const which = (name) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0;
  if (which("zenity")) return ["zenity", ["--file-selection", `--title=${title}`, "--file-filter=Documents | *.docx *.tex *.md"]];
  if (which("kdialog")) return ["kdialog", ["--getopenfilename", process.env.HOME || ".", "*.docx *.tex *.md"]];
  return null;
}

function chooseWithDialog() {
  const command = dialogCommand();
  if (!command) throw new LauncherError(501, "No file dialog is available here; paste the document's path instead.");
  return new Promise((resolve) => {
    execFile(command[0], command[1], { env: childEnvironment(), timeout: 10 * 60 * 1000, windowsHide: false }, (error, stdout) => {
      const chosen = String(stdout || "").trim();
      resolve(!error && chosen ? { path: chosen } : { cancelled: true });
    });
  });
}

// ---- Opening ----

function runSetup(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(appRoot, "scripts", "setup.mjs"), ...args, "--json", "--no-remember"], { env: process.env, timeout: 60_000 }, (error, stdout) => {
      let value = null;
      try {
        value = JSON.parse(String(stdout || ""));
      } catch {
        value = null;
      }
      resolve({ ok: !error && value?.ok !== false, message: value?.error?.message || null });
    });
  });
}

async function openDocument({ path: chosen, provider, model }) {
  const absolute = documentAt(chosen);
  const { folder, configured } = describeDocument(absolute);
  const document = path.basename(absolute);
  const wanted = provider ? String(provider).toLowerCase() : null;
  if (wanted && !AGENT_PROVIDERS.includes(wanted)) throw new LauncherError(400, "Choose one of the listed agents.");
  const modelId = String(model || "").trim();
  if (wanted && API_PROVIDERS.includes(wanted) && !modelId) throw new LauncherError(400, `Type the model id to use with ${PROVIDER_TABLE[wanted].label}.`);
  if (!configured) {
    // The project is named after the document, not its folder ("Downloads").
    const title = path.basename(document, path.extname(document));
    const result = await runSetup([folder, "--main", document, "--title", title, ...(wanted ? ["--provider", wanted] : []), ...(modelId ? ["--model", modelId] : [])]);
    if (!result.ok) throw new LauncherError(422, result.message || `Could not set up ${document}.`);
  } else {
    // The folder is set up already: open this document first, and use the
    // agent chosen here. Nothing else in the file changes.
    const configPath = resolveConfigPath(folder);
    let config;
    try {
      config = JSON.parse(await fs.readFile(configPath, "utf8"));
    } catch {
      throw new LauncherError(422, `${CONFIG_NAME} in that folder is not valid JSON; fix it or delete it, then try again.`);
    }
    const relative = path.relative(path.resolve(folder, config.sourceRoot || "."), absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new LauncherError(422, `${document} is outside the folder ${CONFIG_NAME} allows; open the document it names instead.`);
    config.ui = { ...(config.ui || {}), initialDocument: path.relative(folder, absolute).split(path.sep).join("/") };
    if (wanted) {
      config.agent = { ...(config.agent || {}), provider: wanted };
      if (modelId) config[wanted] = { ...(config[wanted] || {}), model: modelId };
    }
    const temporary = `${configPath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await fs.rename(temporary, configPath);
  }
  await remember(absolute);
  return { opened: absolute };
}

// ---- HTTP ----

const STATIC = new Map([
  ["/", ["start.html", "text/html; charset=utf-8"]],
  ["/start.js", ["start.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
]);
const SECURITY_POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function allowedHosts(localPort) {
  return new Set(["127.0.0.1", "localhost", "[::1]"].map((name) => `${name}:${localPort}`));
}

function send(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 100_000) throw new LauncherError(413, "Request body is too large.");
  }
  if (!text.trim()) return {};
  if (!/^application\/json\b/i.test(String(request.headers["content-type"] || ""))) throw new LauncherError(415, "Request bodies must be sent as application/json.");
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Reported below.
  }
  throw new LauncherError(400, "Request body must be a JSON object.");
}

let opening = false;
const server = createServer(async (request, response) => {
  try {
    const localPort = request.socket.localPort;
    if (!allowedHosts(localPort).has(String(request.headers.host || "").toLowerCase())) throw new LauncherError(421, "This server only answers requests addressed to its own local address.");
    const url = new URL(request.url || "/", `http://127.0.0.1:${localPort}`);
    if (request.method !== "GET" && request.method !== "HEAD") {
      const origin = request.headers.origin;
      if (origin ? !allowedHosts(localPort).has(String(origin).toLowerCase().replace(/^http:\/\//, "")) : request.headers["x-paper-pal"] !== "1") {
        throw new LauncherError(403, "Request origin is not allowed.");
      }
    }
    if (request.method === "GET" && url.pathname === "/api/health") return send(response, 200, { ok: true, startScreen: true });
    if (request.method === "GET" && url.pathname === "/api/start") {
      const recent = (await readRecentDocuments(appRoot)).map((item) => {
        const exists = statSync(item.path, { throwIfNoEntry: false })?.isFile() ?? false;
        return { path: item.path, name: path.basename(item.path), folder: path.dirname(item.path), openedAt: item.openedAt, exists };
      });
      const usable = firstUsableProvider();
      return send(response, 200, { recent, providers: providerChoices(), suggestedProvider: usable, dialog: Boolean(dialogCommand()) });
    }
    if (request.method === "POST" && url.pathname === "/api/start/choose") {
      await readBody(request);
      return send(response, 200, await chooseWithDialog());
    }
    if (request.method === "POST" && url.pathname === "/api/start/inspect") {
      const body = await readBody(request);
      return send(response, 200, describeDocument(documentAt(body.path)));
    }
    if (request.method === "POST" && url.pathname === "/api/start/open") {
      const body = await readBody(request);
      if (opening) throw new LauncherError(409, "A document is already being opened.");
      opening = true;
      try {
        const result = await openDocument(body);
        send(response, 200, result);
        // Hand over to Paper Pal once the answer is out.
        response.on("finish", () => setTimeout(() => process.exit(OPENED), 50));
        return;
      } finally {
        opening = false;
      }
    }
    const file = request.method === "GET" ? STATIC.get(url.pathname) || (url.pathname.startsWith("/fonts/") && /^[\w.-]+\.woff2$/.test(url.pathname.slice(7)) ? [`fonts/${url.pathname.slice(7)}`, "font/woff2"] : null) : null;
    if (file) {
      const contents = await fs.readFile(path.join(publicRoot, file[0]));
      response.writeHead(200, { "Content-Type": file[1], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": SECURITY_POLICY, "Referrer-Policy": "no-referrer" });
      return response.end(contents);
    }
    // Any other page of the app (a bookmarked URL) shows the start screen.
    if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
      response.writeHead(302, { Location: "/" });
      return response.end();
    }
    throw new LauncherError(404, "Open a document first.");
  } catch (error) {
    send(response, error instanceof LauncherError ? error.status : 500, { error: error instanceof LauncherError ? error.message : "Something went wrong on the start screen." });
  }
});

server.on("error", (error) => {
  console.error(error?.code === "EADDRINUSE" ? `Port ${port} is already in use. Stop the other Paper Pal, or start with --port <number>.` : `The start screen could not start: ${error?.message || error}`);
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  const address = `http://127.0.0.1:${server.address().port}`;
  console.log([`${APP_NAME} is running at ${address}`, "  No document is open: choose one in the browser.", "  Press Ctrl+C to stop."].join("\n"));
  if (process.argv.includes("--open")) {
    const [command, args] = process.platform === "darwin" ? ["open", [address]] : process.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", "start", "", address]] : ["xdg-open", [address]];
    execFile(command, args, { env: childEnvironment() }, () => {});
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
