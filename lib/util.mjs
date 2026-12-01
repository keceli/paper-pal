// Small helpers shared by the server and the lib/ modules.

import { createHash } from "node:crypto";

export function sha(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A line ending converted between CRLF and LF does not change the passage.
export const withoutCarriageReturns = (text) => String(text).replace(/\r(?=\n)/g, "");
