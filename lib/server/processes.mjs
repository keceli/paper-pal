// Child processes: spawning with captured output, process groups,
// termination, and turning agent failures into messages.

import { execFile, spawn } from "node:child_process";
import { childEnvironment, spawnPlan } from "../../agent-providers.mjs";
import { CONFIG_NAME } from "../../names.mjs";

export function execFilePromise(command, args, options = {}) {
  return new Promise((resolve) => {
    // 1 MB of output unless the caller asks for more (git show of a Word file).
    execFile(command, args, { maxBuffer: 1024 * 1024, ...options }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

// Agent CLIs start helpers of their own (shells, language servers, MCP
// processes). On POSIX every agent child is therefore started as the leader of
// a new process group, and signals go to the whole group so nothing is left
// behind after a timeout, a cancel or a shutdown. Windows has no process
// groups in this sense; there only the child itself is signalled.
const useProcessGroups = process.platform !== "win32";

function signalChild(child, signal) {
  // Windows has no process groups to signal, and CLI agents installed through
  // npm run behind a .cmd shim: killing cmd.exe alone leaves the agent running.
  if (process.platform === "win32" && child.pid) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    } catch {
      // Fall through to the plain kill below.
    }
  }
  if (useProcessGroups && child.paperPalGroup && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error?.code === "ESRCH") return false;
      // EPERM and friends: fall back to the child alone.
    }
  }
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

// SIGTERM first; whatever ignores it is killed outright a few seconds later.
// The SIGKILL goes to the group even when the leader has already exited,
// because a grandchild may have outlived it.
export function terminateChild(child, graceMs = 5000) {
  if (!child) return;
  const grouped = useProcessGroups && child.paperPalGroup;
  if (!grouped && (child.exitCode !== null || child.signalCode)) return;
  signalChild(child, "SIGTERM");
  const timer = setTimeout(() => signalChild(child, "SIGKILL"), graceMs);
  timer.unref?.();
  if (!grouped) child.once("exit", () => clearTimeout(timer));
}

// `input` is written to the child's stdin (this is how every agent receives its
// prompt: argv is far too small for a prompt that embeds a source file). `env`
// defaults to an environment without this app's API keys.
export function spawnCaptured(command, args, { cwd, env = childEnvironment(), input = null, timeoutMs = 300000, label = "The agent run", onChild, group = true } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    // Whether a cap cut the start of the stream off: its first line is then a
    // fragment (see agentFailureMessage).
    let stdoutCut = false;
    let stderrCut = false;
    let child;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...value, stdout, stderr, stdoutCut, stderrCut });
    };
    try {
      const plan = spawnPlan(command, args);
      const grouped = group && useProcessGroups;
      child = spawn(plan.command, plan.args, { cwd, env, shell: false, detached: grouped, ...plan.options });
      child.paperPalGroup = grouped;
      onChild?.(child);
      // A child that exits early closes the pipe; that must not crash us.
      child.stdin?.on("error", () => {});
      // Always close stdin: CLIs wait for more prompt text while it stays open.
      child.stdin?.end(input == null ? undefined : String(input));
    } catch (error) {
      resolve({ code: -1, stdout, stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    // Codex writes its answer to a file and only traces here, but the Claude
    // adapter carries the whole reply on stdout, so this cap has to be well
    // above any proposal or chat turn or the JSON arrives truncated.
    // Decode per stream, not per chunk: a pipe read can end inside a UTF-8
    // character, and decoding that chunk alone would give U+FFFD.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout = `${stdout}${chunk}`;
      if (stdout.length > 400000) [stdout, stdoutCut] = [stdout.slice(-400000), true];
    });
    child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`;
      if (stderr.length > 32000) [stderr, stderrCut] = [stderr.slice(-32000), true];
    });
    child.on("error", (error) => {
      if (!stderr) stderr = error?.code === "ENOENT"
        ? `Could not start "${command}": the program was not found. Check that it is installed and on PATH, then run "npm run doctor".`
        : String(error?.message || error);
      finish({ code: -1, error });
    });
    child.on("close", (code) => finish({ code: code ?? -1 }));
    timer = setTimeout(() => {
      terminateChild(child);
      const message = `${label} timed out after ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}.`;
      finish({ code: -1, error: new Error(message), timedOut: true, timeoutMessage: message });
    }, timeoutMs);
  });
}

// What a failed agent run tells the author. A CLI's stderr is a trace, not a
// message: Codex echoes the whole prompt there (and, cut by the capture cap,
// the trace can start in the middle of its own instructions), and logs every
// reconnect with a timestamp, so the raw tail is a wall of noise that also
// pushes "timed out" out of view. Lead with our own sentence, keep the few
// lines that say what went wrong (once each), and end with what to do. The
// CLI's own error lines ("ERROR: ...", "error: ...") win; timestamped log
// lines and reconnect notices only fill in when there are none, because Codex
// also logs errors it recovers from (a broken MCP server) on every run. The
// hint is chosen from the lines shown only: words like "authorization" in a
// dumped prompt say nothing about this run. The full trace stays in TRACE.log.
export function agentFailureMessage(result, fallback, { timeoutSetting = "agent.timeoutMs" } = {}) {
  const fromStderr = Boolean(result?.stderr);
  const raw = String(result?.stderr || result?.stdout || "")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .split(/\r?\n/);
  const cut = fromStderr ? result?.stderrCut : result?.stdoutCut;
  const lastIndex = raw.findLastIndex((line) => line.trim());
  const entries = raw.map((line, index) => {
    const logged = /^\d{4}-\d\d-\d\dT[\d:.]+Z?\s+(?:ERROR|WARN|INFO)\s+/.exec(line);
    const text = (logged ? line.slice(logged[0].length) : line).trim();
    const marked = !logged && /^error\b\s*:/i.test(text);
    // The first line of a cut capture is the end of something longer, and a
    // long unmarked line before the end is a dumped prompt or configuration.
    // The last line may be long: the API adapter's own message is.
    const noise = !marked && ((cut && index === 0) || (text.length > 300 && index !== lastIndex));
    const error = marked ? cliError(text) : null;
    return {
      text: error?.message || text,
      // The JSON envelope still counts for the hint: its status says what failed.
      envelope: error ? text : "",
      marked,
      apiError: Boolean(error?.api),
      filler: Boolean(logged) || /reconnecting|retrying/i.test(text),
      noise,
    };
  });
  const seen = new Set();
  const lines = entries
    .filter((entry) => entry.text && !entry.noise)
    .reverse()
    .filter((entry) => {
      // "Reconnecting... 2/5" and "3/5" are one message; keep the last of each.
      const key = entry.text.replace(/\d+/g, "#");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .reverse();
  // Up to three lines, the first-ranked first, shown in the order printed.
  const pick = (ranked) => {
    const chosen = new Set();
    for (const group of ranked) {
      for (const entry of [...group].reverse()) if (chosen.size < 3) chosen.add(entry);
    }
    return lines.filter((entry) => chosen.has(entry));
  };
  const errors = lines.filter((entry) => entry.marked && !entry.filler);
  const telling = lines.filter((entry) => /error|fail|denied|unauthori[sz]ed|invalid|cannot|could not|not (?:found|logged|supported|permitted|allowed)|refus|limit|quota|log ?in|warning/i.test(entry.text));
  const chosen = (errors.length
    ? pick([errors.filter((entry) => entry.apiError || entry === errors.at(-1)), errors])
    : telling.length
      ? pick([telling.filter((entry) => !entry.filler), telling])
      : lines.slice(-3));
  const detail = chosen.map((entry) => entry.text).join(" ").slice(0, 600);
  const said = chosen.map((entry) => [entry.text, entry.envelope].filter(Boolean).join("\n")).join("\n");
  // The API adapter already ends its messages with what to check.
  const hint = /\.env\b/.test(said) ? "" : /unexpected argument|unrecognized (?:option|argument)|unknown (?:option|argument)/i.test(said)
    ? "The installed CLI does not accept an option Paper Pal passes: update the CLI to its current version, then Retry."
    : /unauthori[sz]ed|\b401\b|not logged in|log ?in (?:required|again)|please (?:run )?.{0,20}log ?in|invalid api key|authentication/i.test(said)
    ? "The backend is not signed in: sign in to its CLI in a terminal (or check the key in .env), then Retry."
    : /requires? a newer version|(?:upgrade|update) (?:to )?the latest (?:app|cli|version)|unsupported (?:cli|client) version/i.test(said)
    ? "This needs a newer version of the CLI: update it (or choose another model or backend), then Retry."
    : /waiting for network|failed to connect|connection failed|stream disconnected|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed/i.test(said)
      ? "The backend could not reach its service: check the network connection or proxy, then Retry."
      // A 5xx only next to a status word, so that "500 ms" is not one.
      : /\bstatus\b["']?\s*[:=]?\s*(?:50[0234]|529)\b|\bHTTP(?:\/[\d.]+)?\s+(?:50[0234]|529)\b|\b(?:50[0234]|529)\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out|Overloaded)\b|\bAPI Error:\s*(?:50[0234]|529)\b|server_error|service unavailable|overloaded_error|the server had an error/i.test(said)
      ? "The service had an error on its side: wait a minute, then Retry."
      : result?.timedOut
        ? `Retry, or raise ${timeoutSetting} in ${CONFIG_NAME} and restart.`
        : "";
  const head = result?.timedOut ? result.timeoutMessage : "";
  return [head, detail || (head ? "" : fallback), hint].filter(Boolean).join(" ").trim();
}

// "ERROR: {"type":"error","status":400,"error":{"message":"..."}}" is one
// sentence in a JSON envelope: show the sentence, and note that it came from
// the service (it has a status or a type), which ranks it first.
function cliError(line) {
  const body = line.replace(/^error\b\s*:\s*/i, "");
  if (!body.startsWith("{")) return null;
  try {
    const value = JSON.parse(body);
    const inner = value?.error && typeof value.error === "object" ? value.error : value;
    const message = typeof value?.error === "string" ? value.error : inner?.message ?? value?.message;
    if (typeof message !== "string" || !message.trim()) return null;
    return { message: message.trim(), api: [value?.status, value?.type, inner?.status, inner?.type].some((field) => field != null) };
  } catch {
    return null;
  }
}
