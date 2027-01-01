import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { queryOne } from '../src/db/connection.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import type { UpstreamHttpTransport } from '../src/services/upstreamAdapter.js';

class AdminSyncTestClient {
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

describe('PrismForge AI — 管理端模型规则与实测台前台同步测试', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;
  let admin: AdminSyncTestClient;
  let anon: AdminSyncTestClient;

  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.admin-sync.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async () => new Response('not implemented', { status: 404 }),
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-admin-sync-'));
    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'admin-sync.db'),
        mediaDir: path.join(tmpDir, 'media'),
        nodeEnv: 'test',
        skipDotEnv: true,
        videoJobStepDelayMs: 40,
      },
      { upstreamTransport: mockTransport }
    );
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    admin = new AdminSyncTestClient(baseUrl);
    anon = new AdminSyncTestClient(baseUrl);

    const loginRes = await admin.req('POST', '/api/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(loginRes.status, 200);
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. PATCH /api/admin/models/:id 按秒计费 + 360p (0.34x) + 锁价与公开估价联动（360p·8s=8、720p·8s=24 / x4=96）', async () => {
    const patchRes = await admin.req('PATCH', '/api/admin/models/veo-3.1-lite', {
      body: {
        billing_unit: 'per_second',
        supported_resolutions: ['360p', '720p'],
        default_resolution: '720p',
        quota_multipliers: { '360p': 0.34, '720p': 1 },
        pricing_matrix: {
          '360p': { audio: 1, silent: 1 },
          '720p': { audio: 3, silent: 3 },
        },
      },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.model.billing_unit, 'per_second');
    assert.equal(patchRes.json.model.billingUnit, 'per_second');
    assert.equal(patchRes.json.model.unit_label, '秒');
    assert.equal(patchRes.json.model.default_resolution, '720p');
    assert.equal(patchRes.json.model.defaultResolution, '720p');
    assert.equal(patchRes.json.model.quota_multipliers['360p'], 0.34);
    assert.equal(patchRes.json.model.quotaMultipliers['360p'], 0.34);
    assert.equal(patchRes.json.model.price_locked, true);
    assert.equal(patchRes.json.model.priceLocked, true);

    const auditRow = queryOne<{ metadata_json: string }>(
      ctx.db,
      `SELECT metadata_json FROM audit_logs
       WHERE action = 'admin.model.updated' AND resource_id = 'veo-3.1-lite'
       ORDER BY created_at DESC LIMIT 1`
    );
    assert.ok(auditRow);
    const auditMeta = JSON.parse(auditRow.metadata_json) as Record<string, unknown>;
    assert.equal(auditMeta.billing_unit, 'per_second');
    assert.equal(auditMeta.default_resolution, '720p');
    assert.equal(auditMeta.price_locked, true);

    const est360 = await anon.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-lite', resolution: '360p', duration_seconds: 8 },
    });
    assert.equal(est360.status, 200);
    assert.equal(est360.json.billing_unit, 'per_second');
    assert.equal(est360.json.resolution_multiplier, 0.34);
    assert.equal(est360.json.estimated_cost_cents, 8);

    const est720 = await anon.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-lite', resolution: '720p', duration_seconds: 8 },
    });
    assert.equal(est720.status, 200);
    assert.equal(est720.json.billing_unit, 'per_second');
    assert.equal(est720.json.estimated_cost_cents, 24);
    assert.equal(est720.json.estimated_cost_cents * 4, 96);
  });

  it('2. PATCH /api/admin/models/:id 按条计费（per_video）在管理列表与公开估价中 2s/8s 均统一按 10 积分/条结算', async () => {
    const patchRes = await admin.req('PATCH', '/api/admin/models/veo-3.1-fast', {
      body: {
        billing_unit: 'per_video',
        price_per_unit_cents: 10,
        supported_resolutions: ['720p', '1080p'],
        pricing_matrix: {
          '720p': { audio: 10, silent: 10 },
          '1080p': { audio: 10, silent: 10 },
        },
      },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.model.billing_unit, 'per_video');
    assert.equal(patchRes.json.model.unit_label, '条');

    const listRes = await admin.req('GET', '/api/admin/models');
    assert.equal(listRes.status, 200);
    const listedFast = (listRes.json.models as Array<Record<string, any>>).find((m) => m.id === 'veo-3.1-fast');
    assert.ok(listedFast);
    assert.equal(listedFast.billing_unit, 'per_video');
    assert.equal(listedFast.billingUnit, 'per_video');
    assert.equal(listedFast.unit_label, '条');
    assert.equal(listedFast.default_resolution, '1080p');
    assert.equal(listedFast.defaultResolution, '1080p');

    const est2s = await anon.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-fast', resolution: '720p', duration_seconds: 2 },
    });
    assert.equal(est2s.status, 200);
    assert.equal(est2s.json.billing_unit, 'per_video');
    assert.equal(est2s.json.unit_label, '条');
    assert.equal(est2s.json.estimated_cost_cents, 10);

    const est8s = await anon.req('POST', '/api/public/estimate', {
      body: { model_id: 'veo-3.1-fast', resolution: '1080p', duration_seconds: 8 },
    });
    assert.equal(est8s.status, 200);
    assert.equal(est8s.json.billing_unit, 'per_video');
    assert.equal(est8s.json.unit_label, '条');
    assert.equal(est8s.json.estimated_cost_cents, 10);
  });

  it('3. default_resolution 收敛防脏值（缩窄分辨率自动回落 720p）与新建绑定渠道自动推导 provider_type', async () => {
    const listBefore = await admin.req('GET', '/api/admin/models');
    assert.equal(listBefore.status, 200);
    const qualityBefore = (listBefore.json.models as Array<Record<string, any>>).find(
      (m) => m.id === 'veo-3.1-quality'
    );
    assert.ok(qualityBefore);
    assert.equal(qualityBefore.default_resolution, '1080p');

    // 未传 default_resolution 且原有默认 1080p 不再位于新 supported_resolutions 内 -> 视频模型优先收敛为 720p（而非 360p 或脏值 1080p）
    const narrowRes = await admin.req('PATCH', '/api/admin/models/veo-3.1-quality', {
      body: {
        supported_resolutions: ['360p', '720p'],
      },
    });
    assert.equal(narrowRes.status, 200);
    assert.deepEqual(narrowRes.json.model.supported_resolutions, ['360p', '720p']);
    assert.equal(narrowRes.json.model.default_resolution, '720p');
    assert.equal(narrowRes.json.model.defaultResolution, '720p');

    // 验证 POST /api/admin/models 绑定 openai_compatible 渠道 + 默认 provider_type=builtin + 越界 default_resolution 时的自动收敛与审计记录
    const chRes = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'Flow-OpenAI-Video-Channel',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://flow-gw.admin-sync.test/v1',
        api_key: 'sk-admin-sync-channel-secret',
      },
    });
    assert.equal(chRes.status, 201);
    const channelId = chRes.json.channel.id as string;

    const createRes = await admin.req('POST', '/api/admin/models', {
      body: {
        id: 'omni-sync-test',
        name: 'Omni Sync Test',
        unit_type: 'video',
        billing_unit: 'per_second',
        price_per_unit_cents: 3,
        description: '验证新建视频模型默认分辨率收敛与绑定渠道自动推导 provider_type',
        supported_resolutions: ['360p', '720p'],
        default_resolution: '4K',
        quota_multipliers: { '360p': 0.34, '720p': 1 },
        pricing_matrix: { '360p': { audio: 1, silent: 1 }, '720p': { audio: 3, silent: 3 } },
        channel_id: channelId,
        upstream_model_id: 'omni-1.2-flash',
      },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.json.model.default_resolution, '720p');
    assert.equal(createRes.json.model.defaultResolution, '720p');
    assert.equal(createRes.json.model.provider_type, 'openai_compatible');
    assert.equal(createRes.json.model.price_locked, true);

    const createAudit = queryOne<{ metadata_json: string }>(
      ctx.db,
      `SELECT metadata_json FROM audit_logs
       WHERE action = 'admin.model.created' AND resource_id = 'omni-sync-test'
       ORDER BY created_at DESC LIMIT 1`
    );
    assert.ok(createAudit);
    const createMeta = JSON.parse(createAudit.metadata_json) as Record<string, unknown>;
    assert.equal(createMeta.billing_unit, 'per_second');
    assert.equal(createMeta.default_resolution, '720p');
    assert.equal(createMeta.price_locked, true);
    assert.equal(createMeta.provider_type, 'openai_compatible');
  });

  it('4. POST /api/admin/playground/test 与前台工作台同源校验：拒绝超 8 秒与模型不支持的分辨率（400 UNSUPPORTED_RESOLUTION）', async () => {
    // 4a. 超 8 秒视频时长拦截（9s -> 400）
    const tooLongRes = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'veo-3.1-lite',
        prompt: '8 second duration cap parity check',
        resolution: '720p',
        durationSeconds: 9,
        async: false,
      },
    });
    assert.equal(tooLongRes.status, 400);

    // 4b. 模型仅支持 ['360p', '720p'] 时请求 '4K' -> 400 UNSUPPORTED_RESOLUTION
    const unsupportedRes = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'veo-3.1-lite',
        prompt: 'unsupported 4K resolution check',
        resolution: '4K',
        durationSeconds: 5,
        async: false,
      },
    });
    assert.equal(unsupportedRes.status, 400);
    assert.equal(unsupportedRes.json.error.code, 'UNSUPPORTED_RESOLUTION');
    assert.match(String(unsupportedRes.json.error.message), /360p \/ 720p/);

    // 4c. 模型支持的 360p + 2s + withAudio: false 正常同步实测通过
    const ok360Res = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'veo-3.1-lite',
        prompt: '360p silent admin playground smoke test',
        resolution: '360p',
        durationSeconds: 2,
        withAudio: false,
        async: false,
      },
    });
    assert.equal(ok360Res.status, 200);
    assert.equal(ok360Res.json.ok, true);
    assert.equal(ok360Res.json.media.length, 1);

    // 4d. 缺省 resolution 自动回落到模型 default_resolution（720p）并成功实测
    const defaultResTest = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'veo-3.1-lite',
        prompt: 'default resolution fallback admin playground test',
        durationSeconds: 2,
        async: false,
      },
    });
    assert.equal(defaultResTest.status, 200);
    assert.equal(defaultResTest.json.ok, true);
    assert.equal(defaultResTest.json.media.length, 1);
  });
});
