import { randomUUID, createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const COOKIE_NAME = "super_store_session";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);
const decimal = (v: unknown): v is string => typeof v === "string" && /^(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/.test(v);
const idem = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9._:-]{12,120}$/.test(v);

async function isOwner(request: FastifyRequest): Promise<boolean> {
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return false;
  const hash = createHash("sha256").update(token).digest("hex");
  const result = await pool.query(
    `SELECT 1 FROM owner_sessions JOIN owner_account ON owner_account.id=1
      WHERE owner_sessions.token_hash=$1 AND owner_sessions.expires_at>now()`, [hash]);
  return result.rowCount === 1;
}

export async function registerReturnsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/sales/:id/returns", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const { id } = request.params as { id: string };
    if (!uuid(id)) return reply.code(400).send({ error: "invalid_sale_id" });
    const sale = await pool.query("SELECT id FROM sales WHERE id=$1", [id]);
    if (!sale.rowCount) return reply.code(404).send({ error: "sale_not_found" });
    const result = await pool.query(
      `SELECT r.id, r.return_number, r.refund_amount::text, r.reason, r.created_at,
              COALESCE(json_agg(json_build_object(
                'sale_item_id', ri.sale_item_id, 'product_id', ri.product_id,
                'quantity', ri.quantity::text, 'unit_price', ri.unit_price::text,
                'line_total', ri.line_total::text
              )) FILTER (WHERE ri.id IS NOT NULL), '[]'::json) AS items
         FROM sale_returns r LEFT JOIN sale_return_items ri ON ri.return_id=r.id
        WHERE r.sale_id=$1 GROUP BY r.id ORDER BY r.created_at DESC`, [id]);
    return { items: result.rows };
  });

  app.post("/api/v1/sales/:id/returns", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const { id: saleId } = request.params as { id: string };
    const body = request.body as Record<string, unknown> | null;
    if (!uuid(saleId) || !body || !idem(body.idempotency_key) ||
        (body.refund_amount !== undefined && !decimal(body.refund_amount)) ||
        (body.reason !== undefined && body.reason !== null &&
          (typeof body.reason !== "string" || body.reason.length > 500)) ||
        !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
      return reply.code(400).send({ error: "invalid_return" });
    }
    const items = body.items as Array<Record<string, unknown>>;
    if (!items.every(x => x && uuid(x.sale_item_id) && decimal(x.quantity) && x.quantity !== "0") ||
        new Set(items.map(x => x.sale_item_id)).size !== items.length) {
      return reply.code(400).send({ error: "invalid_return_items" });
    }
    const refundAmount = (body.refund_amount as string | undefined) ?? "0";
    const refund = body.refund as Record<string, unknown> | undefined;
    if (refundAmount !== "0" && (!refund || !idem(refund.idempotency_key) ||
        !["cash", "card", "bank", "mobile", "other"].includes(String(refund.method)) ||
        (refund.reference !== undefined && refund.reference !== null &&
          (typeof refund.reference !== "string" || refund.reference.length > 160)))) {
      return reply.code(400).send({ error: "refund_method_and_idempotency_key_required" });
    }
    if (refundAmount === "0" && refund !== undefined) {
      return reply.code(400).send({ error: "refund_details_without_refund_amount" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT id, sale_id, return_number, refund_amount::text, created_at FROM sale_returns WHERE idempotency_key=$1",
        [body.idempotency_key]);
      if (previous.rowCount) {
        if (previous.rows[0].sale_id !== saleId) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "idempotency_conflict" });
        }
        await client.query("COMMIT");
        return { sale_return: previous.rows[0], duplicate: true };
      }
      const sale = await client.query(
        "SELECT id, total::text, status FROM sales WHERE id=$1 FOR UPDATE", [saleId]);
      if (!sale.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "sale_not_found" });
      }
      if (sale.rows[0].status !== "posted") {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "sale_not_returnable" });
      }

      const lines: Array<{ sale_item_id: string; product_id: string; quantity: string; unit_price: string; unit_cost: string; line_total: string }> = [];
      for (const item of items) {
        const original = await client.query(
          `SELECT si.id, si.product_id, si.quantity::text, si.unit_price::text, si.unit_cost::text,
                  (si.quantity-COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri WHERE ri.sale_item_id=si.id),0))::numeric(20,4)::text AS returnable
             FROM sale_items si WHERE si.id=$1 AND si.sale_id=$2 FOR UPDATE`,
          [item.sale_item_id, saleId]);
        if (!original.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "sale_item_not_found", sale_item_id: item.sale_item_id });
        }
        const available = await client.query(
          "SELECT ($1::numeric <= $2::numeric) AS valid",
          [item.quantity, original.rows[0].returnable]);
        if (!available.rows[0].valid) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "return_quantity_exceeds_sold_quantity",
            sale_item_id: item.sale_item_id, returnable: original.rows[0].returnable });
        }
        const line = await client.query(
          "SELECT ($1::numeric*$2::numeric)::numeric(20,4)::text AS amount",
          [item.quantity, original.rows[0].unit_price]);
        lines.push({ sale_item_id: item.sale_item_id as string, product_id: original.rows[0].product_id as string,
          quantity: item.quantity as string, unit_price: original.rows[0].unit_price as string,
          unit_cost: original.rows[0].unit_cost as string, line_total: line.rows[0].amount as string });
      }
      const returnedValue = await client.query(
        "SELECT COALESCE(SUM(value::numeric),0)::numeric(20,4)::text AS amount FROM unnest($1::text[]) AS value",
        [lines.map(x => x.line_total)]);
      const refundWithinReturn = await client.query(
        "SELECT ($1::numeric <= $2::numeric) AS valid", [refundAmount, returnedValue.rows[0].amount]);
      if (!refundWithinReturn.rows[0].valid) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "refund_exceeds_return_value", return_value: returnedValue.rows[0].amount });
      }
      const returnAccounting = await client.query(
        `SELECT
           CASE WHEN s.subtotal > 0
             THEN ($2::numeric * (s.subtotal-s.discount) / s.subtotal)::numeric(20,4)
             ELSE 0 END::text AS revenue_reversal,
           CASE WHEN s.subtotal > 0
             THEN ($2::numeric * s.tax / s.subtotal)::numeric(20,4)
             ELSE 0 END::text AS tax_reversal
         FROM sales s WHERE s.id=$1`,
        [saleId, returnedValue.rows[0].amount],
      );
      const returnedGross = await client.query(
        "SELECT ($1::numeric+$2::numeric)::numeric(20,4)::text AS amount",
        [returnAccounting.rows[0].revenue_reversal, returnAccounting.rows[0].tax_reversal],
      );
      const refundWithinGross = await client.query(
        "SELECT ($1::numeric <= $2::numeric) AS valid",
        [refundAmount, returnedGross.rows[0].amount],
      );
      if (!refundWithinGross.rows[0].valid) {
        await client.query("ROLLBACK");
        return reply.code(400).send({ error: "refund_exceeds_net_return_value", return_value: returnedGross.rows[0].amount });
      }
      if (refundAmount !== "0") {
        const paid = await client.query(
          `SELECT (COALESCE((SELECT SUM(amount) FROM payments WHERE sale_id=$1),0)
                    -COALESCE((SELECT SUM(sr.refund_amount) FROM sale_returns sr WHERE sr.sale_id=$1),0))::numeric(20,4)::text AS refundable`,
          [saleId]);
        const validRefund = await client.query(
          "SELECT ($1::numeric <= $2::numeric) AS valid", [refundAmount, paid.rows[0].refundable]);
        if (!validRefund.rows[0].valid) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "refund_exceeds_net_payments", refundable: paid.rows[0].refundable });
        }
      }

      const returnId = randomUUID();
      const returnNumber = `SR-${new Date().toISOString().slice(0,10).replaceAll("-","")}-${returnId.slice(0,8).toUpperCase()}`;
      const created = await client.query(
        `INSERT INTO sale_returns(id,sale_id,return_number,refund_amount,reason,idempotency_key)
         VALUES($1,$2,$3,$4,$5,$6)
         RETURNING id, sale_id, return_number, refund_amount::text, reason, created_at`,
        [returnId, saleId, returnNumber, refundAmount, body.reason ?? null, body.idempotency_key]);
      const productIds = [...new Set(lines.map(x => x.product_id))].sort();
      await client.query("SELECT id FROM products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [productIds]);
      for (const line of lines) {
        await client.query(
          "INSERT INTO sale_return_items(return_id,sale_item_id,product_id,quantity,unit_price,line_total) VALUES($1,$2,$3,$4,$5,$6)",
          [returnId, line.sale_item_id, line.product_id, line.quantity, line.unit_price, line.line_total]);
        await client.query(
          `INSERT INTO stock_movements(product_id,quantity_delta,reason,reference_id,idempotency_key)
           VALUES($1,$2::numeric,'sale_return',$3,$4)`,
          [line.product_id, line.quantity, returnId, `${body.idempotency_key}:${line.product_id}`]);
      }
      if (refundAmount !== "0" && refund) {
        await client.query(
          "INSERT INTO sale_refunds(sale_return_id,amount,method,reference,idempotency_key) VALUES($1,$2,$3,$4,$5)",
          [returnId, refundAmount, refund.method, refund.reference ?? null, refund.idempotency_key]);
        if (refund.method === "cash") {
          const drawer = await client.query(
            "SELECT id FROM cash_register_sessions WHERE status='open' FOR UPDATE");
          if (!drawer.rowCount) {
            await client.query("ROLLBACK");
            return reply.code(409).send({ error: "cash_register_not_open_for_cash_refund" });
          }
          await client.query(
            `INSERT INTO cash_register_entries(session_id,entry_type,direction,amount,note,reference_type,reference_id,idempotency_key)
             VALUES($1,'cash_refund','out',$2,'Cash refund for returned goods','sale_return',$3,$4)`,
            [drawer.rows[0].id, refundAmount, returnId, `sale-refund:${refund.idempotency_key}`]);
        }
      }
      const returnRevenue = returnAccounting.rows[0].revenue_reversal as string;
      const returnTax = returnAccounting.rows[0].tax_reversal as string;
      const retainedCredit = await client.query(
        "SELECT ($1::numeric-$2::numeric)::numeric(20,4)::text AS amount",
        [returnedGross.rows[0].amount, refundAmount],
      );
      if (returnRevenue !== "0.0000" || returnTax !== "0.0000" || refundAmount !== "0" || retainedCredit.rows[0].amount !== "0.0000") {
        const codes = ["4100","2100","1100","1000","1010","1020","1030","1040"];
        const accounts = await client.query(
          "SELECT code,id FROM chart_of_accounts WHERE code=ANY($1::text[]) AND is_active=true", [codes]);
        const ids = new Map<string,string>(accounts.rows.map((row: {code:string;id:string}) => [row.code,row.id]));
        if (!ids.has("4100") || !ids.has("2100") || !ids.has("1100")) throw new Error("accounting_accounts_not_seeded");
        const method = String(refund?.method ?? "other");
        const paymentCode = method === "cash" ? "1000" : method === "bank" ? "1010" :
          method === "card" ? "1020" : method === "mobile" ? "1030" : "1040";
        if (refundAmount !== "0" && !ids.has(paymentCode)) throw new Error("accounting_accounts_not_seeded");
        const journal = await client.query(
          "INSERT INTO journal_entries(description,source_type,source_id,idempotency_key) VALUES($1,'sale_return',$2,$3) RETURNING id",
          ["Sales return revenue and tax reversal " + returnNumber,returnId,"return-revenue:" + String(body.idempotency_key)]);
        const lines: Array<{code:string;description:string;debit:string;credit:string}> = [];
        if (returnRevenue !== "0.0000") lines.push({code:"4100",description:"Sales returns",debit:returnRevenue,credit:"0"});
        if (returnTax !== "0.0000") lines.push({code:"2100",description:"Reverse tax payable",debit:returnTax,credit:"0"});
        if (refundAmount !== "0") lines.push({code:paymentCode,description:"Refund paid to customer",debit:"0",credit:refundAmount});
        if (retainedCredit.rows[0].amount !== "0.0000") lines.push({code:"1100",description:"Customer credit for returned goods",debit:"0",credit:retainedCredit.rows[0].amount});
        for (const line of lines) {
          await client.query(
            "INSERT INTO journal_lines(journal_entry_id,account_id,description,debit,credit) VALUES($1,$2,$3,$4,$5)",
            [journal.rows[0].id,ids.get(line.code),line.description,line.debit,line.credit]);
        }
      }
      const returnedCost = await client.query(
        "SELECT COALESCE(SUM(x.quantity::numeric*x.unit_cost::numeric),0)::numeric(20,4)::text AS amount FROM jsonb_to_recordset($1::jsonb) AS x(quantity text,unit_cost text)",
        [JSON.stringify(lines.map(line => ({quantity:line.quantity,unit_cost:line.unit_cost})))],
      );
      if (returnedCost.rows[0].amount !== "0.0000") {
        const accounts = await client.query("SELECT code,id FROM chart_of_accounts WHERE code=ANY($1::text[]) AND is_active=true", [["1200","5000"]]);
        const ids = new Map<string,string>(accounts.rows.map((row: {code:string;id:string}) => [row.code,row.id]));
        if (!ids.has("1200") || !ids.has("5000")) throw new Error("accounting_accounts_not_seeded");
        const journal = await client.query(
          "INSERT INTO journal_entries(description,source_type,source_id,idempotency_key) VALUES($1,'sale_return',$2,$3) RETURNING id",
          ["Returned inventory cost " + returnNumber,returnId,"return-cogs:" + String(body.idempotency_key)],
        );
        await client.query(
          "INSERT INTO journal_lines(journal_entry_id,account_id,description,debit,credit) VALUES($1,$2,'Inventory restored',$3,0),($1,$4,'Reverse cost of goods sold',0,$3)",
          [journal.rows[0].id,ids.get("1200"),returnedCost.rows[0].amount,ids.get("5000")],
        );
      }
      await client.query(
        "INSERT INTO audit_events(event_type,entity_type,entity_id,payload) VALUES('sale.returned','sale',$1,$2::jsonb)",
        [saleId, JSON.stringify({ return_number: returnNumber, refund_amount: refundAmount,
          returned_value: returnedValue.rows[0].amount, item_count: lines.length })]);
      await client.query("COMMIT");
      return reply.code(201).send({ sale_return: created.rows[0], duplicate: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "idempotency_conflict" });
      throw error;
    } finally {
      client.release();
    }
  });
}
