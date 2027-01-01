import http from 'node:http';
import { createApp } from './app.js';
import { startModelAutoSyncScheduler } from './services/modelSync.js';

const ctx = createApp();
const server = http.createServer(ctx.app);
// 放宽 HTTP 服务器单请求超时至 330s，对齐反代 300s 以完整承接 1~4 分钟真实视频生成实测
server.requestTimeout = 330_000;
server.headersTimeout = 60_000;
let syncScheduler: { stop: () => void } | null = null;

server.listen(ctx.config.port, ctx.config.host, () => {
  console.log(
    `[PrismForge AI] 后端服务已启动：http://${ctx.config.host}:${ctx.config.port} (NODE_ENV=${ctx.config.nodeEnv})`
  );
  syncScheduler = startModelAutoSyncScheduler(ctx.db, ctx.config, {
    initialDelayMs: 3000,
    checkIntervalMs: 15_000,
    runInitialSync: true,
    onError: (err) => {
      console.error('[PrismForge AI] 后台自动同步调度异常：', err instanceof Error ? err.message : String(err));
    },
  });
});

function gracefulShutdown(signal: string): void {
  console.log(`[PrismForge AI] 收到 ${signal} 信号，正在优雅停机...`);
  syncScheduler?.stop();
  server.close(() => {
    ctx.close();
    process.exit(0);
  });
  setTimeout(() => {
    syncScheduler?.stop();
    ctx.close();
    process.exit(0);
  }, 3000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
