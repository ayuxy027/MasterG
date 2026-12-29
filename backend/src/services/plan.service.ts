import { fitTokens } from "../utils/tokenCounter";
import { RAG_CONSTANTS } from "../config/ragConstants";
import { db, fromJson, now } from "../db";
import { HttpStatusError } from "../http";
import { ollamaChatService } from "./ollamaChat.service";
import { translationService } from "./translation.service";
import { languageService } from "./language.service";

/** Characters read from the documents, before they are cut to what the model can hold. */
const MAX_PLAN_CONTEXT = 25001;

export interface Plan {
  id: number;
  generatedPlan: string;
  translations: Record<string, string>;
  createdAt: Date;
}

interface PlanRow {
  id: number;
  generated_plan: string;
  translations_json: string;
  created_at: number;
}

/** The session's document text, read page by page only as far as it is used. */
function sessionContext(userId: string, sessionId: string): string {
  const pages = db
    .query<{ fileId: string; content: string }, any>(
      `SELECT d.file_id AS fileId, substr(p.content, 1, ${MAX_PLAN_CONTEXT}) AS content
       FROM documents d JOIN document_pages p ON p.file_id = d.file_id
       WHERE d.user_id = $userId AND d.session_id = $sessionId
       ORDER BY d.file_id, p.page_number`
    )
    .iterate({ userId, sessionId });

  let context = "";
  let currentFile: string | undefined;
  for (const { fileId, content } of pages) {
    context += fileId === currentFile ? "\n\n" : `\n\n--- Document: ${fileId} ---\n`;
    context += content;
    currentFile = fileId;
    if (context.length >= MAX_PLAN_CONTEXT) break;
  }
  return fitTokens(context, RAG_CONSTANTS.MAX_DOC_TOK);
}

export class PlanService {
  /**
   * Generate a comprehensive study plan / detailed prompt from all documents
   */
  async generatePlan(userId: string, sessionId: string, signal?: AbortSignal): Promise<string> {
    try {
      const context = sessionContext(userId, sessionId);
      if (!context) {
        throw new Error("No documents found. Please upload documents first.");
      }

      const plannerPrompt = `You are an expert Study Planner and Prompt Engineer.
      
      Your task is to analyze the provided learning material and create a "Master Prompt" that will help a student learn this content perfectly.
      
      # ANALYSIS GOAL
      Read the content and identify:
      1. Key concepts and definitions
      2. Core themes and structure
      3. Critical details often missed
      
      # OUTPUT
      Generate a single, comprehensive "Detailed System Prompt" that I can feed into an AI Chatbot. 
      This prompt should allow the chatbot to answer ANY question about this material with 100% precision.
      
      The prompt should look like:
      "You are an expert on [Topic]. Use the following context: [Summary of Key Points]. When asked about X, explain Y..."
      
      Just give me the DETAILED PROMPT, nothing else.
      
      # DOCUMENT CONTENT:
      ${context}
      `;

      const { answer } = await ollamaChatService.generateWithMaxOutput(plannerPrompt, 8000, {
        signal,
      });
      if (!answer) throw new Error("The model returned an empty plan");
      if (!sessionContext(userId, sessionId)) {
        throw new Error("The documents were deleted while the plan was being written");
      }

      db.query(
        `INSERT INTO plans (user_id, session_id, generated_plan, created_at)
         VALUES ($userId, $sessionId, $plan, $at)`
      ).run({ userId, sessionId, plan: answer, at: now() });

      return answer;
    } catch (error: any) {
      console.error("Plan generation failed:", error.message);
      throw new Error(`Failed to generate plan: ${error.message}`);
    }
  }

  async getLatestPlan(userId: string, sessionId: string): Promise<Plan | null> {
    const row = db
      .query<PlanRow, any>(
        `SELECT id, generated_plan, translations_json, created_at FROM plans
         WHERE user_id = $userId AND session_id = $sessionId ORDER BY id DESC LIMIT 1`
      )
      .get({ userId, sessionId });
    return row
      ? {
          id: row.id,
          generatedPlan: row.generated_plan,
          translations: fromJson(row.translations_json, {}),
          createdAt: new Date(row.created_at),
        }
      : null;
  }

  async translatePlan(
    userId: string,
    sessionId: string,
    targetLang: string,
    signal?: AbortSignal
  ): Promise<string> {
    // Accepts an app code ("hi") or an NLLB code ("hin_Deva").
    const isNllbCode = /^[a-z]{3}_[A-Z][a-z]{3}$/.test(targetLang);
    const target = isNllbCode ? targetLang : languageService.toNLLBCode(targetLang as any);

    const plan = await this.getLatestPlan(userId, sessionId);
    if (!plan) {
      throw new Error("No plan found for this session.");
    }
    if (target === "eng_Latn") return plan.generatedPlan;

    const stored = plan.translations[targetLang] || plan.translations[target];
    if (stored) return stored;

    const translated = await translationService.translate(plan.generatedPlan, {
      srcLang: "eng_Latn",
      tgtLang: target,
      signal,
    });

    // One statement, so translations into two languages cannot overwrite each other.
    db.query(
      "UPDATE plans SET translations_json = json_set(translations_json, $path, $text) WHERE id = $id"
    ).run({ path: `$."${targetLang}"`, text: translated, id: plan.id });

    return translated;
  }

  /**
   * Optimize a study prompt for a specific topic
   */
  async optimizeStudyPrompt(
    topic: string,
    context: string,
    documentId: string,
    grade?: string,
    signal?: AbortSignal
  ): Promise<string> {
    try {
      // Get detailed grade-specific learning approach
      const gradeLevel = grade || "12";
      const gradeConfig = this.getGradeSpecificConfig(gradeLevel);

      const prompt = `You are an expert Study Coach specializing in ${
        gradeConfig.level
      } education.

OBJECTIVE:
Create a CONCISE study prompt for a Class ${gradeLevel} student.

TOPIC: ${topic}
GRADE LEVEL: Class ${gradeLevel} (${gradeConfig.level})
CONTEXT: ${context.substring(0, 1500)}

STUDENT PROFILE (Class ${gradeLevel}):
- Vocabulary: ${gradeConfig.vocabulary}
- Preferred Examples: ${gradeConfig.exampleType}

PROMPT REQUIREMENTS:
1. Start with: "Explain ${topic} to a Class ${gradeLevel} student"
2. Include 1-2 key aspects to focus on from the context
3. Request ${gradeConfig.exampleType} examples
4. MAXIMUM 3 LINES - Be concise and direct

OUTPUT FORMAT:
Write ONLY the optimized study prompt. No preamble, no "Here is...".
Make it sound like a Class ${gradeLevel} student asking their teacher.

EXAMPLE:
"Explain [topic] to me as a Class ${gradeLevel} student. I want to understand [key aspect] with ${
        gradeConfig.exampleType
      } examples. How does this apply in real life?"`;

      // Room for both DeepSeek's thinking and the answer
      const result = await ollamaChatService.generateWithMaxOutput(prompt, 400, { signal });
      const optimizedPrompt = result.answer;

      // Clean up the response to ensure no leftover thinking tags or markdown blocks
      let cleaned = optimizedPrompt;

      // If the response is just thinking text (DeepSeek R1 behavior), use detailed fallback
      if (
        (cleaned.length > 500 && cleaned.includes("user wants")) ||
        cleaned.includes("I need to")
      ) {
        return `Explain ${topic} to me as a Class ${
          grade || "12"
        } student. Focus on the fundamental concepts using ${
          gradeConfig.vocabulary
        } language and ${
          gradeConfig.exampleType
        } examples. Help me understand how this applies in real-world situations at my grade level. Break it down step-by-step in a way that's easy to grasp.`;
      }

      // Remove markdown code blocks if the model ignored instructions
      cleaned = cleaned.replace(/```[\s\S]*?```/g, (m) =>
        m.replace(/```[a-z]*\n?|```/g, "")
      );

      // Remove common AI preambles
      cleaned = cleaned
        .split("\n")
        .filter(
          (line) =>
            !line.toLowerCase().startsWith("here is") &&
            !line.toLowerCase().startsWith("sure,") &&
            !line.toLowerCase().startsWith("alright,") &&
            !line.toLowerCase().includes("let me") &&
            line.trim().length > 0
        )
        .join("\n");

      const finalPrompt =
        cleaned.trim() ||
        `Explain the concept of ${topic} for a Class ${gradeLevel} student. Use ${
          gradeConfig.vocabulary
        } language with ${gradeConfig.exampleType} examples.`;

      return finalPrompt;
    } catch (error: any) {
      console.error("Prompt optimization failed:", error.message);
      const gradeConfig = this.getGradeSpecificConfig(grade || "12");
      return `Explain ${topic} to me as a Class ${
        grade || "12"
      } student using ${
        gradeConfig.vocabulary
      } language. Focus on the key concepts with ${
        gradeConfig.exampleType
      } examples. Make it easy to understand and relate to real-life scenarios.`;
    }
  }

  /**
   * Get grade-specific configuration for prompt optimization
   */
  private getGradeSpecificConfig(grade: string): {
    level: string;
    cognitiveLevel: string;
    learningStyle: string;
    vocabulary: string;
    exampleType: string;
  } {
    const gradeNum = parseInt(grade);

    // Primary Level (Classes 1-5)
    if (gradeNum >= 1 && gradeNum <= 5) {
      return {
        level: "Primary School",
        cognitiveLevel: "Concrete Operational",
        learningStyle: "Visual and hands-on learning",
        vocabulary: "simple, everyday",
        exampleType: "picture-like, visual",
      };
    }

    // Middle School (Classes 6-8)
    if (gradeNum >= 6 && gradeNum <= 8) {
      return {
        level: "Middle School",
        cognitiveLevel: "Early Formal Operational",
        learningStyle: "Practical examples with some abstract thinking",
        vocabulary: "intermediate, clear",
        exampleType: "everyday life and scientific",
      };
    }

    // Secondary/High School (Classes 9-10)
    if (gradeNum >= 9 && gradeNum <= 10) {
      return {
        level: "Secondary School",
        cognitiveLevel: "Formal Operational",
        learningStyle: "Abstract concepts with practical applications",
        vocabulary: "advanced, technical",
        exampleType: "scientific and analytical",
      };
    }

    // Senior Secondary (Classes 11-12)
    if (gradeNum >= 11 && gradeNum <= 12) {
      return {
        level: "Senior Secondary",
        cognitiveLevel: "Advanced Formal Operational",
        learningStyle: "Deep analytical and critical thinking",
        vocabulary: "technical, academic",
        exampleType: "complex analytical and research-based",
      };
    }

    // Default to Class 10 level
    return {
      level: "Secondary School",
      cognitiveLevel: "Formal Operational",
      learningStyle: "Abstract concepts with practical applications",
      vocabulary: "advanced, clear",
      exampleType: "scientific and analytical",
    };
  }
}

export const planService = new PlanService();
