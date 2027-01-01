import type { DatabaseSync } from 'node:sqlite';
import { queryAll, queryOne } from './connection.js';

function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = queryAll<{ name: string }>(db, `PRAGMA table_info(${table})`);
  return new Set(rows.map((r) => r.name));
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = getTableColumns(db, table);
  if (!cols.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

function getTableSql(db: DatabaseSync, table: string): string {
  const row = queryOne<{ sql: string }>(
    db,
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    table
  );
  return row?.sql ?? '';
}

function migrateOrdersTableIfNeeded(db: DatabaseSync): void {
  const sql = getTableSql(db, 'orders');
  if (!sql) return;
  if (sql.includes("'epay_alipay'") && sql.includes('product_id') && sql.includes('credit_cents >= 0')) {
    return;
  }

  const existingCols = getTableColumns(db, 'orders');
  const sel = (col: string, fallbackSql: string) => (existingCols.has(col) ? col : fallbackSql);

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`
      CREATE TABLE orders_v2_new (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
        package_name TEXT NOT NULL,
        product_id TEXT,
        product_name TEXT NOT NULL DEFAULT '',
        product_type TEXT NOT NULL DEFAULT 'balance_pack' CHECK (product_type IN ('image_pack', 'video_pack', 'balance_pack')),
        payment_method TEXT NOT NULL CHECK (payment_method IN ('sandbox', 'bank_transfer', 'epay_alipay', 'epay_wxpay', 'qrcode_alipay', 'qrcode_wxpay')),
        payment_channel TEXT NOT NULL DEFAULT 'bank_transfer' CHECK (payment_channel IN ('sandbox', 'bank_transfer', 'epay_alipay', 'epay_wxpay', 'qrcode_alipay', 'qrcode_wxpay')),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        bonus_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0),
        credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
        grant_image_units INTEGER NOT NULL DEFAULT 0 CHECK (grant_image_units >= 0),
        grant_video_seconds INTEGER NOT NULL DEFAULT 0 CHECK (grant_video_seconds >= 0),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'rejected', 'cancelled')),
        bank_reference TEXT,
        external_trade_no TEXT,
        payer_note TEXT NOT NULL DEFAULT '',
        pay_url TEXT,
        note TEXT NOT NULL DEFAULT '',
        reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        review_note TEXT,
        created_at TEXT NOT NULL,
        paid_at TEXT,
        updated_at TEXT NOT NULL
      );

      INSERT INTO orders_v2_new (
        id, org_id, user_id, package_id, package_name,
        product_id, product_name, product_type,
        payment_method, payment_channel,
        amount_cents, bonus_cents, credit_cents,
        grant_image_units, grant_video_seconds,
        status, bank_reference, external_trade_no, payer_note, pay_url,
        note, reviewed_by, review_note, created_at, paid_at, updated_at
      )
      SELECT
        id, org_id, user_id, package_id, package_name,
        ${sel('product_id', 'NULL')},
        ${sel('product_name', 'package_name')},
        ${sel('product_type', "'balance_pack'")},
        payment_method,
        ${sel('payment_channel', 'payment_method')},
        amount_cents, bonus_cents, credit_cents,
        ${sel('grant_image_units', '0')},
        ${sel('grant_video_seconds', '0')},
        status, bank_reference,
        ${sel('external_trade_no', 'bank_reference')},
        ${sel('payer_note', 'note')},
        ${sel('pay_url', 'NULL')},
        note, reviewed_by, review_note, created_at, paid_at, updated_at
      FROM orders;

      DROP TABLE orders;
      ALTER TABLE orders_v2_new RENAME TO orders;
      CREATE INDEX IF NOT EXISTS idx_orders_org_created ON orders(org_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    `);
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateLedgerEntriesTableIfNeeded(db: DatabaseSync): void {
  const sql = getTableSql(db, 'ledger_entries');
  if (!sql) return;
  if (sql.includes("'topup_epay'") && sql.includes('billing_mode')) {
    return;
  }

  const existingCols = getTableColumns(db, 'ledger_entries');
  const sel = (col: string, fallbackSql: string) => (existingCols.has(col) ? col : fallbackSql);

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`
      CREATE TABLE ledger_entries_v2_new (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        type TEXT NOT NULL CHECK (type IN (
          'topup_sandbox', 'topup_bank', 'topup_epay', 'topup_qrcode', 'redeem', 'admin_adjust', 'quota_grant',
          'image_charge', 'image_refund', 'video_freeze', 'video_charge', 'video_refund',
          'quota_image_charge', 'quota_image_refund', 'quota_video_freeze', 'quota_video_charge', 'quota_video_refund'
        )),
        billing_mode TEXT NOT NULL DEFAULT 'balance' CHECK (billing_mode IN ('balance', 'quota')),
        amount_cents INTEGER NOT NULL,
        frozen_delta_cents INTEGER NOT NULL DEFAULT 0,
        billed_cents INTEGER NOT NULL DEFAULT 0,
        quota_delta INTEGER NOT NULL DEFAULT 0,
        quota_unit TEXT NOT NULL DEFAULT '',
        balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
        frozen_after_cents INTEGER NOT NULL CHECK (frozen_after_cents >= 0),
        reference_type TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        description TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      INSERT INTO ledger_entries_v2_new (
        id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
        quota_delta, quota_unit, balance_after_cents, frozen_after_cents,
        reference_type, reference_id, description, created_at
      )
      SELECT
        id, org_id, type,
        ${sel('billing_mode', "'balance'")},
        amount_cents, frozen_delta_cents, billed_cents,
        ${sel('quota_delta', '0')},
        ${sel('quota_unit', "''")},
        balance_after_cents, frozen_after_cents,
        reference_type, reference_id, description, created_at
      FROM ledger_entries;

      DROP TABLE ledger_entries;
      ALTER TABLE ledger_entries_v2_new RENAME TO ledger_entries;
      CREATE INDEX IF NOT EXISTS idx_ledger_org_created ON ledger_entries(org_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ledger_type ON ledger_entries(org_id, type);
    `);
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateUpstreamChannelsTableIfNeeded(db: DatabaseSync): void {
  const sql = getTableSql(db, 'upstream_channels');
  if (!sql) return;
  if (sql.includes('300000')) {
    return;
  }

  const existingCols = getTableColumns(db, 'upstream_channels');
  const sel = (col: string, fallbackSql: string) => (existingCols.has(col) ? col : fallbackSql);

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`
      CREATE TABLE upstream_channels_v2_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        channel_type TEXT NOT NULL CHECK (channel_type IN ('image', 'video', 'both')),
        protocol TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'kling_async', 'runway_async', 'custom_json')),
        base_url TEXT NOT NULL,
        auth_header TEXT NOT NULL DEFAULT 'Authorization',
        auth_prefix TEXT NOT NULL DEFAULT 'Bearer ',
        api_key_encrypted TEXT,
        api_key_last4 TEXT NOT NULL DEFAULT '',
        default_headers_json TEXT NOT NULL DEFAULT '{}',
        request_template_json TEXT NOT NULL DEFAULT '{}',
        response_mapping_json TEXT NOT NULL DEFAULT '{}',
        discovered_models_json TEXT NOT NULL DEFAULT '[]',
        cost_per_unit_cents INTEGER NOT NULL DEFAULT 0 CHECK (cost_per_unit_cents >= 0),
        weight INTEGER NOT NULL DEFAULT 100 CHECK (weight >= 1 AND weight <= 1000),
        timeout_ms INTEGER NOT NULL DEFAULT 120000 CHECK (timeout_ms >= 2000 AND timeout_ms <= 300000),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        last_test_status TEXT,
        last_test_latency_ms INTEGER,
        last_test_message TEXT,
        last_tested_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO upstream_channels_v2_new (
        id, name, channel_type, protocol, base_url, auth_header, auth_prefix,
        api_key_encrypted, api_key_last4, default_headers_json, request_template_json,
        response_mapping_json, discovered_models_json, cost_per_unit_cents, weight,
        timeout_ms, enabled, last_test_status, last_test_latency_ms, last_test_message,
        last_tested_at, created_at, updated_at
      )
      SELECT
        id, name, channel_type, protocol, base_url, auth_header, auth_prefix,
        api_key_encrypted, api_key_last4, default_headers_json, request_template_json,
        response_mapping_json, ${sel('discovered_models_json', "'[]'")}, cost_per_unit_cents, weight,
        timeout_ms, enabled, last_test_status, last_test_latency_ms, last_test_message,
        last_tested_at, created_at, updated_at
      FROM upstream_channels;

      DROP TABLE upstream_channels;
      ALTER TABLE upstream_channels_v2_new RENAME TO upstream_channels;
    `);
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateRedeemCodesTableIfNeeded(db: DatabaseSync): void {
  const sql = getTableSql(db, 'redeem_codes');
  if (!sql) return;
  if (
    sql.includes('grant_image_units') &&
    sql.includes('amount_cents >= 0') &&
    sql.includes("'unused'") &&
    sql.includes("'revoked'") &&
    sql.includes('batch_tag')
  ) {
    return;
  }

  const existingCols = getTableColumns(db, 'redeem_codes');
  const sel = (col: string, fallbackSql: string) => (existingCols.has(col) ? col : fallbackSql);
  const amountExpr = existingCols.has('amount_cents')
    ? existingCols.has('value_cents')
      ? 'COALESCE(amount_cents, value_cents, 0)'
      : 'COALESCE(amount_cents, 0)'
    : existingCols.has('value_cents')
      ? 'COALESCE(value_cents, 0)'
      : '0';

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`
      CREATE TABLE redeem_codes_v2_new (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        value_cents INTEGER NOT NULL DEFAULT 0 CHECK (value_cents >= 0),
        amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
        product_id TEXT,
        product_name TEXT NOT NULL DEFAULT '',
        product_type TEXT NOT NULL DEFAULT 'balance' CHECK (product_type IN ('image_pack', 'video_pack', 'balance_pack', 'balance')),
        grant_image_units INTEGER NOT NULL DEFAULT 0 CHECK (grant_image_units >= 0),
        grant_video_seconds INTEGER NOT NULL DEFAULT 0 CHECK (grant_video_seconds >= 0),
        quota_bucket TEXT NOT NULL DEFAULT 'balance_all',
        allowed_models_json TEXT NOT NULL DEFAULT '["*"]',
        batch_tag TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'unused' CHECK (status IN ('unused', 'active', 'redeemed', 'revoked', 'disabled', 'expired')),
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        redeemed_by_org_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
        redeemed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        redeemed_at TEXT,
        revoked_at TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL
      );

      INSERT INTO redeem_codes_v2_new (
        id, code, value_cents, amount_cents,
        product_id, product_name, product_type,
        grant_image_units, grant_video_seconds, quota_bucket, allowed_models_json, batch_tag,
        status, note, created_by, redeemed_by_org_id, redeemed_by_user_id,
        redeemed_at, revoked_at, expires_at, created_at
      )
      SELECT
        id,
        code,
        ${amountExpr},
        ${amountExpr},
        ${sel('product_id', 'NULL')},
        ${sel('product_name', "''")},
        ${sel('product_type', "'balance'")},
        ${sel('grant_image_units', '0')},
        ${sel('grant_video_seconds', '0')},
        ${sel('quota_bucket', "'balance_all'")},
        ${sel('allowed_models_json', '\'["*"]\'')},
        ${sel('batch_tag', "''")},
        CASE
          WHEN status = 'active' THEN 'unused'
          WHEN status = 'disabled' THEN 'revoked'
          ELSE status
        END,
        ${sel('note', "''")},
        ${sel('created_by', 'NULL')},
        ${sel('redeemed_by_org_id', 'NULL')},
        ${sel('redeemed_by_user_id', 'NULL')},
        ${sel('redeemed_at', 'NULL')},
        ${sel('revoked_at', 'NULL')},
        ${sel('expires_at', 'NULL')},
        created_at
      FROM redeem_codes;

      DROP TABLE redeem_codes;
      ALTER TABLE redeem_codes_v2_new RENAME TO redeem_codes;
      CREATE INDEX IF NOT EXISTS idx_redeem_codes_code ON redeem_codes(code);
      CREATE INDEX IF NOT EXISTS idx_redeem_codes_status ON redeem_codes(status);
      CREATE INDEX IF NOT EXISTS idx_redeem_codes_batch_tag ON redeem_codes(batch_tag);
      CREATE INDEX IF NOT EXISTS idx_redeem_codes_redeemed_org ON redeem_codes(redeemed_by_org_id, redeemed_at DESC);
    `);
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
      frozen_cents INTEGER NOT NULL DEFAULT 0 CHECK (frozen_cents >= 0),
      image_quota_remaining INTEGER NOT NULL DEFAULT 0 CHECK (image_quota_remaining >= 0),
      video_seconds_remaining INTEGER NOT NULL DEFAULT 0 CHECK (video_seconds_remaining >= 0),
      video_seconds_frozen INTEGER NOT NULL DEFAULT 0 CHECK (video_seconds_frozen >= 0),
      discount_bps INTEGER NOT NULL DEFAULT 10000 CHECK (discount_bps >= 1000 AND discount_bps <= 10000),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'org_owner' CHECK (role IN ('admin', 'org_owner', 'org_member')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      totp_secret_enc TEXT,
      totp_temp_secret_enc TEXT,
      totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1)),
      failed_login_count INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_users_org_id ON users(org_id);
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      ip_address TEXT NOT NULL,
      user_agent TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);

    CREATE TABLE IF NOT EXISTS upstream_channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      channel_type TEXT NOT NULL CHECK (channel_type IN ('image', 'video', 'both')),
      protocol TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'kling_async', 'runway_async', 'custom_json')),
      base_url TEXT NOT NULL,
      auth_header TEXT NOT NULL DEFAULT 'Authorization',
      auth_prefix TEXT NOT NULL DEFAULT 'Bearer ',
      api_key_encrypted TEXT,
      api_key_last4 TEXT NOT NULL DEFAULT '',
      default_headers_json TEXT NOT NULL DEFAULT '{}',
      request_template_json TEXT NOT NULL DEFAULT '{}',
      response_mapping_json TEXT NOT NULL DEFAULT '{}',
      discovered_models_json TEXT NOT NULL DEFAULT '[]',
      cost_per_unit_cents INTEGER NOT NULL DEFAULT 0 CHECK (cost_per_unit_cents >= 0),
      weight INTEGER NOT NULL DEFAULT 100 CHECK (weight >= 1 AND weight <= 1000),
      timeout_ms INTEGER NOT NULL DEFAULT 120000 CHECK (timeout_ms >= 2000 AND timeout_ms <= 300000),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      auto_sync_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_sync_enabled IN (0, 1)),
      sync_interval_sec INTEGER NOT NULL DEFAULT 60 CHECK (sync_interval_sec >= 30 AND sync_interval_sec <= 3600),
      model_filter_include TEXT NOT NULL DEFAULT '',
      model_filter_exclude TEXT NOT NULL DEFAULT '',
      last_sync_at TEXT,
      last_sync_summary TEXT,
      last_test_status TEXT,
      last_test_latency_ms INTEGER,
      last_test_message TEXT,
      last_tested_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      unit_type TEXT NOT NULL CHECK (unit_type IN ('image', 'video')),
      billing_unit TEXT NOT NULL DEFAULT '',
      price_per_unit_cents INTEGER NOT NULL CHECK (price_per_unit_cents > 0),
      description TEXT NOT NULL,
      badge TEXT NOT NULL DEFAULT '',
      avg_latency_sec INTEGER NOT NULL DEFAULT 3,
      supported_resolutions_json TEXT NOT NULL,
      default_resolution TEXT NOT NULL,
      pricing_matrix_json TEXT NOT NULL DEFAULT '{}',
      supports_audio INTEGER NOT NULL DEFAULT 0 CHECK (supports_audio IN (0, 1)),
      quota_multipliers_json TEXT NOT NULL DEFAULT '{}',
      api_aliases_json TEXT NOT NULL DEFAULT '[]',
      features_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      provider_type TEXT NOT NULL DEFAULT 'builtin' CHECK (provider_type IN ('builtin', 'openai_compatible', 'custom_http')),
      upstream_url TEXT,
      upstream_model TEXT,
      upstream_api_key_enc TEXT,
      channel_id TEXT,
      upstream_model_id TEXT,
      fallback_channel_id TEXT,
      auto_synced INTEGER NOT NULL DEFAULT 0 CHECK (auto_synced IN (0, 1)),
      price_locked INTEGER NOT NULL DEFAULT 0 CHECK (price_locked IN (0, 1)),
      sales_count INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS packages (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      pay_amount_cents INTEGER NOT NULL CHECK (pay_amount_cents > 0),
      bonus_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0),
      credit_cents INTEGER NOT NULL CHECK (credit_cents > 0),
      badge TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL,
      features_json TEXT NOT NULL DEFAULT '[]',
      sort_order INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive'))
    );

    CREATE TABLE IF NOT EXISTS store_products (
      id TEXT PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      product_type TEXT NOT NULL CHECK (product_type IN ('image_pack', 'video_pack', 'balance_pack')),
      price_cents INTEGER NOT NULL CHECK (price_cents > 0),
      original_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (original_price_cents >= 0),
      grant_balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (grant_balance_cents >= 0),
      grant_image_units INTEGER NOT NULL DEFAULT 0 CHECK (grant_image_units >= 0),
      grant_video_seconds INTEGER NOT NULL DEFAULT 0 CHECK (grant_video_seconds >= 0),
      allowed_models_json TEXT NOT NULL DEFAULT '["*"]',
      quota_bucket TEXT NOT NULL DEFAULT 'balance_all',
      badge TEXT NOT NULL DEFAULT '',
      features_json TEXT NOT NULL DEFAULT '[]',
      buy_url TEXT NOT NULL DEFAULT '',
      sales_count INTEGER NOT NULL DEFAULT 0 CHECK (sales_count >= 0),
      sort_order INTEGER NOT NULL DEFAULT 100,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payment_configs (
      provider TEXT PRIMARY KEY CHECK (provider IN ('epay', 'qrcode', 'bank_transfer', 'card_redeem')),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      config_json TEXT NOT NULL DEFAULT '{}',
      secret_encrypted TEXT,
      secret_last4 TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL,
      rate_limit_rpm INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit_rpm >= 1 AND rate_limit_rpm <= 600),
      monthly_limit_cents INTEGER CHECK (monthly_limit_cents IS NULL OR monthly_limit_cents >= 0),
      allowed_ips_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'revoked')),
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_api_keys_org_id ON api_keys(org_id);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

    CREATE TABLE IF NOT EXISTS admin_api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL,
      rate_limit_rpm INTEGER NOT NULL DEFAULT 120 CHECK (rate_limit_rpm >= 1 AND rate_limit_rpm <= 1200),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_admin_api_keys_hash ON admin_api_keys(key_hash);

    CREATE TABLE IF NOT EXISTS api_key_monthly_usage (
      api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      month_key TEXT NOT NULL,
      spent_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
      PRIMARY KEY (api_key_id, month_key)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
      source TEXT NOT NULL DEFAULT 'playground' CHECK (source IN ('playground', 'api')),
      model_id TEXT NOT NULL REFERENCES models(id),
      model_name TEXT NOT NULL,
      unit_type TEXT NOT NULL CHECK (unit_type IN ('image', 'video')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
      prompt TEXT NOT NULL,
      negative_prompt TEXT NOT NULL DEFAULT '',
      resolution TEXT NOT NULL,
      style TEXT NOT NULL DEFAULT 'cinematic',
      fps INTEGER,
      requested_quantity INTEGER NOT NULL CHECK (requested_quantity > 0),
      actual_quantity INTEGER NOT NULL DEFAULT 0 CHECK (actual_quantity >= 0),
      unit_adjusted_cents INTEGER NOT NULL CHECK (unit_adjusted_cents > 0),
      discount_bps INTEGER NOT NULL CHECK (discount_bps >= 1000 AND discount_bps <= 10000),
      estimated_cost_cents INTEGER NOT NULL CHECK (estimated_cost_cents >= 0),
      frozen_cents INTEGER NOT NULL DEFAULT 0 CHECK (frozen_cents >= 0),
      actual_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (actual_cost_cents >= 0),
      refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
      billing_mode TEXT NOT NULL DEFAULT 'balance' CHECK (billing_mode IN ('balance', 'quota')),
      with_audio INTEGER NOT NULL DEFAULT 1 CHECK (with_audio IN (0, 1)),
      quota_bucket TEXT,
      quota_units_used INTEGER NOT NULL DEFAULT 0 CHECK (quota_units_used >= 0),
      quota_units_frozen INTEGER NOT NULL DEFAULT 0 CHECK (quota_units_frozen >= 0),
      quota_units_refunded INTEGER NOT NULL DEFAULT 0 CHECK (quota_units_refunded >= 0),
      channel_id TEXT,
      upstream_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (upstream_cost_cents >= 0),
      outputs_json TEXT NOT NULL DEFAULT '[]',
      poster_url TEXT,
      error_message TEXT,
      reference_count INTEGER NOT NULL DEFAULT 0,
      project_id TEXT,
      flow_mode TEXT NOT NULL DEFAULT 'standard',
      stack_id TEXT,
      parent_job_id TEXT,
      params_json TEXT NOT NULL DEFAULT '{}',
      is_favorite INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      deleted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_org_created ON jobs(org_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN (
        'topup_sandbox', 'topup_bank', 'topup_epay', 'topup_qrcode', 'redeem', 'admin_adjust', 'quota_grant',
        'image_charge', 'image_refund', 'video_freeze', 'video_charge', 'video_refund',
        'quota_image_charge', 'quota_image_refund', 'quota_video_freeze', 'quota_video_charge', 'quota_video_refund'
      )),
      billing_mode TEXT NOT NULL DEFAULT 'balance' CHECK (billing_mode IN ('balance', 'quota')),
      amount_cents INTEGER NOT NULL,
      frozen_delta_cents INTEGER NOT NULL DEFAULT 0,
      billed_cents INTEGER NOT NULL DEFAULT 0,
      quota_delta INTEGER NOT NULL DEFAULT 0,
      quota_unit TEXT NOT NULL DEFAULT '',
      balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
      frozen_after_cents INTEGER NOT NULL CHECK (frozen_after_cents >= 0),
      reference_type TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ledger_org_created ON ledger_entries(org_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ledger_type ON ledger_entries(org_id, type);

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
      package_name TEXT NOT NULL,
      product_id TEXT,
      product_name TEXT NOT NULL DEFAULT '',
      product_type TEXT NOT NULL DEFAULT 'balance_pack' CHECK (product_type IN ('image_pack', 'video_pack', 'balance_pack')),
      payment_method TEXT NOT NULL CHECK (payment_method IN ('sandbox', 'bank_transfer', 'epay_alipay', 'epay_wxpay', 'qrcode_alipay', 'qrcode_wxpay')),
      payment_channel TEXT NOT NULL DEFAULT 'bank_transfer' CHECK (payment_channel IN ('sandbox', 'bank_transfer', 'epay_alipay', 'epay_wxpay', 'qrcode_alipay', 'qrcode_wxpay')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      bonus_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0),
      credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
      grant_image_units INTEGER NOT NULL DEFAULT 0 CHECK (grant_image_units >= 0),
      grant_video_seconds INTEGER NOT NULL DEFAULT 0 CHECK (grant_video_seconds >= 0),
      allowed_models_json TEXT NOT NULL DEFAULT '["*"]',
      quota_bucket TEXT NOT NULL DEFAULT 'balance_all',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'rejected', 'cancelled')),
      bank_reference TEXT,
      external_trade_no TEXT,
      payer_note TEXT NOT NULL DEFAULT '',
      pay_url TEXT,
      note TEXT NOT NULL DEFAULT '',
      reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      review_note TEXT,
      created_at TEXT NOT NULL,
      paid_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orders_org_created ON orders(org_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

    CREATE TABLE IF NOT EXISTS redeem_codes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      value_cents INTEGER NOT NULL DEFAULT 0 CHECK (value_cents >= 0),
      amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
      product_id TEXT,
      product_name TEXT NOT NULL DEFAULT '',
      product_type TEXT NOT NULL DEFAULT 'balance' CHECK (product_type IN ('image_pack', 'video_pack', 'balance_pack', 'balance')),
      grant_image_units INTEGER NOT NULL DEFAULT 0 CHECK (grant_image_units >= 0),
      grant_video_seconds INTEGER NOT NULL DEFAULT 0 CHECK (grant_video_seconds >= 0),
      quota_bucket TEXT NOT NULL DEFAULT 'balance_all',
      allowed_models_json TEXT NOT NULL DEFAULT '["*"]',
      batch_tag TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'unused' CHECK (status IN ('unused', 'active', 'redeemed', 'revoked', 'disabled', 'expired')),
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      redeemed_by_org_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
      redeemed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      redeemed_at TEXT,
      revoked_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_redeem_codes_code ON redeem_codes(code);

    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      tax_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      email TEXT NOT NULL,
      invoice_type TEXT NOT NULL DEFAULT 'vat_normal' CHECK (invoice_type IN ('vat_normal', 'vat_special')),
      status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('pending', 'issued', 'voided')),
      invoice_no TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_invoices_org_created ON invoices(org_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      events_json TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      signing_secret_enc TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      last_delivery_status INTEGER,
      last_delivery_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_webhooks_org_id ON webhooks(org_id);

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      scope_key TEXT NOT NULL,
      idem_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed')),
      response_status INTEGER,
      response_body TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope_key, idem_key)
    );

    CREATE TABLE IF NOT EXISTS org_quota_buckets (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      bucket_key TEXT NOT NULL,
      unit_type TEXT NOT NULL CHECK (unit_type IN ('image', 'video')),
      allowed_models_json TEXT NOT NULL,
      remaining INTEGER NOT NULL DEFAULT 0 CHECK (remaining >= 0),
      frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen >= 0),
      total_granted INTEGER NOT NULL DEFAULT 0 CHECK (total_granted >= 0),
      updated_at TEXT NOT NULL,
      UNIQUE(org_id, bucket_key)
    );

    CREATE INDEX IF NOT EXISTS idx_org_quota_buckets_org ON org_quota_buckets(org_id, unit_type);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      org_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_email TEXT NOT NULL DEFAULT '',
      actor_type TEXT NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user', 'api_key', 'system', 'anonymous')),
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL DEFAULT '',
      resource_id TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'failure')),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_org_created ON audit_logs(org_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

    CREATE TABLE IF NOT EXISTS batch_jobs (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      model_id TEXT NOT NULL,
      resolution TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL DEFAULT '1:1',
      reference_asset_ids_json TEXT NOT NULL DEFAULT '[]',
      style TEXT NOT NULL DEFAULT 'studio',
      negative_prompt TEXT NOT NULL DEFAULT '',
      concurrency INTEGER NOT NULL CHECK (concurrency >= 1 AND concurrency <= 50),
      total_items INTEGER NOT NULL CHECK (total_items >= 1),
      completed_items INTEGER NOT NULL DEFAULT 0 CHECK (completed_items >= 0),
      succeeded_items INTEGER NOT NULL DEFAULT 0 CHECK (succeeded_items >= 0),
      failed_items INTEGER NOT NULL DEFAULT 0 CHECK (failed_items >= 0),
      cancelled_items INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_items >= 0),
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('queued', 'running', 'completed', 'partial_failed', 'failed', 'cancelled')),
      estimated_unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (estimated_unit_cost_cents >= 0),
      total_charged_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_charged_cents >= 0),
      total_quota_used INTEGER NOT NULL DEFAULT 0 CHECK (total_quota_used >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_batch_jobs_org_created ON batch_jobs(org_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS batch_items (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL REFERENCES batch_jobs(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      job_id TEXT,
      filename TEXT,
      width INTEGER NOT NULL DEFAULT 0 CHECK (width >= 0),
      height INTEGER NOT NULL DEFAULT 0 CHECK (height >= 0),
      size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
      billing_mode TEXT NOT NULL DEFAULT 'none' CHECK (billing_mode IN ('quota', 'balance', 'none')),
      quota_bucket TEXT,
      quota_units_used INTEGER NOT NULL DEFAULT 0 CHECK (quota_units_used >= 0),
      cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
      error_message TEXT,
      started_at TEXT,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_batch_items_batch_seq ON batch_items(batch_id, seq ASC);

    CREATE TABLE IF NOT EXISTS flow_projects (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      aspect_ratio TEXT NOT NULL DEFAULT '16:9',
      cover_url TEXT,
      settings_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_projects_org ON flow_projects(org_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS flow_assets (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      project_id TEXT REFERENCES flow_projects(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'ingredient',
      description TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL DEFAULT 'upload',
      source_job_id TEXT,
      storage_dir TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_assets_org_proj ON flow_assets(org_id, project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_flow_assets_storage_dir ON flow_assets(storage_dir);

    CREATE TABLE IF NOT EXISTS flow_scene_clips (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES flow_projects(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      output_index INTEGER NOT NULL DEFAULT 0,
      media_type TEXT NOT NULL DEFAULT 'video',
      title TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      duration_sec REAL NOT NULL DEFAULT 5,
      trim_start_sec REAL NOT NULL DEFAULT 0,
      trim_end_sec REAL NOT NULL DEFAULT 5,
      transition TEXT NOT NULL DEFAULT 'cut',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_clips_proj_pos ON flow_scene_clips(project_id, position ASC);

    CREATE TABLE IF NOT EXISTS flow_exports (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES flow_projects(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      export_type TEXT NOT NULL DEFAULT 'mp4',
      status TEXT NOT NULL DEFAULT 'queued',
      progress INTEGER NOT NULL DEFAULT 0,
      resolution TEXT NOT NULL DEFAULT '1080p',
      aspect_ratio TEXT NOT NULL DEFAULT '16:9',
      fps INTEGER NOT NULL DEFAULT 24,
      clip_count INTEGER NOT NULL DEFAULT 0,
      total_duration_sec REAL NOT NULL DEFAULT 0,
      output_dir TEXT,
      output_filename TEXT,
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_flow_exports_proj ON flow_exports(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_flow_exports_output_dir ON flow_exports(output_dir);

    CREATE TABLE IF NOT EXISTS gallery_marks (
      user_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      favorite INTEGER NOT NULL DEFAULT 0,
      folder TEXT NOT NULL DEFAULT '',
      trashed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, job_id, idx)
    );
  `);

  // ===== 平滑无损幂等列/表迁移（兼容已有线上 V1 SQLite 数据库） =====
  ensureColumn(db, 'organizations', 'image_quota_remaining', 'INTEGER NOT NULL DEFAULT 0 CHECK (image_quota_remaining >= 0)');
  ensureColumn(db, 'organizations', 'video_seconds_remaining', 'INTEGER NOT NULL DEFAULT 0 CHECK (video_seconds_remaining >= 0)');
  ensureColumn(db, 'organizations', 'video_seconds_frozen', 'INTEGER NOT NULL DEFAULT 0 CHECK (video_seconds_frozen >= 0)');

  ensureColumn(db, 'models', 'channel_id', 'TEXT');
  ensureColumn(db, 'models', 'upstream_model_id', 'TEXT');
  ensureColumn(db, 'models', 'fallback_channel_id', 'TEXT');
  ensureColumn(db, 'models', 'badge', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'models', 'sales_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'models', 'sort_order', 'INTEGER NOT NULL DEFAULT 100');
  ensureColumn(db, 'models', 'pricing_matrix_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'models', 'supports_audio', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'models', 'quota_multipliers_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'models', 'api_aliases_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'models', 'auto_synced', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'models', 'price_locked', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'models', 'billing_unit', "TEXT NOT NULL DEFAULT ''");

  ensureColumn(db, 'store_products', 'allowed_models_json', 'TEXT NOT NULL DEFAULT \'["*"]\'');
  ensureColumn(db, 'store_products', 'quota_bucket', "TEXT NOT NULL DEFAULT 'balance_all'");
  ensureColumn(db, 'store_products', 'buy_url', "TEXT NOT NULL DEFAULT ''");

  ensureColumn(db, 'jobs', 'billing_mode', "TEXT NOT NULL DEFAULT 'balance'");
  ensureColumn(db, 'jobs', 'with_audio', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'jobs', 'quota_bucket', 'TEXT');
  ensureColumn(db, 'jobs', 'quota_units_used', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'jobs', 'quota_units_frozen', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'jobs', 'quota_units_refunded', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'jobs', 'channel_id', 'TEXT');
  ensureColumn(db, 'jobs', 'upstream_cost_cents', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'jobs', 'project_id', 'TEXT');
  ensureColumn(db, 'jobs', 'flow_mode', "TEXT NOT NULL DEFAULT 'standard'");
  ensureColumn(db, 'jobs', 'stack_id', 'TEXT');
  ensureColumn(db, 'jobs', 'parent_job_id', 'TEXT');
  ensureColumn(db, 'jobs', 'params_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'jobs', 'is_favorite', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'jobs', 'deleted_at', 'TEXT');
  ensureColumn(db, 'jobs', 'reference_count', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_jobs_project_created ON jobs(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_stack ON jobs(stack_id);
  `);

  migrateOrdersTableIfNeeded(db);
  ensureColumn(db, 'orders', 'allowed_models_json', 'TEXT NOT NULL DEFAULT \'["*"]\'');
  ensureColumn(db, 'orders', 'quota_bucket', "TEXT NOT NULL DEFAULT 'balance_all'");
  migrateLedgerEntriesTableIfNeeded(db);
  migrateUpstreamChannelsTableIfNeeded(db);
  migrateRedeemCodesTableIfNeeded(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_code ON redeem_codes(code);
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_status ON redeem_codes(status);
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_batch_tag ON redeem_codes(batch_tag);
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_redeemed_org ON redeem_codes(redeemed_by_org_id, redeemed_at DESC);
  `);
  ensureColumn(db, 'upstream_channels', 'discovered_models_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'upstream_channels', 'auto_sync_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'upstream_channels', 'sync_interval_sec', 'INTEGER NOT NULL DEFAULT 60');
  ensureColumn(db, 'upstream_channels', 'model_filter_include', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'upstream_channels', 'model_filter_exclude', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'upstream_channels', 'last_sync_at', 'TEXT');
  ensureColumn(db, 'upstream_channels', 'last_sync_summary', 'TEXT');

  ensureColumn(db, 'batch_jobs', 'aspect_ratio', "TEXT NOT NULL DEFAULT '1:1'");
  ensureColumn(db, 'batch_jobs', 'reference_asset_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'batch_jobs', 'reference_digest', 'TEXT');
  ensureColumn(db, 'batch_jobs', 'mixed_ratios', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'batch_items', 'requested_resolution', 'TEXT');
}
