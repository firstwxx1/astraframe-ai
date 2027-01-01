import React, { useState } from 'react';
import {
  Activity,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FlaskConical,
  KeyRound,
  Loader2,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import { EmptyState } from '@/components/ui/Skeleton';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import { formatCents } from '@/components/admin/adminFormat';
import { formatDateTime } from '@/lib/format';
import type {
  ChannelProtocol,
  ChannelSyncReport,
  ChannelTestResult,
  ChannelType,
  FetchChannelModelsResult,
  SyncAllReport,
  UpstreamChannel,
} from '@/types/api';

const OPENAI_IMAGE_REQUEST_TEMPLATE: Record<string, unknown> = {
  model: '{{model}}',
  prompt: '{{prompt}}',
  n: '{{n}}',
  size: '{{size}}',
};

const OPENAI_IMAGE_RESPONSE_MAPPING: Record<string, unknown> = {
  imageUrlsPath: 'data.*.url',
  imageB64Path: 'data.*.b64_json',
};

const OPENAI_VIDEO_REQUEST_TEMPLATE: Record<string, unknown> = {
  model: '{{model}}',
  prompt: '{{prompt}}',
  duration_seconds: '{{duration_seconds}}',
  seconds: '{{duration_seconds}}',
  resolution: '{{resolution}}',
};

const OPENAI_VIDEO_RESPONSE_MAPPING: Record<string, unknown> = {
  taskIdPath: 'id',
  pollStatusPath: 'status',
  pollVideoUrlPath: 'video_url',
  imageUrlsPath: 'data.*.url',
};

const PROTOCOL_PRESETS: Record<
  ChannelProtocol,
  {
    label: string;
    channelType: ChannelType;
    baseUrlHint: string;
    authHeader: string;
    authPrefix: string;
    requestTemplate: Record<string, unknown>;
    responseMapping: Record<string, unknown>;
  }
> = {
  openai_compatible: {
    label: 'OpenAI 兼容生图 / 视频',
    channelType: 'image',
    baseUrlHint: 'https://your-api.example.com/v1',
    authHeader: 'Authorization',
    authPrefix: 'Bearer ',
    requestTemplate: OPENAI_IMAGE_REQUEST_TEMPLATE,
    responseMapping: OPENAI_IMAGE_RESPONSE_MAPPING,
  },
  kling_async: {
    label: '可灵 Kling 异步视频',
    channelType: 'video',
    baseUrlHint: 'https://api.klingai.com/v1/videos/text2video',
    authHeader: 'Authorization',
    authPrefix: 'Bearer ',
    requestTemplate: {
      model_name: '{{model}}',
      prompt: '{{prompt}}',
      negative_prompt: '{{negative_prompt}}',
      duration: '{{duration_seconds}}',
      aspect_ratio: '16:9',
    },
    responseMapping: {
      taskIdPath: 'data.task_id',
      pollUrlTemplate: '{{base_url}}/{{task_id}}',
      pollStatusPath: 'data.task_status',
      pollDoneValues: ['succeed', 'succeeded'],
      pollFailValues: ['failed', 'error'],
      pollVideoUrlPath: 'data.task_result.videos[0].url',
      pollProgressPath: 'data.progress',
    },
  },
  runway_async: {
    label: 'Runway 异步视频',
    channelType: 'video',
    baseUrlHint: 'https://api.dev.runwayml.com/v1/text_to_video',
    authHeader: 'Authorization',
    authPrefix: 'Bearer ',
    requestTemplate: {
      model: '{{model}}',
      promptText: '{{prompt}}',
      duration: '{{duration_seconds}}',
      ratio: '1280:720',
    },
    responseMapping: {
      taskIdPath: 'id',
      pollUrlTemplate: 'https://api.dev.runwayml.com/v1/tasks/{{task_id}}',
      pollStatusPath: 'status',
      pollDoneValues: ['SUCCEEDED'],
      pollFailValues: ['FAILED', 'CANCELLED'],
      pollVideoUrlPath: 'output[0]',
      pollProgressPath: 'progress',
    },
  },
  custom_json: {
    label: '自定义 JSON 协议',
    channelType: 'both',
    baseUrlHint: 'https://your-gateway.example.com/v1/generate',
    authHeader: 'Authorization',
    authPrefix: 'Bearer ',
    requestTemplate: {
      model: '{{model}}',
      prompt: '{{prompt}}',
      negative_prompt: '{{negative_prompt}}',
      n: '{{n}}',
      resolution: '{{resolution}}',
      duration_seconds: '{{duration_seconds}}',
      fps: '{{fps}}',
    },
    responseMapping: {
      imageUrlsPath: 'data.images.*',
      imageB64Path: 'data.b64.*',
      taskIdPath: 'data.task_id',
      pollUrlTemplate: '{{base_url}}/tasks/{{task_id}}',
      pollStatusPath: 'data.status',
      pollDoneValues: ['succeeded', 'done'],
      pollFailValues: ['failed'],
      pollVideoUrlPath: 'data.video_url',
      pollProgressPath: 'data.progress',
    },
  },
};

interface Props {
  channels: UpstreamChannel[];
  onRefresh: () => Promise<void>;
  onSyncCompleted?: () => Promise<void>;
}

export function AdminChannelsPanel({ channels, onRefresh, onSyncCompleted }: Props) {
  const toast = useToast();

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<UpstreamChannel | null>(null);
  const [saving, setSaving] = useState(false);

  // Sync states
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingChannelId, setSyncingChannelId] = useState<string | null>(null);
  const [lastSyncBanner, setLastSyncBanner] = useState<{
    title: string;
    detail: string;
    added: string[];
    reactivated: string[];
    deactivated: string[];
    ok: boolean;
  } | null>(null);

  const [name, setName] = useState('');
  const [channelType, setChannelType] = useState<ChannelType>('image');
  const [protocol, setProtocol] = useState<ChannelProtocol>('openai_compatible');
  const [baseUrl, setBaseUrl] = useState('');
  const [authHeader, setAuthHeader] = useState('Authorization');
  const [authPrefix, setAuthPrefix] = useState('Bearer ');
  const [apiKey, setApiKey] = useState('');
  const [costCents, setCostCents] = useState(8);
  const [weight, setWeight] = useState(100);
  const [timeoutMs, setTimeoutMs] = useState(120000);
  const [enabled, setEnabled] = useState(true);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const [syncIntervalSec, setSyncIntervalSec] = useState(60);
  const [modelFilterInclude, setModelFilterInclude] = useState('');
  const [modelFilterExclude, setModelFilterExclude] = useState('');
  const [headersJson, setHeadersJson] = useState('{}');
  const [reqTemplateJson, setReqTemplateJson] = useState(
    JSON.stringify(PROTOCOL_PRESETS.openai_compatible.requestTemplate, null, 2),
  );
  const [respMappingJson, setRespMappingJson] = useState(
    JSON.stringify(PROTOCOL_PRESETS.openai_compatible.responseMapping, null, 2),
  );
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchModelsResult, setFetchModelsResult] = useState<FetchChannelModelsResult | null>(null);
  const [modelSearchQuery, setModelSearchQuery] = useState('');
  const [copiedDiscoveredId, setCopiedDiscoveredId] = useState<string | null>(null);

  // Test modal state
  const [testingChannel, setTestingChannel] = useState<UpstreamChannel | null>(null);
  const [testMode, setTestMode] = useState<'connectivity' | 'generate'>('connectivity');
  const [testModel, setTestModel] = useState('');
  const [testPrompt, setTestPrompt] = useState('一束自然光线穿过透明光学棱镜，极简建筑画廊摄影');
  const [runningTest, setRunningTest] = useState(false);
  const [testResult, setTestResult] = useState<ChannelTestResult | null>(null);
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null);

  const handleCopyModelId = async (modelId: string) => {
    try {
      await navigator.clipboard.writeText(modelId);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = modelId;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setTestModel(modelId);
    setCopiedModelId(modelId);
    toast.success(`已复制模型 ID：${modelId}`, '已同步填入测试输入框，可直接前往「4. 模型商品上下架」绑定');
    window.setTimeout(() => {
      setCopiedModelId((curr) => (curr === modelId ? null : curr));
    }, 1800);
  };

  const handleCopyDiscoveredModel = async (modelId: string) => {
    try {
      await navigator.clipboard.writeText(modelId);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = modelId;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopiedDiscoveredId(modelId);
    toast.success(`已复制模型 ID：${modelId}`, '保存渠道后可在「4. 模型商品上下架」或「3. 生图/视频实测」中直接点选');
    window.setTimeout(() => {
      setCopiedDiscoveredId((curr) => (curr === modelId ? null : curr));
    }, 1800);
  };

  const handleFetchUpstreamModels = async () => {
    if (!baseUrl.trim()) {
      toast.warning('请先填写上游接口 Base URL');
      return;
    }
    let parsedHeaders: Record<string, string> = {};
    try {
      parsedHeaders = JSON.parse(headersJson || '{}');
    } catch {
      toast.warning('自定义请求头 JSON 格式有误');
      return;
    }
    setFetchingModels(true);
    setFetchModelsResult(null);
    try {
      const res = await api.fetchAdminChannelModels({
        baseUrl: baseUrl.trim(),
        channelType,
        protocol,
        authHeader: authHeader.trim() || 'Authorization',
        authPrefix,
        ...(apiKey.trim()
          ? { apiKey: apiKey.trim() }
          : editing?.id
            ? { channelId: editing.id }
            : {}),
        modelFilterInclude: modelFilterInclude.trim(),
        modelFilterExclude: modelFilterExclude.trim(),
        defaultHeaders: parsedHeaders,
        timeoutMs: Math.max(2000, Math.min(300000, Math.round(Number(timeoutMs) || 120000))),
      });
      setFetchModelsResult(res);
      if (res.ok && res.models.length > 0) {
        setDiscoveredModels(res.models);
        toast.success(`成功拉取 ${res.models.length} 个上游模型`, `HTTP ${res.httpStatus ?? 200} · 耗时 ${res.latencyMs}ms`);
        if (editing?.id) {
          void onRefresh();
        }
      } else if (res.ok) {
        toast.info('接口连通成功，但未在响应中提取到模型列表', res.sanitizedSummary);
      } else {
        toast.warning('拉取上游模型未通过', res.sanitizedSummary);
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : '拉取上游模型请求异常';
      setFetchModelsResult({
        ok: false,
        httpStatus: err instanceof ApiError ? err.status : null,
        latencyMs: 0,
        models: [],
        sanitizedSummary: msg,
      });
      toast.error('拉取上游模型失败', msg);
    } finally {
      setFetchingModels(false);
    }
  };

  const applyPreset = (proto: ChannelProtocol) => {
    const p = PROTOCOL_PRESETS[proto];
    setProtocol(proto);
    setChannelType(p.channelType);
    if (!editing && !baseUrl) setBaseUrl(p.baseUrlHint);
    if (!editing) {
      setTimeoutMs(p.channelType === 'video' ? 240000 : 120000);
    }
    setAuthHeader(p.authHeader);
    setAuthPrefix(p.authPrefix);
    setReqTemplateJson(JSON.stringify(p.requestTemplate, null, 2));
    setRespMappingJson(JSON.stringify(p.responseMapping, null, 2));
  };

  const handleChannelTypeChange = (nextType: ChannelType) => {
    setChannelType(nextType);
    if (protocol !== 'openai_compatible') return;

    let parsedReq: Record<string, unknown> | null = null;
    try {
      const p = JSON.parse(reqTemplateJson || '{}');
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        parsedReq = p as Record<string, unknown>;
      }
    } catch {
      parsedReq = null;
    }

    const isDefaultImageTpl =
      !parsedReq ||
      Object.keys(parsedReq).length === 0 ||
      (('n' in parsedReq || 'size' in parsedReq) &&
        !('duration_seconds' in parsedReq) &&
        !('seconds' in parsedReq) &&
        !('duration' in parsedReq));

    const isDefaultVideoTpl =
      Boolean(parsedReq) &&
      ('duration_seconds' in parsedReq! || 'seconds' in parsedReq!) &&
      !('n' in parsedReq!);

    if (nextType === 'video') {
      if (isDefaultImageTpl) {
        setReqTemplateJson(JSON.stringify(OPENAI_VIDEO_REQUEST_TEMPLATE, null, 2));
        setRespMappingJson(JSON.stringify(OPENAI_VIDEO_RESPONSE_MAPPING, null, 2));
      }
      if (timeoutMs < 240000) {
        setTimeoutMs(240000);
      }
    } else if (nextType === 'image') {
      if (isDefaultVideoTpl) {
        setReqTemplateJson(JSON.stringify(OPENAI_IMAGE_REQUEST_TEMPLATE, null, 2));
        setRespMappingJson(JSON.stringify(OPENAI_IMAGE_RESPONSE_MAPPING, null, 2));
      }
      if (!editing && timeoutMs === 240000) {
        setTimeoutMs(120000);
      }
    } else if (nextType === 'both' && timeoutMs < 240000) {
      setTimeoutMs(240000);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setName('');
    setBaseUrl('');
    setApiKey('');
    setCostCents(8);
    setWeight(100);
    setTimeoutMs(120000);
    setEnabled(true);
    setAutoSyncEnabled(true);
    setSyncIntervalSec(60);
    setModelFilterInclude('');
    setModelFilterExclude('');
    setHeadersJson('{}');
    setDiscoveredModels([]);
    setFetchModelsResult(null);
    setModelSearchQuery('');
    applyPreset('openai_compatible');
    setModalOpen(true);
  };

  const openEdit = (ch: UpstreamChannel) => {
    setEditing(ch);
    setName(ch.name);
    setChannelType(ch.channel_type);
    setProtocol(ch.protocol);
    setBaseUrl(ch.base_url);
    setAuthHeader(ch.auth_header || 'Authorization');
    setAuthPrefix(ch.auth_prefix ?? 'Bearer ');
    setApiKey('');
    setCostCents(ch.cost_per_unit_cents);
    setWeight(ch.weight);
    setTimeoutMs(ch.timeout_ms);
    setEnabled(ch.enabled);
    setAutoSyncEnabled(ch.auto_sync_enabled ?? true);
    setSyncIntervalSec(ch.sync_interval_sec || 60);
    setModelFilterInclude(ch.model_filter_include || '');
    setModelFilterExclude(ch.model_filter_exclude || '');
    setHeadersJson(JSON.stringify(ch.default_headers || {}, null, 2));
    setReqTemplateJson(JSON.stringify(ch.request_template || {}, null, 2));
    setRespMappingJson(JSON.stringify(ch.response_mapping || {}, null, 2));
    setDiscoveredModels(ch.discovered_models || []);
    setFetchModelsResult(null);
    setModelSearchQuery('');
    setModalOpen(true);
  };

  const showSingleSyncFeedback = (report: ChannelSyncReport) => {
    const summaryText = `新增 ${report.added.length} 款 / 恢复 ${report.reactivated.length} 款 / 自动下架 ${report.deactivated.length} 款`;
    setLastSyncBanner({
      title: report.ok
        ? `渠道「${report.channelName || report.channelId}」同步完成`
        : `渠道「${report.channelName || report.channelId}」同步异常`,
      detail: `${summaryText} · ${report.summary}`,
      added: report.added,
      reactivated: report.reactivated,
      deactivated: report.deactivated,
      ok: report.ok,
    });
    if (report.ok) {
      toast.success(`渠道「${report.channelName || report.channelId}」模型同步完成`, summaryText);
    } else {
      toast.warning(`渠道同步未成功`, report.summary);
    }
  };

  const handleSyncSingleChannel = async (ch: UpstreamChannel) => {
    setSyncingChannelId(ch.id);
    try {
      const report = await api.syncAdminChannel(ch.id);
      showSingleSyncFeedback(report);
      await onRefresh();
      await onSyncCompleted?.();
    } catch (err) {
      toast.error('同步上游模型失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setSyncingChannelId(null);
    }
  };

  const handleSyncAllChannels = async () => {
    setSyncingAll(true);
    try {
      const report: SyncAllReport = await api.syncAllAdminChannels();
      const summaryText = `新增 ${report.added.length} 款 / 恢复 ${report.reactivated.length} 款 / 自动下架 ${report.deactivated.length} 款`;
      setLastSyncBanner({
        title: `全量上游同步完成（成功 ${report.successChannels} / ${report.totalChannels} 条渠道）`,
        detail: `${summaryText} · 商城、客户生成台与开放 API 模型目录已实时更新`,
        added: report.added,
        reactivated: report.reactivated,
        deactivated: report.deactivated,
        ok: report.successChannels > 0 || report.totalChannels === 0,
      });
      toast.success('一键全量同步到前台完成', summaryText);
      await onRefresh();
      await onSyncCompleted?.();
    } catch (err) {
      toast.error('全量同步失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setSyncingAll(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    let parsedHeaders: Record<string, string>;
    let parsedReq: Record<string, unknown>;
    let parsedResp: Record<string, unknown>;
    try {
      parsedHeaders = JSON.parse(headersJson || '{}');
      parsedReq = JSON.parse(reqTemplateJson || '{}');
      parsedResp = JSON.parse(respMappingJson || '{}');
    } catch {
      toast.warning('JSON 格式有误', '请检查自定义请求头、请求模板与响应路径映射是否为合法 JSON');
      return;
    }

    setSaving(true);
    try {
      const clampedInterval = Math.max(30, Math.min(3600, Math.round(Number(syncIntervalSec) || 60)));
      const payload = {
        name: name.trim(),
        channel_type: channelType,
        protocol,
        base_url: baseUrl.trim(),
        auth_header: authHeader.trim() || 'Authorization',
        auth_prefix: authPrefix,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        default_headers: parsedHeaders,
        request_template: parsedReq,
        response_mapping: parsedResp,
        cost_per_unit_cents: Math.max(0, Math.round(Number(costCents) || 0)),
        weight: Math.max(1, Math.round(Number(weight) || 100)),
        timeout_ms: Math.max(2000, Math.min(300000, Math.round(Number(timeoutMs) || 120000))),
        enabled,
        auto_sync_enabled: autoSyncEnabled,
        sync_interval_sec: clampedInterval,
        model_filter_include: modelFilterInclude.trim(),
        model_filter_exclude: modelFilterExclude.trim(),
        ...(discoveredModels.length > 0 ? { discoveredModels: discoveredModels.slice(0, 100) } : {}),
      };
      let syncReport: ChannelSyncReport | null | undefined = null;
      if (editing) {
        const res = await api.updateAdminChannel(editing.id, payload);
        syncReport = res.syncReport;
        toast.success(
          `上游渠道「${name.trim()}」已更新`,
          autoSyncEnabled && enabled ? '已自动触发模型目录同步并刷新前台' : undefined,
        );
      } else {
        const res = await api.createAdminChannel(payload);
        syncReport = res.syncReport;
        toast.success(
          `上游渠道「${name.trim()}」已接入`,
          autoSyncEnabled && enabled ? '已自动同步该渠道可用模型至前台商城与生成台' : undefined,
        );
      }
      if (syncReport) {
        showSingleSyncFeedback(syncReport);
      }
      setModalOpen(false);
      await onRefresh();
      await onSyncCompleted?.();
    } catch (err) {
      toast.error('保存上游渠道失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (ch: UpstreamChannel) => {
    try {
      await api.updateAdminChannel(ch.id, { enabled: !ch.enabled });
      toast.success(
        `渠道「${ch.name}」已${!ch.enabled ? '启用' : '停用'}`,
        !ch.enabled ? '已重新参与自动同步' : '已自动联动处理该渠道独享模型',
      );
      await onRefresh();
      await onSyncCompleted?.();
    } catch (err) {
      toast.error('切换状态失败', err instanceof Error ? err.message : undefined);
    }
  };

  const handleDelete = async (ch: UpstreamChannel) => {
    if (!window.confirm(`确认删除上游渠道「${ch.name}」？无备选渠道的独享模型将自动软下架并保留历史记录。`)) {
      return;
    }
    try {
      await api.deleteAdminChannel(ch.id);
      toast.success('已删除上游渠道并自动刷新前台模型目录');
      await onRefresh();
      await onSyncCompleted?.();
    } catch (err) {
      toast.error('删除失败', err instanceof Error ? err.message : undefined);
    }
  };

  const openTestModal = (ch: UpstreamChannel) => {
    setTestingChannel(ch);
    setTestMode('connectivity');
    setTestModel('');
    setTestResult(null);
  };

  const handleRunTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testingChannel) return;
    setRunningTest(true);
    setTestResult(null);
    try {
      const res = await api.testAdminChannel(testingChannel.id, {
        mode: testMode,
        model: testModel.trim() || undefined,
        prompt: testMode === 'generate' ? testPrompt.trim() || undefined : undefined,
      });
      setTestResult(res);
      await onRefresh();
    } catch (err) {
      toast.error('渠道探测请求异常', err instanceof ApiError ? err.message : undefined);
    } finally {
      setRunningTest(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-[#0B1220]">上游图片 / 视频 API 渠道接入中心</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            支持定时自动巡检上游模型变动并实时同步至前台商城、生成台、套餐与开放 API；密钥采用 AES-256-GCM 加密存储并受严格 SSRF 防护。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0 self-start">
          <button
            type="button"
            disabled={syncingAll || channels.length === 0}
            onClick={() => void handleSyncAllChannels()}
            className="pf-btn-blue py-2 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingAll ? 'animate-spin' : ''}`} />
            {syncingAll ? '正在同步到前台...' : '一键全量同步到前台'}
          </button>
          <button type="button" onClick={openCreate} className="pf-btn-primary py-2 text-xs">
            <Plus className="h-4 w-4" />
            接入新上游 API 渠道
          </button>
        </div>
      </div>

      {lastSyncBanner && (
        <div
          className={`rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3 text-xs ${
            lastSyncBanner.ok
              ? 'border-emerald-200 bg-emerald-50/80 text-emerald-900'
              : 'border-amber-200 bg-amber-50/85 text-amber-900'
          }`}
        >
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2 font-bold">
              {lastSyncBanner.ok ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
              ) : (
                <XCircle className="h-4 w-4 text-amber-600 shrink-0" />
              )}
              <span>{lastSyncBanner.title}</span>
            </div>
            <p className="text-slate-700 leading-relaxed">{lastSyncBanner.detail}</p>
            {(lastSyncBanner.added.length > 0 ||
              lastSyncBanner.reactivated.length > 0 ||
              lastSyncBanner.deactivated.length > 0) && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {lastSyncBanner.added.map((id) => (
                  <span
                    key={`add_${id}`}
                    className="inline-flex items-center rounded-full bg-emerald-100 border border-emerald-200 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-800"
                  >
                    + 新增 {id}
                  </span>
                ))}
                {lastSyncBanner.reactivated.map((id) => (
                  <span
                    key={`re_${id}`}
                    className="inline-flex items-center rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 font-mono text-[11px] font-semibold text-[#1D4ED8]"
                  >
                    ↻ 恢复 {id}
                  </span>
                ))}
                {lastSyncBanner.deactivated.map((id) => (
                  <span
                    key={`de_${id}`}
                    className="inline-flex items-center rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-600"
                  >
                    - 自动下架 {id}
                  </span>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setLastSyncBanner(null)}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/70 hover:text-slate-700 self-start shrink-0"
            aria-label="关闭同步提示"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {channels.length === 0 ? (
        <EmptyState
          icon={<Activity className="h-5 w-5 text-[#2563EB]" />}
          title="暂未接入外部上游 API 渠道"
          description="点击右上角「接入新上游 API 渠道」配置您的图像或视频推理网关，再前往「模型商品」绑定渠道即可对外商业售卖。"
          action={
            <button type="button" onClick={openCreate} className="pf-btn-primary text-xs py-2">
              <Plus className="h-3.5 w-3.5" />
              立即接入首个上游渠道
            </button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {channels.map((ch) => (
            <div key={ch.id} className="pf-panel p-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
              <div className="space-y-2 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold text-[#0B1220]">{ch.name}</span>
                  <Badge tone={ch.channel_type === 'video' ? 'cyan' : ch.channel_type === 'image' ? 'blue' : 'emerald'}>
                    {ch.channel_type === 'image' ? '图片渠道' : ch.channel_type === 'video' ? '视频渠道' : '图/视双模'}
                  </Badge>
                  <Badge tone="slate">{PROTOCOL_PRESETS[ch.protocol]?.label || ch.protocol}</Badge>
                  <Badge tone={ch.enabled ? 'emerald' : 'rose'}>
                    {ch.enabled ? '启用中' : '已停用'}
                  </Badge>
                  {ch.enabled && ch.auto_sync_enabled ? (
                    <Badge tone="emerald">
                      自动同步 · 每 {ch.sync_interval_sec || 60}s
                    </Badge>
                  ) : (
                    <Badge tone="slate">手动同步</Badge>
                  )}
                  {ch.discovered_models && ch.discovered_models.length > 0 && (
                    <Badge tone="blue">已同步 {ch.discovered_models.length} 模型</Badge>
                  )}
                </div>

                <div className="font-mono text-xs text-slate-600 break-all">{ch.base_url}</div>

                <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-500">
                  <span className="inline-flex items-center gap-1">
                    <KeyRound className="h-3.5 w-3.5 text-[#2563EB]" />
                    {ch.has_api_key ? `密钥已加密 (${ch.api_key_suffix || 'AES-256'})` : '未配置密钥'}
                  </span>
                  <span className="pf-num">
                    上游成本：<strong className="text-[#0B1220]">{formatCents(ch.cost_per_unit_cents)}</strong> / 单位
                  </span>
                  <span className="pf-num">超时：{(ch.timeout_ms / 1000).toFixed(0)}s · 权重：{ch.weight}</span>
                </div>

                {(ch.last_sync_at || ch.last_sync_summary || ch.model_filter_include || ch.model_filter_exclude) && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 pt-0.5">
                    {ch.last_sync_at && (
                      <span className="inline-flex items-center gap-1 pf-num text-emerald-700 font-medium">
                        <Clock className="h-3 w-3" />
                        最近同步：{formatDateTime(ch.last_sync_at)}
                      </span>
                    )}
                    {ch.last_sync_summary && (
                      <span className="text-slate-600 truncate max-w-lg">{ch.last_sync_summary}</span>
                    )}
                    {ch.model_filter_include && (
                      <span className="font-mono text-[10px] rounded bg-[#EEF2FF] text-[#1D4ED8] px-1.5 py-0.5">
                        白名单: {ch.model_filter_include}
                      </span>
                    )}
                    {ch.model_filter_exclude && (
                      <span className="font-mono text-[10px] rounded bg-rose-50 text-rose-700 px-1.5 py-0.5">
                        黑名单: {ch.model_filter_exclude}
                      </span>
                    )}
                  </div>
                )}

                {ch.last_tested_at && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] pt-1">
                    <Badge tone={ch.last_test_status === 'ok' || ch.last_test_status === 'passed' ? 'emerald' : 'rose'}>
                      最近测试：{ch.last_test_status}
                    </Badge>
                    {ch.last_test_latency_ms !== null && (
                      <span className="pf-num text-slate-600">延迟 {ch.last_test_latency_ms} ms</span>
                    )}
                    {ch.last_test_message && (
                      <span className="text-slate-500 truncate max-w-md">{ch.last_test_message}</span>
                    )}
                    <span className="pf-num text-slate-400">{formatDateTime(ch.last_tested_at)}</span>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={syncingChannelId === ch.id || !ch.enabled}
                  onClick={() => void handleSyncSingleChannel(ch)}
                  className="pf-btn-secondary py-1.5 px-3 text-xs"
                >
                  <RefreshCw className={`h-3.5 w-3.5 text-[#2563EB] ${syncingChannelId === ch.id ? 'animate-spin' : ''}`} />
                  {syncingChannelId === ch.id ? '同步中...' : '同步模型'}
                </button>
                <button
                  type="button"
                  onClick={() => openTestModal(ch)}
                  className="pf-btn-blue py-1.5 px-3.5 text-xs"
                >
                  <FlaskConical className="h-3.5 w-3.5" />
                  实测连通性
                </button>
                <button
                  type="button"
                  onClick={() => openEdit(ch)}
                  className="pf-btn-secondary py-1.5 px-3 text-xs"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  编辑
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleEnabled(ch)}
                  className="pf-btn-secondary py-1.5 px-3 text-xs"
                >
                  {ch.enabled ? (
                    <>
                      <PauseCircle className="h-3.5 w-3.5 text-amber-600" />
                      停用
                    </>
                  ) : (
                    <>
                      <PlayCircle className="h-3.5 w-3.5 text-emerald-600" />
                      启用
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handleDelete(ch)}
                  className="pf-btn-danger py-1.5 px-2.5 text-xs"
                  aria-label="删除渠道"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create / Edit Channel Modal with Pinned Footer */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? `编辑上游渠道：${editing.name}` : '接入新上游图片 / 视频 API 渠道'}
        subtitle="选择协议模板自动预填请求体与字段路径映射，Base URL 将经严格 SSRF 安全校验"
        maxWidthClass="max-w-3xl"
        noBodyScroll
      >
        <form onSubmit={handleSave} className="flex flex-col flex-1 min-h-0">
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-3.5">
            {/* Quick Protocol Preset Bar */}
            <div>
              <label className="pf-label">一键套用协议模板</label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(Object.keys(PROTOCOL_PRESETS) as ChannelProtocol[]).map((proto) => (
                  <button
                    key={proto}
                    type="button"
                    onClick={() => applyPreset(proto)}
                    className={`rounded-xl border px-2.5 py-2 text-xs font-semibold text-center transition-all ${
                      protocol === proto
                        ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                        : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:border-slate-300 hover:bg-white'
                    }`}
                  >
                    {PROTOCOL_PRESETS[proto].label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="pf-label" htmlFor="ch_name">
                  渠道名称
                </label>
                <input
                  id="ch_name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例：官方 OpenAI 图像主通道 / 可灵主集群"
                  className="pf-input"
                />
              </div>
              <div>
                <label className="pf-label" htmlFor="ch_type">
                  渠道类型
                </label>
                <select
                  id="ch_type"
                  value={channelType}
                  onChange={(e) => handleChannelTypeChange(e.target.value as ChannelType)}
                  className="pf-select"
                >
                  <option value="image">图片生成 (image)</option>
                  <option value="video">视频生成 (video)</option>
                  <option value="both">图/视双模 (both)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="pf-label" htmlFor="ch_url">
                上游接口 Base URL（公网 HTTPS/HTTP，拦截内网/回环地址）
              </label>
              <input
                id="ch_url"
                type="url"
                required
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://your-api.example.com/v1"
                className="pf-input font-mono text-xs"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                OpenAI 兼容模式可直接填基础地址如{' '}
                <span className="font-mono text-slate-700">https://xxx.com/v1</span>
                ，系统自动适配 <span className="font-mono">/models</span>、生图{' '}
                <span className="font-mono">/images/generations</span> 以及视频{' '}
                <span className="font-mono">/v1/videos</span> 与{' '}
                <span className="font-mono">/v1/videos/generations</span> 双协议；填写完整端点路径时将原样保留。
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="pf-label" htmlFor="ch_auth_hdr">
                  鉴权请求头
                </label>
                <input
                  id="ch_auth_hdr"
                  type="text"
                  value={authHeader}
                  onChange={(e) => setAuthHeader(e.target.value)}
                  className="pf-input font-mono text-xs"
                />
              </div>
              <div>
                <label className="pf-label" htmlFor="ch_auth_pre">
                  鉴权前缀
                </label>
                <input
                  id="ch_auth_pre"
                  type="text"
                  value={authPrefix}
                  onChange={(e) => setAuthPrefix(e.target.value)}
                  className="pf-input font-mono text-xs"
                />
              </div>
              <div>
                <label className="pf-label" htmlFor="ch_key">
                  API Key {editing?.has_api_key ? '（留空不覆盖原密钥）' : ''}
                </label>
                <input
                  id="ch_key"
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={editing?.has_api_key ? '••••••••已加密保存' : 'sk-...'}
                  className="pf-input font-mono text-xs"
                />
              </div>
            </div>

            {/* One-Click Upstream Model Fetch Bar */}
            <div className="rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/55 p-3.5 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="space-y-0.5">
                  <div className="text-xs font-bold text-[#0B1220]">
                    上游模型直拉与缓存
                  </div>
                  <p className="text-[11px] text-slate-600">
                    {editing?.has_api_key && !apiKey.trim()
                      ? '可直接复用已加密存储的 API Key 实时拉取上游可用模型列表 · 已按当前渠道类型自动过滤非生图/非视频模型'
                      : '填完上方 Base URL 与 API Key 即可一键拉取上游模型 · 已按当前渠道类型自动过滤非生图/非视频模型'}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={fetchingModels}
                  onClick={() => void handleFetchUpstreamModels()}
                  className="pf-btn-blue py-1.5 px-3.5 text-xs shrink-0 self-start sm:self-center"
                >
                  {fetchingModels ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      正在拉取上游模型...
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-3.5 w-3.5" />
                      一键拉取上游模型
                    </>
                  )}
                </button>
              </div>

              {fetchModelsResult && (
                <div
                  className={`rounded-xl border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 ${
                    fetchModelsResult.ok
                      ? 'border-emerald-200 bg-emerald-50/90 text-emerald-800'
                      : 'border-rose-200 bg-rose-50/90 text-rose-700'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    {fetchModelsResult.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-rose-600 shrink-0" />
                    )}
                    {fetchModelsResult.ok
                      ? `拉取成功 · HTTP ${fetchModelsResult.httpStatus ?? 200} · 耗时 ${fetchModelsResult.latencyMs}ms · 发现 ${fetchModelsResult.models.length} 个模型${
                          (fetchModelsResult.filteredOutCount ?? 0) > 0
                            ? `（已自动过滤 ${fetchModelsResult.filteredOutCount} 个无关模型）`
                            : ''
                        }`
                      : fetchModelsResult.sanitizedSummary}
                  </span>
                  {fetchModelsResult.endpointPathHint && (
                    <span className="font-mono text-[11px] opacity-80">
                      {fetchModelsResult.endpointPathHint}
                    </span>
                  )}
                </div>
              )}

              {discoveredModels.length > 0 && (
                <div className="rounded-xl border border-slate-200/90 bg-white p-3 space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <span className="text-[11px] font-bold text-[#0B1220]">
                      已发现上游模型（共 {discoveredModels.length} 个，点击一键复制 ID，保存渠道后自动缓存）
                    </span>
                    <div className="relative w-full sm:w-48">
                      <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                      <input
                        type="text"
                        value={modelSearchQuery}
                        onChange={(e) => setModelSearchQuery(e.target.value)}
                        placeholder="筛选模型名..."
                        className="w-full rounded-lg border border-slate-200 bg-[#F8F9FB] pl-8 pr-2.5 py-1 text-[11px] text-[#0B1220] placeholder:text-slate-400 focus:border-[#2563EB] focus:outline-none"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto pr-1">
                    {discoveredModels
                      .filter((m) =>
                        !modelSearchQuery.trim()
                          ? true
                          : m.toLowerCase().includes(modelSearchQuery.trim().toLowerCase()),
                      )
                      .map((mId) => {
                        const copied = copiedDiscoveredId === mId;
                        return (
                          <button
                            key={mId}
                            type="button"
                            onClick={() => void handleCopyDiscoveredModel(mId)}
                            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold transition-all ${
                              copied
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                                : 'border-[#C7D2FE] bg-[#F8F9FB] text-[#1D4ED8] hover:bg-[#EEF2FF] hover:border-[#2563EB]/50'
                            }`}
                          >
                            <span>{mId}</span>
                            {copied ? (
                              <Check className="h-3 w-3 text-emerald-600 shrink-0" />
                            ) : (
                              <Copy className="h-3 w-3 opacity-60 shrink-0" />
                            )}
                          </button>
                        );
                      })}
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="pf-label" htmlFor="ch_cost">
                  上游成本价（分 / 张、条或秒）
                </label>
                <input
                  id="ch_cost"
                  type="number"
                  min={0}
                  value={costCents}
                  onChange={(e) => setCostCents(Number(e.target.value))}
                  className="pf-input pf-num"
                />
                <p className="text-[11px] pf-num text-slate-500 mt-1">
                  约 {formatCents(costCents)} / 单位（用于毛利核算）
                </p>
              </div>
              <div>
                <label className="pf-label" htmlFor="ch_timeout">
                  超时时间 (ms)
                </label>
                <input
                  id="ch_timeout"
                  type="number"
                  min={2000}
                  max={300000}
                  step={1000}
                  value={timeoutMs}
                  onChange={(e) => setTimeoutMs(Number(e.target.value))}
                  className="pf-input pf-num"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  图片默认 120000 ms，视频默认 240000 ms（最高 300000 ms，覆盖 1～4 分钟真实视频渲染）
                </p>
              </div>
              <div>
                <label className="pf-label" htmlFor="ch_weight">
                  路由权重 & 状态
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="ch_weight"
                    type="number"
                    min={1}
                    max={1000}
                    value={weight}
                    onChange={(e) => setWeight(Number(e.target.value))}
                    className="pf-input pf-num w-24"
                  />
                  <label className="flex items-center gap-1.5 text-xs font-medium text-[#0B1220] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                      className="accent-[#2563EB]"
                    />
                    启用渠道
                  </label>
                </div>
              </div>
            </div>

            {/* Auto-Sync & Keyword Filtering Policy */}
            <div className="rounded-2xl border border-slate-200 bg-[#F8F9FB] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 text-xs font-bold text-[#0B1220] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoSyncEnabled}
                    onChange={(e) => setAutoSyncEnabled(e.target.checked)}
                    className="accent-[#2563EB]"
                  />
                  自动同步上游模型到商城与生成台（默认开启）
                </label>
                <div className="flex items-center gap-2 text-xs">
                  <label className="text-slate-500 font-medium" htmlFor="ch_sync_interval">
                    同步周期（秒）：
                  </label>
                  <input
                    id="ch_sync_interval"
                    type="number"
                    min={30}
                    max={3600}
                    step={10}
                    disabled={!autoSyncEnabled}
                    value={syncIntervalSec}
                    onChange={(e) => setSyncIntervalSec(Number(e.target.value))}
                    className="pf-input pf-num w-24 py-1 text-xs"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="pf-label" htmlFor="ch_filter_inc">
                    模型包含白名单关键词（可选，逗号分隔）
                  </label>
                  <input
                    id="ch_filter_inc"
                    type="text"
                    value={modelFilterInclude}
                    onChange={(e) => setModelFilterInclude(e.target.value)}
                    placeholder="留空按渠道类型自动识别（如 veo, omni）"
                    className="pf-input font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="pf-label" htmlFor="ch_filter_exc">
                    模型排除黑名单关键词（可选，逗号分隔）
                  </label>
                  <input
                    id="ch_filter_exc"
                    type="text"
                    value={modelFilterExclude}
                    onChange={(e) => setModelFilterExclude(e.target.value)}
                    placeholder="例：preview, beta, legacy"
                    className="pf-input font-mono text-xs"
                  />
                </div>
              </div>
              <p className="text-[11px] text-slate-500">
                上游新增模型自动上架并智能定价；上游移除模型自动软下架并保留历史订单与已锁价配置；同步后自动联动定向套餐适用范围。
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="pf-label" htmlFor="ch_req_tpl">
                  请求体模板 JSON（支持 {'{{model}} {{prompt}} {{n}} {{size}} {{duration_seconds}}'}）
                </label>
                <textarea
                  id="ch_req_tpl"
                  rows={6}
                  value={reqTemplateJson}
                  onChange={(e) => setReqTemplateJson(e.target.value)}
                  className="pf-input font-mono text-[11px] leading-5"
                />
              </div>
              <div>
                <label className="pf-label" htmlFor="ch_resp_map">
                  响应路径映射 JSON（零 eval 安全白名单路径解析）
                </label>
                <textarea
                  id="ch_resp_map"
                  rows={6}
                  value={respMappingJson}
                  onChange={(e) => setRespMappingJson(e.target.value)}
                  className="pf-input font-mono text-[11px] leading-5"
                />
              </div>
            </div>

            <div>
              <label className="pf-label" htmlFor="ch_hdrs">
                自定义附加请求头 JSON（可选，例如 X-Runway-Version）
              </label>
              <input
                id="ch_hdrs"
                type="text"
                value={headersJson}
                onChange={(e) => setHeadersJson(e.target.value)}
                className="pf-input font-mono text-xs"
              />
            </div>
          </div>

          <div className="shrink-0 flex justify-end gap-2.5 border-t border-slate-200/80 bg-[#F8F9FB] px-6 py-3.5">
            <button type="button" onClick={() => setModalOpen(false)} className="pf-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={saving} className="pf-btn-primary">
              {saving ? '安全校验并保存...' : editing ? '保存渠道配置' : '确认接入上游渠道'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Live Connectivity Test Modal */}
      <Modal
        open={Boolean(testingChannel)}
        onClose={() => setTestingChannel(null)}
        title={`实测上游渠道连通性：${testingChannel?.name ?? ''}`}
        subtitle="实时经由服务端 SSRF 防护层探测上游接口状态码、延迟、可用模型列表与出图响应"
        maxWidthClass="max-w-xl"
      >
        <form onSubmit={handleRunTest} className="space-y-4">
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setTestMode('connectivity')}
              className={`rounded-2xl border p-3.5 text-left text-xs transition-all ${
                testMode === 'connectivity'
                  ? 'border-[#2563EB] bg-[#EEF2FF]/75 text-[#0B1220] shadow-soft'
                  : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:bg-white'
              }`}
            >
              <div className="font-bold">连通性探测 (connectivity)</div>
              <div className="text-[11px] text-slate-500 mt-0.5">校验鉴权与网络延迟，不消耗大量上游额度</div>
            </button>
            <button
              type="button"
              onClick={() => setTestMode('generate')}
              className={`rounded-2xl border p-3.5 text-left text-xs transition-all ${
                testMode === 'generate'
                  ? 'border-[#2563EB] bg-[#EEF2FF]/75 text-[#0B1220] shadow-soft'
                  : 'border-slate-200 bg-[#F8F9FB] text-slate-600 hover:bg-white'
              }`}
            >
              <div className="font-bold">真实生成实测 (generate)</div>
              <div className="text-[11px] text-slate-500 mt-0.5">发送测试提示词并按路径映射提取返回结果</div>
            </button>
          </div>

          <div>
            <label className="pf-label" htmlFor="t_model">
              测试上游模型 ID（可选）
            </label>
            <input
              id="t_model"
              type="text"
              value={testModel}
              onChange={(e) => setTestModel(e.target.value)}
              placeholder="例如：gpt-image-2 / dall-e-3 / kling-v1.6 / gen3a_turbo"
              className="pf-input font-mono text-xs"
            />
          </div>

          {testMode === 'generate' && (
            <div>
              <label className="pf-label" htmlFor="t_prompt">
                测试提示词
              </label>
              <input
                id="t_prompt"
                type="text"
                value={testPrompt}
                onChange={(e) => setTestPrompt(e.target.value)}
                className="pf-input text-xs"
              />
            </div>
          )}

          {testResult && (
            <div
              className={`rounded-2xl border p-4 space-y-2 text-xs ${
                testResult.ok
                  ? 'border-emerald-200 bg-emerald-50/85'
                  : 'border-rose-200 bg-rose-50/85'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-bold text-[#0B1220]">
                  {testResult.ok ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  ) : (
                    <XCircle className="h-4 w-4 text-rose-600" />
                  )}
                  {testResult.ok ? '上游连通性验证通过' : '上游探测未通过'}
                </span>
                <span className="pf-num font-semibold text-slate-700">
                  HTTP {testResult.httpStatus ?? 'N/A'} · {testResult.latencyMs} ms
                </span>
              </div>
              <p className="text-slate-700 leading-relaxed">{testResult.sanitizedSummary}</p>

              {testResult.availableModels.length > 0 && (
                <div className="rounded-xl bg-white border border-emerald-200/80 p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-bold text-[#0B1220]">
                      已发现 {testResult.availableModels.length} 个上游可用模型（点击一键复制 ID）
                    </span>
                    <Badge tone="blue">可点击复制</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-1">
                    {testResult.availableModels.map((modelId) => {
                      const isCopied = copiedModelId === modelId;
                      return (
                        <button
                          key={modelId}
                          type="button"
                          onClick={() => void handleCopyModelId(modelId)}
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-semibold transition-all ${
                            isCopied
                              ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                              : 'border-[#C7D2FE] bg-[#F8F9FB] text-[#1D4ED8] hover:bg-[#EEF2FF] hover:border-[#2563EB]/50'
                          }`}
                          title="点击复制模型 ID 并填入测试框"
                        >
                          <span>{modelId}</span>
                          {isCopied ? (
                            <Check className="h-3 w-3 text-emerald-600 shrink-0" />
                          ) : (
                            <Copy className="h-3 w-3 opacity-60 shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-slate-500 leading-relaxed pt-1 border-t border-slate-100">
                    指引：复制上方模型 ID → 前往「<strong className="text-[#0B1220]">4. 模型商品上下架</strong>」绑定该渠道并填入上游模型 ID 即可正式对外售卖。
                  </p>
                </div>
              )}

              {testResult.extractedPreviewText && (
                <div className="rounded-xl bg-white border border-slate-200 p-2.5 font-mono text-[11px] text-[#1D4ED8] break-all">
                  提取摘要：{testResult.extractedPreviewText}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200/80">
            <button type="button" onClick={() => setTestingChannel(null)} className="pf-btn-secondary">
              关闭
            </button>
            <button type="submit" disabled={runningTest} className="pf-btn-blue">
              {runningTest ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  正在实测探测...
                </>
              ) : (
                <>
                  <FlaskConical className="h-4 w-4" />
                  立即发起实测
                </>
              )}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
