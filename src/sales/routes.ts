import { randomUUID, createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const COOKIE_NAME = "super_store_session";
const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);
const decimal = (value: unknown): value is string =>
  typeof value === "string" && /^(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/.test(value);
const idem = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9._:-]{12,120}$/.test(value);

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

type SaleItemInput = { product_id: string; quantity: string; unit_price: string };
async function postCustomerPaymentJournal(client: import("pg").PoolClient, saleId: string, paymentId: string, amount: string, method: string, idempotencyKey: string): Promise<void> {
  const existing = await client.query("SELECT source_id FROM journal_entries WHERE idempotency_key=$1", [idempotencyKey]);
  if (existing.rowCount) { if (existing.rows[0].source_id !== saleId) throw new Error("payment_journal_idempotency_conflict"); return; }
  const code = method === "cash" ? "1000" : method === "bank" ? "1010" : method === "card" ? "1020" : method === "mobile" ? "1030" : "1040";
  const accounts = await client.query("SELECT code,id FROM chart_of_accounts WHERE code=ANY($1::text[]) AND is_active=true", [[code,"1100"]]);
  const ids = new Map<string,string>(accounts.rows.map((row: {code:string;id:string}) => [row.code,row.id]));
  if (!ids.has(code) || !ids.has("1100")) throw new Error("accounting_accounts_not_seeded");
  const entry = await client.query("INSERT INTO journal_entries(description,source_type,source_id,idempotency_key) VALUES($1,'sale_payment',$2,$3) RETURNING id", ["Customer payment " + paymentId,saleId,idempotencyKey]);
  await client.query("INSERT INTO journal_lines(journal_entry_id,account_id,description,debit,credit) VALUES($1,$2,'Payment received',$3,0),($1,$4,'Accounts receivable settled',0,$3)", [entry.rows[0].id,ids.get(code),amount,ids.get("1100")]);
}
async function postSaleJournal(client: import("pg").PoolClient, args: { sourceType: string; sourceId: string; idempotencyKey: string; description: string; total: string; revenue: string; tax: string; paymentAmount: string; paymentMethod?: string }): Promise<void> {
  const cogs = await client.query("SELECT COALESCE(SUM(quantity*unit_cost),0)::numeric(20,4)::text AS amount FROM sale_items WHERE sale_id=$1", [args.sourceId]);
  if (args.total === "0" && cogs.rows[0].amount === "0.0000") return;
  const existing = await client.query("SELECT source_id FROM journal_entries WHERE idempotency_key=$1", [args.idempotencyKey]);
  if (existing.rowCount) { if (existing.rows[0].source_id !== args.sourceId) throw new Error("accounting_idempotency_conflict"); return; }
  const codes = ["1100","1200","4000","2100","5000","1000","1010","1020","1030","1040"];
  const result = await client.query("SELECT code,id FROM chart_of_accounts WHERE code=ANY($1::text[]) AND is_active=true", [codes]);
  const ids = new Map<string,string>(result.rows.map((row: {code:string;id:string}) => [row.code,row.id]));
  if (codes.some(code => !ids.has(code))) throw new Error("accounting_accounts_not_seeded");
  const entry = await client.query("INSERT INTO journal_entries(description,source_type,source_id,idempotency_key) VALUES($1,$2,$3,$4) RETURNING id", [args.description,args.sourceType,args.sourceId,args.idempotencyKey]);
  const lines: Array<{code:string;debit:string;credit:string;description:string}> = [];
  if (args.paymentAmount !== "0") { const m=args.paymentMethod ?? "other"; const code=m==="cash"?"1000":m==="bank"?"1010":m==="card"?"1020":m==="mobile"?"1030":"1040"; lines.push({code,debit:args.paymentAmount,credit:"0",description:"Payment received"}); }
  const due = await client.query("SELECT ($1::numeric-$2::numeric)::numeric(20,4)::text AS amount", [args.total,args.paymentAmount]);
  if (due.rows[0].amount !== "0.0000") lines.push({code:"1100",debit:due.rows[0].amount,credit:"0",description:"Customer receivable"});
  if (args.revenue !== "0") lines.push({code:"4000",debit:"0",credit:args.revenue,description:"Sales revenue"});
  if (args.tax !== "0") lines.push({code:"2100",debit:"0",credit:args.tax,description:"Tax payable"});
  if (cogs.rows[0].amount !== "0.0000") {
    lines.push({code:"5000",debit:cogs.rows[0].amount,credit:"0",description:"Cost of goods sold"});
    lines.push({code:"1200",debit:"0",credit:cogs.rows[0].amount,description:"Inventory issued"});
  }
  for (const line of lines) await client.query("INSERT INTO journal_lines(journal_entry_id,account_id,description,debit,credit) VALUES($1,$2,$3,$4,$5)", [entry.rows[0].id,ids.get(line.code),line.description,line.debit,line.credit]);
}

export async function registerSalesRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/sales", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const result = await pool.query(
      `SELECT s.id, s.receipt_number, s.customer_id, s.subtotal::text, s.discount::text,
              s.tax::text, s.total::text, s.status, s.created_at,
              COALESCE(SUM(p.amount), 0)::numeric(20,4)::text AS paid,
              (s.total - COALESCE(SUM(p.amount), 0))::numeric(20,4)::text AS due
         FROM sales s LEFT JOIN payments p ON p.sale_id = s.id
        GROUP BY s.id ORDER BY s.created_at DESC LIMIT 200`,
    );
    return { items: result.rows };
  });

  app.get("/api/v1/sales/:id", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const { id } = request.params as { id: string };
    if (!uuid(id)) return reply.code(400).send({ error: "invalid_sale_id" });
    const sale = await pool.query(
      `SELECT s.id, s.receipt_number, s.customer_id, s.subtotal::text, s.discount::text,
              s.tax::text, s.total::text, s.status, s.created_at,
              COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id=s.id),0)::numeric(20,4)::text AS paid,
              (s.total - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id=s.id),0))::numeric(20,4)::text AS due
         FROM sales s WHERE s.id=$1`,
      [id],
    );
    if (!sale.rowCount) return reply.code(404).send({ error: "sale_not_found" });
    const [items, payments] = await Promise.all([
      pool.query(
        `SELECT si.id, si.product_id, pr.name AS product_name, si.quantity::text,
                si.unit_price::text, si.line_total::text
           FROM sale_items si JOIN products pr ON pr.id=si.product_id
          WHERE si.sale_id=$1 ORDER BY si.id`, [id]),
      pool.query(
        "SELECT id, amount::text, method, reference, created_at FROM payments WHERE sale_id=$1 ORDER BY created_at",
        [id]),
    ]);
    return { sale: sale.rows[0], items: items.rows, payments: payments.rows };
  });

  app.post("/api/v1/sales", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || !idem(body.idempotency_key) ||
        (body.customer_id !== undefined && body.customer_id !== null && !uuid(body.customer_id)) ||
        (body.discount !== undefined && !decimal(body.discount)) ||
        (body.tax !== undefined && !decimal(body.tax)) ||
        !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
      return reply.code(400).send({ error: "invalid_sale" });
    }
    const items = body.items as Array<Record<string, unknown>>;
    if (!items.every((item) => item && uuid(item.product_id) && decimal(item.quantity) &&
        item.quantity !== "0" && decimal(item.unit_price)) ||
        new Set(items.map((item) => item.product_id)).size !== items.length) {
      return reply.code(400).send({ error: "invalid_sale_items" });
    }
    const payment = body.payment as Record<string, unknown> | undefined;
    if (payment !== undefined && (!payment || !decimal(payment.amount) || payment.amount === "0" ||
        !idem(payment.idempotency_key) ||
        !["cash", "card", "bank", "mobile", "other"].includes(String(payment.method)) ||
        (payment.reference !== undefined && payment.reference !== null &&
          (typeof payment.reference !== "string" || payment.reference.length > 160)))) {
      return reply.code(400).send({ error: "invalid_payment" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT id, receipt_number, total::text, status, created_at FROM sales WHERE idempotency_key=$1",
        [body.idempotency_key],
      );
      if (previous.rowCount) {
        await client.query("COMMIT");
        return { sale: previous.rows[0], duplicate: true };
      }
      if (body.customer_id) {
        const customer = await client.query("SELECT id FROM customers WHERE id=$1 FOR SHARE", [body.customer_id]);
        if (!customer.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "customer_not_found" });
        }
      }

      const saleItems = items as SaleItemInput[];
      const productIds = saleItems.map((item) => item.product_id).sort();
      const products = await client.query(
        "SELECT id FROM products WHERE id=ANY($1::uuid[]) AND is_active=true ORDER BY id FOR UPDATE",
        [productIds],
      );
      if (products.rowCount !== productIds.length) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "product_not_found_or_inactive" });
      }

      const totals: string[] = [];
      for (const item of saleItems) {
        const stock = await client.query(
          "SELECT COALESCE(SUM(quantity_delta),0)::numeric(20,4)::text AS quantity FROM stock_movements WHERE product_id=$1",
          [item.product_id],
        );
        const enough = await client.query(
          "SELECT ($1::numeric <= $2::numeric) AS enough",
          [item.quantity, stock.rows[0].quantity],
        );
        if (!enough.rows[0].enough) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "insufficient_stock", product_id: item.product_id,
            available: stock.rows[0].quantity });
        }
        const line = await client.query(
          "SELECT ($1::numeric * $2::numeric)::numeric(20,4)::text AS amount",
          [item.quantity, item.unit_price],
        );
        totals.push(line.rows[0].amount);
      }

      const subtotal = await client.query(
        "SELECT COALESCE(SUM(value::numeric),0)::numeric(20,4)::text AS amount FROM unnest($1::text[]) AS value",
        [totals],
      );
      const discount = (body.discount as string | undefined) ?? "0";
      const tax = (body.tax as string | undefined) ?? "0";
      const calculated = await client.query(
        `SELECT ($1::numeric - $2::numeric + $3::numeric)::numeric(20,4)::text AS total,
                ($2::numeric <= $1::numeric) AS discount_valid`,
        [subtotal.rows[0].amount, discount, tax],
      );
      if (!calculated.rows[0].discount_valid) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "discount_exceeds_subtotal" });
      }
      if (payment) {
        const validPayment = await client.query(
          "SELECT ($1::numeric <= $2::numeric) AS valid",
          [payment.amount, calculated.rows[0].total],
        );
        if (!validPayment.rows[0].valid) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "payment_exceeds_sale_total" });
        }
      }

      const saleId = randomUUID();
      const receiptNumber = `SS-${new Date().toISOString().slice(0,10).replaceAll("-","")}-${saleId.slice(0,8).toUpperCase()}`;
      const created = await client.query(
        `INSERT INTO sales(id, receipt_number, customer_id, subtotal, discount, tax, total, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, receipt_number, customer_id, subtotal::text, discount::text, tax::text, total::text, status, created_at`,
        [saleId, receiptNumber, body.customer_id ?? null, subtotal.rows[0].amount,
          discount, tax, calculated.rows[0].total, body.idempotency_key],
      );

      for (let index = 0; index < saleItems.length; index++) {
        const item = saleItems[index];
        const cost = await client.query(
          `SELECT COALESCE(
             (SELECT SUM(pi.quantity*pi.unit_cost)/NULLIF(SUM(pi.quantity),0) FROM purchase_items pi WHERE pi.product_id=$1),
             (SELECT p.cost_price FROM products p WHERE p.id=$1)
           )::numeric(20,4)::text AS unit_cost`,
          [item.product_id],
        );
        const unitCost = String(cost.rows[0].unit_cost ?? "0");
        await client.query(
          "INSERT INTO sale_items(sale_id, product_id, quantity, unit_price, line_total, unit_cost) VALUES ($1,$2,$3,$4,$5,$6)",
          [saleId, item.product_id, item.quantity, item.unit_price, totals[index], unitCost],
        );
        await client.query(
          `INSERT INTO stock_movements(product_id, quantity_delta, unit_cost, reason, reference_id, idempotency_key)
           VALUES ($1,('-' || $2)::numeric,$3,'sale_posted',$4,$5)`,
          [item.product_id, item.quantity, unitCost, saleId, `${body.idempotency_key}:${item.product_id}`],
        );
      }

      if (payment) {
        await client.query(
          "INSERT INTO payments(sale_id, amount, method, reference, idempotency_key) VALUES ($1,$2,$3,$4,$5)",
          [saleId, payment.amount, payment.method, payment.reference ?? null, payment.idempotency_key],
        );
        if (payment.method === "cash") {
          const drawer = await client.query(
            "SELECT id FROM cash_register_sessions WHERE status='open' FOR UPDATE");
          if (!drawer.rowCount) {
            await client.query("ROLLBACK");
            return reply.code(409).send({ error: "cash_register_not_open_for_cash_payment" });
          }
          await client.query(
            `INSERT INTO cash_register_entries(session_id,entry_type,direction,amount,note,reference_type,reference_id,idempotency_key)
             VALUES($1,'cash_sale','in',$2,'Cash POS sale','sale',$3,$4)`,
            [drawer.rows[0].id, payment.amount, saleId, `sale-payment:${payment.idempotency_key}`]);
        }
      }
      const netRevenue = await client.query("SELECT ($1::numeric-$2::numeric)::numeric(20,4)::text AS amount", [subtotal.rows[0].amount, discount]);
      await postSaleJournal(client, { sourceType: "sale", sourceId: saleId, idempotencyKey: "sale-journal:" + String(body.idempotency_key),
        description: "Sale " + receiptNumber, total: calculated.rows[0].total, revenue: netRevenue.rows[0].amount,
        tax, paymentAmount: payment ? String(payment.amount) : "0", paymentMethod: payment ? String(payment.method) : undefined });
      await client.query(
        "INSERT INTO audit_events(event_type, entity_type, entity_id, payload) VALUES ('sale.posted','sale',$1,$2::jsonb)",
        [saleId, JSON.stringify({ receipt_number: receiptNumber, total: calculated.rows[0].total,
          item_count: saleItems.length, payment_received: payment ? payment.amount : "0" })],
      );
      await client.query("COMMIT");
      return reply.code(201).send({ sale: created.rows[0], duplicate: false });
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

  app.post("/api/v1/sales/:id/payments", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown> | null;
    if (!uuid(id) || !body || !decimal(body.amount) || body.amount === "0" ||
        !idem(body.idempotency_key) ||
        !["cash", "card", "bank", "mobile", "other"].includes(String(body.method)) ||
        (body.reference !== undefined && body.reference !== null &&
          (typeof body.reference !== "string" || body.reference.length > 160))) {
      return reply.code(400).send({ error: "invalid_payment" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query(
        "SELECT id, sale_id, amount::text, method, reference, created_at FROM payments WHERE idempotency_key=$1",
        [body.idempotency_key],
      );
      if (existing.rowCount) {
        if (existing.rows[0].sale_id !== id) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "idempotency_conflict" });
        }
        await client.query("COMMIT");
        return { payment: existing.rows[0], duplicate: true };
      }
      const sale = await client.query(
        "SELECT id, total::text, status FROM sales WHERE id=$1 FOR UPDATE",
        [id],
      );
      if (!sale.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "sale_not_found" });
      }
      if (sale.rows[0].status !== "posted") {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "sale_not_payable" });
      }
      const balance = await client.query(
        `SELECT (s.total - COALESCE(SUM(p.amount),0))::numeric(20,4)::text AS due
           FROM sales s LEFT JOIN payments p ON p.sale_id=s.id
          WHERE s.id=$1 GROUP BY s.id`,
        [id],
      );
      const withinBalance = await client.query(
        "SELECT ($1::numeric <= $2::numeric) AS valid",
        [body.amount, balance.rows[0].due],
      );
      if (!withinBalance.rows[0].valid) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "payment_exceeds_outstanding_balance",
          outstanding: balance.rows[0].due });
      }
      const inserted = await client.query(
        `INSERT INTO payments(sale_id, amount, method, reference, idempotency_key)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING id, sale_id, amount::text, method, reference, created_at`,
        [id, body.amount, body.method, body.reference ?? null, body.idempotency_key],
      );
      if (body.method === "cash") {
        const drawer = await client.query(
          "SELECT id FROM cash_register_sessions WHERE status='open' FOR UPDATE");
        if (!drawer.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "cash_register_not_open_for_cash_payment" });
        }
        await client.query(
          `INSERT INTO cash_register_entries(session_id,entry_type,direction,amount,note,reference_type,reference_id,idempotency_key)
           VALUES($1,'cash_payment','in',$2,'Cash customer payment','sale',$3,$4)`,
          [drawer.rows[0].id, body.amount, id, `sale-payment:${body.idempotency_key}`]);
      }
      await postCustomerPaymentJournal(client, id, inserted.rows[0].id, String(body.amount), String(body.method), "payment-journal:" + String(body.idempotency_key));
      await client.query(
        "INSERT INTO audit_events(event_type, entity_type, entity_id, payload) VALUES ('sale.payment_received','sale',$1,$2::jsonb)",
        [id, JSON.stringify({ amount: body.amount, method: body.method, payment_id: inserted.rows[0].id })],
      );
      await client.query("COMMIT");
      return reply.code(201).send({ payment: inserted.rows[0], duplicate: false });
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
