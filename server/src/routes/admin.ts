import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { createRequireAdminAuthMiddleware } from '../middleware/auth.js';
import { AppError, asyncHandler, paramStr } from '../middleware/errorHandler.js';
import { decryptSecret, encryptSecret, generateId, generateRandomHex, sha256Hex } from '../security/crypto.js';
import type { SlidingWindowLimiter } from '../security/rateLimit.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import { recordAuditLog } from '../services/audit.js';
import { adminJobList, adminOperations } from '../services/adminOperations.js';
import {
  creditOrgBalanceTx,
  fulfillOrderTx,
  isModelChannelReady,
  listOrgQuotaBuckets,
  loadActiveModelMetaList,
  loadEnabledChannelIdSet,
  loadModelMetaMap,
  parseApiAliases,
  parsePricingMatrix,
  parseQuotaMultipliers,
  resolveModelBillingUnit,
  resolveModelByIdOrAlias,
  type ModelRow,
  type OrderRow,
  type OrgRow,
  type StoreProductRow,
} from '../services/billing.js';
import {
  getPublicRedeemShop,
  isEffectiveRedeemOnly,
  loadPaymentConfigs,
} from '../services/epay.js';
import {
  reconcileModelsForDisabledOrDeletedChannel,
  syncAllEnabledChannels,
  syncChannelModelsFromList,
  syncSingleChannel,
  type ChannelSyncReport,
} from '../services/modelSync.js';
import {
  createRedemptionCodeBatch,
  exportRedemptionCodes,
  revokeRedemptionCode,
  serializeRedemptionCode,
  serializeRedemptionCodes,
  type RedemptionCodeRow,
} from '../services/redemption.js';
import {
  cleanupOldAdminTests,
  describeNetworkError,
  executeChannelImage,
  executeChannelVideo,
  fetchUpstreamChannelModels,
  filterModelsByChannelType,
  runImageProvider,
  runVideoProvider,
  sanitizeSummaryText,
  testUpstreamChannel,
  type UpstreamChannelRow,
  type UpstreamHttpTransport,
} from '../services/upstreamAdapter.js';
import { dispatchOrgWebhooksAsync } from '../services/webhookDispatcher.js';
import { formatPublicProduct } from './public.js';

const patchOrgSchema = z.object({
  status: z.enum(['active', 'suspended']).optional(),
  discount_bps: z.number().int().min(1000, '最低 1 折（1000 bps）').max(10000, '最高原价（10000 bps）').optional(),
  name: z.string().trim().min(2).max(80).optional(),
});

const adjustBalanceSchema = z.object({
  amount_cents: z
    .number()
    .int('调账金额必须为整数分')
    .refine((v) => v !== 0, '调账金额不能为 0')
    .refine((v) => Math.abs(v) <= 100_000_000, '单次调账金额超过安全阈值'),
  reason: z.string().trim().min(2, '请填写调账备注原因').max(200),
});

const pricingMatrixSchema = z.record(
  z.string().trim().min(2).max(20),
  z.union([
    z.number().int('单价必须为整数分').min(1).max(10_000_000),
    z.object({
      audio: z.number().int('含音频单价必须为整数分').min(1).max(10_000_000),
      silent: z.number().int('静音单价必须为整数分').min(1).max(10_000_000),
    }),
  ])
);

const quotaMultipliersSchema = z.record(
  z.string().trim().min(2).max(20),
  z.number().positive('倍率必须为正数').max(100)
);

const createModelSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{1,62}$/, '模型 ID 仅允许小写字母、数字、点、下划线和连字符'),
  name: z.string().trim().min(2).max(64),
  unit_type: z.enum(['image', 'video']),
  billing_unit: z.enum(['', 'per_image', 'per_second', 'per_video']).optional(),
  billingUnit: z.enum(['', 'per_image', 'per_second', 'per_video']).optional(),
  price_per_unit_cents: z.number().int().min(1).max(1_000_000),
  description: z.string().trim().min(4).max(400),
  badge: z.string().trim().max(24).default(''),
  avg_latency_sec: z.number().int().min(1).max(300).default(5),
  supported_resolutions: z.array(z.string().min(2).max(20)).min(1).optional(),
  supportedResolutions: z.array(z.string().min(2).max(20)).min(1).optional(),
  default_resolution: z.string().min(2).max(20).optional(),
  defaultResolution: z.string().min(2).max(20).optional(),
  pricing_matrix: pricingMatrixSchema.optional(),
  pricingMatrix: pricingMatrixSchema.optional(),
  supports_audio: z.boolean().optional(),
  supportsAudio: z.boolean().optional(),
  quota_multipliers: quotaMultipliersSchema.optional(),
  quotaMultipliers: quotaMultipliersSchema.optional(),
  api_aliases: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  apiAliases: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  price_locked: z.boolean().optional(),
  priceLocked: z.boolean().optional(),
  features: z.array(z.string().min(1).max(40)).max(8).default([]),
  status: z.enum(['active', 'inactive']).default('active'),
  provider_type: z.enum(['builtin', 'openai_compatible', 'custom_http']).default('builtin'),
  upstream_url: z.string().trim().max(2048).nullable().optional(),
  upstream_model: z.string().trim().max(120).nullable().optional(),
  upstream_api_key: z.string().trim().max(512).nullable().optional(),
  channel_id: z.string().trim().max(64).nullable().optional(),
  upstream_model_id: z.string().trim().max(120).nullable().optional(),
  fallback_channel_id: z.string().trim().max(64).nullable().optional(),
  sort_order: z.number().int().min(0).max(9999).default(100),
});

const patchModelSchema = z.object({
  name: z.string().trim().min(2).max(64).optional(),
  billing_unit: z.enum(['', 'per_image', 'per_second', 'per_video']).optional(),
  billingUnit: z.enum(['', 'per_image', 'per_second', 'per_video']).optional(),
  price_per_unit_cents: z.number().int().min(1).max(1_000_000).optional(),
  description: z.string().trim().min(4).max(400).optional(),
  badge: z.string().trim().max(24).optional(),
  avg_latency_sec: z.number().int().min(1).max(300).optional(),
  supported_resolutions: z.array(z.string().min(2).max(20)).min(1).optional(),
  supportedResolutions: z.array(z.string().min(2).max(20)).min(1).optional(),
  default_resolution: z.string().min(2).max(20).optional(),
  defaultResolution: z.string().min(2).max(20).optional(),
  pricing_matrix: pricingMatrixSchema.optional(),
  pricingMatrix: pricingMatrixSchema.optional(),
  supports_audio: z.boolean().optional(),
  supportsAudio: z.boolean().optional(),
  quota_multipliers: quotaMultipliersSchema.optional(),
  quotaMultipliers: quotaMultipliersSchema.optional(),
  api_aliases: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  apiAliases: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  price_locked: z.boolean().optional(),
  priceLocked: z.boolean().optional(),
  features: z.array(z.string().min(1).max(40)).max(8).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  provider_type: z.enum(['builtin', 'openai_compatible', 'custom_http']).optional(),
  upstream_url: z.string().trim().max(2048).nullable().optional(),
  upstream_model: z.string().trim().max(120).nullable().optional(),
  upstream_api_key: z.string().trim().max(512).nullable().optional(),
  channel_id: z.string().trim().max(64).nullable().optional(),
  upstream_model_id: z.string().trim().max(120).nullable().optional(),
  fallback_channel_id: z.string().trim().max(64).nullable().optional(),
  sort_order: z.number().int().min(0).max(9999).optional(),
});

const createChannelSchema = z.object({
  name: z.string().trim().min(2, '渠道名称至少 2 个字符').max(80),
  channel_type: z.enum(['image', 'video', 'both']),
  protocol: z.enum(['openai_compatible', 'kling_async', 'runway_async', 'custom_json']).default('openai_compatible'),
  base_url: z.string().trim().min(8, '请输入合法的上游 API 地址').max(2048),
  auth_header: z.string().trim().regex(/^[A-Za-z0-9-]{2,64}$/, '认证头名称仅限字母数字和连字符').default('Authorization'),
  auth_prefix: z.string().max(32).default('Bearer '),
  api_key: z.string().trim().max(512).nullable().optional(),
  default_headers: z.record(z.string(), z.string().max(512)).default({}),
  request_template: z.record(z.string(), z.unknown()).default({}),
  response_mapping: z.record(z.string(), z.unknown()).default({}),
  cost_per_unit_cents: z.number().int().min(0).max(1_000_000).default(0),
  weight: z.number().int().min(1).max(1000).default(100),
  timeout_ms: z.number().int().min(2000).max(300000).default(120000),
  enabled: z.boolean().default(true),
  auto_sync_enabled: z.boolean().optional(),
  autoSyncEnabled: z.boolean().optional(),
  sync_interval_sec: z.number().int().min(30).max(3600).optional(),
  syncIntervalSec: z.number().int().min(30).max(3600).optional(),
  model_filter_include: z.string().trim().max(500).optional(),
  modelFilterInclude: z.string().trim().max(500).optional(),
  model_filter_exclude: z.string().trim().max(500).optional(),
  modelFilterExclude: z.string().trim().max(500).optional(),
  discoveredModels: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
  discovered_models: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
});

const patchChannelSchema = createChannelSchema.partial();

const fetchChannelModelsSchema = z.object({
  baseUrl: z.string().trim().min(8, '请输入合法的上游 API 地址').max(2048).optional(),
  base_url: z.string().trim().min(8).max(2048).optional(),
  channelType: z.enum(['image', 'video', 'both']).optional(),
  channel_type: z.enum(['image', 'video', 'both']).optional(),
  modelFilterInclude: z.string().trim().max(500).optional(),
  model_filter_include: z.string().trim().max(500).optional(),
  modelFilterExclude: z.string().trim().max(500).optional(),
  model_filter_exclude: z.string().trim().max(500).optional(),
  protocol: z.enum(['openai_compatible', 'kling_async', 'runway_async', 'custom_json']).optional(),
  authHeader: z.string().trim().regex(/^[A-Za-z0-9-]{2,64}$/, '认证头名称仅限字母数字和连字符').optional(),
  auth_header: z.string().trim().regex(/^[A-Za-z0-9-]{2,64}$/).optional(),
  authPrefix: z.string().max(32).optional(),
  auth_prefix: z.string().max(32).optional(),
  apiKey: z.string().trim().max(512).nullable().optional(),
  api_key: z.string().trim().max(512).nullable().optional(),
  channelId: z.string().trim().max(64).nullable().optional(),
  channel_id: z.string().trim().max(64).nullable().optional(),
  defaultHeaders: z.record(z.string(), z.string().max(512)).optional(),
  default_headers: z.record(z.string(), z.string().max(512)).optional(),
  timeoutMs: z.number().int().min(2000).max(300000).optional(),
  timeout_ms: z.number().int().min(2000).max(300000).optional(),
});

const adminPlaygroundTestSchema = z.object({
  mode: z.enum(['image', 'video']),
  targetType: z.enum(['channel', 'model']),
  channelId: z.string().trim().max(64).optional(),
  upstreamModel: z.string().trim().max(120).optional(),
  modelId: z.string().trim().max(64).optional(),
  prompt: z.string().trim().min(1, '请输入测试提示词').max(32000, '测试提示词最长支持 32000 个字符'),
  negativePrompt: z.string().trim().max(4000, '负向提示词最长支持 4000 个字符').default(''),
  resolution: z.string().trim().max(32).optional(),
  count: z.number().int('生图张数必须为整数').min(1).max(4).default(1),
  durationSeconds: z.number().int('视频秒数必须为整数').min(2).max(8).default(5),
  withAudio: z.boolean().optional(),
  with_audio: z.boolean().optional(),
  fps: z.number().int().min(12).max(60).default(24),
  style: z.string().trim().max(40).default('studio'),
  async: z.boolean().optional(),
});

const testChannelSchema = z.object({
  prompt: z.string().trim().max(32000, '测试提示词最长支持 32000 个字符').optional(),
  model: z.string().trim().max(120).optional(),
  mode: z.enum(['connectivity', 'generate']).optional(),
});

const createProductSchema = z.object({
  sku: z.string().trim().regex(/^[A-Z0-9_-]{3,40}$/, 'SKU 仅允许大写字母、数字、连字符或下划线'),
  name: z.string().trim().min(2).max(80),
  subtitle: z.string().trim().max(160).default(''),
  product_type: z.enum(['image_pack', 'video_pack', 'balance_pack']),
  price_cents: z.number().int().min(1).max(100_000_000),
  original_price_cents: z.number().int().min(0).max(100_000_000).default(0),
  grant_balance_cents: z.number().int().min(0).max(200_000_000).default(0),
  grant_image_units: z.number().int().min(0).max(10_000_000).default(0),
  grant_video_seconds: z.number().int().min(0).max(10_000_000).default(0),
  allowed_models: z.array(z.string().trim().min(1).max(64)).min(1).max(32).optional(),
  allowedModels: z.array(z.string().trim().min(1).max(64)).min(1).max(32).optional(),
  quota_bucket: z.string().trim().regex(/^[a-z0-9_-]{2,48}$/, '额度桶标识仅允许小写字母、数字、下划线或连字符').optional(),
  quotaBucket: z.string().trim().regex(/^[a-z0-9_-]{2,48}$/, '额度桶标识仅允许小写字母、数字、下划线或连字符').optional(),
  badge: z.string().trim().max(24).default(''),
  features: z.array(z.string().trim().min(1).max(60)).max(8).default([]),
  buy_url: z.string().trim().max(1024).optional(),
  buyUrl: z.string().trim().max(1024).optional(),
  sort_order: z.number().int().min(0).max(9999).default(100),
  enabled: z.boolean().default(true),
});

const patchProductSchema = createProductSchema.partial();

const cardRedeemUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    shopName: z.string().trim().max(80).optional(),
    shop_name: z.string().trim().max(80).optional(),
    buyUrl: z.string().trim().max(1024).optional(),
    buy_url: z.string().trim().max(1024).optional(),
    purchaseUrl: z.string().trim().max(1024).optional(),
    purchase_url: z.string().trim().max(1024).optional(),
    tip: z.string().trim().max(400).optional(),
  })
  .optional();

const putPaymentConfigsSchema = z.object({
  epay: z
    .object({
      enabled: z.boolean().optional(),
      gatewayUrl: z.string().trim().max(512).optional(),
      merchantId: z.string().trim().max(128).optional(),
      merchantKey: z.string().trim().max(256).nullable().optional(),
      enableAlipay: z.boolean().optional(),
      enableWxpay: z.boolean().optional(),
      notifyBaseUrl: z.string().trim().max(512).optional(),
    })
    .optional(),
  qrcode: z
    .object({
      enabled: z.boolean().optional(),
      alipayQrUrl: z.string().trim().max(1024).optional(),
      wxpayQrUrl: z.string().trim().max(1024).optional(),
      tip: z.string().trim().max(300).optional(),
    })
    .optional(),
  bank_transfer: z
    .object({
      enabled: z.boolean().optional(),
      bankName: z.string().trim().max(120).optional(),
      accountName: z.string().trim().max(120).optional(),
      accountNumber: z.string().trim().max(120).optional(),
      tip: z.string().trim().max(300).optional(),
    })
    .optional(),
  card_redeem: cardRedeemUpdateSchema,
  cardRedeem: cardRedeemUpdateSchema,
});

const VALID_ADMIN_SCOPES = [
  'admin:*',
  'channels:manage',
  'models:manage',
  'products:manage',
  'orders:manage',
  'codes:manage',
  'orgs:manage',
  'payments:manage',
  'audit:read',
] as const;

const createAdminKeySchema = z.object({
  name: z.string().trim().min(2, '请输入管理密钥名称').max(64),
  scopes: z.array(z.enum(VALID_ADMIN_SCOPES)).min(1).default(['admin:*']),
  rate_limit_rpm: z.number().int().min(1).max(1200).default(120),
});

const batchCodesSchema = z.object({
  count: z.number().int('生码数量必须为整数').min(1, '至少生成 1 张').max(500, '单次最多生成 500 张'),
  productId: z.string().trim().min(1).max(64).optional(),
  product_id: z.string().trim().min(1).max(64).optional(),
  amountCents: z.number().int().min(100, '余额激活码面值最低 ¥1.00').max(10_000_000).optional(),
  amount_cents: z.number().int().min(100, '余额激活码面值最低 ¥1.00').max(10_000_000).optional(),
  value_cents: z.number().int().min(100, '余额激活码面值最低 ¥1.00').max(10_000_000).optional(),
  valueCents: z.number().int().min(100, '余额激活码面值最低 ¥1.00').max(10_000_000).optional(),
  prefix: z.string().trim().regex(/^[A-Z0-9]{2,10}$/, '前缀仅限 2-10 位大写字母或数字').optional(),
  note: z.string().trim().max(120).default(''),
  expiresAt: z.string().trim().max(64).nullable().optional(),
  expires_at: z.string().trim().max(64).nullable().optional(),
});

const reviewOrderSchema = z.object({
  review_note: z.string().trim().max(240).default(''),
});

function formatChannel(c: UpstreamChannelRow) {
  let discoveredModels: string[] = [];
  try {
    const parsed = JSON.parse(c.discovered_models_json || '[]') as unknown;
    if (Array.isArray(parsed)) {
      discoveredModels = parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
  } catch {
    discoveredModels = [];
  }

  return {
    id: c.id,
    name: c.name,
    channel_type: c.channel_type,
    protocol: c.protocol,
    base_url: c.base_url,
    auth_header: c.auth_header,
    auth_prefix: c.auth_prefix,
    has_api_key: Boolean(c.api_key_encrypted),
    hasApiKey: Boolean(c.api_key_encrypted),
    api_key_mask: c.api_key_last4 ? `****${c.api_key_last4}` : '',
    default_headers: JSON.parse(c.default_headers_json || '{}') as Record<string, string>,
    request_template: JSON.parse(c.request_template_json || '{}') as Record<string, unknown>,
    response_mapping: JSON.parse(c.response_mapping_json || '{}') as Record<string, unknown>,
    discoveredModels,
    discovered_models: discoveredModels,
    cost_per_unit_cents: c.cost_per_unit_cents,
    weight: c.weight,
    timeout_ms: c.timeout_ms,
    enabled: c.enabled === 1,
    auto_sync_enabled: c.auto_sync_enabled !== 0,
    autoSyncEnabled: c.auto_sync_enabled !== 0,
    sync_interval_sec: c.sync_interval_sec ?? 60,
    syncIntervalSec: c.sync_interval_sec ?? 60,
    model_filter_include: c.model_filter_include ?? '',
    modelFilterInclude: c.model_filter_include ?? '',
    model_filter_exclude: c.model_filter_exclude ?? '',
    modelFilterExclude: c.model_filter_exclude ?? '',
    last_sync_at: c.last_sync_at ?? null,
    lastSyncAt: c.last_sync_at ?? null,
    last_sync_summary: c.last_sync_summary ?? null,
    lastSyncSummary: c.last_sync_summary ?? null,
    last_test_status: c.last_test_status,
    last_test_latency_ms: c.last_test_latency_ms,
    last_test_message: c.last_test_message,
    last_tested_at: c.last_tested_at,
    created_at: c.created_at,
    updated_at: c.updated_at,
  };
}

function formatAdminModel(
  m: ModelRow & { channel_name?: string | null; channel_cost_per_unit_cents?: number | null },
  enabledChannelIds?: Set<string>
) {
  const supportedResolutions = JSON.parse(m.supported_resolutions_json) as string[];
  const pricingMatrix = parsePricingMatrix(m.pricing_matrix_json);
  const quotaMultipliers = parseQuotaMultipliers(m.quota_multipliers_json, m.unit_type, supportedResolutions);
  const supportsAudio = m.supports_audio === 1;
  const apiAliases = parseApiAliases(m.api_aliases_json);
  const channelReady = isModelChannelReady(m, enabledChannelIds);
  const endpoint = m.unit_type === 'image' ? '/api/v1/images/generations' : '/api/v1/videos/generations';
  const billingUnit = resolveModelBillingUnit(m);

  return {
    id: m.id,
    name: m.name,
    unit_type: m.unit_type,
    unitType: m.unit_type,
    billing_unit: billingUnit,
    billingUnit,
    endpoint,
    price_per_unit_cents: m.price_per_unit_cents,
    unit_label: m.unit_type === 'image' ? '张' : billingUnit === 'per_video' ? '条' : '秒',
    description: m.description,
    badge: m.badge,
    avg_latency_sec: m.avg_latency_sec,
    supported_resolutions: supportedResolutions,
    supportedResolutions,
    default_resolution: m.default_resolution,
    defaultResolution: m.default_resolution,
    pricing_matrix: pricingMatrix,
    pricingMatrix,
    supports_audio: supportsAudio,
    supportsAudio,
    quota_multipliers: quotaMultipliers,
    quotaMultipliers,
    resolution_multipliers: quotaMultipliers,
    api_aliases: apiAliases,
    apiAliases,
    channel_ready: channelReady,
    channelReady,
    features: JSON.parse(m.features_json) as string[],
    status: m.status,
    provider_type: m.provider_type,
    upstream_url: m.upstream_url,
    upstream_model: m.upstream_model,
    has_upstream_api_key: Boolean(m.upstream_api_key_enc),
    channel_id: m.channel_id ?? null,
    channel_name: m.channel_name ?? null,
    channel_cost_per_unit_cents: m.channel_cost_per_unit_cents ?? 0,
    upstream_model_id: m.upstream_model_id ?? null,
    fallback_channel_id: m.fallback_channel_id ?? null,
    auto_synced: m.auto_synced === 1,
    autoSynced: m.auto_synced === 1,
    price_locked: m.price_locked === 1,
    priceLocked: m.price_locked === 1,
    sales_count: m.sales_count ?? 0,
    sort_order: m.sort_order ?? 100,
    created_at: m.created_at,
    updated_at: m.updated_at,
  };
}

function generateRedeemCodeString(prefix: string): string {
  const part1 = crypto.randomBytes(3).toString('hex').toUpperCase();
  const part2 = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${part1}-${part2}`;
}

function assertSafeHttpOrEmptyUrl(val: string | undefined, fieldLabel: string): void {
  if (!val || val.trim() === '') return;
  let parsed: URL;
  try {
    parsed = new URL(val.trim());
  } catch {
    throw new AppError(400, 'INVALID_URL', `${fieldLabel} URL 格式无效`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(400, 'INVALID_URL', `${fieldLabel} 仅支持 http/https 协议`);
  }
}

export function createAdminRouter(
  db: DatabaseSync,
  config: AppConfig,
  limiter: SlidingWindowLimiter,
  transport?: UpstreamHttpTransport
): Router {
  const router = Router();
  const requireAdminAuth = createRequireAdminAuthMiddleware(db, limiter);

  // 统一管理员鉴权：支持管理员 Session+CSRF 或 Bearer pf_admin_...（严禁 pf_live_...）
  router.use(requireAdminAuth);

  // ======================== 跨账户任务运维台账 ========================
  router.get(
    '/jobs',
    asyncHandler((req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(adminJobList(db, req.query));
    })
  );

  // ======================== 运营与利润大盘 ========================
  router.get(
    '/overview',
    asyncHandler((_req, res) => {
      const orgCount = queryOne<{ cnt: number }>(db, 'SELECT COUNT(*) AS cnt FROM organizations')?.cnt ?? 0;
      const activeModels = queryOne<{ cnt: number }>(db, "SELECT COUNT(*) AS cnt FROM models WHERE status = 'active'")?.cnt ?? 0;
      const activeChannels = queryOne<{ cnt: number }>(db, 'SELECT COUNT(*) AS cnt FROM upstream_channels WHERE enabled = 1')?.cnt ?? 0;
      const pendingOrders = queryOne<{ cnt: number }>(db, "SELECT COUNT(*) AS cnt FROM orders WHERE status = 'pending'")?.cnt ?? 0;
      const pendingBankOrders = queryOne<{ cnt: number }>(
        db,
        "SELECT COUNT(*) AS cnt FROM orders WHERE status = 'pending' AND payment_method = 'bank_transfer'"
      )?.cnt ?? 0;

      const revenue = queryOne<{ paid_total: number }>(
        db,
        "SELECT COALESCE(SUM(amount_cents), 0) AS paid_total FROM orders WHERE status = 'paid'"
      )?.paid_total ?? 0;

      const jobAgg = queryOne<{
        total_spend: number;
        total_upstream_cost: number;
        total_images: number;
        total_video_sec: number;
        total_jobs: number;
      }>(
        db,
        `SELECT
           COALESCE(SUM(actual_cost_cents), 0) AS total_spend,
           COALESCE(SUM(upstream_cost_cents), 0) AS total_upstream_cost,
           COALESCE(SUM(CASE WHEN unit_type = 'image' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS total_images,
           COALESCE(SUM(CASE WHEN unit_type = 'video' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS total_video_sec,
           COUNT(*) AS total_jobs
         FROM jobs`
      );

      const estimatedCostCents = jobAgg?.total_upstream_cost ?? 0;
      const estimatedGrossProfitCents = revenue - estimatedCostCents;

      const days: string[] = [];
      for (let i = 13; i >= 0; i--) {
        days.push(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10));
      }
      const startDay = `${days[0]}T00:00:00.000Z`;

      const dailyRows = queryAll<{
        day: string;
        spend_cents: number;
        images_count: number;
        video_seconds: number;
      }>(
        db,
        `SELECT
           substr(created_at, 1, 10) AS day,
           COALESCE(SUM(actual_cost_cents), 0) AS spend_cents,
           COALESCE(SUM(CASE WHEN unit_type = 'image' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS images_count,
           COALESCE(SUM(CASE WHEN unit_type = 'video' AND status = 'succeeded' THEN actual_quantity ELSE 0 END), 0) AS video_seconds
         FROM jobs
         WHERE created_at >= ?
         GROUP BY substr(created_at, 1, 10)`,
        startDay
      );

      const byDay = new Map(dailyRows.map((r) => [r.day, r]));
      const dailySeries = days.map((date) => {
        const r = byDay.get(date);
        return {
          date,
          spend_cents: r?.spend_cents ?? 0,
          images_count: r?.images_count ?? 0,
          video_seconds: r?.video_seconds ?? 0,
        };
      });

      res.json({
        kpis: {
          total_organizations: orgCount,
          active_models: activeModels,
          pending_bank_orders: pendingBankOrders,
          pending_orders_count: pendingOrders,
          pendingOrdersCount: pendingOrders,
          active_channels_count: activeChannels,
          activeChannelsCount: activeChannels,
          total_paid_revenue_cents: revenue,
          total_platform_spend_cents: jobAgg?.total_spend ?? 0,
          estimated_cost_cents: estimatedCostCents,
          estimatedCostCents,
          estimated_gross_profit_cents: estimatedGrossProfitCents,
          estimatedGrossProfitCents,
          total_images_generated: jobAgg?.total_images ?? 0,
          total_video_seconds: jobAgg?.total_video_sec ?? 0,
          total_jobs: jobAgg?.total_jobs ?? 0,
        },
        estimatedCostCents,
        estimatedGrossProfitCents,
        activeChannelsCount: activeChannels,
        pendingOrdersCount: pendingOrders,
        daily_series: dailySeries,
        operations: adminOperations(db),
      });
    })
  );

  // ======================== 上游图片/视频 API 渠道接入中心 ========================
  router.get(
    '/channels',
    asyncHandler((_req, res) => {
      const rows = queryAll<UpstreamChannelRow>(
        db,
        'SELECT * FROM upstream_channels ORDER BY enabled DESC, weight DESC, created_at DESC'
      );
      res.json({ channels: rows.map(formatChannel) });
    })
  );

  router.post(
    '/channels',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const body = createChannelSchema.parse(req.body);

      const ssrf = transport?.validateUrl
        ? await transport.validateUrl(body.base_url)
        : await validateOutboundUrl(body.base_url, { requireDnsSuccess: false });
      if (!ssrf.allowed || !ssrf.normalizedUrl) {
        throw new AppError(400, 'SSRF_BLOCKED', ssrf.reason || '上游渠道地址未通过 SSRF 安全校验');
      }

      const id = generateId('chn');
      const now = new Date().toISOString();
      const apiKeyPlain = body.api_key && body.api_key.length > 0 ? body.api_key : null;
      const apiKeyEnc = apiKeyPlain ? encryptSecret(apiKeyPlain, config.appMasterKey) : null;
      const apiKeyLast4 = apiKeyPlain ? apiKeyPlain.slice(-4) : '';
      const autoSyncEnabled = body.autoSyncEnabled ?? body.auto_sync_enabled ?? true;
      const syncIntervalSec = body.syncIntervalSec ?? body.sync_interval_sec ?? 60;
      const filterInclude = body.modelFilterInclude ?? body.model_filter_include ?? '';
      const filterExclude = body.modelFilterExclude ?? body.model_filter_exclude ?? '';
      const rawDiscovered = Array.from(new Set(body.discoveredModels ?? body.discovered_models ?? [])).slice(0, 100);
      const discovered = filterModelsByChannelType(rawDiscovered, body.channel_type, {
        includePatterns: filterInclude,
        excludePatterns: filterExclude,
      });

      execute(
        db,
        `INSERT INTO upstream_channels (
          id, name, channel_type, protocol, base_url, auth_header, auth_prefix,
          api_key_encrypted, api_key_last4, default_headers_json, request_template_json,
          response_mapping_json, discovered_models_json, cost_per_unit_cents, weight, timeout_ms,
          enabled, auto_sync_enabled, sync_interval_sec, model_filter_include, model_filter_exclude,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        body.name,
        body.channel_type,
        body.protocol,
        ssrf.normalizedUrl,
        body.auth_header,
        body.auth_prefix,
        apiKeyEnc,
        apiKeyLast4,
        JSON.stringify(body.default_headers),
        JSON.stringify(body.request_template),
        JSON.stringify(body.response_mapping),
        JSON.stringify(discovered),
        body.cost_per_unit_cents,
        body.weight,
        body.timeout_ms,
        body.enabled ? 1 : 0,
        autoSyncEnabled ? 1 : 0,
        syncIntervalSec,
        filterInclude,
        filterExclude,
        now,
        now
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.channel.created',
        resourceType: 'upstream_channel',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          name: body.name,
          channel_type: body.channel_type,
          protocol: body.protocol,
          auto_sync_enabled: autoSyncEnabled,
        },
      });

      let created = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', id)!;
      let syncReport: ChannelSyncReport | undefined;

      if (created.enabled === 1 && created.auto_sync_enabled !== 0) {
        if (discovered.length > 0) {
          syncReport = syncChannelModelsFromList(db, created, discovered, {
            trigger: 'channel_create',
            updateChannelMeta: true,
            recordAudit: true,
          });
          created = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', id)!;
        } else if (config.nodeEnv !== 'test') {
          void syncSingleChannel(db, config, id, { transport, trigger: 'channel_create_bg' }).catch(() => {
            // 后台非阻塞同步失败不阻断创建响应
          });
        }
      }

      res.status(201).json({
        channel: formatChannel(created),
        ...(syncReport ? { syncReport, sync_report: syncReport } : {}),
      });
    })
  );

  // 一键并发同步全部已启用上游渠道（严格在 /:id 之前挂载）
  router.post(
    '/channels/sync-all',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const report = await syncAllEnabledChannels(db, config, {
        transport,
        trigger: 'admin_manual_all',
        includeManualChannels: true,
      });

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.channels.sync_all',
        resourceType: 'upstream_channel',
        resourceId: 'all',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          totalChannels: report.totalChannels,
          successChannels: report.successChannels,
          added: report.added.length,
          reactivated: report.reactivated.length,
          deactivated: report.deactivated.length,
        },
      });

      res.json(report);
    })
  );

  // 新建/编辑渠道时一键直拉上游模型列表（严格在 /:id 之前挂载）
  router.post(
    '/channels/fetch-models',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const body = fetchChannelModelsSchema.parse(req.body ?? {});
      const baseUrl = (body.baseUrl ?? body.base_url ?? '').trim();
      const channelId = body.channelId ?? body.channel_id ?? null;

      let resolvedBaseUrl = baseUrl;
      if (!resolvedBaseUrl && channelId) {
        const ch = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', channelId);
        if (!ch) throw new AppError(404, 'CHANNEL_NOT_FOUND', '指定的上游渠道不存在');
        resolvedBaseUrl = ch.base_url;
      }
      if (!resolvedBaseUrl) {
        throw new AppError(400, 'VALIDATION_ERROR', '请填写上游 API Base URL');
      }

      const result = await fetchUpstreamChannelModels(
        db,
        config,
        {
          baseUrl: resolvedBaseUrl,
          channelType: body.channelType ?? body.channel_type,
          modelFilterInclude: body.modelFilterInclude ?? body.model_filter_include,
          modelFilterExclude: body.modelFilterExclude ?? body.model_filter_exclude,
          protocol: body.protocol,
          authHeader: body.authHeader ?? body.auth_header,
          authPrefix: body.authPrefix ?? body.auth_prefix,
          apiKey: body.apiKey ?? body.api_key ?? null,
          channelId,
          defaultHeaders: body.defaultHeaders ?? body.default_headers,
          timeoutMs: body.timeoutMs ?? body.timeout_ms,
        },
        transport
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.channel.fetch_models',
        resourceType: 'upstream_channel',
        resourceId: channelId || 'unsaved_draft',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        status: result.ok ? 'success' : 'failure',
        metadata: { httpStatus: result.httpStatus, latencyMs: result.latencyMs, modelsCount: result.models.length },
      });

      res.json(result);
    })
  );

  router.patch(
    '/channels/:id',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const channelId = paramStr(req.params.id);
      const existing = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', channelId);
      if (!existing) throw new AppError(404, 'CHANNEL_NOT_FOUND', '上游渠道不存在');

      const body = patchChannelSchema.parse(req.body);
      let nextBaseUrl = existing.base_url;
      if (body.base_url !== undefined) {
        const ssrf = transport?.validateUrl
          ? await transport.validateUrl(body.base_url)
          : await validateOutboundUrl(body.base_url, { requireDnsSuccess: false });
        if (!ssrf.allowed || !ssrf.normalizedUrl) {
          throw new AppError(400, 'SSRF_BLOCKED', ssrf.reason || '上游渠道地址未通过 SSRF 安全校验');
        }
        nextBaseUrl = ssrf.normalizedUrl;
      }

      let nextEnc = existing.api_key_encrypted;
      let nextLast4 = existing.api_key_last4;
      if (body.api_key !== undefined) {
        if (body.api_key === null) {
          nextEnc = null;
          nextLast4 = '';
        } else if (body.api_key.length > 0) {
          nextEnc = encryptSecret(body.api_key, config.appMasterKey);
          nextLast4 = body.api_key.slice(-4);
        }
      }

      const now = new Date().toISOString();
      const nextChannelType = body.channel_type ?? existing.channel_type;
      const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled;
      const nextAutoSync =
        body.autoSyncEnabled !== undefined || body.auto_sync_enabled !== undefined
          ? (body.autoSyncEnabled ?? body.auto_sync_enabled)
            ? 1
            : 0
          : (existing.auto_sync_enabled ?? 1);
      const nextSyncInterval =
        body.syncIntervalSec ?? body.sync_interval_sec ?? existing.sync_interval_sec ?? 60;
      const nextFilterInclude =
        body.modelFilterInclude ?? body.model_filter_include ?? existing.model_filter_include ?? '';
      const nextFilterExclude =
        body.modelFilterExclude ?? body.model_filter_exclude ?? existing.model_filter_exclude ?? '';

      const filterChanged =
        nextChannelType !== existing.channel_type ||
        nextFilterInclude !== (existing.model_filter_include ?? '') ||
        nextFilterExclude !== (existing.model_filter_exclude ?? '');

      let nextDiscovered = existing.discovered_models_json ?? '[]';
      let explicitDiscoveredList: string[] | null = null;
      if (body.discoveredModels !== undefined || body.discovered_models !== undefined) {
        const rawDisc = Array.from(new Set(body.discoveredModels ?? body.discovered_models ?? [])).slice(0, 100);
        explicitDiscoveredList = filterModelsByChannelType(rawDisc, nextChannelType, {
          includePatterns: nextFilterInclude,
          excludePatterns: nextFilterExclude,
        });
        nextDiscovered = JSON.stringify(explicitDiscoveredList);
      } else if (filterChanged) {
        try {
          const prevList = JSON.parse(existing.discovered_models_json || '[]') as unknown;
          if (Array.isArray(prevList)) {
            const rawPrev = prevList.filter((x): x is string => typeof x === 'string');
            nextDiscovered = JSON.stringify(
              filterModelsByChannelType(rawPrev, nextChannelType, {
                includePatterns: nextFilterInclude,
                excludePatterns: nextFilterExclude,
              })
            );
          }
        } catch {
          // ignore
        }
      }

      execute(
        db,
        `UPDATE upstream_channels
         SET name = ?, channel_type = ?, protocol = ?, base_url = ?, auth_header = ?, auth_prefix = ?,
             api_key_encrypted = ?, api_key_last4 = ?, default_headers_json = ?,
             request_template_json = ?, response_mapping_json = ?, discovered_models_json = ?,
             cost_per_unit_cents = ?, weight = ?, timeout_ms = ?, enabled = ?,
             auto_sync_enabled = ?, sync_interval_sec = ?, model_filter_include = ?, model_filter_exclude = ?,
             updated_at = ?
         WHERE id = ?`,
        body.name ?? existing.name,
        nextChannelType,
        body.protocol ?? existing.protocol,
        nextBaseUrl,
        body.auth_header ?? existing.auth_header,
        body.auth_prefix ?? existing.auth_prefix,
        nextEnc,
        nextLast4,
        body.default_headers !== undefined ? JSON.stringify(body.default_headers) : existing.default_headers_json,
        body.request_template !== undefined ? JSON.stringify(body.request_template) : existing.request_template_json,
        body.response_mapping !== undefined ? JSON.stringify(body.response_mapping) : existing.response_mapping_json,
        nextDiscovered,
        body.cost_per_unit_cents ?? existing.cost_per_unit_cents,
        body.weight ?? existing.weight,
        body.timeout_ms ?? existing.timeout_ms,
        nextEnabled,
        nextAutoSync,
        nextSyncInterval,
        nextFilterInclude,
        nextFilterExclude,
        now,
        existing.id
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.channel.updated',
        resourceType: 'upstream_channel',
        resourceId: existing.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { enabled: nextEnabled === 1, auto_sync_enabled: nextAutoSync === 1 },
      });

      let updated = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', existing.id)!;
      let syncReport: ChannelSyncReport | undefined;
      let reconcileResult: ReturnType<typeof reconcileModelsForDisabledOrDeletedChannel> | undefined;

      if (nextEnabled === 0 && existing.enabled === 1) {
        reconcileResult = reconcileModelsForDisabledOrDeletedChannel(db, existing.id);
      } else if (nextEnabled === 1 && nextAutoSync === 1) {
        if (explicitDiscoveredList && explicitDiscoveredList.length > 0) {
          syncReport = syncChannelModelsFromList(db, updated, explicitDiscoveredList, {
            trigger: 'channel_update',
            updateChannelMeta: true,
            recordAudit: true,
          });
          updated = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', existing.id)!;
        } else if (
          config.nodeEnv !== 'test' &&
          (body.base_url !== undefined ||
            body.api_key !== undefined ||
            filterChanged ||
            (existing.enabled === 0 && nextEnabled === 1))
        ) {
          void syncSingleChannel(db, config, existing.id, { transport, trigger: 'channel_update_bg' }).catch(() => {
            // 后台非阻塞同步失败不阻断更新响应
          });
        }
      }

      res.json({
        channel: formatChannel(updated),
        ...(syncReport ? { syncReport, sync_report: syncReport } : {}),
        ...(reconcileResult ? { reconcileResult } : {}),
      });
    })
  );

  router.delete(
    '/channels/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const channelId = paramStr(req.params.id);
      const existing = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', channelId);
      if (!existing) throw new AppError(404, 'CHANNEL_NOT_FOUND', '上游渠道不存在');

      // 必须在删除渠道且未清零 models.channel_id 之前调用 reconcile，确保自动切换备选或软下架独享模型并刷新套餐
      const reconcileResult = runImmediateTransaction(db, () => {
        const rec = reconcileModelsForDisabledOrDeletedChannel(db, channelId, { deleted: true });
        execute(db, 'DELETE FROM upstream_channels WHERE id = ?', channelId);
        return rec;
      });

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.channel.deleted',
        resourceType: 'upstream_channel',
        resourceId: channelId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          switched: reconcileResult.switched.length,
          deactivated: reconcileResult.deactivated.length,
        },
      });

      res.json({ ok: true, id: channelId, reconcileResult });
    })
  );

  router.post(
    '/channels/:id/sync',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const channelId = paramStr(req.params.id);
      const channel = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', channelId);
      if (!channel) throw new AppError(404, 'CHANNEL_NOT_FOUND', '上游渠道不存在');

      const report = await syncSingleChannel(db, config, channelId, {
        transport,
        trigger: 'admin_manual',
      });

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.channel.synced',
        resourceType: 'upstream_channel',
        resourceId: channelId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        status: report.ok ? 'success' : 'failure',
        metadata: {
          httpStatus: report.httpStatus,
          discoveredCount: report.discoveredCount,
          added: report.added.length,
          reactivated: report.reactivated.length,
          deactivated: report.deactivated.length,
        },
      });

      res.json(report);
    })
  );

  router.post(
    '/channels/:id/test',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const channelId = paramStr(req.params.id);
      const channel = queryOne<UpstreamChannelRow>(db, 'SELECT * FROM upstream_channels WHERE id = ?', channelId);
      if (!channel) throw new AppError(404, 'CHANNEL_NOT_FOUND', '上游渠道不存在');

      const body = testChannelSchema.parse(req.body ?? {});
      const result = await testUpstreamChannel(db, config, channel, body, transport);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.channel.tested',
        resourceType: 'upstream_channel',
        resourceId: channel.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        status: result.ok ? 'success' : 'failure',
        metadata: { httpStatus: result.httpStatus, latencyMs: result.latencyMs },
      });

      res.json(result);
    })
  );

  // ======================== 运营后台专属「生图与视频实测台」（免扣费、零脏数据、视频异步 202 防超时） ========================
  const ADMIN_TEST_MIME_MAP: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
  };

  interface AdminTestMediaItem {
    index: number;
    url: string;
    posterUrl?: string;
    mimeType: string;
    width: number;
    height: number;
    sizeBytes: number;
    durationSeconds?: number;
  }

  interface AdminVideoProgressUpdate {
    progress: number;
    stage: string;
    upstreamStatus?: string;
    upstreamTaskId?: string;
  }

  interface AdminTestTaskRecord {
    testId: string;
    mode: 'image' | 'video';
    status: 'processing' | 'succeeded' | 'failed';
    progress: number;
    stage: string;
    upstreamStatus?: string;
    upstreamTaskId?: string;
    startedAtMs: number;
    updatedAtMs: number;
    finishedAtMs?: number;
    latencyMs: number;
    channelName: string;
    upstreamModel: string;
    providerSource: 'channel' | 'builtin';
    media: AdminTestMediaItem[];
    sanitizedSummary: string;
    error?: { code: string; message: string };
  }

  const MAX_ADMIN_TEST_TASKS = 200;
  const ADMIN_TEST_TASK_TTL_MS = 24 * 60 * 60 * 1000;
  const adminTestTasks = new Map<string, AdminTestTaskRecord>();

  function pruneAdminTestTasks(): void {
    const now = Date.now();
    for (const [id, task] of adminTestTasks.entries()) {
      const refTime = task.status === 'processing' ? task.startedAtMs : task.updatedAtMs;
      if (now - refTime > ADMIN_TEST_TASK_TTL_MS) {
        adminTestTasks.delete(id);
      }
    }
    while (adminTestTasks.size >= MAX_ADMIN_TEST_TASKS) {
      let evictedKey: string | null = null;
      for (const [id, task] of adminTestTasks.entries()) {
        if (task.status !== 'processing') {
          evictedKey = id;
          break;
        }
      }
      if (!evictedKey) {
        const firstKey = adminTestTasks.keys().next().value;
        evictedKey = typeof firstKey === 'string' ? firstKey : null;
      }
      if (!evictedKey) break;
      adminTestTasks.delete(evictedKey);
    }
  }

  function sanitizeAdminTestError(rawMsg: string, secretsToMask: string[]): string {
    const base = sanitizeSummaryText(rawMsg, secretsToMask);
    const stripped = base.replace(
      /\b(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
      '[internal-host]'
    );
    return stripped || '上游实测调用失败，请检查渠道模型 ID、参数或上游状态';
  }

  function formatAdminTestTaskResponse(task: AdminTestTaskRecord) {
    const latencyMs =
      task.status === 'processing' ? Math.max(0, Date.now() - task.startedAtMs) : task.latencyMs;
    return {
      ok: task.status !== 'failed',
      async: true,
      testId: task.testId,
      mode: task.mode,
      status: task.status,
      progress: task.progress,
      stage: task.stage,
      ...(task.upstreamStatus ? { upstreamStatus: task.upstreamStatus } : {}),
      ...(task.upstreamTaskId ? { upstreamTaskId: task.upstreamTaskId } : {}),
      latencyMs,
      channelName: task.channelName,
      upstreamModel: task.upstreamModel,
      providerSource: task.providerSource,
      media: task.media,
      sanitizedSummary: task.sanitizedSummary,
      ...(task.error ? { error: task.error, errorMessage: task.error.message } : {}),
    };
  }

  function mimeForFilename(filename: string): string {
    const ext = filename.slice(filename.lastIndexOf('.')).toLowerCase();
    return ADMIN_TEST_MIME_MAP[ext] || 'application/octet-stream';
  }

  router.get(
    '/playground/test/:testId',
    asyncHandler((req, res) => {
      const testId = paramStr(req.params.testId);
      if (!/^admtest_[a-f0-9]{16,32}$/.test(testId)) {
        throw new AppError(400, 'INVALID_TEST_ID', '非法的实测任务 ID 格式');
      }
      pruneAdminTestTasks();
      const task = adminTestTasks.get(testId);
      if (!task) {
        throw new AppError(404, 'TEST_TASK_NOT_FOUND', '实测任务不存在或已过期清理');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json(formatAdminTestTaskResponse(task));
    })
  );

  router.post(
    '/playground/test',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const body = adminPlaygroundTestSchema.parse(req.body ?? {});

      if (body.targetType === 'channel' && !body.channelId) {
        throw new AppError(400, 'CHANNEL_REQUIRED', '直连渠道测试模式下必须选择上游渠道');
      }
      if (body.targetType === 'model' && !body.modelId) {
        throw new AppError(400, 'MODEL_REQUIRED', '模型测试模式下必须选择商城模型');
      }

      cleanupOldAdminTests(config.mediaDir);

      const testId = `admtest_${generateRandomHex(12)}`;
      const outputDir = path.join(config.mediaDir, '_admin_tests', testId);
      const startedMs = Date.now();
      const withAudio = body.withAudio ?? body.with_audio ?? true;
      const actorType: 'api_key' | 'user' = req.authAdminKey ? 'api_key' : 'user';
      const clientIp = req.clientIp;
      const userAgent = String(req.headers['user-agent'] ?? '');

      let secretsToMask: string[] = [];
      let channelName = '';
      let upstreamModel = '';
      let providerSource: 'channel' | 'builtin' = 'builtin';
      let resolution = body.resolution?.trim() || (body.mode === 'image' ? '1024x1024' : '720p');

      try {
        // ---------- 同步前置解析目标渠道 / 模型（保证 400/404 同步返回） ----------
        let targetChannel: UpstreamChannelRow | null = null;
        let targetModel: ModelRow | null = null;
        let syntheticModel: ModelRow | null = null;

        if (body.targetType === 'channel') {
          const ch = queryOne<UpstreamChannelRow>(
            db,
            'SELECT * FROM upstream_channels WHERE id = ?',
            body.channelId!
          );
          if (!ch) throw new AppError(404, 'CHANNEL_NOT_FOUND', '指定的上游渠道不存在');
          if (ch.api_key_encrypted) {
            try {
              secretsToMask = [decryptSecret(ch.api_key_encrypted, config.appMasterKey)];
            } catch {
              secretsToMask = [];
            }
          }

          resolution = body.resolution?.trim() || (body.mode === 'image' ? '1024x1024' : '720p');
          targetChannel = ch;
          channelName = ch.name;
          upstreamModel = body.upstreamModel?.trim() || (body.mode === 'image' ? 'gpt-image-2' : 'kling-v1');
          providerSource = 'channel';

          syntheticModel = {
            id: upstreamModel,
            name: ch.name,
            unit_type: body.mode,
            price_per_unit_cents: 1,
            description: '',
            badge: '',
            avg_latency_sec: 10,
            supported_resolutions_json: '[]',
            default_resolution: resolution,
            features_json: '[]',
            status: 'active',
            provider_type: 'custom_http',
            upstream_url: null,
            upstream_model: upstreamModel,
            upstream_api_key_enc: null,
            channel_id: ch.id,
            upstream_model_id: upstreamModel,
            fallback_channel_id: null,
            sales_count: 0,
            sort_order: 0,
            created_at: ch.created_at,
            updated_at: ch.updated_at,
          };
        } else {
          const model = resolveModelByIdOrAlias(db, body.modelId!, { activeOnly: false });
          if (!model) throw new AppError(404, 'MODEL_NOT_FOUND', '指定的商城模型不存在');
          if (model.unit_type !== body.mode) {
            throw new AppError(
              400,
              'MODEL_TYPE_MISMATCH',
              `模型 ${model.name} 为${model.unit_type === 'image' ? '图像' : '视频'}模型，请切换对应实测模式`
            );
          }

          let supportedResolutions: string[] = [];
          try {
            const parsed = JSON.parse(model.supported_resolutions_json) as unknown;
            if (Array.isArray(parsed)) {
              supportedResolutions = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
            }
          } catch {
            supportedResolutions = [];
          }
          resolution =
            body.resolution?.trim() ||
            model.default_resolution ||
            (body.mode === 'image' ? '1024x1024' : '720p');
          if (supportedResolutions.length > 0 && !supportedResolutions.includes(resolution)) {
            throw new AppError(
              400,
              'UNSUPPORTED_RESOLUTION',
              `模型 ${model.name} 当前仅支持 ${supportedResolutions.join(' / ')} 分辨率，不支持 ${resolution}`
            );
          }

          targetModel = model;
          upstreamModel = model.upstream_model_id || model.upstream_model || model.id;

          // 收集模型与主备渠道密钥以供异常摘要强制脱敏，绝不泄露明文密钥
          const modelSecretCandidates: string[] = [];
          if (model.upstream_api_key_enc) {
            try {
              modelSecretCandidates.push(decryptSecret(model.upstream_api_key_enc, config.appMasterKey));
            } catch {
              // ignore decrypt error
            }
          }
          for (const boundChId of [model.channel_id, model.fallback_channel_id]) {
            if (!boundChId) continue;
            const boundCh = queryOne<{ name: string; api_key_encrypted: string | null }>(
              db,
              'SELECT name, api_key_encrypted FROM upstream_channels WHERE id = ?',
              boundChId
            );
            if (boundChId === model.channel_id && boundCh) {
              channelName = boundCh.name;
              providerSource = 'channel';
            }
            if (boundCh?.api_key_encrypted) {
              try {
                modelSecretCandidates.push(decryptSecret(boundCh.api_key_encrypted, config.appMasterKey));
              } catch {
                // ignore decrypt error
              }
            }
          }
          if (!channelName) {
            channelName = model.channel_id ? model.name : '内置高保真渲染引擎';
            providerSource = model.channel_id ? 'channel' : 'builtin';
          }
          secretsToMask = modelSecretCandidates;
        }

        // ---------- 图像实测：保持同步直接返回 200 ----------
        if (body.mode === 'image') {
          if (body.targetType === 'channel' && targetChannel && syntheticModel) {
            const effectiveTimeout = Math.min(Math.max(targetChannel.timeout_ms, 60_000), 180_000);
            const artifacts = await executeChannelImage(
              config,
              targetChannel,
              {
                jobId: testId,
                outputDir,
                timeoutMsOverride: effectiveTimeout,
                model: syntheticModel,
                prompt: body.prompt,
                negativePrompt: body.negativePrompt,
                resolution,
                style: body.style,
                count: body.count,
              },
              transport
            );
            const latencyMs = Date.now() - startedMs;
            const media: AdminTestMediaItem[] = artifacts.map((a) => ({
              index: a.index,
              url: `/api/admin/playground/media/${testId}/${a.filename}`,
              mimeType: mimeForFilename(a.filename),
              width: a.width,
              height: a.height,
              sizeBytes: a.sizeBytes,
            }));
            const sanitizedSummary = `运营实测生图成功（直连渠道「${channelName}」/ ${upstreamModel}，共 ${media.length} 张，耗时 ${latencyMs}ms）`;

            recordAuditLog(db, {
              orgId: s.orgId,
              userId: s.userId,
              actorEmail: s.email,
              actorType,
              action: 'admin.playground_test',
              resourceType: 'upstream_channel',
              resourceId: targetChannel.id,
              ipAddress: clientIp,
              userAgent,
              metadata: { mode: 'image', targetType: 'channel', upstreamModel, count: media.length, latencyMs },
            });

            res.json({
              ok: true,
              async: false,
              status: 'succeeded',
              progress: 100,
              stage: '生图完成',
              testId,
              mode: 'image',
              latencyMs,
              channelName,
              upstreamModel,
              providerSource,
              media,
              sanitizedSummary,
            });
            return;
          }

          if (targetModel) {
            const gen = await runImageProvider(
              config,
              {
                jobId: testId,
                outputDir,
                timeoutMsOverride: 180_000,
                model: targetModel,
                prompt: body.prompt,
                negativePrompt: body.negativePrompt,
                resolution,
                style: body.style,
                count: body.count,
              },
              { db, transport }
            );
            const latencyMs = Date.now() - startedMs;
            providerSource = gen.usedChannelId ? 'channel' : 'builtin';
            if (gen.usedChannelId) {
              const boundCh = queryOne<{ name: string }>(db, 'SELECT name FROM upstream_channels WHERE id = ?', gen.usedChannelId);
              channelName = boundCh?.name || targetModel.name;
            } else {
              channelName = '内置高保真渲染引擎';
            }

            const media: AdminTestMediaItem[] = gen.artifacts.map((a) => ({
              index: a.index,
              url: `/api/admin/playground/media/${testId}/${a.filename}`,
              mimeType: mimeForFilename(a.filename),
              width: a.width,
              height: a.height,
              sizeBytes: a.sizeBytes,
            }));
            const sanitizedSummary = `运营实测生图成功（模型「${targetModel.name}」· ${channelName}，共 ${media.length} 张，耗时 ${latencyMs}ms）`;

            recordAuditLog(db, {
              orgId: s.orgId,
              userId: s.userId,
              actorEmail: s.email,
              actorType,
              action: 'admin.playground_test',
              resourceType: 'model',
              resourceId: targetModel.id,
              ipAddress: clientIp,
              userAgent,
              metadata: { mode: 'image', targetType: 'model', modelId: targetModel.id, providerSource, latencyMs },
            });

            res.json({
              ok: true,
              async: false,
              status: 'succeeded',
              progress: 100,
              stage: '生图完成',
              testId,
              mode: 'image',
              latencyMs,
              channelName,
              upstreamModel,
              providerSource,
              media,
              sanitizedSummary,
            });
            return;
          }
        }

        // ---------- 视频实测：默认异步 202 秒返回 + 轻量轮询（彻底杜绝 504/499；支持 async: false 兼容同步测试） ----------
        const executeVideoWork = async (
          onProgress?: (update: AdminVideoProgressUpdate) => void
        ): Promise<{
          media: AdminTestMediaItem[];
          channelName: string;
          providerSource: 'channel' | 'builtin';
          durationSeconds: number;
          sanitizedSummary: string;
          resourceType: 'upstream_channel' | 'model';
          resourceId: string;
        }> => {
          if (body.targetType === 'channel' && targetChannel && syntheticModel) {
            const effectiveTimeout =
              config.nodeEnv === 'test'
                ? Math.min(Math.max(targetChannel.timeout_ms, 60_000), 300_000)
                : Math.max(targetChannel.timeout_ms, 900_000);
            const artifact = await executeChannelVideo(
              config,
              targetChannel,
              {
                jobId: testId,
                outputDir,
                timeoutMsOverride: effectiveTimeout,
                model: syntheticModel,
                prompt: body.prompt,
                negativePrompt: body.negativePrompt,
                resolution,
                style: body.style,
                durationSeconds: body.durationSeconds,
                withAudio,
                fps: body.fps,
                onProgress,
              },
              transport,
              { onProgress }
            );
            const latencyMs = Date.now() - startedMs;
            const media: AdminTestMediaItem[] = [
              {
                index: 0,
                url: `/api/admin/playground/media/${testId}/${artifact.videoFilename}`,
                posterUrl: `/api/admin/playground/media/${testId}/${artifact.posterFilename}`,
                mimeType: mimeForFilename(artifact.videoFilename),
                width: artifact.width,
                height: artifact.height,
                sizeBytes: artifact.sizeBytes,
                durationSeconds: artifact.durationSeconds,
              },
            ];
            return {
              media,
              channelName: targetChannel.name,
              providerSource: 'channel',
              durationSeconds: artifact.durationSeconds,
              sanitizedSummary: `运营实测生视频成功（直连渠道「${targetChannel.name}」/ ${upstreamModel}，${artifact.durationSeconds} 秒，耗时 ${latencyMs}ms）`,
              resourceType: 'upstream_channel',
              resourceId: targetChannel.id,
            };
          }

          if (!targetModel) {
            throw new AppError(404, 'MODEL_NOT_FOUND', '指定的商城模型不存在');
          }
          const effectiveTimeout = config.nodeEnv === 'test' ? 300_000 : 900_000;
          const gen = await runVideoProvider(
            config,
            {
              jobId: testId,
              outputDir,
              timeoutMsOverride: effectiveTimeout,
              model: targetModel,
              prompt: body.prompt,
              negativePrompt: body.negativePrompt,
              resolution,
              style: body.style,
              durationSeconds: body.durationSeconds,
              withAudio,
              fps: body.fps,
              onProgress,
            },
            { db, transport, onProgress }
          );
          const latencyMs = Date.now() - startedMs;
          const resolvedProviderSource: 'channel' | 'builtin' = gen.usedChannelId ? 'channel' : 'builtin';
          let resolvedChannelName = '内置高保真渲染引擎';
          if (gen.usedChannelId) {
            try {
              const boundCh = queryOne<{ name: string }>(
                db,
                'SELECT name FROM upstream_channels WHERE id = ?',
                gen.usedChannelId
              );
              resolvedChannelName = boundCh?.name || targetModel.name;
            } catch {
              resolvedChannelName = targetModel.name;
            }
          }
          const media: AdminTestMediaItem[] = [
            {
              index: 0,
              url: `/api/admin/playground/media/${testId}/${gen.artifact.videoFilename}`,
              posterUrl: `/api/admin/playground/media/${testId}/${gen.artifact.posterFilename}`,
              mimeType: mimeForFilename(gen.artifact.videoFilename),
              width: gen.artifact.width,
              height: gen.artifact.height,
              sizeBytes: gen.artifact.sizeBytes,
              durationSeconds: gen.artifact.durationSeconds,
            },
          ];
          return {
            media,
            channelName: resolvedChannelName,
            providerSource: resolvedProviderSource,
            durationSeconds: gen.artifact.durationSeconds,
            sanitizedSummary: `运营实测生视频成功（模型「${targetModel.name}」· ${resolvedChannelName}，${gen.artifact.durationSeconds} 秒，耗时 ${latencyMs}ms）`,
            resourceType: 'model',
            resourceId: targetModel.id,
          };
        };

        const runAsync = body.async !== false;
        if (runAsync) {
          pruneAdminTestTasks();
          const task: AdminTestTaskRecord = {
            testId,
            mode: 'video',
            status: 'processing',
            progress: 5,
            stage: '已提交，正在连接上游视频渠道...',
            startedAtMs: startedMs,
            updatedAtMs: startedMs,
            latencyMs: 0,
            channelName,
            upstreamModel,
            providerSource,
            media: [],
            sanitizedSummary: '视频实测任务已提交，后台正在异步渲染与轮询',
          };
          adminTestTasks.set(testId, task);

          const onProgress = (update: AdminVideoProgressUpdate): void => {
            if (task.status !== 'processing') return;
            const nextProgress = Math.min(99, Math.max(task.progress, Math.round(update.progress)));
            task.progress = nextProgress;
            if (update.stage && update.stage.trim().length > 0) {
              task.stage = update.stage.trim();
            }
            if (update.upstreamStatus) {
              task.upstreamStatus = update.upstreamStatus;
            }
            if (update.upstreamTaskId) {
              task.upstreamTaskId = update.upstreamTaskId;
            }
            task.updatedAtMs = Date.now();
            task.latencyMs = task.updatedAtMs - task.startedAtMs;
          };

          void (async () => {
            try {
              const result = await executeVideoWork(onProgress);
              const finishedMs = Date.now();
              task.status = 'succeeded';
              task.progress = 100;
              task.stage = '高清视频成片已就绪';
              task.finishedAtMs = finishedMs;
              task.updatedAtMs = finishedMs;
              task.latencyMs = finishedMs - task.startedAtMs;
              task.channelName = result.channelName;
              task.providerSource = result.providerSource;
              task.media = result.media;
              task.sanitizedSummary = result.sanitizedSummary;
              task.error = undefined;

              try {
                recordAuditLog(db, {
                  orgId: s.orgId,
                  userId: s.userId,
                  actorEmail: s.email,
                  actorType,
                  action: 'admin.playground_test',
                  resourceType: result.resourceType,
                  resourceId: result.resourceId,
                  ipAddress: clientIp,
                  userAgent,
                  metadata: {
                    mode: 'video',
                    async: true,
                    targetType: body.targetType,
                    upstreamModel,
                    resolution,
                    withAudio,
                    durationSeconds: result.durationSeconds,
                    providerSource: result.providerSource,
                    latencyMs: task.latencyMs,
                  },
                });
              } catch {
                // ignore audit write failure if db is closing during shutdown
              }
            } catch (err) {
              try {
                fs.rmSync(outputDir, { recursive: true, force: true });
              } catch {
                // ignore cleanup
              }
              const finishedMs = Date.now();
              const latencyMs = finishedMs - task.startedAtMs;
              const rawMsg = err instanceof AppError ? err.message : describeNetworkError(err);
              const sanitized = sanitizeAdminTestError(rawMsg, secretsToMask);
              const summary = `实测失败（${latencyMs}ms）：${sanitized}`;

              task.status = 'failed';
              task.progress = 100;
              task.stage = '视频实测任务失败';
              task.finishedAtMs = finishedMs;
              task.updatedAtMs = finishedMs;
              task.latencyMs = latencyMs;
              task.media = [];
              task.sanitizedSummary = summary;
              task.error = {
                code: 'UPSTREAM_TEST_FAILED',
                message: summary,
              };

              try {
                recordAuditLog(db, {
                  orgId: s.orgId,
                  userId: s.userId,
                  actorEmail: s.email,
                  actorType,
                  action: 'admin.playground_test',
                  resourceType: body.targetType === 'channel' ? 'upstream_channel' : 'model',
                  resourceId: body.channelId || body.modelId || '',
                  ipAddress: clientIp,
                  userAgent,
                  status: 'failure',
                  metadata: {
                    mode: 'video',
                    async: true,
                    targetType: body.targetType,
                    latencyMs,
                    summary: sanitized,
                  },
                });
              } catch {
                // ignore audit write failure if db is closing during shutdown
              }
            }
          })();

          res.status(202).json(formatAdminTestTaskResponse(task));
          return;
        }

        // 兼容显式 async: false 同步视频实测模式
        req.setTimeout?.(310_000);
        res.setTimeout?.(310_000);
        const syncResult = await executeVideoWork();
        const latencyMs = Date.now() - startedMs;

        recordAuditLog(db, {
          orgId: s.orgId,
          userId: s.userId,
          actorEmail: s.email,
          actorType,
          action: 'admin.playground_test',
          resourceType: syncResult.resourceType,
          resourceId: syncResult.resourceId,
          ipAddress: clientIp,
          userAgent,
          metadata: {
            mode: 'video',
            async: false,
            targetType: body.targetType,
            upstreamModel,
            resolution,
            withAudio,
            durationSeconds: syncResult.durationSeconds,
            providerSource: syncResult.providerSource,
            latencyMs,
          },
        });

        res.json({
          ok: true,
          async: false,
          status: 'succeeded',
          progress: 100,
          stage: '高清视频成片已就绪',
          testId,
          mode: 'video',
          latencyMs,
          channelName: syncResult.channelName,
          upstreamModel,
          providerSource: syncResult.providerSource,
          media: syncResult.media,
          sanitizedSummary: syncResult.sanitizedSummary,
        });
        return;
      } catch (err) {
        try {
          fs.rmSync(outputDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup
        }
        if (err instanceof AppError && (err.statusCode === 400 || err.statusCode === 404)) {
          throw err;
        }
        const latencyMs = Date.now() - startedMs;
        const rawMsg = err instanceof AppError ? err.message : describeNetworkError(err);
        const sanitized = sanitizeAdminTestError(rawMsg, secretsToMask);

        recordAuditLog(db, {
          orgId: s.orgId,
          userId: s.userId,
          actorEmail: s.email,
          actorType,
          action: 'admin.playground_test',
          resourceType: body.targetType === 'channel' ? 'upstream_channel' : 'model',
          resourceId: body.channelId || body.modelId || '',
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          metadata: { mode: body.mode, targetType: body.targetType, latencyMs, summary: sanitized },
        });

        res.status(502).json({
          ok: false,
          async: false,
          status: 'failed',
          progress: 100,
          stage: '实测任务失败',
          testId,
          mode: body.mode,
          latencyMs,
          channelName,
          upstreamModel,
          providerSource,
          media: [],
          sanitizedSummary: `实测失败（${latencyMs}ms）：${sanitized}`,
          errorMessage: `实测失败（${latencyMs}ms）：${sanitized}`,
          error: {
            code: 'UPSTREAM_TEST_FAILED',
            message: `实测失败（${latencyMs}ms）：${sanitized}`,
          },
        });
      }
    })
  );

  // 受控运营实测媒体读取路由（强制 Admin 鉴权 + 路径遍历防线 + 视频 Range 206 流式播放）
  router.use('/playground/media', (req, _res, next) => {
    const raw = req.originalUrl.split('?')[0];
    if (
      raw.includes('..') ||
      /%2e/i.test(raw) ||
      /%2f/i.test(raw) ||
      /%5c/i.test(raw) ||
      raw.includes('\\') ||
      raw.includes('\0')
    ) {
      next(new AppError(400, 'INVALID_MEDIA_PATH', '非法实测媒体路径，已触发路径遍历防护'));
      return;
    }
    next();
  });

  router.get(
    '/playground/media/:testId/:filename',
    asyncHandler((req, res) => {
      const testId = paramStr(req.params.testId);
      const filename = paramStr(req.params.filename);

      if (
        !/^admtest_[a-f0-9]{16,32}$/.test(testId) ||
        !/^[a-zA-Z0-9._-]{1,64}\.(png|jpg|jpeg|webp|mp4|webm)$/.test(filename) ||
        filename.includes('..')
      ) {
        throw new AppError(400, 'INVALID_MEDIA_PATH', '非法实测媒体文件参数');
      }

      const adminTestsRoot = path.resolve(config.mediaDir, '_admin_tests');
      const fullPath = path.resolve(adminTestsRoot, testId, filename);
      if (!fullPath.startsWith(adminTestsRoot + path.sep)) {
        throw new AppError(400, 'INVALID_MEDIA_PATH', '非法实测媒体路径边界');
      }
      if (!fs.existsSync(fullPath)) {
        throw new AppError(404, 'MEDIA_FILE_MISSING', '实测媒体文件不存在或已过期清理');
      }

      const contentType = mimeForFilename(filename);
      const stat = fs.statSync(fullPath);

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Accept-Ranges', 'bytes');

      const rangeHeader = req.headers.range;
      if (rangeHeader && (contentType === 'video/mp4' || contentType === 'video/webm')) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (match) {
          const start = match[1] ? parseInt(match[1], 10) : 0;
          const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
          if (start <= end && start < stat.size) {
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            res.setHeader('Content-Length', String(end - start + 1));
            fs.createReadStream(fullPath, { start, end }).pipe(res);
            return;
          }
        }
      }

      res.setHeader('Content-Length', String(stat.size));
      fs.createReadStream(fullPath).pipe(res);
    })
  );

  router.use('/playground/media', (_req, _res, next) => {
    next(new AppError(400, 'INVALID_MEDIA_PATH', '非法实测媒体访问路径'));
  });

  // ======================== 商城套餐商品管理 ========================
  router.get(
    '/store-products',
    asyncHandler((_req, res) => {
      const rows = queryAll<StoreProductRow>(
        db,
        'SELECT * FROM store_products ORDER BY sort_order ASC, price_cents ASC'
      );
      const modelMetaMap = loadModelMetaMap(db);
      const activeModels = loadActiveModelMetaList(db);
      const redeemShop = getPublicRedeemShop(db);
      res.json({
        products: rows.map((r) =>
          formatPublicProduct(r, modelMetaMap, activeModels, {
            fallbackBuyUrl: redeemShop.buyUrl,
            includeAdminCustomBuyUrl: true,
          })
        ),
      });
    })
  );

  router.post(
    '/store-products',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = createProductSchema.parse(req.body);
      const dup = queryOne<{ id: string }>(db, 'SELECT id FROM store_products WHERE sku = ?', body.sku);
      if (dup) throw new AppError(409, 'SKU_EXISTS', `商品 SKU ${body.sku} 已存在`);

      const buyUrl = (body.buyUrl ?? body.buy_url ?? '').trim();
      assertSafeHttpOrEmptyUrl(buyUrl, '外部商城购买链接');

      const defaultBucket =
        body.product_type === 'image_pack'
          ? 'image_all'
          : body.product_type === 'video_pack'
            ? 'video_all'
            : 'balance_all';
      const allowedModels = body.allowed_models ?? body.allowedModels ?? ['*'];
      const quotaBucket = body.quota_bucket ?? body.quotaBucket ?? defaultBucket;

      const id = generateId('prod');
      const now = new Date().toISOString();
      execute(
        db,
        `INSERT INTO store_products (
          id, sku, name, subtitle, product_type, price_cents, original_price_cents,
          grant_balance_cents, grant_image_units, grant_video_seconds,
          allowed_models_json, quota_bucket,
          badge, features_json, buy_url, sales_count, sort_order, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        id,
        body.sku,
        body.name,
        body.subtitle,
        body.product_type,
        body.price_cents,
        body.original_price_cents || body.price_cents,
        body.grant_balance_cents,
        body.grant_image_units,
        body.grant_video_seconds,
        JSON.stringify(allowedModels),
        quotaBucket,
        body.badge,
        JSON.stringify(body.features),
        buyUrl,
        body.sort_order,
        body.enabled ? 1 : 0,
        now,
        now
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.product.created',
        resourceType: 'store_product',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          sku: body.sku,
          price_cents: body.price_cents,
          product_type: body.product_type,
          quota_bucket: quotaBucket,
          allowed_models: allowedModels,
        },
      });

      const created = queryOne<StoreProductRow>(db, 'SELECT * FROM store_products WHERE id = ?', id)!;
      const redeemShop = getPublicRedeemShop(db);
      res.status(201).json({
        product: formatPublicProduct(created, loadModelMetaMap(db), loadActiveModelMetaList(db), {
          fallbackBuyUrl: redeemShop.buyUrl,
          includeAdminCustomBuyUrl: true,
        }),
      });
    })
  );

  router.patch(
    '/store-products/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const productId = paramStr(req.params.id);
      const existing = queryOne<StoreProductRow>(db, 'SELECT * FROM store_products WHERE id = ?', productId);
      if (!existing) throw new AppError(404, 'PRODUCT_NOT_FOUND', '商城商品不存在');

      const body = patchProductSchema.parse(req.body);
      const nextBuyUrl =
        body.buyUrl !== undefined || body.buy_url !== undefined
          ? (body.buyUrl ?? body.buy_url ?? '').trim()
          : (existing.buy_url ?? '');
      assertSafeHttpOrEmptyUrl(nextBuyUrl, '外部商城购买链接');

      const now = new Date().toISOString();
      const nextAllowedModelsJson =
        body.allowed_models !== undefined || body.allowedModels !== undefined
          ? JSON.stringify(body.allowed_models ?? body.allowedModels)
          : (existing.allowed_models_json ?? '["*"]');
      const nextQuotaBucket =
        body.quota_bucket ?? body.quotaBucket ?? existing.quota_bucket ?? 'balance_all';

      execute(
        db,
        `UPDATE store_products
         SET sku = ?, name = ?, subtitle = ?, product_type = ?, price_cents = ?, original_price_cents = ?,
             grant_balance_cents = ?, grant_image_units = ?, grant_video_seconds = ?,
             allowed_models_json = ?, quota_bucket = ?,
             badge = ?, features_json = ?, buy_url = ?, sort_order = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
        body.sku ?? existing.sku,
        body.name ?? existing.name,
        body.subtitle ?? existing.subtitle,
        body.product_type ?? existing.product_type,
        body.price_cents ?? existing.price_cents,
        body.original_price_cents ?? existing.original_price_cents,
        body.grant_balance_cents ?? existing.grant_balance_cents,
        body.grant_image_units ?? existing.grant_image_units,
        body.grant_video_seconds ?? existing.grant_video_seconds,
        nextAllowedModelsJson,
        nextQuotaBucket,
        body.badge ?? existing.badge,
        body.features !== undefined ? JSON.stringify(body.features) : existing.features_json,
        nextBuyUrl,
        body.sort_order ?? existing.sort_order,
        body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
        now,
        existing.id
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.product.updated',
        resourceType: 'store_product',
        resourceId: existing.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      const updated = queryOne<StoreProductRow>(db, 'SELECT * FROM store_products WHERE id = ?', existing.id)!;
      const redeemShop = getPublicRedeemShop(db);
      res.json({
        product: formatPublicProduct(updated, loadModelMetaMap(db), loadActiveModelMetaList(db), {
          fallbackBuyUrl: redeemShop.buyUrl,
          includeAdminCustomBuyUrl: true,
        }),
      });
    })
  );

  router.delete(
    '/store-products/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const productId = paramStr(req.params.id);
      const del = execute(db, 'DELETE FROM store_products WHERE id = ?', productId);
      if (del.changes !== 1) throw new AppError(404, 'PRODUCT_NOT_FOUND', '商城商品不存在');

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.product.deleted',
        resourceType: 'store_product',
        resourceId: productId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ ok: true, id: productId });
    })
  );

  // ======================== 外部发卡商城与收款配置 ========================
  router.get(
    '/payment-configs',
    asyncHandler((_req, res) => {
      const redeemOnly = isEffectiveRedeemOnly(db, config);
      const redeemShop = getPublicRedeemShop(db);
      res.json({
        configs: loadPaymentConfigs(db),
        redeemOnly,
        redeem_only: redeemOnly,
        redeemShop,
        redeem_shop: redeemShop,
      });
    })
  );

  router.put(
    '/payment-configs',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const body = putPaymentConfigsSchema.parse(req.body ?? {});
      const current = loadPaymentConfigs(db);
      const now = new Date().toISOString();
      const cardInput = body.card_redeem ?? body.cardRedeem;
      const incomingBuyUrl =
        cardInput?.buyUrl ?? cardInput?.buy_url ?? cardInput?.purchaseUrl ?? cardInput?.purchase_url;

      if (body.epay?.gatewayUrl) {
        const ssrf = transport?.validateUrl
          ? await transport.validateUrl(body.epay.gatewayUrl)
          : await validateOutboundUrl(body.epay.gatewayUrl, { requireDnsSuccess: false });
        if (!ssrf.allowed) {
          throw new AppError(400, 'SSRF_BLOCKED', ssrf.reason || '易支付网关地址未通过安全校验');
        }
      }
      assertSafeHttpOrEmptyUrl(body.epay?.notifyBaseUrl, '回调域名');
      assertSafeHttpOrEmptyUrl(body.qrcode?.alipayQrUrl, '支付宝收款码');
      assertSafeHttpOrEmptyUrl(body.qrcode?.wxpayQrUrl, '微信收款码');
      assertSafeHttpOrEmptyUrl(incomingBuyUrl, '外部发卡商城链接');

      runImmediateTransaction(db, () => {
        if (body.epay) {
          const nextCfg = {
            gatewayUrl: body.epay.gatewayUrl ?? current.epay.gatewayUrl,
            merchantId: body.epay.merchantId ?? current.epay.merchantId,
            enableAlipay: body.epay.enableAlipay ?? current.epay.enableAlipay,
            enableWxpay: body.epay.enableWxpay ?? current.epay.enableWxpay,
            notifyBaseUrl: body.epay.notifyBaseUrl ?? current.epay.notifyBaseUrl,
          };
          const enabled = body.epay.enabled !== undefined ? (body.epay.enabled ? 1 : 0) : current.epay.enabled ? 1 : 0;

          if (body.epay.merchantKey === null) {
            execute(
              db,
              `UPDATE payment_configs SET enabled = ?, config_json = ?, secret_encrypted = NULL, secret_last4 = '', updated_at = ? WHERE provider = 'epay'`,
              enabled,
              JSON.stringify(nextCfg),
              now
            );
          } else if (typeof body.epay.merchantKey === 'string' && body.epay.merchantKey.length > 0) {
            const enc = encryptSecret(body.epay.merchantKey, config.appMasterKey);
            const last4 = body.epay.merchantKey.slice(-4);
            execute(
              db,
              `UPDATE payment_configs SET enabled = ?, config_json = ?, secret_encrypted = ?, secret_last4 = ?, updated_at = ? WHERE provider = 'epay'`,
              enabled,
              JSON.stringify(nextCfg),
              enc,
              last4,
              now
            );
          } else {
            execute(
              db,
              `UPDATE payment_configs SET enabled = ?, config_json = ?, updated_at = ? WHERE provider = 'epay'`,
              enabled,
              JSON.stringify(nextCfg),
              now
            );
          }
        }

        if (body.qrcode) {
          const nextCfg = {
            alipayQrUrl: body.qrcode.alipayQrUrl ?? current.qrcode.alipayQrUrl,
            wxpayQrUrl: body.qrcode.wxpayQrUrl ?? current.qrcode.wxpayQrUrl,
            tip: body.qrcode.tip ?? current.qrcode.tip,
          };
          const enabled = body.qrcode.enabled !== undefined ? (body.qrcode.enabled ? 1 : 0) : current.qrcode.enabled ? 1 : 0;
          execute(
            db,
            `UPDATE payment_configs SET enabled = ?, config_json = ?, updated_at = ? WHERE provider = 'qrcode'`,
            enabled,
            JSON.stringify(nextCfg),
            now
          );
        }

        if (body.bank_transfer) {
          const nextCfg = {
            bankName: body.bank_transfer.bankName ?? current.bank_transfer.bankName,
            accountName: body.bank_transfer.accountName ?? current.bank_transfer.accountName,
            accountNumber: body.bank_transfer.accountNumber ?? current.bank_transfer.accountNumber,
            tip: body.bank_transfer.tip ?? current.bank_transfer.tip,
          };
          const enabled =
            body.bank_transfer.enabled !== undefined
              ? body.bank_transfer.enabled
                ? 1
                : 0
              : current.bank_transfer.enabled
                ? 1
                : 0;
          execute(
            db,
            `UPDATE payment_configs SET enabled = ?, config_json = ?, updated_at = ? WHERE provider = 'bank_transfer'`,
            enabled,
            JSON.stringify(nextCfg),
            now
          );
        }

        if (cardInput) {
          const nextShopName = (
            cardInput.shopName ??
            cardInput.shop_name ??
            current.card_redeem.shopName
          ).trim() || '官方激活码发卡商城';
          const nextBuyUrl =
            incomingBuyUrl !== undefined ? incomingBuyUrl.trim() : current.card_redeem.buyUrl;
          const nextTip =
            cardInput.tip !== undefined ? cardInput.tip.trim() : current.card_redeem.tip;
          const nextCfg = {
            shopName: nextShopName,
            buyUrl: nextBuyUrl,
            purchaseUrl: nextBuyUrl,
            tip: nextTip,
          };
          const enabled =
            config.redeemOnlyMode
              ? 1
              : cardInput.enabled !== undefined
                ? cardInput.enabled
                  ? 1
                  : 0
                : current.card_redeem.enabled
                  ? 1
                  : 0;
          execute(
            db,
            `UPDATE payment_configs SET enabled = ?, config_json = ?, updated_at = ? WHERE provider = 'card_redeem'`,
            enabled,
            JSON.stringify(nextCfg),
            now
          );
        }
      });

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.payment_configs.updated',
        resourceType: 'payment_config',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { providers: Object.keys(body) },
      });

      const redeemOnly = isEffectiveRedeemOnly(db, config);
      const redeemShop = getPublicRedeemShop(db);
      res.json({
        configs: loadPaymentConfigs(db),
        redeemOnly,
        redeem_only: redeemOnly,
        redeemShop,
        redeem_shop: redeemShop,
      });
    })
  );

  // ======================== 管理员开放 API 密钥（pf_admin_） ========================
  router.get(
    '/api-keys',
    asyncHandler((_req, res) => {
      const rows = queryAll<{
        id: string;
        name: string;
        key_prefix: string;
        scopes_json: string;
        rate_limit_rpm: number;
        status: string;
        last_used_at: string | null;
        created_at: string;
        revoked_at: string | null;
      }>(
        db,
        `SELECT id, name, key_prefix, scopes_json, rate_limit_rpm, status, last_used_at, created_at, revoked_at
         FROM admin_api_keys
         ORDER BY created_at DESC`
      );
      res.json({
        keys: rows.map((r) => ({
          id: r.id,
          name: r.name,
          key_prefix: r.key_prefix,
          scopes: JSON.parse(r.scopes_json) as string[],
          rate_limit_rpm: r.rate_limit_rpm,
          status: r.status,
          last_used_at: r.last_used_at,
          created_at: r.created_at,
          revoked_at: r.revoked_at,
        })),
      });
    })
  );

  router.post(
    '/api-keys',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = createAdminKeySchema.parse(req.body);
      const rawKey = `pf_admin_${generateRandomHex(16)}`;
      const keyPrefix = `${rawKey.slice(0, 15)}...${rawKey.slice(-4)}`;
      const keyHash = sha256Hex(rawKey);
      const id = generateId('adk');
      const now = new Date().toISOString();

      execute(
        db,
        `INSERT INTO admin_api_keys (id, name, key_prefix, key_hash, scopes_json, rate_limit_rpm, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        id,
        body.name,
        keyPrefix,
        keyHash,
        JSON.stringify(body.scopes),
        body.rate_limit_rpm,
        s.userId,
        now
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.api_key.created',
        resourceType: 'admin_api_key',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { name: body.name, scopes: body.scopes },
      });

      res.status(201).json({
        api_key: {
          id,
          name: body.name,
          key_prefix: keyPrefix,
          scopes: body.scopes,
          rate_limit_rpm: body.rate_limit_rpm,
          status: 'active',
          last_used_at: null,
          created_at: now,
          revoked_at: null,
        },
        plain_key: rawKey,
        plainKey: rawKey,
      });
    })
  );

  router.delete(
    '/api-keys/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const keyId = paramStr(req.params.id);
      const now = new Date().toISOString();
      const upd = execute(
        db,
        "UPDATE admin_api_keys SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'",
        now,
        keyId
      );
      if (upd.changes !== 1) {
        const exists = queryOne<{ id: string }>(db, 'SELECT id FROM admin_api_keys WHERE id = ?', keyId);
        if (!exists) throw new AppError(404, 'ADMIN_KEY_NOT_FOUND', '管理员 API Key 不存在');
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.api_key.revoked',
        resourceType: 'admin_api_key',
        resourceId: keyId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ ok: true, id: keyId, status: 'revoked' });
    })
  );

  // ======================== 机构客户管理 ========================
  router.get(
    '/orgs',
    asyncHandler((_req, res) => {
      const orgs = queryAll<{
        id: string;
        name: string;
        balance_cents: number;
        frozen_cents: number;
        image_quota_remaining: number;
        video_seconds_remaining: number;
        video_seconds_frozen: number;
        discount_bps: number;
        status: string;
        created_at: string;
        owner_email: string | null;
        owner_role: string | null;
        total_jobs: number;
      }>(
        db,
        `SELECT o.id, o.name, o.balance_cents, o.frozen_cents,
                o.image_quota_remaining, o.video_seconds_remaining, o.video_seconds_frozen,
                o.discount_bps, o.status, o.created_at,
                (SELECT u.email FROM users u WHERE u.org_id = o.id ORDER BY u.created_at ASC LIMIT 1) AS owner_email,
                (SELECT u.role FROM users u WHERE u.org_id = o.id ORDER BY u.created_at ASC LIMIT 1) AS owner_role,
                (SELECT COUNT(*) FROM jobs j WHERE j.org_id = o.id) AS total_jobs
         FROM organizations o
         ORDER BY o.created_at DESC`
      );
      res.json({
        organizations: orgs.map((o) => ({
          ...o,
          imageQuotaRemaining: o.image_quota_remaining,
          videoSecondsRemaining: o.video_seconds_remaining,
          videoSecondsFrozen: o.video_seconds_frozen,
        })),
      });
    })
  );

  router.patch(
    '/orgs/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = patchOrgSchema.parse(req.body);
      const existing = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', paramStr(req.params.id));
      if (!existing) throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');

      const nextStatus = body.status ?? existing.status;
      const nextDiscount = body.discount_bps ?? existing.discount_bps;
      const nextName = body.name ?? existing.name;
      const now = new Date().toISOString();

      execute(
        db,
        'UPDATE organizations SET name = ?, status = ?, discount_bps = ?, updated_at = ? WHERE id = ?',
        nextName,
        nextStatus,
        nextDiscount,
        now,
        existing.id
      );

      recordAuditLog(db, {
        orgId: existing.id,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.org.updated',
        resourceType: 'organization',
        resourceId: existing.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { status: nextStatus, discount_bps: nextDiscount },
      });

      const updated = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', existing.id)!;
      res.json({ organization: updated });
    })
  );

  router.post(
    '/orgs/:id/adjust-balance',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = adjustBalanceSchema.parse(req.body);
      const orgId = paramStr(req.params.id);

      const resTx = runImmediateTransaction(db, () => {
        const credited = creditOrgBalanceTx(db, {
          orgId,
          amountCents: body.amount_cents,
          type: 'admin_adjust',
          referenceType: 'admin_adjust',
          referenceId: s.userId,
          description: `平台财务调账：${body.reason}`,
        });
        const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', orgId)!;
        return { org, credited };
      });

      recordAuditLog(db, {
        orgId: resTx.org.id,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.org.balance_adjusted',
        resourceType: 'organization',
        resourceId: resTx.org.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          amount_cents: body.amount_cents,
          reason: body.reason,
          balance_after_cents: resTx.credited.balanceAfterCents,
        },
      });

      res.json({
        organization: resTx.org,
        ledger_id: resTx.credited.ledgerId,
      });
    })
  );

  // ======================== 模型与定价管理（支持绑定主/备上游渠道） ========================
  router.get(
    '/models',
    asyncHandler((_req, res) => {
      const rows = queryAll<ModelRow & { channel_name: string | null; channel_cost_per_unit_cents: number | null }>(
        db,
        `SELECT m.*, c.name AS channel_name, c.cost_per_unit_cents AS channel_cost_per_unit_cents
         FROM models m
         LEFT JOIN upstream_channels c ON c.id = m.channel_id
         ORDER BY m.sort_order ASC, m.unit_type ASC, m.price_per_unit_cents ASC`
      );
      const enabledChannelIds = loadEnabledChannelIdSet(db);
      res.json({ models: rows.map((r) => formatAdminModel(r, enabledChannelIds)) });
    })
  );

  router.post(
    '/models',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const body = createModelSchema.parse(req.body);

      let normalizedUpstreamUrl: string | null = null;
      if (body.upstream_url) {
        const ssrf = await validateOutboundUrl(body.upstream_url, { requireDnsSuccess: false });
        if (!ssrf.allowed || !ssrf.normalizedUrl) {
          throw new AppError(400, 'SSRF_BLOCKED', ssrf.reason || '上游地址未通过 SSRF 安全校验');
        }
        normalizedUpstreamUrl = ssrf.normalizedUrl;
      }

      let boundChannelProtocol: UpstreamChannelRow['protocol'] | null = null;
      if (body.channel_id) {
        const ch = queryOne<{ id: string; protocol: UpstreamChannelRow['protocol'] }>(
          db,
          'SELECT id, protocol FROM upstream_channels WHERE id = ?',
          body.channel_id
        );
        if (!ch) throw new AppError(404, 'CHANNEL_NOT_FOUND', '绑定的主上游渠道不存在');
        boundChannelProtocol = ch.protocol;
      }
      if (body.fallback_channel_id) {
        const ch = queryOne<{ id: string }>(db, 'SELECT id FROM upstream_channels WHERE id = ?', body.fallback_channel_id);
        if (!ch) throw new AppError(404, 'CHANNEL_NOT_FOUND', '绑定的备选上游渠道不存在');
      }

      const defaultResList =
        body.unit_type === 'image' ? ['1024x1024', '1536x1536', '2048x2048'] : ['720p', '1080p', '4K'];
      const resolutions = body.supported_resolutions ?? body.supportedResolutions ?? defaultResList;
      const rawDefaultRes = body.default_resolution ?? body.defaultResolution;
      const defaultRes =
        rawDefaultRes && resolutions.includes(rawDefaultRes)
          ? rawDefaultRes
          : body.unit_type === 'video' && resolutions.includes('720p')
            ? '720p'
            : resolutions[0];
      const effectiveProviderType: 'builtin' | 'openai_compatible' | 'custom_http' =
        body.channel_id && boundChannelProtocol && body.provider_type === 'builtin'
          ? boundChannelProtocol === 'openai_compatible'
            ? 'openai_compatible'
            : 'custom_http'
          : body.provider_type;
      const pricingMatrix = body.pricing_matrix ?? body.pricingMatrix ?? {};
      const supportsAudio = (body.supports_audio ?? body.supportsAudio ?? (body.unit_type === 'video')) ? 1 : 0;
      const quotaMultipliers = body.quota_multipliers ?? body.quotaMultipliers ?? {};
      const apiAliases = body.api_aliases ?? body.apiAliases ?? [];
      const rawBillingUnit = body.billing_unit ?? body.billingUnit;
      const billingUnit =
        body.unit_type === 'image'
          ? 'per_image'
          : rawBillingUnit === 'per_video'
            ? 'per_video'
            : 'per_second';
      const priceLocked = (body.price_locked ?? body.priceLocked ?? true) ? 1 : 0;
      const keyEnc = body.upstream_api_key ? encryptSecret(body.upstream_api_key, config.appMasterKey) : null;
      const now = new Date().toISOString();

      const exists = queryOne<{ id: string }>(db, 'SELECT id FROM models WHERE id = ?', body.id);
      if (exists) {
        throw new AppError(409, 'MODEL_EXISTS', `模型 ID ${body.id} 已存在`);
      }

      execute(
        db,
        `INSERT INTO models (
          id, name, unit_type, billing_unit, price_per_unit_cents, description, badge, avg_latency_sec,
          supported_resolutions_json, default_resolution, pricing_matrix_json, supports_audio,
          quota_multipliers_json, api_aliases_json, features_json, status,
          provider_type, upstream_url, upstream_model, upstream_api_key_enc,
          channel_id, upstream_model_id, fallback_channel_id, auto_synced, price_locked, sales_count, sort_order,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?)`,
        body.id,
        body.name,
        body.unit_type,
        billingUnit,
        body.price_per_unit_cents,
        body.description,
        body.badge,
        body.avg_latency_sec,
        JSON.stringify(resolutions),
        defaultRes,
        JSON.stringify(pricingMatrix),
        supportsAudio,
        JSON.stringify(quotaMultipliers),
        JSON.stringify(apiAliases),
        JSON.stringify(body.features),
        body.status,
        effectiveProviderType,
        normalizedUpstreamUrl,
        body.upstream_model ?? null,
        keyEnc,
        body.channel_id ?? null,
        body.upstream_model_id ?? null,
        body.fallback_channel_id ?? null,
        priceLocked,
        body.sort_order,
        now,
        now
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.model.created',
        resourceType: 'model',
        resourceId: body.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          price_per_unit_cents: body.price_per_unit_cents,
          billing_unit: billingUnit,
          default_resolution: defaultRes,
          price_locked: priceLocked === 1,
          provider_type: effectiveProviderType,
          channel_id: body.channel_id ?? null,
        },
      });

      const created = queryOne<ModelRow & { channel_name: string | null; channel_cost_per_unit_cents: number | null }>(
        db,
        `SELECT m.*, c.name AS channel_name, c.cost_per_unit_cents AS channel_cost_per_unit_cents
         FROM models m LEFT JOIN upstream_channels c ON c.id = m.channel_id WHERE m.id = ?`,
        body.id
      )!;
      res.status(201).json({ model: formatAdminModel(created, loadEnabledChannelIdSet(db)) });
    })
  );

  router.patch(
    '/models/:id',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const body = patchModelSchema.parse(req.body);
      const existing = resolveModelByIdOrAlias(db, paramStr(req.params.id), { activeOnly: false });
      if (!existing) throw new AppError(404, 'MODEL_NOT_FOUND', '模型不存在');

      let nextUpstreamUrl = existing.upstream_url;
      if (body.upstream_url !== undefined) {
        if (body.upstream_url === null || body.upstream_url === '') {
          nextUpstreamUrl = null;
        } else {
          const ssrf = await validateOutboundUrl(body.upstream_url, { requireDnsSuccess: false });
          if (!ssrf.allowed || !ssrf.normalizedUrl) {
            throw new AppError(400, 'SSRF_BLOCKED', ssrf.reason || '上游地址未通过 SSRF 安全校验');
          }
          nextUpstreamUrl = ssrf.normalizedUrl;
        }
      }

      const nextChannelId = body.channel_id !== undefined ? (body.channel_id || null) : existing.channel_id;
      const nextFallbackId =
        body.fallback_channel_id !== undefined ? (body.fallback_channel_id || null) : existing.fallback_channel_id;

      let nextChannelProtocol: UpstreamChannelRow['protocol'] | null = null;
      if (nextChannelId) {
        const ch = queryOne<{ id: string; protocol: UpstreamChannelRow['protocol'] }>(
          db,
          'SELECT id, protocol FROM upstream_channels WHERE id = ?',
          nextChannelId
        );
        if (!ch) throw new AppError(404, 'CHANNEL_NOT_FOUND', '绑定的主上游渠道不存在');
        nextChannelProtocol = ch.protocol;
      }
      if (nextFallbackId) {
        const ch = queryOne<{ id: string }>(db, 'SELECT id FROM upstream_channels WHERE id = ?', nextFallbackId);
        if (!ch) throw new AppError(404, 'CHANNEL_NOT_FOUND', '绑定的备选上游渠道不存在');
      }

      const rawNextProviderType = body.provider_type ?? existing.provider_type;
      const nextProviderType: 'builtin' | 'openai_compatible' | 'custom_http' =
        nextChannelId && nextChannelProtocol && rawNextProviderType === 'builtin'
          ? nextChannelProtocol === 'openai_compatible'
            ? 'openai_compatible'
            : 'custom_http'
          : body.channel_id !== undefined && !nextChannelId && !nextUpstreamUrl && body.provider_type === undefined
            ? 'builtin'
            : rawNextProviderType;

      let nextKeyEnc = existing.upstream_api_key_enc;
      if (body.upstream_api_key !== undefined) {
        nextKeyEnc =
          body.upstream_api_key && body.upstream_api_key.length > 0
            ? encryptSecret(body.upstream_api_key, config.appMasterKey)
            : null;
      }

      let existingResolutions: string[] = [];
      try {
        const parsed = JSON.parse(existing.supported_resolutions_json) as unknown;
        if (Array.isArray(parsed)) {
          existingResolutions = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
        }
      } catch {
        existingResolutions = [];
      }
      const resolvedResolutions: string[] =
        body.supported_resolutions ?? body.supportedResolutions ?? existingResolutions;
      const nextResolutionsJson =
        body.supported_resolutions !== undefined || body.supportedResolutions !== undefined
          ? JSON.stringify(resolvedResolutions)
          : existing.supported_resolutions_json;
      const candidateDefault = body.default_resolution ?? body.defaultResolution ?? existing.default_resolution;
      const nextDefaultRes =
        resolvedResolutions.length > 0 && !resolvedResolutions.includes(candidateDefault)
          ? existing.unit_type === 'video' && resolvedResolutions.includes('720p')
            ? '720p'
            : resolvedResolutions[0]
          : candidateDefault;
      const nextPricingMatrixJson =
        body.pricing_matrix !== undefined || body.pricingMatrix !== undefined
          ? JSON.stringify(body.pricing_matrix ?? body.pricingMatrix)
          : (existing.pricing_matrix_json ?? '{}');
      const nextSupportsAudio =
        body.supports_audio !== undefined || body.supportsAudio !== undefined
          ? (body.supports_audio ?? body.supportsAudio)
            ? 1
            : 0
          : (existing.supports_audio ?? 0);
      const nextQuotaMultipliersJson =
        body.quota_multipliers !== undefined || body.quotaMultipliers !== undefined
          ? JSON.stringify(body.quota_multipliers ?? body.quotaMultipliers)
          : (existing.quota_multipliers_json ?? '{}');
      const nextApiAliasesJson =
        body.api_aliases !== undefined || body.apiAliases !== undefined
          ? JSON.stringify(body.api_aliases ?? body.apiAliases)
          : (existing.api_aliases_json ?? '[]');
      const nextFeaturesJson =
        body.features !== undefined ? JSON.stringify(body.features) : existing.features_json;
      const rawBillingUnit = body.billing_unit ?? body.billingUnit;
      const nextBillingUnit =
        rawBillingUnit !== undefined
          ? existing.unit_type === 'image'
            ? 'per_image'
            : rawBillingUnit === 'per_video'
              ? 'per_video'
              : rawBillingUnit === 'per_second'
                ? 'per_second'
                : ''
          : (existing.billing_unit ?? '');
      const pricingEdited =
        body.price_per_unit_cents !== undefined ||
        body.billing_unit !== undefined ||
        body.billingUnit !== undefined ||
        body.pricing_matrix !== undefined ||
        body.pricingMatrix !== undefined ||
        body.quota_multipliers !== undefined ||
        body.quotaMultipliers !== undefined ||
        body.supported_resolutions !== undefined ||
        body.supportedResolutions !== undefined ||
        body.supports_audio !== undefined ||
        body.supportsAudio !== undefined;
      const explicitPriceLock = body.price_locked ?? body.priceLocked;
      const nextPriceLocked =
        explicitPriceLock !== undefined
          ? explicitPriceLock
            ? 1
            : 0
          : pricingEdited
            ? 1
            : (existing.price_locked ?? 0);

      const now = new Date().toISOString();
      execute(
        db,
        `UPDATE models
         SET name = ?, billing_unit = ?, price_per_unit_cents = ?, description = ?, badge = ?,
             avg_latency_sec = ?, supported_resolutions_json = ?, default_resolution = ?,
             pricing_matrix_json = ?, supports_audio = ?, quota_multipliers_json = ?,
             api_aliases_json = ?, features_json = ?, status = ?, provider_type = ?,
             upstream_url = ?, upstream_model = ?, upstream_api_key_enc = ?,
             channel_id = ?, upstream_model_id = ?, fallback_channel_id = ?,
             price_locked = ?, sort_order = ?, updated_at = ?
         WHERE id = ?`,
        body.name ?? existing.name,
        nextBillingUnit,
        body.price_per_unit_cents ?? existing.price_per_unit_cents,
        body.description ?? existing.description,
        body.badge ?? existing.badge,
        body.avg_latency_sec ?? existing.avg_latency_sec,
        nextResolutionsJson,
        nextDefaultRes,
        nextPricingMatrixJson,
        nextSupportsAudio,
        nextQuotaMultipliersJson,
        nextApiAliasesJson,
        nextFeaturesJson,
        body.status ?? existing.status,
        nextProviderType,
        nextUpstreamUrl,
        body.upstream_model !== undefined ? body.upstream_model : existing.upstream_model,
        nextKeyEnc,
        nextChannelId,
        body.upstream_model_id !== undefined ? (body.upstream_model_id || null) : existing.upstream_model_id,
        nextFallbackId,
        nextPriceLocked,
        body.sort_order ?? existing.sort_order,
        now,
        existing.id
      );

      const resolvedAuditBillingUnit = resolveModelBillingUnit({
        unit_type: existing.unit_type,
        billing_unit: nextBillingUnit,
      });
      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.model.updated',
        resourceType: 'model',
        resourceId: existing.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          price_per_unit_cents: body.price_per_unit_cents ?? existing.price_per_unit_cents,
          billing_unit: resolvedAuditBillingUnit,
          default_resolution: nextDefaultRes,
          price_locked: nextPriceLocked === 1,
          provider_type: nextProviderType,
          status: body.status ?? existing.status,
          channel_id: nextChannelId,
        },
      });

      const updated = queryOne<ModelRow & { channel_name: string | null; channel_cost_per_unit_cents: number | null }>(
        db,
        `SELECT m.*, c.name AS channel_name, c.cost_per_unit_cents AS channel_cost_per_unit_cents
         FROM models m LEFT JOIN upstream_channels c ON c.id = m.channel_id WHERE m.id = ?`,
        existing.id
      )!;
      res.json({ model: formatAdminModel(updated, loadEnabledChannelIdSet(db)) });
    })
  );

  // ======================== 激活码发卡中心（支持绑定套餐/自定义余额/筛选/作废/TXT与CSV导出） ========================
  function queryFilteredRedemptionCodes(
    query: Record<string, unknown>,
    maxLimit: number
  ): Array<RedemptionCodeRow & { redeemed_org_name?: string | null; redeemed_user_email?: string | null }> {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    const rawStatus = typeof query.status === 'string' ? query.status.trim().toLowerCase() : '';
    const nowIso = new Date().toISOString();
    if (rawStatus === 'unused' || rawStatus === 'active') {
      conditions.push("rc.status IN ('unused', 'active') AND (rc.expires_at IS NULL OR rc.expires_at > ?)");
      args.push(nowIso);
    } else if (rawStatus === 'redeemed') {
      conditions.push("rc.status = 'redeemed'");
    } else if (rawStatus === 'revoked' || rawStatus === 'disabled') {
      conditions.push("rc.status IN ('revoked', 'disabled')");
    } else if (rawStatus === 'expired') {
      conditions.push("(rc.status = 'expired' OR (rc.status IN ('unused', 'active') AND rc.expires_at IS NOT NULL AND rc.expires_at <= ?))");
      args.push(nowIso);
    }

    const rawProductId =
      typeof query.productId === 'string'
        ? query.productId.trim()
        : typeof query.product_id === 'string'
          ? query.product_id.trim()
          : '';
    if (rawProductId) {
      conditions.push('rc.product_id = ?');
      args.push(rawProductId);
    }

    const rawBatchTag =
      typeof query.batchTag === 'string'
        ? query.batchTag.trim()
        : typeof query.batch_tag === 'string'
          ? query.batch_tag.trim()
          : '';
    if (rawBatchTag) {
      conditions.push('rc.batch_tag = ?');
      args.push(rawBatchTag);
    }

    const rawSearch = typeof query.q === 'string' ? query.q.trim() : '';
    if (rawSearch) {
      const like = `%${rawSearch}%`;
      conditions.push('(rc.code LIKE ? OR rc.product_name LIKE ? OR rc.note LIKE ? OR rc.batch_tag LIKE ? OR u.email LIKE ?)');
      args.push(like, like, like, like, like);
    }

    const parsedLimit = Number(query.limit ?? 200);
    const limit = Number.isFinite(parsedLimit) ? Math.min(maxLimit, Math.max(1, Math.trunc(parsedLimit))) : Math.min(200, maxLimit);
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    return queryAll<RedemptionCodeRow & { redeemed_org_name?: string | null; redeemed_user_email?: string | null }>(
      db,
      `SELECT rc.*, o.name AS redeemed_org_name, u.email AS redeemed_user_email
       FROM redeem_codes rc
       LEFT JOIN organizations o ON o.id = rc.redeemed_by_org_id
       LEFT JOIN users u ON u.id = rc.redeemed_by_user_id
       ${whereSql}
       ORDER BY rc.created_at DESC, rc.id DESC
       LIMIT ?`,
      ...args,
      limit
    );
  }

  router.get(
    '/codes',
    asyncHandler((req, res) => {
      const rows = queryFilteredRedemptionCodes(req.query as Record<string, unknown>, 500);
      const serialized = serializeRedemptionCodes(db, rows);
      const codes = serialized.map((item, idx) => ({
        ...item,
        redeemedOrgName: rows[idx].redeemed_org_name ?? null,
        redeemed_org_name: rows[idx].redeemed_org_name ?? null,
        redeemedUserEmail: rows[idx].redeemed_user_email ?? null,
        redeemed_user_email: rows[idx].redeemed_user_email ?? null,
      }));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ codes });
    })
  );

  // 导出纯卡密 TXT（每行一条直接导入发卡商城）或带 UTF-8 BOM 防公式注入 CSV 台账（严格挂载在 /:id 之前）
  router.get(
    '/codes/export',
    asyncHandler((req, res) => {
      const rawFmt = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'txt';
      const format: 'txt' | 'csv' = rawFmt === 'csv' ? 'csv' : 'txt';
      const rows = queryFilteredRedemptionCodes(req.query as Record<string, unknown>, 5000);
      const exported = exportRedemptionCodes(rows, format);

      res.setHeader('Content-Type', exported.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
      res.setHeader('Content-Length', String(exported.content.length));
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(exported.content);
    })
  );

  router.post(
    '/codes/batch',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = batchCodesSchema.parse(req.body ?? {});
      const productId = body.productId ?? body.product_id;
      const amountCents =
        body.amountCents ?? body.amount_cents ?? body.value_cents ?? body.valueCents;

      if (!productId && amountCents === undefined) {
        throw new AppError(400, 'VALIDATION_ERROR', '请选择绑定的商城套餐（productId）或填写自定义余额面值（amountCents >= 100）');
      }

      const rawExp = body.expiresAt !== undefined ? body.expiresAt : body.expires_at;
      let normalizedExpiresAt: string | null = null;
      if (typeof rawExp === 'string' && rawExp.trim().length > 0) {
        const trimmedExp = rawExp.trim();
        const candidate = /^\d{4}-\d{2}-\d{2}$/.test(trimmedExp)
          ? `${trimmedExp}T23:59:59.999Z`
          : trimmedExp;
        const parsedDate = new Date(candidate);
        if (Number.isNaN(parsedDate.getTime())) {
          throw new AppError(400, 'VALIDATION_ERROR', '过期时间格式无效，请传入 ISO 时间或 YYYY-MM-DD');
        }
        normalizedExpiresAt = parsedDate.toISOString();
      }

      const created = createRedemptionCodeBatch(db, {
        count: body.count,
        productId,
        amountCents,
        prefix: body.prefix,
        expiresAt: normalizedExpiresAt,
        note: body.note,
        createdBy: s.userId,
      });

      const serialized = serializeRedemptionCodes(db, created.codes);
      res.status(201).json({
        batchTag: created.batchTag,
        batch_tag: created.batchTag,
        codes: serialized,
      });
    })
  );

  router.post(
    '/codes/:id/revoke',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const codeId = paramStr(req.params.id);
      const revoked = revokeRedemptionCode(db, codeId, s.userId);
      res.json({
        ok: true,
        code: serializeRedemptionCode(db, revoked),
      });
    })
  );

  // ======================== 商城订单管理与一键确认收款自动发货 ========================
  router.get(
    '/orders',
    asyncHandler((req, res) => {
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const where = status && ['pending', 'paid', 'rejected', 'cancelled'].includes(status)
        ? 'WHERE ord.status = ?'
        : '';
      const params = where ? [status!] : [];

      const orders = queryAll(
        db,
        `SELECT ord.*, o.name AS org_name
         FROM orders ord
         JOIN organizations o ON o.id = ord.org_id
         ${where}
         ORDER BY ord.created_at DESC
         LIMIT 200`,
        ...params
      );
      res.json({ orders });
    })
  );

  router.post(
    '/orders/:id/approve',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = reviewOrderSchema.parse(req.body ?? {});
      const orderId = paramStr(req.params.id);

      const approved = runImmediateTransaction(db, () => {
        const order = queryOne<OrderRow>(db, 'SELECT * FROM orders WHERE id = ?', orderId);
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', '订单不存在');
        if (order.status !== 'pending') {
          throw new AppError(409, 'ORDER_ALREADY_PROCESSED', `订单当前状态为 ${order.status}，无法重复审批`);
        }

        const ledgerType =
          order.payment_channel === 'qrcode_alipay' || order.payment_channel === 'qrcode_wxpay'
            ? 'topup_qrcode'
            : order.payment_channel === 'epay_alipay' || order.payment_channel === 'epay_wxpay'
              ? 'topup_epay'
              : 'topup_bank';

        const fulfilled = fulfillOrderTx(db, {
          order,
          ledgerTopupType: ledgerType,
          reviewedBy: s.userId,
          reviewNote: body.review_note || '财务核验通过并自动发货',
        });
        if (fulfilled.alreadyPaid) {
          throw new AppError(409, 'ORDER_ALREADY_PROCESSED', '订单已被并发处理');
        }
        return fulfilled;
      });

      recordAuditLog(db, {
        orgId: approved.order.org_id,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.order.approved',
        resourceType: 'order',
        resourceId: orderId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          credit_cents: approved.order.credit_cents,
          grant_image_units: approved.order.grant_image_units,
          grant_video_seconds: approved.order.grant_video_seconds,
          review_note: body.review_note,
        },
      });

      dispatchOrgWebhooksAsync(db, config, approved.order.org_id, 'order.paid', {
        order_id: orderId,
        credit_cents: approved.order.credit_cents,
        grant_image_units: approved.order.grant_image_units,
        grant_video_seconds: approved.order.grant_video_seconds,
        balance_cents: approved.org.balance_cents,
        image_quota_remaining: approved.org.image_quota_remaining,
        video_seconds_remaining: approved.org.video_seconds_remaining,
      });

      const quotaBuckets = listOrgQuotaBuckets(db, approved.order.org_id);
      res.json({
        order: approved.order,
        balance_after_cents: approved.org.balance_cents,
        image_quota_remaining: approved.org.image_quota_remaining,
        video_seconds_remaining: approved.org.video_seconds_remaining,
        quotaBuckets,
        quota_buckets: quotaBuckets,
      });
    })
  );

  router.post(
    '/orders/:id/reject',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = reviewOrderSchema.parse(req.body ?? {});
      const now = new Date().toISOString();
      const orderId = paramStr(req.params.id);

      const rejected = runImmediateTransaction(db, () => {
        const order = queryOne<{ id: string; org_id: string; status: string }>(
          db,
          'SELECT id, org_id, status FROM orders WHERE id = ?',
          orderId
        );
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', '订单不存在');
        if (order.status !== 'pending') {
          throw new AppError(409, 'ORDER_ALREADY_PROCESSED', '仅待审批订单可驳回');
        }

        execute(
          db,
          `UPDATE orders SET status = 'rejected', reviewed_by = ?, review_note = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
          s.userId,
          body.review_note || '未查询到对应来款记录',
          now,
          order.id
        );
        return {
          order: queryOne(db, 'SELECT * FROM orders WHERE id = ?', order.id),
          orgId: order.org_id,
        };
      });

      recordAuditLog(db, {
        orgId: rejected.orgId,
        userId: s.userId,
        actorEmail: s.email,
        actorType: req.authAdminKey ? 'api_key' : 'user',
        action: 'admin.order.rejected',
        resourceType: 'order',
        resourceId: orderId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { review_note: body.review_note },
      });

      res.json({ order: rejected.order });
    })
  );

  // ======================== 全站安全审计日志 ========================
  router.get(
    '/audit-logs',
    asyncHandler((req, res) => {
      const action = typeof req.query.action === 'string' && req.query.action.trim() ? req.query.action.trim() : undefined;
      const orgId = typeof req.query.org_id === 'string' && req.query.org_id.trim() ? req.query.org_id.trim() : undefined;
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 80) || 80));

      const conditions: string[] = [];
      const args: Array<string | number> = [];
      if (action) {
        conditions.push('a.action LIKE ?');
        args.push(`%${action}%`);
      }
      if (orgId) {
        conditions.push('a.org_id = ?');
        args.push(orgId);
      }

      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = queryAll<{
        id: string;
        org_id: string | null;
        org_name: string | null;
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
        `SELECT a.id, a.org_id, o.name AS org_name, a.actor_email, a.actor_type, a.action,
                a.resource_type, a.resource_id, a.ip_address, a.status, a.metadata_json, a.created_at
         FROM audit_logs a
         LEFT JOIN organizations o ON o.id = a.org_id
         ${whereSql}
         ORDER BY a.created_at DESC
         LIMIT ?`,
        ...args,
        limit
      );

      res.json({
        logs: rows.map((r) => ({
          id: r.id,
          org_id: r.org_id,
          org_name: r.org_name,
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
