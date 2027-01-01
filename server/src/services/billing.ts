import type { DatabaseSync } from 'node:sqlite';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { AppError } from '../middleware/errorHandler.js';
import { generateId, sha256Hex } from '../security/crypto.js';
import { imageTier } from './imageSizes.js';

export const IMAGE_RESOLUTION_BPS: Record<string, number> = {
  '1024x1024': 10000,
  '1536x1536': 15000,
  '2048x2048': 20000,
};

export const VIDEO_RESOLUTION_BPS: Record<string, number> = {
  '360p': 3334,
  '720p': 10000,
  '1080p': 15000,
  '4K': 25000,
};

export const BUCKET_LABELS: Record<string, string> = {
  image_lite: 'GPT Image 2 入门生图额度',
  image_pro: 'GPT Image 2.5 商业生图额度',
  image_all: 'GPT Image 2.6 全系旗舰生图额度',
  video_lite: 'Veo 3.1 Lite 视频额度',
  video_fast: 'Veo 3.1 Fast 商业视频额度',
  video_all: 'Veo 3.1 Quality 旗舰视频额度',
  balance_all: '全站通用算力余额',
};

export interface ModelMetaItem {
  id: string;
  name: string;
  unitType: 'image' | 'video';
  unit_type: 'image' | 'video';
}

export interface VideoResolutionPriceEntry {
  audio: number;
  silent: number;
}

export type PricingMatrix = Record<string, number | VideoResolutionPriceEntry>;

export interface ModelRow {
  id: string;
  name: string;
  unit_type: 'image' | 'video';
  billing_unit?: string;
  price_per_unit_cents: number;
  description: string;
  badge: string;
  avg_latency_sec: number;
  supported_resolutions_json: string;
  default_resolution: string;
  pricing_matrix_json?: string;
  supports_audio?: number;
  quota_multipliers_json?: string;
  api_aliases_json?: string;
  features_json: string;
  status: 'active' | 'inactive';
  provider_type: 'builtin' | 'openai_compatible' | 'custom_http';
  upstream_url: string | null;
  upstream_model: string | null;
  upstream_api_key_enc: string | null;
  channel_id: string | null;
  upstream_model_id: string | null;
  fallback_channel_id: string | null;
  auto_synced?: number;
  price_locked?: number;
  sales_count: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface OrgRow {
  id: string;
  name: string;
  balance_cents: number;
  frozen_cents: number;
  image_quota_remaining: number;
  video_seconds_remaining: number;
  video_seconds_frozen: number;
  discount_bps: number;
  status: 'active' | 'suspended';
  created_at: string;
  updated_at: string;
}

export interface OrgQuotaBucketRow {
  id: string;
  org_id: string;
  bucket_key: string;
  unit_type: 'image' | 'video';
  allowed_models_json: string;
  remaining: number;
  frozen: number;
  total_granted: number;
  updated_at: string;
}

export interface OrgQuotaBucketView {
  id: string;
  bucketKey: string;
  bucket_key: string;
  bucketLabel: string;
  bucket_label: string;
  unitType: 'image' | 'video';
  unit_type: 'image' | 'video';
  allowedModels: string[];
  allowed_models: string[];
  allowedModelNames: string[];
  allowed_model_names: string[];
  allowedModelItems: ModelMetaItem[];
  allowed_model_items: ModelMetaItem[];
  remaining: number;
  frozen: number;
  totalGranted: number;
  total_granted: number;
  updatedAt: string;
  updated_at: string;
}

export interface StoreProductRow {
  id: string;
  sku: string;
  name: string;
  subtitle: string;
  product_type: 'image_pack' | 'video_pack' | 'balance_pack';
  price_cents: number;
  original_price_cents: number;
  grant_balance_cents: number;
  grant_image_units: number;
  grant_video_seconds: number;
  allowed_models_json?: string;
  quota_bucket?: string;
  badge: string;
  features_json: string;
  buy_url?: string;
  sales_count: number;
  sort_order: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface OrderRow {
  id: string;
  org_id: string;
  user_id: string | null;
  package_id: string | null;
  package_name: string;
  product_id: string | null;
  product_name: string;
  product_type: 'image_pack' | 'video_pack' | 'balance_pack';
  payment_method: 'sandbox' | 'bank_transfer' | 'epay_alipay' | 'epay_wxpay' | 'qrcode_alipay' | 'qrcode_wxpay';
  payment_channel: 'sandbox' | 'bank_transfer' | 'epay_alipay' | 'epay_wxpay' | 'qrcode_alipay' | 'qrcode_wxpay';
  amount_cents: number;
  bonus_cents: number;
  credit_cents: number;
  grant_image_units: number;
  grant_video_seconds: number;
  allowed_models_json?: string;
  quota_bucket?: string;
  status: 'pending' | 'paid' | 'rejected' | 'cancelled';
  bank_reference: string | null;
  external_trade_no: string | null;
  payer_note: string;
  pay_url: string | null;
  note: string;
  reviewed_by: string | null;
  review_note: string | null;
  created_at: string;
  paid_at: string | null;
  updated_at: string;
}

export type ModelBillingUnit = 'per_image' | 'per_second' | 'per_video';

export interface PriceQuote {
  modelId: string;
  modelName: string;
  unitType: 'image' | 'video';
  billingUnit: ModelBillingUnit;
  resolution: string;
  withAudio: boolean;
  resolutionBps: number;
  resolutionMultiplier: number;
  baseUnitCents: number;
  unitAdjustedCents: number;
  quantity: number;
  requiredQuotaUnits: number;
  subtotalCents: number;
  discountBps: number;
  totalCents: number;
}

export function resolveModelBillingUnit(
  model: Pick<ModelRow, 'unit_type' | 'billing_unit'>
): ModelBillingUnit {
  if (model.unit_type === 'image') return 'per_image';
  if (model.billing_unit === 'per_video') return 'per_video';
  return 'per_second';
}

export function getBucketLabel(bucketKey: string): string {
  return BUCKET_LABELS[bucketKey] || bucketKey;
}

export function parseAllowedModels(raw?: string | null): string[] {
  if (!raw) return ['*'];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const cleaned = parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      return cleaned.length > 0 ? cleaned : ['*'];
    }
  } catch {
    // ignore
  }
  return ['*'];
}

export function isModelAllowedByScope(allowedModels: string[], modelId: string): boolean {
  return allowedModels.includes('*') || allowedModels.includes(modelId);
}

export function parseApiAliases(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return Array.from(
        new Set(parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))
      );
    }
  } catch {
    // ignore
  }
  return [];
}

/**
 * 统一模型解析助手：先精确匹配 models.id，未命中再不区分大小写匹配 id、api_aliases_json 与 upstream_model_id
 */
export function resolveModelByIdOrAlias(
  db: DatabaseSync,
  modelKey: string,
  options: { activeOnly?: boolean } = {}
): ModelRow | undefined {
  const trimmed = (modelKey || '').trim();
  if (!trimmed) return undefined;
  const activeOnly = options.activeOnly !== false;

  const exact = activeOnly
    ? queryOne<ModelRow>(db, "SELECT * FROM models WHERE id = ? AND status = 'active'", trimmed)
    : queryOne<ModelRow>(db, 'SELECT * FROM models WHERE id = ?', trimmed);
  if (exact) return exact;

  const lower = trimmed.toLowerCase();
  const candidates = activeOnly
    ? queryAll<ModelRow>(db, "SELECT * FROM models WHERE status = 'active' ORDER BY sort_order ASC")
    : queryAll<ModelRow>(db, 'SELECT * FROM models ORDER BY sort_order ASC');

  for (const m of candidates) {
    if (m.id.toLowerCase() === lower) return m;
    if (m.upstream_model_id && m.upstream_model_id.trim().toLowerCase() === lower) return m;
    const aliases = parseApiAliases(m.api_aliases_json);
    if (aliases.some((a) => a.toLowerCase() === lower)) return m;
  }
  return undefined;
}

export function loadModelNameMap(db: DatabaseSync): Map<string, string> {
  const rows = queryAll<{ id: string; name: string }>(db, 'SELECT id, name FROM models');
  return new Map(rows.map((r) => [r.id, r.name]));
}

export function loadModelMetaMap(db: DatabaseSync): Map<string, ModelMetaItem> {
  const rows = queryAll<{ id: string; name: string; unit_type: 'image' | 'video' }>(
    db,
    'SELECT id, name, unit_type FROM models ORDER BY sort_order ASC, unit_type ASC, price_per_unit_cents ASC'
  );
  return new Map(
    rows.map((r) => [
      r.id,
      { id: r.id, name: r.name, unitType: r.unit_type, unit_type: r.unit_type },
    ])
  );
}

export function loadActiveModelMetaList(db: DatabaseSync): ModelMetaItem[] {
  const rows = queryAll<{ id: string; name: string; unit_type: 'image' | 'video' }>(
    db,
    "SELECT id, name, unit_type FROM models WHERE status = 'active' ORDER BY sort_order ASC, unit_type ASC, price_per_unit_cents ASC"
  );
  return rows.map((r) => ({ id: r.id, name: r.name, unitType: r.unit_type, unit_type: r.unit_type }));
}

export function loadActiveModelMetaMap(db: DatabaseSync): Map<string, ModelMetaItem> {
  return new Map(loadActiveModelMetaList(db).map((item) => [item.id, item]));
}

export function getCatalogVersionInfo(db: DatabaseSync): {
  catalogVersion: string;
  lastSyncedAt: string | null;
} {
  const activeModels = queryAll<{
    id: string;
    name: string;
    price_per_unit_cents: number;
    billing_unit?: string;
    pricing_matrix_json: string;
    supported_resolutions_json: string;
    updated_at: string;
  }>(
    db,
    "SELECT id, name, price_per_unit_cents, billing_unit, pricing_matrix_json, supported_resolutions_json, updated_at FROM models WHERE status = 'active' ORDER BY sort_order ASC, id ASC"
  );
  const sigInput = activeModels
    .map(
      (m) =>
        `${m.id}|${m.name}|${m.price_per_unit_cents}|${m.billing_unit ?? ''}|${m.pricing_matrix_json}|${m.supported_resolutions_json}|${m.updated_at}`
    )
    .join('\n');
  const catalogVersion = sha256Hex(sigInput || 'empty').slice(0, 16);
  const syncRow = queryOne<{ last_sync: string | null }>(
    db,
    'SELECT MAX(last_sync_at) AS last_sync FROM upstream_channels WHERE enabled = 1'
  );
  return {
    catalogVersion,
    lastSyncedAt: syncRow?.last_sync ?? null,
  };
}

export function loadEnabledChannelIdSet(db: DatabaseSync): Set<string> {
  const rows = queryAll<{ id: string }>(db, 'SELECT id FROM upstream_channels WHERE enabled = 1');
  return new Set(rows.map((r) => r.id));
}

export function isModelChannelReady(m: ModelRow, enabledChannelIds?: Set<string>): boolean {
  if (m.channel_id) {
    if (enabledChannelIds) {
      if (enabledChannelIds.has(m.channel_id)) return true;
      if (m.fallback_channel_id && enabledChannelIds.has(m.fallback_channel_id)) return true;
      return false;
    }
    return true;
  }
  if (m.provider_type === 'builtin') return true;
  return Boolean(m.upstream_url && m.upstream_url.trim().length > 0);
}

export function resolveAllowedModelNames(
  allowedModels: string[],
  modelNameMap: Map<string, string>
): string[] {
  if (allowedModels.includes('*')) {
    return ['全站全部模型通用'];
  }
  return allowedModels.map((id) => modelNameMap.get(id) || id);
}

export function resolveAllowedModelItems(
  allowedModels: string[],
  modelMetaMap: Map<string, ModelMetaItem>,
  activeModelList?: ModelMetaItem[],
  options: { activeOnly?: boolean } = {}
): ModelMetaItem[] {
  if (allowedModels.includes('*')) {
    return activeModelList ?? Array.from(modelMetaMap.values());
  }
  const activeSet = activeModelList ? new Set(activeModelList.map((m) => m.id)) : null;
  const items: ModelMetaItem[] = [];
  for (const id of allowedModels) {
    if (options.activeOnly && activeSet && !activeSet.has(id)) {
      continue;
    }
    const meta = modelMetaMap.get(id);
    if (meta) {
      items.push(meta);
    } else if (!options.activeOnly) {
      items.push({ id, name: id, unitType: 'image', unit_type: 'image' });
    }
  }
  return items;
}

export function parsePricingMatrix(raw?: string | null): PricingMatrix {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PricingMatrix;
    }
  } catch {
    // ignore
  }
  return {};
}

export function parseQuotaMultipliers(
  raw: string | null | undefined,
  unitType: 'image' | 'video',
  supportedResolutions?: string[]
): Record<string, number> {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            result[k] = v;
          }
        }
        if (Object.keys(result).length > 0) {
          return result;
        }
      }
    } catch {
      // ignore
    }
  }
  const fallback = getResolutionMultipliers(unitType);
  if (supportedResolutions && supportedResolutions.length > 0) {
    const filtered: Record<string, number> = {};
    for (const r of supportedResolutions) {
      if (fallback[r] !== undefined) filtered[r] = fallback[r];
    }
    if (Object.keys(filtered).length > 0) return filtered;
  }
  return fallback;
}

export function getModelQuotaMultiplierBps(model: ModelRow, resolution: string): number {
  const pricingResolution = model.unit_type === 'image' ? imageTier(resolution) : resolution;
  const custom = parseQuotaMultipliers(model.quota_multipliers_json, model.unit_type);
  const mult = custom[pricingResolution];
  if (typeof mult === 'number' && Number.isFinite(mult) && mult > 0) {
    return Math.round(mult * 10000);
  }
  return getResolutionBps(model.unit_type, pricingResolution);
}

export function listOrgQuotaBuckets(
  db: DatabaseSync,
  orgId: string,
  modelNameMap?: Map<string, string>
): OrgQuotaBucketView[] {
  const rows = queryAll<OrgQuotaBucketRow>(
    db,
    'SELECT * FROM org_quota_buckets WHERE org_id = ? ORDER BY unit_type ASC, bucket_key ASC',
    orgId
  );
  const modelMetaMap = loadModelMetaMap(db);
  const activeModels = loadActiveModelMetaList(db);
  const activeSet = new Set(activeModels.map((m) => m.id));
  const nameMap =
    modelNameMap ?? new Map(Array.from(modelMetaMap.entries()).map(([k, v]) => [k, v.name]));
  return rows.map((r) => {
    const rawAllowedModels = parseAllowedModels(r.allowed_models_json);
    const allowedModels = rawAllowedModels.includes('*')
      ? ['*']
      : rawAllowedModels.filter((id) => activeSet.has(id));
    const allowedModelNames = resolveAllowedModelNames(allowedModels, nameMap);
    const allowedModelItems = resolveAllowedModelItems(allowedModels, modelMetaMap, activeModels, {
      activeOnly: true,
    });
    const bucketLabel = getBucketLabel(r.bucket_key);
    return {
      id: r.id,
      bucketKey: r.bucket_key,
      bucket_key: r.bucket_key,
      bucketLabel,
      bucket_label: bucketLabel,
      unitType: r.unit_type,
      unit_type: r.unit_type,
      allowedModels,
      allowed_models: allowedModels,
      allowedModelNames,
      allowed_model_names: allowedModelNames,
      allowedModelItems,
      allowed_model_items: allowedModelItems,
      remaining: r.remaining,
      frozen: r.frozen,
      totalGranted: r.total_granted,
      total_granted: r.total_granted,
      updatedAt: r.updated_at,
      updated_at: r.updated_at,
    };
  });
}

/**
 * 精准匹配最窄作用域的可用额度桶（防倒挂：低价桶绝不匹配高价模型；优先消耗最窄作用域桶）
 */
export function findBestMatchingBucket(
  db: DatabaseSync,
  orgId: string,
  unitType: 'image' | 'video',
  modelId: string,
  requiredUnits: number
): { row: OrgQuotaBucketRow; allowedModels: string[]; bucketLabel: string } | null {
  const rows = queryAll<OrgQuotaBucketRow>(
    db,
    'SELECT * FROM org_quota_buckets WHERE org_id = ? AND unit_type = ? AND remaining >= ?',
    orgId,
    unitType,
    requiredUnits
  );

  const candidates: Array<{ row: OrgQuotaBucketRow; allowedModels: string[]; scopeRank: number }> = [];
  for (const row of rows) {
    const allowedModels = parseAllowedModels(row.allowed_models_json);
    if (!isModelAllowedByScope(allowedModels, modelId)) continue;
    const isWildcard = allowedModels.includes('*');
    const scopeRank = isWildcard ? 1_000_000 : allowedModels.length;
    candidates.push({ row, allowedModels, scopeRank });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.scopeRank !== b.scopeRank) return a.scopeRank - b.scopeRank;
    if (a.row.remaining !== b.row.remaining) return a.row.remaining - b.row.remaining;
    return a.row.bucket_key.localeCompare(b.row.bucket_key);
  });

  const best = candidates[0];
  return {
    row: best.row,
    allowedModels: best.allowedModels,
    bucketLabel: getBucketLabel(best.row.bucket_key),
  };
}

/**
 * 计算组织中尚未归属任何作用域桶的遗留额度（仅用于兼容老版本直接写入 organizations 汇总列的数据，绝不泄漏受限桶额度）
 */
export function getOrgUnbucketedQuota(
  db: DatabaseSync,
  orgId: string,
  unitType: 'image' | 'video',
  orgSummaryRemaining: number
): number {
  const bucketedSum =
    queryOne<{ total: number }>(
      db,
      'SELECT COALESCE(SUM(remaining), 0) AS total FROM org_quota_buckets WHERE org_id = ? AND unit_type = ?',
      orgId,
      unitType
    )?.total ?? 0;
  return Math.max(0, orgSummaryRemaining - bucketedSum);
}

/**
 * 估价与前端展示辅助：计算当前机构针对特定模型实际可用的额度与命中的最优桶
 */
export function evaluateOrgModelQuota(
  db: DatabaseSync,
  org: OrgRow,
  unitType: 'image' | 'video',
  modelId: string,
  requiredUnits: number
): {
  canUseQuota: boolean;
  matchedBucket: string | null;
  availableQuotaUnits: number;
} {
  const rows = queryAll<OrgQuotaBucketRow>(
    db,
    'SELECT * FROM org_quota_buckets WHERE org_id = ? AND unit_type = ?',
    org.id,
    unitType
  );
  let totalBucketedAll = 0;
  let totalMatching = 0;
  for (const r of rows) {
    totalBucketedAll += r.remaining;
    const allowed = parseAllowedModels(r.allowed_models_json);
    if (isModelAllowedByScope(allowed, modelId)) {
      totalMatching += r.remaining;
    }
  }
  const orgSummary = unitType === 'image' ? (org.image_quota_remaining ?? 0) : (org.video_seconds_remaining ?? 0);
  const unbucketed = Math.max(0, orgSummary - totalBucketedAll);
  const availableQuotaUnits = totalMatching + unbucketed;

  const best = findBestMatchingBucket(db, org.id, unitType, modelId, requiredUnits);
  if (best) {
    return {
      canUseQuota: true,
      matchedBucket: best.row.bucket_key,
      availableQuotaUnits,
    };
  }
  if (unbucketed >= requiredUnits) {
    return {
      canUseQuota: true,
      matchedBucket: null,
      availableQuotaUnits,
    };
  }
  return {
    canUseQuota: false,
    matchedBucket: null,
    availableQuotaUnits,
  };
}

export function formatOrgAssets(org: OrgRow, db?: DatabaseSync) {
  const buckets = db ? listOrgQuotaBuckets(db, org.id) : [];
  return {
    id: org.id,
    name: org.name,
    balance_cents: org.balance_cents,
    frozen_cents: org.frozen_cents,
    image_quota_remaining: org.image_quota_remaining ?? 0,
    video_seconds_remaining: org.video_seconds_remaining ?? 0,
    video_seconds_frozen: org.video_seconds_frozen ?? 0,
    imageQuotaRemaining: org.image_quota_remaining ?? 0,
    videoSecondsRemaining: org.video_seconds_remaining ?? 0,
    videoSecondsFrozen: org.video_seconds_frozen ?? 0,
    quotaBuckets: buckets,
    quota_buckets: buckets,
    discount_bps: org.discount_bps,
    status: org.status,
    created_at: org.created_at,
  };
}

/**
 * 纯整数向上取整乘法：ceil(value * bps / 10000)
 * 杜绝 JavaScript 浮点精度误差
 */
export function ceilBps(value: number, bps: number): number {
  if (!Number.isInteger(value) || value < 0 || !Number.isInteger(bps) || bps <= 0) {
    throw new AppError(400, 'INVALID_BILLING_VALUE', '计费参数必须为合法整数');
  }
  return Math.floor((value * bps + 9999) / 10000);
}

export function getResolutionMultipliers(unitType: 'image' | 'video'): Record<string, number> {
  if (unitType === 'image') {
    return { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 };
  }
  return { '360p': 0.34, '720p': 1, '1080p': 1.5, '4K': 2.5 };
}

export function getResolutionBps(unitType: 'image' | 'video', resolution: string): number {
  const pricingResolution = unitType === 'image' ? imageTier(resolution) : resolution;
  const map = unitType === 'image' ? IMAGE_RESOLUTION_BPS : VIDEO_RESOLUTION_BPS;
  const bps = map[pricingResolution];
  if (!bps) {
    throw new AppError(400, 'INVALID_RESOLUTION', `无效的分辨率档位: ${resolution}`);
  }
  return bps;
}

export function calculatePriceQuote(
  model: ModelRow,
  resolution: string,
  quantity: number,
  discountBps: number,
  withAudio = true
): PriceQuote {
  const supported = JSON.parse(model.supported_resolutions_json) as string[];
  const pricingResolution = model.unit_type === 'image' ? imageTier(resolution) : resolution;
  if (!supported.includes(pricingResolution)) {
    throw new AppError(400, 'UNSUPPORTED_RESOLUTION', `模型 ${model.id} 不支持分辨率 ${resolution}`);
  }

  if (model.unit_type === 'image') {
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 8) {
      throw new AppError(400, 'INVALID_QUANTITY', '图像生成张数 n 必须为 1 到 8 之间的整数');
    }
  } else {
    if (!Number.isInteger(quantity) || quantity < 2 || quantity > 8) {
      throw new AppError(400, 'INVALID_DURATION', '视频生成时长 duration_seconds 必须为 2 到 8 之间的整数秒');
    }
  }

  if (!Number.isInteger(discountBps) || discountBps < 1000 || discountBps > 10000) {
    throw new AppError(500, 'INVALID_DISCOUNT_CONFIG', '机构折扣配置异常');
  }

  const effectiveAudio = model.unit_type === 'video' ? Boolean(withAudio) : false;
  const matrix = parsePricingMatrix(model.pricing_matrix_json);
  const hasMatrix = Object.keys(matrix).length > 0;
  const quotaMultBps = getModelQuotaMultiplierBps(model, pricingResolution);

  let unitAdjustedCents: number;
  if (hasMatrix) {
    const entry = matrix[pricingResolution];
    if (entry === undefined) {
      throw new AppError(400, 'UNSUPPORTED_RESOLUTION', `模型 ${model.id} 未配置分辨率 ${resolution} 的定价档位`);
    }
    if (model.unit_type === 'image') {
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry <= 0) {
        throw new AppError(500, 'INVALID_PRICING_MATRIX', `模型 ${model.id} 图像定价矩阵配置异常`);
      }
      unitAdjustedCents = entry;
    } else {
      if (typeof entry === 'number' && Number.isInteger(entry) && entry > 0) {
        unitAdjustedCents = entry;
      } else if (entry && typeof entry === 'object') {
        const chosen = effectiveAudio ? entry.audio : entry.silent;
        if (typeof chosen !== 'number' || !Number.isInteger(chosen) || chosen <= 0) {
          throw new AppError(500, 'INVALID_PRICING_MATRIX', `模型 ${model.id} 视频音画定价矩阵配置异常`);
        }
        unitAdjustedCents = chosen;
      } else {
        throw new AppError(500, 'INVALID_PRICING_MATRIX', `模型 ${model.id} 视频定价矩阵配置异常`);
      }
    }
  } else {
    const fallbackBps = getResolutionBps(model.unit_type, pricingResolution);
    unitAdjustedCents = ceilBps(model.price_per_unit_cents, fallbackBps);
  }

  const billingUnit = resolveModelBillingUnit(model);
  const subtotalCents = billingUnit === 'per_video' ? unitAdjustedCents : unitAdjustedCents * quantity;
  const totalCents = ceilBps(subtotalCents, discountBps);
  const requiredQuotaUnits = ceilBps(quantity, quotaMultBps);

  return {
    modelId: model.id,
    modelName: model.name,
    unitType: model.unit_type,
    billingUnit,
    resolution,
    withAudio: effectiveAudio,
    resolutionBps: quotaMultBps,
    resolutionMultiplier: quotaMultBps / 10000,
    baseUnitCents: model.price_per_unit_cents,
    unitAdjustedCents,
    quantity,
    requiredQuotaUnits,
    subtotalCents,
    discountBps,
    totalCents,
  };
}

export function calculateVideoSettlementCents(
  unitAdjustedCents: number,
  actualDurationSeconds: number,
  discountBps: number,
  frozenCents: number,
  billingUnit: 'per_second' | 'per_video' = 'per_second'
): { actualCostCents: number; refundCents: number } {
  if (!Number.isInteger(actualDurationSeconds) || actualDurationSeconds < 0) {
    throw new AppError(500, 'INVALID_ACTUAL_DURATION', '实际结算时长无效');
  }
  if (billingUnit === 'per_video') {
    if (actualDurationSeconds <= 0) {
      return { actualCostCents: 0, refundCents: frozenCents };
    }
    const computed = unitAdjustedCents === 0 ? 0 : ceilBps(unitAdjustedCents, discountBps);
    const actualCostCents = Math.min(frozenCents, computed);
    const refundCents = frozenCents - actualCostCents;
    return { actualCostCents, refundCents };
  }
  const subtotal = unitAdjustedCents * actualDurationSeconds;
  const computed = subtotal === 0 ? 0 : ceilBps(subtotal, discountBps);
  const actualCostCents = Math.min(frozenCents, computed);
  const refundCents = frozenCents - actualCostCents;
  return { actualCostCents, refundCents };
}

export function currentMonthKey(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function hashRequestPayload(payload: unknown): string {
  return sha256Hex(JSON.stringify(payload));
}

export interface IdempotencyRecord {
  scope_key: string;
  idem_key: string;
  request_hash: string;
  status: 'in_progress' | 'completed';
  response_status: number | null;
  response_body: string | null;
}

export function extractIdempotencyKey(rawHeader: string | string[] | undefined): string | null {
  if (!rawHeader) return null;
  const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.length < 4 || trimmed.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(trimmed)) {
    throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key 格式无效（需 4~128 位字母/数字/._:-）');
  }
  return trimmed;
}

export function reserveApiKeyMonthlyBudgetTx(
  db: DatabaseSync,
  apiKeyId: string | null,
  amountCents: number
): void {
  if (!apiKeyId || amountCents <= 0) return;

  const keyRow = queryOne<{ monthly_limit_cents: number | null; status: string }>(
    db,
    'SELECT monthly_limit_cents, status FROM api_keys WHERE id = ?',
    apiKeyId
  );
  if (!keyRow || keyRow.status !== 'active') {
    throw new AppError(401, 'API_KEY_INVALID', 'API Key 已失效或已被吊销');
  }

  const month = currentMonthKey();
  const usage = queryOne<{ spent_cents: number }>(
    db,
    'SELECT spent_cents FROM api_key_monthly_usage WHERE api_key_id = ? AND month_key = ?',
    apiKeyId,
    month
  );
  const currentSpent = usage?.spent_cents ?? 0;

  if (keyRow.monthly_limit_cents !== null && currentSpent + amountCents > keyRow.monthly_limit_cents) {
    throw new AppError(
      403,
      'API_KEY_MONTHLY_LIMIT_EXCEEDED',
      `该 API Key 本月消费额度不足（限额 ¥${(keyRow.monthly_limit_cents / 100).toFixed(2)}，已用 ¥${(currentSpent / 100).toFixed(2)}）`
    );
  }

  execute(
    db,
    `INSERT INTO api_key_monthly_usage (api_key_id, month_key, spent_cents)
     VALUES (?, ?, ?)
     ON CONFLICT(api_key_id, month_key) DO UPDATE SET spent_cents = spent_cents + excluded.spent_cents`,
    apiKeyId,
    month,
    amountCents
  );
}

export function refundApiKeyMonthlyBudgetTx(
  db: DatabaseSync,
  apiKeyId: string | null,
  refundCents: number,
  monthKey = currentMonthKey()
): void {
  if (!apiKeyId || refundCents <= 0) return;
  execute(
    db,
    `UPDATE api_key_monthly_usage
     SET spent_cents = MAX(0, spent_cents - ?)
     WHERE api_key_id = ? AND month_key = ?`,
    refundCents,
    apiKeyId,
    monthKey
  );
}

export function creditOrgBalanceTx(
  db: DatabaseSync,
  params: {
    orgId: string;
    amountCents: number;
    type: 'topup_sandbox' | 'topup_bank' | 'topup_epay' | 'topup_qrcode' | 'redeem' | 'admin_adjust';
    referenceType: string;
    referenceId: string;
    description: string;
  }
): { balanceAfterCents: number; frozenAfterCents: number; ledgerId: string } {
  const now = new Date().toISOString();
  if (params.amountCents > 0) {
    const res = execute(
      db,
      'UPDATE organizations SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?',
      params.amountCents,
      now,
      params.orgId
    );
    if (res.changes !== 1) {
      throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');
    }
  } else if (params.amountCents < 0) {
    const absAmt = Math.abs(params.amountCents);
    const res = execute(
      db,
      'UPDATE organizations SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ? AND balance_cents >= ?',
      absAmt,
      now,
      params.orgId,
      absAmt
    );
    if (res.changes !== 1) {
      throw new AppError(402, 'INSUFFICIENT_BALANCE', '机构可用余额不足，无法执行扣减调账');
    }
  }

  const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', params.orgId);
  if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');

  const ledgerId = generateId('led');
  execute(
    db,
    `INSERT INTO ledger_entries (
      id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
      quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
    ) VALUES (?, ?, ?, 'balance', ?, 0, 0, 0, '', ?, ?, ?, ?, ?, ?)`,
    ledgerId,
    params.orgId,
    params.type,
    params.amountCents,
    org.balance_cents,
    org.frozen_cents,
    params.referenceType,
    params.referenceId,
    params.description,
    now
  );

  return {
    balanceAfterCents: org.balance_cents,
    frozenAfterCents: org.frozen_cents,
    ledgerId,
  };
}

/**
 * 统一原子订单发货引擎（供易支付回调、管理员审核、沙箱回调复用；须在 BEGIN IMMEDIATE 事务内调用）
 */
export function fulfillOrderTx(
  db: DatabaseSync,
  params: {
    order: OrderRow;
    ledgerTopupType: 'topup_sandbox' | 'topup_bank' | 'topup_epay' | 'topup_qrcode';
    reviewedBy?: string | null;
    reviewNote?: string | null;
    externalTradeNo?: string | null;
  }
): {
  alreadyPaid: boolean;
  order: OrderRow;
  org: OrgRow;
} {
  const { order } = params;
  if (order.status === 'paid') {
    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', order.org_id)!;
    return { alreadyPaid: true, order, org };
  }
  if (order.status !== 'pending') {
    throw new AppError(409, 'ORDER_ALREADY_PROCESSED', `订单当前状态为 ${order.status}，无法发货`);
  }

  const now = new Date().toISOString();
  const nextTradeNo = params.externalTradeNo || order.external_trade_no;
  const upd = execute(
    db,
    `UPDATE orders
     SET status = 'paid',
         reviewed_by = COALESCE(?, reviewed_by),
         review_note = COALESCE(?, review_note),
         external_trade_no = COALESCE(?, external_trade_no),
         paid_at = ?,
         updated_at = ?
     WHERE id = ? AND status = 'pending'`,
    params.reviewedBy ?? null,
    params.reviewNote ?? null,
    nextTradeNo ?? null,
    now,
    now,
    order.id
  );

  if (upd.changes !== 1) {
    const refreshed = queryOne<OrderRow>(db, 'SELECT * FROM orders WHERE id = ?', order.id)!;
    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', order.org_id)!;
    return { alreadyPaid: refreshed.status === 'paid', order: refreshed, org };
  }

  const itemTitle = order.product_name || order.package_name;

  // 1. 发放通用分余额
  if (order.credit_cents > 0) {
    creditOrgBalanceTx(db, {
      orgId: order.org_id,
      amountCents: order.credit_cents,
      type: params.ledgerTopupType,
      referenceType: 'order',
      referenceId: order.id,
      description:
        order.bonus_cents > 0
          ? `商城订单发货入账：${itemTitle}（含赠送 ¥${(order.bonus_cents / 100).toFixed(2)}）`
          : `商城订单发货入账：${itemTitle}`,
    });
  }

  // 解析订单对应的防倒挂作用域桶与适用模型（优先用下单快照；若为旧订单则反查 store_products 兜底）
  let resolvedBucket = order.quota_bucket && order.quota_bucket !== 'balance_all' ? order.quota_bucket : '';
  let resolvedAllowedModelsJson = order.allowed_models_json || '["*"]';
  if ((!resolvedBucket || resolvedAllowedModelsJson === '["*"]') && order.product_id) {
    const sp = queryOne<StoreProductRow>(db, 'SELECT * FROM store_products WHERE id = ?', order.product_id);
    if (sp) {
      if (!resolvedBucket && sp.quota_bucket && sp.quota_bucket !== 'balance_all') {
        resolvedBucket = sp.quota_bucket;
      }
      if (sp.allowed_models_json && sp.allowed_models_json !== '["*"]') {
        resolvedAllowedModelsJson = sp.allowed_models_json;
      }
    }
  }

  // 2. 发放图片张数包额度（写入 org_quota_buckets 作用域桶 + 同步汇总列）
  if (order.grant_image_units > 0) {
    const imgBucketKey = resolvedBucket || 'image_all';
    execute(
      db,
      `INSERT INTO org_quota_buckets (
        id, org_id, bucket_key, unit_type, allowed_models_json, remaining, frozen, total_granted, updated_at
      ) VALUES (?, ?, ?, 'image', ?, ?, 0, ?, ?)
      ON CONFLICT(org_id, bucket_key) DO UPDATE SET
        remaining = remaining + excluded.remaining,
        total_granted = total_granted + excluded.total_granted,
        allowed_models_json = excluded.allowed_models_json,
        updated_at = excluded.updated_at`,
      generateId('bkt'),
      order.org_id,
      imgBucketKey,
      resolvedAllowedModelsJson,
      order.grant_image_units,
      order.grant_image_units,
      now
    );
    execute(
      db,
      'UPDATE organizations SET image_quota_remaining = image_quota_remaining + ?, updated_at = ? WHERE id = ?',
      order.grant_image_units,
      now,
      order.org_id
    );
    const orgNow = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', order.org_id)!;
    execute(
      db,
      `INSERT INTO ledger_entries (
        id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
        quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
      ) VALUES (?, ?, 'quota_grant', 'quota', 0, 0, 0, ?, 'image', ?, ?, 'order', ?, ?, ?)`,
      generateId('led'),
      order.org_id,
      order.grant_image_units,
      orgNow.balance_cents,
      orgNow.frozen_cents,
      order.id,
      `商城套餐发货：${itemTitle}（+${order.grant_image_units} 张 · ${getBucketLabel(imgBucketKey)}）`,
      now
    );
  }

  // 3. 发放视频秒数包额度（写入 org_quota_buckets 作用域桶 + 同步汇总列）
  if (order.grant_video_seconds > 0) {
    const vidBucketKey = resolvedBucket || 'video_all';
    execute(
      db,
      `INSERT INTO org_quota_buckets (
        id, org_id, bucket_key, unit_type, allowed_models_json, remaining, frozen, total_granted, updated_at
      ) VALUES (?, ?, ?, 'video', ?, ?, 0, ?, ?)
      ON CONFLICT(org_id, bucket_key) DO UPDATE SET
        remaining = remaining + excluded.remaining,
        total_granted = total_granted + excluded.total_granted,
        allowed_models_json = excluded.allowed_models_json,
        updated_at = excluded.updated_at`,
      generateId('bkt'),
      order.org_id,
      vidBucketKey,
      resolvedAllowedModelsJson,
      order.grant_video_seconds,
      order.grant_video_seconds,
      now
    );
    execute(
      db,
      'UPDATE organizations SET video_seconds_remaining = video_seconds_remaining + ?, updated_at = ? WHERE id = ?',
      order.grant_video_seconds,
      now,
      order.org_id
    );
    const orgNow = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', order.org_id)!;
    execute(
      db,
      `INSERT INTO ledger_entries (
        id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
        quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
      ) VALUES (?, ?, 'quota_grant', 'quota', 0, 0, 0, ?, 'video_second', ?, ?, 'order', ?, ?, ?)`,
      generateId('led'),
      order.org_id,
      order.grant_video_seconds,
      orgNow.balance_cents,
      orgNow.frozen_cents,
      order.id,
      `商城套餐发货：${itemTitle}（+${order.grant_video_seconds} 秒 · ${getBucketLabel(vidBucketKey)}）`,
      now
    );
  }

  // 4. 累加商品销量
  if (order.product_id) {
    execute(
      db,
      'UPDATE store_products SET sales_count = sales_count + 1, updated_at = ? WHERE id = ?',
      now,
      order.product_id
    );
  }

  const paidOrder = queryOne<OrderRow>(db, 'SELECT * FROM orders WHERE id = ?', order.id)!;
  const updatedOrg = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', order.org_id)!;
  return { alreadyPaid: false, order: paidOrder, org: updatedOrg };
}

export function redeemCodeAtomic(
  db: DatabaseSync,
  params: { orgId: string; userId: string; code: string }
): { code: string; creditCents: number; balanceAfterCents: number } {
  const normalizedCode = params.code.trim().toUpperCase();
  const now = new Date().toISOString();

  return runImmediateTransaction(db, () => {
    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', params.orgId);
    if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');
    if (org.status !== 'active') throw new AppError(403, 'ORG_SUSPENDED', '机构已被停用，无法核销兑换码');

    const row = queryOne<{
      id: string;
      code: string;
      value_cents: number;
      status: string;
      expires_at: string | null;
    }>(db, 'SELECT id, code, value_cents, status, expires_at FROM redeem_codes WHERE code = ?', normalizedCode);

    if (!row) {
      throw new AppError(404, 'REDEEM_CODE_NOT_FOUND', '兑换码不存在或输入有误');
    }
    if (row.status !== 'active') {
      throw new AppError(409, 'REDEEM_CODE_USED', '该兑换码已被核销或已失效');
    }
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
      throw new AppError(400, 'REDEEM_CODE_EXPIRED', '该兑换码已过期');
    }

    const upd = execute(
      db,
      `UPDATE redeem_codes
       SET status = 'redeemed', redeemed_by_org_id = ?, redeemed_by_user_id = ?, redeemed_at = ?
       WHERE id = ? AND status = 'active'`,
      params.orgId,
      params.userId,
      now,
      row.id
    );
    if (upd.changes !== 1) {
      throw new AppError(409, 'REDEEM_CODE_USED', '该兑换码已被其他请求抢先核销');
    }

    const credited = creditOrgBalanceTx(db, {
      orgId: params.orgId,
      amountCents: row.value_cents,
      type: 'redeem',
      referenceType: 'redeem_code',
      referenceId: row.id,
      description: `核销机构兑换码 ${row.code}`,
    });

    return {
      code: row.code,
      creditCents: row.value_cents,
      balanceAfterCents: credited.balanceAfterCents,
    };
  });
}
