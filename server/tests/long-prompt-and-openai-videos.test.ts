import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import type { UpstreamHttpTransport } from '../src/services/upstreamAdapter.js';

const FAKE_MP4_BUF = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

class TestHttpClient {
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
    opts: { body?: unknown; headers?: Record<string, string>; rawBinary?: boolean } = {}
  ): Promise<{ status: number; json: any; text: string; buf?: Buffer }> {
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
    if (opts.rawBinary) {
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, json: null, text: '', buf };
    }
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

function getHeaderCaseInsensitive(
  headers: HeadersInit | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

async function pollAdminTestUntilDone(
  admin: TestHttpClient,
  testId: string,
  timeoutMs = 10_000
): Promise<{
  finalRes: { status: number; json: any; text: string };
  observedProgresses: number[];
  observedStages: string[];
}> {
  const deadline = Date.now() + timeoutMs;
  const observedProgresses: number[] = [];
  const observedStages: string[] = [];
  let lastRes: { status: number; json: any; text: string } | null = null;

  while (Date.now() < deadline) {
    const res = await admin.req('GET', `/api/admin/playground/test/${encodeURIComponent(testId)}`);
    assert.equal(res.status, 200);
    lastRes = res;
    if (typeof res.json?.progress === 'number') {
      observedProgresses.push(res.json.progress);
    }
    if (typeof res.json?.stage === 'string') {
      observedStages.push(res.json.stage);
    }
    if (res.json?.status === 'succeeded' || res.json?.status === 'failed') {
      return { finalRes: res, observedProgresses, observedStages };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`轮询异步实测任务超时 (${testId})，最后状态: ${JSON.stringify(lastRes?.json)}`);
}

describe('PrismForge AI — 超长影视剧本校验、OpenAI /v1/videos 双协议与异步 202 长视频实测', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;

  const H3_SECRET = 'sk-h3-secret-top-998877';
  const CDN_SECRET = 'sk-cdn-secret-must-not-leak';

  const mockState = {
    h3PollCount: 0,
    h3Transient502Left: 0,
    h3PollDelayMs: 0,
    h3ForceFail: false,
    h3GenerationsHits: 0,
    h3VideosSubmitBody: null as Record<string, unknown> | null,
    h3ContentAuthHeader: undefined as string | undefined,
    cdnGenerationsHits: 0,
    cdnDownloadAuthHeader: undefined as string | undefined,
    cdnDownloadHits: 0,
  };

  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.vidproto.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async (url: string, init: RequestInit) => {
      const method = (init.method || 'GET').toUpperCase();
      const auth = getHeaderCaseInsensitive(init.headers, 'Authorization');

      // --- h3 渠道（模拟标准 OpenAI /v1/videos + 瞬断 502 重试 + 同源 /content 鉴权下载）---
      if (url === 'https://h3.vidproto.test/v1/models' && method === 'GET') {
        assert.equal(auth, `Bearer ${H3_SECRET}`);
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'minimax-h3', object: 'model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://h3.vidproto.test/v1/videos/generations' && method === 'POST') {
        mockState.h3GenerationsHits += 1;
        return new Response(JSON.stringify({ error: { message: 'Method Not Allowed' } }), {
          status: 405,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://h3.vidproto.test/v1/videos' && method === 'POST') {
        assert.equal(auth, `Bearer ${H3_SECRET}`);
        if (mockState.h3ForceFail) {
          return new Response(
            JSON.stringify({
              error: { message: `upstream gateway rejected credential ${H3_SECRET} on node 10.0.0.8` },
            }),
            { status: 502, headers: { 'Content-Type': 'application/json' } }
          );
        }
        mockState.h3VideosSubmitBody = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        mockState.h3PollCount = 0;
        return new Response(
          JSON.stringify({ id: 'vid_h3_task_001', object: 'video', status: 'queued' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://h3.vidproto.test/v1/videos/vid_h3_task_001' && method === 'GET') {
        assert.equal(auth, `Bearer ${H3_SECRET}`);
        if (mockState.h3PollDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, mockState.h3PollDelayMs));
        }
        mockState.h3PollCount += 1;

        // 模拟轮询期间穿插临时 502 瞬断，验证上游适配器自动容错重试而不终止任务
        if (mockState.h3Transient502Left > 0) {
          mockState.h3Transient502Left -= 1;
          return new Response('<html>502 Bad Gateway</html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
          });
        }

        if (mockState.h3PollCount <= 3) {
          return new Response(
            JSON.stringify({ id: 'vid_h3_task_001', object: 'video', status: 'in_progress', progress: 55 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        // 标准 OpenAI /v1/videos/{id} 完成态不含 video_url，需要走 /content 端点下载
        return new Response(
          JSON.stringify({ id: 'vid_h3_task_001', object: 'video', status: 'completed', seconds: '10' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://h3.vidproto.test/v1/videos/vid_h3_task_001/content' && method === 'GET') {
        mockState.h3ContentAuthHeader = auth;
        if (auth !== `Bearer ${H3_SECRET}`) {
          return new Response('Unauthorized', { status: 401 });
        }
        return new Response(FAKE_MP4_BUF, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' },
        });
      }

      // --- h3-cdn 渠道（模拟 404 回退 /v1/videos + 跨源签名 CDN 下载，严禁携带渠道 Authorization）---
      if (url === 'https://h3-cdn.vidproto.test/v1/videos/generations' && method === 'POST') {
        mockState.cdnGenerationsHits += 1;
        return new Response(JSON.stringify({ error: 'Not Found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://h3-cdn.vidproto.test/v1/videos' && method === 'POST') {
        assert.equal(auth, `Bearer ${CDN_SECRET}`);
        return new Response(
          JSON.stringify({ id: 'vid_cdn_002', status: 'queued' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://h3-cdn.vidproto.test/v1/videos/vid_cdn_002' && method === 'GET') {
        assert.equal(auth, `Bearer ${CDN_SECRET}`);
        return new Response(
          JSON.stringify({
            id: 'vid_cdn_002',
            status: 'succeeded',
            video_url: 'https://r2-cdn.external.vidproto.test/renders/vid_cdn_002.mp4?sig=signed-ok',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (
        url === 'https://r2-cdn.external.vidproto.test/renders/vid_cdn_002.mp4?sig=signed-ok' &&
        method === 'GET'
      ) {
        mockState.cdnDownloadHits += 1;
        mockState.cdnDownloadAuthHeader = auth;
        return new Response(FAKE_MP4_BUF, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' },
        });
      }

      return new Response('not found', { status: 404 });
    },
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-vidproto-'));
    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'vidproto.db'),
        mediaDir: path.join(tmpDir, 'media'),
        nodeEnv: 'test',
        skipDotEnv: true,
        videoJobStepDelayMs: 25,
      },
      { upstreamTransport: mockTransport }
    );
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('server bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('5,000 字长中文分镜剧本在后台实测台、客户生成台与开放 API 全部正常通过，超 32,000 字仍严格返回 400', async () => {
    const segment = '【镜头分镜】清晨雨雾笼罩江南青石巷，无人机俯冲掠过黛瓦飞檐，摄影机缓慢推进至玻璃咖啡馆暖光窗台。';
    const storyboard5000 = segment.repeat(Math.ceil(5000 / segment.length)).slice(0, 5000);
    assert.equal(storyboard5000.length, 5000);
    const neg3200 = '低画质、模糊、水印、过曝、文字畸变、画面撕裂、帧率卡顿、人物手指异常。'.repeat(100).slice(0, 3200);
    assert.equal(neg3200.length, 3200);
    const prompt32001 = '镜'.repeat(32001);
    const neg4001 = '杂'.repeat(4001);

    const admin = new TestHttpClient(baseUrl);
    const loginAdmin = await admin.req('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(loginAdmin.status, 200);

    const org = new TestHttpClient(baseUrl);
    const loginOrg = await org.req('POST', '/api/auth/login', {
      body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' },
    });
    assert.equal(loginOrg.status, 200);

    // 发放客户开放 API Key
    const keyRes = await org.req('POST', '/api/console/keys', {
      body: {
        name: 'LongPromptTestKey',
        scopes: ['images:generate', 'videos:generate', 'billing:read'],
        rate_limit_rpm: 120,
      },
    });
    assert.equal(keyRes.status, 201);
    const liveKey = keyRes.json.plain_key as string;
    assert.ok(liveKey.startsWith('pf_live_'));

    // 1. 后台实测台 /api/admin/playground/test：5,000 字 + 3,200 字负向 + 8 秒封顶视频（显式 async: false 同步模式）
    const admVideoSyncOk = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'veo-3.1-lite',
        prompt: storyboard5000,
        negativePrompt: neg3200,
        resolution: '720p',
        durationSeconds: 8,
        async: false,
      },
    });
    assert.equal(admVideoSyncOk.status, 200);
    assert.equal(admVideoSyncOk.json.ok, true);
    assert.equal(admVideoSyncOk.json.async, false);
    assert.equal(admVideoSyncOk.json.media.length, 1);

    // 后台实测台超 32,000 字 / 超 4,000 字负向 / 超 8 秒均返回 400
    const admTooLong = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'veo-3.1-lite',
        prompt: prompt32001,
        durationSeconds: 5,
      },
    });
    assert.equal(admTooLong.status, 400);

    const admNegTooLong = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'image',
        targetType: 'model',
        modelId: 'gpt-image-2',
        prompt: storyboard5000,
        negativePrompt: neg4001,
      },
    });
    assert.equal(admNegTooLong.status, 400);

    const admDurationTooLong = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'veo-3.1-lite',
        prompt: '超长时长边界测试',
        durationSeconds: 9,
      },
    });
    assert.equal(admDurationTooLong.status, 400);

    // 2. 客户生成台 /api/console/playground/image & /video
    const conImgOk = await org.req('POST', '/api/console/playground/image', {
      body: {
        model_id: 'gpt-image-2',
        prompt: storyboard5000,
        negative_prompt: neg3200,
        resolution: '1024x1024',
        n: 1,
      },
    });
    assert.equal(conImgOk.status, 201);
    assert.equal(conImgOk.json.job.prompt.length, 5000);

    const conVidOk = await org.req('POST', '/api/console/playground/video', {
      body: {
        model_id: 'veo-3.1-lite',
        prompt: storyboard5000,
        negative_prompt: neg3200,
        resolution: '720p',
        duration_seconds: 5,
      },
    });
    assert.equal(conVidOk.status, 202);
    assert.equal(conVidOk.json.job.prompt.length, 5000);

    // 客户生成台与开放 API 严格 8 秒封顶：9 秒必须返回 400
    const conVidOverCap = await org.req('POST', '/api/console/playground/video', {
      body: {
        model_id: 'veo-3.1-lite',
        prompt: '超过 8 秒封顶测试',
        resolution: '720p',
        duration_seconds: 9,
      },
    });
    assert.equal(conVidOverCap.status, 400);

    const conVidTooLong = await org.req('POST', '/api/console/playground/video', {
      body: {
        model_id: 'veo-3.1-lite',
        prompt: prompt32001,
        resolution: '720p',
        duration_seconds: 5,
      },
    });
    assert.equal(conVidTooLong.status, 400);

    const conImgNegTooLong = await org.req('POST', '/api/console/playground/image', {
      body: {
        model_id: 'gpt-image-2',
        prompt: '正常提示词',
        negative_prompt: neg4001,
      },
    });
    assert.equal(conImgNegTooLong.status, 400);

    // 3. 客户开放 API /api/v1/images/generations & /api/v1/videos/generations
    const apiClient = new TestHttpClient(baseUrl);
    const v1ImgOk = await apiClient.req('POST', '/api/v1/images/generations', {
      headers: { Authorization: `Bearer ${liveKey}` },
      body: {
        model: 'gpt-image-2',
        prompt: storyboard5000,
        negative_prompt: neg3200,
        resolution: '1024x1024',
        n: 1,
      },
    });
    assert.equal(v1ImgOk.status, 200);

    const v1VidOk = await apiClient.req('POST', '/api/v1/videos/generations', {
      headers: { Authorization: `Bearer ${liveKey}` },
      body: {
        model: 'veo-3.1-lite',
        prompt: storyboard5000,
        negative_prompt: neg3200,
        resolution: '720p',
        duration_seconds: 4,
      },
    });
    assert.equal(v1VidOk.status, 202);

    const v1VidTooLong = await apiClient.req('POST', '/api/v1/videos/generations', {
      headers: { Authorization: `Bearer ${liveKey}` },
      body: {
        model: 'veo-3.1-lite',
        prompt: prompt32001,
        duration_seconds: 4,
      },
    });
    assert.equal(v1VidTooLong.status, 400);

    const v1ImgNegTooLong = await apiClient.req('POST', '/api/v1/images/generations', {
      headers: { Authorization: `Bearer ${liveKey}` },
      body: {
        model: 'gpt-image-2',
        prompt: 'ok',
        negative_prompt: neg4001,
      },
    });
    assert.equal(v1ImgNegTooLong.status, 400);
  });

  it('异步 202 视频实测、502 瞬断自动容错重试、实时进度推进、权限门禁与 OpenAI /v1/videos 双协议全闭环', async () => {
    const admin = new TestHttpClient(baseUrl);
    const loginAdmin = await admin.req('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(loginAdmin.status, 200);

    const customer = new TestHttpClient(baseUrl);
    const loginCust = await customer.req('POST', '/api/auth/login', {
      body: { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' },
    });
    assert.equal(loginCust.status, 200);
    const anon = new TestHttpClient(baseUrl);

    // 1. 创建 h3 视频渠道（刻意填入误配的生图模板，验证适配器自动纠偏补全视频参数并移除 n）
    const createH3 = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'h3',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://h3.vidproto.test/v1',
        auth_header: 'Authorization',
        auth_prefix: 'Bearer ',
        api_key: H3_SECRET,
        request_template: {
          model: '{{model}}',
          prompt: '{{prompt}}',
          n: '{{count}}',
          size: '{{resolution}}',
        },
        response_mapping: {},
        cost_per_unit_cents: 45,
        weight: 100,
        timeout_ms: 240000,
        enabled: true,
        autoSyncEnabled: true,
        discoveredModels: ['minimax-h3'],
      },
    });
    assert.equal(createH3.status, 201);
    const h3Id = createH3.json.channel.id as string;

    // 渠道连通性测试接受 5,000 字 prompt 且拒绝 32,001 字
    const longPrompt = '星际列车穿越极光冰原的长镜头分镜描写，光影层次分明。'.repeat(210).slice(0, 5000);
    const chTestOk = await admin.req('POST', `/api/admin/channels/${h3Id}/test`, {
      body: { mode: 'connectivity', prompt: longPrompt },
    });
    assert.equal(chTestOk.status, 200);
    assert.equal(chTestOk.json.ok, true);

    const chTestTooLong = await admin.req('POST', `/api/admin/channels/${h3Id}/test`, {
      body: { mode: 'connectivity', prompt: '超'.repeat(32001) },
    });
    assert.equal(chTestTooLong.status, 400);

    // 2. 默认异步视频实测（注入 2 次临时 502 瞬断 + 35ms 轮询延时以便观测中间进度）
    //    验证：秒返 202 -> 权鉴门禁(401/403/400/404) -> 穿越 2 次 502 瞬断 -> 轮询 succeeded -> Range 206 播放 MP4
    mockState.h3Transient502Left = 2;
    mockState.h3PollDelayMs = 35;
    mockState.h3ForceFail = false;

    const submitStart = Date.now();
    const h3Submit = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'channel',
        channelId: h3Id,
        upstreamModel: 'minimax-h3',
        prompt: longPrompt,
        resolution: '1080p',
        durationSeconds: 8,
      },
    });
    const submitElapsed = Date.now() - submitStart;
    assert.equal(h3Submit.status, 202, '视频实测默认应立即返回 HTTP 202 异步受理');
    assert.ok(submitElapsed < 1000, `异步提交响应应极速返回，实际耗时 ${submitElapsed}ms`);
    assert.equal(h3Submit.json.ok, true);
    assert.equal(h3Submit.json.async, true);
    assert.equal(h3Submit.json.status, 'processing');
    assert.ok(/^admtest_[a-f0-9]{16,32}$/.test(h3Submit.json.testId));
    assert.ok(h3Submit.json.progress >= 5 && h3Submit.json.progress < 100);
    assert.ok(typeof h3Submit.json.stage === 'string' && h3Submit.json.stage.length > 0);
    const asyncTestId = h3Submit.json.testId as string;

    // 轮询接口严格权限门禁与参数校验
    const unauthPoll = await anon.req('GET', `/api/admin/playground/test/${asyncTestId}`);
    assert.equal(unauthPoll.status, 401);
    const custPoll = await customer.req('GET', `/api/admin/playground/test/${asyncTestId}`);
    assert.equal(custPoll.status, 403);
    const badIdPoll = await admin.req('GET', '/api/admin/playground/test/invalid_id_format');
    assert.equal(badIdPoll.status, 400);
    assert.equal(badIdPoll.json?.error?.code, 'INVALID_TEST_ID');
    const missingPoll = await admin.req('GET', '/api/admin/playground/test/admtest_000000000000000000000000');
    assert.equal(missingPoll.status, 404);
    assert.equal(missingPoll.json?.error?.code, 'TEST_TASK_NOT_FOUND');

    // 轮询直至成功
    const { finalRes: h3Done, observedProgresses } = await pollAdminTestUntilDone(admin, asyncTestId);
    assert.equal(h3Done.json.ok, true);
    assert.equal(h3Done.json.status, 'succeeded');
    assert.equal(h3Done.json.progress, 100);
    assert.equal(h3Done.json.media.length, 1);
    assert.equal(h3Done.json.media[0].mimeType, 'video/mp4');
    assert.ok(!h3Done.text.includes(H3_SECRET), '响应不得泄露上游明文密钥');
    assert.ok(observedProgresses.includes(100), '最终进度应达到 100');
    assert.ok(mockState.h3Transient502Left === 0, '应已完整穿越 2 次 502 瞬断并重试成功');

    // 验证 405 回退、生图模板纠偏与同源 /content 鉴权头
    assert.equal(mockState.h3GenerationsHits, 1, '应先尝试 /v1/videos/generations 遇到 405 后回退');
    assert.ok(mockState.h3VideosSubmitBody, '应回退提交至 POST /v1/videos');
    assert.equal(mockState.h3VideosSubmitBody.prompt, longPrompt);
    assert.equal(mockState.h3VideosSubmitBody.model, 'minimax-h3');
    assert.equal('n' in mockState.h3VideosSubmitBody, false, '误配生图模板中的 n 字段应被自动移除');
    assert.ok(
      mockState.h3VideosSubmitBody.duration_seconds !== undefined ||
        mockState.h3VideosSubmitBody.seconds !== undefined,
      '应自动补全视频时长字段 duration_seconds / seconds'
    );
    assert.equal(
      mockState.h3ContentAuthHeader,
      `Bearer ${H3_SECRET}`,
      '同源 /v1/videos/{id}/content 下载必须携带渠道 Authorization 头'
    );

    // 校验落盘 MP4 可通过管理员受控媒体路由 Range 206 流式读取
    const mediaUrl = h3Done.json.media[0].url as string;
    const rangeRes = await admin.req('GET', mediaUrl, {
      headers: { Range: 'bytes=0-15' },
      rawBinary: true,
    });
    assert.equal(rangeRes.status, 206);
    assert.deepEqual(rangeRes.buf, FAKE_MP4_BUF.subarray(0, 16));

    // 3. 跨源签名 CDN 下载：404 回退 /v1/videos -> 完成态返回外部 CDN video_url -> 下载绝不附带渠道 Authorization
    const createCdn = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'h3-cdn',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://h3-cdn.vidproto.test/v1',
        auth_header: 'Authorization',
        auth_prefix: 'Bearer ',
        api_key: CDN_SECRET,
        cost_per_unit_cents: 50,
        weight: 90,
        timeout_ms: 240000,
        enabled: true,
        autoSyncEnabled: true,
        discoveredModels: ['minimax-h3-cdn'],
      },
    });
    assert.equal(createCdn.status, 201);
    const cdnChId = createCdn.json.channel.id as string;

    const cdnSubmit = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'channel',
        channelId: cdnChId,
        upstreamModel: 'minimax-h3-cdn',
        prompt: '跨源签名链接防密钥泄露测试',
        resolution: '720p',
        durationSeconds: 6,
      },
    });
    assert.equal(cdnSubmit.status, 202);
    const { finalRes: cdnDone } = await pollAdminTestUntilDone(admin, cdnSubmit.json.testId);
    assert.equal(cdnDone.json.ok, true);
    assert.equal(cdnDone.json.status, 'succeeded');
    assert.equal(mockState.cdnGenerationsHits, 1);
    assert.equal(mockState.cdnDownloadHits, 1);
    assert.equal(
      mockState.cdnDownloadAuthHeader,
      undefined,
      '跨源第三方 CDN 下载严禁携带上游渠道 Authorization 头'
    );

    // 4. 异步与同步模型模式上游 502 错误摘要严格脱敏（绝不泄露渠道绑定明文 Key 或内网 IP）
    mockState.h3PollDelayMs = 0;
    mockState.h3ForceFail = true;

    const asyncFailSubmit = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'minimax-h3',
        prompt: '测试异步模型模式上游报错密钥与内网脱敏',
        resolution: '720p',
        durationSeconds: 5,
      },
    });
    assert.equal(asyncFailSubmit.status, 202);
    const { finalRes: asyncFailDone } = await pollAdminTestUntilDone(admin, asyncFailSubmit.json.testId);
    assert.equal(asyncFailDone.json.status, 'failed');
    assert.equal(asyncFailDone.json.ok, false);
    assert.ok(!asyncFailDone.text.includes(H3_SECRET), '异步模型模式上游报错严禁泄露渠道明文密钥');
    assert.ok(!asyncFailDone.text.includes('10.0.0.8'), '异步模型模式上游报错严禁泄露内网 IP');

    const syncFailRun = await admin.req('POST', '/api/admin/playground/test', {
      body: {
        mode: 'video',
        targetType: 'model',
        modelId: 'minimax-h3',
        prompt: '测试同步兼容模式上游报错脱敏',
        resolution: '720p',
        durationSeconds: 5,
        async: false,
      },
    });
    assert.equal(syncFailRun.status, 502);
    assert.equal(syncFailRun.json.ok, false);
    assert.ok(!syncFailRun.text.includes(H3_SECRET), '同步兼容模式上游报错严禁泄露渠道明文密钥');
    assert.ok(!syncFailRun.text.includes('10.0.0.8'), '同步兼容模式上游报错严禁泄露内网 IP');
  });

  it('前端 HTML 入口严格禁用强缓存（GET/HEAD / 与 /admin 返回 no-cache, no-store, must-revalidate），/assets/* 返回 immutable', async () => {
    const distDir = path.join(tmpDir, 'mock-web-dist');
    const assetsDir = path.join(distDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>PrismForge</body></html>');
    fs.writeFileSync(path.join(assetsDir, 'index-abc123.js'), 'console.log("prismforge");');

    const staticCtx = createApp({
      dbPath: path.join(tmpDir, 'static-cache.db'),
      mediaDir: path.join(tmpDir, 'static-media'),
      webDistDir: distDir,
      nodeEnv: 'test',
      skipDotEnv: true,
    });
    const staticServer = http.createServer(staticCtx.app);
    await new Promise<void>((resolve) => staticServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = staticServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const staticBase = `http://127.0.0.1:${addr.port}`;

    try {
      for (const routePath of ['/', '/admin', '/console/playground']) {
        for (const method of ['GET', 'HEAD'] as const) {
          const res = await fetch(`${staticBase}${routePath}`, { method });
          assert.equal(res.status, 200, `${method} ${routePath} 应返回 200`);
          assert.equal(
            res.headers.get('cache-control'),
            'no-cache, no-store, must-revalidate',
            `${method} ${routePath} 必须严格返回 no-cache, no-store, must-revalidate`
          );
          assert.equal(res.headers.get('pragma'), 'no-cache');
          assert.equal(res.headers.get('expires'), '0');
        }
      }

      const assetRes = await fetch(`${staticBase}/assets/index-abc123.js`, { method: 'GET' });
      assert.equal(assetRes.status, 200);
      assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

      const missingAsset = await fetch(`${staticBase}/assets/not-exist-999.js`, { method: 'GET' });
      assert.equal(missingAsset.status, 404, '缺失的静态资源不得回落返回 index.html');
    } finally {
      await new Promise<void>((resolve) => staticServer.close(() => resolve()));
      staticCtx.close();
    }
  });
});
