
import express from "express";
import cors from "cors";
import dotenv from "dotenv";

dotenv.config();

const app = express();

const PORT = Number(process.env.PORT || 5000);

// allow frontend request
app.use(
  cors({
    origin: "http://127.0.0.1:3000"
  })
);

// JSON middleware
app.use(express.json());

// Root endpoint
app.get("/", (req, res) => {
  res.json({
    message: "Welcome to API Monitoring Platform"
  });
});

//Health check endpoint
app.get("/api/health", (req, res) => {
  res.status(200).json({
    status: "UP",
    service: "API Monitoring Platform",
    version: "0.1.0",
    timestamp: new Date().toISOString()
  });
});

app.use((req, res) => {
  res.status(404).json({
    message: "Route not found"
  });
});


//start the server
app.listen(PORT, "127.0.0.1", () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
