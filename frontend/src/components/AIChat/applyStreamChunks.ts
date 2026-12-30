import type { MessageUI, StreamChunk } from "../../types/chat";

/** Fold the chunks received since the last frame into the streaming message. */
export function applyStreamChunks(message: MessageUI, chunks: StreamChunk[]): MessageUI {
  const next = { ...message };
  for (const chunk of chunks) {
    if (chunk.type === "text" && chunk.content) next.content += chunk.content;
    if (chunk.type === "layer" && chunk.layer) next.streamingLayer = chunk.layer;
    if (chunk.type === "source" && chunk.source) {
      next.sources = [...(next.sources || []), chunk.source];
    }
    if (chunk.type === "thinking" && chunk.thinking) next.thinking = chunk.thinking;
    // The server reports a failed answer in-band; do not leave an empty bubble.
    if (chunk.type === "error") {
      const failure = `Error: ${chunk.error || "Failed to get response. Please try again."}`;
      next.content = next.content ? `${next.content}\n\n*${failure}*` : failure;
    }
    next.isStreaming = chunk.type !== "done" && chunk.type !== "error";
  }
  return next;
}
