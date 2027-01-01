import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { queryAll, queryOne } from '../db/connection.js';
import { decryptSecret, timingSafeEqualStr } from '../security/crypto.js';

export interface PaymentConfigRow {
  provider: 'epay' | 'qrcode' | 'bank_transfer' | 'card_redeem';
  enabled: number;
  config_json: string;
  secret_encrypted: string | null;
  secret_last4: string;
  updated_at: string;
}

export interface EpayConfigData {
  gatewayUrl: string;
  merchantId: string;
  enableAlipay: boolean;
  enableWxpay: boolean;
  notifyBaseUrl: string;
}

export interface QrcodeConfigData {
  alipayQrUrl: string;
  wxpayQrUrl: string;
  tip: string;
}

export interface BankTransferConfigData {
  bankName: string;
  accountName: string;
  accountNumber: string;
  tip: string;
}

export interface CardRedeemConfigData {
  shopName: string;
  buyUrl: string;
  purchaseUrl: string;
  tip: string;
}

export interface ParsedPaymentConfigs {
  epay: EpayConfigData & { enabled: boolean; hasMerchantKey: boolean; merchantKeyMask: string };
  qrcode: QrcodeConfigData & { enabled: boolean };
  bank_transfer: BankTransferConfigData & { enabled: boolean };
  card_redeem: CardRedeemConfigData & { enabled: boolean };
}

function safeJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
  } catch {
    return fallback;
  }
}

export function loadPaymentConfigs(db: DatabaseSync): ParsedPaymentConfigs {
  const rows = queryAll<PaymentConfigRow>(db, 'SELECT * FROM payment_configs');
  const map = new Map(rows.map((r) => [r.provider, r]));

  const epayRow = map.get('epay');
  const epayCfg = safeJson<EpayConfigData>(epayRow?.config_json, {
    gatewayUrl: '',
    merchantId: '',
    enableAlipay: true,
    enableWxpay: true,
    notifyBaseUrl: '',
  });

  const qrRow = map.get('qrcode');
  const qrCfg = safeJson<QrcodeConfigData>(qrRow?.config_json, {
    alipayQrUrl: '',
    wxpayQrUrl: '',
    tip: '',
  });

  const bankRow = map.get('bank_transfer');
  const bankCfg = safeJson<BankTransferConfigData>(bankRow?.config_json, {
    bankName: '',
    accountName: '',
    accountNumber: '',
    tip: '',
  });

  const cardRow = map.get('card_redeem');
  const cardCfgRaw = safeJson<Partial<CardRedeemConfigData>>(cardRow?.config_json, {});
  const resolvedBuyUrl = (cardCfgRaw.buyUrl ?? cardCfgRaw.purchaseUrl ?? '').trim();
  const cardCfg: CardRedeemConfigData = {
    shopName: (cardCfgRaw.shopName ?? '').trim() || '官方激活码发卡商城',
    buyUrl: resolvedBuyUrl,
    purchaseUrl: resolvedBuyUrl,
    tip:
      (cardCfgRaw.tip ?? '').trim() ||
      '请前往合作商城购买对应套餐或余额激活码，返回本站输入激活码即可即时核销到账。',
  };

  return {
    epay: {
      ...epayCfg,
      enabled: epayRow?.enabled === 1,
      hasMerchantKey: Boolean(epayRow?.secret_encrypted),
      merchantKeyMask: epayRow?.secret_last4 ? `****${epayRow.secret_last4}` : '',
    },
    qrcode: {
      ...qrCfg,
      enabled: qrRow?.enabled === 1,
    },
    bank_transfer: {
      ...bankCfg,
      enabled: bankRow ? bankRow.enabled === 1 : true,
    },
    card_redeem: {
      ...cardCfg,
      enabled: cardRow ? cardRow.enabled === 1 : true,
    },
  };
}

export function getPublicRedeemShop(db: DatabaseSync): {
  shopName: string;
  buyUrl: string;
  tip: string;
} {
  const all = loadPaymentConfigs(db);
  return {
    shopName: all.card_redeem.shopName || '官方激活码发卡商城',
    buyUrl: all.card_redeem.buyUrl || all.card_redeem.purchaseUrl || '',
    tip:
      all.card_redeem.tip ||
      '请前往合作商城购买对应套餐或余额激活码，返回本站输入激活码即可即时核销到账。',
  };
}

export function isEffectiveRedeemOnly(db: DatabaseSync, config: AppConfig): boolean {
  if (config.redeemOnlyMode) return true;
  if (config.allowSandboxPay) return false;
  const all = loadPaymentConfigs(db);
  return (
    !all.epay.enabled &&
    !all.qrcode.enabled &&
    !all.bank_transfer.enabled &&
    all.card_redeem.enabled
  );
}

export function formatPublicPaymentMethods(db: DatabaseSync, config: AppConfig) {
  const all = loadPaymentConfigs(db);
  const redeemOnly = isEffectiveRedeemOnly(db, config);
  const cardRedeemPublic = {
    enabled: redeemOnly ? true : all.card_redeem.enabled,
    shopName: all.card_redeem.shopName || '官方激活码发卡商城',
    buyUrl: redeemOnly || all.card_redeem.enabled ? all.card_redeem.buyUrl : '',
    purchaseUrl: redeemOnly || all.card_redeem.enabled ? all.card_redeem.buyUrl : '',
    tip: redeemOnly || all.card_redeem.enabled ? all.card_redeem.tip : '',
  };

  if (redeemOnly) {
    return {
      epay: {
        enabled: false,
        alipayEnabled: false,
        wxpayEnabled: false,
      },
      qrcode: {
        enabled: false,
        alipayQrUrl: '',
        wxpayQrUrl: '',
        tip: '',
      },
      bank_transfer: {
        enabled: false,
        bankName: '',
        accountName: '',
        accountNumber: '',
        tip: '',
      },
      bankTransfer: {
        enabled: false,
        bankName: '',
        accountName: '',
        accountNumber: '',
        tip: '',
      },
      card_redeem: cardRedeemPublic,
      cardRedeem: cardRedeemPublic,
      sandbox: {
        enabled: false,
      },
    };
  }

  const epayReady = Boolean(
    all.epay.enabled &&
      all.epay.gatewayUrl &&
      all.epay.merchantId &&
      all.epay.hasMerchantKey
  );
  const bankPublic = {
    enabled: all.bank_transfer.enabled,
    bankName: all.bank_transfer.enabled ? all.bank_transfer.bankName : '',
    accountName: all.bank_transfer.enabled ? all.bank_transfer.accountName : '',
    accountNumber: all.bank_transfer.enabled ? all.bank_transfer.accountNumber : '',
    tip: all.bank_transfer.enabled ? all.bank_transfer.tip : '',
  };
  return {
    epay: {
      enabled: epayReady,
      alipayEnabled: epayReady && all.epay.enableAlipay,
      wxpayEnabled: epayReady && all.epay.enableWxpay,
    },
    qrcode: {
      enabled: all.qrcode.enabled && Boolean(all.qrcode.alipayQrUrl || all.qrcode.wxpayQrUrl),
      alipayQrUrl: all.qrcode.enabled ? all.qrcode.alipayQrUrl : '',
      wxpayQrUrl: all.qrcode.enabled ? all.qrcode.wxpayQrUrl : '',
      tip: all.qrcode.enabled ? all.qrcode.tip : '',
    },
    bank_transfer: bankPublic,
    bankTransfer: bankPublic,
    card_redeem: cardRedeemPublic,
    cardRedeem: cardRedeemPublic,
    sandbox: {
      enabled: config.allowSandboxPay,
    },
  };
}

export function getEpayMerchantKey(db: DatabaseSync, config: AppConfig): string | null {
  const row = queryOne<PaymentConfigRow>(db, "SELECT * FROM payment_configs WHERE provider = 'epay'");
  if (!row || row.enabled !== 1 || !row.secret_encrypted) return null;
  return decryptSecret(row.secret_encrypted, config.appMasterKey);
}

/**
 * 标准易支付 MD5 签名算法：
 * 过滤空值与 sign / sign_type -> ASCII 键名升序拼接 k=v&... -> 直接拼接 merchantKey -> 小写 MD5
 */
export function signEpayParams(params: Record<string, string | number | undefined | null>, merchantKey: string): string {
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type')
    .filter((k) => {
      const v = params[k];
      return v !== undefined && v !== null && String(v).trim() !== '';
    })
    .sort();

  const prestr = keys.map((k) => `${k}=${String(params[k])}`).join('&');
  return crypto.createHash('md5').update(`${prestr}${merchantKey}`, 'utf8').digest('hex').toLowerCase();
}

export function verifyEpaySignature(
  params: Record<string, string | number | undefined | null>,
  incomingSign: string | undefined,
  merchantKey: string
): boolean {
  if (!incomingSign || !/^[0-9a-fA-F]{32}$/.test(incomingSign.trim())) {
    return false;
  }
  const expected = signEpayParams(params, merchantKey);
  return timingSafeEqualStr(expected, incomingSign.trim().toLowerCase());
}

export function buildEpayPayUrl(params: {
  gatewayUrl: string;
  merchantId: string;
  merchantKey: string;
  type: 'alipay' | 'wxpay';
  outTradeNo: string;
  name: string;
  amountCents: number;
  notifyUrl: string;
  returnUrl: string;
}): string {
  const money = (params.amountCents / 100).toFixed(2);
  const queryParams: Record<string, string> = {
    pid: params.merchantId,
    type: params.type,
    out_trade_no: params.outTradeNo,
    notify_url: params.notifyUrl,
    return_url: params.returnUrl,
    name: params.name.slice(0, 64),
    money,
  };
  const sign = signEpayParams(queryParams, params.merchantKey);
  const qs = new URLSearchParams({
    ...queryParams,
    sign,
    sign_type: 'MD5',
  });
  const base = params.gatewayUrl.replace(/\/+$/, '');
  const endpoint = base.endsWith('.php') ? base : `${base}/submit.php`;
  return `${endpoint}?${qs.toString()}`;
}
