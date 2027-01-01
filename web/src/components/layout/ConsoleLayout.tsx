import React, { useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import {
  BookOpen,
  Clapperboard,
  Film,
  Gift,
  Image as ImageIcon,
  Images,
  Layers,
  LayoutDashboard,
  Lock,
  LogOut,
  Menu,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import { Logo } from '@/components/ui/Logo';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';
import { formatCredits, formatDiscountBps } from '@/lib/format';

export function ConsoleLayout({ children }: { children: React.ReactNode }) {
  const { user, org, logout } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);

  const navItems: Array<{
    to: string;
    end: boolean;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: string;
    badgeTone?: 'blue' | 'emerald';
  }> = [
    { to: '/console', end: true, label: '总览仪表盘', icon: LayoutDashboard },
    {
      to: '/studio',
      end: false,
      label: 'Flow 工作室',
      icon: Clapperboard,
      badge: 'NEW',
      badgeTone: 'emerald',
    },
    {
      to: '/console/batch',
      end: false,
      label: '批量生图',
      icon: Layers,
      badge: '高并发',
      badgeTone: 'blue',
    },
    { to: '/library', end: false, label: '作品库', icon: Images },
    { to: '/console/billing', end: false, label: '积分套餐与兑换码', icon: Gift },
    { to: '/console/security', end: false, label: 'API 密钥与安全', icon: Lock },
    { to: '/docs', end: false, label: '开放 API 文档', icon: BookOpen },
  ];

  const handleLogout = async () => {
    await logout();
    toast.info('已安全退出当前会话');
    navigate('/auth');
  };

  const sidebarContent = (
    <div className="flex h-full flex-col bg-white">
      <div className="flex h-16 items-center justify-between border-b border-slate-900/[0.08] px-5">
        <Link to="/" onClick={() => setMobileOpen(false)}>
          <Logo />
        </Link>
        <button
          type="button"
          onClick={() => setMobileOpen(false)}
          className="lg:hidden rounded-xl p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
          aria-label="关闭导航"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* User Account Three-Asset Summary Widget */}
      {org && (
        <div className="mx-4 mt-4 rounded-2xl border border-slate-900/[0.08] bg-[#F8F9FB] p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-600 truncate max-w-[130px]">
              {org.name}
            </span>
            <span className="rounded-full bg-[#EEF2FF] border border-[#C7D2FE] px-2 py-0.5 text-[10px] font-semibold text-[#1D4ED8]">
              {formatDiscountBps(org.discount_bps)}
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs text-slate-500">可用积分</span>
            <span className="pf-num text-base font-bold text-[#0B1220] whitespace-nowrap">
              {formatCredits(org.balance_cents)}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 pt-1.5 border-t border-slate-200/80 text-[11px]">
            <div className="rounded-xl bg-white border border-slate-900/[0.06] px-2.5 py-1.5 shadow-soft">
              <div className="text-slate-500 flex items-center gap-1">
                <ImageIcon className="h-3 w-3 text-[#2563EB]" />
                图片额度
              </div>
              <div className="pf-num font-bold text-[#0B1220] mt-0.5">
                {org.image_quota_remaining.toLocaleString('zh-CN')} 张
              </div>
            </div>
            <div className="rounded-xl bg-white border border-slate-900/[0.06] px-2.5 py-1.5 shadow-soft">
              <div className="text-slate-500 flex items-center gap-1">
                <Film className="h-3 w-3 text-sky-600" />
                视频额度
              </div>
              <div className="pf-num font-bold text-sky-700 mt-0.5">
                {org.video_seconds_remaining.toLocaleString('zh-CN')} 秒
              </div>
            </div>
          </div>
          {(org.frozen_cents > 0 || org.video_seconds_frozen > 0) && (
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span>冻结积分</span>
              <span className="pf-num font-semibold text-sky-700">
                {org.frozen_cents > 0 ? formatCredits(org.frozen_cents) : ''}
                {org.frozen_cents > 0 && org.video_seconds_frozen > 0 ? ' / ' : ''}
                {org.video_seconds_frozen > 0 ? `${org.video_seconds_frozen} 秒` : ''}
              </span>
            </div>
          )}
          <Link
            to="/console/billing"
            onClick={() => setMobileOpen(false)}
            className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-full border border-[#C7D2FE] bg-[#EEF2FF] py-1.5 text-xs font-semibold text-[#1D4ED8] hover:bg-[#E0E7FF] transition-colors"
          >
            <Wallet className="h-3.5 w-3.5" />
            兑换码与积分包
          </Link>
        </div>
      )}

      <nav className="flex-1 space-y-1 px-3 py-4 overflow-y-auto">
        <div className="px-2.5 pb-1.5 text-[10px] font-bold uppercase tracking-widest text-slate-400">
          用户工作台
        </div>
        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              onClick={() => setMobileOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-[#EEF2FF] text-[#1D4ED8] border border-[#C7D2FE]/80 font-semibold shadow-soft'
                    : 'text-slate-600 border border-transparent hover:bg-[#F1F4F8] hover:text-[#0B1220]'
                }`
              }
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="truncate flex-1">{item.label}</span>
              {item.badge && (
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-bold shrink-0 ${
                    item.badgeTone === 'emerald'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-[#EEF2FF] border-[#C7D2FE] text-[#1D4ED8]'
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </NavLink>
          );
        })}
      </nav>

      <div className="border-t border-slate-900/[0.08] p-3.5">
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[#F8F9FB] border border-slate-900/[0.08] px-3 py-2">
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-[#0B1220]">{user?.email}</p>
            <p className="text-[11px] text-slate-500">
              用户账户 · {user?.totp_enabled ? '2FA 已开启' : '2FA 未绑定'}
            </p>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 transition-colors"
            title="安全退出"
            aria-label="安全退出"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#F8F9FB] text-[#0B1220] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 border-r border-slate-900/[0.08] bg-white sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/35 backdrop-blur-sm"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[85vw] bg-white border-r border-slate-200 h-full shadow-modal">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-slate-900/[0.08] bg-white/85 px-4 sm:px-6 backdrop-blur-xl">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden rounded-xl border border-slate-200 bg-white p-1.5 text-slate-600 hover:text-[#0B1220] hover:bg-[#F1F4F8]"
              aria-label="打开菜单"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="hidden sm:flex items-center gap-2 text-xs font-medium text-slate-500">
              <span className="h-2 w-2 rounded-full bg-emerald-500" />
              <span>Flow 引擎与推理集群在线 · 额度与积分优先抵扣</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {org && (
              <Link
                to="/console/billing"
                className="flex items-center gap-2.5 rounded-full border border-slate-900/[0.08] bg-[#F1F4F8] px-3.5 py-1 text-xs whitespace-nowrap shrink-0 hover:border-[#2563EB]/40 transition-colors"
                title="前往兑换码与积分明细"
              >
                <span className="pf-num font-bold text-[#0B1220]">
                  {formatCredits(org.balance_cents)}
                </span>
                <span className="text-slate-300">|</span>
                <span className="pf-num font-semibold text-[#0B1220]">
                  {org.image_quota_remaining.toLocaleString('zh-CN')}{' '}
                  <span className="text-slate-500 font-normal">张</span>
                </span>
                <span className="hidden sm:inline text-slate-300">|</span>
                <span className="hidden sm:inline pf-num font-semibold text-sky-700">
                  {org.video_seconds_remaining.toLocaleString('zh-CN')}{' '}
                  <span className="text-slate-500 font-normal">秒</span>
                </span>
              </Link>
            )}
            <Link
              to="/"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.12] bg-white px-3 py-1.5 text-xs font-semibold text-[#0B1220] hover:bg-[#F1F4F8] transition-colors"
            >
              <Sparkles className="h-3.5 w-3.5 text-[#2563EB]" />
              灵感与项目大厅
            </Link>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
