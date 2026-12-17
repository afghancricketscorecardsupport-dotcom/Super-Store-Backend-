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
        version: "0007_accounting_ledger",
        sql: `
          CREATE TABLE IF NOT EXISTS chart_of_accounts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            code text NOT NULL UNIQUE,
            name text NOT NULL,
            account_type text NOT NULL CHECK (account_type IN ('asset','liability','equity','revenue','expense')),
            normal_balance text NOT NULL CHECK (normal_balance IN ('debit','credit')),
            is_system boolean NOT NULL DEFAULT false,
            is_active boolean NOT NULL DEFAULT true,
            created_at timestamptz NOT NULL DEFAULT now(),
            CHECK ((account_type IN ('asset','expense') AND normal_balance='debit') OR
                   (account_type IN ('liability','equity','revenue') AND normal_balance='credit'))
          );
          INSERT INTO chart_of_accounts(code,name,account_type,normal_balance,is_system) VALUES
            ('1000','Cash on Hand','asset','debit',true),
            ('1010','Bank','asset','debit',true),
            ('1100','Accounts Receivable','asset','debit',true),
            ('1200','Inventory','asset','debit',true),
            ('2000','Accounts Payable','liability','credit',true),
            ('2100','Tax Payable','liability','credit',true),
            ('3000','Owner Equity','equity','credit',true),
            ('4000','Sales Revenue','revenue','credit',true),
            ('4100','Sales Returns','revenue','debit',true),
            ('5000','Cost of Goods Sold','expense','debit',true),
            ('6000','Operating Expenses','expense','debit',true)
          ON CONFLICT (code) DO NOTHING;

          CREATE TABLE IF NOT EXISTS journal_entries (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            entry_number bigserial UNIQUE,
            entry_date date NOT NULL DEFAULT CURRENT_DATE,
            description text NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 500),
            source_type text NOT NULL DEFAULT 'manual',
            source_id text,
            idempotency_key text NOT NULL UNIQUE,
            reversed_entry_id uuid UNIQUE REFERENCES journal_entries(id),
            created_at timestamptz NOT NULL DEFAULT now(),
            posted_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS journal_entries_date_idx ON journal_entries(entry_date DESC, entry_number DESC);
          CREATE INDEX IF NOT EXISTS journal_entries_source_idx ON journal_entries(source_type,source_id);

          CREATE TABLE IF NOT EXISTS journal_lines (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            journal_entry_id uuid NOT NULL REFERENCES journal_entries(id),
            account_id uuid NOT NULL REFERENCES chart_of_accounts(id),
            description text,
            debit numeric(20,4) NOT NULL DEFAULT 0 CHECK (debit >= 0),
            credit numeric(20,4) NOT NULL DEFAULT 0 CHECK (credit >= 0),
            CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
          );
          CREATE INDEX IF NOT EXISTS journal_lines_entry_idx ON journal_lines(journal_entry_id);
          CREATE INDEX IF NOT EXISTS journal_lines_account_idx ON journal_lines(account_id);

          CREATE OR REPLACE FUNCTION enforce_balanced_journal() RETURNS trigger AS $function$
          DECLARE target_id uuid; debit_total numeric(24,4); credit_total numeric(24,4); line_count integer;
          BEGIN
            IF TG_TABLE_NAME = 'journal_lines' THEN
              target_id := NEW.journal_entry_id;
            ELSE
              target_id := NEW.id;
            END IF;
            SELECT COALESCE(SUM(debit),0), COALESCE(SUM(credit),0), COUNT(*)
              INTO debit_total, credit_total, line_count
              FROM journal_lines WHERE journal_entry_id=target_id;
            IF line_count < 2 OR debit_total <> credit_total THEN
              RAISE EXCEPTION 'Journal entry must have at least two lines and balanced debits and credits'
                USING ERRCODE='23514';
            END IF;
            RETURN NULL;
          END;
          $function$ LANGUAGE plpgsql;

          DROP TRIGGER IF EXISTS journal_entry_balance_check ON journal_entries;
          CREATE CONSTRAINT TRIGGER journal_entry_balance_check
            AFTER INSERT ON journal_entries DEFERRABLE INITIALLY DEFERRED
            FOR EACH ROW EXECUTE FUNCTION enforce_balanced_journal();
          DROP TRIGGER IF EXISTS journal_lines_balance_check ON journal_lines;
          CREATE CONSTRAINT TRIGGER journal_lines_balance_check
            AFTER INSERT ON journal_lines DEFERRABLE INITIALLY DEFERRED
            FOR EACH ROW EXECUTE FUNCTION enforce_balanced_journal();

          CREATE OR REPLACE FUNCTION prevent_posted_journal_mutation() RETURNS trigger AS $function$
          BEGIN
            RAISE EXCEPTION 'Posted journal records are immutable; create a reversal instead'
              USING ERRCODE='55000';
          END;
          $function$ LANGUAGE plpgsql;
          DROP TRIGGER IF EXISTS journal_entries_immutable ON journal_entries;
          CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries
            FOR EACH ROW EXECUTE FUNCTION prevent_posted_journal_mutation();
          DROP TRIGGER IF EXISTS journal_lines_immutable ON journal_lines;
          CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines
            FOR EACH ROW EXECUTE FUNCTION prevent_posted_journal_mutation();
        `,
      },
      {
        version: "0008_payment_clearing_accounts",
        sql: `
          INSERT INTO chart_of_accounts(code,name,account_type,normal_balance,is_system) VALUES
            ('1020','Card Clearing','asset','debit',true),
            ('1030','Mobile Wallet Clearing','asset','debit',true),
            ('1040','Other Payment Clearing','asset','debit',true)
          ON CONFLICT (code) DO NOTHING;
        `,
      },
      {
        version: "0009_inventory_cost_snapshots",
        sql: `
          ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS unit_cost numeric(20,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0);
        `,
      },
      {
        version: "0010_supplier_payments",
        sql: `
          CREATE TABLE IF NOT EXISTS supplier_payments (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            supplier_id uuid NOT NULL REFERENCES suppliers(id),
            amount numeric(20,4) NOT NULL CHECK (amount > 0),
            method text NOT NULL CHECK (method IN ('cash','card','bank','mobile','other')),
            reference text,
            notes text,
            idempotency_key text NOT NULL UNIQUE,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS supplier_payments_supplier_created_idx
            ON supplier_payments(supplier_id, created_at DESC);
          ALTER TABLE cash_register_entries DROP CONSTRAINT IF EXISTS cash_register_entries_entry_type_check;
          ALTER TABLE cash_register_entries ADD CONSTRAINT cash_register_entries_entry_type_check
            CHECK (entry_type IN ('opening_float','cash_in','cash_out','cash_sale','cash_payment','cash_refund','expense','supplier_payment'));
        `,
      },

      {
        version: "0011_multi_tenant_foundation",
        sql: `
          CREATE TABLE IF NOT EXISTS organizations (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 180),
            slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}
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
),
            status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
            base_currency char(3) NOT NULL DEFAULT 'AFN', locale text NOT NULL DEFAULT 'ps-AF',
            timezone text NOT NULL DEFAULT 'Asia/Kabul', settings jsonb NOT NULL DEFAULT '{}'::jsonb,
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
          );
          INSERT INTO organizations(name,slug) VALUES ('Legacy Super Store','legacy-super-store') ON CONFLICT (slug) DO NOTHING;
          CREATE TABLE IF NOT EXISTS organization_owners (
            organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
            owner_account_id smallint NOT NULL REFERENCES owner_account(id) ON DELETE RESTRICT,
            is_primary boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (organization_id,owner_account_id)
          );
          INSERT INTO organization_owners(organization_id,owner_account_id) SELECT id,1 FROM organizations WHERE slug='legacy-super-store' AND EXISTS (SELECT 1 FROM owner_account WHERE id=1) ON CONFLICT DO NOTHING;
          ALTER TABLE owner_sessions ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE owner_sessions SET organization_id=(SELECT id FROM organizations WHERE slug='legacy-super-store') WHERE organization_id IS NULL;
          ALTER TABLE owner_sessions ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS owner_sessions_organization_idx ON owner_sessions(organization_id,expires_at DESC);
          ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE store_settings SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND store_settings.organization_id IS NULL;
          ALTER TABLE store_settings ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS store_settings_organization_idx ON store_settings(organization_id);

          ALTER TABLE categories ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE categories SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND categories.organization_id IS NULL;
          ALTER TABLE categories ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS categories_organization_idx ON categories(organization_id);

          ALTER TABLE products ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE products SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND products.organization_id IS NULL;
          ALTER TABLE products ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS products_organization_idx ON products(organization_id);

          ALTER TABLE customers ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE customers SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND customers.organization_id IS NULL;
          ALTER TABLE customers ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS customers_organization_idx ON customers(organization_id);

          ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE suppliers SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND suppliers.organization_id IS NULL;
          ALTER TABLE suppliers ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS suppliers_organization_idx ON suppliers(organization_id);

          ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE stock_movements SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND stock_movements.organization_id IS NULL;
          ALTER TABLE stock_movements ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS stock_movements_organization_idx ON stock_movements(organization_id);

          ALTER TABLE sales ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE sales SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND sales.organization_id IS NULL;
          ALTER TABLE sales ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS sales_organization_idx ON sales(organization_id);

          ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE sale_items SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND sale_items.organization_id IS NULL;
          ALTER TABLE sale_items ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS sale_items_organization_idx ON sale_items(organization_id);

          ALTER TABLE payments ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE payments SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND payments.organization_id IS NULL;
          ALTER TABLE payments ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS payments_organization_idx ON payments(organization_id);

          ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE audit_events SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND audit_events.organization_id IS NULL;
          ALTER TABLE audit_events ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS audit_events_organization_idx ON audit_events(organization_id);

          ALTER TABLE purchases ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE purchases SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND purchases.organization_id IS NULL;
          ALTER TABLE purchases ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS purchases_organization_idx ON purchases(organization_id);

          ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE purchase_items SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND purchase_items.organization_id IS NULL;
          ALTER TABLE purchase_items ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS purchase_items_organization_idx ON purchase_items(organization_id);

          ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE sale_returns SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND sale_returns.organization_id IS NULL;
          ALTER TABLE sale_returns ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS sale_returns_organization_idx ON sale_returns(organization_id);

          ALTER TABLE sale_return_items ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE sale_return_items SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND sale_return_items.organization_id IS NULL;
          ALTER TABLE sale_return_items ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS sale_return_items_organization_idx ON sale_return_items(organization_id);

          ALTER TABLE sale_refunds ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE sale_refunds SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND sale_refunds.organization_id IS NULL;
          ALTER TABLE sale_refunds ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS sale_refunds_organization_idx ON sale_refunds(organization_id);

          ALTER TABLE cash_register_sessions ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE cash_register_sessions SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND cash_register_sessions.organization_id IS NULL;
          ALTER TABLE cash_register_sessions ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS cash_register_sessions_organization_idx ON cash_register_sessions(organization_id);

          ALTER TABLE cash_register_entries ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE cash_register_entries SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND cash_register_entries.organization_id IS NULL;
          ALTER TABLE cash_register_entries ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS cash_register_entries_organization_idx ON cash_register_entries(organization_id);

          ALTER TABLE expenses ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE expenses SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND expenses.organization_id IS NULL;
          ALTER TABLE expenses ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS expenses_organization_idx ON expenses(organization_id);

          ALTER TABLE chart_of_accounts ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE chart_of_accounts SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND chart_of_accounts.organization_id IS NULL;
          ALTER TABLE chart_of_accounts ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS chart_of_accounts_organization_idx ON chart_of_accounts(organization_id);

          ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE journal_entries SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND journal_entries.organization_id IS NULL;
          ALTER TABLE journal_entries ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS journal_entries_organization_idx ON journal_entries(organization_id);

          ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE journal_lines SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND journal_lines.organization_id IS NULL;
          ALTER TABLE journal_lines ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS journal_lines_organization_idx ON journal_lines(organization_id);

          ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
          UPDATE supplier_payments SET organization_id=legacy.id FROM organizations legacy WHERE legacy.slug='legacy-super-store' AND supplier_payments.organization_id IS NULL;
          ALTER TABLE supplier_payments ALTER COLUMN organization_id SET NOT NULL;
          CREATE INDEX IF NOT EXISTS supplier_payments_organization_idx ON supplier_payments(organization_id);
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
