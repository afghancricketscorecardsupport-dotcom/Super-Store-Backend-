import type { PoolClient } from "pg";
import { pool } from "./pool.js";

/**
 * Runs tenant-owned database work inside one transaction and installs the
 * verified organization id as transaction-local PostgreSQL context.
 *
 * The organization id must come from a server-verified session, never from
 * request input. RLS policies should read current_setting('app.organization_id', true).
 * Do not use this helper for unscoped platform-operator queries.
 */
export async function withTenantTransaction<T>(
  organizationId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(organizationId)) {
    throw new Error("A valid server-verified organization id is required.");
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;

    // set_config(..., true) is equivalent to SET LOCAL and is safely parameterized.
    await client.query(
      "SELECT set_config('app.organization_id', $1, true)",
      [organizationId],
    );

    const result = await work(client);
    await client.query("COMMIT");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original operation error; the pool will discard a broken client.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Reads the tenant context already installed on this transaction.
 * Intended for diagnostics and RLS-aware SQL only.
 */
export async function currentTenantId(client: PoolClient): Promise<string | null> {
  const result = await client.query<{ organization_id: string | null }>(
    "SELECT NULLIF(current_setting('app.organization_id', true), '') AS organization_id",
  );
  return result.rows[0]?.organization_id ?? null;
}
