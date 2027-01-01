import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Request } from 'express';

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|apikey|api_key|authorization|cookie|pf_session|pf_csrf|totp|private_key|plain_key|signing_secret)/i;

export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (
      value.startsWith('pf_live_') ||
      value.startsWith('pf_admin_') ||
      value.startsWith('whsec_') ||
      value.startsWith('Bearer ')
    ) {
      return '[REDACTED]';
    }
    return value.length > 500 ? `${value.slice(0, 500)}...[TRUNCATED]` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactSensitiveData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveData(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export interface ResolveSafeMediaPathOptions {
  allowZip?: boolean;
  allowSvg?: boolean;
}

const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SAFE_FILENAME_RE = /^[a-zA-Z0-9_-]{1,64}\.([a-z0-9]{2,5})$/;
const BASE_SAFE_MEDIA_EXTS = new Set(['png', 'jpg', 'jpeg', 'mp4', 'webp']);

export function isPathWithinRoot(rootDir: string, candidatePath: string): boolean {
  const rootResolved = path.resolve(rootDir);
  const candidateResolved = path.resolve(candidatePath);
  const rootPrefix = rootResolved.endsWith(path.sep) ? rootResolved : `${rootResolved}${path.sep}`;
  if (!candidateResolved.startsWith(rootPrefix)) {
    return false;
  }
  try {
    if (fs.existsSync(rootResolved)) {
      const realRoot = fs.realpathSync(rootResolved);
      const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      let candidatePresent = false;
      try {
        fs.lstatSync(candidateResolved);
        candidatePresent = true;
      } catch {
        candidatePresent = false;
      }
      if (candidatePresent) {
        const realCandidate = fs.realpathSync(candidateResolved);
        if (!realCandidate.startsWith(realRootPrefix)) {
          return false;
        }
      } else {
        const parentDir = path.dirname(candidateResolved);
        let parentPresent = false;
        try {
          fs.lstatSync(parentDir);
          parentPresent = true;
        } catch {
          parentPresent = false;
        }
        if (parentPresent) {
          const realParent = fs.realpathSync(parentDir);
          if (realParent !== realRoot && !realParent.startsWith(realRootPrefix)) {
            return false;
          }
        }
      }
    }
  } catch {
    return false;
  }
  return true;
}

export function resolveSafeMediaPath(
  mediaRoot: string,
  jobId: string,
  filename: string,
  options: ResolveSafeMediaPathOptions = {}
): string | null {
  if (!SAFE_JOB_ID_RE.test(jobId)) {
    return null;
  }
  const match = SAFE_FILENAME_RE.exec(filename);
  if (!match) {
    return null;
  }
  const ext = match[1];
  const allowSvg = options.allowSvg ?? true;
  const allowZip = options.allowZip ?? false;
  const allowed =
    BASE_SAFE_MEDIA_EXTS.has(ext) ||
    (allowSvg && ext === 'svg') ||
    (allowZip && ext === 'zip');
  if (!allowed) {
    return null;
  }
  if (
    jobId.includes('..') ||
    filename.includes('..') ||
    jobId.includes('\0') ||
    filename.includes('\0')
  ) {
    return null;
  }
  const rootResolved = path.resolve(mediaRoot);
  const fullPath = path.resolve(rootResolved, jobId, filename);
  if (!isPathWithinRoot(rootResolved, fullPath)) {
    return null;
  }
  return fullPath;
}

export function resolveSafeFlowExportPath(
  mediaRoot: string,
  exportDir: string,
  filename: string
): string | null {
  return resolveSafeMediaPath(mediaRoot, exportDir, filename, {
    allowZip: true,
    allowSvg: false,
  });
}

export function normalizeIp(rawIp: string | undefined): string {
  if (!rawIp) return '127.0.0.1';
  const trimmed = rawIp.trim();
  if (trimmed.startsWith('::ffff:')) {
    const v4 = trimmed.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return trimmed;
}

export function getClientIp(req: Request, trustProxy: boolean): string {
  // TRUST_PROXY=true 时，Express 已配置 `app.set('trust proxy', 1)`，
  // req.ip 严格取自紧邻 1 层反向代理附加的真实客户端 IP（从右往左第 1 跳），
  // 杜绝攻击者伪造多跳 X-Forwarded-For 首部绕过限流或 IP 白名单。
  if (trustProxy) {
    return normalizeIp(req.ip || req.socket.remoteAddress);
  }
  return normalizeIp(req.socket.remoteAddress || req.ip);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

export function isIpAllowedByWhitelist(clientIp: string, whitelist: string[]): boolean {
  if (!whitelist || whitelist.length === 0) return true;
  const normalizedClient = normalizeIp(clientIp);
  const clientV4 = net.isIPv4(normalizedClient) ? ipv4ToInt(normalizedClient) : null;

  for (const rawRule of whitelist) {
    const rule = normalizeIp(rawRule);
    if (!rule) continue;
    if (rule.includes('/')) {
      const [base, prefixStr] = rule.split('/');
      const prefix = Number(prefixStr);
      const baseV4 = ipv4ToInt(base);
      if (clientV4 !== null && baseV4 !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
        if ((clientV4 & mask) === (baseV4 & mask)) return true;
      }
      continue;
    }
    if (rule === normalizedClient) return true;
    // Allow loopback equivalence between IPv4 127.0.0.1 and IPv6 ::1
    if ((rule === '127.0.0.1' && normalizedClient === '::1') || (rule === '::1' && normalizedClient === '127.0.0.1')) {
      return true;
    }
  }
  return false;
}

/**
 * 防止 CSV 导出中的 Excel 公式注入（以 =, +, -, @, \t, \r 开头时前置单引号）
 */
export function escapeCsvCell(val: string | number | null | undefined): string {
  let str = val === null || val === undefined ? '' : String(val);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}
