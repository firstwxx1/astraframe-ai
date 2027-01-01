import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Code2,
  Film,
  Gift,
  History,
  Home,
  Image as ImageIcon,
  Images,
  Layers,
  LayoutDashboard,
  MoreVertical,
  PanelLeftOpen,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { formatCredits } from '@/lib/format';
import type { AuthOrg, BatchJob } from '@/types/api';

export type BatchItemFilter = 'all' | 'succeeded' | 'active' | 'failed';

export interface BatchTopBarProps {
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  activeBatch: BatchJob | null;
  itemFilter: BatchItemFilter;
  onChangeItemFilter: (filter: BatchItemFilter) => void;
  counts: { all: number; succeeded: number; active: number; failed: number };
  onNewBatch: () => void;
  onOpenMobileHistory: () => void;
  onDownloadZip: (batch: BatchJob) => void;
  onRetryFailed: () => void;
  onCancelBatch: () => void;
  actionBusy: 'cancel' | 'retry' | null;
  onOpenRedeemModal: () => void;
  org: AuthOrg | null;
  loading?: boolean;
  searchQuery?: string;
  onChangeSearchQuery?: (q: string) => void;
}

type TopBarPopover = 'search' | 'more' | 'account' | null;

export function BatchTopBar({
  sidebarCollapsed,
  onExpandSidebar,
  activeBatch,
  itemFilter,
  onChangeItemFilter,
  counts,
  onNewBatch,
  onOpenMobileHistory,
  onOpenRedeemModal,
  org,
  loading = false,
  searchQuery = '',
  onChangeSearchQuery,
}: BatchTopBarProps) {
  const [openPopover, setOpenPopover] = useState<TopBarPopover>(null);

  const searchBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchPopoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const moreContainerRef = useRef<HTMLDivElement | null>(null);
  const accountContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!activeBatch && openPopover === 'search') {
      setOpenPopover(null);
    }
  }, [activeBatch, openPopover]);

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

  const isBatchRunning =
    activeBatch !== null &&
    (activeBatch.status === 'running' || activeBatch.status === 'queued');

  const hasSearchActive = searchQuery.trim().length > 0;

  const filterTabs: Array<{ key: BatchItemFilter; label: string; count: number }> = [
    { key: 'all', label: '全部', count: counts.all },
    { key: 'succeeded', label: '已完成', count: counts.succeeded },
    ...(counts.active > 0 ? [{ key: 'active' as const, label: '进行中', count: counts.active }] : []),
    ...(counts.failed > 0 ? [{ key: 'failed' as const, label: '失败', count: counts.failed }] : []),
  ];

  const avatarInitial = (org?.name?.trim().charAt(0) || 'U').toUpperCase();

  return (
    <header className="sticky top-0 z-30 h-14 px-3 sm:px-5 bg-gradient-to-b from-[#F8F9FB]/95 via-[#F8F9FB]/75 to-transparent">
      <div className="grid h-full w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        {/* Left Wing: Compact controls when sidebarCollapsed or < lg; subtle active status otherwise */}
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
                data-testid="batch-sidebar-expand-btn"
                title="展开侧边栏"
                aria-label="展开侧边栏"
                className="hidden lg:inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}

            <button
              type="button"
              onClick={onOpenMobileHistory}
              title="历史批次"
              aria-label="历史批次"
              className="inline-flex lg:hidden h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
            >
              <History className="h-4 w-4" />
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
              批量生图
            </span>
          </div>

          {isBatchRunning && activeBatch && (
            <span
              title="当前批次正在云端并发渲染"
              className="hidden sm:inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full border border-[#2563EB]/20 bg-white/90 px-2.5 py-1 text-[11px] font-semibold text-[#2563EB] shadow-soft backdrop-blur-md"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#2563EB] animate-pulse" />
              <span className="pf-num">
                渲染中 {activeBatch.completedItems}/{activeBatch.totalItems}
              </span>
            </span>
          )}
        </div>

        {/* Center: Signature Floating Frosted Pill */}
        <div className="justify-self-center relative">
          <div
            role="toolbar"
            aria-label={activeBatch ? '批次状态筛选与搜索' : '批量生图状态'}
            data-testid="batch-topbar-center-pill"
            className="inline-flex items-center gap-0.5 rounded-full border border-slate-900/[0.08] bg-white/95 p-1 shadow-panel backdrop-blur-xl"
          >
            {activeBatch ? (
              <>
                {filterTabs.map((tab) => {
                  const active = itemFilter === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => onChangeItemFilter(tab.key)}
                      aria-pressed={active}
                      className={`inline-flex h-8 items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2.5 sm:px-3 text-xs font-semibold transition-all ${
                        active
                          ? 'bg-[#0B1220] text-white shadow-soft'
                          : 'text-slate-600 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span
                        className={`pf-num text-[11px] ${
                          active ? 'text-white/75' : 'text-slate-400'
                        }`}
                      >
                        {tab.count}
                      </span>
                    </button>
                  );
                })}

                {onChangeSearchQuery && (
                  <>
                    <span
                      aria-hidden="true"
                      className="h-4 w-px bg-slate-200/80 mx-0.5 shrink-0"
                    />
                    <button
                      ref={searchBtnRef}
                      type="button"
                      onClick={() =>
                        setOpenPopover((prev) => (prev === 'search' ? null : 'search'))
                      }
                      data-testid="batch-search-toggle-btn"
                      title="搜索当前批次提示词"
                      aria-label="搜索当前批次提示词"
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
                  </>
                )}
              </>
            ) : loading ? (
              <>
                <span className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#0B1220] px-2.5 sm:px-3 text-xs font-semibold text-white shadow-soft">
                  <span>全部</span>
                  <span className="inline-block h-3 w-3 rounded-full bg-white/25 animate-pulse" />
                </span>
                <span className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 sm:px-3 text-xs font-semibold text-slate-400">
                  <span>已完成</span>
                  <span className="inline-block h-3 w-3 rounded-full bg-slate-200 animate-pulse" />
                </span>
                <span aria-hidden="true" className="h-4 w-px bg-slate-200/80 mx-0.5 shrink-0" />
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-full text-slate-300">
                  <Search className="h-4 w-4" />
                </span>
              </>
            ) : (
              <span className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-semibold text-[#0B1220]">
                <Layers className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                <span>新建批量任务</span>
              </span>
            )}
          </div>

          {/* Floating Batch Prompt Search Popover */}
          {activeBatch && openPopover === 'search' && onChangeSearchQuery && (
            <div
              ref={searchPopoverRef}
              data-flow-popover="batch-search"
              className="absolute left-1/2 top-full mt-2 z-40 w-[min(90vw,320px)] -translate-x-1/2 rounded-2xl border border-slate-900/[0.10] bg-white/98 p-2 shadow-modal backdrop-blur-xl"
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
                  placeholder="搜索当前批次提示词..."
                  aria-label="搜索当前批次提示词"
                  className="w-full rounded-xl border border-slate-900/[0.10] bg-[#F8F9FB] py-2 pl-8 pr-8 text-xs text-[#0B1220] placeholder:text-slate-400 transition-all focus:border-[#2563EB] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]/15"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => onChangeSearchQuery('')}
                    aria-label="清空搜索"
                    className="absolute right-2 rounded-full p-1 text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-[#0B1220]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Wing: Minimal Flow Actions (mobile/collapsed +, Credits, ⋮, Avatar) */}
        <div className="flex items-center gap-1 justify-self-end">
          {/* Quick New Batch (only on mobile or when sidebar is collapsed) */}
          <button
            type="button"
            onClick={onNewBatch}
            title="新建批量任务"
            aria-label="新建批量任务"
            className={`${
              sidebarCollapsed ? 'inline-flex' : 'inline-flex lg:hidden'
            } h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] hover:shadow-soft`}
          >
            <Plus className="h-4 w-4" />
          </button>

          {/* Compact Credits Pill */}
          <button
            type="button"
            onClick={onOpenRedeemModal}
            data-testid="batch-redeem-btn"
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
                data-flow-popover="batch-topbar-more"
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
                  to="/library"
                  onClick={() => setOpenPopover(null)}
                  className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                >
                  <Images className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                  <span>作品库</span>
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
                data-flow-popover="batch-topbar-account"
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

export default BatchTopBar;
