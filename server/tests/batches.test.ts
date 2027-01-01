import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { execute, queryOne } from '../src/db/connection.js';
import { getStableMediaExpiry } from '../src/security/crypto.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import type { UpstreamHttpTransport } from '../src/services/upstreamAdapter.js';

const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_B64 = TINY_PNG_BUF.toString('base64');

class BatchTestClient {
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
      headers?: Record<string, string>;
      skipCsrf?: boolean;
      rawBinary?: boolean;
    } = {}
  ): Promise<{ status: number; json: any; text: string; buf?: Buffer; headers: Headers }> {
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
    if (opts.rawBinary) {
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, json: null, text: '', buf, headers: res.headers };
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text, headers: res.headers };
  }
}

interface ParsedZipEntry {
  name: string;
  flags: number;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Buffer;
}

function parseStoreZip(buf: Buffer): ParsedZipEntry[] {
  assert.ok(buf.length >= 22, 'ZIP buffer 太短');
  assert.equal(buf.readUInt32LE(0), 0x04034b50, 'ZIP 必须以 PK\\x03\\x04 Local File Header 开头');

  // 从尾部向前寻找 End of Central Directory (0x06054b50)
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
    const crc32 = buf.readUInt32LE(ptr + 16);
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
      crc32,
      compressedSize,
      uncompressedSize,
      data,
    });

    ptr += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

async function pollBatchUntilTerminal(
  client: BatchTestClient,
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
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  throw new Error(`轮询批量任务超时 (${batchId})，最后状态: ${JSON.stringify(last?.batch)}`);
}

describe('PrismForge AI — 批量并发做图工厂（Batch Studio）全链路、扣费退费、ZIP 打包与多租户安全', () => {
  let tmpDir: string;
  let ctx: PrismForgeAppContext;
  let server: http.Server;
  let baseUrl: string;

  const mockUpstream = {
    delayMs: 0,
    failForceItem: true,
    transientAttempts: new Map<string, number>(),
  };

  const mockTransport: UpstreamHttpTransport = {
    validateUrl: async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.endsWith('.mock-batch.test')) {
        return { allowed: true, normalizedUrl: parsed.toString() };
      }
      return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
    },
    fetch: async (url: string, init: RequestInit) => {
      if (url === 'https://img.mock-batch.test/v1/models') {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'gpt-image-2', object: 'model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://img.mock-batch.test/v1/images/generations' && init.method === 'POST') {
        if (mockUpstream.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, mockUpstream.delayMs));
        }
        const parsed = JSON.parse(String(init.body || '{}')) as { prompt?: string };
        const prompt = String(parsed.prompt || '');

        if (prompt.includes('FORCE_FAIL_ITEM') && mockUpstream.failForceItem) {
          return new Response(
            JSON.stringify({ error: { message: 'upstream model overloaded 502' } }),
            { status: 502, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (prompt.includes('TRANSIENT_ONCE')) {
          const prev = mockUpstream.transientAttempts.get(prompt) ?? 0;
          mockUpstream.transientAttempts.set(prompt, prev + 1);
          if (prev === 0) {
            return new Response(JSON.stringify({ error: 'temporary 503' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            });
          }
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-batch-'));
    ctx = createApp(
      {
        dbPath: path.join(tmpDir, 'batch.db'),
        mediaDir: path.join(tmpDir, 'media'),
        nodeEnv: 'test',
        skipDotEnv: true,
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

  it('6 条提示词 3 并发秒返 202、定向包优先原子扣减与余额零误差、Idempotency-Key 幂等、ZIP 与防公式注入 manifest.csv、IDOR/CSRF 严格阻断', async () => {
    const admin = new BatchTestClient(baseUrl);
    assert.equal(
      (await admin.req('POST', '/api/admin/auth/login', {
        body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
      })).status,
      200
    );

    // 注册机构 A 与机构 B（验证多租户隔离）
    const orgA = new BatchTestClient(baseUrl);
    const regA = await orgA.req('POST', '/api/auth/register', {
      body: {
        org_name: 'TikTok 极简装饰画工坊 A',
        name: '店长A',
        email: 'batch-a@decor.test',
        password: 'Batch#OrgA2026!',
      },
    });
    assert.equal(regA.status, 201);
    const orgAId = regA.json.organization.id as string;

    const orgB = new BatchTestClient(baseUrl);
    const regB = await orgB.req('POST', '/api/auth/register', {
      body: {
        org_name: '竞品装饰画工坊 B',
        name: '店长B',
        email: 'batch-b@decor.test',
        password: 'Batch#OrgB2026!',
      },
    });
    assert.equal(regB.status, 201);

    // 未登录 401 & 缺 CSRF 403 门禁
    const anon = new BatchTestClient(baseUrl);
    assert.equal((await anon.req('GET', '/api/console/batches')).status, 401);
    const noCsrf = await orgA.req('POST', '/api/console/batches', {
      skipCsrf: true,
      body: { modelId: 'gpt-image-2', prompts: ['test'] },
    });
    assert.equal(noCsrf.status, 403);

    // 0 余额 + 0 额度提交应立即 402 拦截，防止垃圾建批
    const zeroBal = await orgA.req('POST', '/api/console/batches', {
      body: { modelId: 'gpt-image-2', resolution: '1024x1024', concurrency: 3, prompts: ['零余额拦截测试'] },
    });
    assert.equal(zeroBal.status, 402);

    // 为机构 A 精准发放：image_lite 额度桶 4 张（仅限 gpt-image-2）+ 余额 500 分（¥5.00）
    const now = new Date().toISOString();
    execute(
      ctx.db,
      `INSERT INTO org_quota_buckets (
        id, org_id, bucket_key, unit_type, allowed_models_json, remaining, frozen, total_granted, updated_at
      ) VALUES (?, ?, 'image_lite', 'image', '["gpt-image-2"]', 4, 0, 4, ?)`,
      `bkt_test_${Date.now()}`,
      orgAId,
      now
    );
    execute(
      ctx.db,
      'UPDATE organizations SET image_quota_remaining = 4, balance_cents = 500, updated_at = ? WHERE id = ?',
      now,
      orgAId
    );

    // 提交 6 条提示词（含一条防公式注入测试 =CMD...），3 并发，携带 Idempotency-Key
    const prompts6 = [
      '=CMD|\' /C calc\'!A0 极简北欧情侣线条装饰画',
      '复古黑胶唱片咖啡角海报，暖色调胶片质感',
      '侘寂风米白肌理几何抽象客厅挂画',
      '法式油画莫奈花园睡莲卧室装饰画',
      '现代赛博霓虹东京雨夜艺术挂画',
      '日式极简富士山晨雾禅意玄关画',
    ];
    const submitStart = Date.now();
    const createRes = await orgA.req('POST', '/api/console/batches', {
      headers: { 'Idempotency-Key': 'batch-idem-key-001' },
      body: {
        title: 'TikTok 爆款装饰画首测 6 张',
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        concurrency: 3,
        prompts: prompts6,
      },
    });
    const submitMs = Date.now() - submitStart;
    assert.equal(createRes.status, 202);
    assert.ok(submitMs < 1500, `创建批量任务应秒返 202，实际 ${submitMs}ms`);
    assert.equal(createRes.json.idempotent_replay, false);
    const batchId = createRes.json.batch.id as string;
    assert.equal(createRes.json.items.length, 6);

    // 同一 Idempotency-Key 重放：绝不重复建批，返回同一 batch.id
    const replayRes = await orgA.req('POST', '/api/console/batches', {
      headers: { 'Idempotency-Key': 'batch-idem-key-001' },
      body: {
        title: 'TikTok 爆款装饰画首测 6 张',
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        concurrency: 3,
        prompts: prompts6,
      },
    });
    assert.equal(replayRes.status, 202);
    assert.equal(replayRes.json.idempotent_replay, true);
    assert.equal(replayRes.json.batch.id, batchId);

    // 轮询直至 6 张全部完成
    const done = await pollBatchUntilTerminal(orgA, batchId);
    assert.equal(done.batch.status, 'completed');
    assert.equal(done.batch.succeededItems, 6);
    assert.equal(done.batch.failedItems, 0);
    assert.equal(done.batch.totalQuotaUsed, 4, '前 4 张应优先原子扣减 image_lite 定向包');
    assert.equal(done.batch.totalChargedCents, 30, '后 2 张应精确按 15 分/张扣余额共 30 分');

    // 核验机构 A 最终账本与额度桶零误差
    const orgAAfter = queryOne<{ balance_cents: number; image_quota_remaining: number }>(
      ctx.db,
      'SELECT balance_cents, image_quota_remaining FROM organizations WHERE id = ?',
      orgAId
    )!;
    assert.equal(orgAAfter.image_quota_remaining, 0);
    assert.equal(orgAAfter.balance_cents, 470);
    const bktAfter = queryOne<{ remaining: number }>(
      ctx.db,
      "SELECT remaining FROM org_quota_buckets WHERE org_id = ? AND bucket_key = 'image_lite'",
      orgAId
    )!;
    assert.equal(bktAfter.remaining, 0);

    // 核验每条明细均具备有效受控签名 mediaUrl 且真实可下载 PNG
    for (const item of done.items) {
      assert.equal(item.status, 'succeeded');
      assert.ok(typeof item.mediaUrl === 'string' && item.mediaUrl.startsWith('/api/media/'));
    }
    const imgDownload = await fetch(`${baseUrl}${done.items[0].mediaUrl}`);
    assert.equal(imgDownload.status, 200);
    const imgBuf = Buffer.from(await imgDownload.arrayBuffer());
    assert.deepEqual(imgBuf.subarray(0, 4), Buffer.from([137, 80, 78, 71]));

    // 列表接口返回该批次
    const listRes = await orgA.req('GET', '/api/console/batches?limit=20');
    assert.equal(listRes.status, 200);
    assert.ok(listRes.json.batches.some((b: any) => b.id === batchId));

    // 下载 ZIP 并严格解析二进制结构：PK 头 + 6 张合法 PNG + 带 UTF-8 BOM 且防公式注入的 manifest.csv
    const zipRes = await orgA.req('GET', `/api/console/batches/${batchId}/download-zip`, {
      rawBinary: true,
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    assert.ok((zipRes.headers.get('content-disposition') || '').includes(`prismforge-batch-${batchId}.zip`));
    const entries = parseStoreZip(zipRes.buf!);
    assert.equal(entries.length, 7, '应包含 6 张 PNG + 1 份 manifest.csv');

    const pngEntries = entries.filter((e) => e.name.toLowerCase().endsWith('.png'));
    assert.equal(pngEntries.length, 6);
    for (const png of pngEntries) {
      assert.equal(png.flags & 0x0800, 0x0800, 'ZIP 条目应置位 UTF-8 标志位 0x0800');
      assert.ok(!png.name.includes('..') && !png.name.includes('/'), 'ZIP 文件名不得含路径遍历');
      assert.deepEqual(png.data.subarray(0, 4), Buffer.from([137, 80, 78, 71]), `${png.name} 必须为合法 PNG`);
    }

    const csvEntry = entries.find((e) => e.name === 'manifest.csv');
    assert.ok(csvEntry, 'ZIP 内必须包含 manifest.csv');
    assert.deepEqual(
      csvEntry.data.subarray(0, 3),
      Buffer.from([0xef, 0xbb, 0xbf]),
      'manifest.csv 必须带 UTF-8 BOM'
    );
    const csvText = csvEntry.data.subarray(3).toString('utf8');
    assert.ok(csvText.includes("'=CMD"), '以 = 开头的提示词在 manifest.csv 中必须加单引号防 Excel 公式注入');

    // 跨机构 B 访问机构 A 的详情 / 取消 / 重试 / 下载 ZIP 全部严格返回 404（防 IDOR）
    assert.equal((await orgB.req('GET', `/api/console/batches/${batchId}`)).status, 404);
    assert.equal((await orgB.req('POST', `/api/console/batches/${batchId}/cancel`)).status, 404);
    assert.equal((await orgB.req('POST', `/api/console/batches/${batchId}/retry-failed`)).status, 404);
    assert.equal((await orgB.req('GET', `/api/console/batches/${batchId}/download-zip`)).status, 404);

    // 验证 /api/console/batches 专属 1MB JSON 解析器可接收 > 256KB 的超长批量提示词请求（不被全局 256KB 拦截）
    const bigPrompts = Array.from({ length: 12 }, (_, idx) => `${idx + 1}_` + '中'.repeat(9500));
    const bigPayloadBytes = Buffer.byteLength(JSON.stringify({ modelId: 'gpt-image-2', prompts: bigPrompts }), 'utf8');
    assert.ok(bigPayloadBytes > 300_000, '测试载荷应超过 256KB');
    const bigRes = await orgA.req('POST', '/api/console/batches', {
      body: { modelId: 'gpt-image-2', resolution: '1024x1024', concurrency: 1, prompts: bigPrompts },
    });
    assert.equal(bigRes.status, 202, '批量路由应支持最大 1MB JSON 请求体');
    // 立刻取消以免后台多跑
    await orgA.req('POST', `/api/console/batches/${bigRes.json.batch.id}/cancel`);
    await pollBatchUntilTerminal(orgA, bigRes.json.batch.id);
  });

  it('余额中途耗尽安全停跑绝不为负、上游单张失败自动重试与全额退费、retry-failed 仅补跑失败项且 cancel 不扣排队项', async () => {
    const admin = new BatchTestClient(baseUrl);
    assert.equal(
      (await admin.req('POST', '/api/admin/auth/login', {
        body: { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
      })).status,
      200
    );

    // 1. 余额中途耗尽测试（机构余额仅够 2 张 = 30 分，提交 5 张）
    const lowOrg = new BatchTestClient(baseUrl);
    const regLow = await lowOrg.req('POST', '/api/auth/register', {
      body: {
        org_name: '低余额耗尽测试机构',
        name: '低余额用户',
        email: 'low-bal@decor.test',
        password: 'Batch#LowBal2026!',
      },
    });
    assert.equal(regLow.status, 201);
    const lowOrgId = regLow.json.organization.id as string;
    execute(ctx.db, 'UPDATE organizations SET balance_cents = 30 WHERE id = ?', lowOrgId);

    const lowSubmit = await lowOrg.req('POST', '/api/console/batches', {
      body: {
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        concurrency: 2,
        promptsText: '图一\n图二\n图三\n图四\n图五',
      },
    });
    assert.equal(lowSubmit.status, 202);
    const lowDone = await pollBatchUntilTerminal(lowOrg, lowSubmit.json.batch.id);
    assert.equal(lowDone.batch.status, 'partial_failed');
    assert.equal(lowDone.batch.succeededItems, 2);
    assert.equal(lowDone.batch.failedItems, 3);
    const lowOrgAfter = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      lowOrgId
    )!;
    assert.equal(lowOrgAfter.balance_cents, 0, '余额耗尽后精确归零，绝不能扣出负余额');

    // 2. 绑定 Mock 上游渠道，测试：瞬断自动重试 1 次 + 持续失败 100% 自动退费 + retry-failed 仅补跑失败项
    const chRes = await admin.req('POST', '/api/admin/channels', {
      body: {
        name: 'BatchMockImgChannel',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: 'https://img.mock-batch.test/v1',
        api_key: 'sk-batch-mock-9999',
        cost_per_unit_cents: 5,
        enabled: true,
        autoSyncEnabled: true,
        discoveredModels: ['gpt-image-2'],
      },
    });
    assert.equal(chRes.status, 201);
    const chId = chRes.json.channel.id as string;
    // 确保 gpt-image-2 路由到该 mock 渠道
    const bindModel = await admin.req('PATCH', '/api/admin/models/gpt-image-2', {
      body: { provider_type: 'openai_compatible', channel_id: chId, upstream_model_id: 'gpt-image-2' },
    });
    assert.equal(bindModel.status, 200);

    const retryOrg = new BatchTestClient(baseUrl);
    const regRetry = await retryOrg.req('POST', '/api/auth/register', {
      body: {
        org_name: '退费与补跑测试机构',
        name: '运营小王',
        email: 'retry-test@decor.test',
        password: 'Batch#Retry2026!',
      },
    });
    assert.equal(regRetry.status, 201);
    const retryOrgId = regRetry.json.organization.id as string;
    execute(ctx.db, 'UPDATE organizations SET balance_cents = 1000 WHERE id = ?', retryOrgId);

    mockUpstream.delayMs = 0;
    mockUpstream.failForceItem = true;
    mockUpstream.transientAttempts.clear();

    const mixedSubmit = await retryOrg.req('POST', '/api/console/batches', {
      body: {
        title: '故障退费与重跑测试',
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        concurrency: 2,
        prompts: [
          '正常画作 A',
          'TRANSIENT_ONCE 偶发 503 自动重试画作 B',
          'FORCE_FAIL_ITEM 必然失败退费画作 C',
          '正常画作 D',
        ],
      },
    });
    assert.equal(mixedSubmit.status, 202);
    const mixedId = mixedSubmit.json.batch.id as string;
    const mixedDone = await pollBatchUntilTerminal(retryOrg, mixedId);
    assert.equal(mixedDone.batch.status, 'partial_failed');
    assert.equal(mixedDone.batch.succeededItems, 3);
    assert.equal(mixedDone.batch.failedItems, 1);

    const transientItem = mixedDone.items.find((i: any) => i.prompt.includes('TRANSIENT_ONCE'));
    assert.equal(transientItem.status, 'succeeded', '偶发 503 应自动重试 1 次并成功');
    assert.ok(transientItem.attempts >= 2);

    const failedItem = mixedDone.items.find((i: any) => i.prompt.includes('FORCE_FAIL_ITEM'));
    assert.equal(failedItem.status, 'failed');
    assert.equal(failedItem.costCents, 0, '失败项实扣费用必须退回归零');

    const balAfterFail = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      retryOrgId
    )!.balance_cents;
    assert.equal(balAfterFail, 1000 - 3 * 15, '失败单张费用必须 100% 原子退回，仅实扣成功的 3 张 (45 分)');

    // 恢复上游并调用 retry-failed：仅补跑失败的 1 张，不重复扣费已成功的 3 张
    mockUpstream.failForceItem = false;
    const retryRes = await retryOrg.req('POST', `/api/console/batches/${mixedId}/retry-failed`);
    assert.equal(retryRes.status, 202);
    assert.equal(retryRes.json.retriedCount, 1);

    const afterRetry = await pollBatchUntilTerminal(retryOrg, mixedId);
    assert.equal(afterRetry.batch.status, 'completed');
    assert.equal(afterRetry.batch.succeededItems, 4);
    assert.equal(afterRetry.batch.failedItems, 0);

    const balAfterRetry = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      retryOrgId
    )!.balance_cents;
    assert.equal(balAfterRetry, 1000 - 4 * 15, '补跑 1 张仅再扣 15 分，绝不重复扣已成功的 3 张');

    // 3. 测试 cancel 取消排队项不扣费 & 无成功图时 download-zip 返回 400 NO_SUCCEEDED_IMAGES
    mockUpstream.delayMs = 120;
    const balBeforeCancel = balAfterRetry;
    const cancelSubmit = await retryOrg.req('POST', '/api/console/batches', {
      body: {
        title: '取消排队测试批次',
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        concurrency: 1,
        prompts: ['排队1', '排队2', '排队3', '排队4', '排队5', '排队6'],
      },
    });
    assert.equal(cancelSubmit.status, 202);
    const cancelBatchId = cancelSubmit.json.batch.id as string;

    await new Promise((resolve) => setTimeout(resolve, 35));
    const cancelRes = await retryOrg.req('POST', `/api/console/batches/${cancelBatchId}/cancel`);
    assert.equal(cancelRes.status, 200);

    const cancelDone = await pollBatchUntilTerminal(retryOrg, cancelBatchId);
    assert.ok(cancelDone.batch.cancelledItems >= 1, '应至少取消 1 条尚未开始的排队项');
    assert.equal(
      cancelDone.batch.succeededItems + cancelDone.batch.cancelledItems + cancelDone.batch.failedItems,
      6
    );
    const cancelledRows = cancelDone.items.filter((i: any) => i.status === 'cancelled');
    for (const cItem of cancelledRows) {
      assert.equal(cItem.costCents, 0);
      assert.equal(cItem.quotaUnitsUsed, 0);
    }
    const balAfterCancel = queryOne<{ balance_cents: number }>(
      ctx.db,
      'SELECT balance_cents FROM organizations WHERE id = ?',
      retryOrgId
    )!.balance_cents;
    assert.equal(
      balAfterCancel,
      balBeforeCancel - cancelDone.batch.succeededItems * 15,
      '取消的排队项绝不扣费，仅扣实际已成功项'
    );

    // 测试全失败批次调用 download-zip 返回 400 NO_SUCCEEDED_IMAGES
    mockUpstream.delayMs = 0;
    mockUpstream.failForceItem = true;
    const allFailSubmit = await retryOrg.req('POST', '/api/console/batches', {
      body: {
        modelId: 'gpt-image-2',
        resolution: '1024x1024',
        concurrency: 1,
        prompts: ['FORCE_FAIL_ITEM 全部失败测试'],
      },
    });
    assert.equal(allFailSubmit.status, 202);
    const allFailId = allFailSubmit.json.batch.id as string;
    const allFailDone = await pollBatchUntilTerminal(retryOrg, allFailId);
    assert.equal(allFailDone.batch.status, 'failed');
    const emptyZip = await retryOrg.req('GET', `/api/console/batches/${allFailId}/download-zip`);
    assert.equal(emptyZip.status, 400);
    assert.equal(emptyZip.json?.error?.code, 'NO_SUCCEEDED_IMAGES');
  });

  it('WebP 极速缩略图、稳定 6 小时签名窗口、ETag/304 强缓存、非法宽度安全钳制、?download=1 与跨租户 403 防护', async () => {
    // 1. 验证稳定 6 小时签名窗口（同桶恒定且剩余有效期恒在 6~12 小时）
    const bucketStart = 21600 * 80000; // exact multiple of 6h
    const expA = getStableMediaExpiry(bucketStart + 10);
    const expB = getStableMediaExpiry(bucketStart + 12345);
    assert.equal(expA, expB, '同一 6 小时桶内签名过期时间必须恒定不变以激活浏览器缓存');
    assert.ok(expA - (bucketStart + 10) >= 21600 && expA - (bucketStart + 10) <= 43200);
    assert.ok(expB - (bucketStart + 12345) >= 21600 && expB - (bucketStart + 12345) <= 43200);

    // 注册隔离测试机构 C 与 越权测试机构 D
    const orgC = new BatchTestClient(baseUrl);
    const regC = await orgC.req('POST', '/api/auth/register', {
      body: {
        org_name: '缩略图测速工坊 C',
        name: '用户C',
        email: 'thumb-c@decor.test',
        password: 'Thumb#OrgC2026!',
      },
    });
    assert.equal(regC.status, 201);
    const orgCId = regC.json.organization.id as string;
    execute(ctx.db, 'UPDATE organizations SET balance_cents = 5000 WHERE id = ?', orgCId);

    const orgD = new BatchTestClient(baseUrl);
    const regD = await orgD.req('POST', '/api/auth/register', {
      body: {
        org_name: '跨租户窥探工坊 D',
        name: '用户D',
        email: 'thumb-d@decor.test',
        password: 'Thumb#OrgD2026!',
      },
    });
    assert.equal(regD.status, 201);

    // 2. 通过 Playground 使用 builtin 引擎生成真实多色高分辨率 PNG（验证 Playground 透出 thumbUrl / thumb_url）
    const pgRes = await orgC.req('POST', '/api/console/playground/image', {
      body: {
        model_id: 'gpt-image-2.5',
        prompt: '北欧极光森林瀑布与金色几何棱镜高端商业艺术挂画，丰富色彩细节',
        resolution: '1024x1024',
        n: 1,
      },
    });
    assert.equal(pgRes.status, 201);
    const pgJobId = pgRes.json.job.id as string;
    const pgOut = pgRes.json.job.outputs[0];
    assert.ok(typeof pgOut.url === 'string' && pgOut.url.startsWith('/api/media/'));
    assert.ok(typeof pgOut.thumbUrl === 'string' && pgOut.thumbUrl.includes('variant=thumb&w=480'));
    assert.equal(pgOut.thumb_url, pgOut.thumbUrl);

    // 再次查询同一任务详情，验证同一签名窗口内 url 与 thumbUrl 完全一致（不抖动）
    const pgDetail = await orgC.req('GET', `/api/console/jobs/${pgJobId}`);
    assert.equal(pgDetail.status, 200);
    assert.equal(pgDetail.json.job.outputs[0].url, pgOut.url);
    assert.equal(pgDetail.json.job.outputs[0].thumbUrl, pgOut.thumbUrl);

    // 3. 验证批量接口同步返回 thumbUrl / thumb_url（与稳定签名一致）
    const batchRes = await orgC.req('POST', '/api/console/batches', {
      body: {
        title: '缩略图验证批次',
        modelId: 'gpt-image-2.5',
        resolution: '1024x1024',
        concurrency: 1,
        prompts: ['法式花园油画装饰画，高饱和度丰富层次'],
      },
    });
    assert.equal(batchRes.status, 202);
    const batchDone = await pollBatchUntilTerminal(orgC, batchRes.json.batch.id);
    assert.equal(batchDone.batch.status, 'completed');
    const batchItem = batchDone.items[0];
    assert.ok(typeof batchItem.mediaUrl === 'string' && batchItem.mediaUrl.startsWith('/api/media/'));
    assert.ok(
      typeof batchItem.thumbUrl === 'string' && batchItem.thumbUrl.includes('variant=thumb&w=480'),
      '批量明细必须返回 thumbUrl 极速 WebP 缩略图链接'
    );
    assert.equal(batchItem.thumb_url, batchItem.thumbUrl);

    // 4. 拉取无损原图 PNG 与 480px WebP 缩略图，验证格式、强缓存头与显著体积压缩
    const origResp = await fetch(`${baseUrl}${batchItem.mediaUrl}`);
    assert.equal(origResp.status, 200);
    assert.equal(origResp.headers.get('content-type'), 'image/png');
    assert.equal(origResp.headers.get('cache-control'), 'private, max-age=86400, immutable');
    const origBuf = Buffer.from(await origResp.arrayBuffer());
    assert.deepEqual(origBuf.subarray(0, 4), Buffer.from([137, 80, 78, 71]), '无 variant 请求必须完整返回无损 PNG');

    const thumbResp = await fetch(`${baseUrl}${batchItem.thumbUrl}`);
    assert.equal(thumbResp.status, 200);
    assert.equal(thumbResp.headers.get('content-type'), 'image/webp');
    assert.equal(thumbResp.headers.get('cache-control'), 'private, max-age=86400, immutable');
    const thumbEtag = thumbResp.headers.get('etag');
    assert.ok(thumbEtag && thumbEtag.length > 4, '响应必须包含有效 ETag');
    const thumbBuf = Buffer.from(await thumbResp.arrayBuffer());
    assert.equal(thumbBuf.subarray(0, 4).toString('ascii'), 'RIFF', 'WebP 文件必须以 RIFF 开头');
    assert.equal(thumbBuf.subarray(8, 12).toString('ascii'), 'WEBP', 'WebP 文件必须包含 WEBP 魔数');
    assert.ok(
      thumbBuf.length < origBuf.length,
      `WebP 缩略图 (${thumbBuf.length}B) 应显著小于原始 PNG (${origBuf.length}B)`
    );

    // 5. 再次携带 If-None-Match 请求缩略图，返回 304 Not Modified 且保留 immutable 缓存头
    const notModifiedResp = await fetch(`${baseUrl}${batchItem.thumbUrl}`, {
      headers: { 'If-None-Match': thumbEtag! },
    });
    assert.equal(notModifiedResp.status, 304);
    assert.equal(notModifiedResp.headers.get('cache-control'), 'private, max-age=86400, immutable');
    assert.equal(notModifiedResp.headers.get('etag'), thumbEtag);

    // 6. 非法宽度 w=99999 安全钳制为 480，不爆盘、不产生 .thumb_99999.webp 文件
    const clampedUrl = `${batchItem.mediaUrl}&variant=thumb&w=99999`;
    const clampedResp = await fetch(`${baseUrl}${clampedUrl}`);
    assert.equal(clampedResp.status, 200);
    assert.equal(clampedResp.headers.get('content-type'), 'image/webp');
    const clampedBuf = Buffer.from(await clampedResp.arrayBuffer());
    assert.equal(clampedBuf.length, thumbBuf.length, '非法宽度 w=99999 应安全回落复用 480px 缩略图');
    const jobMediaDir = path.join(ctx.config.mediaDir, batchItem.jobId);
    const filesInDir = fs.readdirSync(jobMediaDir);
    assert.ok(filesInDir.some((f) => f.endsWith('.thumb_480.webp')), '应持久化缓存 .thumb_480.webp');
    assert.ok(!filesInDir.some((f) => f.includes('99999')), '绝不得为非法宽度生成磁盘缓存文件');

    // 7. ?download=1 附带 Content-Disposition: attachment
    const dlResp = await fetch(`${baseUrl}${batchItem.mediaUrl}&download=1`);
    assert.equal(dlResp.status, 200);
    assert.ok((dlResp.headers.get('content-disposition') || '').includes('attachment; filename='));

    // 8. 跨租户无签名访问 ?variant=thumb 依然严格返回 403 MEDIA_FORBIDDEN
    const unsignedThumbPath = `/api/media/${batchItem.jobId}/${batchItem.filename}?variant=thumb&w=480`;
    const crossTenantThumb = await orgD.req('GET', unsignedThumbPath);
    assert.equal(crossTenantThumb.status, 403);
    assert.equal(crossTenantThumb.json?.error?.code, 'MEDIA_FORBIDDEN');
    const anonThumb = await fetch(`${baseUrl}${unsignedThumbPath}`);
    assert.equal(anonThumb.status, 403);
  });
});
