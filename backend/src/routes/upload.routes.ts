import { Router } from "../http";
import { uploadDocument } from "../middleware/upload.middleware";
import { uploadController } from "../controllers/upload.controller";
import { asyncHandler } from "../middleware/error.middleware";

const router = new Router();

/**
 * POST /api/upload
 * Upload and process a document
 */
router.post(
  "/",
  uploadDocument,
  asyncHandler(uploadController.uploadFile.bind(uploadController))
);

/**
 * GET /api/upload/stats
 * Get upload statistics
 */
router.get(
  "/stats",
  asyncHandler(uploadController.getStats.bind(uploadController))
);

export default router;
