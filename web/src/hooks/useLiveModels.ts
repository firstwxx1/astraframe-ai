import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type {
  AllowedModelRef,
  ModelItem,
  PublicPaymentMethods,
  StoreProduct,
} from '@/types/api';

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const SILENT_REFRESH_MIN_GAP_MS = 2_500;
const JUST_UPDATED_DURATION_MS = 6_500;

export interface ModelCatalogDiff {
  added: ModelItem[];
  removed: ModelItem[];
  updatedCount: number;
  productsChanged: boolean;
  changed: boolean;
  summary: string;
}

export interface RefreshCatalogResult {
  ok: boolean;
  changed: boolean;
  diff: ModelCatalogDiff;
  models: ModelItem[];
}

export interface UseLiveModelsOptions {
  intervalMs?: number;
  enabled?: boolean;
  onCatalogChange?: (diff: ModelCatalogDiff, nextModels: ModelItem[]) => void;
}

export interface UseLiveStoreOptions {
  intervalMs?: number;
  enabled?: boolean;
  onCatalogChange?: (
    diff: ModelCatalogDiff,
    nextData: {
      models: ModelItem[];
      products: StoreProduct[];
      paymentMethods: PublicPaymentMethods | null;
    },
  ) => void;
}

function isModelActive(m: ModelItem): boolean {
  return !m.status || m.status === 'active';
}

function stableModelStructuralKey(m: ModelItem): string {
  return JSON.stringify({
    id: m.id,
    name: m.name,
    unit_type: m.unit_type,
    status: m.status,
    price_per_unit_cents: m.price_per_unit_cents,
    badge: m.badge ?? null,
    default_resolution: m.default_resolution ?? null,
    supports_audio: m.supports_audio ?? null,
    supported_resolutions: m.supported_resolutions ?? [],
    pricing_matrix: m.pricing_matrix ?? null,
    quota_multipliers: m.quota_multipliers ?? null,
    api_aliases: m.api_aliases ?? [],
    channel_ready: m.channel_ready ?? true,
  });
}

function stableModelRenderKey(m: ModelItem): string {
  return JSON.stringify({
    s: stableModelStructuralKey(m),
    description: m.description,
    features: m.features ?? [],
    avg_latency_sec: m.avg_latency_sec ?? null,
    sales_count: m.sales_count ?? 0,
    sort_order: m.sort_order ?? 0,
  });
}

export function computeModelsSignature(models: ModelItem[]): string {
  return models.map(stableModelStructuralKey).join('|');
}

function computeModelsRenderSignature(models: ModelItem[]): string {
  return models.map(stableModelRenderKey).join('|');
}

function stableProductStructuralKey(p: StoreProduct): string {
  return JSON.stringify({
    id: p.id,
    sku: p.sku,
    name: p.name,
    subtitle: p.subtitle,
    product_type: p.product_type,
    price_cents: p.price_cents,
    original_price_cents: p.original_price_cents,
    grant_balance_cents: p.grant_balance_cents,
    grant_image_units: p.grant_image_units,
    grant_video_seconds: p.grant_video_seconds,
    badge: p.badge,
    enabled: p.enabled,
    allowed_models: p.allowed_models,
    allowed_model_items: (p.allowed_model_items ?? []).map((i) => ({
      id: i.id,
      name: i.name,
      unit_type: i.unit_type ?? null,
    })),
  });
}

function computeProductsSignature(products: StoreProduct[]): string {
  return products.map(stableProductStructuralKey).join('|');
}

function computeProductsRenderSignature(products: StoreProduct[]): string {
  return products
    .map((p) =>
      JSON.stringify({
        s: stableProductStructuralKey(p),
        sales_count: p.sales_count,
        features: p.features,
      }),
    )
    .join('|');
}

export function diffModelLists(
  prev: ModelItem[],
  next: ModelItem[],
  productsChanged = false,
): ModelCatalogDiff {
  const prevMap = new Map(prev.map((m) => [m.id, m]));
  const nextMap = new Map(next.map((m) => [m.id, m]));

  const added = next.filter((m) => !prevMap.has(m.id));
  const removed = prev.filter((m) => !nextMap.has(m.id));

  let updatedCount = 0;
  for (const m of next) {
    const old = prevMap.get(m.id);
    if (old && stableModelStructuralKey(old) !== stableModelStructuralKey(m)) {
      updatedCount += 1;
    }
  }

  const changed = added.length > 0 || removed.length > 0 || updatedCount > 0 || productsChanged;

  const parts: string[] = [];
  if (added.length > 0) {
    const names = added
      .slice(0, 2)
      .map((m) => m.name)
      .join('、');
    parts.push(
      added.length > 2 ? `新增 ${names} 等 ${added.length} 款模型` : `新增 ${names}`,
    );
  }
  if (removed.length > 0) {
    const names = removed
      .slice(0, 2)
      .map((m) => m.name)
      .join('、');
    parts.push(
      removed.length > 2 ? `下架 ${names} 等 ${removed.length} 款模型` : `下架 ${names}`,
    );
  }
  if (updatedCount > 0) {
    parts.push(`更新 ${updatedCount} 款定价/规格`);
  }
  if (parts.length === 0 && productsChanged) {
    parts.push('套餐适用模型与报价已刷新');
  }

  return {
    added,
    removed,
    updatedCount,
    productsChanged,
    changed,
    summary: parts.length > 0 ? parts.join('，') : '模型目录已是最新',
  };
}

export function findModelByParam(models: ModelItem[], param: string): ModelItem | undefined {
  const normalized = param.trim().toLowerCase();
  if (!normalized) return undefined;
  return models.find(
    (m) =>
      m.id.toLowerCase() === normalized ||
      (m.api_aliases ?? []).some((alias) => alias.toLowerCase() === normalized),
  );
}

export function inferUnitTypeFromModelHint(param: string): 'image' | 'video' | null {
  const lower = param.trim().toLowerCase();
  if (!lower) return null;
  if (
    /veo|omni|sora|kling|runway|luma|pika|vidu|hailuo|minimax|seedance|jimeng|cinema|video/.test(
      lower,
    )
  ) {
    return 'video';
  }
  if (/image|gpt-image|flux|imagen|dall|midjourney|ideogram|sd|paint|draw/.test(lower)) {
    return 'image';
  }
  return null;
}

export function formatLiveUniversalScope(imageCount: number, videoCount: number): string {
  if (imageCount > 0 && videoCount > 0) {
    return `全站 ${imageCount} 款生图 + ${videoCount} 款视频模型通用`;
  }
  if (imageCount > 0) {
    return `全站 ${imageCount} 款在售生图模型通用`;
  }
  if (videoCount > 0) {
    return `全站 ${videoCount} 款在售视频模型通用`;
  }
  return '全站当前在售图像与视频模型通用';
}

export function filterActiveAllowedItems(
  items: AllowedModelRef[],
  liveModels: ModelItem[],
): AllowedModelRef[] {
  if (items.length === 0) return [];
  if (liveModels.length === 0) return items;
  const activeMap = new Map(liveModels.map((m) => [m.id, m]));
  const result: AllowedModelRef[] = [];
  for (const item of items) {
    const live = activeMap.get(item.id);
    if (live) {
      result.push({
        id: live.id,
        name: live.name || item.name,
        unit_type: live.unit_type ?? item.unit_type,
      });
    }
  }
  return result;
}

export function formatSyncTimeLabel(date: Date | null): string {
  if (!date) return '同步中';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function useLiveModels(options: UseLiveModelsOptions = {}) {
  const { intervalMs = DEFAULT_POLL_INTERVAL_MS, enabled = true, onCatalogChange } = options;

  const [models, setModels] = useState<ModelItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [serverLastSyncedAt, setServerLastSyncedAt] = useState<string | null>(null);
  const [catalogVersion, setCatalogVersion] = useState<string | undefined>(undefined);
  const [justUpdated, setJustUpdated] = useState(false);
  const [lastChangeSummary, setLastChangeSummary] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const initializedRef = useRef(false);
  const inFlightRef = useRef(false);
  const lastFetchedMsRef = useRef(0);
  const prevModelsRef = useRef<ModelItem[]>([]);
  const prevStructSigRef = useRef('');
  const prevRenderSigRef = useRef('');
  const justUpdatedTimerRef = useRef<number | null>(null);
  const onChangeRef = useRef(onCatalogChange);
  onChangeRef.current = onCatalogChange;

  const markJustUpdated = useCallback((summary: string) => {
    if (justUpdatedTimerRef.current) {
      window.clearTimeout(justUpdatedTimerRef.current);
    }
    setJustUpdated(true);
    setLastChangeSummary(summary);
    justUpdatedTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setJustUpdated(false);
      }
    }, JUST_UPDATED_DURATION_MS);
  }, []);

  const fetchCatalog = useCallback(
    async (opts?: { silent?: boolean; force?: boolean }): Promise<RefreshCatalogResult> => {
      const silent = opts?.silent ?? false;
      const force = opts?.force ?? false;

      if (inFlightRef.current) {
        return {
          ok: false,
          changed: false,
          diff: diffModelLists(prevModelsRef.current, prevModelsRef.current),
          models: prevModelsRef.current,
        };
      }
      if (!force && silent && Date.now() - lastFetchedMsRef.current < SILENT_REFRESH_MIN_GAP_MS) {
        return {
          ok: true,
          changed: false,
          diff: diffModelLists(prevModelsRef.current, prevModelsRef.current),
          models: prevModelsRef.current,
        };
      }

      inFlightRef.current = true;
      if (!initializedRef.current) {
        setLoading(true);
      } else if (!silent) {
        setSyncing(true);
      }

      try {
        const catalog = await api.getPublicModelsCatalog();
        const activeList = catalog.models.filter(isModelActive);
        lastFetchedMsRef.current = Date.now();

        if (!mountedRef.current) {
          return {
            ok: true,
            changed: false,
            diff: diffModelLists(prevModelsRef.current, activeList),
            models: activeList,
          };
        }

        const nextStructSig = computeModelsSignature(activeList);
        const nextRenderSig = computeModelsRenderSignature(activeList);
        const diff = diffModelLists(prevModelsRef.current, activeList);
        const wasInitialized = initializedRef.current;

        setError(null);
        setLastSyncedAt(new Date());
        if (catalog.catalogVersion) setCatalogVersion(catalog.catalogVersion);
        if (catalog.lastSyncedAt !== undefined) setServerLastSyncedAt(catalog.lastSyncedAt ?? null);

        if (!wasInitialized || nextRenderSig !== prevRenderSigRef.current) {
          setModels(activeList);
        }

        const structuralChanged = wasInitialized && nextStructSig !== prevStructSigRef.current;
        prevModelsRef.current = activeList;
        prevStructSigRef.current = nextStructSig;
        prevRenderSigRef.current = nextRenderSig;
        initializedRef.current = true;

        if (structuralChanged && diff.changed) {
          markJustUpdated(diff.summary);
          onChangeRef.current?.(diff, activeList);
        }

        return { ok: true, changed: structuralChanged && diff.changed, diff, models: activeList };
      } catch (err) {
        if (mountedRef.current && !silent) {
          setError(err instanceof Error ? err.message : '同步模型列表失败');
        }
        return {
          ok: false,
          changed: false,
          diff: diffModelLists(prevModelsRef.current, prevModelsRef.current),
          models: prevModelsRef.current,
        };
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setSyncing(false);
        }
      }
    },
    [markJustUpdated],
  );

  useEffect(() => {
    mountedRef.current = true;
    if (enabled) {
      void fetchCatalog({ silent: false, force: true });
    }
    return () => {
      mountedRef.current = false;
      if (justUpdatedTimerRef.current) {
        window.clearTimeout(justUpdatedTimerRef.current);
        justUpdatedTimerRef.current = null;
      }
    };
  }, [enabled, fetchCatalog]);

  useEffect(() => {
    if (!enabled) return;

    const handleVisibleRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void fetchCatalog({ silent: true });
    };

    window.addEventListener('focus', handleVisibleRefresh);
    document.addEventListener('visibilitychange', handleVisibleRefresh);

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void fetchCatalog({ silent: true });
    }, intervalMs);

    return () => {
      window.removeEventListener('focus', handleVisibleRefresh);
      document.removeEventListener('visibilitychange', handleVisibleRefresh);
      window.clearInterval(timer);
    };
  }, [enabled, intervalMs, fetchCatalog]);

  const refresh = useCallback(
    () => fetchCatalog({ silent: false, force: true }),
    [fetchCatalog],
  );

  const imageModels = useMemo(
    () => models.filter((m) => m.unit_type === 'image'),
    [models],
  );
  const videoModels = useMemo(
    () => models.filter((m) => m.unit_type === 'video'),
    [models],
  );

  return {
    models,
    imageModels,
    videoModels,
    loading,
    syncing,
    lastSyncedAt,
    serverLastSyncedAt,
    catalogVersion,
    justUpdated,
    lastChangeSummary,
    error,
    refresh,
  };
}

export function useLiveStore(options: UseLiveStoreOptions = {}) {
  const { intervalMs = DEFAULT_POLL_INTERVAL_MS, enabled = true, onCatalogChange } = options;

  const [models, setModels] = useState<ModelItem[]>([]);
  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [paymentMethods, setPaymentMethods] = useState<PublicPaymentMethods | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [serverLastSyncedAt, setServerLastSyncedAt] = useState<string | null>(null);
  const [catalogVersion, setCatalogVersion] = useState<string | undefined>(undefined);
  const [justUpdated, setJustUpdated] = useState(false);
  const [lastChangeSummary, setLastChangeSummary] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const initializedRef = useRef(false);
  const inFlightRef = useRef(false);
  const lastFetchedMsRef = useRef(0);
  const prevModelsRef = useRef<ModelItem[]>([]);
  const prevModelsStructSigRef = useRef('');
  const prevModelsRenderSigRef = useRef('');
  const prevProductsStructSigRef = useRef('');
  const prevProductsRenderSigRef = useRef('');
  const prevPaymentSigRef = useRef('');
  const justUpdatedTimerRef = useRef<number | null>(null);
  const onChangeRef = useRef(onCatalogChange);
  onChangeRef.current = onCatalogChange;

  const markJustUpdated = useCallback((summary: string) => {
    if (justUpdatedTimerRef.current) {
      window.clearTimeout(justUpdatedTimerRef.current);
    }
    setJustUpdated(true);
    setLastChangeSummary(summary);
    justUpdatedTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setJustUpdated(false);
      }
    }, JUST_UPDATED_DURATION_MS);
  }, []);

  const fetchStore = useCallback(
    async (opts?: { silent?: boolean; force?: boolean }): Promise<RefreshCatalogResult> => {
      const silent = opts?.silent ?? false;
      const force = opts?.force ?? false;

      if (inFlightRef.current) {
        return {
          ok: false,
          changed: false,
          diff: diffModelLists(prevModelsRef.current, prevModelsRef.current),
          models: prevModelsRef.current,
        };
      }
      if (!force && silent && Date.now() - lastFetchedMsRef.current < SILENT_REFRESH_MIN_GAP_MS) {
        return {
          ok: true,
          changed: false,
          diff: diffModelLists(prevModelsRef.current, prevModelsRef.current),
          models: prevModelsRef.current,
        };
      }

      inFlightRef.current = true;
      if (!initializedRef.current) {
        setLoading(true);
      } else if (!silent) {
        setSyncing(true);
      }

      try {
        const store = await api.getPublicStore();
        const activeModels = store.models.filter(isModelActive);
        const activeProducts = store.products.filter((p) => p.enabled !== false);
        lastFetchedMsRef.current = Date.now();

        if (!mountedRef.current) {
          return {
            ok: true,
            changed: false,
            diff: diffModelLists(prevModelsRef.current, activeModels),
            models: activeModels,
          };
        }

        const nextModelsStructSig = computeModelsSignature(activeModels);
        const nextModelsRenderSig = computeModelsRenderSignature(activeModels);
        const nextProductsStructSig = computeProductsSignature(activeProducts);
        const nextProductsRenderSig = computeProductsRenderSignature(activeProducts);
        const nextPaymentSig = JSON.stringify(store.paymentMethods);

        const wasInitialized = initializedRef.current;
        const modelsStructChanged =
          wasInitialized && nextModelsStructSig !== prevModelsStructSigRef.current;
        const productsStructChanged =
          wasInitialized && nextProductsStructSig !== prevProductsStructSigRef.current;
        const diff = diffModelLists(prevModelsRef.current, activeModels, productsStructChanged);

        setError(null);
        setLastSyncedAt(new Date());
        if (store.catalog_version) setCatalogVersion(store.catalog_version);
        if (store.last_synced_at !== undefined) setServerLastSyncedAt(store.last_synced_at ?? null);

        if (!wasInitialized || nextModelsRenderSig !== prevModelsRenderSigRef.current) {
          setModels(activeModels);
        }
        if (!wasInitialized || nextProductsRenderSig !== prevProductsRenderSigRef.current) {
          setProducts(activeProducts);
        }
        if (!wasInitialized || nextPaymentSig !== prevPaymentSigRef.current) {
          setPaymentMethods(store.paymentMethods);
        }

        prevModelsRef.current = activeModels;
        prevModelsStructSigRef.current = nextModelsStructSig;
        prevModelsRenderSigRef.current = nextModelsRenderSig;
        prevProductsStructSigRef.current = nextProductsStructSig;
        prevProductsRenderSigRef.current = nextProductsRenderSig;
        prevPaymentSigRef.current = nextPaymentSig;
        initializedRef.current = true;

        if ((modelsStructChanged || productsStructChanged) && diff.changed) {
          markJustUpdated(diff.summary);
          onChangeRef.current?.(diff, {
            models: activeModels,
            products: activeProducts,
            paymentMethods: store.paymentMethods,
          });
        }

        return {
          ok: true,
          changed: (modelsStructChanged || productsStructChanged) && diff.changed,
          diff,
          models: activeModels,
        };
      } catch (err) {
        if (!initializedRef.current) {
          const fallbackModels = await api.getPublicModels().catch(() => []);
          const activeFallback = fallbackModels.filter(isModelActive);
          if (mountedRef.current && activeFallback.length > 0) {
            setModels(activeFallback);
            prevModelsRef.current = activeFallback;
            prevModelsStructSigRef.current = computeModelsSignature(activeFallback);
            prevModelsRenderSigRef.current = computeModelsRenderSignature(activeFallback);
            initializedRef.current = true;
          }
        }
        if (mountedRef.current && !silent) {
          setError(err instanceof Error ? err.message : '同步商城目录失败');
        }
        return {
          ok: false,
          changed: false,
          diff: diffModelLists(prevModelsRef.current, prevModelsRef.current),
          models: prevModelsRef.current,
        };
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setSyncing(false);
        }
      }
    },
    [markJustUpdated],
  );

  useEffect(() => {
    mountedRef.current = true;
    if (enabled) {
      void fetchStore({ silent: false, force: true });
    }
    return () => {
      mountedRef.current = false;
      if (justUpdatedTimerRef.current) {
        window.clearTimeout(justUpdatedTimerRef.current);
        justUpdatedTimerRef.current = null;
      }
    };
  }, [enabled, fetchStore]);

  useEffect(() => {
    if (!enabled) return;

    const handleVisibleRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void fetchStore({ silent: true });
    };

    window.addEventListener('focus', handleVisibleRefresh);
    document.addEventListener('visibilitychange', handleVisibleRefresh);

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void fetchStore({ silent: true });
    }, intervalMs);

    return () => {
      window.removeEventListener('focus', handleVisibleRefresh);
      document.removeEventListener('visibilitychange', handleVisibleRefresh);
      window.clearInterval(timer);
    };
  }, [enabled, intervalMs, fetchStore]);

  const refresh = useCallback(
    () => fetchStore({ silent: false, force: true }),
    [fetchStore],
  );

  const imageModels = useMemo(
    () => models.filter((m) => m.unit_type === 'image'),
    [models],
  );
  const videoModels = useMemo(
    () => models.filter((m) => m.unit_type === 'video'),
    [models],
  );

  return {
    models,
    imageModels,
    videoModels,
    products,
    paymentMethods,
    loading,
    syncing,
    lastSyncedAt,
    serverLastSyncedAt,
    catalogVersion,
    justUpdated,
    lastChangeSummary,
    error,
    refresh,
  };
}
