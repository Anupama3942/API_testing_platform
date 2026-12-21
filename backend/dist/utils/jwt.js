"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateAccessToken = generateAccessToken;
exports.verifyAccessToken = verifyAccessToken;
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const env_1 = require("../config/env");
const ISSUER = "api-monitoring-platform";
const AUDIENCE = "api-monitoring-users";
function generateAccessToken(userId) {
    return jsonwebtoken_1.default.sign({}, env_1.env.JWT_SECRET, {
        subject: userId,
        expiresIn: env_1.env.JWT_EXPIRES_IN,
        algorithm: "HS256",
        issuer: ISSUER,
        audience: AUDIENCE,
    });
}
function verifyAccessToken(token) {
    const decoded = jsonwebtoken_1.default.verify(token, env_1.env.JWT_SECRET, {
        algorithms: ["HS256"],
        issuer: ISSUER,
        audience: AUDIENCE,
    });
    if (typeof decoded === "string" ||
        typeof decoded.sub !== "string") {
        throw new Error("Invalid token payload");
    }
    return decoded.sub;
}
