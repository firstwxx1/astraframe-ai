interface LogoProps {
  compact?: boolean;
  className?: string;
}

export function Logo({ compact = false, className = '' }: LogoProps) {
  return (
    <div className={`inline-flex items-center gap-2.5 select-none ${className}`}>
      <div className="relative flex h-9 w-9 items-center justify-center rounded-[11px] bg-[#0B1220] shadow-soft">
        <svg viewBox="0 0 24 24" fill="none" className="h-[19px] w-[19px]" aria-hidden="true">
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
        <div className="leading-tight">
          <div className="flex items-center gap-1.5">
            <span className="text-[15px] font-bold tracking-tight text-[#0B1220]">
              星映工坊
            </span>
            <span className="rounded-md bg-[#EEF2FF] border border-[#C7D2FE] px-1.5 py-0.5 text-[10px] font-mono font-bold uppercase tracking-wider text-[#1D4ED8]">
              AI
            </span>
          </div>
          <p className="text-[10.5px] font-mono font-medium tracking-widest text-slate-500">
            ASTRAFRAME
          </p>
        </div>
      )}
    </div>
  );
}
