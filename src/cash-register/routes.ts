import { createHash, randomUUID } from "node:crypto";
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

const totalsSql = `
  SELECT COALESCE(SUM(CASE WHEN entry_type<>'opening_float' AND direction='in' THEN amount ELSE 0 END),0)::numeric(20,4)::text AS cash_in,
         COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0)::numeric(20,4)::text AS cash_out
    FROM cash_register_entries WHERE session_id=$1`;

export async function registerCashRegisterRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/cash-register/current", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const result = await pool.query(
      `SELECT s.id, s.opening_amount::text, s.opened_at, s.opening_note,
              t.cash_in, t.cash_out,
              (s.opening_amount::numeric+t.cash_in::numeric-t.cash_out::numeric)::numeric(20,4)::text AS expected_cash
         FROM cash_register_sessions s
         CROSS JOIN LATERAL (
           SELECT COALESCE(SUM(CASE WHEN entry_type<>'opening_float' AND direction='in' THEN amount ELSE 0 END),0)::numeric(20,4)::text AS cash_in,
                  COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0)::numeric(20,4)::text AS cash_out
             FROM cash_register_entries WHERE session_id=s.id
         ) t
        WHERE s.status='open' LIMIT 1`);
    return { session: result.rows[0] ?? null };
  });

  app.get("/api/v1/cash-register/sessions", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const result = await pool.query(
      `SELECT s.id, s.status, s.opening_amount::text, s.closing_amount::text,
              s.expected_amount::text, s.difference::text, s.opened_at, s.closed_at,
              COALESCE(t.cash_in,0)::numeric(20,4)::text AS cash_in,
              COALESCE(t.cash_out,0)::numeric(20,4)::text AS cash_out
         FROM cash_register_sessions s
         LEFT JOIN LATERAL (
           SELECT SUM(CASE WHEN entry_type<>'opening_float' AND direction='in' THEN amount ELSE 0 END) AS cash_in,
                  SUM(CASE WHEN direction='out' THEN amount ELSE 0 END) AS cash_out
             FROM cash_register_entries WHERE session_id=s.id
         ) t ON true
        ORDER BY s.opened_at DESC LIMIT 100`);
    return { items: result.rows };
  });

  app.get("/api/v1/cash-register/sessions/:id/entries", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const { id } = request.params as { id: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).send({ error: "invalid_session_id" });
    const result = await pool.query(
      `SELECT id, entry_type, direction, amount::text, note, reference_type, reference_id,
              idempotency_key, created_at
         FROM cash_register_entries WHERE session_id=$1 ORDER BY created_at,id`, [id]);
    return { items: result.rows };
  });

  app.post("/api/v1/cash-register/open", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || !decimal(body.opening_amount) || !idem(body.idempotency_key) ||
        (body.note !== undefined && body.note !== null &&
          (typeof body.note !== "string" || body.note.length > 500))) {
      return reply.code(400).send({ error: "invalid_opening" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(734921002)");
      const previous = await client.query(
        "SELECT id,status,opening_amount::text,opened_at FROM cash_register_sessions WHERE open_idempotency_key=$1",
        [body.idempotency_key]);
      if (previous.rowCount) {
        await client.query("COMMIT");
        return { session: previous.rows[0], duplicate: true };
      }
      const open = await client.query("SELECT id FROM cash_register_sessions WHERE status='open' FOR UPDATE");
      if (open.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "cash_register_already_open" });
      }
      const sessionId = randomUUID();
      const created = await client.query(
        `INSERT INTO cash_register_sessions(id,opening_amount,opening_note,open_idempotency_key)
         VALUES($1,$2,$3,$4) RETURNING id,status,opening_amount::text,opened_at`,
        [sessionId, body.opening_amount, body.note ?? null, body.idempotency_key]);
      await client.query(
        `INSERT INTO cash_register_entries(session_id,entry_type,direction,amount,note,idempotency_key)
         VALUES($1,'opening_float','in',$2,$3,$4)`,
        [sessionId, body.opening_amount, body.note ?? "Opening float", `open:${body.idempotency_key}`]);
      await client.query(
        "INSERT INTO audit_events(event_type,entity_type,entity_id,payload) VALUES('cash_register.opened','cash_register_session',$1,$2::jsonb)",
        [sessionId, JSON.stringify({ opening_amount: body.opening_amount })]);
      await client.query("COMMIT");
      return reply.code(201).send({ session: created.rows[0], duplicate: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "idempotency_conflict" });
      throw error;
    } finally { client.release(); }
  });

  app.post("/api/v1/cash-register/entries", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || !["cash_in","cash_out"].includes(String(body.entry_type)) ||
        !decimal(body.amount) || body.amount === "0" || !idem(body.idempotency_key) ||
        (body.note !== undefined && body.note !== null &&
          (typeof body.note !== "string" || body.note.length > 500))) {
      return reply.code(400).send({ error: "invalid_cash_entry" });
    }
    const direction = body.entry_type === "cash_in" ? "in" : "out";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const session = await client.query("SELECT id FROM cash_register_sessions WHERE status='open' FOR UPDATE");
      if (!session.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "cash_register_not_open" });
      }
      const previous = await client.query(
        "SELECT id,session_id,entry_type,amount::text FROM cash_register_entries WHERE idempotency_key=$1",
        [body.idempotency_key]);
      if (previous.rowCount) {
        if (previous.rows[0].session_id !== session.rows[0].id ||
            previous.rows[0].entry_type !== body.entry_type ||
            previous.rows[0].amount !== body.amount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "idempotency_conflict" });
        }
        await client.query("COMMIT");
        return { entry: previous.rows[0], duplicate: true };
      }
      const result = await client.query(
        `INSERT INTO cash_register_entries(session_id,entry_type,direction,amount,note,idempotency_key)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING id,session_id,entry_type,direction,amount::text,note,created_at`,
        [session.rows[0].id, body.entry_type, direction, body.amount, body.note ?? null, body.idempotency_key]);
      await client.query(
        "INSERT INTO audit_events(event_type,entity_type,entity_id,payload) VALUES($1,'cash_register_session',$2,$3::jsonb)",
        [`cash_register.${body.entry_type}`, session.rows[0].id, JSON.stringify({ amount: body.amount, note: body.note ?? null })]);
      await client.query("COMMIT");
      return reply.code(201).send({ entry: result.rows[0], duplicate: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "idempotency_conflict" });
      throw error;
    } finally { client.release(); }
  });

  app.post("/api/v1/cash-register/close", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || !decimal(body.closing_amount) || !idem(body.idempotency_key) ||
        (body.note !== undefined && body.note !== null &&
          (typeof body.note !== "string" || body.note.length > 500))) {
      return reply.code(400).send({ error: "invalid_closing" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT id,status,closing_amount::text,expected_amount::text,difference::text,closed_at FROM cash_register_sessions WHERE close_idempotency_key=$1",
        [body.idempotency_key]);
      if (previous.rowCount) {
        await client.query("COMMIT");
        return { session: previous.rows[0], duplicate: true };
      }
      const session = await client.query(
        "SELECT id,opening_amount::text FROM cash_register_sessions WHERE status='open' FOR UPDATE");
      if (!session.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "cash_register_not_open" });
      }
      const sums = await client.query(totalsSql, [session.rows[0].id]);
      const expected = await client.query(
        "SELECT ($1::numeric+$2::numeric-$3::numeric)::numeric(20,4)::text AS amount",
        [session.rows[0].opening_amount, sums.rows[0].cash_in, sums.rows[0].cash_out]);
      const diff = await client.query(
        "SELECT ($1::numeric-$2::numeric)::numeric(20,4)::text AS amount",
        [body.closing_amount, expected.rows[0].amount]);
      const closed = await client.query(
        `UPDATE cash_register_sessions
            SET status='closed',closing_amount=$2,expected_amount=$3,difference=$4,
                closing_note=$5,close_idempotency_key=$6,closed_at=now()
          WHERE id=$1
          RETURNING id,status,opening_amount::text,closing_amount::text,expected_amount::text,
                    difference::text,opened_at,closed_at`,
        [session.rows[0].id, body.closing_amount, expected.rows[0].amount, diff.rows[0].amount,
         body.note ?? null, body.idempotency_key]);
      await client.query(
        "INSERT INTO audit_events(event_type,entity_type,entity_id,payload) VALUES('cash_register.closed','cash_register_session',$1,$2::jsonb)",
        [session.rows[0].id, JSON.stringify({ closing_amount: body.closing_amount,
          expected_amount: expected.rows[0].amount, difference: diff.rows[0].amount })]);
      await client.query("COMMIT");
      return { session: closed.rows[0], duplicate: false };
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "idempotency_conflict" });
      throw error;
    } finally { client.release(); }
  });
}
