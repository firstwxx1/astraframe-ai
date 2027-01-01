import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clapperboard,
  Clock,
  Download,
  Film,
  FolderArchive,
  Layers,
  Loader2,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/context/ToastContext';
import { formatDateTime } from '@/lib/format';
import type { FlowAspectRatio, FlowExport, FlowProject, FlowSceneClip } from '@/types/flow';

export interface FlowExportPayload {
  export_type: 'mp4' | 'zip';
  resolution: '720p' | '1080p';
  aspect_ratio: FlowAspectRatio;
  fps: 24 | 30;
}

export interface FlowExportModalProps {
  open: boolean;
  onClose: () => void;
  project: FlowProject;
  clips: FlowSceneClip[];
  exports: FlowExport[];
  ffmpegAvailable: boolean;
  onStartExport: (payload: FlowExportPayload) => Promise<void>;
}

const MAX_EXPORT_CLIPS = 30;

interface AspectOption {
  value: FlowAspectRatio;
  label: string;
  desc: string;
  boxClass: string;
}

const BASE_ASPECT_OPTIONS: AspectOption[] = [
  { value: '16:9', label: '16:9', desc: '横屏电影', boxClass: 'w-6 h-3.5' },
  { value: '9:16', label: '9:16', desc: '竖屏短片', boxClass: 'w-3.5 h-6' },
  { value: '1:1', label: '1:1', desc: '方形画幅', boxClass: 'w-[18px] h-[18px]' },
];

const EXTRA_ASPECT_MAP: Partial<Record<FlowAspectRatio, AspectOption>> = {
  '4:3': { value: '4:3', label: '4:3', desc: '经典宽银幕', boxClass: 'w-5 h-4' },
  '3:4': { value: '3:4', label: '3:4', desc: '竖版海报', boxClass: 'w-4 h-5' },
};

function formatFileSize(bytes: number | null | undefined): string {
  const safe = Number(bytes ?? 0);
  if (!Number.isFinite(safe) || safe <= 0) return '—';
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  if (safe < 1024 * 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDurationClock(seconds: number | null | undefined): string {
  const safe = Number.isFinite(Number(seconds)) ? Math.max(0, Number(seconds)) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${secs < 10 ? '0' : ''}${secs.toFixed(1)}`;
}

export function FlowExportModal({
  open,
  onClose,
  project,
  clips,
  exports: exportRecords,
  ffmpegAvailable,
  onStartExport,
}: FlowExportModalProps) {
  const toast = useToast();

  const [exportType, setExportType] = useState<'mp4' | 'zip'>(ffmpegAvailable ? 'mp4' : 'zip');
  const [resolution, setResolution] = useState<'720p' | '1080p'>('1080p');
  const [aspectRatio, setAspectRatio] = useState<FlowAspectRatio>(project.aspect_ratio || '16:9');
  const [fps, setFps] = useState<24 | 30>(24);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setAspectRatio(project.aspect_ratio || '16:9');
    setExportType(ffmpegAvailable ? 'mp4' : 'zip');
    setSubmitError(null);
  }, [open, project.aspect_ratio, ffmpegAvailable]);

  const aspectOptions = useMemo<AspectOption[]>(() => {
    const projectRatio = project.aspect_ratio;
    const extra = EXTRA_ASPECT_MAP[projectRatio];
    if (extra) {
      return [extra, ...BASE_ASPECT_OPTIONS];
    }
    return BASE_ASPECT_OPTIONS;
  }, [project.aspect_ratio]);

  const totalDuration = useMemo(() => {
    return clips.reduce((sum, clip) => {
      const start = Math.max(0, Number(clip.trim_start_sec ?? 0));
      const fallbackDur = Number(clip.duration_sec ?? 5) > 0 ? Number(clip.duration_sec) : 5;
      const end = Number(clip.trim_end_sec ?? fallbackDur);
      return sum + Math.max(0.1, end - start);
    }, 0);
  }, [clips]);

  const sortedExports = useMemo(() => {
    return [...exportRecords].sort((a, b) => {
      const ta = new Date(a.created_at).getTime();
      const tb = new Date(b.created_at).getTime();
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });
  }, [exportRecords]);

  const activeExportsCount = useMemo(
    () => sortedExports.filter((item) => item.status === 'queued' || item.status === 'processing').length,
    [sortedExports],
  );

  const missingMediaCount = useMemo(
    () => clips.filter((clip) => !clip.url).length,
    [clips],
  );

  const clipCountInvalid = clips.length === 0 || clips.length > MAX_EXPORT_CLIPS;
  const mp4Blocked = exportType === 'mp4' && !ffmpegAvailable;
  const canSubmit = !submitting && !clipCountInvalid && !mp4Blocked;

  const handleStartExport = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onStartExport({
        export_type: exportType,
        resolution,
        aspect_ratio: aspectRatio,
        fps,
      });
      toast.success(
        exportType === 'mp4' ? '高清 MP4 合片任务已创建' : '分镜资产包 (.zip) 打包任务已创建',
        '下方列表将自动同步实时渲染进度，完成后可直接下载。',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '发起导出任务失败，请稍后重试';
      setSubmitError(msg);
      toast.error('发起导出失败', msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="导出成片与分镜资产包"
      subtitle={`项目《${project.title || '未命名作品'}》 · 共 ${clips.length} 个分镜 · 有效总时长 ${formatDurationClock(totalDuration)}`}
      maxWidthClass="max-w-3xl"
    >
      <div className="space-y-6">
        {/* Top warning notices when timeline has edge states */}
        {clips.length === 0 && (
          <div className="flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-900">
            <AlertCircle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">时间轴暂无分镜</p>
              <p className="text-amber-800/90 mt-0.5">
                请先在 Scenebuilder 轨道中添加至少 1 个视频或图像分镜后再发起导出。
              </p>
            </div>
          </div>
        )}

        {clips.length > MAX_EXPORT_CLIPS && (
          <div className="flex items-start gap-3 rounded-2xl border border-rose-200 bg-rose-50/80 px-4 py-3 text-xs text-rose-900">
            <AlertCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">超出单次导出镜头上限</p>
              <p className="text-rose-800/90 mt-0.5">
                单次导出最多支持 {MAX_EXPORT_CLIPS} 个分镜，当前时间轴共 {clips.length} 个，请先精简后再导出。
              </p>
            </div>
          </div>
        )}

        {missingMediaCount > 0 && clips.length > 0 && (
          <div className="flex items-start gap-3 rounded-2xl border border-blue-200 bg-[#EEF2FF]/70 px-4 py-3 text-xs text-[#1E3A8A]">
            <Clock className="h-4 w-4 text-[#2563EB] shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">有 {missingMediaCount} 个分镜仍在生成中</p>
              <p className="text-slate-600 mt-0.5">
                建议等待所有镜头渲染完成后再导出，以确保成片完整无缺帧。
              </p>
            </div>
          </div>
        )}

        {/* Format Dual Selection Cards */}
        <div>
          <div className="flex items-center justify-between mb-2.5">
            <span className="text-xs font-semibold tracking-wide text-slate-600">选择导出格式</span>
            <span className="text-[11px] text-slate-500">
              所有导出文件均走签名安全直链下载
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            {/* Option 1: MP4 */}
            <button
              type="button"
              onClick={() => setExportType('mp4')}
              className={`group relative text-left rounded-2xl border p-4 transition-all ${
                exportType === 'mp4'
                  ? 'border-[#2563EB] bg-[#EEF2FF]/40 ring-2 ring-[#2563EB]/15 shadow-soft'
                  : 'border-slate-200/90 bg-white hover:border-slate-300 hover:bg-[#F8F9FB]'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div
                  className={`flex h-10 w-10 items-center justify-center rounded-xl border transition-colors ${
                    exportType === 'mp4'
                      ? 'bg-[#2563EB] text-white border-[#2563EB]'
                      : 'bg-[#EEF2FF] text-[#2563EB] border-[#C7D2FE]'
                  }`}
                >
                  <Film className="h-5 w-5" />
                </div>
                {ffmpegAvailable ? (
                  <Badge tone="blue">FFmpeg 服务端无损合片</Badge>
                ) : (
                  <Badge tone="amber">当前环境未安装 FFmpeg</Badge>
                )}
              </div>

              <h4 className="mt-3 text-sm font-bold text-[#0B1220]">高清拼接 MP4 成片</h4>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                自动按轨道顺序应用入点/出点裁剪、淡入淡出转场并统一分辨率与帧率，一键合成可发布成片。
              </p>

              <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                <span className="rounded-md bg-[#F1F4F8] px-2 py-0.5 font-medium text-slate-700">
                  1080p / 720p
                </span>
                <span className="rounded-md bg-[#F1F4F8] px-2 py-0.5 font-medium text-slate-700">
                  24 / 30 FPS
                </span>
                <span className="rounded-md bg-[#F1F4F8] px-2 py-0.5 font-medium text-slate-700">
                  H.264 MP4
                </span>
              </div>
            </button>

            {/* Option 2: ZIP */}
            <button
              type="button"
              onClick={() => setExportType('zip')}
              className={`group relative text-left rounded-2xl border p-4 transition-all ${
                exportType === 'zip'
                  ? 'border-[#2563EB] bg-[#EEF2FF]/40 ring-2 ring-[#2563EB]/15 shadow-soft'
                  : 'border-slate-200/90 bg-white hover:border-slate-300 hover:bg-[#F8F9FB]'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div
                  className={`flex h-10 w-10 items-center justify-center rounded-xl border transition-colors ${
                    exportType === 'zip'
                      ? 'bg-[#059669] text-white border-[#059669]'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  }`}
                >
                  <FolderArchive className="h-5 w-5" />
                </div>
                <Badge tone="emerald">零依赖秒级打包</Badge>
              </div>

              <h4 className="mt-3 text-sm font-bold text-[#0B1220]">全套分镜资产与脚本包 (.zip)</h4>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                无损打包轨道全部原始视频与图像，并自动附带结构化 <code className="font-mono text-[#0B1220]">storyboard.json</code> 与导演脚本 <code className="font-mono text-[#0B1220]">script.md</code>。
              </p>

              <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                <span className="rounded-md bg-[#F1F4F8] px-2 py-0.5 font-medium text-slate-700">
                  全部原始镜头
                </span>
                <span className="rounded-md bg-[#F1F4F8] px-2 py-0.5 font-medium text-slate-700">
                  storyboard.json
                </span>
                <span className="rounded-md bg-[#F1F4F8] px-2 py-0.5 font-medium text-slate-700">
                  script.md
                </span>
              </div>
            </button>
          </div>
        </div>

        {/* Gentle fallback notice when ffmpeg is unavailable & user selected MP4 */}
        {mp4Blocked && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/75 px-4 py-3.5">
            <div className="flex items-start gap-2.5 text-xs text-amber-900">
              <AlertCircle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">当前服务器暂未启用 FFmpeg 合片引擎</p>
                <p className="text-amber-800/90 mt-0.5 leading-relaxed">
                  无需等待安装即可改用「全套分镜资产与脚本包 (.zip)」秒级导出全部原片、裁剪时间码与导演脚本，可直接导入剪映 / Premiere 一键合片。
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setExportType('zip')}
              className="shrink-0 rounded-full bg-white border border-amber-300 px-3.5 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100/70 transition-colors"
            >
              切换为 ZIP 分镜包
            </button>
          </div>
        )}

        {/* Render Settings Panel */}
        <div className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-4 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Clapperboard className="h-4 w-4 text-[#2563EB]" />
              <span className="text-xs font-bold text-[#0B1220]">
                {exportType === 'mp4' ? 'MP4 成片渲染参数' : '分镜包工程元数据参数'}
              </span>
            </div>
            <span className="text-[11px] text-slate-500">
              自动继承项目比例 ({project.aspect_ratio || '16:9'})
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Resolution */}
            <div>
              <span className="block text-[11px] font-semibold text-slate-600 mb-1.5">输出分辨率</span>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { value: '1080p', title: '1080p', sub: 'Full HD' },
                    { value: '720p', title: '720p', sub: 'HD 极速' },
                  ] as const
                ).map((opt) => {
                  const active = resolution === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setResolution(opt.value)}
                      className={`rounded-xl border px-3 py-2 text-left transition-all ${
                        active
                          ? 'border-[#2563EB] bg-white text-[#0B1220] shadow-soft ring-1 ring-[#2563EB]/20'
                          : 'border-slate-200/90 bg-white/70 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      <div className="text-xs font-bold pf-num">{opt.title}</div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{opt.sub}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Aspect Ratio */}
            <div>
              <span className="block text-[11px] font-semibold text-slate-600 mb-1.5">成片画幅比例</span>
              <div className={`grid gap-1.5 ${aspectOptions.length > 3 ? 'grid-cols-2' : 'grid-cols-3'}`}>
                {aspectOptions.map((opt) => {
                  const active = aspectRatio === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setAspectRatio(opt.value)}
                      className={`flex flex-col items-center justify-center rounded-xl border px-2 py-2 transition-all ${
                        active
                          ? 'border-[#2563EB] bg-white text-[#0B1220] shadow-soft ring-1 ring-[#2563EB]/20'
                          : 'border-slate-200/90 bg-white/70 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      <span
                        className={`rounded-[3px] border-2 mb-1 ${opt.boxClass} ${
                          active ? 'border-[#2563EB] bg-[#EEF2FF]' : 'border-slate-400/70 bg-[#F1F4F8]'
                        }`}
                      />
                      <span className="text-[11px] font-bold pf-num leading-none">{opt.label}</span>
                      <span className="text-[10px] text-slate-400 mt-0.5 leading-none">{opt.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* FPS */}
            <div>
              <span className="block text-[11px] font-semibold text-slate-600 mb-1.5">成片帧率</span>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { value: 24 as const, title: '24 FPS', sub: '电影感节奏' },
                    { value: 30 as const, title: '30 FPS', sub: '流畅商业' },
                  ]
                ).map((opt) => {
                  const active = fps === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setFps(opt.value)}
                      className={`rounded-xl border px-3 py-2 text-left transition-all ${
                        active
                          ? 'border-[#2563EB] bg-white text-[#0B1220] shadow-soft ring-1 ring-[#2563EB]/20'
                          : 'border-slate-200/90 bg-white/70 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      <div className="text-xs font-bold pf-num">{opt.title}</div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{opt.sub}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {submitError && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              <XCircle className="h-4 w-4 shrink-0" />
              <span>{submitError}</span>
            </div>
          )}

          {/* Action Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-200/80">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
              <span className="inline-flex items-center gap-1 font-medium text-[#0B1220]">
                <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
                {clips.length} 镜
              </span>
              <span className="text-slate-300">·</span>
              <span className="pf-num">{formatDurationClock(totalDuration)}</span>
              <span className="text-slate-300">·</span>
              <span>
                {exportType === 'mp4'
                  ? `MP4 (${resolution} · ${aspectRatio} · ${fps} FPS)`
                  : `ZIP 分镜包 (原片 + JSON + Markdown)`}
              </span>
            </div>

            <button
              type="button"
              disabled={!canSubmit}
              onClick={handleStartExport}
              className="pf-btn-blue shrink-0"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>提交渲染任务...</span>
                </>
              ) : exportType === 'mp4' ? (
                <>
                  <Sparkles className="h-4 w-4" />
                  <span>开始合成高清 MP4</span>
                </>
              ) : (
                <>
                  <FolderArchive className="h-4 w-4" />
                  <span>立即打包 ZIP 分镜包</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Live & Historical Export Jobs List */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <h4 className="text-sm font-bold text-[#0B1220]">导出任务与历史记录</h4>
              <span className="rounded-full bg-[#F1F4F8] px-2 py-0.5 text-[11px] font-semibold text-slate-600 pf-num">
                {sortedExports.length}
              </span>
            </div>
            {activeExportsCount > 0 && (
              <Badge tone="blue" className="animate-pulse">
                <Loader2 className="h-3 w-3 animate-spin" />
                {activeExportsCount} 个任务进行中，自动刷新
              </Badge>
            )}
          </div>

          {sortedExports.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-[#F8F9FB] px-5 py-8 text-center">
              <Download className="h-6 w-6 text-slate-400 mx-auto mb-2" />
              <p className="text-xs font-medium text-slate-600">暂无导出记录</p>
              <p className="text-[11px] text-slate-400 mt-1">
                在上方选择 MP4 成片或 ZIP 分镜资产包，点击按钮即可开始导出。
              </p>
            </div>
          ) : (
            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
              {sortedExports.map((exp) => {
                const isMp4 = exp.export_type === 'mp4';
                const isRunning = exp.status === 'queued' || exp.status === 'processing';
                const isDone = exp.status === 'succeeded';
                const isFailed = exp.status === 'failed';
                const clampedProgress = Math.max(4, Math.min(100, Number(exp.progress ?? 0)));

                return (
                  <div
                    key={exp.id}
                    className="rounded-2xl border border-slate-200/85 bg-white px-4 py-3 shadow-soft transition-colors hover:border-slate-300"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div
                          className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border text-xs font-bold ${
                            isMp4
                              ? 'bg-[#EEF2FF] text-[#2563EB] border-[#C7D2FE]'
                              : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          }`}
                        >
                          {isMp4 ? <Film className="h-4 w-4" /> : <FolderArchive className="h-4 w-4" />}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-bold text-[#0B1220]">
                              {isMp4 ? '高清拼接 MP4 成片' : '分镜资产与脚本包 (.zip)'}
                            </span>
                            {isDone && (
                              <Badge tone="emerald">
                                <CheckCircle2 className="h-3 w-3" />
                                已完成
                              </Badge>
                            )}
                            {exp.status === 'queued' && (
                              <Badge tone="amber">
                                <Clock className="h-3 w-3" />
                                排队中
                              </Badge>
                            )}
                            {exp.status === 'processing' && (
                              <Badge tone="blue">
                                <Loader2 className="h-3 w-3 animate-spin" />
                                处理中 {Math.round(exp.progress ?? 0)}%
                              </Badge>
                            )}
                            {isFailed && (
                              <Badge tone="rose">
                                <XCircle className="h-3 w-3" />
                                导出失败
                              </Badge>
                            )}
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500">
                            <span className="pf-num">{exp.clip_count} 镜</span>
                            <span>·</span>
                            <span className="pf-num">时长 {formatDurationClock(exp.total_duration_sec)}</span>
                            <span>·</span>
                            <span className="pf-num">
                              {exp.resolution} / {exp.aspect_ratio} / {exp.fps} FPS
                            </span>
                            {exp.file_size_bytes > 0 && (
                              <>
                                <span>·</span>
                                <span className="pf-num font-medium text-slate-700">
                                  {formatFileSize(exp.file_size_bytes)}
                                </span>
                              </>
                            )}
                            <span>·</span>
                            <span className="pf-num">{formatDateTime(exp.created_at)}</span>
                          </div>

                          {isFailed && exp.error_message && (
                            <p className="mt-1.5 text-[11px] text-rose-600 break-words">
                              原因：{exp.error_message}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0 flex items-center gap-2">
                        {isDone && exp.downloadUrl ? (
                          <a
                            href={exp.downloadUrl}
                            download
                            className="inline-flex items-center gap-1.5 rounded-full bg-[#0B1220] px-4 py-2 text-xs font-semibold text-white transition-all hover:bg-[#1E293B] shadow-soft"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>下载{isMp4 ? ' MP4' : ' ZIP'}</span>
                          </a>
                        ) : isRunning ? (
                          <span className="text-xs font-semibold text-[#2563EB] pf-num">
                            {exp.status === 'queued' ? '等待分配...' : `${Math.round(exp.progress ?? 0)}%`}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {isRunning && (
                      <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#F1F4F8]">
                        <div
                          className="h-full rounded-full bg-[#2563EB] transition-all duration-300"
                          style={{ width: `${clampedProgress}%` }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default FlowExportModal;
