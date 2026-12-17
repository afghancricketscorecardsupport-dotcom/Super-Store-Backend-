import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const COOKIE_NAME = "super_store_session";
const decimal = (v: unknown): v is string =>
  typeof v === "string" && /^(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/.test(v);
const idem = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9._:-]{12,120}$/.test(v);

async function isOwner(request: FastifyRequest): Promise<boolean> {
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return false;
  const hash = createHash("sha256").update(token).digest("hex");
  const result = await pool.query(
    `SELECT 1 FROM owner_sessions JOIN owner_account ON owner_account.id=1
      WHERE owner_sessions.token_hash=$1 AND owner_sessions.expires_at>now()`, [hash]);
  return result.rowCount === 1;
}

export async function registerExpenseRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/expenses", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const result = await pool.query(
      `SELECT id,description,category,amount::text,payment_method,reference,notes,idempotency_key,created_at
         FROM expenses ORDER BY created_at DESC LIMIT 300`);
    return { items: result.rows };
  });

  app.post("/api/v1/expenses", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body.description !== "string" || !body.description.trim() ||
        body.description.trim().length > 240 ||
        (body.category !== undefined && (typeof body.category !== "string" || !body.category.trim() || body.category.length > 80)) ||
        !decimal(body.amount) || body.amount === "0" || !idem(body.idempotency_key) ||
        !["cash","card","bank","mobile","other"].includes(String(body.payment_method)) ||
        (body.reference !== undefined && body.reference !== null &&
          (typeof body.reference !== "string" || body.reference.length > 160)) ||
        (body.notes !== undefined && body.notes !== null &&
          (typeof body.notes !== "string" || body.notes.length > 1000))) {
      return reply.code(400).send({ error: "invalid_expense" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT id,amount::text,payment_method,description,created_at FROM expenses WHERE idempotency_key=$1",
        [body.idempotency_key]);
      if (previous.rowCount) {
        const p=previous.rows[0];
        if (p.amount !== body.amount || p.payment_method !== body.payment_method ||
            p.description !== body.description.trim()) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "idempotency_conflict" });
        }
        await client.query("COMMIT");
        return { expense: p, duplicate: true };
      }
      let sessionId: string | null = null;
      if (body.payment_method === "cash") {
        const drawer = await client.query(
          "SELECT id FROM cash_register_sessions WHERE status='open' FOR UPDATE");
        if (!drawer.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "cash_register_not_open_for_cash_expense" });
        }
        sessionId = drawer.rows[0].id as string;
      }
      const inserted = await client.query(
        `INSERT INTO expenses(description,category,amount,payment_method,reference,notes,idempotency_key)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         RETURNING id,description,category,amount::text,payment_method,reference,notes,created_at`,
        [body.description.trim(), body.category ?? "general", body.amount, body.payment_method,
          body.reference ?? null, body.notes ?? null, body.idempotency_key]);
      if (sessionId) {
        await client.query(
          `INSERT INTO cash_register_entries(session_id,entry_type,direction,amount,note,reference_type,reference_id,idempotency_key)
           VALUES($1,'expense','out',$2,$3,'expense',$4,$5)`,
          [sessionId, body.amount, body.description.trim(), inserted.rows[0].id, `expense:${body.idempotency_key}`]);
      }
      await client.query(
        "INSERT INTO audit_events(event_type,entity_type,entity_id,payload) VALUES('expense.recorded','expense',$1,$2::jsonb)",
        [inserted.rows[0].id, JSON.stringify({ amount: body.amount, payment_method: body.payment_method,
          category: body.category ?? "general" })]);
      await client.query("COMMIT");
      return reply.code(201).send({ expense: inserted.rows[0], duplicate: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "idempotency_conflict" });
      throw error;
    } finally { client.release(); }
  });
}
