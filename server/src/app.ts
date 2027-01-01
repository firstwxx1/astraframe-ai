import fs from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { resolveConfig, type AppConfig, type PartialAppConfig } from './config.js';
import { openDatabase } from './db/connection.js';
import { initSchema } from './db/schema.js';
import { seedDatabase } from './db/seed.js';
import { attachClientIpMiddleware } from './middleware/auth.js';
import { createErrorHandler } from './middleware/errorHandler.js';
import { securityHeadersMiddleware } from './middleware/securityHeaders.js';
import { createAdminRouter } from './routes/admin.js';
import { createAdminLoginHandler, createAuthRouter } from './routes/auth.js';
import { createBatchesRouter } from './routes/batches.js';
import { createBillingRouter } from './routes/billing.js';
import { createConsoleRouter } from './routes/console.js';
import { createFlowRouter } from './routes/flow.js';
import { createMediaRouter } from './routes/media.js';
import { createPublicRouter } from './routes/public.js';
import { createV1Router } from './routes/v1.js';
import { SlidingWindowLimiter } from './security/rateLimit.js';
import { recoverInterruptedBatchesOnStartup, shutdownBatchRunner } from './services/batchRunner.js';
import { cleanupStaleFlowTempDirs, shutdownFlowExporter } from './services/flowExporter.js';
import { JobRunner } from './services/jobRunner.js';
import {
  cleanupOldAdminTests,
  type UpstreamHttpTransport,
} from './services/upstreamAdapter.js';

export interface PrismForgeAppContext {
  app: Express;
  db: DatabaseSync;
  config: AppConfig;
  limiter: SlidingWindowLimiter;
  jobRunner: JobRunner;
  close: () => void;
}

export interface CreateAppExtras {
  upstreamTransport?: UpstreamHttpTransport;
}

export function createApp(
  overrides: PartialAppConfig = {},
  extras: CreateAppExtras = {}
): PrismForgeAppContext {
  const config = resolveConfig(overrides);
  const db = openDatabase(config.dbPath);
  try {
    initSchema(db);
    seedDatabase(db, config);
    recoverInterruptedBatchesOnStartup(db);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error during fail-fast cleanup
    }
    throw err;
  }

  const limiter = new SlidingWindowLimiter();
  const jobRunner = new JobRunner(db, config, extras.upstreamTransport);
  cleanupOldAdminTests(config.mediaDir);
  cleanupStaleFlowTempDirs(config.mediaDir);

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  // 安全响应头与客户端真实 IP 解析
  app.use(securityHeadersMiddleware);
  app.use(attachClientIpMiddleware(config));

  // 批量并发做图工厂专属 1MB JSON Body 限额（容纳 200 条长提示词），必须在全局 256KB 解析器之前挂载
  app.use(
    '/api/console/batches',
    express.json({ limit: '1mb', strict: true }),
    createBatchesRouter(db, config, extras.upstreamTransport)
  );

  // Flow 创作工作室专属上传与大请求体解析器（必须在全局 256KB JSON 解析器之前挂载）
  app.use(
    '/api/flow/assets/upload',
    express.raw({
      type: ['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'],
      limit: '11mb',
    }),
    express.json({ limit: '14mb', strict: true })
  );
  app.use(
    '/api/flow/assets/extract-frame',
    express.json({ limit: '10mb', strict: true })
  );
  app.use(
    '/api/flow',
    express.json({ limit: '1mb', strict: true }),
    createFlowRouter(db, config, limiter, jobRunner)
  );

  // 开放 API 图生图垫图与首尾帧大请求体解析器（15MB，仅放行生成/编辑三端点，其余 /api/v1/* 仍严守 256KB）
  const v1MediaJsonParser = express.json({ limit: '15mb', strict: true });
  app.use('/api/v1/images/generations', v1MediaJsonParser);
  app.use('/api/v1/images/edits', v1MediaJsonParser);
  app.use('/api/v1/videos/generations', v1MediaJsonParser);

  // 其余路由 JSON Body 严格限制 256KB；支持易支付表单回调（限 64KB）
  app.use(express.json({ limit: '256kb', strict: true }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  // 核心 API 路由挂载
  const adminRouter = createAdminRouter(db, config, limiter, extras.upstreamTransport);
  app.use('/api', createPublicRouter(db, config));
  app.use('/api/auth', createAuthRouter(db, config, limiter));
  app.use('/api/console', createConsoleRouter(db, config, jobRunner));
  app.use('/api/billing', createBillingRouter(db, config));
  app.use('/api/v1', createV1Router(db, config, limiter, jobRunner));
  // 专属运营登录接口必须在管理员鉴权中间件之前挂载（不改变 /api/auth/login）
  app.post('/api/admin/auth/login', createAdminLoginHandler(db, config, limiter));
  app.use('/api/admin', adminRouter);
  app.use('/api/admin/v1', adminRouter);
  app.use('/api/media', createMediaRouter(db, config));

  // 所有未匹配的 /api/* 路由严格返回 JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: '请求的 API 路径不存在',
      },
    });
  });

  // 托管前端生产构建产物（web/dist）并支持 SPA History Fallback
  // 严格禁止浏览器强缓存 HTML 入口（防止发版后 F5 加载旧版前端 JS）；对带哈希的 /assets/ 产物启用长效 immutable 缓存
  const indexHtmlPath = path.join(config.webDistDir, 'index.html');
  const setNoCacheHtmlHeaders = (res: express.Response): void => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  };

  app.use(
    express.static(config.webDistDir, {
      index: 'index.html',
      etag: true,
      lastModified: true,
      cacheControl: false,
      setHeaders: (res, filePath) => {
        const normalized = filePath.replace(/\\/g, '/').toLowerCase();
        if (normalized.endsWith('.html')) {
          setNoCacheHtmlHeaders(res);
        } else if (normalized.includes('/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=3600');
        }
      },
    })
  );

  app.use((req, res, next) => {
    const isSpaMethod = req.method === 'GET' || req.method === 'HEAD';
    const isAssetOrFile =
      req.path.startsWith('/assets/') || /\.[a-zA-Z0-9]{1,8}$/.test(req.path);

    if (isSpaMethod && !req.path.startsWith('/api') && !isAssetOrFile) {
      if (fs.existsSync(indexHtmlPath)) {
        setNoCacheHtmlHeaders(res);
        res.sendFile('index.html', {
          root: config.webDistDir,
          cacheControl: false,
          etag: true,
          lastModified: true,
        });
        return;
      }
      setNoCacheHtmlHeaders(res);
      res.status(200).json({
        service: '星映工坊 AstraFrame AI API Server',
        status: 'running',
        docs: '/api/health',
        hint: '前端构建产物 web/dist 尚未生成，请先构建前端或通过 Vite 开发服务器访问。',
      });
      return;
    }
    next();
  });

  app.use(createErrorHandler(config.nodeEnv === 'production'));

  const close = (): void => {
    shutdownFlowExporter();
    shutdownBatchRunner(db);
    jobRunner.shutdown();
    limiter.dispose();
    try {
      db.close();
    } catch {
      // already closed
    }
  };

  return { app, db, config, limiter, jobRunner, close };
}
