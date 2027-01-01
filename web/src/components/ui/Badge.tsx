import React from 'react';

type BadgeTone = 'amber' | 'cyan' | 'emerald' | 'rose' | 'slate' | 'blue';

const TONE_MAP: Record<BadgeTone, string> = {
  blue: 'bg-[#EEF2FF] text-[#1D4ED8] border-[#C7D2FE]',
  amber: 'bg-amber-50 text-amber-800 border-amber-200/90',
  cyan: 'bg-sky-50 text-sky-700 border-sky-200/90',
  emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200/90',
  rose: 'bg-rose-50 text-rose-700 border-rose-200/90',
  slate: 'bg-[#F1F4F8] text-slate-700 border-slate-200/90',
};

export function Badge({
  children,
  tone = 'slate',
  className = '',
}: {
  children: React.ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium leading-5 ${TONE_MAP[tone]} ${className}`}
    >
      {children}
    </span>
  );
}
