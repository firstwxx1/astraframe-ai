import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  Clapperboard,
  Download,
  ExternalLink,
  FileText,
  Film,
  Gift,
  History,
  Image as ImageIcon,
  Layers,
  Loader2,
  Package,
  RefreshCw,
  Wallet,
} from 'lucide-react';
import { ConsoleLayout } from '@/components/layout/ConsoleLayout';
import { CheckoutModal } from '@/components/store/CheckoutModal';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { EmptyState, Skeleton } from '@/components/ui/Skeleton';
import { useAuth } from '@/context/AuthContext';
import { usePublicConfig } from '@/context/PublicConfigContext';
import { useToast } from '@/context/ToastContext';
import {
  filterActiveAllowedItems,
  formatLiveUniversalScope,
  formatSyncTimeLabel,
  useLiveStore,
  type ModelCatalogDiff,
} from '@/hooks/useLiveModels';
import { api, ApiError } from '@/lib/api';
import {
  formatAllowedModelsSummary,
  formatCredits,
  formatDateTime,
  formatDiscountBps,
  getLedgerTypeMeta,
  getProductTypeLabel,
} from '@/lib/format';
import type {
  BillingSummary,
  LedgerEntry,
  RedeemCodeResult,
  UserRedemptionRecord,
} from '@/types/api';

type BillingTab = 'history' | 'packages' | 'ledger';

const LEDGER_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'redeem', label: '兑换码' },
  { id: 'quota_grant', label: '套餐到账' },
  { id: 'quota_image_charge', label: '生图抵扣' },
  { id: 'quota_video_charge', label: '视频抵扣' },
  { id: 'image_charge', label: '生图扣积分' },
  { id: 'video_charge', label: '视频扣积分' },
  { id: 'admin_adjust', label: '积分调整' },
];

function sanitizeExternalHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function BillingPage() {
  const { refreshAuth, updateOrgBalances } = useAuth();
  const publicCfg = usePublicConfig();
  const toast = useToast();

  const [tab, setTab] = useState<BillingTab>('history');
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  const [redemptions, setRedemptions] = useState<UserRedemptionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingRedemptions, setLoadingRedemptions] = useState(false);

  const [checkoutProductId, setCheckoutProductId] = useState<string | null>(null);

  // Redemption form state
  const [redeemInput, setRedeemInput] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [lastRedeemSuccess, setLastRedeemSuccess] = useState<RedeemCodeResult | null>(null);

  // Ledger state
  const [ledgerType, setLedgerType] = useState('all');
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [loadingLedger, setLoadingLedger] = useState(false);

  const loadBillingData = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      if (!silent) setLoading(true);
      try {
        const [sum, reds] = await Promise.all([
          api.getBillingSummary(),
          api.getMyRedemptions().catch(() => [] as UserRedemptionRecord[]),
        ]);
        setSummary(sum);
        setRedemptions(reds);
        updateOrgBalances(sum.balance_cents, sum.frozen_cents, {
          image_quota_remaining: sum.image_quota_remaining,
          video_seconds_remaining: sum.video_seconds_remaining,
          video_seconds_frozen: sum.video_seconds_frozen,
          quota_buckets: sum.quota_buckets,
        });
      } catch (err) {
        if (!silent) {
          toast.error('加载账户资产失败', err instanceof Error ? err.message : undefined);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [toast, updateOrgBalances],
  );

  const loadRedemptions = useCallback(async () => {
    setLoadingRedemptions(true);
    try {
      const list = await api.getMyRedemptions();
      setRedemptions(list);
    } catch (err) {
      toast.error('获取兑换记录失败', err instanceof Error ? err.message : undefined);
    } finally {
      setLoadingRedemptions(false);
    }
  }, [toast]);

  const handleStoreCatalogChange = useCallback(
    (diff: ModelCatalogDiff) => {
      void loadBillingData({ silent: true });
      toast.info('模型与套餐目录已自动同步', diff.summary);
    },
    [loadBillingData, toast],
  );

  const {
    models: liveModels,
    imageModels: liveImageModels,
    videoModels: liveVideoModels,
    products,
    paymentMethods,
    loading: loadingStore,
    syncing: syncingStore,
    lastSyncedAt,
    refresh: refreshStore,
  } = useLiveStore({
    intervalMs: 30_000,
    onCatalogChange: handleStoreCatalogChange,
  });

  const checkoutProduct = useMemo(
    () => (checkoutProductId ? products.find((p) => p.id === checkoutProductId) ?? null : null),
    [products, checkoutProductId],
  );

  const universalScopeLabel = formatLiveUniversalScope(
    liveImageModels.length,
    liveVideoModels.length,
  );

  const shopName =
    paymentMethods?.card_redeem?.shop_name ||
    publicCfg.redeemShop?.shopName ||
    '合作商城';
  const safeShopBuyUrl = sanitizeExternalHttpUrl(
    paymentMethods?.card_redeem?.buy_url || publicCfg.redeemShop?.buyUrl,
  );

  const loadLedger = useCallback(
    async (typeFilter: string) => {
      setLoadingLedger(true);
      try {
        const res = await api.getBillingLedger({ type: typeFilter, limit: 100 });
        setLedgerEntries(res.entries);
      } catch (err) {
        toast.error('获取积分收支明细失败', err instanceof Error ? err.message : undefined);
      } finally {
        setLoadingLedger(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void loadBillingData();
  }, [loadBillingData]);

  useEffect(() => {
    if (tab === 'ledger') void loadLedger(ledgerType);
  }, [tab, ledgerType, loadLedger]);

  const handleRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    setRedeemError(null);
    const normalized = redeemInput.replace(/\s+/g, '').toUpperCase();
    if (!normalized) {
      setRedeemError('请输入兑换码');
      toast.warning('请输入兑换码');
      return;
    }

    setRedeeming(true);
    try {
      const res = await api.redeemCode(normalized);
      updateOrgBalances(res.balanceAfterCents, undefined, {
        image_quota_remaining: res.imageQuotaRemaining,
        video_seconds_remaining: res.videoSecondsRemaining,
        quota_buckets: res.quotaBuckets,
      });
      setRedeemInput('');
      setLastRedeemSuccess(res);

      const parts: string[] = [];
      if (res.grantImageUnits > 0) parts.push(`${res.grantImageUnits.toLocaleString('zh-CN')} 张生图`);
      if (res.grantVideoSeconds > 0) parts.push(`${res.grantVideoSeconds.toLocaleString('zh-CN')} 秒视频`);
      if (res.creditedCents > 0) parts.push(formatCredits(res.creditedCents));

      toast.success(
        `兑换码 ${res.code} 核销成功`,
        parts.length > 0 ? `已到账 ${parts.join(' + ')}` : '积分权益已实时入账',
      );
      await Promise.all([loadBillingData({ silent: true }), refreshAuth()]);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : '兑换码核销失败，请核对后重试';
      setRedeemError(msg);
      toast.error('兑换失败', msg);
    } finally {
      setRedeeming(false);
    }
  };

  const handleExportCsv = () => {
    window.location.href = '/api/billing/ledger/export';
    toast.info('正在导出积分明细 CSV');
  };

  return (
    <ConsoleLayout>
      <div className="space-y-6">
        {/* Compact Header + Single-Row 3-Asset Summary */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h1 className="text-xl font-extrabold tracking-tight text-[#0B1220]">
            兑换码与积分
          </h1>
          <button
            type="button"
            onClick={handleExportCsv}
            className="pf-btn-secondary py-1.5 px-3.5 text-xs self-start shrink-0"
          >
            <Download className="h-3.5 w-3.5 text-[#2563EB]" />
            导出积分明细 CSV
          </button>
        </div>

        <div className="pf-panel grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-slate-100">
          <div className="px-5 py-4 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs text-slate-500">可用积分</div>
              <div className="mt-1 pf-num text-2xl font-extrabold text-[#0B1220]">
                {loading ? <Skeleton className="h-7 w-24" /> : formatCredits(summary?.balance_cents)}
              </div>
              <div className="mt-0.5 pf-num text-[11px] text-slate-400">
                冻结积分 {formatCredits(summary?.frozen_cents)} · {formatDiscountBps(summary?.discount_bps)}
              </div>
            </div>
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB] shrink-0">
              <Wallet className="h-4 w-4" />
            </span>
          </div>

          <div className="px-5 py-4 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs text-slate-500">图片额度</div>
              <div className="mt-1 pf-num text-2xl font-extrabold text-[#0B1220]">
                {loading ? (
                  <Skeleton className="h-7 w-20" />
                ) : (
                  `${(summary?.image_quota_remaining ?? 0).toLocaleString('zh-CN')} 张`
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-400">生图与批量工厂优先抵扣</div>
            </div>
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-50 text-amber-600 shrink-0">
              <ImageIcon className="h-4 w-4" />
            </span>
          </div>

          <div className="px-5 py-4 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs text-slate-500">视频额度</div>
              <div className="mt-1 pf-num text-2xl font-extrabold text-sky-700">
                {loading ? (
                  <Skeleton className="h-7 w-20" />
                ) : (
                  `${(summary?.video_seconds_remaining ?? 0).toLocaleString('zh-CN')} 秒`
                )}
              </div>
              <div className="mt-0.5 pf-num text-[11px] text-slate-400">
                {summary?.video_seconds_frozen
                  ? `渲染冻结 ${summary.video_seconds_frozen} 秒`
                  : '视频任务优先抵扣'}
              </div>
            </div>
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-50 text-sky-600 shrink-0">
              <Film className="h-4 w-4" />
            </span>
          </div>
        </div>

        {/* Compact Owned Quota Buckets Strip (only when buckets exist) */}
        {!loading && summary && (summary.quota_buckets?.length ?? 0) > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-slate-500 mr-1">定向算力包：</span>
            {summary.quota_buckets!.map((bucket) => {
              const scope = formatAllowedModelsSummary(
                bucket.allowed_models,
                bucket.allowed_model_names,
                bucket.allowed_model_items,
              );
              const activeItems = filterActiveAllowedItems(scope.items, liveModels);
              const unitLabel = bucket.unit_type === 'video' ? '秒' : '张';
              return (
                <span
                  key={bucket.bucket_key}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs"
                >
                  <span className="font-semibold text-[#0B1220]">{bucket.bucket_name}</span>
                  <span className="pf-num font-bold text-[#2563EB]">
                    {bucket.remaining.toLocaleString('zh-CN')} {unitLabel}
                  </span>
                  {!scope.isAll && activeItems.length > 0 && (
                    <span className="text-[11px] text-slate-400">
                      ({activeItems.slice(0, 2).map((i) => i.name).join(' / ')})
                    </span>
                  )}
                </span>
              );
            })}
          </div>
        )}

        {/* Centered Clean Redemption Card */}
        <div className="pf-panel max-w-2xl mx-auto p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-extrabold text-[#0B1220]">输入兑换码核销</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                支持生图张数包、视频时长包与通用积分码，核销后即时入账
              </p>
            </div>
            {safeShopBuyUrl && (
              <a
                href={safeShopBuyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="pf-btn-secondary py-1.5 px-3.5 text-xs whitespace-nowrap"
              >
                <span>前往{shopName}购码</span>
                <ExternalLink className="h-3.5 w-3.5 text-[#2563EB]" />
              </a>
            )}
          </div>

          <form onSubmit={handleRedeem} className="space-y-3">
            <div className="flex flex-col sm:flex-row gap-2.5">
              <input
                type="text"
                value={redeemInput}
                onChange={(e) => {
                  setRedeemInput(e.target.value.replace(/\s+/g, '').toUpperCase());
                  if (redeemError) setRedeemError(null);
                }}
                placeholder="输入兑换码，如 PFIMG-XXXX-XXXX-XXXX"
                className="pf-input font-mono uppercase tracking-wider text-sm py-3 flex-1"
              />
              <button
                type="submit"
                disabled={redeeming || !redeemInput.trim()}
                className="pf-btn-primary py-3 px-6 text-sm whitespace-nowrap shrink-0"
              >
                {redeeming ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    核销中...
                  </>
                ) : (
                  <>
                    <Gift className="h-4 w-4" />
                    立即核销入账
                  </>
                )}
              </button>
            </div>

            {redeemError && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                <AlertCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{redeemError}</span>
              </div>
            )}
          </form>

          {lastRedeemSuccess && (
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/80 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-emerald-900">
                <div className="flex items-center gap-1.5">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                  <span>
                    <code className="font-mono">{lastRedeemSuccess.code}</code> 已到账
                    {lastRedeemSuccess.grantImageUnits > 0
                      ? ` · +${lastRedeemSuccess.grantImageUnits.toLocaleString('zh-CN')} 张`
                      : ''}
                    {lastRedeemSuccess.grantVideoSeconds > 0
                      ? ` · +${lastRedeemSuccess.grantVideoSeconds.toLocaleString('zh-CN')} 秒`
                      : ''}
                    {lastRedeemSuccess.creditedCents > 0
                      ? ` · ${formatCredits(lastRedeemSuccess.creditedCents, true)}`
                      : ''}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setLastRedeemSuccess(null)}
                  className="text-[11px] text-emerald-700 hover:underline shrink-0"
                >
                  收起
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                <Link to="/studio" className="pf-btn-primary py-1.5 px-3.5 text-xs">
                  <Clapperboard className="h-3.5 w-3.5" />
                  进入 Flow 工作室
                </Link>
                <Link to="/console/batch" className="pf-btn-secondary py-1.5 px-3.5 text-xs">
                  <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
                  前往批量做图
                </Link>
              </div>
            </div>
          )}
        </div>

        {/* 3 Clean Tabs: History | Packages Reference | Ledger */}
        <div className="space-y-4">
          <div className="inline-flex flex-wrap gap-1 rounded-full bg-[#F1F4F8] p-1 border border-slate-900/[0.06]">
            {(
              [
                { id: 'history', label: `兑换记录 (${redemptions.length})`, icon: History },
                { id: 'packages', label: `积分与算力包 (${products.length})`, icon: Package },
                { id: 'ledger', label: '积分收支明细', icon: FileText },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition-all whitespace-nowrap ${
                    tab === t.id
                      ? 'bg-white text-[#0B1220] shadow-soft'
                      : 'text-slate-600 hover:text-[#0B1220]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t.label}
                </button>
              );
            })}
          </div>

          {/* TAB 1: REDEMPTION HISTORY */}
          {tab === 'history' && (
            <div className="pf-panel overflow-hidden">
              <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
                <span className="text-sm font-bold text-[#0B1220]">已核销兑换码</span>
                <button
                  type="button"
                  onClick={() => void loadRedemptions()}
                  className="pf-btn-ghost py-1 px-2.5 text-xs"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingRedemptions ? 'animate-spin' : ''}`} />
                  刷新
                </button>
              </div>

              {loadingRedemptions ? (
                <div className="p-5 space-y-2.5">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : redemptions.length === 0 ? (
                <div className="p-6">
                  <EmptyState
                    icon={<Gift className="h-5 w-5 text-[#2563EB]" />}
                    title="暂无兑换记录"
                    description="在上方输入合作商城获取的兑换码，核销后将实时展示于此。"
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-100 bg-[#F8F9FB] text-slate-500">
                      <tr>
                        <th className="px-5 py-3 font-semibold">兑换码</th>
                        <th className="px-4 py-3 font-semibold">套餐</th>
                        <th className="px-4 py-3 font-semibold">到账权益</th>
                        <th className="px-4 py-3 font-semibold">核销时间</th>
                        <th className="px-5 py-3 font-semibold text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {redemptions.map((rec) => {
                        const grantParts: string[] = [];
                        if (rec.grantImageUnits > 0) {
                          grantParts.push(`${rec.grantImageUnits.toLocaleString('zh-CN')} 张`);
                        }
                        if (rec.grantVideoSeconds > 0) {
                          grantParts.push(`${rec.grantVideoSeconds.toLocaleString('zh-CN')} 秒`);
                        }
                        if (rec.amountCents > 0) {
                          grantParts.push(formatCredits(rec.amountCents));
                        }
                        return (
                          <tr key={rec.id} className="hover:bg-[#F8F9FB]">
                            <td className="px-5 py-3 whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <code className="font-mono font-bold text-[#1D4ED8] bg-[#EEF2FF] px-2 py-0.5 rounded-md">
                                  {rec.code}
                                </code>
                                <CopyButton text={rec.code} label="" size="xs" />
                              </div>
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap font-semibold text-[#0B1220]">
                              {rec.productName || '通用积分兑换码'}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap pf-num font-bold text-emerald-700">
                              {grantParts.join(' + ') || '—'}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap pf-num text-slate-500">
                              {formatDateTime(rec.redeemedAt)}
                            </td>
                            <td className="px-5 py-3 whitespace-nowrap text-right">
                              <Link
                                to={rec.productType === 'image_pack' ? '/console/batch' : '/studio'}
                                className="font-semibold text-[#2563EB] hover:underline"
                              >
                                {rec.productType === 'image_pack' ? '去批量做图 →' : '去创作 →'}
                              </Link>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* TAB 2: COMPACT PACKAGES REFERENCE */}
          {tab === 'packages' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>点击任意套餐可查看适用模型并跳转合作商城购码</span>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await refreshStore();
                    void loadBillingData({ silent: true });
                    if (res.ok && !res.changed) toast.info('已是最新套餐目录');
                  }}
                  disabled={syncingStore}
                  title={
                    lastSyncedAt
                      ? `最近同步：${formatSyncTimeLabel(lastSyncedAt)}`
                      : '点击同步最新套餐'
                  }
                  className="inline-flex items-center gap-1 hover:text-[#0B1220]"
                >
                  <RefreshCw className={`h-3 w-3 ${syncingStore ? 'animate-spin' : ''}`} />
                  同步
                </button>
              </div>

              {loadingStore && products.length === 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {[1, 2, 3].map((i) => (
                    <Skeleton key={i} className="h-40 w-full rounded-[20px]" />
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {products.map((prod) => {
                    const isVideo = prod.product_type === 'video_pack';
                    const isBalance = prod.product_type === 'balance_pack';
                    const mainGrant =
                      prod.product_type === 'image_pack'
                        ? `${prod.grant_image_units.toLocaleString('zh-CN')} 张`
                        : prod.product_type === 'video_pack'
                          ? `${prod.grant_video_seconds.toLocaleString('zh-CN')} 秒`
                          : formatCredits(prod.grant_balance_cents);
                    const hasBonusCredits =
                      isBalance && prod.grant_balance_cents > prod.price_cents;
                    const equityHint = isBalance
                      ? hasBonusCredits
                        ? '含赠送积分 · 全站可用'
                        : '通用积分 · 全站可用'
                      : '兑换码专享额度';
                    const scope = formatAllowedModelsSummary(
                      prod.allowed_models,
                      prod.allowed_model_names,
                      prod.allowed_model_items,
                    );
                    const activeItems = filterActiveAllowedItems(scope.items, liveModels);

                    return (
                      <div
                        key={prod.id}
                        className="pf-panel pf-card-hover p-5 flex flex-col justify-between gap-4"
                      >
                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-bold text-[#0B1220] truncate">
                              {prod.name}
                            </h3>
                            <Badge
                              tone={isVideo ? 'cyan' : isBalance ? 'emerald' : 'blue'}
                              className="shrink-0"
                            >
                              {getProductTypeLabel(prod.product_type)}
                            </Badge>
                          </div>
                          <div className="pf-num text-2xl font-extrabold text-[#0B1220]">
                            {mainGrant}
                          </div>
                          <div className="text-[11px] text-slate-500 truncate">
                            {scope.isAll
                              ? universalScopeLabel
                              : activeItems.length > 0
                                ? `适用：${activeItems.map((m) => m.name).join(' / ')}`
                                : '在售模型同步中'}
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-100">
                          <span
                            className={`text-xs font-medium truncate ${
                              hasBonusCredits ? 'text-emerald-700' : 'text-slate-500'
                            }`}
                          >
                            {equityHint}
                          </span>
                          <button
                            type="button"
                            onClick={() => setCheckoutProductId(prod.id)}
                            className="pf-btn-primary py-1.5 px-3.5 text-xs whitespace-nowrap shrink-0"
                          >
                            购码 / 兑换
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: DOUBLE-ENTRY LEDGER */}
          {tab === 'ledger' && (
            <div className="pf-panel overflow-hidden">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 px-5 py-3.5">
                <div className="flex flex-wrap gap-1.5">
                  {LEDGER_FILTERS.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setLedgerType(f.id)}
                      className={`rounded-full px-3 py-1 text-xs font-semibold transition-all ${
                        ledgerType === f.id
                          ? 'bg-[#0B1220] text-white'
                          : 'bg-[#F1F4F8] text-slate-600 hover:text-[#0B1220]'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="pf-btn-secondary py-1.5 px-3 text-xs shrink-0 self-start"
                >
                  <Download className="h-3.5 w-3.5 text-[#2563EB]" />
                  导出积分明细 CSV
                </button>
              </div>

              {loadingLedger ? (
                <div className="p-5 space-y-2.5">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : ledgerEntries.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  当前筛选条件下暂无积分或额度流水
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-100 bg-[#F8F9FB] text-slate-500">
                      <tr>
                        <th className="px-5 py-3 font-semibold">时间</th>
                        <th className="px-4 py-3 font-semibold">类型</th>
                        <th className="px-4 py-3 font-semibold">积分 / 额度变动</th>
                        <th className="px-4 py-3 font-semibold">变动后可用积分</th>
                        <th className="px-5 py-3 font-semibold">摘要</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {ledgerEntries.map((entry) => {
                        const meta = getLedgerTypeMeta(entry.type);
                        const isPositive = entry.amount_cents > 0;
                        const hasQuotaDelta = Boolean(entry.quota_delta && entry.quota_delta !== 0);
                        return (
                          <tr key={entry.id} className="hover:bg-[#F8F9FB]">
                            <td className="px-5 py-3 whitespace-nowrap pf-num text-slate-500">
                              {formatDateTime(entry.created_at)}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              <Badge tone={meta.tone}>{meta.label}</Badge>
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap pf-num font-bold">
                              {hasQuotaDelta ? (
                                <span
                                  className={
                                    (entry.quota_delta ?? 0) > 0
                                      ? 'text-emerald-700'
                                      : 'text-sky-700'
                                  }
                                >
                                  {(entry.quota_delta ?? 0) > 0 ? '+' : ''}
                                  {entry.quota_delta}{' '}
                                  {entry.quota_unit === 'video_second' ? '秒' : '张'}
                                </span>
                              ) : (
                                <span
                                  className={
                                    isPositive
                                      ? 'text-emerald-700'
                                      : entry.amount_cents < 0
                                        ? 'text-rose-600'
                                        : 'text-slate-400'
                                  }
                                >
                                  {formatCredits(entry.amount_cents, true)}
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap pf-num font-bold text-[#0B1220]">
                              {formatCredits(entry.balance_after_cents)}
                            </td>
                            <td className="px-5 py-3 text-slate-600">
                              <div>{entry.description}</div>
                              {entry.reference_id && (
                                <div className="font-mono text-[10.5px] text-slate-400">
                                  {entry.reference_id}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <CheckoutModal
        open={Boolean(checkoutProduct)}
        onClose={() => setCheckoutProductId(null)}
        product={checkoutProduct}
        paymentMethods={paymentMethods}
        redeemShop={publicCfg.redeemShop}
        liveModels={liveModels}
        onOrderCompleted={() => {
          void loadBillingData({ silent: true });
          void refreshStore();
        }}
      />
    </ConsoleLayout>
  );
}
