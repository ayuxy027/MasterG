import { fitTokens } from "../utils/tokenCounter";
import { RAG_CONSTANTS } from "../config/ragConstants";
import { ollamaChatService } from "./ollamaChat.service";
import { vectorDBService } from "./vectordb.service";
import { documentService } from "./document.service";
import { translationService } from "./translation.service";
import { languageService, SupportedLanguageCode } from "./language.service";
import { LanguageCode, SUPPORTED_LANGUAGES } from "../config/constants";
import { env } from "../config/env";

// Enhanced key topic with description for quick recall
export interface KeyTopic {
  name: string;
  description: string;
}

// Enhanced important concept with 5 bullet point descriptions
export interface ImportantConcept {
  name: string;
  points: string[];
}

export interface LMRSummary {
  // Structured summary format for last-minute revision
  introduction: string; // Short intro paragraph (2-3 sentences)
  summaryPoints: string[]; // Bullet points with descriptions
  conclusion: string; // Conclusion paragraph (1-2 sentences)
  // Legacy field for backward compatibility
  summary?: string;
  // Enhanced fields with descriptions
  keyTopics: KeyTopic[];
  importantConcepts: ImportantConcept[];
  language: string;
}

export interface LMRQuestion {
  id: number;
  question: string;
  answer: string;
  subject: string;
  difficulty: "Easy" | "Medium" | "Hard";
  pageReference?: number;
}

export interface LMRQuiz {
  id: number;
  question: string;
  options: string[];
  correctAnswer: number;
  explanation: string;
  difficulty: "Easy" | "Medium" | "Hard";
  subject: string;
}

export interface LMRRecallNote {
  topic: string;
  keyPoints: string[];
  quickFacts: string[];
  mnemonics?: string[];
}

/**
 * Task types for the two-layer AI approach
 */
type LMRTaskType = "summary" | "questions" | "quiz" | "recallNotes";

/**
 * Compressed context from Layer 1
 */
interface CompressedContext {
  mainTopics: string[];
  keyFacts: string[];
  importantConcepts: string[];
  relevantExamples?: string[];
}

/**
 * Document metrics for dynamic content quantity calculation
 */
interface DocumentMetrics {
  wordCount: number;
  estimatedTopics: number;
  contentDensity: "light" | "medium" | "dense";
  recommendedRecallTopicCount: number; // 10-15 based on content
  recommendedQuestionCount: number; // 10-15 based on content
}

export interface LMRDocument {
  fullContent: string;
  pages: number;
}

export interface LMRContent {
  summary: LMRSummary;
  questions: LMRQuestion[];
  quiz: LMRQuiz[];
  recallNotes: LMRRecallNote[];
}

/** Translates one string of a single request. */
type Translate = (text: string) => Promise<string>;

const IMPORTANT_CONCEPT_COUNT = 8;

// Models put objects, lists or nothing where text belongs. The page cannot
// render an object, and whatever is returned here is cached.
function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(" ");
  if (!value || typeof value !== "object") return "";
  const item = value as Record<string, unknown>;
  return asText(
    item.text ?? item.content ?? item.point ?? item.fact ?? item.value ?? item.name ?? item.description
  );
}

const asList = (value: unknown): any[] =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];

const asTexts = (value: unknown): string[] => asList(value).map(asText).filter(Boolean);

const asDifficulty = (value: unknown): "Easy" | "Medium" | "Hard" =>
  value === "Easy" || value === "Hard" ? value : "Medium";

/** The model may give the index, the letter or the text of the right option. */
function answerIndex(answer: unknown, options: string[]): number | undefined {
  const given = asText(answer).trim().toLowerCase();
  if (!given) return;
  let index = /^\d+$/.test(given)
    ? Number(given)
    : options.findIndex((option) => option.trim().toLowerCase() === given);
  if (index === -1) {
    const letter = /^(?:option\s*)?\(?([a-d])(?:$|[).:])/.exec(given)?.[1];
    if (letter) index = letter.charCodeAt(0) - 97;
  }
  return index >= 0 && index < options.length ? index : undefined;
}

/** A reply with no usable item is asked for again, like one that is not JSON. */
function nonEmpty<T>(items: T[]): T[] {
  if (items.length === 0) throw new Error("The reply had no usable items");
  return items;
}

/**
 * Accepts a language code ("hi") or name ("hindi"), as clients send both.
 */
export function resolveLanguageName(language: string): string {
  const wanted = String(language).toLowerCase();
  const match = Object.entries(SUPPORTED_LANGUAGES).find(
    ([code, name]) => code === wanted || name.toLowerCase() === wanted
  );
  return match ? match[1] : SUPPORTED_LANGUAGES.en;
}

const legacySummaryText = (
  introduction: string,
  points: string[],
  conclusion: string
): string =>
  `${introduction} \n\n${points.map((p) => `• ${p}`).join("\n")} \n\n${conclusion} `;

/** Parse as written first: the repairs below can alter text inside strings. */
const PYTHON_LITERALS: Record<string, string> = {
  None: "null",
  True: "true",
  False: "false",
};

export class LMRService {
  /**
   * Helper: Sanitize JSON string from AI responses
   * Handles Python-style syntax (None, True, False) and malformed JSON
   */
  private sanitizeJSON(jsonString: string): string {
    let cleaned = jsonString;

    // Remove any markdown code block markers
    cleaned = cleaned.replace(/```json\s*/g, "");
    cleaned = cleaned.replace(/```\s*/g, "");

    // Replace Python-style None/True/False with JSON literals
    cleaned = cleaned.replace(
      /([:\[,]\s*)(None|True|False)(?=\s*[,}\]])/g,
      (_, before, word) => before + PYTHON_LITERALS[word]
    );

    // Remove trailing commas before closing brackets/braces (multiple passes)
    // This needs to run multiple times to handle nested structures
    for (let i = 0; i < 3; i++) {
      cleaned = cleaned.replace(/,(\s*[\}\]])/g, "$1");
    }

    // Fix specific pattern: ],} -> }] (remove comma between array close and object close)
    cleaned = cleaned.replace(/\],(\s*)\}/g, "]$1}");

    // Fix specific pattern: },] -> }] (remove comma between object close and array close)
    cleaned = cleaned.replace(/\},(\s*)\]/g, "}$1]");

    // Fix missing commas between array elements (common DeepSeek issue)
    cleaned = cleaned.replace(/\}(\s*)\{/g, "},$1{");
    cleaned = cleaned.replace(/\](\s*)\[/g, "],$1[");

    // Fix missing commas between string values (but not within strings)
    cleaned = cleaned.replace(/"\s*\n\s*"/g, '",\n"');

    return cleaned;
  }

  /**
   * Helper: Extract and parse JSON from AI response
   * Handles truncated responses, trailing text, and malformed structures
   */
  private extractAndParseJSON(response: string, isArray: boolean = false): any {
    const text = response.replace(/<think>[\s\S]*?<\/think>/g, "");
    const start = text.indexOf(isArray ? "[" : "{");
    if (start === -1) {
      throw new Error(
        `Failed to parse AI response: No JSON ${isArray ? "array" : "object"} found in response`
      );
    }

    const closers: string[] = [];
    let inString = false;
    let end = -1;
    // Last comma outside a string: where a cut-off item can be dropped
    let lastComma = -1;
    let closersAtComma = "";

    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (inString) {
        if (char === "\\") i++;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === "{") {
        closers.push("}");
      } else if (char === "[") {
        closers.push("]");
      } else if (char === ",") {
        lastComma = i;
        closersAtComma = [...closers].reverse().join("");
      } else if (char === "}" || char === "]") {
        closers.pop();
        if (closers.length === 0) {
          end = i + 1;
          break;
        }
      }
    }

    const candidates: string[] = [];
    if (end !== -1) {
      candidates.push(text.slice(start, end));
    } else {
      // Truncated: close what is still open, innermost first
      let open = text.slice(start);
      if (inString) open += '"';
      open = open.replace(/,\s*$/, "").replace(/:\s*$/, ": null");
      candidates.push(open + [...closers].reverse().join(""));
      if (lastComma !== -1) {
        candidates.push(text.slice(start, lastComma) + closersAtComma);
      }
    }

    let failure = "";
    for (const candidate of candidates) {
      try {
        return JSON.parse(candidate);
      } catch {
        try {
          return JSON.parse(this.sanitizeJSON(candidate));
        } catch (error) {
          failure = (error as Error).message;
        }
      }
    }
    throw new Error(`Failed to parse AI response: ${failure}`);
  }

  /**
   * ═══════════════════════════════════════════════════════════════════════════
   * DOCUMENT METRICS CALCULATOR
   * Analyzes document to dynamically determine content quantities
   * ═══════════════════════════════════════════════════════════════════════════
   */
  private calculateDocumentMetrics(
    content: string,
    pageCount: number = 1
  ): DocumentMetrics {
    // Basic text analysis
    const wordCount = content.match(/\S+/g)?.length ?? 0;

    // Estimate topics based on content structure
    const headings = content.match(/^#+\s+.+$|^[A-Z][^.!?\n]*:$/gm)?.length;
    const paragraphCount = () =>
      content.split(/\n\n+/).filter((p) => p.trim().length > 0).length;
    const estimatedTopics = Math.max(
      3,
      Math.min(12, headings || Math.ceil(paragraphCount() / 3))
    );

    // Determine content density
    const wordsPerPage = pageCount > 0 ? wordCount / pageCount : wordCount;
    const contentDensity: DocumentMetrics["contentDensity"] =
      wordsPerPage < 300 || wordCount < 500
        ? "light"
        : wordsPerPage < 600 || wordCount < 2000
          ? "medium"
          : "dense";

    let recommendedRecallTopicCount = { light: 10, medium: 12, dense: 15 }[contentDensity];
    let recommendedQuestionCount = { light: 10, medium: 12, dense: 15 }[contentDensity];

    // Fine-tune based on estimated topics
    if (estimatedTopics >= 8) {
      recommendedRecallTopicCount = Math.min(15, recommendedRecallTopicCount + 3);
      recommendedQuestionCount = Math.min(15, recommendedQuestionCount + 2);
    }

    return {
      wordCount,
      estimatedTopics,
      contentDensity,
      recommendedRecallTopicCount,
      recommendedQuestionCount,
    };
  }

  /**
   * ═══════════════════════════════════════════════════════════════════════════
   * TWO-LAYER AI APPROACH FOR RELIABLE JSON GENERATION
   * Layer 1: Context Compression - Extracts relevant info from full document
   * Layer 2: JSON Generation - Generates structured JSON from compressed context
   * ═══════════════════════════════════════════════════════════════════════════
   */

  /**
   * LAYER 1: Context Compressor
   * Takes the full document and task type, extracts only the most relevant information
   * Creates a concise, structured context for Layer 2 to process
   */
  private async compressContextForTask(
    documentContent: string,
    taskType: LMRTaskType,
    language: string,
    additionalParams?: { count?: number },
    signal?: AbortSignal
  ): Promise<CompressedContext> {
    const taskInstructions: Record<LMRTaskType, string> = {
      summary: `Extract information needed for a comprehensive summary:
- Identify 5-8 main topics covered in the document
- Extract 10-15 key facts and details
- List important concepts that students must understand
- Note any significant examples or case studies`,

      questions: `Extract information needed to generate ${additionalParams?.count || 10
        } Q&A pairs:
- Identify all factual statements that can be converted to questions
- Note specific details, definitions, and explanations
- List concepts that require deeper understanding
- Include any numerical data or specific facts`,

      quiz: `Extract information needed to generate ${additionalParams?.count || 10
        } MCQ questions:
- Identify facts that have clear correct/incorrect options
- Note definitions with possible confusing alternatives
- List concepts that students often misunderstand
- Include specific details that make good distractors`,

      recallNotes: `Extract information for last-minute revision notes:
- Identify the key topics that need to be remembered
- Extract bullet-point worthy facts
- Note any formulas, dates, or specific data
- Identify patterns that could become mnemonics`,
    };

    const excerpt = fitTokens(documentContent, RAG_CONSTANTS.MAX_DOC_TOK);
    const prompt = `You are an expert content analyzer. Your task is to extract and compress the most relevant information from a document for educational content generation.

NOTATION RULES (Enforce Simple Text):
- Math: Use plain text fractions (e.g., "1/3") NOT LaTeX (e.g., "\\frac{1}{3}")
- Chemistry: Use plain text formulas (e.g., "C6H12O6", "H2O") NOT LaTeX subscripts
- Physics: Use simple text representation

DOCUMENT CONTENT:
${excerpt}${excerpt.length < documentContent.length
        ? "\n\n[... document truncated for processing ...]"
        : ""
      }

TASK: ${taskInstructions[taskType]}

Extract a structured analysis in ${language}. Focus ONLY on extractable facts and information.

Respond with a JSON object (NO markdown, NO code blocks):
{
  "mainTopics": ["topic1", "topic2", ...],
  "keyFacts": ["fact1", "fact2", ...],
  "importantConcepts": ["concept1", "concept2", ...],
  "relevantExamples": ["example1", "example2", ...]
}

CRITICAL RULES:
1. Output ONLY valid JSON - no text before or after
2. Use double quotes for all strings
3. No trailing commas
4. Use "null" not "None", "true" not "True"
5. Keep each array item concise (1-2 sentences max)`;

    // A failed model call propagates: carrying on would produce, and cache,
    // content that has nothing to do with the document.
    signal?.throwIfAborted();
    const { answer } = await ollamaChatService.generateWithMaxOutput(prompt, 2000, { signal });

    try {
      return this.extractAndParseJSON(answer, false) as CompressedContext;
    } catch (error) {
      console.warn("LMR context compression returned no JSON:", (error as Error).message);
      // Unreadable reply: give layer 2 the start of the document itself
      return {
        mainTopics: [],
        keyFacts: [documentContent.substring(0, 6000)],
        importantConcepts: [],
      };
    }
  }

  /**
   * LAYER 2: JSON Generator
   * Takes the compressed context from Layer 1 and generates the exact JSON structure needed
   * Works with a smaller, focused input for better JSON generation reliability
   */
  private async generateJSONFromContext<T>(
    compressedContext: CompressedContext,
    taskType: LMRTaskType,
    language: string,
    schema: {
      description: string;
      jsonTemplate: string;
      isArray: boolean;
    },
    read: (parsed: any) => T,
    additionalParams?: { count?: number },
    signal?: AbortSignal
  ): Promise<T> {
    const contextSummary = `
EXTRACTED CONTENT:
Main Topics: ${asTexts(compressedContext.mainTopics).join(", ")}

Key Facts:
${asTexts(compressedContext.keyFacts).map((f, i) => `${i + 1}. ${f}`).join("\n")}

Important Concepts:
${asTexts(compressedContext.importantConcepts)
        .map((c, i) => `${i + 1}. ${c}`)
        .join("\n")}

${asTexts(compressedContext.relevantExamples).length
        ? `Examples:\n${asTexts(compressedContext.relevantExamples)
          .map((e, i) => `${i + 1}. ${e}`)
          .join("\n")}`
        : ""
      }`;

    const prompt = `You are a precise JSON generator. Generate EXACTLY ${schema.isArray ? "a JSON array" : "a JSON object"
      } based on the provided content.

NOTATION RULES (Enforce Simple Text):
- Math: Use plain text fractions (e.g., "1/3") NOT LaTeX (e.g., "\\frac{1}{3}")
- Chemistry: Use plain text formulas (e.g., "C6H12O6", "H2O") with NO subscripts
- General: Keep notation simple, direct, and readable as plain text.

${contextSummary}

TASK: ${schema.description}

${additionalParams?.count
        ? `Generate exactly ${additionalParams.count} items.`
        : ""
      }

Language: ${language}

EXACT JSON FORMAT REQUIRED:
${schema.jsonTemplate}

CRITICAL RULES:
1. Output ONLY valid JSON - absolutely NO text before or after the JSON
2. Use double quotes for ALL strings
3. NO trailing commas anywhere (not after arrays, objects, or properties)
4. Use "null" NOT "None", "true" NOT "True", "false" NOT "False"
5. Ensure the JSON is complete and properly closed
6. Each string value must be properly escaped
7. DO NOT include any explanation, markdown, or code blocks
8. Array closing format: ["item1", "item2"] NOT ["item1", "item2"],
9. Object closing format: {"key": "value"} NOT {"key": "value",}

OUTPUT THE JSON NOW:`;

    // Only an unreadable reply is worth retrying. Model errors propagate at once.
    const maxAttempts = 3;
    let lastError = "";

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal?.throwIfAborted();
      const { answer } = await ollamaChatService.generateWithMaxOutput(prompt, 3000, { signal });

      try {
        return read(this.extractAndParseJSON(answer, schema.isArray));
      } catch (error) {
        lastError = (error as Error).message;
        console.warn(`LMR ${taskType} attempt ${attempt}/${maxAttempts}: ${lastError}`);
      }
    }

    throw new Error(
      `Layer 2 (JSON Generation) failed after ${maxAttempts} attempts: ${lastError}`
    );
  }

  /**
   * Helper: Get full document content from fileId
   */
  private async getFullDocumentContent(fileId: string): Promise<LMRDocument> {
    const pages = await documentService.getAllPages(fileId);
    if (pages.length === 0) throw new Error("Document not found");
    return {
      fullContent: pages.map((p) => p.content).join("\n\n"),
      pages: pages.length,
    };
  }

  /**
   * Generate comprehensive summary from document
   * Uses TWO-LAYER AI approach for reliable JSON generation
   * DYNAMIC: Generates 6-10 important concepts based on document length/complexity
   */
  async generateSummary(
    fileId: string,
    language: LanguageCode,
    tone: string = "professional",
    signal?: AbortSignal,
    loaded?: LMRDocument
  ): Promise<LMRSummary> {
    try {

      // Retrieve full document content
      const document = loaded ?? (await this.getFullDocumentContent(fileId));
      const languageName = resolveLanguageName(language);

      // ═══════════════════════════════════════════════════════════════
      // CALCULATE DOCUMENT METRICS FOR DYNAMIC CONTENT QUANTITIES
      // ═══════════════════════════════════════════════════════════════
      const metrics = this.calculateDocumentMetrics(
        document.fullContent,
        document.pages
      );
      const conceptCount = IMPORTANT_CONCEPT_COUNT;

      // ═══════════════════════════════════════════════════════════════
      // LAYER 1: Compress document context for summary generation
      // ═══════════════════════════════════════════════════════════════
      const compressedContext = await this.compressContextForTask(
        document.fullContent,
        "summary",
        languageName,
        undefined,
        signal
      );

      // ═══════════════════════════════════════════════════════════════
      // LAYER 2: Generate structured summary JSON from compressed context
      // Enhanced prompt for BEST-OF-BEST last-minute revision content
      // ═══════════════════════════════════════════════════════════════

      // 3 bullet points per concept (not 5) - more concepts, fewer bullets

      // Calculate dynamic key topic count (6-11)
      const keyTopicCount = Math.min(11, Math.max(6, metrics.estimatedTopics));

      const summarySchema = {
        description: `You are an NCERT/CBSE educational expert. Generate LAST-MINUTE REVISION content from the document.

MANDATORY COUNTS:
• keyTopics: Generate EXACTLY ${keyTopicCount} topics with UNIQUE names from the document
• importantConcepts: Generate EXACTLY ${conceptCount} concepts with UNIQUE names
• Each concept must have EXACTLY 3 bullet points

STRUCTURE REQUIREMENTS:
• introduction: Write 2-3 SENTENCES (a proper paragraph, not one line!)
• conclusion: Write 2 sentences summarizing key takeaways

CRITICAL: Replace ALL placeholder text with ACTUAL content from the document!
DO NOT use generic names like "Topic 1" or "Concept 1" - use REAL topic names!

LANGUAGE: ${languageName} | TONE: ${tone} | NO EMOJIS`,

        jsonTemplate: `{
  "introduction": "Brief 2-3 sentence introduction paragraph about the main subject.",
  "summaryPoints": [
    "Key fact or concept 1",
    "Key fact or concept 2",
    "Key fact or concept 3",
    "Key fact or concept 4",
    "Key fact or concept 5",
    "Key fact or concept 6"
  ],
  "conclusion": "Brief 1-2 sentence conclusion summarizing key takeaways.",
  "keyTopics": [
    {"name": "Topic Name 1", "description": "Brief description of topic 1"},
    {"name": "Topic Name 2", "description": "Brief description of topic 2"},
    {"name": "Topic Name 3", "description": "Brief description of topic 3"},
    {"name": "Topic Name 4", "description": "Brief description of topic 4"},
    {"name": "Topic Name 5", "description": "Brief description of topic 5"},
    {"name": "Topic Name 6", "description": "Brief description of topic 6"}
  ],
  "importantConcepts": [
    {"name": "Concept 1", "points": ["Point 1", "Point 2", "Point 3"]},
    {"name": "Concept 2", "points": ["Point 1", "Point 2", "Point 3"]},
    {"name": "Concept 3", "points": ["Point 1", "Point 2", "Point 3"]},
    {"name": "Concept 4", "points": ["Point 1", "Point 2", "Point 3"]},
    {"name": "Concept 5", "points": ["Point 1", "Point 2", "Point 3"]},
    {"name": "Concept 6", "points": ["Point 1", "Point 2", "Point 3"]},
    {"name": "Concept 7", "points": ["Point 1", "Point 2", "Point 3"]},
    {"name": "Concept 8", "points": ["Point 1", "Point 2", "Point 3"]}
  ]
}

YOU MUST generate exactly 8 importantConcepts and ${keyTopicCount} keyTopics. Do NOT stop early!`,
        isArray: false,
      };

      const read = (result: any) => {
        const introduction = asText(result?.introduction);
        const summaryPoints = asTexts(result?.summaryPoints);
        const conclusion = asText(result?.conclusion);
        const keyTopics = asList(result?.keyTopics)
          .map((t) =>
            typeof t === "string"
              ? { name: t, description: "" }
              : { name: asText(t?.name), description: asText(t?.description) }
          )
          .filter((t) => t.name);
        const importantConcepts = asList(result?.importantConcepts)
          .map((c) =>
            typeof c === "string"
              ? { name: c, points: [c] }
              : { name: asText(c?.name), points: asTexts(c?.points) }
          )
          .filter((c) => c.name);
        nonEmpty([introduction, ...summaryPoints, ...keyTopics, ...importantConcepts].filter(Boolean));
        return {
          introduction,
          summaryPoints,
          conclusion,
          summary: legacySummaryText(introduction, summaryPoints, conclusion),
          keyTopics,
          importantConcepts,
          language: languageName,
        };
      };

      return await this.generateJSONFromContext(
        compressedContext, "summary", languageName, summarySchema, read, undefined, signal
      );
    } catch (error) {
      throw new Error(
        `Failed to generate summary: ${error instanceof Error ? error.message : "Unknown error"
        } `
      );
    }
  }

  /**
   * Generate Q&A from document
   * Uses TWO-LAYER AI approach for reliable JSON generation
   * DYNAMIC: Generates 10-15 questions based on document length/complexity
   */
  async generateQuestions(
    fileId: string,
    language: LanguageCode,
    count: number = 10,
    signal?: AbortSignal,
    loaded?: LMRDocument
  ): Promise<LMRQuestion[]> {
    try {

      const document = loaded ?? (await this.getFullDocumentContent(fileId));
      const languageName = resolveLanguageName(language);

      // ═══════════════════════════════════════════════════════════════
      // CALCULATE DOCUMENT METRICS FOR DYNAMIC QUESTION COUNT
      // ═══════════════════════════════════════════════════════════════
      const metrics = this.calculateDocumentMetrics(
        document.fullContent,
        document.pages
      );
      const dynamicCount = metrics.recommendedQuestionCount; // 10-15 based on document
      const actualCount = Math.max(count, dynamicCount); // Use higher of provided or recommended


      // ═══════════════════════════════════════════════════════════════
      // LAYER 1: Compress document context for question generation
      // ═══════════════════════════════════════════════════════════════
      const compressedContext = await this.compressContextForTask(
        document.fullContent,
        "questions",
        languageName,
        { count: actualCount },
        signal
      );

      // ═══════════════════════════════════════════════════════════════
      // LAYER 2: Generate questions JSON from compressed context
      // Enhanced prompt for BEST-OF-BEST exam preparation questions
      // ═══════════════════════════════════════════════════════════════

      // Calculate difficulty distribution
      const easyCount = Math.round(actualCount * 0.3);
      const mediumCount = Math.round(actualCount * 0.5);
      const hardCount = actualCount - easyCount - mediumCount;

      const questionsSchema = {
        description: `You are an expert exam question creator with deep understanding of educational assessment.

        CONTEXT: These questions will help a student prepare for their upcoming exam.The questions should:
      - Cover ALL major topics from the document comprehensively
        - Progress from basic recall to deeper understanding
          - Include questions that are LIKELY to appear in actual exams
            - Have detailed answers that help students learn, not just memorize

      LANGUAGE: ${languageName}

DYNAMIC REQUIREMENTS based on document analysis:
      - Generate EXACTLY ${actualCount} questions(based on document: ${metrics.contentDensity} content density, ~${metrics.wordCount} words)
        - Difficulty distribution:
  • ${easyCount} EASY questions(basic recall, definitions, simple facts)
  • ${mediumCount} MEDIUM questions(understanding, application, relationships)
  • ${hardCount} HARD questions(analysis, synthesis, complex problem - solving)

QUESTION QUALITY STANDARDS:
✅ Each question should test a DIFFERENT concept / topic
✅ Questions should be clear and unambiguous
✅ Answers should be comprehensive but concise
✅ Include specific facts, formulas, examples in answers
✅ Avoid vague or overly broad questions
✅ Make questions that match typical exam patterns

ANSWER QUALITY STANDARDS:
✅ Start with a direct answer to the question
✅ Provide explanation / reasoning
✅ Include relevant examples or formulas
✅ Keep answers exam - appropriate length(not too long)`,

        jsonTemplate: `[
        {
          "question": "Clear, specific question testing basic knowledge (Easy)",
          "answer": "Direct answer followed by brief explanation. Include relevant facts.",
          "subject": "Topic/Subject area",
          "difficulty": "Easy",
          "pageReference": null
        },
        {
          "question": "Question requiring understanding of relationships or processes (Medium)",
          "answer": "Comprehensive answer with explanation and example if applicable.",
          "subject": "Topic/Subject area",
          "difficulty": "Medium",
          "pageReference": null
        },
        {
          "question": "Complex question requiring analysis or application (Hard)",
          "answer": "Detailed answer with step-by-step explanation, formulas if needed.",
          "subject": "Topic/Subject area",
          "difficulty": "Hard",
          "pageReference": null
        }
      ]

      CRITICAL: Generate EXACTLY ${actualCount} questions covering diverse topics from the document.`,
        isArray: true,
      };

      const read = (items: any): LMRQuestion[] =>
        nonEmpty(
          asList(items)
            .map((q) => ({
              question: asText(q?.question),
              answer: asText(q?.answer),
              subject: asText(q?.subject) || "General",
              difficulty: asDifficulty(q?.difficulty),
              pageReference: Number(q?.pageReference) || undefined,
            }))
            .filter((q) => q.question && q.answer)
        ).map((q, index) => ({ id: index + 1, ...q }));

      return await this.generateJSONFromContext(
        compressedContext, "questions", languageName, questionsSchema, read, { count: actualCount }, signal
      );
    } catch (error) {
      throw new Error(
        `Failed to generate questions: ${error instanceof Error ? error.message : "Unknown error"
        } `
      );
    }
  }

  /**
   * Generate quiz with MCQs
   * Uses TWO-LAYER AI approach for reliable JSON generation
   */
  async generateQuiz(
    fileId: string,
    language: LanguageCode,
    count: number = 10,
    signal?: AbortSignal,
    loaded?: LMRDocument
  ): Promise<LMRQuiz[]> {
    try {

      const document = loaded ?? (await this.getFullDocumentContent(fileId));
      const languageName = resolveLanguageName(language);

      // ═══════════════════════════════════════════════════════════════
      // LAYER 1: Compress document context for quiz generation
      // ═══════════════════════════════════════════════════════════════
      const compressedContext = await this.compressContextForTask(
        document.fullContent,
        "quiz",
        languageName,
        { count },
        signal
      );

      // ═══════════════════════════════════════════════════════════════
      // LAYER 2: Generate quiz JSON from compressed context
      // ═══════════════════════════════════════════════════════════════
      const quizSchema = {
        description: `Generate ${count} multiple-choice questions (MCQs). Each question must have exactly 4 options with one correct answer. Mix difficulty levels and include explanations.

CRITICAL JSON RULES:
1. NO trailing commas after arrays or objects
2. Each object MUST end with } NOT },
3. "options" array ends with ] NOT ],
4. Proper comma placement between object properties
5. correctAnswer must be a NUMBER (0-3), not a string`,
        jsonTemplate: `[
        {
          "question": "Clear question text",
          "options": ["Option A", "Option B", "Option C", "Option D"],
          "correctAnswer": 0,
          "explanation": "Why this answer is correct",
          "difficulty": "Easy",
          "subject": "Subject name"
        },
        {
          "question": "Another MCQ question",
          "options": ["Choice 1", "Choice 2", "Choice 3", "Choice 4"],
          "correctAnswer": 2,
          "explanation": "Explanation for correct answer",
          "difficulty": "Medium",
          "subject": "Subject name"
        }
      ]

IMPORTANT: Generate EXACTLY ${count} MCQ questions. NO trailing commas!`,
        isArray: true,
      };

      const read = (items: any): LMRQuiz[] =>
        nonEmpty(
          asList(items).flatMap((q) => {
            const question = asText(q?.question);
            // Not filtered: dropping one would move the right answer.
            const options = asList(q?.options).map(asText);
            const correctAnswer = answerIndex(q?.correctAnswer, options);
            // Without a known answer the page would mark a guess as correct.
            if (!question || options.length < 2 || !options.every(Boolean) || correctAnswer === undefined) {
              return [];
            }
            return [{
              question,
              options,
              correctAnswer,
              explanation: asText(q.explanation),
              difficulty: asDifficulty(q.difficulty),
              subject: asText(q.subject) || "General",
            }];
          })
        ).map((q, index) => ({ id: index + 1, ...q }));

      return await this.generateJSONFromContext(
        compressedContext, "quiz", languageName, quizSchema, read, { count }, signal
      );
    } catch (error) {
      throw new Error(
        `Failed to generate quiz: ${error instanceof Error ? error.message : "Unknown error"
        } `
      );
    }
  }

  /**
   * Generate recall notes for last-minute revision
   * Uses TWO-LAYER AI approach for reliable JSON generation
   * DYNAMIC: Generates 6-15 topics based on document content
   */
  async generateRecallNotes(
    fileId: string,
    language: LanguageCode,
    signal?: AbortSignal,
    loaded?: LMRDocument
  ): Promise<LMRRecallNote[]> {
    try {

      const document = loaded ?? (await this.getFullDocumentContent(fileId));
      const languageName = resolveLanguageName(language);

      // ═══════════════════════════════════════════════════════════════
      // CALCULATE DOCUMENT METRICS FOR DYNAMIC TOPIC COUNT
      // ═══════════════════════════════════════════════════════════════
      const metrics = this.calculateDocumentMetrics(
        document.fullContent,
        document.pages
      );
      const topicCount = metrics.recommendedRecallTopicCount; // 6-15 based on document


      // ═══════════════════════════════════════════════════════════════
      // LAYER 1: Compress document context for recall notes generation
      // ═══════════════════════════════════════════════════════════════
      const compressedContext = await this.compressContextForTask(
        document.fullContent,
        "recallNotes",
        languageName,
        undefined,
        signal
      );

      // ═══════════════════════════════════════════════════════════════
      // LAYER 2: Generate comprehensive recall notes JSON from compressed context
      // ═══════════════════════════════════════════════════════════════
      const recallNotesSchema = {
        description: `You are an NCERT / CBSE educational expert.Generate LAST - MINUTE REVISION notes.

        MANDATORY: Generate EXACTLY ${topicCount} topics from the document.
Each topic MUST have:
      - topic: A REAL topic name(like "Mendel's Laws", not "Topic 1")
        - keyPoints: Array of 5 STRINGS(actual facts, not objects)
          - quickFacts: Array of 5 STRINGS(actual facts, not objects)
            - mnemonics: Array of 1 STRING

      CRITICAL: keyPoints and quickFacts must be PLAIN STRINGS, not objects!
      WRONG: { "point": "text" }
      RIGHT: "text"

NO EMOJIS | Generate ${topicCount} topics`,
        jsonTemplate: `[
  {
    "topic": "Main Topic Name 1",
    "keyPoints": [
      "Important point about this topic",
      "Second key point to remember",
      "Third essential fact",
      "Fourth critical detail",
      "Fifth key concept"
    ],
    "quickFacts": [
      "Quick fact 1",
      "Quick fact 2",
      "Quick fact 3",
      "Quick fact 4",
      "Quick fact 5"
    ],
    "mnemonics": ["Memory aid or mnemonic for this topic"]
  }
]

IMPORTANT: Generate ${topicCount} topics total. The example shows only 2 - you must generate more!
Each keyPoint and quickFact must be a plain STRING, not an object.`,
        isArray: true,
      };

      const read = (items: any): LMRRecallNote[] =>
        nonEmpty(
          asList(items)
            .map((n) => ({
              topic: asText(n?.topic) || "Topic",
              keyPoints: asTexts(n?.keyPoints),
              quickFacts: asTexts(n?.quickFacts),
              mnemonics: asTexts(n?.mnemonics),
            }))
            .filter((n) => n.keyPoints.length > 0 || n.quickFacts.length > 0)
        );

      return await this.generateJSONFromContext(
        compressedContext, "recallNotes", languageName, recallNotesSchema, read, undefined, signal
      );
    } catch (error) {
      throw new Error(
        `Failed to generate recall notes: ${error instanceof Error ? error.message : "Unknown error"
        } `
      );
    }
  }

  /**
   * Get all content for a document, generating only what is not passed in.
   * Two pipelines run at a time: a local model serves very few requests at
   * once, and queued ones use up their timeout while they wait.
   */
  async getAllContent(
    fileId: string,
    language: LanguageCode,
    cached: Partial<LMRContent> = {},
    signal?: AbortSignal,
    onGenerated?: <K extends keyof LMRContent>(part: K, value: LMRContent[K]) => void
  ): Promise<LMRContent> {
    const content: Partial<LMRContent> = { ...cached };
    const failed = new AbortController();
    const combined = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
    let loading: Promise<LMRDocument> | undefined;
    const load = () => (loading ??= this.getFullDocumentContent(fileId));

    const fill = async <K extends keyof LMRContent>(
      part: K,
      generate: (document: LMRDocument) => Promise<LMRContent[K]>
    ) => {
      if (content[part]) return;
      combined.throwIfAborted();
      const value = await generate(await load());
      content[part] = value;
      onGenerated?.(part, value);
    };

    // The first failure stops the other lane before its next model call
    const lane = async (...steps: Array<() => Promise<void>>) => {
      try {
        for (const step of steps) await step();
      } catch (error) {
        if (!failed.signal.aborted) failed.abort(error);
        throw failed.signal.reason;
      }
    };

    try {
      await Promise.all([
        lane(
          () => fill("summary", (d) => this.generateSummary(fileId, language, "professional", combined, d)),
          () => fill("quiz", (d) => this.generateQuiz(fileId, language, 10, combined, d))
        ),
        lane(
          () => fill("questions", (d) => this.generateQuestions(fileId, language, 10, combined, d)),
          () => fill("recallNotes", (d) => this.generateRecallNotes(fileId, language, combined, d))
        ),
      ]);
    } catch (error) {
      throw new Error(
        `Failed to generate content: ${error instanceof Error ? error.message : "Unknown error"
        } `
      );
    }

    return content as LMRContent;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NLLB TRANSLATION METHODS
  // Translate generated LMR content to any supported Indian language
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * One translator per request. The NLLB process handles one string at a time,
   * so strings are sent one by one (an abandoned request then stops) and a
   * repeated string is translated once.
   */
  private createTranslator(
    targetLang: SupportedLanguageCode,
    signal?: AbortSignal
  ): Translate {
    const nllbTargetCode = languageService.toNLLBCode(targetLang);
    const done = new Map<string, Promise<string>>();
    let queue: Promise<unknown> = Promise.resolve();
    let failure: Error | undefined;

    return (text) => {
      if (!text || text.trim().length === 0) return Promise.resolve(text);
      let result = done.get(text);
      if (!result) {
        result = queue.then(async () => {
          signal?.throwIfAborted();
          // English shown as the translation would mislead, so the first failure ends it.
          if (failure) throw failure;
          try {
            return await translationService.translate(text, {
              signal,
              srcLang: "eng_Latn",
              tgtLang: nllbTargetCode,
            });
          } catch (error) {
            failure = error as Error;
            throw error;
          }
        });
        queue = result.catch(() => {});
        done.set(text, result);
      }
      return result;
    };
  }

  private async translateSummary(
    summary: LMRSummary,
    targetLang: SupportedLanguageCode,
    translate: Translate
  ): Promise<LMRSummary> {
    const [introduction, conclusion, summaryPoints, keyTopics, importantConcepts] =
      await Promise.all([
        translate(summary.introduction),
        translate(summary.conclusion),
        Promise.all((summary.summaryPoints || []).map(translate)),
        Promise.all(
          (summary.keyTopics || []).map(async (t) => ({
            name: await translate(t.name),
            description: await translate(t.description),
          }))
        ),
        Promise.all(
          (summary.importantConcepts || []).map(async (c) => ({
            name: await translate(c.name),
            points: await Promise.all((c.points || []).map(translate)),
          }))
        ),
      ]);

    return {
      ...summary,
      introduction,
      conclusion,
      // Built from the parts above, so the same text is not translated twice
      summary: summary.summary
        ? legacySummaryText(introduction, summaryPoints, conclusion)
        : undefined,
      summaryPoints,
      keyTopics,
      importantConcepts,
      language: languageService.getLanguageName(targetLang),
    };
  }

  private translateQuestions(
    questions: LMRQuestion[],
    translate: Translate
  ): Promise<LMRQuestion[]> {
    return Promise.all(
      questions.map(async (q) => ({
        ...q,
        question: await translate(q.question),
        answer: await translate(q.answer),
        subject: await translate(q.subject),
      }))
    );
  }

  private translateQuiz(quiz: LMRQuiz[], translate: Translate): Promise<LMRQuiz[]> {
    return Promise.all(
      quiz.map(async (q) => ({
        ...q,
        question: await translate(q.question),
        options: await Promise.all((q.options || []).map(translate)),
        explanation: await translate(q.explanation),
        subject: await translate(q.subject),
      }))
    );
  }

  private translateRecallNotes(
    notes: LMRRecallNote[],
    translate: Translate
  ): Promise<LMRRecallNote[]> {
    return Promise.all(
      notes.map(async (n) => ({
        topic: await translate(n.topic),
        keyPoints: await Promise.all((n.keyPoints || []).map(translate)),
        quickFacts: await Promise.all((n.quickFacts || []).map(translate)),
        mnemonics: n.mnemonics
          ? await Promise.all(n.mnemonics.map(translate))
          : undefined,
      }))
    );
  }

  /**
   * Main translation method - translates all LMR content to target language
   */
  async translateContent(
    content: Partial<LMRContent>,
    targetLang: SupportedLanguageCode,
    signal?: AbortSignal
  ): Promise<Partial<LMRContent>> {
    if (!env.NLLB_ENABLED) {
      throw new Error(
        "NLLB translation is not enabled. Set NLLB_ENABLED=true in environment."
      );
    }

    if (targetLang === "en") {
      return content; // No translation needed
    }

    const translate = this.createTranslator(targetLang, signal);
    const [summary, questions, quiz, recallNotes] = await Promise.all([
      content.summary
        ? this.translateSummary(content.summary, targetLang, translate)
        : undefined,
      content.questions
        ? this.translateQuestions(content.questions, translate)
        : undefined,
      content.quiz ? this.translateQuiz(content.quiz, translate) : undefined,
      content.recallNotes
        ? this.translateRecallNotes(content.recallNotes, translate)
        : undefined,
    ]);

    return { summary, questions, quiz, recallNotes };
  }
}

export const lmrService = new LMRService();
