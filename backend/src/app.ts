import express from "express";
import cors from "cors";

import healthRoutes from "./routes/health.routes";

const app = express();

// CORS configuration
app.use(
  cors({
    origin: "http://127.0.0.1:3000",
  })
);

// JSON middleware
app.use(express.json());

// Root endpoint
app.get("/", (req, res) => {
  res.status(200).json({
    message: "Welcome to API Monitoring Platform",
  });
});

// Health routes
app.use("/api/health", healthRoutes);

// Handle invalid routes
app.use((req, res) => {
  res.status(404).json({
    message: "Route not found",
  });
});

export default app;