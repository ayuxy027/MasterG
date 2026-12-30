import { Request, Response, Router, publicMessage } from "../http";
import { http } from "../http/client";
import env from "../config/env";
import { ollamaService } from "../services/ollama.service";
import { boardController } from "../controllers/board.controller";
import { asyncHandler } from "../middleware/error.middleware";

const router = new Router();

// Ollama config
const OLLAMA_URL = env.OLLAMA_URL || "http://localhost:11434";
const OLLAMA_MODEL = env.OLLAMA_CHAT_MODEL;

const MAX_CARDS = 12;
/** Text actions resend the whole answer so far, so they do it at most this often. */
const PARTIAL_INTERVAL_MS = 100;

interface ParsedCard {
  title?: string;
  content?: string;
}

interface GenerateRequest {
  prompt: string;
  cardCount?: number;
}

/**
 * GET /api/board/ollama/status
 * Check Ollama connection status
 */
router.get("/ollama/status", async (req: Request, res: Response) => {
  try {
    const response = await http.get(`${OLLAMA_URL}/api/tags`, { timeout: 3000 });
    const models = response.data?.models || [];
    const hasModel = models.some((m: any) => m.name?.includes("deepseek"));
    
    res.json({
      connected: true,
      model: hasModel ? OLLAMA_MODEL : "No model loaded",
    });
  } catch (error: any) {
    res.json({ connected: false });
  }
});

interface CardActionRequest {
  action: "summarize" | "actionPoints" | "mindMap" | "flashcards";
  cardContents: string[];
}

function startEventStream(res: Response): void {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
}

/** Send one event. False once the client has gone. */
const sendEvent = (res: Response, event: object): boolean =>
  res.write(`data: ${JSON.stringify(event)}\n\n`);

/**
 * Stream the model's answer, passing each chunk to onChunk. Stops, and lets go
 * of the model, as soon as the client disconnects or onChunk returns false.
 */
async function streamModel(
  req: Request,
  prompt: string,
  temperature: number,
  onChunk: (chunk: { type: "thinking" | "response"; content: string }) => boolean
): Promise<void> {
  const options = { model: OLLAMA_MODEL, temperature, signal: req.signal };
  for await (const chunk of ollamaService.generateStream(prompt, options)) {
    if (req.signal.aborted || !onChunk(chunk)) return;
  }
}

function unescapeJson(text: string): string {
  try {
    return JSON.parse(`"${text}"`);
  } catch {
    // Raw line breaks and the like are not valid JSON.
    return text.replace(/\\"/g, '"').replace(/\\n/g, "\n");
  }
}

/**
 * Collect card objects from a growing answer. Each call scans only what follows
 * the last complete card, and only when the new chunk could have closed one.
 */
function partialCardParser() {
  const pattern =
    /\{\s*"title"\s*:\s*"((?:[^"\\]|\\.)+)"\s*,\s*"content"\s*:\s*"((?:[^"\\]|\\.)+)"\s*\}/g;
  const cards: Array<{ title: string; content: string }> = [];
  let text = "";
  let scanned = 0;

  return {
    cards,
    /** Returns true when the chunk completed at least one new card. */
    push(chunk: string): boolean {
      text += chunk;
      if (!chunk.includes("}")) return false;
      const before = cards.length;
      pattern.lastIndex = scanned;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        cards.push({ title: unescapeJson(match[1]), content: unescapeJson(match[2]) });
        scanned = pattern.lastIndex;
      }
      return cards.length > before;
    },
  };
}

/** Find the card array in a finished answer, tolerating common model mistakes. */
function extractCards(text: string): ParsedCard[] | null {
  const attempts: Array<() => unknown> = [
    // A JSON array as it stands
    () => JSON.parse(text.match(/\[[\s\S]*\]/)![0]),
    // Inside a markdown code block
    () => JSON.parse(text.match(/```(?:json)?\s*(\[[\s\S]*?\])\s*```/)![1]),
    // After a prefix such as "cards:"
    () => JSON.parse(text.match(/(?:cards?|result|output|json):?\s*(\[[\s\S]*?\])/i)![1]),
    // Individual card objects
    () => {
      const parser = partialCardParser();
      parser.push(text);
      return parser.cards;
    },
    // Trailing commas and unquoted keys
    () => {
      const fixed = text
        .replace(/,\s*}/g, "}")
        .replace(/,\s*]/g, "]")
        .replace(/(\w+):/g, '"$1":');
      return JSON.parse(fixed.match(/\[[\s\S]*\]/)![0]);
    },
  ];

  for (const attempt of attempts) {
    try {
      const found = attempt();
      if (!Array.isArray(found)) continue;
      const cards = found.filter((card) => card !== null && typeof card === "object");
      if (cards.length > 0) return cards;
    } catch {
      // Try the next one.
    }
  }
  return null;
}

const stripThinking = (text: string): string =>
  text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

/**
 * POST /api/board/generate
 * Generate educational cards from a query/prompt (with streaming thinking text)
 */
router.post("/generate", async (req: Request, res: Response) => {
  try {
    const { prompt, cardCount: requested = 3, stream = true }: GenerateRequest & { stream?: boolean } = req.body;

    if (typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({
        success: false,
        message: "Prompt is required",
      });
    }

    // The fallback below allocates this many cards, so it must be bounded.
    const cardCount = Math.min(Math.max(Math.trunc(Number(requested)) || 3, 1), MAX_CARDS);

    const systemPrompt = `Generate ${cardCount} cards about: ${prompt}

Rules:
- Title: exactly 3 words
- Content: max 3 sentences
- JSON only

[
  {"title": "Three Word Title", "content": "Sentence one. Sentence two. Sentence three."}
]`;

    if (stream) startEventStream(res);

    let thinkingText = "";
    let responseText = "";
    const partial = partialCardParser();
    const stamp = Date.now();

    try {
      await streamModel(req, systemPrompt, 0.7, (chunk) => {
        if (chunk.type === "thinking") {
          thinkingText += chunk.content;
          return !stream || sendEvent(res, { type: "thinking", content: chunk.content });
        }
        responseText += chunk.content;
        if (!stream || !partial.push(chunk.content)) return true;
        const cards = partial.cards.map((c, idx) => ({ id: `card-partial-${stamp}-${idx}`, ...c }));
        return sendEvent(res, { type: "card", cards, partial: true });
      });
      if (req.signal.aborted || (stream && res.closed)) return res.end();

      const parsed =
        extractCards(stripThinking(responseText)) ??
        Array.from({ length: cardCount }, (_, idx) => ({
          title: `Key Point ${idx + 1}`,
          content: `Information about: ${prompt.slice(0, 50)}...`,
        }));

      const cards = parsed.slice(0, cardCount).map((c, idx) => ({
        id: `card-${stamp}-${idx}`,
        title: c.title || `Card ${idx + 1}`,
        content: c.content || "",
      }));

      if (stream) {
        sendEvent(res, { type: "complete", cards, thinkingText });
        res.end();
      } else {
        res.json({ success: true, cards, thinkingText });
      }
    } catch (streamError: any) {
      if (req.signal.aborted) return res.end();
      console.error("Board generate stream error:", streamError.message);
      if (!stream) throw streamError;
      sendEvent(res, { type: "error", error: streamError.message });
      res.end();
    }
  } catch (error: any) {
    console.error("Board generate error:", error.message);
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: publicMessage(error, "Failed to generate cards"),
      });
    }
  }
});

const actionPrompts = (combinedContent: string): Record<string, string> => ({
      summarize: `You are an expert educational content summarizer. Analyze the following educational content and create a comprehensive, well-structured summary.

CONTENT TO SUMMARIZE:
${combinedContent}

REQUIREMENTS:
1. Create a concise yet comprehensive summary (3-5 sentences)
2. Capture the main ideas, key concepts, and essential takeaways
3. Maintain logical flow and coherence
4. Use clear, educational language suitable for students
5. Highlight the most important information
6. Ensure the summary stands alone as a complete understanding

OUTPUT FORMAT:
Write only the summary text. No prefixes, no labels, just the summary itself.

Summary:`,
      
      actionPoints: `You are an expert at extracting actionable insights from educational content. Analyze the following content and extract clear, specific, actionable points.

CONTENT TO ANALYZE:
${combinedContent}

REQUIREMENTS:
1. Extract 5-7 key actionable points
2. Each point should be:
   - Specific and concrete (not vague)
   - Actionable (something a student can actually do)
   - Directly related to the content
   - Clear and concise (one sentence per point)
3. Format as bullet points using "•" symbol
4. Prioritize points by importance
5. Make each point independent and valuable

OUTPUT FORMAT:
• First actionable point
• Second actionable point
• Third actionable point
(Continue with 5-7 total points)

Action Points:`,
      
      mindMap: `You are an expert at creating educational mind maps. Analyze the following content and create a conceptual mind map with interconnected ideas.

CONTENT TO ANALYZE:
${combinedContent}

REQUIREMENTS:
1. Identify exactly 6 core concepts or themes from the content
2. Each concept should be:
   - A distinct, important idea
   - Related to other concepts in the map
   - Clearly explained (40-60 words)
3. Create a logical hierarchy or relationship structure
4. Ensure concepts cover different aspects of the content
5. Make titles concise (2-4 words) and descriptive

OUTPUT FORMAT (JSON array only - EXACTLY 6 cards):
[
  {"title": "Core Concept 1", "content": "Detailed explanation of this concept and its importance..."},
  {"title": "Core Concept 2", "content": "Detailed explanation of this concept and its relationships..."},
  {"title": "Core Concept 3", "content": "Detailed explanation of this concept and its connections..."},
  {"title": "Core Concept 4", "content": "Detailed explanation of this concept and its role..."},
  {"title": "Core Concept 5", "content": "Detailed explanation of this concept and its significance..."},
  {"title": "Core Concept 6", "content": "Detailed explanation of this concept and its applications..."}
]

Generate exactly 6 cards as JSON array:`,
      
      flashcards: `You are an expert at creating effective educational flashcards. Analyze the following content and create high-quality Q&A flashcards for studying.

CONTENT TO ANALYZE:
${combinedContent}

REQUIREMENTS:
1. Create exactly 6 flashcards covering key information
2. Each flashcard should have:
   - A clear, specific question (as the title)
   - A comprehensive answer (50-80 words)
   - Focus on important facts, concepts, or applications
   - Be suitable for active recall practice
3. Questions should test understanding, not just recall
4. Answers should be complete and educational
5. Cover different aspects: definitions, processes, examples, applications

OUTPUT FORMAT (JSON array only - EXACTLY 6 cards):
[
  {"title": "What is [key concept]?", "content": "Comprehensive answer explaining the concept, its importance, and relevant details..."},
  {"title": "How does [process] work?", "content": "Step-by-step explanation of the process with key details..."},
  {"title": "Why is [concept] important?", "content": "Explanation of importance, applications, and real-world relevance..."},
  {"title": "What are the key details?", "content": "Important details and examples from the content..."},
  {"title": "How can this be applied?", "content": "Practical applications and real-world examples..."},
  {"title": "What should be remembered?", "content": "Key takeaways and essential information to remember..."}
]

Generate exactly 6 cards as JSON array:`,
});

/** Stream the cards for a mind map or flashcard action. */
async function streamCardAction(
  req: Request,
  res: Response,
  action: "mindMap" | "flashcards",
  prompt: string
): Promise<void> {
  let responseText = "";
  const partial = partialCardParser();
  const stamp = Date.now();

  await streamModel(req, prompt, 0.7, (chunk) => {
    if (chunk.type === "thinking") {
      return sendEvent(res, { type: "thinking", content: chunk.content });
    }
    responseText += chunk.content;
    if (!partial.push(chunk.content)) return true;
    const cards = partial.cards.map((c, idx) => ({ id: `${action}-partial-${stamp}-${idx}`, ...c }));
    return sendEvent(res, { type: "card", cards, partial: true });
  });
  if (req.signal.aborted || res.closed) return;

  const parsed =
    extractCards(stripThinking(responseText)) ??
    (action === "mindMap"
      ? [
          { title: "Core Concept 1", content: "Key concept extracted from the selected cards." },
          { title: "Core Concept 2", content: "Another important concept or theme." },
          { title: "Core Concept 3", content: "Supporting concept or related idea." },
          { title: "Core Concept 4", content: "Additional concept or application." },
          { title: "Core Concept 5", content: "Related concept with connections to others." },
          { title: "Core Concept 6", content: "Final important concept from the content." },
        ]
      : [
          { title: "What is the main concept?", content: "Key information from the selected cards." },
          { title: "How does this work?", content: "Explanation based on the content provided." },
          { title: "Why is this important?", content: "Significance and relevance of the topic." },
          { title: "What are the key details?", content: "Important details and examples." },
          { title: "How can this be applied?", content: "Practical applications and real-world examples." },
          { title: "What should be remembered?", content: "Key takeaways and essential information." },
        ]);

  const cards = parsed.slice(0, 6).map((c, idx) => ({
    id: `${action}-${stamp}-${idx}`,
    title: c.title || `${action === "mindMap" ? "Concept" : "Question"} ${idx + 1}`,
    content: c.content || "",
  }));

  // A mind map always has 6 cards, a set of flashcards at least 5.
  const minimum = action === "mindMap" ? 6 : 5;
  while (cards.length < minimum) {
    cards.push({
      id: `${action}-${stamp}-${cards.length}`,
      title: `${action === "mindMap" ? "Concept" : "Question"} ${cards.length + 1}`,
      content:
        action === "mindMap"
          ? "Additional concept from the content."
          : "Additional question and answer from the content.",
    });
  }

  sendEvent(res, { type: "complete", cards });
}

/** Stream the text for a summary or action point list. */
async function streamTextAction(
  req: Request,
  res: Response,
  action: "summarize" | "actionPoints",
  prompt: string
): Promise<void> {
  let responseText = "";
  let sentLength = 0;
  let sentAt = 0;
  const sendPartial = () => {
    sentLength = responseText.length;
    sentAt = performance.now();
    return sendEvent(res, { type: "partial", content: responseText });
  };

  await streamModel(req, prompt, action === "summarize" ? 0.6 : 0.7, (chunk) => {
    if (chunk.type === "thinking") {
      return sendEvent(res, { type: "thinking", content: chunk.content });
    }
    responseText += chunk.content;
    return performance.now() - sentAt < PARTIAL_INTERVAL_MS || sendPartial();
  });
  if (req.signal.aborted || res.closed) return;
  if (responseText.length > sentLength) sendPartial();

  let result = stripThinking(responseText);
  if (action === "actionPoints" && !result.includes("•")) {
    result = result
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => (line.startsWith("-") || line.startsWith("*") ? line : `• ${line}`))
      .join("\n");
  }

  sendEvent(res, { type: "complete", result });
}

/**
 * POST /api/board/action
 * Perform AI action on selected cards (summarize, explain, quiz, keypoints)
 */
router.post("/action", async (req: Request, res: Response) => {
  try {
    const { action, cardContents }: CardActionRequest = req.body;

    if (!action || !Array.isArray(cardContents) || cardContents.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Action and card contents are required",
      });
    }

    if (cardContents.length > 4) {
      return res.status(400).json({
        success: false,
        message: "Maximum 4 cards can be selected",
      });
    }

    const prompts = actionPrompts(cardContents.join("\n\n---\n\n"));
    if (!Object.hasOwn(prompts, action)) {
      return res.status(400).json({
        success: false,
        message: `Unknown action: ${action}`,
      });
    }

    startEventStream(res);
    try {
      if (action === "mindMap" || action === "flashcards") {
        await streamCardAction(req, res, action, prompts[action]);
      } else {
        await streamTextAction(req, res, action, prompts[action]);
      }
    } catch (streamError: any) {
      if (!req.signal.aborted) {
        console.error(`Board ${action} stream error:`, streamError.message);
        sendEvent(res, { type: "error", error: streamError.message });
      }
    }
    res.end();
  } catch (error: any) {
    console.error("Board action error:", error.message);
    res.status(500).json({
      success: false,
      message: publicMessage(error, "Failed to perform action"),
    });
  }
});

/**
 * GET /api/board/sessions/:userId
 * Get all Board sessions for a user
 */
router.get(
  "/sessions/:userId",
  asyncHandler(boardController.getAllSessions.bind(boardController))
);

/**
 * GET /api/board/sessions/:userId/:sessionId
 * Get a specific Board session
 */
router.get(
  "/sessions/:userId/:sessionId",
  asyncHandler(boardController.getSession.bind(boardController))
);

/**
 * POST /api/board/sessions/:userId/:sessionId
 * Save Board session
 */
router.post(
  "/sessions/:userId/:sessionId",
  asyncHandler(boardController.saveSession.bind(boardController))
);

/**
 * DELETE /api/board/sessions/:userId/:sessionId
 * Delete Board session
 */
router.delete(
  "/sessions/:userId/:sessionId",
  asyncHandler(boardController.deleteSession.bind(boardController))
);

/**
 * PATCH /api/board/sessions/:userId/:sessionId/name
 * Update session name
 */
router.patch(
  "/sessions/:userId/:sessionId/name",
  asyncHandler(boardController.updateSessionName.bind(boardController))
);

export default router;

