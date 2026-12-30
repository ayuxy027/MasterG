import path from "path";
import { existsSync } from "fs";
import { mkdir, mkdtemp, readdir, rename, rm } from "fs/promises";

/**
 * PPT/PPTX to PDF Conversion Service
 * Uses LibreOffice (soffice) for conversion
 * 
 * Requirements:
 * - LibreOffice must be installed on the system
 * - Windows: soffice.exe in PATH or default install location
 * - Linux/Docker: libreoffice package installed
 */
export class PPTConversionService {
    private libreOfficePath: string | null | undefined;
    /** Tail of the conversion queue. */
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        libreOfficePath?: string | null,
        private readonly timeoutMs = 120_000
    ) {
        this.libreOfficePath = libreOfficePath;
    }

    private findLibreOffice(): string | null {
        const found =
            [
                "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
                "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
                "/usr/bin/soffice",
                "/usr/bin/libreoffice",
                "/usr/local/bin/soffice",
                "/Applications/LibreOffice.app/Contents/MacOS/soffice",
            ].find((candidate) => existsSync(candidate)) ??
            Bun.which("soffice") ??
            Bun.which("libreoffice");
        if (!found) console.warn("LibreOffice not found. PPT preview will use text fallback.");
        return found;
    }

    /**
     * Run soffice in its own process group: it is a launcher, so a timeout has to
     * kill its children too.
     */
    private async runLibreOffice(inputPath: string, outputDir: string): Promise<void> {
        const windows = process.platform === "win32";
        const child = Bun.spawn(
            [this.libreOfficePath!, "--headless", "--convert-to", "pdf", "--outdir", outputDir, inputPath],
            { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: !windows }
        );
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            try {
                if (windows) child.kill("SIGKILL");
                else process.kill(-child.pid, "SIGKILL");
            } catch {
                // Already gone.
            }
        }, this.timeoutMs);
        try {
            const code = await child.exited;
            if (timedOut) throw new Error(`LibreOffice timed out after ${this.timeoutMs / 1000}s`);
            if (code !== 0) throw new Error(`LibreOffice exited with code ${code}`);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Convert PPT/PPTX to `<outputDir>/<fileId>_preview.pdf`.
     * pdfPath is null when no preview could be made.
     */
    async convertAndStore(
        originalPath: string,
        fileId: string,
        outputDir: string
    ): Promise<{ pdfPath: string | null; pdfFileId: string }> {
        const pdfFileId = `${fileId}_preview`;
        if (this.libreOfficePath === undefined) this.libreOfficePath = this.findLibreOffice();
        if (!this.libreOfficePath) return { pdfPath: null, pdfFileId };

        // One at a time: a second LibreOffice on the same profile exits without converting.
        const job = this.queue.then(() => this.convert(originalPath, pdfFileId, outputDir));
        this.queue = job;
        return { pdfPath: await job, pdfFileId };
    }

    private async convert(inputPath: string, pdfFileId: string, outputDir: string): Promise<string | null> {
        let workDir: string | undefined;
        try {
            await mkdir(outputDir, { recursive: true });
            // An empty directory, so any PDF in it is this conversion's output.
            workDir = await mkdtemp(path.join(outputDir, ".convert-"));
            await this.runLibreOffice(inputPath, workDir);

            const pdf = (await readdir(workDir)).find((file) => file.endsWith(".pdf"));
            if (!pdf) throw new Error("LibreOffice produced no PDF");

            const target = path.join(outputDir, `${pdfFileId}.pdf`);
            await rename(path.join(workDir, pdf), target);
            return target;
        } catch (error: any) {
            console.error("PPT to PDF conversion failed:", error.message);
            return null;
        } finally {
            if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
    }
}

export const pptConversionService = new PPTConversionService();
