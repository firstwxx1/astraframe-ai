import React from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink, LogOut, ShieldCheck } from 'lucide-react';
import { Logo } from '@/components/ui/Logo';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';

export function AdminLayout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const toast = useToast();

  const handleAdminLogout = async () => {
    await logout();
    toast.info('已安全退出运营中心', '如需重新进入，请在当前页面输入运营账号凭证');
  };

  return (
    <div className="min-h-screen bg-[#F8F9FB] text-[#0B1220] flex flex-col">
      {/* Standalone Full-Width Operations Top Bar */}
      <header className="sticky top-0 z-40 border-b border-slate-900/[0.08] bg-white/88 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <Link to="/admin" className="focus:outline-none shrink-0">
              <Logo />
            </Link>
            <span className="hidden sm:inline-block h-5 w-px bg-slate-200" aria-hidden="true" />
            <div className="hidden sm:flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#C7D2FE] bg-[#EEF2FF] px-3 py-1 text-xs font-bold text-[#1D4ED8]">
                <ShieldCheck className="h-3.5 w-3.5" />
                运营与上游接入中心
              </span>
              <span className="hidden md:inline-flex items-center gap-1.5 text-xs font-medium text-slate-500">
                <span className="h-2 w-2 rounded-full bg-emerald-500" />
                独立全宽工作台
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {user && (
              <div className="hidden md:flex items-center gap-2 rounded-full border border-slate-900/[0.08] bg-[#F1F4F8] px-3.5 py-1.5 text-xs">
                <span className="font-semibold text-[#0B1220] max-w-[180px] truncate">
                  {user.email}
                </span>
                <span className="text-slate-300">|</span>
                <span className="text-slate-500 font-medium">
                  {user.totp_enabled ? '2FA 已保护' : '运营会话'}
                </span>
              </div>
            )}

            <Link
              to="/"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.12] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#0B1220] hover:bg-[#F1F4F8] transition-colors"
            >
              <ExternalLink className="h-3.5 w-3.5 text-[#2563EB]" />
              前台商城
            </Link>

            <button
              type="button"
              onClick={() => void handleAdminLogout()}
              className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-3.5 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 hover:border-rose-300 transition-colors"
            >
              <LogOut className="h-3.5 w-3.5" />
              安全退出
            </button>
          </div>
        </div>
      </header>

      {/* Full-Width Operations Canvas */}
      <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        {children}
      </main>
    </div>
  );
}
