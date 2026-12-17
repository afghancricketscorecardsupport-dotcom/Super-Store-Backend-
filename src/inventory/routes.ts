import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const COOKIE_NAME = "super_store_session";
type OwnerRow = { email: string };
type ProductInput = {
  name: string; sku?: string | null; barcode?: string | null;
  category_id?: string | null; unit?: string;
  cost_price?: string; sale_price?: string;
};
function sessionHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
async function isOwner(request: FastifyRequest): Promise<boolean> {
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return false;
  const result = await pool.query<OwnerRow>(
    `SELECT owner_account.email FROM owner_sessions
      JOIN owner_account ON owner_account.id = 1
      WHERE owner_sessions.token_hash = $1 AND owner_sessions.expires_at > now()`,
    [sessionHash(token)],
  );
  return result.rowCount === 1;
}
function validMoney(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/.test(value);
}
function parseProduct(body: unknown): ProductInput | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.name !== "string" || !b.name.trim() || b.name.trim().length > 180) return null;
  for (const key of ["sku", "barcode", "category_id", "unit"] as const) {
    if (b[key] !== undefined && b[key] !== null && typeof b[key] !== "string") return null;
  }
  if (b.sku && String(b.sku).length > 80) return null;
  if (b.barcode && String(b.barcode).length > 100) return null;
  if (b.unit && String(b.unit).length > 30) return null;
  if (b.category_id && !/^[0-9a-f-]{36}$/i.test(String(b.category_id))) return null;
  const cost = b.cost_price === undefined ? "0" : b.cost_price;
  const sale = b.sale_price === undefined ? "0" : b.sale_price;
  if (!validMoney(cost) || !validMoney(sale)) return null;
  return {
    name: b.name.trim(), sku: (b.sku as string | null | undefined) ?? null,
    barcode: (b.barcode as string | null | undefined) ?? null,
    category_id: (b.category_id as string | null | undefined) ?? null,
    unit: (b.unit as string | undefined) ?? "piece",
    cost_price: cost, sale_price: sale,
  };
}
export async function registerInventoryRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/categories", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const result = await pool.query(
      "SELECT id, name, parent_id, created_at FROM categories ORDER BY name ASC LIMIT 500",
    );
    return { items: result.rows };
  });

  app.post("/api/v1/categories", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 120 ||
        (body.parent_id !== undefined && body.parent_id !== null && !/^[0-9a-f-]{36}$/i.test(String(body.parent_id)))) {
      return reply.code(400).send({ error: "invalid_category" });
    }
    try {
      const result = await pool.query(
        "INSERT INTO categories(name, parent_id) VALUES ($1,$2) RETURNING id, name, parent_id, created_at",
        [body.name.trim(), body.parent_id ?? null],
      );
      return reply.code(201).send({ category: result.rows[0] });
    } catch (error) {
      if ((error as { code?: string }).code === "23503") return reply.code(400).send({ error: "parent_category_not_found" });
      throw error;
    }
  });

  app.get("/api/v1/products", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const q = (request.query as { q?: string }).q?.trim().slice(0, 100);
    const result = await pool.query(
      `SELECT p.id, p.sku, p.barcode, p.name, p.category_id, p.unit,
              p.cost_price::text, p.sale_price::text, p.is_active,
              COALESCE(SUM(sm.quantity_delta), 0)::text AS stock_quantity,
              p.created_at, p.updated_at
         FROM products p
         LEFT JOIN stock_movements sm ON sm.product_id = p.id
        WHERE ($1::text IS NULL OR p.name ILIKE '%' || $1 || '%'
               OR p.sku ILIKE '%' || $1 || '%' OR p.barcode ILIKE '%' || $1 || '%')
        GROUP BY p.id
        ORDER BY p.created_at DESC
        LIMIT 200`,
      [q || null],
    );
    return { items: result.rows };
  });

  app.post("/api/v1/products", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const input = parseProduct(request.body);
    if (!input) return reply.code(400).send({ error: "invalid_product" });
    try {
      const result = await pool.query(
        `INSERT INTO products(name, sku, barcode, category_id, unit, cost_price, sale_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING id, name, sku, barcode, category_id, unit,
                   cost_price::text, sale_price::text, is_active, created_at`,
        [input.name, input.sku, input.barcode, input.category_id, input.unit, input.cost_price, input.sale_price],
      );
      return reply.code(201).send({ product: result.rows[0] });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: "duplicate_sku_or_barcode" });
      }
      if ((error as { code?: string }).code === "23503") {
        return reply.code(400).send({ error: "category_not_found" });
      }
      throw error;
    }
  });

  app.post("/api/v1/products/:id/stock-adjustments", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown> | null;
    if (!/^[0-9a-f-]{36}$/i.test(id) || !body || !validMoney(body.quantity) ||
        body.quantity === "0" || typeof body.reason !== "string" ||
        !body.reason.trim() || body.reason.trim().length > 160 ||
        typeof body.idempotency_key !== "string" ||
        !/^[a-zA-Z0-9._:-]{12,120}$/.test(body.idempotency_key)) {
      return reply.code(400).send({ error: "invalid_stock_adjustment" });
    }
    const quantity = body.quantity;
    const signedQuantity = body.direction === "decrease" ? `-${quantity}` :
      body.direction === "increase" ? quantity : null;
    if (!signedQuantity) return reply.code(400).send({ error: "invalid_direction" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query(
        "SELECT id, product_id, quantity_delta::text, reason, created_at FROM stock_movements WHERE idempotency_key = $1",
        [body.idempotency_key],
      );
      if (existing.rowCount) {
        await client.query("COMMIT");
        return { movement: existing.rows[0], duplicate: true };
      }
      const product = await client.query("SELECT id FROM products WHERE id = $1 AND is_active = true FOR UPDATE", [id]);
      if (!product.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "product_not_found" });
      }
      const result = await client.query(
        `INSERT INTO stock_movements(product_id, quantity_delta, reason, idempotency_key)
         VALUES ($1,$2,$3,$4)
         RETURNING id, product_id, quantity_delta::text, reason, created_at`,
        [id, signedQuantity, body.reason.trim(), body.idempotency_key],
      );
      await client.query(
        "INSERT INTO audit_events(event_type, entity_type, entity_id, payload) VALUES ('stock.adjusted','product',$1,$2::jsonb)",
        [id, JSON.stringify({ quantity_delta: signedQuantity, reason: body.reason.trim() })],
      );
      await client.query("COMMIT");
      return reply.code(201).send({ movement: result.rows[0], duplicate: false });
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
  app.get("/api/v1/reports/inventory-valuation", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const query = request.query as { as_of?: string; category_id?: string };
    const validDate = (value: unknown): value is string =>
      typeof value === "string" && /^\\d{4}-\\d{2}-\\d{2}$/.test(value);
    if ((query.as_of && !validDate(query.as_of)) ||
        (query.category_id && !/^[0-9a-f-]{36}$/i.test(query.category_id))) {
      return reply.code(400).send({ error: "invalid_report_filter" });
    }
    const result = await pool.query(
      `WITH stock AS (
         SELECT sm.product_id, SUM(sm.quantity_delta)::numeric(20,4) AS quantity
           FROM stock_movements sm
          WHERE ($1::date IS NULL OR sm.created_at < ($1::date + INTERVAL '1 day'))
          GROUP BY sm.product_id
       ), purchase_cost AS (
         SELECT pi.product_id,
                SUM(pi.quantity * pi.unit_cost) / NULLIF(SUM(pi.quantity),0) AS average_cost
           FROM purchase_items pi
           JOIN purchases pu ON pu.id=pi.purchase_id
          WHERE pu.status='received'
            AND ($1::date IS NULL OR pu.created_at < ($1::date + INTERVAL '1 day'))
          GROUP BY pi.product_id
       ), valuation AS (
         SELECT p.id,p.sku,p.barcode,p.name,p.unit,p.category_id,p.is_active,
                COALESCE(st.quantity,0)::numeric(20,4) AS stock_quantity,
                COALESCE(pc.average_cost,p.cost_price,0)::numeric(20,4) AS unit_cost
           FROM products p
           LEFT JOIN stock st ON st.product_id=p.id
           LEFT JOIN purchase_cost pc ON pc.product_id=p.id
          WHERE ($2::uuid IS NULL OR p.category_id=$2)
       )
       SELECT id,sku,barcode,name,unit,category_id,is_active,
              stock_quantity::text,unit_cost::text,
              (stock_quantity*unit_cost)::numeric(20,4)::text AS inventory_value,
              (stock_quantity < 0) AS negative_stock
         FROM valuation
        ORDER BY name ASC LIMIT 1000`,
      [query.as_of ?? null, query.category_id ?? null],
    );
    const totals = await pool.query(
      `WITH stock AS (
         SELECT sm.product_id,SUM(sm.quantity_delta)::numeric(20,4) AS quantity
           FROM stock_movements sm
          WHERE ($1::date IS NULL OR sm.created_at < ($1::date + INTERVAL '1 day'))
          GROUP BY sm.product_id
       ), purchase_cost AS (
         SELECT pi.product_id,SUM(pi.quantity*pi.unit_cost)/NULLIF(SUM(pi.quantity),0) AS average_cost
           FROM purchase_items pi JOIN purchases pu ON pu.id=pi.purchase_id
          WHERE pu.status='received'
            AND ($1::date IS NULL OR pu.created_at < ($1::date + INTERVAL '1 day'))
          GROUP BY pi.product_id
       )
       SELECT COUNT(*)::int AS product_count,
              COALESCE(SUM(COALESCE(st.quantity,0)),0)::numeric(20,4)::text AS total_units,
              COALESCE(SUM(COALESCE(st.quantity,0)*COALESCE(pc.average_cost,p.cost_price,0)),0)::numeric(20,4)::text AS total_value,
              COUNT(*) FILTER (WHERE COALESCE(st.quantity,0)<0)::int AS negative_stock_products
         FROM products p LEFT JOIN stock st ON st.product_id=p.id
         LEFT JOIN purchase_cost pc ON pc.product_id=p.id
        WHERE ($2::uuid IS NULL OR p.category_id=$2)`,
      [query.as_of ?? null, query.category_id ?? null],
    );
    return { as_of: query.as_of ?? null, costing_method: "historical_weighted_purchase_average", items: result.rows, totals: totals.rows[0] };
  });

}
