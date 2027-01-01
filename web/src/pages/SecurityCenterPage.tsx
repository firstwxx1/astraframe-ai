import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Check,
  Eye,
  EyeOff,
  FileSearch,
  KeyRound,
  Laptop,
  Lock,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  Webhook,
} from 'lucide-react';
import { ConsoleLayout } from '@/components/layout/ConsoleLayout';
import { Badge } from '@/components/ui/Badge';
import { CopyButton } from '@/components/ui/CopyButton';
import { Modal } from '@/components/ui/Modal';
import { QrCodeSvg } from '@/components/ui/QrCodeSvg';
import { EmptyState, Skeleton } from '@/components/ui/Skeleton';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import { evaluatePasswordStrength, formatCredits, formatDateTime } from '@/lib/format';
import type { ApiKeyItem, AuditLogItem, UserSession, WebhookEndpoint } from '@/types/api';

const ALL_SCOPES = [
  { id: 'images:generate', label: '图像生成 (images:generate)' },
  { id: 'videos:generate', label: '视频生成 (videos:generate)' },
  { id: 'billing:read', label: '积分与额度查询 (billing:read)' },
];

const WEBHOOK_EVENTS = [
  { id: 'job.succeeded', label: '推理任务完成 (job.succeeded)' },
  { id: 'job.failed', label: '推理任务失败 (job.failed)' },
  { id: 'order.paid', label: '积分入账通知 (order.paid)' },
];

type TabKey = 'keys' | 'webhooks' | 'account' | 'audit';

export function SecurityCenterPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = (searchParams.get('tab') as TabKey) || 'keys';
  const [tab, setTab] = useState<TabKey>(
    ['keys', 'webhooks', 'account', 'audit'].includes(initialTab) ? initialTab : 'keys',
  );

  const { user, refreshAuth, logout } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();

  // API Keys state
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [loadingKeys, setLoadingKeys] = useState(true);
  const [createKeyOpen, setCreateKeyOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<ApiKeyItem | null>(null);
  const [revealedPlainKey, setRevealedPlainKey] = useState<string | null>(null);

  const [keyName, setKeyName] = useState('');
  const [keyScopes, setKeyScopes] = useState<string[]>(['images:generate', 'videos:generate', 'billing:read']);
  const [keyRpm, setKeyRpm] = useState(60);
  const [keyMonthlyCredits, setKeyMonthlyCredits] = useState('');
  const [keyAllowedIps, setKeyAllowedIps] = useState('');
  const [savingKey, setSavingKey] = useState(false);

  // Webhooks state
  const [webhooks, setWebhooks] = useState<WebhookEndpoint[]>([]);
  const [loadingWebhooks, setLoadingWebhooks] = useState(false);
  const [whUrl, setWhUrl] = useState('');
  const [whDesc, setWhDesc] = useState('');
  const [whEvents, setWhEvents] = useState<string[]>(['job.succeeded', 'job.failed', 'order.paid']);
  const [creatingWh, setCreatingWh] = useState(false);
  const [testingWhId, setTestingWhId] = useState<string | null>(null);
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});

  // Account security (2FA + Password + Sessions)
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauth_url: string } | null>(null);
  const [totpVerifyCode, setTotpVerifyCode] = useState('');
  const [totpDisablePassword, setTotpDisablePassword] = useState('');
  const [totpDisableCode, setTotpDisableCode] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);

  const [curPwd, setCurPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [changingPwd, setChangingPwd] = useState(false);

  const [sessions, setSessions] = useState<UserSession[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);

  // Audit logs
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [auditQuery, setAuditQuery] = useState('');

  const switchTab = (next: TabKey) => {
    setTab(next);
    setSearchParams({ tab: next }, { replace: true });
  };

  const loadKeys = useCallback(async () => {
    setLoadingKeys(true);
    try {
      setKeys(await api.getApiKeys());
    } catch (err) {
      toast.error('获取 API Key 列表失败', err instanceof Error ? err.message : undefined);
    } finally {
      setLoadingKeys(false);
    }
  }, [toast]);

  const loadWebhooks = useCallback(async () => {
    setLoadingWebhooks(true);
    try {
      setWebhooks(await api.getWebhooks());
    } catch (err) {
      toast.error('获取 Webhook 列表失败', err instanceof Error ? err.message : undefined);
    } finally {
      setLoadingWebhooks(false);
    }
  }, [toast]);

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      setSessions(await api.getSessions());
    } catch (err) {
      toast.error('获取活跃会话失败', err instanceof Error ? err.message : undefined);
    } finally {
      setLoadingSessions(false);
    }
  }, [toast]);

  const loadAudit = useCallback(async () => {
    setLoadingAudit(true);
    try {
      setAuditLogs(await api.getConsoleAuditLogs(80));
    } catch (err) {
      toast.error('获取审计日志失败', err instanceof Error ? err.message : undefined);
    } finally {
      setLoadingAudit(false);
    }
  }, [toast]);

  useEffect(() => {
    if (tab === 'keys') void loadKeys();
    if (tab === 'webhooks') void loadWebhooks();
    if (tab === 'account') void loadSessions();
    if (tab === 'audit') void loadAudit();
  }, [tab, loadKeys, loadWebhooks, loadSessions, loadAudit]);

  const openCreateKeyModal = () => {
    setEditingKey(null);
    setKeyName('');
    setKeyScopes(['images:generate', 'videos:generate', 'billing:read']);
    setKeyRpm(60);
    setKeyMonthlyCredits('');
    setKeyAllowedIps('');
    setCreateKeyOpen(true);
  };

  const openEditKeyModal = (k: ApiKeyItem) => {
    setEditingKey(k);
    setKeyName(k.name);
    setKeyScopes(k.scopes || []);
    setKeyRpm(k.rate_limit_rpm);
    setKeyMonthlyCredits(
      k.monthly_limit_cents != null ? String(Math.round(k.monthly_limit_cents)) : '',
    );
    setKeyAllowedIps((k.allowed_ips || []).join(', '));
    setCreateKeyOpen(true);
  };

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyName.trim()) {
      toast.warning('请填写密钥名称');
      return;
    }
    if (keyScopes.length === 0) {
      toast.warning('请至少勾选一项权限 Scope');
      return;
    }

    const monthlyLimitCents =
      keyMonthlyCredits.trim() === '' ? null : Math.round(Number(keyMonthlyCredits));
    if (
      monthlyLimitCents !== null &&
      (!Number.isFinite(monthlyLimitCents) || monthlyLimitCents < 1)
    ) {
      toast.warning('单 Key 月积分上限需为至少 1 积分的正整数，或留空表示不限');
      return;
    }

    const allowedIps = keyAllowedIps
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    setSavingKey(true);
    try {
      if (editingKey) {
        await api.updateApiKey(editingKey.id, {
          name: keyName.trim(),
          scopes: keyScopes,
          rate_limit_rpm: Math.max(1, Math.min(600, Number(keyRpm) || 60)),
          monthly_limit_cents: monthlyLimitCents,
          allowed_ips: allowedIps,
        });
        toast.success('API Key 配置已更新');
        setCreateKeyOpen(false);
        await loadKeys();
      } else {
        const res = await api.createApiKey({
          name: keyName.trim(),
          scopes: keyScopes,
          rate_limit_rpm: Math.max(1, Math.min(600, Number(keyRpm) || 60)),
          monthly_limit_cents: monthlyLimitCents,
          allowed_ips: allowedIps,
        });
        setCreateKeyOpen(false);
        setRevealedPlainKey(res.plain_key);
        toast.success('API Key 创建成功', '请立即复制并妥善保存明文密钥');
        await loadKeys();
      }
    } catch (err) {
      toast.error('保存密钥失败', err instanceof Error ? err.message : undefined);
    } finally {
      setSavingKey(false);
    }
  };

  const handleToggleKeyStatus = async (k: ApiKeyItem) => {
    const nextStatus = k.status === 'active' ? 'disabled' : 'active';
    try {
      await api.updateApiKey(k.id, { status: nextStatus });
      toast.success(nextStatus === 'active' ? '密钥已重新启用' : '密钥已停用');
      await loadKeys();
    } catch (err) {
      toast.error('操作失败', err instanceof Error ? err.message : undefined);
    }
  };

  const handleRevokeKey = async (k: ApiKeyItem) => {
    if (!window.confirm(`确定永久吊销密钥「${k.name}」(${k.key_prefix}...) 吗？吊销后立即失效且不可恢复。`)) {
      return;
    }
    try {
      await api.revokeApiKey(k.id);
      toast.success('密钥已永久吊销');
      await loadKeys();
    } catch (err) {
      toast.error('吊销失败', err instanceof Error ? err.message : undefined);
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!whUrl.trim()) {
      toast.warning('请填写 Webhook 回调 URL');
      return;
    }
    setCreatingWh(true);
    try {
      await api.createWebhook({
        url: whUrl.trim(),
        events: whEvents.length > 0 ? whEvents : ['job.succeeded', 'job.failed'],
        description: whDesc.trim() || undefined,
      });
      setWhUrl('');
      setWhDesc('');
      toast.success('Webhook 端点已创建');
      await loadWebhooks();
    } catch (err) {
      toast.error('创建 Webhook 失败', err instanceof Error ? err.message : undefined);
    } finally {
      setCreatingWh(false);
    }
  };

  const handleTestWebhook = async (id: string) => {
    setTestingWhId(id);
    try {
      const res = await api.testWebhook(id);
      if (res.delivered || res.ok) {
        toast.success('测试事件推送成功', `HTTP 状态码 ${res.status_code ?? 200}`);
      } else {
        toast.warning('测试推送未收到 2xx 响应', res.error || `状态码：${res.status_code ?? '连接失败'}`);
      }
      await loadWebhooks();
    } catch (err) {
      toast.error('测试推送异常', err instanceof Error ? err.message : undefined);
    } finally {
      setTestingWhId(null);
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    if (!window.confirm('确认删除此 Webhook 端点？')) return;
    try {
      await api.deleteWebhook(id);
      toast.success('Webhook 端点已删除');
      await loadWebhooks();
    } catch (err) {
      toast.error('删除失败', err instanceof Error ? err.message : undefined);
    }
  };

  // 2FA handlers
  const handleStart2FASetup = async () => {
    setTotpBusy(true);
    try {
      const res = await api.setup2FA();
      setTotpSetup({ secret: res.secret, otpauth_url: res.otpauth_url });
      setTotpVerifyCode('');
      toast.info('已生成 TOTP 密钥', '请使用认证器 App 扫描二维码后输入 6 位动态码完成激活');
    } catch (err) {
      toast.error('初始化 2FA 失败', err instanceof Error ? err.message : undefined);
    } finally {
      setTotpBusy(false);
    }
  };

  const handleVerify2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    if (totpVerifyCode.length !== 6) {
      toast.warning('请输入 6 位数字动态码');
      return;
    }
    setTotpBusy(true);
    try {
      await api.verify2FA(totpVerifyCode);
      setTotpSetup(null);
      setTotpVerifyCode('');
      await refreshAuth();
      toast.success('TOTP 双重认证已成功启用', '下次登录将强制要求动态码校验');
    } catch (err) {
      toast.error('2FA 验证失败', err instanceof Error ? err.message : undefined);
    } finally {
      setTotpBusy(false);
    }
  };

  const handleDisable2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!totpDisablePassword || totpDisableCode.length !== 6) {
      toast.warning('请输入当前密码与 6 位 TOTP 动态码');
      return;
    }
    setTotpBusy(true);
    try {
      await api.disable2FA({ password: totpDisablePassword, code: totpDisableCode });
      setTotpDisablePassword('');
      setTotpDisableCode('');
      await refreshAuth();
      toast.success('已关闭 TOTP 2FA 双重认证');
    } catch (err) {
      toast.error('解绑 2FA 失败', err instanceof Error ? err.message : undefined);
    } finally {
      setTotpBusy(false);
    }
  };

  // Password change
  const newPwdStrength = evaluatePasswordStrength(newPwd);
  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPwdStrength.valid) {
      toast.warning('新密码不符合账户密码强度要求');
      return;
    }
    if (newPwd !== confirmPwd) {
      toast.warning('两次输入的新密码不一致');
      return;
    }
    setChangingPwd(true);
    try {
      const res = await api.changePassword({ current_password: curPwd, new_password: newPwd });
      setCurPwd('');
      setNewPwd('');
      setConfirmPwd('');
      toast.success(
        '密码修改成功',
        `已自动吊销其他 ${res.revoked_sessions ?? 0} 个历史会话，当前会话已刷新`,
      );
      await loadSessions();
    } catch (err) {
      toast.error('修改密码失败', err instanceof ApiError ? err.message : undefined);
    } finally {
      setChangingPwd(false);
    }
  };

  const handleRevokeSession = async (id: string, isCurrent: boolean) => {
    try {
      await api.revokeSession(id);
      if (isCurrent) {
        await logout();
        navigate('/auth');
      } else {
        toast.success('已远程踢下线该会话');
        await loadSessions();
      }
    } catch (err) {
      toast.error('踢下线失败', err instanceof Error ? err.message : undefined);
    }
  };

  const handleLogoutAll = async () => {
    if (!window.confirm('确认吊销当前账号在全部设备上的登录会话？您将需要重新登录。')) return;
    try {
      await api.logoutAll();
      toast.info('已吊销全部活跃会话');
      await refreshAuth();
      navigate('/auth');
    } catch (err) {
      toast.error('操作失败', err instanceof Error ? err.message : undefined);
    }
  };

  const filteredAudit = auditLogs.filter((item) => {
    if (!auditQuery.trim()) return true;
    const q = auditQuery.toLowerCase();
    return `${item.action} ${item.actor_email ?? ''} ${item.ip_address ?? ''} ${item.resource_id ?? ''}`
      .toLowerCase()
      .includes(q);
  });

  return (
    <ConsoleLayout>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#0B1220]">
              API 密钥与安全中心
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 mt-1">
              细粒度 API Key 权限风控、防 SSRF Webhook 签名推送、TOTP 2FA 双重认证与全链路安全审计
            </p>
          </div>
        </div>

        {/* Section Tabs */}
        <div className="inline-flex flex-wrap gap-1.5 rounded-2xl bg-[#F1F4F8] p-1.5 border border-slate-900/[0.06]">
          {(
            [
              { id: 'keys', label: 'API 密钥管理', icon: KeyRound },
              { id: 'webhooks', label: 'Webhook 端点', icon: Webhook },
              { id: 'account', label: '2FA / 密码 / 会话', icon: ShieldCheck },
              { id: 'audit', label: '账户安全日志', icon: FileSearch },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => switchTab(item.id)}
                className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-semibold transition-all ${
                  active
                    ? 'bg-white text-[#0B1220] shadow-soft'
                    : 'text-slate-600 hover:text-[#0B1220]'
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </button>
            );
          })}
        </div>

        {/* TAB 1: API KEYS */}
        {tab === 'keys' && (
          <div className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <p className="text-xs text-slate-500">
                所有开放 API（<span className="font-mono font-semibold text-slate-700">/api/v1/*</span>）仅接受{' '}
                <span className="font-mono font-semibold text-[#1D4ED8] bg-[#EEF2FF] px-1.5 py-0.5 rounded">
                  Authorization: Bearer pf_live_...
                </span>
                ，库内仅保存 SHA-256 哈希。
              </p>
              <button type="button" onClick={openCreateKeyModal} className="pf-btn-primary py-2 text-xs shrink-0">
                <Plus className="h-4 w-4" />
                创建新 API Key
              </button>
            </div>

            {loadingKeys ? (
              <div className="pf-panel p-5 space-y-3">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            ) : keys.length === 0 ? (
              <EmptyState
                icon={<KeyRound className="h-5 w-5 text-[#2563EB]" />}
                title="尚未创建用户 API Key"
                description="创建一个限定 Scope、限流与月积分上限的生产密钥，即可在后端服务中调用图像与视频生成接口。"
                action={
                  <button type="button" onClick={openCreateKeyModal} className="pf-btn-primary text-xs py-2">
                    <Plus className="h-3.5 w-3.5" />
                    创建首个 API Key
                  </button>
                }
              />
            ) : (
              <div className="grid grid-cols-1 gap-4">
                {keys.map((k) => {
                  const isRevoked = k.status === 'revoked';
                  const isActive = k.status === 'active';
                  const pct =
                    k.monthly_limit_cents && k.monthly_limit_cents > 0
                      ? Math.min(100, Math.round((k.month_spent_cents / k.monthly_limit_cents) * 100))
                      : 0;

                  return (
                    <div
                      key={k.id}
                      className={`pf-panel p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 ${
                        isRevoked ? 'opacity-60' : ''
                      }`}
                    >
                      <div className="space-y-2.5 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-bold text-[#0B1220]">{k.name}</span>
                          <span className="font-mono text-xs rounded-lg bg-[#F1F4F8] border border-slate-200 px-2.5 py-0.5 text-slate-700">
                            {k.key_prefix}••••••••
                          </span>
                          <Badge tone={isActive ? 'emerald' : isRevoked ? 'rose' : 'amber'}>
                            {isActive ? '启用中' : isRevoked ? '已永久吊销' : '已停用'}
                          </Badge>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {(k.scopes || []).map((sc) => (
                            <span
                              key={sc}
                              className="font-mono text-[11px] rounded-lg border border-slate-200/80 bg-[#F8F9FB] px-2 py-0.5 text-slate-600"
                            >
                              {sc}
                            </span>
                          ))}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-500">
                          <span className="pf-num">限流：{k.rate_limit_rpm} RPM</span>
                          <span className="pf-num">
                            本月已用：{formatCredits(k.month_spent_cents)} /{' '}
                            {k.monthly_limit_cents ? formatCredits(k.monthly_limit_cents) : '不限额'}
                          </span>
                          <span>
                            IP 白名单：
                            {k.allowed_ips && k.allowed_ips.length > 0
                              ? k.allowed_ips.join(', ')
                              : '不限来源 IP'}
                          </span>
                          <span className="pf-num">
                            最近使用：{k.last_used_at ? formatDateTime(k.last_used_at) : '尚未使用'}
                          </span>
                        </div>

                        {k.monthly_limit_cents != null && (
                          <div className="max-w-xs pt-1">
                            <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  pct >= 90 ? 'bg-rose-500' : 'bg-[#2563EB]'
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      {!isRevoked && (
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => openEditKeyModal(k)}
                            className="pf-btn-secondary py-1.5 px-3 text-xs"
                          >
                            编辑策略
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleToggleKeyStatus(k)}
                            className="pf-btn-secondary py-1.5 px-3 text-xs"
                          >
                            {isActive ? (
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
                            onClick={() => void handleRevokeKey(k)}
                            className="pf-btn-danger py-1.5 px-3 text-xs"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            吊销
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: WEBHOOKS */}
        {tab === 'webhooks' && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <form onSubmit={handleCreateWebhook} className="lg:col-span-5 pf-panel p-5 space-y-4 self-start">
              <div>
                <h2 className="text-sm font-bold text-[#0B1220]">新增 Webhook 回调端点</h2>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  服务端使用 HMAC-SHA256 签名请求头{' '}
                  <span className="font-mono font-semibold text-slate-700">X-PrismForge-Signature</span>{' '}
                  投递。内置严格 SSRF 拦截（禁止内网/环回/云元数据地址）。
                </p>
              </div>

              <div>
                <label className="pf-label" htmlFor="wh_url">
                  公网回调地址 (HTTPS / HTTP)
                </label>
                <input
                  id="wh_url"
                  type="url"
                  required
                  value={whUrl}
                  onChange={(e) => setWhUrl(e.target.value)}
                  placeholder="https://hooks.your-domain.com/prismforge"
                  className="pf-input font-mono text-xs"
                />
              </div>

              <div>
                <label className="pf-label" htmlFor="wh_desc">
                  备注说明（可选）
                </label>
                <input
                  id="wh_desc"
                  type="text"
                  value={whDesc}
                  onChange={(e) => setWhDesc(e.target.value)}
                  placeholder="生产视频渲染完成通知"
                  className="pf-input"
                />
              </div>

              <div>
                <label className="pf-label">订阅事件</label>
                <div className="space-y-2">
                  {WEBHOOK_EVENTS.map((ev) => {
                    const checked = whEvents.includes(ev.id);
                    return (
                      <label
                        key={ev.id}
                        className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs text-[#0B1220] cursor-pointer hover:border-slate-300"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            if (e.target.checked) setWhEvents((prev) => [...prev, ev.id]);
                            else setWhEvents((prev) => prev.filter((x) => x !== ev.id));
                          }}
                          className="accent-[#2563EB]"
                        />
                        <span>{ev.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <button type="submit" disabled={creatingWh} className="pf-btn-primary w-full">
                <Plus className="h-4 w-4" />
                {creatingWh ? '正在校验并保存...' : '添加 Webhook 端点'}
              </button>
            </form>

            <div className="lg:col-span-7 space-y-3">
              {loadingWebhooks ? (
                <div className="pf-panel p-5 space-y-3">
                  <Skeleton className="h-20 w-full" />
                </div>
              ) : webhooks.length === 0 ? (
                <EmptyState
                  icon={<Webhook className="h-5 w-5 text-[#2563EB]" />}
                  title="暂未配置 Webhook 回调端点"
                  description="配置后，当异步视频生成完成或兑换码积分入账时，平台将实时发送带 HMAC-SHA256 签名的事件通知。"
                />
              ) : (
                webhooks.map((wh) => {
                  const revealed = Boolean(visibleSecrets[wh.id]);
                  return (
                    <div key={wh.id} className="pf-panel p-5 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono text-xs sm:text-sm font-bold text-[#0B1220] break-all">
                            {wh.url}
                          </div>
                          {wh.description && (
                            <p className="text-xs text-slate-500 mt-0.5">{wh.description}</p>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={testingWhId === wh.id}
                            onClick={() => void handleTestWebhook(wh.id)}
                            className="pf-btn-secondary py-1.5 px-3 text-xs"
                          >
                            <Send className="h-3.5 w-3.5 text-[#2563EB]" />
                            {testingWhId === wh.id ? '推送中...' : '测试推送'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteWebhook(wh.id)}
                            className="pf-btn-danger py-1.5 px-2.5 text-xs"
                            aria-label="删除 Webhook"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {(wh.events || []).map((ev) => (
                          <Badge key={ev} tone="blue">
                            {ev}
                          </Badge>
                        ))}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-slate-500 shrink-0">签名密钥：</span>
                          <code className="font-mono font-medium text-[#0B1220] truncate">
                            {revealed ? wh.signing_secret : `${wh.signing_secret.slice(0, 10)}••••••••••••`}
                          </code>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setVisibleSecrets((prev) => ({ ...prev, [wh.id]: !prev[wh.id] }))
                            }
                            className="rounded-lg p-1 text-slate-400 hover:bg-slate-200/70 hover:text-[#0B1220]"
                            aria-label="切换签名密钥显示"
                          >
                            {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                          <CopyButton text={wh.signing_secret} size="xs" />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                        <span>
                          最近投递状态：
                          {(wh.last_delivery_status ?? wh.last_status_code) ? (
                            <span
                              className={`pf-num font-bold ml-1 ${
                                (wh.last_delivery_status ?? wh.last_status_code ?? 0) >= 200 &&
                                (wh.last_delivery_status ?? wh.last_status_code ?? 0) < 300
                                  ? 'text-emerald-700'
                                  : 'text-rose-600'
                              }`}
                            >
                              HTTP {wh.last_delivery_status ?? wh.last_status_code}
                            </span>
                          ) : wh.last_error ? (
                            <span className="text-rose-600 ml-1">{wh.last_error}</span>
                          ) : (
                            '尚未投递'
                          )}
                        </span>
                        <span className="pf-num">
                          {wh.last_delivery_at ? formatDateTime(wh.last_delivery_at) : formatDateTime(wh.created_at)}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* TAB 3: ACCOUNT SECURITY (2FA + PASSWORD + SESSIONS) */}
        {tab === 'account' && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* TOTP 2FA Panel */}
              <div className="pf-panel p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Smartphone className="h-4 w-4 text-[#2563EB]" />
                    <h2 className="text-base font-bold text-[#0B1220]">TOTP 双重身份认证 (2FA)</h2>
                  </div>
                  <Badge tone={user?.totp_enabled ? 'emerald' : 'amber'}>
                    {user?.totp_enabled ? '已启用保护' : '未绑定'}
                  </Badge>
                </div>

                <p className="text-xs text-slate-500 leading-relaxed">
                  符合 RFC 6238 标准，支持 Google Authenticator、Microsoft Authenticator、1Password 等任意 TOTP 客户端。启用后，登录控制台需校验 6 位动态口令。
                </p>

                {!user?.totp_enabled ? (
                  !totpSetup ? (
                    <button
                      type="button"
                      disabled={totpBusy}
                      onClick={() => void handleStart2FASetup()}
                      className="pf-btn-primary text-xs"
                    >
                      <ShieldCheck className="h-4 w-4" />
                      {totpBusy ? '正在生成密钥...' : '开始绑定 TOTP 2FA'}
                    </button>
                  ) : (
                    <form onSubmit={handleVerify2FA} className="space-y-4 pt-3 border-t border-slate-200/80">
                      <div className="flex flex-col sm:flex-row items-center gap-5">
                        <QrCodeSvg value={totpSetup.otpauth_url} size={156} className="shrink-0" />
                        <div className="space-y-2.5 flex-1 min-w-0 w-full">
                          <div className="text-xs font-medium text-slate-700">
                            1. 使用认证器扫描左侧二维码，或手动输入下方 Base32 密钥：
                          </div>
                          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2">
                            <code className="font-mono text-xs font-bold text-[#1D4ED8] break-all">
                              {totpSetup.secret}
                            </code>
                            <CopyButton text={totpSetup.secret} size="xs" />
                          </div>
                          <div className="text-[11px] text-slate-400 break-all font-mono">
                            {totpSetup.otpauth_url}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-col sm:flex-row gap-2.5">
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={6}
                          required
                          value={totpVerifyCode}
                          onChange={(e) =>
                            setTotpVerifyCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                          }
                          placeholder="输入认证器显示的 6 位动态码"
                          className="pf-input pf-num tracking-[0.25em] flex-1"
                        />
                        <button type="submit" disabled={totpBusy} className="pf-btn-primary shrink-0">
                          确认验证并启用
                        </button>
                      </div>
                    </form>
                  )
                ) : (
                  <form onSubmit={handleDisable2FA} className="space-y-3 pt-3 border-t border-slate-200/80">
                    <div className="text-xs font-semibold text-slate-700">解绑双重认证（需校验密码与当前动态码）</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <input
                        type="password"
                        required
                        value={totpDisablePassword}
                        onChange={(e) => setTotpDisablePassword(e.target.value)}
                        placeholder="当前登录密码"
                        className="pf-input"
                      />
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        required
                        value={totpDisableCode}
                        onChange={(e) =>
                          setTotpDisableCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                        }
                        placeholder="6 位 TOTP 动态码"
                        className="pf-input pf-num tracking-[0.2em]"
                      />
                    </div>
                    <button type="submit" disabled={totpBusy} className="pf-btn-danger text-xs">
                      <ShieldAlert className="h-3.5 w-3.5" />
                      验证并关闭 2FA
                    </button>
                  </form>
                )}
              </div>

              {/* Password Change Panel */}
              <form onSubmit={handleChangePassword} className="pf-panel p-6 space-y-4">
                <div className="flex items-center gap-2">
                  <Lock className="h-4 w-4 text-[#2563EB]" />
                  <h2 className="text-base font-bold text-[#0B1220]">修改登录密码</h2>
                </div>
                <p className="text-xs text-slate-500">
                  修改密码后，系统将自动吊销本账号在其他所有设备上的历史 Session 并刷新当前安全令牌。
                </p>

                <div>
                  <label className="pf-label" htmlFor="cur_pwd">
                    当前密码
                  </label>
                  <input
                    id="cur_pwd"
                    type="password"
                    required
                    value={curPwd}
                    onChange={(e) => setCurPwd(e.target.value)}
                    className="pf-input"
                  />
                </div>

                <div>
                  <label className="pf-label" htmlFor="new_pwd">
                    新密码（至少 10 位含大小写、数字与特殊字符）
                  </label>
                  <input
                    id="new_pwd"
                    type="password"
                    required
                    value={newPwd}
                    onChange={(e) => setNewPwd(e.target.value)}
                    className="pf-input"
                  />
                  {newPwd.length > 0 && (
                    <div className="mt-2 flex items-center justify-between text-[11px]">
                      <span className="text-slate-500">密码强度：{newPwdStrength.label}</span>
                      <span className={newPwdStrength.valid ? 'font-semibold text-emerald-700' : 'font-semibold text-amber-700'}>
                        {newPwdStrength.score} / 5 项通过
                      </span>
                    </div>
                  )}
                </div>

                <div>
                  <label className="pf-label" htmlFor="confirm_new_pwd">
                    确认新密码
                  </label>
                  <input
                    id="confirm_new_pwd"
                    type="password"
                    required
                    value={confirmPwd}
                    onChange={(e) => setConfirmPwd(e.target.value)}
                    className="pf-input"
                  />
                </div>

                <button type="submit" disabled={changingPwd} className="pf-btn-secondary w-full">
                  {changingPwd ? '正在更新密码与吊销旧会话...' : '确认修改密码'}
                </button>
              </form>
            </div>

            {/* Active Sessions */}
            <div className="pf-panel overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
                <div className="flex items-center gap-2">
                  <Laptop className="h-4 w-4 text-slate-500" />
                  <h2 className="text-base font-bold text-[#0B1220]">活跃登录会话管理</h2>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void loadSessions()}
                    className="pf-btn-secondary py-1.5 px-3 text-xs"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingSessions ? 'animate-spin' : ''}`} />
                    刷新
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLogoutAll()}
                    className="pf-btn-danger py-1.5 px-3 text-xs"
                  >
                    全部设备下线
                  </button>
                </div>
              </div>

              {loadingSessions ? (
                <div className="p-5 space-y-2.5">
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {sessions.map((s) => (
                    <div
                      key={s.id}
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-3.5 text-xs hover:bg-[#F8F9FB]"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-[#0B1220]">{s.ip_address || '未知 IP'}</span>
                          {s.is_current && <Badge tone="emerald">当前设备</Badge>}
                        </div>
                        <p className="text-slate-500 truncate max-w-xl" title={s.user_agent || ''}>
                          {s.user_agent || 'Web 浏览器会话'}
                        </p>
                        <div className="pf-num text-[11px] text-slate-400">
                          登录于 {formatDateTime(s.created_at)} · 过期于 {formatDateTime(s.expires_at)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRevokeSession(s.id, s.is_current)}
                        className="pf-btn-danger py-1.5 px-3 text-xs self-start sm:self-center shrink-0"
                      >
                        {s.is_current ? '退出当前会话' : '远程踢下线'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 4: AUDIT LOGS */}
        {tab === 'audit' && (
          <div className="pf-panel overflow-hidden">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 px-5 py-4">
              <div>
                <h2 className="text-base font-bold text-[#0B1220]">账户安全日志</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  自动记录认证、密钥操作、Webhook 与积分事件，密码与明文密钥已自动脱敏
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={auditQuery}
                  onChange={(e) => setAuditQuery(e.target.value)}
                  placeholder="按操作类型 / 邮箱 / IP 筛选..."
                  className="pf-input py-1.5 text-xs w-56"
                />
                <button
                  type="button"
                  onClick={() => void loadAudit()}
                  className="pf-btn-secondary py-1.5 px-3 text-xs"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingAudit ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            {loadingAudit ? (
              <div className="p-5 space-y-2.5">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : filteredAudit.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">暂无匹配的安全审计记录</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200/80 bg-[#F8F9FB] text-slate-500">
                    <tr>
                      <th className="px-5 py-3 font-semibold">时间</th>
                      <th className="px-4 py-3 font-semibold">操作事件</th>
                      <th className="px-4 py-3 font-semibold">操作人</th>
                      <th className="px-4 py-3 font-semibold">来源 IP</th>
                      <th className="px-5 py-3 font-semibold">详情摘要</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredAudit.map((log) => {
                      const rawMeta = log.metadata ?? log.details;
                      const metaText =
                        typeof rawMeta === 'string'
                          ? rawMeta
                          : rawMeta
                            ? JSON.stringify(rawMeta)
                            : '—';
                      return (
                        <tr key={log.id} className="hover:bg-[#F8F9FB]">
                          <td className="px-5 py-3 whitespace-nowrap pf-num text-slate-500">
                            {formatDateTime(log.created_at)}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <Badge tone="slate">{log.action}</Badge>
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap font-medium text-[#0B1220]">
                            {log.actor_email || log.actor_type || '系统'}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap font-mono text-slate-500">
                            {log.ip_address || '—'}
                          </td>
                          <td className="px-5 py-3 max-w-md">
                            <span className="font-mono text-[11px] text-slate-500 break-all line-clamp-2">
                              {metaText}
                            </span>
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

      {/* Create / Edit API Key Modal */}
      <Modal
        open={createKeyOpen}
        onClose={() => setCreateKeyOpen(false)}
        title={editingKey ? `编辑密钥策略：${editingKey.name}` : '创建用户 API Key'}
        subtitle="精细控制该密钥的接口权限 Scope、每分钟速率、月积分上限与 IP 白名单"
      >
        <form onSubmit={handleSaveKey} className="space-y-4">
          <div>
            <label className="pf-label" htmlFor="k_name">
              密钥名称
            </label>
            <input
              id="k_name"
              type="text"
              required
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              placeholder="例：生产广告出图服务集群"
              className="pf-input"
            />
          </div>

          <div>
            <label className="pf-label">权限范围 (Scopes)</label>
            <div className="space-y-2">
              {ALL_SCOPES.map((sc) => {
                const checked = keyScopes.includes(sc.id);
                return (
                  <label
                    key={sc.id}
                    className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3 py-2 text-xs text-[#0B1220] cursor-pointer hover:border-slate-300"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        if (e.target.checked) setKeyScopes((p) => [...p, sc.id]);
                        else setKeyScopes((p) => p.filter((x) => x !== sc.id));
                      }}
                      className="accent-[#2563EB]"
                    />
                    <span>{sc.label}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="pf-label" htmlFor="k_rpm">
                每分钟限流 (RPM)
              </label>
              <input
                id="k_rpm"
                type="number"
                min={1}
                max={600}
                value={keyRpm}
                onChange={(e) => setKeyRpm(Number(e.target.value))}
                className="pf-input pf-num"
              />
            </div>
            <div>
              <label className="pf-label" htmlFor="k_monthly">
                单 Key 月积分上限（积分，留空不限）
              </label>
              <input
                id="k_monthly"
                type="number"
                min={1}
                step="1"
                value={keyMonthlyCredits}
                onChange={(e) => setKeyMonthlyCredits(e.target.value)}
                placeholder="例如：10000"
                className="pf-input pf-num"
              />
            </div>
          </div>

          <div>
            <label className="pf-label" htmlFor="k_ips">
              允许调用的 IP 白名单（可选，逗号分隔）
            </label>
            <input
              id="k_ips"
              type="text"
              value={keyAllowedIps}
              onChange={(e) => setKeyAllowedIps(e.target.value)}
              placeholder="留空不限制，例：203.0.113.10, 198.51.100.25"
              className="pf-input font-mono text-xs"
            />
          </div>

          <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-200/80">
            <button type="button" onClick={() => setCreateKeyOpen(false)} className="pf-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={savingKey} className="pf-btn-primary">
              {savingKey ? '保存中...' : editingKey ? '保存策略变更' : '立即生成密钥'}
            </button>
          </div>
        </form>
      </Modal>

      {/* One-time Plaintext Key Reveal Modal */}
      <Modal
        open={Boolean(revealedPlainKey)}
        onClose={() => setRevealedPlainKey(null)}
        title="请立即保存您的明文 API Key"
        subtitle="出于银行级安全准则，明文密钥仅在此刻展示一次，关闭后平台无法再次查看"
      >
        <div className="space-y-4">
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
            <span>
              请妥善保存至环境变量或安全密钥管理服务（KMS），严禁硬编码于前端代码或公开仓库中。
            </span>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-[#0F172A] p-4 space-y-3">
            <div className="font-mono text-xs sm:text-sm text-sky-300 break-all select-all">
              {revealedPlainKey}
            </div>
            <div className="flex justify-end">
              <CopyButton text={revealedPlainKey || ''} label="复制明文密钥" variant="dark" />
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setRevealedPlainKey(null)}
              className="pf-btn-primary"
            >
              <Check className="h-4 w-4" />
              我已安全保存，关闭弹窗
            </button>
          </div>
        </div>
      </Modal>
    </ConsoleLayout>
  );
}
