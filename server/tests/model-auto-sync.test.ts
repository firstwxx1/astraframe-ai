import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { queryOne } from '../src/db/connection.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import { inferDefaultModelSpec } from '../src/services/modelSync.js';
import type { UpstreamHttpTransport } from '../src/services/upstreamAdapter.js';

class SyncTestClient {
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

describe('PrismForge AI — 上游渠道全自动实时同步、防倒挂套餐联动与锁价保护', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;

  const mockUpstream = {
    videoStatus: 200,
    videoModels: ['Veo 3.1 - Lite', 'Veo 3.1 - Fast', 'Nano Banana Pro', 'auto', 'gpt-6'] as string[],
    imageStatus: 200,
    imageModels: ['gpt-image-2', 'gpt-image-2.5', 'gpt-6', 'research', 'Veo 3.1 - Fast'] as string[],
    backupVideoModels: ['Veo 3.1 - Lite'] as string[],
  };

  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.sync-mock.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async (url: string) => {
      if (url === 'https://video-a.sync-mock.test/v1/models') {
        if (mockUpstream.videoStatus !== 200) {
          return new Response(JSON.stringify({ error: 'upstream bad gateway' }), {
            status: mockUpstream.videoStatus,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            object: 'list',
            data: mockUpstream.videoModels.map((id) => ({ id, object: 'model' })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://video-backup.sync-mock.test/v1/models') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: mockUpstream.backupVideoModels.map((id) => ({ id, object: 'model' })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://image-a.sync-mock.test/v1/models') {
        if (mockUpstream.imageStatus !== 200) {
          return new Response('error', { status: mockUpstream.imageStatus });
        }
        return new Response(
          JSON.stringify({
            object: 'list',
            data: mockUpstream.imageModels.map((id) => ({ id, object: 'model' })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('not found', { status: 404 });
    },
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-sync-'));
    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'sync.db'),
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

  it('全自动同步完整生命周期：新增上架(Omni 1.2 Flash) -> 上游变动软下架与防倒挂套餐联动 -> 重新上线保留锁价 -> 502/空返防误杀 -> 停用与删除自动收口', async () => {
    const admin = new SyncTestClient(baseUrl);
    assert.equal(
      (await admin.req('POST', '/api/auth/login', { body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' } })).status,
      200
    );

    const cust = new SyncTestClient(baseUrl);
    assert.equal(
      (await cust.req('POST', '/api/auth/login', { body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' } })).status,
      200
    );
    const custKey = (await cust.req('POST', '/api/console/keys', { body: { name: 'Sync V1 Key' } })).json
      .plain_key as string;

    // 鉴权门禁：未登录 401、普通客户 403
    const unauthSync = await fetch(`${baseUrl}/api/admin/channels/sync-all`, { method: 'POST' });
    assert.equal(unauthSync.status, 401);
    const custSync = await cust.req('POST', '/api/admin/channels/sync-all', { body: {} });
    assert.equal(custSync.status, 403);

    // 1. 清理既有内置视频模型，模拟干净上游渠道接入场景（保留生图模型方便观察）
    ctx.db.prepare("UPDATE models SET status = 'inactive' WHERE unit_type = 'video'").run();

    // 创建主视频渠道（开启自动同步、60s周期）
    const chVideoRes = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'Gemini-Video-Live',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://video-a.sync-mock.test/',
        api_key: 'sk-video-sync-secret-9999',
        autoSyncEnabled: true,
        syncIntervalSec: 60,
      },
    });
    assert.equal(chVideoRes.status, 201);
    assert.equal(chVideoRes.json.channel.autoSyncEnabled, true);
    assert.equal(chVideoRes.json.channel.syncIntervalSec, 60);
    const videoChId = chVideoRes.json.channel.id as string;

    // 2. 首次单渠道同步：上游返回 [Veo 3.1 - Lite, Veo 3.1 - Fast, Nano Banana Pro, auto, gpt-6]
    // 应自动过滤掉 3 个非视频模型，精准恢复/上架 veo-3.1-lite 与 veo-3.1-fast
    const sync1 = await admin.req('POST', `/api/admin/channels/${videoChId}/sync`, { body: {} });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json.ok, true);
    assert.equal(sync1.json.httpStatus, 200);
    assert.equal(sync1.json.discoveredCount, 2);
    assert.equal(sync1.json.filteredOutCount, 3);
    assert.ok(sync1.json.reactivated.includes('veo-3.1-lite'));
    assert.ok(sync1.json.reactivated.includes('veo-3.1-fast'));

    const pub1 = await cust.req('GET', '/api/public/models');
    assert.equal(pub1.status, 200);
    assert.ok(pub1.json.catalogVersion);
    assert.ok(pub1.json.lastSyncedAt);
    const activeVidIds1 = (pub1.json.models as Array<any>).filter((m) => m.unitType === 'video').map((m) => m.id);
    assert.deepEqual(activeVidIds1.sort(), ['veo-3.1-fast', 'veo-3.1-lite']);

    // 3. 运营后台手动调整 veo-3.1-fast 价格为 135 分 -> 自动设置 price_locked = 1
    const lockPriceRes = await admin.req('PATCH', '/api/admin/models/veo-3.1-fast', {
      body: { price_per_unit_cents: 135 },
    });
    assert.equal(lockPriceRes.status, 200);
    assert.equal(lockPriceRes.json.model.priceLocked, true);
    assert.equal(lockPriceRes.json.model.price_per_unit_cents, 135);

    // 4. 模拟上游变动：移除 Veo 3.1 - Fast，新增 Omni 1.2 Flash！调用一键全量同步 POST /api/admin/channels/sync-all
    mockUpstream.videoModels = ['Veo 3.1 - Lite', 'Omni 1.2 Flash', 'Nano Banana Pro'];
    const syncAll = await admin.req('POST', '/api/admin/channels/sync-all', { body: {} });
    assert.equal(syncAll.status, 200);
    assert.equal(syncAll.json.totalChannels, 1);
    assert.equal(syncAll.json.successChannels, 1);
    assert.deepEqual(syncAll.json.added, ['omni-1.2-flash']);
    assert.deepEqual(syncAll.json.deactivated, ['veo-3.1-fast']);

    // 校验公开商城、公开模型列表、客户 /api/v1/models 实时同步反映变动，且 catalogVersion 已更新！
    const pub2 = await cust.req('GET', '/api/public/models');
    assert.notEqual(pub2.json.catalogVersion, pub1.json.catalogVersion, '模型目录变化后 catalogVersion 必须变更');
    const activeVidModels2 = (pub2.json.models as Array<any>).filter((m) => m.unitType === 'video');
    assert.deepEqual(
      activeVidModels2.map((m) => m.id).sort(),
      ['omni-1.2-flash', 'veo-3.1-lite']
    );
    const omniModel = activeVidModels2.find((m) => m.id === 'omni-1.2-flash');
    assert.equal(omniModel.name, 'Omni 1.2 Flash');
    assert.equal(omniModel.billing_unit, 'per_second');
    assert.equal(omniModel.unit_label, '秒');
    assert.equal(omniModel.price_per_unit_cents, 3);
    assert.deepEqual(omniModel.supportedResolutions, ['360p', '720p']);
    assert.equal(omniModel.default_resolution, '720p');
    assert.equal(omniModel.supportsAudio, true);
    assert.deepEqual(omniModel.pricingMatrix, {
      '360p': { audio: 1, silent: 1 },
      '720p': { audio: 3, silent: 3 },
    });
    assert.deepEqual(omniModel.quotaMultipliers, { '360p': 0.34, '720p': 1 });

    // 验证 Omni 1.2 Flash 官方积分估价：360p 8s = 8 积分、720p 8s = 24 积分（x4 = 96 积分）
    const estOmni360 = await cust.req('POST', '/api/public/estimate', {
      body: { model_id: 'omni-1.2-flash', resolution: '360p', duration_seconds: 8 },
    });
    assert.equal(estOmni360.status, 200);
    assert.equal(estOmni360.json.estimated_cost_cents, 8);
    assert.equal(estOmni360.json.billing_unit, 'per_second');

    const estOmni720 = await cust.req('POST', '/api/public/estimate', {
      body: { model_id: 'omni-1.2-flash', resolution: '720p', duration_seconds: 8 },
    });
    assert.equal(estOmni720.status, 200);
    assert.equal(estOmni720.json.estimated_cost_cents, 24);
    assert.equal(estOmni720.json.estimated_cost_cents * 4, 96);

    // 验证 MiniMax H3 推断定价（720p=8/s, 1080p=13/s, per_second）
    const h3Spec = inferDefaultModelSpec('minimax-h3', 'video', 0);
    assert.equal(h3Spec.billingUnit, 'per_second');
    assert.equal(h3Spec.pricePerUnitCents, 8);
    assert.deepEqual(h3Spec.supportedResolutions, ['720p', '1080p']);
    assert.equal(h3Spec.defaultResolution, '720p');
    assert.deepEqual(h3Spec.pricingMatrix, {
      '720p': { audio: 8, silent: 8 },
      '1080p': { audio: 13, silent: 13 },
    });
    assert.deepEqual(h3Spec.quotaMultipliers, { '720p': 1, '1080p': 1.5 });

    const v1Models = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${custKey}` },
    }).then((r) => r.json() as Promise<any>);
    const v1VidIds = (v1Models.data as Array<any>).filter((m) => m.unitType === 'video').map((m) => m.id);
    assert.deepEqual(v1VidIds.sort(), ['omni-1.2-flash', 'veo-3.1-lite']);

    // 校验防倒挂套餐自动联动：
    // - video_lite（Veo 3.1 Lite = 10 积分/条）仅含 veo-3.1-lite，绝不纳入 8 秒等效 24 积分的 omni-1.2-flash！
    // - video_fast & video_all 自动纳入 omni-1.2-flash 并移除已下架的 veo-3.1-fast！
    const store2 = await cust.req('GET', '/api/public/store');
    const prods2 = store2.json.products as Array<any>;
    const pVidLite = prods2.find((p) => p.id === 'prod_vid_60');
    const pVidFast = prods2.find((p) => p.id === 'prod_vid_300');
    const pVidAll = prods2.find((p) => p.id === 'prod_vid_1200');
    assert.deepEqual(pVidLite.allowedModels, ['veo-3.1-lite']);
    assert.equal(pVidLite.allowedModels.includes('omni-1.2-flash'), false, '高价 Omni 绝不可落入低价 video_lite 桶');
    assert.deepEqual(pVidFast.allowedModels.sort(), ['omni-1.2-flash', 'veo-3.1-lite']);
    assert.deepEqual(pVidAll.allowedModels.sort(), ['omni-1.2-flash', 'veo-3.1-lite']);

    // 校验被软下架的 veo-3.1-fast 记录完整保留且锁价未丢
    const fastRow = queryOne<any>(ctx.db, "SELECT status, price_per_unit_cents, price_locked FROM models WHERE id = 'veo-3.1-fast'")!;
    assert.equal(fastRow.status, 'inactive');
    assert.equal(fastRow.price_per_unit_cents, 135);
    assert.equal(fastRow.price_locked, 1);

    // 5. 上游再次加回 Veo 3.1 - Fast -> 自动恢复上架且严格保留 price_locked=1 的 135 分自定义定价！
    mockUpstream.videoModels = ['Veo 3.1 - Lite', 'Omni 1.2 Flash', 'Veo 3.1 - Fast'];
    const syncReactivate = await admin.req('POST', `/api/admin/channels/${videoChId}/sync`, { body: {} });
    assert.equal(syncReactivate.status, 200);
    assert.deepEqual(syncReactivate.json.reactivated, ['veo-3.1-fast']);
    const fastRestored = queryOne<any>(ctx.db, "SELECT status, price_per_unit_cents, price_locked FROM models WHERE id = 'veo-3.1-fast'")!;
    assert.equal(fastRestored.status, 'active');
    assert.equal(fastRestored.price_per_unit_cents, 135, '恢复上线绝不得覆盖已锁定的运营改价');
    assert.equal(fastRestored.price_locked, 1);

    // 6. 上游临时 502 故障保护：绝不误下架任何在售模型！
    mockUpstream.videoStatus = 502;
    const sync502 = await admin.req('POST', `/api/admin/channels/${videoChId}/sync`, { body: {} });
    assert.equal(sync502.status, 200);
    assert.equal(sync502.json.ok, false);
    assert.equal(sync502.json.httpStatus, 502);
    assert.deepEqual(sync502.json.deactivated, []);
    const activeAfter502 = ((await cust.req('GET', '/api/public/models')).json.models as Array<any>)
      .filter((m) => m.unitType === 'video')
      .map((m) => m.id)
      .sort();
    assert.deepEqual(activeAfter502, ['omni-1.2-flash', 'veo-3.1-fast', 'veo-3.1-lite']);

    // 上游临时返回空数组 [] 保护：绝不误下架任何在售模型！
    mockUpstream.videoStatus = 200;
    mockUpstream.videoModels = [];
    const syncEmpty = await admin.req('POST', `/api/admin/channels/${videoChId}/sync`, { body: {} });
    assert.equal(syncEmpty.status, 200);
    assert.equal(syncEmpty.json.ok, true);
    assert.deepEqual(syncEmpty.json.deactivated, []);
    const activeAfterEmpty = ((await cust.req('GET', '/api/public/models')).json.models as Array<any>)
      .filter((m) => m.unitType === 'video')
      .map((m) => m.id)
      .sort();
    assert.deepEqual(activeAfterEmpty, ['omni-1.2-flash', 'veo-3.1-fast', 'veo-3.1-lite']);

    // 7. 渠道级过滤白名单与黑名单透传验证（fetch-models）
    mockUpstream.videoModels = ['Veo 3.1 - Lite', 'Omni 1.2 Flash', 'Veo 3.1 - Fast'];
    const fetchInc = await admin.req('POST', '/api/admin/channels/fetch-models', {
      body: {
        baseUrl: 'https://video-a.sync-mock.test/',
        channelType: 'video',
        modelFilterInclude: 'omni',
      },
    });
    assert.equal(fetchInc.status, 200);
    assert.deepEqual(fetchInc.json.models, ['Omni 1.2 Flash']);

    const fetchExc = await admin.req('POST', '/api/admin/channels/fetch-models', {
      body: {
        baseUrl: 'https://video-a.sync-mock.test/',
        channelType: 'video',
        modelFilterExclude: 'omni',
      },
    });
    assert.equal(fetchExc.status, 200);
    assert.deepEqual(fetchExc.json.models, ['Veo 3.1 - Lite', 'Veo 3.1 - Fast']);

    // 8. 备选渠道接管 + 停用/删除渠道自动收口测试：
    // 先创建备选视频渠道（包含 Veo 3.1 - Lite），并同步其发现列表
    const chBackup = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'Video-Backup',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://video-backup.sync-mock.test/',
        discoveredModels: ['Veo 3.1 - Lite'],
        autoSyncEnabled: true,
      },
    });
    assert.equal(chBackup.status, 201);
    const backupChId = chBackup.json.channel.id as string;

    // 把 veo-3.1-lite 的主渠道留给 videoChId，备选指向 backupChId
    await admin.req('PATCH', '/api/admin/models/veo-3.1-lite', {
      body: { channel_id: videoChId, fallback_channel_id: backupChId },
    });

    // 停用主渠道 videoChId：
    // - veo-3.1-lite 有备选渠道 backupChId -> 自动切换至 backupChId 保持 active！
    // - omni-1.2-flash & veo-3.1-fast 独享主渠道 -> 自动软下架为 inactive！
    const disableRes = await admin.req('PATCH', `/api/admin/channels/${videoChId}`, {
      body: { enabled: false },
    });
    assert.equal(disableRes.status, 200);
    assert.ok(disableRes.json.reconcileResult);
    assert.ok(disableRes.json.reconcileResult.deactivated.includes('omni-1.2-flash'));
    assert.ok(disableRes.json.reconcileResult.deactivated.includes('veo-3.1-fast'));
    assert.ok(
      disableRes.json.reconcileResult.switched.some(
        (s: any) => s.modelId === 'veo-3.1-lite' && s.newChannelId === backupChId
      )
    );

    const activeAfterDisable = ((await cust.req('GET', '/api/public/models')).json.models as Array<any>)
      .filter((m) => m.unitType === 'video')
      .map((m) => m.id);
    assert.deepEqual(activeAfterDisable, ['veo-3.1-lite']);

    // 删除备选渠道 backupChId -> 独享的 veo-3.1-lite 自动软下架，且外键检查 0 异常！
    const delBackup = await admin.req('DELETE', `/api/admin/channels/${backupChId}`);
    assert.equal(delBackup.status, 200);
    assert.ok(delBackup.json.reconcileResult.deactivated.includes('veo-3.1-lite'));
    const activeAfterDelete = ((await cust.req('GET', '/api/public/models')).json.models as Array<any>).filter(
      (m) => m.unitType === 'video'
    );
    assert.equal(activeAfterDelete.length, 0);
    assert.equal(ctx.db.prepare('PRAGMA foreign_key_check').all().length, 0);
  });
});
