import { ollamaEmbeddingService } from "./ollamaEmbedding.service";
import { vectorDBService } from "./vectordb.service";
import { rerankerService } from "./reranker.service";
import { ollamaChatService } from "./ollamaChat.service";
import { RAG_CONSTANTS } from "../config/ragConstants";
import { ChatMessage } from "../types";

export class DecisionEngineService {
  /**
   * Extract mentioned document names from query with @ syntax
   * @document.pdf = strict search ONLY in that document
   * Regular mentions also detected as fallback
   */
  private extractMentionedDocuments(query: string): {
    documents: string[];
    isStrict: boolean;
    cleanQuery: string;
  } {
    const mentionedDocs: string[] = [];
    let isStrict = false;
    let cleanQuery = query;
    // The patterns avoid ambiguous repeats: a long run of one kind of character
    // would otherwise take quadratic time and stall every other request.

    // Pattern 1: @document.ext (STRICT mode) - supports ANY file extension
    // Only at the start of a word, so an e-mail address is not read as a file.
    const strictPattern = /(?<![\w.+\-])@([a-zA-Z0-9_\-\.]+)/g;
    let match;
    while ((match = strictPattern.exec(query)) !== null) {
      let docName = match[1];
      // If no extension, try as-is (will fuzzy match later)
      mentionedDocs.push(docName);
      isStrict = true;
    }

    // If strict mode detected, return immediately
    if (isStrict) {
      cleanQuery = query.replace(strictPattern, "").trim();
      return { documents: mentionedDocs, isStrict: true, cleanQuery };
    }

    // Pattern 2: "in document.pdf" or "from file.pdf" (regular mode)
    const pattern1 =
      /(?:in|from|according to|based on|refer to|check|see)\s+(?:(?:document|file|pdf)\s*)?([a-zA-Z0-9_\-\.]+\.pdf)/gi;
    while ((match = pattern1.exec(query)) !== null) {
      mentionedDocs.push(match[1]);
    }

    // Pattern 3: Direct mention of .pdf files (regular mode)
    const pattern2 = /(?<![a-zA-Z0-9_\-\.])([a-zA-Z0-9_\-\.]+\.pdf)/gi;
    while ((match = pattern2.exec(query)) !== null) {
      if (!mentionedDocs.includes(match[1])) {
        mentionedDocs.push(match[1]);
      }
    }

    return { documents: mentionedDocs, isStrict: false, cleanQuery };
  }

  /**
   * Get fileIds for mentioned document names (case-insensitive, partial match)
   */
  private getFileIdsForDocuments(documentNames: string[], collectionName: string): string[] {
    const wanted = documentNames.map((name) => name.toLowerCase());
    return vectorDBService
      .getUniqueFiles(collectionName)
      .filter((file) => {
        const name = file.fileName.toLowerCase();
        return wanted.some((doc) => name.includes(doc) || doc.includes(name));
      })
      .map((file) => file.fileId);
  }

  async handleRAGQuery(
    retrievalQuery: string,
    chatHistory: ChatMessage[],
    collectionName: string,
    originalQuery?: string,
    signal?: AbortSignal
  ): Promise<{ answer: string; sources: any[]; metadata: any }> {
    const startTime = Date.now();
    const queryForAnswer = originalQuery || retrievalQuery;

    // Check if user mentioned specific documents with @ syntax
    const {
      documents: mentionedDocs,
      isStrict,
      cleanQuery,
    } = this.extractMentionedDocuments(queryForAnswer);

    let fileIdsFilter: string[] | undefined;
    let searchQuery = isStrict ? cleanQuery : retrievalQuery;

    if (mentionedDocs.length > 0) {
      fileIdsFilter = this.getFileIdsForDocuments(mentionedDocs, collectionName);

      // In strict mode, fail immediately if document not found
      if (fileIdsFilter.length === 0 && isStrict) {
        return {
          answer: `❌ Document not found: ${mentionedDocs.join(
            ", "
          )}. Please check the document name and try again. Use @documentname to strictly search in a specific document.`,
          sources: [],
          metadata: {
            chunksFound: 0,
            duration: Date.now() - startTime,
            topK: RAG_CONSTANTS.RETRIEVE_K,
            documentFilter: mentionedDocs,
            strictMode: true,
            error: "Document not found",
          },
        };
      }
    }

    const queryEmbedding = await ollamaEmbeddingService.generateEmbedding(searchQuery, {
      signal,
    });

    signal?.throwIfAborted();

    // An empty filter searches the whole collection
    const searchResults = vectorDBService.queryChunks(
      queryEmbedding,
      RAG_CONSTANTS.RETRIEVE_K,
      collectionName,
      fileIdsFilter
    );

    if (!searchResults.documents || searchResults.documents.length === 0) {
      const noResultsMessage =
        fileIdsFilter && fileIdsFilter.length > 0
          ? `❌ No relevant information found in ${
              isStrict ? "STRICT search of" : ""
            } document(s): ${mentionedDocs.join(", ")}. ${
              isStrict
                ? "Try different keywords or remove @ for broader search."
                : "Please check document names or try different topics."
            }`
          : "I couldn't find relevant information in your documents. Please upload more relevant files.";

      return {
        answer: noResultsMessage,
        sources: [],
        metadata: {
          chunksFound: 0,
          duration: Date.now() - startTime,
          topK: RAG_CONSTANTS.RETRIEVE_K,
          documentFilter:
            mentionedDocs.length > 0 ? mentionedDocs : undefined,
          strictMode: isStrict,
        },
      };
    }

    const candidateChunks = searchResults.documents.map((doc, idx) => ({
      content: doc,
      metadata: searchResults.metadatas[idx],
      distance: searchResults.distances[idx],
    }));

    const finalChunks = rerankerService.rerank(candidateChunks, 3);

    if (finalChunks.length === 0) {
      return {
        answer:
          "I couldn't find relevant information in your documents to answer that question. Try asking about specific topics covered in the uploaded materials.",
        sources: [], // Don't send irrelevant chunks to frontend
        metadata: {
          chunksFound: 0,
          duration: Date.now() - startTime,
          topK: RAG_CONSTANTS.RETRIEVE_K,
          relevanceCheck: "No chunks met minimum relevance threshold",
          strictMode: isStrict,
        },
      };
    }

    const context = this.buildContext(finalChunks);

    // Create sources with deduplication based on pdfName + pageNo + snippet
    const sourcesMap = new Map<
      string,
      { pdfName: string; pageNo: number; snippet: string }
    >();

    finalChunks.forEach((chunk) => {
      const pdfName = chunk.metadata.fileName || "Document";
      const pageNo = chunk.metadata.page || 1;
      const snippet = chunk.content.substring(0, 150) + "...";

      // Create unique key from pdfName + pageNo + first 50 chars of snippet
      const uniqueKey = `${pdfName}|${pageNo}|${snippet.substring(0, 50)}`;

      // Only add if not already present
      if (!sourcesMap.has(uniqueKey)) {
        sourcesMap.set(uniqueKey, { pdfName, pageNo, snippet });
      }
    });

    const sources = Array.from(sourcesMap.values());

    const response = await ollamaChatService.generateEducationalAnswer(
      context,
      chatHistory.slice(-RAG_CONSTANTS.HISTORY_TURNS),
      queryForAnswer,
      "en",
      sources,
      { signal }
    );
    signal?.throwIfAborted();

    return {
      answer: response.answer,
      sources,
      metadata: {
        chunksFound: finalChunks.length,
        topK: RAG_CONSTANTS.RETRIEVE_K,
        duration: Date.now() - startTime,
        thinking: response.thinking,
        documentFilter: mentionedDocs.length > 0 ? mentionedDocs : undefined,
        strictMode: isStrict,
      },
    };
  }

  private buildContext(
    chunks: Array<{ content: string; metadata: any }>
  ): string {
    return chunks
      .map((chunk, idx) => {
        const fileName = chunk.metadata.fileName || "Document";
        const pageNo = chunk.metadata.page || 1;
        return `[Source ${idx + 1}: ${fileName}, Page ${pageNo}]\n${
          chunk.content
        }`;
      })
      .join("\n\n---\n\n");
  }
}

export const decisionEngineService = new DecisionEngineService();
