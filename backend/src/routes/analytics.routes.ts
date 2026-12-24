import { Router } from "express";

import { getOverview } from "../controllers/analytics.controller";
import { handleMonitorError } from "../controllers/monitor.controller";
import { authenticate } from "../middleware/auth.middleware";

const router = Router();

router.use(authenticate);

router.get("/overview", getOverview);

router.use(handleMonitorError);

export default router;
