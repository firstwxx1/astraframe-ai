import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const DEFAULT_FFMPEG = fs.existsSync('/usr/bin/ffmpeg')
  ? '/usr/bin/ffmpeg'
  : fs.existsSync('/usr/local/bin/ffmpeg')
    ? '/usr/local/bin/ffmpeg'
    : 'ffmpeg';

function resolveFfmpegBin(): string {
  return process.env.PRISM_FFMPEG || process.env.FFMPEG_PATH || DEFAULT_FFMPEG;
}

interface Mp4Atom {
  type: string;
  offset: number;
  size: number;
}

function topLevelAtoms(file: string): Mp4Atom[] {
  const out: Mp4Atom[] = [];
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(16);
    let off = 0;
    while (off + 8 <= size && out.length < 64) {
      const n = fs.readSync(fd, buf, 0, 8, off);
      if (n < 8) break;
      let sz = buf.readUInt32BE(0);
      const typ = buf.toString('latin1', 4, 8);
      if (sz === 1) {
        const n2 = fs.readSync(fd, buf, 0, 8, off + 8);
        if (n2 < 8) break;
        sz = Number(buf.readBigUInt64BE(0));
      } else if (sz === 0) {
        sz = size - off;
      }
      if (sz < 8) break;
      out.push({ type: typ, offset: off, size: sz });
      off += sz;
    }
  } catch {
    return [];
  } finally {
    if (typeof fd === 'number') {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
  return out;
}

export function isFaststartVideo(file: string): boolean {
  const atoms = topLevelAtoms(file);
  const moov = atoms.find((a) => a.type === 'moov');
  const mdat = atoms.find((a) => a.type === 'mdat');
  return Boolean(moov && mdat && moov.offset < mdat.offset);
}

export interface OptimizeVideoResult {
  optimized: boolean;
  skipped?: boolean;
  faststart?: boolean;
  beforeBytes: number;
  sizeBytes: number;
  error?: string;
}

export interface ExtractPosterResult {
  ok: boolean;
  sizeBytes: number;
  error?: string;
}

interface FfmpegRunResult {
  ok: boolean;
  stderr: string;
  error?: string;
  enoent?: boolean;
}

interface BackgroundCompressTask {
  file: string;
  resolvedPath: string;
  minBytes: number;
  onComplete?: (res: OptimizeVideoResult) => void;
}

const DEFAULT_BG_COMPRESS_MIN_BYTES = 3_500_000;
const bgQueue: BackgroundCompressTask[] = [];
const queuedSet = new Set<string>();
let bgRunning = false;
let activeBgChild: ChildProcess | null = null;
let activeBgKillTimer: ReturnType<typeof setTimeout> | null = null;
let activeBgTmpPath: string | null = null;

function killChildWithEscalation(child: ChildProcess, graceMs = 2_000): ReturnType<typeof setTimeout> {
  try {
    child.kill('SIGTERM');
  } catch {
    // process may already have exited
  }
  const killTimer = setTimeout(() => {
    try {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // ignore if already gone
    }
  }, graceMs);
  killTimer.unref();
  return killTimer;
}

function runFfmpegAsync(
  args: string[],
  timeoutMs: number,
  trackAsBgChild = false
): Promise<FfmpegRunResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stderr = '';
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    let child: ChildProcess;
    try {
      child = spawn(resolveFfmpegBin(), args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      resolve({
        ok: false,
        stderr: '',
        error: err instanceof Error ? err.message : String(err),
        enoent: code === 'ENOENT',
      });
      return;
    }

    if (trackAsBgChild) {
      activeBgChild = child;
    }

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      if (trackAsBgChild && activeBgChild === child) {
        activeBgChild = null;
        if (activeBgKillTimer) {
          clearTimeout(activeBgKillTimer);
          activeBgKillTimer = null;
        }
      }
    };

    const finish = (result: FfmpegRunResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killEscalationTimer = killChildWithEscalation(child, 2_000);
    }, timeoutMs);
    timeoutTimer.unref();

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 8192) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stderr.length > 8192) {
          stderr = stderr.slice(-8192);
        }
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        stderr,
        error: err.message || 'ffmpeg spawn error',
        enoent: err.code === 'ENOENT',
      });
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish({
          ok: false,
          stderr,
          error: `ffmpeg timed out after ${timeoutMs}ms`,
        });
        return;
      }
      if (code === 0) {
        finish({ ok: true, stderr });
        return;
      }
      const errDetail = stderr.trim().slice(-300);
      finish({
        ok: false,
        stderr,
        error: errDetail || `ffmpeg exited with ${signal ? `signal ${signal}` : `code ${String(code)}`}`,
      });
    });
  });
}

async function preservePermissionsAsync(tmp: string, stat: fs.Stats): Promise<void> {
  try {
    await fs.promises.chmod(tmp, stat.mode & 0o777);
  } catch {
    // ignore on non-POSIX
  }
  try {
    await fs.promises.chown(tmp, stat.uid, stat.gid);
  } catch {
    // ignore on non-POSIX or unprivileged process
  }
}

export async function remuxFaststartAsync(file: string): Promise<OptimizeVideoResult> {
  let beforeBytes = 0;
  let tmp = '';
  try {
    const stat = await fs.promises.stat(file);
    beforeBytes = stat.size;
    if (!stat.isFile()) {
      return { optimized: false, skipped: true, beforeBytes, sizeBytes: beforeBytes };
    }
    if (stat.size < 4096 || isFaststartVideo(file)) {
      return {
        optimized: false,
        skipped: true,
        faststart: true,
        beforeBytes,
        sizeBytes: beforeBytes,
      };
    }

    tmp = `${file}.faststart.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.mp4.tmp`;
    const args = [
      '-nostdin',
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      file,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      tmp,
    ];
    const r = await runFfmpegAsync(args, 30_000, false);
    if (!r.ok) {
      await fs.promises.unlink(tmp).catch(() => {});
      return {
        optimized: false,
        faststart: false,
        beforeBytes,
        sizeBytes: beforeBytes,
        error: r.error || 'ffmpeg faststart remux failed',
      };
    }

    const outStat = await fs.promises.stat(tmp);
    if (!outStat.isFile() || outStat.size < 1024 || !isFaststartVideo(tmp)) {
      await fs.promises.unlink(tmp).catch(() => {});
      return {
        optimized: false,
        faststart: false,
        beforeBytes,
        sizeBytes: beforeBytes,
        error: 'invalid faststart remux output',
      };
    }

    await preservePermissionsAsync(tmp, stat);
    await fs.promises.rename(tmp, file);
    return {
      optimized: true,
      faststart: true,
      beforeBytes,
      sizeBytes: outStat.size,
    };
  } catch (e) {
    if (tmp) {
      await fs.promises.unlink(tmp).catch(() => {});
    }
    return {
      optimized: false,
      faststart: false,
      beforeBytes,
      sizeBytes: beforeBytes,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function extractVideoPosterAsync(
  videoPath: string,
  posterPath: string
): Promise<ExtractPosterResult> {
  const attempt = async (seekSeconds: string): Promise<ExtractPosterResult & { enoent?: boolean }> => {
    const args = [
      '-nostdin',
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      seekSeconds,
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-vf',
      "scale='min(960,iw)':-2",
      '-q:v',
      '4',
      posterPath,
    ];
    const r = await runFfmpegAsync(args, 15_000, false);
    if (!r.ok) {
      await fs.promises.unlink(posterPath).catch(() => {});
      return {
        ok: false,
        sizeBytes: 0,
        error: r.error || 'ffmpeg poster extraction failed',
        enoent: r.enoent,
      };
    }
    try {
      const stat = await fs.promises.stat(posterPath);
      if (stat.isFile() && stat.size >= 512) {
        return { ok: true, sizeBytes: stat.size };
      }
    } catch {
      // file missing
    }
    await fs.promises.unlink(posterPath).catch(() => {});
    return { ok: false, sizeBytes: 0, error: 'poster output missing or too small' };
  };

  try {
    const first = await attempt('0.1');
    if (first.ok || first.enoent) {
      return { ok: first.ok, sizeBytes: first.sizeBytes, ...(first.error ? { error: first.error } : {}) };
    }
    const second = await attempt('0');
    return {
      ok: second.ok,
      sizeBytes: second.sizeBytes,
      ...(second.ok ? {} : { error: second.error || first.error || 'poster extraction failed' }),
    };
  } catch (e) {
    await fs.promises.unlink(posterPath).catch(() => {});
    return {
      ok: false,
      sizeBytes: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function compressVideoOnceAsync(file: string, minBytes: number): Promise<OptimizeVideoResult> {
  let beforeBytes = 0;
  let tmp = '';
  try {
    const stat = await fs.promises.stat(file);
    beforeBytes = stat.size;
    if (!stat.isFile() || beforeBytes <= minBytes) {
      return {
        optimized: false,
        skipped: true,
        faststart: stat.isFile() ? isFaststartVideo(file) : false,
        beforeBytes,
        sizeBytes: beforeBytes,
      };
    }

    tmp = `${file}.bgopt.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.mp4.tmp`;
    const args = [
      '-nostdin',
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '1',
      '-i',
      file,
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '25',
      '-maxrate',
      '2400k',
      '-bufsize',
      '4800k',
      '-profile:v',
      'high',
      '-level',
      '4.0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      tmp,
    ];
    activeBgTmpPath = tmp;
    const r = await runFfmpegAsync(args, 180_000, true);
    if (!r.ok) {
      await fs.promises.unlink(tmp).catch(() => {});
      if (activeBgTmpPath === tmp) activeBgTmpPath = null;
      return {
        optimized: false,
        beforeBytes,
        sizeBytes: beforeBytes,
        error: r.error || 'ffmpeg background compress failed',
      };
    }

    const outStat = await fs.promises.stat(tmp);
    if (!outStat.isFile() || outStat.size < 1024 || outStat.size >= beforeBytes * 0.9 || !isFaststartVideo(tmp)) {
      await fs.promises.unlink(tmp).catch(() => {});
      if (activeBgTmpPath === tmp) activeBgTmpPath = null;
      return {
        optimized: false,
        skipped: true,
        faststart: isFaststartVideo(file),
        beforeBytes,
        sizeBytes: beforeBytes,
      };
    }

    // 确认源文件在后台压缩期间未被删除或替换（校验文件存在且 inode 一致），避免复活已删除媒体
    const curStat = await fs.promises.stat(file);
    if (!curStat.isFile() || curStat.ino !== stat.ino) {
      await fs.promises.unlink(tmp).catch(() => {});
      if (activeBgTmpPath === tmp) activeBgTmpPath = null;
      return {
        optimized: false,
        skipped: true,
        beforeBytes,
        sizeBytes: beforeBytes,
      };
    }

    await preservePermissionsAsync(tmp, curStat);
    await fs.promises.rename(tmp, file);
    if (activeBgTmpPath === tmp) activeBgTmpPath = null;
    return {
      optimized: true,
      faststart: true,
      beforeBytes,
      sizeBytes: outStat.size,
    };
  } catch (e) {
    if (tmp) {
      await fs.promises.unlink(tmp).catch(() => {});
      if (activeBgTmpPath === tmp) activeBgTmpPath = null;
    }
    return {
      optimized: false,
      beforeBytes,
      sizeBytes: beforeBytes,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    if (tmp && activeBgTmpPath === tmp) {
      activeBgTmpPath = null;
    }
  }
}

async function processBgCompressQueue(): Promise<void> {
  try {
    while (bgQueue.length > 0) {
      const task = bgQueue.shift();
      if (!task) break;
      try {
        const result = await compressVideoOnceAsync(task.file, task.minBytes);
        try {
          task.onComplete?.(result);
        } catch {
          // ignore callback errors
        }
      } finally {
        queuedSet.delete(task.resolvedPath);
      }
    }
  } finally {
    bgRunning = false;
    if (bgQueue.length > 0) {
      bgRunning = true;
      void processBgCompressQueue();
    }
  }
}

export function scheduleBackgroundVideoCompress(
  file: string,
  options?: { minBytes?: number; onComplete?: (res: OptimizeVideoResult) => void }
): void {
  if (!file || typeof file !== 'string') return;
  const resolvedPath = path.resolve(file);
  if (queuedSet.has(resolvedPath)) {
    return;
  }
  const minBytes =
    typeof options?.minBytes === 'number' && Number.isFinite(options.minBytes) && options.minBytes >= 0
      ? options.minBytes
      : DEFAULT_BG_COMPRESS_MIN_BYTES;

  queuedSet.add(resolvedPath);
  bgQueue.push({
    file,
    resolvedPath,
    minBytes,
    onComplete: options?.onComplete,
  });

  if (!bgRunning) {
    bgRunning = true;
    void processBgCompressQueue();
  }
}

export function getBackgroundCompressQueueSize(): number {
  return queuedSet.size;
}

export function drainBackgroundCompressQueueForShutdown(): void {
  while (bgQueue.length > 0) {
    const dropped = bgQueue.pop();
    if (dropped) {
      queuedSet.delete(dropped.resolvedPath);
    }
  }
  if (activeBgChild) {
    const child = activeBgChild;
    if (activeBgKillTimer) {
      clearTimeout(activeBgKillTimer);
    }
    activeBgKillTimer = killChildWithEscalation(child, 1_500);
  }
  if (activeBgTmpPath) {
    const tmpToClean = activeBgTmpPath;
    activeBgTmpPath = null;
    try {
      fs.unlinkSync(tmpToClean);
    } catch {
      // ignore if already removed or still locked
    }
  }
}

export function optimizeVideoFileSync(
  file: string,
  options: { force?: boolean } = {}
): OptimizeVideoResult {
  let beforeBytes = 0;
  let tmp = '';
  try {
    const stat = fs.statSync(file);
    beforeBytes = stat.size;
    if (!stat.isFile() || stat.size < 4096) {
      return { optimized: false, skipped: true, beforeBytes, sizeBytes: beforeBytes };
    }
    const fast = isFaststartVideo(file);
    if (!options.force && fast && stat.size <= 2_500_000) {
      return {
        optimized: false,
        skipped: true,
        faststart: true,
        beforeBytes,
        sizeBytes: beforeBytes,
      };
    }
    tmp = `${file}.opt.${process.pid}.${Date.now()}.mp4.tmp`;
    const args = [
      '-nostdin',
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '2',
      '-i',
      file,
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '26',
      '-maxrate',
      '2200k',
      '-bufsize',
      '4400k',
      '-profile:v',
      'high',
      '-level',
      '4.0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      tmp,
    ];
    const r = spawnSync(resolveFfmpegBin(), args, {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    });
    if (r.error || r.status !== 0) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      return {
        optimized: false,
        beforeBytes,
        sizeBytes: beforeBytes,
        error: r.error?.message || (r.stderr || 'ffmpeg failed').slice(-300),
      };
    }
    const outStat = fs.statSync(tmp);
    if (outStat.size < 1024 || !isFaststartVideo(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      return {
        optimized: false,
        beforeBytes,
        sizeBytes: beforeBytes,
        error: 'invalid optimized output',
      };
    }
    try {
      fs.chmodSync(tmp, stat.mode & 0o777);
    } catch {
      // ignore on non-POSIX
    }
    try {
      fs.chownSync(tmp, stat.uid, stat.gid);
    } catch {
      // ignore on non-POSIX or unprivileged process
    }
    fs.renameSync(tmp, file);
    return {
      optimized: true,
      faststart: true,
      beforeBytes,
      sizeBytes: outStat.size,
    };
  } catch (e) {
    if (tmp) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
    return {
      optimized: false,
      beforeBytes,
      sizeBytes: beforeBytes,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
