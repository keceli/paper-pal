// LaTeX -> readable display text: macro collection, KaTeX macros, text
// commands, citations and references, captions. Pure functions: no file
// system, no server state.

import { braceGroupAt, bracketEnd, escapedAt, maskLatex } from "./scan.mjs";
import { escapeRegExp } from "../util.mjs";

// Macro definitions of a source text, for display only: name -> { params,
// optional, body }. `params` counts the mandatory arguments; `optional` is the
// default of a leading optional argument (or null). Understands \newcommand,
// \renewcommand, \providecommand, \DeclareRobustCommand (with or without
// braces around the name, with [n] and [default]), \def\name#1#2{...},
// \DeclareMathOperator and simple \NewDocumentCommand signatures. Anything
// cleverer is left alone. \let\copy\name (also \let\copy=\name and
// \LetLtxMacro) copies a macro defined before it in this source, records
// { let: "name" } for a command latexToDisplay knows, or else copies the
// macro from `known`, so a later \renewcommand{\name}{... \copy ...} keeps
// the old behaviour.
export function collectMacros(source, known = null) {
  const macros = new Map();
  if (!/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|DeclareMathOperator|def|gdef|NewDocumentCommand|RenewDocumentCommand|ProvideDocumentCommand|let|LetLtxMacro)/.test(source)) return macros;
  const text = maskLatex(source);
  const pattern = /\\(newcommand|renewcommand|providecommand|DeclareRobustCommand|DeclareMathOperator|def|gdef|NewDocumentCommand|RenewDocumentCommand|ProvideDocumentCommand|let|LetLtxMacro)(\*?)(?![A-Za-z@])/g;
  const skipSpace = (at) => {
    while (/[ \t\r\n]/.test(text[at] || "")) at += 1;
    return at;
  };
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match[1] === "let" || match[1] === "LetLtxMacro") {
      const pair = /^\s*\{?\s*\\([A-Za-z@]+)\s*\}?\s*=?\s*\{?\s*\\([A-Za-z@]+)/.exec(text.slice(pattern.lastIndex, pattern.lastIndex + 160));
      if (!pair) continue;
      const [, name, original] = pair;
      // `known` holds the project's definitions as they end up, not as they
      // were at this point, so a built-in is taken as built in: the file may
      // redefine it later to call this copy.
      const copied = macros.get(original) ?? (displayedCommand(original) ? { let: original } : known?.get(original));
      if (copied !== undefined) {
        const { provide, ...definition } = typeof copied === "string" ? { body: copied, params: 0, optional: null } : copied;
        macros.set(name, definition);
      }
      pattern.lastIndex += pair[0].length;
      continue;
    }
    let at = skipSpace(match.index + match[0].length);
    const braced = text[at] === "{";
    if (braced) at = skipSpace(at + 1);
    const nameMatch = /^\\([A-Za-z@]+)/.exec(text.slice(at, at + 80));
    if (!nameMatch) continue;
    const name = nameMatch[1];
    at += nameMatch[0].length;
    if (braced) {
      at = skipSpace(at);
      if (text[at] !== "}") continue;
      at += 1;
    }
    let params = 0;
    let optional = null;
    if (match[1] === "def" || match[1] === "gdef") {
      const parameters = /^(?:#[1-9])*/.exec(text.slice(at, at + 40))[0];
      params = parameters.length / 2;
      at += parameters.length;
      if (text[at] !== "{") continue;
    } else if (/DocumentCommand$/.test(match[1])) {
      at = skipSpace(at);
      const specification = braceGroupAt(text, at);
      if (!specification) continue;
      const tokens = specification.value.match(/O\s*\{[^{}]*\}|[A-Za-z+!>]/g) || [];
      let supported = true;
      for (const [position, token] of tokens.entries()) {
        if (token === "m") params += 1;
        else if (position === 0 && token === "o") optional = "";
        else if (position === 0 && token.startsWith("O")) optional = token.slice(token.indexOf("{") + 1, -1);
        else supported = false;
      }
      if (!supported) continue;
      at = specification.end;
    } else if (match[1] !== "DeclareMathOperator") {
      at = skipSpace(at);
      if (text[at] === "[") {
        const close = text.indexOf("]", at);
        const count = close < 0 ? NaN : Number.parseInt(text.slice(at + 1, close), 10);
        if (!Number.isInteger(count) || count < 0 || count > 9) continue;
        params = count;
        at = skipSpace(close + 1);
        if (text[at] === "[") {
          const defaultClose = bracketEnd(text, at);
          if (defaultClose < 0) continue;
          optional = text.slice(at + 1, defaultClose);
          params -= 1;
          at = defaultClose + 1;
        }
      }
    }
    at = skipSpace(at);
    const body = braceGroupAt(text, at);
    if (!body || body.value.length > 4000) continue;
    const value = body.value.trim();
    if (match[1] === "DeclareMathOperator") {
      macros.set(name, { params: 0, optional: null, body: `\\operatorname${match[2]}{${value}}`, mathOnly: true });
    } else {
      // \providecommand does not replace an earlier definition.
      const provide = match[1] === "providecommand" || match[1] === "ProvideDocumentCommand";
      if (provide && macros.has(name)) continue;
      macros.set(name, { params: Math.max(0, params), optional, body: value, ...(provide ? { provide: true } : {}) });
    }
    pattern.lastIndex = body.end;
  }
  return macros;
}

// Macros that KaTeX receives with every formula: the ones a preamble usually
// provides through packages KaTeX does not know.
const DEFAULT_MATH_MACROS = {
  "\\ensuremath": "#1",
  "\\xspace": "",
  "\\qedhere": "",
  "\\mathbbm": "\\mathbb{#1}",
  "\\mathds": "\\mathbb{#1}",
  "\\textsc": "\\text{#1}",
  "\\mbox": "\\text{#1}",
  "\\bm": "\\boldsymbol{#1}",
};

// The author's macros in the form KaTeX's `macros` option takes. A macro with
// an optional argument is given a plain signature here; mathWithExplicitOptionals
// rewrites its uses to match.
export function katexMacros(macros) {
  const result = { ...DEFAULT_MATH_MACROS };
  let count = 0;
  for (const [name, macro] of macros) {
    if (count >= 400) break;
    // A \let copy of a built-in is left out: KaTeX knows the original, and the
    // original may be redefined to call the copy.
    if (!macro || macro.let || /[$]|\\\(|\\\[|\\begin\{(?:equation|align|gather|multline)/.test(macro.body)) continue;
    result[`\\${name}`] = macro.body || "{}";
    count += 1;
  }
  return result;
}

// \unit[px]{12} -> \unit{px}{12} and \unit{12} -> \unit{m}{12} for macros
// declared with an optional first argument, which KaTeX macros cannot express.
export function mathWithExplicitOptionals(latex, macros) {
  let result = String(latex || "");
  for (const [name, macro] of macros) {
    if (!macro || macro.optional == null || !result.includes(`\\${name}`)) continue;
    const pattern = new RegExp(`\\\\${escapeRegExp(name)}(?![A-Za-z@])`, "g");
    let rebuilt = "";
    let cursor = 0;
    let match;
    while ((match = pattern.exec(result)) !== null) {
      let at = match.index + match[0].length;
      while (result[at] === " ") at += 1;
      let value = macro.optional;
      let end = match.index + match[0].length;
      if (result[at] === "[") {
        const close = bracketEnd(result, at);
        if (close >= 0) {
          value = result.slice(at + 1, close);
          end = close + 1;
        }
      }
      rebuilt += `${result.slice(cursor, match.index)}\\${name}{${value}}`;
      cursor = end;
      pattern.lastIndex = end;
    }
    result = rebuilt + result.slice(cursor);
  }
  return result;
}

// What the prose view does with a command. `sig` lists the arguments in
// order: o = optional [..], p = optional (..), m = mandatory {..}, M = a
// further {..} only when it follows directly, * = every following group (for
// definitions). `show` picks the arguments (by position in `sig`) whose text is
// displayed; without it the command and its arguments are hidden. `text` is a
// fixed replacement. `style` marks the shown text for the page (italic, code,
// footnote...). `before`/`after`/`sep` are shown around and between arguments.
const TEXT_COMMANDS = new Map();

function defineTextCommands(names, spec) {
  for (const name of names.split(/\s+/).filter(Boolean)) TEXT_COMMANDS.set(name, spec);
}
defineTextCommands("textrm textsf textnormal textup textmd textlf mbox hbox fbox text mathrm mathbf mathit mathcal mathsf mathtt mathbb boldsymbol operatorname centerline leftline rightline uppercase lowercase MakeUppercase MakeLowercase IEEEauthorblockN chapter part", { sig: "m", show: [0] });
defineTextCommands("emph textit textsl", { sig: "m", show: [0], style: "emph" });
defineTextCommands("textbf", { sig: "m", show: [0], style: "strong" });
defineTextCommands("texttt", { sig: "m", show: [0], style: "code" });
defineTextCommands("textsc", { sig: "m", show: [0], style: "smallcaps" });
defineTextCommands("underline uline uuline", { sig: "m", show: [0], style: "underline" });
defineTextCommands("sout st", { sig: "m", show: [0], style: "strike" });
defineTextCommands("hl", { sig: "m", show: [0], style: "highlight" });
defineTextCommands("textsuperscript", { sig: "m", show: [0], style: "sup" });
defineTextCommands("textsubscript", { sig: "m", show: [0], style: "sub" });
defineTextCommands("shortstack", { sig: "om", show: [1] });
defineTextCommands("makebox framebox", { sig: "oom", show: [2] });
defineTextCommands("parbox", { sig: "ooomm", show: [4] });
defineTextCommands("raisebox", { sig: "moom", show: [3] });
defineTextCommands("scalebox", { sig: "mom", show: [2] });
defineTextCommands("resizebox", { sig: "mmm", show: [2] });
defineTextCommands("rotatebox textcolor colorbox", { sig: "omm", show: [2] });
defineTextCommands("fcolorbox", { sig: "ommm", show: [3] });
defineTextCommands("adjustbox href", { sig: "mm", show: [1] });
defineTextCommands("multicolumn multirow", { sig: "mmm", show: [2] });
defineTextCommands("footnote footnotetext marginpar marginnote", { sig: "om", show: [1], style: "footnote", before: " [", after: "]" });
defineTextCommands("thanks", { sig: "m", show: [0], style: "footnote", before: " [", after: "]" });
defineTextCommands("todo", { sig: "om", show: [1], style: "todo", before: "[TODO: ", after: "]" });
defineTextCommands("url nolinkurl path", { sig: "m", show: [0], style: "url", verbatim: true });
defineTextCommands("caption subcaption", { sig: "om", show: [1] });
defineTextCommands("keywords", { sig: "m", show: [0], before: "Keywords: " });
defineTextCommands("IEEEPARstart", { sig: "mm", show: [0, 1], sep: "" });
// The second argument is only for PDF bookmarks.
defineTextCommands("texorpdfstring", { sig: "mm", show: [0] });
// Hidden, with their arguments: anchors, spacing, files, counters.
defineTextCommands("label vspace hspace addvspace phantom hphantom vphantom index glsadd nocite bibliographystyle bibliography input include subfile includeonly pagestyle thispagestyle pagenumbering stepcounter refstepcounter enlargethispage cline theoremstyle date subtitle titlerunning authorrunning institute email orcid orcidID orcidlink inst city country institution department streetaddress state postcode pacs preprint icmltitle icmltitlerunning icmlkeywords shortauthors setcopyright copyrightyear acmYear acmDOI acmISBN acmJournal acmVolume acmNumber acmArticle acmMonth acmPrice acmBooktitle acmSubmissionID Description IEEEauthorblockA printAffiliationsAndNotice lstset captionsetup geometry hypersetup graphicspath", { sig: "m" });
defineTextCommands("addlinespace footnotemark linebreak pagebreak nopagebreak nolinebreak printbibliography tableofcontents", { sig: "o" });
defineTextCommands("title author affiliation altaffiliation address ccsdesc received color addbibresource includegraphics lstinputlisting missingfigure", { sig: "om" });
defineTextCommands("import subimport inputfrom subinputfrom includefrom subincludefrom setcounter addtocounter icmlauthor icmlaffiliation icmlcorrespondingauthor icmlsetsymbol markboth", { sig: "mm" });
defineTextCommands("inputminted rule", { sig: "omm" });
defineTextCommands("acmConference", { sig: "ommm" });
defineTextCommands("cmidrule", { sig: "pm" });
defineTextCommands("newcommand renewcommand providecommand DeclareRobustCommand DeclareMathOperator NewDocumentCommand RenewDocumentCommand ProvideDocumentCommand newenvironment renewenvironment newtheorem spnewtheorem declaretheorem newcounter definecolor colorlet usepackage RequirePackage documentclass PassOptionsToPackage IfFileExists AtBeginDocument AtEndDocument", { sig: "*" });
// Hidden, no arguments: layout switches and one-word structure commands.
defineTextCommands("noindent indent smallskip medskip bigskip par centering raggedright raggedleft flushbottom raggedbottom clearpage cleardoublepage newpage maketitle listoffigures listoftables appendix FloatBarrier sloppy fussy frenchspacing nonfrenchspacing protect relax hfill vfill hrule hline toprule midrule bottomrule null strut onecolumn twocolumn balance IEEEpeerreviewmaketitle IEEEoverridecommandlockouts normalfont rmfamily sffamily ttfamily bfseries mdseries itshape slshape scshape upshape em bf it tt sc rm sf sl tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge qed qedhere xspace ignorespaces unskip leavevmode selectfont makeatletter makeatother displaystyle textstyle limits nolimits nonumber notag allowbreak", { sig: "" });
// Text symbols.
for (const [names, text] of [
  ["LaTeX", "LaTeX"], ["LaTeXe", "LaTeX2e"], ["TeX", "TeX"], ["BibTeX", "BibTeX"], ["S", "§"], ["P", "¶"], ["dag", "†"], ["ddag", "‡"],
  ["copyright textcopyright", "©"], ["textregistered", "®"], ["texttrademark", "™"], ["pounds textsterling", "£"], ["euro texteuro", "€"],
  ["textdegree", "°"], ["ldots dots textellipsis", "…"], ["cdots", "⋯"], ["textbackslash", "\\"], ["textasciitilde", "~"],
  ["textasciicircum", "^"], ["textbar", "|"], ["textless", "<"], ["textgreater", ">"], ["textbullet", "•"], ["textendash", "–"],
  ["textemdash", "—"], ["textquoteleft", "‘"], ["textquoteright", "’"], ["textquotedblleft", "“"], ["textquotedblright", "”"],
  ["guillemotleft", "«"], ["guillemotright", "»"], ["ss", "ß"], ["SS", "SS"], ["o", "ø"], ["O", "Ø"], ["ae", "æ"], ["AE", "Æ"],
  ["oe", "œ"], ["OE", "Œ"], ["aa", "å"], ["AA", "Å"], ["l", "ł"], ["L", "Ł"], ["i", "ı"], ["j", "ȷ"], ["quad enspace thinspace space", " "],
  ["qquad", "  "], ["slash", "/"], ["and", "·"], ["ackname", "Acknowledgements"], ["textperiodcentered", "·"], ["textvisiblespace", "␣"],
]) defineTextCommands(names, { text });
defineTextCommands("newline", { text: "\n", style: "linebreak" });

// \'e, \"o, \c{c}, \v{s}... as the combining mark each one adds.
const ACCENT_MARKS = {
  "'": "́", "`": "̀", "^": "̂", "\"": "̈", "~": "̃", "=": "̄", ".": "̇",
  c: "̧", v: "̌", u: "̆", H: "̋", r: "̊", k: "̨", d: "̣", b: "̱",
};

// A backslash followed by one non-letter.
const CONTROL_SYMBOLS = { ",": " ", ";": " ", ":": " ", " ": " ", "\n": " ", "\t": " ", "!": "", "/": "", "-": "", "@": "", "%": "%", "&": "&", "_": "_", "#": "#", "$": "$", "{": "{", "}": "}" };

// Layout arguments of \begin{environment} that are not prose.
const ENVIRONMENT_BRACE_ARGUMENTS = {
  "minipage": 1, "tabular": 1, "tabular*": 2, "tabularx": 2, "longtable": 1, "array": 1, "CJK": 2, "CJK*": 2, "multicols": 1,
  "spacing": 1, "thebibliography": 1, "subfigure": 1, "subtable": 1, "wrapfigure": 2, "adjustbox": 1, "minted": 1, "alignat": 1, "alignat*": 1,
};

export const CITE_MODES = {
  cite: "paren", citep: "paren", Citep: "paren", parencite: "paren", Parencite: "paren", autocite: "paren", Autocite: "paren",
  footcite: "foot", footcitetext: "foot", footfullcite: "foot", supercite: "paren", smartcite: "paren", citeyearpar: "yearParen",
  citet: "text", Citet: "text", textcite: "text", Textcite: "text", fullcite: "text",
  citealp: "bare", citealt: "bareText", onlinecite: "bare", citenum: "bare", citeauthor: "author", Citeauthor: "author", citeyear: "year",
};

// Citation keys cited in LaTeX source, in order, repeats included; comments
// and verbatim do not count.
export function citationKeys(source) {
  const pattern = new RegExp(`\\\\(?:${Object.keys(CITE_MODES).join("|")})\\*?(?:\\[[^\\]]*\\])*\\{([^}]+)\\}`, "g");
  return [...maskLatex(String(source ?? "")).matchAll(pattern)]
    .flatMap((match) => match[1].split(",").map((key) => key.trim())).filter(Boolean);
}

export const REFERENCE_COMMANDS = new Set(["ref", "eqref", "autoref", "Autoref", "cref", "Cref", "vref", "Vref", "pageref", "autopageref", "nameref", "labelcref", "subref"]);

export const LABEL_PREFIX_TYPES = {
  fig: "figure", tab: "table", tbl: "table", eq: "equation", eqn: "equation", sec: "section", subsec: "section", ssec: "section", app: "appendix",
  thm: "theorem", lem: "lemma", prop: "proposition", cor: "corollary", def: "definition", alg: "algorithm", lst: "listing", ch: "chapter", chap: "chapter",
};

// Commands that latexToDisplay handles itself, which a \let copy can stand for.
const SPECIAL_COMMANDS = new Set(["verb", "lstinline", "mintinline", "ensuremath", "frac", "chadd", "chdel", "item", "captionof", "iffalse"]);

function displayedCommand(name) {
  return TEXT_COMMANDS.has(name) || Object.hasOwn(CITE_MODES, name) || REFERENCE_COMMANDS.has(name)
    || Object.hasOwn(ACCENT_MARKS, name) || SPECIAL_COMMANDS.has(name);
}

const MAX_MACRO_DEPTH = 6;

// Macro expansions left for the block being converted. Together with the
// depth limit this stops \newcommand{\a}{\a\a\a} from running away.
const MAX_MACRO_EXPANSIONS = 1500;

let macroExpansionsLeft = MAX_MACRO_EXPANSIONS;

// How deep \emph{\emph{...}} may nest before the rest is copied as plain text.
const MAX_DISPLAY_NESTING = 120;

let displayNesting = 0;

// `fromArguments` ({ spans, depth }) marks the stretches of `raw` that are
// arguments substituted into a macro body, with the depth of that macro's
// call: a macro written inside an argument is as deep as the call around it,
// so only bodies count toward MAX_MACRO_DEPTH.
export function latexToDisplay(raw, kind, macros = new Map(), referenceContext = { labels: {}, citations: {} }, depth = 0, keepEdges = false, fromArguments = null) {
  if (kind === "structure") return { display: "", displayStarts: [], displayEnds: [], hidden: true };
  if (depth === 0) {
    macroExpansionsLeft = MAX_MACRO_EXPANSIONS;
    displayNesting = 0;
  }
  if (kind === "code" || kind === "bibliography") {
    // Read-only views: the page draws them from `semantic`; as text they are
    // one unit that maps to the whole block.
    const text = raw.trim();
    return {
      display: text,
      displayStarts: Array(text.length).fill(0),
      displayEnds: Array(text.length).fill(raw.length),
      annotations: [],
      styles: [],
      hidden: false,
    };
  }

  const display = [];
  const displayStarts = [];
  const displayEnds = [];
  const annotations = [];
  // Presentation ranges over the display text (italic, code, footnote...).
  // Unlike annotations they may nest and they never change what is editable.
  const styles = [];
  // Braces and commands are looked for in a copy with comments and verbatim
  // text blanked, so "% {" in a comment cannot unbalance a group.
  const scan = maskLatex(raw);
  const appendCopied = (character, rawStart, rawEnd = rawStart + 1) => {
    display.push(character);
    displayStarts.push(rawStart);
    displayEnds.push(rawEnd);
  };
  const appendReplacement = (value, rawStart, rawEnd, annotation = null) => {
    if (!value) return;
    const displayStart = display.length;
    for (let offset = 0; offset < value.length; offset += 1) {
      display.push(value[offset]);
      displayStarts.push(rawStart);
      displayEnds.push(rawEnd);
    }
    if (annotation) annotations.push({ ...annotation, start: displayStart, end: display.length });
  };
  // Every "{" with the "}" that closes it, found in one pass the first time a
  // group is looked up: a thousand unclosed braces stay cheap.
  let braceMatches = null;
  const findClosingBrace = (openAt) => {
    if (scan[openAt] !== "{") return -1;
    if (!braceMatches) {
      braceMatches = new Map();
      const open = [];
      for (let cursor = 0; cursor < scan.length; cursor += 1) {
        if (escapedAt(scan, cursor)) continue;
        if (scan[cursor] === "{") open.push(cursor);
        else if (scan[cursor] === "}" && open.length) braceMatches.set(open.pop(), cursor);
      }
    }
    return braceMatches.get(openAt) ?? -1;
  };
  const appendNested = (nested, offsetOf, displayRange = null, landings = []) => {
    const displayOffset = display.length;
    // Text from a macro body maps to the whole call (displayRange), except a
    // character that lies wholly inside an argument substituted into the body
    // (`landings`): it maps back into that argument, so it stays editable in
    // place.
    const landingOf = (start, end) => landings.find((item) => start >= item.at && end <= item.at + item.length);
    for (let cursor = 0; cursor < nested.display.length; cursor += 1) {
      display.push(nested.display[cursor]);
      const landing = displayRange ? landingOf(nested.displayStarts[cursor], nested.displayEnds[cursor]) : null;
      if (landing) {
        displayStarts.push(landing.source - landing.at + nested.displayStarts[cursor]);
        displayEnds.push(landing.source - landing.at + nested.displayEnds[cursor]);
      } else {
        displayStarts.push(displayRange ? displayRange[0] : offsetOf + nested.displayStarts[cursor]);
        displayEnds.push(displayRange ? displayRange[1] : offsetOf + nested.displayEnds[cursor]);
      }
    }
    for (const annotation of nested.annotations || []) {
      const shifted = { ...annotation, start: displayOffset + annotation.start, end: displayOffset + annotation.end };
      // A tracked change's source range is relative to the nested text. Text
      // from a macro body is not in this source at all, so it has none,
      // unless it lies wholly inside an argument substituted into the body:
      // then it maps back through that argument (`landings`).
      if (Number.isInteger(annotation.rawStart)) {
        const landing = displayRange
          ? landings.find((item) => annotation.rawStart >= item.at && annotation.rawEnd <= item.at + item.length)
          : { at: 0, source: offsetOf };
        if (landing) {
          const shift = landing.source - landing.at;
          shifted.rawStart += shift;
          shifted.rawInnerStart += shift;
          shifted.rawEnd += shift;
        } else {
          delete shifted.rawStart;
          delete shifted.rawInnerStart;
          delete shifted.rawEnd;
        }
      }
      annotations.push(shifted);
    }
    for (const style of nested.styles || []) {
      styles.push({ ...style, start: displayOffset + style.start, end: displayOffset + style.end });
    }
  };
  // The text between two source offsets, converted; every character keeps
  // its own source range, so it stays editable in place.
  const appendInner = (start, end) => {
    if (displayNesting >= MAX_DISPLAY_NESTING) {
      for (let at = start; at < end; at += 1) {
        if (!"{}\\%$".includes(raw[at])) appendCopied(raw[at], at);
      }
      return;
    }
    const spans = (fromArguments?.spans || [])
      .filter(([from, to]) => from < end && to > start)
      .map(([from, to]) => [Math.max(from, start) - start, Math.min(to, end) - start]);
    displayNesting += 1;
    try {
      appendNested(latexToDisplay(raw.slice(start, end), "paragraph", macros, referenceContext, Math.max(depth, 1), false,
        spans.length ? { spans, depth: fromArguments.depth } : null), start);
    } finally {
      displayNesting -= 1;
    }
  };
  // The macro depth of a command at `at`: that of the call whose argument it
  // sits in, or this text's own.
  const macroDepthAt = (at) => (fromArguments?.spans.some(([from, to]) => at >= from && at < to) ? fromArguments.depth : depth);
  // Text that is not in the source (a macro body, expanded at `bodyDepth`):
  // converted, and every character maps to the source range of the command
  // that produced it.
  const appendExpanded = (text, rawStart, rawEnd, keepSpaces = false, landings = [], bodyDepth = depth) => {
    if (bodyDepth >= MAX_MACRO_DEPTH || macroExpansionsLeft <= 0 || displayNesting >= MAX_DISPLAY_NESTING) return;
    macroExpansionsLeft -= 1;
    const spans = landings.map((item) => [item.at, item.at + item.length]);
    displayNesting += 1;
    try {
      appendNested(latexToDisplay(text, "paragraph", macros, referenceContext, bodyDepth + 1, keepSpaces,
        spans.length ? { spans, depth: bodyDepth } : null), 0, [rawStart, rawEnd], landings);
    } finally {
      displayNesting -= 1;
    }
  };
  const appendStyled = (style, write) => {
    const start = display.length;
    write();
    if (style && display.length > start) styles.push({ type: style, start, end: display.length });
  };
  const flatText = (text) => latexToDisplay(text, "paragraph", macros, referenceContext, depth + 1).display.replace(/\s+/g, " ").trim();
  const skipBlanks = (at) => {
    while (raw[at] === " " || raw[at] === "\t") at += 1;
    return at;
  };
  // The arguments of a command by its signature; null when a mandatory one is missing.
  const readArguments = (sig, from) => {
    const found = [];
    let at = from;
    for (const type of sig) {
      if (type === "o" || type === "p") {
        const next = skipBlanks(at);
        const close = type === "o"
          ? (scan[next] === "[" ? bracketEnd(scan, next) : -1)
          : (scan[next] === "(" ? scan.indexOf(")", next) : -1);
        if (close >= 0 && !/\n[ \t\r]*\n/.test(scan.slice(next, close))) {
          found.push({ start: next + 1, end: close });
          at = close + 1;
        } else found.push(null);
        continue;
      }
      const next = type === "M" ? at : skipBlanks(at);
      const close = scan[next] === "{" ? findClosingBrace(next) : -1;
      if (close < 0) {
        if (type === "M") {
          found.push(null);
          continue;
        }
        // Incomplete: report how far the arguments that were there reach.
        return { found, end: at, incomplete: true };
      }
      found.push({ start: next + 1, end: close });
      at = close + 1;
    }
    return { found, end: at };
  };

  let cursor = 0;
  while (cursor < raw.length) {
    const character = raw[cursor];
    if (character === "%") {
      // Every \% was consumed with its backslash, so this starts a comment.
      const newline = raw.indexOf("\n", cursor);
      cursor = newline < 0 ? raw.length : newline;
      continue;
    }
    if (character === "{") {
      // {\itshape text}: a font switch that lasts to the end of its group.
      const scoped = /^\{\s*\\(itshape|slshape|em|it|sl|bfseries|bf|ttfamily|tt|scshape|sc)(?![A-Za-z@])/.exec(scan.slice(cursor, cursor + 24));
      const close = scoped ? findClosingBrace(cursor) : -1;
      if (close >= 0) {
        const style = { itshape: "emph", slshape: "emph", em: "emph", it: "emph", sl: "emph", bfseries: "strong", bf: "strong", ttfamily: "code", tt: "code", scshape: "smallcaps", sc: "smallcaps" }[scoped[1]];
        appendStyled(style, () => appendInner(cursor + scoped[0].length, close));
        cursor = close + 1;
        continue;
      }
      cursor += 1;
      continue;
    }
    if (character === "}") {
      cursor += 1;
      continue;
    }
    if (character === "\r" && raw[cursor + 1] === "\n") {
      cursor += 1;
      continue;
    }
    if (character === "~") {
      appendReplacement(" ", cursor, cursor + 1);
      cursor += 1;
      continue;
    }
    if (character === "`" || (character === "'" && raw[cursor + 1] === "'")) {
      const double = raw[cursor + 1] === character;
      appendReplacement(character === "`" ? (double ? "“" : "‘") : "”", cursor, cursor + (double ? 2 : 1));
      cursor += double ? 2 : 1;
      continue;
    }
    if (character === "-" && raw[cursor + 1] === "-") {
      const length = raw[cursor + 2] === "-" ? 3 : 2;
      appendReplacement(length === 3 ? "—" : "–", cursor, cursor + length);
      cursor += length;
      continue;
    }
    // An escaped \$ was consumed with its backslash, so a "$" here opens math
    // even right after a \\ line break.
    if (character === "$") {
      const delimiterLength = raw[cursor + 1] === "$" ? 2 : 1;
      const closeToken = delimiterLength === 2 ? "$$" : "$";
      let close = scan.indexOf(closeToken, cursor + delimiterLength);
      while (close >= 0 && scan[close - 1] === "\\") close = scan.indexOf(closeToken, close + delimiterLength);
      if (close >= 0) {
        const latex = mathWithExplicitOptionals(raw.slice(cursor + delimiterLength, close).replace(/\\label\{[^{}]*\}/g, "").trim(), macros);
        appendReplacement(latex, cursor, close + delimiterLength, { type: "math", latex, display: delimiterLength === 2 });
        cursor = close + delimiterLength;
        continue;
      }
      cursor += delimiterLength;
      continue;
    }
    if (character !== "\\") {
      appendCopied(character, cursor);
      cursor += 1;
      continue;
    }

    const escaped = raw[cursor + 1];
    if (escaped === "\\") {
      // \\, \\* and \\[4pt]
      let end = cursor + 2;
      if (raw[end] === "*") end += 1;
      if (raw[end] === "[") {
        const close = raw.indexOf("]", end);
        if (close >= 0 && /^\[[^\]\n]{0,24}\]$/.test(raw.slice(end, close + 1))) end = close + 1;
      }
      appendStyled("linebreak", () => appendReplacement("\n", cursor, end));
      cursor = end;
      continue;
    }
    if (escaped === "(" || escaped === "[") {
      const closeToken = escaped === "(" ? "\\)" : "\\]";
      const close = scan.indexOf(closeToken, cursor + 2);
      if (close >= 0) {
        const latex = mathWithExplicitOptionals(raw.slice(cursor + 2, close).replace(/\\label\{[^{}]*\}/g, "").trim(), macros);
        appendReplacement(latex, cursor, close + 2, { type: "math", latex, display: escaped === "[" });
        cursor = close + 2;
        continue;
      }
      cursor += 2;
      continue;
    }
    if (escaped !== undefined && Object.hasOwn(ACCENT_MARKS, escaped) && !/[A-Za-z]/.test(escaped)) {
      // \'e  \'{e}  \"{\i}  \~{}
      let at = cursor + 2;
      let base = null;
      let end = at;
      if (raw[at] === "{") {
        const close = findClosingBrace(at);
        if (close >= 0) {
          base = raw.slice(at + 1, close).trim();
          end = close + 1;
        }
      } else if (raw[at] === "\\" && /^\\[ij](?![A-Za-z@])/.test(raw.slice(at, at + 3))) {
        base = raw.slice(at, at + 2);
        end = at + 2;
      } else if (raw[at] && /\S/.test(raw[at]) && raw[at] !== "\\") {
        base = raw[at];
        end = at + 1;
      }
      if (base !== null) {
        const letter = base.replace(/^\\([ij])$/, "$1");
        const value = letter === "" ? escaped : /^\p{L}$/u.test(letter) ? `${letter}${ACCENT_MARKS[escaped]}`.normalize("NFC") : letter;
        appendReplacement(value, cursor, end);
        cursor = end;
        continue;
      }
      cursor += 2;
      continue;
    }
    if (escaped !== undefined && Object.hasOwn(CONTROL_SYMBOLS, escaped)) {
      appendReplacement(CONTROL_SYMBOLS[escaped], cursor, cursor + 2);
      cursor += 2;
      continue;
    }
    const commandMatch = raw.slice(cursor, cursor + 80).match(/^\\([A-Za-z@]+)\*?/);
    if (!commandMatch) {
      cursor += escaped === undefined ? 1 : 2;
      continue;
    }
    // A \let copy (\let\oldfootnote\footnote) works like the command it was
    // made from, even after that command is redefined to call the copy.
    const letOf = macros.get(commandMatch[1])?.let;
    const command = letOf ?? commandMatch[1];
    const commandEnd = cursor + commandMatch[0].length;
    let argumentStart = skipBlanks(commandEnd);

    if (command === "verb" || command === "lstinline" || command === "mintinline") {
      // Literal text: nothing inside is a command, a comment or math.
      let at = commandEnd;
      if (command !== "verb" && raw[at] === "[") {
        const close = raw.indexOf("]", at);
        if (close >= 0) at = close + 1;
      }
      if (command === "mintinline" && raw[at] === "{") {
        const close = raw.indexOf("}", at);
        if (close >= 0) at = close + 1;
      }
      const delimiter = raw[at];
      let close = -1;
      if (delimiter === "{" && command !== "verb") close = findClosingBrace(at);
      else if (delimiter && !/[\sA-Za-z*]/.test(delimiter)) close = raw.indexOf(delimiter, at + 1);
      const newline = raw.indexOf("\n", at);
      if (close > at && (newline < 0 || close < newline || delimiter === "{")) {
        appendStyled("code", () => appendReplacement(raw.slice(at + 1, close), cursor, close + 1));
        cursor = close + 1;
        continue;
      }
      cursor = commandEnd;
      continue;
    }
    if (command === "iffalse") {
      // Switched-off text inside a sentence; maskLatex blanked it up to its \fi.
      const close = /\\fi(?![A-Za-z@])/.exec(scan.slice(commandEnd));
      cursor = close ? commandEnd + close.index + close[0].length : commandEnd;
      continue;
    }
    if (command === "ensuremath" && raw[argumentStart] === "{") {
      const close = findClosingBrace(argumentStart);
      if (close >= 0) {
        const latex = raw.slice(argumentStart + 1, close).trim();
        appendReplacement(latex, cursor, close + 1, { type: "math", latex, display: false });
        cursor = close + 1;
        continue;
      }
    }
    if (Object.hasOwn(ACCENT_MARKS, command)) {
      // \c{c}  \v{s}  \H{o}  \c c
      let base = null;
      let end = commandEnd;
      if (raw[argumentStart] === "{") {
        const close = findClosingBrace(argumentStart);
        if (close >= 0) {
          base = raw.slice(argumentStart + 1, close).trim();
          end = close + 1;
        }
      } else if (argumentStart > commandEnd && /\p{L}/u.test(raw[argumentStart] || "")) {
        base = raw[argumentStart];
        end = argumentStart + 1;
      }
      if (base !== null && /^\p{L}$/u.test(base)) {
        appendReplacement(`${base}${ACCENT_MARKS[command]}`.normalize("NFC"), cursor, end);
        cursor = end;
        continue;
      }
    }
    if (["def", "gdef", "edef", "xdef", "let"].includes(command)) {
      // \def\name#1{...} and \let\a=\b are code.
      const definition = /^\s*\\[A-Za-z@]+\s*(?:=?\s*\\[A-Za-z@]+|[^{}\n]*)/.exec(scan.slice(commandEnd));
      let end = definition ? commandEnd + definition[0].length : commandEnd;
      if (command !== "let" && scan[end] === "{") {
        const close = findClosingBrace(end);
        if (close >= 0) end = close + 1;
      }
      cursor = end;
      continue;
    }
    if (["vskip", "hskip", "kern", "vglue", "hglue"].includes(command)) {
      // TeX glue: \vskip 0.3in plus 2pt minus 1pt
      const glue = /^\s*-?(?:\d*\.)?\d+\s*(?:true)?(?:[a-z]{2}|\\[A-Za-z]+)(?:\s+(?:plus|minus)\s*-?(?:\d*\.)?\d+\s*(?:[a-z]{2,4}|\\[A-Za-z]+))*/.exec(raw.slice(commandEnd, commandEnd + 80));
      cursor = commandEnd + (glue ? glue[0].length : 0);
      continue;
    }
    if (["chadd", "chdel"].includes(command) && raw[argumentStart] === "{") {
      const close = findClosingBrace(argumentStart);
      if (close >= 0) {
        // The source range goes with the annotation, so the page's ✓/✕ names
        // this macro and not "the n-th one" (see trackedChangeGroups).
        const annotation = { type: command, start: display.length, end: display.length, rawStart: cursor, rawInnerStart: argumentStart + 1, rawEnd: close + 1 };
        annotations.push(annotation);
        appendInner(argumentStart + 1, close);
        annotation.end = display.length;
        cursor = close + 1;
        continue;
      }
    }
    if (command === "frac" && raw[argumentStart] === "{") {
      const numeratorClose = findClosingBrace(argumentStart);
      let denominatorOpen = numeratorClose + 1;
      while (raw[denominatorOpen] === " " || raw[denominatorOpen] === "\t") denominatorOpen += 1;
      const denominatorClose = numeratorClose >= 0 && raw[denominatorOpen] === "{" ? findClosingBrace(denominatorOpen) : -1;
      if (denominatorClose >= 0) {
        appendReplacement("(", cursor, argumentStart + 1);
        appendInner(argumentStart + 1, numeratorClose);
        appendReplacement(")/(", numeratorClose, denominatorOpen + 1);
        appendInner(denominatorOpen + 1, denominatorClose);
        appendReplacement(")", denominatorClose, denominatorClose + 1);
        cursor = denominatorClose + 1;
        continue;
      }
    }
    if (["begin", "end"].includes(command) && raw[argumentStart] === "{") {
      const close = findClosingBrace(argumentStart);
      if (close >= 0) {
        // Environments whose \begin takes layout arguments (width, column
        // spec) would otherwise leak those arguments into the display text.
        let after = close + 1;
        const braceArguments = command === "begin" ? ENVIRONMENT_BRACE_ARGUMENTS[raw.slice(argumentStart + 1, close)] : 0;
        // [key=value, ...] right after \begin{...} is an option list, not prose.
        if (command === "begin" && !braceArguments && scan[after] === "[") {
          const optionsClose = bracketEnd(scan, after);
          if (optionsClose >= 0 && /^[^\]\n]*=/.test(scan.slice(after + 1, optionsClose))) after = optionsClose + 1;
        }
        if (braceArguments) {
          after = skipBlanks(after);
          if (raw[after] === "[") {
            const bracketClose = raw.indexOf("]", after);
            if (bracketClose >= 0) after = bracketClose + 1;
          }
          for (let group = 0; group < braceArguments; group += 1) {
            after = skipBlanks(after);
            if (raw[after] !== "{") break;
            const groupClose = findClosingBrace(after);
            if (groupClose < 0) break;
            after = groupClose + 1;
          }
        }
        appendReplacement("\n", cursor, after);
        cursor = after;
        continue;
      }
    }
    if (command === "captionof" && raw[argumentStart] === "{") {
      const environmentClose = findClosingBrace(argumentStart);
      if (environmentClose >= 0) {
        let second = environmentClose + 1;
        while (raw[second] === " " || raw[second] === "\t" || raw[second] === "\n") second += 1;
        if (raw[second] === "{") {
          const close = findClosingBrace(second);
          if (close >= 0) {
            appendInner(second + 1, close);
            cursor = close + 1;
            continue;
          }
        }
        cursor = environmentClose + 1;
        continue;
      }
    }
    if (command === "setlength" || command === "addtolength") {
      let next = argumentStart;
      for (let groupIndex = 0; groupIndex < 2; groupIndex += 1) {
        while (raw[next] === " " || raw[next] === "\t") next += 1;
        if (raw[next] === "\\" && groupIndex === 0) {
          // \setlength\parindent{0pt}
          next += (/^\\[A-Za-z@]+/.exec(raw.slice(next, next + 80)) || [""])[0].length;
          continue;
        }
        if (raw[next] !== "{") break;
        const close = findClosingBrace(next);
        if (close < 0) break;
        next = close + 1;
      }
      cursor = Math.max(commandEnd, next);
      continue;
    }
    if (command === "item") {
      // The blank after \item belongs to the bullet, not to the item text.
      const termClose = raw[commandEnd] === "[" || raw[argumentStart] === "[" ? bracketEnd(scan, argumentStart) : -1;
      if (termClose >= 0) {
        // \item[Term] of a description list.
        appendReplacement("\n• ", cursor, argumentStart + 1);
        appendStyled("strong", () => appendInner(argumentStart + 1, termClose));
        const afterTerm = skipBlanks(termClose + 1);
        appendReplacement(" ", termClose, Math.max(termClose + 1, afterTerm));
        cursor = Math.max(termClose + 1, afterTerm);
        continue;
      }
      appendReplacement("\n• ", cursor, Math.max(commandEnd, argumentStart));
      cursor = Math.max(commandEnd, argumentStart);
      continue;
    }
    if (["left", "right"].includes(command)) {
      cursor = commandEnd;
      continue;
    }
    if (["hat", "bar", "tilde", "vec"].includes(command)) {
      if (raw[argumentStart] === "{") {
        const close = findClosingBrace(argumentStart);
        if (close >= 0) {
          appendInner(argumentStart + 1, close);
          cursor = close + 1;
          continue;
        }
      }
      cursor = commandEnd;
      continue;
    }
    if (["section", "subsection", "subsubsection", "paragraph", "subparagraph"].includes(command)) {
      // \section[short]{long}: the short title is not shown.
      const optional = raw.slice(argumentStart).match(/^\s*\[[^\]\n]*\]\s*/);
      if (optional && raw[argumentStart + optional[0].length] === "{") argumentStart += optional[0].length;
      const close = raw[argumentStart] === "{" ? findClosingBrace(argumentStart) : -1;
      if (close >= 0) {
        appendInner(argumentStart + 1, close);
        cursor = close + 1;
        continue;
      }
    }
    if (Object.hasOwn(CITE_MODES, command)) {
      const mode = CITE_MODES[command];
      const notes = [];
      while (scan[argumentStart] === "[" && notes.length < 2) {
        const optionalClose = bracketEnd(scan, argumentStart);
        if (optionalClose < 0) break;
        notes.push(raw.slice(argumentStart + 1, optionalClose));
        argumentStart = optionalClose + 1;
      }
      const close = raw[argumentStart] === "{" ? findClosingBrace(argumentStart) : -1;
      if (close >= 0) {
        const keys = raw.slice(argumentStart + 1, close).split(",").map((key) => key.trim()).filter(Boolean);
        const before = notes.length === 2 ? flatText(notes[0]) : "";
        const after = notes.length ? flatText(notes.at(-1)) : "";
        const entries = keys.map((key) => referenceContext.citations?.[key] || null);
        // A hand-written thebibliography has numbers, not authors and years.
        const numeric = keys.length > 0 && entries.every((entry) => entry?.numeric && !entry.author);
        const parts = keys.map((key, position) => {
          const citation = entries[position];
          if (!citation) return key;
          if (numeric) return String(citation.number);
          if (mode === "author") return citation.author || key;
          if (mode === "year" || mode === "yearParen") return citation.year || "n.d.";
          return `${citation.author || key}, ${citation.year || "n.d."}`;
        });
        const textual = mode === "text" || mode === "bareText";
        // \footcite reads as a footnote: " [Author, Year]".
        const open = mode === "foot" ? " [" : numeric ? "[" : "(";
        const shut = numeric || mode === "foot" ? "]" : ")";
        const wrapped = mode === "foot" || (numeric ? mode !== "author" && mode !== "year" : mode === "paren" || mode === "yearParen");
        const whole = [cursor, close + 1];
        const citeStart = display.length;
        if (wrapped) appendReplacement(open, ...whole);
        if (before) appendReplacement(`${before} `, ...whole);
        for (let index = 0; index < parts.length; index += 1) {
          const last = index === parts.length - 1;
          let value = parts[index];
          if (textual && !numeric) {
            value = mode === "text"
              ? value.replace(/, ([^,]+)$/, (_, year) => ` (${year}${last && after ? `, ${after}` : ""})`)
              : value.replace(/, ([^,]+)$/, " $1");
          }
          appendReplacement(value, ...whole, { type: "citation", keys: [keys[index]] });
          if (!last) appendReplacement(numeric ? ", " : "; ", ...whole);
        }
        if (after && !(mode === "text" && !numeric)) appendReplacement(`, ${after}`, ...whole);
        if (wrapped) appendReplacement(shut, ...whole);
        if (mode === "foot") styles.push({ type: "footnote", start: citeStart, end: display.length });
        cursor = close + 1;
        continue;
      }
    }
    if (REFERENCE_COMMANDS.has(command) && raw[argumentStart] === "{") {
      const close = findClosingBrace(argumentStart);
      if (close >= 0) {
        const keys = raw.slice(argumentStart + 1, close).split(",").map((key) => key.trim()).filter(Boolean);
        if (!keys.length) keys.push("");
        let previousType = null;
        for (const [position, key] of keys.entries()) {
          const reference = referenceContext.labels?.[key];
          const number = reference?.number || "?";
          const guessed = LABEL_PREFIX_TYPES[key.split(":")[0].toLowerCase()];
          const type = reference?.type && reference.type !== "reference" ? reference.type : guessed || "reference";
          const title = `${type[0]?.toUpperCase() || "R"}${type.slice(1)}`;
          let value = number;
          if (command === "eqref") value = `(${number})`;
          else if (command === "pageref" || command === "autopageref") value = String(reference?.page || "?");
          else if (["autoref", "Autoref", "cref", "Cref", "vref", "Vref"].includes(command)) value = type === previousType ? number : `${title} ${number}`;
          if (position > 0) appendReplacement(", ", cursor, close + 1);
          appendReplacement(value, cursor, close + 1, { type: "reference", key, targetType: type, page: reference?.page || null });
          previousType = type;
        }
        cursor = close + 1;
        continue;
      }
    }
    // A command the author defined (\newcommand{\P}{\mathbb{P}}, their own
    // \todo) is theirs; \providecommand does not replace a package's.
    const own = letOf === undefined ? macros.get(command) : undefined;
    const spec = own !== undefined && !own?.provide ? null : TEXT_COMMANDS.get(command);
    if (spec) {
      if (spec.text !== undefined) {
        appendStyled(spec.style, () => appendReplacement(spec.text, cursor, commandEnd));
        cursor = commandEnd;
        continue;
      }
      if (spec.sig === "*") {
        // A definition: its name and every group that follows are code.
        let at = commandEnd;
        for (;;) {
          let next = at;
          while (/[ \t\r\n]/.test(scan[next] || "") && !/^\r?\n[ \t\r]*\n/.test(scan.slice(next))) next += 1;
          if (scan[next] === "{") {
            const close = findClosingBrace(next);
            if (close < 0) break;
            at = close + 1;
          } else if (scan[next] === "[") {
            const close = bracketEnd(scan, next);
            if (close < 0) break;
            at = close + 1;
          } else if (at === commandEnd && scan[next] === "\\" && /^\\[A-Za-z@]+/.test(scan.slice(next, next + 80))) {
            at = next + /^\\[A-Za-z@]+/.exec(scan.slice(next, next + 80))[0].length;
          } else break;
        }
        cursor = at;
        continue;
      }
      const parsed = readArguments(spec.sig, commandEnd);
      if (parsed.incomplete) {
        // An argument is missing (or is cut off, as in a piece of a macro
        // body): drop the name and the arguments that came before it.
        cursor = Math.max(commandEnd, parsed.end);
        continue;
      }
      const shown = (spec.show || []).map((position) => parsed.found[position]).filter(Boolean);
      if (shown.length) {
        appendStyled(spec.style, () => {
          // The text the command adds maps to the whole call: deleting the
          // "[" of a footnote must not delete "\footnote{" alone.
          if (spec.before) appendReplacement(spec.before, cursor, parsed.end);
          for (const [position, argument] of shown.entries()) {
            if (position > 0 && spec.sep !== "") appendReplacement(spec.sep ?? " ", shown[position - 1].end, argument.start);
            if (spec.verbatim) {
              for (let at = argument.start; at < argument.end; at += 1) {
                if (raw[at] === "\\" && /[%#&_{}~^\\]/.test(raw[at + 1] || "")) continue;
                appendCopied(raw[at], at);
              }
            } else appendInner(argument.start, argument.end);
          }
          if (spec.after) appendReplacement(spec.after, cursor, parsed.end);
        });
      }
      cursor = parsed.end;
      continue;
    }
    // A macro is expanded while the depth and expansion limits allow. One
    // whose body calls itself would only repeat itself until they stop it, so
    // it is shown like a command this parser does not know, as is any macro
    // once the limits are reached.
    const macroDepth = macroDepthAt(cursor);
    const macro = own !== undefined && macroDepth < MAX_MACRO_DEPTH && macroExpansionsLeft > 0 && displayNesting < MAX_DISPLAY_NESTING ? own : null;
    const body = macro === null ? "" : typeof macro === "string" ? macro : String(macro?.body ?? "");
    if (macro !== null && !new RegExp(`\\\\${command}(?![A-Za-z@])`).test(body)) {
      const params = typeof macro === "string" ? 0 : macro.params || 0;
      const optional = typeof macro === "string" ? null : macro.optional ?? null;
      // An operator or a bare math macro used in prose shows its name.
      if (macro?.mathOnly) {
        appendReplacement(flatText(body.replace(/^\\operatorname\*?/, "")), cursor, commandEnd);
        cursor = commandEnd;
        continue;
      }
      const parsed = readArguments(`${optional === null ? "" : "o"}${"m".repeat(params)}`, commandEnd);
      if (!parsed.incomplete) {
        const values = parsed.found.map((argument, position) => (argument
          ? { range: argument, text: raw.slice(argument.start, argument.end) }
          : { range: null, text: position === 0 && optional !== null ? optional : "" }));
        const alias = /^\\([A-Za-z@]+)\s*\{\s*#1\s*\}$/.exec(body);
        if (!values.length) {
          appendExpanded(body, cursor, parsed.end, false, [], macroDepth);
        } else if (alias && values.length === 1 && values[0].range && TEXT_COMMANDS.get(alias[1])?.show?.length === 1 && TEXT_COMMANDS.get(alias[1]).sig === "m") {
          // \newcommand{\term}[1]{\emph{#1}}: the argument stays editable and keeps the style.
          appendStyled(TEXT_COMMANDS.get(alias[1]).style, () => appendInner(values[0].range.start, values[0].range.end));
        } else {
          // The arguments are substituted into the body and the result is
          // converted as a whole, so a command in the body keeps its argument:
          // Figure~\ref{#1} shows "Figure 3", not "\ref" and a bare key.
          // Text the body adds, and text built from an argument that is not
          // shown as it is (a \ref key, a \cite key), map to the whole call.
          // Text of an argument that is shown maps to its own source range.
          const landings = [];
          let substituted = "";
          let last = 0;
          for (const placeholder of body.matchAll(/#([1-9])/g)) {
            substituted += body.slice(last, placeholder.index);
            const value = values[Number(placeholder[1]) - 1];
            if (value?.range) landings.push({ at: substituted.length, length: value.text.length, source: value.range.start });
            substituted += value?.text ?? "";
            last = placeholder.index + placeholder[0].length;
          }
          // The blanks of "[#1: #2]" are part of the text.
          appendExpanded(`${substituted}${body.slice(last)}`, cursor, parsed.end, true, landings, macroDepth);
        }
        cursor = parsed.end;
        continue;
      }
    }
    const common = {
      eg: "e.g.", ie: "i.e.", etal: "et al.", vs: "vs.",
      ell: "ℓ", alpha: "α", beta: "β", gamma: "γ", theta: "θ", lambda: "λ",
      mu: "μ", sigma: "σ", times: "×", pm: "±", leq: "≤", geq: "≥",
      sum: "∑", prod: "∏", in: "∈", cdot: "·", approx: "≈", neq: "≠",
      uparrow: "↑", downarrow: "↓",
      leftarrow: "←", rightarrow: "→", Leftrightarrow: "⇔", lvert: "|", rvert: "|",
    }[command];
    if (common) {
      appendReplacement(common, cursor, commandEnd);
      cursor = commandEnd;
      continue;
    }
    // A command this parser does not know. With arguments, their text is
    // shown and the name is not; alone, the command is shown as it is
    // written (marked "command" for the page), never as a bare word.
    const groups = [];
    let at = commandEnd;
    for (;;) {
      if (scan[at] === "[") {
        const close = bracketEnd(scan, at);
        if (close < 0 || /\n/.test(scan.slice(at, close))) break;
        at = close + 1;
        continue;
      }
      const open = skipBlanks(at);
      const close = scan[open] === "{" ? findClosingBrace(open) : -1;
      if (close < 0) break;
      groups.push({ start: open + 1, end: close });
      at = close + 1;
    }
    const filled = groups.filter((group) => raw.slice(group.start, group.end).trim());
    if (!filled.length) {
      appendStyled("command", () => appendReplacement(`\\${commandMatch[1]}`, cursor, commandEnd));
      cursor = commandEnd;
      continue;
    }
    for (const [position, group] of filled.entries()) {
      if (position > 0) appendReplacement(" ", filled[position - 1].end, group.start);
      appendInner(group.start, group.end);
    }
    cursor = at;
  }

  const value = display.join("");
  const leftTrim = keepEdges ? 0 : value.length - value.trimStart().length;
  const rightEdge = keepEdges ? value.length : value.trimEnd().length;
  const clip = (ranges) => ranges
    .map((range) => ({ ...range, start: range.start - leftTrim, end: range.end - leftTrim }))
    .filter((range) => range.end > 0 && range.start < rightEdge - leftTrim)
    .map((range) => ({ ...range, start: Math.max(0, range.start), end: Math.min(rightEdge - leftTrim, range.end) }));
  return {
    display: value.slice(leftTrim, rightEdge),
    displayStarts: displayStarts.slice(leftTrim, rightEdge),
    displayEnds: displayEnds.slice(leftTrim, rightEdge),
    annotations: clip(annotations),
    styles: clip(styles),
    hidden: false,
  };
}

export function commandArgument(value, command) {
  const match = new RegExp(`\\\\${command}\\*?(?:\\s*\\[[^\\]]*\\])?\\s*\\{`, "i").exec(value);
  if (!match) return null;
  const openAt = match.index + match[0].lastIndexOf("{");
  return braceGroupAt(value, openAt);
}

export function renderTex(value, macros = new Map(), references = { labels: {}, citations: {} }) {
  const unwrapped = String(value || "")
    .replace(/\\(?:hyp|phantom|makebox)\s*\{([^{}]*)\}/g, "$1")
    .replace(/\\(?:tiny|scriptsize|small|normalsize|raggedright|centering)\b/g, "");
  return latexToDisplay(unwrapped, "paragraph", macros, references);
}

export function stripTex(value, macros = new Map(), references = { labels: {}, citations: {} }) {
  return renderTex(value, macros, references).display
    .replace(/\\Delta\b/g, "Δ")
    .replace(/\\(?:rightarrow|to)\b/g, "→")
    .replace(/\\([,%])/g, "$1")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCaptionDisplay(rendered) {
  const value = String(rendered?.display || "");
  const display = [];
  const displayStarts = [];
  const displayEnds = [];
  const replacements = [
    ["\\rightarrow", "→"],
    ["\\Delta", "Δ"],
    ["\\to", "→"],
    ["\\%", "%"],
    ["\\,", ""],
  ];
  const append = (text, start, end) => {
    for (const character of text) {
      display.push(character);
      displayStarts.push(start);
      displayEnds.push(end);
    }
  };
  for (let index = 0; index < value.length;) {
    const replacement = replacements.find(([source]) => value.startsWith(source, index));
    if (replacement) {
      const [source, target] = replacement;
      const last = index + source.length - 1;
      append(target, rendered.displayStarts[index], rendered.displayEnds[last]);
      index += source.length;
      continue;
    }
    const character = value[index];
    if (character === "{" || character === "}") {
      index += 1;
      continue;
    }
    if (/\s/.test(character)) {
      const first = index;
      while (index < value.length && /\s/.test(value[index])) index += 1;
      if (display.length && display.at(-1) !== " ") {
        append(" ", rendered.displayStarts[first], rendered.displayEnds[index - 1]);
      }
      continue;
    }
    append(character, rendered.displayStarts[index], rendered.displayEnds[index]);
    index += 1;
  }
  if (display.at(-1) === " ") {
    display.pop();
    displayStarts.pop();
    displayEnds.pop();
  }
  return { display: display.join(""), displayStarts, displayEnds };
}

export function auxGroups(value, startAt) {
  const groups = [];
  let cursor = startAt;
  while (cursor < value.length) {
    while (/\s/.test(value[cursor] || "")) cursor += 1;
    if (value[cursor] !== "{") break;
    const group = braceGroupAt(value, cursor);
    if (!group) break;
    groups.push(group.value);
    cursor = group.end;
  }
  return groups;
}

// Tracked changes: \chadd{...} (green addition) and \chdel{...} (red deletion)
// already present in the LaTeX source (for example written by a co-author or
// an external revision tool; the project must define both macros). Adjacent
// macros with only blank display text between them (spaces, "~", a comment
// line) form one reviewable group. The groups come from the display
// annotations, so the page's ✓/✕ buttons and the resolve use the same list:
// a macro inside a comment is never shown and never resolved, and one that
// comes from a macro body has no source range and gets no buttons.
export function trackedChangeGroups(rendered) {
  const groups = [];
  for (const annotation of rendered.annotations || []) {
    if (annotation.type !== "chadd" && annotation.type !== "chdel") continue;
    if (!Number.isInteger(annotation.rawStart)) continue;
    const previous = groups.at(-1);
    // A tracked change nested in the previous one is resolved with it.
    if (previous && annotation.rawStart >= previous.macros.at(-1).start && annotation.rawEnd <= previous.end) continue;
    const macro = { command: annotation.type, start: annotation.rawStart, innerStart: annotation.rawInnerStart, end: annotation.rawEnd };
    if (previous && macro.start >= previous.end && /^\s*$/.test(String(rendered.display || "").slice(previous.displayEnd, annotation.start))) {
      previous.macros.push(macro);
      previous.end = macro.end;
      previous.displayEnd = annotation.end;
    } else {
      groups.push({ start: macro.start, end: macro.end, displayEnd: annotation.end, macros: [macro] });
    }
  }
  return groups;
}
