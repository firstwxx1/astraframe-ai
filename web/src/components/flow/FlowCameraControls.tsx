import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Camera,
  Lock,
  Move,
  RotateCcw,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  FLOW_CAMERA_MOTIONS,
  FLOW_SHOT_FRAMINGS,
  getCameraMotionById,
  getShotFramingById,
  type FlowCameraMotionPreset,
} from '@/lib/flowPresets';

export interface FlowCameraControlsProps {
  cameraMotion: string;
  shotFraming: string;
  onChangeCameraMotion: (motionId: string) => void;
  onChangeShotFraming: (framingId: string) => void;
  onReset: () => void;
  onClose?: () => void;
  isImageMode?: boolean;
  maxHeightPx?: number;
}

function renderDirectionIcon(direction: FlowCameraMotionPreset['direction'], active: boolean) {
  const iconClass = `h-4 w-4 ${active ? 'text-[#2563EB]' : 'text-slate-600'}`;
  switch (direction) {
    case 'in':
      return <ZoomIn className={iconClass} />;
    case 'out':
      return <ZoomOut className={iconClass} />;
    case 'left':
      return <ArrowLeft className={iconClass} />;
    case 'right':
      return <ArrowRight className={iconClass} />;
    case 'up':
      return <ArrowUp className={iconClass} />;
    case 'down':
      return <ArrowDown className={iconClass} />;
    case 'orbit_left':
      return <RotateCcw className={iconClass} />;
    case 'orbit_right':
      return <RotateCw className={iconClass} />;
    case 'crane':
      return <ArrowUpRight className={iconClass} />;
    case 'follow':
      return <Move className={iconClass} />;
    case 'handheld':
      return <Camera className={iconClass} />;
    case 'static':
    default:
      return <Lock className={iconClass} />;
  }
}

function FramingGlyph({ framingId, active }: { framingId: string; active: boolean }) {
  const borderOuter = active ? 'border-[#2563EB]/55 bg-white' : 'border-slate-300 bg-[#F8F9FB]';
  const subjectFill = active ? 'bg-[#2563EB]' : 'bg-slate-400';

  const innerStyle: Record<string, string> = {
    extreme_wide: 'w-1.5 h-1.5 rounded-full',
    wide_shot: 'w-2.5 h-2.5 rounded-[3px]',
    medium_shot: 'w-3.5 h-3.5 rounded-[4px]',
    medium_close_up: 'w-4 h-4 rounded-[4px]',
    close_up: 'w-5 h-4 rounded-[4px]',
    macro_detail: 'w-6 h-4 rounded-[3px]',
  };

  return (
    <span
      className={`inline-flex h-6 w-8 shrink-0 items-center justify-center rounded-md border ${borderOuter}`}
      aria-hidden="true"
    >
      <span className={`${innerStyle[framingId] ?? 'w-3 h-3 rounded-sm'} ${subjectFill}`} />
    </span>
  );
}

export function FlowCameraControls({
  cameraMotion,
  shotFraming,
  onChangeCameraMotion,
  onChangeShotFraming,
  onReset,
  onClose,
  isImageMode = false,
  maxHeightPx,
}: FlowCameraControlsProps) {
  const selectedMotion = getCameraMotionById(cameraMotion);
  const selectedFraming = getShotFramingById(shotFraming);
  const hasSelection = Boolean(cameraMotion || shotFraming);

  return (
    <div
      role="dialog"
      aria-label="运镜与景别控制"
      data-flow-popover="camera"
      style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
      className="flex w-[min(94vw,640px)] max-h-[min(500px,calc(100vh-280px))] flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 shadow-modal backdrop-blur-xl"
    >
      {/* Sticky Header */}
      <div className="sticky top-0 z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-white/95 px-4 py-3 backdrop-blur-xl sm:px-5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
            <Camera className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-[#0B1220]">电影级运镜与景别控制</h3>
              <span className="text-[11px] font-medium text-slate-400">Camera Controls</span>
            </div>
            <p className="text-xs text-slate-500">
              {selectedMotion || selectedFraming
                ? `当前已选：${[
                    selectedMotion ? `${selectedMotion.label} (${selectedMotion.enLabel})` : null,
                    selectedFraming ? `${selectedFraming.label} (${selectedFraming.enLabel})` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}`
                : '点选镜头运动与构图景别，再次点击可取消'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onReset}
            disabled={!hasSelection}
            className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-[#F8F9FB] px-3 py-1.5 text-xs font-semibold text-slate-600 transition-colors hover:border-slate-300 hover:bg-white hover:text-[#0B1220] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            一键重置运镜
          </button>
          {onClose && (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-full border border-slate-200 bg-[#F8F9FB] px-3 py-1.5 text-xs font-semibold text-[#0B1220] transition-colors hover:border-slate-300 hover:bg-white"
              >
                完成
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭运镜面板"
                className="inline-flex h-7 w-7 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
              >
                <X className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-3.5 flow-scrollbar-thin sm:px-5 sm:pb-5">
      {isImageMode && (
        <div className="mb-3 rounded-xl border border-blue-100 bg-blue-50/70 px-3 py-2 text-xs text-[#1D4ED8]">
          当前处于「创作图像」模式：景别与镜头视角将自动转化为静帧构图与透视指令，便于后续衔接视频首帧。
        </div>
      )}

      {/* Section 1: 12 Camera Motions */}
      <div>
        <div className="mb-2.5 flex items-center justify-between">
          <span className="text-xs font-semibold tracking-wide text-[#0B1220]">
            镜头运动（{FLOW_CAMERA_MOTIONS.length} 种预设）
          </span>
          {selectedMotion && (
            <span className="rounded-full bg-[#EEF2FF] px-2.5 py-0.5 text-[11px] font-semibold text-[#1D4ED8]">
              {selectedMotion.label} · {selectedMotion.enLabel}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
          {FLOW_CAMERA_MOTIONS.map((preset) => {
            const active = cameraMotion === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                title={preset.desc}
                onClick={() => onChangeCameraMotion(active ? '' : preset.id)}
                className={`group flex items-center gap-2.5 rounded-xl border px-2.5 py-2.5 text-left transition-all ${
                  active
                    ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] ring-1 ring-[#2563EB]/20 shadow-soft'
                    : 'border-slate-200/80 bg-[#F8F9FB]/75 text-[#0B1220] hover:border-slate-300 hover:bg-white hover:shadow-soft'
                }`}
              >
                <span
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                    active
                      ? 'border-[#2563EB]/25 bg-white'
                      : 'border-slate-200/80 bg-white group-hover:border-slate-300'
                  }`}
                >
                  {renderDirectionIcon(preset.direction, active)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-semibold leading-tight">
                    {preset.label}
                  </span>
                  <span
                    className={`mt-0.5 block truncate text-[10px] leading-tight ${
                      active ? 'text-[#2563EB]/85' : 'text-slate-400'
                    }`}
                  >
                    {preset.enLabel}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Section 2: 6 Shot Framings */}
      <div className="mt-5">
        <div className="mb-2.5 flex items-center justify-between">
          <span className="text-xs font-semibold tracking-wide text-[#0B1220]">
            景别构图（{FLOW_SHOT_FRAMINGS.length} 种预设）
          </span>
          {selectedFraming && (
            <span className="rounded-full bg-[#EEF2FF] px-2.5 py-0.5 text-[11px] font-semibold text-[#1D4ED8]">
              {selectedFraming.label} · {selectedFraming.enLabel}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {FLOW_SHOT_FRAMINGS.map((preset) => {
            const active = shotFraming === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                title={preset.desc}
                onClick={() => onChangeShotFraming(active ? '' : preset.id)}
                className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-all ${
                  active
                    ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] ring-1 ring-[#2563EB]/20 shadow-soft'
                    : 'border-slate-200/80 bg-[#F8F9FB]/75 text-[#0B1220] hover:border-slate-300 hover:bg-white hover:shadow-soft'
                }`}
              >
                <div className="mt-0.5">
                  <FramingGlyph framingId={preset.id} active={active} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-1">
                    <span className="truncate text-xs font-semibold leading-tight">
                      {preset.label}
                    </span>
                  </div>
                  <span
                    className={`block truncate text-[10px] ${
                      active ? 'text-[#2563EB]/85' : 'text-slate-400'
                    }`}
                  >
                    {preset.enLabel}
                  </span>
                  <p
                    className={`mt-1 line-clamp-1 text-[11px] leading-snug ${
                      active ? 'text-[#1D4ED8]/80' : 'text-slate-500'
                    }`}
                  >
                    {preset.desc}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Description Preview Footer */}
      {(selectedMotion || selectedFraming) && (
        <div className="mt-4 rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3 py-2 text-xs text-slate-600">
          {selectedMotion && (
            <div className="flex items-start gap-1.5">
              <span className="shrink-0 font-semibold text-[#2563EB]">运镜：</span>
              <span>{selectedMotion.desc}</span>
            </div>
          )}
          {selectedFraming && (
            <div className="mt-1 flex items-start gap-1.5">
              <span className="shrink-0 font-semibold text-[#2563EB]">景别：</span>
              <span>{selectedFraming.desc}</span>
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}

export default FlowCameraControls;
