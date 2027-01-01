const VIDEO_EXTENSION_RE = /\.(?:mp4|webm|mov|m4v|mkv|avi)$/i;
const IMAGE_MEDIA_PATH_RE = /^\/api\/media\/.+\.(?:jpe?g|png|webp|avif)$/i;

export function resolveVideoAspectRatio(
  width?: number | null,
  height?: number | null,
  aspectRatioParam?: string | null,
): number {
  let ratio: number | null = null;
  if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
    ratio = width / height;
  } else {
    const raw = (aspectRatioParam || '').trim();
    const match = /^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/.exec(raw);
    if (match) {
      const w = Number(match[1]);
      const h = Number(match[2]);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        ratio = w / h;
      }
    }
  }
  if (ratio === null || !Number.isFinite(ratio) || ratio <= 0) {
    return 16 / 9;
  }
  return Math.min(3, Math.max(0.4, ratio));
}

function normalizePosterCandidate(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(?:blob:|data:image\/)/i.test(trimmed)) return trimmed;
  if (/^data:/i.test(trimmed)) return null;

  const isAbsolute = /^https?:\/\//i.test(trimmed);
  try {
    const parsed = new URL(trimmed, 'https://astraframe.local');
    if (VIDEO_EXTENSION_RE.test(parsed.pathname)) {
      return null;
    }
    if (IMAGE_MEDIA_PATH_RE.test(parsed.pathname)) {
      parsed.searchParams.set('variant', 'thumb');
      if (!parsed.searchParams.has('w')) {
        parsed.searchParams.set('w', '480');
      }
      return isAbsolute
        ? parsed.toString()
        : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return trimmed;
  } catch {
    const pathPart = trimmed.split(/[?#]/, 1)[0] ?? '';
    if (VIDEO_EXTENSION_RE.test(pathPart)) {
      return null;
    }
    return trimmed;
  }
}

export function buildCachedPosterThumbUrl(
  posterUrl?: string | null,
  posterThumbUrl?: string | null,
): string | null {
  if (posterThumbUrl) {
    const normalized = normalizePosterCandidate(posterThumbUrl);
    if (normalized) return normalized;
  }
  if (posterUrl) {
    return normalizePosterCandidate(posterUrl);
  }
  return null;
}
