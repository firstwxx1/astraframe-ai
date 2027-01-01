import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne } from '../db/connection.js';
import { resolveSafeMediaPath } from '../security/sanitize.js';
import {
  detectFfmpeg,
  shutdownActiveFfmpegProcesses,
  stitchSceneClipsToMp4,
  type FlowExportAspectRatio,
  type FlowExportFps,
  type FlowExportResolution,
  type StitchClipInput,
} from './ffmpegService.js';
import type { StoredOutputItem } from './jobRunner.js';
import { buildZipBuffer, sanitizeZipEntryName, type ZipFileEntry } from './zipBuilder.js';

interface FlowExportRow {
  id: string;
  project_id: string;
  org_id: string;
  user_id: string;
  export_type: string;
  status: string;
  progress: number;
  resolution: string;
  aspect_ratio: string;
  fps: number;
  clip_count: number;
  total_duration_sec: number;
  output_dir: string | null;
  output_filename: string | null;
  file_size_bytes: number;
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
}

interface FlowProjectMetaRow {
  id: string;
  org_id: string;
  title: string;
  description: string;
  aspect_ratio: string;
  created_at: string;
  updated_at: string;
}

interface JoinedClipJobRow {
  clip_id: string;
  project_id: string;
  clip_org_id: string;
  job_id: string;
  output_index: number;
  media_type: string;
  clip_title: string;
  position: number;
  duration_sec: number;
  trim_start_sec: number;
  trim_end_sec: number;
  transition: string;
  notes: string;
  job_org_id: string;
  job_status: string;
  job_unit_type: string;
  model_id: string;
  model_name: string;
  prompt: string;
  negative_prompt: string;
  job_resolution: string;
  job_fps: number | null;
  outputs_json: string;
  params_json: string | null;
  flow_mode: string | null;
}

interface ResolvedExportClip {
  position: number;
  shotNumber: number;
  clipId: string;
  jobId: string;
  title: string;
  mediaType: 'video' | 'image';
  realFilePath: string;
  sourceFilename: string;
  ext: string;
  modelId: string;
  modelName: string;
  flowMode: string;
  jobResolution: string;
  prompt: string;
  negativePrompt: string;
  durationSec: number;
  trimStartSec: number;
  trimEndSec: number;
  effectiveDurationSec: number;
  transition: 'cut' | 'fade';
  notes: string;
  cameraMotion: string;
  shotFraming: string;
  seed: number | null;
}

const STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000; // 1 小时
const SAFE_EXPORT_DIR_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_CLIPS_PER_EXPORT = 30;
const MAX_ZIP_PAYLOAD_BYTES = 512 * 1024 * 1024; // 512MB 内存防溢出保护
const ALLOWED_MEDIA_EXTS = new Set(['.mp4', '.png', '.jpg', '.jpeg', '.webp']);
const VALID_ASPECT_RATIOS = new Set<FlowExportAspectRatio>(['16:9', '9:16', '1:1', '4:3', '3:4']);

const activeExportIds = new Set<string>();
const pendingStartTimers = new Set<ReturnType<typeof setTimeout>>();

function isPathStrictlyInside(rootRealPath: string, candidateRealPath: string): boolean {
  const normRoot = process.platform === 'win32' ? rootRealPath.toLowerCase() : rootRealPath;
  const normCandidate = process.platform === 'win32' ? candidateRealPath.toLowerCase() : candidateRealPath;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate.startsWith(prefix);
}

/**
 * 清理 mediaDir/.tmp 下超过 1 小时的历史临时目录与残余文件，避免服务异常中断留下孤儿临时文件。
 */
export function cleanupStaleFlowTempDirs(mediaDir: string): void {
  if (!mediaDir || typeof mediaDir !== 'string') {
    return;
  }
  const tmpRoot = path.join(path.resolve(mediaDir), '.tmp');
  if (!fs.existsSync(tmpRoot)) {
    return;
  }

  let realTmpRoot: string;
  try {
    realTmpRoot = fs.realpathSync(tmpRoot);
  } catch {
    return;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realTmpRoot, { withFileTypes: true });
  } catch {
    return;
  }

  const cutoffMs = Date.now() - STALE_TEMP_MAX_AGE_MS;
  for (const entry of entries) {
    const entryPath = path.join(realTmpRoot, entry.name);
    try {
      const lstat = fs.lstatSync(entryPath);
      if (lstat.isSymbolicLink()) {
        continue;
      }
      if (lstat.mtimeMs < cutoffMs) {
        const realEntry = fs.realpathSync(entryPath);
        if (isPathStrictlyInside(realTmpRoot, realEntry)) {
          fs.rmSync(realEntry, { recursive: true, force: true });
        }
      }
    } catch {
      // 单条清理失败不影响其他目录与服务启动
    }
  }
}

/**
 * 优雅退出钩子：取消尚未开始的导出调度并立即清理活跃 FFmpeg 子进程。
 */
export function shutdownFlowExporter(): void {
  for (const timer of pendingStartTimers) {
    clearTimeout(timer);
  }
  pendingStartTimers.clear();
  shutdownActiveFfmpegProcesses();
}

function normalizeResolution(raw: string | null | undefined): FlowExportResolution {
  return raw === '720p' ? '720p' : '1080p';
}

function normalizeAspectRatio(
  exportRatio: string | null | undefined,
  projectRatio: string | null | undefined
): FlowExportAspectRatio {
  if (exportRatio && VALID_ASPECT_RATIOS.has(exportRatio as FlowExportAspectRatio)) {
    return exportRatio as FlowExportAspectRatio;
  }
  if (projectRatio && VALID_ASPECT_RATIOS.has(projectRatio as FlowExportAspectRatio)) {
    return projectRatio as FlowExportAspectRatio;
  }
  return '16:9';
}

function normalizeFps(raw: number | null | undefined): FlowExportFps {
  return raw === 30 ? 30 : 24;
}

function safeParseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeParseOutputs(raw: string): StoredOutputItem[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredOutputItem[]) : [];
  } catch {
    return [];
  }
}

function buildClipZipFilename(clip: ResolvedExportClip): string {
  const seq = String(clip.shotNumber).padStart(2, '0');
  const labelSource = (clip.title || clip.prompt || 'clip')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|.,;!?\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 28)
    .trim()
    .replace(/\s+/g, '_');

  const rawName = labelSource ? `${seq}_${labelSource}${clip.ext}` : `${seq}_clip${clip.ext}`;
  return sanitizeZipEntryName(rawName);
}

function escapeMdCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim();
}

function buildStoryboardScriptMarkdown(
  exportRow: FlowExportRow,
  project: FlowProjectMetaRow,
  resolution: FlowExportResolution,
  aspectRatio: FlowExportAspectRatio,
  fps: FlowExportFps,
  totalDurationSec: number,
  clips: Array<ResolvedExportClip & { zipFilename: string }>
): string {
  const lines: string[] = [];
  lines.push(`# ${project.title || '未命名分镜项目'} — 分镜制作脚本`);
  lines.push('');
  if (project.description?.trim()) {
    lines.push(`> ${project.description.trim()}`);
    lines.push('');
  }
  lines.push('## 项目概览');
  lines.push('');
  lines.push(`- **导出编号**：\`${exportRow.id}\``);
  lines.push(`- **画幅与规格**：${resolution} · ${aspectRatio} · ${fps} FPS`);
  lines.push(`- **分镜数量**：${clips.length} 镜`);
  lines.push(`- **预计总时长**：${totalDurationSec.toFixed(2)} 秒`);
  lines.push(`- **导出时间**：${new Date().toISOString()}`);
  lines.push('');
  lines.push('## 分镜总览表');
  lines.push('');
  lines.push('| 镜号 | 标题 | 媒介 | 裁切区间 | 有效时长 | 转场 | 运镜 / 景别 | 归档文件 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |');

  for (const clip of clips) {
    const shotCode = `#${String(clip.shotNumber).padStart(2, '0')}`;
    const title = escapeMdCell(clip.title || `镜头 ${clip.shotNumber}`);
    const mediaLabel = clip.mediaType === 'video' ? '视频' : '图像';
    const trimLabel = `${clip.trimStartSec.toFixed(1)}s - ${clip.trimEndSec.toFixed(1)}s`;
    const durLabel = `${clip.effectiveDurationSec.toFixed(2)}s`;
    const transLabel = clip.transition === 'fade' ? '柔和淡入淡出' : '硬切';
    const cameraParts = [clip.cameraMotion, clip.shotFraming].filter(Boolean).join(' / ') || '默认';
    lines.push(
      `| ${shotCode} | ${title} | ${mediaLabel} | ${trimLabel} | ${durLabel} | ${transLabel} | ${escapeMdCell(cameraParts)} | \`${escapeMdCell(clip.zipFilename)}\` |`
    );
  }

  lines.push('');
  lines.push('## 分镜详细说明');
  lines.push('');

  for (const clip of clips) {
    const shotCode = String(clip.shotNumber).padStart(2, '0');
    lines.push(`### 镜头 ${shotCode} · ${clip.title || `Shot ${shotCode}`}`);
    lines.push('');
    lines.push(`- **文件**：\`${clip.zipFilename}\`（${clip.mediaType === 'video' ? '视频' : '图像'}）`);
    lines.push(`- **生成模型**：${clip.modelName || clip.modelId}（模式：${clip.flowMode}）`);
    lines.push(
      `- **时长与裁切**：入点 ${clip.trimStartSec.toFixed(2)}s → 出点 ${clip.trimEndSec.toFixed(2)}s（有效 ${clip.effectiveDurationSec.toFixed(2)}s，转场：${clip.transition === 'fade' ? 'Fade' : 'Cut'}）`
    );
    if (clip.cameraMotion || clip.shotFraming) {
      lines.push(
        `- **镜头语言**：运镜 ${clip.cameraMotion || '默认'} · 景别 ${clip.shotFraming || '默认'}`
      );
    }
    if (clip.seed !== null) {
      lines.push(`- **固定 Seed**：${clip.seed}`);
    }
    lines.push(`- **提示词**：${clip.prompt || '（无）'}`);
    if (clip.negativePrompt?.trim()) {
      lines.push(`- **负向提示词**：${clip.negativePrompt.trim()}`);
    }
    if (clip.notes?.trim()) {
      lines.push(`- **导演备注**：${clip.notes.trim()}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function sanitizeExportErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '导出任务失败');
  // 移除本地绝对路径片段，避免向前端暴露内部目录结构
  const cleaned = raw
    .replace(/[A-Za-z]:\\[^\s'"`]+/g, '[path]')
    .replace(/\/(?:var|opt|srv|home|root|etc|tmp|Users)[^\s'"`]*/g, '[path]')
    .replace(/^FFMPEG_UNAVAILABLE:\s*/i, '')
    .trim();
  return (cleaned || '导出任务执行失败，请稍后重试').slice(0, 400);
}

function safeUpdateProgress(db: DatabaseSync, exportId: string, progress: number): void {
  const clamped = Math.max(0, Math.min(99, Math.round(progress)));
  try {
    execute(
      db,
      `UPDATE flow_exports
       SET progress = ?
       WHERE id = ? AND status IN ('queued', 'processing')`,
      clamped,
      exportId
    );
  } catch {
    // 数据库可能已在关闭过程中断开
  }
}

function safeMarkExportFailed(db: DatabaseSync, exportId: string, message: string): void {
  try {
    execute(
      db,
      `UPDATE flow_exports
       SET status = 'failed',
           error_message = ?,
           completed_at = ?
       WHERE id = ?`,
      message.slice(0, 400),
      new Date().toISOString(),
      exportId
    );
  } catch {
    // 数据库可能已在关闭过程中断开
  }
}

async function resolveAndVerifyProjectClips(
  db: DatabaseSync,
  config: AppConfig,
  exportRow: FlowExportRow
): Promise<ResolvedExportClip[]> {
  if (!fs.existsSync(config.mediaDir)) {
    throw new Error('媒体存储目录不存在，无法读取分镜文件');
  }
  const realMediaDir = await fs.promises.realpath(config.mediaDir);

  const rows = queryAll<JoinedClipJobRow>(
    db,
    `SELECT
       c.id AS clip_id,
       c.project_id,
       c.org_id AS clip_org_id,
       c.job_id,
       c.output_index,
       c.media_type,
       c.title AS clip_title,
       c.position,
       c.duration_sec,
       c.trim_start_sec,
       c.trim_end_sec,
       c.transition,
       c.notes,
       j.org_id AS job_org_id,
       j.status AS job_status,
       j.unit_type AS job_unit_type,
       j.model_id,
       j.model_name,
       j.prompt,
       j.negative_prompt,
       j.resolution AS job_resolution,
       j.fps AS job_fps,
       j.outputs_json,
       j.params_json,
       j.flow_mode
     FROM flow_scene_clips c
     INNER JOIN jobs j ON j.id = c.job_id
     WHERE c.project_id = ? AND c.org_id = ?
     ORDER BY c.position ASC, c.created_at ASC`,
    exportRow.project_id,
    exportRow.org_id
  );

  if (rows.length === 0) {
    throw new Error('分镜时间轴为空，请先添加至少 1 个已完成的镜头再导出');
  }
  if (rows.length > MAX_CLIPS_PER_EXPORT) {
    throw new Error(`单次导出最多支持 ${MAX_CLIPS_PER_EXPORT} 个分镜片段，请精简后再试`);
  }

  const resolved: ResolvedExportClip[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];

    // 严格多租户归属一致性校验
    if (row.clip_org_id !== exportRow.org_id || row.job_org_id !== exportRow.org_id) {
      throw new Error('检测到越权分镜引用，导出请求已被安全拦截');
    }

    if (row.job_status !== 'succeeded') {
      throw new Error(`第 ${i + 1} 个分镜尚未生成完成，请等待全部镜头就绪后再导出`);
    }

    const outputs = safeParseOutputs(row.outputs_json);
    const matchedOutput =
      outputs.find((item) => item.index === row.output_index) ??
      outputs[row.output_index] ??
      outputs[0];

    if (!matchedOutput || typeof matchedOutput.filename !== 'string') {
      throw new Error(`第 ${i + 1} 个分镜缺少可导出的媒体成品记录`);
    }

    const safePath = resolveSafeMediaPath(config.mediaDir, row.job_id, matchedOutput.filename);
    if (!safePath) {
      throw new Error(`第 ${i + 1} 个分镜媒体路径未通过安全校验`);
    }

    const ext = path.extname(matchedOutput.filename).toLowerCase();
    if (!ALLOWED_MEDIA_EXTS.has(ext)) {
      throw new Error(`第 ${i + 1} 个分镜包含不支持导出的文件格式`);
    }

    let realFilePath: string;
    try {
      realFilePath = await fs.promises.realpath(safePath);
    } catch {
      throw new Error(`第 ${i + 1} 个分镜源文件在磁盘上不存在`);
    }

    if (!isPathStrictlyInside(realMediaDir, realFilePath)) {
      throw new Error(`第 ${i + 1} 个分镜文件路径越界，已被安全拦截`);
    }

    const fileStat = await fs.promises.stat(realFilePath).catch(() => null);
    if (!fileStat || !fileStat.isFile() || fileStat.size <= 0) {
      throw new Error(`第 ${i + 1} 个分镜源文件已损坏或为空`);
    }

    const inferredType: 'video' | 'image' =
      ext === '.mp4' || matchedOutput.type === 'video' ? 'video' : 'image';

    const rawDuration =
      Number.isFinite(row.duration_sec) && row.duration_sec > 0
        ? row.duration_sec
        : typeof matchedOutput.duration_seconds === 'number' && matchedOutput.duration_seconds > 0
          ? matchedOutput.duration_seconds
          : 5;

    const trimStartSec =
      Number.isFinite(row.trim_start_sec) && row.trim_start_sec >= 0
        ? Math.min(row.trim_start_sec, Math.max(0, rawDuration - 0.1))
        : 0;

    const trimEndSec =
      Number.isFinite(row.trim_end_sec) && row.trim_end_sec > trimStartSec
        ? Math.min(row.trim_end_sec, rawDuration)
        : rawDuration;

    const effectiveDurationSec = Number(Math.max(0.1, trimEndSec - trimStartSec).toFixed(3));
    const paramsObj = safeParseJsonObject(row.params_json);

    resolved.push({
      position: row.position,
      shotNumber: i + 1,
      clipId: row.clip_id,
      jobId: row.job_id,
      title: row.clip_title || `镜头 ${String(i + 1).padStart(2, '0')}`,
      mediaType: inferredType,
      realFilePath,
      sourceFilename: matchedOutput.filename,
      ext,
      modelId: row.model_id,
      modelName: row.model_name,
      flowMode: row.flow_mode || 'standard',
      jobResolution: row.job_resolution,
      prompt: row.prompt,
      negativePrompt: row.negative_prompt || '',
      durationSec: Number(rawDuration.toFixed(3)),
      trimStartSec: Number(trimStartSec.toFixed(3)),
      trimEndSec: Number(trimEndSec.toFixed(3)),
      effectiveDurationSec,
      transition: row.transition === 'fade' ? 'fade' : 'cut',
      notes: row.notes || '',
      cameraMotion: typeof paramsObj.camera_motion === 'string' ? paramsObj.camera_motion : '',
      shotFraming: typeof paramsObj.shot_framing === 'string' ? paramsObj.shot_framing : '',
      seed: typeof paramsObj.seed === 'number' && Number.isFinite(paramsObj.seed) ? paramsObj.seed : null,
    });
  }

  return resolved;
}

async function writeZipPackAtomically(
  mediaDir: string,
  exportId: string,
  zipBuffer: Buffer
): Promise<{ outputDir: string; outputFilename: string; sizeBytes: number }> {
  const resolvedMediaDir = path.resolve(mediaDir);
  const outputDir = exportId;
  const outputFilename = 'storyboard_pack.zip';
  const destDir = path.join(resolvedMediaDir, outputDir);
  const destPath = path.join(destDir, outputFilename);

  if (!isPathStrictlyInside(resolvedMediaDir, destPath)) {
    throw new Error('导出目标路径未通过目录边界校验');
  }

  const tmpDir = path.join(resolvedMediaDir, '.tmp', `zip_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`);
  const tmpZipPath = path.join(tmpDir, outputFilename);

  await fs.promises.mkdir(tmpDir, { recursive: true });
  try {
    await fs.promises.writeFile(tmpZipPath, zipBuffer);
    await fs.promises.mkdir(destDir, { recursive: true });
    await fs.promises.rename(tmpZipPath, destPath);
    const st = await fs.promises.stat(destPath);
    return {
      outputDir,
      outputFilename,
      sizeBytes: st.size,
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runFlowExportAsync(db: DatabaseSync, config: AppConfig, exportId: string): Promise<void> {
  try {
    let exportRow: FlowExportRow | undefined;
    try {
      exportRow = queryOne<FlowExportRow>(
        db,
        `SELECT id, project_id, org_id, user_id, export_type, status, progress,
                resolution, aspect_ratio, fps, clip_count, total_duration_sec,
                output_dir, output_filename, file_size_bytes, error_message,
                created_at, completed_at
         FROM flow_exports
         WHERE id = ?`,
        exportId
      );
    } catch {
      return;
    }

    if (!exportRow || exportRow.status === 'succeeded' || exportRow.status === 'failed') {
      return;
    }

    if (!SAFE_EXPORT_DIR_RE.test(exportRow.id)) {
      safeMarkExportFailed(db, exportId, '导出任务标识不合法');
      return;
    }

    try {
      execute(
        db,
        `UPDATE flow_exports
         SET status = 'processing', progress = 5, error_message = NULL
         WHERE id = ?`,
        exportId
      );
    } catch {
      return;
    }

    const project = queryOne<FlowProjectMetaRow>(
      db,
      `SELECT id, org_id, title, description, aspect_ratio, created_at, updated_at
       FROM flow_projects
       WHERE id = ? AND org_id = ?`,
      exportRow.project_id,
      exportRow.org_id
    );
    if (!project) {
      safeMarkExportFailed(db, exportId, '所属创作项目不存在或无权访问');
      return;
    }

    const clips = await resolveAndVerifyProjectClips(db, config, exportRow);
    const totalPlannedSec = Number(
      clips.reduce((sum, clip) => sum + clip.effectiveDurationSec, 0).toFixed(3)
    );
    const resolution = normalizeResolution(exportRow.resolution);
    const aspectRatio = normalizeAspectRatio(exportRow.aspect_ratio, project.aspect_ratio);
    const fps = normalizeFps(exportRow.fps);

    try {
      execute(
        db,
        `UPDATE flow_exports
         SET clip_count = ?, total_duration_sec = ?, progress = 10
         WHERE id = ?`,
        clips.length,
        totalPlannedSec,
        exportId
      );
    } catch {
      return;
    }

    if (exportRow.export_type === 'mp4') {
      const ff = await detectFfmpeg();
      if (!ff.available) {
        safeMarkExportFailed(
          db,
          exportId,
          '当前服务器未安装 FFmpeg 转码组件，无法直接拼接导出 MP4 成片；请改用「全套分镜资产与脚本包 (.zip)」导出，或在服务器安装 FFmpeg 后重试。'
        );
        return;
      }

      const outputDir = exportRow.id;
      const outputFilename = 'scene_export.mp4';
      const resolvedMediaDir = path.resolve(config.mediaDir);
      const outputMp4Path = path.join(resolvedMediaDir, outputDir, outputFilename);
      if (!isPathStrictlyInside(resolvedMediaDir, outputMp4Path)) {
        safeMarkExportFailed(db, exportId, '导出目标路径未通过安全边界校验');
        return;
      }

      const stitchInputs: StitchClipInput[] = clips.map((clip) => ({
        filePath: clip.realFilePath,
        mediaType: clip.mediaType,
        trimStartSec: clip.trimStartSec,
        trimEndSec: clip.trimEndSec,
        durationSec: clip.durationSec,
      }));

      let lastReportedPct = 10;
      let lastReportAt = Date.now();

      const stitchResult = await stitchSceneClipsToMp4({
        clips: stitchInputs,
        outputMp4Path,
        mediaDir: resolvedMediaDir,
        resolution,
        aspectRatio,
        fps,
        onProgress: (pct) => {
          const mapped = Math.max(10, Math.min(98, Math.round(10 + pct * 0.88)));
          const nowMs = Date.now();
          if (mapped >= lastReportedPct + 2 || nowMs - lastReportAt >= 400) {
            lastReportedPct = mapped;
            lastReportAt = nowMs;
            safeUpdateProgress(db, exportId, mapped);
          }
        },
      });

      const completedAt = new Date().toISOString();
      try {
        execute(
          db,
          `UPDATE flow_exports
           SET status = 'succeeded',
               progress = 100,
               clip_count = ?,
               total_duration_sec = ?,
               output_dir = ?,
               output_filename = ?,
               file_size_bytes = ?,
               error_message = NULL,
               completed_at = ?
           WHERE id = ?`,
          clips.length,
          Number(stitchResult.totalDurationSec.toFixed(3)),
          outputDir,
          outputFilename,
          stitchResult.sizeBytes,
          completedAt,
          exportId
        );
      } catch {
        // 数据库已关闭时忽略
      }
      return;
    }

    if (exportRow.export_type === 'zip') {
      const zipEntries: ZipFileEntry[] = [];
      const annotatedClips: Array<ResolvedExportClip & { zipFilename: string }> = [];
      let totalPayloadBytes = 0;

      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i];
        const zipFilename = buildClipZipFilename(clip);
        const fileData = await fs.promises.readFile(clip.realFilePath);
        totalPayloadBytes += fileData.length;
        if (totalPayloadBytes > MAX_ZIP_PAYLOAD_BYTES) {
          throw new Error('分镜媒体总大小超过 512MB 单包上限，请分批导出');
        }

        zipEntries.push({
          name: zipFilename,
          data: fileData,
        });
        annotatedClips.push({ ...clip, zipFilename });

        const pct = 15 + Math.round(((i + 1) / clips.length) * 60);
        safeUpdateProgress(db, exportId, pct);
      }

      const storyboardPayload = {
        schema_version: '1.0',
        exported_at: new Date().toISOString(),
        export_id: exportRow.id,
        project: {
          id: project.id,
          title: project.title,
          description: project.description,
          aspect_ratio: aspectRatio,
          resolution,
          fps,
        },
        summary: {
          clip_count: annotatedClips.length,
          total_duration_sec: totalPlannedSec,
        },
        clips: annotatedClips.map((clip) => ({
          position: clip.position,
          shot_number: clip.shotNumber,
          clip_id: clip.clipId,
          job_id: clip.jobId,
          title: clip.title,
          filename: clip.zipFilename,
          media_type: clip.mediaType,
          model_id: clip.modelId,
          model_name: clip.modelName,
          flow_mode: clip.flowMode,
          resolution: clip.jobResolution,
          duration_sec: clip.durationSec,
          trim_start_sec: clip.trimStartSec,
          trim_end_sec: clip.trimEndSec,
          effective_duration_sec: clip.effectiveDurationSec,
          transition: clip.transition,
          camera_motion: clip.cameraMotion || null,
          shot_framing: clip.shotFraming || null,
          seed: clip.seed,
          prompt: clip.prompt,
          negative_prompt: clip.negativePrompt,
          notes: clip.notes,
        })),
      };

      const storyboardJsonBuf = Buffer.from(JSON.stringify(storyboardPayload, null, 2) + '\n', 'utf8');
      const scriptMdBuf = Buffer.from(
        buildStoryboardScriptMarkdown(
          exportRow,
          project,
          resolution,
          aspectRatio,
          fps,
          totalPlannedSec,
          annotatedClips
        ),
        'utf8'
      );

      zipEntries.push({ name: 'storyboard.json', data: storyboardJsonBuf });
      zipEntries.push({ name: 'script.md', data: scriptMdBuf });

      safeUpdateProgress(db, exportId, 82);
      const zipBuffer = buildZipBuffer(zipEntries);
      safeUpdateProgress(db, exportId, 92);

      const written = await writeZipPackAtomically(config.mediaDir, exportRow.id, zipBuffer);
      const completedAt = new Date().toISOString();

      try {
        execute(
          db,
          `UPDATE flow_exports
           SET status = 'succeeded',
               progress = 100,
               clip_count = ?,
               total_duration_sec = ?,
               output_dir = ?,
               output_filename = ?,
               file_size_bytes = ?,
               error_message = NULL,
               completed_at = ?
           WHERE id = ?`,
          annotatedClips.length,
          totalPlannedSec,
          written.outputDir,
          written.outputFilename,
          written.sizeBytes,
          completedAt,
          exportId
        );
      } catch {
        // 数据库已关闭时忽略
      }
      return;
    }

    safeMarkExportFailed(db, exportId, '不支持的导出格式，仅支持 mp4 或 zip');
  } catch (err) {
    safeMarkExportFailed(db, exportId, sanitizeExportErrorMessage(err));
  } finally {
    activeExportIds.delete(exportId);
  }
}

/**
 * 异步在后台启动一条 flow_exports 导出任务（支持 mp4 无损拼接与零依赖 zip 分镜包）。
 */
export function startFlowExportJob(db: DatabaseSync, config: AppConfig, exportId: string): void {
  if (!exportId || activeExportIds.has(exportId)) {
    return;
  }
  activeExportIds.add(exportId);

  const timer = setTimeout(() => {
    pendingStartTimers.delete(timer);
    void runFlowExportAsync(db, config, exportId);
  }, 0);
  timer.unref();
  pendingStartTimers.add(timer);
}
