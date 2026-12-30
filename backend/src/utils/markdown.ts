/**
 * Splits Markdown into the sentences a translator should see and puts the
 * translations back, so headings, lists, tables, code and formulas survive.
 */

/**
 * Where something that must not be translated may start: a formula, code, a link, a
 * word, or an emoji or sign that the model has no token for.
 */
const TOKEN =
  /\$\$|\$(?!\s)|\\\(|\\\[|`|\[\d+\]|https?:\/\/[^\s)]+|[A-Za-z0-9]+|(?:(?![©®™])\p{Extended_Pictographic}|\p{Regional_Indicator}{1,2}|[∑∝∴∠⊥∥∪∩])(?:\p{Emoji_Modifier}|\uFE0F|\u200D\p{Extended_Pictographic})*/gu;
const CLOSERS: Record<string, string> = { "$$": "$$", $: "$", "\\(": "\\)", "\\[": "\\]", "`": "`" };
const CHEMICAL = /^(?:[A-Z][a-z]?\d*)+$/;

/**
 * Take protected spans out of a sentence: formulas, code, addresses, chemical
 * formulas, and text that already looks like a marker. Reads the text once, so a
 * long run of one character is not slow.
 */
function mask(text: string): { masked: string; spans: string[] } {
  const spans: string[] = [];
  const unclosed = new Set<string>();
  let masked = "";
  let position = 0;
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(text); match; match = TOKEN.exec(text)) {
    const [token] = match;
    const closer = CLOSERS[token];
    let end = match.index + token.length;
    if (closer) {
      if (unclosed.has(token)) continue;
      const close = text.indexOf(closer, end);
      if (close === -1) unclosed.add(token);
      // "$5 or $10" is prices, not a formula.
      if (close === -1 || (token === "$" && /\s/.test(text[close - 1]))) continue;
      end = close + closer.length;
    } else if (/^[A-Za-z0-9]/.test(token) && !token.includes("://")) {
      if (!/^[A-Z].*\d/.test(token) || !CHEMICAL.test(token)) continue;
    }
    spans.push(text.slice(match.index, end));
    masked += text.slice(position, match.index) + marker(spans.length);
    position = TOKEN.lastIndex = end;
  }
  return { masked: masked + text.slice(position), spans };
}

/** Drop bold, italic and link marks inside a sentence. The words may move in translation. */
function plainText(text: string): string {
  // Code and formulas may contain the same characters.
  return text
    .split(/(`[^`]*`|\$[^$]*\$)/)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      if (part.includes("](")) part = part.replace(/!?\[([^[\]]*)\]\([^()]*\)/g, "$1");
      return part
        .replace(/\*\*(?=[^\s*])([^*]*)(?<=[^\s*])\*\*/g, "$1")
        .replace(/(?<![\w*])\*(?=[^\s*])([^*]*)(?<=[^\s*])\*(?![\w*])/g, "$1");
    })
    .join("");
}

/** Indentation, then any quote, heading, list or checkbox marks. */
const LINE_START = /^\s*(?:>\s*)*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/;
const RULE = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|=+)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const FENCE = /^\s*(```|~~~)/;
/** "**Term:** text" and "**Term**: text", common in lists. */
const LABEL = /^\*\*([^*]+?)(:?)\*\*(:?)\s+(?=\S)/;
// Also the full stops of Urdu, Santali and Manipuri, and the Arabic question mark.
const SENTENCE_END = /(?<=[.!?\u0964\u0965\u06D4\u061F\u1C7E\uABEB]["')\]”’]?)\s+(?=\S)/;
/** The model reads 512 tokens and drops the rest without saying so. */
const MAX_CHARS = 600;
const HAS_WORDS = /\p{L}{2,}/u;

/** Marks a protected span inside a sentence. Translators copy it unchanged, or lose it. */
const marker = (index: number) => `[${index}]`;
const MARKER = /\[\s*(\d+)\s*\]/g;

type Part = string | Sentence;

export interface Sentence {
  /** What to translate. */
  text: string;
  /** Protected spans, by marker number. */
  spans: string[];
}

export interface Segmented {
  sentences: Sentence[];
  /** The document with the translations so far; the rest stays in the original language. */
  render(translations: ReadonlyArray<string | undefined>): string;
}

/** Cut a very long sentence after a comma or similar, or at least between words. */
function shorten({ masked, spans }: ReturnType<typeof mask>): ReturnType<typeof mask>[] {
  const chunks: string[] = [];
  while (masked.length > MAX_CHARS) {
    const head = masked.slice(0, MAX_CHARS);
    let cut = Math.max(...[", ", "; ", ": "].map((mark) => head.lastIndexOf(mark) + 1));
    if (cut < MAX_CHARS / 2) cut = head.lastIndexOf(" ");
    if (cut <= 0) break;
    chunks.push(masked.slice(0, cut));
    masked = masked.slice(cut).trimStart();
  }
  chunks.push(masked);
  // Markers are numbered from one again in each chunk.
  return chunks.map((chunk) => {
    const own: string[] = [];
    const renumbered = chunk.replace(/\[(\d+)\]/g, (_, number) => marker(own.push(spans[number - 1])));
    return { masked: renumbered, spans: own };
  });
}

export function segmentMarkdown(markdown: string): Segmented {
  const parts: Part[] = [];
  const sentences: Sentence[] = [];

  const addText = (text: string) => {
    plainText(text).split(SENTENCE_END).forEach((piece, index) => {
      if (index > 0) parts.push(" ");
      const whole = mask(piece);
      if (!HAS_WORDS.test(whole.masked)) {
        if (piece) parts.push(piece);
        return;
      }
      shorten(whole).forEach(({ masked, spans }, chunk) => {
        if (chunk > 0) parts.push(" ");
        const sentence = { text: masked.trim(), spans };
        sentences.push(sentence);
        parts.push(sentence);
      });
    });
  };

  const addInline = (text: string) => {
    const label = LABEL.exec(text);
    if (label) {
      parts.push("**");
      addText(label[1]);
      parts.push(`${label[2]}**${label[3]} `);
      text = text.slice(label[0].length);
    }
    const bold = /^\*\*([^*]+)\*\*$/.exec(text);
    if (bold) {
      parts.push("**");
      addText(bold[1]);
      parts.push("**");
    } else {
      addText(text);
    }
  };

  let fence: string | null = null;
  let math = false;
  markdown.split("\n").forEach((line, index) => {
    if (index > 0) parts.push("\n");
    const mark = FENCE.exec(line)?.[1];
    if (fence || mark) {
      if (!fence) fence = mark!;
      else if (mark === fence) fence = null;
      parts.push(line);
      return;
    }
    // A line with one "$$" opens or closes a formula block.
    const toggles = (line.split("$$").length - 1) % 2 === 1;
    if (math || toggles) {
      if (toggles) math = !math;
      parts.push(line);
      return;
    }
    if (!line.trim() || RULE.test(line)) {
      parts.push(line);
      return;
    }
    if (TABLE_ROW.test(line)) {
      for (const cell of line.split(/(\|)/)) {
        if (!HAS_WORDS.test(cell)) {
          parts.push(cell);
          continue;
        }
        parts.push(" ");
        addInline(cell.trim());
        parts.push(" ");
      }
      return;
    }
    const start = LINE_START.exec(line)![0];
    parts.push(start);
    addInline(line.slice(start.length).trimEnd());
  });

  return {
    sentences,
    render(translations) {
      let next = 0;
      return parts
        .map((part) => {
          if (typeof part === "string") return part;
          return restoreSpans(translations[next++] ?? part.text, part.spans);
        })
        .join("");
    },
  };
}

const restoreSpans = (text: string, spans: string[]) =>
  text.replace(MARKER, (found, number) => spans[number - 1] ?? found);

/** Whether every protected span has exactly one marker in the translation. */
export function keepsSpans(translation: string, spans: string[]): boolean {
  const found = Array.from(translation.matchAll(MARKER), (match) => Number(match[1])).sort((a, b) => a - b);
  return found.length === spans.length && found.every((number, index) => number === index + 1);
}

/**
 * The text around a sentence's protected spans, for when a translator lost a
 * marker: translated in pieces, the spans cannot be lost.
 */
export function splitAtSpans(sentence: Sentence): { pieces: string[]; join(translated: string[]): string } {
  const parts = sentence.text.split(/(\[\d+\])/);
  const words = parts.map((part) => HAS_WORDS.test(part));
  return {
    pieces: parts.filter((_, index) => words[index]).map((part) => part.trim()),
    join(translated) {
      let next = 0;
      return parts
        .map((part, index) => (words[index] ? ` ${translated[next++]} ` : part))
        .join("")
        .replace(/ {2,}/g, " ")
        .trim();
    },
  };
}
