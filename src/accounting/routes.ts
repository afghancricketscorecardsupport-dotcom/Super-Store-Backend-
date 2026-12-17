import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const COOKIE_NAME = "super_store_session";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);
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

type JournalLine = { account_id: string; debit: string; credit: string; description?: string };

export async function registerAccountingRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/accounting/accounts", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const result = await pool.query(
      `SELECT id,code,name,account_type,normal_balance,is_system,is_active
         FROM chart_of_accounts WHERE is_active=true ORDER BY code`);
    return { items: result.rows };
  });

  app.get("/api/v1/accounting/journals", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const query = request.query as { from?: string; to?: string; limit?: string };
    const validDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
    if ((query.from && !validDate(query.from)) || (query.to && !validDate(query.to))) {
      return reply.code(400).send({ error: "invalid_date_filter" });
    }
    const limit = query.limit && /^\d{1,3}$/.test(query.limit) ? Math.min(Number(query.limit), 200) : 100;
    const result = await pool.query(
      `SELECT je.id,je.entry_number,je.entry_date,je.description,je.source_type,je.source_id,
              je.reversed_entry_id,je.created_at,
              COALESCE(json_agg(json_build_object('account_id',a.id,'account_code',a.code,
                'account_name',a.name,'debit',jl.debit::text,'credit',jl.credit::text,
                'description',jl.description) ORDER BY a.code)
                FILTER (WHERE jl.id IS NOT NULL),'[]'::json) AS lines
         FROM journal_entries je LEFT JOIN journal_lines jl ON jl.journal_entry_id=je.id
         LEFT JOIN chart_of_accounts a ON a.id=jl.account_id
        WHERE ($1::date IS NULL OR je.entry_date >= $1::date)
          AND ($2::date IS NULL OR je.entry_date <= $2::date)
        GROUP BY je.id ORDER BY je.entry_date DESC,je.entry_number DESC LIMIT $3`,
      [query.from ?? null, query.to ?? null, limit]);
    return { items: result.rows };
  });

  app.get("/api/v1/accounting/trial-balance", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const query = request.query as { as_of?: string };
    if (query.as_of && !/^\d{4}-\d{2}-\d{2}$/.test(query.as_of)) {
      return reply.code(400).send({ error: "invalid_as_of_date" });
    }
    const result = await pool.query(
      `SELECT a.id,a.code,a.name,a.account_type,a.normal_balance,
              COALESCE(SUM(jl.debit),0)::numeric(20,4)::text AS total_debit,
              COALESCE(SUM(jl.credit),0)::numeric(20,4)::text AS total_credit,
              CASE WHEN a.normal_balance='debit'
                THEN (COALESCE(SUM(jl.debit),0)-COALESCE(SUM(jl.credit),0))
                ELSE (COALESCE(SUM(jl.credit),0)-COALESCE(SUM(jl.debit),0)) END
                ::numeric(20,4)::text AS balance
         FROM chart_of_accounts a
         LEFT JOIN journal_lines jl ON jl.account_id=a.id
          AND EXISTS (SELECT 1 FROM journal_entries je
                       WHERE je.id=jl.journal_entry_id
                         AND ($1::date IS NULL OR je.entry_date <= $1::date))
        WHERE a.is_active=true
        GROUP BY a.id ORDER BY a.code`,
      [query.as_of ?? null]);
    const totals = await pool.query(
      `SELECT COALESCE(SUM(jl.debit),0)::numeric(20,4)::text AS debit,
              COALESCE(SUM(jl.credit),0)::numeric(20,4)::text AS credit
         FROM journal_lines jl JOIN journal_entries je ON je.id=jl.journal_entry_id
        WHERE ($1::date IS NULL OR je.entry_date <= $1::date)`,
      [query.as_of ?? null]);
    return { as_of: query.as_of ?? null, accounts: result.rows, totals: totals.rows[0] };
  });

  app.post("/api/v1/accounting/journals", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body.description !== "string" || !body.description.trim() ||
        body.description.trim().length > 500 || !idem(body.idempotency_key) ||
        (body.entry_date !== undefined && (typeof body.entry_date !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(body.entry_date))) ||
        !Array.isArray(body.lines) || body.lines.length < 2 || body.lines.length > 100) {
      return reply.code(400).send({ error: "invalid_journal_entry" });
    }
    const lines = body.lines as JournalLine[];
    if (!lines.every((line) => line && uuid(line.account_id) && decimal(line.debit) &&
        decimal(line.credit) && ((line.debit !== "0" && line.credit === "0") ||
        (line.credit !== "0" && line.debit === "0")) &&
        (line.description === undefined || (typeof line.description === "string" && line.description.length <= 500)))) {
      return reply.code(400).send({ error: "invalid_journal_lines" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT id,entry_number,entry_date,description FROM journal_entries WHERE idempotency_key=$1",
        [body.idempotency_key]);
      if (previous.rowCount) {
        const entry = previous.rows[0];
        const priorLines = await client.query(
          "SELECT account_id,debit::text,credit::text,description FROM journal_lines WHERE journal_entry_id=$1 ORDER BY account_id",
          [entry.id]);
        const requested = [...lines].map((l) => ({account_id:l.account_id,debit:l.debit,credit:l.credit,description:l.description ?? null}))
          .sort((a,b) => a.account_id.localeCompare(b.account_id));
        const existing = priorLines.rows.map((l) => ({account_id:l.account_id,debit:l.debit,credit:l.credit,description:l.description}))
          .sort((a,b) => a.account_id.localeCompare(b.account_id));
        if (entry.description !== body.description.trim() || JSON.stringify(requested) !== JSON.stringify(existing)) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "idempotency_conflict" });
        }
        await client.query("COMMIT");
        return { journal: entry, duplicate: true };
      }
      const accountIds = [...new Set(lines.map((l) => l.account_id))];
      const accounts = await client.query(
        "SELECT id FROM chart_of_accounts WHERE id=ANY($1::uuid[]) AND is_active=true FOR SHARE",
        [accountIds]);
      if (accounts.rowCount !== accountIds.length) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "account_not_found_or_inactive" });
      }
      const totals = await client.query(
        "SELECT SUM(x.debit::numeric)::numeric(20,4)::text AS debit,SUM(x.credit::numeric)::numeric(20,4)::text AS credit FROM jsonb_to_recordset($1::jsonb) AS x(debit text,credit text)",
        [JSON.stringify(lines)]);
      if (totals.rows[0].debit !== totals.rows[0].credit || totals.rows[0].debit === "0.0000") {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "journal_not_balanced" });
      }
      const inserted = await client.query(
        `INSERT INTO journal_entries(entry_date,description,source_type,idempotency_key)
         VALUES(COALESCE($1::date,CURRENT_DATE),$2,'manual',$3)
         RETURNING id,entry_number,entry_date,description,source_type,created_at`,
        [body.entry_date ?? null, body.description.trim(), body.idempotency_key]);
      for (const line of lines) {
        await client.query(
          "INSERT INTO journal_lines(journal_entry_id,account_id,description,debit,credit) VALUES($1,$2,$3,$4,$5)",
          [inserted.rows[0].id,line.account_id,line.description ?? null,line.debit,line.credit]);
      }
      await client.query(
        "INSERT INTO audit_events(event_type,entity_type,entity_id,payload) VALUES('accounting.journal.posted','journal_entry',$1,$2::jsonb)",
        [inserted.rows[0].id,JSON.stringify({line_count:lines.length,total:totals.rows[0].debit,source_type:"manual"})]);
      await client.query("COMMIT");
      return reply.code(201).send({ journal: inserted.rows[0], duplicate: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "idempotency_conflict" });
      throw error;
    } finally {
      client.release();
    }
  });

  app.post("/api/v1/accounting/journals/:id/reverse", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown> | null;
    if (!uuid(id) || !body || !idem(body.idempotency_key) ||
        (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 500))) {
      return reply.code(400).send({ error: "invalid_reversal" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const original = await client.query("SELECT id,description,entry_date FROM journal_entries WHERE id=$1 FOR SHARE",[id]);
      if (!original.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "journal_not_found" });
      }
      const duplicate = await client.query("SELECT id,entry_number,reversed_entry_id FROM journal_entries WHERE idempotency_key=$1",[body.idempotency_key]);
      if (duplicate.rowCount) {
        if (duplicate.rows[0].reversed_entry_id !== id) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "idempotency_conflict" });
        }
        await client.query("COMMIT");
        return { journal: duplicate.rows[0], duplicate: true };
      }
      const already = await client.query("SELECT id FROM journal_entries WHERE reversed_entry_id=$1",[id]);
      if (already.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "journal_already_reversed" });
      }
      const reversal = await client.query(
        `INSERT INTO journal_entries(entry_date,description,source_type,idempotency_key,reversed_entry_id)
         VALUES(CURRENT_DATE,$2,'reversal',$3,$1) RETURNING id,entry_number,entry_date,description,source_type,reversed_entry_id`,
        [id,body.description ?? `Reversal of journal #${id}`,body.idempotency_key]);
      await client.query(
        `INSERT INTO journal_lines(journal_entry_id,account_id,description,debit,credit)
         SELECT $1,account_id,'Reversal',credit,debit FROM journal_lines WHERE journal_entry_id=$2`,
        [reversal.rows[0].id,id]);
      await client.query(
        "INSERT INTO audit_events(event_type,entity_type,entity_id,payload) VALUES('accounting.journal.reversed','journal_entry',$1,$2::jsonb)",
        [reversal.rows[0].id,JSON.stringify({reversed_entry_id:id})]);
      await client.query("COMMIT");
      return reply.code(201).send({ journal: reversal.rows[0], duplicate: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "journal_already_reversed_or_idempotency_conflict" });
      throw error;
    } finally {
      client.release();
    }
  });
}
