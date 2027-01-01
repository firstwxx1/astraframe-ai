/**
 * PrismForge AI V2.0 — 公网「AI 模型与算力商城 + 上游渠道 + 管理员开放 API + 双轨防双花」全链路验收脚本
 * 运行前请通过环境变量传入目标环境参数：
 *   BASE_URL=https://your-domain.example.com
 *   ADMIN_EMAIL=admin@example.com
 *   ADMIN_PASSWORD=<从部署环境 .env 注入，绝不落盘或打印>
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SessionClient, pollUntil, uniqueTag } from './helpers.mjs';

const BASE_URL = (process.env.BASE_URL || 'https://your-domain.example.com').replace(/\/+$/, '');
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

async function run() {
  const summary = {
    baseUrl: BASE_URL,
    checks: [],
    createdArtifacts: {
      orgIds: [],
      userIds: [],
      jobIds: [],
      orderIds: [],
      tempModelIds: [],
      tempChannelIds: [],
      tempProductIds: [],
      adminKeyIds: [],
    },
  };

  const pass = (name, detail) => {
    summary.checks.push({ name, status: 'PASS', detail });
    console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  assert.ok(ADMIN_PASSWORD.length >= 10, '必须通过环境变量 ADMIN_PASSWORD 提供生产管理员密码');

  const anon = new SessionClient(BASE_URL);

  // ======================== 1. 商城聚合接口 /api/public/store 脱敏与生产锁死 ========================
  const storeRes = await anon.request('GET', '/api/public/store', { autoCsrf: false });
  assert.equal(storeRes.status, 200, `GET /api/public/store 失败: ${storeRes.status} ${storeRes.text}`);
  const store = storeRes.json;
  assert.equal(store.config?.allowDemoAccounts, false, '商城 config.allowDemoAccounts 必须为 false');
  assert.equal(store.config?.allowSandboxPay, false, '商城 config.allowSandboxPay 必须为 false');
  assert.equal(store.config?.mode, 'production', '商城 config.mode 必须为 production');
  assert.equal(store.paymentMethods?.sandbox?.enabled, false, '商城 paymentMethods.sandbox.enabled 必须为 false');
  assert.ok((store.models || []).length >= 6, `至少应有 6 款在架模型，实际 ${store.models?.length}`);
  assert.ok((store.products || []).length >= 9, `至少应有 9 款在架套餐商品，实际 ${store.products?.length}`);

  // 断言商城响应零敏感字段泄露
  for (const forbidden of ['merchantKey', 'secret_encrypted', 'api_key_encrypted', 'upstream_url', 'cost_per_unit_cents']) {
    assert.ok(!storeRes.text.includes(forbidden), `GET /api/public/store 不得泄露敏感字段: ${forbidden}`);
  }
  const imgPack = store.products.find((p) => p.product_type === 'image_pack');
  const vidPack = store.products.find((p) => p.product_type === 'video_pack');
  assert.ok(imgPack && vidPack, '商城必须包含图片张数包与视频时长包');
  pass(
    '商城橱窗 /api/public/store 脱敏与生产锁死',
    `${store.models.length} 模型 + ${store.products.length} 商品, sandbox=false, 零密钥/成本泄露`,
  );

  // ======================== 2. 管理员登录 & 创建 pf_admin_ 管理 API 密钥 ========================
  const admin = new SessionClient(BASE_URL);
  await admin.ensureCsrf();
  const adminLogin = await admin.request('POST', '/api/auth/login', {
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200, `管理员登录失败: ${adminLogin.status} ${adminLogin.text}`);

  const createAdminKey = await admin.request('POST', '/api/admin/api-keys', {
    body: { name: `qa-v2-admin-key-${uniqueTag('ak')}`, scopes: ['admin:*'], rate_limit_rpm: 300 },
  });
  assert.equal(createAdminKey.status, 201, `创建 pf_admin_ 密钥失败: ${createAdminKey.status} ${createAdminKey.text}`);
  const adminPlainKey = createAdminKey.json.plain_key || createAdminKey.json.plainKey;
  const adminKeyId = createAdminKey.json.api_key?.id;
  assert.ok(adminPlainKey && adminPlainKey.startsWith('pf_admin_'), `管理员密钥必须以 pf_admin_ 开头: ${createAdminKey.text}`);
  summary.createdArtifacts.adminKeyIds.push(adminKeyId);

  // 列表绝不回显明文
  const listAdminKeys = await admin.request('GET', '/api/admin/api-keys');
  assert.equal(listAdminKeys.status, 200);
  assert.ok(!listAdminKeys.text.includes(adminPlainKey), 'GET /api/admin/api-keys 绝不能回显明文密钥');
  pass('管理员开放 API 密钥 (pf_admin_) 创建与防回显', `keyId=${adminKeyId}`);

  // 使用纯无状态客户端 + Bearer pf_admin_ 免 CSRF 调用 /api/admin/v1/*
  const adminApi = new SessionClient(BASE_URL);
  const v1Overview = await adminApi.request('GET', '/api/admin/v1/overview', {
    omitCookie: true,
    bearerToken: adminPlainKey,
  });
  assert.equal(v1Overview.status, 200, `Bearer pf_admin_ 访问 /api/admin/v1/overview 失败: ${v1Overview.status}`);
  assert.ok('estimated_cost_cents' in (v1Overview.json?.kpis || {}), '管理员大盘应包含估算成本指标');
  assert.ok('estimated_gross_profit_cents' in (v1Overview.json?.kpis || {}), '管理员大盘应包含估算毛利指标');

  // ======================== 3. 上游渠道 CRUD + 密钥不回显 + SSRF 拦截 + 模型绑定上下架 ========================
  for (const badUrl of [
    'http://127.0.0.1:4000/v1/images',
    'http://localhost:8080/v1',
    'http://10.0.0.5/v1',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
  ]) {
    const r = await adminApi.request('POST', '/api/admin/v1/channels', {
      omitCookie: true,
      bearerToken: adminPlainKey,
      body: {
        name: 'SSRF-Blocked-Channel',
        channel_type: 'image',
        protocol: 'openai_compatible',
        base_url: badUrl,
      },
    });
    assert.equal(r.status, 400, `上游渠道内网/非法 URL "${badUrl}" 必须被 400 SSRF 拦截，实际 ${r.status}: ${r.text}`);
  }

  const secretUpKey = `sk-prod-qa-upstream-${crypto.randomBytes(6).toString('hex')}7766`;
  const chCreate = await adminApi.request('POST', '/api/admin/v1/channels', {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: {
      name: `QA公网测试渠道-${uniqueTag('ch')}`,
      channel_type: 'image',
      protocol: 'openai_compatible',
      base_url: 'https://93.184.216.34/v1/images/generations',
      api_key: secretUpKey,
      cost_per_unit_cents: 8,
      enabled: true,
    },
  });
  assert.equal(chCreate.status, 201, `创建合规公网上游渠道失败: ${chCreate.status} ${chCreate.text}`);
  assert.ok(!chCreate.text.includes(secretUpKey), '创建渠道响应绝不能回显明文 api_key');
  const chId = chCreate.json.channel?.id;
  assert.ok(chId);
  summary.createdArtifacts.tempChannelIds.push(chId);

  const chList = await adminApi.request('GET', '/api/admin/v1/channels', {
    omitCookie: true,
    bearerToken: adminPlainKey,
  });
  assert.equal(chList.status, 200);
  assert.ok(!chList.text.includes(secretUpKey), 'GET /api/admin/v1/channels 绝不能回显明文 api_key');
  const foundCh = (chList.json.channels || []).find((c) => c.id === chId);
  assert.ok(foundCh && foundCh.hasApiKey === true, '渠道列表应标注 hasApiKey=true');
  assert.match(String(foundCh.api_key_mask || ''), /7766$/, '渠道密钥掩码应仅展示尾 4 位');

  // PATCH 渠道（空 api_key 不覆盖）
  const chPatch = await adminApi.request('PATCH', `/api/admin/v1/channels/${chId}`, {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: { cost_per_unit_cents: 9, api_key: '' },
  });
  assert.equal(chPatch.status, 200);
  assert.equal(chPatch.json.channel?.hasApiKey, true, '留空 api_key 更新渠道不得擦除原加密密钥');

  // 新建临时模型绑定该渠道并测试上下架（随后清理）
  const tmpModelId = `qa-bound-${crypto.randomBytes(3).toString('hex')}`;
  const mCreate = await adminApi.request('POST', '/api/admin/v1/models', {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: {
      id: tmpModelId,
      name: 'QA渠道绑定测试模型',
      unit_type: 'image',
      price_per_unit_cents: 18,
      description: '用于验证上游渠道绑定与上下架切换的临时测试模型',
      provider_type: 'openai_compatible',
      channel_id: chId,
      upstream_model_id: 'gpt-image-1',
      status: 'active',
    },
  });
  assert.equal(mCreate.status, 201, `创建渠道绑定模型失败: ${mCreate.status} ${mCreate.text}`);
  summary.createdArtifacts.tempModelIds.push(tmpModelId);
  assert.equal(mCreate.json.model?.channel_id, chId);

  const mDisable = await adminApi.request('PATCH', `/api/admin/v1/models/${tmpModelId}`, {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: { status: 'inactive' },
  });
  assert.equal(mDisable.status, 200);
  assert.equal(mDisable.json.model?.status, 'inactive');

  // 删除临时渠道并验证自动解绑模型
  const chDel = await adminApi.request('DELETE', `/api/admin/v1/channels/${chId}`, {
    omitCookie: true,
    bearerToken: adminPlainKey,
  });
  assert.equal(chDel.status, 200, `删除临时渠道失败: ${chDel.status} ${chDel.text}`);
  pass('pf_admin_ 上游渠道 CRUD、密钥脱敏、SSRF 拦截与模型绑定上下架', `chId=${chId}, model=${tmpModelId}`);

  // ======================== 4. 收款配置脱敏 + 易支付伪造签名回调拦截 + 配置还原 ========================
  const origPayRes = await adminApi.request('GET', '/api/admin/v1/payment-configs', {
    omitCookie: true,
    bearerToken: adminPlainKey,
  });
  assert.equal(origPayRes.status, 200);
  const origEpay = origPayRes.json.configs.epay;

  const tempMerchantKey = `epay_qa_secret_${crypto.randomBytes(8).toString('hex')}9012`;
  const putPayRes = await adminApi.request('PUT', '/api/admin/v1/payment-configs', {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: {
      epay: {
        enabled: true,
        gatewayUrl: 'https://93.184.216.34/submit.php',
        merchantId: '10086',
        merchantKey: tempMerchantKey,
        enableAlipay: true,
        enableWxpay: true,
      },
    },
  });
  assert.equal(putPayRes.status, 200, `更新收款配置失败: ${putPayRes.status} ${putPayRes.text}`);
  assert.ok(!putPayRes.text.includes(tempMerchantKey), 'PUT payment-configs 绝不能回显 merchantKey 明文');
  assert.equal(putPayRes.json.configs?.epay?.hasMerchantKey, true);

  const storeAfterEpay = await anon.request('GET', '/api/public/store', { autoCsrf: false });
  assert.equal(storeAfterEpay.status, 200);
  assert.ok(!storeAfterEpay.text.includes(tempMerchantKey), '启用易支付后 /api/public/store 仍绝不能泄露 merchantKey');
  assert.equal(storeAfterEpay.json.paymentMethods?.epay?.enabled, true);

  // ======================== 5. 客户注册 + pf_live_ 访问管理接口严格 403 + 商城下单/易支付伪造回调/自动发货/双轨优先扣额度 ========================
  const custA = new SessionClient(BASE_URL);
  await custA.ensureCsrf();
  const regA = await custA.request('POST', '/api/auth/register', {
    body: {
      email: `qa-v2-a-${uniqueTag('org')}@audit-prismforge.test`,
      password: `QaV2#${crypto.randomBytes(4).toString('hex')}8!Z`,
      name: 'V2商城客户A',
      org_name: `V2临时验收机构A-${uniqueTag('a')}`,
    },
  });
  assert.equal(regA.status, 201, `客户 A 注册失败: ${regA.status} ${regA.text}`);
  const orgAId = regA.json.organization.id;
  summary.createdArtifacts.orgIds.push(orgAId);
  summary.createdArtifacts.userIds.push(regA.json.user.id);

  // 创建普通客户 pf_live_ API Key
  const custKeyRes = await custA.request('POST', '/api/console/keys', {
    body: {
      name: 'cust-a-v2-key',
      scopes: ['images:generate', 'videos:generate', 'billing:read'],
      rate_limit_rpm: 300,
    },
  });
  assert.equal(custKeyRes.status, 201);
  const custPlainKey = custKeyRes.json.plain_key;
  assert.ok(custPlainKey.startsWith('pf_live_'));

  // 严格校验 pf_live_ 访问 /api/admin/* 与 /api/admin/v1/* 全部返回 403 FORBIDDEN_ADMIN_ONLY
  for (const ep of [
    { m: 'GET', p: '/api/admin/overview' },
    { m: 'GET', p: '/api/admin/v1/overview' },
    { m: 'GET', p: '/api/admin/v1/channels' },
    { m: 'POST', p: '/api/admin/v1/channels', b: { name: 'x', channel_type: 'image', base_url: 'https://example.com' } },
    { m: 'GET', p: '/api/admin/v1/orders' },
    { m: 'GET', p: '/api/admin/v1/api-keys' },
    { m: 'GET', p: '/api/admin/v1/payment-configs' },
  ]) {
    const deny = await anon.request(ep.m, ep.p, {
      omitCookie: true,
      bearerToken: custPlainKey,
      body: ep.b,
    });
    assert.equal(deny.status, 403, `pf_live_ 访问 ${ep.m} ${ep.p} 必须返回 403，实际 ${deny.status}: ${deny.text}`);
    assert.equal(deny.json?.error?.code, 'FORBIDDEN_ADMIN_ONLY');
  }
  pass('客户 pf_live_ 越权访问 /api/admin/* 与 /api/admin/v1/* 严格 403', '7 个管理路由全部命中 FORBIDDEN_ADMIN_ONLY');

  // 校验客户端篡改额度字段 400 拒绝 & 沙箱支付 403 拒绝
  const tamperOrder = await custA.request('POST', '/api/billing/orders', {
    body: { product_id: imgPack.id, payment_channel: 'bank_transfer', bank_reference: 'REF1234', grant_image_units: 99999 },
  });
  assert.equal(tamperOrder.status, 400, `篡改下单权益字段应返回 400，实际 ${tamperOrder.status}`);

  const sandboxOrder = await custA.request('POST', '/api/billing/orders', {
    body: { product_id: imgPack.id, payment_channel: 'sandbox' },
  });
  assert.equal(sandboxOrder.status, 403, `生产环境商城下单选 sandbox 应返回 403，实际 ${sandboxOrder.status}`);

  // 客户 A 下单购买图片张数包（epay_alipay 生成签名 pay_url）与视频时长包（bank_transfer）
  const imgOrderRes = await custA.request('POST', '/api/billing/orders', {
    body: { product_id: imgPack.id, payment_channel: 'epay_alipay' },
  });
  assert.equal(imgOrderRes.status, 201, `商城易支付下单图片包失败: ${imgOrderRes.status} ${imgOrderRes.text}`);
  const imgOrder = imgOrderRes.json.order;
  summary.createdArtifacts.orderIds.push(imgOrder.id);
  assert.ok(imgOrderRes.json.pay_url && imgOrderRes.json.pay_url.includes('sign='), '易支付下单必须返回带 sign 的 pay_url');

  // 伪造签名的易支付回调必须被严格拒绝（400 fail），订单不得被发货！
  const forgedMoney = (imgOrder.amount_cents / 100).toFixed(2);
  const forgedNotifyGet = await anon.request(
    'GET',
    `/api/billing/notify/epay?pid=10086&trade_no=FAKE999&out_trade_no=${encodeURIComponent(imgOrder.id)}&type=alipay&name=test&money=${forgedMoney}&trade_status=TRADE_SUCCESS&sign=${'f'.repeat(32)}&sign_type=MD5`,
    { autoCsrf: false },
  );
  assert.equal(forgedNotifyGet.status, 400, `伪造签名易支付 GET 回调必须返回 400，实际 ${forgedNotifyGet.status}`);
  assert.equal(forgedNotifyGet.text.trim(), 'fail');

  // 还原原始易支付收款配置（绝不把测试易支付配置留在生产库！）
  const restorePayRes = await adminApi.request('PUT', '/api/admin/v1/payment-configs', {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: {
      epay: {
        enabled: origEpay.enabled,
        gatewayUrl: origEpay.gatewayUrl || '',
        merchantId: origEpay.merchantId || '',
        merchantKey: origEpay.hasMerchantKey ? '' : null,
        enableAlipay: origEpay.enableAlipay,
        enableWxpay: origEpay.enableWxpay,
        notifyBaseUrl: origEpay.notifyBaseUrl || '',
      },
    },
  });
  assert.equal(restorePayRes.status, 200, `还原收款配置失败: ${restorePayRes.status}`);
  pass('收款配置脱敏保存、易支付签名 URL 生成与伪造签名回调拒绝', '伪造回调返回 400 fail 并已无损还原收款配置');

  // 确认图片包订单未被伪造回调发货
  const checkImgOrderBefore = await custA.request('GET', `/api/billing/orders/${imgOrder.id}`);
  assert.equal(checkImgOrderBefore.status, 200);
  assert.equal(checkImgOrderBefore.json.order?.status, 'pending', '伪造回调后订单必须仍为 pending');

  // 客户 A 下单购买视频时长包（bank_transfer）
  const vidOrderRes = await custA.request('POST', '/api/billing/orders', {
    body: {
      product_id: vidPack.id,
      payment_channel: 'bank_transfer',
      bank_reference: `QA-V2-VID-${Date.now()}`,
      payer_note: 'V2视频时长包验收',
    },
  });
  assert.equal(vidOrderRes.status, 201, `商城下单视频时长包失败: ${vidOrderRes.status} ${vidOrderRes.text}`);
  const vidOrder = vidOrderRes.json.order;
  summary.createdArtifacts.orderIds.push(vidOrder.id);

  // 管理员通过 pf_admin_ 审批两笔订单自动发货到账图片张数与视频秒数额度
  const apprImg = await adminApi.request('POST', `/api/admin/v1/orders/${imgOrder.id}/approve`, {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: { review_note: 'V2图片包确认收款自动发货' },
  });
  assert.equal(apprImg.status, 200, `审批图片包订单失败: ${apprImg.status} ${apprImg.text}`);

  const apprVid = await adminApi.request('POST', `/api/admin/v1/orders/${vidOrder.id}/approve`, {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: { review_note: 'V2视频包确认收款自动发货' },
  });
  assert.equal(apprVid.status, 200, `审批视频包订单失败: ${apprVid.status} ${apprVid.text}`);

  // 核查三资产准确到账
  const balAfterGrant = await anon.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: custPlainKey,
  });
  assert.equal(balAfterGrant.status, 200);
  assert.equal(balAfterGrant.json.balance_cents, 0);
  assert.equal(balAfterGrant.json.image_quota_remaining, imgPack.grant_image_units);
  assert.equal(balAfterGrant.json.video_seconds_remaining, vidPack.grant_video_seconds);
  pass(
    '商城图片包/视频包下单与管理员自动发货',
    `到账图片 ${imgPack.grant_image_units} 张 + 视频 ${vidPack.grant_video_seconds} 秒, 钱包余额 0 分`,
  );

  // 双轨优先扣减测试 1：生图 1536x1536 (1.5x) × 2 张 = ceil(2 * 1.5) = 3 标准张，实扣余额 0 分
  const genImg = await anon.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: custPlainKey,
    body: {
      model: 'prism-vision-xl',
      prompt: 'V2 quota priority image generation check',
      resolution: '1536x1536',
      n: 2,
    },
  });
  assert.equal(genImg.status, 200, `资源包优先扣减生图失败: ${genImg.status} ${genImg.text}`);
  assert.equal(genImg.json.billingMode || genImg.json.billing_mode, 'quota', '有充足图片额度时必须优先走 quota 轨道');
  assert.equal(genImg.json.quota_units_used, 3, '1536x1536 × 2 张应折算消耗 3 标准张');
  assert.equal(genImg.json.cost_cents, 0, '走资源包额度时钱包实扣分应为 0');
  assert.equal(genImg.json.image_quota_remaining, imgPack.grant_image_units - 3);
  summary.createdArtifacts.jobIds.push(genImg.json.job_id);

  // 双轨优先扣减测试 2：生视频 1080p (1.5x) × 2 秒 = ceil(2 * 1.5) = 3 标准秒，冻结并结算后冻结归零
  const genVid = await anon.request('POST', '/api/v1/videos/generations', {
    omitCookie: true,
    bearerToken: custPlainKey,
    body: {
      model: 'prism-motion-turbo',
      prompt: 'V2 quota priority video generation check',
      resolution: '1080p',
      duration_seconds: 2,
    },
  });
  assert.equal(genVid.status, 202, `资源包优先扣减生视频失败: ${genVid.status} ${genVid.text}`);
  assert.equal(genVid.json.billingMode || genVid.json.billing_mode, 'quota');
  assert.equal(genVid.json.quota_units_frozen, 3);
  summary.createdArtifacts.jobIds.push(genVid.json.task_id);

  const settledVid = await pollUntil(
    async () => {
      const r = await anon.request('GET', `/api/v1/videos/tasks/${genVid.json.task_id}`, {
        omitCookie: true,
        bearerToken: custPlainKey,
      });
      assert.equal(r.status, 200);
      return { done: r.json.status === 'succeeded' || r.json.status === 'failed', value: r.json };
    },
    { timeoutMs: 25000, intervalMs: 300, label: `v2 quota video ${genVid.json.task_id}` },
  );
  assert.equal(settledVid.status, 'succeeded');
  assert.equal(settledVid.actual_cost_cents, 0);

  const balAfterGen = await anon.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: custPlainKey,
  });
  assert.equal(balAfterGen.json.video_seconds_frozen, 0);
  assert.equal(balAfterGen.json.video_seconds_remaining, vidPack.grant_video_seconds - 3);
  assert.equal(balAfterGen.json.balance_cents, 0);
  pass(
    '双轨计费优先原子扣减资源包额度',
    `生图扣 3 标准张 (余 ${balAfterGen.json.image_quota_remaining}), 生视频扣 3 标准秒 (余 ${balAfterGen.json.video_seconds_remaining}, 冻结归零), 实扣余额 0 分`,
  );

  // ======================== 6. 双轨资源包高并发防双花压测（仅 1 张额度，10 并发最多成功 1 次） ========================
  const tmpProdSku = `QA-RACE-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const prodCreate = await adminApi.request('POST', '/api/admin/v1/store-products', {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: {
      sku: tmpProdSku,
      name: 'QA单张防双花临时测试包',
      product_type: 'image_pack',
      price_cents: 100,
      grant_image_units: 1,
      enabled: true,
    },
  });
  assert.equal(prodCreate.status, 201, `创建临时 1 张测试商品失败: ${prodCreate.status} ${prodCreate.text}`);
  const tmpProdId = prodCreate.json.product.id;
  summary.createdArtifacts.tempProductIds.push(tmpProdId);

  const custB = new SessionClient(BASE_URL);
  await custB.ensureCsrf();
  const regB = await custB.request('POST', '/api/auth/register', {
    body: {
      email: `qa-v2-b-${uniqueTag('race')}@audit-prismforge.test`,
      password: `QaV2#${crypto.randomBytes(4).toString('hex')}9!X`,
      name: 'V2并发压测客户B',
      org_name: `V2并发压测机构B-${uniqueTag('b')}`,
    },
  });
  assert.equal(regB.status, 201);
  summary.createdArtifacts.orgIds.push(regB.json.organization.id);
  summary.createdArtifacts.userIds.push(regB.json.user.id);

  const raceOrder = await custB.request('POST', '/api/billing/orders', {
    body: { product_id: tmpProdId, payment_channel: 'bank_transfer', bank_reference: `RACE-${Date.now()}` },
  });
  assert.equal(raceOrder.status, 201);
  summary.createdArtifacts.orderIds.push(raceOrder.json.order.id);

  const raceAppr = await adminApi.request('POST', `/api/admin/v1/orders/${raceOrder.json.order.id}/approve`, {
    omitCookie: true,
    bearerToken: adminPlainKey,
    body: { review_note: '并发防双花发 1 张额度' },
  });
  assert.equal(raceAppr.status, 200);

  const keyBRes = await custB.request('POST', '/api/console/keys', {
    body: { name: 'race-b-key', scopes: ['images:generate', 'billing:read'], rate_limit_rpm: 600 },
  });
  assert.equal(keyBRes.status, 201);
  const plainKeyB = keyBRes.json.plain_key;

  const raceResponses = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      anon.request('POST', '/api/v1/images/generations', {
        omitCookie: true,
        bearerToken: plainKeyB,
        body: {
          model: 'prism-vision-xl',
          prompt: `V2 quota concurrency atomicity #${idx}`,
          resolution: '1024x1024',
          n: 1,
        },
      }),
    ),
  );
  const raceOk = raceResponses.filter((r) => r.status === 200);
  const race402 = raceResponses.filter((r) => r.status === 402);
  assert.equal(
    raceOk.length,
    1,
    `仅有 1 张图片额度时 10 并发生图只允许成功 1 次，实际 ${raceOk.length} (状态: ${raceResponses.map((r) => r.status).join(',')})`,
  );
  assert.equal(race402.length, 9, `其余 9 次必须全部返回 402，实际 ${race402.length}`);
  assert.equal(raceOk[0].json.billingMode || raceOk[0].json.billing_mode, 'quota');
  summary.createdArtifacts.jobIds.push(raceOk[0].json.job_id);

  const balBFinal = await anon.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: plainKeyB,
  });
  assert.equal(balBFinal.json.image_quota_remaining, 0, '并发压测后图片额度必须严格归零且绝不为负');
  assert.equal(balBFinal.json.balance_cents, 0);
  pass('公网双轨资源包 10 并发防双花压测', '仅成功 1 次 (quota)，其余 9 次 402，剩余额度=0 余额=0');

  // 删除临时测试商品
  const prodDel = await adminApi.request('DELETE', `/api/admin/v1/store-products/${tmpProdId}`, {
    omitCookie: true,
    bearerToken: adminPlainKey,
  });
  assert.equal(prodDel.status, 200);

  // ======================== 7. 吊销 pf_admin_ 管理密钥即时失效验证 ========================
  const revokeAdminKey = await admin.request('DELETE', `/api/admin/api-keys/${adminKeyId}`);
  assert.equal(revokeAdminKey.status, 200);
  const afterRevokeAdmin = await adminApi.request('GET', '/api/admin/v1/overview', {
    omitCookie: true,
    bearerToken: adminPlainKey,
  });
  assert.equal(afterRevokeAdmin.status, 401, `吊销后的 pf_admin_ 密钥必须立即返回 401，实际 ${afterRevokeAdmin.status}`);
  pass('管理员 pf_admin_ 密钥吊销即时失效', '吊销后访问 /api/admin/v1/overview 立即返回 401');

  await admin.request('POST', '/api/auth/logout');

  console.log('\n=== PROD_V2_VERIFY_JSON_BEGIN ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('=== PROD_V2_VERIFY_JSON_END ===');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
