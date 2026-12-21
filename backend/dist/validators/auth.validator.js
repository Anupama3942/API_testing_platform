"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.loginSchema = exports.registerSchema = void 0;
const zod_1 = require("zod");
exports.registerSchema = zod_1.z.object({
    name: zod_1.z
        .string()
        .trim()
        .min(2, "Name must contain at least 2 characters")
        .max(100),
    email: zod_1.z
        .string()
        .trim()
        .email("Invalid email address")
        .max(254)
        .transform((email) => email.toLowerCase()),
    password: zod_1.z
        .string()
        .min(12, "Password must contain at least 12 characters")
        .refine((password) => Buffer.byteLength(password, "utf8") <= 72, "Password must not exceed 72 bytes"),
});
exports.loginSchema = zod_1.z.object({
    email: zod_1.z
        .string()
        .trim()
        .email("Invalid email address")
        .max(254)
        .transform((email) => email.toLowerCase()),
    password: zod_1.z
        .string()
        .min(1, "Password is required")
        .refine((password) => Buffer.byteLength(password, "utf8") <= 72, "Invalid password length"),
});
