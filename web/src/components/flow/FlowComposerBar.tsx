import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRight,
  Camera,
  Check,
  FastForward,
  FolderOpen,
  Frame,
  GitBranch,
  Layers,
  Loader2,
  Lock,
  Maximize2,
  Plus,
  Search,
  Undo2,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from 'lucide-react';
import { FlowCameraControls } from '@/components/flow/FlowCameraControls';
import {
  FlowSettingsPopover,
  type FlowSettingsPatch,
} from '@/components/flow/FlowSettingsPopover';
import { useToast } from '@/context/ToastContext';
import { ApiError } from '@/lib/api';
import { flowApi } from '@/lib/flowApi';
import {
  getCameraMotionById,
  getFlowAssetCategoryMeta,
  getShotFramingById,
} from '@/lib/flowPresets';
import { getModelResolutions } from '@/lib/format';
import type { ModelItem } from '@/types/api';
import type { FlowAspectRatio, FlowAsset, FlowMode } from '@/types/flow';

export interface FlowComposerDraft {
  mode: FlowMode;
  prompt: string;
  negativePrompt: string;
  modelId: string;
  aspectRatio: FlowAspectRatio;
  resolution: string;
  durationSeconds: number;
  withAudio: boolean;
  fps: number;
  count: number;
  seed: string;
  cameraMotion: string;
  shotFraming: string;
  startFrameAsset: FlowAsset | null;
  endFrameAsset: FlowAsset | null;
  ingredientAssets: FlowAsset[];
  parentJobId: string | null;
  autoAddToScene: boolean;
  insertAfterClipId: string | null;
  contextBanner: string | null;
}

export interface FlowComposerBarProps {
  draft: FlowComposerDraft;
  onChange: (patch: Partial<FlowComposerDraft>) => void;
  onSubmit: () => Promise<void>;
  submitting: boolean;
  collapsed: boolean;
  onToggleCollapse: () => void;
  imageModels: ModelItem[];
  videoModels: ModelItem[];
  projectAssets: FlowAsset[];
  onUploadQuickAsset: (file: File, target: 'start' | 'end' | 'ingredient') => Promise<void>;
  onOpenAssetPicker?: (target: 'start' | 'end' | 'ingredient') => void;
  onClearContextBanner: () => void;
  estimatedCostText?: string;
  leftOffsetClass?: string;
}

type PopoverType =
  | null
  | 'plus_menu'
  | 'camera'
  | 'settings'
  | 'picker_start'
  | 'picker_end'
  | 'picker_ingredient';

type PrimaryModeTab = 'text_to_video' | 'frames_to_video' | 'ingredients_to_video' | 'create_image';

const MAX_INGREDIENTS = 3;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

interface MentionMatch {
  query: string;
  startIndex: number;
  endIndex: number;
}

function detectMentionAtCursor(text: string, cursorPos: number): MentionMatch | null {
  const before = text.slice(0, cursorPos);
  const match = /(?:^|[\s，。,.!?;:：；(\[（【])@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const atIndex = cursorPos - query.length - 1;
  if (atIndex < 0 || text[atIndex] !== '@') return null;
  return {
    query,
    startIndex: atIndex,
    endIndex: cursorPos,
  };
}

function validateUploadFile(file: File): string | null {
  const lowerName = file.name.toLowerCase();
  if (file.type === 'image/svg+xml' || lowerName.endsWith('.svg')) {
    return '出于安全规范，暂不支持上传 SVG 文件，请改用 PNG / JPG / WebP 图片';
  }
  if (!ALLOWED_MIME_TYPES.has(file.type) && !/\.(png|jpe?g|webp)$/i.test(lowerName)) {
    return '仅支持 PNG、JPG、WebP 格式图片';
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return '单张图片不能超过 10MB，请压缩后再上传';
  }
  return null;
}

function hasFileDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  return Array.from(dt.types ?? []).includes('Files');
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

export function FlowComposerBar({
  draft,
  onChange,
  onSubmit,
  submitting,
  collapsed,
  onToggleCollapse,
  imageModels,
  videoModels,
  projectAssets,
  onUploadQuickAsset,
  onOpenAssetPicker,
  onClearContextBanner,
  estimatedCostText,
  leftOffsetClass = 'left-0',
}: FlowComposerBarProps) {
  const toast = useToast();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const dockCardRef = useRef<HTMLDivElement | null>(null);
  const activePopoverRef = useRef<HTMLDivElement | null>(null);
  const mentionPopoverRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const startFileInputRef = useRef<HTMLInputElement | null>(null);
  const endFileInputRef = useRef<HTMLInputElement | null>(null);
  const ingredientFileInputRef = useRef<HTMLInputElement | null>(null);

  const [activePopover, setActivePopover] = useState<PopoverType>(null);
  const [popoverMaxHeight, setPopoverMaxHeight] = useState<number>(480);
  const [assetSearch, setAssetSearch] = useState('');
  const [uploadingTarget, setUploadingTarget] = useState<'start' | 'end' | 'ingredient' | null>(
    null,
  );
  const dragDepthRef = useRef(0);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  // Prompt enhance + 1-click undo state
  const [enhancing, setEnhancing] = useState(false);
  const [undoPromptSnapshot, setUndoPromptSnapshot] = useState<string | null>(null);

  // @ mention autocomplete state
  const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const isImageMode = draft.mode === 'create_image';
  const currentModeModels = isImageMode ? imageModels : videoModels;

  const selectedModel = useMemo(
    () => currentModeModels.find((m) => m.id === draft.modelId) ?? currentModeModels[0] ?? null,
    [currentModeModels, draft.modelId],
  );

  const activeMotionPreset = getCameraMotionById(draft.cameraMotion);
  const activeFramingPreset = getShotFramingById(draft.shotFraming);
  const hasCameraSpec = Boolean(activeMotionPreset || activeFramingPreset);

  const settingsSummary = useMemo(() => {
    if (isImageMode) {
      return `图片 · ${draft.aspectRatio} · x${draft.count}`;
    }
    const videoModeLabel =
      draft.mode === 'frames_to_video' || draft.mode === 'extend'
        ? '帧'
        : draft.mode === 'ingredients_to_video' || draft.mode === 'jump_to'
          ? '素材'
          : '视频';
    return `${videoModeLabel} · ${draft.resolution} · ${draft.durationSeconds}秒 · ${draft.aspectRatio} · x${draft.count}`;
  }, [
    isImageMode,
    draft.mode,
    draft.resolution,
    draft.durationSeconds,
    draft.aspectRatio,
    draft.count,
  ]);

  const showFramesSlots = draft.mode === 'frames_to_video' || draft.mode === 'extend';
  const showIngredientsStrip =
    !showFramesSlots &&
    (draft.ingredientAssets.length > 0 ||
      draft.mode === 'ingredients_to_video' ||
      draft.mode === 'jump_to');

  const showContextBanner = Boolean(
    draft.contextBanner || draft.mode === 'extend' || draft.mode === 'jump_to',
  );

  const useIngredientUploadFlow =
    isImageMode || draft.mode === 'ingredients_to_video' || draft.mode === 'jump_to';

  const mentionCandidates = useMemo(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query.trim().toLowerCase();
    if (!q) return projectAssets.slice(0, 8);
    return projectAssets
      .filter((asset) => {
        const cat = getFlowAssetCategoryMeta(asset.category);
        return (
          asset.name.toLowerCase().includes(q) ||
          asset.description.toLowerCase().includes(q) ||
          cat.label.toLowerCase().includes(q) ||
          cat.shortLabel.toLowerCase().includes(q)
        );
      })
      .slice(0, 8);
  }, [mentionMatch, projectAssets]);

  const filteredPickerAssets = useMemo(() => {
    const q = assetSearch.trim().toLowerCase();
    if (!q) return projectAssets;
    return projectAssets.filter((asset) => {
      const cat = getFlowAssetCategoryMeta(asset.category);
      return (
        asset.name.toLowerCase().includes(q) ||
        asset.description.toLowerCase().includes(q) ||
        cat.label.toLowerCase().includes(q)
      );
    });
  }, [assetSearch, projectAssets]);

  const isMultiline = draft.prompt.includes('\n') || draft.prompt.length > 22;

  // Auto-resize textarea cleanly across single-line and expanded multiline tiers
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = isMultiline ? 58 : 36;
    const maxH = isMultiline ? 148 : 60;
    const nextHeight = Math.min(maxH, Math.max(minH, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [draft.prompt, collapsed, isMultiline]);

  // Reset transient AI-enhance undo & @mention state whenever prompt clears (e.g., after submit)
  useEffect(() => {
    if (!draft.prompt) {
      setUndoPromptSnapshot(null);
      setMentionMatch(null);
    }
  }, [draft.prompt]);

  // Reset mention cursor index when filtered list shrinks
  useEffect(() => {
    if (mentionIndex >= mentionCandidates.length) {
      setMentionIndex(0);
    }
  }, [mentionCandidates.length, mentionIndex]);

  // Reset open popovers whenever composer collapses
  useEffect(() => {
    if (collapsed) {
      setActivePopover(null);
      setMentionMatch(null);
      dragDepthRef.current = 0;
      setIsDraggingFile(false);
    }
  }, [collapsed]);

  // Dynamically measure safe viewport max-height above the dock card so popovers never clip (top >= 72px)
  const recomputePopoverMaxHeight = useCallback(() => {
    if (typeof window === 'undefined') return;
    const dockRect = dockCardRef.current?.getBoundingClientRect();
    const dockTop = dockRect && dockRect.top > 0 ? dockRect.top : window.innerHeight - 160;
    // Popover sits `mb-2.5` (10px) above dockTop; reserve >= 72px at viewport top -> total margin 84px.
    const available = Math.floor(dockTop - 84);
    setPopoverMaxHeight(Math.max(180, Math.min(560, available)));
  }, []);

  useLayoutEffect(() => {
    if (!activePopover && !mentionMatch) return;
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
  }, [activePopover, mentionMatch, recomputePopoverMaxHeight]);

  // Close all popovers reliably on capture-phase outside pointerdown & Escape
  useEffect(() => {
    if (!activePopover && !mentionMatch) return;

    const stampClosed = () => {
      if (dockCardRef.current) {
        dockCardRef.current.dataset.flowPopoverClosedAt = String(Date.now());
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const targetNode = event.target as Node | null;
      if (!targetNode) return;
      const targetEl = targetNode instanceof Element ? targetNode : targetNode.parentElement;

      if (activePopover !== null) {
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
      }

      if (mentionMatch !== null) {
        const insideMention = Boolean(
          mentionPopoverRef.current && mentionPopoverRef.current.contains(targetNode),
        );
        const insideTextarea = Boolean(
          textareaRef.current && textareaRef.current.contains(targetNode),
        );
        if (!insideMention && !insideTextarea) {
          stampClosed();
          setMentionMatch(null);
        }
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        stampClosed();
        setActivePopover(null);
        setMentionMatch(null);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [activePopover, mentionMatch]);

  const togglePopover = (target: PopoverType) => {
    setMentionMatch(null);
    setAssetSearch('');
    setActivePopover((prev) => (prev === target ? null : target));
  };

  const handleModeSwitch = (targetMode: PrimaryModeTab) => {
    const targetIsImage = targetMode === 'create_image';
    const nextModels = targetIsImage ? imageModels : videoModels;
    const stillValidModel = nextModels.find((m) => m.id === draft.modelId);
    const chosenModel = stillValidModel ?? nextModels[0] ?? null;

    const patch: Partial<FlowComposerDraft> = {
      mode: targetMode,
    };

    // Leaving extend/jump_to resets special context
    if (draft.mode === 'extend' || draft.mode === 'jump_to') {
      patch.parentJobId = null;
      patch.insertAfterClipId = null;
      patch.contextBanner = null;
    }

    if (chosenModel && chosenModel.id !== draft.modelId) {
      const supported = getModelResolutions(chosenModel);
      patch.modelId = chosenModel.id;
      patch.resolution =
        chosenModel.default_resolution && supported.includes(chosenModel.default_resolution)
          ? chosenModel.default_resolution
          : supported[0] || (targetIsImage ? '1024x1024' : '1080p');
      if (!targetIsImage && chosenModel.supports_audio === false) {
        patch.withAudio = false;
      }
    }

    onChange(patch);
  };

  const handleSwapFrames = () => {
    if (!draft.startFrameAsset && !draft.endFrameAsset) return;
    onChange({
      startFrameAsset: draft.endFrameAsset,
      endFrameAsset: draft.startFrameAsset,
    });
  };

  const handleQuickFiles = useCallback(
    async (
      rawFiles: File[],
      source: 'paste' | 'drop' | 'select',
      explicitTarget?: 'start' | 'end' | 'ingredient',
    ) => {
      if (rawFiles.length === 0) return;

      const validFiles: File[] = [];
      let firstError: string | null = null;
      for (const file of rawFiles) {
        const err = validateUploadFile(file);
        if (err) {
          if (!firstError) firstError = err;
        } else {
          validFiles.push(file);
        }
      }

      if (firstError && validFiles.length === 0) {
        toast.warning('图片格式不符合要求', firstError);
        return;
      }
      if (firstError && validFiles.length > 0) {
        toast.warning('部分文件已跳过', firstError);
      }

      const queue: Array<{ file: File; target: 'start' | 'end' | 'ingredient' }> = [];

      if (explicitTarget === 'start' || explicitTarget === 'end') {
        queue.push({ file: validFiles[0], target: explicitTarget });
      } else if (explicitTarget === 'ingredient') {
        const remaining = MAX_INGREDIENTS - draft.ingredientAssets.length;
        if (remaining <= 0) {
          toast.warning(
            '参考图 / 素材槽已满',
            `最多同时绑定 ${MAX_INGREDIENTS} 张参考图，请先移除一张后再上传`,
          );
          return;
        }
        const batch = validFiles.slice(0, remaining);
        for (const f of batch) {
          queue.push({ file: f, target: 'ingredient' });
        }
        if (validFiles.length > remaining) {
          toast.info(`已选取前 ${remaining} 张图片`, `最多支持同时绑定 ${MAX_INGREDIENTS} 张参考图`);
        }
      } else if (
        draft.mode === 'frames_to_video' ||
        draft.mode === 'extend' ||
        draft.mode === 'text_to_video'
      ) {
        if (!draft.startFrameAsset) {
          queue.push({ file: validFiles[0], target: 'start' });
          if (validFiles.length > 1 && !draft.endFrameAsset) {
            queue.push({ file: validFiles[1], target: 'end' });
          }
        } else if (!draft.endFrameAsset) {
          queue.push({ file: validFiles[0], target: 'end' });
        } else {
          queue.push({
            file: validFiles[0],
            target: draft.mode === 'text_to_video' ? 'start' : 'end',
          });
        }
      } else {
        const remaining = MAX_INGREDIENTS - draft.ingredientAssets.length;
        if (remaining <= 0) {
          toast.warning(
            '参考图 / 素材槽已满',
            `最多同时绑定 ${MAX_INGREDIENTS} 张参考图，请先移除一张后再${source === 'paste' ? '粘贴' : '拖入'}`,
          );
          return;
        }
        const batch = validFiles.slice(0, remaining);
        for (const f of batch) {
          queue.push({ file: f, target: 'ingredient' });
        }
        if (validFiles.length > remaining) {
          toast.info(`已选取前 ${remaining} 张图片`, `最多支持同时绑定 ${MAX_INGREDIENTS} 张参考图`);
        }
      }

      if (queue.length === 0) return;

      const wasTextToVideo = draft.mode === 'text_to_video';
      try {
        for (const item of queue) {
          setUploadingTarget(item.target);
          await onUploadQuickAsset(item.file, item.target);
        }
        if (wasTextToVideo && queue[0]?.target === 'start') {
          toast.info(
            '已自动切换至「首尾帧」模式',
            '拖入/粘贴的图片已装入首帧槽，可直接生成图生视频',
          );
        }
        setActivePopover(null);
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : '上传素材失败，请稍后重试';
        toast.error('素材上传失败', msg);
      } finally {
        setUploadingTarget(null);
      }
    },
    [
      draft.endFrameAsset,
      draft.ingredientAssets.length,
      draft.mode,
      draft.startFrameAsset,
      onUploadQuickAsset,
      toast,
    ],
  );

  const handleFileInputChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
    target: 'start' | 'end' | 'ingredient',
  ) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    await handleQuickFiles(files, 'select', target);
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
    void handleQuickFiles(normalized, 'paste');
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
    void handleQuickFiles(files, 'drop');
  };

  const handlePickProjectAsset = (asset: FlowAsset, target: 'start' | 'end' | 'ingredient') => {
    if (target === 'start') {
      const patch: Partial<FlowComposerDraft> = { startFrameAsset: asset };
      if (draft.mode === 'text_to_video') {
        patch.mode = 'frames_to_video';
      }
      onChange(patch);
      setActivePopover(null);
      return;
    }
    if (target === 'end') {
      const patch: Partial<FlowComposerDraft> = { endFrameAsset: asset };
      if (draft.mode === 'text_to_video') {
        patch.mode = 'frames_to_video';
      }
      onChange(patch);
      setActivePopover(null);
      return;
    }
    // ingredient
    const alreadyBound = draft.ingredientAssets.some((item) => item.id === asset.id);
    if (alreadyBound) {
      toast.info('该素材已在槽位中', `已绑定 @${asset.name}`);
      setActivePopover(null);
      return;
    }
    if (draft.ingredientAssets.length >= MAX_INGREDIENTS) {
      toast.warning('素材槽位已达上限', `最多可绑定 ${MAX_INGREDIENTS} 个一致性素材`);
      return;
    }
    onChange({ ingredientAssets: [...draft.ingredientAssets, asset] });
    setActivePopover(null);
  };

  const handleRemoveIngredient = (assetId: string) => {
    onChange({
      ingredientAssets: draft.ingredientAssets.filter((item) => item.id !== assetId),
    });
  };

  const handleInsertAssetTag = (asset: FlowAsset) => {
    const tag = `@${asset.name} `;
    const el = textareaRef.current;
    if (el) {
      const start = el.selectionStart ?? draft.prompt.length;
      const end = el.selectionEnd ?? draft.prompt.length;
      const nextPrompt = `${draft.prompt.slice(0, start)}${tag}${draft.prompt.slice(end)}`;
      onChange({ prompt: nextPrompt });
      window.requestAnimationFrame(() => {
        el.focus();
        const nextPos = start + tag.length;
        el.setSelectionRange(nextPos, nextPos);
      });
    } else {
      const spacer = draft.prompt.length > 0 && !draft.prompt.endsWith(' ') ? ' ' : '';
      onChange({ prompt: `${draft.prompt}${spacer}${tag}` });
    }
  };

  const handleSelectMentionAsset = useCallback(
    (asset: FlowAsset) => {
      if (!mentionMatch) return;
      const tag = `@${asset.name} `;
      const nextPrompt =
        draft.prompt.slice(0, mentionMatch.startIndex) +
        tag +
        draft.prompt.slice(mentionMatch.endIndex);

      const alreadyBound = draft.ingredientAssets.some((item) => item.id === asset.id);
      let nextIngredients = draft.ingredientAssets;
      if (!alreadyBound) {
        if (draft.ingredientAssets.length < MAX_INGREDIENTS) {
          nextIngredients = [...draft.ingredientAssets, asset];
        } else {
          toast.info(
            `已插入 @${asset.name}`,
            `一致性素材槽已满 ${MAX_INGREDIENTS} 个，如需替换请先移除现有槽位`,
          );
        }
      }

      onChange({
        prompt: nextPrompt,
        ingredientAssets: nextIngredients,
      });
      setMentionMatch(null);
      setMentionIndex(0);

      const nextCaret = mentionMatch.startIndex + tag.length;
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [draft.ingredientAssets, draft.prompt, mentionMatch, onChange, toast],
  );

  const handlePromptChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = event.target.value;
    const caret = event.target.selectionStart ?? val.length;
    onChange({ prompt: val });
    if (!val.trim()) {
      setUndoPromptSnapshot(null);
    }
    const found = detectMentionAtCursor(val, caret);
    setMentionMatch(found);
    setMentionIndex(0);
  };

  const handlePromptSelectOrClick = () => {
    const el = textareaRef.current;
    if (!el) return;
    const caret = el.selectionStart ?? draft.prompt.length;
    const found = detectMentionAtCursor(draft.prompt, caret);
    setMentionMatch(found);
  };

  const handleTriggerSubmit = useCallback(async () => {
    if (submitting || !draft.prompt.trim() || !draft.modelId) return;
    setActivePopover(null);
    setMentionMatch(null);
    await onSubmit();
  }, [draft.modelId, draft.prompt, onSubmit, submitting]);

  const handlePromptKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvt = event.nativeEvent as KeyboardEvent;
    const isImeComposing =
      Boolean(nativeEvt.isComposing) || event.keyCode === 229 || nativeEvt.keyCode === 229;

    if (mentionMatch && mentionCandidates.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMentionIndex((prev) => (prev + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionIndex((prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !isImeComposing) {
        event.preventDefault();
        const picked = mentionCandidates[mentionIndex];
        if (picked) {
          handleSelectMentionAsset(picked);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMentionMatch(null);
        return;
      }
    }

    if (event.key === 'Enter' && !isImeComposing) {
      if (event.ctrlKey || event.metaKey || !event.shiftKey) {
        event.preventDefault();
        void handleTriggerSubmit();
      }
    }
  };

  const handleEnhancePrompt = async () => {
    const trimmed = draft.prompt.trim();
    if (!trimmed) {
      toast.info(
        '请先输入简短创意想法',
        '输入几句中文画面描述后，AI 将 0 积分扩写为导演级镜头提示词',
      );
      textareaRef.current?.focus();
      return;
    }
    if (enhancing) return;

    const previousPrompt = draft.prompt;
    setEnhancing(true);
    try {
      const res = await flowApi.enhancePrompt({
        prompt: trimmed,
        mode: draft.mode,
        cameraMotion: draft.cameraMotion || undefined,
        shotFraming: draft.shotFraming || undefined,
        aspectRatio: draft.aspectRatio,
        ingredients: draft.ingredientAssets.map((a) => ({
          name: a.name,
          category: a.category,
          description: a.description || undefined,
        })),
      });
      if (res.enhancedPrompt && res.enhancedPrompt.trim()) {
        setUndoPromptSnapshot(previousPrompt);
        onChange({ prompt: res.enhancedPrompt });
        toast.success(
          'AI 导演级提示词扩写完成（0 积分）',
          res.notes ||
            (res.addedDirectives.length > 0
              ? `已融入：${res.addedDirectives.slice(0, 3).join(' · ')}`
              : '已强化光影、景深与质感描述，可随时一键撤销'),
        );
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : '提示词扩写服务暂不可用，请稍后重试';
      toast.error('提示词扩写失败', msg);
    } finally {
      setEnhancing(false);
    }
  };

  const handleUndoEnhance = () => {
    if (undoPromptSnapshot === null) return;
    onChange({ prompt: undoPromptSnapshot });
    setUndoPromptSnapshot(null);
    toast.info('已撤销 AI 扩写', '已恢复至扩写前的原始提示词');
  };

  const handleSettingsChange = (patch: FlowSettingsPatch) => {
    onChange(patch);
  };

  const submitButtonLabel = useMemo(() => {
    if (submitting) return '生成中...';
    if (draft.mode === 'create_image') return '生成图像';
    if (draft.mode === 'extend') return '续写生成';
    if (draft.mode === 'jump_to') return '跳切生成';
    return '生成';
  }, [draft.mode, submitting]);

  const canSubmit = Boolean(draft.prompt.trim() && draft.modelId && !submitting);

  // ======================== Collapsed Capsule View ========================
  if (collapsed) {
    return (
      <div
        ref={containerRef}
        className={`pointer-events-none fixed right-0 bottom-5 z-30 flex justify-center px-3 sm:px-6 transition-[left] duration-200 ${leftOffsetClass}`}
      >
        <div
          data-flow-composer-root="true"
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
              {draft.prompt.trim() || '继续创作...'}
            </span>
          </button>

          <button
            type="button"
            onClick={onToggleCollapse}
            title="展开底部创作指令栏"
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-slate-900/[0.08] bg-[#F8F9FB] px-3 text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
          >
            <Maximize2 className="h-3 w-3" />
            <span>展开</span>
          </button>

          <button
            type="button"
            data-testid="flow-submit-btn"
            aria-label={submitButtonLabel}
            disabled={!canSubmit}
            onClick={() => void handleTriggerSubmit()}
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

  // ======================== Expanded Single-Pill Google Flow Composer ========================
  const pickerTarget: 'start' | 'end' | 'ingredient' | null =
    activePopover === 'picker_start'
      ? 'start'
      : activePopover === 'picker_end'
        ? 'end'
        : activePopover === 'picker_ingredient'
          ? 'ingredient'
          : null;

  return (
    <div
      ref={containerRef}
      className={`pointer-events-none fixed right-0 bottom-5 z-30 flex justify-center px-3 sm:px-6 transition-[left] duration-200 ${leftOffsetClass}`}
    >
      {/* Hidden local file inputs for quick upload */}
      <input
        ref={startFileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => void handleFileInputChange(e, 'start')}
      />
      <input
        ref={endFileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => void handleFileInputChange(e, 'end')}
      />
      <input
        ref={ingredientFileInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => void handleFileInputChange(e, 'ingredient')}
      />

      <div className="pointer-events-auto relative w-full max-w-[740px]">
        {/* ======================== Floating Popovers Above Dock ======================== */}

        {/* 1) @ Mention Autocomplete Popover */}
        {mentionMatch && (
          <div className="pointer-events-none absolute bottom-full left-0 right-0 z-40 mb-2.5 flex justify-start">
            <div
              ref={mentionPopoverRef}
              data-flow-popover="mention"
              style={{ maxHeight: `${Math.min(320, popoverMaxHeight)}px` }}
              className="pointer-events-auto flex w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-900/[0.10] bg-white/[0.97] shadow-modal backdrop-blur-2xl"
            >
              <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between border-b border-slate-100 bg-white/[0.97] px-3.5 py-2 backdrop-blur-xl">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0B1220]">
                  <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
                  <span>选择项目素材引用（@）</span>
                  {mentionMatch.query && (
                    <span className="rounded-md bg-[#EEF2FF] px-1.5 py-0.5 text-[11px] text-[#2563EB]">
                      @{mentionMatch.query}
                    </span>
                  )}
                </div>
                <span className="text-[10px] text-slate-400">↑↓ 选择 · Enter 确认</span>
              </div>

              {mentionCandidates.length === 0 ? (
                <div className="flex items-center justify-between gap-2 px-3.5 py-3 text-xs text-slate-500">
                  <span>
                    {projectAssets.length === 0
                      ? '该项目暂无素材，可立即上传参考图'
                      : `未匹配到包含「${mentionMatch.query}」的项目素材`}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setMentionMatch(null);
                      ingredientFileInputRef.current?.click();
                    }}
                    className="shrink-0 rounded-full border border-slate-200 bg-[#F8F9FB] px-2.5 py-1 text-[11px] font-semibold text-[#0B1220] hover:bg-white"
                  >
                    + 上传素材
                  </button>
                </div>
              ) : (
                <ul
                  role="listbox"
                  className="min-h-0 flex-1 overflow-y-auto p-1.5 flow-scrollbar-thin"
                >
                  {mentionCandidates.map((asset, idx) => {
                    const cat = getFlowAssetCategoryMeta(asset.category);
                    const highlighted = idx === mentionIndex;
                    const alreadyBound = draft.ingredientAssets.some((a) => a.id === asset.id);
                    return (
                      <li key={asset.id} role="option" aria-selected={highlighted}>
                        <button
                          type="button"
                          onMouseEnter={() => setMentionIndex(idx)}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSelectMentionAsset(asset);
                          }}
                          className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                            highlighted ? 'bg-[#EEF2FF] text-[#1D4ED8]' : 'hover:bg-[#F8F9FB]'
                          }`}
                        >
                          <img
                            src={asset.thumbUrl || asset.url}
                            alt={asset.name}
                            className="h-9 w-9 shrink-0 rounded-lg border border-slate-200 bg-slate-50 object-cover"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-semibold text-[#0B1220]">
                                @{asset.name}
                              </span>
                              <span
                                className={`shrink-0 rounded-full border px-1.5 py-0 text-[10px] font-medium ${cat.badgeClass}`}
                              >
                                {cat.shortLabel}
                              </span>
                            </div>
                            {asset.description && (
                              <p className="truncate text-[11px] text-slate-500">
                                {asset.description}
                              </p>
                            )}
                          </div>
                          {alreadyBound && (
                            <span className="shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                              已绑定
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        )}

        {/* 2) + Quick Attach & Tools Menu Popover */}
        {activePopover === 'plus_menu' && (
          <div
            ref={activePopoverRef}
            role="menu"
            aria-label="添加参考图或快捷工具"
            data-flow-popover="plus_menu"
            data-testid="flow-plus-menu"
            style={{ maxHeight: `${popoverMaxHeight}px` }}
            className="absolute bottom-full left-0 z-40 mb-2.5 w-52 overflow-y-auto rounded-2xl border border-slate-200/90 bg-white/[0.97] p-1.5 shadow-modal backdrop-blur-xl flow-scrollbar-thin"
          >
            <button
              type="button"
              role="menuitem"
              data-testid="flow-plus-upload-local"
              disabled={
                uploadingTarget !== null ||
                (useIngredientUploadFlow && draft.ingredientAssets.length >= MAX_INGREDIENTS)
              }
              onClick={() => {
                setActivePopover(null);
                if (useIngredientUploadFlow) {
                  ingredientFileInputRef.current?.click();
                } else {
                  startFileInputRef.current?.click();
                }
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Upload className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="truncate">上传本地图片</span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="flow-plus-pick-asset"
              onClick={() => {
                setAssetSearch('');
                setActivePopover(useIngredientUploadFlow ? 'picker_ingredient' : 'picker_start');
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="truncate">从项目素材库选择</span>
            </button>

            <div className="my-1 border-t border-slate-100" />

            <button
              type="button"
              role="menuitem"
              data-testid="flow-plus-enhance"
              disabled={enhancing}
              onClick={() => {
                setActivePopover(null);
                void handleEnhancePrompt();
              }}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                {enhancing ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#2563EB]" />
                ) : (
                  <Wand2 className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                )}
                <span className="truncate">AI 电影级扩写</span>
              </span>
              <span className="shrink-0 rounded-full bg-[#EEF2FF] px-1.5 py-0.5 text-[10px] font-semibold text-[#2563EB]">
                0 积分
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="flow-plus-camera"
              onClick={() => setActivePopover('camera')}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0B1220] transition-colors hover:bg-[#F1F4F8]"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <Camera className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <span className="truncate">运镜与景别控制</span>
              </span>
              {hasCameraSpec && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#2563EB]" />}
            </button>
          </div>
        )}

        {/* 3) Camera Controls Popover */}
        {activePopover === 'camera' && (
          <div
            ref={activePopoverRef}
            className="absolute bottom-full left-1/2 z-40 mb-2.5 -translate-x-1/2"
          >
            <FlowCameraControls
              cameraMotion={draft.cameraMotion}
              shotFraming={draft.shotFraming}
              isImageMode={isImageMode}
              maxHeightPx={popoverMaxHeight}
              onChangeCameraMotion={(motionId) => onChange({ cameraMotion: motionId })}
              onChangeShotFraming={(framingId) => onChange({ shotFraming: framingId })}
              onReset={() => onChange({ cameraMotion: '', shotFraming: '' })}
              onClose={() => setActivePopover(null)}
            />
          </div>
        )}

        {/* 4) Compact Vertical Flow Settings Popover */}
        {activePopover === 'settings' && (
          <div
            ref={activePopoverRef}
            className="absolute bottom-full left-1/2 z-40 mb-2.5 -translate-x-1/2"
          >
            <FlowSettingsPopover
              mode={draft.mode}
              modelId={draft.modelId}
              aspectRatio={draft.aspectRatio}
              resolution={draft.resolution}
              durationSeconds={draft.durationSeconds}
              withAudio={draft.withAudio}
              fps={draft.fps}
              count={draft.count}
              seed={draft.seed}
              negativePrompt={draft.negativePrompt}
              autoAddToScene={draft.autoAddToScene}
              imageModels={imageModels}
              videoModels={videoModels}
              estimatedCostText={estimatedCostText}
              hasCameraSpec={hasCameraSpec}
              onOpenCameraControls={() => setActivePopover('camera')}
              onSwitchMode={handleModeSwitch}
              onChange={handleSettingsChange}
              onClose={() => setActivePopover(null)}
              maxHeightPx={popoverMaxHeight}
            />
          </div>
        )}

        {/* 5) Lightweight Project Asset Picker Popover */}
        {pickerTarget && (
          <div
            ref={activePopoverRef}
            role="dialog"
            aria-label="项目素材快选"
            data-flow-popover={`picker_${pickerTarget}`}
            style={{ maxHeight: `${popoverMaxHeight}px` }}
            className="absolute bottom-full left-0 z-40 mb-2.5 flex w-[min(94vw,440px)] max-h-[min(440px,calc(100vh-220px))] flex-col overflow-hidden rounded-2xl border border-slate-900/[0.10] bg-white/[0.97] shadow-modal backdrop-blur-2xl"
          >
            <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 bg-white/[0.97] px-3.5 py-2.5 backdrop-blur-xl">
              <div className="flex items-center gap-2">
                <FolderOpen className="h-4 w-4 text-[#2563EB]" />
                <span className="text-xs font-semibold text-[#0B1220]">
                  {pickerTarget === 'start'
                    ? '选择「首帧 Start Frame」'
                    : pickerTarget === 'end'
                      ? '选择「尾帧 End Frame」'
                      : '添加参考图 / 一致性素材（@）'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActivePopover(null)}
                aria-label="关闭素材选择浮层"
                className="inline-flex h-6 w-6 items-center justify-center rounded-full text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3.5 flow-scrollbar-thin">
              <div className="flex shrink-0 items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={assetSearch}
                    onChange={(e) => setAssetSearch(e.target.value)}
                    placeholder="搜索素材名称或分类…"
                    className="w-full rounded-xl border border-slate-200 bg-[#F8F9FB] py-1.5 pl-8 pr-3 text-xs text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (pickerTarget === 'start') startFileInputRef.current?.click();
                    else if (pickerTarget === 'end') endFileInputRef.current?.click();
                    else ingredientFileInputRef.current?.click();
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-[#0B1220] hover:border-[#2563EB]/40 hover:text-[#2563EB]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>上传本地图</span>
                </button>
              </div>

              {filteredPickerAssets.length === 0 ? (
                <div className="mt-3 rounded-xl border border-dashed border-slate-200 bg-[#F8F9FB] px-3 py-6 text-center text-xs text-slate-500">
                  {projectAssets.length === 0
                    ? '该项目素材库为空，点击右上角「上传本地图」即可秒建素材'
                    : '未找到匹配素材，换个关键词试试'}
                </div>
              ) : (
                <div className="mt-3 grid grid-cols-3 gap-2 pr-0.5">
                  {filteredPickerAssets.map((asset) => {
                    const cat = getFlowAssetCategoryMeta(asset.category);
                    const isAssigned =
                      (pickerTarget === 'start' && draft.startFrameAsset?.id === asset.id) ||
                      (pickerTarget === 'end' && draft.endFrameAsset?.id === asset.id) ||
                      (pickerTarget === 'ingredient' &&
                        draft.ingredientAssets.some((a) => a.id === asset.id));

                    return (
                      <button
                        key={asset.id}
                        type="button"
                        onClick={() => handlePickProjectAsset(asset, pickerTarget)}
                        className={`group relative overflow-hidden rounded-xl border text-left transition-all ${
                          isAssigned
                            ? 'border-[#2563EB] bg-[#EEF2FF] ring-1 ring-[#2563EB]/25'
                            : 'border-slate-200/80 bg-[#F8F9FB] hover:border-[#2563EB]/50 hover:bg-white'
                        }`}
                      >
                        <div className="relative aspect-[4/3] w-full overflow-hidden bg-slate-100">
                          <img
                            src={asset.thumbUrl || asset.url}
                            alt={asset.name}
                            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                          />
                          {isAssigned && (
                            <span className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[#2563EB] text-white shadow-sm">
                              <Check className="h-3 w-3" />
                            </span>
                          )}
                        </div>
                        <div className="px-2 py-1.5">
                          <p className="truncate text-[11px] font-semibold text-[#0B1220]">
                            @{asset.name}
                          </p>
                          <span className="mt-0.5 inline-flex items-center gap-1 text-[10px] text-slate-500">
                            <span className={`h-1.5 w-1.5 rounded-full ${cat.dotClass}`} />
                            {cat.shortLabel}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {onOpenAssetPicker && (
                <div className="mt-2.5 flex justify-end border-t border-slate-100 pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      const t = pickerTarget;
                      setActivePopover(null);
                      onOpenAssetPicker(t);
                    }}
                    className="text-xs font-semibold text-[#2563EB] hover:text-[#1D4ED8]"
                  >
                    打开完整素材库管理 →
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ======================== Main Frosted White Single-Pill Container ======================== */}
        <div
          ref={dockCardRef}
          data-flow-composer-root="true"
          data-flow-popover-open={activePopover !== null || mentionMatch !== null ? 'true' : 'false'}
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
              data-testid="flow-drop-overlay"
              className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center gap-1 rounded-[28px] border-2 border-dashed border-[#2563EB] bg-[#EEF2FF]/92 text-[#1D4ED8] backdrop-blur-sm"
            >
              <div className="flex items-center gap-2 text-xs font-bold text-[#1D4ED8]">
                <Upload className="h-4 w-4 text-[#2563EB]" />
                <span>
                  {isImageMode
                    ? `松开添加参考图（最多 ${MAX_INGREDIENTS} 张）`
                    : draft.mode === 'frames_to_video' || draft.mode === 'extend'
                      ? '松开装入首帧 / 尾帧'
                      : draft.mode === 'text_to_video'
                        ? '松开自动切换首尾帧并装入首帧'
                        : `松开添加一致性素材（最多 ${MAX_INGREDIENTS} 个）`}
                </span>
              </div>
            </div>
          )}

          {/* Conditional Compact Context Banner (Extend / Jump To) */}
          {showContextBanner && (
            <div
              className={`flex items-center justify-between gap-2 rounded-t-[27px] border-b px-4 py-1.5 text-xs ${
                draft.mode === 'jump_to'
                  ? 'border-emerald-200/80 bg-emerald-50/90 text-emerald-800'
                  : 'border-blue-200/80 bg-blue-50/90 text-[#1D4ED8]'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                {draft.mode === 'jump_to' ? (
                  <GitBranch className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                ) : (
                  <FastForward className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                )}
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                    draft.mode === 'jump_to'
                      ? 'bg-emerald-600/10 text-emerald-800'
                      : 'bg-[#2563EB]/10 text-[#1D4ED8]'
                  }`}
                >
                  {draft.mode === 'jump_to'
                    ? 'Jump To 跳切'
                    : draft.mode === 'extend'
                      ? 'Extend 续写'
                      : '联动上下文'}
                </span>
                <span className="truncate font-medium">
                  {draft.contextBanner ||
                    (draft.mode === 'extend'
                      ? '已锁定上一镜尾帧为首帧，生成后顺延接入时间轴'
                      : '已自动带入项目核心素材，延续一致视觉设定')}
                </span>
              </div>
              <button
                type="button"
                onClick={onClearContextBanner}
                title="取消联动"
                aria-label="取消联动上下文"
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-slate-200/60"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Conditional Compact Attachment Strip: Frames Mode */}
          {showFramesSlots && (
            <div className="flex items-center gap-2 px-3 pt-2.5 pb-1">
              {/* Compact Start Frame Pill */}
              <div className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-2xl border border-slate-900/[0.08] bg-[#F8F9FB] px-2 py-1">
                {draft.startFrameAsset ? (
                  <>
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <div className="relative h-7 w-9 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-white">
                        <img
                          src={draft.startFrameAsset.thumbUrl || draft.startFrameAsset.url}
                          alt={draft.startFrameAsset.name}
                          className="h-full w-full object-cover"
                        />
                        {draft.mode === 'extend' && (
                          <span
                            title="已锁定上一镜尾帧"
                            className="absolute bottom-0.5 right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-[#2563EB] text-white"
                          >
                            <Lock className="h-2 w-2" />
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 text-[10px] font-semibold text-[#2563EB]">
                        首帧
                      </span>
                      <span className="min-w-0 truncate text-xs font-medium text-[#0B1220]">
                        {draft.startFrameAsset.name}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        data-popover-trigger="picker_start"
                        onClick={() => togglePopover('picker_start')}
                        className="rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-white hover:text-[#0B1220]"
                      >
                        换图
                      </button>
                      <button
                        type="button"
                        onClick={() => onChange({ startFrameAsset: null })}
                        aria-label="清除首帧"
                        className="inline-flex h-5 w-5 items-center justify-center rounded-full text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="flex items-center gap-1.5 pl-1 text-xs font-medium text-slate-600">
                      {uploadingTarget === 'start' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" />
                      ) : (
                        <Frame className="h-3.5 w-3.5 text-slate-400" />
                      )}
                      <span>首帧</span>
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={uploadingTarget !== null}
                        onClick={() => startFileInputRef.current?.click()}
                        className="rounded-full border border-slate-200/90 bg-white px-2 py-0.5 text-[11px] font-medium text-[#0B1220] hover:border-slate-300"
                      >
                        上传
                      </button>
                      <button
                        type="button"
                        data-popover-trigger="picker_start"
                        onClick={() => togglePopover('picker_start')}
                        className="rounded-full px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-white hover:text-[#0B1220]"
                      >
                        素材库
                      </button>
                    </div>
                  </>
                )}
              </div>

              {/* Swap Start / End Frames */}
              <button
                type="button"
                onClick={handleSwapFrames}
                disabled={!draft.startFrameAsset && !draft.endFrameAsset}
                title="互换首帧与尾帧"
                aria-label="互换首尾帧"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-slate-900/[0.08] bg-white text-slate-500 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
              </button>

              {/* Compact End Frame Pill */}
              <div className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-2xl border border-slate-900/[0.08] bg-[#F8F9FB] px-2 py-1">
                {draft.endFrameAsset ? (
                  <>
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <div className="h-7 w-9 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-white">
                        <img
                          src={draft.endFrameAsset.thumbUrl || draft.endFrameAsset.url}
                          alt={draft.endFrameAsset.name}
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <span className="shrink-0 text-[10px] font-semibold text-slate-500">
                        尾帧
                      </span>
                      <span className="min-w-0 truncate text-xs font-medium text-[#0B1220]">
                        {draft.endFrameAsset.name}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        data-popover-trigger="picker_end"
                        onClick={() => togglePopover('picker_end')}
                        className="rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-white hover:text-[#0B1220]"
                      >
                        换图
                      </button>
                      <button
                        type="button"
                        onClick={() => onChange({ endFrameAsset: null })}
                        aria-label="清除尾帧"
                        className="inline-flex h-5 w-5 items-center justify-center rounded-full text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="flex items-center gap-1.5 pl-1 text-xs font-medium text-slate-500">
                      {uploadingTarget === 'end' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" />
                      ) : (
                        <Frame className="h-3.5 w-3.5 text-slate-400" />
                      )}
                      <span>尾帧</span>
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={uploadingTarget !== null}
                        onClick={() => endFileInputRef.current?.click()}
                        className="rounded-full border border-slate-200/90 bg-white px-2 py-0.5 text-[11px] font-medium text-[#0B1220] hover:border-slate-300"
                      >
                        上传
                      </button>
                      <button
                        type="button"
                        data-popover-trigger="picker_end"
                        onClick={() => togglePopover('picker_end')}
                        className="rounded-full px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-white hover:text-[#0B1220]"
                      >
                        素材库
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Conditional Compact Attachment Strip: Ingredients / Reference Image Chips */}
          {showIngredientsStrip && (
            <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5 pb-1">
              {draft.ingredientAssets.map((asset) => {
                const cat = getFlowAssetCategoryMeta(asset.category);
                return (
                  <div
                    key={asset.id}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.09] bg-[#F8F9FB] py-0.5 pl-1 pr-1.5"
                  >
                    <img
                      src={asset.thumbUrl || asset.url}
                      alt={asset.name}
                      className="h-5 w-5 rounded-full border border-slate-200 object-cover"
                    />
                    <button
                      type="button"
                      onClick={() => handleInsertAssetTag(asset)}
                      title="点击将 @素材名 插入提示词"
                      className="flex items-center gap-1 text-left hover:text-[#2563EB]"
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${cat.dotClass}`} />
                      <span className="max-w-[110px] truncate text-xs font-medium text-[#0B1220]">
                        @{asset.name}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveIngredient(asset.id)}
                      aria-label={`移除素材 ${asset.name}`}
                      className="inline-flex h-4 w-4 items-center justify-center rounded-full text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}

              {draft.ingredientAssets.length < MAX_INGREDIENTS && (
                <>
                  <button
                    type="button"
                    data-popover-trigger="picker_ingredient"
                    aria-label="添加参考图或素材"
                    title="从素材库添加参考图"
                    onClick={() => togglePopover('picker_ingredient')}
                    className="inline-flex h-6 items-center gap-1 rounded-full border border-dashed border-slate-300 bg-white px-2 text-[11px] font-medium text-slate-600 transition-colors hover:border-[#0B1220] hover:text-[#0B1220]"
                  >
                    <Plus className="h-3 w-3" />
                    <span>
                      {draft.ingredientAssets.length === 0
                        ? `添加素材 (${draft.ingredientAssets.length}/${MAX_INGREDIENTS})`
                        : `${draft.ingredientAssets.length}/${MAX_INGREDIENTS}`}
                    </span>
                  </button>
                  {draft.ingredientAssets.length === 0 && (
                    <button
                      type="button"
                      disabled={uploadingTarget !== null}
                      onClick={() => ingredientFileInputRef.current?.click()}
                      className="inline-flex h-6 items-center gap-1 rounded-full border border-slate-200 bg-[#F8F9FB] px-2 text-[11px] font-medium text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] disabled:opacity-45"
                    >
                      {uploadingTarget === 'ingredient' ? (
                        <Loader2 className="h-3 w-3 animate-spin text-[#2563EB]" />
                      ) : (
                        <Upload className="h-3 w-3" />
                      )}
                      <span>上传本地图</span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          {/* Undo Enhance Micro-Pill (Only when AI Enhance snapshot exists) */}
          {undoPromptSnapshot !== null && (
            <div className="flex items-center px-3.5 pt-2 pb-0">
              <button
                type="button"
                onClick={handleUndoEnhance}
                className="inline-flex items-center gap-1 rounded-full border border-amber-200/90 bg-amber-50/90 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-100"
              >
                <Undo2 className="h-3 w-3" />
                <span>已 AI 扩写 · 撤销</span>
              </button>
            </div>
          )}

          {/* Adaptive 2-Tier Input Layout (Focus-Preserving CSS Grid: textarea stays child #1) */}
          <div
            data-composer-layout={isMultiline ? 'multiline' : 'single'}
            className={
              isMultiline
                ? 'grid grid-cols-[auto_1fr] items-center gap-x-2'
                : 'grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-x-2 px-2.5 py-2'
            }
          >
            {/* Child #1: Auto-Grow Textarea (constant position preserves focus & IME composition) */}
            <textarea
              ref={textareaRef}
              data-testid="flow-prompt-input"
              aria-label="提示词输入框"
              rows={1}
              value={draft.prompt}
              onChange={handlePromptChange}
              onClick={handlePromptSelectOrClick}
              onKeyUp={handlePromptSelectOrClick}
              onKeyDown={handlePromptKeyDown}
              placeholder="您希望创作什么？"
              title="Enter 发送，Shift+Enter 换行，支持 Ctrl+V 粘贴或拖入图片"
              className={
                isMultiline
                  ? 'col-span-2 row-start-1 w-full min-w-0 resize-none border-b border-slate-100/90 bg-transparent px-4 pt-3 pb-2 text-sm leading-6 text-[#0B1220] placeholder:text-slate-400 focus:outline-none flow-scrollbar-thin'
                  : 'col-start-2 row-start-1 w-full min-w-0 resize-none bg-transparent py-1.5 text-sm leading-6 text-[#0B1220] placeholder:text-slate-400 focus:outline-none flow-scrollbar-thin'
              }
            />

            {/* Child #2: Left + Button (Quick Attach & Tools Menu Trigger) */}
            <div
              className={
                isMultiline
                  ? 'col-start-1 row-start-2 flex items-center gap-2.5 py-2 pl-2.5'
                  : 'col-start-1 row-start-1 flex items-center'
              }
            >
              <button
                type="button"
                data-testid="flow-quick-upload-btn"
                data-popover-trigger="plus_menu"
                aria-label="添加参考图或工具"
                aria-expanded={activePopover === 'plus_menu'}
                title="上传参考图、选素材、AI 扩写或运镜"
                onClick={() => togglePopover('plus_menu')}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors ${
                  activePopover === 'plus_menu'
                    ? 'bg-[#0B1220] text-white'
                    : 'bg-[#F1F4F8] text-slate-700 hover:bg-slate-200/80 hover:text-[#0B1220]'
                }`}
              >
                {uploadingTarget !== null || enhancing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Plus
                    className={`h-4 w-4 transition-transform duration-150 ${
                      activePopover === 'plus_menu' ? 'rotate-45' : ''
                    }`}
                  />
                )}
              </button>
              {isMultiline && (
                <span className="hidden select-none text-[11px] text-slate-400 sm:inline">
                  Enter 生成 · Shift+Enter 换行
                </span>
              )}
            </div>

            {/* Child #3: Right Controls: Compact Settings Pill + Video Audio Toggle + Circular Submit */}
            <div
              className={
                isMultiline
                  ? 'col-start-2 row-start-2 flex shrink-0 items-center justify-end gap-1.5 py-2 pr-2.5'
                  : 'col-start-3 row-start-1 flex shrink-0 items-center gap-1.5'
              }
            >
              {/* Compact Settings Summary Pill */}
              <button
                type="button"
                data-popover-trigger="settings"
                data-testid="flow-settings-btn"
                aria-label="生成参数设置"
                aria-expanded={activePopover === 'settings'}
                onClick={() => togglePopover('settings')}
                className={`inline-flex h-8 max-w-[46vw] sm:max-w-none items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors ${
                  activePopover === 'settings'
                    ? 'border-slate-900/[0.16] bg-[#F1F4F8] text-[#0B1220]'
                    : 'border-slate-900/[0.08] bg-[#F8F9FB] text-slate-700 hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                }`}
              >
                <span className="pf-num truncate">{settingsSummary}</span>
                {isImageMode && draft.ingredientAssets.length > 0 && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#2563EB]"
                    title={`已绑定 ${draft.ingredientAssets.length} 张参考图`}
                  />
                )}
              </button>

              {/* Video Audio Toggle Switch */}
              {!isImageMode && selectedModel?.supports_audio !== false && (
                <button
                  type="button"
                  aria-label={
                    draft.withAudio ? '含原生音效（点击静音）' : '静音生成（点击开启音效）'
                  }
                  aria-pressed={draft.withAudio}
                  title={draft.withAudio ? '含原生音效（点击静音）' : '静音生成（点击开启音效）'}
                  onClick={() => onChange({ withAudio: !draft.withAudio })}
                  className="inline-flex h-8 shrink-0 items-center justify-center rounded-full border border-slate-900/[0.08] bg-[#F8F9FB] px-2 transition-colors hover:bg-[#F1F4F8]"
                >
                  {draft.withAudio ? (
                    <Volume2 className="h-3.5 w-3.5 text-[#0B1220]" />
                  ) : (
                    <VolumeX className="h-3.5 w-3.5 text-slate-400" />
                  )}
                </button>
              )}

              {/* Circular Submit Button (→) */}
              <button
                type="button"
                data-testid="flow-submit-btn"
                aria-label={submitButtonLabel}
                disabled={!canSubmit}
                onClick={() => void handleTriggerSubmit()}
                title={
                  !draft.prompt.trim()
                    ? '请先输入提示词'
                    : !draft.modelId
                      ? '请先选择生成模型'
                      : '点击或按 Enter 立即生成（Shift+Enter 换行）'
                }
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#0B1220] text-white shadow-soft transition-all hover:bg-[#1E293B] active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-35"
              >
                {submitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowRight className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default FlowComposerBar;
