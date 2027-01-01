import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AtSign,
  Box,
  Check,
  Copy,
  Edit3,
  Film,
  Frame,
  ImagePlus,
  Layers,
  Loader2,
  MapPin,
  Maximize2,
  Palette,
  Plus,
  Save,
  Scissors,
  Search,
  Sparkles,
  Trash2,
  UploadCloud,
  User,
  X,
} from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/context/ToastContext';
import { getFlowAssetCategoryMeta } from '@/lib/flowPresets';
import { formatDateTime } from '@/lib/format';
import type { FlowAsset, FlowAssetCategory } from '@/types/flow';

export interface FlowAssetsLibraryProps {
  projectId: string;
  assets: FlowAsset[];
  uploading: boolean;
  onUploadFiles: (files: File[], category: FlowAssetCategory) => Promise<void>;
  onUpdateAsset: (
    assetId: string,
    patch: { name?: string; category?: FlowAssetCategory; description?: string },
  ) => Promise<void>;
  onDeleteAsset: (assetId: string) => Promise<void>;
  onAssignStartFrame: (asset: FlowAsset) => void;
  onAssignEndFrame: (asset: FlowAsset) => void;
  onAddIngredient: (asset: FlowAsset) => void;
}

type FilterCategory = 'all' | FlowAssetCategory;

interface CategoryMeta {
  value: FlowAssetCategory;
  label: string;
  shortLabel: string;
  badgeClass: string;
  activePillClass: string;
  icon: React.ComponentType<{ className?: string }>;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const SVG_EXTENSIONS = new Set(['.svg', '.svgz']);

const UPLOAD_CATEGORY_OPTIONS: FlowAssetCategory[] = [
  'character',
  'object',
  'style',
  'location',
  'frame',
];

const EDIT_CATEGORY_OPTIONS: FlowAssetCategory[] = [
  'character',
  'object',
  'style',
  'location',
  'frame',
  'extracted_frame',
];

const CATEGORY_ICONS: Record<FlowAssetCategory, React.ComponentType<{ className?: string }>> = {
  character: User,
  object: Box,
  style: Palette,
  location: MapPin,
  frame: Frame,
  extracted_frame: Scissors,
  ingredient: Layers,
};

function getCategoryMeta(category: string | undefined): CategoryMeta {
  const preset = getFlowAssetCategoryMeta(category);
  const id = preset.id;
  return {
    value: id,
    label: id === 'extracted_frame' ? '提取尾帧' : preset.shortLabel,
    shortLabel: preset.shortLabel,
    badgeClass: preset.badgeClass,
    activePillClass: 'bg-[#0B1220] text-white border-[#0B1220]',
    icon: CATEGORY_ICONS[id] ?? Layers,
  };
}

function getFileExtension(filename: string): string {
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx < 0) return '';
  return filename.slice(dotIdx).toLowerCase();
}

function formatFileSize(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getSourceLabel(sourceType: FlowAsset['source_type']): string | null {
  if (sourceType === 'extracted_frame') return '视频抽帧';
  if (sourceType === 'generated') return '作品沉淀';
  return null;
}

async function isSuspiciousMarkupPayload(file: File): Promise<boolean> {
  try {
    const headText = (await file.slice(0, 96).text()).trimStart().toLowerCase();
    return (
      headText.startsWith('<svg') ||
      headText.startsWith('<?xml') ||
      headText.startsWith('<!doctype') ||
      headText.startsWith('<html') ||
      headText.includes('<svg')
    );
  } catch {
    return false;
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function FlowAssetsLibrary({
  projectId,
  assets,
  uploading,
  onUploadFiles,
  onUpdateAsset,
  onDeleteAsset,
  onAssignStartFrame,
  onAssignEndFrame,
  onAddIngredient,
}: FlowAssetsLibraryProps) {
  const toast = useToast();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);

  const [uploadCategory, setUploadCategory] = useState<FlowAssetCategory>('character');
  const [activeCategory, setActiveCategory] = useState<FilterCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  const [copiedAssetId, setCopiedAssetId] = useState<string | null>(null);
  const [editingAssetId, setEditingAssetId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editCategory, setEditCategory] = useState<FlowAssetCategory>('character');
  const [editDescription, setEditDescription] = useState('');
  const [savingAssetId, setSavingAssetId] = useState<string | null>(null);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingAssetId, setDeletingAssetId] = useState<string | null>(null);

  const [previewAsset, setPreviewAsset] = useState<FlowAsset | null>(null);
  const [fallbackImageIds, setFallbackImageIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setEditingAssetId(null);
    setConfirmDeleteId(null);
    setValidationErrors([]);
    setPreviewAsset(null);
  }, [projectId]);

  const categoryCounts = useMemo(() => {
    const counts: Record<FlowAssetCategory, number> = {
      character: 0,
      object: 0,
      style: 0,
      location: 0,
      frame: 0,
      extracted_frame: 0,
      ingredient: 0,
    };
    for (const asset of assets) {
      if (asset.category in counts) {
        counts[asset.category] += 1;
      } else {
        counts.ingredient += 1;
      }
    }
    return counts;
  }, [assets]);

  const filterTabs = useMemo(() => {
    const base: Array<{ key: FilterCategory; label: string; count: number }> = [
      { key: 'all', label: '全部', count: assets.length },
      { key: 'character', label: '角色', count: categoryCounts.character },
      { key: 'object', label: '道具', count: categoryCounts.object },
      { key: 'style', label: '风格', count: categoryCounts.style },
      { key: 'location', label: '场景', count: categoryCounts.location },
      { key: 'frame', label: '首尾帧', count: categoryCounts.frame },
      { key: 'extracted_frame', label: '提取尾帧', count: categoryCounts.extracted_frame },
    ];
    if (categoryCounts.ingredient > 0) {
      base.push({ key: 'ingredient', label: '通用素材', count: categoryCounts.ingredient });
    }
    return base;
  }, [assets.length, categoryCounts]);

  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^@+/, '');
    return assets.filter((asset) => {
      if (activeCategory !== 'all' && asset.category !== activeCategory) {
        return false;
      }
      if (!q) return true;
      const meta = getCategoryMeta(asset.category);
      const haystack = `${asset.name} ${asset.description || ''} ${meta.label}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [assets, activeCategory, searchQuery]);

  const processSelectedFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const incoming = Array.from(fileList);
      if (incoming.length === 0 || uploading) return;

      const validFiles: File[] = [];
      const errors: string[] = [];

      for (const file of incoming) {
        const mime = (file.type || '').toLowerCase().trim();
        const ext = getFileExtension(file.name);

        if (mime === 'image/svg+xml' || SVG_EXTENSIONS.has(ext)) {
          errors.push(`「${file.name}」为 SVG 格式，出于安全规范已拒绝上传（仅支持 PNG / JPG / WebP）。`);
          continue;
        }

        const mimeAllowed = mime ? ALLOWED_MIME_TYPES.has(mime) : false;
        const extAllowed = ext ? ALLOWED_EXTENSIONS.has(ext) : false;
        if (!mimeAllowed && !(mime === '' && extAllowed)) {
          errors.push(`「${file.name}」格式不支持，仅支持 PNG、JPG、WebP 图片。`);
          continue;
        }

        if (file.size <= 0) {
          errors.push(`「${file.name}」文件为空，已跳过。`);
          continue;
        }

        if (file.size > MAX_UPLOAD_BYTES) {
          errors.push(
            `「${file.name}」大小为 ${formatFileSize(file.size)}，超过 10MB 单文件上限。`,
          );
          continue;
        }

        if (await isSuspiciousMarkupPayload(file)) {
          errors.push(`「${file.name}」文件内容疑似 SVG/HTML 脚本，已拦截上传。`);
          continue;
        }

        validFiles.push(file);
      }

      setValidationErrors(errors);

      if (errors.length > 0 && validFiles.length === 0) {
        toast.warning('上传校验未通过', errors[0]);
        return;
      }

      if (errors.length > 0) {
        toast.warning(
          `已过滤 ${errors.length} 个不合规文件`,
          `将继续上传其余 ${validFiles.length} 张有效图片。`,
        );
      }

      if (validFiles.length > 0) {
        try {
          await onUploadFiles(validFiles, uploadCategory);
        } catch (err) {
          toast.error(
            '素材上传失败',
            err instanceof Error ? err.message : '请检查图片格式或稍后重试。',
          );
        }
      }
    },
    [onUploadFiles, toast, uploadCategory, uploading],
  );

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      void processSelectedFiles(e.target.files);
    }
    e.target.value = '';
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (!uploading) {
      setIsDragging(true);
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!uploading) {
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (uploading) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void processSelectedFiles(e.dataTransfer.files);
    }
  };

  const handleCopyMention = async (asset: FlowAsset) => {
    const token = `@${asset.name}`;
    const ok = await copyTextToClipboard(token);
    if (ok) {
      setCopiedAssetId(asset.id);
      toast.success(`已复制 ${token}`, '粘贴到底部提示词框即可引用该一致性素材。');
      window.setTimeout(() => {
        setCopiedAssetId((prev) => (prev === asset.id ? null : prev));
      }, 1800);
    } else {
      toast.warning('复制失败', `请手动输入 ${token}`);
    }
  };

  const startEditing = (asset: FlowAsset) => {
    setConfirmDeleteId(null);
    setEditingAssetId(asset.id);
    setEditName(asset.name);
    setEditCategory(
      EDIT_CATEGORY_OPTIONS.includes(asset.category) ? asset.category : 'character',
    );
    setEditDescription(asset.description || '');
  };

  const cancelEditing = () => {
    setEditingAssetId(null);
  };

  const submitEdit = async (asset: FlowAsset) => {
    const cleanedName = editName.trim().replace(/^@+/, '');
    if (!cleanedName) {
      toast.warning('请输入素材名称', '名称用于 @引用，不能为空。');
      return;
    }
    setSavingAssetId(asset.id);
    try {
      await onUpdateAsset(asset.id, {
        name: cleanedName,
        category: editCategory,
        description: editDescription.trim(),
      });
      setEditingAssetId(null);
      toast.success('素材信息已更新', `可通过 @${cleanedName} 在镜头提示词中保持一致性。`);
    } catch (err) {
      toast.error(
        '更新失败',
        err instanceof Error ? err.message : '无法保存素材更改，请重试。',
      );
    } finally {
      setSavingAssetId(null);
    }
  };

  const handleConfirmDelete = async (asset: FlowAsset) => {
    setDeletingAssetId(asset.id);
    try {
      await onDeleteAsset(asset.id);
      setConfirmDeleteId(null);
      if (previewAsset?.id === asset.id) {
        setPreviewAsset(null);
      }
      toast.info('已删除素材', `素材 @${asset.name} 已从当前项目移除。`);
    } catch (err) {
      toast.error(
        '删除失败',
        err instanceof Error ? err.message : '请稍后重试删除该素材。',
      );
    } finally {
      setDeletingAssetId(null);
    }
  };

  const getAssetImageSrc = (asset: FlowAsset) => {
    if (fallbackImageIds[asset.id]) {
      return asset.url;
    }
    return asset.thumbUrl || asset.url;
  };

  return (
    <div className="space-y-5 pb-10" data-project-id={projectId}>
      {/* 顶部 @素材 自动补全指引横幅 */}
      <div className="rounded-[20px] border border-[#C7D2FE]/70 bg-gradient-to-r from-[#EEF2FF]/80 via-white to-sky-50/70 px-5 py-4 shadow-soft">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[#2563EB] text-white shadow-blue-glow">
              <AtSign className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold text-[#0B1220] tracking-tight">
                  一致性素材库 · Ingredients
                </h2>
                <span className="inline-flex items-center gap-1 rounded-full bg-white/90 border border-slate-200/80 px-2.5 py-0.5 text-[11px] font-medium text-slate-600 pf-num">
                  <Sparkles className="h-3 w-3 text-[#2563EB]" />
                  {assets.length} 项素材就绪
                </span>
              </div>
              <p className="text-xs sm:text-[13px] text-slate-600 leading-relaxed">
                在底部提示词框输入 <code className="rounded-md bg-[#EEF2FF] px-1.5 py-0.5 font-mono text-xs font-semibold text-[#1D4ED8]">@</code> 即可实时唤起素材自动补全，让同一角色/商品/场景贯穿整部短片。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <span className="inline-flex items-center gap-1 rounded-full bg-white border border-slate-200/80 px-2.5 py-1 text-[11px] font-medium text-slate-600">
              <User className="h-3 w-3 text-[#2563EB]" />
              @角色锁定五官
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-white border border-slate-200/80 px-2.5 py-1 text-[11px] font-medium text-slate-600">
              <Box className="h-3 w-3 text-amber-600" />
              @道具还原材质
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-white border border-slate-200/80 px-2.5 py-1 text-[11px] font-medium text-slate-600">
              <MapPin className="h-3 w-3 text-emerald-600" />
              @场景延续光影
            </span>
          </div>
        </div>
      </div>

      {/* 顶部拖拽上传区 */}
      <section className="pf-panel p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-[#0B1220]">上传参考素材</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              支持本地 PNG / JPG / WebP（单张 ≤ 10MB，严禁 SVG），上传后自动生成极速 480px WebP 缩略图。
            </p>
          </div>

          {/* 上传默认分类选择器 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-slate-500 mr-1">上传归类：</span>
            {UPLOAD_CATEGORY_OPTIONS.map((cat) => {
              const meta = getCategoryMeta(cat);
              const Icon = meta.icon;
              const isSelected = uploadCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  disabled={uploading}
                  onClick={() => setUploadCategory(cat)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                    isSelected
                      ? 'bg-[#0B1220] text-white border-[#0B1220] shadow-soft'
                      : 'bg-white text-slate-600 border-slate-200/90 hover:border-slate-300 hover:bg-[#F8F9FB] hover:text-[#0B1220]'
                  } disabled:opacity-50`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{meta.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div
          role="button"
          tabIndex={0}
          aria-label="点击或拖拽图片上传素材"
          onClick={() => {
            if (!uploading) fileInputRef.current?.click();
          }}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !uploading) {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`group relative flex flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-7 text-center transition-all cursor-pointer select-none ${
            uploading
              ? 'border-[#2563EB]/40 bg-[#EEF2FF]/40 cursor-wait'
              : isDragging
                ? 'border-[#2563EB] bg-[#EEF2FF]/70 scale-[1.005] shadow-blue-glow'
                : 'border-slate-300/80 bg-[#F8F9FB] hover:border-[#2563EB]/60 hover:bg-[#EEF2FF]/35'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
            onChange={handleFileInputChange}
            className="hidden"
            disabled={uploading}
          />

          <div
            className={`mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border transition-all ${
              isDragging || uploading
                ? 'bg-[#2563EB] border-[#2563EB] text-white shadow-blue-glow'
                : 'bg-white border-slate-200/90 text-[#2563EB] shadow-soft group-hover:border-[#2563EB]/40 group-hover:-translate-y-0.5'
            }`}
          >
            {uploading ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <UploadCloud className="h-5 w-5" />
            )}
          </div>

          <p className="text-sm font-semibold text-[#0B1220]">
            {uploading
              ? '正在校验并上传素材，请稍候…'
              : isDragging
                ? `松开鼠标，立即上传至「${getCategoryMeta(uploadCategory).label}」分类`
                : '拖拽图片到此处，或点击选择本地参考图'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            支持批量多选 · PNG / JPG / WebP · 单文件最大 10MB · 当前默认归类为「{getCategoryMeta(uploadCategory).label}」
          </p>
        </div>

        {validationErrors.length > 0 && (
          <div className="rounded-xl border border-rose-200 bg-rose-50/90 px-4 py-3 text-xs text-rose-700">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-rose-600" />
                <div className="space-y-1">
                  <p className="font-semibold text-rose-800">部分文件未通过安全格式校验：</p>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {validationErrors.map((msg, idx) => (
                      <li key={idx}>{msg}</li>
                    ))}
                  </ul>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setValidationErrors([])}
                className="rounded-lg p-1 text-rose-500 hover:bg-rose-100 hover:text-rose-700 transition-colors"
                aria-label="关闭校验提示"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 分类过滤胶囊 + 搜索栏 */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 lg:pb-0 flow-scrollbar-thin">
          {filterTabs.map((tab) => {
            const isActive = activeCategory === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setActiveCategory(tab.key)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-all ${
                  isActive
                    ? 'bg-[#0B1220] text-white border-[#0B1220] shadow-soft'
                    : 'bg-white text-slate-600 border-slate-900/[0.10] hover:border-slate-900/[0.22] hover:text-[#0B1220]'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[11px] leading-none pf-num ${
                    isActive
                      ? 'bg-white/20 text-white'
                      : 'bg-[#F1F4F8] text-slate-500'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full lg:w-72 shrink-0">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索 @素材名、外貌或风格描述…"
            className="pf-input pl-9 pr-9 py-2 text-xs rounded-full"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              aria-label="清空搜索"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 素材网格 / 空态 */}
      {assets.length === 0 ? (
        <div className="pf-panel px-6 py-14 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#EEF2FF] text-[#2563EB]">
            <ImagePlus className="h-6 w-6" />
          </div>
          <h3 className="text-base font-bold text-[#0B1220]">当前项目还没有一致性素材</h3>
          <p className="mx-auto mt-2 max-w-md text-xs sm:text-sm text-slate-500 leading-relaxed">
            上传主角定妆照、商品白底图、理想画风参考图，或从成片流中将生成的优质画面存为素材、提取视频尾帧。添加后即可在提示词中用 <span className="font-semibold text-[#1D4ED8]">@名称</span> 贯穿全片。
          </p>
          <div className="mt-5">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="pf-btn-blue text-xs px-5 py-2.5"
            >
              <UploadCloud className="h-4 w-4" />
              <span>立即上传第一张参考图</span>
            </button>
          </div>
        </div>
      ) : filteredAssets.length === 0 ? (
        <div className="pf-panel px-6 py-12 text-center space-y-3">
          <p className="text-sm font-semibold text-[#0B1220]">当前筛选条件下没有匹配的素材</p>
          <p className="text-xs text-slate-500">
            尝试切换其他分类胶囊，或清空关键词重新检索。
          </p>
          <div>
            <button
              type="button"
              onClick={() => {
                setActiveCategory('all');
                setSearchQuery('');
              }}
              className="pf-btn-secondary text-xs py-2 px-4"
            >
              重置筛选条件
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filteredAssets.map((asset) => {
            const catMeta = getCategoryMeta(asset.category);
            const CatIcon = catMeta.icon;
            const sourceLabel = getSourceLabel(asset.source_type);
            const isEditing = editingAssetId === asset.id;
            const isSaving = savingAssetId === asset.id;
            const isDeleting = deletingAssetId === asset.id;
            const isConfirmingDelete = confirmDeleteId === asset.id;
            const isCopied = copiedAssetId === asset.id;
            const sizeText = formatFileSize(asset.size_bytes);
            const dimText =
              asset.width > 0 && asset.height > 0 ? `${asset.width}×${asset.height}` : '';

            return (
              <article
                key={asset.id}
                className="group flex flex-col overflow-hidden rounded-[20px] border border-slate-900/[0.08] bg-white shadow-panel pf-card-hover"
              >
                {/* 480px WebP 缩略图区域 */}
                <div className="relative aspect-[4/3] w-full overflow-hidden bg-[#F1F4F8]">
                  <img
                    src={getAssetImageSrc(asset)}
                    alt={asset.name}
                    loading="lazy"
                    decoding="async"
                    onClick={() => setPreviewAsset(asset)}
                    onError={() => {
                      if (!fallbackImageIds[asset.id] && asset.url && asset.thumbUrl !== asset.url) {
                        setFallbackImageIds((prev) => ({ ...prev, [asset.id]: true }));
                      }
                    }}
                    className="h-full w-full object-cover cursor-zoom-in transition-transform duration-300 group-hover:scale-[1.03]"
                  />

                  {/* 左上：分类彩色微标 */}
                  <div className="pointer-events-none absolute left-2.5 top-2.5 flex items-center gap-1.5">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold shadow-soft backdrop-blur-md ${catMeta.badgeClass}`}
                    >
                      <CatIcon className="h-3 w-3" />
                      {catMeta.label}
                    </span>
                    {sourceLabel && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-white/80 bg-white/90 px-2 py-0.5 text-[10px] font-medium text-slate-600 shadow-soft backdrop-blur-md">
                        <Film className="h-2.5 w-2.5 text-[#2563EB]" />
                        {sourceLabel}
                      </span>
                    )}
                  </div>

                  {/* 右上：高清大图预览按钮 */}
                  <button
                    type="button"
                    onClick={() => setPreviewAsset(asset)}
                    title="查看大图与详情"
                    aria-label={`预览素材 ${asset.name}`}
                    className="absolute right-2.5 top-2.5 flex h-7 w-7 items-center justify-center rounded-full border border-white/80 bg-white/90 text-slate-600 opacity-90 shadow-soft backdrop-blur-md transition-all hover:bg-white hover:text-[#0B1220] group-hover:opacity-100"
                  >
                    <Maximize2 className="h-3.5 w-3.5" />
                  </button>

                  {/* 左下：分辨率与体积标签 */}
                  {(dimText || sizeText) && (
                    <div className="pointer-events-none absolute bottom-2 left-2.5">
                      <span className="inline-flex items-center rounded-full border border-white/75 bg-white/90 px-2 py-0.5 text-[10px] font-medium text-slate-700 backdrop-blur-md pf-num">
                        {[dimText, sizeText].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                  )}
                </div>

                {/* 卡片主体内容 */}
                <div className="flex flex-1 flex-col p-3.5 space-y-3">
                  {isEditing ? (
                    /* 行内编辑表单 */
                    <div className="space-y-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          @素材引用名
                        </label>
                        <div className="relative">
                          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-bold text-[#2563EB]">
                            @
                          </span>
                          <input
                            type="text"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            maxLength={40}
                            placeholder="如：主角林岚 / 银色机械表"
                            className="pf-input py-1.5 pl-6 pr-2.5 text-xs rounded-lg"
                            autoFocus
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          素材分类
                        </label>
                        <select
                          value={editCategory}
                          onChange={(e) => setEditCategory(e.target.value as FlowAssetCategory)}
                          className="pf-select py-1.5 px-2.5 text-xs rounded-lg"
                        >
                          {EDIT_CATEGORY_OPTIONS.map((cat) => (
                            <option key={cat} value={cat}>
                              {getCategoryMeta(cat).label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          外貌 / 材质 / 风格一致性描述
                        </label>
                        <textarea
                          value={editDescription}
                          onChange={(e) => setEditDescription(e.target.value)}
                          rows={3}
                          maxLength={400}
                          placeholder="补充人物五官、服装配色、商品细节或光影风格，跨镜头与跨通道生成时自动增强一致性…"
                          className="pf-input py-1.5 px-2.5 text-xs rounded-lg resize-none leading-relaxed"
                        />
                      </div>

                      <div className="flex items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={cancelEditing}
                          disabled={isSaving}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-[#F1F4F8] transition-colors"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => void submitEdit(asset)}
                          disabled={isSaving}
                          className="inline-flex items-center gap-1 rounded-lg bg-[#0B1220] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#1E293B] transition-colors disabled:opacity-50"
                        >
                          {isSaving ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Save className="h-3.5 w-3.5" />
                          )}
                          <span>保存</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    /* 正常展示态 */
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => void handleCopyMention(asset)}
                          title={`点击复制 @${asset.name}，在底部提示词框引用`}
                          className={`inline-flex items-center gap-1 max-w-full rounded-full border px-2.5 py-1 text-xs font-semibold transition-all ${
                            isCopied
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : 'border-[#C7D2FE] bg-[#EEF2FF] text-[#1D4ED8] hover:bg-[#E0E7FF] hover:border-[#93C5FD]'
                          }`}
                        >
                          <span className="truncate">@{asset.name}</span>
                          {isCopied ? (
                            <Check className="h-3 w-3 shrink-0 text-emerald-600" />
                          ) : (
                            <Copy className="h-3 w-3 shrink-0 opacity-75" />
                          )}
                        </button>
                      </div>

                      {asset.description ? (
                        <p
                          className="text-xs text-slate-600 leading-relaxed line-clamp-2 min-h-[2.25rem]"
                          title={asset.description}
                        >
                          {asset.description}
                        </p>
                      ) : (
                        <button
                          type="button"
                          onClick={() => startEditing(asset)}
                          className="min-h-[2.25rem] w-full rounded-xl border border-dashed border-slate-200/90 bg-[#F8F9FB] px-2.5 py-1.5 text-left text-[11px] text-slate-400 transition-colors hover:border-[#2563EB]/40 hover:text-slate-600"
                        >
                          + 补充外貌/风格描述，提升跨镜头与跨通道一致性…
                        </button>
                      )}

                      {/* 一键 Flow 联动按钮组 */}
                      <div className="mt-auto space-y-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => onAddIngredient(asset)}
                          className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#EEF2FF] border border-[#C7D2FE]/90 px-3 py-2 text-xs font-semibold text-[#1D4ED8] transition-all hover:bg-[#2563EB] hover:text-white hover:border-[#2563EB] active:scale-[0.99]"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>加入素材槽 (@)</span>
                        </button>

                        <div className="grid grid-cols-2 gap-1.5">
                          <button
                            type="button"
                            onClick={() => onAssignStartFrame(asset)}
                            className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-900/[0.10] bg-white px-2.5 py-1.5 text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8] hover:border-slate-900/[0.20]"
                          >
                            <Frame className="h-3.5 w-3.5 text-[#2563EB]" />
                            <span>设为首帧</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onAssignEndFrame(asset)}
                            className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-900/[0.10] bg-white px-2.5 py-1.5 text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8] hover:border-slate-900/[0.20]"
                          >
                            <Frame className="h-3.5 w-3.5 text-emerald-600" />
                            <span>设为尾帧</span>
                          </button>
                        </div>
                      </div>

                      {/* 底部编辑与删除工具栏 */}
                      <div className="flex items-center justify-between border-t border-slate-100 pt-2.5">
                        {isConfirmingDelete ? (
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="text-[11px] font-medium text-rose-600">确认删除该素材？</span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-[#F1F4F8]"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => void handleConfirmDelete(asset)}
                                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                              >
                                {isDeleting && <Loader2 className="h-3 w-3 animate-spin" />}
                                确认删除
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => startEditing(asset)}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                              <span>编辑</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(asset.id)}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              <span>删除</span>
                            </button>
                          </>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* 原图预览弹窗 */}
      <Modal
        open={Boolean(previewAsset)}
        onClose={() => setPreviewAsset(null)}
        title={previewAsset ? `@${previewAsset.name}` : '素材详情'}
        subtitle={
          previewAsset
            ? `${getCategoryMeta(previewAsset.category).label}${
                previewAsset.width > 0 && previewAsset.height > 0
                  ? ` · ${previewAsset.width}×${previewAsset.height}`
                  : ''
              }${previewAsset.size_bytes ? ` · ${formatFileSize(previewAsset.size_bytes)}` : ''}`
            : undefined
        }
        maxWidthClass="max-w-3xl"
      >
        {previewAsset && (
          <div className="space-y-4">
            <div className="overflow-hidden rounded-2xl border border-slate-200/80 bg-[#F8F9FB] flex items-center justify-center max-h-[54vh]">
              <img
                src={previewAsset.url}
                alt={previewAsset.name}
                className="max-h-[54vh] w-auto object-contain"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200/80 bg-[#F8F9FB] px-4 py-3">
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyMention(previewAsset)}
                    className="inline-flex items-center gap-1 rounded-full border border-[#C7D2FE] bg-[#EEF2FF] px-2.5 py-0.5 text-xs font-semibold text-[#1D4ED8] hover:bg-[#E0E7FF]"
                  >
                    <span>@{previewAsset.name}</span>
                    <Copy className="h-3 w-3" />
                  </button>
                  <span className="text-[11px] text-slate-400">
                    创建于 {formatDateTime(previewAsset.created_at)}
                  </span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {previewAsset.description || '尚未填写外貌/风格描述，点击素材卡「编辑」可随时补充。'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  onAssignStartFrame(previewAsset);
                  setPreviewAsset(null);
                }}
                className="pf-btn-secondary text-xs py-2 px-4"
              >
                <Frame className="h-3.5 w-3.5 text-[#2563EB]" />
                <span>设为首帧</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onAssignEndFrame(previewAsset);
                  setPreviewAsset(null);
                }}
                className="pf-btn-secondary text-xs py-2 px-4"
              >
                <Frame className="h-3.5 w-3.5 text-emerald-600" />
                <span>设为尾帧</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onAddIngredient(previewAsset);
                  setPreviewAsset(null);
                }}
                className="pf-btn-blue text-xs py-2 px-4"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>加入素材槽 (@)</span>
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default FlowAssetsLibrary;
