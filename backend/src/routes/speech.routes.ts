import { Router } from "../http";
import { uploadSingle } from "../http/upload";
import { transcribeAudio } from "../controllers/speech.controller";

const router = new Router();

// Audio is kept in memory and handed straight to the transcriber.
const audioUpload = uploadSingle({
    field: "audio",
    maxBytes: 25 * 1024 * 1024, // 25MB max
    allowedTypes: [
        "audio/webm",
        "audio/wav",
        "audio/mpeg",
        "audio/mp3",
        "audio/ogg",
        "audio/mp4",
        "audio/x-m4a",
        "audio/wave",
        "audio/x-wav",
    ],
    rejectMessage: (mimetype) => `Unsupported audio format: ${mimetype}`,
});

/**
 * POST /api/speech/transcribe
 * Upload audio file and get transcription
 * 
 * Request: multipart/form-data with 'audio' field
 * Response: { success: true, data: { text: string, language?: string, duration?: number } }
 */
router.post("/transcribe", audioUpload, transcribeAudio);

export default router;
