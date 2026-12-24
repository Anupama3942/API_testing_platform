import { createContext, useContext } from "react";
import type {
  AnalyticsOverviewData,
  AnalyticsOverviewQuery,
  Credentials,
  IncidentDetailData,
  IncidentListData,
  IncidentListQuery,
  MonitorAnalyticsData,
  MonitorAnalyticsQuery,
  MonitorChecksQuery,
  MonitorChecksResult,
  MonitorDetail,
  MonitorFields,
  MonitorList,
  MonitorQuery,
  MonitorSummary,
  NotificationItem,
  NotificationListData,
  NotificationListQuery,
  NotificationPreferences,
  NotificationUnreadData,
  PublicUser,
  UpdateNotificationPreferencesInput,
} from "../api/contracts";

export type AuthState =
  | { status: "signed-out"; notice?: "expired" }
  | { status: "signing-in" }
  | { status: "signed-in"; profile: PublicUser; expiresAt: number };

interface AuthContextValue {
  state: AuthState;
  signIn: (credentials: Credentials, signal: AbortSignal) => Promise<void>;
  signOut: () => void;
  loadMonitors: (signal: AbortSignal) => Promise<MonitorSummary>;
  listMonitors: (query: MonitorQuery, signal: AbortSignal) => Promise<MonitorList>;
  getMonitor: (id: string, signal: AbortSignal) => Promise<MonitorDetail>;
  createMonitor: (input: MonitorFields, signal: AbortSignal) => Promise<MonitorDetail>;
  updateMonitor: (id: string, input: Partial<MonitorFields>, signal: AbortSignal) => Promise<MonitorDetail>;
  deleteMonitor: (id: string, signal: AbortSignal) => Promise<void>;
  getAnalyticsOverview: (query: AnalyticsOverviewQuery, signal: AbortSignal) => Promise<AnalyticsOverviewData>;
  getMonitorAnalytics: (id: string, query: MonitorAnalyticsQuery, signal: AbortSignal) => Promise<MonitorAnalyticsData>;
  getMonitorChecks: (id: string, query: MonitorChecksQuery, signal: AbortSignal) => Promise<MonitorChecksResult>;
  listIncidents: (query: IncidentListQuery, signal: AbortSignal) => Promise<IncidentListData>;
  getIncident: (id: string, signal: AbortSignal) => Promise<IncidentDetailData>;
  listNotifications: (query: NotificationListQuery, signal: AbortSignal) => Promise<NotificationListData>;
  getUnreadNotificationCount: (signal: AbortSignal) => Promise<NotificationUnreadData>;
  markNotificationRead: (id: string, signal: AbortSignal) => Promise<NotificationItem>;
  getNotificationPreferences: (signal: AbortSignal) => Promise<NotificationPreferences>;
  updateNotificationPreferences: (
    input: UpdateNotificationPreferencesInput,
    signal: AbortSignal,
  ) => Promise<NotificationPreferences>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const auth = useContext(AuthContext);
  if (auth === null) throw new Error("Authentication provider is missing.");
  return auth;
}
