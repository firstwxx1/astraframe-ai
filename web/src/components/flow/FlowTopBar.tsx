import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Clapperboard,
  Code2,
  Film,
  FolderOpen,
  Gift,
  Grid2x2,
  Grid3x3,
  Heart,
  Home,
  Image as ImageIcon,
  Images,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  ListFilter,
  MoreVertical,
  PanelLeftOpen,
  Plus,
  Search,
  Wand2,
  X,
} from 'lucide-react';
import { formatCredits } from '@/lib/format';
import type { AuthOrg } from '@/types/api';
import type { FlowProject } from '@/types/flow';

export type FlowStudioTab = 'feed' | 'scenebuilder' | 'assets' | 'storyboard';
export type FlowFeedFilterTab = 'all' | 'video' | 'image' | 'favorite';
export type FlowFeedDensity = 'large' | 'standard' | 'compact';

export interface FlowTopBarProps {
  project: FlowProject | null;
  projectsCount: number;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  activeTab: FlowStudioTab;
  onChangeTab: (tab: FlowStudioTab) => void;
  onRenameProject: (title: string) => Promise<void>;
  onToggleProjectsDrawer: () => void;
  onOpenRedeemModal: () => void;
  onCreateQuickProject?: () => void;
  jobsCount: number;
  clipsCount: number;
  assetsCount: number;
  hasActiveTasks?: boolean;
  org: AuthOrg | null;
  feedSearchQuery: string;
  onChangeFeedSearchQuery: (q: string) => void;
  feedFilterTab: FlowFeedFilterTab;
  onChangeFeedFilterTab: (tab: FlowFeedFilterTab) => void;
  feedDensity: FlowFeedDensity;
  onChangeFeedDensity: (d: FlowFeedDensity) => void;
}

type TopBarPopover = 'search' | 'filter' | 'more' | 'account' | null;

const FILTER_OPTIONS: Array<{ key: FlowFeedFilterTab; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'video', label: '视频' },
  { key: 'image', label: '图像' },
  { key: 'favorite', label: '仅收藏' },
];

const DENSITY_OPTIONS: Array<{
  key: FlowFeedDensity;
  label: string;
  icon: typeof Grid2x2;
}> = [
  { key: 'large', label: '大卡片', icon: Grid2x2 },
  { key: 'standard', label: '标准', icon: Grid3x3 },
  { key: 'compact', label: '紧凑', icon: LayoutGrid },
];

export function FlowTopBar({
  project,
  projectsCount,
  sidebarCollapsed,
  onExpandSidebar,
  activeTab,
  onChangeTab,
  onRenameProject,
  onToggleProjectsDrawer,
  onOpenRedeemModal,
  onCreateQuickProject,
  jobsCount,
  clipsCount,
  assetsCount,
  hasActiveTasks = false,
  org,
  feedSearchQuery,
  onChangeFeedSearchQuery,
  feedFilterTab,
  onChangeFeedFilterTab,
  feedDensity,
  onChangeFeedDensity,
}: FlowTopBarProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(project?.title ?? '');
  const [savingTitle, setSavingTitle] = useState(false);
  const [openPopover, setOpenPopover] = useState<TopBarPopover>(null);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurCommitRef = useRef(false);

  const searchBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchPopoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const filterBtnRef = useRef<HTMLButtonElement | null>(null);
  const filterPopoverRef = useRef<HTMLDivElement | null>(null);

  const moreContainerRef = useRef<HTMLDivElement | null>(null);
  const accountContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!editingTitle) {
      setTitleDraft(project?.title ?? '');
    }
  }, [project?.id, project?.title, editingTitle]);

  useEffect(() => {
    if (editingTitle) {
      skipBlurCommitRef.current = false;
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  useEffect(() => {
    if (openPopover === 'search') {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
    }
  }, [openPopover]);

  useEffect(() => {
    if (!openPopover) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;

      if (openPopover === 'search') {
        if (
          searchBtnRef.current?.contains(target) ||
          searchPopoverRef.current?.contains(target)
        ) {
          return;
        }
      } else if (openPopover === 'filter') {
        if (
          filterBtnRef.current?.contains(target) ||
          filterPopoverRef.current?.contains(target)
        ) {
          return;
        }
      } else if (openPopover === 'more') {
        if (moreContainerRef.current?.contains(target)) {
          return;
        }
      } else if (openPopover === 'account') {
        if (accountContainerRef.current?.contains(target)) {
          return;
        }
      }

      setOpenPopover(null);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenPopover(null);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openPopover]);

  const startEditingTitle = () => {
    if (!project || savingTitle) return;
    setTitleDraft(project.title);
    setEditingTitle(true);
  };

  const cancelEditingTitle = () => {
    skipBlurCommitRef.current = true;
    setTitleDraft(project?.title ?? '');
    setEditingTitle(false);
  };

  const commitTitle = async () => {
    if (!project || savingTitle) return;
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === project.title) {
      setTitleDraft(project.title);
      setEditingTitle(false);
      return;
    }
    setSavingTitle(true);
    try {
      await onRenameProject(trimmed);
      setEditingTitle(false);
    } finally {
      setSavingTitle(false);
    }
  };

  const hasSearchActive = feedSearchQuery.trim().length > 0;
  const hasFilterActive = feedFilterTab !== 'all';
  const isFilterHighlight = activeTab === 'feed' && hasFilterActive;
  const avatarInitial = (org?.name?.trim().charAt(0) || 'U').toUpperCase();

  return (
    <header className="sticky top-0 z-30 h-14 px-3 sm:px-5 bg-gradient-to-b from-[#F8F9FB]/95 via-[#F8F9FB]/75 to-transparent">
      <div className="grid h-full w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        {/* Left Wing: Compact controls only when sidebarCollapsed or < lg; subtle active status otherwise */}
        <div className="flex items-center gap-1.5 min-w-0 justify-self-start">
          <div
            className={
              sidebarCollapsed
                ? 'flex items-center gap-1 min-w-0'
                : 'flex lg:hidden items-center gap-1 min-w-0'
            }
          >
            {sidebarCollapsed && (
              <button
                type="button"
                onClick={onExpandSidebar}
                data-testid="flow-sidebar-expand-btn"
                title="展开侧边栏"
                aria-label="展开侧边栏"
                className="hidden lg:inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}

            <Link
              to="/"
              title="返回项目大厅"
              aria-label="返回项目大厅"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
            >
              <Home className="h-4 w-4" />
            </Link>

            <div className="min-w-0 max-w-[140px] sm:max-w-[200px]">
              {editingTitle ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    skipBlurCommitRef.current = true;
                    void commitTitle();
                  }}
                >
                  <input
                    ref={titleInputRef}
                    type="text"
                    maxLength={80}
                    value={titleDraft}
                    disabled={savingTitle}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onBlur={() => {
                      if (skipBlurCommitRef.current) {
                        skipBlurCommitRef.current = false;
                        return;
                      }
                      void commitTitle();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelEditingTitle();
                      }
                    }}
                    aria-label="编辑项目标题"
                    className="w-32 sm:w-44 rounded-lg border border-[#2563EB] bg-white px-2 py-1 text-[13px] font-semibold text-[#0B1220] shadow-soft focus:outline-none focus:ring-2 focus:ring-[#2563EB]/20"
                  />
                </form>
              ) : (
                <button
                  type="button"
                  onClick={startEditingTitle}
                  onDoubleClick={startEditingTitle}
                  disabled={!project}
                  title={project ? `${project.title}（点击重命名）` : '加载项目中...'}
                  className="flex w-full min-w-0 items-center rounded-lg px-2 py-1 text-left transition-colors hover:bg-white/90 hover:shadow-soft disabled:cursor-default disabled:hover:bg-transparent disabled:hover:shadow-none"
                >
                  <span className="truncate text-[13px] font-semibold text-[#0B1220]">
                    {project ? project.title : '加载项目中...'}
                  </span>
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onToggleProjectsDrawer}
              title={projectsCount > 0 ? `切换项目（共 ${projectsCount} 个）` : '切换项目'}
              aria-label="切换项目"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
            >
              <MoreVertical className="h-4 w-4" />
            </button>
          </div>

          {hasActiveTasks && (
            <span
              title="当前有进行中的云端渲染或导出任务"
              className="hidden sm:inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full border border-[#2563EB]/20 bg-white/90 px-2.5 py-1 text-[11px] font-semibold text-[#2563EB] shadow-soft backdrop-blur-md"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#2563EB] animate-pulse" />
              <span>渲染中</span>
            </span>
          )}
        </div>

        {/* Center: Signature Flow Floating Icon Pill */}
        <div className="justify-self-center relative">
          <div
            role="toolbar"
            aria-label="工作室视图与筛选"
            data-testid="flow-topbar-center-pill"
            className="inline-flex items-center gap-0.5 rounded-full border border-slate-900/[0.08] bg-white/95 p-1 shadow-panel backdrop-blur-xl"
          >
            {/* 1. Search Toggle */}
            <button
              ref={searchBtnRef}
              type="button"
              onClick={() => setOpenPopover((prev) => (prev === 'search' ? null : 'search'))}
              data-testid="flow-search-toggle-btn"
              title="搜索作品"
              aria-label="搜索作品"
              aria-expanded={openPopover === 'search'}
              className={`relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all ${
                openPopover === 'search'
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : hasSearchActive
                    ? 'bg-[#EEF2FF] text-[#2563EB]'
                    : 'text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <Search className="h-4 w-4" />
              {hasSearchActive && openPopover !== 'search' && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[#2563EB]"
                />
              )}
            </button>

            <span aria-hidden="true" className="h-4 w-px bg-slate-200/80 mx-0.5 shrink-0" />

            {/* 2. 成片流 (Feed) */}
            <button
              type="button"
              onClick={() => onChangeTab('feed')}
              data-testid="flow-tab-feed"
              title={jobsCount > 0 ? `成片流（${jobsCount}）` : '成片流'}
              aria-label="成片流"
              aria-pressed={activeTab === 'feed'}
              className={`inline-flex h-8 w-8 sm:w-auto sm:px-2.5 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-xs font-semibold transition-all ${
                activeTab === 'feed'
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">成片</span>
            </button>

            {/* 3. 素材库 (Assets) */}
            <button
              type="button"
              onClick={() => onChangeTab('assets')}
              data-testid="flow-tab-assets"
              title={assetsCount > 0 ? `素材库（${assetsCount}）` : '素材库'}
              aria-label="素材库"
              aria-pressed={activeTab === 'assets'}
              className={`inline-flex h-8 w-8 sm:w-auto sm:px-2.5 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-xs font-semibold transition-all ${
                activeTab === 'assets'
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">素材</span>
            </button>

            {/* 4. 分镜时间轴 (Scenebuilder) */}
            <button
              type="button"
              onClick={() => onChangeTab('scenebuilder')}
              data-testid="flow-tab-scenebuilder"
              title={clipsCount > 0 ? `分镜时间轴（${clipsCount}）` : '分镜时间轴'}
              aria-label="分镜时间轴"
              aria-pressed={activeTab === 'scenebuilder'}
              className={`inline-flex h-8 w-8 sm:w-auto sm:px-2.5 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-xs font-semibold transition-all ${
                activeTab === 'scenebuilder'
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <Clapperboard className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">分镜</span>
            </button>

            {/* 5. AI 剧本拆镜 (Storyboard) */}
            <button
              type="button"
              onClick={() => onChangeTab('storyboard')}
              data-testid="flow-tab-storyboard"
              title="AI 剧本拆镜"
              aria-label="AI 剧本拆镜"
              aria-pressed={activeTab === 'storyboard'}
              className={`inline-flex h-8 w-8 sm:w-auto sm:px-2.5 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-xs font-semibold transition-all ${
                activeTab === 'storyboard'
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <Wand2 className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">拆镜</span>
            </button>

            <span aria-hidden="true" className="h-4 w-px bg-slate-200/80 mx-0.5 shrink-0" />

            {/* 6. Filter & Density Toggle */}
            <button
              ref={filterBtnRef}
              type="button"
              onClick={() => setOpenPopover((prev) => (prev === 'filter' ? null : 'filter'))}
              data-testid="flow-filter-toggle-btn"
              title="筛选与视图密度"
              aria-label="筛选与视图密度"
              aria-expanded={openPopover === 'filter'}
              className={`relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all ${
                openPopover === 'filter'
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : isFilterHighlight
                    ? 'bg-[#EEF2FF] text-[#2563EB]'
                    : 'text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <ListFilter className="h-4 w-4" />
              {isFilterHighlight && (
                <span
                  aria-hidden="true"
                  className={`absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full ${
                    openPopover === 'filter' ? 'bg-sky-300' : 'bg-[#2563EB]'
                  }`}
                />
              )}
            </button>
          </div>

          {/* Floating Search Popover */}
          {openPopover === 'search' && (
            <div
              ref={searchPopoverRef}
              data-flow-popover="feed-search"
              className="absolute left-1/2 top-full mt-2 z-40 w-[min(90vw,320px)] -translate-x-1/2 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-2 shadow-modal backdrop-blur-xl"
            >
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-slate-400" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={feedSearchQuery}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    onChangeFeedSearchQuery(nextVal);
                    if (nextVal.trim() && activeTab !== 'feed') {
                      onChangeTab('feed');
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setOpenPopover(null);
                    }
                  }}
                  placeholder="搜索提示词、模型或运镜..."
                  aria-label="搜索作品关键词"
                  className="w-full rounded-xl border border-slate-900/[0.10] bg-[#F8F9FB] py-2 pl-8 pr-8 text-xs text-[#0B1220] placeholder:text-slate-400 transition-all focus:border-[#2563EB] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]/15"
                />
                {feedSearchQuery && (
                  <button
                    type="button"
                    onClick={() => onChangeFeedSearchQuery('')}
                    aria-label="清空搜索"
                    className="absolute right-2 rounded-full p-1 text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-[#0B1220]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Floating Filter & Density Popover */}
          {openPopover === 'filter' && (
            <div
              ref={filterPopoverRef}
              data-flow-popover="feed-filter"
              className="absolute left-1/2 top-full mt-2 z-40 w-[min(90vw,288px)] -translate-x-1/2 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-3.5 shadow-modal backdrop-blur-xl space-y-3.5"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold tracking-wide text-slate-500">
                    类型筛选
                  </span>
                  {hasFilterActive && (
                    <button
                      type="button"
                      onClick={() => onChangeFeedFilterTab('all')}
                      className="text-[11px] font-medium text-[#2563EB] hover:underline"
                    >
                      重置
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {FILTER_OPTIONS.map((opt) => {
                    const active = feedFilterTab === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => {
                          onChangeFeedFilterTab(opt.key);
                          if (activeTab !== 'feed') {
                            onChangeTab('feed');
                          }
                        }}
                        className={`inline-flex items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-all ${
                          active
                            ? 'bg-[#0B1220] text-white shadow-soft'
                            : 'bg-[#F8F9FB] text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                        }`}
                      >
                        {opt.key === 'favorite' && (
                          <Heart
                            className={`h-3 w-3 ${
                              active ? 'fill-rose-400 text-rose-400' : 'text-rose-500'
                            }`}
                          />
                        )}
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="h-px bg-slate-100" />

              <div className="space-y-2">
                <span className="block text-[11px] font-semibold tracking-wide text-slate-500">
                  卡片密度
                </span>
                <div className="grid grid-cols-3 gap-1.5">
                  {DENSITY_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const active = feedDensity === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => {
                          onChangeFeedDensity(opt.key);
                          if (activeTab !== 'feed') {
                            onChangeTab('feed');
                          }
                        }}
                        className={`inline-flex items-center justify-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-semibold transition-all ${
                          active
                            ? 'bg-[#0B1220] text-white shadow-soft'
                            : 'bg-[#F8F9FB] text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0" />
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right Wing: Minimal Flow Actions (+, Credits, ⋮, Avatar) */}
        <div className="flex items-center gap-1 justify-self-end">
          {/* Quick New/Switch Project */}
          <button
            type="button"
            onClick={onCreateQuickProject ?? onToggleProjectsDrawer}
            title="新建或切换项目"
            aria-label="新建或切换项目"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
          >
            <Plus className="h-4 w-4" />
          </button>

          {/* Compact Credits Pill */}
          <button
            type="button"
            onClick={onOpenRedeemModal}
            data-testid="flow-redeem-btn"
            title="点击输入兑换码补充积分"
            className="inline-flex items-center whitespace-nowrap shrink-0 rounded-full border border-slate-900/[0.08] bg-white/90 px-2.5 h-8 text-xs font-semibold text-[#0B1220] shadow-soft transition-all hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60"
          >
            <span className="pf-num">{org ? formatCredits(org.balance_cents) : '兑换码'}</span>
          </button>

          {/* More Tools Menu */}
          <div ref={moreContainerRef} className="relative">
            <button
              type="button"
              onClick={() => setOpenPopover((prev) => (prev === 'more' ? null : 'more'))}
              aria-label="更多工具"
              title="更多工具"
              aria-expanded={openPopover === 'more'}
              className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors ${
                openPopover === 'more'
                  ? 'bg-white text-[#0B1220] shadow-soft'
                  : 'text-slate-600 hover:bg-white hover:text-[#0B1220] hover:shadow-soft'
              }`}
            >
              <MoreVertical className="h-4 w-4" />
            </button>

            {openPopover === 'more' && (
              <div
                data-flow-popover="topbar-more"
                className="absolute right-0 top-full mt-2 z-40 w-48 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-1.5 shadow-modal backdrop-blur-xl"
              >
                <Link
                  to="/library"
                  onClick={() => setOpenPopover(null)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Images className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                  <span>作品库</span>
                </Link>

                <Link
                  to="/console/batch"
                  onClick={() => setOpenPopover(null)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Layers className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>批量生图</span>
                </Link>

                <Link
                  to="/docs"
                  onClick={() => setOpenPopover(null)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Code2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>开放 API 文档</span>
                </Link>

                <div className="my-1 h-px bg-slate-100" />

                <Link
                  to="/console"
                  onClick={() => setOpenPopover(null)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <LayoutDashboard className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>用户控制台</span>
                </Link>

                <Link
                  to="/console/billing"
                  onClick={() => setOpenPopover(null)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Gift className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                  <span>兑换码中心</span>
                </Link>
              </div>
            )}
          </div>

          {/* User Avatar & Three-Asset Quota Popover */}
          <div ref={accountContainerRef} className="relative">
            <button
              type="button"
              onClick={() => setOpenPopover((prev) => (prev === 'account' ? null : 'account'))}
              aria-label="账户与额度"
              title="账户与额度"
              aria-expanded={openPopover === 'account'}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#0B1220] text-xs font-bold text-white shadow-soft transition-all hover:bg-[#1E293B]"
            >
              {avatarInitial}
            </button>

            {openPopover === 'account' && (
              <div
                data-flow-popover="topbar-account"
                className="absolute right-0 top-full mt-2 z-40 w-64 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-3.5 shadow-modal backdrop-blur-xl space-y-3"
              >
                <div className="flex items-center gap-2.5">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#0B1220] text-xs font-bold text-white">
                    {avatarInitial}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-bold text-[#0B1220]">
                      {org?.name || '创作空间'}
                    </p>
                    <p className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-[#059669] font-medium">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#059669]" />
                      算力账户已就绪
                    </p>
                  </div>
                </div>

                {/* Three-Asset Breakdown */}
                <div className="rounded-xl border border-slate-900/[0.06] bg-[#F8F9FB] p-2.5 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">当前积分</span>
                    <span className="pf-num font-bold text-[#0B1220]">
                      {formatCredits(org?.balance_cents ?? 0)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-slate-500">
                      <ImageIcon className="h-3.5 w-3.5 text-[#2563EB]" />
                      图片张数
                    </span>
                    <span className="pf-num font-semibold text-[#0B1220]">
                      {(org?.image_quota_remaining ?? 0).toLocaleString('zh-CN')} 张
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-slate-500">
                      <Film className="h-3.5 w-3.5 text-[#059669]" />
                      视频秒数
                    </span>
                    <span className="pf-num font-semibold text-[#059669]">
                      {(org?.video_seconds_remaining ?? 0).toLocaleString('zh-CN')} 秒
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setOpenPopover(null);
                      onOpenRedeemModal();
                    }}
                    className="inline-flex items-center justify-center gap-1 rounded-full bg-[#0B1220] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B]"
                  >
                    <Gift className="h-3.5 w-3.5" />
                    输入兑换码
                  </button>
                  <Link
                    to="/console"
                    onClick={() => setOpenPopover(null)}
                    className="inline-flex items-center justify-center gap-1 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
                  >
                    进入控制台
                  </Link>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}

export default FlowTopBar;
