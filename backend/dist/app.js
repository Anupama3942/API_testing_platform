"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const health_routes_1 = __importDefault(require("./routes/health.routes"));
const auth_routes_1 = __importDefault(require("./routes/auth.routes"));
const app = (0, express_1.default)();
app.disable("x-powered-by");
// CORS
app.use((0, cors_1.default)({
    origin: "http://127.0.0.1:3000",
}));
// JSON middleware
app.use(express_1.default.json({
    limit: "16kb",
}));
// Root endpoint
app.get("/", (req, res) => {
    res.status(200).json({
        message: "Welcome to API Monitoring Platform",
    });
});
// API routes
app.use("/api/health", health_routes_1.default);
app.use("/api/auth", auth_routes_1.default);
// Invalid routes
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Route not found",
    });
});
exports.default = app;
