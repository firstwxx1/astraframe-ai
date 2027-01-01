import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type FlowExportResolution = '720p' | '1080p';
export type FlowExportAspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
export type FlowExportFps = 24 | 30;

export interface FfmpegDetectionResult {
  available: boolean;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  version: string | null;
}

export interface ExtractedFrameResult {
  width: number;
  height: number;
  sizeBytes: number;
}

export interface StitchClipInput {
  filePath: string;
  mediaType: 'video' | 'image';
  trimStartSec: number;
  trimEndSec: number;
  durationSec: number;
}

export interface StitchSceneClipsOptions {
  clips: StitchClipInput[];
  outputMp4Path: string;
  mediaDir: string;
  resolution: FlowExportResolution;
  aspectRatio: FlowExportAspectRatio;
  fps: FlowExportFps;
  onProgress?: (pct: number) => void;
}

export interface StitchSceneClipsResult {
  sizeBytes: number;
  totalDurationSec: number;
}

export interface MediaStreamProbeResult {
  durationSec: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
  width: number | null;
  height: number | null;
}

const MAX_STDERR_BYTES = 64 * 1024;
const MAX_STDOUT_BYTES = 64 * 1024;
const DETECT_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 15_000;
const EXTRACT_TIMEOUT_MS = 30_000;
const STITCH_TIMEOUT_MS = 210_000;
const KILL_ESCALATION_MS = 3_000;
const MAX_CLIPS_PER_EXPORT = 30;
const MAX_SHARP_PIXELS = 40_000_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else if (this.active > 0) {
      this.active -= 1;
    }
  }
}

// 进程级并发信号量：抽帧并发上限 3，拼接转码并发上限 2
const extractSemaphore = new AsyncSemaphore(3);
const stitchSemaphore = new AsyncSemaphore(2);

// 活跃子进程追踪集合：服务退出时立即清理以兼容 systemd TimeoutStopSec=20
const activeProcesses = new Set<ChildProcess>();
const activeKillTimers = new Set<ReturnType<typeof setTimeout>>();

let cachedDetectKey: string | null = null;
let cachedDetectResult: FfmpegDetectionResult | null = null;
let pendingDetectPromise: Promise<FfmpegDetectionResult> | null = null;

interface SharpPipeline {
  png: () => {
    toBuffer: (opts: { resolveWithObject: true }) => Promise<{
      data: Buffer;
      info: { width: number; height: number; size: number };
    }>;
  };
}

type SharpLoaderFn = (input: Buffer, options?: { limitInputPixels?: number }) => SharpPipeline;
let sharpModulePromise: Promise<SharpLoaderFn | null> | null = null;

async function loadSharp(): Promise<SharpLoaderFn | null> {
  if (!sharpModulePromise) {
    sharpModulePromise = import('sharp')
      .then((mod) => {
        const candidate =
          (mod as unknown as { default?: SharpLoaderFn }).default ?? (mod as unknown as SharpLoaderFn);
        return typeof candidate === 'function' ? candidate : null;
      })
      .catch(() => null);
  }
  return sharpModulePromise;
}

function assertSafeExecutablePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new Error('可执行文件路径包含非法控制字符');
  }
  return trimmed;
}

function assertSafeMediaFilePath(filePath: string, label: string): string {
  if (!filePath || typeof filePath !== 'string' || /[\0\r\n]/.test(filePath)) {
    throw new Error(`${label}路径非法`);
  }
  const resolved = path.resolve(filePath);
  if (resolved.startsWith('-')) {
    throw new Error(`${label}路径格式不安全`);
  }
  return resolved;
}

function scheduleForceKill(child: ChildProcess): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    activeKillTimers.delete(timer);
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // process already exited
      }
    }
  }, KILL_ESCALATION_MS);
  timer.unref();
  activeKillTimers.add(timer);
  return timer;
}

function terminateChildProcess(child: ChildProcess): ReturnType<typeof setTimeout> | null {
  if (child.exitCode !== null) {
    return null;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore if already gone
  }
  return scheduleForceKill(child);
}

/**
 * 优雅退出钩子：向所有活跃 FFmpeg/FFprobe 子进程发送 SIGTERM，并在 3 秒后强制 SIGKILL，
 * 保障兼容 systemd TimeoutStopSec=20。
 */
export function shutdownActiveFfmpegProcesses(): void {
  for (const child of Array.from(activeProcesses)) {
    terminateChildProcess(child);
  }
}

interface SpawnCommandOptions {
  binary: string;
  args: string[];
  timeoutMs: number;
  onStderrChunk?: (text: string) => void;
}

interface SpawnCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnErrorCode: string | null;
}

function appendCappedChunks(
  chunks: Buffer[],
  currentBytes: number,
  incoming: Buffer,
  maxBytes: number
): number {
  if (currentBytes >= maxBytes || incoming.length === 0) {
    return currentBytes;
  }
  const remaining = maxBytes - currentBytes;
  if (incoming.length <= remaining) {
    chunks.push(incoming);
    return currentBytes + incoming.length;
  }
  chunks.push(incoming.subarray(0, remaining));
  return maxBytes;
}

function runSpawnedBinary(opts: SpawnCommandOptions): Promise<SpawnCommandResult> {
  const binary = assertSafeExecutablePath(opts.binary);
  const timeoutMs = Math.max(500, Math.floor(opts.timeoutMs));

  return new Promise<SpawnCommandResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let spawnErrorCode: string | null = null;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    let child: ChildProcess;
    try {
      child = spawn(binary, opts.args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? 'SPAWN_ERROR';
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        spawnErrorCode: code,
      });
      return;
    }

    activeProcesses.add(child);

    const clearTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        activeKillTimers.delete(killTimer);
        killTimer = null;
      }
    };

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      activeProcesses.delete(child);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        spawnErrorCode,
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTimer = terminateChildProcess(child);
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes = appendCappedChunks(stdoutChunks, stdoutBytes, buf, MAX_STDOUT_BYTES);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (opts.onStderrChunk) {
        try {
          opts.onStderrChunk(buf.toString('utf8'));
        } catch {
          // ignore callback errors
        }
      }
      // 跳过纯进度状态刷屏行以免挤占 64KB 报错缓冲上限
      const preview = buf.toString('utf8');
      const isStatsOnly = /^\s*(frame=|size=).*\btime=\d+:\d+:\d+/i.test(preview) && !/error|invalid|failed/i.test(preview);
      if (!isStatsOnly) {
        stderrBytes = appendCappedChunks(stderrChunks, stderrBytes, buf, MAX_STDERR_BYTES);
      }
    });

    child.once('error', (err: NodeJS.ErrnoException) => {
      spawnErrorCode = err.code ?? 'SPAWN_ERROR';
      const msgBuf = Buffer.from(err.message || spawnErrorCode, 'utf8');
      stderrBytes = appendCappedChunks(stderrChunks, stderrBytes, msgBuf, MAX_STDERR_BYTES);
      finalize(null, null);
    });

    child.once('close', (code, signal) => {
      finalize(code, signal);
    });
  });
}

function resolveCandidatePaths(): { ffmpegCandidate: string; ffprobeCandidates: string[]; envKey: string } {
  const envFfmpeg = process.env.FFMPEG_PATH?.trim() || '';
  const envFfprobe = process.env.FFPROBE_PATH?.trim() || '';
  const envKey = `${envFfmpeg}|${envFfprobe}`;

  const ffmpegCandidate = envFfmpeg || 'ffmpeg';
  const ffprobeCandidates: string[] = [];

  if (envFfprobe) {
    ffprobeCandidates.push(envFfprobe);
  } else {
    if (envFfmpeg && (envFfmpeg.includes(path.sep) || envFfmpeg.includes('/'))) {
      const dir = path.dirname(envFfmpeg);
      const ext = path.extname(envFfmpeg);
      ffprobeCandidates.push(path.join(dir, `ffprobe${ext}`));
    }
    ffprobeCandidates.push('ffprobe');
  }

  return { ffmpegCandidate, ffprobeCandidates, envKey };
}

function parseFfmpegVersion(output: string): string | null {
  const firstLine = output.split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return null;
  const match = firstLine.match(/ffmpeg\s+version\s+([^\s]+)/i);
  if (match?.[1]) {
    return match[1].slice(0, 64);
  }
  return firstLine.slice(0, 120);
}

/**
 * 探测本机 FFmpeg / FFprobe 是否可用（带环境变量键值缓存），未安装时不抛异常，返回 available: false。
 */
export async function detectFfmpeg(forceRefresh = false): Promise<FfmpegDetectionResult> {
  const { ffmpegCandidate, ffprobeCandidates, envKey } = resolveCandidatePaths();

  if (!forceRefresh && cachedDetectResult && cachedDetectKey === envKey) {
    return cachedDetectResult;
  }

  if (!forceRefresh && pendingDetectPromise && cachedDetectKey === envKey) {
    return pendingDetectPromise;
  }

  cachedDetectKey = envKey;
  const probeTask = (async (): Promise<FfmpegDetectionResult> => {
    try {
      const ffmpegRes = await runSpawnedBinary({
        binary: ffmpegCandidate,
        args: ['-version'],
        timeoutMs: DETECT_TIMEOUT_MS,
      });

      if (ffmpegRes.spawnErrorCode || ffmpegRes.timedOut || ffmpegRes.exitCode !== 0) {
        const unavailable: FfmpegDetectionResult = {
          available: false,
          ffmpegPath: null,
          ffprobePath: null,
          version: null,
        };
        cachedDetectResult = unavailable;
        return unavailable;
      }

      const version = parseFfmpegVersion(ffmpegRes.stdout || ffmpegRes.stderr);

      let resolvedFfprobe: string | null = null;
      for (const candidate of ffprobeCandidates) {
        const probeRes = await runSpawnedBinary({
          binary: candidate,
          args: ['-version'],
          timeoutMs: DETECT_TIMEOUT_MS,
        });
        if (!probeRes.spawnErrorCode && !probeRes.timedOut && probeRes.exitCode === 0) {
          resolvedFfprobe = candidate;
          break;
        }
      }

      const result: FfmpegDetectionResult = {
        available: true,
        ffmpegPath: ffmpegCandidate,
        ffprobePath: resolvedFfprobe,
        version,
      };
      cachedDetectResult = result;
      return result;
    } catch {
      const unavailable: FfmpegDetectionResult = {
        available: false,
        ffmpegPath: null,
        ffprobePath: null,
        version: null,
      };
      cachedDetectResult = unavailable;
      return unavailable;
    } finally {
      pendingDetectPromise = null;
    }
  })();

  pendingDetectPromise = probeTask;
  return probeTask;
}

/**
 * 探测本地媒体文件的流信息（时长、音视频轨、分辨率），全程使用 spawn + -protocol_whitelist file。
 */
export async function probeMediaStreams(filePath: string): Promise<MediaStreamProbeResult> {
  const empty: MediaStreamProbeResult = {
    durationSec: null,
    hasAudio: false,
    hasVideo: false,
    width: null,
    height: null,
  };

  let resolvedPath: string;
  try {
    resolvedPath = assertSafeMediaFilePath(filePath, '媒体文件');
  } catch {
    return empty;
  }

  const ff = await detectFfmpeg();
  if (!ff.available) {
    return empty;
  }

  if (ff.ffprobePath) {
    const res = await runSpawnedBinary({
      binary: ff.ffprobePath,
      args: [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-show_entries',
        'format=duration:stream=codec_type,duration,width,height',
        '-of',
        'json',
        resolvedPath,
      ],
      timeoutMs: PROBE_TIMEOUT_MS,
    });

    if (!res.spawnErrorCode && !res.timedOut && res.exitCode === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as {
          format?: { duration?: string | number };
          streams?: Array<{
            codec_type?: string;
            duration?: string | number;
            width?: number;
            height?: number;
          }>;
        };

        let durationSec: number | null = null;
        const fmtDur = Number(parsed.format?.duration);
        if (Number.isFinite(fmtDur) && fmtDur > 0) {
          durationSec = fmtDur;
        }

        let hasAudio = false;
        let hasVideo = false;
        let width: number | null = null;
        let height: number | null = null;

        for (const stream of parsed.streams ?? []) {
          if (stream.codec_type === 'audio') {
            hasAudio = true;
          } else if (stream.codec_type === 'video') {
            hasVideo = true;
            if (typeof stream.width === 'number' && stream.width > 0 && width === null) {
              width = stream.width;
            }
            if (typeof stream.height === 'number' && stream.height > 0 && height === null) {
              height = stream.height;
            }
          }
          if (durationSec === null) {
            const sDur = Number(stream.duration);
            if (Number.isFinite(sDur) && sDur > 0) {
              durationSec = sDur;
            }
          }
        }

        return { durationSec, hasAudio, hasVideo, width, height };
      } catch {
        // fall through to ffmpeg stderr probe fallback
      }
    }
  }

  if (ff.ffmpegPath) {
    const res = await runSpawnedBinary({
      binary: ff.ffmpegPath,
      args: ['-nostdin', '-hide_banner', '-protocol_whitelist', 'file', '-i', resolvedPath],
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const combined = `${res.stderr}\n${res.stdout}`;
    const hasAudio = /Stream\s+#\d+:\d+[^\n]*:\s*Audio:/i.test(combined);
    const hasVideo = /Stream\s+#\d+:\d+[^\n]*:\s*Video:/i.test(combined);
    let durationSec: number | null = null;
    const durMatch = combined.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
    if (durMatch) {
      const secs = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
      if (Number.isFinite(secs) && secs > 0) {
        durationSec = secs;
      }
    }
    return { durationSec, hasAudio, hasVideo, width: null, height: null };
  }

  return empty;
}

/**
 * 通过 ffprobe 获取媒体文件时长（秒）；ffprobe 不可用或解析失败时返回 null。
 */
export async function probeMediaDurationSec(filePath: string): Promise<number | null> {
  const probed = await probeMediaStreams(filePath);
  return probed.durationSec;
}

function parsePngDimensionsFallback(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return null;
  }
  const ihdrType = buf.subarray(12, 16).toString('ascii');
  if (ihdrType !== 'IHDR') {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    return null;
  }
  return { width, height };
}

async function moveFileAtomically(srcPath: string, destPath: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fs.promises.rename(srcPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV') {
      const siblingTmp = `${destPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        await fs.promises.copyFile(srcPath, siblingTmp);
        await fs.promises.rename(siblingTmp, destPath);
        await fs.promises.unlink(srcPath).catch(() => {});
        return;
      } catch (copyErr) {
        await fs.promises.unlink(siblingTmp).catch(() => {});
        throw copyErr;
      }
    }
    throw err;
  }
}

async function hasNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.promises.stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function summarizeFfmpegFailure(action: string, res: SpawnCommandResult): string {
  if (res.timedOut) {
    return `${action}超时，任务已安全中止`;
  }
  const firstUsefulLine = res.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('frame='));
  if (firstUsefulLine) {
    return `${action}失败：${firstUsefulLine.slice(0, 240)}`;
  }
  return `${action}失败（退出码 ${res.exitCode ?? 'unknown'}）`;
}

/**
 * 服务端安全抽取视频帧为 PNG：
 * - 并发上限 3，硬超时 30s；
 * - 强制 -protocol_whitelist file 与 -threads 2；
 * - 先落盘到 path.join(mediaDir, '.tmp', id)，经 sharp 校验与尺寸提取后原子 rename 至 outputPngPath。
 */
export async function extractVideoFrameToPng(
  inputVideoPath: string,
  outputPngPath: string,
  timestampSec: number | 'last',
  mediaDir: string
): Promise<ExtractedFrameResult> {
  const resolvedInput = assertSafeMediaFilePath(inputVideoPath, '输入视频');
  const resolvedOutput = assertSafeMediaFilePath(outputPngPath, '输出图片');
  const resolvedMediaDir = assertSafeMediaFilePath(mediaDir, '媒体根目录');

  return extractSemaphore.run(async () => {
    const ff = await detectFfmpeg();
    if (!ff.available || !ff.ffmpegPath) {
      throw new Error('FFMPEG_UNAVAILABLE: 服务器未安装 FFmpeg，无法在服务端抽取视频帧');
    }

    const inputStat = await fs.promises.stat(resolvedInput).catch(() => null);
    if (!inputStat || !inputStat.isFile() || inputStat.size <= 0) {
      throw new Error('输入视频文件不存在或为空');
    }

    const jobId = `frame_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const tmpDir = path.join(resolvedMediaDir, '.tmp', jobId);
    const tmpRawPng = path.join(tmpDir, 'raw_frame.png');
    const tmpCleanPng = path.join(tmpDir, 'clean_frame.png');
    const deadlineMs = Date.now() + EXTRACT_TIMEOUT_MS;

    await fs.promises.mkdir(tmpDir, { recursive: true });

    try {
      const remainingMs = (): number => Math.max(1_000, deadlineMs - Date.now());
      let lastRes: SpawnCommandResult | null = null;

      if (timestampSec === 'last') {
        // 策略 1：优先使用 -sseof -0.15 快速定位末尾帧
        const attempts: string[][] = [
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-sseof',
            '-0.15',
            '-protocol_whitelist',
            'file',
            '-i',
            resolvedInput,
            '-frames:v',
            '1',
            '-threads',
            '2',
            tmpRawPng,
          ],
        ];

        const probedDur = await probeMediaDurationSec(resolvedInput);
        if (probedDur !== null && probedDur > 0.25) {
          const nearEnd = Math.max(0, probedDur - 0.5).toFixed(3);
          attempts.push([
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-ss',
            nearEnd,
            '-protocol_whitelist',
            'file',
            '-i',
            resolvedInput,
            '-frames:v',
            '1',
            '-threads',
            '2',
            tmpRawPng,
          ]);
        } else {
          attempts.push([
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-sseof',
            '-1.0',
            '-protocol_whitelist',
            'file',
            '-i',
            resolvedInput,
            '-frames:v',
            '1',
            '-threads',
            '2',
            tmpRawPng,
          ]);
        }

        // 最终兜底：极短或极低帧率视频取首帧
        attempts.push([
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-ss',
          '0',
          '-protocol_whitelist',
          'file',
          '-i',
          resolvedInput,
          '-frames:v',
          '1',
          '-threads',
          '2',
          tmpRawPng,
        ]);

        for (const args of attempts) {
          if (Date.now() >= deadlineMs) {
            throw new Error('视频抽帧超时，任务已安全中止');
          }
          await fs.promises.unlink(tmpRawPng).catch(() => {});
          lastRes = await runSpawnedBinary({
            binary: ff.ffmpegPath,
            args,
            timeoutMs: remainingMs(),
          });
          if (lastRes.timedOut) {
            throw new Error(summarizeFfmpegFailure('视频抽帧', lastRes));
          }
          if (lastRes.exitCode === 0 && (await hasNonEmptyFile(tmpRawPng))) {
            break;
          }
        }
      } else {
        let targetSec = Number.isFinite(timestampSec) ? Math.max(0, timestampSec) : 0;
        const probedDur = await probeMediaDurationSec(resolvedInput);
        if (probedDur !== null && probedDur > 0 && targetSec >= probedDur) {
          targetSec = Math.max(0, probedDur - 0.1);
        }

        const attempts: string[][] = [
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-ss',
            targetSec.toFixed(3),
            '-protocol_whitelist',
            'file',
            '-i',
            resolvedInput,
            '-frames:v',
            '1',
            '-threads',
            '2',
            tmpRawPng,
          ],
        ];
        if (targetSec > 0) {
          attempts.push([
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-ss',
            '0',
            '-protocol_whitelist',
            'file',
            '-i',
            resolvedInput,
            '-frames:v',
            '1',
            '-threads',
            '2',
            tmpRawPng,
          ]);
        }

        for (const args of attempts) {
          if (Date.now() >= deadlineMs) {
            throw new Error('视频抽帧超时，任务已安全中止');
          }
          await fs.promises.unlink(tmpRawPng).catch(() => {});
          lastRes = await runSpawnedBinary({
            binary: ff.ffmpegPath,
            args,
            timeoutMs: remainingMs(),
          });
          if (lastRes.timedOut) {
            throw new Error(summarizeFfmpegFailure('视频抽帧', lastRes));
          }
          if (lastRes.exitCode === 0 && (await hasNonEmptyFile(tmpRawPng))) {
            break;
          }
        }
      }

      if (!(await hasNonEmptyFile(tmpRawPng))) {
        throw new Error(
          lastRes ? summarizeFfmpegFailure('视频抽帧', lastRes) : '视频抽帧失败：未能产出有效画面帧'
        );
      }

      // 通过 Buffer 读取经 sharp 解码校验并重编码剥离非必要元数据，避免 Windows libvips 句柄占用
      const rawBuf = await fs.promises.readFile(tmpRawPng);
      const sharpFn = await loadSharp();
      let width = 0;
      let height = 0;
      let finalBuf: Buffer;

      if (sharpFn) {
        const verified = await sharpFn(rawBuf, { limitInputPixels: MAX_SHARP_PIXELS })
          .png()
          .toBuffer({ resolveWithObject: true });
        if (!verified.data.length || verified.info.width <= 0 || verified.info.height <= 0) {
          throw new Error('抽取的视频帧无法通过图像完整性校验');
        }
        width = verified.info.width;
        height = verified.info.height;
        finalBuf = verified.data;
      } else {
        const parsed = parsePngDimensionsFallback(rawBuf);
        if (!parsed) {
          throw new Error('抽取的视频帧不是有效的 PNG 图像');
        }
        width = parsed.width;
        height = parsed.height;
        finalBuf = rawBuf;
      }

      await fs.promises.writeFile(tmpCleanPng, finalBuf);
      await moveFileAtomically(tmpCleanPng, resolvedOutput);

      return {
        width,
        height,
        sizeBytes: finalBuf.length,
      };
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/**
 * 计算严格偶数的目标输出分辨率（最长边 <= 1920，短边 <= 1080）
 */
export function resolveTargetDimensions(
  resolution: FlowExportResolution,
  aspectRatio: FlowExportAspectRatio
): { width: number; height: number } {
  const is1080 = resolution === '1080p';
  switch (aspectRatio) {
    case '9:16':
      return is1080 ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
    case '1:1':
      return is1080 ? { width: 1080, height: 1080 } : { width: 720, height: 720 };
    case '4:3':
      return is1080 ? { width: 1440, height: 1080 } : { width: 960, height: 720 };
    case '3:4':
      return is1080 ? { width: 1080, height: 1440 } : { width: 720, height: 960 };
    case '16:9':
    default:
      return is1080 ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
  }
}

function parseTimeSecondsFromStatsChunk(text: string): number | null {
  let lastMatch: number | null = null;
  for (const m of text.matchAll(/\btime=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/g)) {
    const secs = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if (Number.isFinite(secs) && secs >= 0) {
      lastMatch = secs;
    }
  }
  return lastMatch;
}

/**
 * 将多段分镜（视频/图像）规范化转码并无损 concat 拼接为单个兼容全平台的 H.264/AAC MP4：
 * - 并发上限 2，总硬超时 210s；
 * - 临时文件严格位于 path.join(mediaDir, '.tmp', jobId)（绝不使用系统临时目录），finally 无条件清理；
 * - 所有文件输入强制携带 -protocol_whitelist file 与 -threads 2；
 * - 视频无音轨自动注入 anullsrc 48kHz 立体声静音轨，图片使用 -loop 1 生成等长视频段；
 * - concat demuxer 合并后 -movflags +faststart 并原子 rename 到 outputMp4Path。
 */
export async function stitchSceneClipsToMp4(
  options: StitchSceneClipsOptions
): Promise<StitchSceneClipsResult> {
  if (!Array.isArray(options.clips) || options.clips.length === 0) {
    throw new Error('至少需要 1 个分镜片段才能拼接导出 MP4');
  }
  if (options.clips.length > MAX_CLIPS_PER_EXPORT) {
    throw new Error(`单次导出最多支持 ${MAX_CLIPS_PER_EXPORT} 个分镜片段`);
  }

  const resolvedOutput = assertSafeMediaFilePath(options.outputMp4Path, '输出视频');
  const resolvedMediaDir = assertSafeMediaFilePath(options.mediaDir, '媒体根目录');
  const fps: FlowExportFps = options.fps === 30 ? 30 : 24;
  const resolution: FlowExportResolution = options.resolution === '720p' ? '720p' : '1080p';
  const { width, height } = resolveTargetDimensions(resolution, options.aspectRatio);

  return stitchSemaphore.run(async () => {
    const ff = await detectFfmpeg();
    if (!ff.available || !ff.ffmpegPath) {
      throw new Error('FFMPEG_UNAVAILABLE: 服务器未安装 FFmpeg，无法拼接导出 MP4');
    }

    const jobId = `stitch_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const tmpDir = path.join(resolvedMediaDir, '.tmp', jobId);
    const deadlineMs = Date.now() + STITCH_TIMEOUT_MS;

    let highestPct = 0;
    const reportProgress = (pct: number): void => {
      const clamped = Math.max(highestPct, Math.min(100, Math.round(pct)));
      if (clamped !== highestPct) {
        highestPct = clamped;
        if (options.onProgress) {
          try {
            options.onProgress(clamped);
          } catch {
            // ignore progress callback error
          }
        }
      }
    };

    const getRemainingMs = (): number => {
      const rem = deadlineMs - Date.now();
      if (rem <= 1_000) {
        throw new Error('视频拼接转码总耗时超出 210 秒限制，已安全中止');
      }
      return rem;
    };

    await fs.promises.mkdir(tmpDir, { recursive: true });

    try {
      reportProgress(5);

      const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p`;
      const segmentNames: string[] = [];
      let plannedTotalSec = 0;
      const clipCount = options.clips.length;

      for (let i = 0; i < clipCount; i++) {
        const clip = options.clips[i];
        const resolvedClipPath = assertSafeMediaFilePath(clip.filePath, `第 ${i + 1} 段分镜源文件`);
        const clipStat = await fs.promises.stat(resolvedClipPath).catch(() => null);
        if (!clipStat || !clipStat.isFile() || clipStat.size <= 0) {
          throw new Error(`第 ${i + 1} 段分镜源文件缺失或为空`);
        }

        const segName = `seg_${String(i).padStart(3, '0')}.mp4`;
        const segPath = path.join(tmpDir, segName);

        let trimStart = Number.isFinite(clip.trimStartSec) && clip.trimStartSec >= 0 ? clip.trimStartSec : 0;
        const fallbackDur = Number.isFinite(clip.durationSec) && clip.durationSec > 0 ? clip.durationSec : 5;
        let segDuration =
          Number.isFinite(clip.trimEndSec) && clip.trimEndSec > trimStart
            ? clip.trimEndSec - trimStart
            : fallbackDur;
        segDuration = Math.max(0.2, Math.min(segDuration, 120));

        const sliceStartPct = 5 + (i / clipCount) * 80;
        const sliceSpanPct = 80 / clipCount;

        let args: string[];

        if (clip.mediaType === 'image') {
          args = [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-stats',
            '-y',
            '-loop',
            '1',
            '-t',
            segDuration.toFixed(3),
            '-protocol_whitelist',
            'file',
            '-i',
            resolvedClipPath,
            '-f',
            'lavfi',
            '-t',
            segDuration.toFixed(3),
            '-i',
            'anullsrc=r=48000:cl=stereo',
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-vf',
            vf,
            '-t',
            segDuration.toFixed(3),
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '20',
            '-pix_fmt',
            'yuv420p',
            '-r',
            String(fps),
            '-video_track_timescale',
            '90000',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-ar',
            '48000',
            '-ac',
            '2',
            '-shortest',
            '-threads',
            '2',
            '-movflags',
            '+faststart',
            segPath,
          ];
        } else {
          const probed = await probeMediaStreams(resolvedClipPath);
          if (probed.durationSec !== null && probed.durationSec > 0.1) {
            if (trimStart >= probed.durationSec - 0.05) {
              trimStart = Math.max(0, probed.durationSec - 0.2);
            }
            segDuration = Math.min(segDuration, Math.max(0.2, probed.durationSec - trimStart));
          }

          if (probed.hasAudio) {
            args = [
              '-nostdin',
              '-hide_banner',
              '-loglevel',
              'error',
              '-stats',
              '-y',
              '-ss',
              trimStart.toFixed(3),
              '-protocol_whitelist',
              'file',
              '-i',
              resolvedClipPath,
              '-map',
              '0:v:0',
              '-map',
              '0:a:0',
              '-vf',
              vf,
              '-t',
              segDuration.toFixed(3),
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '20',
              '-pix_fmt',
              'yuv420p',
              '-r',
              String(fps),
              '-video_track_timescale',
              '90000',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-ar',
              '48000',
              '-ac',
              '2',
              '-af',
              'aresample=async=1:first_pts=0',
              '-shortest',
              '-threads',
              '2',
              '-movflags',
              '+faststart',
              segPath,
            ];
          } else {
            args = [
              '-nostdin',
              '-hide_banner',
              '-loglevel',
              'error',
              '-stats',
              '-y',
              '-ss',
              trimStart.toFixed(3),
              '-protocol_whitelist',
              'file',
              '-i',
              resolvedClipPath,
              '-f',
              'lavfi',
              '-t',
              segDuration.toFixed(3),
              '-i',
              'anullsrc=r=48000:cl=stereo',
              '-map',
              '0:v:0',
              '-map',
              '1:a:0',
              '-vf',
              vf,
              '-t',
              segDuration.toFixed(3),
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '20',
              '-pix_fmt',
              'yuv420p',
              '-r',
              String(fps),
              '-video_track_timescale',
              '90000',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-ar',
              '48000',
              '-ac',
              '2',
              '-shortest',
              '-threads',
              '2',
              '-movflags',
              '+faststart',
              segPath,
            ];
          }
        }

        const segRes = await runSpawnedBinary({
          binary: ff.ffmpegPath,
          args,
          timeoutMs: getRemainingMs(),
          onStderrChunk: (chunk) => {
            const curSec = parseTimeSecondsFromStatsChunk(chunk);
            if (curSec !== null && segDuration > 0) {
              const frac = Math.max(0, Math.min(0.95, curSec / segDuration));
              reportProgress(sliceStartPct + frac * sliceSpanPct);
            }
          },
        });

        if (segRes.exitCode !== 0 || !(await hasNonEmptyFile(segPath))) {
          throw new Error(summarizeFfmpegFailure(`第 ${i + 1} 段分镜转码`, segRes));
        }

        segmentNames.push(segName);
        plannedTotalSec += segDuration;
        reportProgress(sliceStartPct + sliceSpanPct);
      }

      // 纯服务端生成安全 concat 列表（同目录受控相对文件名 seg_000.mp4，零路径注入与转义风险）
      const concatListPath = path.join(tmpDir, 'concat.txt');
      const concatContent = segmentNames.map((name) => `file '${name}'`).join('\n') + '\n';
      await fs.promises.writeFile(concatListPath, concatContent, 'utf8');

      const tmpOutputMp4 = path.join(tmpDir, 'final_export.mp4');
      const concatArgs = [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-protocol_whitelist',
        'file',
        '-i',
        concatListPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        '-threads',
        '2',
        tmpOutputMp4,
      ];

      const concatRes = await runSpawnedBinary({
        binary: ff.ffmpegPath,
        args: concatArgs,
        timeoutMs: getRemainingMs(),
      });

      if (concatRes.exitCode !== 0 || !(await hasNonEmptyFile(tmpOutputMp4))) {
        throw new Error(summarizeFfmpegFailure('分镜无损合并', concatRes));
      }

      reportProgress(95);

      const finalProbedDur = await probeMediaDurationSec(tmpOutputMp4);
      const totalDurationSec = Number(
        (finalProbedDur !== null && finalProbedDur > 0 ? finalProbedDur : plannedTotalSec).toFixed(3)
      );

      await moveFileAtomically(tmpOutputMp4, resolvedOutput);
      const outStat = await fs.promises.stat(resolvedOutput);
      if (!outStat.isFile() || outStat.size <= 0) {
        throw new Error('成品 MP4 写入校验失败');
      }

      reportProgress(100);

      return {
        sizeBytes: outStat.size,
        totalDurationSec,
      };
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
