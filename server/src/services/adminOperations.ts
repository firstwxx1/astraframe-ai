import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { queryAll, queryOne } from '../db/connection.js';

const dayMs = 86_400_000;
const beijingOffset = 8 * 3_600_000;

// Timestamps are stored as UTC ISO strings. Keep the WHERE clause indexable.
function startOfPeriod(days: number, now: number): string {
  const midnight = Math.floor((now + beijingOffset) / dayMs) * dayMs - beijingOffset;
  return new Date(midnight - (days - 1) * dayMs).toISOString();
}

const filtersSchema = z.object({
  status: z.enum(['queued', 'processing', 'active', 'succeeded', 'failed']).optional(),
  unit_type: z.enum(['image', 'video']).optional(),
  days: z.enum(['1', '7', '14', '30']).optional(),
  q: z.string().trim().max(120).optional(),
  org_id: z.string().trim().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
});

export interface AdminJobRow {
  id: string;
  model_id: string;
  model_name: string;
  org_id: string;
  org_name: string;
  unit_type: 'image' | 'video';
  source: string;
  status: 'queued' | 'processing' | 'succeeded' | 'failed';
  progress: number;
  resolution: string;
  reference_count: number;
  requested_quantity: number;
  actual_quantity: number;
  billing_mode: string;
  actual_cost_cents: number;
  refunded_cents: number;
  quota_units_used: number;
  quota_units_refunded: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  is_batch: boolean;
}

type RawAdminJobRow = Omit<AdminJobRow, 'is_batch'> & { is_batch: number };

function loadAdminJobRows(
  db: DatabaseSync,
  where: string,
  params: Array<string | number>,
  limit: number,
  offset: number
): AdminJobRow[] {
  // Project only operational metadata. Prompts, media, API credentials and raw errors stay private.
  const result = queryAll<RawAdminJobRow>(
    db,
    `SELECT j.id, j.model_id, j.model_name, j.org_id, o.name AS org_name,
            j.unit_type, j.source, j.status, j.progress, j.resolution,
            COALESCE(j.reference_count, 0) AS reference_count,
            j.requested_quantity, j.actual_quantity, j.billing_mode,
            j.actual_cost_cents, j.refunded_cents, j.quota_units_used, j.quota_units_refunded,
            j.created_at, j.started_at, j.completed_at,
            EXISTS (SELECT 1 FROM batch_items b WHERE b.job_id = j.id) AS is_batch
     FROM jobs j
     JOIN organizations o ON o.id = j.org_id
     ${where}
     ORDER BY j.created_at DESC, j.id DESC
     LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset
  );
  return result.map((row) => ({ ...row, is_batch: Boolean(row.is_batch) }));
}

export interface AdminJobListResult {
  items: AdminJobRow[];
  total: number;
  counts: {
    queued: number;
    processing: number;
    succeeded: number;
    failed: number;
  };
}

export function adminJobList(db: DatabaseSync, query: unknown, now = Date.now()): AdminJobListResult {
  const { status, unit_type, days, q, org_id, limit, offset } = filtersSchema.parse(query);
  const terms = ['j.created_at <= ?'];
  const params: Array<string | number> = [new Date(now).toISOString()];

  if (unit_type) {
    terms.push('j.unit_type = ?');
    params.push(unit_type);
  }
  if (days) {
    terms.push('j.created_at >= ?');
    params.push(startOfPeriod(Number(days), now));
  }
  if (org_id) {
    terms.push('j.org_id = ?');
    params.push(org_id);
  }
  if (q) {
    const keys = ['j.id', 'j.model_name', 'j.model_id', 'j.org_id', 'o.name'];
    terms.push(`(${keys.map((key) => `instr(lower(${key}), lower(?)) > 0`).join(' OR ')})`);
    params.push(...keys.map(() => q));
  }

  const where = () => `WHERE ${terms.join(' AND ')}`;
  const counts: Record<'queued' | 'processing' | 'succeeded' | 'failed', number> = {
    queued: 0,
    processing: 0,
    succeeded: 0,
    failed: 0,
  };

  const byStatus = queryAll<{ status: 'queued' | 'processing' | 'succeeded' | 'failed'; n: number }>(
    db,
    `SELECT j.status, count(*) AS n
     FROM jobs j ${q ? 'JOIN organizations o ON o.id = j.org_id' : ''}
     ${where()}
     GROUP BY j.status`,
    ...params
  );
  for (const row of byStatus) {
    if (row.status in counts) {
      counts[row.status] = row.n;
    }
  }

  if (status === 'active') {
    terms.push("j.status IN ('queued', 'processing')");
  } else if (status) {
    terms.push('j.status = ?');
    params.push(status);
  }

  const total =
    status === 'active'
      ? counts.queued + counts.processing
      : status
        ? counts[status]
        : byStatus.reduce((sum, row) => sum + row.n, 0);

  return {
    items: loadAdminJobRows(db, where(), params, limit, offset),
    total,
    counts,
  };
}

export interface AdminOperationsDailyRow {
  date: string;
  images: number;
  seconds: number;
  spend: number;
  tasks: number;
  succeeded: number;
  failed: number;
}

export interface AdminOperationsResult {
  daily: AdminOperationsDailyRow[];
  codes: {
    unused: number;
    redeemed: number;
    revoked: number;
    expired: number;
  };
  active: number;
  recent: AdminJobRow[];
}

export function adminOperations(db: DatabaseSync, now = Date.now()): AdminOperationsResult {
  const since = startOfPeriod(14, now);
  const until = new Date(now).toISOString();

  const series = queryAll<AdminOperationsDailyRow>(
    db,
    `SELECT date(created_at, '+8 hours') AS date,
            count(*) AS tasks,
            COALESCE(SUM(status = 'succeeded'), 0) AS succeeded,
            COALESCE(SUM(status = 'failed'), 0) AS failed,
            COALESCE(SUM(CASE WHEN status = 'succeeded' AND unit_type = 'image' THEN actual_quantity ELSE 0 END), 0) AS images,
            COALESCE(SUM(CASE WHEN status = 'succeeded' AND unit_type = 'video' THEN actual_quantity ELSE 0 END), 0) AS seconds,
            COALESCE(SUM(CASE WHEN status = 'succeeded' THEN actual_cost_cents ELSE 0 END), 0) AS spend
     FROM jobs
     WHERE created_at BETWEEN ? AND ?
     GROUP BY date`,
    since,
    until
  );

  const daily: AdminOperationsDailyRow[] = Array.from({ length: 14 }, (_, i) => {
    const date = new Date(now + beijingOffset - (13 - i) * dayMs).toISOString().slice(0, 10);
    return (
      series.find((r) => r.date === date) ?? {
        date,
        images: 0,
        seconds: 0,
        spend: 0,
        tasks: 0,
        succeeded: 0,
        failed: 0,
      }
    );
  });

  const codes = queryOne<{
    unused: number;
    redeemed: number;
    revoked: number;
    expired: number;
  }>(
    db,
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('unused', 'active') AND (expires_at IS NULL OR expires_at > ?)) AS unused,
       COUNT(*) FILTER (WHERE status = 'redeemed') AS redeemed,
       COUNT(*) FILTER (WHERE status IN ('revoked', 'disabled')) AS revoked,
       COUNT(*) FILTER (WHERE status = 'expired' OR (status IN ('unused', 'active') AND expires_at <= ?)) AS expired
     FROM redeem_codes`,
    until,
    until
  ) ?? { unused: 0, redeemed: 0, revoked: 0, expired: 0 };

  const active =
    queryOne<{ n: number }>(
      db,
      "SELECT count(*) AS n FROM jobs WHERE status IN ('queued', 'processing') AND created_at <= ?",
      until
    )?.n ?? 0;

  return {
    daily,
    codes,
    active,
    recent: loadAdminJobRows(db, 'WHERE j.created_at <= ?', [until], 5, 0),
  };
}
