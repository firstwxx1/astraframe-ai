import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { queryOne } from '../src/db/connection.js';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  validatePasswordStrength,
  verifyPassword,
} from '../src/security/crypto.js';
import { escapeCsvCell, redactSensitiveData, resolveSafeMediaPath } from '../src/security/sanitize.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import { generateTotpCode, generateTotpSecret, verifyTotpCode } from '../src/security/totp.js';
import {
  calculatePriceQuote,
  calculateVideoSettlementCents,
  ceilBps,
  type ModelRow,
} from '../src/services/billing.js';
import { generateBuiltinImages, generateBuiltinVideo } from '../src/services/mediaGenerator.js';

class TestSessionClient {
  public cookies = new Map<string, string>();
  public baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  private captureCookies(res: globalThis.Response): string[] {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const first = line.split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (v === '' || /Max-Age=0/i.test(line)) {
        this.cookies.delete(k);
      } else {
        this.cookies.set(k, v);
      }
    }
    return raw;
  }

  async request(
    method: string,
    urlPath: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
      skipCsrf?: boolean;
      rawCookie?: string;
    } = {}
  ): Promise<{ status: number; headers: Headers; setCookies: string[]; json: any; text: string }> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const cookieStr = options.rawCookie !== undefined ? options.rawCookie : this.cookieHeader();
    if (cookieStr) {
      headers.Cookie = cookieStr;
    }
    if (!options.skipCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
      const csrf = this.cookies.get('pf_csrf');
      if (csrf && !headers['X-CSRF-Token']) {
        headers['X-CSRF-Token'] = csrf;
      }
    }

    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(options.body);
    }

    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers,
      body: bodyStr,
      redirect: 'manual',
    });

    const setCookies = this.captureCookies(res);
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, setCookies, json, text };
  }
}

describe('棱镜工坊 PrismForge AI — 核心单元与安全集成测试', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-test-'));
    ctx = createApp({
      dbPath: path.join(tmpDir, 'test.db'),
      mediaDir: path.join(tmpDir, 'media'),
      nodeEnv: 'test',
      skipDotEnv: true,
      videoJobStepDelayMs: 60,
    });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Unable to bind test port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ==================== 1. 纯单元测试：计费、加密、TOTP、SSRF、脱敏、媒体 ====================

  it('精确整数「分」计费与视频按秒结算退差额公式无浮点误差', () => {
    assert.equal(ceilBps(25, 15000), 38); // 25 * 1.5 = 37.5 -> 38
    assert.equal(ceilBps(38, 8500), 33); // 38 * 0.85 = 32.3 -> 33
    assert.equal(ceilBps(12, 15000), 18); // 12 * 1.5 = 18

    const imgModel = {
      id: 'prism-studio-pro',
      name: '棱镜影棚 Pro',
      unit_type: 'image',
      price_per_unit_cents: 25,
      supported_resolutions_json: '["1024x1024","1536x1536","2048x2048"]',
    } as ModelRow;

    const q1 = calculatePriceQuote(imgModel, '1536x1536', 4, 10000);
    assert.equal(q1.unitAdjustedCents, 38);
    assert.equal(q1.totalCents, 152);

    const q2 = calculatePriceQuote(imgModel, '2048x2048', 3, 9000);
    // 25*2 = 50, *3 = 150, *0.9 = 135
    assert.equal(q2.totalCents, 135);

    const vidModel = {
      id: 'prism-director-4k',
      name: '棱镜导演 4K',
      unit_type: 'video',
      price_per_unit_cents: 240,
      supported_resolutions_json: '["720p","1080p","4K"]',
    } as ModelRow;

    const qv = calculatePriceQuote(vidModel, '4K', 8, 10000);
    // 240 * 2.5 = 600 cents/s * 8s = 4800 cents
    assert.equal(qv.unitAdjustedCents, 600);
    assert.equal(qv.totalCents, 4800);

    // 超过 8 秒封顶必须拒绝
    assert.throws(() => calculatePriceQuote(vidModel, '4K', 9, 10000), /2 到 8/);

    // 实际仅出片 5 秒 -> 退 1800 分
    const settle = calculateVideoSettlementCents(qv.unitAdjustedCents, 5, 10000, qv.totalCents);
    assert.equal(settle.actualCostCents, 3000);
    assert.equal(settle.refundCents, 1800);

    // ===== Google Flow 官方积分对齐校验 =====
    // 1. Omni 1.2 Flash（按秒：360p = 1 积分/秒，720p = 3 积分/秒；720p · 8s · x4 = 96 积分）
    const omniModel = {
      id: 'omni-1.2-flash',
      name: 'Omni 1.2 Flash',
      unit_type: 'video',
      billing_unit: 'per_second',
      price_per_unit_cents: 3,
      supported_resolutions_json: '["360p","720p"]',
      pricing_matrix_json: JSON.stringify({
        '360p': { audio: 1, silent: 1 },
        '720p': { audio: 3, silent: 3 },
      }),
      quota_multipliers_json: JSON.stringify({ '360p': 0.34, '720p': 1 }),
    } as ModelRow;

    const qOmni360 = calculatePriceQuote(omniModel, '360p', 8, 10000);
    assert.equal(qOmni360.billingUnit, 'per_second');
    assert.equal(qOmni360.unitAdjustedCents, 1);
    assert.equal(qOmni360.totalCents, 8);

    const qOmni720 = calculatePriceQuote(omniModel, '720p', 8, 10000);
    assert.equal(qOmni720.billingUnit, 'per_second');
    assert.equal(qOmni720.unitAdjustedCents, 3);
    assert.equal(qOmni720.totalCents, 24);
    assert.equal(qOmni720.totalCents * 4, 96);

    // 2. Veo 3.1 Lite（按条固定 10 积分，与 2~8 秒时长无关；成功按条结清 0 退款，失败全额退 10 积分）
    const veoLiteModel = {
      id: 'veo-3.1-lite',
      name: 'Veo 3.1 Lite',
      unit_type: 'video',
      billing_unit: 'per_video',
      price_per_unit_cents: 10,
      supported_resolutions_json: '["720p","1080p"]',
      pricing_matrix_json: JSON.stringify({
        '720p': { audio: 10, silent: 10 },
        '1080p': { audio: 10, silent: 10 },
      }),
      quota_multipliers_json: JSON.stringify({ '720p': 1, '1080p': 1.5 }),
    } as ModelRow;

    for (const dur of [2, 5, 8]) {
      for (const res of ['720p', '1080p']) {
        const ql = calculatePriceQuote(veoLiteModel, res, dur, 10000);
        assert.equal(ql.billingUnit, 'per_video');
        assert.equal(ql.unitAdjustedCents, 10);
        assert.equal(ql.totalCents, 10);
      }
    }
    assert.deepEqual(calculateVideoSettlementCents(10, 5, 10000, 10, 'per_video'), {
      actualCostCents: 10,
      refundCents: 0,
    });
    assert.deepEqual(calculateVideoSettlementCents(10, 3, 10000, 10, 'per_video'), {
      actualCostCents: 10,
      refundCents: 0,
    });
    assert.deepEqual(calculateVideoSettlementCents(10, 0, 10000, 10, 'per_video'), {
      actualCostCents: 0,
      refundCents: 10,
    });

    // 3. Veo 3.1 Fast（按条固定 20 积分）与 Veo 3.1 Quality（按条固定 100 积分）
    const veoFastModel = {
      id: 'veo-3.1-fast',
      name: 'Veo 3.1 Fast',
      unit_type: 'video',
      billing_unit: 'per_video',
      price_per_unit_cents: 20,
      supported_resolutions_json: '["720p","1080p","4K"]',
      pricing_matrix_json: JSON.stringify({
        '720p': { audio: 20, silent: 20 },
        '1080p': { audio: 20, silent: 20 },
        '4K': { audio: 20, silent: 20 },
      }),
    } as ModelRow;
    assert.equal(calculatePriceQuote(veoFastModel, '720p', 2, 10000).totalCents, 20);
    assert.equal(calculatePriceQuote(veoFastModel, '4K', 8, 10000).totalCents, 20);

    const veoQualModel = {
      id: 'veo-3.1-quality',
      name: 'Veo 3.1 Quality',
      unit_type: 'video',
      billing_unit: 'per_video',
      price_per_unit_cents: 100,
      supported_resolutions_json: '["720p","1080p","4K"]',
      pricing_matrix_json: JSON.stringify({
        '720p': { audio: 100, silent: 100 },
        '1080p': { audio: 100, silent: 100 },
        '4K': { audio: 100, silent: 100 },
      }),
    } as ModelRow;
    assert.equal(calculatePriceQuote(veoQualModel, '720p', 2, 10000).totalCents, 100);
    assert.equal(calculatePriceQuote(veoQualModel, '4K', 8, 10000).totalCents, 100);
  });

  it('密码强度校验、scrypt 哈希、AES-256-GCM 加密与 RFC 6238 TOTP 校验', () => {
    assert.equal(validatePasswordStrength('short1!A').valid, false);
    assert.equal(validatePasswordStrength('alllowercase123!').valid, false);
    assert.equal(validatePasswordStrength('NoDigitsHere!@#').valid, false);
    assert.equal(validatePasswordStrength('NoSpecialChar123').valid, false);
    assert.equal(validatePasswordStrength('Strong#Pass2026!').valid, true);

    const hash = hashPassword('Strong#Pass2026!');
    assert.equal(verifyPassword('Strong#Pass2026!', hash), true);
    assert.equal(verifyPassword('Wrong#Pass2026!', hash), false);
    assert.equal(verifyPassword('anything', null), false);

    const enc = encryptSecret('sk-upstream-secret-value', ctx.config.appMasterKey);
    assert.notEqual(enc.includes('sk-upstream'), true);
    assert.equal(decryptSecret(enc, ctx.config.appMasterKey), 'sk-upstream-secret-value');

    const totpSecret = generateTotpSecret();
    const now = Date.now();
    const code = generateTotpCode(totpSecret, now);
    assert.match(code, /^\d{6}$/);
    assert.equal(verifyTotpCode(totpSecret, code, now), true);
    assert.equal(verifyTotpCode(totpSecret, '000000', now), code === '000000');
  });

  it('SSRF 防护拦截所有私网、环回、云元数据与非法协议，媒体路径遍历与审计脱敏生效', async () => {
    const blockedUrls = [
      'http://127.0.0.1:4000/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://172.16.0.5/internal',
      'http://192.168.1.100/admin',
      'http://0.0.0.0:4000/',
      'http://localhost:4000/',
      'http://[::1]:4000/',
      'http://[::ffff:127.0.0.1]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://2130706433/',
      'file:///etc/passwd',
      'gopher://127.0.0.1:6379/',
      'http://user:pass@1.1.1.1/hook',
    ];
    for (const u of blockedUrls) {
      const check = await validateOutboundUrl(u);
      assert.equal(check.allowed, false, `预期被 SSRF 拦截但放行了: ${u}`);
    }

    const okPublic = await validateOutboundUrl('https://1.1.1.1/webhook');
    assert.equal(okPublic.allowed, true);

    // 路径遍历拦截
    assert.equal(resolveSafeMediaPath(ctx.config.mediaDir, '..', 'package.json'), null);
    assert.equal(resolveSafeMediaPath(ctx.config.mediaDir, 'job_1234', '../../package.json'), null);
    assert.equal(resolveSafeMediaPath(ctx.config.mediaDir, 'job_1234', 'evil.js'), null);
    assert.ok(resolveSafeMediaPath(ctx.config.mediaDir, 'job_1234', 'image_1.png'));

    // 审计脱敏与 CSV 公式注入防护
    const redacted = redactSensitiveData({
      password: 'Admin#Password2026!',
      plain_key: 'pf_live_abcdef0123456789abcdef0123456789',
      nested: { token: 'secret-tok', ok: 'visible' },
    }) as Record<string, any>;
    assert.equal(redacted.password, '[REDACTED]');
    assert.equal(redacted.plain_key, '[REDACTED]');
    assert.equal(redacted.nested.token, '[REDACTED]');
    assert.equal(redacted.nested.ok, 'visible');

    assert.equal(escapeCsvCell('=CMD|"/C calc"!A0'), '"\'=CMD|""/C calc""!A0"');
    assert.equal(escapeCsvCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");
  });

  it('内置引擎可真实生成有效 PNG 图像与标准 H.264 MP4 视频文件', () => {
    const imgs = generateBuiltinImages({
      mediaDir: ctx.config.mediaDir,
      jobId: 'job_unit_media_img',
      prompt: '未来主义琥珀金建筑摄影',
      style: 'studio',
      resolution: '1024x1024',
      count: 1,
    });
    const pngBytes = fs.readFileSync(path.join(ctx.config.mediaDir, 'job_unit_media_img', imgs[0].filename));
    assert.deepEqual(pngBytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const vid = generateBuiltinVideo({
      mediaDir: ctx.config.mediaDir,
      jobId: 'job_unit_media_vid',
      prompt: '霓虹雨夜赛博都市',
      style: 'cinematic',
      resolution: '720p',
      durationSeconds: 3,
    });
    const mp4Bytes = fs.readFileSync(path.join(ctx.config.mediaDir, 'job_unit_media_vid', vid.videoFilename));
    assert.equal(mp4Bytes.subarray(4, 8).toString('ascii'), 'ftyp');
    assert.ok(mp4Bytes.includes(Buffer.from('moov', 'ascii')));
    assert.ok(mp4Bytes.includes(Buffer.from('avcC', 'ascii')));
    assert.ok(mp4Bytes.includes(Buffer.from('mdat', 'ascii')));
  });

  // ==================== 2. HTTP 集成测试：安全响应头、种子数据、认证与 2FA ====================

  it('安全响应头完整、无 X-Powered-By、公共接口与演示种子数据账本严格平账', async () => {
    const client = new TestSessionClient(baseUrl);
    const health = await client.request('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-powered-by'), null);
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(health.headers.get('content-security-policy')?.includes("script-src 'self'"));
    assert.equal(health.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    const notFound = await client.request('GET', '/api/does-not-exist');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json?.error?.code, 'NOT_FOUND');

    const models = await client.request('GET', '/api/public/models');
    assert.equal(models.status, 200);
    assert.equal(models.json.models.length, 10);

    const pubCfg = await client.request('GET', '/api/public/config');
    assert.equal(pubCfg.status, 200);
    assert.equal(pubCfg.json.siteName, '星映工坊 AstraFrame AI');
    assert.equal(pubCfg.json.allowDemoAccounts, true);
    assert.equal(pubCfg.json.allowSandboxPay, true);
    assert.equal(pubCfg.json.mode, 'test');

    const pkgs = await client.request('GET', '/api/public/packages');
    assert.equal(pkgs.status, 200);
    assert.equal(pkgs.json.packages.length, 4);

    // 验证演示机构余额与账本严格平账
    const demoSum = queryOne<{ avail: number; frz: number }>(
      ctx.db,
      `SELECT SUM(amount_cents) AS avail, SUM(frozen_delta_cents) AS frz
       FROM ledger_entries WHERE org_id = 'org_stellar_media'`
    );
    assert.equal(demoSum?.avail, 50000);
    assert.equal(demoSum?.frz, 0);
  });

  it('认证纵深安全：弱密码拦截、Cookie 属性、CSRF 校验、爆破锁定、改密吊销旧会话与 TOTP 2FA', async () => {
    const c = new TestSessionClient(baseUrl);

    // 弱密码拒绝
    const weakReg = await c.request('POST', '/api/auth/register', {
      body: { email: 'weak@example.com', password: 'password123', name: 'Weak', org_name: '测试机构' },
    });
    assert.equal(weakReg.status, 400);
    assert.equal(weakReg.json.error.code, 'WEAK_PASSWORD');

    // 正常注册
    const reg = await c.request('POST', '/api/auth/register', {
      body: {
        email: 'sec-alpha@example.com',
        password: 'Alpha#Secure2026!',
        name: 'Alpha 负责人',
        org_name: '阿尔法视觉实验室',
      },
    });
    assert.equal(reg.status, 201);
    const sessionCookieLine = reg.setCookies.find((s) => s.startsWith('pf_session='));
    assert.ok(sessionCookieLine, '必须设置 pf_session Cookie');
    assert.match(sessionCookieLine!, /HttpOnly/i);
    assert.match(sessionCookieLine!, /SameSite=Lax/i);

    const oldSessionCookie = `pf_session=${c.cookies.get('pf_session')}`;

    // 未携带 CSRF Token 的会话态写操作必须返回 403
    const noCsrf = await c.request('POST', '/api/console/keys', {
      body: { name: 'should-fail' },
      skipCsrf: true,
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.error.code, 'CSRF_INVALID');

    // 伪造 CSRF Token 必须返回 403
    const badCsrf = await c.request('POST', '/api/console/keys', {
      body: { name: 'should-fail' },
      headers: { 'X-CSRF-Token': '0'.repeat(64) },
    });
    assert.equal(badCsrf.status, 403);

    // /api/v1/* 仅带 Cookie 无 Bearer Key 必须拒绝（401）
    const cookieOnV1 = await c.request('GET', '/api/v1/account/balance');
    assert.equal(cookieOnV1.status, 401);
    assert.equal(cookieOnV1.json.error.code, 'API_KEY_REQUIRED');

    // 修改密码后旧 Session Cookie 必须立即失效（401）
    const chg = await c.request('POST', '/api/auth/change-password', {
      body: {
        current_password: 'Alpha#Secure2026!',
        new_password: 'Alpha#NewPass2026!',
      },
    });
    assert.equal(chg.status, 200);

    const oldSessionCheck = await c.request('GET', '/api/auth/me', { rawCookie: oldSessionCookie });
    assert.equal(oldSessionCheck.status, 401);
    const newSessionCheck = await c.request('GET', '/api/auth/me');
    assert.equal(newSessionCheck.status, 200);

    // TOTP 2FA 绑定与登录完整校验
    const setup2fa = await c.request('POST', '/api/auth/2fa/setup', { body: {} });
    assert.equal(setup2fa.status, 200);
    assert.ok(setup2fa.json.secret);
    assert.ok(setup2fa.json.otpauth_url.startsWith('otpauth://totp/'));

    const validTotp = generateTotpCode(setup2fa.json.secret);
    const verify2fa = await c.request('POST', '/api/auth/2fa/verify', { body: { code: validTotp } });
    assert.equal(verify2fa.status, 200);
    assert.equal(verify2fa.json.totp_enabled, true);

    // 退出登录 -> 旧会话失效
    const preLogoutCookie = `pf_session=${c.cookies.get('pf_session')}`;
    const logout = await c.request('POST', '/api/auth/logout', { body: {} });
    assert.equal(logout.status, 200);
    const afterLogout = await c.request('GET', '/api/auth/me', { rawCookie: preLogoutCookie });
    assert.equal(afterLogout.status, 401);

    // 2FA 登录拦截：无动态码 -> 401 TOTP_REQUIRED
    const loginNoCode = await c.request('POST', '/api/auth/login', {
      body: { email: 'sec-alpha@example.com', password: 'Alpha#NewPass2026!' },
    });
    assert.equal(loginNoCode.status, 401);
    assert.equal(loginNoCode.json.requires_2fa, true);

    // 2FA 错误动态码拦截
    const wrongCode = validTotp === '123456' ? '654321' : '123456';
    const loginBadCode = await c.request('POST', '/api/auth/login', {
      body: { email: 'sec-alpha@example.com', password: 'Alpha#NewPass2026!', totp_code: wrongCode },
    });
    assert.equal(loginBadCode.status, 401);
    assert.equal(loginBadCode.json.error.code, 'INVALID_TOTP_CODE');

    // 2FA 正确动态码放行
    const loginGoodCode = await c.request('POST', '/api/auth/login', {
      body: {
        email: 'sec-alpha@example.com',
        password: 'Alpha#NewPass2026!',
        totp_code: generateTotpCode(setup2fa.json.secret),
      },
    });
    assert.equal(loginGoodCode.status, 200);

    // 密码爆破锁定测试（独立账号触发 429）
    const bruteClient = new TestSessionClient(baseUrl);
    await bruteClient.request('POST', '/api/auth/register', {
      body: {
        email: 'brute-target@example.com',
        password: 'Brute#Target2026!',
        name: 'Target',
        org_name: '爆破测试机构',
      },
    });
    let lockedStatus = 0;
    for (let i = 0; i < 6; i++) {
      const attempt = await bruteClient.request('POST', '/api/auth/login', {
        body: { email: 'brute-target@example.com', password: 'Wrong#Password999!' },
      });
      lockedStatus = attempt.status;
      if (lockedStatus === 429) break;
    }
    assert.equal(lockedStatus, 429, '连续密码错误必须触发 429 防爆破锁定');
  });

  // ==================== 3. IDOR/BOLA 水平越权、BFLA 垂直越权、SSRF 与路径遍历 ====================

  it('水平越权(IDOR)、垂直越权(BFLA)、SSRF 与路径遍历全量阻断', async () => {
    const orgA = new TestSessionClient(baseUrl);
    const orgB = new TestSessionClient(baseUrl);

    await orgA.request('POST', '/api/auth/register', {
      body: { email: 'orga@example.com', password: 'OrgA#Secure2026!', name: 'A', org_name: '机构A' },
    });
    await orgB.request('POST', '/api/auth/register', {
      body: { email: 'orgb@example.com', password: 'OrgB#Secure2026!', name: 'B', org_name: '机构B' },
    });

    // Org A 创建 Key、Webhook、订单
    const keyA = await orgA.request('POST', '/api/console/keys', { body: { name: 'Key A' } });
    assert.equal(keyA.status, 201);
    const hookA = await orgA.request('POST', '/api/console/webhooks', {
      body: { url: 'https://1.1.1.1/hook-a', events: ['job.succeeded'] },
    });
    assert.equal(hookA.status, 201);
    const orderA = await orgA.request('POST', '/api/billing/orders', {
      body: { package_id: 'pkg-starter', payment_method: 'sandbox' },
    });
    assert.equal(orderA.status, 201);

    // Org B 尝试跨租户访问/修改/删除 Org A 的全部资源 -> 全部 404/403
    assert.equal(
      (await orgB.request('PATCH', `/api/console/keys/${keyA.json.api_key.id}`, { body: { name: 'Hacked' } })).status,
      404
    );
    assert.equal((await orgB.request('DELETE', `/api/console/keys/${keyA.json.api_key.id}`)).status, 404);
    assert.equal((await orgB.request('DELETE', `/api/console/webhooks/${hookA.json.webhook.id}`)).status, 404);
    assert.equal(
      (
        await orgB.request('POST', `/api/billing/orders/${orderA.json.order.id}/sandbox-pay`, {
          body: orderA.json.sandbox_payment,
        })
      ).status,
      404
    );
    assert.equal((await orgB.request('GET', '/api/console/jobs/job_seed_img_01')).status, 404);
    assert.equal((await orgB.request('GET', '/api/media/job_seed_img_01/image_1.png')).status, 403);

    // 垂直越权：普通机构访问管理员接口必须返回 403
    assert.equal((await orgB.request('GET', '/api/admin/overview')).status, 403);
    assert.equal((await orgB.request('GET', '/api/admin/orgs')).status, 403);
    assert.equal((await orgB.request('GET', '/api/admin/audit-logs')).status, 403);
    assert.equal(
      (
        await orgB.request('POST', '/api/admin/codes/batch', {
          body: { count: 1, value_cents: 1000 },
        })
      ).status,
      403
    );

    // SSRF 攻击阻断
    for (const evilUrl of [
      'http://127.0.0.1:4000/api/health',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.1/admin',
      'http://localhost:4000',
      'http://[::1]:4000',
      'file:///etc/passwd',
    ]) {
      const r = await orgB.request('POST', '/api/console/webhooks', {
        body: { url: evilUrl, events: ['job.succeeded'] },
      });
      assert.equal(r.status, 400, `SSRF 地址应当返回 400: ${evilUrl}`);
      assert.equal(r.json.error.code, 'SSRF_BLOCKED');
    }

    // 路径遍历阻断
    const trav1 = await orgB.request('GET', '/api/media/job_seed_img_01/..%2f..%2fpackage.json');
    assert.equal(trav1.status, 400);
    const trav2 = await orgB.request('GET', '/api/media/..%2f..%2f/package.json');
    assert.equal(trav2.status, 400);
  });

  // ==================== 4. 高并发防双花、幂等重放、兑换码并发抢兑、视频按秒结算与 Key 边界 ====================

  it('高并发防双花压测（15 并发仅成功 1 次）、幂等重放、视频冻结结算平账与兑换码并发抢兑', async () => {
    const admin = new TestSessionClient(baseUrl);
    const adminLogin = await admin.request('POST', '/api/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(adminLogin.status, 200);

    // 注册独立压测机构并精准调账至 15 分（仅够 1 次 prism-vision-xl 1024x1024 n=1）
    const stressOrg = new TestSessionClient(baseUrl);
    const regStress = await stressOrg.request('POST', '/api/auth/register', {
      body: {
        email: 'stress@example.com',
        password: 'Stress#Test2026!',
        name: '压测账号',
        org_name: '高并发压测机构',
      },
    });
    assert.equal(regStress.status, 201);
    const stressOrgId = regStress.json.organization.id as string;

    const adj15 = await admin.request('POST', `/api/admin/orgs/${stressOrgId}/adjust-balance`, {
      body: { amount_cents: 15, reason: '防双花压测精准余额 15 分' },
    });
    assert.equal(adj15.status, 200);
    assert.equal(adj15.json.organization.balance_cents, 15);

    const keyRes = await stressOrg.request('POST', '/api/console/keys', {
      body: { name: 'Stress Key', rate_limit_rpm: 200 },
    });
    assert.equal(keyRes.status, 201);
    const apiKey = keyRes.json.plain_key as string;

    // 15 并发双花攻击
    const raceResponses = await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        fetch(`${baseUrl}/api/v1/images/generations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: 'prism-vision-xl',
            prompt: `高并发双花测试 #${idx}`,
            resolution: '1024x1024',
            n: 1,
          }),
        })
      )
    );
    const statuses = raceResponses.map((r) => r.status);
    const succeededCount = statuses.filter((s) => s === 200).length;
    const insufficientCount = statuses.filter((s) => s === 402).length;
    assert.equal(succeededCount, 1, `15 并发必须且只能成功 1 次，实际状态分布: ${statuses.join(',')}`);
    assert.equal(insufficientCount, 14);

    const balAfterRace = await fetch(`${baseUrl}/api/v1/account/balance`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json() as Promise<any>);
    assert.equal(balAfterRace.balance_cents, 0);

    // 客户端篡改价格与非法数量拦截
    const tamperRes = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'prism-vision-xl', prompt: 'tamper', n: 1, price_cents: 0 }),
    });
    assert.equal(tamperRes.status, 400);

    const negQty = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'prism-vision-xl', prompt: 'neg', n: -2 }),
    });
    assert.equal(negQty.status, 400);

    const floatQty = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'prism-vision-xl', prompt: 'float', n: 1.5 }),
    });
    assert.equal(floatQty.status, 400);

    // 批量创建 1 张 2000 分兑换码，并发 10 次抢兑，仅成功 1 次
    const batchCode = await admin.request('POST', '/api/admin/codes/batch', {
      body: { count: 1, value_cents: 2000, prefix: 'RACE' },
    });
    assert.equal(batchCode.status, 201);
    const raceCode = batchCode.json.codes[0].code as string;

    const redeemRace = await Promise.all(
      Array.from({ length: 10 }, () =>
        stressOrg.request('POST', '/api/billing/redeem', { body: { code: raceCode } })
      )
    );
    assert.equal(redeemRace.filter((r) => r.status === 200).length, 1);
    assert.equal(redeemRace.filter((r) => r.status === 409).length, 9);

    // 此时余额应严格为 2000 分
    const balAfterRedeem = await stressOrg.request('GET', '/api/billing/summary');
    assert.equal(balAfterRedeem.json.balance_cents, 2000);

    // 并发 Idempotency-Key 防重放测试（8 并发携带相同 Key 只扣一次 42*4 = 168 分）
    const idemKey = 'idem-concurrent-img-test-001';
    const idemRace = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${baseUrl}/api/v1/images/generations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'Idempotency-Key': idemKey,
          },
          body: JSON.stringify({
            model: 'prism-studio-pro',
            prompt: '幂等并发测试场景',
            resolution: '1536x1536',
            n: 4,
          }),
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }))
      )
    );
    assert.ok(idemRace.every((r) => r.status === 200));
    const uniqueJobIds = new Set(idemRace.map((r) => r.json.job_id));
    assert.equal(uniqueJobIds.size, 1, '相同 Idempotency-Key 并发调用必须返回同一个 job_id');
    assert.equal(idemRace[0].json.cost_cents, 168);

    const balAfterIdem = await stressOrg.request('GET', '/api/billing/summary');
    assert.equal(balAfterIdem.json.balance_cents, 2000 - 168);

    // 同 Key 不同参数 -> 409 IDEMPOTENCY_CONFLICT
    const idemConflict = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({
        model: 'prism-studio-pro',
        prompt: '被篡改的不同提示词',
        resolution: '1536x1536',
        n: 4,
      }),
    });
    assert.equal(idemConflict.status, 409);

    // 视频按条冻结与异步精确结算（prism-motion-turbo -> veo-3.1-lite 按条固定 10 积分）
    const vidCreate = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'prism-motion-turbo',
        prompt: '星际穿越琥珀光影',
        resolution: '1080p',
        duration_seconds: 5,
      }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(vidCreate.status, 202);
    assert.equal(vidCreate.json.frozen_cents, 10);

    // 轮询直到视频任务完成
    let task: any = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 80));
      const poll = await fetch(`${baseUrl}/api/v1/videos/tasks/${vidCreate.json.task_id}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      }).then((r) => r.json() as Promise<any>);
      task = poll;
      if (poll.status === 'succeeded' || poll.status === 'failed') break;
    }
    assert.equal(task?.status, 'succeeded');
    assert.equal(task?.actual_duration_seconds, 5);
    assert.equal(task?.actual_cost_cents, 10);
    assert.equal(task?.refunded_cents, 0);
    assert.ok(task?.video_url);

    // 验证视频流下载与 Range 206 支持
    const rangeResp = await fetch(`${baseUrl}${task.video_url}`, {
      headers: { Range: 'bytes=0-127' },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('content-type'), 'video/mp4');

    // 验证账本总余额与机构余额严格平账
    const finalSummary = await stressOrg.request('GET', '/api/billing/summary');
    assert.equal(finalSummary.json.balance_cents, 2000 - 168 - 10);
    assert.equal(finalSummary.json.frozen_cents, 0);

    const ledgerCheck = queryOne<{ avail: number; frz: number }>(
      ctx.db,
      'SELECT SUM(amount_cents) AS avail, SUM(frozen_delta_cents) AS frz FROM ledger_entries WHERE org_id = ?',
      stressOrgId
    );
    assert.equal(ledgerCheck?.avail, finalSummary.json.balance_cents);
    assert.equal(ledgerCheck?.frz, 0);
  });

  it('API Key 安全边界（Scope/月限额/IP白名单/吊销）与沙箱支付 HMAC 验签幂等与 CSV 导出', async () => {
    const org = new TestSessionClient(baseUrl);
    await org.request('POST', '/api/auth/register', {
      body: {
        email: 'keyguard@example.com',
        password: 'KeyGuard#2026!',
        name: 'KeyGuard',
        org_name: '密钥边界测试机构',
      },
    });

    // 沙箱充值：错误签名拒绝，正确签名入账且二次重放幂等不重复入账
    const ord = await org.request('POST', '/api/billing/orders', {
      body: { package_id: 'pkg-starter', payment_method: 'sandbox' },
    });
    assert.equal(ord.status, 201);

    const badPay = await org.request('POST', `/api/billing/orders/${ord.json.order.id}/sandbox-pay`, {
      body: { signature: 'f'.repeat(64), timestamp: ord.json.sandbox_payment.timestamp },
    });
    assert.equal(badPay.status, 400);

    const goodPay1 = await org.request('POST', `/api/billing/orders/${ord.json.order.id}/sandbox-pay`, {
      body: ord.json.sandbox_payment,
    });
    assert.equal(goodPay1.status, 200);
    assert.equal(goodPay1.json.balance_cents, 10000);
    assert.equal(goodPay1.json.already_paid, false);

    const goodPay2 = await org.request('POST', `/api/billing/orders/${ord.json.order.id}/sandbox-pay`, {
      body: ord.json.sandbox_payment,
    });
    assert.equal(goodPay2.status, 200);
    assert.equal(goodPay2.json.already_paid, true);
    assert.equal(goodPay2.json.balance_cents, 10000);

    // 仅含 billing:read 的 Key 不可调生图
    const readOnlyKey = await org.request('POST', '/api/console/keys', {
      body: { name: 'ReadOnly', scopes: ['billing:read'] },
    });
    const balOk = await fetch(`${baseUrl}/api/v1/account/balance`, {
      headers: { Authorization: `Bearer ${readOnlyKey.json.plain_key}` },
    });
    assert.equal(balOk.status, 200);

    const imgDenied = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${readOnlyKey.json.plain_key}`,
      },
      body: JSON.stringify({ model: 'prism-vision-xl', prompt: 'scope test', n: 1 }),
    });
    assert.equal(imgDenied.status, 403);

    // 单 Key 月消费上限（15 分）：第 1 次成功，第 2 次返回 403
    const cappedKey = await org.request('POST', '/api/console/keys', {
      body: { name: 'Capped', scopes: ['images:generate'], monthly_limit_cents: 15 },
    });
    const cap1 = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cappedKey.json.plain_key}` },
      body: JSON.stringify({ model: 'prism-vision-xl', prompt: 'cap 1', n: 1 }),
    });
    assert.equal(cap1.status, 200);

    const cap2 = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cappedKey.json.plain_key}` },
      body: JSON.stringify({ model: 'prism-vision-xl', prompt: 'cap 2', n: 1 }),
    });
    assert.equal(cap2.status, 403);

    // IP 白名单拦截
    const ipKey = await org.request('POST', '/api/console/keys', {
      body: { name: 'IP Restricted', scopes: ['billing:read'], allowed_ips: ['203.0.113.99'] },
    });
    const ipDenied = await fetch(`${baseUrl}/api/v1/account/balance`, {
      headers: { Authorization: `Bearer ${ipKey.json.plain_key}` },
    });
    assert.equal(ipDenied.status, 403);

    // 吊销后立即失效
    const delKey = await org.request('DELETE', `/api/console/keys/${readOnlyKey.json.api_key.id}`);
    assert.equal(delKey.status, 200);
    const afterRevoke = await fetch(`${baseUrl}/api/v1/account/balance`, {
      headers: { Authorization: `Bearer ${readOnlyKey.json.plain_key}` },
    });
    assert.equal(afterRevoke.status, 401);

    // CSV 对账单导出（验证原始字节含 UTF-8 BOM: EF BB BF）
    const csvResp = await fetch(`${baseUrl}/api/billing/ledger/export`, {
      headers: { Cookie: `pf_session=${org.cookies.get('pf_session')}` },
    });
    assert.equal(csvResp.status, 200);
    assert.ok(csvResp.headers.get('content-type')?.includes('text/csv'));
    const csvBytes = new Uint8Array(await csvResp.arrayBuffer());
    assert.deepEqual(Array.from(csvBytes.subarray(0, 3)), [0xef, 0xbb, 0xbf]);
    assert.ok(Buffer.from(csvBytes.subarray(3)).toString('utf8').includes('流水号'));
  });

  it('控制台 Playground 生图/生视频、管理员审批对公转账与模型上下游 SSRF 校验', async () => {
    const demo = new TestSessionClient(baseUrl);
    const demoLogin = await demo.request('POST', '/api/auth/login', {
      body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' },
    });
    assert.equal(demoLogin.status, 200);
    assert.equal(demoLogin.json.organization.balance_cents, 50000);

    // 控制台总览 KPI 与近 14 天趋势
    const overview = await demo.request('GET', '/api/console/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.json.daily_series.length, 14);
    assert.equal(overview.json.kpis.balance_cents, 50000);

    // Playground 图像生成（prism-vision-xl 1024x1024 n=2 -> 30 分）
    const pgImg = await demo.request('POST', '/api/console/playground/image', {
      body: {
        model_id: 'prism-vision-xl',
        prompt: '暗曜石奢华概念车广告大片，琥珀金轮廓灯',
        resolution: '1024x1024',
        n: 2,
      },
    });
    assert.equal(pgImg.status, 201);
    assert.equal(pgImg.json.job.actual_cost_cents, 30);
    assert.equal(pgImg.json.balance_cents, 49970);
    assert.equal(pgImg.json.job.outputs.length, 2);

    // 用机构会话 Cookie 直接访问生成的 PNG 图片
    const imgFileResp = await fetch(`${baseUrl}${pgImg.json.job.outputs[0].url}`);
    assert.equal(imgFileResp.status, 200);
    assert.equal(imgFileResp.headers.get('content-type'), 'image/png');

    // 企业对公银行转账订单 + 管理员审批入账 + 防重复审批
    const bankOrd = await demo.request('POST', '/api/billing/orders', {
      body: {
        package_id: 'pkg-growth',
        payment_method: 'bank_transfer',
        bank_reference: 'ICBC-20261204-778899',
        note: '测试对公打款',
      },
    });
    assert.equal(bankOrd.status, 201);
    assert.equal(bankOrd.json.order.status, 'pending');

    const admin = new TestSessionClient(baseUrl);
    await admin.request('POST', '/api/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });

    const approve1 = await admin.request('POST', `/api/admin/orders/${bankOrd.json.order.id}/approve`, {
      body: { review_note: '核对回单无误' },
    });
    assert.equal(approve1.status, 200);
    assert.equal(approve1.json.balance_after_cents, 49970 + 55000);

    // 重复审批必须返回 409
    const approve2 = await admin.request('POST', `/api/admin/orders/${bankOrd.json.order.id}/approve`, {
      body: { review_note: '重复审批' },
    });
    assert.equal(approve2.status, 409);

    // 管理后台配置模型上游地址触发 SSRF 拦截
    const badUpstream = await admin.request('PATCH', '/api/admin/models/prism-vision-xl', {
      body: { provider_type: 'custom_http', upstream_url: 'http://127.0.0.1:8080/internal' },
    });
    assert.equal(badUpstream.status, 400);
    assert.equal(badUpstream.json.error.code, 'SSRF_BLOCKED');

    // 配置合法加密上游 Key 永不明文回显
    const okUpstream = await admin.request('PATCH', '/api/admin/models/prism-vision-xl', {
      body: { upstream_api_key: 'sk-secret-provider-key-999' },
    });
    assert.equal(okUpstream.status, 200);
    assert.equal(okUpstream.json.model.has_upstream_api_key, true);
    assert.equal(JSON.stringify(okUpstream.json).includes('sk-secret-provider-key-999'), false);
  });

  it('生产模式严格锁死：缺强密钥/初始管理员 fail-fast、零演示账号与兑换码、沙箱支付 403、Secure Cookie 与 1 跳反代防 XFF 伪造', async () => {
    const prodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-prod-test-'));
    const strongMaster = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const strongMedia = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f';

    try {
      // 1. 生产模式缺少 APP_MASTER_KEY -> fail-fast 报错
      assert.throws(
        () =>
          createApp({
            dbPath: path.join(prodDir, 'fail1.db'),
            mediaDir: path.join(prodDir, 'media1'),
            nodeEnv: 'production',
            skipDotEnv: true,
            appMasterKey: '',
            mediaSigningSecret: strongMedia,
            adminInitEmail: 'admin@example.com',
            adminInitPassword: 'ProdAdmin#Strong2026!',
          }),
        /APP_MASTER_KEY/
      );

      // 2. 生产模式缺少 MEDIA_SIGNING_SECRET -> fail-fast 报错
      assert.throws(
        () =>
          createApp({
            dbPath: path.join(prodDir, 'fail2.db'),
            mediaDir: path.join(prodDir, 'media2'),
            nodeEnv: 'production',
            skipDotEnv: true,
            appMasterKey: strongMaster,
            mediaSigningSecret: 'short',
            adminInitEmail: 'admin@example.com',
            adminInitPassword: 'ProdAdmin#Strong2026!',
          }),
        /MEDIA_SIGNING_SECRET/
      );

      // 3. 生产模式空库缺少 ADMIN_INIT_PASSWORD 或弱密码 -> fail-fast 报错，绝不回落默认密码
      assert.throws(
        () =>
          createApp({
            dbPath: path.join(prodDir, 'fail3.db'),
            mediaDir: path.join(prodDir, 'media3'),
            nodeEnv: 'production',
            skipDotEnv: true,
            appMasterKey: strongMaster,
            mediaSigningSecret: strongMedia,
            adminInitEmail: 'admin@example.com',
            adminInitPassword: null,
          }),
        /ADMIN_INIT_PASSWORD/
      );

      assert.throws(
        () =>
          createApp({
            dbPath: path.join(prodDir, 'fail4.db'),
            mediaDir: path.join(prodDir, 'media4'),
            nodeEnv: 'production',
            skipDotEnv: true,
            appMasterKey: strongMaster,
            mediaSigningSecret: strongMedia,
            adminInitEmail: 'admin@example.com',
            adminInitPassword: 'weakpassword',
          }),
        /强度不足/
      );

      // 4. 完整强配置启动严格生产模式（默认 allowDemoAccounts=false, allowSandboxPay=false, cookieSecure=true）
      const prodCtx = createApp({
        dbPath: path.join(prodDir, 'prod.db'),
        mediaDir: path.join(prodDir, 'media-prod'),
        nodeEnv: 'production',
        redeemOnlyMode: false,
        skipDotEnv: true,
        trustProxy: true,
        appMasterKey: strongMaster,
        mediaSigningSecret: strongMedia,
        adminInitEmail: 'admin@example.com',
        adminInitPassword: 'ProdAdmin#Strong2026!',
      });
      const prodServer = http.createServer(prodCtx.app);
      await new Promise<void>((resolve) => prodServer.listen(0, '127.0.0.1', () => resolve()));
      const addr = prodServer.address();
      if (!addr || typeof addr === 'string') throw new Error('Unable to bind prod test port');
      const prodBase = `http://127.0.0.1:${addr.port}`;

      try {
        const pc = new TestSessionClient(prodBase);

        // GET /api/public/config 准确暴露生产模式锁死状态
        const pubCfg = await pc.request('GET', '/api/public/config');
        assert.equal(pubCfg.status, 200);
        assert.equal(pubCfg.json.siteName, '星映工坊 AstraFrame AI');
        assert.equal(pubCfg.json.allowDemoAccounts, false);
        assert.equal(pubCfg.json.allowSandboxPay, false);
        assert.equal(pubCfg.json.mode, 'production');
        assert.equal(pubCfg.json.redeemOnly, false);

        // 商业模型与套餐仍正常初始化
        const models = await pc.request('GET', '/api/public/models');
        assert.equal(models.json.models.length, 10);
        const pkgs = await pc.request('GET', '/api/public/packages');
        assert.equal(pkgs.json.packages.length, 4);

        // 演示机构账号与默认测试管理员账号在生产库中绝不存在（均 401）
        const demoTry = await pc.request('POST', '/api/auth/login', {
          body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' },
        });
        assert.equal(demoTry.status, 401);

        const defaultAdminTry = await pc.request('POST', '/api/auth/login', {
          body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
        });
        assert.equal(defaultAdminTry.status, 401);

        // 环境变量配置的超级管理员正常登录，且 pf_session 与 pf_csrf 均带 Secure 标志
        const prodAdminLogin = await pc.request('POST', '/api/auth/login', {
          body: { email: 'admin@example.com', password: 'ProdAdmin#Strong2026!' },
        });
        assert.equal(prodAdminLogin.status, 200);
        const sessionCookie = prodAdminLogin.setCookies.find((s) => s.startsWith('pf_session='));
        const csrfCookie = prodAdminLogin.setCookies.find((s) => s.startsWith('pf_csrf='));
        assert.ok(sessionCookie && /;\s*Secure/i.test(sessionCookie), 'pf_session 必须含 Secure 标志');
        assert.ok(csrfCookie && /;\s*Secure/i.test(csrfCookie), 'pf_csrf 必须含 Secure 标志');

        // 演示兑换码在生产库中绝不存在（404）
        const demoRedeem = await pc.request('POST', '/api/billing/redeem', {
          body: { code: 'PRISM-DEMO-100Y' },
        });
        assert.equal(demoRedeem.status, 404);

        // 沙箱支付下单与回调均返回 403 SANDBOX_DISABLED
        const sbOrder1 = await pc.request('POST', '/api/billing/orders', {
          body: { package_id: 'pkg-starter', payment_method: 'sandbox' },
        });
        assert.equal(sbOrder1.status, 403);
        assert.equal(sbOrder1.json.error.code, 'SANDBOX_DISABLED');

        const sbOrder2 = await pc.request('POST', '/api/billing/orders', {
          body: { package_id: 'pkg-starter', paymentMethod: 'sandbox_pay' },
        });
        assert.equal(sbOrder2.status, 403);
        assert.equal(sbOrder2.json.error.code, 'SANDBOX_DISABLED');

        const sbCallback = await pc.request('POST', '/api/billing/orders/ord_fake_123/sandbox-pay', {
          body: { signature: 'a'.repeat(64), timestamp: Math.floor(Date.now() / 1000) },
        });
        assert.equal(sbCallback.status, 403);
        assert.equal(sbCallback.json.error.code, 'SANDBOX_DISABLED');

        // 企业对公银行转账下单仍然正常工作
        const bankOrder = await pc.request('POST', '/api/billing/orders', {
          body: {
            package_id: 'pkg-growth',
            payment_method: 'bank_transfer',
            bank_reference: 'CMB-PROD-20261204-001',
          },
        });
        assert.equal(bankOrder.status, 201);
        assert.equal(bankOrder.json.order.status, 'pending');

        // TRUST_PROXY=true (trust proxy = 1) 防多跳 X-Forwarded-For 伪造绕过 IP 白名单
        const keyRes = await pc.request('POST', '/api/console/keys', {
          body: {
            name: 'Prod Proxy IP Key',
            scopes: ['billing:read'],
            allowed_ips: ['203.0.113.88'],
          },
        });
        assert.equal(keyRes.status, 201);
        const prodKey = keyRes.json.plain_key as string;

        // 攻击者伪造左侧 XFF = 203.0.113.88，实际紧邻反代追加真实客户端 IP = 198.51.100.7 -> 必须 403 拦截
        const spoofed = await fetch(`${prodBase}/api/v1/account/balance`, {
          headers: {
            Authorization: `Bearer ${prodKey}`,
            'X-Forwarded-For': '203.0.113.88, 198.51.100.7',
          },
        });
        assert.equal(spoofed.status, 403);

        // 真实紧邻反代追加白名单 IP = 203.0.113.88 -> 必须放行 200
        const genuine = await fetch(`${prodBase}/api/v1/account/balance`, {
          headers: {
            Authorization: `Bearer ${prodKey}`,
            'X-Forwarded-For': '10.0.0.99, 203.0.113.88',
          },
        });
        assert.equal(genuine.status, 200);
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
        prodCtx.close();
      }
    } finally {
      fs.rmSync(prodDir, { recursive: true, force: true });
    }
  });

  it('Google Flow 视频模型按条/按秒计费端到端校验（Veo 3.1 Lite/Fast/Quality 固定按条含失败全额退费 + Omni 1.2 Flash 360p/720p 按秒）', async () => {
    const admin = new TestSessionClient(baseUrl);
    assert.equal(
      (await admin.request('POST', '/api/auth/login', {
        body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
      })).status,
      200
    );

    // 创建内置 Omni 1.2 Flash 模型用于 E2E 360p/720p 下单验证
    const createOmni = await admin.request('POST', '/api/admin/models', {
      body: {
        id: 'omni-1.2-flash',
        name: 'Omni 1.2 Flash',
        unit_type: 'video',
        billing_unit: 'per_second',
        price_per_unit_cents: 3,
        description: 'Omni 1.2 Flash 测试模型',
        supported_resolutions: ['360p', '720p'],
        default_resolution: '720p',
        supports_audio: true,
        pricing_matrix: { '360p': { audio: 1, silent: 1 }, '720p': { audio: 3, silent: 3 } },
        quota_multipliers: { '360p': 0.34, '720p': 1 },
        provider_type: 'builtin',
      },
    });
    assert.equal(createOmni.status, 201);
    assert.equal(createOmni.json.model.billing_unit, 'per_second');
    assert.equal(createOmni.json.model.unit_label, '秒');

    const user = new TestSessionClient(baseUrl);
    const reg = await user.request('POST', '/api/auth/register', {
      body: {
        email: 'flow-credits-e2e@example.com',
        password: 'Flow#Credits2026!',
        name: 'Flow测试',
        org_name: 'Flow 积分对齐测试机构',
      },
    });
    assert.equal(reg.status, 201);
    const orgId = reg.json.organization.id as string;

    await admin.request('POST', `/api/admin/orgs/${orgId}/adjust-balance`, {
      body: { amount_cents: 500, reason: 'Google Flow 积分对齐 E2E 测试初始充值' },
    });

    const apiKey = (await user.request('POST', '/api/console/keys', { body: { name: 'FlowKey' } })).json
      .plain_key as string;

    // 1. 估价验证：Omni 360p 8s = 8、720p 8s = 24（4x = 96）；Veo Lite 2s/5s/8s 均 = 10；Fast = 20；Quality = 100
    const estOmni360 = await user.request('POST', '/api/public/estimate', {
      body: { model_id: 'omni-1.2-flash', resolution: '360p', duration_seconds: 8 },
    });
    assert.equal(estOmni360.status, 200);
    assert.equal(estOmni360.json.billing_unit, 'per_second');
    assert.equal(estOmni360.json.unit_label, '秒');
    assert.equal(estOmni360.json.estimated_cost_cents, 8);

    const estOmni720 = await user.request('POST', '/api/public/estimate', {
      body: { model_id: 'omni-1.2-flash', resolution: '720p', duration_seconds: 8 },
    });
    assert.equal(estOmni720.status, 200);
    assert.equal(estOmni720.json.estimated_cost_cents, 24);
    assert.equal(estOmni720.json.estimated_cost_cents * 4, 96);

    for (const dur of [2, 5, 8]) {
      const estLite = await user.request('POST', '/api/public/estimate', {
        body: { model_id: 'veo-3.1-lite', resolution: '720p', duration_seconds: dur },
      });
      assert.equal(estLite.status, 200);
      assert.equal(estLite.json.billing_unit, 'per_video');
      assert.equal(estLite.json.unit_label, '条');
      assert.equal(estLite.json.estimated_cost_cents, 10);
    }

    const estFast = await user.request('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-fast', resolution: '4K', duration_seconds: 8 },
    });
    assert.equal(estFast.status, 200);
    assert.equal(estFast.json.billing_unit, 'per_video');
    assert.equal(estFast.json.estimated_cost_cents, 20);

    const estQual = await user.request('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-quality', resolution: '4K', duration_seconds: 8 },
    });
    assert.equal(estQual.status, 200);
    assert.equal(estQual.json.billing_unit, 'per_video');
    assert.equal(estQual.json.estimated_cost_cents, 100);

    // 2. 控制台与开放 API 支持 Omni 360p 8s（冻结并结算 8 积分）
    const omni360V1 = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'omni-1.2-flash', prompt: 'omni 360p clip', resolution: '360p', duration_seconds: 8 }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(omni360V1.status, 202);
    assert.equal(omni360V1.json.frozen_cents, 8);

    const omni360Console = await user.request('POST', '/api/console/playground/video', {
      body: { model_id: 'omni-1.2-flash', prompt: 'omni console 360p', resolution: '360p', duration_seconds: 8 },
    });
    assert.equal(omni360Console.status, 202);
    assert.equal(omni360Console.json.job.frozen_cents, 8);

    // 3. Veo 3.1 Lite 2s 与 8s 下单均冻结 10 积分，成功后结算 10 积分、退款 0
    const lite2s = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'veo-3.1-lite', prompt: 'veo lite 2s', resolution: '720p', duration_seconds: 2 }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(lite2s.status, 202);
    assert.equal(lite2s.json.frozen_cents, 10);

    const lite8s = await fetch(`${baseUrl}/api/v1/videos/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'veo-3.1-lite', prompt: 'veo lite 8s', resolution: '1080p', duration_seconds: 8 }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
    assert.equal(lite8s.status, 202);
    assert.equal(lite8s.json.frozen_cents, 10);

    const pollTask = async (taskId: string) => {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 60));
        const polled = await fetch(`${baseUrl}/api/v1/videos/tasks/${taskId}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        }).then((r) => r.json() as Promise<any>);
        if (polled.status === 'succeeded' || polled.status === 'failed') return polled;
      }
      throw new Error(`task ${taskId} timed out`);
    };

    const [doneOmni, doneLite2, doneLite8] = await Promise.all([
      pollTask(omni360V1.json.task_id),
      pollTask(lite2s.json.task_id),
      pollTask(lite8s.json.task_id),
    ]);
    assert.equal(doneOmni.status, 'succeeded');
    assert.equal(doneOmni.actual_cost_cents, 8);
    assert.equal(doneOmni.refunded_cents, 0);

    assert.equal(doneLite2.status, 'succeeded');
    assert.equal(doneLite2.actual_cost_cents, 10);
    assert.equal(doneLite2.refunded_cents, 0);

    assert.equal(doneLite8.status, 'succeeded');
    assert.equal(doneLite8.actual_cost_cents, 10);
    assert.equal(doneLite8.refunded_cents, 0);

    // 等待控制台 360p 任务完成
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      const j = await user.request('GET', `/api/console/jobs/${omni360Console.json.job.id}`);
      if (j.json.job?.status === 'succeeded' || j.json.job?.status === 'failed') break;
    }

    // 验证 Veo 3.1 Lite 按条记账流水文案与 params_json.billing_unit
    const liteJobRow = queryOne<{ params_json: string }>(
      ctx.db,
      'SELECT params_json FROM jobs WHERE id = ?',
      lite8s.json.task_id
    );
    assert.equal(JSON.parse(liteJobRow?.params_json || '{}').billing_unit, 'per_video');
    const liteChargeLed = queryOne<{ description: string }>(
      ctx.db,
      "SELECT description FROM ledger_entries WHERE reference_id = ? AND type = 'video_charge'",
      lite8s.json.task_id
    );
    assert.ok(liteChargeLed?.description.includes('按条结算'), `预期按条结算流水，实际: ${liteChargeLed?.description}`);

    // 4. Veo 3.1 Lite 失败全额退回 10 积分（SSRF 拦截立即触发上游失败 -> refunded_cents = 10, balance 恢复）
    const balBeforeFail = (await user.request('GET', '/api/billing/summary')).json.balance_cents as number;
    assert.equal(balBeforeFail, 500 - 8 - 8 - 10 - 10);

    ctx.db
      .prepare(
        "UPDATE models SET provider_type = 'openai_compatible', upstream_url = 'http://127.0.0.1:1/v1', channel_id = NULL WHERE id = 'veo-3.1-lite'"
      )
      .run();
    try {
      const liteFail = await fetch(`${baseUrl}/api/v1/videos/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: 'veo-3.1-lite', prompt: 'veo lite failure refund test', resolution: '720p', duration_seconds: 5 }),
      }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
      assert.equal(liteFail.status, 202);
      assert.equal(liteFail.json.frozen_cents, 10);

      const failedTask = await pollTask(liteFail.json.task_id);
      assert.equal(failedTask.status, 'failed');
      assert.equal(failedTask.actual_cost_cents, 0);
      assert.equal(failedTask.refunded_cents, 10);

      const balAfterFail = await user.request('GET', '/api/billing/summary');
      assert.equal(balAfterFail.json.balance_cents, balBeforeFail);
      assert.equal(balAfterFail.json.frozen_cents, 0);
    } finally {
      ctx.db
        .prepare("UPDATE models SET provider_type = 'builtin', upstream_url = NULL WHERE id = 'veo-3.1-lite'")
        .run();
      ctx.db.prepare("UPDATE models SET status = 'inactive' WHERE id = 'omni-1.2-flash'").run();
    }
  });

  it('专属运营登录接口 POST /api/admin/auth/login：严格角色门禁、不泄普通账号、不发 Cookie、2FA 与爆破锁定 429', async () => {
    // 1. 普通客户账号（即使密码完全正确）访问 /api/admin/auth/login 必须返回泛化 401 且绝不签发 Cookie
    const custAttempt = new TestSessionClient(baseUrl);
    const custDenied = await custAttempt.request('POST', '/api/admin/auth/login', {
      body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' },
    });
    assert.equal(custDenied.status, 401);
    assert.equal(custDenied.json.error.code, 'INVALID_CREDENTIALS');
    assert.equal(custDenied.setCookies.length, 0, '非运营账号登录失败绝不可签发任何 Cookie');

    // 2. 不存在的邮箱与运营密码错误返回完全一致的泛化 401 且不签发 Cookie
    const ghostAttempt = new TestSessionClient(baseUrl);
    const ghostDenied = await ghostAttempt.request('POST', '/api/admin/auth/login', {
      body: { email: 'nonexistent-op@prismforge.ai', password: 'Some#Password2026!' },
    });
    assert.equal(ghostDenied.status, 401);
    assert.equal(ghostDenied.json.error.message, custDenied.json.error.message);
    assert.equal(ghostDenied.setCookies.length, 0);

    const wrongPwAttempt = new TestSessionClient(baseUrl);
    const wrongPwDenied = await wrongPwAttempt.request('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Wrong#AdminPass2026!' },
    });
    assert.equal(wrongPwDenied.status, 401);
    assert.equal(wrongPwDenied.json.error.message, custDenied.json.error.message);
    assert.equal(wrongPwDenied.setCookies.length, 0);

    // 3. 真实运营账号登录成功：签发 pf_session（HttpOnly; SameSite=Lax）与 pf_csrf，返回 { user, org }
    const adminClient = new TestSessionClient(baseUrl);
    const adminOk = await adminClient.request('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(adminOk.status, 200);
    assert.equal(adminOk.json.user.role, 'admin');
    assert.ok(adminOk.json.org?.id, '应返回 org 对象');
    assert.ok(adminOk.json.organization?.id, '兼容返回 organization 对象');
    const sessCookie = adminOk.setCookies.find((s) => s.startsWith('pf_session='));
    const csrfCookie = adminOk.setCookies.find((s) => s.startsWith('pf_csrf='));
    assert.ok(sessCookie && /HttpOnly/i.test(sessCookie) && /SameSite=Lax/i.test(sessCookie));
    assert.ok(csrfCookie);

    // 登录会话可直接访问运营接口
    const ov = await adminClient.request('GET', '/api/admin/overview');
    assert.equal(ov.status, 200);

    // 验证审计日志记录了 admin.login_success 与 admin.login_failed 且不包含明文密码
    const logs = await adminClient.request('GET', '/api/admin/audit-logs?action=admin.login');
    assert.equal(logs.status, 200);
    const actions = (logs.json.logs as Array<{ action: string }>).map((l) => l.action);
    assert.ok(actions.includes('admin.login_success'));
    assert.ok(actions.includes('admin.login_failed'));
    assert.equal(JSON.stringify(logs.json).includes('Admin#Prism2026!'), false);

    // 4. 启用 TOTP 2FA 后：缺码返回 401 TOTP_REQUIRED 且无 Cookie、错码 401、正码 200
    const setup2fa = await adminClient.request('POST', '/api/auth/2fa/setup', { body: {} });
    assert.equal(setup2fa.status, 200);
    const secret = setup2fa.json.secret as string;
    const verify2fa = await adminClient.request('POST', '/api/auth/2fa/verify', {
      body: { code: generateTotpCode(secret) },
    });
    assert.equal(verify2fa.status, 200);

    const twoFaClient = new TestSessionClient(baseUrl);
    const missingCode = await twoFaClient.request('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(missingCode.status, 401);
    assert.equal(missingCode.json.requires_2fa, true);
    assert.equal(missingCode.setCookies.length, 0);

    const currentCode = generateTotpCode(secret);
    const badCode = currentCode === '111111' ? '222222' : '111111';
    const wrongCodeRes = await twoFaClient.request('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!', totp_code: badCode },
    });
    assert.equal(wrongCodeRes.status, 401);
    assert.equal(wrongCodeRes.json.error.code, 'INVALID_TOTP_CODE');
    assert.equal(wrongCodeRes.setCookies.length, 0);

    const good2faRes = await twoFaClient.request('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!', totp_code: generateTotpCode(secret) },
    });
    assert.equal(good2faRes.status, 200);
    assert.equal(good2faRes.json.user.role, 'admin');

    // 清理 2FA 状态
    const disableRes = await twoFaClient.request('POST', '/api/auth/2fa/disable', {
      body: { password: 'Admin#Prism2026!', code: generateTotpCode(secret) },
    });
    assert.equal(disableRes.status, 200);

    // 5. 独立测试运营账号 5 次密码爆破触发 429 ACCOUNT_LOCKED
    const bruteAdmin = new TestSessionClient(baseUrl);
    let hit429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await bruteAdmin.request('POST', '/api/admin/auth/login', {
        body: { email: 'admin@prismforge.ai', password: `Wrong#Brute${i}2026!` },
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, '运营专属登录连续失败 5 次必须触发 429 锁定');
  });
});
