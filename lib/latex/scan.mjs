// Low-level LaTeX scanning shared by the block parser and the display
// renderer: masking comments and verbatim, matching braces and brackets,
// finding the end of an environment. Pure functions; imports only lib/util.mjs.

import { escapeRegExp } from "../util.mjs";

// Environments whose body is not LaTeX prose: nothing inside them is a
// comment, a heading, math or an \input.
const VERBATIM_ENVIRONMENTS = /^(?:verbatim\*?|Verbatim\*?|BVerbatim|LVerbatim|lstlisting|minted|comment|filecontents\*?|CCSXML)$/;

// \ifsomething commands that do not pair with \fi (amsmath's \iff, ifthen and etoolbox tests).
const NOT_A_TEX_CONDITIONAL = /^(?:iff|ifthenelse|ifdef\w*|ifundef|ifcsdef|ifcsundef|ifstr\w+|ifblank|ifbool|iftoggle|ifnum\w+|ifdim\w+)$/;

// The same text with everything TeX would not read as LaTeX replaced by
// spaces: % comments, the body of verbatim-like environments, \verb and
// \lstinline arguments, and text switched off with \iffalse ... \fi. Line
// breaks stay, and the result has the same length, so an offset found in the
// masked text is the offset in the source. Used to look for structure (math,
// floats, includes, braces) without being fooled by text that only looks like it.
export function maskLatex(source) {
  if (!/%|\\verb|\\lstinline|\\mintinline|\\iffalse|\\begin\{(?:[vV]erbatim|BVerbatim|LVerbatim|lstlisting|minted|comment|filecontents|CCSXML)/.test(source)) return source;
  const out = source.split("");
  const blank = (from, to) => {
    for (let index = from; index < to; index += 1) {
      if (out[index] !== "\n" && out[index] !== "\r") out[index] = " ";
    }
  };
  const lineEnd = (from) => {
    const newline = source.indexOf("\n", from);
    return newline < 0 ? source.length : newline;
  };
  let cursor = 0;
  let openConditionals = 0;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "%") {
      const end = lineEnd(cursor);
      blank(cursor, end);
      cursor = end;
      continue;
    }
    if (character !== "\\") {
      cursor += 1;
      continue;
    }
    const command = /^\\([A-Za-z@]+)\*?/.exec(source.slice(cursor, cursor + 48));
    if (!command) {
      cursor += 2;
      continue;
    }
    let after = cursor + command[0].length;
    const name = command[1];
    if (name === "verb" || name === "lstinline" || name === "mintinline") {
      if (name !== "verb") {
        if (source[after] === "[") {
          const close = source.indexOf("]", after);
          if (close >= 0 && close < lineEnd(after)) after = close + 1;
        }
        if (name === "mintinline" && source[after] === "{") {
          const close = source.indexOf("}", after);
          if (close >= 0 && close < lineEnd(after)) after = close + 1;
        }
      }
      const delimiter = source[after];
      if (delimiter === "{" && name !== "verb") {
        const group = braceGroupAt(source, after);
        if (group) {
          blank(group.start, group.contentEnd);
          cursor = group.end;
          continue;
        }
      } else if (delimiter && !/[\sA-Za-z*]/.test(delimiter)) {
        const close = source.indexOf(delimiter, after + 1);
        if (close >= 0 && close <= lineEnd(after)) {
          blank(after + 1, close);
          cursor = close + 1;
          continue;
        }
      }
      cursor = after;
      continue;
    }
    if (name === "url" || name === "nolinkurl" || name === "path" || name === "href") {
      // A % inside a web address is part of the address, not a comment.
      const group = source[after] === "{" ? braceGroupAt(source, after) : null;
      if (group && !group.value.includes("\n")) {
        cursor = group.end;
        continue;
      }
      cursor = after;
      continue;
    }
    if (name === "begin") {
      const environment = /^\{([^{}\n]*)\}/.exec(source.slice(after, after + 48));
      if (environment && VERBATIM_ENVIRONMENTS.test(environment[1])) {
        const bodyStart = after + environment[0].length;
        const endAt = source.indexOf(`\\end{${environment[1]}}`, bodyStart);
        if (endAt >= 0) {
          blank(bodyStart, endAt);
          cursor = endAt;
          continue;
        }
      }
      cursor = after;
      continue;
    }
    // A few \iffalse without a \fi are tolerated; after that the file is not
    // worth another scan to its end for each one.
    if (name === "iffalse" && openConditionals < 8) {
      const conditional = /\\(if[A-Za-z@]*|fi)(?![A-Za-z@])/g;
      conditional.lastIndex = after;
      let depth = 1;
      let match;
      let closeAt = -1;
      while ((match = conditional.exec(source)) !== null) {
        if (match[1] === "fi") {
          depth -= 1;
          if (depth === 0) {
            closeAt = match.index;
            break;
          }
        } else if (!NOT_A_TEX_CONDITIONAL.test(match[1])) depth += 1;
      }
      if (closeAt >= 0) {
        blank(after, closeAt);
        cursor = closeAt;
        continue;
      }
      openConditionals += 1;
    }
    cursor = after;
  }
  return out.join("");
}

// Where the environment opened just before `from` ends (the offset after its
// \end{name}), counting nested environments of the same name. -1 when open.
export function environmentEnd(masked, name, from) {
  const token = new RegExp(`\\\\(begin|end)\\{${escapeRegExp(name)}\\}`, "g");
  token.lastIndex = from;
  let depth = 1;
  let match;
  while ((match = token.exec(masked)) !== null) {
    depth += match[1] === "begin" ? 1 : -1;
    if (depth === 0) return match.index + match[0].length;
  }
  return -1;
}

// The end of a [ ... ] argument that opens at `openAt`, skipping brackets
// inside braces. -1 when it does not close before a blank line.
export function bracketEnd(value, openAt) {
  if (value[openAt] !== "[") return -1;
  let depth = 0;
  // An optional argument is short; the cap keeps a stray "[" cheap.
  const limit = Math.min(value.length, openAt + 4000);
  for (let cursor = openAt + 1; cursor < limit; cursor += 1) {
    const character = value[cursor];
    if (character === "\\") cursor += 1;
    else if (character === "{") depth += 1;
    else if (character === "}") depth -= 1;
    else if (character === "]" && depth <= 0) return cursor;
    else if (character === "\n" && /^[ \t\r]*\n/.test(value.slice(cursor + 1))) return -1;
  }
  return -1;
}

// True when the character at `index` is escaped by an odd run of backslashes
// before it. In "\\}" the two backslashes are a line break and the brace is real.
export function escapedAt(value, index) {
  let count = 0;
  for (let at = index - 1; at >= 0 && value[at] === "\\"; at -= 1) count += 1;
  return count % 2 === 1;
}

export function braceGroupAt(value, openAt) {
  if (value[openAt] !== "{") return null;
  let depth = 0;
  for (let cursor = openAt; cursor < value.length; cursor += 1) {
    if (value[cursor] === "{" && !escapedAt(value, cursor)) depth += 1;
    if (value[cursor] === "}" && !escapedAt(value, cursor)) {
      depth -= 1;
      if (depth === 0) {
        return {
          value: value.slice(openAt + 1, cursor),
          start: openAt + 1,
          contentEnd: cursor,
          end: cursor + 1,
        };
      }
    }
  }
  return null;
}
