import { useMemo, useState } from 'react';
import { Check, ChevronDown, RefreshCw, Sparkles, X } from 'lucide-react';
import {
  formatCredits,
  formatUnitCredits,
  getModelUnitPriceCents,
  matchQuotaBucketForModel,
} from '@/lib/format';
import type { AuthOrg, BatchAspectRatio, ModelItem } from '@/types/api';

export interface BatchSettingsPopoverProps {
  imageModels: ModelItem[];
  loadingModels: boolean;
  syncingModels: boolean;
  modelsJustUpdated: boolean;
  onRefreshModels: () => void;
  selectedModel: ModelItem | null;
  onSelectModel: (model: ModelItem) => void;
  supportedResolutions: string[];
  activeResolution: string;
  onChangeResolution: (res: string) => void;
  aspectRatio: BatchAspectRatio;
  onChangeAspectRatio: (ratio: BatchAspectRatio) => void;
  detectedPromptRatios: string[];
  unsupportedPromptRatios: string[];
  repeatCount: number;
  onChangeRepeatCount: (val: number) => void;
  concurrency: number;
  onChangeConcurrency: (val: number) => void;
  speedEstimateText: string;
  title: string;
  onChangeTitle: (val: string) => void;
  style: string;
  onChangeStyle: (val: string) => void;
  negativePrompt: string;
  onChangeNegativePrompt: (val: string) => void;
  costSummary: {
    promptCount: number;
    totalImages: number;
    unitCashCents: number;
    quotaCoveredImages: number;
    cashImages: number;
    estimatedQuotaUnits: number;
    estimatedCashCents: number;
    canStartAtLeastOne: boolean;
    fullBatchCovered: boolean;
    maxAffordableImages: number;
  };
  org: AuthOrg | null;
  onOpenRedeemModal: () => void;
  maxHeightPx?: number;
}

const DEFAULT_NEGATIVE_PROMPT = '模糊、畸变、水印、低画质、文字乱码';

const BATCH_ASPECT_OPTIONS: ReadonlyArray<{
  id: BatchAspectRatio;
  shortLabel: string;
  desc: string;
  widthRatio: number;
  heightRatio: number;
}> = [
  { id: 'auto', shortLabel: '跟随提示词', desc: '自动识别每条提示词中的 16:9 / 9:16 / 3:4 等比例，未指定则默认 1:1', widthRatio: 0, heightRatio: 0 },
  { id: '1:1', shortLabel: '1:1', desc: '1:1 电商方图 · 通用主图', widthRatio: 1, heightRatio: 1 },
  {
    id: '9:16',
    shortLabel: '9:16',
    desc: '9:16 竖版海报 · 服装模特 / 立幅',
    widthRatio: 9,
    heightRatio: 16,
  },
  {
    id: '3:4',
    shortLabel: '3:4',
    desc: '3:4 电商主图 · 种草详情图',
    widthRatio: 3,
    heightRatio: 4,
  },
  { id: '16:9', shortLabel: '16:9', desc: '16:9 横版 · 宽屏横幅', widthRatio: 16, heightRatio: 9 },
];

const REPEAT_COUNT_PRESETS = [1, 2, 4, 10] as const;

const CONCURRENCY_PRESETS = [5, 10, 20, 50] as const;

const STYLE_OPTIONS = [
  { value: 'studio', label: '棚拍商业精修' },
  { value: 'minimalist', label: '极简现代装饰' },
  { value: 'editorial', label: '高端杂志海报' },
  { value: 'cinematic', label: '电影氛围大片' },
  { value: 'architectural', label: '空间家居美学' },
] as const;

function formatCompactResolution(res: string): string {
  const normalized = res.trim().toLowerCase().replace('×', 'x');
  if (normalized === '1024x1024') return '1K';
  if (normalized === '1536x1536') return '1.5K';
  if (normalized === '2048x2048') return '2K';
  if (normalized === '4096x4096') return '4K';
  return res;
}

function AspectWireframe({
  widthRatio,
  heightRatio,
  active,
}: {
  widthRatio: number;
  heightRatio: number;
  active: boolean;
}) {
  const maxDim = 13;
  const scale = maxDim / Math.max(widthRatio, heightRatio);
  const w = Math.max(7, Math.round(widthRatio * scale));
  const h = Math.max(7, Math.round(heightRatio * scale));

  return (
    <span className="flex h-4 w-4 items-center justify-center" aria-hidden="true">
      <span
        style={{ width: `${w}px`, height: `${h}px` }}
        className={`rounded-[2px] border-[1.5px] transition-colors ${
          active
            ? 'border-[#0B1220] bg-[#0B1220]/10'
            : 'border-slate-400 bg-transparent'
        }`}
      />
    </span>
  );
}

export function BatchSettingsPopover({
  imageModels,
  loadingModels,
  syncingModels,
  modelsJustUpdated,
  onRefreshModels,
  selectedModel,
  onSelectModel,
  supportedResolutions,
  activeResolution,
  onChangeResolution,
  aspectRatio,
  onChangeAspectRatio,
  detectedPromptRatios,
  unsupportedPromptRatios,
  repeatCount,
  onChangeRepeatCount,
  concurrency,
  onChangeConcurrency,
  speedEstimateText,
  title,
  onChangeTitle,
  style,
  onChangeStyle,
  negativePrompt,
  onChangeNegativePrompt,
  costSummary,
  org,
  onOpenRedeemModal,
  maxHeightPx,
}: BatchSettingsPopoverProps) {
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const resolutions = useMemo(() => {
    if (supportedResolutions.length > 0) return supportedResolutions;
    return ['1024x1024', '1536x1536', '2048x2048'];
  }, [supportedResolutions]);

  const resolutionGridClass =
    resolutions.length <= 1
      ? 'grid-cols-1'
      : resolutions.length === 2
        ? 'grid-cols-2'
        : resolutions.length === 3
          ? 'grid-cols-3'
          : 'grid-cols-4';

  const showModelBadge = Boolean(
    selectedModel?.badge &&
      selectedModel.badge.trim() &&
      selectedModel.badge.trim().toLowerCase() !== selectedModel.name.trim().toLowerCase(),
  );

  const hasAdvancedActive = Boolean(
    title.trim() || style !== 'studio' || negativePrompt.trim() !== DEFAULT_NEGATIVE_PROMPT,
  );

  return (
    <div
      role="dialog"
      aria-label="批量生成参数设置"
      data-flow-popover="batch-settings"
      data-testid="batch-settings-popover"
      className="flex w-[min(92vw,316px)] flex-col overflow-hidden rounded-[22px] border border-slate-900/[0.10] bg-white/[0.97] shadow-modal backdrop-blur-2xl"
    >
      <div
        style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
        className="overflow-y-auto p-3 flow-scrollbar-thin"
      >
        {/* Row 1: Model Dropdown + Live Sync Refresh Button */}
        <div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="batch-model-dropdown-btn"
              aria-expanded={modelDropdownOpen}
              aria-label="切换批量生图模型"
              onClick={() => setModelDropdownOpen((prev) => !prev)}
              className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl border border-slate-900/[0.09] bg-[#F8F9FB] px-3 py-2 text-xs font-semibold text-[#0B1220] transition-colors hover:bg-white"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate">
                  {selectedModel?.name ?? (loadingModels ? '加载模型中...' : '选择模型')}
                </span>
                {showModelBadge && selectedModel?.badge && (
                  <span className="shrink-0 rounded-full bg-[#EEF2FF] px-1.5 py-0.5 text-[10px] font-semibold text-[#2563EB]">
                    {selectedModel.badge}
                  </span>
                )}
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150 ${
                  modelDropdownOpen ? 'rotate-180 text-[#0B1220]' : ''
                }`}
              />
            </button>

            <button
              type="button"
              data-testid="batch-refresh-models-btn"
              aria-label="刷新在售模型"
              title="刷新在售模型"
              disabled={syncingModels}
              onClick={onRefreshModels}
              className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border transition-all disabled:cursor-not-allowed disabled:opacity-55 ${
                modelsJustUpdated
                  ? 'border-emerald-300 bg-emerald-50/90 text-emerald-700 ring-2 ring-emerald-500/20'
                  : 'border-slate-900/[0.09] bg-[#F8F9FB] text-slate-500 hover:bg-white hover:text-[#0B1220]'
              }`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingModels ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {modelDropdownOpen && (
            <div className="mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded-xl border border-slate-200/80 bg-white p-1 shadow-soft flow-scrollbar-thin">
              {loadingModels && imageModels.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-[11px] text-slate-400">
                  正在同步在售图像模型...
                </div>
              ) : imageModels.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-[11px] text-slate-400">
                  暂无可用图像模型
                </div>
              ) : (
                imageModels.map((model) => {
                  const active = selectedModel?.id === model.id;
                  const bucketLookup = matchQuotaBucketForModel({
                    buckets: org?.quota_buckets,
                    modelId: model.id,
                    unitType: 'image',
                    requiredUnits: 1,
                  });
                  const matchedBucket = bucketLookup.matchedBucket ?? bucketLookup.partialBucket;

                  return (
                    <button
                      key={model.id}
                      type="button"
                      data-testid={`batch-model-${model.id}`}
                      aria-label={`选择模型 ${model.name}`}
                      onClick={() => {
                        onSelectModel(model);
                        setModelDropdownOpen(false);
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                        active
                          ? 'bg-[#F1F4F8] text-[#0B1220]'
                          : 'text-slate-700 hover:bg-[#F8F9FB] hover:text-[#0B1220]'
                      }`}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        {matchedBucket && (
                          <span
                            title={`${matchedBucket.bucket_name} · 剩余 ${matchedBucket.remaining} 张额度`}
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#059669]"
                          />
                        )}
                        <span className="truncate text-xs font-semibold">{model.name}</span>
                        {matchedBucket && (
                          <span className="pf-num shrink-0 rounded-full bg-emerald-50 px-1.5 py-0 text-[10px] font-semibold text-emerald-700">
                            余{matchedBucket.remaining}
                          </span>
                        )}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        <span className="pf-num text-[11px] text-slate-400">
                          {formatUnitCredits(model.price_per_unit_cents, 'image')}
                        </span>
                        <span className="flex h-3.5 w-3.5 items-center justify-center">
                          {active && <Check className="h-3.5 w-3.5 text-[#0B1220]" />}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* Row 2: Aspect Ratio Segmented Bar (Auto follows prompt + 4 manual ratios) */}
        <div className="mt-2">
          <div
            role="group"
            aria-label="画面比例"
            className="grid grid-cols-5 gap-1 rounded-xl bg-[#F1F4F8] p-1"
          >
            {BATCH_ASPECT_OPTIONS.map((preset) => {
              const active = aspectRatio === preset.id;
              const isAuto = preset.id === 'auto';
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`batch-aspect-${preset.id}`}
                  aria-label={`画面比例 ${preset.shortLabel}`}
                  aria-pressed={active}
                  title={preset.desc}
                  onClick={() => onChangeAspectRatio(preset.id)}
                  className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 transition-all ${
                    active
                      ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                      : 'text-slate-500 hover:text-[#0B1220]'
                  }`}
                >
                  {isAuto ? (
                    <span className="flex h-4 w-4 items-center justify-center" aria-hidden="true">
                      <Sparkles
                        className={`h-3.5 w-3.5 ${active ? 'text-[#2563EB]' : 'text-slate-400'}`}
                      />
                    </span>
                  ) : (
                    <AspectWireframe
                      widthRatio={preset.widthRatio}
                      heightRatio={preset.heightRatio}
                      active={active}
                    />
                  )}
                  <span className="pf-num text-[10.5px] font-semibold leading-none whitespace-nowrap">
                    {isAuto ? '智能' : preset.shortLabel}
                  </span>
                </button>
              );
            })}
          </div>
          {aspectRatio === 'auto' ? (
            <p className="mt-1 px-0.5 text-[10.5px] text-slate-500">
              {unsupportedPromptRatios.length > 0 ? (
                <span className="text-amber-700 font-medium">
                  暂不支持 {unsupportedPromptRatios.join(' / ')}，请手动选择画幅
                </span>
              ) : detectedPromptRatios.length > 0 ? (
                <span className="text-[#1D4ED8] font-medium">
                  已识别提示词比例：{detectedPromptRatios.join(' / ')}
                </span>
              ) : (
                '自动跟随提示词比例（如 16:9 / 9:16），未写默认 1:1'
              )}
            </p>
          ) : detectedPromptRatios.length > 0 &&
            detectedPromptRatios.some((r) => r !== aspectRatio) ? (
            <p className="mt-1 flex items-center justify-between gap-1 px-0.5 text-[10.5px] text-slate-500">
              <span className="truncate">
                提示词含 {detectedPromptRatios.join('/')}，当前锁定 {aspectRatio}
              </span>
              <button
                type="button"
                onClick={() => onChangeAspectRatio('auto')}
                className="shrink-0 font-semibold text-[#2563EB] hover:underline"
              >
                跟随提示词
              </button>
            </p>
          ) : null}
        </div>

        {/* Row 3: Output Resolution Segmented Bar */}
        <div
          role="group"
          aria-label="输出分辨率"
          className={`mt-2 grid gap-1 rounded-xl bg-[#F1F4F8] p-1 ${resolutionGridClass}`}
        >
          {resolutions.map((res) => {
            const active = activeResolution === res;
            const resCredits = selectedModel
              ? getModelUnitPriceCents(selectedModel, res, false)
              : null;
            const resTitle =
              resCredits !== null
                ? `${res} · ${formatUnitCredits(resCredits, 'image')}`
                : res;
            return (
              <button
                key={res}
                type="button"
                data-testid={`batch-res-${res}`}
                aria-label={`分辨率 ${res}`}
                aria-pressed={active}
                title={resTitle}
                onClick={() => onChangeResolution(res)}
                className={`pf-num rounded-lg py-1.5 text-xs font-semibold transition-all ${
                  active
                    ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                    : 'text-slate-600 hover:text-[#0B1220]'
                }`}
              >
                {formatCompactResolution(res)}
              </button>
            );
          })}
        </div>

        {/* Row 3.5: Per-Prompt Repeat Count (每条出图张数) */}
        <div className="mt-2.5">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-xs text-slate-500">每条生成张数</span>
            <span className="pf-num text-xs font-semibold text-[#0B1220]">
              ×{repeatCount} 张
              {costSummary.promptCount > 0 && (
                <span className="ml-1 font-normal text-slate-400">
                  （共 {costSummary.totalImages} 张）
                </span>
              )}
            </span>
          </div>

          <div
            role="group"
            aria-label="每条生成张数快捷档位"
            className="mt-1.5 grid grid-cols-4 gap-1 rounded-xl bg-[#F1F4F8] p-1"
          >
            {REPEAT_COUNT_PRESETS.map((val) => {
              const active = repeatCount === val;
              return (
                <button
                  key={val}
                  type="button"
                  data-testid={`batch-repeat-${val}`}
                  aria-label={`每条生成 ${val} 张`}
                  aria-pressed={active}
                  onClick={() => onChangeRepeatCount(val)}
                  className={`pf-num rounded-lg py-1.5 text-xs font-semibold transition-all ${
                    active
                      ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                      : 'text-slate-600 hover:text-[#0B1220]'
                  }`}
                >
                  ×{val}
                </button>
              );
            })}
          </div>
        </div>

        {/* Row 4: Cloud Concurrency */}
        <div className="mt-2.5">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-xs text-slate-500">云端并发</span>
            <span className="pf-num text-xs font-semibold text-[#0B1220]">
              {concurrency} 路
              <span className="ml-1 text-[10.5px] font-normal text-slate-400">同时执行上限</span>
            </span>
          </div>

          <div
            role="group"
            aria-label="云端并发快捷档位"
            className="mt-1.5 grid grid-cols-4 gap-1 rounded-xl bg-[#F1F4F8] p-1"
          >
            {CONCURRENCY_PRESETS.map((val) => {
              const active = concurrency === val;
              return (
                <button
                  key={val}
                  type="button"
                  data-testid={`batch-concurrency-${val}`}
                  aria-label={`云端并发 ${val} 路`}
                  aria-pressed={active}
                  onClick={() => onChangeConcurrency(val)}
                  className={`pf-num rounded-lg py-1.5 text-xs font-semibold transition-all ${
                    active
                      ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                      : 'text-slate-600 hover:text-[#0B1220]'
                  }`}
                >
                  {val}
                </button>
              );
            })}
          </div>

          <div className="mt-2 px-0.5">
            <input
              type="range"
              min={1}
              max={50}
              step={1}
              value={Math.min(50, Math.max(1, concurrency))}
              onChange={(e) => onChangeConcurrency(Number(e.target.value))}
              aria-label="微调云端并发路数"
              className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-slate-200 accent-[#0B1220]"
            />
            {speedEstimateText && (
              <p className="mt-1 truncate text-[11px] text-slate-400" title={speedEstimateText}>
                {speedEstimateText}
              </p>
            )}
          </div>
        </div>

        {/* Row 5: Collapsible More Settings Disclosure */}
        <div className="mt-2.5 border-t border-slate-100 pt-2">
          <button
            type="button"
            data-testid="batch-more-settings-btn"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((prev) => !prev)}
            className="flex w-full items-center justify-between rounded-xl px-2 py-1.5 text-xs font-medium text-slate-500 transition-colors hover:bg-[#F8F9FB] hover:text-[#0B1220]"
          >
            <span className="inline-flex items-center gap-1.5">
              <span>更多设置</span>
              {hasAdvancedActive && <span className="h-1.5 w-1.5 rounded-full bg-[#2563EB]" />}
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform duration-150 ${
                moreOpen ? 'rotate-180 text-[#0B1220]' : 'text-slate-400'
              }`}
            />
          </button>

          {moreOpen && (
            <div className="mt-2 space-y-2.5 px-0.5 pb-0.5">
              {/* Task Title */}
              <div>
                <label
                  htmlFor="batch-title-input"
                  className="mb-1 block text-[11px] font-medium text-slate-500"
                >
                  任务名称（可选）
                </label>
                <div className="relative flex items-center">
                  <input
                    id="batch-title-input"
                    type="text"
                    maxLength={80}
                    value={title}
                    onChange={(e) => onChangeTitle(e.target.value)}
                    placeholder="例如：春季新品电商主图"
                    className="w-full rounded-lg border border-slate-900/[0.10] bg-[#F8F9FB] py-1 pl-2.5 pr-7 text-xs text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:outline-none"
                  />
                  {title && (
                    <button
                      type="button"
                      onClick={() => onChangeTitle('')}
                      aria-label="清空任务名称"
                      className="absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded-md text-slate-400 hover:text-[#0B1220]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Visual Style */}
              <div>
                <label
                  htmlFor="batch-style-select"
                  className="mb-1 block text-[11px] font-medium text-slate-500"
                >
                  视觉风格
                </label>
                <select
                  id="batch-style-select"
                  value={style}
                  onChange={(e) => onChangeStyle(e.target.value)}
                  className="w-full rounded-lg border border-slate-900/[0.10] bg-[#F8F9FB] px-2.5 py-1.5 text-xs text-[#0B1220] focus:border-[#2563EB] focus:bg-white focus:outline-none"
                >
                  {STYLE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* Negative Prompt */}
              <div>
                <label
                  htmlFor="batch-negative-prompt-input"
                  className="mb-1 block text-[11px] font-medium text-slate-500"
                >
                  排除内容（负向提示词）
                </label>
                <div className="relative flex items-center">
                  <input
                    id="batch-negative-prompt-input"
                    type="text"
                    maxLength={4000}
                    value={negativePrompt}
                    onChange={(e) => onChangeNegativePrompt(e.target.value)}
                    placeholder={DEFAULT_NEGATIVE_PROMPT}
                    className="w-full rounded-lg border border-slate-900/[0.10] bg-[#F8F9FB] py-1 pl-2.5 pr-7 text-xs text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:outline-none"
                  />
                  {negativePrompt && (
                    <button
                      type="button"
                      onClick={() => onChangeNegativePrompt('')}
                      aria-label="清空排除内容"
                      className="absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded-md text-slate-400 hover:text-[#0B1220]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer: Understated Credits & Quota Estimate */}
        <div className="mt-2.5 border-t border-slate-100 pt-2 text-center text-[11px] text-slate-500">
          {costSummary.promptCount === 0 ? (
            <p>
              每张消耗{' '}
              <span className="pf-num font-semibold text-[#0B1220] underline decoration-slate-300 underline-offset-2">
                {formatCredits(costSummary.unitCashCents)}
              </span>{' '}
              · 失败自动退还
            </p>
          ) : !costSummary.canStartAtLeastOne ? (
            <p className="font-medium text-rose-600">
              积分不足 ·{' '}
              <button
                type="button"
                onClick={onOpenRedeemModal}
                className="font-semibold text-[#2563EB] underline decoration-[#2563EB]/40 underline-offset-2 hover:text-[#1D4ED8]"
              >
                输入兑换码
              </button>
            </p>
          ) : costSummary.quotaCoveredImages > 0 && costSummary.cashImages === 0 ? (
            <p className="pf-num font-medium text-emerald-700">
              定向包抵扣 {costSummary.estimatedQuotaUnits} 张额度 · 0 积分
            </p>
          ) : costSummary.quotaCoveredImages > 0 && costSummary.cashImages > 0 ? (
            <p>
              抵扣{' '}
              <span className="pf-num font-semibold text-emerald-700">
                {costSummary.quotaCoveredImages} 张
              </span>{' '}
              + 消耗{' '}
              <span className="pf-num font-semibold text-[#0B1220] underline decoration-slate-300 underline-offset-2">
                {formatCredits(costSummary.estimatedCashCents)}
              </span>
            </p>
          ) : (
            <p>
              整批将消耗{' '}
              <span className="pf-num font-semibold text-[#0B1220] underline decoration-slate-300 underline-offset-2">
                {formatCredits(costSummary.estimatedCashCents)}
              </span>{' '}
              <span className="pf-num text-slate-400">({costSummary.totalImages} 张)</span>
            </p>
          )}

          {costSummary.totalImages > 0 &&
            costSummary.canStartAtLeastOne &&
            !costSummary.fullBatchCovered && (
              <p className="pf-num mt-1 text-[10px] font-medium text-amber-700">
                当前最多可完成 {costSummary.maxAffordableImages} 张，耗尽自动停跑
              </p>
            )}
        </div>
      </div>
    </div>
  );
}

export default BatchSettingsPopover;
