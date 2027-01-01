import type {
  AdminApiKeyItem,
  AdminOrgItem,
  AdminOverview,
  AdminPlaygroundMediaItem,
  AdminPlaygroundTestRequest,
  AdminPlaygroundTestResult,
  AdminRedemptionCode,
  AllowedModelRef,
  ApiKeyItem,
  AuditLogItem,
  AuthMeResponse,
  AuthOrg,
  BatchAspectRatio,
  BatchDetailResponse,
  BatchItem,
  BatchItemStatus,
  BatchJob,
  BatchJobStatus,
  BatchReferenceAsset,
  BillingOrder,
  BillingSummary,
  ChannelProtocol,
  ChannelSyncReport,
  ChannelTestResult,
  ChannelType,
  ConsoleOverview,
  CreateBatchPayload,
  EstimateRequest,
  EstimateResult,
  FetchChannelModelsRequest,
  FetchChannelModelsResult,
  GenerationJob,
  InvoiceItem,
  JobOutputItem,
  LedgerEntry,
  LibraryCounts,
  LibraryListResponse,
  LibraryMarksResponse,
  LibrarySourceFilter,
  LibraryView,
  LibraryWorkItem,
  ModelItem,
  ModelPricingMatrix,
  PackageItem,
  PaymentChannel,
  PaymentConfigsAdmin,
  PublicConfig,
  PublicPaymentMethods,
  PublicStoreResponse,
  QuotaBucketItem,
  RedeemCodeResult,
  RedeemShopConfig,
  StoreProduct,
  StoreProductType,
  SyncAllReport,
  UnitType,
  UpstreamChannel,
  UserRedemptionRecord,
  UserSession,
  WebhookEndpoint,
} from '@/types/api';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  requires2fa?: boolean;

  constructor(
    message: string,
    status: number,
    code = 'API_ERROR',
    details?: unknown,
    requires2fa?: boolean,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requires2fa = requires2fa;
  }
}

let cachedCsrfToken: string | null = null;

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const parts = document.cookie.split('; ');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx);
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1));
    }
  }
  return null;
}

export function setCsrfTokenCache(token?: string | null) {
  if (token) cachedCsrfToken = token;
}

export async function ensureCsrfToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    const fromCookie = readCookie('pf_csrf');
    if (fromCookie) {
      cachedCsrfToken = fromCookie;
      return fromCookie;
    }
    if (cachedCsrfToken) return cachedCsrfToken;
  }
  const res = await fetch('/api/auth/csrf', {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  const payload = (await res.json().catch(() => ({}))) as {
    csrfToken?: string;
    csrf_token?: string;
    token?: string;
  };
  const token = payload.csrfToken || payload.csrf_token || payload.token || readCookie('pf_csrf') || '';
  cachedCsrfToken = token || null;
  return token;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  skipCsrf?: boolean;
  idempotencyKey?: string;
}

async function request<T>(path: string, options: RequestOptions = {}, retriedCsrf = false): Promise<T> {
  const method = options.method ?? 'GET';
  const isMutation = method !== 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }

  if (isMutation && !options.skipCsrf) {
    const token = await ensureCsrfToken(false);
    if (token) {
      headers['X-CSRF-Token'] = token;
    }
  }

  const res = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (res.status === 403 && isMutation && !options.skipCsrf && !retriedCsrf) {
    const cloned = res.clone();
    const errBody = (await cloned.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string } | string;
      code?: string;
    };
    const code = typeof errBody.error === 'object' ? errBody.error?.code : errBody.code;
    if ((code || '').toUpperCase().includes('CSRF')) {
      await ensureCsrfToken(true);
      return request<T>(path, options, true);
    }
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => ({}))
    : await res.text().catch(() => '');

  if (!res.ok) {
    const obj = (typeof data === 'object' && data !== null ? data : {}) as {
      error?: string | { code?: string; message?: string; details?: unknown };
      message?: string;
      code?: string;
      details?: unknown;
      requires_2fa?: boolean;
    };
    const gatewayFallback =
      res.status === 504
        ? '请求超时或网关异常（HTTP 504），上游耗时过长，请稍后重试'
        : res.status === 502 || res.status === 503
          ? `网关连接异常或上游服务暂不可用（HTTP ${res.status}），请稍后重试`
          : res.status === 413
            ? '请求内容超出大小限制（HTTP 413），请适当精简后重试'
            : `请求失败（HTTP ${res.status}）`;
    const errMsg =
      typeof obj.error === 'string'
        ? obj.error
        : obj.error?.message || obj.message || gatewayFallback;
    const errCode =
      (typeof obj.error === 'object' && obj.error?.code) || obj.code || `HTTP_${res.status}`;
    const errDetails =
      (typeof obj.error === 'object' && obj.error?.details) || obj.details;
    const req2fa =
      Boolean(obj.requires_2fa) ||
      errCode === 'TOTP_REQUIRED' ||
      Boolean((errDetails as { requires_2fa?: boolean } | undefined)?.requires_2fa);

    throw new ApiError(errMsg, res.status, errCode, errDetails, req2fa);
  }

  if (data && typeof data === 'object' && 'csrfToken' in data) {
    setCsrfTokenCache((data as { csrfToken?: string }).csrfToken);
  }

  return data as T;
}

export function generateIdempotencyKey(prefix = 'pf'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function unwrapList<T>(res: unknown, keys: string[]): T[] {
  if (Array.isArray(res)) return res as T[];
  if (res && typeof res === 'object') {
    const rec = res as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(rec[k])) return rec[k] as T[];
    }
    if (Array.isArray(rec.data)) return rec.data as T[];
  }
  return [];
}

type AnyRec = Record<string, unknown>;

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function bool(v: unknown, fallback = false): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  return fallback;
}

function parseJsonRecord(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val as Record<string, unknown>;
  if (typeof val === 'string' && val.trim()) {
    try {
      const p = JSON.parse(val);
      if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function parseStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  }
  if (typeof val === 'string' && val.trim()) {
    try {
      const p = JSON.parse(val);
      if (Array.isArray(p)) {
        return p.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeAllowedModelItems(raw: unknown): AllowedModelRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is AnyRec => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      id: str(item.id),
      name: str(item.name, str(item.id)),
      unit_type: (item.unitType ?? item.unit_type) as UnitType | undefined,
    }))
    .filter((m) => m.id.length > 0);
}

function normalizeQuotaBuckets(raw: unknown): QuotaBucketItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is AnyRec => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      bucket_key: str(item.bucketKey ?? item.bucket_key),
      bucket_name: str(
        item.bucketLabel ?? item.bucket_label ?? item.bucketName ?? item.bucket_name,
        str(item.bucketKey ?? item.bucket_key),
      ),
      unit_type: (item.unitType ?? item.unit_type ?? 'image') as UnitType,
      allowed_models: parseStringArray(item.allowedModels ?? item.allowed_models ?? item.allowed_models_json),
      allowed_model_names: parseStringArray(item.allowedModelNames ?? item.allowed_model_names),
      allowed_model_items: normalizeAllowedModelItems(
        item.allowedModelItems ?? item.allowed_model_items,
      ),
      remaining: num(item.remaining),
      frozen: num(item.frozen),
      total_granted:
        item.totalGranted !== undefined || item.total_granted !== undefined
          ? num(item.totalGranted ?? item.total_granted)
          : undefined,
      updated_at: str(item.updatedAt ?? item.updated_at) || undefined,
    }))
    .filter((b) => b.bucket_key.length > 0);
}

function normalizeModel(raw: AnyRec): ModelItem {
  const unitType = (raw.unit_type ?? raw.unitType ?? 'image') as UnitType;
  const rawUnitLabel = str(raw.unit_label ?? raw.unitLabel);
  const rawBillingUnit = str(raw.billing_unit ?? raw.billingUnit);
  const billingUnit =
    rawBillingUnit ||
    (unitType === 'image'
      ? 'per_image'
      : rawUnitLabel === '条'
        ? 'per_video'
        : 'per_second');
  const unitLabel =
    rawUnitLabel ||
    (unitType === 'image' ? '张' : billingUnit === 'per_video' ? '条' : '秒');
  const pricingRaw = parseJsonRecord(raw.pricingMatrix ?? raw.pricing_matrix ?? raw.pricing_matrix_json);
  const pricingMatrix: ModelPricingMatrix = {};
  for (const [k, v] of Object.entries(pricingRaw)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      pricingMatrix[k] = v;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const rec = v as AnyRec;
      pricingMatrix[k] = {
        audio: num(rec.audio),
        silent: num(rec.silent),
      };
    }
  }

  const resMultRaw = parseJsonRecord(raw.resolution_multipliers ?? raw.resolutionMultipliers);
  const resolutionMultipliers: Record<string, number> = {};
  for (const [k, v] of Object.entries(resMultRaw)) {
    const n = num(v, 1);
    if (n > 0) resolutionMultipliers[k] = n;
  }

  const quotaMultRaw = parseJsonRecord(
    raw.quotaMultipliers ?? raw.quota_multipliers ?? raw.quota_multipliers_json,
  );
  const quotaMultipliers: Record<string, number> = {};
  for (const [k, v] of Object.entries(quotaMultRaw)) {
    const n = num(v, 1);
    if (n > 0) quotaMultipliers[k] = n;
  }

  const supportedResolutions = parseStringArray(
    raw.supportedResolutions ?? raw.supported_resolutions ?? raw.supported_resolutions_json,
  );
  const finalSupported =
    supportedResolutions.length > 0
      ? supportedResolutions
      : Object.keys(pricingMatrix).length > 0
        ? Object.keys(pricingMatrix)
        : Object.keys(resolutionMultipliers);

  return {
    ...(raw as unknown as ModelItem),
    id: str(raw.id),
    name: str(raw.name),
    unit_type: unitType,
    billing_unit: billingUnit,
    billingUnit,
    unit_label: unitLabel,
    price_per_unit_cents: num(raw.price_per_unit_cents ?? raw.pricePerUnitCents),
    description: str(raw.description),
    badge: (raw.badge ?? null) as string | null,
    supported_resolutions: finalSupported.length > 0 ? finalSupported : undefined,
    default_resolution: str(raw.default_resolution ?? raw.defaultResolution) || finalSupported[0] || undefined,
    resolution_multipliers: resolutionMultipliers,
    pricing_matrix: Object.keys(pricingMatrix).length > 0 ? pricingMatrix : undefined,
    supports_audio: bool(raw.supportsAudio ?? raw.supports_audio, unitType === 'video'),
    quota_multipliers: Object.keys(quotaMultipliers).length > 0 ? quotaMultipliers : undefined,
    api_aliases: parseStringArray(raw.apiAliases ?? raw.api_aliases ?? raw.api_aliases_json),
    channel_ready:
      raw.channelReady !== undefined || raw.channel_ready !== undefined
        ? bool(raw.channelReady ?? raw.channel_ready, true)
        : true,
    endpoint:
      str(raw.endpoint) ||
      (unitType === 'video' ? '/api/v1/videos/generations' : '/api/v1/images/generations'),
    auto_synced: bool(raw.autoSynced ?? raw.auto_synced, false),
    price_locked: bool(raw.priceLocked ?? raw.price_locked, false),
    features: parseStringArray(raw.features ?? raw.features_json),
    status: str(raw.status, 'active'),
  };
}

function normalizeOrg(raw: AnyRec, fallbackBuckets?: unknown): AuthOrg {
  const buckets = normalizeQuotaBuckets(
    raw.quotaBuckets ?? raw.quota_buckets ?? fallbackBuckets,
  );
  return {
    id: str(raw.id),
    name: str(raw.name),
    balance_cents: num(raw.balance_cents ?? raw.balanceCents),
    frozen_cents: num(raw.frozen_cents ?? raw.frozenCents),
    image_quota_remaining: num(raw.image_quota_remaining ?? raw.imageQuotaRemaining),
    video_seconds_remaining: num(raw.video_seconds_remaining ?? raw.videoSecondsRemaining),
    video_seconds_frozen: num(raw.video_seconds_frozen ?? raw.videoSecondsFrozen),
    quota_buckets: buckets,
    discount_bps: num(raw.discount_bps ?? raw.discountBps, 10000),
    status: str(raw.status, 'active'),
    created_at: str(raw.created_at ?? raw.createdAt) || undefined,
  };
}

function normalizeStoreProduct(raw: AnyRec): StoreProduct {
  const features = parseStringArray(raw.features ?? raw.features_json);
  const allowedModels = parseStringArray(
    raw.allowedModels ?? raw.allowed_models ?? raw.allowed_models_json,
  );
  const allowedModelNames = parseStringArray(
    raw.allowedModelNames ?? raw.allowed_model_names,
  );
  const allowedModelItems = normalizeAllowedModelItems(
    raw.allowedModelItems ?? raw.allowed_model_items,
  );
  const buyUrl = str(raw.buyUrl ?? raw.buy_url);
  const customBuyUrl = str(raw.customBuyUrl ?? raw.custom_buy_url);
  return {
    id: str(raw.id),
    sku: str(raw.sku),
    name: str(raw.name),
    subtitle: str(raw.subtitle),
    product_type: (raw.product_type ?? raw.productType ?? 'balance_pack') as StoreProductType,
    price_cents: num(raw.price_cents ?? raw.priceCents),
    original_price_cents: num(raw.original_price_cents ?? raw.originalPriceCents),
    grant_balance_cents: num(raw.grant_balance_cents ?? raw.grantBalanceCents),
    grant_image_units: num(raw.grant_image_units ?? raw.grantImageUnits),
    grant_video_seconds: num(raw.grant_video_seconds ?? raw.grantVideoSeconds),
    badge: str(raw.badge),
    features,
    allowed_models: allowedModels.length > 0 ? allowedModels : ['*'],
    allowed_model_names: allowedModelNames,
    allowed_model_items: allowedModelItems,
    quota_bucket: str(raw.quotaBucket ?? raw.quota_bucket, 'balance_all'),
    buyUrl,
    buy_url: buyUrl,
    customBuyUrl: customBuyUrl || undefined,
    custom_buy_url: customBuyUrl || undefined,
    sales_count: num(raw.sales_count ?? raw.salesCount),
    sort_order: num(raw.sort_order ?? raw.sortOrder, 100),
    enabled: bool(raw.enabled, true),
    created_at: str(raw.created_at ?? raw.createdAt) || undefined,
    updated_at: str(raw.updated_at ?? raw.updatedAt) || undefined,
  };
}

function normalizeChannel(raw: AnyRec): UpstreamChannel {
  const parseObj = (val: unknown): Record<string, unknown> => {
    if (val && typeof val === 'object' && !Array.isArray(val)) return val as Record<string, unknown>;
    if (typeof val === 'string' && val.trim()) {
      try {
        const p = JSON.parse(val);
        if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
      } catch {
        return {};
      }
    }
    return {};
  };
  const hdrs = parseObj(raw.default_headers ?? raw.defaultHeaders ?? raw.default_headers_json);
  const strHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(hdrs)) {
    strHeaders[k] = String(v);
  }
  const rawDiscovered = raw.discoveredModels ?? raw.discovered_models ?? raw.discovered_models_json;
  let discoveredModels: string[] = [];
  if (Array.isArray(rawDiscovered)) {
    discoveredModels = rawDiscovered.filter(
      (m): m is string => typeof m === 'string' && m.trim().length > 0,
    );
  } else if (typeof rawDiscovered === 'string' && rawDiscovered.trim()) {
    try {
      const parsed = JSON.parse(rawDiscovered);
      if (Array.isArray(parsed)) {
        discoveredModels = parsed.filter(
          (m): m is string => typeof m === 'string' && m.trim().length > 0,
        );
      }
    } catch {
      discoveredModels = [];
    }
  }
  return {
    id: str(raw.id),
    name: str(raw.name),
    channel_type: (raw.channel_type ?? raw.channelType ?? 'image') as ChannelType,
    protocol: (raw.protocol ?? 'openai_compatible') as ChannelProtocol,
    base_url: str(raw.base_url ?? raw.baseUrl),
    auth_header: str(raw.auth_header ?? raw.authHeader, 'Authorization'),
    auth_prefix: str(raw.auth_prefix ?? raw.authPrefix, 'Bearer '),
    has_api_key: bool(raw.has_api_key ?? raw.hasApiKey),
    api_key_suffix: (raw.api_key_mask ?? raw.apiKeyMask ?? raw.api_key_suffix ?? raw.apiKeySuffix ?? null) as string | null,
    default_headers: strHeaders,
    request_template: parseObj(raw.request_template ?? raw.requestTemplate ?? raw.request_template_json),
    response_mapping: parseObj(raw.response_mapping ?? raw.responseMapping ?? raw.response_mapping_json),
    cost_per_unit_cents: num(raw.cost_per_unit_cents ?? raw.costPerUnitCents),
    weight: num(raw.weight, 100),
    timeout_ms: num(raw.timeout_ms ?? raw.timeoutMs, 120000),
    enabled: bool(raw.enabled, true),
    auto_sync_enabled: bool(raw.autoSyncEnabled ?? raw.auto_sync_enabled, true),
    sync_interval_sec: num(raw.syncIntervalSec ?? raw.sync_interval_sec, 60),
    model_filter_include: str(raw.modelFilterInclude ?? raw.model_filter_include),
    model_filter_exclude: str(raw.modelFilterExclude ?? raw.model_filter_exclude),
    last_sync_at: (raw.lastSyncAt ?? raw.last_sync_at ?? null) as string | null,
    last_sync_summary: (raw.lastSyncSummary ?? raw.last_sync_summary ?? null) as string | null,
    last_test_status: (raw.last_test_status ?? raw.lastTestStatus ?? null) as string | null,
    last_test_latency_ms:
      raw.last_test_latency_ms !== undefined || raw.lastTestLatencyMs !== undefined
        ? num(raw.last_test_latency_ms ?? raw.lastTestLatencyMs)
        : null,
    last_test_message: (raw.last_test_message ?? raw.lastTestMessage ?? null) as string | null,
    last_tested_at: (raw.last_tested_at ?? raw.lastTestedAt ?? null) as string | null,
    discovered_models: Array.from(new Set(discoveredModels)),
    created_at: str(raw.created_at ?? raw.createdAt) || undefined,
    updated_at: str(raw.updated_at ?? raw.updatedAt) || undefined,
  };
}

function normalizeChannelSyncReport(raw: AnyRec): ChannelSyncReport {
  const rawHttp = raw.httpStatus ?? raw.http_status;
  return {
    channelId: str(raw.channelId ?? raw.channel_id),
    channelName: str(raw.channelName ?? raw.channel_name),
    ok: bool(raw.ok),
    httpStatus: rawHttp !== undefined && rawHttp !== null ? num(rawHttp) : null,
    latencyMs: num(raw.latencyMs ?? raw.latency_ms),
    discoveredCount: num(raw.discoveredCount ?? raw.discovered_count),
    filteredOutCount: num(raw.filteredOutCount ?? raw.filtered_out_count),
    added: parseStringArray(raw.added),
    reactivated: parseStringArray(raw.reactivated),
    deactivated: parseStringArray(raw.deactivated),
    unchanged: num(raw.unchanged),
    summary: str(raw.summary ?? raw.message, '同步完成'),
    syncedAt: str(raw.syncedAt ?? raw.synced_at, new Date().toISOString()),
  };
}

function normalizeBatchAspectRatio(raw: unknown): BatchAspectRatio {
  if (
    raw === 'auto' ||
    raw === '1:1' ||
    raw === '9:16' ||
    raw === '16:9' ||
    raw === '3:4' ||
    raw === '4:3' ||
    raw === '2:3' ||
    raw === '3:2' ||
    raw === '4:5' ||
    raw === '5:4'
  ) {
    return raw;
  }
  return '1:1';
}

function normalizeBatchReferenceAssets(raw: unknown): BatchReferenceAsset[] {
  if (!Array.isArray(raw)) return [];
  const items: BatchReferenceAsset[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as AnyRec;
    const id = str(rec.id);
    if (!id) continue;
    const url = str(rec.url);
    const thumbUrl = str(rec.thumbUrl ?? rec.thumb_url) || deriveThumbUrl(url, 480) || url;
    items.push({
      id,
      name: str(rec.name, '参考图'),
      url,
      thumbUrl,
    });
  }
  return items;
}

function normalizeBatchJob(raw: AnyRec, fallbackReferenceAssets?: unknown): BatchJob {
  const rawStatus = str(raw.status, 'running');
  const status: BatchJobStatus =
    rawStatus === 'queued' ||
    rawStatus === 'running' ||
    rawStatus === 'completed' ||
    rawStatus === 'partial_failed' ||
    rawStatus === 'failed' ||
    rawStatus === 'cancelled'
      ? rawStatus
      : 'running';

  const aspectRatio = normalizeBatchAspectRatio(raw.aspect_ratio ?? raw.aspectRatio);
  const rawRefIds = raw.reference_asset_ids ?? raw.referenceAssetIds ?? raw.reference_asset_ids_json;
  let referenceAssetIds: string[] = [];
  if (Array.isArray(rawRefIds)) {
    referenceAssetIds = rawRefIds.map((v) => String(v)).filter(Boolean);
  } else if (typeof rawRefIds === 'string' && rawRefIds.trim()) {
    try {
      const parsed = JSON.parse(rawRefIds);
      if (Array.isArray(parsed)) {
        referenceAssetIds = parsed.map((v) => String(v)).filter(Boolean);
      }
    } catch {
      referenceAssetIds = [];
    }
  }

  const referenceAssets = normalizeBatchReferenceAssets(
    raw.reference_assets ?? raw.referenceAssets ?? fallbackReferenceAssets,
  );
  if (referenceAssetIds.length === 0 && referenceAssets.length > 0) {
    referenceAssetIds = referenceAssets.map((a) => a.id);
  }

  return {
    id: str(raw.id),
    orgId: str(raw.orgId ?? raw.org_id),
    userId: str(raw.userId ?? raw.user_id) || undefined,
    title: str(raw.title, '批量并发做图任务'),
    modelId: str(raw.modelId ?? raw.model_id),
    modelName: str(raw.modelName ?? raw.model_name, str(raw.modelId ?? raw.model_id)),
    resolution: str(raw.resolution, '1024x1024'),
    aspect_ratio: aspectRatio,
    aspectRatio,
    mixed_ratios: bool(raw.mixed_ratios ?? raw.mixedRatios, false),
    mixedRatios: bool(raw.mixedRatios ?? raw.mixed_ratios, false),
    reference_asset_ids: referenceAssetIds,
    referenceAssetIds,
    reference_assets: referenceAssets,
    referenceAssets,
    style: str(raw.style, 'studio'),
    negativePrompt: str(raw.negativePrompt ?? raw.negative_prompt),
    concurrency: num(raw.concurrency, 10),
    totalItems: num(raw.totalItems ?? raw.total_items),
    completedItems: num(raw.completedItems ?? raw.completed_items),
    succeededItems: num(raw.succeededItems ?? raw.succeeded_items),
    failedItems: num(raw.failedItems ?? raw.failed_items),
    cancelledItems: num(raw.cancelledItems ?? raw.cancelled_items),
    status,
    estimatedUnitCostCents: num(raw.estimatedUnitCostCents ?? raw.estimated_unit_cost_cents),
    totalChargedCents: num(raw.totalChargedCents ?? raw.total_charged_cents),
    totalQuotaUsed: num(raw.totalQuotaUsed ?? raw.total_quota_used),
    createdAt: str(raw.createdAt ?? raw.created_at, new Date().toISOString()),
    updatedAt: str(raw.updatedAt ?? raw.updated_at) || undefined,
    completedAt: (raw.completedAt ?? raw.completed_at ?? null) as string | null,
  };
}

function deriveThumbUrl(url: string | null | undefined, width = 480): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return trimmed;
  if (/[?&]variant=thumb(?:&|$)/i.test(trimmed)) return trimmed;
  return `${trimmed}${trimmed.includes('?') ? '&' : '?'}variant=thumb&w=${width}`;
}

function normalizeJobOutputItem(raw: JobOutputItem, unitType?: string): JobOutputItem {
  const rawRec = raw as unknown as AnyRec;
  const url = str(rawRec.url);
  const mimeType = str(rawRec.mime_type ?? rawRec.mimeType) || undefined;
  const itemType = str(rawRec.type) || undefined;
  const isVideo =
    itemType === 'video' ||
    Boolean(mimeType && mimeType.toLowerCase().startsWith('video/')) ||
    /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url);
  const isImage =
    !isVideo &&
    (itemType === 'image' ||
      Boolean(mimeType && mimeType.toLowerCase().startsWith('image/')) ||
      unitType === 'image' ||
      /\.(png|jpe?g|webp)(\?|$)/i.test(url));

  const explicitThumb = str(rawRec.thumbUrl ?? rawRec.thumb_url) || null;
  const thumbUrl = explicitThumb ?? (isImage && url ? deriveThumbUrl(url, 480) : null);

  return {
    ...raw,
    url,
    ...(thumbUrl ? { thumbUrl, thumb_url: thumbUrl } : { thumbUrl: null, thumb_url: null }),
  };
}

function normalizeGenerationJob(job: GenerationJob): GenerationJob {
  if (!job || typeof job !== 'object') return job;
  const outputs = Array.isArray(job.outputs)
    ? job.outputs.map((item) => normalizeJobOutputItem(item, job.unit_type))
    : job.outputs;
  return {
    ...job,
    outputs,
  };
}

function normalizeBatchItem(raw: AnyRec): BatchItem {
  const rawStatus = str(raw.status, 'queued');
  const status: BatchItemStatus =
    rawStatus === 'queued' ||
    rawStatus === 'running' ||
    rawStatus === 'succeeded' ||
    rawStatus === 'failed' ||
    rawStatus === 'cancelled'
      ? rawStatus
      : 'queued';

  const mediaUrl = str(raw.mediaUrl ?? raw.media_url) || null;
  const explicitThumbUrl = str(raw.thumbUrl ?? raw.thumb_url) || null;
  const thumbUrl = explicitThumbUrl ?? (mediaUrl ? deriveThumbUrl(mediaUrl, 480) : null);

  return {
    id: str(raw.id),
    batchId: str(raw.batchId ?? raw.batch_id),
    seq: num(raw.seq),
    prompt: str(raw.prompt),
    requested_resolution: (raw.requested_resolution ?? raw.requestedResolution ?? null) as string | null,
    requestedResolution: (raw.requestedResolution ?? raw.requested_resolution ?? null) as string | null,
    status,
    attempts: num(raw.attempts),
    jobId: (raw.jobId ?? raw.job_id ?? null) as string | null,
    mediaUrl,
    media_url: mediaUrl,
    thumbUrl,
    thumb_url: thumbUrl,
    filename: (raw.filename ?? null) as string | null,
    width: num(raw.width),
    height: num(raw.height),
    sizeBytes: num(raw.sizeBytes ?? raw.size_bytes),
    billingMode: str(raw.billingMode ?? raw.billing_mode, 'none'),
    quotaBucket: (raw.quotaBucket ?? raw.quota_bucket ?? null) as string | null,
    quotaUnitsUsed: num(raw.quotaUnitsUsed ?? raw.quota_units_used),
    costCents: num(raw.costCents ?? raw.cost_cents),
    errorMessage: (raw.errorMessage ?? raw.error_message ?? null) as string | null,
    startedAt: (raw.startedAt ?? raw.started_at ?? null) as string | null,
    completedAt: (raw.completedAt ?? raw.completed_at ?? null) as string | null,
  };
}

function normalizeAdminPlaygroundTestResult(
  r: AnyRec,
  fallback?: {
    mode?: 'image' | 'video';
    upstreamModel?: string;
    modelId?: string;
    resolution?: string;
    prompt?: string;
  },
): AdminPlaygroundTestResult {
  const mode = (r.mode ?? fallback?.mode ?? 'image') as 'image' | 'video';
  const rawMedia = Array.isArray(r.media) ? (r.media as AnyRec[]) : [];
  const media: AdminPlaygroundMediaItem[] = rawMedia.map((item, idx) => {
    const url = str(item.url);
    const mimeType = str(item.mimeType ?? item.mime_type, mode === 'video' ? 'video/mp4' : 'image/png');
    const explicitThumb = str(item.thumbUrl ?? item.thumb_url) || null;
    const isImageMedia = mode === 'image' || mimeType.toLowerCase().startsWith('image/');
    const thumbUrl = explicitThumb ?? (isImageMedia && url ? deriveThumbUrl(url, 480) : null);
    return {
      index: num(item.index, idx),
      url,
      thumbUrl,
      thumb_url: thumbUrl,
      mimeType,
      width: item.width !== undefined && item.width !== null ? num(item.width) : null,
      height: item.height !== undefined && item.height !== null ? num(item.height) : null,
      sizeBytes:
        item.sizeBytes !== undefined && item.sizeBytes !== null
          ? num(item.sizeBytes)
          : item.size_bytes !== undefined && item.size_bytes !== null
            ? num(item.size_bytes)
            : null,
      posterUrl: str(item.posterUrl ?? item.poster_url) || null,
      durationSeconds:
        item.durationSeconds !== undefined && item.durationSeconds !== null
          ? num(item.durationSeconds)
          : item.duration_seconds !== undefined && item.duration_seconds !== null
            ? num(item.duration_seconds)
            : null,
    };
  });

  const rawStatus = str(r.status);
  const status: 'processing' | 'succeeded' | 'failed' =
    rawStatus === 'processing' || rawStatus === 'succeeded' || rawStatus === 'failed'
      ? rawStatus
      : bool(r.ok, media.length > 0)
        ? 'succeeded'
        : 'failed';

  const progress =
    r.progress !== undefined && r.progress !== null
      ? Math.max(0, Math.min(100, num(r.progress)))
      : status === 'succeeded'
        ? 100
        : status === 'processing'
          ? 5
          : 0;

  return {
    ok: bool(r.ok, status !== 'failed'),
    async: bool(r.async, status === 'processing'),
    status,
    progress,
    stage: str(r.stage) || undefined,
    upstreamTaskId: str(r.upstreamTaskId ?? r.upstream_task_id) || null,
    testId: str(r.testId ?? r.test_id, `admtest_${Date.now()}`),
    mode,
    latencyMs: num(r.latencyMs ?? r.latency_ms),
    channelName: str(r.channelName ?? r.channel_name) || null,
    upstreamModel: str(r.upstreamModel ?? r.upstream_model) || fallback?.upstreamModel || null,
    modelId: str(r.modelId ?? r.model_id) || fallback?.modelId || null,
    providerSource: str(r.providerSource ?? r.provider_source, 'channel'),
    resolution: str(r.resolution) || fallback?.resolution,
    prompt: str(r.prompt) || fallback?.prompt,
    media,
    sanitizedSummary: str(
      r.sanitizedSummary ?? r.sanitized_summary ?? r.message,
      status === 'processing' ? '后台异步渲染与轮询中...' : '实测完成',
    ),
    errorMessage: str(r.errorMessage ?? r.error_message ?? r.error) || null,
    createdAt: str(r.createdAt ?? r.created_at, new Date().toISOString()),
  };
}

function normalizeRedeemShop(
  rawShop?: AnyRec | null,
  rawCard?: AnyRec | null,
): RedeemShopConfig {
  const shop = rawShop ?? {};
  const card = rawCard ?? {};
  return {
    shopName: str(
      shop.shopName ?? shop.shop_name ?? card.shopName ?? card.shop_name,
      '官方激活码商城',
    ),
    buyUrl: str(
      shop.buyUrl ??
        shop.buy_url ??
        card.buyUrl ??
        card.buy_url ??
        card.purchaseUrl ??
        card.purchase_url,
    ),
    tip: str(
      shop.tip ?? shop.instructions ?? card.tip ?? card.instructions,
      '请先前往合作商城购买对应套餐或余额激活码，返回本站输入激活码即可 1 秒实时入账，永久有效。',
    ),
  };
}

function normalizeRedemptionCode(raw: AnyRec): AdminRedemptionCode {
  const amountCents = num(raw.amountCents ?? raw.amount_cents ?? raw.value_cents ?? raw.credit_cents);
  const productId = (raw.productId ?? raw.product_id ?? null) as string | null;
  const productName = str(raw.productName ?? raw.product_name);
  const productType = str(raw.productType ?? raw.product_type, productId ? 'balance_pack' : 'balance');
  const grantImageUnits = num(raw.grantImageUnits ?? raw.grant_image_units);
  const grantVideoSeconds = num(raw.grantVideoSeconds ?? raw.grant_video_seconds);
  const quotaBucket = str(raw.quotaBucket ?? raw.quota_bucket, 'balance_all');
  const allowedModels = parseStringArray(
    raw.allowedModels ?? raw.allowed_models ?? raw.allowed_models_json,
  );
  const allowedModelItems = normalizeAllowedModelItems(
    raw.allowedModelItems ?? raw.allowed_model_items,
  );
  const batchTag = str(raw.batchTag ?? raw.batch_tag);
  const rawStatus = str(raw.status, 'unused');
  const status = rawStatus === 'active' ? 'unused' : rawStatus === 'used' ? 'redeemed' : rawStatus;
  const redeemedByOrgId = (raw.redeemedByOrgId ?? raw.redeemed_by_org_id ?? null) as string | null;
  const redeemedOrgName = (raw.redeemedOrgName ?? raw.redeemed_org_name ?? null) as string | null;
  const redeemedByUserId = (raw.redeemedByUserId ?? raw.redeemed_by_user_id ?? null) as string | null;
  const redeemedUserEmail = (raw.redeemedUserEmail ?? raw.redeemed_user_email ?? null) as string | null;
  const redeemedAt = (raw.redeemedAt ?? raw.redeemed_at ?? null) as string | null;
  const revokedAt = (raw.revokedAt ?? raw.revoked_at ?? null) as string | null;
  const expiresAt = (raw.expiresAt ?? raw.expires_at ?? null) as string | null;
  const createdBy = (raw.createdBy ?? raw.created_by ?? null) as string | null;
  const createdAt = str(raw.createdAt ?? raw.created_at, new Date().toISOString());

  return {
    id: str(raw.id, str(raw.code)),
    code: str(raw.code),
    value_cents: amountCents,
    amount_cents: amountCents,
    amountCents,
    credit_cents: amountCents,
    productId,
    product_id: productId,
    productName,
    product_name: productName,
    productType,
    product_type: productType,
    grantImageUnits,
    grant_image_units: grantImageUnits,
    grantVideoSeconds,
    grant_video_seconds: grantVideoSeconds,
    quotaBucket,
    quota_bucket: quotaBucket,
    allowedModels: allowedModels.length > 0 ? allowedModels : ['*'],
    allowedModelItems,
    batchTag,
    batch_tag: batchTag,
    status,
    redeemed_by_org_id: redeemedByOrgId,
    redeemedByOrgId,
    redeemedOrgName,
    redeemed_org_name: redeemedOrgName,
    redeemedByUserId,
    redeemed_by_user_id: redeemedByUserId,
    redeemedUserEmail,
    redeemed_user_email: redeemedUserEmail,
    redeemedAt,
    redeemed_at: redeemedAt,
    revokedAt,
    revoked_at: revokedAt,
    expiresAt,
    expires_at: expiresAt,
    note: (raw.note ?? null) as string | null,
    createdBy,
    created_by: createdBy,
    createdAt,
    created_at: createdAt,
  };
}

function normalizeUserRedemptionRecord(raw: AnyRec): UserRedemptionRecord {
  const amountCents = num(raw.amountCents ?? raw.amount_cents ?? raw.creditedCents ?? raw.credit_cents);
  const allowedModels = parseStringArray(
    raw.allowedModels ?? raw.allowed_models ?? raw.allowed_models_json,
  );
  const allowedModelItems = normalizeAllowedModelItems(
    raw.allowedModelItems ?? raw.allowed_model_items,
  );
  return {
    id: str(raw.id, str(raw.code)),
    code: str(raw.code),
    productId: (raw.productId ?? raw.product_id ?? null) as string | null,
    productName: str(raw.productName ?? raw.product_name, amountCents > 0 ? '通用算力余额激活码' : '套餐激活码'),
    productType: str(raw.productType ?? raw.product_type, 'balance'),
    amountCents,
    grantImageUnits: num(raw.grantImageUnits ?? raw.grant_image_units),
    grantVideoSeconds: num(raw.grantVideoSeconds ?? raw.grant_video_seconds),
    quotaBucket: str(raw.quotaBucket ?? raw.quota_bucket, 'balance_all'),
    allowedModels: allowedModels.length > 0 ? allowedModels : ['*'],
    allowedModelItems,
    redeemedAt: str(raw.redeemedAt ?? raw.redeemed_at ?? raw.createdAt ?? raw.created_at),
    note: (raw.note ?? null) as string | null,
  };
}

function normalizePublicPaymentMethods(raw: AnyRec | undefined, allowSandboxPay: boolean): PublicPaymentMethods {
  const r = raw ?? {};
  const epay = (r.epay ?? {}) as AnyRec;
  const qr = (r.qrcode ?? {}) as AnyRec;
  const bank = (r.bank_transfer ?? r.bankTransfer ?? {}) as AnyRec;
  const card = (r.card_redeem ?? r.cardRedeem ?? {}) as AnyRec;
  const sandbox = (r.sandbox ?? {}) as AnyRec;

  return {
    epay: {
      enabled: bool(epay.enabled, false),
      alipay_enabled: bool(epay.enableAlipay ?? epay.alipay_enabled ?? epay.alipayEnabled, false),
      wxpay_enabled: bool(epay.enableWxpay ?? epay.wxpay_enabled ?? epay.wxpayEnabled, false),
      label: str(epay.label),
    },
    qrcode: {
      enabled: bool(qr.enabled, false),
      alipay_enabled: bool(qr.alipay_enabled ?? qr.alipayEnabled, false),
      wxpay_enabled: bool(qr.wxpay_enabled ?? qr.wxpayEnabled, false),
      alipay_qr_url: str(qr.alipay_qr_url ?? qr.alipayQrUrl),
      wxpay_qr_url: str(qr.wxpay_qr_url ?? qr.wxpayQrUrl),
      instructions: str(qr.tip ?? qr.instructions),
    },
    bank_transfer: {
      enabled: bool(bank.enabled, false),
      account_name: str(bank.account_name ?? bank.accountName),
      bank_name: str(bank.bank_name ?? bank.bankName),
      account_number: str(bank.account_number ?? bank.accountNumber),
      instructions: str(bank.tip ?? bank.instructions),
    },
    card_redeem: {
      enabled: bool(card.enabled, true),
      shop_name: str(card.shopName ?? card.shop_name, '官方激活码商城'),
      buy_url: str(card.buyUrl ?? card.buy_url ?? card.purchaseUrl ?? card.purchase_url),
      instructions: str(
        card.tip ?? card.instructions,
        '请先前往合作商城购买激活码，返回本站输入即可实时到账。',
      ),
    },
    sandbox: {
      enabled: allowSandboxPay && bool(sandbox.enabled, false),
    },
  };
}

function normalizePaymentConfigsAdmin(raw: AnyRec): PaymentConfigsAdmin {
  const root = (raw.configs ?? raw.payment_configs ?? raw) as AnyRec;
  const epay = (root.epay ?? {}) as AnyRec;
  const qr = (root.qrcode ?? {}) as AnyRec;
  const bank = (root.bank_transfer ?? root.bankTransfer ?? {}) as AnyRec;
  const card = (root.card_redeem ?? root.cardRedeem ?? {}) as AnyRec;

  return {
    redeemOnly: bool(raw.redeemOnly ?? raw.redeem_only ?? root.redeemOnly ?? root.redeem_only, true),
    epay: {
      enabled: bool(epay.enabled, false),
      gateway_url: str(epay.gateway_url ?? epay.gatewayUrl),
      merchant_id: str(epay.merchant_id ?? epay.merchantId ?? epay.pid),
      has_merchant_key: bool(epay.has_merchant_key ?? epay.hasMerchantKey),
      alipay_enabled: bool(epay.enableAlipay ?? epay.alipay_enabled ?? epay.alipayEnabled, false),
      wxpay_enabled: bool(epay.enableWxpay ?? epay.wxpay_enabled ?? epay.wxpayEnabled, false),
    },
    qrcode: {
      enabled: bool(qr.enabled, false),
      alipay_enabled: bool(qr.alipay_enabled ?? qr.alipayEnabled, false),
      wxpay_enabled: bool(qr.wxpay_enabled ?? qr.wxpayEnabled, false),
      alipay_qr_url: str(qr.alipay_qr_url ?? qr.alipayQrUrl),
      wxpay_qr_url: str(qr.wxpay_qr_url ?? qr.wxpayQrUrl),
      instructions: str(qr.tip ?? qr.instructions),
    },
    bank_transfer: {
      enabled: bool(bank.enabled, false),
      account_name: str(bank.account_name ?? bank.accountName),
      bank_name: str(bank.bank_name ?? bank.bankName),
      account_number: str(bank.account_number ?? bank.accountNumber),
      instructions: str(bank.tip ?? bank.instructions),
    },
    card_redeem: {
      enabled: bool(card.enabled, true),
      shop_name: str(card.shopName ?? card.shop_name, '官方激活码商城'),
      buy_url: str(card.buyUrl ?? card.buy_url ?? card.purchaseUrl ?? card.purchase_url),
      instructions: str(
        card.tip ?? card.instructions,
        '请先前往合作商城购买激活码，返回本站输入即可实时到账。',
      ),
    },
  };
}

export const api = {
  // Public
  async getPublicConfig(): Promise<PublicConfig> {
    const res = await request<AnyRec>('/api/public/config');
    const redeemOnly = bool(res.redeemOnly ?? res.redeem_only, true);
    const redeemShop = normalizeRedeemShop(
      (res.redeemShop ?? res.redeem_shop) as AnyRec | undefined,
    );
    return {
      siteName: str(res.siteName ?? res.site_name, '星映工坊 AstraFrame AI'),
      allowDemoAccounts: bool(res.allowDemoAccounts ?? res.allow_demo_accounts, false),
      allowSandboxPay: bool(res.allowSandboxPay ?? res.allow_sandbox_pay, false),
      redeemOnly,
      redeem_only: redeemOnly,
      redeemShop,
      mode: str(res.mode, 'production'),
    };
  },

  async getPublicStore(): Promise<PublicStoreResponse> {
    const res = await request<AnyRec>('/api/public/store');
    const rawCfg = (res.config ?? {}) as AnyRec;
    const rawPm = (res.paymentMethods ?? res.payment_methods) as AnyRec | undefined;
    const rawCard = ((rawPm?.card_redeem ?? rawPm?.cardRedeem) ?? undefined) as AnyRec | undefined;
    const redeemOnly = bool(
      res.redeemOnly ?? res.redeem_only ?? rawCfg.redeemOnly ?? rawCfg.redeem_only,
      true,
    );
    const redeemShop = normalizeRedeemShop(
      (res.redeemShop ?? res.redeem_shop ?? rawCfg.redeemShop ?? rawCfg.redeem_shop) as
        | AnyRec
        | undefined,
      rawCard,
    );
    const config: PublicConfig = {
      siteName: str(rawCfg.siteName ?? rawCfg.site_name, '星映工坊 AstraFrame AI'),
      allowDemoAccounts: bool(rawCfg.allowDemoAccounts ?? rawCfg.allow_demo_accounts, false),
      allowSandboxPay: bool(rawCfg.allowSandboxPay ?? rawCfg.allow_sandbox_pay, false),
      redeemOnly,
      redeem_only: redeemOnly,
      redeemShop,
      mode: str(rawCfg.mode, 'production'),
    };
    const models = unwrapList<AnyRec>(res.models ?? [], ['models']).map(normalizeModel);
    const products = unwrapList<AnyRec>(res.products ?? [], ['products']).map((p) => {
      const normalized = normalizeStoreProduct(p);
      const effectiveBuyUrl = normalized.buyUrl || redeemShop.buyUrl;
      return {
        ...normalized,
        buyUrl: effectiveBuyUrl,
        buy_url: effectiveBuyUrl,
      };
    });
    const paymentMethods = normalizePublicPaymentMethods(rawPm, config.allowSandboxPay);
    return {
      config,
      models,
      products,
      paymentMethods,
      redeemOnly,
      redeem_only: redeemOnly,
      redeemShop,
      catalog_version: str(res.catalogVersion ?? res.catalog_version) || undefined,
      last_synced_at: (res.lastSyncedAt ?? res.last_synced_at ?? null) as string | null,
    };
  },

  async getPublicModels(unitType?: 'image' | 'video'): Promise<ModelItem[]> {
    const qs = unitType ? `?unit_type=${unitType}` : '';
    const res = await request<unknown>(`/api/public/models${qs}`);
    return unwrapList<AnyRec>(res, ['models', 'items']).map(normalizeModel);
  },

  async getPublicModelsCatalog(unitType?: 'image' | 'video'): Promise<{
    models: ModelItem[];
    catalogVersion?: string;
    lastSyncedAt?: string | null;
  }> {
    const qs = unitType ? `?unit_type=${unitType}` : '';
    const res = await request<AnyRec>(`/api/public/models${qs}`);
    return {
      models: unwrapList<AnyRec>(res, ['models', 'items']).map(normalizeModel),
      catalogVersion: str(res.catalogVersion ?? res.catalog_version) || undefined,
      lastSyncedAt: (res.lastSyncedAt ?? res.last_synced_at ?? null) as string | null,
    };
  },

  async getPublicPackages(): Promise<PackageItem[]> {
    const res = await request<unknown>('/api/public/packages');
    return unwrapList<PackageItem>(res, ['packages', 'items']);
  },

  async estimateCost(payload: EstimateRequest): Promise<EstimateResult> {
    const res = await request<AnyRec>('/api/public/estimate', {
      method: 'POST',
      body: {
        ...payload,
        ...(payload.with_audio !== undefined ? { withAudio: payload.with_audio } : {}),
      },
      skipCsrf: true,
    });
    const rawMatched = res.matched_bucket ?? res.matchedBucket;
    const matchedObj =
      rawMatched && typeof rawMatched === 'object' && !Array.isArray(rawMatched)
        ? (rawMatched as AnyRec)
        : null;
    const matchedKey =
      str(
        res.matched_bucket_key ??
          res.matchedBucketKey ??
          matchedObj?.bucketKey ??
          matchedObj?.bucket_key ??
          (typeof rawMatched === 'string' ? rawMatched : ''),
      ) || null;
    const matchedName =
      str(
        res.matched_bucket_name ??
          res.matchedBucketName ??
          matchedObj?.bucketLabel ??
          matchedObj?.bucket_label ??
          matchedObj?.bucketName ??
          matchedObj?.bucket_name,
      ) || null;
    const matchedRemaining =
      matchedObj && matchedObj.remaining !== undefined
        ? num(matchedObj.remaining)
        : res.available_quota_units !== undefined || res.availableQuotaUnits !== undefined
          ? num(res.available_quota_units ?? res.availableQuotaUnits)
          : null;

    const estUnitType = (res.unit_type ?? res.unitType ?? 'image') as UnitType;
    const rawEstUnitLabel = str(res.unit_label ?? res.unitLabel);
    const rawEstBillingUnit = str(res.billing_unit ?? res.billingUnit);
    const estBillingUnit =
      rawEstBillingUnit ||
      (estUnitType === 'image'
        ? 'per_image'
        : rawEstUnitLabel === '条'
          ? 'per_video'
          : 'per_second');
    const estUnitLabel =
      rawEstUnitLabel ||
      (estUnitType === 'image' ? '张' : estBillingUnit === 'per_video' ? '条' : '秒');

    return {
      ...(res as unknown as EstimateResult),
      unit_type: estUnitType,
      billing_unit: estBillingUnit,
      billingUnit: estBillingUnit,
      unit_label: estUnitLabel,
      with_audio:
        res.with_audio !== undefined || res.withAudio !== undefined
          ? bool(res.with_audio ?? res.withAudio, true)
          : undefined,
      supports_audio:
        res.supports_audio !== undefined || res.supportsAudio !== undefined
          ? bool(res.supports_audio ?? res.supportsAudio)
          : undefined,
      supported_resolutions: parseStringArray(res.supported_resolutions ?? res.supportedResolutions),
      available_quota_units:
        res.available_quota_units !== undefined || res.availableQuotaUnits !== undefined
          ? num(res.available_quota_units ?? res.availableQuotaUnits)
          : undefined,
      matched_bucket_key: matchedKey,
      matched_bucket_name: matchedName,
      matched_bucket_remaining: matchedRemaining,
    };
  },

  // Auth
  async getMe(): Promise<AuthMeResponse> {
    const res = await request<AuthMeResponse & { organization: AnyRec; quotaBuckets?: unknown; quota_buckets?: unknown }>('/api/auth/me');
    return {
      ...res,
      organization: normalizeOrg(res.organization, res.quotaBuckets ?? res.quota_buckets),
    };
  },

  async register(payload: { org_name: string; email: string; password: string; name: string }) {
    const res = await request<AuthMeResponse & { organization: AnyRec }>('/api/auth/register', {
      method: 'POST',
      body: payload,
      skipCsrf: true,
    });
    return { ...res, organization: normalizeOrg(res.organization) };
  },

  async login(payload: { email: string; password: string; totp_code?: string }) {
    const res = await request<AuthMeResponse & { organization: AnyRec }>('/api/auth/login', {
      method: 'POST',
      body: payload,
      skipCsrf: true,
    });
    return { ...res, organization: normalizeOrg(res.organization) };
  },

  async adminLogin(payload: { email: string; password: string; totp_code?: string }) {
    const res = await request<
      AuthMeResponse & { organization?: AnyRec; org?: AnyRec }
    >('/api/admin/auth/login', {
      method: 'POST',
      body: payload,
      skipCsrf: true,
    });
    const rawOrg = (res.organization ?? res.org ?? {}) as AnyRec;
    return { ...res, organization: normalizeOrg(rawOrg) };
  },

  async logout() {
    return request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  },

  async logoutAll() {
    return request<{ ok: boolean; revoked_count?: number }>('/api/auth/logout-all', {
      method: 'POST',
    });
  },

  async changePassword(payload: { current_password: string; new_password: string }) {
    return request<{ ok: boolean; revoked_sessions?: number }>('/api/auth/change-password', {
      method: 'POST',
      body: payload,
    });
  },

  async setup2FA() {
    return request<{ secret: string; otpauth_url: string; issuer?: string; account?: string }>(
      '/api/auth/2fa/setup',
      { method: 'POST' },
    );
  },

  async verify2FA(code: string) {
    return request<{ ok: boolean; totp_enabled: boolean }>('/api/auth/2fa/verify', {
      method: 'POST',
      body: { code },
    });
  },

  async disable2FA(payload: { password: string; code: string }) {
    return request<{ ok: boolean; totp_enabled: boolean }>('/api/auth/2fa/disable', {
      method: 'POST',
      body: payload,
    });
  },

  // Console Overview & Jobs & Playground
  async getConsoleOverview(): Promise<ConsoleOverview> {
    const res = await request<AnyRec>('/api/console/overview');
    const buckets = normalizeQuotaBuckets(res.quotaBuckets ?? res.quota_buckets);
    const org = normalizeOrg((res.organization ?? {}) as AnyRec, buckets);
    const k = (res.kpis ?? {}) as AnyRec;
    return {
      organization: org,
      kpis: {
        balance_cents: num(k.balance_cents ?? org.balance_cents),
        frozen_cents: num(k.frozen_cents ?? org.frozen_cents),
        image_quota_remaining: num(
          k.image_quota_remaining ?? k.imageQuotaRemaining ?? org.image_quota_remaining,
        ),
        video_seconds_remaining: num(
          k.video_seconds_remaining ?? k.videoSecondsRemaining ?? org.video_seconds_remaining,
        ),
        video_seconds_frozen: num(
          k.video_seconds_frozen ?? k.videoSecondsFrozen ?? org.video_seconds_frozen,
        ),
        month_spend_cents: num(k.month_spend_cents),
        total_images_generated: num(k.total_images_generated),
        total_video_seconds: num(k.total_video_seconds),
        total_jobs: num(k.total_jobs),
        success_rate_pct: num(k.success_rate_pct, 100),
        active_api_keys: num(k.active_api_keys),
      },
      daily_series: (res.daily_series ?? []) as ConsoleOverview['daily_series'],
      recent_jobs: ((res.recent_jobs ?? []) as GenerationJob[]).map(normalizeGenerationJob),
      quota_buckets: buckets.length > 0 ? buckets : org.quota_buckets ?? [],
    };
  },

  async getConsoleJobs(params?: {
    unit_type?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ jobs: GenerationJob[]; total: number }> {
    const sp = new URLSearchParams();
    if (params?.unit_type) sp.set('unit_type', params.unit_type);
    if (params?.status) sp.set('status', params.status);
    if (params?.limit) sp.set('limit', String(params.limit));
    if (params?.offset) sp.set('offset', String(params.offset));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const res = await request<{ jobs?: GenerationJob[]; total?: number } | GenerationJob[]>(
      `/api/console/jobs${qs}`,
    );
    if (Array.isArray(res)) {
      const jobs = res.map(normalizeGenerationJob);
      return { jobs, total: jobs.length };
    }
    const jobs = (res.jobs ?? []).map(normalizeGenerationJob);
    return { jobs, total: res.total ?? jobs.length };
  },

  async getConsoleJob(id: string): Promise<GenerationJob> {
    const res = await request<GenerationJob | { job: GenerationJob }>(
      `/api/console/jobs/${encodeURIComponent(id)}`,
    );
    return normalizeGenerationJob('job' in res ? res.job : res);
  },

  // Batch Concurrent Image Studio
  async createBatchJob(
    payload: CreateBatchPayload,
    idempotencyKey?: string,
  ): Promise<BatchDetailResponse> {
    const rawAspect = payload.aspect_ratio ?? payload.aspectRatio;
    const isAutoRatio = Boolean(payload.autoRatio ?? payload.auto_ratio) || rawAspect === 'auto';
    const aspectRatio = rawAspect && rawAspect !== 'auto' ? rawAspect : undefined;
    const repeatCount = payload.repeatCount ?? payload.repeat_count;
    const referenceAssetIds = payload.reference_asset_ids ?? payload.referenceAssetIds;
    const bodyPayload: Record<string, unknown> = {
      ...payload,
      model_id: payload.modelId,
      autoRatio: isAutoRatio,
      ...(payload.negativePrompt !== undefined
        ? { negative_prompt: payload.negativePrompt }
        : {}),
      ...(aspectRatio ? { aspect_ratio: aspectRatio, aspectRatio } : {}),
      ...(repeatCount && repeatCount > 1 ? { repeatCount, repeat_count: repeatCount } : {}),
      ...(referenceAssetIds && referenceAssetIds.length > 0
        ? { reference_asset_ids: referenceAssetIds }
        : {}),
    };
    if (rawAspect === 'auto') {
      delete bodyPayload.aspect_ratio;
      delete bodyPayload.aspectRatio;
    }
    const res = await request<AnyRec>('/api/console/batches', {
      method: 'POST',
      body: bodyPayload,
      idempotencyKey: idempotencyKey ?? generateIdempotencyKey('batch'),
    });
    const rawBatch = (res.batch ?? res) as AnyRec;
    const rawItems = unwrapList<AnyRec>(res.items ?? [], ['items']);
    return {
      batch: normalizeBatchJob(rawBatch, res.reference_assets ?? res.referenceAssets),
      items: rawItems.map(normalizeBatchItem),
    };
  },

  async listBatchJobs(limit = 20): Promise<BatchJob[]> {
    const qs = limit > 0 ? `?limit=${Math.min(100, Math.max(1, Math.round(limit)))}` : '';
    const res = await request<unknown>(`/api/console/batches${qs}`);
    return unwrapList<AnyRec>(res, ['batches', 'items']).map((item) => normalizeBatchJob(item));
  },

  async getBatchJob(id: string): Promise<BatchDetailResponse> {
    const res = await request<AnyRec>(`/api/console/batches/${encodeURIComponent(id)}`);
    const rawBatch = (res.batch ?? res) as AnyRec;
    const rawItems = unwrapList<AnyRec>(res.items ?? [], ['items']);
    return {
      batch: normalizeBatchJob(rawBatch, res.reference_assets ?? res.referenceAssets),
      items: rawItems.map(normalizeBatchItem),
    };
  },

  async cancelBatchJob(id: string): Promise<BatchDetailResponse> {
    const res = await request<AnyRec>(
      `/api/console/batches/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        body: {},
      },
    );
    const rawBatch = (res.batch ?? res) as AnyRec;
    const rawItems = unwrapList<AnyRec>(res.items ?? [], ['items']);
    return {
      batch: normalizeBatchJob(rawBatch, res.reference_assets ?? res.referenceAssets),
      items: rawItems.map(normalizeBatchItem),
    };
  },

  async retryBatchFailed(
    id: string,
  ): Promise<BatchDetailResponse & { retriedCount: number }> {
    const res = await request<AnyRec>(
      `/api/console/batches/${encodeURIComponent(id)}/retry-failed`,
      {
        method: 'POST',
        body: {},
      },
    );
    const rawBatch = (res.batch ?? res) as AnyRec;
    const rawItems = unwrapList<AnyRec>(res.items ?? [], ['items']);
    return {
      batch: normalizeBatchJob(rawBatch, res.reference_assets ?? res.referenceAssets),
      items: rawItems.map(normalizeBatchItem),
      retriedCount: num(res.retriedCount ?? res.retried_count),
    };
  },

  getBatchDownloadZipUrl(id: string): string {
    return `/api/console/batches/${encodeURIComponent(id)}/download-zip`;
  },

  async generatePlaygroundImage(
    payload: {
      model_id: string;
      prompt: string;
      negative_prompt?: string;
      resolution: string;
      n: number;
      style?: string;
    },
    idempotencyKey?: string,
  ): Promise<{
    job: GenerationJob;
    balance_cents?: number;
    frozen_cents?: number;
    image_quota_remaining?: number;
    quota_buckets?: QuotaBucketItem[];
    billing_mode?: string;
  }> {
    const res = await request<AnyRec>('/api/console/playground/image', {
      method: 'POST',
      body: payload,
      idempotencyKey: idempotencyKey ?? generateIdempotencyKey('img'),
    });
    const buckets = normalizeQuotaBuckets(res.quotaBuckets ?? res.quota_buckets);
    return {
      job: normalizeGenerationJob((res.job ?? res) as GenerationJob),
      balance_cents: res.balance_cents !== undefined ? num(res.balance_cents) : undefined,
      frozen_cents: res.frozen_cents !== undefined ? num(res.frozen_cents) : undefined,
      image_quota_remaining:
        res.image_quota_remaining !== undefined || res.imageQuotaRemaining !== undefined
          ? num(res.image_quota_remaining ?? res.imageQuotaRemaining)
          : undefined,
      quota_buckets: buckets.length > 0 ? buckets : undefined,
      billing_mode: str(res.billing_mode ?? res.billingMode) || undefined,
    };
  },

  async generatePlaygroundVideo(
    payload: {
      model_id: string;
      prompt: string;
      negative_prompt?: string;
      resolution: string;
      duration_seconds: number;
      with_audio?: boolean;
      fps?: number;
      style?: string;
    },
    idempotencyKey?: string,
  ): Promise<{
    job: GenerationJob;
    balance_cents?: number;
    frozen_cents?: number;
    video_seconds_remaining?: number;
    video_seconds_frozen?: number;
    quota_buckets?: QuotaBucketItem[];
    billing_mode?: string;
  }> {
    const res = await request<AnyRec>('/api/console/playground/video', {
      method: 'POST',
      body: {
        ...payload,
        ...(payload.with_audio !== undefined ? { withAudio: payload.with_audio } : {}),
      },
      idempotencyKey: idempotencyKey ?? generateIdempotencyKey('vid'),
    });
    const buckets = normalizeQuotaBuckets(res.quotaBuckets ?? res.quota_buckets);
    return {
      job: normalizeGenerationJob((res.job ?? res) as GenerationJob),
      balance_cents: res.balance_cents !== undefined ? num(res.balance_cents) : undefined,
      frozen_cents: res.frozen_cents !== undefined ? num(res.frozen_cents) : undefined,
      video_seconds_remaining:
        res.video_seconds_remaining !== undefined || res.videoSecondsRemaining !== undefined
          ? num(res.video_seconds_remaining ?? res.videoSecondsRemaining)
          : undefined,
      video_seconds_frozen:
        res.video_seconds_frozen !== undefined || res.videoSecondsFrozen !== undefined
          ? num(res.video_seconds_frozen ?? res.videoSecondsFrozen)
          : undefined,
      quota_buckets: buckets.length > 0 ? buckets : undefined,
      billing_mode: str(res.billing_mode ?? res.billingMode) || undefined,
    };
  },

  // API Keys
  async getApiKeys(): Promise<ApiKeyItem[]> {
    const res = await request<unknown>('/api/console/keys');
    return unwrapList<ApiKeyItem>(res, ['keys', 'api_keys', 'items']);
  },

  async createApiKey(payload: {
    name: string;
    scopes: string[];
    rate_limit_rpm: number;
    monthly_limit_cents: number | null;
    allowed_ips: string[];
  }): Promise<{ api_key: ApiKeyItem; plain_key: string }> {
    return request<{ api_key: ApiKeyItem; plain_key: string }>('/api/console/keys', {
      method: 'POST',
      body: payload,
    });
  },

  async updateApiKey(
    id: string,
    payload: Partial<{
      name: string;
      status: 'active' | 'disabled';
      scopes: string[];
      rate_limit_rpm: number;
      monthly_limit_cents: number | null;
      allowed_ips: string[];
    }>,
  ): Promise<{ api_key: ApiKeyItem }> {
    return request<{ api_key: ApiKeyItem }>(`/api/console/keys/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: payload,
    });
  },

  async revokeApiKey(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/console/keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Webhooks
  async getWebhooks(): Promise<WebhookEndpoint[]> {
    const res = await request<unknown>('/api/console/webhooks');
    return unwrapList<WebhookEndpoint>(res, ['webhooks', 'items']);
  },

  async createWebhook(payload: {
    url: string;
    events: string[];
    description?: string;
  }): Promise<{ webhook: WebhookEndpoint }> {
    return request<{ webhook: WebhookEndpoint }>('/api/console/webhooks', {
      method: 'POST',
      body: payload,
    });
  },

  async deleteWebhook(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/console/webhooks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async testWebhook(id: string): Promise<{
    ok?: boolean;
    delivered?: boolean;
    status_code?: number | null;
    signature_header?: string;
    error?: string | null;
  }> {
    const res = await request<
      | {
          delivery: {
            delivered: boolean;
            status_code: number | null;
            error: string | null;
            signature_header?: string;
          };
        }
      | { ok?: boolean; delivered?: boolean; status_code?: number; error?: string }
    >(`/api/console/webhooks/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    });
    return 'delivery' in res ? res.delivery : res;
  },

  // Sessions & Audit
  async getSessions(): Promise<UserSession[]> {
    const res = await request<unknown>('/api/console/sessions');
    return unwrapList<UserSession>(res, ['sessions', 'items']);
  },

  async revokeSession(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/console/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async getConsoleAuditLogs(limit = 50): Promise<AuditLogItem[]> {
    const res = await request<unknown>(`/api/console/audit-logs?limit=${limit}`);
    return unwrapList<AuditLogItem>(res, ['logs', 'audit_logs', 'items']);
  },

  // Billing
  async getBillingSummary(): Promise<BillingSummary> {
    const res = await request<AnyRec>('/api/billing/summary');
    return {
      balance_cents: num(res.balance_cents),
      frozen_cents: num(res.frozen_cents),
      image_quota_remaining: num(res.image_quota_remaining ?? res.imageQuotaRemaining),
      video_seconds_remaining: num(res.video_seconds_remaining ?? res.videoSecondsRemaining),
      video_seconds_frozen: num(res.video_seconds_frozen ?? res.videoSecondsFrozen),
      quota_buckets: normalizeQuotaBuckets(res.quotaBuckets ?? res.quota_buckets),
      discount_bps: num(res.discount_bps, 10000),
      total_topup_cents: num(res.total_topup_cents),
      total_spend_cents: num(res.total_spend_cents),
      month_spend_cents: num(res.month_spend_cents),
      total_refund_cents: num(res.total_refund_cents),
    };
  },

  async getBillingLedger(params?: {
    type?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ entries: LedgerEntry[]; total: number }> {
    const sp = new URLSearchParams();
    if (params?.type && params.type !== 'all') sp.set('type', params.type);
    if (params?.limit) sp.set('limit', String(params.limit));
    if (params?.offset) sp.set('offset', String(params.offset));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const res = await request<{ entries?: LedgerEntry[]; total?: number } | LedgerEntry[]>(
      `/api/billing/ledger${qs}`,
    );
    if (Array.isArray(res)) return { entries: res, total: res.length };
    return { entries: res.entries ?? [], total: res.total ?? (res.entries?.length ?? 0) };
  },

  async getBillingOrders(): Promise<BillingOrder[]> {
    const res = await request<unknown>('/api/billing/orders');
    return unwrapList<BillingOrder>(res, ['orders', 'items']);
  },

  async getBillingOrder(id: string): Promise<BillingOrder> {
    const res = await request<BillingOrder | { order: BillingOrder }>(
      `/api/billing/orders/${encodeURIComponent(id)}`,
    );
    return 'order' in res ? res.order : res;
  },

  async createBillingOrder(payload: {
    product_id?: string;
    package_id?: string;
    amount_cents?: number;
    payment_method?: 'sandbox' | 'bank_transfer' | string;
    payment_channel?: PaymentChannel;
    bank_reference?: string;
    external_trade_no?: string;
    payer_note?: string;
    note?: string;
  }): Promise<{
    order: BillingOrder;
    pay_url?: string | null;
    sandbox_payment?: { signature: string; timestamp: number };
  }> {
    const res = await request<AnyRec>('/api/billing/orders', {
      method: 'POST',
      body: {
        ...payload,
        productId: payload.product_id,
        packageId: payload.package_id,
        customAmountCents: payload.amount_cents,
        paymentChannel: payload.payment_channel,
        externalTradeNo: payload.external_trade_no ?? payload.bank_reference,
        payerNote: payload.payer_note ?? payload.note,
      },
      idempotencyKey: generateIdempotencyKey('ord'),
    });
    const order = res.order as BillingOrder;
    const payUrl = (res.pay_url ?? res.payUrl ?? order?.pay_url ?? null) as string | null;
    return {
      order,
      pay_url: payUrl,
      sandbox_payment: res.sandbox_payment as { signature: string; timestamp: number } | undefined,
    };
  },

  async sandboxPayOrder(
    orderId: string,
    payload: { signature: string; timestamp: string | number },
  ): Promise<{ order: BillingOrder; balance_cents: number; already_paid?: boolean }> {
    return request<{ order: BillingOrder; balance_cents: number; already_paid?: boolean }>(
      `/api/billing/orders/${encodeURIComponent(orderId)}/sandbox-pay`,
      {
        method: 'POST',
        body: payload,
        idempotencyKey: generateIdempotencyKey('pay'),
      },
    );
  },

  async redeemCode(code: string): Promise<RedeemCodeResult> {
    const res = await request<AnyRec>('/api/billing/redeem', {
      method: 'POST',
      body: { code: code.trim().toUpperCase() },
    });
    const creditedCents = num(res.creditedCents ?? res.credited_cents ?? res.credit_cents);
    const balanceAfterCents = num(
      res.balanceAfterCents ?? res.balance_after_cents ?? res.balance_cents,
    );
    const allowedModels = parseStringArray(
      res.allowedModels ?? res.allowed_models ?? res.allowed_models_json,
    );
    const allowedModelItems = normalizeAllowedModelItems(
      res.allowedModelItems ?? res.allowed_model_items,
    );
    const quotaBuckets = normalizeQuotaBuckets(res.quotaBuckets ?? res.quota_buckets);
    return {
      ok: bool(res.ok, true),
      code: str(res.code, code.trim().toUpperCase()),
      productId: (res.productId ?? res.product_id ?? null) as string | null,
      productName: str(res.productName ?? res.product_name) || undefined,
      productType: str(res.productType ?? res.product_type) || undefined,
      creditedCents,
      credit_cents: creditedCents,
      grantImageUnits: num(res.grantImageUnits ?? res.grant_image_units),
      grantVideoSeconds: num(res.grantVideoSeconds ?? res.grant_video_seconds),
      quotaBucket: str(res.quotaBucket ?? res.quota_bucket) || undefined,
      allowedModels: allowedModels.length > 0 ? allowedModels : ['*'],
      allowedModelItems,
      balanceAfterCents,
      balance_cents: balanceAfterCents,
      imageQuotaRemaining: num(res.imageQuotaRemaining ?? res.image_quota_remaining),
      videoSecondsRemaining: num(res.videoSecondsRemaining ?? res.video_seconds_remaining),
      quotaBuckets: quotaBuckets.length > 0 ? quotaBuckets : undefined,
    };
  },

  async getMyRedemptions(): Promise<UserRedemptionRecord[]> {
    const res = await request<unknown>('/api/billing/redemptions');
    return unwrapList<AnyRec>(res, ['redemptions', 'codes', 'items']).map(
      normalizeUserRedemptionRecord,
    );
  },

  async getInvoices(): Promise<InvoiceItem[]> {
    const res = await request<unknown>('/api/billing/invoices');
    return unwrapList<InvoiceItem>(res, ['invoices', 'items']);
  },

  async createInvoice(payload: {
    title: string;
    tax_id: string;
    email: string;
    amount_cents: number;
    invoice_type?: 'vat_normal' | 'vat_special';
  }) {
    return request<{ invoice: InvoiceItem }>('/api/billing/invoices', {
      method: 'POST',
      body: payload,
    });
  },

  // ======================== Admin ========================
  async getAdminOverview(): Promise<AdminOverview> {
    const res = await request<AnyRec>('/api/admin/overview');
    const k = (res.kpis ?? res) as AnyRec;
    return {
      kpis: {
        total_organizations: num(k.total_organizations),
        active_models: num(k.active_models),
        active_channels_count: num(k.active_channels_count ?? k.activeChannelsCount),
        pending_bank_orders: num(k.pending_bank_orders ?? k.pending_orders_count ?? k.pendingOrdersCount),
        pending_orders_count: num(k.pending_orders_count ?? k.pendingOrdersCount ?? k.pending_bank_orders),
        total_paid_revenue_cents: num(k.total_paid_revenue_cents),
        total_platform_spend_cents: num(k.total_platform_spend_cents),
        estimated_cost_cents: num(k.estimated_cost_cents ?? k.estimatedCostCents),
        estimated_gross_profit_cents: num(
          k.estimated_gross_profit_cents ??
            k.estimatedGrossProfitCents ??
            Math.max(0, num(k.total_platform_spend_cents) - num(k.estimated_cost_cents ?? k.estimatedCostCents)),
        ),
        total_images_generated: num(k.total_images_generated),
        total_video_seconds: num(k.total_video_seconds),
        total_jobs: num(k.total_jobs),
      },
      daily_series: (res.daily_series ?? []) as AdminOverview['daily_series'],
    };
  },

  // Admin: Upstream Channels
  async getAdminChannels(): Promise<UpstreamChannel[]> {
    const res = await request<unknown>('/api/admin/channels');
    return unwrapList<AnyRec>(res, ['channels', 'items']).map(normalizeChannel);
  },

  async createAdminChannel(payload: {
    name: string;
    channel_type: ChannelType;
    protocol: ChannelProtocol;
    base_url: string;
    auth_header: string;
    auth_prefix: string;
    api_key?: string;
    default_headers: Record<string, string>;
    request_template: Record<string, unknown>;
    response_mapping: Record<string, unknown>;
    cost_per_unit_cents: number;
    weight: number;
    timeout_ms: number;
    enabled: boolean;
    auto_sync_enabled?: boolean;
    sync_interval_sec?: number;
    model_filter_include?: string;
    model_filter_exclude?: string;
    discoveredModels?: string[];
  }): Promise<{ channel: UpstreamChannel; syncReport?: ChannelSyncReport | null }> {
    const res = await request<AnyRec>('/api/admin/channels', {
      method: 'POST',
      body: {
        ...payload,
        ...(payload.auto_sync_enabled !== undefined
          ? { autoSyncEnabled: payload.auto_sync_enabled }
          : {}),
        ...(payload.sync_interval_sec !== undefined
          ? { syncIntervalSec: payload.sync_interval_sec }
          : {}),
        ...(payload.model_filter_include !== undefined
          ? { modelFilterInclude: payload.model_filter_include }
          : {}),
        ...(payload.model_filter_exclude !== undefined
          ? { modelFilterExclude: payload.model_filter_exclude }
          : {}),
      },
    });
    const rawReport = (res.syncReport ?? res.sync_report) as AnyRec | undefined;
    return {
      channel: normalizeChannel((res.channel ?? res) as AnyRec),
      syncReport: rawReport ? normalizeChannelSyncReport(rawReport) : null,
    };
  },

  async updateAdminChannel(
    id: string,
    payload: Partial<{
      name: string;
      channel_type: ChannelType;
      protocol: ChannelProtocol;
      base_url: string;
      auth_header: string;
      auth_prefix: string;
      api_key: string;
      default_headers: Record<string, string>;
      request_template: Record<string, unknown>;
      response_mapping: Record<string, unknown>;
      cost_per_unit_cents: number;
      weight: number;
      timeout_ms: number;
      enabled: boolean;
      auto_sync_enabled: boolean;
      sync_interval_sec: number;
      model_filter_include: string;
      model_filter_exclude: string;
      discoveredModels: string[];
    }>,
  ): Promise<{ channel: UpstreamChannel; syncReport?: ChannelSyncReport | null }> {
    const res = await request<AnyRec>(`/api/admin/channels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: {
        ...payload,
        ...(payload.auto_sync_enabled !== undefined
          ? { autoSyncEnabled: payload.auto_sync_enabled }
          : {}),
        ...(payload.sync_interval_sec !== undefined
          ? { syncIntervalSec: payload.sync_interval_sec }
          : {}),
        ...(payload.model_filter_include !== undefined
          ? { modelFilterInclude: payload.model_filter_include }
          : {}),
        ...(payload.model_filter_exclude !== undefined
          ? { modelFilterExclude: payload.model_filter_exclude }
          : {}),
      },
    });
    const rawReport = (res.syncReport ?? res.sync_report) as AnyRec | undefined;
    return {
      channel: normalizeChannel((res.channel ?? res) as AnyRec),
      syncReport: rawReport ? normalizeChannelSyncReport(rawReport) : null,
    };
  },

  async syncAdminChannel(id: string): Promise<ChannelSyncReport> {
    const res = await request<AnyRec>(`/api/admin/channels/${encodeURIComponent(id)}/sync`, {
      method: 'POST',
      body: {},
    });
    return normalizeChannelSyncReport((res.report ?? res.result ?? res) as AnyRec);
  },

  async syncAllAdminChannels(): Promise<SyncAllReport> {
    const res = await request<AnyRec>('/api/admin/channels/sync-all', {
      method: 'POST',
      body: {},
    });
    const r = (res.report ?? res.result ?? res) as AnyRec;
    const rawReports = Array.isArray(r.reports) ? (r.reports as AnyRec[]) : [];
    return {
      syncedAt: str(r.syncedAt ?? r.synced_at, new Date().toISOString()),
      totalChannels: num(r.totalChannels ?? r.total_channels, rawReports.length),
      successChannels: num(r.successChannels ?? r.success_channels),
      added: parseStringArray(r.added),
      reactivated: parseStringArray(r.reactivated),
      deactivated: parseStringArray(r.deactivated),
      reports: rawReports.map(normalizeChannelSyncReport),
    };
  },

  async fetchAdminChannelModels(
    payload: FetchChannelModelsRequest,
  ): Promise<FetchChannelModelsResult> {
    const res = await request<AnyRec>('/api/admin/channels/fetch-models', {
      method: 'POST',
      body: {
        ...payload,
        ...(payload.channelType ? { channel_type: payload.channelType } : {}),
        ...(payload.modelFilterInclude !== undefined
          ? { model_filter_include: payload.modelFilterInclude }
          : {}),
        ...(payload.modelFilterExclude !== undefined
          ? { model_filter_exclude: payload.modelFilterExclude }
          : {}),
      },
    });
    const r = (res.result ?? res) as AnyRec;
    const rawHttp = r.httpStatus ?? r.http_status;
    const httpStatus = rawHttp !== undefined && rawHttp !== null ? num(rawHttp) : null;
    const rawModels = r.models ?? r.availableModels ?? r.available_models;
    const models = Array.isArray(rawModels)
      ? Array.from(
          new Set(
            rawModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0),
          ),
        )
      : [];
    return {
      ok: bool(r.ok),
      httpStatus,
      latencyMs: num(r.latencyMs ?? r.latency_ms),
      models,
      filteredOutCount:
        r.filteredOutCount !== undefined || r.filtered_out_count !== undefined
          ? num(r.filteredOutCount ?? r.filtered_out_count)
          : undefined,
      endpointPathHint:
        str(r.endpointPathHint ?? r.endpoint_path_hint) || null,
      sanitizedSummary: str(
        r.sanitizedSummary ?? r.sanitized_summary ?? r.message,
        models.length > 0 ? `成功拉取 ${models.length} 个上游模型` : '拉取完成',
      ),
    };
  },

  async runAdminPlaygroundTest(
    payload: AdminPlaygroundTestRequest & { withAudio?: boolean },
  ): Promise<AdminPlaygroundTestResult> {
    const res = await request<AnyRec>('/api/admin/playground/test', {
      method: 'POST',
      body: payload,
    });
    return normalizeAdminPlaygroundTestResult((res.result ?? res) as AnyRec, {
      mode: payload.mode,
      upstreamModel: payload.upstreamModel,
      modelId: payload.modelId,
      resolution: payload.resolution,
      prompt: payload.prompt,
    });
  },

  async getAdminPlaygroundTestStatus(testId: string): Promise<AdminPlaygroundTestResult> {
    const res = await request<AnyRec>(
      `/api/admin/playground/test/${encodeURIComponent(testId)}`,
    );
    return normalizeAdminPlaygroundTestResult((res.result ?? res) as AnyRec, {
      mode: 'video',
    });
  },

  async deleteAdminChannel(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/admin/channels/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async testAdminChannel(
    id: string,
    payload?: { mode?: 'connectivity' | 'generate'; model?: string; prompt?: string },
  ): Promise<ChannelTestResult> {
    const res = await request<AnyRec>(`/api/admin/channels/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: payload ?? { mode: 'connectivity' },
    });
    const r = (res.result ?? res) as AnyRec;
    const rawHttp = r.httpStatus ?? r.http_status;
    const httpStatus = rawHttp !== undefined && rawHttp !== null ? num(rawHttp) : null;
    const rawPreview = r.extractedPreview ?? r.extracted_preview ?? null;

    let availableModels: string[] = [];
    let extractedPreviewText: string | null = null;

    const topModels = r.availableModels ?? r.available_models;
    if (Array.isArray(topModels)) {
      availableModels = topModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
    }

    if (typeof rawPreview === 'string') {
      extractedPreviewText = rawPreview;
    } else if (rawPreview && typeof rawPreview === 'object' && !Array.isArray(rawPreview)) {
      const previewObj = rawPreview as Record<string, unknown>;
      const nestedModels = previewObj.availableModels ?? previewObj.available_models;
      if (Array.isArray(nestedModels) && availableModels.length === 0) {
        availableModels = nestedModels.filter(
          (m): m is string => typeof m === 'string' && m.trim().length > 0,
        );
      }
      const restEntries = Object.entries(previewObj).filter(
        ([k, v]) => k !== 'availableModels' && k !== 'available_models' && v !== undefined && v !== null && v !== '',
      );
      if (restEntries.length > 0) {
        extractedPreviewText = restEntries
          .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' · ');
      }
    }

    return {
      ok: bool(r.ok),
      httpStatus,
      latencyMs: num(r.latencyMs ?? r.latency_ms),
      availableModels: Array.from(new Set(availableModels)),
      extractedPreview: rawPreview as ChannelTestResult['extractedPreview'],
      extractedPreviewText,
      sanitizedSummary: str(r.sanitizedSummary ?? r.sanitized_summary ?? r.message, '探测完成'),
      testedAt: str(r.testedAt ?? r.tested_at, new Date().toISOString()),
    };
  },

  // Admin: Store Products
  async getAdminStoreProducts(): Promise<StoreProduct[]> {
    const res = await request<unknown>('/api/admin/store-products');
    return unwrapList<AnyRec>(res, ['products', 'items']).map(normalizeStoreProduct);
  },

  async createAdminStoreProduct(payload: {
    sku: string;
    name: string;
    subtitle: string;
    product_type: StoreProductType;
    price_cents: number;
    original_price_cents: number;
    grant_balance_cents: number;
    grant_image_units: number;
    grant_video_seconds: number;
    badge: string;
    features: string[];
    allowed_models?: string[];
    quota_bucket?: string;
    buy_url?: string;
    buyUrl?: string;
    sort_order: number;
    enabled: boolean;
  }): Promise<{ product: StoreProduct }> {
    const effectiveBuyUrl = payload.buyUrl ?? payload.buy_url;
    const res = await request<AnyRec>('/api/admin/store-products', {
      method: 'POST',
      body: {
        ...payload,
        ...(payload.allowed_models ? { allowedModels: payload.allowed_models } : {}),
        ...(payload.quota_bucket ? { quotaBucket: payload.quota_bucket } : {}),
        ...(effectiveBuyUrl !== undefined
          ? { buyUrl: effectiveBuyUrl, buy_url: effectiveBuyUrl }
          : {}),
      },
    });
    return { product: normalizeStoreProduct((res.product ?? res) as AnyRec) };
  },

  async updateAdminStoreProduct(
    id: string,
    payload: Partial<{
      sku: string;
      name: string;
      subtitle: string;
      product_type: StoreProductType;
      price_cents: number;
      original_price_cents: number;
      grant_balance_cents: number;
      grant_image_units: number;
      grant_video_seconds: number;
      badge: string;
      features: string[];
      allowed_models: string[];
      quota_bucket: string;
      buy_url: string;
      buyUrl: string;
      sort_order: number;
      enabled: boolean;
    }>,
  ): Promise<{ product: StoreProduct }> {
    const effectiveBuyUrl = payload.buyUrl ?? payload.buy_url;
    const res = await request<AnyRec>(`/api/admin/store-products/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: {
        ...payload,
        ...(payload.allowed_models ? { allowedModels: payload.allowed_models } : {}),
        ...(payload.quota_bucket ? { quotaBucket: payload.quota_bucket } : {}),
        ...(effectiveBuyUrl !== undefined
          ? { buyUrl: effectiveBuyUrl, buy_url: effectiveBuyUrl }
          : {}),
      },
    });
    return { product: normalizeStoreProduct((res.product ?? res) as AnyRec) };
  },

  async deleteAdminStoreProduct(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/admin/store-products/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Admin: Payment Configs
  async getAdminPaymentConfigs(): Promise<PaymentConfigsAdmin> {
    const res = await request<AnyRec>('/api/admin/payment-configs');
    return normalizePaymentConfigsAdmin(res);
  },

  async updateAdminPaymentConfigs(payload: {
    epay?: {
      enabled: boolean;
      gateway_url: string;
      merchant_id: string;
      merchant_key?: string;
      alipay_enabled: boolean;
      wxpay_enabled: boolean;
    };
    qrcode?: {
      enabled: boolean;
      alipay_enabled: boolean;
      wxpay_enabled: boolean;
      alipay_qr_url: string;
      wxpay_qr_url: string;
      instructions: string;
    };
    bank_transfer?: {
      enabled: boolean;
      account_name: string;
      bank_name: string;
      account_number: string;
      instructions: string;
    };
    card_redeem?: {
      enabled: boolean;
      shop_name?: string;
      buy_url: string;
      instructions: string;
    };
  }): Promise<PaymentConfigsAdmin> {
    const body: Record<string, unknown> = {};
    if (payload.epay) {
      body.epay = {
        enabled: payload.epay.enabled,
        gatewayUrl: payload.epay.gateway_url,
        merchantId: payload.epay.merchant_id,
        ...(payload.epay.merchant_key ? { merchantKey: payload.epay.merchant_key } : {}),
        enableAlipay: payload.epay.alipay_enabled,
        enableWxpay: payload.epay.wxpay_enabled,
      };
    }
    if (payload.qrcode) {
      body.qrcode = {
        enabled: payload.qrcode.enabled,
        alipayQrUrl: payload.qrcode.alipay_qr_url,
        wxpayQrUrl: payload.qrcode.wxpay_qr_url,
        tip: payload.qrcode.instructions,
      };
    }
    if (payload.bank_transfer) {
      body.bank_transfer = {
        enabled: payload.bank_transfer.enabled,
        accountName: payload.bank_transfer.account_name,
        bankName: payload.bank_transfer.bank_name,
        accountNumber: payload.bank_transfer.account_number,
        tip: payload.bank_transfer.instructions,
      };
    }
    if (payload.card_redeem) {
      body.card_redeem = {
        enabled: payload.card_redeem.enabled,
        ...(payload.card_redeem.shop_name !== undefined
          ? { shopName: payload.card_redeem.shop_name, shop_name: payload.card_redeem.shop_name }
          : {}),
        buyUrl: payload.card_redeem.buy_url,
        buy_url: payload.card_redeem.buy_url,
        purchaseUrl: payload.card_redeem.buy_url,
        tip: payload.card_redeem.instructions,
        instructions: payload.card_redeem.instructions,
      };
    }
    const res = await request<AnyRec>('/api/admin/payment-configs', {
      method: 'PUT',
      body,
    });
    return normalizePaymentConfigsAdmin(res);
  },

  // Admin: Admin API Keys
  async getAdminApiKeys(): Promise<AdminApiKeyItem[]> {
    const res = await request<unknown>('/api/admin/api-keys');
    return unwrapList<AdminApiKeyItem>(res, ['keys', 'api_keys', 'items']);
  },

  async createAdminApiKey(payload: {
    name: string;
    scopes: string[];
    rate_limit_rpm: number;
  }): Promise<{ api_key: AdminApiKeyItem; plain_key: string }> {
    const res = await request<AnyRec>('/api/admin/api-keys', {
      method: 'POST',
      body: payload,
    });
    return {
      api_key: (res.api_key ?? res.key) as AdminApiKeyItem,
      plain_key: str(res.plain_key ?? res.plainKey),
    };
  },

  async revokeAdminApiKey(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/admin/api-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Admin: Orgs / Models / Codes / Orders / Audit
  async getAdminOrgs(): Promise<AdminOrgItem[]> {
    const res = await request<unknown>('/api/admin/orgs');
    return unwrapList<AnyRec>(res, ['orgs', 'organizations', 'items']).map((o) => ({
      ...normalizeOrg(o),
      owner_email: str(o.owner_email) || undefined,
      owner_name: str(o.owner_name) || undefined,
      total_jobs: num(o.total_jobs),
    }));
  },

  async updateAdminOrg(id: string, payload: { status?: 'active' | 'suspended'; discount_bps?: number }) {
    return request<{ organization?: AdminOrgItem; org?: AdminOrgItem }>(
      `/api/admin/orgs/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: payload,
      },
    );
  },

  async adjustOrgBalance(id: string, payload: { amount_cents: number; reason: string }) {
    return request<{ organization?: AdminOrgItem; org?: AdminOrgItem; balance_cents?: number }>(
      `/api/admin/orgs/${encodeURIComponent(id)}/adjust-balance`,
      {
        method: 'POST',
        body: payload,
      },
    );
  },

  async getAdminModels(): Promise<ModelItem[]> {
    const res = await request<unknown>('/api/admin/models');
    return unwrapList<AnyRec>(res, ['models', 'items']).map(normalizeModel);
  },

  async createAdminModel(payload: {
    id: string;
    name: string;
    unit_type: 'image' | 'video';
    billing_unit?: 'per_image' | 'per_second' | 'per_video';
    price_per_unit_cents: number;
    description: string;
    badge?: string;
    sort_order?: number;
    provider_type: 'builtin' | 'openai_compatible' | 'custom_http';
    channel_id?: string | null;
    fallback_channel_id?: string | null;
    upstream_model_id?: string | null;
    upstream_url?: string;
    upstream_api_key?: string;
    pricing_matrix?: ModelPricingMatrix;
    supports_audio?: boolean;
    supported_resolutions?: string[];
    default_resolution?: string;
    quota_multipliers?: Record<string, number>;
    price_locked?: boolean;
    status?: 'active' | 'inactive';
  }) {
    const res = await request<AnyRec>('/api/admin/models', {
      method: 'POST',
      body: {
        ...payload,
        ...(payload.billing_unit ? { billingUnit: payload.billing_unit } : {}),
        ...(payload.pricing_matrix ? { pricingMatrix: payload.pricing_matrix } : {}),
        ...(payload.supports_audio !== undefined ? { supportsAudio: payload.supports_audio } : {}),
        ...(payload.supported_resolutions ? { supportedResolutions: payload.supported_resolutions } : {}),
        ...(payload.default_resolution ? { defaultResolution: payload.default_resolution } : {}),
        ...(payload.quota_multipliers ? { quotaMultipliers: payload.quota_multipliers } : {}),
        ...(payload.price_locked !== undefined ? { priceLocked: payload.price_locked } : {}),
      },
    });
    return { model: normalizeModel((res.model ?? res) as AnyRec) };
  },

  async updateAdminModel(
    id: string,
    payload: Partial<{
      name: string;
      billing_unit: 'per_image' | 'per_second' | 'per_video';
      price_per_unit_cents: number;
      description: string;
      badge: string;
      sort_order: number;
      status: 'active' | 'inactive';
      provider_type: 'builtin' | 'openai_compatible' | 'custom_http';
      channel_id: string | null;
      fallback_channel_id: string | null;
      upstream_model_id: string | null;
      upstream_url: string | null;
      upstream_api_key: string;
      pricing_matrix: ModelPricingMatrix;
      supports_audio: boolean;
      supported_resolutions: string[];
      default_resolution: string;
      quota_multipliers: Record<string, number>;
      price_locked: boolean;
    }>,
  ) {
    const res = await request<AnyRec>(`/api/admin/models/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: {
        ...payload,
        ...(payload.billing_unit ? { billingUnit: payload.billing_unit } : {}),
        ...(payload.pricing_matrix ? { pricingMatrix: payload.pricing_matrix } : {}),
        ...(payload.supports_audio !== undefined ? { supportsAudio: payload.supports_audio } : {}),
        ...(payload.supported_resolutions ? { supportedResolutions: payload.supported_resolutions } : {}),
        ...(payload.default_resolution ? { defaultResolution: payload.default_resolution } : {}),
        ...(payload.quota_multipliers ? { quotaMultipliers: payload.quota_multipliers } : {}),
        ...(payload.price_locked !== undefined ? { priceLocked: payload.price_locked } : {}),
      },
    });
    return { model: normalizeModel((res.model ?? res) as AnyRec) };
  },

  async listAdminCodes(params?: {
    status?: string;
    productId?: string;
    batchTag?: string;
    q?: string;
    limit?: number;
  }): Promise<AdminRedemptionCode[]> {
    const sp = new URLSearchParams();
    if (params?.status && params.status !== 'all') sp.set('status', params.status);
    if (params?.productId && params.productId !== 'all') sp.set('productId', params.productId);
    if (params?.batchTag) sp.set('batchTag', params.batchTag);
    if (params?.q && params.q.trim()) sp.set('q', params.q.trim());
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const res = await request<unknown>(`/api/admin/codes${qs}`);
    return unwrapList<AnyRec>(res, ['codes', 'items']).map(normalizeRedemptionCode);
  },

  async getAdminCodes(params?: {
    status?: string;
    productId?: string;
    batchTag?: string;
    q?: string;
    limit?: number;
  }): Promise<AdminRedemptionCode[]> {
    return this.listAdminCodes(params);
  },

  async createAdminCodesBatch(payload: {
    count: number;
    productId?: string;
    amountCents?: number;
    value_cents?: number;
    prefix?: string;
    note?: string;
    expiresAt?: string;
    expires_at?: string;
  }): Promise<{ batchTag: string; codes: AdminRedemptionCode[] }> {
    const amountCents = payload.amountCents ?? payload.value_cents;
    const expiresAt = payload.expiresAt ?? payload.expires_at;
    const body: Record<string, unknown> = {
      count: payload.count,
      ...(payload.productId ? { productId: payload.productId, product_id: payload.productId } : {}),
      ...(amountCents !== undefined
        ? { amountCents, amount_cents: amountCents, value_cents: amountCents }
        : {}),
      ...(payload.prefix ? { prefix: payload.prefix } : {}),
      ...(payload.note ? { note: payload.note } : {}),
      ...(expiresAt ? { expiresAt, expires_at: expiresAt } : {}),
    };
    const res = await request<AnyRec>('/api/admin/codes/batch', {
      method: 'POST',
      body,
    });
    const rawCodes = unwrapList<AnyRec>(res.codes ?? res, ['codes', 'items']);
    return {
      batchTag: str(res.batchTag ?? res.batch_tag),
      codes: rawCodes.map(normalizeRedemptionCode),
    };
  },

  async createBatchCodes(payload: {
    count: number;
    productId?: string;
    amountCents?: number;
    value_cents?: number;
    prefix?: string;
    note?: string;
    expiresAt?: string;
    expires_at?: string;
  }): Promise<{ batchTag: string; codes: AdminRedemptionCode[] }> {
    return this.createAdminCodesBatch(payload);
  },

  async revokeAdminCode(id: string): Promise<{ ok: boolean; code: AdminRedemptionCode }> {
    const res = await request<AnyRec>(`/api/admin/codes/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: {},
    });
    return {
      ok: bool(res.ok, true),
      code: normalizeRedemptionCode((res.code ?? res) as AnyRec),
    };
  },

  getAdminCodesExportUrl(params: {
    format: 'txt' | 'csv';
    status?: string;
    productId?: string;
    batchTag?: string;
    q?: string;
  }): string {
    const sp = new URLSearchParams();
    sp.set('format', params.format);
    if (params.status && params.status !== 'all') sp.set('status', params.status);
    if (params.productId && params.productId !== 'all') sp.set('productId', params.productId);
    if (params.batchTag) sp.set('batchTag', params.batchTag);
    if (params.q && params.q.trim()) sp.set('q', params.q.trim());
    return `/api/admin/codes/export?${sp.toString()}`;
  },

  async getAdminOrders(): Promise<BillingOrder[]> {
    const res = await request<unknown>('/api/admin/orders');
    return unwrapList<BillingOrder>(res, ['orders', 'items']);
  },

  async approveAdminOrder(id: string, reviewNote?: string) {
    return request<{ order: BillingOrder }>(`/api/admin/orders/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: reviewNote ? { review_note: reviewNote } : {},
    });
  },

  async rejectAdminOrder(id: string, reason?: string) {
    return request<{ order: BillingOrder }>(`/api/admin/orders/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: { review_note: reason || '审核未通过' },
    });
  },

  async getAdminAuditLogs(params?: { action?: string; org_id?: string; limit?: number }): Promise<AuditLogItem[]> {
    const sp = new URLSearchParams();
    if (params?.action) sp.set('action', params.action);
    if (params?.org_id) sp.set('org_id', params.org_id);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const res = await request<unknown>(`/api/admin/audit-logs${qs}`);
    return unwrapList<AuditLogItem>(res, ['logs', 'audit_logs', 'items']);
  },

  // ==================== Global Works Library (/api/console/library) ====================

  async listLibraryWorks(params?: {
    view?: LibraryView;
    source?: LibrarySourceFilter;
    folder?: string;
    q?: string;
    from?: string;
    to?: string;
    offset?: number;
  }): Promise<LibraryListResponse> {
    const sp = new URLSearchParams();
    if (params?.view && params.view !== 'all') sp.set('view', params.view);
    if (params?.source && params.source !== 'all') sp.set('source', params.source);
    if (params?.folder) sp.set('folder', params.folder);
    if (params?.q && params.q.trim()) sp.set('q', params.q.trim());
    if (params?.from) sp.set('from', params.from);
    if (params?.to) sp.set('to', params.to);
    if (params?.offset && params.offset > 0) sp.set('offset', String(Math.floor(params.offset)));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const res = await request<AnyRec>(`/api/console/library${qs}`);
    const rawItems = Array.isArray(res.items) ? (res.items as AnyRec[]) : [];
    const items: LibraryWorkItem[] = rawItems.map((row) => {
      const key = str(row.key);
      const [fallbackJobId = '', fallbackIdxRaw = '0'] = key.split(':');
      const url = str(row.url);
      const type: 'image' | 'video' = row.type === 'video' ? 'video' : 'image';
      const thumbUrl = str(row.thumbUrl ?? row.thumb_url) || (type === 'image' ? deriveThumbUrl(url, 480) || url : url);
      const rawW = Number(row.width);
      const rawH = Number(row.height);
      const rawDur = Number(row.durationSeconds ?? row.duration_seconds);
      const sourceKind: 'flow' | 'batch' | 'studio' =
        row.sourceKind === 'batch' ? 'batch' : row.sourceKind === 'flow' ? 'flow' : 'studio';
      return {
        key,
        jobId: str(row.jobId ?? row.job_id, fallbackJobId),
        outputIndex: Number.isFinite(Number(row.outputIndex ?? row.output_index))
          ? Number(row.outputIndex ?? row.output_index)
          : Number(fallbackIdxRaw) || 0,
        prompt: str(row.prompt),
        fullPrompt: str(row.fullPrompt ?? row.full_prompt, str(row.prompt)),
        model: str(row.model),
        modelId: str(row.modelId ?? row.model_id),
        type,
        resolution: str(row.resolution),
        width: Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : null,
        height: Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : null,
        durationSeconds: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : null,
        created: str(row.created),
        folder: str(row.folder),
        favorite: bool(row.favorite, false),
        trashed: bool(row.trashed, false),
        sourceKind,
        projectId: row.projectId ? str(row.projectId) : null,
        projectTitle: row.projectTitle ? str(row.projectTitle) : null,
        batchId: row.batchId ? str(row.batchId) : null,
        batchTitle: row.batchTitle ? str(row.batchTitle) : null,
        url,
        thumbUrl,
        posterUrl: row.posterUrl ? str(row.posterUrl) : null,
      };
    });
    return {
      more: bool(res.more, false),
      items,
    };
  },

  async getLibraryMarks(): Promise<LibraryMarksResponse> {
    const res = await request<AnyRec>('/api/console/library/marks');
    const rawCounts = (res.counts ?? {}) as AnyRec;
    const rawFolderCounts =
      rawCounts.folders && typeof rawCounts.folders === 'object'
        ? (rawCounts.folders as Record<string, unknown>)
        : {};
    const folderCounts: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawFolderCounts)) {
      const n = Number(v);
      if (k && Number.isFinite(n) && n >= 0) folderCounts[k] = Math.floor(n);
    }
    const counts: LibraryCounts = {
      all: num(rawCounts.all),
      image: num(rawCounts.image),
      video: num(rawCounts.video),
      favorites: num(rawCounts.favorites),
      trash: num(rawCounts.trash),
      folders: folderCounts,
    };
    return {
      favorites: parseStringArray(res.favorites),
      trash: parseStringArray(res.trash),
      folders: parseStringArray(res.folders),
      counts,
    };
  },

  async updateLibraryMarks(payload: {
    keys: string[];
    favorite?: boolean;
    trashed?: boolean;
    folder?: string;
  }): Promise<{ ok: boolean }> {
    const res = await request<AnyRec>('/api/console/library/marks', {
      method: 'POST',
      body: payload,
    });
    return { ok: bool(res.ok, true) };
  },

  async purgeLibraryWorks(keys: string[]): Promise<{ ok: boolean; purged: number }> {
    const res = await request<AnyRec>('/api/console/library/purge', {
      method: 'POST',
      body: { keys },
    });
    return {
      ok: bool(res.ok, true),
      purged: num(res.purged),
    };
  },

  getLibraryDownloadUrl(keys: string[]): string {
    const sp = new URLSearchParams();
    sp.set('keys', keys.join(','));
    return `/api/console/library/download?${sp.toString()}`;
  },
};
