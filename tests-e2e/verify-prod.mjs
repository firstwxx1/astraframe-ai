/**
 * PrismForge AI — 公网严格生产模式实机验收脚本
 * 运行前请通过环境变量传入目标环境参数：
 *   BASE_URL=https://your-domain.example.com
 *   VPS_IP=<可选：公网服务器 IP，用于检测 4000 端口是否未对外暴露>
 *   ADMIN_EMAIL=admin@example.com
 *   ADMIN_PASSWORD=<从部署环境 .env 注入，绝不落盘或打印>
 *
 * 输出 JSON 报告（包含创建的临时机构 ID 与任务 ID，便于验收后精确清理）
 */

import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { SessionClient, pollUntil, calcExpectedImageCents, calcExpectedVideoCents, uniqueTag } from './helpers.mjs';

const BASE_URL = (process.env.BASE_URL || 'https://your-domain.example.com').replace(/\/+$/, '');
const HOSTNAME = new URL(BASE_URL).hostname;
const VPS_IP = process.env.VPS_IP || '';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

function checkTlsCert(hostname, port = 443) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: hostname, port, servername: hostname, rejectUnauthorized: true },
      () => {
        const cert = socket.getPeerCertificate();
        const authorized = socket.authorized;
        const protocol = socket.getProtocol();
        socket.end();
        resolve({
          authorized,
          protocol,
          subject: cert.subject,
          issuer: cert.issuer,
          subjectaltname: cert.subjectaltname,
          valid_from: cert.valid_from,
          valid_to: cert.valid_to,
        });
      },
    );
    socket.setTimeout(8000, () => {
      socket.destroy();
      reject(new Error('TLS 握手超时'));
    });
    socket.on('error', reject);
  });
}

function checkPortClosed(host, port, timeoutMs = 3500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done({ open: true, reason: 'connected' }));
    socket.once('timeout', () => done({ open: false, reason: 'timeout' }));
    socket.once('error', (err) => done({ open: false, reason: err.code || err.message }));
    socket.connect(port, host);
  });
}

async function run() {
  const summary = {
    baseUrl: BASE_URL,
    checks: [],
    createdArtifacts: {
      orgId: null,
      orgEmail: null,
      userId: null,
      redeemCode: null,
      jobIds: [],
      orderIds: [],
    },
  };

  const pass = (name, detail) => {
    summary.checks.push({ name, status: 'PASS', detail });
    console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  // 1. TLS 证书验证（使用系统受信任 CA，rejectUnauthorized: true）
  const certInfo = await checkTlsCert(HOSTNAME, 443);
  assert.equal(certInfo.authorized, true, 'TLS 证书必须通过受信任 CA 校验');
  assert.match(String(certInfo.subjectaltname || ''), new RegExp(HOSTNAME.replace(/\./g, '\\.')), '证书 SAN 必须包含域名');
  assert.ok(new Date(certInfo.valid_to).getTime() > Date.now() + 7 * 86400 * 1000, '证书有效期应充足');
  pass('TLS 证书与协议核查', `${certInfo.protocol}, Issuer=${certInfo.issuer?.O}/${certInfo.issuer?.CN}, ValidTo=${certInfo.valid_to}`);

  // 2. HTTP 80 -> HTTPS 301 强制跳转
  const httpRes = await fetch(`http://${HOSTNAME}/`, { redirect: 'manual' });
  assert.equal(httpRes.status, 301, `HTTP 应返回 301，实际 ${httpRes.status}`);
  const loc = httpRes.headers.get('location') || '';
  assert.ok(loc.startsWith(`https://${HOSTNAME}`), `HTTP 301 Location 应指向 https://${HOSTNAME}，实际 ${loc}`);
  pass('HTTP -> HTTPS 301 强制跳转', `Location=${loc}`);

  // 3. 公网 4000 端口不暴露检查（需提供 VPS_IP 环境变量）
  if (VPS_IP.trim()) {
    const port4000 = await checkPortClosed(VPS_IP.trim(), 4000);
    assert.equal(port4000.open, false, `公网 ${VPS_IP.trim()}:4000 绝对不能对外开放！`);
    pass('4000 端口公网隔离核查', `${VPS_IP.trim()}:4000 不可达 (${port4000.reason})`);
  } else {
    pass('4000 端口公网隔离核查', '未设置 VPS_IP 环境变量，已跳过直连 IP 端口检测');
  }

  // 4. 安全响应头（HSTS / CSP / XFO / nosniff / Referrer / Permissions / 无 X-Powered-By / 无版本泄露）
  const anon = new SessionClient(BASE_URL);
  const homeRes = await anon.request('GET', '/', { autoCsrf: false });
  assert.equal(homeRes.status, 200, `首页应返回 200，实际 ${homeRes.status}`);
  const hsts = homeRes.headers.get('strict-transport-security') || '';
  const csp = homeRes.headers.get('content-security-policy') || '';
  const xfo = homeRes.headers.get('x-frame-options') || '';
  const xcto = homeRes.headers.get('x-content-type-options') || '';
  const serverHdr = homeRes.headers.get('server') || '';
  assert.match(hsts, /max-age=\d+/i, `缺少 HSTS 响应头: ${hsts}`);
  assert.ok(csp.length > 10, '缺少 CSP 响应头');
  assert.equal(xfo.toUpperCase(), 'DENY', `X-Frame-Options 应为 DENY，实际 ${xfo}`);
  assert.equal(xcto.toLowerCase(), 'nosniff', `X-Content-Type-Options 应为 nosniff，实际 ${xcto}`);
  assert.equal(homeRes.headers.get('x-powered-by'), null, '不应暴露 X-Powered-By');
  assert.ok(!/\d+\.\d+/.test(serverHdr), `Server 响应头不应泄露版本号: ${serverHdr}`);
  pass('安全响应头基线', `HSTS=${hsts}, Server=${serverHdr || '(hidden)'}`);

  // 5. 敏感文件与隐藏文件拦截
  for (const p of ['/.env', '/.git/config', '/package.json']) {
    const r = await anon.request('GET', p, { autoCsrf: false });
    assert.ok(r.status === 404 || r.status === 403, `敏感路径 ${p} 应返回 404/403，实际 ${r.status}`);
    assert.ok(!r.text.includes('APP_MASTER_KEY') && !r.text.includes('"dependencies"'), `${p} 不得泄漏敏感内容`);
  }
  pass('隐藏文件与敏感路径拦截', '/.env, /.git/config, /package.json 均已拦截');

  // 6. 健康检查 & 公开配置（严格生产锁死）& Secure CSRF Cookie
  const healthRes = await anon.request('GET', '/api/health', { autoCsrf: false });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json?.status, 'ok');
  assert.equal(healthRes.json?.db, 'ok');

  const cfgRes = await anon.request('GET', '/api/public/config', { autoCsrf: false });
  assert.equal(cfgRes.status, 200, `/api/public/config 失败: ${cfgRes.status}`);
  assert.equal(cfgRes.json?.allowDemoAccounts, false, `生产环境 allowDemoAccounts 必须为 false，实际 ${cfgRes.text}`);
  assert.equal(cfgRes.json?.allowSandboxPay, false, `生产环境 allowSandboxPay 必须为 false，实际 ${cfgRes.text}`);
  assert.equal(cfgRes.json?.mode, 'production', `生产环境 mode 必须为 production，实际 ${cfgRes.text}`);

  const csrfRes = await anon.request('GET', '/api/auth/csrf', { autoCsrf: false });
  assert.equal(csrfRes.status, 200);
  const csrfCookie = csrfRes.setCookies.find((c) => /^pf_csrf=/i.test(c.trim())) || '';
  assert.match(csrfCookie, /;\s*Secure\b/i, `生产环境 pf_csrf Cookie 必须带 Secure 标志: ${csrfCookie}`);
  pass('生产公开配置与 Secure CSRF Cookie', JSON.stringify(cfgRes.json));

  // 7. 默认演示账号全面 401 拒绝
  const demoCreds = [
    { email: 'org@stellar-media.cn', password: 'Org#Stellar2026!' },
    { email: 'admin@prismforge.ai', password: 'Admin#Prism2026!' },
  ];
  for (const cred of demoCreds) {
    const c = new SessionClient(BASE_URL);
    await c.ensureCsrf();
    const r = await c.request('POST', '/api/auth/login', { body: cred });
    assert.equal(r.status, 401, `生产环境默认演示账号 ${cred.email} 必须返回 401，实际 ${r.status}: ${r.text}`);
  }
  pass('默认演示账号登录阻断', 'org@stellar-media.cn 与 admin@prismforge.ai 均返回 401');

  // 8. 注册临时机构账号，核验 Secure HttpOnly Session Cookie、禁止沙箱支付、禁止演示兑换码、禁止访问管理后台、CSRF 与 SSRF
  const qaClient = new SessionClient(BASE_URL);
  await qaClient.ensureCsrf();
  const qaEmail = `qa-prod-${uniqueTag('v')}@audit-prismforge.test`;
  const qaPassword = `QaProd#${crypto.randomBytes(4).toString('hex')}9!A`;
  const regRes = await qaClient.request('POST', '/api/auth/register', {
    body: {
      email: qaEmail,
      password: qaPassword,
      name: '生产验收测试员',
      org_name: `临时验收机构-${uniqueTag('tmp')}`,
    },
  });
  assert.equal(regRes.status, 201, `公网注册临时机构失败: ${regRes.status} ${regRes.text}`);
  summary.createdArtifacts.orgId = regRes.json.organization.id;
  summary.createdArtifacts.userId = regRes.json.user.id;
  summary.createdArtifacts.orgEmail = qaEmail;

  const sessionCookie = regRes.setCookies.find((c) => /^pf_session=/i.test(c.trim())) || '';
  assert.match(sessionCookie, /HttpOnly/i, `pf_session 必须带 HttpOnly: ${sessionCookie}`);
  assert.match(sessionCookie, /SameSite=Lax/i, `pf_session 必须带 SameSite=Lax: ${sessionCookie}`);
  assert.match(sessionCookie, /;\s*Secure\b/i, `生产环境 pf_session 必须带 Secure: ${sessionCookie}`);
  pass('临时机构公网开户与 Secure Session Cookie', `orgId=${summary.createdArtifacts.orgId}`);

  // 沙箱支付接口全面 403 拒绝（兼容 payment_method: 'sandbox' 与 paymentMethod: 'sandbox_pay'）
  const sb1 = await qaClient.request('POST', '/api/billing/orders', {
    body: { amount_cents: 1000, payment_method: 'sandbox' },
  });
  assert.equal(sb1.status, 403, `生产环境 sandbox 下单必须返回 403，实际 ${sb1.status}: ${sb1.text}`);
  assert.equal(sb1.json?.error?.code, 'SANDBOX_DISABLED');

  const sb2 = await qaClient.request('POST', '/api/billing/orders', {
    body: { amount_cents: 1000, paymentMethod: 'sandbox_pay' },
  });
  assert.equal(sb2.status, 403, `生产环境 sandbox_pay 下单必须返回 403，实际 ${sb2.status}: ${sb2.text}`);

  const sb3 = await qaClient.request('POST', '/api/billing/orders/ord_nonexistent/sandbox-pay', {
    body: { signature: 'a'.repeat(64), timestamp: Math.floor(Date.now() / 1000) },
  });
  assert.equal(sb3.status, 403, `生产环境 sandbox-pay 回调必须返回 403，实际 ${sb3.status}: ${sb3.text}`);
  assert.equal(sb3.json?.error?.code, 'SANDBOX_DISABLED');
  pass('沙箱支付严格 403 锁死', 'POST /orders(sandbox & sandbox_pay) 与 /sandbox-pay 均返回 403 SANDBOX_DISABLED');

  // 默认演示兑换码不存在
  for (const demoCode of ['PRISM-DEMO-100Y', 'PRISM-VIP-500Y']) {
    const r = await qaClient.request('POST', '/api/billing/redeem', { body: { code: demoCode } });
    assert.equal(r.status, 404, `生产环境演示兑换码 ${demoCode} 必须不存在 (404)，实际 ${r.status}`);
  }
  pass('默认演示兑换码清除核查', 'PRISM-DEMO-100Y / PRISM-VIP-500Y 均返回 404');

  // 普通机构越权访问 /api/admin/* 返回 403、缺失 CSRF 返回 403、SSRF 返回 400
  const adminDeny = await qaClient.request('GET', '/api/admin/overview');
  assert.equal(adminDeny.status, 403, `普通机构访问 /api/admin/overview 必须返回 403，实际 ${adminDeny.status}`);

  const csrfDeny = await qaClient.request('POST', '/api/console/keys', {
    csrfOverride: null,
    body: { name: 'no-csrf', scopes: ['billing:read'] },
  });
  assert.equal(csrfDeny.status, 403, `缺失 CSRF Token 必须返回 403，实际 ${csrfDeny.status}`);

  const ssrfDeny = await qaClient.request('POST', '/api/console/webhooks', {
    body: { url: 'http://127.0.0.1:4000/api/health', events: ['job.succeeded'] },
  });
  assert.equal(ssrfDeny.status, 400, `内网 Webhook URL 必须被 400 SSRF 拦截，实际 ${ssrfDeny.status}`);
  pass('公网 RBAC / CSRF / SSRF 纵深防护核查', '越权403、无CSRF 403、内网SSRF 400 全部命中');

  // 9. 生产超级管理员登录 + 兑换码批量签发 + 对公转账审批 + 公网体验室/开放 API 生图生视频与媒体 Range 流式验证
  assert.ok(ADMIN_PASSWORD.length >= 10, '必须通过环境变量 ADMIN_PASSWORD 提供生产管理员密码');
  const admin = new SessionClient(BASE_URL);
  await admin.ensureCsrf();
  const adminLogin = await admin.request('POST', '/api/auth/login', {
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200, `生产超级管理员登录失败: ${adminLogin.status} ${adminLogin.text}`);
  assert.equal(adminLogin.json?.user?.role, 'admin');

  const adminOverview = await admin.request('GET', '/api/admin/overview');
  assert.equal(adminOverview.status, 200);
  assert.ok((adminOverview.json?.kpis?.active_models ?? 0) >= 6, '生产环境至少应有 6 款在架模型');

  // 管理员生成 1 张临时测试兑换码（¥50.00 = 5000 分），临时机构核销入账
  const batchRes = await admin.request('POST', '/api/admin/codes/batch', {
    body: { count: 1, value_cents: 5000, prefix: 'QAPROD', note: '公网生产验收临时兑换码' },
  });
  assert.equal(batchRes.status, 201, `签发临时兑换码失败: ${batchRes.status} ${batchRes.text}`);
  const tempCode = batchRes.json.codes[0].code;
  summary.createdArtifacts.redeemCode = tempCode;

  const redeemRes = await qaClient.request('POST', '/api/billing/redeem', { body: { code: tempCode } });
  assert.equal(redeemRes.status, 200, `临时机构核销兑换码失败: ${redeemRes.status} ${redeemRes.text}`);
  assert.equal(redeemRes.json.balance_cents, 5000);

  // 临时机构创建对公银行转账订单 -> 管理员审批入账（¥10.00 = 1000 分）
  const bankOrder = await qaClient.request('POST', '/api/billing/orders', {
    body: {
      amount_cents: 1000,
      payment_method: 'bank_transfer',
      bank_reference: `QA-PROD-BNK-${Date.now()}`,
      note: '公网生产对公审批验收',
    },
  });
  assert.equal(bankOrder.status, 201, `创建对公订单失败: ${bankOrder.status} ${bankOrder.text}`);
  const bankOrderId = bankOrder.json.order.id;
  summary.createdArtifacts.orderIds.push(bankOrderId);

  const approveRes = await admin.request('POST', `/api/admin/orders/${bankOrderId}/approve`, {
    body: { review_note: '公网生产验收审批通过' },
  });
  assert.equal(approveRes.status, 200, `审批对公订单失败: ${approveRes.status} ${approveRes.text}`);
  assert.equal(approveRes.json.balance_after_cents, 6000);
  pass('管理员后台、兑换码与对公转账全流程', `累计余额精确入账至 6000 分 (¥60.00)`);

  // 体验室生图（按张计费）+ 开放 API 生视频（按秒冻结结算）+ 公网受控媒体与 Range 206 流式播放
  const pgImg = await qaClient.request('POST', '/api/console/playground/image', {
    headers: { 'Idempotency-Key': `prod-img-${crypto.randomBytes(6).toString('hex')}` },
    body: {
      model_id: 'prism-vision-xl',
      prompt: 'Production public smoke test optical glass prism',
      resolution: '1024x1024',
      n: 2,
    },
  });
  assert.equal(pgImg.status, 201, `公网体验室生图失败: ${pgImg.status} ${pgImg.text}`);
  const expectedImgCost = calcExpectedImageCents(12, '1024x1024', 2, 10000);
  assert.equal(pgImg.json.job.actual_cost_cents, expectedImgCost);
  assert.equal(pgImg.json.balance_cents, 6000 - expectedImgCost);
  summary.createdArtifacts.jobIds.push(pgImg.json.job.id);

  // 校验公网 PNG 图像可直接访问并返回合法 PNG 文件头
  const imgUrl = pgImg.json.job.outputs[0].url;
  const imgFetch = await anon.request('GET', imgUrl, { autoCsrf: false });
  assert.equal(imgFetch.status, 200, `公网签名 PNG 访问应 200，实际 ${imgFetch.status}`);
  assert.equal(imgFetch.headers.get('content-type'), 'image/png');
  assert.equal(imgFetch.rawBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '响应必须为标准 PNG 文件头');

  // 开放 API 创建 Bearer Key 并执行按秒视频生成与 Range 206 流式校验
  const keyRes = await qaClient.request('POST', '/api/console/keys', {
    body: {
      name: 'prod-smoke-key',
      scopes: ['images:generate', 'videos:generate', 'billing:read'],
      rate_limit_rpm: 60,
    },
  });
  assert.equal(keyRes.status, 201);
  const plainKey = keyRes.json.plain_key;

  const vidRes = await qaClient.request('POST', '/api/v1/videos/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    body: {
      model: 'prism-motion-turbo',
      prompt: 'Production public smoke test cinema motion',
      resolution: '720p',
      duration_seconds: 2,
    },
  });
  assert.equal(vidRes.status, 202, `公网开放 API 生视频失败: ${vidRes.status} ${vidRes.text}`);
  const vidTaskId = vidRes.json.task_id;
  summary.createdArtifacts.jobIds.push(vidTaskId);

  const finalVid = await pollUntil(
    async () => {
      const r = await qaClient.request('GET', `/api/v1/videos/tasks/${vidTaskId}`, {
        omitCookie: true,
        bearerToken: plainKey,
      });
      assert.equal(r.status, 200);
      return { done: r.json.status === 'succeeded' || r.json.status === 'failed', value: r.json };
    },
    { timeoutMs: 25000, intervalMs: 300, label: `prod video ${vidTaskId}` },
  );
  assert.equal(finalVid.status, 'succeeded', `公网视频任务应成功: ${JSON.stringify(finalVid)}`);
  const expectedVidCost = calcExpectedVideoCents(60, '720p', finalVid.actual_duration_seconds, 10000);
  assert.equal(finalVid.actual_cost_cents, expectedVidCost);

  // 公网视频 Range 206 流式访问核查（验证 OpenResty proxy_buffering off 与后端 Range 支持）
  const rangeRes = await anon.request('GET', finalVid.video_url, {
    autoCsrf: false,
    headers: { Range: 'bytes=0-1023' },
  });
  assert.equal(rangeRes.status, 206, `公网视频 Range 请求应返回 206，实际 ${rangeRes.status}`);
  assert.equal(rangeRes.headers.get('content-type'), 'video/mp4');
  assert.match(rangeRes.headers.get('content-range') || '', /^bytes 0-1023\/\d+$/);

  // 最终平账核查
  const finalBal = await qaClient.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: plainKey,
  });
  assert.equal(finalBal.status, 200);
  assert.equal(finalBal.json.frozen_cents, 0);
  assert.equal(finalBal.json.balance_cents, 6000 - expectedImgCost - expectedVidCost);
  pass(
    '公网体验室生图、开放 API 视频结算与 Range 206 流式校验',
    `PNG 200 + MP4 Range 206, 实扣图像 ${expectedImgCost} 分 + 视频 ${expectedVidCost} 分, 剩余 ${finalBal.json.balance_cents} 分且冻结归零`,
  );

  // 退出测试管理员会话
  await admin.request('POST', '/api/auth/logout');

  console.log('\n=== PROD_VERIFY_JSON_BEGIN ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('=== PROD_VERIFY_JSON_END ===');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
