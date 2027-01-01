import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  Building2,
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
  Sparkles,
  User,
} from 'lucide-react';
import { Logo } from '@/components/ui/Logo';
import { Badge } from '@/components/ui/Badge';
import { useAuth } from '@/context/AuthContext';
import { usePublicConfig } from '@/context/PublicConfigContext';
import { useToast } from '@/context/ToastContext';
import { api, ApiError } from '@/lib/api';
import { evaluatePasswordStrength } from '@/lib/format';

export function AuthPage() {
  const [searchParams] = useSearchParams();
  const initialMode = searchParams.get('mode') === 'register' ? 'register' : 'login';
  const redirectParam = searchParams.get('redirect');
  const productParam = searchParams.get('product');

  const resolvePostAuthTarget = (): string => {
    if (redirectParam === 'checkout' && productParam) {
      return `/?checkout=${encodeURIComponent(productParam)}`;
    }
    if (
      redirectParam &&
      redirectParam.startsWith('/') &&
      !redirectParam.startsWith('//') &&
      !/^\/admin(\/|\?|$)/i.test(redirectParam)
    ) {
      return redirectParam;
    }
    return '/console';
  };

  const { user, setSessionData } = useAuth();
  const { allowDemoAccounts } = usePublicConfig();
  const toast = useToast();
  const navigate = useNavigate();

  const [mode, setMode] = useState<'login' | 'register'>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [name, setName] = useState('');
  const [orgName, setOrgName] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (user) {
      navigate(resolvePostAuthTarget(), { replace: true });
    }
  }, [user, navigate, redirectParam, productParam]);

  const strength = evaluatePasswordStrength(password);

  const fillDemoOrg = () => {
    if (!allowDemoAccounts) return;
    setMode('login');
    setEmail('org@stellar-media.cn');
    setPassword('Org#Stellar2026!');
    setTotpCode('');
    setNeedTotp(false);
    setErrorMsg(null);
    toast.info('已填入演示账号凭证', '星辰视觉演示账号（初始 50,000 积分），请点击登录');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!email.trim() || !password) {
      setErrorMsg('请完整填写邮箱与密码');
      return;
    }

    if (mode === 'register') {
      if (!orgName.trim() || !name.trim()) {
        setErrorMsg('请填写工作室 / 个人名称与您的称呼');
        return;
      }
      if (!strength.valid) {
        setErrorMsg('密码需至少 10 位且同时包含大写字母、小写字母、数字和特殊字符');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('两次输入的密码不一致');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (mode === 'login') {
        const res = await api.login({
          email: email.trim(),
          password,
          totp_code: totpCode.trim() ? totpCode.trim() : undefined,
        });
        setSessionData(res.user, res.organization);
        toast.success('登录成功', `欢迎回来，${res.organization.name}`);
        navigate(resolvePostAuthTarget(), { replace: true });
      } else {
        const res = await api.register({
          email: email.trim(),
          password,
          name: name.trim(),
          org_name: orgName.trim(),
        });
        setSessionData(res.user, res.organization);
        toast.success('新用户注册成功', '已为您创建独立创作工作空间与账本');
        navigate(resolvePostAuthTarget(), { replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.requires2fa || err.code === 'TOTP_REQUIRED') {
          setNeedTotp(true);
          setErrorMsg('此账号已开启 TOTP 双重认证，请输入认证器中的 6 位动态码');
        } else {
          setErrorMsg(err.message);
        }
      } else {
        setErrorMsg('服务暂不可用，请确认后端服务已启动');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8F9FB] text-[#0B1220] flex flex-col lg:flex-row">
      {/* Left Aurora Light Brand / Trust Column */}
      <div className="relative lg:w-[44%] border-b lg:border-b-0 lg:border-r border-slate-900/[0.08] bg-gradient-to-br from-[#EEF2FF] via-[#F0F9FF] to-[#F8F9FB] p-8 sm:p-12 flex flex-col justify-between overflow-hidden">
        <div
          className="pointer-events-none absolute -top-24 -right-24 h-80 w-80 rounded-full opacity-55"
          style={{
            background: 'radial-gradient(circle, rgba(56,189,248,0.28) 0%, rgba(255,255,255,0) 70%)',
          }}
        />
        <div
          className="pointer-events-none absolute -bottom-24 -left-24 h-80 w-80 rounded-full opacity-45"
          style={{
            background: 'radial-gradient(circle, rgba(37,99,235,0.22) 0%, rgba(255,255,255,0) 70%)',
          }}
        />

        <div className="relative z-10">
          <div className="flex items-center justify-between">
            <Link to="/">
              <Logo />
            </Link>
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.10] bg-white/80 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-white hover:text-[#0B1220] transition-colors shadow-soft"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回首页
            </Link>
          </div>

          <div className="mt-12 space-y-4 max-w-md">
            <Badge tone="blue">专业 AI 视觉商业创作与推理平台</Badge>
            <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[#0B1220] leading-tight">
              透明积分，银行级防护的创作工作台
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              一个账号统一管理商业图像按张调用、视频按秒异步渲染、细粒度 API Key 风控与不可篡改双录积分账本。
            </p>
          </div>

          <div className="mt-8 space-y-3 max-w-md">
            {[
              {
                icon: ShieldCheck,
                title: 'HttpOnly 可吊销会话 + CSRF 恒定时间校验',
                desc: '支持 TOTP 2FA 动态码防护，改密立即吊销全部历史设备会话。',
              },
              {
                icon: KeyRound,
                title: '单 Key 限流 / 月限额 / IP 白名单',
                desc: '开放 API 严格隔离 Bearer Key，绝不接受浏览器 Cookie 混用。',
              },
              {
                icon: Sparkles,
                title: '即开即用的 Flow 创作工作室',
                desc: '实时服务端积分试算、首尾帧/分镜时间轴与高清资产下载。',
              },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="flex items-start gap-3 rounded-2xl border border-slate-900/[0.08] bg-white/85 backdrop-blur-md p-4 shadow-soft"
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB] shrink-0">
                    <Icon className="h-4 w-4" />
                  </span>
                  <div>
                    <div className="text-xs font-bold text-[#0B1220]">{item.title}</div>
                    <div className="text-xs text-slate-500 mt-0.5 leading-relaxed">{item.desc}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="relative z-10 mt-10 pt-6 border-t border-slate-900/[0.08] text-xs text-slate-500 flex items-center justify-between">
          <span>SLA 99.95% · 整数积分精确结算</span>
          <span className="font-mono text-slate-400">AstraFrame Auth</span>
        </div>
      </div>

      {/* Right Crisp White Form Column */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-10">
        <div className="w-full max-w-md space-y-6">
          {/* Segmented Tabs */}
          <div className="grid grid-cols-2 rounded-2xl border border-slate-900/[0.08] bg-[#F1F4F8] p-1">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setErrorMsg(null);
              }}
              className={`rounded-xl py-2.5 text-sm font-semibold transition-all ${
                mode === 'login'
                  ? 'bg-white text-[#0B1220] shadow-soft'
                  : 'text-slate-500 hover:text-[#0B1220]'
              }`}
            >
              用户登录
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('register');
                setNeedTotp(false);
                setErrorMsg(null);
              }}
              className={`rounded-xl py-2.5 text-sm font-semibold transition-all ${
                mode === 'register'
                  ? 'bg-white text-[#0B1220] shadow-soft'
                  : 'text-slate-500 hover:text-[#0B1220]'
              }`}
            >
              新用户注册
            </button>
          </div>

          <div className="pf-panel p-6 sm:p-7">
            <div className="mb-5">
              <h2 className="text-lg font-bold text-[#0B1220] tracking-tight">
                {mode === 'login' ? '登录星映工坊控制台' : '新用户注册'}
              </h2>
              <p className="text-xs text-slate-500 mt-1">
                {mode === 'login'
                  ? '请使用您的注册邮箱与密码验证身份'
                  : '完成注册即可获取独立账户账本、批量做图与 API Key 权限'}
              </p>
            </div>

            {errorMsg && (
              <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
                <AlertCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
                <span className="leading-relaxed">{errorMsg}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              {mode === 'register' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div>
                    <label className="pf-label" htmlFor="org_name">
                      工作室 / 团队或个人名称
                    </label>
                    <div className="relative">
                      <Building2 className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                      <input
                        id="org_name"
                        type="text"
                        required
                        value={orgName}
                        onChange={(e) => setOrgName(e.target.value)}
                        placeholder="例：星辰工作室 / 您的店铺或昵称"
                        className="pf-input pl-9"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="pf-label" htmlFor="user_name">
                      您的称呼
                    </label>
                    <div className="relative">
                      <User className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                      <input
                        id="user_name"
                        type="text"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="您的称呼"
                        className="pf-input pl-9"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="pf-label" htmlFor="email">
                  电子邮箱
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                  <input
                    id="email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="pf-input pl-9"
                  />
                </div>
              </div>

              <div>
                <label className="pf-label" htmlFor="password">
                  登录密码
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                  <input
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={mode === 'register' ? '至少 10 位，含大小写/数字/特殊字符' : '请输入密码'}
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

                {/* Real-time Password Strength Meter for Register */}
                {mode === 'register' && (
                  <div className="mt-2.5 rounded-xl border border-slate-200 bg-[#F8F9FB] p-3 space-y-2">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-medium text-slate-500">账户密码强度校验</span>
                      <span
                        className={`font-semibold ${
                          strength.valid
                            ? 'text-emerald-700'
                            : strength.score >= 3
                              ? 'text-amber-700'
                              : 'text-rose-600'
                        }`}
                      >
                        {strength.label}
                      </span>
                    </div>
                    <div className="grid grid-cols-5 gap-1">
                      {[1, 2, 3, 4, 5].map((step) => (
                        <div
                          key={step}
                          className={`h-1.5 rounded-full transition-colors ${
                            strength.score >= step
                              ? strength.valid
                                ? 'bg-emerald-500'
                                : strength.score >= 3
                                  ? 'bg-amber-500'
                                  : 'bg-rose-500'
                              : 'bg-slate-200'
                          }`}
                        />
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1 text-[11px]">
                      {[
                        { ok: strength.checks.length, label: '至少 10 个字符' },
                        { ok: strength.checks.upper, label: '包含大写字母 (A-Z)' },
                        { ok: strength.checks.lower, label: '包含小写字母 (a-z)' },
                        { ok: strength.checks.digit, label: '包含数字 (0-9)' },
                        { ok: strength.checks.special, label: '包含特殊符号 (!@#$)' },
                      ].map((rule) => (
                        <div
                          key={rule.label}
                          className={`flex items-center gap-1.5 ${
                            rule.ok ? 'text-emerald-700 font-medium' : 'text-slate-400'
                          }`}
                        >
                          <Check className="h-3 w-3 shrink-0" />
                          <span>{rule.label}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {mode === 'register' && (
                <div>
                  <label className="pf-label" htmlFor="confirm_password">
                    确认登录密码
                  </label>
                  <input
                    id="confirm_password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="再次输入密码"
                    className="pf-input"
                  />
                </div>
              )}

              {/* TOTP 2FA Input */}
              {mode === 'login' && (needTotp || totpCode.length > 0) && (
                <div className="rounded-xl border border-[#C7D2FE] bg-[#EEF2FF]/70 p-3.5 space-y-2">
                  <label className="pf-label text-[#1D4ED8] mb-0" htmlFor="totp_code">
                    TOTP 双重认证动态码（6 位数字）
                  </label>
                  <input
                    id="totp_code"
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

              {mode === 'login' && !needTotp && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => setNeedTotp(true)}
                    className="text-xs font-medium text-slate-500 hover:text-[#2563EB] transition-colors"
                  >
                    账号已绑定 2FA？展开动态码输入框
                  </button>
                </div>
              )}

              <button type="submit" disabled={submitting} className="pf-btn-primary w-full py-3">
                {submitting
                  ? '正在验证凭证...'
                  : mode === 'login'
                    ? '安全登录'
                    : '完成新用户注册'}
              </button>
            </form>

            {/* Demo quick-fill helper: strictly hidden in production when allowDemoAccounts !== true */}
            {mode === 'login' && allowDemoAccounts && (
              <div className="mt-6 pt-5 border-t border-slate-200/80 space-y-2.5">
                <div className="flex items-center justify-between text-[11px] text-slate-500">
                  <span className="font-semibold">快速体验演示账号</span>
                  <span className="text-slate-400">仍走真实后端密码与会话校验</span>
                </div>
                <button
                  type="button"
                  onClick={fillDemoOrg}
                  className="pf-btn-secondary w-full py-2 px-3 text-xs justify-center"
                >
                  <Building2 className="h-3.5 w-3.5 text-[#2563EB] shrink-0" />
                  <span>填入演示体验账号</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
