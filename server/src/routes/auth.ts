import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { execute, queryOne, runImmediateTransaction } from '../db/connection.js';
import {
  clearSessionCookie,
  createRequireSessionMiddleware,
  issueCsrfCookie,
  requireCsrfMiddleware,
  SESSION_TTL_SECONDS,
  setSessionCookie,
} from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import {
  decryptSecret,
  encryptSecret,
  generateId,
  generateRandomHex,
  hashPassword,
  sha256Hex,
  validatePasswordStrength,
  verifyPassword,
} from '../security/crypto.js';
import type { SlidingWindowLimiter } from '../security/rateLimit.js';
import { buildOtpAuthUrl, generateTotpSecret, verifyTotpCode } from '../security/totp.js';
import { recordAuditLog } from '../services/audit.js';
import { formatOrgAssets, type OrgRow } from '../services/billing.js';

interface UserRow {
  id: string;
  org_id: string;
  email: string;
  name: string;
  password_hash: string;
  role: 'admin' | 'org_owner' | 'org_member';
  status: 'active' | 'disabled';
  totp_secret_enc: string | null;
  totp_temp_secret_enc: string | null;
  totp_enabled: number;
  failed_login_count: number;
  locked_until: string | null;
  created_at: string;
  updated_at: string;
}

function formatUser(u: UserRow) {
  return {
    id: u.id,
    org_id: u.org_id,
    email: u.email,
    name: u.name,
    role: u.role,
    totp_enabled: u.totp_enabled === 1,
    created_at: u.created_at,
  };
}

function formatOrg(o: OrgRow, db: DatabaseSync) {
  return formatOrgAssets(o, db);
}

const registerSchema = z.object({
  email: z.string().trim().email('请输入有效的企业邮箱').max(120),
  password: z.string().min(1, '请输入密码').max(128),
  name: z.string().trim().min(1, '请输入联系人姓名').max(64),
  org_name: z.string().trim().min(2, '机构名称至少 2 个字符').max(80),
});

const loginSchema = z.object({
  email: z.string().trim().email('请输入有效邮箱').max(120),
  password: z.string().min(1, '请输入密码').max(128),
  totp_code: z.string().trim().max(12).optional(),
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1, '请输入当前密码').max(128),
  new_password: z.string().min(1, '请输入新密码').max(128),
});

const totpVerifySchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, '请输入 6 位数字动态码'),
});

const totpDisableSchema = z.object({
  password: z.string().min(1, '请输入当前登录密码').max(128),
  code: z.string().trim().optional(),
  totp_code: z.string().trim().optional(),
});

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_DURATION_MS = 15 * 60_000;

export function createAuthRouter(
  db: DatabaseSync,
  config: AppConfig,
  limiter: SlidingWindowLimiter
): Router {
  const router = Router();
  const requireSession = createRequireSessionMiddleware(db);

  function createSessionRecord(
    userId: string,
    orgId: string,
    ipAddress: string,
    userAgent: string
  ): { sessionId: string; rawToken: string } {
    const sessionId = generateId('ses');
    const rawToken = generateRandomHex(32);
    const tokenHash = sha256Hex(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);

    execute(
      db,
      `INSERT INTO sessions (id, user_id, org_id, token_hash, ip_address, user_agent, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sessionId,
      userId,
      orgId,
      tokenHash,
      ipAddress,
      userAgent.slice(0, 240),
      now.toISOString(),
      now.toISOString(),
      expiresAt.toISOString()
    );
    return { sessionId, rawToken };
  }

  router.get(
    '/csrf',
    asyncHandler((req, res) => {
      const token = issueCsrfCookie(req, res, config, false);
      res.json({ csrfToken: token });
    })
  );

  router.post(
    '/register',
    asyncHandler((req, res) => {
      const ipLimit = limiter.consume(`register:ip:${req.clientIp}`, 40, 15 * 60_000);
      if (!ipLimit.allowed) {
        res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
        throw new AppError(429, 'RATE_LIMITED', '注册请求过于频繁，请稍后再试');
      }

      const body = registerSchema.parse(req.body);
      const email = body.email.toLowerCase();

      const pwCheck = validatePasswordStrength(body.password);
      if (!pwCheck.valid) {
        throw new AppError(400, 'WEAK_PASSWORD', pwCheck.reason || '密码强度不足');
      }

      const passwordHash = hashPassword(body.password);
      const now = new Date().toISOString();

      const created = runImmediateTransaction(db, () => {
        const exists = queryOne<{ id: string }>(db, 'SELECT id FROM users WHERE email = ?', email);
        if (exists) {
          throw new AppError(409, 'EMAIL_EXISTS', '该企业邮箱已注册，请直接登录');
        }

        const orgId = generateId('org');
        const userId = generateId('usr');
        execute(
          db,
          `INSERT INTO organizations (id, name, balance_cents, frozen_cents, discount_bps, status, created_at, updated_at)
           VALUES (?, ?, 0, 0, 10000, 'active', ?, ?)`,
          orgId,
          body.org_name,
          now,
          now
        );
        execute(
          db,
          `INSERT INTO users (id, org_id, email, name, password_hash, role, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'org_owner', 'active', ?, ?)`,
          userId,
          orgId,
          email,
          body.name,
          passwordHash,
          now,
          now
        );

        const user = queryOne<UserRow>(db, 'SELECT * FROM users WHERE id = ?', userId)!;
        const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', orgId)!;
        return { user, org };
      });

      const ua = String(req.headers['user-agent'] ?? '');
      const { sessionId, rawToken } = createSessionRecord(created.user.id, created.org.id, req.clientIp, ua);
      setSessionCookie(res, rawToken, config);
      const csrfToken = issueCsrfCookie(req, res, config, true);

      recordAuditLog(db, {
        orgId: created.org.id,
        userId: created.user.id,
        actorEmail: created.user.email,
        action: 'auth.register',
        resourceType: 'organization',
        resourceId: created.org.id,
        ipAddress: req.clientIp,
        userAgent: ua,
        metadata: { org_name: created.org.name, session_id: sessionId },
      });

      res.status(201).json({
        user: formatUser(created.user),
        organization: formatOrg(created.org, db),
        csrfToken,
      });
    })
  );

  router.post(
    '/login',
    asyncHandler((req, res) => {
      const body = loginSchema.parse(req.body);
      const email = body.email.toLowerCase();
      const ua = String(req.headers['user-agent'] ?? '');

      // 双维度限流：按 IP 全局防洪 + 按 (IP, 邮箱) 防定向爆破
      const ipGlobal = limiter.consume(`login:ip:${req.clientIp}`, 120, 60_000);
      if (!ipGlobal.allowed) {
        res.setHeader('Retry-After', String(ipGlobal.retryAfterSec));
        throw new AppError(429, 'RATE_LIMITED', '当前来源登录尝试过于频繁，请稍后再试');
      }

      const pairLimit = limiter.consume(`login:pair:${req.clientIp}:${email}`, 8, 60_000);
      if (!pairLimit.allowed) {
        res.setHeader('Retry-After', String(pairLimit.retryAfterSec));
        throw new AppError(429, 'RATE_LIMITED', '该账号登录尝试过于频繁，已被临时限流');
      }

      const user = queryOne<UserRow>(db, 'SELECT * FROM users WHERE email = ?', email);

      // 检查账号爆破锁定状态
      if (user?.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
        const retrySec = Math.max(1, Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        recordAuditLog(db, {
          orgId: user.org_id,
          userId: user.id,
          actorEmail: email,
          action: 'auth.login.locked',
          ipAddress: req.clientIp,
          userAgent: ua,
          status: 'failure',
        });
        throw new AppError(429, 'ACCOUNT_LOCKED', '连续密码错误次数过多，账号已临时锁定，请稍后重试');
      }

      // 无论用户是否存在均执行恒定时间密码验证，避免时序侧信道泄露用户存在性
      const validPassword = verifyPassword(body.password, user?.password_hash);
      if (!user || !validPassword || user.status !== 'active') {
        if (user) {
          const nextFails = user.failed_login_count + 1;
          const lockedUntil =
            nextFails >= MAX_FAILED_LOGINS ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString() : null;
          execute(
            db,
            'UPDATE users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?',
            nextFails,
            lockedUntil,
            new Date().toISOString(),
            user.id
          );
          recordAuditLog(db, {
            orgId: user.org_id,
            userId: user.id,
            actorEmail: email,
            action: 'auth.login.failed',
            ipAddress: req.clientIp,
            userAgent: ua,
            status: 'failure',
            metadata: { failed_count: nextFails, locked: Boolean(lockedUntil) },
          });
          if (lockedUntil) {
            res.setHeader('Retry-After', String(Math.ceil(LOCKOUT_DURATION_MS / 1000)));
            throw new AppError(429, 'ACCOUNT_LOCKED', '连续登录失败次数过多，账号已被临时锁定 15 分钟');
          }
        }
        throw new AppError(401, 'INVALID_CREDENTIALS', '邮箱或密码错误');
      }

      // TOTP 2FA 校验
      if (user.totp_enabled === 1 && user.totp_secret_enc) {
        if (!body.totp_code) {
          res.status(401).json({
            error: {
              code: 'TOTP_REQUIRED',
              message: '该账号已开启双因素认证（2FA），请输入 6 位动态验证码',
            },
            requires_2fa: true,
          });
          return;
        }
        const secret = decryptSecret(user.totp_secret_enc, config.appMasterKey);
        if (!verifyTotpCode(secret, body.totp_code)) {
          const nextFails = user.failed_login_count + 1;
          const lockedUntil =
            nextFails >= MAX_FAILED_LOGINS ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString() : null;
          execute(
            db,
            'UPDATE users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?',
            nextFails,
            lockedUntil,
            new Date().toISOString(),
            user.id
          );
          recordAuditLog(db, {
            orgId: user.org_id,
            userId: user.id,
            actorEmail: email,
            action: 'auth.login.totp_failed',
            ipAddress: req.clientIp,
            userAgent: ua,
            status: 'failure',
          });
          if (lockedUntil) {
            res.setHeader('Retry-After', String(Math.ceil(LOCKOUT_DURATION_MS / 1000)));
            throw new AppError(429, 'ACCOUNT_LOCKED', '连续动态码错误次数过多，账号已临时锁定');
          }
          throw new AppError(401, 'INVALID_TOTP_CODE', '双因素认证动态码无效或已过期');
        }
      }

      const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', user.org_id);
      if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '所属机构不存在');

      // 登录成功：清零失败计数
      execute(
        db,
        'UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
        new Date().toISOString(),
        user.id
      );

      const { sessionId, rawToken } = createSessionRecord(user.id, org.id, req.clientIp, ua);
      setSessionCookie(res, rawToken, config);
      const csrfToken = issueCsrfCookie(req, res, config, true);

      recordAuditLog(db, {
        orgId: org.id,
        userId: user.id,
        actorEmail: user.email,
        action: 'auth.login.success',
        resourceType: 'session',
        resourceId: sessionId,
        ipAddress: req.clientIp,
        userAgent: ua,
        metadata: { totp_used: user.totp_enabled === 1 },
      });

      res.json({
        user: formatUser(user),
        organization: formatOrg(org, db),
        csrfToken,
      });
    })
  );

  router.get(
    '/me',
    requireSession,
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const user = queryOne<UserRow>(db, 'SELECT * FROM users WHERE id = ?', s.userId);
      const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', s.orgId);
      if (!user || !org) {
        throw new AppError(401, 'UNAUTHORIZED', '会话已失效');
      }
      res.json({
        user: formatUser(user),
        organization: formatOrg(org, db),
        session_id: s.sessionId,
      });
    })
  );

  router.post(
    '/logout',
    requireSession,
    requireCsrfMiddleware,
    asyncHandler((req, res) => {
      const s = req.authSession!;
      execute(db, 'UPDATE sessions SET revoked_at = ? WHERE id = ?', new Date().toISOString(), s.sessionId);
      clearSessionCookie(res, config);
      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'auth.logout',
        resourceType: 'session',
        resourceId: s.sessionId,
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });
      res.json({ ok: true });
    })
  );

  router.post(
    '/logout-all',
    requireSession,
    requireCsrfMiddleware,
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const upd = execute(
        db,
        'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        new Date().toISOString(),
        s.userId
      );
      clearSessionCookie(res, config);
      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'auth.logout_all',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
        metadata: { revoked_count: upd.changes },
      });
      res.json({ ok: true, revoked_count: upd.changes });
    })
  );

  router.post(
    '/change-password',
    requireSession,
    requireCsrfMiddleware,
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = changePasswordSchema.parse(req.body);
      const pwCheck = validatePasswordStrength(body.new_password);
      if (!pwCheck.valid) {
        throw new AppError(400, 'WEAK_PASSWORD', pwCheck.reason || '新密码强度不足');
      }

      const user = queryOne<UserRow>(db, 'SELECT * FROM users WHERE id = ?', s.userId);
      if (!user || !verifyPassword(body.current_password, user.password_hash)) {
        throw new AppError(401, 'INVALID_CURRENT_PASSWORD', '当前密码不正确');
      }
      if (body.current_password === body.new_password) {
        throw new AppError(400, 'PASSWORD_UNCHANGED', '新密码不能与当前密码相同');
      }

      const now = new Date().toISOString();
      const newHash = hashPassword(body.new_password);
      const ua = String(req.headers['user-agent'] ?? '');

      // 原子更新密码 + 吊销全部旧会话（包括旧 Token），并签发全新会话 Cookie
      const rotated = runImmediateTransaction(db, () => {
        execute(db, 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', newHash, now, user.id);
        const rev = execute(
          db,
          'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
          now,
          user.id
        );
        const fresh = createSessionRecord(user.id, user.org_id, req.clientIp, ua);
        return { revokedCount: rev.changes, fresh };
      });

      setSessionCookie(res, rotated.fresh.rawToken, config);
      const csrfToken = issueCsrfCookie(req, res, config, true);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'auth.change_password',
        ipAddress: req.clientIp,
        userAgent: ua,
        metadata: { revoked_sessions: rotated.revokedCount },
      });

      res.json({
        ok: true,
        revoked_sessions: rotated.revokedCount,
        csrfToken,
      });
    })
  );

  router.post(
    '/2fa/setup',
    requireSession,
    requireCsrfMiddleware,
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const secret = generateTotpSecret();
      const enc = encryptSecret(secret, config.appMasterKey);
      execute(
        db,
        'UPDATE users SET totp_temp_secret_enc = ?, updated_at = ? WHERE id = ?',
        enc,
        new Date().toISOString(),
        s.userId
      );
      const issuer = 'PrismForge AI';
      const otpauthUrl = buildOtpAuthUrl(issuer, s.email, secret);

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'auth.2fa.setup_initiated',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({
        secret,
        otpauth_url: otpauthUrl,
        issuer,
        account: s.email,
      });
    })
  );

  router.post(
    '/2fa/verify',
    requireSession,
    requireCsrfMiddleware,
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = totpVerifySchema.parse(req.body);
      const user = queryOne<UserRow>(db, 'SELECT * FROM users WHERE id = ?', s.userId);
      if (!user || !user.totp_temp_secret_enc) {
        throw new AppError(400, 'TOTP_SETUP_REQUIRED', '请先发起双因素认证绑定初始化');
      }

      const secret = decryptSecret(user.totp_temp_secret_enc, config.appMasterKey);
      if (!verifyTotpCode(secret, body.code)) {
        throw new AppError(400, 'INVALID_TOTP_CODE', '动态验证码校验失败，请检查时间同步后重试');
      }

      execute(
        db,
        `UPDATE users
         SET totp_secret_enc = totp_temp_secret_enc, totp_temp_secret_enc = NULL,
             totp_enabled = 1, updated_at = ?
         WHERE id = ?`,
        new Date().toISOString(),
        s.userId
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'auth.2fa.enabled',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ ok: true, totp_enabled: true });
    })
  );

  router.post(
    '/2fa/disable',
    requireSession,
    requireCsrfMiddleware,
    asyncHandler((req, res) => {
      const s = req.authSession!;
      const body = totpDisableSchema.parse(req.body);
      const code = body.code || body.totp_code || '';
      const user = queryOne<UserRow>(db, 'SELECT * FROM users WHERE id = ?', s.userId);
      if (!user || !verifyPassword(body.password, user.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', '当前登录密码校验失败');
      }
      if (user.totp_enabled !== 1 || !user.totp_secret_enc) {
        throw new AppError(400, 'TOTP_NOT_ENABLED', '当前账号尚未启用双因素认证');
      }

      const secret = decryptSecret(user.totp_secret_enc, config.appMasterKey);
      if (!verifyTotpCode(secret, code)) {
        throw new AppError(400, 'INVALID_TOTP_CODE', '双因素认证动态码无效');
      }

      execute(
        db,
        `UPDATE users
         SET totp_secret_enc = NULL, totp_temp_secret_enc = NULL, totp_enabled = 0, updated_at = ?
         WHERE id = ?`,
        new Date().toISOString(),
        s.userId
      );

      recordAuditLog(db, {
        orgId: s.orgId,
        userId: s.userId,
        actorEmail: s.email,
        action: 'auth.2fa.disabled',
        ipAddress: req.clientIp,
        userAgent: String(req.headers['user-agent'] ?? ''),
      });

      res.json({ ok: true, totp_enabled: false });
    })
  );

  return router;
}

/**
 * 专属运营中心登录处理器（POST /api/admin/auth/login）：
 * - 与 /api/auth/login 共用 IP+账号双维度限流、scrypt 恒定时间密码校验与 RFC 6238 TOTP 2FA；
 * - 严格角色前置门禁：仅 role === 'admin' 且状态正常才签发 pf_session/pf_csrf；
 * - 账号不存在、密码错误或普通客户账号（role !== 'admin'）统一返回泛化 401 且绝不签发 Cookie；
 * - 记录脱敏审计日志 admin.login_failed / admin.login_success。
 */
export function createAdminLoginHandler(
  db: DatabaseSync,
  config: AppConfig,
  limiter: SlidingWindowLimiter
) {
  return asyncHandler((req, res) => {
    const body = loginSchema.parse(req.body);
    const email = body.email.toLowerCase();
    const ua = String(req.headers['user-agent'] ?? '');

    const ipGlobal = limiter.consume(`login:ip:${req.clientIp}`, 120, 60_000);
    if (!ipGlobal.allowed) {
      res.setHeader('Retry-After', String(ipGlobal.retryAfterSec));
      throw new AppError(429, 'RATE_LIMITED', '当前来源登录尝试过于频繁，请稍后再试');
    }

    const pairLimit = limiter.consume(`login:pair:${req.clientIp}:${email}`, 8, 60_000);
    if (!pairLimit.allowed) {
      res.setHeader('Retry-After', String(pairLimit.retryAfterSec));
      throw new AppError(429, 'RATE_LIMITED', '该账号登录尝试过于频繁，已被临时限流');
    }

    const user = queryOne<UserRow>(db, 'SELECT * FROM users WHERE email = ?', email);

    // 仅对真实运营账号读取并校验账号级锁定态，避免向外部暴露普通账号状态
    if (user && user.role === 'admin' && user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      const retrySec = Math.max(1, Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      recordAuditLog(db, {
        orgId: user.org_id,
        userId: user.id,
        actorEmail: email,
        action: 'admin.login_failed',
        ipAddress: req.clientIp,
        userAgent: ua,
        status: 'failure',
        metadata: { reason: 'account_locked' },
      });
      throw new AppError(429, 'ACCOUNT_LOCKED', '连续密码错误次数过多，账号已临时锁定，请稍后重试');
    }

    // 恒定时间密码校验（即便账号不存在或非运营角色也执行同等计算量）
    const validPassword = verifyPassword(body.password, user?.password_hash);
    const isAdminAllowed = Boolean(user && user.status === 'active' && user.role === 'admin' && validPassword);

    if (!isAdminAllowed || !user) {
      if (user && user.role === 'admin') {
        const nextFails = user.failed_login_count + 1;
        const lockedUntil =
          nextFails >= MAX_FAILED_LOGINS ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString() : null;
        execute(
          db,
          'UPDATE users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?',
          nextFails,
          lockedUntil,
          new Date().toISOString(),
          user.id
        );
        recordAuditLog(db, {
          orgId: user.org_id,
          userId: user.id,
          actorEmail: email,
          action: 'admin.login_failed',
          ipAddress: req.clientIp,
          userAgent: ua,
          status: 'failure',
          metadata: { failed_count: nextFails, locked: Boolean(lockedUntil) },
        });
        if (lockedUntil) {
          res.setHeader('Retry-After', String(Math.ceil(LOCKOUT_DURATION_MS / 1000)));
          throw new AppError(429, 'ACCOUNT_LOCKED', '连续登录失败次数过多，账号已被临时锁定 15 分钟');
        }
      } else {
        recordAuditLog(db, {
          orgId: null,
          userId: null,
          actorEmail: email,
          actorType: 'anonymous',
          action: 'admin.login_failed',
          ipAddress: req.clientIp,
          userAgent: ua,
          status: 'failure',
          metadata: { reason: 'invalid_or_unauthorized' },
        });
      }

      throw new AppError(401, 'INVALID_CREDENTIALS', '账号或密码错误，或无运营访问权限');
    }

    // RFC 6238 TOTP 2FA 校验（仅在确认 role === 'admin' 且密码正确后触发）
    if (user.totp_enabled === 1 && user.totp_secret_enc) {
      if (!body.totp_code) {
        res.status(401).json({
          error: {
            code: 'TOTP_REQUIRED',
            message: '该运营账号已开启双因素认证（2FA），请输入 6 位动态验证码',
          },
          requires_2fa: true,
        });
        return;
      }
      const secret = decryptSecret(user.totp_secret_enc, config.appMasterKey);
      if (!verifyTotpCode(secret, body.totp_code)) {
        const nextFails = user.failed_login_count + 1;
        const lockedUntil =
          nextFails >= MAX_FAILED_LOGINS ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString() : null;
        execute(
          db,
          'UPDATE users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?',
          nextFails,
          lockedUntil,
          new Date().toISOString(),
          user.id
        );
        recordAuditLog(db, {
          orgId: user.org_id,
          userId: user.id,
          actorEmail: email,
          action: 'admin.login_failed',
          ipAddress: req.clientIp,
          userAgent: ua,
          status: 'failure',
          metadata: { reason: 'invalid_totp', failed_count: nextFails, locked: Boolean(lockedUntil) },
        });
        if (lockedUntil) {
          res.setHeader('Retry-After', String(Math.ceil(LOCKOUT_DURATION_MS / 1000)));
          throw new AppError(429, 'ACCOUNT_LOCKED', '连续动态码错误次数过多，账号已临时锁定');
        }
        throw new AppError(401, 'INVALID_TOTP_CODE', '双因素认证动态码无效或已过期');
      }
    }

    const org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', user.org_id);
    if (!org) throw new AppError(404, 'ORG_NOT_FOUND', '所属机构不存在');

    execute(
      db,
      'UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
      new Date().toISOString(),
      user.id
    );

    const sessionId = generateId('ses');
    const rawToken = generateRandomHex(32);
    const tokenHash = sha256Hex(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);

    execute(
      db,
      `INSERT INTO sessions (id, user_id, org_id, token_hash, ip_address, user_agent, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sessionId,
      user.id,
      org.id,
      tokenHash,
      req.clientIp,
      ua.slice(0, 240),
      now.toISOString(),
      now.toISOString(),
      expiresAt.toISOString()
    );

    setSessionCookie(res, rawToken, config);
    const csrfToken = issueCsrfCookie(req, res, config, true);

    recordAuditLog(db, {
      orgId: org.id,
      userId: user.id,
      actorEmail: user.email,
      action: 'admin.login_success',
      resourceType: 'session',
      resourceId: sessionId,
      ipAddress: req.clientIp,
      userAgent: ua,
      metadata: { totp_used: user.totp_enabled === 1 },
    });

    const formattedOrg = formatOrg(org, db);
    res.json({
      user: formatUser(user),
      org: formattedOrg,
      organization: formattedOrg,
      csrfToken,
    });
  });
}
