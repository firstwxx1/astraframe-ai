import { z } from 'zod';
import { AppError } from '../middleware/errorHandler.js';
import { detectPromptRatio } from './promptRatio.js';

// Each preset preserves the exact ratio, uses multiples of 16 and stays inside
// the pixel budget of its existing square tier. The client never chooses a price.
const tiers = ['1024x1024', '1536x1536', '2048x2048'] as const;

const portraits: Record<string, readonly [string, string, string]> = {
  '9:16': ['720x1280', '1152x2048', '1440x2560'],
  '3:4': ['864x1152', '1296x1728', '1728x2304'],
  '2:3': ['832x1248', '1248x1872', '1664x2496'],
  '4:5': ['896x1120', '1344x1680', '1792x2240'],
};

const byTier = new Map<string, Record<string, string>>();
const tierBySize = new Map<string, string>();
const ratioBySize = new Map<string, string>();

for (const [index, tier] of tiers.entries()) {
  const sizes: Record<string, string> = { '1:1': tier };
  for (const [ratio, values] of Object.entries(portraits)) {
    const portraitSize = values[index];
    const landscapeRatio = ratio.split(':').reverse().join(':');
    const landscapeSize = portraitSize.split('x').reverse().join('x');
    sizes[ratio] = portraitSize;
    sizes[landscapeRatio] = landscapeSize;
  }
  byTier.set(tier, sizes);
  for (const [ratio, value] of Object.entries(sizes)) {
    tierBySize.set(value, tier);
    ratioBySize.set(value, ratio);
  }
}

export const imageResolution = z
  .string()
  .max(16)
  .refine((size) => tierBySize.has(size), '不支持该图片尺寸');

export function imageTier(size: string): string {
  return tierBySize.get(size) ?? size;
}

export function imageRatioForSize(size: string): string | undefined {
  return ratioBySize.get(size);
}

export function imageSizeForTierAndRatio(baseSize: string, ratio: string): string | undefined {
  return byTier.get(imageTier(baseSize))?.[ratio];
}

// Prompt dimensions select proportions only. Never change the chosen pricing tier.
export function promptImageSize(prompt: string, baseSize: string): string {
  const detected = detectPromptRatio(prompt);
  if (!detected) return baseSize;
  const size = byTier.get(imageTier(baseSize))?.[detected.ratio];
  if (!size) {
    throw new AppError(
      400,
      'UNSUPPORTED_ASPECT_RATIO',
      `暂不支持 ${detected.ratio}，请手动选择可用的画面比例`
    );
  }
  return size;
}

export function imageSizes(supported: string[]): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const tier of supported) {
    const mapped = byTier.get(tier);
    if (mapped) {
      out[tier] = { ...mapped };
    }
  }
  return out;
}
