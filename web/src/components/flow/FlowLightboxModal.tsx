import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookmarkPlus,
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  Film,
  Heart,
  Image as ImageIcon,
  Info,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  SkipBack,
  SkipForward,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { useToast } from '@/context/ToastContext';
import { flowApi } from '@/lib/flowApi';
import {
  getCameraMotionById,
  getFlowModeMeta,
  getShotFramingById,
} from '@/lib/flowPresets';
import { formatCredits, formatDateTime, getJobStatusMeta } from '@/lib/format';
import { captureVideoCurrentFrameBase64 } from '@/lib/videoFrameCapture';
import {
  buildCachedPosterThumbUrl,
  resolveVideoAspectRatio,
} from '@/lib/videoDisplay';
import type { JobOutputItem } from '@/types/api';
import type { FlowAssetCategory, FlowJob, FlowMode } from '@/types/flow';

export { buildCachedPosterThumbUrl, resolveVideoAspectRatio };

export interface FlowStackVersion {
  key: string;
  job: FlowJob;
  outputIndex: number;
  output: JobOutputItem | null;
  mediaType: 'image' | 'video';
  previewUrl: string;
  fullUrl: string;
  posterUrl: string | null;
  width?: number;
  height?: number;
  durationSeconds?: number;
}

export interface FlowFeedStack {
  stackKey: string;
  stackId: string | null;
  versions: FlowStackVersion[];
  unitType: 'image' | 'video';
  latestCreatedAt: string;
  hasFavorite: boolean;
  activeCount: number;
  succeededCount: number;
  failedCount: number;
}

export const FLOW_MODE_LABELS: Record<FlowMode | 'standard' | string, string> = {
  text_to_video: '文生视频',
  frames_to_video: '首尾帧动画',
  ingredients_to_video: '素材生视频',
  create_image: '创作图像',
  extend: '镜头续写',
  jump_to: '跳切下一镜',
  standard: '快速创作',
};

export const CAMERA_MOTION_LABELS: Record<string, string> = {
  static: '固定机位 (Static)',
  dolly_in: '推进 (Dolly In)',
  dolly_out: '拉远 (Dolly Out)',
  pan_left: '左摇 (Pan Left)',
  pan_right: '右摇 (Pan Right)',
  tilt_up: '上仰 (Tilt Up)',
  tilt_down: '下俯 (Tilt Down)',
  truck_left: '左移 (Truck Left)',
  truck_right: '右移 (Truck Right)',
  orbit_left: '左环绕 (Orbit Left)',
  orbit_right: '右环绕 (Orbit Right)',
  crane_up: '摇臂拉升 (Crane Up)',
  crane_down: '摇臂下降 (Crane Down)',
  handheld: '手持纪实 (Handheld)',
  fpv_drone: '航拍穿越 (FPV Drone)',
  zoom_in: '缓慢变焦拉近 (Zoom In)',
  zoom_out: '缓慢变焦拉远 (Zoom Out)',
};

export const SHOT_FRAMING_LABELS: Record<string, string> = {
  extreme_wide: '大远景 (Extreme Wide)',
  wide: '全景 (Wide Shot)',
  medium_wide: '中全景 (Medium Wide)',
  medium: '中景 (Medium Shot)',
  close_up: '特写 (Close-Up)',
  extreme_close_up: '大特写 (Extreme Close-Up)',
  macro: '微距 (Macro)',
  over_the_shoulder: '过肩镜头 (OTS)',
  low_angle: '低角度仰拍 (Low Angle)',
  high_angle: '高角度俯拍 (High Angle)',
  birds_eye: '上帝视角俯拍 (Bird Eye)',
};

export const DEGRADED_FIELD_LABELS: Record<string, string> = {
  camera_motion: '运镜指令',
  shot_framing: '景别构图',
  seed: '固定种子',
  with_audio: '原生音频',
  generate_audio: '原生音频',
  aspect_ratio: '画面比例',
  first_frame_image: '首帧图',
  last_frame_image: '尾帧图',
  reference_images: '参考素材',
  negative_prompt: '负向提示词',
};

const ASSET_CATEGORY_QUICK_OPTIONS: Array<{ value: FlowAssetCategory; label: string }> = [
  { value: 'character', label: '角色' },
  { value: 'object', label: '道具' },
  { value: 'style', label: '风格' },
  { value: 'location', label: '场景' },
  { value: 'frame', label: '首尾帧' },
];

export function formatFlowModeLabel(mode?: string | null): string {
  if (!mode) return '快速创作';
  const preset = getFlowModeMeta(mode);
  if (preset && mode in FLOW_MODE_LABELS) {
    return preset.label;
  }
  return FLOW_MODE_LABELS[mode] ?? preset?.label ?? mode;
}

export function formatCameraMotionLabel(value?: string | null): string | null {
  if (!value) return null;
  const preset = getCameraMotionById(value);
  if (preset) {
    return `${preset.label} (${preset.enLabel})`;
  }
  return CAMERA_MOTION_LABELS[value] ?? value;
}

export function formatShotFramingLabel(value?: string | null): string | null {
  if (!value) return null;
  const preset = getShotFramingById(value);
  if (preset) {
    return `${preset.label} (${preset.enLabel})`;
  }
  return SHOT_FRAMING_LABELS[value] ?? value;
}

export function formatDegradedFieldsText(fields?: string[]): string {
  if (!fields || fields.length === 0) return '';
  return fields.map((f) => DEGRADED_FIELD_LABELS[f] ?? f).join('、');
}

export function buildDownloadHref(url: string): string {
  if (!url) return '';
  if (url.startsWith('data:') || url.startsWith('blob:')) return url;
  if (url.includes('download=1')) return url;
  return url.includes('?') ? `${url}&download=1` : `${url}?download=1`;
}

export function buildDownloadFilename(job: FlowJob, outputIndex: number, mediaType: 'image' | 'video'): string {
  const shortId = (job.id || 'media').slice(-8);
  const ext = mediaType === 'video' ? 'mp4' : 'png';
  return `prismforge-flow-${shortId}-v${outputIndex + 1}.${ext}`;
}

export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const hundredths = Math.floor((seconds - Math.floor(seconds)) * 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

export interface FlowLightboxModalProps {
  open: boolean;
  stack: FlowFeedStack | null;
  activeVersionIndex: number;
  onChangeVersionIndex: (nextIndex: number) => void;
  onClose: () => void;
  inSceneKeys: Set<string>;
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
  onAssetCreated?: () => void | Promise<void>;
}

export function FlowLightboxModal({
  open,
  stack,
  activeVersionIndex,
  onChangeVersionIndex,
  onClose,
  inSceneKeys,
  onToggleFavorite,
  onDeleteJob,
  onAddToScene,
  onSaveAsAsset,
  onUseAsFrame,
  onExtractLastFrame,
  onJumpTo,
  onReusePrompt,
  onAssetCreated,
}: FlowLightboxModalProps) {
  const toast = useToast();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const deleteAnchorRef = useRef<HTMLDivElement | null>(null);

  const [zoomed, setZoomed] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [videoRetryMap, setVideoRetryMap] = useState<Record<string, number>>({});
  const [videoReadyInstanceKey, setVideoReadyInstanceKey] = useState<string | null>(null);
  const [videoErrorInstanceKey, setVideoErrorInstanceKey] = useState<string | null>(null);
  const [capturingFrame, setCapturingFrame] = useState(false);
  const [capturedNotice, setCapturedNotice] = useState<{
    timeLabel: string;
    assetName: string;
    methodLabel: string;
  } | null>(null);
  const [saveCategory, setSaveCategory] = useState<FlowAssetCategory>('character');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const versions = stack?.versions ?? [];
  const safeIndex = versions.length > 0 ? Math.min(Math.max(0, activeVersionIndex), versions.length - 1) : 0;
  const activeVersion = versions[safeIndex] ?? null;
  const job = activeVersion?.job ?? null;
  const activeVideoRetryNonce = activeVersion ? (videoRetryMap[activeVersion.key] ?? 0) : 0;
  const activeVideoInstanceKey =
    activeVersion && activeVersion.fullUrl
      ? `${activeVersion.key}:${activeVersion.fullUrl}:${activeVideoRetryNonce}`
      : '';
  const videoFrameReady = Boolean(
    activeVideoInstanceKey && videoReadyInstanceKey === activeVideoInstanceKey,
  );
  const videoError = Boolean(
    activeVideoInstanceKey && videoErrorInstanceKey === activeVideoInstanceKey,
  );

  useEffect(() => {
    setZoomed(false);
    setImageLoaded(false);
    setIsPlaying(false);
    setCurrentTime(0);
    setVideoDuration(0);
    setCapturedNotice(null);
    setShowDeleteConfirm(false);
  }, [activeVersion?.key, open]);

  useEffect(() => {
    if (!open) {
      setVideoRetryMap({});
      setVideoReadyInstanceKey(null);
      setVideoErrorInstanceKey(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !activeVersion || activeVersion.mediaType !== 'video' || !activeVideoInstanceKey) {
      return;
    }
    const el = videoRef.current;
    if (el && el.readyState >= 2) {
      setVideoReadyInstanceKey(activeVideoInstanceKey);
      setVideoErrorInstanceKey((prev) => (prev === activeVideoInstanceKey ? null : prev));
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setVideoDuration(el.duration);
      }
    }
  }, [open, activeVideoInstanceKey, activeVersion?.mediaType]);

  // Close delete confirm popover cleanly on capture-phase outside pointerdown & Escape (without closing Lightbox)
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

  // Keyboard navigation: Escape to close, Left/Right to cycle stack versions
  useEffect(() => {
    if (!open || !stack) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape') {
        e.preventDefault();
        if (showDeleteConfirm) {
          setShowDeleteConfirm(false);
        } else {
          onClose();
        }
        return;
      }

      if (isEditing || versions.length <= 1) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        onChangeVersionIndex((safeIndex - 1 + versions.length) % versions.length);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        onChangeVersionIndex((safeIndex + 1) % versions.length);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, stack, versions.length, safeIndex, showDeleteConfirm, onChangeVersionIndex, onClose]);

  const handleTogglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {
        // Ignore browser autoplay restrictions
      });
    } else {
      el.pause();
    }
  }, []);

  const handleSeek = useCallback((nextTime: number) => {
    const el = videoRef.current;
    if (!el) return;
    const maxTime = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : videoDuration;
    const clamped = Math.min(Math.max(0, nextTime), Math.max(0, maxTime));
    el.currentTime = clamped;
    setCurrentTime(clamped);
  }, [videoDuration]);

  const handleStepFrame = useCallback(
    (deltaSec: number) => {
      const el = videoRef.current;
      if (!el) return;
      if (!el.paused) el.pause();
      handleSeek((el.currentTime || 0) + deltaSec);
    },
    [handleSeek],
  );

  const handleCaptureCurrentFrame = useCallback(async () => {
    if (!job || !activeVersion || activeVersion.mediaType !== 'video') return;
    const el = videoRef.current;
    const ts = el && Number.isFinite(el.currentTime) ? Number(el.currentTime.toFixed(2)) : 0;

    setCapturingFrame(true);
    setCapturedNotice(null);
    try {
      if (el && !el.paused) {
        el.pause();
      }

      let fallbackBase64: string | undefined;
      if (el) {
        try {
          const captured = captureVideoCurrentFrameBase64(el);
          fallbackBase64 = captured.base64;
        } catch {
          // Allow server-side ffmpeg extraction to handle if browser canvas isn't ready
        }
      }

      const timeLabel = formatTimecode(ts);
      const shortPrompt = (job.prompt || '视频定格').trim().replace(/\s+/g, ' ').slice(0, 14);
      const suggestedName = `${shortPrompt}_${timeLabel.replace(/[:.]/g, '-')}`;

      const res = await flowApi.extractFrame({
        project_id: job.project_id ?? undefined,
        job_id: job.id,
        timestamp_sec: ts,
        name: suggestedName,
        fallback_image_base64: fallbackBase64,
      });

      const methodLabel = res.method === 'client_canvas' ? '浏览器零延迟抽帧' : '服务端高清抽帧';
      const assetName = res.asset?.name || suggestedName;

      setCapturedNotice({
        timeLabel,
        assetName,
        methodLabel,
      });
      toast.success(
        '已截取当前播放画面并存入素材库',
        `时间点 ${timeLabel}（${methodLabel}），可在创作栏输入 @${assetName} 引用`,
      );
      if (onAssetCreated) {
        await onAssetCreated();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '截取当前画面失败，请稍后重试';
      toast.error('截取当前画面失败', message);
    } finally {
      setCapturingFrame(false);
    }
  }, [job, activeVersion, toast, onAssetCreated]);

  const runAction = useCallback(async (actionKey: string, fn: () => Promise<void>) => {
    setBusyAction(actionKey);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  }, []);

  const costSummary = useMemo(() => {
    if (!job) return null;
    const isQuota = job.billing_mode === 'quota';
    const unitName = job.unit_type === 'video' ? '秒' : '张';
    const actualUnits = job.quota_units_used ?? job.actual_quantity ?? job.requested_quantity ?? 0;
    const refundedUnits = job.quota_units_refunded ?? 0;
    const actualCents = job.actual_cost_cents ?? job.estimated_cost_cents ?? 0;
    const refundedCents = job.refunded_cents ?? 0;
    const frozenCents = job.frozen_cents ?? 0;

    return {
      isQuota,
      unitName,
      actualUnits,
      refundedUnits,
      actualCents,
      estimatedCents: job.estimated_cost_cents ?? 0,
      refundedCents,
      frozenCents,
      discountBps: job.discount_bps ?? 10000,
    };
  }, [job]);

  if (!open || !stack || !activeVersion || !job) return null;

  const statusMeta = getJobStatusMeta(job.status);
  const isSucceeded = job.status === 'succeeded';
  const isActive = job.status === 'queued' || job.status === 'processing';
  const isVideo = activeVersion.mediaType === 'video';
  const isInScene = inSceneKeys.has(`${job.id}:${activeVersion.outputIndex}`);
  const isMultiVersion = versions.length > 1;
  const isMultiOutputSingleJob = (job.outputs?.length ?? 0) > 1;
  const canDeleteStack =
    isMultiVersion &&
    versions.some((v) => v.job.status !== 'queued' && v.job.status !== 'processing');
  const deleteSingleOpts = isMultiOutputSingleJob
    ? ({ scope: 'single', outputIndex: activeVersion.outputIndex } as const)
    : ({ scope: 'single' } as const);
  const deleteStackOpts =
    isMultiOutputSingleJob && !stack.stackId
      ? ({ scope: 'single' } as const)
      : ({ scope: 'stack' } as const);
  const params = job.params ?? {};
  const degradedFields = Array.isArray(params.degraded_fields) ? params.degraded_fields : [];
  const cameraLabel = formatCameraMotionLabel(params.camera_motion);
  const framingLabel = formatShotFramingLabel(params.shot_framing);
  const downloadHref = buildDownloadHref(activeVersion.fullUrl);
  const downloadFilename = buildDownloadFilename(job, activeVersion.outputIndex, activeVersion.mediaType);
  const effectiveDuration =
    videoDuration || activeVersion.durationSeconds || job.actual_quantity || job.requested_quantity || 0;
  const videoAspectRatio = resolveVideoAspectRatio(
    activeVersion.width,
    activeVersion.height,
    params.aspect_ratio,
  );
  const instantPosterUrl = buildCachedPosterThumbUrl(
    activeVersion.posterUrl,
    job.poster_thumb_url,
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B1220]/30 backdrop-blur-md p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="成片审片灯箱"
      onClick={onClose}
    >
      <div
        className="relative flex h-[92vh] w-full max-w-[1380px] flex-col overflow-hidden rounded-[24px] border border-slate-200/90 bg-white/95 shadow-modal backdrop-blur-2xl lg:flex-row"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left: Aurora Light Studio Media Stage */}
        <div className="relative flex min-h-0 flex-1 flex-col bg-[#F4F6FA]">
          {/* Stage Top Bar */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200/75 bg-white/85 px-4 py-3 backdrop-blur-md">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/90 bg-[#F8F9FB] px-2.5 py-1 text-xs font-semibold text-[#0B1220]">
                {isVideo ? (
                  <Film className="h-3.5 w-3.5 text-[#2563EB]" />
                ) : (
                  <ImageIcon className="h-3.5 w-3.5 text-[#2563EB]" />
                )}
                {formatFlowModeLabel(job.flow_mode)}
              </span>

              {versions.length > 1 && (
                <div className="inline-flex items-center gap-1 rounded-full border border-slate-200/90 bg-white px-1.5 py-0.5 shadow-soft">
                  <button
                    type="button"
                    onClick={() =>
                      onChangeVersionIndex((safeIndex - 1 + versions.length) % versions.length)
                    }
                    className="rounded-full p-1 text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                    aria-label="上一个版本"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="px-1.5 text-xs font-semibold text-[#0B1220] pf-num">
                    版本 {safeIndex + 1} / {versions.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => onChangeVersionIndex((safeIndex + 1) % versions.length)}
                    className="rounded-full p-1 text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                    aria-label="下一个版本"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {isInScene && (
                <Badge tone="emerald">
                  <CheckCircle2 className="h-3 w-3" />
                  已在分镜中
                </Badge>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {!isVideo && isSucceeded && activeVersion.fullUrl && (
                <button
                  type="button"
                  onClick={() => setZoomed((z) => !z)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  {zoomed ? (
                    <>
                      <Minimize2 className="h-3.5 w-3.5" />
                      适应窗口
                    </>
                  ) : (
                    <>
                      <Maximize2 className="h-3.5 w-3.5" />
                      原图缩放
                    </>
                  )}
                </button>
              )}

              {isSucceeded && activeVersion.fullUrl && (
                <>
                  <a
                    href={activeVersion.fullUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                    title="在新标签页查看原文件"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">原文件</span>
                  </a>
                  <a
                    href={downloadHref}
                    download={downloadFilename}
                    className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8]"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载
                  </a>
                </>
              )}
            </div>
          </div>

          {/* Center Media Viewport */}
          <div className="relative flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[radial-gradient(circle_at_50%_30%,rgba(255,255,255,0.96),rgba(241,244,248,0.92))] p-4 sm:p-6">
            {isSucceeded && activeVersion.fullUrl ? (
              isVideo ? (
                <div className="my-auto flex w-full max-w-4xl flex-col items-center gap-3">
                  <div className="relative flex w-full items-center justify-center overflow-hidden rounded-2xl border border-slate-200/90 bg-white p-2 shadow-panel">
                    <div
                      className={`relative isolate w-full overflow-hidden rounded-xl bg-[#0B1220] ${
                        videoAspectRatio < 0.9
                          ? 'h-[52vh] min-h-[260px] max-w-[340px]'
                          : videoAspectRatio < 1.15
                            ? 'h-[50vh] min-h-[260px] max-w-[460px]'
                            : 'aspect-video max-h-[54vh] min-h-[240px]'
                      }`}
                      style={
                        videoAspectRatio >= 1.15
                          ? { aspectRatio: String(videoAspectRatio) }
                          : undefined
                      }
                    >
                      {!videoFrameReady && !videoError && instantPosterUrl && (
                        <img
                          src={instantPosterUrl}
                          alt=""
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 h-full w-full object-contain"
                        />
                      )}
                      {!videoFrameReady && !videoError && (
                        <div className="pointer-events-none absolute top-3 right-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-slate-950/70 px-2.5 py-1 text-[11px] font-medium text-white/90 backdrop-blur-md">
                          <Loader2 className="h-3 w-3 animate-spin text-sky-400" />
                          <span>视频缓冲中...</span>
                        </div>
                      )}
                      {videoError && (
                        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2.5 bg-slate-950/80 p-4 text-center text-white backdrop-blur-sm">
                          <AlertCircle className="h-6 w-6 text-amber-400" />
                          <p className="text-xs font-medium text-white/90">
                            视频流加载受阻，可重新加载或直接下载原片
                          </p>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setIsPlaying(false);
                                setCurrentTime(0);
                                setVideoDuration(0);
                                setVideoErrorInstanceKey(null);
                                setVideoReadyInstanceKey(null);
                                setVideoRetryMap((prev) => ({
                                  ...prev,
                                  [activeVersion.key]: (prev[activeVersion.key] ?? 0) + 1,
                                }));
                              }}
                              className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-[#0B1220] hover:bg-slate-100 transition-colors"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              重新加载视频
                            </button>
                            <a
                              href={downloadHref}
                              download={downloadFilename}
                              className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/20 transition-colors"
                            >
                              <Download className="h-3.5 w-3.5" />
                              下载原片
                            </a>
                          </div>
                        </div>
                      )}
                      <video
                        key={activeVideoInstanceKey}
                        ref={videoRef}
                        src={activeVersion.fullUrl}
                        poster={instantPosterUrl || undefined}
                        controls
                        playsInline
                        muted={isMuted}
                        preload="auto"
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration;
                          if (Number.isFinite(dur) && dur > 0) {
                            setVideoDuration(dur);
                          }
                        }}
                        onLoadedData={() => {
                          setVideoReadyInstanceKey(activeVideoInstanceKey);
                          setVideoErrorInstanceKey((prev) =>
                            prev === activeVideoInstanceKey ? null : prev,
                          );
                        }}
                        onCanPlay={() => {
                          setVideoReadyInstanceKey(activeVideoInstanceKey);
                          setVideoErrorInstanceKey((prev) =>
                            prev === activeVideoInstanceKey ? null : prev,
                          );
                        }}
                        onPlaying={() => {
                          setVideoReadyInstanceKey(activeVideoInstanceKey);
                          setVideoErrorInstanceKey((prev) =>
                            prev === activeVideoInstanceKey ? null : prev,
                          );
                          setIsPlaying(true);
                        }}
                        onError={() => {
                          setVideoErrorInstanceKey(activeVideoInstanceKey);
                          setIsPlaying(false);
                        }}
                        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                        onPlay={() => setIsPlaying(true)}
                        onPause={() => setIsPlaying(false)}
                        onEnded={() => setIsPlaying(false)}
                        className="relative z-10 h-full w-full object-contain"
                      />
                    </div>
                  </div>

                  {/* Interactive Scrubbing & Zero-Latency Current Frame Capture Deck */}
                  <div className="w-full rounded-2xl border border-slate-200/90 bg-white/95 px-4 py-3 shadow-soft backdrop-blur-xl">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={handleTogglePlay}
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#0B1220] text-white transition-colors hover:bg-[#1E293B]"
                        aria-label={isPlaying ? '暂停播放' : '开始播放'}
                      >
                        {isPlaying ? (
                          <Pause className="h-3.5 w-3.5" />
                        ) : (
                          <Play className="h-3.5 w-3.5 translate-x-[0.5px]" />
                        )}
                      </button>

                      <div className="inline-flex items-center rounded-full border border-slate-200 bg-[#F8F9FB] p-0.5">
                        <button
                          type="button"
                          onClick={() => handleStepFrame(-0.1)}
                          className="inline-flex items-center gap-0.5 rounded-full px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220]"
                          title="后退 0.1 秒微调帧"
                        >
                          <SkipBack className="h-3 w-3" />
                          -0.1s
                        </button>
                        <button
                          type="button"
                          onClick={() => handleStepFrame(0.1)}
                          className="inline-flex items-center gap-0.5 rounded-full px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220]"
                          title="前进 0.1 秒微调帧"
                        >
                          +0.1s
                          <SkipForward className="h-3 w-3" />
                        </button>
                      </div>

                      <div className="flex min-w-[140px] flex-1 items-center gap-2.5">
                        <input
                          type="range"
                          min={0}
                          max={Math.max(effectiveDuration, 0.1)}
                          step={0.02}
                          value={Math.min(currentTime, Math.max(effectiveDuration, 0.1))}
                          onChange={(e) => handleSeek(Number(e.target.value))}
                          aria-label="拖动定位审片进度"
                          className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-slate-200 accent-[#2563EB]"
                        />
                        <span className="shrink-0 text-xs font-medium text-slate-600 pf-num">
                          {formatTimecode(currentTime)} / {formatTimecode(effectiveDuration)}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          const el = videoRef.current;
                          const next = !isMuted;
                          setIsMuted(next);
                          if (el) el.muted = next;
                        }}
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                        aria-label={isMuted ? '取消静音' : '静音'}
                      >
                        {isMuted ? (
                          <VolumeX className="h-3.5 w-3.5" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={capturingFrame}
                        onClick={() => void handleCaptureCurrentFrame()}
                        className="inline-flex items-center gap-1.5 rounded-full bg-[#2563EB] px-3.5 py-1.5 text-xs font-semibold text-white shadow-blue-glow transition-all hover:bg-[#1D4ED8] active:scale-[0.99] disabled:opacity-50"
                      >
                        {capturingFrame ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Camera className="h-3.5 w-3.5" />
                        )}
                        截取当前播放画面存为素材
                      </button>
                    </div>

                    {capturedNotice && (
                      <div className="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-emerald-200/90 bg-emerald-50/75 px-3 py-1.5 text-xs text-emerald-800">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <Check className="h-3.5 w-3.5 text-emerald-600" />
                          已定格 {capturedNotice.timeLabel} 存入素材库（@{capturedNotice.assetName}）
                        </span>
                        <span className="text-[11px] text-emerald-700/80">
                          {capturedNotice.methodLabel}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div
                  className={`my-auto relative flex items-center justify-center ${
                    zoomed ? 'cursor-zoom-out' : 'max-h-full max-w-full cursor-zoom-in'
                  }`}
                  onClick={() => setZoomed((z) => !z)}
                >
                  {!imageLoaded && (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <div className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white/90 px-3.5 py-1.5 text-xs font-medium text-slate-600 shadow-soft">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" />
                        正在加载原图...
                      </div>
                    </div>
                  )}
                  <img
                    key={activeVersion.key}
                    src={activeVersion.fullUrl}
                    alt={job.prompt}
                    decoding="async"
                    onLoad={() => setImageLoaded(true)}
                    className={`rounded-2xl border border-slate-200/80 bg-white shadow-panel transition-all duration-200 ${
                      zoomed
                        ? 'max-h-none max-w-none'
                        : 'max-h-[68vh] max-w-full object-contain'
                    }`}
                  />
                </div>
              )
            ) : job.status === 'failed' ? (
              <div className="my-auto max-w-md rounded-2xl border border-rose-200 bg-white p-6 text-center shadow-panel">
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-600">
                  <AlertCircle className="h-6 w-6" />
                </div>
                <h4 className="text-sm font-bold text-[#0B1220]">该候选版本生成失败</h4>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600">
                  {job.error_message || '上游推理引擎暂时返回异常，已为您自动退还相应额度或积分。'}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    onReusePrompt(job);
                    onClose();
                  }}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#0B1220] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B]"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  一键复用并重试
                </button>
              </div>
            ) : (
              <div className="my-auto w-full max-w-md rounded-2xl border border-blue-200/70 bg-gradient-to-br from-[#EFF6FF] via-white to-[#F0F9FF] p-8 text-center shadow-panel">
                <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-[#2563EB] shadow-soft">
                  <Loader2 className="h-6 w-6 animate-spin" />
                </div>
                <h4 className="text-sm font-bold text-[#0B1220]">{statusMeta.label}</h4>
                <p className="mt-1 text-xs text-slate-500">
                  {job.model_name || job.model_id} · {job.resolution}
                </p>
                <div className="mt-4 h-2 w-full overflow-hidden rounded-full bg-blue-100">
                  <div
                    className="h-full rounded-full bg-[#2563EB] transition-all duration-500"
                    style={{
                      width: `${Math.max(10, Math.min(96, job.progress ?? (job.status === 'queued' ? 14 : 42)))}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Bottom Version Filmstrip (for Multi-Version Stacks) */}
          {versions.length > 1 && (
            <div className="flex shrink-0 items-center justify-center gap-2 overflow-x-auto border-t border-slate-200/75 bg-white/85 px-4 py-2.5 backdrop-blur-md">
              <span className="mr-1 hidden items-center gap-1 text-[11px] font-semibold text-slate-500 sm:inline-flex">
                <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
                候选版本对比
              </span>
              {versions.map((ver, idx) => {
                const isSelected = idx === safeIndex;
                const verStatus = ver.job.status;
                const thumb = ver.previewUrl || ver.posterUrl || ver.fullUrl;
                return (
                  <button
                    key={ver.key}
                    type="button"
                    onClick={() => onChangeVersionIndex(idx)}
                    className={`group relative flex h-12 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border-2 transition-all ${
                      isSelected
                        ? 'border-[#2563EB] ring-2 ring-[#2563EB]/20 shadow-soft'
                        : 'border-slate-200/90 opacity-75 hover:opacity-100 hover:border-slate-300'
                    } bg-[#F1F4F8]`}
                    title={`切换至版本 ${idx + 1}`}
                  >
                    {verStatus === 'succeeded' && thumb ? (
                      ver.mediaType === 'video' && !ver.posterUrl && !ver.output?.thumbUrl && !ver.output?.thumb_url ? (
                        <div className="flex h-full w-full items-center justify-center bg-slate-100 text-slate-500">
                          <Film className="h-4 w-4" />
                        </div>
                      ) : (
                        <img
                          src={thumb}
                          alt={`版本 ${idx + 1}`}
                          loading="lazy"
                          decoding="async"
                          className="h-full w-full object-cover"
                        />
                      )
                    ) : verStatus === 'failed' ? (
                      <AlertCircle className="h-4 w-4 text-rose-500" />
                    ) : (
                      <Loader2 className="h-4 w-4 animate-spin text-[#2563EB]" />
                    )}
                    <span
                      className={`absolute bottom-0.5 right-0.5 rounded px-1 text-[10px] font-bold leading-tight pf-num ${
                        isSelected
                          ? 'bg-[#2563EB] text-white'
                          : 'bg-white/90 text-[#0B1220]'
                      }`}
                    >
                      v{idx + 1}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Aurora Light Frosted Inspector Drawer */}
        <aside className="flex max-h-[42vh] w-full shrink-0 flex-col border-t border-slate-200/80 bg-white lg:max-h-none lg:w-[400px] lg:border-l lg:border-t-0 xl:w-[430px]">
          {/* Drawer Header */}
          <div className="relative z-20 flex shrink-0 items-center justify-between gap-2 border-b border-slate-200/80 px-5 py-3.5">
            <div className="flex items-center gap-2 min-w-0">
              <h3 className="truncate text-sm font-bold text-[#0B1220]">审片与创作详情</h3>
              <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={busyAction === 'favorite'}
                onClick={() =>
                  void runAction('favorite', () => onToggleFavorite(job.id, !job.is_favorite))
                }
                className={`inline-flex h-8 w-8 items-center justify-center rounded-xl border transition-colors ${
                  job.is_favorite
                    ? 'border-rose-200 bg-rose-50 text-rose-600'
                    : 'border-slate-200 bg-white text-slate-500 hover:bg-[#F1F4F8] hover:text-rose-500'
                }`}
                aria-label={job.is_favorite ? '取消收藏' : '收藏成片'}
                title={job.is_favorite ? '取消收藏' : '收藏成片'}
              >
                <Heart className={`h-4 w-4 ${job.is_favorite ? 'fill-rose-500 text-rose-500' : ''}`} />
              </button>
              {!isActive && onDeleteJob && (
                <div ref={deleteAnchorRef} className="relative">
                  <button
                    type="button"
                    data-testid="flow-lightbox-delete-btn"
                    aria-label="删除作品"
                    aria-expanded={showDeleteConfirm}
                    title="删除作品"
                    disabled={busyAction === 'delete_single' || busyAction === 'delete_stack'}
                    onClick={() => setShowDeleteConfirm((v) => !v)}
                    className={`inline-flex h-8 w-8 items-center justify-center rounded-xl border transition-colors disabled:opacity-50 ${
                      showDeleteConfirm
                        ? 'border-slate-300 bg-[#F1F4F8] text-[#0B1220]'
                        : 'border-slate-200 bg-white text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                    }`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>

                  {showDeleteConfirm && (
                    <div
                      role="dialog"
                      aria-label="确认删除作品"
                      data-flow-popover="lightbox-delete-confirm"
                      onClick={(e) => e.stopPropagation()}
                      className="absolute top-full right-0 z-40 mt-2 w-56 rounded-2xl border border-slate-200/90 bg-white/98 p-2.5 shadow-modal backdrop-blur-xl"
                    >
                      {!isMultiVersion ? (
                        <div className="space-y-2">
                          <div>
                            <p className="text-xs font-semibold text-[#0B1220]">
                              确认删除该作品？
                            </p>
                            {isInScene && (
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
                            {isInScene && (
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
              <button
                type="button"
                onClick={onClose}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                aria-label="关闭审片灯箱"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Drawer Scrollable Content */}
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {/* Full Prompt */}
            <section className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-3.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-600">完整提示词</span>
                <CopyButton text={job.prompt || ''} label="复制提示词" size="xs" />
              </div>
              <p className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-[#0B1220]">
                {job.prompt || '（无提示词记录）'}
              </p>
              {job.negative_prompt && (
                <div className="mt-2.5 border-t border-slate-200/75 pt-2">
                  <span className="text-[11px] font-semibold text-slate-500">负向排除词</span>
                  <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                    {job.negative_prompt}
                  </p>
                </div>
              )}
            </section>

            {/* Degraded fields gentle info */}
            {degradedFields.length > 0 && (
              <div className="flex items-start gap-2.5 rounded-2xl border border-sky-200/90 bg-sky-50/70 px-3.5 py-2.5 text-xs text-sky-800">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#2563EB]" />
                <div>
                  <p className="font-semibold text-[#0B1220]">参数已智能兼容适配</p>
                  <p className="mt-0.5 leading-relaxed text-slate-600">
                    当前上游通道已自动兼容适配部分高级参数（{formatDegradedFieldsText(degradedFields)}），确保顺利出片。
                  </p>
                </div>
              </div>
            )}

            {/* Metadata Grid */}
            <section className="space-y-2">
              <h4 className="text-xs font-semibold text-slate-500">镜头与模型参数</h4>
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-xl border border-slate-200/80 bg-white px-3 py-2">
                  <span className="block text-[11px] text-slate-400">使用模型</span>
                  <span className="mt-0.5 block truncate text-xs font-semibold text-[#0B1220]" title={job.model_name || job.model_id}>
                    {job.model_name || job.model_id}
                  </span>
                </div>
                <div className="rounded-xl border border-slate-200/80 bg-white px-3 py-2">
                  <span className="block text-[11px] text-slate-400">分辨率 / 画幅</span>
                  <span className="mt-0.5 block truncate text-xs font-semibold text-[#0B1220] pf-num">
                    {job.resolution || '默认'}
                    {params.aspect_ratio ? ` · ${params.aspect_ratio}` : ''}
                  </span>
                </div>
                <div className="rounded-xl border border-slate-200/80 bg-white px-3 py-2">
                  <span className="block text-[11px] text-slate-400">运镜控制</span>
                  <span className="mt-0.5 block truncate text-xs font-semibold text-[#0B1220]" title={cameraLabel ?? '默认运镜'}>
                    {cameraLabel ?? '自然运镜'}
                  </span>
                </div>
                <div className="rounded-xl border border-slate-200/80 bg-white px-3 py-2">
                  <span className="block text-[11px] text-slate-400">景别构图</span>
                  <span className="mt-0.5 block truncate text-xs font-semibold text-[#0B1220]" title={framingLabel ?? '默认景别'}>
                    {framingLabel ?? '自动构图'}
                  </span>
                </div>
                <div className="rounded-xl border border-slate-200/80 bg-white px-3 py-2">
                  <span className="block text-[11px] text-slate-400">随机种子 (Seed)</span>
                  <span className="mt-0.5 block truncate text-xs font-semibold text-[#0B1220] pf-num">
                    {params.seed !== undefined && params.seed !== null ? String(params.seed) : '随机'}
                  </span>
                </div>
                <div className="rounded-xl border border-slate-200/80 bg-white px-3 py-2">
                  <span className="block text-[11px] text-slate-400">
                    {isVideo ? '时长 / 音效' : '成图尺寸'}
                  </span>
                  <span className="mt-0.5 block truncate text-xs font-semibold text-[#0B1220] pf-num">
                    {isVideo
                      ? `${Math.round(effectiveDuration || job.requested_quantity || 5)}s${job.fps ? ` · ${job.fps}fps` : ''} · ${params.with_audio === false ? '静音' : '含音效'}`
                      : activeVersion.width && activeVersion.height
                        ? `${activeVersion.width} × ${activeVersion.height}`
                        : job.resolution || '高清原图'}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between rounded-xl border border-slate-200/70 bg-[#F8F9FB] px-3 py-2 text-[11px] text-slate-500">
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3 w-3 text-slate-400" />
                  生成时间
                </span>
                <span className="pf-num text-slate-700">{formatDateTime(job.created_at)}</span>
              </div>
            </section>

            {/* Credits & Quota Breakdown */}
            {costSummary && (
              <section className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-600">积分消耗明细</span>
                  <Badge tone={costSummary.isQuota ? 'blue' : 'slate'}>
                    {costSummary.isQuota ? '套餐额度抵扣' : '通用积分抵扣'}
                  </Badge>
                </div>
                <div className="space-y-1.5 text-xs">
                  <div className="flex items-center justify-between text-slate-600">
                    <span>{costSummary.isQuota ? '实扣额度' : '实际消耗'}</span>
                    <span className="font-bold text-[#0B1220] pf-num">
                      {costSummary.isQuota
                        ? `消耗 ${costSummary.actualUnits} ${costSummary.unitName}`
                        : `消耗 ${formatCredits(costSummary.actualCents)}`}
                    </span>
                  </div>
                  {!costSummary.isQuota && costSummary.estimatedCents !== costSummary.actualCents && (
                    <div className="flex items-center justify-between text-slate-500">
                      <span>任务预估</span>
                      <span className="pf-num">{formatCredits(costSummary.estimatedCents)}</span>
                    </div>
                  )}
                  {costSummary.frozenCents > 0 && (
                    <div className="flex items-center justify-between text-amber-700">
                      <span>当前冻结</span>
                      <span className="font-medium pf-num">{formatCredits(costSummary.frozenCents)}</span>
                    </div>
                  )}
                  {costSummary.isQuota ? (
                    costSummary.refundedUnits > 0 && (
                      <div className="flex items-center justify-between text-emerald-700">
                        <span>差额 / 失败退还</span>
                        <span className="font-semibold pf-num">
                          退还 {costSummary.refundedUnits} {costSummary.unitName}
                        </span>
                      </div>
                    )
                  ) : (
                    <div
                      className={`flex items-center justify-between ${
                        costSummary.refundedCents > 0 ? 'text-emerald-700' : 'text-slate-500'
                      }`}
                    >
                      <span>差额 / 失败退还</span>
                      <span className="font-semibold pf-num">
                        退还 {formatCredits(costSummary.refundedCents)}
                      </span>
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* Image Save-as-Asset Category Selector */}
            {isSucceeded && !isVideo && (
              <section className="rounded-2xl border border-slate-200/80 bg-white p-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#0B1220]">存入 @素材库分类</span>
                  <span className="text-[11px] text-slate-400">便于后续跨镜头一致复用</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {ASSET_CATEGORY_QUICK_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setSaveCategory(opt.value)}
                      className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                        saveCategory === opt.value
                          ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8]'
                          : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:border-slate-300 hover:text-[#0B1220]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* Drawer Sticky Bottom Action Deck */}
          <div className="shrink-0 space-y-2 border-t border-slate-200/80 bg-white/95 px-5 py-4 backdrop-blur-md">
            {isSucceeded && !isVideo && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction('save_asset', () =>
                        onSaveAsAsset(job, activeVersion.outputIndex, saveCategory),
                      )
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#2563EB] px-3 py-2 text-xs font-semibold text-white shadow-blue-glow transition-colors hover:bg-[#1D4ED8] disabled:opacity-50"
                  >
                    {busyAction === 'save_asset' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <BookmarkPlus className="h-3.5 w-3.5" />
                    )}
                    存为 @素材
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction('add_scene', () =>
                        onAddToScene(job, activeVersion.outputIndex),
                      )
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#0B1220] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B] disabled:opacity-50"
                  >
                    {busyAction === 'add_scene' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    {isInScene ? '再次加入分镜' : '加入分镜时间轴'}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction('start_frame', async () => {
                        await onUseAsFrame(job, activeVersion.outputIndex, 'start');
                        onClose();
                      })
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                  >
                    {busyAction === 'start_frame' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ArrowRight className="h-3.5 w-3.5" />
                    )}
                    设为首帧
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction('end_frame', async () => {
                        await onUseAsFrame(job, activeVersion.outputIndex, 'end');
                        onClose();
                      })
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                  >
                    {busyAction === 'end_frame' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ArrowRight className="h-3.5 w-3.5" />
                    )}
                    设为尾帧
                  </button>
                </div>
              </>
            )}

            {isSucceeded && isVideo && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction('add_scene', () =>
                        onAddToScene(job, activeVersion.outputIndex),
                      )
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#0B1220] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B] disabled:opacity-50"
                  >
                    {busyAction === 'add_scene' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    {isInScene ? '再次加入分镜' : '加入分镜时间轴'}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction('extend', async () => {
                        await onExtractLastFrame(job, 'extend');
                        onClose();
                      })
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#2563EB] px-3 py-2 text-xs font-semibold text-white shadow-blue-glow transition-colors hover:bg-[#1D4ED8] disabled:opacity-50"
                  >
                    {busyAction === 'extend' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Zap className="h-3.5 w-3.5" />
                    )}
                    续写 Extend
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => {
                      onJumpTo(job);
                      onClose();
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                  >
                    <Scissors className="h-3.5 w-3.5" />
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
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                  >
                    {busyAction === 'extract_last' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Camera className="h-3.5 w-3.5" />
                    )}
                    提取尾帧存为素材
                  </button>
                </div>
              </>
            )}

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  onReusePrompt(job);
                  onClose();
                }}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              >
                <Sparkles className="h-3.5 w-3.5 text-[#2563EB]" />
                复用提示词与参数
              </button>
              {isSucceeded && activeVersion.fullUrl && (
                <a
                  href={downloadHref}
                  download={downloadFilename}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Download className="h-3.5 w-3.5" />
                  下载
                </a>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

export default FlowLightboxModal;
