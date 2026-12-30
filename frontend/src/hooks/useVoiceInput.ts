import { useState, useRef, useCallback, useEffect } from "react";
import { API_BASE_URL } from "../config/api";

type VoiceInputStatus = "idle" | "recording" | "processing" | "error";

interface UseVoiceInputOptions {
    onTranscript: (text: string) => void;
    onError?: (error: string) => void;
}

interface UseVoiceInputReturn {
    status: VoiceInputStatus;
    error: string | null;
    toggleRecording: () => Promise<void>;
    cancelRecording: () => void;
}

export function useVoiceInput({
    onTranscript,
    onError,
}: UseVoiceInputOptions): UseVoiceInputReturn {
    const [status, setStatus] = useState<VoiceInputStatus>("idle");
    const [error, setError] = useState<string | null>(null);

    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const audioChunksRef = useRef<Blob[]>([]);
    const streamRef = useRef<MediaStream | null>(null);
    const onTranscriptRef = useRef(onTranscript);
    const isMountedRef = useRef(true);
    const onErrorRef = useRef(onError);

    useEffect(() => {
        onTranscriptRef.current = onTranscript;
    }, [onTranscript]);

    useEffect(() => {
        onErrorRef.current = onError;
    }, [onError]);

    // Drop the recording without transcribing it and release the microphone.
    const releaseRecorder = useCallback(() => {
        const recorder = mediaRecorderRef.current;
        if (recorder) {
            // Detached first: stop() still delivers a final chunk and onstop.
            recorder.ondataavailable = null;
            recorder.onstop = null;
            if (recorder.state !== "inactive") recorder.stop();
        }
        streamRef.current?.getTracks().forEach((track) => track.stop());
        mediaRecorderRef.current = null;
        streamRef.current = null;
        audioChunksRef.current = [];
    }, []);

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            releaseRecorder();
        };
    }, [releaseRecorder]);

    /**
     * Start recording audio from microphone
     */
    const startRecording = useCallback(async () => {
        try {
            setError(null);
            setStatus("recording");
            audioChunksRef.current = [];

            // Request microphone access
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    sampleRate: 16000,
                },
            });
            if (!isMountedRef.current) {
                stream.getTracks().forEach((track) => track.stop());
                return;
            }
            streamRef.current = stream;

            // Create MediaRecorder with supported MIME type
            const mimeType = getSupportedMimeType();
            const mediaRecorder = new MediaRecorder(stream, {
                mimeType,
                audioBitsPerSecond: 128000,
            });
            mediaRecorderRef.current = mediaRecorder;

            // Collect audio chunks
            mediaRecorder.ondataavailable = (event) => {
                if (event.data.size > 0) {
                    audioChunksRef.current.push(event.data);
                }
            };

            // Handle recording stop
            mediaRecorder.onstop = async () => {
                // Stop all tracks
                stream.getTracks().forEach((track) => track.stop());

                if (audioChunksRef.current.length === 0) {
                    setStatus("idle");
                    return;
                }

                // Process the audio
                setStatus("processing");
                try {
                    const audioBlob = new Blob(audioChunksRef.current, { type: mimeType });
                    const transcript = await sendAudioToBackend(audioBlob, mimeType);

                    if (transcript && transcript.trim()) {
                        onTranscriptRef.current(transcript);
                        setStatus("idle");
                    } else {
                        throw new Error("No speech detected");
                    }
                } catch (err: unknown) {
                    const errorMessage =
                        err instanceof Error ? err.message : "Transcription failed";
                    setError(errorMessage);
                    setStatus("error");
                    onErrorRef.current?.(errorMessage);
                }
            };

            mediaRecorder.onerror = (event: Event) => {
                const errorMessage =
                    (event as Event & { error?: { message?: string } }).error
                        ?.message || "Recording failed";
                setError(errorMessage);
                setStatus("error");
                onErrorRef.current?.(errorMessage);
            };

            mediaRecorder.start(100);
        } catch (err: unknown) {
            streamRef.current?.getTracks().forEach((track) => track.stop());
            streamRef.current = null;
            mediaRecorderRef.current = null;

            let errorMessage = "Failed to access microphone";
            if (err instanceof Error) {
                if (err.name === "NotAllowedError") {
                    errorMessage = "Microphone access denied. Please allow microphone access.";
                } else if (err.name === "NotFoundError") {
                    errorMessage = "No microphone found. Please connect a microphone.";
                } else if (err.message) {
                    errorMessage = err.message;
                }
            }

            setError(errorMessage);
            setStatus("error");
            onErrorRef.current?.(errorMessage);
        }
    }, []);

    /**
     * Stop recording
     */
    const stopRecording = useCallback(() => {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
            mediaRecorderRef.current.stop();
        }
    }, []);

    /**
     * Toggle recording state
     */
    const toggleRecording = useCallback(async () => {
        if (status === "recording") {
            stopRecording();
        } else if (status === "idle" || status === "error") {
            await startRecording();
        }
    }, [status, startRecording, stopRecording]);

    /**
     * Cancel recording and reset state
     */
    const cancelRecording = useCallback(() => {
        releaseRecorder();
        setError(null);
        setStatus("idle");
    }, [releaseRecorder]);

    return {
        status,
        error,
        toggleRecording,
        cancelRecording,
    };
}

/**
 * Get supported audio MIME type for MediaRecorder
 */
function getSupportedMimeType(): string {
    const types = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus",
        "audio/mp4",
        "audio/wav",
    ];

    for (const type of types) {
        if (MediaRecorder.isTypeSupported(type)) {
            return type;
        }
    }

    // Fallback
    return "audio/webm";
}

/**
 * Send audio to backend for transcription
 */
async function sendAudioToBackend(audioBlob: Blob, mimeType: string): Promise<string> {
    const formData = new FormData();

    // Determine file extension from MIME type
    const extension = mimeType.includes("webm") ? "webm"
        : mimeType.includes("ogg") ? "ogg"
            : mimeType.includes("mp4") ? "m4a"
                : mimeType.includes("wav") ? "wav"
                    : "webm";

    formData.append("audio", audioBlob, `recording.${extension}`);


    const response = await fetch(`${API_BASE_URL}/api/speech/transcribe`, {
        method: "POST",
        body: formData,
    });

    if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Server error: ${response.status}`);
    }

    const data = await response.json();

    if (!data.success) {
        throw new Error(data.error || "Transcription failed");
    }

    return data.data?.text || "";
}

export default useVoiceInput;
