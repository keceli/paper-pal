// Citations inserted by Zotero's Word plugin. Each is a field whose
// instruction is "ADDIN ZOTERO_ITEM CSL_CITATION {json}"; the JSON lists the
// cited items with their Zotero URIs and, when the document stores them,
// their CSL data (title, author, issued, container-title, abstract, ...).

const PREFIX = /^ADDIN\s+ZOTERO_ITEM\s+CSL_CITATION\s*/;

// The item key in a Zotero URI of the author's own library
// (http://zotero.org/users/<id>/items/<KEY>); group items give null.
export function itemKeyFromUri(uri) {
  return /\/users\/(?:local\/)?[^/]+\/items\/([A-Z0-9]{8})$/.exec(String(uri || ""))?.[1] ?? null;
}

// Cited items in field instructions, each once: { uri, itemKey, data }.
export function zoteroCitations(instructions) {
  const seen = new Set();
  const items = [];
  for (const instruction of instructions || []) {
    if (!PREFIX.test(instruction)) continue;
    let citation;
    try {
      citation = JSON.parse(instruction.replace(PREFIX, ""));
    } catch {
      continue;
    }
    for (const item of Array.isArray(citation?.citationItems) ? citation.citationItems : []) {
      const uri = (Array.isArray(item?.uris) ? item.uris[0] : null) || (Array.isArray(item?.uri) ? item.uri[0] : null) || null;
      const data = item?.itemData && typeof item.itemData === "object" ? item.itemData : null;
      const identity = uri || data?.id || JSON.stringify(data?.title ?? null);
      if (seen.has(identity)) continue;
      seen.add(identity);
      items.push({ uri, itemKey: itemKeyFromUri(uri), data });
    }
  }
  return items;
}
