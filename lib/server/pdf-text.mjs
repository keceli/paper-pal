// The text of a PDF, page by page, read by pdf.js in a child process
// (pdf-text-worker.mjs) with a time limit and a memory cap.

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { childEnvironment } from "../../agent-providers.mjs";
import { HttpError } from "./context.mjs";
import { spawnCaptured } from "./processes.mjs";

const WORKER = fileURLToPath(new URL("./pdf-text-worker.mjs", import.meta.url));
const TIMEOUT_MS = 60_000;
const MEMORY_MB = 768;
export const MAX_PDF_BYTES = 50 * 1024 * 1024;

// `scratch` is a folder Paper Pal owns, for the worker's output file.
export async function pdfPages(absolutePath, scratch) {
  const stat = await fs.stat(absolutePath);
  if (stat.size > MAX_PDF_BYTES) throw new HttpError(413, `${path.basename(absolutePath)} is larger than 50 MB; use a smaller PDF or a text copy.`);
  await fs.mkdir(scratch, { recursive: true });
  const output = path.join(scratch, `pdf-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  try {
    const result = await spawnCaptured(process.execPath, [`--max-old-space-size=${MEMORY_MB}`, WORKER, absolutePath, output], {
      env: childEnvironment(),
      timeoutMs: TIMEOUT_MS,
      label: `Reading ${path.basename(absolutePath)}`,
    });
    if (result.timedOut) throw new HttpError(422, `${path.basename(absolutePath)} took longer than a minute to read; use a text copy instead.`);
    if (result.code !== 0) {
      const reason = String(result.stderr || "").trim().split("\n").at(-1);
      throw new HttpError(422, reason === "PDF_PASSWORD"
        ? `${path.basename(absolutePath)} is password-protected; save a copy without a password.`
        : `${path.basename(absolutePath)} could not be read as a PDF; check that it opens, or use a text copy.`);
    }
    const { pages } = JSON.parse(await fs.readFile(output, "utf8"));
    return Array.isArray(pages) ? pages.map(String) : [];
  } finally {
    await fs.rm(output, { force: true }).catch(() => {});
  }
}
