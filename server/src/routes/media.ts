import fs from 'node:fs';
import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { queryOne } from '../db/connection.js';
import { lookupSessionFromRequest } from '../middleware/auth.js';
import { AppError, asyncHandler, paramStr } from '../middleware/errorHandler.js';
import { sha256Hex, verifyMediaToken } from '../security/crypto.js';
import { isPathWithinRoot, resolveSafeMediaPath } from '../security/sanitize.js';
import { ensureImageThumbnail, normalizeThumbWidth } from '../services/thumbnailer.js';

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
};

const THUMB_SOURCE_EXTS = new Set(['.png', '.webp', '.jpg', '.jpeg']);

interface MediaResourceOwner {
  kind: 'job' | 'flow_asset' | 'flow_export';
  orgId: string;
  expectedFilename?: string | null;
}

function resolveMediaOwner(
  db: DatabaseSync,
  dirId: string,
  filename: string
): MediaResourceOwner | null {
  const job = queryOne<{ id: string; org_id: string }>(
    db,
    'SELECT id, org_id FROM jobs WHERE id = ? AND deleted_at IS NULL',
    dirId
  );
  if (job) {
    return { kind: 'job', orgId: job.org_id };
  }

  const exactAsset = queryOne<{ id: string; org_id: string; filename: string }>(
    db,
    'SELECT id, org_id, filename FROM flow_assets WHERE storage_dir = ? AND filename = ? LIMIT 1',
    dirId,
    filename
  );
  if (exactAsset) {
    return { kind: 'flow_asset', orgId: exactAsset.org_id, expectedFilename: exactAsset.filename };
  }

  const dirAsset = queryOne<{ id: string; org_id: string; filename: string }>(
    db,
    'SELECT id, org_id, filename FROM flow_assets WHERE storage_dir = ? LIMIT 1',
    dirId
  );
  if (dirAsset) {
    return { kind: 'flow_asset', orgId: dirAsset.org_id, expectedFilename: dirAsset.filename };
  }

  const exactExport = queryOne<{ id: string; org_id: string; output_filename: string | null }>(
    db,
    'SELECT id, org_id, output_filename FROM flow_exports WHERE output_dir = ? AND output_filename = ? LIMIT 1',
    dirId,
    filename
  );
  if (exactExport) {
    return {
      kind: 'flow_export',
      orgId: exactExport.org_id,
      expectedFilename: exactExport.output_filename,
    };
  }

  const dirExport = queryOne<{ id: string; org_id: string; output_filename: string | null }>(
    db,
    'SELECT id, org_id, output_filename FROM flow_exports WHERE output_dir = ? LIMIT 1',
    dirId
  );
  if (dirExport) {
    return {
      kind: 'flow_export',
      orgId: dirExport.org_id,
      expectedFilename: dirExport.output_filename,
    };
  }

  return null;
}

function matchesIfRangeHeader(
  ifRangeHeader: string | undefined,
  etag: string,
  mtimeMs: number
): boolean {
  if (!ifRangeHeader) return true;
  const trimmed = ifRangeHeader.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || trimmed.startsWith('W/')) {
    return trimmed.replace(/^W\//, '') === etag;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return false;
  }
  return Math.floor(parsedMs / 1000) >= Math.floor(mtimeMs / 1000);
}

export function createMediaRouter(db: DatabaseSync, config: AppConfig): Router {
  const router = Router();

  // 全局前置路径遍历拦截（含 URL 编码 %2e / %2f / %5c 与多级路径）
  router.use((req, _res, next) => {
    const raw = req.originalUrl.split('?')[0];
    if (
      raw.includes('..') ||
      /%2e/i.test(raw) ||
      /%2f/i.test(raw) ||
      /%5c/i.test(raw) ||
      raw.includes('\\') ||
      raw.includes('\0')
    ) {
      next(new AppError(400, 'INVALID_MEDIA_PATH', '非法媒体文件路径，已触发路径遍历防护'));
      return;
    }
    next();
  });

  router.get(
    '/:jobId/:filename',
    asyncHandler(async (req, res) => {
      const jobId = paramStr(req.params.jobId);
      const filename = paramStr(req.params.filename);

      // 预校验单段目录/文件名语法与真实路径边界（具体扩展名白名单在识别归属表后严格细分）
      const preliminaryPath = resolveSafeMediaPath(config.mediaDir, jobId, filename, {
        allowZip: true,
        allowSvg: true,
      });
      if (!preliminaryPath) {
        throw new AppError(400, 'INVALID_MEDIA_PATH', '非法媒体文件参数，已触发路径遍历防护');
      }

      const owner = resolveMediaOwner(db, jobId, filename);
      if (!owner) {
        if (!resolveSafeMediaPath(config.mediaDir, jobId, filename, { allowZip: false, allowSvg: true })) {
          throw new AppError(400, 'INVALID_MEDIA_PATH', '非法媒体文件参数，已触发路径遍历防护');
        }
        throw new AppError(404, 'MEDIA_NOT_FOUND', '媒体资产不存在');
      }

      // 按资源类型严格限制允许后缀：仅 flow_exports 放行 .zip，flow_assets/flow_exports 严格禁止 .svg
      const safePath = resolveSafeMediaPath(config.mediaDir, jobId, filename, {
        allowZip: owner.kind === 'flow_export',
        allowSvg: owner.kind === 'job',
      });
      if (!safePath) {
        throw new AppError(400, 'INVALID_MEDIA_PATH', '非法媒体文件参数，已触发路径遍历防护');
      }

      // 鉴权：满足以下任一即放行（签名令牌 / 同账户或管理员会话 / 同账户有效 API Key）
      let authorized = false;

      const expRaw = typeof req.query.exp === 'string' ? Number(req.query.exp) : NaN;
      const sigRaw = typeof req.query.sig === 'string' ? req.query.sig : '';
      if (sigRaw && Number.isFinite(expRaw)) {
        if (verifyMediaToken(config.mediaSigningSecret, jobId, filename, expRaw, sigRaw)) {
          authorized = true;
        }
      }

      if (!authorized) {
        const session = lookupSessionFromRequest(db, req);
        if (session && (session.role === 'admin' || session.orgId === owner.orgId)) {
          authorized = true;
        }
      }

      if (!authorized && typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
        const rawKey = req.headers.authorization.slice(7).trim();
        if (/^pf_live_[0-9a-f]{32,64}$/.test(rawKey)) {
          const keyRow = queryOne<{ org_id: string; status: string }>(
            db,
            'SELECT org_id, status FROM api_keys WHERE key_hash = ?',
            sha256Hex(rawKey)
          );
          if (keyRow && keyRow.status === 'active' && keyRow.org_id === owner.orgId) {
            authorized = true;
          }
        }
      }

      if (!authorized) {
        throw new AppError(403, 'MEDIA_FORBIDDEN', '无权访问该媒体资产');
      }

      if (owner.expectedFilename && owner.expectedFilename !== filename) {
        throw new AppError(404, 'MEDIA_FILE_MISSING', '媒体文件不存在');
      }

      if (!fs.existsSync(safePath) || !isPathWithinRoot(config.mediaDir, safePath)) {
        throw new AppError(404, 'MEDIA_FILE_MISSING', '媒体文件不存在');
      }

      const ext = filename.slice(filename.lastIndexOf('.')).toLowerCase();
      let servePath = safePath;
      let contentType = CONTENT_TYPES[ext] || 'application/octet-stream';

      const variant =
        typeof req.query.variant === 'string' ? req.query.variant.trim().toLowerCase() : '';
      const wantsThumb = variant === 'thumb' && THUMB_SOURCE_EXTS.has(ext);
      if (wantsThumb) {
        const targetWidth = normalizeThumbWidth(req.query.w);
        try {
          const thumbPath = await ensureImageThumbnail(safePath, targetWidth);
          if (thumbPath && fs.existsSync(thumbPath) && isPathWithinRoot(config.mediaDir, thumbPath)) {
            servePath = thumbPath;
            contentType = 'image/webp';
          }
        } catch {
          // 缩略图编码异常时优雅回落无损原图，绝不返回 500
        }
      }

      if (!isPathWithinRoot(config.mediaDir, servePath)) {
        throw new AppError(400, 'INVALID_MEDIA_PATH', '非法媒体文件路径，已触发路径遍历防护');
      }

      const stat = await fs.promises.stat(servePath);
      const etag = `"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;

      res.setHeader('Content-Type', contentType);
      res.setHeader('ETag', etag);
      res.setHeader(
        'Cache-Control',
        ext === '.mp4' ? 'private, max-age=3600' : 'private, max-age=86400, immutable'
      );
      res.setHeader('Accept-Ranges', 'bytes');
      if (ext === '.mp4' || ext === '.zip') {
        res.setHeader('X-Accel-Buffering', 'no');
      }

      const wantsDownload = req.query.download === '1' || req.query.download === 'true' || ext === '.zip';
      if (wantsDownload) {
        const dlExt = contentType === 'image/webp' && wantsThumb ? '.webp' : ext;
        const baseStem = filename.slice(0, filename.lastIndexOf('.')) || 'asset';
        const safeDlName = `${baseStem}${dlExt}`.replace(/[^a-zA-Z0-9._-]/g, '_');
        res.setHeader('Content-Disposition', `attachment; filename="${safeDlName}"`);
      }

      const ifNoneMatch = req.headers['if-none-match'];
      if (typeof ifNoneMatch === 'string') {
        const candidates = ifNoneMatch.split(',').map((item) => item.trim().replace(/^W\//, ''));
        if (candidates.includes('*') || candidates.includes(etag)) {
          res.status(304).end();
          return;
        }
      }

      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(stat.size));
        res.status(200).end();
        return;
      }

      const rangeHeader = req.headers.range;
      const ifRangeHeader =
        typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined;
      if (
        rangeHeader &&
        contentType === 'video/mp4' &&
        matchesIfRangeHeader(ifRangeHeader, etag, stat.mtimeMs)
      ) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (match) {
          const start = match[1] ? parseInt(match[1], 10) : 0;
          const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
          if (start <= end && start < stat.size) {
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            res.setHeader('Content-Length', String(end - start + 1));
            fs.createReadStream(servePath, { start, end }).pipe(res);
            return;
          }
        }
      }

      res.setHeader('Content-Length', String(stat.size));
      fs.createReadStream(servePath).pipe(res);
    })
  );

  // 捕获其它非法路径段（如多级目录遍历）
  router.use((_req, _res, next) => {
    next(new AppError(400, 'INVALID_MEDIA_PATH', '非法媒体访问路径'));
  });

  return router;
}
