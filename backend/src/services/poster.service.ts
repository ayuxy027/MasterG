import { RAG_CONSTANTS } from "../config/ragConstants";
import env from "../config/env";
import { http } from "../http/client";
import path from "path";
import { setTimeout as sleep } from "timers/promises";

interface ImageGenerationParams {
  prompt: { positive: string; negative: string };
  aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
  /** Cancels the job, for example when the client disconnects. */
  signal?: AbortSignal;
}

interface EnhanceQueryParams {
  query: string;
  category: string;
  language?: string;
  aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
  signal?: AbortSignal;
}

interface QueryAnalysis {
  topic: string;
  keyElements: string[];
  visualStyle: string;
  textElements: string[];
}

export interface ComfyPrompt {
  positive: string;
  negative: string;
}

const COMFY_URL = "http://127.0.0.1:8188"; // Local ComfyUI
const WORKFLOW_PATH = path.join(import.meta.dir, "../workflows/poster.json");
/** Wait up to 5 minutes, polling once a second. */
const MAX_ATTEMPTS = 300;
const POLL_INTERVAL_MS = 1000;
const COMFY_TIMEOUT_MS = 30000;

// Enhanced prompts, least recently used first.
const promptCache = new Map<string, { enhanced: ComfyPrompt; expiresAt: number }>();
const CACHE_TTL = 30 * 60 * 1000; // 30 minutes
const CACHE_MAX_ENTRIES = 100;

export class PosterService {
  private async analyzeQuery(
    query: string,
    category: string,
    language: string,
    signal?: AbortSignal
  ): Promise<QueryAnalysis> {
    try {
      // Use Ollama/Deepseek
      const ollamaUrl = env.OLLAMA_URL;
      const ollamaModel = env.OLLAMA_CHAT_MODEL;

      const prompt = `You are an educational content analyst. Analyze this poster request for Indian students:

Query: "${query}"
Category: ${category}
Language: ${language}

Provide a DETAILED analysis. Think deeply about what students need to learn about this topic.

Return ONLY valid JSON in this exact format (no markdown, no code blocks):
{
  "topic": "detailed topic description with context",
  "keyElements": ["specific element 1", "element 2"],
  "visualStyle": "description of visual approach",
  "textElements": ["title in ${language}", "label 1"]
}

Be EXTREMELY specific and educational. Return ONLY the JSON:`;

      const response = await http.post(
        `${ollamaUrl}/api/generate`,
        {
          model: ollamaModel,
          prompt,
          stream: false,
          options: {
            temperature: 0.4,
            num_predict: 400,
            num_ctx: RAG_CONSTANTS.LLM_CTX,
          },
        },
        { timeout: 45001, signal }
      );

      if (response.data.response) {
        const analysisText = response.data.response.trim();
        const jsonMatch = analysisText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          return JSON.parse(jsonMatch[0]);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.error("Query analysis error (Ollama):", error);
    }

    return this.createFallbackAnalysis(query, category, language);
  }

  private createFallbackAnalysis(
    query: string,
    category: string,
    language: string
  ): QueryAnalysis {
    return {
      topic: `${query} - educational topic in ${category}`,
      keyElements: [
        `Main visual representation of ${query}`,
        "Key concepts illustrated",
        "Educational examples"
      ],
      visualStyle: "Clear educational illustration style",
      textElements: [`${query} in ${language}`, "Key labels"]
    };
  }

  /**
   * Step 2: Enhance user query using Deepseek to get Positive and Negative prompts for ComfyUI
   */
  async enhanceQuery(params: EnhanceQueryParams): Promise<ComfyPrompt> {
    const {
      query,
      category,
      language = "English",
      aspectRatio = "1:1",
      signal,
    } = params;
    const cacheKey = JSON.stringify([query, category, language, aspectRatio]);

    const cached = promptCache.get(cacheKey);
    if (cached) {
      promptCache.delete(cacheKey);
      if (Date.now() < cached.expiresAt) {
        promptCache.set(cacheKey, cached);
        return cached.enhanced;
      }
    }

    try {
      const analysis = await this.analyzeQuery(query, category, language, signal);
      const educationalContext = this.getEducationalContext(category, language);

      const ollamaUrl = env.OLLAMA_URL;
      const ollamaModel = env.OLLAMA_CHAT_MODEL;

      const enhancementPrompt = `You are an expert prompt engineer for Stable Diffusion/ComfyUI, specializing in educational visual content.

TOPIC: "${query}"
ANALYSIS: ${JSON.stringify(analysis)}
CONTEXT: ${educationalContext}
LANGUAGE: ${language}
ASPECT RATIO: ${aspectRatio}

Task: Generate the BEST Positive and Negative prompts for an SDXL text-to-image model to create a PURELY VISUAL educational poster.

CRITICAL REQUIREMENTS:
1. NO TEXT, NO WORDS, NO LETTERS, NO LABELS on the image
2. Concepts must be explained through VISUAL ELEMENTS ONLY
3. Use clear, recognizable symbols, diagrams, illustrations, and visual metaphors
4. Simple but detailed visual storytelling
5. Educational concept should be immediately understandable from visuals alone

Positive Prompt Requirements:
- Start with: "NO TEXT, NO WORDS, NO LABELS, purely visual educational illustration"
- High quality, masterpiece, 8k, ultra detailed, professional illustration
- Specific visual elements that explain the concept (diagrams, symbols, visual metaphors)
- Clean educational poster style, flat design or detailed scientific illustration
- Clear visual hierarchy and composition
- Vibrant colors for educational clarity
- Simple background to focus on concept
- Visual storytelling elements that explain the topic

Negative Prompt Requirements:
- Start with: "text, words, letters, labels, captions, titles, writing, typography, numbers, symbols with text"
- Add: ugly, bad anatomy, blurry, low quality, watermark, signature, distortion, cluttered, messy, confusing
- Emphasize: "any form of written text or characters"

Return ONLY valid JSON:
{
  "positive": "NO TEXT, NO WORDS, NO LABELS, [your detailed visual-only prompt]",
  "negative": "text, words, letters, labels, captions, titles, writing, typography, [your other negative elements]"
}
`;

      const response = await http.post(
        `${ollamaUrl}/api/generate`,
        {
          model: ollamaModel,
          prompt: enhancementPrompt,
          stream: false,
          options: {
            temperature: 0.6,
            num_predict: 500,
            num_ctx: RAG_CONSTANTS.LLM_CTX,
          },
        },
        { timeout: 45001, signal }
      );

      if (response.data.response) {
        const jsonMatch = response.data.response.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed.positive && parsed.negative) {
            promptCache.set(cacheKey, { enhanced: parsed, expiresAt: Date.now() + CACHE_TTL });
            if (promptCache.size > CACHE_MAX_ENTRIES) {
              promptCache.delete(promptCache.keys().next().value!);
            }
            return parsed;
          }
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.error("Prompt enhancement error:", error);
    }

    // Fallback
    return {
      positive: `NO TEXT, NO WORDS, NO LABELS, purely visual educational illustration, masterpiece, ${query} concept explained through visuals only, ${category} style, detailed diagrams and symbols, clear visual metaphors, 8k, sharp focus, professional educational poster, vibrant colors, simple background`,
      negative: "text, words, letters, labels, captions, titles, writing, typography, numbers, any written characters, blurry, low quality, ugly, deformed, noisy, cluttered, messy, confusing, watermark, signature"
    };
  }

  /**
   * Generate poster using local ComfyUI
   */
  async generateImage(params: ImageGenerationParams): Promise<string> {
    const { prompt, aspectRatio = "1:1", signal } = params;

    // 1. Load Workflow JSON (a fresh copy, it is modified below)
    const workflow = await Bun.file(WORKFLOW_PATH).json();

    // 2. Modify Workflow (Inject Prompts & Size)
    const POSITIVE_ID = "6";
    const NEGATIVE_ID = "7";
    const SEED_NODE_ID = "3";
    const SIZE_NODE_ID = "5";

    // Update Prompts
    if (workflow[POSITIVE_ID]?.inputs) workflow[POSITIVE_ID].inputs.text = prompt.positive;
    if (workflow[NEGATIVE_ID]?.inputs) workflow[NEGATIVE_ID].inputs.text = prompt.negative;

    // Update Seed (Randomize)
    if (workflow[SEED_NODE_ID]?.inputs) {
      workflow[SEED_NODE_ID].inputs.seed = Math.floor(Math.random() * 1000000000000);
    }

    // Update Size based on Aspect Ratio
    let width = 1024;
    let height = 1024;
    switch (aspectRatio) {
      case "16:9": width = 1216; height = 832; break; // SDXL optimal
      case "9:16": width = 832; height = 1216; break;
      case "4:3": width = 1152; height = 896; break;
      case "3:4": width = 896; height = 1152; break;
    }

    if (workflow[SIZE_NODE_ID]?.inputs) {
      workflow[SIZE_NODE_ID].inputs.width = width;
      workflow[SIZE_NODE_ID].inputs.height = height;
    }

    // 3. Send to ComfyUI. Not cancellable: without the id the job could not be removed.
    signal?.throwIfAborted();
    const queueRes = await http.post(
      `${COMFY_URL}/prompt`,
      { prompt: workflow },
      { timeout: COMFY_TIMEOUT_MS }
    );

    const promptId = queueRes.data.prompt_id;
    if (!promptId) throw new Error("Failed to queue prompt in ComfyUI");

    try {
      const image = await this.waitForImage(promptId, signal);

      // 5. Fetch Image
      const query = new URLSearchParams({
        filename: image.filename,
        subfolder: image.subfolder ?? "",
        type: image.type ?? "output",
      });
      const imageRes = await http.get(`${COMFY_URL}/view?${query}`, {
        responseType: "arraybuffer",
        timeout: COMFY_TIMEOUT_MS,
        signal,
      });
      return Buffer.from(imageRes.data).toString("base64");
    } catch (error) {
      if (signal?.aborted) await this.cancelJob(promptId);
      throw error;
    }
  }

  /** 4. Poll until the job has an output image. */
  private async waitForImage(
    promptId: string,
    signal?: AbortSignal
  ): Promise<{ filename: string; subfolder?: string; type?: string }> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      await sleep(POLL_INTERVAL_MS, undefined, { signal });

      let history: any;
      try {
        const res = await http.get(`${COMFY_URL}/history/${promptId}`, {
          timeout: COMFY_TIMEOUT_MS,
          signal,
        });
        history = res.data[promptId];
      } catch (error) {
        signal?.throwIfAborted();
        continue; // Ignore polling errors
      }

      // Look for Saved Image output
      for (const output of Object.values<any>(history?.outputs ?? {})) {
        if (output.images?.length > 0 && output.images[0].filename) return output.images[0];
      }
      if (history?.status?.status_str === "error") {
        throw new Error("ComfyUI generation failed. Check the ComfyUI log.");
      }
    }

    // Double check if it's just stuck in queue
    const state = await this.queueState(promptId);
    if (state) {
      throw new Error(
        `ComfyUI generation is still ${state} after ${MAX_ATTEMPTS} seconds. Increase timeout.`
      );
    }
    throw new Error("ComfyUI generation timed out or failed to produce output. No history found.");
  }

  private async queueState(promptId: string): Promise<"running" | "pending" | null> {
    try {
      const { data } = await http.get(`${COMFY_URL}/queue`, { timeout: COMFY_TIMEOUT_MS });
      const has = (jobs: any[] | undefined) => !!jobs?.some((job) => job[1] === promptId);
      if (has(data.queue_running)) return "running";
      return has(data.queue_pending) ? "pending" : null;
    } catch {
      return null;
    }
  }

  /** Best effort: free the GPU when nobody is waiting for the image any more. */
  private async cancelJob(promptId: string): Promise<void> {
    try {
      const options = { timeout: 5000 };
      const state = await this.queueState(promptId);
      if (state === "pending") {
        await http.post(`${COMFY_URL}/queue`, { delete: [promptId] }, options);
      } else if (state === "running") {
        await http.post(`${COMFY_URL}/interrupt`, { prompt_id: promptId }, options);
      }
    } catch (error: any) {
      console.error("Failed to cancel ComfyUI job:", error.message);
    }
  }

  // --- Helpers ---

  private getEducationalContext(category: string, language: string): string {
    const contexts: Record<string, string> = {
      science: `Create scientifically accurate educational visuals.`,
      mathematics: `Design clear mathematical diagrams.`,
      history: `Illustrate historical events accurately.`,
      geography: `Create accurate maps and geographical features.`,
      "social-studies": `Visualize social concepts and community life.`,
      languages: `Design language learning aids.`,
      "general-knowledge": `Create informative general awareness posters.`,
      motivational: `Design inspirational posters.`,
      arts: `Illustrate artistic concepts.`,
      "health-education": `Create health awareness posters.`,
    };
    return contexts[category.toLowerCase()] || contexts["general-knowledge"];
  }

  async generateMultiplePosters(
    query: string,
    category: string,
    count: number = 4,
    language: string = "English",
    aspectRatio: "1:1" | "16:9" | "9:16" | "4:3" | "3:4" = "1:1",
    signal?: AbortSignal
  ): Promise<Array<{ imageBase64: string; enhancedPrompt: string }>> {
    // Deepseek prompt
    const enhanced = await this.enhanceQuery({
      query,
      category,
      language,
      aspectRatio,
      signal,
    });

    // Combine for frontend display
    const promptDisplay = `Positive: ${enhanced.positive}\nNegative: ${enhanced.negative}`;

    const results: Array<{ imageBase64: string; enhancedPrompt: string }> = [];

    // Serial generation for ComfyUI
    for (let i = 0; i < count; i++) {
      const imageBase64 = await this.generateImage({ prompt: enhanced, aspectRatio, signal });
      results.push({ imageBase64, enhancedPrompt: promptDisplay });
    }

    return results;
  }
}

export const posterService = new PosterService();
