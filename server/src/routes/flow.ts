import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { Router, type Request } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { createRequireSessionMiddleware, requireCsrfMiddleware } from '../middleware/auth.js';
import { AppError, asyncHandler, paramStr } from '../middleware/errorHandler.js';
import { buildSignedMediaUrls, generateId } from '../security/crypto.js';
import type { SlidingWindowLimiter } from '../security/rateLimit.js';
import { isPathWithinRoot, resolveSafeMediaPath } from '../security/sanitize.js';
import { recordAuditLog } from '../services/audit.js';
import {
  extractIdempotencyKey,
  formatOrgAssets,
  type OrgRow,
} from '../services/billing.js';
import { detectFfmpeg, extractVideoFrameToPng } from '../services/ffmpegService.js';
import { startFlowExportJob } from '../services/flowExporter.js';
import { breakdownStoryboard, enhanceFlowPrompt } from '../services/flowPromptEngine.js';
import {
  formatJobRow,
  type JobRow,
  type JobRunner,
  type StoredOutputItem,
} from '../services/jobRunner.js';
import {
  ALLOWED_THUMB_WIDTHS,
  ensureImageThumbnail,
  getThumbnailCachePath,
} from '../services/thumbnailer.js';

// ======================== Constants & Guards ========================

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_SHARP_INPUT_PIXELS = 40_000_000;
const UPLOAD_RATE_LIMIT_PER_MIN = 30;
const MAX_CLIPS_PER_PROJECT = 100;
const MAX_CLIPS_PER_EXPORT = 30;

const VALID_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'] as const;
const VALID_FLOW_MODES = [
  'text_to_video',
  'frames_to_video',
  'ingredients_to_video',
  'create_image',
  'extend',
  'jump_to',
] as const;
const VALID_ASSET_CATEGORIES = [
  'character',
  'object',
  'style',
  'location',
  'frame',
  'extracted_frame',
  'ingredient',
] as const;

type FlowAspectRatio = (typeof VALID_ASPECT_RATIOS)[number];
type FlowAssetCategory = (typeof VALID_ASSET_CATEGORIES)[number];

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
  'estimated_cost_cents',
  'actual_cost_cents',
];

function rejectClientPriceTampering(rawBody: unknown): void {
  if (!rawBody || typeof rawBody !== 'object' || Buffer.isBuffer(rawBody)) return;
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

// ======================== DB Row Interfaces ========================

interface FlowProjectRow {
  id: string;
  org_id: string;
  user_id: string;
  title: string;
  description: string;
  aspect_ratio: string;
  cover_url: string | null;
  settings_json: string;
  created_at: string;
  updated_at: string;
}

interface FlowAssetRow {
  id: string;
  org_id: string;
  user_id: string;
  project_id: string | null;
  name: string;
  category: string;
  description: string;
  source_type: string;
  source_job_id: string | null;
  storage_dir: string;
  filename: string;
  mime_type: string;
  width: number;
  height: number;
  size_bytes: number;
  created_at: string;
}

interface FlowSceneClipRow {
  id: string;
  project_id: string;
  org_id: string;
  job_id: string;
  output_index: number;
  media_type: string;
  title: string;
  position: number;
  duration_sec: number;
  trim_start_sec: number;
  trim_end_sec: number;
  transition: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

interface FlowExportRow {
  id: string;
  project_id: string;
  org_id: string;
  user_id: string;
  export_type: string;
  status: string;
  progress: number;
  resolution: string;
  aspect_ratio: string;
  fps: number;
  clip_count: number;
  total_duration_sec: number;
  output_dir: string | null;
  output_filename: string | null;
  file_size_bytes: number;
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
}

type FlowJobRow = JobRow & {
  project_id?: string | null;
  flow_mode?: string | null;
  stack_id?: string | null;
  parent_job_id?: string | null;
  params_json?: string | null;
  is_favorite?: number | null;
  deleted_at?: string | null;
};

interface FlowJobParamsObject {
  aspect_ratio?: string;
  seed?: number;
  camera_motion?: string;
  shot_framing?: string;
  start_frame_asset_id?: string | null;
  end_frame_asset_id?: string | null;
  ingredient_asset_ids?: string[];
  with_audio?: boolean;
  degraded_fields?: string[];
  upstream_status?: string;
  upstream_stage?: string;
}

// ======================== Zod Schemas ========================

const createProjectSchema = z.object({
  title: z.string().trim().min(1, '项目标题不能为空').max(80, '项目标题最长 80 个字符'),
  description: z.string().trim().max(500, '项目描述最长 500 个字符').default(''),
  aspect_ratio: z.enum(VALID_ASPECT_RATIOS).default('16:9'),
  settings_json: z.string().max(16000).optional(),
  settings: z.record(z.unknown()).optional(),
});

const updateProjectSchema = z.object({
  title: z.string().trim().min(1, '项目标题不能为空').max(80, '项目标题最长 80 个字符').optional(),
  description: z.string().trim().max(500, '项目描述最长 500 个字符').optional(),
  aspect_ratio: z.enum(VALID_ASPECT_RATIOS).optional(),
  cover_url: z.string().trim().max(512).nullable().optional(),
  settings_json: z.string().max(16000).optional(),
  settings: z.record(z.unknown()).optional(),
});

const flowGenerateSchema = z.object({
  flow_mode: z.enum(VALID_FLOW_MODES),
  model_id: z.string().trim().min(1, '请选择生成模型').max(64),
  prompt: z.string().trim().min(1, '请输入提示词').max(32000, '提示词最长支持 32000 个字符'),
  negative_prompt: z.string().trim().max(4000, '负向提示词最长支持 4000 个字符').default(''),
  aspect_ratio: z.enum(VALID_ASPECT_RATIOS).optional(),
  resolution: z.string().trim().max(32).optional(),
  duration_seconds: z
    .number()
    .int('视频时长必须为整数秒')
    .min(2, '最短 2 秒')
    .max(8, '最长 8 秒')
    .optional(),
  with_audio: z.boolean().optional(),
  fps: z.union([z.literal(8), z.literal(16), z.literal(24), z.literal(30)]).optional(),
  count: z.number().int('生成数量必须为整数').min(1, '至少生成 1 个版本').max(4, '单次最多生成 4 个候选版本').default(1),
  seed: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
  camera_motion: z.string().trim().max(64).nullable().optional(),
  shot_framing: z.string().trim().max(64).nullable().optional(),
  start_frame_asset_id: z.string().trim().max(64).nullable().optional(),
  end_frame_asset_id: z.string().trim().max(64).nullable().optional(),
  ingredient_asset_ids: z
    .array(z.string().trim().min(1).max(64))
    .max(3, '单次最多绑定 3 个一致性参考素材')
    .optional(),
  parent_job_id: z.string().trim().max(64).nullable().optional(),
  auto_add_to_scene: z.boolean().optional(),
  insert_after_clip_id: z.string().trim().max(64).nullable().optional(),
  style: z.string().trim().max(40).optional(),
});

const favoriteSchema = z
  .object({
    is_favorite: z.boolean().optional(),
    isFavorite: z.boolean().optional(),
  })
  .refine((d) => typeof d.is_favorite === 'boolean' || typeof d.isFavorite === 'boolean', {
    message: '请提供 is_favorite 布尔值',
  });

const ingredientHintSchema = z.object({
  name: z.string().trim().min(1).max(80),
  category: z.string().trim().max(32).default('ingredient'),
  description: z.string().trim().max(500).optional(),
});

const enhancePromptSchema = z.object({
  prompt: z.string().trim().min(1, '请输入需要扩写的提示词').max(16000),
  mode: z.string().trim().max(40).default('text_to_video'),
  cameraMotion: z.string().trim().max(64).nullable().optional(),
  camera_motion: z.string().trim().max(64).nullable().optional(),
  shotFraming: z.string().trim().max(64).nullable().optional(),
  shot_framing: z.string().trim().max(64).nullable().optional(),
  aspectRatio: z.string().trim().max(16).nullable().optional(),
  aspect_ratio: z.string().trim().max(16).nullable().optional(),
  ingredients: z.array(ingredientHintSchema).max(10).optional(),
});

const storyboardBreakdownSchema = z.object({
  concept: z.string().trim().min(2, '请输入故事或商业脚本文案').max(16000),
  shotCount: z.number().int().min(3, '分镜数最少 3 镜').max(12, '分镜数最多 12 镜').optional(),
  shot_count: z.number().int().min(3, '分镜数最少 3 镜').max(12, '分镜数最多 12 镜').optional(),
  style: z.string().trim().max(64).optional(),
  aspectRatio: z.string().trim().max(16).optional(),
  aspect_ratio: z.string().trim().max(16).optional(),
  ingredients: z.array(ingredientHintSchema).max(10).optional(),
});

const assetFromJobSchema = z
  .object({
    project_id: z.string().trim().max(64).nullable().optional(),
    projectId: z.string().trim().max(64).nullable().optional(),
    job_id: z.string().trim().max(64).optional(),
    jobId: z.string().trim().max(64).optional(),
    batch_item_id: z.string().trim().max(64).optional(),
    batchItemId: z.string().trim().max(64).optional(),
    output_index: z.number().int().min(0).max(20).optional(),
    outputIndex: z.number().int().min(0).max(20).optional(),
    name: z.string().trim().min(1).max(60).optional(),
    category: z.enum(VALID_ASSET_CATEGORIES).default('ingredient'),
    description: z.string().trim().max(500).default(''),
  })
  .refine((d) => Boolean(d.job_id || d.jobId || d.batch_item_id || d.batchItemId), {
    message: '请提供 job_id 或 batch_item_id',
  });

const extractFrameSchema = z.object({
  project_id: z.string().trim().max(64).nullable().optional(),
  projectId: z.string().trim().max(64).nullable().optional(),
  job_id: z.string().trim().min(1, '请提供视频任务 job_id').max(64),
  timestamp_sec: z.union([z.literal('last'), z.number().finite().min(0).max(3600)]).default('last'),
  name: z.string().trim().min(1).max(60).optional(),
  category: z.enum(VALID_ASSET_CATEGORIES).default('extracted_frame'),
  description: z.string().trim().max(500).default(''),
  fallback_image_base64: z.string().max(15_000_000).optional(),
  allow_poster_fallback: z.boolean().optional(),
});

const updateAssetSchema = z.object({
  name: z.string().trim().min(1, '素材名称不能为空').max(60, '素材名称最长 60 个字符').optional(),
  category: z.enum(VALID_ASSET_CATEGORIES).optional(),
  description: z.string().trim().max(500, '素材描述最长 500 个字符').optional(),
});

const addClipSchema = z.object({
  job_id: z.string().trim().min(1, '请提供关联任务 job_id').max(64),
  output_index: z.number().int().min(0).max(20).default(0),
  title: z.string().trim().max(100).optional(),
  duration_sec: z.number().finite().min(0.5).max(120).optional(),
  trim_start_sec: z.number().finite().min(0).optional(),
  trim_end_sec: z.number().finite().min(0.1).optional(),
  transition: z.enum(['cut', 'fade']).default('cut'),
  notes: z.string().trim().max(500).default(''),
  insert_after_clip_id: z.string().trim().max(64).nullable().optional(),
});

const updateClipSchema = z.object({
  title: z.string().trim().max(100).optional(),
  trim_start_sec: z.number().finite().optional(),
  trim_end_sec: z.number().finite().optional(),
  duration_sec: z.number().finite().min(0.5).max(120).optional(),
  transition: z.enum(['cut', 'fade']).optional(),
  notes: z.string().trim().max(500).optional(),
});

const reorderClipsSchema = z
  .object({
    clip_ids: z.array(z.string().trim().min(1).max(64)).max(MAX_CLIPS_PER_PROJECT).optional(),
    clipIds: z.array(z.string().trim().min(1).max(64)).max(MAX_CLIPS_PER_PROJECT).optional(),
  })
  .refine((d) => Array.isArray(d.clip_ids) || Array.isArray(d.clipIds), {
    message: '请提供 clip_ids 排序数组',
  });

const createExportSchema = z.object({
  export_type: z.enum(['mp4', 'zip']).default('mp4'),
  resolution: z.enum(['720p', '1080p']).default('1080p'),
  aspect_ratio: z.enum(VALID_ASPECT_RATIOS).optional(),
  fps: z.union([z.literal(24), z.literal(30)]).default(24),
});

// ======================== Helpers & Formatters ========================

function assertSafeId(id: string, code: string, msg: string): string {
  if (!SAFE_ID_RE.test(id)) {
    throw new AppError(404, code, msg);
  }
  return id;
}

function safeDecodeHeader(raw: string | string[] | undefined): string {
  if (!raw) return '';
  const str = Array.isArray(raw) ? raw[0] : raw;
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function sanitizeAssetName(raw: string | undefined, fallback = '未命名素材'): string {
  const cleaned = (raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/^@+/, '')
    .trim()
    .slice(0, 60);
  return cleaned || fallback;
}

function normalizeAssetCategory(raw: string | undefined): FlowAssetCategory {
  if (raw && (VALID_ASSET_CATEGORIES as readonly string[]).includes(raw)) {
    return raw as FlowAssetCategory;
  }
  return 'ingredient';
}

function parseJobParams(rawJson: string | null | undefined): FlowJobParamsObject {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as FlowJobParamsObject;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}

function parseStoredOutputs(rawJson: string): StoredOutputItem[] {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredOutputItem[]) : [];
  } catch {
    return [];
  }
}

function extractMediaDirAndFile(ref: string | null | undefined): { dir: string; filename: string } | null {
  if (!ref || typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;

  // Match /api/media/<dir>/<filename>(?query)?
  const mediaMatch = /^\/api\/media\/([a-zA-Z0-9_-]{4,64})\/([a-zA-Z0-9_-]{1,64}\.(?:png|jpg|jpeg|webp|svg|mp4))(?:\?.*)?$/i.exec(
    trimmed
  );
  if (mediaMatch) {
    return { dir: mediaMatch[1], filename: mediaMatch[2] };
  }

  // Match <dir>/<filename>
  const relMatch = /^([a-zA-Z0-9_-]{4,64})\/([a-zA-Z0-9_-]{1,64}\.(?:png|jpg|jpeg|webp|svg|mp4))$/i.exec(
    trimmed
  );
  if (relMatch) {
    return { dir: relMatch[1], filename: relMatch[2] };
  }

  return null;
}

const SAFE_COVER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;

function signCoverRef(config: AppConfig, ref: string | null | undefined): string | null {
  const parsed = extractMediaDirAndFile(ref);
  if (!parsed || !SAFE_COVER_IMAGE_EXT_RE.test(parsed.filename)) return null;
  const signed = buildSignedMediaUrls(config, parsed.dir, parsed.filename, 480);
  return signed.thumbUrl;
}

function normalizeAndVerifyCoverInput(
  db: DatabaseSync,
  orgId: string,
  raw: string | null | undefined
): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = extractMediaDirAndFile(raw);
  if (!parsed) {
    throw new AppError(400, 'INVALID_COVER_URL', '无效的项目封面地址格式');
  }
  if (!SAFE_COVER_IMAGE_EXT_RE.test(parsed.filename)) {
    throw new AppError(400, 'INVALID_COVER_URL', '项目封面仅支持 PNG、JPEG 或 WebP 图片，禁止 SVG/ZIP/非位图文件');
  }

  // 1) 校验是否归属当前租户的 flow_assets
  const ownedAsset = queryOne<{ id: string }>(
    db,
    'SELECT id FROM flow_assets WHERE storage_dir = ? AND filename = ? AND org_id = ?',
    parsed.dir,
    parsed.filename,
    orgId
  );
  if (ownedAsset) {
    return `${parsed.dir}/${parsed.filename}`;
  }

  // 2) 校验是否归属当前租户的 jobs（且 filename 真实属于该任务的图片产物或 poster_url）
  const ownedJob = queryOne<{ id: string; poster_url: string | null; outputs_json: string }>(
    db,
    'SELECT id, poster_url, outputs_json FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
    parsed.dir,
    orgId
  );
  if (ownedJob) {
    const outputs = parseStoredOutputs(ownedJob.outputs_json);
    const hasMatchingOutput = outputs.some(
      (o) => o.type === 'image' && o.filename === parsed.filename
    );
    let hasMatchingPoster = false;
    if (ownedJob.poster_url) {
      if (ownedJob.poster_url === parsed.filename) {
        hasMatchingPoster = true;
      } else {
        const posterParsed = extractMediaDirAndFile(ownedJob.poster_url);
        if (posterParsed && posterParsed.dir === ownedJob.id && posterParsed.filename === parsed.filename) {
          hasMatchingPoster = true;
        }
      }
    }
    if (hasMatchingOutput || hasMatchingPoster) {
      return `${parsed.dir}/${parsed.filename}`;
    }
  }

  throw new AppError(403, 'COVER_MEDIA_FORBIDDEN', '指定的封面媒体不存在或无权跨租户引用');
}

function resolveProjectFallbackCoverRef(db: DatabaseSync, orgId: string, projectId: string): string | null {
  const latestJob = queryOne<{ id: string; poster_url: string | null; outputs_json: string }>(
    db,
    `SELECT id, poster_url, outputs_json
     FROM jobs
     WHERE org_id = ? AND project_id = ? AND status = 'succeeded' AND deleted_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
    orgId,
    projectId
  );
  if (latestJob) {
    if (latestJob.poster_url) {
      const parsed = extractMediaDirAndFile(latestJob.poster_url);
      if (parsed && parsed.dir === latestJob.id && SAFE_COVER_IMAGE_EXT_RE.test(parsed.filename)) {
        return `${parsed.dir}/${parsed.filename}`;
      }
      if (/^[a-zA-Z0-9_-]{1,64}\.(?:png|jpe?g|webp)$/i.test(latestJob.poster_url)) {
        return `${latestJob.id}/${latestJob.poster_url}`;
      }
    }
    const outputs = parseStoredOutputs(latestJob.outputs_json);
    const img = outputs.find((o) => o.type === 'image' && SAFE_COVER_IMAGE_EXT_RE.test(o.filename));
    if (img?.filename) {
      return `${latestJob.id}/${img.filename}`;
    }
  }

  const latestAsset = queryOne<{ storage_dir: string; filename: string }>(
    db,
    `SELECT storage_dir, filename
     FROM flow_assets
     WHERE org_id = ? AND project_id = ?
     ORDER BY created_at DESC LIMIT 1`,
    orgId,
    projectId
  );
  if (latestAsset) {
    return `${latestAsset.storage_dir}/${latestAsset.filename}`;
  }
  return null;
}

function formatFlowProject(
  row: FlowProjectRow,
  config: AppConfig,
  counts: { clipCount: number; assetCount: number; jobCount: number },
  fallbackCoverRef?: string | null
) {
  const coverRef = row.cover_url || fallbackCoverRef || null;
  return {
    id: row.id,
    org_id: row.org_id,
    user_id: row.user_id,
    title: row.title,
    description: row.description,
    aspect_ratio: row.aspect_ratio as FlowAspectRatio,
    cover_url: signCoverRef(config, coverRef),
    settings_json: row.settings_json || '{}',
    clip_count: counts.clipCount,
    asset_count: counts.assetCount,
    job_count: counts.jobCount,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function formatFlowJob(row: FlowJobRow, config: AppConfig) {
  const base = formatJobRow(row, config);
  const params = parseJobParams(row.params_json);
  return {
    ...base,
    project_id: row.project_id ?? null,
    flow_mode: row.flow_mode || 'standard',
    stack_id: row.stack_id ?? null,
    parent_job_id: row.parent_job_id ?? null,
    is_favorite: Boolean(row.is_favorite),
    params,
  };
}

function formatFlowAsset(row: FlowAssetRow, config: AppConfig) {
  const signed = buildSignedMediaUrls(config, row.storage_dir, row.filename, 480);
  return {
    id: row.id,
    org_id: row.org_id,
    project_id: row.project_id,
    name: row.name,
    category: row.category as FlowAssetCategory,
    description: row.description,
    source_type: row.source_type as 'upload' | 'generated' | 'extracted_frame',
    source_job_id: row.source_job_id,
    mime_type: row.mime_type,
    width: row.width,
    height: row.height,
    size_bytes: row.size_bytes,
    url: signed.url,
    thumbUrl: signed.thumbUrl,
    thumb_url: signed.thumbUrl,
    created_at: row.created_at,
  };
}

function formatFlowClip(
  clip: FlowSceneClipRow,
  jobRow: FlowJobRow | undefined,
  config: AppConfig
) {
  let url = '';
  let thumbUrl: string | undefined;
  let posterUrl: string | undefined;
  let prompt: string | undefined;
  let modelName: string | undefined;
  let jobStatus: string | undefined;

  if (jobRow) {
    prompt = jobRow.prompt;
    modelName = jobRow.model_name;
    jobStatus = jobRow.status;

    const formatted = formatJobRow(jobRow, config);
    const chosen =
      formatted.outputs.find((o) => o.index === clip.output_index) ??
      formatted.outputs[clip.output_index] ??
      formatted.outputs[0];

    if (chosen) {
      url = chosen.url;
      if (chosen.thumbUrl) {
        thumbUrl = chosen.thumbUrl;
      }
    }

    if (jobRow.poster_url) {
      const parsedPoster = extractMediaDirAndFile(jobRow.poster_url);
      if (parsedPoster) {
        const signedPoster = buildSignedMediaUrls(config, parsedPoster.dir, parsedPoster.filename, 480);
        posterUrl = signedPoster.url;
        if (!thumbUrl) thumbUrl = signedPoster.thumbUrl;
      } else if (/^[a-zA-Z0-9_-]{1,64}\.(?:png|jpg|jpeg|webp|svg)$/i.test(jobRow.poster_url)) {
        const signedPoster = buildSignedMediaUrls(config, jobRow.id, jobRow.poster_url, 480);
        posterUrl = signedPoster.url;
        if (!thumbUrl) {
          thumbUrl = jobRow.poster_url.toLowerCase().endsWith('.svg')
            ? signedPoster.url
            : signedPoster.thumbUrl;
        }
      } else if (formatted.poster_url) {
        posterUrl = formatted.poster_url;
      }
    }

    if (clip.media_type === 'image' && url && !posterUrl) {
      posterUrl = url;
    }
  }

  return {
    id: clip.id,
    project_id: clip.project_id,
    job_id: clip.job_id,
    output_index: clip.output_index,
    media_type: (clip.media_type === 'image' ? 'image' : 'video') as 'video' | 'image',
    title: clip.title,
    position: clip.position,
    duration_sec: clip.duration_sec,
    trim_start_sec: clip.trim_start_sec,
    trim_end_sec: clip.trim_end_sec,
    transition: (clip.transition === 'fade' ? 'fade' : 'cut') as 'cut' | 'fade',
    notes: clip.notes,
    url,
    thumbUrl,
    posterUrl,
    prompt,
    model_name: modelName,
    job_status: jobStatus,
    created_at: clip.created_at,
    updated_at: clip.updated_at,
  };
}

function formatFlowExport(row: FlowExportRow, config: AppConfig) {
  let downloadUrl: string | null = null;
  if (row.status === 'succeeded' && row.output_dir && row.output_filename) {
    const signed = buildSignedMediaUrls(config, row.output_dir, row.output_filename);
    downloadUrl = `${signed.url}&download=1`;
  }
  return {
    id: row.id,
    project_id: row.project_id,
    export_type: (row.export_type === 'zip' ? 'zip' : 'mp4') as 'mp4' | 'zip',
    status: row.status as 'queued' | 'processing' | 'succeeded' | 'failed',
    progress: row.progress,
    resolution: row.resolution,
    aspect_ratio: row.aspect_ratio,
    fps: row.fps,
    clip_count: row.clip_count,
    total_duration_sec: row.total_duration_sec,
    file_size_bytes: row.file_size_bytes,
    downloadUrl,
    download_url: downloadUrl,
    error_message: row.error_message,
    created_at: row.created_at,
    completed_at: row.completed_at,
  };
}

function loadClipsWithJobs(
  db: DatabaseSync,
  config: AppConfig,
  orgId: string,
  projectId: string
) {
  const clipRows = queryAll<FlowSceneClipRow>(
    db,
    `SELECT * FROM flow_scene_clips
     WHERE project_id = ? AND org_id = ?
     ORDER BY position ASC, created_at ASC`,
    projectId,
    orgId
  );
  if (clipRows.length === 0) return [];

  const uniqueJobIds = Array.from(new Set(clipRows.map((c) => c.job_id)));
  const placeholders = uniqueJobIds.map(() => '?').join(', ');
  const jobRows = queryAll<FlowJobRow>(
    db,
    `SELECT * FROM jobs WHERE org_id = ? AND id IN (${placeholders}) AND deleted_at IS NULL`,
    orgId,
    ...uniqueJobIds
  );
  const jobMap = new Map(jobRows.map((j) => [j.id, j]));

  return clipRows.map((clip) => formatFlowClip(clip, jobMap.get(clip.job_id), config));
}

function requireProjectForOrg(db: DatabaseSync, projectId: string, orgId: string): FlowProjectRow {
  assertSafeId(projectId, 'PROJECT_NOT_FOUND', '创作项目不存在');
  const row = queryOne<FlowProjectRow>(
    db,
    'SELECT * FROM flow_projects WHERE id = ? AND org_id = ?',
    projectId,
    orgId
  );
  if (!row) {
    throw new AppError(404, 'PROJECT_NOT_FOUND', '创作项目不存在或无权访问');
  }
  return row;
}

function getProjectCounts(
  db: DatabaseSync,
  orgId: string,
  projectId: string
): { clipCount: number; assetCount: number; jobCount: number } {
  const clipCount =
    queryOne<{ cnt: number }>(
      db,
      'SELECT COUNT(*) AS cnt FROM flow_scene_clips WHERE project_id = ? AND org_id = ?',
      projectId,
      orgId
    )?.cnt ?? 0;
  const assetCount =
    queryOne<{ cnt: number }>(
      db,
      'SELECT COUNT(*) AS cnt FROM flow_assets WHERE project_id = ? AND org_id = ?',
      projectId,
      orgId
    )?.cnt ?? 0;
  const jobCount =
    queryOne<{ cnt: number }>(
      db,
      'SELECT COUNT(*) AS cnt FROM jobs WHERE project_id = ? AND org_id = ? AND deleted_at IS NULL',
      projectId,
      orgId
    )?.cnt ?? 0;
  return { clipCount, assetCount, jobCount };
}

function insertClipAtPositionTx(
  db: DatabaseSync,
  input: {
    projectId: string;
    orgId: string;
    jobId: string;
    outputIndex: number;
    mediaType: 'video' | 'image';
    title: string;
    durationSec: number;
    trimStartSec: number;
    trimEndSec: number;
    transition: 'cut' | 'fade';
    notes: string;
    insertAfterClipId?: string | null;
  }
): FlowSceneClipRow {
  const existing = queryAll<{ id: string; position: number }>(
    db,
    `SELECT id, position FROM flow_scene_clips
     WHERE project_id = ? AND org_id = ?
     ORDER BY position ASC, created_at ASC`,
    input.projectId,
    input.orgId
  );

  if (existing.length >= MAX_CLIPS_PER_PROJECT) {
    throw new AppError(400, 'TOO_MANY_CLIPS', `单个项目最多支持 ${MAX_CLIPS_PER_PROJECT} 个分镜片段`);
  }

  let insertIndex = existing.length;
  if (input.insertAfterClipId) {
    const foundIdx = existing.findIndex((c) => c.id === input.insertAfterClipId);
    if (foundIdx === -1) {
      throw new AppError(404, 'CLIP_NOT_FOUND', '指定的插入位置分镜片段不存在');
    }
    insertIndex = foundIdx + 1;
  }

  const now = new Date().toISOString();
  const clipId = generateId('fclp');

  execute(
    db,
    `INSERT INTO flow_scene_clips (
      id, project_id, org_id, job_id, output_index, media_type, title,
      position, duration_sec, trim_start_sec, trim_end_sec, transition, notes,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    clipId,
    input.projectId,
    input.orgId,
    input.jobId,
    input.outputIndex,
    input.mediaType,
    input.title.slice(0, 100),
    insertIndex,
    input.durationSec,
    input.trimStartSec,
    input.trimEndSec,
    input.transition,
    input.notes.slice(0, 500),
    now,
    now
  );

  // 规范化所有片段的 position 为连续 0..n-1
  const orderedIds = existing.map((c) => c.id);
  orderedIds.splice(insertIndex, 0, clipId);
  for (let idx = 0; idx < orderedIds.length; idx++) {
    execute(
      db,
      'UPDATE flow_scene_clips SET position = ? WHERE id = ? AND project_id = ? AND org_id = ?',
      idx,
      orderedIds[idx],
      input.projectId,
      input.orgId
    );
  }

  execute(
    db,
    'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
    now,
    input.projectId,
    input.orgId
  );

  return queryOne<FlowSceneClipRow>(
    db,
    'SELECT * FROM flow_scene_clips WHERE id = ? AND org_id = ?',
    clipId,
    input.orgId
  )!;
}

// ======================== Strict Image Security & Upload Parsing ========================

type AllowedImageFormat = 'png' | 'jpeg' | 'webp';

const FORBIDDEN_UPLOAD_MIME_RE =
  /(image\/svg|text\/html|application\/xhtml|image\/gif|text\/xml|application\/xml|javascript|ecmascript)/i;

function detectStrictImageMagic(buf: Buffer): AllowedImageFormat | null {
  if (buf.length < 12) return null;

  // Strictly match offset-0 binary Magic Bytes for PNG / JPEG / WebP ONLY.
  // SVG / HTML / XML / GIF / arbitrary text fail here immediately; legitimate bitmaps
  // carrying C2PA (caBX/c2pa.icon <svg>) or XMP (<?xml) chunks proceed to sharp
  // decode + metadata-stripping re-encode below.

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

async function sanitizeAndPersistImageAsset(
  config: AppConfig,
  assetId: string,
  rawBuffer: Buffer,
  contentTypeHint?: string
): Promise<{
  storageDir: string;
  filename: string;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
  destPath: string;
}> {
  if (contentTypeHint && FORBIDDEN_UPLOAD_MIME_RE.test(contentTypeHint)) {
    throw new AppError(
      400,
      'UNSUPPORTED_IMAGE_FORMAT',
      '仅支持 PNG、JPEG、WebP 图片格式，严禁上传 SVG、HTML 或 GIF 文件'
    );
  }

  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    throw new AppError(400, 'EMPTY_ASSET_FILE', '上传的图片文件内容为空');
  }

  if (rawBuffer.length > MAX_UPLOAD_BYTES) {
    throw new AppError(413, 'ASSET_TOO_LARGE', '单张素材图片体积不能超过 10MB');
  }

  const detected = detectStrictImageMagic(rawBuffer);
  if (!detected) {
    throw new AppError(
      400,
      'INVALID_IMAGE_MAGIC_BYTES',
      '文件头安全校验失败：仅允许真实的 PNG、JPEG 或 WebP 位图（严禁 SVG/HTML/GIF 及伪造文件）'
    );
  }

  let cleanData: Buffer;
  let finalWidth = 0;
  let finalHeight = 0;
  let filename = 'asset.png';
  let mimeType = 'image/png';

  try {
    const decoder = sharp(rawBuffer, {
      limitInputPixels: MAX_SHARP_INPUT_PIXELS,
      failOn: 'error',
    });
    const meta = await decoder.metadata();
    if (
      !meta.format ||
      meta.format !== detected ||
      !meta.width ||
      !meta.height ||
      meta.width <= 0 ||
      meta.height <= 0 ||
      meta.width * meta.height > MAX_SHARP_INPUT_PIXELS
    ) {
      throw new AppError(400, 'INVALID_IMAGE_CONTENT', '图片元数据校验失败或分辨率超出安全上限');
    }

    // Re-encode via sharp without .withMetadata() to strictly strip EXIF/XMP/IPTC and trailing payloads
    const pipeline = sharp(rawBuffer, {
      limitInputPixels: MAX_SHARP_INPUT_PIXELS,
      failOn: 'error',
    }).rotate();

    if (detected === 'jpeg') {
      const out = await pipeline.jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true });
      cleanData = out.data;
      finalWidth = out.info.width;
      finalHeight = out.info.height;
      filename = 'asset.jpg';
      mimeType = 'image/jpeg';
    } else if (detected === 'webp') {
      const out = await pipeline.webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
      cleanData = out.data;
      finalWidth = out.info.width;
      finalHeight = out.info.height;
      filename = 'asset.webp';
      mimeType = 'image/webp';
    } else {
      const out = await pipeline.png({ compressionLevel: 6 }).toBuffer({ resolveWithObject: true });
      cleanData = out.data;
      finalWidth = out.info.width;
      finalHeight = out.info.height;
      filename = 'asset.png';
      mimeType = 'image/png';
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      400,
      'INVALID_IMAGE_CONTENT',
      '图片解码校验失败（文件可能已损坏或伪造），请上传有效的 PNG、JPEG 或 WebP 图片'
    );
  }

  const destPath = resolveSafeMediaPath(config.mediaDir, assetId, filename);
  if (!destPath) {
    throw new AppError(500, 'INVALID_STORAGE_PATH', '生成安全存储路径失败');
  }

  const assetDir = path.dirname(destPath);
  await fs.promises.mkdir(assetDir, { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, cleanData);
    await fs.promises.rename(tmpPath, destPath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }

  // 异步预热 480px WebP 缩略图
  void ensureImageThumbnail(destPath, 480).catch(() => {});

  return {
    storageDir: assetId,
    filename,
    mimeType,
    width: finalWidth,
    height: finalHeight,
    sizeBytes: cleanData.length,
    destPath,
  };
}

function decodeBase64ImageInput(rawInput: string): { buffer: Buffer; mimeHint?: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new AppError(400, 'EMPTY_IMAGE_BASE64', '图片 base64 内容不能为空');
  }

  let mimeHint: string | undefined;
  let b64Body = trimmed;

  if (trimmed.startsWith('data:')) {
    const commaIdx = trimmed.indexOf(',');
    if (commaIdx <= 5) {
      throw new AppError(400, 'INVALID_DATA_URL', '无效的 Base64 Data URL 格式');
    }
    const header = trimmed.slice(5, commaIdx).toLowerCase();
    if (FORBIDDEN_UPLOAD_MIME_RE.test(header)) {
      throw new AppError(
        400,
        'UNSUPPORTED_IMAGE_FORMAT',
        '仅支持 PNG、JPEG、WebP 图片格式，严禁上传 SVG/HTML/GIF'
      );
    }
    if (!header.includes(';base64')) {
      throw new AppError(400, 'INVALID_DATA_URL', '图片 Data URL 必须使用 base64 编码');
    }
    mimeHint = header.split(';')[0];
    b64Body = trimmed.slice(commaIdx + 1);
  }

  const compact = b64Body.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new AppError(400, 'INVALID_BASE64', '图片 Base64 数据格式无效');
  }

  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > MAX_UPLOAD_BYTES + 64) {
    throw new AppError(413, 'ASSET_TOO_LARGE', '单张图片体积不能超过 10MB');
  }

  return { buffer: Buffer.from(compact, 'base64'), mimeHint };
}

interface ParsedMultipartUpload {
  fileBuffer: Buffer | null;
  fileMime?: string;
  fileName?: string;
  fields: Record<string, string>;
}

function parseSimpleMultipartFormData(rawBody: Buffer, contentTypeHeader: string): ParsedMultipartUpload {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentTypeHeader);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) {
    throw new AppError(400, 'INVALID_MULTIPART', '缺少 multipart/form-data boundary 参数');
  }

  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  const fields: Record<string, string> = {};
  let fileBuffer: Buffer | null = null;
  let fileMime: string | undefined;
  let fileName: string | undefined;

  let offset = rawBody.indexOf(delimiter);
  while (offset !== -1) {
    offset += delimiter.length;
    // Check closing "--"
    if (rawBody[offset] === 0x2d && rawBody[offset + 1] === 0x2d) {
      break;
    }
    if (rawBody[offset] === 0x0d && rawBody[offset + 1] === 0x0a) {
      offset += 2;
    }

    const nextBoundary = rawBody.indexOf(delimiter, offset);
    if (nextBoundary === -1) break;

    const partBuf = rawBody.subarray(offset, nextBoundary);
    const sepIdx = partBuf.indexOf(headerSep);
    if (sepIdx !== -1) {
      const headerStr = partBuf.subarray(0, sepIdx).toString('utf8');
      let bodyEnd = partBuf.length;
      if (bodyEnd >= 2 && partBuf[bodyEnd - 2] === 0x0d && partBuf[bodyEnd - 1] === 0x0a) {
        bodyEnd -= 2;
      }
      const contentBuf = partBuf.subarray(sepIdx + 4, bodyEnd);

      const dispLine = headerStr
        .split(/\r\n/)
        .find((l) => /^content-disposition:/i.test(l));
      const typeLine = headerStr
        .split(/\r\n/)
        .find((l) => /^content-type:/i.test(l));

      const fieldNameMatch = dispLine ? /\bname="([^"]+)"/i.exec(dispLine) : null;
      const fileNameMatch = dispLine ? /\bfilename="([^"]*)"/i.exec(dispLine) : null;
      const fieldName = fieldNameMatch?.[1] ?? '';

      if (fileNameMatch || fieldName === 'file' || fieldName === 'image' || fieldName === 'asset') {
        fileBuffer = Buffer.from(contentBuf);
        fileName = fileNameMatch?.[1];
        fileMime = typeLine ? typeLine.split(':').slice(1).join(':').trim() : undefined;
      } else if (fieldName) {
        fields[fieldName] = contentBuf.toString('utf8').trim();
      }
    }

    offset = nextBoundary;
  }

  return { fileBuffer, fileMime, fileName, fields };
}

function extractUploadPayload(req: Request): {
  buffer: Buffer;
  mimeHint?: string;
  name: string;
  category: FlowAssetCategory;
  projectId: string | null;
  description: string;
} {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();

  if (FORBIDDEN_UPLOAD_MIME_RE.test(contentType)) {
    throw new AppError(
      400,
      'UNSUPPORTED_IMAGE_FORMAT',
      '仅支持 PNG、JPEG、WebP 图片格式，严禁上传 SVG、HTML 或 GIF 文件'
    );
  }

  const headerName = safeDecodeHeader(req.headers['x-asset-name']);
  const headerCategory = safeDecodeHeader(req.headers['x-asset-category']);
  const headerProjectId = safeDecodeHeader(req.headers['x-project-id']).trim();
  const headerDesc = safeDecodeHeader(req.headers['x-asset-description']);

  // Mode 1: multipart/form-data
  if (contentType.startsWith('multipart/form-data') && Buffer.isBuffer(req.body)) {
    const parsed = parseSimpleMultipartFormData(req.body, String(req.headers['content-type'] || ''));
    if (!parsed.fileBuffer || parsed.fileBuffer.length === 0) {
      throw new AppError(400, 'EMPTY_ASSET_FILE', '请在表单中上传图片文件');
    }
    if (parsed.fileName && /\.(svg|html?|xhtml|gif|xml|js)$/i.test(parsed.fileName)) {
      throw new AppError(
        400,
        'UNSUPPORTED_IMAGE_FORMAT',
        '仅支持 PNG、JPEG、WebP 图片格式，严禁上传 SVG/HTML/GIF 文件'
      );
    }
    const rawProjectId = (parsed.fields.project_id || parsed.fields.projectId || headerProjectId).trim();
    return {
      buffer: parsed.fileBuffer,
      mimeHint: parsed.fileMime,
      name: sanitizeAssetName(
        parsed.fields.name || headerName || (parsed.fileName ? path.basename(parsed.fileName, path.extname(parsed.fileName)) : undefined)
      ),
      category: normalizeAssetCategory(parsed.fields.category || headerCategory),
      projectId: rawProjectId || null,
      description: (parsed.fields.description || headerDesc || '').trim().slice(0, 500),
    };
  }

  // Mode 2: Raw binary Buffer
  if (Buffer.isBuffer(req.body)) {
    return {
      buffer: req.body,
      mimeHint: contentType || undefined,
      name: sanitizeAssetName(headerName),
      category: normalizeAssetCategory(headerCategory),
      projectId: headerProjectId || null,
      description: headerDesc.trim().slice(0, 500),
    };
  }

  // Mode 3: JSON base64 compatibility
  if (req.body && typeof req.body === 'object') {
    rejectClientPriceTampering(req.body);
    const body = req.body as Record<string, unknown>;
    const rawB64 =
      (typeof body.image_base64 === 'string' && body.image_base64) ||
      (typeof body.imageBase64 === 'string' && body.imageBase64) ||
      (typeof body.base64 === 'string' && body.base64) ||
      (typeof body.data === 'string' && body.data) ||
      '';
    if (!rawB64) {
      throw new AppError(400, 'EMPTY_ASSET_FILE', '请以二进制流或 image_base64 格式上传图片');
    }
    const decoded = decodeBase64ImageInput(rawB64);
    const rawProjectId = String(body.project_id ?? body.projectId ?? headerProjectId ?? '').trim();
    return {
      buffer: decoded.buffer,
      mimeHint: decoded.mimeHint,
      name: sanitizeAssetName(typeof body.name === 'string' ? body.name : headerName),
      category: normalizeAssetCategory(typeof body.category === 'string' ? body.category : headerCategory),
      projectId: rawProjectId || null,
      description: String(body.description ?? headerDesc ?? '').trim().slice(0, 500),
    };
  }

  throw new AppError(400, 'EMPTY_ASSET_FILE', '无法解析上传的图片请求体');
}

function readAssetAsDataUrl(config: AppConfig, asset: FlowAssetRow): string {
  const safePath = resolveSafeMediaPath(config.mediaDir, asset.storage_dir, asset.filename);
  if (!safePath || !fs.existsSync(safePath)) {
    throw new AppError(404, 'ASSET_FILE_MISSING', `参考素材「${asset.name}」的磁盘文件不存在`);
  }
  const buf = fs.readFileSync(safePath);
  if (buf.length === 0) {
    throw new AppError(400, 'ASSET_FILE_EMPTY', `参考素材「${asset.name}」文件为空`);
  }
  const mime =
    asset.mime_type === 'image/jpeg' || asset.mime_type === 'image/webp' ? asset.mime_type : 'image/png';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function removeMediaSubdirSafely(mediaDir: string, subdir: string | null | undefined): void {
  if (!subdir || !SAFE_ID_RE.test(subdir)) return;
  try {
    const rootResolved = path.resolve(mediaDir);
    const targetDir = path.resolve(rootResolved, subdir);
    if (!targetDir.startsWith(rootResolved + path.sep)) return;
    if (!isPathWithinRoot(rootResolved, targetDir)) return;
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  } catch {
    // non-fatal disk cleanup
  }
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function reindexProjectClipsTx(db: DatabaseSync, orgId: string, projectIds: Iterable<string>): void {
  const uniqueProjectIds = new Set<string>();
  for (const pid of projectIds) {
    if (pid) uniqueProjectIds.add(pid);
  }
  for (const projectId of uniqueProjectIds) {
    const remaining = queryAll<{ id: string }>(
      db,
      `SELECT id FROM flow_scene_clips
       WHERE project_id = ? AND org_id = ?
       ORDER BY position ASC, created_at ASC`,
      projectId,
      orgId
    );
    for (let idx = 0; idx < remaining.length; idx++) {
      execute(
        db,
        'UPDATE flow_scene_clips SET position = ? WHERE id = ? AND project_id = ? AND org_id = ?',
        idx,
        remaining[idx].id,
        projectId,
        orgId
      );
    }
  }
}

function removeSingleJobMediaFileSafely(
  mediaDir: string,
  jobId: string,
  filename: string | null | undefined
): void {
  if (!filename || !SAFE_ID_RE.test(jobId)) return;
  try {
    const safePath = resolveSafeMediaPath(mediaDir, jobId, filename, {
      allowSvg: true,
      allowZip: false,
    });
    if (!safePath || !isPathWithinRoot(mediaDir, safePath)) return;

    if (fs.existsSync(safePath)) {
      fs.rmSync(safePath, { force: true });
    }

    for (const width of ALLOWED_THUMB_WIDTHS) {
      const thumbPath = getThumbnailCachePath(safePath, width);
      if (isPathWithinRoot(mediaDir, thumbPath) && fs.existsSync(thumbPath)) {
        fs.rmSync(thumbPath, { force: true });
      }
    }

    const dirPath = path.dirname(safePath);
    const ext = path.extname(safePath);
    const baseName = ext ? path.basename(safePath, ext) : path.basename(safePath);
    const thumbPrefix = `${baseName}.thumb_`;
    if (isPathWithinRoot(mediaDir, dirPath) && fs.existsSync(dirPath)) {
      for (const entry of fs.readdirSync(dirPath)) {
        if (entry.startsWith(thumbPrefix) && entry.endsWith('.webp')) {
          const candidate = path.resolve(dirPath, entry);
          if (isPathWithinRoot(mediaDir, candidate)) {
            fs.rmSync(candidate, { force: true });
          }
        }
      }
    }
  } catch {
    // non-fatal disk cleanup
  }
}

function removeJobMediaDirIfUnreferenced(db: DatabaseSync, mediaDir: string, jobId: string): void {
  if (!jobId || !SAFE_ID_RE.test(jobId)) return;
  try {
    const assetRef = queryOne<{ one: number }>(
      db,
      'SELECT 1 AS one FROM flow_assets WHERE storage_dir = ? LIMIT 1',
      jobId
    );
    if (assetRef) return;
    removeMediaSubdirSafely(mediaDir, jobId);
  } catch {
    // non-fatal disk cleanup
  }
}

// ======================== Main Router Factory ========================

export function createFlowRouter(
  db: DatabaseSync,
  config: AppConfig,
  limiter: SlidingWindowLimiter,
  jobRunner: JobRunner
): Router {
  const router = Router();
  const requireSession = createRequireSessionMiddleware(db);

  // 所有 Flow 路由强制登录会话认证 + 所有写操作强制 Double-Submit CSRF 校验
  router.use(requireSession);
  router.use(requireCsrfMiddleware);

  // 为非标 Content-Type（如 multipart/form-data 或待拦截的 svg/html/gif）补齐 raw 读取以便统一安全校验
  const fallbackRawUploadParser = express.raw({ type: () => true, limit: '11mb' });

  // ======================== 1. GET /projects ========================
  router.get(
    '/projects',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const rows = queryAll<FlowProjectRow>(
        db,
        'SELECT * FROM flow_projects WHERE org_id = ? ORDER BY updated_at DESC LIMIT 200',
        s.orgId
      );

      const clipCountRows = queryAll<{ project_id: string; cnt: number }>(
        db,
        'SELECT project_id, COUNT(*) AS cnt FROM flow_scene_clips WHERE org_id = ? GROUP BY project_id',
        s.orgId
      );
      const assetCountRows = queryAll<{ project_id: string; cnt: number }>(
        db,
        'SELECT project_id, COUNT(*) AS cnt FROM flow_assets WHERE org_id = ? AND project_id IS NOT NULL GROUP BY project_id',
        s.orgId
      );
      const jobCountRows = queryAll<{ project_id: string; cnt: number }>(
        db,
        'SELECT project_id, COUNT(*) AS cnt FROM jobs WHERE org_id = ? AND project_id IS NOT NULL AND deleted_at IS NULL GROUP BY project_id',
        s.orgId
      );

      const clipMap = new Map(clipCountRows.map((r) => [r.project_id, r.cnt]));
      const assetMap = new Map(assetCountRows.map((r) => [r.project_id, r.cnt]));
      const jobMap = new Map(jobCountRows.map((r) => [r.project_id, r.cnt]));

      const projects = rows.map((row) => {
        const fallbackRef = row.cover_url ? null : resolveProjectFallbackCoverRef(db, s.orgId, row.id);
        return formatFlowProject(
          row,
          config,
          {
            clipCount: clipMap.get(row.id) ?? 0,
            assetCount: assetMap.get(row.id) ?? 0,
            jobCount: jobMap.get(row.id) ?? 0,
          },
          fallbackRef
        );
      });

      const ff = await detectFfmpeg();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ projects, ffmpegAvailable: ff.available });
    })
  );

  // ======================== 2. POST /projects ========================
  router.post(
    '/projects',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const body = createProjectSchema.parse(req.body ?? {});

      let settingsJson = '{}';
      if (body.settings) {
        settingsJson = JSON.stringify(body.settings);
      } else if (body.settings_json) {
        try {
          JSON.parse(body.settings_json);
          settingsJson = body.settings_json;
        } catch {
          throw new AppError(400, 'INVALID_SETTINGS_JSON', '项目 settings_json 格式无效');
        }
      }

      const id = generateId('fprj');
      const now = new Date().toISOString();

      execute(
        db,
        `INSERT INTO flow_projects (
          id, org_id, user_id, title, description, aspect_ratio, cover_url, settings_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        id,
        s.orgId,
        s.userId,
        body.title,
        body.description,
        body.aspect_ratio,
        settingsJson,
        now,
        now
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.project.created',
        resourceType: 'flow_project',
        resourceId: id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { title: body.title, aspect_ratio: body.aspect_ratio },
      });

      const created = queryOne<FlowProjectRow>(db, 'SELECT * FROM flow_projects WHERE id = ?', id)!;
      res.status(201).json({
        project: formatFlowProject(created, config, { clipCount: 0, assetCount: 0, jobCount: 0 }),
      });
    })
  );

  // ======================== 3. GET /projects/:projectId ========================
  router.get(
    '/projects/:projectId',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      const projectRow = requireProjectForOrg(db, projectId, s.orgId);

      const jobRows = queryAll<FlowJobRow>(
        db,
        `SELECT * FROM jobs
         WHERE org_id = ? AND project_id = ? AND deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 200`,
        s.orgId,
        projectId
      );

      const assetRows = queryAll<FlowAssetRow>(
        db,
        `SELECT * FROM flow_assets
         WHERE org_id = ? AND (project_id = ? OR project_id IS NULL)
         ORDER BY created_at DESC LIMIT 200`,
        s.orgId,
        projectId
      );

      const clips = loadClipsWithJobs(db, config, s.orgId, projectId);

      const exportRows = queryAll<FlowExportRow>(
        db,
        `SELECT * FROM flow_exports
         WHERE org_id = ? AND project_id = ?
         ORDER BY created_at DESC LIMIT 50`,
        s.orgId,
        projectId
      );

      const fallbackRef = projectRow.cover_url
        ? null
        : resolveProjectFallbackCoverRef(db, s.orgId, projectId);
      const counts = {
        clipCount: clips.length,
        assetCount: assetRows.length,
        jobCount: jobRows.length,
      };
      const ff = await detectFfmpeg();

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        project: formatFlowProject(projectRow, config, counts, fallbackRef),
        jobs: jobRows.map((j) => formatFlowJob(j, config)),
        assets: assetRows.map((a) => formatFlowAsset(a, config)),
        clips,
        exports: exportRows.map((e) => formatFlowExport(e, config)),
        ffmpegAvailable: ff.available,
      });
    })
  );

  // ======================== 4. PATCH /projects/:projectId ========================
  router.patch(
    '/projects/:projectId',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      const existing = requireProjectForOrg(db, projectId, s.orgId);
      const body = updateProjectSchema.parse(req.body ?? {});

      const nextTitle = body.title ?? existing.title;
      const nextDesc = body.description ?? existing.description;
      const nextRatio = body.aspect_ratio ?? existing.aspect_ratio;
      const nextCover =
        body.cover_url !== undefined
          ? normalizeAndVerifyCoverInput(db, s.orgId, body.cover_url)
          : existing.cover_url;

      let nextSettings = existing.settings_json;
      if (body.settings) {
        nextSettings = JSON.stringify(body.settings);
      } else if (body.settings_json !== undefined) {
        try {
          JSON.parse(body.settings_json);
          nextSettings = body.settings_json;
        } catch {
          throw new AppError(400, 'INVALID_SETTINGS_JSON', '项目 settings_json 格式无效');
        }
      }

      const now = new Date().toISOString();
      execute(
        db,
        `UPDATE flow_projects
         SET title = ?, description = ?, aspect_ratio = ?, cover_url = ?, settings_json = ?, updated_at = ?
         WHERE id = ? AND org_id = ?`,
        nextTitle,
        nextDesc,
        nextRatio,
        nextCover,
        nextSettings,
        now,
        projectId,
        s.orgId
      );

      const updated = queryOne<FlowProjectRow>(db, 'SELECT * FROM flow_projects WHERE id = ?', projectId)!;
      const counts = getProjectCounts(db, s.orgId, projectId);
      const fallbackRef = updated.cover_url ? null : resolveProjectFallbackCoverRef(db, s.orgId, projectId);
      res.json({
        project: formatFlowProject(updated, config, counts, fallbackRef),
      });
    })
  );

  // ======================== 5. DELETE /projects/:projectId ========================
  router.delete(
    '/projects/:projectId',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      requireProjectForOrg(db, projectId, s.orgId);

      const exportDirs = queryAll<{ output_dir: string | null }>(
        db,
        'SELECT output_dir FROM flow_exports WHERE project_id = ? AND org_id = ?',
        projectId,
        s.orgId
      );

      runImmediateTransaction(db, () => {
        // 保留计费与生成任务审计记录，仅解绑项目关联
        execute(
          db,
          'UPDATE jobs SET project_id = NULL WHERE project_id = ? AND org_id = ?',
          projectId,
          s.orgId
        );
        execute(
          db,
          'DELETE FROM flow_projects WHERE id = ? AND org_id = ?',
          projectId,
          s.orgId
        );
      });

      for (const exp of exportDirs) {
        removeMediaSubdirSafely(config.mediaDir, exp.output_dir);
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.project.deleted',
        resourceType: 'flow_project',
        resourceId: projectId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ deleted: true });
    })
  );

  // ======================== 6. POST /projects/:projectId/duplicate ========================
  router.post(
    '/projects/:projectId/duplicate',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      const source = requireProjectForOrg(db, projectId, s.orgId);

      const duplicated = runImmediateTransaction(db, () => {
        const newId = generateId('fprj');
        const now = new Date().toISOString();
        const suffix = ' (副本)';
        const baseTitle = source.title.slice(0, Math.max(1, 80 - suffix.length));
        const newTitle = `${baseTitle}${suffix}`;

        execute(
          db,
          `INSERT INTO flow_projects (
            id, org_id, user_id, title, description, aspect_ratio, cover_url, settings_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId,
          s.orgId,
          s.userId,
          newTitle,
          source.description,
          source.aspect_ratio,
          source.cover_url,
          source.settings_json,
          now,
          now
        );

        const sourceClips = queryAll<FlowSceneClipRow>(
          db,
          `SELECT * FROM flow_scene_clips
           WHERE project_id = ? AND org_id = ?
           ORDER BY position ASC, created_at ASC`,
          projectId,
          s.orgId
        );

        for (let idx = 0; idx < sourceClips.length; idx++) {
          const c = sourceClips[idx];
          execute(
            db,
            `INSERT INTO flow_scene_clips (
              id, project_id, org_id, job_id, output_index, media_type, title,
              position, duration_sec, trim_start_sec, trim_end_sec, transition, notes,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            generateId('fclp'),
            newId,
            s.orgId,
            c.job_id,
            c.output_index,
            c.media_type,
            c.title,
            idx,
            c.duration_sec,
            c.trim_start_sec,
            c.trim_end_sec,
            c.transition,
            c.notes,
            now,
            now
          );
        }

        const newRow = queryOne<FlowProjectRow>(db, 'SELECT * FROM flow_projects WHERE id = ?', newId)!;
        return { row: newRow, clipCount: sourceClips.length };
      });

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.project.duplicated',
        resourceType: 'flow_project',
        resourceId: duplicated.row.id,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { source_project_id: projectId, copied_clips: duplicated.clipCount },
      });

      res.status(201).json({
        project: formatFlowProject(duplicated.row, config, {
          clipCount: duplicated.clipCount,
          assetCount: 0,
          jobCount: 0,
        }),
      });
    })
  );

  // ======================== 7. POST /projects/:projectId/generate ========================
  router.post(
    '/projects/:projectId/generate',
    asyncHandler(async (req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      const project = requireProjectForOrg(db, projectId, s.orgId);
      const body = flowGenerateSchema.parse(req.body ?? {});

      // 校验 parent_job_id 归属
      if (body.parent_job_id) {
        assertSafeId(body.parent_job_id, 'JOB_NOT_FOUND', '父级参考任务不存在');
        const parentJob = queryOne<{ id: string }>(
          db,
          'SELECT id FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
          body.parent_job_id,
          s.orgId
        );
        if (!parentJob) {
          throw new AppError(404, 'JOB_NOT_FOUND', '指定的父级任务不存在或无权访问');
        }
      }

      // 校验 insert_after_clip_id 归属
      if (body.insert_after_clip_id) {
        assertSafeId(body.insert_after_clip_id, 'CLIP_NOT_FOUND', '指定的分镜插入位置不存在');
        const targetClip = queryOne<{ id: string }>(
          db,
          'SELECT id FROM flow_scene_clips WHERE id = ? AND project_id = ? AND org_id = ?',
          body.insert_after_clip_id,
          projectId,
          s.orgId
        );
        if (!targetClip) {
          throw new AppError(404, 'CLIP_NOT_FOUND', '指定的插入位置分镜片段不存在');
        }
      }

      // 严格校验所有传入的 asset_id 均归属当前 orgId，并安全读取为 data URL + 收集描述
      const uniqueAssetIds = Array.from(
        new Set(
          [
            body.start_frame_asset_id ?? null,
            body.end_frame_asset_id ?? null,
            ...(body.ingredient_asset_ids ?? []),
          ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        )
      );

      const assetMap = new Map<string, FlowAssetRow>();
      for (const assetId of uniqueAssetIds) {
        assertSafeId(assetId, 'ASSET_NOT_FOUND', '指定的参考素材不存在或无权访问');
        const asset = queryOne<FlowAssetRow>(
          db,
          'SELECT * FROM flow_assets WHERE id = ? AND org_id = ?',
          assetId,
          s.orgId
        );
        if (!asset) {
          throw new AppError(404, 'ASSET_NOT_FOUND', '指定的参考素材不存在或无权访问');
        }
        assetMap.set(assetId, asset);
      }

      const startFrameAsset = body.start_frame_asset_id ? assetMap.get(body.start_frame_asset_id) : undefined;
      const endFrameAsset = body.end_frame_asset_id ? assetMap.get(body.end_frame_asset_id) : undefined;
      const ingredientAssets = (body.ingredient_asset_ids ?? [])
        .map((id) => assetMap.get(id))
        .filter((a): a is FlowAssetRow => Boolean(a));

      const firstFrameDataUrl = startFrameAsset ? readAssetAsDataUrl(config, startFrameAsset) : undefined;
      const lastFrameDataUrl = endFrameAsset ? readAssetAsDataUrl(config, endFrameAsset) : undefined;
      const referenceImageDataUrls = ingredientAssets.map((a) => readAssetAsDataUrl(config, a));
      const referenceImageDescriptions = ingredientAssets.map((a) =>
        a.description?.trim() ? `@${a.name} (${a.category}): ${a.description.trim()}` : `@${a.name} (${a.category})`
      );

      const stackId = generateId('stk');
      const aspectRatio = (body.aspect_ratio ?? project.aspect_ratio ?? '16:9') as FlowAspectRatio;
      const idemKey = extractIdempotencyKey(req.headers['idempotency-key']);
      const now = new Date().toISOString();

      const createdFlowJobs: Array<ReturnType<typeof formatFlowJob>> = [];
      const autoAddedClips: Array<ReturnType<typeof formatFlowClip>> = [];
      const degradedSet = new Set<string>();
      let coverCandidateRef: string | null = null;

      if (body.flow_mode === 'create_image') {
        const result = await jobRunner.executeImageGeneration({
          orgId: s.orgId,
          userId: s.userId,
          apiKeyId: null,
          actorEmail: s.email,
          source: 'playground',
          modelId: body.model_id,
          prompt: body.prompt,
          negativePrompt: body.negative_prompt,
          resolution: body.resolution,
          n: body.count,
          style: body.style || 'studio',
          idempotencyKey: idemKey,
          idempotencyScope: `flow:image:${s.orgId}:${projectId}`,
          ipAddress: req.clientIp,
          userAgent: String(req.headers['user-agent'] ?? ''),
          projectId,
          flowMode: body.flow_mode,
          stackId,
          parentJobId: body.parent_job_id ?? null,
          aspectRatio,
          seed: body.seed ?? undefined,
          cameraMotion: body.camera_motion ?? undefined,
          shotFraming: body.shot_framing ?? undefined,
          firstFrameAssetId: body.start_frame_asset_id ?? null,
          endFrameAssetId: body.end_frame_asset_id ?? null,
          ingredientAssetIds: body.ingredient_asset_ids ?? [],
          firstFrameDataUrl,
          lastFrameDataUrl,
          referenceImageDataUrls: referenceImageDataUrls.length > 0 ? referenceImageDataUrls : undefined,
          referenceImageDescriptions:
            referenceImageDescriptions.length > 0 ? referenceImageDescriptions : undefined,
        });

        const freshRow = queryOne<FlowJobRow>(db, 'SELECT * FROM jobs WHERE id = ?', result.job.id)!;
        const formatted = formatFlowJob(freshRow, config);
        createdFlowJobs.push(formatted);

        for (const f of formatted.params.degraded_fields ?? []) {
          degradedSet.add(f);
        }

        const outputs = parseStoredOutputs(freshRow.outputs_json);
        if (outputs[0]?.filename) {
          coverCandidateRef = `${freshRow.id}/${outputs[0].filename}`;
        }

        if (body.auto_add_to_scene && freshRow.status === 'succeeded' && outputs.length > 0) {
          const addedClip = runImmediateTransaction(db, () =>
            insertClipAtPositionTx(db, {
              projectId,
              orgId: s.orgId,
              jobId: freshRow.id,
              outputIndex: 0,
              mediaType: 'image',
              title: body.prompt.slice(0, 48),
              durationSec: 4,
              trimStartSec: 0,
              trimEndSec: 4,
              transition: 'cut',
              notes: '',
              insertAfterClipId: body.insert_after_clip_id ?? null,
            })
          );
          autoAddedClips.push(formatFlowClip(addedClip, freshRow, config));
        }

        const nextCover = !project.cover_url && coverCandidateRef ? coverCandidateRef : project.cover_url;
        execute(
          db,
          'UPDATE flow_projects SET updated_at = ?, cover_url = ? WHERE id = ? AND org_id = ?',
          now,
          nextCover,
          projectId,
          s.orgId
        );

        const freshOrg = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', s.orgId);
        res.status(result.fromCache ? 200 : 201).json({
          stack_id: formatted.stack_id ?? stackId,
          jobs: createdFlowJobs,
          degraded_fields: Array.from(degradedSet),
          auto_added_clips: autoAddedClips,
          org: freshOrg ? formatOrgAssets(freshOrg, db) : undefined,
        });
        return;
      }

      // 视频生成模式：循环调用 count 次 enqueueVideoGeneration（共享 stackId）
      const durationSec = body.duration_seconds ?? 5;
      const withAudio = body.with_audio ?? true;
      const fps = body.fps ?? 24;
      const style = body.style || 'cinematic';

      let firstJobRow: FlowJobRow | null = null;
      for (let i = 0; i < body.count; i++) {
        const derivedIdemKey = idemKey ? (body.count === 1 ? idemKey : `${idemKey}:${i + 1}`) : null;
        const derivedSeed =
          body.seed !== null && body.seed !== undefined ? body.seed : undefined;

        const enqueued = jobRunner.enqueueVideoGeneration({
          orgId: s.orgId,
          userId: s.userId,
          apiKeyId: null,
          actorEmail: s.email,
          source: 'playground',
          modelId: body.model_id,
          prompt: body.prompt,
          negativePrompt: body.negative_prompt,
          resolution: body.resolution,
          durationSeconds: durationSec,
          withAudio,
          fps,
          style,
          idempotencyKey: derivedIdemKey,
          idempotencyScope: `flow:video:${s.orgId}:${projectId}`,
          ipAddress: req.clientIp,
          userAgent: String(req.headers['user-agent'] ?? ''),
          projectId,
          flowMode: body.flow_mode,
          stackId,
          parentJobId: body.parent_job_id ?? null,
          aspectRatio,
          seed: derivedSeed,
          cameraMotion: body.camera_motion ?? undefined,
          shotFraming: body.shot_framing ?? undefined,
          firstFrameAssetId: body.start_frame_asset_id ?? null,
          endFrameAssetId: body.end_frame_asset_id ?? null,
          ingredientAssetIds: body.ingredient_asset_ids ?? [],
          firstFrameDataUrl,
          lastFrameDataUrl,
          referenceImageDataUrls: referenceImageDataUrls.length > 0 ? referenceImageDataUrls : undefined,
          referenceImageDescriptions:
            referenceImageDescriptions.length > 0 ? referenceImageDescriptions : undefined,
        });

        const freshRow = queryOne<FlowJobRow>(db, 'SELECT * FROM jobs WHERE id = ?', enqueued.job.id)!;
        if (i === 0) firstJobRow = freshRow;
        const formatted = formatFlowJob(freshRow, config);
        createdFlowJobs.push(formatted);
        for (const f of formatted.params.degraded_fields ?? []) {
          degradedSet.add(f);
        }
      }

      if (body.auto_add_to_scene && firstJobRow) {
        const addedClip = runImmediateTransaction(db, () =>
          insertClipAtPositionTx(db, {
            projectId,
            orgId: s.orgId,
            jobId: firstJobRow!.id,
            outputIndex: 0,
            mediaType: 'video',
            title: body.prompt.slice(0, 48),
            durationSec,
            trimStartSec: 0,
            trimEndSec: durationSec,
            transition: 'cut',
            notes: '',
            insertAfterClipId: body.insert_after_clip_id ?? null,
          })
        );
        autoAddedClips.push(formatFlowClip(addedClip, firstJobRow, config));
      }

      if (!project.cover_url && startFrameAsset) {
        coverCandidateRef = `${startFrameAsset.storage_dir}/${startFrameAsset.filename}`;
      }
      const nextCover = !project.cover_url && coverCandidateRef ? coverCandidateRef : project.cover_url;
      execute(
        db,
        'UPDATE flow_projects SET updated_at = ?, cover_url = ? WHERE id = ? AND org_id = ?',
        now,
        nextCover,
        projectId,
        s.orgId
      );

      const freshOrg = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', s.orgId);
      res.status(202).json({
        stack_id: createdFlowJobs[0]?.stack_id ?? stackId,
        jobs: createdFlowJobs,
        degraded_fields: Array.from(degradedSet),
        auto_added_clips: autoAddedClips,
        org: freshOrg ? formatOrgAssets(freshOrg, db) : undefined,
      });
    })
  );

  // ======================== 8. PATCH /jobs/:jobId/favorite ========================
  router.patch(
    '/jobs/:jobId/favorite',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const jobId = paramStr(req.params.jobId);
      assertSafeId(jobId, 'JOB_NOT_FOUND', '生成任务不存在');
      const body = favoriteSchema.parse(req.body ?? {});
      const nextFav = Boolean(body.is_favorite ?? body.isFavorite);

      runImmediateTransaction(db, () => {
        const upd = execute(
          db,
          'UPDATE jobs SET is_favorite = ? WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
          nextFav ? 1 : 0,
          jobId,
          s.orgId
        );
        if (upd.changes !== 1) {
          throw new AppError(404, 'JOB_NOT_FOUND', '生成任务不存在或无权操作');
        }
        execute(
          db,
          'UPDATE gallery_marks SET favorite = ? WHERE user_id = ? AND job_id = ?',
          nextFav ? 1 : 0,
          s.userId,
          jobId
        );
        if (!nextFav) {
          execute(
            db,
            `DELETE FROM gallery_marks
             WHERE user_id = ? AND job_id = ?
               AND favorite = 0 AND trashed = 0 AND folder = ''`,
            s.userId,
            jobId
          );
        }
      });

      res.json({ job_id: jobId, is_favorite: nextFav });
    })
  );

  // ======================== 8b. DELETE /jobs/:jobId ========================
  router.delete(
    '/jobs/:jobId',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const jobId = paramStr(req.params.jobId);
      assertSafeId(jobId, 'JOB_NOT_FOUND', '生成任务不存在');

      const scope = req.query.scope === 'stack' ? 'stack' : 'single';
      let rawOutputIdx: string | null = null;
      if (req.query.output_index !== undefined) {
        if (typeof req.query.output_index !== 'string') {
          throw new AppError(400, 'INVALID_OUTPUT_INDEX', '无效的 output_index 参数');
        }
        const trimmed = req.query.output_index.trim();
        if (trimmed !== '') {
          rawOutputIdx = trimmed;
        }
      }

      let outputIndex: number | null = null;
      if (rawOutputIdx !== null) {
        if (!/^\d+$/.test(rawOutputIdx)) {
          throw new AppError(400, 'INVALID_OUTPUT_INDEX', '无效的 output_index 参数');
        }
        const parsedIdx = Number(rawOutputIdx);
        if (!Number.isSafeInteger(parsedIdx) || parsedIdx < 0 || parsedIdx > 100) {
          throw new AppError(400, 'INVALID_OUTPUT_INDEX', 'output_index 参数超出允许范围 (0-100)');
        }
        outputIndex = parsedIdx;
      }

      const targetJob = queryOne<FlowJobRow>(
        db,
        'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
        jobId,
        s.orgId
      );
      if (!targetJob) {
        throw new AppError(404, 'JOB_NOT_FOUND', '生成任务不存在或无权操作');
      }

      // Branch A: 整组 Stack 软删除（保留仍在云端生成中的任务）
      if (scope === 'stack' && targetJob.stack_id) {
        const stackTx = runImmediateTransaction(db, () => {
          const freshTarget = queryOne<FlowJobRow>(
            db,
            'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
            jobId,
            s.orgId
          );
          if (!freshTarget) {
            throw new AppError(404, 'JOB_NOT_FOUND', '生成任务不存在或无权操作');
          }

          const stackId = freshTarget.stack_id;
          const stackJobs = stackId
            ? queryAll<FlowJobRow>(
                db,
                `SELECT * FROM jobs
                 WHERE org_id = ? AND stack_id = ?
                   AND ((project_id = ?) OR (? IS NULL AND project_id IS NULL))
                   AND deleted_at IS NULL`,
                s.orgId,
                stackId,
                freshTarget.project_id ?? null,
                freshTarget.project_id ?? null
              )
            : [freshTarget];

          const terminalJobs = stackJobs.filter(
            (j) => j.status !== 'queued' && j.status !== 'processing'
          );
          const activeJobs = stackJobs.filter(
            (j) => j.status === 'queued' || j.status === 'processing'
          );

          if (terminalJobs.length === 0) {
            throw new AppError(
              409,
              'JOB_IN_PROGRESS',
              '该组作品仍在云端生成中，请等待完成或失败后再删除'
            );
          }

          const now = new Date().toISOString();
          const terminalIds = terminalJobs.map((j) => j.id);
          const placeholders = terminalIds.map(() => '?').join(', ');

          const clipsToRemove = queryAll<{ id: string; project_id: string }>(
            db,
            `SELECT id, project_id FROM flow_scene_clips
             WHERE org_id = ? AND job_id IN (${placeholders})`,
            s.orgId,
            ...terminalIds
          );
          const removedClipIds = clipsToRemove.map((c) => c.id);

          if (clipsToRemove.length > 0) {
            execute(
              db,
              `DELETE FROM flow_scene_clips WHERE org_id = ? AND job_id IN (${placeholders})`,
              s.orgId,
              ...terminalIds
            );
            reindexProjectClipsTx(
              db,
              s.orgId,
              clipsToRemove.map((c) => c.project_id)
            );
          }

          const affectedProjectIds = new Set<string>();
          for (const c of clipsToRemove) {
            if (c.project_id) affectedProjectIds.add(c.project_id);
          }

          for (const job of terminalJobs) {
            if (job.project_id) affectedProjectIds.add(job.project_id);
            const likePattern = `${escapeLikePrefix(job.id)}/%`;
            execute(
              db,
              `UPDATE flow_projects SET cover_url = NULL, updated_at = ?
               WHERE org_id = ? AND cover_url LIKE ? ESCAPE '\\'`,
              now,
              s.orgId,
              likePattern
            );
            execute(
              db,
              `UPDATE jobs
               SET deleted_at = ?, is_favorite = 0, project_id = NULL, outputs_json = '[]', poster_url = NULL
               WHERE id = ? AND org_id = ?`,
              now,
              job.id,
              s.orgId
            );
          }

          for (const pid of affectedProjectIds) {
            execute(
              db,
              'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
              now,
              pid,
              s.orgId
            );
          }

          return {
            stackId: stackId ?? targetJob.stack_id,
            deletedJobIds: terminalIds,
            removedClipIds,
            skippedActiveCount: activeJobs.length,
          };
        });

        for (const id of stackTx.deletedJobIds) {
          removeJobMediaDirIfUnreferenced(db, config.mediaDir, id);
        }

        recordAuditLog(db, {
          orgId: s.orgId,
          userId: s.userId,
          actorEmail: s.email,
          action: 'flow.job.deleted',
          resourceType: 'job',
          resourceId: targetJob.id,
          ipAddress: req.clientIp,
          userAgent: String(req.headers['user-agent'] ?? ''),
          metadata: {
            scope: 'stack',
            stack_id: stackTx.stackId,
            deleted_job_ids: stackTx.deletedJobIds,
            removed_clip_ids: stackTx.removedClipIds,
            skipped_active_count: stackTx.skippedActiveCount,
          },
        });

        res.json({
          deleted: true,
          scope: 'stack',
          deleted_job_ids: stackTx.deletedJobIds,
          removed_clip_ids: stackTx.removedClipIds,
          skipped_active_count: stackTx.skippedActiveCount,
        });
        return;
      }

      // Branch B (single output from multi-output job) or Branch C (single job soft-delete)
      const singleTx = runImmediateTransaction(db, () => {
        const freshTarget = queryOne<FlowJobRow>(
          db,
          'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
          jobId,
          s.orgId
        );
        if (!freshTarget) {
          throw new AppError(404, 'JOB_NOT_FOUND', '生成任务不存在或无权操作');
        }
        if (freshTarget.status === 'queued' || freshTarget.status === 'processing') {
          throw new AppError(
            409,
            'JOB_IN_PROGRESS',
            '任务正在云端生成中，请等待完成或失败后再删除'
          );
        }

        const now = new Date().toISOString();
        const outputs = parseStoredOutputs(freshTarget.outputs_json);

        if (scope === 'single' && outputIndex !== null && outputs.length > 1) {
          let matchPos = outputs.findIndex((o) => o.index === outputIndex);
          if (matchPos === -1) {
            const hasExplicitIndices = outputs.some((o) => typeof o.index === 'number');
            if (!hasExplicitIndices && outputIndex >= 0 && outputIndex < outputs.length) {
              matchPos = outputIndex;
            }
          }
          if (matchPos === -1) {
            throw new AppError(404, 'OUTPUT_NOT_FOUND', '指定的生成产物不存在或已被删除');
          }

          const removed = outputs[matchPos];
          const remainingOutputs = outputs.filter((_, idx) => idx !== matchPos);
          const filenameStillReferencedInJob = Boolean(
            removed.filename && remainingOutputs.some((o) => o.filename === removed.filename)
          );

          const clipsToRemove = queryAll<{ id: string; project_id: string }>(
            db,
            `SELECT id, project_id FROM flow_scene_clips
             WHERE org_id = ? AND job_id = ? AND output_index = ?`,
            s.orgId,
            freshTarget.id,
            outputIndex
          );
          const removedClipIds = clipsToRemove.map((c) => c.id);

          if (clipsToRemove.length > 0) {
            execute(
              db,
              `DELETE FROM flow_scene_clips
               WHERE org_id = ? AND job_id = ? AND output_index = ?`,
              s.orgId,
              freshTarget.id,
              outputIndex
            );
            reindexProjectClipsTx(
              db,
              s.orgId,
              clipsToRemove.map((c) => c.project_id)
            );
          }

          if (removed.filename) {
            execute(
              db,
              `UPDATE flow_projects SET cover_url = NULL, updated_at = ?
               WHERE org_id = ? AND cover_url = ?`,
              now,
              s.orgId,
              `${freshTarget.id}/${removed.filename}`
            );
          }

          let nextPosterUrl = freshTarget.poster_url;
          if (removed.filename && freshTarget.poster_url) {
            const posterParsed = extractMediaDirAndFile(freshTarget.poster_url);
            if (
              freshTarget.poster_url === removed.filename ||
              (posterParsed &&
                posterParsed.dir === freshTarget.id &&
                posterParsed.filename === removed.filename)
            ) {
              nextPosterUrl = remainingOutputs[0]?.filename ?? null;
            }
          }

          execute(
            db,
            'UPDATE jobs SET outputs_json = ?, poster_url = ? WHERE id = ? AND org_id = ?',
            JSON.stringify(remainingOutputs),
            nextPosterUrl,
            freshTarget.id,
            s.orgId
          );

          const affectedProjectIds = new Set<string>();
          for (const c of clipsToRemove) {
            if (c.project_id) affectedProjectIds.add(c.project_id);
          }
          if (freshTarget.project_id) {
            affectedProjectIds.add(freshTarget.project_id);
          }
          for (const pid of affectedProjectIds) {
            execute(
              db,
              'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
              now,
              pid,
              s.orgId
            );
          }

          const updatedRow = queryOne<FlowJobRow>(
            db,
            'SELECT * FROM jobs WHERE id = ? AND org_id = ?',
            freshTarget.id,
            s.orgId
          )!;

          return {
            branch: 'output' as const,
            jobId: freshTarget.id,
            removedFilename: removed.filename,
            filenameStillReferencedInJob,
            removedOutputIndex: outputIndex,
            removedClipIds,
            remainingOutputCount: remainingOutputs.length,
            updatedRow,
          };
        }

        // Branch C: Single job soft-delete
        const clipsToRemove = queryAll<{ id: string; project_id: string }>(
          db,
          'SELECT id, project_id FROM flow_scene_clips WHERE org_id = ? AND job_id = ?',
          s.orgId,
          freshTarget.id
        );
        const removedClipIds = clipsToRemove.map((c) => c.id);

        if (clipsToRemove.length > 0) {
          execute(
            db,
            'DELETE FROM flow_scene_clips WHERE org_id = ? AND job_id = ?',
            s.orgId,
            freshTarget.id
          );
          reindexProjectClipsTx(
            db,
            s.orgId,
            clipsToRemove.map((c) => c.project_id)
          );
        }

        const likePattern = `${escapeLikePrefix(freshTarget.id)}/%`;
        execute(
          db,
          `UPDATE flow_projects SET cover_url = NULL, updated_at = ?
           WHERE org_id = ? AND cover_url LIKE ? ESCAPE '\\'`,
          now,
          s.orgId,
          likePattern
        );

        execute(
          db,
          `UPDATE jobs
           SET deleted_at = ?, is_favorite = 0, project_id = NULL, outputs_json = '[]', poster_url = NULL
           WHERE id = ? AND org_id = ?`,
          now,
          freshTarget.id,
          s.orgId
        );

        const affectedProjectIds = new Set<string>();
        for (const c of clipsToRemove) {
          if (c.project_id) affectedProjectIds.add(c.project_id);
        }
        if (freshTarget.project_id) {
          affectedProjectIds.add(freshTarget.project_id);
        }
        for (const pid of affectedProjectIds) {
          execute(
            db,
            'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
            now,
            pid,
            s.orgId
          );
        }

        return {
          branch: 'single' as const,
          jobId: freshTarget.id,
          stackId: freshTarget.stack_id ?? null,
          removedClipIds,
        };
      });

      if (singleTx.branch === 'output') {
        if (singleTx.removedFilename && !singleTx.filenameStillReferencedInJob) {
          const assetRef = queryOne<{ one: number }>(
            db,
            'SELECT 1 AS one FROM flow_assets WHERE storage_dir = ? AND filename = ? LIMIT 1',
            singleTx.jobId,
            singleTx.removedFilename
          );
          if (!assetRef) {
            removeSingleJobMediaFileSafely(
              config.mediaDir,
              singleTx.jobId,
              singleTx.removedFilename
            );
          }
        }

        const updatedJob = formatFlowJob(singleTx.updatedRow, config);

        recordAuditLog(db, {
          orgId: s.orgId,
          userId: s.userId,
          actorEmail: s.email,
          action: 'flow.job.output_deleted',
          resourceType: 'job',
          resourceId: singleTx.jobId,
          ipAddress: req.clientIp,
          userAgent: String(req.headers['user-agent'] ?? ''),
          metadata: {
            scope: 'output',
            job_id: singleTx.jobId,
            removed_output_index: singleTx.removedOutputIndex,
            removed_filename: singleTx.removedFilename,
            removed_clip_ids: singleTx.removedClipIds,
            remaining_output_count: singleTx.remainingOutputCount,
          },
        });

        res.json({
          deleted: true,
          scope: 'output',
          deleted_job_ids: [],
          updated_job: updatedJob,
          removed_output_index: singleTx.removedOutputIndex,
          removed_clip_ids: singleTx.removedClipIds,
          skipped_active_count: 0,
        });
        return;
      }

      removeJobMediaDirIfUnreferenced(db, config.mediaDir, singleTx.jobId);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.job.deleted',
        resourceType: 'job',
        resourceId: singleTx.jobId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          scope: 'single',
          stack_id: singleTx.stackId,
          deleted_job_ids: [singleTx.jobId],
          removed_clip_ids: singleTx.removedClipIds,
          skipped_active_count: 0,
        },
      });

      res.json({
        deleted: true,
        scope: 'single',
        deleted_job_ids: [singleTx.jobId],
        removed_clip_ids: singleTx.removedClipIds,
        skipped_active_count: 0,
      });
    })
  );

  // ======================== 9. POST /prompt/enhance ========================
  router.post(
    '/prompt/enhance',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const body = enhancePromptSchema.parse(req.body ?? {});
      const result = enhanceFlowPrompt({
        prompt: body.prompt,
        mode: body.mode,
        cameraMotion: body.cameraMotion ?? body.camera_motion ?? undefined,
        shotFraming: body.shotFraming ?? body.shot_framing ?? undefined,
        aspectRatio: body.aspectRatio ?? body.aspect_ratio ?? undefined,
        ingredients: body.ingredients,
      });
      res.json(result);
    })
  );

  // ======================== 10. POST /storyboard/breakdown ========================
  router.post(
    '/storyboard/breakdown',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const body = storyboardBreakdownSchema.parse(req.body ?? {});
      const result = breakdownStoryboard({
        concept: body.concept,
        shotCount: body.shotCount ?? body.shot_count ?? 4,
        style: body.style,
        aspectRatio: body.aspectRatio ?? body.aspect_ratio ?? '16:9',
        ingredients: body.ingredients,
      });
      res.json(result);
    })
  );

  // ======================== 11. GET /assets ========================
  router.get(
    '/assets',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const projectIdRaw = typeof req.query.project_id === 'string' ? req.query.project_id.trim() : '';
      const categoryRaw = typeof req.query.category === 'string' ? req.query.category.trim() : '';

      const conditions = ['org_id = ?'];
      const args: Array<string> = [s.orgId];

      if (projectIdRaw && projectIdRaw !== 'all') {
        requireProjectForOrg(db, projectIdRaw, s.orgId);
        conditions.push('project_id = ?');
        args.push(projectIdRaw);
      }
      if (categoryRaw && categoryRaw !== 'all' && (VALID_ASSET_CATEGORIES as readonly string[]).includes(categoryRaw)) {
        conditions.push('category = ?');
        args.push(categoryRaw);
      }

      const rows = queryAll<FlowAssetRow>(
        db,
        `SELECT * FROM flow_assets WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT 200`,
        ...args
      );

      res.setHeader('Cache-Control', 'no-store');
      res.json({ assets: rows.map((a) => formatFlowAsset(a, config)) });
    })
  );

  // ======================== 12. POST /assets/upload ========================
  router.post(
    '/assets/upload',
    (req, res, next) => {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (Buffer.isBuffer(req.body) || ct.includes('application/json')) {
        next();
        return;
      }
      fallbackRawUploadParser(req, res, next);
    },
    asyncHandler(async (req, res) => {
      const s = req.authSession!;

      const rl = limiter.consume(`flow:upload:${s.orgId}`, UPLOAD_RATE_LIMIT_PER_MIN, 60_000);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        throw new AppError(429, 'RATE_LIMITED', `素材上传频率超限，每分钟最多上传 ${UPLOAD_RATE_LIMIT_PER_MIN} 次`);
      }

      const payload = extractUploadPayload(req);
      if (payload.projectId) {
        requireProjectForOrg(db, payload.projectId, s.orgId);
      }

      const assetId = generateId('fast');
      const persisted = await sanitizeAndPersistImageAsset(
        config,
        assetId,
        payload.buffer,
        payload.mimeHint
      );

      const now = new Date().toISOString();
      execute(
        db,
        `INSERT INTO flow_assets (
          id, org_id, user_id, project_id, name, category, description,
          source_type, source_job_id, storage_dir, filename, mime_type,
          width, height, size_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'upload', NULL, ?, ?, ?, ?, ?, ?, ?)`,
        assetId,
        s.orgId,
        s.userId,
        payload.projectId,
        payload.name,
        payload.category,
        payload.description,
        persisted.storageDir,
        persisted.filename,
        persisted.mimeType,
        persisted.width,
        persisted.height,
        persisted.sizeBytes,
        now
      );

      if (payload.projectId) {
        execute(
          db,
          'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
          now,
          payload.projectId,
          s.orgId
        );
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.asset.uploaded',
        resourceType: 'flow_asset',
        resourceId: assetId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          project_id: payload.projectId,
          category: payload.category,
          mime_type: persisted.mimeType,
          size_bytes: persisted.sizeBytes,
        },
      });

      const created = queryOne<FlowAssetRow>(db, 'SELECT * FROM flow_assets WHERE id = ?', assetId)!;
      res.status(201).json({ asset: formatFlowAsset(created, config) });
    })
  );

  // ======================== 13. POST /assets/from-job ========================
  router.post(
    '/assets/from-job',
    asyncHandler(async (req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const body = assetFromJobSchema.parse(req.body ?? {});

      const projectId = (body.project_id ?? body.projectId ?? null) || null;
      if (projectId) {
        requireProjectForOrg(db, projectId, s.orgId);
      }

      let sourcePath: string | null = null;
      let sourceJobId: string | null = null;
      let defaultName = '生成素材';

      const batchItemId = (body.batch_item_id ?? body.batchItemId ?? '').trim();
      const jobId = (body.job_id ?? body.jobId ?? '').trim();
      const outputIndex = body.output_index ?? body.outputIndex ?? 0;

      if (batchItemId) {
        assertSafeId(batchItemId, 'BATCH_ITEM_NOT_FOUND', '批量图片项不存在');
        const item = queryOne<{
          id: string;
          org_id: string;
          status: string;
          job_id: string | null;
          filename: string | null;
          prompt: string;
        }>(
          db,
          'SELECT id, org_id, status, job_id, filename, prompt FROM batch_items WHERE id = ? AND org_id = ?',
          batchItemId,
          s.orgId
        );
        if (!item) {
          throw new AppError(404, 'BATCH_ITEM_NOT_FOUND', '批量图片项不存在或无权访问');
        }
        if (item.status !== 'succeeded' || !item.job_id || !item.filename) {
          throw new AppError(400, 'BATCH_ITEM_NOT_READY', '该批量图片项尚未成功生成，无法存为素材');
        }
        sourcePath = resolveSafeMediaPath(config.mediaDir, item.job_id, item.filename);
        sourceJobId = item.job_id;
        defaultName = item.prompt.slice(0, 28) || '批量成图素材';
      } else {
        assertSafeId(jobId, 'JOB_NOT_FOUND', '生成任务不存在');
        const job = queryOne<FlowJobRow>(
          db,
          'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
          jobId,
          s.orgId
        );
        if (!job) {
          throw new AppError(404, 'JOB_NOT_FOUND', '生成任务不存在或无权访问');
        }
        if (job.status !== 'succeeded') {
          throw new AppError(400, 'JOB_NOT_SUCCEEDED', '仅已成功完成的生成任务可存为素材');
        }

        const outputs = parseStoredOutputs(job.outputs_json);
        const chosen =
          outputs.find((o) => o.index === outputIndex) ?? outputs[outputIndex] ?? outputs[0];

        if (chosen && chosen.type === 'image' && chosen.filename) {
          sourcePath = resolveSafeMediaPath(config.mediaDir, job.id, chosen.filename);
        } else if (job.poster_url) {
          const parsedPoster = extractMediaDirAndFile(job.poster_url);
          const posterFile = parsedPoster ? parsedPoster.filename : job.poster_url;
          const posterDir = parsedPoster ? parsedPoster.dir : job.id;
          sourcePath = resolveSafeMediaPath(config.mediaDir, posterDir, posterFile);
        }

        sourceJobId = job.id;
        defaultName = job.prompt.slice(0, 28) || '生成成图';
      }

      if (!sourcePath || !fs.existsSync(sourcePath)) {
        throw new AppError(404, 'SOURCE_MEDIA_MISSING', '任务对应的源图片文件不存在');
      }

      const rawBuf = await fs.promises.readFile(sourcePath);
      const assetId = generateId('fast');
      const persisted = await sanitizeAndPersistImageAsset(config, assetId, rawBuf);

      const finalName = sanitizeAssetName(body.name, sanitizeAssetName(defaultName, '生成素材'));
      const now = new Date().toISOString();

      execute(
        db,
        `INSERT INTO flow_assets (
          id, org_id, user_id, project_id, name, category, description,
          source_type, source_job_id, storage_dir, filename, mime_type,
          width, height, size_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'generated', ?, ?, ?, ?, ?, ?, ?, ?)`,
        assetId,
        s.orgId,
        s.userId,
        projectId,
        finalName,
        body.category,
        body.description,
        sourceJobId,
        persisted.storageDir,
        persisted.filename,
        persisted.mimeType,
        persisted.width,
        persisted.height,
        persisted.sizeBytes,
        now
      );

      if (projectId) {
        execute(
          db,
          'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
          now,
          projectId,
          s.orgId
        );
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.asset.promoted',
        resourceType: 'flow_asset',
        resourceId: assetId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { source_job_id: sourceJobId, project_id: projectId, category: body.category },
      });

      const created = queryOne<FlowAssetRow>(db, 'SELECT * FROM flow_assets WHERE id = ?', assetId)!;
      res.status(201).json({ asset: formatFlowAsset(created, config) });
    })
  );

  // ======================== 14. POST /assets/extract-frame ========================
  router.post(
    '/assets/extract-frame',
    asyncHandler(async (req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const body = extractFrameSchema.parse(req.body ?? {});

      assertSafeId(body.job_id, 'JOB_NOT_FOUND', '视频生成任务不存在');
      const job = queryOne<FlowJobRow>(
        db,
        'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
        body.job_id,
        s.orgId
      );
      if (!job) {
        throw new AppError(404, 'JOB_NOT_FOUND', '视频生成任务不存在或无权访问');
      }
      if (job.unit_type !== 'video' || job.status !== 'succeeded') {
        throw new AppError(400, 'JOB_NOT_SUCCEEDED_VIDEO', '仅已成功完成的视频任务支持提取关键帧');
      }

      const requestedProjectId = body.project_id ?? body.projectId;
      let resolvedProjectId: string | null = null;
      if (requestedProjectId !== undefined && requestedProjectId !== null && requestedProjectId !== '') {
        requireProjectForOrg(db, requestedProjectId, s.orgId);
        resolvedProjectId = requestedProjectId;
      } else if (job.project_id) {
        const ownProj = queryOne<{ id: string }>(
          db,
          'SELECT id FROM flow_projects WHERE id = ? AND org_id = ?',
          job.project_id,
          s.orgId
        );
        resolvedProjectId = ownProj?.id ?? null;
      }

      const outputs = parseStoredOutputs(job.outputs_json);
      const videoOutput = outputs.find((o) => o.type === 'video') ?? outputs[0];
      const videoPath =
        videoOutput?.filename ? resolveSafeMediaPath(config.mediaDir, job.id, videoOutput.filename) : null;

      const assetId = generateId('fast');
      let method: 'ffmpeg' | 'client_canvas' = 'ffmpeg';
      let persisted: {
        storageDir: string;
        filename: string;
        mimeType: string;
        width: number;
        height: number;
        sizeBytes: number;
      } | null = null;

      // 优先使用服务端 FFmpeg 精确抽取视频帧
      const ff = await detectFfmpeg();
      if (ff.available && videoPath && fs.existsSync(videoPath)) {
        const destPngPath = resolveSafeMediaPath(config.mediaDir, assetId, 'asset.png');
        if (destPngPath) {
          try {
            const extracted = await extractVideoFrameToPng(
              videoPath,
              destPngPath,
              body.timestamp_sec,
              config.mediaDir
            );
            void ensureImageThumbnail(destPngPath, 480).catch(() => {});
            method = 'ffmpeg';
            persisted = {
              storageDir: assetId,
              filename: 'asset.png',
              mimeType: 'image/png',
              width: extracted.width,
              height: extracted.height,
              sizeBytes: extracted.sizeBytes,
            };
          } catch {
            // 若 ffmpeg 针对特定视频抽帧失败，继续尝试客户端兜底帧
            removeMediaSubdirSafely(config.mediaDir, assetId);
          }
        }
      }

      // 兜底 1：浏览器 Canvas 提取的 fallback_image_base64（严格 Magic Bytes + sharp 校验）
      if (!persisted && body.fallback_image_base64) {
        const decoded = decodeBase64ImageInput(body.fallback_image_base64);
        const saved = await sanitizeAndPersistImageAsset(config, assetId, decoded.buffer, decoded.mimeHint);
        method = 'client_canvas';
        persisted = saved;
      }

      // 兜底 2：若调用方显式允许 poster 兜底且存在真实位图 poster
      if (!persisted && body.allow_poster_fallback && job.poster_url) {
        const parsedPoster = extractMediaDirAndFile(job.poster_url);
        const posterDir = parsedPoster ? parsedPoster.dir : job.id;
        const posterFile = parsedPoster ? parsedPoster.filename : job.poster_url;
        const posterPath = resolveSafeMediaPath(config.mediaDir, posterDir, posterFile);
        if (posterPath && fs.existsSync(posterPath)) {
          try {
            const posterBuf = await fs.promises.readFile(posterPath);
            const saved = await sanitizeAndPersistImageAsset(config, assetId, posterBuf);
            method = 'client_canvas';
            persisted = saved;
          } catch {
            // ignore non-bitmap poster
          }
        }
      }

      if (!persisted) {
        throw new AppError(
          422,
          'FFMPEG_UNAVAILABLE',
          '当前服务器未安装 FFmpeg，无法直接从视频服务端抽帧；请通过浏览器前端截取帧画面并传入 fallback_image_base64 重试'
        );
      }

      const defaultName =
        body.timestamp_sec === 'last'
          ? `${job.prompt.slice(0, 20) || '镜头'} · 尾帧`
          : `${job.prompt.slice(0, 20) || '镜头'} · ${Number(body.timestamp_sec).toFixed(1)}s帧`;
      const finalName = sanitizeAssetName(body.name, sanitizeAssetName(defaultName, '提取尾帧'));
      const now = new Date().toISOString();

      execute(
        db,
        `INSERT INTO flow_assets (
          id, org_id, user_id, project_id, name, category, description,
          source_type, source_job_id, storage_dir, filename, mime_type,
          width, height, size_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'extracted_frame', ?, ?, ?, ?, ?, ?, ?, ?)`,
        assetId,
        s.orgId,
        s.userId,
        resolvedProjectId,
        finalName,
        body.category,
        body.description,
        job.id,
        persisted.storageDir,
        persisted.filename,
        persisted.mimeType,
        persisted.width,
        persisted.height,
        persisted.sizeBytes,
        now
      );

      if (resolvedProjectId) {
        execute(
          db,
          'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
          now,
          resolvedProjectId,
          s.orgId
        );
      }

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.asset.frame_extracted',
        resourceType: 'flow_asset',
        resourceId: assetId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { job_id: job.id, method, timestamp_sec: body.timestamp_sec },
      });

      const created = queryOne<FlowAssetRow>(db, 'SELECT * FROM flow_assets WHERE id = ?', assetId)!;
      res.status(201).json({
        asset: formatFlowAsset(created, config),
        method,
      });
    })
  );

  // ======================== 15. PATCH /assets/:assetId ========================
  router.patch(
    '/assets/:assetId',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const assetId = paramStr(req.params.assetId);
      assertSafeId(assetId, 'ASSET_NOT_FOUND', '素材不存在');

      const existing = queryOne<FlowAssetRow>(
        db,
        'SELECT * FROM flow_assets WHERE id = ? AND org_id = ?',
        assetId,
        s.orgId
      );
      if (!existing) {
        throw new AppError(404, 'ASSET_NOT_FOUND', '素材不存在或无权访问');
      }

      const body = updateAssetSchema.parse(req.body ?? {});
      const nextName = body.name !== undefined ? sanitizeAssetName(body.name, existing.name) : existing.name;
      const nextCategory = body.category ?? existing.category;
      const nextDescription = body.description !== undefined ? body.description : existing.description;

      execute(
        db,
        'UPDATE flow_assets SET name = ?, category = ?, description = ? WHERE id = ? AND org_id = ?',
        nextName,
        nextCategory,
        nextDescription,
        assetId,
        s.orgId
      );

      const updated = queryOne<FlowAssetRow>(db, 'SELECT * FROM flow_assets WHERE id = ?', assetId)!;
      res.json({ asset: formatFlowAsset(updated, config) });
    })
  );

  // ======================== 16. DELETE /assets/:assetId ========================
  router.delete(
    '/assets/:assetId',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const assetId = paramStr(req.params.assetId);
      assertSafeId(assetId, 'ASSET_NOT_FOUND', '素材不存在');

      const existing = queryOne<FlowAssetRow>(
        db,
        'SELECT * FROM flow_assets WHERE id = ? AND org_id = ?',
        assetId,
        s.orgId
      );
      if (!existing) {
        throw new AppError(404, 'ASSET_NOT_FOUND', '素材不存在或无权访问');
      }

      execute(db, 'DELETE FROM flow_assets WHERE id = ? AND org_id = ?', assetId, s.orgId);
      removeMediaSubdirSafely(config.mediaDir, existing.storage_dir);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.asset.deleted',
        resourceType: 'flow_asset',
        resourceId: assetId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ deleted: true });
    })
  );

  // ======================== 17. GET /projects/:projectId/clips ========================
  router.get(
    '/projects/:projectId/clips',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      requireProjectForOrg(db, projectId, s.orgId);

      const clips = loadClipsWithJobs(db, config, s.orgId, projectId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ clips });
    })
  );

  // ======================== 18. POST /projects/:projectId/clips ========================
  router.post(
    '/projects/:projectId/clips',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      requireProjectForOrg(db, projectId, s.orgId);
      const body = addClipSchema.parse(req.body ?? {});

      assertSafeId(body.job_id, 'JOB_NOT_FOUND', '关联生成任务不存在');
      const job = queryOne<FlowJobRow>(
        db,
        'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
        body.job_id,
        s.orgId
      );
      if (!job) {
        throw new AppError(404, 'JOB_NOT_FOUND', '关联生成任务不存在或无权访问');
      }
      if (job.status === 'failed') {
        throw new AppError(400, 'JOB_FAILED', '失败的生成任务无法加入分镜时间轴');
      }

      const outputs = parseStoredOutputs(job.outputs_json);
      const chosen =
        outputs.find((o) => o.index === body.output_index) ?? outputs[body.output_index] ?? outputs[0];
      const mediaType: 'video' | 'image' =
        chosen?.type === 'video' || (chosen === undefined && job.unit_type === 'video') ? 'video' : 'image';

      const defaultDuration =
        mediaType === 'video'
          ? (chosen?.duration_seconds && chosen.duration_seconds > 0
              ? chosen.duration_seconds
              : job.actual_quantity > 0
                ? job.actual_quantity
                : job.requested_quantity) || 5
          : 4;

      const durationSec = Number((body.duration_sec ?? defaultDuration).toFixed(3));
      const trimStartSec = Number((body.trim_start_sec ?? 0).toFixed(3));
      const trimEndSec = Number((body.trim_end_sec ?? durationSec).toFixed(3));

      if (trimStartSec < 0 || trimEndSec <= trimStartSec || trimEndSec > durationSec + 0.001) {
        throw new AppError(
          400,
          'INVALID_TRIM_RANGE',
          `裁剪区间无效：必须满足 0 <= trim_start_sec < trim_end_sec <= ${durationSec}`
        );
      }

      const clampedTrimEnd = Math.min(durationSec, trimEndSec);
      const createdClip = runImmediateTransaction(db, () =>
        insertClipAtPositionTx(db, {
          projectId,
          orgId: s.orgId,
          jobId: job.id,
          outputIndex: body.output_index,
          mediaType,
          title: (body.title ?? job.prompt.slice(0, 48)).trim(),
          durationSec,
          trimStartSec,
          trimEndSec: clampedTrimEnd,
          transition: body.transition,
          notes: body.notes,
          insertAfterClipId: body.insert_after_clip_id ?? null,
        })
      );

      res.status(201).json({ clip: formatFlowClip(createdClip, job, config) });
    })
  );

  // ======================== 20. PUT /projects/:projectId/clips/reorder ========================
  router.put(
    '/projects/:projectId/clips/reorder',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      requireProjectForOrg(db, projectId, s.orgId);
      const body = reorderClipsSchema.parse(req.body ?? {});
      const clipIds = body.clip_ids ?? body.clipIds ?? [];

      const uniqueSet = new Set(clipIds);
      if (uniqueSet.size !== clipIds.length) {
        throw new AppError(400, 'INVALID_CLIP_REORDER', '分镜重排列表中包含重复的片段 ID');
      }

      runImmediateTransaction(db, () => {
        const existingRows = queryAll<{ id: string }>(
          db,
          'SELECT id FROM flow_scene_clips WHERE project_id = ? AND org_id = ?',
          projectId,
          s.orgId
        );
        const existingSet = new Set(existingRows.map((r) => r.id));
        if (existingSet.size !== uniqueSet.size || clipIds.some((id) => !existingSet.has(id))) {
          throw new AppError(400, 'INVALID_CLIP_REORDER', '分镜重排列表与当前项目的分镜片段不匹配');
        }

        const now = new Date().toISOString();
        for (let idx = 0; idx < clipIds.length; idx++) {
          execute(
            db,
            `UPDATE flow_scene_clips
             SET position = ?, updated_at = ?
             WHERE id = ? AND project_id = ? AND org_id = ?`,
            idx,
            now,
            clipIds[idx],
            projectId,
            s.orgId
          );
        }
        execute(
          db,
          'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
          now,
          projectId,
          s.orgId
        );
      });

      const clips = loadClipsWithJobs(db, config, s.orgId, projectId);
      res.json({ clips });
    })
  );

  // ======================== 19. PATCH /projects/:projectId/clips/:clipId ========================
  router.patch(
    '/projects/:projectId/clips/:clipId',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      const clipId = paramStr(req.params.clipId);
      requireProjectForOrg(db, projectId, s.orgId);
      assertSafeId(clipId, 'CLIP_NOT_FOUND', '分镜片段不存在');

      const existing = queryOne<FlowSceneClipRow>(
        db,
        'SELECT * FROM flow_scene_clips WHERE id = ? AND project_id = ? AND org_id = ?',
        clipId,
        projectId,
        s.orgId
      );
      if (!existing) {
        throw new AppError(404, 'CLIP_NOT_FOUND', '分镜片段不存在或无权访问');
      }

      const body = updateClipSchema.parse(req.body ?? {});

      const nextDuration =
        body.duration_sec !== undefined && existing.media_type === 'image'
          ? Number(body.duration_sec.toFixed(3))
          : existing.duration_sec;
      const nextTrimStart =
        body.trim_start_sec !== undefined ? Number(body.trim_start_sec.toFixed(3)) : existing.trim_start_sec;
      const nextTrimEnd =
        body.trim_end_sec !== undefined ? Number(body.trim_end_sec.toFixed(3)) : existing.trim_end_sec;

      if (
        !Number.isFinite(nextTrimStart) ||
        !Number.isFinite(nextTrimEnd) ||
        nextTrimStart < 0 ||
        nextTrimEnd <= nextTrimStart ||
        nextTrimEnd > nextDuration + 0.001
      ) {
        throw new AppError(
          400,
          'INVALID_TRIM_RANGE',
          `裁剪区间无效：必须满足 0 <= trim_start_sec < trim_end_sec <= ${nextDuration}`
        );
      }

      const clampedEnd = Math.min(nextDuration, nextTrimEnd);
      const nextTitle = body.title !== undefined ? body.title : existing.title;
      const nextTransition = body.transition ?? existing.transition;
      const nextNotes = body.notes !== undefined ? body.notes : existing.notes;
      const now = new Date().toISOString();

      execute(
        db,
        `UPDATE flow_scene_clips
         SET title = ?, duration_sec = ?, trim_start_sec = ?, trim_end_sec = ?,
             transition = ?, notes = ?, updated_at = ?
         WHERE id = ? AND project_id = ? AND org_id = ?`,
        nextTitle,
        nextDuration,
        nextTrimStart,
        clampedEnd,
        nextTransition,
        nextNotes,
        now,
        clipId,
        projectId,
        s.orgId
      );

      execute(
        db,
        'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
        now,
        projectId,
        s.orgId
      );

      const updated = queryOne<FlowSceneClipRow>(
        db,
        'SELECT * FROM flow_scene_clips WHERE id = ?',
        clipId
      )!;
      const job = queryOne<FlowJobRow>(
        db,
        'SELECT * FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
        updated.job_id,
        s.orgId
      );
      res.json({ clip: formatFlowClip(updated, job, config) });
    })
  );

  // ======================== 21. DELETE /projects/:projectId/clips/:clipId ========================
  router.delete(
    '/projects/:projectId/clips/:clipId',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      const clipId = paramStr(req.params.clipId);
      requireProjectForOrg(db, projectId, s.orgId);
      assertSafeId(clipId, 'CLIP_NOT_FOUND', '分镜片段不存在');

      runImmediateTransaction(db, () => {
        const del = execute(
          db,
          'DELETE FROM flow_scene_clips WHERE id = ? AND project_id = ? AND org_id = ?',
          clipId,
          projectId,
          s.orgId
        );
        if (del.changes !== 1) {
          throw new AppError(404, 'CLIP_NOT_FOUND', '分镜片段不存在或无权访问');
        }

        const remaining = queryAll<{ id: string }>(
          db,
          `SELECT id FROM flow_scene_clips
           WHERE project_id = ? AND org_id = ?
           ORDER BY position ASC, created_at ASC`,
          projectId,
          s.orgId
        );
        const now = new Date().toISOString();
        for (let idx = 0; idx < remaining.length; idx++) {
          execute(
            db,
            'UPDATE flow_scene_clips SET position = ? WHERE id = ? AND project_id = ? AND org_id = ?',
            idx,
            remaining[idx].id,
            projectId,
            s.orgId
          );
        }
        execute(
          db,
          'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
          now,
          projectId,
          s.orgId
        );
      });

      res.json({ deleted: true });
    })
  );

  // ======================== 22. POST /projects/:projectId/exports ========================
  router.post(
    '/projects/:projectId/exports',
    asyncHandler((req, res) => {
      rejectClientPriceTampering(req.body);
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      const project = requireProjectForOrg(db, projectId, s.orgId);
      const body = createExportSchema.parse(req.body ?? {});

      const rl = limiter.consume(`flow:export:${s.orgId}`, 15, 60_000);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        throw new AppError(429, 'RATE_LIMITED', '导出任务提交过于频繁，请稍后再试');
      }

      const clips = queryAll<FlowSceneClipRow>(
        db,
        `SELECT * FROM flow_scene_clips
         WHERE project_id = ? AND org_id = ?
         ORDER BY position ASC, created_at ASC`,
        projectId,
        s.orgId
      );

      if (clips.length < 1) {
        throw new AppError(400, 'EMPTY_SCENE_CLIPS', '请至少向分镜时间轴添加 1 个片段后再导出');
      }
      if (clips.length > MAX_CLIPS_PER_EXPORT) {
        throw new AppError(
          400,
          'TOO_MANY_SCENE_CLIPS',
          `单次导出最多支持 ${MAX_CLIPS_PER_EXPORT} 个分镜片段，请精简后再试`
        );
      }

      const totalDurationSec = Number(
        clips
          .reduce((acc, clip) => acc + Math.max(0.1, clip.trim_end_sec - clip.trim_start_sec), 0)
          .toFixed(3)
      );
      const aspectRatio = (body.aspect_ratio ?? project.aspect_ratio ?? '16:9') as FlowAspectRatio;
      const exportId = generateId('fex');
      const now = new Date().toISOString();

      execute(
        db,
        `INSERT INTO flow_exports (
          id, project_id, org_id, user_id, export_type, status, progress,
          resolution, aspect_ratio, fps, clip_count, total_duration_sec,
          output_dir, output_filename, file_size_bytes, error_message, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL)`,
        exportId,
        projectId,
        s.orgId,
        s.userId,
        body.export_type,
        body.resolution,
        aspectRatio,
        body.fps,
        clips.length,
        totalDurationSec,
        now
      );

      startFlowExportJob(db, config, exportId);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'flow.export.created',
        resourceType: 'flow_export',
        resourceId: exportId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: {
          project_id: projectId,
          export_type: body.export_type,
          resolution: body.resolution,
          clip_count: clips.length,
        },
      });

      const created = queryOne<FlowExportRow>(db, 'SELECT * FROM flow_exports WHERE id = ?', exportId)!;
      res.status(202).json({ export: formatFlowExport(created, config) });
    })
  );

  // ======================== 23. GET /projects/:projectId/exports ========================
  router.get(
    '/projects/:projectId/exports',
    asyncHandler(async (req, res) => {
      const s = req.authSession!;
      const projectId = paramStr(req.params.projectId);
      requireProjectForOrg(db, projectId, s.orgId);

      const rows = queryAll<FlowExportRow>(
        db,
        `SELECT * FROM flow_exports
         WHERE project_id = ? AND org_id = ?
         ORDER BY created_at DESC LIMIT 50`,
        projectId,
        s.orgId
      );
      const ff = await detectFfmpeg();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        exports: rows.map((e) => formatFlowExport(e, config)),
        ffmpegAvailable: ff.available,
      });
    })
  );

  // ======================== 24. GET /exports/:exportId ========================
  router.get(
    '/exports/:exportId',
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const exportId = paramStr(req.params.exportId);
      assertSafeId(exportId, 'EXPORT_NOT_FOUND', '导出任务不存在');

      const row = queryOne<FlowExportRow>(
        db,
        'SELECT * FROM flow_exports WHERE id = ? AND org_id = ?',
        exportId,
        s.orgId
      );
      if (!row) {
        throw new AppError(404, 'EXPORT_NOT_FOUND', '导出任务不存在或无权访问');
      }

      res.setHeader('Cache-Control', 'no-store');
      res.json({ export: formatFlowExport(row, config) });
    })
  );

  return router;
}
