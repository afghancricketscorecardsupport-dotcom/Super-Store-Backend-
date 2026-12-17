import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const COOKIE_NAME = "super_store_session";
async function isOwner(request: FastifyRequest): Promise<boolean> {
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return false;
  const hash = createHash("sha256").update(token).digest("hex");
  const result = await pool.query(
    `SELECT 1 FROM owner_sessions JOIN owner_account ON owner_account.id = 1
      WHERE owner_sessions.token_hash = $1 AND owner_sessions.expires_at > now()`,
    [hash],
  );
  return result.rowCount === 1;
}
const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);
const decimal = (value: unknown): value is string =>
  typeof value === "string" && /^(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/.test(value);
const idem = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9._:-]{12,120}$/.test(value);

async function postPurchaseJournal(client: import("pg").PoolClient, purchaseId: string, amount: string, key: string): Promise<void> {
  if (amount === "0") return;
  const old = await client.query("SELECT source_id FROM journal_entries WHERE idempotency_key=$1", [key]);
  if (old.rowCount) { if (old.rows[0].source_id !== purchaseId) throw new Error("purchase_journal_conflict"); return; }
  const result = await client.query("SELECT code,id FROM chart_of_accounts WHERE code=ANY($1::text[]) AND is_active=true", [["1200","2000"]]);
  const ids = new Map<string,string>(result.rows.map((r: {code:string;id:string}) => [r.code,r.id]));
  if (!ids.has("1200") || !ids.has("2000")) throw new Error("accounting_accounts_not_seeded");
  const entry = await client.query("INSERT INTO journal_entries(description,source_type,source_id,idempotency_key) VALUES($1,'purchase',$2,$3) RETURNING id", ["Purchase " + purchaseId,purchaseId,key]);
  await client.query("INSERT INTO journal_lines(journal_entry_id,account_id,description,debit,credit) VALUES($1,$2,'Inventory received',$3,0),($1,$4,'Supplier payable',0,$3)", [entry.rows[0].id,ids.get("1200"),amount,ids.get("2000")]);
}

export async function registerBusinessRoutes(app: FastifyInstance): Promise<void> {
  for (const table of ["customers", "suppliers"] as const) {
    const routeName = table;
    app.get(`/api/v1/${routeName}`, async (request, reply) => {
      if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
      const result = await pool.query(`SELECT id, name, phone, notes, created_at FROM ${table} ORDER BY created_at DESC LIMIT 300`);
      return { items: result.rows };
    });
    app.post(`/api/v1/${routeName}`, async (request, reply) => {
      if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
      const body = request.body as Record<string, unknown> | null;
      if (!body || typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 180 ||
          (body.phone !== undefined && body.phone !== null && typeof body.phone !== "string") ||
          (body.notes !== undefined && body.notes !== null && typeof body.notes !== "string")) {
        return reply.code(400).send({ error: `invalid_${routeName.slice(0,-1)}` });
      }
      const result = await pool.query(
        `INSERT INTO ${table}(name, phone, notes) VALUES ($1,$2,$3)
         RETURNING id, name, phone, notes, created_at`,
        [body.name.trim(), body.phone ?? null, body.notes ?? null],
      );
      return reply.code(201).send({ [routeName.slice(0,-1)]: result.rows[0] });
    });
  }

  app.get("/api/v1/purchases", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const result = await pool.query(
      `SELECT p.id, p.invoice_number, p.subtotal::text, p.status, p.created_at,
              s.id AS supplier_id, s.name AS supplier_name
         FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id
        ORDER BY p.created_at DESC LIMIT 200`,
    );
    return { items: result.rows };
  });

  app.post("/api/v1/purchases", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || (body.supplier_id !== undefined && body.supplier_id !== null && !uuid(body.supplier_id)) ||
        (body.invoice_number !== undefined && body.invoice_number !== null &&
          (typeof body.invoice_number !== "string" || body.invoice_number.length > 100)) ||
        (body.notes !== undefined && body.notes !== null && (typeof body.notes !== "string" || body.notes.length > 1000)) ||
        !idem(body.idempotency_key) || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
      return reply.code(400).send({ error: "invalid_purchase" });
    }
    const items = body.items as Array<Record<string, unknown>>;
    if (!items.every((item) => item && uuid(item.product_id) && decimal(item.quantity) &&
        item.quantity !== "0" && decimal(item.unit_cost)) ||
        new Set(items.map((item) => item.product_id)).size !== items.length) {
      return reply.code(400).send({ error: "invalid_purchase_items" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT id, subtotal::text, status, created_at FROM purchases WHERE idempotency_key = $1",
        [body.idempotency_key],
      );
      if (previous.rowCount) {
        await client.query("COMMIT");
        return { purchase: previous.rows[0], duplicate: true };
      }
      if (body.supplier_id) {
        const supplier = await client.query("SELECT id FROM suppliers WHERE id = $1 FOR SHARE", [body.supplier_id]);
        if (!supplier.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "supplier_not_found" });
        }
      }
      const productIds = [...new Set(items.map((item) => item.product_id as string))];
      const products = await client.query(
        "SELECT id FROM products WHERE id = ANY($1::uuid[]) AND is_active = true FOR UPDATE",
        [productIds],
      );
      if (products.rowCount !== productIds.length) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "product_not_found_or_inactive" });
      }
      const totals: string[] = [];
      for (const item of items) {
        const line = await client.query(
          "SELECT ($1::numeric * $2::numeric)::numeric(20,4)::text AS amount",
          [item.quantity, item.unit_cost],
        );
        totals.push(line.rows[0].amount);
      }
      const subtotal = await client.query(
        "SELECT COALESCE(SUM(value::numeric),0)::numeric(20,4)::text AS amount FROM unnest($1::text[]) AS value",
        [totals],
      );
      const purchase = await client.query(
        `INSERT INTO purchases(supplier_id, invoice_number, subtotal, notes, idempotency_key)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING id, subtotal::text, status, created_at`,
        [body.supplier_id ?? null, body.invoice_number ?? null, subtotal.rows[0].amount, body.notes ?? null, body.idempotency_key],
      );
      const purchaseId = purchase.rows[0].id as string;
      for (const item of items) {
        const line = await client.query(
          "SELECT ($1::numeric * $2::numeric)::numeric(20,4)::text AS amount",
          [item.quantity, item.unit_cost],
        );
        await client.query(
          "INSERT INTO purchase_items(purchase_id, product_id, quantity, unit_cost, line_total) VALUES ($1,$2,$3,$4,$5)",
          [purchaseId, item.product_id, item.quantity, item.unit_cost, line.rows[0].amount],
        );
        await client.query(
          "INSERT INTO stock_movements(product_id, quantity_delta, unit_cost, reason, reference_id, idempotency_key) VALUES ($1,$2,$3,'purchase_received',$4,$5)",
          [item.product_id, item.quantity, item.unit_cost, purchaseId, `${body.idempotency_key}:${item.product_id}`],
        );
      }
      await postPurchaseJournal(client, purchaseId, subtotal.rows[0].amount, "purchase-journal:" + String(body.idempotency_key));
      await client.query(
        "INSERT INTO audit_events(event_type, entity_type, entity_id, payload) VALUES ('purchase.received','purchase',$1,$2::jsonb)",
        [purchaseId, JSON.stringify({ subtotal: subtotal.rows[0].amount, item_count: items.length })],
      );
      await client.query("COMMIT");
      return reply.code(201).send({ purchase: purchase.rows[0], duplicate: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: "idempotency_conflict" });
      }
      throw error;
    } finally {
      client.release();
    }
  });
}
