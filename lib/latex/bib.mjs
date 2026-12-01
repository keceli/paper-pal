// BibTeX parsing: entries, @string values, month abbreviations.
// Pure functions: no file system, no server state.

import { braceGroupAt } from "./scan.mjs";

// BibTeX predefines the month abbreviations (month = nov, jan # " 2020").
const bibMonths = Object.assign(Object.create(null), Object.fromEntries(["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
  .map((month) => [month.slice(0, 3), month[0].toUpperCase() + month.slice(1)])));

// One field value at `at`: {braced}, "quoted" (ends at a " outside braces
// that is not \"), a number, or an @string name, joined with #. Returns the
// value with its TeX braces kept, and where reading stopped. Nothing is read
// past `limit`, the end of the entry, so an unclosed quote or brace costs
// one entry and not the rest of the file.
function readBibValue(bib, at, strings, limit) {
  let value = "";
  let cursor = at;
  for (;;) {
    while (/\s/.test(bib[cursor] || "")) cursor += 1;
    if (bib[cursor] === "{") {
      const group = braceGroupAt(bib, cursor);
      if (!group || group.end > limit) return { value: value + bib.slice(cursor + 1, limit), end: limit };
      value += group.value;
      cursor = group.end;
    } else if (bib[cursor] === "\"") {
      let depth = 0;
      let close = cursor + 1;
      for (; close < limit; close += 1) {
        if (bib[close] === "{" && bib[close - 1] !== "\\") depth += 1;
        if (bib[close] === "}" && bib[close - 1] !== "\\") depth -= 1;
        if (depth < 0 || (bib[close] === "\"" && bib[close - 1] !== "\\" && depth === 0)) break;
      }
      value += bib.slice(cursor + 1, close);
      if (close >= limit || depth < 0) return { value, end: close };
      cursor = close + 1;
    } else {
      const token = /^[^\s,#{}()"=]+/.exec(bib.slice(cursor, cursor + 200))?.[0] || "";
      if (!token) return { value, end: cursor };
      // An undefined name is empty, as in BibTeX.
      const name = token.toLowerCase();
      value += /^\d+$/.test(token) ? token : strings[name] ?? bibMonths[name] ?? "";
      cursor += token.length;
    }
    while (/\s/.test(bib[cursor] || "")) cursor += 1;
    if (bib[cursor] !== "#") return { value, end: cursor };
    cursor += 1;
  }
}

// Every entry of one .bib file as { key, fields } with lower-cased field
// names, so a lookup of "title" never lands inside "booktitle". Entries may
// use ( ) instead of { }; @string defines names for later values; @comment
// and @preamble carry no reference.
export function parseBibEntries(bib) {
  // No prototype: a field or macro named "constructor" is just a name.
  const strings = Object.create(null);
  const entries = [];
  const entryPattern = /@\s*([A-Za-z]+)\s*([{(])/g;
  let match;
  while ((match = entryPattern.exec(bib)) !== null) {
    const type = match[1].toLowerCase();
    const closer = match[2] === "{" ? "}" : ")";
    let cursor = entryPattern.lastIndex;
    if (type === "comment" || type === "preamble") {
      // Unbalanced: carry on right after the opener, as BibTeX does.
      if (match[2] === "{") {
        cursor = braceGroupAt(bib, cursor - 1)?.end ?? cursor;
      } else {
        const close = bib.indexOf(")", cursor);
        cursor = close < 0 ? cursor : close + 1;
      }
      entryPattern.lastIndex = cursor;
      continue;
    }
    let key = "";
    if (type !== "string") {
      const keyMatch = /^\s*([^,\s{}()]*)\s*/.exec(bib.slice(cursor, cursor + 500));
      key = keyMatch[1];
      cursor += keyMatch[0].length;
    }
    // The entry ends at its closing brace. A ( ) entry, or one whose braces
    // do not balance, ends at the next line that starts with @.
    const braceEnd = match[2] === "{" ? braceGroupAt(bib, entryPattern.lastIndex - 1)?.end || 0 : 0;
    const nextEntry = /\n[ \t]*@/g;
    nextEntry.lastIndex = cursor;
    const limit = braceEnd ? braceEnd - 1 : nextEntry.exec(bib)?.index ?? bib.length;
    const fields = Object.create(null);
    for (;;) {
      while (/[\s,]/.test(bib[cursor] || "")) cursor += 1;
      // A commented-out field line, as biber reads it.
      if (bib[cursor] === "%") {
        const lineEnd = bib.indexOf("\n", cursor);
        cursor = lineEnd < 0 ? bib.length : lineEnd;
        continue;
      }
      if (cursor >= limit || bib[cursor] === closer) break;
      const nameMatch = /^([^\s,=#{}()"]+)\s*=/.exec(bib.slice(cursor, cursor + 200));
      if (!nameMatch) {
        // Stray text: skip to the next comma outside braces and keep reading.
        let depth = 0;
        for (; cursor < limit; cursor += 1) {
          if (bib[cursor] === "{") depth += 1;
          if (bib[cursor] === "}") depth = Math.max(0, depth - 1);
          if (depth === 0 && (bib[cursor] === "," || bib[cursor] === closer)) break;
        }
        continue;
      }
      const read = readBibValue(bib, cursor + nameMatch[0].length, strings, limit);
      fields[nameMatch[1].toLowerCase()] ??= read.value;
      cursor = read.end;
    }
    if (bib[cursor] === closer) cursor += 1;
    cursor = Math.max(cursor, braceEnd);
    if (type === "string") Object.assign(strings, fields);
    else if (key) entries.push({ key, fields });
    entryPattern.lastIndex = Math.max(cursor, entryPattern.lastIndex);
  }
  return entries;
}

// url and doi are verbatim in BibTeX: a % is part of the address, not a TeX
// comment. Drop braces, line breaks and the escapes some exporters add.
export function bibVerbatim(value) {
  return value.replace(/\\([%_&#$~])/g, "$1").replace(/[{}\s]/g, "");
}

// Split at a pattern only outside braces: "and", spaces and commas inside
// {Barnes and Noble} or {Open Pasture Collective} belong to one name.
export function splitBibTopLevel(value, separator) {
  let depth = 0;
  let masked = "";
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "{" && value[index - 1] !== "\\") depth += 1;
    masked += depth > 0 ? "_" : value[index];
    if (value[index] === "}" && value[index - 1] !== "\\") depth = Math.max(0, depth - 1);
  }
  const parts = [];
  let start = 0;
  for (const found of masked.matchAll(separator)) {
    parts.push(value.slice(start, found.index));
    start = found.index + found[0].length;
  }
  parts.push(value.slice(start));
  return parts;
}
