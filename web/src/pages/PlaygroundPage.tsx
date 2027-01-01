import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Code2,
  Download,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Info,
  Layers,
  Loader2,
  RefreshCw,
  Sliders,
  Sparkles,
  Terminal,
  Volume2,
  VolumeX,
  Wallet,
} from 'lucide-react';
import { ConsoleLayout } from '@/components/layout/ConsoleLayout';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { EmptyState, Skeleton } from '@/components/ui/Skeleton';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';
import {
  findModelByParam,
  formatSyncTimeLabel,
  inferUnitTypeFromModelHint,
  useLiveModels,
  type ModelCatalogDiff,
} from '@/hooks/useLiveModels';
import { api, ApiError } from '@/lib/api';
import {
  computeModelLocalEstimate,
  formatCredits,
  formatDateTime,
  formatUnitCredits,
  getJobStatusMeta,
  getModelQuotaMultiplier,
  getModelResolutions,
  getModelUnitLabel,
  getModelUnitPriceCents,
  isPerVideoModel,
  isVideoResolutionPrice,
  matchQuotaBucketForModel,
} from '@/lib/format';
import type { EstimateResult, GenerationJob, ModelItem, UnitType } from '@/types/api';

const MAX_PROMPT_LENGTH = 32_000;
const MAX_NEGATIVE_PROMPT_LENGTH = 4_000;

const IMAGE_PRESETS = [
  '极简主义奢华护肤品玻璃瓶陈列于白色大理石台面，晨光折射与冰晶水波光影，8K 棚拍质感',
  '未来主义玻璃幕墙建筑群黄昏航拍，冰晶蓝天空与金色余晖反射，大师级建筑摄影',
  '拉丝钛合金高级机械腕表微距商业广告摄影，柔和自然轮廓光，景深柔焦，85mm 镜头',
];

const VIDEO_PRESETS = [
  '黄昏现代玻璃建筑群无人机平滑推镜，金色余晖与柔和电影级宽银幕光晕',
  '精密光学无尘车间机械臂装配棱镜镜头，冰蓝激光校准扫描，电影级微距运镜',
  '冰川峡谷日出无人机低空掠过航拍，云雾缭绕与冷暖光线交替，史诗感电影调色',
];

const STYLE_OPTIONS = [
  { value: 'cinematic', label: '电影级商业质感' },
  { value: 'studio', label: '棚拍广告精修' },
  { value: 'architectural', label: '建筑工业美学' },
  { value: 'editorial', label: '高端杂志大片' },
  { value: 'minimalist', label: '极简现代主义' },
];

function isPlayableVideoAsset(url: string, mimeType?: string): boolean {
  if (mimeType && mimeType.startsWith('video/')) return true;
  const clean = url.split('?')[0].toLowerCase();
  return clean.endsWith('.mp4') || clean.endsWith('.webm') || clean.endsWith('.mov') || clean.endsWith('.m4v');
}

export function PlaygroundPage() {
  const [searchParams] = useSearchParams();
  const initialModelParam = searchParams.get('model') || '';

  const { org, refreshAuth, updateOrgBalances } = useAuth();
  const toast = useToast();

  const [mode, setMode] = useState<UnitType>('image');
  const [selectedModelId, setSelectedModelId] = useState('');

  // Form parameters
  const [prompt, setPrompt] = useState(IMAGE_PRESETS[0]);
  const [negativePrompt, setNegativePrompt] = useState('模糊、畸变、低画质、杂乱水印');
  const [resolution, setResolution] = useState('1024x1024');
  const [quantity, setQuantity] = useState(2);
  const [durationSeconds, setDurationSeconds] = useState(6);
  const [withAudio, setWithAudio] = useState(true);
  const [fps, setFps] = useState(24);
  const [style, setStyle] = useState('cinematic');

  // Server estimate
  const [serverEstimate, setServerEstimate] = useState<EstimateResult | null>(null);
  const [estimating, setEstimating] = useState(false);

  // Active job & history
  const [submitting, setSubmitting] = useState(false);
  const [activeJob, setActiveJob] = useState<GenerationJob | null>(null);
  const [jobs, setJobs] = useState<GenerationJob[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(true);
  const [historyFilter, setHistoryFilter] = useState<'all' | 'image' | 'video'>('all');
  const [showApiSnippet, setShowApiSnippet] = useState(false);

  const pollTimerRef = useRef<number | null>(null);
  const modeRef = useRef<UnitType>(mode);
  const selectedModelIdRef = useRef<string>(selectedModelId);
  const resolutionRef = useRef<string>(resolution);
  const appliedInitKeyRef = useRef<string | null>(null);

  modeRef.current = mode;
  selectedModelIdRef.current = selectedModelId;
  resolutionRef.current = resolution;

  const applyModelSelection = useCallback((target: ModelItem, adjustPrompt = false) => {
    setMode(target.unit_type);
    setSelectedModelId(target.id);
    const supported = getModelResolutions(target);
    const nextRes =
      target.default_resolution && supported.includes(target.default_resolution)
        ? target.default_resolution
        : supported[0] || (target.unit_type === 'image' ? '1024x1024' : '720p');
    setResolution(nextRes);
    if (target.unit_type === 'video') {
      setWithAudio(target.supports_audio !== false);
      if (adjustPrompt) {
        setPrompt((prev) => (IMAGE_PRESETS.includes(prev) ? VIDEO_PRESETS[0] : prev));
      }
    } else if (adjustPrompt) {
      setPrompt((prev) => (VIDEO_PRESETS.includes(prev) ? IMAGE_PRESETS[0] : prev));
    }
  }, []);

  const handleCatalogChange = useCallback(
    (diff: ModelCatalogDiff, nextModels: ModelItem[]) => {
      const currentId = selectedModelIdRef.current;
      const currentMode = modeRef.current;
      const stillExists = nextModels.find((m) => m.id === currentId);

      if (currentId && !stillExists) {
        const removedModel = diff.removed.find((m) => m.id === currentId);
        const sameModeFallback = nextModels.find((m) => m.unit_type === currentMode);
        const fallback = sameModeFallback ?? nextModels[0] ?? null;

        if (fallback) {
          applyModelSelection(fallback, fallback.unit_type !== currentMode);
          toast.warning(
            '当前模型已随上游下架，已自动切换',
            `${removedModel ? `「${removedModel.name}」` : `模型 ${currentId}`} 已下线，已为您切换至「${fallback.name}」(${fallback.id}) 并重置可用分辨率`,
          );
        } else {
          setSelectedModelId('');
          toast.warning('上游模型目录已更新', '当前暂无在售模型，请稍后刷新重试');
        }
        return;
      }

      if (stillExists) {
        const nextSupported = getModelResolutions(stillExists);
        if (nextSupported.length > 0 && !nextSupported.includes(resolutionRef.current)) {
          setResolution(
            stillExists.default_resolution &&
              nextSupported.includes(stillExists.default_resolution)
              ? stillExists.default_resolution
              : nextSupported[0],
          );
        }
        if (stillExists.unit_type === 'video' && stillExists.supports_audio === false) {
          setWithAudio(false);
        }
      }

      toast.info('模型目录已自动同步更新', diff.summary);
    },
    [applyModelSelection, toast],
  );

  const {
    models,
    loading: loadingModels,
    syncing: syncingModels,
    lastSyncedAt,
    justUpdated,
    error: modelsError,
    refresh: refreshModels,
  } = useLiveModels({
    intervalMs: 30_000,
    onCatalogChange: handleCatalogChange,
  });

  const loadJobs = useCallback(async () => {
    setLoadingJobs(true);
    try {
      const { jobs: list } = await api.getConsoleJobs({ limit: 30 });
      setJobs(list);
      setActiveJob((prev) => prev ?? (list[0] ?? null));
    } catch {
      // ignore initial history load error
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);

  useEffect(() => {
    if (modelsError && models.length === 0) {
      toast.error('获取模型列表失败', modelsError);
    }
  }, [modelsError, models.length, toast]);

  // Apply initial URL ?model= parameter (or default model) once live models are loaded
  useEffect(() => {
    if (loadingModels || models.length === 0) return;
    const initKey = initialModelParam.trim().toLowerCase() || '__default__';
    if (appliedInitKeyRef.current === initKey) return;
    appliedInitKeyRef.current = initKey;

    if (initialModelParam.trim()) {
      const matched = findModelByParam(models, initialModelParam);
      if (matched) {
        applyModelSelection(matched, true);
        return;
      }
      const hintedUnit = inferUnitTypeFromModelHint(initialModelParam);
      const fallback =
        (hintedUnit ? models.find((m) => m.unit_type === hintedUnit) : undefined) ||
        models.find((m) => m.unit_type === 'image') ||
        models[0];
      if (fallback) {
        applyModelSelection(fallback, true);
        toast.info(
          '指定模型暂未上架，已切换至在售模型',
          `「${initialModelParam.trim()}」当前未在售，已自动为您切换至 ${fallback.name} (${fallback.id})`,
        );
      }
      return;
    }

    const defaultTarget = models.find((m) => m.unit_type === 'image') || models[0];
    if (defaultTarget) {
      applyModelSelection(defaultTarget, true);
    }
  }, [loadingModels, models, initialModelParam, applyModelSelection, toast]);

  const handleManualRefreshModels = async () => {
    const res = await refreshModels();
    if (!res.ok) {
      toast.error('刷新在售模型失败', '请稍后重试');
    } else if (!res.changed) {
      toast.info('已是最新在售模型目录', `当前共 ${res.models.length} 款在售模型`);
    }
  };

  const modeModels = useMemo(
    () => models.filter((m) => m.unit_type === mode),
    [models, mode],
  );

  const selectedModel = useMemo(
    () => modeModels.find((m) => m.id === selectedModelId) ?? modeModels[0] ?? null,
    [modeModels, selectedModelId],
  );

  const supportedResolutions = useMemo(
    () => getModelResolutions(selectedModel),
    [selectedModel],
  );

  // Ensure selectedModelId & resolution always remain valid for the active modeModels
  useEffect(() => {
    if (modeModels.length === 0) return;
    const matched = modeModels.find((m) => m.id === selectedModelId);
    if (!matched) {
      const first = modeModels[0];
      setSelectedModelId(first.id);
      const supported = getModelResolutions(first);
      setResolution(
        first.default_resolution && supported.includes(first.default_resolution)
          ? first.default_resolution
          : supported[0],
      );
      if (first.unit_type === 'video') {
        setWithAudio(first.supports_audio !== false);
      }
    }
  }, [modeModels, selectedModelId]);

  useEffect(() => {
    if (supportedResolutions.length > 0 && !supportedResolutions.includes(resolution)) {
      setResolution(supportedResolutions[0]);
    }
  }, [supportedResolutions, resolution]);

  const handleModeSwitch = (nextMode: UnitType) => {
    setMode(nextMode);
    const candidates = models.filter((m) => m.unit_type === nextMode);
    const first = candidates[0];
    if (first) {
      setSelectedModelId(first.id);
      const supported = getModelResolutions(first);
      setResolution(
        first.default_resolution && supported.includes(first.default_resolution)
          ? first.default_resolution
          : supported[0],
      );
      if (nextMode === 'video') {
        setWithAudio(first.supports_audio !== false);
      }
    } else {
      setResolution(nextMode === 'image' ? '1024x1024' : '720p');
    }
    if (nextMode === 'video' && IMAGE_PRESETS.includes(prompt)) {
      setPrompt(VIDEO_PRESETS[0]);
    } else if (nextMode === 'image' && VIDEO_PRESETS.includes(prompt)) {
      setPrompt(IMAGE_PRESETS[0]);
    }
  };

  // Debounced server price estimation
  useEffect(() => {
    if (!selectedModel) return;
    const effectiveResolution = supportedResolutions.includes(resolution)
      ? resolution
      : supportedResolutions[0] ?? resolution;
    let cancelled = false;
    const t = window.setTimeout(async () => {
      setEstimating(true);
      try {
        const res = await api.estimateCost({
          model_id: selectedModel.id,
          resolution: effectiveResolution,
          n: mode === 'image' ? quantity : 1,
          duration_seconds: mode === 'video' ? durationSeconds : undefined,
          with_audio: mode === 'video' ? withAudio : undefined,
        });
        if (!cancelled) setServerEstimate(res);
      } catch {
        if (!cancelled) setServerEstimate(null);
      } finally {
        if (!cancelled) setEstimating(false);
      }
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [selectedModel, mode, resolution, supportedResolutions, quantity, durationSeconds, withAudio]);

  const activeResolution = supportedResolutions.includes(resolution)
    ? resolution
    : (supportedResolutions[0] ?? resolution);

  const selectedIsPerVideo = mode === 'video' && isPerVideoModel(selectedModel);
  const selectedUnitLabel = selectedModel
    ? getModelUnitLabel(selectedModel)
    : mode === 'image'
      ? '张'
      : '秒';

  const localEst = useMemo(() => {
    return computeModelLocalEstimate({
      model: selectedModel,
      resolution: activeResolution,
      units: mode === 'image' ? quantity : selectedIsPerVideo ? 1 : durationSeconds,
      quotaUnits: mode === 'image' ? quantity : durationSeconds,
      withAudio: mode === 'video' ? withAudio : true,
      discountBps: org?.discount_bps ?? 10000,
    });
  }, [
    selectedModel,
    activeResolution,
    mode,
    quantity,
    selectedIsPerVideo,
    durationSeconds,
    withAudio,
    org?.discount_bps,
  ]);

  const estimatedCents = serverEstimate?.estimated_cost_cents ?? localEst.totalCents;
  const requiredQuotaUnits = serverEstimate?.required_quota_units ?? localEst.standardUnits;
  const availableBalance = org?.balance_cents ?? 0;
  const availableQuota =
    mode === 'image' ? (org?.image_quota_remaining ?? 0) : (org?.video_seconds_remaining ?? 0);

  const bucketMatch = useMemo(
    () =>
      matchQuotaBucketForModel({
        buckets: org?.quota_buckets,
        modelId: selectedModel?.id ?? '',
        unitType: mode,
        requiredUnits: requiredQuotaUnits,
      }),
    [org?.quota_buckets, selectedModel?.id, mode, requiredQuotaUnits],
  );

  const hasStructuredBuckets = (org?.quota_buckets?.length ?? 0) > 0;
  const willUseQuota =
    serverEstimate?.recommended_billing_mode !== undefined
      ? serverEstimate.recommended_billing_mode === 'quota'
      : hasStructuredBuckets
        ? Boolean(bucketMatch.matchedBucket)
        : availableQuota >= requiredQuotaUnits;

  const matchedBucketName =
    serverEstimate?.matched_bucket_name ||
    bucketMatch.matchedBucket?.bucket_name ||
    null;
  const matchedBucketRemaining =
    serverEstimate?.matched_bucket_remaining ??
    bucketMatch.matchedBucket?.remaining ??
    availableQuota;

  const videoAudioPricePair = useMemo(() => {
    if (mode !== 'video' || !selectedModel) return null;
    const entry = selectedModel.pricing_matrix?.[activeResolution];
    if (isVideoResolutionPrice(entry)) {
      const savePct =
        entry.audio > 0 && entry.silent < entry.audio
          ? Math.round(((entry.audio - entry.silent) / entry.audio) * 100)
          : 0;
      return { audio: entry.audio, silent: entry.silent, savePct };
    }
    const base = getModelUnitPriceCents(selectedModel, activeResolution, true);
    return { audio: base, silent: base, savePct: 0 };
  }, [mode, selectedModel, activeResolution]);

  const insufficientBalance = !willUseQuota && availableBalance < estimatedCents;

  // Poll active video job while queued/processing
  useEffect(() => {
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }

    if (!activeJob) return;
    if (activeJob.status !== 'queued' && activeJob.status !== 'processing') return;

    const jobId = activeJob.id;
    pollTimerRef.current = window.setInterval(async () => {
      try {
        const latest = await api.getConsoleJob(jobId);
        setActiveJob(latest);
        setJobs((prev) => prev.map((j) => (j.id === latest.id ? latest : j)));
        if (latest.status === 'succeeded' || latest.status === 'failed') {
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          await refreshAuth();
          if (latest.status === 'succeeded') {
            const refunded = latest.refunded_cents ?? 0;
            toast.success(
              '视频渲染与积分结算完成',
              refunded > 0
                ? `消耗 ${formatCredits(latest.actual_cost_cents ?? latest.estimated_cost_cents)}，已自动退还差额 ${formatCredits(refunded)}`
                : `消耗 ${formatCredits(latest.actual_cost_cents ?? latest.estimated_cost_cents)}`,
            );
          } else {
            toast.error('视频生成任务失败', latest.error_message || '预冻积分已全额退还至可用积分');
          }
        }
      } catch {
        // transient poll error ignored
      }
    }, 1000);

    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [activeJob?.id, activeJob?.status, refreshAuth, toast]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedModel) return;
    const trimmedPrompt = prompt.trim();
    const trimmedNegativePrompt = negativePrompt.trim();
    if (!trimmedPrompt) {
      toast.warning('请输入正向提示词');
      return;
    }
    if (trimmedPrompt.length > MAX_PROMPT_LENGTH) {
      toast.warning(
        '正向提示词超出长度上限',
        `当前最高支持 ${MAX_PROMPT_LENGTH.toLocaleString('zh-CN')} 字，请精简后再提交`,
      );
      return;
    }
    if (trimmedNegativePrompt.length > MAX_NEGATIVE_PROMPT_LENGTH) {
      toast.warning(
        '负向提示词超出长度上限',
        `负向提示词最高支持 ${MAX_NEGATIVE_PROMPT_LENGTH.toLocaleString('zh-CN')} 字`,
      );
      return;
    }
    if (insufficientBalance) {
      toast.error('账户可用积分不足', `本次预估需 ${formatCredits(estimatedCents)}，请先前往兑换码中心补充积分`);
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'image') {
        const res = await api.generatePlaygroundImage({
          model_id: selectedModel.id,
          prompt: trimmedPrompt,
          negative_prompt: trimmedNegativePrompt || undefined,
          resolution: activeResolution,
          n: quantity,
          style,
        });
        updateOrgBalances(res.balance_cents, res.frozen_cents, {
          image_quota_remaining: res.image_quota_remaining,
          quota_buckets: res.quota_buckets,
        });
        if (!res.quota_buckets) {
          void refreshAuth();
        }
        setActiveJob(res.job);
        setJobs((prev) => [res.job, ...prev.filter((j) => j.id !== res.job.id)]);
        const isQuota = (res.billing_mode || res.job.billing_mode) === 'quota';
        toast.success(
          `成功生成 ${res.job.actual_quantity ?? quantity} 张高清图像`,
          isQuota
            ? `已优先抵扣 ${res.job.quota_units_used ?? requiredQuotaUnits} 张图片资源包额度，消耗 0 积分`
            : `消耗 ${formatCredits(res.job.actual_cost_cents ?? res.job.estimated_cost_cents)}`,
        );
      } else {
        const res = await api.generatePlaygroundVideo({
          model_id: selectedModel.id,
          prompt: trimmedPrompt,
          negative_prompt: trimmedNegativePrompt || undefined,
          resolution: activeResolution,
          duration_seconds: durationSeconds,
          with_audio: selectedModel.supports_audio === false ? false : withAudio,
          fps,
          style,
        });
        updateOrgBalances(res.balance_cents, res.frozen_cents, {
          video_seconds_remaining: res.video_seconds_remaining,
          video_seconds_frozen: res.video_seconds_frozen,
          quota_buckets: res.quota_buckets,
        });
        if (!res.quota_buckets) {
          void refreshAuth();
        }
        setActiveJob(res.job);
        setJobs((prev) => [res.job, ...prev.filter((j) => j.id !== res.job.id)]);
        const isQuota = (res.billing_mode || res.job.billing_mode) === 'quota';
        toast.info(
          isQuota ? '视频任务已提交并锁定定向资源包时长' : '视频渲染任务已提交并锁定预估积分',
          isQuota
            ? `已锁定 ${res.job.quota_units_frozen ?? requiredQuotaUnits} 秒视频额度，正在轮询渲染进度...`
            : `已锁定 ${formatCredits(res.job.frozen_cents || res.job.estimated_cost_cents)}，正在实时轮询渲染进度...`,
        );
      }
    } catch (err) {
      if (err instanceof ApiError) {
        toast.error('提交推理任务失败', err.message);
      } else {
        toast.error('提交失败，请检查网络连接');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const filteredHistory = useMemo(() => {
    if (historyFilter === 'all') return jobs;
    return jobs.filter((j) => j.unit_type === historyFilter);
  }, [jobs, historyFilter]);

  const activeOutputs = useMemo(() => {
    if (!activeJob) return [];
    if (Array.isArray(activeJob.outputs) && activeJob.outputs.length > 0) {
      return activeJob.outputs;
    }
    if (activeJob.video_url) {
      return [{ url: activeJob.video_url, filename: 'video_output', mime_type: 'video/mp4' }];
    }
    return [];
  }, [activeJob]);

  const liveApiOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://your-domain.example.com';

  const liveApiEndpoint =
    mode === 'video' ? '/api/v1/videos/generations' : '/api/v1/images/generations';

  const liveApiPayload = useMemo(() => {
    if (!selectedModel) return '';
    const payloadObj =
      mode === 'video'
        ? {
            model: selectedModel.id,
            prompt: prompt.trim() || VIDEO_PRESETS[0],
            resolution: activeResolution,
            duration_seconds: durationSeconds,
            with_audio: selectedModel.supports_audio === false ? false : withAudio,
            fps,
          }
        : {
            model: selectedModel.id,
            prompt: prompt.trim() || IMAGE_PRESETS[0],
            resolution: activeResolution,
            n: quantity,
          };
    return JSON.stringify(payloadObj, null, 2);
  }, [selectedModel, mode, prompt, activeResolution, durationSeconds, withAudio, fps, quantity]);

  const liveApiCurl = useMemo(() => {
    if (!selectedModel) return '';
    return `curl -X POST "${liveApiOrigin}${liveApiEndpoint}" \\\n  -H "Authorization: Bearer pf_live_your_api_key" \\\n  -H "Idempotency-Key: req_${mode}_${Date.now()}" \\\n  -H "Content-Type: application/json" \\\n  -d '${liveApiPayload}'`;
  }, [selectedModel, liveApiOrigin, liveApiEndpoint, mode, liveApiPayload]);

  return (
    <ConsoleLayout>
      <div className="space-y-6">
        {/* Top Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#0B1220]">
              模型广场与在线体验室 Playground
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 mt-1">
              实时积分结算与媒体资产生成测试台，实时呈现服务端积分估算、视频按秒结算与高清渲染成片
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 self-start">
            {mode === 'image' && (
              <Link
                to="/console/batch"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#C7D2FE] bg-[#EEF2FF] px-3.5 py-2 text-xs font-bold text-[#1D4ED8] hover:bg-[#E0E7FF] hover:border-[#2563EB]/40 transition-all shadow-soft"
              >
                <Layers className="h-3.5 w-3.5 shrink-0" />
                <span>一次生成几十上百张？去批量并发工厂</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              </Link>
            )}
            <div className="inline-flex rounded-full border border-slate-900/[0.08] bg-[#F1F4F8] p-1">
              <button
                type="button"
                onClick={() => handleModeSwitch('image')}
                className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs sm:text-sm font-semibold transition-all ${
                  mode === 'image'
                    ? 'bg-[#0B1220] text-white shadow-soft'
                    : 'text-slate-600 hover:text-[#0B1220]'
                }`}
              >
                <ImageIcon className="h-4 w-4" />
                图像生成（按张计积分）
              </button>
              <button
                type="button"
                onClick={() => handleModeSwitch('video')}
                className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs sm:text-sm font-semibold transition-all ${
                  mode === 'video'
                    ? 'bg-[#2563EB] text-white shadow-blue-glow'
                    : 'text-slate-600 hover:text-[#0B1220]'
                }`}
              >
                <Film className="h-4 w-4" />
                视频生成（按条 / 按秒计积分）
              </button>
            </div>
          </div>
        </div>

        {/* Main Studio Grid */}
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          {/* Left Controls */}
          <form onSubmit={handleGenerate} className="xl:col-span-5 pf-panel p-5 sm:p-6 space-y-5 flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 pb-3.5">
              <div className="flex items-center gap-2 text-sm font-bold text-[#0B1220]">
                <Sliders className="h-4 w-4 text-[#2563EB]" />
                <span>推理参数配置</span>
              </div>
              <div className="flex items-center gap-2">
                {selectedModel && (
                  <button
                    type="button"
                    onClick={() => setShowApiSnippet((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-all ${
                      showApiSnippet
                        ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8]'
                        : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:border-[#2563EB]/40 hover:text-[#1D4ED8]'
                    }`}
                  >
                    <Code2 className="h-3 w-3" />
                    本模型 API 调用参数
                  </button>
                )}
                <Badge tone={mode === 'image' ? 'blue' : 'cyan'}>
                  {mode === 'image'
                    ? '同步即时出图'
                    : selectedIsPerVideo
                      ? '异步渲染 · 按条计积分'
                      : '异步渲染 · 按秒结算'}
                </Badge>
              </div>
            </div>

            {showApiSnippet && selectedModel && (
              <div className="rounded-2xl border border-slate-800 bg-[#0F172A] overflow-hidden text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3.5 py-2 text-[11px]">
                  <span className="inline-flex items-center gap-1.5 font-mono text-sky-300 font-semibold">
                    <Terminal className="h-3.5 w-3.5" />
                    POST {liveApiEndpoint} · model={selectedModel.id}
                  </span>
                  <div className="flex items-center gap-2">
                    <CopyButton text={liveApiCurl} label="复制 cURL" size="xs" variant="dark" />
                    <Link
                      to={`/docs?model=${encodeURIComponent(selectedModel.id)}`}
                      className="text-sky-300 hover:underline font-medium"
                    >
                      多语言文档 →
                    </Link>
                  </div>
                </div>
                <pre className="overflow-x-auto p-3.5 font-mono text-[11px] leading-5 text-slate-200 max-h-48">
                  <code>{liveApiCurl}</code>
                </pre>
              </div>
            )}

            {/* Model selection */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="pf-label mb-0">
                    选择{mode === 'image' ? '生图' : '视频'}模型 ({modeModels.length} 款在售)
                  </label>
                  <button
                    type="button"
                    onClick={() => void handleManualRefreshModels()}
                    disabled={syncingModels}
                    title={
                      lastSyncedAt
                        ? `最近同步：${formatSyncTimeLabel(lastSyncedAt)}（前台每 30 秒自动同步）`
                        : '点击立即同步最新在售模型'
                    }
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold transition-all disabled:opacity-60 ${
                      justUpdated
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                        : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8]'
                    }`}
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    <span>{justUpdated ? '已同步更新' : '实时同步中'}</span>
                    <RefreshCw
                      className={`h-2.5 w-2.5 text-[#2563EB] ${syncingModels ? 'animate-spin' : ''}`}
                    />
                    <span>刷新</span>
                  </button>
                </div>
                {selectedModel && (
                  <Link
                    to={`/docs?model=${encodeURIComponent(selectedModel.id)}`}
                    className="text-[11px] font-semibold text-[#2563EB] hover:underline"
                  >
                    查看 {selectedModel.id} API 文档 →
                  </Link>
                )}
              </div>
              {loadingModels ? (
                <Skeleton className="h-24 w-full" />
              ) : modeModels.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-[#F8F9FB] p-4 text-center space-y-2">
                  <div className="text-xs font-semibold text-slate-700">
                    当前暂无在售{mode === 'image' ? '生图' : '视频'}模型
                  </div>
                  <p className="text-[11px] text-slate-500">
                    上游渠道新增或恢复模型后将自动同步展示，您也可点击立即刷新检查最新目录。
                  </p>
                  <div className="flex items-center justify-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleManualRefreshModels()}
                      disabled={syncingModels}
                      className="pf-btn-secondary py-1.5 px-3 text-xs"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${syncingModels ? 'animate-spin' : ''}`} />
                      刷新模型列表
                    </button>
                    <button
                      type="button"
                      onClick={() => handleModeSwitch(mode === 'image' ? 'video' : 'image')}
                      className="pf-btn-ghost py-1.5 px-3 text-xs"
                    >
                      切换至{mode === 'image' ? '视频' : '生图'}模式
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2 max-h-[290px] overflow-y-auto pr-0.5">
                  {modeModels.map((m) => {
                    const active = selectedModel?.id === m.id;
                    const resList = getModelResolutions(m);
                    const unitLabel = getModelUnitLabel(m);
                    const previewRes =
                      resList[0] || (m.unit_type === 'video' ? '720p' : '1024x1024');
                    const baseCredits =
                      m.unit_type === 'video'
                        ? getModelUnitPriceCents(m, previewRes, false)
                        : m.price_per_unit_cents;
                    const hasVariableCredits =
                      resList.length > 1 &&
                      resList.some(
                        (r) =>
                          getModelUnitPriceCents(m, r, true) !== baseCredits ||
                          getModelUnitPriceCents(m, r, false) !== baseCredits,
                      );
                    const modelPriceSummary = `${formatUnitCredits(
                      baseCredits,
                      m.unit_type,
                      unitLabel,
                    )}${hasVariableCredits ? ' 起' : ''}`;
                    const modelBucketInfo = matchQuotaBucketForModel({
                      buckets: org?.quota_buckets,
                      modelId: m.id,
                      unitType: m.unit_type,
                      requiredUnits: 1,
                    });
                    const selectThisModel = () => {
                      setSelectedModelId(m.id);
                      const nextSupported = getModelResolutions(m);
                      setResolution(
                        m.default_resolution && nextSupported.includes(m.default_resolution)
                          ? m.default_resolution
                          : nextSupported[0],
                      );
                      if (m.unit_type === 'video') {
                        setWithAudio(m.supports_audio !== false);
                      }
                    };
                    return (
                      <div
                        key={m.id}
                        role="button"
                        tabIndex={0}
                        onClick={selectThisModel}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter' || ev.key === ' ') {
                            ev.preventDefault();
                            selectThisModel();
                          }
                        }}
                        className={`w-full text-left rounded-2xl border px-3.5 py-2.5 transition-all cursor-pointer ${
                          active
                            ? 'border-[#2563EB] bg-[#EEF2FF]/70 ring-1 ring-[#2563EB]/20 shadow-soft'
                            : 'border-slate-200 bg-[#F8F9FB] hover:border-slate-300 hover:bg-white'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            <span className="text-sm font-bold text-[#0B1220] truncate">
                              {m.name}
                            </span>
                            {modelBucketInfo.matchedBucket && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 shrink-0">
                                已购套餐可抵扣 · 剩 {modelBucketInfo.matchedBucket.remaining}
                                {m.unit_type === 'image' ? '张' : '秒'}
                              </span>
                            )}
                          </div>
                          <span className="pf-num text-xs font-bold text-[#1D4ED8] shrink-0">
                            {modelPriceSummary}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                          <div
                            className="inline-flex items-center gap-1.5 min-w-0"
                            onClick={(ev) => ev.stopPropagation()}
                          >
                            <code className="font-mono font-semibold text-[#1D4ED8] bg-white/90 border border-slate-200/80 rounded px-1.5 py-0.5 truncate">
                              {m.id}
                            </code>
                            <CopyButton text={m.id} label="复制" size="xs" />
                          </div>
                          <span className="truncate shrink-0">
                            {resList.join(' / ')}
                            {m.badge ? ` · ${m.badge}` : ''}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Prompt */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="pf-label mb-0" htmlFor="pg_prompt">
                  正向提示词 (Prompt)
                </label>
                <div className="flex items-center gap-1.5">
                  {(mode === 'image' ? IMAGE_PRESETS : VIDEO_PRESETS).map((preset, idx) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setPrompt(preset)}
                      className="rounded-full border border-slate-200 bg-[#F8F9FB] px-2.5 py-0.5 text-[11px] font-medium text-slate-600 hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] transition-colors"
                    >
                      示例 {idx + 1}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                id="pg_prompt"
                rows={4}
                required
                maxLength={MAX_PROMPT_LENGTH}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="描述画面主体、构图、材质、光影与镜头语言，支持直接粘贴完整多镜头影视分镜剧本..."
                className="pf-input resize-y min-h-[96px] leading-relaxed"
              />
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-400">支持长篇影视分镜脚本与多镜头描述</span>
                <span
                  className={`pf-num ${
                    prompt.length >= MAX_PROMPT_LENGTH
                      ? 'text-rose-600 font-semibold'
                      : prompt.length > 28_000
                        ? 'text-amber-600 font-medium'
                        : 'text-slate-400'
                  }`}
                >
                  {prompt.length.toLocaleString('zh-CN')} / {MAX_PROMPT_LENGTH.toLocaleString('zh-CN')} 字
                </span>
              </div>
            </div>

            {/* Negative Prompt */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="pf-label mb-0" htmlFor="pg_neg">
                  负向提示词 (可选)
                </label>
                <span
                  className={`pf-num text-[11px] ${
                    negativePrompt.length >= MAX_NEGATIVE_PROMPT_LENGTH
                      ? 'text-rose-600 font-semibold'
                      : 'text-slate-400'
                  }`}
                >
                  {negativePrompt.length.toLocaleString('zh-CN')} /{' '}
                  {MAX_NEGATIVE_PROMPT_LENGTH.toLocaleString('zh-CN')} 字
                </span>
              </div>
              <input
                id="pg_neg"
                type="text"
                maxLength={MAX_NEGATIVE_PROMPT_LENGTH}
                value={negativePrompt}
                onChange={(e) => setNegativePrompt(e.target.value)}
                placeholder="需要排除的元素或瑕疵..."
                className="pf-input"
              />
            </div>

            {/* Resolution */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="pf-label mb-0">分辨率档位（按档计积分）</label>
                {mode === 'video' &&
                  !supportedResolutions.includes('4K') &&
                  supportedResolutions.length > 0 && (
                    <span className="text-[11px] font-medium text-slate-500">
                      当前模型最高支持 {supportedResolutions[supportedResolutions.length - 1]}
                    </span>
                  )}
              </div>
              <div
                className={`grid gap-2 ${
                  supportedResolutions.length <= 2 ? 'grid-cols-2' : 'grid-cols-3'
                }`}
              >
                {supportedResolutions.map((res) => {
                  const unitPrice = getModelUnitPriceCents(
                    selectedModel,
                    res,
                    mode === 'video' ? withAudio : true,
                  );
                  const quotaMult = getModelQuotaMultiplier(selectedModel, res);
                  return (
                    <button
                      key={res}
                      type="button"
                      onClick={() => setResolution(res)}
                      className={`rounded-xl border px-2 py-2 text-center transition-all ${
                        activeResolution === res
                          ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                          : 'border-slate-200 bg-[#F8F9FB] text-slate-700 hover:border-slate-300 hover:bg-white'
                      }`}
                    >
                      <div className="pf-num text-xs font-bold">{res}</div>
                      <div className="pf-num text-[11px] font-semibold mt-0.5">
                        {formatCredits(unitPrice)}/{selectedUnitLabel}
                      </div>
                      <div className="pf-num text-[10px] opacity-70">额度折算 ×{quotaMult}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Mode-specific quantity / duration + style/fps */}
            {mode === 'image' ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="pf-label mb-0">生成张数</label>
                    <span className="pf-num text-sm font-bold text-[#2563EB]">{quantity} 张</span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={8}
                    step={1}
                    value={quantity}
                    onChange={(e) => setQuantity(Number(e.target.value))}
                    className="w-full accent-[#2563EB] cursor-pointer"
                  />
                  <div className="flex justify-between text-[11px] pf-num text-slate-400">
                    <span>1 张</span>
                    <span>8 张</span>
                  </div>
                </div>
                <div>
                  <label className="pf-label" htmlFor="pg_style_img">
                    视觉风格预设
                  </label>
                  <select
                    id="pg_style_img"
                    value={style}
                    onChange={(e) => setStyle(e.target.value)}
                    className="pf-select"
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
              <div className="space-y-4">
                {/* Native Audio Toggle for Veo 3.1 Video Models */}
                {selectedModel?.supports_audio !== false && videoAudioPricePair && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="pf-label mb-0">原生音频轨配置</label>
                      {videoAudioPricePair.savePct > 0 && (
                        <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                          纯画面无声立省 {videoAudioPricePair.savePct}%
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setWithAudio(true)}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-all ${
                          withAudio
                            ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                            : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Volume2 className="h-3.5 w-3.5 shrink-0" />
                          <span className="text-xs font-bold truncate">含原生音频</span>
                        </div>
                        <span className="pf-num text-[11px] font-bold shrink-0">
                          {formatCredits(videoAudioPricePair.audio)}/{selectedUnitLabel}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setWithAudio(false)}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-all ${
                          !withAudio
                            ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                            : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <VolumeX className="h-3.5 w-3.5 shrink-0" />
                          <span className="text-xs font-bold truncate">纯画面无声</span>
                        </div>
                        <span className="pf-num text-[11px] font-bold shrink-0">
                          {formatCredits(videoAudioPricePair.silent)}/{selectedUnitLabel}
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="pf-label mb-0">
                      {selectedIsPerVideo ? '视频时长（按条固定计积分）' : '视频时长（按秒计积分）'}
                    </label>
                    <span className="pf-num text-sm font-bold text-[#2563EB]">{durationSeconds} 秒</span>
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
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="pf-label" htmlFor="pg_fps">
                      帧率 (FPS)
                    </label>
                    <select
                      id="pg_fps"
                      value={fps}
                      onChange={(e) => setFps(Number(e.target.value))}
                      className="pf-select pf-num"
                    >
                      {[8, 16, 24, 30].map((v) => (
                        <option key={v} value={v}>
                          {v} FPS
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="pf-label" htmlFor="pg_style_vid">
                      镜头风格
                    </label>
                    <select
                      id="pg_style_vid"
                      value={style}
                      onChange={(e) => setStyle(e.target.value)}
                      className="pf-select"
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

            {/* Real-time Dual-Track Cost Comparison Box */}
            <div
              className={`mt-auto rounded-2xl border p-4 space-y-2.5 ${
                insufficientBalance
                  ? 'border-rose-200 bg-rose-50/90'
                  : willUseQuota
                    ? 'border-emerald-200 bg-emerald-50/85'
                    : 'border-[#C7D2FE] bg-[#EEF2FF]/70'
              }`}
            >
              <div className="flex items-center justify-between text-xs gap-2">
                <span className="text-[#0B1220] font-semibold">
                  {willUseQuota
                    ? mode === 'image'
                      ? '定向图片资源包优先抵扣'
                      : '定向视频时长包优先抵扣'
                    : mode === 'image'
                      ? '通用积分预估消耗'
                      : '通用积分预估锁定'}
                </span>
                <span className="text-[11px] text-slate-500">
                  {estimating ? '校验积分中...' : serverEstimate ? '服务端精准测算' : '本地测算'}
                </span>
              </div>

              {willUseQuota ? (
                <div className="space-y-1.5">
                  {matchedBucketName && (
                    <div className="inline-flex items-center gap-1.5 rounded-full bg-white border border-emerald-200 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                      <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                      适用定向包：{matchedBucketName}
                    </div>
                  )}
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="pf-num text-lg sm:text-xl font-extrabold text-emerald-700">
                      抵扣 {requiredQuotaUnits} {mode === 'image' ? '张标准额度' : '秒标准额度'}
                    </span>
                    <span className="pf-num text-xs font-semibold text-emerald-800">积分扣除 0 积分</span>
                  </div>
                  <div className="text-[11px] text-slate-600 flex items-center justify-between gap-2">
                    <span>
                      该定向包剩余：
                      <strong className="pf-num text-[#0B1220]">
                        {matchedBucketRemaining.toLocaleString('zh-CN')} {mode === 'image' ? '张' : '秒'}
                      </strong>
                    </span>
                    <span className="pf-num text-slate-400">标准消耗 {formatCredits(estimatedCents)}</span>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-baseline justify-between">
                    <span
                      className={`pf-num text-2xl font-extrabold ${
                        insufficientBalance ? 'text-rose-700' : 'text-[#0B1220]'
                      }`}
                    >
                      {formatCredits(estimatedCents)}
                    </span>
                    <div className="text-right text-xs space-y-0.5">
                      <div className="text-slate-600 inline-flex items-center gap-1">
                        <Wallet className="h-3 w-3 text-[#2563EB]" />
                        可用积分：
                        <span className="pf-num font-bold text-[#0B1220]">
                          {formatCredits(availableBalance)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 pf-num">
                        {mode === 'video' ? (withAudio ? '含原生音频' : '纯画面无声') : `${activeResolution} 精算`}
                      </div>
                    </div>
                  </div>

                  {bucketMatch.partialBucket ? (
                    <div className="flex items-start gap-2 rounded-xl bg-white/90 border border-amber-200 px-3 py-2 text-[11px] text-amber-800 leading-relaxed">
                      <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-600" />
                      <span>
                        已购适用定向包「{bucketMatch.partialBucket.bucket_name}」仅剩{' '}
                        <strong className="pf-num">
                          {bucketMatch.partialBucket.remaining} {mode === 'image' ? '张' : '秒'}
                        </strong>
                        ，不足本次所需{' '}
                        <strong className="pf-num">
                          {requiredQuotaUnits} {mode === 'image' ? '张' : '秒'}
                        </strong>
                        ，将自动改由通用积分结算 {formatCredits(estimatedCents)}。
                      </span>
                    </div>
                  ) : bucketMatch.hasOtherUnitBuckets ? (
                    <div className="flex items-start gap-2 rounded-xl bg-white/90 border border-amber-200 px-3 py-2 text-[11px] text-amber-900 leading-relaxed">
                      <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-600" />
                      <span>
                        当前已购定向包（
                        {bucketMatch.otherUnitBuckets.map((b) => b.bucket_name).join('、')}
                        ）不适用于本模型，本次将按通用积分结算{' '}
                        <strong className="pf-num">{formatCredits(estimatedCents)}</strong>。
                      </span>
                    </div>
                  ) : null}
                </div>
              )}

              {insufficientBalance && (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-white border border-rose-200 px-3 py-2 text-xs text-rose-700">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    额度包与可用积分均不足
                  </span>
                  <Link to="/console/billing" className="underline font-bold shrink-0">
                    兑换积分 / 套餐包
                  </Link>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting || !selectedModel || insufficientBalance}
                className={`w-full py-2.5 ${mode === 'image' ? 'pf-btn-primary' : 'pf-btn-blue'}`}
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在提交并扣除积分...
                  </>
                ) : mode === 'image' ? (
                  <>
                    <Sparkles className="h-4 w-4" />
                    {willUseQuota
                      ? `立即生成 ${quantity} 张 · 抵扣 ${requiredQuotaUnits} 张额度`
                      : `立即生成 ${quantity} 张图像 · ${formatCredits(estimatedCents)}`}
                  </>
                ) : (
                  <>
                    <Film className="h-4 w-4" />
                    {willUseQuota
                      ? `提交 ${durationSeconds} 秒视频 · 抵扣 ${requiredQuotaUnits} 秒额度`
                      : `提交 ${durationSeconds} 秒视频任务 · 预锁 ${formatCredits(estimatedCents)}`}
                  </>
                )}
              </button>
            </div>
          </form>

          {/* Right Output Studio Canvas */}
          <div className="xl:col-span-7 pf-panel p-5 sm:p-6 flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 pb-4 mb-5">
              <div>
                <h2 className="text-base font-bold text-[#0B1220]">实时渲染结果与结算画布</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {activeJob
                    ? `任务 ID：${activeJob.id} · ${activeJob.model_name || activeJob.model_id}`
                    : '提交任务或点击下方历史任务即可在此预览高清成片'}
                </p>
              </div>
              {activeJob && (
                <Badge tone={getJobStatusMeta(activeJob.status).tone}>
                  {getJobStatusMeta(activeJob.status).label}
                </Badge>
              )}
            </div>

            {!activeJob ? (
              <div className="flex-1 flex items-center justify-center py-12">
                <EmptyState
                  icon={<Sparkles className="h-6 w-6 text-[#2563EB]" />}
                  title="等待执行推理任务"
                  description="在左侧选择图像或视频模型，输入提示词并点击生成，系统将实时输出受控签名高清资产与精确积分明细。"
                />
              </div>
            ) : (
              <div className="space-y-5 flex-1 flex flex-col">
                {/* Progress bar for video processing */}
                {(activeJob.status === 'queued' || activeJob.status === 'processing') && (
                  <div className="rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/75 p-4 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="inline-flex items-center gap-2 font-semibold text-[#1D4ED8]">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        视频推理集群渲染中，正在自动轮询状态...
                      </span>
                      <span className="pf-num font-bold text-[#0B1220]">
                        {activeJob.progress ?? 35}%
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-blue-100">
                      <div
                        className="h-full rounded-full bg-[#2563EB] transition-all duration-500"
                        style={{ width: `${Math.max(12, Math.min(100, activeJob.progress ?? 35))}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-slate-600">
                      已锁定预估积分{' '}
                      <span className="pf-num font-semibold text-[#0B1220]">
                        {formatCredits(activeJob.frozen_cents || activeJob.estimated_cost_cents)}
                      </span>
                      ，成片完成后将按实际规格精确结算并退还差额。
                    </p>
                  </div>
                )}

                {activeJob.status === 'failed' && (
                  <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs text-rose-700 space-y-1">
                    <div className="font-bold">任务执行失败</div>
                    <p>{activeJob.error_message || '上游推理异常，锁定积分已全额退还至您的账户。'}</p>
                  </div>
                )}

                {/* Media Gallery */}
                {activeOutputs.length > 0 && (
                  <div
                    className={`grid gap-4 ${
                      activeJob.unit_type === 'video' || activeOutputs.length === 1
                        ? 'grid-cols-1'
                        : 'grid-cols-1 sm:grid-cols-2'
                    }`}
                  >
                    {activeOutputs.map((asset, idx) => {
                      const playable = isPlayableVideoAsset(asset.url, asset.mime_type);
                      return (
                        <div
                          key={`${asset.url}_${idx}`}
                          className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-soft flex flex-col"
                        >
                          <div className="relative bg-[#F1F4F8] flex items-center justify-center min-h-[240px]">
                            {playable ? (
                              <video
                                controls
                                loop
                                playsInline
                                poster={activeJob.poster_url || undefined}
                                src={asset.url}
                                className="max-h-[420px] w-full object-contain bg-slate-950"
                              />
                            ) : (
                              <img
                                src={asset.url}
                                alt={`${activeJob.prompt} #${idx + 1}`}
                                decoding="async"
                                className="max-h-[420px] w-full object-contain"
                              />
                            )}
                          </div>
                          <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-white px-3.5 py-2.5 text-xs">
                            <span className="truncate font-mono text-slate-500">
                              {asset.filename || `output_${idx + 1}`}
                              {asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : ''}
                            </span>
                            <div className="flex items-center gap-2 shrink-0">
                              <a
                                href={asset.url}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 font-medium text-slate-600 hover:text-[#2563EB]"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                                原图
                              </a>
                              <a
                                href={asset.url}
                                download={asset.filename || `prismforge_${activeJob.id}_${idx + 1}`}
                                className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-[#F8F9FB] px-3 py-1 font-semibold text-[#0B1220] hover:border-[#2563EB]/40 hover:bg-[#EEF2FF] hover:text-[#1D4ED8] transition-colors"
                              >
                                <Download className="h-3.5 w-3.5 text-[#2563EB]" />
                                下载
                              </a>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Settlement Billing Breakdown Card */}
                <div className="mt-auto rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-[#0B1220] inline-flex items-center gap-1.5">
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                        本次任务积分与规格详情
                      </span>
                      <Badge tone={activeJob.billing_mode === 'quota' ? 'emerald' : 'blue'}>
                        {activeJob.billing_mode === 'quota' ? '资源包额度抵扣' : '通用积分结算'}
                      </Badge>
                    </div>
                    <span className="pf-num text-slate-400">{formatDateTime(activeJob.created_at)}</span>
                  </div>

                  <p className="text-xs text-slate-600 leading-relaxed bg-white rounded-xl px-3.5 py-2.5 border border-slate-200/70">
                    {activeJob.prompt}
                  </p>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div className="rounded-xl border border-slate-200/70 bg-white p-2.5">
                      <div className="text-slate-500">规格 / 分辨率</div>
                      <div className="pf-num mt-1 font-bold text-[#0B1220]">
                        {activeJob.resolution}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200/70 bg-white p-2.5">
                      <div className="text-slate-500">
                        {activeJob.unit_type === 'image' ? '结算张数' : '请求 / 实际秒数'}
                      </div>
                      <div className="pf-num mt-1 font-bold text-[#0B1220]">
                        {activeJob.unit_type === 'image'
                          ? `${activeJob.actual_quantity ?? activeJob.requested_quantity} 张`
                          : `${activeJob.requested_quantity}s / ${activeJob.actual_quantity ?? '—'}s`}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200/70 bg-white p-2.5">
                      <div className="text-slate-500">最终消耗明细</div>
                      <div className="pf-num mt-1 font-bold text-[#2563EB]">
                        {activeJob.billing_mode === 'quota'
                          ? `${activeJob.quota_units_used ?? activeJob.quota_units_frozen ?? activeJob.actual_quantity ?? activeJob.requested_quantity} ${
                              activeJob.unit_type === 'image' ? '张额度' : '秒额度'
                            }`
                          : formatCredits(activeJob.actual_cost_cents ?? activeJob.estimated_cost_cents)}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200/70 bg-white p-2.5">
                      <div className="text-slate-500">差额退还 / 锁定</div>
                      <div className="pf-num mt-1 font-bold text-emerald-700">
                        {activeJob.billing_mode === 'quota'
                          ? (activeJob.quota_units_refunded ?? 0) > 0
                            ? `退还 ${activeJob.quota_units_refunded} ${activeJob.unit_type === 'image' ? '张' : '秒'}`
                            : '0 积分'
                          : (activeJob.refunded_cents ?? 0) > 0
                            ? `已退 ${formatCredits(activeJob.refunded_cents)}`
                            : activeJob.frozen_cents > 0
                              ? `锁定 ${formatCredits(activeJob.frozen_cents)}`
                              : '0 积分'}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* History List */}
        <div className="pf-panel overflow-hidden">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-slate-400" />
              <h2 className="text-base font-bold text-[#0B1220]">历史生成记录</h2>
              <span className="pf-num text-xs text-slate-400">({filteredHistory.length})</span>
            </div>
            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-[#F1F4F8] p-0.5 text-xs">
                {(
                  [
                    { id: 'all', label: '全部' },
                    { id: 'image', label: '图像' },
                    { id: 'video', label: '视频' },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setHistoryFilter(t.id)}
                    className={`rounded-lg px-2.5 py-1 transition-all font-medium ${
                      historyFilter === t.id
                        ? 'bg-white text-[#0B1220] shadow-soft font-semibold'
                        : 'text-slate-500 hover:text-[#0B1220]'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void loadJobs()}
                className="pf-btn-secondary py-1.5 px-3 text-xs"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingJobs ? 'animate-spin' : ''}`} />
                刷新
              </button>
            </div>
          </div>

          {loadingJobs ? (
            <div className="p-5 space-y-2.5">
              <Skeleton className="h-11 w-full" />
              <Skeleton className="h-11 w-full" />
            </div>
          ) : filteredHistory.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">暂无匹配的历史生成任务</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                  <tr>
                    <th className="px-5 py-3 font-semibold">类型 / 模型</th>
                    <th className="px-4 py-3 font-semibold">提示词</th>
                    <th className="px-4 py-3 font-semibold">规格用量</th>
                    <th className="px-4 py-3 font-semibold">积分消耗</th>
                    <th className="px-4 py-3 font-semibold">状态</th>
                    <th className="px-5 py-3 font-semibold text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredHistory.map((job) => {
                    const selected = activeJob?.id === job.id;
                    const st = getJobStatusMeta(job.status);
                    const isImg = job.unit_type === 'image';
                    const firstOutput =
                      Array.isArray(job.outputs) && job.outputs.length > 0
                        ? job.outputs[0]
                        : null;
                    const previewThumb = isImg
                      ? firstOutput?.thumbUrl || firstOutput?.thumb_url || firstOutput?.url || ''
                      : job.poster_url || '';
                    const previewFallback = isImg ? firstOutput?.url || '' : job.poster_url || '';
                    return (
                      <tr
                        key={job.id}
                        onClick={() => setActiveJob(job)}
                        className={`cursor-pointer transition-colors ${
                          selected ? 'bg-[#EEF2FF]/75' : 'hover:bg-[#F8F9FB]'
                        }`}
                      >
                        <td className="px-5 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-2.5">
                            {previewThumb ? (
                              <img
                                src={previewThumb}
                                alt={job.prompt}
                                loading="lazy"
                                decoding="async"
                                onError={(ev) => {
                                  const img = ev.currentTarget;
                                  if (previewFallback && img.src !== previewFallback) {
                                    img.src = previewFallback;
                                  }
                                }}
                                className="h-9 w-9 rounded-lg border border-slate-200/90 bg-[#F1F4F8] object-cover shrink-0"
                              />
                            ) : (
                              <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200/80 bg-[#F8F9FB] text-slate-400 shrink-0">
                                {isImg ? (
                                  <ImageIcon className="h-4 w-4" />
                                ) : (
                                  <Film className="h-4 w-4" />
                                )}
                              </span>
                            )}
                            <Badge tone={isImg ? 'blue' : 'cyan'}>{isImg ? '图像' : '视频'}</Badge>
                            <span className="font-mono font-medium text-[#0B1220]">{job.model_id}</span>
                          </div>
                        </td>
                        <td className="px-4 py-3 max-w-[260px]">
                          <p className="truncate text-slate-600">{job.prompt}</p>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap pf-num text-slate-600">
                          {job.resolution} · {job.actual_quantity ?? job.requested_quantity}{' '}
                          {isImg ? '张' : '秒'}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap pf-num font-bold text-[#0B1220]">
                          {formatCredits(job.actual_cost_cents ?? job.estimated_cost_cents)}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <Badge tone={st.tone}>{st.label}</Badge>
                        </td>
                        <td className="px-5 py-3 whitespace-nowrap text-right">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActiveJob(job);
                            }}
                            className="font-semibold text-[#2563EB] hover:underline"
                          >
                            查看成片
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </ConsoleLayout>
  );
}
