import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Archive,
  Check,
  CheckSquare,
  Download,
  Film,
  Folder,
  FolderInput,
  FolderMinus,
  Heart,
  Image as ImageIcon,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { LibraryLightboxModal } from '@/components/library/LibraryLightboxModal';
import { LibrarySidebar } from '@/components/library/LibrarySidebar';
import {
  LibraryTopBar,
  type LibraryDensity,
} from '@/components/library/LibraryTopBar';
import { CheckoutModal } from '@/components/store/CheckoutModal';
import { Skeleton } from '@/components/ui/Skeleton';
import { useAuth } from '@/context/AuthContext';
import { usePublicConfig } from '@/context/PublicConfigContext';
import { useToast } from '@/context/ToastContext';
import { useLiveStore } from '@/hooks/useLiveModels';
import { api, ApiError } from '@/lib/api';
import type {
  LibraryCounts,
  LibraryMarksResponse,
  LibrarySourceFilter,
  LibraryView,
  LibraryWorkItem,
  StoreProduct,
} from '@/types/api';

const SIDEBAR_STORAGE_KEY = 'pf_library_sidebar_collapsed';
const MAX_ZIP_KEYS = 100;
const MAX_BULK_MUTATION_KEYS = 100;

const VALID_VIEWS = new Set<LibraryView>(['all', 'image', 'video', 'favorites', 'trash']);

const EMPTY_COUNTS: LibraryCounts = {
  all: 0,
  image: 0,
  video: 0,
  favorites: 0,
  trash: 0,
  folders: {},
};

const FALLBACK_REDEEM_PRODUCT: StoreProduct = {
  id: 'library_redeem_universal',
  sku: 'LIB-REDEEM',
  name: '算力套餐与通用积分兑换码核销',
  subtitle: '支持任意在售生图包、视频时长包与通用积分兑换码一键核销',
  product_type: 'balance_pack',
  price_cents: 9900,
  original_price_cents: 9900,
  grant_balance_cents: 9900,
  grant_image_units: 0,
  grant_video_seconds: 0,
  badge: '秒级入账',
  features: ['全站图像与视频模型通用', '永久有效，原子入账'],
  allowed_models: ['*'],
  allowed_model_names: [],
  quota_bucket: 'balance_all',
  sales_count: 0,
  sort_order: 0,
  enabled: true,
};

const DENSITY_GRID_CLASSES: Record<LibraryDensity, string> = {
  large: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5',
  standard: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4',
  compact: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3',
};

const DENSITY_ASPECT_CLASSES: Record<LibraryDensity, string> = {
  large: 'aspect-[16/10]',
  standard: 'aspect-[4/3]',
  compact: 'aspect-square',
};

function chunkKeys(keys: string[], size = MAX_BULK_MUTATION_KEYS): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < keys.length; i += size) {
    chunks.push(keys.slice(i, i + size));
  }
  return chunks;
}

function parseInitialView(raw: string | null): LibraryView {
  if (raw && VALID_VIEWS.has(raw as LibraryView)) {
    return raw as LibraryView;
  }
  return 'all';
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

function formatDurationShort(seconds: number | null): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

function getViewHeading(view: LibraryView, activeFolder: string): string {
  if (view === 'trash') return '回收站';
  if (activeFolder) {
    if (view === 'image') return `${activeFolder} · 图像`;
    if (view === 'video') return `${activeFolder} · 视频`;
    if (view === 'favorites') return `${activeFolder} · 收藏`;
    return activeFolder;
  }
  switch (view) {
    case 'image':
      return '图像作品';
    case 'video':
      return '视频作品';
    case 'favorites':
      return '收藏夹';
    case 'all':
    default:
      return '全部作品';
  }
}

interface LibraryWorkCardProps {
  item: LibraryWorkItem;
  view: LibraryView;
  density: LibraryDensity;
  selectMode: boolean;
  isSelected: boolean;
  isBusy: boolean;
  onCardClick: (item: LibraryWorkItem) => void;
  onToggleSelect: (key: string) => void;
  onToggleFavorite: (item: LibraryWorkItem) => void;
  onTrashOrRestore: (item: LibraryWorkItem, trashed: boolean) => void;
}

const LibraryWorkCard = React.memo(function LibraryWorkCard({
  item,
  view,
  density,
  selectMode,
  isSelected,
  isBusy,
  onCardClick,
  onToggleSelect,
  onToggleFavorite,
  onTrashOrRestore,
}: LibraryWorkCardProps) {
  const preferredImgSrc = item.thumbUrl || item.url;
  const [imgSrc, setImgSrc] = useState(preferredImgSrc);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [hoverPlaying, setHoverPlaying] = useState(false);
  const [hoverActivated, setHoverActivated] = useState(false);
  const [isNearViewport, setIsNearViewport] = useState<boolean>(
    () => typeof IntersectionObserver === 'undefined',
  );
  const cardRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const isPointerInsideRef = useRef(false);

  const itemWithPosterThumb = item as LibraryWorkItem & {
    posterThumbUrl?: string | null;
    poster_thumb_url?: string | null;
  };
  const posterThumbUrl =
    item.type === 'video'
      ? buildPosterThumbUrl(
          item.posterUrl,
          itemWithPosterThumb.posterThumbUrl ?? itemWithPosterThumb.poster_thumb_url,
        )
      : null;
  const hasRealPosterFrame =
    item.type === 'video' &&
    hasRealVideoPosterFrame(
      item.posterUrl ||
        itemWithPosterThumb.posterThumbUrl ||
        itemWithPosterThumb.poster_thumb_url,
    );
  const videoPreload: 'none' | 'metadata' | 'auto' = hoverActivated
    ? 'auto'
    : hasRealPosterFrame
      ? 'none'
      : isNearViewport
        ? 'metadata'
        : 'none';

  useEffect(() => {
    setImgSrc((prev) => (prev === preferredImgSrc ? prev : preferredImgSrc));
  }, [preferredImgSrc]);

  useEffect(() => {
    isPointerInsideRef.current = false;
    setHoverPlaying(false);
    setHoverActivated(false);
  }, [item.key]);

  useEffect(() => {
    if (item.type !== 'video' || hasRealPosterFrame || isNearViewport) return;
    if (typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }
    const target = cardRef.current;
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
  }, [item.type, item.key, hasRealPosterFrame, isNearViewport]);

  useEffect(() => {
    if (item.type !== 'image') return;
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setImgLoaded(true);
    } else {
      setImgLoaded(false);
    }
  }, [imgSrc, item.type]);

  const aspectClass = DENSITY_ASPECT_CLASSES[density];
  const durationLabel = formatDurationShort(item.durationSeconds);
  const inTrash = view === 'trash' || item.trashed;
  const sourceLabel = item.sourceKind === 'batch' ? '批量' : 'Flow';
  const downloadHref = buildDownloadHref(item.url);
  const downloadName = buildDownloadFilename(item);

  const handleVideoMouseEnter = () => {
    if (item.type !== 'video') return;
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
            setHoverPlaying(true);
          } else {
            el.pause();
          }
        })
        .catch(() => {
          setHoverPlaying(false);
        });
    } else if (isPointerInsideRef.current) {
      setHoverPlaying(true);
    }
  };

  const handleVideoMouseLeave = () => {
    if (item.type !== 'video') return;
    isPointerInsideRef.current = false;
    const el = videoRef.current;
    setHoverPlaying(false);
    if (!el) return;
    el.pause();
    try {
      el.currentTime = 0;
    } catch {
      // Ignore seek error before metadata loads
    }
  };

  return (
    <div
      ref={cardRef}
      role="button"
      tabIndex={0}
      data-testid="library-work-card"
      data-work-key={item.key}
      onClick={() => onCardClick(item)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onCardClick(item);
        }
      }}
      onMouseEnter={handleVideoMouseEnter}
      onMouseLeave={handleVideoMouseLeave}
      className={`group overflow-hidden rounded-[20px] border bg-white shadow-soft transition-all duration-200 hover:-translate-y-0.5 hover:shadow-panel-hover cursor-pointer flex flex-col self-start ${
        isSelected
          ? 'border-[#2563EB] ring-2 ring-[#2563EB]/25'
          : 'border-slate-900/[0.08] hover:border-slate-900/[0.16]'
      }`}
    >
      {/* Media Viewport */}
      <div className={`relative w-full bg-[#F1F4F8] overflow-hidden ${aspectClass}`}>
        {item.type === 'video' ? (
          <>
            <video
              key={item.key}
              ref={videoRef}
              src={item.url}
              poster={posterThumbUrl || undefined}
              muted
              loop
              playsInline
              preload={videoPreload}
              className="h-full w-full object-cover"
            />
            {!hoverPlaying && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950/10 transition-opacity"
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-slate-950/60 text-white shadow-panel backdrop-blur-md">
                  <Play className="h-4 w-4 fill-white translate-x-[1px]" />
                </span>
              </div>
            )}
            <span className="pointer-events-none absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-full bg-slate-950/65 px-2 py-0.5 text-[10.5px] font-semibold text-white backdrop-blur-md pf-num">
              <Film className="h-3 w-3 text-sky-300" />
              <span>{durationLabel ?? '视频'}</span>
            </span>
          </>
        ) : (
          <>
            {!imgLoaded && (
              <div
                aria-hidden="true"
                className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-[#F1F4F8] via-[#EEF2FF]/75 to-[#F1F4F8] animate-pulse"
              >
                <ImageIcon className="h-5 w-5 text-slate-300" />
              </div>
            )}
            <img
              ref={imgRef}
              src={imgSrc}
              alt={item.prompt || '作品缩略图'}
              loading="lazy"
              decoding="async"
              onLoad={() => setImgLoaded(true)}
              onError={() => {
                if (item.url && imgSrc !== item.url) {
                  setImgSrc(item.url);
                } else {
                  setImgLoaded(true);
                }
              }}
              className={`h-full w-full object-contain bg-[#F1F4F8] transition-all duration-300 group-hover:scale-[1.02] ${
                imgLoaded ? 'opacity-100' : 'opacity-0'
              }`}
            />
          </>
        )}

        {/* Top-Left Overlay: Selection Checkbox + Favorite Heart */}
        <div className="absolute top-2 left-2 flex items-center gap-1.5 z-10">
          <button
            type="button"
            data-testid="library-card-select-btn"
            aria-label={isSelected ? '取消选中作品' : '选中作品'}
            aria-pressed={isSelected}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(item.key);
            }}
            className={`flex h-7 w-7 items-center justify-center rounded-full border shadow-soft backdrop-blur-md transition-all ${
              isSelected
                ? 'border-[#2563EB] bg-[#2563EB] text-white opacity-100'
                : selectMode
                  ? 'border-slate-300/90 bg-white/95 text-transparent opacity-100 hover:border-[#2563EB]'
                  : 'border-slate-300/90 bg-white/90 text-transparent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:border-[#2563EB]'
            }`}
          >
            <Check className="h-3.5 w-3.5 stroke-[2.5]" />
          </button>

          {!inTrash && (
            <button
              type="button"
              disabled={isBusy}
              data-testid="library-card-favorite-btn"
              title={item.favorite ? '取消收藏' : '收藏作品'}
              aria-label={item.favorite ? '取消收藏' : '收藏作品'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleFavorite(item);
              }}
              className={`flex h-7 w-7 items-center justify-center rounded-full shadow-soft backdrop-blur-md transition-all disabled:opacity-60 ${
                item.favorite
                  ? 'bg-white/95 text-rose-500 opacity-100'
                  : 'bg-white/90 text-slate-600 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-white hover:text-rose-500'
              }`}
            >
              <Heart
                className={`h-3.5 w-3.5 ${
                  item.favorite ? 'fill-rose-500 text-rose-500' : ''
                }`}
              />
            </button>
          )}
        </div>

        {/* Top-Right Overlay: Source Badge + Hover Download */}
        <div className="absolute top-2 right-2 flex items-center gap-1.5 z-10">
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold backdrop-blur-md shadow-soft ${
              item.sourceKind === 'batch'
                ? 'bg-[#2563EB]/85 text-white'
                : 'bg-slate-950/60 text-white'
            }`}
          >
            {sourceLabel}
          </span>

          <a
            href={downloadHref}
            download={downloadName}
            onClick={(e) => e.stopPropagation()}
            title="下载原文件"
            aria-label="下载原文件"
            className="flex h-7 w-7 items-center justify-center rounded-full bg-white/92 text-[#0B1220] shadow-soft backdrop-blur-md opacity-0 transition-all group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[#0B1220] hover:text-white"
          >
            <Download className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>

      {/* Bottom Card Footer */}
      <div className="px-3 py-2 bg-white border-t border-slate-900/[0.04] space-y-1">
        <p
          className="text-[12px] font-medium text-[#0B1220] truncate"
          title={item.fullPrompt || item.prompt}
        >
          {item.prompt || '（无提示词记录）'}
        </p>

        <div className="flex items-center justify-between gap-1.5 min-h-[20px]">
          <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden text-[10.5px] text-slate-400">
            <span className="truncate font-medium text-slate-500">
              {item.model || item.modelId || 'AI 模型'}
            </span>
            {item.width && item.height ? (
              <span className="pf-num shrink-0">
                {item.width}×{item.height}
              </span>
            ) : durationLabel ? (
              <span className="pf-num shrink-0">{durationLabel}</span>
            ) : item.resolution ? (
              <span className="pf-num shrink-0">{item.resolution}</span>
            ) : null}
            {item.folder && (
              <span
                className="inline-flex items-center gap-0.5 rounded-full bg-[#EEF2FF] px-1.5 py-0.5 text-[10px] font-medium text-[#1D4ED8] truncate max-w-[76px] shrink-0"
                title={item.folder}
              >
                <Folder className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">{item.folder}</span>
              </span>
            )}
          </div>

          <button
            type="button"
            disabled={isBusy}
            data-testid={inTrash ? 'library-card-restore-btn' : 'library-card-trash-btn'}
            title={inTrash ? '还原作品' : '移入回收站'}
            aria-label={inTrash ? '还原作品' : '移入回收站'}
            onClick={(e) => {
              e.stopPropagation();
              onTrashOrRestore(item, !inTrash);
            }}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg transition-all disabled:opacity-50 ${
              inTrash
                ? 'text-[#2563EB] hover:bg-[#EEF2FF]'
                : 'text-slate-400 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-rose-50 hover:text-rose-600'
            }`}
          >
            {inTrash ? (
              <RotateCcw className="h-3.5 w-3.5" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
});

export function WorksLibraryPage() {
  const { org, refreshAuth } = useAuth();
  const publicCfg = usePublicConfig();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const { models, products, paymentMethods } = useLiveStore({ intervalMs: 30_000 });

  // View & Filter State
  const [view, setView] = useState<LibraryView>(() =>
    parseInitialView(searchParams.get('view')),
  );
  const [sourceFilter, setSourceFilter] = useState<LibrarySourceFilter>('all');
  const [activeFolder, setActiveFolder] = useState<string>(() => {
    const initialView = parseInitialView(searchParams.get('view'));
    if (initialView === 'trash') return '';
    return (searchParams.get('folder') || '').trim();
  });
  const [customFolders, setCustomFolders] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [density, setDensity] = useState<LibraryDensity>('standard');

  // Data State
  const [items, setItems] = useState<LibraryWorkItem[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [marks, setMarks] = useState<LibraryMarksResponse | null>(null);

  // Selection & UI State
  const [selectMode, setSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [lightboxKey, setLightboxKey] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [redeemModalOpen, setRedeemModalOpen] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [folderPopoverOpen, setFolderPopoverOpen] = useState(false);
  const [dockNewFolderName, setDockNewFolderName] = useState('');
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState(false);
  const [busyBulk, setBusyBulk] = useState(false);
  const [busyItemKeys, setBusyItemKeys] = useState<Record<string, boolean>>({});

  const fetchSeqRef = useRef(0);
  const marksSeqRef = useRef(0);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const itemsRef = useRef<LibraryWorkItem[]>(items);
  itemsRef.current = items;
  const lightboxKeyRef = useRef<string | null>(lightboxKey);
  lightboxKeyRef.current = lightboxKey;
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;
  const lastUrlSyncRef = useRef<string>(searchParams.toString());

  // Debounce search query (250ms)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Helper: push user-initiated view/folder changes into URL without reactive loops
  const syncUrlParams = useCallback((nextView: LibraryView, nextFolder: string) => {
    const next = new URLSearchParams();
    if (nextView !== 'all') next.set('view', nextView);
    if (nextFolder && nextView !== 'trash') next.set('folder', nextFolder);
    const nextStr = next.toString();
    if (nextStr !== lastUrlSyncRef.current) {
      lastUrlSyncRef.current = nextStr;
      setSearchParamsRef.current(next, { replace: false });
    }
  }, []);

  // Sync incoming external URL query changes (browser Back/Forward or <Link to="/library">)
  useEffect(() => {
    const currentStr = searchParams.toString();
    if (lastUrlSyncRef.current === currentStr) return;
    lastUrlSyncRef.current = currentStr;
    const urlView = parseInitialView(searchParams.get('view'));
    const urlFolder = urlView === 'trash' ? '' : (searchParams.get('folder') || '').trim();
    setView((prev) => (prev === urlView ? prev : urlView));
    setActiveFolder((prev) => (prev === urlFolder ? prev : urlFolder));
  }, [searchParams]);

  // Close lightbox cleanly whenever view, activeFolder, or sourceFilter changes
  useEffect(() => {
    setLightboxKey(null);
  }, [view, activeFolder, sourceFilter]);

  // Close dock folder popover on outside click / Escape
  useEffect(() => {
    if (!folderPopoverOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && dockRef.current?.contains(target)) return;
      setFolderPopoverOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        setFolderPopoverOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [folderPopoverOpen]);

  // Reset confirmPurge when selection empties or view changes
  useEffect(() => {
    if (selectedKeys.size === 0) {
      setFolderPopoverOpen(false);
      setConfirmPurgeOpen(false);
    }
  }, [selectedKeys.size]);

  const loadMarks = useCallback(async () => {
    const seq = ++marksSeqRef.current;
    try {
      const res = await api.getLibraryMarks();
      if (seq !== marksSeqRef.current) return;
      setMarks(res);
    } catch {
      // Keep previous marks on transient error
    }
  }, []);

  const loadWorks = useCallback(
    async (opts: { offset?: number; append?: boolean; isManualRefresh?: boolean } = {}) => {
      const { offset = 0, append = false, isManualRefresh = false } = opts;
      const seq = ++fetchSeqRef.current;

      if (append) {
        setLoadingMore(true);
      } else if (isManualRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }

      try {
        const res = await api.listLibraryWorks({
          view,
          source: sourceFilter,
          folder: view === 'trash' ? undefined : activeFolder || undefined,
          q: debouncedQuery || undefined,
          offset,
        });
        if (seq !== fetchSeqRef.current) return;

        setMore(res.more);
        if (append) {
          setItems((prev) => {
            const existing = new Set(prev.map((it) => it.key));
            const uniqueNew = res.items.filter((it) => !existing.has(it.key));
            return [...prev, ...uniqueNew];
          });
        } else {
          setItems(res.items);
        }
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        const msg = err instanceof ApiError ? err.message : '加载作品库失败，请稍后重试';
        toast.error('加载作品失败', msg);
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
          setRefreshing(false);
        }
      }
    },
    [view, sourceFilter, activeFolder, debouncedQuery, toast],
  );

  // Initial marks load
  useEffect(() => {
    void loadMarks();
  }, [loadMarks]);

  // Reload works whenever view, sourceFilter, activeFolder, or debouncedQuery changes
  useEffect(() => {
    setSelectedKeys(new Set());
    setFolderPopoverOpen(false);
    setConfirmPurgeOpen(false);
    void loadWorks({ offset: 0, append: false });
  }, [loadWorks]);

  const counts = marks?.counts ?? EMPTY_COUNTS;

  // Sorted merged union of server folders + user-created custom folders
  const allFolders = useMemo(() => {
    const set = new Set<string>();
    for (const f of marks?.folders ?? []) {
      const trimmed = f.trim();
      if (trimmed) set.add(trimmed);
    }
    for (const f of customFolders) {
      const trimmed = f.trim();
      if (trimmed) set.add(trimmed);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [marks?.folders, customFolders]);

  const activeRedeemProduct: StoreProduct = useMemo(() => {
    if (products.length === 0) return FALLBACK_REDEEM_PRODUCT;
    return (
      products.find((p) => p.product_type === 'balance_pack') ??
      products.find((p) => p.product_type === 'image_pack') ??
      products[0]
    );
  }, [products]);

  const handleToggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage error
      }
      return next;
    });
  }, []);

  const handleResetToAll = useCallback(() => {
    setView('all');
    setActiveFolder('');
    syncUrlParams('all', '');
  }, [syncUrlParams]);

  const handleSidebarSelectView = useCallback(
    (nextView: LibraryView) => {
      setView(nextView);
      setActiveFolder('');
      syncUrlParams(nextView, '');
    },
    [syncUrlParams],
  );

  const handleTopBarSelectView = useCallback(
    (nextView: LibraryView) => {
      const nextFolder = nextView === 'trash' ? '' : activeFolder;
      setView(nextView);
      if (nextView === 'trash') {
        setActiveFolder('');
      }
      syncUrlParams(nextView, nextFolder);
    },
    [activeFolder, syncUrlParams],
  );

  const handleSelectFolder = useCallback(
    (folderName: string) => {
      const nextView = view === 'trash' ? 'all' : view;
      setActiveFolder(folderName);
      if (view === 'trash') {
        setView('all');
      }
      syncUrlParams(nextView, folderName);
    },
    [view, syncUrlParams],
  );

  const handleClearActiveFolder = useCallback(() => {
    setActiveFolder('');
    syncUrlParams(view, '');
  }, [view, syncUrlParams]);

  const handleCreateFolder = useCallback(
    (name: string) => {
      const trimmed = name.trim().slice(0, 48);
      if (!trimmed) return;
      setCustomFolders((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
      toast.success(`已创建文件夹「${trimmed}」`, '现在可以将作品归类到该文件夹');
    },
    [toast],
  );

  const handleToggleSelectMode = useCallback(() => {
    setSelectMode((prev) => {
      const next = !prev;
      if (!next) {
        setSelectedKeys(new Set());
        setFolderPopoverOpen(false);
        setConfirmPurgeOpen(false);
      }
      return next;
    });
  }, []);

  const handleToggleSelectKey = useCallback((key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const allOnPageSelected = useMemo(
    () => items.length > 0 && items.every((it) => selectedKeys.has(it.key)),
    [items, selectedKeys],
  );

  const handleToggleSelectAllPage = useCallback(() => {
    if (allOnPageSelected) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(items.map((it) => it.key)));
    }
  }, [allOnPageSelected, items]);

  const handleCardClick = useCallback(
    (item: LibraryWorkItem) => {
      if (selectMode) {
        handleToggleSelectKey(item.key);
      } else {
        setLightboxKey(item.key);
      }
    },
    [selectMode, handleToggleSelectKey],
  );

  const setKeyBusy = useCallback((key: string, busy: boolean) => {
    setBusyItemKeys((prev) => {
      if (busy) {
        return { ...prev, [key]: true };
      }
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const advanceLightboxOnRemove = useCallback(
    (removedKey: string, snapshotBeforeRemove: LibraryWorkItem[]) => {
      if (lightboxKeyRef.current !== removedKey) return;
      const oldIdx = snapshotBeforeRemove.findIndex((it) => it.key === removedKey);
      const remaining = snapshotBeforeRemove.filter((it) => it.key !== removedKey);
      const nextItem =
        remaining.length > 0
          ? remaining[Math.min(Math.max(0, oldIdx), remaining.length - 1)]
          : null;
      setLightboxKey(nextItem ? nextItem.key : null);
    },
    [],
  );

  const rollbackSingleItem = useCallback(
    (seqAtStart: number, originalItem: LibraryWorkItem, originalIndex: number) => {
      if (fetchSeqRef.current !== seqAtStart) return;
      setItems((curr) => {
        const existsIdx = curr.findIndex((it) => it.key === originalItem.key);
        if (existsIdx >= 0) {
          return curr.map((it) => (it.key === originalItem.key ? originalItem : it));
        }
        const insertAt = Math.min(Math.max(0, originalIndex), curr.length);
        return [...curr.slice(0, insertAt), originalItem, ...curr.slice(insertAt)];
      });
    },
    [],
  );

  const handleToggleFavoriteSingle = useCallback(
    async (item: LibraryWorkItem) => {
      const nextFav = !item.favorite;
      const seqAtStart = fetchSeqRef.current;
      const snapshot = itemsRef.current;
      const originalIndex = snapshot.findIndex((it) => it.key === item.key);
      const originalItem = originalIndex >= 0 ? snapshot[originalIndex] : item;
      const removesFromView = view === 'favorites' && !nextFav;

      setKeyBusy(item.key, true);
      setItems((curr) => {
        if (removesFromView) {
          return curr.filter((it) => it.key !== item.key);
        }
        return curr.map((it) => (it.key === item.key ? { ...it, favorite: nextFav } : it));
      });
      if (removesFromView) {
        advanceLightboxOnRemove(item.key, snapshot);
      }

      try {
        await api.updateLibraryMarks({ keys: [item.key], favorite: nextFav });
        void loadMarks();
      } catch (err) {
        rollbackSingleItem(seqAtStart, originalItem, originalIndex);
        const msg = err instanceof ApiError ? err.message : '更新收藏状态失败';
        toast.error('操作失败', msg);
      } finally {
        setKeyBusy(item.key, false);
      }
    },
    [view, setKeyBusy, advanceLightboxOnRemove, rollbackSingleItem, loadMarks, toast],
  );

  const handleTrashOrRestoreSingle = useCallback(
    async (item: LibraryWorkItem, trashed: boolean) => {
      const seqAtStart = fetchSeqRef.current;
      const snapshot = itemsRef.current;
      const originalIndex = snapshot.findIndex((it) => it.key === item.key);
      const originalItem = originalIndex >= 0 ? snapshot[originalIndex] : item;

      setKeyBusy(item.key, true);

      // Removing from current list since trash vs non-trash views are disjoint
      setItems((curr) => curr.filter((it) => it.key !== item.key));
      setSelectedKeys((prev) => {
        if (!prev.has(item.key)) return prev;
        const next = new Set(prev);
        next.delete(item.key);
        return next;
      });
      advanceLightboxOnRemove(item.key, snapshot);

      try {
        await api.updateLibraryMarks({ keys: [item.key], trashed });
        toast.success(trashed ? '已移入回收站' : '已从回收站还原');
        void loadMarks();
      } catch (err) {
        rollbackSingleItem(seqAtStart, originalItem, originalIndex);
        const msg = err instanceof ApiError ? err.message : '操作失败，请稍后重试';
        toast.error(trashed ? '移入回收站失败' : '还原失败', msg);
      } finally {
        setKeyBusy(item.key, false);
      }
    },
    [setKeyBusy, advanceLightboxOnRemove, rollbackSingleItem, loadMarks, toast],
  );

  const handleAssignFolderSingle = useCallback(
    async (item: LibraryWorkItem, folder: string) => {
      const seqAtStart = fetchSeqRef.current;
      const snapshot = itemsRef.current;
      const originalIndex = snapshot.findIndex((it) => it.key === item.key);
      const originalItem = originalIndex >= 0 ? snapshot[originalIndex] : item;
      const removesFromView = Boolean(activeFolder) && folder !== activeFolder;

      setKeyBusy(item.key, true);

      setItems((curr) => {
        if (removesFromView) {
          return curr.filter((it) => it.key !== item.key);
        }
        return curr.map((it) => (it.key === item.key ? { ...it, folder } : it));
      });
      if (removesFromView) {
        advanceLightboxOnRemove(item.key, snapshot);
      }

      try {
        await api.updateLibraryMarks({ keys: [item.key], folder });
        toast.success(folder ? `已移入「${folder}」` : '已移出文件夹');
        void loadMarks();
      } catch (err) {
        rollbackSingleItem(seqAtStart, originalItem, originalIndex);
        const msg = err instanceof ApiError ? err.message : '更新文件夹失败';
        toast.error('操作失败', msg);
      } finally {
        setKeyBusy(item.key, false);
      }
    },
    [activeFolder, setKeyBusy, advanceLightboxOnRemove, rollbackSingleItem, loadMarks, toast],
  );

  const handleCreateAndAssignFolderSingle = useCallback(
    async (item: LibraryWorkItem, folderName: string) => {
      const trimmed = folderName.trim().slice(0, 48);
      if (!trimmed) return;
      setCustomFolders((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
      await handleAssignFolderSingle(item, trimmed);
    },
    [handleAssignFolderSingle],
  );

  const handlePurgeSingle = useCallback(
    async (item: LibraryWorkItem) => {
      const seqAtStart = fetchSeqRef.current;
      setKeyBusy(item.key, true);
      try {
        const res = await api.purgeLibraryWorks([item.key]);
        if (fetchSeqRef.current === seqAtStart) {
          const snapshot = itemsRef.current;
          setItems((curr) => curr.filter((it) => it.key !== item.key));
          setSelectedKeys((prev) => {
            if (!prev.has(item.key)) return prev;
            const next = new Set(prev);
            next.delete(item.key);
            return next;
          });
          advanceLightboxOnRemove(item.key, snapshot);
        }
        toast.success(`已彻底删除 ${res.purged || 1} 件作品`);
        void loadMarks();
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : '彻底删除失败，请稍后重试';
        toast.error('删除失败', msg);
      } finally {
        setKeyBusy(item.key, false);
      }
    },
    [setKeyBusy, advanceLightboxOnRemove, loadMarks, toast],
  );

  // ==================== Bulk Actions (Chunked <= 100 keys) ====================
  const handleBulkZipDownload = useCallback(() => {
    const keys = Array.from(selectedKeys);
    if (keys.length === 0) return;

    const batchKeys = keys.slice(0, MAX_ZIP_KEYS);
    if (keys.length > MAX_ZIP_KEYS) {
      toast.warning(
        `单次打包 ZIP 最多支持 ${MAX_ZIP_KEYS} 件作品`,
        `已为您自动选取前 ${MAX_ZIP_KEYS} 件开始下载`,
      );
    } else {
      toast.info(`正在打包下载 ${batchKeys.length} 件作品 ZIP...`);
    }

    const url = api.getLibraryDownloadUrl(batchKeys);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'astraframe-works.zip';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }, [selectedKeys, toast]);

  const handleBulkFavorite = useCallback(async () => {
    const keys = Array.from(selectedKeys);
    if (keys.length === 0 || busyBulk) return;
    const seqAtStart = fetchSeqRef.current;
    const succeeded: string[] = [];
    setBusyBulk(true);
    try {
      for (const chunk of chunkKeys(keys)) {
        await api.updateLibraryMarks({ keys: chunk, favorite: true });
        succeeded.push(...chunk);
      }
      if (fetchSeqRef.current === seqAtStart) {
        const keySet = new Set(succeeded);
        setItems((prev) =>
          prev.map((it) => (keySet.has(it.key) ? { ...it, favorite: true } : it)),
        );
      }
      toast.success(`已收藏 ${succeeded.length} 件作品`);
      void loadMarks();
    } catch (err) {
      if (succeeded.length > 0 && fetchSeqRef.current === seqAtStart) {
        const keySet = new Set(succeeded);
        setItems((prev) =>
          prev.map((it) => (keySet.has(it.key) ? { ...it, favorite: true } : it)),
        );
        void loadMarks();
      }
      toast.error('批量收藏失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setBusyBulk(false);
    }
  }, [selectedKeys, busyBulk, loadMarks, toast]);

  const handleBulkAssignFolder = useCallback(
    async (folder: string) => {
      const keys = Array.from(selectedKeys);
      if (keys.length === 0 || busyBulk) return;
      const trimmed = folder.trim().slice(0, 48);
      const seqAtStart = fetchSeqRef.current;
      const succeeded: string[] = [];
      setBusyBulk(true);
      try {
        if (trimmed) {
          setCustomFolders((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
        }
        for (const chunk of chunkKeys(keys)) {
          await api.updateLibraryMarks({ keys: chunk, folder: trimmed });
          succeeded.push(...chunk);
        }
        if (fetchSeqRef.current === seqAtStart) {
          const keySet = new Set(succeeded);
          setItems((prev) => {
            if (activeFolder && trimmed !== activeFolder) {
              return prev.filter((it) => !keySet.has(it.key));
            }
            return prev.map((it) => (keySet.has(it.key) ? { ...it, folder: trimmed } : it));
          });
          if (activeFolder && trimmed !== activeFolder) {
            setSelectedKeys(new Set());
          }
        }
        setFolderPopoverOpen(false);
        setDockNewFolderName('');
        toast.success(
          trimmed
            ? `已将 ${succeeded.length} 件作品移入「${trimmed}」`
            : `已将 ${succeeded.length} 件作品移出文件夹`,
        );
        void loadMarks();
      } catch (err) {
        if (succeeded.length > 0 && fetchSeqRef.current === seqAtStart) {
          const keySet = new Set(succeeded);
          setItems((prev) => {
            if (activeFolder && trimmed !== activeFolder) {
              return prev.filter((it) => !keySet.has(it.key));
            }
            return prev.map((it) => (keySet.has(it.key) ? { ...it, folder: trimmed } : it));
          });
          void loadMarks();
        }
        toast.error('移动文件夹失败', err instanceof ApiError ? err.message : undefined);
      } finally {
        setBusyBulk(false);
      }
    },
    [selectedKeys, busyBulk, activeFolder, loadMarks, toast],
  );

  const handleBulkTrashOrRestore = useCallback(
    async (trashed: boolean) => {
      const keys = Array.from(selectedKeys);
      if (keys.length === 0 || busyBulk) return;
      const seqAtStart = fetchSeqRef.current;
      const succeeded: string[] = [];
      setBusyBulk(true);
      try {
        for (const chunk of chunkKeys(keys)) {
          await api.updateLibraryMarks({ keys: chunk, trashed });
          succeeded.push(...chunk);
        }
        if (fetchSeqRef.current === seqAtStart) {
          const keySet = new Set(succeeded);
          setItems((prev) => prev.filter((it) => !keySet.has(it.key)));
          setSelectedKeys(new Set());
        }
        setConfirmPurgeOpen(false);
        toast.success(
          trashed
            ? `已将 ${succeeded.length} 件作品移入回收站`
            : `已还原 ${succeeded.length} 件作品`,
        );
        void loadMarks();
      } catch (err) {
        if (succeeded.length > 0 && fetchSeqRef.current === seqAtStart) {
          const keySet = new Set(succeeded);
          setItems((prev) => prev.filter((it) => !keySet.has(it.key)));
          setSelectedKeys((prev) => {
            const next = new Set(prev);
            for (const k of succeeded) next.delete(k);
            return next;
          });
          void loadMarks();
        }
        toast.error(
          trashed ? '批量移入回收站失败' : '批量还原失败',
          err instanceof ApiError ? err.message : undefined,
        );
      } finally {
        setBusyBulk(false);
      }
    },
    [selectedKeys, busyBulk, loadMarks, toast],
  );

  const handleBulkPurge = useCallback(async () => {
    const keys = Array.from(selectedKeys);
    if (keys.length === 0 || busyBulk) return;
    const seqAtStart = fetchSeqRef.current;
    const succeeded: string[] = [];
    let totalPurged = 0;
    setBusyBulk(true);
    try {
      for (const chunk of chunkKeys(keys)) {
        const res = await api.purgeLibraryWorks(chunk);
        succeeded.push(...chunk);
        totalPurged += res.purged || chunk.length;
      }
      if (fetchSeqRef.current === seqAtStart) {
        const keySet = new Set(succeeded);
        setItems((prev) => prev.filter((it) => !keySet.has(it.key)));
        setSelectedKeys(new Set());
      }
      setConfirmPurgeOpen(false);
      toast.success(`已彻底删除 ${totalPurged || succeeded.length} 件作品`);
      void loadMarks();
    } catch (err) {
      if (succeeded.length > 0 && fetchSeqRef.current === seqAtStart) {
        const keySet = new Set(succeeded);
        setItems((prev) => prev.filter((it) => !keySet.has(it.key)));
        setSelectedKeys((prev) => {
          const next = new Set(prev);
          for (const k of succeeded) next.delete(k);
          return next;
        });
        void loadMarks();
      }
      toast.error('彻底删除失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setBusyBulk(false);
    }
  }, [selectedKeys, busyBulk, loadMarks, toast]);

  const handleClearFilters = useCallback(() => {
    const nextView = view === 'favorites' ? 'all' : view;
    setSearchQuery('');
    setDebouncedQuery('');
    setSourceFilter('all');
    setActiveFolder('');
    if (nextView !== view) {
      setView(nextView);
    }
    syncUrlParams(nextView, '');
  }, [view, syncUrlParams]);

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    sourceFilter !== 'all' ||
    (Boolean(activeFolder) && view !== 'trash');

  const headingTitle = getViewHeading(view, activeFolder);
  const leftOffsetClass = sidebarCollapsed ? 'left-0' : 'left-0 lg:left-[220px]';

  // Estimate current view count label for the header count pill
  const displayedCountLabel = useMemo(() => {
    if (debouncedQuery || sourceFilter !== 'all') {
      return `${items.length}${more ? '+' : ''} 件`;
    }
    if (view === 'trash') return `${counts.trash} 件`;
    if (activeFolder && view === 'all') {
      const folderCount = counts.folders[activeFolder];
      if (typeof folderCount === 'number') return `${folderCount} 件`;
      return `${items.length}${more ? '+' : ''} 件`;
    }
    if (!activeFolder) {
      if (view === 'all') return `${counts.all} 件`;
      if (view === 'image') return `${counts.image} 件`;
      if (view === 'video') return `${counts.video} 件`;
      if (view === 'favorites') return `${counts.favorites} 件`;
    }
    return `${items.length}${more ? '+' : ''} 件`;
  }, [debouncedQuery, sourceFilter, view, activeFolder, counts, items.length, more]);

  return (
    <div className="min-h-screen flow-aurora-canvas text-[#0B1220] flex">
      {/* Collapsible Flow-Style Left Sidebar (Desktop lg+) */}
      <LibrarySidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebarCollapsed}
        view={view}
        onSelectView={handleSidebarSelectView}
        activeFolder={activeFolder}
        onSelectFolder={handleSelectFolder}
        folders={allFolders}
        onCreateFolder={handleCreateFolder}
        counts={counts}
        onResetToAll={handleResetToAll}
      />

      {/* Right Main Canvas Column */}
      <div className="min-w-0 flex-1 flex flex-col min-h-screen">
        <LibraryTopBar
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={handleToggleSidebarCollapsed}
          onOpenMobileDrawer={() => setMobileDrawerOpen(true)}
          view={view}
          onSelectView={handleTopBarSelectView}
          sourceFilter={sourceFilter}
          onChangeSourceFilter={setSourceFilter}
          density={density}
          onChangeDensity={setDensity}
          searchQuery={searchQuery}
          onChangeSearchQuery={setSearchQuery}
          selectMode={selectMode}
          onToggleSelectMode={handleToggleSelectMode}
          selectedCount={selectedKeys.size}
          onOpenRedeemModal={() => setRedeemModalOpen(true)}
          org={org}
        />

        {/* Open Serene Aurora Light Canvas */}
        <main
          className={`flex-1 w-full max-w-[1520px] mx-auto px-3 sm:px-6 pt-3 ${
            selectedKeys.size > 0 ? 'pb-28' : 'pb-16'
          }`}
        >
          {/* Whisper-Quiet Canvas Header Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 mb-4">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <h1
                data-testid="library-canvas-heading"
                className="inline-flex items-center gap-1.5 text-base font-bold tracking-tight text-[#0B1220] truncate max-w-[320px] sm:max-w-[460px]"
              >
                {activeFolder && view !== 'trash' && (
                  <Folder className="h-4 w-4 shrink-0 text-[#2563EB]" />
                )}
                {view === 'trash' && (
                  <Trash2 className="h-4 w-4 shrink-0 text-rose-500" />
                )}
                <span className="truncate">{headingTitle}</span>
              </h1>

              <span
                data-testid="library-item-count-pill"
                className="pf-num inline-flex items-center rounded-full border border-slate-900/[0.08] bg-white/85 px-2.5 py-0.5 text-xs font-semibold text-slate-500 shadow-soft"
              >
                {displayedCountLabel}
              </span>

              {/* Active Filter Chips */}
              {activeFolder && view !== 'trash' && (
                <button
                  type="button"
                  onClick={handleClearActiveFolder}
                  className="inline-flex items-center gap-1 rounded-full border border-[#2563EB]/25 bg-[#EEF2FF] px-2.5 py-0.5 text-[11px] font-semibold text-[#1D4ED8] transition-colors hover:bg-[#E0E7FF]"
                >
                  <span>文件夹: {activeFolder}</span>
                  <X className="h-3 w-3" />
                </button>
              )}

              {sourceFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setSourceFilter('all')}
                  className="inline-flex items-center gap-1 rounded-full border border-slate-900/[0.10] bg-white/90 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700 shadow-soft transition-colors hover:bg-[#F1F4F8]"
                >
                  <span>
                    来源: {sourceFilter === 'flow' ? 'Flow 工作室' : '批量生图'}
                  </span>
                  <X className="h-3 w-3 text-slate-400" />
                </button>
              )}

              {searchQuery.trim() && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="inline-flex items-center gap-1 rounded-full border border-slate-900/[0.10] bg-white/90 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700 shadow-soft transition-colors hover:bg-[#F1F4F8] max-w-[220px]"
                >
                  <span className="truncate">搜索: &ldquo;{searchQuery.trim()}&rdquo;</span>
                  <X className="h-3 w-3 shrink-0 text-slate-400" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {selectMode && items.length > 0 && (
                <button
                  type="button"
                  onClick={handleToggleSelectAllPage}
                  data-testid="library-select-all-btn"
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-slate-900/[0.10] bg-white/90 px-3 text-xs font-semibold text-[#0B1220] shadow-soft transition-colors hover:bg-white hover:border-[#2563EB]/40"
                >
                  <CheckSquare className="h-3.5 w-3.5 text-[#2563EB]" />
                  <span>{allOnPageSelected ? '取消全选' : '全选本页'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  void loadMarks();
                  void loadWorks({ offset: 0, append: false, isManualRefresh: true });
                }}
                disabled={loading || refreshing}
                data-testid="library-refresh-btn"
                title="刷新作品库"
                aria-label="刷新作品库"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-900/[0.08] bg-white/90 text-slate-500 shadow-soft transition-colors hover:bg-white hover:text-[#0B1220] disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loading || refreshing ? 'animate-spin' : ''}`}
                />
              </button>
            </div>
          </div>

          {/* Gallery Content */}
          {loading ? (
            <div
              data-testid="library-loading-skeleton"
              className={`grid items-start ${DENSITY_GRID_CLASSES[density]}`}
            >
              {Array.from({ length: 8 }).map((_, idx) => (
                <div
                  key={idx}
                  className="overflow-hidden rounded-[20px] border border-slate-900/[0.06] bg-white shadow-soft"
                >
                  <Skeleton className={`${DENSITY_ASPECT_CLASSES[density]} w-full rounded-none`} />
                  <div className="p-3 space-y-2">
                    <Skeleton className="h-3 w-4/5" />
                    <Skeleton className="h-2.5 w-1/2" />
                  </div>
                </div>
              ))}
            </div>
          ) : items.length === 0 ? (
            /* Serene Minimal Flow-Style Empty State */
            <section
              data-testid="library-empty-state"
              className="flex min-h-[calc(100vh-220px)] flex-col items-center justify-center text-center select-none px-4"
            >
              {view === 'trash' ? (
                <>
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-900/[0.08] bg-white/90 text-slate-400 shadow-soft">
                    <Trash2 className="h-5 w-5" />
                  </div>
                  <h2 className="mt-4 text-base font-semibold tracking-tight text-[#0B1220]">
                    回收站是空的
                  </h2>
                  <p className="mt-1.5 max-w-sm text-xs text-slate-400 leading-relaxed">
                    移入回收站的作品会暂存于此，您可以随时还原或彻底清理
                  </p>
                </>
              ) : hasActiveFilters ? (
                <>
                  <svg
                    viewBox="0 0 48 48"
                    fill="none"
                    aria-hidden="true"
                    className="h-11 w-11 text-[#0B1220]/75"
                  >
                    <circle
                      cx="21"
                      cy="21"
                      r="11"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    />
                    <path
                      d="M30 30L39 39"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                    />
                  </svg>
                  <h2 className="mt-4 text-base font-semibold tracking-tight text-[#0B1220]">
                    没有符合筛选条件的作品
                  </h2>
                  <p className="mt-1.5 max-w-sm text-xs text-slate-400 leading-relaxed">
                    试试调整搜索关键词、来源筛选或切换至其他文件夹查看
                  </p>
                  <button
                    type="button"
                    onClick={handleClearFilters}
                    className="mt-5 pf-btn-secondary py-2 px-4 text-xs"
                  >
                    清空筛选条件
                  </button>
                </>
              ) : view === 'favorites' ? (
                <>
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-900/[0.08] bg-white/90 text-rose-400 shadow-soft">
                    <Heart className="h-5 w-5" />
                  </div>
                  <h2 className="mt-4 text-base font-semibold tracking-tight text-[#0B1220]">
                    还没有收藏任何作品
                  </h2>
                  <p className="mt-1.5 max-w-sm text-xs text-slate-400 leading-relaxed">
                    在作品卡片左上角点击心形图标，即可将精选图像与视频加入收藏夹
                  </p>
                  <button
                    type="button"
                    onClick={handleResetToAll}
                    className="mt-5 pf-btn-secondary py-2 px-4 text-xs"
                  >
                    浏览全部作品
                  </button>
                </>
              ) : (
                <>
                  <svg
                    viewBox="0 0 48 48"
                    fill="none"
                    aria-hidden="true"
                    className="h-11 w-11 text-[#0B1220]/80"
                  >
                    <rect
                      x="7"
                      y="13"
                      width="24"
                      height="24"
                      rx="6"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    />
                    <rect
                      x="17"
                      y="7"
                      width="24"
                      height="24"
                      rx="6"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      opacity="0.45"
                    />
                    <circle cx="15" cy="21" r="2.2" fill="currentColor" opacity="0.8" />
                    <path
                      d="M10 33L17.5 25.5L23 30.5L26.5 27.5L30 32"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      opacity="0.7"
                    />
                  </svg>
                  <h2 className="mt-4 text-lg font-semibold tracking-tight text-[#0B1220]">
                    作品库等待您的第一件创作
                  </h2>
                  <p className="mt-1.5 max-w-sm text-xs text-slate-400 leading-relaxed">
                    您在 Flow 工作室和批量生图生成的全部图像与视频，都会自动统一归档到这里
                  </p>
                  <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                    <Link to="/studio" className="pf-btn-primary py-2 px-4 text-xs">
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>前往 Flow 工作室</span>
                    </Link>
                    <Link to="/console/batch" className="pf-btn-secondary py-2 px-4 text-xs">
                      <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
                      <span>前往批量生图</span>
                    </Link>
                  </div>
                </>
              )}
            </section>
          ) : (
            <>
              <div
                data-testid="library-works-grid"
                className={`grid items-start ${DENSITY_GRID_CLASSES[density]}`}
              >
                {items.map((item) => (
                  <LibraryWorkCard
                    key={item.key}
                    item={item}
                    view={view}
                    density={density}
                    selectMode={selectMode}
                    isSelected={selectedKeys.has(item.key)}
                    isBusy={Boolean(busyItemKeys[item.key])}
                    onCardClick={handleCardClick}
                    onToggleSelect={handleToggleSelectKey}
                    onToggleFavorite={(it) => void handleToggleFavoriteSingle(it)}
                    onTrashOrRestore={(it, trashed) =>
                      void handleTrashOrRestoreSingle(it, trashed)
                    }
                  />
                ))}
              </div>

              {more && (
                <div className="mt-8 flex justify-center">
                  <button
                    type="button"
                    disabled={loadingMore}
                    data-testid="library-load-more-btn"
                    onClick={() =>
                      void loadWorks({ offset: items.length, append: true })
                    }
                    className="pf-btn-secondary py-2 px-6 text-xs"
                  >
                    {loadingMore ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" />
                        <span>正在加载更多...</span>
                      </>
                    ) : (
                      <span>加载更多作品</span>
                    )}
                  </button>
                </div>
              )}
            </>
          )}
        </main>
      </div>

      {/* Floating Bottom Multi-Select Action Dock */}
      {selectedKeys.size > 0 && (
        <div
          className={`fixed bottom-5 right-0 ${leftOffsetClass} z-30 pointer-events-none flex justify-center px-3 sm:px-6 transition-all duration-200`}
        >
          <div ref={dockRef} className="relative pointer-events-auto max-w-full">
            {/* Floating Upward Folder Assignment Popover */}
            {folderPopoverOpen && view !== 'trash' && (
              <div
                data-flow-popover="library-bulk-folder"
                data-testid="library-bulk-folder-popover"
                className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2.5 w-[min(90vw,288px)] rounded-2xl border border-slate-900/[0.10] bg-white p-3 shadow-modal space-y-2.5 text-[#0B1220]"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[#0B1220]">移动到文件夹</span>
                  <span className="pf-num text-[11px] text-slate-400">
                    {selectedKeys.size} 项
                  </span>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (dockNewFolderName.trim()) {
                      void handleBulkAssignFolder(dockNewFolderName);
                    }
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    type="text"
                    maxLength={48}
                    value={dockNewFolderName}
                    onChange={(e) => setDockNewFolderName(e.target.value)}
                    placeholder="新建并移入文件夹..."
                    data-testid="library-dock-new-folder-input"
                    className="min-w-0 flex-1 rounded-xl border border-slate-900/[0.12] bg-[#F8F9FB] px-2.5 py-1.5 text-xs text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busyBulk || !dockNewFolderName.trim()}
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[#0B1220] text-white transition-colors hover:bg-[#1E293B] disabled:opacity-40"
                    title="创建并移入"
                    aria-label="创建并移入"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </form>

                {allFolders.length > 0 && (
                  <div className="max-h-44 overflow-y-auto flow-scrollbar-thin space-y-0.5">
                    {allFolders.map((folderName) => (
                      <button
                        key={folderName}
                        type="button"
                        disabled={busyBulk}
                        onClick={() => void handleBulkAssignFolder(folderName)}
                        className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-700 transition-colors hover:bg-[#EEF2FF] hover:text-[#1D4ED8] disabled:opacity-50"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Folder className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                          <span className="truncate">{folderName}</span>
                        </span>
                        <span className="pf-num text-[11px] text-slate-400 shrink-0">
                          {counts.folders[folderName] ?? 0}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="border-t border-slate-100 pt-2">
                  <button
                    type="button"
                    disabled={busyBulk}
                    onClick={() => void handleBulkAssignFolder('')}
                    data-testid="library-dock-remove-folder-btn"
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:opacity-50"
                  >
                    <FolderMinus className="h-3.5 w-3.5 shrink-0" />
                    <span>移出文件夹</span>
                  </button>
                </div>
              </div>
            )}

            {/* Obsidian Floating Dock Pill */}
            <div
              role="region"
              aria-label="多选批量操作栏"
              data-testid="library-bulk-dock"
              className="rounded-full bg-[#0B1220]/95 text-white shadow-modal backdrop-blur-2xl border border-white/10 px-3 py-2 flex flex-wrap items-center justify-center gap-1.5"
            >
              <span className="inline-flex items-center rounded-full bg-white/15 px-2.5 py-1 text-xs font-semibold pf-num whitespace-nowrap">
                已选 {selectedKeys.size} 项
              </span>

              <button
                type="button"
                disabled={busyBulk}
                onClick={handleBulkZipDownload}
                data-testid="library-bulk-zip-btn"
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#2563EB] px-3 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-50 whitespace-nowrap"
              >
                <Archive className="h-3.5 w-3.5 shrink-0" />
                <span>打包 ZIP</span>
              </button>

              {view !== 'trash' ? (
                <>
                  <button
                    type="button"
                    disabled={busyBulk}
                    onClick={() => void handleBulkFavorite()}
                    data-testid="library-bulk-favorite-btn"
                    className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-white/90 transition-colors hover:bg-white/12 disabled:opacity-50 whitespace-nowrap"
                  >
                    <Heart className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                    <span>收藏</span>
                  </button>

                  <button
                    type="button"
                    disabled={busyBulk}
                    onClick={() => setFolderPopoverOpen((v) => !v)}
                    data-testid="library-bulk-folder-btn"
                    className={`inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors disabled:opacity-50 whitespace-nowrap ${
                      folderPopoverOpen
                        ? 'bg-white text-[#0B1220] font-semibold'
                        : 'text-white/90 hover:bg-white/12'
                    }`}
                  >
                    <FolderInput className="h-3.5 w-3.5 shrink-0" />
                    <span>文件夹</span>
                  </button>

                  <button
                    type="button"
                    disabled={busyBulk}
                    onClick={() => void handleBulkTrashOrRestore(true)}
                    data-testid="library-bulk-trash-btn"
                    className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-rose-300 transition-colors hover:bg-rose-500/20 hover:text-rose-200 disabled:opacity-50 whitespace-nowrap"
                  >
                    <Trash2 className="h-3.5 w-3.5 shrink-0" />
                    <span>移入回收站</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busyBulk}
                    onClick={() => void handleBulkTrashOrRestore(false)}
                    data-testid="library-bulk-restore-btn"
                    className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-emerald-300 transition-colors hover:bg-emerald-500/20 hover:text-emerald-200 disabled:opacity-50 whitespace-nowrap"
                  >
                    <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                    <span>还原</span>
                  </button>

                  {confirmPurgeOpen ? (
                    <div className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 pl-2.5 pr-1 py-0.5">
                      <span className="text-[11px] font-semibold text-rose-200 whitespace-nowrap">
                        不可恢复，确认删除？
                      </span>
                      <button
                        type="button"
                        disabled={busyBulk}
                        onClick={() => void handleBulkPurge()}
                        data-testid="library-bulk-purge-confirm-btn"
                        className="inline-flex h-7 items-center gap-1 rounded-full bg-rose-600 px-2.5 text-xs font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-50 whitespace-nowrap"
                      >
                        {busyBulk && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>确认删除</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyBulk}
                        onClick={() => setConfirmPurgeOpen(false)}
                        className="inline-flex h-7 items-center rounded-full px-2 text-xs text-white/80 hover:bg-white/10"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={busyBulk}
                      onClick={() => setConfirmPurgeOpen(true)}
                      data-testid="library-bulk-purge-btn"
                      className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-rose-300 transition-colors hover:bg-rose-500/20 hover:text-rose-200 disabled:opacity-50 whitespace-nowrap"
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                      <span>彻底删除</span>
                    </button>
                  )}
                </>
              )}

              <button
                type="button"
                onClick={() => {
                  setSelectedKeys(new Set());
                  setSelectMode(false);
                  setFolderPopoverOpen(false);
                  setConfirmPurgeOpen(false);
                }}
                data-testid="library-bulk-close-btn"
                title="清空并退出多选"
                aria-label="清空并退出多选"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/15 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile Slide-Over Navigation Drawer (< lg) */}
      {mobileDrawerOpen && (
        <div
          className="fixed inset-0 z-40 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="作品库导航与文件夹"
        >
          <div
            className="fixed inset-0 bg-slate-950/35 backdrop-blur-[2px]"
            onClick={() => setMobileDrawerOpen(false)}
          />
          <div className="relative z-10 h-full">
            <LibrarySidebar
              variant="drawer"
              collapsed={false}
              onToggleCollapse={() => setMobileDrawerOpen(false)}
              onCloseDrawer={() => setMobileDrawerOpen(false)}
              view={view}
              onSelectView={handleSidebarSelectView}
              activeFolder={activeFolder}
              onSelectFolder={handleSelectFolder}
              folders={allFolders}
              onCreateFolder={handleCreateFolder}
              counts={counts}
              onResetToAll={handleResetToAll}
            />
          </div>
        </div>
      )}

      {/* High-Res Works Lightbox Modal */}
      <LibraryLightboxModal
        open={Boolean(lightboxKey)}
        items={items}
        activeKey={lightboxKey}
        onChangeKey={setLightboxKey}
        onClose={() => setLightboxKey(null)}
        folders={allFolders}
        onToggleFavorite={handleToggleFavoriteSingle}
        onAssignFolder={handleAssignFolderSingle}
        onCreateAndAssignFolder={handleCreateAndAssignFolderSingle}
        onToggleTrash={handleTrashOrRestoreSingle}
        onPurgeItem={handlePurgeSingle}
        busyKeys={busyItemKeys}
      />

      {/* In-Place Activation-Code Redemption Modal */}
      <CheckoutModal
        open={redeemModalOpen}
        onClose={() => setRedeemModalOpen(false)}
        product={activeRedeemProduct}
        paymentMethods={paymentMethods}
        redeemShop={publicCfg.redeemShop}
        liveModels={models}
        onOrderCompleted={() => {
          void refreshAuth();
        }}
      />
    </div>
  );
}

export default WorksLibraryPage;
