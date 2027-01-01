import crypto from 'node:crypto';

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

// Dummy hash used to equalize timing when email does not exist on login
const DUMMY_SALT = '0123456789abcdef0123456789abcdef';
const DUMMY_HASH_HEX = crypto.scryptSync('Dummy#TimingEqualizer2026!', DUMMY_SALT, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

export function generateRandomHex(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hmacSha256Hex(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function validatePasswordStrength(password: string): { valid: boolean; reason?: string } {
  if (typeof password !== 'string' || password.length < 10) {
    return { valid: false, reason: '密码长度不能少于 10 位' };
  }
  if (password.length > 128) {
    return { valid: false, reason: '密码长度不能超过 128 位' };
  }
  if (!/[A-Z]/.test(password)) {
    return { valid: false, reason: '密码必须包含至少一个大写字母' };
  }
  if (!/[a-z]/.test(password)) {
    return { valid: false, reason: '密码必须包含至少一个小写字母' };
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, reason: '密码必须包含至少一个数字' };
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return { valid: false, reason: '密码必须包含至少一个特殊字符' };
  }
  return { valid: true };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string | null | undefined): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt$')) {
    // Timing-equalized dummy check
    const dummyDerived = crypto.scryptSync(password, DUMMY_SALT, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    const dummyRef = Buffer.from(DUMMY_HASH_HEX, 'hex');
    crypto.timingSafeEqual(dummyDerived, dummyRef);
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;

  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length, SCRYPT_PARAMS);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * 使用 AES-256-GCM 加密敏感字段（上游 API Key、TOTP 密钥、Webhook 签名密钥）
 */
export function encryptSecret(plaintext: string, masterKey: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptSecret(encoded: string, masterKey: Buffer): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('密文格式无效');
  }
  const iv = Buffer.from(parts[1], 'hex');
  const authTag = Buffer.from(parts[2], 'hex');
  const ciphertext = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
  decipher.setAuthTag(authTag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plain.toString('utf8');
}

export function getStableMediaExpiry(
  nowSec = Math.floor(Date.now() / 1000),
  bucketSec = 21600
): number {
  return Math.ceil(nowSec / bucketSec) * bucketSec + bucketSec;
}

export function signMediaToken(
  secret: string,
  jobId: string,
  filename: string,
  expiresUnixSec: number
): string {
  return hmacSha256Hex(secret, `media:${jobId}:${filename}:${expiresUnixSec}`);
}

export function buildSignedMediaUrls(
  secretOrConfig: string | { mediaSigningSecret: string },
  jobId: string,
  filename: string,
  thumbWidth = 480
): { url: string; thumbUrl: string } {
  const secret =
    typeof secretOrConfig === 'string' ? secretOrConfig : secretOrConfig.mediaSigningSecret;
  const exp = getStableMediaExpiry();
  const sig = signMediaToken(secret, jobId, filename, exp);
  const url = `/api/media/${jobId}/${filename}?exp=${exp}&sig=${sig}`;
  const thumbUrl = `${url}&variant=thumb&w=${thumbWidth}`;
  return { url, thumbUrl };
}

export function verifyMediaToken(
  secret: string,
  jobId: string,
  filename: string,
  expiresUnixSec: number,
  sig: string
): boolean {
  if (!Number.isFinite(expiresUnixSec) || expiresUnixSec < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = signMediaToken(secret, jobId, filename, expiresUnixSec);
  return timingSafeEqualStr(expected, sig);
}

export function signSandboxPayment(
  secret: string,
  orderId: string,
  orgId: string,
  amountCents: number,
  timestampSec: number
): string {
  return hmacSha256Hex(secret, `sandbox_pay:${orderId}:${orgId}:${amountCents}:${timestampSec}`);
}

export function verifySandboxPayment(
  secret: string,
  orderId: string,
  orgId: string,
  amountCents: number,
  timestampSec: number,
  signature: string
): boolean {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > 1800) {
    return false;
  }
  const expected = signSandboxPayment(secret, orderId, orgId, amountCents, timestampSec);
  return timingSafeEqualStr(expected, signature);
}
