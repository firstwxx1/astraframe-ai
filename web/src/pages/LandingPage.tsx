import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Copy,
  Edit3,
  ExternalLink,
  Film,
  FolderOpen,
  Gift,
  Image as ImageIcon,
  Images,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { PublicFooter, PublicNavbar } from '@/components/layout/PublicNavbar';
import { CheckoutModal } from '@/components/store/CheckoutModal';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { useAuth } from '@/context/AuthContext';
import { usePublicConfig } from '@/context/PublicConfigContext';
import { useToast } from '@/context/ToastContext';
import {
  filterActiveAllowedItems,
  formatLiveUniversalScope,
  formatSyncTimeLabel,
  useLiveStore,
  type ModelCatalogDiff,
} from '@/hooks/useLiveModels';
import { api, ApiError } from '@/lib/api';
import { flowApi } from '@/lib/flowApi';
import {
  FLOW_ASPECT_RATIOS,
  FLOW_TV_INSPIRATIONS,
  type FlowTvInspiration,
} from '@/lib/flowPresets';
import {
  formatAllowedModelsSummary,
  formatCredits,
  formatDateTime,
  formatUnitCredits,
  getModelResolutions,
  getModelUnitLabel,
  getProductTypeLabel,
} from '@/lib/format';
import type { RedeemCodeResult, StoreProduct } from '@/types/api';
import type { FlowAspectRatio, FlowProject } from '@/types/flow';

function sanitizeExternalHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function InspirationCover({ item }: { item: FlowTvInspiration }) {
  const accent = item.accentColor || '#2563EB';
  return (
    <div
      className={`relative h-36 w-full overflow-hidden bg-gradient-to-br ${item.coverGradient} border-b border-slate-900/[0.06]`}
    >
      <svg
        viewBox="0 0 400 160"
        preserveAspectRatio="xMidYMid slice"
        className="absolute inset-0 h-full w-full transition-transform duration-500 group-hover:scale-[1.04]"
        aria-hidden="true"
      >
        <circle cx="322" cy="34" r="64" fill={accent} fillOpacity="0.14" />
        <circle cx="70" cy="136" r="52" fill={accent} fillOpacity="0.08" />
        {item.mode === 'create_image' ? (
          <>
            <rect
              x="154"
              y="36"
              width="92"
              height="88"
              rx="18"
              fill="#FFFFFF"
              fillOpacity="0.68"
              stroke={accent}
              strokeOpacity="0.30"
              strokeWidth="1.4"
            />
            <circle cx="200" cy="80" r="22" fill={accent} fillOpacity="0.18" />
          </>
        ) : (
          <>
            <path
              d="M0 108 Q120 48 240 94 T400 62 L400 160 L0 160 Z"
              fill="#FFFFFF"
              fillOpacity="0.54"
            />
            <circle
              cx="200"
              cy="78"
              r="26"
              fill="#FFFFFF"
              fillOpacity="0.82"
              stroke={accent}
              strokeOpacity="0.35"
              strokeWidth="1.4"
            />
            <polygon points="195,68 211,78 195,88" fill={accent} fillOpacity="0.88" />
          </>
        )}
      </svg>

      <div className="absolute top-2.5 left-2.5 right-2.5 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 rounded-full border border-slate-900/[0.08] bg-white/90 backdrop-blur-md px-2.5 py-0.5 text-[10.5px] font-semibold text-[#0B1220]">
          {item.mode === 'create_image' ? (
            <ImageIcon className="h-3 w-3 text-[#2563EB]" />
          ) : (
            <Film className="h-3 w-3 text-[#2563EB]" />
          )}
          {item.modeLabel}
        </span>
        <span className="rounded-full border border-slate-900/[0.08] bg-white/85 backdrop-blur-md px-2 py-0.5 pf-num text-[10px] font-medium text-slate-600">
          {item.aspectRatio}
        </span>
      </div>
    </div>
  );
}

export function LandingPage() {
  const { user, refreshAuth, updateOrgBalances } = useAuth();
  const publicCfg = usePublicConfig();
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // Projects Hub state (shown first for authenticated users)
  const [projects, setProjects] = useState<FlowProject[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [projectSearch, setProjectSearch] = useState('');
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [newProjTitle, setNewProjTitle] = useState('');
  const [newProjRatio, setNewProjRatio] = useState<FlowAspectRatio>('16:9');
  const [newProjDesc, setNewProjDesc] = useState('');
  const [creatingProj, setCreatingProj] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);

  // Store & Redeem state
  const [storeTab, setStoreTab] = useState<'packages' | 'models'>('packages');
  const [redeemModalOpen, setRedeemModalOpen] = useState(false);
  const [checkoutProductId, setCheckoutProductId] = useState<string | null>(null);
  const [inlineCode, setInlineCode] = useState('');
  const [inlineRedeeming, setInlineRedeeming] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [inlineSuccess, setInlineSuccess] = useState<RedeemCodeResult | null>(null);

  // Inspiration toggle (default 4 cards)
  const [showAllInspirations, setShowAllInspirations] = useState(false);

  const handleCatalogChange = useCallback(
    (diff: ModelCatalogDiff) => {
      toast.info('模型目录已自动同步更新', diff.summary);
    },
    [toast],
  );

  const {
    models,
    imageModels,
    videoModels,
    products,
    paymentMethods,
    loading: loadingStore,
    syncing,
    lastSyncedAt,
    justUpdated,
    refresh: refreshStore,
  } = useLiveStore({
    intervalMs: 30_000,
    onCatalogChange: handleCatalogChange,
  });

  const checkoutProduct = useMemo(
    () => (checkoutProductId ? products.find((p) => p.id === checkoutProductId) ?? null : null),
    [products, checkoutProductId],
  );

  const universalScopeLabel = formatLiveUniversalScope(imageModels.length, videoModels.length);

  const safeShopBuyUrl = sanitizeExternalHttpUrl(
    paymentMethods?.card_redeem?.buy_url || publicCfg.redeemShop?.buyUrl,
  );

  // Load user's Flow projects
  const loadProjects = useCallback(async () => {
    if (!user) {
      setProjects([]);
      return;
    }
    setLoadingProjects(true);
    try {
      const res = await flowApi.listProjects();
      setProjects(res.projects);
    } catch {
      // Ignore transient errors on initial lobby load
    } finally {
      setLoadingProjects(false);
    }
  }, [user]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  // Auto-open redeem modal after login redirect (`/?checkout=<productId>`)
  useEffect(() => {
    const checkoutId = searchParams.get('checkout');
    if (!checkoutId || !user || products.length === 0) return;
    const found = products.find((p) => p.id === checkoutId);
    if (found) {
      setCheckoutProductId(found.id);
      setRedeemModalOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete('checkout');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, user, products, setSearchParams]);

  const openRedeemModal = useCallback((prod: StoreProduct | null = null) => {
    setCheckoutProductId(prod?.id ?? null);
    setRedeemModalOpen(true);
  }, []);

  const closeRedeemModal = useCallback(() => {
    setRedeemModalOpen(false);
    setCheckoutProductId(null);
  }, []);

  const openQuickCreateProject = useCallback(() => {
    if (!user) {
      navigate(`/auth?redirect=${encodeURIComponent('/studio')}`);
      return;
    }
    setNewProjTitle(`我的创作项目 ${projects.length + 1}`);
    setNewProjRatio('16:9');
    setNewProjDesc('');
    setCreateModalOpen(true);
  }, [user, navigate, projects.length]);

  const handleCreateProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = newProjTitle.trim();
    if (!cleanTitle) {
      toast.warning('请输入项目名称');
      return;
    }
    setCreatingProj(true);
    try {
      const created = await flowApi.createProject({
        title: cleanTitle,
        aspect_ratio: newProjRatio,
        description: newProjDesc.trim() || undefined,
      });
      setCreateModalOpen(false);
      toast.success('项目创建成功', `已进入「${created.title}」`);
      navigate(`/studio/${encodeURIComponent(created.id)}`);
    } catch (err) {
      toast.error('创建项目失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setCreatingProj(false);
    }
  };

  const handleConfirmRename = async (proj: FlowProject) => {
    const clean = renameTitle.trim();
    if (!clean || clean === proj.title) {
      setRenamingId(null);
      return;
    }
    setBusyProjectId(proj.id);
    try {
      const updated = await flowApi.updateProject(proj.id, { title: clean });
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
      toast.success('项目已重命名');
    } catch (err) {
      toast.error('重命名失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setBusyProjectId(null);
      setRenamingId(null);
    }
  };

  const handleDuplicateProject = async (proj: FlowProject) => {
    setBusyProjectId(proj.id);
    try {
      const dup = await flowApi.duplicateProject(proj.id);
      setProjects((prev) => [dup, ...prev]);
      toast.success('项目已复制', `已创建副本「${dup.title}」`);
    } catch (err) {
      toast.error('复制项目失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleDeleteProject = async (proj: FlowProject) => {
    if (!window.confirm(`确定删除项目「${proj.title}」及其分镜编排吗？此操作不可撤销。`)) {
      return;
    }
    setBusyProjectId(proj.id);
    try {
      await flowApi.deleteProject(proj.id);
      setProjects((prev) => prev.filter((p) => p.id !== proj.id));
      toast.info('项目已删除');
    } catch (err) {
      toast.error('删除项目失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleInlineRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    setInlineError(null);
    setInlineSuccess(null);

    if (!user) {
      toast.info('请先登录后核销兑换码');
      navigate('/auth?redirect=/');
      return;
    }

    const normalized = inlineCode.replace(/\s+/g, '').toUpperCase();
    if (!normalized) {
      setInlineError('请输入兑换码');
      return;
    }

    setInlineRedeeming(true);
    try {
      const res = await api.redeemCode(normalized);
      updateOrgBalances(res.balanceAfterCents, undefined, {
        image_quota_remaining: res.imageQuotaRemaining,
        video_seconds_remaining: res.videoSecondsRemaining,
        quota_buckets: res.quotaBuckets,
      });
      await refreshAuth();
      setInlineCode('');
      setInlineSuccess(res);

      const parts: string[] = [];
      if (res.grantImageUnits > 0) parts.push(`${res.grantImageUnits.toLocaleString('zh-CN')} 张生图`);
      if (res.grantVideoSeconds > 0) parts.push(`${res.grantVideoSeconds.toLocaleString('zh-CN')} 秒视频`);
      if (res.creditedCents > 0) parts.push(formatCredits(res.creditedCents));
      toast.success(
        `兑换成功 · ${res.code}`,
        parts.length > 0 ? `已到账 ${parts.join(' + ')}` : '积分权益已实时入账',
      );
      void refreshStore();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : '兑换码核销失败，请核对后重试';
      setInlineError(msg);
      toast.error('兑换失败', msg);
    } finally {
      setInlineRedeeming(false);
    }
  };

  const handleUseInspiration = (item: FlowTvInspiration) => {
    const sp = new URLSearchParams();
    sp.set('prompt', item.prompt);
    sp.set('mode', item.mode);
    if (item.cameraMotion) sp.set('camera', item.cameraMotion);
    if (item.shotFraming) sp.set('framing', item.shotFraming);
    const target = `/studio?${sp.toString()}`;
    if (!user) {
      navigate(`/auth?redirect=${encodeURIComponent(target)}`);
      return;
    }
    navigate(target);
  };

  const handleManualSync = async () => {
    const res = await refreshStore();
    if (res.ok && !res.changed) {
      toast.info('已是最新在架模型与套餐', `当前在线 ${res.models.length} 款模型`);
    }
  };

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) =>
      `${p.title} ${p.description} ${p.aspect_ratio}`.toLowerCase().includes(q),
    );
  }, [projects, projectSearch]);

  const visibleInspirations = useMemo(
    () => (showAllInspirations ? FLOW_TV_INSPIRATIONS : FLOW_TV_INSPIRATIONS.slice(0, 4)),
    [showAllInspirations],
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#F8F9FB] text-[#0B1220]">
      <PublicNavbar
        onQuickCreateProject={openQuickCreateProject}
        onOpenRedeemModal={() => openRedeemModal(null)}
      />

      <main className="flex-1">
        {/* SECTION 1: ENTRY (Logged-in -> Projects Hub directly | Guest -> Minimalist Hero) */}
        {user ? (
          <section id="projects" className="border-b border-slate-900/[0.07] bg-white">
            <div className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6 lg:px-8 space-y-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#0B1220]">
                    我的创作项目
                  </h1>
                  <span className="rounded-full bg-[#F1F4F8] px-2.5 py-0.5 pf-num text-xs font-semibold text-slate-600">
                    {projects.length}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 sm:flex-initial sm:w-52">
                    <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
                    <input
                      type="text"
                      value={projectSearch}
                      onChange={(e) => setProjectSearch(e.target.value)}
                      placeholder="搜索项目..."
                      className="pf-input rounded-full pl-9 py-1.5 text-xs"
                    />
                  </div>
                  <Link
                    to="/console/batch"
                    className="pf-btn-secondary py-2 px-3.5 text-xs whitespace-nowrap"
                  >
                    <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
                    批量生图
                  </Link>
                  <Link
                    to="/library"
                    className="pf-btn-secondary py-2 px-3.5 text-xs whitespace-nowrap"
                  >
                    <Images className="h-3.5 w-3.5 text-[#2563EB]" />
                    作品库
                  </Link>
                  <button
                    type="button"
                    onClick={() => openRedeemModal(null)}
                    className="pf-btn-secondary py-2 px-3.5 text-xs whitespace-nowrap"
                  >
                    <Gift className="h-3.5 w-3.5 text-emerald-600" />
                    输入兑换码
                  </button>
                  <button
                    type="button"
                    onClick={openQuickCreateProject}
                    className="pf-btn-primary py-2 px-4 text-xs whitespace-nowrap"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    新建项目
                  </button>
                </div>
              </div>

              {loadingProjects && projects.length === 0 ? (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {[1, 2, 3, 4].map((i) => (
                    <div key={i} className="pf-panel p-4 space-y-3">
                      <Skeleton className="h-32 w-full rounded-xl" />
                      <Skeleton className="h-4 w-2/3" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                  ))}
                </div>
              ) : filteredProjects.length === 0 && projectSearch.trim() ? (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-[#F8F9FB] p-8 text-center space-y-2">
                  <FolderOpen className="h-7 w-7 text-slate-400 mx-auto" />
                  <div className="text-sm font-semibold text-[#0B1220]">
                    未找到包含「{projectSearch.trim()}」的项目
                  </div>
                  <button
                    type="button"
                    onClick={() => setProjectSearch('')}
                    className="text-xs font-semibold text-[#2563EB] hover:underline"
                  >
                    清空搜索条件
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {/* Dashed Quick New Project Card */}
                  <button
                    type="button"
                    onClick={openQuickCreateProject}
                    className="group min-h-[214px] rounded-[20px] border border-dashed border-slate-300 bg-[#F8F9FB] p-5 flex flex-col items-center justify-center text-center gap-2 hover:border-[#2563EB] hover:bg-[#EEF2FF]/40 transition-all"
                  >
                    <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-white border border-slate-200 text-[#2563EB] group-hover:bg-[#2563EB] group-hover:text-white group-hover:border-[#2563EB] transition-colors">
                      <Plus className="h-5 w-5" />
                    </span>
                    <div className="text-sm font-bold text-[#0B1220]">新建项目</div>
                    <div className="text-[11px] text-slate-500">支持 16:9 / 9:16 / 1:1</div>
                  </button>

                  {filteredProjects.map((proj) => {
                    const isRenaming = renamingId === proj.id;
                    const isBusy = busyProjectId === proj.id;
                    return (
                      <article
                        key={proj.id}
                        className="group pf-panel pf-card-hover overflow-hidden flex flex-col"
                      >
                        <Link
                          to={`/studio/${encodeURIComponent(proj.id)}`}
                          className="relative h-32 w-full overflow-hidden bg-gradient-to-br from-[#F1F5F9] via-[#F8FAFC] to-[#EEF2FF] block"
                        >
                          {proj.cover_url ? (
                            <img
                              src={proj.cover_url}
                              alt={proj.title}
                              loading="lazy"
                              decoding="async"
                              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                            />
                          ) : (
                            <div className="h-full w-full flex items-center justify-center text-slate-300">
                              <Clapperboard className="h-7 w-7 text-[#2563EB]/45" />
                            </div>
                          )}
                          <span className="absolute top-2.5 left-2.5 rounded-full bg-white/90 border border-slate-900/[0.08] px-2 py-0.5 pf-num text-[10px] font-semibold text-[#0B1220]">
                            {proj.aspect_ratio}
                          </span>
                        </Link>

                        <div className="p-3.5 flex-1 flex flex-col justify-between gap-2.5">
                          <div className="space-y-1">
                            {isRenaming ? (
                              <form
                                onSubmit={(ev) => {
                                  ev.preventDefault();
                                  void handleConfirmRename(proj);
                                }}
                              >
                                <input
                                  type="text"
                                  autoFocus
                                  maxLength={80}
                                  value={renameTitle}
                                  onChange={(e) => setRenameTitle(e.target.value)}
                                  onBlur={() => void handleConfirmRename(proj)}
                                  className="pf-input py-1 px-2 text-xs font-bold"
                                />
                              </form>
                            ) : (
                              <Link
                                to={`/studio/${encodeURIComponent(proj.id)}`}
                                className="text-sm font-bold text-[#0B1220] hover:text-[#2563EB] truncate block"
                                title={proj.title}
                              >
                                {proj.title}
                              </Link>
                            )}
                            <div className="flex items-center gap-1.5 text-[11px] pf-num text-slate-500">
                              <span>{proj.clip_count ?? 0} 镜头</span>
                              <span className="text-slate-300">·</span>
                              <span>{proj.asset_count ?? 0} 素材</span>
                              <span className="text-slate-300">·</span>
                              <span className="truncate">{formatDateTime(proj.updated_at)}</span>
                            </div>
                          </div>

                          <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                            <Link
                              to={`/studio/${encodeURIComponent(proj.id)}`}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-[#2563EB] hover:underline"
                            >
                              进入画布
                              <ArrowRight className="h-3 w-3" />
                            </Link>
                            <div className="flex items-center gap-0.5">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                  setRenamingId(proj.id);
                                  setRenameTitle(proj.title);
                                }}
                                className="rounded-lg p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220] transition-colors"
                                title="重命名"
                                aria-label="重命名项目"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleDuplicateProject(proj)}
                                className="rounded-lg p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#2563EB] transition-colors"
                                title="复制项目"
                                aria-label="复制项目"
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleDeleteProject(proj)}
                                className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 transition-colors"
                                title="删除项目"
                                aria-label="删除项目"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        ) : (
          <section className="border-b border-slate-900/[0.07] bg-white pf-hero-glow">
            <div className="mx-auto max-w-3xl px-4 py-16 sm:py-24 text-center space-y-6">
              <h1 className="text-3xl sm:text-5xl font-extrabold tracking-tight text-[#0B1220] leading-[1.15]">
                一个极简画布，完成 AI 生图、视频与分镜成片
              </h1>
              <p className="text-sm sm:text-base text-slate-500 max-w-xl mx-auto leading-relaxed">
                集成首尾帧、@素材一致性、分镜时间轴与 50 路批量做图，合作商城购码即换即用。
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                <Link to="/studio" className="pf-btn-primary px-6 py-3 text-sm">
                  <Sparkles className="h-4 w-4" />
                  开始创作
                  <ArrowRight className="h-4 w-4" />
                </Link>
                <Link to="/auth?redirect=/" className="pf-btn-secondary px-6 py-3 text-sm">
                  <Gift className="h-4 w-4 text-emerald-600" />
                  使用兑换码 / 登录
                </Link>
              </div>
              <div className="pt-2 flex justify-center">
                <button
                  type="button"
                  onClick={handleManualSync}
                  disabled={syncing}
                  title={
                    lastSyncedAt
                      ? `最近同步 ${formatSyncTimeLabel(lastSyncedAt)}`
                      : '点击刷新实时在架模型'
                  }
                  className="inline-flex items-center gap-2 rounded-full border border-slate-900/[0.08] bg-white/90 px-3.5 py-1.5 text-xs text-slate-600 hover:border-[#2563EB]/40 transition-colors"
                >
                  <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                  <span className="pf-num font-medium">
                    {loadingStore && models.length === 0
                      ? '正在同步在架模型...'
                      : `实时在线 · ${imageModels.length} 款生图 + ${videoModels.length} 款视频模型`}
                  </span>
                  <RefreshCw
                    className={`h-3 w-3 text-slate-400 ${syncing ? 'animate-spin text-[#2563EB]' : ''}`}
                  />
                </button>
              </div>
            </div>
          </section>
        )}

        {/* SECTION 2: MINIMALIST REDEEM BAR + PACKAGES / MODEL PRICING */}
        <section id="store" className="border-b border-slate-900/[0.07] bg-[#F8F9FB]">
          <div className="mx-auto max-w-[1440px] px-4 py-10 sm:px-6 lg:px-8 space-y-6">
            {/* Inline 1-Row Activation Code Redemption Bar */}
            <div className="pf-panel p-3 sm:p-4 space-y-2.5">
              <form
                onSubmit={handleInlineRedeem}
                className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5"
              >
                <div className="relative flex-1">
                  <Gift className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-emerald-600" />
                  <input
                    type="text"
                    value={inlineCode}
                    onChange={(e) => {
                      setInlineCode(e.target.value.replace(/\s+/g, '').toUpperCase());
                      if (inlineError) setInlineError(null);
                    }}
                    placeholder="输入兑换码，立即充入积分或生图/视频额度..."
                    className="pf-input rounded-full pl-10 py-2.5 font-mono text-sm uppercase tracking-wider"
                  />
                </div>
                <button
                  type="submit"
                  disabled={inlineRedeeming}
                  className="pf-btn-primary py-2.5 px-6 text-sm whitespace-nowrap shrink-0"
                >
                  {inlineRedeeming ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      兑换中...
                    </>
                  ) : (
                    <span>立即兑换</span>
                  )}
                </button>
                {safeShopBuyUrl ? (
                  <a
                    href={safeShopBuyUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="pf-btn-secondary py-2.5 px-4 text-sm whitespace-nowrap shrink-0"
                  >
                    <span>去合作商城购码</span>
                    <ExternalLink className="h-3.5 w-3.5 text-[#2563EB]" />
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={() => openRedeemModal(null)}
                    className="pf-btn-secondary py-2.5 px-4 text-sm whitespace-nowrap shrink-0"
                  >
                    购码说明
                  </button>
                )}
              </form>

              {inlineError && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{inlineError}</span>
                </div>
              )}

              {inlineSuccess && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2 text-xs text-emerald-800">
                  <div className="flex items-center gap-2 font-semibold">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                    <span>
                      兑换成功（<code className="font-mono">{inlineSuccess.code}</code>）
                      {inlineSuccess.grantImageUnits > 0
                        ? ` · +${inlineSuccess.grantImageUnits.toLocaleString('zh-CN')} 张`
                        : ''}
                      {inlineSuccess.grantVideoSeconds > 0
                        ? ` · +${inlineSuccess.grantVideoSeconds.toLocaleString('zh-CN')} 秒`
                        : ''}
                      {inlineSuccess.creditedCents > 0
                        ? ` · ${formatCredits(inlineSuccess.creditedCents, true)}`
                        : ''}
                    </span>
                  </div>
                  <Link
                    to="/studio"
                    className="inline-flex items-center gap-1 font-semibold text-[#2563EB] hover:underline"
                  >
                    去创作 <ArrowRight className="h-3 w-3" />
                  </Link>
                </div>
              )}
            </div>

            {/* Clean 2-Tab Bar: Packages | Live Model Credits */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="inline-flex rounded-full border border-slate-900/[0.08] bg-white p-1 text-xs shadow-soft">
                <button
                  type="button"
                  onClick={() => setStoreTab('packages')}
                  className={`rounded-full px-4 py-1.5 font-semibold transition-all whitespace-nowrap ${
                    storeTab === 'packages'
                      ? 'bg-[#0B1220] text-white'
                      : 'text-slate-600 hover:text-[#0B1220]'
                  }`}
                >
                  算力与积分包 ({products.length})
                </button>
                <button
                  type="button"
                  onClick={() => setStoreTab('models')}
                  className={`rounded-full px-4 py-1.5 font-semibold transition-all whitespace-nowrap ${
                    storeTab === 'models'
                      ? 'bg-[#0B1220] text-white'
                      : 'text-slate-600 hover:text-[#0B1220]'
                  }`}
                >
                  在架模型积分 ({models.length})
                </button>
              </div>

              <button
                type="button"
                onClick={handleManualSync}
                disabled={syncing}
                className="inline-flex items-center gap-1.5 text-xs text-slate-500 hover:text-[#0B1220] transition-colors"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    justUpdated ? 'bg-emerald-500 animate-ping' : 'bg-emerald-500'
                  }`}
                />
                <span>{justUpdated ? '目录已更新' : '实时目录同步'}</span>
                <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin text-[#2563EB]' : ''}`} />
              </button>
            </div>

            {/* TAB 1: Compact 3-Column Compute & Credits Packages */}
            {storeTab === 'packages' ? (
              loadingStore && products.length === 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {[1, 2, 3].map((i) => (
                    <Skeleton key={i} className="h-44 w-full rounded-[20px]" />
                  ))}
                </div>
              ) : products.length === 0 ? (
                <div className="pf-panel p-8 text-center text-xs text-slate-500">
                  暂无公开套餐，可直接使用上方兑换码输入框核销入账。
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {products.map((prod) => {
                    const isVideo = prod.product_type === 'video_pack';
                    const isBalance = prod.product_type === 'balance_pack';
                    const mainGrant =
                      prod.product_type === 'image_pack'
                        ? `${prod.grant_image_units.toLocaleString('zh-CN')} 张`
                        : prod.product_type === 'video_pack'
                          ? `${prod.grant_video_seconds.toLocaleString('zh-CN')} 秒`
                          : formatCredits(prod.grant_balance_cents);
                    const grantSub =
                      prod.product_type === 'image_pack'
                        ? '高清生图额度'
                        : prod.product_type === 'video_pack'
                          ? '视频生成时长'
                          : '通用积分';
                    const hasBonusCredits =
                      isBalance && prod.grant_balance_cents > prod.price_cents;
                    const equityHint = isBalance
                      ? hasBonusCredits
                        ? '含赠送积分 · 全站可用'
                        : '通用积分 · 全站可用'
                      : '兑换码专享额度';
                    const scope = formatAllowedModelsSummary(
                      prod.allowed_models,
                      prod.allowed_model_names,
                      prod.allowed_model_items,
                    );
                    const activeItems = filterActiveAllowedItems(scope.items, models);

                    return (
                      <div
                        key={prod.id}
                        className="pf-panel pf-card-hover p-5 flex flex-col justify-between gap-4"
                      >
                        <div className="space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-bold text-[#0B1220] truncate">
                              {prod.name}
                            </h3>
                            <Badge
                              tone={isVideo ? 'cyan' : isBalance ? 'emerald' : 'blue'}
                              className="shrink-0"
                            >
                              {getProductTypeLabel(prod.product_type)}
                            </Badge>
                          </div>

                          <div className="flex items-baseline gap-2">
                            <span className="pf-num text-2xl sm:text-3xl font-extrabold text-[#0B1220]">
                              {mainGrant}
                            </span>
                            <span className="text-xs text-slate-500">{grantSub}</span>
                          </div>

                          <div className="flex items-center gap-1.5 overflow-hidden text-[11px] text-slate-500">
                            {scope.isAll ? (
                              <span className="rounded-full bg-[#F1F4F8] px-2.5 py-0.5 text-slate-600 truncate">
                                {universalScopeLabel}
                              </span>
                            ) : activeItems.length > 0 ? (
                              <>
                                {activeItems.slice(0, 2).map((m) => (
                                  <span
                                    key={m.id}
                                    className="rounded-full bg-[#F1F4F8] px-2 py-0.5 text-slate-700 truncate max-w-[130px]"
                                  >
                                    {m.name}
                                  </span>
                                ))}
                                {activeItems.length > 2 && (
                                  <span className="text-slate-400 shrink-0">
                                    +{activeItems.length - 2}
                                  </span>
                                )}
                              </>
                            ) : (
                              <span className="rounded-full bg-[#F1F4F8] px-2.5 py-0.5 text-slate-500">
                                在售模型同步中
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-3 pt-3 border-t border-slate-100">
                          <span
                            className={`text-xs font-medium truncate ${
                              hasBonusCredits ? 'text-emerald-700' : 'text-slate-500'
                            }`}
                          >
                            {equityHint}
                          </span>
                          <button
                            type="button"
                            onClick={() => openRedeemModal(prod)}
                            className="pf-btn-primary py-2 px-4 text-xs whitespace-nowrap shrink-0"
                          >
                            购码 / 兑换
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              /* TAB 2: Minimalist Live Model Credits Table */
              <div className="pf-panel overflow-hidden">
                {loadingStore && models.length === 0 ? (
                  <div className="p-5 space-y-2.5">
                    <Skeleton className="h-10 w-full" />
                    <Skeleton className="h-10 w-full" />
                    <Skeleton className="h-10 w-full" />
                  </div>
                ) : models.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    正在同步在架模型列表...
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs sm:text-sm">
                      <thead className="border-b border-slate-100 bg-[#F8F9FB] text-xs text-slate-500">
                        <tr>
                          <th className="px-5 py-3 font-semibold">模型</th>
                          <th className="px-4 py-3 font-semibold">类型</th>
                          <th className="px-4 py-3 font-semibold">积分消耗</th>
                          <th className="px-4 py-3 font-semibold">支持分辨率</th>
                          <th className="px-5 py-3 font-semibold text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {models.map((m) => {
                          const isVideo = m.unit_type === 'video';
                          const resList = getModelResolutions(m);
                          return (
                            <tr key={m.id} className="hover:bg-[#F8F9FB]/80 transition-colors">
                              <td className="px-5 py-3.5 whitespace-nowrap">
                                <div className="font-bold text-[#0B1220]">{m.name}</div>
                                <div className="font-mono text-[11px] text-slate-400">{m.id}</div>
                              </td>
                              <td className="px-4 py-3.5 whitespace-nowrap">
                                <Badge tone={isVideo ? 'cyan' : 'blue'}>
                                  {isVideo ? '视频' : '图像'}
                                </Badge>
                              </td>
                              <td className="px-4 py-3.5 whitespace-nowrap pf-num font-bold text-[#0B1220]">
                                {formatUnitCredits(
                                  m.price_per_unit_cents,
                                  m.unit_type,
                                  getModelUnitLabel(m),
                                )}
                              </td>
                              <td className="px-4 py-3.5">
                                <div className="flex flex-wrap gap-1">
                                  {resList.slice(0, 4).map((r) => (
                                    <span
                                      key={r}
                                      className="rounded-md bg-[#F1F4F8] px-2 py-0.5 pf-num text-[11px] text-slate-600"
                                    >
                                      {r}
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td className="px-5 py-3.5 whitespace-nowrap text-right">
                                <Link
                                  to={`/studio?model=${encodeURIComponent(m.id)}`}
                                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#2563EB] hover:underline"
                                >
                                  去创作 <ArrowRight className="h-3.5 w-3.5" />
                                </Link>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* SECTION 3: MINIMALIST FLOW INSPIRATION TEMPLATES (4 by default + expand toggle) */}
        <section id="inspirations" className="bg-white">
          <div className="mx-auto max-w-[1440px] px-4 py-10 sm:px-6 lg:px-8 space-y-5">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-lg sm:text-xl font-extrabold tracking-tight text-[#0B1220]">
                Flow 灵感模板
              </h2>
              {FLOW_TV_INSPIRATIONS.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllInspirations((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-[#F8F9FB] px-3.5 py-1.5 text-xs font-semibold text-slate-600 hover:text-[#0B1220] hover:bg-white transition-colors"
                >
                  {showAllInspirations ? (
                    <>
                      收起模板 <ChevronUp className="h-3.5 w-3.5" />
                    </>
                  ) : (
                    <>
                      展开全部 {FLOW_TV_INSPIRATIONS.length} 个{' '}
                      <ChevronDown className="h-3.5 w-3.5" />
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {visibleInspirations.map((item) => (
                <article
                  key={item.id}
                  className="group pf-panel pf-card-hover overflow-hidden flex flex-col"
                >
                  <InspirationCover item={item} />
                  <div className="p-4 flex-1 flex flex-col justify-between gap-3">
                    <div className="space-y-1.5">
                      <h3 className="text-sm font-bold text-[#0B1220] truncate">{item.title}</h3>
                      <p className="text-xs text-slate-500 line-clamp-2 leading-relaxed">
                        {item.prompt}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleUseInspiration(item)}
                      className="inline-flex items-center justify-between w-full rounded-xl bg-[#F8F9FB] border border-slate-900/[0.06] px-3 py-2 text-xs font-semibold text-[#0B1220] hover:bg-[#0B1220] hover:text-white transition-colors"
                    >
                      <span>用此灵感创作</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>
      </main>

      <PublicFooter />

      {/* Minimalist Pure Activation-Code Modal */}
      <CheckoutModal
        open={redeemModalOpen}
        onClose={closeRedeemModal}
        product={checkoutProduct}
        paymentMethods={paymentMethods}
        redeemShop={publicCfg.redeemShop}
        liveModels={models}
        onOrderCompleted={() => void refreshStore()}
      />

      {/* Quick Create Flow Project Modal */}
      <Modal
        open={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        title="新建 Flow 创作项目"
        subtitle="创建专属画布、@素材库与分镜时间轴"
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleCreateProjectSubmit} className="space-y-4">
          <div>
            <label className="pf-label" htmlFor="new_flow_proj_title">
              项目名称
            </label>
            <input
              id="new_flow_proj_title"
              type="text"
              required
              maxLength={80}
              value={newProjTitle}
              onChange={(e) => setNewProjTitle(e.target.value)}
              placeholder="例：夏季新品香水商业短片"
              className="pf-input"
            />
          </div>

          <div>
            <label className="pf-label">画面比例</label>
            <div className="grid grid-cols-3 gap-2">
              {FLOW_ASPECT_RATIOS.filter(
                (r) => r.id === '16:9' || r.id === '9:16' || r.id === '1:1',
              ).map((ratio) => {
                const active = newProjRatio === ratio.id;
                return (
                  <button
                    key={ratio.id}
                    type="button"
                    onClick={() => setNewProjRatio(ratio.id)}
                    className={`rounded-xl border px-3 py-2 text-left transition-all ${
                      active
                        ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8]'
                        : 'border-slate-200 bg-[#F8F9FB] text-slate-700 hover:bg-white'
                    }`}
                  >
                    <div className="pf-num text-xs font-bold">{ratio.shortLabel}</div>
                    <div className="text-[10.5px] opacity-75 truncate">{ratio.label}</div>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="pf-label" htmlFor="new_flow_proj_desc">
              备注（可选）
            </label>
            <input
              id="new_flow_proj_desc"
              type="text"
              maxLength={200}
              value={newProjDesc}
              onChange={(e) => setNewProjDesc(e.target.value)}
              placeholder="简短记录主题或风格..."
              className="pf-input text-xs"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setCreateModalOpen(false)}
              className="pf-btn-secondary py-2 text-xs"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={creatingProj}
              className="pf-btn-primary py-2 px-5 text-xs"
            >
              {creatingProj ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  创建中...
                </>
              ) : (
                <>
                  <Clapperboard className="h-3.5 w-3.5" />
                  创建并进入画布
                </>
              )}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
