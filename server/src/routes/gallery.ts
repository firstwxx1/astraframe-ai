import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import { buildSignedMediaUrls } from '../security/crypto.js';
import { resolveSafeMediaPath } from '../security/sanitize.js';
import { buildZipBuffer, type ZipFileEntry } from '../services/zipBuilder.js';

const keysSchema = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{1,100}:[0-9]{1,4}$/))
  .min(1)
  .max(100);

const markChangeSchema = z
  .object({
    keys: keysSchema,
    favorite: z.boolean().optional(),
    trashed: z.boolean().optional(),
    folder: z.string().trim().max(48).optional(),
  })
  .strict();

const purgeSchema = z
  .object({
    keys: keysSchema,
  })
  .strict();

interface LibraryCountsRow {
  all_count: number;
  image_count: number;
  video_count: number;
  favorites_count: number;
  trash_count: number;
}

interface FolderCountRow {
  folder: string;
  cnt: number;
}

interface KeyRow {
  key: string;
}

interface FolderNameRow {
  folder: string;
}

interface GalleryItemRow {
  id: string;
  idx: number;
  filename: string;
  width: number | string | null;
  height: number | string | null;
  duration_seconds: number | string | null;
  prompt: string;
  full_prompt: string;
  unit_type: 'image' | 'video';
  created_at: string;
  model_id: string;
  model_name: string;
  resolution: string;
  actual_quantity: number;
  project_id: string | null;
  poster_url: string | null;
  effective_favorite: number;
  trashed: number;
  folder: string | null;
  batch_id: string | null;
  batch_title: string | null;
  project_title: string | null;
}

const EFFECTIVE_FAVORITE_SQL =
  'CASE WHEN m.user_id IS NOT NULL THEN m.favorite ELSE COALESCE(j.is_favorite, 0) END';

const MAX_ZIP_BYTES = 256 * 1024 * 1024;

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function parseOutputsArray(outputsJson: string | null | undefined): Array<Record<string, unknown> | null> {
  if (!outputsJson) return [];
  try {
    const parsed = JSON.parse(outputsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((slot) =>
      slot && typeof slot === 'object' && !Array.isArray(slot)
        ? (slot as Record<string, unknown>)
        : null
    );
  } catch {
    return [];
  }
}

function getLiveOutputEntries(
  outputs: Array<Record<string, unknown> | null>
): Array<{ idx: number; filename: string }> {
  const result: Array<{ idx: number; filename: string }> = [];
  for (let i = 0; i < outputs.length; i++) {
    const slot = outputs[i];
    if (slot && typeof slot.filename === 'string' && slot.filename.trim().length > 0) {
      result.push({ idx: i, filename: slot.filename.trim() });
    }
  }
  return result;
}

function parsePositiveInt(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

function parsePositiveNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function resolvePosterUrl(
  config: AppConfig,
  jobId: string,
  rawPoster: string | null
): string | null {
  if (!rawPoster) return null;
  const trimmed = rawPoster.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('/api/media/') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('data:')
  ) {
    return trimmed;
  }
  const prefix = `${jobId}/`;
  const filename = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  if (!filename || filename.includes('/') || filename.includes('\\')) {
    return null;
  }
  return buildSignedMediaUrls(config, jobId, filename, 480).url;
}

export function createGalleryRouter(db: DatabaseSync, config: AppConfig): Router {
  const router = Router();

  function owned(orgId: string, key: string): { id: string; idx: number; filename: string } {
    const [id, idxRaw] = key.split(':');
    const idx = Number(idxRaw);
    const file = queryOne<{ filename: string | null }>(
      db,
      `SELECT json_extract(outputs_json, ?) AS filename
       FROM jobs
       WHERE org_id = ? AND id = ? AND status = 'succeeded' AND deleted_at IS NULL`,
      `$[${idx}].filename`,
      orgId,
      id
    );
    if (!file?.filename) {
      throw new AppError(404, 'WORK_MISSING', '作品不存在或已不可用');
    }
    return { id, idx, filename: file.filename };
  }

  router.get(
    '/marks',
    asyncHandler((req, res) => {
      const { userId, orgId } = req.authSession!;

      const countRow = queryOne<LibraryCountsRow>(
        db,
        `SELECT
           COALESCE(SUM(CASE WHEN coalesce(m.trashed, 0) = 0 THEN 1 ELSE 0 END), 0) AS all_count,
           COALESCE(SUM(CASE WHEN coalesce(m.trashed, 0) = 0 AND j.unit_type = 'image' THEN 1 ELSE 0 END), 0) AS image_count,
           COALESCE(SUM(CASE WHEN coalesce(m.trashed, 0) = 0 AND j.unit_type = 'video' THEN 1 ELSE 0 END), 0) AS video_count,
           COALESCE(SUM(CASE WHEN coalesce(m.trashed, 0) = 0 AND (${EFFECTIVE_FAVORITE_SQL}) = 1 THEN 1 ELSE 0 END), 0) AS favorites_count,
           COALESCE(SUM(CASE WHEN coalesce(m.trashed, 0) = 1 THEN 1 ELSE 0 END), 0) AS trash_count
         FROM jobs j
         JOIN json_each(j.outputs_json) o
         LEFT JOIN gallery_marks m ON m.job_id = j.id AND m.user_id = ? AND m.idx = o.key
         WHERE j.org_id = ?
           AND j.status = 'succeeded'
           AND j.deleted_at IS NULL
           AND json_extract(o.value, '$.filename') IS NOT NULL`,
        userId,
        orgId
      );

      const folderCountRows = queryAll<FolderCountRow>(
        db,
        `SELECT m.folder AS folder, COUNT(*) AS cnt
         FROM jobs j
         JOIN json_each(j.outputs_json) o
         JOIN gallery_marks m ON m.job_id = j.id AND m.user_id = ? AND m.idx = o.key
         WHERE j.org_id = ?
           AND j.status = 'succeeded'
           AND j.deleted_at IS NULL
           AND json_extract(o.value, '$.filename') IS NOT NULL
           AND coalesce(m.trashed, 0) = 0
           AND m.folder <> ''
         GROUP BY m.folder
         ORDER BY m.folder ASC`,
        userId,
        orgId
      );

      const folderCounts: Record<string, number> = {};
      for (const row of folderCountRows) {
        if (row.folder) {
          folderCounts[row.folder] = Number(row.cnt) || 0;
        }
      }

      const favoriteRows = queryAll<KeyRow>(
        db,
        `SELECT j.id || ':' || o.key AS key
         FROM jobs j
         JOIN json_each(j.outputs_json) o
         LEFT JOIN gallery_marks m ON m.job_id = j.id AND m.user_id = ? AND m.idx = o.key
         WHERE j.org_id = ?
           AND j.status = 'succeeded'
           AND j.deleted_at IS NULL
           AND json_extract(o.value, '$.filename') IS NOT NULL
           AND coalesce(m.trashed, 0) = 0
           AND (${EFFECTIVE_FAVORITE_SQL}) = 1
         ORDER BY j.created_at DESC, j.id DESC, o.key ASC`,
        userId,
        orgId
      );

      const trashRows = queryAll<KeyRow>(
        db,
        `SELECT j.id || ':' || o.key AS key
         FROM jobs j
         JOIN json_each(j.outputs_json) o
         JOIN gallery_marks m ON m.job_id = j.id AND m.user_id = ? AND m.idx = o.key
         WHERE j.org_id = ?
           AND j.status = 'succeeded'
           AND j.deleted_at IS NULL
           AND json_extract(o.value, '$.filename') IS NOT NULL
           AND coalesce(m.trashed, 0) = 1
         ORDER BY j.created_at DESC, j.id DESC, o.key ASC`,
        userId,
        orgId
      );

      const markFolderRows = queryAll<FolderNameRow>(
        db,
        `SELECT DISTINCT m.folder AS folder
         FROM gallery_marks m
         JOIN jobs j ON j.id = m.job_id
         WHERE m.user_id = ?
           AND j.org_id = ?
           AND j.status = 'succeeded'
           AND j.deleted_at IS NULL
           AND m.folder <> ''
         ORDER BY m.folder ASC`,
        userId,
        orgId
      );

      const folders = [
        ...new Set([...Object.keys(folderCounts), ...markFolderRows.map((r) => r.folder).filter(Boolean)]),
      ].sort();

      res.json({
        favorites: favoriteRows.map((r) => r.key),
        trash: trashRows.map((r) => r.key),
        folders,
        counts: {
          all: Number(countRow?.all_count ?? 0),
          image: Number(countRow?.image_count ?? 0),
          video: Number(countRow?.video_count ?? 0),
          favorites: Number(countRow?.favorites_count ?? 0),
          trash: Number(countRow?.trash_count ?? 0),
          folders: folderCounts,
        },
      });
    })
  );

  function recomputeJobFavoriteTx(orgId: string, userId: string, jobId: string): void {
    const row = queryOne<{ any_fav: number }>(
      db,
      `SELECT CASE WHEN EXISTS (
         SELECT 1
         FROM jobs j
         JOIN json_each(j.outputs_json) o
         LEFT JOIN gallery_marks m ON m.job_id = j.id AND m.user_id = ? AND m.idx = o.key
         WHERE j.id = ?
           AND j.org_id = ?
           AND j.deleted_at IS NULL
           AND json_extract(o.value, '$.filename') IS NOT NULL
           AND coalesce(m.trashed, 0) = 0
           AND (${EFFECTIVE_FAVORITE_SQL}) = 1
       ) THEN 1 ELSE 0 END AS any_fav`,
      userId,
      jobId,
      orgId
    );
    execute(
      db,
      'UPDATE jobs SET is_favorite = ? WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
      row?.any_fav ? 1 : 0,
      jobId,
      orgId
    );
  }

  function reindexProjectClipsTx(orgId: string, projectIds: Iterable<string>): void {
    for (const projectId of new Set(projectIds)) {
      if (!projectId) continue;
      const clips = queryAll<{ id: string }>(
        db,
        'SELECT id FROM flow_scene_clips WHERE org_id = ? AND project_id = ? ORDER BY position ASC, created_at ASC',
        orgId,
        projectId
      );
      clips.forEach((clip, position) => {
        execute(
          db,
          'UPDATE flow_scene_clips SET position = ? WHERE id = ? AND org_id = ?',
          position,
          clip.id,
          orgId
        );
      });
    }
  }

  router.post(
    '/marks',
    asyncHandler((req, res) => {
      const { userId, orgId } = req.authSession!;
      const parsed = markChangeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'INVALID_SELECTION', '请检查作品和文件夹名称');
      }
      const op = parsed.data;
      runImmediateTransaction(db, () => {
        const touchedJobIds = new Set<string>();
        const favoriteTouchedJobIds = new Set<string>();

        for (const key of new Set(op.keys)) {
          const { id, idx } = owned(orgId, key);
          touchedJobIds.add(id);

          const jobMeta = queryOne<{ outputs_json: string; is_favorite: number | null }>(
            db,
            'SELECT outputs_json, is_favorite FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
            id,
            orgId
          );
          const prevJobFav = jobMeta?.is_favorite ? 1 : 0;

          if (op.favorite !== undefined) {
            favoriteTouchedJobIds.add(id);
            const liveEntries = getLiveOutputEntries(parseOutputsArray(jobMeta?.outputs_json));
            if (liveEntries.length > 1) {
              for (const entry of liveEntries) {
                if (entry.idx === idx) continue;
                execute(
                  db,
                  `INSERT OR IGNORE INTO gallery_marks (user_id, job_id, idx, favorite)
                   VALUES (?, ?, ?, ?)`,
                  userId,
                  id,
                  entry.idx,
                  prevJobFav
                );
              }
            }
          }

          execute(
            db,
            `INSERT OR IGNORE INTO gallery_marks (user_id, job_id, idx, favorite)
             VALUES (?, ?, ?, ?)`,
            userId,
            id,
            idx,
            prevJobFav
          );
          execute(
            db,
            `UPDATE gallery_marks
             SET favorite = coalesce(?, favorite),
                 trashed = coalesce(?, trashed),
                 folder = coalesce(?, folder)
             WHERE user_id = ? AND job_id = ? AND idx = ?`,
            op.favorite === undefined ? null : Number(op.favorite),
            op.trashed === undefined ? null : Number(op.trashed),
            op.folder ?? null,
            userId,
            id,
            idx
          );
        }

        for (const jobId of favoriteTouchedJobIds) {
          recomputeJobFavoriteTx(orgId, userId, jobId);
        }

        for (const jobId of touchedJobIds) {
          execute(
            db,
            `DELETE FROM gallery_marks
             WHERE user_id = ? AND job_id = ?
               AND favorite = 0 AND trashed = 0 AND folder = ''
               AND COALESCE((SELECT is_favorite FROM jobs WHERE id = gallery_marks.job_id), 0) = 0`,
            userId,
            jobId
          );
        }
      });
      res.json({ ok: true });
    })
  );

  router.post(
    '/purge',
    asyncHandler((req, res) => {
      const { userId, orgId } = req.authSession!;
      const parsed = purgeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'INVALID_SELECTION', '请选择 1 至 100 件回收站作品');
      }

      const uniqueKeys = [...new Set(parsed.data.keys)];
      runImmediateTransaction(db, () => {
        const targetMap = new Map<string, Set<number>>();

        for (const key of uniqueKeys) {
          const { id, idx } = owned(orgId, key);
          const mark = queryOne<{ trashed: number }>(
            db,
            'SELECT trashed FROM gallery_marks WHERE user_id = ? AND job_id = ? AND idx = ?',
            userId,
            id,
            idx
          );
          if (!mark || Number(mark.trashed) !== 1) {
            throw new AppError(400, 'NOT_IN_TRASH', '仅支持彻底删除回收站中的作品');
          }
          let set = targetMap.get(id);
          if (!set) {
            set = new Set<number>();
            targetMap.set(id, set);
          }
          set.add(idx);
        }

        const nowIso = new Date().toISOString();
        const affectedProjectIds = new Set<string>();

        for (const [jobId, indices] of targetMap.entries()) {
          const jobRow = queryOne<{
            outputs_json: string;
            poster_url: string | null;
            project_id: string | null;
          }>(
            db,
            'SELECT outputs_json, poster_url, project_id FROM jobs WHERE id = ? AND org_id = ? AND deleted_at IS NULL',
            jobId,
            orgId
          );
          if (!jobRow) {
            throw new AppError(404, 'WORK_MISSING', '作品不存在或已不可用');
          }
          if (jobRow.project_id) {
            affectedProjectIds.add(jobRow.project_id);
          }

          const outputs = parseOutputsArray(jobRow.outputs_json);
          const purgedFilenames = new Set<string>();

          for (const idx of indices) {
            if (idx >= 0 && idx < outputs.length) {
              const slot = outputs[idx];
              if (slot && typeof slot.filename === 'string' && slot.filename.trim()) {
                purgedFilenames.add(slot.filename.trim());
              }
              outputs[idx] = { ...(slot ?? {}), filename: null, deleted: true };
            }

            execute(db, 'DELETE FROM gallery_marks WHERE job_id = ? AND idx = ?', jobId, idx);

            const clipsForIdx = queryAll<{ project_id: string }>(
              db,
              'SELECT DISTINCT project_id FROM flow_scene_clips WHERE org_id = ? AND job_id = ? AND output_index = ?',
              orgId,
              jobId,
              idx
            );
            for (const c of clipsForIdx) {
              if (c.project_id) affectedProjectIds.add(c.project_id);
            }
            execute(
              db,
              'DELETE FROM flow_scene_clips WHERE org_id = ? AND job_id = ? AND output_index = ?',
              orgId,
              jobId,
              idx
            );
          }

          const remainingLive = getLiveOutputEntries(outputs);
          const serializedOutputs = JSON.stringify(outputs);
          const escapedJobId = escapeLike(jobId);

          if (remainingLive.length === 0) {
            execute(
              db,
              `UPDATE jobs
               SET outputs_json = ?, deleted_at = ?, is_favorite = 0
               WHERE id = ? AND org_id = ?`,
              serializedOutputs,
              nowIso,
              jobId,
              orgId
            );
            execute(db, 'DELETE FROM gallery_marks WHERE job_id = ?', jobId);

            const remainingClips = queryAll<{ project_id: string }>(
              db,
              'SELECT DISTINCT project_id FROM flow_scene_clips WHERE org_id = ? AND job_id = ?',
              orgId,
              jobId
            );
            for (const c of remainingClips) {
              if (c.project_id) affectedProjectIds.add(c.project_id);
            }
            execute(
              db,
              'DELETE FROM flow_scene_clips WHERE org_id = ? AND job_id = ?',
              orgId,
              jobId
            );
            execute(
              db,
              `UPDATE flow_projects
               SET cover_url = NULL, updated_at = ?
               WHERE org_id = ?
                 AND (cover_url LIKE ? ESCAPE '\\' OR cover_url LIKE ? ESCAPE '\\')`,
              nowIso,
              orgId,
              `${escapedJobId}/%`,
              `%/${escapedJobId}/%`
            );
          } else {
            const remainingFilenames = new Set(remainingLive.map((r) => r.filename));
            let nextPosterUrl = jobRow.poster_url;
            if (nextPosterUrl) {
              const trimmedPoster = nextPosterUrl.trim();
              for (const fn of purgedFilenames) {
                if (remainingFilenames.has(fn)) continue;
                if (
                  trimmedPoster === fn ||
                  trimmedPoster === `${jobId}/${fn}` ||
                  trimmedPoster.includes(`/${jobId}/${fn}`)
                ) {
                  nextPosterUrl = remainingLive[0]?.filename ?? null;
                  break;
                }
              }
            }

            execute(
              db,
              'UPDATE jobs SET outputs_json = ?, poster_url = ? WHERE id = ? AND org_id = ?',
              serializedOutputs,
              nextPosterUrl,
              jobId,
              orgId
            );
            recomputeJobFavoriteTx(orgId, userId, jobId);

            for (const fn of purgedFilenames) {
              if (remainingFilenames.has(fn)) continue;
              const escapedFn = escapeLike(fn);
              execute(
                db,
                `UPDATE flow_projects
                 SET cover_url = NULL, updated_at = ?
                 WHERE org_id = ?
                   AND (
                     cover_url = ?
                     OR cover_url LIKE ? ESCAPE '\\'
                     OR cover_url LIKE ? ESCAPE '\\'
                   )`,
                nowIso,
                orgId,
                `${jobId}/${fn}`,
                `%/${escapedJobId}/${escapedFn}`,
                `%/${escapedJobId}/${escapedFn}?%`
              );
            }
          }
        }

        if (affectedProjectIds.size > 0) {
          reindexProjectClipsTx(orgId, affectedProjectIds);
          for (const projectId of affectedProjectIds) {
            execute(
              db,
              'UPDATE flow_projects SET updated_at = ? WHERE id = ? AND org_id = ?',
              nowIso,
              projectId,
              orgId
            );
          }
        }
      });

      res.json({ ok: true, purged: uniqueKeys.length });
    })
  );

  router.get(
    '/download',
    asyncHandler(async (req, res) => {
      const parsed = keysSchema.safeParse(String(req.query.keys ?? '').split(','));
      if (!parsed.success) {
        throw new AppError(400, 'INVALID_SELECTION', '请选择 1 至 100 件作品');
      }

      const verifiedFiles: Array<{ filename: string; safePath: string; mtime: Date }> = [];
      let totalBytes = 0;
      for (const key of new Set(parsed.data)) {
        const file = owned(req.authSession!.orgId, key);
        const safe = resolveSafeMediaPath(config.mediaDir, file.id, file.filename);
        if (!safe) {
          throw new AppError(409, 'MISSING_OUTPUT', '部分原图无法读取');
        }
        const stat = await fs.promises.stat(safe).catch(() => null);
        if (!stat || !stat.isFile() || stat.size <= 0) {
          throw new AppError(409, 'MISSING_OUTPUT', '部分原图无法读取');
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_ZIP_BYTES) {
          throw new AppError(413, 'ZIP_TOO_LARGE', '所选作品总体积超过 256MB，请分批打包下载');
        }
        verifiedFiles.push({ filename: file.filename, safePath: safe, mtime: stat.mtime });
      }

      const zipEntries: ZipFileEntry[] = [];
      for (const item of verifiedFiles) {
        const data = await fs.promises.readFile(item.safePath);
        zipEntries.push({
          name: String(zipEntries.length + 1).padStart(3, '0') + path.extname(item.filename),
          data,
          mtime: item.mtime,
        });
      }

      const zipBuf = buildZipBuffer(zipEntries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="prismforge-works.zip"');
      res.setHeader('Content-Length', String(zipBuf.length));
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(zipBuf);
    })
  );

  router.get(
    '/',
    asyncHandler((req, res) => {
      const { userId, orgId } = req.authSession!;
      const { q, folder, view, source, from, to } = req.query;
      const args: Array<string | number> = [userId, orgId, orgId, view === 'trash' ? 1 : 0];
      const filters = [
        'j.org_id = ?',
        "j.status = 'succeeded'",
        'j.deleted_at IS NULL',
        "json_extract(o.value, '$.filename') IS NOT NULL",
        'coalesce(m.trashed, 0) = ?',
      ];

      if (view === 'favorites') {
        filters.push(`(${EFFECTIVE_FAVORITE_SQL}) = 1`);
      }
      if (view === 'image' || view === 'video') {
        filters.push('j.unit_type = ?');
        args.push(view);
      }
      if (source === 'batch') {
        filters.push('bi.batch_id IS NOT NULL');
      } else if (source === 'flow') {
        filters.push('bi.batch_id IS NULL');
      }
      if (typeof folder === 'string' && folder) {
        filters.push('m.folder = ?');
        args.push(folder);
      }
      const hasQuery = typeof q === 'string' && q.trim().length > 0;
      if (hasQuery) {
        filters.push(
          "instr(lower(j.prompt || ' ' || j.model_name || ' ' || j.id || ' ' || coalesce(b.title, '') || ' ' || coalesce(fp.title, '')), lower(?)) > 0"
        );
        args.push(q.trim().slice(0, 200));
      }
      if (typeof from === 'string' && Number.isFinite(Date.parse(from))) {
        filters.push('j.created_at >= ?');
        args.push(new Date(from).toISOString());
      }
      if (typeof to === 'string' && Number.isFinite(Date.parse(to))) {
        filters.push('j.created_at < ?');
        args.push(new Date(to).toISOString());
      }

      const offset = Math.max(0, Math.min(1e7, Math.floor(Number(req.query.offset) || 0)));
      const rows = queryAll<GalleryItemRow>(
        db,
        `SELECT j.id,
                o.key AS idx,
                json_extract(o.value, '$.filename') AS filename,
                json_extract(o.value, '$.width') AS width,
                json_extract(o.value, '$.height') AS height,
                json_extract(o.value, '$.duration_seconds') AS duration_seconds,
                substr(j.prompt, 1, 200) AS prompt,
                substr(j.prompt, 1, 2000) AS full_prompt,
                j.unit_type,
                j.created_at,
                j.model_id,
                j.model_name,
                j.resolution,
                j.actual_quantity,
                j.project_id,
                j.poster_url,
                ${EFFECTIVE_FAVORITE_SQL} AS effective_favorite,
                coalesce(m.trashed, 0) AS trashed,
                m.folder,
                bi.batch_id,
                b.title AS batch_title,
                fp.title AS project_title
         FROM jobs j
         JOIN json_each(j.outputs_json) o
         LEFT JOIN gallery_marks m ON m.job_id = j.id AND m.user_id = ? AND m.idx = o.key
         LEFT JOIN (
           SELECT bi2.job_id, MAX(bi2.batch_id) AS batch_id
           FROM batch_items bi2
           JOIN batch_jobs bj2 ON bj2.id = bi2.batch_id
           WHERE bj2.org_id = ? AND bi2.job_id IS NOT NULL
           GROUP BY bi2.job_id
         ) bi ON bi.job_id = j.id
         LEFT JOIN batch_jobs b ON b.id = bi.batch_id AND b.org_id = j.org_id
         LEFT JOIN flow_projects fp ON fp.id = j.project_id AND fp.org_id = j.org_id
         WHERE ${filters.join(' AND ')}
         ORDER BY j.created_at DESC, j.id DESC, o.key ASC
         LIMIT 41 OFFSET ?`,
        ...args,
        offset
      );

      res.json({
        more: rows.length > 40,
        items: rows.slice(0, 40).map((row) => {
          const durationSeconds =
            row.unit_type === 'video'
              ? (parsePositiveNumber(row.duration_seconds) ??
                (Number.isFinite(row.actual_quantity) && row.actual_quantity > 0
                  ? row.actual_quantity
                  : null))
              : null;

          return {
            key: `${row.id}:${row.idx}`,
            jobId: row.id,
            outputIndex: Number(row.idx),
            prompt: row.prompt,
            fullPrompt: row.full_prompt,
            model: row.model_name,
            modelId: row.model_id,
            type: row.unit_type,
            resolution: row.resolution,
            width: parsePositiveInt(row.width),
            height: parsePositiveInt(row.height),
            durationSeconds,
            created: row.created_at,
            folder: row.folder ?? '',
            favorite: Boolean(row.effective_favorite),
            trashed: Boolean(row.trashed),
            sourceKind: row.batch_id ? 'batch' : row.project_id ? 'flow' : 'studio',
            projectId: row.project_id ?? null,
            projectTitle: row.project_title ?? null,
            batchId: row.batch_id ?? null,
            batchTitle: row.batch_title ?? null,
            posterUrl: resolvePosterUrl(config, row.id, row.poster_url),
            ...buildSignedMediaUrls(config, row.id, row.filename, 480),
          };
        }),
      });
    })
  );

  return router;
}

export const galleryRouter = createGalleryRouter;
