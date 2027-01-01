import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface CopyButtonProps {
  text: string;
  label?: string;
  className?: string;
  size?: 'sm' | 'xs';
  variant?: 'light' | 'dark';
}

export function CopyButton({
  text,
  label = '复制',
  className = '',
  size = 'sm',
  variant = 'light',
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  const themeClass =
    variant === 'dark'
      ? 'border-slate-700 bg-slate-800/90 text-slate-200 hover:border-slate-500 hover:bg-slate-800 hover:text-white'
      : 'border-slate-200 bg-white text-slate-700 hover:border-[#2563EB]/40 hover:bg-slate-50 hover:text-[#0B1220] shadow-soft';

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`inline-flex items-center gap-1.5 rounded-lg border transition-colors ${themeClass} ${
        size === 'xs' ? 'px-2 py-1 text-xs' : 'px-2.5 py-1.5 text-xs font-medium'
      } ${className}`}
    >
      {copied ? (
        <>
          <Check
            className={`h-3.5 w-3.5 ${variant === 'dark' ? 'text-emerald-400' : 'text-emerald-600'}`}
          />
          <span className={variant === 'dark' ? 'text-emerald-300' : 'text-emerald-700'}>
            已复制
          </span>
        </>
      ) : (
        <>
          <Copy
            className={`h-3.5 w-3.5 ${variant === 'dark' ? 'text-slate-400' : 'text-slate-500'}`}
          />
          <span>{label}</span>
        </>
      )}
    </button>
  );
}
