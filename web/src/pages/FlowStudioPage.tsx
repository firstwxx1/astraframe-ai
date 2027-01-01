import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  Check,
  FolderOpen,
  Gift,
  Layers,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { FlowAssetsLibrary } from '@/components/flow/FlowAssetsLibrary';
import {
  FlowComposerBar,
  type FlowComposerDraft,
} from '@/components/flow/FlowComposerBar';
import { FlowFeedView } from '@/components/flow/FlowFeedView';
import { FlowProjectsDrawer } from '@/components/flow/FlowProjectsDrawer';
import { FlowScenebuilder } from '@/components/flow/FlowScenebuilder';
import { FlowSidebar } from '@/components/flow/FlowSidebar';
import { FlowStoryboardAgent } from '@/components/flow/FlowStoryboardAgent';
import {
  FlowTopBar,
  type FlowFeedDensity,
  type FlowFeedFilterTab,
  type FlowStudioTab,
} from '@/components/flow/FlowTopBar';
import { CheckoutModal } from '@/components/store/CheckoutModal';
import { Modal } from '@/components/ui/Modal';
import { useAuth } from '@/context/AuthContext';
import { usePublicConfig } from '@/context/PublicConfigContext';
import { useToast } from '@/context/ToastContext';
import { findModelByParam, useLiveStore } from '@/hooks/useLiveModels';
import { ApiError } from '@/lib/api';
import { flowApi } from '@/lib/flowApi';
import {
  clearFlowStudioCache,
  evictOrgWorkspaceCache,
  readOrgFlowCache,
  writeOrgProjectsCache,
  writeOrgWorkspaceCache,
} from '@/lib/flowStudioCache';
import { getFlowAssetCategoryMeta } from '@/lib/flowPresets';
import {
  computeModelLocalEstimate,
  formatCredits,
  getModelResolutions,
  isPerVideoModel,
  matchQuotaBucketForModel,
} from '@/lib/format';
import { captureVideoLastFrameBase64 } from '@/lib/videoFrameCapture';
import type { ModelItem, StoreProduct } from '@/types/api';
import type {
  FlowAspectRatio,
  FlowAsset,
  FlowAssetCategory,
  FlowJob,
  FlowMode,
  FlowProject,
  FlowSceneClip,
  FlowStoryboardShot,
  FlowWorkspaceData,
} from '@/types/flow';

const POLL_FAST_MS = 2_500;
const POLL_MEDIUM_MS = 4_000;
const POLL_SLOW_MS = 6_000;
const POLL_FAST_WINDOW_MS = 25_000;
const POLL_MEDIUM_WINDOW_MS = 90_000;
const MAX_INGREDIENT_SLOTS = 3;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_UPLOAD_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function getAdaptivePollDelayMs(elapsedMs: number): number {
  if (elapsedMs < POLL_FAST_WINDOW_MS) return POLL_FAST_MS;
  if (elapsedMs < POLL_MEDIUM_WINDOW_MS) return POLL_MEDIUM_MS;
  return POLL_SLOW_MS;
}

const VALID_MODES = new Set<FlowMode>([
  'text_to_video',
  'frames_to_video',
  'ingredients_to_video',
  'create_image',
  'extend',
  'jump_to',
]);

const VALID_ASPECT_RATIOS = new Set<FlowAspectRatio>(['16:9', '9:16', '1:1', '4:3', '3:4']);
const VALID_TABS = new Set<FlowStudioTab>(['feed', 'scenebuilder', 'assets', 'storyboard']);

const INITIAL_COMPOSER_DRAFT: FlowComposerDraft = {
  mode: 'text_to_video',
  prompt: '',
  negativePrompt: '',
  modelId: '',
  aspectRatio: '16:9',
  resolution: '1080p',
  durationSeconds: 5,
  withAudio: true,
  fps: 24,
  count: 1,
  seed: '',
  cameraMotion: '',
  shotFraming: '',
  startFrameAsset: null,
  endFrameAsset: null,
  ingredientAssets: [],
  parentJobId: null,
  autoAddToScene: false,
  insertAfterClipId: null,
  contextBanner: null,
};

const FALLBACK_REDEEM_PRODUCT: StoreProduct = {
  id: 'flow_redeem_universal',
  sku: 'FLOW-REDEEM',
  name: '算力套餐与通用积分兑换码核销',
  subtitle: '支持任意在售生图包、视频时长包与通用积分兑换码一键核销',
  product_type: 'balance_pack',
  price_cents: 9900,
  original_price_cents: 9900,
  grant_balance_cents: 9900,
  grant_image_units: 0,
  grant_video_seconds: 0,
  badge: '秒级入账',
  features: ['全站生图与视频模型通用', '永久有效，原子入账'],
  allowed_models: ['*'],
  allowed_model_names: [],
  quota_bucket: 'balance_all',
  sales_count: 0,
  sort_order: 0,
  enabled: true,
};

function isInsufficientCreditsError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 402) return true;
  const code = (err.code || '').toUpperCase();
  if (
    code.includes('INSUFFICIENT') ||
    code.includes('NO_CREDIT') ||
    code.includes('BALANCE_LOW') ||
    code.includes('QUOTA_EXCEEDED')
  ) {
    return true;
  }
  return /积分不足|额度不足|余额不足|insufficient/i.test(err.message || '');
}

function isActiveJobStatus(status?: string | null): boolean {
  return status === 'queued' || status === 'processing';
}

function isActiveExportStatus(status?: string | null): boolean {
  return status === 'queued' || status === 'processing';
}

function normalizeFps(value: number): 8 | 16 | 24 | 30 {
  if (value === 8 || value === 16 || value === 24 || value === 30) {
    return value;
  }
  return value >= 27 ? 30 : 24;
}

function sanitizeAssetName(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/[@#$%^&*<>\\/|]+/g, '')
    .trim()
    .slice(0, 24);
  return cleaned || fallback;
}

function pickDefaultResolutionForModel(model: ModelItem | null | undefined): string {
  if (!model) return '1080p';
  const supported = getModelResolutions(model);
  if (model.default_resolution && supported.includes(model.default_resolution)) {
    return model.default_resolution;
  }
  return supported[0] ?? (model.unit_type === 'image' ? '1024x1024' : '1080p');
}

function validateUploadImageFile(file: File): string | null {
  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.svg') || lowerName.endsWith('.svgz') || file.type === 'image/svg+xml') {
    return '出于安全限制，暂不支持 SVG 矢量文件，请上传 PNG、JPG 或 WebP 图片';
  }
  const extOk = /\.(png|jpe?g|webp)$/i.test(lowerName);
  const mimeOk = ALLOWED_UPLOAD_MIMES.has(file.type);
  if (!mimeOk && !extOk) {
    return '仅支持 PNG、JPG、WebP 格式图片';
  }
  if (file.size <= 0) {
    return '所选图片内容为空';
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return '单张图片大小上限为 10MB，请压缩后重试';
  }
  return null;
}

function pickActiveCharacterAndSceneAssets(assets: FlowAsset[]): FlowAsset[] {
  const nonFrame = assets.filter(
    (a) => a.category !== 'frame' && a.category !== 'extracted_frame',
  );
  const priorityOrder: Record<FlowAssetCategory, number> = {
    character: 1,
    location: 2,
    object: 3,
    style: 4,
    ingredient: 5,
    frame: 6,
    extracted_frame: 7,
  };
  return [...nonFrame]
    .sort((a, b) => {
      const pa = priorityOrder[a.category] ?? 9;
      const pb = priorityOrder[b.category] ?? 9;
      if (pa !== pb) return pa - pb;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    })
    .slice(0, MAX_INGREDIENT_SLOTS);
}

export function FlowStudioPage() {
  const { projectId } = useParams<{ projectId?: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const { org, refreshAuth, updateOrgBalances } = useAuth();
  const publicCfg = usePublicConfig();
  const toast = useToast();

  // Org-scoped pure SWR cache hydration for 0ms instant switching back to Flow Studio
  const orgId = org?.id;

  // Live catalog + store (for models, pricing, and CheckoutModal activation-code redemption)
  const {
    models,
    imageModels,
    videoModels,
    products,
    paymentMethods,
  } = useLiveStore({ intervalMs: 30_000 });

  // Core studio workspace state (side-effect-free lazy reads from standalone org cache)
  const [activeTab, setActiveTab] = useState<FlowStudioTab>('feed');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('pf_flow_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [feedSearchQuery, setFeedSearchQuery] = useState('');
  const [feedFilterTab, setFeedFilterTab] = useState<FlowFeedFilterTab>('all');
  const [feedDensity, setFeedDensity] = useState<FlowFeedDensity>('standard');
  const [projects, setProjects] = useState<FlowProject[]>(
    () => readOrgFlowCache(orgId)?.projects ?? [],
  );
  const [loadingProjects, setLoadingProjects] = useState<boolean>(
    () => (readOrgFlowCache(orgId)?.projects.length ?? 0) === 0,
  );
  const [workspace, setWorkspace] = useState<FlowWorkspaceData | null>(() => {
    const cached = readOrgFlowCache(orgId);
    if (!cached) return null;
    if (projectId) return cached.workspaces.get(projectId) ?? null;
    return cached.lastProjectId ? (cached.workspaces.get(cached.lastProjectId) ?? null) : null;
  });
  const [loadingWorkspace, setLoadingWorkspace] = useState<boolean>(() => {
    const cached = readOrgFlowCache(orgId);
    if (!cached) return true;
    const hit = projectId
      ? cached.workspaces.get(projectId)
      : cached.lastProjectId
        ? cached.workspaces.get(cached.lastProjectId)
        : undefined;
    return !hit;
  });
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [pollResetTick, setPollResetTick] = useState(0);

  const resetAdaptivePolling = useCallback(() => {
    setPollResetTick((tick) => tick + 1);
  }, []);

  // Drawers, modals, and busy states
  const [projectsDrawerOpen, setProjectsDrawerOpen] = useState(false);
  const [redeemModalOpen, setRedeemModalOpen] = useState(false);
  const [redeemHighlightActive, setRedeemHighlightActive] = useState(false);
  const [composerCollapsed, setComposerCollapsed] = useState(false);
  const [submittingGenerate, setSubmittingGenerate] = useState(false);
  const [uploadingAssets, setUploadingAssets] = useState(false);
  const [generatingShotIndex, setGeneratingShotIndex] = useState<number | null>(null);
  const [assetPickerTarget, setAssetPickerTarget] = useState<
    'start' | 'end' | 'ingredient' | null
  >(null);
  const redeemHighlightTimerRef = useRef<number | null>(null);

  const triggerRedeemHighlight = useCallback(() => {
    setRedeemHighlightActive(true);
    if (redeemHighlightTimerRef.current !== null) {
      window.clearTimeout(redeemHighlightTimerRef.current);
    }
    redeemHighlightTimerRef.current = window.setTimeout(() => {
      setRedeemHighlightActive(false);
      redeemHighlightTimerRef.current = null;
    }, 12_000);
  }, []);

  useEffect(() => {
    return () => {
      if (redeemHighlightTimerRef.current !== null) {
        window.clearTimeout(redeemHighlightTimerRef.current);
      }
    };
  }, []);

  // Managed Composer Draft state shared across Feed / Timeline / Assets / Storyboard
  const [composerDraft, setComposerDraft] = useState<FlowComposerDraft>(INITIAL_COMPOSER_DRAFT);

  // Refs for race protection, polling, and focus management
  const bootstrapInFlightRef = useRef(false);
  const workspaceReqSeqRef = useRef(0);
  const projectsReqSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const activeProjectIdRef = useRef<string | null>(null);
  const activeOrgIdRef = useRef<string | undefined>(orgId);
  const prevActiveJobsRef = useRef<{ projectId: string; ids: Set<string> }>({
    projectId: '',
    ids: new Set(),
  });
  const prevActiveExportsRef = useRef<{ projectId: string; ids: Set<string> }>({
    projectId: '',
    ids: new Set(),
  });
  const appliedQueryKeyRef = useRef<string | null>(null);
  const appliedModelQueryKeyRef = useRef<string | null>(null);
  const prevMountedOrgIdRef = useRef<string | undefined>(orgId);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const composerDraftRef = useRef<FlowComposerDraft>(composerDraft);
  composerDraftRef.current = composerDraft;
  activeProjectIdRef.current = workspace?.project.id ?? projectId ?? null;
  activeOrgIdRef.current = orgId;

  // Captured during render BEFORE effects run so same-commit org switches never write stale tenant state
  const isOrgTransitioning = prevMountedOrgIdRef.current !== orgId;

  // Evict in-memory SWR cache & cancel in-flight fetches on org switch or logout while mounted
  useEffect(() => {
    const prevOrgId = prevMountedOrgIdRef.current;
    if (prevOrgId === orgId) return;
    workspaceReqSeqRef.current += 1;
    projectsReqSeqRef.current += 1;
    bootstrapInFlightRef.current = false;
    if (prevOrgId) {
      clearFlowStudioCache(prevOrgId);
    } else if (!orgId) {
      clearFlowStudioCache();
    }
    prevMountedOrgIdRef.current = orgId;
    setProjects([]);
    setWorkspace(null);
    setWorkspaceError(null);
    setLoadingProjects(true);
    setLoadingWorkspace(true);
  }, [orgId]);

  // Keep org-scoped SWR cache synchronized ONLY when state ownership matches current active org
  useEffect(() => {
    if (isOrgTransitioning || !orgId || !workspace) return;
    if (prevMountedOrgIdRef.current !== orgId) return;
    if (workspace.project.org_id && workspace.project.org_id !== orgId) return;
    writeOrgWorkspaceCache(orgId, workspace);
  }, [isOrgTransitioning, orgId, workspace]);

  useEffect(() => {
    if (isOrgTransitioning || !orgId || projects.length === 0) return;
    if (prevMountedOrgIdRef.current !== orgId) return;
    if (projects.some((p) => p.org_id && p.org_id !== orgId)) return;
    const ownedWorkspaceProjectId =
      workspace && (!workspace.project.org_id || workspace.project.org_id === orgId)
        ? workspace.project.id
        : undefined;
    writeOrgProjectsCache(orgId, projects, ownedWorkspaceProjectId);
  }, [isOrgTransitioning, orgId, projects, workspace]);

  // Helpers to update workspace cleanly
  const refreshProjectsList = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      const reqOrgId = orgId;
      const seq = ++projectsReqSeqRef.current;
      if (!silent) setLoadingProjects(true);
      try {
        const res = await flowApi.listProjects();
        if (seq !== projectsReqSeqRef.current || activeOrgIdRef.current !== reqOrgId) {
          return null;
        }
        setProjects(res.projects);
        setLoadingProjects(false);
        writeOrgProjectsCache(reqOrgId, res.projects);
        return res.projects;
      } catch {
        return null;
      } finally {
        if (!silent && seq === projectsReqSeqRef.current) setLoadingProjects(false);
      }
    },
    [orgId],
  );

  const loadWorkspace = useCallback(
    async (
      targetProjectId: string,
      opts?: { silent?: boolean; redirectOnMissing?: boolean },
    ) => {
      const silent = opts?.silent ?? false;
      const redirectOnMissing = opts?.redirectOnMissing ?? !silent;
      const reqOrgId = orgId;
      const seq = ++workspaceReqSeqRef.current;
      if (!silent) {
        setLoadingWorkspace(true);
        setWorkspaceError(null);
      }
      try {
        const data = await flowApi.getWorkspace(targetProjectId);
        if (seq !== workspaceReqSeqRef.current || activeOrgIdRef.current !== reqOrgId) {
          return null;
        }
        if (reqOrgId && data.project.org_id && data.project.org_id !== reqOrgId) {
          return null;
        }
        writeOrgWorkspaceCache(reqOrgId, data);
        setWorkspace(data);
        setWorkspaceError(null);
        setLoadingWorkspace(false);
        setProjects((prev) => {
          const updatedSummary: FlowProject = {
            ...data.project,
            clip_count: data.clips.length,
            asset_count: data.assets.length,
            job_count: data.jobs.length,
          };
          const exists = prev.some((p) => p.id === data.project.id);
          if (!exists) return [updatedSummary, ...prev];
          return prev.map((p) => (p.id === data.project.id ? updatedSummary : p));
        });
        return data;
      } catch (err) {
        if (seq !== workspaceReqSeqRef.current || activeOrgIdRef.current !== reqOrgId) {
          return null;
        }
        if (
          redirectOnMissing &&
          err instanceof ApiError &&
          (err.status === 404 || err.status === 403)
        ) {
          evictOrgWorkspaceCache(reqOrgId, targetProjectId);
          toast.warning('未找到目标项目', '已为您切换至默认创作项目');
          setWorkspace(null);
          navigate(`/studio${location.search}`, { replace: true });
          return null;
        }
        if (!silent) {
          const msg = err instanceof ApiError ? err.message : '加载工作室数据失败，请稍后重试';
          setWorkspaceError(msg);
          toast.error('加载项目工作区失败', msg);
        }
        return null;
      } finally {
        if (!silent && seq === workspaceReqSeqRef.current) {
          setLoadingWorkspace(false);
        }
      }
    },
    [location.search, navigate, orgId, toast],
  );

  // Route bootstrap: /studio or /console/playground -> auto-open latest project or create "未命名作品 1"
  useEffect(() => {
    if (projectId || !orgId) return;

    // 0ms instant redirect using org-scoped SWR cache when returning to /studio
    const cachedOrg = readOrgFlowCache(orgId);
    const cachedTargetId =
      cachedOrg?.lastProjectId &&
      cachedOrg.projects.some((p) => p.id === cachedOrg.lastProjectId)
        ? cachedOrg.lastProjectId
        : cachedOrg?.projects[0]?.id;
    if (cachedTargetId) {
      navigate(`/studio/${encodeURIComponent(cachedTargetId)}${location.search}`, {
        replace: true,
      });
      return;
    }

    if (bootstrapInFlightRef.current) return;
    bootstrapInFlightRef.current = true;
    const reqOrgId = orgId;
    const reqSeq = ++projectsReqSeqRef.current;
    setLoadingWorkspace(true);
    setWorkspaceError(null);

    const bootstrap = async () => {
      try {
        const listRes = await flowApi.listProjects();
        if (reqSeq !== projectsReqSeqRef.current || activeOrgIdRef.current !== reqOrgId) {
          return;
        }
        setProjects(listRes.projects);
        setLoadingProjects(false);
        writeOrgProjectsCache(reqOrgId, listRes.projects);

        if (listRes.projects.length > 0) {
          navigate(`/studio/${encodeURIComponent(listRes.projects[0].id)}${location.search}`, {
            replace: true,
          });
          return;
        }

        const queryAspect = searchParams.get('aspect') || searchParams.get('aspect_ratio') || '';
        const defaultAspect: FlowAspectRatio = VALID_ASPECT_RATIOS.has(
          queryAspect as FlowAspectRatio,
        )
          ? (queryAspect as FlowAspectRatio)
          : '16:9';

        const created = await flowApi.createProject({
          title: '未命名作品 1',
          aspect_ratio: defaultAspect,
        });
        if (reqSeq !== projectsReqSeqRef.current || activeOrgIdRef.current !== reqOrgId) {
          return;
        }
        setProjects([created]);
        writeOrgProjectsCache(reqOrgId, [created], created.id);
        navigate(`/studio/${encodeURIComponent(created.id)}${location.search}`, {
          replace: true,
        });
      } catch (err) {
        if (reqSeq !== projectsReqSeqRef.current || activeOrgIdRef.current !== reqOrgId) {
          return;
        }
        const msg = err instanceof ApiError ? err.message : '初始化 Flow 工作室失败，请稍后重试';
        setWorkspaceError(msg);
        setLoadingWorkspace(false);
        setLoadingProjects(false);
      } finally {
        if (activeOrgIdRef.current === reqOrgId) {
          bootstrapInFlightRef.current = false;
        }
      }
    };

    void bootstrap();
  }, [projectId, location.search, navigate, orgId, searchParams]);

  const handleToggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('pf_flow_sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  // Load workspace whenever :projectId changes (instant SWR hydration + silent background revalidation)
  useEffect(() => {
    if (!projectId) return;
    prevActiveJobsRef.current = { projectId, ids: new Set() };
    prevActiveExportsRef.current = { projectId, ids: new Set() };
    setFeedSearchQuery('');
    setFeedFilterTab('all');

    const syncComposerForWorkspace = (data: FlowWorkspaceData) => {
      const explicitAspect =
        searchParams.get('aspect') || searchParams.get('aspect_ratio') || '';
      setComposerDraft((prev) => ({
        ...prev,
        aspectRatio: VALID_ASPECT_RATIOS.has(explicitAspect as FlowAspectRatio)
          ? (explicitAspect as FlowAspectRatio)
          : data.project.aspect_ratio,
        // Reset project-bound frame/ingredient asset refs when switching to another project
        startFrameAsset:
          prev.startFrameAsset &&
          data.assets.some((a) => a.id === prev.startFrameAsset?.id)
            ? prev.startFrameAsset
            : null,
        endFrameAsset:
          prev.endFrameAsset &&
          data.assets.some((a) => a.id === prev.endFrameAsset?.id)
            ? prev.endFrameAsset
            : null,
        ingredientAssets: prev.ingredientAssets.filter((a) =>
          data.assets.some((wa) => wa.id === a.id),
        ),
        parentJobId: null,
        insertAfterClipId: null,
        contextBanner: null,
      }));
    };

    const cachedOrg = readOrgFlowCache(orgId);
    const cachedWorkspace = cachedOrg?.workspaces.get(projectId) ?? null;
    if (cachedOrg && cachedOrg.projects.length > 0) {
      setProjects(cachedOrg.projects);
      setLoadingProjects(false);
    }
    if (cachedWorkspace) {
      setWorkspace(cachedWorkspace);
      setLoadingWorkspace(false);
      setWorkspaceError(null);
      syncComposerForWorkspace(cachedWorkspace);
    }

    void (async () => {
      const data = await loadWorkspace(projectId, {
        silent: Boolean(cachedWorkspace),
        redirectOnMissing: true,
      });
      void refreshProjectsList({ silent: true });
      if (data) {
        syncComposerForWorkspace(data);
      }
    })();
  }, [projectId, loadWorkspace, orgId, refreshProjectsList, searchParams]);

  // Apply URL query parameters (?prompt=&mode=&camera=&framing=&aspect=&tab=) to Composer
  useEffect(() => {
    const rawSearch = location.search;
    if (!rawSearch || appliedQueryKeyRef.current === rawSearch) return;

    const promptParam = searchParams.get('prompt');
    const modeParam = searchParams.get('mode');
    const cameraParam = searchParams.get('camera');
    const framingParam = searchParams.get('framing');
    const aspectParam = searchParams.get('aspect') || searchParams.get('aspect_ratio');
    const tabParam = searchParams.get('tab');

    appliedQueryKeyRef.current = rawSearch;

    const patch: Partial<FlowComposerDraft> = {};
    if (promptParam && promptParam.trim()) {
      patch.prompt = promptParam.trim();
    }
    if (modeParam && VALID_MODES.has(modeParam as FlowMode)) {
      patch.mode = modeParam as FlowMode;
    }
    if (cameraParam && cameraParam.trim()) {
      patch.cameraMotion = cameraParam.trim();
    }
    if (framingParam && framingParam.trim()) {
      patch.shotFraming = framingParam.trim();
    }
    if (aspectParam && VALID_ASPECT_RATIOS.has(aspectParam as FlowAspectRatio)) {
      patch.aspectRatio = aspectParam as FlowAspectRatio;
    }

    const hasComposerPrefill = Object.keys(patch).length > 0 || Boolean(searchParams.get('model'));

    if (tabParam && VALID_TABS.has(tabParam as FlowStudioTab)) {
      const targetTab = tabParam as FlowStudioTab;
      setActiveTab(targetTab);
      if (!hasComposerPrefill && (targetTab === 'scenebuilder' || targetTab === 'assets')) {
        setComposerCollapsed(true);
      }
    }

    if (Object.keys(patch).length > 0) {
      setComposerDraft((prev) => ({ ...prev, ...patch }));
      setComposerCollapsed(false);
    }
  }, [location.search, searchParams]);

  // Apply ?model=... query parameter once live models catalog is loaded
  useEffect(() => {
    const modelParam = searchParams.get('model');
    if (!modelParam || models.length === 0) return;
    const key = `${location.search}::${modelParam}`;
    if (appliedModelQueryKeyRef.current === key) return;

    const matched = findModelByParam(models, modelParam);
    if (!matched) return;
    appliedModelQueryKeyRef.current = key;

    const explicitMode = searchParams.get('mode');
    setComposerDraft((prev) => {
      const nextMode: FlowMode =
        explicitMode && VALID_MODES.has(explicitMode as FlowMode)
          ? (explicitMode as FlowMode)
          : matched.unit_type === 'image'
            ? 'create_image'
            : prev.mode === 'create_image'
              ? 'text_to_video'
              : prev.mode;
      return {
        ...prev,
        mode: nextMode,
        modelId: matched.id,
        resolution: pickDefaultResolutionForModel(matched),
      };
    });
    setComposerCollapsed(false);
  }, [location.search, models, searchParams]);

  // Keep composerDraft.modelId and resolution synchronized with active mode & live catalog
  const isImageMode = composerDraft.mode === 'create_image';
  const activeModeModels = isImageMode ? imageModels : videoModels;

  useEffect(() => {
    if (activeModeModels.length === 0) return;
    setComposerDraft((prev) => {
      const pool = prev.mode === 'create_image' ? imageModels : videoModels;
      if (pool.length === 0) return prev;
      const current = pool.find((m) => m.id === prev.modelId);
      const targetModel = current ?? pool[0];
      const supportedRes = getModelResolutions(targetModel);
      const nextResolution = supportedRes.includes(prev.resolution)
        ? prev.resolution
        : pickDefaultResolutionForModel(targetModel);
      if (prev.modelId === targetModel.id && prev.resolution === nextResolution) {
        return prev;
      }
      return {
        ...prev,
        modelId: targetModel.id,
        resolution: nextResolution,
      };
    });
  }, [activeModeModels, imageModels, videoModels]);

  // Detect active queued/processing jobs or exports and poll silently every 2.5s
  const activeJobIds = useMemo(
    () => (workspace?.jobs ?? []).filter((j) => isActiveJobStatus(j.status)).map((j) => j.id),
    [workspace?.jobs],
  );
  const activeExportIds = useMemo(
    () =>
      (workspace?.exports ?? []).filter((e) => isActiveExportStatus(e.status)).map((e) => e.id),
    [workspace?.exports],
  );
  const hasActiveTasks = activeJobIds.length > 0 || activeExportIds.length > 0;

  // Detect completion transitions and call refreshAuth() to update credits/quotas immediately
  useEffect(() => {
    if (!workspace) return;
    const pid = workspace.project.id;
    const prevJobs =
      prevActiveJobsRef.current.projectId === pid
        ? prevActiveJobsRef.current.ids
        : new Set<string>();
    const prevExports =
      prevActiveExportsRef.current.projectId === pid
        ? prevActiveExportsRef.current.ids
        : new Set<string>();

    const nextActiveJobs = new Set(activeJobIds);
    const nextActiveExports = new Set(activeExportIds);

    let finishedSucceededJobs = 0;
    let finishedFailedJobs = 0;
    for (const id of prevJobs) {
      if (!nextActiveJobs.has(id)) {
        const job = workspace.jobs.find((j) => j.id === id);
        if (job?.status === 'succeeded') finishedSucceededJobs += 1;
        else if (job?.status === 'failed') finishedFailedJobs += 1;
      }
    }

    let finishedSucceededExports = 0;
    let finishedFailedExports = 0;
    for (const id of prevExports) {
      if (!nextActiveExports.has(id)) {
        const exp = workspace.exports.find((e) => e.id === id);
        if (exp?.status === 'succeeded') finishedSucceededExports += 1;
        else if (exp?.status === 'failed') finishedFailedExports += 1;
      }
    }

    prevActiveJobsRef.current = { projectId: pid, ids: nextActiveJobs };
    prevActiveExportsRef.current = { projectId: pid, ids: nextActiveExports };

    if (finishedSucceededJobs > 0 || finishedFailedJobs > 0) {
      void refreshAuth();
      void refreshProjectsList({ silent: true });
      if (finishedSucceededJobs > 0) {
        toast.success(
          `成片渲染完成（${finishedSucceededJobs} 项已就绪）`,
          '可在成片流预览、提取尾帧续写或一键加入分镜时间轴',
        );
      }
      if (finishedFailedJobs > 0) {
        toast.warning(
          `${finishedFailedJobs} 项任务未能生成`,
          '冻结的积分或套餐额度已自动退还至您的账户',
        );
      }
    }

    if (finishedSucceededExports > 0) {
      toast.success('成片导出完成', '前往分镜时间轴「导出成片」弹窗即可高速下载');
    }
    if (finishedFailedExports > 0) {
      toast.error('分镜导出任务失败', '请前往导出弹窗查看详细原因或改用 ZIP 分镜包导出');
    }
  }, [workspace, activeJobIds, activeExportIds, refreshAuth, refreshProjectsList, toast]);

  // Adaptive silent polling loop while active jobs or exports exist:
  // 2.5s (0-25s) -> 4.0s (25-90s) -> 6.0s (>90s), resetting immediately on new submission or tab focus
  useEffect(() => {
    const pid = workspace?.project.id;
    if (!pid || !hasActiveTasks) return;

    let cancelled = false;
    let timerId: number | null = null;
    let burstStartedAt = Date.now();
    let lastPollAt = 0;

    const clearPendingTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled) return;
      clearPendingTimer();
      const delay = getAdaptivePollDelayMs(Date.now() - burstStartedAt);
      timerId = window.setTimeout(() => {
        timerId = null;
        void runPoll();
      }, delay);
    };

    const runPoll = async () => {
      if (cancelled) return;
      if (pollInFlightRef.current) {
        scheduleNext();
        return;
      }
      if (typeof document !== 'undefined' && document.hidden) {
        return;
      }
      if (activeProjectIdRef.current !== pid || activeOrgIdRef.current !== orgId) return;
      pollInFlightRef.current = true;
      lastPollAt = Date.now();
      const pollOrgId = orgId;
      try {
        const fresh = await flowApi.getWorkspace(pid);
        if (
          cancelled ||
          activeProjectIdRef.current !== pid ||
          activeOrgIdRef.current !== pollOrgId
        ) {
          return;
        }
        writeOrgWorkspaceCache(pollOrgId, fresh);
        setWorkspace(fresh);
      } catch {
        // Ignore transient network blips during background polling
      } finally {
        pollInFlightRef.current = false;
        scheduleNext();
      }
    };

    const handleRegainFocus = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      burstStartedAt = Date.now();
      clearPendingTimer();
      if (Date.now() - lastPollAt >= 1_500) {
        void runPoll();
      } else {
        scheduleNext();
      }
    };

    document.addEventListener('visibilitychange', handleRegainFocus);
    window.addEventListener('focus', handleRegainFocus);
    scheduleNext();

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleRegainFocus);
      window.removeEventListener('focus', handleRegainFocus);
      clearPendingTimer();
    };
  }, [workspace?.project.id, hasActiveTasks, orgId, pollResetTick]);

  // Estimated cost label for ComposerBar
  const estimatedCostText = useMemo(() => {
    const pool = composerDraft.mode === 'create_image' ? imageModels : videoModels;
    const selectedModel = pool.find((m) => m.id === composerDraft.modelId) ?? pool[0] ?? null;
    if (!selectedModel) return undefined;

    const isImg = composerDraft.mode === 'create_image';
    const supportedRes = getModelResolutions(selectedModel);
    const res = supportedRes.includes(composerDraft.resolution)
      ? composerDraft.resolution
      : pickDefaultResolutionForModel(selectedModel);
    const count = Math.max(1, Math.min(4, Math.floor(composerDraft.count || 1)));
    const clampedDuration = Math.max(2, Math.min(8, Math.floor(composerDraft.durationSeconds || 5)));
    const isFlatVideo = !isImg && isPerVideoModel(selectedModel);
    const priceUnits = isImg || isFlatVideo ? count : clampedDuration * count;
    const quotaUnits = isImg ? count : clampedDuration * count;

    const est = computeModelLocalEstimate({
      model: selectedModel,
      resolution: res,
      units: priceUnits,
      quotaUnits,
      withAudio: isImg ? true : composerDraft.withAudio,
      discountBps: org?.discount_bps ?? 10000,
    });

    const bucket = matchQuotaBucketForModel({
      buckets: org?.quota_buckets,
      modelId: selectedModel.id,
      unitType: isImg ? 'image' : 'video',
      requiredUnits: est.standardUnits,
    });

    if (bucket.matchedBucket) {
      return `优先抵扣额度 · ${est.standardUnits}${isImg ? '张' : '秒'}`;
    }
    return `约 ${formatCredits(est.totalCents)}${count > 1 ? ` · ${count}版` : ''}`;
  }, [
    composerDraft.mode,
    composerDraft.modelId,
    composerDraft.resolution,
    composerDraft.count,
    composerDraft.durationSeconds,
    composerDraft.withAudio,
    imageModels,
    videoModels,
    org?.discount_bps,
    org?.quota_buckets,
  ]);

  // Select best default product for CheckoutModal (pure activation code redemption + partner shop)
  const activeRedeemProduct: StoreProduct = useMemo(() => {
    if (products.length === 0) return FALLBACK_REDEEM_PRODUCT;
    const preferredType = composerDraft.mode === 'create_image' ? 'image_pack' : 'video_pack';
    return (
      products.find((p) => p.product_type === preferredType) ??
      products.find((p) => p.product_type === 'balance_pack') ??
      products[0]
    );
  }, [products, composerDraft.mode]);

  // Focus & reveal floating Composer
  const focusComposer = useCallback((ensureVisibleTab = true) => {
    setComposerCollapsed(false);
    if (ensureVisibleTab) {
      setActiveTab((prev) => (prev === 'storyboard' ? 'feed' : prev));
    }
    window.requestAnimationFrame(() => {
      const dock = composerDockRef.current;
      if (!dock) return;
      const textarea = dock.querySelector('textarea');
      if (textarea) {
        textarea.focus();
      }
    });
  }, []);

  // Auto-collapse expanded Composer when clicking outside on blank canvas in scenebuilder/assets
  // (keeps Feed tab permanently expanded; never collapses while an internal popover or modal is open)
  useEffect(() => {
    if (activeTab !== 'scenebuilder' && activeTab !== 'assets') return;
    if (composerCollapsed) return;
    if (projectsDrawerOpen || redeemModalOpen || assetPickerTarget !== null) return;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;

      const dock = composerDockRef.current;
      if (!dock) return;

      // Ignore clicks inside the Composer dock itself
      if (dock.contains(target)) return;

      // Do not collapse Composer on the same click that dismisses an open Composer or page popover
      const composerRoot = dock.querySelector<HTMLElement>('[data-flow-composer-root="true"]');
      if (composerRoot) {
        if (composerRoot.dataset.flowPopoverOpen === 'true') return;
        const closedAt = Number(composerRoot.dataset.flowPopoverClosedAt || '0');
        if (Number.isFinite(closedAt) && closedAt > 0 && Date.now() - closedAt < 120) {
          return;
        }
      }

      if (
        dock.querySelector(
          '[role="dialog"], [role="listbox"], [role="menu"], [data-flow-popover], .bottom-full.z-40',
        )
      ) {
        return;
      }

      // Do not collapse while any Flow popover or modal dialog is open anywhere on screen
      if (document.querySelector('[data-flow-popover], [role="dialog"][aria-modal="true"]')) {
        return;
      }

      // Ignore clicks inside other open dialogs, menus, listboxes, or toast notifications
      if (
        target instanceof Element &&
        target.closest('[role="dialog"], [role="menu"], [role="listbox"], [aria-live="polite"]')
      ) {
        return;
      }

      setComposerCollapsed(true);
    };

    document.addEventListener('pointerdown', handleOutsidePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown, true);
    };
  }, [activeTab, composerCollapsed, projectsDrawerOpen, redeemModalOpen, assetPickerTarget]);

  const handleDraftChange = useCallback((patch: Partial<FlowComposerDraft>) => {
    setComposerDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleClearContextBanner = useCallback(() => {
    setComposerDraft((prev) => {
      let nextMode = prev.mode;
      if (prev.mode === 'extend') {
        nextMode = prev.startFrameAsset ? 'frames_to_video' : 'text_to_video';
      } else if (prev.mode === 'jump_to') {
        nextMode = prev.ingredientAssets.length > 0 ? 'ingredients_to_video' : 'text_to_video';
      }
      return {
        ...prev,
        mode: nextMode,
        parentJobId: null,
        insertAfterClipId: null,
        contextBanner: null,
      };
    });
  }, []);

  // ======================== Project CRUD Handlers ========================
  const handleSelectProject = useCallback(
    (nextId: string) => {
      if (nextId === workspace?.project.id) return;
      navigate(`/studio/${encodeURIComponent(nextId)}`);
    },
    [navigate, workspace?.project.id],
  );

  const handleCreateProject = useCallback(
    async (payload: { title: string; aspect_ratio: FlowAspectRatio }) => {
      try {
        const created = await flowApi.createProject(payload);
        setProjects((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
        setProjectsDrawerOpen(false);
        toast.success('新项目已创建', `已进入「${created.title}」创作画布`);
        navigate(`/studio/${encodeURIComponent(created.id)}`);
      } catch (err) {
        toast.error('新建项目失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [navigate, toast],
  );

  const handleRenameProject = useCallback(
    async (targetId: string, title: string) => {
      try {
        const updated = await flowApi.updateProject(targetId, { title });
        setProjects((prev) =>
          prev.map((p) => (p.id === targetId ? { ...p, title: updated.title, updated_at: updated.updated_at } : p)),
        );
        setWorkspace((prev) =>
          prev && prev.project.id === targetId
            ? { ...prev, project: { ...prev.project, title: updated.title, updated_at: updated.updated_at } }
            : prev,
        );
        toast.success('项目名称已更新');
      } catch (err) {
        toast.error('重命名项目失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [toast],
  );

  const handleDuplicateProject = useCallback(
    async (targetId: string) => {
      try {
        const copy = await flowApi.duplicateProject(targetId);
        setProjects((prev) => [copy, ...prev]);
        toast.success('项目已复制', `已创建副本「${copy.title}」`);
        setProjectsDrawerOpen(false);
        navigate(`/studio/${encodeURIComponent(copy.id)}`);
      } catch (err) {
        toast.error('复制项目失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [navigate, toast],
  );

  const handleDeleteProject = useCallback(
    async (targetId: string) => {
      try {
        await flowApi.deleteProject(targetId);
        evictOrgWorkspaceCache(orgId, targetId);
        const remaining = projects.filter((p) => p.id !== targetId);
        setProjects(remaining);
        toast.info('项目已删除');
        if (workspace?.project.id === targetId) {
          setProjectsDrawerOpen(false);
          if (remaining.length > 0) {
            navigate(`/studio/${encodeURIComponent(remaining[0].id)}`, { replace: true });
          } else {
            navigate('/studio', { replace: true });
          }
        }
      } catch (err) {
        toast.error('删除项目失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [navigate, orgId, projects, toast, workspace?.project.id],
  );

  // ======================== Core Cross-Component Linkage Methods ========================
  const handleSetStartFrame = useCallback(
    (asset: FlowAsset) => {
      setComposerDraft((prev) => ({
        ...prev,
        mode: 'frames_to_video',
        startFrameAsset: asset,
        parentJobId: null,
        insertAfterClipId: null,
        contextBanner: null,
      }));
      focusComposer(true);
      toast.success('已设为首帧', `素材「${asset.name}」已装入首帧锚点，可继续输入镜头动态描述`);
    },
    [focusComposer, toast],
  );

  const handleSetEndFrame = useCallback(
    (asset: FlowAsset) => {
      setComposerDraft((prev) => ({
        ...prev,
        mode: 'frames_to_video',
        endFrameAsset: asset,
      }));
      focusComposer(true);
      toast.success('已设为尾帧', `素材「${asset.name}」已装入尾帧锚点`);
    },
    [focusComposer, toast],
  );

  const handleAddIngredientSlot = useCallback(
    (asset: FlowAsset) => {
      const current = composerDraftRef.current;
      const alreadyExists = current.ingredientAssets.some((a) => a.id === asset.id);
      if (!alreadyExists && current.ingredientAssets.length >= MAX_INGREDIENT_SLOTS) {
        toast.warning(
          `一致性素材槽最多绑定 ${MAX_INGREDIENT_SLOTS} 个素材`,
          '请先移除底部工作栏中的一个素材后再添加',
        );
        focusComposer(true);
        return;
      }

      setComposerDraft((prev) => {
        const exists = prev.ingredientAssets.some((a) => a.id === asset.id);
        const nextIngredients = exists
          ? prev.ingredientAssets
          : [...prev.ingredientAssets, asset].slice(0, MAX_INGREDIENT_SLOTS);
        const mentionToken = `@${asset.name}`;
        let nextPrompt = prev.prompt;
        if (!nextPrompt.includes(mentionToken)) {
          nextPrompt = nextPrompt.trim()
            ? `${nextPrompt.trim()} ${mentionToken} `
            : `${mentionToken} `;
        }
        return {
          ...prev,
          mode: 'ingredients_to_video',
          ingredientAssets: nextIngredients,
          prompt: nextPrompt,
        };
      });
      focusComposer(true);
      toast.success(
        alreadyExists ? '素材已在当前槽位中' : '已加入一致性素材槽',
        `已在提示词中关联 @${asset.name}`,
      );
    },
    [focusComposer, toast],
  );

  const handleSaveJobAsAsset = useCallback(
    async (job: FlowJob, outputIndex = 0, category?: FlowAssetCategory): Promise<FlowAsset | null> => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return null;
      try {
        const asset = await flowApi.createAssetFromJob({
          job_id: job.id,
          output_index: outputIndex,
          project_id: currentPid,
          name: sanitizeAssetName(
            job.prompt,
            job.unit_type === 'image' ? '生成图像素材' : '生成画面素材',
          ),
          category: category ?? (job.unit_type === 'image' ? 'ingredient' : 'frame'),
          description: job.prompt.slice(0, 240),
        });
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                assets: [asset, ...prev.assets.filter((a) => a.id !== asset.id)],
              }
            : prev,
        );
        toast.success('已存入项目素材库', `在底部输入 @${asset.name} 即可在多镜头中保持一致引用`);
        return asset;
      } catch (err) {
        toast.error('保存为素材失败', err instanceof ApiError ? err.message : undefined);
        return null;
      }
    },
    [toast, workspace?.project.id],
  );

  const handleFeedSaveAsAsset = useCallback(
    async (job: FlowJob, outputIndex: number, category?: FlowAssetCategory) => {
      await handleSaveJobAsAsset(job, outputIndex, category);
    },
    [handleSaveJobAsAsset],
  );

  const handleUseJobAsFrame = useCallback(
    async (job: FlowJob, outputIndex: number, slot: 'start' | 'end') => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;
      try {
        const asset = await flowApi.createAssetFromJob({
          job_id: job.id,
          output_index: outputIndex,
          project_id: currentPid,
          name: sanitizeAssetName(job.prompt, slot === 'start' ? '首帧画面' : '尾帧画面'),
          category: 'frame',
          description: job.prompt.slice(0, 240),
        });
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                assets: [asset, ...prev.assets.filter((a) => a.id !== asset.id)],
              }
            : prev,
        );
        if (slot === 'start') {
          handleSetStartFrame(asset);
        } else {
          handleSetEndFrame(asset);
        }
      } catch (err) {
        toast.error('设为关键帧失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [handleSetEndFrame, handleSetStartFrame, toast, workspace?.project.id],
  );

  const handleExtractLastFrame = useCallback(
    async (
      job: FlowJob,
      modeAction: 'frame_only' | 'extend' = 'frame_only',
      insertAfterClipId?: string,
    ) => {
      const currentWorkspace = workspace;
      if (!currentWorkspace) return;
      const currentPid = currentWorkspace.project.id;
      const videoUrl = job.video_url || job.outputs?.[0]?.url || '';
      const frameName = `${sanitizeAssetName(job.prompt, '视频镜头')}_尾帧`;

      try {
        let extractedAsset: FlowAsset | null = null;

        // 1) Prefer server FFmpeg extraction when available
        if (currentWorkspace.ffmpegAvailable) {
          try {
            const res = await flowApi.extractFrame({
              project_id: currentPid,
              job_id: job.id,
              timestamp_sec: 'last',
              name: frameName,
            });
            extractedAsset = res.asset;
          } catch {
            // Fall through cleanly to client-side Canvas capture
            extractedAsset = null;
          }
        }

        // 2) Fallback: zero-network same-origin Canvas capture via videoFrameCapture
        if (!extractedAsset) {
          if (videoUrl) {
            const captured = await captureVideoLastFrameBase64(videoUrl);
            const res = await flowApi.extractFrame({
              project_id: currentPid,
              job_id: job.id,
              timestamp_sec: 'last',
              name: frameName,
              fallback_image_base64: captured.base64,
            });
            extractedAsset = res.asset;
          } else {
            const res = await flowApi.extractFrame({
              project_id: currentPid,
              job_id: job.id,
              timestamp_sec: 'last',
              name: frameName,
            });
            extractedAsset = res.asset;
          }
        }

        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                assets: [
                  extractedAsset,
                  ...prev.assets.filter((a) => a.id !== extractedAsset.id),
                ],
              }
            : prev,
        );

        if (modeAction === 'extend') {
          setComposerDraft((prev) => ({
            ...prev,
            mode: 'extend',
            startFrameAsset: extractedAsset,
            endFrameAsset: null,
            parentJobId: job.id,
            autoAddToScene: true,
            insertAfterClipId: insertAfterClipId ?? null,
            contextBanner:
              '续写镜头已锁定尾帧 — 输入下一段动作与剧情描述，生成后将无缝衔接至分镜时间轴',
          }));
          focusComposer(true);
          toast.success(
            '续写镜头已锁定尾帧',
            `已自动抽取尾帧「${extractedAsset.name}」并设为新镜头起始帧`,
          );
        } else {
          toast.success(
            '已提取尾帧并存入素材库',
            `已保存为「@${extractedAsset.name}」，可随时用于首尾帧或续写`,
          );
        }
      } catch (err) {
        toast.error(
          '提取视频尾帧失败',
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : '请确认视频已成功渲染完成后重试',
        );
      }
    },
    [focusComposer, toast, workspace],
  );

  const handleJumpToFromClip = useCallback(
    (clip: FlowSceneClip) => {
      const picked = pickActiveCharacterAndSceneAssets(workspace?.assets ?? []);
      setComposerDraft((prev) => ({
        ...prev,
        mode: 'jump_to',
        startFrameAsset: null,
        endFrameAsset: null,
        ingredientAssets: picked,
        parentJobId: clip.job_id,
        autoAddToScene: true,
        insertAfterClipId: clip.id,
        contextBanner:
          picked.length > 0
            ? `跳切下一镜已绑定角色与场景素材（${picked.map((a) => `@${a.name}`).join('、')}）`
            : '跳切下一镜已就绪 — 可绑定项目 @素材 并在生成后自动插入该镜头之后',
      }));
      focusComposer(true);
      toast.success(
        '跳切下一镜已就绪',
        picked.length > 0
          ? `已自动携带 ${picked.length} 个项目一致素材，生成后将插入该分镜之后`
          : '输入下一镜场景与机位描述，生成后将自动衔接至该镜头之后',
      );
    },
    [focusComposer, toast, workspace?.assets],
  );

  const handleJumpToFromJob = useCallback(
    (job: FlowJob) => {
      const matchedClip = workspace?.clips.find((c) => c.job_id === job.id) ?? null;
      const picked = pickActiveCharacterAndSceneAssets(workspace?.assets ?? []);
      setComposerDraft((prev) => ({
        ...prev,
        mode: 'jump_to',
        startFrameAsset: null,
        endFrameAsset: null,
        ingredientAssets: picked,
        parentJobId: job.id,
        autoAddToScene: true,
        insertAfterClipId: matchedClip?.id ?? null,
        contextBanner:
          picked.length > 0
            ? `跳切下一镜已绑定角色与场景素材（${picked.map((a) => `@${a.name}`).join('、')}）`
            : '跳切下一镜已就绪 — 输入全新机位或场景描述，生成后自动加入分镜时间轴',
      }));
      focusComposer(true);
      toast.success(
        '跳切下一镜已就绪',
        picked.length > 0
          ? `已自动绑定 ${picked.length} 个角色/场景素材保持视觉连贯`
          : '已切换至跳切模式并开启自动加入分镜时间轴',
      );
    },
    [focusComposer, toast, workspace?.assets, workspace?.clips],
  );

  const handleExtendClip = useCallback(
    async (clip: FlowSceneClip) => {
      if (!workspace) return;
      const existingJob = workspace.jobs.find((j) => j.id === clip.job_id);

      if (clip.media_type === 'video') {
        const targetJob: FlowJob = existingJob ?? {
          id: clip.job_id,
          model_id: '',
          unit_type: 'video',
          status: 'succeeded',
          prompt: clip.prompt || clip.title || '视频片段',
          resolution: '1080p',
          requested_quantity: 1,
          estimated_cost_cents: 0,
          frozen_cents: 0,
          video_url: clip.url,
          poster_url: clip.posterUrl ?? null,
          created_at: clip.created_at,
          project_id: workspace.project.id,
          flow_mode: 'text_to_video',
          is_favorite: false,
          params: {},
        };
        await handleExtractLastFrame(targetJob, 'extend', clip.id);
        return;
      }

      // Image clip extension: promote image to anchor frame and enter extend mode
      try {
        const asset = await flowApi.createAssetFromJob({
          job_id: clip.job_id,
          output_index: clip.output_index,
          project_id: workspace.project.id,
          name: `${sanitizeAssetName(clip.title || clip.prompt || '静帧镜头', '静帧')}_锚帧`,
          category: 'frame',
          description: (clip.prompt || clip.title || '').slice(0, 240),
        });
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                assets: [asset, ...prev.assets.filter((a) => a.id !== asset.id)],
              }
            : prev,
        );
        setComposerDraft((prev) => ({
          ...prev,
          mode: 'extend',
          startFrameAsset: asset,
          endFrameAsset: null,
          parentJobId: clip.job_id,
          autoAddToScene: true,
          insertAfterClipId: clip.id,
          contextBanner:
            '续写镜头已锁定静帧画面 — 输入动态动作描述，即可将该分镜延伸为流畅视频',
        }));
        focusComposer(true);
        toast.success('已锁定静帧为续写首帧', '输入镜头动态描述即可直接生成后续视频并自动入轨');
      } catch (err) {
        toast.error('准备续写帧失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [focusComposer, handleExtractLastFrame, toast, workspace],
  );

  const handleAddJobToScene = useCallback(
    async (job: FlowJob, outputIndex = 0, insertAfterClipId?: string) => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;
      try {
        await flowApi.addClip(currentPid, {
          job_id: job.id,
          output_index: outputIndex,
          title: sanitizeAssetName(job.prompt, '分镜片段'),
          insert_after_clip_id: insertAfterClipId ?? null,
        });
        await loadWorkspace(currentPid, { silent: true });
        toast.success(
          '已加入分镜时间轴',
          '切换顶部「分镜时间轴」即可精调裁剪、续写镜头或导出成片',
        );
      } catch (err) {
        toast.error('加入分镜时间轴失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [loadWorkspace, toast, workspace?.project.id],
  );

  const handleReusePrompt = useCallback(
    (job: FlowJob) => {
      const assetsById = new Map((workspace?.assets ?? []).map((a) => [a.id, a]));
      const startAsset = job.params?.start_frame_asset_id
        ? (assetsById.get(job.params.start_frame_asset_id) ?? null)
        : null;
      const endAsset = job.params?.end_frame_asset_id
        ? (assetsById.get(job.params.end_frame_asset_id) ?? null)
        : null;
      const ingredients = (job.params?.ingredient_asset_ids ?? [])
        .map((id) => assetsById.get(id))
        .filter((a): a is FlowAsset => Boolean(a))
        .slice(0, MAX_INGREDIENT_SLOTS);

      let nextMode: FlowMode =
        job.unit_type === 'image' ? 'create_image' : 'text_to_video';
      if (job.flow_mode && job.flow_mode !== 'standard') {
        if (job.flow_mode === 'extend') {
          nextMode = startAsset ? 'frames_to_video' : 'text_to_video';
        } else if (job.flow_mode === 'jump_to') {
          nextMode = ingredients.length > 0 ? 'ingredients_to_video' : 'text_to_video';
        } else {
          nextMode = job.flow_mode;
        }
      }

      const pool = nextMode === 'create_image' ? imageModels : videoModels;
      const matchedModel = pool.find((m) => m.id === job.model_id) ?? pool[0];

      setComposerDraft((prev) => ({
        ...prev,
        mode: nextMode,
        prompt: job.prompt,
        negativePrompt: job.negative_prompt ?? '',
        modelId: matchedModel?.id ?? prev.modelId,
        aspectRatio: job.params?.aspect_ratio ?? workspace?.project.aspect_ratio ?? prev.aspectRatio,
        resolution: job.resolution || pickDefaultResolutionForModel(matchedModel),
        cameraMotion: job.params?.camera_motion ?? '',
        shotFraming: job.params?.shot_framing ?? '',
        seed: job.params?.seed !== undefined ? String(job.params.seed) : '',
        withAudio: job.params?.with_audio ?? prev.withAudio,
        startFrameAsset: startAsset,
        endFrameAsset: endAsset,
        ingredientAssets: ingredients,
        parentJobId: null,
        insertAfterClipId: null,
        contextBanner: null,
      }));
      focusComposer(true);
      toast.info('已回填提示词与拍摄参数', '微调后点击生成即可产出新版本');
    },
    [focusComposer, imageModels, toast, videoModels, workspace?.assets, workspace?.project.aspect_ratio],
  );

  const handleQuickStartPrompt = useCallback(
    (prompt: string, mode: FlowMode) => {
      setComposerDraft((prev) => ({
        ...prev,
        mode,
        prompt,
        parentJobId: null,
        insertAfterClipId: null,
        contextBanner: null,
      }));
      focusComposer(true);
    },
    [focusComposer],
  );

  // ======================== Composer Generate & Quick Asset Upload ========================
  const handleSubmitGenerate = useCallback(async () => {
    const currentPid = workspace?.project.id;
    if (!currentPid || submittingGenerate) return;

    const draft = composerDraftRef.current;
    const trimmedPrompt = draft.prompt.trim();
    if (!trimmedPrompt) {
      toast.warning('请输入画面或镜头描述提示词');
      return;
    }

    const isImg = draft.mode === 'create_image';
    const pool = isImg ? imageModels : videoModels;
    const selectedModel = pool.find((m) => m.id === draft.modelId) ?? pool[0];
    if (!selectedModel) {
      toast.warning(isImg ? '当前暂无可用在售生图模型' : '当前暂无可用在售视频模型');
      return;
    }

    const supportedRes = getModelResolutions(selectedModel);
    const resolution = supportedRes.includes(draft.resolution)
      ? draft.resolution
      : pickDefaultResolutionForModel(selectedModel);

    const parsedSeedRaw = draft.seed.trim();
    const parsedSeed =
      parsedSeedRaw && /^\d+$/.test(parsedSeedRaw) ? Number(parsedSeedRaw) : undefined;

    setSubmittingGenerate(true);
    try {
      const res = await flowApi.generate(currentPid, {
        flow_mode: draft.mode,
        model_id: selectedModel.id,
        prompt: trimmedPrompt,
        negative_prompt: draft.negativePrompt.trim() || undefined,
        aspect_ratio: draft.aspectRatio,
        resolution,
        duration_seconds: isImg
          ? undefined
          : Math.max(2, Math.min(8, Math.round(draft.durationSeconds || 5))),
        with_audio: isImg ? undefined : draft.withAudio,
        fps: isImg ? undefined : normalizeFps(draft.fps),
        count: Math.max(1, Math.min(4, Math.round(draft.count || 1))),
        seed: parsedSeed,
        camera_motion: draft.cameraMotion || undefined,
        shot_framing: draft.shotFraming || undefined,
        start_frame_asset_id:
          draft.mode === 'frames_to_video' || draft.mode === 'extend'
            ? (draft.startFrameAsset?.id ?? undefined)
            : undefined,
        end_frame_asset_id:
          draft.mode === 'frames_to_video'
            ? (draft.endFrameAsset?.id ?? undefined)
            : undefined,
        ingredient_asset_ids:
          draft.ingredientAssets.length > 0
            ? draft.ingredientAssets.map((a) => a.id)
            : undefined,
        parent_job_id: draft.parentJobId ?? undefined,
        auto_add_to_scene: draft.autoAddToScene,
        insert_after_clip_id: draft.insertAfterClipId ?? undefined,
      });

      if (res.org) {
        updateOrgBalances(res.org.balance_cents, res.org.frozen_cents, {
          image_quota_remaining: res.org.image_quota_remaining,
          video_seconds_remaining: res.org.video_seconds_remaining,
          video_seconds_frozen: res.org.video_seconds_frozen,
          quota_buckets: res.org.quota_buckets,
        });
      }
      void refreshAuth();

      // Optimistically merge returned jobs and auto-added clips, then silently refresh workspace
      setWorkspace((prev) => {
        if (!prev) return prev;
        const returnedJobIds = new Set(res.jobs.map((j) => j.id));
        const nextJobs = [...res.jobs, ...prev.jobs.filter((j) => !returnedJobIds.has(j.id))];
        const returnedClipIds = new Set(res.auto_added_clips.map((c) => c.id));
        const nextClips =
          res.auto_added_clips.length > 0
            ? [
                ...prev.clips.filter((c) => !returnedClipIds.has(c.id)),
                ...res.auto_added_clips,
              ].sort((a, b) => a.position - b.position)
            : prev.clips;
        return {
          ...prev,
          jobs: nextJobs,
          clips: nextClips,
        };
      });

      // Auto-clear prompt & negativePrompt after successful submission, and clear one-shot continuation context
      setComposerDraft((prev) => ({
        ...prev,
        prompt: '',
        negativePrompt: '',
        mode:
          prev.mode === 'extend'
            ? 'frames_to_video'
            : prev.mode === 'jump_to'
              ? 'ingredients_to_video'
              : prev.mode,
        parentJobId: null,
        insertAfterClipId: null,
        contextBanner: null,
      }));

      resetAdaptivePolling();
      void loadWorkspace(currentPid, { silent: true });

      if (isImg) {
        toast.success(
          `图像创作完成（${res.jobs[0]?.outputs?.length ?? draft.count} 张）`,
          res.degraded_fields.length > 0
            ? '部分高级参数已自动适配当前上游通道'
            : '已呈现在成片流，可直接设为首尾帧或存为 @素材',
        );
      } else {
        toast.success(
          `已提交 ${res.jobs.length} 路视频渲染任务`,
          draft.autoAddToScene
            ? '成片完成后将自动更新至分镜时间轴，系统将自动同步最新进度'
            : '正在云端渲染中，系统将自动同步最新进度',
        );
      }

      if (activeTab === 'assets') {
        const nextTab = draft.autoAddToScene ? 'scenebuilder' : 'feed';
        setActiveTab(nextTab);
        setComposerCollapsed(nextTab === 'scenebuilder');
      }
    } catch (err) {
      if (isInsufficientCreditsError(err)) {
        triggerRedeemHighlight();
        toast.warning(
          '当前可用积分或套餐额度不足',
          '请点击右上角「兑换码」按钮核销兑换码，积分秒级入账后即可继续生成',
        );
      } else {
        toast.error('提交生成任务失败', err instanceof ApiError ? err.message : '请稍后重试');
      }
    } finally {
      setSubmittingGenerate(false);
    }
  }, [
    activeTab,
    imageModels,
    loadWorkspace,
    refreshAuth,
    resetAdaptivePolling,
    submittingGenerate,
    toast,
    triggerRedeemHighlight,
    updateOrgBalances,
    videoModels,
    workspace?.project.id,
  ]);

  const handleUploadQuickAsset = useCallback(
    async (file: File, target: 'start' | 'end' | 'ingredient') => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;
      const errMsg = validateUploadImageFile(file);
      if (errMsg) {
        toast.warning('文件校验未通过', errMsg);
        return;
      }

      const rawBaseName = file.name.replace(/\.[^.]+$/, '');
      const name = sanitizeAssetName(
        rawBaseName,
        target === 'start' ? '首帧参考' : target === 'end' ? '尾帧参考' : '一致性素材',
      );
      const category: FlowAssetCategory = target === 'ingredient' ? 'ingredient' : 'frame';

      setUploadingAssets(true);
      try {
        const asset = await flowApi.uploadAsset(file, {
          name,
          category,
          projectId: currentPid,
        });
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                assets: [asset, ...prev.assets.filter((a) => a.id !== asset.id)],
              }
            : prev,
        );

        if (target === 'start') {
          const wasTextToVideo = composerDraftRef.current.mode === 'text_to_video';
          setComposerDraft((prev) => ({
            ...prev,
            mode: prev.mode === 'extend' ? 'extend' : 'frames_to_video',
            startFrameAsset: asset,
          }));
          toast.success(
            wasTextToVideo ? '已自动切换至首尾帧模式并装入首帧' : '首帧上传成功',
            `已装入「${asset.name}」`,
          );
        } else if (target === 'end') {
          setComposerDraft((prev) => ({
            ...prev,
            mode: 'frames_to_video',
            endFrameAsset: asset,
          }));
          toast.success('尾帧上传成功', `已装入「${asset.name}」`);
        } else {
          const currentDraft = composerDraftRef.current;
          if (currentDraft.mode === 'text_to_video') {
            if (!currentDraft.startFrameAsset) {
              setComposerDraft((prev) => ({
                ...prev,
                mode: 'frames_to_video',
                startFrameAsset: asset,
              }));
              toast.success(
                '已自动切换至首尾帧模式并设为首帧',
                `已装入「${asset.name}」，可继续输入镜头动态描述`,
              );
            } else {
              setComposerDraft((prev) => ({
                ...prev,
                mode: 'ingredients_to_video',
                ingredientAssets: [...prev.ingredientAssets, asset].slice(0, MAX_INGREDIENT_SLOTS),
              }));
              toast.success('已切换至素材生视频模式', `已绑定 @${asset.name}`);
            }
          } else if (
            currentDraft.mode === 'frames_to_video' ||
            currentDraft.mode === 'extend'
          ) {
            if (!currentDraft.startFrameAsset) {
              setComposerDraft((prev) => ({ ...prev, startFrameAsset: asset }));
              toast.success('首帧上传成功', `已装入「${asset.name}」`);
            } else if (!currentDraft.endFrameAsset && currentDraft.mode === 'frames_to_video') {
              setComposerDraft((prev) => ({ ...prev, endFrameAsset: asset }));
              toast.success('尾帧上传成功', `已装入「${asset.name}」`);
            } else {
              setComposerDraft((prev) => ({
                ...prev,
                mode: 'ingredients_to_video',
                ingredientAssets: [
                  ...prev.ingredientAssets.filter((a) => a.id !== asset.id),
                  asset,
                ].slice(0, MAX_INGREDIENT_SLOTS),
              }));
              toast.success('素材上传成功', `已加入素材槽，可用 @${asset.name} 引用`);
            }
          } else {
            if (
              !currentDraft.ingredientAssets.some((a) => a.id === asset.id) &&
              currentDraft.ingredientAssets.length >= MAX_INGREDIENT_SLOTS
            ) {
              toast.warning(
                `参考图槽位已满（最多 ${MAX_INGREDIENT_SLOTS} 张）`,
                '已存入项目素材库，请先移除一张现有参考图后再绑定',
              );
            } else {
              setComposerDraft((prev) => {
                const exists = prev.ingredientAssets.some((a) => a.id === asset.id);
                const nextList = exists
                  ? prev.ingredientAssets
                  : [...prev.ingredientAssets, asset].slice(0, MAX_INGREDIENT_SLOTS);
                return {
                  ...prev,
                  ingredientAssets: nextList,
                };
              });
              toast.success(
                currentDraft.mode === 'create_image' ? '参考图上传成功' : '素材上传成功',
                currentDraft.mode === 'create_image'
                  ? `已挂载「${asset.name}」，生成时将真实还原服装与商品细节`
                  : `已加入素材槽，可用 @${asset.name} 引用`,
              );
            }
          }
        }
      } catch (err) {
        toast.error('上传素材失败', err instanceof ApiError ? err.message : undefined);
      } finally {
        setUploadingAssets(false);
      }
    },
    [toast, workspace?.project.id],
  );

  // ======================== Feed Favorite Handler ========================
  const handleToggleFavorite = useCallback(
    async (jobId: string, nextVal: boolean) => {
      // Optimistic toggle
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              jobs: prev.jobs.map((j) =>
                j.id === jobId ? { ...j, is_favorite: nextVal } : j,
              ),
            }
          : prev,
      );
      try {
        await flowApi.toggleFavorite(jobId, nextVal);
      } catch (err) {
        // Roll back on failure
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                jobs: prev.jobs.map((j) =>
                  j.id === jobId ? { ...j, is_favorite: !nextVal } : j,
                ),
              }
            : prev,
        );
        toast.error('更新收藏状态失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [toast],
  );

  const handleDeleteJob = useCallback(
    async (
      job: FlowJob,
      opts?: { scope?: 'single' | 'stack'; outputIndex?: number },
    ) => {
      const currentPid = workspace?.project.id;
      try {
        const res = await flowApi.deleteJob(job.id, opts);
        const deletedJobIds = new Set(res.deleted_job_ids);
        const removedClipIds = new Set(res.removed_clip_ids);

        setWorkspace((prev) => {
          if (!prev) return prev;
          let nextJobs = prev.jobs.filter((j) => !deletedJobIds.has(j.id));
          if (res.updated_job) {
            const updatedJob = res.updated_job;
            nextJobs = nextJobs.map((j) => (j.id === updatedJob.id ? updatedJob : j));
          }
          const nextClips =
            removedClipIds.size > 0
              ? prev.clips
                  .filter((c) => !removedClipIds.has(c.id))
                  .map((c, idx) => ({ ...c, position: idx }))
              : prev.clips;
          return {
            ...prev,
            jobs: nextJobs,
            clips: nextClips,
          };
        });

        if (currentPid) {
          void loadWorkspace(currentPid, { silent: true });
        }
        void refreshProjectsList({ silent: true });

        if (res.skipped_active_count > 0) {
          const deletedCount = res.deleted_job_ids.length;
          toast.info(
            deletedCount > 0
              ? `已清理 ${deletedCount} 个版本，保留 ${res.skipped_active_count} 个渲染中任务`
              : `已保留 ${res.skipped_active_count} 个渲染中任务`,
            '正在渲染中的任务无法直接删除，请待完成后再处理',
          );
        } else if (res.scope === 'stack') {
          toast.info('已删除整组作品', `已清理 ${res.deleted_job_ids.length} 个版本`);
        } else {
          toast.info('已删除该作品');
        }
      } catch (err) {
        toast.error('删除作品失败', err instanceof ApiError ? err.message : '请稍后重试');
      }
    },
    [loadWorkspace, refreshProjectsList, toast, workspace?.project.id],
  );

  // ======================== Assets Library Handlers ========================
  const handleUploadAssetFiles = useCallback(
    async (files: File[], category: FlowAssetCategory) => {
      const currentPid = workspace?.project.id;
      if (!currentPid || files.length === 0) return;

      setUploadingAssets(true);
      let succeeded = 0;
      const uploaded: FlowAsset[] = [];
      try {
        for (const file of files) {
          const invalid = validateUploadImageFile(file);
          if (invalid) {
            toast.warning(`已跳过「${file.name}」`, invalid);
            continue;
          }
          try {
            const baseName = file.name.replace(/\.[^.]+$/, '');
            const asset = await flowApi.uploadAsset(file, {
              name: sanitizeAssetName(baseName, '项目素材'),
              category,
              projectId: currentPid,
            });
            uploaded.push(asset);
            succeeded += 1;
          } catch (err) {
            toast.error(
              `上传「${file.name}」失败`,
              err instanceof ApiError ? err.message : undefined,
            );
          }
        }

        if (uploaded.length > 0) {
          setWorkspace((prev) => {
            if (!prev) return prev;
            const ids = new Set(uploaded.map((u) => u.id));
            return {
              ...prev,
              assets: [...uploaded, ...prev.assets.filter((a) => !ids.has(a.id))],
            };
          });
          toast.success(
            `成功上传 ${succeeded} 项素材`,
            '在底部提示词输入 @ 即可实时唤起素材自动补全',
          );
        }
      } finally {
        setUploadingAssets(false);
      }
    },
    [toast, workspace?.project.id],
  );

  const handleUpdateAsset = useCallback(
    async (
      assetId: string,
      patch: { name?: string; category?: FlowAssetCategory; description?: string },
    ) => {
      try {
        const updated = await flowApi.updateAsset(assetId, patch);
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                assets: prev.assets.map((a) => (a.id === assetId ? updated : a)),
              }
            : prev,
        );
        // Keep composer slots synchronized with updated asset name/category
        setComposerDraft((prev) => ({
          ...prev,
          startFrameAsset:
            prev.startFrameAsset?.id === assetId ? updated : prev.startFrameAsset,
          endFrameAsset: prev.endFrameAsset?.id === assetId ? updated : prev.endFrameAsset,
          ingredientAssets: prev.ingredientAssets.map((a) => (a.id === assetId ? updated : a)),
        }));
        toast.success('素材信息已保存');
      } catch (err) {
        toast.error('更新素材失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [toast],
  );

  const handleDeleteAsset = useCallback(
    async (assetId: string) => {
      try {
        await flowApi.deleteAsset(assetId);
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                assets: prev.assets.filter((a) => a.id !== assetId),
              }
            : prev,
        );
        setComposerDraft((prev) => ({
          ...prev,
          startFrameAsset: prev.startFrameAsset?.id === assetId ? null : prev.startFrameAsset,
          endFrameAsset: prev.endFrameAsset?.id === assetId ? null : prev.endFrameAsset,
          ingredientAssets: prev.ingredientAssets.filter((a) => a.id !== assetId),
        }));
        toast.info('素材已删除');
      } catch (err) {
        toast.error('删除素材失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [toast],
  );

  // ======================== Scenebuilder Timeline & Export Handlers ========================
  const handleUpdateClip = useCallback(
    async (
      clipId: string,
      patch: {
        trim_start_sec?: number;
        trim_end_sec?: number;
        title?: string;
        transition?: 'cut' | 'fade';
        notes?: string;
      },
    ) => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;
      try {
        const updated = await flowApi.updateClip(currentPid, clipId, patch);
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                clips: prev.clips.map((c) => (c.id === clipId ? { ...c, ...updated } : c)),
              }
            : prev,
        );
      } catch (err) {
        toast.error('更新分镜参数失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [toast, workspace?.project.id],
  );

  const handleReorderClips = useCallback(
    async (clipIds: string[]) => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;

      // Optimistic reorder
      const previousClips = workspace?.clips ?? [];
      const clipMap = new Map(previousClips.map((c) => [c.id, c]));
      const optimistic = clipIds
        .map((id, idx) => {
          const c = clipMap.get(id);
          return c ? { ...c, position: idx } : null;
        })
        .filter((c): c is FlowSceneClip => Boolean(c));

      setWorkspace((prev) => (prev ? { ...prev, clips: optimistic } : prev));
      try {
        const serverClips = await flowApi.reorderClips(currentPid, clipIds);
        setWorkspace((prev) => (prev ? { ...prev, clips: serverClips } : prev));
      } catch (err) {
        setWorkspace((prev) => (prev ? { ...prev, clips: previousClips } : prev));
        toast.error('调整分镜顺序失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [toast, workspace?.clips, workspace?.project.id],
  );

  const handleDeleteClip = useCallback(
    async (clipId: string) => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;
      try {
        await flowApi.deleteClip(currentPid, clipId);
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                clips: prev.clips
                  .filter((c) => c.id !== clipId)
                  .map((c, idx) => ({ ...c, position: idx })),
              }
            : prev,
        );
        toast.info('已从分镜时间轴移除该镜头');
      } catch (err) {
        toast.error('移除分镜失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [toast, workspace?.project.id],
  );

  const handleStartExport = useCallback(
    async (payload: {
      export_type: 'mp4' | 'zip';
      resolution: '720p' | '1080p';
      aspect_ratio: FlowAspectRatio;
      fps: 24 | 30;
    }) => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;
      try {
        const createdExport = await flowApi.createExport(currentPid, payload);
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                exports: [
                  createdExport,
                  ...prev.exports.filter((e) => e.id !== createdExport.id),
                ],
              }
            : prev,
        );
        resetAdaptivePolling();
        toast.success(
          payload.export_type === 'mp4' ? '已启动高清 MP4 合片导出' : '已启动分镜资产 ZIP 打包',
          '正在后台处理中，完成后将自动弹出下载入口',
        );
      } catch (err) {
        toast.error('创建导出任务失败', err instanceof ApiError ? err.message : undefined);
      }
    },
    [resetAdaptivePolling, toast, workspace?.project.id],
  );

  // ======================== AI Storyboard Agent Handlers ========================
  const resolveShotIngredients = useCallback(
    (shot: FlowStoryboardShot): FlowAsset[] => {
      const projectAssets = workspace?.assets ?? [];
      if (shot.ingredientNames.length === 0 || projectAssets.length === 0) return [];
      const matched: FlowAsset[] = [];
      const seen = new Set<string>();
      for (const rawName of shot.ingredientNames) {
        const normalized = rawName.replace(/^@/, '').trim().toLowerCase();
        if (!normalized) continue;
        const found = projectAssets.find(
          (a) =>
            a.name.trim().toLowerCase() === normalized ||
            a.name.trim().toLowerCase().includes(normalized),
        );
        if (found && !seen.has(found.id)) {
          seen.add(found.id);
          matched.push(found);
          if (matched.length >= MAX_INGREDIENT_SLOTS) break;
        }
      }
      return matched;
    },
    [workspace?.assets],
  );

  const handleApplyShotToComposer = useCallback(
    (shot: FlowStoryboardShot, mode: FlowMode) => {
      const ingredients = resolveShotIngredients(shot);
      const effectiveMode: FlowMode =
        mode === 'ingredients_to_video' && ingredients.length === 0 ? 'text_to_video' : mode;

      setComposerDraft((prev) => ({
        ...prev,
        mode: effectiveMode,
        prompt: shot.prompt,
        cameraMotion: shot.cameraMotion || '',
        shotFraming: shot.shotFraming || '',
        durationSeconds: Math.max(2, Math.min(8, Math.round(shot.durationSec || 5))),
        aspectRatio: workspace?.project.aspect_ratio ?? prev.aspectRatio,
        ingredientAssets: ingredients,
        parentJobId: null,
        insertAfterClipId: null,
        contextBanner: null,
      }));
      setActiveTab('feed');
      focusComposer(false);
      toast.success(`已填入分镜 #${String(shot.index).padStart(2, '0')}「${shot.title}」`, '微调参数后点击底部「生成」即可创作');
    },
    [focusComposer, resolveShotIngredients, toast, workspace?.project.aspect_ratio],
  );

  const handleQuickGenerateShot = useCallback(
    async (shot: FlowStoryboardShot, mode: FlowMode, autoAddToScene: boolean) => {
      const currentPid = workspace?.project.id;
      if (!currentPid) return;

      const isImg = mode === 'create_image';
      const pool = isImg ? imageModels : videoModels;
      const draft = composerDraftRef.current;
      const model = pool.find((m) => m.id === draft.modelId) ?? pool[0];
      if (!model) {
        toast.warning(isImg ? '当前暂无可用在售生图模型' : '当前暂无可用在售视频模型');
        return;
      }

      const ingredients = resolveShotIngredients(shot);
      const effectiveMode: FlowMode =
        mode === 'ingredients_to_video' && ingredients.length === 0 ? 'text_to_video' : mode;

      setGeneratingShotIndex(shot.index);
      try {
        const res = await flowApi.generate(currentPid, {
          flow_mode: effectiveMode,
          model_id: model.id,
          prompt: shot.prompt.trim(),
          aspect_ratio: workspace.project.aspect_ratio,
          resolution: pickDefaultResolutionForModel(model),
          duration_seconds: isImg
            ? undefined
            : Math.max(2, Math.min(8, Math.round(shot.durationSec || 5))),
          with_audio: isImg ? undefined : draft.withAudio,
          fps: isImg ? undefined : normalizeFps(draft.fps),
          count: 1,
          camera_motion: shot.cameraMotion || undefined,
          shot_framing: shot.shotFraming || undefined,
          ingredient_asset_ids:
            ingredients.length > 0 ? ingredients.map((a) => a.id) : undefined,
          auto_add_to_scene: autoAddToScene,
        });

        if (res.org) {
          updateOrgBalances(res.org.balance_cents, res.org.frozen_cents, {
            image_quota_remaining: res.org.image_quota_remaining,
            video_seconds_remaining: res.org.video_seconds_remaining,
            video_seconds_frozen: res.org.video_seconds_frozen,
            quota_buckets: res.org.quota_buckets,
          });
        }
        void refreshAuth();
        resetAdaptivePolling();
        await loadWorkspace(currentPid, { silent: true });

        toast.success(
          `分镜 #${String(shot.index).padStart(2, '0')} 已提交生成`,
          autoAddToScene
            ? '成片将自动排入分镜时间轴，可切换至时间轴实时查看'
            : '已加入成片流，可随时预览或升格为关键帧',
        );
      } catch (err) {
        if (isInsufficientCreditsError(err)) {
          triggerRedeemHighlight();
          toast.warning(
            '当前可用积分或套餐额度不足',
            '请点击右上角「兑换码」按钮核销兑换码，积分秒级入账后即可继续生成',
          );
        } else {
          toast.error(
            `分镜 #${String(shot.index).padStart(2, '0')} 提交失败`,
            err instanceof ApiError ? err.message : undefined,
          );
        }
      } finally {
        setGeneratingShotIndex(null);
      }
    },
    [
      imageModels,
      loadWorkspace,
      refreshAuth,
      resetAdaptivePolling,
      resolveShotIngredients,
      toast,
      triggerRedeemHighlight,
      updateOrgBalances,
      videoModels,
      workspace?.project.aspect_ratio,
      workspace?.project.id,
    ],
  );

  const handleBatchGenerateStoryboard = useCallback(
    async (
      shots: FlowStoryboardShot[],
      targetType: 'image' | 'video',
      autoAddToScene: boolean,
    ) => {
      const currentPid = workspace?.project.id;
      if (!currentPid || shots.length === 0) return;

      const isImg = targetType === 'image';
      const pool = isImg ? imageModels : videoModels;
      const draft = composerDraftRef.current;
      const model = pool.find((m) => m.id === draft.modelId) ?? pool[0];
      if (!model) {
        toast.warning(isImg ? '当前暂无可用在售生图模型' : '当前暂无可用在售视频模型');
        return;
      }

      let succeeded = 0;
      let failed = 0;
      let hitInsufficientCredits = false;
      try {
        for (const shot of shots) {
          setGeneratingShotIndex(shot.index);
          const ingredients = resolveShotIngredients(shot);
          const flowMode: FlowMode = isImg
            ? 'create_image'
            : ingredients.length > 0
              ? 'ingredients_to_video'
              : 'text_to_video';
          try {
            await flowApi.generate(currentPid, {
              flow_mode: flowMode,
              model_id: model.id,
              prompt: shot.prompt.trim(),
              aspect_ratio: workspace.project.aspect_ratio,
              resolution: pickDefaultResolutionForModel(model),
              duration_seconds: isImg
                ? undefined
                : Math.max(2, Math.min(8, Math.round(shot.durationSec || 5))),
              with_audio: isImg ? undefined : draft.withAudio,
              fps: isImg ? undefined : normalizeFps(draft.fps),
              count: 1,
              camera_motion: shot.cameraMotion || undefined,
              shot_framing: shot.shotFraming || undefined,
              ingredient_asset_ids:
                ingredients.length > 0 ? ingredients.map((a) => a.id) : undefined,
              auto_add_to_scene: autoAddToScene,
            });
            succeeded += 1;
          } catch (err) {
            failed += 1;
            if (isInsufficientCreditsError(err)) {
              hitInsufficientCredits = true;
            }
          }
        }
      } finally {
        setGeneratingShotIndex(null);
      }

      void refreshAuth();
      if (succeeded > 0) {
        resetAdaptivePolling();
      }
      await loadWorkspace(currentPid, { silent: true });

      if (hitInsufficientCredits) {
        triggerRedeemHighlight();
      }

      if (succeeded > 0 && failed === 0) {
        toast.success(
          `整板 ${succeeded} 个分镜已全部提交`,
          autoAddToScene
            ? '已自动排入分镜时间轴，正在切换查看进度'
            : '正在成片流中渲染，您可切换查看全部参考图',
        );
        const nextTab = autoAddToScene ? 'scenebuilder' : 'feed';
        setActiveTab(nextTab);
        setComposerCollapsed(nextTab === 'scenebuilder');
      } else if (succeeded > 0) {
        toast.warning(
          `批量提交部分完成（成功 ${succeeded} / 失败 ${failed}）`,
          hitInsufficientCredits
            ? '部分镜头因积分或额度不足未提交，请点击右上角「兑换码」补充积分'
            : '请检查可用积分或额度是否充足，已成功项已进入队列',
        );
        const nextTab = autoAddToScene ? 'scenebuilder' : 'feed';
        setActiveTab(nextTab);
        setComposerCollapsed(nextTab === 'scenebuilder');
      } else {
        toast.error(
          hitInsufficientCredits ? '当前可用积分或套餐额度不足' : '批量提交分镜失败',
          hitInsufficientCredits
            ? '请点击右上角「兑换码」核销兑换码补充积分后重试'
            : '请检查账户可用积分或套餐额度后重试',
        );
      }
    },
    [
      imageModels,
      loadWorkspace,
      refreshAuth,
      resetAdaptivePolling,
      resolveShotIngredients,
      toast,
      triggerRedeemHighlight,
      videoModels,
      workspace?.project.aspect_ratio,
      workspace?.project.id,
    ],
  );

  // Quick Asset Picker modal assignment handler
  const handlePickAssetFromModal = useCallback(
    (asset: FlowAsset) => {
      if (!assetPickerTarget) return;
      if (assetPickerTarget === 'start') {
        handleSetStartFrame(asset);
      } else if (assetPickerTarget === 'end') {
        handleSetEndFrame(asset);
      } else {
        handleAddIngredientSlot(asset);
      }
      setAssetPickerTarget(null);
    },
    [assetPickerTarget, handleAddIngredientSlot, handleSetEndFrame, handleSetStartFrame],
  );

  const handleChangeTab = useCallback((nextTab: FlowStudioTab) => {
    setActiveTab(nextTab);
    if (nextTab === 'scenebuilder' || nextTab === 'assets') {
      setComposerCollapsed(true);
    } else if (nextTab === 'feed') {
      setComposerCollapsed(false);
    }
  }, []);

  const showFloatingComposer =
    Boolean(workspace) &&
    (activeTab === 'feed' || activeTab === 'scenebuilder' || activeTab === 'assets');

  const bottomContentPadding = showFloatingComposer
    ? composerCollapsed
      ? 'pb-20'
      : 'pb-32 sm:pb-28'
    : 'pb-12';

  return (
    <div className="min-h-screen flow-aurora-canvas text-[#0B1220] flex">
      {/* Slim Collapsible Google Flow Left Sidebar (Desktop lg+) */}
      <FlowSidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebarCollapsed}
        project={workspace?.project ?? null}
        projectsCount={projects.length}
        activeTab={activeTab}
        onChangeTab={handleChangeTab}
        onRenameProject={(nextTitle) =>
          workspace ? handleRenameProject(workspace.project.id, nextTitle) : Promise.resolve()
        }
        onToggleProjectsDrawer={() => setProjectsDrawerOpen((v) => !v)}
        onOpenRedeemModal={() => {
          setRedeemHighlightActive(false);
          setRedeemModalOpen(true);
        }}
        onQuickUploadAsset={() => handleChangeTab('assets')}
        jobsCount={workspace?.jobs.length ?? 0}
        assetsCount={workspace?.assets.length ?? 0}
        clipsCount={workspace?.clips.length ?? 0}
        org={org}
      />

      {/* Right Main Canvas Column */}
      <div className="min-w-0 flex-1 flex flex-col min-h-screen">
        {/* Minimal Floating Studio Top Bar */}
        <FlowTopBar
          project={workspace?.project ?? null}
          projectsCount={projects.length}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={handleToggleSidebarCollapsed}
          activeTab={activeTab}
          onChangeTab={handleChangeTab}
          onRenameProject={(nextTitle) =>
            workspace ? handleRenameProject(workspace.project.id, nextTitle) : Promise.resolve()
          }
          onToggleProjectsDrawer={() => setProjectsDrawerOpen((v) => !v)}
          onOpenRedeemModal={() => {
            setRedeemHighlightActive(false);
            setRedeemModalOpen(true);
          }}
          onCreateQuickProject={() => setProjectsDrawerOpen(true)}
          jobsCount={workspace?.jobs.length ?? 0}
          clipsCount={workspace?.clips.length ?? 0}
          assetsCount={workspace?.assets.length ?? 0}
          hasActiveTasks={hasActiveTasks}
          org={org}
          feedSearchQuery={feedSearchQuery}
          onChangeFeedSearchQuery={setFeedSearchQuery}
          feedFilterTab={feedFilterTab}
          onChangeFeedFilterTab={setFeedFilterTab}
          feedDensity={feedDensity}
          onChangeFeedDensity={setFeedDensity}
        />

      {/* Highlighted Top-Right Redeem Callout on Insufficient Credits (402) */}
      {redeemHighlightActive && !redeemModalOpen && (
        <div
          role="status"
          aria-live="polite"
          className="fixed top-[64px] right-3 sm:right-6 z-40 w-[min(92vw,340px)] rounded-2xl border-2 border-[#2563EB] bg-white/98 p-3.5 shadow-modal backdrop-blur-xl"
        >
          <div
            aria-hidden="true"
            className="absolute -top-2 right-24 sm:right-28 h-3.5 w-3.5 rotate-45 border-l-2 border-t-2 border-[#2563EB] bg-white"
          />
          <div className="flex items-start gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
              <Gift className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-[#0B1220]">可用积分或额度不足</p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                    点击右上角积分或下方按钮核销兑换码，积分秒级入账即可继续创作
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setRedeemHighlightActive(false)}
                  aria-label="关闭积分提示"
                  className="rounded-lg p-1 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setRedeemHighlightActive(false);
                  setRedeemModalOpen(true);
                }}
                className="pf-btn-blue w-full py-1.5 text-xs"
              >
                <Gift className="h-3.5 w-3.5" />
                立即输入兑换码补充积分
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Workspace Area */}
      <main
        className={`flex-1 w-full max-w-[1520px] mx-auto px-3 sm:px-6 pt-3 ${bottomContentPadding}`}
      >
        {loadingWorkspace && !workspace ? (
          <div className="flex flex-col items-center justify-center py-28 gap-4 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[#C7D2FE] bg-white shadow-panel">
              <Loader2 className="h-6 w-6 animate-spin text-[#2563EB]" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-bold text-[#0B1220]">正在进入 Flow 创作工作室...</p>
              <p className="text-xs text-slate-500">
                正在同步项目作品流、分镜时间轴与一致性素材库
              </p>
            </div>
          </div>
        ) : workspaceError && !workspace ? (
          <div className="mx-auto max-w-md py-24">
            <div className="pf-panel p-7 text-center space-y-4">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-rose-200 bg-rose-50 text-rose-600">
                <AlertCircle className="h-6 w-6" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-bold text-[#0B1220]">暂时无法加载当前项目</h2>
                <p className="text-xs text-slate-500 leading-relaxed">{workspaceError}</p>
              </div>
              <div className="flex items-center justify-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    if (projectId) {
                      void loadWorkspace(projectId, { silent: false });
                    } else {
                      navigate('/studio', { replace: true });
                    }
                  }}
                  className="pf-btn-primary px-5 py-2 text-xs"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重新加载
                </button>
                <button
                  type="button"
                  onClick={() => setProjectsDrawerOpen(true)}
                  className="pf-btn-secondary px-4 py-2 text-xs"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  切换其他项目
                </button>
              </div>
            </div>
          </div>
        ) : workspace ? (
          <>
            {activeTab === 'feed' && (
              <FlowFeedView
                jobs={workspace.jobs}
                clips={workspace.clips}
                loading={loadingWorkspace}
                filterTab={feedFilterTab}
                onChangeFilterTab={setFeedFilterTab}
                searchQuery={feedSearchQuery}
                onChangeSearchQuery={setFeedSearchQuery}
                density={feedDensity}
                onChangeDensity={setFeedDensity}
                onToggleFavorite={handleToggleFavorite}
                onDeleteJob={handleDeleteJob}
                onAddToScene={(job, outputIndex) => handleAddJobToScene(job, outputIndex)}
                onSaveAsAsset={handleFeedSaveAsAsset}
                onUseAsFrame={handleUseJobAsFrame}
                onExtractLastFrame={(job, modeAction) =>
                  handleExtractLastFrame(job, modeAction)
                }
                onJumpTo={handleJumpToFromJob}
                onReusePrompt={handleReusePrompt}
                onQuickStartPrompt={handleQuickStartPrompt}
                onAssetCreated={() => loadWorkspace(workspace.project.id, { silent: true }).then(() => undefined)}
              />
            )}

            {activeTab === 'scenebuilder' && (
              <FlowScenebuilder
                project={workspace.project}
                clips={workspace.clips}
                jobs={workspace.jobs}
                exports={workspace.exports}
                ffmpegAvailable={workspace.ffmpegAvailable}
                onAddClip={handleAddJobToScene}
                onUpdateClip={handleUpdateClip}
                onReorderClips={handleReorderClips}
                onDeleteClip={handleDeleteClip}
                onExtendClip={handleExtendClip}
                onJumpToAfterClip={handleJumpToFromClip}
                onStartExport={handleStartExport}
              />
            )}

            {activeTab === 'assets' && (
              <FlowAssetsLibrary
                projectId={workspace.project.id}
                assets={workspace.assets}
                uploading={uploadingAssets}
                onUploadFiles={handleUploadAssetFiles}
                onUpdateAsset={handleUpdateAsset}
                onDeleteAsset={handleDeleteAsset}
                onAssignStartFrame={handleSetStartFrame}
                onAssignEndFrame={handleSetEndFrame}
                onAddIngredient={handleAddIngredientSlot}
              />
            )}

            {activeTab === 'storyboard' && (
              <FlowStoryboardAgent
                project={workspace.project}
                assets={workspace.assets}
                onApplyShotToComposer={handleApplyShotToComposer}
                onQuickGenerateShot={handleQuickGenerateShot}
                onBatchGenerateStoryboard={handleBatchGenerateStoryboard}
                generatingShotIndex={generatingShotIndex}
              />
            )}
          </>
        ) : null}
      </main>
      </div>

      {/* Bottom Centered Floating Flow Composer Bar (Feed / Scenebuilder / Assets) */}
      {showFloatingComposer && workspace && (
        <div ref={composerDockRef}>
          <FlowComposerBar
            draft={composerDraft}
            onChange={handleDraftChange}
            onSubmit={handleSubmitGenerate}
            submitting={submittingGenerate}
            collapsed={composerCollapsed}
            onToggleCollapse={() => setComposerCollapsed((v) => !v)}
            imageModels={imageModels}
            videoModels={videoModels}
            projectAssets={workspace.assets}
            onUploadQuickAsset={handleUploadQuickAsset}
            onOpenAssetPicker={(target) => setAssetPickerTarget(target)}
            onClearContextBanner={handleClearContextBanner}
            estimatedCostText={estimatedCostText}
            leftOffsetClass={sidebarCollapsed ? 'left-0' : 'left-0 lg:left-[220px]'}
          />
        </div>
      )}

      {/* Left Slide-Over Projects Switcher Drawer */}
      <FlowProjectsDrawer
        open={projectsDrawerOpen}
        onClose={() => setProjectsDrawerOpen(false)}
        projects={projects}
        currentProjectId={workspace?.project.id ?? projectId ?? null}
        loading={loadingProjects}
        onSelectProject={handleSelectProject}
        onCreateProject={handleCreateProject}
        onRenameProject={handleRenameProject}
        onDuplicateProject={handleDuplicateProject}
        onDeleteProject={handleDeleteProject}
      />

      {/* Quick Asset Picker Modal (when triggered from Composer slots) */}
      <Modal
        open={assetPickerTarget !== null}
        onClose={() => setAssetPickerTarget(null)}
        title={
          assetPickerTarget === 'start'
            ? '从项目素材库选择首帧'
            : assetPickerTarget === 'end'
              ? '从项目素材库选择尾帧'
              : '从项目素材库添加一致性素材 (@)'
        }
        subtitle="点击任意素材卡片即可装入底部工作栏，支持角色、商品、风格与提取尾帧"
        maxWidthClass="max-w-2xl"
      >
        {!workspace || workspace.assets.length === 0 ? (
          <div className="py-10 text-center space-y-3">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-200 bg-[#F8F9FB] text-slate-400">
              <Layers className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-bold text-[#0B1220]">当前项目素材库为空</p>
              <p className="text-xs text-slate-500">
                可前往「素材库」拖拽上传参考图，或在成片流中将生成的图片一键存为素材
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setAssetPickerTarget(null);
                handleChangeTab('assets');
              }}
              className="pf-btn-primary px-5 py-2 text-xs"
            >
              <Sparkles className="h-3.5 w-3.5" />
              前往上传素材
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {workspace.assets.map((asset) => {
              const catMeta = getFlowAssetCategoryMeta(asset.category);
              const isSelected =
                (assetPickerTarget === 'start' &&
                  composerDraft.startFrameAsset?.id === asset.id) ||
                (assetPickerTarget === 'end' &&
                  composerDraft.endFrameAsset?.id === asset.id) ||
                (assetPickerTarget === 'ingredient' &&
                  composerDraft.ingredientAssets.some((a) => a.id === asset.id));

              return (
                <button
                  key={asset.id}
                  type="button"
                  onClick={() => handlePickAssetFromModal(asset)}
                  className={`group overflow-hidden rounded-2xl border text-left transition-all ${
                    isSelected
                      ? 'border-[#2563EB] bg-[#EEF2FF]/60 ring-2 ring-[#2563EB]/20'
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
                    <span
                      className={`absolute top-2 left-2 rounded-full border px-2 py-0.5 text-[10px] font-semibold backdrop-blur-md ${catMeta.badgeClass}`}
                    >
                      {catMeta.shortLabel}
                    </span>
                    {isSelected && (
                      <span className="absolute top-2 right-2 flex h-6 w-6 items-center justify-center rounded-full bg-[#2563EB] text-white shadow-soft">
                        <Check className="h-3.5 w-3.5" />
                      </span>
                    )}
                  </div>
                  <div className="p-2.5">
                    <div className="truncate text-xs font-bold text-[#0B1220]">
                      @{asset.name}
                    </div>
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
        )}
      </Modal>

      {/* Pure Activation-Code Redemption & Partner Shop Modal */}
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

export default FlowStudioPage;
