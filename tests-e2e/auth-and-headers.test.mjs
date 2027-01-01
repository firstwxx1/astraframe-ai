/**
 * PrismForge AI — 认证安全、会话生命周期、TOTP 2FA、CSRF 与安全响应头 QA 验证套件
 * 对齐 docs/API_CONTRACT.md
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SessionClient,
  STRONG_PW_2,
  generateTotp,
  uniqueEmail,
  registerOrg,
  loginAdmin,
} from './helpers.mjs';

test('1.1 安全响应头基线核查（CSP / X-Frame-Options / nosniff / Referrer-Policy / Permissions-Policy / 无 X-Powered-By）', async () => {
  const client = new SessionClient();
  const endpoints = ['/api/health', '/api/public/models', '/api/public/packages'];
  for (const ep of endpoints) {
    const res = await client.request('GET', ep, { autoCsrf: false });
    assert.equal(res.status, 200, `${ep} 应返回 200，实际为 ${res.status}: ${res.text}`);

    const csp = res.headers.get('content-security-policy');
    const xfo = res.headers.get('x-frame-options');
    const xcto = res.headers.get('x-content-type-options');
    const rp = res.headers.get('referrer-policy');
    const pp = res.headers.get('permissions-policy');
    const xpb = res.headers.get('x-powered-by');

    assert.ok(csp && csp.length > 10, `${ep} 缺少 Content-Security-Policy 响应头`);
    assert.equal(xfo?.toUpperCase(), 'DENY', `${ep} 的 X-Frame-Options 必须为 DENY，实际为 ${xfo}`);
    assert.equal(xcto?.toLowerCase(), 'nosniff', `${ep} 的 X-Content-Type-Options 必须为 nosniff，实际为 ${xcto}`);
    assert.ok(rp && rp.length > 0, `${ep} 缺少 Referrer-Policy 响应头`);
    assert.ok(pp && pp.length > 0, `${ep} 缺少 Permissions-Policy 响应头`);
    assert.equal(xpb, null, `${ep} 不应暴露 X-Powered-By 响应头，实际为 ${xpb}`);
  }
});

test('1.2 弱密码注册拦截与强密码注册 + pf_session Cookie 安全属性验证', async () => {
  const weakPasswords = [
    '123456',
    'short1!A',
    'alllowercase123!',
    'ALLUPPERCASE123!',
    'NoDigitsHere!Ab',
    'NoSpecialChar123Ab',
  ];

  const client = new SessionClient();
  await client.ensureCsrf();

  for (const wp of weakPasswords) {
    const res = await client.request('POST', '/api/auth/register', {
      body: {
        email: uniqueEmail('weak'),
        password: wp,
        name: 'Test User',
        org_name: 'WeakPwdTestOrg',
      },
    });
    assert.equal(res.status, 400, `弱密码 "${wp}" 应返回 400，实际返回 ${res.status}: ${res.text}`);
  }

  const { client: okClient, res: okRes } = await registerOrg('strong');
  assert.equal(okRes.status, 201, `强密码注册应返回 201，实际返回 ${okRes.status}: ${okRes.text}`);

  const sessionCookieHeader = okRes.setCookies.find((c) => /^pf_session=/i.test(c.trim()));
  assert.ok(sessionCookieHeader, `注册响应应下发 pf_session Cookie: ${JSON.stringify(okRes.setCookies)}`);
  assert.match(sessionCookieHeader, /HttpOnly/i, `pf_session 必须包含 HttpOnly: ${sessionCookieHeader}`);
  assert.match(sessionCookieHeader, /SameSite=Lax/i, `pf_session 必须包含 SameSite=Lax: ${sessionCookieHeader}`);

  const me = await okClient.request('GET', '/api/auth/me');
  assert.equal(me.status, 200, `/api/auth/me 应返回 200，实际 ${me.status}`);
  assert.ok(me.json?.user?.id && me.json?.organization?.id, '应返回 user 与 organization 对象');
});

test('1.3 错误密码不泄露账号存在性 + 连续登录失败触发 429 账户锁定', async () => {
  const { email } = await registerOrg('ratelimit');

  const c1 = new SessionClient();
  await c1.ensureCsrf();
  const resExistingWrongPw = await c1.request('POST', '/api/auth/login', {
    body: { email, password: 'Wrong#Password999!' },
  });

  const c2 = new SessionClient();
  await c2.ensureCsrf();
  const resMissingUser = await c2.request('POST', '/api/auth/login', {
    body: { email: uniqueEmail('nonexistent'), password: 'Wrong#Password999!' },
  });

  assert.equal(resExistingWrongPw.status, 401, `错误密码应返回 401，实际 ${resExistingWrongPw.status}`);
  assert.equal(resMissingUser.status, 401, `不存在邮箱应返回 401，实际 ${resMissingUser.status}`);
  assert.equal(
    resExistingWrongPw.json?.error?.code,
    resMissingUser.json?.error?.code,
    `存在与不存在账号的错误码必须一致以防枚举`,
  );
  assert.equal(
    resExistingWrongPw.json?.error?.message,
    resMissingUser.json?.error?.message,
    `存在与不存在账号的错误文案必须一致以防枚举`,
  );

  // 连续错误密码登录触发限流/账户锁定 429
  const cBurst = new SessionClient();
  await cBurst.ensureCsrf();
  let hit429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await cBurst.request('POST', '/api/auth/login', {
      body: { email, password: `Wrong#Attempt${i}!` },
    });
    if (r.status === 429) {
      hit429 = true;
      break;
    }
  }
  assert.ok(hit429, '连续多次错误密码登录必须在 12 次内触发 429 频控或锁定');
});

test('1.4 退出登录、全设备登出与修改密码后旧 Session 立即失效（401）', async () => {
  const { client: client1, email, password } = await registerOrg('sess-rev');
  const clonedBeforeLogout = client1.cloneSession();

  const logoutRes = await client1.request('POST', '/api/auth/logout');
  assert.equal(logoutRes.status, 200, `logout 应返回 200，实际 ${logoutRes.status}: ${logoutRes.text}`);

  const afterLogoutMe = await clonedBeforeLogout.request('GET', '/api/auth/me');
  assert.equal(afterLogoutMe.status, 401, `退出登录后旧 Session 应立即失效返回 401，实际 ${afterLogoutMe.status}`);

  // 建立两个独立设备会话 A 与 B
  const devA = new SessionClient();
  await devA.ensureCsrf();
  const loginA = await devA.request('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(loginA.status, 200, `设备 A 登录失败: ${loginA.status} ${loginA.text}`);

  const devB = new SessionClient();
  await devB.ensureCsrf();
  const loginB = await devB.request('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(loginB.status, 200, `设备 B 登录失败: ${loginB.status} ${loginB.text}`);

  const devAOldCookie = devA.cloneSession();

  // 设备 A 修改密码
  const chgRes = await devA.request('POST', '/api/auth/change-password', {
    body: {
      current_password: password,
      new_password: STRONG_PW_2,
    },
  });
  assert.equal(chgRes.status, 200, `修改密码应成功，实际 ${chgRes.status}: ${chgRes.text}`);

  // 设备 B 的旧 Session 与设备 A 改密前的旧 Cookie 必须立即失效
  const devBMe = await devB.request('GET', '/api/auth/me');
  assert.equal(devBMe.status, 401, `修改密码后其他设备会话必须立即失效返回 401，实际 ${devBMe.status}`);

  const devAOldMe = await devAOldCookie.request('GET', '/api/auth/me');
  assert.equal(devAOldMe.status, 401, `修改密码前捕获的旧 Session Cookie 必须立即失效返回 401，实际 ${devAOldMe.status}`);

  // 使用旧密码登录应被拒绝
  const devOldPw = new SessionClient();
  await devOldPw.ensureCsrf();
  const oldLogin = await devOldPw.request('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(oldLogin.status, 401, `旧密码不应再能登录，实际 ${oldLogin.status}`);

  // 使用新密码登录应成功
  const devNewPw = new SessionClient();
  await devNewPw.ensureCsrf();
  const newLogin = await devNewPw.request('POST', '/api/auth/login', {
    body: { email, password: STRONG_PW_2 },
  });
  assert.equal(newLogin.status, 200, `新密码登录应成功，实际 ${newLogin.status}: ${newLogin.text}`);

  // 验证 logout-all 清除全部会话
  const cloneBeforeAll = devNewPw.cloneSession();
  const logoutAllRes = await devNewPw.request('POST', '/api/auth/logout-all');
  assert.equal(logoutAllRes.status, 200, `logout-all 应返回 200，实际 ${logoutAllRes.status}`);
  const afterAllMe = await cloneBeforeAll.request('GET', '/api/auth/me');
  assert.equal(afterAllMe.status, 401, `logout-all 后旧会话必须失效返回 401，实际 ${afterAllMe.status}`);
});

test('1.5 TOTP 2FA 完整绑定、登录拦截、动态码放行与解绑闭环', async () => {
  const { client, email, password } = await registerOrg('totp2fa');

  // 1) setup
  const setupRes = await client.request('POST', '/api/auth/2fa/setup');
  assert.equal(setupRes.status, 200, `2FA setup 应返回 200，实际 ${setupRes.status}: ${setupRes.text}`);
  const secret = setupRes.json?.secret;
  assert.ok(secret && typeof secret === 'string' && secret.length >= 16, `应返回有效 Base32 secret: ${setupRes.text}`);
  assert.ok(setupRes.json?.otpauth_url?.startsWith('otpauth://totp/'), `应返回标准 otpauth_url: ${setupRes.text}`);

  // 2) 错误动态码验证拦截
  const badVerify = await client.request('POST', '/api/auth/2fa/verify', {
    body: { code: '000000' },
  });
  assert.ok(
    badVerify.status === 400 || badVerify.status === 401,
    `错误 2FA 动态码应被拒 (400/401)，实际 ${badVerify.status}`,
  );

  // 3) 正确动态码启用 2FA
  const validCode = generateTotp(secret);
  const okVerify = await client.request('POST', '/api/auth/2fa/verify', {
    body: { code: validCode },
  });
  assert.equal(okVerify.status, 200, `正确 2FA 动态码启用应返回 200，实际 ${okVerify.status}: ${okVerify.text}`);
  assert.equal(okVerify.json?.totp_enabled, true);

  // 4) 启用后不带动态码登录必须拦截且不下发有效会话
  const noCodeClient = new SessionClient();
  await noCodeClient.ensureCsrf();
  const noCodeRes = await noCodeClient.request('POST', '/api/auth/login', {
    body: { email, password },
  });
  assert.equal(noCodeRes.status, 401, `启用 2FA 后无动态码登录应返回 401，实际 ${noCodeRes.status}: ${noCodeRes.text}`);
  const noCodeMe = await noCodeClient.request('GET', '/api/auth/me');
  assert.equal(noCodeMe.status, 401, '未通过 2FA 校验的登录请求绝不能获得有效 Session');

  // 5) 携带错误动态码登录拦截
  const wrongCodeClient = new SessionClient();
  await wrongCodeClient.ensureCsrf();
  const wrongCode = validCode === '123456' ? '654321' : '123456';
  const wrongCodeRes = await wrongCodeClient.request('POST', '/api/auth/login', {
    body: { email, password, totp_code: wrongCode },
  });
  assert.equal(wrongCodeRes.status, 401, `错误动态码登录应返回 401，实际 ${wrongCodeRes.status}: ${wrongCodeRes.text}`);

  // 6) 携带正确动态码登录通过
  const ok2faClient = new SessionClient();
  await ok2faClient.ensureCsrf();
  const freshCode = generateTotp(secret);
  const ok2faRes = await ok2faClient.request('POST', '/api/auth/login', {
    body: { email, password, totp_code: freshCode },
  });
  assert.equal(ok2faRes.status, 200, `正确 2FA 动态码登录应返回 200，实际 ${ok2faRes.status}: ${ok2faRes.text}`);
  const ok2faMe = await ok2faClient.request('GET', '/api/auth/me');
  assert.equal(ok2faMe.status, 200);

  // 7) 校验 2FA 解绑（错误码拦截，正确密码+动态码解绑）
  const badDisable = await ok2faClient.request('POST', '/api/auth/2fa/disable', {
    body: { password, code: wrongCode },
  });
  assert.ok(badDisable.status === 400 || badDisable.status === 401, `错误码解绑 2FA 应被拒，实际 ${badDisable.status}`);

  const okDisable = await ok2faClient.request('POST', '/api/auth/2fa/disable', {
    body: { password, code: generateTotp(secret) },
  });
  assert.equal(okDisable.status, 200, `正确解绑 2FA 应返回 200，实际 ${okDisable.status}: ${okDisable.text}`);
  assert.equal(okDisable.json?.totp_enabled, false);
});

test('2.1 CSRF Double-Submit 校验（无 Token / 伪造 Token 均返回 403）', async () => {
  const { client, org } = await registerOrg('csrf');

  // 1) 创建 API Key：缺失 X-CSRF-Token
  const noCsrfKey = await client.request('POST', '/api/console/keys', {
    csrfOverride: null,
    body: { name: 'no-csrf-key', scopes: ['billing:read'] },
  });
  assert.equal(noCsrfKey.status, 403, `未带 X-CSRF-Token 创建 Key 必须返回 403，实际 ${noCsrfKey.status}`);

  // 2) 创建 API Key：伪造 X-CSRF-Token
  const badCsrfKey = await client.request('POST', '/api/console/keys', {
    csrfOverride: 'forged-csrf-token-invalid-0000000000',
    body: { name: 'bad-csrf-key', scopes: ['billing:read'] },
  });
  assert.equal(badCsrfKey.status, 403, `伪造 X-CSRF-Token 创建 Key 必须返回 403，实际 ${badCsrfKey.status}`);

  // 3) 创建充值订单：缺失 X-CSRF-Token
  const noCsrfOrder = await client.request('POST', '/api/billing/orders', {
    csrfOverride: null,
    body: { amount_cents: 10000, payment_method: 'sandbox' },
  });
  assert.equal(noCsrfOrder.status, 403, `未带 X-CSRF-Token 下单必须返回 403，实际 ${noCsrfOrder.status}`);

  // 4) 管理员调账：缺失 / 伪造 X-CSRF-Token
  const admin = await loginAdmin();
  const noCsrfAdjust = await admin.request('POST', `/api/admin/orgs/${org.id}/adjust-balance`, {
    csrfOverride: null,
    body: { amount_cents: 100, reason: 'csrf-check' },
  });
  assert.equal(noCsrfAdjust.status, 403, `管理员未带 X-CSRF-Token 调账必须返回 403，实际 ${noCsrfAdjust.status}`);

  const badCsrfAdjust = await admin.request('POST', `/api/admin/orgs/${org.id}/adjust-balance`, {
    csrfOverride: 'invalid-admin-csrf-value',
    body: { amount_cents: 100, reason: 'csrf-check' },
  });
  assert.equal(badCsrfAdjust.status, 403, `管理员伪造 X-CSRF-Token 调账必须返回 403，实际 ${badCsrfAdjust.status}`);
});

test('2.2 开放 API /api/v1/* 严禁接受 Session Cookie，无 Bearer Key 必须返回 401', async () => {
  const { client } = await registerOrg('v1cookie');

  const me = await client.request('GET', '/api/auth/me');
  assert.equal(me.status, 200);

  const r1 = await client.request('GET', '/api/v1/account/balance');
  assert.equal(r1.status, 401, `仅带 Cookie 调用 /api/v1/account/balance 必须返回 401，实际 ${r1.status}`);

  const r2 = await client.request('POST', '/api/v1/images/generations', {
    body: { model: 'prism-vision-xl', prompt: 'architecture study', resolution: '1024x1024', n: 1 },
  });
  assert.equal(r2.status, 401, `仅带 Cookie 调用 /api/v1/images/generations 必须返回 401，实际 ${r2.status}`);

  const r3 = await client.request('POST', '/api/v1/videos/generations', {
    body: { model: 'prism-motion-turbo', prompt: 'aerial cityscape', resolution: '720p', duration_seconds: 5 },
  });
  assert.equal(r3.status, 401, `仅带 Cookie 调用 /api/v1/videos/generations 必须返回 401，实际 ${r3.status}`);
});
