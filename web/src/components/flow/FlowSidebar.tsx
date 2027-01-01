import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Clapperboard,
  Code2,
  FolderOpen,
  Home,
  Images,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  MoreVertical,
  PanelLeftClose,
  Plus,
  Sparkles,
  Wand2,
} from 'lucide-react';
import type { AuthOrg } from '@/types/api';
import type { FlowProject } from '@/types/flow';
import type { FlowStudioTab } from './FlowTopBar';

export interface FlowSidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  project: FlowProject | null;
  projectsCount: number;
  activeTab: FlowStudioTab;
  onChangeTab: (tab: FlowStudioTab) => void;
  onRenameProject: (title: string) => Promise<void>;
  onToggleProjectsDrawer: () => void;
  onOpenRedeemModal: () => void;
  onQuickUploadAsset?: () => void;
  jobsCount: number;
  assetsCount: number;
  clipsCount: number;
  org: AuthOrg | null;
}

export function FlowSidebar({
  collapsed,
  onToggleCollapse,
  project,
  projectsCount,
  activeTab,
  onChangeTab,
  onRenameProject,
  onToggleProjectsDrawer,
  onQuickUploadAsset,
  jobsCount,
  assetsCount,
  clipsCount,
}: FlowSidebarProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(project?.title ?? '');
  const [savingTitle, setSavingTitle] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurCommitRef = useRef(false);

  useEffect(() => {
    if (!editingTitle) {
      setTitleDraft(project?.title ?? '');
    }
  }, [project?.id, project?.title, editingTitle]);

  useEffect(() => {
    if (editingTitle) {
      skipBlurCommitRef.current = false;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editingTitle]);

  if (collapsed) {
    return null;
  }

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

  return (
    <aside
      aria-label="工作室侧边导航"
      data-testid="flow-sidebar"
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
        <div
          aria-current="page"
          className="flex items-center gap-2.5 rounded-xl bg-[#F1F4F8] px-2.5 py-2 text-[13px] font-semibold text-[#0B1220]"
        >
          <Sparkles className="h-4 w-4 shrink-0 text-[#0B1220]" />
          <span className="truncate">Flow 工作室</span>
        </div>

        <Link
          to="/console/batch"
          data-testid="flow-sidebar-batch-link"
          title="前往批量生图（支持 1–200 条云端并发出图）"
          className="group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]"
        >
          <Layers className="h-4 w-4 shrink-0 text-slate-400 group-hover:text-slate-600" />
          <span className="truncate">批量生图</span>
        </Link>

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

      {/* Current Project Context & Flat 4 Views */}
      <div className="mt-3 border-t border-slate-900/[0.06] pt-3 px-2.5 flex-1 min-h-0 overflow-y-auto flow-scrollbar-thin">
        <div className="px-2.5 mb-1 text-[10.5px] font-medium text-slate-400">当前项目</div>

        <div className="px-1.5 mb-2 flex items-center justify-between gap-1">
          <div className="min-w-0 flex-1">
            {editingTitle ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  skipBlurCommitRef.current = true;
                  void commitTitle();
                }}
                className="w-full"
              >
                <input
                  ref={inputRef}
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
                  className="w-full rounded-lg border border-[#2563EB] bg-white px-2 py-1 text-[12.5px] font-semibold text-[#0B1220] shadow-soft focus:outline-none focus:ring-2 focus:ring-[#2563EB]/20"
                />
              </form>
            ) : (
              <button
                type="button"
                onClick={startEditingTitle}
                onDoubleClick={startEditingTitle}
                disabled={!project}
                title={project ? `${project.title}（点击重命名）` : '加载项目中...'}
                className="flex w-full min-w-0 items-center rounded-lg px-1 py-1 text-left transition-colors hover:bg-[#F1F4F8] disabled:cursor-default disabled:hover:bg-transparent"
              >
                <span className="truncate text-[12.5px] font-semibold text-[#0B1220]">
                  {project ? project.title : '加载项目中...'}
                </span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={onToggleProjectsDrawer}
            title={projectsCount > 0 ? `切换或新建项目（共 ${projectsCount} 个）` : '切换或新建项目'}
            aria-label="切换或新建项目"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
          >
            <MoreVertical className="h-3.5 w-3.5" />
          </button>
        </div>

        <nav aria-label="项目视图" className="space-y-0.5">
          {/* 1. 成片流 */}
          <button
            type="button"
            onClick={() => onChangeTab('feed')}
            aria-current={activeTab === 'feed' ? 'page' : undefined}
            className={`group flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-[13px] transition-colors ${
              activeTab === 'feed'
                ? 'bg-[#EEF2FF] text-[#1D4ED8] font-semibold'
                : 'text-slate-600 font-medium hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]'
            }`}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <LayoutGrid
                className={`h-4 w-4 shrink-0 ${
                  activeTab === 'feed'
                    ? 'text-[#1D4ED8]'
                    : 'text-slate-400 group-hover:text-slate-600'
                }`}
              />
              <span className="truncate">成片流</span>
            </span>
            {jobsCount > 0 && (
              <span
                className={`text-[11px] font-normal pf-num shrink-0 ${
                  activeTab === 'feed' ? 'text-[#1D4ED8]/75' : 'text-slate-400'
                }`}
              >
                {jobsCount}
              </span>
            )}
          </button>

          {/* 2. 素材库 */}
          <div
            className={`group flex items-center justify-between gap-1 rounded-xl px-2.5 py-2 text-[13px] transition-colors ${
              activeTab === 'assets'
                ? 'bg-[#EEF2FF] text-[#1D4ED8] font-semibold'
                : 'text-slate-600 font-medium hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]'
            }`}
          >
            <button
              type="button"
              onClick={() => onChangeTab('assets')}
              aria-current={activeTab === 'assets' ? 'page' : undefined}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
            >
              <FolderOpen
                className={`h-4 w-4 shrink-0 ${
                  activeTab === 'assets'
                    ? 'text-[#1D4ED8]'
                    : 'text-slate-400 group-hover:text-slate-600'
                }`}
              />
              <span className="truncate">素材库</span>
              {assetsCount > 0 && (
                <span
                  className={`text-[11px] font-normal pf-num shrink-0 ${
                    activeTab === 'assets' ? 'text-[#1D4ED8]/75' : 'text-slate-400'
                  }`}
                >
                  {assetsCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                if (onQuickUploadAsset) {
                  onQuickUploadAsset();
                } else {
                  onChangeTab('assets');
                }
              }}
              title="上传或管理素材"
              aria-label="上传或管理素材"
              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md transition-all ${
                activeTab === 'assets'
                  ? 'text-[#1D4ED8]/75 hover:bg-white hover:text-[#1D4ED8]'
                  : 'text-slate-400 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-white hover:text-[#0B1220] hover:shadow-soft'
              }`}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* 3. 分镜时间轴 */}
          <button
            type="button"
            onClick={() => onChangeTab('scenebuilder')}
            aria-current={activeTab === 'scenebuilder' ? 'page' : undefined}
            className={`group flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-[13px] transition-colors ${
              activeTab === 'scenebuilder'
                ? 'bg-[#EEF2FF] text-[#1D4ED8] font-semibold'
                : 'text-slate-600 font-medium hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]'
            }`}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <Clapperboard
                className={`h-4 w-4 shrink-0 ${
                  activeTab === 'scenebuilder'
                    ? 'text-[#1D4ED8]'
                    : 'text-slate-400 group-hover:text-slate-600'
                }`}
              />
              <span className="truncate">分镜时间轴</span>
            </span>
            {clipsCount > 0 && (
              <span
                className={`text-[11px] font-normal pf-num shrink-0 ${
                  activeTab === 'scenebuilder' ? 'text-[#1D4ED8]/75' : 'text-slate-400'
                }`}
              >
                {clipsCount}
              </span>
            )}
          </button>

          {/* 4. AI 剧本拆镜 */}
          <button
            type="button"
            onClick={() => onChangeTab('storyboard')}
            aria-current={activeTab === 'storyboard' ? 'page' : undefined}
            className={`group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition-colors ${
              activeTab === 'storyboard'
                ? 'bg-[#EEF2FF] text-[#1D4ED8] font-semibold'
                : 'text-slate-600 font-medium hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]'
            }`}
          >
            <Wand2
              className={`h-4 w-4 shrink-0 ${
                activeTab === 'storyboard'
                  ? 'text-[#1D4ED8]'
                  : 'text-slate-400 group-hover:text-slate-600'
              }`}
            />
            <span className="truncate">AI 剧本拆镜</span>
          </button>
        </nav>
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
          data-testid="flow-sidebar-collapse-btn"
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

export default FlowSidebar;
