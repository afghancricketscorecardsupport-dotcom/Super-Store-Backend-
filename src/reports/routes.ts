import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";

const COOKIE_NAME = "super_store_session";
async function isOwner(request: FastifyRequest): Promise<boolean> {
  const token = request.cookies[COOKIE_NAME];
  if (!token || token.length > 128) return false;
  const hash = createHash("sha256").update(token).digest("hex");
  const result = await pool.query(
    `SELECT 1 FROM owner_sessions JOIN owner_account ON owner_account.id=1
      WHERE owner_sessions.token_hash=$1 AND owner_sessions.expires_at>now()`, [hash]);
  return result.rowCount === 1;
}
const validDate = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

export async function registerReportRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/reports/profitability", async (request, reply) => {
    if (!(await isOwner(request))) return reply.code(401).send({ error: "unauthenticated" });
    const query = request.query as { from?: string; to?: string; group_by?: string };
    if ((query.from && !validDate(query.from)) || (query.to && !validDate(query.to)) ||
        (query.from && query.to && query.from > query.to) ||
        (query.group_by && !["day", "month"].includes(query.group_by))) {
      return reply.code(400).send({ error: "invalid_report_filter" });
    }
    const groupBy = query.group_by ?? "day";
    const bucket = groupBy === "month" ? "month" : "day";
    const sql = `WITH movements AS (
      SELECT date_trunc('${bucket}', je.entry_date)::date AS period,
        COALESCE(SUM(jl.credit) FILTER (WHERE a.code='4000'),0) AS sales_revenue,
        COALESCE(SUM(jl.debit) FILTER (WHERE a.code='4100'),0) AS sales_returns,
        COALESCE(SUM(jl.debit) FILTER (WHERE a.code='5000'),0) -
          COALESCE(SUM(jl.credit) FILTER (WHERE a.code='5000'),0) AS cost_of_goods_sold,
        COALESCE(SUM(jl.debit) FILTER (WHERE a.code='6000'),0) -
          COALESCE(SUM(jl.credit) FILTER (WHERE a.code='6000'),0) AS operating_expenses,
        COALESCE(SUM(jl.credit) FILTER (WHERE a.code='2100'),0) -
          COALESCE(SUM(jl.debit) FILTER (WHERE a.code='2100'),0) AS net_tax
      FROM journal_entries je
      JOIN journal_lines jl ON jl.journal_entry_id=je.id
      JOIN chart_of_accounts a ON a.id=jl.account_id
      WHERE ($1::date IS NULL OR je.entry_date >= $1::date)
        AND ($2::date IS NULL OR je.entry_date <= $2::date)
      GROUP BY 1
    ), calculated AS (
      SELECT period, sales_revenue, sales_returns,
        sales_revenue-sales_returns AS net_revenue,
        cost_of_goods_sold, operating_expenses, net_tax,
        (sales_revenue-sales_returns)-cost_of_goods_sold AS gross_profit,
        (sales_revenue-sales_returns)-cost_of_goods_sold-operating_expenses AS net_profit
      FROM movements
    )
    SELECT period::text, sales_revenue::numeric(20,4)::text,
      sales_returns::numeric(20,4)::text, net_revenue::numeric(20,4)::text,
      cost_of_goods_sold::numeric(20,4)::text,
      gross_profit::numeric(20,4)::text,
      operating_expenses::numeric(20,4)::text,
      net_profit::numeric(20,4)::text, net_tax::numeric(20,4)::text
    FROM calculated ORDER BY period`;
    const series = await pool.query(sql, [query.from ?? null, query.to ?? null]);
    const totals = await pool.query(
      `WITH sums AS (
        SELECT
          COALESCE(SUM(jl.credit) FILTER (WHERE a.code='4000'),0) AS sales_revenue,
          COALESCE(SUM(jl.debit) FILTER (WHERE a.code='4100'),0) AS sales_returns,
          COALESCE(SUM(jl.debit) FILTER (WHERE a.code='5000'),0) -
            COALESCE(SUM(jl.credit) FILTER (WHERE a.code='5000'),0) AS cost_of_goods_sold,
          COALESCE(SUM(jl.debit) FILTER (WHERE a.code='6000'),0) -
            COALESCE(SUM(jl.credit) FILTER (WHERE a.code='6000'),0) AS operating_expenses,
          COALESCE(SUM(jl.credit) FILTER (WHERE a.code='2100'),0) -
            COALESCE(SUM(jl.debit) FILTER (WHERE a.code='2100'),0) AS net_tax
        FROM journal_entries je JOIN journal_lines jl ON jl.journal_entry_id=je.id
        JOIN chart_of_accounts a ON a.id=jl.account_id
        WHERE ($1::date IS NULL OR je.entry_date >= $1::date)
          AND ($2::date IS NULL OR je.entry_date <= $2::date)
      )
      SELECT sales_revenue::numeric(20,4)::text AS sales_revenue,
        sales_returns::numeric(20,4)::text AS sales_returns,
        (sales_revenue-sales_returns)::numeric(20,4)::text AS net_revenue,
        cost_of_goods_sold::numeric(20,4)::text AS cost_of_goods_sold,
        ((sales_revenue-sales_returns)-cost_of_goods_sold)::numeric(20,4)::text AS gross_profit,
        operating_expenses::numeric(20,4)::text AS operating_expenses,
        ((sales_revenue-sales_returns)-cost_of_goods_sold-operating_expenses)::numeric(20,4)::text AS net_profit,
        net_tax::numeric(20,4)::text AS net_tax FROM sums`,
      [query.from ?? null, query.to ?? null]);
    return {
      from: query.from ?? null, to: query.to ?? null, group_by: bucket,
      basis: "posted_accounting_journals",
      note: "Net revenue excludes tax; net profit excludes financing costs and income tax unless posted to the mapped accounts.",
      totals: totals.rows[0], series: series.rows,
    };
  });
}
