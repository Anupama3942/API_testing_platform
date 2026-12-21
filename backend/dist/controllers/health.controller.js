"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getDatabaseHealth = exports.getHealth = void 0;
const database_1 = __importDefault(require("../config/database"));
const getHealth = (req, res) => {
    res.status(200).json({
        status: "UP",
        service: "API Monitoring Platform",
        version: "0.1.0",
        timestamp: new Date().toISOString(),
    });
};
exports.getHealth = getHealth;
const getDatabaseHealth = async (req, res) => {
    const startTime = performance.now();
    try {
        await database_1.default.$queryRaw `SELECT 1`;
        const responseTime = Math.round(performance.now() - startTime);
        res.status(200).json({
            status: "UP",
            database: "PostgreSQL",
            connection: "CONNECTED",
            responseTime,
            unit: "ms",
            timestamp: new Date().toISOString(),
        });
    }
    catch (error) {
        console.error("Database health check failed:", error);
        res.status(503).json({
            status: "DOWN",
            database: "PostgreSQL",
            connection: "DISCONNECTED",
            timestamp: new Date().toISOString(),
        });
    }
};
exports.getDatabaseHealth = getDatabaseHealth;
