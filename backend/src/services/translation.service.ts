import { keepsSpans, segmentMarkdown, splitAtSpans } from "../utils/markdown";
import { nllbService, type NLLBService } from "./nllb.service";
import { remoteGpuService, type RemoteGpuService } from "./remoteGpu.service";

export type ModelMode = "local" | "cloud";

export interface TranslateOptions {
  srcLang: string; // e.g. eng_Latn
  tgtLang: string; // e.g. hin_Deva
  mode?: ModelMode;
  signal?: AbortSignal;
}

export interface TranslationProgress {
  /** The whole document: translated so far, the rest in the original language. */
  text: string;
  done: number;
  total: number;
}

/** Sentences per request to the local process, small enough to share it and to stop early. */
const LOCAL_BATCH = 8;
const PROGRESS_MS = 120;
const CACHE_CHARS = 4_000_000;

/**
 * Translates Markdown sentence by sentence, always with NLLB-200: on this machine or on
 * the cloud GPU. Both run the same model, so they share one cache.
 */
export class TranslationService {
  /** Least recently used first. */
  private readonly cache = new Map<string, string>();
  private cachedChars = 0;

  constructor(
    private readonly local: Pick<NLLBService, "translate"> = nllbService,
    private readonly cloud: Pick<RemoteGpuService, "translate" | "url"> = remoteGpuService,
    private readonly maxCacheChars = CACHE_CHARS
  ) {}

  async translate(text: string, options: TranslateOptions): Promise<string> {
    let result = text;
    for await (const progress of this.stream(text, options)) result = progress.text;
    return result;
  }

  /** Yields the document as it fills in. The last value is the finished translation. */
  async *stream(markdown: string, options: TranslateOptions): AsyncGenerator<TranslationProgress> {
    const { sentences, render } = segmentMarkdown(markdown);
    const translations: (string | undefined)[] = new Array(sentences.length);
    const total = sentences.length;
    let done = 0;
    const progress = () => ({ text: render(translations), done, total });

    // A sentence that appears twice is translated once.
    const waiting = new Map<string, number[]>();
    sentences.forEach((sentence, index) => {
      const known = this.recall(sentence.text, options);
      if (known !== undefined) {
        translations[index] = known;
        done++;
      } else {
        const same = waiting.get(sentence.text);
        if (same) same.push(index);
        else waiting.set(sentence.text, [index]);
      }
    });

    const finish = (text: string, translated: string) => {
      this.remember(text, translated, options);
      for (const index of waiting.get(text)!) {
        translations[index] = translated;
        done++;
      }
    };

    if (done > 0 && done < total) yield progress();
    let lastYield = -Infinity;
    const texts = [...waiting.keys()];
    const broken: string[] = [];
    for await (const results of this.run(texts, options)) {
      for (const { index, translated } of results) {
        const text = texts[index];
        const { spans } = sentences[waiting.get(text)![0]];
        if (translated && keepsSpans(translated, spans)) finish(text, translated);
        else if (spans.length > 0) broken.push(text);
        // Nothing came back. The original is better than a hole in the lesson.
        else done += waiting.get(text)!.length;
      }
      if (done < total && performance.now() - lastYield >= PROGRESS_MS) {
        yield progress();
        lastYield = performance.now();
      }
    }

    // The model lost a formula: translate the words around each one instead.
    if (broken.length > 0) {
      const repairs = broken.map((text) => splitAtSpans(sentences[waiting.get(text)![0]]));
      const pieces = repairs.flatMap((repair) => repair.pieces);
      const translated = [...pieces];
      for await (const results of this.run(pieces, options)) {
        for (const result of results) translated[result.index] = result.translated || pieces[result.index];
      }
      let start = 0;
      repairs.forEach((repair, index) => {
        finish(broken[index], repair.join(translated.slice(start, (start += repair.pieces.length))));
      });
    }
    yield { ...progress(), done: total };
  }

  /** Where a translation runs: the cloud GPU if there is one, otherwise this computer. */
  place(mode?: ModelMode): "local" | "gpu" {
    return mode === "cloud" && this.cloud.url ? "gpu" : "local";
  }

  private async *run(
    texts: string[],
    options: TranslateOptions
  ): AsyncGenerator<{ index: number; translated: string }[]> {
    if (texts.length === 0) return;
    const { srcLang, tgtLang, mode, signal } = options;
    if (this.place(mode) === "gpu") {
      const missing = new Set(texts.keys());
      try {
        for await (const results of this.cloud.translate(texts, srcLang, tgtLang, signal)) {
          for (const { index } of results) missing.delete(index);
          yield results;
        }
        return;
      } catch (error) {
        signal?.throwIfAborted();
        console.warn("Cloud GPU translation failed, using this computer:", (error as Error).message);
      }
      // Both run the same model, so this computer can finish what the GPU started.
      const indexes = [...missing];
      for await (const results of this.run(indexes.map((index) => texts[index]), { ...options, mode: "local" })) {
        yield results.map(({ index, translated }) => ({ index: indexes[index], translated }));
      }
      return;
    }
    // The first sentence goes alone, so something appears quickly.
    for (let start = 0; start < texts.length; ) {
      const batch = texts.slice(start, start === 0 ? 1 : start + LOCAL_BATCH);
      const translated = await this.local.translate(batch, { srcLang, tgtLang, signal });
      const offset = start;
      yield translated.map((text, index) => ({ index: offset + index, translated: text }));
      start += batch.length;
    }
  }

  private key = (text: string, { srcLang, tgtLang }: TranslateOptions) =>
    `${srcLang}\0${tgtLang}\0${text}`;

  private recall(text: string, options: TranslateOptions): string | undefined {
    const key = this.key(text, options);
    const known = this.cache.get(key);
    if (known !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, known);
    }
    return known;
  }

  private remember(text: string, translated: string, options: TranslateOptions): void {
    const key = this.key(text, options);
    if (this.cache.has(key)) return;
    this.cache.set(key, translated);
    this.cachedChars += key.length + translated.length;
    for (const [oldKey, old] of this.cache) {
      if (this.cachedChars <= this.maxCacheChars) break;
      this.cache.delete(oldKey);
      this.cachedChars -= oldKey.length + old.length;
    }
  }
}

export const translationService = new TranslationService();
