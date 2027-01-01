import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Building2,
  Code2,
  Cpu,
  FileSearch,
  Film,
  FlaskConical,
  Gift,
  Image as ImageIcon,
  Network,
  Package,
  Plus,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Store,
  TrendingUp,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AdminLayout } from '@/components/admin/AdminLayout';
import { AdminApiPanel } from '@/components/admin/AdminApiPanel';
import { AdminChannelsPanel } from '@/components/admin/AdminChannelsPanel';
import { AdminCodesPanel } from '@/components/admin/AdminCodesPanel';
import { AdminPaymentConfigPanel } from '@/components/admin/AdminPaymentConfigPanel';
import { AdminProductsPanel } from '@/components/admin/AdminProductsPanel';
import { AdminTestStudioPanel } from '@/components/admin/AdminTestStudioPanel';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import { formatCents, formatUnitPrice } from '@/components/admin/adminFormat';
import {
  formatCredits,
  formatDateTime,
  formatDiscountBps,
  formatShortDate,
  formatUnitCredits,
  getModelQuotaMultiplier,
  getModelResolutions,
  getModelUnitLabel,
  getModelUnitPriceCents,
  isPerVideoModel,
  isVideoResolutionPrice,
} from '@/lib/format';
import type {
  AdminApiKeyItem,
  AdminOrgItem,
  AdminOverview,
  AuditLogItem,
  ModelItem,
  ModelPricingMatrix,
  PaymentConfigsAdmin,
  StoreProduct,
  UpstreamChannel,
} from '@/types/api';

interface PricingRowState {
  resolution: string;
  label: string;
  enabled: boolean;
  priceCents: number;
  silentCents: number;
  quotaMultiplier: number;
}

const IMAGE_RESOLUTION_PRESETS: Array<{ res: string; label: string; mult: number }> = [
  { res: '1024x1024', label: '1K 标准', mult: 1.0 },
  { res: '1536x1536', label: '2K 高清', mult: 1.5 },
  { res: '2048x2048', label: '4K 超清', mult: 2.0 },
];

const VIDEO_RESOLUTION_PRESETS: Array<{
  res: string;
  label: string;
  audioMult: number;
  silentMult: number;
  quotaMult: number;
  defaultEnabled: boolean;
}> = [
  { res: '360p', label: '360p 省流草稿', audioMult: 0.34, silentMult: 0.34, quotaMult: 0.34, defaultEnabled: false },
  { res: '720p', label: '720p 高清', audioMult: 1.0, silentMult: 1.0, quotaMult: 1.0, defaultEnabled: true },
  { res: '1080p', label: '1080p 全高清', audioMult: 1.5, silentMult: 1.5, quotaMult: 1.5, defaultEnabled: true },
  { res: '4K', label: '4K 电影级', audioMult: 3.0, silentMult: 3.0, quotaMult: 2.5, defaultEnabled: false },
];

function buildDefaultPricingRows(
  unitType: 'image' | 'video',
  baseCents: number,
  billingUnit?: 'per_image' | 'per_second' | 'per_video',
): PricingRowState[] {
  const safeBase = Math.max(1, Math.round(baseCents || 20));
  if (unitType === 'image') {
    return IMAGE_RESOLUTION_PRESETS.map((p) => ({
      resolution: p.res,
      label: p.label,
      enabled: true,
      priceCents: Math.max(1, Math.round(safeBase * p.mult)),
      silentCents: Math.max(1, Math.round(safeBase * p.mult)),
      quotaMultiplier: p.mult,
    }));
  }
  const isPerVideo = billingUnit === 'per_video';
  return VIDEO_RESOLUTION_PRESETS.map((p) => {
    const flatForRes = isPerVideo && (p.res === '720p' || p.res === '1080p');
    const audioPrice = flatForRes ? safeBase : Math.max(1, Math.round(safeBase * p.audioMult));
    const silentPrice = flatForRes ? safeBase : Math.max(1, Math.round(safeBase * p.silentMult));
    return {
      resolution: p.res,
      label: p.label,
      enabled: p.defaultEnabled,
      priceCents: audioPrice,
      silentCents: silentPrice,
      quotaMultiplier: p.quotaMult,
    };
  });
}

function buildPricingRowsFromModel(m: ModelItem): PricingRowState[] {
  const supported = getModelResolutions(m);
  if (m.unit_type === 'image') {
    const baseKeys = IMAGE_RESOLUTION_PRESETS.map((p) => p.res);
    const extraKeys = supported.filter((r) => !baseKeys.includes(r));
    const allPresets = [
      ...IMAGE_RESOLUTION_PRESETS,
      ...extraKeys.map((r) => ({ res: r, label: r, mult: getModelQuotaMultiplier(m, r) })),
    ];
    return allPresets.map((p) => {
      const val = getModelUnitPriceCents(m, p.res, true);
      return {
        resolution: p.res,
        label: p.label,
        enabled: supported.includes(p.res),
        priceCents: val,
        silentCents: val,
        quotaMultiplier: getModelQuotaMultiplier(m, p.res),
      };
    });
  }
  const baseKeys = VIDEO_RESOLUTION_PRESETS.map((p) => p.res);
  const extraKeys = supported.filter((r) => !baseKeys.includes(r));
  const allPresets = [
    ...VIDEO_RESOLUTION_PRESETS,
    ...extraKeys.map((r) => ({
      res: r,
      label: r,
      audioMult: 1,
      silentMult: 1,
      quotaMult: getModelQuotaMultiplier(m, r),
      defaultEnabled: true,
    })),
  ];
  return allPresets.map((p) => {
    const rawEntry = m.pricing_matrix?.[p.res];
    const audioCents = isVideoResolutionPrice(rawEntry)
      ? Math.round(rawEntry.audio)
      : typeof rawEntry === 'number' && Number.isFinite(rawEntry)
        ? Math.round(rawEntry)
        : getModelUnitPriceCents(m, p.res, true);
    const silentCents = isVideoResolutionPrice(rawEntry)
      ? Math.round(rawEntry.silent)
      : typeof rawEntry === 'number' && Number.isFinite(rawEntry)
        ? Math.round(rawEntry)
        : audioCents;
    return {
      resolution: p.res,
      label: p.label,
      enabled: supported.includes(p.res),
      priceCents: audioCents,
      silentCents,
      quotaMultiplier: getModelQuotaMultiplier(m, p.res),
    };
  });
}

type AdminTab =
  | 'overview'
  | 'channels'
  | 'test_studio'
  | 'models'
  | 'products'
  | 'codes'
  | 'payments'
  | 'admin_api'
  | 'governance';

type GovernanceSubTab = 'orgs' | 'audit';

export function AdminPage() {
  const toast = useToast();
  const [tab, setTab] = useState<AdminTab>('overview');
  const [govTab, setGovTab] = useState<GovernanceSubTab>('orgs');

  // Data states
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [channels, setChannels] = useState<UpstreamChannel[]>([]);
  const [models, setModels] = useState<ModelItem[]>([]);
  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [paymentConfigs, setPaymentConfigs] = useState<PaymentConfigsAdmin | null>(null);
  const [adminApiKeys, setAdminApiKeys] = useState<AdminApiKeyItem[]>([]);
  const [orgs, setOrgs] = useState<AdminOrgItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Org Edit / Adjust Modals
  const [adjustOrg, setAdjustOrg] = useState<AdminOrgItem | null>(null);
  const [adjustYuan, setAdjustYuan] = useState('100');
  const [adjustReason, setAdjustReason] = useState('');
  const [discountOrg, setDiscountOrg] = useState<AdminOrgItem | null>(null);
  const [discountBpsInput, setDiscountBpsInput] = useState(10000);
  const [busyAction, setBusyAction] = useState(false);

  // Model Modal (with upstream channel binding & gross margin preview)
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<ModelItem | null>(null);
  const [mId, setMId] = useState('');
  const [mName, setMName] = useState('');
  const [mUnitType, setMUnitType] = useState<'image' | 'video'>('image');
  const [mBillingUnit, setMBillingUnit] = useState<'per_image' | 'per_second' | 'per_video'>('per_image');
  const [mDefaultResolution, setMDefaultResolution] = useState<string>('1024x1024');
  const [mPriceLocked, setMPriceLocked] = useState<boolean>(true);
  const [mPriceCents, setMPriceCents] = useState(20);
  const [mDesc, setMDesc] = useState('');
  const [mBadge, setMBadge] = useState('');
  const [mSortOrder, setMSortOrder] = useState(100);
  const [mStatus, setMStatus] = useState<'active' | 'inactive'>('active');
  const [mChannelId, setMChannelId] = useState<string>('');
  const [mFallbackChannelId, setMFallbackChannelId] = useState<string>('');
  const [mUpstreamModelId, setMUpstreamModelId] = useState<string>('');
  const [mSupportsAudio, setMSupportsAudio] = useState<boolean>(false);
  const [mPricingRows, setMPricingRows] = useState<PricingRowState[]>(() =>
    buildDefaultPricingRows('image', 20),
  );
  const [refreshingBoundModels, setRefreshingBoundModels] = useState(false);
  const [boundModelSearch, setBoundModelSearch] = useState('');

  // Audit filter
  const [auditActionFilter, setAuditActionFilter] = useState('');
  const [syncingUpstreamAll, setSyncingUpstreamAll] = useState(false);

  const refreshCatalogAfterSync = useCallback(async () => {
    try {
      const [cList, mList, pList] = await Promise.all([
        api.getAdminChannels(),
        api.getAdminModels(),
        api.getAdminStoreProducts(),
      ]);
      setChannels(cList);
      setModels(mList);
      setProducts(pList);
    } catch {
      // ignore background catalog sync refresh error
    }
  }, []);

  const handleSyncAllFromUpstream = useCallback(async () => {
    setSyncingUpstreamAll(true);
    try {
      const report = await api.syncAllAdminChannels();
      const summaryText = `新增 ${report.added.length} 款 / 恢复 ${report.reactivated.length} 款 / 自动下架 ${report.deactivated.length} 款`;
      toast.success(
        `已完成上游同步（成功 ${report.successChannels}/${report.totalChannels} 条渠道）`,
        summaryText,
      );
      await refreshCatalogAfterSync();
    } catch (err) {
      toast.error('从上游同步模型失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setSyncingUpstreamAll(false);
    }
  }, [refreshCatalogAfterSync, toast]);

  const loadCurrentTab = useCallback(async () => {
    setLoading(true);
    try {
      if (tab === 'overview') {
        setOverview(await api.getAdminOverview());
      } else if (tab === 'channels') {
        setChannels(await api.getAdminChannels());
      } else if (tab === 'test_studio' || tab === 'models') {
        const [mList, cList] = await Promise.all([api.getAdminModels(), api.getAdminChannels()]);
        setModels(mList);
        setChannels(cList);
      } else if (tab === 'products') {
        const [pList, mList] = await Promise.all([
          api.getAdminStoreProducts(),
          api.getAdminModels(),
        ]);
        setProducts(pList);
        setModels(mList);
      } else if (tab === 'codes') {
        setProducts(await api.getAdminStoreProducts());
      } else if (tab === 'payments') {
        setPaymentConfigs(await api.getAdminPaymentConfigs());
      } else if (tab === 'admin_api') {
        setAdminApiKeys(await api.getAdminApiKeys());
      } else if (tab === 'governance') {
        if (govTab === 'orgs') {
          setOrgs(await api.getAdminOrgs());
        } else {
          setAuditLogs(
            await api.getAdminAuditLogs({
              action: auditActionFilter.trim() || undefined,
              limit: 100,
            }),
          );
        }
      }
    } catch (err) {
      toast.error('加载运营中心数据失败', err instanceof Error ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [tab, govTab, auditActionFilter, toast]);

  useEffect(() => {
    void loadCurrentTab();
  }, [loadCurrentTab]);

  // Org actions
  const handleToggleOrgStatus = async (org: AdminOrgItem) => {
    const nextStatus = org.status === 'active' ? 'suspended' : 'active';
    try {
      await api.updateAdminOrg(org.id, { status: nextStatus });
      toast.success(`机构「${org.name}」已${nextStatus === 'active' ? '恢复启用' : '暂停服务'}`);
      await loadCurrentTab();
    } catch (err) {
      toast.error('更新机构状态失败', err instanceof Error ? err.message : undefined);
    }
  };

  const handleSaveOrgDiscount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!discountOrg) return;
    setBusyAction(true);
    try {
      await api.updateAdminOrg(discountOrg.id, {
        discount_bps: Math.max(1000, Math.min(10000, Number(discountBpsInput) || 10000)),
      });
      toast.success('机构专属折扣已生效');
      setDiscountOrg(null);
      await loadCurrentTab();
    } catch (err) {
      toast.error('设置折扣失败', err instanceof Error ? err.message : undefined);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSubmitAdjustBalance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustOrg) return;
    const cents = Math.round(Number(adjustYuan) * 100);
    if (!Number.isFinite(cents) || cents === 0) {
      toast.warning('请输入非零调账金额（正数加款，负数扣款）');
      return;
    }
    if (!adjustReason.trim()) {
      toast.warning('人工调账必须填写财务审计原因备注');
      return;
    }
    setBusyAction(true);
    try {
      await api.adjustOrgBalance(adjustOrg.id, {
        amount_cents: cents,
        reason: adjustReason.trim(),
      });
      toast.success('机构余额人工调账成功', `${cents > 0 ? '入账' : '扣减'} ${formatCents(Math.abs(cents))}`);
      setAdjustOrg(null);
      setAdjustReason('');
      await loadCurrentTab();
    } catch (err) {
      toast.error('人工调账失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setBusyAction(false);
    }
  };

  // Model actions
  const openCreateModel = () => {
    setEditingModel(null);
    setMId('');
    setMName('');
    setMUnitType('image');
    setMBillingUnit('per_image');
    setMDefaultResolution('1024x1024');
    setMPriceLocked(true);
    setMPriceCents(20);
    setMDesc('');
    setMBadge('新品');
    setMSortOrder(100);
    setMStatus('active');
    setMChannelId('');
    setMFallbackChannelId('');
    setMUpstreamModelId('');
    setMSupportsAudio(false);
    setMPricingRows(buildDefaultPricingRows('image', 20, 'per_image'));
    setBoundModelSearch('');
    setModelModalOpen(true);
  };

  const openEditModel = (m: ModelItem) => {
    setEditingModel(m);
    setMId(m.id);
    setMName(m.name);
    setMUnitType(m.unit_type);
    setMBillingUnit(
      m.unit_type === 'image' ? 'per_image' : isPerVideoModel(m) ? 'per_video' : 'per_second',
    );
    setMDefaultResolution(
      m.default_resolution ||
        getModelResolutions(m)[0] ||
        (m.unit_type === 'image' ? '1024x1024' : '720p'),
    );
    setMPriceLocked(m.price_locked !== false);
    setMPriceCents(m.price_per_unit_cents);
    setMDesc(m.description || '');
    setMBadge(m.badge || '');
    setMSortOrder(m.sort_order ?? 100);
    setMStatus(m.status === 'active' ? 'active' : 'inactive');
    setMChannelId(m.channel_id || '');
    setMFallbackChannelId(m.fallback_channel_id || '');
    setMUpstreamModelId(m.upstream_model_id || '');
    setMSupportsAudio(m.unit_type === 'video' ? m.supports_audio !== false : false);
    setMPricingRows(buildPricingRowsFromModel(m));
    setBoundModelSearch('');
    setModelModalOpen(true);
  };

  const updatePricingRow = (resolution: string, patch: Partial<PricingRowState>) => {
    setMPricingRows((prev) =>
      prev.map((row) => (row.resolution === resolution ? { ...row, ...patch } : row)),
    );
  };

  const selectedPrimaryChannel = useMemo(
    () => channels.find((c) => c.id === mChannelId) ?? null,
    [channels, mChannelId],
  );

  const handleRefreshBoundChannelModels = async () => {
    if (!selectedPrimaryChannel) return;
    setRefreshingBoundModels(true);
    try {
      const res = await api.fetchAdminChannelModels({
        baseUrl: selectedPrimaryChannel.base_url,
        channelType: selectedPrimaryChannel.channel_type,
        protocol: selectedPrimaryChannel.protocol,
        authHeader: selectedPrimaryChannel.auth_header,
        authPrefix: selectedPrimaryChannel.auth_prefix,
        channelId: selectedPrimaryChannel.id,
        modelFilterInclude: selectedPrimaryChannel.model_filter_include || undefined,
        modelFilterExclude: selectedPrimaryChannel.model_filter_exclude || undefined,
        defaultHeaders: selectedPrimaryChannel.default_headers,
        timeoutMs: selectedPrimaryChannel.timeout_ms,
      });
      if (res.ok && res.models.length > 0) {
        setChannels((prev) =>
          prev.map((c) =>
            c.id === selectedPrimaryChannel.id ? { ...c, discovered_models: res.models } : c,
          ),
        );
        toast.success(`已刷新 ${res.models.length} 个上游模型`, '点击下方快捷标签即可填入');
      } else {
        toast.warning('未获取到上游模型列表', res.sanitizedSummary);
      }
    } catch (err) {
      toast.error('刷新上游模型失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setRefreshingBoundModels(false);
    }
  };

  const liveProfitCents = selectedPrimaryChannel
    ? mPriceCents - selectedPrimaryChannel.cost_per_unit_cents
    : mPriceCents;
  const liveMarginPct =
    mPriceCents > 0 ? Math.round((liveProfitCents / mPriceCents) * 1000) / 10 : 0;

  const handleSaveModel = async (e: React.FormEvent) => {
    e.preventDefault();
    const enabledRows = mPricingRows.filter((r) => r.enabled);
    if (enabledRows.length === 0) {
      toast.warning('请至少启用一个分辨率档位并设置对外分价');
      return;
    }

    const pricingMatrix: ModelPricingMatrix = {};
    const quotaMultipliers: Record<string, number> = {};
    const supportedResolutions: string[] = [];
    for (const row of enabledRows) {
      supportedResolutions.push(row.resolution);
      quotaMultipliers[row.resolution] = Math.max(0.1, Number(row.quotaMultiplier) || 1);
      if (mUnitType === 'image') {
        pricingMatrix[row.resolution] = Math.max(1, Math.round(Number(row.priceCents) || 1));
      } else {
        const audio = Math.max(1, Math.round(Number(row.priceCents) || 1));
        const silent = mSupportsAudio
          ? Math.max(1, Math.round(Number(row.silentCents) || audio))
          : audio;
        pricingMatrix[row.resolution] = { audio, silent };
      }
    }

    const effectiveDefaultRes = supportedResolutions.includes(mDefaultResolution)
      ? mDefaultResolution
      : mUnitType === 'video' && supportedResolutions.includes('720p')
        ? '720p'
        : supportedResolutions[0];

    setBusyAction(true);
    try {
      const boundChannelId = mChannelId || null;
      const boundFallbackId = mFallbackChannelId || null;
      const upstreamModel = mUpstreamModelId.trim() || null;
      const providerType: 'builtin' | 'openai_compatible' | 'custom_http' = boundChannelId
        ? selectedPrimaryChannel?.protocol === 'openai_compatible'
          ? 'openai_compatible'
          : 'custom_http'
        : 'builtin';
      const billingUnit: 'per_image' | 'per_second' | 'per_video' =
        mUnitType === 'image'
          ? 'per_image'
          : mBillingUnit === 'per_video'
            ? 'per_video'
            : 'per_second';

      if (editingModel) {
        await api.updateAdminModel(editingModel.id, {
          name: mName.trim(),
          billing_unit: billingUnit,
          price_per_unit_cents: Math.max(1, Math.round(Number(mPriceCents))),
          description: mDesc.trim(),
          badge: mBadge.trim(),
          sort_order: Math.round(Number(mSortOrder) || 100),
          status: mStatus,
          provider_type: providerType,
          channel_id: boundChannelId,
          fallback_channel_id: boundFallbackId,
          upstream_model_id: upstreamModel,
          pricing_matrix: pricingMatrix,
          supports_audio: mUnitType === 'video' ? mSupportsAudio : false,
          supported_resolutions: supportedResolutions,
          default_resolution: effectiveDefaultRes,
          quota_multipliers: quotaMultipliers,
          price_locked: mPriceLocked,
        });
        toast.success(`模型商品 ${editingModel.id} 已保存并实时生效`);
      } else {
        await api.createAdminModel({
          id: mId.trim(),
          name: mName.trim(),
          unit_type: mUnitType,
          billing_unit: billingUnit,
          price_per_unit_cents: Math.max(1, Math.round(Number(mPriceCents))),
          description: mDesc.trim(),
          badge: mBadge.trim(),
          sort_order: Math.round(Number(mSortOrder) || 100),
          provider_type: providerType,
          channel_id: boundChannelId,
          fallback_channel_id: boundFallbackId,
          upstream_model_id: upstreamModel,
          pricing_matrix: pricingMatrix,
          supports_audio: mUnitType === 'video' ? mSupportsAudio : false,
          supported_resolutions: supportedResolutions,
          default_resolution: effectiveDefaultRes,
          quota_multipliers: quotaMultipliers,
          price_locked: mPriceLocked,
          status: mStatus,
        });
        toast.success(`新商业模型商品 ${mId.trim()} 已上架`);
      }
      setModelModalOpen(false);
      await loadCurrentTab();
    } catch (err) {
      toast.error('保存模型商品失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setBusyAction(false);
    }
  };

  const trendData = (overview?.daily_series ?? []).map((pt) => ({
    label: formatShortDate(pt.date),
    spendYuan: Number(((pt.spend_cents ?? 0) / 100).toFixed(2)),
    images: pt.images_count ?? 0,
    videoSeconds: pt.video_seconds ?? 0,
  }));

  const compatibleChannels = channels.filter(
    (c) => c.channel_type === 'both' || c.channel_type === mUnitType,
  );

  const modalUnitLabel: '张' | '条' | '秒' =
    mUnitType === 'image' ? '张' : mBillingUnit === 'per_video' ? '条' : '秒';
  const enabledModalRows = mPricingRows.filter((r) => r.enabled);
  const effectiveModalDefaultRes = enabledModalRows.some((r) => r.resolution === mDefaultResolution)
    ? mDefaultResolution
    : mUnitType === 'video' && enabledModalRows.some((r) => r.resolution === '720p')
      ? '720p'
      : (enabledModalRows[0]?.resolution ?? mDefaultResolution);
  const defaultModalPricingRow =
    enabledModalRows.find((r) => r.resolution === effectiveModalDefaultRes) ?? enabledModalRows[0];

  return (
    <AdminLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
                <ShieldAlert className="h-4 w-4" />
              </span>
              <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#0B1220]">
                平台运营与上游接入中心
              </h1>
              <Badge tone="blue">9 大商业运营面板</Badge>
            </div>
            <p className="text-xs sm:text-sm text-slate-500 mt-1">
              上游图片/视频 API 接入与拉模 · 免扣费生图/视频实测台 · 模型商品毛利管理 · 激活码批量发卡与外部商城导购 · Admin Open API
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadCurrentTab()}
            className="pf-btn-secondary py-2 px-4 text-xs self-start"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新当前视图
          </button>
        </div>

        {/* 9 Operations Navigation Panels */}
        <div className="flex flex-wrap gap-1.5 rounded-2xl bg-[#F1F4F8] p-1.5 border border-slate-900/[0.06]">
          {(
            [
              { id: 'overview', label: '1. 运营大盘', icon: Activity },
              { id: 'channels', label: '2. 上游 API 渠道', icon: Network },
              { id: 'test_studio', label: '3. 生图/视频实测', icon: FlaskConical },
              { id: 'models', label: '4. 模型商品上下架', icon: Cpu },
              { id: 'products', label: '5. 商城套餐包', icon: Package },
              { id: 'codes', label: '6. 激活码发卡中心', icon: Gift },
              { id: 'payments', label: '7. 发卡商城配置', icon: Store },
              { id: 'admin_api', label: '8. 运营开放 API', icon: Code2 },
              { id: 'governance', label: '9. 用户与审计', icon: Building2 },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-all ${
                  tab === t.id
                    ? 'bg-[#0B1220] text-white shadow-soft'
                    : 'text-slate-600 hover:bg-white/80 hover:text-[#0B1220]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        {/* PANEL 1: OVERVIEW & PROFIT DASHBOARD */}
        {tab === 'overview' && (
          <div className="space-y-6">
            {loading || !overview ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
                  <div key={i} className="pf-panel p-5 space-y-2">
                    <Skeleton className="h-4 w-28" />
                    <Skeleton className="h-8 w-36" />
                  </div>
                ))}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>商城总实收营收</span>
                      <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
                        <TrendingUp className="h-4 w-4" />
                      </span>
                    </div>
                    <div className="mt-2.5 pf-num text-2xl font-extrabold text-[#0B1220]">
                      {formatCents(overview.kpis.total_paid_revenue_cents)}
                    </div>
                    <div className="mt-1 pf-num text-xs text-slate-500">
                      推理总消耗 {formatCredits(overview.kpis.total_platform_spend_cents)}（
                      {formatCents(overview.kpis.total_platform_spend_cents)}）
                    </div>
                  </div>

                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>估算毛利 / 上游成本</span>
                      <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
                        <TrendingUp className="h-4 w-4" />
                      </span>
                    </div>
                    <div className="mt-2.5 pf-num text-2xl font-extrabold text-emerald-700">
                      {formatCents(overview.kpis.estimated_gross_profit_cents)}
                    </div>
                    <div className="mt-1 pf-num text-xs text-slate-500">
                      估算上游成本 {formatCents(overview.kpis.estimated_cost_cents)}
                    </div>
                  </div>

                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>活跃上游渠道 / 在架模型</span>
                      <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-sky-50 text-sky-600">
                        <Network className="h-4 w-4" />
                      </span>
                    </div>
                    <div className="mt-2.5 flex items-baseline justify-between">
                      <span className="pf-num text-2xl font-extrabold text-[#2563EB]">
                        {overview.kpis.active_channels_count} 渠道
                      </span>
                      <span className="pf-num text-xs font-semibold text-slate-600">
                        {overview.kpis.active_models} 款模型
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTab('channels')}
                      className="mt-1 text-xs font-semibold text-[#2563EB] hover:underline"
                    >
                      管理上游 API 接入 →
                    </button>
                  </div>

                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>发卡模式 · 激活码发卡</span>
                      <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
                        <Gift className="h-4 w-4" />
                      </span>
                    </div>
                    <div className="mt-2.5 flex items-baseline justify-between">
                      <span className="text-lg font-extrabold text-emerald-700">纯激活码模式</span>
                      <button
                        type="button"
                        onClick={() => setTab('codes')}
                        className="text-xs font-semibold text-[#2563EB] hover:underline"
                      >
                        批量发卡 →
                      </button>
                    </div>
                    <div className="mt-1 text-xs text-slate-500">
                      已注册用户账户 {overview.kpis.total_organizations} 个
                    </div>
                  </div>

                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>入驻客户机构数</span>
                      <Building2 className="h-4 w-4 text-slate-400" />
                    </div>
                    <div className="mt-2 pf-num text-2xl font-extrabold text-[#0B1220]">
                      {overview.kpis.total_organizations}
                    </div>
                  </div>

                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>全站累计生图张数</span>
                      <ImageIcon className="h-4 w-4 text-amber-600" />
                    </div>
                    <div className="mt-2 pf-num text-2xl font-extrabold text-[#0B1220]">
                      {overview.kpis.total_images_generated.toLocaleString('zh-CN')} 张
                    </div>
                  </div>

                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>全站累计视频秒数</span>
                      <Film className="h-4 w-4 text-sky-600" />
                    </div>
                    <div className="mt-2 pf-num text-2xl font-extrabold text-[#0B1220]">
                      {overview.kpis.total_video_seconds.toLocaleString('zh-CN')} 秒
                    </div>
                  </div>

                  <div className="pf-panel p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                      <span>累计推理调用总数</span>
                      <Cpu className="h-4 w-4 text-emerald-600" />
                    </div>
                    <div className="mt-2 pf-num text-2xl font-extrabold text-emerald-700">
                      {overview.kpis.total_jobs.toLocaleString('zh-CN')} 次
                    </div>
                  </div>
                </div>

                {trendData.length > 0 && (
                  <div className="pf-panel p-6">
                    <h2 className="text-base font-bold text-[#0B1220] mb-4">
                      近 14 天全站推理消耗与视频产出趋势
                    </h2>
                    <div className="h-64 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={trendData}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                          <XAxis
                            dataKey="label"
                            stroke="#94A3B8"
                            tick={{ fill: '#64748B', fontSize: 11 }}
                            axisLine={false}
                            tickLine={false}
                          />
                          <YAxis
                            stroke="#94A3B8"
                            tick={{ fill: '#64748B', fontSize: 11 }}
                            axisLine={false}
                            tickLine={false}
                            width={48}
                          />
                          <Tooltip
                            contentStyle={{
                              backgroundColor: '#FFFFFF',
                              border: '1px solid rgba(15, 23, 42, 0.10)',
                              borderRadius: '14px',
                              boxShadow: '0 12px 28px -8px rgba(15, 23, 42, 0.16)',
                              fontSize: '12px',
                              color: '#0B1220',
                            }}
                          />
                          <Area
                            type="monotone"
                            dataKey="spendYuan"
                            name="推理消耗 (元)"
                            stroke="#2563EB"
                            fill="#2563EB"
                            fillOpacity={0.14}
                            strokeWidth={2.2}
                          />
                          <Area
                            type="monotone"
                            dataKey="videoSeconds"
                            name="生成视频 (秒)"
                            stroke="#059669"
                            fill="#059669"
                            fillOpacity={0.12}
                            strokeWidth={2}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* PANEL 2: UPSTREAM API CHANNELS */}
        {tab === 'channels' && (
          <AdminChannelsPanel
            channels={channels}
            onRefresh={loadCurrentTab}
            onSyncCompleted={refreshCatalogAfterSync}
          />
        )}

        {/* PANEL 3: ADMIN FREE IMAGE/VIDEO TEST STUDIO */}
        {tab === 'test_studio' && (
          <AdminTestStudioPanel
            channels={channels}
            models={models}
            onRefreshChannels={loadCurrentTab}
            onSyncAll={handleSyncAllFromUpstream}
            syncingAll={syncingUpstreamAll}
          />
        )}

        {/* PANEL 4: MODEL PRODUCTS WITH CHANNEL BINDING & MARGIN */}
        {tab === 'models' && (
          <div className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-[#0B1220]">模型商品上下架与上游渠道绑定</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  1 积分 = 1 分（¥0.01），支持视频按条固定（Veo 3.1）与按秒分档（Omni / MiniMax）双计费模式，视频全站 2~8 秒封顶；自动同步的上游模型支持手动改价锁价。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 self-start">
                <button
                  type="button"
                  disabled={syncingUpstreamAll}
                  onClick={() => void handleSyncAllFromUpstream()}
                  className="pf-btn-blue py-2 text-xs"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncingUpstreamAll ? 'animate-spin' : ''}`} />
                  {syncingUpstreamAll ? '正在同步上游...' : '立即从上游同步'}
                </button>
                <button type="button" onClick={openCreateModel} className="pf-btn-primary py-2 text-xs">
                  <Plus className="h-4 w-4" />
                  上架新模型商品
                </button>
              </div>
            </div>

            <div className="pf-panel overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                    <tr>
                      <th className="px-5 py-3 font-semibold">模型商品 / ID</th>
                      <th className="px-4 py-3 font-semibold">计费维度</th>
                      <th className="px-4 py-3 font-semibold">对外积分 / 售价</th>
                      <th className="px-4 py-3 font-semibold">绑定上游渠道 / 上游模型</th>
                      <th className="px-4 py-3 font-semibold">预计毛利</th>
                      <th className="px-4 py-3 font-semibold">状态 / 销量</th>
                      <th className="px-5 py-3 font-semibold text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {models.map((m) => {
                      const boundCh = channels.find((c) => c.id === m.channel_id);
                      const cost = m.channel_cost_per_unit_cents ?? boundCh?.cost_per_unit_cents ?? 0;
                      const profit = m.price_per_unit_cents - cost;
                      const margin =
                        m.price_per_unit_cents > 0
                          ? Math.round((profit / m.price_per_unit_cents) * 100)
                          : 0;
                      const unitLabel = getModelUnitLabel(m);
                      const resolutions = getModelResolutions(m);
                      const defaultRes = m.default_resolution || resolutions[0];

                      return (
                        <tr key={m.id} className="hover:bg-[#F8F9FB]">
                          <td className="px-5 py-3.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-bold text-[#0B1220]">{m.name}</span>
                              {m.badge && <Badge tone="slate">{m.badge}</Badge>}
                              {m.auto_synced && <Badge tone="cyan">自动同步</Badge>}
                              {m.price_locked && <Badge tone="amber">已锁价</Badge>}
                            </div>
                            <div className="font-mono text-[11px] text-slate-400 mt-0.5">{m.id}</div>
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap">
                            {m.unit_type === 'image' ? (
                              <Badge tone="blue">图像 · 按张</Badge>
                            ) : isPerVideoModel(m) ? (
                              <Badge tone="emerald">视频 · 按条</Badge>
                            ) : (
                              <Badge tone="cyan">视频 · 按秒</Badge>
                            )}
                            <div className="text-[11px] text-slate-400 mt-1 pf-num">
                              默认 {defaultRes}
                              {m.unit_type === 'video' ? ' · 2~8秒封顶' : ''}
                            </div>
                          </td>
                          <td className="px-4 py-3.5 pf-num">
                            <div className="font-bold text-[#0B1220]">
                              {formatUnitCredits(m.price_per_unit_cents, m.unit_type, unitLabel)}
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              折合 {formatUnitPrice(m.price_per_unit_cents, m.unit_type, unitLabel)}
                            </div>
                            <div className="mt-1 flex flex-wrap gap-1">
                              {resolutions.map((res) => {
                                const audioPrice = getModelUnitPriceCents(m, res, true);
                                const silentPrice = getModelUnitPriceCents(m, res, false);
                                const showPair =
                                  m.unit_type === 'video' &&
                                  m.supports_audio !== false &&
                                  silentPrice !== audioPrice;
                                const isDefaultRes = res === defaultRes;
                                return (
                                  <span
                                    key={res}
                                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                      isDefaultRes
                                        ? 'bg-[#EEF2FF] text-[#1D4ED8] border border-[#C7D2FE]'
                                        : 'bg-[#F1F4F8] text-slate-600'
                                    }`}
                                  >
                                    {res}: {audioPrice} 积分
                                    {showPair ? `/${silentPrice}` : ''}
                                    {isDefaultRes && (
                                      <span className="text-[9px] font-bold text-[#2563EB]">默认</span>
                                    )}
                                  </span>
                                );
                              })}
                            </div>
                          </td>
                          <td className="px-4 py-3.5">
                            {boundCh || m.channel_name ? (
                              <div>
                                <div className="text-[#0B1220] font-semibold">
                                  {boundCh?.name || m.channel_name}
                                </div>
                                <div className="font-mono text-[11px] text-slate-500">
                                  {m.upstream_model_id || m.id}
                                  {m.fallback_channel_id ? ' · 含备选灾备' : ''}
                                </div>
                              </div>
                            ) : (
                              <span className="text-slate-500 font-mono">内置高保真引擎 (builtin)</span>
                            )}
                          </td>
                          <td className="px-4 py-3.5 pf-num whitespace-nowrap">
                            <div
                              className={
                                profit >= 0
                                  ? 'text-emerald-700 font-bold'
                                  : 'text-rose-600 font-bold'
                              }
                            >
                              {formatCents(profit)} / {unitLabel} ({margin}%)
                            </div>
                            <div className="text-[11px] text-slate-400">成本 {formatCents(cost)}</div>
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap">
                            <Badge tone={m.status === 'active' ? 'emerald' : 'slate'}>
                              {m.status === 'active'
                                ? '在售上架'
                                : m.auto_synced
                                  ? '上游暂离自动下架'
                                  : '已下架'}
                            </Badge>
                            <div className="pf-num text-[11px] text-slate-400 mt-1">
                              调用 {m.sales_count ?? 0} 次
                            </div>
                          </td>
                          <td className="px-5 py-3.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => openEditModel(m)}
                              className="pf-btn-secondary py-1.5 px-3 text-xs whitespace-nowrap"
                            >
                              <SlidersHorizontal className="h-3.5 w-3.5" />
                              绑定 / 调价
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* PANEL 5: STORE PACKAGES */}
        {tab === 'products' && (
          <AdminProductsPanel products={products} models={models} onRefresh={loadCurrentTab} />
        )}

        {/* PANEL 6: ACTIVATION CODES ISSUANCE CENTER */}
        {tab === 'codes' && <AdminCodesPanel products={products} />}

        {/* PANEL 7: EXTERNAL SHOP & REDEEM GUIDE CONFIG */}
        {tab === 'payments' && (
          <AdminPaymentConfigPanel configs={paymentConfigs} onRefresh={loadCurrentTab} />
        )}

        {/* PANEL 8: ADMIN OPEN API & KEYS */}
        {tab === 'admin_api' && (
          <AdminApiPanel apiKeys={adminApiKeys} onRefresh={loadCurrentTab} />
        )}

        {/* PANEL 9: GOVERNANCE (USERS / AUDIT) */}
        {tab === 'governance' && (
          <div className="space-y-4">
            <div className="inline-flex flex-wrap rounded-2xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1 text-xs">
              {(
                [
                  { id: 'orgs', label: '客户账户与三资产治理', icon: Building2 },
                  { id: 'audit', label: '全站安全审计日志', icon: FileSearch },
                ] as const
              ).map((sub) => {
                const Icon = sub.icon;
                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setGovTab(sub.id)}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 font-semibold transition-all ${
                      govTab === sub.id
                        ? 'bg-white text-[#0B1220] shadow-soft'
                        : 'text-slate-600 hover:text-[#0B1220]'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {sub.label}
                  </button>
                );
              })}
            </div>

            {govTab === 'orgs' && (
              <div className="pf-panel overflow-hidden">
                <div className="border-b border-slate-200/80 px-5 py-4">
                  <h2 className="text-base font-bold text-[#0B1220]">客户机构列表与资产治理</h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                      <tr>
                        <th className="px-5 py-3 font-semibold">机构名称 / 主账号</th>
                        <th className="px-4 py-3 font-semibold">可用积分 / 余额</th>
                        <th className="px-4 py-3 font-semibold">剩余图片 / 视频额度</th>
                        <th className="px-4 py-3 font-semibold">协议折扣</th>
                        <th className="px-4 py-3 font-semibold">状态</th>
                        <th className="px-5 py-3 font-semibold text-right">治理操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {orgs.map((o) => (
                        <tr key={o.id} className="hover:bg-[#F8F9FB]">
                          <td className="px-5 py-3.5">
                            <div className="font-bold text-[#0B1220]">{o.name}</div>
                            <div className="font-mono text-[11px] text-slate-500">
                              {o.owner_email || o.id}
                            </div>
                          </td>
                          <td className="px-4 py-3.5 pf-num">
                            <div className="font-bold text-[#0B1220]">{formatCredits(o.balance_cents)}</div>
                            <div className="text-[11px] text-slate-400">{formatCents(o.balance_cents)}</div>
                          </td>
                          <td className="px-4 py-3.5 pf-num text-slate-700 font-medium">
                            <span>{o.image_quota_remaining} 张</span>
                            <span className="mx-1.5 text-slate-300">/</span>
                            <span className="text-sky-700 font-semibold">{o.video_seconds_remaining} 秒</span>
                          </td>
                          <td className="px-4 py-3.5">
                            <Badge tone="blue">{formatDiscountBps(o.discount_bps)}</Badge>
                          </td>
                          <td className="px-4 py-3.5">
                            <Badge tone={o.status === 'active' ? 'emerald' : 'rose'}>
                              {o.status === 'active' ? '正常' : '已暂停'}
                            </Badge>
                          </td>
                          <td className="px-5 py-3.5 text-right whitespace-nowrap space-x-2">
                            <button
                              type="button"
                              onClick={() => {
                                setDiscountOrg(o);
                                setDiscountBpsInput(o.discount_bps);
                              }}
                              className="pf-btn-secondary py-1 px-2.5 text-xs"
                            >
                              折扣
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setAdjustOrg(o);
                                setAdjustYuan('100');
                                setAdjustReason('');
                              }}
                              className="pf-btn-secondary py-1 px-2.5 text-xs"
                            >
                              人工调账
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleToggleOrgStatus(o)}
                              className={`py-1 px-2.5 text-xs ${
                                o.status === 'active' ? 'pf-btn-danger' : 'pf-btn-secondary'
                              }`}
                            >
                              {o.status === 'active' ? '暂停' : '启用'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {govTab === 'audit' && (
              <div className="pf-panel overflow-hidden">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
                  <h2 className="text-base font-bold text-[#0B1220]">全站安全审计日志检索</h2>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={auditActionFilter}
                      onChange={(e) => setAuditActionFilter(e.target.value)}
                      placeholder="按 action 筛选（如 channel / order）..."
                      className="pf-input py-1.5 text-xs w-60"
                    />
                    <button
                      type="button"
                      onClick={() => void loadCurrentTab()}
                      className="pf-btn-secondary py-1.5 px-3 text-xs"
                    >
                      检索
                    </button>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                      <tr>
                        <th className="px-5 py-3 font-semibold">时间</th>
                        <th className="px-4 py-3 font-semibold">操作事件</th>
                        <th className="px-4 py-3 font-semibold">机构 / 操作人</th>
                        <th className="px-4 py-3 font-semibold">IP</th>
                        <th className="px-5 py-3 font-semibold">脱敏详情</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {auditLogs.map((log) => {
                        const meta = log.metadata ?? log.details;
                        return (
                          <tr key={log.id} className="hover:bg-[#F8F9FB]">
                            <td className="px-5 py-3 whitespace-nowrap pf-num text-slate-500">
                              {formatDateTime(log.created_at)}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              <Badge tone="blue">{log.action}</Badge>
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap font-medium text-[#0B1220]">
                              {log.actor_email || log.org_name || log.org_id || '系统'}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap font-mono text-slate-500">
                              {log.ip_address || '—'}
                            </td>
                            <td className="px-5 py-3 max-w-md font-mono text-[11px] text-slate-500 break-all">
                              {typeof meta === 'string' ? meta : meta ? JSON.stringify(meta) : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Discount Modal */}
      <Modal
        open={Boolean(discountOrg)}
        onClose={() => setDiscountOrg(null)}
        title={`设置机构协议折扣：${discountOrg?.name ?? ''}`}
        subtitle="万分比 bps 表示（10000 = 标准原价，9000 = 9折，范围 1000 ~ 10000）"
      >
        <form onSubmit={handleSaveOrgDiscount} className="space-y-4">
          <div>
            <label className="pf-label" htmlFor="org_bps">
              折扣系数 (bps)
            </label>
            <input
              id="org_bps"
              type="number"
              min={1000}
              max={10000}
              step={100}
              value={discountBpsInput}
              onChange={(e) => setDiscountBpsInput(Number(e.target.value))}
              className="pf-input pf-num"
            />
            <p className="text-xs text-slate-500 mt-1.5">
              当前预览：<strong className="text-[#1D4ED8]">{formatDiscountBps(discountBpsInput)}</strong>
            </p>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200/80">
            <button type="button" onClick={() => setDiscountOrg(null)} className="pf-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={busyAction} className="pf-btn-primary">
              保存协议折扣
            </button>
          </div>
        </form>
      </Modal>

      {/* Balance Adjustment Modal */}
      <Modal
        open={Boolean(adjustOrg)}
        onClose={() => setAdjustOrg(null)}
        title={`机构余额人工调账：${adjustOrg?.name ?? ''}`}
        subtitle="原子写入双录账本与审计日志，扣款强制校验余额不得为负"
      >
        <form onSubmit={handleSubmitAdjustBalance} className="space-y-4">
          <div className="rounded-xl bg-[#F8F9FB] border border-slate-200 px-3.5 py-2.5 text-xs flex justify-between">
            <span className="text-slate-500">当前机构可用积分 / 余额</span>
            <span className="pf-num font-bold text-[#0B1220]">
              {formatCredits(adjustOrg?.balance_cents)}（{formatCents(adjustOrg?.balance_cents)}）
            </span>
          </div>
          <div>
            <label className="pf-label" htmlFor="adj_yuan">
              调账金额（元，正数加款，负数扣减）
            </label>
            <input
              id="adj_yuan"
              type="number"
              step="0.01"
              required
              value={adjustYuan}
              onChange={(e) => setAdjustYuan(e.target.value)}
              className="pf-input pf-num"
            />
            <p className="text-[11px] pf-num font-semibold text-[#1D4ED8] mt-1">
              折合积分：{formatCredits(Math.round(Number(adjustYuan || 0) * 100), true)}（1 元 = 100 积分）
            </p>
          </div>
          <div>
            <label className="pf-label" htmlFor="adj_reason">
              调账审计原因（必填）
            </label>
            <input
              id="adj_reason"
              type="text"
              required
              value={adjustReason}
              onChange={(e) => setAdjustReason(e.target.value)}
              placeholder="例：线下合同预付款入账 / SLA 补偿"
              className="pf-input"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200/80">
            <button type="button" onClick={() => setAdjustOrg(null)} className="pf-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={busyAction} className="pf-btn-primary">
              确认执行调账
            </button>
          </div>
        </form>
      </Modal>

      {/* Model Create / Edit Modal with Channel Binding, Pricing Matrix & Margin Preview */}
      <Modal
        open={modelModalOpen}
        onClose={() => setModelModalOpen(false)}
        title={editingModel ? `配置模型商品：${editingModel.id}` : '上架新商业模型商品'}
        subtitle="配置各分辨率精确分价、原生音频/无声双轨单价、资源包折算倍率及上游渠道绑定"
        maxWidthClass="max-w-3xl"
        noBodyScroll
      >
        <form onSubmit={handleSaveModel} className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 space-y-4">
          {!editingModel && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="pf-label" htmlFor="m_id">
                  模型唯一 ID (slug)
                </label>
                <input
                  id="m_id"
                  type="text"
                  required
                  value={mId}
                  onChange={(e) => setMId(e.target.value)}
                  placeholder="gpt-image-3"
                  className="pf-input font-mono text-xs"
                />
              </div>
              <div>
                <label className="pf-label" htmlFor="m_unit">
                  计费维度
                </label>
                <select
                  id="m_unit"
                  value={mUnitType}
                  onChange={(e) => {
                    const nextType = e.target.value as 'image' | 'video';
                    setMUnitType(nextType);
                    if (nextType === 'image') {
                      setMBillingUnit('per_image');
                      setMPriceCents(20);
                      setMDefaultResolution('1024x1024');
                      setMSupportsAudio(false);
                      setMPricingRows(buildDefaultPricingRows('image', 20, 'per_image'));
                    } else {
                      setMBillingUnit('per_video');
                      setMPriceCents(10);
                      setMDefaultResolution('720p');
                      setMSupportsAudio(true);
                      setMPricingRows(buildDefaultPricingRows('video', 10, 'per_video'));
                    }
                  }}
                  className="pf-select"
                >
                  <option value="image">图像（按张计费）</option>
                  <option value="video">视频（按条固定 / 按秒分档）</option>
                </select>
              </div>
            </div>
          )}

          {mUnitType === 'video' && (
            <div>
              <label className="pf-label" htmlFor="m_billing_unit">
                视频计费模式 (billing_unit)
              </label>
              <select
                id="m_billing_unit"
                value={mBillingUnit === 'per_video' ? 'per_video' : 'per_second'}
                onChange={(e) => {
                  const nextBilling = e.target.value as 'per_video' | 'per_second';
                  setMBillingUnit(nextBilling);
                  if (!editingModel) {
                    const nextBase = nextBilling === 'per_video' ? 10 : 3;
                    setMPriceCents(nextBase);
                    setMDefaultResolution('720p');
                    setMPricingRows(buildDefaultPricingRows('video', nextBase, nextBilling));
                  }
                }}
                className="pf-select text-xs"
              >
                <option value="per_video">
                  按条固定 (per_video) — 单条视频固定扣积分（如 Veo 3.1 Lite/Fast/Quality，2~8 秒同价）
                </option>
                <option value="per_second">
                  按秒计费 (per_second) — 按秒数 × 分辨率结算（如 Omni 1.2 Flash / MiniMax H3，上限 8 秒）
                </option>
              </select>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="pf-label" htmlFor="m_name">
                模型商品名称
              </label>
              <input
                id="m_name"
                type="text"
                required
                value={mName}
                onChange={(e) => setMName(e.target.value)}
                className="pf-input"
              />
            </div>
            <div>
              <label className="pf-label" htmlFor="m_badge">
                商城角标（可选）
              </label>
              <input
                id="m_badge"
                type="text"
                value={mBadge}
                onChange={(e) => setMBadge(e.target.value)}
                placeholder="旗舰 / 热卖 / 4K"
                className="pf-input"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="pf-label" htmlFor="m_price">
                基准对外积分（分 / {modalUnitLabel}）
              </label>
              <input
                id="m_price"
                type="number"
                min={1}
                required
                value={mPriceCents}
                onChange={(e) => setMPriceCents(Number(e.target.value))}
                className="pf-input pf-num"
              />
              <p className="text-[11px] pf-num font-semibold text-[#1D4ED8] mt-1">
                前台展示：{formatUnitCredits(mPriceCents, mUnitType, modalUnitLabel)}（折合{' '}
                {formatUnitPrice(mPriceCents, mUnitType, modalUnitLabel)}，1 积分 = 1 分）
              </p>
            </div>
            <div>
              <label className="pf-label" htmlFor="m_status">
                上下架状态
              </label>
              <select
                id="m_status"
                value={mStatus}
                onChange={(e) => setMStatus(e.target.value as 'active' | 'inactive')}
                className="pf-select"
              >
                <option value="active">商城上架 (active)</option>
                <option value="inactive">商城下架 (inactive)</option>
              </select>
            </div>
            <div>
              <label className="pf-label" htmlFor="m_sort">
                商城排序权重
              </label>
              <input
                id="m_sort"
                type="number"
                value={mSortOrder}
                onChange={(e) => setMSortOrder(Number(e.target.value))}
                className="pf-input pf-num"
              />
            </div>
          </div>

          {/* Per-Resolution Exact Pricing Matrix Editor */}
          <div className="rounded-2xl border border-slate-200 bg-[#F8F9FB] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-bold text-[#0B1220]">
                  分辨率精确分价与定向包折算倍率矩阵
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  勾选支持的分辨率档位（如 Lite 模型可关闭 4K），精确配置各档位单价（分）与额度包折算倍率
                </p>
              </div>
              {mUnitType === 'video' && (
                <label className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-semibold text-[#0B1220] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mSupportsAudio}
                    onChange={(e) => setMSupportsAudio(e.target.checked)}
                    className="accent-[#2563EB]"
                  />
                  支持含原生音频 / 无声双轨计价
                </label>
              )}
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                  <tr>
                    <th className="px-3 py-2 font-semibold">启用 / 分辨率</th>
                    <th className="px-3 py-2 font-semibold text-center">默认</th>
                    <th className="px-3 py-2 font-semibold">
                      {mUnitType === 'image'
                        ? `单${modalUnitLabel}积分（分/${modalUnitLabel}）`
                        : mSupportsAudio
                          ? `含音频积分（分/${modalUnitLabel}）`
                          : `单${modalUnitLabel}积分（分/${modalUnitLabel}）`}
                    </th>
                    {mUnitType === 'video' && mSupportsAudio && (
                      <th className="px-3 py-2 font-semibold">无声积分（分/{modalUnitLabel}）</th>
                    )}
                    <th className="px-3 py-2 font-semibold">额度包折算倍率</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {mPricingRows.map((row) => (
                    <tr
                      key={row.resolution}
                      className={row.enabled ? 'bg-white' : 'bg-slate-50/70 opacity-60'}
                    >
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={row.enabled}
                            onChange={(e) =>
                              updatePricingRow(row.resolution, { enabled: e.target.checked })
                            }
                            className="accent-[#2563EB]"
                          />
                          <div>
                            <div className="pf-num font-bold text-[#0B1220]">{row.resolution}</div>
                            <div className="text-[10px] text-slate-400">{row.label}</div>
                          </div>
                        </label>
                      </td>
                      <td className="px-3 py-2 text-center">
                        <input
                          type="radio"
                          name="m_default_res"
                          disabled={!row.enabled}
                          checked={row.enabled && effectiveModalDefaultRes === row.resolution}
                          onChange={() => setMDefaultResolution(row.resolution)}
                          aria-label={`设为默认分辨率 ${row.resolution}`}
                          className="accent-[#2563EB] cursor-pointer disabled:cursor-not-allowed"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={1}
                            disabled={!row.enabled}
                            value={row.priceCents}
                            onChange={(e) =>
                              updatePricingRow(row.resolution, {
                                priceCents: Math.max(1, Number(e.target.value) || 1),
                              })
                            }
                            className="pf-input pf-num py-1.5 text-xs w-24"
                          />
                          <span className="pf-num text-[11px] text-slate-500 whitespace-nowrap">
                            {row.priceCents} 积分 ({formatCents(row.priceCents)})
                          </span>
                        </div>
                      </td>
                      {mUnitType === 'video' && mSupportsAudio && (
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              min={1}
                              disabled={!row.enabled}
                              value={row.silentCents}
                              onChange={(e) =>
                                updatePricingRow(row.resolution, {
                                  silentCents: Math.max(1, Number(e.target.value) || 1),
                                })
                              }
                              className="pf-input pf-num py-1.5 text-xs w-24"
                            />
                            <span className="pf-num text-[11px] text-emerald-700 whitespace-nowrap">
                              {row.silentCents} 积分 ({formatCents(row.silentCents)})
                            </span>
                          </div>
                        </td>
                      )}
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          step="0.01"
                          min={0.1}
                          disabled={!row.enabled}
                          value={row.quotaMultiplier}
                          onChange={(e) =>
                            updatePricingRow(row.resolution, {
                              quotaMultiplier: Math.max(0.1, Number(e.target.value) || 0.1),
                            })
                          }
                          className="pf-input pf-num py-1.5 text-xs w-20"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {defaultModalPricingRow && (
              <div className="rounded-xl border border-[#C7D2FE] bg-[#EEF2FF]/70 px-3.5 py-2.5 text-[11px] text-[#1D4ED8] font-medium pf-num">
                {mUnitType === 'image' ? (
                  <>
                    前台预估对照：默认 {defaultModalPricingRow.resolution} 单张 ={' '}
                    <strong>{defaultModalPricingRow.priceCents} 积分</strong>，4 张 ={' '}
                    <strong>{defaultModalPricingRow.priceCents * 4} 积分</strong>
                  </>
                ) : mBillingUnit === 'per_video' ? (
                  <>
                    前台预估对照：默认 {defaultModalPricingRow.resolution} 单条固定{' '}
                    <strong>{defaultModalPricingRow.priceCents} 积分</strong>（2~8 秒同价），4 版本 ={' '}
                    <strong>{defaultModalPricingRow.priceCents * 4} 积分</strong>
                  </>
                ) : (
                  <>
                    前台预估对照：默认 {defaultModalPricingRow.resolution} 8 秒单条 ={' '}
                    <strong>{defaultModalPricingRow.priceCents * 8} 积分</strong>，8 秒 × 4 版本 ={' '}
                    <strong>{defaultModalPricingRow.priceCents * 8 * 4} 积分</strong>
                  </>
                )}
              </div>
            )}

            <label className="inline-flex items-center gap-2 text-xs font-medium text-[#0B1220] cursor-pointer">
              <input
                type="checkbox"
                checked={mPriceLocked}
                onChange={(e) => setMPriceLocked(e.target.checked)}
                className="accent-[#2563EB]"
              />
              锁定当前积分定价，防止上游自动同步覆盖
            </label>
          </div>

          {/* Upstream Channel Binding Section */}
          <div className="rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/60 p-4 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold text-[#1D4ED8]">上游 API 渠道路由与故障转移</span>
              <span className="pf-num font-bold text-emerald-700">
                预计毛利：{formatCents(liveProfitCents)} / {modalUnitLabel}（毛利率 {liveMarginPct}%）
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="pf-label" htmlFor="m_ch">
                  主上游 API 渠道
                </label>
                <select
                  id="m_ch"
                  value={mChannelId}
                  onChange={(e) => setMChannelId(e.target.value)}
                  className="pf-select text-xs"
                >
                  <option value="">内置高保真渲染引擎 (builtin)</option>
                  {compatibleChannels.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      {ch.name}（成本 {formatCents(ch.cost_per_unit_cents)}）
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="pf-label" htmlFor="m_fb">
                  故障转移备选渠道（可选）
                </label>
                <select
                  id="m_fb"
                  value={mFallbackChannelId}
                  onChange={(e) => setMFallbackChannelId(e.target.value)}
                  className="pf-select text-xs"
                >
                  <option value="">不设置备选渠道</option>
                  {compatibleChannels
                    .filter((ch) => ch.id !== mChannelId)
                    .map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.name}（成本 {formatCents(ch.cost_per_unit_cents)}）
                      </option>
                    ))}
                </select>
              </div>
            </div>

            {mChannelId && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="pf-label mb-0" htmlFor="m_up_model">
                    上游真实模型 ID（发送至上游请求体 {'{{model}}'} 参数）
                  </label>
                  <button
                    type="button"
                    disabled={refreshingBoundModels}
                    onClick={() => void handleRefreshBoundChannelModels()}
                    className="inline-flex items-center gap-1 rounded-full border border-[#C7D2FE] bg-white px-2.5 py-0.5 text-[11px] font-semibold text-[#1D4ED8] hover:bg-[#EEF2FF] transition-colors disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${refreshingBoundModels ? 'animate-spin' : ''}`} />
                    {refreshingBoundModels ? '刷新中...' : '刷新上游模型'}
                  </button>
                </div>
                <input
                  id="m_up_model"
                  type="text"
                  value={mUpstreamModelId}
                  onChange={(e) => setMUpstreamModelId(e.target.value)}
                  placeholder="例：gpt-image-2 / gpt-image-1 / dall-e-3 / kling-v1.6 / gen3a_turbo"
                  className="pf-input font-mono text-xs"
                />
                {selectedPrimaryChannel &&
                  selectedPrimaryChannel.discovered_models &&
                  selectedPrimaryChannel.discovered_models.length > 0 && (
                    <div className="rounded-xl border border-slate-200/80 bg-white p-2.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-slate-500">
                          快捷点选该渠道已拉取模型（{selectedPrimaryChannel.discovered_models.length} 个）：
                        </span>
                        {selectedPrimaryChannel.discovered_models.length > 8 && (
                          <input
                            type="text"
                            value={boundModelSearch}
                            onChange={(e) => setBoundModelSearch(e.target.value)}
                            placeholder="筛选模型..."
                            className="rounded-lg border border-slate-200 bg-[#F8F9FB] px-2 py-0.5 text-[11px] text-[#0B1220] w-36 focus:border-[#2563EB] focus:outline-none"
                          />
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                        {selectedPrimaryChannel.discovered_models
                          .filter((id) =>
                            !boundModelSearch.trim()
                              ? true
                              : id.toLowerCase().includes(boundModelSearch.trim().toLowerCase()),
                          )
                          .map((modelId) => {
                            const active = mUpstreamModelId === modelId;
                            return (
                              <button
                                key={modelId}
                                type="button"
                                onClick={() => setMUpstreamModelId(modelId)}
                                className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold transition-all ${
                                  active
                                    ? 'border-[#2563EB] bg-[#2563EB] text-white shadow-soft'
                                    : 'border-slate-200 bg-[#F8F9FB] text-slate-700 hover:border-[#2563EB]/50 hover:bg-[#EEF2FF] hover:text-[#1D4ED8]'
                                }`}
                              >
                                {modelId}
                              </button>
                            );
                          })}
                      </div>
                    </div>
                  )}
              </div>
            )}
          </div>

          <div>
            <label className="pf-label" htmlFor="m_desc">
              商品卖点描述（至少 4 个字符）
            </label>
            <textarea
              id="m_desc"
              rows={2}
              required
              minLength={4}
              value={mDesc}
              onChange={(e) => setMDesc(e.target.value)}
              className="pf-input resize-none"
            />
          </div>
          </div>

          <div className="shrink-0 flex justify-end gap-2 px-6 py-4 border-t border-slate-200/80 bg-[#F8F9FB]">
            <button type="button" onClick={() => setModelModalOpen(false)} className="pf-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={busyAction} className="pf-btn-primary">
              {busyAction ? '保存中...' : '保存模型商品配置'}
            </button>
          </div>
        </form>
      </Modal>
    </AdminLayout>
  );
}
