import { Request, Response, Router, serve } from "./http";
import env from "./config/env";
import { nllbService } from "./services/nllb.service";
import { closeDatabase } from "./db";
import uploadRoutes from "./routes/upload.routes";
import queryRoutes from "./routes/query.routes";
import chatRoutes from "./routes/chat.routes";
import browseRoutes from "./routes/browse.routes";
import posterRoutes from "./routes/poster.routes";
import lmrRoutes from "./routes/lmr.routes";
import stitchRoutes from "./routes/stitch.routes";
import filesRoutes from "./routes/files.routes";
import speechRoutes from "./routes/speech.routes";
import analyzeRoutes from "./routes/analyze.routes";
import boardRoutes from "./routes/board.routes";
import documentTreeRoutes from "./routes/documentTree.routes";
import planRoutes from "./routes/plan.routes";

const app = new Router();

// Routes
app.get("/", (req: Request, res: Response) => {
  res.json({
    success: true,
    message: "EduRAG Assistant API with Multilingual Support",
    version: "3.1.0",
    features: [
      "PDF page-wise processing",
      "Multi-file type support (PDF, TXT, DOCX, PPT, Images)",
      "Document preview with file streaming",
      "Stateful chat history (SQLite)",
      "Multi-document support",
      "Multilingual support (22 Indian languages)",
      "Autonomous language detection",
      "Chat-based isolation",
      "Source citations (PDF name, page number)",
    ],
    endpoints: {
      upload: "/api/upload",
      query: "/api/query",
      files: "/api/files/:fileId",
      chats: "/api/chats",
      browse: "/api/browse",
      posters: "/api/posters",
      lmr: "/api/lmr",
      stitch: "/api/stitch",
      speech: "/api/speech/transcribe",
      health: "/api/query/health",
      stats: "/api/upload/stats",
    },
  });
});

app.use("/api/upload", uploadRoutes);
app.use("/api/query", queryRoutes);
app.use("/api/chats", chatRoutes);
app.use("/api/browse", browseRoutes);
app.use("/api/posters", posterRoutes);
app.use("/api/lmr", lmrRoutes);
app.use("/api/stitch", stitchRoutes);
app.use("/api/files", filesRoutes);
app.use("/api/speech", speechRoutes);
app.use("/api/analyze", analyzeRoutes);
app.use("/api/board", boardRoutes);
app.use("/api/document-tree", documentTreeRoutes);
app.use("/api/plan", planRoutes);

async function reportService(name: string, url: string): Promise<void> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (response.ok) console.log(`${name} connected`);
  } catch {
    // Optional service, not running.
  }
}

// Accept requests right away. Ollama is optional, so waiting for
// it would only delay startup.
const server = serve(app, env.PORT);
console.log(`Server running on port ${server.port}`);

void reportService("Ollama", `${env.OLLAMA_URL}/api/tags`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  nllbService.stop();
  await server.stop(true);
  closeDatabase();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
