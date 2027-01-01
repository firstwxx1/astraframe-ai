import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import {
  DEFAULT_DESKTOP_DOWNLOAD_URL,
  DEFAULT_DESKTOP_LATEST_VERSION,
  DEFAULT_DESKTOP_MIN_VERSION,
  DEFAULT_DESKTOP_RELEASE_NOTES,
  type PartialAppConfig,
} from '../src/config.js';

const DESKTOP_ENV_KEYS = [
  'DESKTOP_LATEST_VERSION',
  'DESKTOP_MIN_VERSION',
  'DESKTOP_DOWNLOAD_URL',
  'DESKTOP_RELEASE_NOTES',
  'DESKTOP_FORCE_UPDATE',
] as const;

async function withServer<T>(
  overrides: PartialAppConfig,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismforge-desktop-ver-'));
  const ctx = createApp({
    dbPath: ':memory:',
    mediaDir: path.join(tmpDir, 'media'),
    skipDotEnv: true,
    ...overrides,
  });
  const server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Failed to bind ephemeral port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function withDesktopEnv<T>(
  envPatch: Partial<Record<(typeof DESKTOP_ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T>
): Promise<T> {
  const backup = new Map<string, string | undefined>();
  for (const key of DESKTOP_ENV_KEYS) {
    backup.set(key, process.env[key]);
    if (key in envPatch) {
      const next = envPatch[key];
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    } else {
      delete process.env[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of DESKTOP_ENV_KEYS) {
      const prev = backup.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

describe('GET /api/public/desktop-version', () => {
  it('默认配置返回 200、版本 1.0.2、max-age=300 缓存头、合法 https 下载地址与非空更新日志且零密钥泄漏', async () => {
    await withDesktopEnv({}, async () => {
      await withServer(
        {
          appMasterKey: 'super-secret-master-key-do-not-leak-0123456789',
          mediaSigningSecret: 'super-secret-media-signing-do-not-leak-0123456789',
          sandboxPaySecret: 'super-secret-sandbox-pay-do-not-leak-0123456789',
        },
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/public/desktop-version`);
          assert.equal(res.status, 200);

          const cacheControl = res.headers.get('cache-control') ?? '';
          assert.ok(cacheControl.includes('public'), `expected public cache-control, got: ${cacheControl}`);
          assert.ok(cacheControl.includes('max-age=300'), `expected max-age=300, got: ${cacheControl}`);

          const text = await res.text();
          assert.ok(!text.includes('super-secret'), 'must not leak any server secret');

          const body = JSON.parse(text) as Record<string, unknown>;
          assert.deepEqual(Object.keys(body).sort(), [
            'downloadUrl',
            'download_url',
            'forceUpdate',
            'force_update',
            'latestVersion',
            'latest_version',
            'minVersion',
            'min_version',
            'platform',
            'releaseNotes',
            'release_notes',
          ]);

          assert.equal(body.platform, 'win32');
          assert.equal(body.latestVersion, DEFAULT_DESKTOP_LATEST_VERSION);
          assert.equal(body.latestVersion, '1.0.2');
          assert.equal(body.latest_version, '1.0.2');
          assert.equal(body.minVersion, DEFAULT_DESKTOP_MIN_VERSION);
          assert.equal(body.min_version, '1.0.0');
          assert.equal(body.forceUpdate, false);
          assert.equal(body.force_update, false);

          assert.equal(body.downloadUrl, DEFAULT_DESKTOP_DOWNLOAD_URL);
          assert.equal(body.download_url, DEFAULT_DESKTOP_DOWNLOAD_URL);
          assert.ok(
            typeof body.downloadUrl === 'string' && body.downloadUrl.startsWith('https://'),
            'downloadUrl must be a valid https:// URL'
          );

          assert.equal(body.releaseNotes, DEFAULT_DESKTOP_RELEASE_NOTES);
          assert.equal(body.release_notes, DEFAULT_DESKTOP_RELEASE_NOTES);
          assert.ok(typeof body.releaseNotes === 'string' && body.releaseNotes.trim().length > 0);
        }
      );
    });
  });

  it('自定义覆写返回 1.2.0、forceUpdate=true，并将非法 javascript: 下载地址安全回落至官网默认地址', async () => {
    await withDesktopEnv({}, async () => {
      await withServer(
        {
          desktopLatestVersion: '1.2.0',
          desktopMinVersion: '1.0.5',
          desktopForceUpdate: true,
          desktopDownloadUrl: 'javascript:alert(1)',
          desktopReleaseNotes: '1. 紧急安全更新\n2. 提升启动速度',
        },
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/public/desktop-version`);
          assert.equal(res.status, 200);
          const body = (await res.json()) as Record<string, unknown>;

          assert.equal(body.platform, 'win32');
          assert.equal(body.latestVersion, '1.2.0');
          assert.equal(body.latest_version, '1.2.0');
          assert.equal(body.minVersion, '1.0.5');
          assert.equal(body.min_version, '1.0.5');
          assert.equal(body.forceUpdate, true);
          assert.equal(body.force_update, true);
          assert.equal(body.downloadUrl, 'https://your-domain.example.com/');
          assert.equal(body.download_url, 'https://your-domain.example.com/');
          assert.equal(body.releaseNotes, '1. 紧急安全更新\n2. 提升启动速度');
          assert.equal(body.release_notes, '1. 紧急安全更新\n2. 提升启动速度');
        }
      );
    });
  });

  it('支持通过环境变量动态更新版本号、合法下载链接与强制更新开关，同时拦截非法协议', async () => {
    await withDesktopEnv(
      {
        DESKTOP_LATEST_VERSION: '1.3.4',
        DESKTOP_MIN_VERSION: '1.1.0',
        DESKTOP_DOWNLOAD_URL: 'https://cdn.example.com/astraframe/AstraFrame-1.3.4-Setup.exe',
        DESKTOP_RELEASE_NOTES: '1. 支持断点续传\\n2. 优化离线提示',
        DESKTOP_FORCE_UPDATE: '1',
      },
      async () => {
        await withServer({}, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/public/desktop-version`);
          assert.equal(res.status, 200);
          const body = (await res.json()) as Record<string, unknown>;
          assert.equal(body.latestVersion, '1.3.4');
          assert.equal(body.minVersion, '1.1.0');
          assert.equal(body.forceUpdate, true);
          assert.equal(body.downloadUrl, 'https://cdn.example.com/astraframe/AstraFrame-1.3.4-Setup.exe');
          assert.equal(body.releaseNotes, '1. 支持断点续传\n2. 优化离线提示');
        });
      }
    );

    await withDesktopEnv(
      {
        DESKTOP_DOWNLOAD_URL: 'file:///C:/Windows/System32/cmd.exe',
        DESKTOP_FORCE_UPDATE: 'true',
      },
      async () => {
        await withServer({}, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/public/desktop-version`);
          assert.equal(res.status, 200);
          const body = (await res.json()) as Record<string, unknown>;
          assert.equal(body.forceUpdate, true);
          assert.equal(body.downloadUrl, 'https://your-domain.example.com/');
        });
      }
    );
  });
});
