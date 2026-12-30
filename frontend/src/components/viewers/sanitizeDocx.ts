/**
 * docx-preview puts parts of a .docx into the page unescaped, so an uploaded file could
 * run script here. This cleans the parsed document before it is drawn.
 */

const SAFE_LINK = /^(https?:|mailto:|#)/i;

export function sanitizeDocx(document: unknown): void {
  const seen = new Set<object>();
  const waiting: unknown[] = [document];
  while (waiting.length > 0) {
    const node = waiting.pop();
    if (!node || typeof node !== "object" || seen.has(node) || ArrayBuffer.isView(node)) continue;
    seen.add(node);
    const item = node as Record<string, unknown>;
    // A symbol's character code goes into innerHTML.
    if (item.type === "symbol" && !/^[0-9a-f]{1,6}$/i.test(String(item.char))) item.char = "20";
    // A link's target becomes its href.
    if (item.targetMode === "External" && !SAFE_LINK.test(String(item.target))) item.target = "#"; // "" would reload the page
    // A drawing's XML attributes are copied to the element, event handlers included.
    if (item.type === "vmlElement" && item.attrs) {
      const attrs = item.attrs as Record<string, unknown>;
      for (const name of Object.keys(attrs)) if (/^on|href$/i.test(name)) delete attrs[name];
    }
    for (const child of Object.values(item)) waiting.push(child);
  }
}
