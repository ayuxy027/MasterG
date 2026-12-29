import { ocrService } from "./services/ocr.service";

// Run once with internet: bun run setup:ocr. Reading images then works offline.
await ocrService.prepare();
console.log("Image text recognition is ready to work offline.");
process.exit(0);
