import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check,
  Copy,
  Film,
  FolderPlus,
  Home,
  Layers,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { FLOW_ASPECT_RATIOS } from '@/lib/flowPresets';
import { formatShortDate } from '@/lib/format';
import type { FlowAspectRatio, FlowProject } from '@/types/flow';

export interface FlowProjectsDrawerProps {
  open: boolean;
  onClose: () => void;
  projects: FlowProject[];
  currentProjectId: string | null;
  loading: boolean;
  onSelectProject: (projectId: string) => void;
  onCreateProject: (payload: { title: string; aspect_ratio: FlowAspectRatio }) => Promise<void>;
  onRenameProject: (projectId: string, title: string) => Promise<void>;
  onDuplicateProject: (projectId: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
}

export function FlowProjectsDrawer({
  open,
  onClose,
  projects,
  currentProjectId,
  loading,
  onSelectProject,
  onCreateProject,
  onRenameProject,
  onDuplicateProject,
  onDeleteProject,
}: FlowProjectsDrawerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newAspectRatio, setNewAspectRatio] = useState<FlowAspectRatio>('16:9');
  const [creating, setCreating] = useState(false);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setShowCreateForm(false);
      setRenamingId(null);
      setConfirmDeleteId(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        (p.description && p.description.toLowerCase().includes(q)),
    );
  }, [projects, searchQuery]);

  if (!open) return null;

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const title = newTitle.trim() || `未命名作品 ${projects.length + 1}`;
    setCreating(true);
    try {
      await onCreateProject({ title, aspect_ratio: newAspectRatio });
      setNewTitle('');
      setNewAspectRatio('16:9');
      setShowCreateForm(false);
    } finally {
      setCreating(false);
    }
  };

  const handleCommitRename = async (project: FlowProject) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === project.title) {
      setRenamingId(null);
      return;
    }
    setBusyProjectId(project.id);
    try {
      await onRenameProject(project.id, trimmed);
      setRenamingId(null);
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleDuplicate = async (projectId: string) => {
    setBusyProjectId(projectId);
    try {
      await onDuplicateProject(projectId);
    } finally {
      setBusyProjectId(null);
    }
  };

  const handleDelete = async (projectId: string) => {
    setBusyProjectId(projectId);
    try {
      await onDeleteProject(projectId);
      setConfirmDeleteId(null);
    } finally {
      setBusyProjectId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex"
      role="dialog"
      aria-modal="true"
      aria-label="项目切换抽屉"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-slate-950/30 backdrop-blur-[2px] transition-opacity"
        onClick={onClose}
      />

      {/* Slide-over Light Panel */}
      <aside className="relative z-10 flex h-full w-[350px] sm:w-[392px] max-w-[92vw] flex-col border-r border-slate-900/[0.09] bg-white/98 backdrop-blur-xl shadow-modal">
        {/* Drawer Header */}
        <div className="shrink-0 border-b border-slate-900/[0.08] px-5 py-4 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
                <Sparkles className="h-4 w-4" />
              </span>
              <div>
                <h2 className="text-sm font-bold text-[#0B1220]">Flow 创作项目</h2>
                <p className="text-[11px] text-slate-500">
                  共 <span className="pf-num font-semibold text-slate-700">{projects.length}</span>{' '}
                  个项目，点击秒级切换画布
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl p-1.5 text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              aria-label="关闭项目抽屉"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Search & New Project CTA */}
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索项目名称..."
                className="w-full rounded-xl border border-slate-900/[0.12] bg-[#F8F9FB] py-2 pl-8 pr-3 text-xs text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]/15"
              />
            </div>
            <button
              type="button"
              onClick={() => setShowCreateForm((v) => !v)}
              className="pf-btn-primary shrink-0 px-3.5 py-2 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              新建
            </button>
          </div>

          {/* Inline Quick-Create Form */}
          {showCreateForm && (
            <form
              onSubmit={(e) => void handleCreateSubmit(e)}
              className="rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/55 p-3.5 space-y-3"
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#1D4ED8]">
                  <FolderPlus className="h-3.5 w-3.5" />
                  新建 Flow 作品项目
                </span>
                <button
                  type="button"
                  onClick={() => setShowCreateForm(false)}
                  className="text-slate-400 hover:text-slate-600"
                  aria-label="取消新建"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <input
                type="text"
                maxLength={80}
                autoFocus
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={`例如：未命名作品 ${projects.length + 1}`}
                className="pf-input py-2 text-xs"
              />
              <div className="space-y-1.5">
                <span className="block text-[11px] font-semibold text-slate-600">默认画面比例</span>
                <div className="grid grid-cols-5 gap-1.5">
                  {FLOW_ASPECT_RATIOS.map((ratio) => {
                    const selected = newAspectRatio === ratio.id;
                    return (
                      <button
                        key={ratio.id}
                        type="button"
                        onClick={() => setNewAspectRatio(ratio.id)}
                        className={`rounded-xl border px-1.5 py-1.5 text-center pf-num text-[11px] font-bold transition-all ${
                          selected
                            ? 'border-[#2563EB] bg-[#2563EB] text-white shadow-soft'
                            : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                        }`}
                      >
                        {ratio.shortLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => setShowCreateForm(false)}
                  className="rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-[#F1F4F8]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="pf-btn-blue px-4 py-1.5 text-xs"
                >
                  {creating ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      创建中...
                    </>
                  ) : (
                    '创建并进入'
                  )}
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Scrollable Project Cards */}
        <div className="flex-1 overflow-y-auto px-4 py-3.5 space-y-2.5 flow-scrollbar-thin">
          {loading && projects.length === 0 ? (
            <div className="space-y-2.5">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-20 animate-pulse rounded-2xl border border-slate-200/80 bg-[#F8F9FB]"
                />
              ))}
            </div>
          ) : filteredProjects.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-[#F8F9FB] px-4 py-10 text-center space-y-2">
              <Film className="mx-auto h-6 w-6 text-slate-300" />
              <p className="text-xs font-semibold text-slate-600">
                {searchQuery.trim() ? '未找到匹配的项目' : '暂无创作项目'}
              </p>
              <p className="text-[11px] text-slate-400">
                {searchQuery.trim()
                  ? '试试更换搜索关键词'
                  : '点击上方「新建」按钮立刻开启第一个作品'}
              </p>
            </div>
          ) : (
            filteredProjects.map((project) => {
              const isCurrent = project.id === currentProjectId;
              const isRenaming = renamingId === project.id;
              const isConfirmingDelete = confirmDeleteId === project.id;
              const isBusy = busyProjectId === project.id;

              return (
                <div
                  key={project.id}
                  onClick={() => {
                    if (!isRenaming && !isConfirmingDelete && !isCurrent) {
                      onSelectProject(project.id);
                      onClose();
                    }
                  }}
                  className={`group relative rounded-2xl border p-3 transition-all ${
                    isCurrent
                      ? 'border-[#2563EB]/45 bg-[#EEF2FF]/65 shadow-soft'
                      : 'cursor-pointer border-slate-900/[0.08] bg-white hover:border-slate-900/[0.18] hover:bg-[#F8F9FB]'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    {/* Cover Thumbnail */}
                    <div className="relative h-14 w-20 shrink-0 overflow-hidden rounded-xl border border-slate-900/[0.08] bg-gradient-to-br from-[#EFF6FF] via-[#E0F2FE] to-[#F8FAFC]">
                      {project.cover_url ? (
                        <img
                          src={project.cover_url}
                          alt={project.title}
                          loading="lazy"
                          decoding="async"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center">
                          <Film className="h-5 w-5 text-[#2563EB]/45" />
                        </div>
                      )}
                      <span className="absolute bottom-1 right-1 rounded bg-white/90 px-1 py-0.5 pf-num text-[9px] font-bold text-[#0B1220] shadow-soft">
                        {project.aspect_ratio}
                      </span>
                    </div>

                    {/* Meta & Actions */}
                    <div className="min-w-0 flex-1 space-y-1">
                      {isRenaming ? (
                        <form
                          onClick={(e) => e.stopPropagation()}
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleCommitRename(project);
                          }}
                          className="flex items-center gap-1"
                        >
                          <input
                            type="text"
                            maxLength={80}
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                setRenamingId(null);
                              }
                            }}
                            className="w-full rounded-lg border border-[#2563EB] bg-white px-2 py-1 text-xs font-bold text-[#0B1220] focus:outline-none"
                          />
                          <button
                            type="submit"
                            disabled={isBusy}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[#0B1220] text-white"
                            aria-label="确认重命名"
                          >
                            {isBusy ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Check className="h-3 w-3" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingId(null)}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-500"
                            aria-label="取消重命名"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </form>
                      ) : (
                        <div className="flex items-center justify-between gap-1.5">
                          <h3 className="truncate text-xs font-bold text-[#0B1220]">
                            {project.title}
                          </h3>
                          {isCurrent && (
                            <span className="shrink-0 rounded-full border border-[#C7D2FE] bg-white px-2 py-0.5 text-[10px] font-bold text-[#1D4ED8]">
                              当前
                            </span>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-slate-500 pf-num">
                        <span>{project.clip_count ?? 0} 分镜</span>
                        <span className="text-slate-300">·</span>
                        <span>{project.asset_count ?? 0} 素材</span>
                        <span className="text-slate-300">·</span>
                        <span>{project.job_count ?? 0} 作品</span>
                        <span className="text-slate-300">·</span>
                        <span>{formatShortDate(project.updated_at)}</span>
                      </div>

                      {/* Action Row */}
                      {isConfirmingDelete ? (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px]"
                        >
                          <span className="font-semibold text-rose-700">确认删除该项目？</span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-lg bg-white px-2 py-0.5 font-semibold text-slate-600 border border-slate-200 hover:bg-slate-50"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDelete(project.id)}
                              className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2 py-0.5 font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                            >
                              {isBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                              删除
                            </button>
                          </div>
                        </div>
                      ) : (
                        !isRenaming && (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="flex items-center gap-1 pt-0.5"
                          >
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setRenamingId(project.id);
                                setRenameDraft(project.title);
                                setConfirmDeleteId(null);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-slate-500 transition-colors hover:bg-white hover:text-[#0B1220]"
                              title="重命名项目"
                            >
                              <Pencil className="h-3 w-3" />
                              重命名
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDuplicate(project.id)}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-slate-500 transition-colors hover:bg-white hover:text-[#2563EB]"
                              title="复制项目分镜编排"
                            >
                              {isBusy ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              复制
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setConfirmDeleteId(project.id);
                                setRenamingId(null);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-slate-500 transition-colors hover:bg-rose-50 hover:text-rose-600"
                              title="删除项目"
                            >
                              <Trash2 className="h-3 w-3" />
                              删除
                            </button>
                          </div>
                        )
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Drawer Footer Shortcuts */}
        <div className="shrink-0 border-t border-slate-900/[0.08] bg-[#F8F9FB] px-4 py-3 flex items-center justify-between gap-2 text-xs">
          <Link
            to="/"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 font-semibold text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220]"
          >
            <Home className="h-3.5 w-3.5 text-[#2563EB]" />
            灵感大厅
          </Link>
          <Link
            to="/console/batch"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 font-semibold text-slate-600 transition-colors hover:bg-white hover:text-[#1D4ED8]"
          >
            <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
            批量并发工厂
          </Link>
        </div>
      </aside>
    </div>
  );
}
