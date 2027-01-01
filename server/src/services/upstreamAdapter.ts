import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import type { AppConfig } from '../config.js';
import { execute, queryOne } from '../db/connection.js';
import { AppError } from '../middleware/errorHandler.js';
import { decryptSecret } from '../security/crypto.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import type { ModelRow } from './billing.js';
import {
  generateBuiltinImages,
  generateBuiltinVideo,
  type GeneratedImageArtifact,
  type GeneratedVideoArtifact,
} from './mediaGenerator.js';
import { ensureImageThumbnail } from './thumbnailer.js';
import {
  extractVideoPosterAsync,
  remuxFaststartAsync,
  scheduleBackgroundVideoCompress,
} from './mediaOptimizer.js';

export interface UpstreamChannelRow {
  id: string;
  name: string;
  channel_type: 'image' | 'video' | 'both';
  protocol: 'openai_compatible' | 'kling_async' | 'runway_async' | 'custom_json';
  base_url: string;
  auth_header: string;
  auth_prefix: string;
  api_key_encrypted: string | null;
  api_key_last4: string;
  default_headers_json: string;
  request_template_json: string;
  response_mapping_json: string;
  discovered_models_json?: string;
  auto_sync_enabled?: number;
  sync_interval_sec?: number;
  model_filter_include?: string;
  model_filter_exclude?: string;
  last_sync_at?: string | null;
  last_sync_summary?: string | null;
  cost_per_unit_cents: number;
  weight: number;
  timeout_ms: number;
  enabled: number;
  last_test_status: string | null;
  last_test_latency_ms: number | null;
  last_test_message: string | null;
  last_tested_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ResponseMappingConfig {
  imageUrlsPath?: string;
  imageB64Path?: string;
  taskIdPath?: string;
  pollUrlTemplate?: string;
  pollStatusPath?: string;
  pollDoneValues?: string[];
  pollFailValues?: string[];
  pollVideoUrlPath?: string;
  pollProgressPath?: string;
}

export interface UpstreamHttpTransport {
  fetch: (url: string, init: RequestInit) => Promise<globalThis.Response>;
  validateUrl?: (url: string) => Promise<{ allowed: boolean; reason?: string; normalizedUrl?: string }>;
}

export interface ImageInferenceRequest {
  jobId: string;
  outputDir?: string;
  timeoutMsOverride?: number;
  model: ModelRow;
  prompt: string;
  negativePrompt: string;
  resolution: string;
  style: string;
  count: number;
  aspectRatio?: string;
  seed?: number;
  cameraMotion?: string;
  shotFraming?: string;
  withAudio?: boolean;
  firstFrameDataUrl?: string;
  lastFrameDataUrl?: string;
  referenceImageDataUrls?: string[];
  referenceImageDescriptions?: string[];
}

export interface VideoProgressUpdate {
  progress: number;
  stage: string;
  upstreamStatus?: string;
  upstreamTaskId?: string;
}

export type VideoProgressCallback = (update: VideoProgressUpdate) => void;

export interface VideoInferenceRequest {
  jobId: string;
  outputDir?: string;
  timeoutMsOverride?: number;
  queueStallMsOverride?: number;
  model: ModelRow;
  prompt: string;
  negativePrompt: string;
  resolution: string;
  style: string;
  durationSeconds: number;
  fps: number;
  onProgress?: VideoProgressCallback;
  aspectRatio?: string;
  seed?: number;
  cameraMotion?: string;
  shotFraming?: string;
  withAudio?: boolean;
  firstFrameDataUrl?: string;
  lastFrameDataUrl?: string;
  referenceImageDataUrls?: string[];
  referenceImageDescriptions?: string[];
}

export type ChannelImageExecutionResult = GeneratedImageArtifact[] & {
  degradedFields?: string[];
};

export type ChannelVideoExecutionResult = GeneratedVideoArtifact & {
  degradedFields?: string[];
};

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
]);

const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 3;
const RETRYABLE_UPSTREAM_STATUSES = new Set([429, 502, 503, 504]);
const MAX_POLL_CONSECUTIVE_TRANSIENT_RETRIES = 5;
const MAX_DOWNLOAD_TRANSIENT_RETRIES = 2;

const VIDEO_MODEL_PATTERN =
  /(veo|omni|sora|kling|runway|luma|pika|vidu|hailuo|minimax|wan(?:\b|\d|[-_])|seedance|jimeng|video|gen-\d)/i;
const VIDEO_EXCLUDE_PATTERN =
  /(nano[\s_-]?banana|gpt-image|dall-e|flux|imagen|gpt-[3456]|chatgpt|(?:^|[^a-z0-9])auto(?:$|[^a-z0-9])|(?:^|[^a-z0-9])research(?:$|[^a-z0-9])|embed|whisper|(?:^|[^a-z0-9])tts(?:$|[^a-z0-9]))/i;
const IMAGE_MODEL_PATTERN =
  /(gpt-image|imagen|dall-e|flux|\bsd(?:xl|\d|\b)|midjourney|ideogram|recraft|nano[\s_-]?banana|paint|draw|image)/i;
const IMAGE_EXCLUDE_PATTERN =
  /((?:^|[^a-z0-9])auto(?:$|[^a-z0-9])|(?:^|[^a-z0-9])research(?:$|[^a-z0-9])|gpt-[3456](?!.*image)|chatgpt|veo|sora|kling|runway|omni|video|embed|whisper|(?:^|[^a-z0-9])tts(?:$|[^a-z0-9]))/i;

export interface ModelFilterOptions {
  includePatterns?: string[] | string | null;
  excludePatterns?: string[] | string | null;
}

/**
 * 解析渠道级白名单/黑名单关键词（支持数组或逗号/中文逗号/换行分隔字符串，不区分大小写）
 */
export function parseModelFilterPatterns(raw?: string[] | string | null): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(/[,，\r\n]+/);
  return Array.from(
    new Set(
      list
        .map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : ''))
        .filter((item) => item.length > 0)
    )
  );
}

/**
 * 推断模型所属计费类型（image / video），供 both 混合渠道自动同步精准归类
 */
export function classifyModelUnitType(
  modelId: string,
  channelType: 'image' | 'video' | 'both'
): 'image' | 'video' {
  if (channelType === 'image') return 'image';
  if (channelType === 'video') return 'video';
  const id = modelId.trim();
  const isVideo = VIDEO_MODEL_PATTERN.test(id) && !VIDEO_EXCLUDE_PATTERN.test(id);
  if (isVideo) return 'video';
  const isImage = IMAGE_MODEL_PATTERN.test(id) && !IMAGE_EXCLUDE_PATTERN.test(id);
  if (isImage) return 'image';
  return VIDEO_MODEL_PATTERN.test(id) ? 'video' : 'image';
}

/**
 * 按渠道类型与可选自定义白名单/黑名单智能过滤上游模型列表：
 * - `video` 渠道正式纳入 `omni` 等视频模型，自动剔除生图及聊天/音频模型（如 Nano Banana、gpt-image、auto、research、gpt-5/6、chatgpt 等）；
 * - `image` 渠道仅保留生图模型，自动剔除对话与视频模型；
 * - 若配置了 `includePatterns`（非空），仅保留命中任一白名单子串的模型；
 * - 若配置了 `excludePatterns`，命中任一黑名单子串则强制剔除。
 */
export function filterModelsByChannelType(
  models: string[],
  channelType: 'image' | 'video' | 'both',
  options?: ModelFilterOptions
): string[] {
  const includePatterns = parseModelFilterPatterns(options?.includePatterns);
  const excludePatterns = parseModelFilterPatterns(options?.excludePatterns);
  const seen = new Set<string>();
  const filtered: string[] = [];

  for (const raw of models) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    const lower = id.toLowerCase();

    if (excludePatterns.length > 0 && excludePatterns.some((pat) => lower.includes(pat))) {
      continue;
    }

    let keep: boolean;
    if (includePatterns.length > 0) {
      keep = includePatterns.some((pat) => lower.includes(pat));
    } else {
      const isVideo = VIDEO_MODEL_PATTERN.test(id) && !VIDEO_EXCLUDE_PATTERN.test(id);
      const isImage = IMAGE_MODEL_PATTERN.test(id) && !IMAGE_EXCLUDE_PATTERN.test(id);
      keep =
        channelType === 'image'
          ? isImage
          : channelType === 'video'
            ? isVideo
            : isImage || isVideo;
    }

    if (keep) {
      seen.add(id);
      filtered.push(id);
    }
  }
  return filtered;
}

/**
 * 纯白名单点/数组路径安全提取器（绝不使用 eval / new Function）。
 * 支持形式如：`data[0].url`、`data.*.url`、`data[*].url`、`data[].url`、`data.images[]`。
 */
export function extractByPath(root: unknown, pathExpr: string | undefined): unknown[] {
  if (!pathExpr || typeof pathExpr !== 'string') return [];
  const trimmed = pathExpr.trim();
  if (!trimmed || trimmed.length > 200) return [];

  const tokens: string[] = [];
  const rawSegments = trimmed.split('.');
  for (const seg of rawSegments) {
    if (!seg) continue;
    const bracketRe = /([^[\]]+)|\[(\d+|\*|)\]/g;
    let m: RegExpExecArray | null;
    while ((m = bracketRe.exec(seg)) !== null) {
      const tok = m[1] !== undefined ? m[1] : m[2] === '' ? '*' : m[2];
      if (!tok || FORBIDDEN_PATH_KEYS.has(tok)) return [];
      tokens.push(tok);
    }
  }
  if (tokens.length === 0 || tokens.length > 20) return [];

  let current: unknown[] = [root];
  for (const tok of tokens) {
    const next: unknown[] = [];
    for (const node of current) {
      if (node === null || node === undefined) continue;
      if (tok === '*') {
        if (Array.isArray(node)) {
          for (const item of node) next.push(item);
        }
      } else if (/^\d+$/.test(tok)) {
        const idx = Number(tok);
        if (Array.isArray(node) && idx >= 0 && idx < node.length) {
          next.push(node[idx]);
        }
      } else if (typeof node === 'object' && !Array.isArray(node)) {
        const rec = node as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(rec, tok)) {
          next.push(rec[tok]);
        }
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}

export function extractFirstString(root: unknown, pathExpr: string | undefined): string | null {
  const vals = extractByPath(root, pathExpr);
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
}

export function extractStrings(root: unknown, pathExpr: string | undefined): string[] {
  const vals = extractByPath(root, pathExpr);
  const out: string[] = [];
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  return out;
}

/**
 * OpenAI 兼容协议智能端点解析器：
 * - `connectivity`: 自动推导出 `<base>/models`（无 `/v1` 则补 `/v1/models`），即使填了完整 `/images/generations` 也能准确派生；
 * - `image`: 若 `base_url` 为基础地址（如 `https://host` 或 `https://host/v1`）自动补全 `/images/generations`（无 `/v1` 则补 `/v1/images/generations`），已填完整子路径则原样保留；
 * - `video`: 同理基础地址自动补全 `/videos/generations`（或 `/v1/videos/generations`），已填完整路径则原样保留；
 * - 非 `openai_compatible` 协议原样返回 `base_url`。
 */
export function resolveChannelEndpoint(
  channel: Pick<UpstreamChannelRow, 'protocol' | 'base_url'>,
  mode: 'connectivity' | 'image' | 'video'
): string {
  const raw = channel.base_url.trim().replace(/\/+$/, '');
  if (channel.protocol !== 'openai_compatible') {
    return raw;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }

  const origin = parsed.origin;
  const pathname = parsed.pathname.replace(/\/+$/, '');

  if (mode === 'connectivity') {
    // 剥离尾部常见推理子路径，推导 `/models` 端点
    const stripped = pathname.replace(
      /\/(images\/(generations|edits|variations)|videos\/generations|videos|chat\/completions|completions|models)$/i,
      ''
    );
    if (/\/v\d+(?:beta)?$/i.test(stripped)) {
      return `${origin}${stripped}/models`;
    }
    if (!stripped) {
      return `${origin}/v1/models`;
    }
    return `${origin}${stripped}/v1/models`;
  }

  if (mode === 'image') {
    if (/\/(images\/|chat\/|generations$|edits$|variations$)/i.test(pathname)) {
      return raw;
    }
    if (/\/v\d+(?:beta)?$/i.test(pathname)) {
      return `${origin}${pathname}/images/generations`;
    }
    return `${origin}${pathname}/v1/images/generations`;
  }

  // mode === 'video'：若已填完整 `/videos`、`/videos/generations`、`/tasks` 等则原样保留，基础地址默认先拼 `/videos/generations`
  if (/\/(videos?(?:\/|$)|generations$|tasks(?:\/|$)|chat\/)/i.test(pathname)) {
    return raw;
  }
  if (/\/v\d+(?:beta)?$/i.test(pathname)) {
    return `${origin}${pathname}/videos/generations`;
  }
  return `${origin}${pathname}/v1/videos/generations`;
}

/**
 * OpenAI 兼容视频端点 404/405 自动回退推导：
 * 当主提交地址为 `<v1Base>/videos/generations` 时，返回标准 OpenAI Videos API 端点 `<v1Base>/videos`。
 */
function resolveOpenAiVideosFallbackUrl(
  channel: Pick<UpstreamChannelRow, 'protocol' | 'base_url'>,
  primaryUrl: string
): string | null {
  if (channel.protocol !== 'openai_compatible') return null;
  const trimmedPrimary = primaryUrl.trim().replace(/\/+$/, '');
  if (!/\/videos\/generations$/i.test(trimmedPrimary)) {
    return null;
  }
  return trimmedPrimary.replace(/\/videos\/generations$/i, '/videos');
}

/**
 * OpenAI 兼容图像多图垫图端点推导：
 * 将 `<v1Base>/images/generations`（或 `/images/variations`）映射至标准 multipart `<v1Base>/images/edits`。
 */
function resolveOpenAiImagesEditsUrl(
  channel: Pick<UpstreamChannelRow, 'protocol' | 'base_url'>,
  primaryUrl: string
): string | null {
  if (channel.protocol !== 'openai_compatible') return null;
  const trimmedPrimary = primaryUrl.trim().replace(/\/+$/, '');
  if (/\/images\/edits$/i.test(trimmedPrimary)) {
    return trimmedPrimary;
  }
  if (/\/images\/generations$/i.test(trimmedPrimary)) {
    return trimmedPrimary.replace(/\/images\/generations$/i, '/images/edits');
  }
  if (/\/images\/variations$/i.test(trimmedPrimary)) {
    return trimmedPrimary.replace(/\/images\/variations$/i, '/images/edits');
  }
  return null;
}

interface DecodedReferenceImage {
  buf: Buffer;
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  ext: '.png' | '.jpg' | '.webp';
}

function decodeReferenceImageDataUrl(raw: string): DecodedReferenceImage | null {
  const trimmed = raw.trim();
  const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\r\n\s]+)$/i.exec(trimmed);
  if (!m) return null;
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (buf.length === 0 || buf.length > 15 * 1024 * 1024) return null;
  const isJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp =
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP';
  const isPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (isJpg) return { buf, mime: 'image/jpeg', ext: '.jpg' };
  if (isWebp) return { buf, mime: 'image/webp', ext: '.webp' };
  if (isPng) return { buf, mime: 'image/png', ext: '.png' };
  const declared = m[1].toLowerCase();
  if (declared === 'image/jpeg' || declared === 'image/jpg') {
    return { buf, mime: 'image/jpeg', ext: '.jpg' };
  }
  if (declared === 'image/webp') {
    return { buf, mime: 'image/webp', ext: '.webp' };
  }
  return { buf, mime: 'image/png', ext: '.png' };
}

function buildMultipartHeaders(jsonHeaders: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(jsonHeaders)) {
    if (k.toLowerCase() === 'content-type') continue;
    out[k] = v;
  }
  return out;
}

async function probeImageDimensions(
  buf: Buffer,
  fallbackWidth: number,
  fallbackHeight: number
): Promise<{ width: number; height: number }> {
  try {
    const meta = await sharp(buf).metadata();
    if (
      typeof meta.width === 'number' &&
      meta.width > 0 &&
      typeof meta.height === 'number' &&
      meta.height > 0
    ) {
      return { width: meta.width, height: meta.height };
    }
  } catch {
    // 无法探测尺寸时回退预期尺寸
  }
  return { width: fallbackWidth, height: fallbackHeight };
}

export interface TemplateVariables {
  model: string;
  prompt: string;
  negative_prompt: string;
  n: number;
  size: string;
  width: number;
  height: number;
  duration_seconds: number;
  seconds?: string;
  resolution: string;
  fps: number;
  style: string;
  aspect_ratio?: string;
  aspect?: string;
  seed?: number;
  camera_motion?: string;
  shot_framing?: string;
  with_audio?: boolean;
  generate_audio?: boolean;
  first_frame_image?: string;
  last_frame_image?: string;
  image_url?: string;
  image?: string;
  first_frame_data_url?: string;
  last_frame_data_url?: string;
  reference_images?: string[];
  images?: string[];
  reference_image_data_urls?: string[];
  reference_image_descriptions?: string[];
}

const NUMERIC_VARS = new Set(['n', 'width', 'height', 'duration_seconds', 'fps', 'seed']);
const BOOLEAN_VARS = new Set(['with_audio', 'generate_audio']);
const OMIT_TEMPLATE_KEY = Symbol('OMIT_TEMPLATE_KEY');

function isEmptyTemplateValue(val: unknown): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string') return val.trim() === '';
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === 'number') return !Number.isFinite(val);
  return false;
}

function renderTemplateValueInternal(tpl: unknown, vars: TemplateVariables): unknown {
  if (typeof tpl === 'string') {
    const exactMatch = /^\{\{([a-z_]+)\}\}$/.exec(tpl.trim());
    if (exactMatch) {
      const key = exactMatch[1] as keyof TemplateVariables;
      if (!(key in vars)) {
        return OMIT_TEMPLATE_KEY;
      }
      const raw = vars[key];
      if (isEmptyTemplateValue(raw)) {
        return OMIT_TEMPLATE_KEY;
      }
      if (NUMERIC_VARS.has(key)) {
        const num = Number(raw);
        return Number.isFinite(num) ? num : OMIT_TEMPLATE_KEY;
      }
      if (BOOLEAN_VARS.has(key)) {
        return Boolean(raw);
      }
      if (Array.isArray(raw)) {
        return [...raw];
      }
      return String(raw);
    }
    return tpl.replace(/\{\{([a-z_]+)\}\}/g, (_all, key: string) => {
      if (key in vars) {
        const raw = vars[key as keyof TemplateVariables];
        if (raw === undefined || raw === null) return '';
        if (Array.isArray(raw)) return raw.join(', ');
        return String(raw);
      }
      return '';
    });
  }
  if (Array.isArray(tpl)) {
    const out: unknown[] = [];
    for (const item of tpl) {
      const rendered = renderTemplateValueInternal(item, vars);
      if (rendered !== OMIT_TEMPLATE_KEY) {
        out.push(rendered);
      }
    }
    return out;
  }
  if (tpl && typeof tpl === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tpl as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      const rendered = renderTemplateValueInternal(v, vars);
      if (rendered === OMIT_TEMPLATE_KEY) continue;
      out[k] = rendered;
    }
    return out;
  }
  return tpl;
}

export function renderTemplateValue(tpl: unknown, vars: TemplateVariables): unknown {
  const rendered = renderTemplateValueInternal(tpl, vars);
  return rendered === OMIT_TEMPLATE_KEY ? undefined : rendered;
}

export interface FlowPromptNativeSupport {
  cameraMotion?: boolean;
  shotFraming?: boolean;
  aspectRatio?: boolean;
  referenceImages?: boolean;
  firstFrame?: boolean;
  lastFrame?: boolean;
  seed?: boolean;
  withAudio?: boolean;
}

export interface FlowEffectivePromptOptions {
  cameraMotion?: string;
  shotFraming?: string;
  aspectRatio?: string;
  referenceImageDescriptions?: string[];
  hasFirstFrame?: boolean;
  hasLastFrame?: boolean;
  hasReferenceImages?: boolean;
  seed?: number;
  withAudio?: boolean;
  nativeSupport?: FlowPromptNativeSupport;
}

export interface FlowEffectivePromptResult {
  effectivePrompt: string;
  degradedFields: string[];
}

const CAMERA_MOTION_DIRECTIVES: Record<string, string> = {
  static: 'static locked-off tripod camera shot',
  static_locked: 'locked-off static tripod composition letting internal motion take center stage',
  locked: 'static locked-off tripod camera shot',
  dolly_in: 'smooth slow dolly-in camera movement toward the subject',
  push_in: 'smooth slow dolly-in camera movement toward the subject',
  dolly_out: 'smooth dolly-out camera pull-back revealing the environment',
  pull_out: 'smooth dolly-out camera pull-back revealing the environment',
  pull_back: 'smooth dolly-out camera pull-back revealing the environment',
  pan_left: 'smooth horizontal camera pan to the left',
  pan_right: 'smooth horizontal camera pan to the right',
  tilt_up: 'smooth vertical camera tilt upward',
  tilt_down: 'smooth vertical camera tilt downward',
  orbit: 'cinematic orbiting arc camera movement around the subject',
  orbit_left: 'cinematic orbiting arc camera movement to the left around the subject',
  arc_left: 'cinematic orbiting arc camera movement to the left around the subject',
  orbit_right: 'cinematic orbiting arc camera movement to the right around the subject',
  arc_right: 'cinematic orbiting arc camera movement to the right around the subject',
  crane_up: 'sweeping crane shot rising upward',
  pedestal_up: 'sweeping pedestal camera rise upward',
  jib_up: 'sweeping jib camera movement rising upward',
  crane_down: 'sweeping crane shot descending downward',
  pedestal_down: 'sweeping pedestal camera move downward',
  jib_down: 'sweeping jib camera movement descending downward',
  tracking: 'smooth lateral tracking camera shot following the subject',
  tracking_follow: 'fluid gimbal tracking shot following the moving subject in parallel',
  follow: 'smooth tracking camera shot following the subject',
  truck_left: 'smooth lateral truck-left camera movement',
  truck_right: 'smooth lateral truck-right camera movement',
  zoom_in: 'gradual cinematic lens zoom in',
  zoom_out: 'gradual cinematic lens zoom out',
  handheld: 'natural subtle handheld cinematic camera movement',
  handheld_cinema: 'subtle organic handheld cinema camera movement with documentary intimacy',
  fpv: 'dynamic sweeping FPV aerial camera movement',
  drone: 'sweeping cinematic aerial drone camera movement',
  aerial: 'sweeping cinematic aerial camera movement',
};

const SHOT_FRAMING_DIRECTIVES: Record<string, string> = {
  extreme_wide: 'extreme wide establishing shot',
  establishing: 'extreme wide establishing shot',
  wide: 'wide cinematic shot',
  wide_shot: 'wide cinematic shot',
  full_shot: 'full-body wide cinematic shot',
  medium_wide: 'medium wide shot framing',
  medium: 'medium shot framing',
  medium_shot: 'medium shot framing',
  medium_close: 'medium close-up shot',
  medium_close_up: 'medium close-up shot',
  mcu: 'medium close-up shot',
  close_up: 'intimate close-up shot with shallow depth of field',
  closeup: 'intimate close-up shot with shallow depth of field',
  extreme_close_up: 'extreme close-up macro detail shot',
  ecu: 'extreme close-up macro detail shot',
  macro: 'extreme close-up macro detail shot',
  macro_detail: 'ultra-crisp commercial macro lens shot revealing microscopic surface detail',
  over_the_shoulder: 'over-the-shoulder cinematic framing',
  over_shoulder: 'over-the-shoulder cinematic framing',
  ots: 'over-the-shoulder cinematic framing',
  low_angle: 'dramatic low-angle framing looking upward',
  high_angle: 'elevated high-angle framing looking downward',
  birds_eye: 'overhead bird-eye top-down framing',
  top_down: 'overhead top-down framing',
  dutch_angle: 'dynamic tilted Dutch angle framing',
};

function normalizePresetKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function promptContainsDirective(promptLower: string, raw: string, directive: string): boolean {
  const rawLower = raw.trim().toLowerCase();
  if (!rawLower) return true;
  if (promptLower.includes(rawLower)) return true;
  const spaced = rawLower.replace(/[_-]+/g, ' ');
  if (spaced.length >= 4 && promptLower.includes(spaced)) return true;
  if (directive && promptLower.includes(directive.toLowerCase())) return true;
  return false;
}

/**
 * 构造电影级 Flow 增强提示词，并将当前通道未原生透传的高级控制字段记录到 degradedFields 中。
 */
export function buildFlowEffectivePrompt(
  prompt: string,
  options: FlowEffectivePromptOptions = {}
): FlowEffectivePromptResult {
  const native = options.nativeSupport ?? {};
  const degradedSet = new Set<string>();
  const directives: string[] = [];
  const promptLower = prompt.toLowerCase();

  const cameraMotion = options.cameraMotion?.trim();
  if (cameraMotion) {
    const key = normalizePresetKey(cameraMotion);
    const directive = CAMERA_MOTION_DIRECTIVES[key] ?? `camera motion: ${cameraMotion}`;
    if (!native.cameraMotion) {
      degradedSet.add('camera_motion');
      if (!promptContainsDirective(promptLower, cameraMotion, directive)) {
        directives.push(directive);
      }
    }
  }

  const shotFraming = options.shotFraming?.trim();
  if (shotFraming) {
    const key = normalizePresetKey(shotFraming);
    const directive = SHOT_FRAMING_DIRECTIVES[key] ?? `shot framing: ${shotFraming}`;
    if (!native.shotFraming) {
      degradedSet.add('shot_framing');
      if (!promptContainsDirective(promptLower, shotFraming, directive)) {
        directives.push(directive);
      }
    }
  }

  const cleanedRefDescs = (options.referenceImageDescriptions ?? [])
    .map((d) => (typeof d === 'string' ? d.trim() : ''))
    .filter((d) => d.length > 0);
  const hasAnyRefIntent = Boolean(options.hasReferenceImages) || cleanedRefDescs.length > 0;
  if (hasAnyRefIntent && !native.referenceImages) {
    degradedSet.add('reference_images');
    const missingDescs = cleanedRefDescs.filter((d) => !promptLower.includes(d.toLowerCase()));
    if (missingDescs.length > 0) {
      directives.push(`visual consistency references: ${missingDescs.join('; ')}`);
    }
  }

  if (options.hasFirstFrame && !native.firstFrame) {
    degradedSet.add('first_frame_image');
  }
  if (options.hasLastFrame && !native.lastFrame) {
    degradedSet.add('last_frame_image');
  }
  if (typeof options.seed === 'number' && Number.isFinite(options.seed) && !native.seed) {
    degradedSet.add('seed');
  }
  if (options.aspectRatio && options.aspectRatio.trim() && !native.aspectRatio) {
    degradedSet.add('aspect_ratio');
  }
  if (typeof options.withAudio === 'boolean' && !native.withAudio) {
    degradedSet.add('with_audio');
  }

  if (directives.length === 0) {
    return {
      effectivePrompt: prompt,
      degradedFields: Array.from(degradedSet),
    };
  }

  const base = prompt.trimEnd();
  const needsSep = base.length > 0 && !/[.!?。！？\n]$/.test(base);
  const effectivePrompt =
    base.length > 0 ? `${base}${needsSep ? '. ' : ' '}${directives.join('; ')}.` : `${directives.join('; ')}.`;

  return {
    effectivePrompt,
    degradedFields: Array.from(degradedSet),
  };
}

function collectTemplatePlaceholders(tpl: unknown, out = new Set<string>()): Set<string> {
  if (typeof tpl === 'string') {
    const re = /\{\{([a-z_]+)\}\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(tpl)) !== null) {
      out.add(m[1]);
    }
    return out;
  }
  if (Array.isArray(tpl)) {
    for (const item of tpl) collectTemplatePlaceholders(item, out);
    return out;
  }
  if (tpl && typeof tpl === 'object') {
    for (const [k, v] of Object.entries(tpl as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      collectTemplatePlaceholders(v, out);
    }
  }
  return out;
}

export function getProtocolDefaults(
  protocol: UpstreamChannelRow['protocol'],
  unitType: 'image' | 'video'
): { requestTemplate: Record<string, unknown>; responseMapping: ResponseMappingConfig } {
  if (protocol === 'kling_async') {
    return {
      requestTemplate: {
        model_name: '{{model}}',
        prompt: '{{prompt}}',
        negative_prompt: '{{negative_prompt}}',
        duration: '{{duration_seconds}}',
        aspect_ratio: '{{aspect_ratio}}',
        mode: 'std',
      },
      responseMapping: {
        taskIdPath: 'data.task_id',
        pollUrlTemplate: '{{base_url}}/{{task_id}}',
        pollStatusPath: 'data.task_status',
        pollDoneValues: ['succeed', 'succeeded', 'completed', 'done'],
        pollFailValues: ['failed', 'error', 'cancelled'],
        pollVideoUrlPath: 'data.task_result.videos[0].url',
        pollProgressPath: 'data.progress',
      },
    };
  }

  if (protocol === 'runway_async') {
    return {
      requestTemplate: {
        model: '{{model}}',
        promptText: '{{prompt}}',
        duration: '{{duration_seconds}}',
        ratio: '1280:720',
      },
      responseMapping: {
        taskIdPath: 'id',
        pollUrlTemplate: '{{base_url}}/{{task_id}}',
        pollStatusPath: 'status',
        pollDoneValues: ['SUCCEEDED', 'succeeded', 'completed'],
        pollFailValues: ['FAILED', 'failed', 'CANCELLED'],
        pollVideoUrlPath: 'output[0]',
        pollProgressPath: 'progress',
      },
    };
  }

  if (protocol === 'openai_compatible') {
    if (unitType === 'image') {
      // 不硬编码 response_format，兼容 gpt-image-1/gpt-image-2/dall-e-3 及各中转网关（后端同时支持 b64_json 与 url 提取）
      return {
        requestTemplate: {
          model: '{{model}}',
          prompt: '{{prompt}}',
          n: '{{n}}',
          size: '{{size}}',
        },
        responseMapping: {
          imageUrlsPath: 'data.*.url',
          imageB64Path: 'data.*.b64_json',
        },
      };
    }
    return {
      requestTemplate: {
        model: '{{model}}',
        prompt: '{{prompt}}',
        duration_seconds: '{{duration_seconds}}',
        seconds: '{{seconds}}',
        resolution: '{{resolution}}',
        size: '{{size}}',
      },
      responseMapping: {
        taskIdPath: 'id',
        pollUrlTemplate: '{{base_url}}/{{task_id}}',
        pollStatusPath: 'status',
        pollDoneValues: ['succeeded', 'completed', 'succeed', 'done', 'finished'],
        pollFailValues: ['failed', 'error', 'cancelled', 'canceled'],
        pollVideoUrlPath: 'video_url',
        pollProgressPath: 'progress',
      },
    };
  }

  // custom_json
  return unitType === 'image'
    ? {
        requestTemplate: {
          model: '{{model}}',
          prompt: '{{prompt}}',
          negative_prompt: '{{negative_prompt}}',
          n: '{{n}}',
          size: '{{size}}',
          resolution: '{{resolution}}',
        },
        responseMapping: {
          imageUrlsPath: 'data.*.url',
          imageB64Path: 'data.*.b64_json',
        },
      }
    : {
        requestTemplate: {
          model: '{{model}}',
          prompt: '{{prompt}}',
          negative_prompt: '{{negative_prompt}}',
          duration_seconds: '{{duration_seconds}}',
          resolution: '{{resolution}}',
          fps: '{{fps}}',
        },
        responseMapping: {
          taskIdPath: 'task_id',
          pollUrlTemplate: '{{base_url}}/{{task_id}}',
          pollStatusPath: 'status',
          pollDoneValues: ['succeeded', 'completed'],
          pollFailValues: ['failed', 'error'],
          pollVideoUrlPath: 'video_url',
          pollProgressPath: 'progress',
        },
      };
}

function parseResolutionDims(resolution: string): { width: number; height: number } {
  const m = /^(\d+)x(\d+)$/.exec(resolution);
  if (m) return { width: Number(m[1]), height: Number(m[2]) };
  if (resolution === '4K') return { width: 3840, height: 2160 };
  if (resolution === '1080p') return { width: 1920, height: 1080 };
  if (resolution === '360p') return { width: 640, height: 360 };
  return { width: 1280, height: 720 };
}

function resolveImageSizeForAspectRatio(
  resolution: string,
  aspectRatio?: string,
  protocol?: UpstreamChannelRow['protocol']
): { size: string; width: number; height: number } {
  const baseDims = parseResolutionDims(resolution);
  const ratio = aspectRatio?.trim();
  if (!ratio) {
    return { size: resolution, width: baseDims.width, height: baseDims.height };
  }
  // 若请求本身已是显式非正方形 WxH，则尊重调用方传入的分辨率
  if (/^\d+x\d+$/.test(resolution) && baseDims.width !== baseDims.height) {
    return { size: resolution, width: baseDims.width, height: baseDims.height };
  }
  if (ratio === '1:1') {
    return { size: resolution, width: baseDims.width, height: baseDims.height };
  }
  if (protocol === 'openai_compatible') {
    if (ratio === '16:9' || ratio === '4:3') {
      return { size: '1536x1024', width: 1536, height: 1024 };
    }
    if (ratio === '9:16' || ratio === '3:4') {
      return { size: '1024x1536', width: 1024, height: 1536 };
    }
    return { size: resolution, width: baseDims.width, height: baseDims.height };
  }
  if (ratio === '16:9') return { size: '1536x864', width: 1536, height: 864 };
  if (ratio === '9:16') return { size: '864x1536', width: 864, height: 1536 };
  if (ratio === '4:3') return { size: '1280x960', width: 1280, height: 960 };
  if (ratio === '3:4') return { size: '960x1280', width: 960, height: 1280 };
  return { size: resolution, width: baseDims.width, height: baseDims.height };
}

function resolveVideoDimsForAspectRatio(
  resolution: string,
  aspectRatio?: string
): { width: number; height: number } {
  const ratio = aspectRatio?.trim();
  if (!ratio || ratio === '16:9') {
    return parseResolutionDims(resolution);
  }
  if (/^\d+x\d+$/.test(resolution)) {
    return parseResolutionDims(resolution);
  }
  const tier =
    resolution === '4K'
      ? '4K'
      : resolution === '1080p'
        ? '1080p'
        : resolution === '360p'
          ? '360p'
          : '720p';
  if (ratio === '9:16') {
    if (tier === '4K') return { width: 2160, height: 3840 };
    if (tier === '1080p') return { width: 1080, height: 1920 };
    if (tier === '360p') return { width: 360, height: 640 };
    return { width: 720, height: 1280 };
  }
  if (ratio === '1:1') {
    if (tier === '4K') return { width: 2048, height: 2048 };
    if (tier === '1080p') return { width: 1080, height: 1080 };
    if (tier === '360p') return { width: 360, height: 360 };
    return { width: 720, height: 720 };
  }
  if (ratio === '4:3') {
    if (tier === '4K') return { width: 2880, height: 2160 };
    if (tier === '1080p') return { width: 1440, height: 1080 };
    if (tier === '360p') return { width: 480, height: 360 };
    return { width: 960, height: 720 };
  }
  if (ratio === '3:4') {
    if (tier === '4K') return { width: 2160, height: 2880 };
    if (tier === '1080p') return { width: 1080, height: 1440 };
    if (tier === '360p') return { width: 360, height: 480 };
    return { width: 720, height: 960 };
  }
  return parseResolutionDims(resolution);
}

const PNG_META_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function pngMetaCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_META_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 向有效 PNG 的 IEND 之前插入标准 tEXt 元数据块（保持 PNG 100% 规范兼容）
 */
function injectPngTextMetadata(pngBuf: Buffer, keyword: string, text: string): Buffer {
  if (
    pngBuf.length < 24 ||
    pngBuf[0] !== 0x89 ||
    pngBuf[1] !== 0x50 ||
    pngBuf[2] !== 0x4e ||
    pngBuf[3] !== 0x47
  ) {
    return pngBuf;
  }
  const iendStart = pngBuf.length - 12;
  if (pngBuf.subarray(iendStart + 4, iendStart + 8).toString('ascii') !== 'IEND') {
    return pngBuf;
  }
  const keyBuf = Buffer.from(keyword.replace(/[^\x20-\x7e]/g, '').slice(0, 79), 'latin1');
  const textBuf = Buffer.from(text, 'utf8');
  const payload = Buffer.concat([keyBuf, Buffer.from([0]), textBuf]);
  const typeBuf = Buffer.from('tEXt', 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngMetaCrc32(Buffer.concat([typeBuf, payload])), 0);
  const chunk = Buffer.concat([lenBuf, typeBuf, payload, crcBuf]);
  return Buffer.concat([pngBuf.subarray(0, iendStart), chunk, pngBuf.subarray(iendStart)]);
}

/**
 * 向有效 MP4 尾部（mdat 之后）追加标准 ISO BMFF `free` 元数据块，绝不影响 moov/stco 偏移
 */
function appendMp4MetadataFreeBox(mp4Buf: Buffer, metadataJson: string): Buffer {
  if (mp4Buf.length < 16 || mp4Buf.subarray(4, 8).toString('ascii') !== 'ftyp') {
    return mp4Buf;
  }
  const payload = Buffer.from(`PrismForgeFlow:${metadataJson}`, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write('free', 4, 4, 'ascii');
  return Buffer.concat([mp4Buf, header, payload]);
}

function buildBuiltinFlowMetadata(req: {
  aspectRatio?: string;
  cameraMotion?: string;
  shotFraming?: string;
  seed?: number;
}): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  if (req.aspectRatio && req.aspectRatio.trim()) meta.aspectRatio = req.aspectRatio.trim();
  if (req.cameraMotion && req.cameraMotion.trim()) meta.cameraMotion = req.cameraMotion.trim();
  if (req.shotFraming && req.shotFraming.trim()) meta.shotFraming = req.shotFraming.trim();
  if (typeof req.seed === 'number' && Number.isFinite(req.seed)) meta.seed = Math.trunc(req.seed);
  return Object.keys(meta).length > 0 ? meta : null;
}

function buildBuiltinRenderPrompt(
  effectivePrompt: string,
  req: { aspectRatio?: string; cameraMotion?: string; shotFraming?: string; seed?: number }
): string {
  const tags: string[] = [];
  if (req.aspectRatio && req.aspectRatio.trim()) tags.push(`ar=${req.aspectRatio.trim()}`);
  if (typeof req.seed === 'number' && Number.isFinite(req.seed)) tags.push(`seed=${Math.trunc(req.seed)}`);
  if (tags.length === 0) return effectivePrompt;
  return `${effectivePrompt} [${tags.join(' ')}]`;
}

function buildChannelHeaders(channel: UpstreamChannelRow, config: AppConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'PrismForge-AI/2.0',
  };
  try {
    const custom = JSON.parse(channel.default_headers_json || '{}') as Record<string, unknown>;
    for (const [k, v] of Object.entries(custom)) {
      if (typeof v !== 'string') continue;
      if (!/^[A-Za-z0-9-]+$/.test(k)) continue;
      if (FORBIDDEN_HEADER_NAMES.has(k.toLowerCase())) continue;
      headers[k] = v.slice(0, 512);
    }
  } catch {
    // ignore malformed default headers
  }

  if (channel.api_key_encrypted) {
    const plainKey = decryptSecret(channel.api_key_encrypted, config.appMasterKey);
    const authHeader = /^[A-Za-z0-9-]+$/.test(channel.auth_header) ? channel.auth_header : 'Authorization';
    headers[authHeader] = `${channel.auth_prefix}${plainKey}`;
  }
  return headers;
}

function cloneHeadersRecord(initHeaders: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  if (initHeaders instanceof Headers) {
    initHeaders.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(initHeaders)) {
    for (const [k, v] of initHeaders) out[k] = v;
    return out;
  }
  for (const [k, v] of Object.entries(initHeaders)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function stripCrossOriginAuthHeaders(headers: Record<string, string>, extraAuthHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  const extraLower = extraAuthHeader?.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_REDIRECT_HEADERS.has(lower) || (extraLower && lower === extraLower)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function describeNetworkError(err: unknown, timeoutMs?: number): string {
  if (err instanceof AppError) return err.message;
  if (!(err instanceof Error)) return '上游网络请求失败';

  if (err.name === 'AbortError' || err.name === 'TimeoutError') {
    const sec = timeoutMs ? `${Math.round(timeoutMs / 1000)}s` : '';
    return `上游请求超时${sec ? `（超过 ${sec}）` : ''}`;
  }

  const cause = (err as Error & { cause?: { code?: string; message?: string; name?: string } }).cause;
  const code = cause?.code || (err as Error & { code?: string }).code;

  if (code === 'ECONNREFUSED') return '目标上游端口拒绝连接 (ECONNREFUSED)';
  if (code === 'ENOTFOUND') return '上游域名 DNS 无法解析 (ENOTFOUND)';
  if (
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return `连接或等待上游响应超时 (${code})`;
  }
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    return `上游连接被对端重置 (${code})`;
  }
  if (code && /^(CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_)/.test(code)) {
    return `上游 TLS 证书校验失败 (${code})`;
  }

  const parts = [err.message];
  if (code) parts.push(`code=${code}`);
  if (cause?.message && cause.message !== err.message) parts.push(cause.message);
  return parts.join(' | ');
}

/**
 * SSRF 安全出站请求器：
 * - 使用 `redirect: 'manual'` 手动处理最多 3 跳 `301/302/303/307/308`；
 * - 每一跳目标 URL 必须再次通过 `validateOutboundUrl` 严格 SSRF 校验（任何跳往内网/回环/云元数据/非法协议立即抛出 `SSRF_BLOCKED`）；
 * - 跨 Origin 重定向自动剥离 `Authorization` / `Cookie` / `X-API-Key` 等敏感认证头防密钥泄露；
 * - 严格按 RFC 7231 处理重定向方法（307/308 保留方法与请求体，303 及 301/302 非 GET 切换为 GET）。
 */
export async function fetchWithSsrfGuard(
  url: string,
  init: RequestInit,
  timeoutMs = 120_000,
  transport?: UpstreamHttpTransport,
  extraAuthHeader?: string
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const doFetch = transport?.fetch ?? globalThis.fetch;

  let currentUrl = url;
  let currentMethod = (init.method || 'GET').toUpperCase();
  let currentHeaders = cloneHeadersRecord(init.headers);
  let currentBody = init.body;

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const check = transport?.validateUrl
        ? await transport.validateUrl(currentUrl)
        : await validateOutboundUrl(currentUrl, { requireDnsSuccess: true, allowPrivateHosts: true });
      if (!check.allowed || !check.normalizedUrl) {
        throw new AppError(400, 'SSRF_BLOCKED', check.reason || '上游服务地址被 SSRF 防护拦截');
      }

      const validatedUrl = check.normalizedUrl;
      const resp = await doFetch(validatedUrl, {
        ...init,
        method: currentMethod,
        headers: currentHeaders,
        body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (!REDIRECT_STATUSES.has(resp.status)) {
        return resp;
      }

      const location = resp.headers.get('location');
      if (!location) {
        return resp;
      }

      if (hop >= MAX_REDIRECT_HOPS) {
        throw new AppError(502, 'UPSTREAM_TOO_MANY_REDIRECTS', `上游重定向超过最大允许跳数（${MAX_REDIRECT_HOPS} 跳）`);
      }

      let nextUrlObj: URL;
      let prevUrlObj: URL;
      try {
        prevUrlObj = new URL(validatedUrl);
        nextUrlObj = new URL(location, validatedUrl);
      } catch {
        throw new AppError(400, 'SSRF_BLOCKED', '上游重定向 Location 地址格式无效');
      }

      // 跨 Origin 重定向时自动剥离敏感鉴权头
      if (nextUrlObj.origin !== prevUrlObj.origin) {
        currentHeaders = stripCrossOriginAuthHeaders(currentHeaders, extraAuthHeader);
      }

      // 307/308 保留原方法与请求体；303 或 301/302（原请求为 POST）切换为 GET
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
        for (const k of Object.keys(currentHeaders)) {
          if (k.toLowerCase() === 'content-type') delete currentHeaders[k];
        }
      }

      currentUrl = nextUrlObj.toString();
    }

    throw new AppError(502, 'UPSTREAM_TOO_MANY_REDIRECTS', `上游重定向超过最大允许跳数（${MAX_REDIRECT_HOPS} 跳）`);
  } finally {
    clearTimeout(timer);
  }
}

export function sanitizeSummaryText(raw: string, secretsToMask: string[]): string {
  let clean = raw.replace(/[\r\n\t]+/g, ' ').trim();
  for (const s of secretsToMask) {
    if (s && s.length >= 6) {
      clean = clean.split(s).join('[REDACTED]');
    }
  }
  clean = clean.replace(/https?:\/\/[^\s"'<>]+/gi, '[UPSTREAM_URL]');
  clean = clean.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  return clean.slice(0, 260);
}

export function detectImageExtension(buf: Buffer): '.png' | '.jpg' | '.webp' {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return '.png';
}

export function detectVideoExtension(buf: Buffer): '.mp4' | '.webm' {
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return '.webm';
  }
  return '.mp4';
}

export function cleanupOldAdminTests(mediaDir: string, maxAgeMs = 24 * 3600 * 1000): void {
  try {
    const root = path.join(mediaDir, '_admin_tests');
    if (!fs.existsSync(root)) return;
    const now = Date.now();
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^admtest_[a-f0-9]{16,32}$/.test(entry.name)) continue;
      const fullPath = path.join(root, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (now - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {
        // ignore individual cleanup errors
      }
    }
  } catch {
    // non-fatal
  }
}

function resolveChannelCandidates(db: DatabaseSync | undefined, model: ModelRow): UpstreamChannelRow[] {
  if (!db) return [];
  const list: UpstreamChannelRow[] = [];
  if (model.channel_id) {
    const primary = queryOne<UpstreamChannelRow>(
      db,
      'SELECT * FROM upstream_channels WHERE id = ? AND enabled = 1',
      model.channel_id
    );
    if (primary) list.push(primary);
  }
  if (model.fallback_channel_id && model.fallback_channel_id !== model.channel_id) {
    const fallback = queryOne<UpstreamChannelRow>(
      db,
      'SELECT * FROM upstream_channels WHERE id = ? AND enabled = 1',
      model.fallback_channel_id
    );
    if (fallback) list.push(fallback);
  }
  return list;
}

export function imageEditChannels(db: DatabaseSync, model: ModelRow): UpstreamChannelRow[] {
  return resolveChannelCandidates(db, model).filter(
    (ch) =>
      (ch.channel_type === 'image' || ch.channel_type === 'both') &&
      ch.protocol === 'openai_compatible' &&
      /\/images\/(generations|edits)\/?(?:\?|$)/i.test(resolveChannelEndpoint(ch, 'image'))
  );
}

function parseChannelTemplates(channel: UpstreamChannelRow, unitType: 'image' | 'video') {
  const defaults = getProtocolDefaults(channel.protocol, unitType);
  let customTpl: Record<string, unknown> = {};
  let customMap: ResponseMappingConfig = {};
  try {
    customTpl = JSON.parse(channel.request_template_json || '{}') as Record<string, unknown>;
  } catch {
    customTpl = {};
  }
  try {
    customMap = JSON.parse(channel.response_mapping_json || '{}') as ResponseMappingConfig;
  } catch {
    customMap = {};
  }
  return {
    requestTemplate: Object.keys(customTpl).length > 0 ? customTpl : defaults.requestTemplate,
    responseMapping: { ...defaults.responseMapping, ...customMap },
  };
}

function getChannelSecrets(channel: UpstreamChannelRow, config: AppConfig): string[] {
  if (!channel.api_key_encrypted) return [];
  try {
    const plain = decryptSecret(channel.api_key_encrypted, config.appMasterKey);
    return plain ? [plain] : [];
  } catch {
    return [];
  }
}

function extractSanitizedErrorFromObject(payload: unknown, secrets: string[]): string {
  const msg =
    extractFirstString(payload, 'error.message') ??
    extractFirstString(payload, 'error.detail') ??
    extractFirstString(payload, 'message') ??
    extractFirstString(payload, 'detail') ??
    extractFirstString(payload, 'msg') ??
    extractFirstString(payload, 'fail_reason') ??
    extractFirstString(payload, 'data.task_status_msg') ??
    extractFirstString(payload, 'error');
  return msg ? sanitizeSummaryText(msg, secrets) : '';
}

function extractSanitizedUpstreamError(rawText: string, secrets: string[]): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const extracted = extractSanitizedErrorFromObject(parsed, secrets);
    if (extracted) return extracted;
  } catch {
    // fallback to raw sanitized text
  }
  return sanitizeSummaryText(trimmed, secrets);
}

function isSameOriginUrl(urlA: string, urlB: string): boolean {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

/**
 * 构建媒体下载请求头：
 * - 若下载链接与渠道 `base_url` 同源（如 OpenAI `/v1/videos/{id}/content`），自动携带渠道鉴权头；
 * - 若为跨源地址（如第三方 R2/S3/OSS 签名下载链接），严禁携带渠道鉴权头，防止 API Key 外泄。
 */
function buildMediaDownloadHeaders(
  downloadUrl: string,
  channel: UpstreamChannelRow,
  channelHeaders: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {
    'User-Agent': 'PrismForge-AI/2.0',
  };
  if (!isSameOriginUrl(downloadUrl, channel.base_url)) {
    return out;
  }
  for (const [k, v] of Object.entries(channelHeaders)) {
    if (k.toLowerCase() === 'content-type') continue;
    out[k] = v;
  }
  return out;
}

/**
 * 误配生图模板自动纠偏（用于视频生成）+ OpenAI 兼容视频通道非空 Flow 参数透传：
 * - 当检测到视频请求体仍是生图模板（缺少 duration_seconds/seconds/duration/resolution/aspect_ratio/ratio），
 *   自动补充标准视频兼容字段（duration_seconds、seconds、resolution、size）并剔除视频端点不支持的 `n` / `response_format`；
 * - 对 openai_compatible 视频通道，仅对非空参数透传 aspect_ratio、generate_audio/with_audio、seed、
 *   camera_motion、first_frame_image/image_url、last_frame_image、reference_images。
 */
function normalizeVideoRequestBody(
  body: unknown,
  vars: TemplateVariables,
  isOpenAiVideosEndpoint = false,
  includeOpenAiFlowExtras = false
): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const rec: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  const secondsStr = vars.seconds ?? String(vars.duration_seconds);
  const hasVideoField =
    'duration_seconds' in rec ||
    'seconds' in rec ||
    'duration' in rec ||
    'resolution' in rec ||
    'aspect_ratio' in rec ||
    'ratio' in rec;

  if (!hasVideoField) {
    delete rec.n;
    delete rec.response_format;
    rec.duration_seconds = vars.duration_seconds;
    rec.seconds = secondsStr;
    rec.resolution = vars.resolution;
    if (!('size' in rec) || !rec.size) {
      rec.size = vars.size;
    }
  } else if (isOpenAiVideosEndpoint) {
    delete rec.n;
    if (!('seconds' in rec)) {
      rec.seconds = secondsStr;
    }
    if (!('size' in rec)) {
      rec.size = vars.size;
    }
  }

  if (includeOpenAiFlowExtras) {
    if (vars.aspect_ratio && vars.aspect_ratio.trim()) {
      const ar = vars.aspect_ratio.trim();
      if (!('aspect_ratio' in rec)) {
        rec.aspect_ratio = ar;
      }
      if (!('aspect' in rec)) {
        rec.aspect = ar;
      }
    }
    if (typeof vars.generate_audio === 'boolean' && !('generate_audio' in rec)) {
      rec.generate_audio = vars.generate_audio;
    }
    if (typeof vars.with_audio === 'boolean' && !('with_audio' in rec)) {
      rec.with_audio = vars.with_audio;
    }
    if (typeof vars.seed === 'number' && Number.isFinite(vars.seed) && !('seed' in rec)) {
      rec.seed = Math.trunc(vars.seed);
    }
    if (vars.camera_motion && vars.camera_motion.trim() && !('camera_motion' in rec)) {
      rec.camera_motion = vars.camera_motion.trim();
    }
    const firstFrame = vars.first_frame_image?.trim() || vars.first_frame_data_url?.trim();
    if (firstFrame) {
      if (!('first_frame_image' in rec)) {
        rec.first_frame_image = firstFrame;
      }
      if (!('image_url' in rec)) {
        rec.image_url = firstFrame;
      }
      if (!('image' in rec)) {
        rec.image = firstFrame;
      }
    }
    const lastFrame = vars.last_frame_image?.trim() || vars.last_frame_data_url?.trim();
    if (lastFrame && !('last_frame_image' in rec)) {
      rec.last_frame_image = lastFrame;
    }
    const refImages =
      vars.reference_images && vars.reference_images.length > 0
        ? vars.reference_images
        : vars.reference_image_data_urls;
    if (refImages && refImages.length > 0) {
      if (!('reference_images' in rec)) {
        rec.reference_images = [...refImages];
      }
      if (!('images' in rec)) {
        rec.images = [...refImages];
      }
    }
  }

  return rec;
}

function resolveMaybeRelativeHttpUrl(rawUrl: string, baseUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) {
    try {
      const resolved = new URL(trimmed, baseUrl).toString();
      if (/^https?:\/\//i.test(resolved)) return resolved;
    } catch {
      return null;
    }
  }
  return null;
}

export async function executeChannelImage(
  config: AppConfig,
  channel: UpstreamChannelRow,
  req: ImageInferenceRequest,
  transport?: UpstreamHttpTransport
): Promise<ChannelImageExecutionResult> {
  const dims = resolveImageSizeForAspectRatio(req.resolution, req.aspectRatio, channel.protocol);
  const { requestTemplate, responseMapping } = parseChannelTemplates(channel, 'image');
  const upstreamModel = req.model.upstream_model_id || req.model.upstream_model || req.model.id;
  const effectiveTimeout = req.timeoutMsOverride ?? channel.timeout_ms;
  const secrets = getChannelSecrets(channel, config);

  const tplPlaceholders = collectTemplatePlaceholders(requestTemplate);
  const isOpenAiCompat = channel.protocol === 'openai_compatible';
  const refUrls = req.referenceImageDataUrls?.filter((u) => typeof u === 'string' && u.trim().length > 0);
  const firstFrame = req.firstFrameDataUrl?.trim() || undefined;
  const lastFrame = req.lastFrameDataUrl?.trim() || undefined;

  const headers = buildChannelHeaders(channel, config);
  const endpointUrl = resolveChannelEndpoint(channel, 'image');
  let activeEndpointUrl = endpointUrl;
  let activeDims = { width: dims.width, height: dims.height };
  let resp: globalThis.Response | null = null;
  let consumedErrText: string | null = null;
  let degradedSet = new Set<string>();
  let fellBackFromEdits = false;

  // 收集 1..4 张待垫图参考图（优先 firstFrameDataUrl 与 referenceImageDataUrls 去重）
  const editSourceDataUrls: string[] = [];
  if (firstFrame) {
    editSourceDataUrls.push(firstFrame);
  }
  if (refUrls && refUrls.length > 0) {
    for (const u of refUrls) {
      if (!editSourceDataUrls.includes(u)) {
        editSourceDataUrls.push(u);
      }
    }
  }
  const decodedEditImages = editSourceDataUrls
    .slice(0, 4)
    .map((u) => decodeReferenceImageDataUrl(u))
    .filter((item): item is DecodedReferenceImage => item !== null);
  const editsUrl =
    isOpenAiCompat && decodedEditImages.length > 0 ? resolveOpenAiImagesEditsUrl(channel, endpointUrl) : null;

  // 真实多图图生图：OpenAI 兼容通道优先走标准 multipart/form-data `POST <v1Base>/images/edits`
  if (editsUrl) {
    const editsNativeSupport: FlowPromptNativeSupport = {
      aspectRatio: true,
      seed: false,
      cameraMotion: false,
      shotFraming: false,
      referenceImages: true,
      firstFrame: true,
      lastFrame: false,
      withAudio: true,
    };
    const editsPromptResult = buildFlowEffectivePrompt(req.prompt, {
      cameraMotion: req.cameraMotion,
      shotFraming: req.shotFraming,
      aspectRatio: req.aspectRatio,
      referenceImageDescriptions: req.referenceImageDescriptions,
      hasFirstFrame: Boolean(firstFrame),
      hasLastFrame: Boolean(lastFrame),
      hasReferenceImages: Boolean(refUrls && refUrls.length > 0),
      seed: req.seed,
      nativeSupport: editsNativeSupport,
    });
    const editsDegraded = new Set<string>(editsPromptResult.degradedFields);
    const multipartHeaders = buildMultipartHeaders(headers);

    const buildEditsFormData = (sizeVal?: string): FormData => {
      const fd = new FormData();
      for (let i = 0; i < decodedEditImages.length; i++) {
        const item = decodedEditImages[i];
        const blob = new Blob([new Uint8Array(item.buf)], { type: item.mime });
        fd.append('image', blob, `ref_${i + 1}${item.ext}`);
      }
      fd.append('model', upstreamModel);
      fd.append('prompt', editsPromptResult.effectivePrompt);
      if (sizeVal) {
        fd.append('size', sizeVal);
      }
      fd.append('n', String(req.count));
      return fd;
    };

    let editsResp = await fetchWithSsrfGuard(
      editsUrl,
      {
        method: 'POST',
        headers: multipartHeaders,
        body: buildEditsFormData(dims.size),
      },
      effectiveTimeout,
      transport,
      channel.auth_header
    );

    let editsErrText: string | null = null;
    if (editsResp.status === 400) {
      editsErrText = await editsResp.text().catch(() => '');
      if (/size|dimension|aspect|resolution/i.test(editsErrText)) {
        const fallbackSizes: Array<string | undefined> = [];
        if (dims.height > dims.width && dims.size !== '1024x1536') {
          fallbackSizes.push('1024x1536');
        } else if (dims.width > dims.height && dims.size !== '1536x1024') {
          fallbackSizes.push('1536x1024');
        }
        if (dims.size !== '1024x1024') {
          fallbackSizes.push('1024x1024');
        }
        fallbackSizes.push(undefined);

        for (const candidateSize of fallbackSizes) {
          if (candidateSize === '1024x1536') {
            activeDims = { width: 1024, height: 1536 };
          } else if (candidateSize === '1536x1024') {
            activeDims = { width: 1536, height: 1024 };
          } else if (candidateSize === '1024x1024') {
            activeDims = { width: 1024, height: 1024 };
            editsDegraded.add('aspect_ratio');
          } else {
            editsDegraded.add('aspect_ratio');
          }
          editsErrText = null;
          editsResp = await fetchWithSsrfGuard(
            editsUrl,
            {
              method: 'POST',
              headers: multipartHeaders,
              body: buildEditsFormData(candidateSize),
            },
            effectiveTimeout,
            transport,
            channel.auth_header
          );
          if (editsResp.status !== 400) {
            break;
          }
          const retryErr = await editsResp.text().catch(() => '');
          if (!/size|dimension|aspect|resolution/i.test(retryErr)) {
            editsErrText = retryErr;
            break;
          }
          editsErrText = retryErr;
        }
      }
    }

    if (editsResp.status === 404 || editsResp.status === 405) {
      // 上游未实现 /images/edits：平滑回落 JSON /images/generations，并由后续路径记录 reference_images 降级
      if (editsErrText === null) {
        await editsResp.text().catch(() => '');
      }
      fellBackFromEdits = true;
      activeDims = { width: dims.width, height: dims.height };
    } else {
      resp = editsResp;
      activeEndpointUrl = editsUrl;
      consumedErrText = editsErrText;
      degradedSet = editsDegraded;
    }
  }

  // 标准 JSON /images/generations 路径（无参考图，或非 openai_compatible，或 /images/edits 404/405 平滑回落）
  if (!resp) {
    const initialNativeSupport: FlowPromptNativeSupport = {
      aspectRatio: isOpenAiCompat || tplPlaceholders.has('aspect_ratio'),
      seed: tplPlaceholders.has('seed'),
      cameraMotion: tplPlaceholders.has('camera_motion'),
      shotFraming: tplPlaceholders.has('shot_framing'),
      referenceImages:
        !fellBackFromEdits &&
        (tplPlaceholders.has('reference_images') ||
          tplPlaceholders.has('reference_image_data_urls') ||
          tplPlaceholders.has('image_url') ||
          tplPlaceholders.has('first_frame_image')),
      firstFrame:
        !fellBackFromEdits &&
        (tplPlaceholders.has('first_frame_image') ||
          tplPlaceholders.has('first_frame_data_url') ||
          tplPlaceholders.has('image_url')),
      lastFrame: tplPlaceholders.has('last_frame_image') || tplPlaceholders.has('last_frame_data_url'),
      withAudio: true,
    };

    const promptResult = buildFlowEffectivePrompt(req.prompt, {
      cameraMotion: req.cameraMotion,
      shotFraming: req.shotFraming,
      aspectRatio: req.aspectRatio,
      referenceImageDescriptions: req.referenceImageDescriptions,
      hasFirstFrame: Boolean(firstFrame),
      hasLastFrame: Boolean(lastFrame),
      hasReferenceImages: Boolean(refUrls && refUrls.length > 0) || fellBackFromEdits,
      seed: req.seed,
      nativeSupport: initialNativeSupport,
    });
    degradedSet = new Set<string>(promptResult.degradedFields);
    if (fellBackFromEdits) {
      degradedSet.add('reference_images');
    }

    const vars: TemplateVariables = {
      model: upstreamModel,
      prompt: promptResult.effectivePrompt,
      negative_prompt: req.negativePrompt,
      n: req.count,
      size: dims.size,
      width: dims.width,
      height: dims.height,
      duration_seconds: 0,
      seconds: '0',
      resolution: req.resolution,
      fps: 0,
      style: req.style,
      aspect_ratio: req.aspectRatio?.trim() || undefined,
      aspect: req.aspectRatio?.trim() || undefined,
      seed: typeof req.seed === 'number' && Number.isFinite(req.seed) ? Math.trunc(req.seed) : undefined,
      camera_motion: req.cameraMotion?.trim() || undefined,
      shot_framing: req.shotFraming?.trim() || undefined,
      first_frame_image: firstFrame,
      first_frame_data_url: firstFrame,
      image_url: firstFrame ?? refUrls?.[0],
      image: firstFrame ?? refUrls?.[0],
      last_frame_image: lastFrame,
      last_frame_data_url: lastFrame,
      reference_images: refUrls && refUrls.length > 0 ? refUrls : undefined,
      images: refUrls && refUrls.length > 0 ? refUrls : undefined,
      reference_image_data_urls: refUrls && refUrls.length > 0 ? refUrls : undefined,
      reference_image_descriptions:
        req.referenceImageDescriptions && req.referenceImageDescriptions.length > 0
          ? req.referenceImageDescriptions
          : undefined,
    };

    let activeBody = renderTemplateValue(requestTemplate, vars);
    activeEndpointUrl = endpointUrl;

    resp = await fetchWithSsrfGuard(
      endpointUrl,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(activeBody),
      },
      effectiveTimeout,
      transport,
      channel.auth_header
    );

    // 兼容部分新模型（如 gpt-image-1/2）不接受旧模板里的 response_format 或 Flow 扩展参数：遇到 400 自动剥离降级重试
    if (
      resp.status === 400 &&
      isOpenAiCompat &&
      activeBody &&
      typeof activeBody === 'object' &&
      !Array.isArray(activeBody)
    ) {
      let bodyObj = { ...(activeBody as Record<string, unknown>) };

      // 1) 优先沿用 response_format 剥离逻辑（确保现有 gpt-image 通道 100% 兼容）
      if ('response_format' in bodyObj) {
        consumedErrText = await resp.text().catch(() => '');
        if (/response_format/i.test(consumedErrText)) {
          delete bodyObj.response_format;
          activeBody = bodyObj;
          consumedErrText = null;
          resp = await fetchWithSsrfGuard(
            endpointUrl,
            {
              method: 'POST',
              headers,
              body: JSON.stringify(bodyObj),
            },
            effectiveTimeout,
            transport,
            channel.auth_header
          );
        }
      }

      // 2) 若仍返回 400，检查是否携带了 Flow 扩展参数或被映射的 size，自动剥离并融合提示词降级重试
      if (resp.status === 400) {
        const flowExtraKeys = [
          'reference_images',
          'images',
          'reference_image_data_urls',
          'reference_image_descriptions',
          'first_frame_image',
          'first_frame_data_url',
          'last_frame_image',
          'last_frame_data_url',
          'image_url',
          'image',
          'seed',
          'camera_motion',
          'shot_framing',
          'aspect_ratio',
          'aspect',
        ];
        const presentExtraKeys = flowExtraKeys.filter((k) => k in bodyObj);
        const sizeWasMapped =
          Boolean(req.aspectRatio) && typeof bodyObj.size === 'string' && bodyObj.size !== req.resolution;

        if (presentExtraKeys.length > 0 || sizeWasMapped) {
          if (consumedErrText === null) {
            consumedErrText = await resp.text().catch(() => '');
          }
          const shouldRevertSize =
            sizeWasMapped && (presentExtraKeys.length === 0 || /size|dimension|aspect/i.test(consumedErrText));
          if (presentExtraKeys.length > 0 || shouldRevertSize) {
            const nextNative: FlowPromptNativeSupport = { ...initialNativeSupport };
            for (const k of presentExtraKeys) {
              delete bodyObj[k];
              if (
                k === 'reference_images' ||
                k === 'images' ||
                k === 'reference_image_data_urls' ||
                k === 'reference_image_descriptions'
              ) {
                degradedSet.add('reference_images');
                nextNative.referenceImages = false;
              } else if (
                k === 'first_frame_image' ||
                k === 'first_frame_data_url' ||
                k === 'image_url' ||
                k === 'image'
              ) {
                if (firstFrame) {
                  degradedSet.add('first_frame_image');
                  nextNative.firstFrame = false;
                }
                if (refUrls && refUrls.length > 0 && (k === 'image_url' || k === 'image')) {
                  degradedSet.add('reference_images');
                  nextNative.referenceImages = false;
                }
              } else if (k === 'last_frame_image' || k === 'last_frame_data_url') {
                degradedSet.add('last_frame_image');
                nextNative.lastFrame = false;
              } else if (k === 'seed') {
                degradedSet.add('seed');
                nextNative.seed = false;
              } else if (k === 'camera_motion') {
                degradedSet.add('camera_motion');
                nextNative.cameraMotion = false;
              } else if (k === 'shot_framing') {
                degradedSet.add('shot_framing');
                nextNative.shotFraming = false;
              } else if (k === 'aspect_ratio' || k === 'aspect') {
                degradedSet.add('aspect_ratio');
                nextNative.aspectRatio = false;
              }
            }
            if (shouldRevertSize) {
              bodyObj.size = req.resolution;
              const origDims = parseResolutionDims(req.resolution);
              activeDims = { width: origDims.width, height: origDims.height };
              degradedSet.add('aspect_ratio');
              nextNative.aspectRatio = false;
            }
            const degradedPromptRes = buildFlowEffectivePrompt(req.prompt, {
              cameraMotion: req.cameraMotion,
              shotFraming: req.shotFraming,
              aspectRatio: req.aspectRatio,
              referenceImageDescriptions: req.referenceImageDescriptions,
              hasFirstFrame: Boolean(firstFrame),
              hasLastFrame: Boolean(lastFrame),
              hasReferenceImages: Boolean(refUrls && refUrls.length > 0) || fellBackFromEdits,
              seed: req.seed,
              nativeSupport: nextNative,
            });
            for (const f of degradedPromptRes.degradedFields) degradedSet.add(f);
            if ('prompt' in bodyObj) {
              bodyObj.prompt = degradedPromptRes.effectivePrompt;
            }
            activeBody = bodyObj;
            consumedErrText = null;
            resp = await fetchWithSsrfGuard(
              endpointUrl,
              {
                method: 'POST',
                headers,
                body: JSON.stringify(bodyObj),
              },
              effectiveTimeout,
              transport,
              channel.auth_header
            );
          }
        }
      }

      // 3) 若非正方形尺寸（如 720x1280 / 1280x720）被上游 400 拒绝，按同方向标准画幅 (1024x1536 / 1536x1024) -> 1024x1024 渐进降级
      if (resp.status === 400 && typeof bodyObj.size === 'string' && dims.width !== dims.height) {
        if (consumedErrText === null) {
          consumedErrText = await resp.text().catch(() => '');
        }
        if (/size|dimension|aspect|resolution/i.test(consumedErrText)) {
          const genFallbacks: string[] = [];
          if (dims.height > dims.width && bodyObj.size !== '1024x1536') {
            genFallbacks.push('1024x1536');
          } else if (dims.width > dims.height && bodyObj.size !== '1536x1024') {
            genFallbacks.push('1536x1024');
          }
          if (bodyObj.size !== '1024x1024') {
            genFallbacks.push('1024x1024');
          }
          for (const candidateSize of genFallbacks) {
            bodyObj.size = candidateSize;
            const cDims = parseResolutionDims(candidateSize);
            activeDims = { width: cDims.width, height: cDims.height };
            if (candidateSize === '1024x1024') {
              degradedSet.add('aspect_ratio');
            }
            activeBody = bodyObj;
            consumedErrText = null;
            resp = await fetchWithSsrfGuard(
              endpointUrl,
              {
                method: 'POST',
                headers,
                body: JSON.stringify(bodyObj),
              },
              effectiveTimeout,
              transport,
              channel.auth_header
            );
            if (resp.status !== 400) break;
            const retryErr = await resp.text().catch(() => '');
            if (!/size|dimension|aspect|resolution/i.test(retryErr)) {
              consumedErrText = retryErr;
              break;
            }
            consumedErrText = retryErr;
          }
        }
      }
    }
  }

  if (!resp.ok) {
    const errText = consumedErrText ?? (await resp.text().catch(() => ''));
    const safeErr = extractSanitizedUpstreamError(errText, secrets);
    throw new Error(safeErr ? `UPSTREAM_HTTP_${resp.status}: ${safeErr}` : `UPSTREAM_HTTP_${resp.status}`);
  }

  const payload = (await resp.json()) as unknown;
  const b64List = extractStrings(payload, responseMapping.imageB64Path || 'data.*.b64_json');
  const urlList = extractStrings(payload, responseMapping.imageUrlsPath || 'data.*.url');

  const jobDir = req.outputDir ?? path.join(config.mediaDir, req.jobId);
  await fs.promises.mkdir(jobDir, { recursive: true });
  const results: GeneratedImageArtifact[] = [];
  const finalDegraded = Array.from(degradedSet);
  const attachDegraded = (list: GeneratedImageArtifact[]): ChannelImageExecutionResult => {
    const out = list as ChannelImageExecutionResult;
    if (finalDegraded.length > 0) {
      out.degradedFields = finalDegraded;
    }
    return out;
  };

  if (b64List.length > 0) {
    for (let i = 0; i < Math.min(req.count, b64List.length); i++) {
      const cleaned = b64List[i].replace(/^data:image\/[a-z+]+;base64,/i, '');
      const buf = Buffer.from(cleaned, 'base64');
      if (buf.length === 0 || buf.length > 25 * 1024 * 1024) {
        throw new Error('UPSTREAM_IMAGE_SIZE_INVALID');
      }
      const ext = detectImageExtension(buf);
      const filename = `image_${i + 1}${ext}`;
      const destPath = path.join(jobDir, filename);
      await fs.promises.writeFile(destPath, buf);
      const actualDims = await probeImageDimensions(buf, activeDims.width, activeDims.height);
      // 后台异步预热 480px WebP 缩略图，不阻塞出图接口
      void ensureImageThumbnail(destPath, 480).catch(() => {});
      results.push({
        index: i,
        filename,
        width: actualDims.width,
        height: actualDims.height,
        sizeBytes: buf.length,
      });
    }
    return attachDegraded(results);
  }

  if (urlList.length > 0) {
    for (let i = 0; i < Math.min(req.count, urlList.length); i++) {
      const resolvedUrl = resolveMaybeRelativeHttpUrl(urlList[i], activeEndpointUrl) ?? urlList[i];
      const dlHeaders = buildMediaDownloadHeaders(resolvedUrl, channel, headers);
      const dlResp = await fetchWithSsrfGuard(
        resolvedUrl,
        { method: 'GET', headers: dlHeaders },
        effectiveTimeout,
        transport,
        channel.auth_header
      );
      if (!dlResp.ok) throw new Error(`UPSTREAM_MEDIA_DL_${dlResp.status}`);
      const arrBuf = await dlResp.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length === 0 || buf.length > 25 * 1024 * 1024) {
        throw new Error('UPSTREAM_MEDIA_SIZE_INVALID');
      }
      const ext = detectImageExtension(buf);
      const filename = `image_${i + 1}${ext}`;
      const destPath = path.join(jobDir, filename);
      await fs.promises.writeFile(destPath, buf);
      const actualDims = await probeImageDimensions(buf, activeDims.width, activeDims.height);
      // 后台异步预热 480px WebP 缩略图，不阻塞出图接口
      void ensureImageThumbnail(destPath, 480).catch(() => {});
      results.push({
        index: i,
        filename,
        width: actualDims.width,
        height: actualDims.height,
        sizeBytes: buf.length,
      });
    }
    return attachDegraded(results);
  }

  throw new Error('UPSTREAM_NO_IMAGE_DATA');
}

function parseUpstreamProgress(payload: unknown, progressPath?: string): number | null {
  const paths = [progressPath, 'progress', 'data.progress', 'percent', 'percentage', 'data.percent'];
  for (const p of paths) {
    if (!p) continue;
    const vals = extractByPath(payload, p);
    for (const v of vals) {
      let num: number | null = null;
      if (typeof v === 'number' && Number.isFinite(v)) {
        num = v;
      } else if (typeof v === 'string') {
        const trimmed = v.trim();
        if (!trimmed) continue;
        const pctMatch = /^(\d+(?:\.\d+)?)\s*%$/.exec(trimmed);
        if (pctMatch) {
          const parsedPct = Number(pctMatch[1]);
          if (Number.isFinite(parsedPct)) {
            return Math.min(88, Math.max(0, Math.round(parsedPct)));
          }
        }
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          num = Number(trimmed);
        }
      }
      if (num !== null && Number.isFinite(num) && num >= 0) {
        const scaled = num > 0 && num <= 1 ? num * 100 : num;
        return Math.min(88, Math.max(0, Math.round(scaled)));
      }
    }
  }
  return null;
}

const QUEUED_UPSTREAM_STATUSES = new Set(['queued', 'pending', 'waiting', 'submitted']);

export function computeUpstreamPollIntervalMs(
  elapsedMs: number,
  isTestEnv: boolean,
  videoJobStepDelayMs: number
): number {
  if (isTestEnv) {
    return Math.max(20, Math.min(250, videoJobStepDelayMs));
  }
  if (elapsedMs < 30_000) return 1_500;
  if (elapsedMs < 120_000) return 2_500;
  return 4_000;
}

export function estimateSmoothPollingProgress(
  elapsedMs: number,
  successfulPollCount: number,
  isTestEnv: boolean,
  upstreamStatus?: string
): number {
  if (isTestEnv) {
    return Math.min(88, 15 + Math.max(0, successfulPollCount - 1) * 5);
  }
  const normStatus = (upstreamStatus || '').trim().toLowerCase();
  if (QUEUED_UPSTREAM_STATUSES.has(normStatus)) {
    const curve = 12 + Math.round(16 * (1 - Math.exp(-Math.max(0, elapsedMs) / 90_000)));
    return Math.min(28, Math.max(12, curve));
  }
  const curve = 18 + Math.round(70 * (1 - Math.exp(-Math.max(0, elapsedMs) / 140_000)));
  return Math.min(88, Math.max(18, curve));
}

export async function executeChannelVideo(
  config: AppConfig,
  channel: UpstreamChannelRow,
  req: VideoInferenceRequest,
  transport?: UpstreamHttpTransport,
  options?: { onProgress?: VideoProgressCallback }
): Promise<ChannelVideoExecutionResult> {
  const totalStartMs = Date.now();
  const baseDims = parseResolutionDims(req.resolution);
  const dims = resolveVideoDimsForAspectRatio(req.resolution, req.aspectRatio);
  let activeDims = { width: dims.width, height: dims.height };
  const { requestTemplate, responseMapping } = parseChannelTemplates(channel, 'video');
  const upstreamModel = req.model.upstream_model_id || req.model.upstream_model || req.model.id;
  const isTestEnv = config.nodeEnv === 'test' || process.env.NODE_ENV === 'test';
  const effectiveTimeout = req.timeoutMsOverride ?? channel.timeout_ms;
  const submitTimeoutMs = isTestEnv ? effectiveTimeout : Math.min(300_000, Math.max(effectiveTimeout, 60_000));
  const secrets = getChannelSecrets(channel, config);
  const progressCb = options?.onProgress ?? req.onProgress;

  let lastEmittedProgress = 0;
  const emitProgress = (update: VideoProgressUpdate): void => {
    if (!progressCb) return;
    const clamped = Math.min(99, Math.max(lastEmittedProgress, Math.round(update.progress)));
    lastEmittedProgress = clamped;
    try {
      progressCb({
        ...update,
        progress: clamped,
      });
    } catch {
      // 进度回调异常不得中断正在执行的视频渲染任务
    }
  };

  const tplPlaceholders = collectTemplatePlaceholders(requestTemplate);
  const isOpenAiCompat = channel.protocol === 'openai_compatible';
  const refUrls = req.referenceImageDataUrls?.filter((u) => typeof u === 'string' && u.trim().length > 0);
  const firstFrame = req.firstFrameDataUrl?.trim() || undefined;
  const lastFrame = req.lastFrameDataUrl?.trim() || undefined;

  const currentNativeSupport: FlowPromptNativeSupport = {
    aspectRatio:
      isOpenAiCompat ||
      channel.protocol === 'kling_async' ||
      tplPlaceholders.has('aspect_ratio') ||
      tplPlaceholders.has('aspect'),
    withAudio: isOpenAiCompat || tplPlaceholders.has('with_audio') || tplPlaceholders.has('generate_audio'),
    seed: isOpenAiCompat || tplPlaceholders.has('seed'),
    cameraMotion: isOpenAiCompat || tplPlaceholders.has('camera_motion'),
    shotFraming: tplPlaceholders.has('shot_framing'),
    firstFrame:
      isOpenAiCompat ||
      tplPlaceholders.has('first_frame_image') ||
      tplPlaceholders.has('first_frame_data_url') ||
      tplPlaceholders.has('image_url') ||
      tplPlaceholders.has('image'),
    lastFrame:
      isOpenAiCompat || tplPlaceholders.has('last_frame_image') || tplPlaceholders.has('last_frame_data_url'),
    referenceImages:
      isOpenAiCompat ||
      tplPlaceholders.has('reference_images') ||
      tplPlaceholders.has('images') ||
      tplPlaceholders.has('reference_image_data_urls'),
  };

  const promptResult = buildFlowEffectivePrompt(req.prompt, {
    cameraMotion: req.cameraMotion,
    shotFraming: req.shotFraming,
    aspectRatio: req.aspectRatio,
    referenceImageDescriptions: req.referenceImageDescriptions,
    hasFirstFrame: Boolean(firstFrame),
    hasLastFrame: Boolean(lastFrame),
    hasReferenceImages: Boolean(refUrls && refUrls.length > 0),
    seed: req.seed,
    withAudio: req.withAudio,
    nativeSupport: currentNativeSupport,
  });
  const degradedSet = new Set<string>(promptResult.degradedFields);

  const resolvedAspectRatio =
    req.aspectRatio?.trim() || (channel.protocol === 'kling_async' ? '16:9' : undefined);

  const vars: TemplateVariables = {
    model: upstreamModel,
    prompt: promptResult.effectivePrompt,
    negative_prompt: req.negativePrompt,
    n: 1,
    size: `${dims.width}x${dims.height}`,
    width: dims.width,
    height: dims.height,
    duration_seconds: req.durationSeconds,
    seconds: String(req.durationSeconds),
    resolution: req.resolution,
    fps: req.fps,
    style: req.style,
    aspect_ratio: resolvedAspectRatio,
    aspect: resolvedAspectRatio,
    seed: typeof req.seed === 'number' && Number.isFinite(req.seed) ? Math.trunc(req.seed) : undefined,
    camera_motion: req.cameraMotion?.trim() || undefined,
    shot_framing: req.shotFraming?.trim() || undefined,
    with_audio: typeof req.withAudio === 'boolean' ? req.withAudio : undefined,
    generate_audio: typeof req.withAudio === 'boolean' ? req.withAudio : undefined,
    first_frame_image: firstFrame,
    first_frame_data_url: firstFrame,
    image_url: firstFrame,
    image: firstFrame,
    last_frame_image: lastFrame,
    last_frame_data_url: lastFrame,
    reference_images: refUrls && refUrls.length > 0 ? refUrls : undefined,
    images: refUrls && refUrls.length > 0 ? refUrls : undefined,
    reference_image_data_urls: refUrls && refUrls.length > 0 ? refUrls : undefined,
    reference_image_descriptions:
      req.referenceImageDescriptions && req.referenceImageDescriptions.length > 0
        ? req.referenceImageDescriptions
        : undefined,
  };

  const endpointUrl = resolveChannelEndpoint(channel, 'video');
  const isDirectVideosEndpoint = /\/videos$/i.test(endpointUrl.replace(/\/+$/, ''));
  const rawBody = renderTemplateValue(requestTemplate, vars);
  let activeBody = normalizeVideoRequestBody(rawBody, vars, isDirectVideosEndpoint, isOpenAiCompat);
  const headers = buildChannelHeaders(channel, config);

  let activeSubmitUrl = endpointUrl;
  const submitStartMs = Date.now();
  let submitResp = await fetchWithSsrfGuard(
    activeSubmitUrl,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(activeBody),
    },
    submitTimeoutMs,
    transport,
    channel.auth_header
  );

  // OpenAI 兼容协议 404/405 自动回退：从 `/v1/videos/generations` 回退至标准 OpenAI Videos API `POST <v1Base>/videos`
  if (submitResp.status === 404 || submitResp.status === 405) {
    const fallbackUrl = resolveOpenAiVideosFallbackUrl(channel, activeSubmitUrl);
    if (fallbackUrl && fallbackUrl !== activeSubmitUrl) {
      await submitResp.text().catch(() => '');
      activeBody = normalizeVideoRequestBody(activeBody, vars, true, isOpenAiCompat);
      activeSubmitUrl = fallbackUrl;
      submitResp = await fetchWithSsrfGuard(
        activeSubmitUrl,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(activeBody),
        },
        submitTimeoutMs,
        transport,
        channel.auth_header
      );
    }
  }

  // OpenAI 兼容协议 400 扩展参数分步剥离降级重试：
  // 第 1 步先剥离 camera_motion / seed / generate_audio / with_audio；
  // 第 2 步再剥离 reference_images / last_frame_image / first_frame_image / image_url；
  // 第 3 步若仍 400 且含 aspect_ratio，剥离 aspect_ratio 并恢复标准分辨率 size。
  if (
    submitResp.status === 400 &&
    isOpenAiCompat &&
    activeBody &&
    typeof activeBody === 'object' &&
    !Array.isArray(activeBody)
  ) {
    let bodyObj = { ...(activeBody as Record<string, unknown>) };
    const stripTiers: string[][] = [
      ['camera_motion', 'seed', 'generate_audio', 'with_audio'],
      [
        'reference_images',
        'images',
        'reference_image_data_urls',
        'reference_image_descriptions',
        'last_frame_image',
        'last_frame_data_url',
        'first_frame_image',
        'first_frame_data_url',
        'image_url',
        'image',
      ],
      ['aspect_ratio', 'aspect'],
    ];

    for (const tierKeys of stripTiers) {
      if (submitResp.status !== 400) break;
      const present = tierKeys.filter((k) => k in bodyObj);
      if (present.length === 0) continue;

      await submitResp.text().catch(() => '');
      for (const k of present) {
        delete bodyObj[k];
        if (k === 'camera_motion') {
          degradedSet.add('camera_motion');
          currentNativeSupport.cameraMotion = false;
        } else if (k === 'seed') {
          degradedSet.add('seed');
          currentNativeSupport.seed = false;
        } else if (k === 'generate_audio' || k === 'with_audio') {
          degradedSet.add('with_audio');
          currentNativeSupport.withAudio = false;
        } else if (
          k === 'reference_images' ||
          k === 'images' ||
          k === 'reference_image_data_urls' ||
          k === 'reference_image_descriptions'
        ) {
          degradedSet.add('reference_images');
          currentNativeSupport.referenceImages = false;
        } else if (k === 'last_frame_image' || k === 'last_frame_data_url') {
          degradedSet.add('last_frame_image');
          currentNativeSupport.lastFrame = false;
        } else if (
          k === 'first_frame_image' ||
          k === 'first_frame_data_url' ||
          k === 'image_url' ||
          k === 'image'
        ) {
          degradedSet.add('first_frame_image');
          currentNativeSupport.firstFrame = false;
        } else if (k === 'aspect_ratio' || k === 'aspect') {
          degradedSet.add('aspect_ratio');
          currentNativeSupport.aspectRatio = false;
          if (typeof bodyObj.size === 'string' && bodyObj.size !== `${baseDims.width}x${baseDims.height}`) {
            bodyObj.size = `${baseDims.width}x${baseDims.height}`;
            activeDims = { width: baseDims.width, height: baseDims.height };
          }
        }
      }

      const degradedPromptRes = buildFlowEffectivePrompt(req.prompt, {
        cameraMotion: req.cameraMotion,
        shotFraming: req.shotFraming,
        aspectRatio: req.aspectRatio,
        referenceImageDescriptions: req.referenceImageDescriptions,
        hasFirstFrame: Boolean(firstFrame),
        hasLastFrame: Boolean(lastFrame),
        hasReferenceImages: Boolean(refUrls && refUrls.length > 0),
        seed: req.seed,
        withAudio: req.withAudio,
        nativeSupport: currentNativeSupport,
      });
      for (const f of degradedPromptRes.degradedFields) degradedSet.add(f);
      if ('prompt' in bodyObj) {
        bodyObj.prompt = degradedPromptRes.effectivePrompt;
      }

      activeBody = bodyObj;
      submitResp = await fetchWithSsrfGuard(
        activeSubmitUrl,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyObj),
        },
        submitTimeoutMs,
        transport,
        channel.auth_header
      );
    }
  }

  if (!submitResp.ok) {
    const errText = await submitResp.text().catch(() => '');
    const safeErr = extractSanitizedUpstreamError(errText, secrets);
    throw new Error(
      safeErr
        ? `UPSTREAM_VIDEO_SUBMIT_${submitResp.status}: ${safeErr}`
        : `UPSTREAM_VIDEO_SUBMIT_${submitResp.status}`
    );
  }

  let submitPayload: unknown;
  try {
    submitPayload = (await submitResp.json()) as unknown;
  } catch {
    throw new Error('UPSTREAM_VIDEO_INVALID_JSON');
  }
  const submitMs = Date.now() - submitStartMs;
  let pollMs = 0;

  function extractVideoUrlFromPayload(payload: unknown): string | null {
    const paths = [
      responseMapping.pollVideoUrlPath,
      'video_url',
      'url',
      'output_url',
      'data.*.url',
      'data[0].url',
      'data[0].video_url',
      'data.video_url',
      'data.url',
      'data.output_url',
      'output.video_url',
      'output.url',
      'output[0]',
      'result.video_url',
      'result.url',
      'files.*.url',
      'files[0].url',
      'data.task_result.videos[0].url',
    ];
    for (const p of paths) {
      if (!p) continue;
      const found = extractFirstString(payload, p);
      if (!found) continue;
      const resolved = resolveMaybeRelativeHttpUrl(found, activeSubmitUrl);
      if (resolved) return resolved;
    }
    return null;
  }

  function extractVideoB64FromPayload(payload: unknown): string | null {
    for (const p of ['video_b64', 'data[0].b64_json', 'data.video_b64']) {
      const found = extractFirstString(payload, p);
      if (found && found.length > 16) return found;
    }
    return null;
  }

  const doneSet = new Set(
    ['completed', 'succeeded', 'succeed', 'done', 'finished', ...(responseMapping.pollDoneValues ?? [])].map((s) =>
      s.toLowerCase()
    )
  );
  const failSet = new Set(
    ['failed', 'error', 'cancelled', 'canceled', ...(responseMapping.pollFailValues ?? [])].map((s) =>
      s.toLowerCase()
    )
  );

  let videoUrl = extractVideoUrlFromPayload(submitPayload);
  let videoB64 = videoUrl ? null : extractVideoB64FromPayload(submitPayload);
  let actualDuration = req.durationSeconds;
  let trackedTaskId: string | undefined;

  if (!videoUrl && !videoB64) {
    let taskId: string | null = null;
    for (const p of [responseMapping.taskIdPath, 'id', 'task_id', 'data.id', 'data.task_id']) {
      if (!p) continue;
      const cand = extractFirstString(submitPayload, p);
      if (cand) {
        taskId = cand;
        break;
      }
    }
    if (!taskId || !/^[a-zA-Z0-9._:-]{1,128}$/.test(taskId)) {
      throw new Error('UPSTREAM_INVALID_TASK_ID');
    }
    trackedTaskId = taskId;

    // 使用最终命中的提交地址 `activeSubmitUrl` 拼装轮询地址（如 `https://host/v1/videos/{task_id}`）
    const baseTrimmed = activeSubmitUrl.replace(/\/+$/, '');
    const pollTpl = responseMapping.pollUrlTemplate || '{{base_url}}/{{task_id}}';
    const pollUrl = pollTpl
      .replace(/\{\{base_url\}\}/g, baseTrimmed)
      .replace(/\{\{task_id\}\}/g, encodeURIComponent(taskId));

    const submitStatusStr = (
      extractFirstString(submitPayload, responseMapping.pollStatusPath || 'status') || ''
    ).toLowerCase();

    if (failSet.has(submitStatusStr)) {
      const safeFail = extractSanitizedErrorFromObject(submitPayload, secrets);
      throw new Error(safeFail ? `UPSTREAM_VIDEO_FAILED: ${safeFail}` : 'UPSTREAM_VIDEO_FAILED');
    }

    const submitIsQueued = QUEUED_UPSTREAM_STATUSES.has(submitStatusStr || 'queued');
    emitProgress({
      progress: 12,
      stage: submitIsQueued ? '上游排队等待中...' : '上游已受理，排队渲染中...',
      upstreamStatus: submitStatusStr || 'queued',
      upstreamTaskId: taskId,
    });

    if (doneSet.has(submitStatusStr)) {
      // 提交响应已处于完成态且未返回显式 URL，遵循 OpenAI Videos 规范走 `${pollUrl}/content`
      videoUrl = `${pollUrl.replace(/\/+$/, '')}/content`;
    } else {
      // 非测试环境支持最长 15 分钟（900s）长视频渲染，采用自适应轮询间隔（1.5s -> 2.5s -> 4.0s）并检测上游队列卡死
      const totalPollBudgetMs = isTestEnv
        ? Math.max(5_000, Math.min(30_000, effectiveTimeout))
        : Math.max(effectiveTimeout, channel.timeout_ms, 900_000);
      const maxTestPolls = 40;
      const pollStartedMs = Date.now();
      let consecutiveTransientErrors = 0;
      let successfulPollCount = 0;
      let queuedOnlySinceMs: number | null = null;
      let sawActiveExecution = false;
      const envQueueStallRaw = process.env.UPSTREAM_VIDEO_QUEUE_STALL_MS;
      const maxQueuedStallMs =
        req.queueStallMsOverride !== undefined
          ? req.queueStallMsOverride
          : envQueueStallRaw !== undefined && envQueueStallRaw !== ''
            ? Number(envQueueStallRaw)
            : isTestEnv
              ? 0
              : 300_000;

      for (let attempt = 0; ; attempt++) {
        if (isTestEnv && attempt >= maxTestPolls) {
          break;
        }
        const elapsedMs = Date.now() - pollStartedMs;
        if (attempt > 0) {
          const remainingBeforeSleep = totalPollBudgetMs - elapsedMs;
          if (remainingBeforeSleep <= 0) {
            break;
          }
          const pollIntervalMs = computeUpstreamPollIntervalMs(
            elapsedMs,
            isTestEnv,
            config.videoJobStepDelayMs
          );
          let sleepMs = Math.min(pollIntervalMs, remainingBeforeSleep);
          if (
            !sawActiveExecution &&
            queuedOnlySinceMs !== null &&
            Number.isFinite(maxQueuedStallMs) &&
            maxQueuedStallMs > 0
          ) {
            const remainingUntilStall = maxQueuedStallMs - (Date.now() - queuedOnlySinceMs);
            if (remainingUntilStall <= 0) {
              throw new Error('UPSTREAM_VIDEO_QUEUE_STALLED');
            }
            sleepMs = Math.min(sleepMs, Math.max(20, remainingUntilStall + 5));
          }
          await new Promise((r) => setTimeout(r, sleepMs));
        }

        const remainingForReq = totalPollBudgetMs - (Date.now() - pollStartedMs);
        if (remainingForReq <= 0 && attempt > 0) {
          break;
        }
        const perPollTimeoutMs = isTestEnv
          ? effectiveTimeout
          : Math.min(30_000, Math.max(10_000, remainingForReq));

        let pollResp: globalThis.Response;
        try {
          pollResp = await fetchWithSsrfGuard(
            pollUrl,
            { method: 'GET', headers },
            perPollTimeoutMs,
            transport,
            channel.auth_header
          );
        } catch (err) {
          if (err instanceof AppError && err.code === 'SSRF_BLOCKED') {
            throw err;
          }
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors <= MAX_POLL_CONSECUTIVE_TRANSIENT_RETRIES) {
            emitProgress({
              progress: Math.max(lastEmittedProgress, 15),
              stage: `上游渲染中（网络波动，自动重试 ${consecutiveTransientErrors}/${MAX_POLL_CONSECUTIVE_TRANSIENT_RETRIES}）...`,
              upstreamStatus: 'retrying',
              upstreamTaskId: taskId,
            });
            continue;
          }
          const safeNetErr = sanitizeSummaryText(describeNetworkError(err, perPollTimeoutMs), secrets);
          throw new Error(
            safeNetErr ? `UPSTREAM_VIDEO_POLL_NETWORK: ${safeNetErr}` : 'UPSTREAM_VIDEO_POLL_NETWORK'
          );
        }

        if (!pollResp.ok) {
          const errText = await pollResp.text().catch(() => '');
          const safeErr = extractSanitizedUpstreamError(errText, secrets);
          if (RETRYABLE_UPSTREAM_STATUSES.has(pollResp.status)) {
            consecutiveTransientErrors += 1;
            if (consecutiveTransientErrors <= MAX_POLL_CONSECUTIVE_TRANSIENT_RETRIES) {
              emitProgress({
                progress: Math.max(lastEmittedProgress, 15),
                stage: `上游渲染中（HTTP ${pollResp.status} 瞬断重试 ${consecutiveTransientErrors}/${MAX_POLL_CONSECUTIVE_TRANSIENT_RETRIES}）...`,
                upstreamStatus: 'retrying',
                upstreamTaskId: taskId,
              });
              continue;
            }
          }
          throw new Error(
            safeErr
              ? `UPSTREAM_VIDEO_POLL_${pollResp.status}: ${safeErr}`
              : `UPSTREAM_VIDEO_POLL_${pollResp.status}`
          );
        }

        let pollPayload: unknown;
        try {
          pollPayload = (await pollResp.json()) as unknown;
        } catch {
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors <= MAX_POLL_CONSECUTIVE_TRANSIENT_RETRIES) {
            continue;
          }
          throw new Error('UPSTREAM_VIDEO_POLL_INVALID_JSON');
        }

        // 成功收到合法轮询响应，立即清零连续瞬断计数
        consecutiveTransientErrors = 0;
        successfulPollCount += 1;

        const statusStr = (
          extractFirstString(pollPayload, responseMapping.pollStatusPath || 'status') || ''
        ).toLowerCase();

        if (failSet.has(statusStr)) {
          const safeFail = extractSanitizedErrorFromObject(pollPayload, secrets);
          throw new Error(safeFail ? `UPSTREAM_VIDEO_FAILED: ${safeFail}` : 'UPSTREAM_VIDEO_FAILED');
        }
        if (doneSet.has(statusStr)) {
          videoUrl = extractVideoUrlFromPayload(pollPayload);
          if (!videoUrl) {
            videoB64 = extractVideoB64FromPayload(pollPayload);
          }
          if (!videoUrl && !videoB64) {
            // 标准 OpenAI `/v1/videos/{id}` 规范：完成态无显式 video_url 时自动构造 `/content` 下载地址
            videoUrl = `${pollUrl.replace(/\/+$/, '')}/content`;
          }
          const durVal =
            extractFirstString(pollPayload, 'actual_duration_seconds') ??
            extractFirstString(pollPayload, 'seconds');
          if (durVal && /^\d+$/.test(durVal)) {
            const parsedDur = Number(durVal);
            if (parsedDur >= 1 && parsedDur <= req.durationSeconds) {
              actualDuration = parsedDur;
            }
          }
          break;
        }

        const parsedProgress = parseUpstreamProgress(pollPayload, responseMapping.pollProgressPath);
        const isQueuedStatus = QUEUED_UPSTREAM_STATUSES.has(statusStr);
        if (!isQueuedStatus || (parsedProgress !== null && parsedProgress > 0)) {
          sawActiveExecution = true;
          queuedOnlySinceMs = null;
        }

        if (!sawActiveExecution && isQueuedStatus) {
          if (queuedOnlySinceMs === null) {
            queuedOnlySinceMs = Date.now();
          }
          if (
            Number.isFinite(maxQueuedStallMs) &&
            maxQueuedStallMs > 0 &&
            Date.now() - queuedOnlySinceMs >= maxQueuedStallMs
          ) {
            throw new Error('UPSTREAM_VIDEO_QUEUE_STALLED');
          }
        }

        const progressStatusHint = !sawActiveExecution && isQueuedStatus ? statusStr : statusStr || 'processing';
        const smoothFallback = estimateSmoothPollingProgress(
          Date.now() - pollStartedMs,
          successfulPollCount,
          isTestEnv,
          progressStatusHint
        );
        const reportedProgress =
          parsedProgress !== null && parsedProgress > 0
            ? Math.min(88, Math.max(15, parsedProgress))
            : smoothFallback;

        emitProgress({
          progress: reportedProgress,
          stage: !sawActiveExecution && isQueuedStatus ? '上游排队等待中...' : '上游渲染中...',
          upstreamStatus: statusStr || 'processing',
          upstreamTaskId: taskId,
        });
      }
      pollMs = Date.now() - pollStartedMs;
    }
  }

  async function downloadVideoPayloadWithRetry(
    targetUrl: string
  ): Promise<{ contentType: string; buf?: Buffer; jsonText?: string }> {
    const downloadTimeoutMs = isTestEnv ? effectiveTimeout : 120_000;
    const dlHeaders = buildMediaDownloadHeaders(targetUrl, channel, headers);

    for (let dlAttempt = 0; dlAttempt <= MAX_DOWNLOAD_TRANSIENT_RETRIES; dlAttempt++) {
      if (dlAttempt > 0) {
        const retryDelayMs = isTestEnv ? 30 : 2_000 * dlAttempt;
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }

      try {
        const dlResp = await fetchWithSsrfGuard(
          targetUrl,
          { method: 'GET', headers: dlHeaders },
          downloadTimeoutMs,
          transport,
          channel.auth_header
        );

        if (!dlResp.ok) {
          const errText = await dlResp.text().catch(() => '');
          const safeErr = extractSanitizedUpstreamError(errText, secrets);
          if (RETRYABLE_UPSTREAM_STATUSES.has(dlResp.status) && dlAttempt < MAX_DOWNLOAD_TRANSIENT_RETRIES) {
            continue;
          }
          throw new Error(
            safeErr ? `UPSTREAM_VIDEO_DL_${dlResp.status}: ${safeErr}` : `UPSTREAM_VIDEO_DL_${dlResp.status}`
          );
        }

        const contentType = (dlResp.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('application/json')) {
          const jsonText = await dlResp.text();
          return { contentType, jsonText };
        }
        const buf = Buffer.from(await dlResp.arrayBuffer());
        return { contentType, buf };
      } catch (err) {
        if (err instanceof AppError && err.code === 'SSRF_BLOCKED') {
          throw err;
        }
        if (err instanceof Error && err.message.startsWith('UPSTREAM_VIDEO_DL_')) {
          throw err;
        }
        if (dlAttempt < MAX_DOWNLOAD_TRANSIENT_RETRIES) {
          continue;
        }
        const safeNetErr = sanitizeSummaryText(describeNetworkError(err, downloadTimeoutMs), secrets);
        throw new Error(safeNetErr ? `UPSTREAM_VIDEO_DL_NETWORK: ${safeNetErr}` : 'UPSTREAM_VIDEO_DL_NETWORK');
      }
    }

    throw new Error('UPSTREAM_VIDEO_DL_RETRY_EXHAUSTED');
  }

  const downloadStartMs = Date.now();
  let videoBuf: Buffer;
  if (videoB64) {
    emitProgress({
      progress: 92,
      stage: '正在回传高清视频成片...',
      upstreamStatus: 'completed',
      upstreamTaskId: trackedTaskId,
    });
    const cleaned = videoB64.replace(/^data:video\/[a-z0-9+.-]+;base64,/i, '');
    videoBuf = Buffer.from(cleaned, 'base64');
  } else if (videoUrl) {
    emitProgress({
      progress: 92,
      stage: '正在回传高清视频成片...',
      upstreamStatus: 'completed',
      upstreamTaskId: trackedTaskId,
    });
    const dlResult = await downloadVideoPayloadWithRetry(videoUrl);
    if (dlResult.contentType.includes('application/json')) {
      let dlJson: unknown = null;
      try {
        dlJson = JSON.parse(dlResult.jsonText || '');
      } catch {
        throw new Error('UPSTREAM_VIDEO_DL_INVALID_JSON');
      }
      const nestedUrl = extractVideoUrlFromPayload(dlJson);
      const nestedB64 = nestedUrl ? null : extractVideoB64FromPayload(dlJson);
      if (nestedB64) {
        const cleaned = nestedB64.replace(/^data:video\/[a-z0-9+.-]+;base64,/i, '');
        videoBuf = Buffer.from(cleaned, 'base64');
      } else if (nestedUrl && nestedUrl !== videoUrl) {
        const nestedResult = await downloadVideoPayloadWithRetry(nestedUrl);
        if (!nestedResult.buf) {
          throw new Error('UPSTREAM_VIDEO_DL_EMPTY');
        }
        videoBuf = nestedResult.buf;
      } else {
        const safeErr = extractSanitizedErrorFromObject(dlJson, secrets);
        throw new Error(safeErr ? `UPSTREAM_VIDEO_DL_ERROR: ${safeErr}` : 'UPSTREAM_VIDEO_DL_EMPTY');
      }
    } else {
      videoBuf = dlResult.buf ?? Buffer.alloc(0);
    }
  } else {
    throw new Error('UPSTREAM_VIDEO_TIMEOUT_OR_EMPTY');
  }
  const downloadMs = Date.now() - downloadStartMs;

  if (videoBuf.length === 0 || videoBuf.length > 100 * 1024 * 1024) {
    throw new Error('UPSTREAM_VIDEO_SIZE_INVALID');
  }

  const postProcessStartMs = Date.now();
  const jobDir = req.outputDir ?? path.join(config.mediaDir, req.jobId);
  await fs.promises.mkdir(jobDir, { recursive: true });
  const vidExt = detectVideoExtension(videoBuf);
  const videoFilename = `video${vidExt}`;
  const videoPath = path.join(jobDir, videoFilename);
  await fs.promises.writeFile(videoPath, videoBuf);

  let storedVideoBytes = videoBuf.length;
  let posterFilename: string | null = null;

  if (!isTestEnv) {
    const isMp4 = vidExt === '.mp4';
    const extractedPosterFilename = 'poster_frame.jpg';
    const extractedPosterPath = path.join(jobDir, extractedPosterFilename);
    if (isMp4) {
      const remuxRes = await remuxFaststartAsync(videoPath);
      if (remuxRes.sizeBytes > 0) {
        storedVideoBytes = remuxRes.sizeBytes;
      }
    }
    const posterRes = await extractVideoPosterAsync(videoPath, extractedPosterPath);
    if (posterRes.ok) {
      posterFilename = extractedPosterFilename;
      void ensureImageThumbnail(extractedPosterPath, 480).catch(() => {});
    }
    if (isMp4) {
      scheduleBackgroundVideoCompress(videoPath);
    }
  }

  if (!posterFilename) {
    const poster = generateBuiltinImages({
      mediaDir: config.mediaDir,
      jobId: req.jobId,
      outputDir: jobDir,
      prompt: req.prompt,
      style: req.style,
      resolution: '1024x1024',
      count: 1,
    });
    posterFilename = poster[0].filename;
  }
  const postProcessMs = Date.now() - postProcessStartMs;

  if (!isTestEnv) {
    console.info('[PrismForge Video]', {
      jobId: req.jobId,
      model: req.model.id,
      submitMs,
      pollMs,
      downloadMs,
      postProcessMs,
      totalMs: Date.now() - totalStartMs,
      bytes: storedVideoBytes,
    });
  }

  emitProgress({
    progress: 98,
    stage: '视频成片与封面已生成，正在完成收尾...',
    upstreamStatus: 'completed',
    upstreamTaskId: trackedTaskId,
  });

  const finalDegraded = Array.from(degradedSet);
  return {
    videoFilename,
    posterFilename,
    width: activeDims.width,
    height: activeDims.height,
    durationSeconds: actualDuration,
    sizeBytes: storedVideoBytes,
    ...(finalDegraded.length > 0 ? { degradedFields: finalDegraded } : {}),
  };
}

export async function runImageProvider(
  config: AppConfig,
  req: ImageInferenceRequest,
  options: { db?: DatabaseSync; transport?: UpstreamHttpTransport } = {}
): Promise<{
  artifacts: GeneratedImageArtifact[];
  usedChannelId: string | null;
  upstreamCostCents: number;
  degradedFields?: string[];
}> {
  const channels = resolveChannelCandidates(options.db, req.model);
  if (channels.length > 0) {
    for (const ch of channels) {
      try {
        const artifacts = await executeChannelImage(config, ch, req, options.transport);
        const degradedFields = artifacts.degradedFields;
        return {
          artifacts,
          usedChannelId: ch.id,
          upstreamCostCents: ch.cost_per_unit_cents * artifacts.length,
          ...(degradedFields && degradedFields.length > 0 ? { degradedFields } : {}),
        };
      } catch {
        // 尝试下一备选渠道；绝不将原始上游 URL/Key 泄露给客户
      }
    }
    throw new AppError(
      502,
      'UPSTREAM_GENERATION_FAILED',
      '上游图像推理服务暂时不可用，已自动退还本次消耗，请稍后重试'
    );
  }

  if (req.model.provider_type === 'builtin' || !req.model.upstream_url) {
    const promptRes = buildFlowEffectivePrompt(req.prompt, {
      cameraMotion: req.cameraMotion,
      shotFraming: req.shotFraming,
      aspectRatio: req.aspectRatio,
      referenceImageDescriptions: req.referenceImageDescriptions,
      hasFirstFrame: Boolean(req.firstFrameDataUrl?.trim()),
      hasLastFrame: Boolean(req.lastFrameDataUrl?.trim()),
      hasReferenceImages: Boolean(req.referenceImageDataUrls && req.referenceImageDataUrls.length > 0),
      seed: req.seed,
      nativeSupport: {
        aspectRatio: true,
        seed: true,
        withAudio: true,
      },
    });
    const renderPrompt = buildBuiltinRenderPrompt(promptRes.effectivePrompt, req);
    const artifacts = generateBuiltinImages({
      mediaDir: config.mediaDir,
      jobId: req.jobId,
      outputDir: req.outputDir,
      prompt: renderPrompt,
      style: req.style,
      resolution: req.resolution,
      count: req.count,
    });
    const jobDir = req.outputDir ?? path.join(config.mediaDir, req.jobId);
    const flowMeta = buildBuiltinFlowMetadata(req);
    const flowMetaJson = flowMeta ? JSON.stringify(flowMeta) : null;
    for (const art of artifacts) {
      const fullPath = path.join(jobDir, art.filename);
      if (flowMetaJson) {
        try {
          const origBuf = fs.readFileSync(fullPath);
          const withMeta = injectPngTextMetadata(origBuf, 'PrismForgeFlow', flowMetaJson);
          if (withMeta !== origBuf) {
            fs.writeFileSync(fullPath, withMeta);
            art.sizeBytes = withMeta.length;
          }
        } catch {
          // non-fatal metadata write error
        }
      }
      void ensureImageThumbnail(fullPath, 480).catch(() => {});
    }
    return {
      artifacts,
      usedChannelId: null,
      upstreamCostCents: 0,
      ...(promptRes.degradedFields.length > 0 ? { degradedFields: promptRes.degradedFields } : {}),
    };
  }

  try {
    const apiKey = req.model.upstream_api_key_enc
      ? decryptSecret(req.model.upstream_api_key_enc, config.appMasterKey)
      : '';

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'PrismForge-AI/2.0',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const isOpenAiLegacy = req.model.provider_type === 'openai_compatible';
    const legacyDims = resolveImageSizeForAspectRatio(
      req.resolution,
      req.aspectRatio,
      isOpenAiLegacy ? 'openai_compatible' : 'custom_json'
    );
    const promptRes = buildFlowEffectivePrompt(req.prompt, {
      cameraMotion: req.cameraMotion,
      shotFraming: req.shotFraming,
      aspectRatio: req.aspectRatio,
      referenceImageDescriptions: req.referenceImageDescriptions,
      hasFirstFrame: Boolean(req.firstFrameDataUrl?.trim()),
      hasLastFrame: Boolean(req.lastFrameDataUrl?.trim()),
      hasReferenceImages: Boolean(req.referenceImageDataUrls && req.referenceImageDataUrls.length > 0),
      seed: req.seed,
      nativeSupport: {
        aspectRatio: isOpenAiLegacy,
        withAudio: true,
      },
    });

    const body = isOpenAiLegacy
      ? {
          model: req.model.upstream_model_id || req.model.upstream_model || req.model.id,
          prompt: promptRes.effectivePrompt,
          n: req.count,
          size: legacyDims.size,
        }
      : {
          model: req.model.upstream_model_id || req.model.upstream_model || req.model.id,
          prompt: promptRes.effectivePrompt,
          negative_prompt: req.negativePrompt,
          resolution: req.resolution,
          style: req.style,
          n: req.count,
        };

    const resp = await fetchWithSsrfGuard(
      req.model.upstream_url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      120_000,
      options.transport
    );
    if (!resp.ok) throw new Error(`HTTP_${resp.status}`);

    const payload = (await resp.json()) as {
      data?: Array<{ b64_json?: string; url?: string; width?: number; height?: number }>;
    };
    if (!Array.isArray(payload.data) || payload.data.length === 0) {
      throw new Error('EMPTY_UPSTREAM_DATA');
    }

    const jobDir = req.outputDir ?? path.join(config.mediaDir, req.jobId);
    await fs.promises.mkdir(jobDir, { recursive: true });
    const results: GeneratedImageArtifact[] = [];

    for (let i = 0; i < Math.min(req.count, payload.data.length); i++) {
      const item = payload.data[i];
      let buf: Buffer;
      if (item.b64_json) {
        buf = Buffer.from(item.b64_json.replace(/^data:image\/[a-z+]+;base64,/i, ''), 'base64');
      } else if (item.url) {
        const dl = await fetchWithSsrfGuard(item.url, { method: 'GET' }, 120_000, options.transport);
        if (!dl.ok) throw new Error(`DL_${dl.status}`);
        buf = Buffer.from(await dl.arrayBuffer());
      } else {
        throw new Error('MISSING_IMAGE_DATA');
      }
      const ext = detectImageExtension(buf);
      const filename = `image_${i + 1}${ext}`;
      const destPath = path.join(jobDir, filename);
      await fs.promises.writeFile(destPath, buf);
      const actualDims = await probeImageDimensions(
        buf,
        item.width ?? legacyDims.width,
        item.height ?? legacyDims.height
      );
      void ensureImageThumbnail(destPath, 480).catch(() => {});
      results.push({
        index: i,
        filename,
        width: actualDims.width,
        height: actualDims.height,
        sizeBytes: buf.length,
      });
    }
    return {
      artifacts: results,
      usedChannelId: null,
      upstreamCostCents: 0,
      ...(promptRes.degradedFields.length > 0 ? { degradedFields: promptRes.degradedFields } : {}),
    };
  } catch {
    throw new AppError(
      502,
      'UPSTREAM_GENERATION_FAILED',
      '上游图像推理服务暂时不可用，已自动退还本次消耗，请稍后重试'
    );
  }
}

export async function runVideoProvider(
  config: AppConfig,
  req: VideoInferenceRequest,
  options: {
    db?: DatabaseSync;
    transport?: UpstreamHttpTransport;
    onProgress?: VideoProgressCallback;
  } = {}
): Promise<{
  artifact: GeneratedVideoArtifact;
  usedChannelId: string | null;
  upstreamCostCents: number;
  degradedFields?: string[];
}> {
  const onProgress = options.onProgress ?? req.onProgress;
  const channels = resolveChannelCandidates(options.db, req.model);
  if (channels.length > 0) {
    let sawQueueStalled = false;
    for (const ch of channels) {
      try {
        const artifact = await executeChannelVideo(config, ch, req, options.transport, { onProgress });
        const degradedFields = artifact.degradedFields;
        return {
          artifact,
          usedChannelId: ch.id,
          upstreamCostCents: ch.cost_per_unit_cents * artifact.durationSeconds,
          ...(degradedFields && degradedFields.length > 0 ? { degradedFields } : {}),
        };
      } catch (err) {
        if (err instanceof Error && err.message === 'UPSTREAM_VIDEO_QUEUE_STALLED') {
          sawQueueStalled = true;
        }
        // 自动 failover 至备选渠道
      }
    }
    if (sawQueueStalled) {
      throw new AppError(
        504,
        'UPSTREAM_VIDEO_QUEUE_STALLED',
        '上游视频队列长时间无响应，任务已自动取消并全额退还本次冻结额度，请稍后重试'
      );
    }
    throw new AppError(
      502,
      'UPSTREAM_GENERATION_FAILED',
      '上游视频推理服务暂时不可用，已全额退还本次冻结额度，请稍后重试'
    );
  }

  if (req.model.provider_type === 'builtin' || !req.model.upstream_url) {
    try {
      onProgress?.({ progress: 92, stage: '正在生成高清视频成片...' });
    } catch {
      // ignore callback error
    }
    const promptRes = buildFlowEffectivePrompt(req.prompt, {
      cameraMotion: req.cameraMotion,
      shotFraming: req.shotFraming,
      aspectRatio: req.aspectRatio,
      referenceImageDescriptions: req.referenceImageDescriptions,
      hasFirstFrame: Boolean(req.firstFrameDataUrl?.trim()),
      hasLastFrame: Boolean(req.lastFrameDataUrl?.trim()),
      hasReferenceImages: Boolean(req.referenceImageDataUrls && req.referenceImageDataUrls.length > 0),
      seed: req.seed,
      withAudio: req.withAudio,
      nativeSupport: {
        aspectRatio: !req.aspectRatio || req.aspectRatio === '16:9',
        seed: true,
        withAudio: true,
      },
    });
    const renderPrompt = buildBuiltinRenderPrompt(promptRes.effectivePrompt, req);
    const artifact = generateBuiltinVideo({
      mediaDir: config.mediaDir,
      jobId: req.jobId,
      outputDir: req.outputDir,
      prompt: renderPrompt,
      style: req.style,
      resolution: req.resolution,
      durationSeconds: req.durationSeconds,
    });
    const flowMeta = buildBuiltinFlowMetadata(req);
    if (flowMeta) {
      const flowMetaJson = JSON.stringify(flowMeta);
      const jobDir = req.outputDir ?? path.join(config.mediaDir, req.jobId);
      try {
        const posterPath = path.join(jobDir, artifact.posterFilename);
        const origPoster = fs.readFileSync(posterPath);
        const metaPoster = injectPngTextMetadata(origPoster, 'PrismForgeFlow', flowMetaJson);
        if (metaPoster !== origPoster) {
          fs.writeFileSync(posterPath, metaPoster);
        }
      } catch {
        // non-fatal poster metadata write error
      }
      try {
        const videoPath = path.join(jobDir, artifact.videoFilename);
        const origVideo = fs.readFileSync(videoPath);
        const metaVideo = appendMp4MetadataFreeBox(origVideo, flowMetaJson);
        if (metaVideo !== origVideo) {
          fs.writeFileSync(videoPath, metaVideo);
          artifact.sizeBytes = metaVideo.length;
        }
      } catch {
        // non-fatal video metadata write error
      }
    }
    try {
      onProgress?.({ progress: 98, stage: '视频成片与封面已生成，正在完成收尾...' });
    } catch {
      // ignore callback error
    }
    return {
      artifact,
      usedChannelId: null,
      upstreamCostCents: 0,
      ...(promptRes.degradedFields.length > 0 ? { degradedFields: promptRes.degradedFields } : {}),
    };
  }

  try {
    const apiKey = req.model.upstream_api_key_enc
      ? decryptSecret(req.model.upstream_api_key_enc, config.appMasterKey)
      : '';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'PrismForge-AI/2.0',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const promptRes = buildFlowEffectivePrompt(req.prompt, {
      cameraMotion: req.cameraMotion,
      shotFraming: req.shotFraming,
      aspectRatio: req.aspectRatio,
      referenceImageDescriptions: req.referenceImageDescriptions,
      hasFirstFrame: Boolean(req.firstFrameDataUrl?.trim()),
      hasLastFrame: Boolean(req.lastFrameDataUrl?.trim()),
      hasReferenceImages: Boolean(req.referenceImageDataUrls && req.referenceImageDataUrls.length > 0),
      seed: req.seed,
      withAudio: req.withAudio,
    });

    const resp = await fetchWithSsrfGuard(
      req.model.upstream_url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: req.model.upstream_model_id || req.model.upstream_model || req.model.id,
          prompt: promptRes.effectivePrompt,
          negative_prompt: req.negativePrompt,
          resolution: req.resolution,
          duration_seconds: req.durationSeconds,
          fps: req.fps,
          style: req.style,
        }),
      },
      120_000,
      options.transport
    );
    if (!resp.ok) throw new Error(`HTTP_${resp.status}`);

    const payload = (await resp.json()) as {
      video_b64?: string;
      poster_b64?: string;
      actual_duration_seconds?: number;
      width?: number;
      height?: number;
    };
    const actualDuration =
      typeof payload.actual_duration_seconds === 'number' &&
      Number.isInteger(payload.actual_duration_seconds) &&
      payload.actual_duration_seconds >= 1 &&
      payload.actual_duration_seconds <= req.durationSeconds
        ? payload.actual_duration_seconds
        : req.durationSeconds;

    if (!payload.video_b64) throw new Error('MISSING_VIDEO_B64');

    const isTestEnv = config.nodeEnv === 'test' || process.env.NODE_ENV === 'test';
    const jobDir = req.outputDir ?? path.join(config.mediaDir, req.jobId);
    await fs.promises.mkdir(jobDir, { recursive: true });
    const videoBuf = Buffer.from(payload.video_b64, 'base64');
    const videoPath = path.join(jobDir, 'video.mp4');
    await fs.promises.writeFile(videoPath, videoBuf);

    let storedVideoBytes = videoBuf.length;
    let posterFilename: string | null = null;

    if (payload.poster_b64) {
      posterFilename = 'poster.png';
      const posterPath = path.join(jobDir, posterFilename);
      await fs.promises.writeFile(posterPath, Buffer.from(payload.poster_b64, 'base64'));
      if (!isTestEnv) {
        const remuxRes = await remuxFaststartAsync(videoPath);
        if (remuxRes.sizeBytes > 0) {
          storedVideoBytes = remuxRes.sizeBytes;
        }
        void ensureImageThumbnail(posterPath, 480).catch(() => {});
        scheduleBackgroundVideoCompress(videoPath);
      }
    } else if (!isTestEnv) {
      const extractedPosterFilename = 'poster_frame.jpg';
      const extractedPosterPath = path.join(jobDir, extractedPosterFilename);
      const remuxRes = await remuxFaststartAsync(videoPath);
      if (remuxRes.sizeBytes > 0) {
        storedVideoBytes = remuxRes.sizeBytes;
      }
      const posterRes = await extractVideoPosterAsync(videoPath, extractedPosterPath);
      if (posterRes.ok) {
        posterFilename = extractedPosterFilename;
        void ensureImageThumbnail(extractedPosterPath, 480).catch(() => {});
      }
      scheduleBackgroundVideoCompress(videoPath);
    }

    if (!posterFilename) {
      const generated = generateBuiltinImages({
        mediaDir: config.mediaDir,
        jobId: req.jobId,
        outputDir: jobDir,
        prompt: req.prompt,
        style: req.style,
        resolution: '1024x1024',
        count: 1,
      });
      posterFilename = generated[0].filename;
    }

    return {
      artifact: {
        videoFilename: 'video.mp4',
        posterFilename,
        width: payload.width ?? 1280,
        height: payload.height ?? 720,
        durationSeconds: actualDuration,
        sizeBytes: storedVideoBytes,
      },
      usedChannelId: null,
      upstreamCostCents: 0,
      ...(promptRes.degradedFields.length > 0 ? { degradedFields: promptRes.degradedFields } : {}),
    };
  } catch {
    throw new AppError(
      502,
      'UPSTREAM_GENERATION_FAILED',
      '上游视频推理服务暂时不可用，已全额退还本次冻结额度，请稍后重试'
    );
  }
}

export interface ChannelTestResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  extractedPreview: Record<string, unknown> | null;
  sanitizedSummary: string;
  testedAt: string;
}

/**
 * 运营中心一键上游渠道连通性 / 真实生成实测探测（严格执行 SSRF 校验并落库记录）
 */
export async function testUpstreamChannel(
  db: DatabaseSync,
  config: AppConfig,
  channel: UpstreamChannelRow,
  params: { prompt?: string; model?: string; mode?: 'connectivity' | 'generate' } = {},
  transport?: UpstreamHttpTransport
): Promise<ChannelTestResult> {
  const testedAt = new Date().toISOString();
  const startedMs = Date.now();
  const secretPlain = channel.api_key_encrypted
    ? decryptSecret(channel.api_key_encrypted, config.appMasterKey)
    : '';
  const secrets = secretPlain ? [secretPlain] : [];

  const mode = params.mode ?? (params.prompt ? 'generate' : 'connectivity');
  const unitType: 'image' | 'video' = channel.channel_type === 'video' ? 'video' : 'image';
  const { requestTemplate, responseMapping } = parseChannelTemplates(channel, unitType);
  const headers = buildChannelHeaders(channel, config);

  const effectiveTimeoutMs =
    mode === 'generate'
      ? Math.min(Math.max(channel.timeout_ms, 60_000), 300_000)
      : Math.min(Math.max(channel.timeout_ms, 15_000), 30_000);

  try {
    let resp: globalThis.Response;
    let usedModelsProbe = false;

    if (mode === 'generate') {
      const targetUrl = resolveChannelEndpoint(channel, unitType);
      const isDirectVideos = unitType === 'video' && /\/videos$/i.test(targetUrl.replace(/\/+$/, ''));
      const vars: TemplateVariables = {
        model: params.model || (unitType === 'image' ? 'prism-test-image' : 'prism-test-video'),
        prompt: params.prompt || 'A minimalist crystal prism studio lighting test',
        negative_prompt: '',
        n: 1,
        size: unitType === 'image' ? '1024x1024' : '1280x720',
        width: unitType === 'image' ? 1024 : 1280,
        height: unitType === 'image' ? 1024 : 720,
        duration_seconds: 5,
        seconds: '5',
        resolution: unitType === 'image' ? '1024x1024' : '720p',
        fps: 24,
        style: 'studio',
        aspect_ratio: channel.protocol === 'kling_async' ? '16:9' : undefined,
      };
      const rawBody = renderTemplateValue(requestTemplate, vars);
      const body =
        unitType === 'video' ? normalizeVideoRequestBody(rawBody, vars, isDirectVideos, false) : rawBody;
      resp = await fetchWithSsrfGuard(
        targetUrl,
        { method: 'POST', headers, body: JSON.stringify(body) },
        effectiveTimeoutMs,
        transport,
        channel.auth_header
      );

      // 视频探测同样支持 OpenAI 兼容端点 404/405 自动回退至 `<v1Base>/videos`
      if (unitType === 'video' && (resp.status === 404 || resp.status === 405)) {
        const fallbackUrl = resolveOpenAiVideosFallbackUrl(channel, targetUrl);
        if (fallbackUrl && fallbackUrl !== targetUrl) {
          await resp.text().catch(() => '');
          const fallbackBody = normalizeVideoRequestBody(body, vars, true);
          resp = await fetchWithSsrfGuard(
            fallbackUrl,
            { method: 'POST', headers, body: JSON.stringify(fallbackBody) },
            effectiveTimeoutMs,
            transport,
            channel.auth_header
          );
        }
      }
    } else if (channel.protocol === 'openai_compatible') {
      usedModelsProbe = true;
      const modelsUrl = resolveChannelEndpoint(channel, 'connectivity');
      resp = await fetchWithSsrfGuard(
        modelsUrl,
        { method: 'GET', headers },
        effectiveTimeoutMs,
        transport,
        channel.auth_header
      );
      // 若 /models 返回 404，回退探测原 base_url
      if (resp.status === 404 && modelsUrl !== channel.base_url.trim().replace(/\/+$/, '')) {
        usedModelsProbe = false;
        resp = await fetchWithSsrfGuard(
          channel.base_url,
          { method: 'GET', headers },
          effectiveTimeoutMs,
          transport,
          channel.auth_header
        );
      }
    } else {
      resp = await fetchWithSsrfGuard(
        channel.base_url,
        { method: 'GET', headers },
        effectiveTimeoutMs,
        transport,
        channel.auth_header
      );
    }

    const latencyMs = Date.now() - startedMs;
    const rawText = await resp.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    let extractedPreview: Record<string, unknown> | null = null;
    let availableModels: string[] = [];
    let filteredOutCount = 0;

    if (parsed !== null) {
      if (usedModelsProbe && resp.status >= 200 && resp.status < 300) {
        const rawIds = extractModelIdsFromPayload(parsed);
        availableModels = filterModelsByChannelType(rawIds, channel.channel_type, {
          includePatterns: channel.model_filter_include,
          excludePatterns: channel.model_filter_exclude,
        }).slice(0, 50);
        filteredOutCount = Math.max(0, rawIds.length - availableModels.length);
        extractedPreview = {
          availableModels,
          modelsCount: availableModels.length,
          filteredOutCount,
        };
      } else {
        const urls = extractStrings(parsed, responseMapping.imageUrlsPath || 'data.*.url');
        const b64s = extractStrings(parsed, responseMapping.imageB64Path || 'data.*.b64_json');
        const taskId =
          extractFirstString(parsed, responseMapping.taskIdPath || 'id') ??
          extractFirstString(parsed, 'id') ??
          extractFirstString(parsed, 'task_id') ??
          extractFirstString(parsed, 'data.id') ??
          extractFirstString(parsed, 'data.task_id');
        const videoUrl =
          extractFirstString(parsed, responseMapping.pollVideoUrlPath || 'video_url') ??
          extractFirstString(parsed, 'video_url') ??
          extractFirstString(parsed, 'url') ??
          extractFirstString(parsed, 'output_url');
        extractedPreview = {
          imageUrlsCount: urls.length,
          imageB64Count: b64s.length,
          taskId: taskId ?? null,
          hasVideoUrl: Boolean(videoUrl),
        };
      }
    }

    const ok =
      mode === 'connectivity'
        ? (resp.status >= 200 && resp.status < 300) || (!usedModelsProbe && resp.status === 405)
        : resp.status >= 200 && resp.status < 300;

    let sanitizedSummary: string;
    if (ok) {
      if (usedModelsProbe && availableModels.length > 0) {
        const sampleNames = availableModels.slice(0, 6).join(', ');
        const filterNote = filteredOutCount > 0 ? `，已自动过滤 ${filteredOutCount} 个无关模型` : '';
        sanitizedSummary = `上游连通与鉴权成功（HTTP ${resp.status}，耗时 ${latencyMs}ms，发现 ${availableModels.length} 个模型：${sampleNames}${availableModels.length > 6 ? ' 等' : ''}${filterNote}）`;
      } else {
        sanitizedSummary = `上游探测成功（HTTP ${resp.status}，耗时 ${latencyMs}ms）`;
      }
    } else {
      sanitizedSummary = `上游返回 HTTP ${resp.status}：${sanitizeSummaryText(rawText, secrets) || '无响应体'}`;
    }

    if (usedModelsProbe && availableModels.length > 0) {
      execute(
        db,
        `UPDATE upstream_channels
         SET last_test_status = ?, last_test_latency_ms = ?, last_test_message = ?, last_tested_at = ?,
             discovered_models_json = ?, updated_at = ?
         WHERE id = ?`,
        ok ? 'ok' : 'error',
        latencyMs,
        sanitizedSummary,
        testedAt,
        JSON.stringify(availableModels),
        testedAt,
        channel.id
      );
    } else {
      execute(
        db,
        `UPDATE upstream_channels
         SET last_test_status = ?, last_test_latency_ms = ?, last_test_message = ?, last_tested_at = ?, updated_at = ?
         WHERE id = ?`,
        ok ? 'ok' : 'error',
        latencyMs,
        sanitizedSummary,
        testedAt,
        testedAt,
        channel.id
      );
    }

    return {
      ok,
      httpStatus: resp.status,
      latencyMs,
      extractedPreview,
      sanitizedSummary,
      testedAt,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedMs;
    const isSsrf = err instanceof AppError && err.code === 'SSRF_BLOCKED';
    const detailed = describeNetworkError(err, effectiveTimeoutMs);
    const sanitizedSummary = isSsrf
      ? detailed
      : `探测失败（${latencyMs}ms）：${sanitizeSummaryText(detailed, secrets)}`;

    execute(
      db,
      `UPDATE upstream_channels
       SET last_test_status = 'error', last_test_latency_ms = ?, last_test_message = ?, last_tested_at = ?, updated_at = ?
       WHERE id = ?`,
      latencyMs,
      sanitizedSummary,
      testedAt,
      testedAt,
      channel.id
    );

    if (isSsrf) throw err;

    return {
      ok: false,
      httpStatus: null,
      latencyMs,
      extractedPreview: null,
      sanitizedSummary,
      testedAt,
    };
  }
}

export interface FetchModelsParams {
  baseUrl: string;
  channelType?: UpstreamChannelRow['channel_type'];
  protocol?: UpstreamChannelRow['protocol'];
  authHeader?: string;
  authPrefix?: string;
  apiKey?: string | null;
  channelId?: string | null;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
  modelFilterInclude?: string[] | string | null;
  modelFilterExclude?: string[] | string | null;
  includePatterns?: string[] | string | null;
  excludePatterns?: string[] | string | null;
  skipCacheUpdate?: boolean;
}

export interface FetchModelsResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  models: string[];
  filteredOutCount: number;
  endpointPathHint: string;
  sanitizedSummary: string;
}

function extractModelIdsFromPayload(parsed: unknown): string[] {
  const candidates = [
    ...extractStrings(parsed, 'data.*.id'),
    ...extractStrings(parsed, 'models.*.id'),
    ...extractStrings(parsed, 'models.*.name'),
    ...extractStrings(parsed, 'data.*.name'),
  ];
  if (candidates.length === 0 && parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.data)) {
      for (const item of rec.data) {
        if (typeof item === 'string' && item.trim()) candidates.push(item.trim());
      }
    }
    if (Array.isArray(rec.models)) {
      for (const item of rec.models) {
        if (typeof item === 'string' && item.trim()) candidates.push(item.trim());
      }
    }
  }
  return Array.from(new Set(candidates.map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 120))).slice(0, 100);
}

/**
 * 新建/编辑渠道时一键直拉上游模型列表（支持 channelId 复用加密密钥 + 自动缓存 discovered_models_json）
 */
export async function fetchUpstreamChannelModels(
  db: DatabaseSync,
  config: AppConfig,
  params: FetchModelsParams,
  transport?: UpstreamHttpTransport
): Promise<FetchModelsResult> {
  const startedMs = Date.now();

  let existingChannel: UpstreamChannelRow | undefined;
  if (params.channelId) {
    existingChannel = queryOne<UpstreamChannelRow>(
      db,
      'SELECT * FROM upstream_channels WHERE id = ?',
      params.channelId
    );
    if (!existingChannel) {
      throw new AppError(404, 'CHANNEL_NOT_FOUND', '指定的上游渠道不存在');
    }
  }

  const protocol = params.protocol ?? existingChannel?.protocol ?? 'openai_compatible';
  const authHeader = params.authHeader ?? existingChannel?.auth_header ?? 'Authorization';
  const authPrefix = params.authPrefix !== undefined ? params.authPrefix : (existingChannel?.auth_prefix ?? 'Bearer ');
  const rawBaseUrl = params.baseUrl.trim();

  let plainKey = '';
  if (params.apiKey && params.apiKey.trim().length > 0) {
    plainKey = params.apiKey.trim();
  } else if (existingChannel?.api_key_encrypted) {
    plainKey = decryptSecret(existingChannel.api_key_encrypted, config.appMasterKey);
  }
  const secrets = plainKey ? [plainKey] : [];

  // 构建脱敏安全的出站请求头
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'PrismForge-AI/2.0',
  };
  let mergedCustomHeaders: Record<string, unknown> = {};
  if (existingChannel?.default_headers_json) {
    try {
      mergedCustomHeaders = JSON.parse(existingChannel.default_headers_json) as Record<string, unknown>;
    } catch {
      mergedCustomHeaders = {};
    }
  }
  if (params.defaultHeaders) {
    mergedCustomHeaders = { ...mergedCustomHeaders, ...params.defaultHeaders };
  }
  for (const [k, v] of Object.entries(mergedCustomHeaders)) {
    if (typeof v !== 'string') continue;
    if (!/^[A-Za-z0-9-]+$/.test(k)) continue;
    if (FORBIDDEN_HEADER_NAMES.has(k.toLowerCase())) continue;
    headers[k] = v.slice(0, 512);
  }
  if (plainKey) {
    const safeAuthHeader = /^[A-Za-z0-9-]+$/.test(authHeader) ? authHeader : 'Authorization';
    headers[safeAuthHeader] = `${authPrefix}${plainKey}`;
  }

  const targetUrl = resolveChannelEndpoint({ protocol, base_url: rawBaseUrl }, 'connectivity');
  let endpointPathHint = '/v1/models';
  try {
    endpointPathHint = new URL(targetUrl).pathname || '/';
  } catch {
    endpointPathHint = '/v1/models';
  }

  const timeoutMs = Math.min(Math.max(params.timeoutMs ?? existingChannel?.timeout_ms ?? 20_000, 5_000), 30_000);

  try {
    let resp = await fetchWithSsrfGuard(
      targetUrl,
      { method: 'GET', headers },
      timeoutMs,
      transport,
      authHeader
    );

    // 若 /v1/models 返回 404 且与原地址不同，回退尝试原地址
    const normalizedBase = rawBaseUrl.replace(/\/+$/, '');
    if (resp.status === 404 && targetUrl !== normalizedBase) {
      resp = await fetchWithSsrfGuard(
        normalizedBase,
        { method: 'GET', headers },
        timeoutMs,
        transport,
        authHeader
      );
      try {
        endpointPathHint = new URL(normalizedBase).pathname || '/';
      } catch {
        // keep hint
      }
    }

    const latencyMs = Date.now() - startedMs;
    const rawText = await resp.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    const effectiveChannelType: UpstreamChannelRow['channel_type'] =
      params.channelType ?? existingChannel?.channel_type ?? 'both';
    const effectiveInclude =
      params.includePatterns !== undefined
        ? params.includePatterns
        : params.modelFilterInclude !== undefined
          ? params.modelFilterInclude
          : existingChannel?.model_filter_include;
    const effectiveExclude =
      params.excludePatterns !== undefined
        ? params.excludePatterns
        : params.modelFilterExclude !== undefined
          ? params.modelFilterExclude
          : existingChannel?.model_filter_exclude;

    const rawModels = parsed !== null ? extractModelIdsFromPayload(parsed) : [];
    const models = filterModelsByChannelType(rawModels, effectiveChannelType, {
      includePatterns: effectiveInclude,
      excludePatterns: effectiveExclude,
    });
    const filteredOutCount = Math.max(0, rawModels.length - models.length);
    const ok = resp.status >= 200 && resp.status < 300;

    if (ok && existingChannel && models.length > 0 && !params.skipCacheUpdate) {
      execute(
        db,
        'UPDATE upstream_channels SET discovered_models_json = ?, updated_at = ? WHERE id = ?',
        JSON.stringify(models),
        new Date().toISOString(),
        existingChannel.id
      );
    }

    const filterNote = filteredOutCount > 0 ? `，已按渠道类型过滤 ${filteredOutCount} 个非生图/非视频模型` : '';
    const sanitizedSummary = ok
      ? models.length > 0
        ? `拉取成功（HTTP ${resp.status}，耗时 ${latencyMs}ms，发现 ${models.length} 个模型：${models.slice(0, 6).join(', ')}${models.length > 6 ? ' 等' : ''}${filterNote}）`
        : `接口连通（HTTP ${resp.status}，耗时 ${latencyMs}ms），但未解析到匹配当前渠道类型的可用模型${filterNote}`
      : `上游返回 HTTP ${resp.status}：${sanitizeSummaryText(rawText, secrets) || '无响应体'}`;

    return {
      ok,
      httpStatus: resp.status,
      latencyMs,
      models,
      filteredOutCount,
      endpointPathHint,
      sanitizedSummary,
    };
  } catch (err) {
    if (err instanceof AppError && err.code === 'SSRF_BLOCKED') {
      throw err;
    }
    const latencyMs = Date.now() - startedMs;
    const detailed = describeNetworkError(err, timeoutMs);
    return {
      ok: false,
      httpStatus: null,
      latencyMs,
      models: [],
      filteredOutCount: 0,
      endpointPathHint,
      sanitizedSummary: `拉取失败（${latencyMs}ms）：${sanitizeSummaryText(detailed, secrets)}`,
    };
  }
}
