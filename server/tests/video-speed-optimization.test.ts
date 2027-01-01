import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, type PrismForgeAppContext } from '../src/app.js';
import { resolveConfig } from '../src/config.js';
import { execute, queryOne } from '../src/db/connection.js';
import { AppError } from '../src/middleware/errorHandler.js';
import { buildSignedMediaUrls, encryptSecret } from '../src/security/crypto.js';
import { validateOutboundUrl } from '../src/security/ssrf.js';
import type { ModelRow, OrgRow } from '../src/services/billing.js';
import { formatJobRow, type JobRow } from '../src/services/jobRunner.js';
import {
  drainBackgroundCompressQueueForShutdown,
  getBackgroundCompressQueueSize,
  isFaststartVideo,
  remuxFaststartAsync,
  scheduleBackgroundVideoCompress,
} from '../src/services/mediaOptimizer.js';
import {
  computeUpstreamPollIntervalMs,
  estimateSmoothPollingProgress,
  executeChannelVideo,
  runVideoProvider,
  type UpstreamChannelRow,
  type UpstreamHttpTransport,
  type VideoProgressUpdate,
} from '../src/services/upstreamAdapter.js';

function makeMp4Box(type: string, payloadBytes: number): Buffer {
  const totalSize = 8 + payloadBytes;
  const buf = Buffer.alloc(totalSize);
  buf.writeUInt32BE(totalSize, 0);
  buf.write(type, 4, 4, 'latin1');
  return buf;
}

function makeSyntheticMp4(order: 'faststart' | 'moov_at_end', mdatPayloadBytes = 4096): Buffer {
  const ftyp = makeMp4Box('ftyp', 16);
  ftyp.write('isom', 8, 4, 'latin1');
  const moov = makeMp4Box('moov', 64);
  const mdat = makeMp4Box('mdat', mdatPayloadBytes);
  return order === 'faststart'
    ? Buffer.concat([ftyp, moov, mdat])
    : Buffer.concat([ftyp, mdat, moov]);
}

function createSampleJobRow(overrides: Partial<JobRow> = {}): JobRow {
  const now = new Date().toISOString();
  return {
    id: 'job_test_poster_001',
    org_id: 'org_test_001',
    user_id: 'usr_test_001',
    api_key_id: null,
    source: 'playground',
    model_id: 'veo-3.1-lite',
    model_name: 'Veo 3.1 Lite',
    unit_type: 'video',
    status: 'succeeded',
    progress: 100,
    prompt: 'A cinematic ocean wave at golden hour',
    negative_prompt: '',
    resolution: '720p',
    style: 'cinematic',
    fps: 24,
    requested_quantity: 5,
    actual_quantity: 5,
    unit_adjusted_cents: 20,
    discount_bps: 10000,
    estimated_cost_cents: 100,
    frozen_cents: 100,
    actual_cost_cents: 100,
    refunded_cents: 0,
    billing_mode: 'balance',
    with_audio: 1,
    quota_bucket: null,
    quota_units_used: 0,
    quota_units_frozen: 0,
    quota_units_refunded: 0,
    channel_id: null,
    upstream_cost_cents: 0,
    outputs_json: JSON.stringify([
      {
        index: 0,
        filename: 'video.mp4',
        type: 'video',
        width: 1280,
        height: 720,
        size_bytes: 123456,
        duration_seconds: 5,
      },
    ]),
    poster_url: 'poster_frame.jpg',
    error_message: null,
    project_id: null,
    flow_mode: 'standard',
    stack_id: null,
    parent_job_id: null,
    params_json: '{}',
    is_favorite: 0,
    created_at: now,
    started_at: now,
    completed_at: now,
    ...overrides,
  };
}

describe('PrismForge AI — 视频生成与交付极速优化专项测试', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-vidspeed-'));
  });

  after(() => {
    drainBackgroundCompressQueueForShutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. computeUpstreamPollIntervalMs：测试环境钳制 20..250ms，生产环境自适应退避 1500 -> 2500 -> 4000ms', () => {
    // 测试环境
    assert.equal(computeUpstreamPollIntervalMs(0, true, 5), 20);
    assert.equal(computeUpstreamPollIntervalMs(5_000, true, 25), 25);
    assert.equal(computeUpstreamPollIntervalMs(60_000, true, 120), 120);
    assert.equal(computeUpstreamPollIntervalMs(200_000, true, 350), 250);

    // 生产环境三段自适应退避
    assert.equal(computeUpstreamPollIntervalMs(0, false, 350), 1_500);
    assert.equal(computeUpstreamPollIntervalMs(29_999, false, 350), 1_500);
    assert.equal(computeUpstreamPollIntervalMs(30_000, false, 350), 2_500);
    assert.equal(computeUpstreamPollIntervalMs(119_999, false, 350), 2_500);
    assert.equal(computeUpstreamPollIntervalMs(120_000, false, 350), 4_000);
    assert.equal(computeUpstreamPollIntervalMs(600_000, false, 350), 4_000);
  });

  it('2. estimateSmoothPollingProgress：排队态最高封顶 <=28%（即使 10 分钟），渲染态平滑推进至 <=88%', () => {
    // 排队状态：queued / pending / waiting / submitted
    for (const status of ['queued', 'pending', 'waiting', 'submitted', 'QUEUED']) {
      const p0 = estimateSmoothPollingProgress(0, 1, false, status);
      const p90s = estimateSmoothPollingProgress(90_000, 30, false, status);
      const p10m = estimateSmoothPollingProgress(600_000, 150, false, status);
      const p60m = estimateSmoothPollingProgress(3_600_000, 900, false, status);
      assert.equal(p0, 12, `${status} 初始应为 12%`);
      assert.ok(p90s >= 12 && p90s <= 28, `${status} 90s 进度应在 12..28%，实际 ${p90s}`);
      assert.ok(p10m <= 28, `${status} 10 分钟进度绝不可超过 28%，实际 ${p10m}`);
      assert.ok(p60m <= 28, `${status} 60 分钟进度绝不可超过 28%，实际 ${p60m}`);
    }

    // 活跃渲染状态：processing / running / in_progress / undefined
    for (const status of ['processing', 'running', 'in_progress', undefined]) {
      const p0 = estimateSmoothPollingProgress(0, 1, false, status);
      const p140s = estimateSmoothPollingProgress(140_000, 40, false, status);
      const p10m = estimateSmoothPollingProgress(600_000, 150, false, status);
      assert.equal(p0, 18);
      assert.ok(p140s > 50 && p140s < 75, `140s 渲染进度应在 50..75%，实际 ${p140s}`);
      assert.ok(p10m >= 80 && p10m <= 88, `10 分钟渲染进度应趋近 88%，实际 ${p10m}`);
    }

    // 测试环境保留按轮询次数递增行为
    assert.equal(estimateSmoothPollingProgress(0, 1, true, 'queued'), 15);
    assert.equal(estimateSmoothPollingProgress(0, 4, true, 'processing'), 30);
    assert.equal(estimateSmoothPollingProgress(0, 100, true, 'processing'), 88);
  });

  it('3. isFaststartVideo + remuxFaststartAsync + 后台单并发队列严格去重验证', async () => {
    // 超过 4096 字节的 faststart MP4（ftyp + moov + mdat），确保走的是 faststart 探测分支而非小文件跳过
    const fastPath = path.join(tmpDir, 'synthetic-faststart.mp4');
    const fastBuf = makeSyntheticMp4('faststart', 5000);
    fs.writeFileSync(fastPath, fastBuf);

    assert.equal(isFaststartVideo(fastPath), true, 'moov 位于 mdat 之前应判定为 faststart');

    const t0 = Date.now();
    const res = await remuxFaststartAsync(fastPath);
    const elapsed = Date.now() - t0;
    assert.equal(res.optimized, false);
    assert.equal(res.skipped, true);
    assert.equal(res.faststart, true);
    assert.equal(res.beforeBytes, fastBuf.length);
    assert.equal(res.sizeBytes, fastBuf.length);
    assert.ok(elapsed < 500, `已 faststart 的 MP4 应瞬间跳过，实际耗时 ${elapsed}ms`);

    // 非 faststart MP4（ftyp + mdat + moov）应准确判定为 false
    const nonFastPath = path.join(tmpDir, 'synthetic-moov-end.mp4');
    fs.writeFileSync(nonFastPath, makeSyntheticMp4('moov_at_end', 5000));
    assert.equal(isFaststartVideo(nonFastPath), false, 'moov 位于 mdat 之后应判定为非 faststart');

    // 小于 4096 字节的极小文件也应直接 skipped + faststart
    const tinyPath = path.join(tmpDir, 'synthetic-tiny.mp4');
    fs.writeFileSync(tinyPath, makeSyntheticMp4('faststart', 128));
    const tinyRes = await remuxFaststartAsync(tinyPath);
    assert.equal(tinyRes.skipped, true);
    assert.equal(tinyRes.faststart, true);

    // 后台压缩队列：严格验证同路径去重（队列长度精确为 1，重复回调绝不触发）与双文件顺序消费
    let duplicateCbFired = false;
    let completedCount = 0;
    const bothDone = new Promise<void>((resolve) => {
      const onDone = (bgRes: { skipped?: boolean }) => {
        assert.equal(bgRes.skipped, true);
        completedCount += 1;
        if (completedCount === 2) resolve();
      };

      scheduleBackgroundVideoCompress(fastPath, { minBytes: 3_500_000, onComplete: onDone });
      assert.equal(getBackgroundCompressQueueSize(), 1, '首次入队后队列长度必须精确为 1');

      // 同路径重复入队必须被 queuedSet 精确去重，队列长度仍为 1 且重复回调不触发
      scheduleBackgroundVideoCompress(fastPath, {
        minBytes: 3_500_000,
        onComplete: () => {
          duplicateCbFired = true;
        },
      });
      assert.equal(getBackgroundCompressQueueSize(), 1, '重复入队同路径后队列长度必须仍为 1');

      // 入队第二个不同路径，队列长度精确增至 2
      scheduleBackgroundVideoCompress(tinyPath, { minBytes: 3_500_000, onComplete: onDone });
      assert.equal(getBackgroundCompressQueueSize(), 2, '入队第二个不同文件后队列长度必须精确为 2');
    });

    await bothDone;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(duplicateCbFired, false, '被去重的重复任务回调不得触发');
    assert.equal(getBackgroundCompressQueueSize(), 0, '全部消费完成后队列长度应归零');
  });

  it('4. 上游队列卡死快速失败（UPSTREAM_VIDEO_QUEUE_STALLED）与 JobRunner 余额/额度双轨 100% 全额退还', async () => {
    const stalledAppDir = path.join(tmpDir, 'stalled-app');
    fs.mkdirSync(stalledAppDir, { recursive: true });

    let pollHits = 0;
    const stalledTransport: UpstreamHttpTransport = {
      validateUrl: async (rawUrl: string) => {
        const parsed = new URL(rawUrl);
        if (parsed.hostname === 'stalled.vidopt.test') {
          return { allowed: true, normalizedUrl: parsed.toString() };
        }
        return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
      },
      fetch: async (url: string, init: RequestInit) => {
        const method = (init.method || 'GET').toUpperCase();
        if (url === 'https://stalled.vidopt.test/v1/videos/generations' && method === 'POST') {
          return new Response(
            JSON.stringify({ id: 'task_stalled_1', status: 'queued', progress: 0 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://stalled.vidopt.test/v1/videos/generations/task_stalled_1' && method === 'GET') {
          pollHits += 1;
          return new Response(
            JSON.stringify({ id: 'task_stalled_1', status: 'queued', progress: 0 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('not found', { status: 404 });
      },
    };

    let ctx: PrismForgeAppContext | null = null;
    const prevEnvStall = process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS;
    try {
      ctx = createApp(
        {
          dbPath: path.join(stalledAppDir, 'test.db'),
          mediaDir: path.join(stalledAppDir, 'media'),
          nodeEnv: 'test',
          skipDotEnv: true,
          videoJobStepDelayMs: 25,
        },
        { upstreamTransport: stalledTransport }
      );

      const now = new Date().toISOString();
      const channelId = 'ch_stalled_video_001';
      const encryptedKey = encryptSecret('sk-stalled-test-key-9999', ctx.config.appMasterKey);
      execute(
        ctx.db,
        `INSERT INTO upstream_channels (
          id, name, channel_type, protocol, base_url, auth_header, auth_prefix,
          api_key_encrypted, api_key_last4, default_headers_json, request_template_json,
          response_mapping_json, cost_per_unit_cents, weight, timeout_ms, enabled, created_at, updated_at
        ) VALUES (?, ?, 'video', 'openai_compatible', 'https://stalled.vidopt.test/v1', 'Authorization', 'Bearer ',
          ?, '9999', '{}', '{}', '{}', 50, 100, 30000, 1, ?, ?)`,
        channelId,
        'Stalled Video Test Channel',
        encryptedKey,
        now,
        now
      );

      const modelId = 'veo-stalled-test';
      execute(
        ctx.db,
        `INSERT INTO models (
          id, name, unit_type, billing_unit, price_per_unit_cents, description,
          supported_resolutions_json, default_resolution, status, provider_type,
          channel_id, upstream_model_id, created_at, updated_at
        ) VALUES (?, ?, 'video', 'per_second', 30, 'Stalled queue test video model',
          '["720p"]', '720p', 'active', 'openai_compatible',
          ?, 'veo-stalled-upstream', ?, ?)`,
        modelId,
        'Veo Stalled Test',
        channelId,
        now,
        now
      );

      const channelRow = queryOne<UpstreamChannelRow>(
        ctx.db,
        'SELECT * FROM upstream_channels WHERE id = ?',
        channelId
      )!;
      const modelRow = queryOne<ModelRow>(ctx.db, 'SELECT * FROM models WHERE id = ?', modelId)!;

      // 4A. 直接调用 executeChannelVideo：80ms 内快速失败抛出 UPSTREAM_VIDEO_QUEUE_STALLED
      const observedUpdates: VideoProgressUpdate[] = [];
      const tExec0 = Date.now();
      await assert.rejects(
        () =>
          executeChannelVideo(
            ctx!.config,
            channelRow,
            {
              jobId: 'job_direct_stall_1',
              model: modelRow,
              prompt: 'Test stalled queue fast fail',
              negativePrompt: '',
              resolution: '720p',
              style: 'cinematic',
              durationSeconds: 5,
              fps: 24,
              queueStallMsOverride: 80,
              onProgress: (u) => observedUpdates.push(u),
            },
            stalledTransport
          ),
        (err: unknown) => err instanceof Error && err.message === 'UPSTREAM_VIDEO_QUEUE_STALLED'
      );
      const execElapsed = Date.now() - tExec0;
      assert.ok(execElapsed < 1_000, `executeChannelVideo 应在 <1s 快速熔断，实际 ${execElapsed}ms`);
      assert.ok(pollHits >= 2, `至少应轮询 2 次确认卡死，实际 ${pollHits}`);
      assert.ok(
        observedUpdates.some((u) => u.stage === '上游排队等待中...' && u.upstreamStatus === 'queued'),
        '排队期间应上报真实阶段“上游排队等待中...”与 upstreamStatus=queued'
      );

      // 4B. 通过 runVideoProvider 调用：抛出 504 AppError(UPSTREAM_VIDEO_QUEUE_STALLED)
      const tProv0 = Date.now();
      await assert.rejects(
        () =>
          runVideoProvider(
            ctx!.config,
            {
              jobId: 'job_provider_stall_2',
              model: modelRow,
              prompt: 'Test provider queue stall error mapping',
              negativePrompt: '',
              resolution: '720p',
              style: 'cinematic',
              durationSeconds: 5,
              fps: 24,
              queueStallMsOverride: 80,
            },
            { db: ctx!.db, transport: stalledTransport }
          ),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 504 &&
          err.code === 'UPSTREAM_VIDEO_QUEUE_STALLED'
      );
      assert.ok(Date.now() - tProv0 < 1_000);

      // 4C. 通过 JobRunner 余额轨道验证：冻结积分在快速失败后 100% 全额退还，且失败态保留 queued 诊断信息
      const org = queryOne<OrgRow>(ctx.db, "SELECT * FROM organizations WHERE status = 'active' LIMIT 1")!;
      execute(
        ctx.db,
        'UPDATE organizations SET balance_cents = 5000, frozen_cents = 0, video_seconds_remaining = 0, video_seconds_frozen = 0 WHERE id = ?',
        org.id
      );
      execute(ctx.db, 'DELETE FROM org_quota_buckets WHERE org_id = ?', org.id);

      process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS = '80';
      const queued = ctx.jobRunner.enqueueVideoGeneration({
        orgId: org.id,
        userId: null,
        apiKeyId: null,
        actorEmail: 'qa@prismforge.ai',
        source: 'playground',
        modelId,
        prompt: 'Verify 100% credit refund when upstream queue stalls',
        negativePrompt: '',
        resolution: '720p',
        durationSeconds: 5,
        fps: 24,
        style: 'cinematic',
        idempotencyKey: null,
        idempotencyScope: 'test',
        ipAddress: '127.0.0.1',
        userAgent: 'node-test',
      });

      const frozenAmount = queued.job.frozen_cents;
      assert.ok(frozenAmount > 0, `下单时应成功冻结积分，实际 ${frozenAmount}`);
      assert.equal(queued.balanceCents, 5000 - frozenAmount);
      assert.equal(queued.frozenCents, frozenAmount);

      const deadline = Date.now() + 3_000;
      let finalJobRow: JobRow | undefined;
      while (Date.now() < deadline) {
        finalJobRow = queryOne<JobRow>(ctx.db, 'SELECT * FROM jobs WHERE id = ?', queued.job.id);
        if (finalJobRow && (finalJobRow.status === 'failed' || finalJobRow.status === 'succeeded')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.ok(finalJobRow, '任务记录应存在');
      assert.equal(finalJobRow.status, 'failed', '队列卡死任务应自动转为 failed');
      assert.equal(finalJobRow.refunded_cents, frozenAmount, '必须 100% 全额退还冻结积分');
      assert.equal(finalJobRow.actual_cost_cents, 0, '失败任务实扣金额必须为 0');
      assert.ok(
        finalJobRow.error_message?.includes('上游视频队列长时间无响应'),
        `错误信息应提示上游队列卡死并退费，实际：${finalJobRow.error_message}`
      );

      const formatted = formatJobRow(finalJobRow, ctx.config);
      assert.equal(formatted.params.upstream_status, 'queued');
      assert.equal(formatted.params.upstream_stage, '上游排队等待中...');

      const orgAfter = queryOne<OrgRow>(ctx.db, 'SELECT * FROM organizations WHERE id = ?', org.id)!;
      assert.equal(orgAfter.balance_cents, 5000, '机构可用积分必须恢复至 5000');
      assert.equal(orgAfter.frozen_cents, 0, '机构冻结积分必须清零');

      // 4D. 通过 JobRunner 视频时长额度包（quota 模式）验证：video_seconds_frozen 100% 全额退还（含额度桶）
      const bucketId = 'bkt_stall_quota_001';
      execute(
        ctx.db,
        `INSERT INTO org_quota_buckets (
          id, org_id, bucket_key, unit_type, allowed_models_json, remaining, frozen, total_granted, updated_at
        ) VALUES (?, ?, 'video_stall_test', 'video', ?, 30, 0, 30, ?)`,
        bucketId,
        org.id,
        JSON.stringify([modelId]),
        now
      );
      execute(
        ctx.db,
        'UPDATE organizations SET video_seconds_remaining = 30, video_seconds_frozen = 0 WHERE id = ?',
        org.id
      );

      const quotaQueued = ctx.jobRunner.enqueueVideoGeneration({
        orgId: org.id,
        userId: null,
        apiKeyId: null,
        actorEmail: 'qa@prismforge.ai',
        source: 'playground',
        modelId,
        prompt: 'Verify 100% quota seconds refund on upstream queue stall',
        negativePrompt: '',
        resolution: '720p',
        durationSeconds: 5,
        fps: 24,
        style: 'cinematic',
        idempotencyKey: null,
        idempotencyScope: 'test',
        ipAddress: '127.0.0.1',
        userAgent: 'node-test',
      });
      assert.equal(quotaQueued.job.billing_mode, 'quota');
      assert.ok(quotaQueued.job.quota_units_frozen > 0);
      assert.equal(quotaQueued.videoSecondsFrozen, quotaQueued.job.quota_units_frozen);
      assert.equal(quotaQueued.videoSecondsRemaining, 30 - quotaQueued.job.quota_units_frozen);

      const quotaDeadline = Date.now() + 3_000;
      let quotaFinalRow: JobRow | undefined;
      while (Date.now() < quotaDeadline) {
        quotaFinalRow = queryOne<JobRow>(ctx.db, 'SELECT * FROM jobs WHERE id = ?', quotaQueued.job.id);
        if (quotaFinalRow && (quotaFinalRow.status === 'failed' || quotaFinalRow.status === 'succeeded')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.ok(quotaFinalRow);
      assert.equal(quotaFinalRow.status, 'failed');
      assert.equal(quotaFinalRow.quota_units_used, 0);
      assert.equal(quotaFinalRow.quota_units_refunded, quotaQueued.job.quota_units_frozen);
      const orgQuotaAfter = queryOne<OrgRow>(ctx.db, 'SELECT * FROM organizations WHERE id = ?', org.id)!;
      assert.equal(orgQuotaAfter.video_seconds_remaining, 30, '视频秒数额度必须 100% 退回 30 秒');
      assert.equal(orgQuotaAfter.video_seconds_frozen, 0, '视频冻结秒数必须清零');
      const bucketAfter = queryOne<{ remaining: number; frozen: number }>(
        ctx.db,
        'SELECT remaining, frozen FROM org_quota_buckets WHERE id = ?',
        bucketId
      )!;
      assert.equal(bucketAfter.remaining, 30, '受限视频额度桶剩余秒数必须恢复为 30');
      assert.equal(bucketAfter.frozen, 0, '受限视频额度桶冻结秒数必须清零');
    } finally {
      if (prevEnvStall === undefined) {
        delete process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS;
      } else {
        process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS = prevEnvStall;
      }
      ctx?.close();
    }
  });

  it('5. 多渠道故障转移（主渠道队列卡死 -> 备选渠道成功）、空状态 status:"" 不误判卡死与结算态 params_json 清理', async () => {
    const failoverDir = path.join(tmpDir, 'failover-app');
    fs.mkdirSync(failoverDir, { recursive: true });
    const fakeMp4 = makeSyntheticMp4('faststart', 1024);

    let primaryHits = 0;
    let fallbackPolls = 0;
    let emptyStatusPolls = 0;

    const multiTransport: UpstreamHttpTransport = {
      validateUrl: async (rawUrl: string) => {
        const parsed = new URL(rawUrl);
        if (parsed.hostname.endsWith('.vidopt.test')) {
          return { allowed: true, normalizedUrl: parsed.toString() };
        }
        return validateOutboundUrl(rawUrl, { requireDnsSuccess: false });
      },
      fetch: async (url: string, init: RequestInit) => {
        const method = (init.method || 'GET').toUpperCase();
        // 主渠道：永远返回 queued 触发 UPSTREAM_VIDEO_QUEUE_STALLED
        if (url === 'https://primary-stall.vidopt.test/v1/videos/generations' && method === 'POST') {
          primaryHits += 1;
          return new Response(JSON.stringify({ id: 'pri_stalled_1', status: 'queued', progress: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://primary-stall.vidopt.test/v1/videos/generations/pri_stalled_1' && method === 'GET') {
          return new Response(JSON.stringify({ id: 'pri_stalled_1', status: 'queued', progress: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        // 备选渠道：先 queued -> processing -> completed
        if (url === 'https://fallback-ok.vidopt.test/v1/videos/generations' && method === 'POST') {
          fallbackPolls = 0;
          return new Response(JSON.stringify({ id: 'fb_ok_1', status: 'queued' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://fallback-ok.vidopt.test/v1/videos/generations/fb_ok_1' && method === 'GET') {
          fallbackPolls += 1;
          if (fallbackPolls === 1) {
            return new Response(JSON.stringify({ id: 'fb_ok_1', status: 'processing', progress: 45 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              id: 'fb_ok_1',
              status: 'completed',
              video_url: 'https://fallback-ok.vidopt.test/renders/fb_ok_1.mp4',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://fallback-ok.vidopt.test/renders/fb_ok_1.mp4' && method === 'GET') {
          return new Response(new Uint8Array(fakeMp4), {
            status: 200,
            headers: { 'Content-Type': 'video/mp4' },
          });
        }

        // 空 status:"" 渠道：连续多次返回 status: "" 超过 stall 阈值，仍不误判为队列卡死并最终完成
        if (url === 'https://empty-status.vidopt.test/v1/videos/generations' && method === 'POST') {
          emptyStatusPolls = 0;
          return new Response(JSON.stringify({ id: 'empty_st_1', status: '' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://empty-status.vidopt.test/v1/videos/generations/empty_st_1' && method === 'GET') {
          emptyStatusPolls += 1;
          if (emptyStatusPolls <= 4) {
            return new Response(JSON.stringify({ id: 'empty_st_1', status: '' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              id: 'empty_st_1',
              status: 'completed',
              video_url: 'https://empty-status.vidopt.test/renders/empty_st_1.mp4',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://empty-status.vidopt.test/renders/empty_st_1.mp4' && method === 'GET') {
          return new Response(new Uint8Array(fakeMp4), {
            status: 200,
            headers: { 'Content-Type': 'video/mp4' },
          });
        }

        return new Response('not found', { status: 404 });
      },
    };

    let ctx: PrismForgeAppContext | null = null;
    const prevEnvStall = process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS;
    try {
      ctx = createApp(
        {
          dbPath: path.join(failoverDir, 'test.db'),
          mediaDir: path.join(failoverDir, 'media'),
          nodeEnv: 'test',
          skipDotEnv: true,
          videoJobStepDelayMs: 25,
        },
        { upstreamTransport: multiTransport }
      );

      const now = new Date().toISOString();
      const encKey = encryptSecret('sk-multi-channel-key-1111', ctx.config.appMasterKey);
      const insertChannel = (id: string, name: string, baseUrl: string) => {
        execute(
          ctx!.db,
          `INSERT INTO upstream_channels (
            id, name, channel_type, protocol, base_url, auth_header, auth_prefix,
            api_key_encrypted, api_key_last4, default_headers_json, request_template_json,
            response_mapping_json, cost_per_unit_cents, weight, timeout_ms, enabled, created_at, updated_at
          ) VALUES (?, ?, 'video', 'openai_compatible', ?, 'Authorization', 'Bearer ',
            ?, '1111', '{}', '{}', '{}', 40, 100, 30000, 1, ?, ?)`,
          id,
          name,
          baseUrl,
          encKey,
          now,
          now
        );
      };

      const chPrimary = 'ch_pri_stall';
      const chFallback = 'ch_fb_ok';
      const chEmptyStatus = 'ch_empty_status';
      insertChannel(chPrimary, 'Primary Stalled', 'https://primary-stall.vidopt.test/v1');
      insertChannel(chFallback, 'Fallback Healthy', 'https://fallback-ok.vidopt.test/v1');
      insertChannel(chEmptyStatus, 'Empty Status Channel', 'https://empty-status.vidopt.test/v1');

      const failoverModelId = 'veo-failover-test';
      execute(
        ctx.db,
        `INSERT INTO models (
          id, name, unit_type, billing_unit, price_per_unit_cents, description,
          supported_resolutions_json, default_resolution, status, provider_type,
          channel_id, fallback_channel_id, upstream_model_id, created_at, updated_at
        ) VALUES (?, ?, 'video', 'per_second', 25, 'Failover video model',
          '["720p"]', '720p', 'active', 'openai_compatible',
          ?, ?, 'veo-failover-upstream', ?, ?)`,
        failoverModelId,
        'Veo Failover Test',
        chPrimary,
        chFallback,
        now,
        now
      );
      const failoverModel = queryOne<ModelRow>(ctx.db, 'SELECT * FROM models WHERE id = ?', failoverModelId)!;

      // 5A. 主渠道卡死后自动故障转移至备选渠道并成功出片
      const failoverRes = await runVideoProvider(
        ctx.config,
        {
          jobId: 'job_failover_ok_1',
          model: failoverModel,
          prompt: 'Primary stalled, fallback should succeed',
          negativePrompt: '',
          resolution: '720p',
          style: 'cinematic',
          durationSeconds: 5,
          fps: 24,
          queueStallMsOverride: 60,
        },
        { db: ctx.db, transport: multiTransport }
      );
      assert.equal(primaryHits, 1, '应先尝试主渠道');
      assert.equal(failoverRes.usedChannelId, chFallback, '主渠道卡死后必须自动 failover 至备选渠道');
      assert.equal(failoverRes.artifact.videoFilename, 'video.mp4');

      // 5B. 空字符串 status: "" 不触发 UPSTREAM_VIDEO_QUEUE_STALLED
      const emptyChRow = queryOne<UpstreamChannelRow>(
        ctx.db,
        'SELECT * FROM upstream_channels WHERE id = ?',
        chEmptyStatus
      )!;
      const emptyRes = await executeChannelVideo(
        ctx.config,
        emptyChRow,
        {
          jobId: 'job_empty_status_ok_1',
          model: failoverModel,
          prompt: 'Empty status polls must not trigger queue stall',
          negativePrompt: '',
          resolution: '720p',
          style: 'cinematic',
          durationSeconds: 5,
          fps: 24,
          queueStallMsOverride: 40,
        },
        multiTransport
      );
      assert.equal(emptyRes.videoFilename, 'video.mp4');
      assert.ok(emptyStatusPolls >= 5, `应完整通过 4 次空状态轮询并完成，实际 ${emptyStatusPolls}`);

      // 5C. JobRunner 成功结算：保留 aspect_ratio / billing_unit / degraded_fields，清除瞬态 upstream_stage，设置 upstream_status='completed'
      const org = queryOne<OrgRow>(ctx.db, "SELECT * FROM organizations WHERE status = 'active' LIMIT 1")!;
      execute(
        ctx.db,
        'UPDATE organizations SET balance_cents = 5000, frozen_cents = 0, video_seconds_remaining = 0, video_seconds_frozen = 0 WHERE id = ?',
        org.id
      );
      execute(ctx.db, 'DELETE FROM org_quota_buckets WHERE org_id = ?', org.id);

      process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS = '60';
      const settledEnqueue = ctx.jobRunner.enqueueVideoGeneration({
        orgId: org.id,
        userId: null,
        apiKeyId: null,
        actorEmail: 'qa@prismforge.ai',
        source: 'playground',
        modelId: failoverModelId,
        prompt: 'Preserve params_json fields and clear transient upstream_stage on settle',
        negativePrompt: '',
        resolution: '720p',
        durationSeconds: 5,
        fps: 24,
        style: 'cinematic',
        aspectRatio: '9:16',
        shotFraming: 'close_up',
        withAudio: false,
        idempotencyKey: null,
        idempotencyScope: 'test',
        ipAddress: '127.0.0.1',
        userAgent: 'node-test',
      });

      const settleDeadline = Date.now() + 4_000;
      let settledRow: JobRow | undefined;
      while (Date.now() < settleDeadline) {
        settledRow = queryOne<JobRow>(ctx.db, 'SELECT * FROM jobs WHERE id = ?', settledEnqueue.job.id);
        if (settledRow && (settledRow.status === 'succeeded' || settledRow.status === 'failed')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.ok(settledRow);
      assert.equal(settledRow.status, 'succeeded', `故障转移任务应最终成功，实际 error=${settledRow.error_message}`);
      const settledView = formatJobRow(settledRow, ctx.config);
      assert.equal(settledView.params.aspect_ratio, '9:16', 'aspect_ratio 必须在进度回写与结算后完整保留');
      assert.equal(settledView.params.billing_unit, 'per_second', 'billing_unit 必须在结算后完整保留');
      assert.equal(settledView.params.with_audio, false, 'with_audio 必须在结算后完整保留');
      assert.ok(
        Array.isArray(settledView.params.degraded_fields) &&
          settledView.params.degraded_fields.includes('shot_framing'),
        `degraded_fields 应保留 shot_framing，实际：${JSON.stringify(settledView.params.degraded_fields)}`
      );
      assert.equal(settledView.params.upstream_status, 'completed', '成功后 upstream_status 应收敛为 completed');
      assert.equal(settledView.params.upstream_stage, undefined, '成功后瞬态 upstream_stage 应被清除');
    } finally {
      if (prevEnvStall === undefined) {
        delete process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS;
      } else {
        process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS = prevEnvStall;
      }
      ctx?.close();
    }
  });

  it('6. formatJobRow：全覆盖 4 种 poster_url 形态（/api/media、相对 dir/file 防双前缀、裸文件名、外部 http(s)/data URL）', () => {
    const config = resolveConfig({
      dbPath: path.join(tmpDir, 'fmt.db'),
      mediaDir: path.join(tmpDir, 'fmt-media'),
      nodeEnv: 'test',
      skipDotEnv: true,
    });

    // 1) 裸 .jpg 文件名
    const jpgView = formatJobRow(createSampleJobRow({ poster_url: 'poster_frame.jpg' }), config);
    assert.ok(jpgView.poster_url?.includes('/api/media/job_test_poster_001/poster_frame.jpg?'));
    assert.ok(!jpgView.poster_url?.includes('variant=thumb'), 'poster_url 本身必须保持原样向后兼容');
    assert.ok(
      jpgView.poster_thumb_url?.includes('/api/media/job_test_poster_001/poster_frame.jpg?') &&
        jpgView.poster_thumb_url?.includes('variant=thumb&w=480'),
      `jpg 应生成 480px 缩略图地址，实际：${jpgView.poster_thumb_url}`
    );

    // 2) 裸 .png 文件名
    const pngView = formatJobRow(createSampleJobRow({ poster_url: 'image_1.png' }), config);
    assert.ok(pngView.poster_url?.includes('/api/media/job_test_poster_001/image_1.png?'));
    assert.ok(pngView.poster_thumb_url?.includes('variant=thumb&w=480'));

    // 3) 已带 /api/media/ 前缀的 .png 封面
    const preSignedPoster = '/api/media/job_test_poster_001/poster.png?exp=1893456000&sig=deadbeef';
    const mediaPrefixView = formatJobRow(createSampleJobRow({ poster_url: preSignedPoster }), config);
    assert.equal(mediaPrefixView.poster_url, preSignedPoster);
    assert.ok(
      mediaPrefixView.poster_thumb_url?.includes('/api/media/job_test_poster_001/poster.png?') &&
        mediaPrefixView.poster_thumb_url?.includes('variant=thumb&w=480')
    );

    // 4) 相对 <dir>/<file>（例如 job_other_999/poster_frame.jpg）：绝不双拼 jobId/jobId/...
    const relView = formatJobRow(
      createSampleJobRow({ id: 'job_test_poster_001', poster_url: 'job_other_999/poster_frame.jpg' }),
      config
    );
    assert.ok(
      relView.poster_url?.startsWith('/api/media/job_other_999/poster_frame.jpg?'),
      `相对 dir/file 应直接签名 (dir, file) 而非双拼，实际：${relView.poster_url}`
    );
    assert.ok(!relView.poster_url?.includes('job_test_poster_001'), '不得拼接外层 row.id 造成双前缀');
    assert.ok(
      relView.poster_thumb_url?.startsWith('/api/media/job_other_999/poster_frame.jpg?') &&
        relView.poster_thumb_url?.includes('variant=thumb&w=480'),
      `相对 dir/file 缩略图应以 (dir, file) 签名，实际：${relView.poster_thumb_url}`
    );

    // 相对 <dir>/poster.svg：poster_url 正常签名，poster_thumb_url 为 null
    const relSvgView = formatJobRow(
      createSampleJobRow({ poster_url: 'job_other_999/poster.svg' }),
      config
    );
    assert.ok(relSvgView.poster_url?.startsWith('/api/media/job_other_999/poster.svg?'));
    assert.equal(relSvgView.poster_thumb_url, null);

    // 5) 外部 https:// 与 data: URL：原样保留 poster_url（绝不包裹 /api/media/），poster_thumb_url 为 null
    const externalUrl = 'https://cdn.example.com/posters/frame-1.jpg?sig=abc';
    const externalView = formatJobRow(createSampleJobRow({ poster_url: externalUrl }), config);
    assert.equal(externalView.poster_url, externalUrl);
    assert.equal(externalView.poster_thumb_url, null);

    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    const dataView = formatJobRow(createSampleJobRow({ poster_url: dataUrl }), config);
    assert.equal(dataView.poster_url, dataUrl);
    assert.equal(dataView.poster_thumb_url, null);

    // 6) .svg 封面与 null 封面：poster_thumb_url 返回 null
    const svgView = formatJobRow(createSampleJobRow({ poster_url: 'poster.svg' }), config);
    assert.ok(svgView.poster_url?.includes('/api/media/job_test_poster_001/poster.svg?'));
    assert.equal(svgView.poster_thumb_url, null);

    const svgMediaView = formatJobRow(
      createSampleJobRow({ poster_url: '/api/media/job_test_poster_001/poster.svg?exp=1893456000&sig=abc' }),
      config
    );
    assert.equal(svgMediaView.poster_thumb_url, null);

    const nullView = formatJobRow(createSampleJobRow({ poster_url: null }), config);
    assert.equal(nullView.poster_url, null);
    assert.equal(nullView.poster_thumb_url, null);
  });

  it('7. media.ts RFC 7233 If-Range 与 .mp4 Cache-Control：匹配 ETag 返回 206，失配 ETag/旧时间返回 200 全量', async () => {
    const mediaAppDir = path.join(tmpDir, 'media-ifrange-app');
    fs.mkdirSync(mediaAppDir, { recursive: true });

    const ctx = createApp({
      dbPath: path.join(mediaAppDir, 'media.db'),
      mediaDir: path.join(mediaAppDir, 'media'),
      nodeEnv: 'test',
      skipDotEnv: true,
    });
    const server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const org = queryOne<OrgRow>(ctx.db, "SELECT * FROM organizations WHERE status = 'active' LIMIT 1")!;
      const now = new Date().toISOString();
      const jobId = 'job_ifrange_mp4_001';
      const mp4Payload = makeSyntheticMp4('faststart', 2048);
      const jobDir = path.join(ctx.config.mediaDir, jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      fs.writeFileSync(path.join(jobDir, 'video.mp4'), mp4Payload);

      execute(
        ctx.db,
        `INSERT INTO jobs (
          id, org_id, user_id, api_key_id, source, model_id, model_name, unit_type,
          status, progress, prompt, negative_prompt, resolution, style, fps,
          requested_quantity, actual_quantity, unit_adjusted_cents, discount_bps,
          estimated_cost_cents, frozen_cents, actual_cost_cents, refunded_cents,
          billing_mode, with_audio, quota_bucket, quota_units_used, quota_units_frozen, quota_units_refunded,
          outputs_json, created_at
        ) VALUES (?, ?, NULL, NULL, 'playground', 'veo-3.1-lite', 'Veo 3.1 Lite', 'video',
          'succeeded', 100, 'if-range test', '', '720p', 'cinematic', 24,
          5, 5, 20, 10000, 100, 100, 100, 0,
          'balance', 1, NULL, 0, 0, 0, '[]', ?)`,
        jobId,
        org.id,
        now
      );

      const signed = buildSignedMediaUrls(ctx.config, jobId, 'video.mp4');
      const fullUrl = `${baseUrl}${signed.url}`;

      // 1) 全量请求获取 ETag 并校验 .mp4 的 Cache-Control 为 private, max-age=3600（不含 immutable）
      const fullRes = await fetch(fullUrl);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('cache-control'), 'private, max-age=3600');
      const etag = fullRes.headers.get('etag');
      assert.ok(etag && etag.startsWith('"'), `应返回有效 ETag，实际：${etag}`);
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      assert.deepEqual(fullBuf, mp4Payload);

      // 2) Range + 精确匹配 If-Range ETag -> 206 Partial Content
      const matchRes = await fetch(fullUrl, {
        headers: {
          Range: 'bytes=0-15',
          'If-Range': etag,
        },
      });
      assert.equal(matchRes.status, 206);
      assert.equal(matchRes.headers.get('content-range'), `bytes 0-15/${mp4Payload.length}`);
      assert.deepEqual(Buffer.from(await matchRes.arrayBuffer()), mp4Payload.subarray(0, 16));

      // 3) Range + W/ 前缀匹配 ETag -> 206 Partial Content
      const weakMatchRes = await fetch(fullUrl, {
        headers: {
          Range: 'bytes=0-15',
          'If-Range': `W/${etag}`,
        },
      });
      assert.equal(weakMatchRes.status, 206);
      assert.deepEqual(Buffer.from(await weakMatchRes.arrayBuffer()), mp4Payload.subarray(0, 16));

      // 4) Range + 失配 ETag（模拟后台压缩更新文件后旧客户端续传）-> 忽略 Range 返回 200 全量
      const mismatchRes = await fetch(fullUrl, {
        headers: {
          Range: 'bytes=0-15',
          'If-Range': '"999999-1234567890"',
        },
      });
      assert.equal(mismatchRes.status, 200, 'If-Range ETag 不匹配时必须忽略 Range 返回 200 全量');
      assert.equal(mismatchRes.headers.get('content-range'), null);
      assert.deepEqual(Buffer.from(await mismatchRes.arrayBuffer()), mp4Payload);

      // 5) Range + 旧 HTTP-date If-Range -> 返回 200 全量
      const oldDateRes = await fetch(fullUrl, {
        headers: {
          Range: 'bytes=0-15',
          'If-Range': 'Wed, 21 Oct 2015 07:28:00 GMT',
        },
      });
      assert.equal(oldDateRes.status, 200, 'If-Range 日期早于文件 mtime 时必须返回 200 全量');
      assert.deepEqual(Buffer.from(await oldDateRes.arrayBuffer()), mp4Payload);

      // 6) Range + 未来 HTTP-date If-Range -> 返回 206 Partial Content
      const futureDateRes = await fetch(fullUrl, {
        headers: {
          Range: 'bytes=0-15',
          'If-Range': 'Wed, 21 Oct 2035 07:28:00 GMT',
        },
      });
      assert.equal(futureDateRes.status, 206, 'If-Range 日期不早于文件 mtime 时应返回 206');
      assert.deepEqual(Buffer.from(await futureDateRes.arrayBuffer()), mp4Payload.subarray(0, 16));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      ctx.close();
    }
  });
});
