// LaTeX source -> blocks. Masks comments and verbatim, finds environments and
// includes, splits a file into blocks that tile the source exactly, and
// classifies each block. Pure functions: no file system, no server state.

import path from "node:path";
import { latexToDisplay } from "./display.mjs";
import { braceGroupAt, bracketEnd, environmentEnd, escapedAt, maskLatex } from "./scan.mjs";
import { escapeRegExp, sha } from "../util.mjs";

// A sectioning command up to the brace that opens its title. The optional
// short title of \section[short]{long} is skipped: the long title is the text
// the author reads and edits, the short one stays untouched in the source.
export const HEADING_OPEN_PATTERN = /^\s*\\(?:section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]\n]*\]\s*)?\{/i;

export const HEADING_COMMAND_PATTERN = /^\\(section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]\n]*\]\s*)?\{/i;

// Environments whose \begin/\end lines are wrappers around ordinary prose: the
// wrapper becomes its own hidden block and the text inside is parsed normally,
// so an inline abstract and every \item of a list are visible and editable.
const PROSE_WRAPPERS = "abstract|itemize|enumerate|description";

const LIST_WRAPPERS = new Set(["itemize", "enumerate", "description"]);

// Wrappers that only group text (no label of their own in the page).
const TRANSPARENT_WRAPPERS = "approvedcontent|draftcontent|subequations|sloppypar|appendices|flushleft|flushright|multicols\\*?|spacing|CJK\\*?";

// Wrappers the page labels or sets apart: quotations, centred text, keywords,
// acknowledgements and the usual theorem-like names. \newtheorem declarations
// in the same file add to this list (see declaredTheoremNames).
const LABELLED_WRAPPERS = "quote|quotation|verse|center|keywords|IEEEkeywords|keyword|ack|acks|acknowledgments|acknowledgements|acknowledgement|acknowledgment|credits"
  + "|theorem|lemma|proposition|corollary|definition|proof|remark|example|claim|conjecture|assumption|observation|fact|note|notation|problem|exercise|solution|axiom|property|hypothesis"
  + "|thm|lem|prop|cor|defn|rem";

// \begin of these wrappers takes brace arguments that are layout, not prose.
const WRAPPER_BRACE_ARGUMENTS = { "cjk": 2, "cjk*": 2, "multicols": 1, "multicols*": 1, "spacing": 1 };

// The patterns that cut wrapper lines out of the text around them, for the
// built-in wrapper names plus any theorem-like names the file declares.
function wrapperPatterns(extraNames = []) {
  const extra = extraNames.map(escapeRegExp).join("|");
  const names = `${PROSE_WRAPPERS}|${TRANSPARENT_WRAPPERS}|${LABELLED_WRAPPERS}${extra ? `|${extra}` : ""}`;
  const beginArguments = "(?:[ \\t]*\\[[^\\]\\n]*\\])?";
  return {
    begin: new RegExp(`^\\\\begin\\{(?:(?:CJK\\*?)\\}(?:\\{[^{}\\n]*\\}){0,2}|(?:multicols\\*?|spacing)\\}(?:\\{[^{}\\n]*\\})?|(?:${names})\\}${beginArguments})`, "i"),
    endLeading: new RegExp(`^\\\\end\\{(?:${names})\\}`, "i"),
    endTrailing: new RegExp(`\\\\end\\{(?:${names})\\}[ \\t]*(?:%[^\\n]*)?\\s*$`, "i"),
    // A whole block that is nothing but one wrapper line.
    line: new RegExp(`^\\\\(begin|end)\\{(${names})\\}(?:[ \\t]*\\[([^\\]\\n]*)\\])?(?:\\{[^{}\\n]*\\}){0,2}[ \\t]*(?:%[^\\n]*)?$`, "i"),
    // A line that begins one of these starts a new block even without a blank
    // line above it: headings, list items, wrapper boundaries and one-line commands.
    segmentStart: new RegExp(
      "^[ \\t]*\\\\(?:"
      + "(?:section|subsection|subsubsection|paragraph|subparagraph)\\*?\\s*(?:\\[[^\\]\\n]*\\]\\s*)?\\{"
      + "|item\\b"
      + `|(?:begin|end)\\{(?:${names}|document)\\}`
      + "|(?:input|include|subfile|import|subimport|maketitle|tableofcontents|bibliographystyle|bibliography|printbibliography|appendix)\\b"
      + ")",
      "i",
    ),
  };
}

const defaultWrapperPatterns = wrapperPatterns();

// Names declared with \newtheorem{name}, \newtheorem*{name}, \declaretheorem
// or \spnewtheorem in this file. Only the file itself is read, so the same
// source always yields the same blocks whatever else is in the project.
function declaredTheoremNames(masked) {
  const names = new Set();
  const pattern = /\\(?:newtheorem|spnewtheorem|declaretheorem|newmdtheoremenv)\*?\s*(?:\[[^\]\n]*\]\s*)?\{([A-Za-z][A-Za-z0-9*]*)\}/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) names.add(match[1]);
  return [...names];
}

// A whole line that is only a comment or one self-contained command. A run of
// these at the top of a block is split off so it cannot hide the prose below.
const standaloneLinePattern = /^(?:%[^\n]*|\\(?:begin|end)\{document\}|\\(?:label|input|include|subfile|bibliographystyle|bibliography|addbibresource)\s*\{[^{}\n]*\}|\\(?:import|subimport)\s*\{[^{}\n]*\}\s*\{[^{}\n]*\}|\\(?:maketitle|tableofcontents|printbibliography|appendix|clearpage|newpage|FloatBarrier)(?![A-Za-z@])(?:\[[^\]\n]*\])?)[ \t]*(?:%[^\n]*)?$/;

// A macro definition that is complete on one line (comments blanked): the
// name, any [n] and [default], and the body group all there. Split off like
// the lines above, so \newcommand right above a paragraph does not make the
// paragraph a hidden definition block. A body on the next line is not split.
const ONE_LINE_DEFINITION_HEAD = /^\\(?:(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|DeclareMathOperator)\*?\s*(?:\{\s*\\[A-Za-z@]+\s*\}|\\[A-Za-z@]+)\s*(?:\[[^\]]*\]\s*){0,2}|(?:def|gdef|edef|xdef)\s*\\[A-Za-z@]+[^{}\\]*)\{/;

function oneLineDefinition(line) {
  const head = ONE_LINE_DEFINITION_HEAD.exec(line);
  const body = head ? braceGroupAt(line, head[0].length - 1) : null;
  return Boolean(body) && !line.slice(body.end).trim();
}

// \input-like commands that are live (not commented out, not in verbatim or
// \iffalse text): [{ index, end, command, target }]. For \import{dir/}{file}
// and \subimport the target is dir/file.
export function includeCommands(masked) {
  const found = [];
  const pattern = /\\(input|include|subfile|import|subimport|inputfrom|subinputfrom|includefrom|subincludefrom)(?![A-Za-z@])\s*\{([^{}\n]*)\}(?:\s*\{([^{}\n]*)\})?/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const twoArguments = !["input", "include", "subfile"].includes(match[1]);
    if (twoArguments && match[3] === undefined) continue;
    let end = match.index + match[0].length;
    let target = match[2].trim();
    if (twoArguments) target = path.posix.join(match[2].trim() || ".", match[3].trim());
    else if (match[3] !== undefined) end -= match[0].length - match[0].indexOf("}") - 1;
    if (target) found.push({ index: match.index, end, command: match[1], target });
  }
  return found;
}

export function parseBlocks(source) {
  const blocks = [];
  let index = 0;
  const masked = maskLatex(source);
  const theoremNames = declaredTheoremNames(masked);
  const patterns = theoremNames.length ? wrapperPatterns(theoremNames) : defaultWrapperPatterns;

  function pushBlock(start, end, forcedKind = null) {
    if (end <= start) return;
    const raw = source.slice(start, end);
    if (!raw.trim()) return;
    if (forcedKind) {
      blocks.push({ index, start, end, raw, id: `${index}-${sha(raw).slice(0, 12)}`, kind: forcedKind });
      index += 1;
      return;
    }
    // Comments are blanked in this copy, so a brace or a command inside a
    // comment cannot move a block boundary.
    const scan = masked.slice(start, end);
    const leading = raw.length - raw.trimStart().length;
    const wrapperMatch = scan.slice(leading).match(patterns.begin)
      || scan.slice(leading).match(patterns.endLeading);
    if (wrapperMatch) {
      const wrapperEnd = leading + wrapperMatch[0].length;
      if (raw.slice(wrapperEnd).trim()) {
        pushBlock(start, start + wrapperEnd);
        pushBlock(start + wrapperEnd, end);
        return;
      }
    }
    const trailingWrapper = scan.match(patterns.endTrailing);
    if (trailingWrapper && raw.slice(0, trailingWrapper.index).trim()) {
      pushBlock(start, start + trailingWrapper.index);
      pushBlock(start + trailingWrapper.index, end);
      return;
    }
    // Full-width boxes (\twocolumn[{...}]) hide the headings they wrap from
    // block classification. Split the wrapper prefix into its own block so the
    // heading that follows is parsed normally; the closing "}]" stays with the
    // trailing content block.
    const twocolumnAt = scan.search(/\\twocolumn\s*\[\s*\{/);
    if (twocolumnAt >= 0) {
      const wrapper = scan.slice(twocolumnAt).match(/^\\twocolumn\s*\[\s*\{/)[0];
      const wrapperEnd = twocolumnAt + wrapper.length;
      if (raw.slice(wrapperEnd).trim()) {
        pushBlock(start, start + wrapperEnd);
        pushBlock(start + wrapperEnd, end);
        return;
      }
    }
    // Comment lines, \label{...}, \FloatBarrier, one-line macro definitions
    // and similar one-line commands glued directly above a heading or a
    // paragraph would otherwise classify the whole block as structure and
    // hide it; split such a prefix off.
    let prefixEnd = leading;
    while (prefixEnd < raw.length) {
      const newline = raw.indexOf("\n", prefixEnd);
      const lineEnd = newline < 0 ? raw.length : newline + 1;
      if (!standaloneLinePattern.test(raw.slice(prefixEnd, lineEnd).trim()) && !oneLineDefinition(scan.slice(prefixEnd, lineEnd).trim())) break;
      prefixEnd = lineEnd;
    }
    if (prefixEnd > leading && raw.slice(prefixEnd).trim()) {
      pushBlock(start, start + prefixEnd);
      pushBlock(start + prefixEnd, end);
      return;
    }
    const headingMatch = scan.slice(leading).match(HEADING_OPEN_PATTERN);
    if (headingMatch) {
      const open = leading + headingMatch[0].lastIndexOf("{");
      let depth = 0;
      for (let offset = open; offset < scan.length; offset += 1) {
        if (scan[offset] === "{" && !escapedAt(scan, offset)) depth += 1;
        if (scan[offset] === "}" && !escapedAt(scan, offset)) {
          depth -= 1;
          if (depth === 0) {
            const headingEnd = offset + 1;
            if (raw.slice(headingEnd).trim()) {
              pushBlock(start, start + headingEnd);
              pushBlock(start + headingEnd, end);
              return;
            }
            break;
          }
        }
      }
    }
    blocks.push({
      index,
      start,
      end,
      raw,
      id: `${index}-${sha(raw).slice(0, 12)}`,
      kind: classifyBlock(raw, patterns),
    });
    index += 1;
  }

  // Regions that are one block whatever they contain: display math, floats,
  // code, drawings, a bibliography, and text LaTeX never reads.
  const specialRegions = [];
  const environmentPattern = /\\begin\{(equation\*?|align\*?|alignat\*?|flalign\*?|gather\*?|multline\*?|eqnarray\*?|displaymath|table\*?|figure\*?|teaserfigure|wrapfigure|sidewaysfigure|sidewaystable|longtable\*?|algorithm\*?|algorithmic|algorithm2e|verbatim\*?|Verbatim\*?|BVerbatim|LVerbatim|lstlisting|minted|comment|filecontents\*?|CCSXML|tikzpicture|pgfpicture|thebibliography)\}/g;
  let environmentMatch;
  while ((environmentMatch = environmentPattern.exec(masked)) !== null) {
    const endAt = environmentEnd(masked, environmentMatch[1], environmentPattern.lastIndex);
    if (endAt >= 0) {
      specialRegions.push({ start: environmentMatch.index, end: endAt });
      environmentPattern.lastIndex = endAt;
    }
  }
  // \[ ... \], but not the \[ of a line break with a length: \\[4pt].
  const displayMathPattern = /(?<!\\)\\\[[\s\S]*?\\\]/g;
  let displayMathMatch;
  while ((displayMathMatch = displayMathPattern.exec(masked)) !== null) {
    specialRegions.push({ start: displayMathMatch.index, end: displayMathMatch.index + displayMathMatch[0].length });
  }
  // \iffalse ... \fi that starts a line is a hidden block of its own; inside
  // a sentence it is skipped by the display conversion instead.
  const switchedOffPattern = /^[ \t]*(\\iffalse)(?![A-Za-z@])/gm;
  let switchedOffMatch;
  while ((switchedOffMatch = switchedOffPattern.exec(masked)) !== null) {
    const from = switchedOffMatch.index + switchedOffMatch[0].length;
    const close = /\\fi(?![A-Za-z@])/g;
    close.lastIndex = from;
    const closeMatch = close.exec(masked);
    if (!closeMatch) break;
    specialRegions.push({
      start: switchedOffMatch.index + switchedOffMatch[0].indexOf("\\"),
      end: closeMatch.index + closeMatch[0].length,
      kind: "structure",
    });
    switchedOffPattern.lastIndex = closeMatch.index + closeMatch[0].length;
  }
  specialRegions.sort((a, b) => a.start - b.start);

  // One blank-line-separated chunk, further split wherever a line starts a
  // heading, a list item, a wrapper boundary or a one-line command.
  function pushSegments(start, end, forcedKind) {
    if (forcedKind) {
      pushBlock(start, end, forcedKind);
      return;
    }
    let segmentStart = start;
    let lineStart = start;
    while (lineStart < end) {
      const newline = source.indexOf("\n", lineStart);
      const lineEnd = newline < 0 || newline >= end ? end : newline + 1;
      if (lineStart > segmentStart && patterns.segmentStart.test(masked.slice(lineStart, lineEnd))) {
        pushBlock(segmentStart, lineStart);
        segmentStart = lineStart;
      }
      lineStart = lineEnd;
    }
    pushBlock(segmentStart, end);
  }

  function pushOrdinary(start, end, forcedKind = null) {
    // A blank line, with LF or CRLF line endings.
    const separator = /\r?\n[\t ]*\r?\n(?:\r?\n)*/g;
    let cursor = start;
    let match;
    separator.lastIndex = start;
    while ((match = separator.exec(source)) !== null && match.index < end) {
      pushSegments(cursor, match.index, forcedKind);
      cursor = Math.min(end, match.index + match[0].length);
    }
    pushSegments(cursor, end, forcedKind);
  }

  // Everything before \begin{document} is preamble and everything after
  // \end{document} is ignored by LaTeX: neither is prose.
  const beginDocument = /^[ \t﻿]*\\begin\{document\}/m.exec(masked);
  const bodyStart = beginDocument ? beginDocument.index : 0;
  const endDocumentPattern = /^[ \t]*\\end\{document\}[^\n]*\n?/gm;
  endDocumentPattern.lastIndex = bodyStart;
  const endDocument = beginDocument ? endDocumentPattern.exec(masked) : null;
  const bodyEnd = endDocument ? endDocument.index + endDocument[0].length : source.length;

  pushOrdinary(0, bodyStart, "structure");
  let cursor = bodyStart;
  for (const region of specialRegions) {
    if (region.start < cursor || region.end > bodyEnd) continue;
    pushOrdinary(cursor, region.start);
    pushBlock(region.start, region.end, region.kind || null);
    cursor = region.end;
  }
  pushOrdinary(cursor, bodyEnd);
  pushOrdinary(bodyEnd, source.length, "structure");

  // Tell the client which prose sits inside an abstract, a list, or an
  // environment it labels (theorem, proof, quote, keywords...).
  const wrappers = [];
  const transparent = new RegExp(`^(?:${TRANSPARENT_WRAPPERS})$`, "i");
  for (const block of blocks) {
    const boundary = block.kind === "structure" && /^\s*\\(?:begin|end)\{/.test(block.raw)
      ? patterns.line.exec(maskLatex(block.raw).trim())
      : null;
    if (boundary) {
      const name = boundary[2];
      if (boundary[1].toLowerCase() === "begin") {
        wrappers.push({ name, key: name.toLowerCase(), title: boundary[3] || "", opened: false, items: 0, label: null });
      } else {
        const openAt = wrappers.map((wrapper) => wrapper.key).lastIndexOf(name.toLowerCase());
        if (openAt >= 0) wrappers.length = openAt;
      }
      continue;
    }
    if (block.kind === "structure") {
      // \label on its own line right under \begin{theorem} names the environment.
      const pending = wrappers.at(-1);
      const label = pending && !pending.opened ? /\\label\{([^{}]+)\}/.exec(maskLatex(block.raw)) : null;
      if (label) pending.label = label[1];
      continue;
    }
    const scope = [...wrappers].reverse().find((wrapper) => !transparent.test(wrapper.name));
    if (!scope) continue;
    if (scope.key === "abstract") {
      block.role = "abstract";
    } else if (LIST_WRAPPERS.has(scope.key)) {
      block.role = "list-item";
      block.list = scope.key;
      block.listDepth = wrappers.filter((wrapper) => LIST_WRAPPERS.has(wrapper.key)).length;
      if (/^\s*\\item(?![A-Za-z@])/.test(block.raw)) {
        scope.items += 1;
        block.itemNumber = scope.items;
      }
    } else {
      block.environment = scope.name;
      if (!scope.opened) {
        block.environmentStart = true;
        if (scope.title) block.environmentTitle = scope.title;
        const label = scope.label || /\\label\{([^{}]+)\}/.exec(maskLatex(block.raw))?.[1];
        if (label) block.environmentLabel = label;
      }
    }
    scope.opened = true;
  }
  return blocks;
}

function classifyBlock(raw, patterns = defaultWrapperPatterns) {
  const value = raw.trim();
  if (/^\\(?:sub)*section\*?\s*(?:\[[^\]\n]*\]\s*)?\{/.test(value)) return "heading";
  if (/^\\(?:sub)?paragraph\*?\s*(?:\[[^\]\n]*\]\s*)?\{/.test(value)) return "paragraph-heading";
  if (/^\\begin\{(?:equation|align|alignat|flalign|gather|multline|eqnarray)\*?\}/.test(value) || /^\\begin\{displaymath\}/.test(value) || /^\\\[/.test(value)) return "math";
  if (/^\\begin\{(?:table\*?|sidewaystable|longtable\*?)\}/.test(value)) return "table";
  if (/^\\begin\{(?:figure\*?|teaserfigure|wrapfigure|sidewaysfigure)\}/.test(value)) return "figure";
  // Read-only views: program text and pseudo-code, a hand-written
  // bibliography, and drawings that only LaTeX can render.
  if (/^\\begin\{(?:verbatim\*?|Verbatim\*?|BVerbatim|LVerbatim|lstlisting|minted|algorithm\*?|algorithmic|algorithm2e)\}/.test(value)) return "code";
  if (/^\\begin\{thebibliography\}/.test(value)) return "bibliography";
  if (/^\\begin\{(?:tikzpicture|pgfpicture)\}/.test(value)) return "figure";
  if (/^\\begin\{(?:comment|CCSXML|filecontents\*?)\}/.test(value)) return "structure";
  // A bare tabular or \includegraphics outside a float environment (for
  // example inside a box or minipage) is rendered as a table or figure rather
  // than as raw source text, unless it sits inside a sentence.
  const live = maskLatex(value);
  const tabular = /\\begin\{(?:tabular\*?|tabularx)\}/.test(live);
  if ((tabular || /\\includegraphics\b/.test(live)) && !/^%/.test(value) && pictureOrTable(live)) return tabular ? "table" : "figure";
  if (/^\\begin\{minipage\b/.test(value)) return "paragraph";
  if (/^\}?\]/.test(value)) return "structure";
  if (patterns.line.test(live.trim())) return "structure";
  // Definitions and set-up commands: their arguments are code, not prose.
  if (/^\\(?:documentclass|usepackage|RequirePackage|newcommand|renewcommand|providecommand|newenvironment|renewenvironment|DeclareMathOperator|newtheorem|def|makeatletter|makeatother|IfFileExists|twocolumn)(?![A-Za-z@])/.test(value)) return "structure";
  // Whatever is left is prose when the reader would see any text in it. A
  // block of labels, spacing, \maketitle, front-matter commands, an unknown
  // environment's \begin or \end line and the like shows nothing: structure.
  return hasVisibleText(value) ? "paragraph" : "structure";
}

// True when the display conversion of `value` shows anything besides the
// names of commands it does not know.
function hasVisibleText(value) {
  return Boolean(visibleText(value));
}

// What the display conversion of `value` shows besides the names of commands
// it does not know, trimmed.
function visibleText(value) {
  const rendered = latexToDisplay(value, "paragraph");
  if (!rendered.display.trim()) return "";
  const chips = (rendered.styles || []).filter((style) => style.type === "command");
  if (!chips.length) return rendered.display.trim();
  let text = "";
  let cursor = 0;
  for (const chip of chips) {
    text += rendered.display.slice(cursor, chip.start);
    cursor = Math.max(cursor, chip.end);
  }
  text += rendered.display.slice(cursor);
  return text.trim();
}

// Whether a block (masked) with a tabular or an \includegraphics is that
// picture or table rather than prose. It is when one of them starts its line
// outside any argument (a hand-made caption or a table note may follow), or
// when nothing but captions shows around them. A picture that starts a line
// is still prose when words follow it on that line before a \\ break (an icon
// at the start of a hard-wrapped sentence); a panel label such as "(a)" does
// not count. An image inside a sentence (words before it on its line, or a
// logo in \raisebox) leaves the block prose.
function pictureOrTable(masked) {
  const pattern = /\\begin\{(tabular\*?|tabularx)\}|\\includegraphics\*?(?![A-Za-z@])|\\(caption|captionof|subcaption)\*?(?![A-Za-z@])/g;
  // The end of the arguments after `at`: [optional] groups and `wanted` {groups}.
  const argumentsEnd = (at, wanted) => {
    while (wanted > 0) {
      while (/\s/.test(masked[at] || "")) at += 1;
      const close = masked[at] === "[" ? bracketEnd(masked, at) : -1;
      if (close >= 0) {
        at = close + 1;
        continue;
      }
      const group = braceGroupAt(masked, at);
      if (!group) return -1;
      at = group.end;
      wanted -= 1;
    }
    return at;
  };
  let rest = "";
  let cursor = 0;
  let depth = 0;
  let depthAt = 0;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    let end;
    if (match[1]) {
      const close = environmentEnd(masked, match[1], match.index + match[0].length);
      end = close < 0 ? masked.length : close;
    } else {
      end = argumentsEnd(match.index + match[0].length, match[2] === "captionof" ? 2 : 1);
      if (end < 0) continue;
    }
    if (!match[2]) {
      for (; depthAt < match.index; depthAt += 1) {
        if (masked[depthAt] === "{" && !escapedAt(masked, depthAt)) depth += 1;
        else if (masked[depthAt] === "}" && !escapedAt(masked, depthAt)) depth -= 1;
      }
      const lineStart = masked.lastIndexOf("\n", match.index - 1) + 1;
      if (depth <= 0 && !hasVisibleText(masked.slice(lineStart, match.index))) {
        if (match[1]) return true;
        const newline = masked.indexOf("\n", end);
        const after = visibleText(masked.slice(end, newline < 0 ? masked.length : newline).split("\\\\")[0]);
        if (!after || /^[([]?[A-Za-z0-9]{1,4}[)\].:]?$/.test(after)) return true;
      }
      // \includegraphics shows nothing in prose already.
      if (!match[1]) continue;
    }
    // \relax keeps a wrapper's argument non-empty, so an unknown
    // \subfloat[...]{...} around the picture still shows nothing.
    rest += `${masked.slice(cursor, match.index)}\\relax `;
    cursor = end;
    pattern.lastIndex = end;
  }
  return !hasVisibleText(rest + masked.slice(cursor));
}

function headingArgument(raw) {
  const match = String(raw || "").match(HEADING_OPEN_PATTERN);
  if (!match) return null;
  const open = match[0].lastIndexOf("{");
  let depth = 0;
  for (let index = open; index < raw.length; index += 1) {
    if (raw[index] === "{" && !escapedAt(raw, index)) depth += 1;
    if (raw[index] === "}" && !escapedAt(raw, index)) {
      depth -= 1;
      if (depth === 0) return raw.slice(open + 1, index);
    }
  }
  return raw.slice(open + 1);
}

export function assertNoNestedHeadingCommands(source) {
  for (const block of parseBlocks(source)) {
    if (!["heading", "paragraph-heading"].includes(block.kind)) continue;
    const title = headingArgument(block.raw);
    if (HEADING_OPEN_PATTERN.test(title || "")) {
      throw new Error("A heading command was pasted inside another heading. Edit only the visible heading text; Paper Pal preserves the LaTeX command.");
    }
  }
}

export function blockContentHash(blockId) {
  const [, hash] = String(blockId || "").split("-");
  return hash || null;
}

// The candidate nearest to `index`; null when there is none, or when two are
// equally near and picking either would be a guess.
export function nearestBlock(candidates, index) {
  if (candidates.length === 1) return candidates[0];
  const position = Number(index);
  if (!candidates.length || !Number.isFinite(position)) return null;
  let best = null;
  let bestDistance = Infinity;
  let tied = false;
  for (const candidate of candidates) {
    const distance = Math.abs(candidate.index - position);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
      tied = false;
    } else if (distance === bestDistance) tied = true;
  }
  return tied ? null : best;
}

// A block id is "<position>-<content hash>", so moving an untouched paragraph
// changes its id and used to drop every confirmation on it. Fall back to the
// content hash: identical text keeps its review state wherever it sits, while
// genuinely edited text still lapses, which is the behaviour we want. A
// paragraph that appears more than once shares its hash with every copy, so
// the fallback anchors to one block only, the copy nearest the recorded
// position; otherwise confirming one copy would show all of them confirmed.
export function selectionAnchorBlock(selection, blocks) {
  if (!selection.blockId) return Number.isInteger(selection.blockIndex) ? blocks[selection.blockIndex] || null : null;
  const atIndex = blocks[selection.blockIndex];
  if (atIndex?.id === selection.blockId) return atIndex;
  const exact = blocks.find((block) => block.id === selection.blockId);
  if (exact) return exact;
  const hash = blockContentHash(selection.blockId);
  if (!hash) return null;
  return nearestBlock(blocks.filter((block) => blockContentHash(block.id) === hash), selection.blockIndex);
}
