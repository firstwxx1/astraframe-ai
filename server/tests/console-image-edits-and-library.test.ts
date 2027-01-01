import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { execute, queryOne } from '../src/db/connection.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import type { UpstreamHttpTransport } from '../src/services/upstreamAdapter.js';

class CompatTestClient {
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
      formData?: FormData;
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
    if (opts.formData) {
      body = opts.formData;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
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
  model: string | null;
  prompt: string | null;
  size: string | null;
  n: string | null;
  images: Array<{ type: string; size: number; magicHex: string }>;
}

interface RecordedGenCall {
  body: Record<string, unknown>;
}

function parseStoreZipNames(buf: Buffer): Array<{ name: string; data: Buffer }> {
  assert.ok(buf.length >= 22, 'ZIP buffer too short');
  assert.equal(buf.readUInt32LE(0), 0x04034b50, 'ZIP must start with PK\\x03\\x04');

  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD record not found');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries: Array<{ name: string; data: Buffer }> = [];

  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    entries.push({ name, data: buf.subarray(dataStart, dataStart + compressedSize) });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function pollBatchUntilTerminal(
  client: CompatTestClient,
  batchId: string,
  timeoutMs = 15_000
): Promise<{ batch: any; items: any[] }> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await client.req('GET', `/api/console/batches/${encodeURIComponent(batchId)}`);
    assert.equal(res.status, 200);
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
  throw new Error(`Batch polling timed out (${batchId}): ${JSON.stringify(last?.batch)}`);
}

describe('PrismForge AI — Console Image Edits (multipart), Non-Square Sizes, Gallery Library & Admin Operations', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;

  let refPngBuf: Buffer;
  let outPngBuf: Buffer;
  let outPngB64: string;

  let adminClient: CompatTestClient;
  let userA: CompatTestClient;
  let userB: CompatTestClient;
  let orgAId: string;

  const mockState = {
    failPromptSubstring: '',
    editsCalls: [] as RecordedEditsCall[],
    genCalls: [] as RecordedGenCall[],
  };

  function resetMockCalls(): void {
    mockState.editsCalls.length = 0;
    mockState.genCalls.length = 0;
  }

  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.mock-compat.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async (url: string, init: RequestInit) => {
      if (url === 'https://img.mock-compat.test/v1/models') {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'gpt-image-2', object: 'model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://img.mock-compat.test/v1/images/edits' && init.method === 'POST') {
        const fd = init.body as FormData;
        const model = typeof fd.get('model') === 'string' ? (fd.get('model') as string) : null;
        const prompt = typeof fd.get('prompt') === 'string' ? (fd.get('prompt') as string) : null;
        const size = typeof fd.get('size') === 'string' ? (fd.get('size') as string) : null;
        const n = typeof fd.get('n') === 'string' ? (fd.get('n') as string) : null;
        const images: Array<{ type: string; size: number; magicHex: string }> = [];
        for (const entry of fd.getAll('image')) {
          if (entry instanceof Blob) {
            const buf = Buffer.from(await entry.arrayBuffer());
            images.push({
              type: entry.type,
              size: buf.length,
              magicHex: buf.subarray(0, 4).toString('hex'),
            });
          }
        }
        mockState.editsCalls.push({ model, prompt, size, n, images });

        if (mockState.failPromptSubstring && prompt?.includes(mockState.failPromptSubstring)) {
          return new Response(JSON.stringify({ error: { message: 'forced edit failure' } }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const count = Math.max(1, Math.min(8, Number(n || 1)));
        return new Response(
          JSON.stringify({ data: Array.from({ length: count }, () => ({ b64_json: outPngB64 })) }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://img.mock-compat.test/v1/images/generations' && init.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        mockState.genCalls.push({ body });
        const count = Math.max(1, Math.min(8, Number(body.n || 1)));
        return new Response(
          JSON.stringify({ data: Array.from({ length: count }, () => ({ b64_json: outPngB64 })) }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('not found', { status: 404 });
    },
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-compat-'));

    refPngBuf = await sharp({
      create: { width: 96, height: 128, channels: 4, background: { r: 220, g: 80, b: 60, alpha: 1 } },
    })
      .png({ compressionLevel: 6 })
      .toBuffer();

    outPngBuf = await sharp({
      create: { width: 720, height: 1280, channels: 4, background: { r: 40, g: 110, b: 220, alpha: 1 } },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    outPngB64 = outPngBuf.toString('base64');

    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'compat.db'),
        mediaDir: path.join(tmpDir, 'media'),
        nodeEnv: 'test',
        skipDotEnv: true,
      },
      { upstreamTransport: mockTransport }
    );

    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('server bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    adminClient = new CompatTestClient(baseUrl);
    const adminLogin = await adminClient.req('POST', '/api/admin/auth/login', {
      body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
    });
    assert.equal(adminLogin.status, 200, `admin login failed: ${adminLogin.text}`);

    const chRes = await adminClient.req('POST', '/api/admin/channels', {
      body: {
        name: 'Mock Compat Image Channel',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: 'https://img.mock-compat.test/v1',
        api_key: 'sk-mock-compat-key',
        auto_sync_enabled: false,
      },
    });
    assert.equal(chRes.status, 201, `create channel failed: ${chRes.text}`);
    const imgChannelId = chRes.json.channel.id as string;

    execute(
      ctx.db,
      `UPDATE models SET channel_id = ?, provider_type = 'openai_compatible', upstream_model_id = 'gpt-image-2' WHERE id = 'gpt-image-2'`,
      imgChannelId
    );

    userA = new CompatTestClient(baseUrl);
    const regA = await userA.req('POST', '/api/auth/register', {
      body: {
        org_name: '兼容联调画室 A',
        name: '用户A',
        email: 'compat-a@studio.test',
        password: 'Compat#UserA2026!',
      },
    });
    assert.equal(regA.status, 201);
    orgAId = regA.json.organization.id as string;
    execute(ctx.db, 'UPDATE organizations SET balance_cents = 10000 WHERE id = ?', orgAId);

    userB = new CompatTestClient(baseUrl);
    const regB = await userB.req('POST', '/api/auth/register', {
      body: {
        org_name: '隔离画室 B',
        name: '用户B',
        email: 'compat-b@studio.test',
        password: 'Compat#UserB2026!',
      },
    });
    assert.equal(regB.status, 201);
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. public models expose edit_ready & sizes/image_sizes, and /public/estimate bills non-square sizes at their canonical square tier', async () => {
    const modelsRes = await userA.req('GET', '/api/public/models');
    assert.equal(modelsRes.status, 200);
    const imgModel = (modelsRes.json.models as any[]).find((m) => m.id === 'gpt-image-2');
    assert.ok(imgModel, 'gpt-image-2 must exist');
    assert.equal(imgModel.edit_ready, true);
    assert.equal(imgModel.sizes?.['1024x1024']?.['9:16'], '720x1280');
    assert.equal(imgModel.sizes?.['1024x1024']?.['16:9'], '1280x720');
    assert.equal(imgModel.image_sizes?.['1024x1024']?.['9:16'], '720x1280');

    const vidModel = (modelsRes.json.models as any[]).find((m) => m.unit_type === 'video');
    assert.ok(vidModel);
    assert.equal(vidModel.edit_ready, undefined);
    assert.equal(vidModel.sizes, undefined);

    const estSquare = await userA.req('POST', '/api/public/estimate', {
      body: { model_id: 'gpt-image-2', resolution: '1024x1024', n: 1 },
    });
    const estPortrait = await userA.req('POST', '/api/public/estimate', {
      body: { model_id: 'gpt-image-2', resolution: '720x1280', n: 1 },
    });
    assert.equal(estSquare.status, 200);
    assert.equal(estPortrait.status, 200, `portrait estimate failed: ${estPortrait.text}`);
    assert.equal(estPortrait.json.resolution, '720x1280');
    assert.equal(estPortrait.json.estimated_cost_cents, estSquare.json.estimated_cost_cents);
    assert.equal(estPortrait.json.required_quota_units, estSquare.json.required_quota_units);

    const estMidSquare = await userA.req('POST', '/api/public/estimate', {
      body: { model_id: 'gpt-image-2', resolution: '1536x1536', n: 1 },
    });
    const estMidPortrait = await userA.req('POST', '/api/public/estimate', {
      body: { model_id: 'gpt-image-2', resolution: '1152x2048', n: 1 },
    });
    assert.equal(estMidPortrait.status, 200);
    assert.equal(estMidPortrait.json.estimated_cost_cents, estMidSquare.json.estimated_cost_cents);
  });

  it('2. POST /api/console/playground/image and /playground/image/edits handle non-square 720x1280, multipart PNG upload, credit billing, reference_count, and strict 400/413/415 validation', async () => {
    resetMockCalls();
    const balBefore = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      orgAId
    )!.balance_cents;

    // 2.1 Text-to-image with non-square 720x1280
    const t2iRes = await userA.req('POST', '/api/console/playground/image', {
      body: {
        model_id: 'gpt-image-2',
        prompt: '极简竖版咖啡海报',
        resolution: '720x1280',
        n: 1,
      },
    });
    assert.equal(t2iRes.status, 201, `non-square t2i failed: ${t2iRes.text}`);
    assert.equal(t2iRes.json.job.resolution, '720x1280');
    assert.equal(mockState.genCalls.length, 1);
    assert.equal(mockState.genCalls[0].body.size, '720x1280');

    const unitCost = balBefore - t2iRes.json.balance_cents;
    assert.ok(unitCost > 0, 'should charge 1024x1024 tier credits');

    // 2.2 Multipart image-to-image via /api/console/playground/image/edits
    resetMockCalls();
    const fd = new FormData();
    fd.append('image', new Blob([new Uint8Array(refPngBuf)], { type: 'image/png' }), 'ref.png');
    fd.append(
      'payload',
      JSON.stringify({
        model_id: 'gpt-image-2',
        prompt: '将参考图中的红色服装置于北欧极简画廊，自然柔光',
        resolution: '720x1280',
        n: 1,
      })
    );

    const editRes = await userA.req('POST', '/api/console/playground/image/edits', {
      formData: fd,
    });
    assert.equal(editRes.status, 201, `multipart edit failed: ${editRes.status} ${editRes.text}`);
    assert.equal(editRes.json.job.status, 'succeeded');
    assert.equal(editRes.json.job.resolution, '720x1280');
    assert.equal(editRes.json.balance_cents, balBefore - unitCost * 2);

    assert.equal(mockState.editsCalls.length, 1, 'must call upstream /v1/images/edits');
    assert.equal(mockState.editsCalls[0].size, '720x1280');
    assert.equal(mockState.editsCalls[0].images.length, 1);
    assert.equal(mockState.editsCalls[0].images[0].type, 'image/png');
    assert.equal(mockState.editsCalls[0].images[0].magicHex, '89504e47');

    const editJobRow = queryOne<{ reference_count: number }>(
      ctx.db,
      'SELECT reference_count FROM jobs WHERE id = ?',
      editRes.json.job.id
    )!;
    assert.equal(editJobRow.reference_count, 1, 'must record reference_count = 1 on jobs row');

    // 2.3 Validation guards: invalid non-image (400), JSON body (415), oversized payload (413), oversized reference > 8MB (413)
    const badFileFd = new FormData();
    badFileFd.append('image', new Blob(['<svg><script>alert(1)</script></svg>'], { type: 'image/png' }), 'bad.png');
    badFileFd.append('payload', JSON.stringify({ model_id: 'gpt-image-2', prompt: 'bad img' }));
    const badFileRes = await userA.req('POST', '/api/console/playground/image/edits', {
      formData: badFileFd,
    });
    assert.equal(badFileRes.status, 400);
    assert.equal(badFileRes.json?.error?.code, 'INVALID_REFERENCE');

    const jsonInsteadOfForm = await userA.req('POST', '/api/console/playground/image/edits', {
      body: { model_id: 'gpt-image-2', prompt: 'json rejected' },
    });
    assert.equal(jsonInsteadOfForm.status, 415);
    assert.equal(jsonInsteadOfForm.json?.error?.code, 'EDIT_FORM_REQUIRED');

    const hugePayloadFd = new FormData();
    hugePayloadFd.append('image', new Blob([new Uint8Array(refPngBuf)], { type: 'image/png' }), 'ref.png');
    hugePayloadFd.append(
      'payload',
      JSON.stringify({ model_id: 'gpt-image-2', prompt: 'A'.repeat(270 * 1024) })
    );
    const hugePayloadRes = await userA.req('POST', '/api/console/playground/image/edits', {
      formData: hugePayloadFd,
    });
    assert.equal(hugePayloadRes.status, 413);
    assert.equal(hugePayloadRes.json?.error?.code, 'PROMPTS_TOO_LARGE');

    const over8MbFd = new FormData();
    const halfChunk = new Uint8Array(4_200_000);
    over8MbFd.append('image', new Blob([halfChunk], { type: 'image/png' }), 'a.png');
    over8MbFd.append('image', new Blob([halfChunk], { type: 'image/png' }), 'b.png');
    over8MbFd.append('payload', JSON.stringify({ model_id: 'gpt-image-2', prompt: 'too large' }));
    const over8MbRes = await userA.req('POST', '/api/console/playground/image/edits', {
      formData: over8MbFd,
    });
    assert.equal(over8MbRes.status, 413);
    assert.equal(over8MbRes.json?.error?.code, 'REFERENCE_TOO_LARGE');
  });

  it('3. /api/console/library & /marks & /download support favorites, folders, trash, valid PK ZIP, cross-tenant 404 isolation, and soft-delete filtering', async () => {
    const libRes = await userA.req('GET', '/api/console/library');
    assert.equal(libRes.status, 200, `library list failed: ${libRes.text}`);
    assert.ok(Array.isArray(libRes.json.items) && libRes.json.items.length >= 2);
    const firstKey = libRes.json.items[0].key as string;
    const secondKey = libRes.json.items[1].key as string;
    assert.ok(libRes.json.items[0].url.startsWith('/api/media/'));
    assert.ok(libRes.json.items[0].thumbUrl.includes('variant=thumb'));

    // Mark favorite + folder
    const markRes = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [firstKey], favorite: true, folder: '春季画册' },
    });
    assert.equal(markRes.status, 200);
    assert.equal(markRes.json.ok, true);

    const marksGet = await userA.req('GET', '/api/console/library/marks');
    assert.equal(marksGet.status, 200);
    assert.ok(marksGet.json.favorites.includes(firstKey));
    assert.ok(marksGet.json.folders.includes('春季画册'));

    const favView = await userA.req(
      'GET',
      `/api/console/library?view=favorites&folder=${encodeURIComponent('春季画册')}`
    );
    assert.equal(favView.status, 200);
    assert.equal(favView.json.items.length, 1);
    assert.equal(favView.json.items[0].key, firstKey);
    assert.equal(favView.json.items[0].favorite, true);
    assert.equal(favView.json.items[0].folder, '春季画册');

    // Download ZIP
    const zipRes = await userA.req(
      'GET',
      `/api/console/library/download?keys=${encodeURIComponent(`${firstKey},${secondKey}`)}`,
      { rawBinary: true }
    );
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    assert.ok((zipRes.headers.get('content-disposition') || '').includes('prismforge-works.zip'));
    const entries = parseStoreZipNames(zipRes.buf);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, '001.png');
    assert.deepEqual(entries[0].data.subarray(0, 4), Buffer.from([137, 80, 78, 71]));

    // Cross-tenant isolation: user B cannot mark or download user A's works
    const crossMark = await userB.req('POST', '/api/console/library/marks', {
      body: { keys: [firstKey], favorite: true },
    });
    assert.equal(crossMark.status, 404);
    assert.equal(crossMark.json?.error?.code, 'WORK_MISSING');

    const crossZip = await userB.req(
      'GET',
      `/api/console/library/download?keys=${encodeURIComponent(firstKey)}`
    );
    assert.equal(crossZip.status, 404);
    assert.equal(crossZip.json?.error?.code, 'WORK_MISSING');

    // Trash & soft-delete filtering
    const trashRes = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [secondKey], trashed: true },
    });
    assert.equal(trashRes.status, 200);
    const defaultAfterTrash = await userA.req('GET', '/api/console/library');
    assert.equal(
      defaultAfterTrash.json.items.some((it: any) => it.key === secondKey),
      false,
      'trashed item must be hidden from default view'
    );
    const trashView = await userA.req('GET', '/api/console/library?view=trash');
    assert.equal(
      trashView.json.items.some((it: any) => it.key === secondKey),
      true,
      'trashed item must appear in view=trash'
    );

    const [secondJobId] = secondKey.split(':');
    execute(ctx.db, 'UPDATE jobs SET deleted_at = ? WHERE id = ?', new Date().toISOString(), secondJobId);
    const trashAfterSoftDelete = await userA.req('GET', '/api/console/library?view=trash');
    assert.equal(
      trashAfterSoftDelete.json.items.some((it: any) => it.key === secondKey),
      false,
      'soft-deleted job must not appear in library'
    );
    const softDeletedZip = await userA.req(
      'GET',
      `/api/console/library/download?keys=${encodeURIComponent(secondKey)}`
    );
    assert.equal(softDeletedZip.status, 404);
  });

  it('4. POST /api/console/batches & retry-failed with multipart reference image + autoRatio forward /v1/images/edits', async () => {
    resetMockCalls();
    mockState.failPromptSubstring = 'RETRY_TARGET_ITEM';

    const fd = new FormData();
    fd.append('image', new Blob([new Uint8Array(refPngBuf)], { type: 'image/png' }), 'product.png');
    fd.append(
      'payload',
      JSON.stringify({
        title: 'Multipart 图生图混合比例批次',
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        autoRatio: true,
        concurrency: 2,
        prompts: [
          '欧美女模特街拍穿搭海报 9:16 竖版',
          'RETRY_TARGET_ITEM 极简桌面产品图 16:9 横版',
        ],
      })
    );

    const createRes = await userA.req('POST', '/api/console/batches', { formData: fd });
    assert.equal(createRes.status, 202, `multipart batch create failed: ${createRes.status} ${createRes.text}`);
    assert.equal(createRes.json.batch.hasReference, true);
    assert.equal(createRes.json.batch.mixedRatios, true);
    assert.equal(createRes.json.items[0].requestedResolution, '720x1280');
    assert.equal(createRes.json.items[1].requestedResolution, '1280x720');

    const batchId = createRes.json.batch.id as string;
    const partial = await pollBatchUntilTerminal(userA, batchId);
    assert.equal(partial.batch.status, 'partial_failed');
    assert.equal(partial.batch.succeededItems, 1);
    assert.equal(partial.batch.failedItems, 1);

    const sizesSent = mockState.editsCalls.map((c) => c.size);
    assert.ok(sizesSent.includes('720x1280'), `expected 720x1280 in ${JSON.stringify(sizesSent)}`);
    assert.ok(sizesSent.includes('1280x720'), `expected 1280x720 in ${JSON.stringify(sizesSent)}`);
    for (const call of mockState.editsCalls) {
      assert.equal(call.images.length, 1);
      assert.equal(call.images[0].magicHex, '89504e47');
    }

    // Retry failed item by re-uploading the same reference image via multipart form
    resetMockCalls();
    mockState.failPromptSubstring = '';
    const retryFd = new FormData();
    retryFd.append('image', new Blob([new Uint8Array(refPngBuf)], { type: 'image/png' }), 'product.png');
    retryFd.append('payload', JSON.stringify({}));

    const retryRes = await userA.req(
      'POST',
      `/api/console/batches/${encodeURIComponent(batchId)}/retry-failed`,
      { formData: retryFd }
    );
    assert.equal(retryRes.status, 202, `multipart retry-failed failed: ${retryRes.status} ${retryRes.text}`);
    assert.equal(retryRes.json.retriedCount, 1);

    const done = await pollBatchUntilTerminal(userA, batchId);
    assert.equal(done.batch.status, 'completed');
    assert.equal(done.batch.succeededItems, 2);
    assert.equal(mockState.editsCalls.length, 1);
    assert.equal(mockState.editsCalls[0].size, '1280x720');
    assert.equal(mockState.editsCalls[0].images.length, 1);
  });

  it('4b. POST /api/console/batches supports autoRatio single-prompt 16:9 detection, explicit aspectRatio->non-square size, and repeatCount expansion', async () => {
    resetMockCalls();

    // 1) autoRatio: true with single prompt containing "16:9横构图" -> batch resolution/aspectRatio should become 1280x720 / 16:9
    const autoSingle = await userA.req('POST', '/api/console/batches', {
      body: {
        title: '单条自动16比9测试',
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        autoRatio: true,
        concurrency: 4,
        repeatCount: 3,
        prompts: ['超写实电影感静帧，清晨海边公路，35mm胶片质感，16:9横构图。'],
      },
    });
    assert.equal(autoSingle.status, 202, `autoSingle failed: ${autoSingle.status} ${autoSingle.text}`);
    assert.equal(autoSingle.json.batch.totalItems, 3, 'repeatCount=3 must expand 1 prompt to 3 items');
    assert.equal(autoSingle.json.batch.resolution, '1280x720');
    assert.equal(autoSingle.json.batch.aspect_ratio, '16:9');
    assert.equal(autoSingle.json.batch.mixedRatios, false);
    assert.equal(autoSingle.json.items.length, 3);
    for (const it of autoSingle.json.items) {
      assert.equal(it.requestedResolution, '1280x720');
    }

    const autoDone = await pollBatchUntilTerminal(userA, autoSingle.json.batch.id);
    assert.equal(autoDone.batch.status, 'completed');
    assert.equal(autoDone.batch.succeededItems, 3);
    assert.equal(mockState.genCalls.length, 3);
    for (const call of mockState.genCalls) {
      assert.equal(call.body.size, '1280x720');
    }

    // 2) Manual aspect_ratio: '16:9' with resolution: '1024x1024' & autoRatio: false -> preserves square tier + aspect_ratio='16:9' mapped to OpenAI landscape 1536x1024
    resetMockCalls();
    const manual169 = await userA.req('POST', '/api/console/batches', {
      body: {
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        aspect_ratio: '16:9',
        autoRatio: false,
        concurrency: 2,
        prompts: ['清晨雪山湖泊风景'],
      },
    });
    assert.equal(manual169.status, 202, `manual169 failed: ${manual169.text}`);
    assert.equal(manual169.json.batch.aspect_ratio, '16:9');
    const manualDone = await pollBatchUntilTerminal(userA, manual169.json.batch.id);
    assert.equal(manualDone.batch.status, 'completed');
    assert.equal(mockState.genCalls.length, 1);
    assert.equal(mockState.genCalls[0].body.size, '1536x1024');
  });

  it('5. GET /api/admin/jobs and GET /api/admin/overview expose operational job list & operations summary without leaking prompts', async () => {
    const jobsRes = await adminClient.req('GET', '/api/admin/jobs?unit_type=image&status=succeeded&limit=20');
    assert.equal(jobsRes.status, 200, `admin /jobs failed: ${jobsRes.status} ${jobsRes.text}`);
    assert.equal(jobsRes.headers.get('cache-control'), 'private, no-store');
    assert.ok(jobsRes.json.total >= 3);
    assert.ok(Array.isArray(jobsRes.json.items) && jobsRes.json.items.length >= 3);
    assert.equal(typeof jobsRes.json.counts?.succeeded, 'number');

    const sample = jobsRes.json.items[0];
    assert.equal('prompt' in sample, false, 'admin /jobs must not leak private prompts');
    assert.equal(typeof sample.is_batch, 'boolean');
    assert.equal(typeof sample.reference_count, 'number');
    assert.ok(
      jobsRes.json.items.some((r: any) => r.reference_count === 1),
      'should include image-edit jobs with reference_count = 1'
    );
    assert.ok(
      jobsRes.json.items.some((r: any) => r.is_batch === true),
      'should flag batch jobs with is_batch = true'
    );

    const ovRes = await adminClient.req('GET', '/api/admin/overview');
    assert.equal(ovRes.status, 200, `admin /overview failed: ${ovRes.text}`);
    assert.ok(ovRes.json.operations, 'admin /overview must include operations');
    assert.equal(ovRes.json.operations.daily.length, 14);
    assert.equal(typeof ovRes.json.operations.active, 'number');
    assert.equal(typeof ovRes.json.operations.codes?.unused, 'number');
    assert.ok(Array.isArray(ovRes.json.operations.recent));
  });

  it('6. Works Library v2: enriched metadata, live counts, source=batch/flow filters, Flow favorite bidirectional sync, and /purge', async () => {
    // 6.1 Create a Flow project and attach a succeeded video job with long prompt (>200 chars), width/height/duration_seconds, and poster_url
    const projRes = await userA.req('POST', '/api/flow/projects', {
      body: { title: '霓虹分镜片单', description: '作品库联调项目', aspect_ratio: '16:9' },
    });
    assert.equal(projRes.status, 201, `create flow project failed: ${projRes.status} ${projRes.text}`);
    const flowProjectId = (projRes.json.project?.id ?? projRes.json.id) as string;
    assert.ok(flowProjectId, 'flow project id must be returned');

    const videoModel = queryOne<{ id: string; name: string }>(
      ctx.db,
      "SELECT id, name FROM models WHERE unit_type = 'video' LIMIT 1"
    );
    assert.ok(videoModel, 'seeded video model must exist');

    const userARow = queryOne<{ id: string }>(
      ctx.db,
      'SELECT id FROM users WHERE org_id = ? LIMIT 1',
      orgAId
    )!;
    const flowVideoJobId = 'job_flow_lib_vid_01';
    const longPrompt = (
      '赛博朋克雨夜霓虹街道镜头推轨，主角撑透明雨伞穿过蒸汽弥漫的窄巷，镜头从低机位缓缓上摇至摩天楼全息广告牌，' +
      '35mm 变形宽银幕质感，冷青与洋红对比色调，高动态范围电影光影层次细节丰富。'
    ).repeat(4);
    assert.ok(longPrompt.length > 220, 'test prompt should exceed 200 chars');

    const nowIso = new Date().toISOString();
    const videoOutputs = [
      {
        index: 0,
        filename: 'scene_0.mp4',
        type: 'video',
        width: 1920,
        height: 1080,
        size_bytes: 12345,
        duration_seconds: 5,
      },
    ];
    execute(
      ctx.db,
      `INSERT INTO jobs (
        id, org_id, user_id, source, model_id, model_name, unit_type,
        status, progress, prompt, negative_prompt, resolution, style, fps,
        requested_quantity, actual_quantity, unit_adjusted_cents, discount_bps,
        estimated_cost_cents, frozen_cents, actual_cost_cents, refunded_cents,
        outputs_json, poster_url, project_id, flow_mode, is_favorite,
        created_at, started_at, completed_at
      ) VALUES (?, ?, ?, 'playground', ?, ?, 'video', 'succeeded', 100, ?, '', '1080p', 'cinematic', 24, 5, 5, 100, 10000, 500, 0, 500, 0, ?, ?, ?, 'text_to_video', 0, ?, ?, ?)`,
      flowVideoJobId,
      orgAId,
      userARow.id,
      videoModel.id,
      videoModel.name,
      longPrompt,
      JSON.stringify(videoOutputs),
      'poster.png',
      flowProjectId,
      nowIso,
      nowIso,
      nowIso
    );
    const flowVideoKey = `${flowVideoJobId}:0`;

    // 6.2 Flow favorite sync -> Library read (via PATCH /api/flow/jobs/:jobId/favorite)
    const flowFavRes = await userA.req('PATCH', `/api/flow/jobs/${flowVideoJobId}/favorite`, {
      body: { is_favorite: true },
    });
    assert.equal(flowFavRes.status, 200, `flow favorite failed: ${flowFavRes.status} ${flowFavRes.text}`);
    assert.equal(flowFavRes.json.is_favorite, true);

    const favListRes = await userA.req('GET', '/api/console/library?view=favorites');
    assert.equal(favListRes.status, 200);
    const favVideoItem = (favListRes.json.items as any[]).find((it) => it.key === flowVideoKey);
    assert.ok(favVideoItem, 'Flow-favorited video must appear in library view=favorites');
    assert.equal(favVideoItem.jobId, flowVideoJobId);
    assert.equal(favVideoItem.outputIndex, 0);
    assert.equal(favVideoItem.prompt.length, 200);
    assert.equal(favVideoItem.fullPrompt, longPrompt.slice(0, 2000));
    assert.equal(favVideoItem.modelId, videoModel.id);
    assert.equal(favVideoItem.model, videoModel.name);
    assert.equal(favVideoItem.type, 'video');
    assert.equal(favVideoItem.resolution, '1080p');
    assert.equal(favVideoItem.width, 1920);
    assert.equal(favVideoItem.height, 1080);
    assert.equal(favVideoItem.durationSeconds, 5);
    assert.equal(favVideoItem.favorite, true);
    assert.equal(favVideoItem.trashed, false);
    assert.equal(favVideoItem.sourceKind, 'flow');
    assert.equal(favVideoItem.projectId, flowProjectId);
    assert.equal(favVideoItem.projectTitle, '霓虹分镜片单');
    assert.equal(favVideoItem.batchId, null);
    assert.equal(favVideoItem.batchTitle, null);
    assert.ok(
      typeof favVideoItem.posterUrl === 'string' &&
        favVideoItem.posterUrl.startsWith(`/api/media/${flowVideoJobId}/poster.png`),
      `expected signed posterUrl, got: ${favVideoItem.posterUrl}`
    );

    // 6.3 Moving Flow-favorited item into a folder WITHOUT passing `favorite` must preserve favorite=true
    const moveFolderRes = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [flowVideoKey], folder: '分镜精选' },
    });
    assert.equal(moveFolderRes.status, 200);

    const afterFolderFav = await userA.req(
      'GET',
      `/api/console/library?view=favorites&folder=${encodeURIComponent('分镜精选')}`
    );
    assert.equal(afterFolderFav.status, 200);
    assert.equal(afterFolderFav.json.items.length, 1);
    assert.equal(afterFolderFav.json.items[0].key, flowVideoKey);
    assert.equal(afterFolderFav.json.items[0].favorite, true);
    assert.equal(afterFolderFav.json.items[0].folder, '分镜精选');

    // 6.4 Bidirectional sync: unfavoriting in Works Library updates jobs.is_favorite = 0, re-favoriting sets 1
    const unfavRes = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [flowVideoKey], favorite: false },
    });
    assert.equal(unfavRes.status, 200);
    const dbFavOff = queryOne<{ is_favorite: number }>(
      ctx.db,
      'SELECT is_favorite FROM jobs WHERE id = ?',
      flowVideoJobId
    )!;
    assert.equal(dbFavOff.is_favorite, 0, 'unfavoriting in library must sync jobs.is_favorite = 0');

    const refavRes = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [flowVideoKey], favorite: true },
    });
    assert.equal(refavRes.status, 200);
    const dbFavOn = queryOne<{ is_favorite: number }>(
      ctx.db,
      'SELECT is_favorite FROM jobs WHERE id = ?',
      flowVideoJobId
    )!;
    assert.equal(dbFavOn.is_favorite, 1, 'favoriting in library must sync jobs.is_favorite = 1');

    // 6.5 Verify source=batch vs source=flow filters, enriched batch metadata, and q search over batch/project titles
    const allLibRes = await userA.req('GET', '/api/console/library');
    const batchLibRes = await userA.req('GET', '/api/console/library?source=batch');
    const flowLibRes = await userA.req('GET', '/api/console/library?source=flow');
    assert.equal(allLibRes.status, 200);
    assert.equal(batchLibRes.status, 200);
    assert.equal(flowLibRes.status, 200);

    const allItems = allLibRes.json.items as any[];
    const batchItems = batchLibRes.json.items as any[];
    const flowItems = flowLibRes.json.items as any[];

    assert.ok(batchItems.length >= 6, `expected >= 6 batch items, got ${batchItems.length}`);
    assert.ok(flowItems.length >= 2, `expected >= 2 non-batch items (studio + flow), got ${flowItems.length}`);
    assert.equal(batchItems.length + flowItems.length, allItems.length);

    for (const item of batchItems) {
      assert.equal(item.sourceKind, 'batch');
      assert.ok(item.batchId, 'batch item must have batchId');
      assert.ok(typeof item.batchTitle === 'string' && item.batchTitle.length > 0, 'batch item must have batchTitle');
      assert.equal(item.modelId, 'gpt-image-2');
      assert.equal(item.width, 720);
      assert.equal(item.height, 1280);
      assert.equal(item.durationSeconds, null);
      assert.ok(typeof item.fullPrompt === 'string' && item.fullPrompt.length > 0);
      assert.ok(typeof item.resolution === 'string' && item.resolution.length > 0);
    }
    assert.ok(
      batchItems.some((it) => it.batchTitle === 'Multipart 图生图混合比例批次'),
      'batchItems should expose exact batchTitle'
    );
    for (const item of flowItems) {
      assert.equal(item.batchId, null);
      assert.notEqual(item.sourceKind, 'batch');
    }
    assert.ok(flowItems.some((it) => it.sourceKind === 'flow' && it.projectId === flowProjectId));
    assert.ok(flowItems.some((it) => it.sourceKind === 'studio' && it.projectId === null));

    const searchByProject = await userA.req(
      'GET',
      `/api/console/library?q=${encodeURIComponent('霓虹分镜片单')}`
    );
    assert.equal(searchByProject.status, 200);
    assert.ok(
      searchByProject.json.items.some((it: any) => it.key === flowVideoKey),
      'q search must match flow_projects.title'
    );

    const searchByBatch = await userA.req(
      'GET',
      `/api/console/library?q=${encodeURIComponent('单条自动16比9测试')}`
    );
    assert.equal(searchByBatch.status, 200);
    assert.equal(searchByBatch.json.items.length, 3);

    // 6.6 Verify GET /api/console/library/marks returns accurate counts
    const marksRes = await userA.req('GET', '/api/console/library/marks');
    assert.equal(marksRes.status, 200);
    const counts = marksRes.json.counts;
    assert.ok(counts, '/marks must include counts');
    assert.equal(counts.all, allItems.length);
    assert.equal(counts.video, 1);
    assert.equal(counts.image, allItems.length - 1);
    assert.equal(counts.favorites, 2, 'studio firstKey + flowVideoKey should both be favorited');
    assert.equal(counts.trash, 0);
    assert.equal(counts.folders['春季画册'], 1);
    assert.equal(counts.folders['分镜精选'], 1);
    assert.ok(marksRes.json.favorites.includes(flowVideoKey));
    assert.ok(marksRes.json.folders.includes('分镜精选'));

    // 6.7 Verify POST /api/console/library/purge rejects non-trashed keys (400), enforces tenant isolation (404), and purges trashed keys (200)
    const targetBatchKey = batchItems[0].key as string;
    const purgeNonTrashed = await userA.req('POST', '/api/console/library/purge', {
      body: { keys: [targetBatchKey] },
    });
    assert.equal(purgeNonTrashed.status, 400);
    assert.equal(purgeNonTrashed.json?.error?.code, 'NOT_IN_TRASH');

    const trashBatchRes = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [targetBatchKey], trashed: true },
    });
    assert.equal(trashBatchRes.status, 200);

    const marksAfterTrash = await userA.req('GET', '/api/console/library/marks');
    assert.equal(marksAfterTrash.status, 200);
    assert.equal(marksAfterTrash.json.counts.trash, 1);
    assert.equal(marksAfterTrash.json.counts.all, allItems.length - 1);
    assert.ok(marksAfterTrash.json.trash.includes(targetBatchKey));

    // Cross-tenant purge attempt must return 404 WORK_MISSING
    const crossPurge = await userB.req('POST', '/api/console/library/purge', {
      body: { keys: [targetBatchKey] },
    });
    assert.equal(crossPurge.status, 404);
    assert.equal(crossPurge.json?.error?.code, 'WORK_MISSING');

    // Legitimate purge of trashed item succeeds
    const purgeOk = await userA.req('POST', '/api/console/library/purge', {
      body: { keys: [targetBatchKey] },
    });
    assert.equal(purgeOk.status, 200, `purge failed: ${purgeOk.status} ${purgeOk.text}`);
    assert.equal(purgeOk.json.ok, true);
    assert.equal(purgeOk.json.purged, 1);

    // Purged item is hidden from view=trash, /marks, and /download
    const trashAfterPurge = await userA.req('GET', '/api/console/library?view=trash');
    assert.equal(trashAfterPurge.status, 200);
    assert.equal(
      trashAfterPurge.json.items.some((it: any) => it.key === targetBatchKey),
      false,
      'purged item must not appear in view=trash'
    );

    const marksAfterPurge = await userA.req('GET', '/api/console/library/marks');
    assert.equal(marksAfterPurge.status, 200);
    assert.equal(marksAfterPurge.json.counts.trash, 0);
    assert.equal(marksAfterPurge.json.trash.includes(targetBatchKey), false);

    const downloadPurged = await userA.req(
      'GET',
      `/api/console/library/download?keys=${encodeURIComponent(targetBatchKey)}`
    );
    assert.equal(downloadPurged.status, 404);
    assert.equal(downloadPurged.json?.error?.code, 'WORK_MISSING');
  });

  it('7. Works Library v2 regressions: Flow favorite sync over folder row, relative posterUrl, multi-output favorite isolation & partial purge, and Flow clip/cover cleanup on purge', async () => {
    const flowVideoJobId = 'job_flow_lib_vid_01';
    const flowVideoKey = `${flowVideoJobId}:0`;

    // 7.1 Verify relative poster_url (`<jobId>/poster.png`) strips duplicate `<jobId>/` prefix when signing
    execute(
      ctx.db,
      'UPDATE jobs SET poster_url = ? WHERE id = ? AND org_id = ?',
      `${flowVideoJobId}/poster.png`,
      flowVideoJobId,
      orgAId
    );
    const relPosterList = await userA.req(
      'GET',
      `/api/console/library?folder=${encodeURIComponent('分镜精选')}`
    );
    assert.equal(relPosterList.status, 200);
    const relItem = (relPosterList.json.items as any[]).find((it) => it.key === flowVideoKey);
    assert.ok(relItem, 'flow video item must exist in folder 分镜精选');
    assert.ok(
      typeof relItem.posterUrl === 'string' &&
        relItem.posterUrl.startsWith(`/api/media/${flowVideoJobId}/poster.png?`) &&
        !relItem.posterUrl.includes(`${flowVideoJobId}/${flowVideoJobId}`),
      `relative poster_url must strip duplicate jobId prefix, got: ${relItem.posterUrl}`
    );

    // 7.2 Toggling favorite in Flow (PATCH /api/flow/jobs/:jobId/favorite) updates Works Library even when gallery_marks already has a folder row
    const flowUnfav = await userA.req('PATCH', `/api/flow/jobs/${flowVideoJobId}/favorite`, {
      body: { is_favorite: false },
    });
    assert.equal(flowUnfav.status, 200);
    assert.equal(flowUnfav.json.is_favorite, false);

    const folderAfterFlowUnfav = await userA.req(
      'GET',
      `/api/console/library?folder=${encodeURIComponent('分镜精选')}`
    );
    assert.equal(folderAfterFlowUnfav.status, 200);
    const itemAfterUnfav = (folderAfterFlowUnfav.json.items as any[]).find((it) => it.key === flowVideoKey);
    assert.ok(itemAfterUnfav, 'item must remain in folder after Flow unfavorite');
    assert.equal(itemAfterUnfav.favorite, false, 'Flow unfavorite must reflect in Works Library even with folder mark');
    assert.equal(itemAfterUnfav.folder, '分镜精选');

    const favViewAfterFlowUnfav = await userA.req('GET', '/api/console/library?view=favorites');
    assert.equal(
      (favViewAfterFlowUnfav.json.items as any[]).some((it) => it.key === flowVideoKey),
      false,
      'Flow-unfavorited work must leave view=favorites'
    );

    const flowRefav = await userA.req('PATCH', `/api/flow/jobs/${flowVideoJobId}/favorite`, {
      body: { is_favorite: true },
    });
    assert.equal(flowRefav.status, 200);
    const favViewAfterFlowRefav = await userA.req('GET', '/api/console/library?view=favorites');
    const refavItem = (favViewAfterFlowRefav.json.items as any[]).find((it) => it.key === flowVideoKey);
    assert.ok(refavItem, 'Flow re-favorite must reflect back in Works Library view=favorites');
    assert.equal(refavItem.favorite, true);
    assert.equal(refavItem.folder, '分镜精选');

    // 7.3 Multi-output job (n = 2): favoriting job:0 does NOT bleed to job:1; purging trashed job:0 keeps job:1 intact & downloadable
    const multiGen = await userA.req('POST', '/api/console/playground/image', {
      body: {
        model_id: 'gpt-image-2',
        prompt: '双图多输出隔离与局部清理测试',
        resolution: '720x1280',
        n: 2,
      },
    });
    assert.equal(multiGen.status, 201, `multi-output generation failed: ${multiGen.status} ${multiGen.text}`);
    const multiJobId = multiGen.json.job.id as string;
    const key0 = `${multiJobId}:0`;
    const key1 = `${multiJobId}:1`;

    const favOnlyZero = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [key0], favorite: true },
    });
    assert.equal(favOnlyZero.status, 200);

    const multiLibAfterFav = await userA.req(
      'GET',
      `/api/console/library?q=${encodeURIComponent(multiJobId)}`
    );
    assert.equal(multiLibAfterFav.status, 200);
    const multiItem0 = (multiLibAfterFav.json.items as any[]).find((it) => it.key === key0);
    const multiItem1 = (multiLibAfterFav.json.items as any[]).find((it) => it.key === key1);
    assert.ok(multiItem0 && multiItem1, 'both outputs of n=2 job must exist in library');
    assert.equal(multiItem0.favorite, true, 'job:0 must be favorited');
    assert.equal(multiItem1.favorite, false, 'favoriting job:0 must NOT bleed favorite=true onto sibling job:1');

    // Trash and purge ONLY job:0
    const trashZero = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [key0], trashed: true },
    });
    assert.equal(trashZero.status, 200);

    const purgeZero = await userA.req('POST', '/api/console/library/purge', {
      body: { keys: [key0] },
    });
    assert.equal(purgeZero.status, 200, `partial purge failed: ${purgeZero.status} ${purgeZero.text}`);
    assert.equal(purgeZero.json.ok, true);
    assert.equal(purgeZero.json.purged, 1);

    const multiJobRow = queryOne<{ deleted_at: string | null; is_favorite: number }>(
      ctx.db,
      'SELECT deleted_at, is_favorite FROM jobs WHERE id = ?',
      multiJobId
    )!;
    assert.equal(multiJobRow.deleted_at, null, 'parent job must stay alive while sibling job:1 remains');
    assert.equal(multiJobRow.is_favorite, 0, 'jobs.is_favorite must recompute to 0 after favorited job:0 is purged');

    const multiLibAfterPurge = await userA.req(
      'GET',
      `/api/console/library?q=${encodeURIComponent(multiJobId)}`
    );
    assert.equal(multiLibAfterPurge.status, 200);
    assert.equal((multiLibAfterPurge.json.items as any[]).length, 1);
    assert.equal(multiLibAfterPurge.json.items[0].key, key1);
    assert.equal(multiLibAfterPurge.json.items[0].outputIndex, 1);
    assert.equal(multiLibAfterPurge.json.items[0].favorite, false);

    const dlPurgedZero = await userA.req(
      'GET',
      `/api/console/library/download?keys=${encodeURIComponent(key0)}`
    );
    assert.equal(dlPurgedZero.status, 404);

    const dlSiblingOne = await userA.req(
      'GET',
      `/api/console/library/download?keys=${encodeURIComponent(key1)}`,
      { rawBinary: true }
    );
    assert.equal(dlSiblingOne.status, 200, 'sibling job:1 must remain downloadable after job:0 is purged');
    const siblingEntries = parseStoreZipNames(dlSiblingOne.buf);
    assert.equal(siblingEntries.length, 1);
    assert.deepEqual(siblingEntries[0].data.subarray(0, 4), Buffer.from([137, 80, 78, 71]));

    // 7.4 Purging a single-output trashed job referenced by flow_scene_clips & flow_projects.cover_url removes clip and clears cover_url
    const flowJobProject = queryOne<{ project_id: string }>(
      ctx.db,
      'SELECT project_id FROM jobs WHERE id = ?',
      flowVideoJobId
    )!;
    assert.ok(flowJobProject.project_id, 'flow video job must belong to a project');

    const nowIso = new Date().toISOString();
    execute(
      ctx.db,
      `INSERT INTO flow_scene_clips (
        id, project_id, org_id, job_id, output_index, media_type, title,
        position, duration_sec, trim_start_sec, trim_end_sec, transition, notes,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 0, 'video', '待清理分镜', 0, 5, 0, 5, 'cut', '', ?, ?)`,
      'clip_purge_test_01',
      flowJobProject.project_id,
      orgAId,
      flowVideoJobId,
      nowIso,
      nowIso
    );
    execute(
      ctx.db,
      'UPDATE flow_projects SET cover_url = ? WHERE id = ? AND org_id = ?',
      `${flowVideoJobId}/poster.png`,
      flowJobProject.project_id,
      orgAId
    );

    const trashFlowVid = await userA.req('POST', '/api/console/library/marks', {
      body: { keys: [flowVideoKey], trashed: true },
    });
    assert.equal(trashFlowVid.status, 200);

    const purgeFlowVid = await userA.req('POST', '/api/console/library/purge', {
      body: { keys: [flowVideoKey] },
    });
    assert.equal(purgeFlowVid.status, 200, `flow video purge failed: ${purgeFlowVid.status} ${purgeFlowVid.text}`);
    assert.equal(purgeFlowVid.json.ok, true);
    assert.equal(purgeFlowVid.json.purged, 1);

    const clipRemaining = queryOne<{ cnt: number }>(
      ctx.db,
      'SELECT COUNT(*) AS cnt FROM flow_scene_clips WHERE org_id = ? AND job_id = ?',
      orgAId,
      flowVideoJobId
    )!;
    assert.equal(clipRemaining.cnt, 0, 'flow_scene_clips referencing purged job must be removed');

    const projCoverAfterPurge = queryOne<{ cover_url: string | null }>(
      ctx.db,
      'SELECT cover_url FROM flow_projects WHERE id = ? AND org_id = ?',
      flowJobProject.project_id,
      orgAId
    )!;
    assert.ok(
      !projCoverAfterPurge.cover_url,
      `flow_projects.cover_url must be cleared after purge, got: ${projCoverAfterPurge.cover_url}`
    );

    const purgedFlowJob = queryOne<{ deleted_at: string | null; is_favorite: number }>(
      ctx.db,
      'SELECT deleted_at, is_favorite FROM jobs WHERE id = ?',
      flowVideoJobId
    )!;
    assert.ok(purgedFlowJob.deleted_at, 'single-output purged job must have deleted_at set');
    assert.equal(purgedFlowJob.is_favorite, 0, 'purged job must have is_favorite reset to 0');
  });
});
