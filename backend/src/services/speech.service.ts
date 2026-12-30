import { tmpdir } from "os";
import { existsSync } from "fs";
import { copyFile, mkdir, rm } from "fs/promises";
import path from "path";

interface TranscriptionResult {
    text: string;
    language?: string;
    duration?: number;
}

export interface SpeechServiceOptions {
    whisperPath?: string;
    modelPath?: string;
    ffmpegPath?: string;
    tempDir?: string;
    /** Longest ffmpeg or whisper may run before being killed. */
    timeoutMs?: number;
}

const BACKEND_ROOT = path.resolve(import.meta.dir, "../..");

/** The bundled binary (whisper-cli.exe on Windows), else one on PATH. */
function findWhisper(): string {
    const name = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
    const bundled = path.join(BACKEND_ROOT, "bin", "whisper", name);
    return existsSync(bundled) ? bundled : Bun.which("whisper-cli") ?? bundled;
}

const MIME_EXTENSIONS: Record<string, string> = {
    "audio/webm": "webm",
    "audio/wav": "wav",
    "audio/wave": "wav",
    "audio/x-wav": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/flac": "flac",
};

/**
 * Speech Service using Local Whisper.cpp
 * Uses the local whisper model for fully offline transcription
 */
export class SpeechService {
    private readonly options: Required<SpeechServiceOptions>;

    constructor(options: SpeechServiceOptions = {}) {
        this.options = {
            whisperPath: options.whisperPath ?? findWhisper(),
            modelPath: options.modelPath ?? path.join(BACKEND_ROOT, "models", "whisper", "ggml-base.bin"),
            ffmpegPath: options.ffmpegPath ?? "ffmpeg",
            tempDir: options.tempDir ?? path.join(tmpdir(), "masterg-speech"),
            timeoutMs: options.timeoutMs ?? 120_000,
        };
    }

    /**
     * Transcribe audio buffer to text using local Whisper
     * @param audioBuffer - Raw audio buffer
     * @param mimeType - MIME type of the audio (e.g., 'audio/webm', 'audio/wav')
     * @param signal - Kills the running tool when the client goes away
     */
    async transcribeBuffer(
        audioBuffer: Buffer,
        mimeType: string,
        signal?: AbortSignal
    ): Promise<TranscriptionResult> {
        const { whisperPath, modelPath, tempDir } = this.options;
        if (!existsSync(whisperPath)) {
            // The path is for the log only, the message goes to the browser.
            console.error(`Whisper CLI not found at: ${whisperPath}`);
            throw new Error("Speech recognition is not set up on this server: Whisper CLI not found");
        }
        if (!existsSync(modelPath)) {
            console.error(`Whisper model not found at: ${modelPath}`);
            throw new Error("Speech recognition is not set up on this server: Whisper model not found");
        }

        const id = crypto.randomUUID();
        const extension = MIME_EXTENSIONS[mimeType] || "wav";
        const inputPath = path.join(tempDir, `speech_input_${id}.${extension}`);
        const wavPath = path.join(tempDir, `speech_${id}.wav`);

        try {
            await mkdir(tempDir, { recursive: true });
            await Bun.write(inputPath, audioBuffer);

            // whisper.cpp reads WAV only
            if (extension === "wav") await copyFile(inputPath, wavPath);
            else await this.convertToWav(inputPath, wavPath, signal);

            return await this.runWhisper(wavPath, signal);
        } finally {
            // whisper writes its transcript next to the input
            await Promise.all(
                [inputPath, wavPath, `${wavPath}.txt`].map((file) => rm(file, { force: true }))
            );
        }
    }

    /** Run a tool without a shell. It is killed on timeout or abort. */
    private async run(command: string[], signal?: AbortSignal, cwd?: string) {
        const child = Bun.spawn(command, {
            cwd,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: this.options.timeoutMs,
            killSignal: "SIGKILL",
            signal,
        });
        const [stdout, stderr, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);
        signal?.throwIfAborted();
        return { stdout, stderr, code, killed: child.signalCode === "SIGKILL" };
    }

    /** Convert to the 16kHz mono WAV that whisper.cpp requires. */
    private async convertToWav(inputPath: string, outputPath: string, signal?: AbortSignal): Promise<void> {
        let failure: string;
        try {
            const { code, stderr, killed } = await this.run(
                [this.options.ffmpegPath, "-nostdin", "-y", "-i", inputPath,
                    "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", outputPath],
                signal
            );
            if (code === 0) return;
            failure = killed ? "timed out" : stderr.trim().split("\n").pop() || `exit code ${code}`;
        } catch (error: any) {
            signal?.throwIfAborted();
            failure = error.message;
        }
        throw new Error(`Audio conversion failed: ${failure}. Please ensure FFmpeg is installed.`);
    }

    private async runWhisper(wavPath: string, signal?: AbortSignal): Promise<TranscriptionResult> {
        const { whisperPath, modelPath } = this.options;
        const threads = Math.min(4, navigator.hardwareConcurrency || 4);
        // -otxt: write <input>.txt, -np: print results only
        const { stdout, stderr, code, killed } = await this.run(
            [whisperPath, "-m", modelPath, "-f", wavPath, "-otxt", "-np", "--threads", String(threads)],
            signal,
            path.dirname(whisperPath) // Windows finds the DLLs here
        );

        // 0xC0000135: a DLL is missing
        if (code === 3221225781) {
            throw new Error(
                "Whisper CLI is missing required DLLs. Please download the complete whisper.cpp Windows release " +
                "from https://github.com/ggerganov/whisper.cpp/releases and copy all DLL files " +
                "(whisper.dll, ggml.dll, etc.) to the bin/whisper folder. " +
                "Also ensure Visual C++ Redistributables are installed."
            );
        }
        if (code !== 0) {
            const reason = killed ? "timed out" : stderr.trim().split("\n").pop() || `exit code ${code}`;
            throw new Error(`Transcription failed: ${reason}`);
        }

        const output = Bun.file(`${wavPath}.txt`);
        if (await output.exists()) {
            return { text: (await output.text()).trim(), language: "en", duration: 0 };
        }
        const text = this.extractTextFromOutput(stdout);
        if (!text) throw new Error("Transcription failed: Whisper did not produce output file");
        return { text, language: "en" };
    }

    /** Text from lines like "[00:00:00.000 --> 00:00:02.000] Hello world". */
    private extractTextFromOutput(stdout: string): string {
        const textParts: string[] = [];
        for (const line of stdout.split("\n")) {
            const match = line.match(/\[\d+:\d+:\d+\.\d+ --> \d+:\d+:\d+\.\d+\]\s*(.+)/);
            if (match) textParts.push(match[1].trim());
        }
        return textParts.join(" ").trim();
    }
}

export const speechService = new SpeechService();
