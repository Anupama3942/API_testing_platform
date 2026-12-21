"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.authenticate = authenticate;
const jwt_1 = require("../utils/jwt");
function authenticate(req, res, next) {
    const authorization = req.headers.authorization;
    if (!authorization) {
        res.status(401).json({
            success: false,
            message: "Authentication required",
        });
        return;
    }
    const parts = authorization.split(" ");
    if (parts.length !== 2 ||
        parts[0].toLowerCase() !== "bearer" ||
        !parts[1]) {
        res.status(401).json({
            success: false,
            message: "Invalid authorization header",
        });
        return;
    }
    try {
        const userId = (0, jwt_1.verifyAccessToken)(parts[1]);
        res.locals.userId = userId;
        next();
    }
    catch {
        res.status(401).json({
            success: false,
            message: "Invalid or expired access token",
        });
    }
}
