import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  Film,
  FlaskConical,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Network,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/Skeleton';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import {
  computeModelLocalEstimate,
  formatCredits,
  formatUnitCredits,
  getModelResolutions,
  getModelUnitLabel,
  isPerVideoModel,
} from '@/lib/format';
import type {
  AdminPlaygroundMediaItem,
  AdminPlaygroundTestResult,
  ModelItem,
  UpstreamChannel,
} from '@/types/api';

const IMAGE_PROMPT_EXAMPLES = [
  {
    label: '商业静物棚拍',
    text: '极简主义高级玻璃香水瓶陈列于白色大理石台面，晨光折射与细腻水波光影，85mm 商业棚拍质感',
  },
  {
    label: '极简玻璃立方',
    text: 'a clean minimalist crystal blue glass cube on white architectural studio desk, soft diffused daylight, crisp reflections',
  },
  {
    label: '未来建筑画廊',
    text: '现代极简白色混凝土艺术博物馆中庭，自然天光穿过棱镜玻璃穹顶，建筑摄影大师级构图',
  },
];

const VIDEO_PROMPT_EXAMPLES = [
  {
    label: '建筑航拍推镜',
    text: '黄昏现代玻璃建筑群无人机平滑推镜，金色余晖与柔和宽银幕光晕，电影级调色',
  },
  {
    label: '光学棱镜微距',
    text: '一束纯净白光穿过透明光学三棱镜折射出极光光谱，高速微距缓慢推镜，棚拍级质感',
  },
  {
    label: '极简海岸日出',
    text: '清晨平静的冰川海面日出，海浪轻拍白色礁石，柔和电影自然光运镜',
  },
];

const IMAGE_RES_OPTIONS = ['1024x1024', '1536x1536', '2048x2048'] as const;
const VIDEO_RES_OPTIONS = ['360p', '720p', '1080p', '4K'] as const;
const STYLE_OPTIONS = [
  { value: 'studio', label: '商业棚拍精修 (studio)' },
  { value: 'cinematic', label: '电影级光影 (cinematic)' },
  { value: 'architectural', label: '建筑美学 (architectural)' },
  { value: 'minimalist', label: '极简现代 (minimalist)' },
  { value: 'editorial', label: '杂志大片 (editorial)' },
];

function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatLatency(ms: number): string {
  if (ms >= 60_000) {
    const totalSec = Math.floor(ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min}分${String(sec).padStart(2, '0')}秒`;
  }
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${ms}ms`;
}

function formatMmSs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

const PENDING_VIDEO_TEST_KEY = 'pf_admin_pending_video_test_v1';

interface PendingAsyncVideoTest {
  testId: string;
  channelName?: string | null;
  upstreamModel?: string | null;
  modelId?: string | null;
  resolution?: string;
  prompt?: string;
  startedAt: number;
}

function readPendingVideoTest(): PendingAsyncVideoTest | null {
  try {
    const raw = sessionStorage.getItem(PENDING_VIDEO_TEST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingAsyncVideoTest>;
    if (!parsed || typeof parsed.testId !== 'string' || !parsed.testId.startsWith('admtest_')) {
      sessionStorage.removeItem(PENDING_VIDEO_TEST_KEY);
      return null;
    }
    const startedAt = typeof parsed.startedAt === 'number' ? parsed.startedAt : Date.now();
    if (Date.now() - startedAt > 20 * 60_000) {
      sessionStorage.removeItem(PENDING_VIDEO_TEST_KEY);
      return null;
    }
    return {
      testId: parsed.testId,
      channelName: parsed.channelName ?? null,
      upstreamModel: parsed.upstreamModel ?? null,
      modelId: parsed.modelId ?? null,
      resolution: parsed.resolution,
      prompt: parsed.prompt,
      startedAt,
    };
  } catch {
    return null;
  }
}

function savePendingVideoTest(task: PendingAsyncVideoTest | null) {
  try {
    if (!task) {
      sessionStorage.removeItem(PENDING_VIDEO_TEST_KEY);
    } else {
      sessionStorage.setItem(PENDING_VIDEO_TEST_KEY, JSON.stringify(task));
    }
  } catch {
    // ignore storage quota errors
  }
}

interface Props {
  channels: UpstreamChannel[];
  models: ModelItem[];
  onRefreshChannels: () => Promise<void>;
  onSyncAll?: () => Promise<void>;
  syncingAll?: boolean;
}

export function AdminTestStudioPanel({
  channels,
  models,
  onRefreshChannels,
  onSyncAll,
  syncingAll = false,
}: Props) {
  const toast = useToast();

  // Mode & target
  const [mode, setMode] = useState<'image' | 'video'>('image');
  const [targetType, setTargetType] = useState<'channel' | 'model'>('channel');
  const [selectedChannelId, setSelectedChannelId] = useState<string>('');
  const [upstreamModel, setUpstreamModel] = useState<string>('');
  const [selectedModelId, setSelectedModelId] = useState<string>('');

  // Generation params
  const [prompt, setPrompt] = useState<string>(IMAGE_PROMPT_EXAMPLES[1].text);
  const [negativePrompt, setNegativePrompt] = useState<string>('');
  const [resolution, setResolution] = useState<string>('1024x1024');
  const [count, setCount] = useState<number>(1);
  const [durationSeconds, setDurationSeconds] = useState<number>(5);
  const [fps, setFps] = useState<number>(24);
  const [style, setStyle] = useState<string>('studio');

  // Local discovered models cache per channel (updated immediately on fetch)
  const [localModelsByChannel, setLocalModelsByChannel] = useState<Record<string, string[]>>({});
  const [fetchingChannelModels, setFetchingChannelModels] = useState(false);

  // Running state + live stopwatch + async video polling
  const [running, setRunning] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [pendingAsyncTask, setPendingAsyncTask] = useState<PendingAsyncVideoTest | null>(null);
  const timerRef = useRef<number | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const pollFailuresRef = useRef<number>(0);
  const pollInFlightRef = useRef<boolean>(false);
  const activeAsyncIdRef = useRef<string | null>(null);

  // Results + session history + lightbox
  const [history, setHistory] = useState<AdminPlaygroundTestResult[]>([]);
  const [activeResult, setActiveResult] = useState<AdminPlaygroundTestResult | null>(null);
  const [lightboxMedia, setLightboxMedia] = useState<{
    item: AdminPlaygroundMediaItem;
    title: string;
  } | null>(null);

  const compatibleChannels = useMemo(
    () => channels.filter((c) => c.channel_type === 'both' || c.channel_type === mode),
    [channels, mode],
  );

  const modeModels = useMemo(() => {
    const sameMode = models.filter((m) => m.unit_type === mode);
    const activeOnly = sameMode.filter((m) => m.status === 'active');
    return activeOnly.length > 0 ? activeOnly : sameMode;
  }, [models, mode]);

  const selectedStoreModel = useMemo(
    () => modeModels.find((m) => m.id === selectedModelId) ?? null,
    [modeModels, selectedModelId],
  );

  const resolutionOptions = useMemo(() => {
    if (targetType === 'model' && selectedStoreModel) {
      return getModelResolutions(selectedStoreModel);
    }
    return mode === 'image' ? [...IMAGE_RES_OPTIONS] : [...VIDEO_RES_OPTIONS];
  }, [targetType, selectedStoreModel, mode]);

  useEffect(() => {
    if (!resolutionOptions.includes(resolution)) {
      const nextRes =
        targetType === 'model' &&
        selectedStoreModel?.default_resolution &&
        resolutionOptions.includes(selectedStoreModel.default_resolution)
          ? selectedStoreModel.default_resolution
          : resolutionOptions[0] || (mode === 'image' ? '1024x1024' : '720p');
      setResolution(nextRes);
    }
  }, [
    mode,
    targetType,
    selectedStoreModel?.id,
    selectedStoreModel?.default_resolution,
    resolutionOptions,
    resolution,
  ]);

  // Sync default channel selection
  useEffect(() => {
    if (compatibleChannels.length === 0) {
      if (channels.length > 0 && !selectedChannelId) {
        setSelectedChannelId(channels[0].id);
      }
      return;
    }
    const stillValid = compatibleChannels.some((c) => c.id === selectedChannelId);
    if (!stillValid) {
      const first = compatibleChannels[0];
      setSelectedChannelId(first.id);
      const cached = localModelsByChannel[first.id] ?? first.discovered_models ?? [];
      if (cached.length > 0) {
        const preferred =
          cached.find((m) => /image|flux|dall|sd|midjourney|video|kling|runway|sora/i.test(m)) ??
          cached[0];
        setUpstreamModel(preferred);
      }
    }
  }, [compatibleChannels, channels, selectedChannelId, localModelsByChannel]);

  // Sync default store model selection
  useEffect(() => {
    if (modeModels.length === 0) return;
    if (!modeModels.some((m) => m.id === selectedModelId)) {
      setSelectedModelId(modeModels[0].id);
    }
  }, [modeModels, selectedModelId]);

  const selectedChannel = useMemo(
    () => channels.find((c) => c.id === selectedChannelId) ?? null,
    [channels, selectedChannelId],
  );

  const channelDiscoveredModels = useMemo(() => {
    if (!selectedChannel) return [];
    const local = localModelsByChannel[selectedChannel.id];
    if (local && local.length > 0) return local;
    return selectedChannel.discovered_models || [];
  }, [selectedChannel, localModelsByChannel]);

  // Auto-fill first discovered model when switching channel if input is empty
  useEffect(() => {
    if (targetType === 'channel' && !upstreamModel && channelDiscoveredModels.length > 0) {
      const preferred =
        channelDiscoveredModels.find((m) =>
          mode === 'image' ? /image|dall|flux|sd/i.test(m) : /video|kling|runway|sora|veo/i.test(m),
        ) ?? channelDiscoveredModels[0];
      setUpstreamModel(preferred);
    }
  }, [targetType, upstreamModel, channelDiscoveredModels, mode]);

  // Close lightbox on Escape
  useEffect(() => {
    if (!lightboxMedia) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxMedia(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxMedia]);

  const stopTimersAndPolling = useCallback(() => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollInFlightRef.current = false;
    activeAsyncIdRef.current = null;
  }, []);

  const upsertHistory = useCallback((item: AdminPlaygroundTestResult) => {
    setHistory((prev) => [item, ...prev.filter((h) => h.testId !== item.testId)].slice(0, 12));
  }, []);

  const startAsyncVideoPolling = useCallback(
    (pending: PendingAsyncVideoTest, immediateCheck = false) => {
      stopTimersAndPolling();
      savePendingVideoTest(pending);
      setPendingAsyncTask(pending);
      setRunning(true);
      pollFailuresRef.current = 0;
      activeAsyncIdRef.current = pending.testId;
      setElapsedMs(Math.max(0, Date.now() - pending.startedAt));

      timerRef.current = window.setInterval(() => {
        setElapsedMs(Math.max(0, Date.now() - pending.startedAt));
      }, 500);

      const pollOnce = async () => {
        if (pollInFlightRef.current || activeAsyncIdRef.current !== pending.testId) return;
        pollInFlightRef.current = true;
        try {
          const latest = await api.getAdminPlaygroundTestStatus(pending.testId);
          if (activeAsyncIdRef.current !== pending.testId) return;
          pollFailuresRef.current = 0;

          const merged: AdminPlaygroundTestResult = {
            ...latest,
            channelName: latest.channelName || pending.channelName || null,
            upstreamModel: latest.upstreamModel || pending.upstreamModel || null,
            modelId: latest.modelId || pending.modelId || null,
            resolution: latest.resolution || pending.resolution,
            prompt: latest.prompt || pending.prompt,
            latencyMs:
              latest.latencyMs > 0
                ? latest.latencyMs
                : Math.max(0, Date.now() - pending.startedAt),
          };

          setActiveResult(merged);

          if (merged.status === 'succeeded') {
            stopTimersAndPolling();
            savePendingVideoTest(null);
            setPendingAsyncTask(null);
            setRunning(false);
            upsertHistory(merged);
            toast.success(
              '免扣费实测视频渲染完成',
              `耗时 ${formatMmSs(merged.latencyMs)} · ${merged.channelName || merged.providerSource}`,
            );
          } else if (merged.status === 'failed' || (!merged.ok && merged.status !== 'processing')) {
            stopTimersAndPolling();
            savePendingVideoTest(null);
            setPendingAsyncTask(null);
            setRunning(false);
            upsertHistory({ ...merged, ok: false, status: 'failed' });
            toast.error('上游视频实测失败', merged.errorMessage || merged.sanitizedSummary);
          }
        } catch (err) {
          if (activeAsyncIdRef.current !== pending.testId) return;
          if (err instanceof ApiError && err.status === 404) {
            stopTimersAndPolling();
            savePendingVideoTest(null);
            setPendingAsyncTask(null);
            setRunning(false);
            setActiveResult((prev) =>
              prev && prev.testId === pending.testId
                ? {
                    ...prev,
                    ok: false,
                    status: 'failed',
                    errorMessage: '后台异步实测任务已过期或服务已重启，请重新发起实测',
                    sanitizedSummary: '异步任务不存在或已过期（HTTP 404）',
                  }
                : prev,
            );
            return;
          }
          pollFailuresRef.current += 1;
          if (pollFailuresRef.current >= 5) {
            const msg =
              err instanceof ApiError
                ? err.message
                : '轮询视频实测状态连续失败 5 次，请检查网络或服务状态';
            stopTimersAndPolling();
            savePendingVideoTest(null);
            setPendingAsyncTask(null);
            setRunning(false);
            const failedResult: AdminPlaygroundTestResult = {
              ok: false,
              async: true,
              status: 'failed',
              progress: 0,
              testId: pending.testId,
              mode: 'video',
              latencyMs: Math.max(0, Date.now() - pending.startedAt),
              channelName: pending.channelName ?? null,
              upstreamModel: pending.upstreamModel ?? null,
              modelId: pending.modelId ?? null,
              providerSource: 'channel',
              resolution: pending.resolution,
              prompt: pending.prompt,
              media: [],
              sanitizedSummary: msg,
              errorMessage: msg,
              createdAt: new Date(pending.startedAt).toISOString(),
            };
            setActiveResult(failedResult);
            upsertHistory(failedResult);
            toast.error('视频实测轮询中断', msg);
          }
        } finally {
          pollInFlightRef.current = false;
        }
      };

      if (immediateCheck) {
        void pollOnce();
      }
      pollTimerRef.current = window.setInterval(() => {
        void pollOnce();
      }, 2500);
    },
    [stopTimersAndPolling, toast, upsertHistory],
  );

  // Resume pending async video test after page reload or tab switch
  useEffect(() => {
    const saved = readPendingVideoTest();
    if (!saved) return;
    setMode('video');
    setActiveResult({
      ok: true,
      async: true,
      status: 'processing',
      progress: 10,
      stage: '正在恢复后台异步视频实测进度...',
      testId: saved.testId,
      mode: 'video',
      latencyMs: Math.max(0, Date.now() - saved.startedAt),
      channelName: saved.channelName ?? null,
      upstreamModel: saved.upstreamModel ?? null,
      modelId: saved.modelId ?? null,
      providerSource: 'channel',
      resolution: saved.resolution,
      prompt: saved.prompt,
      media: [],
      sanitizedSummary: '已自动恢复上次未完成的异步视频实测任务',
      createdAt: new Date(saved.startedAt).toISOString(),
    });
    startAsyncVideoPolling(saved, true);
  }, [startAsyncVideoPolling]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      stopTimersAndPolling();
    };
  }, [stopTimersAndPolling]);

  const handleModeSwitch = (next: 'image' | 'video') => {
    setMode(next);
    setResolution(next === 'image' ? '1024x1024' : '720p');
    const isImgExample = IMAGE_PROMPT_EXAMPLES.some((ex) => ex.text === prompt);
    const isVidExample = VIDEO_PROMPT_EXAMPLES.some((ex) => ex.text === prompt);
    if (next === 'video' && isImgExample) {
      setPrompt(VIDEO_PROMPT_EXAMPLES[0].text);
    } else if (next === 'image' && isVidExample) {
      setPrompt(IMAGE_PROMPT_EXAMPLES[1].text);
    }
    if (next === 'video' && compatibleChannels.length === 0) {
      // keep user choice; if no video channel exists, model mode is readily selectable
    }
  };

  const handleFetchChannelModels = async () => {
    if (!selectedChannel) return;
    setFetchingChannelModels(true);
    try {
      const res = await api.fetchAdminChannelModels({
        baseUrl: selectedChannel.base_url,
        channelType: selectedChannel.channel_type,
        protocol: selectedChannel.protocol,
        authHeader: selectedChannel.auth_header,
        authPrefix: selectedChannel.auth_prefix,
        channelId: selectedChannel.id,
        modelFilterInclude: selectedChannel.model_filter_include || undefined,
        modelFilterExclude: selectedChannel.model_filter_exclude || undefined,
        defaultHeaders: selectedChannel.default_headers,
        timeoutMs: selectedChannel.timeout_ms,
      });
      if (res.ok && res.models.length > 0) {
        setLocalModelsByChannel((prev) => ({
          ...prev,
          [selectedChannel.id]: res.models,
        }));
        if (!upstreamModel) {
          const preferred =
            res.models.find((m) => /image|dall|flux|kling|runway|video/i.test(m)) ?? res.models[0];
          setUpstreamModel(preferred);
        }
        toast.success(`已拉取 ${res.models.length} 个上游模型`, `耗时 ${res.latencyMs} ms`);
        void onRefreshChannels();
      } else {
        toast.warning('未发现可用上游模型', res.sanitizedSummary);
      }
    } catch (err) {
      toast.error('拉取上游模型失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setFetchingChannelModels(false);
    }
  };

  const handleRunTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) {
      toast.warning('请输入测试提示词');
      return;
    }
    if (prompt.trim().length > 32000) {
      toast.warning('测试提示词长度不能超过 32,000 字');
      return;
    }
    if (negativePrompt.trim().length > 4000) {
      toast.warning('负向提示词长度不能超过 4,000 字');
      return;
    }
    if (targetType === 'channel' && !selectedChannelId) {
      toast.warning('请先选择一个上游 API 渠道（或切换为商城模型测试）');
      return;
    }
    if (targetType === 'model' && !selectedModelId) {
      toast.warning('请选择一个在架商城模型');
      return;
    }

    stopTimersAndPolling();
    savePendingVideoTest(null);
    setPendingAsyncTask(null);
    setRunning(true);
    setElapsedMs(0);
    const startedAt = Date.now();
    timerRef.current = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 100);

    let handedOffToAsyncPoll = false;
    try {
      const res = await api.runAdminPlaygroundTest({
        mode,
        targetType,
        channelId: targetType === 'channel' ? selectedChannelId : undefined,
        upstreamModel: targetType === 'channel' ? upstreamModel.trim() || undefined : undefined,
        modelId: targetType === 'model' ? selectedModelId : undefined,
        prompt: prompt.trim(),
        negativePrompt: negativePrompt.trim() || undefined,
        resolution,
        count: mode === 'image' ? count : undefined,
        durationSeconds: mode === 'video' ? Math.min(8, Math.max(2, durationSeconds)) : undefined,
        fps: mode === 'video' ? fps : undefined,
        style,
      });

      setActiveResult(res);

      if (res.status === 'processing' && res.testId) {
        handedOffToAsyncPoll = true;
        toast.info(
          '视频实测任务已异步提交',
          `${res.stage || '视频单段时长 2~8 秒封顶，后台异步渲染中（最高等待 15 分钟防上游排队超时），零网关超时'}`,
        );
        startAsyncVideoPolling(
          {
            testId: res.testId,
            channelName: res.channelName || selectedChannel?.name || null,
            upstreamModel: res.upstreamModel || upstreamModel.trim() || null,
            modelId: res.modelId || (targetType === 'model' ? selectedModelId : null),
            resolution: res.resolution || resolution,
            prompt: prompt.trim(),
            startedAt,
          },
          false,
        );
        return;
      }

      upsertHistory(res);
      if (res.ok && res.media.length > 0) {
        toast.success(
          mode === 'image'
            ? `免扣费实测出图成功（${res.media.length} 张）`
            : '免扣费实测视频渲染完成',
          `耗时 ${formatLatency(res.latencyMs)} · ${res.channelName || res.providerSource}`,
        );
      } else {
        toast.warning('实测返回异常', res.errorMessage || res.sanitizedSummary);
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : '实测请求失败，请检查上游网络与配置';
      const failedResult: AdminPlaygroundTestResult = {
        ok: false,
        status: 'failed',
        testId: `failed_${Date.now()}`,
        mode,
        latencyMs: Date.now() - startedAt,
        channelName: selectedChannel?.name ?? null,
        upstreamModel: upstreamModel.trim() || selectedModelId || null,
        modelId: targetType === 'model' ? selectedModelId : null,
        providerSource: targetType === 'channel' ? 'channel' : 'builtin',
        resolution,
        prompt: prompt.trim(),
        media: [],
        sanitizedSummary: msg,
        errorMessage: msg,
        createdAt: new Date().toISOString(),
      };
      setActiveResult(failedResult);
      upsertHistory(failedResult);
      toast.error('实测生成失败', msg);
    } finally {
      if (!handedOffToAsyncPoll) {
        stopTimersAndPolling();
        setRunning(false);
      }
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base sm:text-lg font-extrabold text-[#0B1220]">
              生图与视频实测台（运营免扣费沙盒）
            </h2>
            <Badge tone="emerald">
              <ShieldCheck className="h-3 w-3" />
              零扣费 · 零账单污染
            </Badge>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            直连任意上游 API 渠道或检验在架商城模型，实时渲染高清成图与视频流，不扣减机构余额且不写入客户订单与账本。
          </p>
        </div>

        {/* Mode Segmented Control + Quick Sync */}
        <div className="flex flex-wrap items-center gap-2 self-start">
          {onSyncAll && (
            <button
              type="button"
              disabled={syncingAll}
              onClick={() => void onSyncAll()}
              className="pf-btn-secondary py-1.5 px-3 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-[#2563EB] ${syncingAll ? 'animate-spin' : ''}`} />
              {syncingAll ? '同步中...' : '同步上游模型'}
            </button>
          )}
          <div className="inline-flex rounded-full border border-slate-900/[0.08] bg-[#F1F4F8] p-1">
          <button
            type="button"
            onClick={() => handleModeSwitch('image')}
            className={`inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition-all ${
              mode === 'image'
                ? 'bg-[#0B1220] text-white shadow-soft'
                : 'text-slate-600 hover:text-[#0B1220]'
            }`}
          >
            <ImageIcon className="h-3.5 w-3.5" />
            图像生成实测
          </button>
          <button
            type="button"
            onClick={() => handleModeSwitch('video')}
            className={`inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition-all ${
              mode === 'video'
                ? 'bg-[#2563EB] text-white shadow-blue-glow'
                : 'text-slate-600 hover:text-[#0B1220]'
            }`}
          >
            <Film className="h-3.5 w-3.5" />
            视频生成实测
          </button>
          </div>
        </div>
      </div>

      {/* Main Split Studio */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Left: Parameter Control Panel */}
        <form onSubmit={handleRunTest} className="xl:col-span-5 pf-panel p-5 sm:p-6 space-y-5 flex flex-col">
          {/* Target Type Switcher */}
          <div>
            <label className="pf-label">实测目标路由</label>
            <div className="grid grid-cols-2 gap-2 rounded-2xl bg-[#F1F4F8] p-1 border border-slate-900/[0.06]">
              <button
                type="button"
                onClick={() => setTargetType('channel')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-all ${
                  targetType === 'channel'
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                <Network className="h-3.5 w-3.5 text-[#2563EB]" />
                直连上游 API 渠道
              </button>
              <button
                type="button"
                onClick={() => setTargetType('model')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-all ${
                  targetType === 'model'
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                <Cpu className="h-3.5 w-3.5 text-emerald-600" />
                按在架商城模型测试
              </button>
            </div>
          </div>

          {/* Target-Specific Selector */}
          {targetType === 'channel' ? (
            <div className="space-y-3.5 rounded-2xl border border-[#C7D2FE]/80 bg-[#EEF2FF]/45 p-4">
              <div>
                <label className="pf-label" htmlFor="ts_channel">
                  选择已接入的上游渠道（无需上架商城即可直接实测）
                </label>
                {channels.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 bg-white px-3 py-2.5 text-xs text-slate-500">
                    暂未配置任何上游渠道，请先前往「2. 上游 API 渠道」接入，或切换为「按在架商城模型测试」。
                  </div>
                ) : (
                  <select
                    id="ts_channel"
                    value={selectedChannelId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedChannelId(nextId);
                      const ch = channels.find((c) => c.id === nextId);
                      const cached = localModelsByChannel[nextId] ?? ch?.discovered_models ?? [];
                      setUpstreamModel(cached[0] ?? '');
                    }}
                    className="pf-select text-xs"
                  >
                    {channels.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.name}（{ch.channel_type === 'image' ? '图像' : ch.channel_type === 'video' ? '视频' : '双模'} · {ch.protocol}
                        {ch.discovered_models?.length ? ` · ${ch.discovered_models.length} 模型` : ''}）
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {selectedChannel && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="pf-label mb-0" htmlFor="ts_up_model">
                      上游真实模型 ID
                    </label>
                    <button
                      type="button"
                      disabled={fetchingChannelModels}
                      onClick={() => void handleFetchChannelModels()}
                      className="inline-flex items-center gap-1 rounded-full border border-[#C7D2FE] bg-white px-2.5 py-0.5 text-[11px] font-semibold text-[#1D4ED8] hover:bg-[#EEF2FF] transition-colors disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${fetchingChannelModels ? 'animate-spin' : ''}`} />
                      {fetchingChannelModels ? '拉取中...' : '拉取最新模型'}
                    </button>
                  </div>

                  <input
                    id="ts_up_model"
                    type="text"
                    value={upstreamModel}
                    onChange={(e) => setUpstreamModel(e.target.value)}
                    placeholder="点击下方芯片或手动输入，如 gpt-image-2 / dall-e-3 / kling-v1.6"
                    className="pf-input font-mono text-xs"
                  />

                  {channelDiscoveredModels.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="text-[11px] font-medium text-slate-500">
                        一键点选已拉取模型（{channelDiscoveredModels.length} 个）：
                      </div>
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                        {channelDiscoveredModels.map((mId) => {
                          const active = upstreamModel === mId;
                          return (
                            <button
                              key={mId}
                              type="button"
                              onClick={() => setUpstreamModel(mId)}
                              className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold transition-all ${
                                active
                                  ? 'border-[#2563EB] bg-[#2563EB] text-white shadow-soft'
                                  : 'border-slate-200 bg-white text-slate-700 hover:border-[#2563EB]/50 hover:text-[#1D4ED8]'
                              }`}
                            >
                              {mId}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-200/90 bg-[#F8F9FB] p-4 space-y-2.5">
              <label className="pf-label" htmlFor="ts_store_model">
                选择在架商城{mode === 'image' ? '图像' : '视频'}模型
              </label>
              <select
                id="ts_store_model"
                value={selectedModelId}
                onChange={(e) => setSelectedModelId(e.target.value)}
                className="pf-select text-xs"
              >
                {modeModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}（{m.id} · {m.channel_name ? `渠道：${m.channel_name}` : '内置高保真引擎'}）
                  </option>
                ))}
              </select>
              {selectedStoreModel && (() => {
                const unitLabel = getModelUnitLabel(selectedStoreModel);
                const isPerVid = isPerVideoModel(selectedStoreModel);
                const clampedSec = Math.min(8, Math.max(2, durationSeconds));
                const simUnits = mode === 'image' ? count : isPerVid ? 1 : clampedSec;
                const sim = computeModelLocalEstimate({
                  model: selectedStoreModel,
                  resolution,
                  units: simUnits,
                  withAudio: true,
                });
                return (
                  <div className="space-y-2 pt-2 border-t border-slate-200/70">
                    <div className="text-[11px] text-slate-500">
                      路由：
                      <span className="font-mono font-semibold text-[#0B1220] ml-1">
                        {selectedStoreModel.channel_name || '内置高保真渲染引擎 (builtin)'}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        tone={
                          selectedStoreModel.unit_type === 'image'
                            ? 'blue'
                            : isPerVid
                              ? 'emerald'
                              : 'cyan'
                        }
                      >
                        {selectedStoreModel.unit_type === 'image'
                          ? '图像 · 按张'
                          : isPerVid
                            ? '视频 · 按条固定'
                            : '视频 · 按秒计费'}
                      </Badge>
                      <span className="pf-num text-[11px] font-bold text-[#1D4ED8]">
                        {formatUnitCredits(
                          selectedStoreModel.price_per_unit_cents,
                          selectedStoreModel.unit_type,
                          unitLabel,
                        )}
                      </span>
                    </div>
                    <div className="rounded-xl bg-white border border-slate-200/80 px-2.5 py-1.5 text-[11px] pf-num text-slate-600">
                      前台对应消耗：
                      <strong className="text-[#0B1220]">{formatCredits(sim.totalCents)}</strong>
                      <span className="text-emerald-700 font-semibold">（运营实测免扣费）</span>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Prompt + Commercial Examples */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
              <label className="pf-label mb-0" htmlFor="ts_prompt">
                实测提示词 (Prompt)
              </label>
              <div className="flex flex-wrap gap-1">
                {(mode === 'image' ? IMAGE_PROMPT_EXAMPLES : VIDEO_PROMPT_EXAMPLES).map((ex) => (
                  <button
                    key={ex.label}
                    type="button"
                    onClick={() => setPrompt(ex.text)}
                    className="rounded-full border border-slate-200 bg-[#F8F9FB] px-2.5 py-0.5 text-[11px] font-medium text-slate-600 hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] transition-colors"
                  >
                    {ex.label}
                  </button>
                ))}
              </div>
            </div>
            <textarea
              id="ts_prompt"
              rows={4}
              required
              maxLength={32000}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="输入测试提示词或完整多镜头影视分镜剧本（支持最长 32,000 字）..."
              className="pf-input resize-y min-h-[96px] leading-relaxed text-xs"
            />
            <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
              <span>支持粘贴多镜头影视分镜长剧本，后端校验上限 32,000 字</span>
              <span
                className={`pf-num font-medium ${
                  prompt.length > 32000
                    ? 'text-rose-600'
                    : prompt.length > 28000
                      ? 'text-amber-600'
                      : 'text-slate-500'
                }`}
              >
                当前 {prompt.length.toLocaleString('zh-CN')} / 32,000 字
              </span>
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="pf-label mb-0" htmlFor="ts_neg">
                负向提示词（可选）
              </label>
              {negativePrompt.length > 0 && (
                <span className="pf-num text-[11px] text-slate-400">
                  {negativePrompt.length.toLocaleString('zh-CN')} / 4,000 字
                </span>
              )}
            </div>
            <input
              id="ts_neg"
              type="text"
              maxLength={4000}
              value={negativePrompt}
              onChange={(e) => setNegativePrompt(e.target.value)}
              placeholder="低画质、模糊、水印、畸变..."
              className="pf-input text-xs"
            />
          </div>

          {/* Resolution & Mode Parameters */}
          <div>
            <label className="pf-label">分辨率规格</label>
            <div
              className={`grid gap-2 ${
                resolutionOptions.length >= 4
                  ? 'grid-cols-2 sm:grid-cols-4'
                  : resolutionOptions.length === 2
                    ? 'grid-cols-2'
                    : 'grid-cols-3'
              }`}
            >
              {resolutionOptions.map((res) => (
                <button
                  key={res}
                  type="button"
                  onClick={() => setResolution(res)}
                  className={`rounded-xl border px-3 py-2 text-xs font-mono font-bold transition-all ${
                    resolution === res
                      ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                      : 'border-slate-200 bg-[#F8F9FB] text-slate-700 hover:bg-white'
                  }`}
                >
                  {res}
                </button>
              ))}
            </div>
          </div>

          {mode === 'image' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="pf-label mb-0">实测张数 (1~4)</label>
                  <span className="pf-num text-xs font-bold text-[#2563EB]">{count} 张</span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {[1, 2, 3, 4].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => setCount(n)}
                      className={`rounded-xl border py-1.5 pf-num text-xs font-bold transition-all ${
                        count === n
                          ? 'border-[#0B1220] bg-[#0B1220] text-white'
                          : 'border-slate-200 bg-[#F8F9FB] text-slate-700 hover:bg-white'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="pf-label" htmlFor="ts_style_img">
                  风格参数
                </label>
                <select
                  id="ts_style_img"
                  value={style}
                  onChange={(e) => setStyle(e.target.value)}
                  className="pf-select text-xs"
                >
                  {STYLE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          ) : (
            <div className="space-y-3.5">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="pf-label mb-0">视频实测时长 (2~8 秒)</label>
                  <span className="pf-num text-xs font-bold text-[#2563EB]">{Math.min(8, Math.max(2, durationSeconds))} 秒</span>
                </div>
                <input
                  type="range"
                  min={2}
                  max={8}
                  step={1}
                  value={Math.min(8, Math.max(2, durationSeconds))}
                  onChange={(e) => setDurationSeconds(Number(e.target.value))}
                  className="w-full accent-[#2563EB] cursor-pointer"
                />
                <div className="flex justify-between text-[11px] pf-num text-slate-400">
                  <span>2 秒</span>
                  <span>5 秒</span>
                  <span>8 秒</span>
                </div>
                <p className="mt-1.5 text-[11px] text-slate-500 leading-relaxed">
                  提示：视频单段时长 2~8 秒封顶，采用后台异步 202 提交 + 2.5 秒轻量轮询（最高等待 15 分钟防上游排队超时），刷新页面后可自动断点续看。
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="pf-label" htmlFor="ts_fps">
                    帧率 (FPS)
                  </label>
                  <select
                    id="ts_fps"
                    value={fps}
                    onChange={(e) => setFps(Number(e.target.value))}
                    className="pf-select pf-num text-xs"
                  >
                    {[12, 24, 30, 60].map((v) => (
                      <option key={v} value={v}>
                        {v} FPS
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="pf-label" htmlFor="ts_style_vid">
                    镜头风格
                  </label>
                  <select
                    id="ts_style_vid"
                    value={style}
                    onChange={(e) => setStyle(e.target.value)}
                    className="pf-select text-xs"
                  >
                    {STYLE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          )}

          {/* Free Test Notice + Submit Button */}
          <div className="mt-auto pt-2 space-y-3">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-[11px] text-emerald-800 flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0" />
              <span>仅限平台运营内部实测：不扣机构余额与额度，不产生客户订单或账本流水，临时媒体 24 小时自动清理。</span>
            </div>

            <button
              type="submit"
              disabled={running || (targetType === 'channel' && !selectedChannelId)}
              className={`w-full py-3 ${mode === 'image' ? 'pf-btn-primary' : 'pf-btn-blue'}`}
            >
              {running ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {pendingAsyncTask
                    ? `后台异步渲染中 · ${activeResult?.progress ?? 5}% · 已耗时 ${formatMmSs(elapsedMs)}`
                    : `上游渲染中 · 已等待 ${(elapsedMs / 1000).toFixed(1)}s...`}
                </>
              ) : mode === 'image' ? (
                <>
                  <Sparkles className="h-4 w-4" />
                  立即实测生图（免扣费）
                </>
              ) : (
                <>
                  <Film className="h-4 w-4" />
                  立即实测生视频（免扣费）
                </>
              )}
            </button>
          </div>
        </form>

        {/* Right: Large High-Res Preview Canvas */}
        <div className="xl:col-span-7 pf-panel p-5 sm:p-6 flex flex-col space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 pb-4">
            <div>
              <h3 className="text-base font-bold text-[#0B1220]">实时实测预览画布</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                {activeResult
                  ? `测试 ID：${activeResult.testId}`
                  : '在左侧选择上游渠道或商城模型并点击实测，成片将在此高清呈现'}
              </p>
            </div>

            {activeResult && (
              <div className="flex flex-wrap items-center gap-1.5">
                {activeResult.status === 'processing' ? (
                  <Badge tone="cyan">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    后台渲染中 {activeResult.progress ?? 5}%
                  </Badge>
                ) : (
                  <Badge tone={activeResult.ok ? 'emerald' : 'rose'}>
                    {activeResult.ok ? '实测成功' : '实测失败'}
                  </Badge>
                )}
                <Badge tone="blue">{activeResult.channelName || activeResult.providerSource}</Badge>
                {(activeResult.upstreamModel || activeResult.modelId) && (
                  <Badge tone="slate" className="font-mono">
                    {activeResult.upstreamModel || activeResult.modelId}
                  </Badge>
                )}
                <Badge tone="slate" className="pf-num">
                  <Clock className="h-3 w-3" />
                  {activeResult.status === 'processing'
                    ? formatMmSs(elapsedMs)
                    : formatLatency(activeResult.latencyMs)}
                </Badge>
              </div>
            )}
          </div>

          {/* Running State: Async Video Progress Card vs Sync Image Spinner */}
          {(running || activeResult?.status === 'processing') &&
            (pendingAsyncTask || activeResult?.status === 'processing' ? (
              <div className="rounded-2xl border border-[#C7D2FE] bg-gradient-to-br from-[#EEF2FF]/90 via-white to-[#F0F9FF]/90 p-5 sm:p-6 space-y-4 shadow-soft">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#2563EB] text-white shadow-blue-glow shrink-0">
                      <Loader2 className="h-4 w-4 animate-spin" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-extrabold text-[#0B1220] truncate">
                        {activeResult?.stage || '已提交，正在连接上游视频渠道...'}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                        <span>
                          渠道：<strong className="text-[#0B1220]">{activeResult?.channelName || pendingAsyncTask?.channelName || '上游渠道'}</strong>
                        </span>
                        {(activeResult?.upstreamModel || pendingAsyncTask?.upstreamModel) && (
                          <span className="font-mono rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[#1D4ED8] font-semibold">
                            {activeResult?.upstreamModel || pendingAsyncTask?.upstreamModel}
                          </span>
                        )}
                        {activeResult?.upstreamTaskId && (
                          <span className="font-mono text-[10px] text-slate-400">
                            上游任务: {activeResult.upstreamTaskId}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <div className="rounded-xl border border-slate-200/90 bg-white px-3 py-1.5 text-center">
                      <div className="text-[10px] text-slate-400 font-medium">已耗时</div>
                      <div className="pf-num text-sm font-extrabold text-[#0B1220]">
                        {formatMmSs(elapsedMs)}
                      </div>
                    </div>
                    <div className="rounded-xl border border-[#C7D2FE] bg-[#EEF2FF] px-3 py-1.5 text-center min-w-[64px]">
                      <div className="text-[10px] text-[#1D4ED8] font-medium">实时进度</div>
                      <div className="pf-num text-sm font-extrabold text-[#2563EB]">
                        {activeResult?.progress ?? 5}%
                      </div>
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200/80">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-[#2563EB] to-[#0EA5E9] transition-all duration-500"
                      style={{
                        width: `${Math.max(5, Math.min(100, activeResult?.progress ?? 5))}%`,
                      }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                    <span>每 2.5 秒自动轮询上游进度 · 偶发网关抖动自动容错重试</span>
                    <span className="font-mono text-[10px] text-slate-400">
                      {activeResult?.testId || pendingAsyncTask?.testId}
                    </span>
                  </div>
                </div>

                <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/75 px-3.5 py-2 text-[11px] text-emerald-800 flex items-center gap-2">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                  <span>
                    视频单段时长 2~8 秒封顶，后台异步渲染中（最高等待 15 分钟防上游排队超时），零网关超时风险；刷新页面或切换面板返回后将自动恢复进度并展示成片。
                  </span>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/75 p-5 space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-2 font-bold text-[#1D4ED8]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在经由安全网关调用上游引擎实时生成{mode === 'image' ? '高清图像' : '视频成片'}...
                  </span>
                  <span className="pf-num font-extrabold text-[#0B1220]">
                    {(elapsedMs / 1000).toFixed(1)}s
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-blue-100">
                  <div className="h-full w-2/3 animate-pulse rounded-full bg-[#2563EB]" />
                </div>
                <p className="text-[11px] text-slate-600">
                  真实大模型高清生图通常耗时 10～45 秒，请稍候成片回传。
                </p>
              </div>
            ))}

          {/* Active Result Content */}
          {!activeResult && !running ? (
            <div className="flex-1 flex items-center justify-center py-14">
              <EmptyState
                icon={<FlaskConical className="h-6 w-6 text-[#2563EB]" />}
                title="等待发起运营实测"
                description="支持直接选择刚接入的外部上游渠道（如 gpt-image-2 / veo-3.1 / minimax-h3）测试真实生图或 2~8 秒异步视频渲染链路。"
              />
            </div>
          ) : activeResult && activeResult.status === 'processing' ? null : activeResult && !activeResult.ok ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50/90 p-5 space-y-2">
              <div className="flex items-center gap-2 text-sm font-bold text-rose-800">
                <AlertCircle className="h-4 w-4 text-rose-600 shrink-0" />
                <span>上游实测未成功</span>
              </div>
              <p className="text-xs text-rose-700 leading-relaxed break-words">
                {activeResult.errorMessage || activeResult.sanitizedSummary}
              </p>
              <p className="text-[11px] text-rose-600/80 pt-1">
                排查建议：请核对「上游真实模型 ID」是否支持当前生图/视频端点、API Key 权限余额以及渠道响应路径映射配置。
              </p>
            </div>
          ) : activeResult && activeResult.media.length > 0 ? (
            <div className="space-y-4">
              <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/70 px-3.5 py-2.5 text-xs text-emerald-800 flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                  {activeResult.sanitizedSummary}
                </span>
                <span className="pf-num text-[11px] text-emerald-700">
                  {activeResult.resolution || ''} · 共 {activeResult.media.length} 个媒体资产
                </span>
              </div>

              {activeResult.mode === 'image' ? (
                <div
                  className={`grid gap-4 ${
                    activeResult.media.length === 1 ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'
                  }`}
                >
                  {activeResult.media.map((item) => (
                    <div
                      key={`${activeResult.testId}_${item.index}`}
                      className="group overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-soft flex flex-col"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setLightboxMedia({
                            item,
                            title: `${activeResult.upstreamModel || activeResult.modelId || '实测图像'} #${item.index + 1}`,
                          })
                        }
                        className="relative bg-[#F1F4F8] flex items-center justify-center min-h-[260px] overflow-hidden focus:outline-none"
                      >
                        <img
                          src={item.url}
                          alt={activeResult.prompt || `实测生成图像 #${item.index + 1}`}
                          className="max-h-[440px] w-full object-contain transition-transform duration-300 group-hover:scale-[1.02]"
                        />
                        <span className="absolute top-3 right-3 inline-flex items-center gap-1 rounded-full bg-slate-950/60 backdrop-blur-md px-2.5 py-1 text-[11px] font-semibold text-white opacity-0 group-hover:opacity-100 transition-opacity">
                          <Maximize2 className="h-3 w-3" />
                          大图预览
                        </span>
                      </button>

                      <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-white px-3.5 py-2.5 text-xs">
                        <span className="pf-num text-slate-500 truncate">
                          #{item.index + 1}
                          {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                          {item.sizeBytes ? ` · ${formatBytes(item.sizeBytes)}` : ''}
                        </span>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setLightboxMedia({
                                item,
                                title: `${activeResult.upstreamModel || activeResult.modelId || '实测图像'} #${item.index + 1}`,
                              })
                            }
                            className="inline-flex items-center gap-1 font-medium text-slate-600 hover:text-[#2563EB]"
                          >
                            <Maximize2 className="h-3.5 w-3.5" />
                            放大
                          </button>
                          <a
                            href={item.url}
                            download={`admin_test_${activeResult.testId}_${item.index + 1}.png`}
                            className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-[#F8F9FB] px-3 py-1 font-semibold text-[#0B1220] hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] transition-colors"
                          >
                            <Download className="h-3.5 w-3.5 text-[#2563EB]" />
                            下载原图
                          </a>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="space-y-4">
                  {activeResult.media.map((item) => (
                    <div
                      key={`${activeResult.testId}_${item.index}`}
                      className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-soft"
                    >
                      <div className="bg-slate-950 flex items-center justify-center">
                        <video
                          controls
                          playsInline
                          loop
                          poster={item.posterUrl || undefined}
                          src={item.url}
                          className="max-h-[440px] w-full object-contain"
                        />
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-white px-4 py-3 text-xs">
                        <div className="pf-num text-slate-500">
                          {item.mimeType}
                          {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                          {item.durationSeconds ? ` · ${item.durationSeconds}s` : ''}
                          {item.sizeBytes ? ` · ${formatBytes(item.sizeBytes)}` : ''}
                        </div>
                        <a
                          href={item.url}
                          download={`admin_test_${activeResult.testId}.mp4`}
                          className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-[#F8F9FB] px-3.5 py-1.5 font-semibold text-[#0B1220] hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] transition-colors"
                        >
                          <Download className="h-3.5 w-3.5 text-[#2563EB]" />
                          下载 MP4 成片
                        </a>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {/* Recent Session History Thumbnail Strip */}
          {history.length > 0 && (
            <div className="mt-auto pt-4 border-t border-slate-200/80 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-bold text-[#0B1220]">
                  <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
                  本次会话实测对比记录 ({history.length})
                </span>
                <span className="text-[11px] text-slate-400">点击缩略卡切换回看对比</span>
              </div>
              <div className="flex gap-2.5 overflow-x-auto pb-1">
                {history.map((item) => {
                  const selected = activeResult?.testId === item.testId;
                  const firstMedia = item.media[0];
                  return (
                    <button
                      key={item.testId}
                      type="button"
                      onClick={() => setActiveResult(item)}
                      className={`shrink-0 flex items-center gap-2.5 rounded-2xl border p-2 text-left transition-all ${
                        selected
                          ? 'border-[#2563EB] bg-[#EEF2FF]/75 shadow-soft'
                          : 'border-slate-200 bg-[#F8F9FB] hover:bg-white hover:border-slate-300'
                      }`}
                    >
                      <div className="h-11 w-11 rounded-xl overflow-hidden border border-slate-200 bg-white flex items-center justify-center shrink-0">
                        {item.ok && item.mode === 'image' && firstMedia ? (
                          <img
                            src={firstMedia.url}
                            alt=""
                            className="h-full w-full object-cover"
                          />
                        ) : item.mode === 'video' ? (
                          <Film className="h-5 w-5 text-[#2563EB]" />
                        ) : (
                          <AlertCircle className="h-5 w-5 text-rose-500" />
                        )}
                      </div>
                      <div className="min-w-0 max-w-[140px]">
                        <div className="truncate font-mono text-[11px] font-bold text-[#0B1220]">
                          {item.upstreamModel || item.modelId || item.channelName || '实测'}
                        </div>
                        <div className="flex items-center gap-1.5 text-[10.5px] text-slate-500 pf-num mt-0.5">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              item.ok ? 'bg-emerald-500' : 'bg-rose-500'
                            }`}
                          />
                          <span>{formatLatency(item.latencyMs)}</span>
                          <span>·</span>
                          <span>{item.mode === 'image' ? '图' : '视'}</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* High-Res Image Lightbox Modal */}
      {lightboxMedia && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-4"
          onClick={() => setLightboxMedia(null)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="relative max-w-5xl w-full max-h-[92vh] flex flex-col overflow-hidden rounded-[22px] bg-white border border-slate-200 shadow-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="flex items-center gap-2 text-sm font-bold text-[#0B1220]">
                <ImageIcon className="h-4 w-4 text-[#2563EB]" />
                <span>{lightboxMedia.title}</span>
                {lightboxMedia.item.width && lightboxMedia.item.height && (
                  <span className="pf-num text-xs font-normal text-slate-500">
                    {lightboxMedia.item.width}×{lightboxMedia.item.height}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={lightboxMedia.item.url}
                  download={`prismforge_test_${Date.now()}.png`}
                  className="pf-btn-secondary py-1.5 px-3 text-xs"
                >
                  <Download className="h-3.5 w-3.5 text-[#2563EB]" />
                  下载原图
                </a>
                <button
                  type="button"
                  onClick={() => setLightboxMedia(null)}
                  className="rounded-xl p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                  aria-label="关闭大图预览"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-auto bg-[#F1F4F8] flex items-center justify-center p-4">
              <img
                src={lightboxMedia.item.url}
                alt={lightboxMedia.title}
                className="max-h-[78vh] w-auto max-w-full rounded-xl object-contain shadow-panel"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
