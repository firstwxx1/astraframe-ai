import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  KeyRound,
  Plus,
  Terminal,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import type { AdminApiKeyItem } from '@/types/api';

const ADMIN_SCOPES = [
  { id: 'admin:*', label: '全量运营管理权限 (admin:*)' },
  { id: 'channels:manage', label: '上游渠道接入与测试 (channels:manage)' },
  { id: 'models:manage', label: '模型商品上下架与调价 (models:manage)' },
  { id: 'products:manage', label: '商城套餐包与外链管理 (products:manage)' },
  { id: 'codes:manage', label: '激活码批量签发、作废与导出 (codes:manage)' },
  { id: 'payments:manage', label: '外部发卡商城与导购配置 (payments:manage)' },
  { id: 'orgs:manage', label: '客户账户与人工调账治理 (orgs:manage)' },
  { id: 'audit:read', label: '全站安全审计日志只读 (audit:read)' },
];

type DocLang = 'curl' | 'python' | 'node';

interface Props {
  apiKeys: AdminApiKeyItem[];
  onRefresh: () => Promise<void>;
}

export function AdminApiPanel({ apiKeys, onRefresh }: Props) {
  const toast = useToast();

  const [createOpen, setCreateOpen] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['admin:*']);
  const [rpm, setRpm] = useState(120);
  const [creating, setCreating] = useState(false);
  const [plainKeyReveal, setPlainKeyReveal] = useState<string | null>(null);
  const [lang, setLang] = useState<DocLang>('curl');

  const origin = useMemo(() => {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin;
    }
    return 'https://your-domain.example.com';
  }, []);

  const docExamples = useMemo(
    () => [
      {
        title: '1. 通过 API 接入上游图片 / 视频渠道',
        endpoint: 'POST /api/admin/v1/channels',
        snippets: {
          curl: `curl -X POST "${origin}/api/admin/v1/channels" \\
  -H "Authorization: Bearer pf_admin_your_admin_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "name": "主用 OpenAI 兼容生图通道",
    "channel_type": "image",
    "protocol": "openai_compatible",
    "base_url": "https://api.openai.com/v1/images/generations",
    "api_key": "sk-upstream-secret",
    "cost_per_unit_cents": 8,
    "enabled": true
  }'`,
          python: `import requests

r = requests.post(
    "${origin}/api/admin/v1/channels",
    headers={"Authorization": "Bearer pf_admin_your_admin_key"},
    json={
        "name": "主用 OpenAI 兼容生图通道",
        "channel_type": "image",
        "protocol": "openai_compatible",
        "base_url": "https://api.openai.com/v1/images/generations",
        "api_key": "sk-upstream-secret",
        "cost_per_unit_cents": 8,
        "enabled": True,
    },
)
print(r.status_code, r.json())`,
          node: `const res = await fetch('${origin}/api/admin/v1/channels', {
  method: 'POST',
  headers: {
    'Authorization': 'Bearer pf_admin_your_admin_key',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    name: '主用 OpenAI 兼容生图通道',
    channel_type: 'image',
    protocol: 'openai_compatible',
    base_url: 'https://api.openai.com/v1/images/generations',
    api_key: 'sk-upstream-secret',
    cost_per_unit_cents: 8,
    enabled: true,
  }),
});
console.log(await res.json());`,
        },
      },
      {
        title: '2. 绑定上游渠道并实时调整模型对外售价',
        endpoint: 'PATCH /api/admin/v1/models/:id',
        snippets: {
          curl: `curl -X PATCH "${origin}/api/admin/v1/models/gpt-image-2.5" \\
  -H "Authorization: Bearer pf_admin_your_admin_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "channel_id": "chn_xxx",
    "upstream_model_id": "gpt-image-2.5",
    "price_per_unit_cents": 28,
    "status": "active"
  }'`,
          python: `r = requests.patch(
    "${origin}/api/admin/v1/models/gpt-image-2.5",
    headers={"Authorization": "Bearer pf_admin_your_admin_key"},
    json={
        "channel_id": "chn_xxx",
        "upstream_model_id": "gpt-image-2.5",
        "price_per_unit_cents": 28,
        "status": "active",
    },
)
print(r.json())`,
          node: `const res = await fetch('${origin}/api/admin/v1/models/gpt-image-2.5', {
  method: 'PATCH',
  headers: {
    'Authorization': 'Bearer pf_admin_your_admin_key',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    channel_id: 'chn_xxx',
    upstream_model_id: 'gpt-image-2.5',
    price_per_unit_cents: 28,
    status: 'active',
  }),
});
console.log(await res.json());`,
        },
      },
      {
        title: '3. 查询在售套餐商品列表（获取 product_id 用于自动发码）',
        endpoint: 'GET /api/admin/v1/store-products',
        snippets: {
          curl: `curl "${origin}/api/admin/v1/store-products" \\
  -H "Authorization: Bearer pf_admin_your_admin_key"`,
          python: `import requests

r = requests.get(
    "${origin}/api/admin/v1/store-products",
    headers={"Authorization": "Bearer pf_admin_your_admin_key"},
)
for p in r.json().get("products", []):
    print(p["id"], p["sku"], p["name"], p["price_cents"])`,
          node: `const res = await fetch('${origin}/api/admin/v1/store-products', {
  headers: { 'Authorization': 'Bearer pf_admin_your_admin_key' },
});
const { products } = await res.json();
console.log(products.map((p) => ({ id: p.id, name: p.name })));`,
        },
      },
      {
        title: '4. 检索激活码库存状态并导出纯卡密 TXT / 台账 CSV',
        endpoint: 'GET /api/admin/v1/codes · GET /api/admin/v1/codes/export',
        snippets: {
          curl: `# 查询指定套餐未使用的库存激活码
curl "${origin}/api/admin/v1/codes?status=unused&productId=prod_img_100&limit=100" \\
  -H "Authorization: Bearer pf_admin_your_admin_key"

# 导出全部未使用纯卡密 TXT（每行一条，直接导入外部商城）
curl -L "${origin}/api/admin/v1/codes/export?format=txt&status=unused" \\
  -H "Authorization: Bearer pf_admin_your_admin_key" -o unused_codes.txt`,
          python: `headers = {"Authorization": "Bearer pf_admin_your_admin_key"}
unused = requests.get(
    "${origin}/api/admin/v1/codes",
    headers=headers,
    params={"status": "unused", "productId": "prod_img_100", "limit": 100},
).json()
print("可售库存：", len(unused.get("codes", [])))`,
          node: `const headers = { 'Authorization': 'Bearer pf_admin_your_admin_key' };
const resp = await fetch('${origin}/api/admin/v1/codes?status=unused&productId=prod_img_100', {
  headers,
});
console.log(await resp.json());`,
        },
      },
      {
        title: '5. 外部发卡商城自动发码对接（按 product_id 动态实时生成套餐激活码）',
        endpoint: 'POST /api/admin/v1/codes/batch',
        snippets: {
          curl: `# 客户在您的外部商城付款后，商城服务端实时调用此接口动态签发 1 张绑定套餐的激活码
curl -X POST "${origin}/api/admin/v1/codes/batch" \\
  -H "Authorization: Bearer pf_admin_your_admin_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "count": 1,
    "product_id": "prod_img_100",
    "note": "外部商城订单 #EXT-20261215-001 自动发码"
  }'

# 返回示例：{"batchTag":"cdbat_...","codes":[{"code":"PFIMG-8K4M-9X2P-7Q3W","productName":"GPT Image 2 入门生图包 · 100 张","grantImageUnits":100,...}]}`,
          python: `import requests

# 外部发卡商城支付成功 Webhook 回调中调用，实时生成 1 张套餐激活码发给买家
def issue_activation_code(product_id: str, external_order_no: str) -> str:
    resp = requests.post(
        "${origin}/api/admin/v1/codes/batch",
        headers={
            "Authorization": "Bearer pf_admin_your_admin_key",
            "Content-Type": "application/json",
        },
        json={
            "count": 1,
            "product_id": product_id,  # 例: "prod_img_100" / "prod_vid_60" / "prod_bal_500"
            "note": f"外部商城订单 {external_order_no} 自动发码",
        },
        timeout=15,
    )
    resp.raise_for_status()
    data = resp.json()
    return data["codes"][0]["code"]

code = issue_activation_code("prod_img_100", "EXT-20261215-001")
print("发货激活码:", code)`,
          node: `// 外部发卡商城付款回调中实时动态生成绑定套餐的激活码
async function issueActivationCode(productId, externalOrderNo) {
  const res = await fetch('${origin}/api/admin/v1/codes/batch', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer pf_admin_your_admin_key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      count: 1,
      product_id: productId, // 如 "prod_img_100" / "prod_vid_60" / "prod_bal_500"
      note: \`外部商城订单 \${externalOrderNo} 自动发码\`,
    }),
  });
  if (!res.ok) throw new Error(\`发码失败: HTTP \${res.status}\`);
  const data = await res.json();
  return data.codes[0].code;
}

const code = await issueActivationCode('prod_img_100', 'EXT-20261215-001');
console.log('发货激活码:', code);`,
        },
      },
    ],
    [origin],
  );

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyName.trim() || scopes.length === 0) {
      toast.warning('请填写密钥名称并至少选择一个运营 Scope');
      return;
    }
    setCreating(true);
    try {
      const res = await api.createAdminApiKey({
        name: keyName.trim(),
        scopes,
        rate_limit_rpm: Math.max(1, Math.min(600, Number(rpm) || 120)),
      });
      setCreateOpen(false);
      setKeyName('');
      setPlainKeyReveal(res.plain_key);
      toast.success('运营开放 API Key 已生成', '请立即复制保存明文密钥');
      await onRefresh();
    } catch (err) {
      toast.error('创建运营密钥失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (k: AdminApiKeyItem) => {
    if (!window.confirm(`确定永久吊销运营 API Key「${k.name}」(${k.key_prefix}) 吗？`)) return;
    try {
      await api.revokeAdminApiKey(k.id);
      toast.success('运营密钥已立即吊销');
      await onRefresh();
    } catch (err) {
      toast.error('吊销失败', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <div className="space-y-6">
      {/* Keys Management */}
      <div className="pf-panel overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
          <div>
            <h2 className="text-base font-bold text-[#0B1220]">运营开放 API 密钥（pf_admin_...）</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              用于外部 ERP、发卡机器人或运维脚本调用{' '}
              <code className="font-mono font-semibold text-[#1D4ED8] bg-[#EEF2FF] px-1.5 py-0.5 rounded">
                /api/admin/v1/*
              </code>
              ；严禁普通客户 <code className="font-mono">pf_live_</code> 密钥访问。
            </p>
          </div>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="pf-btn-primary py-2 text-xs self-start shrink-0"
          >
            <Plus className="h-4 w-4" />
            生成运营 API Key
          </button>
        </div>

        {apiKeys.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            尚未创建运营开放 API Key，点击右上角即可生成高权限 <span className="font-mono">pf_admin_</span> 密钥。
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {apiKeys.map((k) => {
              const revoked = k.status === 'revoked';
              return (
                <div
                  key={k.id}
                  className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-4 text-xs hover:bg-[#F8F9FB] ${
                    revoked ? 'opacity-55' : ''
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <KeyRound className="h-3.5 w-3.5 text-[#2563EB]" />
                      <span className="font-bold text-[#0B1220]">{k.name}</span>
                      <code className="rounded-lg bg-[#F1F4F8] border border-slate-200 px-2 py-0.5 font-mono text-slate-700">
                        {k.key_prefix}
                      </code>
                      <Badge tone={revoked ? 'rose' : 'emerald'}>
                        {revoked ? '已吊销' : '生效中'}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                      {(k.scopes || []).map((sc) => (
                        <span
                          key={sc}
                          className="rounded-lg bg-[#F8F9FB] border border-slate-200/80 px-2 py-0.5 font-mono text-slate-600"
                        >
                          {sc}
                        </span>
                      ))}
                      <span className="pf-num">限流 {k.rate_limit_rpm} RPM</span>
                      <span className="pf-num">创建于 {formatDateTime(k.created_at)}</span>
                    </div>
                  </div>
                  {!revoked && (
                    <button
                      type="button"
                      onClick={() => void handleRevoke(k)}
                      className="pf-btn-danger py-1.5 px-3 text-xs self-start sm:self-center shrink-0"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      吊销密钥
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Built-in Dynamic Admin API Docs (Stripe-style Dark Terminals inside White Card) */}
      <div className="pf-panel p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 pb-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Code2 className="h-4 w-4 text-[#2563EB]" />
              <h2 className="text-base font-bold text-[#0B1220]">平台运营开放 API 接入文档</h2>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>Admin Base URL：</span>
              <code className="font-mono font-bold text-[#1D4ED8] bg-[#EEF2FF] px-2 py-0.5 rounded-lg">
                {origin}/api/admin/v1
              </code>
              <CopyButton text={`${origin}/api/admin/v1`} size="xs" />
            </div>
          </div>

          <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1 text-xs self-start">
            {(
              [
                { id: 'curl', label: 'cURL' },
                { id: 'python', label: 'Python' },
                { id: 'node', label: 'Node.js' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setLang(t.id)}
                className={`rounded-lg px-3 py-1 font-semibold transition-all ${
                  lang === t.id
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-500 hover:text-[#0B1220]'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-4">
          {docExamples.map((ex) => (
            <div key={ex.title} className="rounded-2xl border border-slate-800 bg-[#0F172A] overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#1E293B] px-4 py-2.5 text-xs">
                <div className="flex items-center gap-2">
                  <Terminal className="h-3.5 w-3.5 text-sky-400" />
                  <span className="font-semibold text-white">{ex.title}</span>
                  <span className="hidden md:inline font-mono text-[11px] text-slate-400">
                    {ex.endpoint}
                  </span>
                </div>
                <CopyButton text={ex.snippets[lang]} size="xs" variant="dark" />
              </div>
              <pre className="overflow-x-auto p-4 font-mono text-xs leading-6 text-slate-200">
                <code>{ex.snippets[lang]}</code>
              </pre>
            </div>
          ))}
        </div>
      </div>

      {/* Create Key Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="生成运营开放 API 密钥 (pf_admin_)"
        subtitle="请遵循权限最小化原则分配运营 Scope，密钥仅在创建成功时展示一次明文"
      >
        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <label className="pf-label" htmlFor="ak_name">
              密钥用途名称
            </label>
            <input
              id="ak_name"
              type="text"
              required
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              placeholder="例：自动化发卡与渠道同步脚本"
              className="pf-input"
            />
          </div>

          <div>
            <label className="pf-label">运营权限范围 (Scopes)</label>
            <div className="space-y-2">
              {ADMIN_SCOPES.map((sc) => {
                const checked = scopes.includes(sc.id);
                return (
                  <label
                    key={sc.id}
                    className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs text-[#0B1220] cursor-pointer hover:border-slate-300"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        if (e.target.checked) setScopes((p) => [...p, sc.id]);
                        else setScopes((p) => p.filter((x) => x !== sc.id));
                      }}
                      className="accent-[#2563EB]"
                    />
                    <span>{sc.label}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div>
            <label className="pf-label" htmlFor="ak_rpm">
              每分钟限流 (RPM)
            </label>
            <input
              id="ak_rpm"
              type="number"
              min={1}
              max={600}
              value={rpm}
              onChange={(e) => setRpm(Number(e.target.value))}
              className="pf-input pf-num"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200/80">
            <button type="button" onClick={() => setCreateOpen(false)} className="pf-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={creating} className="pf-btn-primary">
              {creating ? '生成中...' : '生成运营 API 密钥'}
            </button>
          </div>
        </form>
      </Modal>

      {/* One-time Plaintext Key Reveal */}
      <Modal
        open={Boolean(plainKeyReveal)}
        onClose={() => setPlainKeyReveal(null)}
        title="请立即保存您的运营 API Key"
        subtitle="明文仅此次展示，关闭弹窗后服务端仅存 SHA-256 哈希，不可再次找回"
      >
        <div className="space-y-4">
          <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-800">
            <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
            <span>
              此密钥具备平台高权限运营接口访问能力，请严格存放于受保护的后端环境变量或密钥库中，切勿泄露给终端客户。
            </span>
          </div>
          <div className="rounded-2xl border border-slate-800 bg-[#0F172A] p-4 space-y-3">
            <div className="font-mono text-xs sm:text-sm text-sky-300 break-all select-all">
              {plainKeyReveal}
            </div>
            <div className="flex justify-end">
              <CopyButton text={plainKeyReveal || ''} label="复制运营密钥" variant="dark" />
            </div>
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setPlainKeyReveal(null)}
              className="pf-btn-primary"
            >
              <Check className="h-4 w-4" />
              我已安全保存
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
