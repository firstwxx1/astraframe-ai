import { Router, type Request } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { createRequireSessionMiddleware, requireCsrfMiddleware } from '../middleware/auth.js';
import { AppError, asyncHandler, paramStr } from '../middleware/errorHandler.js';
import {
  generateId,
  signSandboxPayment,
  verifySandboxPayment,
} from '../security/crypto.js';
import { escapeCsvCell } from '../security/sanitize.js';
import { recordAuditLog } from '../services/audit.js';
import {
  currentMonthKey,
  extractIdempotencyKey,
  fulfillOrderTx,
  hashRequestPayload,
  listOrgQuotaBuckets,
  type IdempotencyRecord,
  type OrderRow,
  type OrgRow,
  type StoreProductRow,
} from '../services/billing.js';
import {
  buildEpayPayUrl,
  getEpayMerchantKey,
  isEffectiveRedeemOnly,
  loadPaymentConfigs,
  verifyEpaySignature,
} from '../services/epay.js';
import {
  redeemActivationCode,
  serializeRedemptionCodes,
  type RedemptionCodeRow,
} from '../services/redemption.js';
import { dispatchOrgWebhooksAsync } from '../services/webhookDispatcher.js';

const VALID_PAYMENT_CHANNELS = [
  'sandbox',
  'bank_transfer',
  'epay_alipay',
  'epay_wxpay',
  'qrcode_alipay',
  'qrcode_wxpay',
] as const;

const createOrderSchema = z.object({
  product_id: z.string().trim().min(1).max(64).optional(),
  package_id: z.string().trim().min(1).max(64).optional(),
  amount_cents: z
    .number()
    .int('充值金额必须为整数分')
    .min(100, '最低充值 ¥1.00')
    .max(10_000_000, '单笔最高充值 ¥100,000')
    .optional(),
  payment_channel: z.enum(VALID_PAYMENT_CHANNELS),
  bank_reference: z.string().trim().max(120).optional(),
  external_trade_no: z.string().trim().max(120).optional(),
  payer_note: z.string().trim().max(240).default(''),
  note: z.string().trim().max(240).default(''),
});

const sandboxPaySchema = z.object({
  signature: z.string().trim().min(16, '缺少支付签名'),
  timestamp: z.number().int('签名时间戳无效'),
});

const redeemSchema = z.object({
  code: z.string().trim().min(4, '请输入有效的兑换码').max(64),
});

const createInvoiceSchema = z.object({
  title: z.string().trim().min(2, '请输入企业发票抬头').max(120),
  tax_id: z.string().trim().min(10, '请输入有效纳税人识别号').max(32),
  amount_cents: z.number().int('开票金额必须为整数分').min(100, '最低开票金额 ¥1.00').max(100_000_000),
  email: z.string().trim().email('请输入有效收票邮箱').max(120),
  invoice_type: z.enum(['vat_normal', 'vat_special']).default('vat_normal'),
});

const LEDGER_TYPE_LABELS: Record<string, string> = {
  topup_sandbox: '在线沙箱充值',
  topup_bank: '企业对公转账入账',
  topup_epay: '易支付在线入账',
  topup_qrcode: '扫码收款核销入账',
  redeem: '兑换码核销入账',
  admin_adjust: '平台人工调账',
  quota_grant: '商城资源包额度发放',
  image_charge: '图像生成按张扣费',
  image_refund: '图像生成失败退费',
  video_freeze: '视频生成下单冻结',
  video_charge: '视频生成按秒结算',
  video_refund: '视频生成退还冻结额',
  quota_image_charge: '图像资源包额度抵扣',
  quota_image_refund: '图像资源包额度退还',
  quota_video_freeze: '视频资源包额度冻结',
  quota_video_charge: '视频资源包按秒结算',
  quota_video_refund: '视频资源包额度退还',
};

function deriveRequestOrigin(req: Request, fallbackBaseUrl?: string): string {
  if (fallbackBaseUrl && /^https?:\/\//i.test(fallbackBaseUrl.trim())) {
    return fallbackBaseUrl.trim().replace(/\/+$/, '');
  }
  const proto = req.protocol || 'https';
  const host = req.get('host') || '127.0.0.1:4000';
  return `${proto}://${host}`;
}

function normalizeCreateOrderBody(raw: unknown, allowSandboxPay: boolean): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') {
    throw new AppError(400, 'INVALID_ORDER', '订单请求体无效');
  }
  const obj = raw as Record<string, unknown>;
  for (const forbidden of ['bonus_cents', 'credit_cents', 'grant_image_units', 'grant_video_seconds', 'grant_balance_cents']) {
    if (forbidden in obj && obj[forbidden] !== undefined) {
      throw new AppError(400, 'CLIENT_PRICE_OVERRIDE_FORBIDDEN', `禁止客户端传入计费权益字段 ${forbidden}`);
    }
  }

  const rawChannel = obj.payment_channel ?? obj.paymentChannel ?? obj.payment_method ?? obj.paymentMethod;
  const resolvedChannel = rawChannel === undefined ? (allowSandboxPay ? 'sandbox' : 'sandbox') : rawChannel;

  if (!allowSandboxPay && (resolvedChannel === 'sandbox' || resolvedChannel === 'sandbox_pay')) {
    throw new AppError(
      403,
      'SANDBOX_DISABLED',
      '生产环境已禁用沙箱模拟支付，请选择易支付、扫码支付、企业对公银行转账或兑换码核销'
    );
  }

  return {
    product_id: obj.product_id ?? obj.productId,
    package_id: obj.package_id ?? obj.packageId,
    amount_cents: obj.amount_cents ?? obj.customAmountCents,
    payment_channel: resolvedChannel,
    bank_reference: obj.bank_reference ?? obj.bankReference,
    external_trade_no: obj.external_trade_no ?? obj.externalTradeNo,
    payer_note: obj.payer_note ?? obj.payerNote ?? obj.note ?? '',
    note: obj.note ?? obj.payer_note ?? obj.payerNote ?? '',
  };
}

function assertPaymentChannelsOpen(db: DatabaseSync, config: AppConfig): void {
  if (isEffectiveRedeemOnly(db, config)) {
    throw new AppError(
      403,
      'PAYMENT_CHANNEL_DISABLED',
      '当前平台已切换为纯激活码兑换模式，请前往指定商城购买激活码后在此核销入账'
    );
  }
}

export function createBillingRouter(db: DatabaseSync, config: AppConfig): Router {
  const router = Router();
  const requireSession = createRequireSessionMiddleware(db);

  // ======================== 易支付公开异步回调（纯激活码模式严格 403 拦截） ========================
  const handleEpayNotify = asyncHandler((req, res) => {
    assertPaymentChannelsOpen(db, config);
    const rawParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.query)) {
      if (typeof v === 'string') rawParams[k] = v;
    }
    if (req.body && typeof req.body === 'object') {
      for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) {
        if (typeof v === 'string' || typeof v === 'number') {
          rawParams[k] = String(v);
        }
      }
    }

    const merchantKey = getEpayMerchantKey(db, config);
    const paymentCfgs = loadPaymentConfigs(db);
    if (!merchantKey || !paymentCfgs.epay.enabled) {
      res.status(403).type('text/plain').send('fail');
      return;
    }

    const incomingSign = rawParams.sign;
    if (!verifyEpaySignature(rawParams, incomingSign, merchantKey)) {
      recordAuditLog(db, {
        actorType: 'system',
        action: 'billing.epay.invalid_signature',
        resourceType: 'order',
        resourceId: rawParams.out_trade_no || '',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        status: 'failure',
        metadata: { out_trade_no: rawParams.out_trade_no || '' },
      });
      res.status(400).type('text/plain').send('fail');
      return;
    }

    if (paymentCfgs.epay.merchantId && rawParams.pid && rawParams.pid !== paymentCfgs.epay.merchantId) {
      res.status(400).type('text/plain').send('fail');
      return;
    }

    if (rawParams.trade_status !== 'TRADE_SUCCESS') {
      res.status(200).type('text/plain').send('success');
      return;
    }

    const orderId = (rawParams.out_trade_no || '').trim();
    const moneyStr = (rawParams.money || '').trim();
    if (!orderId || !/^\d+(\.\d{1,2})?$/.test(moneyStr)) {
      res.status(400).type('text/plain').send('fail');
      return;
    }
    const paidCents = Math.round(Number(moneyStr) * 100);

    const outcome = runImmediateTransaction(db, () => {
      const order = queryOne<OrderRow>(db, 'SELECT * FROM orders WHERE id = ?', orderId);
      if (!order) return { ok: false as const, reason: 'ORDER_NOT_FOUND' };
      if (order.amount_cents !== paidCents) {
        return { ok: false as const, reason: 'AMOUNT_MISMATCH', orgId: order.org_id };
      }
      const fulfilled = fulfillOrderTx(db, {
        order,
        ledgerTopupType: 'topup_epay',
        externalTradeNo: rawParams.trade_no || order.external_trade_no,
        reviewNote: '易支付异步回调自动发货',
      });
      return { ok: true as const, ...fulfilled };
    });

    if (!outcome.ok) {
      recordAuditLog(db, {
        orgId: outcome.orgId ?? null,
        actorType: 'system',
        action: 'billing.epay.notify_rejected',
        resourceType: 'order',
        resourceId: orderId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        status: 'failure',
        metadata: { reason: outcome.reason, paid_cents: paidCents },
      });
      res.status(400).type('text/plain').send('fail');
      return;
    }

    if (!outcome.alreadyPaid) {
      recordAuditLog(db, {
        orgId: outcome.order.org_id,
        actorType: 'system',
        action: 'billing.epay.paid',
        resourceType: 'order',
        resourceId: outcome.order.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          amount_cents: outcome.order.amount_cents,
          credit_cents: outcome.order.credit_cents,
          grant_image_units: outcome.order.grant_image_units,
          grant_video_seconds: outcome.order.grant_video_seconds,
          trade_no: rawParams.trade_no || '',
        },
      });
      dispatchOrgWebhooksAsync(db, config, outcome.order.org_id, 'order.paid', {
        order_id: outcome.order.id,
        amount_cents: outcome.order.amount_cents,
        credit_cents: outcome.order.credit_cents,
        grant_image_units: outcome.order.grant_image_units,
        grant_video_seconds: outcome.order.grant_video_seconds,
        balance_cents: outcome.org.balance_cents,
        image_quota_remaining: outcome.org.image_quota_remaining,
        video_seconds_remaining: outcome.org.video_seconds_remaining,
      });
    }

    res.status(200).type('text/plain').send('success');
  });

  router.get('/notify/epay', handleEpayNotify);
  router.post('/notify/epay', handleEpayNotify);

  // ======================== 以下路由全部强制会话登录 + CSRF 校验 ========================
  router.use(requireSession);
  router.use(requireCsrfMiddleware);

  router.get(
    '/summary',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', s.orgId);
      if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '机构不存在');

      const agg = queryOne<{
        total_topup: number;
        total_spend: number;
        total_refund: number;
      }>(
        db,
        `SELECT
           COALESCE(SUM(CASE WHEN type IN ('topup_sandbox','topup_bank','topup_epay','topup_qrcode','redeem') THEN amount_cents
                             WHEN type = 'admin_adjust' AND amount_cents > 0 THEN amount_cents ELSE 0 END), 0) AS total_topup,
           COALESCE(SUM(billed_cents), 0) AS total_spend,
           COALESCE(SUM(CASE WHEN type IN ('video_refund','image_refund') THEN amount_cents ELSE 0 END), 0) AS total_refund
         FROM ledger_entries
         WHERE org_id = ?`,
        s.orgId
      );

      const monthPrefix = `${currentMonthKey()}%`;
      const monthSpend = queryOne<{ total: number }>(
        db,
        'SELECT COALESCE(SUM(billed_cents), 0) AS total FROM ledger_entries WHERE org_id = ? AND created_at LIKE ?',
        s.orgId,
        monthPrefix
      )?.total ?? 0;

      const quotaBuckets = listOrgQuotaBuckets(db, org.id);
      res.json({
        balance_cents: org.balance_cents,
        frozen_cents: org.frozen_cents,
        image_quota_remaining: org.image_quota_remaining ?? 0,
        video_seconds_remaining: org.video_seconds_remaining ?? 0,
        video_seconds_frozen: org.video_seconds_frozen ?? 0,
        imageQuotaRemaining: org.image_quota_remaining ?? 0,
        videoSecondsRemaining: org.video_seconds_remaining ?? 0,
        videoSecondsFrozen: org.video_seconds_frozen ?? 0,
        quotaBuckets,
        quota_buckets: quotaBuckets,
        discount_bps: org.discount_bps,
        total_topup_cents: agg?.total_topup ?? 0,
        total_spend_cents: agg?.total_spend ?? 0,
        month_spend_cents: monthSpend,
        total_refund_cents: agg?.total_refund ?? 0,
      });
    })
  );

  router.get(
    '/ledger',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const typeFilter = typeof req.query.type === 'string' ? req.query.type : undefined;
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50) || 50));
      const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);

      const conditions = ['org_id = ?'];
      const args: Array<string | number> = [s.orgId];

      if (typeFilter && Object.prototype.hasOwnProperty.call(LEDGER_TYPE_LABELS, typeFilter)) {
        conditions.push('type = ?');
        args.push(typeFilter);
      }

      const whereSql = conditions.join(' AND ');
      const total = queryOne<{ cnt: number }>(db, `SELECT COUNT(*) AS cnt FROM ledger_entries WHERE ${whereSql}`, ...args)?.cnt ?? 0;
      const entries = queryAll<{
        id: string;
        type: string;
        billing_mode: string;
        amount_cents: number;
        frozen_delta_cents: number;
        billed_cents: number;
        quota_delta: number;
        quota_unit: string;
        balance_after_cents: number;
        frozen_after_cents: number;
        reference_type: string;
        reference_id: string;
        description: string;
        created_at: string;
      }>(
        db,
        `SELECT id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
                quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
         FROM ledger_entries
         WHERE ${whereSql}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset
      );

      res.json({ entries, total });
    })
  );

  router.get(
    '/ledger/export',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const rows = queryAll<{
        id: string;
        created_at: string;
        type: string;
        billing_mode: string;
        amount_cents: number;
        frozen_delta_cents: number;
        billed_cents: number;
        quota_delta: number;
        quota_unit: string;
        balance_after_cents: number;
        frozen_after_cents: number;
        reference_id: string;
        description: string;
      }>(
        db,
        `SELECT id, created_at, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
                quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_id, description
         FROM ledger_entries
         WHERE org_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 5000`,
        s.orgId
      );

      const headers = [
        '流水号',
        '时间(UTC)',
        '业务类型',
        '计费轨道',
        '可用余额变动(元)',
        '冻结金额变动(元)',
        '实际消费(元)',
        '资源包额度变动',
        '变动后可用余额(元)',
        '变动后冻结余额(元)',
        '关联单号',
        '摘要说明',
      ];

      const lines = [headers.map(escapeCsvCell).join(',')];
      for (const r of rows) {
        const quotaText =
          r.quota_delta !== 0
            ? `${r.quota_delta > 0 ? '+' : ''}${r.quota_delta}${r.quota_unit === 'image' ? '张' : r.quota_unit === 'video_second' ? '秒' : ''}`
            : '0';
        lines.push(
          [
            r.id,
            r.created_at,
            LEDGER_TYPE_LABELS[r.type] || r.type,
            r.billing_mode === 'quota' ? '资源包额度' : '钱包余额',
            (r.amount_cents / 100).toFixed(2),
            (r.frozen_delta_cents / 100).toFixed(2),
            (r.billed_cents / 100).toFixed(2),
            quotaText,
            (r.balance_after_cents / 100).toFixed(2),
            (r.frozen_after_cents / 100).toFixed(2),
            r.reference_id,
            r.description,
          ]
            .map(escapeCsvCell)
            .join(',')
        );
      }

      const bomCsv = `\uFEFF${lines.join('\r\n')}\r\n`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="prismforge-ledger-${currentMonthKey()}.csv"`
      );
      res.send(bomCsv);
    })
  );

  router.get(
    '/orders',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const orders = queryAll<OrderRow>(
        db,
        'SELECT * FROM orders WHERE org_id = ? ORDER BY created_at DESC LIMIT 100',
        s.orgId
      );

      const nowSec = Math.floor(Date.now() / 1000);
      res.json({
        orders: orders.map((o) => ({
          ...o,
          ...(config.allowSandboxPay && o.payment_method === 'sandbox' && o.status === 'pending'
            ? {
                sandbox_payment: {
                  timestamp: nowSec,
                  signature: signSandboxPayment(
                    config.sandboxPaySecret,
                    o.id,
                    o.org_id,
                    o.amount_cents,
                    nowSec
                  ),
                },
              }
            : {}),
        })),
      });
    })
  );

  router.get(
    '/orders/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const order = queryOne<OrderRow>(
        db,
        'SELECT * FROM orders WHERE id = ? AND org_id = ?',
        paramStr(req.params.id),
        s.orgId
      );
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', '订单不存在');
      }
      const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', s.orgId)!;
      const quotaBuckets = listOrgQuotaBuckets(db, org.id);
      res.json({
        order,
        assets: {
          balance_cents: org.balance_cents,
          frozen_cents: org.frozen_cents,
          image_quota_remaining: org.image_quota_remaining,
          video_seconds_remaining: org.video_seconds_remaining,
          video_seconds_frozen: org.video_seconds_frozen,
          imageQuotaRemaining: org.image_quota_remaining,
          videoSecondsRemaining: org.video_seconds_remaining,
          videoSecondsFrozen: org.video_seconds_frozen,
          quotaBuckets,
          quota_buckets: quotaBuckets,
        },
      });
    })
  );

  router.post(
    '/orders',
    asyncHandler((req, res) => {
      assertPaymentChannelsOpen(db, config);
      const s = req.authSession!;
      const normalized = normalizeCreateOrderBody(req.body, config.allowSandboxPay);
      const body = createOrderSchema.parse(normalized);

      if (!body.product_id && !body.package_id && !body.amount_cents) {
        throw new AppError(400, 'INVALID_ORDER', '请选择商城商品、充值套餐或输入自定义充值金额');
      }

      let packageId: string | null = null;
      let productId: string | null = null;
      let productName = '自定义金额充值';
      let productType: 'image_pack' | 'video_pack' | 'balance_pack' = 'balance_pack';
      let amountCents = 0;
      let bonusCents = 0;
      let creditCents = 0;
      let grantImageUnits = 0;
      let grantVideoSeconds = 0;
      let allowedModelsJson = '["*"]';
      let quotaBucket = 'balance_all';

      if (body.product_id) {
        const sp = queryOne<StoreProductRow>(
          db,
          'SELECT * FROM store_products WHERE id = ? AND enabled = 1',
          body.product_id
        );
        if (!sp) {
          throw new AppError(404, 'PRODUCT_NOT_FOUND', '所选商城商品不存在或已下架');
        }
        if (body.amount_cents !== undefined && body.amount_cents !== sp.price_cents) {
          throw new AppError(400, 'CLIENT_PRICE_OVERRIDE_FORBIDDEN', '订单金额与商品官方定价不一致');
        }
        productId = sp.id;
        productName = sp.name;
        productType = sp.product_type;
        amountCents = sp.price_cents;
        creditCents = sp.grant_balance_cents;
        bonusCents = Math.max(0, sp.grant_balance_cents - sp.price_cents);
        grantImageUnits = sp.grant_image_units;
        grantVideoSeconds = sp.grant_video_seconds;
        allowedModelsJson = sp.allowed_models_json || '["*"]';
        quotaBucket = sp.quota_bucket || 'balance_all';
      } else if (body.package_id) {
        const pkg = queryOne<{
          id: string;
          name: string;
          pay_amount_cents: number;
          bonus_cents: number;
          credit_cents: number;
        }>(db, "SELECT * FROM packages WHERE id = ? AND status = 'active'", body.package_id);
        if (!pkg) {
          throw new AppError(404, 'PACKAGE_NOT_FOUND', '所选充值套餐不存在或已下架');
        }
        if (body.amount_cents !== undefined && body.amount_cents !== pkg.pay_amount_cents) {
          throw new AppError(400, 'CLIENT_PRICE_OVERRIDE_FORBIDDEN', '订单金额与套餐官方定价不一致');
        }
        packageId = pkg.id;
        productName = pkg.name;
        productType = 'balance_pack';
        amountCents = pkg.pay_amount_cents;
        bonusCents = pkg.bonus_cents;
        creditCents = pkg.credit_cents;
      } else {
        amountCents = body.amount_cents!;
        bonusCents = 0;
        creditCents = amountCents;
      }

      const channel = body.payment_channel;
      const tradeRef = (body.external_trade_no || body.bank_reference || '').trim() || null;

      if (channel === 'bank_transfer' && (!tradeRef || tradeRef.length < 4)) {
        throw new AppError(400, 'BANK_REFERENCE_REQUIRED', '企业对公银行转账需填写银行打款流水号（至少 4 位）');
      }
      if ((channel === 'qrcode_alipay' || channel === 'qrcode_wxpay') && (!tradeRef || tradeRef.length < 4)) {
        throw new AppError(400, 'TRADE_NO_REQUIRED', '扫码直付需填写支付宝/微信账单交易单号（至少 4 位）');
      }

      const id = generateId('ord');
      const now = new Date().toISOString();
      let payUrl: string | null = null;

      if (channel === 'epay_alipay' || channel === 'epay_wxpay') {
        const payCfgs = loadPaymentConfigs(db);
        const merchantKey = getEpayMerchantKey(db, config);
        if (!payCfgs.epay.enabled || !payCfgs.epay.gatewayUrl || !payCfgs.epay.merchantId || !merchantKey) {
          throw new AppError(400, 'EPAY_NOT_CONFIGURED', '易支付在线收款尚未开启或配置不完整，请选择其他支付方式');
        }
        if (channel === 'epay_alipay' && !payCfgs.epay.enableAlipay) {
          throw new AppError(400, 'EPAY_CHANNEL_DISABLED', '易支付支付宝通道未开启');
        }
        if (channel === 'epay_wxpay' && !payCfgs.epay.enableWxpay) {
          throw new AppError(400, 'EPAY_CHANNEL_DISABLED', '易支付微信通道未开启');
        }
        const origin = deriveRequestOrigin(req, payCfgs.epay.notifyBaseUrl);
        payUrl = buildEpayPayUrl({
          gatewayUrl: payCfgs.epay.gatewayUrl,
          merchantId: payCfgs.epay.merchantId,
          merchantKey,
          type: channel === 'epay_alipay' ? 'alipay' : 'wxpay',
          outTradeNo: id,
          name: productName,
          amountCents,
          notifyUrl: `${origin}/api/billing/notify/epay`,
          returnUrl: `${origin}/console/billing?order=${id}`,
        });
      }

      execute(
        db,
        `INSERT INTO orders (
          id, org_id, user_id, package_id, package_name,
          product_id, product_name, product_type,
          payment_method, payment_channel,
          amount_cents, bonus_cents, credit_cents,
          grant_image_units, grant_video_seconds,
          allowed_models_json, quota_bucket,
          status, bank_reference, external_trade_no, payer_note, pay_url, note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
        id,
        s.orgId,
        s.userId,
        packageId,
        productName,
        productId,
        productName,
        productType,
        channel,
        channel,
        amountCents,
        bonusCents,
        creditCents,
        grantImageUnits,
        grantVideoSeconds,
        allowedModelsJson,
        quotaBucket,
        channel === 'bank_transfer' ? tradeRef : null,
        tradeRef,
        body.payer_note,
        payUrl,
        body.note,
        now,
        now
      );

      const order = queryOne<OrderRow>(db, 'SELECT * FROM orders WHERE id = ?', id)!;
      const nowSec = Math.floor(Date.now() / 1000);
      const sandboxPayment =
        channel === 'sandbox' && config.allowSandboxPay
          ? {
              timestamp: nowSec,
              signature: signSandboxPayment(config.sandboxPaySecret, order.id, s.orgId, order.amount_cents, nowSec),
            }
          : undefined;

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'billing.order.created',
        resourceType: 'order',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          payment_channel: channel,
          product_id: productId,
          amount_cents: amountCents,
          credit_cents: creditCents,
          grant_image_units: grantImageUnits,
          grant_video_seconds: grantVideoSeconds,
        },
      });

      res.status(201).json({
        order,
        ...(payUrl ? { pay_url: payUrl, payUrl } : {}),
        ...(sandboxPayment ? { sandbox_payment: sandboxPayment } : {}),
      });
    })
  );

  router.post(
    '/orders/:id/sandbox-pay',
    asyncHandler((req, res) => {
      assertPaymentChannelsOpen(db, config);
      if (!config.allowSandboxPay) {
        throw new AppError(
          403,
          'SANDBOX_DISABLED',
          '生产环境已禁用沙箱模拟支付，请使用企业对公银行转账或兑换码核销'
        );
      }
      const s = req.authSession!;
      const body = sandboxPaySchema.parse(req.body);
      const orderId = paramStr(req.params.id);
      const idemKey = extractIdempotencyKey(req.headers['idempotency-key']);
      const idemScope = `billing:sandbox-pay:${s.orgId}:${orderId}`;
      const reqHash = hashRequestPayload({ orderId, timestamp: body.timestamp });

      const result = runImmediateTransaction(db, () => {
        if (idemKey) {
          const existingIdem = queryOne<IdempotencyRecord>(
            db,
            'SELECT * FROM idempotency_keys WHERE scope_key = ? AND idem_key = ?',
            idemScope,
            idemKey
          );
          if (existingIdem) {
            if (existingIdem.request_hash !== reqHash) {
              throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key 参数冲突');
            }
            if (existingIdem.status === 'completed' && existingIdem.response_body) {
              return JSON.parse(existingIdem.response_body) as {
                order: OrderRow;
                balance_cents: number;
                image_quota_remaining: number;
                video_seconds_remaining: number;
                already_paid: boolean;
              };
            }
          }
        }

        const order = queryOne<OrderRow>(
          db,
          'SELECT * FROM orders WHERE id = ? AND org_id = ?',
          orderId,
          s.orgId
        );
        if (!order) {
          throw new AppError(404, 'ORDER_NOT_FOUND', '订单不存在');
        }
        if (order.payment_channel !== 'sandbox') {
          throw new AppError(400, 'NOT_SANDBOX_ORDER', '仅在线沙箱支付订单支持即时回调入账');
        }

        const validSig = verifySandboxPayment(
          config.sandboxPaySecret,
          order.id,
          order.org_id,
          order.amount_cents,
          body.timestamp,
          body.signature
        );
        if (!validSig) {
          throw new AppError(400, 'INVALID_PAYMENT_SIGNATURE', '支付回调 HMAC 签名校验失败或已过期');
        }

        const fulfilled = fulfillOrderTx(db, {
          order,
          ledgerTopupType: 'topup_sandbox',
        });

        const quotaBuckets = listOrgQuotaBuckets(db, s.orgId);
        const payload = {
          order: fulfilled.order,
          balance_cents: fulfilled.org.balance_cents,
          image_quota_remaining: fulfilled.org.image_quota_remaining,
          video_seconds_remaining: fulfilled.org.video_seconds_remaining,
          imageQuotaRemaining: fulfilled.org.image_quota_remaining,
          videoSecondsRemaining: fulfilled.org.video_seconds_remaining,
          quotaBuckets,
          quota_buckets: quotaBuckets,
          already_paid: fulfilled.alreadyPaid,
        };

        if (idemKey && !fulfilled.alreadyPaid) {
          const now = new Date().toISOString();
          execute(
            db,
            `INSERT INTO idempotency_keys (
              scope_key, idem_key, request_hash, status, response_status, response_body, created_at, updated_at
            ) VALUES (?, ?, ?, 'completed', 200, ?, ?, ?)`,
            idemScope,
            idemKey,
            reqHash,
            JSON.stringify(payload),
            now,
            now
          );
        }

        return payload;
      });

      if (!result.already_paid) {
        recordAuditLog(db, {
          orgId: s.orgId,
          userId: s.userId,
          actorEmail: s.email,
          action: 'billing.order.paid',
          resourceType: 'order',
          resourceId: result.order.id,
          ipAddress: req.clientIp,
          userAgent: String(req.headers['user-agent'] ?? ''),
          metadata: {
            credit_cents: result.order.credit_cents,
            grant_image_units: result.order.grant_image_units,
            grant_video_seconds: result.order.grant_video_seconds,
            balance_after_cents: result.balance_cents,
          },
        });

        dispatchOrgWebhooksAsync(db, config, s.orgId, 'order.paid', {
          order_id: result.order.id,
          amount_cents: result.order.amount_cents,
          credit_cents: result.order.credit_cents,
          grant_image_units: result.order.grant_image_units,
          grant_video_seconds: result.order.grant_video_seconds,
          balance_cents: result.balance_cents,
        });
      }

      res.json(result);
    })
  );

  router.get(
    '/redemptions',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const rows = queryAll<RedemptionCodeRow>(
        db,
        `SELECT * FROM redeem_codes
         WHERE redeemed_by_org_id = ?
         ORDER BY redeemed_at DESC, created_at DESC
         LIMIT 100`,
        s.orgId
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        redemptions: serializeRedemptionCodes(db, rows),
      });
    })
  );

  router.post(
    '/redeem',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = redeemSchema.parse(req.body);
      const redeemed = redeemActivationCode(db, {
        orgId: s.orgId,
        userId: s.userId,
        rawCode: body.code,
      });

      res.json({
        ok: true,
        code: redeemed.code,
        productId: redeemed.productId,
        product_id: redeemed.productId,
        productName: redeemed.productName,
        product_name: redeemed.productName,
        productType: redeemed.productType,
        product_type: redeemed.productType,
        creditedCents: redeemed.creditedCents,
        credited_cents: redeemed.creditedCents,
        credit_cents: redeemed.creditedCents,
        grantImageUnits: redeemed.grantImageUnits,
        grant_image_units: redeemed.grantImageUnits,
        grantVideoSeconds: redeemed.grantVideoSeconds,
        grant_video_seconds: redeemed.grantVideoSeconds,
        quotaBucket: redeemed.quotaBucket,
        quota_bucket: redeemed.quotaBucket,
        allowedModels: redeemed.allowedModels,
        allowed_models: redeemed.allowedModels,
        allowedModelItems: redeemed.allowedModelItems,
        allowed_model_items: redeemed.allowedModelItems,
        balanceAfterCents: redeemed.balanceAfterCents,
        balance_after_cents: redeemed.balanceAfterCents,
        balance_cents: redeemed.balanceAfterCents,
        imageQuotaRemaining: redeemed.imageQuotaRemaining,
        image_quota_remaining: redeemed.imageQuotaRemaining,
        videoSecondsRemaining: redeemed.videoSecondsRemaining,
        video_seconds_remaining: redeemed.videoSecondsRemaining,
        quotaBuckets: redeemed.quotaBuckets,
        quota_buckets: redeemed.quotaBuckets,
      });
    })
  );

  router.get(
    '/invoices',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const invoices = queryAll(
        db,
        'SELECT * FROM invoices WHERE org_id = ? ORDER BY created_at DESC LIMIT 100',
        s.orgId
      );
      res.json({ invoices });
    })
  );

  router.post(
    '/invoices',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = createInvoiceSchema.parse(req.body);
      const id = generateId('inv');
      const now = new Date();
      const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
      const invoiceNo = `PF-INV-${dateStamp}-${Math.floor(1000 + Math.random() * 9000)}`;

      execute(
        db,
        `INSERT INTO invoices (
          id, org_id, user_id, title, tax_id, amount_cents, email, invoice_type, status, invoice_no, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?)`,
        id,
        s.orgId,
        s.userId,
        body.title,
        body.tax_id,
        body.amount_cents,
        body.email,
        body.invoice_type,
        invoiceNo,
        now.toISOString()
      );

      const invoice = queryOne(db, 'SELECT * FROM invoices WHERE id = ?', id);
      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'billing.invoice.created',
        resourceType: 'invoice',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { amount_cents: body.amount_cents, invoice_type: body.invoice_type },
      });

      res.status(201).json({ invoice });
    })
  );

  return router;
}
