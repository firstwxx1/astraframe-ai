import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { AppError } from '../middleware/errorHandler.js';
import { buildSignedMediaUrls, generateId } from '../security/crypto.js';
import { isPathWithinRoot, resolveSafeMediaPath } from '../security/sanitize.js';
import { recordAuditLog } from './audit.js';
import {
  calculatePriceQuote,
  evaluateOrgModelQuota,
  findBestMatchingBucket,
  getBucketLabel,
  getOrgUnbucketedQuota,
  resolveModelByIdOrAlias,
  type ModelRow,
  type OrgRow,
  type PriceQuote,
} from './billing.js';
import { imageRatioForSize, promptImageSize } from './imageSizes.js';
import type { StoredOutputItem } from './jobRunner.js';
import {
  runImageProvider,
  sanitizeSummaryText,
  type UpstreamHttpTransport,
} from './upstreamAdapter.js';

export type BatchJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'cancelled';

export type BatchItemStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface BatchJobRow {
  id: string;
  org_id: string;
  user_id: string;
  title: string;
  model_id: string;
  resolution: string;
  aspect_ratio?: string;
  reference_asset_ids_json?: string;
  reference_digest?: string | null;
  mixed_ratios?: number;
  style: string;
  negative_prompt: string;
  concurrency: number;
  total_items: number;
  completed_items: number;
  succeeded_items: number;
  failed_items: number;
  cancelled_items: number;
  status: BatchJobStatus;
  estimated_unit_cost_cents: number;
  total_charged_cents: number;
  total_quota_used: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface BatchReferenceAssetView {
  id: string;
  name: string;
  url: string;
  thumbUrl: string;
  thumb_url: string;
}

export interface BatchItemRow {
  id: string;
  batch_id: string;
  org_id: string;
  seq: number;
  prompt: string;
  requested_resolution?: string | null;
  status: BatchItemStatus;
  attempts: number;
  job_id: string | null;
  filename: string | null;
  width: number;
  height: number;
  size_bytes: number;
  billing_mode: 'quota' | 'balance' | 'none';
  quota_bucket: string | null;
  quota_units_used: number;
  cost_cents: number;
  error_message: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface CreateBatchParams {
  orgId: string;
  userId: string;
  title?: string;
  modelId: string;
  resolution?: string;
  autoRatio?: boolean;
  aspectRatio?: string;
  referenceAssetIds?: string[];
  referenceDataUrls?: string[];
  referenceDigest?: string;
  style?: string;
  negativePrompt?: string;
  concurrency?: number;
  prompts: string[];
  transport?: UpstreamHttpTransport;
}

export interface SerializedBatchJob {
  id: string;
  org_id: string;
  orgId: string;
  user_id: string;
  userId: string;
  title: string;
  model_id: string;
  modelId: string;
  model_name: string;
  modelName: string;
  resolution: string;
  aspect_ratio: string;
  aspectRatio: string;
  reference_asset_ids: string[];
  referenceAssetIds: string[];
  reference_assets: BatchReferenceAssetView[];
  referenceAssets: BatchReferenceAssetView[];
  has_reference: boolean;
  hasReference: boolean;
  mixed_ratios: boolean;
  mixedRatios: boolean;
  style: string;
  negative_prompt: string;
  negativePrompt: string;
  concurrency: number;
  total_items: number;
  totalItems: number;
  completed_items: number;
  completedItems: number;
  succeeded_items: number;
  succeededItems: number;
  failed_items: number;
  failedItems: number;
  cancelled_items: number;
  cancelledItems: number;
  status: BatchJobStatus;
  estimated_unit_cost_cents: number;
  estimatedUnitCostCents: number;
  total_charged_cents: number;
  totalChargedCents: number;
  total_quota_used: number;
  totalQuotaUsed: number;
  created_at: string;
  createdAt: string;
  updated_at: string;
  updatedAt: string;
  completed_at: string | null;
  completedAt: string | null;
}

export interface SerializedBatchItem {
  id: string;
  batch_id: string;
  batchId: string;
  org_id: string;
  orgId: string;
  seq: number;
  prompt: string;
  requested_resolution: string | null;
  requestedResolution: string | null;
  status: BatchItemStatus;
  attempts: number;
  job_id: string | null;
  jobId: string | null;
  filename: string | null;
  media_url: string | null;
  mediaUrl: string | null;
  thumb_url: string | null;
  thumbUrl: string | null;
  width: number;
  height: number;
  size_bytes: number;
  sizeBytes: number;
  billing_mode: 'quota' | 'balance' | 'none';
  billingMode: 'quota' | 'balance' | 'none';
  quota_bucket: string | null;
  quotaBucket: string | null;
  quota_units_used: number;
  quotaUnitsUsed: number;
  cost_cents: number;
  costCents: number;
  error_message: string | null;
  errorMessage: string | null;
  started_at: string | null;
  startedAt: string | null;
  completed_at: string | null;
  completedAt: string | null;
}

const MAX_BATCH_PROMPTS = 200;
const MAX_PROMPT_CHARS = 32_000;
const MAX_NEGATIVE_PROMPT_CHARS = 4_000;
const MAX_BATCH_CONCURRENCY = 50;
const GLOBAL_MAX_CONCURRENCY = 80;
const MAX_ITEM_PROVIDER_ATTEMPTS = 2; // 首次 + 最多 1 次上游瞬断自动重试
const VALID_BATCH_ASPECT_RATIOS = new Set(['1:1', '9:16', '16:9', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4']);
const SAFE_ASSET_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_BATCH_REFERENCE_ASSETS = 3;
const MAX_REFERENCE_ASSET_BYTES = 10 * 1024 * 1024;

interface FlowAssetBatchRow {
  id: string;
  org_id: string;
  name: string;
  description: string;
  storage_dir: string;
  filename: string;
  mime_type: string;
}

interface BatchReferenceImageContext {
  assetIds: string[];
  dataUrls: string[];
  descriptions: string[];
}

function detectStrictBitmapMime(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buf.length < 12) return null;
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function parseBatchReferenceAssetIds(rawJson?: string | null): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (!SAFE_ASSET_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_BATCH_REFERENCE_ASSETS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function loadBatchReferenceAssets(
  db: DatabaseSync,
  config: AppConfig,
  orgId: string,
  referenceAssetIdsJson?: string | null
): BatchReferenceAssetView[] {
  const ids = parseBatchReferenceAssetIds(referenceAssetIdsJson);
  if (ids.length === 0) return [];
  const results: BatchReferenceAssetView[] = [];
  for (const id of ids) {
    const row = queryOne<FlowAssetBatchRow>(
      db,
      'SELECT id, org_id, name, description, storage_dir, filename, mime_type FROM flow_assets WHERE id = ? AND org_id = ?',
      id,
      orgId
    );
    if (!row) continue;
    const signed = buildSignedMediaUrls(config, row.storage_dir, row.filename, 480);
    results.push({
      id: row.id,
      name: row.name,
      url: signed.url,
      thumbUrl: signed.thumbUrl,
      thumb_url: signed.thumbUrl,
    });
  }
  return results;
}

function validateAndNormalizeBatchReferenceAssetIds(
  db: DatabaseSync,
  config: AppConfig,
  orgId: string,
  rawIds?: string[]
): string[] {
  if (!rawIds || rawIds.length === 0) return [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawIds) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id) continue;
    if (!SAFE_ASSET_ID_RE.test(id)) {
      throw new AppError(400, 'INVALID_ASSET_ID', '参考素材 ID 格式无效');
    }
    if (seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
  }
  if (cleaned.length > MAX_BATCH_REFERENCE_ASSETS) {
    throw new AppError(400, 'TOO_MANY_REFERENCE_ASSETS', `单批次最多支持绑定 ${MAX_BATCH_REFERENCE_ASSETS} 张参考图`);
  }

  for (const id of cleaned) {
    const row = queryOne<FlowAssetBatchRow>(
      db,
      'SELECT id, org_id, name, description, storage_dir, filename, mime_type FROM flow_assets WHERE id = ?',
      id
    );
    if (!row) {
      throw new AppError(400, 'ASSET_NOT_FOUND', `参考素材 ${id} 不存在或已删除`);
    }
    if (row.org_id !== orgId) {
      throw new AppError(403, 'ASSET_FORBIDDEN', '无权引用其他账户的参考素材');
    }
    const safePath = resolveSafeMediaPath(config.mediaDir, row.storage_dir, row.filename, {
      allowZip: false,
      allowSvg: false,
    });
    if (!safePath || !fs.existsSync(safePath) || !isPathWithinRoot(config.mediaDir, safePath)) {
      throw new AppError(400, 'ASSET_FILE_MISSING', `参考素材 ${row.name || id} 文件不存在`);
    }
  }
  return cleaned;
}

function loadBatchReferenceImageContext(
  db: DatabaseSync,
  config: AppConfig,
  orgId: string,
  referenceAssetIdsJson?: string | null
): BatchReferenceImageContext {
  const ids = parseBatchReferenceAssetIds(referenceAssetIdsJson);
  if (ids.length === 0) {
    return { assetIds: [], dataUrls: [], descriptions: [] };
  }
  const assetIds: string[] = [];
  const dataUrls: string[] = [];
  const descriptions: string[] = [];
  for (const id of ids) {
    const row = queryOne<FlowAssetBatchRow>(
      db,
      'SELECT id, org_id, name, description, storage_dir, filename, mime_type FROM flow_assets WHERE id = ? AND org_id = ?',
      id,
      orgId
    );
    if (!row) continue;
    const safePath = resolveSafeMediaPath(config.mediaDir, row.storage_dir, row.filename, {
      allowZip: false,
      allowSvg: false,
    });
    if (!safePath || !fs.existsSync(safePath) || !isPathWithinRoot(config.mediaDir, safePath)) {
      continue;
    }
    try {
      const buf = fs.readFileSync(safePath);
      if (buf.length < 12 || buf.length > MAX_REFERENCE_ASSET_BYTES) continue;
      const mime = detectStrictBitmapMime(buf);
      if (!mime) continue;
      assetIds.push(row.id);
      dataUrls.push(`data:${mime};base64,${buf.toString('base64')}`);
      const desc = [row.name?.trim(), row.description?.trim()]
        .filter((s): s is string => Boolean(s && s.length > 0))
        .join(': ');
      if (desc) descriptions.push(desc);
    } catch {
      // skip unreadable asset without crashing batch
    }
  }
  return { assetIds, dataUrls, descriptions };
}

// 全局并发槽位信号量：防止多租户同时拉满 50 并发导致单机 OOM / FD 耗尽
let globalActiveSlots = 0;
const globalSlotWaiters: Array<() => void> = [];

function acquireGlobalSlot(): Promise<void> {
  if (globalActiveSlots < GLOBAL_MAX_CONCURRENCY) {
    globalActiveSlots += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    globalSlotWaiters.push(() => {
      globalActiveSlots += 1;
      resolve();
    });
  });
}

function releaseGlobalSlot(): void {
  globalActiveSlots = Math.max(0, globalActiveSlots - 1);
  if (globalActiveSlots < GLOBAL_MAX_CONCURRENCY && globalSlotWaiters.length > 0) {
    const next = globalSlotWaiters.shift();
    next?.();
  }
}

interface ActiveBatchControl {
  cancelled: boolean;
  exhausted: boolean;
  needsRescan: boolean;
  promise: Promise<void>;
}

const dbActiveBatches = new WeakMap<DatabaseSync, Map<string, ActiveBatchControl>>();
const dbEphemeralRefs = new WeakMap<DatabaseSync, Map<string, string[]>>();
const closedDbs = new WeakSet<DatabaseSync>();

function getDbBatchMap(db: DatabaseSync): Map<string, ActiveBatchControl> {
  let map = dbActiveBatches.get(db);
  if (!map) {
    map = new Map<string, ActiveBatchControl>();
    dbActiveBatches.set(db, map);
  }
  return map;
}

function getDbEphemeralRefsMap(db: DatabaseSync): Map<string, string[]> {
  let map = dbEphemeralRefs.get(db);
  if (!map) {
    map = new Map<string, string[]>();
    dbEphemeralRefs.set(db, map);
  }
  return map;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDbClosedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /database is not open|database has been closed|ERR_SQLITE_ERROR/i.test(err.message);
}

interface BatchCounterAgg {
  total_cnt: number;
  queued_cnt: number;
  running_cnt: number;
  succeeded_cnt: number;
  failed_cnt: number;
  cancelled_cnt: number;
  charged_cents: number;
  quota_used: number;
}

function recomputeBatchCountersTx(db: DatabaseSync, batchId: string, now: string): BatchCounterAgg {
  const agg = queryOne<BatchCounterAgg>(
    db,
    `SELECT
       COUNT(*) AS total_cnt,
       COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued_cnt,
       COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS running_cnt,
       COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded_cnt,
       COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_cnt,
       COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_cnt,
       COALESCE(SUM(CASE WHEN status = 'succeeded' THEN cost_cents ELSE 0 END), 0) AS charged_cents,
       COALESCE(SUM(CASE WHEN status = 'succeeded' THEN quota_units_used ELSE 0 END), 0) AS quota_used
     FROM batch_items
     WHERE batch_id = ?`,
    batchId
  ) ?? {
    total_cnt: 0,
    queued_cnt: 0,
    running_cnt: 0,
    succeeded_cnt: 0,
    failed_cnt: 0,
    cancelled_cnt: 0,
    charged_cents: 0,
    quota_used: 0,
  };

  const completedCnt = agg.succeeded_cnt + agg.failed_cnt + agg.cancelled_cnt;
  execute(
    db,
    `UPDATE batch_jobs
     SET completed_items = ?,
         succeeded_items = ?,
         failed_items = ?,
         cancelled_items = ?,
         total_charged_cents = ?,
         total_quota_used = ?,
         updated_at = ?
     WHERE id = ?`,
    completedCnt,
    agg.succeeded_cnt,
    agg.failed_cnt,
    agg.cancelled_cnt,
    agg.charged_cents,
    agg.quota_used,
    now,
    batchId
  );

  return agg;
}

function computeFinalBatchStatus(agg: BatchCounterAgg, wasCancelled: boolean): BatchJobStatus {
  if (agg.total_cnt > 0 && agg.succeeded_cnt === agg.total_cnt) {
    return 'completed';
  }
  if (wasCancelled && agg.cancelled_cnt > 0) {
    return 'cancelled';
  }
  if (agg.succeeded_cnt > 0 && (agg.failed_cnt > 0 || agg.cancelled_cnt > 0)) {
    return 'partial_failed';
  }
  if (agg.failed_cnt > 0 && agg.succeeded_cnt === 0) {
    return 'failed';
  }
  if (agg.cancelled_cnt > 0) {
    return 'cancelled';
  }
  return 'completed';
}

export function serializeBatchJob(
  batch: BatchJobRow,
  model?: Pick<ModelRow, 'id' | 'name'> | null,
  referenceAssets: BatchReferenceAssetView[] = []
): SerializedBatchJob {
  const modelName = model?.name || batch.model_id;
  const aspectRatio = batch.aspect_ratio && VALID_BATCH_ASPECT_RATIOS.has(batch.aspect_ratio)
    ? batch.aspect_ratio
    : '1:1';
  const referenceAssetIds = parseBatchReferenceAssetIds(batch.reference_asset_ids_json);
  const hasReference = Boolean(batch.reference_digest) || referenceAssetIds.length > 0;
  const mixedRatios = Boolean(batch.mixed_ratios);
  return {
    id: batch.id,
    org_id: batch.org_id,
    orgId: batch.org_id,
    user_id: batch.user_id,
    userId: batch.user_id,
    title: batch.title,
    model_id: batch.model_id,
    modelId: batch.model_id,
    model_name: modelName,
    modelName,
    resolution: batch.resolution,
    aspect_ratio: aspectRatio,
    aspectRatio,
    reference_asset_ids: referenceAssetIds,
    referenceAssetIds,
    reference_assets: referenceAssets,
    referenceAssets,
    has_reference: hasReference,
    hasReference,
    mixed_ratios: mixedRatios,
    mixedRatios,
    style: batch.style,
    negative_prompt: batch.negative_prompt,
    negativePrompt: batch.negative_prompt,
    concurrency: batch.concurrency,
    total_items: batch.total_items,
    totalItems: batch.total_items,
    completed_items: batch.completed_items,
    completedItems: batch.completed_items,
    succeeded_items: batch.succeeded_items,
    succeededItems: batch.succeeded_items,
    failed_items: batch.failed_items,
    failedItems: batch.failed_items,
    cancelled_items: batch.cancelled_items,
    cancelledItems: batch.cancelled_items,
    status: batch.status,
    estimated_unit_cost_cents: batch.estimated_unit_cost_cents,
    estimatedUnitCostCents: batch.estimated_unit_cost_cents,
    total_charged_cents: batch.total_charged_cents,
    totalChargedCents: batch.total_charged_cents,
    total_quota_used: batch.total_quota_used,
    totalQuotaUsed: batch.total_quota_used,
    created_at: batch.created_at,
    createdAt: batch.created_at,
    updated_at: batch.updated_at,
    updatedAt: batch.updated_at,
    completed_at: batch.completed_at,
    completedAt: batch.completed_at,
  };
}

export function serializeBatchItem(item: BatchItemRow, config: AppConfig): SerializedBatchItem {
  const signed =
    item.status === 'succeeded' && item.job_id && item.filename
      ? buildSignedMediaUrls(config, item.job_id, item.filename, 480)
      : null;
  const mediaUrl = signed?.url ?? null;
  const thumbUrl = signed?.thumbUrl ?? null;

  return {
    id: item.id,
    batch_id: item.batch_id,
    batchId: item.batch_id,
    org_id: item.org_id,
    orgId: item.org_id,
    seq: item.seq,
    prompt: item.prompt,
    requested_resolution: item.requested_resolution ?? null,
    requestedResolution: item.requested_resolution ?? null,
    status: item.status,
    attempts: item.attempts,
    job_id: item.job_id,
    jobId: item.job_id,
    filename: item.filename,
    media_url: mediaUrl,
    mediaUrl,
    thumb_url: thumbUrl,
    thumbUrl,
    width: item.width,
    height: item.height,
    size_bytes: item.size_bytes,
    sizeBytes: item.size_bytes,
    billing_mode: item.billing_mode,
    billingMode: item.billing_mode,
    quota_bucket: item.quota_bucket,
    quotaBucket: item.quota_bucket,
    quota_units_used: item.quota_units_used,
    quotaUnitsUsed: item.quota_units_used,
    cost_cents: item.cost_cents,
    costCents: item.cost_cents,
    error_message: item.error_message,
    errorMessage: item.error_message,
    started_at: item.started_at,
    startedAt: item.started_at,
    completed_at: item.completed_at,
    completedAt: item.completed_at,
  };
}

/**
 * 创建批量并发做图批次并立即在后台启动并发 Worker Pool（同步返回 < 100ms，不阻塞 HTTP）
 */
export function createAndStartBatch(
  db: DatabaseSync,
  config: AppConfig,
  params: CreateBatchParams
): { batch: BatchJobRow; items: BatchItemRow[] } {
  const cleanedPrompts = (params.prompts ?? [])
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter((p) => p.length > 0);

  if (cleanedPrompts.length < 1 || cleanedPrompts.length > MAX_BATCH_PROMPTS) {
    throw new AppError(
      400,
      'INVALID_PROMPTS',
      `提示词数量必须在 1 到 ${MAX_BATCH_PROMPTS} 条之间`
    );
  }
  for (let i = 0; i < cleanedPrompts.length; i++) {
    if (cleanedPrompts[i].length > MAX_PROMPT_CHARS) {
      throw new AppError(
        400,
        'PROMPT_TOO_LONG',
        `第 ${i + 1} 条提示词超过最大长度限制（${MAX_PROMPT_CHARS} 字）`
      );
    }
  }

  const concurrency = Math.max(
    1,
    Math.min(MAX_BATCH_CONCURRENCY, Math.floor(params.concurrency ?? 10))
  );
  const style = (params.style || 'studio').trim().slice(0, 40) || 'studio';
  const negativePrompt = (params.negativePrompt || '').trim().slice(0, MAX_NEGATIVE_PROMPT_CHARS);
  const aspectRatioRaw = (params.aspectRatio || '1:1').trim();
  if (!VALID_BATCH_ASPECT_RATIOS.has(aspectRatioRaw)) {
    throw new AppError(400, 'INVALID_ASPECT_RATIO', `不支持的画幅比例：${aspectRatioRaw}`);
  }

  const created = runImmediateTransaction(db, () => {
    const model = resolveModelByIdOrAlias(db, params.modelId, { activeOnly: true });
    if (!model) {
      throw new AppError(404, 'MODEL_NOT_FOUND', `模型 ${params.modelId} 不存在或已下架`);
    }
    if (model.unit_type !== 'image') {
      throw new AppError(400, 'MODEL_TYPE_MISMATCH', `模型 ${model.id} 为视频模型，批量并发做图工厂仅支持在售图像模型`);
    }

    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', params.orgId);
    if (!org) {
      throw new AppError(404, 'ORG_NOT_FOUND', '账户不存在');
    }
    if (org.status !== 'active') {
      throw new AppError(403, 'ORG_SUSPENDED', '账户已被停用');
    }

    const validatedRefAssetIds = validateAndNormalizeBatchReferenceAssetIds(
      db,
      config,
      params.orgId,
      params.referenceAssetIds
    );

    const resolution = (params.resolution || model.default_resolution).trim();
    const singleQuote = calculatePriceQuote(model, resolution, 1, org.discount_bps);
    const itemResolutions = cleanedPrompts.map((prompt) =>
      params.autoRatio ? promptImageSize(prompt, singleQuote.resolution) : singleQuote.resolution
    );
    const uniqueItemResolutions = Array.from(new Set(itemResolutions));
    const mixedRatios = uniqueItemResolutions.length > 1 ? 1 : 0;
    const effectiveBatchResolution =
      params.autoRatio && uniqueItemResolutions.length === 1
        ? uniqueItemResolutions[0]
        : singleQuote.resolution;
    const effectiveBatchAspectRatio =
      params.autoRatio && uniqueItemResolutions.length === 1
        ? (imageRatioForSize(uniqueItemResolutions[0]) ?? aspectRatioRaw)
        : aspectRatioRaw;

    // 预检至少有足够跑 1 张的积分或适用定向图片额度，防止 0 积分恶意提交空跑批次
    const quotaEval = evaluateOrgModelQuota(db, org, 'image', model.id, singleQuote.requiredQuotaUnits);
    const hasBalanceForOne = org.balance_cents >= singleQuote.totalCents;
    if (!quotaEval.canUseQuota && !hasBalanceForOne) {
      throw new AppError(
        402,
        'INSUFFICIENT_BALANCE',
        `适用于模型「${model.name}」的生图额度与账户可用积分不足，至少需要 ${singleQuote.requiredQuotaUnits} 张适用额度或 ${singleQuote.totalCents.toLocaleString('zh-CN')} 积分才能提交批量做图`
      );
    }

    const now = new Date().toISOString();
    const batchId = generateId('bat');
    const rawTitle = (params.title || '').trim();
    const title = (rawTitle || `${model.name} 批量做图 (${cleanedPrompts.length} 张)`).slice(0, 80);

    execute(
      db,
      `INSERT INTO batch_jobs (
        id, org_id, user_id, title, model_id, resolution, aspect_ratio, reference_asset_ids_json,
        reference_digest, mixed_ratios,
        style, negative_prompt,
        concurrency, total_items, completed_items, succeeded_items, failed_items, cancelled_items,
        status, estimated_unit_cost_cents, total_charged_cents, total_quota_used,
        created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 'running', ?, 0, 0, ?, ?, NULL)`,
      batchId,
      params.orgId,
      params.userId,
      title,
      model.id,
      effectiveBatchResolution,
      effectiveBatchAspectRatio,
      JSON.stringify(validatedRefAssetIds),
      params.referenceDigest ?? null,
      mixedRatios,
      style,
      negativePrompt,
      concurrency,
      cleanedPrompts.length,
      singleQuote.totalCents,
      now,
      now
    );

    for (let i = 0; i < cleanedPrompts.length; i++) {
      execute(
        db,
        `INSERT INTO batch_items (
          id, batch_id, org_id, seq, prompt, requested_resolution, status, attempts,
          job_id, filename, width, height, size_bytes,
          billing_mode, quota_bucket, quota_units_used, cost_cents,
          error_message, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, NULL, NULL, 0, 0, 0, 'none', NULL, 0, 0, NULL, NULL, NULL)`,
        generateId('bit'),
        batchId,
        params.orgId,
        i + 1,
        cleanedPrompts[i],
        itemResolutions[i]
      );
    }

    const batch = queryOne<BatchJobRow>(db, 'SELECT * FROM batch_jobs WHERE id = ?', batchId)!;
    const items = queryAll<BatchItemRow>(
      db,
      'SELECT * FROM batch_items WHERE batch_id = ? ORDER BY seq ASC',
      batchId
    );
    return { batch, items };
  });

  if (params.referenceDataUrls && params.referenceDataUrls.length > 0) {
    getDbEphemeralRefsMap(db).set(created.batch.id, [...params.referenceDataUrls]);
  }

  recordAuditLog(db, {
    orgId: params.orgId,
    userId: params.userId,
    actorType: 'user',
    action: 'batch.created',
    resourceType: 'batch_job',
    resourceId: created.batch.id,
    metadata: {
      model_id: created.batch.model_id,
      resolution: created.batch.resolution,
      concurrency: created.batch.concurrency,
      total_items: created.batch.total_items,
    },
  });

  scheduleBatchExecution(db, config, created.batch.id, params.transport);
  return created;
}

type ClaimOutcome =
  | { kind: 'stop' }
  | { kind: 'done' }
  | { kind: 'exhausted' }
  | { kind: 'item_failed_no_charge' }
  | {
      kind: 'claimed';
      batch: BatchJobRow;
      item: BatchItemRow;
      jobId: string;
      model: ModelRow;
      quote: PriceQuote;
      billingMode: 'quota' | 'balance';
      quotaBucket: string | null;
      quotaUsed: number;
      balanceChargedCents: number;
    };

function claimNextBatchItemTx(
  db: DatabaseSync,
  batchId: string,
  control: ActiveBatchControl
): ClaimOutcome {
  if (control.cancelled || control.exhausted || closedDbs.has(db)) {
    return { kind: 'stop' };
  }

  return runImmediateTransaction(db, () => {
    const batch = queryOne<BatchJobRow>(db, 'SELECT * FROM batch_jobs WHERE id = ?', batchId);
    if (!batch || batch.status === 'cancelled') {
      control.cancelled = true;
      return { kind: 'stop' as const };
    }

    const nextItem = queryOne<BatchItemRow>(
      db,
      "SELECT * FROM batch_items WHERE batch_id = ? AND status = 'queued' ORDER BY seq ASC LIMIT 1",
      batchId
    );
    if (!nextItem) {
      return { kind: 'done' as const };
    }

    const now = new Date().toISOString();
    const model = resolveModelByIdOrAlias(db, batch.model_id, { activeOnly: true });
    if (!model || model.unit_type !== 'image') {
      execute(
        db,
        `UPDATE batch_items
         SET status = 'failed', billing_mode = 'none', quota_bucket = NULL,
             quota_units_used = 0, cost_cents = 0, error_message = ?, completed_at = ?
         WHERE batch_id = ? AND status = 'queued'`,
        '所选模型已下架或不可用，剩余排队任务已自动终止且未扣费',
        now,
        batchId
      );
      recomputeBatchCountersTx(db, batchId, now);
      control.exhausted = true;
      return { kind: 'exhausted' as const };
    }

    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', batch.org_id);
    if (!org || org.status !== 'active') {
      execute(
        db,
        `UPDATE batch_items
         SET status = 'failed', billing_mode = 'none', quota_bucket = NULL,
             quota_units_used = 0, cost_cents = 0, error_message = ?, completed_at = ?
         WHERE batch_id = ? AND status = 'queued'`,
        '机构账户状态异常，剩余排队任务已自动终止且未扣费',
        now,
        batchId
      );
      recomputeBatchCountersTx(db, batchId, now);
      control.exhausted = true;
      return { kind: 'exhausted' as const };
    }

    const itemResolution = (nextItem.requested_resolution || batch.resolution).trim();
    const itemAspectRatio =
      nextItem.requested_resolution && nextItem.requested_resolution !== batch.resolution
        ? (imageRatioForSize(nextItem.requested_resolution) ?? batch.aspect_ratio ?? '1:1')
        : (batch.aspect_ratio || imageRatioForSize(itemResolution) || '1:1');
    let quote: PriceQuote;
    try {
      quote = calculatePriceQuote(model, itemResolution, 1, org.discount_bps);
    } catch (err) {
      const msg = err instanceof AppError ? err.message : '模型分辨率或计费配置无效';
      execute(
        db,
        `UPDATE batch_items
         SET status = 'failed', billing_mode = 'none', quota_bucket = NULL,
             quota_units_used = 0, cost_cents = 0, error_message = ?, completed_at = ?
         WHERE id = ? AND status = 'queued'`,
        msg.slice(0, 240),
        now,
        nextItem.id
      );
      recomputeBatchCountersTx(db, batchId, now);
      return { kind: 'item_failed_no_charge' as const };
    }

    // 双轨防倒挂原子扣费（定向图片包优先 -> 历史无桶图片额度 -> 账户分余额兜底），绝不扣出负余额
    let billingMode: 'quota' | 'balance' = 'balance';
    let quotaBucket: string | null = null;
    let quotaUsed = 0;
    let balanceChargedCents = 0;

    const matchedBucket = findBestMatchingBucket(
      db,
      batch.org_id,
      'image',
      model.id,
      quote.requiredQuotaUnits
    );

    if (matchedBucket) {
      const bktRes = execute(
        db,
        `UPDATE org_quota_buckets
         SET remaining = remaining - ?, updated_at = ?
         WHERE id = ? AND remaining >= ?`,
        quote.requiredQuotaUnits,
        now,
        matchedBucket.row.id,
        quote.requiredQuotaUnits
      );
      if (bktRes.changes === 1) {
        execute(
          db,
          `UPDATE organizations
           SET image_quota_remaining = MAX(0, image_quota_remaining - ?), updated_at = ?
           WHERE id = ?`,
          quote.requiredQuotaUnits,
          now,
          batch.org_id
        );
        billingMode = 'quota';
        quotaBucket = matchedBucket.row.bucket_key;
        quotaUsed = quote.requiredQuotaUnits;
        balanceChargedCents = 0;
      }
    }

    if (billingMode !== 'quota') {
      const unbucketedImg = getOrgUnbucketedQuota(db, batch.org_id, 'image', org.image_quota_remaining);
      const legacyRes =
        unbucketedImg >= quote.requiredQuotaUnits
          ? execute(
              db,
              `UPDATE organizations
               SET image_quota_remaining = image_quota_remaining - ?, updated_at = ?
               WHERE id = ? AND status = 'active' AND image_quota_remaining >= ?`,
              quote.requiredQuotaUnits,
              now,
              batch.org_id,
              quote.requiredQuotaUnits
            )
          : { changes: 0 };

      if (legacyRes.changes === 1) {
        billingMode = 'quota';
        quotaBucket = null;
        quotaUsed = quote.requiredQuotaUnits;
        balanceChargedCents = 0;
      } else {
        const balRes = execute(
          db,
          `UPDATE organizations
           SET balance_cents = balance_cents - ?, updated_at = ?
           WHERE id = ? AND status = 'active' AND balance_cents >= ?`,
          quote.totalCents,
          now,
          batch.org_id,
          quote.totalCents
        );

        if (balRes.changes !== 1) {
          // 中途余额与适用额度耗尽：不扣费，安全停止当前及同批所有剩余 queued 项，绝不扣出负余额
          control.exhausted = true;
          execute(
            db,
            `UPDATE batch_items
             SET status = 'failed', billing_mode = 'none', quota_bucket = NULL,
                 quota_units_used = 0, cost_cents = 0, error_message = ?, completed_at = ?
             WHERE batch_id = ? AND status = 'queued'`,
            '余额与适用图片额度已用尽',
            now,
            batchId
          );
          recomputeBatchCountersTx(db, batchId, now);
          return { kind: 'exhausted' as const };
        }
        billingMode = 'balance';
        quotaBucket = null;
        quotaUsed = 0;
        balanceChargedCents = quote.totalCents;
      }
    }

    const updatedOrg = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', batch.org_id)!;
    const jobId = generateId('job');
    const batchRefAssetIds = parseBatchReferenceAssetIds(batch.reference_asset_ids_json);
    const ephemeralRefs = getDbEphemeralRefsMap(db).get(batchId);
    const batchRefCount =
      batchRefAssetIds.length > 0 ? batchRefAssetIds.length : (ephemeralRefs?.length ?? 0);
    const initialParamsJson = JSON.stringify({
      aspect_ratio: itemAspectRatio,
      ...(batchRefAssetIds.length > 0 ? { ingredient_asset_ids: batchRefAssetIds } : {}),
    });

    execute(
      db,
      `INSERT INTO jobs (
        id, org_id, user_id, api_key_id, source, model_id, model_name, unit_type,
        status, progress, prompt, negative_prompt, resolution, style, fps,
        requested_quantity, actual_quantity, unit_adjusted_cents, discount_bps,
        estimated_cost_cents, frozen_cents, actual_cost_cents, refunded_cents,
        billing_mode, with_audio, quota_bucket, quota_units_used, quota_units_frozen, quota_units_refunded,
        reference_count, outputs_json, params_json, created_at, started_at
      ) VALUES (?, ?, ?, NULL, 'playground', ?, ?, 'image', 'processing', 20, ?, ?, ?, ?, NULL, 1, 0, ?, ?, ?, 0, ?, 0, ?, 0, ?, ?, 0, 0, ?, '[]', ?, ?, ?)`,
      jobId,
      batch.org_id,
      batch.user_id,
      model.id,
      model.name,
      nextItem.prompt,
      batch.negative_prompt,
      quote.resolution,
      batch.style,
      quote.unitAdjustedCents,
      quote.discountBps,
      billingMode === 'quota' ? 0 : quote.totalCents,
      balanceChargedCents,
      billingMode,
      quotaBucket,
      quotaUsed,
      batchRefCount,
      initialParamsJson,
      now,
      now
    );

    if (billingMode === 'quota') {
      const bucketSuffix = quotaBucket ? ` · ${getBucketLabel(quotaBucket)}` : '';
      execute(
        db,
        `INSERT INTO ledger_entries (
          id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
          quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
        ) VALUES (?, ?, 'quota_image_charge', 'quota', 0, 0, 0, ?, 'image', ?, ?, 'job', ?, ?, ?)`,
        generateId('led'),
        batch.org_id,
        -quotaUsed,
        updatedOrg.balance_cents,
        updatedOrg.frozen_cents,
        jobId,
        `批量做图 #${nextItem.seq} 套餐抵扣：${model.name} (${quote.resolution})（消耗 ${quotaUsed} 标准张${bucketSuffix}）`,
        now
      );
    } else {
      execute(
        db,
        `INSERT INTO ledger_entries (
          id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
          quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
        ) VALUES (?, ?, 'image_charge', 'balance', ?, 0, ?, 0, '', ?, ?, 'job', ?, ?, ?)`,
        generateId('led'),
        batch.org_id,
        -balanceChargedCents,
        balanceChargedCents,
        updatedOrg.balance_cents,
        updatedOrg.frozen_cents,
        jobId,
        `批量做图 #${nextItem.seq} 按张计费：${model.name} (${quote.resolution})`,
        now
      );
    }

    execute(
      db,
      `UPDATE batch_items
       SET status = 'running',
           attempts = attempts + 1,
           job_id = ?,
           billing_mode = ?,
           quota_bucket = ?,
           quota_units_used = ?,
           cost_cents = ?,
           error_message = NULL,
           started_at = ?,
           completed_at = NULL
       WHERE id = ? AND status = 'queued'`,
      jobId,
      billingMode,
      quotaBucket,
      quotaUsed,
      balanceChargedCents,
      now,
      nextItem.id
    );

    const claimedItem = queryOne<BatchItemRow>(db, 'SELECT * FROM batch_items WHERE id = ?', nextItem.id)!;
    return {
      kind: 'claimed' as const,
      batch,
      item: claimedItem,
      jobId,
      model,
      quote,
      billingMode,
      quotaBucket,
      quotaUsed,
      balanceChargedCents,
    };
  });
}

function refundFailedBatchItemTx(
  db: DatabaseSync,
  claim: Extract<ClaimOutcome, { kind: 'claimed' }>,
  safeErrorMessage: string
): void {
  const failedAt = new Date().toISOString();
  const safeMsg = safeErrorMessage.slice(0, 260);

  runImmediateTransaction(db, () => {
    if (claim.billingMode === 'quota') {
      if (claim.quotaBucket) {
        execute(
          db,
          `UPDATE org_quota_buckets
           SET remaining = remaining + ?, updated_at = ?
           WHERE org_id = ? AND bucket_key = ?`,
          claim.quotaUsed,
          failedAt,
          claim.batch.org_id,
          claim.quotaBucket
        );
      }
      execute(
        db,
        'UPDATE organizations SET image_quota_remaining = image_quota_remaining + ?, updated_at = ? WHERE id = ?',
        claim.quotaUsed,
        failedAt,
        claim.batch.org_id
      );
      const refundedOrg = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', claim.batch.org_id)!;
      execute(
        db,
        `UPDATE jobs
         SET status = 'failed', progress = 100, quota_units_used = 0,
             quota_units_refunded = ?, error_message = ?, completed_at = ?
         WHERE id = ?`,
        claim.quotaUsed,
        safeMsg,
        failedAt,
        claim.jobId
      );
      execute(
        db,
        `INSERT INTO ledger_entries (
          id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
          quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
        ) VALUES (?, ?, 'quota_image_refund', 'quota', 0, 0, 0, ?, 'image', ?, ?, 'job', ?, ?, ?)`,
        generateId('led'),
        claim.batch.org_id,
        claim.quotaUsed,
        refundedOrg.balance_cents,
        refundedOrg.frozen_cents,
        claim.jobId,
        `批量做图 #${claim.item.seq} 失败全额退回套餐额度：${claim.model.name}（+${claim.quotaUsed} 张）`,
        failedAt
      );
    } else {
      execute(
        db,
        'UPDATE organizations SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?',
        claim.balanceChargedCents,
        failedAt,
        claim.batch.org_id
      );
      const refundedOrg = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', claim.batch.org_id)!;
      execute(
        db,
        `UPDATE jobs
         SET status = 'failed', progress = 100, actual_cost_cents = 0,
             refunded_cents = ?, error_message = ?, completed_at = ?
         WHERE id = ?`,
        claim.balanceChargedCents,
        safeMsg,
        failedAt,
        claim.jobId
      );
      execute(
        db,
        `INSERT INTO ledger_entries (
          id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
          quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
        ) VALUES (?, ?, 'image_refund', 'balance', ?, 0, 0, 0, '', ?, ?, 'job', ?, ?, ?)`,
        generateId('led'),
        claim.batch.org_id,
        claim.balanceChargedCents,
        refundedOrg.balance_cents,
        refundedOrg.frozen_cents,
        claim.jobId,
        `批量做图 #${claim.item.seq} 失败自动全额退费：${claim.model.name}`,
        failedAt
      );
    }

    execute(
      db,
      `UPDATE batch_items
       SET status = 'failed',
           billing_mode = 'none',
           quota_bucket = NULL,
           quota_units_used = 0,
           cost_cents = 0,
           error_message = ?,
           completed_at = ?
       WHERE id = ?`,
      safeMsg,
      failedAt,
      claim.item.id
    );

    recomputeBatchCountersTx(db, claim.batch.id, failedAt);
  });
}

async function runSingleClaimedItem(
  db: DatabaseSync,
  config: AppConfig,
  claim: Extract<ClaimOutcome, { kind: 'claimed' }>,
  refContext: BatchReferenceImageContext,
  transport?: UpstreamHttpTransport
): Promise<void> {
  const isTestEnv = config.nodeEnv === 'test' || process.env.NODE_ENV === 'test';
  let genResult: Awaited<ReturnType<typeof runImageProvider>> | null = null;
  let lastErr: unknown = null;

  for (let attempt = 1; attempt <= MAX_ITEM_PROVIDER_ATTEMPTS; attempt++) {
    if (closedDbs.has(db)) return;
    if (attempt > 1) {
      try {
        execute(db, 'UPDATE batch_items SET attempts = attempts + 1 WHERE id = ?', claim.item.id);
      } catch (err) {
        if (isDbClosedError(err)) return;
      }
      await sleep(isTestEnv ? 10 : 500 + Math.floor(Math.random() * 400));
    }

    try {
      const itemAspectRatio =
        claim.item.requested_resolution && claim.item.requested_resolution !== claim.batch.resolution
          ? (imageRatioForSize(claim.item.requested_resolution) || claim.batch.aspect_ratio || '1:1')
          : (claim.batch.aspect_ratio || imageRatioForSize(claim.quote.resolution) || '1:1');
      genResult = await runImageProvider(
        config,
        {
          jobId: claim.jobId,
          model: claim.model,
          prompt: claim.item.prompt,
          negativePrompt: claim.batch.negative_prompt,
          resolution: claim.quote.resolution,
          aspectRatio: itemAspectRatio,
          style: claim.batch.style,
          count: 1,
          referenceImageDataUrls:
            refContext.dataUrls.length > 0 ? refContext.dataUrls : undefined,
          referenceImageDescriptions:
            refContext.descriptions.length > 0 ? refContext.descriptions : undefined,
        },
        { db, transport }
      );
      if (!genResult.artifacts || genResult.artifacts.length === 0) {
        throw new Error('UPSTREAM_EMPTY_ARTIFACTS');
      }
      break;
    } catch (err) {
      lastErr = err;
      genResult = null;
      if (err instanceof AppError && (err.code === 'SSRF_BLOCKED' || err.statusCode === 400)) {
        break;
      }
    }
  }

  if (closedDbs.has(db)) return;

  if (genResult && genResult.artifacts.length > 0) {
    const art = genResult.artifacts[0];
    const storedOutputs: StoredOutputItem[] = [
      {
        index: 0,
        filename: art.filename,
        type: 'image',
        width: art.width,
        height: art.height,
        size_bytes: art.sizeBytes,
      },
    ];
    const completedAt = new Date().toISOString();
    const finalAspectRatio =
      claim.item.requested_resolution && claim.item.requested_resolution !== claim.batch.resolution
        ? (imageRatioForSize(claim.item.requested_resolution) || claim.batch.aspect_ratio || '1:1')
        : (claim.batch.aspect_ratio || imageRatioForSize(claim.quote.resolution) || '1:1');
    const finalParamsJson = JSON.stringify({
      aspect_ratio: finalAspectRatio,
      ...(refContext.assetIds.length > 0 ? { ingredient_asset_ids: refContext.assetIds } : {}),
      ...(genResult.degradedFields && genResult.degradedFields.length > 0
        ? { degraded_fields: Array.from(new Set(genResult.degradedFields)) }
        : {}),
    });

    try {
      runImmediateTransaction(db, () => {
        execute(
          db,
          `UPDATE jobs
           SET status = 'succeeded', progress = 100, actual_quantity = 1,
               channel_id = ?, upstream_cost_cents = ?,
               outputs_json = ?, params_json = ?, poster_url = ?, completed_at = ?
           WHERE id = ?`,
          genResult!.usedChannelId,
          genResult!.upstreamCostCents,
          JSON.stringify(storedOutputs),
          finalParamsJson,
          art.filename,
          completedAt,
          claim.jobId
        );

        execute(
          db,
          'UPDATE models SET sales_count = sales_count + 1, updated_at = ? WHERE id = ?',
          completedAt,
          claim.model.id
        );

        execute(
          db,
          `UPDATE batch_items
           SET status = 'succeeded',
               filename = ?,
               width = ?,
               height = ?,
               size_bytes = ?,
               error_message = NULL,
               completed_at = ?
           WHERE id = ?`,
          art.filename,
          art.width,
          art.height,
          art.sizeBytes,
          completedAt,
          claim.item.id
        );

        recomputeBatchCountersTx(db, claim.batch.id, completedAt);
      });
    } catch (err) {
      if (!isDbClosedError(err)) {
        throw err;
      }
    }
    return;
  }

  // 上游失败（含自动重试 1 次后仍失败）：原子全额退还已扣额度或分余额
  const safeErrMsg =
    lastErr instanceof AppError
      ? sanitizeSummaryText(lastErr.message, [])
      : '图像生成失败，已自动全额退还本次费用';
  try {
    refundFailedBatchItemTx(db, claim, safeErrMsg || '图像生成失败，已自动全额退还本次费用');
  } catch (err) {
    if (!isDbClosedError(err)) {
      throw err;
    }
  }
}

function finalizeBatchIfIdle(
  db: DatabaseSync,
  batchId: string,
  control: ActiveBatchControl
): void {
  if (closedDbs.has(db)) return;
  try {
    const finalized = runImmediateTransaction(db, () => {
      const batch = queryOne<BatchJobRow>(db, 'SELECT * FROM batch_jobs WHERE id = ?', batchId);
      if (!batch) return null;
      const now = new Date().toISOString();
      const agg = recomputeBatchCountersTx(db, batchId, now);
      if (agg.queued_cnt > 0 || agg.running_cnt > 0) {
        return null;
      }
      const finalStatus = computeFinalBatchStatus(agg, control.cancelled || batch.status === 'cancelled');
      execute(
        db,
        `UPDATE batch_jobs
         SET status = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
         WHERE id = ?`,
        finalStatus,
        now,
        now,
        batchId
      );
      return { batch, agg, finalStatus };
    });

    if (finalized) {
      if (finalized.finalStatus === 'completed') {
        getDbEphemeralRefsMap(db).delete(batchId);
      }
      recordAuditLog(db, {
        orgId: finalized.batch.org_id,
        userId: finalized.batch.user_id,
        actorType: 'system',
        action: 'batch.completed',
        resourceType: 'batch_job',
        resourceId: batchId,
        status: finalized.finalStatus === 'failed' ? 'failure' : 'success',
        metadata: {
          status: finalized.finalStatus,
          total_items: finalized.agg.total_cnt,
          succeeded_items: finalized.agg.succeeded_cnt,
          failed_items: finalized.agg.failed_cnt,
          cancelled_items: finalized.agg.cancelled_cnt,
          total_charged_cents: finalized.agg.charged_cents,
          total_quota_used: finalized.agg.quota_used,
        },
      });
    }
  } catch (err) {
    if (!isDbClosedError(err)) {
      // non-fatal background finalization guard
    }
  }
}

/**
 * 异步拉起受控并发 Worker Pool 执行指定批次的全部 `queued` 子项（单批上限 50 并发、全局上限 80 并发）
 */
export function scheduleBatchExecution(
  db: DatabaseSync,
  config: AppConfig,
  batchId: string,
  transport?: UpstreamHttpTransport
): void {
  if (closedDbs.has(db)) return;

  const activeMap = getDbBatchMap(db);
  const existing = activeMap.get(batchId);
  if (existing) {
    existing.cancelled = false;
    existing.exhausted = false;
    existing.needsRescan = true;
    return;
  }

  const control: ActiveBatchControl = {
    cancelled: false,
    exhausted: false,
    needsRescan: false,
    promise: Promise.resolve(),
  };

  const runLoop = async (): Promise<void> => {
    try {
      // 让当前 HTTP 调用栈先完成响应返回，确保 POST /api/console/batches 毫秒级返回 202
      await Promise.resolve();

      do {
        control.needsRescan = false;
        if (closedDbs.has(db)) break;

        let batch: BatchJobRow | undefined;
        try {
          batch = queryOne<BatchJobRow>(db, 'SELECT * FROM batch_jobs WHERE id = ?', batchId);
        } catch (err) {
          if (isDbClosedError(err)) break;
          throw err;
        }
        if (!batch || batch.status === 'cancelled') {
          control.cancelled = true;
          break;
        }

        const refContext = loadBatchReferenceImageContext(
          db,
          config,
          batch.org_id,
          batch.reference_asset_ids_json
        );
        if (refContext.dataUrls.length === 0) {
          const ephemeralUrls = getDbEphemeralRefsMap(db).get(batchId);
          if (ephemeralUrls && ephemeralUrls.length > 0) {
            refContext.dataUrls.push(...ephemeralUrls);
          }
        }

        const workerCount = Math.max(
          1,
          Math.min(MAX_BATCH_CONCURRENCY, Math.floor(batch.concurrency || 10), batch.total_items || 1)
        );
        const isTestEnv = config.nodeEnv === 'test' || process.env.NODE_ENV === 'test';

        const workerFn = async (workerIdx: number): Promise<void> => {
          // 非测试环境高并发（> 8 路）轻量错峰发车（50 路 3 秒平滑发完），避免同毫秒 TLS 握手脉冲打穿上游触发重试长尾
          if (!isTestEnv && workerCount > 8 && workerIdx > 0) {
            const staggerMs = Math.min(workerIdx * 60, 3_000);
            await sleep(staggerMs);
            if (control.cancelled || control.exhausted || closedDbs.has(db)) {
              return;
            }
          }

          while (!control.cancelled && !control.exhausted && !closedDbs.has(db)) {
            await acquireGlobalSlot();
            try {
              if (control.cancelled || control.exhausted || closedDbs.has(db)) {
                break;
              }
              let claim: ClaimOutcome;
              try {
                claim = claimNextBatchItemTx(db, batchId, control);
              } catch (err) {
                if (isDbClosedError(err)) break;
                throw err;
              }

              if (claim.kind === 'stop' || claim.kind === 'done' || claim.kind === 'exhausted') {
                break;
              }
              if (claim.kind === 'item_failed_no_charge') {
                continue;
              }

              await runSingleClaimedItem(db, config, claim, refContext, transport);
            } finally {
              releaseGlobalSlot();
            }
          }
        };

        await Promise.allSettled(
          Array.from({ length: workerCount }, (_, workerIdx) => workerFn(workerIdx))
        );
      } while (control.needsRescan && !control.cancelled && !closedDbs.has(db));

      finalizeBatchIfIdle(db, batchId, control);
    } finally {
      if (activeMap.get(batchId) === control) {
        activeMap.delete(batchId);
      }
    }
  };

  control.promise = runLoop();
  activeMap.set(batchId, control);
}

/**
 * 取消批量任务剩余尚未开始的排队项（严格校验 org_id 防 IDOR；不扣费；已完成成品与正在生成的项完整保留）
 */
export function cancelBatch(db: DatabaseSync, orgId: string, batchId: string): BatchJobRow {
  const existingControl = getDbBatchMap(db).get(batchId);

  const updated = runImmediateTransaction(db, () => {
    const batch = queryOne<BatchJobRow>(
      db,
      'SELECT * FROM batch_jobs WHERE id = ? AND org_id = ?',
      batchId,
      orgId
    );
    if (!batch) {
      throw new AppError(404, 'BATCH_NOT_FOUND', '批量任务不存在');
    }

    if (existingControl) {
      existingControl.cancelled = true;
    }

    const now = new Date().toISOString();
    execute(
      db,
      `UPDATE batch_items
       SET status = 'cancelled',
           billing_mode = 'none',
           quota_bucket = NULL,
           quota_units_used = 0,
           cost_cents = 0,
           error_message = '用户已取消排队',
           completed_at = ?
       WHERE batch_id = ? AND status = 'queued'`,
      now,
      batchId
    );

    const agg = recomputeBatchCountersTx(db, batchId, now);
    if (agg.running_cnt === 0) {
      const nextStatus: BatchJobStatus =
        agg.total_cnt > 0 && agg.succeeded_cnt === agg.total_cnt ? 'completed' : 'cancelled';
      execute(
        db,
        `UPDATE batch_jobs
         SET status = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
         WHERE id = ?`,
        nextStatus,
        now,
        now,
        batchId
      );
    }

    return queryOne<BatchJobRow>(db, 'SELECT * FROM batch_jobs WHERE id = ?', batchId)!;
  });

  recordAuditLog(db, {
    orgId,
    userId: updated.user_id,
    actorType: 'user',
    action: 'batch.cancelled',
    resourceType: 'batch_job',
    resourceId: batchId,
    metadata: {
      status: updated.status,
      succeeded_items: updated.succeeded_items,
      cancelled_items: updated.cancelled_items,
    },
  });

  return updated;
}

/**
 * 仅重试当前批次的失败/已取消子项（严格校验 org_id 防 IDOR；已成功成品绝不重跑也不重复扣费）
 */
export function retryFailedBatchItems(
  db: DatabaseSync,
  config: AppConfig,
  orgId: string,
  batchId: string,
  transport?: UpstreamHttpTransport,
  retryOptions?: { referenceDataUrls?: string[]; referenceDigest?: string }
): { batch: BatchJobRow; retriedCount: number } {
  const result = runImmediateTransaction(db, () => {
    const batch = queryOne<BatchJobRow>(
      db,
      'SELECT * FROM batch_jobs WHERE id = ? AND org_id = ?',
      batchId,
      orgId
    );
    if (!batch) {
      throw new AppError(404, 'BATCH_NOT_FOUND', '批量任务不存在');
    }

    if (batch.reference_digest) {
      if (retryOptions?.referenceDataUrls && retryOptions.referenceDataUrls.length > 0) {
        if (retryOptions.referenceDigest && retryOptions.referenceDigest !== batch.reference_digest) {
          throw new AppError(400, 'REFERENCE_MISMATCH', '重试图生图批次时请重新上传原参考图');
        }
      } else if (!getDbEphemeralRefsMap(db).get(batchId)?.length) {
        throw new AppError(400, 'REFERENCE_REQUIRED', '重试图生图批次时请重新上传原参考图');
      }
    }

    const model = resolveModelByIdOrAlias(db, batch.model_id, { activeOnly: true });
    if (!model || model.unit_type !== 'image') {
      throw new AppError(400, 'MODEL_NOT_FOUND', `模型 ${batch.model_id} 已下架或不可用，无法重试`);
    }

    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', orgId);
    if (!org || org.status !== 'active') {
      throw new AppError(403, 'ORG_SUSPENDED', '机构账户已被停用');
    }

    const failedCountRow = queryOne<{ cnt: number }>(
      db,
      "SELECT COUNT(*) AS cnt FROM batch_items WHERE batch_id = ? AND status IN ('failed', 'cancelled')",
      batchId
    );
    const retriedCount = failedCountRow?.cnt ?? 0;
    if (retriedCount === 0) {
      throw new AppError(400, 'NO_FAILED_ITEMS', '当前批次没有需要重试的失败或已取消任务');
    }

    const singleQuote = calculatePriceQuote(model, batch.resolution, 1, org.discount_bps);
    const quotaEval = evaluateOrgModelQuota(db, org, 'image', model.id, singleQuote.requiredQuotaUnits);
    if (!quotaEval.canUseQuota && org.balance_cents < singleQuote.totalCents) {
      throw new AppError(
        402,
        'INSUFFICIENT_BALANCE',
        `适用于模型「${model.name}」的生图额度与账户可用余额不足，请先充值或购买图片套餐后再重试`
      );
    }

    const now = new Date().toISOString();
    execute(
      db,
      `UPDATE batch_items
       SET status = 'queued',
           job_id = NULL,
           filename = NULL,
           width = 0,
           height = 0,
           size_bytes = 0,
           billing_mode = 'none',
           quota_bucket = NULL,
           quota_units_used = 0,
           cost_cents = 0,
           error_message = NULL,
           started_at = NULL,
           completed_at = NULL
       WHERE batch_id = ? AND status IN ('failed', 'cancelled')`,
      batchId
    );

    recomputeBatchCountersTx(db, batchId, now);
    execute(
      db,
      `UPDATE batch_jobs
       SET status = 'running', completed_at = NULL, updated_at = ?
       WHERE id = ?`,
      now,
      batchId
    );

    const refreshed = queryOne<BatchJobRow>(db, 'SELECT * FROM batch_jobs WHERE id = ?', batchId)!;
    return { batch: refreshed, retriedCount };
  });

  if (retryOptions?.referenceDataUrls && retryOptions.referenceDataUrls.length > 0) {
    getDbEphemeralRefsMap(db).set(batchId, [...retryOptions.referenceDataUrls]);
  }

  recordAuditLog(db, {
    orgId,
    userId: result.batch.user_id,
    actorType: 'user',
    action: 'batch.retried',
    resourceType: 'batch_job',
    resourceId: batchId,
    metadata: { retried_count: result.retriedCount },
  });

  scheduleBatchExecution(db, config, batchId, transport);
  return result;
}

/**
 * 服务启动恢复钩子：将重启前遗留 `running`/`queued` 的旧批次与未完成子项优雅标为 `cancelled`，
 * 完整保留已成功生成的 PNG 成品，便于客户一键点击「仅重试失败项」继续补跑。
 */
export function recoverInterruptedBatchesOnStartup(
  db: DatabaseSync
): { recoveredBatches: number; recoveredItems: number } {
  const hasTables = queryOne<{ cnt: number }>(
    db,
    "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('batch_jobs', 'batch_items')"
  );
  if (!hasTables || hasTables.cnt < 2) {
    return { recoveredBatches: 0, recoveredItems: 0 };
  }

  return runImmediateTransaction(db, () => {
    const now = new Date().toISOString();
    const interruptedBatches = queryAll<{ id: string }>(
      db,
      "SELECT id FROM batch_jobs WHERE status IN ('queued', 'running')"
    );
    const interruptedItems = execute(
      db,
      `UPDATE batch_items
       SET status = 'cancelled',
           error_message = COALESCE(error_message, '服务重启中断，可点击重试未完成项'),
           completed_at = ?
       WHERE status IN ('queued', 'running')`,
      now
    );

    for (const row of interruptedBatches) {
      const agg = recomputeBatchCountersTx(db, row.id, now);
      const nextStatus: BatchJobStatus =
        agg.total_cnt > 0 && agg.succeeded_cnt === agg.total_cnt ? 'completed' : 'cancelled';
      execute(
        db,
        `UPDATE batch_jobs
         SET status = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
         WHERE id = ?`,
        nextStatus,
        now,
        now,
        row.id
      );
    }

    return {
      recoveredBatches: interruptedBatches.length,
      recoveredItems: interruptedItems.changes,
    };
  });
}

/**
 * 优雅关闭指定数据库实例上正在运行的批量调度器（供测试关闭与服务优雅退出调用）
 */
export function shutdownBatchRunner(db: DatabaseSync): void {
  closedDbs.add(db);
  dbEphemeralRefs.get(db)?.clear();
  const activeMap = dbActiveBatches.get(db);
  if (!activeMap) return;
  for (const ctrl of activeMap.values()) {
    ctrl.cancelled = true;
    ctrl.needsRescan = false;
  }
}
