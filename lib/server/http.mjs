// HTTP plumbing: JSON and text responses, request checks (Host, Origin,
// content type), error responses, server-sent events and static files.

import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { redactSecrets } from "../../agent-providers.mjs";
import { isInside } from "../../config.mjs";
import { sha } from "../util.mjs";
import {
  HttpError,
  appRoot,
  host,
  hostIsLoopback,
  insideSourceRoot,
  port,
  publicRoot,
  realRepoRoot,
  repoRoot,
  reviewRoot,
} from "./context.mjs";
import { execFilePromise } from "./processes.mjs";

export const sseClients = new Set();

export function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function text(response, status, value, type = "text/plain; charset=utf-8") {
  response.writeHead(status, {
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(value),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(value);
}

export async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2_000_000) throw new HttpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  if (!body.trim()) return {};
  // A JSON content type cannot be sent cross-origin without a CORS preflight,
  // which this server never answers, so it doubles as CSRF protection.
  if (!/^application\/json\b/i.test(String(request.headers["content-type"] || ""))) {
    throw new HttpError(415, "Request bodies must be sent as application/json.");
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
  return parsed;
}

// Host names this server answers to. Anything else is a DNS-rebinding attempt
// (a web page that points its own domain at 127.0.0.1 to become same-origin)
// or a misdirected request. A deliberately configured non-loopback bind host
// is added as typed. `localPort` is the port the request arrived on, which is
// the port this server listens on.
function allowedHostHeaders(localPort) {
  const names = ["127.0.0.1", "localhost", "[::1]"];
  if (!hostIsLoopback && !["0.0.0.0", "::", "[::]"].includes(host)) {
    names.push(host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);
  }
  const listeningPort = localPort ?? port;
  const allowed = new Set();
  for (const name of names) {
    allowed.add(`${name}:${listeningPort}`.toLowerCase());
    if (Number(listeningPort) === 80) allowed.add(name.toLowerCase());
  }
  return allowed;
}

export function assertAllowedHost(request) {
  const header = String(request.headers.host || "").trim().toLowerCase();
  if (!header || !allowedHostHeaders(request.socket?.localPort).has(header)) {
    throw new HttpError(421, "This server only answers requests addressed to its own local address.");
  }
}

// State-changing requests must come from this app's own page: a matching
// Origin, or, when the client sends no Origin at all (curl, scripts, tests),
// the custom X-Paper-Pal header, which a cross-site form or image cannot set.
export function assertLocalOrigin(request) {
  const origin = request.headers.origin;
  if (origin) {
    const allowed = new Set([...allowedHostHeaders(request.socket?.localPort)].map((value) => `http://${value}`));
    if (!allowed.has(String(origin).toLowerCase())) throw new HttpError(403, "Request origin is not allowed.");
    return;
  }
  if (String(request.headers["x-paper-pal"] || "") !== "1") {
    throw new HttpError(403, "State-changing requests must carry the X-Paper-Pal: 1 header.");
  }
}

// Error text shown in the browser never carries absolute paths from this
// machine (they include the OS user name) or API key values.
export function publicErrorMessage(message) {
  let value = redactSecrets(String(message || ""));
  const roots = [
    [realRepoRoot, "<project>"], [repoRoot, "<project>"], [appRoot, "<app>"],
    [tmpdir(), "<tmp>"], [homedir(), "~"],
  ].filter(([root]) => root && root.length > 1).sort((a, b) => b[0].length - a[0].length);
  for (const [root, label] of roots) value = value.split(root).join(label);
  return value;
}

export function errorResponse(error) {
  if (error instanceof HttpError) return { status: error.status, message: publicErrorMessage(error.message) };
  if (error?.code === "ENOENT" || error?.code === "ENOTDIR" || error?.code === "EISDIR") {
    return { status: 404, message: "The requested file was not found." };
  }
  const internal = !(error instanceof Error)
    || typeof error.code === "string" && /^E[A-Z0-9_]+$/.test(error.code)
    || error instanceof TypeError || error instanceof RangeError
    || error instanceof ReferenceError || error instanceof SyntaxError;
  if (internal) {
    console.error("[request failed]", error instanceof Error ? error.stack || error.message : error);
    return { status: 500, message: "Internal error. See the server log for details." };
  }
  // Everything else is a deliberate, user-facing validation message.
  const message = publicErrorMessage(error.message);
  const conflict = /\b(?:changed|no longer|still (?:being|answering)|already)\b/i.test(message);
  return { status: conflict ? 409 : 400, message };
}

export function emit(event, payload) {
  const message = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) client.write(message);
}

// Content-Security-Policy for the app page. Scripts and styles come only from
// this server (KaTeX is served from /vendor); inline <script> blocks already in
// the page are allowed by hash, never by 'unsafe-inline'. Inline style
// attributes are needed by KaTeX. Frames may show the compiled PDF and the PDF
// of a cited paper on the web.
function pageSecurityPolicy(html) {
  const hashes = [];
  const inlineScript = /<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = inlineScript.exec(html)) !== null) {
    if (match[1].trim()) hashes.push(`'sha256-${createHash("sha256").update(match[1]).digest("base64")}'`);
  }
  return [
    "default-src 'none'",
    `script-src 'self'${hashes.length ? ` ${hashes.join(" ")}` : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self' https: http:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export async function serveStatic(requestPath, response) {
  let requested;
  try {
    requested = requestPath === "/" ? "index.html" : decodeURIComponent(requestPath).replace(/^\/+/, "");
  } catch {
    text(response, 400, "Bad request");
    return;
  }
  const absolute = path.resolve(publicRoot, requested);
  if (requested.includes("\0") || absolute === publicRoot || !isInside(publicRoot, absolute)) {
    text(response, 403, "Forbidden");
    return;
  }
  try {
    const contents = await fs.readFile(absolute);
    const extension = path.extname(absolute).toLowerCase();
    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".mjs": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml; charset=utf-8",
      ".png": "image/png",
      ".ico": "image/x-icon",
      ".woff2": "font/woff2",
    };
    response.writeHead(200, {
      "Content-Type": types[extension] || "application/octet-stream",
      "Content-Length": contents.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...(extension === ".html"
        ? {
            "Content-Security-Policy": pageSecurityPolicy(contents.toString("utf8")),
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
          }
        : {}),
    });
    response.end(contents);
  } catch {
    text(response, 404, "Not found");
  }
}

export async function serveAsset(relativePath, response) {
  const absolute = path.resolve(repoRoot, relativePath || "");
  const extension = path.extname(absolute).toLowerCase();
  const allowedAssets = new Set([".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
  if (!insideSourceRoot(absolute) || !allowedAssets.has(extension)) {
    text(response, 403, "Forbidden");
    return;
  }
  const contents = await fs.readFile(absolute);
  const types = {
    ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml; charset=utf-8",
  };
  response.writeHead(200, {
    "Content-Type": types[extension] || "application/octet-stream",
    "Content-Length": contents.length,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  });
  response.end(contents);
}

export async function serveAssetPreview(relativePath, response) {
  const absolute = path.resolve(repoRoot, relativePath || "");
  if (!insideSourceRoot(absolute) || path.extname(absolute).toLowerCase() !== ".pdf") {
    text(response, 403, "Forbidden");
    return;
  }
  // A sibling `*_preview.png` is often a manually generated, older export.
  // Rendering it here made the inline image disagree with the source PDF that
  // opens on click. Cache only a rasterization of the exact current PDF bytes.
  const pdf = await fs.readFile(absolute);
  const previewRoot = path.join(reviewRoot, "cache", "asset-previews");
  await fs.mkdir(previewRoot, { recursive: true });
  const key = sha(Buffer.concat([Buffer.from(`exact-pdf-v2:${absolute}:`), pdf]));
  const prefix = path.join(previewRoot, key);
  const preview = `${prefix}.png`;
  if (!existsSync(preview)) {
    const result = existsSync("/usr/bin/sips")
      ? await execFilePromise("/usr/bin/sips", ["-s", "format", "png", "--resampleWidth", "1200", absolute, "--out", preview])
      : await execFilePromise("pdftoppm", ["-f", "1", "-singlefile", "-r", "220", "-png", absolute, prefix]);
    if (result.code !== 0 || !existsSync(preview)) {
      throw new HttpError(422, result.code === "ENOENT"
        ? "PDF figures need a rasteriser to be previewed inline: install poppler (pdftoppm). The figure still opens on click."
        : "Could not render the PDF figure preview.");
    }
  }
  const contents = await fs.readFile(preview);
  response.writeHead(200, {
    "Content-Type": "image/png",
    "Content-Length": contents.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(contents);
}

export async function serveKatex(requestPath, response) {
  const requested = requestPath.replace(/^\/vendor\/katex\//, "");
  // Resolve like Node does: in a packaged install npm hoists katex next to
  // Paper Pal instead of into its own node_modules.
  let root = path.join(appRoot, "node_modules/katex/dist");
  try {
    root = path.join(path.dirname(createRequire(import.meta.url).resolve("katex/package.json")), "dist");
  } catch {
    // Keep the conventional location; the request then answers 404.
  }
  const absolute = path.resolve(root, requested);
  const extension = path.extname(absolute).toLowerCase();
  if (absolute === root || !isInside(root, absolute) || !new Set([".js", ".css", ".woff", ".woff2", ".ttf"]).has(extension)) {
    text(response, 403, "Forbidden");
    return;
  }
  const contents = await fs.readFile(absolute);
  const contentTypes = {
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
  };
  response.writeHead(200, {
    "Content-Type": contentTypes[extension],
    "Content-Length": contents.length,
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(contents);
}
