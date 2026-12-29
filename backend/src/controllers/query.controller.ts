import { Request, Response, publicMessage } from "../http";
import { chatService } from '../services/chat.service';
import { syncRAGPipelineService } from '../services/syncRAGPipeline.service';
import { ollamaChatService } from '../services/ollamaChat.service';
import { ollamaEmbeddingService } from '../services/ollamaEmbedding.service';
import { vectorDBService } from '../services/vectordb.service';
import { RAG_CONSTANTS } from '../config/ragConstants';
import { QueryRequest } from '../types';

export class QueryController {
  async query(req: Request, res: Response): Promise<void> {
    try {
      const {
        query,
        userId = 'default-user',
        sessionId = 'default-session',
        grade = '10',
        mentionedFileIds
      } = req.body as QueryRequest & { grade?: string };

      if (!query || typeof query !== 'string' || query.trim().length === 0) {
        res.status(400).json({ success: false, error: 'Query is required' });
        return;
      }

      const startTime = Date.now();

      const collectionName = await chatService.getCollectionName(userId, sessionId);
      const chatHistory = await chatService.getRecentMessages(
        userId,
        sessionId,
        RAG_CONSTANTS.HISTORY_TURNS
      );

      chatService.addMessage(userId, sessionId, { role: 'user', content: query });

      const result = await syncRAGPipelineService.process(
        query,
        chatHistory,
        collectionName,
        grade,
        { fileIds: mentionedFileIds, signal: req.signal }
      );

      // Saving into a chat deleted meanwhile would bring it back.
      if (chatService.hasSession(userId, sessionId)) {
        chatService.addMessage(userId, sessionId, {
          role: 'assistant',
          content: result.answer,
          sources: result.sources,
        });
      }

      const responseTime = Date.now() - startTime;

      res.json({
        success: true,
        answer: result.answer,
        sources: result.sources,
        thinking: result.thinking,
        metadata: {
          ...result.metadata,
          responseTimeMs: responseTime
        }
      });

    } catch (error: any) {
      if (req.signal.aborted) {
        res.end();
        return;
      }
      console.error('Query error:', error);
      res.status(500).json({ success: false, error: publicMessage(error, 'Query failed') });
    }
  }

  async streamQuery(req: Request, res: Response): Promise<void> {
    try {
      const {
        query,
        userId = 'default-user',
        sessionId = 'default-session',
        grade = '10',
        mentionedFileIds
      } = req.body as QueryRequest & { grade?: string };

      if (!query || typeof query !== 'string' || query.trim().length === 0) {
        res.status(400).json({ error: 'Query is required' });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');

      const collectionName = await chatService.getCollectionName(userId, sessionId);
      const chatHistory = await chatService.getRecentMessages(
        userId,
        sessionId,
        RAG_CONSTANTS.HISTORY_TURNS
      );

      chatService.addMessage(userId, sessionId, { role: 'user', content: query });

      res.write(`data: ${JSON.stringify({ type: 'layer', layer: 'processing' })}\n\n`);

      const result = await syncRAGPipelineService.process(
        query,
        chatHistory,
        collectionName,
        grade,
        { fileIds: mentionedFileIds, signal: req.signal }
      );

      res.write(`data: ${JSON.stringify({ type: 'layer', layer: result.metadata.layer })}\n\n`);

      // Saved first, so the history is complete when the client sees "done".
      if (chatService.hasSession(userId, sessionId)) {
        chatService.addMessage(userId, sessionId, {
          role: 'assistant',
          content: result.answer,
          sources: result.sources,
        });
      }

      if (result.thinking) {
        res.write(`data: ${JSON.stringify({ type: 'thinking', thinking: result.thinking })}\n\n`);
      }

      // The chunks join back to exactly the stored answer, which translation relies on.
      const words = result.answer.split(' ');
      for (let i = 0; i < words.length; i += 3) {
        const chunk = words.slice(i, i + 3).join(' ') + (i + 3 < words.length ? ' ' : '');
        if (!res.write(`data: ${JSON.stringify({ type: 'text', content: chunk })}\n\n`)) return;
      }

      for (const source of result.sources) {
        res.write(`data: ${JSON.stringify({ type: 'source', source })}\n\n`);
      }

      res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
      res.end();

    } catch (error: any) {
      if (req.signal.aborted) {
        res.end();
        return;
      }
      console.error('Streaming error:', error);
      res.write(`data: ${JSON.stringify({ type: 'error', error: publicMessage(error, 'Streaming failed') })}\n\n`);
      res.end();
    }
  }

  async health(req: Request, res: Response): Promise<void> {
    try {
      const stats = vectorDBService.getStats();
      const [ollamaChat, ollamaEmbed] = await Promise.all([
        ollamaChatService.checkConnection(),
        ollamaEmbeddingService.checkConnection(),
      ]);

      res.json({
        success: true,
        status: ollamaChat && ollamaEmbed ? 'healthy' : 'degraded',
        vectorDB: { connected: true, documents: stats.count },
        ollama: {
          chat: ollamaChat,
          embedding: ollamaEmbed,
        },
      });
    } catch (error) {
      res.status(500).json({ success: false, status: 'unhealthy' });
    }
  }
}

export const queryController = new QueryController();
