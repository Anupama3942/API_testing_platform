"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.register = register;
exports.login = login;
exports.me = me;
const auth_validator_1 = require("../validators/auth.validator");
const auth_service_1 = require("../services/auth.service");
function handleError(error, res) {
    if (error instanceof auth_service_1.AuthError) {
        res.status(error.statusCode).json({
            success: false,
            message: error.message,
        });
        return;
    }
    console.error("Authentication operation failed");
    res.status(500).json({
        success: false,
        message: "Internal server error",
    });
}
// POST /api/auth/register
async function register(req, res) {
    const result = auth_validator_1.registerSchema.safeParse(req.body);
    if (!result.success) {
        res.status(400).json({
            success: false,
            message: "Validation failed",
            errors: result.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
            })),
        });
        return;
    }
    try {
        const user = await (0, auth_service_1.registerUser)(result.data);
        res.status(201).json({
            success: true,
            message: "User registered successfully",
            data: user,
        });
    }
    catch (error) {
        handleError(error, res);
    }
}
// POST /api/auth/login
async function login(req, res) {
    const result = auth_validator_1.loginSchema.safeParse(req.body);
    if (!result.success) {
        res.status(400).json({
            success: false,
            message: "Invalid login data",
        });
        return;
    }
    try {
        const data = await (0, auth_service_1.loginUser)(result.data);
        res.status(200).json({
            success: true,
            message: "Login successful",
            data,
        });
    }
    catch (error) {
        handleError(error, res);
    }
}
// GET /api/auth/me
async function me(req, res) {
    const userId = res.locals.userId;
    if (typeof userId !== "string") {
        res.status(401).json({
            success: false,
            message: "Authentication required",
        });
        return;
    }
    try {
        const user = await (0, auth_service_1.getUserProfile)(userId);
        res.status(200).json({
            success: true,
            data: user,
        });
    }
    catch (error) {
        handleError(error, res);
    }
}
