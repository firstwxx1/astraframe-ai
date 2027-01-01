import { Link, useLocation } from 'react-router-dom';
import {
  ArrowRight,
  BookOpen,
  Clapperboard,
  Film,
  Gift,
  Image as ImageIcon,
  Images,
  Layers,
  Plus,
  Wallet,
} from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import { formatCredits } from '@/lib/format';

function FlowBrandLogo({ compact = false }: { compact?: boolean }) {
  return (
    <div className="inline-flex items-center gap-2.5 select-none whitespace-nowrap shrink-0">
      <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[#0B1220] shadow-soft">
        <svg viewBox="0 0 24 24" fill="none" className="h-[17px] w-[17px]" aria-hidden="true">
          <path
            d="M12 3L21 19H3L12 3Z"
            stroke="#FFFFFF"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <path
            d="M12 3L15.6 19"
            stroke="#38BDF8"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M7.5 14.5H16.5"
            stroke="#93C5FD"
            strokeWidth="1.2"
            strokeLinecap="round"
            opacity="0.7"
          />
        </svg>
      </div>
      {!compact && (
        <div className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="text-[15px] font-extrabold tracking-tight text-[#0B1220]">
            星映工坊 · Flow
          </span>
          <span className="hidden lg:inline-flex rounded-md bg-[#EEF2FF] border border-[#C7D2FE] px-1.5 py-0.5 text-[10px] font-mono font-bold uppercase tracking-wider text-[#1D4ED8] whitespace-nowrap shrink-0">
            STUDIO
          </span>
        </div>
      )}
    </div>
  );
}

interface PublicNavbarProps {
  onQuickCreateProject?: () => void;
  onOpenRedeemModal?: () => void;
}

export function PublicNavbar({
  onQuickCreateProject,
  onOpenRedeemModal,
}: PublicNavbarProps = {}) {
  const { user, org } = useAuth();
  const location = useLocation();
  const isStudio = location.pathname.startsWith('/studio');
  const isBatch = location.pathname.startsWith('/console/batch');
  const isLibrary = location.pathname.startsWith('/library');
  const isBilling = location.pathname.startsWith('/console/billing');
  const isDocs = location.pathname.startsWith('/docs');

  return (
    <header className="sticky top-0 z-40 border-b border-slate-900/[0.08] bg-white/85 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-3 px-4 sm:px-6 lg:px-8 md:grid md:grid-cols-[1fr_auto_1fr] md:gap-4">
        <Link to="/" className="focus:outline-none whitespace-nowrap shrink-0 md:justify-self-start">
          <FlowBrandLogo />
        </Link>

        <nav className="hidden md:flex items-center gap-0.5 lg:gap-1 text-[13px] lg:text-sm font-medium text-slate-600 whitespace-nowrap shrink-0 md:justify-self-center">
          <Link
            to="/studio"
            className={`inline-flex items-center gap-1.5 px-2.5 lg:px-3 py-1.5 rounded-full whitespace-nowrap shrink-0 transition-colors ${
              isStudio
                ? 'text-[#1D4ED8] bg-[#EEF2FF] font-semibold'
                : 'hover:text-[#0B1220] hover:bg-[#F1F4F8]'
            }`}
          >
            <Clapperboard className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
            <span>Flow 工作室</span>
          </Link>
          <Link
            to="/console/batch"
            className={`inline-flex items-center gap-1.5 px-2.5 lg:px-3 py-1.5 rounded-full whitespace-nowrap shrink-0 transition-colors ${
              isBatch
                ? 'text-[#1D4ED8] bg-[#EEF2FF] font-semibold'
                : 'hover:text-[#0B1220] hover:bg-[#F1F4F8]'
            }`}
          >
            <Layers className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
            <span>批量生图</span>
          </Link>
          <Link
            to="/library"
            className={`inline-flex items-center gap-1.5 px-2.5 lg:px-3 py-1.5 rounded-full whitespace-nowrap shrink-0 transition-colors ${
              isLibrary
                ? 'text-[#1D4ED8] bg-[#EEF2FF] font-semibold'
                : 'hover:text-[#0B1220] hover:bg-[#F1F4F8]'
            }`}
          >
            <Images className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
            <span>作品库</span>
          </Link>
          <Link
            to="/console/billing"
            className={`inline-flex items-center gap-1.5 px-2.5 lg:px-3 py-1.5 rounded-full whitespace-nowrap shrink-0 transition-colors ${
              isBilling
                ? 'text-[#1D4ED8] bg-[#EEF2FF] font-semibold'
                : 'hover:text-[#0B1220] hover:bg-[#F1F4F8]'
            }`}
          >
            <Gift className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
            <span>兑换码</span>
          </Link>
          <Link
            to="/docs"
            className={`inline-flex items-center gap-1.5 px-2.5 lg:px-3 py-1.5 rounded-full whitespace-nowrap shrink-0 transition-colors ${
              isDocs
                ? 'text-[#1D4ED8] bg-[#EEF2FF] font-semibold'
                : 'hover:text-[#0B1220] hover:bg-[#F1F4F8]'
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 shrink-0" />
            <span>API</span>
          </Link>
        </nav>

        <div className="flex items-center gap-2 sm:gap-2.5 whitespace-nowrap shrink-0 md:justify-self-end">
          {user && org ? (
            <>
              {/* Three-Asset Capsule: Credits | Image Quota | Video Seconds */}
              {onOpenRedeemModal ? (
                <button
                  type="button"
                  onClick={onOpenRedeemModal}
                  className="hidden lg:flex items-center gap-2 rounded-full border border-slate-900/[0.08] bg-[#F1F4F8] px-3 py-1.5 text-xs whitespace-nowrap shrink-0 hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60 transition-colors"
                  title="点击输入兑换码充入积分"
                >
                  <span className="inline-flex items-center gap-1 whitespace-nowrap">
                    <Wallet className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                    <span className="pf-num font-bold text-[#0B1220]">
                      {formatCredits(org.balance_cents)}
                    </span>
                  </span>
                  <span className="hidden xl:inline text-slate-300">|</span>
                  <span className="hidden xl:inline-flex items-center gap-1 whitespace-nowrap">
                    <ImageIcon className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    <span className="pf-num font-semibold text-[#0B1220]">
                      {org.image_quota_remaining.toLocaleString('zh-CN')}
                    </span>
                    <span className="text-slate-500">张</span>
                  </span>
                  <span className="hidden xl:inline text-slate-300">|</span>
                  <span className="hidden xl:inline-flex items-center gap-1 whitespace-nowrap">
                    <Film className="h-3.5 w-3.5 shrink-0 text-sky-600" />
                    <span className="pf-num font-semibold text-sky-700">
                      {org.video_seconds_remaining.toLocaleString('zh-CN')}
                    </span>
                    <span className="text-slate-500">秒</span>
                  </span>
                </button>
              ) : (
                <Link
                  to="/console/billing"
                  className="hidden lg:flex items-center gap-2 rounded-full border border-slate-900/[0.08] bg-[#F1F4F8] px-3 py-1.5 text-xs whitespace-nowrap shrink-0 hover:border-[#2563EB]/40 hover:bg-[#EEF2FF]/60 transition-colors"
                  title="前往兑换码与积分明细"
                >
                  <span className="inline-flex items-center gap-1 whitespace-nowrap">
                    <Wallet className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                    <span className="pf-num font-bold text-[#0B1220]">
                      {formatCredits(org.balance_cents)}
                    </span>
                  </span>
                  <span className="hidden xl:inline text-slate-300">|</span>
                  <span className="hidden xl:inline-flex items-center gap-1 whitespace-nowrap">
                    <ImageIcon className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    <span className="pf-num font-semibold text-[#0B1220]">
                      {org.image_quota_remaining.toLocaleString('zh-CN')}
                    </span>
                    <span className="text-slate-500">张</span>
                  </span>
                  <span className="hidden xl:inline text-slate-300">|</span>
                  <span className="hidden xl:inline-flex items-center gap-1 whitespace-nowrap">
                    <Film className="h-3.5 w-3.5 shrink-0 text-sky-600" />
                    <span className="pf-num font-semibold text-sky-700">
                      {org.video_seconds_remaining.toLocaleString('zh-CN')}
                    </span>
                    <span className="text-slate-500">秒</span>
                  </span>
                </Link>
              )}

              {onQuickCreateProject ? (
                <button
                  type="button"
                  onClick={onQuickCreateProject}
                  className="pf-btn-primary py-2 px-3.5 sm:px-4 text-xs sm:text-sm whitespace-nowrap shrink-0"
                >
                  <Plus className="h-4 w-4 shrink-0" />
                  <span>新建项目</span>
                </button>
              ) : (
                <Link
                  to="/studio"
                  className="pf-btn-primary py-2 px-3.5 sm:px-4 text-xs sm:text-sm whitespace-nowrap shrink-0"
                >
                  <Clapperboard className="h-4 w-4 shrink-0" />
                  <span>进入工作室</span>
                </Link>
              )}
            </>
          ) : (
            <>
              <Link
                to="/auth"
                className="pf-btn-ghost text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0"
              >
                登录
              </Link>
              <Link
                to="/auth?mode=register"
                className="pf-btn-primary py-2 px-3.5 sm:px-4 text-xs sm:text-sm whitespace-nowrap shrink-0"
              >
                <span>注册</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}

export function PublicFooter() {
  return (
    <footer className="border-t border-slate-900/[0.08] bg-white">
      <div className="mx-auto flex max-w-[1440px] flex-col sm:flex-row items-center justify-between gap-3 px-4 py-5 sm:px-6 lg:px-8 text-xs text-slate-500">
        <div className="flex items-center gap-2 whitespace-nowrap">
          <FlowBrandLogo compact />
          <span>© {new Date().getFullYear()} 星映工坊 AstraFrame AI</span>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 whitespace-nowrap">
          <Link to="/studio" className="hover:text-[#0B1220] transition-colors">
            Flow 工作室
          </Link>
          <Link to="/console/batch" className="hover:text-[#0B1220] transition-colors">
            批量生图
          </Link>
          <Link to="/library" className="hover:text-[#0B1220] transition-colors">
            作品库
          </Link>
          <Link to="/console/billing" className="hover:text-[#0B1220] transition-colors">
            兑换码与积分
          </Link>
          <Link to="/docs" className="hover:text-[#0B1220] transition-colors">
            API 文档
          </Link>
        </div>
      </div>
    </footer>
  );
}
