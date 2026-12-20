"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const dotenv_1 = __importDefault(require("dotenv"));
dotenv_1.default.config();
const app = (0, express_1.default)();
const PORT = Number(process.env.PORT || 5000);
// allow frontend request
app.use((0, cors_1.default)({
    origin: "http://127.0.0.1:3000"
}));
// JSON middleware
app.use(express_1.default.json());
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
