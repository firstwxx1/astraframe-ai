import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  Gift,
  Package,
  RefreshCw,
  Search,
  Sparkles,
  Wallet,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import { formatCents } from '@/components/admin/adminFormat';
import {
  formatAllowedModelsSummary,
  formatCredits,
  formatDateTime,
  getProductTypeLabel,
  QUOTA_BUCKET_LABELS,
} from '@/lib/format';
import type { AdminRedemptionCode, StoreProduct } from '@/types/api';

interface Props {
  products: StoreProduct[];
}

type GenerateMode = 'product' | 'balance';
type StatusFilter = 'all' | 'unused' | 'redeemed' | 'revoked';

function getCodeStatusMeta(status: string): {
  label: string;
  tone: 'emerald' | 'blue' | 'rose' | 'slate';
} {
  if (status === 'unused' || status === 'active') return { label: '未使用', tone: 'emerald' };
  if (status === 'redeemed' || status === 'used') return { label: '已核销', tone: 'blue' };
  if (status === 'revoked' || status === 'disabled') return { label: '已作废', tone: 'rose' };
  if (status === 'expired') return { label: '已过期', tone: 'slate' };
  return { label: status, tone: 'slate' };
}

function formatCodeGrantSummary(c: AdminRedemptionCode): string {
  const parts: string[] = [];
  if (c.grantImageUnits > 0) parts.push(`${c.grantImageUnits.toLocaleString('zh-CN')} 张生图`);
  if (c.grantVideoSeconds > 0) parts.push(`${c.grantVideoSeconds.toLocaleString('zh-CN')} 秒视频`);
  const cents = c.amountCents || c.value_cents || 0;
  if (cents > 0) parts.push(`${formatCredits(cents)} / ${formatCents(cents)}`);
  return parts.join(' + ') || '—';
}

export function AdminCodesPanel({ products }: Props) {
  const toast = useToast();

  // Generator state
  const [genMode, setGenMode] = useState<GenerateMode>('product');
  const [selectedProductId, setSelectedProductId] = useState<string>('');
  const [balanceYuan, setBalanceYuan] = useState<string>('100');
  const [count, setCount] = useState<number>(20);
  const [prefix, setPrefix] = useState<string>('');
  const [expiresDate, setExpiresDate] = useState<string>('');
  const [note, setNote] = useState<string>('外部商城发卡上架');
  const [generating, setGenerating] = useState(false);

  // Fresh batch copy box
  const [freshBatch, setFreshBatch] = useState<{
    batchTag: string;
    summary: string;
    codes: AdminRedemptionCode[];
  } | null>(null);

  // Table & filter state
  const [codes, setCodes] = useState<AdminRedemptionCode[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [productFilter, setProductFilter] = useState<string>('all');
  const [searchText, setSearchText] = useState<string>('');
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const enabledProducts = useMemo(
    () => products.filter((p) => p.enabled).sort((a, b) => a.sort_order - b.sort_order),
    [products],
  );

  useEffect(() => {
    if (!selectedProductId && enabledProducts.length > 0) {
      setSelectedProductId(enabledProducts[0].id);
    }
  }, [enabledProducts, selectedProductId]);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedProductId) ?? null,
    [products, selectedProductId],
  );

  const loadCodes = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.listAdminCodes({
        status: statusFilter !== 'all' ? statusFilter : undefined,
        productId: productFilter !== 'all' ? productFilter : undefined,
        q: searchText.trim() || undefined,
        limit: 200,
      });
      setCodes(list);
    } catch (err) {
      toast.error('加载激活码台账失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, productFilter, searchText, toast]);

  useEffect(() => {
    void loadCodes();
  }, [loadCodes]);

  const stats = useMemo(() => {
    let unused = 0;
    let redeemed = 0;
    let revoked = 0;
    for (const c of codes) {
      if (c.status === 'unused' || c.status === 'active') unused += 1;
      else if (c.status === 'redeemed' || c.status === 'used') redeemed += 1;
      else if (c.status === 'revoked' || c.status === 'disabled') revoked += 1;
    }
    return { total: codes.length, unused, redeemed, revoked };
  }, [codes]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    const safeCount = Math.max(1, Math.min(500, Math.round(Number(count) || 1)));

    let expiresAtIso: string | undefined;
    if (expiresDate.trim()) {
      const d = new Date(`${expiresDate.trim()}T23:59:59+08:00`);
      if (Number.isNaN(d.getTime())) {
        toast.warning('过期日期格式无效');
        return;
      }
      expiresAtIso = d.toISOString();
    }

    if (genMode === 'product') {
      if (!selectedProductId) {
        toast.warning('请先选择一个商城套餐包');
        return;
      }
    } else {
      const cents = Math.round(Number(balanceYuan) * 100);
      if (!Number.isFinite(cents) || cents < 100) {
        toast.warning('自定义余额面额至少为 ¥1.00');
        return;
      }
    }

    setGenerating(true);
    try {
      const payload =
        genMode === 'product'
          ? {
              count: safeCount,
              productId: selectedProductId,
              prefix: prefix.trim().toUpperCase() || undefined,
              expiresAt: expiresAtIso,
              note: note.trim() || undefined,
            }
          : {
              count: safeCount,
              amountCents: Math.round(Number(balanceYuan) * 100),
              prefix: prefix.trim().toUpperCase() || undefined,
              expiresAt: expiresAtIso,
              note: note.trim() || undefined,
            };

      const res = await api.createAdminCodesBatch(payload);
      const summary =
        genMode === 'product' && selectedProduct
          ? `${selectedProduct.name}（${
              selectedProduct.grant_image_units > 0
                ? `${selectedProduct.grant_image_units} 张生图`
                : selectedProduct.grant_video_seconds > 0
                  ? `${selectedProduct.grant_video_seconds} 秒视频`
                  : `${formatCredits(selectedProduct.grant_balance_cents)} / ${formatCents(selectedProduct.grant_balance_cents)}`
            }）`
          : `通用积分/余额激活码（单张 ${formatCredits(Math.round(Number(balanceYuan) * 100))} / ${formatCents(Math.round(Number(balanceYuan) * 100))}）`;

      setFreshBatch({
        batchTag: res.batchTag || res.codes[0]?.batchTag || '',
        summary,
        codes: res.codes,
      });
      toast.success(
        `成功批量生成 ${res.codes.length} 张激活码`,
        '可直接一键复制全部纯卡密粘贴至外部发卡商城上架',
      );
      await loadCodes();
    } catch (err) {
      toast.error('批量生成激活码失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setGenerating(false);
    }
  };

  const handleRevoke = async (codeItem: AdminRedemptionCode) => {
    if (
      !window.confirm(
        `确认永久作废激活码「${codeItem.code}」吗？\n作废后任何用户均无法再核销此激活码。`,
      )
    ) {
      return;
    }
    setRevokingId(codeItem.id);
    try {
      await api.revokeAdminCode(codeItem.id);
      toast.success(`激活码 ${codeItem.code} 已作废`);
      await loadCodes();
    } catch (err) {
      toast.error('作废激活码失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setRevokingId(null);
    }
  };

  const freshPlainText = useMemo(
    () => (freshBatch ? freshBatch.codes.map((c) => c.code).join('\n') : ''),
    [freshBatch],
  );

  const exportFilterTxtUrl = api.getAdminCodesExportUrl({
    format: 'txt',
    status: statusFilter,
    productId: productFilter,
    q: searchText,
  });

  const exportFilterCsvUrl = api.getAdminCodesExportUrl({
    format: 'csv',
    status: statusFilter,
    productId: productFilter,
    q: searchText,
  });

  const recommendedPrefix = useMemo(() => {
    if (genMode === 'balance') return 'PFBAL';
    if (!selectedProduct) return 'PFIMG';
    if (selectedProduct.product_type === 'image_pack') return 'PFIMG';
    if (selectedProduct.product_type === 'video_pack') return 'PFVID';
    return 'PFBAL';
  }, [genMode, selectedProduct]);

  return (
    <div className="space-y-6">
      {/* Header & KPI Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-[#0B1220]">激活码批量发卡中心</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            按商城套餐或自定义余额一键批量签发 1~500 张防混淆高熵激活码，导出纯 TXT 直接上架合作发卡商城。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 self-start">
          <a
            href={api.getAdminCodesExportUrl({ format: 'txt', status: 'unused' })}
            className="pf-btn-secondary py-1.5 px-3 text-xs"
          >
            <FileText className="h-3.5 w-3.5 text-[#2563EB]" />
            导出全部可售卡密 (.txt)
          </a>
          <a
            href={api.getAdminCodesExportUrl({ format: 'csv', status: statusFilter })}
            className="pf-btn-secondary py-1.5 px-3 text-xs"
          >
            <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
            导出发卡台账 (.csv)
          </a>
        </div>
      </div>

      {/* Quick Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="pf-panel px-4 py-3.5">
          <div className="text-[11px] font-medium text-slate-500">当前视图激活码数</div>
          <div className="mt-1 pf-num text-xl font-extrabold text-[#0B1220]">{stats.total}</div>
        </div>
        <div className="pf-panel px-4 py-3.5">
          <div className="text-[11px] font-medium text-emerald-700">未使用（可售库存）</div>
          <div className="mt-1 pf-num text-xl font-extrabold text-emerald-700">{stats.unused}</div>
        </div>
        <div className="pf-panel px-4 py-3.5">
          <div className="text-[11px] font-medium text-[#1D4ED8]">已核销到账</div>
          <div className="mt-1 pf-num text-xl font-extrabold text-[#1D4ED8]">{stats.redeemed}</div>
        </div>
        <div className="pf-panel px-4 py-3.5">
          <div className="text-[11px] font-medium text-rose-600">已作废拦截</div>
          <div className="mt-1 pf-num text-xl font-extrabold text-rose-600">{stats.revoked}</div>
        </div>
      </div>

      {/* Top Row: Generator Form + Fresh Copy Box */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <form onSubmit={handleGenerate} className="lg:col-span-7 pf-panel p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 pb-3.5">
            <div className="flex items-center gap-2">
              <Gift className="h-4 w-4 text-[#2563EB]" />
              <h3 className="text-sm font-bold text-[#0B1220]">批量签发新激活码</h3>
            </div>
            {/* Segmented Mode Switcher */}
            <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1 text-xs self-start">
              <button
                type="button"
                onClick={() => setGenMode('product')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition-all ${
                  genMode === 'product'
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                <Package className="h-3.5 w-3.5 text-[#2563EB]" />
                按商城套餐生码（推荐）
              </button>
              <button
                type="button"
                onClick={() => setGenMode('balance')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition-all ${
                  genMode === 'balance'
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                <Wallet className="h-3.5 w-3.5 text-emerald-600" />
                按自定义余额生码
              </button>
            </div>
          </div>

          {genMode === 'product' ? (
            <div className="space-y-3">
              <div>
                <label className="pf-label" htmlFor="code_product">
                  选择绑定的商城算力套餐包
                </label>
                <select
                  id="code_product"
                  value={selectedProductId}
                  onChange={(e) => setSelectedProductId(e.target.value)}
                  className="pf-select text-xs"
                >
                  {products.map((p) => {
                    const grant =
                      p.product_type === 'image_pack'
                        ? `${p.grant_image_units} 张生图`
                        : p.product_type === 'video_pack'
                          ? `${p.grant_video_seconds} 秒视频`
                          : `${formatCredits(p.grant_balance_cents)} / ${formatCents(p.grant_balance_cents)}`;
                    return (
                      <option key={p.id} value={p.id}>
                        [{getProductTypeLabel(p.product_type)}] {p.name} · 权益：{grant}（售价 {formatCents(p.price_cents)}）
                        {p.enabled ? '' : ' [已下架]'}
                      </option>
                    );
                  })}
                </select>
              </div>

              {selectedProduct && (
                <div className="rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/60 p-4 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Sparkles className="h-3.5 w-3.5 text-[#2563EB]" />
                      <span className="font-bold text-[#0B1220]">核销后自动发放权益预览</span>
                    </div>
                    <Badge tone="blue">
                      桶：{QUOTA_BUCKET_LABELS[selectedProduct.quota_bucket] || selectedProduct.quota_bucket}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div className="rounded-xl bg-white border border-slate-200/80 px-3 py-2">
                      <div className="text-[11px] text-slate-500">建议外部售价</div>
                      <div className="pf-num font-bold text-[#0B1220] mt-0.5">
                        {formatCents(selectedProduct.price_cents)}
                      </div>
                    </div>
                    <div className="rounded-xl bg-white border border-slate-200/80 px-3 py-2">
                      <div className="text-[11px] text-slate-500">到账权益</div>
                      <div className="pf-num font-bold text-emerald-700 mt-0.5">
                        {selectedProduct.grant_image_units > 0
                          ? `${selectedProduct.grant_image_units.toLocaleString('zh-CN')} 张图片`
                          : selectedProduct.grant_video_seconds > 0
                            ? `${selectedProduct.grant_video_seconds.toLocaleString('zh-CN')} 秒视频`
                            : `${formatCredits(selectedProduct.grant_balance_cents)} / ${formatCents(selectedProduct.grant_balance_cents)}`}
                      </div>
                    </div>
                    <div className="rounded-xl bg-white border border-slate-200/80 px-3 py-2">
                      <div className="text-[11px] text-slate-500">适用模型</div>
                      <div className="font-semibold text-[#1D4ED8] mt-0.5 truncate" title={
                        formatAllowedModelsSummary(
                          selectedProduct.allowed_models,
                          selectedProduct.allowed_model_names,
                        ).labels.join('、')
                      }>
                        {formatAllowedModelsSummary(
                          selectedProduct.allowed_models,
                          selectedProduct.allowed_model_names,
                        ).isAll
                          ? '全站模型通用 (*)'
                          : formatAllowedModelsSummary(
                              selectedProduct.allowed_models,
                              selectedProduct.allowed_model_names,
                            ).labels.join(' / ')}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              <label className="pf-label" htmlFor="code_balance_yuan">
                单张激活码面额（元，全站通用余额）
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id="code_balance_yuan"
                  type="number"
                  min={1}
                  step="0.01"
                  required
                  value={balanceYuan}
                  onChange={(e) => setBalanceYuan(e.target.value)}
                  className="pf-input pf-num w-36"
                />
                {[10, 50, 100, 500, 1000].map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setBalanceYuan(String(v))}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold pf-num transition-colors ${
                      Number(balanceYuan) === v
                        ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8]'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                    }`}
                  >
                    ¥{v}
                  </button>
                ))}
              </div>
              <p className="text-[11px] pf-num font-semibold text-[#1D4ED8]">
                = {formatCredits(Math.round(Number(balanceYuan || 0) * 100))}（1 元 = 100 积分）
              </p>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
            <div>
              <label className="pf-label" htmlFor="code_count">
                生成数量（1 ~ 500 张）
              </label>
              <input
                id="code_count"
                type="number"
                min={1}
                max={500}
                required
                value={count}
                onChange={(e) => setCount(Number(e.target.value))}
                className="pf-input pf-num"
              />
              <div className="flex flex-wrap gap-1 mt-1.5">
                {[10, 50, 100, 200].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setCount(n)}
                    className="rounded-md bg-[#F1F4F8] px-2 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-[#EEF2FF] hover:text-[#1D4ED8]"
                  >
                    {n} 张
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="pf-label" htmlFor="code_prefix">
                自定义前缀（可选）
              </label>
              <input
                id="code_prefix"
                type="text"
                maxLength={10}
                value={prefix}
                onChange={(e) => setPrefix(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                placeholder={`默认自动 ${recommendedPrefix}`}
                className="pf-input font-mono uppercase text-xs"
              />
            </div>

            <div>
              <label className="pf-label" htmlFor="code_expires">
                过期日期（留空永久有效）
              </label>
              <input
                id="code_expires"
                type="date"
                value={expiresDate}
                onChange={(e) => setExpiresDate(e.target.value)}
                className="pf-input text-xs pf-num"
              />
            </div>
          </div>

          <div>
            <label className="pf-label" htmlFor="code_note">
              批次备注 / 售卖渠道标记
            </label>
            <input
              id="code_note"
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例：合作发卡商城 12 月补货批次"
              className="pf-input text-xs"
            />
          </div>

          <button type="submit" disabled={generating} className="pf-btn-primary w-full py-2.5">
            <Gift className="h-4 w-4" />
            {generating
              ? '正在原子事务批量签发...'
              : `一键批量签发 ${Math.max(1, Math.min(500, Math.round(Number(count) || 1)))} 张激活码`}
          </button>
        </form>

        {/* Right: Freshly Generated Copy Box */}
        <div className="lg:col-span-5 pf-panel p-6 flex flex-col justify-between space-y-4">
          {freshBatch ? (
            <>
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 border-b border-emerald-200/80 pb-3">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    <h3 className="text-sm font-bold text-emerald-900">
                      发卡结果复制箱（{freshBatch.codes.length} 张）
                    </h3>
                  </div>
                  {freshBatch.batchTag && (
                    <span className="font-mono text-[10px] rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-emerald-800">
                      {freshBatch.batchTag}
                    </span>
                  )}
                </div>

                <div className="rounded-xl bg-[#F8F9FB] border border-slate-200 px-3.5 py-2.5 text-xs text-slate-700">
                  <span className="text-slate-500">本批绑定权益：</span>
                  <strong className="text-[#0B1220]">{freshBatch.summary}</strong>
                </div>

                <div className="flex flex-wrap gap-2">
                  <CopyButton
                    text={freshPlainText}
                    label="一键复制全部纯激活码（每行一条）"
                    size="sm"
                  />
                  {freshBatch.batchTag && (
                    <>
                      <a
                        href={api.getAdminCodesExportUrl({
                          format: 'txt',
                          batchTag: freshBatch.batchTag,
                        })}
                        className="pf-btn-secondary py-1.5 px-3 text-xs"
                      >
                        <Download className="h-3.5 w-3.5 text-[#2563EB]" />
                        下载纯卡密 .txt
                      </a>
                      <a
                        href={api.getAdminCodesExportUrl({
                          format: 'csv',
                          batchTag: freshBatch.batchTag,
                        })}
                        className="pf-btn-secondary py-1.5 px-3 text-xs"
                      >
                        <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
                        下载台账 .csv
                      </a>
                    </>
                  )}
                </div>

                <pre className="rounded-2xl border border-slate-800 bg-[#0F172A] p-4 font-mono text-xs leading-6 text-sky-300 max-h-60 overflow-y-auto select-all">
                  {freshBatch.codes
                    .slice(0, 100)
                    .map((c) => c.code)
                    .join('\n')}
                  {freshBatch.codes.length > 100
                    ? `\n...（共 ${freshBatch.codes.length} 条，点击上方一键复制或下载 .txt 获取全量）`
                    : ''}
                </pre>
              </div>
              <p className="text-[11px] text-slate-400">
                纯文本每行一条、已自动剔除 0/O/1/I/L 易混淆字符，直接粘贴至外部发卡网即可自动发货。
              </p>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-10 px-4 space-y-3">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#EEF2FF] text-[#2563EB]">
                <Gift className="h-6 w-6" />
              </span>
              <div className="space-y-1">
                <div className="text-sm font-bold text-[#0B1220]">发卡结果复制箱</div>
                <p className="text-xs text-slate-500 max-w-xs leading-relaxed">
                  在左侧选择商城套餐或自定义余额并点击批量签发后，此处将立即弹出纯激活码复制箱与 TXT / CSV 导出按钮。
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Inventory & Redemption Table */}
      <div className="pf-panel overflow-hidden">
        <div className="border-b border-slate-200/80 px-5 py-4 space-y-3">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-[#0B1220]">
                全站激活码库存与核销台账（{codes.length}）
              </h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                支持按状态、绑定套餐或关键词（卡密/批次号/备注）检索，未核销激活码可随时一键作废。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={exportFilterTxtUrl}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-[#2563EB]/40 hover:text-[#1D4ED8] transition-colors"
              >
                <FileText className="h-3.5 w-3.5" />
                导出当前筛选 TXT
              </a>
              <a
                href={exportFilterCsvUrl}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-emerald-300 hover:text-emerald-700 transition-colors"
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                导出当前筛选 CSV
              </a>
              <button
                type="button"
                onClick={() => void loadCodes()}
                className="pf-btn-secondary py-1.5 px-3 text-xs"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                刷新
              </button>
            </div>
          </div>

          {/* Filter Toolbar */}
          <div className="flex flex-col lg:flex-row lg:items-center gap-2.5 pt-1">
            <div className="inline-flex flex-wrap rounded-xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1 text-xs self-start">
              {(
                [
                  { id: 'all', label: '全部状态' },
                  { id: 'unused', label: '未使用' },
                  { id: 'redeemed', label: '已核销' },
                  { id: 'revoked', label: '已作废' },
                ] as const
              ).map((st) => (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => setStatusFilter(st.id)}
                  className={`rounded-lg px-3 py-1 font-semibold transition-all ${
                    statusFilter === st.id
                      ? 'bg-white text-[#0B1220] shadow-soft'
                      : 'text-slate-500 hover:text-[#0B1220]'
                  }`}
                >
                  {st.label}
                </button>
              ))}
            </div>

            <select
              value={productFilter}
              onChange={(e) => setProductFilter(e.target.value)}
              className="pf-select py-1.5 text-xs w-full sm:w-56"
              aria-label="按套餐筛选"
            >
              <option value="all">全部套餐与余额类型</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>

            <div className="relative flex-1 min-w-[200px]">
              <Search className="pointer-events-none absolute left-3 top-2 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="搜索激活码、批次号 cdbat_... 或备注..."
                className="pf-input py-1.5 pl-8 text-xs"
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="p-5 space-y-2.5">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : codes.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">
            当前筛选条件下暂无激活码记录，可在上方按套餐一键批量生成。
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-semibold">激活码 / 批次</th>
                  <th className="px-4 py-3 font-semibold">绑定套餐与权益</th>
                  <th className="px-4 py-3 font-semibold">状态</th>
                  <th className="px-4 py-3 font-semibold">核销用户 / 有效期</th>
                  <th className="px-4 py-3 font-semibold">备注 / 创建时间</th>
                  <th className="px-5 py-3 font-semibold text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {codes.map((c) => {
                  const meta = getCodeStatusMeta(c.status);
                  const canRevoke = c.status === 'unused' || c.status === 'active';
                  return (
                    <tr key={c.id || c.code} className="hover:bg-[#F8F9FB]">
                      <td className="px-5 py-3.5 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <code className="font-mono font-bold text-[#0B1220]">{c.code}</code>
                          <CopyButton text={c.code} size="xs" />
                        </div>
                        {c.batchTag && (
                          <div className="font-mono text-[10px] text-slate-400 mt-0.5">
                            {c.batchTag}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-[#0B1220]">
                          {c.productName || '通用算力余额激活码'}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span className="pf-num text-[11px] font-bold text-emerald-700">
                            {formatCodeGrantSummary(c)}
                          </span>
                          {c.quotaBucket && c.quotaBucket !== 'balance_all' && (
                            <span className="font-mono text-[10px] rounded bg-[#F1F4F8] px-1.5 py-0.5 text-slate-500">
                              {c.quotaBucket}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                      </td>
                      <td className="px-4 py-3.5">
                        {c.status === 'redeemed' || c.status === 'used' ? (
                          <div>
                            <div className="font-medium text-[#0B1220]">
                              {c.redeemedUserEmail || c.redeemedOrgName || c.redeemedByOrgId || '已核销用户'}
                            </div>
                            <div className="pf-num text-[11px] text-slate-400">
                              {c.redeemedAt ? formatDateTime(c.redeemedAt) : '—'}
                            </div>
                          </div>
                        ) : c.status === 'revoked' || c.status === 'disabled' ? (
                          <div className="text-[11px] text-rose-600 pf-num">
                            作废于 {c.revokedAt ? formatDateTime(c.revokedAt) : '—'}
                          </div>
                        ) : (
                          <div className="text-[11px] text-slate-500 pf-num">
                            {c.expiresAt ? `截止 ${formatDateTime(c.expiresAt)}` : '永久有效'}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="text-slate-600 max-w-[180px] truncate" title={c.note || ''}>
                          {c.note || '—'}
                        </div>
                        <div className="pf-num text-[10px] text-slate-400 mt-0.5">
                          {formatDateTime(c.createdAt)}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 text-right whitespace-nowrap">
                        {canRevoke ? (
                          <button
                            type="button"
                            disabled={revokingId === c.id}
                            onClick={() => void handleRevoke(c)}
                            className="pf-btn-danger py-1 px-2.5 text-xs"
                          >
                            <Ban className="h-3.5 w-3.5" />
                            {revokingId === c.id ? '作废中...' : '作废'}
                          </button>
                        ) : (
                          <span className="text-slate-300">—</span>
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
    </div>
  );
}
