import React, { useMemo, useState } from 'react';
import { Check, Edit3, ExternalLink, Layers, Link2, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import { formatCents } from '@/components/admin/adminFormat';
import {
  formatAllowedModelsSummary,
  formatCredits,
  formatUnitCredits,
  getModelUnitLabel,
  getProductTypeLabel,
  isPerVideoModel,
  QUOTA_BUCKET_LABELS,
} from '@/lib/format';
import type { ModelItem, StoreProduct, StoreProductType } from '@/types/api';

interface Props {
  products: StoreProduct[];
  models: ModelItem[];
  onRefresh: () => Promise<void>;
}

function defaultQuotaBucketForType(productType: StoreProductType): string {
  if (productType === 'image_pack') return 'image_pro';
  if (productType === 'video_pack') return 'video_fast';
  return 'balance_all';
}

export function AdminProductsPanel({ products, models, onRefresh }: Props) {
  const toast = useToast();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<StoreProduct | null>(null);
  const [saving, setSaving] = useState(false);

  const [sku, setSku] = useState('');
  const [name, setName] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [productType, setProductType] = useState<StoreProductType>('image_pack');
  const [priceYuan, setPriceYuan] = useState('88');
  const [originalYuan, setOriginalYuan] = useState('120');
  const [grantBalanceYuan, setGrantBalanceYuan] = useState('0');
  const [grantImages, setGrantImages] = useState(1000);
  const [grantVideoSec, setGrantVideoSec] = useState(0);
  const [badge, setBadge] = useState('热卖推荐');
  const [featuresText, setFeaturesText] = useState('支持指定商业模型定向抵扣\n激活码一键秒核销，永不过期\n支持企业电子发票');
  const [buyUrl, setBuyUrl] = useState('');
  const [sortOrder, setSortOrder] = useState(50);
  const [enabled, setEnabled] = useState(true);
  const [allowAllModels, setAllowAllModels] = useState(false);
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([]);
  const [quotaBucket, setQuotaBucket] = useState('image_pro');

  const candidateModels = useMemo(() => {
    if (productType === 'image_pack') return models.filter((m) => m.unit_type === 'image');
    if (productType === 'video_pack') return models.filter((m) => m.unit_type === 'video');
    return models;
  }, [models, productType]);

  const bucketOptions = useMemo(() => {
    if (productType === 'image_pack') {
      return ['image_lite', 'image_pro', 'image_all'];
    }
    if (productType === 'video_pack') {
      return ['video_lite', 'video_fast', 'video_all'];
    }
    return ['balance_all'];
  }, [productType]);

  const openCreate = () => {
    setEditing(null);
    setSku(`PF-PACK-${Math.floor(100 + Math.random() * 900)}`);
    setName('');
    setSubtitle('');
    setProductType('image_pack');
    setPriceYuan('88');
    setOriginalYuan('120');
    setGrantBalanceYuan('0');
    setGrantImages(1000);
    setGrantVideoSec(0);
    setBadge('推荐');
    setFeaturesText('定向适用指定档位商业模型\n激活码一键核销，永不过期\n自动优先原子抵扣');
    setBuyUrl('');
    setSortOrder(50);
    setEnabled(true);
    const defaultImgIds = models
      .filter((m) => m.unit_type === 'image')
      .slice(0, 1)
      .map((m) => m.id);
    setAllowAllModels(defaultImgIds.length === 0);
    setSelectedModelIds(defaultImgIds);
    setQuotaBucket('image_lite');
    setModalOpen(true);
  };

  const openEdit = (p: StoreProduct) => {
    setEditing(p);
    setSku(p.sku);
    setName(p.name);
    setSubtitle(p.subtitle || '');
    setProductType(p.product_type);
    setPriceYuan((p.price_cents / 100).toString());
    setOriginalYuan((p.original_price_cents / 100).toString());
    setGrantBalanceYuan((p.grant_balance_cents / 100).toString());
    setGrantImages(p.grant_image_units);
    setGrantVideoSec(p.grant_video_seconds);
    setBadge(p.badge || '');
    setFeaturesText((p.features || []).join('\n'));
    setBuyUrl(p.customBuyUrl ?? p.custom_buy_url ?? '');
    setSortOrder(p.sort_order);
    setEnabled(p.enabled);
    const ids = p.allowed_models ?? [];
    const isAll = p.product_type === 'balance_pack' || ids.length === 0 || ids.includes('*');
    setAllowAllModels(isAll);
    setSelectedModelIds(isAll ? [] : ids.filter((id) => id !== '*'));
    setQuotaBucket(p.quota_bucket || defaultQuotaBucketForType(p.product_type));
    setModalOpen(true);
  };

  const handleProductTypeChange = (nextType: StoreProductType) => {
    setProductType(nextType);
    setQuotaBucket(defaultQuotaBucketForType(nextType));
    if (nextType === 'balance_pack') {
      setAllowAllModels(true);
      setSelectedModelIds([]);
    } else {
      const targetUnit = nextType === 'image_pack' ? 'image' : 'video';
      const validIds = selectedModelIds.filter((id) =>
        models.some((m) => m.id === id && m.unit_type === targetUnit),
      );
      if (validIds.length === 0 && !allowAllModels) {
        const firstMatch = models.find((m) => m.unit_type === targetUnit);
        setSelectedModelIds(firstMatch ? [firstMatch.id] : []);
      } else {
        setSelectedModelIds(validIds);
      }
    }
  };

  const toggleModelSelection = (modelId: string) => {
    setAllowAllModels(false);
    setSelectedModelIds((prev) =>
      prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId],
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const priceCents = Math.round(Number(priceYuan) * 100);
    const originalCents = Math.round(Number(originalYuan || priceYuan) * 100);
    if (!Number.isFinite(priceCents) || priceCents < 100) {
      toast.warning('商品售价至少为 ¥1.00');
      return;
    }

    if (productType !== 'balance_pack' && !allowAllModels && selectedModelIds.length === 0) {
      toast.warning('请至少勾选一个适用模型，或切换为「全站全部模型通用 (*)」');
      return;
    }

    const trimmedBuyUrl = buyUrl.trim();
    if (trimmedBuyUrl && !/^https?:\/\/[^\s]+$/i.test(trimmedBuyUrl)) {
      toast.warning('外部商城购买链接格式无效', '仅允许以 http:// 或 https:// 开头的安全外链（或留空）');
      return;
    }

    const features = featuresText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    const effectiveAllowedModels =
      productType === 'balance_pack' || allowAllModels ? ['*'] : selectedModelIds;
    const effectiveQuotaBucket =
      productType === 'balance_pack'
        ? 'balance_all'
        : quotaBucket.trim() || defaultQuotaBucketForType(productType);

    const payload = {
      sku: sku.trim().toUpperCase(),
      name: name.trim(),
      subtitle: subtitle.trim(),
      product_type: productType,
      price_cents: priceCents,
      original_price_cents: Math.max(priceCents, originalCents),
      grant_balance_cents: productType === 'balance_pack' ? Math.round(Number(grantBalanceYuan) * 100) : 0,
      grant_image_units: productType === 'image_pack' ? Math.max(1, Math.round(Number(grantImages))) : 0,
      grant_video_seconds: productType === 'video_pack' ? Math.max(1, Math.round(Number(grantVideoSec))) : 0,
      badge: badge.trim(),
      features,
      allowed_models: effectiveAllowedModels,
      quota_bucket: effectiveQuotaBucket,
      buy_url: trimmedBuyUrl,
      buyUrl: trimmedBuyUrl,
      sort_order: Math.round(Number(sortOrder) || 100),
      enabled,
    };

    setSaving(true);
    try {
      if (editing) {
        await api.updateAdminStoreProduct(editing.id, payload);
        toast.success(`套餐商品「${payload.name}」已更新`);
      } else {
        await api.createAdminStoreProduct(payload);
        toast.success(`新套餐商品「${payload.name}」已上架`);
      }
      setModalOpen(false);
      await onRefresh();
    } catch (err) {
      toast.error('保存商城商品失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: StoreProduct) => {
    if (!window.confirm(`确认删除商城套餐「${p.name}」？`)) return;
    try {
      await api.deleteAdminStoreProduct(p.id);
      toast.success('已删除该套餐商品');
      await onRefresh();
    } catch (err) {
      toast.error('删除失败', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-[#0B1220]">商城算力套餐包管理 ({products.length})</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            管理首页与计费中心展示的图片张数包、视频时长包与通用余额充值包，即时生效。
          </p>
        </div>
        <button type="button" onClick={openCreate} className="pf-btn-primary py-2 text-xs self-start">
          <Plus className="h-4 w-4" />
          新增商城套餐包
        </button>
      </div>

      <div className="pf-panel overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">商品名称 / SKU</th>
                <th className="px-4 py-3 font-semibold">类型</th>
                <th className="px-4 py-3 font-semibold">现价 / 原价</th>
                <th className="px-4 py-3 font-semibold">发放权益</th>
                <th className="px-4 py-3 font-semibold">适用模型范围 / 额度桶</th>
                <th className="px-4 py-3 font-semibold">外部购码链接</th>
                <th className="px-4 py-3 font-semibold">销量 / 排序</th>
                <th className="px-4 py-3 font-semibold">状态</th>
                <th className="px-5 py-3 font-semibold text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {products.map((p) => {
                return (
                  <tr key={p.id} className="hover:bg-[#F8F9FB]">
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-[#0B1220]">{p.name}</span>
                        {p.badge && <Badge tone="blue">{p.badge}</Badge>}
                      </div>
                      <div className="font-mono text-[11px] text-slate-400">{p.sku}</div>
                    </td>
                    <td className="px-4 py-3.5">
                      <Badge tone={p.product_type === 'video_pack' ? 'cyan' : 'blue'}>
                        {getProductTypeLabel(p.product_type)}
                      </Badge>
                    </td>
                    <td className="px-4 py-3.5 pf-num">
                      <span className="font-bold text-[#0B1220]">{formatCents(p.price_cents)}</span>
                      {p.original_price_cents > p.price_cents && (
                        <span className="ml-1.5 text-slate-400 line-through">
                          {formatCents(p.original_price_cents)}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 pf-num text-emerald-700 font-semibold">
                      {p.product_type === 'image_pack' ? (
                        `${p.grant_image_units.toLocaleString('zh-CN')} 张图片`
                      ) : p.product_type === 'video_pack' ? (
                        `${p.grant_video_seconds.toLocaleString('zh-CN')} 秒视频`
                      ) : (
                        <span>
                          {formatCredits(p.grant_balance_cents)}{' '}
                          <span className="text-[11px] font-normal text-slate-400">
                            ({formatCents(p.grant_balance_cents)})
                          </span>
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 max-w-[240px]">
                      {(() => {
                        const scope = formatAllowedModelsSummary(
                          p.allowed_models,
                          p.allowed_model_names,
                        );
                        return (
                          <div className="space-y-1">
                            <div className="flex flex-wrap gap-1">
                              {scope.isAll ? (
                                <span className="inline-flex items-center rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                                  全站通用 (*)
                                </span>
                              ) : (
                                scope.labels.map((label) => (
                                  <span
                                    key={label}
                                    className="inline-flex items-center rounded-full bg-[#F8F9FB] border border-slate-200 px-2 py-0.5 text-[10px] font-semibold text-[#0B1220]"
                                  >
                                    {label}
                                  </span>
                                ))
                              )}
                            </div>
                            {p.quota_bucket && (
                              <div className="font-mono text-[10px] text-slate-400">
                                桶: {p.quota_bucket}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="px-4 py-3.5">
                      {(() => {
                        const ownUrl = p.customBuyUrl || p.custom_buy_url || '';
                        if (ownUrl && /^https?:\/\//i.test(ownUrl)) {
                          return (
                            <a
                              href={ownUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-100 transition-colors"
                              title={ownUrl}
                            >
                              <Link2 className="h-3 w-3" />
                              专属直达
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          );
                        }
                        return (
                          <span className="text-[11px] text-slate-400">
                            跟随全站默认链接
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-4 py-3.5 pf-num text-slate-500">
                      已售 {p.sales_count} · 序 {p.sort_order}
                    </td>
                    <td className="px-4 py-3.5">
                      <Badge tone={p.enabled ? 'emerald' : 'slate'}>
                        {p.enabled ? '上架中' : '已下架'}
                      </Badge>
                    </td>
                    <td className="px-5 py-3.5 text-right whitespace-nowrap space-x-2">
                      <button
                        type="button"
                        onClick={() => openEdit(p)}
                        className="pf-btn-secondary py-1 px-2.5 text-xs"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(p)}
                        className="pf-btn-danger py-1 px-2 text-xs"
                        aria-label="删除套餐"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? `编辑商城套餐：${editing.name}` : '新增商城算力套餐包'}
        subtitle="配置价格、发放权益、定向适用模型范围与防倒挂额度桶隔离策略"
        maxWidthClass="max-w-2xl"
        noBodyScroll
      >
        <form onSubmit={handleSave} className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="pf-label" htmlFor="sp_sku">
                商品 SKU
              </label>
              <input
                id="sp_sku"
                type="text"
                required
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                className="pf-input font-mono text-xs uppercase"
              />
            </div>
            <div>
              <label className="pf-label" htmlFor="sp_type">
                套餐类型
              </label>
              <select
                id="sp_type"
                value={productType}
                onChange={(e) => handleProductTypeChange(e.target.value as StoreProductType)}
                className="pf-select"
              >
                <option value="image_pack">图片张数包 (image_pack)</option>
                <option value="video_pack">视频时长包 (video_pack)</option>
                <option value="balance_pack">通用余额充值包 (balance_pack)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="pf-label" htmlFor="sp_name">
                商品名称
              </label>
              <input
                id="sp_name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例：商业图像包 · 1,000 张"
                className="pf-input"
              />
            </div>
            <div>
              <label className="pf-label" htmlFor="sp_badge">
                角标徽章（可选）
              </label>
              <input
                id="sp_badge"
                type="text"
                value={badge}
                onChange={(e) => setBadge(e.target.value)}
                placeholder="热卖推荐 / 旗舰特惠"
                className="pf-input"
              />
            </div>
          </div>

          <div>
            <label className="pf-label" htmlFor="sp_sub">
              卖点副标题
            </label>
            <input
              id="sp_sub"
              type="text"
              value={subtitle}
              onChange={(e) => setSubtitle(e.target.value)}
              placeholder="折合 ¥0.088/张，高频商业出图首选"
              className="pf-input"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="pf-label" htmlFor="sp_price">
                售价（元）
              </label>
              <input
                id="sp_price"
                type="number"
                step="0.01"
                min={1}
                required
                value={priceYuan}
                onChange={(e) => setPriceYuan(e.target.value)}
                className="pf-input pf-num"
              />
            </div>
            <div>
              <label className="pf-label" htmlFor="sp_orig">
                划线原价（元）
              </label>
              <input
                id="sp_orig"
                type="number"
                step="0.01"
                min={1}
                value={originalYuan}
                onChange={(e) => setOriginalYuan(e.target.value)}
                className="pf-input pf-num"
              />
            </div>
            <div>
              {productType === 'image_pack' ? (
                <>
                  <label className="pf-label" htmlFor="sp_img_units">
                    发放图片张数
                  </label>
                  <input
                    id="sp_img_units"
                    type="number"
                    min={1}
                    required
                    value={grantImages}
                    onChange={(e) => setGrantImages(Number(e.target.value))}
                    className="pf-input pf-num"
                  />
                </>
              ) : productType === 'video_pack' ? (
                <>
                  <label className="pf-label" htmlFor="sp_vid_sec">
                    发放视频秒数
                  </label>
                  <input
                    id="sp_vid_sec"
                    type="number"
                    min={1}
                    required
                    value={grantVideoSec}
                    onChange={(e) => setGrantVideoSec(Number(e.target.value))}
                    className="pf-input pf-num"
                  />
                </>
              ) : (
                <>
                  <label className="pf-label" htmlFor="sp_bal">
                    实际到账余额（元）
                  </label>
                  <input
                    id="sp_bal"
                    type="number"
                    step="0.01"
                    min={1}
                    required
                    value={grantBalanceYuan}
                    onChange={(e) => setGrantBalanceYuan(e.target.value)}
                    className="pf-input pf-num"
                  />
                  <p className="text-[11px] pf-num font-semibold text-[#1D4ED8] mt-1">
                    到账积分：{formatCredits(Math.round(Number(grantBalanceYuan || 0) * 100))}（1 元 = 100 积分）
                  </p>
                </>
              )}
            </div>
          </div>

          {/* Applicable Models Binding & Anti-Arbitrage Bucket Section */}
          <div className="rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/55 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[#1D4ED8]">
                <Layers className="h-3.5 w-3.5" />
                <span>适用模型绑定与额度桶隔离（防高价模型倒挂）</span>
              </div>
              {productType !== 'balance_pack' && (
                <button
                  type="button"
                  onClick={() => {
                    const nextAll = !allowAllModels;
                    setAllowAllModels(nextAll);
                    if (nextAll) {
                      setSelectedModelIds([]);
                      setQuotaBucket(productType === 'image_pack' ? 'image_all' : 'video_all');
                    } else if (selectedModelIds.length === 0 && candidateModels[0]) {
                      setSelectedModelIds([candidateModels[0].id]);
                    }
                  }}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-all ${
                    allowAllModels
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                      : 'border-slate-200 bg-white text-slate-600 hover:border-[#2563EB]/40'
                  }`}
                >
                  {allowAllModels ? '✓ 已设为全站通用 (*)' : '一键设为全站通用 (*)'}
                </button>
              )}
            </div>

            {productType === 'balance_pack' ? (
              <div className="rounded-xl bg-white border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
                通用余额充值包默认绑定 <span className="font-mono font-bold">*</span>（全站所有图像与视频模型通用），额度桶固定为{' '}
                <span className="font-mono font-semibold">balance_all</span>。
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {candidateModels.map((m) => {
                    const checked = allowAllModels || selectedModelIds.includes(m.id);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => toggleModelSelection(m.id)}
                        className={`flex items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-all ${
                          checked
                            ? 'border-[#2563EB] bg-white shadow-soft'
                            : 'border-slate-200 bg-[#F8F9FB] hover:bg-white'
                        }`}
                      >
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                            checked
                              ? 'border-[#2563EB] bg-[#2563EB] text-white'
                              : 'border-slate-300 bg-white'
                          }`}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-xs font-bold text-[#0B1220] truncate">
                              {m.name}
                            </span>
                            <span className="pf-num text-[11px] font-bold text-[#1D4ED8] shrink-0">
                              {formatUnitCredits(
                                m.price_per_unit_cents,
                                m.unit_type,
                                getModelUnitLabel(m),
                              )}
                            </span>
                          </div>
                          <div className="font-mono text-[10px] text-slate-400 truncate">
                            {m.id}
                            {m.unit_type === 'video'
                              ? isPerVideoModel(m)
                                ? ' · 按条固定'
                                : ' · 按秒计费'
                              : ''}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div>
                    <label className="pf-label" htmlFor="sp_bucket">
                      归属定向额度桶 (quota_bucket)
                    </label>
                    <select
                      id="sp_bucket"
                      value={bucketOptions.includes(quotaBucket) ? quotaBucket : bucketOptions[0]}
                      onChange={(e) => setQuotaBucket(e.target.value)}
                      className="pf-select text-xs"
                    >
                      {bucketOptions.map((key) => (
                        <option key={key} value={key}>
                          {QUOTA_BUCKET_LABELS[key] || key}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="rounded-xl bg-white/80 border border-slate-200/80 px-3 py-2 text-[11px] text-slate-600 flex items-center">
                    同桶购买自动累加额度；调用未勾选的高阶模型时系统将严格拦截抵扣并改走钱包余额。
                  </div>
                </div>
              </>
            )}
          </div>

          <div>
            <label className="pf-label" htmlFor="sp_buy_url">
              外部商城购买链接（可选，留空自动使用全站默认发卡商城链接）
            </label>
            <input
              id="sp_buy_url"
              type="url"
              value={buyUrl}
              onChange={(e) => setBuyUrl(e.target.value)}
              placeholder="https://shop.example.com/item/prod-100"
              className="pf-input font-mono text-xs"
            />
          </div>

          <div>
            <label className="pf-label" htmlFor="sp_feat">
              权益特点列表（每行一条）
            </label>
            <textarea
              id="sp_feat"
              rows={3}
              value={featuresText}
              onChange={(e) => setFeaturesText(e.target.value)}
              className="pf-input text-xs"
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <label className="pf-label mb-0" htmlFor="sp_sort">
                排序权重（越小越靠前）
              </label>
              <input
                id="sp_sort"
                type="number"
                value={sortOrder}
                onChange={(e) => setSortOrder(Number(e.target.value))}
                className="pf-input pf-num w-24 py-1.5"
              />
            </div>
            <label className="flex items-center gap-2 text-xs font-medium text-[#0B1220] cursor-pointer">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="accent-[#2563EB]"
              />
              立即在商城上架
            </label>
          </div>
          </div>

          <div className="shrink-0 flex justify-end gap-2 px-6 py-4 border-t border-slate-200/80 bg-[#F8F9FB]">
            <button type="button" onClick={() => setModalOpen(false)} className="pf-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={saving} className="pf-btn-primary">
              {saving ? '保存中...' : '保存套餐商品'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
