// Every test file runs against a private in-memory database.
process.env.MASTERG_DB_PATH = ":memory:";
// Bun loads .env for tests too. No test may reach a paid service with a real key.
for (const name of ["GROQ_API_KEY", "REMOTE_GPU_URL", "REMOTE_GPU_KEY", "REMOTE_GPU_SECRET"]) {
  process.env[name] = "";
}
