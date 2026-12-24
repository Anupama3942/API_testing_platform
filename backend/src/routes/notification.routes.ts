import { Router } from "express";

import {
  handleNotificationError,
  list,
  markRead,
  unreadCount,
} from "../controllers/notification.controller";
import { authenticate } from "../middleware/auth.middleware";

const router = Router();

router.use(authenticate);

router.get("/", list);
router.get("/unread-count", unreadCount);
router.patch("/:id/read", markRead);

router.use(handleNotificationError);

export default router;
