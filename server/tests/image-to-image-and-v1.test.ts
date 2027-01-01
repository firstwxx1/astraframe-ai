import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { execute } from '../src/db/connection.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import type { UpstreamHttpTransport } from '../src/services/upstreamAdapter.js';

// 最小有效 MP4 字节流（供模拟上游视频下载返回）
const TINY_MP4_BUF = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65,
]);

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
    opts: {
      body?: unknown;
      rawBody?: Buffer;
      contentType?: string;
      headers?: Record<string, string>;
      skipCsrf?: boolean;
      rawBinary?: boolean;
    } = {}
  ): Promise<{ status: number; json: any; text: string; buf: Buffer; headers: Headers }> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const ck = this.cookieHeader();
    if (ck) headers.Cookie = ck;
    if (!opts.skipCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
      const csrf = this.cookies.get('pf_csrf');
      if (csrf && !headers['X-CSRF-Token']) headers['X-CSRF-Token'] = csrf;
    }

    let body: BodyInit | undefined;
    if (opts.rawBody !== undefined) {
      headers['Content-Type'] = opts.contentType || 'application/octet-stream';
      body = new Uint8Array(opts.rawBody);
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = opts.contentType || 'application/json';
      body = JSON.stringify(opts.body);
    }

    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers,
      body,
      redirect: 'manual',
    });
    this.captureCookies(res);
    const buf = Buffer.from(await res.arrayBuffer());
    if (opts.rawBinary) {
      return { status: res.status, json: null, text: '', buf, headers: res.headers };
    }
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

interface RecordedEditsCall {
  url: string;
  headers: Record<string, string>;
  isFormData: boolean;
  model: string | null;
  prompt: string | null;
  size: string | null;
  n: string | null;
  images: Array<{ type: string; size: number; magicHex: string }>;
}

interface RecordedJsonCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function normalizeHeadersRecord(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k.toLowerCase()] = v;
    }
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

async function pollV1VideoTask(
  client: TestHttpClient,
  apiKey: string,
  taskId: string,
  timeoutMs = 15_000
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await client.req('GET', `/api/v1/videos/tasks/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    assert.equal(res.status, 200, `轮询视频任务失败: ${res.status} ${res.text}`);
    last = res.json;
    if (last?.status === 'succeeded' || last?.status === 'failed') {
      return last;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`轮询 /api/v1/videos/tasks/${taskId} 超时，最后状态: ${JSON.stringify(last)}`);
}

async function pollBatchUntilTerminal(
  client: TestHttpClient,
  batchId: string,
  timeoutMs = 15_000
): Promise<{ batch: any; items: any[] }> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await client.req('GET', `/api/console/batches/${encodeURIComponent(batchId)}`);
    assert.equal(res.status, 200, `查询批次失败: ${res.status} ${res.text}`);
    last = res.json;
    const status = res.json?.batch?.status;
    if (
      status === 'completed' ||
      status === 'partial_failed' ||
      status === 'failed' ||
      status === 'cancelled'
    ) {
      return res.json;
    }
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`轮询批次超时 (${batchId})，最后状态: ${JSON.stringify(last?.batch)}`);
}

describe('PrismForge AI — 真实图生图 /v1/images/edits、开放 API /api/v1/* 多图/首尾帧 与 Batch Studio 垫图画幅全链路测试', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;

  let garmentPngBuf: Buffer;
  let garmentPngDataUrl: string;
  let patternWebpBuf: Buffer;
  let portraitOutputPngBuf: Buffer;
  let portraitOutputPngB64: string;

  const mockState = {
    editsReturn404: false,
    editsCalls: [] as RecordedEditsCall[],
    generationsCalls: [] as RecordedJsonCall[],
    videoCalls: [] as RecordedJsonCall[],
  };

  function resetMockCalls(): void {
    mockState.editsCalls.length = 0;
    mockState.generationsCalls.length = 0;
    mockState.videoCalls.length = 0;
  }

  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.mock-i2i.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async (url: string, init: RequestInit) => {
      const headers = normalizeHeadersRecord(init.headers);

      if (url === 'https://img.mock-i2i.test/v1/models') {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'gpt-image-2', object: 'model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://vid.mock-i2i.test/v1/models') {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'Veo 3.1 - Lite', object: 'model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://img.mock-i2i.test/v1/images/edits' && init.method === 'POST') {
        const isFormData = init.body instanceof FormData;
        const images: Array<{ type: string; size: number; magicHex: string }> = [];
        let model: string | null = null;
        let prompt: string | null = null;
        let size: string | null = null;
        let n: string | null = null;

        if (isFormData) {
          const fd = init.body as FormData;
          model = typeof fd.get('model') === 'string' ? (fd.get('model') as string) : null;
          prompt = typeof fd.get('prompt') === 'string' ? (fd.get('prompt') as string) : null;
          size = typeof fd.get('size') === 'string' ? (fd.get('size') as string) : null;
          n = typeof fd.get('n') === 'string' ? (fd.get('n') as string) : null;
          for (const entry of fd.getAll('image')) {
            if (entry instanceof Blob) {
              const ab = await entry.arrayBuffer();
              const buf = Buffer.from(ab);
              images.push({
                type: entry.type,
                size: buf.length,
                magicHex: buf.subarray(0, 4).toString('hex'),
              });
            }
          }
        }

        mockState.editsCalls.push({
          url,
          headers,
          isFormData,
          model,
          prompt,
          size,
          n,
          images,
        });

        if (mockState.editsReturn404) {
          return new Response(
            JSON.stringify({ error: { message: 'Endpoint /v1/images/edits not found' } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } }
          );
        }

        const count = Math.max(1, Math.min(8, Number(n || 1)));
        const data = Array.from({ length: count }, () => ({ b64_json: portraitOutputPngB64 }));
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://img.mock-i2i.test/v1/images/generations' && init.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        mockState.generationsCalls.push({ url, headers, body });
        const count = Math.max(1, Math.min(8, Number(body.n || 1)));
        const data = Array.from({ length: count }, () => ({ b64_json: portraitOutputPngB64 }));
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://vid.mock-i2i.test/v1/videos/generations' && init.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        mockState.videoCalls.push({ url, headers, body });
        return new Response(
          JSON.stringify({
            id: `upvid_i2i_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
            status: 'completed',
            output: {
              video_url: 'https://vid.mock-i2i.test/files/result.mp4',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://vid.mock-i2i.test/files/result.mp4' && init.method === 'GET') {
        return new Response(new Uint8Array(TINY_MP4_BUF), {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' },
        });
      }

      return new Response('not found', { status: 404 });
    },
  };

  let userA: TestHttpClient;
  let userB: TestHttpClient;
  let anonClient: TestHttpClient;
  let orgAId: string;
  let projectAId: string;
  let garmentAssetAId: string;
  let patternAssetAId: string;
  let privateAssetBId: string;
  let apiKeyA: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-i2i-v1-'));

    // 全程使用 Buffer 输入给 sharp，规避 Windows 临时目录文件句柄缓存导致清理 EPERM
    garmentPngBuf = await sharp({
      create: { width: 96, height: 128, channels: 4, background: { r: 214, g: 72, b: 64, alpha: 1 } },
    })
      .png({ compressionLevel: 6 })
      .toBuffer();
    garmentPngDataUrl = `data:image/png;base64,${garmentPngBuf.toString('base64')}`;

    patternWebpBuf = await sharp({
      create: { width: 80, height: 80, channels: 4, background: { r: 30, g: 136, b: 229, alpha: 1 } },
    })
      .webp({ quality: 85 })
      .toBuffer();

    // 真实 1024x1536 竖版纯色 PNG（压缩体积仅几 KB，精准校验 sharp 元数据宽高回填）
    portraitOutputPngBuf = await sharp({
      create: { width: 1024, height: 1536, channels: 4, background: { r: 24, g: 92, b: 224, alpha: 1 } },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    portraitOutputPngB64 = portraitOutputPngBuf.toString('base64');

    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'i2i.db'),
        mediaDir: path.join(tmpDir, 'media'),
        nodeEnv: 'test',
        skipDotEnv: true,
        videoJobStepDelayMs: 15,
      },
      { upstreamTransport: mockTransport }
    );
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('server bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    anonClient = new TestHttpClient(baseUrl);

    // 管理员登录并创建模拟图像/视频 OpenAI 兼容渠道，绑定至 gpt-image-2 与 veo-3.1-lite
    const admin = new TestHttpClient(baseUrl);
    const adminLogin = await admin.req('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(adminLogin.status, 200, `管理员登录失败: ${adminLogin.text}`);

    const imgChannelRes = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'Mock I2I Image Channel',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: 'https://img.mock-i2i.test/v1',
        api_key: 'sk-mock-img-secret',
        auto_sync_enabled: false,
      },
    });
    assert.equal(imgChannelRes.status, 201, `创建图像渠道失败: ${imgChannelRes.text}`);
    const imgChannelId = imgChannelRes.json.channel.id as string;

    const vidChannelRes = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'Mock I2I Video Channel',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://vid.mock-i2i.test/v1',
        api_key: 'sk-mock-vid-secret',
        auto_sync_enabled: false,
      },
    });
    assert.equal(vidChannelRes.status, 201, `创建视频渠道失败: ${vidChannelRes.text}`);
    const vidChannelId = vidChannelRes.json.channel.id as string;

    execute(
      ctx.db,
      `UPDATE models SET channel_id = ?, provider_type = 'openai_compatible', upstream_model_id = 'gpt-image-2' WHERE id = 'gpt-image-2'`,
      imgChannelId
    );
    execute(
      ctx.db,
      `UPDATE models SET channel_id = ?, provider_type = 'openai_compatible', upstream_model_id = 'Veo 3.1 - Lite' WHERE id = 'veo-3.1-lite'`,
      vidChannelId
    );

    // 注册租户 A 与租户 B，并充值积分
    userA = new TestHttpClient(baseUrl);
    const regA = await userA.req('POST', '/api/auth/register', {
      body: {
        org_name: '服装电商主图工作室 A',
        name: '设计师A',
        email: 'i2i-a@studio.test',
        password: 'I2i#StudioA2026!',
      },
    });
    assert.equal(regA.status, 201, `注册 A 失败: ${regA.text}`);
    orgAId = regA.json.organization.id as string;

    execute(
      ctx.db,
      'UPDATE organizations SET balance_cents = 50000, updated_at = ? WHERE id = ?',
      new Date().toISOString(),
      orgAId
    );

    userB = new TestHttpClient(baseUrl);
    const regB = await userB.req('POST', '/api/auth/register', {
      body: {
        org_name: '竞品服装工作室 B',
        name: '设计师B',
        email: 'i2i-b@studio.test',
        password: 'I2i#StudioB2026!',
      },
    });
    assert.equal(regB.status, 201, `注册 B 失败: ${regB.text}`);

    // 为用户 A 创建 Flow 项目并上传 2 张参考图素材（PNG + WebP），为用户 B 上传 1 张私有素材
    const projA = await userA.req('POST', '/api/flow/projects', {
      body: { title: '春季女装竖版画册', aspect_ratio: '9:16' },
    });
    assert.equal(projA.status, 201, `创建项目失败: ${projA.text}`);
    projectAId = projA.json.project.id as string;

    const upA1 = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: garmentPngBuf,
      contentType: 'image/png',
      headers: {
        'X-Asset-Name': encodeURIComponent('珊瑚红春季风衣'),
        'X-Asset-Category': 'object',
        'X-Project-Id': projectAId,
        'X-Asset-Description': encodeURIComponent('双排扣收腰风衣正面图'),
      },
    });
    assert.equal(upA1.status, 201, `上传 A1 失败: ${upA1.text}`);
    garmentAssetAId = upA1.json.asset.id as string;

    const upA2 = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: patternWebpBuf,
      contentType: 'image/webp',
      headers: {
        'X-Asset-Name': encodeURIComponent('钴蓝织纹面料细节'),
        'X-Asset-Category': 'style',
        'X-Project-Id': projectAId,
      },
    });
    assert.equal(upA2.status, 201, `上传 A2 失败: ${upA2.text}`);
    patternAssetAId = upA2.json.asset.id as string;

    const upB = await userB.req('POST', '/api/flow/assets/upload', {
      rawBody: garmentPngBuf,
      contentType: 'image/png',
      headers: {
        'X-Asset-Name': encodeURIComponent('租户B未发布新品'),
        'X-Asset-Category': 'object',
      },
    });
    assert.equal(upB.status, 201, `上传 B 失败: ${upB.text}`);
    privateAssetBId = upB.json.asset.id as string;

    // 为用户 A 签发开放 API Key（pf_live_...）
    const keyRes = await userA.req('POST', '/api/console/keys', {
      body: {
        name: 'I2I 自动化脚本密钥',
        scopes: ['images:generate', 'videos:generate', 'billing:read'],
        rate_limit_rpm: 120,
      },
    });
    assert.equal(keyRes.status, 201, `创建 API Key 失败: ${keyRes.text}`);
    apiKeyA = keyRes.json.plain_key as string;
    assert.ok(apiKeyA.startsWith('pf_live_'), '客户端密钥必须以 pf_live_ 开头');
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. openai_compatible 携带 2 张参考图真实调用 /v1/images/edits（FormData 双 Blob + size=1024x1536 + 无错误 Content-Type + sharp 真实尺寸回填），404 优雅回落 /v1/images/generations 并记录 reference_images 降级', async () => {
    resetMockCalls();
    mockState.editsReturn404 = false;

    const res = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'create_image',
        model_id: 'gpt-image-2',
        prompt: '欧洲女模特身穿珊瑚红春季风衣，保留面料纹理与纽扣细节，巴黎清晨自然光街拍',
        aspect_ratio: '9:16',
        resolution: '1024x1024',
        count: 1,
        ingredient_asset_ids: [garmentAssetAId, patternAssetAId],
      },
    });
    assert.equal(res.status, 201, `Flow 多图垫图生成失败: ${res.status} ${res.text}`);
    const job = res.json.jobs?.[0];
    assert.ok(job, '应返回生成的任务记录');
    assert.equal(job.status, 'succeeded');

    // 验证真实调用 /v1/images/edits multipart FormData 而非 JSON /v1/images/generations
    assert.equal(mockState.editsCalls.length, 1, '带参考图必须优先调用上游 /v1/images/edits');
    assert.equal(mockState.generationsCalls.length, 0, '/v1/images/edits 成功时不得重复调用 /v1/images/generations');

    const editCall = mockState.editsCalls[0];
    assert.equal(editCall.isFormData, true, '请求体必须为原生 FormData');
    assert.equal(editCall.model, 'gpt-image-2');
    assert.equal(editCall.size, '1024x1536', '9:16 竖版画幅应映射为 1024x1536');
    assert.equal(editCall.n, '1');
    assert.equal(editCall.images.length, 2, 'FormData 必须携带 2 张 image Blob');
    assert.equal(editCall.images[0].type, 'image/png');
    assert.equal(editCall.images[0].magicHex, '89504e47', '第 1 张参考图必须为真实 PNG 字节');
    assert.equal(editCall.images[1].type, 'image/webp');
    assert.equal(editCall.images[1].magicHex, '52494646', '第 2 张参考图必须为真实 WebP 字节');

    // 严禁携带手动 Content-Type: application/json（留给 fetch 自动生成 multipart boundary）
    assert.equal(
      'content-type' in editCall.headers,
      false,
      `multipart 请求严禁残留手动 Content-Type 头，实际 headers: ${JSON.stringify(editCall.headers)}`
    );
    assert.equal(editCall.headers['authorization'], 'Bearer sk-mock-img-secret');

    // 未发生 reference_images 降级，且 sharp 精准探测真实竖版宽高 1024x1536
    const topDegraded: string[] = Array.isArray(res.json.degraded_fields) ? res.json.degraded_fields : [];
    const jobDegraded: string[] = Array.isArray(job.params?.degraded_fields) ? job.params.degraded_fields : [];
    assert.equal(topDegraded.includes('reference_images'), false, '成功走 /v1/images/edits 不应包含 reference_images 降级');
    assert.equal(jobDegraded.includes('reference_images'), false);
    assert.equal(job.outputs[0].width, 1024, '应通过 sharp 探测并回填真实图片宽度 1024');
    assert.equal(job.outputs[0].height, 1536, '应通过 sharp 探测并回填真实图片高度 1536');

    // 模拟上游 /v1/images/edits 返回 404，验证优雅回落 JSON /v1/images/generations 并记录 degraded_fields 含 reference_images
    resetMockCalls();
    mockState.editsReturn404 = true;

    const fallbackRes = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'create_image',
        model_id: 'gpt-image-2',
        prompt: '影棚级竖版风衣穿搭海报',
        aspect_ratio: '9:16',
        resolution: '1024x1024',
        count: 1,
        ingredient_asset_ids: [garmentAssetAId, patternAssetAId],
      },
    });
    mockState.editsReturn404 = false;

    assert.equal(fallbackRes.status, 201, `404 回落 JSON 生成失败: ${fallbackRes.status} ${fallbackRes.text}`);
    assert.equal(mockState.editsCalls.length, 1, '应先尝试 /v1/images/edits');
    assert.equal(mockState.generationsCalls.length, 1, '404 后应自动平滑回落 JSON /v1/images/generations');
    assert.equal(mockState.generationsCalls[0].body.size, '1024x1536');

    const fbJob = fallbackRes.json.jobs?.[0];
    assert.equal(fbJob.status, 'succeeded');
    assert.ok(
      Array.isArray(fallbackRes.json.degraded_fields) &&
        fallbackRes.json.degraded_fields.includes('reference_images'),
      `404 回落必须在 degraded_fields 中记录 reference_images，实际: ${JSON.stringify(fallbackRes.json.degraded_fields)}`
    );
    assert.ok(
      Array.isArray(fbJob.params?.degraded_fields) &&
        fbJob.params.degraded_fields.includes('reference_images')
    );
  });

  it('2. 开放 API /api/v1/*：account/balance 积分字段、images/generations & images/edits & videos/generations（PNG data URL + 同租户 asset_id）全链路，SVG/SSRF 严格 400、跨租户 asset_id 严格 403', async () => {
    const authHeader = { Authorization: `Bearer ${apiKeyA}` };

    // 2.1 GET /api/v1/account/balance 同时返回 credits / frozen_credits 与向后兼容的 balance_cents / frozen_cents
    const balRes = await anonClient.req('GET', '/api/v1/account/balance', { headers: authHeader });
    assert.equal(balRes.status, 200, `查询余额失败: ${balRes.text}`);
    assert.equal(typeof balRes.json.credits, 'number');
    assert.equal(typeof balRes.json.frozen_credits, 'number');
    assert.equal(balRes.json.credits, balRes.json.balance_cents);
    assert.equal(balRes.json.frozen_credits, balRes.json.frozen_cents);
    assert.ok(balRes.json.credits > 0);

    // 2.2 POST /api/v1/images/generations 传合法 PNG data URL + 同租户 asset_id + aspect_ratio=9:16
    resetMockCalls();
    const v1GenRes = await anonClient.req('POST', '/api/v1/images/generations', {
      headers: authHeader,
      body: {
        model: 'gpt-image-2',
        prompt: '商业大片：穿同款风衣的模特站在极简落地窗前',
        aspect_ratio: '9:16',
        reference_images: [garmentPngDataUrl, patternAssetAId],
        n: 1,
      },
    });
    assert.equal(v1GenRes.status, 200, `/api/v1/images/generations 失败: ${v1GenRes.status} ${v1GenRes.text}`);
    assert.equal(v1GenRes.json.status, 'succeeded');
    assert.equal(v1GenRes.json.aspect_ratio, '9:16');
    assert.equal(typeof v1GenRes.json.credits_used, 'number');
    assert.equal(typeof v1GenRes.json.credits_after, 'number');
    assert.equal(v1GenRes.json.degraded_fields.includes('reference_images'), false);
    assert.equal(v1GenRes.json.data.length, 1);
    assert.equal(v1GenRes.json.data[0].width, 1024);
    assert.equal(v1GenRes.json.data[0].height, 1536);
    assert.ok(String(v1GenRes.json.data[0].url).startsWith('/api/media/'));
    assert.ok(String(v1GenRes.json.data[0].thumbUrl).includes('variant=thumb'));
    assert.equal(mockState.editsCalls.length, 1);
    assert.equal(mockState.editsCalls[0].isFormData, true);
    assert.equal(mockState.editsCalls[0].images.length, 2);
    assert.equal(mockState.editsCalls[0].size, '1024x1536');
    assert.equal('content-type' in mockState.editsCalls[0].headers, false);

    // 2.3 POST /api/v1/images/edits 别名接口传 image(PNG data URL) + reference_images([同租户 asset_id])
    resetMockCalls();
    const v1EditRes = await anonClient.req('POST', '/api/v1/images/edits', {
      headers: authHeader,
      body: {
        model: 'gpt-image-2',
        prompt: '保持服装版型不变，背景切换为秋日银杏大道',
        aspect_ratio: '9:16',
        image: garmentPngDataUrl,
        reference_images: [patternAssetAId],
      },
    });
    assert.equal(v1EditRes.status, 200, `/api/v1/images/edits 失败: ${v1EditRes.status} ${v1EditRes.text}`);
    assert.equal(v1EditRes.json.status, 'succeeded');
    assert.equal(v1EditRes.json.degraded_fields.includes('reference_images'), false);
    assert.equal(mockState.editsCalls.length, 1);
    assert.equal(mockState.editsCalls[0].images.length, 2);
    assert.equal(mockState.editsCalls[0].size, '1024x1536');

    // 2.4 POST /api/v1/videos/generations 传首帧(PNG data URL) + 尾帧(asset_id) + 参考图(asset_id) + aspect_ratio=9:16
    resetMockCalls();
    const v1VidRes = await anonClient.req('POST', '/api/v1/videos/generations', {
      headers: authHeader,
      body: {
        model: 'veo-3.1-lite',
        prompt: '模特转身展示风衣下摆飘动，缓慢推镜',
        resolution: '720p',
        aspect_ratio: '9:16',
        duration_seconds: 4,
        with_audio: false,
        camera_motion: 'dolly_in',
        first_frame_image: garmentPngDataUrl,
        last_frame_image: garmentAssetAId,
        reference_images: [patternAssetAId],
      },
    });
    assert.equal(v1VidRes.status, 202, `/api/v1/videos/generations 失败: ${v1VidRes.status} ${v1VidRes.text}`);
    assert.ok(v1VidRes.json.task_id);
    assert.equal(v1VidRes.json.aspect_ratio, '9:16');
    assert.equal(typeof v1VidRes.json.frozen_credits, 'number');

    const vidDone = await pollV1VideoTask(anonClient, apiKeyA, v1VidRes.json.task_id as string);
    assert.equal(vidDone.status, 'succeeded', `视频任务应成功完成: ${JSON.stringify(vidDone)}`);
    assert.equal(vidDone.aspect_ratio, '9:16');
    assert.ok(String(vidDone.video_url || '').startsWith('/api/media/'), '应产出受控签名 video_url');
    assert.equal(mockState.videoCalls.length, 1);
    const upVidBody = mockState.videoCalls[0].body;
    assert.equal(upVidBody.aspect_ratio, '9:16');
    assert.equal(upVidBody.aspect, '9:16');
    assert.ok(String(upVidBody.first_frame_image || '').startsWith('data:image/png;base64,'));
    assert.ok(String(upVidBody.image || '').startsWith('data:image/png;base64,'));
    assert.ok(String(upVidBody.last_frame_image || '').startsWith('data:image/png;base64,'));
    assert.ok(Array.isArray(upVidBody.reference_images) && upVidBody.reference_images.length === 1);
    assert.ok(Array.isArray(upVidBody.images) && upVidBody.images.length === 1);

    // 2.5 安全拦截：SVG base64 / 伪装 PNG MIME 的 SVG / 外链 SSRF URL 一律 400；跨租户 asset_id 严格 403
    const svgB64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      'utf8'
    ).toString('base64');

    const svgMimeReject = await anonClient.req('POST', '/api/v1/images/edits', {
      headers: authHeader,
      body: {
        model: 'gpt-image-2',
        prompt: 'test svg reject',
        image: `data:image/svg+xml;base64,${svgB64}`,
      },
    });
    assert.equal(svgMimeReject.status, 400, `SVG data URL 必须返回 400，实际 ${svgMimeReject.status}`);
    assert.equal(svgMimeReject.json?.error?.code, 'UNSUPPORTED_IMAGE_FORMAT');

    const spoofedSvgReject = await anonClient.req('POST', '/api/v1/images/generations', {
      headers: authHeader,
      body: {
        model: 'gpt-image-2',
        prompt: 'test spoofed svg reject',
        reference_images: [`data:image/png;base64,${svgB64}`],
      },
    });
    assert.equal(spoofedSvgReject.status, 400, `伪装 image/png 的 SVG 必须被魔数拦截返回 400，实际 ${spoofedSvgReject.status}`);
    assert.equal(spoofedSvgReject.json?.error?.code, 'INVALID_IMAGE_MAGIC_BYTES');

    const ssrfUrlReject = await anonClient.req('POST', '/api/v1/videos/generations', {
      headers: authHeader,
      body: {
        model: 'veo-3.1-lite',
        prompt: 'test ssrf reject',
        first_frame_image: 'http://169.254.169.254/latest/meta-data/',
      },
    });
    assert.equal(ssrfUrlReject.status, 400, `外链 SSRF URL 必须返回 400，实际 ${ssrfUrlReject.status}`);
    assert.equal(ssrfUrlReject.json?.error?.code, 'EXTERNAL_IMAGE_URL_FORBIDDEN');

    for (const [endpoint, payload] of [
      [
        '/api/v1/images/generations',
        { model: 'gpt-image-2', prompt: 'cross tenant img', reference_images: [privateAssetBId] },
      ],
      [
        '/api/v1/images/edits',
        { model: 'gpt-image-2', prompt: 'cross tenant edit', image: privateAssetBId },
      ],
      [
        '/api/v1/videos/generations',
        { model: 'veo-3.1-lite', prompt: 'cross tenant vid', first_frame_image: privateAssetBId },
      ],
    ] as const) {
      const crossRes = await anonClient.req('POST', endpoint, {
        headers: authHeader,
        body: payload,
      });
      assert.equal(
        crossRes.status,
        403,
        `${endpoint} 传入他人 asset_id 必须返回 403 ASSET_FORBIDDEN，实际 ${crossRes.status}: ${crossRes.text}`
      );
      assert.equal(crossRes.json?.error?.code, 'ASSET_FORBIDDEN');
    }
  });

  it('3. 批量并发做图工厂（Batch Studio）：支持 aspect_ratio=9:16 + reference_asset_ids 真实触发 /v1/images/edits 多图表单、详情回传带签名 thumbUrl 的 reference_assets，跨租户参考图严格 403 拦截', async () => {
    resetMockCalls();
    mockState.editsReturn404 = false;

    const createRes = await userA.req('POST', '/api/console/batches', {
      body: {
        title: '春季风衣多场景竖版批量跑量',
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        aspect_ratio: '9:16',
        reference_asset_ids: [garmentAssetAId, patternAssetAId],
        concurrency: 2,
        prompts: [
          '欧美女模特穿同款风衣在米兰拱廊街拍，自然柔光',
          '同款风衣极简白底影棚正面细节图，高清织物纹理',
        ],
      },
    });
    assert.equal(createRes.status, 202, `批量建单失败: ${createRes.status} ${createRes.text}`);
    assert.equal(createRes.json.batch.aspect_ratio, '9:16');
    assert.equal(createRes.json.batch.aspectRatio, '9:16');
    assert.deepEqual(createRes.json.batch.reference_asset_ids, [garmentAssetAId, patternAssetAId]);
    assert.equal(createRes.json.batch.reference_assets.length, 2);

    const batchId = createRes.json.batch.id as string;
    const done = await pollBatchUntilTerminal(userA, batchId);

    assert.equal(done.batch.status, 'completed', `批次应全部成功: ${JSON.stringify(done.batch)}`);
    assert.equal(done.batch.succeeded_items, 2);
    assert.equal(done.batch.aspect_ratio, '9:16');
    assert.equal(done.batch.aspectRatio, '9:16');
    assert.equal(done.batch.reference_assets.length, 2);

    // 校验每条 reference_assets 均含签名 thumbUrl 且可实际拉取到 WebP 缩略图
    for (const refAsset of done.batch.reference_assets) {
      assert.ok(refAsset.id && refAsset.name);
      assert.ok(String(refAsset.url).startsWith('/api/media/') && String(refAsset.url).includes('sig='));
      assert.ok(
        String(refAsset.thumbUrl).startsWith('/api/media/') &&
          String(refAsset.thumbUrl).includes('variant=thumb') &&
          String(refAsset.thumbUrl).includes('sig='),
        `reference_assets 必须包含有效签名 thumbUrl，实际: ${JSON.stringify(refAsset)}`
      );
      const thumbRes = await anonClient.req('GET', refAsset.thumbUrl, { rawBinary: true });
      assert.equal(thumbRes.status, 200, `签名 thumbUrl 必须可直接读取，实际 ${thumbRes.status}`);
      assert.equal(thumbRes.headers.get('content-type'), 'image/webp');
    }

    // 校验所有批次项均真实走 /v1/images/edits multipart FormData（双参考图 + 1024x1536 + 无错误 Content-Type）
    assert.equal(mockState.editsCalls.length, 2, '2 条批量提示词均应走 /v1/images/edits');
    assert.equal(mockState.generationsCalls.length, 0);
    for (const call of mockState.editsCalls) {
      assert.equal(call.isFormData, true);
      assert.equal(call.images.length, 2);
      assert.equal(call.size, '1024x1536');
      assert.equal('content-type' in call.headers, false);
    }

    // 校验产出图元数据已通过 sharp 探测并回填真实竖版宽高 1024x1536
    assert.equal(done.items.length, 2);
    for (const item of done.items) {
      assert.equal(item.status, 'succeeded');
      assert.equal(item.width, 1024);
      assert.equal(item.height, 1536);
    }

    // 跨租户参考素材越权必须严格 403 ASSET_FORBIDDEN，不存在素材返回 400 ASSET_NOT_FOUND
    const crossBatchRes = await userA.req('POST', '/api/console/batches', {
      body: {
        title: '越权借用他人参考图',
        modelId: 'gpt-image-2',
        aspect_ratio: '9:16',
        reference_asset_ids: [privateAssetBId],
        prompts: ['尝试使用租户B的私有服装图'],
      },
    });
    assert.equal(
      crossBatchRes.status,
      403,
      `批量建单传入跨租户 reference_asset_ids 必须返回 403，实际 ${crossBatchRes.status}: ${crossBatchRes.text}`
    );
    assert.equal(crossBatchRes.json?.error?.code, 'ASSET_FORBIDDEN');

    const missingAssetBatchRes = await userA.req('POST', '/api/console/batches', {
      body: {
        title: '引用不存在素材',
        modelId: 'gpt-image-2',
        reference_asset_ids: ['fas_nonexistent_99999'],
        prompts: ['测试不存在素材'],
      },
    });
    assert.equal(missingAssetBatchRes.status, 400);
    assert.equal(missingAssetBatchRes.json?.error?.code, 'ASSET_NOT_FOUND');

    // 租户 B 无法查询租户 A 的批次详情（含 reference_assets）
    const crossDetail = await userB.req('GET', `/api/console/batches/${encodeURIComponent(batchId)}`);
    assert.equal(crossDetail.status, 404);
  });
});
