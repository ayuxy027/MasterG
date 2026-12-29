import path from "path";
import { mkdir, rm } from "fs/promises";
import { safeExtension } from "../utils/paths";
import { Handler, HttpStatusError } from "./index";

interface UploadOptions {
  field: string;
  maxBytes: number;
  allowedTypes: readonly string[];
  rejectMessage: (mimetype: string) => string;
  /** Write the upload here. Without it the file is kept in memory. */
  dir?: string;
}

/** Accept one multipart file, parsed by Bun's native FormData. */
export function uploadSingle(options: UploadOptions): Handler {
  const { field, maxBytes, allowedTypes, rejectMessage, dir } = options;
  const ready = dir ? mkdir(dir, { recursive: true }) : undefined;

  return async (req) => {
    const type = req.raw.headers.get("content-type") ?? "";
    if (!type.includes("multipart/form-data")) return;

    // Refuse oversized uploads before reading them (64 KB covers the other fields).
    const declared = Number(req.raw.headers.get("content-length") ?? 0);
    if (declared > maxBytes + 64 * 1024) {
      throw new HttpStatusError(413, "File too large");
    }

    const form = await req.raw.formData().catch(() => {
      throw new HttpStatusError(400, "Invalid form data");
    });
    req.bodyRead();
    const body: Record<string, string> = {};
    let file: File | undefined;
    for (const [key, value] of form as unknown as Iterable<[string, string | File]>) {
      if (typeof value === "string") body[key] = value;
      else if (key === field && !file) file = value;
      else throw new HttpStatusError(400, "Unexpected field");
    }
    req.body = body;
    if (!file) return;

    // Bun may append a charset to text types.
    const mimetype = file.type.split(";")[0].trim();
    if (file.size > maxBytes) throw new HttpStatusError(413, "File too large");
    if (!allowedTypes.includes(mimetype)) {
      throw new HttpStatusError(400, rejectMessage(mimetype));
    }

    const base = { fieldname: field, originalname: file.name, mimetype, size: file.size };
    if (dir) {
      await ready;
      const filename = `${crypto.randomUUID()}${safeExtension(file.name)}`;
      const target = path.join(dir, filename);
      try {
        await Bun.write(target, file);
      } catch (error) {
        // A half-written file would keep a full disk full.
        await rm(target, { force: true });
        throw error;
      }
      req.file = { ...base, filename, path: target };
    } else {
      req.file = { ...base, buffer: Buffer.from(await file.arrayBuffer()) };
    }
  };
}
