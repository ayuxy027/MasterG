import type {
  ChatSession,
  SessionListItem,
  UploadResponse,
  FileListItem,
  StreamChunk,
} from "../types/chat";
import { API_BASE_URL } from "../config/api";
import { readSSE } from "../utils/sse";
import { getOrCreateUserId, generateSessionId as makeSessionId } from "../utils/identity";

interface ServerSession {
  sessionId: string;
  chatName?: string;
  messageCount?: number;
  lastMessage?: string;
  createdAt: string;
  updatedAt: string;
}

interface ServerMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  sources?: unknown[];
  metadata?: Record<string, unknown>;
  translatedContent?: string;
  translatedLanguage?: string;
}

export const generateUserId = (): string => getOrCreateUserId();
export const getUserId = generateUserId;
export const generateSessionId = (): string => makeSessionId("session");

// API Error class
export class ChatApiError extends Error {
  constructor(
    message: string,
    public statusCode?: number,
    public details?: unknown
  ) {
    super(message);
    this.name = "ChatApiError";
  }
}

// API Client functions

/**
 * Send a streaming query to the chat API
 * Returns Server-Sent Events for real-time response streaming
 * @param onChunk - Callback function called for each streamed chunk
 * @param mentionedFileIds - Optional file IDs to filter RAG search (for @ mentions)
 */
export async function sendStreamingQuery(
  userId: string,
  sessionId: string,
  query: string,
  onChunk: (chunk: StreamChunk) => void,
  mentionedFileIds?: string[],
  signal?: AbortSignal,
  grade?: string
): Promise<void> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/query/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, sessionId, query, mentionedFileIds, grade }),
      signal,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Streaming request failed",
        response.status,
        errorData
      );
    }

    if (!response.body) throw new ChatApiError("Failed to get response stream");

    let ended = false;
    await readSSE<StreamChunk>(response.body, (chunk) => {
      if (chunk.type === "done" || chunk.type === "error") ended = true;
      onChunk(chunk);
    });
    if (!ended) throw new ChatApiError("The connection was lost before the end.");
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (error instanceof ChatApiError) throw error;
    // fetch and the stream reader report a dead connection as a TypeError.
    if (error instanceof TypeError) {
      throw new ChatApiError("Cannot reach the MasterG server. Check that it is running.");
    }
    throw new ChatApiError(
      error instanceof Error ? error.message : "Streaming error",
      undefined,
      error
    );
  }
}

export async function uploadFile(
  userId: string,
  sessionId: string,
  file: File,
  onProgress?: (progress: number) => void
): Promise<UploadResponse> {
  try {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("userId", userId);
    formData.append("sessionId", sessionId);

    const xhr = new XMLHttpRequest();

    return new Promise((resolve, reject) => {
      xhr.upload.addEventListener("progress", (e) => {
        if (e.lengthComputable && onProgress) {
          const progress = (e.loaded / e.total) * 100;
          onProgress(progress);
        }
      });

      xhr.addEventListener("load", () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const data = JSON.parse(xhr.responseText);
            resolve(data);
          } catch {
            reject(new ChatApiError("Invalid response format", xhr.status));
          }
        } else {
          try {
            const errorData = JSON.parse(xhr.responseText);
            reject(
              new ChatApiError(
                errorData.error || errorData.message || "Upload failed",
                xhr.status,
                errorData
              )
            );
          } catch {
            reject(new ChatApiError("Upload failed", xhr.status));
          }
        }
      });

      xhr.addEventListener("error", () => {
        reject(new ChatApiError("Network error during upload"));
      });

      xhr.addEventListener("abort", () => {
        reject(new ChatApiError("Upload aborted"));
      });

      xhr.addEventListener("timeout", () => {
        reject(new ChatApiError("Upload timed out"));
      });

      xhr.open("POST", `${API_BASE_URL}/api/upload`);
      xhr.send(formData);
    });
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Upload error",
      undefined,
      error
    );
  }
}

export async function getAllSessions(
  userId: string
): Promise<SessionListItem[]> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/chats?userId=${encodeURIComponent(userId)}`,
      {
        method: "GET",
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Failed to fetch sessions",
        response.status,
        errorData
      );
    }

    const data = await response.json();

    // Transform to SessionListItem format
    return (
      data.sessions?.map((session: ServerSession) => ({
        sessionId: session.sessionId,
        chatName: session.chatName,
        messageCount: session.messageCount || 0,
        lastMessage: session.lastMessage || "New conversation",
        createdAt: new Date(session.createdAt),
        updatedAt: new Date(session.updatedAt),
      })) || []
    );
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}

export async function getSessionDetails(
  userId: string,
  sessionId: string
): Promise<ChatSession> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/chats/${sessionId}?userId=${encodeURIComponent(
        userId
      )}`,
      {
        method: "GET",
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Failed to fetch session details",
        response.status,
        errorData
      );
    }

    const data = await response.json();

    // Transform timestamps to Date objects
    return {
      userId: data.session.userId || userId,
      sessionId: data.session.sessionId,
      collectionName: data.session.collectionName,
      messages:
        data.session.messages?.map((msg: ServerMessage) => ({
          ...msg,
          timestamp: new Date(msg.timestamp),
        })) || [],
      createdAt: new Date(data.session.createdAt),
      updatedAt: new Date(data.session.updatedAt),
      language: data.session.language,
      grade: data.session.grade,
    };
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}

export async function deleteSession(
  userId: string,
  sessionId: string
): Promise<{ success: boolean; message: string }> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/chats/${sessionId}?userId=${encodeURIComponent(
        userId
      )}`,
      {
        method: "DELETE",
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Failed to delete session",
        response.status,
        errorData
      );
    }

    return await response.json();
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}

export async function updateChatName(
  userId: string,
  sessionId: string,
  chatName: string
): Promise<{ success: boolean; message: string }> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/chats/${sessionId}/name?userId=${encodeURIComponent(
        userId
      )}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ chatName }),
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Failed to update chat name",
        response.status,
        errorData
      );
    }

    return await response.json();
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}



export async function updateSessionSettings(
  userId: string,
  sessionId: string,
  settings: { language?: string; grade?: string }
): Promise<{ success: boolean; message: string }> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/chats/${sessionId}/settings?userId=${encodeURIComponent(
        userId
      )}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(settings),
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Failed to update settings",
        response.status,
        errorData
      );
    }

    return await response.json();
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}

export async function getSessionDocuments(
  userId: string,
  sessionId: string
): Promise<FileListItem[]> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/browse/files?userId=${encodeURIComponent(
        userId
      )}&sessionId=${encodeURIComponent(sessionId)}`,
      {
        method: "GET",
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Failed to fetch documents",
        response.status,
        errorData
      );
    }

    const data = await response.json();

    // Transform files to FileListItem format
    // Backend returns: { fileId, fileName, count } where count = number of chunks/pages
    return (
      data.files?.map(
        (file: { fileId: string; fileName: string; count?: number }) => ({
          fileId: file.fileId,
          fileName: file.fileName,
          language: "unknown", // The file list has no language
          pageCount: file.count || 0, // count = number of chunks (usually 1 per page)
          uploadedAt: new Date(),
        })
      ) || []
    );
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}

export async function generateChatName(firstMessage: string): Promise<string> {
  const trimmed = firstMessage.trim();
  if (trimmed.length <= 30) return trimmed;
  const sliced = trimmed.slice(0, 30);
  const lastSpace = sliced.lastIndexOf(" ");
  return `${(lastSpace > 12 ? sliced.slice(0, lastSpace) : sliced).trim()}...`;
}

export async function deleteFile(
  userId: string,
  sessionId: string,
  fileId: string
): Promise<{ success: boolean; message: string }> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/browse/files/${fileId}?userId=${encodeURIComponent(
        userId
      )}&sessionId=${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE",
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || errorData.message || "Failed to delete file",
        response.status,
        errorData
      );
    }

    return await response.json();
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}

export async function translateMessage(
  userId: string,
  sessionId: string,
  text: string,
  sourceLanguage: string,
  targetLanguage: string,
  signal?: AbortSignal
): Promise<{ success: boolean; translated?: string; error?: string }> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/chats/${sessionId}/translate?userId=${encodeURIComponent(
        userId
      )}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text,
          sourceLanguage,
          targetLanguage,
        }),
        signal,
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ChatApiError(
        errorData.error || "Failed to translate message",
        response.status,
        errorData
      );
    }

    return await response.json();
  } catch (error) {
    if (error instanceof ChatApiError) throw error;
    throw new ChatApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      error
    );
  }
}

