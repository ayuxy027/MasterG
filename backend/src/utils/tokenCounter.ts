/**
 * Estimate how many model tokens a text takes. The models here do not share a
 * tokenizer, so an exact count for one is an estimate for the rest. This one leans
 * high for Indian scripts, so text that is said to fit does fit.
 */
export function countTokens(text: string): number {
    let tokens = 0;
    let letters = 0;
    let digits = 0;
    let symbols = 0;
    for (let i = 0; i <= text.length; i++) {
        const code = i < text.length ? text.charCodeAt(i) : 32;
        const letter = (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
        const digit = code >= 48 && code <= 57;
        const symbol = !letter && !digit && code > 32 && code < 128;
        // A run ends when the kind of character changes.
        if (letters && !letter) {
            tokens += Math.ceil(letters / 6);
            letters = 0;
        }
        if (digits && !digit) {
            tokens += Math.ceil(digits / 3);
            digits = 0;
        }
        if (symbols && !symbol) {
            tokens += Math.ceil(symbols / 2);
            symbols = 0;
        }
        if (letter) letters++;
        else if (digit) digits++;
        else if (symbol) symbols++;
        else if (code >= 128) tokens += 1.5;
    }
    return Math.ceil(tokens);
}

/** The longest start of a text that takes at most maxTokens. */
export function fitTokens(text: string, maxTokens: number): string {
    if (countTokens(text) <= maxTokens) return text;
    let fits = 0;
    let over = text.length;
    while (over - fits > 1) {
        const middle = (fits + over) >> 1;
        if (countTokens(text.slice(0, middle)) <= maxTokens) fits = middle;
        else over = middle;
    }
    return text.slice(0, fits).toWellFormed().replace(/\uFFFD$/, "");
}

// Where to cut, best first. Every cut is after the separator, so the pieces
// join back into the original text.
const BOUNDARIES = [
    /(?<=\n\n)(?!\n)/, // paragraphs
    /(?<=\n)/, // lines
    /(?<=[.!?\u0964\u0965]\s)/, // sentences
    /(?<=\s)(?!\s)/, // words
];

/** Cut a run with no boundaries in two, between characters. */
function halve(text: string): [string, string] {
    let mid = Math.ceil(text.length / 2);
    const last = text.charCodeAt(mid - 1);
    if (last >= 0xd800 && last <= 0xdbff) mid++;
    return [text.slice(0, mid), text.slice(mid)];
}

/**
 * Split text into chunks of at most maxTokens. Nothing is dropped or repeated:
 * the chunks joined together are the input.
 */
export function splitRecursively(text: string, maxTokens: number): string[] {
    const chunks: string[] = [];
    let current = '';
    let tokens = 0;
    const flush = () => {
        if (current) chunks.push(current);
        current = '';
        tokens = 0;
    };
    const add = (piece: string, level: number) => {
        const size = countTokens(piece);
        if (tokens + size <= maxTokens) {
            current += piece;
            tokens += size;
        } else if (size <= maxTokens || piece.length < 3) {
            flush();
            current = piece;
            tokens = size;
        } else {
            const pieces = level < BOUNDARIES.length ? piece.split(BOUNDARIES[level]) : halve(piece);
            for (const part of pieces) add(part, level + 1);
        }
    };
    add(text, 0);
    flush();
    return chunks;
}
