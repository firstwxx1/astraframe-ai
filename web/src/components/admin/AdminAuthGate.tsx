import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  LogOut,
  Mail,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { Logo } from '@/components/ui/Logo';
import { Badge } from '@/components/ui/Badge';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';

interface AdminAuthGateProps {
  children: React.ReactNode;
}

export function AdminAuthGate({ children }: AdminAuthGateProps) {
  const { user, loading, setSessionData, refreshAuth, logout } = useAuth();
  const toast = useToast();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F8F9FB] flex flex-col items-center justify-center gap-3 text-slate-500">
        <Loader2 className="h-6 w-6 animate-spin text-[#2563EB]" />
        <span className="text-xs font-medium tracking-wider">正在校验运营会话权限...</span>
      </div>
    );
  }

  // Authenticated operations user: render standalone full-width Operations Center in place
  if (user && user.role === 'admin') {
    return <>{children}</>;
  }

  // Logged in as a regular customer account: show in-place permission interception at /admin (never redirect to /auth)
  if (user && user.role !== 'admin') {
    const handleSwitchAccount = async () => {
      setSwitchingAccount(true);
      try {
        await logout();
        setEmail('');
        setPassword('');
        setTotpCode('');
        setNeedTotp(false);
        setErrorMsg(null);
        toast.info('已退出当前客户账号', '请使用授权运营账号登录');
      } finally {
        setSwitchingAccount(false);
      }
    };

    return (
      <div className="min-h-screen bg-[#F8F9FB] pf-hero-glow text-[#0B1220] flex flex-col items-center justify-center p-4 sm:p-6">
        <div className="w-full max-w-md space-y-6">
          <div className="flex justify-center">
            <Logo />
          </div>

          <div className="pf-panel-elevated p-7 sm:p-8 text-center space-y-5">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-200 bg-amber-50 text-amber-600">
              <ShieldAlert className="h-6 w-6" />
            </div>

            <div className="space-y-2">
              <h1 className="text-lg font-extrabold tracking-tight text-[#0B1220]">
                当前登录为客户账号，无权进入运营中心
              </h1>
              <p className="text-xs leading-relaxed text-slate-500">
                当前会话账号{' '}
                <span className="font-mono font-semibold text-[#0B1220]">{user.email}</span>{' '}
                属于普通机构客户角色，无法访问独立运营工作台。请退出当前账号后切换授权运营凭证登录。
              </p>
            </div>

            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                disabled={switchingAccount}
                onClick={() => void handleSwitchAccount()}
                className="pf-btn-primary w-full py-3"
              >
                {switchingAccount ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在退出当前会话...
                  </>
                ) : (
                  <>
                    <LogOut className="h-4 w-4" />
                    退出当前账号并切换登录
                  </>
                )}
              </button>

              <Link to="/" className="pf-btn-secondary w-full py-2.5">
                <ArrowLeft className="h-4 w-4" />
                返回商城首页
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Unauthenticated visitor at /admin: render dedicated Aurora Light operations login page (NO register tab, NO demo shortcuts)
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!email.trim() || !password) {
      setErrorMsg('请输入运营账号邮箱与登录密码');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.adminLogin({
        email: email.trim(),
        password,
        totp_code: totpCode.trim() ? totpCode.trim() : undefined,
      });
      setSessionData(res.user, res.organization);
      await refreshAuth();
      setPassword('');
      setTotpCode('');
      toast.success('运营中心登录成功', `欢迎回来，${res.user.email}`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.requires2fa || err.code === 'TOTP_REQUIRED') {
          setNeedTotp(true);
          setErrorMsg('该运营账号已开启 TOTP 双重认证，请输入 6 位动态码');
        } else {
          setErrorMsg(err.message);
        }
      } else {
        setErrorMsg('运营认证服务暂不可用，请稍后重试');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8F9FB] pf-hero-glow text-[#0B1220] flex flex-col items-center justify-center p-4 sm:p-6">
      <div className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <Logo />
          <Badge tone="blue">
            <ShieldCheck className="h-3.5 w-3.5" />
            独立运营专属入口
          </Badge>
        </div>

        <div className="pf-panel-elevated p-7 sm:p-8 space-y-6">
          <div className="space-y-1.5 text-center">
            <h1 className="text-xl font-extrabold tracking-tight text-[#0B1220]">
              星映工坊 · 运营中心登录
            </h1>
            <p className="text-xs text-slate-500 leading-relaxed">
              仅限授权运营账号验证进入，管理上游推理渠道、模型定价与财务核销
            </p>
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
              <AlertCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{errorMsg}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="pf-label" htmlFor="admin_email">
                运营账号邮箱
              </label>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                <input
                  id="admin_email"
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="请输入授权运营邮箱"
                  className="pf-input pl-9"
                />
              </div>
            </div>

            <div>
              <label className="pf-label" htmlFor="admin_password">
                登录密码
              </label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                <input
                  id="admin_password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入登录密码"
                  className="pf-input pl-9 pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((s) => !s)}
                  className="absolute right-3 top-2.5 text-slate-400 hover:text-[#0B1220]"
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {(needTotp || totpCode.length > 0) && (
              <div className="rounded-xl border border-[#C7D2FE] bg-[#EEF2FF]/70 p-3.5 space-y-2">
                <label className="pf-label text-[#1D4ED8] mb-0" htmlFor="admin_totp">
                  TOTP 双重认证动态码（6 位数字）
                </label>
                <input
                  id="admin_totp"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  autoFocus
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="请输入认证器 6 位动态码"
                  className="pf-input pf-num tracking-[0.35em] text-center text-base"
                />
              </div>
            )}

            {!needTotp && (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setNeedTotp(true)}
                  className="text-xs font-medium text-slate-500 hover:text-[#2563EB] transition-colors"
                >
                  已绑定 2FA？展开动态码输入框
                </button>
              </div>
            )}

            <button type="submit" disabled={submitting} className="pf-btn-primary w-full py-3">
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  正在校验运营权限...
                </>
              ) : (
                '安全登录运营中心'
              )}
            </button>
          </form>
        </div>

        <div className="flex items-center justify-between px-2 text-xs text-slate-400">
          <span>独立会话隔离 · 全链路操作审计</span>
          <Link to="/" className="font-medium text-slate-500 hover:text-[#2563EB] transition-colors">
            返回前台商城
          </Link>
        </div>
      </div>
    </div>
  );
}
