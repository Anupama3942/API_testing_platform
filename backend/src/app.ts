import express from "express";
import type { ErrorRequestHandler } from "express";
import cors from "cors";

import healthRoutes from "./routes/health.routes";
import authRoutes from "./routes/auth.routes";
import analyticsRoutes from "./routes/analytics.routes";
import incidentRoutes from "./routes/incident.routes";
import monitorRoutes from "./routes/monitor.routes";
import notificationPreferenceRoutes from "./routes/notification-preference.routes";
import notificationRoutes from "./routes/notification.routes";

const app = express();

app.disable("x-powered-by");

app.use(["/api/auth", "/api/monitors", "/api/analytics", "/api/incidents", "/api/notifications", "/api/notification-preferences"], (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// CORS

app.use(
  cors({
    origin: "http://127.0.0.1:3000",
  })
);

// Authenticate monitor, analytics, incident, notification, and preference requests before parsing their bodies.
app.use("/api/monitors", monitorRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/incidents", incidentRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/notification-preferences", notificationPreferenceRoutes);

// JSON middleware

app.use(
  express.json({
    limit: "16kb",
  })
);

const handleAuthBodyError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (
    error instanceof Error && "status" in error && typeof error.status === "number" &&
    error.status >= 400 && error.status < 500
  ) {
    res.status(error.status).json({ success: false, message: "Invalid request" });
    return;
  }

  console.error("Authentication request parsing failed");
  res.status(500).json({ success: false, message: "Internal server error" });
};

app.use("/api/auth", handleAuthBodyError);

// Root endpoint

app.get("/", (req, res) => {
  res.status(200).json({
    message: "Welcome to API Monitoring Platform",
  });
});

// API routes

app.use("/api/health", healthRoutes);

app.use("/api/auth", authRoutes);

// Invalid routes

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

export default app;
