import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { useAuth } from "../auth/auth-context";
import Icon from "./Icon";
import "../features/notifications/notifications.css";

export const NOTIFICATIONS_UPDATED_EVENT = "nextro:notifications-updated";

export default function NotificationBell() {
  const { getUnreadNotificationCount } = useAuth();
  const { pathname } = useLocation();
  const [unreadCount, setUnreadCount] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    const onUpdated = () => setRefreshTick((tick) => tick + 1);
    window.addEventListener(NOTIFICATIONS_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(NOTIFICATIONS_UPDATED_EVENT, onUpdated);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    getUnreadNotificationCount(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setUnreadCount(data.unreadCount);
        }
      })
      .catch(() => {
        // Non-blocking header indicator; 401 expiry is still handled centrally by protectedRequest.
      });
    return () => controller.abort();
  }, [getUnreadNotificationCount, pathname, refreshTick]);

  const label = unreadCount > 0
    ? `Notifications, ${unreadCount} unread`
    : "Notifications";

  return (
    <Link
      to="/notifications"
      className="notification-bell"
      aria-label={label}
      title={label}
    >
      <Icon name="bell" />
      {unreadCount > 0 && (
        <span className="notification-badge" aria-hidden="true">
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      )}
    </Link>
  );
}
