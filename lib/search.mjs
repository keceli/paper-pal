// Passages and keyword search over reference text (the project brief, and
// later the knowledge base). Pure: text in, passages and ranked hits out.
//
// Ranking is BM25 over word tokens. It needs no model and no index on disk,
// and for a few hundred pages it is fast enough to rebuild on every change.

const PASSAGE_CHARS = 1200;

// Words too common to say anything about relevance.
const STOPWORDS = new Set(`
a about above after again against all also am an and any are as at be because been before being below
between both but by can could did do does doing down during each few for from further had has have having
he her here hers herself him himself his how i if in into is it its itself just me more most my myself no
nor not now of off on once only or other our ours ourselves out over own same she should so some such than
that the their theirs them themselves then there these they this those through to too under until up very
was we were what when where which while who whom why will with would you your yours yourself yourselves
`.split(/\s+/).filter(Boolean));

export function tokens(text) {
  return (String(text || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));
}

// Split one page of extracted text into passages of up to `maxChars`.
// Paragraphs (blank-line separated) are kept whole when they fit and packed
// together while they do; a longer paragraph is cut at sentence ends. Words
// hyphenated across a line end are joined, and line breaks inside a
// paragraph become spaces.
function pagePassages(text, maxChars) {
  const paragraphs = String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/(\p{L})-\n(\p{Ll})/gu, "$1$2")
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const pieces = paragraphs.flatMap((paragraph) => {
    if (paragraph.length <= maxChars) return [paragraph];
    const parts = [];
    let current = "";
    for (const sentence of paragraph.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)\s*/g) || [paragraph]) {
      if (current && current.length + sentence.length > maxChars) {
        parts.push(current.trim());
        current = "";
      }
      // A "sentence" longer than a passage (a table, a reference list) is cut
      // at the limit.
      for (let start = 0; start < sentence.length; start += maxChars) {
        const slice = sentence.slice(start, start + maxChars);
        if (current && current.length + slice.length > maxChars) {
          parts.push(current.trim());
          current = "";
        }
        current += slice;
      }
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
  });
  const passages = [];
  let current = "";
  for (const piece of pieces) {
    if (current && current.length + 1 + piece.length > maxChars) {
      passages.push(current);
      current = "";
    }
    current = current ? `${current} ${piece}` : piece;
  }
  if (current) passages.push(current);
  return passages;
}

// Passages of a document given as pages of text (a PDF has many, other files
// one). Each passage keeps its 1-based page number.
export function passagesOf(pages, { maxChars = PASSAGE_CHARS } = {}) {
  return (Array.isArray(pages) ? pages : [pages]).flatMap((text, index) =>
    pagePassages(text, maxChars).map((passage) => ({ page: index + 1, text: passage })));
}

// A BM25 index over items that have a `text` field.
export function createIndex(items) {
  const documents = items.map((item) => {
    const counts = new Map();
    const words = tokens(item.text);
    for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    return { item, counts, length: words.length };
  });
  const frequency = new Map();
  for (const document of documents) for (const word of document.counts.keys()) frequency.set(word, (frequency.get(word) || 0) + 1);
  const averageLength = documents.reduce((sum, document) => sum + document.length, 0) / (documents.length || 1);
  return { documents, frequency, averageLength };
}

// The best `limit` items for the query, best first, as { ...item, score }.
// Items that share no word with the query are left out.
export function search(index, query, { limit = 5, k1 = 1.2, b = 0.75 } = {}) {
  const words = [...new Set(tokens(query))];
  const total = index.documents.length;
  if (!words.length || !total) return [];
  const scored = [];
  for (const document of index.documents) {
    let score = 0;
    for (const word of words) {
      const count = document.counts.get(word);
      if (!count) continue;
      const containing = index.frequency.get(word);
      const idf = Math.log(1 + (total - containing + 0.5) / (containing + 0.5));
      score += idf * (count * (k1 + 1)) / (count + k1 * (1 - b + b * document.length / (index.averageLength || 1)));
    }
    if (score > 0) scored.push({ ...document.item, score });
  }
  return scored.sort((left, right) => right.score - left.score).slice(0, limit);
}
