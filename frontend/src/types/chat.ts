// Chat API Types - matching backend response structures

export interface SourceCitation {
  pdfName: string;
  pageNo: number;
  snippet: string;
  score?: string; // Relevance score (0-1)
}

export interface QueryMetadata {
  layer: string;
  reasoning: string;
  responseTimeMs: number;
  messageCount: number;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
  sources?: SourceCitation[];
  metadata?: QueryMetadata;
  translatedContent?: string;
  translatedLanguage?: string;
}

export interface ChatSession {
  userId: string;
  sessionId: string;
  collectionName: string;
  messages: ChatMessage[];
  language?: string;
  grade?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionListItem {
  sessionId: string;
  chatName?: string; // AI-generated chat name
  messageCount: number;
  lastMessage: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadResponse {
  success: boolean;
  message: string;
  fileId: string;
  fileName: string;
  userId: string;
  sessionId: string;
  collectionName: string;
  pagesProcessed: number;
  language: string;
}

export interface FileListItem {
  fileId: string;
  fileName: string;
  language: string;
  pageCount: number;
  uploadedAt: Date;
}

// UI-specific types
export interface MessageUI {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
  sources?: SourceCitation[];
  metadata?: QueryMetadata;
  isLoading?: boolean;
  isStreaming?: boolean;
  streamingLayer?: string;
  translatedContent?: string;
  translatedLanguage?: string;
  translationError?: string;
  isTranslating?: boolean;
  thinking?: string;
}

export interface UploadProgress {
  fileId: string;
  fileName: string;
  progress: number; // 0-100
  status: "uploading" | "processing" | "completed" | "error";
  error?: string;
}

// Streaming response types (for SSE)
export interface StreamChunk {
  type: 'layer' | 'text' | 'source' | 'done' | 'error' | 'thinking';
  content?: string;
  layer?: string;
  source?: SourceCitation;
  error?: string;
  thinking?: string;
}

// @ Mention types
export interface MentionedFile {
  fileId: string;
  fileName: string;
}
