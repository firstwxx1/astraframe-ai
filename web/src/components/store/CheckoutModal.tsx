import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Clapperboard,
  ExternalLink,
  Film,
  Gift,
  Image as ImageIcon,
  Layers,
  Loader2,
  Wallet,
} from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { useAuth } from '@/context/AuthContext';
import { usePublicConfig } from '@/context/PublicConfigContext';
import { useToast } from '@/context/ToastContext';
import {
  filterActiveAllowedItems,
  formatLiveUniversalScope,
} from '@/hooks/useLiveModels';
import { api, ApiError } from '@/lib/api';
import { formatAllowedModelsSummary, formatCredits } from '@/lib/format';
import type {
  ModelItem,
  PublicPaymentMethods,
  RedeemCodeResult,
  RedeemShopConfig,
  StoreProduct,
} from '@/types/api';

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

interface CheckoutModalProps {
  open: boolean;
  onClose: () => void;
  product?: StoreProduct | null;
  paymentMethods?: PublicPaymentMethods | null;
  redeemShop?: RedeemShopConfig | null;
  liveModels?: ModelItem[];
  onOrderCompleted?: () => void;
}

export function CheckoutModal({
  open,
  onClose,
  product = null,
  paymentMethods,
  redeemShop,
  liveModels = [],
  onOrderCompleted,
}: CheckoutModalProps) {
  const { user, org, refreshAuth, updateOrgBalances } = useAuth();
  const publicCfg = usePublicConfig();
  const toast = useToast();

  const [redeemCode, setRedeemCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [redeemedResult, setRedeemedResult] = useState<RedeemCodeResult | null>(null);

  const prevOpenRef = useRef(false);
  const prevProductIdRef = useRef<string | null>(null);

  useEffect(() => {
    const productId = product?.id ?? null;
    const newlyOpened = open && !prevOpenRef.current;
    const productSwitched = open && productId !== prevProductIdRef.current;

    if (newlyOpened || productSwitched) {
      setRedeemCode('');
      setErrorMsg(null);
      setRedeemedResult(null);
    }

    prevOpenRef.current = open;
    prevProductIdRef.current = productId;
  }, [open, product?.id]);

  const liveImageModels = liveModels.filter((m) => m.unit_type === 'image');
  const liveVideoModels = liveModels.filter((m) => m.unit_type === 'video');
  const universalScopeLabel = formatLiveUniversalScope(
    liveImageModels.length,
    liveVideoModels.length,
  );

  const grantSummary = product
    ? product.product_type === 'image_pack'
      ? `${product.grant_image_units.toLocaleString('zh-CN')} 张生图额度`
      : product.product_type === 'video_pack'
        ? `${product.grant_video_seconds.toLocaleString('zh-CN')} 秒视频额度`
        : `${formatCredits(product.grant_balance_cents)}（通用）`
    : null;

  const grantHighlight = product
    ? product.product_type === 'image_pack'
      ? `${product.grant_image_units.toLocaleString('zh-CN')} 张`
      : product.product_type === 'video_pack'
        ? `${product.grant_video_seconds.toLocaleString('zh-CN')} 秒`
        : formatCredits(product.grant_balance_cents)
    : null;

  const productScope = product
    ? formatAllowedModelsSummary(
        product.allowed_models,
        product.allowed_model_names,
        product.allowed_model_items,
      )
    : null;
  const activeScopeItems = productScope
    ? filterActiveAllowedItems(productScope.items, liveModels)
    : [];

  const shopName =
    redeemShop?.shopName ||
    paymentMethods?.card_redeem?.shop_name ||
    publicCfg.redeemShop?.shopName ||
    '合作商城';

  const safeBuyUrl = sanitizeExternalHttpUrl(
    product?.buyUrl ||
      product?.buy_url ||
      redeemShop?.buyUrl ||
      paymentMethods?.card_redeem?.buy_url ||
      publicCfg.redeemShop?.buyUrl,
  );

  const redeemedScope = redeemedResult
    ? formatAllowedModelsSummary(
        redeemedResult.allowedModels,
        undefined,
        redeemedResult.allowedModelItems,
      )
    : productScope;
  const redeemedActiveItems = redeemedScope
    ? filterActiveAllowedItems(redeemedScope.items, liveModels)
    : [];

  const primaryModelId =
    redeemedActiveItems[0]?.id ||
    activeScopeItems[0]?.id ||
    (product?.product_type === 'video_pack' ? liveVideoModels[0]?.id : liveImageModels[0]?.id) ||
    liveModels[0]?.id ||
    '';

  const handleRedeemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const normalized = redeemCode.replace(/\s+/g, '').toUpperCase();
    if (!normalized) {
      setErrorMsg('请输入兑换码');
      toast.warning('请输入兑换码');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.redeemCode(normalized);
      updateOrgBalances(res.balanceAfterCents, undefined, {
        image_quota_remaining: res.imageQuotaRemaining,
        video_seconds_remaining: res.videoSecondsRemaining,
        quota_buckets: res.quotaBuckets,
      });
      await refreshAuth();
      setRedeemedResult(res);
      setRedeemCode('');

      const creditParts: string[] = [];
      if (res.grantImageUnits > 0) {
        creditParts.push(`${res.grantImageUnits.toLocaleString('zh-CN')} 张生图额度`);
      }
      if (res.grantVideoSeconds > 0) {
        creditParts.push(`${res.grantVideoSeconds.toLocaleString('zh-CN')} 秒视频时长`);
      }
      if (res.creditedCents > 0) {
        creditParts.push(formatCredits(res.creditedCents));
      }
      toast.success(
        `兑换码 ${res.code} 核销成功`,
        creditParts.length > 0 ? `已到账 ${creditParts.join(' + ')}` : '积分权益已实时入账',
      );
      onOrderCompleted?.();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : '兑换码核销失败，请核对后重试';
      setErrorMsg(msg);
      toast.error('核销失败', msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={product ? product.name : '输入兑换码 · 即时入账'}
      subtitle={
        product
          ? `${grantSummary} · 合作商城购码后在此核销`
          : '支持生图张数包、视频时长包与通用积分兑换码'
      }
      maxWidthClass="max-w-lg"
    >
      {redeemedResult ? (
        <div className="space-y-4">
          {/* Credited Summary */}
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/75 p-4 space-y-3">
            <div className="flex items-center gap-2.5">
              <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" />
              <div className="min-w-0">
                <div className="text-sm font-bold text-[#0B1220]">
                  核销成功 · {redeemedResult.productName || product?.name || '算力权益已到账'}
                </div>
                <div className="text-xs text-slate-500 font-mono truncate">
                  {redeemedResult.code}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              {redeemedResult.grantImageUnits > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[#C7D2FE] bg-white px-3 py-1 text-xs font-bold text-[#1D4ED8] pf-num">
                  <ImageIcon className="h-3.5 w-3.5" />+
                  {redeemedResult.grantImageUnits.toLocaleString('zh-CN')} 张
                </span>
              )}
              {redeemedResult.grantVideoSeconds > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-white px-3 py-1 text-xs font-bold text-sky-700 pf-num">
                  <Film className="h-3.5 w-3.5" />+
                  {redeemedResult.grantVideoSeconds.toLocaleString('zh-CN')} 秒
                </span>
              )}
              {redeemedResult.creditedCents > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-white px-3 py-1 text-xs font-bold text-emerald-700 pf-num">
                  <Wallet className="h-3.5 w-3.5" />
                  {formatCredits(redeemedResult.creditedCents, true)}
                </span>
              )}
            </div>
          </div>

          {/* Updated 3 Assets */}
          <div className="grid grid-cols-3 gap-2.5">
            <div className="rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3 py-2.5 text-center">
              <div className="text-[11px] text-slate-500">可用积分</div>
              <div className="pf-num text-sm font-bold text-[#0B1220] mt-0.5">
                {formatCredits(org?.balance_cents ?? redeemedResult.balanceAfterCents)}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3 py-2.5 text-center">
              <div className="text-[11px] text-slate-500">图片</div>
              <div className="pf-num text-sm font-bold text-[#2563EB] mt-0.5">
                {(org?.image_quota_remaining ?? redeemedResult.imageQuotaRemaining).toLocaleString(
                  'zh-CN',
                )}{' '}
                张
              </div>
            </div>
            <div className="rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3 py-2.5 text-center">
              <div className="text-[11px] text-slate-500">视频</div>
              <div className="pf-num text-sm font-bold text-sky-700 mt-0.5">
                {(
                  org?.video_seconds_remaining ?? redeemedResult.videoSecondsRemaining
                ).toLocaleString('zh-CN')}{' '}
                秒
              </div>
            </div>
          </div>

          {/* 2 Quick Shortcuts */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            <Link
              to={
                primaryModelId
                  ? `/studio?model=${encodeURIComponent(primaryModelId)}`
                  : '/studio'
              }
              onClick={onClose}
              className="pf-btn-primary py-2.5 text-xs"
            >
              <Clapperboard className="h-3.5 w-3.5" />
              进入 Flow 工作室
            </Link>
            <Link to="/console/batch" onClick={onClose} className="pf-btn-secondary py-2.5 text-xs">
              <Layers className="h-3.5 w-3.5 text-[#2563EB]" />
              前往批量做图
            </Link>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-xs">
            <button
              type="button"
              onClick={() => {
                setRedeemedResult(null);
                setErrorMsg(null);
              }}
              className="font-semibold text-[#2563EB] hover:underline"
            >
              继续兑换其他码
            </button>
            <button type="button" onClick={onClose} className="text-slate-500 hover:text-[#0B1220]">
              关闭
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Optional Compact Product Equity Summary Row (zero RMB pricing) */}
          {product && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-slate-200/80 bg-[#F8F9FB] px-4 py-3">
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-bold text-[#0B1220] truncate">{product.name}</div>
                <div className="text-[11px] text-slate-500 truncate">
                  {productScope?.isAll
                    ? universalScopeLabel
                    : activeScopeItems.length > 0
                      ? `适用：${activeScopeItems.map((i) => i.name).join(' / ')}`
                      : universalScopeLabel}
                </div>
              </div>
              <div className="text-right shrink-0">
                <div className="pf-num text-base font-extrabold text-emerald-700 whitespace-nowrap">
                  {grantHighlight}
                </div>
                <div className="text-[11px] text-slate-500">核销即到账</div>
              </div>
            </div>
          )}

          {/* Main Redeem Input */}
          {!user ? (
            <div className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-slate-600 leading-relaxed">
                登录后即可将兑换码实时核销至您的个人或团队账户。
              </div>
              <Link
                to={
                  product
                    ? `/auth?redirect=checkout&product=${encodeURIComponent(product.id)}`
                    : '/auth?redirect=/'
                }
                onClick={onClose}
                className="pf-btn-primary py-2.5 px-4 text-xs whitespace-nowrap shrink-0"
              >
                登录 / 注册后兑换
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          ) : (
            <form onSubmit={handleRedeemSubmit} className="space-y-3">
              <input
                id="modal_activation_code"
                type="text"
                autoFocus
                required
                value={redeemCode}
                onChange={(e) => {
                  setRedeemCode(e.target.value.replace(/\s+/g, '').toUpperCase());
                  if (errorMsg) setErrorMsg(null);
                }}
                placeholder="输入兑换码，如 PFIMG-XXXX-XXXX-XXXX"
                className="pf-input font-mono text-sm sm:text-base uppercase tracking-wider py-3.5"
              />

              {errorMsg && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                  <AlertCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{errorMsg}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting || !redeemCode.trim()}
                className="pf-btn-primary w-full py-3 text-sm"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在核销入账...
                  </>
                ) : (
                  <>
                    <Gift className="h-4 w-4" />
                    立即核销入账
                  </>
                )}
              </button>
            </form>
          )}

          {/* Partner Shop Purchase Link */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-3 border-t border-slate-100 text-xs">
            <span className="text-slate-500">还没有兑换码？</span>
            {safeBuyUrl ? (
              <a
                href={safeBuyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-semibold text-[#2563EB] hover:text-[#1D4ED8] hover:underline whitespace-nowrap"
              >
                <span>前往{shopName}购买</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" />
              </a>
            ) : (
              <span className="text-slate-500">请前往合作商城或联系客服购码后输入核销</span>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
