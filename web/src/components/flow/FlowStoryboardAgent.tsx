import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  AtSign,
  Camera,
  Check,
  Clapperboard,
  Clock,
  Copy,
  Film,
  Frame,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Video,
  Wand2,
  X,
} from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/context/ToastContext';
import { ApiError } from '@/lib/api';
import { flowApi } from '@/lib/flowApi';
import {
  FLOW_CAMERA_MOTIONS,
  FLOW_SHOT_FRAMINGS,
  getCameraMotionById,
  getFlowAssetCategoryMeta,
  getFlowModeMeta,
  getShotFramingById,
} from '@/lib/flowPresets';
import type {
  FlowAsset,
  FlowMode,
  FlowProject,
  FlowStoryboardShot,
} from '@/types/flow';

export interface FlowStoryboardAgentProps {
  project: FlowProject;
  assets: FlowAsset[];
  onApplyShotToComposer: (shot: FlowStoryboardShot, mode: FlowMode) => void;
  onQuickGenerateShot: (
    shot: FlowStoryboardShot,
    mode: FlowMode,
    autoAddToScene: boolean,
  ) => Promise<void>;
  onBatchGenerateStoryboard: (
    shots: FlowStoryboardShot[],
    targetType: 'image' | 'video',
    autoAddToScene: boolean,
  ) => Promise<void>;
  generatingShotIndex: number | null;
}

interface StoryboardTemplate {
  id: string;
  label: string;
  tag: string;
  style: StoryboardStyleId;
  shotCount: ShotCountOption;
  concept: string;
  accentClass: string;
}

type ShotCountOption = 3 | 4 | 6 | 8;

type StoryboardStyleId =
  | 'cinematic'
  | 'commercial'
  | 'minimalist'
  | 'documentary'
  | 'animation';

const SHOT_COUNT_OPTIONS: readonly ShotCountOption[] = [3, 4, 6, 8];

const DURATION_OPTIONS = [2, 3, 4, 5, 6, 8] as const;

const STORYBOARD_STYLES: ReadonlyArray<{
  id: StoryboardStyleId;
  label: string;
  hint: string;
}> = [
  { id: 'cinematic', label: '电影质感', hint: '宽银幕调色与层次光影' },
  { id: 'commercial', label: '商业广告', hint: '高定棚拍与清晰产品主体' },
  { id: 'minimalist', label: '极简美学', hint: '克制留白与清透白昼光线' },
  { id: 'documentary', label: '纪实人文', hint: '自然光影与真实呼吸感' },
  { id: 'animation', label: '动画概念', hint: '概念美术与灵动色彩节奏' },
];

const STORYBOARD_TEMPLATES: readonly StoryboardTemplate[] = [
  {
    id: 'ecommerce_brand_ad',
    label: '跨境电商品牌广告',
    tag: '商业转化 · 4 镜',
    style: 'commercial',
    shotCount: 4,
    accentClass: 'bg-blue-50 text-[#1D4ED8] border-blue-200/80',
    concept:
      '一款面向海外高端家居市场的极简冰川玻璃香薰蜡烛新品上市短片：清晨日光穿过北欧极简客厅落地窗建立居家空间氛围，镜头平滑推进至手工冰裂玻璃瓶身与哑光陶瓷底座的折射高光，微距特写呈现烛芯点亮瞬间琥珀火光与轻盈松木烟雾升腾，最后拉远至桌面礼盒定格呈现品牌高级质感。',
  },
  {
    id: 'scifi_microfilm_opening',
    label: '科幻微电影开场',
    tag: '电影叙事 · 6 镜',
    style: 'cinematic',
    shotCount: 6,
    accentClass: 'bg-indigo-50 text-indigo-700 border-indigo-200/80',
    concept:
      '2084 年轨道云端植物园科幻微电影开场：巨型透明玻璃穹顶空间站静静悬浮在蔚蓝地球云海之上，身穿浅灰宇航工作服的女植物学家沿着光洁白色穹顶长廊疾步前行，进入核心生态舱检查悬浮玻璃皿中首次绽放的微光白兰花，柔和蓝色全息检测线扫过花瓣，末尾摇臂凌空拉升展现空间站与壮阔星河全景。',
  },
  {
    id: 'neo_chinese_tea',
    label: '新中式茶饮视觉大片',
    tag: '东方美学 · 4 镜',
    style: 'minimalist',
    shotCount: 4,
    accentClass: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
    concept:
      '新中式茶饮品牌「青岚」秋季限定乌龙视觉大片：温润日光斜照过原木格栅与素雅白墙勾勒静谧茶室，茶艺师手执素白瓷壶将琥珀色明前茶汤高冲注入透明冰裂杯，商业微距慢动作捕捉嫩绿茶叶在清澈茶汤中翻涌舒展与细腻茶雾升腾，最后云顶轻奶盖与金桂花瓣缓缓落定，尽显东方禅意与现代质感。',
  },
  {
    id: 'urban_cyber_walk',
    label: '城市赛博漫步短片',
    tag: '未来都市 · 6 镜',
    style: 'cinematic',
    shotCount: 6,
    accentClass: 'bg-sky-50 text-sky-700 border-sky-200/80',
    concept:
      '雨后初晴的未来极光都市漫步短片：身穿银白机能风衣的年轻女设计师步出高架轻轨全玻璃站台，湿润镜面广场倒映着洁净淡蓝全息路标与流线型无人车流，镜头流畅跟拍她穿过空中玻璃连廊与光影交错的建筑中庭，驻足凝望漂浮光影雕塑后登上顶层观景台，迎着清晨霞光俯瞰通透开阔的未来之城。',
  },
];

const CAMERA_MOTION_ALIASES: Record<string, string> = {
  dolly: 'dolly_in',
  'dolly-in': 'dolly_in',
  'dolly-out': 'dolly_out',
  zoom_in: 'dolly_in',
  zoom_out: 'dolly_out',
  push_in: 'dolly_in',
  pull_out: 'dolly_out',
  pan: 'pan_right',
  'pan-left': 'pan_left',
  'pan-right': 'pan_right',
  tilt: 'tilt_up',
  'tilt-up': 'tilt_up',
  'tilt-down': 'tilt_down',
  orbit: 'orbit_right',
  'orbit-left': 'orbit_left',
  'orbit-right': 'orbit_right',
  crane: 'crane_up',
  'crane-up': 'crane_up',
  tracking: 'tracking_follow',
  follow: 'tracking_follow',
  'tracking-follow': 'tracking_follow',
  handheld: 'handheld_cinema',
  'handheld-cinema': 'handheld_cinema',
  static: 'static_locked',
  locked: 'static_locked',
  'static-locked': 'static_locked',
};

const SHOT_FRAMING_ALIASES: Record<string, string> = {
  'extreme-wide': 'extreme_wide',
  establishing: 'extreme_wide',
  wide: 'wide_shot',
  'wide-shot': 'wide_shot',
  full_shot: 'wide_shot',
  medium: 'medium_shot',
  'medium-shot': 'medium_shot',
  mcu: 'medium_close_up',
  'medium-close-up': 'medium_close_up',
  closeup: 'close_up',
  'close-up': 'close_up',
  macro: 'macro_detail',
  'macro-detail': 'macro_detail',
  detail: 'macro_detail',
};

function normalizeCameraMotionValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'dolly_in';
  if (getCameraMotionById(trimmed)) return trimmed;

  const lower = trimmed.toLowerCase();
  if (CAMERA_MOTION_ALIASES[lower]) return CAMERA_MOTION_ALIASES[lower];

  const byText = FLOW_CAMERA_MOTIONS.find(
    (m) => m.label === trimmed || m.enLabel.toLowerCase() === lower,
  );
  return byText ? byText.id : trimmed;
}

function normalizeShotFramingValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'medium_shot';
  if (getShotFramingById(trimmed)) return trimmed;

  const lower = trimmed.toLowerCase();
  if (SHOT_FRAMING_ALIASES[lower]) return SHOT_FRAMING_ALIASES[lower];

  const byText = FLOW_SHOT_FRAMINGS.find(
    (f) => f.label === trimmed || f.enLabel.toLowerCase() === lower,
  );
  return byText ? byText.id : trimmed;
}

function reindexShots(list: FlowStoryboardShot[]): FlowStoryboardShot[] {
  return list.map((shot, idx) => ({
    ...shot,
    index: idx + 1,
  }));
}

function resolveSuggestedVideoMode(shot: FlowStoryboardShot): FlowMode {
  if (shot.suggestedMode === 'create_image') {
    return shot.ingredientNames.length > 0 ? 'ingredients_to_video' : 'text_to_video';
  }
  return shot.suggestedMode;
}

function formatShotNumber(index: number): string {
  return `Shot ${String(index).padStart(2, '0')}`;
}

export function FlowStoryboardAgent({
  project,
  assets,
  onApplyShotToComposer,
  onQuickGenerateShot,
  onBatchGenerateStoryboard,
  generatingShotIndex,
}: FlowStoryboardAgentProps) {
  const toast = useToast();

  // Storyboard input form state
  const [concept, setConcept] = useState('');
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [shotCount, setShotCount] = useState<ShotCountOption>(4);
  const [style, setStyle] = useState<StoryboardStyleId>('cinematic');
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([]);

  // Breakdown request state
  const [breakingDown, setBreakingDown] = useState(false);
  const [breakdownError, setBreakdownError] = useState<string | null>(null);

  // Editable storyboard state
  const [storyboardTitle, setStoryboardTitle] = useState('');
  const [storyboardSummary, setStoryboardSummary] = useState('');
  const [shots, setShots] = useState<FlowStoryboardShot[]>([]);

  // Per-card transient UI states
  const [openAssetPickerShotIndex, setOpenAssetPickerShotIndex] = useState<number | null>(null);
  const [copiedShotIndex, setCopiedShotIndex] = useState<number | null>(null);
  const [appliedShotIndex, setAppliedShotIndex] = useState<number | null>(null);
  const [localQuickAction, setLocalQuickAction] = useState<{
    shotIndex: number;
    kind: 'image' | 'video';
  } | null>(null);

  // Batch confirmation modal state
  const [batchModalTarget, setBatchModalTarget] = useState<'image' | 'video' | null>(null);
  const [batchSubmitting, setBatchSubmitting] = useState(false);

  const storyboardSectionRef = useRef<HTMLDivElement | null>(null);
  const prevProjectIdRef = useRef<string>(project.id);

  // Reset storyboard cards when switching to another project
  useEffect(() => {
    if (prevProjectIdRef.current !== project.id) {
      prevProjectIdRef.current = project.id;
      setShots([]);
      setStoryboardTitle('');
      setStoryboardSummary('');
      setBreakdownError(null);
      setSelectedAssetIds([]);
      setOpenAssetPickerShotIndex(null);
      setBatchModalTarget(null);
    }
  }, [project.id]);

  // Prune deleted asset IDs cleanly
  useEffect(() => {
    const validIds = new Set(assets.map((a) => a.id));
    setSelectedAssetIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [assets]);

  const assetByNameMap = useMemo(() => {
    const map = new Map<string, FlowAsset>();
    for (const asset of assets) {
      map.set(asset.name.trim().toLowerCase(), asset);
    }
    return map;
  }, [assets]);

  const selectedAssets = useMemo(() => {
    if (selectedAssetIds.length === 0) return [];
    const idSet = new Set(selectedAssetIds);
    return assets.filter((a) => idSet.has(a.id));
  }, [assets, selectedAssetIds]);

  const validShots = useMemo(
    () => shots.filter((s) => s.prompt.trim().length > 0),
    [shots],
  );

  const emptyPromptShotCount = shots.length - validShots.length;

  const totalDurationSec = useMemo(
    () => shots.reduce((acc, s) => acc + Math.max(2, Number(s.durationSec) || 5), 0),
    [shots],
  );

  const validTotalDurationSec = useMemo(
    () => validShots.reduce((acc, s) => acc + Math.max(2, Number(s.durationSec) || 5), 0),
    [validShots],
  );

  const isAnyGenerating =
    generatingShotIndex !== null || localQuickAction !== null || batchSubmitting;

  const handleApplyTemplate = useCallback((tpl: StoryboardTemplate) => {
    setActiveTemplateId(tpl.id);
    setConcept(tpl.concept);
    setStyle(tpl.style);
    setShotCount(tpl.shotCount);
    setBreakdownError(null);
  }, []);

  const toggleAssetSelection = useCallback((assetId: string) => {
    setSelectedAssetIds((prev) =>
      prev.includes(assetId) ? prev.filter((id) => id !== assetId) : [...prev, assetId],
    );
  }, []);

  const handleBreakdown = useCallback(async () => {
    const trimmed = concept.trim();
    if (!trimmed) {
      setBreakdownError('请先输入故事梗概或点击上方灵感模板，再启动 AI 导演智能拆镜。');
      return;
    }

    setBreakingDown(true);
    setBreakdownError(null);
    setOpenAssetPickerShotIndex(null);

    try {
      const styleMeta = STORYBOARD_STYLES.find((s) => s.id === style);
      const result = await flowApi.breakdownStoryboard({
        concept: trimmed,
        shotCount,
        style: styleMeta ? styleMeta.label : style,
        aspectRatio: project.aspect_ratio,
        ingredients:
          selectedAssets.length > 0
            ? selectedAssets.map((a) => ({
                name: a.name,
                category: a.category,
                description: a.description || undefined,
              }))
            : undefined,
      });

      const normalizedShots = reindexShots(
        result.shots.map((s) => ({
          ...s,
          shotFraming: normalizeShotFramingValue(s.shotFraming),
          cameraMotion: normalizeCameraMotionValue(s.cameraMotion),
          durationSec: Math.max(2, Math.min(8, Math.round(Number(s.durationSec) || 5))),
          ingredientNames: Array.from(
            new Set(
              (s.ingredientNames ?? [])
                .map((n) => n.replace(/^@+/, '').trim())
                .filter(Boolean),
            ),
          ),
        })),
      );

      setStoryboardTitle(result.title || `${project.title} · 分镜脚本`);
      setStoryboardSummary(result.summary || '');
      setShots(normalizedShots);

      toast.success(
        `AI 导演已完成 ${normalizedShots.length} 镜分镜规划`,
        '可直接在线微调每镜运镜、景别与提示词，或整板一键批量生成。',
      );

      window.setTimeout(() => {
        storyboardSectionRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      }, 80);
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : '智能拆镜暂时不可用，请稍后重试';
      setBreakdownError(msg);
      toast.error('AI 导演拆镜失败', msg);
    } finally {
      setBreakingDown(false);
    }
  }, [concept, project.aspect_ratio, project.title, selectedAssets, shotCount, style, toast]);

  const handleUpdateShot = useCallback(
    (shotIndex: number, patch: Partial<FlowStoryboardShot>) => {
      setShots((prev) =>
        prev.map((shot) => (shot.index === shotIndex ? { ...shot, ...patch } : shot)),
      );
    },
    [],
  );

  const handleDeleteShot = useCallback((shotIndex: number) => {
    setShots((prev) => reindexShots(prev.filter((shot) => shot.index !== shotIndex)));
    setOpenAssetPickerShotIndex((prev) => (prev === shotIndex ? null : prev));
  }, []);

  const handleMoveShot = useCallback((shotIndex: number, direction: -1 | 1) => {
    setShots((prev) => {
      const pos = prev.findIndex((s) => s.index === shotIndex);
      if (pos === -1) return prev;
      const targetPos = pos + direction;
      if (targetPos < 0 || targetPos >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(pos, 1);
      copy.splice(targetPos, 0, moved);
      return reindexShots(copy);
    });
  }, []);

  const handleAppendShot = useCallback(() => {
    setShots((prev) => {
      const nextNum = prev.length + 1;
      const defaultIngredients = selectedAssets.slice(0, 2).map((a) => a.name);
      const newShot: FlowStoryboardShot = {
        index: nextNum,
        title: `镜头 ${String(nextNum).padStart(2, '0')} · 自定义画面`,
        shotFraming: nextNum === 1 ? 'wide_shot' : 'medium_shot',
        cameraMotion: nextNum === 1 ? 'dolly_in' : 'pan_right',
        durationSec: 5,
        prompt: defaultIngredients.length
          ? `${defaultIngredients.map((n) => `@${n}`).join(' ')} `
          : '',
        suggestedMode: defaultIngredients.length > 0 ? 'ingredients_to_video' : 'text_to_video',
        ingredientNames: defaultIngredients,
      };
      if (!storyboardTitle) {
        setStoryboardTitle(`${project.title} · 分镜脚本`);
      }
      return reindexShots([...prev, newShot]);
    });
  }, [project.title, selectedAssets, storyboardTitle]);

  const handleToggleShotIngredient = useCallback(
    (shotIndex: number, assetName: string) => {
      const cleanName = assetName.trim();
      if (!cleanName) return;
      setShots((prev) =>
        prev.map((shot) => {
          if (shot.index !== shotIndex) return shot;
          const exists = shot.ingredientNames.includes(cleanName);
          const nextNames = exists
            ? shot.ingredientNames.filter((n) => n !== cleanName)
            : [...shot.ingredientNames, cleanName];
          const nextMode: FlowStoryboardShot['suggestedMode'] =
            !exists && shot.suggestedMode === 'text_to_video'
              ? 'ingredients_to_video'
              : shot.suggestedMode;
          return {
            ...shot,
            ingredientNames: nextNames,
            suggestedMode: nextMode,
          };
        }),
      );
    },
    [],
  );

  const handleInsertAssetMention = useCallback((shotIndex: number, assetName: string) => {
    const token = `@${assetName}`;
    setShots((prev) =>
      prev.map((shot) => {
        if (shot.index !== shotIndex) return shot;
        if (shot.prompt.includes(token)) return shot;
        const spacer = shot.prompt.trim().length > 0 && !shot.prompt.endsWith(' ') ? ' ' : '';
        return {
          ...shot,
          prompt: `${shot.prompt}${spacer}${token} `,
        };
      }),
    );
  }, []);

  const handleCopyPrompt = useCallback(
    async (shot: FlowStoryboardShot) => {
      if (!shot.prompt.trim()) return;
      try {
        await navigator.clipboard.writeText(shot.prompt);
        setCopiedShotIndex(shot.index);
        window.setTimeout(() => {
          setCopiedShotIndex((prev) => (prev === shot.index ? null : prev));
        }, 1600);
      } catch {
        toast.warning('复制失败', '当前浏览器未授予剪贴板权限，请手动选中复制。');
      }
    },
    [toast],
  );

  const handleApplyToComposerClick = useCallback(
    (shot: FlowStoryboardShot) => {
      onApplyShotToComposer(shot, shot.suggestedMode);
      setAppliedShotIndex(shot.index);
      window.setTimeout(() => {
        setAppliedShotIndex((prev) => (prev === shot.index ? null : prev));
      }, 1500);
    },
    [onApplyShotToComposer],
  );

  const handleQuickGenerate = useCallback(
    async (
      shot: FlowStoryboardShot,
      mode: FlowMode,
      autoAddToScene: boolean,
      kind: 'image' | 'video',
    ) => {
      if (!shot.prompt.trim()) {
        toast.warning('提示词不能为空', `请先为 ${formatShotNumber(shot.index)} 填写画面提示词。`);
        return;
      }
      setLocalQuickAction({ shotIndex: shot.index, kind });
      try {
        await onQuickGenerateShot(shot, mode, autoAddToScene);
      } finally {
        setLocalQuickAction(null);
      }
    },
    [onQuickGenerateShot, toast],
  );

  const handleRequestBatch = useCallback(
    (targetType: 'image' | 'video') => {
      if (validShots.length === 0) {
        toast.warning('暂无可提交的分镜', '请至少保留 1 个填写了提示词的镜头。');
        return;
      }
      setBatchModalTarget(targetType);
    },
    [toast, validShots.length],
  );

  const handleConfirmBatch = useCallback(async () => {
    if (!batchModalTarget || validShots.length === 0) return;
    const targetType = batchModalTarget;
    const autoAddToScene = targetType === 'video';
    setBatchSubmitting(true);
    try {
      await onBatchGenerateStoryboard(validShots, targetType, autoAddToScene);
      setBatchModalTarget(null);
    } finally {
      setBatchSubmitting(false);
    }
  }, [batchModalTarget, onBatchGenerateStoryboard, validShots]);

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 pb-8">
      {/* ======================== 1. 顶部故事 / 商业脚本输入区 ======================== */}
      <section className="pf-panel relative overflow-hidden p-5 sm:p-6">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 right-0 h-52 w-80 rounded-full bg-gradient-to-br from-[#2563EB]/[0.09] via-sky-300/[0.08] to-transparent blur-3xl"
        />

        <div className="relative space-y-5">
          {/* Header */}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#EEF2FF] text-[#2563EB] border border-[#2563EB]/15 shadow-soft">
                <Clapperboard className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-bold tracking-tight text-[#0B1220]">
                    AI 导演剧本拆镜助手
                  </h2>
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-[#059669]">
                    <Sparkles className="h-3 w-3" />
                    0 积分 · 瞬时拆镜
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-[#F8F9FB] px-2.5 py-0.5 text-[11px] font-medium text-slate-600 pf-num">
                    画幅 {project.aspect_ratio}
                  </span>
                </div>
                <p className="mt-1 text-xs sm:text-sm text-slate-500 leading-relaxed">
                  输入商业脚本、产品卖点或微电影梗概，AI 导演自动规划起承转合分镜卡、景别与电影运镜，支持逐镜精修或整板一键入轨。
                </p>
              </div>
            </div>

            {shots.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setShots([]);
                  setStoryboardTitle('');
                  setStoryboardSummary('');
                  setBreakdownError(null);
                }}
                disabled={isAnyGenerating || breakingDown}
                className="pf-btn-ghost text-xs text-slate-500 hover:text-[#0B1220]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重置分镜板
              </button>
            )}
          </div>

          {/* 4 Preset Inspiration Templates */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-600 flex items-center gap-1.5">
                <Wand2 className="h-3.5 w-3.5 text-[#2563EB]" />
                一键灵感脚本模板
              </span>
              <span className="text-[11px] text-slate-400">点击即刻填入创意梗概与推荐节奏</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {STORYBOARD_TEMPLATES.map((tpl) => {
                const isActive = activeTemplateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => handleApplyTemplate(tpl)}
                    className={`group text-left rounded-2xl border p-3.5 transition-all duration-150 ${
                      isActive
                        ? 'border-[#2563EB] bg-[#EEF2FF]/55 shadow-soft ring-2 ring-[#2563EB]/15'
                        : 'border-slate-900/[0.08] bg-[#F8F9FB]/85 hover:bg-white hover:border-[#2563EB]/40 hover:shadow-soft'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#0B1220] group-hover:text-[#2563EB] transition-colors">
                        {tpl.label}
                      </span>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${tpl.accentClass}`}
                      >
                        {tpl.tag}
                      </span>
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-slate-500">
                      {tpl.concept}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Story / Script Input */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="flow-storyboard-concept" className="pf-label mb-0">
                故事 / 商业脚本创意梗概
              </label>
              <div className="flex items-center gap-3">
                <span className="text-[11px] text-slate-400 pf-num">{concept.length} 字</span>
                {concept.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setConcept('');
                      setActiveTemplateId(null);
                    }}
                    className="text-[11px] font-medium text-slate-400 hover:text-slate-700 transition-colors"
                  >
                    清空
                  </button>
                )}
              </div>
            </div>
            <textarea
              id="flow-storyboard-concept"
              value={concept}
              onChange={(e) => {
                setConcept(e.target.value);
                if (activeTemplateId) setActiveTemplateId(null);
                if (breakdownError) setBreakdownError(null);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !breakingDown) {
                  e.preventDefault();
                  void handleBreakdown();
                }
              }}
              rows={4}
              placeholder="描述你想拍摄的短片故事、商业广告核心卖点、核心角色动作或情绪转折（支持 Ctrl+Enter 快速拆镜）..."
              className="pf-input resize-y min-h-[104px] leading-relaxed"
            />
          </div>

          {/* Controls Row: Shot Count + Visual Style */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Shot Count */}
            <div className="lg:col-span-4 rounded-2xl border border-slate-900/[0.07] bg-[#F8F9FB]/80 p-3.5">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-slate-700">目标镜头数量</span>
                <span className="text-[11px] text-slate-400 pf-num">
                  约 {shotCount * 5}s 片长
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {SHOT_COUNT_OPTIONS.map((count) => {
                  const active = shotCount === count;
                  return (
                    <button
                      key={count}
                      type="button"
                      onClick={() => setShotCount(count)}
                      className={`rounded-xl py-2 text-xs font-semibold transition-all pf-num ${
                        active
                          ? 'bg-[#0B1220] text-white shadow-soft'
                          : 'bg-white text-slate-600 border border-slate-900/[0.08] hover:border-slate-900/[0.2] hover:text-[#0B1220]'
                      }`}
                    >
                      {count} 镜
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Visual Style */}
            <div className="lg:col-span-8 rounded-2xl border border-slate-900/[0.07] bg-[#F8F9FB]/80 p-3.5">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-slate-700">全片视觉风格</span>
                <span className="text-[11px] text-slate-400">
                  {STORYBOARD_STYLES.find((s) => s.id === style)?.hint}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {STORYBOARD_STYLES.map((item) => {
                  const active = style === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setStyle(item.id)}
                      className={active ? 'flow-pill-active px-3.5 py-2' : 'flow-pill px-3.5 py-2'}
                    >
                      {active && <Check className="h-3.5 w-3.5 text-[#2563EB]" />}
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Consistent @Assets Selector */}
          <div className="rounded-2xl border border-slate-900/[0.07] bg-[#F8F9FB]/80 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <div className="flex items-center gap-1.5">
                <AtSign className="h-3.5 w-3.5 text-[#2563EB]" />
                <span className="text-xs font-semibold text-slate-700">
                  贯穿全片的项目 @素材
                </span>
                <span className="text-[11px] text-slate-400">
                  （已选 {selectedAssetIds.length} / {assets.length}，拆镜时自动编排角色/商品/场景一致性）
                </span>
              </div>
              {assets.length > 0 && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedAssetIds(assets.map((a) => a.id))}
                    className="text-[11px] font-semibold text-[#2563EB] hover:underline"
                  >
                    全选
                  </button>
                  {selectedAssetIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedAssetIds([])}
                      className="text-[11px] font-medium text-slate-500 hover:text-[#0B1220]"
                    >
                      清空
                    </button>
                  )}
                </div>
              )}
            </div>

            {assets.length === 0 ? (
              <div className="flex items-center gap-2 rounded-xl border border-dashed border-slate-300/80 bg-white/80 px-3.5 py-2.5 text-xs text-slate-500">
                <Layers className="h-4 w-4 text-slate-400 shrink-0" />
                <span>
                  当前项目尚未添加 @素材，可直接开始拆镜；若希望固定主角长相或商品包装，可先在「素材库」上传图片后再勾选绑定。
                </span>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {assets.map((asset) => {
                  const selected = selectedAssetIds.includes(asset.id);
                  const catMeta = getFlowAssetCategoryMeta(asset.category);
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      onClick={() => toggleAssetSelection(asset.id)}
                      className={`inline-flex items-center gap-2 rounded-full border py-1 pl-1.5 pr-3 text-xs font-medium transition-all ${
                        selected
                          ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                          : 'border-slate-900/[0.09] bg-white text-slate-700 hover:border-slate-900/[0.22]'
                      }`}
                    >
                      <img
                        src={asset.thumbUrl || asset.url}
                        alt={asset.name}
                        loading="lazy"
                        decoding="async"
                        className="h-6 w-6 rounded-full object-cover border border-slate-900/[0.08] bg-slate-100"
                      />
                      <span className="font-semibold">@{asset.name}</span>
                      <span
                        className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${catMeta.badgeClass}`}
                      >
                        {catMeta.shortLabel}
                      </span>
                      {selected && <Check className="h-3.5 w-3.5 text-[#2563EB]" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Error Banner */}
          {breakdownError && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50/90 px-4 py-3 text-xs text-rose-700">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-rose-600" />
              <span className="leading-relaxed">{breakdownError}</span>
            </div>
          )}

          {/* Primary Breakdown Trigger */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#F1F4F8] px-3 py-1 font-medium text-slate-600">
                <Sparkles className="h-3.5 w-3.5 text-[#059669]" />
                拆镜规划 0 积分消耗，生成图片/视频时才按实际模型消耗积分或额度
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {shots.length === 0 && (
                <button
                  type="button"
                  onClick={handleAppendShot}
                  className="pf-btn-secondary text-xs py-2.5"
                >
                  <Plus className="h-4 w-4" />
                  手动创建空白分镜
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleBreakdown()}
                disabled={breakingDown || !concept.trim()}
                className="pf-btn-blue px-6 py-2.5 text-sm"
              >
                {breakingDown ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    AI 导演正在智能拆镜...
                  </>
                ) : (
                  <>
                    <Sparkles className="h-4 w-4" />
                    {shots.length > 0 ? '重新 AI 导演智能拆镜' : 'AI 导演智能拆镜'}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* ======================== 2. 可编辑可视化分镜板 ======================== */}
      {shots.length === 0 ? (
        <section className="pf-panel p-8 sm:p-10 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-[#EEF2FF] text-[#2563EB] border border-[#2563EB]/15">
            <Film className="h-6 w-6" />
          </div>
          <h3 className="mt-4 text-base font-bold text-[#0B1220]">
            从一句话创意到完整可拍摄分镜板
          </h3>
          <p className="mx-auto mt-1.5 max-w-xl text-xs sm:text-sm text-slate-500 leading-relaxed">
            选择上方任意商业/电影灵感模板，或输入你的创意脚本点击「AI 导演智能拆镜」，即可瞬时生成完整分镜卡与电影级运镜建议。
          </p>

          <div className="mx-auto mt-6 grid max-w-3xl grid-cols-1 sm:grid-cols-3 gap-3 text-left">
            <div className="rounded-2xl border border-slate-900/[0.07] bg-[#F8F9FB] p-4">
              <div className="text-[11px] font-bold text-[#2563EB] pf-num">01 / 智能拆镜</div>
              <div className="mt-1 text-xs font-semibold text-[#0B1220]">
                0 积分规划景别、运镜与时长
              </div>
              <p className="mt-1 text-[11px] text-slate-500 leading-relaxed">
                自动编排建立镜、细节推进、视觉高潮与品牌定格，串联所选 @素材。
              </p>
            </div>
            <div className="rounded-2xl border border-slate-900/[0.07] bg-[#F8F9FB] p-4">
              <div className="text-[11px] font-bold text-[#2563EB] pf-num">02 / 逐镜精修</div>
              <div className="mt-1 text-xs font-semibold text-[#0B1220]">
                在线编辑提示词与机位参数
              </div>
              <p className="mt-1 text-[11px] text-slate-500 leading-relaxed">
                自由增删镜头、微调运镜/景别/时长，或一键送入底部工作栏细调。
              </p>
            </div>
            <div className="rounded-2xl border border-slate-900/[0.07] bg-[#F8F9FB] p-4">
              <div className="text-[11px] font-bold text-[#059669] pf-num">03 / 整板投产</div>
              <div className="mt-1 text-xs font-semibold text-[#0B1220]">
                先定参考图或直接成片入轨
              </div>
              <p className="mt-1 text-[11px] text-slate-500 leading-relaxed">
                低积分消耗先批量生图锁画面，或一键批量生成全片视频自动排入 Scenebuilder。
              </p>
            </div>
          </div>
        </section>
      ) : (
        <div ref={storyboardSectionRef} className="space-y-4">
          {/* Top Storyboard Summary & Batch Production Bar */}
          <div className="pf-panel p-4 sm:p-5">
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={storyboardTitle}
                    onChange={(e) => setStoryboardTitle(e.target.value)}
                    aria-label="分镜脚本标题"
                    placeholder="输入分镜方案名称"
                    className="min-w-[200px] flex-1 max-w-md rounded-xl border border-transparent bg-transparent px-2 py-1 -ml-2 text-base font-bold text-[#0B1220] hover:border-slate-200 focus:border-[#2563EB] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]/15 transition-all"
                  />
                  <span className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-[#EEF2FF] px-2.5 py-0.5 text-xs font-semibold text-[#1D4ED8] pf-num">
                    {shots.length} 镜
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-[#059669] pf-num">
                    <Clock className="h-3 w-3" />
                    总计 {totalDurationSec}s
                  </span>
                </div>
                {storyboardSummary && (
                  <p className="text-xs text-slate-500 leading-relaxed">{storyboardSummary}</p>
                )}
              </div>

              {/* Top Batch Actions */}
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleAppendShot}
                  disabled={batchSubmitting}
                  className="pf-btn-secondary px-3.5 py-2 text-xs"
                >
                  <Plus className="h-3.5 w-3.5" />
                  追加一个新镜头
                </button>
                <button
                  type="button"
                  onClick={() => handleRequestBatch('image')}
                  disabled={isAnyGenerating || validShots.length === 0}
                  className="inline-flex items-center justify-center gap-1.5 rounded-full border border-[#2563EB]/25 bg-[#EEF2FF] px-4 py-2 text-xs font-semibold text-[#1D4ED8] transition-all hover:bg-[#E0E7FF] hover:border-[#2563EB]/45 disabled:opacity-45 disabled:pointer-events-none"
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                  一键批量生成全部分镜参考图
                </button>
                <button
                  type="button"
                  onClick={() => handleRequestBatch('video')}
                  disabled={isAnyGenerating || validShots.length === 0}
                  className="pf-btn-primary px-4 py-2 text-xs"
                >
                  <Video className="h-3.5 w-3.5" />
                  一键生成全片分镜视频并自动排入 Scenebuilder
                </button>
              </div>
            </div>
          </div>

          {/* Storyboard Cards Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {shots.map((shot, idx) => {
              const framingPreset = getShotFramingById(shot.shotFraming);
              const motionPreset = getCameraMotionById(shot.cameraMotion);
              const modeMeta = getFlowModeMeta(shot.suggestedMode);
              const suggestedVideoMode = resolveSuggestedVideoMode(shot);
              const isShotGenerating =
                generatingShotIndex === shot.index ||
                localQuickAction?.shotIndex === shot.index;
              const isGeneratingImage =
                isShotGenerating && localQuickAction?.kind === 'image';
              const isGeneratingVideo =
                isShotGenerating &&
                (localQuickAction?.kind === 'video' || localQuickAction === null);
              const isPickerOpen = openAssetPickerShotIndex === shot.index;
              const isPromptEmpty = shot.prompt.trim().length === 0;
              const durationChoices = DURATION_OPTIONS.includes(
                shot.durationSec as (typeof DURATION_OPTIONS)[number],
              )
                ? DURATION_OPTIONS
                : [...DURATION_OPTIONS, shot.durationSec].sort((a, b) => a - b);

              return (
                <article
                  key={`shot-card-${shot.index}`}
                  className={`pf-panel flex flex-col justify-between p-4 sm:p-5 transition-all duration-200 ${
                    isShotGenerating
                      ? 'border-[#2563EB]/60 ring-2 ring-[#2563EB]/20 shadow-blue-glow'
                      : 'hover:border-slate-900/[0.15] hover:shadow-panel-hover'
                  }`}
                >
                  <div className="space-y-3.5">
                    {/* Card Header: Shot Number + Editable Title + Reorder/Delete */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span
                          className={`inline-flex shrink-0 items-center rounded-xl px-2.5 py-1 text-xs font-bold tracking-tight pf-num ${
                            isShotGenerating
                              ? 'bg-[#2563EB] text-white'
                              : 'bg-[#0B1220] text-white'
                          }`}
                        >
                          {formatShotNumber(shot.index)}
                        </span>
                        <input
                          type="text"
                          value={shot.title}
                          onChange={(e) =>
                            handleUpdateShot(shot.index, { title: e.target.value })
                          }
                          aria-label={`${formatShotNumber(shot.index)} 标题`}
                          placeholder="输入镜头标题"
                          className="min-w-0 flex-1 rounded-lg border border-transparent bg-transparent px-2 py-1 text-sm font-bold text-[#0B1220] hover:border-slate-200 focus:border-[#2563EB] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2563EB]/15 transition-all"
                        />
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {isShotGenerating && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF2FF] border border-[#2563EB]/25 px-2 py-0.5 text-[11px] font-semibold text-[#2563EB]">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            生成中
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => handleMoveShot(shot.index, -1)}
                          disabled={idx === 0 || isAnyGenerating}
                          title="上移一镜"
                          aria-label="上移一镜"
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleMoveShot(shot.index, 1)}
                          disabled={idx === shots.length - 1 || isAnyGenerating}
                          title="下移一镜"
                          aria-label="下移一镜"
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteShot(shot.index)}
                          disabled={isAnyGenerating}
                          title="删除该镜头"
                          aria-label="删除该镜头"
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Visual Micro-badges + Inline Selectors (Framing / Camera Motion / Duration / Mode) */}
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Framing Badge + Select */}
                      <label className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/90 bg-[#F8F9FB] pl-2.5 pr-2 py-1 text-xs text-slate-700 hover:border-[#2563EB]/40 transition-colors">
                        <Frame className="h-3.5 w-3.5 text-[#2563EB] shrink-0" />
                        <span className="text-[11px] text-slate-400">景别</span>
                        <select
                          value={shot.shotFraming}
                          onChange={(e) =>
                            handleUpdateShot(shot.index, { shotFraming: e.target.value })
                          }
                          aria-label={`${formatShotNumber(shot.index)} 景别`}
                          className="bg-transparent text-xs font-semibold text-[#0B1220] focus:outline-none cursor-pointer pr-0.5"
                        >
                          {!framingPreset && (
                            <option value={shot.shotFraming}>{shot.shotFraming}</option>
                          )}
                          {FLOW_SHOT_FRAMINGS.map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      {/* Camera Motion Badge + Select */}
                      <label className="inline-flex items-center gap-1.5 rounded-full border border-blue-200/80 bg-[#EEF2FF]/75 pl-2.5 pr-2 py-1 text-xs text-[#1D4ED8] hover:border-[#2563EB]/60 transition-colors">
                        <Camera className="h-3.5 w-3.5 text-[#2563EB] shrink-0" />
                        <span className="text-[11px] text-[#2563EB]/70">运镜</span>
                        <select
                          value={shot.cameraMotion}
                          onChange={(e) =>
                            handleUpdateShot(shot.index, { cameraMotion: e.target.value })
                          }
                          aria-label={`${formatShotNumber(shot.index)} 运镜`}
                          className="bg-transparent text-xs font-semibold text-[#1D4ED8] focus:outline-none cursor-pointer pr-0.5"
                        >
                          {!motionPreset && (
                            <option value={shot.cameraMotion}>{shot.cameraMotion}</option>
                          )}
                          {FLOW_CAMERA_MOTIONS.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      {/* Duration Badge + Select */}
                      <label className="inline-flex items-center gap-1 rounded-full border border-emerald-200/90 bg-emerald-50/85 pl-2.5 pr-2 py-1 text-xs text-[#059669] hover:border-emerald-400 transition-colors">
                        <Clock className="h-3.5 w-3.5 text-[#059669] shrink-0" />
                        <select
                          value={shot.durationSec}
                          onChange={(e) =>
                            handleUpdateShot(shot.index, {
                              durationSec: Math.max(2, Math.min(8, Number(e.target.value) || 5)),
                            })
                          }
                          aria-label={`${formatShotNumber(shot.index)} 建议时长`}
                          className="bg-transparent text-xs font-semibold text-[#059669] focus:outline-none cursor-pointer pf-num"
                        >
                          {durationChoices.map((sec) => (
                            <option key={sec} value={sec}>
                              {sec}s
                            </option>
                          ))}
                        </select>
                      </label>

                      {/* Suggested Mode Micro-badge */}
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold ${modeMeta.badgeClass}`}
                      >
                        推荐：{modeMeta.shortLabel}
                      </span>
                    </div>

                    {/* @Ingredients Tags Row */}
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {shot.ingredientNames.map((name) => {
                          const matched = assetByNameMap.get(name.trim().toLowerCase());
                          const catMeta = matched
                            ? getFlowAssetCategoryMeta(matched.category)
                            : null;
                          return (
                            <span
                              key={`${shot.index}-ing-${name}`}
                              className="inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.10] bg-white pl-1.5 pr-2 py-0.5 text-[11px] font-semibold text-[#0B1220] shadow-soft"
                            >
                              {matched ? (
                                <img
                                  src={matched.thumbUrl || matched.url}
                                  alt={matched.name}
                                  loading="lazy"
                                  decoding="async"
                                  className="h-4 w-4 rounded-full object-cover"
                                />
                              ) : (
                                <span className="h-2 w-2 rounded-full bg-[#2563EB] ml-1" />
                              )}
                              <button
                                type="button"
                                onClick={() => handleInsertAssetMention(shot.index, name)}
                                title={`点击将 @${name} 快捷插入下方提示词`}
                                className="hover:text-[#2563EB] transition-colors"
                              >
                                @{name}
                              </button>
                              {catMeta && (
                                <span className="text-[10px] font-normal text-slate-400">
                                  {catMeta.shortLabel}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => handleToggleShotIngredient(shot.index, name)}
                                aria-label={`移除 @${name}`}
                                className="rounded-full p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          );
                        })}

                        {assets.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setOpenAssetPickerShotIndex(isPickerOpen ? null : shot.index)
                            }
                            className="inline-flex items-center gap-1 rounded-full border border-dashed border-slate-300 bg-[#F8F9FB] px-2.5 py-0.5 text-[11px] font-medium text-slate-500 hover:border-[#2563EB] hover:text-[#2563EB] hover:bg-[#EEF2FF]/60 transition-colors"
                          >
                            <Plus className="h-3 w-3" />
                            关联 @素材
                          </button>
                        )}
                      </div>

                      {isPickerOpen && assets.length > 0 && (
                        <div className="rounded-xl border border-slate-200 bg-[#F8F9FB] p-2.5">
                          <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-500">
                            <span>勾选要绑定到本镜头的项目 @素材</span>
                            <button
                              type="button"
                              onClick={() => setOpenAssetPickerShotIndex(null)}
                              className="font-semibold text-[#2563EB] hover:underline"
                            >
                              完成
                            </button>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {assets.map((asset) => {
                              const bound = shot.ingredientNames.includes(asset.name);
                              return (
                                <button
                                  key={`${shot.index}-pick-${asset.id}`}
                                  type="button"
                                  onClick={() =>
                                    handleToggleShotIngredient(shot.index, asset.name)
                                  }
                                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                    bound
                                      ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8]'
                                      : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                                  }`}
                                >
                                  <img
                                    src={asset.thumbUrl || asset.url}
                                    alt={asset.name}
                                    loading="lazy"
                                    decoding="async"
                                    className="h-4 w-4 rounded-full object-cover"
                                  />
                                  <span>@{asset.name}</span>
                                  {bound && <Check className="h-3 w-3 text-[#2563EB]" />}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Editable Prompt Textarea */}
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-slate-500">
                          分镜画面提示词（支持直接在线修改）
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-slate-400 pf-num">
                            {shot.prompt.length} 字
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopyPrompt(shot)}
                            disabled={isPromptEmpty}
                            className="inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220] disabled:opacity-40 transition-colors"
                          >
                            {copiedShotIndex === shot.index ? (
                              <>
                                <Check className="h-3 w-3 text-[#059669]" />
                                <span className="text-[#059669]">已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                      <textarea
                        value={shot.prompt}
                        onChange={(e) =>
                          handleUpdateShot(shot.index, { prompt: e.target.value })
                        }
                        rows={4}
                        placeholder="描述本镜头的主体动作、景别构图、光线色调与质感细节..."
                        className={`pf-input resize-y text-xs leading-relaxed ${
                          isPromptEmpty ? 'border-amber-300 bg-amber-50/30' : ''
                        }`}
                      />
                    </div>
                  </div>

                  {/* Card Footer: 3 Quick Actions */}
                  <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-900/[0.06] pt-3.5">
                    <button
                      type="button"
                      onClick={() => handleApplyToComposerClick(shot)}
                      disabled={isPromptEmpty}
                      className="inline-flex flex-1 min-w-[132px] items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.12] bg-white px-3 py-2 text-xs font-semibold text-[#0B1220] transition-all hover:bg-[#F1F4F8] hover:border-slate-900/[0.24] disabled:opacity-45 disabled:pointer-events-none"
                    >
                      {appliedShotIndex === shot.index ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-[#059669]" />
                          <span className="text-[#059669]">已填入工作栏</span>
                        </>
                      ) : (
                        <>
                          <SlidersHorizontal className="h-3.5 w-3.5 text-slate-500" />
                          填入底部工作栏微调
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        void handleQuickGenerate(shot, 'create_image', false, 'image')
                      }
                      disabled={isAnyGenerating || isPromptEmpty}
                      className="inline-flex flex-1 min-w-[132px] items-center justify-center gap-1.5 rounded-xl border border-[#2563EB]/25 bg-[#EEF2FF] px-3 py-2 text-xs font-semibold text-[#1D4ED8] transition-all hover:bg-[#E0E7FF] hover:border-[#2563EB]/45 disabled:opacity-45 disabled:pointer-events-none"
                    >
                      {isGeneratingImage ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ImageIcon className="h-3.5 w-3.5" />
                      )}
                      先生成分镜参考图
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        void handleQuickGenerate(shot, suggestedVideoMode, true, 'video')
                      }
                      disabled={isAnyGenerating || isPromptEmpty}
                      className="inline-flex flex-[1.2] min-w-[156px] items-center justify-center gap-1.5 rounded-xl bg-[#0B1220] px-3 py-2 text-xs font-semibold text-white transition-all hover:bg-[#1E293B] disabled:opacity-45 disabled:pointer-events-none shadow-soft"
                    >
                      {isGeneratingVideo ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Film className="h-3.5 w-3.5" />
                      )}
                      直接生视频并加入时间轴
                    </button>
                  </div>
                </article>
              );
            })}

            {/* Append New Shot Card */}
            <button
              type="button"
              onClick={handleAppendShot}
              disabled={batchSubmitting}
              className="group flex min-h-[220px] flex-col items-center justify-center gap-2.5 rounded-[20px] border-2 border-dashed border-slate-300/85 bg-white/60 p-6 text-center transition-all hover:border-[#2563EB]/60 hover:bg-[#EEF2FF]/35 disabled:opacity-45 disabled:pointer-events-none"
            >
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#F1F4F8] text-slate-500 group-hover:bg-[#2563EB] group-hover:text-white transition-colors">
                <Plus className="h-5 w-5" />
              </div>
              <div>
                <p className="text-sm font-bold text-[#0B1220] group-hover:text-[#2563EB] transition-colors">
                  + 追加一个新镜头
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  自动编号为 {formatShotNumber(shots.length + 1)}，可自定义景别、运镜与 @素材
                </p>
              </div>
            </button>
          </div>

          {/* ======================== 3. 底部整板批量一键投产操作条 ======================== */}
          <section className="flow-glass rounded-[22px] p-4 sm:p-5">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold text-[#0B1220]">整板批量一键投产</span>
                  <span className="rounded-full bg-[#EEF2FF] border border-blue-200 px-2.5 py-0.5 text-xs font-semibold text-[#1D4ED8] pf-num">
                    就绪 {validShots.length} / {shots.length} 镜
                  </span>
                  <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-semibold text-[#059669] pf-num">
                    成片预计 {validTotalDurationSec}s
                  </span>
                </div>
                <p className="text-xs text-slate-500 leading-relaxed">
                  推荐工作流：先「批量生成参考图」低积分消耗定构图与美术基调，或直接「一键生成全片视频」自动按序排入 Scenebuilder 联播导出。
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={() => handleRequestBatch('image')}
                  disabled={isAnyGenerating || validShots.length === 0}
                  className="inline-flex items-center justify-center gap-2 rounded-full border border-[#2563EB]/30 bg-white px-4 py-2.5 text-xs sm:text-sm font-semibold text-[#1D4ED8] transition-all hover:bg-[#EEF2FF] hover:border-[#2563EB] disabled:opacity-45 disabled:pointer-events-none shadow-soft"
                >
                  <ImageIcon className="h-4 w-4" />
                  一键批量生成全部分镜参考图
                </button>
                <button
                  type="button"
                  onClick={() => handleRequestBatch('video')}
                  disabled={isAnyGenerating || validShots.length === 0}
                  className="pf-btn-blue px-5 py-2.5 text-xs sm:text-sm"
                >
                  <Clapperboard className="h-4 w-4" />
                  一键生成全片分镜视频并自动排入 Scenebuilder
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* ======================== 批量一键投产确认弹窗 ======================== */}
      <Modal
        open={batchModalTarget !== null}
        onClose={() => {
          if (!batchSubmitting) setBatchModalTarget(null);
        }}
        title={
          batchModalTarget === 'video'
            ? '确认一键生成全片分镜视频并排入时间轴'
            : '确认一键批量生成全部分镜参考图'
        }
        subtitle={
          batchModalTarget === 'video'
            ? `将提交 ${validShots.length} 个视频分镜任务并按顺序自动加入 Scenebuilder`
            : `将提交 ${validShots.length} 个低积分消耗分镜参考图任务，便于先行审片定稿`
        }
        maxWidthClass="max-w-xl"
      >
        <div className="space-y-4">
          {/* Submission Summary KPIs */}
          <div className="grid grid-cols-3 gap-2.5">
            <div className="rounded-2xl border border-slate-900/[0.08] bg-[#F8F9FB] p-3">
              <div className="text-[11px] font-medium text-slate-500">提交镜头数</div>
              <div className="mt-1 text-lg font-bold text-[#0B1220] pf-num">
                {validShots.length} 镜
              </div>
            </div>
            <div className="rounded-2xl border border-slate-900/[0.08] bg-[#F8F9FB] p-3">
              <div className="text-[11px] font-medium text-slate-500">
                {batchModalTarget === 'video' ? '全片建议时长' : '产出形态'}
              </div>
              <div className="mt-1 text-lg font-bold text-[#2563EB] pf-num">
                {batchModalTarget === 'video' ? `${validTotalDurationSec}s` : '静态参考图'}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-900/[0.08] bg-[#F8F9FB] p-3">
              <div className="text-[11px] font-medium text-slate-500">目标去向</div>
              <div className="mt-1 text-sm font-bold text-[#059669] leading-7">
                {batchModalTarget === 'video' ? '自动排入时间轴' : '成片流预览审片'}
              </div>
            </div>
          </div>

          {emptyPromptShotCount > 0 && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
              <span>
                有 {emptyPromptShotCount} 个镜头尚未填写提示词，本次批量投产将自动跳过空镜头，仅提交其余{' '}
                {validShots.length} 个有效镜头。
              </span>
            </div>
          )}

          {/* Shot Preview Checklist */}
          <div className="max-h-56 overflow-y-auto flow-scrollbar-thin rounded-2xl border border-slate-900/[0.08] bg-[#F8F9FB]/80 divide-y divide-slate-200/70">
            {validShots.map((shot) => {
              const framingLabel =
                getShotFramingById(shot.shotFraming)?.label ?? shot.shotFraming;
              const motionLabel =
                getCameraMotionById(shot.cameraMotion)?.label ?? shot.cameraMotion;
              return (
                <div
                  key={`confirm-shot-${shot.index}`}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="shrink-0 rounded-lg bg-[#0B1220] px-2 py-0.5 text-[10px] font-bold text-white pf-num">
                      {formatShotNumber(shot.index)}
                    </span>
                    <span className="truncate font-semibold text-[#0B1220]">
                      {shot.title || `镜头 ${shot.index}`}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 text-[11px] text-slate-500">
                    <span>{framingLabel}</span>
                    <span>·</span>
                    <span>{motionLabel}</span>
                    {batchModalTarget === 'video' && (
                      <>
                        <span>·</span>
                        <span className="font-semibold text-[#059669] pf-num">
                          {shot.durationSec}s
                        </span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Billing & Workflow Notice */}
          <div className="rounded-2xl border border-blue-200/80 bg-[#EEF2FF]/60 px-4 py-3 text-xs text-slate-600 leading-relaxed">
            将沿用当前工作室所选
            {batchModalTarget === 'video' ? '视频' : '图像'}
            模型、画幅（<span className="font-semibold text-[#0B1220] pf-num">{project.aspect_ratio}</span>）与分辨率依次提交，优先抵扣对应套餐额度或可用积分；失败任务将自动全额退还积分或额度。
          </div>

          {/* Modal Footer Actions */}
          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => setBatchModalTarget(null)}
              disabled={batchSubmitting}
              className="pf-btn-secondary px-4 py-2 text-xs"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmBatch()}
              disabled={batchSubmitting}
              className={
                batchModalTarget === 'video'
                  ? 'pf-btn-blue px-5 py-2 text-xs'
                  : 'pf-btn-primary px-5 py-2 text-xs'
              }
            >
              {batchSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在批量提交 {validShots.length} 个镜头...
                </>
              ) : batchModalTarget === 'video' ? (
                <>
                  <Clapperboard className="h-3.5 w-3.5" />
                  确认提交 {validShots.length} 镜并自动入轨
                </>
              ) : (
                <>
                  <ImageIcon className="h-3.5 w-3.5" />
                  确认批量生成 {validShots.length} 张参考图
                </>
              )}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export default FlowStoryboardAgent;
