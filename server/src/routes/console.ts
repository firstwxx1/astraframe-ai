import net from 'node:net';
import { raw, Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne } from '../db/connection.js';
import { createRequireSessionMiddleware, requireCsrfMiddleware } from '../middleware/auth.js';
import { AppError, asyncHandler, paramStr } from '../middleware/errorHandler.js';
import {
  decryptSecret,
  encryptSecret,
  generateId,
  generateRandomHex,
  sha256Hex,
} from '../security/crypto.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import { recordAuditLog } from '../services/audit.js';
import {
  currentMonthKey,
  extractIdempotencyKey,
  formatOrgAssets,
  listOrgQuotaBuckets,
  type OrgRow,
} from '../services/billing.js';
import { imageResolution } from '../services/imageSizes.js';
import { formatJobRow, type JobRow, type JobRunner } from '../services/jobRunner.js';
import { readEditForm } from '../services/referenceImage.js';
import { sendSignedWebhook, type WebhookRow } from '../services/webhookDispatcher.js';
import { createGalleryRouter } from './gallery.js';

const VALID_SCOPES = ['images:generate', 'videos:generate', 'billing:read'] as const;
const VALID_WEBHOOK_EVENTS = ['job.succeeded', 'job.failed', 'order.paid'] as const;

const FORBIDDEN_PRICE_FIELDS = [
  'price',
  'price_cents',
  'cost_cents',
  'total_cents',
  'unit_price',
  'unit_price_cents',
  'unit_adjusted_cents',
  'discount_bps',
  'frozen_cents',
  'amount_cents',
];

function rejectClientPriceTampering(rawBody: unknown): void {
  if (!rawBody || typeof rawBody !== 'object') return;
  const obj = rawBody as Record<string, unknown>;
  for (const field of FORBIDDEN_PRICE_FIELDS) {
    if (field in obj && obj[field] !== undefined) {
      throw new AppError(
        400,
        'CLIENT_PRICE_OVERRIDE_FORBIDDEN',
        `禁止客户端传入计费字段 ${field}，所有费用由服务端严格依据模型定价重算`
      );
    }
  }
}

function validateIpOrCidrList(ips: string[]): boolean {
  for (const raw of ips) {
    const item = raw.trim();
    if (!item) return false;
    if (item.includes('/')) {
      const [ip, prefixStr] = item.split('/');
      const prefix = Number(prefixStr);
      if (!net.isIPv4(ip) || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
        return false;
      }
    } else if (net.isIP(item) === 0) {
      return false;
    }
  }
  return true;
}

const createKeySchema = z.object({
  name: z.string().trim().min(1, '请输入 API Key 名称').max(64),
  scopes: z.array(z.enum(VALID_SCOPES)).min(1, '至少选择一个权限 Scope').default(['images:generate', 'videos:generate', 'billing:read']),
  rate_limit_rpm: z.number().int().min(1).max(600).default(60),
  monthly_limit_cents: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  allowed_ips: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
});

const patchKeySchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  scopes: z.array(z.enum(VALID_SCOPES)).min(1).optional(),
  rate_limit_rpm: z.number().int().min(1).max(600).optional(),
  monthly_limit_cents: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  allowed_ips: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

const playgroundImageSchema = z.object({
  model_id: z.string().min(1).max(64),
  prompt: z.string().trim().min(1, '请输入正向提示词').max(32000, '正向提示词最长支持 32000 个字符'),
  negative_prompt: z.string().trim().max(4000, '负向提示词最长支持 4000 个字符').default(''),
  resolution: imageResolution.optional(),
  n: z.number().int('张数必须为整数').min(1, '至少生成 1 张').max(8, '单次最多生成 8 张').default(1),
  style: z.string().trim().max(40).default('studio'),
});

const playgroundVideoSchema = z.object({
  model_id: z.string().min(1).max(64),
  prompt: z.string().trim().min(1, '请输入视频脚本提示词').max(32000, '视频脚本提示词最长支持 32000 个字符'),
  negative_prompt: z.string().trim().max(4000, '负向提示词最长支持 4000 个字符').default(''),
  resolution: z.enum(['360p', '720p', '1080p', '4K']).optional(),
  duration_seconds: z.number().int('时长必须为整数秒').min(2, '最短 2 秒').max(8, '最长 8 秒').default(5),
  with_audio: z.boolean().optional(),
  withAudio: z.boolean().optional(),
  fps: z.union([z.literal(8), z.literal(16), z.literal(24), z.literal(30)]).default(24),
  style: z.string().trim().max(40).default('cinematic'),
});

const createWebhookSchema = z.object({
  url: z.string().trim().min(1, '请输入 Webhook 回调 URL').max(2048),
  events: z.array(z.enum(VALID_WEBHOOK_EVENTS)).min(1).default(['job.succeeded', 'job.failed']),
  description: z.string().trim().max(120).default(''),
});

export function createConsoleRouter(
  db: DatabaseSync,
  config: AppConfig,
  jobRunner: JobRunner
): Router {
  const router = Router();
  const requireSession = createRequireSessionMiddleware(db);

  router.use(requireSession);
  router.use(requireCsrfMiddleware);
  router.use('/library', createGalleryRouter(db, config));

  // ======================== 控制台总览 ========================
  router.get(
    '/overview',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', s.orgId);
      if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');

      const monthPrefix = `${currentMonthKey()}%`;
      const monthSpend = queryOne<{ total: number }>(
        db,
        `SELECT COALESCE(SUM(billed_cents), 0) AS total
         FROM ledger_entries
         WHERE org_id = ? AND created_at LIKE ?`,
        s.orgId,
        monthPrefix
      )?.total ?? 0;

      const jobStats = queryOne<{
        total_jobs: number;
        succeeded_jobs: number;
        total_images: number;
        total_video_sec: number;
      }>(
        db,
        `SELECT
           COUNT(*) AS total_jobs,
           SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded_jobs,
           COALESCE(SUM(CASE WHEN unit_type = 'image' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS total_images,
           COALESCE(SUM(CASE WHEN unit_type = 'video' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS total_video_sec
         FROM jobs
         WHERE org_id = ?`,
        s.orgId
      );

      const activeKeys = queryOne<{ cnt: number }>(
        db,
        "SELECT COUNT(*) AS cnt FROM api_keys WHERE org_id = ? AND status = 'active'",
        s.orgId
      )?.cnt ?? 0;

      // 近 14 天趋势
      const days: string[] = [];
      for (let i = 13; i >= 0; i--) {
        const d = new Date(Date.now() - i * 86_400_000);
        days.push(d.toISOString().slice(0, 10));
      }

      const startDay = `${days[0]}T00:00:00.000Z`;
      const dailyJobRows = queryAll<{
        day: string;
        spend_cents: number;
        images_count: number;
        video_seconds: number;
        jobs_count: number;
      }>(
        db,
        `SELECT
           substr(created_at, 1, 10) AS day,
           COALESCE(SUM(actual_cost_cents), 0) AS spend_cents,
           COALESCE(SUM(CASE WHEN unit_type = 'image' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS images_count,
           COALESCE(SUM(CASE WHEN unit_type = 'video' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS video_seconds,
           COUNT(*) AS jobs_count
         FROM jobs
         WHERE org_id = ? AND created_at >= ?
         GROUP BY substr(created_at, 1, 10)`,
        s.orgId,
        startDay
      );

      const byDay = new Map(dailyJobRows.map((r) => [r.day, r]));
      const dailySeries = days.map((date) => {
        const row = byDay.get(date);
        return {
          date,
          spend_cents: row?.spend_cents ?? 0,
          images_count: row?.images_count ?? 0,
          video_seconds: row?.video_seconds ?? 0,
          jobs_count: row?.jobs_count ?? 0,
        };
      });

      const recentJobs = queryAll<JobRow>(
        db,
        'SELECT * FROM jobs WHERE org_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 8',
        s.orgId
      ).map((r) => formatJobRow(r, config));

      const totalJobs = jobStats?.total_jobs ?? 0;
      const succeededJobs = jobStats?.succeeded_jobs ?? 0;
      const successRatePct = totalJobs === 0 ? 100 : Math.round((succeededJobs / totalJobs) * 1000) / 10;

      const orgAssets = formatOrgAssets(org, db);
      res.json({
        organization: orgAssets,
        quotaBuckets: orgAssets.quotaBuckets,
        quota_buckets: orgAssets.quota_buckets,
        kpis: {
          balance_cents: org.balance_cents,
          frozen_cents: org.frozen_cents,
          image_quota_remaining: org.image_quota_remaining ?? 0,
          video_seconds_remaining: org.video_seconds_remaining ?? 0,
          video_seconds_frozen: org.video_seconds_frozen ?? 0,
          imageQuotaRemaining: org.image_quota_remaining ?? 0,
          videoSecondsRemaining: org.video_seconds_remaining ?? 0,
          videoSecondsFrozen: org.video_seconds_frozen ?? 0,
          month_spend_cents: monthSpend,
          total_images_generated: jobStats?.total_images ?? 0,
          total_video_seconds: jobStats?.total_video_sec ?? 0,
          total_jobs: totalJobs,
          success_rate_pct: successRatePct,
          active_api_keys: activeKeys,
        },
        daily_series: dailySeries,
        recent_jobs: recentJobs,
      });
    })
  );

  // ======================== API Key 管理 ========================
  router.get(
    '/keys',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const month = currentMonthKey();
      const rows = queryAll<{
        id: string;
        org_id: string;
        name: string;
        key_prefix: string;
        scopes_json: string;
        rate_limit_rpm: number;
        monthly_limit_cents: number | null;
        allowed_ips_json: string;
        status: string;
        last_used_at: string | null;
        created_at: string;
        revoked_at: string | null;
        month_spent_cents: number;
      }>(
        db,
        `SELECT k.id, k.org_id, k.name, k.key_prefix, k.scopes_json, k.rate_limit_rpm,
                k.monthly_limit_cents, k.allowed_ips_json, k.status, k.last_used_at,
                k.created_at, k.revoked_at, COALESCE(u.spent_cents, 0) AS month_spent_cents
         FROM api_keys k
         LEFT JOIN api_key_monthly_usage u ON u.api_key_id = k.id AND u.month_key = ?
         WHERE k.org_id = ?
         ORDER BY k.created_at DESC`,
        month,
        s.orgId
      );

      res.json({
        keys: rows.map((r) => ({
          id: r.id,
          name: r.name,
          key_prefix: r.key_prefix,
          scopes: JSON.parse(r.scopes_json) as string[],
          rate_limit_rpm: r.rate_limit_rpm,
          monthly_limit_cents: r.monthly_limit_cents,
          month_spent_cents: r.month_spent_cents,
          allowed_ips: JSON.parse(r.allowed_ips_json) as string[],
          status: r.status,
          last_used_at: r.last_used_at,
          created_at: r.created_at,
          revoked_at: r.revoked_at,
        })),
      });
    })
  );

  router.post(
    '/keys',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = createKeySchema.parse(req.body);
      if (!validateIpOrCidrList(body.allowed_ips)) {
        throw new AppError(400, 'INVALID_IP_WHITELIST', 'IP 白名单包含无效的 IPv4/IPv6 或 CIDR 地址');
      }

      const rawKey = `pf_live_${generateRandomHex(16)}`;
      const keyPrefix = `${rawKey.slice(0, 14)}...${rawKey.slice(-4)}`;
      const keyHash = sha256Hex(rawKey);
      const id = generateId('key');
      const now = new Date().toISOString();

      execute(
        db,
        `INSERT INTO api_keys (
          id, org_id, name, key_prefix, key_hash, scopes_json,
          rate_limit_rpm, monthly_limit_cents, allowed_ips_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        id,
        s.orgId,
        body.name,
        keyPrefix,
        keyHash,
        JSON.stringify(body.scopes),
        body.rate_limit_rpm,
        body.monthly_limit_cents ?? null,
        JSON.stringify(body.allowed_ips),
        now
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'api_key.created',
        resourceType: 'api_key',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { name: body.name, scopes: body.scopes, rate_limit_rpm: body.rate_limit_rpm },
      });

      res.status(201).json({
        api_key: {
          id,
          name: body.name,
          key_prefix: keyPrefix,
          scopes: body.scopes,
          rate_limit_rpm: body.rate_limit_rpm,
          monthly_limit_cents: body.monthly_limit_cents ?? null,
          month_spent_cents: 0,
          allowed_ips: body.allowed_ips,
          status: 'active',
          last_used_at: null,
          created_at: now,
          revoked_at: null,
        },
        plain_key: rawKey,
      });
    })
  );

  router.patch(
    '/keys/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = patchKeySchema.parse(req.body);
      if (body.allowed_ips && !validateIpOrCidrList(body.allowed_ips)) {
        throw new AppError(400, 'INVALID_IP_WHITELIST', 'IP 白名单格式无效');
      }

      const existing = queryOne<{
        id: string;
        org_id: string;
        name: string;
        key_prefix: string;
        scopes_json: string;
        rate_limit_rpm: number;
        monthly_limit_cents: number | null;
        allowed_ips_json: string;
        status: string;
        last_used_at: string | null;
        created_at: string;
        revoked_at: string | null;
      }>(db, 'SELECT * FROM api_keys WHERE id = ? AND org_id = ?', paramStr(req.params.id), s.orgId);

      if (!existing) {
        throw new AppError(404, 'API_KEY_NOT_FOUND', 'API Key 不存在');
      }
      if (existing.status === 'revoked') {
        throw new AppError(400, 'API_KEY_REVOKED', '已吊销的 API Key 不可重新修改或启用');
      }

      const nextName = body.name ?? existing.name;
      const nextScopes = body.scopes ? JSON.stringify(body.scopes) : existing.scopes_json;
      const nextRpm = body.rate_limit_rpm ?? existing.rate_limit_rpm;
      const nextMonthly =
        body.monthly_limit_cents !== undefined ? body.monthly_limit_cents : existing.monthly_limit_cents;
      const nextIps = body.allowed_ips ? JSON.stringify(body.allowed_ips) : existing.allowed_ips_json;
      const nextStatus = body.status ?? existing.status;

      execute(
        db,
        `UPDATE api_keys
         SET name = ?, scopes_json = ?, rate_limit_rpm = ?,
             monthly_limit_cents = ?, allowed_ips_json = ?, status = ?
         WHERE id = ? AND org_id = ?`,
        nextName,
        nextScopes,
        nextRpm,
        nextMonthly,
        nextIps,
        nextStatus,
        existing.id,
        s.orgId
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'api_key.updated',
        resourceType: 'api_key',
        resourceId: existing.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { status: nextStatus, rate_limit_rpm: nextRpm },
      });

      res.json({
        api_key: {
          id: existing.id,
          name: nextName,
          key_prefix: existing.key_prefix,
          scopes: JSON.parse(nextScopes) as string[],
          rate_limit_rpm: nextRpm,
          monthly_limit_cents: nextMonthly,
          allowed_ips: JSON.parse(nextIps) as string[],
          status: nextStatus,
          last_used_at: existing.last_used_at,
          created_at: existing.created_at,
          revoked_at: existing.revoked_at,
        },
      });
    })
  );

  router.delete(
    '/keys/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const keyId = paramStr(req.params.id);
      const now = new Date().toISOString();
      const upd = execute(
        db,
        `UPDATE api_keys SET status = 'revoked', revoked_at = ?
         WHERE id = ? AND org_id = ? AND status != 'revoked'`,
        now,
        keyId,
        s.orgId
      );
      if (upd.changes !== 1) {
        const exists = queryOne<{ id: string }>(
          db,
          'SELECT id FROM api_keys WHERE id = ? AND org_id = ?',
          keyId,
          s.orgId
        );
        if (!exists) {
          throw new AppError(404, 'API_KEY_NOT_FOUND', 'API Key 不存在');
        }
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'api_key.revoked',
        resourceType: 'api_key',
        resourceId: keyId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ ok: true, id: keyId, status: 'revoked' });
    })
  );

  // ======================== 生成任务列表与详情 ========================
  router.get(
    '/jobs',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const unitType = typeof req.query.unit_type === 'string' ? req.query.unit_type : undefined;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 30) || 30));
      const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);

      const conditions = ['org_id = ?', 'deleted_at IS NULL'];
      const args: Array<string | number> = [s.orgId];

      if (unitType === 'image' || unitType === 'video') {
        conditions.push('unit_type = ?');
        args.push(unitType);
      }
      if (status && ['queued', 'processing', 'succeeded', 'failed'].includes(status)) {
        conditions.push('status = ?');
        args.push(status);
      }

      const whereSql = conditions.join(' AND ');
      const total = queryOne<{ cnt: number }>(db, `SELECT COUNT(*) AS cnt FROM jobs WHERE ${whereSql}`, ...args)?.cnt ?? 0;
      const rows = queryAll<JobRow>(
        db,
        `SELECT * FROM jobs WHERE ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset
      );

      res.json({
        jobs: rows.map((r) => formatJobRow(r, config)),
        total,
      });
    })
  );

  router.get(
    '/jobs/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const row = queryOne<JobRow>(
        db,
        'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
        paramStr(req.params.id),
        s.orgId
      );
      if (!row) {
        throw new AppError(404, 'JOB_NOT_FOUND', '生成任务不存在');
      }
      res.json({ job: formatJobRow(row, config) });
    })
  );

  // ======================== 在线体验室 Playground ========================
  const imageSubmission = (edit: boolean) =>
    asyncHandler(async (req, res) => {
      const upload = edit ? await readEditForm(req.body, req.get('content-type')) : undefined;
      const fields = upload ? upload.fields : req.body;
      rejectClientPriceTampering(fields);
      const s = req.authSession!;
      const body = playgroundImageSchema.parse(fields);
      const idemKey = extractIdempotencyKey(req.headers['idempotency-key']);

      const result = await jobRunner.executeImageGeneration({
        orgId: s.orgId,
        userId: s.userId,
        apiKeyId: null,
        actorEmail: s.email,
        source: 'playground',
        modelId: body.model_id,
        prompt: body.prompt,
        negativePrompt: body.negative_prompt,
        resolution: body.resolution,
        n: body.n,
        style: body.style,
        referenceImageDataUrls: upload?.reference.dataUrls,
        idempotencyKey: idemKey,
        idempotencyScope: `console:image:${s.orgId}`,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      const quotaBuckets = listOrgQuotaBuckets(db, s.orgId);
      res.status(result.fromCache ? 200 : 201).json({
        job: result.job,
        billing_mode: result.job.billing_mode,
        billingMode: result.job.billingMode,
        quota_bucket: result.job.quota_bucket,
        quotaBucket: result.job.quotaBucket,
        balance_cents: result.balanceCents,
        frozen_cents: result.frozenCents,
        image_quota_remaining: result.imageQuotaRemaining,
        video_seconds_remaining: result.videoSecondsRemaining,
        video_seconds_frozen: result.videoSecondsFrozen,
        imageQuotaRemaining: result.imageQuotaRemaining,
        videoSecondsRemaining: result.videoSecondsRemaining,
        videoSecondsFrozen: result.videoSecondsFrozen,
        quotaBuckets,
        quota_buckets: quotaBuckets,
        idempotent_replay: result.fromCache,
      });
    });

  router.post('/playground/image', imageSubmission(false));
  router.post(
    '/playground/image/edits',
    raw({ type: 'multipart/form-data', limit: '9mb', inflate: false }),
    imageSubmission(true)
  );

  router.post(
    '/playground/video',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const body = playgroundVideoSchema.parse(req.body);
      const idemKey = extractIdempotencyKey(req.headers['idempotency-key']);

      const result = jobRunner.enqueueVideoGeneration({
        orgId: s.orgId,
        userId: s.userId,
        apiKeyId: null,
        actorEmail: s.email,
        source: 'playground',
        modelId: body.model_id,
        prompt: body.prompt,
        negativePrompt: body.negative_prompt,
        resolution: body.resolution,
        durationSeconds: body.duration_seconds,
        withAudio: body.with_audio ?? body.withAudio ?? true,
        fps: body.fps,
        style: body.style,
        idempotencyKey: idemKey,
        idempotencyScope: `console:video:${s.orgId}`,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      const quotaBuckets = listOrgQuotaBuckets(db, s.orgId);
      res.status(202).json({
        job: result.job,
        billing_mode: result.job.billing_mode,
        billingMode: result.job.billingMode,
        with_audio: result.job.with_audio,
        withAudio: result.job.withAudio,
        quota_bucket: result.job.quota_bucket,
        quotaBucket: result.job.quotaBucket,
        balance_cents: result.balanceCents,
        frozen_cents: result.frozenCents,
        image_quota_remaining: result.imageQuotaRemaining,
        video_seconds_remaining: result.videoSecondsRemaining,
        video_seconds_frozen: result.videoSecondsFrozen,
        imageQuotaRemaining: result.imageQuotaRemaining,
        videoSecondsRemaining: result.videoSecondsRemaining,
        videoSecondsFrozen: result.videoSecondsFrozen,
        quotaBuckets,
        quota_buckets: quotaBuckets,
        idempotent_replay: result.fromCache,
      });
    })
  );

  // ======================== Webhook 端点管理 ========================
  router.get(
    '/webhooks',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const rows = queryAll<WebhookRow>(
        db,
        'SELECT * FROM webhooks WHERE org_id = ? ORDER BY created_at DESC',
        s.orgId
      );

      res.json({
        webhooks: rows.map((w) => ({
          id: w.id,
          url: w.url,
          events: JSON.parse(w.events_json) as string[],
          description: w.description,
          signing_secret: decryptSecret(w.signing_secret_enc, config.appMasterKey),
          status: w.status,
          last_delivery_status: w.last_delivery_status,
          last_delivery_at: w.last_delivery_at,
          last_error: w.last_error,
          created_at: w.created_at,
        })),
      });
    })
  );

  router.post(
    '/webhooks',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const body = createWebhookSchema.parse(req.body);

      const ssrf = await validateOutboundUrl(body.url, { requireDnsSuccess: false });
      if (!ssrf.allowed || !ssrf.normalizedUrl) {
        recordAuditLog(db, {
          orgId: s.orgId,
          userId: s.userId,
          actorEmail: s.email,
          action: 'webhook.ssrf_blocked',
          ipAddress: req.clientIp,
          userAgent: String(req.headers['user-agent'] ?? ''),
          status: 'failure',
          metadata: { attempted_url: body.url, reason: ssrf.reason },
        });
        throw new AppError(400, 'SSRF_BLOCKED', ssrf.reason || 'Webhook 地址未通过 SSRF 安全校验');
      }

      const id = generateId('whk');
      const signingSecret = `whsec_${generateRandomHex(24)}`;
      const secretEnc = encryptSecret(signingSecret, config.appMasterKey);
      const now = new Date().toISOString();

      execute(
        db,
        `INSERT INTO webhooks (id, org_id, url, events_json, description, signing_secret_enc, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
        id,
        s.orgId,
        ssrf.normalizedUrl,
        JSON.stringify(body.events),
        body.description,
        secretEnc,
        now
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'webhook.created',
        resourceType: 'webhook',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { url: ssrf.normalizedUrl, events: body.events },
      });

      res.status(201).json({
        webhook: {
          id,
          url: ssrf.normalizedUrl,
          events: body.events,
          description: body.description,
          signing_secret: signingSecret,
          status: 'active',
          last_delivery_status: null,
          last_delivery_at: null,
          last_error: null,
          created_at: now,
        },
      });
    })
  );

  router.delete(
    '/webhooks/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const hookId = paramStr(req.params.id);
      const del = execute(
        db,
        'DELETE FROM webhooks WHERE id = ? AND org_id = ?',
        hookId,
        s.orgId
      );
      if (del.changes !== 1) {
        throw new AppError(404, 'WEBHOOK_NOT_FOUND', 'Webhook 端点不存在');
      }
      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'webhook.deleted',
        resourceType: 'webhook',
        resourceId: hookId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });
      res.json({ ok: true, id: hookId });
    })
  );

  router.post(
    '/webhooks/:id/test',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const hook = queryOne<WebhookRow>(
        db,
        'SELECT * FROM webhooks WHERE id = ? AND org_id = ?',
        paramStr(req.params.id),
        s.orgId
      );
      if (!hook) {
        throw new AppError(404, 'WEBHOOK_NOT_FOUND', 'Webhook 端点不存在');
      }

      const delivery = await sendSignedWebhook(db, config, hook, 'webhook.test', {
        org_id: s.orgId,
        webhook_id: hook.id,
        message: '来自星映工坊 AstraFrame AI 的签名测试事件',
      });

      res.json({ delivery });
    })
  );

  // ======================== 活跃会话与审计日志 ========================
  router.get(
    '/sessions',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const now = new Date().toISOString();
      const rows = queryAll<{
        id: string;
        ip_address: string;
        user_agent: string;
        created_at: string;
        last_seen_at: string;
        expires_at: string;
      }>(
        db,
        `SELECT id, ip_address, user_agent, created_at, last_seen_at, expires_at
         FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_seen_at DESC`,
        s.userId,
        now
      );

      res.json({
        sessions: rows.map((r) => ({
          ...r,
          is_current: r.id === s.sessionId,
        })),
      });
    })
  );

  router.delete(
    '/sessions/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const sessionId = paramStr(req.params.id);
      const upd = execute(
        db,
        'UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
        new Date().toISOString(),
        sessionId,
        s.userId
      );
      if (upd.changes !== 1) {
        throw new AppError(404, 'SESSION_NOT_FOUND', '会话不存在或已吊销');
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'session.revoked',
        resourceType: 'session',
        resourceId: sessionId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ ok: true, id: sessionId });
    })
  );

  router.get(
    '/audit-logs',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50) || 50));
      const rows = queryAll<{
        id: string;
        actor_email: string;
        actor_type: string;
        action: string;
        resource_type: string;
        resource_id: string;
        ip_address: string;
        status: string;
        metadata_json: string;
        created_at: string;
      }>(
        db,
        `SELECT id, actor_email, actor_type, action, resource_type, resource_id,
                ip_address, status, metadata_json, created_at
         FROM audit_logs
         WHERE org_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
        s.orgId,
        limit
      );

      res.json({
        logs: rows.map((r) => ({
          id: r.id,
          actor_email: r.actor_email,
          actor_type: r.actor_type,
          action: r.action,
          resource_type: r.resource_type,
          resource_id: r.resource_id,
          ip_address: r.ip_address,
          status: r.status,
          metadata: JSON.parse(r.metadata_json) as Record<string, unknown>,
          created_at: r.created_at,
        })),
      });
    })
  );

  return router;
}
