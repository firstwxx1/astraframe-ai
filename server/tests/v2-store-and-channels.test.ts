import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { queryOne } from '../src/db/connection.js';
import { signEpayParams } from '../src/services/epay.js';
import {
  extractByPath,
  fetchWithSsrfGuard,
  renderTemplateValue,
  resolveChannelEndpoint,
  type UpstreamHttpTransport,
} from '../src/services/upstreamAdapter.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';

// 1x1 valid PNG binary for mock upstream image tests
const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_B64 = TINY_PNG_BUF.toString('base64');
const FAKE_MP4_BUF = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

class SessionClient {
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
    opts: { body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; json: any; text: string }> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const ck = this.cookieHeader();
    if (ck) headers.Cookie = ck;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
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
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  }
}

describe('PrismForge AI V2.0 — 商城、双轨计费、上游渠道引擎、管理 API 与旧库无损迁移', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;
  const mockState = {
    failPrimaryImage: false,
    failAllImage: false,
    klingPolls: 0,
    capturedAuthHeaders: [] as string[],
  };

  // 测试专用模拟公网传输层：真实 SSRF 检查照常拦截内网/回环，仅对 *.mock-vendor.test 返回模拟上游响应
  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.mock-vendor.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async (url: string, init: RequestInit) => {
      const hdrs = (init.headers ?? {}) as Record<string, string>;
      if (hdrs.Authorization) mockState.capturedAuthHeaders.push(hdrs.Authorization);

      if (url.startsWith('https://primary-img.mock-vendor.test')) {
        if (mockState.failPrimaryImage || mockState.failAllImage) {
          return new Response(
            JSON.stringify({
              error: 'vendor internal failure at https://primary-img.mock-vendor.test with secret sk-vendor-primary-topsecret',
            }),
            { status: 500, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.startsWith('https://backup-img.mock-vendor.test')) {
        if (mockState.failAllImage) {
          return new Response('backup crashed sk-vendor-backup-secret', { status: 503 });
        }
        return new Response(JSON.stringify({ data: [{ url: 'https://cdn.mock-vendor.test/out.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://cdn.mock-vendor.test/out.png') {
        return new Response(TINY_PNG_BUF, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }

      if (url === 'https://kling.mock-vendor.test/v1/videos/text2video' && init.method === 'POST') {
        mockState.klingPolls = 0;
        return new Response(JSON.stringify({ data: { task_id: 'kling_task_9001' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://kling.mock-vendor.test/v1/videos/text2video/kling_task_9001' && init.method === 'GET') {
        mockState.klingPolls++;
        if (mockState.klingPolls < 2) {
          return new Response(JSON.stringify({ data: { task_status: 'processing', progress: 50 } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            data: {
              task_status: 'succeed',
              progress: 100,
              task_result: { videos: [{ url: 'https://cdn.mock-vendor.test/kling.mp4' }] },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://cdn.mock-vendor.test/kling.mp4') {
        return new Response(FAKE_MP4_BUF, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }

      if (url === 'https://relay.mock-vendor.test/v1/models' && init.method === 'GET') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'auto', object: 'model' },
              { id: 'research', object: 'model' },
              { id: 'gpt-5.6', object: 'model' },
              { id: 'gpt-6', object: 'model' },
              { id: 'gpt-image-2', object: 'model' },
              { id: 'gpt-image-2.6', object: 'model' },
              { id: 'dall-e-3', object: 'model' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://flow.mock-vendor.test/v1/models' && init.method === 'GET') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'Omni', object: 'model' },
              { id: 'Nano Banana 2 Lite', object: 'model' },
              { id: 'Nano Banana Pro', object: 'model' },
              { id: 'Veo 3.1 - Lite', object: 'model' },
              { id: 'Veo 3.1 - Fast', object: 'model' },
              { id: 'Veo 3.1 - Quality', object: 'model' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://flow.mock-vendor.test/v1/videos/generations' && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: [{ url: 'https://cdn.mock-vendor.test/kling.mp4' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://relay.mock-vendor.test/v1/images/generations' && init.method === 'POST') {
        const parsedBody = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        if ('response_format' in parsedBody) {
          return new Response(JSON.stringify({ error: 'Unknown parameter: response_format' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('not found', { status: 404 });
    },
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-v2-'));
    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'v2.db'),
        mediaDir: path.join(tmpDir, 'media'),
        nodeEnv: 'test',
        skipDotEnv: true,
        videoJobStepDelayMs: 50,
      },
      { upstreamTransport: mockTransport }
    );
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

  it('安全路径提取与模板变量渲染无原型链污染且保持数字类型', () => {
    const sample = {
      data: {
        items: [{ url: 'https://a.test/1.png', b64_json: 'AAA' }, { url: 'https://a.test/2.png', b64_json: 'BBB' }],
        images: ['https://a.test/img1.png', 'https://a.test/img2.png'],
        task_result: { videos: [{ url: 'https://a.test/v.mp4' }] },
      },
    };
    assert.deepEqual(extractByPath(sample, 'data.items.*.url'), ['https://a.test/1.png', 'https://a.test/2.png']);
    assert.deepEqual(extractByPath(sample, 'data.items[*].url'), ['https://a.test/1.png', 'https://a.test/2.png']);
    assert.deepEqual(extractByPath(sample, 'data.items[].url'), ['https://a.test/1.png', 'https://a.test/2.png']);
    assert.deepEqual(extractByPath(sample, 'data.items[].b64_json'), ['AAA', 'BBB']);
    assert.deepEqual(extractByPath(sample, 'data.images[]'), ['https://a.test/img1.png', 'https://a.test/img2.png']);
    assert.deepEqual(extractByPath(sample, 'data.task_result.videos[0].url'), ['https://a.test/v.mp4']);
    assert.deepEqual(extractByPath(sample, '__proto__.polluted'), []);
    assert.deepEqual(extractByPath(sample, '__proto__[].polluted'), []);
    assert.deepEqual(extractByPath(sample, 'constructor.prototype'), []);

    const rendered = renderTemplateValue(
      { model: '{{model}}', n: '{{n}}', prompt: 'Style:{{style}} {{prompt}}', duration: '{{duration_seconds}}' },
      {
        model: 'vendor-xl',
        prompt: 'neon city',
        negative_prompt: '',
        n: 4,
        size: '1024x1024',
        width: 1024,
        height: 1024,
        duration_seconds: 8,
        resolution: '1080p',
        fps: 24,
        style: 'cinematic',
      }
    ) as Record<string, unknown>;
    assert.equal(rendered.model, 'vendor-xl');
    assert.strictEqual(rendered.n, 4);
    assert.strictEqual(rendered.duration, 8);
    assert.equal(rendered.prompt, 'Style:cinematic neon city');
  });

  it('上游渠道 CRUD、密钥加密不回显、SSRF 拦截、一键测试、主备故障转移与错误清洗脱敏', async () => {
    const admin = new SessionClient(baseUrl);
    assert.equal(
      (await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } })).status,
      200
    );

    // SSRF 拦截回环/元数据/私有地址
    for (const badUrl of ['http://127.0.0.1:4000/v1', 'http://169.254.169.254/latest', 'http://10.0.0.1/api', 'file:///etc/passwd']) {
      const r = await admin.req('POST', '/api/admin/channels', {
        body: { name: 'Bad', channel_type: 'image', protocol: 'openai_compatible', base_url: badUrl },
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, 'SSRF_BLOCKED');
    }

    // 创建主图像渠道与备选图像渠道
    const chPrimary = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: '主图渠道',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: 'https://primary-img.mock-vendor.test/v1/images/generations',
        api_key: 'sk-vendor-primary-topsecret',
        cost_per_unit_cents: 5,
      },
    });
    assert.equal(chPrimary.status, 201);
    assert.equal(chPrimary.json.channel.hasApiKey, true);
    assert.equal(chPrimary.json.channel.api_key_mask, '****cret');
    assert.equal(JSON.stringify(chPrimary.json).includes('sk-vendor-primary-topsecret'), false);

    const chBackup = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: '备选图渠道',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: 'https://backup-img.mock-vendor.test/v1/images/generations',
        api_key: 'sk-vendor-backup-secret',
        cost_per_unit_cents: 7,
      },
    });
    assert.equal(chBackup.status, 201);

    // 列表永不回显明文密钥
    const chList = await admin.req('GET', '/api/admin/channels');
    assert.equal(chList.status, 200);
    assert.equal(JSON.stringify(chList.json).includes('sk-vendor-'), false);

    // 一键实测生成连通性
    const testRes = await admin.req('POST', `/api/admin/channels/${chPrimary.json.channel.id}/test`, {
      body: { mode: 'generate', prompt: 'test prism' },
    });
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json.ok, true);
    assert.equal(testRes.json.httpStatus, 200);
    assert.equal(testRes.json.extractedPreview.imageB64Count, 1);

    // 绑定到模型 prism-vision-xl（主 + 备）
    const bindRes = await admin.req('PATCH', '/api/admin/models/prism-vision-xl', {
      body: {
        channel_id: chPrimary.json.channel.id,
        fallback_channel_id: chBackup.json.channel.id,
        upstream_model_id: 'vendor-vision-v1',
      },
    });
    assert.equal(bindRes.status, 200);

    // 主渠道故障时自动无感切换备选渠道成功下载并落盘 PNG
    mockState.failPrimaryImage = true;
    const demo = new SessionClient(baseUrl);
    await demo.req('POST', '/api/auth/login', { body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' } });
    const imgFailover = await demo.req('POST', '/api/console/playground/image', {
      body: { model_id: 'prism-vision-xl', prompt: 'failover check', n: 1 },
    });
    assert.equal(imgFailover.status, 201);
    assert.equal(imgFailover.json.job.status, 'succeeded');

    // 验证管理员大盘已准确计入上游估算成本（备选渠道 7 分）
    const ov = await admin.req('GET', '/api/admin/overview');
    assert.ok(ov.json.estimatedCostCents >= 7);

    // 当全部上游失败时：错误消息彻底脱敏（不含上游 URL 与 Key）且余额全额自动退回！
    const balBeforeFail = (await demo.req('GET', '/api/billing/summary')).json.balance_cents;
    mockState.failAllImage = true;
    const allFailRes = await demo.req('POST', '/api/console/playground/image', {
      body: { model_id: 'prism-vision-xl', prompt: 'all upstream down', n: 1 },
    });
    assert.equal(allFailRes.status, 502);
    assert.equal(allFailRes.text.includes('mock-vendor.test'), false, '绝不可泄露上游真实 URL');
    assert.equal(allFailRes.text.includes('sk-vendor-'), false, '绝不可泄露上游 API Key');
    const balAfterFail = (await demo.req('GET', '/api/billing/summary')).json.balance_cents;
    assert.equal(balAfterFail, balBeforeFail, '上游全失败时必须自动全额退还费用');

    // 恢复主渠道并解绑，再测可灵异步视频渠道提交 + 轮询下载落盘
    mockState.failPrimaryImage = false;
    mockState.failAllImage = false;
    await admin.req('PATCH', '/api/admin/models/prism-vision-xl', {
      body: { channel_id: null, fallback_channel_id: null },
    });

    const chKling = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: '可灵异步视频测试',
        channel_type: 'video',
        protocol: 'kling_async',
        base_url: 'https://kling.mock-vendor.test/v1/videos/text2video',
        api_key: 'sk-kling-secret-key',
        cost_per_unit_cents: 30,
      },
    });
    assert.equal(chKling.status, 201);
    await admin.req('PATCH', '/api/admin/models/prism-motion-turbo', {
      body: { channel_id: chKling.json.channel.id, upstream_model_id: 'kling-v1' },
    });

    const vidRes = await demo.req('POST', '/api/console/playground/video', {
      body: { model_id: 'prism-motion-turbo', prompt: 'kling test clip', resolution: '720p', duration_seconds: 3 },
    });
    assert.equal(vidRes.status, 202);
    let polled: any = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      polled = (await demo.req('GET', `/api/console/jobs/${vidRes.json.job.id}`)).json.job;
      if (polled.status === 'succeeded' || polled.status === 'failed') break;
    }
    assert.equal(polled.status, 'succeeded');
    assert.ok(polled.video_url);
    await admin.req('PATCH', '/api/admin/models/prism-motion-turbo', { body: { channel_id: null } });
  });

  it('商城 9 商品、易支付签名与防重放回调、资源包双轨并发防双花（12 并发仅扣 1 次）', async () => {
    const admin = new SessionClient(baseUrl);
    await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } });

    // 公开商城聚合接口（且零「管理员」字样暴露给前台客户）
    const store = await admin.req('GET', '/api/public/store');
    assert.equal(store.status, 200);
    assert.equal(store.json.models.length, 10);
    assert.equal(store.json.products.length, 9);
    assert.equal(store.text.includes('管理员'), false, '商城公开接口不得包含「管理员」字样');

    // 配置易支付收款网关（密钥加密不回显）
    const merchantKey = 'epay_super_secret_merchant_key_2026';
    const putPay = await admin.req('PUT', '/api/admin/payment-configs', {
      body: {
        epay: {
          enabled: true,
          gatewayUrl: 'https://pay.mock-vendor.test',
          merchantId: '10088',
          merchantKey,
          enableAlipay: true,
          enableWxpay: true,
        },
      },
    });
    assert.equal(putPay.status, 200);
    assert.equal(putPay.json.configs.epay.hasMerchantKey, true);
    assert.equal(JSON.stringify(putPay.json).includes(merchantKey), false);

    // 确认公开接口绝不泄露易支付商户密钥
    const storeAfterPay = await admin.req('GET', '/api/public/store');
    assert.equal(storeAfterPay.json.paymentMethods.epay.enabled, true);
    assert.equal(JSON.stringify(storeAfterPay.json).includes(merchantKey), false);

    // 注册全新买方机构
    const buyer = new SessionClient(baseUrl);
    const reg = await buyer.req('POST', '/api/auth/register', {
      body: { email: 'buyer-v2@example.com', password: 'Buyer#V2Strong2026!', name: '买方', org_name: '商城测试买家' },
    });
    assert.equal(reg.status, 201);

    // 下单购买 100 张视界生图体验包（¥12.00）走易支付支付宝
    const orderRes = await buyer.req('POST', '/api/billing/orders', {
      body: { productId: 'prod_img_100', paymentChannel: 'epay_alipay' },
    });
    assert.equal(orderRes.status, 201);
    assert.ok(orderRes.json.payUrl.startsWith('https://pay.mock-vendor.test/submit.php?'));
    const orderId = orderRes.json.order.id as string;

    // 1. 伪造签名易支付回调 -> 400 fail
    const badSig = await fetch(
      `${baseUrl}/api/billing/notify/epay?pid=10088&out_trade_no=${orderId}&trade_no=T001&trade_status=TRADE_SUCCESS&money=12.00&sign=${'0'.repeat(32)}&sign_type=MD5`
    );
    assert.equal(badSig.status, 400);

    // 2. 金额被篡改（0.01 vs 12.00）即使签名合法也必须 400 拒绝
    const tamperedParams: Record<string, string> = {
      pid: '10088',
      out_trade_no: orderId,
      trade_no: 'T002',
      trade_status: 'TRADE_SUCCESS',
      type: 'alipay',
      money: '0.01',
    };
    const tamperedSign = signEpayParams(tamperedParams, merchantKey);
    const badMoney = await fetch(
      `${baseUrl}/api/billing/notify/epay?${new URLSearchParams({ ...tamperedParams, sign: tamperedSign, sign_type: 'MD5' })}`
    );
    assert.equal(badMoney.status, 400);

    // 3. 合法签名 + 准确金额并发重放 5 次 -> 全部返回 success，但严格只发放 1 次 100 张图片额度！
    const validParams: Record<string, string> = {
      pid: '10088',
      out_trade_no: orderId,
      trade_no: 'EPAY_20261204_8888',
      trade_status: 'TRADE_SUCCESS',
      type: 'alipay',
      money: '12.00',
    };
    const validSign = signEpayParams(validParams, merchantKey);
    const qs = new URLSearchParams({ ...validParams, sign: validSign, sign_type: 'MD5' }).toString();
    const notifyBatch = await Promise.all(
      Array.from({ length: 5 }, () => fetch(`${baseUrl}/api/billing/notify/epay?${qs}`))
    );
    for (const r of notifyBatch) {
      assert.equal(r.status, 200);
      assert.equal(await r.text(), 'success');
    }

    const meAfterPay = await buyer.req('GET', '/api/auth/me');
    assert.equal(meAfterPay.json.organization.imageQuotaRemaining, 100);
    assert.equal(meAfterPay.json.organization.balance_cents, 0);

    // 扣减 98 张剩余 2 张（或直接新注册一个并发测试买家发 2 张额度测试 12 并发防双花）
    const raceBuyer = new SessionClient(baseUrl);
    const regRace = await raceBuyer.req('POST', '/api/auth/register', {
      body: { email: 'quota-race@example.com', password: 'Quota#Race2026!', name: '并发', org_name: '额度并发压测' },
    });
    const raceOrgId = regRace.json.organization.id as string;
    ctx.db.prepare('UPDATE organizations SET image_quota_remaining = 2 WHERE id = ?').run(raceOrgId);

    const kRes = await raceBuyer.req('POST', '/api/console/keys', { body: { name: 'Quota Key', rate_limit_rpm: 200 } });
    const raceKey = kRes.json.plain_key as string;

    // 12 并发调用生图（1536x1536 n=1 需 ceil(1 * 1.5) = 2 标准张）-> 仅成功 1 次，余额为 0，额度绝不为负！
    const raceReqs = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        fetch(`${baseUrl}/api/v1/images/generations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${raceKey}` },
          body: JSON.stringify({ model: 'prism-vision-xl', prompt: `quota race ${idx}`, resolution: '1536x1536', n: 1 }),
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }))
      )
    );
    const okList = raceReqs.filter((r) => r.status === 200);
    const fail402List = raceReqs.filter((r) => r.status === 402);
    assert.equal(okList.length, 1);
    assert.equal(fail402List.length, 11);
    assert.equal(okList[0].json.billingMode, 'quota');
    assert.equal(okList[0].json.quota_units_used, 2);
    assert.equal(okList[0].json.cost_cents, 0);

    const raceBal = await fetch(`${baseUrl}/api/v1/account/balance`, {
      headers: { Authorization: `Bearer ${raceKey}` },
    }).then((r) => r.json() as Promise<any>);
    assert.equal(raceBal.imageQuotaRemaining, 0);

    // 购买视频时长包 prod_vid_60（60 秒），管理员审批后自动发货并用视频额度双轨冻结结算
    const vidOrd = await raceBuyer.req('POST', '/api/billing/orders', {
      body: { product_id: 'prod_vid_60', payment_channel: 'bank_transfer', bank_reference: 'ICBC-VID-60-001' },
    });
    assert.equal(vidOrd.status, 201);
    const appr = await admin.req('POST', `/api/admin/orders/${vidOrd.json.order.id}/approve`, {
      body: { review_note: '确认收款' },
    });
    assert.equal(appr.status, 200);
    assert.equal(appr.json.video_seconds_remaining, 60);

    // 1080p 4 秒 -> ceil(4 * 1.5) = 6 标准秒
    const vidJob = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${raceKey}` },
      body: JSON.stringify({ model: 'prism-motion-turbo', prompt: 'quota video test', resolution: '1080p', duration_seconds: 4 }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(vidJob.status, 202);
    assert.equal(vidJob.json.billingMode, 'quota');
    assert.equal(vidJob.json.quota_units_frozen, 6);
    assert.equal(vidJob.json.frozen_cents, 0);

    let vTask: any = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      vTask = await fetch(`${baseUrl}/api/v1/videos/tasks/${vidJob.json.task_id}`, {
        headers: { Authorization: `Bearer ${raceKey}` },
      }).then((r) => r.json() as Promise<any>);
      if (vTask.status === 'succeeded' || vTask.status === 'failed') break;
    }
    assert.equal(vTask.status, 'succeeded');
    assert.equal(vTask.billingMode, 'quota');
    assert.equal(vTask.quota_units_used, 6);

    const balAfterVid = await fetch(`${baseUrl}/api/v1/account/balance`, {
      headers: { Authorization: `Bearer ${raceKey}` },
    }).then((r) => r.json() as Promise<any>);
    assert.equal(balAfterVid.videoSecondsRemaining, 54);
    assert.equal(balAfterVid.videoSecondsFrozen, 0);
  });

  it('管理员开放 API（pf_admin_）鉴权、Scope 控制、吊销即时生效，且严禁 pf_live_ 越权访问', async () => {
    const admin = new SessionClient(baseUrl);
    await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } });

    // 创建全权管理密钥与受限 Scope 管理密钥
    const fullKeyRes = await admin.req('POST', '/api/admin/api-keys', {
      body: { name: 'CI 全权运维密钥', scopes: ['admin:*'] },
    });
    assert.equal(fullKeyRes.status, 201);
    assert.match(fullKeyRes.json.plainKey, /^pf_admin_[0-9a-f]{32}$/);
    const fullAdminKey = fullKeyRes.json.plainKey as string;

    const scopedKeyRes = await admin.req('POST', '/api/admin/api-keys', {
      body: { name: '仅卡密密钥', scopes: ['codes:manage'] },
    });
    assert.equal(scopedKeyRes.status, 201);
    const codesOnlyKey = scopedKeyRes.json.plainKey as string;

    // 列表永不返回明文
    const keyList = await admin.req('GET', '/api/admin/api-keys');
    assert.equal(JSON.stringify(keyList.json).includes(fullAdminKey), false);

    // 使用 pf_admin_ 免 CSRF 通过 /api/admin/v1/* 操作
    const v1Overview = await fetch(`${baseUrl}/api/admin/v1/overview`, {
      headers: { Authorization: `Bearer ${fullAdminKey}` },
    });
    assert.equal(v1Overview.status, 200);

    const v1ProdCreate = await fetch(`${baseUrl}/api/admin/v1/store-products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fullAdminKey}` },
      body: JSON.stringify({
        sku: 'API-CREATED-PACK',
        name: 'API 上架测试包',
        product_type: 'image_pack',
        price_cents: 500,
        grant_image_units: 50,
      }),
    });
    assert.equal(v1ProdCreate.status, 201);

    // 受限 Scope 仅可访问 codes:manage，不可访问 channels
    const okCodes = await fetch(`${baseUrl}/api/admin/v1/codes/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${codesOnlyKey}` },
      body: JSON.stringify({ count: 1, value_cents: 500, prefix: 'ADM' }),
    });
    assert.equal(okCodes.status, 201);

    const deniedChannels = await fetch(`${baseUrl}/api/admin/v1/channels`, {
      headers: { Authorization: `Bearer ${codesOnlyKey}` },
    });
    assert.equal(deniedChannels.status, 403);
    assert.equal(((await deniedChannels.json()) as any).error.code, 'INSUFFICIENT_ADMIN_SCOPE');

    // 普通客户 pf_live_ 密钥严禁访问任何 /api/admin/* 或 /api/admin/v1/* -> 403
    const cust = new SessionClient(baseUrl);
    await cust.req('POST', '/api/auth/login', { body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' } });
    const custKey = (await cust.req('POST', '/api/console/keys', { body: { name: 'Customer Live Key' } })).json.plain_key as string;

    const liveOnAdmin1 = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${custKey}` },
    });
    assert.equal(liveOnAdmin1.status, 403);

    const liveOnAdmin2 = await fetch(`${baseUrl}/api/admin/v1/channels`, {
      headers: { Authorization: `Bearer ${custKey}` },
    });
    assert.equal(liveOnAdmin2.status, 403);

    // 吊销 pf_admin_ 后立即失效（401）
    const delRes = await admin.req('DELETE', `/api/admin/api-keys/${fullKeyRes.json.api_key.id}`);
    assert.equal(delRes.status, 200);
    const afterRevoke = await fetch(`${baseUrl}/api/admin/v1/overview`, {
      headers: { Authorization: `Bearer ${fullAdminKey}` },
    });
    assert.equal(afterRevoke.status, 401);
  });

  it('旧版 V1 SQLite 数据库零破坏幂等平滑升级至 V2.0（完整性校验通过且完整保留历史数据）', () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-v1-mig-'));
    const legacyDbPath = path.join(migDir, 'legacy-v1.db');
    try {
      // 1. 构造严格符合线上 V1 结构的旧版 SQLite 数据库及历史业务记录
      const legacy = new DatabaseSync(legacyDbPath);
      legacy.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE organizations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
          frozen_cents INTEGER NOT NULL DEFAULT 0 CHECK (frozen_cents >= 0),
          discount_bps INTEGER NOT NULL DEFAULT 10000 CHECK (discount_bps >= 1000 AND discount_bps <= 10000),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          email TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'org_owner' CHECK (role IN ('admin', 'org_owner', 'org_member')),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
          totp_secret_enc TEXT,
          totp_temp_secret_enc TEXT,
          totp_enabled INTEGER NOT NULL DEFAULT 0,
          failed_login_count INTEGER NOT NULL DEFAULT 0,
          locked_until TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE models (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          unit_type TEXT NOT NULL CHECK (unit_type IN ('image', 'video')),
          price_per_unit_cents INTEGER NOT NULL CHECK (price_per_unit_cents > 0),
          description TEXT NOT NULL,
          badge TEXT NOT NULL DEFAULT '',
          avg_latency_sec INTEGER NOT NULL DEFAULT 3,
          supported_resolutions_json TEXT NOT NULL,
          default_resolution TEXT NOT NULL,
          features_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'active',
          provider_type TEXT NOT NULL DEFAULT 'builtin',
          upstream_url TEXT,
          upstream_model TEXT,
          upstream_api_key_enc TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE packages (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, pay_amount_cents INTEGER NOT NULL,
          bonus_cents INTEGER NOT NULL DEFAULT 0, credit_cents INTEGER NOT NULL,
          badge TEXT NOT NULL DEFAULT '', description TEXT NOT NULL,
          features_json TEXT NOT NULL DEFAULT '[]', sort_order INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active'
        );
        CREATE TABLE jobs (
          id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT, api_key_id TEXT,
          source TEXT NOT NULL DEFAULT 'playground', model_id TEXT NOT NULL, model_name TEXT NOT NULL,
          unit_type TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
          prompt TEXT NOT NULL, negative_prompt TEXT NOT NULL DEFAULT '', resolution TEXT NOT NULL,
          style TEXT NOT NULL DEFAULT 'cinematic', fps INTEGER, requested_quantity INTEGER NOT NULL,
          actual_quantity INTEGER NOT NULL DEFAULT 0, unit_adjusted_cents INTEGER NOT NULL,
          discount_bps INTEGER NOT NULL, estimated_cost_cents INTEGER NOT NULL, frozen_cents INTEGER NOT NULL DEFAULT 0,
          actual_cost_cents INTEGER NOT NULL DEFAULT 0, refunded_cents INTEGER NOT NULL DEFAULT 0,
          outputs_json TEXT NOT NULL DEFAULT '[]', poster_url TEXT, error_message TEXT,
          created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
        );
        CREATE TABLE orders (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
          package_name TEXT NOT NULL,
          payment_method TEXT NOT NULL CHECK (payment_method IN ('sandbox', 'bank_transfer')),
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          bonus_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0),
          credit_cents INTEGER NOT NULL CHECK (credit_cents > 0),
          status TEXT NOT NULL DEFAULT 'pending',
          bank_reference TEXT,
          note TEXT NOT NULL DEFAULT '',
          reviewed_by TEXT,
          review_note TEXT,
          created_at TEXT NOT NULL,
          paid_at TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE ledger_entries (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          type TEXT NOT NULL CHECK (type IN (
            'topup_sandbox', 'topup_bank', 'redeem', 'admin_adjust',
            'image_charge', 'image_refund', 'video_freeze', 'video_charge', 'video_refund'
          )),
          amount_cents INTEGER NOT NULL,
          frozen_delta_cents INTEGER NOT NULL DEFAULT 0,
          billed_cents INTEGER NOT NULL DEFAULT 0,
          balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
          frozen_after_cents INTEGER NOT NULL CHECK (frozen_after_cents >= 0),
          reference_type TEXT NOT NULL,
          reference_id TEXT NOT NULL,
          description TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      const now = new Date().toISOString();
      legacy
        .prepare(`INSERT INTO organizations VALUES ('org_v1_prod', '老版本线上客户', 12345, 0, 9500, 'active', ?, ?)`)
        .run(now, now);
      legacy
        .prepare(
          `INSERT INTO users (id, org_id, email, name, password_hash, role, status, created_at, updated_at)
           VALUES ('usr_v1_admin', 'org_v1_prod', 'admin@example.com', 'Old Admin', 'scrypt$00$00', 'admin', 'active', ?, ?)`
        )
        .run(now, now);
      legacy
        .prepare(
          `INSERT INTO orders VALUES ('ord_v1_001', 'org_v1_prod', 'usr_v1_admin', NULL, '老版充值单', 'bank_transfer', 12345, 0, 12345, 'paid', 'BANK-OLD-1', '', NULL, NULL, ?, ?, ?)`
        )
        .run(now, now, now);
      legacy
        .prepare(
          `INSERT INTO ledger_entries VALUES ('led_v1_001', 'org_v1_prod', 'topup_bank', 12345, 0, 0, 12345, 0, 'order', 'ord_v1_001', '老版入账', ?)`
        )
        .run(now);
      legacy.close();

      // 2. 使用 V2.0 生产模式打开旧库（连续启动两次验证完全幂等！）
      const prodOpts = {
        dbPath: legacyDbPath,
        mediaDir: path.join(migDir, 'media'),
        nodeEnv: 'production',
        skipDotEnv: true,
        appMasterKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
        mediaSigningSecret: 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f',
      };
      const boot1 = createApp(prodOpts);
      // 模拟线上已存在含旧占位文案的 payment_configs，重启后须精准清理且保留站长自定义 bankName
      boot1.db
        .prepare(
          `UPDATE payment_configs SET config_json = ? WHERE provider = 'bank_transfer'`
        )
        .run(
          JSON.stringify({
            bankName: '站长自定义开户行',
            accountName: '棱镜工坊科技有限公司',
            accountNumber: '请在超级管理员后台「收款配置」填写正式对公账号',
            tip: '汇款备注请填写您的注册企业邮箱，提交银行回单流水号后由管理员核验并自动发货。',
          })
        );
      boot1.close();

      const boot2 = createApp(prodOpts);
      try {
        const cleanedBank = queryOne<{ config_json: string }>(
          boot2.db,
          "SELECT config_json FROM payment_configs WHERE provider = 'bank_transfer'"
        );
        assert.ok(cleanedBank?.config_json);
        assert.equal(cleanedBank!.config_json.includes('管理员'), false);
        const parsedBank = JSON.parse(cleanedBank!.config_json) as Record<string, string>;
        assert.equal(parsedBank.bankName, '站长自定义开户行');
        assert.equal(parsedBank.accountNumber, '请联系商务客服获取正式对公账号');

        // 完整性检查必须为 ok
        const integrity = queryOne<{ integrity_check: string }>(boot2.db, 'PRAGMA integrity_check');
        assert.equal(integrity?.integrity_check, 'ok');

        // 旧机构数据、旧订单、旧流水 100% 完整保留
        const oldOrg = queryOne<{ balance_cents: number; image_quota_remaining: number }>(
          boot2.db,
          "SELECT balance_cents, image_quota_remaining FROM organizations WHERE id = 'org_v1_prod'"
        );
        assert.equal(oldOrg?.balance_cents, 12345);
        assert.equal(oldOrg?.image_quota_remaining, 0);

        const oldOrder = queryOne<{ id: string; payment_channel: string }>(
          boot2.db,
          "SELECT id, payment_channel FROM orders WHERE id = 'ord_v1_001'"
        );
        assert.equal(oldOrder?.payment_channel, 'bank_transfer');

        // 新 V2 商城商品（9款）与默认收款配置（4款）均已幂等预置
        const prodCount = queryOne<{ cnt: number }>(boot2.db, 'SELECT COUNT(*) AS cnt FROM store_products')?.cnt;
        assert.equal(prodCount, 9);

        // 能在迁移后的旧库中无障碍写入 V2 image_pack 订单（credit_cents=0, epay_alipay）与 quota_grant 流水
        boot2.db
          .prepare(
            `INSERT INTO orders (
              id, org_id, package_name, product_id, product_name, product_type,
              payment_method, payment_channel, amount_cents, bonus_cents, credit_cents,
              grant_image_units, grant_video_seconds, status, created_at, updated_at
            ) VALUES ('ord_v2_mig', 'org_v1_prod', '图片包', 'prod_img_100', '图片包', 'image_pack',
              'epay_alipay', 'epay_alipay', 1000, 0, 0, 100, 0, 'paid', ?, ?)`
          )
          .run(now, now);

        boot2.db
          .prepare(
            `INSERT INTO ledger_entries (
              id, org_id, type, billing_mode, amount_cents, frozen_delta_cents, billed_cents,
              quota_delta, quota_unit, balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES ('led_v2_mig', 'org_v1_prod', 'quota_grant', 'quota', 0, 0, 0, 100, 'image', 12345, 0, 'order', 'ord_v2_mig', '迁移后额度发放', ?)`
          )
          .run(now);
      } finally {
        boot2.close();
      }
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });

  it('OpenAI 兼容基础地址自动补全 /models 与 /images/generations、长超时配置及 SSRF 安全手动重定向', async () => {
    // 1. 端点智能推导测试
    assert.equal(
      resolveChannelEndpoint({ protocol: 'openai_compatible', base_url: 'https://image-relay.example.test/v1' }, 'connectivity'),
      'https://image-relay.example.test/v1/models'
    );
    assert.equal(
      resolveChannelEndpoint({ protocol: 'openai_compatible', base_url: 'https://image-relay.example.test/v1/' }, 'image'),
      'https://image-relay.example.test/v1/images/generations'
    );
    assert.equal(
      resolveChannelEndpoint({ protocol: 'openai_compatible', base_url: 'https://image-relay.example.test' }, 'connectivity'),
      'https://image-relay.example.test/v1/models'
    );
    assert.equal(
      resolveChannelEndpoint({ protocol: 'openai_compatible', base_url: 'https://image-relay.example.test' }, 'image'),
      'https://image-relay.example.test/v1/images/generations'
    );
    assert.equal(
      resolveChannelEndpoint({ protocol: 'openai_compatible', base_url: 'https://image-relay.example.test/v1' }, 'video'),
      'https://image-relay.example.test/v1/videos/generations'
    );
    // 已填完整路径时：生图原样保留，连通性推导为 /v1/models
    assert.equal(
      resolveChannelEndpoint({ protocol: 'openai_compatible', base_url: 'https://image-relay.example.test/v1/images/generations' }, 'image'),
      'https://image-relay.example.test/v1/images/generations'
    );
    assert.equal(
      resolveChannelEndpoint({ protocol: 'openai_compatible', base_url: 'https://image-relay.example.test/v1/images/generations' }, 'connectivity'),
      'https://image-relay.example.test/v1/models'
    );

    // 2. 通过后台创建只填 /v1 基础地址的 OpenAI 渠道，默认 timeout_ms 为 120000，支持最高 300000
    const admin = new SessionClient(baseUrl);
    await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } });

    const relayCh = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'OpenAI 中转基础地址',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: 'https://relay.mock-vendor.test/v1',
        api_key: 'sk-relay-secret-9999',
      },
    });
    assert.equal(relayCh.status, 201);
    assert.equal(relayCh.json.channel.timeout_ms, 120000);

    const patchTimeout = await admin.req('PATCH', `/api/admin/channels/${relayCh.json.channel.id}`, {
      body: { timeout_ms: 240000 },
    });
    assert.equal(patchTimeout.status, 200);
    assert.equal(patchTimeout.json.channel.timeout_ms, 240000);

    // 连通性测试自动推导 /v1/models 并提取 availableModels
    const connTest = await admin.req('POST', `/api/admin/channels/${relayCh.json.channel.id}/test`, {
      body: { mode: 'connectivity' },
    });
    assert.equal(connTest.status, 200);
    assert.equal(connTest.json.ok, true);
    assert.equal(connTest.json.httpStatus, 200);
    assert.deepEqual(connTest.json.extractedPreview.availableModels, ['gpt-image-2', 'gpt-image-2.6', 'dall-e-3']);
    assert.ok(connTest.json.sanitizedSummary.includes('发现 3 个模型'));
    assert.ok(connTest.json.sanitizedSummary.includes('gpt-image-2'));

    // generate 测试自动补全 /v1/images/generations 且不含冲突的 response_format
    const genTest = await admin.req('POST', `/api/admin/channels/${relayCh.json.channel.id}/test`, {
      body: { mode: 'generate', model: 'gpt-image-2', prompt: 'sunset prism' },
    });
    assert.equal(genTest.status, 200);
    assert.equal(genTest.json.ok, true);
    assert.equal(genTest.json.extractedPreview.imageB64Count, 1);

    // 3. SSRF 安全手动重定向验证：跨源 302 剥离 Authorization；跳内网 127.0.0.1 立即 SSRF_BLOCKED
    const seenHeaders: Array<{ url: string; auth: string | undefined }> = [];
    const redirectTransport: UpstreamHttpTransport = {
      validateUrl: async (u: string) => {
        const parsed = new URL(u);
        if (parsed.hostname.endsWith('.mock-redir.test')) {
          return { allowed: true, normalizedUrl: parsed.toString() };
        }
        return validateOutboundUrl(u, { requireDnsSuccess: false });
      },
      fetch: async (u: string, init: RequestInit) => {
        const h = (init.headers ?? {}) as Record<string, string>;
        seenHeaders.push({ url: u, auth: h.Authorization ?? h.authorization });
        if (u === 'https://a.mock-redir.test/start') {
          return new Response(null, { status: 302, headers: { Location: 'https://b.mock-redir.test/final' } });
        }
        if (u === 'https://b.mock-redir.test/final') {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u === 'https://a.mock-redir.test/evil-ssrf') {
          return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:4000/api/health' } });
        }
        return new Response('unexpected', { status: 500 });
      },
    };

    const crossResp = await fetchWithSsrfGuard(
      'https://a.mock-redir.test/start',
      { method: 'GET', headers: { Authorization: 'Bearer sk-should-be-stripped' } },
      10_000,
      redirectTransport
    );
    assert.equal(crossResp.status, 200);
    assert.equal(seenHeaders[0].auth, 'Bearer sk-should-be-stripped');
    assert.equal(seenHeaders[1].url, 'https://b.mock-redir.test/final');
    assert.equal(seenHeaders[1].auth, undefined, '跨 Origin 重定向必须自动剥离 Authorization 敏感头');

    await assert.rejects(
      () =>
        fetchWithSsrfGuard(
          'https://a.mock-redir.test/evil-ssrf',
          { method: 'GET', headers: { Authorization: 'Bearer sk-test' } },
          10_000,
          redirectTransport
        ),
      (err: any) => err?.code === 'SSRF_BLOCKED'
    );
  });

  it('直拉上游模型（新建/编辑复用密钥/SSRF/越权）与免扣费运营实测台（生图/生视频/Range 206/零脏数据/媒体鉴权）', async () => {
    const admin = new SessionClient(baseUrl);
    assert.equal(
      (await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } })).status,
      200
    );

    // 1. 新建模式直接传 baseUrl + apiKey + channelType='image' 拉取上游模型（自动过滤对话模型 auto/research/gpt-5.6/gpt-6，永不回显明文 Key）
    const draftFetch = await admin.req('POST', '/api/admin/channels/fetch-models', {
      body: {
        baseUrl: 'https://relay.mock-vendor.test/v1',
        channelType: 'image',
        protocol: 'openai_compatible',
        apiKey: 'sk-draft-fetch-secret-8888',
      },
    });
    assert.equal(draftFetch.status, 200);
    assert.equal(draftFetch.json.ok, true);
    assert.equal(draftFetch.json.httpStatus, 200);
    assert.equal(draftFetch.json.endpointPathHint, '/v1/models');
    assert.deepEqual(draftFetch.json.models, ['gpt-image-2', 'gpt-image-2.6', 'dall-e-3']);
    assert.equal(draftFetch.json.filteredOutCount, 4);
    assert.equal(draftFetch.text.includes('sk-draft-fetch-secret-8888'), false);

    // 1b. 视频渠道拉取自动保留 Omni 与 Veo 3.1 - * 视频模型，自动过滤 Nano Banana 等非视频模型
    const videoFetch = await admin.req('POST', '/api/admin/channels/fetch-models', {
      body: {
        baseUrl: 'https://flow.mock-vendor.test/',
        channelType: 'video',
        protocol: 'openai_compatible',
        apiKey: 'sk-flow-secret-1111',
      },
    });
    assert.equal(videoFetch.status, 200);
    assert.equal(videoFetch.json.ok, true);
    assert.deepEqual(videoFetch.json.models, ['Omni', 'Veo 3.1 - Lite', 'Veo 3.1 - Fast', 'Veo 3.1 - Quality']);
    assert.equal(videoFetch.json.filteredOutCount, 2);

    // 2. 创建渠道时缓存 discoveredModels，并用 channelId 复用加密密钥拉取
    const savedCh = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: '直拉模型测试渠道',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: 'https://relay.mock-vendor.test/v1',
        api_key: 'sk-saved-channel-secret-7777',
        discoveredModels: ['gpt-image-2'],
      },
    });
    assert.equal(savedCh.status, 201);
    assert.deepEqual(savedCh.json.channel.discoveredModels, ['gpt-image-2']);
    const chId = savedCh.json.channel.id as string;

    // 编辑模式不传 apiKey，仅传 channelId 自动解密复用原密钥，并更新 discovered_models_json
    const reuseFetch = await admin.req('POST', '/api/admin/channels/fetch-models', {
      body: { channelId: chId, baseUrl: 'https://relay.mock-vendor.test/v1' },
    });
    assert.equal(reuseFetch.status, 200);
    assert.equal(reuseFetch.json.ok, true);
    assert.deepEqual(reuseFetch.json.models, ['gpt-image-2', 'gpt-image-2.6', 'dall-e-3']);
    assert.equal(reuseFetch.text.includes('sk-saved-channel-secret-7777'), false);

    const chListAfter = await admin.req('GET', '/api/admin/channels');
    const matched = (chListAfter.json.channels as Array<any>).find((c) => c.id === chId);
    assert.deepEqual(matched.discoveredModels, ['gpt-image-2', 'gpt-image-2.6', 'dall-e-3']);

    // 3. SSRF 拦截回环与云元数据
    for (const evil of ['http://127.0.0.1:4000/v1', 'http://169.254.169.254/latest/meta-data']) {
      const r = await admin.req('POST', '/api/admin/channels/fetch-models', {
        body: { baseUrl: evil, protocol: 'openai_compatible' },
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, 'SSRF_BLOCKED');
    }

    // 4. 普通客户会话与 pf_live_ 密钥访问新接口全部 403
    const cust = new SessionClient(baseUrl);
    await cust.req('POST', '/api/auth/login', { body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' } });
    assert.equal(
      (await cust.req('POST', '/api/admin/channels/fetch-models', { body: { baseUrl: 'https://relay.mock-vendor.test/v1' } })).status,
      403
    );
    assert.equal(
      (
        await cust.req('POST', '/api/admin/playground/test', {
          body: { mode: 'image', targetType: 'model', modelId: 'prism-vision-xl', prompt: 'blocked' },
        })
      ).status,
      403
    );
    const liveKey = (await cust.req('POST', '/api/console/keys', { body: { name: 'Live Deny Test' } })).json.plain_key as string;
    const liveFetch = await fetch(`${baseUrl}/api/admin/channels/fetch-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${liveKey}` },
      body: JSON.stringify({ baseUrl: 'https://relay.mock-vendor.test/v1' }),
    });
    assert.equal(liveFetch.status, 403);

    // 5. 记录业务基线快照，执行免扣费运营实测（直连生图渠道 + 直连异步视频渠道 + 在架模型生视频），验证零脏数据污染
    const snapBefore = {
      orders: queryOne<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM orders')!.c,
      ledger: queryOne<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM ledger_entries')!.c,
      jobs: queryOne<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM jobs')!.c,
      adminBal: queryOne<{ b: number }>(ctx.db, "SELECT balance_cents AS b FROM organizations WHERE id = 'org_prismforge_admin'")!.b,
    };

    // 5a. 直连上游渠道生图
    const testImg = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'image',
        targetType: 'channel',
        channelId: chId,
        upstreamModel: 'gpt-image-2',
        prompt: 'a minimalist crystal cube on marble desk',
        resolution: '1024x1024',
        count: 1,
      },
    });
    assert.equal(testImg.status, 200);
    assert.equal(testImg.json.ok, true);
    assert.equal(testImg.json.providerSource, 'channel');
    assert.equal(testImg.json.upstreamModel, 'gpt-image-2');
    assert.equal(testImg.json.media.length, 1);
    assert.match(testImg.json.testId, /^admtest_[a-f0-9]{24}$/);
    const imgUrl = testImg.json.media[0].url as string;

    // 运营会话读取实测图片返回 200 + image/png + Cache-Control: private, no-store + 真实 PNG 魔数
    const imgResp = await fetch(`${baseUrl}${imgUrl}`, {
      headers: { Cookie: `pf_session=${admin.cookies.get('pf_session')}` },
    });
    assert.equal(imgResp.status, 200);
    assert.equal(imgResp.headers.get('content-type'), 'image/png');
    assert.equal(imgResp.headers.get('cache-control'), 'private, no-store');
    const imgBytes = Buffer.from(await imgResp.arrayBuffer());
    assert.deepEqual(imgBytes.subarray(0, 4), Buffer.from([137, 80, 78, 71]));

    // 5b. 直连异步视频渠道实测
    const vidCh = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: '实测可灵视频渠道',
        channel_type: 'video',
        protocol: 'kling_async',
        base_url: 'https://kling.mock-vendor.test/v1/videos/text2video',
        api_key: 'sk-kling-test-key-6666',
      },
    });
    const testChVid = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'channel',
        channelId: vidCh.json.channel.id,
        upstreamModel: 'kling-v1',
        prompt: 'aerial shot over glowing neon harbor',
        durationSeconds: 3,
        async: false,
      },
    });
    assert.equal(testChVid.status, 200);
    assert.equal(testChVid.json.ok, true);
    assert.equal(testChVid.json.providerSource, 'channel');
    assert.ok(testChVid.json.media[0].url.endsWith('.mp4'));
    assert.ok(testChVid.json.media[0].posterUrl);

    // 5c. 按在架商城模型实测内置视频引擎 + 验证 Range 206 流式播放
    const testModelVid = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'prism-motion-turbo',
        prompt: 'smooth prism light beams in obsidian studio',
        resolution: '720p',
        durationSeconds: 2,
        async: false,
      },
    });
    assert.equal(testModelVid.status, 200);
    assert.equal(testModelVid.json.ok, true);
    assert.equal(testModelVid.json.providerSource, 'builtin');
    const vidUrl = testModelVid.json.media[0].url as string;

    const vidRangeResp = await fetch(`${baseUrl}${vidUrl}`, {
      headers: {
        Cookie: `pf_session=${admin.cookies.get('pf_session')}`,
        Range: 'bytes=0-63',
      },
    });
    assert.equal(vidRangeResp.status, 206);
    assert.equal(vidRangeResp.headers.get('content-type'), 'video/mp4');
    assert.equal(vidRangeResp.headers.get('cache-control'), 'private, no-store');

    // 6. 严格验证零余额扣减、零订单、零流水、零 jobs 污染
    assert.equal(queryOne<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM orders')!.c, snapBefore.orders);
    assert.equal(queryOne<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM ledger_entries')!.c, snapBefore.ledger);
    assert.equal(queryOne<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM jobs')!.c, snapBefore.jobs);
    assert.equal(
      queryOne<{ b: number }>(ctx.db, "SELECT balance_cents AS b FROM organizations WHERE id = 'org_prismforge_admin'")!.b,
      snapBefore.adminBal
    );

    // 审计日志已记入 admin.playground_test 且绝不含明文密钥
    const auditRes = await admin.req('GET', '/api/admin/audit-logs?action=admin.playground_test');
    assert.equal(auditRes.status, 200);
    assert.ok(auditRes.json.logs.length >= 3);
    assert.equal(JSON.stringify(auditRes.json).includes('sk-saved-channel-secret-7777'), false);

    // 7. 实测媒体路由鉴权与路径遍历拦截
    const unauthMedia = await fetch(`${baseUrl}${imgUrl}`);
    assert.equal(unauthMedia.status, 401);

    const custMedia = await cust.req('GET', imgUrl);
    assert.equal(custMedia.status, 403);

    const travMedia1 = await admin.req('GET', `/api/admin/playground/media/${testImg.json.testId}/..%2f..%2fpackage.json`);
    assert.equal(travMedia1.status, 400);
    const travMedia2 = await admin.req('GET', '/api/admin/playground/media/bad_id/image_1.png');
    assert.equal(travMedia2.status, 400);
  });

  it('V4 10 款真实模型目录（7 GPT 生图 + 3 Veo 3.1 视频）、别名兼容、音画双价矩阵与 /api/v1/models 校验', async () => {
    const client = new SessionClient(baseUrl);
    const storeRes = await client.req('GET', '/api/public/store');
    assert.equal(storeRes.status, 200);
    assert.equal(storeRes.text.includes('管理员'), false);

    const models = storeRes.json.models as Array<any>;
    const products = storeRes.json.products as Array<any>;
    assert.equal(models.length, 10);
    assert.equal(models.filter((m) => m.unitType === 'image').length, 7);
    assert.equal(models.filter((m) => m.unitType === 'video').length, 3);
    assert.equal(models.some((m) => m.id.includes('nano-banana') || m.id.startsWith('prism-')), false);
    assert.ok(products.length >= 9);
    const presetIds = [
      'prod_img_100',
      'prod_img_1000',
      'prod_img_5000',
      'prod_vid_60',
      'prod_vid_300',
      'prod_vid_1200',
      'prod_bal_100',
      'prod_bal_500',
      'prod_bal_2000',
    ];
    for (const pid of presetIds) {
      assert.ok(products.some((p) => p.id === pid), `缺少预置商品 ${pid}`);
    }

    const gpt2 = models.find((m) => m.id === 'gpt-image-2');
    const gpt25Flare = models.find((m) => m.id === 'gpt-image-2.5-flare');
    const gpt26Sun = models.find((m) => m.id === 'gpt-image-2.6-sunburst');
    const lite = models.find((m) => m.id === 'veo-3.1-lite');
    const fast = models.find((m) => m.id === 'veo-3.1-fast');
    const quality = models.find((m) => m.id === 'veo-3.1-quality');

    assert.equal(gpt2.name, 'GPT Image 2');
    assert.equal(gpt2.endpoint, '/api/v1/images/generations');
    assert.equal(gpt2.channelReady, true);
    assert.deepEqual(gpt2.apiAliases, ['prism-vision-xl']);
    assert.deepEqual(gpt25Flare.pricingMatrix, { '1024x1024': 30, '1536x1536': 45, '2048x2048': 60 });
    assert.deepEqual(gpt26Sun.pricingMatrix, { '1024x1024': 50, '1536x1536': 75, '2048x2048': 100 });

    assert.equal(lite.name, 'Veo 3.1 Lite');
    assert.equal(lite.endpoint, '/api/v1/videos/generations');
    assert.equal(lite.billing_unit, 'per_video');
    assert.equal(lite.billingUnit, 'per_video');
    assert.equal(lite.unit_label, '条');
    assert.equal(lite.max_quantity, 8);
    assert.equal(lite.price_per_unit_cents, 10);
    assert.deepEqual(lite.supportedResolutions, ['720p', '1080p']);
    assert.equal(lite.supportsAudio, true);
    assert.deepEqual(lite.pricingMatrix, {
      '720p': { audio: 10, silent: 10 },
      '1080p': { audio: 10, silent: 10 },
    });
    assert.equal(fast.billing_unit, 'per_video');
    assert.equal(fast.unit_label, '条');
    assert.equal(fast.price_per_unit_cents, 20);
    assert.deepEqual(fast.pricingMatrix['4K'], { audio: 20, silent: 20 });
    assert.deepEqual(fast.quotaMultipliers, { '720p': 1, '1080p': 1.25, '4K': 3 });
    assert.equal(quality.billing_unit, 'per_video');
    assert.equal(quality.unit_label, '条');
    assert.equal(quality.price_per_unit_cents, 100);
    assert.deepEqual(quality.pricingMatrix['4K'], { audio: 100, silent: 100 });
    assert.deepEqual(quality.quotaMultipliers, { '720p': 1, '1080p': 1.1, '4K': 1.5 });

    // 验证 9 款防倒挂商品均带 allowedModels / allowedModelNames / allowedModelItems / quotaBucket
    const pImgLite = products.find((p) => p.id === 'prod_img_100');
    assert.deepEqual(pImgLite.allowedModels, ['gpt-image-2']);
    assert.deepEqual(pImgLite.allowedModelNames, ['GPT Image 2']);
    assert.deepEqual(pImgLite.allowedModelItems.map((x: any) => x.id), ['gpt-image-2']);
    assert.equal(pImgLite.quotaBucket, 'image_lite');

    const pImgAll = products.find((p) => p.id === 'prod_img_5000');
    assert.equal(pImgAll.allowedModels.length, 7);
    assert.equal(pImgAll.allowedModelItems.length, 7);

    const pVidLite = products.find((p) => p.id === 'prod_vid_60');
    assert.deepEqual(pVidLite.allowedModels, ['veo-3.1-lite']);
    assert.deepEqual(pVidLite.allowedModelNames, ['Veo 3.1 Lite']);
    assert.equal(pVidLite.quotaBucket, 'video_lite');
    assert.equal(pVidLite.price_cents, 3200);

    const pBal500 = products.find((p) => p.id === 'prod_bal_500');
    assert.equal(pBal500.price_cents, 50000);
    assert.equal(pBal500.grant_balance_cents, 54000);
    assert.deepEqual(pBal500.allowedModels, ['*']);
    assert.equal(pBal500.allowedModelItems.length, 10);

    // 估价校验：Veo 3.1 Lite/Fast/Quality 对齐 Google Flow 官方按条定价 + 旧别名 prism-cinema-v2 & 上游原名 Veo 3.1 - Fast 兼容
    const estLite720Audio = await client.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-lite', resolution: '720p', duration_seconds: 5, withAudio: true },
    });
    assert.equal(estLite720Audio.status, 200);
    assert.equal(estLite720Audio.json.billing_unit, 'per_video');
    assert.equal(estLite720Audio.json.unit_label, '条');
    assert.equal(estLite720Audio.json.unit_adjusted_cents, 10);
    assert.equal(estLite720Audio.json.estimated_cost_cents, 10);
    assert.equal(estLite720Audio.json.with_audio, true);

    const estLite720Silent = await client.req('POST', '/api/public/estimate', {
      body: { model_id: 'Veo 3.1 - Lite', resolution: '720p', duration_seconds: 8, with_audio: false },
    });
    assert.equal(estLite720Silent.status, 200);
    assert.equal(estLite720Silent.json.model_id, 'veo-3.1-lite');
    assert.equal(estLite720Silent.json.billing_unit, 'per_video');
    assert.equal(estLite720Silent.json.unit_adjusted_cents, 10);
    assert.equal(estLite720Silent.json.estimated_cost_cents, 10);
    assert.equal(estLite720Silent.json.with_audio, false);

    // 旧别名 prism-cinema-v2 自动映射至 veo-3.1-fast（固定 20 积分/条，额度仍按 4K 3x 折算 15 秒）
    const estAliasFast = await client.req('POST', '/api/public/estimate', {
      body: { model_id: 'prism-cinema-v2', resolution: '4K', duration_seconds: 5, withAudio: false },
    });
    assert.equal(estAliasFast.status, 200);
    assert.equal(estAliasFast.json.model_id, 'veo-3.1-fast');
    assert.equal(estAliasFast.json.billing_unit, 'per_video');
    assert.equal(estAliasFast.json.unit_adjusted_cents, 20);
    assert.equal(estAliasFast.json.estimated_cost_cents, 20);
    assert.equal(estAliasFast.json.required_quota_units, 15);

    // Lite 不支持 4K -> 400 UNSUPPORTED_RESOLUTION
    const estLite4k = await client.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-lite', resolution: '4K', duration_seconds: 5 },
    });
    assert.equal(estLite4k.status, 400);
    assert.equal(estLite4k.json.error.code, 'UNSUPPORTED_RESOLUTION');

    // Quality 4K 4秒：按条固定 100 积分、额度折算 ceil(4*1.5)=6
    const estQual4k = await client.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-quality', resolution: '4K', duration_seconds: 4, withAudio: true },
    });
    assert.equal(estQual4k.status, 200);
    assert.equal(estQual4k.json.billing_unit, 'per_video');
    assert.equal(estQual4k.json.estimated_cost_cents, 100);
    assert.equal(estQual4k.json.required_quota_units, 6);

    // 真实下单与 GET /api/v1/models 验证
    const admin = new SessionClient(baseUrl);
    await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } });
    const tester = new SessionClient(baseUrl);
    const reg = await tester.req('POST', '/api/auth/register', {
      body: { email: 'veo-pricing@example.com', password: 'Veo#Pricing2026!', name: '定价验证', org_name: 'Veo定价验证机构' },
    });
    await admin.req('POST', `/api/admin/orgs/${reg.json.organization.id}/adjust-balance`, {
      body: { amount_cents: 5000, reason: 'Veo 音画双价实测充值' },
    });
    const apiKey = (await tester.req('POST', '/api/console/keys', { body: { name: 'Veo Key' } })).json.plain_key as string;

    const v1Models = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json() as Promise<any>);
    assert.equal(v1Models.data.length, 10);
    assert.equal(v1Models.data.find((m: any) => m.id === 'gpt-image-2').endpoint, '/api/v1/images/generations');
    assert.equal(v1Models.data.find((m: any) => m.id === 'veo-3.1-fast').endpoint, '/api/v1/videos/generations');

    const badLite4k = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'veo-3.1-lite', prompt: 'blocked 4k', resolution: '4K', duration_seconds: 3 }),
    });
    assert.equal(badLite4k.status, 400);
    assert.equal(((await badLite4k.json()) as any).error.code, 'UNSUPPORTED_RESOLUTION');

    const silentVid = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'veo-3.1-quality',
        prompt: 'silent clip',
        resolution: '1080p',
        duration_seconds: 2,
        with_audio: false,
      }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(silentVid.status, 202);
    assert.equal(silentVid.json.with_audio, false);
    assert.equal(silentVid.json.frozen_cents, 100); // Veo 3.1 Quality 按条固定 100 积分

    const audioVid = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'Veo 3.1 - Quality',
        prompt: 'audio clip via upstream alias',
        resolution: '1080p',
        duration_seconds: 2,
        with_audio: true,
      }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(audioVid.status, 202);
    assert.equal(audioVid.json.model, 'veo-3.1-quality');
    assert.equal(audioVid.json.with_audio, true);
    assert.equal(audioVid.json.frozen_cents, 100); // Veo 3.1 Quality 按条固定 100 积分

    // 测试同步返回 data[0].url 的视频渠道路由（例如上游视频中转渠道同步返回视频 URL）
    const flowCh = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'Flow同步视频渠道',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://flow.mock-vendor.test/',
        api_key: 'sk-flow-sync-test',
      },
    });
    assert.equal(flowCh.status, 201);
    await admin.req('PATCH', '/api/admin/models/veo-3.1-fast', {
      body: { channel_id: flowCh.json.channel.id, upstream_model_id: 'Veo 3.1 - Fast' },
    });
    const syncFlowVid = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'veo-3.1-fast', prompt: 'sync url video', resolution: '720p', duration_seconds: 2 }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(syncFlowVid.status, 202);
    let polledFlow: any = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      polledFlow = await fetch(`${baseUrl}/api/v1/videos/tasks/${syncFlowVid.json.task_id}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      }).then((r) => r.json() as Promise<any>);
      if (polledFlow.status === 'succeeded' || polledFlow.status === 'failed') break;
    }
    assert.equal(polledFlow.status, 'succeeded');
    assert.ok(polledFlow.video_url);
    await admin.req('PATCH', '/api/admin/models/veo-3.1-fast', { body: { channel_id: null } });
  });

  it('防倒挂模型作用域额度桶（org_quota_buckets）：低档包禁扣高档模型、最窄桶优先、并发桶防双花与管理端编辑', async () => {
    const admin = new SessionClient(baseUrl);
    await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } });

    const buyer = new SessionClient(baseUrl);
    const reg = await buyer.req('POST', '/api/auth/register', {
      body: { email: 'anti-arb@example.com', password: 'Anti#Arb2026!', name: '防倒挂测试', org_name: '防倒挂作用域机构' },
    });
    assert.equal(reg.status, 201);
    const buyerOrgId = reg.json.organization.id as string;
    const apiKey = (await buyer.req('POST', '/api/console/keys', { body: { name: 'Arb Key', rate_limit_rpm: 200 } }))
      .json.plain_key as string;

    // 1. 购买最便宜的视频包 prod_vid_60 (video_lite, 仅限 veo-3.1-lite, 60 秒)
    const vidOrd = await buyer.req('POST', '/api/billing/orders', {
      body: { product_id: 'prod_vid_60', payment_channel: 'bank_transfer', bank_reference: 'ARB-VID-001' },
    });
    assert.equal(vidOrd.status, 201);
    const vidAppr = await admin.req('POST', `/api/admin/orders/${vidOrd.json.order.id}/approve`, {
      body: { review_note: '确认收款' },
    });
    assert.equal(vidAppr.status, 200);
    assert.equal(vidAppr.json.video_seconds_remaining, 60);

    // 验证 /auth/me、/console/overview、/billing/summary、/v1/account/balance 均暴露完整 quotaBuckets + allowedModelItems
    const me = await buyer.req('GET', '/api/auth/me');
    const ov = await buyer.req('GET', '/api/console/overview');
    const sum = await buyer.req('GET', '/api/billing/summary');
    const v1Bal = await fetch(`${baseUrl}/api/v1/account/balance`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json() as Promise<any>);

    for (const buckets of [
      me.json.organization.quotaBuckets,
      ov.json.quotaBuckets,
      sum.json.quotaBuckets,
      v1Bal.quotaBuckets,
    ]) {
      assert.equal(buckets.length, 1);
      assert.equal(buckets[0].bucketKey, 'video_lite');
      assert.deepEqual(buckets[0].allowedModels, ['veo-3.1-lite']);
      assert.deepEqual(buckets[0].allowedModelNames, ['Veo 3.1 Lite']);
      assert.deepEqual(buckets[0].allowedModelItems, [
        { id: 'veo-3.1-lite', name: 'Veo 3.1 Lite', unitType: 'video', unit_type: 'video' },
      ]);
      assert.equal(buckets[0].remaining, 60);
    }

    // 估价防误导：veo-3.1-quality 不能使用 video_lite 桶
    const estQual = await buyer.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-quality', resolution: '720p', duration_seconds: 5 },
    });
    assert.equal(estQual.json.recommended_billing_mode, 'balance');
    assert.equal(estQual.json.matched_bucket, null);
    assert.equal(estQual.json.available_quota_units, 0);

    const estLite = await buyer.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-lite', resolution: '720p', duration_seconds: 5 },
    });
    assert.equal(estLite.json.recommended_billing_mode, 'quota');
    assert.equal(estLite.json.matched_bucket, 'video_lite');
    assert.equal(estLite.json.available_quota_units, 60);

    // 2. 防倒挂红线：余额 0、仅持 video_lite 60 秒时，调用 veo-3.1-quality / veo-3.1-fast 严禁扣桶 -> 402！
    for (const highTierModel of ['veo-3.1-quality', 'veo-3.1-fast', 'prism-director-4k']) {
      const blocked = await fetch(`${baseUrl}/api/v1/videos/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: highTierModel, prompt: 'arbitrage attempt', resolution: '720p', duration_seconds: 5 }),
      });
      assert.equal(blocked.status, 402, `低档 video_lite 桶绝不可抵扣高档模型 ${highTierModel}`);
    }
    const afterBlocked = await buyer.req('GET', '/api/billing/summary');
    assert.equal(afterBlocked.json.quotaBuckets[0].remaining, 60);

    // 3. 调用允许的模型 veo-3.1-lite（兼容上游原名 Veo 3.1 - Lite）720p 5 秒 -> 正常扣 video_lite 桶！
    const okLite = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'Veo 3.1 - Lite', prompt: 'valid lite clip', resolution: '720p', duration_seconds: 5 }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(okLite.status, 202);
    assert.equal(okLite.json.model, 'veo-3.1-lite');
    assert.equal(okLite.json.billingMode, 'quota');
    assert.equal(okLite.json.quotaBucket, 'video_lite');
    assert.equal(okLite.json.quota_units_frozen, 5);

    let doneTask: any = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      doneTask = await fetch(`${baseUrl}/api/v1/videos/tasks/${okLite.json.task_id}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      }).then((r) => r.json() as Promise<any>);
      if (doneTask.status === 'succeeded' || doneTask.status === 'failed') break;
    }
    assert.equal(doneTask.status, 'succeeded');
    assert.equal(doneTask.quotaBucket, 'video_lite');
    const sumAfterLite = await buyer.req('GET', '/api/billing/summary');
    const vidLiteBkt = sumAfterLite.json.quotaBuckets.find((b: any) => b.bucketKey === 'video_lite');
    assert.equal(vidLiteBkt.remaining, 55);
    assert.equal(vidLiteBkt.frozen, 0);

    // 4. 图片包防倒挂 + 最窄作用域优先扣减验证：同时购买 prod_img_100 (image_lite) 与 prod_img_1000 (image_pro)
    const imgOrd1 = await buyer.req('POST', '/api/billing/orders', {
      body: { product_id: 'prod_img_100', payment_channel: 'bank_transfer', bank_reference: 'ARB-IMG-100' },
    });
    await admin.req('POST', `/api/admin/orders/${imgOrd1.json.order.id}/approve`, { body: {} });

    // 仅持 image_lite (gpt-image-2) 时调用 gpt-image-2.5 / gpt-image-2.6 必须 402
    const deny25 = await buyer.req('POST', '/api/console/playground/image', {
      body: { model_id: 'gpt-image-2.5', prompt: 'blocked 2.5', resolution: '1024x1024', n: 1 },
    });
    assert.equal(deny25.status, 402);

    // 再购 image_pro (500 张，适用 gpt-image-2 / 2.5 / 2.5-flare / 2.5-sunburst)
    const imgOrd2 = await buyer.req('POST', '/api/billing/orders', {
      body: { product_id: 'prod_img_1000', payment_channel: 'bank_transfer', bank_reference: 'ARB-IMG-1000' },
    });
    await admin.req('POST', `/api/admin/orders/${imgOrd2.json.order.id}/approve`, { body: {} });

    // 调用 gpt-image-2 -> 必须优先消耗最窄作用域桶 image_lite（100 -> 99），不动 image_pro（500）
    const useGpt2 = await buyer.req('POST', '/api/console/playground/image', {
      body: { model_id: 'gpt-image-2', prompt: 'narrowest bucket first', resolution: '1024x1024', n: 1 },
    });
    assert.equal(useGpt2.status, 201);
    assert.equal(useGpt2.json.billingMode, 'quota');
    assert.equal(useGpt2.json.quotaBucket, 'image_lite');
    const bkts1 = useGpt2.json.quotaBuckets as Array<any>;
    assert.equal(bkts1.find((b) => b.bucketKey === 'image_lite').remaining, 99);
    assert.equal(bkts1.find((b) => b.bucketKey === 'image_pro').remaining, 500);

    // 调用 gpt-image-2.5-flare -> 跳过 image_lite，精准扣 image_pro（500 -> 498）
    const useFlare = await buyer.req('POST', '/api/console/playground/image', {
      body: { model_id: 'gpt-image-2.5-flare', prompt: 'flare bucket', resolution: '1024x1024', n: 2 },
    });
    assert.equal(useFlare.status, 201);
    assert.equal(useFlare.json.quotaBucket, 'image_pro');
    const bkts2 = useFlare.json.quotaBuckets as Array<any>;
    assert.equal(bkts2.find((b) => b.bucketKey === 'image_lite').remaining, 99);
    assert.equal(bkts2.find((b) => b.bucketKey === 'image_pro').remaining, 498);

    // 调用最高档 gpt-image-2.6 -> image_lite 与 image_pro 均不包含它，余额 0 -> 仍严格 402！
    const deny26 = await buyer.req('POST', '/api/console/playground/image', {
      body: { model_id: 'gpt-image-2.6', prompt: 'blocked 2.6', resolution: '1024x1024', n: 1 },
    });
    assert.equal(deny26.status, 402);

    // 5. 额度桶高并发防双花压测：将 buyer 的 image_lite 设为 2、image_pro 设为 0，10 并发请求 1536x1536 n=1（需 2 单位）-> 严格仅 1 次成功
    ctx.db
      .prepare("UPDATE org_quota_buckets SET remaining = 2 WHERE org_id = ? AND bucket_key = 'image_lite'")
      .run(buyerOrgId);
    ctx.db
      .prepare("UPDATE org_quota_buckets SET remaining = 0 WHERE org_id = ? AND bucket_key = 'image_pro'")
      .run(buyerOrgId);
    ctx.db.prepare('UPDATE organizations SET image_quota_remaining = 2 WHERE id = ?').run(buyerOrgId);

    const bktRace = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        fetch(`${baseUrl}/api/v1/images/generations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model: 'gpt-image-2', prompt: `bkt race ${idx}`, resolution: '1536x1536', n: 1 }),
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }))
      )
    );
    assert.equal(bktRace.filter((r) => r.status === 200).length, 1);
    assert.equal(bktRace.filter((r) => r.status === 402).length, 9);
    const raceWinner = bktRace.find((r) => r.status === 200)!;
    assert.equal(raceWinner.json.quotaBucket, 'image_lite');
    const bktAfterRace = queryOne<{ remaining: number }>(
      ctx.db,
      "SELECT remaining FROM org_quota_buckets WHERE org_id = ? AND bucket_key = 'image_lite'",
      buyerOrgId
    );
    assert.equal(bktAfterRace?.remaining, 0);

    // 6. 管理端模型（支持带点 ID 与 apiAliases）与商品 allowedModels / quotaBucket 读写校验
    const prodPatch = await admin.req('PATCH', '/api/admin/store-products/prod_img_100', {
      body: { allowedModels: ['gpt-image-2'], quotaBucket: 'image_lite' },
    });
    assert.equal(prodPatch.status, 200);
    assert.deepEqual(prodPatch.json.product.allowedModelNames, ['GPT Image 2']);

    const customModel = await admin.req('POST', '/api/admin/models', {
      body: {
        id: 'veo-3.2-beta',
        name: '定制视频测试模型',
        unit_type: 'video',
        price_per_unit_cents: 80,
        description: '用于校验管理端创建定价矩阵、带点模型ID与别名',
        supportedResolutions: ['720p', '1080p'],
        defaultResolution: '720p',
        supportsAudio: true,
        apiAliases: ['Veo 3.2 - Beta'],
        pricingMatrix: { '720p': { audio: 80, silent: 50 }, '1080p': { audio: 110, silent: 75 } },
        quotaMultipliers: { '720p': 1, '1080p': 1.4 },
      },
    });
    assert.equal(customModel.status, 201);
    assert.deepEqual(customModel.json.model.apiAliases, ['Veo 3.2 - Beta']);
    assert.deepEqual(customModel.json.model.pricingMatrix['1080p'], { audio: 110, silent: 75 });
    assert.deepEqual(customModel.json.model.quotaMultipliers, { '720p': 1, '1080p': 1.4 });
  });

  it('线上 V3 生产数据库无损幂等升级 V4（6 旧 prism-* 迁至 10 真实模型、外键 0 异常、渠道模型清洗与精准自动绑定）', () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-v3-to-v4-'));
    const v3DbPath = path.join(migDir, 'live-v3.db');
    try {
      const now = new Date().toISOString();
      const prodOpts = {
        dbPath: v3DbPath,
        mediaDir: path.join(migDir, 'media'),
        nodeEnv: 'production',
        skipDotEnv: true,
        appMasterKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
        mediaSigningSecret: 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f',
        adminInitEmail: 'admin@example.com',
        adminInitPassword: 'ProdAdmin#Strong2026!',
      };

      // 先正常初始化再构造严格复现线上 VPS V3 数据库状态（含旧 prism-* 模型、引用旧模型的 jobs 与桶、含杂乱模型列表的 gpt 与 Gemini-Video 渠道）
      const prep = createApp(prodOpts);
      prep.db.exec('PRAGMA foreign_keys = OFF;');
      prep.db.exec('DELETE FROM models;');
      prep.db
        .prepare(
          `INSERT INTO upstream_channels (
            id, name, channel_type, protocol, base_url, auth_header, auth_prefix,
            api_key_encrypted, api_key_last4, discovered_models_json, cost_per_unit_cents, weight, timeout_ms, enabled, created_at, updated_at
          ) VALUES
            ('chn_live_gpt', 'gpt', 'image', 'openai_compatible', 'https://image-relay.example.test/v1',
             'Authorization', 'Bearer ', NULL, '1234', ?, 5, 100, 120000, 1, ?, ?),
            ('chn_live_gemvid', 'Gemini-Video', 'video', 'openai_compatible', 'https://video-relay.example.test/',
             'Authorization', 'Bearer ', NULL, '5678', ?, 20, 100, 120000, 1, ?, ?)`
        )
        .run(
          JSON.stringify([
            'auto',
            'research',
            'gpt-5.6',
            'gpt-6',
            'chatgpt_alpha',
            'gpt-image-2',
            'gpt-image-2.5',
            'gpt-image-2.5-flare',
            'gpt-image-2.5-sunburst',
            'gpt-image-2.6',
            'gpt-image-2.6-flare',
            'gpt-image-2.6-sunburst',
          ]),
          now,
          now,
          JSON.stringify([
            'Omni',
            'Nano Banana 2 Lite',
            'Nano Banana 2.1',
            'Nano Banana Pro',
            'Veo 3.1 - Lite',
            'Veo 3.1 - Fast',
            'Veo 3.1 - Quality',
          ]),
          now,
          now
        );

      // 写入旧版 6 款 prism-* 模型（其中 prism-vision-xl 绑定 gpt 且销量 88，prism-studio-pro 模拟曾误绑其他渠道，prism-motion-turbo 绑定 Gemini-Video 但 upstream_model_id 为空）
      const legacyModels = [
        ['prism-vision-xl', '棱镜视界 XL', 'image', 15, '["1024x1024","1536x1536","2048x2048"]', '1024x1024', 'chn_live_gpt', 'gpt-image-2', 88],
        ['prism-studio-pro', '棱镜影棚 Pro', 'image', 28, '["1024x1024","1536x1536","2048x2048"]', '1024x1024', 'chn_live_gemvid', null, 5],
        ['prism-arch-4k', '棱镜穹顶 4K', 'image', 48, '["1024x1024","1536x1536","2048x2048"]', '1536x1536', 'chn_live_gpt', null, 2],
        ['prism-motion-turbo', '棱镜流影 Lite', 'video', 60, '["720p","1080p"]', '720p', 'chn_live_gemvid', null, 11],
        ['prism-cinema-v2', '棱镜电影 Fast', 'video', 120, '["720p","1080p","4K"]', '1080p', 'chn_live_gemvid', null, 3],
        ['prism-director-4k', '棱镜导演 Standard', 'video', 450, '["720p","1080p","4K"]', '1080p', 'chn_live_gemvid', null, 1],
      ] as const;
      for (const [id, name, unit, price, resJson, defRes, chId, upId, sales] of legacyModels) {
        prep.db
          .prepare(
            `INSERT INTO models (
              id, name, unit_type, price_per_unit_cents, description, badge, avg_latency_sec,
              supported_resolutions_json, default_resolution, pricing_matrix_json, supports_audio,
              quota_multipliers_json, features_json, status, provider_type,
              channel_id, upstream_model_id, sales_count, sort_order, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'old desc', '', 3, ?, ?, '{}', 0, '{}', '[]', 'active', 'openai_compatible', ?, ?, ?, 10, ?, ?)`
          )
          .run(id, name, unit, price, resJson, defRes, chId, upId, sales, now, now);
      }

      // 写入引用旧 prism-vision-xl 的历史 job 与定向桶记录，验证外键零异常无损迁移
      prep.db
        .prepare(
          `INSERT INTO jobs (
            id, org_id, source, model_id, model_name, unit_type, status, progress, prompt,
            resolution, requested_quantity, actual_quantity, unit_adjusted_cents, discount_bps,
            estimated_cost_cents, actual_cost_cents, created_at
          ) VALUES ('job_legacy_fk', 'org_prismforge_admin', 'playground', 'prism-vision-xl', '棱镜视界 XL',
            'image', 'succeeded', 100, 'legacy fk prompt', '1024x1024', 1, 1, 15, 10000, 15, 15, ?)`
        )
        .run(now);
      prep.db
        .prepare(
          `INSERT INTO org_quota_buckets (
            id, org_id, bucket_key, unit_type, allowed_models_json, remaining, frozen, total_granted, updated_at
          ) VALUES ('bkt_legacy_01', 'org_prismforge_admin', 'image_lite', 'image', '["prism-vision-xl"]', 40, 0, 100, ?)`
        )
        .run(now);
      prep.db
        .prepare(
          `UPDATE store_products
           SET allowed_models_json = '["prism-vision-xl"]', sales_count = 12
           WHERE id = 'prod_img_100'`
        )
        .run();
      prep.db.exec('PRAGMA foreign_keys = ON;');
      prep.close();

      // 首次 V4 启动升级
      const boot1 = createApp(prodOpts);
      try {
        const fkCheck = boot1.db.prepare('PRAGMA foreign_key_check').all();
        assert.equal(fkCheck.length, 0, `迁移后 PRAGMA foreign_key_check 必须 0 异常，实际: ${JSON.stringify(fkCheck)}`);
        const integrity = queryOne<{ integrity_check: string }>(boot1.db, 'PRAGMA integrity_check');
        assert.equal(integrity?.integrity_check, 'ok');

        // 严格 10 款真实模型（7 GPT 生图 + 3 Veo 3.1 视频，0 旧 prism-*，0 Nano Banana）
        const allModels = boot1.db.prepare('SELECT * FROM models ORDER BY sort_order ASC').all() as Array<any>;
        assert.equal(allModels.length, 10);
        assert.equal(allModels.filter((m) => m.unit_type === 'image').length, 7);
        assert.equal(allModels.filter((m) => m.unit_type === 'video').length, 3);
        assert.equal(allModels.some((m) => m.id.startsWith('prism-') || m.id.includes('nano-banana')), false);

        // 全部 7 款 GPT 生图自动绑定 chn_live_gpt 且非空 upstream_model_id；3 款 Veo 绑定 chn_live_gemvid 且补全 Veo 3.1 - *
        for (const imgM of allModels.filter((m) => m.unit_type === 'image')) {
          assert.equal(imgM.channel_id, 'chn_live_gpt', `${imgM.id} 应绑定 gpt 渠道`);
          assert.equal(imgM.upstream_model_id, imgM.id);
        }
        const gpt2 = allModels.find((m) => m.id === 'gpt-image-2')!;
        assert.equal(gpt2.sales_count, 88, '必须完整继承原模型销量');

        const veoLite = allModels.find((m) => m.id === 'veo-3.1-lite')!;
        const veoFast = allModels.find((m) => m.id === 'veo-3.1-fast')!;
        const veoQual = allModels.find((m) => m.id === 'veo-3.1-quality')!;
        assert.equal(veoLite.channel_id, 'chn_live_gemvid');
        assert.equal(veoLite.upstream_model_id, 'Veo 3.1 - Lite');
        assert.equal(veoLite.billing_unit, 'per_video');
        assert.equal(veoLite.price_per_unit_cents, 10);
        assert.equal(veoLite.sales_count, 11);
        assert.equal(veoFast.channel_id, 'chn_live_gemvid');
        assert.equal(veoFast.upstream_model_id, 'Veo 3.1 - Fast');
        assert.equal(veoFast.billing_unit, 'per_video');
        assert.equal(veoFast.price_per_unit_cents, 20);
        assert.equal(veoQual.channel_id, 'chn_live_gemvid');
        assert.equal(veoQual.upstream_model_id, 'Veo 3.1 - Quality');
        assert.equal(veoQual.billing_unit, 'per_video');
        assert.equal(veoQual.price_per_unit_cents, 100);

        // 渠道 discovered_models_json 已按类型清洗且 Gemini-Video 保持 channel_type = 'video'
        const chGpt = queryOne<any>(boot1.db, "SELECT channel_type, discovered_models_json FROM upstream_channels WHERE id = 'chn_live_gpt'")!;
        assert.equal(chGpt.channel_type, 'image');
        const gptDisc = JSON.parse(chGpt.discovered_models_json) as string[];
        assert.equal(gptDisc.length, 7);
        assert.equal(gptDisc.includes('gpt-6') || gptDisc.includes('auto') || gptDisc.includes('research'), false);

        const chGem = queryOne<any>(boot1.db, "SELECT channel_type, discovered_models_json FROM upstream_channels WHERE id = 'chn_live_gemvid'")!;
        assert.equal(chGem.channel_type, 'video', 'Gemini-Video 必须保持纯 video 渠道类型');
        assert.deepEqual(JSON.parse(chGem.discovered_models_json), [
          'Omni',
          'Veo 3.1 - Lite',
          'Veo 3.1 - Fast',
          'Veo 3.1 - Quality',
        ]);

        // 历史 job 与既有桶已平滑升级至新模型 ID
        const migJob = queryOne<any>(boot1.db, "SELECT model_id FROM jobs WHERE id = 'job_legacy_fk'")!;
        assert.equal(migJob.model_id, 'gpt-image-2');
        const migBkt = queryOne<any>(boot1.db, "SELECT allowed_models_json FROM org_quota_buckets WHERE id = 'bkt_legacy_01'")!;
        assert.deepEqual(JSON.parse(migBkt.allowed_models_json), ['gpt-image-2']);

        // 9 款商品已升级绑定并保留销量
        const p100 = queryOne<any>(boot1.db, "SELECT * FROM store_products WHERE id = 'prod_img_100'")!;
        assert.equal(p100.price_cents, 1200);
        assert.equal(p100.quota_bucket, 'image_lite');
        assert.deepEqual(JSON.parse(p100.allowed_models_json), ['gpt-image-2']);
        assert.equal(p100.sales_count, 12, '必须 100% 保留商品历史销量');

        // 模拟站长在后台自定义修改了价格 -> 下次重启绝不能覆盖站长修改
        boot1.db.prepare("UPDATE models SET price_per_unit_cents = 19 WHERE id = 'gpt-image-2'").run();
        boot1.db.prepare("UPDATE store_products SET price_cents = 1350 WHERE id = 'prod_img_100'").run();
      } finally {
        boot1.close();
      }

      // 二次重启验证完全幂等
      const boot2 = createApp(prodOpts);
      try {
        const integrity = queryOne<{ integrity_check: string }>(boot2.db, 'PRAGMA integrity_check');
        assert.equal(integrity?.integrity_check, 'ok');
        assert.equal(boot2.db.prepare('PRAGMA foreign_key_check').all().length, 0);
        const m2 = queryOne<any>(boot2.db, "SELECT price_per_unit_cents, channel_id FROM models WHERE id = 'gpt-image-2'")!;
        assert.equal(m2.price_per_unit_cents, 19, '重启后不得覆盖站长自定义修改的模型价格');
        assert.equal(m2.channel_id, 'chn_live_gpt');
        const p1002 = queryOne<any>(boot2.db, "SELECT price_cents, sales_count FROM store_products WHERE id = 'prod_img_100'")!;
        assert.equal(p1002.price_cents, 1350, '重启后不得覆盖站长自定义修改的商品价格');
        assert.equal(p1002.sales_count, 12);
      } finally {
        boot2.close();
      }
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });
});
