import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Calculator,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Cpu,
  Eye,
  EyeOff,
  Film,
  Image as ImageIcon,
  Images,
  KeyRound,
  Layers,
  LayoutList,
  Loader2,
  Play,
  RefreshCw,
  Repeat,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Webhook,
  X,
} from 'lucide-react';
import {
  API_ERROR_CODES,
  buildApiEndpoints,
  CODE_LANGS,
  DOC_SECTIONS,
  isValidLiveApiKeyFormat,
  WEBHOOK_VERIFY_SNIPPETS,
  type CodeLang,
  type EndpointDoc,
  type EndpointId,
  type WebhookLang,
} from '@/components/docs/apiDocsData';
import { PublicFooter, PublicNavbar } from '@/components/layout/PublicNavbar';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/context/ToastContext';
import {
  findModelByParam,
  formatSyncTimeLabel,
  inferUnitTypeFromModelHint,
  useLiveModels,
  type ModelCatalogDiff,
} from '@/hooks/useLiveModels';
import {
  formatCredits,
  formatUnitCredits,
  getModelResolutions,
  getModelUnitLabel,
  getModelUnitPriceCents,
  isPerVideoModel,
  isVideoResolutionPrice,
} from '@/lib/format';
import type { ModelItem } from '@/types/api';

type ModelCategoryFilter = 'all' | 'image' | 'video';
type EndpointViewMode = 'single' | 'all';

interface LiveTestResult {
  endpointPath: string;
  endpointLabel: string;
  status: number;
  ok: boolean;
  latencyMs: number;
  bodyText: string;
  testedAt: string;
}

export function ApiDocsPage() {
  const [searchParams] = useSearchParams();
  const modelQueryParam = (searchParams.get('model') || '').trim();
  const toast = useToast();

  // Strictly in-memory API Key (cleared on reload/unmount; never persisted to browser storage or URL)
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);

  // Live safe read-only tester state
  const [testingAction, setTestingAction] = useState<'models' | 'balance' | null>(null);
  const [testResult, setTestResult] = useState<LiveTestResult | null>(null);
  const [testResultExpanded, setTestResultExpanded] = useState(true);

  // Catalog filter & model selection state
  const [modelCategory, setModelCategory] = useState<ModelCategoryFilter>('all');
  const [modelSearch, setModelSearch] = useState('');
  const [selectedImageModelId, setSelectedImageModelId] = useState('');
  const [selectedVideoModelId, setSelectedVideoModelId] = useState('');
  const [activeHighlightedId, setActiveHighlightedId] = useState('');
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);

  // Endpoint explorer state
  const [activeEndpointId, setActiveEndpointId] = useState<EndpointId>('images-generations');
  const [endpointViewMode, setEndpointViewMode] = useState<EndpointViewMode>('single');
  const [codeLang, setCodeLang] = useState<CodeLang>('curl');
  const [webhookLang, setWebhookLang] = useState<WebhookLang>('node');

  // Active TOC section tracking
  const [activeSection, setActiveSection] = useState<string>('quickstart');

  const selectedImgRef = useRef(selectedImageModelId);
  const selectedVidRef = useRef(selectedVideoModelId);
  const activeHighlightRef = useRef(activeHighlightedId);
  const appliedParamRef = useRef<string | null>(null);

  selectedImgRef.current = selectedImageModelId;
  selectedVidRef.current = selectedVideoModelId;
  activeHighlightRef.current = activeHighlightedId;

  const handleCatalogChange = useCallback(
    (diff: ModelCatalogDiff, nextModels: ModelItem[]) => {
      const nextImgs = nextModels.filter((m) => m.unit_type === 'image');
      const nextVids = nextModels.filter((m) => m.unit_type === 'video');

      if (selectedImgRef.current && !nextImgs.some((m) => m.id === selectedImgRef.current)) {
        setSelectedImageModelId(nextImgs[0]?.id ?? '');
      }
      if (selectedVidRef.current && !nextVids.some((m) => m.id === selectedVidRef.current)) {
        setSelectedVideoModelId(nextVids[0]?.id ?? '');
      }
      if (
        activeHighlightRef.current &&
        !nextModels.some((m) => m.id === activeHighlightRef.current)
      ) {
        const fallback = nextModels[0];
        setActiveHighlightedId(fallback?.id ?? '');
        if (fallback) {
          setFallbackNotice(
            `原查看模型 ${activeHighlightRef.current} 已随上游下架，示例代码已自动切换至 ${fallback.id}`,
          );
        }
      }

      toast.info('API 模型目录已自动同步更新', diff.summary);
    },
    [toast],
  );

  const {
    models,
    imageModels,
    videoModels,
    loading: loadingModels,
    syncing: syncingModels,
    lastSyncedAt,
    justUpdated,
    refresh: refreshModels,
  } = useLiveModels({
    intervalMs: 30_000,
    onCatalogChange: handleCatalogChange,
  });

  // Resolve URL ?model= parameter (or default live models) cleanly with graceful fallback
  useEffect(() => {
    if (loadingModels || models.length === 0) return;
    const paramKey = modelQueryParam.toLowerCase() || '__default__';
    if (appliedParamRef.current === paramKey) return;
    appliedParamRef.current = paramKey;

    if (imageModels[0]) setSelectedImageModelId((prev) => prev || imageModels[0].id);
    if (videoModels[0]) setSelectedVideoModelId((prev) => prev || videoModels[0].id);

    if (modelQueryParam) {
      const matched = findModelByParam(models, modelQueryParam);
      if (matched) {
        setFallbackNotice(null);
        setActiveHighlightedId(matched.id);
        if (matched.unit_type === 'image') {
          setSelectedImageModelId(matched.id);
          setActiveEndpointId('images-generations');
        } else {
          setSelectedVideoModelId(matched.id);
          setActiveEndpointId('videos-generations');
        }
      } else {
        const hintUnit = inferUnitTypeFromModelHint(modelQueryParam);
        const fallback =
          (hintUnit === 'video'
            ? videoModels[0]
            : hintUnit === 'image'
              ? imageModels[0]
              : undefined) || models[0];
        if (fallback) {
          setActiveHighlightedId(fallback.id);
          if (fallback.unit_type === 'image') {
            setSelectedImageModelId(fallback.id);
            setActiveEndpointId('images-generations');
          } else {
            setSelectedVideoModelId(fallback.id);
            setActiveEndpointId('videos-generations');
          }
          setFallbackNotice(
            `指定模型 ${modelQueryParam} 当前未在售，已自动回落至在售模型 ${fallback.name} (${fallback.id})`,
          );
        }
      }
    } else {
      setFallbackNotice(null);
      setActiveHighlightedId('');
    }
  }, [loadingModels, models, imageModels, videoModels, modelQueryParam]);

  // IntersectionObserver for left sticky TOC highlighting
  useEffect(() => {
    if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') return;
    const ids = DOC_SECTIONS.map((s) => s.id);
    const elements = ids
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]?.target.id) {
          setActiveSection(visible[0].target.id);
        }
      },
      { rootMargin: '-96px 0px -60% 0px', threshold: 0 },
    );

    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleManualRefresh = async () => {
    const res = await refreshModels();
    if (!res.ok) {
      toast.error('刷新模型目录失败', '请稍后重试');
    } else if (!res.changed) {
      toast.info('已是最新 API 模型目录', `当前在售 ${res.models.length} 款模型`);
    }
  };

  const selectedImageModel = useMemo(
    () => imageModels.find((m) => m.id === selectedImageModelId) ?? imageModels[0] ?? null,
    [imageModels, selectedImageModelId],
  );
  const selectedVideoModel = useMemo(
    () => videoModels.find((m) => m.id === selectedVideoModelId) ?? videoModels[0] ?? null,
    [videoModels, selectedVideoModelId],
  );

  const apiOrigin = useMemo(() => {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin;
    }
    return 'https://your-domain.example.com';
  }, []);

  const hasLiveKey = useMemo(() => isValidLiveApiKeyFormat(apiKeyInput), [apiKeyInput]);
  const keyFormatInvalid = apiKeyInput.trim().length > 0 && !hasLiveKey;

  const endpoints = useMemo(
    () =>
      buildApiEndpoints({
        origin: apiOrigin,
        apiKey: apiKeyInput,
        imageModel: selectedImageModel,
        videoModel: selectedVideoModel,
      }),
    [apiOrigin, apiKeyInput, selectedImageModel, selectedVideoModel],
  );

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return models.filter((m) => {
      if (modelCategory !== 'all' && m.unit_type !== modelCategory) return false;
      if (!q) return true;
      const inName = m.name.toLowerCase().includes(q);
      const inId = m.id.toLowerCase().includes(q);
      const inAliases = (m.api_aliases ?? []).some((a) => a.toLowerCase().includes(q));
      return inName || inId || inAliases;
    });
  }, [models, modelCategory, modelSearch]);

  const handleApplyModelToCode = (m: ModelItem) => {
    setFallbackNotice(null);
    setActiveHighlightedId(m.id);
    const targetEndpoint: EndpointId =
      m.unit_type === 'image'
        ? activeEndpointId === 'images-edits'
          ? 'images-edits'
          : 'images-generations'
        : 'videos-generations';
    if (m.unit_type === 'image') {
      setSelectedImageModelId(m.id);
    } else {
      setSelectedVideoModelId(m.id);
    }
    setActiveEndpointId(targetEndpoint);
    setActiveSection('endpoints');

    window.requestAnimationFrame(() => {
      const targetId = endpointViewMode === 'all' ? `ep-${targetEndpoint}` : 'endpoints';
      document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const handleJumpToEndpoint = (id: EndpointId) => {
    setActiveEndpointId(id);
    setActiveSection('endpoints');
    window.requestAnimationFrame(() => {
      const targetId = endpointViewMode === 'all' ? `ep-${id}` : 'endpoints';
      document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const handleRunReadOnlyTest = async (kind: 'models' | 'balance') => {
    const trimmedKey = apiKeyInput.trim();
    if (!isValidLiveApiKeyFormat(trimmedKey)) {
      toast.warning('请先粘贴有效的 API Key', '密钥格式需以 pf_live_ 开头');
      return;
    }

    const endpointPath = kind === 'models' ? '/api/v1/models' : '/api/v1/account/balance';
    const endpointLabel =
      kind === 'models' ? 'GET /api/v1/models' : 'GET /api/v1/account/balance';

    setTestingAction(kind);
    const start = performance.now();
    try {
      const res = await fetch(`${apiOrigin}${endpointPath}`, {
        method: 'GET',
        credentials: 'omit',
        headers: {
          Authorization: `Bearer ${trimmedKey}`,
          Accept: 'application/json',
        },
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - start));
      const rawText = await res.text();
      let prettyText = rawText;
      try {
        prettyText = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        // Keep raw text when response is not JSON
      }
      setTestResult({
        endpointPath,
        endpointLabel,
        status: res.status,
        ok: res.ok,
        latencyMs,
        bodyText: prettyText,
        testedAt: formatSyncTimeLabel(new Date()),
      });
      setTestResultExpanded(true);
      if (res.ok) {
        toast.success(`${endpointLabel} 连通成功`, `HTTP ${res.status} · ${latencyMs} ms`);
      } else {
        toast.warning(`${endpointLabel} 返回 HTTP ${res.status}`, '请展开下方 JSON 查看详细错误码');
      }
    } catch (err) {
      const latencyMs = Math.max(1, Math.round(performance.now() - start));
      const message = err instanceof Error ? err.message : '网络请求异常';
      setTestResult({
        endpointPath,
        endpointLabel,
        status: 0,
        ok: false,
        latencyMs,
        bodyText: JSON.stringify({ error: { code: 'NETWORK_ERROR', message } }, null, 2),
        testedAt: formatSyncTimeLabel(new Date()),
      });
      setTestResultExpanded(true);
      toast.error('联调请求发送失败', message);
    } finally {
      setTestingAction(null);
    }
  };

  const visibleEndpoints = useMemo(
    () =>
      endpointViewMode === 'all'
        ? endpoints
        : endpoints.filter((ep) => ep.id === activeEndpointId),
    [endpoints, endpointViewMode, activeEndpointId],
  );

  const activeWebhookSnippet = WEBHOOK_VERIFY_SNIPPETS[webhookLang];

  return (
    <div className="min-h-screen bg-[#F8F9FB] text-[#0B1220]">
      <PublicNavbar />

      {/* Mobile Compact Jump Bar */}
      <div className="lg:hidden sticky top-16 z-30 border-b border-slate-900/[0.08] bg-white/95 backdrop-blur-md">
        <div className="mx-auto max-w-7xl px-4 py-2 flex items-center gap-1.5 overflow-x-auto flow-scrollbar-thin">
          {DOC_SECTIONS.map((sec) => {
            const isActive = activeSection === sec.id;
            return (
              <a
                key={sec.id}
                href={`#${sec.id}`}
                onClick={() => setActiveSection(sec.id)}
                className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                  isActive
                    ? 'bg-[#EEF2FF] text-[#1D4ED8] border border-[#C7D2FE]'
                    : 'bg-[#F1F4F8] text-slate-600 border border-transparent hover:text-[#0B1220]'
                }`}
              >
                {sec.shortLabel}
              </a>
            );
          })}
        </div>
      </div>

      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-7 lg:grid-cols-12">
          {/* Desktop Left Sticky TOC */}
          <aside className="hidden lg:block lg:col-span-3">
            <div className="sticky top-24 pf-panel p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-bold text-[#0B1220]">
                  <BookOpen className="h-4 w-4 text-[#2563EB]" />
                  <span>API 开发者文档</span>
                </div>
                <span className="rounded-md bg-[#EEF2FF] border border-[#C7D2FE] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#1D4ED8]">
                  v1
                </span>
              </div>

              <nav className="space-y-1 text-xs font-medium" aria-label="文档目录">
                {DOC_SECTIONS.map((item) => {
                  const isActive = activeSection === item.id;
                  return (
                    <a
                      key={item.id}
                      href={`#${item.id}`}
                      onClick={() => setActiveSection(item.id)}
                      className={`flex items-center justify-between rounded-xl px-3 py-2 transition-colors ${
                        isActive
                          ? 'bg-[#EEF2FF] text-[#1D4ED8] font-semibold'
                          : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                      }`}
                    >
                      <span>{item.label}</span>
                      {isActive && <span className="h-1.5 w-1.5 rounded-full bg-[#2563EB]" />}
                    </a>
                  );
                })}
              </nav>

              {/* Quick Endpoint Shortcuts */}
              <div className="pt-3 border-t border-slate-200/80 space-y-1.5">
                <div className="px-1 text-[11px] font-semibold text-slate-400">核心接口直达</div>
                <div className="space-y-1">
                  {endpoints.map((ep) => {
                    const isSelected = activeEndpointId === ep.id;
                    return (
                      <button
                        key={ep.id}
                        type="button"
                        onClick={() => handleJumpToEndpoint(ep.id)}
                        className={`w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] transition-colors ${
                          isSelected
                            ? 'bg-[#EEF2FF]/80 text-[#1D4ED8] font-semibold'
                            : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                        }`}
                      >
                        <span
                          className={`shrink-0 rounded px-1 py-0.5 font-mono text-[9px] font-bold ${
                            ep.method === 'POST'
                              ? 'bg-[#EEF2FF] text-[#1D4ED8]'
                              : 'bg-emerald-50 text-emerald-700'
                          }`}
                        >
                          {ep.method}
                        </span>
                        <span className="truncate">{ep.shortLabel}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Direct Action Links */}
              <div className="pt-3 border-t border-slate-200/80 space-y-2">
                <Link
                  to="/console/security?tab=keys"
                  className="pf-btn-primary w-full py-2.5 text-xs"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  管理 API Key
                </Link>
                <Link to="/studio" className="pf-btn-secondary w-full py-2 text-xs">
                  <Sparkles className="h-3.5 w-3.5 text-[#2563EB]" />
                  Flow 工作室
                </Link>
                <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                  <Link
                    to="/console/batch"
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200/90 bg-[#F8F9FB] px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 transition-colors hover:border-[#2563EB]/40 hover:bg-white hover:text-[#1D4ED8]"
                  >
                    <Layers className="h-3 w-3 text-[#2563EB]" />
                    批量生图
                  </Link>
                  <Link
                    to="/library"
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200/90 bg-[#F8F9FB] px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 transition-colors hover:border-[#2563EB]/40 hover:bg-white hover:text-[#1D4ED8]"
                  >
                    <Images className="h-3 w-3 text-[#2563EB]" />
                    作品库
                  </Link>
                </div>
              </div>
            </div>
          </aside>

          {/* Main Documentation Column */}
          <div className="lg:col-span-9 space-y-7">
            {/* TOP HERO + 3-STEP QUICK START + LIVE KEY INJECTOR & SAFE TESTER */}
            <section id="quickstart" className="pf-panel p-6 sm:p-7 pf-hero-glow scroll-mt-24 space-y-6">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="blue">Open API v1</Badge>
                  <Badge tone="cyan">Bearer Token</Badge>
                  <Badge tone="slate">
                    {models.length > 0
                      ? `${imageModels.length} 款生图 · ${videoModels.length} 款视频模型在售`
                      : '实时在售模型直连'}
                  </Badge>
                </div>

                <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[#0B1220]">
                  星映工坊 AstraFrame AI 开放 API 文档
                </h1>
                <p className="text-sm text-slate-600 leading-relaxed max-w-3xl">
                  1 分钟完成认证、选型与联调的标准化 RESTful 视觉生成接口——统一使用真实在售模型 ID 调用，按整数积分（<code className="font-mono text-xs text-[#1D4ED8]">credits</code> 与 <code className="font-mono text-xs text-[#1D4ED8]">*_cents</code> 1:1 等值）原子结算。
                </p>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <div className="inline-flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200/90 bg-white px-3.5 py-2 text-xs shadow-soft">
                    <span className="font-semibold text-slate-500">Base URL</span>
                    <code className="font-mono font-bold text-[#1D4ED8]">{apiOrigin}/api/v1</code>
                    <CopyButton text={`${apiOrigin}/api/v1`} size="xs" />
                  </div>
                  {activeHighlightedId && (
                    <div className="inline-flex items-center gap-1.5 rounded-2xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800">
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                      当前示例代码模型：
                      <code className="font-mono font-bold">{activeHighlightedId}</code>
                    </div>
                  )}
                </div>

                {fallbackNotice && (
                  <div className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-1.5 text-xs font-medium text-amber-800">
                    <AlertCircle className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                    <span>{fallbackNotice}</span>
                  </div>
                )}
              </div>

              {/* 3-Step Quick Start Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <Link
                  to="/console/security?tab=keys"
                  className="group rounded-2xl border border-slate-900/[0.08] bg-white/90 p-3.5 shadow-soft transition-all hover:border-[#2563EB]/40 hover:shadow-panel"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[#EEF2FF] font-mono text-xs font-bold text-[#1D4ED8]">
                      1
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-slate-400 transition-transform group-hover:translate-x-0.5 group-hover:text-[#2563EB]" />
                  </div>
                  <div className="mt-2 text-xs font-bold text-[#0B1220]">创建 API Key</div>
                  <p className="mt-0.5 text-[11px] text-slate-500 leading-relaxed">
                    前往安全中心生成 <code className="font-mono">pf_live_</code> 密钥并勾选最小权限 Scope
                  </p>
                </Link>

                <a
                  href="#models"
                  onClick={() => setActiveSection('models')}
                  className="group rounded-2xl border border-slate-900/[0.08] bg-white/90 p-3.5 shadow-soft transition-all hover:border-[#2563EB]/40 hover:shadow-panel"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[#EEF2FF] font-mono text-xs font-bold text-[#1D4ED8]">
                      2
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-slate-400 transition-transform group-hover:translate-x-0.5 group-hover:text-[#2563EB]" />
                  </div>
                  <div className="mt-2 text-xs font-bold text-[#0B1220]">选择模型 &amp; 复制代码</div>
                  <p className="mt-0.5 text-[11px] text-slate-500 leading-relaxed">
                    在下方模型表点击「套用到代码」，4 语言示例自动填入真实参数
                  </p>
                </a>

                <a
                  href="#endpoints"
                  onClick={() => setActiveSection('endpoints')}
                  className="group rounded-2xl border border-slate-900/[0.08] bg-white/90 p-3.5 shadow-soft transition-all hover:border-[#2563EB]/40 hover:shadow-panel"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-emerald-50 font-mono text-xs font-bold text-emerald-700">
                      3
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-slate-400 transition-transform group-hover:translate-x-0.5 group-hover:text-emerald-600" />
                  </div>
                  <div className="mt-2 text-xs font-bold text-[#0B1220]">发起调用（积分 1:1 精确结算）</div>
                  <p className="mt-0.5 text-[11px] text-slate-500 leading-relaxed">
                    优先抵扣适用定向算力包，异常失败全额自动退还
                  </p>
                </a>
              </div>

              {/* Live API Key Injector & Safe Read-Only Tester */}
              <div className="rounded-2xl border border-slate-900/[0.10] bg-white p-4 sm:p-5 shadow-soft space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-[#0B1220]">
                    <KeyRound className="h-4 w-4 text-[#2563EB]" />
                    <span>API Key 快速调试栏（零积分只读联调）</span>
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200/80 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700">
                    <ShieldCheck className="h-3 w-3" />
                    仅存页面内存，不落盘、不发第三方
                  </span>
                </div>

                <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2.5">
                  <div className="relative flex-1">
                    <input
                      type="text"
                      name="pf_docs_api_key_scratch"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder="粘贴您的 API Key（可选，自动替换下方全部示例代码）"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      data-lpignore="true"
                      data-1p-ignore="true"
                      data-form-type="other"
                      style={
                        showApiKey
                          ? undefined
                          : ({ WebkitTextSecurity: 'disc' } as CSSProperties)
                      }
                      aria-label="API Key 输入框"
                      className="pf-input font-mono text-xs pr-20 py-2.5"
                    />
                    <div className="absolute inset-y-0 right-2 flex items-center gap-1">
                      {apiKeyInput && (
                        <button
                          type="button"
                          onClick={() => {
                            setApiKeyInput('');
                            setTestResult(null);
                          }}
                          title="清空 API Key"
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setShowApiKey((v) => !v)}
                        title={showApiKey ? '隐藏密钥' : '显示密钥'}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors"
                      >
                        {showApiKey ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={!hasLiveKey || testingAction !== null}
                      onClick={() => void handleRunReadOnlyTest('models')}
                      title={
                        hasLiveKey
                          ? '只读调用 GET /api/v1/models 验证密钥连通性（0 积分消耗）'
                          : '请先粘贴以 pf_live_ 开头的有效 API Key'
                      }
                      className="inline-flex flex-1 sm:flex-initial items-center justify-center gap-1.5 rounded-xl bg-[#0B1220] px-3.5 py-2.5 text-xs font-semibold text-white transition-all hover:bg-[#1E293B] disabled:opacity-45 disabled:cursor-not-allowed shadow-soft whitespace-nowrap"
                    >
                      {testingAction === 'models' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5 text-sky-400" />
                      )}
                      测试连通 · 拉取模型
                    </button>

                    <button
                      type="button"
                      disabled={!hasLiveKey || testingAction !== null}
                      onClick={() => void handleRunReadOnlyTest('balance')}
                      title={
                        hasLiveKey
                          ? '只读调用 GET /api/v1/account/balance 查询积分与算力包（需 billing:read，0 积分消耗）'
                          : '请先粘贴以 pf_live_ 开头的有效 API Key'
                      }
                      className="inline-flex flex-1 sm:flex-initial items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.15] bg-white px-3.5 py-2.5 text-xs font-semibold text-[#0B1220] transition-all hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60 hover:text-[#1D4ED8] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                    >
                      {testingAction === 'balance' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#2563EB]" />
                      )}
                      查询账户积分
                    </button>
                  </div>
                </div>

                {/* Inline Key Status Hint */}
                {hasLiveKey && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-emerald-700">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <Check className="h-3.5 w-3.5" />
                      已实时注入下方所有 cURL / Python / Node.js / Go 示例代码，可直接复制运行或点击上方只读按钮验证。
                    </span>
                  </div>
                )}
                {keyFormatInvalid && (
                  <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-700">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    API Key 需以 <code className="font-mono font-bold">pf_live_</code> 开头才能发起在线联调。
                  </div>
                )}

                {/* Collapsible Live Test Result */}
                {testResult && (
                  <div className="rounded-2xl border border-slate-800 bg-[#0F172A] overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#1E293B] px-3.5 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center rounded-md px-2 py-0.5 font-mono text-[11px] font-bold ${
                            testResult.ok
                              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                              : 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                          }`}
                        >
                          {testResult.status > 0 ? `HTTP ${testResult.status}` : 'NETWORK ERR'}
                        </span>
                        <code className="font-mono text-slate-200">{testResult.endpointLabel}</code>
                        <span className="pf-num rounded-md bg-slate-800 px-2 py-0.5 text-[11px] text-sky-300">
                          {testResult.latencyMs} ms
                        </span>
                        <span className="text-[11px] text-slate-400">
                          {testResult.testedAt}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <CopyButton text={testResult.bodyText} size="xs" variant="dark" />
                        <button
                          type="button"
                          onClick={() => setTestResultExpanded((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/90 px-2 py-1 text-xs text-slate-200 hover:border-slate-500 hover:text-white transition-colors"
                        >
                          {testResultExpanded ? (
                            <>
                              <ChevronUp className="h-3.5 w-3.5" />
                              收起
                            </>
                          ) : (
                            <>
                              <ChevronDown className="h-3.5 w-3.5" />
                              展开
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                    {testResultExpanded && (
                      <pre className="max-h-72 overflow-auto p-4 font-mono text-xs leading-5 text-emerald-300 flow-scrollbar-thin">
                        <code>{testResult.bodyText}</code>
                      </pre>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* SECTION 1: LIVE MODELS & CREDITS QUICK LOOKUP */}
            <section id="models" className="pf-panel p-6 space-y-5 scroll-mt-24">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 text-lg font-bold text-[#0B1220]">
                    <Cpu className="h-5 w-5 text-[#2563EB]" />
                    <h2>1. 实时在售模型与积分速查</h2>
                  </div>
                  <p className="text-xs sm:text-sm text-slate-500 mt-1">
                    与 <code className="font-mono text-xs text-[#1D4ED8]">GET /api/v1/models</code> 实时同步；点击「套用到代码」自动切换对应接口选项卡并定位。
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 self-start shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleManualRefresh()}
                    disabled={syncingModels}
                    title={
                      lastSyncedAt
                        ? `最近同步：${formatSyncTimeLabel(lastSyncedAt)}（每 30 秒静默同步）`
                        : '点击立即拉取最新在售模型'
                    }
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-all disabled:opacity-60 ${
                      justUpdated
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                        : 'border-slate-200 bg-white text-slate-700 hover:border-[#2563EB]/40 hover:text-[#1D4ED8]'
                    }`}
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    <span>{justUpdated ? '目录已更新' : '实时同步'}</span>
                    <RefreshCw
                      className={`h-3 w-3 text-[#2563EB] ${syncingModels ? 'animate-spin' : ''}`}
                    />
                  </button>
                </div>
              </div>

              {/* Filter Pills + Search Input */}
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: 'all', label: `全部 (${models.length})` },
                      { id: 'image', label: `生图模型 (${imageModels.length})` },
                      { id: 'video', label: `视频模型 (${videoModels.length})` },
                    ] as Array<{ id: ModelCategoryFilter; label: string }>
                  ).map((pill) => {
                    const active = modelCategory === pill.id;
                    return (
                      <button
                        key={pill.id}
                        type="button"
                        onClick={() => setModelCategory(pill.id)}
                        className={active ? 'flow-pill-active' : 'flow-pill'}
                      >
                        {pill.id === 'image' && <ImageIcon className="h-3.5 w-3.5" />}
                        {pill.id === 'video' && <Film className="h-3.5 w-3.5" />}
                        <span>{pill.label}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="relative w-full sm:w-64">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="search"
                    name="pf_docs_model_filter"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder="搜索模型名称 / ID / 别名..."
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    data-lpignore="true"
                    data-1p-ignore="true"
                    data-form-type="other"
                    aria-label="筛选在售模型"
                    className="pf-input py-1.5 pl-8 pr-8 text-xs rounded-full"
                  />
                  {modelSearch && (
                    <button
                      type="button"
                      onClick={() => setModelSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Unified Responsive Models Table */}
              {loadingModels ? (
                <div className="space-y-3">
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                </div>
              ) : (
                <div className="rounded-2xl border border-slate-200/90 overflow-hidden bg-white">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                        <tr>
                          <th className="px-4 py-3 font-semibold">模型名称与计费方式</th>
                          <th className="px-4 py-3 font-semibold">API model 参数</th>
                          <th className="px-4 py-3 font-semibold">支持分辨率与积分矩阵</th>
                          <th className="px-4 py-3 font-semibold text-right">快速接入</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {filteredModels.length === 0 ? (
                          <tr>
                            <td
                              colSpan={4}
                              className="px-4 py-8 text-center text-xs text-slate-500"
                            >
                              {models.length === 0
                                ? '当前暂无在售模型，上游渠道同步上线后将自动呈现。'
                                : '未找到匹配的在售模型，请尝试更换筛选条件。'}
                            </td>
                          </tr>
                        ) : (
                          filteredModels.map((m) => {
                            const isImage = m.unit_type === 'image';
                            const isApplied = isImage
                              ? selectedImageModel?.id === m.id
                              : selectedVideoModel?.id === m.id;
                            const resList = getModelResolutions(m);
                            const unitLabel = getModelUnitLabel(m);
                            const isPerVideo = isPerVideoModel(m);
                            const maxResLabel = resList[resList.length - 1];
                            const billingBadgeLabel = isImage
                              ? '按张'
                              : isPerVideo
                                ? '按条固定'
                                : '按秒';

                            return (
                              <tr
                                key={m.id}
                                className={
                                  isApplied
                                    ? isImage
                                      ? 'bg-[#EEF2FF]/55'
                                      : 'bg-sky-50/60'
                                    : 'hover:bg-[#F8F9FB]'
                                }
                              >
                                <td className="px-4 py-3.5 align-top">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span
                                      className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md ${
                                        isImage
                                          ? 'bg-[#EEF2FF] text-[#2563EB]'
                                          : 'bg-sky-50 text-sky-600'
                                      }`}
                                      title={isImage ? '生图模型' : '视频模型'}
                                    >
                                      {isImage ? (
                                        <ImageIcon className="h-3 w-3" />
                                      ) : (
                                        <Film className="h-3 w-3" />
                                      )}
                                    </span>
                                    <span className="font-bold text-[#0B1220]">{m.name}</span>
                                    <Badge tone={isImage ? 'blue' : isPerVideo ? 'cyan' : 'emerald'}>
                                      {billingBadgeLabel}
                                    </Badge>
                                    {!isImage && !resList.includes('4K') && maxResLabel && (
                                      <Badge tone="slate">最高 {maxResLabel}</Badge>
                                    )}
                                    {m.badge && <Badge tone="slate">{m.badge}</Badge>}
                                  </div>
                                </td>

                                <td className="px-4 py-3.5 align-top whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1.5">
                                    <code
                                      className={`font-mono font-bold px-2 py-0.5 rounded-lg border bg-white ${
                                        isImage
                                          ? 'text-[#1D4ED8] border-[#C7D2FE]'
                                          : 'text-sky-800 border-sky-200'
                                      }`}
                                    >
                                      {m.id}
                                    </code>
                                    <CopyButton text={m.id} label="复制" size="xs" />
                                  </div>
                                </td>

                                <td className="px-4 py-3.5 align-top">
                                  <div className="flex flex-wrap gap-1.5">
                                    {resList.map((res) => {
                                      if (isImage) {
                                        return (
                                          <span
                                            key={res}
                                            className="pf-num inline-flex items-center rounded-lg border border-slate-200/80 bg-[#F8F9FB] px-2 py-0.5 text-[11px] font-medium text-slate-700"
                                          >
                                            <strong className="text-[#0B1220] mr-1">{res}</strong>
                                            {formatCredits(getModelUnitPriceCents(m, res, true))}/
                                            {unitLabel}
                                          </span>
                                        );
                                      }
                                      const raw = m.pricing_matrix?.[res];
                                      const audioCents = isVideoResolutionPrice(raw)
                                        ? raw.audio
                                        : getModelUnitPriceCents(m, res, true);
                                      const silentCents = isVideoResolutionPrice(raw)
                                        ? raw.silent
                                        : getModelUnitPriceCents(m, res, false);
                                      const hasSilentDiff = silentCents !== audioCents;
                                      return (
                                        <span
                                          key={res}
                                          className="pf-num inline-flex items-center rounded-lg border border-slate-200/80 bg-[#F8F9FB] px-2 py-0.5 text-[11px] font-medium text-slate-700"
                                        >
                                          <strong className="text-[#0B1220] mr-1">{res}</strong>
                                          {formatUnitCredits(audioCents, m.unit_type, unitLabel)}
                                          {res === '360p' && (
                                            <span className="ml-1 rounded bg-sky-100 px-1 text-[10px] font-semibold text-sky-700">
                                              省流
                                            </span>
                                          )}
                                          {hasSilentDiff && (
                                            <span className="ml-1 text-emerald-700 font-semibold">
                                              · {formatUnitCredits(silentCents, m.unit_type, unitLabel)}{' '}
                                              无声
                                            </span>
                                          )}
                                        </span>
                                      );
                                    })}
                                  </div>
                                </td>

                                <td className="px-4 py-3.5 align-top whitespace-nowrap text-right">
                                  <div className="inline-flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => handleApplyModelToCode(m)}
                                      className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-all ${
                                        isApplied
                                          ? 'border-[#2563EB] bg-[#2563EB] text-white'
                                          : 'border-slate-200 bg-white text-slate-700 hover:border-[#2563EB] hover:text-[#1D4ED8]'
                                      }`}
                                    >
                                      {isApplied ? '✓ 已套用' : '套用到代码'}
                                    </button>
                                    <Link
                                      to={`/studio?model=${encodeURIComponent(m.id)}`}
                                      className="text-[11px] font-semibold text-[#2563EB] hover:underline"
                                    >
                                      工作台试用
                                    </Link>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Compact Billing Rules Summary */}
              <div className="rounded-2xl border border-slate-200/90 bg-[#F8F9FB] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-[#0B1220]">
                    <Calculator className="h-4 w-4 text-[#2563EB]" />
                    <span>积分结算规则速览</span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    API 返回中 <code className="font-mono text-[#1D4ED8]">credits</code> 与{' '}
                    <code className="font-mono text-[#1D4ED8]">*_cents</code> 为 1:1 整数积分等值 · 优先抵扣定向算力包 · 失败全额自动退还
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="rounded-xl border border-[#C7D2FE]/80 bg-white p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <Badge tone="blue">生图 · 按张结算</Badge>
                      <span className="font-mono text-[11px] text-slate-500">n ∈ [1, 8]</span>
                    </div>
                    <pre className="rounded-lg bg-[#0F172A] px-3 py-2 font-mono text-[11px] text-slate-200 leading-5 overflow-x-auto">
                      {`total_credits = ceil(pricing_matrix[resolution] × n × discount_bps / 10000)`}
                    </pre>
                  </div>

                  <div className="rounded-xl border border-sky-200/80 bg-white p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <Badge tone="cyan">视频 · 按条固定 / 按秒预冻结</Badge>
                      <span className="font-mono text-[11px] text-slate-500">2~8s 封顶</span>
                    </div>
                    <pre className="rounded-lg bg-[#0F172A] px-3 py-2 font-mono text-[11px] text-slate-200 leading-5 overflow-x-auto">
                      {`units = billing_unit == "per_video" ? 1 : duration_seconds
frozen = ceil(pricing_matrix[res][audio ? "audio" : "silent"] × units × discount_bps / 10000)`}
                    </pre>
                  </div>
                </div>
              </div>
            </section>

            {/* SECTION 2: UNIFIED CORE API ENDPOINTS EXPLORER (ALL 6 ENDPOINTS) */}
            <section id="endpoints" className="space-y-4 scroll-mt-24">
              <div className="pf-panel p-5 space-y-4">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 text-lg font-bold text-[#0B1220]">
                      <Code2 className="h-5 w-5 text-[#2563EB]" />
                      <h2>2. 统一核心接口文档（共 6 个端点）</h2>
                    </div>
                    <p className="text-xs text-slate-500 mt-1">
                      涵盖模型目录、文生图、多图垫图 edits、视频生成、任务轮询与余额查询，4 语言请求示例与实时返回结构一一对应。
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 self-start">
                    {/* Global 4-Language Switcher */}
                    <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1">
                      {CODE_LANGS.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => setCodeLang(item.id)}
                          className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-all ${
                            codeLang === item.id
                              ? 'bg-white text-[#0B1220] shadow-soft'
                              : 'text-slate-500 hover:text-[#0B1220]'
                          }`}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>

                    {/* Focus Single vs Expand All Toggle */}
                    <button
                      type="button"
                      onClick={() =>
                        setEndpointViewMode((m) => (m === 'single' ? 'all' : 'single'))
                      }
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all ${
                        endpointViewMode === 'all'
                          ? 'border-[#2563EB]/40 bg-[#EEF2FF] text-[#1D4ED8]'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                      }`}
                    >
                      <LayoutList className="h-3.5 w-3.5" />
                      <span>{endpointViewMode === 'single' ? '全部展开' : '专注单接口'}</span>
                    </button>
                  </div>
                </div>

                {/* Horizontal 6 Endpoint Selector Pills */}
                <div className="flex flex-wrap gap-2 pt-1 border-t border-slate-100">
                  {endpoints.map((ep) => {
                    const isSelected = activeEndpointId === ep.id;
                    return (
                      <button
                        key={ep.id}
                        type="button"
                        onClick={() => handleJumpToEndpoint(ep.id)}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-all ${
                          isSelected
                            ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                            : 'border-slate-200/90 bg-white text-slate-600 hover:border-slate-300 hover:text-[#0B1220]'
                        }`}
                      >
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                            ep.method === 'POST'
                              ? 'bg-[#2563EB] text-white'
                              : 'bg-emerald-600 text-white'
                          }`}
                        >
                          {ep.method}
                        </span>
                        <span>{ep.shortLabel}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Endpoint Detail Card(s) */}
              <div className="space-y-5">
                {visibleEndpoints.map((ep) => (
                  <EndpointDetailCard
                    key={ep.id}
                    endpoint={ep}
                    apiOrigin={apiOrigin}
                    codeLang={codeLang}
                    onCodeLangChange={setCodeLang}
                    hasLiveKey={hasLiveKey}
                    imageModels={imageModels}
                    videoModels={videoModels}
                    selectedImageModelId={selectedImageModel?.id ?? ''}
                    selectedVideoModelId={selectedVideoModel?.id ?? ''}
                    onSelectImageModel={(id) => {
                      setSelectedImageModelId(id);
                      setActiveHighlightedId(id);
                    }}
                    onSelectVideoModel={(id) => {
                      setSelectedVideoModelId(id);
                      setActiveHighlightedId(id);
                    }}
                  />
                ))}
              </div>
            </section>

            {/* SECTION 3: SECURITY GUIDES, REFERENCE ASSETS & WEBHOOK VERIFICATION */}
            <section id="guides" className="pf-panel p-6 space-y-6 scroll-mt-24">
              <div>
                <div className="flex items-center gap-2 text-lg font-bold text-[#0B1220]">
                  <ShieldCheck className="h-5 w-5 text-[#2563EB]" />
                  <h2>3. 安全规范、垫图素材与 Webhook 验签</h2>
                </div>
                <p className="text-xs sm:text-sm text-slate-500 mt-1">
                  生产环境集成前请核对认证边界、幂等重试、素材安全规范及 Webhook 回调签名校验。
                </p>
              </div>

              {/* 3-Column Summary Cards */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                <div className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-4 space-y-2">
                  <div className="flex items-center gap-2 font-bold text-[#1D4ED8]">
                    <ShieldCheck className="h-4 w-4 shrink-0" />
                    <span>认证与风控隔离</span>
                  </div>
                  <ul className="space-y-1.5 text-slate-600 leading-relaxed">
                    <li>
                      仅接受 <code className="font-mono text-[#0B1220]">Authorization: Bearer pf_live_...</code>，严格忽略/拒绝浏览器 Cookie（杜绝 CSRF）。
                    </li>
                    <li>
                      支持按 Key 最小化勾选 <code className="font-mono">images:generate</code> / <code className="font-mono">videos:generate</code> / <code className="font-mono">billing:read</code>。
                    </li>
                    <li>
                      支持配置 RPM 限流、单 Key 月积分上限与出口 IP 白名单，服务端仅存 SHA-256 哈希。
                    </li>
                  </ul>
                </div>

                <div className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-4 space-y-2">
                  <div className="flex items-center gap-2 font-bold text-sky-700">
                    <Repeat className="h-4 w-4 shrink-0" />
                    <span>幂等防重放（Idempotency-Key）</span>
                  </div>
                  <ul className="space-y-1.5 text-slate-600 leading-relaxed">
                    <li>
                      为每笔生成请求传入 8~128 字符唯一 UUID，置于 <code className="font-mono text-[#0B1220]">Idempotency-Key</code> 请求头。
                    </li>
                    <li>
                      网络超时重试同 Key 返回首次结果（<code className="font-mono">idempotent_replay: true</code>），绝不二次扣分。
                    </li>
                    <li>
                      同 Key 修改请求体返回 <code className="font-mono text-rose-700">409 IDEMPOTENCY_CONFLICT</code>；并发处理中返回 <code className="font-mono text-amber-700">409 IDEMPOTENCY_IN_PROGRESS</code>。
                    </li>
                  </ul>
                </div>

                <div className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-4 space-y-2">
                  <div className="flex items-center gap-2 font-bold text-emerald-700">
                    <Layers className="h-4 w-4 shrink-0" />
                    <span>参考图与素材安全规范</span>
                  </div>
                  <ul className="space-y-1.5 text-slate-600 leading-relaxed">
                    <li>
                      仅允许 <code className="font-mono text-[#0B1220]">data:image/(png|jpeg|webp);base64,...</code>（单张 ≤10MB，严格魔数校验并去 EXIF）或本账号 <code className="font-mono">fas_xxx</code>。
                    </li>
                    <li>
                      严禁任何 <code className="font-mono">http(s)://</code> 外链 URL（SSRF 防护）及 SVG/HTML/GIF。
                    </li>
                    <li>
                      单次生图最多 4 张、视频生成最多 3 张参考图，整个 JSON 请求体上限 15MB。
                    </li>
                  </ul>
                </div>
              </div>

              {/* Webhook HMAC-SHA256 Verification Card */}
              <div className="space-y-3 pt-2 border-t border-slate-100">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-sm font-bold text-[#0B1220]">
                      <Webhook className="h-4 w-4 text-[#2563EB]" />
                      <span>Webhook HMAC-SHA256 回调验签</span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      每次回调均携带{' '}
                      <code className="font-mono font-semibold text-[#1D4ED8] bg-[#EEF2FF] px-1.5 py-0.5 rounded">
                        X-PrismForge-Signature: t=&lt;unix_sec&gt;,v1=&lt;hex&gt;
                      </code>
                      ，请使用原始请求体与{' '}
                      <Link
                        to="/console/security?tab=webhooks"
                        className="font-semibold text-[#2563EB] hover:underline"
                      >
                        安全中心 Webhook 密钥 (whsec_...)
                      </Link>{' '}
                      进行 5 分钟防重放校验与恒定时间比对。
                    </p>
                  </div>

                  <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1 self-start shrink-0">
                    {(['node', 'python'] as WebhookLang[]).map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setWebhookLang(id)}
                        className={`rounded-lg px-3 py-1 text-xs font-semibold transition-all ${
                          webhookLang === id
                            ? 'bg-white text-[#0B1220] shadow-soft'
                            : 'text-slate-500 hover:text-[#0B1220]'
                        }`}
                      >
                        {WEBHOOK_VERIFY_SNIPPETS[id].label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rounded-2xl border border-slate-800 bg-[#0F172A] overflow-hidden">
                  <div className="flex items-center justify-between border-b border-slate-800 bg-[#1E293B] px-4 py-2.5 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-mono text-slate-200">
                      <Terminal className="h-3.5 w-3.5 text-sky-400" />
                      {activeWebhookSnippet.filename}
                    </span>
                    <CopyButton text={activeWebhookSnippet.code} size="xs" variant="dark" />
                  </div>
                  <pre className="overflow-x-auto p-4 font-mono text-xs leading-6 text-slate-200">
                    <code>{activeWebhookSnippet.code}</code>
                  </pre>
                </div>
              </div>
            </section>

            {/* SECTION 4: STANDARD ERROR CODES & TROUBLESHOOTING */}
            <section id="errors" className="pf-panel overflow-hidden scroll-mt-24">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 px-6 py-4">
                <div className="flex items-center gap-2 text-lg font-bold text-[#0B1220]">
                  <AlertCircle className="h-5 w-5 text-rose-600" />
                  <h2>4. 标准错误码与排障建议</h2>
                </div>
                <span className="font-mono text-[11px] text-slate-500">
                  {'{ "error": { "code": "...", "message": "..." } }'}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                    <tr>
                      <th className="px-5 py-3 font-semibold whitespace-nowrap">HTTP</th>
                      <th className="px-4 py-3 font-semibold">错误码 (error.code)</th>
                      <th className="px-4 py-3 font-semibold">触发原因</th>
                      <th className="px-5 py-3 font-semibold">排障与处理建议</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {API_ERROR_CODES.map((row) => (
                      <tr key={row.http} className="hover:bg-[#F8F9FB]">
                        <td className="px-5 py-3.5 align-top whitespace-nowrap">
                          <Badge tone={row.tone} className="pf-num font-bold">
                            {row.http}
                          </Badge>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="flex flex-wrap gap-1">
                            {row.codes.map((c) => (
                              <code
                                key={c}
                                className="rounded-md border border-slate-200/80 bg-[#F8F9FB] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#0B1220]"
                              >
                                {c}
                              </code>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top text-slate-600 leading-relaxed min-w-[200px]">
                          {row.meaning}
                        </td>
                        <td className="px-5 py-3.5 align-top text-slate-700 leading-relaxed min-w-[220px]">
                          {row.action}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      </div>

      <PublicFooter />
    </div>
  );
}

interface EndpointDetailCardProps {
  endpoint: EndpointDoc;
  apiOrigin: string;
  codeLang: CodeLang;
  onCodeLangChange: (lang: CodeLang) => void;
  hasLiveKey: boolean;
  imageModels: ModelItem[];
  videoModels: ModelItem[];
  selectedImageModelId: string;
  selectedVideoModelId: string;
  onSelectImageModel: (id: string) => void;
  onSelectVideoModel: (id: string) => void;
}

function EndpointDetailCard({
  endpoint,
  apiOrigin,
  codeLang,
  onCodeLangChange,
  hasLiveKey,
  imageModels,
  videoModels,
  selectedImageModelId,
  selectedVideoModelId,
  onSelectImageModel,
  onSelectVideoModel,
}: EndpointDetailCardProps) {
  const pickerModels =
    endpoint.modelCategory === 'image'
      ? imageModels
      : endpoint.modelCategory === 'video'
        ? videoModels
        : [];
  const selectedModelId =
    endpoint.modelCategory === 'image' ? selectedImageModelId : selectedVideoModelId;

  const fullPathUrl = `${apiOrigin}${endpoint.path}`;

  return (
    <article
      id={`ep-${endpoint.id}`}
      className="pf-panel overflow-hidden scroll-mt-24"
    >
      {/* Endpoint Header Bar */}
      <div className="flex flex-col gap-3 border-b border-slate-200/80 bg-[#F8F9FB] px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={endpoint.method === 'POST' ? 'blue' : 'emerald'} className="font-mono font-bold">
              {endpoint.method}
            </Badge>
            <code className="font-mono text-sm font-bold text-[#0B1220] break-all">
              {endpoint.path}
            </code>
            <CopyButton text={fullPathUrl} label="复制 URL" size="xs" />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="slate" className="font-mono text-[11px]">
              Scope: {endpoint.scope}
            </Badge>
            <Badge tone={endpoint.httpStatus.startsWith('202') ? 'cyan' : 'emerald'} className="pf-num text-[11px]">
              {endpoint.httpStatus}
            </Badge>
            {endpoint.limitNote && (
              <Badge tone="amber" className="text-[11px]">
                {endpoint.limitNote}
              </Badge>
            )}
          </div>
        </div>

        {/* Inline Model Picker Synced With Section 1 */}
        {endpoint.modelCategory && pickerModels.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <label
              htmlFor={`model-picker-${endpoint.id}`}
              className="text-xs font-semibold text-slate-500 shrink-0"
            >
              示例模型切换：
            </label>
            <select
              id={`model-picker-${endpoint.id}`}
              value={selectedModelId}
              onChange={(e) => {
                if (endpoint.modelCategory === 'image') {
                  onSelectImageModel(e.target.value);
                } else {
                  onSelectVideoModel(e.target.value);
                }
              }}
              className="pf-select w-auto min-w-[220px] max-w-full py-1.5 text-xs font-medium"
            >
              {pickerModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} ({m.id})
                </option>
              ))}
            </select>
            <span className="text-[11px] text-slate-400">
              与第 1 节在售模型表实时联动
            </span>
          </div>
        )}
      </div>

      {/* Endpoint Body */}
      <div className="p-5 space-y-5">
        <div>
          <h3 className="text-sm sm:text-base font-bold text-[#0B1220]">{endpoint.title}</h3>
          <p className="mt-1 text-xs sm:text-sm text-slate-600 leading-relaxed">
            {endpoint.summary}
          </p>
        </div>

        {/* Structured Request Parameters Table */}
        <div className="space-y-2">
          <div className="text-xs font-bold text-[#0B1220]">请求参数说明</div>
          <div className="rounded-xl border border-slate-200/90 overflow-hidden bg-white">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                  <tr>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">参数名</th>
                    <th className="px-3 py-2.5 font-semibold whitespace-nowrap">位置 · 类型</th>
                    <th className="px-3 py-2.5 font-semibold whitespace-nowrap">必填</th>
                    <th className="px-3 py-2.5 font-semibold whitespace-nowrap">约束 / 默认值</th>
                    <th className="px-3.5 py-2.5 font-semibold">说明</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {endpoint.params.map((p) => (
                    <tr key={`${p.location}-${p.name}`} className="hover:bg-[#F8F9FB]">
                      <td className="px-3.5 py-2.5 align-top whitespace-nowrap">
                        <code className="font-mono font-bold text-[#1D4ED8]">{p.name}</code>
                      </td>
                      <td className="px-3 py-2.5 align-top whitespace-nowrap font-mono text-[11px] text-slate-600">
                        <span className="rounded bg-[#F1F4F8] px-1.5 py-0.5 text-slate-700 mr-1">
                          {p.location}
                        </span>
                        {p.type}
                      </td>
                      <td className="px-3 py-2.5 align-top whitespace-nowrap">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            p.required === '必填'
                              ? 'bg-rose-50 text-rose-700 border border-rose-200/80'
                              : p.required === '推荐'
                                ? 'bg-[#EEF2FF] text-[#1D4ED8] border border-[#C7D2FE]'
                                : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {p.required}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 align-top font-mono text-[11px] text-slate-700 whitespace-nowrap">
                        {p.constraint}
                      </td>
                      <td className="px-3.5 py-2.5 align-top text-slate-600 leading-relaxed min-w-[200px]">
                        {p.description}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Unified 4-Language Request Code Card */}
        <div className="rounded-2xl border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#1E293B] px-4 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono text-slate-200">
                <Terminal className="h-3.5 w-3.5 text-sky-400" />
                请求示例
              </span>
              <div className="inline-flex rounded-lg bg-slate-900/70 p-0.5 border border-slate-700/80">
                {CODE_LANGS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onCodeLangChange(item.id)}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                      codeLang === item.id
                        ? 'bg-[#2563EB] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              {hasLiveKey && (
                <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                  已注入您的 Key
                </span>
              )}
            </div>
            <CopyButton text={endpoint.snippets[codeLang]} size="xs" variant="dark" />
          </div>
          <pre className="overflow-x-auto p-4 font-mono text-xs leading-6 text-slate-200">
            <code>{endpoint.snippets[codeLang]}</code>
          </pre>
        </div>

        {/* Live-Aligned JSON Response Example Card */}
        <div className="rounded-2xl border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-800 bg-[#1E293B] px-4 py-2 text-xs">
            <span className="font-mono text-slate-200">
              响应示例 · HTTP {endpoint.httpStatus} (application/json)
            </span>
            <CopyButton text={endpoint.responseExample} size="xs" variant="dark" />
          </div>
          <pre className="overflow-x-auto p-4 font-mono text-xs leading-5 text-emerald-300">
            <code>{endpoint.responseExample}</code>
          </pre>
        </div>
      </div>
    </article>
  );
}
