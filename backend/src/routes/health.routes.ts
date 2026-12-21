import { Router } from "express";

import {
  getHealth,
  getDatabaseHealth,
} from "../controllers/health.controller";

const router = Router();

router.get("/", getHealth);

router.get("/database", getDatabaseHealth);

export default router;