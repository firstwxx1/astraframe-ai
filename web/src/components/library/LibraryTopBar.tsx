import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CheckSquare,
  Code2,
  Film,
  FolderOpen,
  Gift,
  Grid2x2,
  Grid3x3,
  Home,
  Image as ImageIcon,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  ListFilter,
  MoreVertical,
  PanelLeftOpen,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { formatCredits } from '@/lib/format';
import type { AuthOrg, LibrarySourceFilter, LibraryView } from '@/types/api';

export type LibraryDensity = 'large' | 'standard' | 'compact';

export interface LibraryTopBarProps {
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onOpenMobileDrawer: () => void;
  view: LibraryView;
  onSelectView: (view: LibraryView) => void;
  sourceFilter: LibrarySourceFilter;
  onChangeSourceFilter: (source: LibrarySourceFilter) => void;
  density: LibraryDensity;
  onChangeDensity: (density: LibraryDensity) => void;
  searchQuery: string;
  onChangeSearchQuery: (q: string) => void;
  selectMode: boolean;
  onToggleSelectMode: () => void;
  selectedCount: number;
  onOpenRedeemModal: () => void;
  org: AuthOrg | null;
}

type TopBarPopover = 'search' | 'filter' | 'more' | 'account' | null;

const QUICK_VIEW_OPTIONS: Array<{ key: Exclude<LibraryView, 'trash'>; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'image', label: '图像' },
  { key: 'video', label: '视频' },
  { key: 'favorites', label: '收藏' },
];

const SOURCE_OPTIONS: Array<{ key: LibrarySourceFilter; label: string }> = [
  { key: 'all', label: '全部来源' },
  { key: 'flow', label: 'Flow 工作室' },
  { key: 'batch', label: '批量生图' },
];

const DENSITY_OPTIONS: Array<{
  key: LibraryDensity;
  label: string;
  icon: typeof Grid2x2;
}> = [
  { key: 'large', label: '大卡片', icon: Grid2x2 },
  { key: 'standard', label: '标准', icon: Grid3x3 },
  { key: 'compact', label: '紧凑', icon: LayoutGrid },
];

export function LibraryTopBar({
  sidebarCollapsed,
  onExpandSidebar,
  onOpenMobileDrawer,
  view,
  onSelectView,
  sourceFilter,
  onChangeSourceFilter,
  density,
  onChangeDensity,
  searchQuery,
  onChangeSearchQuery,
  selectMode,
  onToggleSelectMode,
  selectedCount,
  onOpenRedeemModal,
  org,
}: LibraryTopBarProps) {
  const [openPopover, setOpenPopover] = useState<TopBarPopover>(null);

  const searchBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchPopoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const filterBtnRef = useRef<HTMLButtonElement | null>(null);
  const filterPopoverRef = useRef<HTMLDivElement | null>(null);

  const moreContainerRef = useRef<HTMLDivElement | null>(null);
  const accountContainerRef = useRef<HTMLDivElement | null>(null);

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
      if (e.isComposing || e.keyCode === 229) return;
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

  const hasSearchActive = searchQuery.trim().length > 0;
  const hasSourceActive = sourceFilter !== 'all';
  const avatarInitial = (org?.name?.trim().charAt(0) || 'U').toUpperCase();

  return (
    <header className="sticky top-0 z-30 h-14 px-3 sm:px-5 bg-gradient-to-b from-[#F8F9FB]/95 via-[#F8F9FB]/75 to-transparent">
      <div className="grid h-full w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        {/* Left Wing */}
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
                data-testid="library-sidebar-expand-btn"
                title="展开侧边栏"
                aria-label="展开侧边栏"
                className="hidden lg:inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}

            <button
              type="button"
              onClick={onOpenMobileDrawer}
              data-testid="library-mobile-drawer-btn"
              title="打开作品库目录与文件夹"
              aria-label="打开作品库目录与文件夹"
              className="inline-flex lg:hidden h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
            >
              <FolderOpen className="h-4 w-4" />
            </button>

            <Link
              to="/"
              title="返回项目大厅"
              aria-label="返回项目大厅"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
            >
              <Home className="h-4 w-4" />
            </Link>

            <span className="truncate px-1 text-[13px] font-semibold text-[#0B1220]">
              作品库
            </span>
          </div>

          {selectedCount > 0 && (
            <span
              data-testid="library-topbar-selected-badge"
              className="hidden sm:inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-full border border-[#2563EB]/25 bg-[#EEF2FF]/90 px-2.5 py-1 text-[11px] font-semibold text-[#1D4ED8] shadow-soft pf-num"
            >
              已选 {selectedCount} 项
            </span>
          )}
        </div>

        {/* Center Signature Floating Pill */}
        <div className="justify-self-center relative">
          <div
            role="toolbar"
            aria-label="作品库筛选与管理"
            data-testid="library-topbar-center-pill"
            className="inline-flex items-center gap-0.5 rounded-full border border-slate-900/[0.08] bg-white/95 p-1 shadow-panel backdrop-blur-xl"
          >
            {/* 1. Search Popover Toggle */}
            <button
              ref={searchBtnRef}
              type="button"
              onClick={() => setOpenPopover((prev) => (prev === 'search' ? null : 'search'))}
              data-testid="library-search-toggle-btn"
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

            {/* 2. Quick Type/Status Pills OR Trash Indicator */}
            {view === 'trash' ? (
              <div className="inline-flex items-center gap-1 px-1">
                <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-rose-50 px-2.5 text-xs font-semibold text-rose-700 whitespace-nowrap">
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  <span>回收站</span>
                </span>
                <button
                  type="button"
                  onClick={() => onSelectView('all')}
                  data-testid="library-exit-trash-btn"
                  className="inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220] whitespace-nowrap"
                >
                  返回全部
                </button>
              </div>
            ) : (
              <div className="inline-flex items-center gap-0.5">
                {QUICK_VIEW_OPTIONS.map((opt) => {
                  const active = view === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => onSelectView(opt.key)}
                      data-testid={`library-quick-view-${opt.key}`}
                      aria-pressed={active}
                      className={`inline-flex h-8 items-center justify-center whitespace-nowrap shrink-0 rounded-full px-2.5 sm:px-3 text-xs font-semibold transition-all ${
                        active
                          ? 'bg-[#0B1220] text-white shadow-soft'
                          : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}

            <span aria-hidden="true" className="h-4 w-px bg-slate-200/80 mx-0.5 shrink-0" />

            {/* 3. Source & Density Popover Toggle */}
            <button
              ref={filterBtnRef}
              type="button"
              onClick={() => setOpenPopover((prev) => (prev === 'filter' ? null : 'filter'))}
              data-testid="library-filter-toggle-btn"
              title="来源筛选与卡片密度"
              aria-label="来源筛选与卡片密度"
              aria-expanded={openPopover === 'filter'}
              className={`relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all ${
                openPopover === 'filter'
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : hasSourceActive
                    ? 'bg-[#EEF2FF] text-[#2563EB]'
                    : 'text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <ListFilter className="h-4 w-4" />
              {hasSourceActive && (
                <span
                  aria-hidden="true"
                  className={`absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full ${
                    openPopover === 'filter' ? 'bg-sky-300' : 'bg-[#2563EB]'
                  }`}
                />
              )}
            </button>

            <span aria-hidden="true" className="h-4 w-px bg-slate-200/80 mx-0.5 shrink-0" />

            {/* 4. Multi-Select Mode Toggle */}
            <button
              type="button"
              onClick={onToggleSelectMode}
              data-testid="library-select-mode-btn"
              aria-pressed={selectMode}
              title={selectMode ? '退出多选模式' : '开启多选批量管理'}
              className={`inline-flex h-8 items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2.5 text-xs font-semibold transition-all ${
                selectMode
                  ? 'bg-[#0B1220] text-white shadow-soft'
                  : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
              }`}
            >
              <CheckSquare className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">多选</span>
            </button>
          </div>

          {/* Floating Search Popover */}
          {openPopover === 'search' && (
            <div
              ref={searchPopoverRef}
              data-flow-popover="library-search"
              className="absolute left-1/2 top-full mt-2 z-40 w-[min(90vw,340px)] -translate-x-1/2 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-2 shadow-modal backdrop-blur-xl"
            >
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-slate-400" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => onChangeSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setOpenPopover(null);
                    }
                  }}
                  placeholder="搜索提示词、模型、批次或项目..."
                  aria-label="搜索作品关键词"
                  data-testid="library-search-input"
                  className="w-full rounded-xl border border-slate-900/[0.10] bg-[#F8F9FB] py-2 pl-8 pr-8 text-xs text-[#0B1220] placeholder:text-slate-400 transition-all focus:border-[#2563EB] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]/15"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => onChangeSearchQuery('')}
                    aria-label="清空搜索"
                    data-testid="library-search-clear-btn"
                    className="absolute right-2 rounded-full p-1 text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-[#0B1220]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Floating Source & Density Popover */}
          {openPopover === 'filter' && (
            <div
              ref={filterPopoverRef}
              data-flow-popover="library-filter"
              className="absolute left-1/2 top-full mt-2 z-40 w-[min(90vw,296px)] -translate-x-1/2 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-3.5 shadow-modal backdrop-blur-xl space-y-3.5"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold tracking-wide text-slate-500">
                    来源筛选
                  </span>
                  {hasSourceActive && (
                    <button
                      type="button"
                      onClick={() => onChangeSourceFilter('all')}
                      className="text-[11px] font-medium text-[#2563EB] hover:underline"
                    >
                      重置
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {SOURCE_OPTIONS.map((opt) => {
                    const active = sourceFilter === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => onChangeSourceFilter(opt.key)}
                        data-testid={`library-source-${opt.key}`}
                        className={`inline-flex items-center justify-center rounded-full px-2 py-1.5 text-xs font-semibold transition-all whitespace-nowrap ${
                          active
                            ? 'bg-[#0B1220] text-white shadow-soft'
                            : 'bg-[#F8F9FB] text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                        }`}
                      >
                        {opt.label}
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
                    const active = density === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => onChangeDensity(opt.key)}
                        data-testid={`library-density-${opt.key}`}
                        className={`inline-flex items-center justify-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-semibold transition-all whitespace-nowrap ${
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

        {/* Right Wing: Credits Pill, More Menu, Account Avatar */}
        <div className="flex items-center gap-1 justify-self-end">
          {/* Compact Credits Pill */}
          <button
            type="button"
            onClick={onOpenRedeemModal}
            data-testid="library-redeem-btn"
            title="点击输入兑换码补充积分"
            className="inline-flex items-center whitespace-nowrap shrink-0 rounded-full border border-slate-900/[0.08] bg-white/90 px-2.5 h-8 text-xs font-semibold text-[#0B1220] shadow-soft transition-all hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60"
          >
            <span className="pf-num">{org ? formatCredits(org.balance_cents) : '兑换码'}</span>
          </button>

          {/* More Menu */}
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
                data-flow-popover="library-topbar-more"
                className="absolute right-0 top-full mt-2 z-40 w-48 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-1.5 shadow-modal backdrop-blur-xl"
              >
                <Link
                  to="/studio"
                  onClick={() => setOpenPopover(null)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                  <span>Flow 工作室</span>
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

          {/* Account Avatar & Three-Asset Quota Popover */}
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
                data-flow-popover="library-topbar-account"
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

export default LibraryTopBar;
