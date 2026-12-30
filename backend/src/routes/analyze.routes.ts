import { fitTokens } from "../utils/tokenCounter";
import { RAG_CONSTANTS } from "../config/ragConstants";
import { Request, Response, Router, publicMessage } from "../http";
import { http } from "../http/client";
import { chatService } from "../services/chat.service";
import { vectorDBService } from "../services/vectordb.service";
import env from "../config/env";
import { db } from "../db";

const router = new Router();

/**
 * GET /api/analyze/documents
 * Get all documents for a session (just list, not analyzed yet)
 */
router.get("/documents", async (req: Request, res: Response) => {
    try {
        const { userId, sessionId } = req.query;

        if (!userId || !sessionId) {
            return res.status(400).json({
                success: false,
                message: "Missing required query parameters: userId, sessionId",
            });
        }

        const collectionName = await chatService.getCollectionName(
            userId as string,
            sessionId as string
        );

        const files = await vectorDBService.getUniqueFiles(collectionName);

        const documents = files.map((file) => ({
            id: file.fileId,
            fileName: file.fileName,
            title: file.fileName.replace(/\.[^.]+$/, "").replace(/[_-]/g, " "),
            chunkCount: file.count,
        }));

        res.json({ success: true, documents });
    } catch (error) {
        console.error("Error getting documents:", error);
        res.status(500).json({
            success: false,
            message: publicMessage(error, "Failed to get documents"),
        });
    }
});

/**
 * POST /api/analyze/extract-topics
 * Analyze a document and extract main topics using AI
 */
router.post("/extract-topics", async (req: Request, res: Response) => {
    try {
        const { userId, sessionId, documentId, documentName } = req.body;

        if (!userId || !sessionId || !documentId) {
            return res.status(400).json({
                success: false,
                message: "Missing required fields",
            });
        }

        const collection = await chatService.getCollectionName(userId, sessionId);
        // Only the first chunks are read, to keep within the model's context.
        const chunks = db
            .query<{ content: string; fileName: string }, any>(
                `SELECT content, file_name AS fileName FROM chunks
                 WHERE collection = $collection AND file_id = $documentId ORDER BY id LIMIT 15`
            )
            .all({ collection, documentId });

        if (chunks.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No content found for this document",
            });
        }

        const content = fitTokens(chunks.map((chunk) => chunk.content).join("\n\n").slice(0, 10000), RAG_CONSTANTS.MAX_DOC_TOK);

        // Simple prompt for topic extraction
        const prompt = `Analyze this educational content and list the main topics/concepts.

CONTENT:
${content}

Return a JSON array with 3-8 main topics. Each topic needs: title, description, difficulty (easy/medium/hard), estimatedMinutes (number).

Example: [{"title":"Topic Name","description":"Brief description","difficulty":"medium","estimatedMinutes":20}]

Return ONLY the JSON array:`;

        const response = await http.post(
            `${env.OLLAMA_URL}/api/generate`,
            {
                model: env.OLLAMA_CHAT_MODEL,
                prompt,
                stream: false,
                options: { temperature: 0.7, num_predict: 2000, num_ctx: RAG_CONSTANTS.LLM_CTX },
            },
            { timeout: 120000, signal: req.signal }
        );

        let topics = [];
        const aiResponse = response.data.response || "";

        // Try to parse JSON from response
        try {
            // Remove thinking tags if present
            let cleanResponse = aiResponse.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

            // Find JSON array
            const match = cleanResponse.match(/\[[\s\S]*\]/);
            if (match) {
                topics = JSON.parse(match[0]);
            }
        } catch (e) {
            // Not JSON: the fallback below is used.
        }

        // Fallback if AI failed
        if (!Array.isArray(topics) || topics.length === 0) {
            const docTitle = (documentName || chunks[0].fileName).replace(/\.[^.]+$/, "").replace(/[_-]/g, " ");
            topics = [
                { title: `Introduction to ${docTitle}`, description: "Overview and basics", difficulty: "easy", estimatedMinutes: 15 },
                { title: "Core Concepts", description: "Main topics covered", difficulty: "medium", estimatedMinutes: 30 },
                { title: "Key Details", description: "Important points", difficulty: "medium", estimatedMinutes: 25 },
                { title: "Summary", description: "Review and takeaways", difficulty: "easy", estimatedMinutes: 15 },
            ];
        }

        // Normalize topics
        topics = topics.slice(0, 8).map((raw: any, idx: number) => {
            const t = raw ?? {};
            return {
            id: `${documentId}-topic-${idx}`,
            // The page renders these: an object here would break it.
            title: (typeof t.title === "string" && t.title) || `Topic ${idx + 1}`,
            description: typeof t.description === "string" ? t.description : "",
            difficulty: ["easy", "medium", "hard"].includes(t.difficulty) ? t.difficulty : "medium",
            estimatedMinutes: Math.min(90, Math.max(10, Number(t.estimatedMinutes) || 20)),
            };
        });

        res.json({
            success: true,
            documentId,
            documentName,
            topics,
        });
    } catch (error: any) {
        console.error("Error extracting topics:", error.message);
        res.status(500).json({
            success: false,
            message: publicMessage(error, "Failed to extract topics"),
        });
    }
});

export default router;
