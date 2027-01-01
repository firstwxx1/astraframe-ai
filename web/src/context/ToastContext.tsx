import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { CheckCircle2, AlertTriangle, Info, XCircle, X } from 'lucide-react';

type ToastTone = 'success' | 'error' | 'warning' | 'info';

interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string;
  description?: string;
}

interface ToastContextValue {
  push: (toast: Omit<ToastItem, 'id'>) => void;
  success: (title: string, description?: string) => void;
  error: (title: string, description?: string) => void;
  warning: (title: string, description?: string) => void;
  info: (title: string, description?: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const push = useCallback(
    (toast: Omit<ToastItem, 'id'>) => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      setItems((prev) => [...prev.slice(-4), { ...toast, id }]);
      window.setTimeout(() => {
        dismiss(id);
      }, 4500);
    },
    [dismiss],
  );

  const value = useMemo<ToastContextValue>(
    () => ({
      push,
      success: (title, description) => push({ tone: 'success', title, description }),
      error: (title, description) => push({ tone: 'error', title, description }),
      warning: (title, description) => push({ tone: 'warning', title, description }),
      info: (title, description) => push({ tone: 'info', title, description }),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        className="fixed bottom-5 right-5 z-50 flex flex-col gap-2.5 w-full max-w-sm pointer-events-none px-4 sm:px-0"
      >
        {items.map((item) => {
          const styles: Record<ToastTone, string> = {
            success: 'border-emerald-200 bg-white/95 text-[#0B1220]',
            error: 'border-rose-200 bg-white/95 text-[#0B1220]',
            warning: 'border-amber-200 bg-white/95 text-[#0B1220]',
            info: 'border-blue-200 bg-white/95 text-[#0B1220]',
          };
          const Icon =
            item.tone === 'success'
              ? CheckCircle2
              : item.tone === 'error'
                ? XCircle
                : item.tone === 'warning'
                  ? AlertTriangle
                  : Info;
          const iconColor: Record<ToastTone, string> = {
            success: 'text-emerald-600',
            error: 'text-rose-600',
            warning: 'text-amber-600',
            info: 'text-[#2563EB]',
          };

          return (
            <div
              key={item.id}
              className={`pointer-events-auto flex items-start gap-3 rounded-2xl border px-4 py-3.5 shadow-panel-hover backdrop-blur-xl transition-all ${styles[item.tone]}`}
            >
              <Icon className={`h-4 w-4 mt-0.5 shrink-0 ${iconColor[item.tone]}`} />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold leading-snug text-[#0B1220]">{item.title}</p>
                {item.description && (
                  <p className="text-xs text-slate-600 mt-1 leading-relaxed break-words">
                    {item.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => dismiss(item.id)}
                className="text-slate-400 hover:text-[#0B1220] transition-colors p-0.5 rounded-lg hover:bg-slate-100"
                aria-label="关闭通知"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用');
  return ctx;
}
