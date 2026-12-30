import { Router } from "../http";
import { stitchController as stitch } from "../controllers/stitch.controller";

const router = new Router();

router.get("/status", (req, res) => stitch.getStatus(req, res));
router.get("/status/nllb", (req, res) => stitch.getTranslationStatus(req, res));
router.post("/warm", (req, res) => stitch.warm(req, res));

router.post("/generate", (req, res) => stitch.generateContent(req, res));
router.post("/refine", (req, res) => stitch.refineContent(req, res));
router.post("/translate", (req, res) => stitch.translateContent(req, res));

router.get("/sessions/:userId", (req, res) => stitch.getAllSessions(req, res));
router.get("/sessions/:userId/:sessionId", (req, res) => stitch.getSession(req, res));
router.post("/sessions/:userId/:sessionId", (req, res) => stitch.saveSession(req, res));
router.delete("/sessions/:userId/:sessionId", (req, res) => stitch.deleteSession(req, res));
router.patch("/sessions/:userId/:sessionId/name", (req, res) => stitch.updateSessionName(req, res));

export default router;
