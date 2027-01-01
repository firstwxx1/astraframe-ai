import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { execute, queryOne, runImmediateTransaction } from '../db/connection.js';
import { AppError } from '../middleware/errorHandler.js';
import { generateId } from '../security/crypto.js';
import { recordAuditLog } from './audit.js';
import {
  creditOrgBalanceTx,
  getBucketLabel,
  listOrgQuotaBuckets,
  loadActiveModelMetaList,
  loadModelMetaMap,
  parseAllowedModels,
  type ModelMetaItem,
  type OrgQuotaBucketView,
  type OrgRow,
  type StoreProductRow,
} from './billing.js';

export type RedemptionCodeStatus =
  | 'unused'
  | 'active'
  | 'redeemed'
  | 'revoked'
  | 'disabled'
  | 'expired';

export type NormalizedRedemptionStatus = 'unused' | 'redeemed' | 'revoked' | 'expired';

export type RedemptionProductType = 'image_pack' | 'video_pack' | 'balance_pack' | 'balance';

export interface RedemptionCodeRow {
  id: string;
  code: string;
  value_cents: number;
  amount_cents: number;
  product_id: string | null;
  product_name: string;
  product_type: RedemptionProductType;
  grant_image_units: number;
  grant_video_seconds: number;
  quota_bucket: string;
  allowed_models_json: string;
  batch_tag: string;
  status: RedemptionCodeStatus;
  redeemed_by_org_id: string | null;
  redeemed_by_user_id: string | null;
  redeemed_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
  note: string;
  created_by: string | null;
  created_at: string;
  // 可选联表展示字段（供管理后台列表联查回传）
  redeemed_org_name?: string | null;
  redeemed_user_email?: string | null;
}

export interface SerializedRedemptionCode {
  id: string;
  code: string;
  amount_cents: number;
  amountCents: number;
  value_cents: number;
  valueCents: number;
  product_id: string | null;
  productId: string | null;
  product_name: string;
  productName: string;
  product_type: RedemptionProductType;
  productType: RedemptionProductType;
  grant_image_units: number;
  grantImageUnits: number;
  grant_video_seconds: number;
  grantVideoSeconds: number;
  quota_bucket: string;
  quotaBucket: string;
  allowed_models: string[];
  allowedModels: string[];
  allowed_model_names: string[];
  allowedModelNames: string[];
  allowed_model_items: ModelMetaItem[];
  allowedModelItems: ModelMetaItem[];
  batch_tag: string;
  batchTag: string;
  status: NormalizedRedemptionStatus;
  raw_status: RedemptionCodeStatus;
  rawStatus: RedemptionCodeStatus;
  redeemed_by_org_id: string | null;
  redeemedByOrgId: string | null;
  redeemed_by_user_id: string | null;
  redeemedByUserId: string | null;
  redeemed_org_name: string | null;
  redeemedOrgName: string | null;
  redeemed_user_email: string | null;
  redeemedUserEmail: string | null;
  redeemed_at: string | null;
  redeemedAt: string | null;
  revoked_at: string | null;
  revokedAt: string | null;
  expires_at: string | null;
  expiresAt: string | null;
  note: string;
  created_by: string | null;
  createdBy: string | null;
  created_at: string;
  createdAt: string;
}

export interface CreateRedemptionBatchParams {
  count: number;
  productId?: string | null;
  amountCents?: number;
  grantImageUnits?: number;
  grantVideoSeconds?: number;
  quotaBucket?: string;
  allowedModels?: string[];
  prefix?: string;
  expiresAt?: string | null;
  note?: string;
  createdBy: string;
}

export interface RedeemActivationParams {
  orgId: string;
  userId: string;
  rawCode: string;
}

export interface RedeemActivationResult {
  code: string;
  productId: string | null;
  productName: string;
  productType: RedemptionProductType;
  creditedCents: number;
  creditCents: number;
  grantImageUnits: number;
  grantVideoSeconds: number;
  quotaBucket: string;
  allowedModels: string[];
  allowedModelItems: ModelMetaItem[];
  balanceAfterCents: number;
  imageQuotaRemaining: number;
  videoSecondsRemaining: number;
  quotaBuckets: OrgQuotaBucketView[];
}

export interface RedemptionModelLookupCache {
  activeModels: ModelMetaItem[];
  activeModelMap: Map<string, ModelMetaItem>;
  allModelMap: Map<string, ModelMetaItem>;
}

// 31 位去混淆大写字符集（严格排除 0/O/1/I/L 方便客户手工核对与输入）
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const ALPHABET_LEN = CODE_ALPHABET.length; // 31
const UNBIASED_BYTE_LIMIT = Math.floor(256 / ALPHABET_LEN) * ALPHABET_LEN; // 248

const MAX_BATCH_COUNT = 500;
const MAX_CUSTOM_AMOUNT_CENTS = 100_000_000;

function formatCreditsLabel(points: number): string {
  return `${Math.max(0, Math.floor(points)).toLocaleString('zh-CN')} 积分`;
}

function formatRedemptionDisplayName(
  rawProductName: string | null | undefined,
  amountCents: number,
  grantImageUnits: number,
  grantVideoSeconds: number
): string {
  const trimmed = (rawProductName || '').trim();
  const isLegacyMoneyDefault =
    trimmed.length > 0 &&
    /^(自定义余额充值|算力余额充值|算力余额|自定义余额)\s*[¥￥]/.test(trimmed);
  if (trimmed && !isLegacyMoneyDefault) {
    return trimmed;
  }
  if (amountCents > 0) {
    return `通用积分兑换 ${formatCreditsLabel(amountCents)}`;
  }
  if (grantImageUnits > 0) {
    return `生图额度包 ${grantImageUnits} 张`;
  }
  if (grantVideoSeconds > 0) {
    return `视频额度包 ${grantVideoSeconds} 秒`;
  }
  return '兑换码';
}

function generateRandomCodeSegment(length: number): string {
  const chars: string[] = [];
  while (chars.length < length) {
    const buf = crypto.randomBytes(length * 2);
    for (let i = 0; i < buf.length && chars.length < length; i++) {
      const b = buf[i];
      if (b < UNBIASED_BYTE_LIMIT) {
        chars.push(CODE_ALPHABET[b % ALPHABET_LEN]);
      }
    }
  }
  return chars.join('');
}

/**
 * 生成高熵防混淆激活码，例如：`PFIMG-8K4M-9X2P-7Q3W`（12 位有效随机码，约 60-bit 熵值）
 */
export function generateActivationCodeString(prefix: string): string {
  const cleanPrefix = prefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'PFBAL';
  const s1 = generateRandomCodeSegment(4);
  const s2 = generateRandomCodeSegment(4);
  const s3 = generateRandomCodeSegment(4);
  return `${cleanPrefix}-${s1}-${s2}-${s3}`;
}

export function normalizeRedemptionStatus(
  status: RedemptionCodeStatus,
  expiresAt?: string | null,
  nowMs = Date.now()
): NormalizedRedemptionStatus {
  if (status === 'redeemed') return 'redeemed';
  if (status === 'revoked' || status === 'disabled') return 'revoked';
  if (status === 'expired') return 'expired';
  if (expiresAt) {
    const expMs = Date.parse(expiresAt);
    if (Number.isFinite(expMs) && expMs < nowMs) {
      return 'expired';
    }
  }
  return 'unused';
}

export function buildRedemptionModelLookupCache(db: DatabaseSync): RedemptionModelLookupCache {
  const activeModels = loadActiveModelMetaList(db);
  const activeModelMap = new Map(activeModels.map((m) => [m.id, m]));
  const allModelMap = loadModelMetaMap(db);
  return { activeModels, activeModelMap, allModelMap };
}

function resolveActiveAllowedModels(
  allowedModelsJson: string | null | undefined,
  cache: RedemptionModelLookupCache
): { allowedModels: string[]; allowedModelItems: ModelMetaItem[]; allowedModelNames: string[] } {
  const rawAllowed = parseAllowedModels(allowedModelsJson);
  if (rawAllowed.includes('*')) {
    return {
      allowedModels: ['*'],
      allowedModelItems: cache.activeModels,
      allowedModelNames: ['全站全部在售模型通用'],
    };
  }
  const activeItems: ModelMetaItem[] = [];
  const activeIds: string[] = [];
  for (const id of rawAllowed) {
    const activeMeta = cache.activeModelMap.get(id);
    if (activeMeta) {
      activeItems.push(activeMeta);
      activeIds.push(activeMeta.id);
    }
  }
  if (activeItems.length > 0) {
    return {
      allowedModels: activeIds,
      allowedModelItems: activeItems,
      allowedModelNames: activeItems.map((m) => m.name),
    };
  }
  // 兜底：若历史激活码所指模型均已下架，保留原 ID 名称供追溯
  const fallbackNames = rawAllowed.map((id) => cache.allModelMap.get(id)?.name || id);
  return {
    allowedModels: rawAllowed,
    allowedModelItems: [],
    allowedModelNames: fallbackNames,
  };
}

export function serializeRedemptionCode(
  db: DatabaseSync,
  row: RedemptionCodeRow,
  cache?: RedemptionModelLookupCache
): SerializedRedemptionCode {
  const lookup = cache ?? buildRedemptionModelLookupCache(db);
  const amountCents = Math.max(0, Number(row.amount_cents || row.value_cents || 0));
  const grantImageUnits = Math.max(0, Number(row.grant_image_units || 0));
  const grantVideoSeconds = Math.max(0, Number(row.grant_video_seconds || 0));
  const productType = (row.product_type || 'balance') as RedemptionProductType;
  const quotaBucket = (row.quota_bucket || 'balance_all').trim() || 'balance_all';
  const normalizedStatus = normalizeRedemptionStatus(row.status, row.expires_at);
  const { allowedModels, allowedModelItems, allowedModelNames } = resolveActiveAllowedModels(
    row.allowed_models_json,
    lookup
  );

  const rawProdName = (row.product_name || '').trim();
  const resolvedRawName =
    row.product_id && /[¥￥]|余额|机构/.test(rawProdName)
      ? queryOne<{ name: string }>(db, 'SELECT name FROM store_products WHERE id = ?', row.product_id)?.name || rawProdName
      : rawProdName;
  const productName = formatRedemptionDisplayName(
    resolvedRawName,
    amountCents,
    grantImageUnits,
    grantVideoSeconds
  );

  return {
    id: row.id,
    code: row.code,
    amount_cents: amountCents,
    amountCents,
    value_cents: amountCents,
    valueCents: amountCents,
    product_id: row.product_id ?? null,
    productId: row.product_id ?? null,
    product_name: productName,
    productName,
    product_type: productType,
    productType,
    grant_image_units: grantImageUnits,
    grantImageUnits,
    grant_video_seconds: grantVideoSeconds,
    grantVideoSeconds,
    quota_bucket: quotaBucket,
    quotaBucket,
    allowed_models: allowedModels,
    allowedModels,
    allowed_model_names: allowedModelNames,
    allowedModelNames,
    allowed_model_items: allowedModelItems,
    allowedModelItems,
    batch_tag: row.batch_tag ?? '',
    batchTag: row.batch_tag ?? '',
    status: normalizedStatus,
    raw_status: row.status,
    rawStatus: row.status,
    redeemed_by_org_id: row.redeemed_by_org_id ?? null,
    redeemedByOrgId: row.redeemed_by_org_id ?? null,
    redeemed_by_user_id: row.redeemed_by_user_id ?? null,
    redeemedByUserId: row.redeemed_by_user_id ?? null,
    redeemed_org_name: row.redeemed_org_name ?? null,
    redeemedOrgName: row.redeemed_org_name ?? null,
    redeemed_user_email: row.redeemed_user_email ?? null,
    redeemedUserEmail: row.redeemed_user_email ?? null,
    redeemed_at: row.redeemed_at ?? null,
    redeemedAt: row.redeemed_at ?? null,
    revoked_at: row.revoked_at ?? null,
    revokedAt: row.revoked_at ?? null,
    expires_at: row.expires_at ?? null,
    expiresAt: row.expires_at ?? null,
    note: row.note ?? '',
    created_by: row.created_by ?? null,
    createdBy: row.created_by ?? null,
    created_at: row.created_at,
    createdAt: row.created_at,
  };
}

export function serializeRedemptionCodes(
  db: DatabaseSync,
  rows: RedemptionCodeRow[]
): SerializedRedemptionCode[] {
  const cache = buildRedemptionModelLookupCache(db);
  return rows.map((row) => serializeRedemptionCode(db, row, cache));
}

function defaultPrefixForProductType(productType: RedemptionProductType): string {
  if (productType === 'image_pack') return 'PFIMG';
  if (productType === 'video_pack') return 'PFVID';
  return 'PFBAL';
}

/**
 * 批量生成全类型激活码（支持 1~500 张；支持绑定商城套餐或自定义余额/额度）：
 * - 在单次 `BEGIN IMMEDIATE` 事务中批量写入 `redeem_codes`（同步写入 `value_cents` 与 `amount_cents`，状态 `unused`）；
 * - 返回批次号 `batchTag`（`cdbat_<12hex>`）与全部生成记录。
 */
export function createRedemptionCodeBatch(
  db: DatabaseSync,
  params: CreateRedemptionBatchParams
): { batchTag: string; codes: RedemptionCodeRow[] } {
  const count = Math.floor(params.count);
  if (!Number.isInteger(count) || count < 1 || count > MAX_BATCH_COUNT) {
    throw new AppError(400, 'INVALID_BATCH_COUNT', `单次生码数量必须在 1 到 ${MAX_BATCH_COUNT} 张之间`);
  }

  let normalizedExpiresAt: string | null = null;
  if (params.expiresAt !== undefined && params.expiresAt !== null && String(params.expiresAt).trim() !== '') {
    const rawExp = String(params.expiresAt).trim();
    const parsedMs = Date.parse(rawExp);
    if (!Number.isFinite(parsedMs)) {
      throw new AppError(400, 'INVALID_EXPIRES_AT', '过期时间格式无效，请使用合法 ISO 时间格式');
    }
    normalizedExpiresAt = new Date(parsedMs).toISOString();
  }

  const note = (params.note ?? '').trim().slice(0, 200);
  const customPrefixRaw = (params.prefix ?? '').trim().toUpperCase();
  if (customPrefixRaw && !/^[A-Z0-9]{2,10}$/.test(customPrefixRaw)) {
    throw new AppError(400, 'INVALID_CODE_PREFIX', '激活码前缀仅允许 2~10 位大写字母或数字');
  }

  const batchTag = `cdbat_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();

  const created = runImmediateTransaction(db, () => {
    let productId: string | null = null;
    let productName = '';
    let productType: RedemptionProductType = 'balance';
    let amountCents = 0;
    let grantImageUnits = 0;
    let grantVideoSeconds = 0;
    let quotaBucket = 'balance_all';
    let allowedModelsJson = '["*"]';

    const trimmedProductId = params.productId ? params.productId.trim() : '';
    if (trimmedProductId) {
      const sp = queryOne<StoreProductRow>(
        db,
        'SELECT * FROM store_products WHERE id = ?',
        trimmedProductId
      );
      if (!sp) {
        throw new AppError(404, 'PRODUCT_NOT_FOUND', `指定的商城套餐不存在：${trimmedProductId}`);
      }
      productId = sp.id;
      productName = sp.name;
      productType = sp.product_type;
      amountCents = Math.max(0, Math.floor(sp.grant_balance_cents || 0));
      grantImageUnits = Math.max(0, Math.floor(sp.grant_image_units || 0));
      grantVideoSeconds = Math.max(0, Math.floor(sp.grant_video_seconds || 0));
      quotaBucket = (sp.quota_bucket || 'balance_all').trim() || 'balance_all';
      allowedModelsJson = sp.allowed_models_json || '["*"]';

      if (amountCents <= 0 && grantImageUnits <= 0 && grantVideoSeconds <= 0) {
        throw new AppError(400, 'INVALID_PRODUCT_GRANT', '所选套餐未配置任何可发放余额或额度');
      }
    } else {
      amountCents = Math.floor(params.amountCents ?? 0);
      grantImageUnits = Math.max(0, Math.floor(params.grantImageUnits ?? 0));
      grantVideoSeconds = Math.max(0, Math.floor(params.grantVideoSeconds ?? 0));

      if (amountCents < 0 || amountCents > MAX_CUSTOM_AMOUNT_CENTS) {
        throw new AppError(400, 'INVALID_AMOUNT', '自定义积分范围必须为 100 ~ 100,000,000 积分');
      }
      if (grantImageUnits === 0 && grantVideoSeconds === 0) {
        if (amountCents < 100) {
          throw new AppError(400, 'INVALID_AMOUNT', '自定义积分兑换码面值最低为 100 积分');
        }
        productType = 'balance';
        productName = `通用积分兑换 ${formatCreditsLabel(amountCents)}`;
        quotaBucket = 'balance_all';
      } else if (grantImageUnits > 0 && amountCents === 0 && grantVideoSeconds === 0) {
        productType = 'image_pack';
        productName = `生图额度兑换码 · ${grantImageUnits} 张`;
        quotaBucket = (params.quotaBucket || 'image_all').trim() || 'image_all';
      } else if (grantVideoSeconds > 0 && amountCents === 0 && grantImageUnits === 0) {
        productType = 'video_pack';
        productName = `视频额度兑换码 · ${grantVideoSeconds} 秒`;
        quotaBucket = (params.quotaBucket || 'video_all').trim() || 'video_all';
      } else {
        productType = 'balance_pack';
        productName = `组合积分兑换码`;
        quotaBucket = (params.quotaBucket || 'balance_all').trim() || 'balance_all';
      }

      if (params.allowedModels && params.allowedModels.length > 0) {
        const cleaned = Array.from(
          new Set(params.allowedModels.map((m) => m.trim()).filter((m) => m.length > 0))
        );
        allowedModelsJson = JSON.stringify(cleaned.length > 0 ? cleaned : ['*']);
      }
    }

    const prefix = customPrefixRaw || defaultPrefixForProductType(productType);
    const seenInBatch = new Set<string>();
    const rows: RedemptionCodeRow[] = [];

    for (let i = 0; i < count; i++) {
      let insertedRow: RedemptionCodeRow | null = null;
      for (let retry = 0; retry < 8; retry++) {
        const codeStr = generateActivationCodeString(prefix);
        if (seenInBatch.has(codeStr)) continue;
        const exists = queryOne<{ id: string }>(db, 'SELECT id FROM redeem_codes WHERE code = ?', codeStr);
        if (exists) continue;

        seenInBatch.add(codeStr);
        const id = generateId('rc');
        execute(
          db,
          `INSERT INTO redeem_codes (
            id, code, value_cents, amount_cents,
            product_id, product_name, product_type,
            grant_image_units, grant_video_seconds,
            quota_bucket, allowed_models_json, batch_tag,
            status, note, created_by,
            redeemed_by_org_id, redeemed_by_user_id, redeemed_at, revoked_at,
            expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unused', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
          id,
          codeStr,
          amountCents,
          amountCents,
          productId,
          productName,
          productType,
          grantImageUnits,
          grantVideoSeconds,
          quotaBucket,
          allowedModelsJson,
          batchTag,
          note,
          params.createdBy || null,
          normalizedExpiresAt,
          now
        );

        insertedRow = {
          id,
          code: codeStr,
          value_cents: amountCents,
          amount_cents: amountCents,
          product_id: productId,
          product_name: productName,
          product_type: productType,
          grant_image_units: grantImageUnits,
          grant_video_seconds: grantVideoSeconds,
          quota_bucket: quotaBucket,
          allowed_models_json: allowedModelsJson,
          batch_tag: batchTag,
          status: 'unused',
          redeemed_by_org_id: null,
          redeemed_by_user_id: null,
          redeemed_at: null,
          revoked_at: null,
          expires_at: normalizedExpiresAt,
          note,
          created_by: params.createdBy || null,
          created_at: now,
        };
        break;
      }

      if (!insertedRow) {
        throw new AppError(500, 'CODE_GENERATION_COLLISION', '激活码生成碰撞，请稍后重试');
      }
      rows.push(insertedRow);
    }

    return rows;
  });

  recordAuditLog(db, {
    userId: params.createdBy || null,
    actorType: 'user',
    action: 'admin.codes.batch_created',
    resourceType: 'redeem_code_batch',
    resourceId: batchTag,
    metadata: {
      batch_tag: batchTag,
      count: created.length,
      product_id: created[0]?.product_id ?? null,
      product_type: created[0]?.product_type ?? 'balance',
      amount_cents: created[0]?.amount_cents ?? 0,
      grant_image_units: created[0]?.grant_image_units ?? 0,
      grant_video_seconds: created[0]?.grant_video_seconds ?? 0,
    },
  });

  return { batchTag, codes: created };
}

/**
 * 全类型激活码原子核销入账（防高并发抢兑双花，支持定向生图包 / 定向视频包 / 通用余额）：
 * - 在 `BEGIN IMMEDIATE` 写锁事务内执行条件更新 `WHERE id = ? AND status IN ('unused', 'active')`；
 * - 精准入账对应定向额度桶（防倒挂）或账户分余额，并写入不可篡改双录流水与安全审计日志。
 */
export function redeemActivationCode(
  db: DatabaseSync,
  params: RedeemActivationParams
): RedeemActivationResult {
  const normalizedCode = String(params.rawCode ?? '')
    .replace(/[\r\n\t\s]+/g, '')
    .toUpperCase();

  if (normalizedCode.length < 4 || normalizedCode.length > 64) {
    throw new AppError(400, 'INVALID_CODE_FORMAT', '请输入有效的激活码（长度 4~64 位）');
  }

  const now = new Date().toISOString();

  const txOutcome = runImmediateTransaction(db, () => {
    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', params.orgId);
    if (!org) {
      throw new AppError(404, 'ORG_NOT_FOUND', '用户账户不存在');
    }
    if (org.status !== 'active') {
      throw new AppError(403, 'ORG_SUSPENDED', '账户已被停用，无法核销激活码');
    }

    const row = queryOne<RedemptionCodeRow>(
      db,
      'SELECT * FROM redeem_codes WHERE code = ?',
      normalizedCode
    );
    if (!row) {
      throw new AppError(404, 'CODE_NOT_FOUND', '激活码不存在或输入有误，请核对后重试');
    }

    if (row.status === 'revoked' || row.status === 'disabled') {
      throw new AppError(400, 'CODE_REVOKED', '该激活码已被作废，无法使用');
    }
    if (row.status === 'redeemed') {
      throw new AppError(409, 'CODE_ALREADY_REDEEMED', '该激活码已被核销使用，请勿重复兑换');
    }
    if (row.status === 'expired') {
      throw new AppError(400, 'CODE_EXPIRED', '该激活码已超过有效期');
    }
    if (row.expires_at) {
      const expMs = Date.parse(row.expires_at);
      if (Number.isFinite(expMs) && expMs < Date.now()) {
        throw new AppError(400, 'CODE_EXPIRED', '该激活码已超过有效期');
      }
    }
    if (row.status !== 'unused' && row.status !== 'active') {
      throw new AppError(409, 'CODE_ALREADY_REDEEMED', '该激活码当前状态不可核销');
    }

    // 原子抢占核销（兼容旧状态 'active' 与新状态 'unused'，彻底杜绝并发抢兑双花）
    const claimRes = execute(
      db,
      `UPDATE redeem_codes
       SET status = 'redeemed',
           redeemed_by_org_id = ?,
           redeemed_by_user_id = ?,
           redeemed_at = ?
       WHERE id = ? AND status IN ('unused', 'active')`,
      params.orgId,
      params.userId,
      now,
      row.id
    );
    if (claimRes.changes !== 1) {
      throw new AppError(409, 'CODE_ALREADY_REDEEMED', '该激活码已被其他请求抢先核销');
    }

    const creditedCents = Math.max(0, Number(row.amount_cents || row.value_cents || 0));
    const grantImageUnits = Math.max(0, Number(row.grant_image_units || 0));
    const grantVideoSeconds = Math.max(0, Number(row.grant_video_seconds || 0));
    const productType = (row.product_type || 'balance') as RedemptionProductType;

    // 解析最新的防倒挂定向桶与适用模型集合（若绑定套餐仍存在，同步套餐最新在售分档模型，绝不跨档越权）
    let resolvedBucket = (row.quota_bucket || '').trim();
    let resolvedAllowedModelsJson = row.allowed_models_json || '["*"]';
    let resolvedProductName = (row.product_name || '').trim();
    if (row.product_id) {
      const sp = queryOne<StoreProductRow>(
        db,
        'SELECT * FROM store_products WHERE id = ?',
        row.product_id
      );
      if (sp) {
        if (!resolvedProductName || /[¥￥]|余额|机构/.test(resolvedProductName)) {
          resolvedProductName = sp.name;
        }
        if ((!resolvedBucket || resolvedBucket === 'balance_all') && sp.quota_bucket) {
          resolvedBucket = sp.quota_bucket;
        }
        if (sp.allowed_models_json && sp.allowed_models_json !== '["*"]') {
          resolvedAllowedModelsJson = sp.allowed_models_json;
        }
      }
    }
    if (!resolvedBucket) {
      resolvedBucket =
        grantImageUnits > 0
          ? 'image_all'
          : grantVideoSeconds > 0
            ? 'video_all'
            : 'balance_all';
    }

    const itemLabel = formatRedemptionDisplayName(
      resolvedProductName,
      creditedCents,
      grantImageUnits,
      grantVideoSeconds
    );

    // 1. 发放通用积分（底层整数分 1:1 映射）
    if (creditedCents > 0) {
      creditOrgBalanceTx(db, {
        orgId: params.orgId,
        amountCents: creditedCents,
        type: 'redeem',
        referenceType: 'redeem_code',
        referenceId: row.id,
        description: `兑换码核销入账：${itemLabel}（+${formatCreditsLabel(creditedCents)}，码 ${row.code}）`,
      });
    }

    // 2. 发放定向生图额度桶（防倒挂）
    if (grantImageUnits > 0) {
      const imgBucketKey = resolvedBucket !== 'balance_all' ? resolvedBucket : 'image_all';
      resolvedBucket = imgBucketKey;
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
        params.orgId,
        imgBucketKey,
        resolvedAllowedModelsJson,
        grantImageUnits,
        grantImageUnits,
        now
      );
      execute(
        db,
        'UPDATE organizations SET image_quota_remaining = image_quota_remaining + ?, updated_at = ? WHERE id = ?',
        grantImageUnits,
        now,
        params.orgId
      );
      const orgNow = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', params.orgId)!;
      execute(
        db,
        `INSERT INTO ledger_entries (
          id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
          quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
        ) VALUES (?, ?, 'quota_grant', 'quota', 0, 0, 0, ?, 'image', ?, ?, 'redeem_code', ?, ?, ?)`,
        generateId('led'),
        params.orgId,
        grantImageUnits,
        orgNow.balance_cents,
        orgNow.frozen_cents,
        row.id,
        `激活码核销入账：${itemLabel}（+${grantImageUnits} 张 · ${getBucketLabel(imgBucketKey)}，码 ${row.code}）`,
        now
      );
    }

    // 3. 发放定向视频时长桶（防倒挂）
    if (grantVideoSeconds > 0) {
      const vidBucketKey = resolvedBucket !== 'balance_all' ? resolvedBucket : 'video_all';
      resolvedBucket = vidBucketKey;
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
        params.orgId,
        vidBucketKey,
        resolvedAllowedModelsJson,
        grantVideoSeconds,
        grantVideoSeconds,
        now
      );
      execute(
        db,
        'UPDATE organizations SET video_seconds_remaining = video_seconds_remaining + ?, updated_at = ? WHERE id = ?',
        grantVideoSeconds,
        now,
        params.orgId
      );
      const orgNow = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', params.orgId)!;
      execute(
        db,
        `INSERT INTO ledger_entries (
          id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
          quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
        ) VALUES (?, ?, 'quota_grant', 'quota', 0, 0, 0, ?, 'video_second', ?, ?, 'redeem_code', ?, ?, ?)`,
        generateId('led'),
        params.orgId,
        grantVideoSeconds,
        orgNow.balance_cents,
        orgNow.frozen_cents,
        row.id,
        `激活码核销入账：${itemLabel}（+${grantVideoSeconds} 秒 · ${getBucketLabel(vidBucketKey)}，码 ${row.code}）`,
        now
      );
    }

    // 4. 累加绑定套餐销量
    if (row.product_id) {
      execute(
        db,
        'UPDATE store_products SET sales_count = sales_count + 1, updated_at = ? WHERE id = ?',
        now,
        row.product_id
      );
    }

    const updatedOrg = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', params.orgId)!;
    const quotaBuckets = listOrgQuotaBuckets(db, params.orgId);
    const modelCache = buildRedemptionModelLookupCache(db);
    const { allowedModels, allowedModelItems } = resolveActiveAllowedModels(
      resolvedAllowedModelsJson,
      modelCache
    );

    return {
      codeId: row.id,
      result: {
        code: row.code,
        productId: row.product_id ?? null,
        productName: itemLabel,
        productType,
        creditedCents,
        creditCents: creditedCents,
        grantImageUnits,
        grantVideoSeconds,
        quotaBucket: resolvedBucket,
        allowedModels,
        allowedModelItems,
        balanceAfterCents: updatedOrg.balance_cents,
        imageQuotaRemaining: updatedOrg.image_quota_remaining ?? 0,
        videoSecondsRemaining: updatedOrg.video_seconds_remaining ?? 0,
        quotaBuckets,
      } satisfies RedeemActivationResult,
    };
  });

  recordAuditLog(db, {
    orgId: params.orgId,
    userId: params.userId,
    actorType: 'user',
    action: 'billing.code_redeemed',
    resourceType: 'redeem_code',
    resourceId: txOutcome.codeId,
    metadata: {
      code: txOutcome.result.code,
      product_id: txOutcome.result.productId,
      product_type: txOutcome.result.productType,
      credited_cents: txOutcome.result.creditedCents,
      grant_image_units: txOutcome.result.grantImageUnits,
      grant_video_seconds: txOutcome.result.grantVideoSeconds,
      quota_bucket: txOutcome.result.quotaBucket,
    },
  });

  return txOutcome.result;
}

/**
 * 作废未核销激活码（仅允许作废 `unused` / `active` 状态；已核销返回 `409 CODE_ALREADY_REDEEMED`）
 */
export function revokeRedemptionCode(
  db: DatabaseSync,
  codeId: string,
  operatorUserId: string
): RedemptionCodeRow {
  const now = new Date().toISOString();

  const updated = runImmediateTransaction(db, () => {
    const row = queryOne<RedemptionCodeRow>(
      db,
      'SELECT * FROM redeem_codes WHERE id = ?',
      codeId
    );
    if (!row) {
      throw new AppError(404, 'CODE_NOT_FOUND', '指定的激活码不存在');
    }
    if (row.status === 'redeemed') {
      throw new AppError(409, 'CODE_ALREADY_REDEEMED', '该激活码已被核销，无法作废');
    }
    if (row.status === 'revoked' || row.status === 'disabled') {
      throw new AppError(400, 'CODE_ALREADY_REVOKED', '该激活码已处于作废状态');
    }
    if (row.status !== 'unused' && row.status !== 'active') {
      throw new AppError(400, 'CODE_CANNOT_REVOKE', '该激活码当前状态不可作废');
    }

    const res = execute(
      db,
      `UPDATE redeem_codes
       SET status = 'revoked', revoked_at = ?
       WHERE id = ? AND status IN ('unused', 'active')`,
      now,
      row.id
    );
    if (res.changes !== 1) {
      throw new AppError(409, 'CODE_ALREADY_REDEEMED', '该激活码刚刚已被核销，无法作废');
    }

    return queryOne<RedemptionCodeRow>(db, 'SELECT * FROM redeem_codes WHERE id = ?', row.id)!;
  });

  recordAuditLog(db, {
    userId: operatorUserId || null,
    actorType: 'user',
    action: 'admin.code_revoked',
    resourceType: 'redeem_code',
    resourceId: updated.id,
    metadata: {
      code: updated.code,
      batch_tag: updated.batch_tag,
      product_id: updated.product_id,
    },
  });

  return updated;
}

function escapeSafeCsvCell(raw: string | number | null | undefined): string {
  let str = raw === null || raw === undefined ? '' : String(raw);
  // 严格防 Excel / LibreOffice CSV 公式注入
  if (/^[\t\r]|^\s*[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatStatusCsvLabel(row: RedemptionCodeRow): string {
  const norm = normalizeRedemptionStatus(row.status, row.expires_at);
  switch (norm) {
    case 'unused':
      return '未使用';
    case 'redeemed':
      return '已核销';
    case 'revoked':
      return '已作废';
    case 'expired':
      return '已过期';
  }
}

/**
 * 导出激活码列表：
 * - `txt`：每行一条纯激活码（零表头、零杂项，可直接一键导入任何外部发卡商城）；
 * - `csv`：带 UTF-8 BOM 与严格防 Excel 公式注入的发卡/核销完整台账。
 */
export function exportRedemptionCodes(
  codes: RedemptionCodeRow[],
  format: 'txt' | 'csv'
): { content: Buffer; contentType: string; filename: string } {
  const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  if (format === 'txt') {
    const body = codes.length > 0 ? codes.map((c) => c.code).join('\r\n') + '\r\n' : '';
    return {
      content: Buffer.from(body, 'utf8'),
      contentType: 'text/plain; charset=utf-8',
      filename: `prismforge-codes-${dateTag}.txt`,
    };
  }

  const headers = [
    '激活码',
    '状态',
    '绑定套餐',
    '余额(元)',
    '图片张数',
    '视频秒数',
    '批次号',
    '过期时间',
    '备注',
    '核销时间',
  ];

  const lines: string[] = [headers.map(escapeSafeCsvCell).join(',')];
  for (const row of codes) {
    const amountCents = Math.max(0, Number(row.amount_cents || row.value_cents || 0));
    const pkgName = formatRedemptionDisplayName(
      row.product_name,
      amountCents,
      Math.max(0, Number(row.grant_image_units || 0)),
      Math.max(0, Number(row.grant_video_seconds || 0))
    );
    const csvRow = [
      row.code,
      formatStatusCsvLabel(row),
      pkgName,
      (amountCents / 100).toFixed(2),
      Math.max(0, Number(row.grant_image_units || 0)),
      Math.max(0, Number(row.grant_video_seconds || 0)),
      row.batch_tag || '',
      row.expires_at || '',
      row.note || '',
      row.redeemed_at || '',
    ];
    lines.push(csvRow.map(escapeSafeCsvCell).join(','));
  }

  return {
    content: Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8'),
    contentType: 'text/csv; charset=utf-8',
    filename: `prismforge-codes-${dateTag}.csv`,
  };
}
