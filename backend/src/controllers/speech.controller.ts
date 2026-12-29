import { publicMessage, Request, Response } from "../http";
import { speechService } from "../services/speech.service";

/**
 * POST /api/speech/transcribe
 * Transcribe audio file to text using Whisper
 */
export const transcribeAudio = async (req: Request, res: Response) => {
    try {
        // Check if file was uploaded
        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: "No audio file provided",
            });
        }

        // Type and size were already checked by the upload middleware.
        const result = await speechService.transcribeBuffer(
            req.file.buffer,
            req.file.mimetype,
            req.signal
        );

        return res.json({
            success: true,
            data: {
                text: result.text,
                language: result.language,
                duration: result.duration,
            },
        });
    } catch (error: any) {
        console.error("[Speech Controller] Transcription error:", error.message);

        return res.status(500).json({
            success: false,
            error: publicMessage(error, "Failed to transcribe audio"),
        });
    }
};
