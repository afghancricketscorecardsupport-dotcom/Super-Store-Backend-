import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import { pool } from "./db/pool.js";
import { registerAuthRoutes } from "./auth/routes.js";
import { registerOrganizationRoutes } from "./organizations/routes.js";
import { registerInventoryRoutes } from "./inventory/routes.js";
import { registerBusinessRoutes } from "./business/routes.js";
import { registerSalesRoutes } from "./sales/routes.js";
import { registerReturnsRoutes } from "./sales/returns.js";
import { registerCashRegisterRoutes } from "./cash-register/routes.js";
import { registerExpenseRoutes } from "./expenses/routes.js";
import { registerAccountingRoutes } from "./accounting/routes.js";
import { registerReportRoutes } from "./reports/routes.js";

const configuredOrigins = (process.env.CORS_ORIGIN ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const allowedOrigins = new Set(configuredOrigins.map((value) => {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error(`Invalid CORS_ORIGIN entry: ${value}`); }
  if (parsed.origin !== value || !["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`CORS_ORIGIN entries must be exact http(s) origins without paths: ${value}`);
  }
  return parsed.origin;
}));

if (process.env.NODE_ENV === "production") {
  if (allowedOrigins.size === 0) throw new Error("CORS_ORIGIN must contain the exact Dashboard origin in production.");
  if (allowedOrigins.has("*")) throw new Error("Wildcard CORS origins are not allowed in production.");
}

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    redact: ["req.headers.authorization", "req.headers.cookie", "req.headers.x-owner-setup-secret"],
  },
});

await app.register(cors, {
  origin: [...allowedOrigins],
  credentials: true,
});
await app.register(cookie);
await app.register(rateLimit, { global: false });

// Browser-origin validation protects cookie-authenticated mutations against CSRF.
// Non-browser clients without an Origin header remain usable; browser requests with
// an Origin must match the explicit CORS allowlist.
app.addHook("onRequest", async (request, reply) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;
  const origin = request.headers.origin;
  if (origin && !allowedOrigins.has(origin)) {
    return reply.code(403).send({ error: "origin_not_allowed" });
  }
});

await registerAuthRoutes(app);
// Organization identity endpoints are intentionally separate from legacy owner auth.
// Tenant business-data routes remain disabled until every query is tenant-scoped and RLS-tested.
await registerOrganizationRoutes(app);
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
