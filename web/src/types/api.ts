export type UnitType = 'image' | 'video';

export interface VideoResolutionPrice {
  audio: number;
  silent: number;
}

export type ModelPricingMatrix = Record<string, number | VideoResolutionPrice>;

export interface AllowedModelRef {
  id: string;
  name: string;
  unit_type?: UnitType;
}

export interface QuotaBucketItem {
  bucket_key: string;
  bucket_name: string;
  unit_type: UnitType;
  allowed_models: string[];
  allowed_model_names?: string[];
  allowed_model_items?: AllowedModelRef[];
  remaining: number;
  frozen: number;
  total_granted?: number;
  updated_at?: string;
}

export interface RedeemShopConfig {
  shopName: string;
  buyUrl: string;
  tip: string;
}

export interface PublicConfig {
  siteName: string;
  allowDemoAccounts: boolean;
  allowSandboxPay: boolean;
  redeemOnly?: boolean;
  redeem_only?: boolean;
  redeemShop?: RedeemShopConfig;
  mode: string;
}

export interface ModelItem {
  id: string;
  name: string;
  unit_type: UnitType;
  billing_unit?: 'per_image' | 'per_second' | 'per_video' | string;
  billingUnit?: 'per_image' | 'per_second' | 'per_video' | string;
  price_per_unit_cents: number;
  unit_label?: string;
  description: string;
  badge?: string | null;
  avg_latency_sec?: number;
  supported_resolutions?: string[];
  default_resolution?: string;
  resolution_multipliers: Record<string, number>;
  pricing_matrix?: ModelPricingMatrix;
  supports_audio?: boolean;
  quota_multipliers?: Record<string, number>;
  api_aliases?: string[];
  channel_ready?: boolean;
  endpoint?: string;
  auto_synced?: boolean;
  price_locked?: boolean;
  features?: string[];
  max_quantity?: number;
  min_quantity?: number;
  status: 'active' | 'inactive' | 'disabled' | string;
  provider_type?: 'builtin' | 'openai_compatible' | 'custom_http' | string;
  upstream_url?: string | null;
  has_upstream_api_key?: boolean;
  channel_id?: string | null;
  channel_name?: string | null;
  upstream_model_id?: string | null;
  fallback_channel_id?: string | null;
  fallback_channel_name?: string | null;
  channel_cost_per_unit_cents?: number | null;
  sales_count?: number;
  sort_order?: number;
  created_at?: string;
  updated_at?: string;
}

export interface PackageItem {
  id: string;
  name: string;
  pay_amount_cents: number;
  bonus_cents: number;
  credit_cents: number;
  badge?: string | null;
  description?: string | null;
  features: string[];
}

export type StoreProductType = 'image_pack' | 'video_pack' | 'balance_pack';

export interface StoreProduct {
  id: string;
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
  allowed_model_names: string[];
  allowed_model_items?: AllowedModelRef[];
  quota_bucket: string;
  buyUrl?: string;
  buy_url?: string;
  customBuyUrl?: string;
  custom_buy_url?: string;
  sales_count: number;
  sort_order: number;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
}

export type PaymentChannel =
  | 'epay_alipay'
  | 'epay_wxpay'
  | 'qrcode_alipay'
  | 'qrcode_wxpay'
  | 'bank_transfer'
  | 'sandbox';

export interface PublicPaymentMethods {
  epay: {
    enabled: boolean;
    alipay_enabled: boolean;
    wxpay_enabled: boolean;
    label?: string;
  };
  qrcode: {
    enabled: boolean;
    alipay_enabled: boolean;
    wxpay_enabled: boolean;
    alipay_qr_url: string;
    wxpay_qr_url: string;
    instructions: string;
  };
  bank_transfer: {
    enabled: boolean;
    account_name: string;
    bank_name: string;
    account_number: string;
    instructions: string;
  };
  card_redeem: {
    enabled: boolean;
    shop_name?: string;
    buy_url: string;
    instructions: string;
  };
  sandbox: {
    enabled: boolean;
  };
}

export interface PublicStoreResponse {
  config: PublicConfig;
  models: ModelItem[];
  products: StoreProduct[];
  paymentMethods: PublicPaymentMethods;
  redeemOnly?: boolean;
  redeem_only?: boolean;
  redeemShop?: RedeemShopConfig;
  catalog_version?: string;
  last_synced_at?: string | null;
}

export type PublicStoreData = PublicStoreResponse;

export interface EstimateRequest {
  model_id: string;
  resolution?: string;
  n?: number;
  duration_seconds?: number;
  with_audio?: boolean;
  monthly_calls?: number;
}

export interface EstimateResult {
  model_id: string;
  model_name?: string;
  unit_type: UnitType;
  billing_unit?: 'per_image' | 'per_second' | 'per_video' | string;
  billingUnit?: 'per_image' | 'per_second' | 'per_video' | string;
  resolution: string;
  resolution_multiplier: number;
  with_audio?: boolean;
  supports_audio?: boolean;
  supported_resolutions?: string[];
  base_unit_cents: number;
  unit_adjusted_cents: number;
  quantity: number;
  unit_label?: string;
  subtotal_cents: number;
  discount_bps: number;
  estimated_cost_cents: number;
  required_quota_units?: number;
  available_quota_units?: number;
  recommended_billing_mode?: 'quota' | 'balance';
  matched_bucket_key?: string | null;
  matched_bucket_name?: string | null;
  matched_bucket_remaining?: number | null;
  monthly_calls?: number;
  monthly_estimated_cents?: number;
}

export interface AuthUser {
  id: string;
  org_id: string;
  email: string;
  name: string;
  role: 'admin' | 'org_owner' | 'member' | string;
  totp_enabled: boolean;
  created_at?: string;
}

export interface AuthOrg {
  id: string;
  name: string;
  balance_cents: number;
  frozen_cents: number;
  image_quota_remaining: number;
  video_seconds_remaining: number;
  video_seconds_frozen: number;
  quota_buckets?: QuotaBucketItem[];
  discount_bps: number;
  status: 'active' | 'suspended' | string;
  created_at?: string;
}

export interface AuthMeResponse {
  user: AuthUser;
  organization: AuthOrg;
  session_id?: string;
  csrfToken?: string;
}

export interface DailySeriesPoint {
  date: string;
  spend_cents: number;
  images_count: number;
  video_seconds: number;
  jobs_count: number;
}

export interface JobOutputItem {
  index?: number;
  filename?: string;
  url: string;
  thumbUrl?: string | null;
  thumb_url?: string | null;
  mime_type?: string;
  type?: string;
  width?: number;
  height?: number;
  duration_seconds?: number;
}

export interface GenerationJob {
  id: string;
  org_id?: string;
  model_id: string;
  model_name?: string;
  unit_type: UnitType;
  status: 'queued' | 'processing' | 'succeeded' | 'failed' | string;
  progress?: number;
  prompt: string;
  negative_prompt?: string | null;
  resolution: string;
  style?: string | null;
  fps?: number | null;
  requested_quantity: number;
  actual_quantity?: number | null;
  unit_price_cents?: number;
  discount_bps?: number;
  estimated_cost_cents: number;
  actual_cost_cents?: number | null;
  frozen_cents: number;
  refunded_cents?: number;
  billing_mode?: 'quota' | 'balance' | string;
  quota_units_used?: number;
  quota_units_frozen?: number;
  quota_units_refunded?: number;
  outputs?: JobOutputItem[];
  poster_url?: string | null;
  video_url?: string | null;
  error_message?: string | null;
  created_at: string;
  completed_at?: string | null;
}

export interface ConsoleOverview {
  organization: AuthOrg;
  kpis: {
    balance_cents: number;
    frozen_cents: number;
    image_quota_remaining: number;
    video_seconds_remaining: number;
    video_seconds_frozen: number;
    month_spend_cents: number;
    total_images_generated: number;
    total_video_seconds: number;
    total_jobs: number;
    success_rate_pct: number;
    active_api_keys: number;
  };
  daily_series: DailySeriesPoint[];
  recent_jobs: GenerationJob[];
  quota_buckets?: QuotaBucketItem[];
}

export interface ApiKeyItem {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  rate_limit_rpm: number;
  monthly_limit_cents: number | null;
  month_spent_cents: number;
  allowed_ips: string[];
  status: 'active' | 'disabled' | 'revoked' | string;
  last_used_at: string | null;
  created_at: string;
  revoked_at?: string | null;
}

export interface AdminApiKeyItem {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  rate_limit_rpm: number;
  status: 'active' | 'disabled' | 'revoked' | string;
  last_used_at: string | null;
  created_at: string;
  revoked_at?: string | null;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  description?: string | null;
  signing_secret: string;
  status?: string;
  is_active?: boolean;
  last_delivery_status?: number | null;
  last_status_code?: number | null;
  last_delivery_at?: string | null;
  last_error?: string | null;
  created_at: string;
}

export interface UserSession {
  id: string;
  ip_address: string | null;
  user_agent: string | null;
  is_current: boolean;
  created_at: string;
  expires_at: string;
  last_seen_at?: string | null;
}

export interface AuditLogItem {
  id: string;
  org_id?: string | null;
  org_name?: string | null;
  actor_email?: string | null;
  actor_user_id?: string | null;
  actor_type?: string;
  action: string;
  resource_type?: string | null;
  resource_id?: string | null;
  ip_address?: string | null;
  status?: string;
  metadata?: Record<string, unknown> | string | null;
  details?: Record<string, unknown> | string | null;
  created_at: string;
}

export interface BillingSummary {
  balance_cents: number;
  frozen_cents: number;
  image_quota_remaining: number;
  video_seconds_remaining: number;
  video_seconds_frozen: number;
  quota_buckets?: QuotaBucketItem[];
  discount_bps: number;
  total_topup_cents: number;
  total_spend_cents: number;
  month_spend_cents: number;
  total_refund_cents: number;
}

export interface LedgerEntry {
  id: string;
  type:
    | 'topup_sandbox'
    | 'topup_bank'
    | 'topup_epay'
    | 'topup_qrcode'
    | 'redeem'
    | 'admin_adjust'
    | 'image_charge'
    | 'video_freeze'
    | 'video_charge'
    | 'video_refund'
    | 'quota_grant'
    | 'quota_image_charge'
    | 'quota_image_refund'
    | 'quota_video_freeze'
    | 'quota_video_charge'
    | 'quota_video_refund'
    | string;
  amount_cents: number;
  frozen_delta_cents?: number;
  billed_cents?: number;
  balance_after_cents: number;
  frozen_after_cents?: number;
  billing_mode?: 'quota' | 'balance' | string;
  quota_delta?: number;
  quota_unit?: string | null;
  reference_type?: string | null;
  reference_id?: string | null;
  description: string;
  created_at: string;
}

export interface BillingOrder {
  id: string;
  order_no?: string;
  org_id?: string;
  org_name?: string;
  package_id?: string | null;
  package_name?: string | null;
  product_id?: string | null;
  product_name?: string | null;
  product_type?: StoreProductType | null;
  payment_method: string;
  payment_channel?: PaymentChannel | string | null;
  pay_amount_cents?: number;
  amount_cents?: number;
  bonus_cents?: number;
  credit_cents: number;
  grant_image_units?: number;
  grant_video_seconds?: number;
  status: 'pending' | 'paid' | 'approved' | 'rejected' | 'cancelled' | string;
  bank_reference?: string | null;
  external_trade_no?: string | null;
  payer_note?: string | null;
  pay_url?: string | null;
  note?: string | null;
  reject_reason?: string | null;
  review_note?: string | null;
  sandbox_payment?: { signature: string; timestamp: number } | null;
  created_at: string;
  paid_at?: string | null;
}

export interface InvoiceItem {
  id: string;
  invoice_no?: string;
  title: string;
  tax_id: string;
  email: string;
  invoice_type?: 'vat_normal' | 'vat_special' | string;
  amount_cents: number;
  status: 'pending' | 'issued' | 'rejected' | string;
  created_at: string;
}

export type ChannelType = 'image' | 'video' | 'both';
export type ChannelProtocol = 'openai_compatible' | 'kling_async' | 'runway_async' | 'custom_json';

export interface UpstreamChannel {
  id: string;
  name: string;
  channel_type: ChannelType;
  protocol: ChannelProtocol;
  base_url: string;
  auth_header: string;
  auth_prefix: string;
  has_api_key: boolean;
  api_key_suffix?: string | null;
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
  last_sync_at?: string | null;
  last_sync_summary?: string | null;
  last_test_status?: string | null;
  last_test_latency_ms?: number | null;
  last_test_message?: string | null;
  last_tested_at?: string | null;
  discovered_models: string[];
  created_at?: string;
  updated_at?: string;
}

export interface ChannelSyncReport {
  channelId: string;
  channelName: string;
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  discoveredCount: number;
  filteredOutCount: number;
  added: string[];
  reactivated: string[];
  deactivated: string[];
  unchanged: number;
  summary: string;
  syncedAt: string;
}

export interface SyncAllReport {
  syncedAt: string;
  totalChannels: number;
  successChannels: number;
  added: string[];
  reactivated: string[];
  deactivated: string[];
  reports: ChannelSyncReport[];
}

export interface FetchChannelModelsRequest {
  baseUrl: string;
  channelType?: ChannelType;
  protocol?: ChannelProtocol;
  authHeader?: string;
  authPrefix?: string;
  apiKey?: string;
  channelId?: string;
  modelFilterInclude?: string;
  modelFilterExclude?: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
}

export interface FetchChannelModelsResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  models: string[];
  filteredOutCount?: number;
  endpointPathHint?: string | null;
  sanitizedSummary: string;
}

export interface AdminPlaygroundTestRequest {
  mode: 'image' | 'video';
  targetType: 'channel' | 'model';
  channelId?: string;
  upstreamModel?: string;
  modelId?: string;
  prompt: string;
  negativePrompt?: string;
  resolution?: string;
  count?: number;
  durationSeconds?: number;
  fps?: number;
  style?: string;
  async?: boolean;
}

export interface AdminPlaygroundMediaItem {
  index: number;
  url: string;
  thumbUrl?: string | null;
  thumb_url?: string | null;
  mimeType: string;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  posterUrl?: string | null;
  durationSeconds?: number | null;
}

export interface AdminPlaygroundTestResult {
  ok: boolean;
  async?: boolean;
  status?: 'processing' | 'succeeded' | 'failed';
  progress?: number;
  stage?: string;
  upstreamTaskId?: string | null;
  testId: string;
  mode: 'image' | 'video';
  latencyMs: number;
  channelName?: string | null;
  upstreamModel?: string | null;
  modelId?: string | null;
  providerSource: 'channel' | 'builtin' | string;
  resolution?: string;
  prompt?: string;
  media: AdminPlaygroundMediaItem[];
  sanitizedSummary: string;
  errorMessage?: string | null;
  createdAt: string;
}

export type AdminPlaygroundTestResponse = AdminPlaygroundTestResult;

export interface ChannelTestExtractedPreview {
  availableModels?: string[];
  modelCount?: number;
  endpoint?: string;
  imageCount?: number;
  taskId?: string;
  videoUrl?: string;
  [key: string]: unknown;
}

export interface ChannelTestResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  availableModels: string[];
  extractedPreview?: string | ChannelTestExtractedPreview | null;
  extractedPreviewText?: string | null;
  sanitizedSummary: string;
  testedAt: string;
}

export interface PaymentConfigsAdmin {
  redeemOnly?: boolean;
  epay: {
    enabled: boolean;
    gateway_url: string;
    merchant_id: string;
    has_merchant_key: boolean;
    alipay_enabled: boolean;
    wxpay_enabled: boolean;
  };
  qrcode: {
    enabled: boolean;
    alipay_enabled: boolean;
    wxpay_enabled: boolean;
    alipay_qr_url: string;
    wxpay_qr_url: string;
    instructions: string;
  };
  bank_transfer: {
    enabled: boolean;
    account_name: string;
    bank_name: string;
    account_number: string;
    instructions: string;
  };
  card_redeem: {
    enabled: boolean;
    shop_name?: string;
    buy_url: string;
    instructions: string;
  };
}

export interface AdminOverview {
  kpis: {
    total_organizations: number;
    active_models: number;
    active_channels_count: number;
    pending_bank_orders: number;
    pending_orders_count: number;
    total_paid_revenue_cents: number;
    total_platform_spend_cents: number;
    estimated_cost_cents: number;
    estimated_gross_profit_cents: number;
    total_images_generated: number;
    total_video_seconds: number;
    total_jobs: number;
  };
  daily_series: Array<{
    date: string;
    spend_cents: number;
    images_count: number;
    video_seconds: number;
  }>;
}

export interface AdminOrgItem extends AuthOrg {
  owner_email?: string;
  owner_name?: string;
  total_spend_cents?: number;
  total_spent_cents?: number;
  total_jobs?: number;
  active_keys?: number;
  active_api_keys?: number;
}

export interface RedeemCodeResult {
  ok: boolean;
  code: string;
  productId?: string | null;
  productName?: string;
  productType?: StoreProductType | 'balance' | string;
  creditedCents: number;
  credit_cents: number;
  grantImageUnits: number;
  grantVideoSeconds: number;
  quotaBucket?: string;
  allowedModels: string[];
  allowedModelItems: AllowedModelRef[];
  balanceAfterCents: number;
  balance_cents: number;
  imageQuotaRemaining: number;
  videoSecondsRemaining: number;
  quotaBuckets?: QuotaBucketItem[];
}

export interface UserRedemptionRecord {
  id: string;
  code: string;
  productId?: string | null;
  productName: string;
  productType: StoreProductType | 'balance' | string;
  amountCents: number;
  grantImageUnits: number;
  grantVideoSeconds: number;
  quotaBucket: string;
  allowedModels: string[];
  allowedModelItems?: AllowedModelRef[];
  redeemedAt: string;
  note?: string | null;
}

export interface RedeemCodeItem {
  id: string;
  code: string;
  value_cents: number;
  amount_cents: number;
  amountCents: number;
  credit_cents?: number;
  productId?: string | null;
  product_id?: string | null;
  productName: string;
  product_name: string;
  productType: StoreProductType | 'balance' | string;
  product_type: StoreProductType | 'balance' | string;
  grantImageUnits: number;
  grant_image_units: number;
  grantVideoSeconds: number;
  grant_video_seconds: number;
  quotaBucket: string;
  quota_bucket: string;
  allowedModels: string[];
  allowedModelItems?: AllowedModelRef[];
  batchTag: string;
  batch_tag: string;
  status: 'unused' | 'redeemed' | 'revoked' | 'expired' | 'active' | 'used' | 'disabled' | string;
  redeemed_by_org_id?: string | null;
  redeemedByOrgId?: string | null;
  redeemedOrgName?: string | null;
  redeemed_org_name?: string | null;
  redeemedByUserId?: string | null;
  redeemed_by_user_id?: string | null;
  redeemedUserEmail?: string | null;
  redeemed_user_email?: string | null;
  redeemedAt?: string | null;
  redeemed_at?: string | null;
  revokedAt?: string | null;
  revoked_at?: string | null;
  expiresAt?: string | null;
  expires_at: string | null;
  note?: string | null;
  createdBy?: string | null;
  created_by?: string | null;
  createdAt: string;
  created_at: string;
}

export type AdminRedemptionCode = RedeemCodeItem;

export type BatchJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'cancelled';

export type BatchItemStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export type BatchAspectRatio = 'auto' | '1:1' | '9:16' | '16:9' | '3:4' | '4:3' | '2:3' | '3:2' | '4:5' | '5:4';

export interface BatchReferenceAsset {
  id: string;
  name: string;
  thumbUrl: string;
  url: string;
}

export interface BatchJob {
  id: string;
  orgId: string;
  userId?: string;
  title: string;
  modelId: string;
  modelName: string;
  resolution: string;
  aspect_ratio?: BatchAspectRatio;
  aspectRatio?: BatchAspectRatio;
  mixed_ratios?: boolean;
  mixedRatios?: boolean;
  reference_asset_ids?: string[];
  referenceAssetIds?: string[];
  reference_assets?: BatchReferenceAsset[];
  referenceAssets?: BatchReferenceAsset[];
  style: string;
  negativePrompt: string;
  concurrency: number;
  totalItems: number;
  completedItems: number;
  succeededItems: number;
  failedItems: number;
  cancelledItems: number;
  status: BatchJobStatus;
  estimatedUnitCostCents: number;
  totalChargedCents: number;
  totalQuotaUsed: number;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string | null;
}

export interface BatchItem {
  id: string;
  batchId: string;
  seq: number;
  prompt: string;
  requested_resolution?: string | null;
  requestedResolution?: string | null;
  status: BatchItemStatus;
  attempts: number;
  jobId?: string | null;
  mediaUrl?: string | null;
  media_url?: string | null;
  thumbUrl?: string | null;
  thumb_url?: string | null;
  filename?: string | null;
  width: number;
  height: number;
  sizeBytes: number;
  billingMode: 'quota' | 'balance' | 'none' | string;
  quotaBucket?: string | null;
  quotaUnitsUsed: number;
  costCents: number;
  errorMessage?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface BatchDetailResponse {
  batch: BatchJob;
  items: BatchItem[];
  retriedCount?: number;
}

export interface CreateBatchPayload {
  title?: string;
  modelId: string;
  resolution?: string;
  autoRatio?: boolean;
  auto_ratio?: boolean;
  repeatCount?: number;
  repeat_count?: number;
  aspect_ratio?: BatchAspectRatio;
  aspectRatio?: BatchAspectRatio;
  reference_asset_ids?: string[];
  referenceAssetIds?: string[];
  style?: string;
  negativePrompt?: string;
  concurrency?: number;
  prompts?: string[];
  promptsText?: string;
}

export type LibraryView = 'all' | 'image' | 'video' | 'favorites' | 'trash';
export type LibrarySourceFilter = 'all' | 'flow' | 'batch';

export interface LibraryWorkItem {
  key: string;
  jobId: string;
  outputIndex: number;
  prompt: string;
  fullPrompt: string;
  model: string;
  modelId: string;
  type: 'image' | 'video';
  resolution: string;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  created: string;
  folder: string;
  favorite: boolean;
  trashed: boolean;
  sourceKind: 'flow' | 'batch' | 'studio';
  projectId: string | null;
  projectTitle: string | null;
  batchId: string | null;
  batchTitle: string | null;
  url: string;
  thumbUrl: string;
  posterUrl: string | null;
}

export interface LibraryCounts {
  all: number;
  image: number;
  video: number;
  favorites: number;
  trash: number;
  folders: Record<string, number>;
}

export interface LibraryMarksResponse {
  favorites: string[];
  trash: string[];
  folders: string[];
  counts: LibraryCounts;
}

export interface LibraryListResponse {
  more: boolean;
  items: LibraryWorkItem[];
}
