import { useEffect, useMemo, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Clapperboard,
  Dices,
  Frame,
  Image as ImageIcon,
  Layers,
  Video,
  X,
} from 'lucide-react';
import {
  formatUnitCredits,
  getModelResolutions,
  getModelUnitLabel,
  getModelUnitPriceCents,
} from '@/lib/format';
import { FLOW_ASPECT_RATIOS } from '@/lib/flowPresets';
import type { ModelItem } from '@/types/api';
import type { FlowAspectRatio, FlowMode } from '@/types/flow';

export interface FlowSettingsPatch {
  mode?: FlowMode;
  modelId?: string;
  aspectRatio?: FlowAspectRatio;
  resolution?: string;
  durationSeconds?: number;
  withAudio?: boolean;
  fps?: number;
  count?: number;
  seed?: string;
  negativePrompt?: string;
  autoAddToScene?: boolean;
}

export interface FlowSettingsPopoverProps {
  mode: FlowMode;
  modelId: string;
  aspectRatio: FlowAspectRatio;
  resolution: string;
  durationSeconds: number;
  withAudio: boolean;
  fps: number;
  count: number;
  seed: string;
  negativePrompt?: string;
  autoAddToScene: boolean;
  imageModels: ModelItem[];
  videoModels: ModelItem[];
  estimatedCostText?: string;
  hasCameraSpec?: boolean;
  onOpenCameraControls?: () => void;
  onSwitchMode: (
    targetMode: 'text_to_video' | 'frames_to_video' | 'ingredients_to_video' | 'create_image',
  ) => void;
  onChange: (patch: FlowSettingsPatch) => void;
  onClose?: () => void;
  maxHeightPx?: number;
}

const COUNT_OPTIONS = [1, 2, 3, 4] as const;
const FPS_OPTIONS = [
  { value: 24, label: '24 FPS' },
  { value: 30, label: '30 FPS' },
] as const;

function formatCompactResolution(res: string, isImage: boolean): string {
  if (!isImage) return res;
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

export function FlowSettingsPopover({
  mode,
  modelId,
  aspectRatio,
  resolution,
  durationSeconds,
  withAudio,
  fps,
  count,
  seed,
  negativePrompt = '',
  autoAddToScene,
  imageModels,
  videoModels,
  estimatedCostText,
  hasCameraSpec = false,
  onOpenCameraControls,
  onSwitchMode,
  onChange,
  maxHeightPx,
}: FlowSettingsPopoverProps) {
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const isImageMode = mode === 'create_image';
  const isFramesSubMode = mode === 'frames_to_video' || mode === 'extend';
  const isIngredientsSubMode = mode === 'ingredients_to_video' || mode === 'jump_to';
  const availableModels = isImageMode ? imageModels : videoModels;

  useEffect(() => {
    setModelDropdownOpen(false);
  }, [isImageMode]);

  const selectedModel = useMemo(
    () => availableModels.find((m) => m.id === modelId) ?? availableModels[0] ?? null,
    [availableModels, modelId],
  );

  const resolutions = useMemo(() => {
    const list = getModelResolutions(selectedModel);
    if (list.length > 0) return list;
    return isImageMode ? ['1024x1024', '1536x1536', '2048x2048'] : ['720p', '1080p', '4K'];
  }, [selectedModel, isImageMode]);

  const resolutionGridClass =
    resolutions.length <= 1
      ? 'grid-cols-1'
      : resolutions.length === 2
        ? 'grid-cols-2'
        : resolutions.length === 3
          ? 'grid-cols-3'
          : 'grid-cols-4';

  const hasAdvancedActive = Boolean(
    hasCameraSpec ||
      seed.trim() ||
      negativePrompt.trim() ||
      (!isImageMode && (autoAddToScene || fps !== 24)),
  );

  const handleSelectModel = (model: ModelItem) => {
    const supported = getModelResolutions(model);
    const nextResolution = supported.includes(resolution)
      ? resolution
      : model.default_resolution && supported.includes(model.default_resolution)
        ? model.default_resolution
        : supported[0] || (isImageMode ? '1024x1024' : '1080p');

    const patch: FlowSettingsPatch = {
      modelId: model.id,
      resolution: nextResolution,
    };
    if (!isImageMode && model.supports_audio === false) {
      patch.withAudio = false;
    }
    onChange(patch);
    setModelDropdownOpen(false);
  };

  const handleRandomSeed = () => {
    const randomSeed = String(Math.floor(100_000 + Math.random() * 899_999_999));
    onChange({ seed: randomSeed });
  };

  const isQuotaDeduction = Boolean(estimatedCostText && estimatedCostText.includes('抵扣'));

  return (
    <div
      role="dialog"
      aria-label="生成参数设置"
      data-flow-popover="settings"
      data-testid="flow-settings-popover"
      className="flex w-[min(92vw,316px)] flex-col overflow-hidden rounded-[22px] border border-slate-900/[0.10] bg-white/[0.97] shadow-modal backdrop-blur-2xl"
    >
      <div
        style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
        className="overflow-y-auto p-3 flow-scrollbar-thin"
      >
        {/* Row 1: Media Type Segmented Toggle */}
        <div
          role="group"
          aria-label="创作媒体类型"
          className="grid grid-cols-2 gap-1 rounded-xl bg-[#F1F4F8] p-1"
        >
          <button
            type="button"
            data-testid="flow-mode-create_image"
            aria-pressed={isImageMode}
            onClick={() => {
              setModelDropdownOpen(false);
              onSwitchMode('create_image');
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-all ${
              isImageMode
                ? 'bg-[#0B1220] text-white shadow-soft'
                : 'text-slate-600 hover:text-[#0B1220]'
            }`}
          >
            <ImageIcon className="h-3.5 w-3.5" />
            <span>图片</span>
          </button>

          <button
            type="button"
            data-testid="flow-mode-text_to_video"
            aria-pressed={!isImageMode}
            onClick={() => {
              setModelDropdownOpen(false);
              onSwitchMode('text_to_video');
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-all ${
              !isImageMode
                ? 'bg-[#0B1220] text-white shadow-soft'
                : 'text-slate-600 hover:text-[#0B1220]'
            }`}
          >
            <Video className="h-3.5 w-3.5" />
            <span>视频</span>
          </button>
        </div>

        {/* Row 2: Video Sub-mode Segmented Toggle */}
        {!isImageMode && (
          <div
            role="group"
            aria-label="视频生成方式"
            className="mt-1.5 grid grid-cols-2 gap-1 rounded-xl bg-[#F1F4F8] p-1"
          >
            <button
              type="button"
              data-testid="flow-mode-frames_to_video"
              aria-pressed={isFramesSubMode}
              onClick={() => onSwitchMode(isFramesSubMode ? 'text_to_video' : 'frames_to_video')}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-all ${
                isFramesSubMode
                  ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                  : 'text-slate-600 hover:text-[#0B1220]'
              }`}
            >
              <Frame className="h-3.5 w-3.5" />
              <span>帧</span>
            </button>

            <button
              type="button"
              data-testid="flow-mode-ingredients_to_video"
              aria-pressed={isIngredientsSubMode}
              onClick={() =>
                onSwitchMode(isIngredientsSubMode ? 'text_to_video' : 'ingredients_to_video')
              }
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-all ${
                isIngredientsSubMode
                  ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                  : 'text-slate-600 hover:text-[#0B1220]'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              <span>素材</span>
            </button>
          </div>
        )}

        {/* Row 3: Aspect Ratio Segmented Bar */}
        <div
          role="group"
          aria-label="画面比例"
          className="mt-2 grid grid-cols-5 gap-1 rounded-xl bg-[#F1F4F8] p-1"
        >
          {FLOW_ASPECT_RATIOS.map((preset) => {
            const active = aspectRatio === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                data-testid={`flow-aspect-${preset.id}`}
                aria-label={`画面比例 ${preset.label}`}
                aria-pressed={active}
                title={preset.desc}
                onClick={() => onChange({ aspectRatio: preset.id })}
                className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 transition-all ${
                  active
                    ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                <AspectWireframe
                  widthRatio={preset.widthRatio}
                  heightRatio={preset.heightRatio}
                  active={active}
                />
                <span className="pf-num text-[11px] font-semibold leading-none">
                  {preset.shortLabel}
                </span>
              </button>
            );
          })}
        </div>

        {/* Row 4: Single-Line Model Dropdown */}
        <div className="mt-2">
          <button
            type="button"
            data-testid="flow-model-dropdown-btn"
            aria-expanded={modelDropdownOpen}
            aria-label="切换生成模型"
            onClick={() => setModelDropdownOpen((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-900/[0.09] bg-[#F8F9FB] px-3 py-2 text-xs font-semibold text-[#0B1220] transition-colors hover:bg-white"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{selectedModel?.name ?? '选择模型'}</span>
              {selectedModel?.badge &&
                selectedModel.badge.trim().toLowerCase() !==
                  selectedModel.name.trim().toLowerCase() && (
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

          {modelDropdownOpen && (
            <div className="mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded-xl border border-slate-200/80 bg-white p-1 shadow-soft flow-scrollbar-thin">
              {availableModels.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-[11px] text-slate-400">
                  暂无可用{isImageMode ? '图像' : '视频'}模型
                </div>
              ) : (
                availableModels.map((model) => {
                  const active = selectedModel?.id === model.id;
                  const modelResList = getModelResolutions(model);
                  const previewRes = modelResList.includes(resolution)
                    ? resolution
                    : model.default_resolution || modelResList[0] || '';
                  const unitCents = previewRes
                    ? getModelUnitPriceCents(
                        model,
                        previewRes,
                        !isImageMode && model.supports_audio !== false ? withAudio : false,
                      )
                    : model.price_per_unit_cents;

                  return (
                    <button
                      key={model.id}
                      type="button"
                      data-testid={`flow-model-${model.id}`}
                      aria-label={`选择模型 ${model.name}`}
                      onClick={() => handleSelectModel(model)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                        active
                          ? 'bg-[#F1F4F8] text-[#0B1220]'
                          : 'text-slate-700 hover:bg-[#F8F9FB] hover:text-[#0B1220]'
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate text-xs font-semibold">
                        {model.name}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        <span className="pf-num text-[11px] text-slate-400">
                          {formatUnitCredits(unitCents, model.unit_type, getModelUnitLabel(model))}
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

        {/* Row 5: Output Resolution Segmented Bar */}
        <div
          role="group"
          aria-label="输出分辨率"
          className={`mt-2 grid gap-1 rounded-xl bg-[#F1F4F8] p-1 ${resolutionGridClass}`}
        >
          {resolutions.map((res) => {
            const active = resolution === res;
            return (
              <button
                key={res}
                type="button"
                data-testid={`flow-res-${res}`}
                aria-label={`分辨率 ${res}`}
                aria-pressed={active}
                title={res === '360p' ? '360p 省流草稿模式（1 积分/秒）' : res}
                onClick={() => onChange({ resolution: res })}
                className={`pf-num rounded-lg py-1.5 text-xs font-semibold transition-all ${
                  active
                    ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                    : 'text-slate-600 hover:text-[#0B1220]'
                }`}
              >
                {formatCompactResolution(res, isImageMode)}
              </button>
            );
          })}
        </div>

        {/* Row 6: Video Duration Slider (2-8s cap) */}
        {!isImageMode && (
          <div className="mt-2.5 px-1">
            <div className="flex items-center justify-between">
              <span className="text-xs text-slate-500">时长</span>
              <span className="pf-num text-xs font-semibold text-[#0B1220]">
                {Math.min(8, Math.max(2, durationSeconds))} 秒
              </span>
            </div>
            <input
              type="range"
              data-testid="flow-duration-slider"
              min={2}
              max={8}
              step={1}
              value={Math.min(8, Math.max(2, durationSeconds))}
              onChange={(e) => onChange({ durationSeconds: Number(e.target.value) })}
              aria-label="调整视频时长秒数（最长 8 秒）"
              className="mt-1.5 h-1.5 w-full cursor-pointer appearance-none rounded-full bg-slate-200 accent-[#0B1220]"
            />
          </div>
        )}

        {/* Row 7: Output Count Segmented Bar */}
        <div
          role="group"
          aria-label="产出版本数量"
          className="mt-2.5 grid grid-cols-4 gap-1 rounded-xl bg-[#F1F4F8] p-1"
        >
          {COUNT_OPTIONS.map((val) => {
            const active = count === val;
            return (
              <button
                key={val}
                type="button"
                data-testid={`flow-count-${val}`}
                aria-label={`产出 ${val} 个版本`}
                aria-pressed={active}
                onClick={() => onChange({ count: val })}
                className={`pf-num rounded-lg py-1.5 text-xs font-semibold transition-all ${
                  active
                    ? 'bg-white text-[#0B1220] shadow-soft ring-1 ring-slate-900/[0.06]'
                    : 'text-slate-600 hover:text-[#0B1220]'
                }`}
              >
                x{val}
              </button>
            );
          })}
        </div>

        {/* Row 8: Collapsible More Settings Disclosure */}
        <div className="mt-2 border-t border-slate-100 pt-2">
          <button
            type="button"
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
              {/* Camera & Framing Controls Trigger */}
              {onOpenCameraControls && (
                <button
                  type="button"
                  onClick={onOpenCameraControls}
                  className="flex w-full items-center justify-between rounded-xl border border-slate-900/[0.08] bg-[#F8F9FB] px-2.5 py-2 text-xs font-medium text-[#0B1220] transition-colors hover:bg-white"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Camera className="h-3.5 w-3.5 text-slate-500" />
                    <span>运镜与景别</span>
                  </span>
                  <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                    {hasCameraSpec && (
                      <span className="rounded-full bg-[#EEF2FF] px-1.5 py-0.5 text-[10px] font-semibold text-[#2563EB]">
                        已选
                      </span>
                    )}
                    <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                  </span>
                </button>
              )}

              {/* Video FPS */}
              {!isImageMode && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-500">画面帧率</span>
                  <div className="grid grid-cols-2 gap-1 rounded-lg bg-[#F1F4F8] p-0.5">
                    {FPS_OPTIONS.map((opt) => {
                      const active = fps === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => onChange({ fps: opt.value })}
                          className={`pf-num rounded-md px-2.5 py-1 text-[11px] font-semibold transition-all ${
                            active
                              ? 'bg-white text-[#0B1220] shadow-soft'
                              : 'text-slate-500 hover:text-[#0B1220]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Fixed Seed */}
              <div className="flex items-center gap-2">
                <label
                  htmlFor="flow-seed-input"
                  className="w-12 shrink-0 text-[11px] font-medium text-slate-500"
                >
                  Seed
                </label>
                <div className="relative flex flex-1 items-center">
                  <input
                    id="flow-seed-input"
                    type="text"
                    inputMode="numeric"
                    value={seed}
                    onChange={(e) => {
                      const digitsOnly = e.target.value.replace(/[^0-9]/g, '').slice(0, 12);
                      onChange({ seed: digitsOnly });
                    }}
                    placeholder="留空随机"
                    className="pf-num w-full rounded-lg border border-slate-900/[0.10] bg-[#F8F9FB] py-1 pl-2.5 pr-12 text-xs text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:outline-none"
                  />
                  <div className="absolute right-1 flex items-center gap-0.5">
                    {seed && (
                      <button
                        type="button"
                        onClick={() => onChange({ seed: '' })}
                        aria-label="清空 Seed"
                        title="清空并恢复随机"
                        className="inline-flex h-5 w-5 items-center justify-center rounded-md text-slate-400 hover:bg-slate-200/60 hover:text-[#0B1220]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleRandomSeed}
                      aria-label="随机生成 Seed"
                      title="随机生成固定 Seed"
                      className="inline-flex h-5 w-5 items-center justify-center rounded-md text-slate-500 hover:bg-[#EEF2FF] hover:text-[#2563EB]"
                    >
                      <Dices className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Negative Prompt */}
              <div>
                <label
                  htmlFor="flow-negative-prompt-input"
                  className="mb-1 block text-[11px] font-medium text-slate-500"
                >
                  负向提示词
                </label>
                <div className="relative flex items-center">
                  <input
                    id="flow-negative-prompt-input"
                    type="text"
                    value={negativePrompt}
                    onChange={(e) => onChange({ negativePrompt: e.target.value })}
                    placeholder="排除模糊、畸变、文字水印等…"
                    className="w-full rounded-lg border border-slate-900/[0.10] bg-[#F8F9FB] py-1 pl-2.5 pr-7 text-xs text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:outline-none"
                  />
                  {negativePrompt && (
                    <button
                      type="button"
                      onClick={() => onChange({ negativePrompt: '' })}
                      aria-label="清空负向提示词"
                      className="absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded-md text-slate-400 hover:text-[#0B1220]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Auto Add To Scene (Video Mode Only) */}
              {!isImageMode && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-900/[0.07] bg-[#F8F9FB] px-2.5 py-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
                    <Clapperboard className="h-3.5 w-3.5 text-slate-500" />
                    <span>自动加入分镜时间轴</span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoAddToScene}
                    aria-label="自动加入分镜时间轴"
                    onClick={() => onChange({ autoAddToScene: !autoAddToScene })}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      autoAddToScene ? 'bg-[#0B1220]' : 'bg-slate-300'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-sm transition-transform ${
                        autoAddToScene ? 'translate-x-[18px]' : 'translate-x-[3px]'
                      }`}
                    />
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer: Understated Credits Estimate */}
        {estimatedCostText && (
          <div className="mt-2.5 border-t border-slate-100 pt-2 text-center text-[11px] text-slate-500">
            {isQuotaDeduction ? (
              <span className="font-medium text-emerald-700">{estimatedCostText}</span>
            ) : (
              <>
                生成将消耗{' '}
                <span className="pf-num font-semibold text-[#0B1220] underline decoration-slate-300 underline-offset-2">
                  {estimatedCostText.replace(/^约\s*/, '')}
                </span>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default FlowSettingsPopover;
