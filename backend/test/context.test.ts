import { expect, test } from "bun:test";
import { Glob } from "bun";
import path from "path";

// Ollama loads the model again whenever this size changes, which takes seconds.
test("every request to the chat model asks for the same context size", async () => {
  const src = path.join(import.meta.dir, "../src");
  let requests = 0;
  for await (const file of new Glob("**/*.ts").scan(src)) {
    const code = await Bun.file(path.join(src, file)).text();
    const count = code.match(/options: \{\s*temperature: /g)?.length ?? 0;
    requests += count;
    expect({ file, sizes: code.match(/num_ctx: RAG_CONSTANTS\.LLM_CTX/g)?.length ?? 0 }).toEqual({
      file,
      sizes: count + (file.endsWith("ollama.service.ts") ? 1 : 0), // load() sends no temperature
    });
  }
  expect(requests).toBeGreaterThan(5);
});
