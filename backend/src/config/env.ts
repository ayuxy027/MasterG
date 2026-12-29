// Bun loads .env on its own.

interface EnvConfig {
  PORT: number;
  NODE_ENV: string;

  // Collection for document chunks in the vector store
  VECTOR_COLLECTION: string;

  // File storage
  UPLOAD_DIR: string;
  MAX_FILE_SIZE: number;

  // Local models, through Ollama
  OLLAMA_URL: string;
  OLLAMA_CHAT_MODEL: string;
  OLLAMA_NUM_CTX: number;
  OLLAMA_EMBED_MODEL: string;

  // Large, fast models on Groq, for Stitch. Optional. Used before the cloud GPU.
  GROQ_API_KEY: string;

  // The same models on a cloud GPU (see gpu/). Optional.
  REMOTE_GPU_URL: string;
  REMOTE_GPU_KEY: string;
  REMOTE_GPU_SECRET: string;

  // Local translation with NLLB-200
  NLLB_ENABLED: boolean;
  PYTHON_EXECUTABLE: string;
}

export const env: EnvConfig = {
  PORT: 5001,
  NODE_ENV: "development",
  VECTOR_COLLECTION: "edu_notes",
  UPLOAD_DIR: "./uploads",
  MAX_FILE_SIZE: 30 * 1024 * 1024,
  OLLAMA_URL: process.env.OLLAMA_URL || "http://localhost:11434",
  OLLAMA_CHAT_MODEL: "deepseek-r1:1.5b",
  OLLAMA_NUM_CTX: Number(process.env.OLLAMA_NUM_CTX) || 8192,
  OLLAMA_EMBED_MODEL: "embeddinggemma:latest",
  GROQ_API_KEY: (process.env.GROQ_API_KEY || "").trim(),
  REMOTE_GPU_URL: process.env.REMOTE_GPU_URL || "",
  REMOTE_GPU_KEY: process.env.REMOTE_GPU_KEY || "",
  REMOTE_GPU_SECRET: process.env.REMOTE_GPU_SECRET || "",
  NLLB_ENABLED: process.env.NLLB_ENABLED !== "false",
  PYTHON_EXECUTABLE: process.env.PYTHON_EXECUTABLE || "python3",
};

export default env;
