import React from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { PublicConfigProvider } from '@/context/PublicConfigContext';
import { ToastProvider } from '@/context/ToastContext';
import { LandingPage } from '@/pages/LandingPage';
import { AuthPage } from '@/pages/AuthPage';

const ApiDocsPage = React.lazy(() =>
  import('@/pages/ApiDocsPage').then((m) => ({ default: m.ApiDocsPage })),
);
const ConsoleOverviewPage = React.lazy(() =>
  import('@/pages/ConsoleOverviewPage').then((m) => ({ default: m.ConsoleOverviewPage })),
);
const FlowStudioPage = React.lazy(() =>
  import('@/pages/FlowStudioPage').then((m) => ({ default: m.FlowStudioPage })),
);
const BatchStudioPage = React.lazy(() =>
  import('@/pages/BatchStudioPage').then((m) => ({ default: m.BatchStudioPage })),
);
const WorksLibraryPage = React.lazy(() =>
  import('@/pages/WorksLibraryPage').then((m) => ({ default: m.WorksLibraryPage })),
);
const SecurityCenterPage = React.lazy(() =>
  import('@/pages/SecurityCenterPage').then((m) => ({ default: m.SecurityCenterPage })),
);
const BillingPage = React.lazy(() =>
  import('@/pages/BillingPage').then((m) => ({ default: m.BillingPage })),
);
const AdminAuthGate = React.lazy(() =>
  import('@/components/admin/AdminAuthGate').then((m) => ({ default: m.AdminAuthGate })),
);
const AdminPage = React.lazy(() =>
  import('@/pages/AdminPage').then((m) => ({ default: m.AdminPage })),
);

function RoutePageLoader() {
  const [showIndicator, setShowIndicator] = React.useState(false);

  React.useEffect(() => {
    const timer = window.setTimeout(() => setShowIndicator(true), 140);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="min-h-screen bg-[#F8F9FB] flex flex-col items-center justify-center gap-3 text-slate-500">
      {showIndicator && (
        <>
          <Loader2 className="h-5 w-5 animate-spin text-[#2563EB]" />
          <span className="text-xs font-medium tracking-wider">正在加载页面...</span>
        </>
      )}
    </div>
  );
}

interface RouteErrorBoundaryState {
  hasError: boolean;
}

class RouteErrorBoundary extends React.Component<
  { children: React.ReactNode },
  RouteErrorBoundaryState
> {
  state: RouteErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): RouteErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: unknown) {
    // Error UI fallback handles stale lazy chunk hashes and transient load failures
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F8F9FB] flex items-center justify-center p-6 text-[#0B1220]">
          <div className="w-full max-w-md rounded-2xl border border-slate-900/[0.08] bg-white p-7 text-center shadow-panel space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-blue-200/80 bg-[#EEF2FF] text-[#2563EB]">
              <AlertCircle className="h-6 w-6" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-base font-bold text-[#0B1220]">页面已更新或模块加载失败</h2>
              <p className="text-xs leading-relaxed text-slate-500">
                检测到应用版本已更新或网络短暂波动，刷新页面即可恢复最新体验。
              </p>
            </div>
            <div className="flex items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#2563EB] px-5 py-2 text-xs font-semibold text-white shadow-soft transition-colors hover:bg-[#1D4ED8]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                刷新页面
              </button>
              <button
                type="button"
                onClick={() => window.location.assign('/')}
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-[#F1F4F8]"
              >
                返回首页
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function FullscreenLoader() {
  return (
    <div className="min-h-screen bg-[#F8F9FB] flex flex-col items-center justify-center gap-3 text-slate-500">
      <Loader2 className="h-6 w-6 animate-spin text-[#2563EB]" />
      <span className="text-xs font-medium tracking-wider">正在校验登录会话状态...</span>
    </div>
  );
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <FullscreenLoader />;
  if (!user) {
    const redirect = `${location.pathname}${location.search}`;
    return <Navigate to={`/auth?redirect=${encodeURIComponent(redirect)}`} replace />;
  }
  return <>{children}</>;
}

function RedirectToLibrary() {
  const location = useLocation();
  return <Navigate to={`/library${location.search}`} replace />;
}

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <PublicConfigProvider>
          <AuthProvider>
            <RouteErrorBoundary>
              <React.Suspense fallback={<RoutePageLoader />}>
                <Routes>
                <Route path="/" element={<LandingPage />} />
                <Route path="/auth" element={<AuthPage />} />
                <Route path="/docs" element={<ApiDocsPage />} />
                <Route
                  path="/studio"
                  element={
                    <RequireAuth>
                      <FlowStudioPage />
                    </RequireAuth>
                  }
                />
                <Route
                  path="/studio/:projectId"
                  element={
                    <RequireAuth>
                      <FlowStudioPage />
                    </RequireAuth>
                  }
                />
                <Route
                  path="/console"
                  element={
                    <RequireAuth>
                      <ConsoleOverviewPage />
                    </RequireAuth>
                  }
                />
                <Route
                  path="/console/playground"
                  element={
                    <RequireAuth>
                      <FlowStudioPage />
                    </RequireAuth>
                  }
                />
                <Route
                  path="/console/batch"
                  element={
                    <RequireAuth>
                      <BatchStudioPage />
                    </RequireAuth>
                  }
                />
                <Route
                  path="/library"
                  element={
                    <RequireAuth>
                      <WorksLibraryPage />
                    </RequireAuth>
                  }
                />
                <Route path="/console/library" element={<RedirectToLibrary />} />
                <Route
                  path="/console/security"
                  element={
                    <RequireAuth>
                      <SecurityCenterPage />
                    </RequireAuth>
                  }
                />
                <Route
                  path="/console/billing"
                  element={
                    <RequireAuth>
                      <BillingPage />
                    </RequireAuth>
                  }
                />
                <Route
                  path="/admin"
                  element={
                    <AdminAuthGate>
                      <AdminPage />
                    </AdminAuthGate>
                  }
                />
                <Route
                  path="/admin/*"
                  element={
                    <AdminAuthGate>
                      <AdminPage />
                    </AdminAuthGate>
                  }
                />
                <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </React.Suspense>
            </RouteErrorBoundary>
          </AuthProvider>
        </PublicConfigProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}

export default App;
