import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  FileSpreadsheet,
  FolderOpen,
  Loader2,
  Maximize2,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import type { FlowAsset } from '@/types/flow';
import {
  BatchSettingsPopover,
  type BatchSettingsPopoverProps,
} from './BatchSettingsPopover';

export interface BatchComposerDockProps {
  promptsText: string;
  onChangePromptsText: (val: string) => void;
  promptCount: number;
  totalImageCount: number;
  maxPrompts: number;
  referenceAssets: FlowAsset[];
  maxReferenceAssets: number;
  uploadingRef: boolean;
  onUploadReferenceFiles: (files: File[]) => Promise<void>;
  onRemoveReferenceAsset: (assetId: string) => void;
  onOpenFlowAssetPicker: () => void;
  onImportPromptFile: (file: File) => void;
  onFillSamples: () => void;
  submitting: boolean;
  canSubmit: boolean;
  onSubmit: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  leftOffsetClass?: string;
  settingsProps: Omit<BatchSettingsPopoverProps, 'maxHeightPx'>;
}

type BatchPopoverType = null | 'plus_menu' | 'settings';

function hasFileDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  return Array.from(dt.types ?? []).includes('Files');
}

function isPromptImportFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.txt') || lower.endsWith('.csv')) return true;
  return file.type === 'text/plain' || file.type === 'text/csv';
}

function normalizeClipboardImageFile(file: File, index: number): File {
  const trimmedName = (file.name || '').trim();
  const isGenericName = !trimmedName || /^image\.(png|jpe?g|webp)$/i.test(trimmedName);
  if (!isGenericName) return file;
  const ext = file.type === 'image/jpeg' ? 'jpg' : file.type === 'image/webp' ? 'webp' : 'png';
  const nextName = `参考图_${Date.now().toString().slice(-5)}_${index + 1}.${ext}`;
  try {
    return new File([file], nextName, { type: file.type || 'image/png' });
  } catch {
    return file;
  }
}

export function BatchComposerDock({
  promptsText,
  onChangePromptsText,
  promptCount,
  totalImageCount,
  maxPrompts,
  referenceAssets,
  maxReferenceAssets,
  uploadingRef,
  onUploadReferenceFiles,
  onRemoveReferenceAsset,
  onOpenFlowAssetPicker,
  onImportPromptFile,
  onFillSamples,
  submitting,
  canSubmit,
  onSubmit,
  collapsed,
  onToggleCollapse,
  leftOffsetClass = 'left-0',
  settingsProps,
}: BatchComposerDockProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dockCardRef = useRef<HTMLDivElement | null>(null);
  const activePopoverRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const refFileInputRef = useRef<HTMLInputElement | null>(null);
  const promptFileInputRef = useRef<HTMLInputElement | null>(null);

  const [activePopover, setActivePopover] = useState<BatchPopoverType>(null);
  const [popoverMaxHeight, setPopoverMaxHeight] = useState<number>(480);
  const dragDepthRef = useRef(0);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  const isOverLimit = totalImageCount > maxPrompts;
  const isMultiline =
    promptCount > 1 || promptsText.includes('\n') || promptsText.length > 24;

  const settingsSummary = useMemo(() => {
    const modelLabel = settingsProps.selectedModel?.name ?? '选择模型';
    const ratioLabel =
      settingsProps.aspectRatio === 'auto'
        ? settingsProps.detectedPromptRatios.length === 1
          ? `智能(${settingsProps.detectedPromptRatios[0]})`
          : settingsProps.detectedPromptRatios.length > 1
            ? '智能多比例'
            : '跟随提示词'
        : settingsProps.aspectRatio;
    const parts = [modelLabel, ratioLabel];
    if (settingsProps.repeatCount > 1) {
      parts.push(`×${settingsProps.repeatCount}张`);
    }
    parts.push(`${settingsProps.concurrency}路`);
    if (referenceAssets.length > 0) {
      parts.push(`${referenceAssets.length}垫图`);
    }
    return parts.join(' · ');
  }, [
    settingsProps.selectedModel?.name,
    settingsProps.aspectRatio,
    settingsProps.detectedPromptRatios,
    settingsProps.repeatCount,
    settingsProps.concurrency,
    referenceAssets.length,
  ]);

  // Auto-resize bulk prompts textarea smoothly (single-row 36px vs full-width 2-tier 58-164px)
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!promptsText) {
      el.style.height = '36px';
      return;
    }
    el.style.height = 'auto';
    const minH = isMultiline ? 58 : 36;
    const maxH = isMultiline ? 164 : 60;
    const nextHeight = Math.min(maxH, Math.max(minH, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [promptsText, collapsed, isMultiline]);

  // Reset open popovers and drag overlay whenever dock collapses
  useEffect(() => {
    if (collapsed) {
      setActivePopover(null);
      dragDepthRef.current = 0;
      setIsDraggingFile(false);
    }
  }, [collapsed]);

  // Dynamically measure safe viewport max-height above dock card so popovers never clip (top >= 72px)
  const recomputePopoverMaxHeight = useCallback(() => {
    if (typeof window === 'undefined') return;
    const dockRect = dockCardRef.current?.getBoundingClientRect();
    const dockTop = dockRect && dockRect.top > 0 ? dockRect.top : window.innerHeight - 160;
    // Popover sits `mb-2.5` (10px) above dockTop; reserve >= 72px at viewport top -> total margin 84px.
    const available = Math.floor(dockTop - 84);
    setPopoverMaxHeight(Math.max(180, Math.min(560, available)));
  }, []);

  useLayoutEffect(() => {
    if (!activePopover) return;
    recomputePopoverMaxHeight();

    window.addEventListener('resize', recomputePopoverMaxHeight);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && dockCardRef.current) {
      ro = new ResizeObserver(() => recomputePopoverMaxHeight());
      ro.observe(dockCardRef.current);
    }
    return () => {
      window.removeEventListener('resize', recomputePopoverMaxHeight);
      ro?.disconnect();
    };
  }, [activePopover, recomputePopoverMaxHeight]);

  // Close all popovers reliably on capture-phase outside pointerdown & Escape
  useEffect(() => {
    if (!activePopover) return;

    const stampClosed = () => {
      if (dockCardRef.current) {
        dockCardRef.current.dataset.flowPopoverClosedAt = String(Date.now());
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const targetNode = event.target as Node | null;
      if (!targetNode) return;
      const targetEl = targetNode instanceof Element ? targetNode : targetNode.parentElement;

      const insidePopover = Boolean(
        activePopoverRef.current && activePopoverRef.current.contains(targetNode),
      );
      const triggerAttr =
        targetEl?.closest?.('[data-popover-trigger]')?.getAttribute('data-popover-trigger') ??
        null;

      if (!insidePopover && !triggerAttr) {
        stampClosed();
        setActivePopover(null);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        stampClosed();
        setActivePopover(null);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [activePopover]);

  const togglePopover = (target: BatchPopoverType) => {
    setActivePopover((prev) => (prev === target ? null : target));
  };

  const handleTriggerSubmit = useCallback(() => {
    if (!canSubmit || submitting) return;
    setActivePopover(null);
    onSubmit();
  }, [canSubmit, onSubmit, submitting]);

  const handleRefFileInputChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    await onUploadReferenceFiles(files);
  };

  const handlePromptFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    onImportPromptFile(file);
  };

  const handleComposerPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const dt = event.clipboardData;
    if (!dt) return;

    const rawImages: File[] = [];
    const items = Array.from(dt.items ?? []);
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) rawImages.push(file);
      }
    }
    if (rawImages.length === 0 && dt.files && dt.files.length > 0) {
      for (const file of Array.from(dt.files)) {
        if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|svg)$/i.test(file.name)) {
          rawImages.push(file);
        }
      }
    }
    if (rawImages.length === 0) return;

    event.preventDefault();
    const normalized = rawImages.map((f, idx) => normalizeClipboardImageFile(f, idx));
    void onUploadReferenceFiles(normalized);
  };

  const handleComposerDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFile(true);
  };

  const handleComposerDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!isDraggingFile) setIsDraggingFile(true);
  };

  const handleComposerDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileDrag(event.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFile(false);
    }
  };

  const handleComposerDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFile(false);

    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length === 0) return;

    if (collapsed) {
      onToggleCollapse();
    }

    const promptFiles: File[] = [];
    const otherFiles: File[] = [];
    for (const file of files) {
      if (isPromptImportFile(file)) {
        promptFiles.push(file);
      } else {
        otherFiles.push(file);
      }
    }

    if (promptFiles.length > 0) {
      onImportPromptFile(promptFiles[0]);
    }
    if (otherFiles.length > 0) {
      void onUploadReferenceFiles(otherFiles);
    }
  };

  const handleTextareaKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvt = event.nativeEvent as KeyboardEvent;
    const isImeComposing =
      Boolean(nativeEvt.isComposing) || event.keyCode === 229 || nativeEvt.keyCode === 229;

    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !isImeComposing) {
      event.preventDefault();
      handleTriggerSubmit();
    }
  };

  // ======================== Collapsed Capsule View ========================
  if (collapsed) {
    return (
      <div
        ref={containerRef}
        className={`pointer-events-none fixed right-0 bottom-5 z-30 flex justify-center px-3 sm:px-6 transition-[left] duration-200 ${leftOffsetClass}`}
      >
        <div
          data-batch-composer-root="true"
          data-flow-popover-open="false"
          onDragEnter={handleComposerDragEnter}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
          className={`pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-full border px-2 py-1.5 shadow-modal backdrop-blur-2xl transition-all ${
            isDraggingFile
              ? 'border-2 border-dashed border-[#2563EB] bg-[#EEF2FF]/95'
              : 'border-slate-900/[0.10] bg-white/[0.95] hover:border-slate-900/[0.16]'
          }`}
        >
          <button
            type="button"
            onClick={onToggleCollapse}
            className="flex min-w-0 flex-1 items-center gap-2.5 pl-0.5 text-left"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#F1F4F8] text-[#0B1220]">
              <Plus className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate text-sm text-slate-500">
              {promptCount > 0 ? `已准备 ${promptCount} 条提示词 · 继续批量做图...` : '继续批量做图...'}
            </span>
          </button>

          <button
            type="button"
            onClick={onToggleCollapse}
            title="展开批量生图指令栏"
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-slate-900/[0.08] bg-[#F8F9FB] px-3 text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
          >
            <Maximize2 className="h-3 w-3" />
            <span>展开</span>
          </button>

          <button
            type="button"
            data-testid="batch-submit-btn"
            aria-label={submitting ? '提交中...' : '开始批量生成'}
            disabled={!canSubmit || submitting}
            onClick={handleTriggerSubmit}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#0B1220] text-white shadow-soft transition-all hover:bg-[#1E293B] active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-35"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ArrowRight className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>
    );
  }

  // ======================== Expanded Single-Capsule Batch Composer ========================
  return (
    <div
      ref={containerRef}
      className={`pointer-events-none fixed right-0 bottom-5 z-30 flex justify-center px-3 sm:px-6 transition-[left] duration-200 ${leftOffsetClass}`}
    >
      {/* Hidden local file inputs */}
      <input
        ref={refFileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        className="hidden"
        onChange={(e) => void handleRefFileInputChange(e)}
      />
      <input
        ref={promptFileInputRef}
        type="file"
        accept=".txt,.csv,text/plain,text/csv"
        className="hidden"
        onChange={handlePromptFileInputChange}
      />

      <div className="pointer-events-auto relative w-full max-w-[760px]">
        {/* ======================== Floating Popovers Above Dock ======================== */}

        {/* 1) + Quick Attach & Batch Tools Menu Popover */}
        {activePopover === 'plus_menu' && (
          <div
            ref={activePopoverRef}
            role="menu"
            aria-label="添加参考图或批量工具"
            data-flow-popover="batch-plus-menu"
            data-testid="batch-plus-menu"
            style={{ maxHeight: `${popoverMaxHeight}px` }}
            className="absolute bottom-full left-0 z-40 mb-2.5 w-56 overflow-y-auto rounded-2xl border border-slate-200/90 bg-white/[0.97] p-1.5 shadow-modal backdrop-blur-xl flow-scrollbar-thin"
          >
            <button
              type="button"
              role="menuitem"
              data-testid="batch-plus-upload-ref"
              disabled={uploadingRef || referenceAssets.length >= maxReferenceAssets}
              onClick={() => {
                setActivePopover(null);
                refFileInputRef.current?.click();
              }}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <Upload className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <span className="truncate">上传服装 / 商品参考图</span>
              </span>
              {referenceAssets.length > 0 && (
                <span className="pf-num shrink-0 text-[10px] text-slate-400">
                  {referenceAssets.length}/{maxReferenceAssets}
                </span>
              )}
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="batch-plus-pick-asset"
              onClick={() => {
                setActivePopover(null);
                onOpenFlowAssetPicker();
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="truncate">从 Flow 素材库选参考图</span>
            </button>

            <div className="my-1 border-t border-slate-100" />

            <button
              type="button"
              role="menuitem"
              data-testid="batch-plus-import-file"
              onClick={() => {
                setActivePopover(null);
                promptFileInputRef.current?.click();
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="truncate">导入 TXT / CSV 提示词</span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="batch-plus-fill-samples"
              onClick={() => {
                setActivePopover(null);
                onFillSamples();
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
              <span className="truncate">填充电商装饰画示例（6 条）</span>
            </button>

            {promptsText.length > 0 && (
              <>
                <div className="my-1 border-t border-slate-100" />
                <button
                  type="button"
                  role="menuitem"
                  data-testid="batch-plus-clear-prompts"
                  onClick={() => {
                    setActivePopover(null);
                    onChangePromptsText('');
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50"
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">清空全部提示词</span>
                </button>
              </>
            )}
          </div>
        )}

        {/* 2) Compact Vertical Batch Settings Popover */}
        {activePopover === 'settings' && (
          <div
            ref={activePopoverRef}
            className="absolute bottom-full left-1/2 z-40 mb-2.5 -translate-x-1/2"
          >
            <BatchSettingsPopover
              {...settingsProps}
              onOpenRedeemModal={() => {
                setActivePopover(null);
                settingsProps.onOpenRedeemModal();
              }}
              maxHeightPx={popoverMaxHeight}
            />
          </div>
        )}

        {/* ======================== Main Frosted White Single Capsule ======================== */}
        <div
          ref={dockCardRef}
          data-batch-composer-root="true"
          data-flow-popover-open={activePopover !== null ? 'true' : 'false'}
          onPaste={handleComposerPaste}
          onDragEnter={handleComposerDragEnter}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
          className="relative rounded-[28px] border border-slate-900/[0.10] bg-white/[0.95] shadow-modal backdrop-blur-2xl transition-all"
        >
          {/* Drag-and-Drop Aurora Blue Dashed Overlay */}
          {isDraggingFile && (
            <div
              data-testid="batch-drop-overlay"
              className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center gap-1 rounded-[28px] border-2 border-dashed border-[#2563EB] bg-[#EEF2FF]/92 text-[#1D4ED8] backdrop-blur-sm"
            >
              <div className="flex items-center gap-2 text-xs font-bold text-[#1D4ED8]">
                <Upload className="h-4 w-4 text-[#2563EB]" />
                <span>松开上传参考图或导入 TXT/CSV 提示词</span>
              </div>
            </div>
          )}

          {/* Conditional Reference Chips Strip */}
          {referenceAssets.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 px-3.5 pt-2.5 pb-1.5">
              <span className="pf-num text-[11px] font-medium text-slate-500">
                垫图 ({referenceAssets.length}/{maxReferenceAssets})
              </span>

              {referenceAssets.map((asset) => (
                <div
                  key={asset.id}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.09] bg-white py-0.5 pl-1 pr-1.5 shadow-soft"
                >
                  <img
                    src={asset.thumbUrl || asset.url}
                    alt={asset.name}
                    className="h-5 w-5 shrink-0 rounded-full border border-slate-200 object-cover"
                  />
                  <span className="max-w-[110px] truncate text-xs font-medium text-[#0B1220]">
                    {asset.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemoveReferenceAsset(asset.id)}
                    aria-label={`移除参考图 ${asset.name}`}
                    className="inline-flex h-4 w-4 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}

              {referenceAssets.length < maxReferenceAssets && (
                <button
                  type="button"
                  disabled={uploadingRef}
                  onClick={() => refFileInputRef.current?.click()}
                  title="继续上传参考图"
                  aria-label="继续上传参考图"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-dashed border-slate-300 bg-[#F8F9FB] text-slate-500 transition-colors hover:border-[#0B1220] hover:bg-white hover:text-[#0B1220] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {uploadingRef ? (
                    <Loader2 className="h-3 w-3 animate-spin text-[#2563EB]" />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>
          )}

          {/* Over-Limit Warning Strip */}
          {isOverLimit && (
            <div
              role="alert"
              data-testid="batch-overlimit-strip"
              className={`flex items-center gap-1.5 border-b border-rose-200/80 bg-rose-50/90 px-4 py-1.5 text-[11px] font-medium text-rose-700 ${
                referenceAssets.length === 0 ? 'rounded-t-[27px]' : ''
              }`}
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
              <span className="pf-num truncate">
                单批上限 {maxPrompts} 张（当前共 {totalImageCount} 张，请减少提示词行数或每条张数）
              </span>
            </div>
          )}

          {/* Adaptive Input Area: Single Sleek Row (idle) -> Full-Width 2-Tier (multi-line bulk) */}
          <div
            data-composer-layout={isMultiline ? 'multiline' : 'single'}
            className={
              isMultiline
                ? 'grid grid-cols-[auto_1fr] items-center gap-x-2'
                : 'grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-x-2 px-2.5 py-2'
            }
          >
            {/* Textarea stays at constant DOM position so focus & IME never reset across mode switches */}
            <textarea
              ref={textareaRef}
              data-testid="batch-prompts-input"
              aria-label="批量提示词输入框"
              rows={1}
              value={promptsText}
              onChange={(e) => onChangePromptsText(e.target.value)}
              onKeyDown={handleTextareaKeyDown}
              placeholder="每行一条提示词，支持贴参考图或拖入 TXT/CSV"
              title="Enter 换行，Ctrl+Enter / Cmd+Enter 提交，支持 Ctrl+V 粘贴参考图或拖入 TXT/CSV"
              className={
                isMultiline
                  ? 'col-span-2 row-start-1 w-full min-w-0 resize-none border-b border-slate-100/90 bg-transparent px-4 pt-3 pb-2 text-sm leading-6 text-[#0B1220] placeholder:text-slate-400 focus:outline-none flow-scrollbar-thin'
                  : `col-start-2 row-start-1 w-full min-w-0 resize-none bg-transparent py-1.5 text-sm leading-6 text-[#0B1220] placeholder:text-slate-400 focus:outline-none flow-scrollbar-thin${!promptsText ? ' overflow-hidden' : ''}`
              }
            />

            {/* Left Circular + Button (plus quiet hint in 2-tier multiline mode) */}
            <div
              className={
                isMultiline
                  ? 'col-start-1 row-start-2 flex items-center gap-2.5 py-2 pl-2.5'
                  : 'col-start-1 row-start-1 flex items-center'
              }
            >
              <button
                type="button"
                data-testid="batch-plus-btn"
                data-popover-trigger="plus_menu"
                aria-label="添加参考图或批量工具"
                aria-expanded={activePopover === 'plus_menu'}
                title="上传参考图、从素材库选择、导入 TXT/CSV 或填充示例"
                onClick={() => togglePopover('plus_menu')}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors ${
                  activePopover === 'plus_menu'
                    ? 'bg-[#0B1220] text-white'
                    : 'bg-[#F1F4F8] text-slate-700 hover:bg-slate-200/80 hover:text-[#0B1220]'
                }`}
              >
                {uploadingRef ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : activePopover === 'plus_menu' ? (
                  <X className="h-4 w-4" />
                ) : (
                  <Plus className="h-4 w-4" />
                )}
              </button>
              {isMultiline && (
                <span className="hidden select-none text-[11px] text-slate-400 sm:inline">
                  每行一条 · Ctrl+Enter 开跑
                </span>
              )}
            </div>

            {/* Right Controls */}
            <div
              className={
                isMultiline
                  ? 'col-start-2 row-start-2 flex shrink-0 items-center justify-end gap-1.5 py-2 pr-2.5'
                  : 'col-start-3 row-start-1 flex shrink-0 items-center gap-1.5 pb-0.5'
              }
            >
              {/* Live Line / Total Image Count Pill */}
              {promptCount > 0 && (
                <span
                  data-testid="batch-prompt-count-pill"
                  title={
                    settingsProps.repeatCount > 1
                      ? `${promptCount} 条提示词 × 每条 ${settingsProps.repeatCount} 张 = 共生成 ${totalImageCount} 张`
                      : `共 ${promptCount} 条提示词（每条生成 1 张；如需同提示词出多张，可在参数中选「每条生成张数」）`
                  }
                  className={`pf-num shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                    isOverLimit
                      ? 'bg-rose-50 text-rose-600'
                      : 'bg-[#EEF2FF] text-[#1D4ED8]'
                  }`}
                >
                  {settingsProps.repeatCount > 1
                    ? `${promptCount}条×${settingsProps.repeatCount}=${totalImageCount}张`
                    : `${promptCount} 张`}
                </span>
              )}

              {/* Compact Settings Summary Pill */}
              <button
                type="button"
                data-testid="batch-settings-btn"
                data-popover-trigger="settings"
                aria-label="批量生成参数设置"
                aria-expanded={activePopover === 'settings'}
                onClick={() => togglePopover('settings')}
                className={`inline-flex h-8 ${
                  isMultiline ? 'max-w-[52vw] sm:max-w-[320px]' : 'max-w-[44vw] sm:max-w-[260px]'
                } items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors ${
                  activePopover === 'settings'
                    ? 'border-slate-900/[0.16] bg-[#F1F4F8] text-[#0B1220]'
                    : 'border-slate-900/[0.08] bg-[#F8F9FB] text-slate-700 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                }`}
              >
                <span className="pf-num truncate">{settingsSummary}</span>
              </button>

              {/* Submit CTA Button */}
              {promptCount > 0 ? (
                <button
                  type="button"
                  data-testid="batch-submit-btn"
                  aria-label={submitting ? '提交中...' : `开跑（${promptCount} 条）`}
                  disabled={!canSubmit || submitting}
                  onClick={handleTriggerSubmit}
                  title="点击或按 Ctrl+Enter / Cmd+Enter 立即开跑"
                  className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full bg-[#0B1220] px-3.5 text-xs font-semibold text-white shadow-soft transition-all hover:bg-[#1E293B] active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Zap className="h-3.5 w-3.5" />
                  )}
                  <span>开跑</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="batch-submit-btn"
                  aria-label={submitting ? '提交中...' : '开始批量生成'}
                  disabled={!canSubmit || submitting}
                  onClick={handleTriggerSubmit}
                  title="请先输入至少一条提示词"
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#0B1220] text-white shadow-soft transition-all hover:bg-[#1E293B] active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowRight className="h-4 w-4" />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default BatchComposerDock;
