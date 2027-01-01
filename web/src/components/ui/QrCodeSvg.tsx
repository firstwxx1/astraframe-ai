import { useMemo } from 'react';
import QRCode from 'qrcode';

interface QrCodeSvgProps {
  value: string;
  size?: number;
  className?: string;
}

export function QrCodeSvg({ value, size = 168, className = '' }: QrCodeSvgProps) {
  const matrix = useMemo(() => {
    if (!value) return null;
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const dim = qr.modules.size;
      const cells: Array<{ x: number; y: number }> = [];
      for (let y = 0; y < dim; y += 1) {
        for (let x = 0; x < dim; x += 1) {
          if (qr.modules.get(x, y)) {
            cells.push({ x, y });
          }
        }
      }
      return { dim, cells };
    } catch {
      return null;
    }
  }, [value]);

  if (!matrix) {
    return (
      <div
        style={{ width: size, height: size }}
        className="flex items-center justify-center rounded-xl bg-[#F8F9FB] border border-slate-200 text-xs text-slate-400"
      >
        二维码生成中
      </div>
    );
  }

  const margin = 3;
  const viewSize = matrix.dim + margin * 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      className={`rounded-xl border border-slate-200 bg-white p-1.5 shadow-soft ${className}`}
      role="img"
      aria-label="二维码"
    >
      <rect width={viewSize} height={viewSize} fill="#ffffff" />
      {matrix.cells.map((cell) => (
        <rect
          key={`${cell.x}_${cell.y}`}
          x={cell.x + margin}
          y={cell.y + margin}
          width={1}
          height={1}
          fill="#0B1220"
        />
      ))}
    </svg>
  );
}
