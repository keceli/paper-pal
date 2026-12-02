// A small XML tokenizer for WordprocessingML parts. Word writes well-formed
// XML, so this does not validate: it splits the text into tags and character
// data, keeping every token's exact source span so that untouched parts can be
// copied through byte for byte.

const NAME = /^<\/?([A-Za-z_][\w.:-]*)/;

// Tokens in document order: { type, name, start, end }, where type is "open",
// "close", "empty" (self-closing), "text" or "other" (declaration, comment,
// processing instruction, CDATA). `xml.slice(start, end)` is the token.
export function tokenize(xml) {
  const tokens = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const lt = xml.indexOf("<", cursor);
    if (lt === -1) {
      tokens.push({ type: "text", name: null, start: cursor, end: xml.length });
      break;
    }
    if (lt > cursor) tokens.push({ type: "text", name: null, start: cursor, end: lt });
    let end;
    let type;
    if (xml.startsWith("<!--", lt)) {
      end = xml.indexOf("-->", lt + 4);
      end = end === -1 ? xml.length : end + 3;
      type = "other";
    } else if (xml.startsWith("<![CDATA[", lt)) {
      end = xml.indexOf("]]>", lt + 9);
      end = end === -1 ? xml.length : end + 3;
      type = "other";
    } else if (xml.startsWith("<?", lt) || xml.startsWith("<!", lt)) {
      end = xml.indexOf(">", lt);
      end = end === -1 ? xml.length : end + 1;
      type = "other";
    } else {
      end = tagEnd(xml, lt);
      type = xml[lt + 1] === "/" ? "close" : xml[end - 2] === "/" ? "empty" : "open";
    }
    const name = type === "other" ? null : NAME.exec(xml.slice(lt, Math.min(end, lt + 200)))?.[1] ?? null;
    tokens.push({ type, name, start: lt, end });
    cursor = end;
  }
  return tokens;
}

// The end of a tag that starts at `from`, skipping ">" inside quoted
// attribute values.
function tagEnd(xml, from) {
  let quote = null;
  for (let index = from + 1; index < xml.length; index += 1) {
    const character = xml[index];
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === "\"" || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index + 1;
    }
  }
  return xml.length;
}

// For each "open" token, the index of its matching "close" token.
export function matchElements(tokens) {
  const closing = new Map();
  const stack = [];
  tokens.forEach((token, index) => {
    if (token.type === "open") stack.push(index);
    else if (token.type === "close") {
      // Pop to the nearest open element with this name; Word's XML is
      // well-formed, so this is normally the top of the stack.
      for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
        if (tokens[stack[depth]].name === token.name) {
          closing.set(stack[depth], index);
          stack.length = depth;
          break;
        }
      }
    }
  });
  return closing;
}

// The value of attribute `name` in a tag's source text, decoded, or null.
export function attribute(tagText, name) {
  const match = new RegExp(`\\s${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tagText);
  return match ? decodeText(match[2] ?? match[3]) : null;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

export function decodeText(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, entity) => {
    if (entity[0] !== "#") return ENTITIES[entity];
    const code = entity[1] === "x" ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
  });
}

export function encodeText(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function encodeAttribute(text) {
  return encodeText(text).replace(/"/g, "&quot;");
}
