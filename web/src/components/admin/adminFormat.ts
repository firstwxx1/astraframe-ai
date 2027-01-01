import type { UnitType } from '@/types/api';

export function formatCents(cents: number | null | undefined, showPlus = false): string {
  const safe = Number.isFinite(Number(cents)) ? Math.round(Number(cents)) : 0;
  const sign = safe < 0 ? '-' : showPlus && safe > 0 ? '+' : '';
  const abs = Math.abs(safe);
  const yuan = Math.floor(abs / 100);
  const fen = abs % 100;
  return `${sign}¥${yuan.toLocaleString('zh-CN')}.${String(fen).padStart(2, '0')}`;
}

export function formatUnitPrice(cents: number, unitType: UnitType, unitLabel?: string): string {
  const suffix =
    unitLabel === '张' || unitLabel === '条' || unitLabel === '秒'
      ? unitLabel
      : unitLabel === 'per_video'
        ? '条'
        : unitType === 'image'
          ? '张'
          : '秒';
  return `${formatCents(cents)} / ${suffix}`;
}
