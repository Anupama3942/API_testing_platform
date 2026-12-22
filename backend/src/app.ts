import express from "express";
import cors from "cors";

import healthRoutes from "./routes/health.routes";
import authRoutes from "./routes/auth.routes";
import monitorRoutes from "./routes/monitor.routes";

const app = express();

app.disable("x-powered-by");

// CORS

app.use(
  cors({
    origin: "http://127.0.0.1:3000",
  })
);

// Authenticate monitor requests before parsing their bodies.
app.use("/api/monitors", monitorRoutes);

// JSON middleware

app.use(
  express.json({
    limit: "16kb",
  })
);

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
