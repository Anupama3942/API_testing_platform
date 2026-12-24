import { json, Router } from "express";

import { getChecks, getMonitorAnalytics } from "../controllers/analytics.controller";
import { create, get, handleMonitorError, list, remove, update } from "../controllers/monitor.controller";
import { authenticate } from "../middleware/auth.middleware";

const router = Router();

router.use(authenticate);

const parseMonitorBody = json({ limit: "16kb" });

router.post("/", parseMonitorBody, create);
router.get("/", list);
router.get("/:id/checks", getChecks);
router.get("/:id/analytics", getMonitorAnalytics);
router.get("/:id", get);
router.patch("/:id", parseMonitorBody, update);
router.delete("/:id", remove);

router.use(handleMonitorError);

export default router;
