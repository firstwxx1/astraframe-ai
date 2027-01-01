import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { execute, queryOne, runImmediateTransaction } from '../db/connection.js';
import { AppError } from '../middleware/errorHandler.js';
import { buildSignedMediaUrls, generateId } from '../security/crypto.js';
import { recordAuditLog } from './audit.js';
import {
  calculatePriceQuote,
  calculateVideoSettlementCents,
  ceilBps,
  currentMonthKey,
  findBestMatchingBucket,
  getBucketLabel,
  getModelQuotaMultiplierBps,
  getOrgUnbucketedQuota,
  hashRequestPayload,
  refundApiKeyMonthlyBudgetTx,
  reserveApiKeyMonthlyBudgetTx,
  resolveModelByIdOrAlias,
  type IdempotencyRecord,
  type ModelRow,
  type OrgRow,
} from './billing.js';
import {
  runImageProvider,
  runVideoProvider,
  type UpstreamHttpTransport,
  type VideoProgressUpdate,
} from './upstreamAdapter.js';
import { drainBackgroundCompressQueueForShutdown } from './mediaOptimizer.js';
import { dispatchOrgWebhooksAsync } from './webhookDispatcher.js';

export interface JobRow {
  id: string;
  org_id: string;
  user_id: string | null;
  api_key_id: string | null;
  source: 'playground' | 'api';
  model_id: string;
  model_name: string;
  unit_type: 'image' | 'video';
  status: 'queued' | 'processing' | 'succeeded' | 'failed';
  progress: number;
  prompt: string;
  negative_prompt: string;
  resolution: string;
  style: string;
  fps: number | null;
  requested_quantity: number;
  actual_quantity: number;
  unit_adjusted_cents: number;
  discount_bps: number;
  estimated_cost_cents: number;
  frozen_cents: number;
  actual_cost_cents: number;
  refunded_cents: number;
  billing_mode: 'balance' | 'quota';
  with_audio: number;
  quota_bucket: string | null;
  quota_units_used: number;
  quota_units_frozen: number;
  quota_units_refunded: number;
  channel_id: string | null;
  upstream_cost_cents: number;
  outputs_json: string;
  poster_url: string | null;
  error_message: string | null;
  reference_count?: number;
  project_id?: string | null;
  flow_mode?: string;
  stack_id?: string | null;
  parent_job_id?: string | null;
  params_json?: string;
  is_favorite?: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface StoredFlowJobParams {
  aspect_ratio?: string;
  seed?: number;
  camera_motion?: string;
  shot_framing?: string;
  start_frame_asset_id?: string | null;
  end_frame_asset_id?: string | null;
  ingredient_asset_ids?: string[];
  with_audio?: boolean;
  billing_unit?: 'per_image' | 'per_second' | 'per_video';
  degraded_fields?: string[];
  upstream_status?: string;
  upstream_stage?: string;
}

export interface StoredOutputItem {
  index: number;
  filename: string;
  type: 'image' | 'video';
  width: number;
  height: number;
  size_bytes: number;
  duration_seconds?: number;
}

export interface PublicJobView {
  id: string;
  task_id: string;
  org_id: string;
  source: 'playground' | 'api';
  model_id: string;
  model_name: string;
  unit_type: 'image' | 'video';
  status: 'queued' | 'processing' | 'succeeded' | 'failed';
  progress: number;
  prompt: string;
  negative_prompt: string;
  resolution: string;
  style: string;
  fps: number | null;
  requested_quantity: number;
  actual_quantity: number;
  unit_adjusted_cents: number;
  discount_bps: number;
  estimated_cost_cents: number;
  frozen_cents: number;
  actual_cost_cents: number;
  refunded_cents: number;
  billing_mode: 'balance' | 'quota';
  billingMode: 'balance' | 'quota';
  with_audio: boolean;
  withAudio: boolean;
  quota_bucket: string | null;
  quotaBucket: string | null;
  quota_units_used: number;
  quota_units_frozen: number;
  quota_units_refunded: number;
  outputs: Array<StoredOutputItem & { url: string; thumb_url: string | null; thumbUrl: string | null }>;
  video_url: string | null;
  poster_url: string | null;
  poster_thumb_url?: string | null;
  error_message: string | null;
  project_id: string | null;
  flow_mode: string;
  stack_id: string | null;
  parent_job_id: string | null;
  is_favorite: boolean;
  params: StoredFlowJobParams;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export function parseStoredFlowParams(raw?: string | null): StoredFlowJobParams {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as StoredFlowJobParams;
    }
  } catch {
    // ignore malformed params_json
  }
  return {};
}

function buildStoredFlowParams(
  params: FlowJobMetaParams,
  extra?: {
    withAudio?: boolean;
    billingUnit?: 'per_image' | 'per_second' | 'per_video';
    degradedFields?: string[];
  }
): StoredFlowJobParams {
  const out: StoredFlowJobParams = {};
  if (params.aspectRatio && params.aspectRatio.trim()) {
    out.aspect_ratio = params.aspectRatio.trim();
  }
  if (typeof params.seed === 'number' && Number.isFinite(params.seed)) {
    out.seed = Math.trunc(params.seed);
  }
  if (params.cameraMotion && params.cameraMotion.trim()) {
    out.camera_motion = params.cameraMotion.trim();
  }
  if (params.shotFraming && params.shotFraming.trim()) {
    out.shot_framing = params.shotFraming.trim();
  }
  const startFrameAssetId = params.firstFrameAssetId ?? params.startFrameAssetId;
  if (startFrameAssetId) {
    out.start_frame_asset_id = startFrameAssetId;
  }
  const endFrameAssetId = params.endFrameAssetId ?? params.lastFrameAssetId;
  if (endFrameAssetId) {
    out.end_frame_asset_id = endFrameAssetId;
  }
  if (Array.isArray(params.ingredientAssetIds) && params.ingredientAssetIds.length > 0) {
    const cleaned = params.ingredientAssetIds.filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0
    );
    if (cleaned.length > 0) {
      out.ingredient_asset_ids = cleaned;
    }
  }
  if (extra?.withAudio !== undefined) {
    out.with_audio = extra.withAudio;
  }
  if (extra?.billingUnit !== undefined) {
    out.billing_unit = extra.billingUnit;
  }
  if (extra?.degradedFields && extra.degradedFields.length > 0) {
    out.degraded_fields = Array.from(new Set(extra.degradedFields));
  }
  return out;
}

function mergeDegradedFieldsIntoParamsJson(
  existingJson: string | null | undefined,
  degradedFields?: string[]
): string {
  const parsed = parseStoredFlowParams(existingJson);
  if (degradedFields && degradedFields.length > 0) {
    const merged = new Set<string>(Array.isArray(parsed.degraded_fields) ? parsed.degraded_fields : []);
    for (const f of degradedFields) {
      if (typeof f === 'string' && f.trim()) merged.add(f.trim());
    }
    parsed.degraded_fields = Array.from(merged);
  }
  return JSON.stringify(parsed);
}

function finalizeSucceededVideoParamsJson(
  existingJson: string | null | undefined,
  degradedFields?: string[]
): string {
  const parsed = parseStoredFlowParams(existingJson);
  if (degradedFields && degradedFields.length > 0) {
    const merged = new Set<string>(Array.isArray(parsed.degraded_fields) ? parsed.degraded_fields : []);
    for (const f of degradedFields) {
      if (typeof f === 'string' && f.trim()) merged.add(f.trim());
    }
    parsed.degraded_fields = Array.from(merged);
  }
  delete parsed.upstream_stage;
  if (parsed.upstream_status !== undefined) {
    parsed.upstream_status = 'completed';
  }
  return JSON.stringify(parsed);
}

function extractFlowHashSignature(params: FlowJobMetaParams): Record<string, unknown> | null {
  const sig: Record<string, unknown> = {};
  if (params.projectId) sig.projectId = params.projectId;
  if (params.flowMode && params.flowMode !== 'standard') sig.flowMode = params.flowMode;
  if (params.parentJobId) sig.parentJobId = params.parentJobId;
  if (params.aspectRatio) sig.aspectRatio = params.aspectRatio;
  if (typeof params.seed === 'number' && Number.isFinite(params.seed)) sig.seed = Math.trunc(params.seed);
  if (params.cameraMotion) sig.cameraMotion = params.cameraMotion;
  if (params.shotFraming) sig.shotFraming = params.shotFraming;
  const startId = params.firstFrameAssetId ?? params.startFrameAssetId;
  if (startId) sig.firstFrameAssetId = startId;
  const endId = params.endFrameAssetId ?? params.lastFrameAssetId;
  if (endId) sig.endFrameAssetId = endId;
  if (params.ingredientAssetIds && params.ingredientAssetIds.length > 0) {
    sig.ingredientAssetIds = params.ingredientAssetIds;
  }
  if (!startId && params.firstFrameDataUrl) {
    sig.firstFrameHash = hashRequestPayload(params.firstFrameDataUrl);
  }
  if (!endId && params.lastFrameDataUrl) {
    sig.lastFrameHash = hashRequestPayload(params.lastFrameDataUrl);
  }
  if (!params.ingredientAssetIds?.length && params.referenceImageDataUrls?.length) {
    sig.refHashes = params.referenceImageDataUrls.map((u) => hashRequestPayload(u));
  }
  return Object.keys(sig).length > 0 ? sig : null;
}

const POSTER_THUMB_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MEDIA_API_POSTER_RE = /^\/api\/media\/([a-zA-Z0-9_-]{4,64})\/([a-zA-Z0-9_-]{1,64}\.[a-z0-9]{2,5})$/i;
const RELATIVE_MEDIA_POSTER_RE = /^([a-zA-Z0-9_-]{4,64})\/([a-zA-Z0-9_-]{1,64}\.[a-z0-9]{2,5})$/i;
const BARE_MEDIA_POSTER_RE = /^[a-zA-Z0-9_-]{1,64}\.[a-z0-9]{2,5}$/i;
const EXTERNAL_OR_DATA_URL_RE = /^(?:https?:\/\/|data:)/i;

function hasThumbablePosterExt(filename: string): boolean {
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx >= 0 ? filename.slice(dotIdx).toLowerCase() : '';
  return POSTER_THUMB_EXTS.has(ext);
}

function resolvePosterUrls(
  config: AppConfig,
  jobId: string,
  rawPosterUrl: string | null
): { posterUrl: string | null; posterThumbUrl: string | null } {
  if (!rawPosterUrl) return { posterUrl: null, posterThumbUrl: null };
  const trimmed = rawPosterUrl.trim();
  if (!trimmed) return { posterUrl: null, posterThumbUrl: null };

  // 1) /api/media/<dir>/<file>(?query)?
  if (trimmed.startsWith('/api/media/')) {
    const [pathPart] = trimmed.split('?');
    const match = MEDIA_API_POSTER_RE.exec(pathPart);
    if (!match) {
      return { posterUrl: trimmed, posterThumbUrl: null };
    }
    const [, mediaDirId, mediaFilename] = match;
    return {
      posterUrl: trimmed,
      posterThumbUrl: hasThumbablePosterExt(mediaFilename)
        ? buildSignedMediaUrls(config, mediaDirId, mediaFilename, 480).thumbUrl
        : null,
    };
  }

  // 4) External http(s):// or data: URLs — preserve verbatim for poster_url, null for poster_thumb_url
  if (EXTERNAL_OR_DATA_URL_RE.test(trimmed)) {
    return { posterUrl: trimmed, posterThumbUrl: null };
  }

  const cleanPath = trimmed.split('?')[0];

  // 2) Relative <dir>/<file> — sign directly with (dir, file), never double-prefix jobId
  const relMatch = RELATIVE_MEDIA_POSTER_RE.exec(cleanPath);
  if (relMatch) {
    const [, dirId, filename] = relMatch;
    const signed = buildSignedMediaUrls(config, dirId, filename, 480);
    return {
      posterUrl: signed.url,
      posterThumbUrl: hasThumbablePosterExt(filename) ? signed.thumbUrl : null,
    };
  }

  // 3) Bare <file> — sign with (jobId, file)
  if (BARE_MEDIA_POSTER_RE.test(cleanPath)) {
    const signed = buildSignedMediaUrls(config, jobId, cleanPath, 480);
    return {
      posterUrl: signed.url,
      posterThumbUrl: hasThumbablePosterExt(cleanPath) ? signed.thumbUrl : null,
    };
  }

  // Anything else — never wrap malformed input into /api/media/
  return { posterUrl: null, posterThumbUrl: null };
}

export function buildSignedMediaUrl(config: AppConfig, jobId: string, filename: string): string {
  return buildSignedMediaUrls(config, jobId, filename).url;
}

export function formatJobRow(row: JobRow, config: AppConfig): PublicJobView {
  let rawOutputs: StoredOutputItem[] = [];
  try {
    rawOutputs = JSON.parse(row.outputs_json) as StoredOutputItem[];
  } catch {
    rawOutputs = [];
  }

  const outputs = rawOutputs.map((item) => {
    const signed = buildSignedMediaUrls(config, row.id, item.filename);
    const thumbUrl = item.type === 'image' ? signed.thumbUrl : null;
    return {
      ...item,
      url: signed.url,
      thumb_url: thumbUrl,
      thumbUrl,
    };
  });

  const videoItem = outputs.find((o) => o.type === 'video');
  const { posterUrl, posterThumbUrl } = resolvePosterUrls(config, row.id, row.poster_url);

  const billingMode = row.billing_mode === 'quota' ? 'quota' : 'balance';

  return {
    id: row.id,
    task_id: row.id,
    org_id: row.org_id,
    source: row.source,
    model_id: row.model_id,
    model_name: row.model_name,
    unit_type: row.unit_type,
    status: row.status,
    progress: row.progress,
    prompt: row.prompt,
    negative_prompt: row.negative_prompt,
    resolution: row.resolution,
    style: row.style,
    fps: row.fps,
    requested_quantity: row.requested_quantity,
    actual_quantity: row.actual_quantity,
    unit_adjusted_cents: row.unit_adjusted_cents,
    discount_bps: row.discount_bps,
    estimated_cost_cents: row.estimated_cost_cents,
    frozen_cents: row.frozen_cents,
    actual_cost_cents: row.actual_cost_cents,
    refunded_cents: row.refunded_cents,
    billing_mode: billingMode,
    billingMode,
    with_audio: row.unit_type === 'video' ? row.with_audio !== 0 : false,
    withAudio: row.unit_type === 'video' ? row.with_audio !== 0 : false,
    quota_bucket: row.quota_bucket ?? null,
    quotaBucket: row.quota_bucket ?? null,
    quota_units_used: row.quota_units_used ?? 0,
    quota_units_frozen: row.quota_units_frozen ?? 0,
    quota_units_refunded: row.quota_units_refunded ?? 0,
    outputs,
    video_url: videoItem?.url ?? null,
    poster_url: posterUrl,
    poster_thumb_url: posterThumbUrl,
    error_message: row.error_message,
    project_id: row.project_id ?? null,
    flow_mode: row.flow_mode || 'standard',
    stack_id: row.stack_id ?? null,
    parent_job_id: row.parent_job_id ?? null,
    is_favorite: Boolean(row.is_favorite),
    params: parseStoredFlowParams(row.params_json),
    created_at: row.created_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface FlowJobMetaParams {
  projectId?: string | null;
  flowMode?: string;
  stackId?: string | null;
  parentJobId?: string | null;
  aspectRatio?: string;
  seed?: number;
  cameraMotion?: string;
  shotFraming?: string;
  firstFrameAssetId?: string | null;
  startFrameAssetId?: string | null;
  endFrameAssetId?: string | null;
  lastFrameAssetId?: string | null;
  ingredientAssetIds?: string[];
  firstFrameDataUrl?: string;
  lastFrameDataUrl?: string;
  referenceImageDataUrls?: string[];
  referenceImageDescriptions?: string[];
}

interface AsyncVideoFlowContext {
  aspectRatio?: string;
  seed?: number;
  cameraMotion?: string;
  shotFraming?: string;
  withAudio?: boolean;
  firstFrameDataUrl?: string;
  lastFrameDataUrl?: string;
  referenceImageDataUrls?: string[];
  referenceImageDescriptions?: string[];
}

export interface ImageJobParams extends FlowJobMetaParams {
  orgId: string;
  userId: string | null;
  apiKeyId: string | null;
  actorEmail: string;
  source: 'playground' | 'api';
  modelId: string;
  prompt: string;
  negativePrompt: string;
  resolution?: string;
  n: number;
  style: string;
  idempotencyKey: string | null;
  idempotencyScope: string;
  ipAddress: string;
  userAgent: string;
}

export interface VideoJobParams extends FlowJobMetaParams {
  orgId: string;
  userId: string | null;
  apiKeyId: string | null;
  actorEmail: string;
  source: 'playground' | 'api';
  modelId: string;
  prompt: string;
  negativePrompt: string;
  resolution?: string;
  durationSeconds: number;
  withAudio?: boolean;
  fps: number;
  style: string;
  idempotencyKey: string | null;
  idempotencyScope: string;
  ipAddress: string;
  userAgent: string;
}

export interface JobExecutionResult {
  job: PublicJobView;
  balanceCents: number;
  frozenCents: number;
  imageQuotaRemaining: number;
  videoSecondsRemaining: number;
  videoSecondsFrozen: number;
  fromCache: boolean;
  degradedFields?: string[];
}

export class JobRunner {
  private readonly db: DatabaseSync;
  private readonly config: AppConfig;
  private readonly transport?: UpstreamHttpTransport;
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(db: DatabaseSync, config: AppConfig, transport?: UpstreamHttpTransport) {
    this.db = db;
    this.config = config;
    this.transport = transport;
  }

  shutdown(): void {
    this.closed = true;
    for (const t of this.activeTimers) {
      clearTimeout(t);
    }
    this.activeTimers.clear();
    drainBackgroundCompressQueueForShutdown();
  }

  private scheduleTimer(fn: () => void, delayMs: number): void {
    if (this.closed) return;
    const t = setTimeout(() => {
      this.activeTimers.delete(t);
      if (!this.closed) fn();
    }, delayMs);
    t.unref();
    this.activeTimers.add(t);
  }

  /**
   * 同步图像生成：双轨原子防双花（资源包图片张数额度优先 -> 钱包分余额兜底）+ Idempotency-Key 并发幂等
   */
  async executeImageGeneration(params: ImageJobParams): Promise<JobExecutionResult> {
    const flowSig = extractFlowHashSignature(params);
    const requestHash = hashRequestPayload({
      modelId: params.modelId,
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      resolution: params.resolution ?? null,
      n: params.n,
      style: params.style,
      ...(flowSig ? { flow: flowSig } : {}),
    });
    const projectId = params.projectId ?? null;
    const flowMode = params.flowMode?.trim() || 'standard';
    const stackId = params.stackId ?? null;
    const parentJobId = params.parentJobId ?? null;
    const initialParamsJson = JSON.stringify(buildStoredFlowParams(params));

    for (let attempt = 0; attempt < 60; attempt++) {
      const outcome = runImmediateTransaction(this.db, () => {
        if (params.idempotencyKey) {
          const existing = queryOne<IdempotencyRecord>(
            this.db,
            'SELECT * FROM idempotency_keys WHERE scope_key = ? AND idem_key = ?',
            params.idempotencyScope,
            params.idempotencyKey
          );
          if (existing) {
            if (existing.request_hash !== requestHash) {
              throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key 已被用于不同的请求参数');
            }
            if (existing.status === 'completed' && existing.response_body) {
              return { kind: 'cached' as const, body: JSON.parse(existing.response_body) };
            }
            return { kind: 'wait' as const };
          }
        }

        const model = resolveModelByIdOrAlias(this.db, params.modelId, { activeOnly: true });
        if (!model) {
          throw new AppError(404, 'MODEL_NOT_FOUND', `模型 ${params.modelId} 不存在或已下架`);
        }
        if (model.unit_type !== 'image') {
          throw new AppError(400, 'MODEL_TYPE_MISMATCH', `模型 ${model.id} 为视频模型，请调用视频生成接口`);
        }

        const org = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', params.orgId);
        if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');
        if (org.status !== 'active') throw new AppError(403, 'ORG_SUSPENDED', '机构账户已被停用');

        const resolution = params.resolution || model.default_resolution;
        const quote = calculatePriceQuote(model, resolution, params.n, org.discount_bps);
        const now = new Date().toISOString();

        // 双轨防倒挂原子扣费：优先从包含该模型的最窄作用域额度桶扣减 -> 兼容历史无桶额度 -> 钱包分余额兜底
        let billingMode: 'quota' | 'balance' = 'balance';
        let quotaUsed = 0;
        let usedQuotaBucket: string | null = null;
        let balanceChargedCents = 0;

        const matchedBucket = findBestMatchingBucket(
          this.db,
          params.orgId,
          'image',
          model.id,
          quote.requiredQuotaUnits
        );

        if (matchedBucket) {
          const bktDeduct = execute(
            this.db,
            `UPDATE org_quota_buckets
             SET remaining = remaining - ?, updated_at = ?
             WHERE id = ? AND remaining >= ?`,
            quote.requiredQuotaUnits,
            now,
            matchedBucket.row.id,
            quote.requiredQuotaUnits
          );
          if (bktDeduct.changes !== 1) {
            throw new AppError(409, 'QUOTA_CONFLICT', '额度桶并发扣减冲突，请重试');
          }
          execute(
            this.db,
            `UPDATE organizations
             SET image_quota_remaining = MAX(0, image_quota_remaining - ?), updated_at = ?
             WHERE id = ?`,
            quote.requiredQuotaUnits,
            now,
            params.orgId
          );
          billingMode = 'quota';
          usedQuotaBucket = matchedBucket.row.bucket_key;
          quotaUsed = quote.requiredQuotaUnits;
          balanceChargedCents = 0;
        } else {
          // 仅允许扣减未归属任何受限桶的历史兼容额度，严禁跨档挪用低价模型受限桶！
          const unbucketedImg = getOrgUnbucketedQuota(this.db, params.orgId, 'image', org.image_quota_remaining);
          const legacyDeduct =
            unbucketedImg >= quote.requiredQuotaUnits
              ? execute(
                  this.db,
                  `UPDATE organizations
                   SET image_quota_remaining = image_quota_remaining - ?, updated_at = ?
                   WHERE id = ? AND status = 'active' AND image_quota_remaining >= ?`,
                  quote.requiredQuotaUnits,
                  now,
                  params.orgId,
                  quote.requiredQuotaUnits
                )
              : { changes: 0 };

          if (legacyDeduct.changes === 1) {
            billingMode = 'quota';
            usedQuotaBucket = null;
            quotaUsed = quote.requiredQuotaUnits;
            balanceChargedCents = 0;
          } else {
            // 余额轨道：检查 API Key 月限额 + 原子条件扣减余额
            reserveApiKeyMonthlyBudgetTx(this.db, params.apiKeyId, quote.totalCents);
            const debited = execute(
              this.db,
              `UPDATE organizations
               SET balance_cents = balance_cents - ?, updated_at = ?
               WHERE id = ? AND status = 'active' AND balance_cents >= ?`,
              quote.totalCents,
              now,
              params.orgId,
              quote.totalCents
            );
            if (debited.changes !== 1) {
              throw new AppError(
                402,
                'INSUFFICIENT_BALANCE',
                `适用于模型「${model.name}」的生图额度与可用积分均不足，本次生成需 ${quote.requiredQuotaUnits} 张适用额度或 ${quote.totalCents} 积分（当前可用 ${org.balance_cents} 积分），请通过兑换码补充积分`
              );
            }
            billingMode = 'balance';
            balanceChargedCents = quote.totalCents;
          }
        }

        const updatedOrg = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', params.orgId)!;
        const jobId = generateId('job');
        const refCount = params.referenceImageDataUrls?.length ?? params.ingredientAssetIds?.length ?? 0;

        execute(
          this.db,
          `INSERT INTO jobs (
            id, org_id, user_id, api_key_id, source, model_id, model_name, unit_type,
            status, progress, prompt, negative_prompt, resolution, style, fps,
            requested_quantity, actual_quantity, unit_adjusted_cents, discount_bps,
            estimated_cost_cents, frozen_cents, actual_cost_cents, refunded_cents,
            billing_mode, with_audio, quota_bucket, quota_units_used, quota_units_frozen, quota_units_refunded,
            reference_count, outputs_json, project_id, flow_mode, stack_id, parent_job_id, params_json, created_at, started_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'image', 'processing', 20, ?, ?, ?, ?, NULL, ?, 0, ?, ?, ?, 0, ?, 0, ?, 0, ?, ?, 0, 0, ?, '[]', ?, ?, ?, ?, ?, ?, ?)`,
          jobId,
          params.orgId,
          params.userId,
          params.apiKeyId,
          params.source,
          model.id,
          model.name,
          params.prompt,
          params.negativePrompt,
          quote.resolution,
          params.style,
          quote.quantity,
          quote.unitAdjustedCents,
          quote.discountBps,
          billingMode === 'quota' ? 0 : quote.totalCents,
          balanceChargedCents,
          billingMode,
          usedQuotaBucket,
          quotaUsed,
          refCount,
          projectId,
          flowMode,
          stackId,
          parentJobId,
          initialParamsJson,
          now,
          now
        );

        if (billingMode === 'quota') {
          const bucketSuffix = usedQuotaBucket ? ` · ${getBucketLabel(usedQuotaBucket)}` : '';
          execute(
            this.db,
            `INSERT INTO ledger_entries (
              id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
              quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'quota_image_charge', 'quota', 0, 0, 0, ?, 'image', ?, ?, 'job', ?, ?, ?)`,
            generateId('led'),
            params.orgId,
            -quotaUsed,
            updatedOrg.balance_cents,
            updatedOrg.frozen_cents,
            jobId,
            `图像生成资源包额度抵扣：${model.name} (${quote.resolution}) × ${quote.quantity} 张（消耗 ${quotaUsed} 标准张${bucketSuffix}）`,
            now
          );
        } else {
          execute(
            this.db,
            `INSERT INTO ledger_entries (
              id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
              quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'image_charge', 'balance', ?, 0, ?, 0, '', ?, ?, 'job', ?, ?, ?)`,
            generateId('led'),
            params.orgId,
            -balanceChargedCents,
            balanceChargedCents,
            updatedOrg.balance_cents,
            updatedOrg.frozen_cents,
            jobId,
            `图像生成按张计费：${model.name} (${quote.resolution}) × ${quote.quantity} 张`,
            now
          );
        }

        if (params.idempotencyKey) {
          execute(
            this.db,
            `INSERT INTO idempotency_keys (scope_key, idem_key, request_hash, status, created_at, updated_at)
             VALUES (?, ?, ?, 'in_progress', ?, ?)`,
            params.idempotencyScope,
            params.idempotencyKey,
            requestHash,
            now,
            now
          );
        }

        return {
          kind: 'execute' as const,
          jobId,
          model,
          quote,
          billingMode,
          quotaBucket: usedQuotaBucket,
          quotaUsed,
          balanceChargedCents,
          orgSnapshot: updatedOrg,
          monthKey: currentMonthKey(),
        };
      });

      if (outcome.kind === 'cached') {
        const cached = outcome.body as Omit<JobExecutionResult, 'fromCache'>;
        return { ...cached, fromCache: true };
      }

      if (outcome.kind === 'wait') {
        await sleep(30);
        continue;
      }

      // 执行上游渠道推理或内置渲染（数据库锁外执行）
      try {
        const gen = await runImageProvider(
          this.config,
          {
            jobId: outcome.jobId,
            model: outcome.model,
            prompt: params.prompt,
            negativePrompt: params.negativePrompt,
            resolution: outcome.quote.resolution,
            style: params.style,
            count: outcome.quote.quantity,
            aspectRatio: params.aspectRatio,
            seed: params.seed,
            cameraMotion: params.cameraMotion,
            shotFraming: params.shotFraming,
            firstFrameDataUrl: params.firstFrameDataUrl,
            lastFrameDataUrl: params.lastFrameDataUrl,
            referenceImageDataUrls: params.referenceImageDataUrls,
            referenceImageDescriptions: params.referenceImageDescriptions,
          },
          { db: this.db, transport: this.transport }
        );

        const storedOutputs: StoredOutputItem[] = gen.artifacts.map((a) => ({
          index: a.index,
          filename: a.filename,
          type: 'image',
          width: a.width,
          height: a.height,
          size_bytes: a.sizeBytes,
        }));

        const completedAt = new Date().toISOString();
        const mergedParamsJson = mergeDegradedFieldsIntoParamsJson(initialParamsJson, gen.degradedFields);
        const finalJob = runImmediateTransaction(this.db, () => {
          execute(
            this.db,
            `UPDATE jobs
             SET status = 'succeeded', progress = 100, actual_quantity = ?,
                 channel_id = ?, upstream_cost_cents = ?,
                 outputs_json = ?, poster_url = ?, params_json = ?, completed_at = ?
             WHERE id = ?`,
            storedOutputs.length,
            gen.usedChannelId,
            gen.upstreamCostCents,
            JSON.stringify(storedOutputs),
            storedOutputs[0]?.filename ?? null,
            mergedParamsJson,
            completedAt,
            outcome.jobId
          );

          execute(
            this.db,
            'UPDATE models SET sales_count = sales_count + ?, updated_at = ? WHERE id = ?',
            storedOutputs.length,
            completedAt,
            outcome.model.id
          );

          const row = queryOne<JobRow>(this.db, 'SELECT * FROM jobs WHERE id = ?', outcome.jobId)!;
          const view = formatJobRow(row, this.config);

          if (params.idempotencyKey) {
            const payload: Omit<JobExecutionResult, 'fromCache'> = {
              job: view,
              balanceCents: outcome.orgSnapshot.balance_cents,
              frozenCents: outcome.orgSnapshot.frozen_cents,
              imageQuotaRemaining: outcome.orgSnapshot.image_quota_remaining,
              videoSecondsRemaining: outcome.orgSnapshot.video_seconds_remaining,
              videoSecondsFrozen: outcome.orgSnapshot.video_seconds_frozen,
              ...(gen.degradedFields && gen.degradedFields.length > 0
                ? { degradedFields: gen.degradedFields }
                : {}),
            };
            execute(
              this.db,
              `UPDATE idempotency_keys
               SET status = 'completed', response_status = 200, response_body = ?, updated_at = ?
               WHERE scope_key = ? AND idem_key = ?`,
              JSON.stringify(payload),
              completedAt,
              params.idempotencyScope,
              params.idempotencyKey
            );
          }

          return view;
        });

        recordAuditLog(this.db, {
          orgId: params.orgId,
          userId: params.userId,
          actorEmail: params.actorEmail,
          actorType: params.source === 'api' ? 'api_key' : 'user',
          action: 'job.image.succeeded',
          resourceType: 'job',
          resourceId: finalJob.id,
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
          metadata: {
            model_id: outcome.model.id,
            resolution: outcome.quote.resolution,
            n: outcome.quote.quantity,
            billing_mode: outcome.billingMode,
            cost_cents: outcome.balanceChargedCents,
            quota_units_used: outcome.quotaUsed,
          },
        });

        dispatchOrgWebhooksAsync(this.db, this.config, params.orgId, 'job.succeeded', {
          job_id: finalJob.id,
          unit_type: 'image',
          model_id: finalJob.model_id,
          billing_mode: finalJob.billing_mode,
          actual_cost_cents: finalJob.actual_cost_cents,
          quota_units_used: finalJob.quota_units_used,
          outputs: finalJob.outputs,
        });

        return {
          job: finalJob,
          balanceCents: outcome.orgSnapshot.balance_cents,
          frozenCents: outcome.orgSnapshot.frozen_cents,
          imageQuotaRemaining: outcome.orgSnapshot.image_quota_remaining,
          videoSecondsRemaining: outcome.orgSnapshot.video_seconds_remaining,
          videoSecondsFrozen: outcome.orgSnapshot.video_seconds_frozen,
          fromCache: false,
          ...(gen.degradedFields && gen.degradedFields.length > 0
            ? { degradedFields: gen.degradedFields }
            : {}),
        };
      } catch (genErr) {
        // 推理失败：原子全额退还已扣资源包额度或余额，并清理进行中的幂等记录
        const safeErrMsg =
          genErr instanceof AppError ? genErr.message : '图像推理失败，已自动全额退还本次费用';
        const failedAt = new Date().toISOString();

        runImmediateTransaction(this.db, () => {
          if (outcome.billingMode === 'quota') {
            if (outcome.quotaBucket) {
              execute(
                this.db,
                `UPDATE org_quota_buckets
                 SET remaining = remaining + ?, updated_at = ?
                 WHERE org_id = ? AND bucket_key = ?`,
                outcome.quotaUsed,
                failedAt,
                params.orgId,
                outcome.quotaBucket
              );
            }
            execute(
              this.db,
              'UPDATE organizations SET image_quota_remaining = image_quota_remaining + ?, updated_at = ? WHERE id = ?',
              outcome.quotaUsed,
              failedAt,
              params.orgId
            );
            const refundedOrg = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', params.orgId)!;
            execute(
              this.db,
              `UPDATE jobs
               SET status = 'failed', progress = 100, quota_units_used = 0,
                   quota_units_refunded = ?, error_message = ?, completed_at = ?
               WHERE id = ?`,
              outcome.quotaUsed,
              safeErrMsg.slice(0, 300),
              failedAt,
              outcome.jobId
            );
            execute(
              this.db,
              `INSERT INTO ledger_entries (
                id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
                quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
              ) VALUES (?, ?, 'quota_image_refund', 'quota', 0, 0, 0, ?, 'image', ?, ?, 'job', ?, ?, ?)`,
              generateId('led'),
              params.orgId,
              outcome.quotaUsed,
              refundedOrg.balance_cents,
              refundedOrg.frozen_cents,
              outcome.jobId,
              `图像生成失败全额退回资源包额度：${outcome.model.name}（+${outcome.quotaUsed} 张）`,
              failedAt
            );
          } else {
            execute(
              this.db,
              'UPDATE organizations SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?',
              outcome.balanceChargedCents,
              failedAt,
              params.orgId
            );
            refundApiKeyMonthlyBudgetTx(this.db, params.apiKeyId, outcome.balanceChargedCents, outcome.monthKey);
            const refundedOrg = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', params.orgId)!;

            execute(
              this.db,
              `UPDATE jobs
               SET status = 'failed', progress = 100, actual_cost_cents = 0,
                   refunded_cents = ?, error_message = ?, completed_at = ?
               WHERE id = ?`,
              outcome.balanceChargedCents,
              safeErrMsg.slice(0, 300),
              failedAt,
              outcome.jobId
            );

            execute(
              this.db,
              `INSERT INTO ledger_entries (
                id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
                quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
              ) VALUES (?, ?, 'image_refund', 'balance', ?, 0, 0, 0, '', ?, ?, 'job', ?, ?, ?)`,
              generateId('led'),
              params.orgId,
              outcome.balanceChargedCents,
              refundedOrg.balance_cents,
              refundedOrg.frozen_cents,
              outcome.jobId,
              `图像生成失败自动全额退费：${outcome.model.name}`,
              failedAt
            );
          }

          if (params.idempotencyKey) {
            execute(
              this.db,
              'DELETE FROM idempotency_keys WHERE scope_key = ? AND idem_key = ?',
              params.idempotencyScope,
              params.idempotencyKey
            );
          }
        });

        throw genErr;
      }
    }

    throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', '相同 Idempotency-Key 的请求正在处理中，请稍后重试');
  }

  /**
   * 异步视频生成：双轨原子冻结（视频时长包秒数优先 -> 钱包分余额兜底），完成后精确按实际出片秒数结算并退差额
   */
  enqueueVideoGeneration(params: VideoJobParams): JobExecutionResult {
    const withAudio = params.withAudio !== undefined ? Boolean(params.withAudio) : true;
    const flowSig = extractFlowHashSignature(params);
    const requestHash = hashRequestPayload({
      modelId: params.modelId,
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      resolution: params.resolution ?? null,
      durationSeconds: params.durationSeconds,
      withAudio,
      fps: params.fps,
      style: params.style,
      ...(flowSig ? { flow: flowSig } : {}),
    });
    const projectId = params.projectId ?? null;
    const flowMode = params.flowMode?.trim() || 'standard';
    const stackId = params.stackId ?? null;
    const parentJobId = params.parentJobId ?? null;

    const result = runImmediateTransaction(this.db, () => {
      if (params.idempotencyKey) {
        const existing = queryOne<IdempotencyRecord>(
          this.db,
          'SELECT * FROM idempotency_keys WHERE scope_key = ? AND idem_key = ?',
          params.idempotencyScope,
          params.idempotencyKey
        );
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key 已被用于不同的请求参数');
          }
          if (existing.status === 'completed' && existing.response_body) {
            return {
              ...(JSON.parse(existing.response_body) as Omit<JobExecutionResult, 'fromCache'>),
              fromCache: true,
              shouldSchedule: false,
              model: null as ModelRow | null,
              monthKey: currentMonthKey(),
            };
          }
        }
      }

      const model = resolveModelByIdOrAlias(this.db, params.modelId, { activeOnly: true });
      if (!model) {
        throw new AppError(404, 'MODEL_NOT_FOUND', `模型 ${params.modelId} 不存在或已下架`);
      }
      if (model.unit_type !== 'video') {
        throw new AppError(400, 'MODEL_TYPE_MISMATCH', `模型 ${model.id} 为图像模型，请调用图像生成接口`);
      }

      const org = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', params.orgId);
      if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');
      if (org.status !== 'active') throw new AppError(403, 'ORG_SUSPENDED', '机构账户已被停用');

      const resolution = params.resolution || model.default_resolution;
      const quote = calculatePriceQuote(model, resolution, params.durationSeconds, org.discount_bps, withAudio);
      const initialParamsJson = JSON.stringify(
        buildStoredFlowParams(params, { withAudio, billingUnit: quote.billingUnit })
      );
      const now = new Date().toISOString();

      let billingMode: 'quota' | 'balance' = 'balance';
      let frozenCents = 0;
      let frozenQuotaSeconds = 0;
      let usedQuotaBucket: string | null = null;

      // 双轨防倒挂原子冻结：优先冻结包含该模型的最窄作用域视频额度桶 -> 兼容历史无桶额度 -> 钱包分余额兜底
      const matchedBucket = findBestMatchingBucket(
        this.db,
        params.orgId,
        'video',
        model.id,
        quote.requiredQuotaUnits
      );

      if (matchedBucket) {
        const bktFreeze = execute(
          this.db,
          `UPDATE org_quota_buckets
           SET remaining = remaining - ?, frozen = frozen + ?, updated_at = ?
           WHERE id = ? AND remaining >= ?`,
          quote.requiredQuotaUnits,
          quote.requiredQuotaUnits,
          now,
          matchedBucket.row.id,
          quote.requiredQuotaUnits
        );
        if (bktFreeze.changes !== 1) {
          throw new AppError(409, 'QUOTA_CONFLICT', '视频额度桶并发冻结冲突，请重试');
        }
        execute(
          this.db,
          `UPDATE organizations
           SET video_seconds_remaining = MAX(0, video_seconds_remaining - ?),
               video_seconds_frozen = video_seconds_frozen + ?,
               updated_at = ?
           WHERE id = ?`,
          quote.requiredQuotaUnits,
          quote.requiredQuotaUnits,
          now,
          params.orgId
        );
        billingMode = 'quota';
        usedQuotaBucket = matchedBucket.row.bucket_key;
        frozenQuotaSeconds = quote.requiredQuotaUnits;
        frozenCents = 0;
      } else {
        const unbucketedVid = getOrgUnbucketedQuota(this.db, params.orgId, 'video', org.video_seconds_remaining);
        const legacyFreeze =
          unbucketedVid >= quote.requiredQuotaUnits
            ? execute(
                this.db,
                `UPDATE organizations
                 SET video_seconds_remaining = video_seconds_remaining - ?,
                     video_seconds_frozen = video_seconds_frozen + ?,
                     updated_at = ?
                 WHERE id = ? AND status = 'active' AND video_seconds_remaining >= ?`,
                quote.requiredQuotaUnits,
                quote.requiredQuotaUnits,
                now,
                params.orgId,
                quote.requiredQuotaUnits
              )
            : { changes: 0 };

        if (legacyFreeze.changes === 1) {
          billingMode = 'quota';
          usedQuotaBucket = null;
          frozenQuotaSeconds = quote.requiredQuotaUnits;
          frozenCents = 0;
        } else {
          reserveApiKeyMonthlyBudgetTx(this.db, params.apiKeyId, quote.totalCents);
          const frozen = execute(
            this.db,
            `UPDATE organizations
             SET balance_cents = balance_cents - ?, frozen_cents = frozen_cents + ?, updated_at = ?
             WHERE id = ? AND status = 'active' AND balance_cents >= ?`,
            quote.totalCents,
            quote.totalCents,
            now,
            params.orgId,
            quote.totalCents
          );
          if (frozen.changes !== 1) {
            throw new AppError(
              402,
              'INSUFFICIENT_BALANCE',
              `适用于模型「${model.name}」的视频时长额度与可用积分均不足，本次任务需冻结 ${quote.requiredQuotaUnits} 秒适用额度或 ${quote.totalCents} 积分（当前可用 ${org.balance_cents} 积分），请通过兑换码补充积分`
            );
          }
          billingMode = 'balance';
          frozenCents = quote.totalCents;
        }
      }

      const updatedOrg = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', params.orgId)!;
      const jobId = generateId('job');

      execute(
        this.db,
        `INSERT INTO jobs (
          id, org_id, user_id, api_key_id, source, model_id, model_name, unit_type,
          status, progress, prompt, negative_prompt, resolution, style, fps,
          requested_quantity, actual_quantity, unit_adjusted_cents, discount_bps,
          estimated_cost_cents, frozen_cents, actual_cost_cents, refunded_cents,
          billing_mode, with_audio, quota_bucket, quota_units_used, quota_units_frozen, quota_units_refunded,
          outputs_json, project_id, flow_mode, stack_id, parent_job_id, params_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'video', 'queued', 5, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, ?, 0, '[]', ?, ?, ?, ?, ?, ?)`,
        jobId,
        params.orgId,
        params.userId,
        params.apiKeyId,
        params.source,
        model.id,
        model.name,
        params.prompt,
        params.negativePrompt,
        quote.resolution,
        params.style,
        params.fps,
        quote.quantity,
        quote.unitAdjustedCents,
        quote.discountBps,
        billingMode === 'quota' ? 0 : quote.totalCents,
        frozenCents,
        billingMode,
        withAudio ? 1 : 0,
        usedQuotaBucket,
        frozenQuotaSeconds,
        projectId,
        flowMode,
        stackId,
        parentJobId,
        initialParamsJson,
        now
      );

      if (billingMode === 'quota') {
        const bucketSuffix = usedQuotaBucket ? ` · ${getBucketLabel(usedQuotaBucket)}` : '';
        execute(
          this.db,
          `INSERT INTO ledger_entries (
            id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
            quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
          ) VALUES (?, ?, 'quota_video_freeze', 'quota', 0, 0, 0, ?, 'video_second', ?, ?, 'job', ?, ?, ?)`,
          generateId('led'),
          params.orgId,
          -frozenQuotaSeconds,
          updatedOrg.balance_cents,
          updatedOrg.frozen_cents,
          jobId,
          `视频生成资源包额度预冻结：${model.name} (${quote.resolution}/${withAudio ? '含音频' : '静音'}) × ${quote.quantity} 秒（冻结 ${frozenQuotaSeconds} 标准秒${bucketSuffix}）`,
          now
        );
      } else {
        const freezeDesc =
          quote.billingUnit === 'per_video'
            ? `视频生成下单预冻结：${model.name} (${quote.resolution} · ${quote.quantity} 秒 / 按条)`
            : `视频生成下单预冻结：${model.name} (${quote.resolution}/${withAudio ? '含音频' : '静音'}) × ${quote.quantity} 秒`;
        execute(
          this.db,
          `INSERT INTO ledger_entries (
            id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
            quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
          ) VALUES (?, ?, 'video_freeze', 'balance', ?, ?, 0, 0, '', ?, ?, 'job', ?, ?, ?)`,
          generateId('led'),
          params.orgId,
          -frozenCents,
          frozenCents,
          updatedOrg.balance_cents,
          updatedOrg.frozen_cents,
          jobId,
          freezeDesc,
          now
        );
      }

      const jobRow = queryOne<JobRow>(this.db, 'SELECT * FROM jobs WHERE id = ?', jobId)!;
      const view = formatJobRow(jobRow, this.config);

      const cachedPayload: Omit<JobExecutionResult, 'fromCache'> = {
        job: view,
        balanceCents: updatedOrg.balance_cents,
        frozenCents: updatedOrg.frozen_cents,
        imageQuotaRemaining: updatedOrg.image_quota_remaining,
        videoSecondsRemaining: updatedOrg.video_seconds_remaining,
        videoSecondsFrozen: updatedOrg.video_seconds_frozen,
      };

      if (params.idempotencyKey) {
        execute(
          this.db,
          `INSERT INTO idempotency_keys (
            scope_key, idem_key, request_hash, status, response_status, response_body, created_at, updated_at
          ) VALUES (?, ?, ?, 'completed', 202, ?, ?, ?)`,
          params.idempotencyScope,
          params.idempotencyKey,
          requestHash,
          JSON.stringify(cachedPayload),
          now,
          now
        );
      }

      return {
        ...cachedPayload,
        fromCache: false,
        shouldSchedule: true,
        model,
        monthKey: currentMonthKey(),
      };
    });

    if (result.shouldSchedule && result.model) {
      recordAuditLog(this.db, {
        orgId: params.orgId,
        userId: params.userId,
        actorEmail: params.actorEmail,
        actorType: params.source === 'api' ? 'api_key' : 'user',
        action: 'job.video.queued',
        resourceType: 'job',
        resourceId: result.job.id,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        metadata: {
          model_id: result.model.id,
          resolution: result.job.resolution,
          duration_seconds: params.durationSeconds,
          billing_mode: result.job.billing_mode,
          frozen_cents: result.job.frozen_cents,
          quota_units_frozen: result.job.quota_units_frozen,
        },
      });

      const flowContext: AsyncVideoFlowContext = {
        aspectRatio: params.aspectRatio,
        seed: params.seed,
        cameraMotion: params.cameraMotion,
        shotFraming: params.shotFraming,
        withAudio: flowMode !== 'standard' || params.withAudio === false ? withAudio : undefined,
        firstFrameDataUrl: params.firstFrameDataUrl,
        lastFrameDataUrl: params.lastFrameDataUrl,
        referenceImageDataUrls: params.referenceImageDataUrls,
        referenceImageDescriptions: params.referenceImageDescriptions,
      };
      this.startAsyncVideoPipeline(result.job.id, result.model, result.monthKey, flowContext);
    }

    return {
      job: result.job,
      balanceCents: result.balanceCents,
      frozenCents: result.frozenCents,
      imageQuotaRemaining: result.imageQuotaRemaining,
      videoSecondsRemaining: result.videoSecondsRemaining,
      videoSecondsFrozen: result.videoSecondsFrozen,
      fromCache: result.fromCache,
    };
  }

  private startAsyncVideoPipeline(
    jobId: string,
    model: ModelRow,
    monthKey: string,
    flowContext?: AsyncVideoFlowContext
  ): void {
    const stepDelay = Math.max(50, this.config.videoJobStepDelayMs);
    const hasUpstreamChannel = Boolean(model.channel_id);
    const isTestEnv = this.config.nodeEnv === 'test' || process.env.NODE_ENV === 'test';
    const initialDelay = hasUpstreamChannel && !isTestEnv ? Math.min(stepDelay, 15) : stepDelay;

    this.scheduleTimer(() => {
      if (this.closed) return;
      try {
        execute(
          this.db,
          `UPDATE jobs SET status = 'processing', progress = ?, started_at = ?
           WHERE id = ? AND status = 'queued'`,
          hasUpstreamChannel ? 8 : 35,
          new Date().toISOString(),
          jobId
        );
      } catch {
        return;
      }

      // 绑定真实上游渠道时立即启动异步长轮询，通过 onProgress 实时回写上游渲染进度（支持最长 15 分钟）
      if (hasUpstreamChannel) {
        void this.completeVideoJob(jobId, model, monthKey, flowContext);
        return;
      }

      this.scheduleTimer(() => {
        if (this.closed) return;
        try {
          execute(
            this.db,
            `UPDATE jobs SET progress = 75 WHERE id = ? AND status = 'processing'`,
            jobId
          );
        } catch {
          return;
        }

        this.scheduleTimer(() => {
          void this.completeVideoJob(jobId, model, monthKey, flowContext);
        }, stepDelay);
      }, stepDelay);
    }, initialDelay);
  }

  private async completeVideoJob(
    jobId: string,
    model: ModelRow,
    monthKey: string,
    flowContext?: AsyncVideoFlowContext
  ): Promise<void> {
    if (this.closed) return;
    const jobRow = queryOne<JobRow>(this.db, 'SELECT * FROM jobs WHERE id = ?', jobId);
    if (!jobRow || (jobRow.status !== 'queued' && jobRow.status !== 'processing')) {
      return;
    }

    const storedParams = parseStoredFlowParams(jobRow.params_json);
    let lastPersistedUpstreamStatus = storedParams.upstream_status;
    let lastPersistedUpstreamStage = storedParams.upstream_stage;
    let currentParamsCache: StoredFlowJobParams = { ...storedParams };

    const onProgress = (update: VideoProgressUpdate): void => {
      if (this.closed) return;
      const clamped = Math.min(99, Math.max(1, Math.round(update.progress)));
      const nextUpstreamStatus =
        typeof update.upstreamStatus === 'string' && update.upstreamStatus.trim()
          ? update.upstreamStatus.trim()
          : undefined;
      const nextUpstreamStage =
        typeof update.stage === 'string' && update.stage.trim()
          ? update.stage.trim().slice(0, 120)
          : undefined;
      const statusChanged =
        nextUpstreamStatus !== undefined && nextUpstreamStatus !== lastPersistedUpstreamStatus;
      const stageChanged =
        nextUpstreamStage !== undefined && nextUpstreamStage !== lastPersistedUpstreamStage;

      try {
        if (statusChanged || stageChanged) {
          if (nextUpstreamStatus !== undefined) {
            lastPersistedUpstreamStatus = nextUpstreamStatus;
          }
          if (nextUpstreamStage !== undefined) {
            lastPersistedUpstreamStage = nextUpstreamStage;
          }
          currentParamsCache = {
            ...currentParamsCache,
            ...(lastPersistedUpstreamStatus !== undefined
              ? { upstream_status: lastPersistedUpstreamStatus }
              : {}),
            ...(lastPersistedUpstreamStage !== undefined
              ? { upstream_stage: lastPersistedUpstreamStage }
              : {}),
          };
          execute(
            this.db,
            `UPDATE jobs
             SET status = 'processing', progress = MAX(progress, ?), params_json = ?
             WHERE id = ? AND status IN ('queued', 'processing')`,
            clamped,
            JSON.stringify(currentParamsCache),
            jobId
          );
        } else {
          execute(
            this.db,
            `UPDATE jobs
             SET status = 'processing', progress = MAX(progress, ?)
             WHERE id = ? AND status IN ('queued', 'processing')`,
            clamped,
            jobId
          );
        }
      } catch {
        // ignore progress update errors if db is closing
      }
    };

    try {
      const gen = await runVideoProvider(
        this.config,
        {
          jobId: jobRow.id,
          model,
          prompt: jobRow.prompt,
          negativePrompt: jobRow.negative_prompt,
          resolution: jobRow.resolution,
          style: jobRow.style,
          durationSeconds: jobRow.requested_quantity,
          fps: jobRow.fps ?? 24,
          onProgress,
          aspectRatio: flowContext?.aspectRatio ?? storedParams.aspect_ratio,
          seed: flowContext?.seed ?? storedParams.seed,
          cameraMotion: flowContext?.cameraMotion ?? storedParams.camera_motion,
          shotFraming: flowContext?.shotFraming ?? storedParams.shot_framing,
          withAudio: flowContext?.withAudio,
          firstFrameDataUrl: flowContext?.firstFrameDataUrl,
          lastFrameDataUrl: flowContext?.lastFrameDataUrl,
          referenceImageDataUrls: flowContext?.referenceImageDataUrls,
          referenceImageDescriptions: flowContext?.referenceImageDescriptions,
        },
        { db: this.db, transport: this.transport, onProgress }
      );

      const artifact = gen.artifact;
      const actualDuration = artifact.durationSeconds;

      const storedOutputs: StoredOutputItem[] = [
        {
          index: 0,
          filename: artifact.videoFilename,
          type: 'video',
          width: artifact.width,
          height: artifact.height,
          size_bytes: artifact.sizeBytes,
          duration_seconds: actualDuration,
        },
      ];

      const completedAt = new Date().toISOString();
      const settledView = runImmediateTransaction(this.db, () => {
        const current = queryOne<JobRow>(this.db, 'SELECT * FROM jobs WHERE id = ?', jobId);
        if (!current || (current.status !== 'queued' && current.status !== 'processing')) {
          return null;
        }

        const mergedParamsJson = finalizeSucceededVideoParamsJson(current.params_json, gen.degradedFields);

        if (current.billing_mode === 'quota') {
          const resBps = getModelQuotaMultiplierBps(model, current.resolution);
          const actualQuotaUnits = Math.min(current.quota_units_frozen, ceilBps(actualDuration, resBps));
          const refundQuotaUnits = current.quota_units_frozen - actualQuotaUnits;

          if (current.quota_bucket) {
            const updBucket = execute(
              this.db,
              `UPDATE org_quota_buckets
               SET frozen = frozen - ?,
                   remaining = remaining + ?,
                   updated_at = ?
               WHERE org_id = ? AND bucket_key = ? AND frozen >= ?`,
              current.quota_units_frozen,
              refundQuotaUnits,
              completedAt,
              current.org_id,
              current.quota_bucket,
              current.quota_units_frozen
            );
            if (updBucket.changes !== 1) throw new Error('视频额度桶冻结核销异常');
          }

          const updOrg = execute(
            this.db,
            `UPDATE organizations
             SET video_seconds_frozen = video_seconds_frozen - ?,
                 video_seconds_remaining = video_seconds_remaining + ?,
                 updated_at = ?
             WHERE id = ? AND video_seconds_frozen >= ?`,
            current.quota_units_frozen,
            refundQuotaUnits,
            completedAt,
            current.org_id,
            current.quota_units_frozen
          );
          if (updOrg.changes !== 1) throw new Error('视频额度冻结核销异常');

          const orgAfter = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', current.org_id)!;
          execute(
            this.db,
            `INSERT INTO ledger_entries (
              id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
              quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'quota_video_charge', 'quota', 0, 0, 0, 0, 'video_second', ?, ?, 'job', ?, ?, ?)`,
            generateId('led'),
            current.org_id,
            orgAfter.balance_cents,
            orgAfter.frozen_cents,
            jobId,
            `视频生成资源包按秒结算：${current.model_name} (${current.resolution}) × ${actualDuration} 秒（消耗 ${actualQuotaUnits} 标准秒）`,
            completedAt
          );

          if (refundQuotaUnits > 0) {
            execute(
              this.db,
              `INSERT INTO ledger_entries (
                id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
                quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
              ) VALUES (?, ?, 'quota_video_refund', 'quota', 0, 0, 0, ?, 'video_second', ?, ?, 'job', ?, ?, ?)`,
              generateId('led'),
              current.org_id,
              refundQuotaUnits,
              orgAfter.balance_cents,
              orgAfter.frozen_cents,
              jobId,
              `视频生成资源包差额退还：${current.model_name}（+${refundQuotaUnits} 标准秒）`,
              completedAt
            );
          }

          execute(
            this.db,
            `UPDATE jobs
             SET status = 'succeeded', progress = 100, actual_quantity = ?,
                 quota_units_used = ?, quota_units_refunded = ?,
                 channel_id = ?, upstream_cost_cents = ?,
                 outputs_json = ?, poster_url = ?, params_json = ?, completed_at = ?
             WHERE id = ?`,
            actualDuration,
            actualQuotaUnits,
            refundQuotaUnits,
            gen.usedChannelId,
            gen.upstreamCostCents,
            JSON.stringify(storedOutputs),
            artifact.posterFilename,
            mergedParamsJson,
            completedAt,
            jobId
          );
        } else {
          const parsedJobParams = parseStoredFlowParams(current.params_json);
          let billingUnit: 'per_second' | 'per_video' = 'per_second';
          if (parsedJobParams.billing_unit === 'per_video') {
            billingUnit = 'per_video';
          } else if (parsedJobParams.billing_unit === 'per_second') {
            billingUnit = 'per_second';
          } else {
            const modelBillingRow = queryOne<{ billing_unit?: string }>(
              this.db,
              'SELECT billing_unit FROM models WHERE id = ?',
              current.model_id
            );
            if (modelBillingRow?.billing_unit === 'per_video') {
              billingUnit = 'per_video';
            }
          }

          const { actualCostCents, refundCents } = calculateVideoSettlementCents(
            current.unit_adjusted_cents,
            actualDuration,
            current.discount_bps,
            current.frozen_cents,
            billingUnit
          );

          const updOrg = execute(
            this.db,
            `UPDATE organizations
             SET frozen_cents = frozen_cents - ?, balance_cents = balance_cents + ?, updated_at = ?
             WHERE id = ? AND frozen_cents >= ?`,
            current.frozen_cents,
            refundCents,
            completedAt,
            current.org_id,
            current.frozen_cents
          );
          if (updOrg.changes !== 1) throw new Error('冻结资金核销异常');

          if (refundCents > 0) {
            refundApiKeyMonthlyBudgetTx(this.db, current.api_key_id, refundCents, monthKey);
          }

          const orgAfter = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', current.org_id)!;
          const frozenMid = orgAfter.frozen_cents + refundCents;
          const balanceMid = orgAfter.balance_cents - refundCents;
          const chargeDesc =
            billingUnit === 'per_video'
              ? `视频生成按条结算：${current.model_name} (${current.resolution} · ${actualDuration} 秒)`
              : `视频生成按秒结算：${current.model_name} (${current.resolution}) × ${actualDuration} 秒`;

          execute(
            this.db,
            `INSERT INTO ledger_entries (
              id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
              quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'video_charge', 'balance', 0, ?, ?, 0, '', ?, ?, 'job', ?, ?, ?)`,
            generateId('led'),
            current.org_id,
            -actualCostCents,
            actualCostCents,
            balanceMid,
            frozenMid,
            jobId,
            chargeDesc,
            completedAt
          );

          if (refundCents > 0) {
            execute(
              this.db,
              `INSERT INTO ledger_entries (
                id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
                quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
              ) VALUES (?, ?, 'video_refund', 'balance', ?, ?, 0, 0, '', ?, ?, 'job', ?, ?, ?)`,
              generateId('led'),
              current.org_id,
              refundCents,
              -refundCents,
              orgAfter.balance_cents,
              orgAfter.frozen_cents,
              jobId,
              `视频生成多冻结差额退还：${current.model_name}`,
              completedAt
            );
          }

          execute(
            this.db,
            `UPDATE jobs
             SET status = 'succeeded', progress = 100, actual_quantity = ?,
                 actual_cost_cents = ?, refunded_cents = ?,
                 channel_id = ?, upstream_cost_cents = ?,
                 outputs_json = ?, poster_url = ?, params_json = ?, completed_at = ?
             WHERE id = ?`,
            actualDuration,
            actualCostCents,
            refundCents,
            gen.usedChannelId,
            gen.upstreamCostCents,
            JSON.stringify(storedOutputs),
            artifact.posterFilename,
            mergedParamsJson,
            completedAt,
            jobId
          );
        }

        execute(
          this.db,
          'UPDATE models SET sales_count = sales_count + ?, updated_at = ? WHERE id = ?',
          actualDuration,
          completedAt,
          current.model_id
        );

        const updatedJob = queryOne<JobRow>(this.db, 'SELECT * FROM jobs WHERE id = ?', jobId)!;
        return formatJobRow(updatedJob, this.config);
      });

      if (settledView) {
        dispatchOrgWebhooksAsync(this.db, this.config, settledView.org_id, 'job.succeeded', {
          job_id: settledView.id,
          unit_type: 'video',
          model_id: settledView.model_id,
          billing_mode: settledView.billing_mode,
          actual_duration_seconds: settledView.actual_quantity,
          actual_cost_cents: settledView.actual_cost_cents,
          refunded_cents: settledView.refunded_cents,
          quota_units_used: settledView.quota_units_used,
          video_url: settledView.video_url,
          poster_url: settledView.poster_url,
        });
      }
    } catch (err) {
      const safeErrMsg =
        err instanceof AppError ? err.message : '视频生成任务失败，已全额退还本次冻结额度';
      const failedAt = new Date().toISOString();

      const failedOrgId = runImmediateTransaction(this.db, () => {
        const current = queryOne<JobRow>(this.db, 'SELECT * FROM jobs WHERE id = ?', jobId);
        if (!current || (current.status !== 'queued' && current.status !== 'processing')) {
          return null;
        }

        if (current.billing_mode === 'quota') {
          if (current.quota_bucket) {
            execute(
              this.db,
              `UPDATE org_quota_buckets
               SET frozen = frozen - ?,
                   remaining = remaining + ?,
                   updated_at = ?
               WHERE org_id = ? AND bucket_key = ? AND frozen >= ?`,
              current.quota_units_frozen,
              current.quota_units_frozen,
              failedAt,
              current.org_id,
              current.quota_bucket,
              current.quota_units_frozen
            );
          }
          execute(
            this.db,
            `UPDATE organizations
             SET video_seconds_frozen = video_seconds_frozen - ?,
                 video_seconds_remaining = video_seconds_remaining + ?,
                 updated_at = ?
             WHERE id = ? AND video_seconds_frozen >= ?`,
            current.quota_units_frozen,
            current.quota_units_frozen,
            failedAt,
            current.org_id,
            current.quota_units_frozen
          );
          const orgAfter = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', current.org_id)!;
          execute(
            this.db,
            `INSERT INTO ledger_entries (
              id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
              quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'quota_video_refund', 'quota', 0, 0, 0, ?, 'video_second', ?, ?, 'job', ?, ?, ?)`,
            generateId('led'),
            current.org_id,
            current.quota_units_frozen,
            orgAfter.balance_cents,
            orgAfter.frozen_cents,
            jobId,
            `视频生成失败全额退还资源包秒数：${current.model_name}（+${current.quota_units_frozen} 标准秒）`,
            failedAt
          );
          execute(
            this.db,
            `UPDATE jobs
             SET status = 'failed', progress = 100, actual_quantity = 0,
                 quota_units_used = 0, quota_units_refunded = ?, error_message = ?, completed_at = ?
             WHERE id = ?`,
            current.quota_units_frozen,
            safeErrMsg.slice(0, 300),
            failedAt,
            jobId
          );
        } else {
          execute(
            this.db,
            `UPDATE organizations
             SET frozen_cents = frozen_cents - ?, balance_cents = balance_cents + ?, updated_at = ?
             WHERE id = ? AND frozen_cents >= ?`,
            current.frozen_cents,
            current.frozen_cents,
            failedAt,
            current.org_id,
            current.frozen_cents
          );

          refundApiKeyMonthlyBudgetTx(this.db, current.api_key_id, current.frozen_cents, monthKey);
          const orgAfter = queryOne<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', current.org_id)!;

          execute(
            this.db,
            `INSERT INTO ledger_entries (
              id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
              quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'video_refund', 'balance', ?, ?, 0, 0, '', ?, ?, 'job', ?, ?, ?)`,
            generateId('led'),
            current.org_id,
            current.frozen_cents,
            -current.frozen_cents,
            orgAfter.balance_cents,
            orgAfter.frozen_cents,
            jobId,
            `视频生成失败全额退还冻结额：${current.model_name}`,
            failedAt
          );

          execute(
            this.db,
            `UPDATE jobs
             SET status = 'failed', progress = 100, actual_quantity = 0,
                 actual_cost_cents = 0, refunded_cents = ?, error_message = ?, completed_at = ?
             WHERE id = ?`,
            current.frozen_cents,
            safeErrMsg.slice(0, 300),
            failedAt,
            jobId
          );
        }

        return current.org_id;
      });

      if (failedOrgId) {
        dispatchOrgWebhooksAsync(this.db, this.config, failedOrgId, 'job.failed', {
          job_id: jobId,
          unit_type: 'video',
          error: safeErrMsg.slice(0, 300),
        });
      }
    }
  }
}
