import "dotenv/config";

import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const randomPassword = randomBytes(32).toString("hex");

  const passwordHash = await bcrypt.hash(
    randomPassword,
    12
  );

  const user = await prisma.user.upsert({
    where: {
      email: "demo@example.test",
    },
    update: {},
    create: {
      name: "Demo User",
      email: "demo@example.test",
      passwordHash,
    },
  });

  const existingMonitor = await prisma.monitor.findFirst({
    where: {
      userId: user.id,
      name: "Local Health API",
    },
  });

  if (existingMonitor) {
    console.log("Demo monitor already exists");
    return;
  }

  const monitor = await prisma.monitor.create({
    data: {
      userId: user.id,
      name: "Local Health API",
      url: "http://127.0.0.1:5000/api/health",
      method: "GET",
      interval: 60,
      timeout: 5000,
      expectedStatus: 200,
      status: "UP",
      isActive: false,
    },
  });

  await prisma.monitorCheck.create({
    data: {
      monitorId: monitor.id,
      status: "UP",
      statusCode: 200,
      responseTime: 120,
    },
  });

  console.log("Demo data created successfully");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });