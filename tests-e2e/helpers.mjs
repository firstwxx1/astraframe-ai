/**
 * PrismForge AI — E2E 安全攻防与高并发计费验证公共辅助库
 * 零外部依赖，仅使用 Node 24 原生 fetch / node:crypto / node:assert
 */

import crypto from 'node:crypto';
import assert from 'node:assert/strict';

export const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');

export const SEED_ADMIN = {
  email: process.env.ADMIN_EMAIL || 'admin@prismforge.ai',
  password: process.env.ADMIN_PASSWORD || 'Admin#Prism2026!',
};

export const SEED_ORG = {
  email: process.env.ORG_EMAIL || 'org@stellar-media.cn',
  password: process.env.ORG_PASSWORD || 'Org#Stellar2026!',
};

/**
 * 简单 CookieJar + CSRF Token 自动管理客户端
 * 支持显式禁用/篡改 CSRF Token 以执行 CSRF 攻防验证
 */
export class SessionClient {
  constructor(baseUrl = BASE_URL) {
    this.baseUrl = baseUrl;
    /** @type {Map<string, string>} */
    this.cookies = new Map();
    /** @type {string[]} */
    this.lastSetCookies = [];
    this.csrfToken = null;
  }

  /**
   * 解析响应中的所有 Set-Cookie 头并更新本地 CookieJar
   * @param {Response} res
   */
  captureCookies(res) {
    const rawList =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')]
          : [];
    this.lastSetCookies = rawList;
    for (const raw of rawList) {
      const firstPart = raw.split(';')[0] || '';
      const eqIdx = firstPart.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      if (!val || /max-age=0/i.test(raw) || /expires=Thu, 01 Jan 1970/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
      if (name === 'pf_csrf' && val) {
        this.csrfToken = decodeURIComponent(val);
      }
    }
  }

  cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  /**
   * 显式拉取 CSRF Cookie & Token
   */
  async ensureCsrf() {
    const res = await this.request('GET', '/api/auth/csrf', { autoCsrf: false });
    if (res.json?.csrfToken) {
      this.csrfToken = res.json.csrfToken;
    } else if (res.json?.token) {
      this.csrfToken = res.json.token;
    } else if (res.json?.data?.csrfToken) {
      this.csrfToken = res.json.data.csrfToken;
    } else if (this.cookies.has('pf_csrf')) {
      this.csrfToken = decodeURIComponent(this.cookies.get('pf_csrf'));
    }
    return this.csrfToken;
  }

  /**
   * 发起 HTTP 请求并返回 { status, headers, text, json, setCookies }
   * @param {string} method
   * @param {string} path
   * @param {object} [opts]
   */
  async request(method, path, opts = {}) {
    const {
      body,
      headers = {},
      autoCsrf = true,
      csrfOverride,
      omitCookie = false,
      bearerToken,
      rawBody,
    } = opts;

    const upperMethod = method.toUpperCase();
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(upperMethod);

    if (isWrite && autoCsrf && csrfOverride === undefined && !bearerToken && !this.csrfToken) {
      await this.ensureCsrf();
    }

    /** @type {Record<string, string>} */
    const reqHeaders = { ...headers };

    if (!omitCookie) {
      const ch = this.cookieHeader();
      if (ch) reqHeaders['Cookie'] = ch;
    }

    if (bearerToken) {
      reqHeaders['Authorization'] = `Bearer ${bearerToken}`;
    }

    if (isWrite && !bearerToken) {
      if (csrfOverride === null) {
        delete reqHeaders['X-CSRF-Token'];
      } else if (typeof csrfOverride === 'string') {
        reqHeaders['X-CSRF-Token'] = csrfOverride;
      } else if (autoCsrf && this.csrfToken) {
        reqHeaders['X-CSRF-Token'] = this.csrfToken;
      }
    }

    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders['Content-Type'] = 'application/json';
    }

    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method: upperMethod,
      headers: reqHeaders,
      body: payload,
      redirect: 'manual',
    });

    this.captureCookies(res);
    const rawBytes = Buffer.from(await res.arrayBuffer());
    const text = rawBytes.toString('utf8');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      setCookies: [...this.lastSetCookies],
      rawBytes,
      text,
      json,
    };
  }

  /**
   * 克隆当前会话 Cookie（模拟同一用户或测试旧会话）
   */
  cloneSession() {
    const c = new SessionClient(this.baseUrl);
    for (const [k, v] of this.cookies.entries()) {
      c.cookies.set(k, v);
    }
    c.csrfToken = this.csrfToken;
    return c;
  }
}

/**
 * 标准 RFC 4648 Base32 解码（用于 TOTP 密钥）
 * @param {string} input
 * @returns {Buffer}
 */
export function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = String(input).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * 标准 RFC 6238 TOTP 动态口令生成器 (HMAC-SHA1, 6 位, 30 秒步长)
 * @param {string} base32Secret
 * @param {number} [timestampMs]
 * @param {number} [stepSeconds]
 * @param {number} [digits]
 * @returns {string}
 */
export function generateTotp(
  base32Secret,
  timestampMs = Date.now(),
  stepSeconds = 30,
  digits = 6,
) {
  const key = base32Decode(base32Secret);
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);

  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    10 ** digits;

  return String(code).padStart(digits, '0');
}

/**
 * 生成唯一的测试邮箱与后缀，支持重复执行测试无冲突
 */
export function uniqueTag(prefix = 'sec') {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

export function uniqueEmail(prefix = 'org') {
  return `${uniqueTag(prefix)}@audit-prismforge.test`;
}

/**
 * 等待异步条件就绪（用于轮询视频任务状态）
 */
export async function pollUntil(fn, { timeoutMs = 15000, intervalMs = 300, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal && lastVal.done) return lastVal.value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`轮询超时 (${timeoutMs}ms): ${label}, 最后一次返回: ${JSON.stringify(lastVal)}`);
}

/**
 * 提取响应载荷（兼容直接返回对象或 { data: ... } 包裹格式）
 */
export function unwrap(json) {
  if (json && typeof json === 'object' && 'data' in json && json.data !== undefined && !Array.isArray(json)) {
    return json.data;
  }
  return json;
}

/**
 * 服务端计费公式参考实现（整数「分」cents，向上取整）
 */
export const IMAGE_RES_MULTIPLIER = {
  '1024x1024': 1.0,
  '1536x1536': 1.5,
  '2048x2048': 2.0,
};

export const VIDEO_RES_MULTIPLIER = {
  '720p': 1.0,
  '1080p': 1.5,
  '4K': 2.5,
};

export function calcExpectedImageCents(pricePerUnitCents, resolution, count, discountBps = 10000) {
  const mult = IMAGE_RES_MULTIPLIER[resolution];
  assert.ok(mult !== undefined, `未知图像分辨率: ${resolution}`);
  const unitCents = Math.ceil(pricePerUnitCents * mult);
  const rawCents = unitCents * count;
  return Math.ceil((rawCents * discountBps) / 10000);
}

export function calcExpectedVideoCents(pricePerUnitCents, resolution, durationSeconds, discountBps = 10000) {
  const mult = VIDEO_RES_MULTIPLIER[resolution];
  assert.ok(mult !== undefined, `未知视频分辨率: ${resolution}`);
  const unitCents = Math.ceil(pricePerUnitCents * mult);
  const rawCents = unitCents * durationSeconds;
  return Math.ceil((rawCents * discountBps) / 10000);
}

export const STRONG_PW_1 = 'Audit#Pass2026!A';
export const STRONG_PW_2 = 'Audit#NewPass2026!B';

/**
 * 注册新机构并返回客户端与身份元数据
 */
export async function registerOrg(prefix = 'qa', password = STRONG_PW_1) {
  const client = new SessionClient();
  await client.ensureCsrf();
  const email = uniqueEmail(prefix);
  const orgName = `QA机构-${uniqueTag(prefix)}`;
  const res = await client.request('POST', '/api/auth/register', {
    body: {
      email,
      password,
      name: `负责人-${prefix}`,
      org_name: orgName,
    },
  });
  return {
    client,
    email,
    password,
    orgName,
    res,
    user: res.json?.user,
    org: res.json?.organization,
  };
}

let cachedAdminSession = null;

/**
 * 以超级管理员账号登录并返回已认证会话客户端（进程内复用会话，避免高频重复登录触发登录频控）
 */
export async function loginAdmin(forceFresh = false) {
  if (!forceFresh && cachedAdminSession) {
    return cachedAdminSession.cloneSession();
  }
  const admin = new SessionClient();
  await admin.ensureCsrf();
  const res = await admin.request('POST', '/api/auth/login', {
    body: { email: SEED_ADMIN.email, password: SEED_ADMIN.password },
  });
  assert.equal(res.status, 200, `管理员登录失败: ${res.status} ${res.text}`);
  cachedAdminSession = admin.cloneSession();
  return admin;
}

/**
 * 管理员给指定机构人工调账并断言成功
 */
export async function adminAdjustBalance(admin, orgId, amountCents, reason = 'QA测试调账') {
  const res = await admin.request('POST', `/api/admin/orgs/${orgId}/adjust-balance`, {
    body: { amount_cents: amountCents, reason },
  });
  assert.equal(res.status, 200, `管理员调账应返回 200，实际 ${res.status}: ${res.text}`);
  return res.json;
}

/**
 * 创建 API Key 并返回 { apiKey, plainKey }
 */
export async function createApiKey(client, payload = {}) {
  const res = await client.request('POST', '/api/console/keys', {
    body: {
      name: payload.name || `key-${uniqueTag('k')}`,
      scopes: payload.scopes || ['images:generate', 'videos:generate', 'billing:read'],
      rate_limit_rpm: payload.rate_limit_rpm ?? 120,
      monthly_limit_cents: payload.monthly_limit_cents ?? null,
      allowed_ips: payload.allowed_ips ?? [],
    },
  });
  assert.equal(res.status, 201, `创建 API Key 应返回 201，实际 ${res.status}: ${res.text}`);
  assert.ok(res.json?.plain_key?.startsWith('pf_live_'), `plain_key 必须以 pf_live_ 开头: ${res.text}`);
  return { apiKey: res.json.api_key, plainKey: res.json.plain_key };
}

/**
 * 读取当前已上架模型定价映射
 */
export async function fetchModelsMap() {
  const client = new SessionClient();
  const res = await client.request('GET', '/api/public/models', { autoCsrf: false });
  assert.equal(res.status, 200, `获取公开模型列表失败: ${res.status} ${res.text}`);
  const models = res.json?.models || [];
  assert.ok(models.length >= 6, `至少应预置 6 款模型，实际 ${models.length}`);
  const map = new Map();
  for (const m of models) map.set(m.id, m);
  return map;
}
