import path from "path";
import env from "../config/env";
import { SUPPORTED_FILE_TYPES } from "../config/constants";
import { uploadSingle } from "../http/upload";

/** Document upload, written to UPLOAD_DIR until it has been processed. */
export const uploadDocument = uploadSingle({
  field: "file",
  maxBytes: env.MAX_FILE_SIZE,
  allowedTypes: Object.values(SUPPORTED_FILE_TYPES),
  rejectMessage: () =>
    "Invalid file type. Supported: PDF, TXT, DOC, DOCX, PPT, PPTX, and images (JPG, PNG, GIF, WebP)",
  dir: path.resolve(env.UPLOAD_DIR),
});
