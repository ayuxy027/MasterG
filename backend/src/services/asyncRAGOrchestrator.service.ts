import { decisionEngineService } from "./decisionEngine.service";
import { vectorDBService } from "./vectordb.service";
import { ollamaChatService } from "./ollamaChat.service";
import { ChatMessage } from "../types";

export interface RAGResponse {
  answer: string;
  sources: any[];
  metadata: {
    correlationId: string;
    strategy: string;
    language: string;
    queryType: string;
    duration: number;
    [key: string]: any;
  };
}

export class AsyncRAGOrchestratorService {
  async processQuery(
    query: string,
    chatHistory: ChatMessage[],
    collectionName: string,
    signal?: AbortSignal
  ): Promise<RAGResponse> {
    const correlationId = crypto.randomUUID();
    const startTime = Date.now();

    try {
      const hasDocuments = vectorDBService.count(collectionName) > 0;

      if (!hasDocuments) {
        const simpleAnswer = await ollamaChatService.handleSimpleQuery(
          query,
          "en",
          chatHistory,
          { signal }
        );
        signal?.throwIfAborted();

        return {
          answer: simpleAnswer,
          sources: [],
          metadata: {
            correlationId,
            strategy: "SIMPLE_CHAT_NO_DOCS",
            language: "en",
            queryType: "SIMPLE",
            duration: Date.now() - startTime,
          },
        };
      }

      const keywords = await ollamaChatService.extractKeywords(query, { signal });
      signal?.throwIfAborted();

      const retrievalQuery =
        keywords.length > 0 ? `${query} ${keywords.join(" ")}` : query;

      const result = await decisionEngineService.handleRAGQuery(
        retrievalQuery,
        chatHistory,
        collectionName,
        query,
        signal
      );
      signal?.throwIfAborted();

      const response: RAGResponse = {
        answer: result.answer,
        sources: result.sources,
        metadata: {
          correlationId,
          strategy: "RAG_OPTIMIZED",
          language: "en",
          queryType: "RAG",
          duration: Date.now() - startTime,
          originalQuery: query,
          ...result.metadata,
        },
      };

      return response;
    } catch (error: any) {
      // An abandoned request is not a failed one: no apology to store.
      signal?.throwIfAborted();
      console.error("RAG query failed:", error.message);
      return this.buildErrorResponse(
        error.message,
        correlationId,
        Date.now() - startTime
      );
    }
  }

  private buildErrorResponse(
    errorMessage: string,
    correlationId: string,
    duration: number
  ): RAGResponse {
    return {
      answer: "I'm having trouble processing your request. Please try again.",
      sources: [],
      metadata: {
        correlationId,
        strategy: "ERROR",
        language: "en",
        queryType: "ERROR",
        duration,
        error: errorMessage,
      },
    };
  }

  async getHealthStatus() {
    try {
      const ollamaStatus = await ollamaChatService.checkConnection();

      return {
        status: ollamaStatus ? "operational" : "degraded",
        ollama: ollamaStatus,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: "degraded",
        ollama: false,
        timestamp: new Date().toISOString(),
      };
    }
  }
}

export const asyncRAGOrchestratorService = new AsyncRAGOrchestratorService();
