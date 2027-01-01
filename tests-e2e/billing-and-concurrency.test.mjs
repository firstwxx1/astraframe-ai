/**
 * PrismForge AI — 精准计费、账本平账、高并发防双花与 API Key 安全边界 QA 验证套件
 * 对齐 docs/API_CONTRACT.md
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  calcExpectedImageCents,
  calcExpectedVideoCents,
  pollUntil,
  registerOrg,
  loginAdmin,
  adminAdjustBalance,
  createApiKey,
  fetchModelsMap,
} from './helpers.mjs';

test('4.1 图片按张精准计费（多分辨率、多张数、机构折扣、非法参数与价格字段篡改校验）', async () => {
  const models = await fetchModelsMap();
  const imgModel = models.get('prism-vision-xl') || Array.from(models.values()).find((m) => m.unit_type === 'image');
  assert.ok(imgModel, '未找到可用图像模型');

  const admin = await loginAdmin();
  const { client, org } = await registerOrg('img-bill');
  await adminAdjustBalance(admin, org.id, 10000, '图像精准计费测试初始余额');
  const { plainKey } = await createApiKey(client);

  let expectedBalance = 10000;

  // Case A-0: 模拟客户端附加价格字段，验证服务端直接 400 拒绝且余额零变动
  const tamperRes = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    body: {
      model: imgModel.id,
      prompt: 'Client price override check',
      resolution: '1024x1024',
      n: 1,
      price_cents: 1,
      cost_cents: 0,
      amount_cents: 0,
    },
  });
  assert.equal(
    tamperRes.status,
    400,
    `携带客户端价格覆盖字段必须被 400 拒绝，实际 ${tamperRes.status}: ${tamperRes.text}`,
  );

  // Case A: 1024x1024, 1 张
  const c1 = calcExpectedImageCents(imgModel.price_per_unit_cents, '1024x1024', 1, 10000);
  const r1 = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    body: {
      model: imgModel.id,
      prompt: 'Minimalist industrial product studio photography',
      resolution: '1024x1024',
      n: 1,
    },
  });
  assert.equal(r1.status, 200, `图像生成(1张)失败: ${r1.status} ${r1.text}`);
  assert.equal(r1.json.cost_cents, c1, `1张 1024x1024 扣费应为 ${c1} 分，实际 ${r1.json.cost_cents}`);
  expectedBalance -= c1;
  assert.equal(r1.json.balance_after_cents, expectedBalance, '扣费后余额必须精确匹配');
  assert.equal(r1.json.data?.length, 1, '返回图像张数应为 1');

  // Case B: 1536x1536 (1.5x), 4 张
  const c2 = calcExpectedImageCents(imgModel.price_per_unit_cents, '1536x1536', 4, 10000);
  const r2 = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    body: {
      model: imgModel.id,
      prompt: 'Architectural concrete pavilion in warm amber light',
      resolution: '1536x1536',
      n: 4,
    },
  });
  assert.equal(r2.status, 200, `图像生成(4张 1536x1536)失败: ${r2.status} ${r2.text}`);
  assert.equal(r2.json.cost_cents, c2, `4张 1536x1536 扣费应为 ${c2} 分，实际 ${r2.json.cost_cents}`);
  expectedBalance -= c2;
  assert.equal(r2.json.balance_after_cents, expectedBalance);
  assert.equal(r2.json.data?.length, 4);

  // Case C: 设置机构折扣 8500 bps (85 折) + 2048x2048 (2.0x) 3 张
  const discRes = await admin.request('PATCH', `/api/admin/orgs/${org.id}`, {
    body: { discount_bps: 8500 },
  });
  assert.equal(discRes.status, 200, `设置机构折扣失败: ${discRes.status} ${discRes.text}`);

  const c3 = calcExpectedImageCents(imgModel.price_per_unit_cents, '2048x2048', 3, 8500);
  const r3 = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    body: {
      model: imgModel.id,
      prompt: 'Precision mechanical watch macro studio shot',
      resolution: '2048x2048',
      n: 3,
    },
  });
  assert.equal(r3.status, 200, `折扣图像生成失败: ${r3.status} ${r3.text}`);
  assert.equal(r3.json.discount_bps, 8500);
  assert.equal(r3.json.cost_cents, c3, `85折 3张 2048x2048 扣费应为 ${c3} 分，实际 ${r3.json.cost_cents}`);
  expectedBalance -= c3;
  assert.equal(r3.json.balance_after_cents, expectedBalance);

  // Case D: 非法张数/非法分辨率拦截（负数、零、小数、超大张数）且余额零变动
  const invalidPayloads = [
    { model: imgModel.id, prompt: 'test', resolution: '1024x1024', n: -1 },
    { model: imgModel.id, prompt: 'test', resolution: '1024x1024', n: 0 },
    { model: imgModel.id, prompt: 'test', resolution: '1024x1024', n: 1.5 },
    { model: imgModel.id, prompt: 'test', resolution: '1024x1024', n: 99 },
    { model: imgModel.id, prompt: 'test', resolution: '9999x9999', n: 1 },
  ];
  for (const payload of invalidPayloads) {
    const bad = await client.request('POST', '/api/v1/images/generations', {
      omitCookie: true,
      bearerToken: plainKey,
      body: payload,
    });
    assert.equal(bad.status, 400, `非法生图参数 ${JSON.stringify(payload)} 必须返回 400，实际 ${bad.status}`);
  }

  const balCheck = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: plainKey,
  });
  assert.equal(balCheck.status, 200);
  assert.equal(balCheck.json.balance_cents, expectedBalance, '非法请求后账户余额不得变化');
});

test('4.2 视频按秒精准计费（原子冻结 -> 异步按秒结算 -> 账本流水严格平账）', async () => {
  const models = await fetchModelsMap();
  const vidModel = models.get('prism-motion-turbo') || Array.from(models.values()).find((m) => m.unit_type === 'video');
  assert.ok(vidModel, '未找到可用视频模型');

  const admin = await loginAdmin();
  const { client, org } = await registerOrg('vid-bill');
  const initialCents = 20000;
  await adminAdjustBalance(admin, org.id, initialCents, '视频按秒计费初始余额');
  const { plainKey } = await createApiKey(client);

  // 非法秒数拦截
  for (const badDur of [-5, 0, 1, 3.5, 60]) {
    const badRes = await client.request('POST', '/api/v1/videos/generations', {
      omitCookie: true,
      bearerToken: plainKey,
      body: {
        model: vidModel.id,
        prompt: 'cinematic drone orbit',
        resolution: '720p',
        duration_seconds: badDur,
      },
    });
    assert.equal(badRes.status, 400, `非法视频秒数 ${badDur} 必须返回 400，实际 ${badRes.status}`);
  }

  // Case A: 720p 5 秒 & Case B: 1080p 10 秒
  const cases = [
    { resolution: '720p', duration_seconds: 5 },
    { resolution: '1080p', duration_seconds: 10 },
  ];

  let expectedBalance = initialCents;
  for (const c of cases) {
    const expectedFrozen = calcExpectedVideoCents(vidModel.price_per_unit_cents, c.resolution, c.duration_seconds, 10000);
    const submitRes = await client.request('POST', '/api/v1/videos/generations', {
      omitCookie: true,
      bearerToken: plainKey,
      body: {
        model: vidModel.id,
        prompt: `Cinematic architectural walkthrough (${c.resolution} ${c.duration_seconds}s)`,
        resolution: c.resolution,
        duration_seconds: c.duration_seconds,
      },
    });
    assert.equal(submitRes.status, 202, `提交视频任务应返回 202，实际 ${submitRes.status}: ${submitRes.text}`);
    assert.equal(submitRes.json.frozen_cents, expectedFrozen, `视频冻结额应为 ${expectedFrozen} 分`);
    assert.equal(submitRes.json.balance_after_cents, expectedBalance - expectedFrozen, '下单瞬间可用余额应精确扣除冻结额');

    const taskId = submitRes.json.task_id || submitRes.json.job_id;
    assert.ok(taskId, '应返回 task_id');

    // 轮询直至任务完成
    const finalTask = await pollUntil(
      async () => {
        const t = await client.request('GET', `/api/v1/videos/tasks/${taskId}`, {
          omitCookie: true,
          bearerToken: plainKey,
        });
        assert.equal(t.status, 200, `查询视频任务失败: ${t.status} ${t.text}`);
        const st = t.json?.status;
        if (st === 'succeeded' || st === 'failed') {
          return { done: true, value: t.json };
        }
        return { done: false, value: t.json };
      },
      { timeoutMs: 20000, intervalMs: 250, label: `video task ${taskId}` },
    );

    assert.equal(finalTask.status, 'succeeded', `内置视频任务应成功完成: ${JSON.stringify(finalTask)}`);
    const actualDuration = finalTask.actual_duration_seconds ?? finalTask.actual_quantity ?? c.duration_seconds;
    const expectedActualCost = calcExpectedVideoCents(vidModel.price_per_unit_cents, c.resolution, actualDuration, 10000);
    const actualCost = finalTask.actual_cost_cents ?? finalTask.cost_cents;
    assert.equal(actualCost, expectedActualCost, `视频按实际秒数 (${actualDuration}s) 结算应为 ${expectedActualCost} 分，实际 ${actualCost}`);
    assert.ok(finalTask.video_url, '完成的视频任务必须提供 video_url');

    expectedBalance -= expectedActualCost;

    // 校验当前余额与冻结额清零
    const bal = await client.request('GET', '/api/v1/account/balance', {
      omitCookie: true,
      bearerToken: plainKey,
    });
    assert.equal(bal.status, 200);
    assert.equal(bal.json.frozen_cents, 0, '视频结算完成后 frozen_cents 必须归零');
    assert.equal(bal.json.balance_cents, expectedBalance, '视频结算后余额必须与按秒公式精确一致');
  }

  // 验证账本流水双录平账：所有流水的 amount_cents 代数和 === 最终 balance_cents
  const ledgerRes = await client.request('GET', '/api/billing/ledger?limit=100');
  assert.equal(ledgerRes.status, 200, `查询账本失败: ${ledgerRes.status}`);
  const entries = ledgerRes.json?.entries || [];
  assert.ok(entries.length >= 3, '账本应包含调账与视频冻结/结算记录');

  const sumAmount = entries.reduce((acc, e) => acc + Number(e.amount_cents || 0), 0);
  const sumFrozen = entries.reduce((acc, e) => acc + Number(e.frozen_delta_cents || 0), 0);
  assert.equal(sumAmount, expectedBalance, `账本流水 amount_cents 总和 (${sumAmount}) 必须等于当前可用余额 (${expectedBalance})`);
  assert.equal(sumFrozen, 0, `账本流水 frozen_delta_cents 总和 (${sumFrozen}) 必须归零`);

  // 验证 CSV 导出带 UTF-8 BOM
  const csvRes = await client.request('GET', '/api/billing/ledger/export');
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type') || '', /text\/csv/i);
  assert.ok(csvRes.text.startsWith('\uFEFF'), '账单 CSV 导出必须包含 UTF-8 BOM');
});

test('4.3 高并发防双花压测（图像 15 并发 + 视频 15 并发，余额仅够 1 次，最多成功 1 次且余额绝不为负）', async () => {
  const models = await fetchModelsMap();
  const imgModel = models.get('prism-vision-xl') || Array.from(models.values()).find((m) => m.unit_type === 'image');
  const vidModel = models.get('prism-motion-turbo') || Array.from(models.values()).find((m) => m.unit_type === 'video');
  const admin = await loginAdmin();

  // --- 图像 15 并发防双花 ---
  {
    const { client, org } = await registerOrg('race-img');
    const singleImgCost = calcExpectedImageCents(imgModel.price_per_unit_cents, '1024x1024', 1, 10000);
    await adminAdjustBalance(admin, org.id, singleImgCost, '图像并发压测精准余额(仅够1次)');
    const { plainKey } = await createApiKey(client, { rate_limit_rpm: 600 });

    const requests = Array.from({ length: 15 }, (_, idx) =>
      client.request('POST', '/api/v1/images/generations', {
        omitCookie: true,
        bearerToken: plainKey,
        body: {
          model: imgModel.id,
          prompt: `Concurrent billing atomicity test #${idx}`,
          resolution: '1024x1024',
          n: 1,
        },
      }),
    );

    const results = await Promise.all(requests);
    const okCount = results.filter((r) => r.status === 200 || r.status === 201).length;
    const pay402Count = results.filter((r) => r.status === 402).length;

    assert.equal(okCount, 1, `图像 15 并发余额仅够 1 次时，成功次数必须严格为 1，实际 ${okCount} (状态分布: ${results.map((r) => r.status).join(',')})`);
    assert.equal(pay402Count, 14, `其余 14 次必须全部返回 402 余额不足，实际 ${pay402Count}`);

    const bal = await client.request('GET', '/api/v1/account/balance', {
      omitCookie: true,
      bearerToken: plainKey,
    });
    assert.equal(bal.status, 200);
    assert.equal(bal.json.balance_cents, 0, `压测后余额必须为 0 且绝不为负，实际 ${bal.json.balance_cents}`);
  }

  // --- 视频 15 并发防双花 ---
  {
    const { client, org } = await registerOrg('race-vid');
    const singleVidCost = calcExpectedVideoCents(vidModel.price_per_unit_cents, '720p', 2, 10000);
    await adminAdjustBalance(admin, org.id, singleVidCost, '视频并发压测精准余额(仅够1次2秒)');
    const { plainKey } = await createApiKey(client, { rate_limit_rpm: 600 });

    const requests = Array.from({ length: 15 }, (_, idx) =>
      client.request('POST', '/api/v1/videos/generations', {
        omitCookie: true,
        bearerToken: plainKey,
        body: {
          model: vidModel.id,
          prompt: `Concurrent video freeze test #${idx}`,
          resolution: '720p',
          duration_seconds: 2,
        },
      }),
    );

    const results = await Promise.all(requests);
    const okList = results.filter((r) => r.status === 202 || r.status === 200 || r.status === 201);
    const pay402Count = results.filter((r) => r.status === 402).length;

    assert.equal(okList.length, 1, `视频 15 并发余额仅够 1 次时，成功次数必须严格为 1，实际 ${okList.length} (状态分布: ${results.map((r) => r.status).join(',')})`);
    assert.equal(pay402Count, 14, `其余 14 次必须全部返回 402 余额不足，实际 ${pay402Count}`);

    const balNow = await client.request('GET', '/api/v1/account/balance', {
      omitCookie: true,
      bearerToken: plainKey,
    });
    assert.ok(balNow.json.balance_cents >= 0, `并发后余额绝不能为负，实际 ${balNow.json.balance_cents}`);

    // 等待唯一成功的视频任务完成，确保最终结算余额不为负且冻结清零
    const taskId = okList[0].json.task_id || okList[0].json.job_id;
    await pollUntil(
      async () => {
        const t = await client.request('GET', `/api/v1/videos/tasks/${taskId}`, {
          omitCookie: true,
          bearerToken: plainKey,
        });
        return { done: t.json?.status === 'succeeded' || t.json?.status === 'failed', value: t.json };
      },
      { timeoutMs: 20000, intervalMs: 250, label: `race video task ${taskId}` },
    );

    const balFinal = await client.request('GET', '/api/v1/account/balance', {
      omitCookie: true,
      bearerToken: plainKey,
    });
    assert.equal(balFinal.json.frozen_cents, 0);
    assert.ok(balFinal.json.balance_cents >= 0);
  }
});

test('4.4 幂等键防重放（同 Idempotency-Key 并发/重复请求只扣费 1 次，异体冲突返回 409）', async () => {
  const models = await fetchModelsMap();
  const imgModel = models.get('prism-vision-xl') || Array.from(models.values()).find((m) => m.unit_type === 'image');
  const admin = await loginAdmin();
  const { client, org } = await registerOrg('idem');
  await adminAdjustBalance(admin, org.id, 5000, '幂等测试余额');
  const { plainKey } = await createApiKey(client, { rate_limit_rpm: 600 });

  const singleCost = calcExpectedImageCents(imgModel.price_per_unit_cents, '1024x1024', 2, 10000);
  const idemKey = `idem-${crypto.randomBytes(12).toString('hex')}`;
  const reqBody = {
    model: imgModel.id,
    prompt: 'Idempotency check consistent prompt',
    resolution: '1024x1024',
    n: 2,
  };

  // 并发 8 次携带相同 Idempotency-Key 与相同请求体
  const concurrentRes = await Promise.all(
    Array.from({ length: 8 }, () =>
      client.request('POST', '/api/v1/images/generations', {
        omitCookie: true,
        bearerToken: plainKey,
        headers: { 'Idempotency-Key': idemKey },
        body: reqBody,
      }),
    ),
  );

  // 所有返回 200 的结果必须共享同一个 job_id（并发处理中部分可返回 200 重放或 409 进行中冲突，但总扣费严格为 1 次）
  const okResponses = concurrentRes.filter((r) => r.status === 200);
  assert.ok(okResponses.length >= 1, `幂等请求至少应成功 1 次，状态: ${concurrentRes.map((r) => r.status)}`);
  const jobIds = new Set(okResponses.map((r) => r.json?.job_id));
  assert.equal(jobIds.size, 1, `同 Idempotency-Key 返回的 job_id 必须完全一致，实际: ${[...jobIds]}`);

  // 随后顺序重放 2 次，必须稳定返回同一个 job_id 且不再扣费
  const replay1 = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    headers: { 'Idempotency-Key': idemKey },
    body: reqBody,
  });
  assert.equal(replay1.status, 200);
  assert.equal(replay1.json.job_id, okResponses[0].json.job_id, '顺序重放必须返回同一 job_id');

  // 校验余额严格只扣除 1 次
  const bal = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: plainKey,
  });
  assert.equal(bal.json.balance_cents, 5000 - singleCost, `幂等重放只允许扣费 1 次 (${singleCost} 分)`);

  // 同 Idempotency-Key 但请求体不同，必须返回 409 IDEMPOTENCY_CONFLICT
  const conflictRes = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: plainKey,
    headers: { 'Idempotency-Key': idemKey },
    body: { ...reqBody, n: 3 },
  });
  assert.equal(conflictRes.status, 409, `同 Idempotency-Key 不同请求体必须返回 409，实际 ${conflictRes.status}`);
});

test('4.5 兑换码 10 并发核销压测（最多成功 1 次，精准入账）', async () => {
  const admin = await loginAdmin();
  const codeValue = 3500;
  const batchRes = await admin.request('POST', '/api/admin/codes/batch', {
    body: { count: 1, value_cents: codeValue, prefix: 'RACE', note: '并发核销压测专用' },
  });
  assert.ok(batchRes.status === 200 || batchRes.status === 201, `批量生成兑换码失败: ${batchRes.status} ${batchRes.text}`);
  const codes = batchRes.json?.codes || [];
  assert.equal(codes.length, 1);
  const targetCode = typeof codes[0] === 'string' ? codes[0] : codes[0].code;
  assert.ok(targetCode, `未能解析生成的兑换码: ${batchRes.text}`);

  const { client } = await registerOrg('redeem-race');

  const attempts = await Promise.all(
    Array.from({ length: 10 }, () =>
      client.request('POST', '/api/billing/redeem', {
        body: { code: targetCode },
      }),
    ),
  );

  const okCount = attempts.filter((r) => r.status === 200).length;
  const failCount = attempts.filter((r) => r.status >= 400 && r.status < 500).length;

  assert.equal(okCount, 1, `同一兑换码 10 并发核销只允许成功 1 次，实际 ${okCount} (状态: ${attempts.map((r) => r.status).join(',')})`);
  assert.equal(failCount, 9, `其余 9 次核销必须返回 4xx，实际 ${failCount}`);

  const summary = await client.request('GET', '/api/billing/summary');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.balance_cents, codeValue, `入账余额必须严格等于单张兑换码面额 ${codeValue}`);
});

test('4.6 沙箱充值 HMAC 签名校验与幂等防重入账', async () => {
  const { client } = await registerOrg('sandbox-pay');

  const createRes = await client.request('POST', '/api/billing/orders', {
    body: { amount_cents: 2000, payment_method: 'sandbox' },
  });
  assert.equal(createRes.status, 201, `创建沙箱订单失败: ${createRes.status} ${createRes.text}`);
  const orderId = createRes.json?.order?.id;
  const sig = createRes.json?.sandbox_payment?.signature;
  const ts = createRes.json?.sandbox_payment?.timestamp;
  assert.ok(orderId && sig && ts, `沙箱下单应返回 order.id 与 sandbox_payment 签名: ${createRes.text}`);

  // 篡改签名必须被拒
  const badPay = await client.request('POST', `/api/billing/orders/${orderId}/sandbox-pay`, {
    body: { signature: '0'.repeat(64), timestamp: ts },
  });
  assert.ok(badPay.status === 400 || badPay.status === 403, `伪造 HMAC 签名支付必须被拒，实际 ${badPay.status}`);

  // 正确签名并发支付 5 次，只允许入账 1 次
  const pays = await Promise.all(
    Array.from({ length: 5 }, () =>
      client.request('POST', `/api/billing/orders/${orderId}/sandbox-pay`, {
        body: { signature: sig, timestamp: ts },
      }),
    ),
  );
  assert.ok(pays.some((r) => r.status === 200), `正确签名支付应成功，状态: ${pays.map((r) => r.status)}`);

  const summary = await client.request('GET', '/api/billing/summary');
  assert.equal(summary.json.balance_cents, 2000, `沙箱订单并发支付只允许入账 1 次 (2000 分)，实际 ${summary.json.balance_cents}`);
});

test('4.7 API Key 安全边界（Scope 权限、单 Key 月限额、IP 白名单、明文不回显、吊销即时失效）', async () => {
  const models = await fetchModelsMap();
  const imgModel = models.get('prism-vision-xl') || Array.from(models.values()).find((m) => m.unit_type === 'image');
  const vidModel = models.get('prism-motion-turbo') || Array.from(models.values()).find((m) => m.unit_type === 'video');
  const singleImgCost = calcExpectedImageCents(imgModel.price_per_unit_cents, '1024x1024', 1, 10000);

  const admin = await loginAdmin();
  const { client, org } = await registerOrg('key-sec');
  await adminAdjustBalance(admin, org.id, 10000, 'API Key 安全测试余额');

  // 1) Scope 限制：仅 billing:read 不可生图/生视频
  const { plainKey: readOnlyKey } = await createApiKey(client, {
    name: 'readonly-key',
    scopes: ['billing:read'],
  });

  const balOk = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: readOnlyKey,
  });
  assert.equal(balOk.status, 200, `billing:read Key 读取余额应 200，实际 ${balOk.status}`);

  const imgDenied = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: readOnlyKey,
    body: { model: imgModel.id, prompt: 'scope test', resolution: '1024x1024', n: 1 },
  });
  assert.equal(imgDenied.status, 403, `无 images:generate 权限调用生图必须 403，实际 ${imgDenied.status}`);

  const vidDenied = await client.request('POST', '/api/v1/videos/generations', {
    omitCookie: true,
    bearerToken: readOnlyKey,
    body: { model: vidModel.id, prompt: 'scope test', resolution: '720p', duration_seconds: 2 },
  });
  assert.equal(vidDenied.status, 403, `无 videos:generate 权限调用生视频必须 403，实际 ${vidDenied.status}`);

  // 2) 明文不回显校验：列表绝不能包含任何明文 Key
  const listRes = await client.request('GET', '/api/console/keys');
  assert.equal(listRes.status, 200);
  assert.ok(!listRes.text.includes(readOnlyKey), 'GET /api/console/keys 绝不能回显明文 API Key');

  // 3) 单 Key 月消费上限拦截（账户余额充足，但 Key 限额仅够 1 次生图）
  const { plainKey: cappedKey } = await createApiKey(client, {
    name: 'monthly-capped-key',
    scopes: ['images:generate', 'billing:read'],
    monthly_limit_cents: singleImgCost,
  });

  const capFirst = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: cappedKey,
    body: { model: imgModel.id, prompt: 'cap first call', resolution: '1024x1024', n: 1 },
  });
  assert.equal(capFirst.status, 200, `限额内首次生图应成功，实际 ${capFirst.status}: ${capFirst.text}`);

  const capSecond = await client.request('POST', '/api/v1/images/generations', {
    omitCookie: true,
    bearerToken: cappedKey,
    body: { model: imgModel.id, prompt: 'cap second call', resolution: '1024x1024', n: 1 },
  });
  assert.equal(capSecond.status, 403, `超过单 Key 月限额必须返回 403，实际 ${capSecond.status}: ${capSecond.text}`);

  // 4) IP 白名单拦截（仅允许 203.0.113.10，本机 127.0.0.1 访问必须返回 403）
  const { plainKey: ipBlockedKey } = await createApiKey(client, {
    name: 'ip-restricted-key',
    scopes: ['billing:read'],
    allowed_ips: ['203.0.113.10'],
  });
  const ipDenied = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: ipBlockedKey,
  });
  assert.equal(ipDenied.status, 403, `不在 IP 白名单内的请求必须返回 403，实际 ${ipDenied.status}: ${ipDenied.text}`);

  // 允许 127.0.0.1 / ::1 的白名单 Key 应正常放行
  const { apiKey: ipOkMeta, plainKey: ipOkKey } = await createApiKey(client, {
    name: 'ip-local-allowed-key',
    scopes: ['billing:read'],
    allowed_ips: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
  });
  const ipAllowed = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: ipOkKey,
  });
  assert.equal(ipAllowed.status, 200, `命中本机 IP 白名单应返回 200，实际 ${ipAllowed.status}: ${ipAllowed.text}`);

  // 5) 吊销后立即失效
  const delRes = await client.request('DELETE', `/api/console/keys/${ipOkMeta.id}`);
  assert.equal(delRes.status, 200, `吊销 API Key 应返回 200，实际 ${delRes.status}: ${delRes.text}`);

  const afterRevoke = await client.request('GET', '/api/v1/account/balance', {
    omitCookie: true,
    bearerToken: ipOkKey,
  });
  assert.equal(afterRevoke.status, 401, `吊销后的 API Key 必须立即失效返回 401，实际 ${afterRevoke.status}`);
});
