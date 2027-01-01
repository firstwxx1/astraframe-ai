/**
 * PrismForge AI — E2E 全量验收测试总入口
 * 按顺序依次运行认证安全、计费并发与权限合规 3 套测试文件，并输出中文汇总结果。
 *
 * 用法：
 *   node tests-e2e/run-all.mjs
 *   BASE_URL=http://127.0.0.1:4000 node tests-e2e/run-all.mjs
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_URL } from './helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SUITES = [
  {
    name: '认证安全、2FA、CSRF 与安全响应头套件',
    file: path.join(__dirname, 'auth-and-headers.test.mjs'),
  },
  {
    name: '按张/按秒精准计费、高并发防双花与 API Key 边界套件',
    file: path.join(__dirname, 'billing-and-concurrency.test.mjs'),
  },
  {
    name: '多租户隔离、角色边界、URL 合规与异常输入校验套件',
    file: path.join(__dirname, 'access-and-validation.test.mjs'),
  },
];

async function checkServerHealth() {
  const url = `${BASE_URL}/api/health`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    console.log(`[健康检查] 目标服务就绪: ${url} -> ${JSON.stringify(data)}`);
  } catch (err) {
    console.error(`[错误] 无法连接到目标服务 ${url}: ${err instanceof Error ? err.message : String(err)}`);
    console.error('请先启动 PrismForge AI 后端服务，或通过环境变量 BASE_URL 指定服务地址。');
    process.exit(2);
  }
}

function runSuite(suite) {
  return new Promise((resolve) => {
    const start = Date.now();
    console.log(`\n============================================================`);
    console.log(`[开始执行] ${suite.name}`);
    console.log(`[测试文件] ${path.basename(suite.file)}`);
    console.log(`============================================================`);

    const child = spawn(process.execPath, ['--test', '--test-reporter=spec', suite.file], {
      stdio: 'inherit',
      env: { ...process.env, BASE_URL },
    });

    child.on('exit', (code, signal) => {
      const durationMs = Date.now() - start;
      resolve({
        name: suite.name,
        file: path.basename(suite.file),
        code: code ?? (signal ? 1 : 0),
        durationMs,
      });
    });
  });
}

async function main() {
  await checkServerHealth();

  const results = [];
  for (const suite of SUITES) {
    const res = await runSuite(suite);
    results.push(res);
  }

  console.log(`\n============================================================`);
  console.log(`PrismForge AI E2E 全量测试汇总（目标: ${BASE_URL}）`);
  console.log(`============================================================`);

  let failedCount = 0;
  for (const r of results) {
    const statusLabel = r.code === 0 ? '通过' : '失败';
    if (r.code !== 0) failedCount += 1;
    console.log(`- [${statusLabel}] ${r.name} (${r.file}) — ${(r.durationMs / 1000).toFixed(2)}s`);
  }

  if (failedCount > 0) {
    console.error(`\n[结论] 共有 ${failedCount}/${results.length} 个测试套件存在失败项，请查看上方详细日志。`);
    process.exit(1);
  }

  console.log(`\n[结论] 全部 ${results.length}/${results.length} 个测试套件 100% 通过！`);
}

main();
