"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.env = void 0;
require("dotenv/config");
const zod_1 = require("zod");
const envSchema = zod_1.z.object({
    PORT: zod_1.z.coerce.number().int().min(1).max(65535).default(5000),
    DATABASE_URL: zod_1.z.string().min(1),
    JWT_SECRET: zod_1.z.string().min(64),
    JWT_EXPIRES_IN: zod_1.z.enum(["15m", "30m", "1h"]).default("1h"),
});
const result = envSchema.safeParse(process.env);
if (!result.success) {
    console.error("Invalid environment configuration:", result.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
    })));
    process.exit(1);
}
exports.env = result.data;
