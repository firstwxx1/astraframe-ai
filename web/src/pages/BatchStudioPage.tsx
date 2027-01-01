import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  Archive,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { BatchComposerDock } from '@/components/batch/BatchComposerDock';
import { BatchSidebar } from '@/components/batch/BatchSidebar';
import { BatchTopBar, type BatchItemFilter } from '@/components/batch/BatchTopBar';
import { CheckoutModal } from '@/components/store/CheckoutModal';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { useAuth } from '@/context/AuthContext';
import { usePublicConfig } from '@/context/PublicConfigContext';
import { useToast } from '@/context/ToastContext';
import { useLiveStore } from '@/hooks/useLiveModels';
import { api, ApiError, generateIdempotencyKey } from '@/lib/api';
import { flowApi } from '@/lib/flowApi';
import {
  computeModelLocalEstimate,
  formatCredits,
  getModelResolutions,
  matchQuotaBucketForModel,
} from '@/lib/format';
import { detectPromptRatio } from '@/lib/promptRatio';
import type {
  BatchAspectRatio,
  BatchItem,
  BatchJob,
  BatchJobStatus,
  ModelItem,
  StoreProduct,
} from '@/types/api';
import type { FlowAsset } from '@/types/flow';

const MAX_BATCH_PROMPTS = 200;
const MAX_SINGLE_PROMPT_LEN = 32_000;
const POLL_INTERVAL_MS = 2_500;
const MAX_BATCH_REFERENCE_ASSETS = 3;
const MAX_REF_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_REF_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

const FALLBACK_REDEEM_PRODUCT: StoreProduct = {
  id: 'batch_redeem_universal',
  sku: 'BATCH-REDEEM',
  name: '算力套餐与通用积分兑换码核销',
  subtitle: '支持任意在售生图包、视频时长包与通用积分兑换码一键核销',
  product_type: 'image_pack',
  price_cents: 9900,
  original_price_cents: 9900,
  grant_balance_cents: 9900,
  grant_image_units: 0,
  grant_video_seconds: 0,
  badge: '秒级入账',
  features: ['全站生图与批量工厂通用', '永久有效，原子入账'],
  allowed_models: ['*'],
  allowed_model_names: [],
  quota_bucket: 'balance_all',
  sales_count: 0,
  sort_order: 0,
  enabled: true,
};

const ECOMMERCE_SAMPLE_PROMPTS = [
  'Minimalist line art couple wall poster on warm cream cotton paper, delicate continuous ink contour, romantic typography "ALWAYS & FOREVER", gallery framed print aesthetic, clean studio lighting, high resolution',
  'Vintage retro American motivational typography poster, bold mid-century serif lettering "CREATE YOUR OWN SUNSHINE" on aged textured parchment, warm terracotta and muted teal accents, boutique print shop quality',
  'Nordic minimalist textured abstract oil painting, soft Morandi beige, sage green and warm sand impasto palette knife strokes, organic balanced shapes, modern Scandinavian living room wall art, 8k gallery detail',
  'Wabi-sabi organic geometric wall art print, raw natural linen canvas texture, hand-painted charcoal arch and terracotta sun circle, serene zen minimalism, architectural interior poster design',
  'French vintage botanical floral watercolor print, delicate wild lavender, eucalyptus and ivory peony illustration on deckle-edge archival paper, subtle gold leaf flecks, refined Parisian wall decor',
  'Cyberpunk neon art gallery poster, futuristic rain-kissed Tokyo skyline reflection in electric cyan and warm magenta glow, crisp graphic composition, ultra-sharp commercial decorative print',
];

const HEADER_HINT_WORDS = new Set([
  'prompt',
  'prompts',
  'text',
  'description',
  '提示词',
  '正向提示词',
  '画面描述',
  '描述',
  '文案',
  '生图提示词',
]);

function validateBatchRefImageFile(file: File): string | null {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.svg') || lower.endsWith('.svgz') || file.type === 'image/svg+xml') {
    return '出于安全策略，暂不支持 SVG 文件，请上传 PNG、JPG 或 WebP 参考图';
  }
  const extOk = /\.(png|jpe?g|webp)$/i.test(lower);
  const mimeOk = ALLOWED_REF_IMAGE_MIMES.has(file.type);
  if (!mimeOk && !extOk) {
    return '仅支持 PNG、JPG、WebP 格式图片';
  }
  if (file.size <= 0) {
    return '所选图片内容为空';
  }
  if (file.size > MAX_REF_IMAGE_BYTES) {
    return '单张参考图大小上限为 10MB，请压缩后重试';
  }
  return null;
}

function parseCsvRows(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (next === '\n') i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function parseUploadedPromptFile(
  rawText: string,
  filename: string,
): { prompts: string[]; totalFound: number; truncated: boolean; skippedHeader: boolean } {
  const cleaned = rawText.replace(/^\uFEFF/, '');
  const isCsv = filename.toLowerCase().endsWith('.csv');

  let extracted: string[] = [];
  let skippedHeader = false;

  if (isCsv) {
    const rows = parseCsvRows(cleaned);
    if (rows.length > 0) {
      const firstRowLower = rows[0].map((c) => c.toLowerCase().trim());
      const promptColIdx = firstRowLower.findIndex((c) => HEADER_HINT_WORDS.has(c));
      const looksLikeHeader =
        promptColIdx !== -1 ||
        firstRowLower[0] === 'id' ||
        firstRowLower[0] === 'seq' ||
        firstRowLower[0] === '序号' ||
        firstRowLower[0] === 'title';

      const targetCol = promptColIdx !== -1 ? promptColIdx : 0;
      const startIdx = looksLikeHeader ? 1 : 0;
      skippedHeader = looksLikeHeader;

      for (let i = startIdx; i < rows.length; i += 1) {
        const candidate = (rows[i][targetCol] ?? rows[i].find((c) => c.length > 0) ?? '').trim();
        if (candidate) {
          extracted.push(candidate.replace(/\r?\n+/g, ' '));
        }
      }
    }
  } else {
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 1 && HEADER_HINT_WORDS.has(lines[0].toLowerCase())) {
      skippedHeader = true;
      extracted = lines.slice(1);
    } else {
      extracted = lines;
    }
  }

  const totalFound = extracted.length;
  const truncated = totalFound > MAX_BATCH_PROMPTS;
  const prompts = extracted
    .slice(0, MAX_BATCH_PROMPTS)
    .map((p) => (p.length > MAX_SINGLE_PROMPT_LEN ? p.slice(0, MAX_SINGLE_PROMPT_LEN) : p));

  return { prompts, totalFound, truncated, skippedHeader };
}

function isBatchActiveStatus(status?: BatchJobStatus | string | null): boolean {
  return status === 'running' || status === 'queued';
}

function getBatchStatusMeta(status: BatchJobStatus | string): {
  label: string;
  tone: 'emerald' | 'amber' | 'cyan' | 'rose' | 'slate' | 'blue';
} {
  switch (status) {
    case 'running':
      return { label: '云端渲染中', tone: 'blue' };
    case 'queued':
      return { label: '排队启动中', tone: 'amber' };
    case 'completed':
      return { label: '已完成', tone: 'emerald' };
    case 'partial_failed':
      return { label: '部分完成', tone: 'amber' };
    case 'failed':
      return { label: '已失败退积分', tone: 'rose' };
    case 'cancelled':
      return { label: '已停止排队', tone: 'slate' };
    default:
      return { label: status, tone: 'slate' };
  }
}

function formatSeqBadge(seq: number): string {
  return `#${String(seq).padStart(3, '0')}`;
}

function formatDurationSeconds(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  if (safe < 60) return `${safe}秒`;
  const min = Math.floor(safe / 60);
  const sec = safe % 60;
  return sec === 0 ? `${min}分` : `${min}分${sec}秒`;
}

function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function resolveCardAspectStyle(
  width?: number,
  height?: number,
  requestedResolution?: string | null,
): React.CSSProperties {
  if (width && height && width > 0 && height > 0) {
    const ratio = width / height;
    const clamped = Math.min(2.1, Math.max(0.52, ratio));
    return { aspectRatio: `${clamped}` };
  }
  if (requestedResolution) {
    const m = /^(\d+)x(\d+)$/.exec(requestedResolution.trim());
    if (m) {
      const rw = Number(m[1]);
      const rh = Number(m[2]);
      if (rw > 0 && rh > 0) {
        const clamped = Math.min(2.1, Math.max(0.52, rw / rh));
        return { aspectRatio: `${clamped}` };
      }
    }
  }
  return { aspectRatio: '1 / 1' };
}

function getItemThumbUrl(item: BatchItem): string {
  return item.thumbUrl || item.thumb_url || item.mediaUrl || '';
}

function mergeStableBatchItems(prevItems: BatchItem[], nextItems: BatchItem[]): BatchItem[] {
  if (prevItems.length === 0 || nextItems.length === 0) return nextItems;
  if (prevItems[0]?.batchId !== nextItems[0]?.batchId) return nextItems;

  const prevById = new Map<string, BatchItem>();
  const prevUrlsByKey = new Map<string, { mediaUrl: string; thumbUrl: string | null }>();
  for (const p of prevItems) {
    prevById.set(p.id, p);
    if (p.status === 'succeeded' && p.mediaUrl && p.jobId && p.filename) {
      prevUrlsByKey.set(`${p.id}:${p.jobId}:${p.filename}`, {
        mediaUrl: p.mediaUrl,
        thumbUrl: p.thumbUrl || p.thumb_url || null,
      });
    }
  }

  let changed = prevItems.length !== nextItems.length;
  const merged = nextItems.map((next, idx) => {
    const prev = prevById.get(next.id);
    const assetKey =
      next.status === 'succeeded' && next.jobId && next.filename
        ? `${next.id}:${next.jobId}:${next.filename}`
        : null;
    const cachedUrls = assetKey ? prevUrlsByKey.get(assetKey) : undefined;

    const stableMediaUrl = cachedUrls?.mediaUrl ?? next.mediaUrl ?? null;
    const stableThumbUrl = cachedUrls?.thumbUrl ?? next.thumbUrl ?? next.thumb_url ?? null;

    if (
      prev &&
      prevItems[idx] === prev &&
      prev.status === next.status &&
      prev.seq === next.seq &&
      prev.prompt === next.prompt &&
      prev.attempts === next.attempts &&
      prev.jobId === next.jobId &&
      prev.filename === next.filename &&
      prev.width === next.width &&
      prev.height === next.height &&
      prev.sizeBytes === next.sizeBytes &&
      prev.billingMode === next.billingMode &&
      prev.quotaUnitsUsed === next.quotaUnitsUsed &&
      prev.costCents === next.costCents &&
      prev.errorMessage === next.errorMessage &&
      (prev.mediaUrl ?? null) === stableMediaUrl &&
      (prev.thumbUrl ?? prev.thumb_url ?? null) === stableThumbUrl
    ) {
      return prev;
    }

    changed = true;
    if (cachedUrls) {
      return {
        ...next,
        mediaUrl: stableMediaUrl,
        thumbUrl: stableThumbUrl,
        thumb_url: stableThumbUrl,
      };
    }
    return next;
  });

  return changed ? merged : prevItems;
}

const WaterfallImageCard = React.memo(function WaterfallImageCard({
  item,
  onOpenLightbox,
  onSaveToFlow,
  savingToFlow = false,
  savedToFlow = false,
  isFavorite = false,
  favoriteBusy = false,
  onToggleFavorite,
  onReusePrompt,
}: {
  item: BatchItem;
  onOpenLightbox: (itemId: string) => void;
  onSaveToFlow?: (item: BatchItem) => void;
  savingToFlow?: boolean;
  savedToFlow?: boolean;
  isFavorite?: boolean;
  favoriteBusy?: boolean;
  onToggleFavorite?: (item: BatchItem) => void;
  onReusePrompt?: (item: BatchItem) => void;
}) {
  const preferredSrc = getItemThumbUrl(item);
  const originalSrc = item.mediaUrl || '';
  const [imgSrc, setImgSrc] = useState(preferredSrc);
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    setImgSrc((prev) => (prev === preferredSrc ? prev : preferredSrc));
  }, [preferredSrc]);

  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [imgSrc]);

  const billingBadge =
    item.billingMode === 'quota'
      ? `套餐 -${item.quotaUnitsUsed || 1}张`
      : formatCredits(item.costCents);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpenLightbox(item.id)}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onOpenLightbox(item.id);
        }
      }}
      className="group overflow-hidden rounded-[20px] border border-slate-900/[0.08] bg-white shadow-soft transition-all duration-200 hover:-translate-y-0.5 hover:border-slate-900/[0.15] hover:shadow-panel-hover cursor-pointer flex flex-col self-start"
    >
      <div
        style={resolveCardAspectStyle(item.width, item.height, item.requestedResolution ?? item.requested_resolution)}
        className="relative w-full bg-[#F1F4F8] overflow-hidden"
      >
        {!loaded && (
          <div
            aria-hidden="true"
            className="absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-br from-[#F1F4F8] via-[#EEF2FF]/75 to-[#F1F4F8] animate-pulse"
          >
            <ImageIcon className="h-5 w-5 text-slate-300" />
          </div>
        )}
        <img
          ref={imgRef}
          src={imgSrc}
          alt={`${formatSeqBadge(item.seq)} ${item.prompt}`}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={() => {
            if (originalSrc && imgSrc !== originalSrc) {
              setImgSrc(originalSrc);
            } else {
              setLoaded(true);
            }
          }}
          className={`h-full w-full object-contain bg-[#F1F4F8] transition-all duration-300 group-hover:scale-[1.02] ${
            loaded ? 'opacity-100' : 'opacity-0'
          }`}
        />

        <div className="absolute top-2 left-2 flex items-center gap-1.5">
          {onToggleFavorite && item.jobId && (
            <button
              type="button"
              disabled={favoriteBusy}
              data-testid="batch-card-favorite-btn"
              onClick={(ev) => {
                ev.stopPropagation();
                onToggleFavorite(item);
              }}
              title={isFavorite ? '取消作品库收藏' : '收藏到作品库'}
              aria-label={isFavorite ? '取消作品库收藏' : '收藏到作品库'}
              className={`flex h-7 w-7 items-center justify-center rounded-full shadow-soft backdrop-blur-md transition-all disabled:opacity-60 ${
                isFavorite
                  ? 'bg-white/95 text-rose-500 opacity-100'
                  : 'bg-white/90 text-slate-600 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-white hover:text-rose-500'
              }`}
            >
              <Heart className={`h-3.5 w-3.5 ${isFavorite ? 'fill-rose-500 text-rose-500' : ''}`} />
            </button>
          )}

          {onSaveToFlow && (
            <button
              type="button"
              disabled={savingToFlow}
              onClick={(ev) => {
                ev.stopPropagation();
                onSaveToFlow(item);
              }}
              title={
                savedToFlow
                  ? '已导入 Flow 素材库，可在工作室 @引用'
                  : '存为 Flow 素材，直接在工作室 @引用'
              }
              aria-label={`将 ${formatSeqBadge(item.seq)} 存为 Flow 素材`}
              className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[10.5px] font-semibold shadow-soft backdrop-blur-md transition-all ${
                savedToFlow
                  ? 'bg-emerald-600/95 text-white opacity-100'
                  : savingToFlow
                    ? 'bg-white/95 text-[#1D4ED8] opacity-100'
                    : 'bg-white/92 text-[#0B1220] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-[#0B1220] hover:text-white'
              }`}
            >
              {savingToFlow ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : savedToFlow ? (
                <CheckCircle2 className="h-3 w-3" />
              ) : (
                <FolderPlus className="h-3 w-3" />
              )}
              <span>{savedToFlow ? '已入库' : '存为素材'}</span>
            </button>
          )}
        </div>

        <div className="absolute top-2 right-2 flex items-center gap-1.5">
          {onReusePrompt && (
            <button
              type="button"
              data-testid="batch-card-reuse-btn"
              onClick={(ev) => {
                ev.stopPropagation();
                onReusePrompt(item);
              }}
              title="复用提示词到输入框"
              aria-label={`复用 ${formatSeqBadge(item.seq)} 提示词`}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-[#0B1220] shadow-soft backdrop-blur-md opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-[#0B1220] hover:text-white transition-all"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
          <a
            href={originalSrc || imgSrc}
            download={item.filename || `batch_${item.seq}.png`}
            onClick={(ev) => ev.stopPropagation()}
            title="下载无损原图"
            aria-label={`下载 ${formatSeqBadge(item.seq)} 原图`}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-[#0B1220] shadow-soft backdrop-blur-md opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-[#0B1220] hover:text-white transition-all"
          >
            <Download className="h-3.5 w-3.5" />
          </a>
        </div>

        <span className="absolute bottom-2 left-2 rounded-full bg-slate-950/60 backdrop-blur-md px-2 py-0.5 pf-num text-[10.5px] font-semibold text-white">
          {formatSeqBadge(item.seq)}
        </span>

        <span
          className={`absolute bottom-2 right-2 rounded-full backdrop-blur-md px-2 py-0.5 pf-num text-[10.5px] font-semibold ${
            item.billingMode === 'quota'
              ? 'bg-emerald-600/90 text-white'
              : 'bg-white/90 text-[#0B1220]'
          }`}
        >
          {billingBadge}
        </span>
      </div>
      <div className="px-3 py-2 flex items-center justify-between gap-2 bg-white">
        <p className="text-[11.5px] text-slate-600 truncate flex-1" title={item.prompt}>
          {item.prompt}
        </p>
        {item.width > 0 && item.height > 0 && (
          <span className="pf-num text-[10px] text-slate-400 shrink-0">
            {item.width}×{item.height}
          </span>
        )}
      </div>
    </div>
  );
});

interface BatchSessionCache {
  orgId: string;
  historyBatches: BatchJob[];
  activeBatch: BatchJob | null;
  activeItems: BatchItem[];
}

let batchSessionCache: BatchSessionCache | null = null;

export function BatchStudioPage() {
  const { org, refreshAuth } = useAuth();
  const publicCfg = usePublicConfig();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const initialCache =
    org?.id && batchSessionCache && batchSessionCache.orgId === org.id
      ? batchSessionCache
      : null;

  // Live synced models + store products for in-place redemption modal
  const {
    models,
    imageModels,
    products,
    paymentMethods,
    loading: loadingModels,
    syncing: syncingModels,
    justUpdated: modelsJustUpdated,
    refresh: refreshStore,
  } = useLiveStore({ intervalMs: 30_000 });

  // Shell state matching Flow Studio
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('pf_batch_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const [composerCollapsed, setComposerCollapsed] = useState(false);
  const [redeemModalOpen, setRedeemModalOpen] = useState(false);

  // Batch launcher state
  const [title, setTitle] = useState('');
  const [selectedModelId, setSelectedModelId] = useState('');
  const [resolution, setResolution] = useState('1024x1024');
  const [aspectRatio, setAspectRatio] = useState<BatchAspectRatio>('auto');
  const [repeatCount, setRepeatCount] = useState(1);
  const [referenceAssets, setReferenceAssets] = useState<FlowAsset[]>([]);
  const [uploadingRef, setUploadingRef] = useState(false);
  const [flowAssetPickerOpen, setFlowAssetPickerOpen] = useState(false);
  const [flowLibraryAssets, setFlowLibraryAssets] = useState<FlowAsset[]>([]);
  const [loadingFlowLibrary, setLoadingFlowLibrary] = useState(false);
  const [concurrency, setConcurrency] = useState(10);
  const [promptsText, setPromptsText] = useState('');
  const [negativePrompt, setNegativePrompt] = useState('模糊、畸变、水印、低画质、文字乱码');
  const [style, setStyle] = useState('studio');
  const [submitting, setSubmitting] = useState(false);

  // Active batch + waterfall gallery state (hydrated immediately from org-scoped SWR cache on route return)
  const [activeBatch, setActiveBatch] = useState<BatchJob | null>(() => initialCache?.activeBatch ?? null);
  const [activeItems, setActiveItems] = useState<BatchItem[]>(() => initialCache?.activeItems ?? []);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [itemFilter, setItemFilter] = useState<BatchItemFilter>('all');
  const [itemSearchQuery, setItemSearchQuery] = useState('');
  const [actionBusy, setActionBusy] = useState<'cancel' | 'retry' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Library favorites sync state (keyed by `${jobId}:0`)
  const [favoriteKeys, setFavoriteKeys] = useState<Set<string>>(() => new Set());
  const [favoriteBusyIds, setFavoriteBusyIds] = useState<Record<string, boolean>>({});

  // History list state
  const [historyBatches, setHistoryBatches] = useState<BatchJob[]>(
    () => initialCache?.historyBatches ?? [],
  );
  const [loadingHistory, setLoadingHistory] = useState(() => !initialCache);

  // Progressive Lightbox state
  const [lightboxItemId, setLightboxItemId] = useState<string | null>(null);
  const [lightboxHdReadyUrl, setLightboxHdReadyUrl] = useState<string | null>(null);
  const [lightboxHdLoading, setLightboxHdLoading] = useState(false);

  // Flow Assets one-click import state
  const [savingFlowItemIds, setSavingFlowItemIds] = useState<Record<string, boolean>>({});
  const [savedFlowItemIds, setSavedFlowItemIds] = useState<Record<string, boolean>>({});
  const savingFlowItemIdsRef = useRef<Record<string, boolean>>({});
  const cachedFlowProjectIdRef = useRef<string | null | undefined>(undefined);

  const modalRefUploadInputRef = useRef<HTMLInputElement | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const pollInFlightRef = useRef(false);
  const detailSeqRef = useRef(0);
  const activeBatchIdRef = useRef<string | null>(null);
  const prevActiveBatchRef = useRef<{ id: string; status: string } | null>(null);

  activeBatchIdRef.current = activeBatch?.id ?? null;

  const handleToggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('pf_batch_sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // Sync default image model and keep resolution valid
  useEffect(() => {
    if (imageModels.length === 0) return;
    const found = imageModels.find((m) => m.id === selectedModelId);
    if (!found) {
      const first = imageModels[0];
      setSelectedModelId(first.id);
      const supported = getModelResolutions(first);
      setResolution(
        first.default_resolution && supported.includes(first.default_resolution)
          ? first.default_resolution
          : supported[0] || '1024x1024',
      );
    }
  }, [imageModels, selectedModelId]);

  const selectedModel: ModelItem | null = useMemo(
    () => imageModels.find((m) => m.id === selectedModelId) ?? imageModels[0] ?? null,
    [imageModels, selectedModelId],
  );

  const supportedResolutions = useMemo(
    () => getModelResolutions(selectedModel),
    [selectedModel],
  );

  useEffect(() => {
    if (supportedResolutions.length > 0 && !supportedResolutions.includes(resolution)) {
      setResolution(supportedResolutions[0]);
    }
  }, [supportedResolutions, resolution]);

  const activeResolution = supportedResolutions.includes(resolution)
    ? resolution
    : (supportedResolutions[0] ?? '1024x1024');

  const handleSelectModel = useCallback((model: ModelItem) => {
    setSelectedModelId(model.id);
    const nextSupported = getModelResolutions(model);
    setResolution(
      model.default_resolution && nextSupported.includes(model.default_resolution)
        ? model.default_resolution
        : nextSupported[0] || '1024x1024',
    );
  }, []);

  // Parse prompts line by line
  const parsedPrompts = useMemo(() => {
    return promptsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }, [promptsText]);

  const promptCount = parsedPrompts.length;
  const totalImageCount = promptCount * Math.max(1, repeatCount);
  const isOverPromptLimit = totalImageCount > MAX_BATCH_PROMPTS;
  const effectivePromptCount = Math.min(totalImageCount, MAX_BATCH_PROMPTS);

  // Detect aspect ratios mentioned inside user prompts (for "跟随提示词" smart preview)
  const { detectedPromptRatios, unsupportedPromptRatios } = useMemo(() => {
    const supportedSet = new Set<string>();
    const unsupportedSet = new Set<string>();
    for (const line of parsedPrompts) {
      const hit = detectPromptRatio(line);
      if (!hit) continue;
      if (hit.supported) supportedSet.add(hit.ratio);
      else unsupportedSet.add(hit.ratio);
    }
    return {
      detectedPromptRatios: Array.from(supportedSet),
      unsupportedPromptRatios: Array.from(unsupportedSet),
    };
  }, [parsedPrompts]);

  // Batch cost & quota estimation
  const unitEstimate = useMemo(() => {
    return computeModelLocalEstimate({
      model: selectedModel,
      resolution: activeResolution,
      units: 1,
      discountBps: org?.discount_bps ?? 10000,
    });
  }, [selectedModel, activeResolution, org?.discount_bps]);

  const quotaPerImage = Math.max(1, unitEstimate.standardUnits);
  const unitCashCents = unitEstimate.totalCents;

  const bucketInfo = useMemo(
    () =>
      matchQuotaBucketForModel({
        buckets: org?.quota_buckets,
        modelId: selectedModel?.id ?? '',
        unitType: 'image',
        requiredUnits: quotaPerImage,
      }),
    [org?.quota_buckets, selectedModel?.id, quotaPerImage],
  );

  const availableBalance = org?.balance_cents ?? 0;
  const usableQuotaImages = bucketInfo.matchedBucket
    ? Math.floor(bucketInfo.matchedBucket.remaining / quotaPerImage)
    : 0;
  const quotaCoveredImages = Math.min(effectivePromptCount, usableQuotaImages);
  const cashImages = Math.max(0, effectivePromptCount - quotaCoveredImages);
  const estimatedQuotaUnits = quotaCoveredImages * quotaPerImage;
  const estimatedCashCents = cashImages * unitCashCents;

  const canStartAtLeastOne = !selectedModel
    ? false
    : usableQuotaImages >= 1 || availableBalance >= unitCashCents;
  const maxAffordableImages =
    unitCashCents > 0
      ? usableQuotaImages + Math.floor(availableBalance / unitCashCents)
      : MAX_BATCH_PROMPTS;
  const fullBatchCovered = effectivePromptCount === 0 || availableBalance >= estimatedCashCents;

  // Concise speed estimate line
  const speedEstimateText = useMemo(() => {
    const sampleN = effectivePromptCount > 0 ? effectivePromptCount : 50;
    const activeWorkers = Math.min(concurrency, sampleN);
    const singleImageSec =
      selectedModel?.avg_latency_sec && selectedModel.avg_latency_sec >= 5
        ? Math.max(selectedModel.avg_latency_sec, 18)
        : 28;
    const waves = Math.ceil(sampleN / Math.max(1, activeWorkers));
    const totalSec = waves * singleImageSec;
    const avgPerImg = Math.max(0.5, totalSec / sampleN).toFixed(1);
    if (effectivePromptCount === 0) {
      return `预计约 ${avgPerImg} 秒/张 · 全云端并发，电脑零占用`;
    }
    return `预计约 ${avgPerImg} 秒/张（整批约 ${formatDurationSeconds(totalSec)}）`;
  }, [effectivePromptCount, concurrency, selectedModel?.avg_latency_sec]);

  const activeRedeemProduct: StoreProduct = useMemo(() => {
    if (products.length === 0) return FALLBACK_REDEEM_PRODUCT;
    return (
      products.find((p) => p.product_type === 'image_pack') ??
      products.find((p) => p.product_type === 'balance_pack') ??
      products[0]
    );
  }, [products]);

  // Keep org-scoped SWR cache synchronized for instant 0ms workspace transitions
  useEffect(() => {
    if (!org?.id) {
      batchSessionCache = null;
      return;
    }
    if (batchSessionCache && batchSessionCache.orgId !== org.id) {
      batchSessionCache = null;
      setHistoryBatches([]);
      setActiveBatch(null);
      setActiveItems([]);
      return;
    }
    if (historyBatches.length > 0 || activeBatch) {
      batchSessionCache = {
        orgId: org.id,
        historyBatches,
        activeBatch,
        activeItems,
      };
    }
  }, [org?.id, historyBatches, activeBatch, activeItems]);

  // Load batch history + auto-select most recent batch on mount
  const loadBatchDetail = useCallback(
    async (batchId: string, opts?: { silent?: boolean; previewBatch?: BatchJob }) => {
      const seq = ++detailSeqRef.current;
      const silent = opts?.silent ?? false;
      const switchingBatch = activeBatchIdRef.current !== batchId;
      if (switchingBatch) {
        setItemSearchQuery('');
        if (opts?.previewBatch) {
          setActiveBatch(opts.previewBatch);
        }
        if (!silent) {
          setActiveItems([]);
        }
      }
      if (!silent) setLoadingDetail(true);
      try {
        const res = await api.getBatchJob(batchId);
        if (seq !== detailSeqRef.current) return;
        if (activeBatchIdRef.current !== res.batch.id) {
          setItemSearchQuery('');
        }
        setActiveBatch(res.batch);
        setActiveItems((prev) =>
          switchingBatch ? res.items : mergeStableBatchItems(prev, res.items),
        );
        setHistoryBatches((prev) => {
          const exists = prev.some((b) => b.id === res.batch.id);
          if (!exists) return [res.batch, ...prev].slice(0, 20);
          return prev.map((b) => (b.id === res.batch.id ? res.batch : b));
        });
      } catch (err) {
        if (!silent && seq === detailSeqRef.current) {
          toast.error('获取批量任务详情失败', err instanceof ApiError ? err.message : undefined);
        }
      } finally {
        if (!silent && seq === detailSeqRef.current) setLoadingDetail(false);
      }
    },
    [toast],
  );

  const loadHistory = useCallback(
    async (opts?: { selectFirstIfEmpty?: boolean; silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      if (!silent) setLoadingHistory(true);
      try {
        const list = await api.listBatchJobs(20);
        setHistoryBatches(list);
        if (opts?.selectFirstIfEmpty && !activeBatchIdRef.current && list.length > 0) {
          await loadBatchDetail(list[0].id, { silent, previewBatch: list[0] });
        } else if (opts?.selectFirstIfEmpty && activeBatchIdRef.current) {
          void loadBatchDetail(activeBatchIdRef.current, { silent: true });
        }
      } catch (err) {
        if (!silent) {
          toast.error('加载历史批量任务失败', err instanceof ApiError ? err.message : undefined);
        }
      } finally {
        if (!silent) setLoadingHistory(false);
      }
    },
    [loadBatchDetail, toast],
  );

  const hasWarmCacheRef = useRef(Boolean(initialCache));
  useEffect(() => {
    void loadHistory({ selectFirstIfEmpty: true, silent: hasWarmCacheRef.current });
  }, [loadHistory]);

  // Load Works Library favorite marks so Batch cards reflect & sync favorites seamlessly
  useEffect(() => {
    let cancelled = false;
    api
      .getLibraryMarks()
      .then((res) => {
        if (!cancelled) {
          setFavoriteKeys(new Set(res.favorites));
        }
      })
      .catch(() => {
        // Ignore silent sync error
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Support deep-link ?prompt=... handoff from Works Library or other pages
  useEffect(() => {
    const incomingPrompt = searchParams.get('prompt');
    if (!incomingPrompt || !incomingPrompt.trim()) return;
    setPromptsText(incomingPrompt.trim());
    setComposerCollapsed(false);
    const next = new URLSearchParams(searchParams);
    next.delete('prompt');
    setSearchParams(next, { replace: true });
    window.requestAnimationFrame(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="batch-prompts-input"]');
      ta?.focus();
    });
  }, [searchParams, setSearchParams]);

  // Tick elapsed timer while running
  useEffect(() => {
    if (!activeBatch || !isBatchActiveStatus(activeBatch.status)) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [activeBatch?.id, activeBatch?.status]);

  // Poll active batch every 2.5s while running/queued
  useEffect(() => {
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }

    if (!activeBatch) {
      prevActiveBatchRef.current = null;
      return;
    }

    const prev = prevActiveBatchRef.current;
    prevActiveBatchRef.current = { id: activeBatch.id, status: activeBatch.status };

    if (
      prev &&
      prev.id === activeBatch.id &&
      isBatchActiveStatus(prev.status) &&
      !isBatchActiveStatus(activeBatch.status)
    ) {
      void refreshAuth();
      if (activeBatch.status === 'completed') {
        toast.success(
          `批量做图完成 · 成功 ${activeBatch.succeededItems} 张`,
          '全部高清成品已就绪，点击「下载 ZIP」即可整批带走',
        );
      } else if (activeBatch.status === 'partial_failed') {
        toast.warning(
          `批次已收尾 · 成功 ${activeBatch.succeededItems} 张，失败 ${activeBatch.failedItems} 张`,
          '失败项已 100% 自动退还额度/积分，可点击重试补跑',
        );
      } else if (activeBatch.status === 'cancelled') {
        toast.info(
          '已停止剩余排队任务',
          `已保留 ${activeBatch.succeededItems} 张已完成成品，未开始项未消耗积分`,
        );
      } else if (activeBatch.status === 'failed') {
        toast.error('该批次未能成功出图', '失败项已自动全额退还额度或积分');
      }
    }

    if (!isBatchActiveStatus(activeBatch.status)) return;

    const batchId = activeBatch.id;
    const runPollOnce = async () => {
      if (pollInFlightRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      pollInFlightRef.current = true;
      try {
        const res = await api.getBatchJob(batchId);
        if (activeBatchIdRef.current !== batchId) return;
        setActiveBatch(res.batch);
        setActiveItems((prevItems) => mergeStableBatchItems(prevItems, res.items));
        setHistoryBatches((prevList) =>
          prevList.map((b) => (b.id === res.batch.id ? res.batch : b)),
        );
      } catch {
        // ignore transient poll blip
      } finally {
        pollInFlightRef.current = false;
      }
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void runPollOnce();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    pollTimerRef.current = window.setInterval(() => {
      void runPollOnce();
    }, POLL_INTERVAL_MS);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [activeBatch?.id, activeBatch?.status, refreshAuth, toast]);

  // Handlers
  const handleNewBatch = useCallback(() => {
    detailSeqRef.current += 1;
    setActiveBatch(null);
    setActiveItems([]);
    setItemFilter('all');
    setItemSearchQuery('');
    setComposerCollapsed(false);
    setMobileHistoryOpen(false);
    window.requestAnimationFrame(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="batch-prompts-input"]');
      ta?.focus();
    });
  }, []);

  const handleImportPromptFile = useCallback(
    (file: File) => {
      if (file.size > 4 * 1024 * 1024) {
        toast.warning('导入文件过大', '请上传 4MB 以内的 TXT 或 CSV 提示词文件');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const content = typeof reader.result === 'string' ? reader.result : '';
        const parsed = parseUploadedPromptFile(content, file.name);
        if (parsed.prompts.length === 0) {
          toast.warning('未识别到有效提示词', '请确认 TXT 每行一条或 CSV 首列包含有效提示词文本');
          return;
        }
        setPromptsText(parsed.prompts.join('\n'));
        if (!title.trim()) {
          const baseName = file.name.replace(/\.(txt|csv)$/i, '').slice(0, 48);
          if (baseName) setTitle(baseName);
        }
        if (parsed.truncated) {
          toast.warning(
            `已导入前 ${parsed.prompts.length} 条提示词（单批上限 ${MAX_BATCH_PROMPTS} 条）`,
            `原文件共 ${parsed.totalFound} 条，已自动截取`,
          );
        } else {
          toast.success(
            `成功导入 ${parsed.prompts.length} 条提示词`,
            parsed.skippedHeader ? '已自动跳过表头，点击「开跑」即可并发出图' : '点击「开跑」即可并发出图',
          );
        }
      };
      reader.onerror = () => {
        toast.error('读取文件失败', '请确认文件编码为 UTF-8 后重试');
      };
      reader.readAsText(file, 'utf-8');
    },
    [title, toast],
  );

  const handleFillEcommerceSamples = useCallback(() => {
    setPromptsText(ECOMMERCE_SAMPLE_PROMPTS.join('\n'));
    if (!title.trim()) {
      setTitle('TikTok 爆款装饰画并发体验');
    }
    setComposerCollapsed(false);
    toast.success('已填充 6 条电商装饰画示例提示词', '点击底部「开跑」或按 Ctrl+Enter 即可并发出图');
  }, [title, toast]);

  const handleStartBatch = useCallback(async () => {
    if (submitting) return;
    if (!selectedModel) {
      toast.warning('当前暂无可用在售图像模型');
      return;
    }
    if (promptCount === 0) {
      toast.warning('请输入或导入至少 1 条提示词', '支持粘贴多行文本、拖入 TXT/CSV 或点击 + 填充示例');
      return;
    }
    if (isOverPromptLimit) {
      toast.warning(
        `单批最多支持 ${MAX_BATCH_PROMPTS} 张生图`,
        `当前 ${promptCount} 条 × ${repeatCount} 张 = ${totalImageCount} 张，请删减行数或调低每条生成张数`,
      );
      return;
    }
    if (aspectRatio === 'auto' && unsupportedPromptRatios.length > 0) {
      toast.warning(
        `暂不支持 ${unsupportedPromptRatios.join(' / ')} 比例`,
        '请调整提示词中的比例，或在参数面板中手动选择画幅比例',
      );
      return;
    }
    const oversizedIndex = parsedPrompts.findIndex((p) => p.length > MAX_SINGLE_PROMPT_LEN);
    if (oversizedIndex !== -1) {
      toast.warning(
        `第 ${oversizedIndex + 1} 条提示词超过 ${MAX_SINGLE_PROMPT_LEN.toLocaleString('zh-CN')} 字上限`,
        '请精简该条提示词后再提交',
      );
      return;
    }
    if (!canStartAtLeastOne) {
      setRedeemModalOpen(true);
      toast.warning(
        '积分不足，无法启动生成',
        `单张需 ${formatCredits(unitCashCents)} 或 ${quotaPerImage} 张定向额度，请先核销兑换码`,
      );
      return;
    }

    setSubmitting(true);
    try {
      const expandedPrompts =
        repeatCount > 1
          ? parsedPrompts.flatMap((line) => Array.from({ length: repeatCount }, () => line))
          : parsedPrompts;
      const isAutoRatio = aspectRatio === 'auto';
      const idempotencyKey = generateIdempotencyKey('batch');
      const res = await api.createBatchJob(
        {
          title: title.trim() || undefined,
          modelId: selectedModel.id,
          resolution: activeResolution,
          autoRatio: isAutoRatio,
          ...(isAutoRatio ? {} : { aspect_ratio: aspectRatio }),
          reference_asset_ids:
            referenceAssets.length > 0 ? referenceAssets.map((a) => a.id) : undefined,
          style,
          negativePrompt: negativePrompt.trim() || undefined,
          concurrency,
          prompts: expandedPrompts,
        },
        idempotencyKey,
      );
      detailSeqRef.current += 1;
      prevActiveBatchRef.current = { id: res.batch.id, status: res.batch.status };
      setActiveBatch(res.batch);
      setActiveItems(res.items);
      setItemFilter('all');
      setItemSearchQuery('');
      setPromptsText('');
      setTitle('');
      setHistoryBatches((prev) =>
        [res.batch, ...prev.filter((b) => b.id !== res.batch.id)].slice(0, 20),
      );
      toast.success(
        `已启动云端并发做图（${res.batch.totalItems} 张 · ${res.batch.concurrency} 并发）`,
        '任务已在云端并行渲染，画布将实时刷新高清缩略图与成品',
      );
    } catch (err) {
      if (err instanceof ApiError) {
        toast.error('提交批量任务失败', err.message);
      } else {
        toast.error('提交失败，请检查网络连接');
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    activeResolution,
    aspectRatio,
    canStartAtLeastOne,
    concurrency,
    isOverPromptLimit,
    negativePrompt,
    parsedPrompts,
    promptCount,
    quotaPerImage,
    referenceAssets,
    repeatCount,
    selectedModel,
    style,
    submitting,
    title,
    toast,
    totalImageCount,
    unitCashCents,
    unsupportedPromptRatios,
  ]);

  const handleCancelBatch = useCallback(async () => {
    if (!activeBatch) return;
    setActionBusy('cancel');
    try {
      const res = await api.cancelBatchJob(activeBatch.id);
      setActiveBatch(res.batch);
      setActiveItems((prev) => mergeStableBatchItems(prev, res.items));
      setHistoryBatches((prev) => prev.map((b) => (b.id === res.batch.id ? res.batch : b)));
      void refreshAuth();
      toast.info('已停止剩余排队项', '未开始绘制的任务已取消且未产生积分消耗');
    } catch (err) {
      toast.error('停止排队失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setActionBusy(null);
    }
  }, [activeBatch, refreshAuth, toast]);

  const handleRetryFailed = useCallback(async () => {
    if (!activeBatch) return;
    setActionBusy('retry');
    try {
      const res = await api.retryBatchFailed(activeBatch.id);
      detailSeqRef.current += 1;
      prevActiveBatchRef.current = { id: res.batch.id, status: res.batch.status };
      setActiveBatch(res.batch);
      setActiveItems((prev) => mergeStableBatchItems(prev, res.items));
      setHistoryBatches((prev) => prev.map((b) => (b.id === res.batch.id ? res.batch : b)));
      toast.success(
        `已重新拉起 ${res.retriedCount} 项失败/取消任务`,
        '已成功的成品完整保留，绝不重复消耗积分',
      );
    } catch (err) {
      toast.error('重试失败项出错', err instanceof ApiError ? err.message : undefined);
    } finally {
      setActionBusy(null);
    }
  }, [activeBatch, toast]);

  const handleTriggerZipDownload = useCallback(
    (batch: BatchJob) => {
      if (batch.succeededItems <= 0) {
        toast.warning('暂无已完成的高清图片可供打包');
        return;
      }
      const url = api.getBatchDownloadZipUrl(batch.id);
      const link = document.createElement('a');
      link.href = url;
      link.download = `prismforge-batch-${batch.id}.zip`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      toast.info(
        `正在打包下载 ZIP（${batch.succeededItems} 张成品）`,
        '压缩包内含全部高清 PNG 原图与 UTF-8 清单 manifest.csv',
      );
    },
    [toast],
  );

  // Reference image & Flow asset library integration
  const resolveDefaultFlowProjectId = useCallback(async (): Promise<string | null> => {
    if (cachedFlowProjectIdRef.current !== undefined) {
      return cachedFlowProjectIdRef.current;
    }
    try {
      const listRes = await flowApi.listProjects();
      cachedFlowProjectIdRef.current = listRes.projects[0]?.id ?? null;
    } catch {
      cachedFlowProjectIdRef.current = null;
    }
    return cachedFlowProjectIdRef.current;
  }, []);

  const handleUploadReferenceFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const remainingSlots = MAX_BATCH_REFERENCE_ASSETS - referenceAssets.length;
      if (remainingSlots <= 0) {
        toast.warning(
          `最多绑定 ${MAX_BATCH_REFERENCE_ASSETS} 张参考图`,
          '请先移除一张现有参考图后再上传',
        );
        return;
      }

      const candidates = files.slice(0, remainingSlots);
      if (files.length > remainingSlots) {
        toast.info(
          `单批最多支持 ${MAX_BATCH_REFERENCE_ASSETS} 张参考图`,
          `已自动选取前 ${candidates.length} 张上传`,
        );
      }

      setUploadingRef(true);
      const uploaded: FlowAsset[] = [];
      try {
        const targetProjectId = await resolveDefaultFlowProjectId();
        for (const file of candidates) {
          const invalid = validateBatchRefImageFile(file);
          if (invalid) {
            toast.warning(`已跳过「${file.name}」`, invalid);
            continue;
          }
          const rawBase = file.name
            .replace(/\.[^.]+$/, '')
            .replace(/[@#$%^&*<>\\/|]+/g, '')
            .trim();
          const name = (rawBase || '服装商品参考').slice(0, 24);
          try {
            const asset = await flowApi.uploadAsset(file, {
              name,
              category: 'object',
              projectId: targetProjectId ?? undefined,
            });
            uploaded.push(asset);
          } catch (err) {
            toast.error(
              `上传「${file.name}」失败`,
              err instanceof ApiError ? err.message : '请稍后重试',
            );
          }
        }

        if (uploaded.length > 0) {
          setReferenceAssets((prev) => {
            const seen = new Set(prev.map((a) => a.id));
            const merged = [...prev];
            for (const item of uploaded) {
              if (!seen.has(item.id) && merged.length < MAX_BATCH_REFERENCE_ASSETS) {
                seen.add(item.id);
                merged.push(item);
              }
            }
            return merged;
          });
          toast.success(
            `已添加 ${uploaded.length} 张服装/商品参考图`,
            '启动并发做图时将自动透传参考图真实还原款式与材质细节',
          );
        }
      } finally {
        setUploadingRef(false);
      }
    },
    [referenceAssets.length, resolveDefaultFlowProjectId, toast],
  );

  const handleRemoveReferenceAsset = useCallback((assetId: string) => {
    setReferenceAssets((prev) => prev.filter((a) => a.id !== assetId));
  }, []);

  const handleOpenFlowAssetPicker = useCallback(async () => {
    setFlowAssetPickerOpen(true);
    setLoadingFlowLibrary(true);
    try {
      const list = await flowApi.listAssets();
      setFlowLibraryAssets(list);
    } catch (err) {
      toast.error('加载 Flow 素材库失败', err instanceof ApiError ? err.message : '请稍后重试');
    } finally {
      setLoadingFlowLibrary(false);
    }
  }, [toast]);

  const handleToggleFlowLibraryAsset = useCallback(
    (asset: FlowAsset) => {
      setReferenceAssets((prev) => {
        if (prev.some((a) => a.id === asset.id)) {
          return prev.filter((a) => a.id !== asset.id);
        }
        if (prev.length >= MAX_BATCH_REFERENCE_ASSETS) {
          toast.warning(`最多选择 ${MAX_BATCH_REFERENCE_ASSETS} 张参考图`);
          return prev;
        }
        return [...prev, asset];
      });
    },
    [toast],
  );

  const handleSaveItemToFlow = useCallback(
    async (item: BatchItem) => {
      if (savingFlowItemIdsRef.current[item.id]) return;
      savingFlowItemIdsRef.current[item.id] = true;
      setSavingFlowItemIds((prev) => ({ ...prev, [item.id]: true }));
      try {
        const targetProjectId = await resolveDefaultFlowProjectId();
        const cleanTitle = item.prompt
          .replace(/[\r\n]+/g, ' ')
          .replace(/[@#$%^&*<>\\/|]+/g, '')
          .trim()
          .slice(0, 18);
        const assetName = cleanTitle ? `${cleanTitle}_${item.seq}` : `批量素材_${item.seq}`;

        const asset = await flowApi.createAssetFromJob({
          job_id: item.jobId || item.id,
          batch_item_id: item.id,
          output_index: 0,
          project_id: targetProjectId,
          name: assetName,
          category: 'ingredient',
          description: item.prompt.slice(0, 240),
        });

        setSavedFlowItemIds((prev) => ({ ...prev, [item.id]: true }));
        toast.success(
          '已导入 Flow 素材库，可直接在工作室 @引用',
          `已保存为「@${asset.name}」`,
        );
      } catch (err) {
        toast.error('导入 Flow 素材库失败', err instanceof ApiError ? err.message : '请稍后重试');
      } finally {
        delete savingFlowItemIdsRef.current[item.id];
        setSavingFlowItemIds((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      }
    },
    [resolveDefaultFlowProjectId, toast],
  );

  const handleToggleFavoriteItem = useCallback(
    async (item: BatchItem) => {
      if (!item.jobId) return;
      const key = `${item.jobId}:0`;
      if (favoriteBusyIds[item.id]) return;
      const nextVal = !favoriteKeys.has(key);
      setFavoriteBusyIds((prev) => ({ ...prev, [item.id]: true }));
      setFavoriteKeys((prev) => {
        const next = new Set(prev);
        if (nextVal) next.add(key);
        else next.delete(key);
        return next;
      });
      try {
        await api.updateLibraryMarks({ keys: [key], favorite: nextVal });
        toast.success(nextVal ? '已收藏到作品库' : '已取消收藏');
      } catch (err) {
        setFavoriteKeys((prev) => {
          const next = new Set(prev);
          if (nextVal) next.delete(key);
          else next.add(key);
          return next;
        });
        toast.error('更新收藏状态失败', err instanceof ApiError ? err.message : undefined);
      } finally {
        setFavoriteBusyIds((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      }
    },
    [favoriteBusyIds, favoriteKeys, toast],
  );

  const handleReuseItemPrompt = useCallback(
    (item: BatchItem) => {
      const clean = item.prompt.trim();
      if (!clean) return;
      setPromptsText((prev) => {
        const trimmed = prev.trim();
        if (!trimmed) return clean;
        const lines = trimmed.split(/\r?\n/).map((l) => l.trim());
        if (lines.includes(clean)) return prev;
        return `${trimmed}\n${clean}`;
      });
      setComposerCollapsed(false);
      toast.success('已回填提示词到输入框', '微调或直接点击「开跑」即可再次生成');
      window.requestAnimationFrame(() => {
        const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="batch-prompts-input"]');
        ta?.focus();
      });
    },
    [toast],
  );

  // Filtered items & Lightbox navigation
  const succeededItems = useMemo(
    () =>
      activeItems.filter(
        (it) => it.status === 'succeeded' && Boolean(it.mediaUrl || it.thumbUrl || it.thumb_url),
      ),
    [activeItems],
  );
  const inProgressItemsCount = useMemo(
    () => activeItems.filter((it) => it.status === 'queued' || it.status === 'running').length,
    [activeItems],
  );
  const failedOrCancelledItemsCount = useMemo(
    () => activeItems.filter((it) => it.status === 'failed' || it.status === 'cancelled').length,
    [activeItems],
  );

  const filteredItems = useMemo(() => {
    const q = itemSearchQuery.trim().toLowerCase();
    return activeItems.filter((it) => {
      if (itemFilter === 'succeeded' && it.status !== 'succeeded') return false;
      if (itemFilter === 'active' && it.status !== 'queued' && it.status !== 'running') return false;
      if (itemFilter === 'failed' && it.status !== 'failed' && it.status !== 'cancelled') return false;
      if (q && !it.prompt.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [activeItems, itemFilter, itemSearchQuery]);

  const lightboxSucceededItems = useMemo(() => {
    const q = itemSearchQuery.trim().toLowerCase();
    if (!q) return succeededItems;
    return succeededItems.filter((it) => it.prompt.toLowerCase().includes(q));
  }, [succeededItems, itemSearchQuery]);

  const lightboxIndex = useMemo(() => {
    if (!lightboxItemId) return -1;
    return lightboxSucceededItems.findIndex((it) => it.id === lightboxItemId);
  }, [lightboxSucceededItems, lightboxItemId]);

  const lightboxItem = lightboxIndex >= 0 ? lightboxSucceededItems[lightboxIndex] : null;
  const lightboxThumbSrc = lightboxItem ? getItemThumbUrl(lightboxItem) : '';
  const lightboxOriginalSrc = lightboxItem?.mediaUrl || '';

  useEffect(() => {
    if (!lightboxItem || !lightboxOriginalSrc) {
      setLightboxHdReadyUrl(null);
      setLightboxHdLoading(false);
      return;
    }
    if (lightboxThumbSrc === lightboxOriginalSrc) {
      setLightboxHdReadyUrl(lightboxOriginalSrc);
      setLightboxHdLoading(false);
      return;
    }

    let cancelled = false;
    setLightboxHdLoading(true);
    setLightboxHdReadyUrl((prev) => (prev === lightboxOriginalSrc ? prev : null));

    const preloader = new Image();
    preloader.decoding = 'async';
    preloader.onload = () => {
      if (cancelled) return;
      setLightboxHdReadyUrl(lightboxOriginalSrc);
      setLightboxHdLoading(false);
    };
    preloader.onerror = () => {
      if (cancelled) return;
      setLightboxHdLoading(false);
    };
    preloader.src = lightboxOriginalSrc;

    if (preloader.complete && preloader.naturalWidth > 0) {
      setLightboxHdReadyUrl(lightboxOriginalSrc);
      setLightboxHdLoading(false);
    }

    return () => {
      cancelled = true;
      preloader.onload = null;
      preloader.onerror = null;
    };
  }, [lightboxItem?.id, lightboxThumbSrc, lightboxOriginalSrc]);

  const handleOpenLightbox = useCallback((itemId: string) => {
    setLightboxItemId(itemId);
  }, []);

  useEffect(() => {
    if (!lightboxItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxItemId(null);
      } else if (e.key === 'ArrowLeft' && lightboxIndex > 0) {
        setLightboxItemId(lightboxSucceededItems[lightboxIndex - 1].id);
      } else if (e.key === 'ArrowRight' && lightboxIndex < lightboxSucceededItems.length - 1) {
        setLightboxItemId(lightboxSucceededItems[lightboxIndex + 1].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxItem, lightboxIndex, lightboxSucceededItems]);

  const activeTiming = useMemo(() => {
    if (!activeBatch) return null;
    const startMs = new Date(activeBatch.createdAt).getTime();
    if (!Number.isFinite(startMs)) return null;
    const endMs = activeBatch.completedAt
      ? new Date(activeBatch.completedAt).getTime()
      : nowMs;
    const elapsedSec = Math.max(0, (endMs - startMs) / 1000);
    const avgSec =
      activeBatch.completedItems > 0 ? elapsedSec / activeBatch.completedItems : null;
    return { elapsedSec, avgSec };
  }, [activeBatch, nowMs]);

  const progressPct = activeBatch
    ? Math.min(
        100,
        Math.round((activeBatch.completedItems / Math.max(1, activeBatch.totalItems)) * 100),
      )
    : 0;
  const succeededPct = activeBatch
    ? Math.min(
        100,
        Math.round((activeBatch.succeededItems / Math.max(1, activeBatch.totalItems)) * 100),
      )
    : 0;

  const canSubmit = Boolean(
    selectedModel && effectivePromptCount > 0 && !isOverPromptLimit && !submitting,
  );

  const handleRefreshModels = useCallback(async () => {
    const res = await refreshStore();
    if (res.ok && !res.changed) {
      toast.info('已是最新在售图像模型目录');
    }
  }, [refreshStore, toast]);

  return (
    <div className="min-h-screen flow-aurora-canvas text-[#0B1220] flex">
      {/* Slim Collapsible Flow-Style Left Sidebar (Desktop lg+) */}
      <BatchSidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebarCollapsed}
        historyBatches={historyBatches}
        loadingHistory={loadingHistory}
        activeBatchId={activeBatch?.id ?? null}
        onSelectBatch={(id) => {
          const preview = historyBatches.find((b) => b.id === id);
          void loadBatchDetail(id, { previewBatch: preview });
        }}
        onNewBatch={handleNewBatch}
        onRefreshHistory={() => void loadHistory({ silent: false })}
        onDownloadZip={handleTriggerZipDownload}
        onOpenRedeemModal={() => setRedeemModalOpen(true)}
        org={org}
      />

      {/* Right Main Canvas Column */}
      <div className="min-w-0 flex-1 flex flex-col min-h-screen">
        <BatchTopBar
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={handleToggleSidebarCollapsed}
          activeBatch={activeBatch}
          itemFilter={itemFilter}
          onChangeItemFilter={setItemFilter}
          counts={{
            all: activeItems.length > 0 ? activeItems.length : (activeBatch?.totalItems ?? 0),
            succeeded:
              activeItems.length > 0 ? succeededItems.length : (activeBatch?.succeededItems ?? 0),
            active:
              activeItems.length > 0
                ? inProgressItemsCount
                : activeBatch && isBatchActiveStatus(activeBatch.status)
                  ? Math.max(0, activeBatch.totalItems - activeBatch.completedItems)
                  : 0,
            failed:
              activeItems.length > 0
                ? failedOrCancelledItemsCount
                : (activeBatch ? activeBatch.failedItems + activeBatch.cancelledItems : 0),
          }}
          onNewBatch={handleNewBatch}
          onOpenMobileHistory={() => setMobileHistoryOpen(true)}
          onDownloadZip={handleTriggerZipDownload}
          onRetryFailed={() => void handleRetryFailed()}
          onCancelBatch={() => void handleCancelBatch()}
          actionBusy={actionBusy}
          onOpenRedeemModal={() => setRedeemModalOpen(true)}
          org={org}
          loading={loadingHistory || loadingDetail}
          searchQuery={itemSearchQuery}
          onChangeSearchQuery={setItemSearchQuery}
        />

        {/* Open Serene Aurora Light Canvas */}
        <main
          className={`flex-1 w-full max-w-[1520px] mx-auto px-3 sm:px-6 pt-3 ${
            composerCollapsed ? 'pb-24' : 'pb-36 sm:pb-32'
          }`}
        >
          {(loadingHistory || loadingDetail) && !activeBatch ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 pt-2">
              {Array.from({ length: 4 }).map((_, n) => (
                <div
                  key={n}
                  className="overflow-hidden rounded-[20px] border border-slate-200/80 bg-white shadow-soft"
                >
                  <Skeleton className="aspect-square w-full rounded-none" />
                  <div className="p-2.5">
                    <Skeleton className="h-3 w-3/4" />
                  </div>
                </div>
              ))}
            </div>
          ) : !activeBatch ? (
            /* Serene Minimal Flow Empty Canvas */
            <section
              data-testid="batch-empty-state"
              className="flex min-h-[calc(100vh-230px)] flex-col items-center justify-center text-center select-none px-4"
            >
              <svg
                viewBox="0 0 48 48"
                fill="none"
                aria-hidden="true"
                className="h-11 w-11 text-[#0B1220]/80"
              >
                <rect
                  x="8"
                  y="14"
                  width="22"
                  height="22"
                  rx="6"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <rect
                  x="18"
                  y="8"
                  width="22"
                  height="22"
                  rx="6"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  opacity="0.45"
                />
                <circle cx="19" cy="25" r="2.2" fill="currentColor" opacity="0.85" />
              </svg>
              <h2 className="mt-4 text-lg font-semibold tracking-tight text-[#0B1220]">
                批量并发创作
              </h2>
              <p className="mt-1.5 max-w-sm text-xs text-slate-400">
                一次输入 1–200 条提示词或拖入服装参考图，云端最高 50 路并行出图
              </p>
              <button
                type="button"
                onClick={handleFillEcommerceSamples}
                className="mt-5 inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.08] bg-white/85 px-4 py-1.5 text-xs font-medium text-slate-600 shadow-soft backdrop-blur-md transition-all hover:border-slate-900/[0.16] hover:bg-white hover:text-[#0B1220]"
              >
                <Sparkles className="h-3.5 w-3.5 text-[#2563EB]" />
                填充 6 条示例提示词
              </button>
            </section>
          ) : (
            /* Active Batch Open Waterfall Gallery */
            <div className="space-y-4">
              {/* Whisper-Quiet Slim Batch Meta & Action Strip */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-base font-bold tracking-tight text-[#0B1220] truncate max-w-[340px] sm:max-w-[480px]">
                      {activeBatch.title}
                    </h1>
                    <Badge tone={getBatchStatusMeta(activeBatch.status).tone}>
                      {isBatchActiveStatus(activeBatch.status) && (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      )}
                      {getBatchStatusMeta(activeBatch.status).label}
                    </Badge>
                    <span className="pf-num text-xs font-semibold text-slate-600">
                      {activeBatch.succeededItems} / {activeBatch.totalItems} 张
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-slate-500">
                    <span className="font-medium text-slate-700">
                      {activeBatch.modelName || activeBatch.modelId}
                    </span>
                    <span className="text-slate-300">·</span>
                    <span className="pf-num">{activeBatch.resolution}</span>
                    {activeBatch.mixedRatios ? (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="pf-num">多比例</span>
                      </>
                    ) : activeBatch.aspect_ratio ? (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="pf-num">{activeBatch.aspect_ratio}</span>
                      </>
                    ) : null}
                    <span className="text-slate-300">·</span>
                    <span className="pf-num">{activeBatch.concurrency} 并发</span>
                    {activeTiming?.avgSec !== null && activeTiming && (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="pf-num">平均 {activeTiming.avgSec.toFixed(1)}s/张</span>
                      </>
                    )}
                    <span className="text-slate-300">·</span>
                    <span className="pf-num">
                      {activeBatch.totalQuotaUsed > 0 && (
                        <span className="text-emerald-700 font-medium mr-1">
                          {activeBatch.totalQuotaUsed}张套餐
                        </span>
                      )}
                      {formatCredits(activeBatch.totalChargedCents)}
                    </span>
                    {activeBatch.reference_assets && activeBatch.reference_assets.length > 0 && (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="inline-flex items-center gap-1">
                          {activeBatch.reference_assets.map((refAsset) => (
                            <span
                              key={refAsset.id}
                              className="inline-flex items-center gap-1 rounded-full border border-slate-200/90 bg-white/90 pl-0.5 pr-2 py-0.5 text-[10.5px] font-medium text-slate-600"
                            >
                              <img
                                src={refAsset.thumbUrl || refAsset.url}
                                alt={refAsset.name}
                                className="h-3.5 w-3.5 rounded-full object-cover"
                              />
                              <span className="max-w-[76px] truncate">{refAsset.name}</span>
                            </span>
                          ))}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleTriggerZipDownload(activeBatch)}
                    disabled={activeBatch.succeededItems <= 0}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0B1220] px-3.5 text-xs font-semibold text-white shadow-soft transition-all hover:bg-[#1E293B] disabled:opacity-35"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    <span>下载 ZIP ({activeBatch.succeededItems})</span>
                  </button>

                  {!isBatchActiveStatus(activeBatch.status) &&
                    activeBatch.failedItems + activeBatch.cancelledItems > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleRetryFailed()}
                        disabled={actionBusy !== null}
                        className="inline-flex h-8 items-center gap-1 rounded-full border border-slate-900/[0.10] bg-white px-3 text-xs font-medium text-[#0B1220] shadow-soft transition-colors hover:bg-[#F1F4F8] disabled:opacity-45"
                      >
                        {actionBusy === 'retry' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5 text-[#2563EB]" />
                        )}
                        <span>重试失败 ({activeBatch.failedItems + activeBatch.cancelledItems})</span>
                      </button>
                    )}

                  {isBatchActiveStatus(activeBatch.status) && (
                    <button
                      type="button"
                      onClick={() => void handleCancelBatch()}
                      disabled={actionBusy !== null}
                      className="inline-flex h-8 items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-3 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-45"
                    >
                      {actionBusy === 'cancel' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Square className="h-3 w-3 fill-current" />
                      )}
                      <span>停止排队</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void loadBatchDetail(activeBatch.id)}
                    disabled={loadingDetail}
                    title="刷新进度"
                    aria-label="刷新进度"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-900/[0.08] bg-white/90 text-slate-500 shadow-soft transition-colors hover:bg-white hover:text-[#0B1220]"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingDetail ? 'animate-spin' : ''}`} />
                  </button>
                </div>
              </div>

              {/* Ultra-Thin Progress Bar (only while running or partial) */}
              {(isBatchActiveStatus(activeBatch.status) ||
                activeBatch.failedItems > 0 ||
                activeBatch.cancelledItems > 0) && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/75 flex">
                  <div
                    className="h-full bg-[#059669] transition-all duration-500"
                    style={{ width: `${succeededPct}%` }}
                  />
                  {progressPct > succeededPct && (
                    <div
                      className="h-full bg-rose-400 transition-all duration-500"
                      style={{ width: `${progressPct - succeededPct}%` }}
                    />
                  )}
                </div>
              )}

              {/* Open Waterfall Gallery Grid */}
              {loadingDetail && activeItems.length === 0 ? (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-4">
                  {Array.from({ length: Math.min(Math.max(activeBatch.totalItems, 1), 6) }).map((_, n) => (
                    <div
                      key={n}
                      className="overflow-hidden rounded-[20px] border border-slate-200/80 bg-white shadow-soft"
                    >
                      <Skeleton className="aspect-square w-full rounded-none" />
                      <div className="p-2.5">
                        <Skeleton className="h-3 w-3/4" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : filteredItems.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-[22px] border border-dashed border-slate-300/80 bg-white/75 py-14 text-center">
                  <p className="text-xs font-medium text-slate-500">当前筛选状态下暂无作品记录</p>
                  {(itemFilter !== 'all' || itemSearchQuery.trim()) && (
                    <button
                      type="button"
                      onClick={() => {
                        setItemFilter('all');
                        setItemSearchQuery('');
                      }}
                      className="mt-3 rounded-full border border-slate-200 bg-white px-3.5 py-1 text-xs font-medium text-[#0B1220] hover:bg-[#F1F4F8]"
                    >
                      查看全部
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-4">
                  {filteredItems.map((item) => {
                    if (
                      item.status === 'succeeded' &&
                      (item.thumbUrl || item.thumb_url || item.mediaUrl)
                    ) {
                      return (
                        <WaterfallImageCard
                          key={item.id}
                          item={item}
                          onOpenLightbox={handleOpenLightbox}
                          onSaveToFlow={handleSaveItemToFlow}
                          savingToFlow={Boolean(savingFlowItemIds[item.id])}
                          savedToFlow={Boolean(savedFlowItemIds[item.id])}
                          isFavorite={Boolean(item.jobId && favoriteKeys.has(`${item.jobId}:0`))}
                          favoriteBusy={Boolean(favoriteBusyIds[item.id])}
                          onToggleFavorite={(it) => void handleToggleFavoriteItem(it)}
                          onReusePrompt={handleReuseItemPrompt}
                        />
                      );
                    }

                    if (item.status === 'queued' || item.status === 'running') {
                      const isRunning = item.status === 'running';
                      return (
                        <div
                          key={item.id}
                          className="overflow-hidden rounded-[20px] border border-slate-900/[0.08] bg-white shadow-soft flex flex-col self-start"
                        >
                          <div
                            style={resolveCardAspectStyle(
                              item.width,
                              item.height,
                              item.requestedResolution ?? item.requested_resolution,
                            )}
                            className="relative w-full p-4 flex flex-col items-center justify-center text-center bg-gradient-to-br from-[#F8F9FB] via-[#EEF2FF]/60 to-[#F1F4F8] animate-pulse"
                          >
                            <span className="absolute top-2.5 left-2.5 rounded-full bg-white/90 px-2 py-0.5 pf-num text-[10.5px] font-semibold text-slate-600 shadow-soft">
                              {formatSeqBadge(item.seq)}
                            </span>
                            {isRunning ? (
                              <>
                                <Loader2 className="h-5 w-5 animate-spin text-[#2563EB] mb-2" />
                                <div className="text-xs font-semibold text-[#1D4ED8]">
                                  云端渲染中...
                                </div>
                              </>
                            ) : (
                              <>
                                <Clock className="h-5 w-5 text-slate-400 mb-2" />
                                <div className="text-xs font-medium text-slate-500">排队中</div>
                              </>
                            )}
                          </div>
                          <div className="px-3 py-2 border-t border-slate-100 bg-white">
                            <p
                              className="text-[11.5px] text-slate-500 truncate"
                              title={item.prompt}
                            >
                              {item.prompt}
                            </p>
                          </div>
                        </div>
                      );
                    }

                    const isCancelled = item.status === 'cancelled';
                    return (
                      <div
                        key={item.id}
                        className={`overflow-hidden rounded-[20px] border flex flex-col ${
                          isCancelled
                            ? 'border-slate-200 bg-[#F8F9FB]'
                            : 'border-rose-200/80 bg-rose-50/45'
                        }`}
                      >
                        <div className="relative aspect-square p-4 flex flex-col items-center justify-center text-center gap-1.5">
                          <span className="absolute top-2.5 left-2.5 rounded-full bg-white px-2 py-0.5 pf-num text-[10.5px] font-semibold text-slate-600 shadow-soft">
                            {formatSeqBadge(item.seq)}
                          </span>
                          <AlertCircle
                            className={`h-5 w-5 ${
                              isCancelled ? 'text-slate-400' : 'text-rose-500'
                            }`}
                          />
                          <div
                            className={`text-xs font-semibold ${
                              isCancelled ? 'text-slate-600' : 'text-rose-700'
                            }`}
                          >
                            {isCancelled ? '已停止排队' : '本张生成失败'}
                          </div>
                          {item.errorMessage && (
                            <p
                              className="text-[10.5px] text-slate-500 line-clamp-2 px-1"
                              title={item.errorMessage}
                            >
                              {item.errorMessage}
                            </p>
                          )}
                          <span className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                            <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                            已自动退还
                          </span>
                        </div>
                        <div className="px-3 py-2 border-t border-slate-100 bg-white">
                          <p className="text-[11.5px] text-slate-500 truncate" title={item.prompt}>
                            {item.prompt}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Floating Single-Capsule Batch Composer Dock + Compact 316px Settings Popover */}
      <BatchComposerDock
        promptsText={promptsText}
        onChangePromptsText={setPromptsText}
        promptCount={promptCount}
        totalImageCount={totalImageCount}
        maxPrompts={MAX_BATCH_PROMPTS}
        referenceAssets={referenceAssets}
        maxReferenceAssets={MAX_BATCH_REFERENCE_ASSETS}
        uploadingRef={uploadingRef}
        onUploadReferenceFiles={handleUploadReferenceFiles}
        onRemoveReferenceAsset={handleRemoveReferenceAsset}
        onOpenFlowAssetPicker={() => void handleOpenFlowAssetPicker()}
        onImportPromptFile={handleImportPromptFile}
        onFillSamples={handleFillEcommerceSamples}
        submitting={submitting}
        canSubmit={canSubmit}
        onSubmit={() => void handleStartBatch()}
        collapsed={composerCollapsed}
        onToggleCollapse={() => setComposerCollapsed((v) => !v)}
        leftOffsetClass={sidebarCollapsed ? 'left-0' : 'left-0 lg:left-[220px]'}
        settingsProps={{
          imageModels,
          loadingModels,
          syncingModels,
          modelsJustUpdated,
          onRefreshModels: () => void handleRefreshModels(),
          selectedModel,
          onSelectModel: handleSelectModel,
          supportedResolutions,
          activeResolution,
          onChangeResolution: setResolution,
          aspectRatio,
          onChangeAspectRatio: setAspectRatio,
          detectedPromptRatios,
          unsupportedPromptRatios,
          repeatCount,
          onChangeRepeatCount: setRepeatCount,
          concurrency,
          onChangeConcurrency: setConcurrency,
          speedEstimateText,
          title,
          onChangeTitle: setTitle,
          style,
          onChangeStyle: setStyle,
          negativePrompt,
          onChangeNegativePrompt: setNegativePrompt,
          costSummary: {
            promptCount,
            totalImages: effectivePromptCount,
            unitCashCents,
            quotaCoveredImages,
            cashImages,
            estimatedQuotaUnits,
            estimatedCashCents,
            canStartAtLeastOne,
            fullBatchCovered,
            maxAffordableImages,
          },
          org,
          onOpenRedeemModal: () => setRedeemModalOpen(true),
        }}
      />

      {/* Mobile History Slide-Over Drawer (< lg) */}
      {mobileHistoryOpen && (
        <div
          className="fixed inset-0 z-40 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="历史批量任务"
        >
          <div
            className="fixed inset-0 bg-slate-950/30 backdrop-blur-[2px]"
            onClick={() => setMobileHistoryOpen(false)}
          />
          <aside className="relative z-10 flex h-full w-[280px] max-w-[85vw] flex-col border-r border-slate-900/[0.08] bg-white/98 backdrop-blur-xl shadow-modal">
            <div className="flex h-14 items-center justify-between border-b border-slate-100 px-4">
              <span className="text-sm font-bold text-[#0B1220]">历史批量任务</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={handleNewBatch}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-[#0B1220] px-2.5 text-[11px] font-semibold text-white"
                >
                  <Plus className="h-3 w-3" />
                  新建
                </button>
                <button
                  type="button"
                  onClick={() => setMobileHistoryOpen(false)}
                  aria-label="关闭历史抽屉"
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-2.5 space-y-1 flow-scrollbar-thin">
              {historyBatches.length === 0 ? (
                <p className="py-10 text-center text-xs text-slate-400">暂无历史批次</p>
              ) : (
                historyBatches.map((b) => {
                  const selected = activeBatch?.id === b.id;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => {
                        void loadBatchDetail(b.id);
                        setMobileHistoryOpen(false);
                      }}
                      className={`w-full rounded-xl px-3 py-2 text-left transition-colors ${
                        selected ? 'bg-[#F1F4F8] text-[#0B1220]' : 'text-slate-600 hover:bg-[#F8F9FB]'
                      }`}
                    >
                      <div className="truncate text-xs font-semibold text-[#0B1220]">{b.title}</div>
                      <div className="mt-0.5 pf-num text-[11px] text-slate-400">
                        {b.succeededItems}/{b.totalItems}张 · {b.concurrency}路
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Progressive Fullscreen HD Gallery Lightbox */}
      {lightboxItem && (lightboxOriginalSrc || lightboxThumbSrc) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-md p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setLightboxItemId(null)}
        >
          <div
            className="w-full max-w-4xl max-h-[92vh] pf-panel-elevated overflow-hidden flex flex-col"
            onClick={(ev) => ev.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-slate-200/80 bg-white px-5 py-3.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone="blue">{formatSeqBadge(lightboxItem.seq)}</Badge>
                <span className="pf-num font-bold text-[#0B1220]">
                  第 {lightboxIndex + 1} / {lightboxSucceededItems.length} 张成品
                </span>
                {lightboxItem.width > 0 && lightboxItem.height > 0 && (
                  <span className="pf-num text-slate-500">
                    {lightboxItem.width}×{lightboxItem.height}
                  </span>
                )}
                {lightboxHdLoading ? (
                  <Badge tone="cyan">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    加载高清原图中...
                  </Badge>
                ) : lightboxHdReadyUrl === lightboxOriginalSrc ? (
                  <Badge tone="emerald">
                    <CheckCircle2 className="h-3 w-3" />
                    无损原图已就绪
                    {lightboxItem.sizeBytes ? ` · ${formatFileSize(lightboxItem.sizeBytes)}` : ''}
                  </Badge>
                ) : null}
                <Badge tone={lightboxItem.billingMode === 'quota' ? 'emerald' : 'slate'}>
                  {lightboxItem.billingMode === 'quota'
                    ? `定向套餐抵扣 ${lightboxItem.quotaUnitsUsed || 1} 张`
                    : `消耗 ${formatCredits(lightboxItem.costCents)}`}
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => setLightboxItemId(null)}
                className="rounded-xl p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220] transition-colors"
                aria-label="关闭灯箱预览"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="relative flex-1 min-h-0 bg-[#F1F4F8] flex items-center justify-center p-4">
              {lightboxIndex > 0 && (
                <button
                  type="button"
                  onClick={() => setLightboxItemId(lightboxSucceededItems[lightboxIndex - 1].id)}
                  className="absolute left-3 top-1/2 -translate-y-1/2 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-slate-900/10 bg-white/95 text-[#0B1220] shadow-panel hover:bg-[#0B1220] hover:text-white transition-colors"
                  aria-label="上一张"
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
              )}

              <img
                src={
                  lightboxHdReadyUrl === lightboxOriginalSrc && lightboxOriginalSrc
                    ? lightboxOriginalSrc
                    : lightboxThumbSrc || lightboxOriginalSrc
                }
                alt={lightboxItem.prompt}
                decoding="async"
                className="max-h-[62vh] max-w-full rounded-xl object-contain shadow-panel transition-opacity duration-200"
              />

              {lightboxIndex < lightboxSucceededItems.length - 1 && (
                <button
                  type="button"
                  onClick={() => setLightboxItemId(lightboxSucceededItems[lightboxIndex + 1].id)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-slate-900/10 bg-white/95 text-[#0B1220] shadow-panel hover:bg-[#0B1220] hover:text-white transition-colors"
                  aria-label="下一张"
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              )}
            </div>

            <div className="border-t border-slate-200/80 bg-white px-5 py-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <p className="text-xs text-slate-700 leading-relaxed max-h-20 overflow-y-auto flex-1">
                  {lightboxItem.prompt}
                </p>
                <CopyButton text={lightboxItem.prompt} label="复制提示词" size="xs" />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-slate-400">
                  支持键盘 ← / → 切换，ESC 关闭
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {lightboxItem.jobId && (
                    <button
                      type="button"
                      disabled={Boolean(favoriteBusyIds[lightboxItem.id])}
                      onClick={() => void handleToggleFavoriteItem(lightboxItem)}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-all disabled:opacity-50 ${
                        favoriteKeys.has(`${lightboxItem.jobId}:0`)
                          ? 'border-rose-200 bg-rose-50 text-rose-600'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-[#F1F4F8]'
                      }`}
                    >
                      <Heart
                        className={`h-3.5 w-3.5 ${
                          favoriteKeys.has(`${lightboxItem.jobId}:0`) ? 'fill-rose-500 text-rose-500' : ''
                        }`}
                      />
                      {favoriteKeys.has(`${lightboxItem.jobId}:0`) ? '已收藏' : '收藏'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      handleReuseItemPrompt(lightboxItem);
                      setLightboxItemId(null);
                    }}
                    className="pf-btn-secondary py-1.5 px-3.5 text-xs"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    复用提示词
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(savingFlowItemIds[lightboxItem.id])}
                    onClick={() => void handleSaveItemToFlow(lightboxItem)}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-all disabled:opacity-50 ${
                      savedFlowItemIds[lightboxItem.id]
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                        : 'border-[#C7D2FE] bg-[#EEF2FF] text-[#1D4ED8] hover:bg-[#E0E7FF]'
                    }`}
                  >
                    {savingFlowItemIds[lightboxItem.id] ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : savedFlowItemIds[lightboxItem.id] ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : (
                      <FolderPlus className="h-3.5 w-3.5" />
                    )}
                    {savedFlowItemIds[lightboxItem.id] ? '已存入 Flow 素材库' : '存为 Flow 素材'}
                  </button>
                  <a
                    href={lightboxOriginalSrc || lightboxThumbSrc}
                    target="_blank"
                    rel="noreferrer"
                    className="pf-btn-secondary py-1.5 px-3.5 text-xs"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    新窗口看原图
                  </a>
                  <a
                    href={lightboxOriginalSrc || lightboxThumbSrc}
                    download={lightboxItem.filename || `prismforge_${lightboxItem.seq}.png`}
                    className="pf-btn-primary py-1.5 px-4 text-xs"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载无损原图
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Hidden input for Flow asset picker empty-state direct upload */}
      <input
        ref={modalRefUploadInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = '';
          if (files.length > 0) {
            void handleUploadReferenceFiles(files);
          }
        }}
      />

      {/* Flow Assets Picker Modal for Batch Reference Images */}
      <Modal
        open={flowAssetPickerOpen}
        onClose={() => setFlowAssetPickerOpen(false)}
        title="从 Flow 素材库选择垫图参考"
        subtitle={`最多同时选择 ${MAX_BATCH_REFERENCE_ASSETS} 张服装、商品或风格参考图，将真实还原至整批画面`}
        maxWidthClass="max-w-2xl"
      >
        {loadingFlowLibrary ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 py-2">
            {[1, 2, 3, 4, 5, 6].map((n) => (
              <Skeleton key={n} className="aspect-square w-full rounded-2xl" />
            ))}
          </div>
        ) : flowLibraryAssets.length === 0 ? (
          <div className="py-10 text-center space-y-3">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-200 bg-[#F8F9FB] text-slate-400">
              <ImageIcon className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-bold text-[#0B1220]">Flow 素材库暂无图片</p>
              <p className="text-xs text-slate-500">
                可直接上传本地服装或商品参考图，系统将自动同步入库
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setFlowAssetPickerOpen(false);
                modalRefUploadInputRef.current?.click();
              }}
              className="pf-btn-primary px-5 py-2 text-xs"
            >
              <Upload className="h-3.5 w-3.5" />
              上传本地参考图
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {flowLibraryAssets.map((asset) => {
                const selected = referenceAssets.some((a) => a.id === asset.id);
                return (
                  <button
                    key={asset.id}
                    type="button"
                    onClick={() => handleToggleFlowLibraryAsset(asset)}
                    className={`group overflow-hidden rounded-2xl border text-left transition-all ${
                      selected
                        ? 'border-[#2563EB] bg-[#EEF2FF]/65 ring-2 ring-[#2563EB]/20'
                        : 'border-slate-900/[0.08] bg-white hover:border-[#2563EB]/45 hover:shadow-panel'
                    }`}
                  >
                    <div className="relative aspect-square bg-[#F1F4F8] overflow-hidden">
                      <img
                        src={asset.thumbUrl || asset.url}
                        alt={asset.name}
                        loading="lazy"
                        decoding="async"
                        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                      />
                      {selected && (
                        <span className="absolute top-2 right-2 flex h-6 w-6 items-center justify-center rounded-full bg-[#2563EB] text-white shadow-soft">
                          <Check className="h-3.5 w-3.5" />
                        </span>
                      )}
                    </div>
                    <div className="p-2.5">
                      <div className="truncate text-xs font-bold text-[#0B1220]">@{asset.name}</div>
                      {asset.description && (
                        <p className="mt-0.5 truncate text-[10.5px] text-slate-500">
                          {asset.description}
                        </p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center justify-between border-t border-slate-200/80 pt-3 text-xs">
              <span className="text-slate-500">
                已选{' '}
                <strong className="pf-num text-[#1D4ED8]">{referenceAssets.length}</strong> /{' '}
                {MAX_BATCH_REFERENCE_ASSETS} 张参考图
              </span>
              <button
                type="button"
                onClick={() => setFlowAssetPickerOpen(false)}
                className="pf-btn-primary px-5 py-2 text-xs"
              >
                完成选择
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* In-Place Pure Activation-Code Redemption Modal */}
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

export default BatchStudioPage;
