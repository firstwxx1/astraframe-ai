import React, { useEffect, useState } from 'react';
import {
  ExternalLink,
  Gift,
  Info,
  Save,
  ShieldCheck,
  Store,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import type { PaymentConfigsAdmin } from '@/types/api';

interface Props {
  configs: PaymentConfigsAdmin | null;
  onRefresh: () => Promise<void>;
}

function isSafeHttpUrl(url: string): boolean {
  if (!url) return false;
  return /^https?:\/\/[^\s]+$/i.test(url.trim());
}

export function AdminPaymentConfigPanel({ configs, onRefresh }: Props) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);

  const [shopName, setShopName] = useState('官方激活码商城');
  const [buyUrl, setBuyUrl] = useState('');
  const [tip, setTip] = useState(
    '请先前往合作商城购买对应套餐或余额激活码，返回本站输入激活码即可 1 秒实时入账，永久有效。',
  );

  useEffect(() => {
    if (!configs) return;
    setShopName(configs.card_redeem.shop_name || '官方激活码商城');
    setBuyUrl(configs.card_redeem.buy_url || '');
    setTip(
      configs.card_redeem.instructions ||
        '请先前往合作商城购买对应套餐或余额激活码，返回本站输入激活码即可 1 秒实时入账，永久有效。',
    );
  }, [configs]);

  const trimmedBuyUrl = buyUrl.trim();
  const buyUrlValid = trimmedBuyUrl === '' || isSafeHttpUrl(trimmedBuyUrl);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!buyUrlValid) {
      toast.warning('外部商城链接格式无效', '仅允许使用 http:// 或 https:// 开头的安全外链');
      return;
    }

    setSaving(true);
    try {
      await api.updateAdminPaymentConfigs({
        card_redeem: {
          enabled: true,
          shop_name: shopName.trim() || '官方激活码商城',
          buy_url: trimmedBuyUrl,
          instructions: tip.trim(),
        },
      });
      toast.success('外部发卡商城与导购配置已保存并即时生效');
      await onRefresh();
    } catch (err) {
      toast.error('保存配置失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSave} className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-[#0B1220]">外部发卡商城与导购配置</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            配置合作发卡商城的名称、全站默认购买激活码链接及客户核销指引，保存后实时同步至商城首页与兑换中心。
          </p>
        </div>
        <button type="submit" disabled={saving || !buyUrlValid} className="pf-btn-primary py-2 text-xs self-start">
          <Save className="h-4 w-4" />
          {saving ? '正在保存...' : '保存发卡商城配置'}
        </button>
      </div>

      {/* Pure Redeem Mode Status Banner */}
      <div className="rounded-2xl border border-emerald-200 bg-emerald-50/80 px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white border border-emerald-200 text-emerald-600 shadow-soft">
            <ShieldCheck className="h-5 w-5" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-bold text-emerald-950">
                当前运行模式：纯激活码兑换模式（站内所有支付通道已关闭）
              </span>
              <Badge tone="emerald">REDEEM ONLY</Badge>
            </div>
            <p className="text-xs text-emerald-800/90 mt-1 leading-relaxed">
              站内直接下单与在线收款接口已在后端严格禁用。用户在您的外部发卡商城购买激活码后，回到本站一键输入即可原子秒充余额或定向算力包额度。
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left: Core Config Form */}
        <div className="lg:col-span-7 pf-panel p-6 space-y-5">
          <div className="flex items-center gap-2 border-b border-slate-200/80 pb-3">
            <Store className="h-4 w-4 text-[#2563EB]" />
            <h3 className="text-sm font-bold text-[#0B1220]">合作发卡商城基础信息</h3>
          </div>

          <div>
            <label className="pf-label" htmlFor="shop_name">
              外部发卡商城名称
            </label>
            <input
              id="shop_name"
              type="text"
              value={shopName}
              onChange={(e) => setShopName(e.target.value)}
              placeholder="例：星辰发卡商城 / 官方自营卡密店"
              className="pf-input"
            />
            <p className="text-[11px] text-slate-400 mt-1">
              将展示在客户兑换中心与套餐导购弹窗的引导卡片中。
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label className="pf-label mb-0" htmlFor="shop_buy_url">
                全站默认购买激活码链接 (HTTP / HTTPS)
              </label>
              {isSafeHttpUrl(trimmedBuyUrl) && (
                <a
                  href={trimmedBuyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#2563EB] hover:underline"
                >
                  测试打开外链
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
            <input
              id="shop_buy_url"
              type="url"
              value={buyUrl}
              onChange={(e) => setBuyUrl(e.target.value)}
              placeholder="https://shop.example.com/prismforge"
              className={`pf-input font-mono text-xs ${
                !buyUrlValid ? 'border-rose-400 focus:border-rose-500' : ''
              }`}
            />
            {!buyUrlValid ? (
              <p className="text-[11px] text-rose-600 mt-1">
                请输入以 https:// 或 http:// 开头的合法外部商城网址（或留空）。
              </p>
            ) : (
              <p className="text-[11px] text-slate-400 mt-1">
                未配置单品专属外链的套餐将自动跳转此默认商城链接；留空时前台仅显示联系指引。
              </p>
            )}
          </div>

          <div>
            <label className="pf-label" htmlFor="shop_tip">
              客户购买与兑换指引文案
            </label>
            <textarea
              id="shop_tip"
              rows={3}
              value={tip}
              onChange={(e) => setTip(e.target.value)}
              placeholder="请先前往合作商城购买对应套餐或余额激活码，返回本站输入激活码即可 1 秒实时入账，永久有效。"
              className="pf-input text-xs resize-none"
            />
          </div>

          <div className="rounded-xl border border-[#C7D2FE] bg-[#EEF2FF]/65 p-3.5 flex items-start gap-2.5 text-xs text-[#1E3A8A]">
            <Info className="h-4 w-4 text-[#2563EB] shrink-0 mt-0.5" />
            <span className="leading-relaxed">
              <strong>分套餐直达链接提示：</strong>
              您也可前往「<strong>5. 商城套餐包</strong>」编辑任意单个套餐，为其单独配置直达外部商城具体商品详情页的「外部商城购买链接（可选）」；留空则自动使用此处的全站默认链接。
            </span>
          </div>
        </div>

        {/* Right: Live Customer Preview Card */}
        <div className="lg:col-span-5 pf-panel p-6 space-y-4 self-start">
          <div className="flex items-center justify-between border-b border-slate-200/80 pb-3">
            <div className="flex items-center gap-2">
              <Gift className="h-4 w-4 text-[#2563EB]" />
              <h3 className="text-sm font-bold text-[#0B1220]">前台客户导购卡片预览</h3>
            </div>
            <Badge tone="blue">实时预览</Badge>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-gradient-to-br from-[#F8FAFC] via-white to-[#EEF2FF]/60 p-5 space-y-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#0B1220]">
                {shopName.trim() || '官方激活码商城'}
              </span>
              <Badge tone="emerald">秒级核销</Badge>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              {tip.trim() ||
                '请先前往合作商城购买对应套餐或余额激活码，返回本站输入激活码即可 1 秒实时入账，永久有效。'}
            </p>
            {isSafeHttpUrl(trimmedBuyUrl) ? (
              <a
                href={trimmedBuyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="pf-btn-primary w-full py-2.5 text-xs justify-center"
              >
                前往商城购买激活码
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-300 bg-white/80 px-3.5 py-2.5 text-center text-[11px] text-slate-500">
                暂未填写默认外链（前台将显示温和购码提示，配置外链后立即呈现高亮跳转按钮）
              </div>
            )}
          </div>

          <div className="text-[11px] text-slate-500 space-y-1.5 leading-relaxed pt-1">
            <p>• 激活码在「6. 激活码发卡中心」支持按商城套餐批量签发 1~500 张，并可一键导出纯 TXT 导入您的外部商城。</p>
            <p>• 若外部商城支持自动发卡回调，可在「8. 运营开放 API」使用 <code className="font-mono text-[#1D4ED8]">pf_admin_</code> 密钥实时调用发码接口。</p>
          </div>
        </div>
      </div>
    </form>
  );
}
