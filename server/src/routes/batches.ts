import fs from 'node:fs';
import path from 'node:path';
import { raw, Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { createRequireSessionMiddleware, requireCsrfMiddleware } from '../middleware/auth.js';
import { AppError, asyncHandler, paramStr } from '../middleware/errorHandler.js';
import { resolveSafeMediaPath } from '../security/sanitize.js';
import { recordAuditLog } from '../services/audit.js';
import {
  cancelBatch,
  createAndStartBatch,
  loadBatchReferenceAssets,
  retryFailedBatchItems,
  serializeBatchItem,
  serializeBatchJob,
  type BatchItemRow,
  type BatchJobRow,
} from '../services/batchRunner.js';
import {
  extractIdempotencyKey,
  hashRequestPayload,
  type IdempotencyRecord,
  type ModelRow,
} from '../services/billing.js';
import { imageRatioForSize, imageResolution } from '../services/imageSizes.js';
import { readEditForm } from '../services/referenceImage.js';
import type { UpstreamHttpTransport } from '../services/upstreamAdapter.js';
import {
  buildBatchManifestCsv,
  buildBatchZipEntryFilename,
  buildZipBuffer,
  type ZipFileEntry,
} from '../services/zipBuilder.js';

const SAFE_BATCH_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

const FORBIDDEN_PRICE_FIELDS = [
  'price',
  'price_cents',
  'cost_cents',
  'total_cents',
  'unit_price',
  'unit_price_cents',
  'unit_adjusted_cents',
  'discount_bps',
  'frozen_cents',
  'amount_cents',
  'estimated_unit_cost_cents',
  'total_charged_cents',
];

function rejectClientPriceTampering(rawBody: unknown): void {
  if (!rawBody || typeof rawBody !== 'object') return;
  const obj = rawBody as Record<string, unknown>;
  for (const field of FORBIDDEN_PRICE_FIELDS) {
    if (field in obj && obj[field] !== undefined) {
      throw new AppError(
        400,
        'CLIENT_PRICE_OVERRIDE_FORBIDDEN',
        `禁止客户端传入计费字段 ${field}，所有费用由服务端严格依据模型定价重算`
      );
    }
  }
}

const VALID_BATCH_ASPECT_RATIOS = ['1:1', '9:16', '16:9', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4'] as const;

const createBatchSchema = z.object({
  title: z.string().trim().max(80, '批次标题最长 80 个字符').optional(),
  modelId: z.string().trim().min(1).max(64).optional(),
  model_id: z.string().trim().min(1).max(64).optional(),
  resolution: imageResolution.optional(),
  autoRatio: z.boolean().optional(),
  auto_ratio: z.boolean().optional(),
  aspectRatio: z.enum(VALID_BATCH_ASPECT_RATIOS).optional(),
  aspect_ratio: z.enum(VALID_BATCH_ASPECT_RATIOS).optional(),
  repeatCount: z.number().int('重复张数必须为整数').min(1, '重复张数最小为 1').max(200, '重复张数最大为 200').optional(),
  repeat_count: z.number().int('重复张数必须为整数').min(1, '重复张数最小为 1').max(200, '重复张数最大为 200').optional(),
  referenceAssetIds: z
    .array(z.string().trim().min(1).max(64))
    .max(3, '单批次最多支持 3 张参考图')
    .optional(),
  reference_asset_ids: z
    .array(z.string().trim().min(1).max(64))
    .max(3, '单批次最多支持 3 张参考图')
    .optional(),
  style: z.string().trim().max(40).default('studio'),
  negativePrompt: z.string().trim().max(4000, '负向提示词最长支持 4000 个字符').optional(),
  negative_prompt: z.string().trim().max(4000, '负向提示词最长支持 4000 个字符').optional(),
  concurrency: z
    .number()
    .int('并发数必须为整数')
    .min(1, '并发数最小为 1')
    .max(50, '并发数最大为 50')
    .default(10),
  prompts: z.array(z.string()).max(250, '单次最多传入 250 条原始提示词').optional(),
  promptsText: z.string().max(1_000_000, '批量提示词文本过长').optional(),
  prompts_text: z.string().max(1_000_000, '批量提示词文本过长').optional(),
});

function parsePromptsInput(body: z.infer<typeof createBatchSchema>): string[] {
  let rawList: string[] = [];
  if (Array.isArray(body.prompts)) {
    rawList = body.prompts;
  } else {
    const text = body.promptsText ?? body.prompts_text;
    if (typeof text === 'string') {
      rawList = text.split(/\r?\n/);
    }
  }

  const cleaned = rawList.map((line) => line.trim()).filter((line) => line.length > 0);
  if (cleaned.length < 1) {
    throw new AppError(400, 'VALIDATION_ERROR', '请至少提供 1 条有效的正向提示词');
  }
  if (cleaned.length > 200) {
    throw new AppError(400, 'VALIDATION_ERROR', '单批次最多支持 200 条提示词，请分批提交');
  }
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i].length > 32000) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `第 ${i + 1} 条提示词超出 32000 字符上限`
      );
    }
  }
  return cleaned;
}

function loadModelById(db: DatabaseSync, modelId: string): ModelRow | undefined {
  return queryOne<ModelRow>(db, 'SELECT * FROM models WHERE id = ?', modelId);
}

function loadBatchAndItemsForOrg(
  db: DatabaseSync,
  orgId: string,
  batchId: string
): { batch: BatchJobRow; items: BatchItemRow[] } {
  if (!SAFE_BATCH_ID_RE.test(batchId)) {
    throw new AppError(404, 'BATCH_NOT_FOUND', '批量任务不存在');
  }
  const batch = queryOne<BatchJobRow>(
    db,
    'SELECT * FROM batch_jobs WHERE id = ? AND org_id = ?',
    batchId,
    orgId
  );
  if (!batch) {
    throw new AppError(404, 'BATCH_NOT_FOUND', '批量任务不存在');
  }
  const items = queryAll<BatchItemRow>(
    db,
    'SELECT * FROM batch_items WHERE batch_id = ? AND org_id = ? ORDER BY seq ASC',
    batchId,
    orgId
  );
  return { batch, items };
}

function buildUniqueZipFilename(item: BatchItemRow, usedNames: Set<string>): string {
  const baseName = buildBatchZipEntryFilename(item);
  const ext = path.extname(baseName) || '.png';
  let finalName = baseName;
  let suffix = 2;
  while (usedNames.has(finalName.toLowerCase())) {
    const stem = baseName.slice(0, baseName.length - ext.length);
    finalName = `${stem}_${suffix}${ext}`;
    suffix += 1;
  }
  usedNames.add(finalName.toLowerCase());
  return finalName;
}

export function createBatchesRouter(
  db: DatabaseSync,
  config: AppConfig,
  transport?: UpstreamHttpTransport
): Router {
  const router = Router();
  const requireSession = createRequireSessionMiddleware(db);

  // 全部路由强制登录会话认证 + 写操作强制 Double-Submit CSRF 校验
  router.use(requireSession);
  router.use(requireCsrfMiddleware);

  const readBatchUpload = raw({ type: 'multipart/form-data', limit: '10mb', inflate: false });

  // 1. POST /api/console/batches — 创建并异步并发开跑批量做图任务（支持 JSON 与 multipart 图生图 + Idempotency-Key，秒返 202）
  router.post(
    '/',
    readBatchUpload,
    asyncHandler(async (req, res) => {
      const upload = req.is('multipart/form-data')
        ? await readEditForm(req.body, req.get('content-type'), 1024 * 1024)
        : undefined;
      const fields = upload ? upload.fields : req.body;
      rejectClientPriceTampering(fields);
      const s = req.authSession!;
      const body = createBatchSchema.parse(fields ?? {});

      const modelId = (body.modelId || body.model_id || '').trim();
      if (!modelId) {
        throw new AppError(400, 'VALIDATION_ERROR', '请选择生图模型（modelId）');
      }

      const rawPrompts = parsePromptsInput(body);
      const repeatCount = body.repeatCount ?? body.repeat_count ?? 1;
      const prompts =
        repeatCount > 1
          ? rawPrompts.flatMap((p) => Array.from({ length: repeatCount }, () => p))
          : rawPrompts;
      if (prompts.length > 200) {
        throw new AppError(400, 'VALIDATION_ERROR', `展开后共 ${prompts.length} 张，超出单批次 200 张上限`);
      }
      const resolution = body.resolution ?? '1024x1024';
      const explicitAspectRatio = body.aspectRatio ?? body.aspect_ratio;
      const aspectRatio =
        explicitAspectRatio ?? (body.resolution ? imageRatioForSize(body.resolution) : undefined) ?? '1:1';
      const referenceAssetIds = Array.from(
        new Set(body.referenceAssetIds ?? body.reference_asset_ids ?? [])
      );
      const negativePrompt = body.negativePrompt ?? body.negative_prompt ?? '';
      const autoRatio = Boolean(body.autoRatio ?? body.auto_ratio);
      const idemKey = extractIdempotencyKey(req.headers['idempotency-key']);
      const idemScope = `console:batches:${s.orgId}`;
      const requestHash = hashRequestPayload({
        referenceDigest: upload?.reference.digest,
        title: body.title ?? '',
        modelId,
        resolution,
        autoRatio,
        aspectRatio,
        referenceAssetIds,
        style: body.style,
        negativePrompt,
        concurrency: body.concurrency,
        prompts,
      });

      let reservedIdem = false;
      if (idemKey) {
        const replayBatchId = runImmediateTransaction(db, () => {
          const existing = queryOne<IdempotencyRecord>(
            db,
            'SELECT * FROM idempotency_keys WHERE scope_key = ? AND idem_key = ?',
            idemScope,
            idemKey
          );
          if (existing) {
            if (existing.request_hash !== requestHash) {
              throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key 已被用于不同的批量参数');
            }
            if (existing.status === 'completed' && existing.response_body) {
              const parsed = JSON.parse(existing.response_body) as { batchId?: string };
              if (parsed.batchId) return parsed.batchId;
            }
            throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', '相同 Idempotency-Key 的批量任务正在创建，请稍后重试');
          }

          const now = new Date().toISOString();
          execute(
            db,
            `INSERT INTO idempotency_keys (
              scope_key, idem_key, request_hash, status, response_status, response_body, created_at, updated_at
            ) VALUES (?, ?, ?, 'in_progress', NULL, NULL, ?, ?)`,
            idemScope,
            idemKey,
            requestHash,
            now,
            now
          );
          return null;
        });

        if (replayBatchId) {
          const { batch, items } = loadBatchAndItemsForOrg(db, s.orgId, replayBatchId);
          const model = loadModelById(db, batch.model_id);
          const refAssets = loadBatchReferenceAssets(db, config, s.orgId, batch.reference_asset_ids_json);
          res.status(202).json({
            batch: serializeBatchJob(batch, model, refAssets),
            items: items.map((item) => serializeBatchItem(item, config)),
            idempotent_replay: true,
          });
          return;
        }
        reservedIdem = true;
      }

      let created: { batch: BatchJobRow; items: BatchItemRow[] };
      try {
        created = createAndStartBatch(db, config, {
          orgId: s.orgId,
          userId: s.userId,
          title: body.title,
          modelId,
          resolution,
          autoRatio,
          aspectRatio,
          referenceAssetIds,
          referenceDataUrls: upload?.reference.dataUrls,
          referenceDigest: upload?.reference.digest,
          style: body.style,
          negativePrompt,
          concurrency: body.concurrency,
          prompts,
          transport,
        });
      } catch (err) {
        if (reservedIdem && idemKey) {
          try {
            execute(
              db,
              'DELETE FROM idempotency_keys WHERE scope_key = ? AND idem_key = ?',
              idemScope,
              idemKey
            );
          } catch {
            // ignore cleanup error
          }
        }
        throw err;
      }

      if (reservedIdem && idemKey) {
        execute(
          db,
          `UPDATE idempotency_keys
           SET status = 'completed', response_status = 202, response_body = ?, updated_at = ?
           WHERE scope_key = ? AND idem_key = ?`,
          JSON.stringify({ batchId: created.batch.id }),
          new Date().toISOString(),
          idemScope,
          idemKey
        );
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'batch.created',
        resourceType: 'batch_job',
        resourceId: created.batch.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          model_id: created.batch.model_id,
          resolution: created.batch.resolution,
          aspect_ratio: created.batch.aspect_ratio || aspectRatio,
          reference_asset_count: referenceAssetIds.length,
          concurrency: created.batch.concurrency,
          total_items: created.batch.total_items,
        },
      });

      const model = loadModelById(db, created.batch.model_id);
      const refAssets = loadBatchReferenceAssets(
        db,
        config,
        s.orgId,
        created.batch.reference_asset_ids_json
      );
      res.status(202).json({
        batch: serializeBatchJob(created.batch, model, refAssets),
        items: created.items.map((item) => serializeBatchItem(item, config)),
        idempotent_replay: false,
      });
    })
  );

  // 2. GET /api/console/batches — 获取当前机构历史批量任务列表
  router.get(
    '/',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const parsedLimit = parseInt(String(req.query.limit ?? '20'), 10);
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 20;
      const q = String(req.query.q ?? '').trim().slice(0, 120);
      const offset = Math.max(0, Math.min(1e7, Math.trunc(Number(req.query.offset) || 0)));

      const rows = q
        ? queryAll<BatchJobRow>(
            db,
            `SELECT * FROM batch_jobs
             WHERE org_id = ?
               AND (
                 instr(lower(title), lower(?)) > 0
                 OR instr(lower(id), lower(?)) > 0
                 OR EXISTS (
                   SELECT 1 FROM batch_items bi
                   WHERE bi.batch_id = batch_jobs.id AND instr(lower(bi.prompt), lower(?)) > 0
                 )
               )
             ORDER BY created_at DESC
             LIMIT ? OFFSET ?`,
            s.orgId,
            q,
            q,
            q,
            limit,
            offset
          )
        : queryAll<BatchJobRow>(
            db,
            'SELECT * FROM batch_jobs WHERE org_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
            s.orgId,
            limit,
            offset
          );
      const allModels = queryAll<ModelRow>(db, 'SELECT * FROM models');
      const modelMap = new Map(allModels.map((m) => [m.id, m]));

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        batches: rows.map((row) =>
          serializeBatchJob(
            row,
            modelMap.get(row.model_id),
            loadBatchReferenceAssets(db, config, s.orgId, row.reference_asset_ids_json)
          )
        ),
      });
    })
  );

  // 3. GET /api/console/batches/:id — 获取单批次进度与全部图片明细（严格多租户隔离）
  router.get(
    '/:id',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const batchId = paramStr(req.params.id);
      const { batch, items } = loadBatchAndItemsForOrg(db, s.orgId, batchId);
      const model = loadModelById(db, batch.model_id);
      const refAssets = loadBatchReferenceAssets(db, config, s.orgId, batch.reference_asset_ids_json);

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        batch: serializeBatchJob(batch, model, refAssets),
        items: items.map((item) => serializeBatchItem(item, config)),
      });
    })
  );

  // 4. POST /api/console/batches/:id/cancel — 停止剩余排队项（已成功成品完整保留，未跑项不扣费）
  router.post(
    '/:id/cancel',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const batchId = paramStr(req.params.id);
      if (!SAFE_BATCH_ID_RE.test(batchId)) {
        throw new AppError(404, 'BATCH_NOT_FOUND', '批量任务不存在');
      }

      const updatedBatch = cancelBatch(db, s.orgId, batchId);
      const items = queryAll<BatchItemRow>(
        db,
        'SELECT * FROM batch_items WHERE batch_id = ? AND org_id = ? ORDER BY seq ASC',
        batchId,
        s.orgId
      );
      const model = loadModelById(db, updatedBatch.model_id);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'batch.cancelled',
        resourceType: 'batch_job',
        resourceId: batchId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          cancelled_items: updatedBatch.cancelled_items,
          succeeded_items: updatedBatch.succeeded_items,
        },
      });

      const refAssets = loadBatchReferenceAssets(
        db,
        config,
        s.orgId,
        updatedBatch.reference_asset_ids_json
      );
      res.json({
        batch: serializeBatchJob(updatedBatch, model, refAssets),
        items: items.map((item) => serializeBatchItem(item, config)),
      });
    })
  );

  // 5. POST /api/console/batches/:id/retry-failed — 仅补跑失败/已取消项（已成功项绝不重复扣费，支持 multipart 重传参考图）
  router.post(
    '/:id/retry-failed',
    readBatchUpload,
    asyncHandler(async (req, res) => {
      const upload = req.is('multipart/form-data')
        ? await readEditForm(req.body, req.get('content-type'), 1024 * 1024, { optionalPayload: true })
        : undefined;
      const s = req.authSession!;
      const batchId = paramStr(req.params.id);
      if (!SAFE_BATCH_ID_RE.test(batchId)) {
        throw new AppError(404, 'BATCH_NOT_FOUND', '批量任务不存在');
      }

      const { batch: updatedBatch, retriedCount } = retryFailedBatchItems(
        db,
        config,
        s.orgId,
        batchId,
        transport,
        upload
          ? {
              referenceDataUrls: upload.reference.dataUrls,
              referenceDigest: upload.reference.digest,
            }
          : undefined
      );
      const items = queryAll<BatchItemRow>(
        db,
        'SELECT * FROM batch_items WHERE batch_id = ? AND org_id = ? ORDER BY seq ASC',
        batchId,
        s.orgId
      );
      const model = loadModelById(db, updatedBatch.model_id);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'batch.retried_failed',
        resourceType: 'batch_job',
        resourceId: batchId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { retried_count: retriedCount },
      });

      const refAssets = loadBatchReferenceAssets(
        db,
        config,
        s.orgId,
        updatedBatch.reference_asset_ids_json
      );
      res.status(202).json({
        batch: serializeBatchJob(updatedBatch, model, refAssets),
        items: items.map((item) => serializeBatchItem(item, config)),
        retriedCount,
        retried_count: retriedCount,
      });
    })
  );

  // 6. GET /api/console/batches/:id/download-zip — 一键打包下载全部成功高清图片 + manifest.csv
  router.get(
    '/:id/download-zip',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const batchId = paramStr(req.params.id);
      const { batch, items } = loadBatchAndItemsForOrg(db, s.orgId, batchId);

      const zipEntries: ZipFileEntry[] = [];
      const usedNames = new Set<string>();
      const filenameByItemId = new Map<string, string>();

      for (const item of items) {
        if (item.status !== 'succeeded' || !item.job_id || !item.filename) {
          continue;
        }
        const safePath = resolveSafeMediaPath(config.mediaDir, item.job_id, item.filename);
        if (!safePath || !fs.existsSync(safePath)) {
          continue;
        }
        const data = fs.readFileSync(safePath);
        if (data.length === 0) continue;

        const entryName = buildUniqueZipFilename(item, usedNames);
        filenameByItemId.set(item.id, entryName);
        zipEntries.push({
          name: entryName,
          data,
          mtime: item.completed_at ? new Date(item.completed_at) : undefined,
        });
      }

      if (zipEntries.length === 0) {
        throw new AppError(400, 'NO_SUCCEEDED_IMAGES', '当前批次暂无可打包的成功图片');
      }

      const manifestBuf = buildBatchManifestCsv(batch, items, filenameByItemId);
      zipEntries.push({
        name: 'manifest.csv',
        data: manifestBuf,
        mtime: new Date(),
      });

      const zipBuf = buildZipBuffer(zipEntries);
      const safeDownloadId = batch.id.replace(/[^a-zA-Z0-9_-]/g, '');

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="prismforge-batch-${safeDownloadId}.zip"`);
      res.setHeader('Content-Length', String(zipBuf.length));
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(zipBuf);
    })
  );

  return router;
}
