/**
 * Read a `data: {json}` event stream to the end. Lines split across network
 * chunks are buffered. The reader is cancelled if `onEvent` throws.
 */
export async function readSSE<T>(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: T) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const handleLine = (line: string) => {
    if (!line.startsWith("data: ")) return;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") return;
    let event: T;
    try {
      event = JSON.parse(data) as T;
    } catch {
      return;
    }
    onEvent(event);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      lines.forEach(handleLine);
    }
    handleLine(buffer + decoder.decode());
  } finally {
    // A no-op once the stream has ended; otherwise closes the connection.
    reader.cancel().catch(() => undefined);
  }
}
