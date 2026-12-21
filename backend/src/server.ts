import "dotenv/config";

import app from "./app";
import prisma from "./config/database";

const PORT = Number(process.env.PORT || 5000);

async function startServer(): Promise<void> {
  try {
    await prisma.$connect();

    console.log("PostgreSQL database connected");

    const server = app.listen(
      PORT,
      "127.0.0.1",
      () => {
        console.log(
          `Server running on http://127.0.0.1:${PORT}`
        );
      }
    );

    const shutdown = () => {
      server.close(async () => {
        await prisma.$disconnect();
        process.exit(0);
      });
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    console.error("Failed to start server:", error);

    await prisma.$disconnect();

    process.exit(1);
  }
}

void startServer();