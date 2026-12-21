"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv/config");
const app_1 = __importDefault(require("./app"));
const database_1 = __importDefault(require("./config/database"));
const PORT = Number(process.env.PORT || 5000);
async function startServer() {
    try {
        await database_1.default.$connect();
        console.log("PostgreSQL database connected");
        const server = app_1.default.listen(PORT, "127.0.0.1", () => {
            console.log(`Server running on http://127.0.0.1:${PORT}`);
        });
        const shutdown = () => {
            server.close(async () => {
                await database_1.default.$disconnect();
                process.exit(0);
            });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
    }
    catch (error) {
        console.error("Failed to start server:", error);
        await database_1.default.$disconnect();
        process.exit(1);
    }
}
void startServer();
