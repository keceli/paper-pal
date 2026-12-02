// Reading and writing the zip package of a .docx with fflate. Entries keep
// their order. Uncompressed size is capped so that a crafted file cannot
// exhaust memory.

import { unzipSync, zipSync } from "fflate";

const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

// Map of entry name -> Uint8Array, in package order.
export function readPackage(bytes) {
  let total = 0;
  let entries;
  try {
    entries = unzipSync(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), {
      filter(file) {
        total += file.originalSize;
        if (total > MAX_TOTAL_BYTES) throw new Error("This Word file is too large to open (over 256 MB uncompressed).");
        return true;
      },
    });
  } catch (error) {
    if (/too large/.test(error?.message)) throw error;
    throw new Error("This file is not a readable Word document (the zip package could not be opened).");
  }
  return new Map(Object.entries(entries));
}

export function writePackage(entries) {
  return zipSync(Object.fromEntries(entries), { level: 6 });
}

const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();

export function entryText(entries, name) {
  const bytes = entries.get(name);
  if (!bytes) throw new Error(`This Word file has no ${name}.`);
  return decoder.decode(bytes);
}

export function setEntryText(entries, name, text) {
  entries.set(name, encoder.encode(text));
}
