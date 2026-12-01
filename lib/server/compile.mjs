// Git status and the LaTeX compile: scheduling, running and summarising
// errors.

import { spawn } from "node:child_process";
import path from "node:path";
import { childEnvironment, spawnPlan } from "../../agent-providers.mjs";
import { config, repoRoot } from "./context.mjs";
import { emit, publicErrorMessage } from "./http.mjs";
import { execFilePromise } from "./processes.mjs";

export let compileState = {
  status: "idle",
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  log: "",
  pdfVersion: Date.now(),
};

let compileTimer = null;

export async function gitStatus() {
  const result = await execFilePromise("git", ["status", "--short", "--untracked-files=normal"], { cwd: repoRoot, env: childEnvironment() });
  // A non-zero exit means "not a git repository" or "git is not installed":
  // neither is a dirty working tree.
  if (result.code !== 0) return { available: false, clean: true, count: 0, lines: [] };
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  return { available: true, clean: lines.length === 0, count: lines.length, lines: lines.slice(0, 80) };
}

export function scheduleCompile(delay = 900) {
  if (config.latex?.enabled === false) return;
  clearTimeout(compileTimer);
  compileTimer = setTimeout(() => { void compilePdf(); }, delay);
}

let compileDirty = false;

export async function compilePdf() {
  if (config.latex?.enabled === false) {
    compileState = { ...compileState, status: "disabled", log: "PDF compilation is disabled in configuration." };
    return compileState;
  }
  if (compileState.status === "running") {
    // The source changed while a compile was in flight: compile once more when
    // it finishes, otherwise the PDF stays one edit behind.
    compileDirty = true;
    return compileState;
  }
  compileDirty = false;
  compileState = { ...compileState, status: "running", startedAt: new Date().toISOString(), log: "", exitCode: null };
  emit("compile", compileState);
  const cwd = path.resolve(repoRoot, config.latex.cwd);
  let log = "";
  let finished = false;
  const finish = (next) => {
    if (finished) return;
    finished = true;
    compileState = { ...compileState, finishedAt: new Date().toISOString(), ...next };
    emit("compile", compileState);
    if (compileDirty) scheduleCompile(200);
  };
  let child;
  try {
    const plan = spawnPlan(config.latex.command, config.latex.args);
    // LaTeX never needs this app's API keys.
    child = spawn(plan.command, plan.args, { cwd, env: childEnvironment(), shell: false, ...plan.options });
  } catch (error) {
    finish({ status: "failed", exitCode: -1, log: publicErrorMessage(error?.message || String(error)) });
    return compileState;
  }
  child.stdin?.end();
  // Decode per stream so a character split across two reads stays intact.
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => { log = `${log}${chunk}`.slice(-24000); });
  child.stderr?.on("data", (chunk) => { log = `${log}${chunk}`.slice(-24000); });
  // "error" (for example ENOENT) is followed by "close"; the first one wins so
  // the explanation is not overwritten by an empty log.
  child.on("error", (error) => {
    finish({
      status: "failed",
      exitCode: -1,
      log: error?.code === "ENOENT"
        ? `"${config.latex.command}" was not found. Install a TeX distribution that provides it (TeX Live, MacTeX or MiKTeX), set latex.command in the project configuration, or disable compilation with latex.enabled: false.`
        : publicErrorMessage(error?.message || String(error)),
    });
  });
  child.on("close", (code) => {
    finish({
      status: code === 0 ? "succeeded" : "failed",
      exitCode: code,
      log: code === 0 ? log : `${latexErrorSummary(log)}${log}`,
      pdfVersion: code === 0 ? Date.now() : compileState.pdfVersion,
    });
  });
  return compileState;
}

// A failed latexmk run ends in a page of boilerplate; the lines that say what is
// wrong ("! Undefined control sequence." and the "l.18 …" below it) are far
// above. Put them first so the author does not have to dig.
function latexErrorSummary(log) {
  const lines = String(log || "").split(/\r?\n/);
  const found = [];
  for (let index = 0; index < lines.length && found.length < 5; index += 1) {
    if (!/^! /.test(lines[index])) continue;
    const where = lines.slice(index + 1, index + 10).find((line) => /^l\.\d+ /.test(line));
    const entry = where ? `${lines[index]}\n    ${where.trim()}` : lines[index];
    if (!found.includes(entry)) found.push(entry);
  }
  return found.length ? `LaTeX errors:\n${found.join("\n")}\n\nFull compiler output:\n` : "";
}
