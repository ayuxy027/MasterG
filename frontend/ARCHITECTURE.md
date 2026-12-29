# Architecture

```
Browser (React 19, Vite)
   │  JSON, and NDJSON/SSE for anything that streams
   ▼
Backend (Bun: HTTP server, SQLite, test runner)          backend/src
   ├─ SQLite file: chats, documents, sessions, vectors    data/masterg.db
   ├─ Ollama: DeepSeek-R1 1.5B, EmbeddingGemma            http://localhost:11434
   ├─ NLLB-200 600M: Python process, CTranslate2 int8     backend/proxy
   ├─ Groq, optional: large, fast cloud models for writing lessons (GROQ_API_KEY)
   └─ Cloud GPU, optional, used without a Groq key: the same chat and translation  gpu/
      models on Modal, started on demand
```

## Backend

| Folder | What it holds |
| --- | --- |
| `http/` | Router, uploads and streaming on top of `Bun.serve`, and the HTTP client |
| `db/` | The SQLite connection and schema |
| `routes/`, `controllers/` | One file per feature |
| `services/` | Models, storage and the logic of each feature |
| `utils/` | DOCX/PPTX reader, Markdown splitter, token counter |

The only runtime packages are `unpdf` (PDF text) and `tesseract.js` (OCR).

### Upload

1. `upload.controller` stores the file and `textExtractor.service` reads its text, with OCR for scans.
2. `chunking.service` splits it into chunks of at most 400 tokens and detects the language.
3. `ollamaEmbedding.service` turns the chunks into vectors.
4. Document, chunks and vectors are written in one transaction. A failed upload leaves nothing behind.

### Question

1. `ollamaChat.service` decides whether the question needs the documents.
2. If so, `vectordb.service` finds the nearest chunks in the session's own collection and `reranker.service` orders them.
3. `syncRAGPipeline.service` builds a prompt that fits the context and asks the model.
4. The answer is stored with its sources.

### Stitch (lessons)

1. `/warm` loads the models when the page opens. In cloud mode this starts the GPU; Groq needs no start.
2. `/generate` and `/refine` stream the lesson.
3. `/translate` splits the Markdown into sentences, keeps formulas, code and table structure as they are, and streams the document as it fills in. Sentences are cached, so after an edit only the changed ones are translated again.
4. All places share the prompts. Translation is always NLLB-200, never Groq: on this computer, or on the cloud GPU if one is set up. If the GPU fails, this computer finishes.

### Rules that keep it fast

- Closing the page aborts the request, and the abort reaches the model. Nothing runs for a client that left.
- Every request to the chat model uses the same context size (`OLLAMA_NUM_CTX`). Ollama reloads the model when it changes.
- NLLB starts on the first translation, serves one request at a time and restarts with a growing delay if it crashes.

## Frontend

- Pages are loaded per route. KaTeX, the Markdown renderer and the DOCX preview load when they are needed.
- `components/Stitch/stitchStore.ts` holds the Stitch state outside React, so a streamed token re-renders only the lesson.
- `services/` has one API client per feature.

## Checks

```bash
cd backend && bun run typecheck && bun test
cd frontend && bun run typecheck && bun run lint && bun test && bun run build
```
