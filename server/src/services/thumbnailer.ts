import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_THUMB_WIDTHS = new Set([320, 480, 720]);

const DEFAULT_THUMB_WIDTH = 480;
const SUPPORTED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif']);

type SharpFn = (input: Buffer) => {
  rotate: () => {
    resize: (opts: {
      width: number;
      height: number;
      fit: 'inside';
      withoutEnlargement: boolean;
    }) => {
      webp: (opts: { quality: number; effort: number }) => {
        toBuffer: () => Promise<Buffer>;
      };
    };
  };
};

// 进程级单飞锁：同一目标缩略图并发请求只编码一次，彻底防止高并发缩略图击穿 CPU
const inFlight = new Map<string, Promise<string | null>>();

let sharpLoaderPromise: Promise<SharpFn | null> | null = null;

async function loadSharp(): Promise<SharpFn | null> {
  if (!sharpLoaderPromise) {
    sharpLoaderPromise = import('sharp')
      .then((mod) => {
        const candidate = (mod as unknown as { default?: SharpFn }).default ?? (mod as unknown as SharpFn);
        return typeof candidate === 'function' ? candidate : null;
      })
      .catch(() => null);
  }
  return sharpLoaderPromise;
}

/**
 * 严格白名单规范化缩略图宽度：仅允许 `320 | 480 | 720`，非法值统一安全钳制回落至 `480`，防止任意尺寸参数 DoS 爆盘。
 */
export function normalizeThumbWidth(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && ALLOWED_THUMB_WIDTHS.has(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{1,4}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (ALLOWED_THUMB_WIDTHS.has(parsed)) {
        return parsed;
      }
    }
  }
  return DEFAULT_THUMB_WIDTH;
}

/**
 * 计算同目录持久化 WebP 缩略图路径：`<nameWithoutExt>.thumb_<w>.webp`（例如 `image_1.thumb_480.webp`）
 */
export function getThumbnailCachePath(sourcePath: string, width = DEFAULT_THUMB_WIDTH): string {
  const w = normalizeThumbWidth(width);
  const dir = path.dirname(sourcePath);
  const ext = path.extname(sourcePath);
  const baseName = ext ? path.basename(sourcePath, ext) : path.basename(sourcePath);
  return path.join(dir, `${baseName}.thumb_${w}.webp`);
}

async function generateThumbnailOnce(sourcePath: string, destPath: string, w: number): Promise<string | null> {
  let tmpPath = '';
  try {
    // 二次检查避免刚落盘的并发任务重复编码
    try {
      const existing = await fs.promises.stat(destPath);
      if (existing.isFile() && existing.size > 0) {
        return destPath;
      }
    } catch {
      // cache miss
    }

    const srcStat = await fs.promises.stat(sourcePath);
    if (!srcStat.isFile() || srcStat.size === 0) {
      return null;
    }

    const sharpFn = await loadSharp();
    if (!sharpFn) {
      return null;
    }

    // 通过 Buffer 读写而非路径直传 libvips，彻底避免 Windows 文件句柄缓存占用（EPERM）及高并发 FD 残留
    const srcBuf = await fs.promises.readFile(sourcePath);
    const webpBuf = await sharpFn(srcBuf)
      .rotate()
      .resize({ width: w, height: w, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78, effort: 3 })
      .toBuffer();

    if (!webpBuf || webpBuf.length === 0) {
      return null;
    }

    tmpPath = `${destPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmpPath, webpBuf);

    try {
      await fs.promises.rename(tmpPath, destPath);
    } catch (renameErr) {
      // Windows 并发场景下若目标文件已被另一进程写入，校验目标非空后安全清理临时文件复用
      try {
        const existingAfter = await fs.promises.stat(destPath);
        if (existingAfter.isFile() && existingAfter.size > 0) {
          await fs.promises.unlink(tmpPath).catch(() => {});
          return destPath;
        }
      } catch {
        // rethrow original rename error
      }
      throw renameErr;
    }

    return destPath;
  } catch {
    if (tmpPath) {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
    return null;
  }
}

/**
 * 确保给定源图片存在对应宽度的持久化 WebP 缩略图缓存：
 * - 命中缓存直接返回路径；
 * - 未命中时走进程级 `inFlight` 单飞防击穿 + 临时文件原子 rename；
 * - 任何异常均清理临时文件并安全返回 `null`（让调用方优雅回落原图，绝不触发 500）。
 */
export async function ensureImageThumbnail(
  sourcePath: string,
  width = DEFAULT_THUMB_WIDTH
): Promise<string | null> {
  if (!sourcePath || typeof sourcePath !== 'string') {
    return null;
  }
  const ext = path.extname(sourcePath).toLowerCase();
  if (!SUPPORTED_IMAGE_EXTS.has(ext)) {
    return null;
  }

  const w = normalizeThumbWidth(width);
  const destPath = getThumbnailCachePath(sourcePath, w);

  try {
    const stat = await fs.promises.stat(destPath);
    if (stat.isFile() && stat.size > 0) {
      return destPath;
    }
  } catch {
    // 缓存尚未生成，继续进入单飞编码流程
  }

  const existingTask = inFlight.get(destPath);
  if (existingTask) {
    return existingTask;
  }

  const task = generateThumbnailOnce(sourcePath, destPath, w).finally(() => {
    inFlight.delete(destPath);
  });
  inFlight.set(destPath, task);
  return task;
}
