import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Film,
  Folder,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import { ApiError } from '@/lib/api';
import { flowApi } from '@/lib/flowApi';
import { formatDateTime } from '@/lib/format';
import {
  buildCachedPosterThumbUrl,
  resolveVideoAspectRatio,
} from '@/lib/videoDisplay';
import type { LibraryWorkItem } from '@/types/api';

export interface LibraryLightboxModalProps {
  open: boolean;
  items: LibraryWorkItem[];
  activeKey: string | null;
  onChangeKey: (key: string) => void;
  onClose: () => void;
  folders: string[];
  onToggleFavorite: (item: LibraryWorkItem) => Promise<void>;
  onAssignFolder: (item: LibraryWorkItem, folder: string) => Promise<void>;
  onCreateAndAssignFolder: (item: LibraryWorkItem, folderName: string) => Promise<void>;
  onToggleTrash: (item: LibraryWorkItem, trashed: boolean) => Promise<void>;
  onPurgeItem?: (item: LibraryWorkItem) => Promise<void>;
  busyKey?: string | null;
  busyKeys?: Record<string, boolean>;
}

function buildDownloadHref(url: string): string {
  if (!url) return '';
  if (url.startsWith('data:') || url.startsWith('blob:')) return url;
  if (url.includes('download=1')) return url;
  return url.includes('?') ? `${url}&download=1` : `${url}?download=1`;
}

function buildDownloadFilename(item: LibraryWorkItem): string {
  const shortId = (item.jobId || 'work').slice(-8);
  const ext = item.type === 'video' ? 'mp4' : 'png';
  return `astraframe-${shortId}-${item.outputIndex + 1}.${ext}`;
}

function formatDurationBadge(seconds: number | null): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

export function LibraryLightboxModal({
  open,
  items,
  activeKey,
  onChangeKey,
  onClose,
  folders,
  onToggleFavorite,
  onAssignFolder,
  onCreateAndAssignFolder,
  onToggleTrash,
  onPurgeItem,
  busyKey,
  busyKeys,
}: LibraryLightboxModalProps) {
  const navigate = useNavigate();
  const toast = useToast();

  const [copied, setCopied] = useState(false);
  const [imageSrc, setImageSrc] = useState('');
  const [imageLoaded, setImageLoaded] = useState(false);
  const [videoRetryMap, setVideoRetryMap] = useState<Record<string, number>>({});
  const [videoReadyInstanceKey, setVideoReadyInstanceKey] = useState<string | null>(null);
  const [videoErrorInstanceKey, setVideoErrorInstanceKey] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [savingAssetKey, setSavingAssetKey] = useState<string | null>(null);
  const [savedAssetKeys, setSavedAssetKeys] = useState<Record<string, boolean>>({});

  const copyTimerRef = useRef<number | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const previewImgRef = useRef<HTMLImageElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);

  const activeIndex = useMemo(() => {
    if (!activeKey) return -1;
    return items.findIndex((it) => it.key === activeKey);
  }, [items, activeKey]);

  const item = activeIndex >= 0 ? items[activeIndex] : null;
  const activeVideoRetryNonce = item ? (videoRetryMap[item.key] ?? 0) : 0;
  const activeVideoInstanceKey =
    item && item.url ? `${item.key}:${item.url}:${activeVideoRetryNonce}` : '';
  const videoReady = Boolean(
    activeVideoInstanceKey && videoReadyInstanceKey === activeVideoInstanceKey,
  );
  const videoError = Boolean(
    activeVideoInstanceKey && videoErrorInstanceKey === activeVideoInstanceKey,
  );

  useEffect(() => {
    setCopied(false);
    setCreatingFolder(false);
    setNewFolderName('');
    setConfirmPurge(false);
    setImageLoaded(false);
    setImageSrc(item?.url || item?.thumbUrl || '');
  }, [item?.key, item?.url, item?.thumbUrl, open]);

  useEffect(() => {
    if (!open) {
      setVideoRetryMap({});
      setVideoReadyInstanceKey(null);
      setVideoErrorInstanceKey(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !item || item.type !== 'image') return;
    const el = previewImgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setImageLoaded(true);
    }
  }, [open, item, imageSrc]);

  useEffect(() => {
    if (!open || !item || item.type !== 'video' || !activeVideoInstanceKey) return;
    const el = previewVideoRef.current;
    if (el && el.readyState >= 2) {
      setVideoReadyInstanceKey(activeVideoInstanceKey);
      setVideoErrorInstanceKey((prev) => (prev === activeVideoInstanceKey ? null : prev));
    }
  }, [open, activeVideoInstanceKey, item?.type]);

  useEffect(() => {
    if (creatingFolder) {
      requestAnimationFrame(() => {
        newFolderInputRef.current?.focus();
      });
    }
  }, [creatingFolder]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleGoPrev = useCallback(() => {
    if (items.length <= 1 || activeIndex < 0) return;
    const prevIdx = (activeIndex - 1 + items.length) % items.length;
    onChangeKey(items[prevIdx].key);
  }, [items, activeIndex, onChangeKey]);

  const handleGoNext = useCallback(() => {
    if (items.length <= 1 || activeIndex < 0) return;
    const nextIdx = (activeIndex + 1) % items.length;
    onChangeKey(items[nextIdx].key);
  }, [items, activeIndex, onChangeKey]);

  useEffect(() => {
    if (!open || !item) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;

      const target = e.target as HTMLElement | null;
      const isEditing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape') {
        e.preventDefault();
        if (creatingFolder) {
          setCreatingFolder(false);
          setNewFolderName('');
          return;
        }
        if (confirmPurge) {
          setConfirmPurge(false);
          return;
        }
        onClose();
        return;
      }

      if (isEditing || items.length <= 1) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handleGoPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleGoNext();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, item, items.length, creatingFolder, confirmPurge, onClose, handleGoPrev, handleGoNext]);

  const handleCopyPrompt = useCallback(async () => {
    if (!item) return;
    const text = (item.fullPrompt || item.prompt || '').trim();
    if (!text) return;

    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }

    setCopied(true);
    toast.success('已复制完整提示词');
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
  }, [item, toast]);

  const handleSaveAsFlowAsset = useCallback(async () => {
    if (!item || item.type !== 'image' || savingAssetKey === item.key) return;
    setSavingAssetKey(item.key);
    try {
      const { projects } = await flowApi.listProjects();
      let targetProjectId: string | undefined;
      if (item.projectId && projects.some((p) => p.id === item.projectId)) {
        targetProjectId = item.projectId;
      } else if (projects.length > 0) {
        const sorted = [...projects].sort((a, b) => {
          const ta = Date.parse(a.updated_at || a.created_at || '') || 0;
          const tb = Date.parse(b.updated_at || b.created_at || '') || 0;
          return tb - ta;
        });
        targetProjectId = sorted[0].id;
      } else {
        const created = await flowApi.createProject({
          title: '星映创作项目',
          aspect_ratio: '16:9',
        });
        targetProjectId = created.id;
      }

      const rawPrompt = (item.fullPrompt || item.prompt || '').trim();
      const cleanedName = rawPrompt
        .replace(/[\r\n]+/g, ' ')
        .replace(/[@#$%^&*<>\\/|]+/g, '')
        .trim()
        .slice(0, 20);
      const assetName = cleanedName || `作品素材_${item.jobId.slice(-6)}`;

      const asset = await flowApi.createAssetFromJob({
        job_id: item.jobId,
        output_index: item.outputIndex,
        project_id: targetProjectId,
        name: assetName,
        category: 'ingredient',
        description: rawPrompt.slice(0, 240),
      });

      setSavedAssetKeys((prev) => ({ ...prev, [item.key]: true }));
      toast.success(
        '已存为 Flow 参考素材',
        `已保存为「@${asset.name}」，可在 Flow 工作室输入 @ 引用`,
      );
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : '保存为 Flow 参考素材失败，请稍后重试';
      toast.error('保存失败', message);
    } finally {
      setSavingAssetKey(null);
    }
  }, [item, savingAssetKey, toast]);

  if (!open || !item) return null;

  const fullPrompt = (item.fullPrompt || item.prompt || '').trim();
  const isBusy = Boolean(busyKeys?.[item.key] || busyKey === item.key);
  const isSavingAsset = savingAssetKey === item.key;
  const isSavedAsset = Boolean(savedAssetKeys[item.key]);
  const durationLabel = formatDurationBadge(item.durationSeconds);
  const downloadHref = buildDownloadHref(item.url);
  const downloadFilename = buildDownloadFilename(item);
  const videoAspectRatio = resolveVideoAspectRatio(item.width, item.height, null);
  const cachedVideoPosterUrl = buildCachedPosterThumbUrl(item.posterUrl, null);

  const flowContinueUrl = (() => {
    const sp = new URLSearchParams();
    if (fullPrompt) sp.set('prompt', fullPrompt);
    sp.set('mode', item.type === 'video' ? 'text_to_video' : 'create_image');
    if (item.modelId) sp.set('model', item.modelId);
    return `/studio?${sp.toString()}`;
  })();

  const batchReuseUrl = (() => {
    const sp = new URLSearchParams();
    if (fullPrompt) sp.set('prompt', fullPrompt);
    return `/console/batch?${sp.toString()}`;
  })();

  const handleSubmitNewFolder = async () => {
    const trimmed = newFolderName.trim().slice(0, 48);
    if (!trimmed) {
      setCreatingFolder(false);
      setNewFolderName('');
      return;
    }
    await onCreateAndAssignFolder(item, trimmed);
    setCreatingFolder(false);
    setNewFolderName('');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="作品详情预览"
      data-testid="library-lightbox-modal"
      onClick={onClose}
    >
      <div
        className="relative flex max-h-[94vh] w-full max-w-[1320px] flex-col gap-3 sm:gap-4 lg:h-[88vh] lg:flex-row"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Center / Left High-Res Media Stage */}
        <div className="relative flex min-h-[320px] flex-1 flex-col items-center justify-center overflow-hidden rounded-2xl border border-white/10 bg-slate-900/55 p-4 sm:p-6">
          {/* Top-left counter pill + mobile close */}
          <div className="absolute top-3 left-3 right-3 z-30 flex items-center justify-between pointer-events-none">
            <span className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-slate-950/65 px-3 py-1 text-xs font-semibold text-white/90 backdrop-blur-md pf-num">
              {item.type === 'video' ? (
                <Film className="h-3.5 w-3.5 text-sky-400" />
              ) : (
                <ImageIcon className="h-3.5 w-3.5 text-sky-400" />
              )}
              <span>
                {activeIndex + 1} / {items.length}
              </span>
            </span>

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭灯箱"
              className="pointer-events-auto inline-flex lg:hidden h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-slate-950/65 text-white/90 backdrop-blur-md transition-colors hover:bg-white hover:text-[#0B1220]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Left / Right Chevrons */}
          {items.length > 1 && (
            <>
              <button
                type="button"
                onClick={handleGoPrev}
                data-testid="library-lightbox-prev-btn"
                aria-label="上一件作品"
                title="上一件（←）"
                className="absolute left-3 top-1/2 z-30 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-slate-950/60 text-white shadow-panel backdrop-blur-md transition-all hover:bg-white hover:text-[#0B1220]"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
              <button
                type="button"
                onClick={handleGoNext}
                data-testid="library-lightbox-next-btn"
                aria-label="下一件作品"
                title="下一件（→）"
                className="absolute right-3 top-1/2 z-30 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-slate-950/60 text-white shadow-panel backdrop-blur-md transition-all hover:bg-white hover:text-[#0B1220]"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            </>
          )}

          {/* High-Res Preview */}
          {item.type === 'video' ? (
            <div
              className={`relative isolate z-0 w-full overflow-hidden rounded-xl bg-black shadow-modal ${
                videoAspectRatio < 0.9
                  ? 'h-[72vh] max-h-full min-h-[240px] max-w-[420px]'
                  : videoAspectRatio < 1.15
                    ? 'h-[68vh] max-h-full min-h-[240px] max-w-[600px]'
                    : 'aspect-video max-h-[min(74vh,100%)] min-h-[220px]'
              }`}
              style={videoAspectRatio >= 1.15 ? { aspectRatio: String(videoAspectRatio) } : undefined}
            >
              {!videoReady && !videoError && cachedVideoPosterUrl && (
                <img
                  src={cachedVideoPosterUrl}
                  alt=""
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 h-full w-full object-contain"
                />
              )}
              {!videoReady && !videoError && (
                <div className="pointer-events-none absolute top-3 left-1/2 z-20 -translate-x-1/2 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-slate-950/75 px-2.5 py-1 text-[11px] font-medium text-white/90 backdrop-blur-md">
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
                        setVideoErrorInstanceKey(null);
                        setVideoReadyInstanceKey(null);
                        setVideoRetryMap((prev) => ({
                          ...prev,
                          [item.key]: (prev[item.key] ?? 0) + 1,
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
                ref={previewVideoRef}
                key={activeVideoInstanceKey}
                src={item.url}
                poster={cachedVideoPosterUrl || undefined}
                controls
                autoPlay
                loop
                playsInline
                preload="auto"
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
                }}
                onError={() => setVideoErrorInstanceKey(activeVideoInstanceKey)}
                className="relative z-10 h-full w-full object-contain"
              />
            </div>
          ) : (
            <div className="relative flex max-h-[78vh] max-w-full items-center justify-center">
              {!imageLoaded && (
                <div className="absolute inset-0 flex items-center justify-center">
                  <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-slate-950/70 px-3.5 py-1.5 text-xs font-medium text-white/90 backdrop-blur-md">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
                    正在加载原图...
                  </div>
                </div>
              )}
              <img
                ref={previewImgRef}
                key={item.key}
                src={imageSrc || item.url}
                alt={item.prompt || '作品原图'}
                decoding="async"
                onLoad={() => setImageLoaded(true)}
                onError={() => {
                  if (item.thumbUrl && imageSrc !== item.thumbUrl) {
                    setImageSrc(item.thumbUrl);
                  } else {
                    setImageLoaded(true);
                  }
                }}
                className={`max-h-[78vh] max-w-full rounded-xl object-contain shadow-modal transition-opacity duration-200 ${
                  imageLoaded ? 'opacity-100' : 'opacity-0'
                }`}
              />
            </div>
          )}

          {items.length > 1 && (
            <span className="pointer-events-none absolute bottom-3 left-1/2 z-30 -translate-x-1/2 hidden sm:inline-flex items-center rounded-full bg-slate-950/55 px-3 py-1 text-[11px] text-white/70 backdrop-blur-md">
              支持键盘 ← / → 切换 · ESC 关闭
            </span>
          )}
        </div>

        {/* Right Clean White Info & Action Panel */}
        <aside className="w-full lg:w-[360px] shrink-0 bg-white rounded-2xl p-5 flex flex-col justify-between gap-4 overflow-y-auto flow-scrollbar-thin shadow-modal text-[#0B1220]">
          <div className="space-y-4">
            {/* Header & Close */}
            <div className="flex items-start justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                {item.sourceKind === 'batch' ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF2FF] px-2.5 py-0.5 text-[11px] font-semibold text-[#1D4ED8]">
                    <Layers className="h-3 w-3 shrink-0" />
                    <span>批量生图</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#F1F4F8] px-2.5 py-0.5 text-[11px] font-semibold text-[#0B1220]">
                    <Sparkles className="h-3 w-3 shrink-0 text-[#2563EB]" />
                    <span>Flow 工作室</span>
                  </span>
                )}

                <span className="inline-flex items-center gap-1 rounded-full border border-slate-200/80 bg-[#F8F9FB] px-2 py-0.5 text-[11px] font-medium text-slate-600">
                  {item.type === 'video' ? '视频' : '图像'}
                </span>

                {item.trashed && (
                  <span className="inline-flex items-center rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                    回收站中
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={onClose}
                data-testid="library-lightbox-close-btn"
                aria-label="关闭灯箱"
                className="hidden lg:inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Source Link / Batch Title & Technical Metadata */}
            <div className="rounded-xl border border-slate-900/[0.06] bg-[#F8F9FB] p-3 space-y-2 text-xs">
              {item.sourceKind === 'batch' && item.batchTitle && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 shrink-0">所属批次</span>
                  <span
                    className="truncate font-semibold text-[#0B1220]"
                    title={item.batchTitle}
                  >
                    {item.batchTitle}
                  </span>
                </div>
              )}

              {item.sourceKind !== 'batch' && item.projectId && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 shrink-0">所属项目</span>
                  <Link
                    to={`/studio/${encodeURIComponent(item.projectId)}`}
                    onClick={onClose}
                    className="inline-flex items-center gap-1 truncate font-semibold text-[#2563EB] hover:underline"
                    title={item.projectTitle || '前往项目工作台'}
                  >
                    <span className="truncate">{item.projectTitle || '打开所属项目'}</span>
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </Link>
                </div>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400 shrink-0">生成模型</span>
                <span className="truncate font-semibold text-[#0B1220]" title={item.model || item.modelId}>
                  {item.model || item.modelId || '—'}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400 shrink-0">规格参数</span>
                <span className="pf-num font-medium text-slate-700">
                  {[
                    item.resolution || null,
                    item.width && item.height ? `${item.width}×${item.height}` : null,
                    durationLabel,
                  ]
                    .filter(Boolean)
                    .join(' · ') || '—'}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-slate-400 shrink-0">
                  <Clock className="h-3 w-3" />
                  创建时间
                </span>
                <span className="pf-num text-[11px] text-slate-600">
                  {formatDateTime(item.created)}
                </span>
              </div>
            </div>

            {/* Full Prompt Box + Copy Button */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold tracking-wide text-slate-500">
                  完整提示词
                </span>
                {fullPrompt && (
                  <button
                    type="button"
                    onClick={() => void handleCopyPrompt()}
                    data-testid="library-lightbox-copy-prompt-btn"
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                      copied
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                    }`}
                  >
                    {copied ? (
                      <>
                        <Check className="h-3 w-3" />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        复制
                      </>
                    )}
                  </button>
                )}
              </div>
              <div className="max-h-36 overflow-y-auto flow-scrollbar-thin rounded-xl border border-slate-900/[0.07] bg-[#F8F9FB] p-3 text-xs leading-relaxed text-slate-700 whitespace-pre-wrap break-words">
                {fullPrompt || '（该作品暂无提示词记录）'}
              </div>
            </div>

            {/* Folder Assignment + Favorite / Trash Controls */}
            <div className="space-y-3 border-t border-slate-100 pt-3">
              {/* Folder Assignment Selector */}
              {!item.trashed && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold tracking-wide text-slate-500">
                      <Folder className="h-3 w-3" />
                      所属文件夹
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setCreatingFolder((prev) => !prev);
                        setNewFolderName('');
                      }}
                      className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-[#2563EB] hover:underline"
                    >
                      <Plus className="h-3 w-3" />
                      新建
                    </button>
                  </div>

                  {creatingFolder && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleSubmitNewFolder();
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        ref={newFolderInputRef}
                        type="text"
                        maxLength={48}
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        placeholder="输入新文件夹名回车..."
                        className="flex-1 min-w-0 rounded-xl border border-[#2563EB] bg-white px-2.5 py-1.5 text-xs text-[#0B1220] placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#2563EB]/20"
                      />
                      <button
                        type="submit"
                        disabled={isBusy}
                        className="inline-flex h-7 items-center justify-center rounded-xl bg-[#0B1220] px-2.5 text-xs font-semibold text-white hover:bg-[#1E293B] disabled:opacity-50"
                      >
                        确定
                      </button>
                    </form>
                  )}

                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onAssignFolder(item, '')}
                      className={`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors disabled:opacity-50 ${
                        !item.folder
                          ? 'bg-[#0B1220] text-white'
                          : 'bg-[#F1F4F8] text-slate-600 hover:bg-slate-200/80 hover:text-[#0B1220]'
                      }`}
                    >
                      未分类
                    </button>
                    {folders.map((folderName) => {
                      const active = item.folder === folderName;
                      return (
                        <button
                          key={folderName}
                          type="button"
                          disabled={isBusy}
                          onClick={() => void onAssignFolder(item, folderName)}
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors max-w-[140px] disabled:opacity-50 ${
                            active
                              ? 'bg-[#EEF2FF] text-[#1D4ED8] ring-1 ring-[#2563EB]/30'
                              : 'bg-[#F1F4F8] text-slate-600 hover:bg-slate-200/80 hover:text-[#0B1220]'
                          }`}
                        >
                          <Folder className="h-3 w-3 shrink-0" />
                          <span className="truncate">{folderName}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Favorite + Trash / Restore Row */}
              <div className="flex items-center gap-2">
                {!item.trashed && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void onToggleFavorite(item)}
                    data-testid="library-lightbox-favorite-btn"
                    className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors disabled:opacity-50 ${
                      item.favorite
                        ? 'border-rose-200 bg-rose-50 text-rose-600 hover:bg-rose-100'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                    }`}
                  >
                    <Heart
                      className={`h-3.5 w-3.5 ${
                        item.favorite ? 'fill-rose-500 text-rose-500' : ''
                      }`}
                    />
                    <span>{item.favorite ? '已收藏' : '收藏'}</span>
                  </button>
                )}

                {item.trashed ? (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onToggleTrash(item, false)}
                      data-testid="library-lightbox-restore-btn"
                      className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#2563EB]/25 bg-[#EEF2FF] px-3 py-2 text-xs font-semibold text-[#1D4ED8] transition-colors hover:bg-[#E0E7FF] disabled:opacity-50"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>还原作品</span>
                    </button>

                    {onPurgeItem &&
                      (confirmPurge ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setConfirmPurge(false);
                            void onPurgeItem(item);
                          }}
                          className="inline-flex items-center justify-center gap-1 rounded-xl bg-rose-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-rose-700 disabled:opacity-50"
                        >
                          确认彻底删除
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmPurge(true)}
                          className="inline-flex items-center justify-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>彻底删除</span>
                        </button>
                      ))}
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void onToggleTrash(item, true)}
                    data-testid="library-lightbox-trash-btn"
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>移入回收站</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Bottom Primary & Cross-Workspace Actions */}
          <div className="space-y-2 border-t border-slate-100 pt-3.5">
            <a
              href={downloadHref}
              download={downloadFilename}
              data-testid="library-lightbox-download-btn"
              className="pf-btn-primary w-full py-2.5 text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载原文件</span>
            </a>

            <button
              type="button"
              onClick={() => {
                onClose();
                navigate(flowContinueUrl);
              }}
              data-testid="library-lightbox-continue-flow-btn"
              className="pf-btn-secondary w-full py-2 text-xs"
            >
              <Sparkles className="h-3.5 w-3.5 text-[#2563EB]" />
              <span>在 Flow 工作室继续创作</span>
            </button>

            {item.type === 'image' && (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    navigate(batchReuseUrl);
                  }}
                  data-testid="library-lightbox-reuse-batch-btn"
                  className="inline-flex items-center justify-center gap-1.5 rounded-full border border-slate-900/[0.12] bg-white px-3 py-2 text-xs font-semibold text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
                >
                  <Layers className="h-3.5 w-3.5 text-slate-500 shrink-0" />
                  <span className="truncate">去批量生图复用</span>
                </button>

                <button
                  type="button"
                  disabled={isSavingAsset}
                  onClick={() => void handleSaveAsFlowAsset()}
                  data-testid="library-lightbox-save-asset-btn"
                  className={`inline-flex items-center justify-center gap-1.5 rounded-full border px-3 py-2 text-xs font-semibold transition-colors disabled:opacity-50 ${
                    isSavedAsset
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      : 'border-[#C7D2FE] bg-[#EEF2FF] text-[#1D4ED8] hover:bg-[#E0E7FF]'
                  }`}
                >
                  {isSavingAsset ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                  ) : isSavedAsset ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <FolderPlus className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate">
                    {isSavedAsset ? '已存为素材' : '存为 Flow 参考素材'}
                  </span>
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

export default LibraryLightboxModal;
