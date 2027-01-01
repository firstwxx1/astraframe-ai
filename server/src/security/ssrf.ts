import dns from 'node:dns/promises';
import net from 'node:net';

export interface SsrfCheckResult {
  allowed: boolean;
  reason?: string;
  normalizedUrl?: string;
  resolvedIps?: string[];
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}

const BLOCKED_IPV4_RANGES: Array<[number, number]> = [
  // 0.0.0.0/8 (unspecified / current network)
  [0x00000000, 0x00ffffff],
  // 10.0.0.0/8 (RFC1918)
  [0x0a000000, 0x0affffff],
  // 100.64.0.0/10 (CGNAT RFC6598)
  [0x64400000, 0x647fffff],
  // 127.0.0.0/8 (loopback)
  [0x7f000000, 0x7fffffff],
  // 169.254.0.0/16 (link-local & cloud metadata)
  [0xa9fe0000, 0xa9feffff],
  // 172.16.0.0/12 (RFC1918)
  [0xac100000, 0xac1fffff],
  // 192.0.0.0/24 (IETF protocol)
  [0xc0000000, 0xc00000ff],
  // 192.0.2.0/24 (TEST-NET-1)
  [0xc0000200, 0xc00002ff],
  // 192.168.0.0/16 (RFC1918)
  [0xc0a80000, 0xc0a8ffff],
  // 198.18.0.0/15 (benchmarking)
  [0xc6120000, 0xc613ffff],
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  [0xe0000000, 0xffffffff],
];

export function isBlockedIpv4(ip: string): boolean {
  const num = ipv4ToUint32(ip);
  if (num === null) return true;
  for (const [start, end] of BLOCKED_IPV4_RANGES) {
    if (num >= start && num <= end) return true;
  }
  return false;
}

function expandIpv6(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  // Handle IPv4-embedded suffix like ::ffff:127.0.0.1
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4Part = addr.slice(lastColon + 1);
    const v4 = ipv4ToUint32(v4Part);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(parseInt(tok, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const groups = parseGroups(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(halves[0]);
  const right = parseGroups(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true;

  const allZero = groups.every((g) => g === 0);
  // ::/128 (unspecified)
  if (allZero) return true;

  // ::1/128 (loopback)
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix embedding IPv4)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // fc00::/7 (unique local address: fc00..fdff)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local: fe80..febf)
  if ((groups[0] & 0xffc0) === 0xfe80) return true;

  // fec0::/10 (deprecated site-local)
  if ((groups[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (multicast)
  if ((groups[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isBlockedIpv4(clean);
  if (version === 6) return isBlockedIpv6(clean);
  return true;
}

function getAllowedPrivateUpstreamHosts(): Set<string> {
  return new Set(
    String(process.env.PRISM_ALLOWED_UPSTREAM_HOSTS || '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean)
  );
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'broadcasthost',
]);

/**
 * 严格 SSRF URL 安全校验：
 * 1. 仅允许 http/https 协议，禁止内嵌用户名密码
 * 2. 拦截 localhost、.local/.internal/.localhost 等内网域名
 * 3. 拦截所有私有/环回/链路本地/云元数据 IPv4 与 IPv6 地址段
 * 4. DNS 解析校验，拦截解析到私有地址的域名（防 DNS 重绑定/本地映射绕过）
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options: { requireDnsSuccess?: boolean; allowPrivateHosts?: boolean } = {}
): Promise<SsrfCheckResult> {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0 || rawUrl.length > 2048) {
    return { allowed: false, reason: 'URL 格式无效或超过长度限制' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, reason: 'URL 语法不合法' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: '仅允许 http 或 https 协议' };
  }

  if (parsed.username || parsed.password) {
    return { allowed: false, reason: '禁止在目标 URL 中携带凭证信息' };
  }

  const rawHost = parsed.hostname.toLowerCase();
  const hostNoBrackets = rawHost.replace(/^\[|\]$/g, '');

  if (!hostNoBrackets) {
    return { allowed: false, reason: '目标主机名为空' };
  }

  if (options.allowPrivateHosts === true) {
    const hostWithPort = parsed.port ? `${hostNoBrackets}:${parsed.port}` : hostNoBrackets;
    if (getAllowedPrivateUpstreamHosts().has(hostWithPort.toLowerCase())) {
      return { allowed: true, normalizedUrl: parsed.toString(), resolvedIps: [hostNoBrackets] };
    }
  }

  if (
    BLOCKED_HOSTNAMES.has(hostNoBrackets) ||
    hostNoBrackets.endsWith('.localhost') ||
    hostNoBrackets.endsWith('.local') ||
    hostNoBrackets.endsWith('.internal') ||
    hostNoBrackets.endsWith('.localdomain')
  ) {
    return { allowed: false, reason: '禁止访问本地或内网主机地址（SSRF 防护）' };
  }

  const ipVersion = net.isIP(hostNoBrackets);
  if (ipVersion !== 0) {
    if (isBlockedIp(hostNoBrackets)) {
      return { allowed: false, reason: '禁止访问内网、环回或保留 IP 地址段（SSRF 防护）' };
    }
    return { allowed: true, normalizedUrl: parsed.toString(), resolvedIps: [hostNoBrackets] };
  }

  // Must look like a valid multi-label domain name (blocks single-label internal hostnames like "redis" or "metadata")
  if (!hostNoBrackets.includes('.') || hostNoBrackets.endsWith('.')) {
    return { allowed: false, reason: '目标主机必须为合法公网域名' };
  }

  try {
    const records = await dns.lookup(hostNoBrackets, { all: true, verbatim: true });
    if (records.length === 0) {
      if (options.requireDnsSuccess) {
        return { allowed: false, reason: '目标域名无法解析' };
      }
      return { allowed: true, normalizedUrl: parsed.toString(), resolvedIps: [] };
    }
    const ips: string[] = [];
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        return { allowed: false, reason: '目标域名解析至受限内网 IP 地址（SSRF 防护）' };
      }
      ips.push(rec.address);
    }
    return { allowed: true, normalizedUrl: parsed.toString(), resolvedIps: ips };
  } catch {
    if (options.requireDnsSuccess) {
      return { allowed: false, reason: '目标域名 DNS 解析失败，已中止出站请求' };
    }
    // Allow saving syntactically valid public domains in offline/air-gapped test environments;
    // actual outbound dispatch always sets requireDnsSuccess: true.
    return { allowed: true, normalizedUrl: parsed.toString(), resolvedIps: [] };
  }
}
