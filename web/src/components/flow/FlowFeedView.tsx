import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookmarkPlus,
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Film,
  Heart,
  Image as ImageIcon,
  Info,
  Layers,
  Loader2,
  Maximize2,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Search,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import { Skeleton } from '@/components/ui/Skeleton';
import { formatDateTime, getJobStatusMeta } from '@/lib/format';
import type { FlowAssetCategory, FlowJob, FlowMode, FlowSceneClip } from '@/types/flow';
import type { FlowFeedDensity, FlowFeedFilterTab } from './FlowTopBar';
import {
  buildDownloadFilename,
  buildDownloadHref,
  FlowLightboxModal,
  formatCameraMotionLabel,
  formatDegradedFieldsText,
  formatFlowModeLabel,
  formatShotFramingLabel,
  type FlowFeedStack,
  type FlowStackVersion,
} from './FlowLightboxModal';

export type { FlowFeedStack, FlowStackVersion };

export interface FlowFeedViewProps {
  jobs: FlowJob[];
  clips: FlowSceneClip[];
  loading: boolean;
  filterTab?: FlowFeedFilterTab;
  onChangeFilterTab?: (tab: FlowFeedFilterTab) => void;
  searchQuery?: string;
  onChangeSearchQuery?: (q: string) => void;
  density?: FlowFeedDensity;
  onChangeDensity?: (d: FlowFeedDensity) => void;
  onToggleFavorite: (jobId: string, nextVal: boolean) => Promise<void>;
  onDeleteJob?: (
    job: FlowJob,
    opts?: { scope?: 'single' | 'stack'; outputIndex?: number },
  ) => Promise<void>;
  onAddToScene: (job: FlowJob, outputIndex: number) => Promise<void>;
  onSaveAsAsset: (
    job: FlowJob,
    outputIndex: number,
    category?: FlowAssetCategory,
  ) => Promise<void>;
  onUseAsFrame: (
    job: FlowJob,
    outputIndex: number,
    slot: 'start' | 'end',
  ) => Promise<void>;
  onExtractLastFrame: (job: FlowJob, modeAction: 'frame_only' | 'extend') => Promise<void>;
  onJumpTo: (job: FlowJob) => void;
  onReusePrompt: (job: FlowJob) => void;
  onQuickStartPrompt?: (prompt: string, mode: FlowMode) => void;
  onAssetCreated?: () => void | Promise<void>;
}

const FILTER_LABELS: Record<FlowFeedFilterTab, string> = {
  all: '全部',
  video: '视频',
  image: '图像',
  favorite: '仅收藏',
};

const DENSITY_GRID_CLASSES: Record<FlowFeedDensity, string> = {
  large: 'grid-cols-1 lg:grid-cols-2 gap-6',
  standard: 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-5',
  compact: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-4',
};

function buildPosterThumbUrl(
  posterUrl: string | null | undefined,
  explicitThumbUrl?: string | null,
): string | null {
  if (explicitThumbUrl && explicitThumbUrl.trim()) {
    return explicitThumbUrl.trim();
  }
  if (!posterUrl || !posterUrl.trim()) return null;
  const trimmed = posterUrl.trim();
  if (/[?&]variant=thumb(?:&|$)/i.test(trimmed)) {
    return trimmed;
  }
  const pathOnly = trimmed.split('?')[0].split('#')[0];
  if (
    /(?:^\/api\/media\/|^https?:\/\/[^/]+\/api\/media\/)/i.test(pathOnly) &&
    /\.(?:jpe?g|png|webp)$/i.test(pathOnly)
  ) {
    const sep = trimmed.includes('?') ? '&' : '?';
    return `${trimmed}${sep}variant=thumb&w=480`;
  }
  return trimmed;
}

function hasRealVideoPosterFrame(posterUrl: string | null | undefined): boolean {
  if (!posterUrl) return false;
  const pathOnly = posterUrl.split('?')[0].split('#')[0];
  return /(?:^|\/)poster_frame\.(?:jpe?g|png|webp)$/i.test(pathOnly);
}

function formatElapsedDuration(
  createdAt: string | null | undefined,
  nowMs: number,
): string | null {
  if (!createdAt || !nowMs) return null;
  const startMs = new Date(createdAt).getTime();
  if (!Number.isFinite(startMs)) return null;
  const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function buildVersionsForJob(job: FlowJob): FlowStackVersion[] {
  const mediaType: 'image' | 'video' = job.unit_type === 'video' ? 'video' : 'image';
  const outputs = Array.isArray(job.outputs) ? job.outputs : [];

  if (outputs.length > 0) {
    return outputs.map((out, idx) => {
      const outputIndex = typeof out.index === 'number' ? out.index : idx;
      const fullUrl = out.url || (mediaType === 'video' ? job.video_url || '' : '');
      const thumbUrl = out.thumbUrl || out.thumb_url || '';
      const posterUrl =
        job.poster_url || (mediaType === 'video' && thumbUrl ? thumbUrl : null);
      const posterThumbUrl =
        mediaType === 'video' ? buildPosterThumbUrl(posterUrl, job.poster_thumb_url) : null;
      const previewUrl =
        mediaType === 'image' ? thumbUrl || fullUrl : posterThumbUrl || posterUrl || thumbUrl || '';

      return {
        key: `${job.id}:${outputIndex}`,
        job,
        outputIndex,
        output: out,
        mediaType,
        previewUrl,
        fullUrl,
        posterUrl,
        width: out.width,
        height: out.height,
        durationSeconds: out.duration_seconds,
      };
    });
  }

  const fallbackFull = mediaType === 'video' ? job.video_url || '' : '';
  const fallbackPoster = job.poster_url || null;
  const fallbackPosterThumb =
    mediaType === 'video' ? buildPosterThumbUrl(fallbackPoster, job.poster_thumb_url) : null;
  return [
    {
      key: `${job.id}:0`,
      job,
      outputIndex: 0,
      output: null,
      mediaType,
      previewUrl: fallbackPosterThumb || fallbackPoster || fallbackFull,
      fullUrl: fallbackFull,
      posterUrl: fallbackPoster,
      durationSeconds: mediaType === 'video' ? job.actual_quantity ?? job.requested_quantity : undefined,
    },
  ];
}

function buildFeedStacks(jobs: FlowJob[]): FlowFeedStack[] {
  const groups = new Map<string, FlowJob[]>();
  const order: string[] = [];

  for (const job of jobs) {
    const rawStack = typeof job.stack_id === 'string' ? job.stack_id.trim() : '';
    const stackKey = rawStack ? `stack:${rawStack}` : `job:${job.id}`;
    const existing = groups.get(stackKey);
    if (existing) {
      existing.push(job);
    } else {
      groups.set(stackKey, [job]);
      order.push(stackKey);
    }
  }

  const stacks: FlowFeedStack[] = [];

  for (const stackKey of order) {
    const stackJobs = groups.get(stackKey) ?? [];
    if (stackJobs.length === 0) continue;

    // Sort jobs inside a stack stably (oldest first -> Version 1 stays Version 1)
    const orderedJobs = [...stackJobs].sort((a, b) => {
      const ta = new Date(a.created_at).getTime();
      const tb = new Date(b.created_at).getTime();
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
        return ta - tb;
      }
      return a.id.localeCompare(b.id);
    });

    const versions: FlowStackVersion[] = [];
    for (const j of orderedJobs) {
      versions.push(...buildVersionsForJob(j));
    }

    let latestCreatedAt = stackJobs[0].created_at;
    let latestMs = new Date(latestCreatedAt).getTime();
    for (const j of stackJobs) {
      const ms = new Date(j.created_at).getTime();
      if (Number.isFinite(ms) && (!Number.isFinite(latestMs) || ms > latestMs)) {
        latestMs = ms;
        latestCreatedAt = j.created_at;
      }
    }

    const activeCount = versions.filter(
      (v) => v.job.status === 'queued' || v.job.status === 'processing',
    ).length;
    const succeededCount = versions.filter((v) => v.job.status === 'succeeded').length;
    const failedCount = versions.filter((v) => v.job.status === 'failed').length;
    const hasFavorite = stackJobs.some((j) => Boolean(j.is_favorite));
    const unitType: 'image' | 'video' = orderedJobs[0].unit_type === 'video' ? 'video' : 'image';
    const stackId =
      typeof orderedJobs[0].stack_id === 'string' && orderedJobs[0].stack_id.trim()
        ? orderedJobs[0].stack_id.trim()
        : null;

    stacks.push({
      stackKey,
      stackId,
      versions,
      unitType,
      latestCreatedAt,
      hasFavorite,
      activeCount,
      succeededCount,
      failedCount,
    });
  }

  // Sort stacks newest first
  stacks.sort((a, b) => {
    const ta = new Date(a.latestCreatedAt).getTime();
    const tb = new Date(b.latestCreatedAt).getTime();
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return tb - ta;
    }
    return 0;
  });

  return stacks;
}

function getClipPositionLabel(
  clips: FlowSceneClip[],
  jobId: string,
  outputIndex: number,
): string | null {
  const idx = clips.findIndex(
    (c) => c.job_id === jobId && (c.output_index ?? 0) === outputIndex,
  );
  if (idx === -1) return null;
  const pos = typeof clips[idx].position === 'number' ? clips[idx].position + 1 : idx + 1;
  return `#${String(pos).padStart(2, '0')}`;
}

interface FlowFeedStackCardProps {
  stack: FlowFeedStack;
  activeIndex: number;
  density: FlowFeedDensity;
  clips: FlowSceneClip[];
  activeNowMs: number;
  onSelectVersion: (stackKey: string, nextIndex: number) => void;
  onOpenLightbox: (stackKey: string) => void;
  onToggleFavorite: (jobId: string, nextVal: boolean) => Promise<void>;
  onDeleteJob?: (
    job: FlowJob,
    opts?: { scope?: 'single' | 'stack'; outputIndex?: number },
  ) => Promise<void>;
  onAddToScene: (job: FlowJob, outputIndex: number) => Promise<void>;
  onSaveAsAsset: (
    job: FlowJob,
    outputIndex: number,
    category?: FlowAssetCategory,
  ) => Promise<void>;
  onUseAsFrame: (
    job: FlowJob,
    outputIndex: number,
    slot: 'start' | 'end',
  ) => Promise<void>;
  onExtractLastFrame: (job: FlowJob, modeAction: 'frame_only' | 'extend') => Promise<void>;
  onJumpTo: (job: FlowJob) => void;
  onReusePrompt: (job: FlowJob) => void;
}

const FlowFeedStackCard = React.memo(function FlowFeedStackCard({
  stack,
  activeIndex,
  density,
  clips,
  activeNowMs,
  onSelectVersion,
  onOpenLightbox,
  onToggleFavorite,
  onDeleteJob,
  onAddToScene,
  onSaveAsAsset,
  onUseAsFrame,
  onExtractLastFrame,
  onJumpTo,
  onReusePrompt,
}: FlowFeedStackCardProps) {
  const mediaViewportRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const deleteAnchorRef = useRef<HTMLDivElement | null>(null);
  const isPointerInsideRef = useRef(false);
  const [isHoverPlaying, setIsHoverPlaying] = useState(false);
  const [hoverActivated, setHoverActivated] = useState(false);
  const [isNearViewport, setIsNearViewport] = useState<boolean>(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showDegradedPopover, setShowDegradedPopover] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const versions = stack.versions;
  const safeIndex = Math.min(Math.max(0, activeIndex), Math.max(0, versions.length - 1));
  const version = versions[safeIndex];
  const job = version.job;
  const isMultiVersion = versions.length > 1;
  const isVideo = version.mediaType === 'video';
  const isSucceeded = job.status === 'succeeded';
  const isActive = job.status === 'queued' || job.status === 'processing';
  const isFailed = job.status === 'failed';

  const params = job.params ?? {};
  const degradedFields = Array.isArray(params.degraded_fields) ? params.degraded_fields : [];
  const cameraLabel = formatCameraMotionLabel(params.camera_motion);
  const framingLabel = formatShotFramingLabel(params.shot_framing);
  const clipBadgePos = getClipPositionLabel(clips, job.id, version.outputIndex);
  const statusMeta = getJobStatusMeta(job.status);

  const posterThumbUrl = isVideo
    ? buildPosterThumbUrl(version.posterUrl, job.poster_thumb_url)
    : null;
  const hasRealPosterFrame =
    isVideo &&
    hasRealVideoPosterFrame(version.posterUrl || job.poster_thumb_url);
  const videoPreload: 'none' | 'metadata' | 'auto' = hoverActivated
    ? 'auto'
    : hasRealPosterFrame
      ? 'none'
      : isNearViewport
        ? 'metadata'
        : 'none';

  const rawUpstreamStatus =
    typeof params.upstream_status === 'string'
      ? params.upstream_status.trim().toLowerCase()
      : '';
  const isUpstreamQueued =
    job.status === 'queued' ||
    rawUpstreamStatus === 'queued' ||
    rawUpstreamStatus === 'pending' ||
    rawUpstreamStatus === 'waiting' ||
    rawUpstreamStatus === 'submitted';
  const activeStatusLabel = isUpstreamQueued ? '上游排队等待中' : statusMeta.label;
  const upstreamStageText =
    typeof params.upstream_stage === 'string' && params.upstream_stage.trim()
      ? params.upstream_stage.trim()
      : '';
  const elapsedText = isActive ? formatElapsedDuration(job.created_at, activeNowMs) : null;

  const isPortrait =
    (typeof version.height === 'number' &&
      typeof version.width === 'number' &&
      version.height > version.width) ||
    params.aspect_ratio === '9:16' ||
    params.aspect_ratio === '3:4';

  const durationSec = isVideo
    ? Math.round(version.durationSeconds || job.actual_quantity || job.requested_quantity || 5)
    : null;
  const downloadHref = buildDownloadHref(version.fullUrl);
  const downloadFilename = buildDownloadFilename(job, version.outputIndex, version.mediaType);

  useEffect(() => {
    isPointerInsideRef.current = false;
    setIsHoverPlaying(false);
    setHoverActivated(false);
    setShowDegradedPopover(false);
    setShowDeleteConfirm(false);
  }, [version.key]);

  useEffect(() => {
    if (!isVideo || !isSucceeded || hasRealPosterFrame || isNearViewport) return;
    if (typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }
    const target = mediaViewportRef.current;
    if (!target) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [isVideo, isSucceeded, hasRealPosterFrame, isNearViewport, version.key]);

  useEffect(() => {
    if (!showDeleteConfirm) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && deleteAnchorRef.current?.contains(target)) return;
      setShowDeleteConfirm(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setShowDeleteConfirm(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [showDeleteConfirm]);

  const handleVideoMouseEnter = useCallback(() => {
    if (!isVideo || !isSucceeded || !version.fullUrl) return;
    const el = videoRef.current;
    if (!el) return;
    isPointerInsideRef.current = true;
    setHoverActivated(true);
    el.preload = 'auto';
    el.muted = true;
    const playPromise = el.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise
        .then(() => {
          if (isPointerInsideRef.current) {
            setIsHoverPlaying(true);
          } else {
            el.pause();
          }
        })
        .catch(() => {
          // Ignore browser autoplay policy interruptions
        });
    } else if (isPointerInsideRef.current) {
      setIsHoverPlaying(true);
    }
  }, [isVideo, isSucceeded, version.fullUrl]);

  const handleVideoMouseLeave = useCallback(() => {
    isPointerInsideRef.current = false;
    const el = videoRef.current;
    if (el) {
      el.pause();
      try {
        el.currentTime = 0;
      } catch {
        // Ignore seek reset if metadata hasn't loaded yet
      }
    }
    setIsHoverPlaying(false);
  }, []);

  const runAction = useCallback(async (actionKey: string, fn: () => Promise<void>) => {
    setBusyAction(actionKey);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  }, []);

  const handlePrevVersion = (e: React.MouseEvent) => {
    e.stopPropagation();
    const prevIdx = (safeIndex - 1 + versions.length) % versions.length;
    onSelectVersion(stack.stackKey, prevIdx);
  };

  const handleNextVersion = (e: React.MouseEvent) => {
    e.stopPropagation();
    const nextIdx = (safeIndex + 1) % versions.length;
    onSelectVersion(stack.stackKey, nextIdx);
  };

  const isCompact = density === 'compact';
  const isMultiOutputSingleJob = (job.outputs?.length ?? 0) > 1;
  const canDeleteStack =
    isMultiVersion &&
    stack.versions.some(
      (v) => v.job.status !== 'queued' && v.job.status !== 'processing',
    );
  const deleteSingleOpts = isMultiOutputSingleJob
    ? ({ scope: 'single', outputIndex: version.outputIndex } as const)
    : ({ scope: 'single' } as const);
  const deleteStackOpts =
    isMultiOutputSingleJob && !stack.stackId
      ? ({ scope: 'single' } as const)
      : ({ scope: 'stack' } as const);

  return (
    <div
      className={`relative ${isMultiVersion ? 'pt-2' : ''} ${
        showDeleteConfirm || showDegradedPopover ? 'z-30' : ''
      }`}
    >
      {/* Layered physical card stack visual indicator for Version Stacking */}
      {isMultiVersion && (
        <>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-4 top-0 h-5 rounded-t-[18px] border border-slate-200/80 bg-slate-100/80"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-2 top-1 h-5 rounded-t-[19px] border border-slate-200/90 bg-white/90 shadow-soft"
          />
        </>
      )}

      <article className="group relative flex flex-col overflow-visible rounded-[20px] border border-slate-900/[0.08] bg-white shadow-panel transition-all duration-200 hover:-translate-y-0.5 hover:border-slate-900/[0.15] hover:shadow-panel-hover">
        {/* Media Viewport */}
        <div
          ref={mediaViewportRef}
          role="button"
          tabIndex={0}
          onClick={() => onOpenLightbox(stack.stackKey)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onOpenLightbox(stack.stackKey);
            }
          }}
          onMouseEnter={handleVideoMouseEnter}
          onMouseLeave={handleVideoMouseLeave}
          aria-label={`打开审片灯箱：${job.prompt?.slice(0, 40) || '成片预览'}`}
          className={`relative w-full cursor-pointer overflow-hidden rounded-t-[20px] bg-[#F1F4F8] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/40 ${
            density === 'large' ? 'aspect-[16/10]' : 'aspect-[4/3]'
          }`}
        >
          {/* Media Content by Status */}
          {isSucceeded && (version.previewUrl || version.fullUrl) ? (
            isVideo ? (
              <>
                <video
                  key={version.key}
                  ref={videoRef}
                  src={version.fullUrl}
                  poster={posterThumbUrl || undefined}
                  muted
                  loop
                  playsInline
                  preload={videoPreload}
                  className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.02]"
                />
                {/* Subtle center play indicator when idle */}
                {!isHoverPlaying && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#0B1220]/[0.05] transition-opacity duration-200">
                    <span className="flex h-11 w-11 items-center justify-center rounded-full border border-white/80 bg-white/90 text-[#0B1220] shadow-panel backdrop-blur-md">
                      <Play className="h-4 w-4 translate-x-[1px] fill-[#0B1220]" />
                    </span>
                  </div>
                )}
              </>
            ) : (
              <img
                key={version.key}
                src={version.previewUrl}
                alt={job.prompt}
                loading="lazy"
                decoding="async"
                className={`h-full w-full object-cover ${
                  isPortrait ? 'object-top' : 'object-center'
                } transition-transform duration-500 group-hover:scale-[1.03]`}
              />
            )
          ) : isActive ? (
            /* Aurora Blue Breathing Skeleton + Real-Time Progress */
            <div className="relative flex h-full w-full flex-col items-center justify-center overflow-hidden bg-gradient-to-br from-[#EFF6FF] via-[#F8FAFC] to-[#E0F2FE] p-5 text-center">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -top-12 -right-12 h-40 w-40 animate-pulse rounded-full bg-blue-300/25 blur-2xl"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -bottom-10 -left-10 h-36 w-36 animate-pulse rounded-full bg-sky-300/25 blur-2xl"
              />
              <div className="relative z-10 flex w-full max-w-[240px] flex-col items-center">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-blue-200/80 bg-white/95 text-[#2563EB] shadow-soft">
                  <Loader2 className="h-5 w-5 animate-spin" />
                </div>
                <p className="text-xs font-bold text-[#0B1220]">
                  {activeStatusLabel}
                  {typeof job.progress === 'number' && job.progress > 0 ? (
                    <span className="ml-1 text-[#2563EB] pf-num">{Math.round(job.progress)}%</span>
                  ) : null}
                </p>
                <p className="mt-1 text-[11px] text-slate-500">
                  {job.model_name || job.model_id} · {job.resolution || '高清'}
                  {isVideo && durationSec ? ` · ${durationSec}s` : ''}
                </p>
                <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-blue-100/90">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#2563EB] to-[#38BDF8] transition-all duration-500"
                    style={{
                      width: `${Math.max(
                        10,
                        Math.min(96, job.progress ?? (isUpstreamQueued ? 14 : 42)),
                      )}%`,
                    }}
                  />
                </div>
                {elapsedText && (
                  <span className="mt-2 inline-flex items-center gap-1 rounded-full border border-blue-200/80 bg-white/90 px-2.5 py-0.5 text-[10.5px] font-semibold text-[#1D4ED8] shadow-soft pf-num">
                    <Clock className="h-3 w-3 text-[#2563EB]" />
                    已耗时 {elapsedText}
                  </span>
                )}
                <p
                  className="mt-1.5 line-clamp-1 max-w-full text-[11px] text-slate-400"
                  title={upstreamStageText || undefined}
                >
                  {upstreamStageText
                    ? upstreamStageText
                    : isUpstreamQueued
                      ? '上游算力队列调度中，即将开始渲染'
                      : isVideo
                        ? '云端逐帧渲染中，成片自动刷新'
                        : '正在高精绘制，请稍候'}
                </p>
              </div>
            </div>
          ) : isFailed ? (
            /* Failed Card State with Clear Error & One-Click Retry */
            <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-rose-50/85 via-white to-rose-50/50 p-5 text-center">
              <div className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-2xl border border-rose-200/80 bg-white text-rose-600 shadow-soft">
                <AlertCircle className="h-5 w-5" />
              </div>
              <p className="text-xs font-bold text-[#0B1220]">生成未能完成</p>
              <p
                className="mt-1 line-clamp-2 max-w-[260px] text-[11px] leading-relaxed text-slate-600"
                title={job.error_message || undefined}
              >
                {job.error_message || '上游推理引擎暂时返回异常，已自动保护并退还额度。'}
              </p>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onReusePrompt(job);
                }}
                className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[#0B1220] px-3.5 py-1.5 text-xs font-semibold text-white shadow-soft transition-colors hover:bg-[#1E293B]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                一键重试
              </button>
            </div>
          ) : (
            <div className="flex h-full w-full items-center justify-center text-slate-400">
              {isVideo ? <Film className="h-8 w-8" /> : <ImageIcon className="h-8 w-8" />}
            </div>
          )}

          {/* Top-Left Overlay: Favorite Heart, Zoom Button & In-Scene Badge */}
          <div className="absolute left-2.5 top-2.5 z-10 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busyAction === 'favorite'}
              onClick={(e) => {
                e.stopPropagation();
                void runAction('favorite', () => onToggleFavorite(job.id, !job.is_favorite));
              }}
              aria-label={job.is_favorite ? '取消收藏' : '收藏成片'}
              title={job.is_favorite ? '取消收藏' : '收藏成片'}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-full border backdrop-blur-md transition-all ${
                job.is_favorite
                  ? 'border-rose-200 bg-white/95 text-rose-500 shadow-soft'
                  : 'border-slate-200/80 bg-white/85 text-slate-600 hover:bg-white hover:text-rose-500 shadow-soft'
              }`}
            >
              <Heart className={`h-3.5 w-3.5 ${job.is_favorite ? 'fill-rose-500 text-rose-500' : ''}`} />
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenLightbox(stack.stackKey);
              }}
              aria-label="放大审片灯箱"
              title="灯箱放大审片"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-slate-200/80 bg-white/85 text-slate-600 shadow-soft backdrop-blur-md transition-all hover:bg-white hover:text-[#2563EB]"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>

            {clipBadgePos && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200/90 bg-white/95 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 shadow-soft backdrop-blur-md">
                <CheckCircle2 className="h-3 w-3 text-[#059669]" />
                已在分镜中 {clipBadgePos}
              </span>
            )}
          </div>

          {/* Top-Right Overlay: Version Stacking Switcher Pill */}
          <div className="absolute right-2.5 top-2.5 z-10 flex items-center gap-1.5">
            {isMultiVersion ? (
              <div
                onClick={(e) => e.stopPropagation()}
                className="inline-flex items-center gap-0.5 rounded-full border border-slate-200/90 bg-white/95 px-1 py-0.5 text-[11px] font-semibold text-[#0B1220] shadow-soft backdrop-blur-md"
              >
                <button
                  type="button"
                  onClick={handlePrevVersion}
                  aria-label="切换上一版本"
                  className="rounded-full p-0.5 text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="inline-flex items-center gap-1 px-1 pf-num">
                  <Layers className="h-3 w-3 text-[#2563EB]" />
                  版本 {safeIndex + 1} / {versions.length}
                </span>
                <button
                  type="button"
                  onClick={handleNextVersion}
                  aria-label="切换下一版本"
                  className="rounded-full p-0.5 text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full border border-slate-200/80 bg-white/90 px-2 py-0.5 text-[11px] font-medium text-slate-700 shadow-soft backdrop-blur-md">
                {isVideo ? (
                  <Film className="h-3 w-3 text-[#2563EB]" />
                ) : (
                  <ImageIcon className="h-3 w-3 text-[#2563EB]" />
                )}
                {formatFlowModeLabel(job.flow_mode)}
              </span>
            )}
          </div>

          {/* Bottom-Left Overlay: Video Duration / Resolution / Audio / Hover Preview Badges */}
          {isSucceeded && (
            <div className="pointer-events-none absolute bottom-2.5 left-2.5 z-10 flex flex-wrap items-center gap-1">
              {isVideo && durationSec && (
                <span className="inline-flex items-center gap-1 rounded-full border border-slate-200/80 bg-white/92 px-2 py-0.5 text-[11px] font-semibold text-[#0B1220] shadow-soft backdrop-blur-md pf-num">
                  {isHoverPlaying && (
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#2563EB]" />
                  )}
                  {durationSec}s
                </span>
              )}
              {job.resolution && (
                <span className="rounded-full border border-slate-200/80 bg-white/92 px-2 py-0.5 text-[11px] font-medium text-slate-700 shadow-soft backdrop-blur-md pf-num">
                  {job.resolution}
                </span>
              )}
              {params.aspect_ratio && (
                <span className="rounded-full border border-slate-200/80 bg-white/92 px-2 py-0.5 text-[11px] font-medium text-slate-600 shadow-soft backdrop-blur-md pf-num">
                  {params.aspect_ratio}
                </span>
              )}
              {isVideo && (
                <span
                  className="inline-flex items-center gap-0.5 rounded-full border border-slate-200/80 bg-white/92 px-2 py-0.5 text-[11px] font-medium text-slate-700 shadow-soft backdrop-blur-md"
                  title={params.with_audio === false ? '静音视频' : '包含原生音效'}
                >
                  {params.with_audio === false ? (
                    <>
                      <VolumeX className="h-3 w-3 text-slate-400" />
                      静音
                    </>
                  ) : (
                    <>
                      <Volume2 className="h-3 w-3 text-[#2563EB]" />
                      音效
                    </>
                  )}
                </span>
              )}
            </div>
          )}

          {/* Bottom-Center/Right Overlay: Version Stacking Quick Dots */}
          {isMultiVersion && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute bottom-2.5 right-2.5 z-10 flex items-center gap-1 rounded-full border border-slate-200/85 bg-white/92 px-2 py-1 shadow-soft backdrop-blur-md"
            >
              {versions.map((ver, idx) => {
                const isSelected = idx === safeIndex;
                const dotColor = isSelected
                  ? 'w-4 bg-[#2563EB]'
                  : ver.job.status === 'failed'
                    ? 'w-1.5 bg-rose-400 hover:bg-rose-500'
                    : ver.job.status === 'queued' || ver.job.status === 'processing'
                      ? 'w-1.5 bg-sky-400 animate-pulse'
                      : 'w-1.5 bg-slate-300 hover:bg-slate-500';
                return (
                  <button
                    key={ver.key}
                    type="button"
                    onClick={() => onSelectVersion(stack.stackKey, idx)}
                    aria-label={`选择版本 ${idx + 1}`}
                    title={`版本 ${idx + 1}`}
                    className={`h-1.5 rounded-full transition-all ${dotColor}`}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* Card Body: Prompt, Tags & Degraded Info */}
        <div className={`flex flex-1 flex-col ${isCompact ? 'p-3' : 'p-3.5'}`}>
          <div className="flex items-start justify-between gap-2">
            <p
              onClick={() => onOpenLightbox(stack.stackKey)}
              className="line-clamp-2 flex-1 cursor-pointer text-xs font-medium leading-relaxed text-[#0B1220] transition-colors hover:text-[#2563EB]"
              title={job.prompt}
            >
              {job.prompt || '未命名生成作品'}
            </p>
          </div>

          {/* Metadata Micro-Badges */}
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
            <span className="max-w-[140px] truncate rounded-md bg-[#F1F4F8] px-1.5 py-0.5 font-medium text-slate-700">
              {job.model_name || job.model_id}
            </span>

            {cameraLabel && (
              <span className="max-w-[130px] truncate rounded-md bg-[#EEF2FF] px-1.5 py-0.5 font-medium text-[#1D4ED8]">
                {cameraLabel.split(' (')[0]}
              </span>
            )}

            {framingLabel && !isCompact && (
              <span className="max-w-[110px] truncate rounded-md bg-[#F1F4F8] px-1.5 py-0.5 text-slate-600">
                {framingLabel.split(' (')[0]}
              </span>
            )}

            {degradedFields.length > 0 && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowDegradedPopover((v) => !v)}
                  onMouseEnter={() => setShowDegradedPopover(true)}
                  onMouseLeave={() => setShowDegradedPopover(false)}
                  title={`当前上游通道已自动兼容适配部分高级参数（${formatDegradedFieldsText(degradedFields)}）`}
                  className="inline-flex items-center gap-1 rounded-md border border-sky-200/90 bg-sky-50/90 px-1.5 py-0.5 font-medium text-sky-700 transition-colors hover:bg-sky-100/80"
                >
                  <Info className="h-3 w-3 shrink-0 text-[#2563EB]" />
                  <span>参数已适配</span>
                </button>
                {showDegradedPopover && (
                  <div className="absolute bottom-full left-0 z-20 mb-1.5 w-60 rounded-xl border border-slate-200 bg-white p-2.5 text-[11px] leading-relaxed text-slate-600 shadow-panel-hover">
                    <p className="font-semibold text-[#0B1220]">上游通道兼容提示</p>
                    <p className="mt-0.5">
                      当前上游通道已自动兼容适配部分高级参数（{formatDegradedFieldsText(degradedFields)}）。
                    </p>
                  </div>
                )}
              </div>
            )}

            <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-slate-400 pf-num">
              <Clock className="h-3 w-3" />
              {formatDateTime(job.created_at).slice(5, 16)}
            </span>
          </div>

          {/* One-Click Flow Linkage Action Bar */}
          <div className="mt-3 space-y-2 border-t border-slate-100 pt-2.5">
            {isSucceeded && !isVideo && (
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('start_frame', () =>
                      onUseAsFrame(job, version.outputIndex, 'start'),
                    )
                  }
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200/90 bg-[#F8F9FB] px-2 py-1.5 text-[11px] font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                >
                  {busyAction === 'start_frame' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ArrowRight className="h-3 w-3 text-[#2563EB]" />
                  )}
                  设为首帧
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('end_frame', () =>
                      onUseAsFrame(job, version.outputIndex, 'end'),
                    )
                  }
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200/90 bg-[#F8F9FB] px-2 py-1.5 text-[11px] font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                >
                  {busyAction === 'end_frame' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ArrowRight className="h-3 w-3 text-slate-500" />
                  )}
                  设为尾帧
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('save_asset', () =>
                      onSaveAsAsset(job, version.outputIndex),
                    )
                  }
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-blue-200/90 bg-[#EEF2FF]/70 px-2 py-1.5 text-[11px] font-semibold text-[#1D4ED8] transition-colors hover:bg-[#EEF2FF] disabled:opacity-50"
                >
                  {busyAction === 'save_asset' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <BookmarkPlus className="h-3 w-3" />
                  )}
                  存为 @素材
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('add_scene', () =>
                      onAddToScene(job, version.outputIndex),
                    )
                  }
                  className="inline-flex items-center justify-center gap-1 rounded-xl bg-[#0B1220] px-2 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-[#1E293B] disabled:opacity-50"
                >
                  {busyAction === 'add_scene' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                  加入分镜
                </button>
              </div>
            )}

            {isSucceeded && isVideo && (
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('add_scene', () =>
                      onAddToScene(job, version.outputIndex),
                    )
                  }
                  className="inline-flex items-center justify-center gap-1 rounded-xl bg-[#0B1220] px-2 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-[#1E293B] disabled:opacity-50"
                >
                  {busyAction === 'add_scene' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                  加入分镜时间轴
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('extend', () => onExtractLastFrame(job, 'extend'))
                  }
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-blue-200/90 bg-[#EEF2FF]/80 px-2 py-1.5 text-[11px] font-semibold text-[#1D4ED8] transition-colors hover:bg-[#EEF2FF] disabled:opacity-50"
                >
                  {busyAction === 'extend' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Zap className="h-3 w-3" />
                  )}
                  续写 Extend
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => onJumpTo(job)}
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200/90 bg-[#F8F9FB] px-2 py-1.5 text-[11px] font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                >
                  <Scissors className="h-3 w-3 text-[#2563EB]" />
                  跳切 Jump To
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('extract_last', () =>
                      onExtractLastFrame(job, 'frame_only'),
                    )
                  }
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200/90 bg-[#F8F9FB] px-2 py-1.5 text-[11px] font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                >
                  {busyAction === 'extract_last' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Camera className="h-3 w-3 text-slate-600" />
                  )}
                  提取尾帧存为素材
                </button>
              </div>
            )}

            {/* Universal Utility Footer Row */}
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <button
                type="button"
                onClick={() => onReusePrompt(job)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              >
                <Sparkles className="h-3 w-3 text-[#2563EB]" />
                复用提示词
              </button>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onOpenLightbox(stack.stackKey)}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Maximize2 className="h-3 w-3" />
                  审片
                </button>
                {isSucceeded && version.fullUrl && (
                  <a
                    href={downloadHref}
                    download={downloadFilename}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#2563EB]"
                    title="下载高清原文件"
                  >
                    <Download className="h-3 w-3" />
                    下载
                  </a>
                )}
                {!isActive && onDeleteJob && (
                  <div ref={deleteAnchorRef} className="relative">
                    <button
                      type="button"
                      data-testid="flow-job-delete-btn"
                      aria-label="删除作品"
                      aria-expanded={showDeleteConfirm}
                      title="删除作品"
                      disabled={busyAction === 'delete_single' || busyAction === 'delete_stack'}
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowDegradedPopover(false);
                        setShowDeleteConfirm((v) => !v);
                      }}
                      className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors disabled:opacity-50 ${
                        showDeleteConfirm
                          ? 'bg-[#F1F4F8] text-[#0B1220]'
                          : 'text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                      }`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>

                    {showDeleteConfirm && (
                      <div
                        role="dialog"
                        aria-label="确认删除作品"
                        data-flow-popover="job-delete-confirm"
                        onClick={(e) => e.stopPropagation()}
                        className="absolute bottom-full right-0 z-40 mb-2 w-56 rounded-2xl border border-slate-200/90 bg-white/98 p-2.5 shadow-modal backdrop-blur-xl"
                      >
                        {!isMultiVersion ? (
                          <div className="space-y-2">
                            <div>
                              <p className="text-xs font-semibold text-[#0B1220]">
                                确认删除该作品？
                              </p>
                              {clipBadgePos && (
                                <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
                                  将同时从分镜时间轴移除对应片段
                                </p>
                              )}
                            </div>
                            <div className="flex items-center justify-end gap-1.5 pt-0.5">
                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => setShowDeleteConfirm(false)}
                                className="rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:opacity-50"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                data-testid="flow-delete-confirm-single"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  void runAction('delete_single', async () => {
                                    await onDeleteJob(job, deleteSingleOpts);
                                    setShowDeleteConfirm(false);
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-full bg-rose-600 px-3 py-1 text-[11px] font-semibold text-white shadow-soft transition-colors hover:bg-rose-700 disabled:opacity-50"
                              >
                                {busyAction === 'delete_single' && (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                )}
                                确认删除
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            <div className="px-0.5">
                              <p className="text-xs font-semibold text-[#0B1220]">删除作品版本</p>
                              {clipBadgePos && (
                                <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
                                  将同时从分镜时间轴移除对应片段
                                </p>
                              )}
                            </div>
                            <div className="flex flex-col gap-1 pt-0.5">
                              <button
                                type="button"
                                data-testid="flow-delete-confirm-single"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  void runAction('delete_single', async () => {
                                    await onDeleteJob(job, deleteSingleOpts);
                                    setShowDeleteConfirm(false);
                                  })
                                }
                                className="flex w-full items-center justify-between gap-1.5 rounded-xl border border-slate-200/90 bg-[#F8F9FB] px-2.5 py-1.5 text-left text-[11px] font-semibold text-[#0B1220] transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                              >
                                <span className="truncate">
                                  删除当前版本（版本 {safeIndex + 1}）
                                </span>
                                {busyAction === 'delete_single' && (
                                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-rose-600" />
                                )}
                              </button>
                              {canDeleteStack && (
                                <button
                                  type="button"
                                  data-testid="flow-delete-confirm-stack"
                                  disabled={busyAction !== null}
                                  onClick={() =>
                                    void runAction('delete_stack', async () => {
                                      await onDeleteJob(job, deleteStackOpts);
                                      setShowDeleteConfirm(false);
                                    })
                                  }
                                  className="flex w-full items-center justify-between gap-1.5 rounded-xl bg-rose-600 px-2.5 py-1.5 text-left text-[11px] font-semibold text-white shadow-soft transition-colors hover:bg-rose-700 disabled:opacity-50"
                                >
                                  <span className="truncate">
                                    删除整组（共 {versions.length} 个版本）
                                  </span>
                                  {busyAction === 'delete_stack' && (
                                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => setShowDeleteConfirm(false)}
                                className="mt-0.5 w-full rounded-xl py-1 text-center text-[11px] font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:opacity-50"
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </article>
    </div>
  );
});

export function FlowFeedView({
  jobs,
  clips,
  loading,
  filterTab,
  onChangeFilterTab,
  searchQuery,
  onChangeSearchQuery,
  density,
  onToggleFavorite,
  onDeleteJob,
  onAddToScene,
  onSaveAsAsset,
  onUseAsFrame,
  onExtractLastFrame,
  onJumpTo,
  onReusePrompt,
  onAssetCreated,
}: FlowFeedViewProps) {
  const [internalFilterTab, setInternalFilterTab] = useState<FlowFeedFilterTab>('all');
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const [activeVersionMap, setActiveVersionMap] = useState<Record<string, number>>({});
  const [lightboxStackKey, setLightboxStackKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const activeFilterTab: FlowFeedFilterTab = filterTab ?? internalFilterTab;
  const activeSearchQuery: string = searchQuery ?? internalSearchQuery;
  const activeDensity: FlowFeedDensity = density ?? 'standard';

  const handleFilterTabChange = useCallback(
    (next: FlowFeedFilterTab) => {
      if (onChangeFilterTab) {
        onChangeFilterTab(next);
      } else {
        setInternalFilterTab(next);
      }
    },
    [onChangeFilterTab],
  );

  const handleSearchQueryChange = useCallback(
    (next: string) => {
      if (onChangeSearchQuery) {
        onChangeSearchQuery(next);
      } else {
        setInternalSearchQuery(next);
      }
    },
    [onChangeSearchQuery],
  );

  const allStacks = useMemo(() => buildFeedStacks(jobs), [jobs]);

  const inSceneKeys = useMemo(() => {
    const set = new Set<string>();
    for (const clip of clips) {
      set.add(`${clip.job_id}:${clip.output_index ?? 0}`);
    }
    return set;
  }, [clips]);

  const counts = useMemo(() => {
    let video = 0;
    let image = 0;
    let favorite = 0;
    let rendering = 0;
    let totalVersions = 0;

    for (const st of allStacks) {
      totalVersions += st.versions.length;
      rendering += st.activeCount;
      if (st.unitType === 'video') video += 1;
      else image += 1;
      if (st.hasFavorite) favorite += 1;
    }

    return {
      all: allStacks.length,
      video,
      image,
      favorite,
      rendering,
      totalVersions,
    };
  }, [allStacks]);

  // Shared lightweight 1s tick ONLY while active queued/processing jobs exist
  useEffect(() => {
    if (counts.rendering <= 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [counts.rendering]);

  const filteredStacks = useMemo(() => {
    const kw = activeSearchQuery.trim().toLowerCase();
    return allStacks.filter((st) => {
      if (activeFilterTab === 'video' && st.unitType !== 'video') return false;
      if (activeFilterTab === 'image' && st.unitType !== 'image') return false;
      if (activeFilterTab === 'favorite' && !st.hasFavorite) return false;

      if (!kw) return true;
      return st.versions.some((ver) => {
        const j = ver.job;
        const p = j.params ?? {};
        const haystack = [
          j.prompt,
          j.negative_prompt,
          j.model_name,
          j.model_id,
          formatFlowModeLabel(j.flow_mode),
          formatCameraMotionLabel(p.camera_motion),
          formatShotFramingLabel(p.shot_framing),
          j.resolution,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(kw);
      });
    });
  }, [allStacks, activeFilterTab, activeSearchQuery]);

  const getActiveVersionIndex = useCallback(
    (stack: FlowFeedStack): number => {
      const stored = activeVersionMap[stack.stackKey];
      if (typeof stored === 'number') {
        return Math.min(Math.max(0, stored), Math.max(0, stack.versions.length - 1));
      }
      if (activeFilterTab === 'favorite') {
        const favIdx = stack.versions.findIndex((v) => v.job.is_favorite);
        if (favIdx !== -1) return favIdx;
      }
      return 0;
    },
    [activeVersionMap, activeFilterTab],
  );

  const handleSelectVersion = useCallback((stackKey: string, nextIndex: number) => {
    setActiveVersionMap((prev) => ({
      ...prev,
      [stackKey]: nextIndex,
    }));
  }, []);

  const lightboxStack = useMemo(() => {
    if (!lightboxStackKey) return null;
    return allStacks.find((s) => s.stackKey === lightboxStackKey) ?? null;
  }, [allStacks, lightboxStackKey]);

  useEffect(() => {
    if (lightboxStackKey && !lightboxStack) {
      setLightboxStackKey(null);
    }
  }, [lightboxStack, lightboxStackKey]);

  const lightboxActiveIndex = lightboxStack ? getActiveVersionIndex(lightboxStack) : 0;

  const trimmedSearch = activeSearchQuery.trim();
  const showInlineStatusBar =
    activeFilterTab !== 'all' || trimmedSearch.length > 0 || counts.rendering > 0;

  return (
    <div className="space-y-4">
      {/* Minimal Inline Status / Active Filter Chips (Only visible when filtering, searching, or rendering) */}
      {showInlineStatusBar && (
        <div className="flex flex-wrap items-center gap-2">
          {counts.rendering > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#2563EB]/20 bg-[#EEF2FF]/80 px-2.5 py-1 text-xs font-semibold text-[#1D4ED8]">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span className="pf-num">{counts.rendering} 个镜头渲染中</span>
            </span>
          )}

          {activeFilterTab !== 'all' && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.08] bg-white/95 pl-3 pr-1.5 py-1 text-xs font-medium text-[#0B1220] shadow-soft">
              <span>筛选：{FILTER_LABELS[activeFilterTab]}</span>
              <button
                type="button"
                onClick={() => handleFilterTabChange('all')}
                aria-label="清除类型筛选"
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}

          {trimmedSearch.length > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.08] bg-white/95 pl-3 pr-1.5 py-1 text-xs font-medium text-[#0B1220] shadow-soft">
              <span className="max-w-[220px] truncate">搜索：“{trimmedSearch}”</span>
              <button
                type="button"
                onClick={() => handleSearchQueryChange('')}
                aria-label="清除搜索关键词"
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}

          {activeFilterTab !== 'all' && trimmedSearch.length > 0 && (
            <button
              type="button"
              onClick={() => {
                handleFilterTabChange('all');
                handleSearchQueryChange('');
              }}
              className="text-xs font-medium text-slate-500 transition-colors hover:text-[#0B1220]"
            >
              全部清除
            </button>
          )}
        </div>
      )}

      {/* Main Feed States */}
      {loading && jobs.length === 0 ? (
        <div className={`grid ${DENSITY_GRID_CLASSES[activeDensity]}`}>
          {Array.from({
            length: activeDensity === 'large' ? 4 : activeDensity === 'compact' ? 8 : 6,
          }).map((_, idx) => (
            <div
              key={idx}
              className="overflow-hidden rounded-[20px] border border-slate-200/80 bg-white shadow-soft"
            >
              <Skeleton className="aspect-[4/3] w-full rounded-none" />
              <div className="space-y-2.5 p-3.5">
                <Skeleton className="h-3.5 w-4/5" />
                <Skeleton className="h-3 w-2/5" />
                <div className="grid grid-cols-2 gap-1.5 pt-2">
                  <Skeleton className="h-7 rounded-xl" />
                  <Skeleton className="h-7 rounded-xl" />
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : jobs.length === 0 ? (
        /* Serene Minimal Empty Canvas (Google Flow Aesthetic) */
        <section
          data-testid="flow-empty-state"
          className="flex min-h-[calc(100vh-220px)] flex-col items-center justify-center text-center select-none px-4"
        >
          <svg
            viewBox="0 0 48 48"
            fill="none"
            aria-hidden="true"
            className="h-11 w-11 text-[#0B1220]/80"
          >
            <path
              d="M24 5C26.8 14.2 33.8 21.2 43 24C33.8 26.8 26.8 33.8 24 43C21.2 33.8 14.2 26.8 5 24C14.2 21.2 21.2 14.2 24 5Z"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <path
              d="M24 12.5L31.5 24L24 35.5L16.5 24L24 12.5Z"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
              opacity="0.45"
            />
            <circle cx="24" cy="24" r="2.2" fill="currentColor" opacity="0.85" />
          </svg>
          <h3 className="mt-4 text-lg font-semibold tracking-tight text-[#0B1220]">
            开始创作
          </h3>
        </section>
      ) : filteredStacks.length === 0 ? (
        /* Empty Filter Results State */
        <div className="flex flex-col items-center justify-center rounded-[22px] border border-dashed border-slate-300/80 bg-white/85 px-6 py-14 text-center shadow-soft">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-200 bg-[#F8F9FB] text-slate-400">
            <Search className="h-5 w-5" />
          </div>
          <h4 className="text-sm font-bold text-[#0B1220]">未找到符合条件的成片</h4>
          <p className="mt-1 max-w-sm text-xs text-slate-500">
            尝试切换分类筛选或清空提示词搜索关键词，查看项目全部 {counts.all} 组成片（共 {counts.totalVersions} 个版本）。
          </p>
          <button
            type="button"
            onClick={() => {
              handleFilterTabChange('all');
              handleSearchQueryChange('');
            }}
            className="mt-4 inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-[#0B1220] shadow-soft transition-colors hover:bg-[#F1F4F8]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            重置筛选条件
          </button>
        </div>
      ) : (
        /* Version-Stacked Gallery Grid */
        <div className={`grid ${DENSITY_GRID_CLASSES[activeDensity]}`}>
          {filteredStacks.map((stack) => (
            <FlowFeedStackCard
              key={stack.stackKey}
              stack={stack}
              activeIndex={getActiveVersionIndex(stack)}
              density={activeDensity}
              clips={clips}
              activeNowMs={stack.activeCount > 0 ? nowMs : 0}
              onSelectVersion={handleSelectVersion}
              onOpenLightbox={setLightboxStackKey}
              onToggleFavorite={onToggleFavorite}
              onDeleteJob={onDeleteJob}
              onAddToScene={onAddToScene}
              onSaveAsAsset={onSaveAsAsset}
              onUseAsFrame={onUseAsFrame}
              onExtractLastFrame={onExtractLastFrame}
              onJumpTo={onJumpTo}
              onReusePrompt={onReusePrompt}
            />
          ))}
        </div>
      )}

      {/* Fullscreen Aurora Light Frosted Review Lightbox */}
      <FlowLightboxModal
        open={Boolean(lightboxStack)}
        stack={lightboxStack}
        activeVersionIndex={lightboxActiveIndex}
        onChangeVersionIndex={(nextIdx) => {
          if (lightboxStack) {
            handleSelectVersion(lightboxStack.stackKey, nextIdx);
          }
        }}
        onClose={() => setLightboxStackKey(null)}
        inSceneKeys={inSceneKeys}
        onToggleFavorite={onToggleFavorite}
        onDeleteJob={onDeleteJob}
        onAddToScene={onAddToScene}
        onSaveAsAsset={onSaveAsAsset}
        onUseAsFrame={onUseAsFrame}
        onExtractLastFrame={onExtractLastFrame}
        onJumpTo={onJumpTo}
        onReusePrompt={onReusePrompt}
        onAssetCreated={onAssetCreated}
      />
    </div>
  );
}

export default FlowFeedView;
