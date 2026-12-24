import { BrowserRouter, Navigate, Outlet, Route, Routes } from "react-router";
import "./App.css";
import { apiOrigin } from "./api/client";
import AuthProvider from "./auth/AuthProvider";
import RequireAuth from "./auth/RequireAuth";
import { useAuth } from "./auth/auth-context";
import AppShell from "./components/AppShell";
import Brand from "./components/Brand";
import AnalyticsDashboardPage from "./features/analytics/AnalyticsDashboardPage";
import MonitorAnalyticsPage from "./features/analytics/MonitorAnalyticsPage";
import IncidentDetailPage from "./features/incidents/IncidentDetailPage";
import IncidentsPage from "./features/incidents/IncidentsPage";
import MonitorsPage from "./features/monitors/MonitorsPage";
import NotificationsPage from "./features/notifications/NotificationsPage";
import NotificationSettingsPage from "./features/notifications/NotificationSettingsPage";
import AuthPage from "./pages/AuthPage";
import DashboardPage from "./pages/DashboardPage";
import NotFoundPage from "./pages/NotFoundPage";

function HomeRedirect() {
  const { state } = useAuth();
  return <Navigate to={state.status === "signed-in" ? "/dashboard" : "/login"} replace />;
}

function SignedOutRoutes() {
  const { state } = useAuth();
  return state.status === "signed-in" ? <Navigate to="/dashboard" replace /> : <Outlet />;
}

function WorkspaceLayout() {
  const { state } = useAuth();
  return state.status === "signed-in" ? <AppShell name={state.profile.name}><Outlet /></AppShell> : null;
}

export default function App() {
  return (
    <BrowserRouter>
      {apiOrigin === null ? (
        <div className="auth-layout">
          <header className="public-header"><Brand /></header>
          <main className="auth-main">
            <section className="auth-panel">
              <h1>API setup required</h1>
              <p className="auth-caption">Set <code>VITE_API_BASE_URL</code> in your frontend environment, then restart Vite or rebuild the app.</p>
            </section>
          </main>
        </div>
      ) : (
        <AuthProvider>
          <Routes>
            <Route path="/" element={<HomeRedirect />} />
            <Route element={<SignedOutRoutes />}>
              <Route path="/login" element={<AuthPage mode="login" key="login" />} />
              <Route path="/register" element={<AuthPage mode="register" key="register" />} />
            </Route>
            <Route element={<RequireAuth />}>
              <Route element={<WorkspaceLayout />}>
                <Route path="/dashboard" element={<DashboardPage />} />
                <Route path="/monitors" element={<MonitorsPage />} />
                <Route path="/analytics" element={<AnalyticsDashboardPage />} />
                <Route path="/monitors/:id/analytics" element={<MonitorAnalyticsPage />} />
                <Route path="/incidents" element={<IncidentsPage />} />
                <Route path="/incidents/:id" element={<IncidentDetailPage />} />
                <Route path="/notifications" element={<NotificationsPage />} />
                <Route path="/settings/notifications" element={<NotificationSettingsPage />} />
              </Route>
            </Route>
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </AuthProvider>
      )}
    </BrowserRouter>
  );
}
