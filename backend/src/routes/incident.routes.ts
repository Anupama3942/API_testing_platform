import { Router } from "express";

import { getById, handleIncidentError, list } from "../controllers/incident.controller";
import { authenticate } from "../middleware/auth.middleware";

const router = Router();

router.use(authenticate);

router.get("/", list);
router.get("/:id", getById);

router.use(handleIncidentError);

export default router;
