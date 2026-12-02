#!/usr/bin/env node
// `npm start`. Runs Paper Pal on the remembered document, or the start screen
// (scripts/launcher.mjs) when there is none, and switches between the two:
//   - the start screen exits with OPENED once a document is set up;
//   - Paper Pal exits with SWITCH when the author asks for another document.
// Each runs as a child process because the server loads its project when it
// starts; a new project means a new process. Ctrl+C stops whichever runs.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENV, resolveConfigPath, resolveLocalPointer } from "../names.mjs";

export const SWITCH = 75;
export const OPENED = 76;

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let args = process.argv.slice(2);

// A project is named on the command line, or remembered and still set up.
function hasProject(argv) {
  if (argv.some((arg) => /^--(repo|config)(=|$)/.test(arg))) return true;
  const pointer = resolveLocalPointer(appRoot);
  if (!pointer) return false;
  try {
    const repo = JSON.parse(readFileSync(pointer, "utf8"))?.repo;
    return typeof repo === "string" && existsSync(resolveConfigPath(path.resolve(repo)));
  } catch {
    return false;
  }
}

// After a switch, the remembered project decides: drop --repo and --config.
function withoutProject(argv) {
  const kept = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (/^--(repo|config)$/.test(argv[index])) index += 1;
    else if (!/^--(repo|config)=/.test(argv[index])) kept.push(argv[index]);
  }
  return kept;
}

let child = null;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    if (child && child.exitCode === null) child.kill(signal);
    else process.exit(0);
  });
}

function run(script) {
  return new Promise((resolve) => {
    child = spawn(process.execPath, [path.join(appRoot, script), ...args], { stdio: "inherit", env: { ...process.env, [ENV.supervised]: "1" } });
    child.on("exit", (code, signal) => resolve(signal ? 0 : code ?? 0));
    child.on("error", (error) => {
      console.error(error.message);
      resolve(1);
    });
  });
}

let script = hasProject(args) ? "server.mjs" : path.join("scripts", "launcher.mjs");
let chosen = false;
for (;;) {
  const code = await run(script);
  if (stopping) process.exit(0);
  if (code === OPENED) {
    script = "server.mjs";
    chosen = true;
  } else if (code === SWITCH || (code !== 0 && chosen && script === "server.mjs")) {
    // The author asked for another document, or the one just chosen could
    // not be opened (the reason is printed above): the start screen again.
    args = withoutProject(args);
    script = path.join("scripts", "launcher.mjs");
    chosen = false;
  } else {
    process.exit(code);
  }
  // The browser opens the page itself from here on; only the first start
  // honours --open.
  args = args.filter((arg) => arg !== "--open");
}
