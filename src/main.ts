import Fastify from "fastify";
import cors from "@fastify/cors";

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    redact: ["req.headers.authorization", "req.headers.cookie"],
  },
});

await app.register(cors, {
  origin: process.env.CORS_ORIGIN?.split(",").map((value) => value.trim()) ?? false,
});

app.get("/health", async () => ({
  status: "ok",
  service: "super-store-api",
  version: "0.1.0",
}));

app.get("/ready", async (_request, reply) => {
  // Database readiness will be wired after PostgreSQL configuration is added.
  return reply.code(503).send({
    status: "not_ready",
    checks: { database: "not_configured" },
  });
});

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}