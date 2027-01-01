import { Link } from 'react-router-dom';
import {
  Archive,
  Code2,
  Home,
  Images,
  Layers,
  LayoutDashboard,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { AuthOrg, BatchJob, BatchJobStatus } from '@/types/api';

export interface BatchSidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  historyBatches: BatchJob[];
  loadingHistory: boolean;
  activeBatchId: string | null;
  onSelectBatch: (batchId: string) => void;
  onNewBatch: () => void;
  onRefreshHistory: () => void;
  onDownloadZip: (batch: BatchJob) => void;
  onOpenRedeemModal: () => void;
  org: AuthOrg | null;
}

function getBatchStatusDotClass(status: BatchJobStatus): string {
  switch (status) {
    case 'running':
    case 'queued':
      return 'bg-[#2563EB] animate-pulse';
    case 'completed':
      return 'bg-[#059669]';
    case 'partial_failed':
      return 'bg-amber-500';
    case 'failed':
      return 'bg-rose-500';
    case 'cancelled':
    default:
      return 'bg-slate-400';
  }
}

export function BatchSidebar({
  collapsed,
  onToggleCollapse,
  historyBatches,
  loadingHistory,
  activeBatchId,
  onSelectBatch,
  onNewBatch,
  onRefreshHistory,
  onDownloadZip,
}: BatchSidebarProps) {
  if (collapsed) {
    return null;
  }

  return (
    <aside
      aria-label="批量生图侧边导航"
      data-testid="batch-sidebar"
      className="hidden lg:flex w-[220px] shrink-0 flex-col h-screen sticky top-0 border-r border-slate-900/[0.07] bg-white/85 backdrop-blur-xl select-none z-20"
    >
      {/* Top Header Row: Home + Brand Title */}
      <div className="h-14 px-3 flex items-center gap-1.5 shrink-0">
        <Link
          to="/"
          title="返回项目大厅"
          aria-label="返回项目大厅"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
        >
          <Home className="h-4 w-4" />
        </Link>

        <Link
          to="/"
          title="返回项目大厅"
          className="text-[13px] font-bold text-[#0B1220] truncate flex-1 px-1 transition-colors hover:text-[#2563EB]"
        >
          星映工坊
        </Link>
      </div>

      {/* Primary 3-Workspace Switcher */}
      <nav aria-label="工作区切换" className="px-2.5 pt-1.5 space-y-0.5 shrink-0">
        <Link
          to="/studio"
          title="前往 Flow 工作室"
          className="group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]"
        >
          <Sparkles className="h-4 w-4 shrink-0 text-slate-400 group-hover:text-slate-600" />
          <span className="truncate">Flow 工作室</span>
        </Link>

        <div
          aria-current="page"
          className="flex items-center gap-2.5 rounded-xl bg-[#F1F4F8] px-2.5 py-2 text-[13px] font-semibold text-[#0B1220]"
        >
          <Layers className="h-4 w-4 shrink-0 text-[#0B1220]" />
          <span className="truncate">批量生图</span>
        </div>

        <Link
          to="/library"
          data-testid="sidebar-library-link"
          title="查看全部成片与批量作品"
          className="group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]"
        >
          <Images className="h-4 w-4 shrink-0 text-slate-400 group-hover:text-slate-600" />
          <span className="truncate">作品库</span>
        </Link>
      </nav>

      {/* Context Section: History Batches */}
      <div className="mt-3 border-t border-slate-900/[0.06] pt-3 px-2.5 flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="px-2.5 flex items-center justify-between text-[11px] font-medium text-slate-400 shrink-0">
          <span>历史批次</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onNewBatch}
              data-testid="batch-new-btn"
              title="新建批量任务"
              aria-label="新建批量任务"
              className="inline-flex h-5 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-semibold text-[#2563EB] transition-colors hover:bg-[#EEF2FF]"
            >
              <Plus className="h-3 w-3 shrink-0" />
              <span>新建</span>
            </button>
            <button
              type="button"
              onClick={onRefreshHistory}
              disabled={loadingHistory}
              title="刷新历史批次"
              aria-label="刷新历史批次"
              className="flex h-5 w-5 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:opacity-60"
            >
              <RefreshCw className={`h-3 w-3 ${loadingHistory ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Scrollable Compact History List */}
        <div className="mt-1.5 flex-1 overflow-y-auto space-y-0.5 flow-scrollbar-thin pr-0.5">
          {loadingHistory && historyBatches.length === 0 ? (
            <div className="space-y-1.5 px-1 py-1" aria-label="加载历史批次中">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="rounded-xl bg-[#F1F4F8]/75 px-2.5 py-2 space-y-1.5 animate-pulse"
                >
                  <div className="h-3 w-3/4 rounded bg-slate-200/80" />
                  <div className="h-2.5 w-1/2 rounded bg-slate-200/60" />
                </div>
              ))}
            </div>
          ) : historyBatches.length === 0 ? (
            <p className="px-2.5 py-4 text-[11.5px] text-slate-400">暂无历史批次</p>
          ) : (
            historyBatches.map((b) => {
              const isActive = b.id === activeBatchId;
              const displayTitle = b.title?.trim() || '未命名批次';
              return (
                <div
                  key={b.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectBatch(b.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectBatch(b.id);
                    }
                  }}
                  title={displayTitle}
                  className={`group flex items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-[#EEF2FF] text-[#1D4ED8]'
                      : 'text-slate-600 hover:bg-[#F1F4F8]/65 hover:text-[#0B1220]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${getBatchStatusDotClass(b.status)}`}
                  />

                  <div className="min-w-0 flex-1">
                    <p
                      className={`truncate text-[12.5px] ${
                        isActive ? 'font-semibold text-[#1D4ED8]' : 'font-medium'
                      }`}
                    >
                      {displayTitle}
                    </p>
                    <p
                      className={`pf-num text-[10.5px] truncate ${
                        isActive ? 'text-[#1D4ED8]/75' : 'text-slate-400'
                      }`}
                    >
                      {b.succeededItems}/{b.totalItems}张 · {b.concurrency}路
                    </p>
                  </div>

                  {b.succeededItems > 0 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDownloadZip(b);
                      }}
                      title="下载 ZIP"
                      aria-label={`下载 ${displayTitle} ZIP`}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-slate-400 opacity-0 transition-all group-hover:opacity-100 focus-visible:opacity-100 hover:bg-white hover:text-[#0B1220] hover:shadow-soft"
                    >
                      <Archive className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Bottom Utility Footer */}
      <div className="px-2.5 pb-3 pt-2 space-y-0.5 border-t border-slate-900/[0.05] shrink-0">
        <Link
          to="/console"
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
        >
          <LayoutDashboard className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate">用户控制台</span>
        </Link>

        <Link
          to="/docs"
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
        >
          <Code2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate">开放 API</span>
        </Link>

        <button
          type="button"
          onClick={onToggleCollapse}
          data-testid="batch-sidebar-collapse-btn"
          title="收起侧边栏"
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[12px] font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
        >
          <PanelLeftClose className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span>收起</span>
        </button>

        <p className="px-2.5 pt-1 text-[10.5px] leading-snug text-slate-400">
          星映工坊 · AstraFrame AI
        </p>
      </div>
    </aside>
  );
}

export default BatchSidebar;
