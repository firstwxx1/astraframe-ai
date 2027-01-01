import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check,
  Code2,
  Film,
  Folder,
  FolderOpen,
  Heart,
  Home,
  Image as ImageIcon,
  Images,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  PanelLeftClose,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { LibraryCounts, LibraryView } from '@/types/api';

export interface LibrarySidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  view: LibraryView;
  onSelectView: (view: LibraryView) => void;
  activeFolder: string;
  onSelectFolder: (folder: string) => void;
  folders: string[];
  onCreateFolder: (name: string) => void;
  counts: LibraryCounts;
  onResetToAll: () => void;
  variant?: 'desktop' | 'drawer';
  onCloseDrawer?: () => void;
}

const VIEW_ITEMS: Array<{
  key: LibraryView;
  label: string;
  icon: typeof LayoutGrid;
  testId: string;
}> = [
  { key: 'all', label: '全部作品', icon: LayoutGrid, testId: 'library-nav-all' },
  { key: 'image', label: '图像', icon: ImageIcon, testId: 'library-nav-image' },
  { key: 'video', label: '视频', icon: Film, testId: 'library-nav-video' },
  { key: 'favorites', label: '收藏夹', icon: Heart, testId: 'library-nav-favorites' },
  { key: 'trash', label: '回收站', icon: Trash2, testId: 'library-nav-trash' },
];

function getViewCount(counts: LibraryCounts, view: LibraryView): number {
  switch (view) {
    case 'all':
      return counts.all;
    case 'image':
      return counts.image;
    case 'video':
      return counts.video;
    case 'favorites':
      return counts.favorites;
    case 'trash':
      return counts.trash;
  }
}

export function LibrarySidebar({
  collapsed,
  onToggleCollapse,
  view,
  onSelectView,
  activeFolder,
  onSelectFolder,
  folders,
  onCreateFolder,
  counts,
  onResetToAll,
  variant = 'desktop',
  onCloseDrawer,
}: LibrarySidebarProps) {
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (creatingFolder) {
      requestAnimationFrame(() => {
        folderInputRef.current?.focus();
      });
    }
  }, [creatingFolder]);

  if (variant === 'desktop' && collapsed) {
    return null;
  }

  const handleSubmitNewFolder = () => {
    const trimmed = newFolderName.trim().slice(0, 48);
    if (!trimmed) {
      setCreatingFolder(false);
      setNewFolderName('');
      return;
    }
    onCreateFolder(trimmed);
    setNewFolderName('');
    setCreatingFolder(false);
  };

  const containerClass =
    variant === 'drawer'
      ? 'flex w-[264px] max-w-[85vw] flex-col h-full border-r border-slate-900/[0.08] bg-white/98 backdrop-blur-xl shadow-modal select-none'
      : 'hidden lg:flex w-[220px] shrink-0 flex-col h-screen sticky top-0 border-r border-slate-900/[0.07] bg-white/85 backdrop-blur-xl select-none z-20';

  return (
    <aside
      aria-label="作品库侧边导航"
      data-testid={variant === 'drawer' ? 'library-mobile-sidebar' : 'library-sidebar'}
      className={containerClass}
    >
      {/* Top Header Row: Home + Brand */}
      <div className="h-14 px-3 flex items-center gap-1.5 shrink-0">
        <Link
          to="/"
          onClick={() => onCloseDrawer?.()}
          title="返回项目大厅"
          aria-label="返回项目大厅"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
        >
          <Home className="h-4 w-4" />
        </Link>

        <Link
          to="/"
          onClick={() => onCloseDrawer?.()}
          title="返回项目大厅"
          className="text-[13px] font-bold text-[#0B1220] truncate flex-1 px-1 transition-colors hover:text-[#2563EB]"
        >
          星映工坊
        </Link>

        {variant === 'drawer' && onCloseDrawer && (
          <button
            type="button"
            onClick={onCloseDrawer}
            aria-label="关闭导航抽屉"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Primary 3-Workspace Switcher (Pinned outside vertical scroll) */}
      <nav aria-label="工作区切换" className="px-2.5 pt-1.5 space-y-0.5 shrink-0">
        <Link
          to="/studio"
          onClick={() => onCloseDrawer?.()}
          data-testid="library-sidebar-studio-link"
          title="前往 Flow 工作室"
          className="group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]"
        >
          <Sparkles className="h-4 w-4 shrink-0 text-slate-400 group-hover:text-slate-600" />
          <span className="truncate">Flow 工作室</span>
        </Link>

        <Link
          to="/console/batch"
          onClick={() => onCloseDrawer?.()}
          data-testid="library-sidebar-batch-link"
          title="前往批量生图（支持 1–200 条云端并发出图）"
          className="group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]"
        >
          <Layers className="h-4 w-4 shrink-0 text-slate-400 group-hover:text-slate-600" />
          <span className="truncate">批量生图</span>
        </Link>

        <button
          type="button"
          onClick={() => {
            onResetToAll();
            onCloseDrawer?.();
          }}
          data-testid="library-sidebar-works-btn"
          aria-current="page"
          className="flex w-full items-center gap-2.5 rounded-xl bg-[#F1F4F8] px-2.5 py-2 text-left text-[13px] font-semibold text-[#0B1220] transition-colors hover:bg-[#E8ECF2]"
        >
          <Images className="h-4 w-4 shrink-0 text-[#0B1220]" />
          <span className="truncate flex-1">作品库</span>
          {counts.all > 0 && (
            <span className="pf-num text-[11px] font-medium text-slate-500">
              {counts.all}
            </span>
          )}
        </button>
      </nav>

      {/* Scrollable Library Context Views & Folders */}
      <div className="mt-3 border-t border-slate-900/[0.06] pt-3 px-2.5 flex-1 min-h-0 overflow-y-auto flow-scrollbar-thin">
        {/* Library Context Views */}
        <div className="space-y-0.5">
          {VIEW_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive =
              item.key === 'trash'
                ? view === 'trash'
                : view === item.key && !activeFolder;
            const count = getViewCount(counts, item.key);
            return (
              <button
                key={item.key}
                type="button"
                data-testid={item.testId}
                onClick={() => {
                  onSelectView(item.key);
                  onCloseDrawer?.();
                }}
                className={`group flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-[12.5px] transition-colors ${
                  isActive
                    ? 'bg-[#EEF2FF] text-[#1D4ED8] font-semibold'
                    : 'text-slate-600 font-medium hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon
                    className={`h-3.5 w-3.5 shrink-0 ${
                      isActive
                        ? 'text-[#2563EB]'
                        : item.key === 'favorites'
                          ? 'text-slate-400 group-hover:text-rose-500'
                          : 'text-slate-400 group-hover:text-slate-600'
                    }`}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                <span
                  className={`pf-num text-[11px] shrink-0 ${
                    isActive ? 'text-[#1D4ED8]/80 font-semibold' : 'text-slate-400 font-normal'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* My Folders Section */}
        <div className="mt-3 border-t border-slate-900/[0.06] pt-3">
          <div className="px-2 flex items-center justify-between text-[11px] font-semibold tracking-wide text-slate-400 shrink-0">
            <span>我的文件夹</span>
            <button
              type="button"
              onClick={() => {
                setCreatingFolder((prev) => !prev);
                setNewFolderName('');
              }}
              data-testid="library-new-folder-btn"
              title="新建文件夹"
              aria-label="新建文件夹"
              className="flex h-5 w-5 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
            >
              <Plus
                className={`h-3.5 w-3.5 transition-transform duration-150 ${
                  creatingFolder ? 'rotate-45 text-[#0B1220]' : ''
                }`}
              />
            </button>
          </div>

          {creatingFolder && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSubmitNewFolder();
              }}
              className="mt-1.5 px-0.5 shrink-0"
            >
              <div className="flex items-center gap-1 rounded-xl border border-[#2563EB] bg-white px-2 py-1 shadow-soft focus-within:ring-2 focus-within:ring-[#2563EB]/20">
                <input
                  ref={folderInputRef}
                  type="text"
                  maxLength={48}
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setCreatingFolder(false);
                      setNewFolderName('');
                    }
                  }}
                  placeholder="输入文件夹名回车..."
                  aria-label="新文件夹名称"
                  data-testid="library-new-folder-input"
                  className="min-w-0 flex-1 bg-transparent text-xs text-[#0B1220] placeholder:text-slate-400 focus:outline-none"
                />
                <button
                  type="submit"
                  aria-label="确认创建文件夹"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#0B1220] text-white transition-colors hover:bg-[#1E293B]"
                >
                  <Check className="h-3 w-3" />
                </button>
              </div>
            </form>
          )}

          <div className="mt-1.5 space-y-0.5 pb-2">
            {folders.length === 0 ? (
              <p className="px-2.5 py-2 text-[11px] text-slate-400">
                点击 + 创建分类文件夹
              </p>
            ) : (
              folders.map((folderName) => {
                const isActive = activeFolder === folderName && view !== 'trash';
                const folderCount = counts.folders[folderName] ?? 0;
                return (
                  <button
                    key={folderName}
                    type="button"
                    data-testid={`library-folder-item-${folderName}`}
                    onClick={() => {
                      onSelectFolder(folderName);
                      onCloseDrawer?.();
                    }}
                    title={folderName}
                    className={`group flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-[12.5px] transition-colors ${
                      isActive
                        ? 'bg-[#EEF2FF] text-[#1D4ED8] font-semibold'
                        : 'text-slate-600 font-medium hover:bg-[#F1F4F8]/70 hover:text-[#0B1220]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {isActive ? (
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                      ) : (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-slate-400 group-hover:text-slate-600" />
                      )}
                      <span className="truncate">{folderName}</span>
                    </span>
                    <span
                      className={`pf-num text-[11px] shrink-0 ${
                        isActive
                          ? 'text-[#1D4ED8]/80 font-semibold'
                          : 'text-slate-400 font-normal'
                      }`}
                    >
                      {folderCount}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Bottom Utility Footer */}
      <div className="px-2.5 pb-3 pt-2 space-y-0.5 border-t border-slate-900/[0.05] shrink-0">
        <Link
          to="/console"
          onClick={() => onCloseDrawer?.()}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
        >
          <LayoutDashboard className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate">用户控制台</span>
        </Link>

        <Link
          to="/docs"
          onClick={() => onCloseDrawer?.()}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[12px] font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
        >
          <Code2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate">开放 API</span>
        </Link>

        {variant === 'desktop' && (
          <button
            type="button"
            onClick={onToggleCollapse}
            data-testid="library-sidebar-collapse-btn"
            title="收起侧边栏"
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[12px] font-medium text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
          >
            <PanelLeftClose className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <span>收起</span>
          </button>
        )}

        <p className="px-2.5 pt-1 text-[10.5px] leading-snug text-slate-400">
          星映工坊 · AstraFrame AI
        </p>
      </div>
    </aside>
  );
}

export default LibrarySidebar;
