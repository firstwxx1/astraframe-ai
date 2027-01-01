import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AppConfig {
  host: string;
  port: number;
  nodeEnv: string;
  dbPath: string;
  mediaDir: string;
  webDistDir: string;
  appMasterKey: Buffer;
  sandboxPaySecret: string;
  mediaSigningSecret: string;
  trustProxy: boolean;
  cookieSecure: boolean;
  allowDemoAccounts: boolean;
  allowSandboxPay: boolean;
  redeemOnlyMode: boolean;
  adminInitEmail: string | null;
  adminInitPassword: string | null;
  videoJobStepDelayMs: number;
  desktopLatestVersion: string;
  desktopMinVersion: string;
  desktopDownloadUrl: string;
  desktopReleaseNotes: string;
  desktopForceUpdate: boolean;
}

export interface PartialAppConfig {
  host?: string;
  port?: number;
  nodeEnv?: string;
  dbPath?: string;
  mediaDir?: string;
  webDistDir?: string;
  appMasterKey?: Buffer | string;
  sandboxPaySecret?: string;
  mediaSigningSecret?: string;
  trustProxy?: boolean;
  cookieSecure?: boolean;
  allowDemoAccounts?: boolean;
  allowSandboxPay?: boolean;
  redeemOnlyMode?: boolean;
  adminInitEmail?: string | null;
  adminInitPassword?: string | null;
  videoJobStepDelayMs?: number;
  desktopLatestVersion?: string;
  desktopMinVersion?: string;
  desktopDownloadUrl?: string;
  desktopReleaseNotes?: string;
  desktopForceUpdate?: boolean;
  skipDotEnv?: boolean;
}

export const DEFAULT_DESKTOP_LATEST_VERSION = '1.0.2';
export const DEFAULT_DESKTOP_MIN_VERSION = '1.0.0';
export const DEFAULT_DESKTOP_DOWNLOAD_URL = 'https://your-domain.example.com/';
export const DEFAULT_DESKTOP_RELEASE_NOTES =
  '1. 大幅精简安装包与安装后体积，移除启动阻塞，打开更快；\n2. 新增断网重试页、中文右键菜单、下载进度与一键打开目录；\n3. 记忆窗口大小位置、新增自动更新提示与简体中文安装向导。';

export function sanitizeDesktopDownloadUrl(raw: string | undefined): string {
  if (typeof raw !== 'string') return DEFAULT_DESKTOP_DOWNLOAD_URL;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return DEFAULT_DESKTOP_DOWNLOAD_URL;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.href;
    }
  } catch {
    // 非法 URL 一律回落至官网默认下载地址
  }
  return DEFAULT_DESKTOP_DOWNLOAD_URL;
}

function loadDotEnvIfPresent(rootDir: string): void {
  const envFile = path.join(rootDir, '.env');
  if (!fs.existsSync(envFile)) return;
  const raw = fs.readFileSync(envFile, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

interface PersistedSecrets {
  appMasterKeyHex: string;
  sandboxPaySecret: string;
  mediaSigningSecret: string;
}

function loadOrGenerateRuntimeSecrets(dataDir: string, isMemoryDb: boolean): PersistedSecrets {
  if (isMemoryDb) {
    return {
      appMasterKeyHex: crypto.randomBytes(32).toString('hex'),
      sandboxPaySecret: crypto.randomBytes(32).toString('hex'),
      mediaSigningSecret: crypto.randomBytes(32).toString('hex'),
    };
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const secretsPath = path.join(dataDir, '.runtime-secrets.json');
  if (fs.existsSync(secretsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) as Partial<PersistedSecrets>;
      if (
        typeof parsed.appMasterKeyHex === 'string' &&
        parsed.appMasterKeyHex.length === 64 &&
        typeof parsed.sandboxPaySecret === 'string' &&
        parsed.sandboxPaySecret.length >= 32 &&
        typeof parsed.mediaSigningSecret === 'string' &&
        parsed.mediaSigningSecret.length >= 32
      ) {
        return parsed as PersistedSecrets;
      }
    } catch {
      // Regenerate below if corrupted
    }
  }

  const generated: PersistedSecrets = {
    appMasterKeyHex: crypto.randomBytes(32).toString('hex'),
    sandboxPaySecret: crypto.randomBytes(32).toString('hex'),
    mediaSigningSecret: crypto.randomBytes(32).toString('hex'),
  };
  fs.writeFileSync(secretsPath, JSON.stringify(generated, null, 2), { mode: 0o600 });
  return generated;
}

function parseMasterKey(input: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(input)) {
    return Buffer.from(input, 'hex');
  }
  return crypto.createHash('sha256').update(input, 'utf8').digest();
}

function parseBoolEnv(raw: string | undefined, defaultVal: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultVal;
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'true' || lowered === '1') return true;
  if (lowered === 'false' || lowered === '0') return false;
  return defaultVal;
}

function isStrongSecret(val: string | undefined): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (trimmed.length < 32) return false;
  // 拒绝纯重复字符等极低熵占位值
  if (new Set(trimmed).size < 6) return false;
  return true;
}

export function resolveConfig(overrides: PartialAppConfig = {}): AppConfig {
  const rootDir = process.cwd();
  if (!overrides.skipDotEnv) {
    loadDotEnvIfPresent(rootDir);
  }

  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const isProd = nodeEnv === 'production';

  const allowDemoAccounts =
    overrides.allowDemoAccounts !== undefined
      ? overrides.allowDemoAccounts
      : parseBoolEnv(process.env.ALLOW_DEMO_ACCOUNTS, !isProd);

  const allowSandboxPay =
    overrides.allowSandboxPay !== undefined
      ? overrides.allowSandboxPay
      : parseBoolEnv(process.env.ALLOW_SANDBOX_PAY, !isProd);

  const redeemOnlyMode =
    overrides.redeemOnlyMode !== undefined
      ? overrides.redeemOnlyMode
      : parseBoolEnv(process.env.REDEEM_ONLY_MODE, isProd);

  const cookieSecure =
    overrides.cookieSecure !== undefined
      ? overrides.cookieSecure
      : parseBoolEnv(process.env.COOKIE_SECURE, isProd);

  const trustProxy =
    overrides.trustProxy !== undefined
      ? overrides.trustProxy
      : parseBoolEnv(process.env.TRUST_PROXY, false);

  const dbPath = overrides.dbPath ?? process.env.DB_PATH ?? path.join(rootDir, 'server', 'data', 'prismforge.db');
  const isMemoryDb = dbPath === ':memory:';
  const dataDir = isMemoryDb ? path.join(rootDir, 'server', 'data') : path.dirname(path.resolve(dbPath));
  const mediaDir = overrides.mediaDir ?? process.env.MEDIA_DIR ?? path.join(rootDir, 'server', 'data', 'media');
  const webDistDir = overrides.webDistDir ?? path.join(rootDir, 'web', 'dist');

  let appMasterKey: Buffer;
  let mediaSigningSecret: string;
  let sandboxPaySecret: string;

  if (isProd) {
    // 生产模式严格 fail-fast：必须显式提供强随机 APP_MASTER_KEY 与 MEDIA_SIGNING_SECRET（>= 32 字符）
    const masterOverride = overrides.appMasterKey;
    const masterEnv = process.env.APP_MASTER_KEY?.trim();

    if (Buffer.isBuffer(masterOverride)) {
      if (masterOverride.length < 32) {
        throw new Error('生产模式启动中止：APP_MASTER_KEY 长度必须至少为 32 字节');
      }
      appMasterKey = masterOverride;
    } else {
      const masterStr = typeof masterOverride === 'string' ? masterOverride.trim() : masterEnv;
      if (!isStrongSecret(masterStr)) {
        throw new Error('生产模式启动中止：必须提供至少 32 字符高熵环境变量 APP_MASTER_KEY');
      }
      appMasterKey = parseMasterKey(masterStr);
    }

    const mediaSecretCandidate =
      overrides.mediaSigningSecret !== undefined
        ? overrides.mediaSigningSecret.trim()
        : process.env.MEDIA_SIGNING_SECRET?.trim();
    if (!isStrongSecret(mediaSecretCandidate)) {
      throw new Error('生产模式启动中止：必须提供至少 32 字符高熵环境变量 MEDIA_SIGNING_SECRET');
    }
    mediaSigningSecret = mediaSecretCandidate;

    const sandboxSecretCandidate =
      overrides.sandboxPaySecret !== undefined
        ? overrides.sandboxPaySecret.trim()
        : process.env.SANDBOX_PAY_SECRET?.trim();
    if (allowSandboxPay && !isStrongSecret(sandboxSecretCandidate)) {
      throw new Error('生产模式启动中止：开启沙箱支付时必须提供至少 32 字符高熵 SANDBOX_PAY_SECRET');
    }
    sandboxPaySecret = isStrongSecret(sandboxSecretCandidate)
      ? sandboxSecretCandidate
      : crypto.randomBytes(32).toString('hex');
  } else {
    const runtimeSecrets = loadOrGenerateRuntimeSecrets(dataDir, isMemoryDb);
    const masterOverride = overrides.appMasterKey;
    const masterEnv = process.env.APP_MASTER_KEY?.trim();

    if (Buffer.isBuffer(masterOverride)) {
      appMasterKey = masterOverride;
    } else if (typeof masterOverride === 'string' && masterOverride.trim()) {
      appMasterKey = parseMasterKey(masterOverride.trim());
    } else if (masterEnv) {
      appMasterKey = parseMasterKey(masterEnv);
    } else {
      appMasterKey = Buffer.from(runtimeSecrets.appMasterKeyHex, 'hex');
    }

    mediaSigningSecret =
      overrides.mediaSigningSecret ??
      (process.env.MEDIA_SIGNING_SECRET?.trim() || runtimeSecrets.mediaSigningSecret);
    sandboxPaySecret =
      overrides.sandboxPaySecret ??
      (process.env.SANDBOX_PAY_SECRET?.trim() || runtimeSecrets.sandboxPaySecret);
  }

  const adminInitEmailRaw =
    overrides.adminInitEmail !== undefined
      ? overrides.adminInitEmail
      : process.env.ADMIN_INIT_EMAIL?.trim() || null;
  const adminInitPasswordRaw =
    overrides.adminInitPassword !== undefined
      ? overrides.adminInitPassword
      : process.env.ADMIN_INIT_PASSWORD?.trim() || null;

  const desktopLatestVersion =
    (overrides.desktopLatestVersion !== undefined
      ? overrides.desktopLatestVersion.trim()
      : process.env.DESKTOP_LATEST_VERSION?.trim()) || DEFAULT_DESKTOP_LATEST_VERSION;

  const desktopMinVersion =
    (overrides.desktopMinVersion !== undefined
      ? overrides.desktopMinVersion.trim()
      : process.env.DESKTOP_MIN_VERSION?.trim()) || DEFAULT_DESKTOP_MIN_VERSION;

  const desktopDownloadUrl = sanitizeDesktopDownloadUrl(
    overrides.desktopDownloadUrl !== undefined
      ? overrides.desktopDownloadUrl
      : process.env.DESKTOP_DOWNLOAD_URL
  );

  const desktopReleaseNotesRaw =
    overrides.desktopReleaseNotes !== undefined
      ? overrides.desktopReleaseNotes.trim()
      : process.env.DESKTOP_RELEASE_NOTES?.trim().replace(/\\n/g, '\n');
  const desktopReleaseNotes = desktopReleaseNotesRaw || DEFAULT_DESKTOP_RELEASE_NOTES;

  const desktopForceUpdate =
    overrides.desktopForceUpdate !== undefined
      ? overrides.desktopForceUpdate
      : parseBoolEnv(process.env.DESKTOP_FORCE_UPDATE, false);

  return {
    host: overrides.host ?? process.env.HOST ?? '127.0.0.1',
    port: overrides.port ?? Number(process.env.PORT ?? 4000),
    nodeEnv,
    dbPath,
    mediaDir: path.resolve(mediaDir),
    webDistDir: path.resolve(webDistDir),
    appMasterKey,
    sandboxPaySecret,
    mediaSigningSecret,
    trustProxy,
    cookieSecure,
    allowDemoAccounts,
    allowSandboxPay: redeemOnlyMode ? false : allowSandboxPay,
    redeemOnlyMode,
    adminInitEmail: adminInitEmailRaw ? adminInitEmailRaw.toLowerCase() : null,
    adminInitPassword: adminInitPasswordRaw,
    videoJobStepDelayMs: overrides.videoJobStepDelayMs ?? Number(process.env.VIDEO_JOB_STEP_DELAY_MS ?? 350),
    desktopLatestVersion,
    desktopMinVersion,
    desktopDownloadUrl,
    desktopReleaseNotes,
    desktopForceUpdate,
  };
}
