/**
 * PrismForge AI — 多租户权限隔离、角色边界、URL 合规、异常输入校验与工作流闭环 QA 套件
 * 对齐 docs/API_CONTRACT.md
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  SessionClient,
  calcExpectedImageCents,
  pollUntil,
  uniqueTag,
  registerOrg,
  loginAdmin,
  adminAdjustBalance,
  createApiKey,
  fetchModelsMap,
} from './helpers.mjs';

test('3.1 多租户数据隔离校验（机构 B 请求机构 A 的 Key、任务、订单、账单、Webhook 与媒体资产均拦截）', async () => {
  const models = await fetchModelsMap();
  const imgModel = models.get('prism-vision-xl') || Array.from(models.values()).find((m) => m.unit_type === 'image');
  const vidModel = models.get('prism-motion-turbo') || Array.from(models.values()).find((m) => m.unit_type === 'video');
  const admin = await loginAdmin();

  const orgA = await registerOrg('tenant-a');
  const orgB = await registerOrg('tenant-b');
  await adminAdjustBalance(admin, orgA.org.id, 10000, '租户A初始测试余额');
  await adminAdjustBalance(admin, orgB.org.id, 5000, '租户B初始测试余额');

  // 机构 A 创建资源：API Key、生图任务、生视频任务、充值订单、合规公网 Webhook
  const { apiKey: keyA, plainKey: plainKeyA } = await createApiKey(orgA.client, { name: 'orgA-secret-key' });
  const { plainKey: plainKeyB } = await createApiKey(orgB.client, { name: 'orgB-key' });

  const imgJobRes = await orgA.client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKeyA,
    body: {
      model: imgModel.id,
      prompt: 'Tenant A proprietary visual asset',
      resolution: '1024x1024',
      n: 1,
    },
  });
  assert.equal(imgJobRes.status, 200, `机构 A 生图失败: ${imgJobRes.status} ${imgJobRes.text}`);
  const imgJobIdA = imgJobRes.json.job_id;
  const mediaUrlA = imgJobRes.json.data?.[0]?.url;
  assert.ok(imgJobIdA && mediaUrlA, `机构 A 生图应返回 job_id 与媒体 URL: ${imgJobRes.text}`);

  const vidJobRes = await orgA.client.request('POST', '/api/v1/videos/generations', {
    omitCookie: true,
    bearerToken: plainKeyA,
    body: {
      model: vidModel.id,
      prompt: 'Tenant A proprietary video reel',
      resolution: '720p',
      duration_seconds: 2,
    },
  });
  assert.equal(vidJobRes.status, 202, `机构 A 生视频失败: ${vidJobRes.status} ${vidJobRes.text}`);
  const vidTaskIdA = vidJobRes.json.task_id || vidJobRes.json.job_id;

  const orderARes = await orgA.client.request('POST', '/api/billing/orders', {
    body: { amount_cents: 1500, payment_method: 'sandbox' },
  });
  assert.equal(orderARes.status, 201, `机构 A 创建订单失败: ${orderARes.status} ${orderARes.text}`);
  const orderA = orderARes.json.order;
  const orderASig = orderARes.json.sandbox_payment;

  // 创建合规公网 Webhook（使用公网测试 IP 避免离线 DNS 波动）
  const webhookARes = await orgA.client.request('POST', '/api/console/webhooks', {
    body: {
      url: 'https://93.184.216.34/prismforge-tenant-a-hook',
      events: ['job.succeeded', 'order.paid'],
      description: 'Tenant A webhook',
    },
  });
  assert.ok(
    webhookARes.status === 200 || webhookARes.status === 201,
    `机构 A 创建公网 Webhook 应成功，实际 ${webhookARes.status}: ${webhookARes.text}`,
  );
  const webhookAId = webhookARes.json?.webhook?.id || webhookARes.json?.id;
  assert.ok(webhookAId, `创建 Webhook 应返回 id: ${webhookARes.text}`);

  // === 机构 B 尝试跨租户访问/修改/删除机构 A 的各类资源 ===

  // 1) 机构 B 操作机构 A 的 API Key
  const crossPatchKey = await orgB.client.request('PATCH', `/api/console/keys/${keyA.id}`, {
    body: { name: 'hijacked-by-b' },
  });
  assert.ok(
    crossPatchKey.status === 403 || crossPatchKey.status === 404,
    `机构 B 修改机构 A 的 API Key 必须返回 403/404，实际 ${crossPatchKey.status}`,
  );

  const crossDelKey = await orgB.client.request('DELETE', `/api/console/keys/${keyA.id}`);
  assert.ok(
    crossDelKey.status === 403 || crossDelKey.status === 404,
    `机构 B 吊销机构 A 的 API Key 必须返回 403/404，实际 ${crossDelKey.status}`,
  );

  // 确认机构 A 的 Key 仍正常工作
  const keyAStillValid = await orgA.client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: plainKeyA,
  });
  assert.equal(keyAStillValid.status, 200, '机构 B 越权尝试不得影响机构 A 的 API Key 有效性');

  // 2) 机构 B 查询机构 A 的生图/视频任务详情
  const crossImgJob = await orgB.client.request('GET', `/api/console/jobs/${imgJobIdA}`);
  assert.ok(
    crossImgJob.status === 403 || crossImgJob.status === 404,
    `机构 B 读取机构 A 生图任务必须返回 403/404，实际 ${crossImgJob.status}`,
  );

  const crossVidTask = await orgB.client.request('GET', `/api/v1/videos/tasks/${vidTaskIdA}`, {
    omitCookie: true,
    bearerToken: plainKeyB,
  });
  assert.ok(
    crossVidTask.status === 403 || crossVidTask.status === 404,
    `机构 B 用 API Key 查询机构 A 视频任务必须返回 403/404，实际 ${crossVidTask.status}`,
  );

  // 3) 机构 B 操作机构 A 的充值订单
  const crossPayOrder = await orgB.client.request('POST', `/api/billing/orders/${orderA.id}/sandbox-pay`, {
    body: { signature: orderASig.signature, timestamp: orderASig.timestamp },
  });
  assert.ok(
    crossPayOrder.status === 403 || crossPayOrder.status === 404,
    `机构 B 支付机构 A 的订单必须返回 403/404，实际 ${crossPayOrder.status}`,
  );

  // 4) 机构 B 操作机构 A 的 Webhook
  const crossDelHook = await orgB.client.request('DELETE', `/api/console/webhooks/${webhookAId}`);
  assert.ok(
    crossDelHook.status === 403 || crossDelHook.status === 404,
    `机构 B 删除机构 A 的 Webhook 必须返回 403/404，实际 ${crossDelHook.status}`,
  );

  const crossTestHook = await orgB.client.request('POST', `/api/console/webhooks/${webhookAId}/test`);
  assert.ok(
    crossTestHook.status === 403 || crossTestHook.status === 404,
    `机构 B 触发机构 A 的 Webhook 测试必须返回 403/404，实际 ${crossTestHook.status}`,
  );

  // 5) 机构 B 与未认证用户访问机构 A 的受控媒体文件（不含签名查询串）
  const mediaPathOnly = mediaUrlA.split('?')[0];
  const anonMedia = await new SessionClient().request('GET', mediaPathOnly, { autoCsrf: false });
  assert.ok(
    anonMedia.status === 401 || anonMedia.status === 403,
    `未认证访问无签名媒体文件必须返回 401/403，实际 ${anonMedia.status}`,
  );

  const crossMediaSession = await orgB.client.request('GET', mediaPathOnly);
  assert.ok(
    crossMediaSession.status === 403 || crossMediaSession.status === 404,
    `机构 B 会话访问机构 A 媒体文件必须返回 403/404，实际 ${crossMediaSession.status}`,
  );

  const crossMediaBearer = await orgB.client.request('GET', mediaPathOnly, {
    omitCookie: true,
    bearerToken: plainKeyB,
  });
  assert.ok(
    crossMediaBearer.status === 403 || crossMediaBearer.status === 404,
    `机构 B API Key 访问机构 A 媒体文件必须返回 403/404，实际 ${crossMediaBearer.status}`,
  );

  // 机构 A 本人与带有效签名的 URL 应可正常获取 200
  const ownMedia = await orgA.client.request('GET', mediaPathOnly);
  assert.equal(ownMedia.status, 200, `机构 A 本人访问自有媒体文件应返回 200，实际 ${ownMedia.status}`);

  const signedMedia = await new SessionClient().request('GET', mediaUrlA, { autoCsrf: false });
  assert.equal(signedMedia.status, 200, `携带有效 HMAC 签名参数访问媒体文件应返回 200，实际 ${signedMedia.status}`);

  // 篡改签名参数必须被拒绝
  const tamperedMedia = await new SessionClient().request('GET', `${mediaPathOnly}?exp=9999999999&sig=deadbeef`, {
    autoCsrf: false,
  });
  assert.ok(
    tamperedMedia.status === 401 || tamperedMedia.status === 403,
    `篡改签名的媒体访问必须返回 401/403，实际 ${tamperedMedia.status}`,
  );

  // 6) 列表隔离：机构 B 的任务、Key、订单、账单、Webhook、审计日志列表不得泄漏机构 A 的任何 ID
  const [bKeys, bJobs, bOrders, bLedger, bHooks] = await Promise.all([
    orgB.client.request('GET', '/api/console/keys'),
    orgB.client.request('GET', '/api/console/jobs'),
    orgB.client.request('GET', '/api/billing/orders'),
    orgB.client.request('GET', '/api/billing/ledger'),
    orgB.client.request('GET', '/api/console/webhooks'),
  ]);
  for (const r of [bKeys, bJobs, bOrders, bLedger, bHooks]) {
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(keyA.id), '机构 B 列表不得包含机构 A 的 Key ID');
    assert.ok(!r.text.includes(imgJobIdA), '机构 B 列表不得包含机构 A 的任务 ID');
    assert.ok(!r.text.includes(orderA.id), '机构 B 列表不得包含机构 A 的订单 ID');
    assert.ok(!r.text.includes(webhookAId), '机构 B 列表不得包含机构 A 的 Webhook ID');
  }

  // 等待机构 A 的异步视频任务结束，避免后台遗留任务干扰后续统计
  await pollUntil(
    async () => {
      const t = await orgA.client.request('GET', `/api/v1/videos/tasks/${vidTaskIdA}`, {
        omitCookie: true,
        bearerToken: plainKeyA,
      });
      return { done: t.json?.status === 'succeeded' || t.json?.status === 'failed', value: t.json };
    },
    { timeoutMs: 20000, intervalMs: 250, label: `tenant-a video ${vidTaskIdA}` },
  );
});

test('3.2 角色权限边界校验（普通机构用户访问 /api/admin/* 全部 403，未登录访问全部 401，机构暂停生效）', async () => {
  const { client, org } = await registerOrg('rbac-org');
  const anon = new SessionClient();
  await anon.ensureCsrf();

  const adminRequests = [
    { method: 'GET', path: '/api/admin/overview' },
    { method: 'GET', path: '/api/admin/orgs' },
    { method: 'PATCH', path: `/api/admin/orgs/${org.id}`, body: { discount_bps: 5000 } },
    { method: 'POST', path: `/api/admin/orgs/${org.id}/adjust-balance`, body: { amount_cents: 99999, reason: 'self-elevate' } },
    { method: 'GET', path: '/api/admin/models' },
    {
      method: 'POST',
      path: '/api/admin/models',
      body: { id: 'unauthorized-model', name: 'Bad', unit_type: 'image', price_per_unit_cents: 1 },
    },
    { method: 'PATCH', path: '/api/admin/models/prism-vision-xl', body: { price_per_unit_cents: 1 } },
    { method: 'GET', path: '/api/admin/codes' },
    { method: 'POST', path: '/api/admin/codes/batch', body: { count: 1, value_cents: 50000 } },
    { method: 'GET', path: '/api/admin/orders' },
    { method: 'POST', path: '/api/admin/orders/nonexistent-order/approve' },
    { method: 'POST', path: '/api/admin/orders/nonexistent-order/reject', body: { reason: 'x' } },
    { method: 'GET', path: '/api/admin/audit-logs' },
  ];

  for (const req of adminRequests) {
    const orgRes = await client.request(req.method, req.path, { body: req.body });
    assert.equal(
      orgRes.status,
      403,
      `普通机构用户请求 ${req.method} ${req.path} 必须返回 403，实际 ${orgRes.status}: ${orgRes.text}`,
    );

    const anonRes = await anon.request(req.method, req.path, { body: req.body });
    assert.equal(
      anonRes.status,
      401,
      `未登录用户请求 ${req.method} ${req.path} 必须返回 401，实际 ${anonRes.status}: ${anonRes.text}`,
    );
  }

  // 验证管理员暂停机构后，该机构无法继续生图或调用开放 API
  const admin = await loginAdmin();
  await adminAdjustBalance(admin, org.id, 5000, '暂停测试初始余额');
  const { plainKey } = await createApiKey(client);

  const suspendRes = await admin.request('PATCH', `/api/admin/orgs/${org.id}`, {
    body: { status: 'suspended' },
  });
  assert.equal(suspendRes.status, 200, `管理员暂停机构应返回 200，实际 ${suspendRes.status}: ${suspendRes.text}`);

  const suspendedApiCall = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    body: { model: 'prism-vision-xl', prompt: 'blocked org check', resolution: '1024x1024', n: 1 },
  });
  assert.equal(
    suspendedApiCall.status,
    403,
    `被暂停的机构调用开放 API 必须返回 403，实际 ${suspendedApiCall.status}: ${suspendedApiCall.text}`,
  );

  // 恢复 active 后重新可用
  const resumeRes = await admin.request('PATCH', `/api/admin/orgs/${org.id}`, {
    body: { status: 'active' },
  });
  assert.equal(resumeRes.status, 200);
});

test('3.3 Webhook 目标 URL 与模型上游地址合规校验（拦截回环、内网、元数据与非 http/https 协议，上游密钥不回显）', async () => {
  const { client } = await registerOrg('url-guard');
  const admin = await loginAdmin();

  const blockedUrls = [
    'http://127.0.0.1:4000/api/health',
    'http://localhost:4000/hook',
    'http://[::1]:4000/hook',
    'http://0.0.0.0:4000/hook',
    'http://10.0.0.1/internal',
    'http://172.16.0.1/internal',
    'http://192.168.1.1/admin',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
    'ftp://example.com/hook',
    'javascript:alert(1)',
    'not-a-valid-url',
  ];

  // 1) Webhook 目标 URL 校验
  for (const url of blockedUrls) {
    const res = await client.request('POST', '/api/console/webhooks', {
      body: { url, events: ['job.succeeded'] },
    });
    assert.equal(
      res.status,
      400,
      `不合规 Webhook URL "${url}" 必须被 400 拦截，实际 ${res.status}: ${res.text}`,
    );
  }

  // 2) 管理员模型上游地址校验（拦截内网/非 http 协议，且绝不破坏原有模型配置）
  for (const url of [
    'http://127.0.0.1:4000/v1',
    'http://localhost:8080/v1',
    'http://10.0.0.5/v1',
    'http://169.254.169.254/latest',
    'file:///etc/hosts',
  ]) {
    const res = await admin.request('PATCH', '/api/admin/models/prism-vision-xl', {
      body: { provider_type: 'openai_compatible', upstream_url: url },
    });
    assert.equal(
      res.status,
      400,
      `不合规上游地址 "${url}" 必须被 400 拦截，实际 ${res.status}: ${res.text}`,
    );
  }

  // 3) 创建临时测试模型并配置公网 upstream_url 与加密 upstream_api_key，验证列表不回显明文
  const tempModelId = `qa-upstream-${crypto.randomBytes(4).toString('hex')}`;
  const secretUpstreamKey = `sk-upstream-secret-${crypto.randomBytes(8).toString('hex')}`;
  const createModelRes = await admin.request('POST', '/api/admin/models', {
    body: {
      id: tempModelId,
      name: 'QA上游加密校验模型',
      unit_type: 'image',
      price_per_unit_cents: 20,
      description: '用于验证上游密钥加密存储与非明文回显的临时测试模型',
      provider_type: 'openai_compatible',
      upstream_url: 'https://93.184.216.34/v1/images/generations',
      upstream_api_key: secretUpstreamKey,
      status: 'inactive',
    },
  });
  assert.ok(
    createModelRes.status === 200 || createModelRes.status === 201,
    `创建带公网上游地址的模型应成功，实际 ${createModelRes.status}: ${createModelRes.text}`,
  );
  assert.ok(
    !createModelRes.text.includes(secretUpstreamKey),
    '创建模型响应绝不能回显 upstream_api_key 明文',
  );

  const adminModelsRes = await admin.request('GET', '/api/admin/models');
  assert.equal(adminModelsRes.status, 200);
  assert.ok(
    !adminModelsRes.text.includes(secretUpstreamKey),
    'GET /api/admin/models 列表绝不能回显 upstream_api_key 明文',
  );
  const createdModel = (adminModelsRes.json?.models || []).find((m) => m.id === tempModelId);
  assert.ok(createdModel, '管理员模型列表应包含新建的测试模型');
  assert.equal(createdModel.has_upstream_api_key, true, '应通过 has_upstream_api_key=true 指示已配置密钥');
});

test('3.4 路径规范化、异常输入边界、CSV 公式防护与 API 404 JSON 规范校验', async () => {
  const admin = await loginAdmin();
  const { client, org } = await registerOrg('validation');

  // 1) 媒体路由路径规范化与非法路径参数拦截
  const traversalPaths = [
    '/api/media/..%2F..%2Fpackage.json/test.png',
    '/api/media/job_test/..%2F..%2Fpackage.json',
    '/api/media/job_test/..%5C..%5C.env',
    '/api/media/bad$job!id/image_1.png',
    '/api/media/job_test/sub%2Fimage_1.png',
    '/api/media/%2e%2e/server.ts',
  ];
  for (const p of traversalPaths) {
    const res = await admin.request('GET', p);
    assert.ok(
      res.status === 400 || res.status === 403 || res.status === 404,
      `非法媒体路径 "${p}" 必须被拒绝 (400/403/404)，实际 ${res.status}`,
    );
    assert.ok(!res.text.includes('"dependencies"'), `非法路径 "${p}" 不得泄漏项目文件内容`);
  }

  // 2) 自定义充值金额与机构折扣超范围/负数/小数拒绝
  for (const badAmount of [-100, 0, 50, 12.5, 999999999]) {
    const res = await client.request('POST', '/api/billing/orders', {
      body: { amount_cents: badAmount, payment_method: 'sandbox' },
    });
    assert.equal(res.status, 400, `非法充值金额 ${badAmount} 必须返回 400，实际 ${res.status}: ${res.text}`);
  }

  for (const badDiscount of [-100, 0, 500, 10001, 99999]) {
    const res = await admin.request('PATCH', `/api/admin/orgs/${org.id}`, {
      body: { discount_bps: badDiscount },
    });
    assert.equal(res.status, 400, `超范围折扣 ${badDiscount} 必须返回 400，实际 ${res.status}: ${res.text}`);
  }

  // 管理员负调账超过可用余额必须被拒，绝不为负
  const overDeduct = await admin.request('POST', `/api/admin/orgs/${org.id}/adjust-balance`, {
    body: { amount_cents: -500, reason: '测试余额不足负调账' },
  });
  assert.ok(
    overDeduct.status === 400 || overDeduct.status === 402 || overDeduct.status === 409,
    `超额负调账必须被拒，实际 ${overDeduct.status}: ${overDeduct.text}`,
  );

  // 3) 费用估算接口异常参数与价格字段覆盖测试
  const badEstimates = [
    { model_id: 'nonexistent-model', resolution: '1024x1024', n: 1 },
    { model_id: 'prism-vision-xl', resolution: '1024x1024', n: -3 },
    { model_id: 'prism-vision-xl', resolution: '1024x1024', n: 100 },
    { model_id: 'prism-motion-turbo', resolution: '720p', duration_seconds: 1 },
    { model_id: 'prism-motion-turbo', resolution: '720p', duration_seconds: 99 },
  ];
  for (const body of badEstimates) {
    const r = await client.request('POST', '/api/public/estimate', { body });
    assert.ok(
      r.status === 400 || r.status === 404,
      `异常估算请求 ${JSON.stringify(body)} 必须返回 400/404，实际 ${r.status}`,
    );
  }

  const goodEst = await client.request('POST', '/api/public/estimate', {
    body: {
      model_id: 'prism-vision-xl',
      resolution: '1536x1536',
      n: 2,
      monthly_calls: 10,
      price_per_unit_cents: 1,
      discount_bps: 1000,
    },
  });
  assert.equal(goodEst.status, 200, `合法费用估算失败: ${goodEst.status} ${goodEst.text}`);
  const expectedEst = calcExpectedImageCents(goodEst.json.base_unit_cents, '1536x1536', 2, 10000);
  assert.equal(goodEst.json.estimated_cost_cents, expectedEst, '费用估算必须忽略客户端传入的单价/折扣覆盖字段');
  assert.equal(goodEst.json.monthly_estimated_cents, expectedEst * 10);

  // 4) 查询参数含特殊字符时不得出现 500 服务端错误
  const specialQueries = [
    `/api/console/jobs?unit_type=${encodeURIComponent("' OR 1=1--")}&limit=10`,
    `/api/console/jobs?status=${encodeURIComponent('<script>alert(1)</script>')}&limit=-5`,
    `/api/billing/ledger?type=${encodeURIComponent("topup'; DROP TABLE users;--")}&offset=-1`,
    `/api/public/models?unit_type=${encodeURIComponent('image" OR "1"="1')}`,
  ];
  for (const q of specialQueries) {
    const r = await client.request('GET', q);
    assert.ok(r.status < 500, `特殊字符查询 "${q}" 绝不能触发 5xx，实际 ${r.status}: ${r.text}`);
  }

  // 5) CSV 公式注入防护验证
  await adminAdjustBalance(admin, org.id, 1000, "=CMD|'/C calc'!A0 测试公式前缀");
  const csvRes = await client.request('GET', '/api/billing/ledger/export');
  assert.equal(csvRes.status, 200);
  assert.ok(csvRes.text.startsWith('\uFEFF'), 'CSV 导出应以 UTF-8 BOM 开头');
  assert.ok(
    !csvRes.text.includes(',=CMD|') && !csvRes.text.includes(',"=CMD|'),
    `CSV 导出必须对以 "=" 开头的单元格执行公式安全转义，实际内容:\n${csvRes.text}`,
  );

  // 6) 未知 /api/* 路由必须返回严格 JSON 404，而非 HTML SPA Fallback
  const notFoundRes = await client.request('GET', `/api/does-not-exist-${uniqueTag('404')}`);
  assert.equal(notFoundRes.status, 404, `未知 API 路由必须返回 404，实际 ${notFoundRes.status}`);
  assert.match(notFoundRes.headers.get('content-type') || '', /application\/json/i, '未知 API 路由 404 必须返回 JSON');
  assert.ok(notFoundRes.json?.error?.code, `未知 API 路由 404 应返回统一 error 对象: ${notFoundRes.text}`);
});

test('3.5 API Key 速率限制(RPM)、状态禁用/启用切换与对公转账订单并发审批防重复入账', async () => {
  const admin = await loginAdmin();
  const { client, org } = await registerOrg('rpm-bank');

  // 1) 单 Key 每分钟速率限制（rate_limit_rpm = 3）与禁用/重新启用
  const { apiKey, plainKey } = await createApiKey(client, {
    name: 'rpm-limited-key',
    scopes: ['billing:read'],
    rate_limit_rpm: 3,
  });

  // 连续发起 6 次请求，前 3 次应放行，后续必须触发 429 RATE_LIMITED
  const rpmStatuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await client.request('GET', '/api/v1/account/balance', {
      omitCookie: true,
      bearerToken: plainKey,
    });
    rpmStatuses.push(r.status);
  }
  assert.ok(
    rpmStatuses.includes(200) && rpmStatuses.includes(429),
    `rate_limit_rpm=3 时连续 6 次请求必须触发 429，实际状态序列: ${rpmStatuses.join(',')}`,
  );

  // 创建另一个未限流 Key 测试 disabled -> 拒绝 -> active -> 恢复
  const { apiKey: toggleKeyMeta, plainKey: togglePlainKey } = await createApiKey(client, {
    name: 'toggle-status-key',
    scopes: ['billing:read'],
    rate_limit_rpm: 100,
  });
  const disRes = await client.request('PATCH', `/api/console/keys/${toggleKeyMeta.id}`, {
    body: { status: 'disabled' },
  });
  assert.equal(disRes.status, 200, `禁用 API Key 应返回 200，实际 ${disRes.status}: ${disRes.text}`);

  const whileDisabled = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: togglePlainKey,
  });
  assert.ok(
    whileDisabled.status === 401 || whileDisabled.status === 403,
    `disabled 状态的 API Key 必须被拒绝，实际 ${whileDisabled.status}`,
  );

  const reEnableRes = await client.request('PATCH', `/api/console/keys/${toggleKeyMeta.id}`, {
    body: { status: 'active' },
  });
  assert.equal(reEnableRes.status, 200);
  const afterEnable = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: togglePlainKey,
  });
  assert.equal(afterEnable.status, 200, `重新启用 API Key 后应恢复 200，实际 ${afterEnable.status}`);

  // 2) 对公银行转账订单并发审批防重复入账
  const bankOrderRes = await client.request('POST', '/api/billing/orders', {
    body: {
      amount_cents: 8000,
      payment_method: 'bank_transfer',
      bank_reference: `BNK-${uniqueTag('ref')}`,
      note: 'QA对公转账审批并发测试',
    },
  });
  assert.equal(bankOrderRes.status, 201, `创建对公订单失败: ${bankOrderRes.status} ${bankOrderRes.text}`);
  const bankOrderId = bankOrderRes.json.order.id;

  const approveResults = await Promise.all(
    Array.from({ length: 8 }, () => admin.request('POST', `/api/admin/orders/${bankOrderId}/approve`)),
  );
  const approveOk = approveResults.filter((r) => r.status === 200).length;
  assert.ok(approveOk >= 1, `对公审批至少应成功 1 次，状态: ${approveResults.map((r) => r.status)}`);

  const balAfterBank = await client.request('GET', '/api/billing/summary');
  assert.equal(balAfterBank.status, 200);
  assert.equal(
    balAfterBank.json.balance_cents,
    8000,
    `对公订单 8 并发审批只允许入账 1 次 (8000 分)，实际 ${balAfterBank.json.balance_cents}`,
  );

  // 3) 驳回对公订单后，不得再被审批入账
  const rejectOrderRes = await client.request('POST', '/api/billing/orders', {
    body: {
      amount_cents: 4000,
      payment_method: 'bank_transfer',
      bank_reference: `BNK-REJ-${uniqueTag('ref')}`,
    },
  });
  assert.equal(rejectOrderRes.status, 201);
  const rejectOrderId = rejectOrderRes.json.order.id;

  const rejRes = await admin.request('POST', `/api/admin/orders/${rejectOrderId}/reject`, {
    body: { reason: '转账回单不匹配' },
  });
  assert.equal(rejRes.status, 200, `管理员驳回订单应返回 200，实际 ${rejRes.status}: ${rejRes.text}`);

  const approveAfterReject = await admin.request('POST', `/api/admin/orders/${rejectOrderId}/approve`);
  assert.ok(
    approveAfterReject.status >= 400 && approveAfterReject.status < 500,
    `已驳回订单不得再次审批入账，实际 ${approveAfterReject.status}`,
  );

  const balStill8000 = await client.request('GET', '/api/billing/summary');
  assert.equal(balStill8000.json.balance_cents, 8000, '驳回订单不得增加机构余额');
});

test('3.6 控制台 Playground 幂等生图/生视频、会话远程踢下线与审计日志敏感信息脱敏校验', async () => {
  const admin = await loginAdmin();
  const { client, email, password, org } = await registerOrg('play-audit');
  await adminAdjustBalance(admin, org.id, 10000, 'Playground测试余额');

  // 1) Playground 生图 + 幂等校验
  const idemKey = `pg-${crypto.randomBytes(10).toString('hex')}`;
  const pgBody = {
    model_id: 'prism-vision-xl',
    prompt: 'Futuristic glass prism refraction sculpture in studio lighting',
    resolution: '1024x1024',
    n: 1,
  };
  const pg1 = await client.request('POST', '/api/console/playground/image', {
    headers: { 'Idempotency-Key': idemKey },
    body: pgBody,
  });
  assert.ok(pg1.status === 200 || pg1.status === 201, `Playground 生图失败: ${pg1.status} ${pg1.text}`);

  const pg2 = await client.request('POST', '/api/console/playground/image', {
    headers: { 'Idempotency-Key': idemKey },
    body: pgBody,
  });
  assert.ok(pg2.status === 200 || pg2.status === 201);
  assert.equal(pg2.json?.job?.id, pg1.json?.job?.id, 'Playground 相同 Idempotency-Key 必须幂等返回同一 job');

  // 2) Playground 异步视频生成并结算完成
  const pgVid = await client.request('POST', '/api/console/playground/video', {
    body: {
      model_id: 'prism-motion-turbo',
      prompt: 'Slow pan over illuminated modern architectural courtyard',
      resolution: '720p',
      duration_seconds: 2,
      fps: 24,
    },
  });
  assert.equal(pgVid.status, 202, `Playground 生视频应返回 202，实际 ${pgVid.status}: ${pgVid.text}`);
  const pgVidId = pgVid.json?.job?.id;
  assert.ok(pgVidId, 'Playground 生视频应返回 job.id');

  const finalPgVid = await pollUntil(
    async () => {
      const r = await client.request('GET', `/api/console/jobs/${pgVidId}`);
      assert.equal(r.status, 200);
      const st = r.json?.job?.status || r.json?.status;
      return { done: st === 'succeeded' || st === 'failed', value: r.json };
    },
    { timeoutMs: 20000, intervalMs: 250, label: `playground video ${pgVidId}` },
  );
  assert.equal(finalPgVid.job?.status || finalPgVid.status, 'succeeded');

  // 3) 另一设备登录后，在会话列表中远程踢下线
  const secondDevice = new SessionClient();
  await secondDevice.ensureCsrf();
  const devLogin = await secondDevice.request('POST', '/api/auth/login', {
    body: { email, password },
  });
  assert.equal(devLogin.status, 200);

  const me1 = await client.request('GET', '/api/auth/me');
  const currentSessionId = me1.json?.session_id;
  const sessRes = await client.request('GET', '/api/console/sessions');
  assert.equal(sessRes.status, 200, `获取会话列表失败: ${sessRes.status}`);
  const sessions = sessRes.json?.sessions || [];
  assert.ok(sessions.length >= 2, `至少应有 2 个活跃会话，实际 ${sessions.length}`);

  const otherSession = sessions.find((s) => s.id !== currentSessionId && !s.is_current);
  assert.ok(otherSession, `应能识别另一设备的会话: ${sessRes.text}`);

  const kickRes = await client.request('DELETE', `/api/console/sessions/${otherSession.id}`);
  assert.equal(kickRes.status, 200, `远程踢除会话应返回 200，实际 ${kickRes.status}: ${kickRes.text}`);

  const dev2MeAfterKick = await secondDevice.request('GET', '/api/auth/me');
  assert.equal(dev2MeAfterKick.status, 401, '被踢下线的设备会话必须立即返回 401');

  // 4) 创建 API Key 并核查机构审计日志与全局审计日志中绝不泄露明文密码或明文 Key
  const { plainKey } = await createApiKey(client, { name: 'audit-redact-check' });
  const orgAudit = await client.request('GET', '/api/console/audit-logs?limit=50');
  assert.equal(orgAudit.status, 200, `查询机构审计日志失败: ${orgAudit.status}`);
  assert.ok(!orgAudit.text.includes(password), '机构审计日志绝不能包含用户明文密码');
  assert.ok(!orgAudit.text.includes(plainKey), '机构审计日志绝不能包含明文 API Key');

  const adminAudit = await admin.request('GET', `/api/admin/audit-logs?org_id=${org.id}&limit=50`);
  assert.equal(adminAudit.status, 200, `查询全站审计日志失败: ${adminAudit.status}`);
  assert.ok(!adminAudit.text.includes(password), '管理员审计日志绝不能包含用户明文密码');
  assert.ok(!adminAudit.text.includes(plainKey), '管理员审计日志绝不能包含明文 API Key');
});
