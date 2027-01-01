import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { execute, queryAll, queryOne } from '../src/db/connection.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import { computeCrc32 } from '../src/services/zipBuilder.js';
import type { UpstreamHttpTransport } from '../src/services/upstreamAdapter.js';

/**
 * 在合法 PNG 的 IHDR 块之后构造并注入带 `<svg>` 与 `<?xml` 载荷的 C2PA `caBX` 块，
 * 复现真实 `gpt-image-2` / Photoshop / 相机导出的合法 PNG 元数据结构。
 */
function injectPngChunkAfterIhdr(pngBuf: Buffer, chunkType: string, payload: Buffer): Buffer {
  // PNG 8 字节签名 + 4 字节 IHDR 长度 + 4 字节 'IHDR' + IHDR 数据 + 4 字节 CRC
  const ihdrLen = pngBuf.readUInt32BE(8);
  const insertOffset = 8 + 4 + 4 + ihdrLen + 4;
  const typeBuf = Buffer.from(chunkType, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(payload.length, 0);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(computeCrc32(Buffer.concat([typeBuf, payload])), 0);
  return Buffer.concat([
    pngBuf.subarray(0, insertOffset),
    lenBuf,
    typeBuf,
    payload,
    crcBuf,
    pngBuf.subarray(insertOffset),
  ]);
}

const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_B64 = TINY_PNG_BUF.toString('base64');

// 最小有效 MP4 字节流（ftyp + moov 占位，供上游 mock 返回）
const TINY_MP4_BUF = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65,
]);

class FlowTestClient {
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

interface ParsedZipEntry {
  name: string;
  flags: number;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Buffer;
}

function parseStoreZip(buf: Buffer): ParsedZipEntry[] {
  assert.ok(buf.length >= 22, 'ZIP buffer 太短');
  assert.equal(buf.readUInt32LE(0), 0x04034b50, 'ZIP 必须以 PK\\x03\\x04 Local File Header 开头');

  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, '未找到 ZIP EOCD 记录 (0x06054b50)');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries: ParsedZipEntry[] = [];

  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, 'Central Directory Header 签名不匹配');
    const flags = buf.readUInt16LE(ptr + 8);
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');

    assert.equal(buf.readUInt32LE(localHeaderOffset), 0x04034b50, 'Local Header 签名不匹配');
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataStart, dataStart + compressedSize);

    entries.push({
      name,
      flags,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      data,
    });

    ptr += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

async function pollWorkspaceJobsUntilDone(
  client: FlowTestClient,
  projectId: string,
  jobIds: string[],
  timeoutMs = 15_000
): Promise<any[]> {
  const deadline = Date.now() + timeoutMs;
  const wanted = new Set(jobIds);
  let lastJobs: any[] = [];
  while (Date.now() < deadline) {
    const ws = await client.req('GET', `/api/flow/projects/${encodeURIComponent(projectId)}`);
    assert.equal(ws.status, 200);
    lastJobs = (ws.json?.jobs ?? []).filter((j: any) => wanted.has(j.id));
    if (
      lastJobs.length === wanted.size &&
      lastJobs.every((j: any) => j.status === 'succeeded' || j.status === 'failed')
    ) {
      return lastJobs;
    }
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`轮询 Flow 任务超时: ${JSON.stringify(lastJobs.map((j) => ({ id: j.id, status: j.status })))}`);
}

async function pollExportUntilTerminal(
  client: FlowTestClient,
  exportId: string,
  timeoutMs = 30_000
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await client.req('GET', `/api/flow/exports/${encodeURIComponent(exportId)}`);
    assert.equal(res.status, 200);
    last = res.json?.export;
    if (last && (last.status === 'succeeded' || last.status === 'failed')) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`轮询导出任务超时 (${exportId}): ${JSON.stringify(last)}`);
}

describe('PrismForge AI — Flow 创作工作室全链路自动化测试（项目/素材安全/多模式生成/时间轴/导出）', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;
  let validPngBuf: Buffer;
  let validWebpBuf: Buffer;

  // 记录模拟上游请求体，用于断言参数降级重试
  const upstreamVideoRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let rejectVideoExtendedFieldsOnce = false;

  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.mock-flow.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async (url: string, init: RequestInit) => {
      if (url === 'https://img.mock-flow.test/v1/models') {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'gpt-image-2', object: 'model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://vid.mock-flow.test/v1/models') {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'Veo 3.1 - Lite', object: 'model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://img.mock-flow.test/v1/images/generations' && init.method === 'POST') {
        const parsed = JSON.parse(String(init.body || '{}')) as { n?: number };
        const count = Math.max(1, Math.min(4, Number(parsed.n || 1)));
        const data = Array.from({ length: count }, () => ({ b64_json: TINY_PNG_B64 }));
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://vid.mock-flow.test/v1/videos/generations' && init.method === 'POST') {
        const parsed = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        upstreamVideoRequests.push({ url, body: parsed });
        // 模拟部分上游渠道不支持高级扩展字段（camera_motion / seed / reference_images），返回 400 触发适配器自动剥离降级重试
        if (
          rejectVideoExtendedFieldsOnce &&
          ('camera_motion' in parsed || 'seed' in parsed || 'reference_images' in parsed || 'first_frame_image' in parsed)
        ) {
          return new Response(
            JSON.stringify({ error: { message: 'unknown parameter: camera_motion / reference_images not supported' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            id: `upvid_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
            status: 'completed',
            video_url: 'https://vid.mock-flow.test/files/out.mp4',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://vid.mock-flow.test/files/out.mp4' && init.method === 'GET') {
        return new Response(new Uint8Array(TINY_MP4_BUF), {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' },
        });
      }

      return new Response('not found', { status: 404 });
    },
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-flow-studio-'));

    // 用 sharp 生成真实 64x64 PNG 与 WebP 供素材上传与抽帧兜底测试
    validPngBuf = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 37, g: 99, b: 235, alpha: 1 } },
    })
      .png()
      .toBuffer();

    validWebpBuf = await sharp({
      create: { width: 48, height: 48, channels: 4, background: { r: 5, g: 150, b: 105, alpha: 1 } },
    })
      .webp({ quality: 85 })
      .toBuffer();

    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'flow.db'),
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
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 共享测试态（在后续测试中递增复用）
  let userA: FlowTestClient;
  let userB: FlowTestClient;
  let orgAId: string;
  let projectAId: string;
  let uploadedPngAssetId: string;
  let uploadedWebpAssetId: string;
  let uploadedAssetUrlWithoutSig: string;
  let generatedImageJobId: string;
  let generatedVideoJobId: string;
  let generatedVideoJob2Id: string;

  it('1. 项目 CRUD、复制与严格多租户隔离（用户 B 无法读取/修改/删除用户 A 项目，缺失 CSRF 返回 403）', async () => {
    const anon = new FlowTestClient(baseUrl);
    assert.equal((await anon.req('GET', '/api/flow/projects')).status, 401);

    userA = new FlowTestClient(baseUrl);
    const regA = await userA.req('POST', '/api/auth/register', {
      body: {
        org_name: 'Flow 创意导演工作室 A',
        name: '导演A',
        email: 'flow-a@studio.test',
        password: 'Flow#DirectorA2026!',
      },
    });
    assert.equal(regA.status, 201);
    orgAId = regA.json.organization.id as string;

    // 为用户 A 充值 ¥500（50,000 分）供后续多模式生成真实扣费校验
    execute(
      ctx.db,
      'UPDATE organizations SET balance_cents = 50000, updated_at = ? WHERE id = ?',
      new Date().toISOString(),
      orgAId
    );

    userB = new FlowTestClient(baseUrl);
    const regB = await userB.req('POST', '/api/auth/register', {
      body: {
        org_name: 'Flow 竞品工作室 B',
        name: '导演B',
        email: 'flow-b@studio.test',
        password: 'Flow#DirectorB2026!',
      },
    });
    assert.equal(regB.status, 201);

    // 缺失 CSRF 写操作严格 403，客户端伪造价格字段严格 400
    const noCsrf = await userA.req('POST', '/api/flow/projects', {
      skipCsrf: true,
      body: { title: '无CSRF项目' },
    });
    assert.equal(noCsrf.status, 403);

    const tamperPrice = await userA.req('POST', '/api/flow/projects', {
      body: { title: '伪造价格', price_cents: 1 },
    });
    assert.equal(tamperPrice.status, 400);
    assert.equal(tamperPrice.json?.error?.code, 'CLIENT_PRICE_OVERRIDE_FORBIDDEN');

    // 创建项目 A
    const createRes = await userA.req('POST', '/api/flow/projects', {
      body: {
        title: '春季咖啡品牌 Tvc',
        description: '极光白昼极简风商业短片',
        aspect_ratio: '16:9',
      },
    });
    assert.equal(createRes.status, 201);
    assert.ok(createRes.json.project?.id);
    assert.equal(createRes.json.project.title, '春季咖啡品牌 Tvc');
    assert.equal(createRes.json.project.aspect_ratio, '16:9');
    projectAId = createRes.json.project.id as string;

    // 列表查询包含 ffmpegAvailable 布尔标记与新建项目
    const listA = await userA.req('GET', '/api/flow/projects');
    assert.equal(listA.status, 200);
    assert.equal(typeof listA.json.ffmpegAvailable, 'boolean');
    assert.ok(listA.json.projects.some((p: any) => p.id === projectAId));

    // 更新项目
    const patchRes = await userA.req('PATCH', `/api/flow/projects/${projectAId}`, {
      body: { title: '春季手冲咖啡大片', aspect_ratio: '9:16' },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.project.title, '春季手冲咖啡大片');
    assert.equal(patchRes.json.project.aspect_ratio, '9:16');

    // 复制项目并删除复制品
    const dupRes = await userA.req('POST', `/api/flow/projects/${projectAId}/duplicate`);
    assert.equal(dupRes.status, 201);
    const dupId = dupRes.json.project.id as string;
    assert.notEqual(dupId, projectAId);

    const delDup = await userA.req('DELETE', `/api/flow/projects/${dupId}`);
    assert.equal(delDup.status, 200);
    assert.equal(delDup.json.deleted, true);

    // 跨租户隔离：用户 B 不可见、不可读取/修改/复制/删除用户 A 的项目
    const listB = await userB.req('GET', '/api/flow/projects');
    assert.equal(listB.status, 200);
    assert.equal(listB.json.projects.some((p: any) => p.id === projectAId), false);

    for (const [m, p, b] of [
      ['GET', `/api/flow/projects/${projectAId}`, undefined],
      ['PATCH', `/api/flow/projects/${projectAId}`, { title: '越权篡改' }],
      ['POST', `/api/flow/projects/${projectAId}/duplicate`, undefined],
      ['DELETE', `/api/flow/projects/${projectAId}`, undefined],
    ] as const) {
      const r = await userB.req(m, p, b ? { body: b } : {});
      assert.ok(r.status === 403 || r.status === 404, `越权 ${m} ${p} 必须返回 403/404，实际 ${r.status}`);
    }
  });

  it('2. 素材上传安全测试：真实 PNG/WebP 成功且签名原图与 WebP 缩略图可访问；SVG/HTML/伪造 JPEG 严格 400 拒绝；跨租户 403/404', async () => {
    // 2.1 真实 PNG 二进制上传
    const upPng = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: validPngBuf,
      contentType: 'image/png',
      headers: {
        'X-Asset-Name': encodeURIComponent('主角咖啡师'),
        'X-Asset-Category': 'character',
        'X-Project-Id': projectAId,
        'X-Asset-Description': encodeURIComponent('身穿米白亚麻围裙的温和咖啡师'),
      },
    });
    assert.equal(upPng.status, 201, `PNG 上传失败: ${upPng.text}`);
    const pngAsset = upPng.json.asset;
    assert.ok(pngAsset?.id);
    assert.equal(pngAsset.name, '主角咖啡师');
    assert.equal(pngAsset.category, 'character');
    assert.equal(pngAsset.width, 64);
    assert.equal(pngAsset.height, 64);
    assert.ok(String(pngAsset.url).startsWith('/api/media/'));
    assert.ok(String(pngAsset.thumbUrl).includes('variant=thumb'));
    uploadedPngAssetId = pngAsset.id as string;
    uploadedAssetUrlWithoutSig = String(pngAsset.url).split('?')[0];

    // 通过签名 URL 可读取原图 PNG，通过 thumbUrl 可读取 WebP 缩略图
    const anon = new FlowTestClient(baseUrl);
    const origResp = await anon.req('GET', pngAsset.url, { rawBinary: true });
    assert.equal(origResp.status, 200);
    assert.deepEqual(origResp.buf.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const thumbResp = await anon.req('GET', pngAsset.thumbUrl, { rawBinary: true });
    assert.equal(thumbResp.status, 200);
    assert.equal(thumbResp.headers.get('content-type'), 'image/webp');
    assert.equal(thumbResp.buf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(thumbResp.buf.subarray(8, 12).toString('ascii'), 'WEBP');

    // 2.2 真实 WebP 二进制上传
    const upWebp = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: validWebpBuf,
      contentType: 'image/webp',
      headers: {
        'X-Asset-Name': encodeURIComponent('极简咖啡馆'),
        'X-Asset-Category': 'location',
        'X-Project-Id': projectAId,
      },
    });
    assert.equal(upWebp.status, 201, `WebP 上传失败: ${upWebp.text}`);
    uploadedWebpAssetId = upWebp.json.asset.id as string;

    // 2.2b 真实 C2PA / XMP 元数据 PNG（如 gpt-image-2 在前 512 字节内嵌 caBX c2pa.icon <svg> 与 <?xml）必须允许上传且经 sharp 重编码剥离所有 <svg>/<?xml 残留
    const c2paPayload = Buffer.from(
      'c2pa.icon\0image/svg+xml\0<?xml version="1.0"?><svg width="716" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      'utf8'
    );
    const c2paPngBuf = injectPngChunkAfterIhdr(validPngBuf, 'caBX', c2paPayload);
    assert.ok(
      c2paPngBuf.subarray(0, 512).toString('latin1').includes('<svg'),
      '测试样本前 512 字节应真实包含 C2PA <svg> 元数据'
    );
    const upC2pa = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: c2paPngBuf,
      contentType: 'image/png',
      headers: {
        'X-Asset-Name': encodeURIComponent('C2PA真实生成图'),
        'X-Asset-Category': 'style',
        'X-Project-Id': projectAId,
      },
    });
    assert.equal(upC2pa.status, 201, `携带 C2PA/XMP 元数据的合法 PNG 必须允许上传，实际: ${upC2pa.status} ${upC2pa.text}`);
    const cleanedC2paResp = await anon.req('GET', upC2pa.json.asset.url, { rawBinary: true });
    assert.equal(cleanedC2paResp.status, 200);
    assert.deepEqual(cleanedC2paResp.buf.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const cleanedLatin1 = cleanedC2paResp.buf.toString('latin1').toLowerCase();
    assert.equal(cleanedLatin1.includes('<svg'), false, 'sharp 重编码落盘后必须彻底剥离内嵌 <svg> 块');
    assert.equal(cleanedLatin1.includes('<?xml'), false, 'sharp 重编码落盘后必须彻底剥离内嵌 <?xml 块');
    await userA.req('DELETE', `/api/flow/assets/${upC2pa.json.asset.id}`);

    // 2.3 安全拒绝 SVG / HTML / 伪造 JPEG Magic Bytes（全部严格 400）
    const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const badSvg = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: svgPayload,
      contentType: 'application/octet-stream',
      headers: { 'X-Asset-Name': encodeURIComponent('evil.svg'), 'X-Asset-Category': 'ingredient' },
    });
    assert.equal(badSvg.status, 400, 'SVG 必须被 Magic Bytes 严格拦截返回 400');

    const htmlPayload = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>', 'utf8');
    const badHtml = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: htmlPayload,
      contentType: 'image/png',
      headers: { 'X-Asset-Name': encodeURIComponent('evil.html'), 'X-Asset-Category': 'ingredient' },
    });
    assert.equal(badHtml.status, 400, '伪装 Content-Type 为 image/png 的 HTML 必须返回 400');

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x11, 0x22, 0x33, 0x44]);
    const badJpeg = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: fakeJpeg,
      contentType: 'image/jpeg',
      headers: { 'X-Asset-Name': encodeURIComponent('corrupt.jpg'), 'X-Asset-Category': 'ingredient' },
    });
    assert.equal(badJpeg.status, 400, '伪造 JPEG Magic Bytes 无法通过 sharp 解码必须返回 400');

    // 2.4 跨租户越权访问素材媒体（无签名）与 API 篡改必须严格拦截
    const bMedia = await userB.req('GET', uploadedAssetUrlWithoutSig, { rawBinary: true });
    assert.equal(bMedia.status, 403, '跨租户无签名访问他人 Flow 素材必须返回 403');

    const bPatchAsset = await userB.req('PATCH', `/api/flow/assets/${uploadedPngAssetId}`, {
      body: { name: '抢占标签' },
    });
    assert.ok(bPatchAsset.status === 403 || bPatchAsset.status === 404);

    const bDelAsset = await userB.req('DELETE', `/api/flow/assets/${uploadedPngAssetId}`);
    assert.ok(bDelAsset.status === 403 || bDelAsset.status === 404);

    // 2.5 高危回归：跨租户 cover_url 签名 oracle 防护（用户 B 尝试把用户 A 的私有素材设为自己项目封面 -> 403 COVER_MEDIA_FORBIDDEN），以及禁 .svg/.zip（400）
    const projBRes = await userB.req('POST', '/api/flow/projects', {
      body: { title: '用户B测试项目', aspect_ratio: '16:9' },
    });
    assert.equal(projBRes.status, 201);
    const projBId = projBRes.json.project.id as string;

    const oracleCover = await userB.req('PATCH', `/api/flow/projects/${projBId}`, {
      body: { cover_url: uploadedAssetUrlWithoutSig },
    });
    assert.equal(oracleCover.status, 403, `跨租户 cover_url 必须被严格拦截，实际 ${oracleCover.status}: ${oracleCover.text}`);
    assert.equal(oracleCover.json?.error?.code, 'COVER_MEDIA_FORBIDDEN');

    const badSvgCover = await userB.req('PATCH', `/api/flow/projects/${projBId}`, {
      body: { cover_url: '/api/media/job_fake_1234/evil.svg' },
    });
    assert.equal(badSvgCover.status, 400, 'cover_url 严禁 .svg 后缀');

    const badZipCover = await userB.req('PATCH', `/api/flow/projects/${projBId}`, {
      body: { cover_url: '/api/media/fex_fake_1234/pack.zip' },
    });
    assert.equal(badZipCover.status, 400, 'cover_url 严禁 .zip 后缀');

    // 2.6 账户通用素材（project_id IS NULL，例如无项目时上传或从批量工厂导入）在项目工作区中可见
    const globalAssetUp = await userA.req('POST', '/api/flow/assets/upload', {
      rawBody: validPngBuf,
      contentType: 'image/png',
      headers: {
        'X-Asset-Name': encodeURIComponent('通用品牌Logo'),
        'X-Asset-Category': 'object',
      },
    });
    assert.equal(globalAssetUp.status, 201);
    assert.equal(globalAssetUp.json.asset.project_id, null);
    const globalAssetId = globalAssetUp.json.asset.id as string;

    const wsWithGlobal = await userA.req('GET', `/api/flow/projects/${projectAId}`);
    assert.equal(wsWithGlobal.status, 200);
    assert.ok(
      wsWithGlobal.json.assets.some((a: any) => a.id === globalAssetId),
      'project_id IS NULL 的账户通用素材必须在项目工作区 assets 中可见'
    );

    // 合法同租户封面设置应成功返回签名 cover_url
    const ownCover = await userA.req('PATCH', `/api/flow/projects/${projectAId}`, {
      body: { cover_url: uploadedAssetUrlWithoutSig },
    });
    assert.equal(ownCover.status, 200);
    assert.ok(String(ownCover.json.project.cover_url).includes('sig='));

    // 清理测试用的用户 B 项目
    await userB.req('DELETE', `/api/flow/projects/${projBId}`);
  });

  it('3. 多模式生成（create_image 2x 共享 stack_id、from-job 提升素材与编辑 @标签、text/frames/ingredients/extend/jump_to + 自动入轨 + 真实扣费 + degraded_fields）', async () => {
    const balBefore = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      orgAId
    )!.balance_cents;

    // 3.1 create_image (count=2 共享 stack_id)
    const imgGen = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'create_image',
        model_id: 'gpt-image-2',
        prompt: '日光洒进极简白瓷咖啡吧台，手冲壶缓慢注水',
        aspect_ratio: '16:9',
        resolution: '1024x1024',
        count: 2,
      },
    });
    assert.equal(imgGen.status, 201, `create_image 失败: ${imgGen.text}`);
    assert.ok(imgGen.json.stack_id);
    assert.ok(Array.isArray(imgGen.json.jobs) && imgGen.json.jobs.length >= 1);
    const imgJob = imgGen.json.jobs[0];
    assert.equal(imgJob.status, 'succeeded');
    assert.equal(imgJob.flow_mode, 'create_image');
    assert.equal(imgJob.stack_id, imgGen.json.stack_id);
    assert.equal(imgJob.outputs.length, 2, 'count=2 应生成 2 张候选图');
    assert.ok(imgJob.outputs[0].url && imgJob.outputs[0].thumbUrl);
    generatedImageJobId = imgJob.id as string;

    // 余额真实扣减（gpt-image-2 1024x1024 = 15 分/张 × 2 = 30 分）
    const balAfterImg = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      orgAId
    )!.balance_cents;
    assert.equal(balBefore - balAfterImg, 30, 'create_image 2 张应精确扣减 30 分');

    // 3.2 从已生成图像任务提升为素材（from-job），并修改 @标签名 / 分类 / 描述
    const promoted = await userA.req('POST', '/api/flow/assets/from-job', {
      body: {
        project_id: projectAId,
        job_id: generatedImageJobId,
        output_index: 0,
        name: '手冲咖啡吧台',
        category: 'style',
        description: '柔和自然光白瓷风格',
      },
    });
    assert.equal(promoted.status, 201, `from-job 失败: ${promoted.text}`);
    const promotedId = promoted.json.asset.id as string;
    assert.equal(promoted.json.asset.source_type, 'generated');

    const editedAsset = await userA.req('PATCH', `/api/flow/assets/${promotedId}`, {
      body: { name: '白瓷咖啡吧台Pro', category: 'location', description: '极光浅白影棚级手冲场景' },
    });
    assert.equal(editedAsset.status, 200);
    assert.equal(editedAsset.json.asset.name, '白瓷咖啡吧台Pro');
    assert.equal(editedAsset.json.asset.category, 'location');
    assert.equal(editedAsset.json.asset.description, '极光浅白影棚级手冲场景');

    // 跨租户不可用他人 asset_id 发起生成
    const crossAssetGen = await userB.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'frames_to_video',
        model_id: 'veo-3.1-lite',
        prompt: '越权借用素材',
        start_frame_asset_id: uploadedPngAssetId,
      },
    });
    assert.ok(crossAssetGen.status === 403 || crossAssetGen.status === 404);

    // 3.3 text_to_video (带 camera_motion + shot_framing + aspect_ratio + seed，count=2 共享 stack_id，内置引擎快速完成)
    const vidT2v = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'text_to_video',
        model_id: 'veo-3.1-lite',
        prompt: '清晨阳光穿透咖啡馆落地窗，热气袅袅升起',
        aspect_ratio: '16:9',
        resolution: '720p',
        duration_seconds: 4,
        with_audio: true,
        fps: 24,
        count: 2,
        seed: 20260419,
        camera_motion: 'dolly_in',
        shot_framing: 'medium_shot',
        auto_add_to_scene: true,
      },
    });
    assert.equal(vidT2v.status, 202, `text_to_video 失败: ${vidT2v.text}`);
    assert.equal(vidT2v.json.jobs.length, 2);
    assert.equal(vidT2v.json.jobs[0].stack_id, vidT2v.json.stack_id);
    assert.equal(vidT2v.json.jobs[1].stack_id, vidT2v.json.stack_id);
    assert.ok(Array.isArray(vidT2v.json.auto_added_clips) && vidT2v.json.auto_added_clips.length === 1, 'auto_add_to_scene=true 应自动入轨 1 个 clip');

    const t2vFinished = await pollWorkspaceJobsUntilDone(
      userA,
      projectAId,
      vidT2v.json.jobs.map((j: any) => j.id)
    );
    assert.equal(t2vFinished.every((j: any) => j.status === 'succeeded'), true);
    assert.equal(t2vFinished[0].params.camera_motion, 'dolly_in');
    assert.equal(t2vFinished[0].params.shot_framing, 'medium_shot');
    assert.equal(t2vFinished[0].params.seed, 20260419);
    generatedVideoJobId = t2vFinished[0].id as string;

    // 3.4 绑定模拟视频上游渠道并开启参数降级触发，验证 frames_to_video / ingredients_to_video / extend / jump_to 及 degraded_fields
    const admin = new FlowTestClient(baseUrl);
    assert.equal(
      (await admin.req('POST', '/api/admin/auth/login', {
        body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
      })).status,
      200
    );

    const chVid = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'Flow Mock Video',
        channel_type: 'video',
        protocol: 'openai_compatible',
        base_url: 'https://vid.mock-flow.test/v1',
        api_key: 'sk-flow-mock-video-secret',
        auto_sync_enabled: false,
      },
    });
    assert.equal(chVid.status, 201);
    const mockVidChannelId = chVid.json.channel.id as string;

    execute(
      ctx.db,
      `UPDATE models SET channel_id = ?, provider_type = 'openai_compatible', upstream_model_id = 'Veo 3.1 - Lite' WHERE id = 'veo-3.1-lite'`,
      mockVidChannelId
    );
    rejectVideoExtendedFieldsOnce = true;

    // frames_to_video（绑定首尾帧 asset_id）
    const framesGen = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'frames_to_video',
        model_id: 'veo-3.1-lite',
        prompt: '从咖啡师微笑平滑过渡到极简咖啡馆全景',
        resolution: '720p',
        duration_seconds: 4,
        with_audio: false,
        start_frame_asset_id: uploadedPngAssetId,
        end_frame_asset_id: uploadedWebpAssetId,
        camera_motion: 'pan_right',
        seed: 7788,
      },
    });
    assert.equal(framesGen.status, 202, `frames_to_video 失败: ${framesGen.text}`);
    const framesDone = await pollWorkspaceJobsUntilDone(userA, projectAId, [framesGen.json.jobs[0].id]);
    assert.equal(framesDone[0].status, 'succeeded', `上游不支持高级参数时必须自动剥离降级成功: ${JSON.stringify(framesDone[0])}`);
    assert.ok(
      Array.isArray(framesDone[0].params?.degraded_fields) && framesDone[0].params.degraded_fields.length > 0,
      `降级字段必须记录到 params.degraded_fields，实际: ${JSON.stringify(framesDone[0].params)}`
    );
    assert.equal(framesDone[0].params.start_frame_asset_id, uploadedPngAssetId);
    assert.equal(framesDone[0].params.end_frame_asset_id, uploadedWebpAssetId);

    // ingredients_to_video（绑定 2 个一致性素材）
    rejectVideoExtendedFieldsOnce = false;
    const ingGen = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'ingredients_to_video',
        model_id: 'veo-3.1-lite',
        prompt: '@主角咖啡师 在 @极简咖啡馆 微笑端出拿铁',
        resolution: '720p',
        duration_seconds: 4,
        with_audio: false,
        ingredient_asset_ids: [uploadedPngAssetId, uploadedWebpAssetId],
      },
    });
    assert.equal(ingGen.status, 202, `ingredients_to_video 失败: ${ingGen.text}`);
    const ingDone = await pollWorkspaceJobsUntilDone(userA, projectAId, [ingGen.json.jobs[0].id]);
    assert.equal(ingDone[0].status, 'succeeded');
    assert.deepEqual(ingDone[0].params.ingredient_asset_ids, [uploadedPngAssetId, uploadedWebpAssetId]);
    generatedVideoJob2Id = ingDone[0].id as string;

    // 恢复 veo-3.1-lite 为 builtin（以便后续导出/抽帧产出真实可被 ffmpeg 探测的内置视频或标准测试）
    execute(
      ctx.db,
      `UPDATE models SET channel_id = NULL, provider_type = 'builtin' WHERE id = 'veo-3.1-lite'`
    );

    // extend + auto_add_to_scene + insert_after_clip_id
    const firstClipId = vidT2v.json.auto_added_clips[0].id as string;
    const extGen = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'extend',
        model_id: 'veo-3.1-lite',
        prompt: '镜头继续缓慢推进至拉花特写',
        resolution: '720p',
        duration_seconds: 3,
        with_audio: false,
        start_frame_asset_id: uploadedPngAssetId,
        parent_job_id: generatedVideoJobId,
        auto_add_to_scene: true,
        insert_after_clip_id: firstClipId,
      },
    });
    assert.equal(extGen.status, 202, `extend 失败: ${extGen.text}`);
    assert.equal(extGen.json.jobs[0].parent_job_id, generatedVideoJobId);
    assert.equal(extGen.json.auto_added_clips.length, 1);

    // jump_to + auto_add_to_scene
    const jumpGen = await userA.req('POST', `/api/flow/projects/${projectAId}/generate`, {
      body: {
        flow_mode: 'jump_to',
        model_id: 'veo-3.1-lite',
        prompt: '跳切至窗外街道远景，@主角咖啡师 挥手致意',
        resolution: '720p',
        duration_seconds: 3,
        with_audio: false,
        ingredient_asset_ids: [uploadedPngAssetId],
        parent_job_id: generatedVideoJobId,
        auto_add_to_scene: true,
      },
    });
    assert.equal(jumpGen.status, 202, `jump_to 失败: ${jumpGen.text}`);
    await pollWorkspaceJobsUntilDone(userA, projectAId, [extGen.json.jobs[0].id, jumpGen.json.jobs[0].id]);

    // 核实余额确实因视频生成发生真实扣费且 > 0
    const balAfterVideos = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      orgAId
    )!.balance_cents;
    assert.ok(balAfterVideos < balAfterImg, `多模式视频生成必须真实扣费 (${balAfterVideos} < ${balAfterImg})`);
    assert.ok(balAfterVideos >= 0);
  });

  it('4. 收藏切换（favorite）、电影级提示词扩写（/prompt/enhance）与 AI 剧本拆镜（/storyboard/breakdown）', async () => {
    // 收藏切换与跨租户拒绝
    const favOn = await userA.req('PATCH', `/api/flow/jobs/${generatedImageJobId}/favorite`, {
      body: { is_favorite: true },
    });
    assert.equal(favOn.status, 200);
    assert.equal(favOn.json.is_favorite, true);

    const favOff = await userA.req('PATCH', `/api/flow/jobs/${generatedImageJobId}/favorite`, {
      body: { is_favorite: false },
    });
    assert.equal(favOff.status, 200);
    assert.equal(favOff.json.is_favorite, false);

    const favCross = await userB.req('PATCH', `/api/flow/jobs/${generatedImageJobId}/favorite`, {
      body: { is_favorite: true },
    });
    assert.ok(favCross.status === 403 || favCross.status === 404);

    // 提示词扩写（免扣费）
    const balBefore = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      orgAId
    )!.balance_cents;

    const enhanced = await userA.req('POST', '/api/flow/prompt/enhance', {
      body: {
        prompt: '咖啡师拉花特写',
        mode: 'ingredients_to_video',
        cameraMotion: 'dolly_in',
        shotFraming: 'close_up',
        aspectRatio: '16:9',
        ingredients: [{ name: '主角咖啡师', category: 'character', description: '米白亚麻围裙' }],
      },
    });
    assert.equal(enhanced.status, 200, `enhance 失败: ${enhanced.text}`);
    assert.ok(typeof enhanced.json.enhancedPrompt === 'string' && enhanced.json.enhancedPrompt.length > 10);
    assert.ok(enhanced.json.enhancedPrompt.includes('咖啡师拉花特写'), '扩写不得破坏用户原意');
    assert.ok(Array.isArray(enhanced.json.addedDirectives));

    // 剧本拆镜（3~12 镜，免扣费）
    const storyboard = await userA.req('POST', '/api/flow/storyboard/breakdown', {
      body: {
        concept: '一位年轻咖啡师在晨光中的极简白瓷咖啡馆制作手冲咖啡并迎接第一位客人',
        shotCount: 4,
        style: '商业广告',
        aspectRatio: '16:9',
        ingredients: [{ name: '主角咖啡师', category: 'character' }],
      },
    });
    assert.equal(storyboard.status, 200, `breakdown 失败: ${storyboard.text}`);
    assert.ok(typeof storyboard.json.title === 'string' && storyboard.json.title.length > 0);
    assert.equal(storyboard.json.shots.length, 4);
    for (let i = 0; i < 4; i++) {
      const s = storyboard.json.shots[i];
      assert.ok(typeof s.prompt === 'string' && s.prompt.length > 5);
      assert.ok(typeof s.shotFraming === 'string' && s.shotFraming.length > 0);
      assert.ok(typeof s.cameraMotion === 'string' && s.cameraMotion.length > 0);
      assert.ok(s.durationSec >= 2 && s.durationSec <= 15);
    }

    const balAfter = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      orgAId
    )!.balance_cents;
    assert.equal(balAfter, balBefore, '提示词扩写与剧本拆镜必须严格免费零扣费');
  });

  it('5. Scenebuilder 分镜时间轴：添加 clip、入出点 trim 合法与非法 400 校验、重排 reorder、删除 clip 与跨租户隔离', async () => {
    const initialClips = await userA.req('GET', `/api/flow/projects/${projectAId}/clips`);
    assert.equal(initialClips.status, 200);
    assert.ok(initialClips.json.clips.length >= 2);

    // 手动追加图像分镜 clip
    const addedClip = await userA.req('POST', `/api/flow/projects/${projectAId}/clips`, {
      body: {
        job_id: generatedImageJobId,
        output_index: 1,
        title: '结尾品牌定格帧',
        duration_sec: 4,
        trim_start_sec: 0,
        trim_end_sec: 3.5,
        transition: 'fade',
        notes: '渐隐落版',
      },
    });
    assert.equal(addedClip.status, 201, `添加 clip 失败: ${addedClip.text}`);
    const newClipId = addedClip.json.clip.id as string;

    // 合法微调 trim_start_sec / trim_end_sec
    const goodTrim = await userA.req('PATCH', `/api/flow/projects/${projectAId}/clips/${newClipId}`, {
      body: { trim_start_sec: 0.5, trim_end_sec: 3.0, title: '片尾定格' },
    });
    assert.equal(goodTrim.status, 200);
    assert.equal(goodTrim.json.clip.trim_start_sec, 0.5);
    assert.equal(goodTrim.json.clip.trim_end_sec, 3.0);

    // 非法 trim 区间（start >= end 或 end > duration_sec 或负值）必须 400 拒绝
    const badTrim1 = await userA.req('PATCH', `/api/flow/projects/${projectAId}/clips/${newClipId}`, {
      body: { trim_start_sec: 3.0, trim_end_sec: 2.0 },
    });
    assert.equal(badTrim1.status, 400);

    const badTrim2 = await userA.req('PATCH', `/api/flow/projects/${projectAId}/clips/${newClipId}`, {
      body: { trim_start_sec: 0, trim_end_sec: 99 },
    });
    assert.equal(badTrim2.status, 400);

    // 拖拽重排 reorder：把新增的片尾帧移到最前，验证 position 变为 0..n-1
    const allBeforeReorder = (await userA.req('GET', `/api/flow/projects/${projectAId}/clips`)).json.clips as any[];
    const reversedIds = [newClipId, ...allBeforeReorder.map((c) => c.id).filter((id) => id !== newClipId)];
    const reordered = await userA.req('PUT', `/api/flow/projects/${projectAId}/clips/reorder`, {
      body: { clip_ids: reversedIds },
    });
    assert.equal(reordered.status, 200);
    assert.equal(reordered.json.clips[0].id, newClipId);
    assert.equal(reordered.json.clips[0].position, 0);
    assert.equal(reordered.json.clips[1].position, 1);

    // 跨租户 B 不得读取/修改/删除用户 A 的分镜
    const bClips = await userB.req('GET', `/api/flow/projects/${projectAId}/clips`);
    assert.ok(bClips.status === 403 || bClips.status === 404);
    const bDelClip = await userB.req('DELETE', `/api/flow/projects/${projectAId}/clips/${newClipId}`);
    assert.ok(bDelClip.status === 403 || bDelClip.status === 404);

    // 删除该测试 clip（保留其余真实分镜供导出验证）
    const delClip = await userA.req('DELETE', `/api/flow/projects/${projectAId}/clips/${newClipId}`);
    assert.equal(delClip.status, 200);
    assert.equal(delClip.json.deleted, true);

    // 再加入 1 张真实图像 clip 保证导出包含图文混合或纯视频分镜
    const reAddImg = await userA.req('POST', `/api/flow/projects/${projectAId}/clips`, {
      body: {
        job_id: generatedImageJobId,
        output_index: 0,
        title: '高光分镜静帧',
        duration_sec: 3,
        trim_start_sec: 0,
        trim_end_sec: 3,
      },
    });
    assert.equal(reAddImg.status, 201);
  });

  it('6. 导出引擎（ZIP 分镜包异步导出 + PK 校验 + 跨租户拦截）与视频抽帧（ffmpeg / fallback_image_base64）', async () => {
    // 6.1 提交 ZIP 分镜包导出
    const createZip = await userA.req('POST', `/api/flow/projects/${projectAId}/exports`, {
      body: {
        export_type: 'zip',
        resolution: '720p',
        aspect_ratio: '16:9',
        fps: 24,
      },
    });
    assert.equal(createZip.status, 202, `创建 ZIP 导出失败: ${createZip.text}`);
    const zipExportId = createZip.json.export.id as string;

    // 跨租户 B 不可轮询用户 A 的导出记录
    const bExport = await userB.req('GET', `/api/flow/exports/${zipExportId}`);
    assert.ok(bExport.status === 403 || bExport.status === 404);

    const zipDone = await pollExportUntilTerminal(userA, zipExportId);
    assert.equal(zipDone.status, 'succeeded', `ZIP 导出应成功，实际: ${JSON.stringify(zipDone)}`);
    assert.ok(typeof zipDone.downloadUrl === 'string' && zipDone.downloadUrl.includes('/api/media/'));
    assert.ok(zipDone.downloadUrl.includes('storyboard_pack.zip'));

    // 下载 ZIP 并验证标准 PK 文件头、storyboard.json、script.md 与原媒体文件
    const anon = new FlowTestClient(baseUrl);
    const dlZip = await anon.req('GET', zipDone.downloadUrl, { rawBinary: true });
    assert.equal(dlZip.status, 200);
    assert.equal(dlZip.headers.get('content-type'), 'application/zip');
    const entries = parseStoreZip(dlZip.buf);
    const names = entries.map((e) => e.name);
    assert.ok(names.includes('storyboard.json'), `ZIP 应包含 storyboard.json，实际: ${JSON.stringify(names)}`);
    assert.ok(names.includes('script.md'), `ZIP 应包含 script.md，实际: ${JSON.stringify(names)}`);
    assert.ok(entries.length >= 3, 'ZIP 应包含至少 1 个分镜媒体文件 + storyboard.json + script.md');

    const sbJson = JSON.parse(entries.find((e) => e.name === 'storyboard.json')!.data.toString('utf8'));
    assert.equal(sbJson.project.id, projectAId);
    assert.ok(Array.isArray(sbJson.clips) && sbJson.clips.length >= 2);

    // 跨租户 B 不可无签名下载用户 A 的导出 ZIP
    const unsignedZipPath = String(zipDone.downloadUrl).split('?')[0];
    const bZipDl = await userB.req('GET', unsignedZipPath, { rawBinary: true });
    assert.equal(bZipDl.status, 403);

    // 6.2 根据环境是否具备 ffmpeg，自适应测试 MP4 拼接导出与视频尾帧抽帧
    const listExp = await userA.req('GET', `/api/flow/projects/${projectAId}/exports`);
    assert.equal(listExp.status, 200);
    const ffmpegAvailable = Boolean(listExp.json.ffmpegAvailable);

    if (ffmpegAvailable) {
      // 有 FFmpeg：测试服务端真实抽帧（若内置生成视频非完整编码流则测试兜底）与 MP4 导出
      const extFrame = await userA.req('POST', '/api/flow/assets/extract-frame', {
        body: {
          project_id: projectAId,
          job_id: generatedVideoJobId,
          timestamp_sec: 'last',
          name: '尾帧自动抽取',
          fallback_image_base64: validPngBuf.toString('base64'),
        },
      });
      assert.equal(extFrame.status, 201, `抽帧失败: ${extFrame.text}`);
      assert.ok(extFrame.json.asset?.id);
      assert.ok(['ffmpeg', 'client_canvas'].includes(extFrame.json.method));

      // 仅使用真实图像 clip 建子项目测试真实 FFmpeg 编码拼接 MP4（确保 100% 有效像素输入不依赖虚拟 mp4 帧）
      const mp4Proj = (
        await userA.req('POST', '/api/flow/projects', { body: { title: 'FFmpeg 真实拼接测试', aspect_ratio: '16:9' } })
      ).json.project;
      await userA.req('POST', `/api/flow/projects/${mp4Proj.id}/clips`, {
        body: { job_id: generatedImageJobId, output_index: 0, duration_sec: 2, trim_start_sec: 0, trim_end_sec: 2 },
      });
      await userA.req('POST', `/api/flow/projects/${mp4Proj.id}/clips`, {
        body: { job_id: generatedImageJobId, output_index: 1, duration_sec: 2, trim_start_sec: 0, trim_end_sec: 2 },
      });
      const mp4Exp = await userA.req('POST', `/api/flow/projects/${mp4Proj.id}/exports`, {
        body: { export_type: 'mp4', resolution: '720p', aspect_ratio: '16:9', fps: 24 },
      });
      assert.equal(mp4Exp.status, 202);
      const mp4Done = await pollExportUntilTerminal(userA, mp4Exp.json.export.id, 45_000);
      assert.equal(mp4Done.status, 'succeeded', `FFmpeg 可用时 MP4 拼接必须成功: ${JSON.stringify(mp4Done)}`);
      assert.ok(mp4Done.file_size_bytes > 1000);
      const dlMp4 = await anon.req('GET', mp4Done.downloadUrl, { rawBinary: true });
      assert.equal(dlMp4.status, 200);
      assert.equal(dlMp4.headers.get('content-type'), 'video/mp4');
      assert.ok(dlMp4.buf.includes(Buffer.from('ftyp')), 'MP4 必须包含有效 ftyp box');
    } else {
      // 无 FFmpeg 环境：验证 fallback_image_base64 安全抽帧（SVG base64 必须拒 400）+ MP4 导出返回清晰 failed 提示
      const badFallback = await userA.req('POST', '/api/flow/assets/extract-frame', {
        body: {
          project_id: projectAId,
          job_id: generatedVideoJob2Id,
          timestamp_sec: 'last',
          fallback_image_base64: Buffer.from('<svg></svg>').toString('base64'),
        },
      });
      assert.equal(badFallback.status, 400, '非法 fallback_image_base64 (SVG) 必须返回 400');

      const okFallback = await userA.req('POST', '/api/flow/assets/extract-frame', {
        body: {
          project_id: projectAId,
          job_id: generatedVideoJob2Id,
          timestamp_sec: 'last',
          name: '客户端尾帧兜底',
          fallback_image_base64: validPngBuf.toString('base64'),
        },
      });
      assert.equal(okFallback.status, 201, `fallback_image_base64 抽帧失败: ${okFallback.text}`);
      assert.equal(okFallback.json.method, 'client_canvas');
      assert.ok(okFallback.json.asset?.id);

      const mp4Exp = await userA.req('POST', `/api/flow/projects/${projectAId}/exports`, {
        body: { export_type: 'mp4', resolution: '720p', aspect_ratio: '16:9', fps: 24 },
      });
      assert.equal(mp4Exp.status, 202);
      const mp4Done = await pollExportUntilTerminal(userA, mp4Exp.json.export.id);
      assert.equal(mp4Done.status, 'failed');
      assert.ok(
        typeof mp4Done.error_message === 'string' && /ffmpeg|zip/i.test(mp4Done.error_message),
        `无 FFmpeg 时必须给出清晰中文/FFmpeg/ZIP 提示，实际: ${mp4Done.error_message}`
      );
    }
  });

  it('7. 任务软删除（DELETE /api/flow/jobs/:jobId）：工作区移除、关联分镜级联清理与位置重排、封面清理、磁盘清理、签名链接 404、账本与统计保留及跨租户拒绝', async () => {
    const delProjRes = await userA.req('POST', '/api/flow/projects', {
      body: { title: '删除任务验证项目', aspect_ratio: '16:9' },
    });
    assert.equal(delProjRes.status, 201);
    const delProjId = delProjRes.json.project.id as string;

    const genImg = async (prompt: string) => {
      const r = await userA.req('POST', `/api/flow/projects/${delProjId}/generate`, {
        body: {
          flow_mode: 'create_image',
          model_id: 'gpt-image-2',
          prompt,
          aspect_ratio: '16:9',
          resolution: '1024x1024',
          count: 1,
        },
      });
      assert.equal(r.status, 201, `生成图片失败: ${r.text}`);
      return r.json.jobs[0];
    };

    const job1 = await genImg('删除测试图像 1：海边日出');
    const job2 = await genImg('删除测试图像 2：雪山晚霞');
    const job3 = await genImg('删除测试图像 3：森林星空');

    // 将 job2 提升为素材，验证删除原任务后独立素材依然可读
    const promotedFromJob2 = await userA.req('POST', '/api/flow/assets/from-job', {
      body: { project_id: delProjId, job_id: job2.id, output_index: 0, name: '雪山参考素材' },
    });
    assert.equal(promotedFromJob2.status, 201);
    const promotedAssetUrl = promotedFromJob2.json.asset.url as string;

    // 依次将 3 个任务加入时间轴分镜（position 0, 1, 2）
    const c1 = (
      await userA.req('POST', `/api/flow/projects/${delProjId}/clips`, {
        body: { job_id: job1.id, output_index: 0, title: '片段1' },
      })
    ).json.clip;
    const c2 = (
      await userA.req('POST', `/api/flow/projects/${delProjId}/clips`, {
        body: { job_id: job2.id, output_index: 0, title: '片段2' },
      })
    ).json.clip;
    const c3 = (
      await userA.req('POST', `/api/flow/projects/${delProjId}/clips`, {
        body: { job_id: job3.id, output_index: 0, title: '片段3' },
      })
    ).json.clip;
    assert.deepEqual([c1.position, c2.position, c3.position], [0, 1, 2]);

    // 将 job2 图片设为项目封面
    const job2SignedUrl = job2.outputs[0].url as string;
    const setCoverRes = await userA.req('PATCH', `/api/flow/projects/${delProjId}`, {
      body: { cover_url: job2SignedUrl.split('?')[0] },
    });
    assert.equal(setCoverRes.status, 200);

    // 删除前确认签名媒体可访问、磁盘目录存在、账本与总览数据就绪
    const anon = new FlowTestClient(baseUrl);
    assert.equal((await anon.req('GET', job2SignedUrl, { rawBinary: true })).status, 200);
    const job2MediaDir = path.join(ctx.config.mediaDir, job2.id);
    assert.equal(fs.existsSync(job2MediaDir), true);

    const ledgerBefore = queryAll<{ id: string; billed_cents: number }>(
      ctx.db,
      'SELECT id, billed_cents FROM ledger_entries WHERE org_id = ? AND reference_id = ?',
      orgAId,
      job2.id
    );
    assert.ok(ledgerBefore.length >= 1, '删除前应存在对应的扣费账本记录');

    const overviewBefore = await userA.req('GET', '/api/console/overview');
    assert.equal(overviewBefore.status, 200);
    const totalJobsBefore = overviewBefore.json.kpis.total_jobs as number;

    // 跨租户删除必须返回 404
    const crossDel = await userB.req('DELETE', `/api/flow/jobs/${job2.id}`);
    assert.equal(crossDel.status, 404);
    assert.equal(crossDel.json?.error?.code, 'JOB_NOT_FOUND');

    // 缺失 CSRF 必须返回 403
    const noCsrfDel = await userA.req('DELETE', `/api/flow/jobs/${job2.id}`, { skipCsrf: true });
    assert.equal(noCsrfDel.status, 403);

    // 非法 output_index 参数必须返回 400 INVALID_OUTPUT_INDEX
    for (const badParam of ['abc', '-1', '101', '1.5']) {
      const badIdx = await userA.req('DELETE', `/api/flow/jobs/${job2.id}?output_index=${badParam}`);
      assert.equal(badIdx.status, 400, `output_index=${badParam} 必须返回 400`);
      assert.equal(badIdx.json?.error?.code, 'INVALID_OUTPUT_INDEX');
    }

    // 正式软删除 job2
    const delRes = await userA.req('DELETE', `/api/flow/jobs/${job2.id}`);
    assert.equal(delRes.status, 200, `删除任务失败: ${delRes.text}`);
    assert.equal(delRes.json.deleted, true);
    assert.equal(delRes.json.scope, 'single');
    assert.deepEqual(delRes.json.deleted_job_ids, [job2.id]);
    assert.deepEqual(delRes.json.removed_clip_ids, [c2.id]);
    assert.equal(delRes.json.skipped_active_count, 0);

    // 工作区不再返回 job2，时间轴仅剩 c1、c3 且 position 重排为 [0, 1]
    const wsAfter = await userA.req('GET', `/api/flow/projects/${delProjId}`);
    assert.equal(wsAfter.status, 200);
    const wsJobIds = (wsAfter.json.jobs as any[]).map((j) => j.id);
    assert.equal(wsJobIds.includes(job2.id), false);
    assert.equal(wsJobIds.includes(job1.id), true);
    assert.equal(wsJobIds.includes(job3.id), true);
    assert.equal(wsAfter.json.project.job_count, 2);

    const remainingClips = wsAfter.json.clips as any[];
    assert.equal(remainingClips.length, 2);
    assert.deepEqual(
      remainingClips.map((c) => ({ id: c.id, position: c.position })),
      [
        { id: c1.id, position: 0 },
        { id: c3.id, position: 1 },
      ]
    );

    // 项目的 cover_url 字段已清空，不再指向被删的 job2
    const projRow = queryOne<{ cover_url: string | null }>(
      ctx.db,
      'SELECT cover_url FROM flow_projects WHERE id = ?',
      delProjId
    );
    assert.equal(projRow?.cover_url, null);

    // 磁盘媒体目录已彻底清理，旧签名链接返回 404，但先前提升的独立素材仍可 200 访问
    assert.equal(fs.existsSync(job2MediaDir), false, '删除任务后磁盘媒体目录必须已清理');
    const signedAfter = await anon.req('GET', job2SignedUrl, { rawBinary: true });
    assert.equal(signedAfter.status, 404, '已删除任务的缓存签名媒体链接必须返回 404');
    assert.equal((await anon.req('GET', promotedAssetUrl, { rawBinary: true })).status, 200);

    // 账本记录与历史总览 KPI 完整保留，而控制台任务列表/详情/recent_jobs 不再展示已删任务
    const ledgerAfter = queryAll<{ id: string; billed_cents: number }>(
      ctx.db,
      'SELECT id, billed_cents FROM ledger_entries WHERE org_id = ? AND reference_id = ?',
      orgAId,
      job2.id
    );
    assert.deepEqual(ledgerAfter, ledgerBefore, '删除任务不得修改或删除账本记录');

    const dbJobRow = queryOne<{ deleted_at: string | null; actual_cost_cents: number; outputs_json: string }>(
      ctx.db,
      'SELECT deleted_at, actual_cost_cents, outputs_json FROM jobs WHERE id = ?',
      job2.id
    );
    assert.ok(dbJobRow?.deleted_at, 'jobs 表应保留审计行并写入 deleted_at');
    assert.equal(dbJobRow?.outputs_json, '[]');
    assert.ok((dbJobRow?.actual_cost_cents ?? 0) > 0, '历史扣费金额字段必须保留');

    const consoleJobDetail = await userA.req('GET', `/api/console/jobs/${job2.id}`);
    assert.equal(consoleJobDetail.status, 404);
    const consoleJobList = await userA.req('GET', '/api/console/jobs?limit=100');
    assert.equal(consoleJobList.status, 200);
    assert.equal((consoleJobList.json.jobs as any[]).some((j) => j.id === job2.id), false);

    const overviewAfter = await userA.req('GET', '/api/console/overview');
    assert.equal(overviewAfter.status, 200);
    assert.equal(overviewAfter.json.kpis.total_jobs, totalJobsBefore, '历史总任务数统计必须保持准确');
    assert.equal((overviewAfter.json.recent_jobs as any[]).some((j) => j.id === job2.id), false);

    // 针对已软删任务的二次删除/收藏/入轨/转素材全部返回 404
    assert.equal((await userA.req('DELETE', `/api/flow/jobs/${job2.id}`)).status, 404);
    assert.equal(
      (await userA.req('PATCH', `/api/flow/jobs/${job2.id}/favorite`, { body: { is_favorite: true } })).status,
      404
    );
    assert.equal(
      (await userA.req('POST', `/api/flow/projects/${delProjId}/clips`, { body: { job_id: job2.id } })).status,
      404
    );
    assert.equal(
      (await userA.req('POST', '/api/flow/assets/from-job', { body: { job_id: job2.id } })).status,
      404
    );

    // 校验审计日志已记录 flow.job.deleted
    const auditRow = queryOne<{ action: string; metadata_json: string }>(
      ctx.db,
      "SELECT action, metadata_json FROM audit_logs WHERE org_id = ? AND resource_id = ? AND action = 'flow.job.deleted'",
      orgAId,
      job2.id
    );
    assert.ok(auditRow, '必须写入 flow.job.deleted 审计日志');
  });

  it('8. 生成中任务（queued / processing）禁止删除返回 409 JOB_IN_PROGRESS；失败任务（failed）允许正常软删除', async () => {
    const activeProj = (
      await userA.req('POST', '/api/flow/projects', { body: { title: '进行中状态删除拦截测试' } })
    ).json.project;

    const gen = await userA.req('POST', `/api/flow/projects/${activeProj.id}/generate`, {
      body: {
        flow_mode: 'create_image',
        model_id: 'gpt-image-2',
        prompt: '状态机删除校验测试',
        resolution: '1024x1024',
        count: 1,
      },
    });
    assert.equal(gen.status, 201);
    const jobId = gen.json.jobs[0].id as string;

    // 模拟 queued 状态 -> 409 JOB_IN_PROGRESS
    execute(ctx.db, "UPDATE jobs SET status = 'queued' WHERE id = ?", jobId);
    const delQueued = await userA.req('DELETE', `/api/flow/jobs/${jobId}`);
    assert.equal(delQueued.status, 409);
    assert.equal(delQueued.json?.error?.code, 'JOB_IN_PROGRESS');

    // 模拟 processing 状态 -> 409 JOB_IN_PROGRESS（带 output_index 也必须 409）
    execute(ctx.db, "UPDATE jobs SET status = 'processing' WHERE id = ?", jobId);
    const delProcessing = await userA.req('DELETE', `/api/flow/jobs/${jobId}`);
    assert.equal(delProcessing.status, 409);
    assert.equal(delProcessing.json?.error?.code, 'JOB_IN_PROGRESS');

    const delProcessingOutput = await userA.req('DELETE', `/api/flow/jobs/${jobId}?output_index=0`);
    assert.equal(delProcessingOutput.status, 409);
    assert.equal(delProcessingOutput.json?.error?.code, 'JOB_IN_PROGRESS');

    // 模拟 failed 终态 -> 允许正常软删除
    execute(ctx.db, "UPDATE jobs SET status = 'failed' WHERE id = ?", jobId);
    const delFailed = await userA.req('DELETE', `/api/flow/jobs/${jobId}`);
    assert.equal(delFailed.status, 200);
    assert.equal(delFailed.json.deleted, true);
    assert.deepEqual(delFailed.json.deleted_job_ids, [jobId]);
  });

  it('9. 多图单张删除（?output_index=0 保留其余产物与原始索引）与多版本视频栈整组删除（?scope=stack 跳过进行中任务）', async () => {
    const stackProj = (
      await userA.req('POST', '/api/flow/projects', { body: { title: '多图与多版本栈删除测试' } })
    ).json.project;
    const stackProjId = stackProj.id as string;
    const anon = new FlowTestClient(baseUrl);

    // 9.1 多图任务（count=3）：删除 output_index=0，保留 index=1 与 index=2
    const multiImgRes = await userA.req('POST', `/api/flow/projects/${stackProjId}/generate`, {
      body: {
        flow_mode: 'create_image',
        model_id: 'gpt-image-2',
        prompt: '三联概念分镜图',
        resolution: '1024x1024',
        count: 3,
      },
    });
    assert.equal(multiImgRes.status, 201);
    const multiImgJob = multiImgRes.json.jobs[0];
    assert.equal(multiImgJob.outputs.length, 3);

    const out0 = multiImgJob.outputs[0];
    const out1 = multiImgJob.outputs[1];
    const out2 = multiImgJob.outputs[2];

    // 先请求一次 output 0 缩略图，确保 .thumb_480.webp 落盘，验证删除时同步清理缩略图
    assert.equal((await anon.req('GET', out0.thumbUrl, { rawBinary: true })).status, 200);
    const out0Path = path.join(ctx.config.mediaDir, multiImgJob.id, out0.filename);
    const out0ThumbPath = path.join(
      ctx.config.mediaDir,
      multiImgJob.id,
      `${path.basename(out0.filename, path.extname(out0.filename))}.thumb_480.webp`
    );
    assert.equal(fs.existsSync(out0Path), true);
    assert.equal(fs.existsSync(out0ThumbPath), true);

    // 将 output 0 与 output 2 均加入分镜，且将 output 0 设为项目封面
    const clipOut0 = (
      await userA.req('POST', `/api/flow/projects/${stackProjId}/clips`, {
        body: { job_id: multiImgJob.id, output_index: 0, title: '图0' },
      })
    ).json.clip;
    const clipOut2 = (
      await userA.req('POST', `/api/flow/projects/${stackProjId}/clips`, {
        body: { job_id: multiImgJob.id, output_index: 2, title: '图2' },
      })
    ).json.clip;
    await userA.req('PATCH', `/api/flow/projects/${stackProjId}`, {
      body: { cover_url: `${multiImgJob.id}/${out0.filename}` },
    });

    // 删除单张 output_index=0
    const delOut0 = await userA.req('DELETE', `/api/flow/jobs/${multiImgJob.id}?output_index=0`);
    assert.equal(delOut0.status, 200, `单张产物删除失败: ${delOut0.text}`);
    assert.equal(delOut0.json.deleted, true);
    assert.equal(delOut0.json.scope, 'output');
    assert.deepEqual(delOut0.json.deleted_job_ids, []);
    assert.equal(delOut0.json.removed_output_index, 0);
    assert.deepEqual(delOut0.json.removed_clip_ids, [clipOut0.id]);
    assert.equal(delOut0.json.skipped_active_count, 0);
    assert.ok(delOut0.json.updated_job);
    assert.deepEqual(
      (delOut0.json.updated_job.outputs as any[]).map((o) => o.index),
      [1, 2],
      '其余产物必须保持原始 index 不变'
    );

    // 校验磁盘：output 0 原图和缩略图已删除，output 1/2 依然可读，clipOut2 保留且重排至 position 0
    assert.equal(fs.existsSync(out0Path), false);
    assert.equal(fs.existsSync(out0ThumbPath), false);
    assert.equal((await anon.req('GET', out0.url, { rawBinary: true })).status, 404);
    assert.equal((await anon.req('GET', out1.url, { rawBinary: true })).status, 200);
    assert.equal((await anon.req('GET', out2.url, { rawBinary: true })).status, 200);
    assert.equal((await anon.req('GET', delOut0.json.updated_job.poster_url, { rawBinary: true })).status, 200);

    const clipsAfterOut0 = (await userA.req('GET', `/api/flow/projects/${stackProjId}/clips`)).json.clips as any[];
    assert.equal(clipsAfterOut0.length, 1);
    assert.equal(clipsAfterOut0[0].id, clipOut2.id);
    assert.equal(clipsAfterOut0[0].position, 0);
    assert.equal(clipsAfterOut0[0].output_index, 2);

    // 重复删除已移除的 output_index=0 必须返回 404 OUTPUT_NOT_FOUND（不得误删 index=1）
    const dupDelOut0 = await userA.req('DELETE', `/api/flow/jobs/${multiImgJob.id}?output_index=0`);
    assert.equal(dupDelOut0.status, 404);
    assert.equal(dupDelOut0.json?.error?.code, 'OUTPUT_NOT_FOUND');

    // 审计日志已记录 flow.job.output_deleted
    const outAudit = queryOne<{ id: string }>(
      ctx.db,
      "SELECT id FROM audit_logs WHERE org_id = ? AND resource_id = ? AND action = 'flow.job.output_deleted'",
      orgAId,
      multiImgJob.id
    );
    assert.ok(outAudit, '必须写入 flow.job.output_deleted 审计日志');

    // 依次删掉剩余两张：删 index=1（仍剩 1 张），再删 index=2（最后一张回落整任务软删除）
    const delOut1 = await userA.req('DELETE', `/api/flow/jobs/${multiImgJob.id}?output_index=1`);
    assert.equal(delOut1.status, 200);
    assert.equal(delOut1.json.scope, 'output');
    assert.equal(delOut1.json.updated_job.outputs.length, 1);

    const delLastOut = await userA.req('DELETE', `/api/flow/jobs/${multiImgJob.id}?output_index=2`);
    assert.equal(delLastOut.status, 200);
    assert.equal(delLastOut.json.scope, 'single');
    assert.deepEqual(delLastOut.json.deleted_job_ids, [multiImgJob.id]);
    assert.deepEqual(delLastOut.json.removed_clip_ids, [clipOut2.id]);
    assert.equal(fs.existsSync(path.join(ctx.config.mediaDir, multiImgJob.id)), false);

    // 9.2 多版本视频栈（count=3，共享 stack_id）：?scope=stack 删除终态任务并跳过进行中任务
    const vidStackRes = await userA.req('POST', `/api/flow/projects/${stackProjId}/generate`, {
      body: {
        flow_mode: 'text_to_video',
        model_id: 'veo-3.1-lite',
        prompt: '多版本航拍城市夜景',
        aspect_ratio: '16:9',
        resolution: '720p',
        duration_seconds: 3,
        with_audio: false,
        fps: 24,
        count: 3,
      },
    });
    assert.equal(vidStackRes.status, 202, `创建多版本视频栈失败: ${vidStackRes.text}`);
    const stackJobIds = (vidStackRes.json.jobs as any[]).map((j) => j.id as string);
    assert.equal(stackJobIds.length, 3);

    const finishedStack = await pollWorkspaceJobsUntilDone(userA, stackProjId, stackJobIds);
    assert.equal(finishedStack.every((j: any) => j.status === 'succeeded'), true);

    const [v1Id, v2Id, v3Id] = stackJobIds;
    const vClip1 = (
      await userA.req('POST', `/api/flow/projects/${stackProjId}/clips`, {
        body: { job_id: v1Id, output_index: 0, title: '视频版本1' },
      })
    ).json.clip;
    const vClip2 = (
      await userA.req('POST', `/api/flow/projects/${stackProjId}/clips`, {
        body: { job_id: v2Id, output_index: 0, title: '视频版本2' },
      })
    ).json.clip;

    // 模拟 v3 仍在云端生成中（processing）
    execute(ctx.db, "UPDATE jobs SET status = 'processing' WHERE id = ?", v3Id);

    const delStackPartial = await userA.req('DELETE', `/api/flow/jobs/${v1Id}?scope=stack`);
    assert.equal(delStackPartial.status, 200, `整组删除失败: ${delStackPartial.text}`);
    assert.equal(delStackPartial.json.deleted, true);
    assert.equal(delStackPartial.json.scope, 'stack');
    assert.equal(delStackPartial.json.skipped_active_count, 1);
    assert.deepEqual(new Set(delStackPartial.json.deleted_job_ids), new Set([v1Id, v2Id]));
    assert.deepEqual(new Set(delStackPartial.json.removed_clip_ids), new Set([vClip1.id, vClip2.id]));

    assert.equal(fs.existsSync(path.join(ctx.config.mediaDir, v1Id)), false);
    assert.equal(fs.existsSync(path.join(ctx.config.mediaDir, v2Id)), false);

    // 仅剩进行中的 v3 时再次 ?scope=stack 必须返回 409 JOB_IN_PROGRESS
    const delStackAllActive = await userA.req('DELETE', `/api/flow/jobs/${v3Id}?scope=stack`);
    assert.equal(delStackAllActive.status, 409);
    assert.equal(delStackAllActive.json?.error?.code, 'JOB_IN_PROGRESS');

    // v3 完成后即可整组删除清空
    execute(ctx.db, "UPDATE jobs SET status = 'succeeded' WHERE id = ?", v3Id);
    const delStackFinal = await userA.req('DELETE', `/api/flow/jobs/${v3Id}?scope=stack`);
    assert.equal(delStackFinal.status, 200);
    assert.deepEqual(delStackFinal.json.deleted_job_ids, [v3Id]);
    assert.equal(delStackFinal.json.skipped_active_count, 0);
    assert.equal(fs.existsSync(path.join(ctx.config.mediaDir, v3Id)), false);
  });
});
