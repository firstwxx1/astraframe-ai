import {
  ApiError,
  ensureCsrfToken,
  generateIdempotencyKey,
  setCsrfTokenCache,
} from '@/lib/api';
import type { AuthOrg, JobOutputItem } from '@/types/api';
import type {
  FlowAddClipPayload,
  FlowAspectRatio,
  FlowAsset,
  FlowAssetCategory,
  FlowCreateAssetFromJobPayload,
  FlowCreateExportPayload,
  FlowCreateProjectPayload,
  FlowEnhancePayload,
  FlowEnhanceResponse,
  FlowExport,
  FlowExportType,
  FlowExtractFramePayload,
  FlowExtractFrameResponse,
  FlowGeneratePayload,
  FlowGenerateResponse,
  FlowJob,
  FlowJobParams,
  FlowMode,
  FlowProject,
  FlowProjectListResponse,
  FlowSceneClip,
  FlowStoryboardPayload,
  FlowStoryboardResponse,
  FlowStoryboardShot,
  FlowTransition,
  FlowUpdateAssetPayload,
  FlowUpdateClipPayload,
  FlowUpdateProjectPayload,
  FlowUploadAssetMeta,
  FlowWorkspaceData,
} from '@/types/flow';

type AnyRec = Record<string, unknown>;

const VALID_ASPECT_RATIOS: ReadonlySet<FlowAspectRatio> = new Set([
  '16:9',
  '9:16',
  '1:1',
  '4:3',
  '3:4',
]);

const VALID_FLOW_MODES: ReadonlySet<FlowMode | 'standard'> = new Set([
  'text_to_video',
  'frames_to_video',
  'ingredients_to_video',
  'create_image',
  'extend',
  'jump_to',
  'standard',
]);

const VALID_ASSET_CATEGORIES: ReadonlySet<FlowAssetCategory> = new Set([
  'character',
  'object',
  'style',
  'location',
  'frame',
  'extracted_frame',
  'ingredient',
]);

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function bool(v: unknown, fallback = false): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v === 'true' || v === '1';
  return fallback;
}

function asAspectRatio(v: unknown, fallback: FlowAspectRatio = '16:9'): FlowAspectRatio {
  if (typeof v === 'string' && VALID_ASPECT_RATIOS.has(v as FlowAspectRatio)) {
    return v as FlowAspectRatio;
  }
  return fallback;
}

function asFlowMode(v: unknown): FlowMode | 'standard' {
  if (typeof v === 'string' && VALID_FLOW_MODES.has(v as FlowMode | 'standard')) {
    return v as FlowMode | 'standard';
  }
  return 'standard';
}

function asAssetCategory(v: unknown): FlowAssetCategory {
  if (typeof v === 'string' && VALID_ASSET_CATEGORIES.has(v as FlowAssetCategory)) {
    return v as FlowAssetCategory;
  }
  return 'ingredient';
}

function parseJsonObject(val: unknown): AnyRec {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val as AnyRec;
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as AnyRec;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parseStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((x) => String(x)).filter(Boolean);
  }
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x)).filter(Boolean);
    } catch {
      return val
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

function deriveThumbUrl(url: string | null | undefined, width = 480): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return trimmed;
  if (/[?&]variant=thumb(?:&|$)/i.test(trimmed)) return trimmed;
  return `${trimmed}${trimmed.includes('?') ? '&' : '?'}variant=thumb&w=${width}`;
}

function unwrapList<T>(res: unknown, keys: string[]): T[] {
  if (Array.isArray(res)) return res as T[];
  if (res && typeof res === 'object') {
    const rec = res as AnyRec;
    for (const k of keys) {
      if (Array.isArray(rec[k])) return rec[k] as T[];
    }
    if (Array.isArray(rec.data)) return rec.data as T[];
  }
  return [];
}

function normalizeProject(raw: AnyRec): FlowProject {
  const coverUrl = str(raw.cover_url ?? raw.coverUrl) || null;
  return {
    id: str(raw.id),
    org_id: str(raw.org_id ?? raw.orgId),
    user_id: str(raw.user_id ?? raw.userId),
    title: str(raw.title, '未命名作品'),
    description: str(raw.description),
    aspect_ratio: asAspectRatio(raw.aspect_ratio ?? raw.aspectRatio, '16:9'),
    cover_url: coverUrl,
    settings_json: typeof raw.settings_json === 'string' ? raw.settings_json : undefined,
    clip_count:
      raw.clip_count !== undefined || raw.clipCount !== undefined
        ? num(raw.clip_count ?? raw.clipCount)
        : undefined,
    asset_count:
      raw.asset_count !== undefined || raw.assetCount !== undefined
        ? num(raw.asset_count ?? raw.assetCount)
        : undefined,
    job_count:
      raw.job_count !== undefined || raw.jobCount !== undefined
        ? num(raw.job_count ?? raw.jobCount)
        : undefined,
    created_at: str(raw.created_at ?? raw.createdAt, new Date().toISOString()),
    updated_at: str(raw.updated_at ?? raw.updatedAt ?? raw.created_at, new Date().toISOString()),
  };
}

function normalizeAsset(raw: AnyRec): FlowAsset {
  const url = str(raw.url);
  const explicitThumb = str(raw.thumbUrl ?? raw.thumb_url);
  const rawSource = str(raw.source_type ?? raw.sourceType, 'upload');
  const sourceType: FlowAsset['source_type'] =
    rawSource === 'generated' || rawSource === 'extracted_frame' ? rawSource : 'upload';

  return {
    id: str(raw.id),
    project_id: (raw.project_id ?? raw.projectId ?? null) as string | null,
    name: str(raw.name, '未命名素材'),
    category: asAssetCategory(raw.category),
    description: str(raw.description),
    source_type: sourceType,
    source_job_id: (raw.source_job_id ?? raw.sourceJobId ?? null) as string | null,
    mime_type: str(raw.mime_type ?? raw.mimeType, 'image/png'),
    width: num(raw.width),
    height: num(raw.height),
    size_bytes: num(raw.size_bytes ?? raw.sizeBytes),
    url,
    thumbUrl: explicitThumb || (url ? deriveThumbUrl(url, 480) : ''),
    created_at: str(raw.created_at ?? raw.createdAt, new Date().toISOString()),
  };
}

function normalizeJobOutput(raw: AnyRec, unitType?: string): JobOutputItem {
  const url = str(raw.url);
  const mimeType = str(raw.mime_type ?? raw.mimeType) || undefined;
  const itemType = str(raw.type) || undefined;
  const isVideo =
    itemType === 'video' ||
    Boolean(mimeType && mimeType.toLowerCase().startsWith('video/')) ||
    /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url);
  const isImage =
    !isVideo &&
    (itemType === 'image' ||
      Boolean(mimeType && mimeType.toLowerCase().startsWith('image/')) ||
      unitType === 'image' ||
      /\.(png|jpe?g|webp)(\?|$)/i.test(url));

  const explicitThumb = str(raw.thumbUrl ?? raw.thumb_url) || null;
  const thumbUrl = explicitThumb ?? (isImage && url ? deriveThumbUrl(url, 480) : null);

  return {
    ...(raw as unknown as JobOutputItem),
    url,
    mime_type: mimeType,
    type: itemType,
    thumbUrl,
    thumb_url: thumbUrl,
  };
}

function normalizeFlowJobParams(rawParams: unknown, rawParamsJson?: unknown): FlowJobParams {
  const obj = {
    ...parseJsonObject(rawParamsJson),
    ...parseJsonObject(rawParams),
  };
  const rawAspect = obj.aspect_ratio ?? obj.aspectRatio;
  const rawSeed = obj.seed;
  const rawIngredients = obj.ingredient_asset_ids ?? obj.ingredientAssetIds;
  const rawDegraded = obj.degraded_fields ?? obj.degradedFields;

  return {
    ...(rawAspect ? { aspect_ratio: asAspectRatio(rawAspect) } : {}),
    ...(rawSeed !== undefined && rawSeed !== null && Number.isFinite(Number(rawSeed))
      ? { seed: Number(rawSeed) }
      : {}),
    ...(str(obj.camera_motion ?? obj.cameraMotion)
      ? { camera_motion: str(obj.camera_motion ?? obj.cameraMotion) }
      : {}),
    ...(str(obj.shot_framing ?? obj.shotFraming)
      ? { shot_framing: str(obj.shot_framing ?? obj.shotFraming) }
      : {}),
    start_frame_asset_id:
      (obj.start_frame_asset_id ?? obj.startFrameAssetId ?? null) as string | null,
    end_frame_asset_id:
      (obj.end_frame_asset_id ?? obj.endFrameAssetId ?? null) as string | null,
    ...(rawIngredients ? { ingredient_asset_ids: parseStringArray(rawIngredients) } : {}),
    ...(obj.with_audio !== undefined || obj.withAudio !== undefined
      ? { with_audio: bool(obj.with_audio ?? obj.withAudio, true) }
      : {}),
    ...(rawDegraded ? { degraded_fields: parseStringArray(rawDegraded) } : {}),
  };
}

function normalizeFlowJob(raw: AnyRec): FlowJob {
  const unitType = str(raw.unit_type ?? raw.unitType, 'image') as 'image' | 'video';
  const rawOutputs = Array.isArray(raw.outputs) ? (raw.outputs as AnyRec[]) : [];
  const outputs = rawOutputs.map((item) => normalizeJobOutput(item, unitType));

  return {
    ...(raw as unknown as FlowJob),
    id: str(raw.id),
    org_id: str(raw.org_id ?? raw.orgId) || undefined,
    model_id: str(raw.model_id ?? raw.modelId),
    model_name: str(raw.model_name ?? raw.modelName) || undefined,
    unit_type: unitType,
    status: str(raw.status, 'queued'),
    progress: raw.progress !== undefined ? num(raw.progress) : undefined,
    prompt: str(raw.prompt),
    negative_prompt: (raw.negative_prompt ?? raw.negativePrompt ?? null) as string | null,
    resolution: str(raw.resolution, unitType === 'video' ? '1080p' : '1024x1024'),
    requested_quantity: num(raw.requested_quantity ?? raw.requestedQuantity, 1),
    actual_quantity:
      raw.actual_quantity !== undefined && raw.actual_quantity !== null
        ? num(raw.actual_quantity)
        : null,
    estimated_cost_cents: num(raw.estimated_cost_cents ?? raw.estimatedCostCents),
    actual_cost_cents:
      raw.actual_cost_cents !== undefined && raw.actual_cost_cents !== null
        ? num(raw.actual_cost_cents)
        : null,
    frozen_cents: num(raw.frozen_cents ?? raw.frozenCents),
    outputs,
    poster_url: (raw.poster_url ?? raw.posterUrl ?? null) as string | null,
    video_url: (raw.video_url ?? raw.videoUrl ?? null) as string | null,
    error_message: (raw.error_message ?? raw.errorMessage ?? null) as string | null,
    created_at: str(raw.created_at ?? raw.createdAt, new Date().toISOString()),
    completed_at: (raw.completed_at ?? raw.completedAt ?? null) as string | null,
    project_id: (raw.project_id ?? raw.projectId ?? null) as string | null,
    flow_mode: asFlowMode(raw.flow_mode ?? raw.flowMode),
    stack_id: (raw.stack_id ?? raw.stackId ?? null) as string | null,
    parent_job_id: (raw.parent_job_id ?? raw.parentJobId ?? null) as string | null,
    is_favorite: bool(raw.is_favorite ?? raw.isFavorite, false),
    params: normalizeFlowJobParams(raw.params, raw.params_json ?? raw.paramsJson),
  };
}

function normalizeSceneClip(raw: AnyRec): FlowSceneClip {
  const mediaType: 'video' | 'image' =
    str(raw.media_type ?? raw.mediaType, 'video') === 'image' ? 'image' : 'video';
  const durationSec = Math.max(0.5, num(raw.duration_sec ?? raw.durationSec, 5));
  const trimStart = Math.max(0, num(raw.trim_start_sec ?? raw.trimStartSec, 0));
  const trimEnd = Math.min(
    durationSec,
    Math.max(trimStart + 0.1, num(raw.trim_end_sec ?? raw.trimEndSec, durationSec)),
  );
  const rawTransition = str(raw.transition, 'cut');
  const transition: FlowTransition = rawTransition === 'fade' ? 'fade' : 'cut';
  const url = str(raw.url);
  const explicitThumb = str(raw.thumbUrl ?? raw.thumb_url);
  const posterUrl = str(raw.posterUrl ?? raw.poster_url);

  return {
    id: str(raw.id),
    project_id: str(raw.project_id ?? raw.projectId),
    job_id: str(raw.job_id ?? raw.jobId),
    output_index: num(raw.output_index ?? raw.outputIndex, 0),
    media_type: mediaType,
    title: str(raw.title),
    position: num(raw.position, 0),
    duration_sec: durationSec,
    trim_start_sec: trimStart,
    trim_end_sec: trimEnd,
    transition,
    notes: str(raw.notes),
    url,
    thumbUrl: explicitThumb || (mediaType === 'image' && url ? deriveThumbUrl(url, 480) : posterUrl || undefined),
    posterUrl: posterUrl || undefined,
    prompt: str(raw.prompt) || undefined,
    model_name: str(raw.model_name ?? raw.modelName) || undefined,
    created_at: str(raw.created_at ?? raw.createdAt, new Date().toISOString()),
    updated_at: str(raw.updated_at ?? raw.updatedAt ?? raw.created_at, new Date().toISOString()),
  };
}

function normalizeExport(raw: AnyRec): FlowExport {
  const rawType = str(raw.export_type ?? raw.exportType, 'mp4');
  const exportType: FlowExportType = rawType === 'zip' ? 'zip' : 'mp4';
  const rawStatus = str(raw.status, 'queued');
  const status: FlowExport['status'] =
    rawStatus === 'processing' || rawStatus === 'succeeded' || rawStatus === 'failed'
      ? rawStatus
      : 'queued';

  return {
    id: str(raw.id),
    project_id: str(raw.project_id ?? raw.projectId),
    export_type: exportType,
    status,
    progress: Math.max(0, Math.min(100, num(raw.progress, status === 'succeeded' ? 100 : 0))),
    resolution: str(raw.resolution, '1080p'),
    aspect_ratio: str(raw.aspect_ratio ?? raw.aspectRatio, '16:9'),
    fps: num(raw.fps, 24),
    clip_count: num(raw.clip_count ?? raw.clipCount),
    total_duration_sec: num(raw.total_duration_sec ?? raw.totalDurationSec),
    file_size_bytes: num(raw.file_size_bytes ?? raw.fileSizeBytes),
    downloadUrl: (raw.downloadUrl ?? raw.download_url ?? null) as string | null,
    error_message: (raw.error_message ?? raw.errorMessage ?? null) as string | null,
    created_at: str(raw.created_at ?? raw.createdAt, new Date().toISOString()),
    completed_at: (raw.completed_at ?? raw.completedAt ?? null) as string | null,
  };
}

interface FlowRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  rawBody?: Blob | File;
  headers?: Record<string, string>;
  idempotencyKey?: string;
}

async function parseErrorAndThrow(res: Response): Promise<never> {
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => ({}))
    : await res.text().catch(() => '');

  const obj = (typeof data === 'object' && data !== null ? data : {}) as {
    error?: string | { code?: string; message?: string; details?: unknown };
    message?: string;
    code?: string;
    details?: unknown;
  };

  const gatewayFallback =
    res.status === 504
      ? '请求超时（HTTP 504），上游推理耗时较长，请稍后重试'
      : res.status === 502 || res.status === 503
        ? `服务连接繁忙（HTTP ${res.status}），请稍后重试`
        : res.status === 413
          ? '上传内容超出体积限制（单张图片上限 10MB）'
          : `请求失败（HTTP ${res.status}）`;

  const errMsg =
    typeof obj.error === 'string'
      ? obj.error
      : obj.error?.message || obj.message || gatewayFallback;
  const errCode =
    (typeof obj.error === 'object' && obj.error?.code) || obj.code || `HTTP_${res.status}`;
  const errDetails = (typeof obj.error === 'object' && obj.error?.details) || obj.details;

  throw new ApiError(errMsg, res.status, errCode, errDetails);
}

async function flowRequest<T>(
  path: string,
  options: FlowRequestOptions = {},
  retriedCsrf = false,
): Promise<T> {
  const method = options.method ?? 'GET';
  const isMutation = method !== 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };

  let requestBody: BodyInit | undefined;
  if (options.rawBody !== undefined) {
    requestBody = options.rawBody;
    if (!headers['Content-Type']) {
      headers['Content-Type'] = options.rawBody.type || 'application/octet-stream';
    }
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    requestBody = JSON.stringify(options.body);
  }

  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }

  if (isMutation) {
    const token = await ensureCsrfToken(false);
    if (token) {
      headers['X-CSRF-Token'] = token;
    }
  }

  const res = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: requestBody,
  });

  if (res.status === 403 && isMutation && !retriedCsrf) {
    const cloned = res.clone();
    const errBody = (await cloned.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string } | string;
      code?: string;
    };
    const code = typeof errBody.error === 'object' ? errBody.error?.code : errBody.code;
    if ((code || '').toUpperCase().includes('CSRF')) {
      await ensureCsrfToken(true);
      return flowRequest<T>(path, options, true);
    }
  }

  if (res.status === 204) {
    return undefined as T;
  }

  if (!res.ok) {
    await parseErrorAndThrow(res);
  }

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => ({}))
    : await res.text().catch(() => '');

  if (data && typeof data === 'object' && 'csrfToken' in data) {
    setCsrfTokenCache((data as { csrfToken?: string }).csrfToken);
  }

  return data as T;
}

export const flowApi = {
  // ======================== Projects ========================
  async listProjects(): Promise<FlowProjectListResponse> {
    const res = await flowRequest<AnyRec>('/api/flow/projects');
    return {
      projects: unwrapList<AnyRec>(res, ['projects', 'items']).map(normalizeProject),
      ffmpegAvailable: bool(res.ffmpegAvailable ?? res.ffmpeg_available, false),
    };
  },

  async createProject(payload: FlowCreateProjectPayload): Promise<FlowProject> {
    const res = await flowRequest<AnyRec>('/api/flow/projects', {
      method: 'POST',
      body: payload,
    });
    return normalizeProject((res.project ?? res) as AnyRec);
  },

  async getWorkspace(projectId: string): Promise<FlowWorkspaceData> {
    const res = await flowRequest<AnyRec>(`/api/flow/projects/${encodeURIComponent(projectId)}`);
    return {
      project: normalizeProject((res.project ?? {}) as AnyRec),
      jobs: unwrapList<AnyRec>(res.jobs ?? [], ['jobs']).map(normalizeFlowJob),
      assets: unwrapList<AnyRec>(res.assets ?? [], ['assets']).map(normalizeAsset),
      clips: unwrapList<AnyRec>(res.clips ?? [], ['clips']).map(normalizeSceneClip),
      exports: unwrapList<AnyRec>(res.exports ?? [], ['exports']).map(normalizeExport),
      ffmpegAvailable: bool(res.ffmpegAvailable ?? res.ffmpeg_available, false),
    };
  },

  async updateProject(projectId: string, patch: FlowUpdateProjectPayload): Promise<FlowProject> {
    const res = await flowRequest<AnyRec>(`/api/flow/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: patch,
    });
    return normalizeProject((res.project ?? res) as AnyRec);
  },

  async deleteProject(projectId: string): Promise<{ deleted: boolean }> {
    const res = await flowRequest<AnyRec>(`/api/flow/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    });
    return { deleted: bool(res?.deleted, true) };
  },

  async duplicateProject(projectId: string): Promise<FlowProject> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/duplicate`,
      {
        method: 'POST',
        body: {},
      },
    );
    return normalizeProject((res.project ?? res) as AnyRec);
  },

  // ======================== Generation & Favorites ========================
  async generate(
    projectId: string,
    payload: FlowGeneratePayload,
    idempotencyKey?: string,
  ): Promise<FlowGenerateResponse> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/generate`,
      {
        method: 'POST',
        body: payload,
        idempotencyKey: idempotencyKey ?? generateIdempotencyKey('flow'),
      },
    );
    return {
      stack_id: str(res.stack_id ?? res.stackId),
      jobs: unwrapList<AnyRec>(res.jobs ?? [], ['jobs']).map(normalizeFlowJob),
      degraded_fields: parseStringArray(res.degraded_fields ?? res.degradedFields),
      auto_added_clips: unwrapList<AnyRec>(
        res.auto_added_clips ?? res.autoAddedClips ?? [],
        ['clips'],
      ).map(normalizeSceneClip),
      org: (res.org ?? res.organization) as AuthOrg | undefined,
    };
  },

  async toggleFavorite(
    jobId: string,
    isFavorite: boolean,
  ): Promise<{ job_id: string; is_favorite: boolean }> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/jobs/${encodeURIComponent(jobId)}/favorite`,
      {
        method: 'PATCH',
        body: { is_favorite: isFavorite },
      },
    );
    return {
      job_id: str(res.job_id ?? res.jobId, jobId),
      is_favorite: bool(res.is_favorite ?? res.isFavorite, isFavorite),
    };
  },

  async deleteJob(
    jobId: string,
    opts?: { scope?: 'single' | 'stack'; outputIndex?: number },
  ): Promise<{
    deleted: boolean;
    scope: 'single' | 'stack' | 'output';
    deleted_job_ids: string[];
    updated_job: FlowJob | null;
    removed_output_index: number | null;
    removed_clip_ids: string[];
    skipped_active_count: number;
  }> {
    const sp = new URLSearchParams();
    if (opts?.scope === 'stack') {
      sp.set('scope', 'stack');
    }
    if (typeof opts?.outputIndex === 'number' && Number.isFinite(opts.outputIndex)) {
      sp.set('output_index', String(opts.outputIndex));
    }
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const res = await flowRequest<AnyRec>(
      `/api/flow/jobs/${encodeURIComponent(jobId)}${qs}`,
      {
        method: 'DELETE',
      },
    );
    const rawScope = str(res.scope, opts?.scope === 'stack' ? 'stack' : 'single');
    const scope: 'single' | 'stack' | 'output' =
      rawScope === 'stack' || rawScope === 'output' ? rawScope : 'single';
    const rawUpdatedJob = res.updated_job ?? res.updatedJob;
    const rawRemovedIdx = res.removed_output_index ?? res.removedOutputIndex;
    return {
      deleted: bool(res.deleted, true),
      scope,
      deleted_job_ids: parseStringArray(res.deleted_job_ids ?? res.deletedJobIds),
      updated_job:
        rawUpdatedJob && typeof rawUpdatedJob === 'object'
          ? normalizeFlowJob(rawUpdatedJob as AnyRec)
          : null,
      removed_output_index:
        rawRemovedIdx !== undefined &&
        rawRemovedIdx !== null &&
        Number.isFinite(Number(rawRemovedIdx))
          ? Number(rawRemovedIdx)
          : null,
      removed_clip_ids: parseStringArray(res.removed_clip_ids ?? res.removedClipIds),
      skipped_active_count: num(res.skipped_active_count ?? res.skippedActiveCount, 0),
    };
  },

  // ======================== AI Prompt & Storyboard ========================
  async enhancePrompt(payload: FlowEnhancePayload): Promise<FlowEnhanceResponse> {
    const res = await flowRequest<AnyRec>('/api/flow/prompt/enhance', {
      method: 'POST',
      body: payload,
    });
    return {
      enhancedPrompt: str(res.enhancedPrompt ?? res.enhanced_prompt, payload.prompt),
      addedDirectives: parseStringArray(res.addedDirectives ?? res.added_directives),
      notes: str(res.notes),
    };
  },

  async breakdownStoryboard(payload: FlowStoryboardPayload): Promise<FlowStoryboardResponse> {
    const res = await flowRequest<AnyRec>('/api/flow/storyboard/breakdown', {
      method: 'POST',
      body: payload,
    });
    const rawShots = unwrapList<AnyRec>(res.shots ?? [], ['shots']);
    const shots: FlowStoryboardShot[] = rawShots.map((s, i) => {
      const modeVal = str(s.suggestedMode ?? s.suggested_mode, 'text_to_video');
      const suggestedMode: FlowStoryboardShot['suggestedMode'] =
        modeVal === 'frames_to_video' ||
        modeVal === 'ingredients_to_video' ||
        modeVal === 'create_image'
          ? modeVal
          : 'text_to_video';
      return {
        index: num(s.index, i + 1),
        title: str(s.title, `镜头 ${i + 1}`),
        shotFraming: str(s.shotFraming ?? s.shot_framing, 'medium_shot'),
        cameraMotion: str(s.cameraMotion ?? s.camera_motion, 'dolly_in'),
        durationSec: Math.max(2, Math.min(8, num(s.durationSec ?? s.duration_sec, 5))),
        prompt: str(s.prompt),
        suggestedMode,
        ingredientNames: parseStringArray(s.ingredientNames ?? s.ingredient_names),
      };
    });
    return {
      title: str(res.title, '分镜脚本方案'),
      summary: str(res.summary),
      shots,
    };
  },

  // ======================== Assets (Ingredients & Frames) ========================
  async listAssets(params?: {
    project_id?: string;
    category?: FlowAssetCategory | string;
  }): Promise<FlowAsset[]> {
    const sp = new URLSearchParams();
    if (params?.project_id) sp.set('project_id', params.project_id);
    if (params?.category && params.category !== 'all') sp.set('category', params.category);
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const res = await flowRequest<AnyRec>(`/api/flow/assets${qs}`);
    return unwrapList<AnyRec>(res, ['assets', 'items']).map(normalizeAsset);
  },

  async uploadAsset(file: Blob | File, meta: FlowUploadAssetMeta): Promise<FlowAsset> {
    const mime =
      file.type === 'image/png' || file.type === 'image/jpeg' || file.type === 'image/webp'
        ? file.type
        : 'application/octet-stream';
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'X-Asset-Name': encodeURIComponent(meta.name.trim() || '未命名素材'),
      'X-Asset-Category': meta.category,
    };
    if (meta.projectId) {
      headers['X-Project-Id'] = meta.projectId;
    }
    if (meta.description && meta.description.trim()) {
      headers['X-Asset-Description'] = encodeURIComponent(meta.description.trim());
    }

    const res = await flowRequest<AnyRec>('/api/flow/assets/upload', {
      method: 'POST',
      rawBody: file,
      headers,
    });
    return normalizeAsset((res.asset ?? res) as AnyRec);
  },

  async createAssetFromJob(payload: FlowCreateAssetFromJobPayload): Promise<FlowAsset> {
    const res = await flowRequest<AnyRec>('/api/flow/assets/from-job', {
      method: 'POST',
      body: payload,
    });
    return normalizeAsset((res.asset ?? res) as AnyRec);
  },

  async extractFrame(payload: FlowExtractFramePayload): Promise<FlowExtractFrameResponse> {
    const res = await flowRequest<AnyRec>('/api/flow/assets/extract-frame', {
      method: 'POST',
      body: payload,
    });
    const methodVal = str(res.method, 'ffmpeg');
    return {
      asset: normalizeAsset((res.asset ?? res) as AnyRec),
      method: methodVal === 'client_canvas' ? 'client_canvas' : 'ffmpeg',
    };
  },

  async updateAsset(assetId: string, patch: FlowUpdateAssetPayload): Promise<FlowAsset> {
    const res = await flowRequest<AnyRec>(`/api/flow/assets/${encodeURIComponent(assetId)}`, {
      method: 'PATCH',
      body: patch,
    });
    return normalizeAsset((res.asset ?? res) as AnyRec);
  },

  async deleteAsset(assetId: string): Promise<{ deleted: boolean }> {
    const res = await flowRequest<AnyRec>(`/api/flow/assets/${encodeURIComponent(assetId)}`, {
      method: 'DELETE',
    });
    return { deleted: bool(res?.deleted, true) };
  },

  // ======================== Scenebuilder Clips ========================
  async listClips(projectId: string): Promise<FlowSceneClip[]> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/clips`,
    );
    return unwrapList<AnyRec>(res, ['clips', 'items']).map(normalizeSceneClip);
  },

  async addClip(projectId: string, payload: FlowAddClipPayload): Promise<FlowSceneClip> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/clips`,
      {
        method: 'POST',
        body: payload,
      },
    );
    return normalizeSceneClip((res.clip ?? res) as AnyRec);
  },

  async updateClip(
    projectId: string,
    clipId: string,
    patch: FlowUpdateClipPayload,
  ): Promise<FlowSceneClip> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}`,
      {
        method: 'PATCH',
        body: patch,
      },
    );
    return normalizeSceneClip((res.clip ?? res) as AnyRec);
  },

  async reorderClips(projectId: string, clipIds: string[]): Promise<FlowSceneClip[]> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/clips/reorder`,
      {
        method: 'PUT',
        body: { clip_ids: clipIds },
      },
    );
    return unwrapList<AnyRec>(res, ['clips', 'items']).map(normalizeSceneClip);
  },

  async deleteClip(projectId: string, clipId: string): Promise<{ deleted: boolean }> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}`,
      {
        method: 'DELETE',
      },
    );
    return { deleted: bool(res?.deleted, true) };
  },

  // ======================== Exports ========================
  async createExport(projectId: string, payload: FlowCreateExportPayload): Promise<FlowExport> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/exports`,
      {
        method: 'POST',
        body: payload,
      },
    );
    return normalizeExport((res.export ?? res) as AnyRec);
  },

  async listExports(
    projectId: string,
  ): Promise<{ exports: FlowExport[]; ffmpegAvailable: boolean }> {
    const res = await flowRequest<AnyRec>(
      `/api/flow/projects/${encodeURIComponent(projectId)}/exports`,
    );
    return {
      exports: unwrapList<AnyRec>(res, ['exports', 'items']).map(normalizeExport),
      ffmpegAvailable: bool(res.ffmpegAvailable ?? res.ffmpeg_available, false),
    };
  },

  async getExport(exportId: string): Promise<FlowExport> {
    const res = await flowRequest<AnyRec>(`/api/flow/exports/${encodeURIComponent(exportId)}`);
    return normalizeExport((res.export ?? res) as AnyRec);
  },
};
