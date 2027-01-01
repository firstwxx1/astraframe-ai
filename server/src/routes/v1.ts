import fs from 'node:fs';
import { Router, type Request, type Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { queryAll, queryOne } from '../db/connection.js';
import { createRequireApiKeyMiddleware } from '../middleware/auth.js';
import { AppError, asyncHandler, paramStr } from '../middleware/errorHandler.js';
import type { SlidingWindowLimiter } from '../security/rateLimit.js';
import { isPathWithinRoot, resolveSafeMediaPath } from '../security/sanitize.js';
import {
  extractIdempotencyKey,
  getCatalogVersionInfo,
  listOrgQuotaBuckets,
  loadEnabledChannelIdSet,
  type ModelRow,
  type OrgRow,
} from '../services/billing.js';
import { formatJobRow, type JobRow, type JobRunner } from '../services/jobRunner.js';
import { formatPublicModel } from './public.js';

const VALID_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'] as const;
const SAFE_ASSET_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_V1_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_V1_IMAGE_BASE64_CHARS = 14_500_000;
const MAX_SHARP_INPUT_PIXELS = 40_000_000;

type AllowedV1ImageFormat = 'png' | 'jpeg' | 'webp';

interface FlowAssetLookupRow {
  id: string;
  org_id: string;
  name: string;
  description: string;
  storage_dir: string;
  filename: string;
  mime_type: string;
}

interface ResolvedV1ImageInput {
  dataUrl: string;
  assetId: string | null;
  description: string | null;
}

function detectStrictImageMagic(buf: Buffer): AllowedV1ImageFormat | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

async function sanitizeAndReencodeV1DataUrl(
  rawDataUrl: string,
  fieldName: string
): Promise<string> {
  const match = /^data:([^;,\s]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawDataUrl);
  if (!match) {
    throw new AppError(
      400,
      'INVALID_IMAGE_FORMAT',
      `${fieldName} 必须为合法的 data:image/(png|jpeg|webp);base64,... 格式`
    );
  }

  const mimeLower = match[1].trim().toLowerCase();
  if (
    mimeLower !== 'image/png' &&
    mimeLower !== 'image/jpeg' &&
    mimeLower !== 'image/jpg' &&
    mimeLower !== 'image/webp'
  ) {
    throw new AppError(
      400,
      'UNSUPPORTED_IMAGE_FORMAT',
      `${fieldName} 仅支持 PNG、JPEG 或 WebP 图片格式，严禁 SVG、HTML 或 GIF`
    );
  }

  const b64Clean = match[2].replace(/\s+/g, '');
  if (!b64Clean || b64Clean.length > MAX_V1_IMAGE_BASE64_CHARS) {
    throw new AppError(413, 'IMAGE_TOO_LARGE', `${fieldName} 单张参考图体积不能超过 10MB`);
  }

  const rawBuf = Buffer.from(b64Clean, 'base64');
  if (rawBuf.length < 12) {
    throw new AppError(400, 'INVALID_IMAGE_FORMAT', `${fieldName} 图片数据无效或过短`);
  }
  if (rawBuf.length > MAX_V1_IMAGE_BYTES) {
    throw new AppError(413, 'IMAGE_TOO_LARGE', `${fieldName} 单张参考图体积不能超过 10MB`);
  }

  const detected = detectStrictImageMagic(rawBuf);
  if (!detected) {
    throw new AppError(
      400,
      'INVALID_IMAGE_MAGIC_BYTES',
      `${fieldName} 文件头魔数校验失败：仅允许真实的 PNG、JPEG 或 WebP 位图（严禁 SVG/HTML/GIF 及伪造文件）`
    );
  }

  try {
    const pipeline = sharp(rawBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS }).rotate();
    let encoded: { data: Buffer; info: { width: number; height: number } };
    let outMime: string;
    if (detected === 'png') {
      encoded = await pipeline.png({ compressionLevel: 6 }).toBuffer({ resolveWithObject: true });
      outMime = 'image/png';
    } else if (detected === 'jpeg') {
      encoded = await pipeline.jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true });
      outMime = 'image/jpeg';
    } else {
      encoded = await pipeline.webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
      outMime = 'image/webp';
    }

    if (!encoded.info.width || !encoded.info.height) {
      throw new AppError(400, 'INVALID_IMAGE_DATA', `${fieldName} 图片尺寸无效`);
    }
    if (encoded.data.length > MAX_V1_IMAGE_BYTES) {
      throw new AppError(413, 'IMAGE_TOO_LARGE', `${fieldName} 图片编码后超过 10MB 上限`);
    }
    return `data:${outMime};base64,${encoded.data.toString('base64')}`;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(400, 'INVALID_IMAGE_DATA', `${fieldName} 图片解码失败，请确认文件未损坏`);
  }
}

async function resolveSafeV1ImageInput(
  db: DatabaseSync,
  config: AppConfig,
  orgId: string,
  rawValue: string,
  fieldName: string
): Promise<ResolvedV1ImageInput> {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new AppError(400, 'INVALID_IMAGE_INPUT', `${fieldName} 不能为空`);
  }

  // 严禁任何外链 URL（彻底消除 SSRF 攻击面）
  if (/^(?:https?|ftp|file|ws|wss|gopher|javascript):/i.test(trimmed) || trimmed.startsWith('//')) {
    throw new AppError(
      400,
      'EXTERNAL_IMAGE_URL_FORBIDDEN',
      `${fieldName} 禁止传入外链 URL，请改传 data:image/(png|jpeg|webp);base64,... 或本账户素材 asset_id`
    );
  }

  if (/^data:/i.test(trimmed)) {
    const cleanDataUrl = await sanitizeAndReencodeV1DataUrl(trimmed, fieldName);
    return { dataUrl: cleanDataUrl, assetId: null, description: null };
  }

  if (SAFE_ASSET_ID_RE.test(trimmed)) {
    const asset = queryOne<FlowAssetLookupRow>(
      db,
      'SELECT id, org_id, name, description, storage_dir, filename, mime_type FROM flow_assets WHERE id = ?',
      trimmed
    );
    if (!asset) {
      throw new AppError(400, 'ASSET_NOT_FOUND', `${fieldName} 指定的参考素材不存在或已删除`);
    }
    if (asset.org_id !== orgId) {
      throw new AppError(403, 'ASSET_FORBIDDEN', `${fieldName} 无权引用其他账户的参考素材`);
    }

    const safePath = resolveSafeMediaPath(config.mediaDir, asset.storage_dir, asset.filename, {
      allowZip: false,
      allowSvg: false,
    });
    if (!safePath || !fs.existsSync(safePath) || !isPathWithinRoot(config.mediaDir, safePath)) {
      throw new AppError(400, 'ASSET_FILE_MISSING', `${fieldName} 对应的素材文件已丢失`);
    }

    const fileBuf = await fs.promises.readFile(safePath);
    if (fileBuf.length === 0 || fileBuf.length > MAX_V1_IMAGE_BYTES) {
      throw new AppError(400, 'INVALID_ASSET_FILE', `${fieldName} 对应的素材文件体积异常`);
    }
    const detected = detectStrictImageMagic(fileBuf);
    if (!detected) {
      throw new AppError(400, 'INVALID_IMAGE_MAGIC_BYTES', `${fieldName} 对应素材不是有效的位图文件`);
    }
    const mime =
      detected === 'png' ? 'image/png' : detected === 'jpeg' ? 'image/jpeg' : 'image/webp';
    const descParts = [asset.name?.trim(), asset.description?.trim()].filter(
      (s): s is string => Boolean(s && s.length > 0)
    );
    return {
      dataUrl: `data:${mime};base64,${fileBuf.toString('base64')}`,
      assetId: asset.id,
      description: descParts.length > 0 ? descParts.join(': ') : null,
    };
  }

  throw new AppError(
    400,
    'INVALID_IMAGE_INPUT',
    `${fieldName} 格式无效，请提供 data:image/(png|jpeg|webp);base64,... 或合法本账户 asset_id`
  );
}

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
];

function rejectClientPriceTampering(rawBody: unknown): void {
  if (!rawBody || typeof rawBody !== 'object') return;
  const obj = rawBody as Record<string, unknown>;
  for (const field of FORBIDDEN_PRICE_FIELDS) {
    if (field in obj && obj[field] !== undefined) {
      throw new AppError(
        400,
        'CLIENT_PRICE_OVERRIDE_FORBIDDEN',
        `禁止客户端传入计费字段 ${field}，费用一律由服务端依据数据库定价重算`
      );
    }
  }
}

const v1ImageSchema = z
  .object({
    model: z.string().min(1).max(64).optional(),
    model_id: z.string().min(1).max(64).optional(),
    prompt: z.string().trim().min(1, '请输入 prompt').max(32000, 'prompt 最长支持 32000 个字符'),
    negative_prompt: z.string().trim().max(4000, 'negative_prompt 最长支持 4000 个字符').default(''),
    resolution: z.enum(['1024x1024', '1536x1536', '2048x2048']).optional(),
    aspect_ratio: z.enum(VALID_ASPECT_RATIOS).optional(),
    aspectRatio: z.enum(VALID_ASPECT_RATIOS).optional(),
    n: z.number().int('n 必须为整数').min(1, 'n 最小为 1').max(8, 'n 最大为 8').default(1),
    style: z.string().trim().max(40).default('studio'),
    image: z.string().min(1).max(15_000_000).optional(),
    reference_images: z
      .array(z.string().min(1).max(15_000_000))
      .max(4, 'reference_images 最多支持 4 张参考图')
      .optional(),
    images: z
      .array(z.string().min(1).max(15_000_000))
      .max(4, 'images 最多支持 4 张参考图')
      .optional(),
    camera_motion: z.string().trim().max(64).optional(),
    shot_framing: z.string().trim().max(64).optional(),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
  })
  .refine((d) => Boolean(d.model || d.model_id), {
    message: '必须提供 model 或 model_id',
    path: ['model'],
  });

const v1VideoSchema = z
  .object({
    model: z.string().min(1).max(64).optional(),
    model_id: z.string().min(1).max(64).optional(),
    prompt: z.string().trim().min(1, '请输入 prompt').max(32000, 'prompt 最长支持 32000 个字符'),
    negative_prompt: z.string().trim().max(4000, 'negative_prompt 最长支持 4000 个字符').default(''),
    resolution: z.enum(['360p', '720p', '1080p', '4K']).optional(),
    aspect_ratio: z.enum(VALID_ASPECT_RATIOS).optional(),
    aspectRatio: z.enum(VALID_ASPECT_RATIOS).optional(),
    duration_seconds: z
      .number()
      .int('duration_seconds 必须为整数秒')
      .min(2, '最短 2 秒')
      .max(8, '最长 8 秒')
      .default(5),
    with_audio: z.boolean().optional(),
    withAudio: z.boolean().optional(),
    fps: z.union([z.literal(8), z.literal(16), z.literal(24), z.literal(30)]).default(24),
    style: z.string().trim().max(40).default('cinematic'),
    first_frame_image: z.string().min(1).max(15_000_000).optional(),
    image: z.string().min(1).max(15_000_000).optional(),
    last_frame_image: z.string().min(1).max(15_000_000).optional(),
    reference_images: z
      .array(z.string().min(1).max(15_000_000))
      .max(3, 'reference_images 最多支持 3 张参考图')
      .optional(),
    images: z
      .array(z.string().min(1).max(15_000_000))
      .max(3, 'images 最多支持 3 张参考图')
      .optional(),
    camera_motion: z.string().trim().max(64).optional(),
    shot_framing: z.string().trim().max(64).optional(),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
  })
  .refine((d) => Boolean(d.model || d.model_id), {
    message: '必须提供 model 或 model_id',
    path: ['model'],
  });

export function createV1Router(
  db: DatabaseSync,
  config: AppConfig,
  limiter: SlidingWindowLimiter,
  jobRunner: JobRunner
): Router {
  const router = Router();

  const requireAnyKey = createRequireApiKeyMiddleware(db, limiter);
  const requireBillingKey = createRequireApiKeyMiddleware(db, limiter, 'billing:read');
  const requireImageKey = createRequireApiKeyMiddleware(db, limiter, 'images:generate');
  const requireVideoKey = createRequireApiKeyMiddleware(db, limiter, 'videos:generate');

  router.get(
    '/models',
    requireAnyKey,
    asyncHandler((_req, res) => {
      const rows = queryAll<ModelRow>(
        db,
        "SELECT * FROM models WHERE status = 'active' ORDER BY sort_order ASC, unit_type ASC, price_per_unit_cents ASC"
      );
      const enabledChannelIds = loadEnabledChannelIdSet(db);
      const formatted = rows.map((m) => formatPublicModel(m, enabledChannelIds));
      const { catalogVersion, lastSyncedAt } = getCatalogVersionInfo(db);
      res.json({
        object: 'list',
        catalogVersion,
        catalog_version: catalogVersion,
        lastSyncedAt,
        last_synced_at: lastSyncedAt,
        data: formatted,
        models: formatted,
      });
    })
  );

  router.get(
    '/account/balance',
    requireBillingKey,
    asyncHandler((req, res) => {
      const k = req.authApiKey!;
      const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', k.orgId);
      if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '账户不存在');
      const quotaBuckets = listOrgQuotaBuckets(db, org.id);
      res.json({
        org_id: org.id,
        org_name: org.name,
        credits: org.balance_cents,
        frozen_credits: org.frozen_cents,
        balance_cents: org.balance_cents,
        frozen_cents: org.frozen_cents,
        image_quota_remaining: org.image_quota_remaining ?? 0,
        video_seconds_remaining: org.video_seconds_remaining ?? 0,
        video_seconds_frozen: org.video_seconds_frozen ?? 0,
        imageQuotaRemaining: org.image_quota_remaining ?? 0,
        videoSecondsRemaining: org.video_seconds_remaining ?? 0,
        videoSecondsFrozen: org.video_seconds_frozen ?? 0,
        quotaBuckets,
        quota_buckets: quotaBuckets,
        discount_bps: org.discount_bps,
        currency: 'CNY',
      });
    })
  );

  const handleV1ImageRequest = async (req: Request, res: Response, idemScopePrefix: string): Promise<void> => {
    rejectClientPriceTampering(req.body);
    const k = req.authApiKey!;
    const body = v1ImageSchema.parse(req.body);
    const modelId = (body.model || body.model_id)!;
    const aspectRatio = body.aspect_ratio ?? body.aspectRatio;
    const idemKey = extractIdempotencyKey(req.headers['idempotency-key']);

    const rawRefInputs: Array<{ value: string; field: string }> = [];
    if (body.image) {
      rawRefInputs.push({ value: body.image, field: 'image' });
    }
    if (body.reference_images) {
      for (let i = 0; i < body.reference_images.length; i++) {
        rawRefInputs.push({ value: body.reference_images[i], field: `reference_images[${i}]` });
      }
    }
    if (body.images) {
      for (let i = 0; i < body.images.length; i++) {
        rawRefInputs.push({ value: body.images[i], field: `images[${i}]` });
      }
    }
    if (rawRefInputs.length > 4) {
      throw new AppError(400, 'TOO_MANY_REFERENCE_IMAGES', '单次图像生成最多支持传入 4 张参考图');
    }

    const referenceImageDataUrls: string[] = [];
    const referenceImageDescriptions: string[] = [];
    const ingredientAssetIds: string[] = [];
    for (const entry of rawRefInputs) {
      const resolved = await resolveSafeV1ImageInput(db, config, k.orgId, entry.value, entry.field);
      referenceImageDataUrls.push(resolved.dataUrl);
      if (resolved.description) referenceImageDescriptions.push(resolved.description);
      if (resolved.assetId) ingredientAssetIds.push(resolved.assetId);
    }

    const result = await jobRunner.executeImageGeneration({
      orgId: k.orgId,
      userId: null,
      apiKeyId: k.keyId,
      actorEmail: `key:${k.keyPrefix}`,
      source: 'api',
      modelId,
      prompt: body.prompt,
      negativePrompt: body.negative_prompt,
      resolution: body.resolution,
      aspectRatio,
      n: body.n,
      style: body.style,
      cameraMotion: body.camera_motion,
      shotFraming: body.shot_framing,
      seed: body.seed,
      ingredientAssetIds: ingredientAssetIds.length > 0 ? ingredientAssetIds : undefined,
      referenceImageDataUrls: referenceImageDataUrls.length > 0 ? referenceImageDataUrls : undefined,
      referenceImageDescriptions:
        referenceImageDescriptions.length > 0 ? referenceImageDescriptions : undefined,
      idempotencyKey: idemKey,
      idempotencyScope: `${idemScopePrefix}:${k.orgId}`,
      ipAddress: req.clientIp,
      userAgent: String(req.headers['user-agent'] ?? ''),
    });

    const degradedFields = result.degradedFields ?? result.job.params?.degraded_fields ?? [];
    res.status(200).json({
      job_id: result.job.id,
      model: result.job.model_id,
      status: result.job.status,
      resolution: result.job.resolution,
      aspect_ratio: result.job.params?.aspect_ratio ?? aspectRatio ?? null,
      n: result.job.actual_quantity,
      unit_price_cents: result.job.unit_adjusted_cents,
      discount_bps: result.job.discount_bps,
      billing_mode: result.job.billing_mode,
      billingMode: result.job.billingMode,
      quota_bucket: result.job.quota_bucket,
      quotaBucket: result.job.quotaBucket,
      quota_units_used: result.job.quota_units_used,
      cost_cents: result.job.actual_cost_cents,
      credits_used: result.job.actual_cost_cents,
      balance_after_cents: result.balanceCents,
      credits_after: result.balanceCents,
      image_quota_remaining: result.imageQuotaRemaining,
      imageQuotaRemaining: result.imageQuotaRemaining,
      degraded_fields: degradedFields,
      degradedFields,
      idempotent_replay: result.fromCache,
      data: result.job.outputs.map((o) => ({
        index: o.index,
        url: o.url,
        thumb_url: o.thumb_url,
        thumbUrl: o.thumbUrl,
        filename: o.filename,
        width: o.width,
        height: o.height,
      })),
      created_at: result.job.created_at,
    });
  };

  router.post(
    '/images/generations',
    requireImageKey,
    asyncHandler(async (req, res) => {
      await handleV1ImageRequest(req, res, 'v1:images');
    })
  );

  router.post(
    '/images/edits',
    requireImageKey,
    asyncHandler(async (req, res) => {
      await handleV1ImageRequest(req, res, 'v1:images_edits');
    })
  );

  router.post(
    '/videos/generations',
    requireVideoKey,
    asyncHandler(async (req, res) => {
      rejectClientPriceTampering(req.body);
      const k = req.authApiKey!;
      const body = v1VideoSchema.parse(req.body);
      const modelId = (body.model || body.model_id)!;
      const aspectRatio = body.aspect_ratio ?? body.aspectRatio;
      const idemKey = extractIdempotencyKey(req.headers['idempotency-key']);

      const rawFirstFrame = body.first_frame_image ?? body.image;
      const resolvedFirstFrame = rawFirstFrame
        ? await resolveSafeV1ImageInput(
            db,
            config,
            k.orgId,
            rawFirstFrame,
            body.first_frame_image ? 'first_frame_image' : 'image'
          )
        : null;

      const resolvedLastFrame = body.last_frame_image
        ? await resolveSafeV1ImageInput(db, config, k.orgId, body.last_frame_image, 'last_frame_image')
        : null;

      const rawVideoRefs: Array<{ value: string; field: string }> = [];
      if (body.reference_images) {
        for (let i = 0; i < body.reference_images.length; i++) {
          rawVideoRefs.push({ value: body.reference_images[i], field: `reference_images[${i}]` });
        }
      }
      if (body.images) {
        for (let i = 0; i < body.images.length; i++) {
          rawVideoRefs.push({ value: body.images[i], field: `images[${i}]` });
        }
      }
      if (rawVideoRefs.length > 3) {
        throw new AppError(400, 'TOO_MANY_REFERENCE_IMAGES', '单次视频生成最多支持传入 3 张参考图');
      }

      const referenceImageDataUrls: string[] = [];
      const referenceImageDescriptions: string[] = [];
      const ingredientAssetIds: string[] = [];
      for (const entry of rawVideoRefs) {
        const resolved = await resolveSafeV1ImageInput(db, config, k.orgId, entry.value, entry.field);
        referenceImageDataUrls.push(resolved.dataUrl);
        if (resolved.description) referenceImageDescriptions.push(resolved.description);
        if (resolved.assetId) ingredientAssetIds.push(resolved.assetId);
      }

      const result = jobRunner.enqueueVideoGeneration({
        orgId: k.orgId,
        userId: null,
        apiKeyId: k.keyId,
        actorEmail: `key:${k.keyPrefix}`,
        source: 'api',
        modelId,
        prompt: body.prompt,
        negativePrompt: body.negative_prompt,
        resolution: body.resolution,
        aspectRatio,
        durationSeconds: body.duration_seconds,
        withAudio: body.with_audio ?? body.withAudio ?? true,
        fps: body.fps,
        style: body.style,
        cameraMotion: body.camera_motion,
        shotFraming: body.shot_framing,
        seed: body.seed,
        firstFrameAssetId: resolvedFirstFrame?.assetId ?? undefined,
        firstFrameDataUrl: resolvedFirstFrame?.dataUrl,
        endFrameAssetId: resolvedLastFrame?.assetId ?? undefined,
        lastFrameDataUrl: resolvedLastFrame?.dataUrl,
        ingredientAssetIds: ingredientAssetIds.length > 0 ? ingredientAssetIds : undefined,
        referenceImageDataUrls: referenceImageDataUrls.length > 0 ? referenceImageDataUrls : undefined,
        referenceImageDescriptions:
          referenceImageDescriptions.length > 0 ? referenceImageDescriptions : undefined,
        idempotencyKey: idemKey,
        idempotencyScope: `v1:videos:${k.orgId}`,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.status(202).json({
        task_id: result.job.id,
        job_id: result.job.id,
        model: result.job.model_id,
        status: result.job.status,
        resolution: result.job.resolution,
        aspect_ratio: result.job.params?.aspect_ratio ?? aspectRatio ?? null,
        with_audio: result.job.with_audio,
        withAudio: result.job.withAudio,
        requested_duration_seconds: result.job.requested_quantity,
        unit_price_cents: result.job.unit_adjusted_cents,
        discount_bps: result.job.discount_bps,
        billing_mode: result.job.billing_mode,
        billingMode: result.job.billingMode,
        quota_bucket: result.job.quota_bucket,
        quotaBucket: result.job.quotaBucket,
        quota_units_frozen: result.job.quota_units_frozen,
        frozen_cents: result.job.frozen_cents,
        frozen_credits: result.job.frozen_cents,
        balance_after_cents: result.balanceCents,
        credits_after: result.balanceCents,
        video_seconds_remaining: result.videoSecondsRemaining,
        video_seconds_frozen: result.videoSecondsFrozen,
        videoSecondsRemaining: result.videoSecondsRemaining,
        videoSecondsFrozen: result.videoSecondsFrozen,
        idempotent_replay: result.fromCache,
        created_at: result.job.created_at,
      });
    })
  );

  router.get(
    '/videos/tasks/:taskId',
    requireVideoKey,
    asyncHandler((req, res) => {
      const k = req.authApiKey!;
      const row = queryOne<JobRow>(
        db,
        "SELECT * FROM jobs WHERE id = ? AND org_id = ? AND unit_type = 'video'",
        paramStr(req.params.taskId),
        k.orgId
      );
      if (!row) {
        throw new AppError(404, 'TASK_NOT_FOUND', '视频生成任务不存在');
      }
      const view = formatJobRow(row, config);
      const degradedFields = view.params?.degraded_fields ?? [];
      res.json({
        task_id: view.id,
        job_id: view.id,
        model: view.model_id,
        status: view.status,
        progress: view.progress,
        resolution: view.resolution,
        aspect_ratio: view.params?.aspect_ratio ?? null,
        with_audio: view.with_audio,
        withAudio: view.withAudio,
        requested_duration_seconds: view.requested_quantity,
        actual_duration_seconds: view.actual_quantity,
        unit_price_cents: view.unit_adjusted_cents,
        discount_bps: view.discount_bps,
        billing_mode: view.billing_mode,
        billingMode: view.billingMode,
        quota_bucket: view.quota_bucket,
        quotaBucket: view.quotaBucket,
        quota_units_used: view.quota_units_used,
        quota_units_frozen: view.quota_units_frozen,
        quota_units_refunded: view.quota_units_refunded,
        frozen_cents: view.frozen_cents,
        actual_cost_cents: view.actual_cost_cents,
        refunded_cents: view.refunded_cents,
        frozen_credits: view.frozen_cents,
        credits_used: view.actual_cost_cents,
        refunded_credits: view.refunded_cents,
        degraded_fields: degradedFields,
        degradedFields,
        video_url: view.video_url,
        poster_url: view.poster_url,
        error_message: view.error_message,
        created_at: view.created_at,
        completed_at: view.completed_at,
      });
    })
  );

  return router;
}
