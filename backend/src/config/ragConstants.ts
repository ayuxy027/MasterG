import { env } from "./env";

export const RAG_CONSTANTS = Object.freeze({
  // Chunking
  CHUNK_TOK: 400,
  OVERLAP_TOK: 60,

  // Context windows
  EMBED_CTX: 2048,
  // Sent with every request to the chat model: Ollama reloads a model whose size changes.
  LLM_CTX: env.OLLAMA_NUM_CTX,

  // Document text in one prompt. Ollama silently drops the start of a prompt that is too long.
  MAX_DOC_TOK: Math.floor(env.OLLAMA_NUM_CTX / 2),

  // Retrieval
  RETRIEVE_K: 6,
  RERANK_THRESHOLD: 0.22,

  // Output constraints
  MAX_OUT_MIN: 500, // Minimum output tokens
  MAX_OUT_MAX: Math.floor(env.OLLAMA_NUM_CTX / 2), // The other half is for the prompt

  // History - keep minimal for context efficiency
  HISTORY_TURNS: 3, // Only last 3 turns to save tokens

  // Temperature
  TEMP_RAG: 0.3, // Slightly higher for better educational explanations
  TEMP_ROUTER: 0.1,

  // Grade levels
  GRADE_MIN: 1,
  GRADE_MAX: 12,

  // Safety
  SAFETY_MARGIN: 500, // Increased safety margin for longer outputs

  ROUTER_THRESHOLDS: {
    MIN_TOKENS_FOR_RAG: 8,
    OFF_TOPIC_COSINE: 0.15,
  },

  GREETINGS: [
    "hi",
    "hello",
    "hey",
    "namaste",
    "good morning",
    "good afternoon",
    "good evening",
  ],
  POLITE: ["thanks", "thank you", "bye", "goodbye", "see you"],

  LATENCY_TARGETS: {
    ROUTER: 10,
    EMBED: 15,
    HNSW: 12,
    RERANK: 90,
    PROMPT_BUILD: 3,
    LLM_FIRST_TOK: 300,
    LLM_80_TOK: 1600,
    TRANSLATE: 200,
  },
} as const);
