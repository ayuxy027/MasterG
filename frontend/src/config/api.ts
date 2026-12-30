/** The public demo: Groq writes, and features that need a big local model are hidden. */
export const HOSTED = import.meta.env.VITE_HOSTED === "true";

const envUrl = import.meta.env.VITE_API_URL as string | undefined;

export const API_BASE_URL = envUrl?.replace(/\/+$/, "") ?? "http://localhost:5001";
