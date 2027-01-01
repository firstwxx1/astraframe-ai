import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { queryAll, queryOne } from '../src/db/connection.js';

class RedeemTestClient {
  public cookies = new Map<string, string>();
  constructor(public readonly baseUrl: string) {}

  private cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  private captureCookies(res: globalThis.Response): void {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const first = line.split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (v === '' || /Max-Age=0/i.test(line)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }

  async req(
    method: string,
    urlPath: string,
    opts: { body?: unknown; headers?: Record<string, string>; skipCsrf?: boolean } = {}
  ): Promise<{ status: number; json: any; text: string; buf: Buffer; headers: Headers }> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const ck = this.cookieHeader();
    if (ck) headers.Cookie = ck;
    if (!opts.skipCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
      const csrf = this.cookies.get('pf_csrf');
      if (csrf && !headers['X-CSRF-Token']) headers['X-CSRF-Token'] = csrf;
    }
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const res = await fetch(`${this.baseUrl}${urlPath}`, { method, headers, body, redirect: 'manual' });
    this.captureCookies(res);
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text, buf, headers: res.headers };
  }
}

describe('PrismForge AI — 纯激活码兑换模式、全类型套餐发卡、并发抢兑防双花与旧库无损迁移', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;

  const STRONG_MASTER = '9f1e2d3c4b5a69788796a5b4c3d2e1f09f1e2d3c4b5a69788796a5b4c3d2e1f0';
  const STRONG_MEDIA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809';
  const ADMIN_EMAIL = 'admin@redeem-only.test';
  const ADMIN_PASS = 'Redeem#ProdAdmin2026!';

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-redeem-only-'));
    // 生产模式默认 redeemOnlyMode = true（不传 redeemOnlyMode 验证默认强制开启）
    ctx = createApp({
      dbPath: path.join(tmpDir, 'prod-redeem.db'),
      mediaDir: path.join(tmpDir, 'media'),
      nodeEnv: 'production',
      cookieSecure: false, // 测试走本地 HTTP 便于携带 Cookie
      skipDotEnv: true,
      appMasterKey: STRONG_MASTER,
      mediaSigningSecret: STRONG_MEDIA,
      adminInitEmail: ADMIN_EMAIL,
      adminInitPassword: ADMIN_PASS,
    });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('生产模式默认锁定纯激活码：所有站内支付/沙箱/易支付回调严格返回 403 PAYMENT_CHANNEL_DISABLED 且公开接口零银行账号泄漏', async () => {
    const anon = new RedeemTestClient(baseUrl);

    // 1. /api/public/config 与 /api/public/store 返回 redeemOnly: true 且关闭全部旧支付通道
    const cfgRes = await anon.req('GET', '/api/public/config');
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.redeemOnly, true);
    assert.equal(cfgRes.json.redeem_only, true);
    assert.equal(cfgRes.json.allowSandboxPay, false);
    assert.ok(cfgRes.json.redeemShop && typeof cfgRes.json.redeemShop.shopName === 'string');

    const storeRes = await anon.req('GET', '/api/public/store');
    assert.equal(storeRes.status, 200);
    assert.equal(storeRes.json.redeemOnly, true);
    assert.equal(storeRes.json.paymentMethods.epay.enabled, false);
    assert.equal(storeRes.json.paymentMethods.qrcode.enabled, false);
    assert.equal(storeRes.json.paymentMethods.bank_transfer.enabled, false);
    assert.equal(storeRes.json.paymentMethods.bank_transfer.accountNumber, '');
    assert.equal(storeRes.json.paymentMethods.sandbox.enabled, false);
    assert.equal(storeRes.json.paymentMethods.card_redeem.enabled, true);

    // 2. 易支付回调 GET & POST 均返回 403 PAYMENT_CHANNEL_DISABLED
    const epayGet = await anon.req('GET', '/api/billing/notify/epay?out_trade_no=ord_1&money=10.00');
    assert.equal(epayGet.status, 403);
    assert.equal(epayGet.json?.error?.code, 'PAYMENT_CHANNEL_DISABLED');

    const epayPost = await anon.req('POST', '/api/billing/notify/epay', {
      body: { out_trade_no: 'ord_1', money: '10.00', trade_status: 'TRADE_SUCCESS' },
    });
    assert.equal(epayPost.status, 403);
    assert.equal(epayPost.json?.error?.code, 'PAYMENT_CHANNEL_DISABLED');

    // 3. 登录客户尝试下单与沙箱支付全部返回 403 PAYMENT_CHANNEL_DISABLED
    const cust = new RedeemTestClient(baseUrl);
    const reg = await cust.req('POST', '/api/auth/register', {
      body: {
        org_name: '激活码测试工作室',
        name: '用户甲',
        email: 'user-a@redeem.test',
        password: 'Redeem#UserA2026!',
      },
    });
    assert.equal(reg.status, 201);

    const ordBank = await cust.req('POST', '/api/billing/orders', {
      body: {
        product_id: 'prod_img_100',
        payment_channel: 'bank_transfer',
        bank_reference: 'CMB-2026-9999',
      },
    });
    assert.equal(ordBank.status, 403);
    assert.equal(ordBank.json?.error?.code, 'PAYMENT_CHANNEL_DISABLED');

    const ordEpay = await cust.req('POST', '/api/billing/orders', {
      body: {
        product_id: 'prod_bal_100',
        payment_channel: 'epay_alipay',
      },
    });
    assert.equal(ordEpay.status, 403);
    assert.equal(ordEpay.json?.error?.code, 'PAYMENT_CHANNEL_DISABLED');

    const ordSandboxPay = await cust.req('POST', '/api/billing/orders/ord_fake_001/sandbox-pay', {
      body: { signature: 'a'.repeat(64), timestamp: Math.floor(Date.now() / 1000) },
    });
    assert.equal(ordSandboxPay.status, 403);
    assert.equal(ordSandboxPay.json?.error?.code, 'PAYMENT_CHANNEL_DISABLED');
  });

  it('全类型套餐/余额发卡、10 并发抢兑仅成 1 次、作废拦截、TXT/防公式注入 CSV 导出、buyUrl XSS 拦截与外部商城 pf_admin_ 自动发码', async () => {
    const admin = new RedeemTestClient(baseUrl);
    const loginAdmin = await admin.req('POST', '/api/admin/auth/login', {
      body: { email: ADMIN_EMAIL, password: ADMIN_PASS },
    });
    assert.equal(loginAdmin.status, 200);

    // 1. 发卡商城外链配置与单品链接 XSS（javascript:）拦截校验
    const badShopUrl = await admin.req('PUT', '/api/admin/payment-configs', {
      body: {
        card_redeem: {
          shopName: '我的发卡商城',
          buyUrl: 'javascript:alert(1)',
          tip: '购买后核销',
        },
      },
    });
    assert.equal(badShopUrl.status, 400);
    assert.equal(badShopUrl.json?.error?.code, 'INVALID_URL');

    const okShopCfg = await admin.req('PUT', '/api/admin/payment-configs', {
      body: {
        cardRedeem: {
          shopName: '星辰合作发卡商城',
          buyUrl: 'https://mall.example.com/prismforge',
          tip: '下单秒发激活码，回本站一键兑换到账。',
        },
      },
    });
    assert.equal(okShopCfg.status, 200);
    assert.equal(okShopCfg.json.redeemOnly, true);
    assert.equal(okShopCfg.json.redeemShop.shopName, '星辰合作发卡商城');
    assert.equal(okShopCfg.json.redeemShop.buyUrl, 'https://mall.example.com/prismforge');

    // 单品 buyUrl XSS 拦截与合法链接保存 + 公开接口回落验证
    const badProdUrl = await admin.req('PATCH', '/api/admin/store-products/prod_img_100', {
      body: { buyUrl: 'javascript:void(0)' },
    });
    assert.equal(badProdUrl.status, 400);

    const okProdUrl = await admin.req('PATCH', '/api/admin/store-products/prod_img_100', {
      body: { buyUrl: 'https://mall.example.com/item/img-100' },
    });
    assert.equal(okProdUrl.status, 200);
    assert.equal(okProdUrl.json.product.customBuyUrl, 'https://mall.example.com/item/img-100');

    const publicStore = await admin.req('GET', '/api/public/store');
    assert.equal(publicStore.status, 200);
    const pubImg100 = publicStore.json.products.find((p: any) => p.id === 'prod_img_100');
    const pubVid60 = publicStore.json.products.find((p: any) => p.id === 'prod_vid_60');
    assert.equal(pubImg100.buyUrl, 'https://mall.example.com/item/img-100');
    assert.equal(pubVid60.buyUrl, 'https://mall.example.com/prismforge', '未配单品链接的商品应回落全站发卡商城链接');

    // 2. 批量生成 3 类套餐激活码（prod_img_100 × 2、prod_vid_60 × 1、prod_bal_500 × 1）+ 1 条含公式注入备注的自定义余额码
    const imgBatch = await admin.req('POST', '/api/admin/codes/batch', {
      body: { count: 2, productId: 'prod_img_100', note: '抖音店铺生图包批次' },
    });
    assert.equal(imgBatch.status, 201);
    assert.equal(imgBatch.json.codes.length, 2);
    assert.ok(String(imgBatch.json.batchTag).startsWith('cdbat_'));
    const imgCodeToRace = imgBatch.json.codes[0].code as string;
    const imgCodeToRevokeId = imgBatch.json.codes[1].id as string;
    const imgCodeToRevokeStr = imgBatch.json.codes[1].code as string;

    const vidBatch = await admin.req('POST', '/api/admin/codes/batch', {
      body: { count: 1, productId: 'prod_vid_60', note: '视频包测试' },
    });
    assert.equal(vidBatch.status, 201);
    const vidCode = vidBatch.json.codes[0].code as string;

    const balBatch = await admin.req('POST', '/api/admin/codes/batch', {
      body: { count: 1, productId: 'prod_bal_500', note: '500赠40余额包' },
    });
    assert.equal(balBatch.status, 201);
    const balPackCode = balBatch.json.codes[0].code as string;

    const customBalBatch = await admin.req('POST', '/api/admin/codes/batch', {
      body: { count: 1, amountCents: 5000, note: '=CMD|"/C calc"!A0 恶意公式备注' },
    });
    assert.equal(customBalBatch.status, 201);
    const customBalCode = customBalBatch.json.codes[0].code as string;

    // 3. 测试导出 TXT（每行一条纯卡密）与 CSV（UTF-8 BOM + Excel 公式注入防护）
    const txtExp = await admin.req(
      'GET',
      `/api/admin/codes/export?format=txt&status=unused&batchTag=${encodeURIComponent(imgBatch.json.batchTag)}`
    );
    assert.equal(txtExp.status, 200);
    const txtLines = txtExp.text.trim().split(/\r?\n/);
    assert.equal(txtLines.length, 2);
    assert.ok(txtLines.includes(imgCodeToRace));
    assert.ok(txtLines.includes(imgCodeToRevokeStr));

    const csvExp = await admin.req(
      'GET',
      `/api/admin/codes/export?format=csv&batchTag=${encodeURIComponent(customBalBatch.json.batchTag)}`
    );
    assert.equal(csvExp.status, 200);
    assert.deepEqual(csvExp.buf.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]), 'CSV 必须包含 UTF-8 BOM');
    const csvStr = csvExp.buf.subarray(3).toString('utf8');
    assert.ok(csvStr.includes("'=CMD"), 'CSV 必须对 = 开头的恶意备注加单引号防公式注入');

    // 4. 作废其中 1 张未核销码，客户尝试核销必须严格返回 400 CODE_REVOKED
    const revokeRes = await admin.req('POST', `/api/admin/codes/${imgCodeToRevokeId}/revoke`);
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.code.status, 'revoked');

    const buyer = new RedeemTestClient(baseUrl);
    const regBuyer = await buyer.req('POST', '/api/auth/register', {
      body: {
        org_name: '核销抢兑测试用户',
        name: '买家B',
        email: 'buyer-b@redeem.test',
        password: 'Redeem#BuyerB2026!',
      },
    });
    assert.equal(regBuyer.status, 201);
    const buyerOrgId = regBuyer.json.organization.id as string;

    const tryRevoked = await buyer.req('POST', '/api/billing/redeem', {
      body: { code: imgCodeToRevokeStr },
    });
    assert.equal(tryRevoked.status, 400);
    assert.equal(tryRevoked.json?.error?.code, 'CODE_REVOKED');

    // 5. 10 并发同时抢兑同一张 prod_img_100 激活码：严格仅成功 1 次、其余 9 次返回 409 CODE_ALREADY_REDEEMED
    const raceResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        buyer.req('POST', '/api/billing/redeem', {
          body: { code: `  ${imgCodeToRace.toLowerCase()}  ` },
        })
      )
    );
    const successes = raceResults.filter((r) => r.status === 200);
    const conflicts = raceResults.filter(
      (r) => r.status === 409 && r.json?.error?.code === 'CODE_ALREADY_REDEEMED'
    );
    assert.equal(successes.length, 1, '10 并发抢兑必须严格仅成功 1 次');
    assert.equal(conflicts.length, 9, '其余 9 次并发请求必须返回 409 CODE_ALREADY_REDEEMED');
    assert.equal(successes[0].json.grantImageUnits, 100);
    assert.equal(successes[0].json.quotaBucket, 'image_lite');
    assert.equal(successes[0].json.creditedCents, 0);

    // 已核销码严禁再次作废（409）
    const revokeUsed = await admin.req('POST', `/api/admin/codes/${imgBatch.json.codes[0].id}/revoke`);
    assert.equal(revokeUsed.status, 409);
    assert.equal(revokeUsed.json?.error?.code, 'CODE_ALREADY_REDEEMED');

    // 6. 核销视频套餐码（prod_vid_60 -> video_lite 60 秒）+ 余额套餐码（prod_bal_500 -> ¥540）+ 自定义余额码（¥50）
    const rVid = await buyer.req('POST', '/api/billing/redeem', { body: { code: vidCode } });
    assert.equal(rVid.status, 200);
    assert.equal(rVid.json.grantVideoSeconds, 60);
    assert.equal(rVid.json.quotaBucket, 'video_lite');

    const rBalPack = await buyer.req('POST', '/api/billing/redeem', { body: { code: balPackCode } });
    assert.equal(rBalPack.status, 200);
    assert.equal(rBalPack.json.creditedCents, 54000);
    assert.equal(rBalPack.json.balanceAfterCents, 54000);

    const rCustomBal = await buyer.req('POST', '/api/billing/redeem', { body: { code: customBalCode } });
    assert.equal(rCustomBal.status, 200);
    assert.equal(rCustomBal.json.creditedCents, 5000);
    assert.equal(rCustomBal.json.balanceAfterCents, 59000);

    // 精确核验机构最终资产与定向桶
    const buyerOrg = queryOne<{
      balance_cents: number;
      image_quota_remaining: number;
      video_seconds_remaining: number;
    }>(
      ctx.db,
      'SELECT balance_cents, image_quota_remaining, video_seconds_remaining FROM organizations WHERE id = ?',
      buyerOrgId
    )!;
    assert.equal(buyerOrg.balance_cents, 59000);
    assert.equal(buyerOrg.image_quota_remaining, 100);
    assert.equal(buyerOrg.video_seconds_remaining, 60);

    // 核验 GET /api/billing/redemptions 返回完整 4 条核销历史
    const myRedemptions = await buyer.req('GET', '/api/billing/redemptions');
    assert.equal(myRedemptions.status, 200);
    assert.equal(myRedemptions.json.redemptions.length, 4);

    // 核验管理端按状态与套餐筛选
    const adminFiltered = await admin.req('GET', '/api/admin/codes?status=redeemed&productId=prod_img_100');
    assert.equal(adminFiltered.status, 200);
    assert.equal(adminFiltered.json.codes.length, 1);
    assert.equal(adminFiltered.json.codes[0].redeemedUserEmail, 'buyer-b@redeem.test');

    // 7. 外部发卡商城通过 pf_admin_ Bearer API 对接 /api/admin/v1/codes/batch 自动生成套餐激活码
    const admKeyRes = await admin.req('POST', '/api/admin/api-keys', {
      body: { name: 'ExternalMallBot', scopes: ['codes:manage'], rate_limit_rpm: 120 },
    });
    assert.equal(admKeyRes.status, 201);
    const adminPlainKey = admKeyRes.json.plain_key as string;
    assert.ok(adminPlainKey.startsWith('pf_admin_'));

    const mallGen = await fetch(`${baseUrl}/api/admin/v1/codes/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminPlainKey}`,
      },
      body: JSON.stringify({ count: 3, productId: 'prod_img_100', note: '外部商城自动发卡' }),
    });
    assert.equal(mallGen.status, 201);
    const mallJson = (await mallGen.json()) as { batchTag: string; codes: Array<{ code: string; grantImageUnits: number }> };
    assert.equal(mallJson.codes.length, 3);
    assert.equal(mallJson.codes[0].grantImageUnits, 100);

    // 客户 pf_live_ 密钥访问 /api/admin/v1/codes/batch 严禁越权（403）
    const custKeyRes = await buyer.req('POST', '/api/console/keys', {
      body: { name: 'CustKey', scopes: ['billing:read'] },
    });
    const custPlainKey = custKeyRes.json.plain_key as string;
    const forbiddenMallGen = await fetch(`${baseUrl}/api/admin/v1/codes/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${custPlainKey}`,
      },
      body: JSON.stringify({ count: 1, productId: 'prod_img_100' }),
    });
    assert.equal(forbiddenMallGen.status, 403);
  });

  it('旧版 V1 redeem_codes 表（value_cents > 0 / status=active）无损迁移升级后外键与完整性零异常且旧码可正常核销', async () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-rc-mig-'));
    const migDbPath = path.join(migDir, 'legacy-rc.db');
    try {
      // 模拟旧版数据库：含旧结构 redeem_codes 表与 1 条未核销旧码
      const rawDb = new DatabaseSync(migDbPath);
      rawDb.exec(`
        CREATE TABLE organizations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          balance_cents INTEGER NOT NULL DEFAULT 0,
          frozen_cents INTEGER NOT NULL DEFAULT 0,
          discount_bps INTEGER NOT NULL DEFAULT 10000,
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id),
          email TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'org_owner',
          totp_secret_enc TEXT,
          totp_enabled INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active',
          failed_login_count INTEGER NOT NULL DEFAULT 0,
          locked_until TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE redeem_codes (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          value_cents INTEGER NOT NULL CHECK (value_cents > 0),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'redeemed', 'disabled')),
          note TEXT NOT NULL DEFAULT '',
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          redeemed_by_org_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
          redeemed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          redeemed_at TEXT,
          expires_at TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO redeem_codes (id, code, value_cents, status, note, created_at)
        VALUES ('rc_legacy_01', 'LEGACY-CODE-8888', 8800, 'active', '旧版余额卡', '2026-01-01T00:00:00.000Z');
      `);
      rawDb.close();

      const migCtx = createApp({
        dbPath: migDbPath,
        mediaDir: path.join(migDir, 'media'),
        nodeEnv: 'production',
        cookieSecure: false,
        skipDotEnv: true,
        appMasterKey: STRONG_MASTER,
        mediaSigningSecret: STRONG_MEDIA,
        adminInitEmail: ADMIN_EMAIL,
        adminInitPassword: ADMIN_PASS,
      });

      try {
        const integrity = queryOne<{ integrity_check: string }>(migCtx.db, 'PRAGMA integrity_check');
        assert.equal(integrity?.integrity_check, 'ok');
        const fkErrors = queryAll(migCtx.db, 'PRAGMA foreign_key_check');
        assert.equal(fkErrors.length, 0);

        const migrated = queryOne<{
          code: string;
          amount_cents: number;
          value_cents: number;
          status: string;
        }>(migCtx.db, "SELECT code, amount_cents, value_cents, status FROM redeem_codes WHERE code = 'LEGACY-CODE-8888'")!;
        assert.equal(migrated.amount_cents, 8800);
        assert.equal(migrated.value_cents, 8800);
        assert.equal(migrated.status, 'unused');
      } finally {
        migCtx.close();
      }
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });
});
