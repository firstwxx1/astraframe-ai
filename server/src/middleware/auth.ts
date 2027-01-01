import type { NextFunction, Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { execute, queryOne } from '../db/connection.js';
import { generateRandomHex, sha256Hex, timingSafeEqualStr } from '../security/crypto.js';
import type { SlidingWindowLimiter } from '../security/rateLimit.js';
import { getClientIp, isIpAllowedByWhitelist } from '../security/sanitize.js';
import { AppError } from './errorHandler.js';

export const SESSION_COOKIE_NAME = 'pf_session';
export const CSRF_COOKIE_NAME = 'pf_csrf';
export const SESSION_TTL_SECONDS = 7 * 24 * 3600;

export interface AuthenticatedSession {
  sessionId: string;
  userId: string;
  orgId: string;
  email: string;
  name: string;
  role: 'admin' | 'org_owner' | 'org_member';
  totpEnabled: boolean;
}

export interface AuthenticatedApiKey {
  keyId: string;
  orgId: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  rateLimitRpm: number;
  monthlyLimitCents: number | null;
}

export interface AuthenticatedAdminKey {
  keyId: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  rateLimitRpm: number;
}

declare global {
  namespace Express {
    interface Request {
      authSession?: AuthenticatedSession;
      authApiKey?: AuthenticatedApiKey;
      authAdminKey?: AuthenticatedAdminKey;
      clientIp: string;
    }
  }
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function setSessionCookie(res: Response, token: string, config: AppConfig): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (config.cookieSecure) {
    parts.push('Secure');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response, config: AppConfig): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (config.cookieSecure) {
    parts.push('Secure');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export function issueCsrfCookie(req: Request, res: Response, config: AppConfig, forceRotate = false): string {
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies[CSRF_COOKIE_NAME];
  const token = !forceRotate && existing && /^[0-9a-f]{64}$/.test(existing)
    ? existing
    : generateRandomHex(32);

  const parts = [
    `${CSRF_COOKIE_NAME}=${token}`,
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (config.cookieSecure) {
    parts.push('Secure');
  }
  res.append('Set-Cookie', parts.join('; '));
  return token;
}

export function attachClientIpMiddleware(config: AppConfig) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    req.clientIp = getClientIp(req, config.trustProxy);
    next();
  };
}

export function lookupSessionFromRequest(db: DatabaseSync, req: Request): AuthenticatedSession | null {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken || rawToken.length < 32) return null;

  const tokenHash = sha256Hex(rawToken);
  const row = queryOne<{
    session_id: string;
    user_id: string;
    org_id: string;
    expires_at: string;
    revoked_at: string | null;
    email: string;
    name: string;
    role: 'admin' | 'org_owner' | 'org_member';
    user_status: string;
    totp_enabled: number;
    org_status: string;
  }>(
    db,
    `SELECT
       s.id AS session_id, s.user_id, s.org_id, s.expires_at, s.revoked_at,
       u.email, u.name, u.role, u.status AS user_status, u.totp_enabled,
       o.status AS org_status
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN organizations o ON o.id = s.org_id
     WHERE s.token_hash = ?`,
    tokenHash
  );

  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;
  if (row.user_status !== 'active') return null;

  // Update last_seen_at asynchronously / safely
  try {
    execute(db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', new Date().toISOString(), row.session_id);
  } catch {
    // non-fatal
  }

  return {
    sessionId: row.session_id,
    userId: row.user_id,
    orgId: row.org_id,
    email: row.email,
    name: row.name,
    role: row.role,
    totpEnabled: row.totp_enabled === 1,
  };
}

export function createOptionalSessionMiddleware(db: DatabaseSync) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const session = lookupSessionFromRequest(db, req);
    if (session) {
      req.authSession = session;
    }
    next();
  };
}

export function createRequireSessionMiddleware(db: DatabaseSync) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const session = lookupSessionFromRequest(db, req);
    if (!session) {
      next(new AppError(401, 'UNAUTHORIZED', '请先登录您的机构账号'));
      return;
    }
    req.authSession = session;
    next();
  };
}

export function requireAdminMiddleware(req: Request, _res: Response, next: NextFunction): void {
  if (!req.authSession) {
    next(new AppError(401, 'UNAUTHORIZED', '请先登录'));
    return;
  }
  if (req.authSession.role !== 'admin') {
    next(new AppError(403, 'FORBIDDEN_ADMIN_ONLY', '权限不足：仅超级管理员可访问该资源'));
    return;
  }
  next();
}

function inferAdminRouteScope(reqPath: string): string {
  if (reqPath.startsWith('/channels')) return 'channels:manage';
  if (reqPath.startsWith('/playground')) return 'channels:manage';
  if (reqPath.startsWith('/models')) return 'models:manage';
  if (reqPath.startsWith('/store-products')) return 'products:manage';
  if (reqPath.startsWith('/orders')) return 'orders:manage';
  if (reqPath.startsWith('/codes')) return 'codes:manage';
  if (reqPath.startsWith('/orgs')) return 'orgs:manage';
  if (reqPath.startsWith('/payment-configs')) return 'payments:manage';
  if (reqPath.startsWith('/audit-logs')) return 'audit:read';
  if (reqPath.startsWith('/api-keys')) return 'admin:*';
  return 'overview:read';
}

/**
 * 统一管理员鉴权中间件（支持 /api/admin/* 与 /api/admin/v1/*）：
 * - 若携带 `Authorization: Bearer pf_admin_...`，执行无状态管理 API Key 鉴权（含吊销/限流/Scope，免 CSRF）；
 * - 严禁普通客户密钥 `pf_live_...` 访问任何管理接口（立即 403 FORBIDDEN_ADMIN_ONLY）；
 * - 未携带 Authorization 头时，走管理员 Session Cookie + role === 'admin' + Double-Submit CSRF 校验。
 */
export function createRequireAdminAuthMiddleware(
  db: DatabaseSync,
  limiter: SlidingWindowLimiter
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
      if (!authHeader.startsWith('Bearer ')) {
        next(new AppError(401, 'ADMIN_API_KEY_INVALID', '管理员 API 认证头格式无效'));
        return;
      }
      const rawKey = authHeader.slice(7).trim();
      if (rawKey.startsWith('pf_live_')) {
        next(new AppError(403, 'FORBIDDEN_ADMIN_ONLY', '普通机构 API Key 无权访问超级管理员接口'));
        return;
      }
      if (!/^pf_admin_[0-9a-f]{32,64}$/.test(rawKey)) {
        next(new AppError(401, 'ADMIN_API_KEY_INVALID', '管理员 API Key 格式无效'));
        return;
      }

      const keyHash = sha256Hex(rawKey);
      const row = queryOne<{
        id: string;
        name: string;
        key_prefix: string;
        scopes_json: string;
        rate_limit_rpm: number;
        status: string;
      }>(
        db,
        'SELECT id, name, key_prefix, scopes_json, rate_limit_rpm, status FROM admin_api_keys WHERE key_hash = ?',
        keyHash
      );

      if (!row || row.status !== 'active') {
        next(new AppError(401, 'ADMIN_API_KEY_INVALID', '管理员 API Key 不存在或已被吊销'));
        return;
      }

      const rl = limiter.consume(`adminkey:${row.id}`, row.rate_limit_rpm, 60_000);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        next(new AppError(429, 'RATE_LIMITED', `管理员 API Key 调用频率超限（${row.rate_limit_rpm} 次/分钟）`));
        return;
      }

      let scopes: string[] = [];
      try {
        scopes = JSON.parse(row.scopes_json) as string[];
      } catch {
        scopes = [];
      }

      const neededScope = inferAdminRouteScope(req.path);
      const hasPermission =
        scopes.includes('admin:*') ||
        neededScope === 'overview:read' ||
        scopes.includes(neededScope);
      if (!hasPermission) {
        next(new AppError(403, 'INSUFFICIENT_ADMIN_SCOPE', `该管理员 API Key 缺少所需权限 Scope: ${neededScope}`));
        return;
      }

      try {
        execute(db, 'UPDATE admin_api_keys SET last_used_at = ? WHERE id = ?', new Date().toISOString(), row.id);
      } catch {
        // non-fatal
      }

      const adminUser = queryOne<{ id: string; org_id: string; email: string; name: string }>(
        db,
        "SELECT id, org_id, email, name FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1"
      );

      req.authAdminKey = {
        keyId: row.id,
        name: row.name,
        keyPrefix: row.key_prefix,
        scopes,
        rateLimitRpm: row.rate_limit_rpm,
      };
      req.authSession = {
        sessionId: `admin_key:${row.id}`,
        userId: adminUser?.id ?? 'usr_prismforge_admin',
        orgId: adminUser?.org_id ?? 'org_prismforge_admin',
        email: `admin_key:${row.key_prefix}`,
        name: row.name,
        role: 'admin',
        totpEnabled: false,
      };
      next();
      return;
    }

    // Session Cookie + role === 'admin' + CSRF 路径
    const session = lookupSessionFromRequest(db, req);
    if (!session) {
      next(new AppError(401, 'UNAUTHORIZED', '请先登录超级管理员账号'));
      return;
    }
    if (session.role !== 'admin') {
      next(new AppError(403, 'FORBIDDEN_ADMIN_ONLY', '权限不足：仅超级管理员可访问该资源'));
      return;
    }
    req.authSession = session;
    requireCsrfMiddleware(req, res, next);
  };
}

/**
 * Double-Submit Cookie CSRF 严格恒定时间校验（仅放行安全幂等读方法 GET/HEAD/OPTIONS）
 */
export function requireCsrfMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[CSRF_COOKIE_NAME];
  const headerRaw = req.headers['x-csrf-token'];
  const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;

  if (
    !cookieToken ||
    !headerToken ||
    cookieToken.length < 32 ||
    headerToken.length < 32 ||
    !timingSafeEqualStr(cookieToken, headerToken)
  ) {
    next(new AppError(403, 'CSRF_INVALID', 'CSRF 校验失败：缺少或无效的 X-CSRF-Token'));
    return;
  }

  next();
}

/**
 * 开放 API (/api/v1/*) 严格仅接受 Authorization: Bearer pf_live_...
 * 绝不读取或接受浏览器 Cookie，从根源消除跨站请求伪造风险
 */
export function createRequireApiKeyMiddleware(
  db: DatabaseSync,
  limiter: SlidingWindowLimiter,
  requiredScope?: 'images:generate' | 'videos:generate' | 'billing:read'
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      next(new AppError(401, 'API_KEY_REQUIRED', '开放 API 必须通过 Authorization: Bearer pf_live_... 认证'));
      return;
    }

    const rawKey = authHeader.slice(7).trim();
    if (!/^pf_live_[0-9a-f]{32,64}$/.test(rawKey)) {
      next(new AppError(401, 'API_KEY_INVALID', 'API Key 格式无效'));
      return;
    }

    const keyHash = sha256Hex(rawKey);
    const row = queryOne<{
      id: string;
      org_id: string;
      name: string;
      key_prefix: string;
      scopes_json: string;
      rate_limit_rpm: number;
      monthly_limit_cents: number | null;
      allowed_ips_json: string;
      status: string;
      org_status: string;
    }>(
      db,
      `SELECT k.id, k.org_id, k.name, k.key_prefix, k.scopes_json, k.rate_limit_rpm,
              k.monthly_limit_cents, k.allowed_ips_json, k.status, o.status AS org_status
       FROM api_keys k
       JOIN organizations o ON o.id = k.org_id
       WHERE k.key_hash = ?`,
      keyHash
    );

    if (!row || row.status !== 'active') {
      next(new AppError(401, 'API_KEY_INVALID', 'API Key 不存在、已停用或已被吊销'));
      return;
    }

    if (row.org_status !== 'active') {
      next(new AppError(403, 'ORG_SUSPENDED', '所属机构账户已被停用'));
      return;
    }

    // IP 白名单校验
    let allowedIps: string[] = [];
    try {
      allowedIps = JSON.parse(row.allowed_ips_json) as string[];
    } catch {
      allowedIps = [];
    }
    if (!isIpAllowedByWhitelist(req.clientIp, allowedIps)) {
      next(new AppError(403, 'IP_NOT_ALLOWED', `来源 IP (${req.clientIp}) 不在该 API Key 白名单内`));
      return;
    }

    // Scope 权限校验
    let scopes: string[] = [];
    try {
      scopes = JSON.parse(row.scopes_json) as string[];
    } catch {
      scopes = [];
    }
    if (requiredScope && !scopes.includes(requiredScope)) {
      next(new AppError(403, 'INSUFFICIENT_SCOPE', `该 API Key 缺少所需权限 Scope: ${requiredScope}`));
      return;
    }

    // 单 Key 每分钟限流校验
    const rl = limiter.consume(`apikey:${row.id}`, row.rate_limit_rpm, 60_000);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      next(new AppError(429, 'RATE_LIMITED', `API Key 调用频率超限（限制 ${row.rate_limit_rpm} 次/分钟）`));
      return;
    }

    try {
      execute(db, 'UPDATE api_keys SET last_used_at = ? WHERE id = ?', new Date().toISOString(), row.id);
    } catch {
      // non-fatal
    }

    req.authApiKey = {
      keyId: row.id,
      orgId: row.org_id,
      name: row.name,
      keyPrefix: row.key_prefix,
      scopes,
      rateLimitRpm: row.rate_limit_rpm,
      monthlyLimitCents: row.monthly_limit_cents,
    };

    next();
  };
}
