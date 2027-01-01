import type {
  AllowedModelRef,
  ModelItem,
  QuotaBucketItem,
  UnitType,
  VideoResolutionPrice,
} from '@/types/api';

export function formatCredits(points: number | null | undefined, showPlus = false): string {
  const safe = Number.isFinite(Number(points)) ? Math.round(Number(points)) : 0;
  const sign = safe < 0 ? '-' : showPlus && safe > 0 ? '+' : '';
  const abs = Math.abs(safe);
  return `${sign}${abs.toLocaleString('zh-CN')} 积分`;
}

export function formatCreditsNumber(points: number | null | undefined): string {
  const safe = Number.isFinite(Number(points)) ? Math.round(Number(points)) : 0;
  return safe.toLocaleString('zh-CN');
}

export function isPerVideoModel(
  model:
    | Pick<ModelItem, 'unit_type' | 'billing_unit' | 'billingUnit' | 'unit_label'>
    | null
    | undefined,
): boolean {
  return Boolean(
    model &&
      model.unit_type === 'video' &&
      (model.billing_unit === 'per_video' ||
        model.billingUnit === 'per_video' ||
        model.unit_label === '条'),
  );
}

export function getModelUnitLabel(
  model:
    | Pick<ModelItem, 'unit_type' | 'billing_unit' | 'billingUnit' | 'unit_label'>
    | null
    | undefined,
): '张' | '条' | '秒' {
  if (model?.unit_type === 'image') return '张';
  if (isPerVideoModel(model)) return '条';
  return '秒';
}

export function formatUnitCredits(points: number, unitType: UnitType, unitLabel?: string): string {
  const suffix =
    unitLabel === '张' || unitLabel === '条' || unitLabel === '秒'
      ? unitLabel
      : unitLabel === 'per_video'
        ? '条'
        : unitType === 'image'
          ? '张'
          : '秒';
  return `${formatCredits(points)} / ${suffix}`;
}

export function formatDiscountBps(bps: number | null | undefined): string {
  const value = Number(bps ?? 10000);
  if (!Number.isFinite(value) || value >= 10000) return '标准积分';
  const zhe = (value / 1000).toFixed(value % 100 === 0 ? 1 : 2);
  return `专享 ${zhe} 折`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parts = iso.split('T')[0]?.split('-');
  if (parts && parts.length === 3) {
    return `${parts[1]}-${parts[2]}`;
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const IMAGE_RESOLUTIONS: Record<string, number> = {
  '1024x1024': 1.0,
  '1536x1536': 1.5,
  '2048x2048': 2.0,
};

export const VIDEO_RESOLUTIONS: Record<string, number> = {
  '360p': 0.34,
  '720p': 1.0,
  '1080p': 1.5,
  '4K': 2.5,
};

export function isVideoResolutionPrice(val: unknown): val is VideoResolutionPrice {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    typeof (val as VideoResolutionPrice).audio === 'number' &&
    typeof (val as VideoResolutionPrice).silent === 'number'
  );
}

export function getModelResolutions(model: ModelItem | null | undefined): string[] {
  if (!model) return Object.keys(IMAGE_RESOLUTIONS);
  if (Array.isArray(model.supported_resolutions) && model.supported_resolutions.length > 0) {
    return model.supported_resolutions;
  }
  if (model.pricing_matrix && Object.keys(model.pricing_matrix).length > 0) {
    return Object.keys(model.pricing_matrix);
  }
  if (model.resolution_multipliers && Object.keys(model.resolution_multipliers).length > 0) {
    return Object.keys(model.resolution_multipliers);
  }
  return model.unit_type === 'image' ? Object.keys(IMAGE_RESOLUTIONS) : ['720p', '1080p', '4K'];
}

export function getModelUnitPriceCents(
  model: ModelItem | null | undefined,
  resolution: string,
  withAudio = true,
): number {
  if (!model) return 0;
  const entry = model.pricing_matrix?.[resolution];
  if (typeof entry === 'number' && Number.isFinite(entry)) {
    return Math.round(entry);
  }
  if (isVideoResolutionPrice(entry)) {
    return Math.round(withAudio ? entry.audio : entry.silent);
  }
  const mult =
    model.resolution_multipliers?.[resolution] ??
    (model.unit_type === 'image' ? IMAGE_RESOLUTIONS[resolution] : VIDEO_RESOLUTIONS[resolution]) ??
    1;
  return Math.ceil((model.price_per_unit_cents * Math.round(mult * 10000)) / 10000);
}

export function getModelQuotaMultiplier(
  model: ModelItem | null | undefined,
  resolution: string,
): number {
  if (!model) return 1;
  const qm = model.quota_multipliers?.[resolution];
  if (typeof qm === 'number' && Number.isFinite(qm) && qm > 0) return qm;
  const rm = model.resolution_multipliers?.[resolution];
  if (typeof rm === 'number' && Number.isFinite(rm) && rm > 0) return rm;
  return (model.unit_type === 'image' ? IMAGE_RESOLUTIONS[resolution] : VIDEO_RESOLUTIONS[resolution]) ?? 1;
}

export function computeModelLocalEstimate(params: {
  model: ModelItem | null | undefined;
  resolution: string;
  units: number;
  quotaUnits?: number;
  withAudio?: boolean;
  discountBps?: number;
}) {
  const { model, resolution, units, quotaUnits, withAudio = true, discountBps = 10000 } = params;
  if (!model) {
    return {
      effectiveUnitCents: 0,
      subtotalCents: 0,
      totalCents: 0,
      standardUnits: 1,
      multiplier: 1,
    };
  }
  const safeUnits = Math.max(1, Math.floor(units));
  const safeQuotaUnits = Math.max(1, Math.floor(quotaUnits ?? units));
  const unitAdjusted = getModelUnitPriceCents(model, resolution, withAudio);
  const subtotal = unitAdjusted * safeUnits;
  const total = Math.ceil((subtotal * discountBps) / 10000);
  const quotaMult = getModelQuotaMultiplier(model, resolution);
  const standardUnits = Math.ceil(safeQuotaUnits * quotaMult);
  return {
    effectiveUnitCents: unitAdjusted,
    subtotalCents: subtotal,
    totalCents: total,
    standardUnits,
    multiplier: quotaMult,
  };
}

export function formatAllowedModelsSummary(
  allowedModels?: string[],
  allowedModelNames?: string[],
  allowedModelItems?: AllowedModelRef[],
): { isAll: boolean; labels: string[]; items: AllowedModelRef[] } {
  const ids = (allowedModels ?? []).filter(Boolean);
  if (ids.length === 0 || ids.includes('*')) {
    return {
      isAll: true,
      labels: ['全站所有在架生图与视频模型通用'],
      items: [],
    };
  }
  if (allowedModelItems && allowedModelItems.length > 0) {
    return {
      isAll: false,
      labels: allowedModelItems.map((m) => m.name || m.id),
      items: allowedModelItems,
    };
  }
  const names = (allowedModelNames ?? []).filter(Boolean);
  const items: AllowedModelRef[] = ids.map((id, idx) => ({
    id,
    name: names[idx] || id,
  }));
  return {
    isAll: false,
    labels: items.map((m) => m.name),
    items,
  };
}

export function matchQuotaBucketForModel(params: {
  buckets: QuotaBucketItem[] | undefined;
  modelId: string;
  unitType: UnitType;
  requiredUnits: number;
}): {
  matchedBucket: QuotaBucketItem | null;
  partialBucket: QuotaBucketItem | null;
  hasOtherUnitBuckets: boolean;
  otherUnitBuckets: QuotaBucketItem[];
} {
  const sameUnit = (params.buckets ?? []).filter(
    (b) => b.unit_type === params.unitType && b.remaining > 0,
  );
  const applicable = sameUnit
    .filter((b) => b.allowed_models.includes(params.modelId) || b.allowed_models.includes('*'))
    .sort((a, b) => {
      const aWild = a.allowed_models.includes('*') ? 999 : a.allowed_models.length;
      const bWild = b.allowed_models.includes('*') ? 999 : b.allowed_models.length;
      return aWild - bWild;
    });

  const matchedBucket = applicable.find((b) => b.remaining >= params.requiredUnits) ?? null;
  const partialBucket = matchedBucket ? null : (applicable[0] ?? null);
  const otherUnitBuckets = sameUnit.filter(
    (b) => !b.allowed_models.includes(params.modelId) && !b.allowed_models.includes('*'),
  );

  return {
    matchedBucket,
    partialBucket,
    hasOtherUnitBuckets: otherUnitBuckets.length > 0,
    otherUnitBuckets,
  };
}

export const QUOTA_BUCKET_LABELS: Record<string, string> = {
  image_lite: 'GPT Image 2 入门生图桶 (image_lite)',
  image_pro: 'GPT Image 2.5 商业生图桶 (image_pro)',
  image_all: 'GPT Image 全系 7 款旗舰桶 (image_all)',
  video_lite: 'Veo 3.1 Lite 定向视频桶 (video_lite)',
  video_fast: 'Veo 3.1 Fast 商业视频桶 (video_fast)',
  video_all: 'Veo 3.1 全系旗舰视频桶 (video_all)',
  balance_all: '全站通用积分池 (balance_all)',
};

export function computeLocalEstimate(params: {
  baseCents: number;
  multiplier: number;
  units: number;
  discountBps?: number;
}) {
  const resBps = Math.round(params.multiplier * 10000);
  const unitAdjusted = Math.ceil((params.baseCents * resBps) / 10000);
  const subtotal = unitAdjusted * Math.max(1, Math.floor(params.units));
  const bps = params.discountBps ?? 10000;
  const total = Math.ceil((subtotal * bps) / 10000);
  const standardUnits = Math.ceil(Math.max(1, Math.floor(params.units)) * params.multiplier);
  return {
    effectiveUnitCents: unitAdjusted,
    subtotalCents: subtotal,
    totalCents: total,
    standardUnits,
  };
}

export interface PasswordCheckResult {
  score: number;
  valid: boolean;
  label: string;
  checks: {
    length: boolean;
    upper: boolean;
    lower: boolean;
    digit: boolean;
    special: boolean;
  };
}

export function evaluatePasswordStrength(password: string): PasswordCheckResult {
  const checks = {
    length: password.length >= 10,
    upper: /[A-Z]/.test(password),
    lower: /[a-z]/.test(password),
    digit: /[0-9]/.test(password),
    special: /[^A-Za-z0-9]/.test(password),
  };
  const score = Object.values(checks).filter(Boolean).length;
  const valid = score === 5;
  const labels = ['未输入', '极弱', '较弱', '中等', '较强', '高强度安全密码'];
  return {
    score,
    valid,
    label: password.length === 0 ? labels[0] : labels[score],
    checks,
  };
}

export function getLedgerTypeMeta(type: string): {
  label: string;
  tone: 'emerald' | 'amber' | 'cyan' | 'rose' | 'slate';
} {
  switch (type) {
    case 'topup_sandbox':
    case 'topup_bank':
    case 'topup_epay':
    case 'topup_qrcode':
      return { label: '历史积分入账', tone: 'emerald' };
    case 'redeem':
      return { label: '兑换码积分入账', tone: 'emerald' };
    case 'quota_grant':
      return { label: '兑换码额度入账', tone: 'emerald' };
    case 'quota_image_charge':
      return { label: '图像额度包抵扣', tone: 'amber' };
    case 'quota_image_refund':
      return { label: '图像额度退还', tone: 'emerald' };
    case 'quota_video_freeze':
      return { label: '视频额度冻结', tone: 'slate' };
    case 'quota_video_charge':
      return { label: '视频额度包结算', tone: 'cyan' };
    case 'quota_video_refund':
      return { label: '视频额度差额退还', tone: 'emerald' };
    case 'image_charge':
      return { label: '图像按张扣积分', tone: 'amber' };
    case 'video_charge':
      return { label: '视频算力结积分', tone: 'cyan' };
    case 'video_freeze':
      return { label: '视频任务冻结积分', tone: 'slate' };
    case 'video_refund':
      return { label: '视频积分退还', tone: 'emerald' };
    case 'admin_adjust':
      return { label: '平台积分调整', tone: 'rose' };
    default:
      return { label: type, tone: 'slate' };
  }
}

export function getJobStatusMeta(status: string): {
  label: string;
  tone: 'emerald' | 'amber' | 'cyan' | 'rose' | 'slate';
} {
  switch (status) {
    case 'succeeded':
      return { label: '已完成', tone: 'emerald' };
    case 'processing':
      return { label: '推理渲染中', tone: 'cyan' };
    case 'queued':
      return { label: '排队中', tone: 'amber' };
    case 'failed':
      return { label: '执行失败', tone: 'rose' };
    default:
      return { label: status, tone: 'slate' };
  }
}

export function getOrderStatusMeta(status: string): {
  label: string;
  tone: 'emerald' | 'amber' | 'rose' | 'slate';
} {
  switch (status) {
    case 'paid':
    case 'approved':
      return { label: '已支付发货', tone: 'emerald' };
    case 'pending':
      return { label: '待支付 / 待核销', tone: 'amber' };
    case 'rejected':
      return { label: '已驳回', tone: 'rose' };
    case 'cancelled':
      return { label: '已取消', tone: 'slate' };
    default:
      return { label: status, tone: 'slate' };
  }
}

export function getPaymentChannelLabel(channel?: string | null, fallbackMethod?: string): string {
  const key = channel || fallbackMethod || '';
  switch (key) {
    case 'card_redeem':
    case 'redeem':
      return '激活码兑换';
    case 'epay_alipay':
    case 'epay_wxpay':
    case 'qrcode_alipay':
    case 'qrcode_wxpay':
    case 'bank_transfer':
    case 'sandbox':
    case 'sandbox_pay':
      return '历史入账通道';
    default:
      return key || '激活码兑换';
  }
}

export function getProductTypeLabel(type?: string | null): string {
  switch (type) {
    case 'image_pack':
      return '图片张数包';
    case 'video_pack':
      return '视频时长包';
    case 'balance_pack':
      return '通用积分包';
    default:
      return '算力与积分包';
  }
}
