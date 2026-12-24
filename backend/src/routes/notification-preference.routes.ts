import express, { Router } from "express";

import {
  get,
  handleNotificationPreferenceError,
  update,
} from "../controllers/notification-preference.controller";
import { authenticate } from "../middleware/auth.middleware";

const router = Router();

router.use(authenticate);

router.get("/", get);
router.patch("/", express.json({ limit: "4kb" }), update);

router.use(handleNotificationPreferenceError);

export default router;
