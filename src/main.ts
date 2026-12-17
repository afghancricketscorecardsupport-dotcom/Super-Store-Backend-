import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import { pool } from "./db/pool.js";
import { registerAuthRoutes } from "./auth/routes.js";
import { registerInventoryRoutes } from "./inventory/routes.js";
import { registerBusinessRoutes } from "./business/routes.js";
import { registerSalesRoutes } from "./sales/routes.js";
import { registerReturnsRoutes } from "./sales/returns.js";
import { registerCashRegisterRoutes } from "./cash-register/routes.js";
import { registerExpenseRoutes } from "./expenses/routes.js";
import { registerAccountingRoutes } from "./accounting/routes.js";
import { registerReportRoutes } from "./reports/routes.js";

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    redact: ["req.headers.authorization", "req.headers.cookie"],
  },
});

await app.register(cors, {
  origin: process.env.CORS_ORIGIN?.split(",").map((value) => value.trim()) ?? false,
  credentials: true,
});
await app.register(cookie);
await app.register(rateLimit, { global: false });
await registerAuthRoutes(app);
await registerInventoryRoutes(app);
await registerBusinessRoutes(app);
await registerSalesRoutes(app);
await registerReturnsRoutes(app);
await registerCashRegisterRoutes(app);
await registerExpenseRoutes(app);
await registerAccountingRoutes(app);
await registerReportRoutes(app);

app.get("/health", async () => ({
  status: "ok",
  service: "super-store-api",
  version: "0.3.0",
}));

app.get("/ready", async (_request, reply) => {
  try {
    await pool.query("SELECT 1");
    return { status: "ready", checks: { database: "available" } };
  } catch (error) {
    app.log.error({ err: error }, "Database readiness check failed");
    return reply.code(503).send({
      status: "not_ready",
      checks: { database: "unavailable" },
    });
  }
});

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "Shutting down");
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
