import { Zip } from "./zip";

const SLIDE_PATH = /^ppt\/slides\/slide(\d+)\.xml$/;
const NOTES_TARGET = /Target="[^"<>]*?(notesSlide\d+\.xml)"/;
// One tag and the text after it. Neither part can run past the next tag, so a
// scan stays linear however broken the XML is.
const TAG = /<([^<>]*)>([^<]*)/g;

/** True for <name> and <name attributes>, but not for <name/>. */
const opens = (tag: string, name: string): boolean =>
  (tag === name || tag.startsWith(`${name} `)) && !tag.endsWith("/");

const ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&amp;": "&",
};

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:lt|gt|quot|apos|amp|#\d+|#x[\da-f]+);/gi, (entity) => {
    if (entity[1] !== "#") return ENTITIES[entity] ?? entity;
    const hex = entity[2].toLowerCase() === "x";
    const code = parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** Text of a Word document, with a blank line between paragraphs. */
export function extractDocxText(data: ArrayBuffer): string {
  const xml = new Zip(data).text("word/document.xml");
  if (xml === undefined) throw new Error("The file is not a Word document");
  let text = "";
  // Older copies of text boxes, kept in the file for old versions of Word.
  let fallback = false;
  for (const [, tag, following] of xml.matchAll(TAG)) {
    if (tag === "/mc:Fallback") fallback = false;
    else if (fallback) continue;
    else if (tag === "mc:Fallback") fallback = true;
    // Text and equation text
    else if (opens(tag, "w:t") || opens(tag, "m:t")) text += decodeEntities(following);
    // Tab stops in paragraph settings are also <w:tab>, but always have attributes.
    else if (tag === "w:tab/") text += "\t";
    else if (tag === "/w:p") text += "\n\n";
    else if (/^w:(?:br|cr)(?: .*)?\/$/s.test(tag)) text += "\n";
  }
  return text;
}

/** The text of each paragraph of a slide or notes page, one per line. */
function paragraphs(xml: string): string {
  const lines: string[] = [];
  let runs: string[] | null = null;
  for (const [, tag, following] of xml.matchAll(TAG)) {
    if (opens(tag, "a:p")) runs ??= [];
    else if (runs && opens(tag, "a:t")) runs.push(decodeEntities(following));
    else if (tag === "/a:p") {
      if (runs?.length) lines.push(runs.join(""));
      runs = null;
    }
  }
  return lines.join("\n");
}

/** Text of each slide followed by its notes, one paragraph per line, in slide order. */
export function extractPptxSlides(data: ArrayBuffer): string[] {
  const zip = new Zip(data);
  const slides = zip.paths
    .map((path) => ({ path, number: Number(SLIDE_PATH.exec(path)?.[1]) }))
    .filter((slide) => slide.number)
    .sort((a, b) => a.number - b.number);
  if (slides.length === 0) throw new Error("The file has no slides or is corrupted");

  const read = (path: string): string => paragraphs(zip.text(path) ?? "");

  return slides.map(({ path, number }) => {
    // Notes are numbered separately from slides; the relationship file links them.
    const rels = zip.text(`ppt/slides/_rels/slide${number}.xml.rels`);
    const notes = rels ? NOTES_TARGET.exec(rels)?.[1] : `notesSlide${number}.xml`;
    return [read(path), notes ? read(`ppt/notesSlides/${notes}`) : ""].filter(Boolean).join("\n");
  });
}
