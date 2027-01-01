import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  CreditCard,
  Film,
  Image as ImageIcon,
  Images,
  KeyRound,
  Layers,
  Lock,
  RefreshCw,
  Snowflake,
  Sparkles,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ConsoleLayout } from '@/components/layout/ConsoleLayout';
import { Badge } from '@/components/ui/Badge';
import { EmptyState, Skeleton } from '@/components/ui/Skeleton';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';
import {
  filterActiveAllowedItems,
  formatLiveUniversalScope,
  useLiveModels,
} from '@/hooks/useLiveModels';
import { api } from '@/lib/api';
import {
  formatAllowedModelsSummary,
  formatCredits,
  formatDateTime,
  formatDiscountBps,
  formatShortDate,
  getJobStatusMeta,
} from '@/lib/format';
import type { ConsoleOverview } from '@/types/api';

export function ConsoleOverviewPage() {
  const { updateOrgBalances } = useAuth();
  const toast = useToast();

  const [overview, setOverview] = useState<ConsoleOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [chartMode, setChartMode] = useState<'spend' | 'volume'>('spend');

  const loadOverview = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      if (!silent) setLoading(true);
      try {
        const data = await api.getConsoleOverview();
        setOverview(data);
        updateOrgBalances(data.kpis.balance_cents, data.kpis.frozen_cents, {
          image_quota_remaining: data.kpis.image_quota_remaining,
          video_seconds_remaining: data.kpis.video_seconds_remaining,
          video_seconds_frozen: data.kpis.video_seconds_frozen,
          quota_buckets: data.quota_buckets,
        });
      } catch (err) {
        if (!silent) {
          toast.error('加载控制台总览失败', err instanceof Error ? err.message : undefined);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [toast, updateOrgBalances],
  );

  const handleModelsCatalogChange = useCallback(() => {
    void loadOverview({ silent: true });
  }, [loadOverview]);

  const {
    models: liveModels,
    imageModels: liveImageModels,
    videoModels: liveVideoModels,
    justUpdated: modelsJustUpdated,
    refresh: refreshLiveModels,
  } = useLiveModels({
    intervalMs: 30_000,
    onCatalogChange: handleModelsCatalogChange,
  });

  const universalScopeLabel = formatLiveUniversalScope(
    liveImageModels.length,
    liveVideoModels.length,
  );

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const chartData = (overview?.daily_series ?? []).map((pt) => ({
    label: formatShortDate(pt.date),
    date: pt.date,
    spendCredits: pt.spend_cents,
    images: pt.images_count,
    videoSeconds: pt.video_seconds,
    jobs: pt.jobs_count,
  }));

  return (
    <ConsoleLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#0B1220]">
                用户控制台总览
              </h1>
              {overview && (
                <Badge tone="blue">{formatDiscountBps(overview.organization.discount_bps)}</Badge>
              )}
            </div>
            <p className="text-xs sm:text-sm text-slate-500 mt-1">
              {overview?.organization.name ?? '加载账户信息中...'} · 实时监控账户积分、图像按张与视频按秒消耗态势
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void loadOverview();
                void refreshLiveModels();
              }}
              className="pf-btn-secondary py-2 px-3.5 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新数据
            </button>
            <Link to="/console/billing" className="pf-btn-secondary py-2 px-3.5 text-xs">
              <CreditCard className="h-3.5 w-3.5 text-[#2563EB]" />
              兑换码 / 积分
            </Link>
            <Link to="/library" className="pf-btn-secondary py-2 px-3.5 text-xs">
              <Images className="h-3.5 w-3.5 text-[#2563EB]" />
              作品库
            </Link>
            <Link to="/studio" className="pf-btn-primary py-2 px-4 text-xs">
              <Sparkles className="h-3.5 w-3.5" />
              进入 Flow 工作室
            </Link>
          </div>
        </div>

        {/* 6 KPI Cards */}
        {loading || !overview ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[1, 2, 3, 4, 5, 6].map((i) => (
              <div key={i} className="pf-panel p-5 space-y-3">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-8 w-36" />
                <Skeleton className="h-3 w-44" />
              </div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <div className="pf-panel p-5">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>账户可用积分</span>
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
                  <Wallet className="h-4 w-4" />
                </span>
              </div>
              <div className="mt-3 pf-num text-2xl sm:text-3xl font-extrabold text-[#0B1220]">
                {formatCredits(overview.kpis.balance_cents)}
              </div>
              <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                <span>冻结 {formatCredits(overview.kpis.frozen_cents)}</span>
                <Link to="/console/billing" className="font-semibold text-[#2563EB] hover:underline">
                  兑换码换积分
                </Link>
              </div>
            </div>

            <div className="pf-panel p-5">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>剩余图片额度（资源包）</span>
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
                  <ImageIcon className="h-4 w-4" />
                </span>
              </div>
              <div className="mt-3 flex items-baseline gap-1.5">
                <span className="pf-num text-2xl sm:text-3xl font-extrabold text-[#0B1220]">
                  {overview.kpis.image_quota_remaining.toLocaleString('zh-CN')}
                </span>
                <span className="text-xs font-medium text-slate-500">张</span>
              </div>
              <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                <span>累计已生图 {overview.kpis.total_images_generated.toLocaleString('zh-CN')} 张</span>
                <Link to="/console/billing" className="font-semibold text-[#2563EB] hover:underline">
                  兑换图片包
                </Link>
              </div>
            </div>

            <div className="pf-panel p-5">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>剩余视频额度（资源包）</span>
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-sky-50 text-sky-600">
                  <Film className="h-4 w-4" />
                </span>
              </div>
              <div className="mt-3 flex items-baseline gap-1.5">
                <span className="pf-num text-2xl sm:text-3xl font-extrabold text-sky-700">
                  {overview.kpis.video_seconds_remaining.toLocaleString('zh-CN')}
                </span>
                <span className="text-xs font-medium text-slate-500">秒</span>
              </div>
              <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                <span>
                  {overview.kpis.video_seconds_frozen > 0
                    ? `冻结 ${overview.kpis.video_seconds_frozen} 秒 · `
                    : ''}
                  累计已出片 {overview.kpis.total_video_seconds.toLocaleString('zh-CN')} 秒
                </span>
                <Link to="/console/billing" className="font-semibold text-[#2563EB] hover:underline">
                  兑换视频包
                </Link>
              </div>
            </div>

            <div className="pf-panel p-5">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>本月积分消耗</span>
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
                  <TrendingUp className="h-4 w-4" />
                </span>
              </div>
              <div className="mt-3 pf-num text-2xl sm:text-3xl font-extrabold text-[#0B1220]">
                {formatCredits(overview.kpis.month_spend_cents)}
              </div>
              <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                <span>累计推理任务 {overview.kpis.total_jobs} 次</span>
                <Link to="/console/billing" className="font-semibold text-slate-700 hover:text-[#2563EB]">
                  查看积分明细
                </Link>
              </div>
            </div>

            <div className="pf-panel p-5">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>任务冻结积分</span>
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-600">
                  <Snowflake className="h-4 w-4" />
                </span>
              </div>
              <div className="mt-3 pf-num text-2xl sm:text-3xl font-extrabold text-[#0B1220]">
                {formatCredits(overview.kpis.frozen_cents)}
              </div>
              <div className="mt-2 text-xs text-slate-500">
                视频结算后多余退还、失败自动全额释放
              </div>
            </div>

            <div className="pf-panel p-5">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>API 成功率与密钥</span>
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
                  <Activity className="h-4 w-4" />
                </span>
              </div>
              <div className="mt-3 flex items-baseline justify-between">
                <span className="pf-num text-2xl sm:text-3xl font-extrabold text-emerald-700">
                  {Number(overview.kpis.success_rate_pct ?? 100).toFixed(1)}%
                </span>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 pf-num">
                  <KeyRound className="h-3.5 w-3.5 text-slate-400" />
                  {overview.kpis.active_api_keys} 个活跃 Key
                </span>
              </div>
              <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                <span>含 Flow 工作室与 /api/v1</span>
                <Link to="/console/security" className="font-semibold text-[#2563EB] hover:underline">
                  管理密钥
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Owned Model-Bound Quota Buckets Breakdown */}
        {!loading && overview && (overview.quota_buckets?.length ?? 0) > 0 && (
          <div className="pf-panel p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
                  <Layers className="h-4 w-4" />
                </span>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-bold text-[#0B1220]">
                      定向模型算力包明细 ({overview.quota_buckets!.length})
                    </h2>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${
                        modelsJustUpdated
                          ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                          : 'border-slate-200 bg-[#F8F9FB] text-slate-500'
                      }`}
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      {modelsJustUpdated ? '适用在售模型已自动同步' : '在售适用模型实时同步'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500">
                    按模型分档独立抵扣，调用适用模型时优先扣除对应定向包额度，避免不同档位模型错配
                  </p>
                </div>
              </div>
              <Link
                to="/console/billing"
                className="text-xs font-semibold text-[#2563EB] hover:underline self-start sm:self-center"
              >
                查看算力与积分包 →
              </Link>
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {overview.quota_buckets!.map((bucket) => {
                const scope = formatAllowedModelsSummary(
                  bucket.allowed_models,
                  bucket.allowed_model_names,
                  bucket.allowed_model_items,
                );
                const activeScopeItems = filterActiveAllowedItems(scope.items, liveModels);
                const isVideo = bucket.unit_type === 'video';
                const unitLabel = isVideo ? '秒' : '张';
                return (
                  <div
                    key={bucket.bucket_key}
                    className="rounded-2xl border border-slate-200/85 bg-[#F8F9FB] p-4 flex flex-col justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold text-[#0B1220] truncate">
                          {bucket.bucket_name}
                        </span>
                        <Badge tone={isVideo ? 'cyan' : 'blue'}>
                          {isVideo ? '视频时长包' : '图像张数包'}
                        </Badge>
                      </div>
                      <div className="mt-2.5 flex items-baseline justify-between gap-2">
                        <div className="flex items-baseline gap-1">
                          <span className="pf-num text-2xl font-extrabold text-[#0B1220]">
                            {bucket.remaining.toLocaleString('zh-CN')}
                          </span>
                          <span className="text-xs font-medium text-slate-500">{unitLabel}可用</span>
                        </div>
                        {bucket.frozen > 0 && (
                          <span className="pf-num text-[11px] font-semibold text-amber-700">
                            冻结 {bucket.frozen} {unitLabel}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2 border-t border-slate-200/70 pt-2.5">
                      <div className="text-[11px] font-medium text-slate-500">
                        当前在售适用模型（点选即可直接生成或调 API）：
                      </div>
                      {scope.isAll ? (
                        <div className="space-y-2">
                          <span className="inline-flex items-center rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                            {universalScopeLabel}
                          </span>
                          <div className="flex items-center gap-3 text-[11px] font-semibold">
                            <Link to="/studio" className="text-[#2563EB] hover:underline">
                              去生成 →
                            </Link>
                            <Link to="/docs" className="text-slate-600 hover:text-[#2563EB] hover:underline">
                              调 API →
                            </Link>
                          </div>
                        </div>
                      ) : activeScopeItems.length > 0 ? (
                        <div className="space-y-1.5">
                          {activeScopeItems.map((item) => (
                            <div
                              key={item.id}
                              className="flex items-center justify-between gap-2 rounded-xl bg-white border border-slate-200/90 px-2.5 py-1.5 text-[11px]"
                            >
                              <div className="min-w-0 truncate">
                                <span className="font-semibold text-[#0B1220]">{item.name}</span>
                                <code className="ml-1.5 font-mono text-[10px] text-slate-400">
                                  {item.id}
                                </code>
                              </div>
                              <div className="flex items-center gap-2 shrink-0 font-semibold">
                                <Link
                                  to={`/studio?model=${encodeURIComponent(item.id)}`}
                                  className="text-[#2563EB] hover:underline"
                                >
                                  去生成
                                </Link>
                                <span className="text-slate-300">|</span>
                                <Link
                                  to={`/docs?model=${encodeURIComponent(item.id)}`}
                                  className="text-slate-600 hover:text-[#2563EB] hover:underline"
                                >
                                  调 API
                                </Link>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="rounded-xl border border-slate-200/80 bg-white px-2.5 py-2 text-[11px] text-slate-500">
                          当前关联模型暂未上架，剩余额度永久保留并在上游恢复后自动可用。
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 14-Day Usage Trend Chart */}
        <div className="pf-panel p-5 sm:p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
            <div>
              <h2 className="text-base font-bold text-[#0B1220]">近 14 天用量与消耗趋势</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                按自然日统计账户实际消耗（积分）及图像张数 / 视频秒数产出
              </p>
            </div>
            <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1 self-start">
              <button
                type="button"
                onClick={() => setChartMode('spend')}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                  chartMode === 'spend'
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                每日积分消耗
              </button>
              <button
                type="button"
                onClick={() => setChartMode('volume')}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                  chartMode === 'volume'
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                生图张数 & 视频秒数
              </button>
            </div>
          </div>

          <div className="h-72 w-full">
            {loading ? (
              <Skeleton className="h-full w-full" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={chartData} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="auroraBlueFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#2563EB" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#2563EB" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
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
                    formatter={(value: number, name: string) => {
                      if (name === 'spendCredits') return [formatCredits(Number(value)), '当日积分消耗'];
                      if (name === 'images') return [`${value} 张`, '图像生成'];
                      if (name === 'videoSeconds') return [`${value} 秒`, '视频时长'];
                      return [value, name];
                    }}
                  />
                  {chartMode === 'spend' ? (
                    <Area
                      type="monotone"
                      dataKey="spendCredits"
                      stroke="#2563EB"
                      strokeWidth={2.2}
                      fill="url(#auroraBlueFill)"
                    />
                  ) : (
                    <>
                      <Bar dataKey="images" fill="#2563EB" radius={[6, 6, 0, 0]} maxBarSize={22} />
                      <Bar dataKey="videoSeconds" fill="#059669" radius={[6, 6, 0, 0]} maxBarSize={22} />
                    </>
                  )}
                </ComposedChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Recent Jobs + Quick Security Shortcuts */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-8 pf-panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200/80 px-5 py-4">
              <div>
                <h2 className="text-base font-bold text-[#0B1220]">最近生成任务记录</h2>
                <p className="text-xs text-slate-500 mt-0.5">展示最新图像按张与视频按秒调用明细</p>
              </div>
              <Link
                to="/studio"
                className="text-xs font-semibold text-[#2563EB] hover:underline inline-flex items-center gap-1"
              >
                新建推理任务
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>

            {loading ? (
              <div className="p-5 space-y-3">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : !overview || overview.recent_jobs.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  icon={<Sparkles className="h-5 w-5" />}
                  title="暂无推理任务记录"
                  description="立即前往 Flow 工作室体验图像按张或视频按秒生成。"
                  action={
                    <Link to="/studio" className="pf-btn-primary text-xs py-2">
                      立即体验生成
                    </Link>
                  }
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                    <tr>
                      <th className="px-5 py-3 font-semibold">模型 / 类型</th>
                      <th className="px-4 py-3 font-semibold">提示词摘要</th>
                      <th className="px-4 py-3 font-semibold">规格用量</th>
                      <th className="px-4 py-3 font-semibold">消耗积分</th>
                      <th className="px-4 py-3 font-semibold">状态</th>
                      <th className="px-5 py-3 font-semibold text-right">时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {overview.recent_jobs.map((job) => {
                      const statusMeta = getJobStatusMeta(job.status);
                      const isImg = job.unit_type === 'image';
                      const qty = job.actual_quantity ?? job.requested_quantity;
                      const cost = job.actual_cost_cents ?? job.estimated_cost_cents;

                      return (
                        <tr key={job.id} className="hover:bg-[#F8F9FB] transition-colors">
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            <div className="font-semibold text-[#0B1220]">
                              {job.model_name || job.model_id}
                            </div>
                            <div className="font-mono text-[11px] text-slate-400">{job.model_id}</div>
                          </td>
                          <td className="px-4 py-3.5 max-w-[220px]">
                            <p className="truncate text-slate-600" title={job.prompt}>
                              {job.prompt}
                            </p>
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap pf-num text-slate-600">
                            {job.resolution} · {qty} {isImg ? '张' : '秒'}
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap pf-num font-bold text-[#0B1220]">
                            {formatCredits(cost)}
                          </td>
                          <td className="px-4 py-3.5 whitespace-nowrap">
                            <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                          </td>
                          <td className="px-5 py-3.5 whitespace-nowrap text-right pf-num text-slate-400">
                            {formatDateTime(job.created_at)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="lg:col-span-4 space-y-4">
            <div className="pf-panel p-5 space-y-3.5">
              <div className="flex items-center gap-2 text-sm font-bold text-[#0B1220]">
                <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB]">
                  <Lock className="h-4 w-4" />
                </span>
                <span>快速安全配置</span>
              </div>
              <p className="text-xs text-slate-500 leading-relaxed">
                在生产系统接入前，建议创建限定 Scope 与月积分上限的专属 API Key，并开启主账号 TOTP 2FA 防护。
              </p>
              <div className="space-y-2 pt-1">
                <Link
                  to="/console/security"
                  className="flex items-center justify-between rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3.5 py-2.5 text-xs font-semibold text-[#0B1220] hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60 transition-colors"
                >
                  <span>创建与管理 API Key</span>
                  <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                </Link>
                <Link
                  to="/console/security?tab=webhooks"
                  className="flex items-center justify-between rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3.5 py-2.5 text-xs font-semibold text-[#0B1220] hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60 transition-colors"
                >
                  <span>配置异步任务 Webhook</span>
                  <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                </Link>
                <Link
                  to="/docs"
                  className="flex items-center justify-between rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3.5 py-2.5 text-xs font-semibold text-[#0B1220] hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60 transition-colors"
                >
                  <span>查阅 /api/v1 开发文档</span>
                  <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                </Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    </ConsoleLayout>
  );
}
