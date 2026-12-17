import { pool } from "./pool.js";

const migration = `
CREATE TABLE IF NOT EXISTS owner_account (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS store_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  store_name text NOT NULL DEFAULT 'Super Store',
  base_currency char(3) NOT NULL DEFAULT 'AFN',
  locale text NOT NULL DEFAULT 'ps-AF',
  timezone text NOT NULL DEFAULT 'Asia/Kabul',
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  parent_id uuid REFERENCES categories(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sku text UNIQUE,
  barcode text UNIQUE,
  name text NOT NULL,
  category_id uuid REFERENCES categories(id),
  unit text NOT NULL DEFAULT 'piece',
  cost_price numeric(20, 4) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
  sale_price numeric(20, 4) NOT NULL DEFAULT 0 CHECK (sale_price >= 0),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  phone text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  phone text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products(id),
  quantity_delta numeric(20, 4) NOT NULL CHECK (quantity_delta <> 0),
  unit_cost numeric(20, 4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  reason text NOT NULL,
  reference_id uuid,
  idempotency_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stock_movements_product_created_idx
  ON stock_movements(product_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_number text NOT NULL UNIQUE,
  customer_id uuid REFERENCES customers(id),
  subtotal numeric(20, 4) NOT NULL CHECK (subtotal >= 0),
  discount numeric(20, 4) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  tax numeric(20, 4) NOT NULL DEFAULT 0 CHECK (tax >= 0),
  total numeric(20, 4) NOT NULL CHECK (total >= 0),
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'voided')),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sale_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id uuid NOT NULL REFERENCES sales(id),
  product_id uuid NOT NULL REFERENCES products(id),
  quantity numeric(20, 4) NOT NULL CHECK (quantity > 0),
  unit_price numeric(20, 4) NOT NULL CHECK (unit_price >= 0),
  line_total numeric(20, 4) NOT NULL CHECK (line_total >= 0)
);

CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id uuid REFERENCES sales(id),
  amount numeric(20, 4) NOT NULL CHECK (amount > 0),
  method text NOT NULL,
  reference text,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  id bigserial PRIMARY KEY,
  event_type text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

async function run(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(734921001)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const migrations: Array<{ version: string; sql: string }> = [
      { version: "0001_initial_foundation", sql: migration },
      {
        version: "0002_owner_sessions",
        sql: `
          CREATE TABLE IF NOT EXISTS owner_sessions (
            token_hash char(64) PRIMARY KEY,
            expires_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS owner_sessions_expires_idx
            ON owner_sessions(expires_at);
        `,
      },      {
        version: "0003_purchasing",
        sql: `
          CREATE TABLE IF NOT EXISTS purchases (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            supplier_id uuid REFERENCES suppliers(id),
            invoice_number text,
            subtotal numeric(20,4) NOT NULL CHECK (subtotal >= 0),
            notes text,
            status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','cancelled')),
            idempotency_key text NOT NULL UNIQUE,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS purchase_items (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            purchase_id uuid NOT NULL REFERENCES purchases(id),
            product_id uuid NOT NULL REFERENCES products(id),
            quantity numeric(20,4) NOT NULL CHECK (quantity > 0),
            unit_cost numeric(20,4) NOT NULL CHECK (unit_cost >= 0),
            line_total numeric(20,4) NOT NULL CHECK (line_total >= 0)
          );
          CREATE INDEX IF NOT EXISTS purchases_created_idx ON purchases(created_at DESC);
          CREATE INDEX IF NOT EXISTS purchase_items_purchase_idx ON purchase_items(purchase_id);
        `,
      },
      {
        version: "0004_sales_returns",
        sql: `
          CREATE TABLE IF NOT EXISTS sale_returns (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            sale_id uuid NOT NULL REFERENCES sales(id),
            return_number text NOT NULL UNIQUE,
            refund_amount numeric(20,4) NOT NULL DEFAULT 0 CHECK (refund_amount >= 0),
            reason text,
            idempotency_key text NOT NULL UNIQUE,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS sale_return_items (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            return_id uuid NOT NULL REFERENCES sale_returns(id),
            sale_item_id uuid NOT NULL REFERENCES sale_items(id),
            product_id uuid NOT NULL REFERENCES products(id),
            quantity numeric(20,4) NOT NULL CHECK (quantity > 0),
            unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),
            line_total numeric(20,4) NOT NULL CHECK (line_total >= 0)
          );
          CREATE TABLE IF NOT EXISTS sale_refunds (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            sale_return_id uuid NOT NULL REFERENCES sale_returns(id),
            amount numeric(20,4) NOT NULL CHECK (amount > 0),
            method text NOT NULL CHECK (method IN ('cash','card','bank','mobile','other')),
            reference text,
            idempotency_key text NOT NULL UNIQUE,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS sale_returns_sale_idx ON sale_returns(sale_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS sale_return_items_return_idx ON sale_return_items(return_id);
        `,
      },
      {
        version: "0006_expenses",
        sql: `
          CREATE TABLE IF NOT EXISTS expenses (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            description text NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 240),
            category text NOT NULL DEFAULT 'general' CHECK (length(category) BETWEEN 1 AND 80),
            amount numeric(20,4) NOT NULL CHECK (amount > 0),
            payment_method text NOT NULL CHECK (payment_method IN ('cash','card','bank','mobile','other')),
            reference text,
            notes text,
            idempotency_key text NOT NULL UNIQUE,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS expenses_created_idx ON expenses(created_at DESC);
        `,
      },
      {
        version: "0005_cash_register",
        sql: `
          CREATE TABLE IF NOT EXISTS cash_register_sessions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
            opening_amount numeric(20,4) NOT NULL CHECK (opening_amount >= 0),
            closing_amount numeric(20,4) CHECK (closing_amount >= 0),
            expected_amount numeric(20,4),
            difference numeric(20,4),
            opening_note text,
            closing_note text,
            open_idempotency_key text NOT NULL UNIQUE,
            close_idempotency_key text UNIQUE,
            opened_at timestamptz NOT NULL DEFAULT now(),
            closed_at timestamptz,
            CHECK ((status='open' AND closed_at IS NULL AND closing_amount IS NULL) OR
                   (status='closed' AND closed_at IS NOT NULL AND closing_amount IS NOT NULL))
          );
          CREATE UNIQUE INDEX IF NOT EXISTS cash_register_one_open_idx
            ON cash_register_sessions(status) WHERE status='open';
          CREATE INDEX IF NOT EXISTS cash_register_sessions_opened_idx
            ON cash_register_sessions(opened_at DESC);
          CREATE TABLE IF NOT EXISTS cash_register_entries (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            session_id uuid NOT NULL REFERENCES cash_register_sessions(id),
            entry_type text NOT NULL CHECK (entry_type IN ('opening_float','cash_in','cash_out','cash_sale','cash_payment','cash_refund','expense')),
            direction text NOT NULL CHECK (direction IN ('in','out')),
            amount numeric(20,4) NOT NULL CHECK (amount > 0),
            note text,
            reference_type text,
            reference_id uuid,
            idempotency_key text NOT NULL UNIQUE,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS cash_register_entries_session_idx
            ON cash_register_entries(session_id,created_at,id);
        `,
      },
    ];
    for (const item of migrations) {
      const existing = await client.query(
        "SELECT 1 FROM schema_migrations WHERE version = $1",
        [item.version],
      );
      if (existing.rowCount === 0) {
        if (item.version === "0001_initial_foundation") {
          await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
        }
        await client.query(item.sql);
        await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [item.version]);
        console.log(`Applied migration: ${item.version}`);
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((error: unknown) => {
  console.error("Database migration failed", error);
  process.exitCode = 1;
});
