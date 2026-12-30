import { HttpStatusError } from "../http";

// Supported Indian languages (22 official languages + English)
export const SUPPORTED_LANGUAGES = {
  // Major Indian Languages
  hi: 'Hindi',
  mr: 'Marathi',
  gu: 'Gujarati',
  bn: 'Bengali',
  ta: 'Tamil',
  te: 'Telugu',
  kn: 'Kannada',
  ml: 'Malayalam',
  pa: 'Punjabi',
  ur: 'Urdu',
  or: 'Odia',
  as: 'Assamese',
  ks: 'Kashmiri',
  kok: 'Konkani',
  mai: 'Maithili',
  mni: 'Manipuri',
  ne: 'Nepali',
  sa: 'Sanskrit',
  sd: 'Sindhi',
  sat: 'Santali',
  brx: 'Bodo',
  doi: 'Dogri',
  bho: 'Bhojpuri',
  en: 'English',
} as const;

export type SupportedLanguageCode = keyof typeof SUPPORTED_LANGUAGES;

const NLLB_CODES: Partial<Record<SupportedLanguageCode, string>> = {
  as: "asm_Beng",
  bho: "bho_Deva",
  bn: "ben_Beng",
  en: "eng_Latn",
  gu: "guj_Gujr",
  hi: "hin_Deva",
  kn: "kan_Knda",
  ks: "kas_Arab",
  mai: "mai_Deva",
  ml: "mal_Mlym",
  mni: "mni_Beng",
  mr: "mar_Deva",
  ne: "npi_Deva",
  or: "ory_Orya",
  pa: "pan_Guru",
  sa: "san_Deva",
  sat: "sat_Beng", // Named after the wrong script. The model writes Ol Chiki.
  sd: "snd_Arab",
  ta: "tam_Taml",
  te: "tel_Telu",
  ur: "urd_Arab",
};

/** The usual language of each script. English covers any Latin text. */
const SCRIPTS: [SupportedLanguageCode, RegExp][] = [
  ["en", /[A-Za-z]/g],
  ["hi", /[\u0900-\u097F]/g],
  ["bn", /[\u0980-\u09FF]/g],
  ["pa", /[\u0A00-\u0A7F]/g],
  ["gu", /[\u0A80-\u0AFF]/g],
  ["or", /[\u0B00-\u0B7F]/g],
  ["ta", /[\u0B80-\u0BFF]/g],
  ["te", /[\u0C00-\u0C7F]/g],
  ["kn", /[\u0C80-\u0CFF]/g],
  ["ml", /[\u0D00-\u0D7F]/g],
  ["ur", /[\u0600-\u06FF]/g],
];

/** Common words that tell the Devanagari languages apart. */
const DEVANAGARI_WORDS: [SupportedLanguageCode, Set<string>][] = [
  ["hi", new Set("है हैं का की के में और से को नहीं यह था थी थे होता होती कि पर".split(" "))],
  ["mr", new Set("आहे आहेत आणि नाही हे ते या होते होता मध्ये म्हणजे व तो ती किंवा".split(" "))],
  ["ne", new Set("छ छन् छैन र हो हुन्छ गर्न गर्छ यो पनि भएको लागि तथा".split(" "))],
  ["sa", new Set("अस्ति सन्ति च इति भवति एव तत् सः न अपि तु".split(" "))],
];

/** Enough to decide; a long document does not need to be read whole. */
const SAMPLE_CHARS = 20_000;

/** The entry with the highest score. The first one wins a tie. */
function most<K, V>(entries: [K, V][], score: (value: V) => number): [K, number] {
  return entries
    .map(([key, value]): [K, number] => [key, score(value)])
    .reduce((best, next) => (next[1] > best[1] ? next : best));
}

class LanguageService {
  /** The main language of a text, by its script and then by its common words. */
  detectLanguage(text: string): SupportedLanguageCode | "unknown" {
    const sample = text.slice(0, SAMPLE_CHARS);
    const [script, letters] = most(SCRIPTS, (letter) => sample.match(letter)?.length ?? 0);
    if (letters === 0) return "unknown";
    if (script === "bn" && /[\u09F0\u09F1]/.test(sample)) return "as"; // Letters Bengali lacks.
    if (script !== "hi") return script;
    const words = sample.split(/[^\u0900-\u0963]+/);
    return most(DEVANAGARI_WORDS, (known) => words.filter((word) => known.has(word)).length)[0];
  }

  /**
   * Get language name from code
   */
  getLanguageName(code: string): string {
    return SUPPORTED_LANGUAGES[code as SupportedLanguageCode] || 'Unknown';
  }

  /**
   * The NLLB-200 code of a language, such as hin_Deva. Throws for a language the
   * model was not trained on: guessing would return English as a translation.
   */
  toNLLBCode(code: SupportedLanguageCode): string {
    if (!Object.hasOwn(NLLB_CODES, code)) {
      const name = Object.hasOwn(SUPPORTED_LANGUAGES, code) ? SUPPORTED_LANGUAGES[code] : `"${code}"`;
      throw new HttpStatusError(400, `Unsupported language: the translation model does not know ${name}.`);
    }
    return NLLB_CODES[code]!;
  }
}

export const languageService = new LanguageService();
