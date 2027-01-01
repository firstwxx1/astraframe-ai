const {
  app,
  BrowserWindow,
  session,
  shell,
  Menu,
  clipboard,
  dialog,
  Notification,
  nativeImage,
  screen,
  net,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const DEFAULT_APP_ORIGIN = 'https://your-domain.example.com';

function parseAllowedServerOrigin(rawUrl, allowLocalHttp) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return '';
    if (parsed.protocol === 'https:') {
      return parsed.origin;
    }
    if (
      allowLocalHttp &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return parsed.origin;
    }
  } catch {}
  return '';
}

function readServerUrlFromConfig(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw && typeof raw === 'object' && typeof raw.serverUrl === 'string') {
      return raw.serverUrl.trim();
    }
  } catch {}
  return '';
}

function getConfigCandidatePaths() {
  const candidates = [];
  const addUnique = (filePath) => {
    if (filePath && !candidates.includes(filePath)) {
      candidates.push(filePath);
    }
  };

  const bundledPath = path.join(__dirname, 'config.json');
  const userPaths = [];
  try {
    const userDataDir = app.getPath('userData');
    if (userDataDir) userPaths.push(path.join(userDataDir, 'config.json'));
  } catch {}
  try {
    const appDataDir = app.getPath('appData');
    if (appDataDir) userPaths.push(path.join(appDataDir, 'AstraFrame AI', 'config.json'));
  } catch {}

  if (app.isPackaged) {
    for (const p of userPaths) addUnique(p);
    addUnique(bundledPath);
  } else {
    addUnique(bundledPath);
    for (const p of userPaths) addUnique(p);
  }

  return candidates;
}

function resolveServerOrigin() {
  const allowLocalHttp = !app.isPackaged;

  if (!app.isPackaged) {
    const envUrl = process.env.ASTRAFRAME_URL || process.env.PRISM_URL || '';
    const envOrigin = parseAllowedServerOrigin(envUrl, allowLocalHttp);
    if (envOrigin) return envOrigin;
  }

  for (const configPath of getConfigCandidatePaths()) {
    const configuredUrl = readServerUrlFromConfig(configPath);
    const configuredOrigin = parseAllowedServerOrigin(configuredUrl, allowLocalHttp);
    if (configuredOrigin) return configuredOrigin;
  }

  return DEFAULT_APP_ORIGIN;
}

const APP_ORIGIN = resolveServerOrigin();
const APP_URL = `${APP_ORIGIN}/`;

const OFFLINE_HTML_PATH = path.join(__dirname, 'offline.html');
const OFFLINE_FILE_URL = pathToFileURL(OFFLINE_HTML_PATH).href;
const APP_ICON_PATH = path.join(__dirname, 'icon.png');

const ALLOWED_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
const LOG_MAX_BYTES = 256 * 1024;
const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 900;
const MIN_WIDTH = 1100;
const MIN_HEIGHT = 700;
const SHOW_FALLBACK_MS = 1800;
const WINDOW_STATE_DEBOUNCE_MS = 350;
const UPDATE_CHECK_DELAY_MS = 5000;
const UPDATE_FETCH_TIMEOUT_MS = 6000;

let mainWindow = null;
let cachedAppIcon = null;
let ensuredLogDir = '';
let lastFailedUrl = APP_URL;
let lastDownloadedPath = '';
let autoUpdateScheduled = false;
let updateCheckInFlight = false;
let lastNavActionAt = 0;

let downloadSeq = 0;
const activeDownloads = new Map();
const activeNotifications = new Set();

const PKG_VERSION = (() => {
  try {
    return String(require('./package.json').version || '').trim();
  } catch {
    return '1.0.2';
  }
})();

function getCurrentVersion() {
  const appVer = String(app.getVersion() || '').trim();
  if (PKG_VERSION && (!app.isPackaged || !appVer || appVer === process.versions.electron)) {
    return PKG_VERSION;
  }
  return appVer || PKG_VERSION || '1.0.2';
}

function getAppIcon() {
  if (!cachedAppIcon) {
    try {
      const img = nativeImage.createFromPath(APP_ICON_PATH);
      if (img && !img.isEmpty()) cachedAppIcon = img;
    } catch {}
  }
  return cachedAppIcon || undefined;
}

function getLogPath() {
  return path.join(app.getPath('userData'), 'logs', 'app.log');
}

function rotateLogIfNeeded(logPath) {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size > LOG_MAX_BYTES) {
      const oldPath = `${logPath}.old`;
      try { fs.unlinkSync(oldPath); } catch {}
      try {
        fs.renameSync(logPath, oldPath);
      } catch {
        try { fs.truncateSync(logPath, 0); } catch {}
      }
    }
  } catch {}
}

function log(...args) {
  try {
    const logPath = getLogPath();
    const dir = path.dirname(logPath);
    if (ensuredLogDir !== dir) {
      fs.mkdirSync(dir, { recursive: true });
      ensuredLogDir = dir;
    }
    rotateLogIfNeeded(logPath);
    const formatted = args
      .map((item) => (item instanceof Error ? (item.stack || item.message) : String(item)))
      .join(' ');
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${formatted}\n`, 'utf8');
  } catch {}
}

process.on('uncaughtException', (err) => log('uncaughtException', err));
process.on('unhandledRejection', (err) => log('unhandledRejection', err));

function isAllowedRemoteUrl(targetUrl) {
  try {
    const u = new URL(targetUrl);
    return u.origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

function isOfflinePageUrl(targetUrl) {
  if (typeof targetUrl !== 'string' || !targetUrl) return false;
  try {
    const target = new URL(targetUrl);
    const expected = new URL(OFFLINE_FILE_URL);
    if (target.protocol !== 'file:' || target.host !== expected.host) return false;
    const targetPath = decodeURIComponent(target.pathname);
    const expectedPath = decodeURIComponent(expected.pathname);
    if (process.platform === 'win32') {
      return targetPath.toLowerCase() === expectedPath.toLowerCase();
    }
    return targetPath === expectedPath;
  } catch {
    return false;
  }
}

function isAllowedTarget(targetUrl) {
  return isAllowedRemoteUrl(targetUrl) || isOfflinePageUrl(targetUrl);
}

// --- Persistent Window State (Multi-Monitor Safe) ---

function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const primaryWa = primary ? primary.workArea : { x: 0, y: 0, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  const fallbackWidth = Math.min(DEFAULT_WIDTH, Math.max(MIN_WIDTH, primaryWa.width));
  const fallbackHeight = Math.min(DEFAULT_HEIGHT, Math.max(MIN_HEIGHT, primaryWa.height));
  const fallback = {
    x: undefined,
    y: undefined,
    width: fallbackWidth,
    height: fallbackHeight,
    isMaximized: false,
  };

  let raw = null;
  try {
    const text = fs.readFileSync(getWindowStatePath(), 'utf8');
    raw = JSON.parse(text);
  } catch {
    return fallback;
  }

  if (!raw || typeof raw !== 'object') return fallback;
  const isMaximized = Boolean(raw.isMaximized);

  if (
    !Number.isFinite(raw.x) ||
    !Number.isFinite(raw.y) ||
    !Number.isFinite(raw.width) ||
    !Number.isFinite(raw.height)
  ) {
    return { ...fallback, isMaximized };
  }

  // Match using window center point so Windows DWM -7px edge-snapped windows restore cleanly
  const rawW = Math.max(MIN_WIDTH, Math.round(raw.width));
  const rawH = Math.max(MIN_HEIGHT, Math.round(raw.height));
  const centerX = Math.round(raw.x + rawW / 2);
  const centerY = Math.round(raw.y + rawH / 2);
  const matchedDisplay = displays.find((d) => {
    const wa = d.workArea;
    return centerX >= wa.x && centerX < wa.x + wa.width && centerY >= wa.y && centerY < wa.y + wa.height;
  });

  if (!matchedDisplay) {
    return { ...fallback, isMaximized };
  }

  const wa = matchedDisplay.workArea;
  const maxWidth = Math.max(MIN_WIDTH, wa.width);
  const maxHeight = Math.max(MIN_HEIGHT, wa.height);
  const width = Math.min(Math.max(Math.round(raw.width), MIN_WIDTH), maxWidth);
  const height = Math.min(Math.max(Math.round(raw.height), MIN_HEIGHT), maxHeight);
  const x = Math.max(wa.x, Math.min(Math.round(raw.x), wa.x + Math.max(0, wa.width - width)));
  const y = Math.max(wa.y, Math.min(Math.round(raw.y), wa.y + Math.max(0, wa.height - height)));

  return { x, y, width, height, isMaximized };
}

function saveWindowStateSync(state) {
  if (!state) return;
  try {
    const filePath = getWindowStatePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    log('saveWindowState failed:', e?.message || e);
  }
}

function attachWindowStatePersistence(win, initialState) {
  let saveTimer = null;
  let latestState = {
    x: Number.isFinite(initialState.x) ? initialState.x : undefined,
    y: Number.isFinite(initialState.y) ? initialState.y : undefined,
    width: initialState.width,
    height: initialState.height,
    isMaximized: Boolean(initialState.isMaximized),
  };

  function captureState() {
    if (!win || win.isDestroyed()) return latestState;
    if (win.isMinimized() || !win.isVisible()) return latestState;
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    if (
      bounds &&
      Number.isFinite(bounds.x) &&
      Number.isFinite(bounds.y) &&
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      bounds.width >= MIN_WIDTH &&
      bounds.height >= MIN_HEIGHT
    ) {
      latestState = {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
        isMaximized,
      };
    } else {
      latestState = { ...latestState, isMaximized };
    }
    return latestState;
  }

  function scheduleSave() {
    captureState();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveWindowStateSync(captureState());
    }, WINDOW_STATE_DEBOUNCE_MS);
    saveTimer.unref?.();
  }

  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('maximize', scheduleSave);
  win.on('unmaximize', scheduleSave);

  win.on('close', () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveWindowStateSync(captureState());
  });
}

// --- Navigation & Zoom Helpers ---

function canGoBack(wc) {
  if (!wc || wc.isDestroyed()) return false;
  return wc.navigationHistory?.canGoBack ? wc.navigationHistory.canGoBack() : wc.canGoBack();
}

function canGoForward(wc) {
  if (!wc || wc.isDestroyed()) return false;
  return wc.navigationHistory?.canGoForward ? wc.navigationHistory.canGoForward() : wc.canGoForward();
}

function goBack(wc) {
  const now = Date.now();
  if (now - lastNavActionAt < 120) return;
  if (!canGoBack(wc)) return;
  lastNavActionAt = now;
  if (wc.navigationHistory?.goBack) wc.navigationHistory.goBack();
  else wc.goBack();
}

function goForward(wc) {
  const now = Date.now();
  if (now - lastNavActionAt < 120) return;
  if (!canGoForward(wc)) return;
  lastNavActionAt = now;
  if (wc.navigationHistory?.goForward) wc.navigationHistory.goForward();
  else wc.goForward();
}

function reloadCurrentPage(wc, ignoreCache = false) {
  if (!wc || wc.isDestroyed()) return;
  const currentUrl = wc.getURL();
  if (isOfflinePageUrl(currentUrl)) {
    const target = isAllowedRemoteUrl(lastFailedUrl) ? lastFailedUrl : APP_URL;
    wc.loadURL(target).catch((e) => log('retry loadURL failed:', e?.message || e));
    return;
  }
  if (ignoreCache) wc.reloadIgnoringCache();
  else wc.reload();
}

function adjustZoom(wc, delta) {
  if (!wc || wc.isDestroyed()) return;
  const next = Math.max(-5, Math.min(5, wc.getZoomLevel() + delta));
  wc.setZoomLevel(next);
}

function openRecentDownload() {
  if (lastDownloadedPath && fs.existsSync(lastDownloadedPath)) {
    shell.showItemInFolder(lastDownloadedPath);
    return;
  }
  shell.openPath(app.getPath('downloads')).catch((e) => log('open downloads failed:', e?.message || e));
}

// --- Native Download Progress & Notifications ---

function updateDownloadProgressBar() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (activeDownloads.size === 0) {
    mainWindow.setProgressBar(-1);
    return;
  }
  let totalReceived = 0;
  let totalExpected = 0;
  for (const entry of activeDownloads.values()) {
    if (entry.total > 0) {
      totalReceived += Math.min(entry.received, entry.total);
      totalExpected += entry.total;
    }
  }
  if (totalExpected > 0) {
    const ratio = Math.max(0.01, Math.min(1, totalReceived / totalExpected));
    mainWindow.setProgressBar(ratio);
  } else {
    mainWindow.setProgressBar(2);
  }
}

function showNativeNotification({ title, body, onClick }) {
  if (!Notification.isSupported()) return;
  try {
    const notif = new Notification({
      title,
      body,
      icon: getAppIcon() || APP_ICON_PATH,
    });
    activeNotifications.add(notif);
    const cleanup = () => activeNotifications.delete(notif);
    notif.once('close', cleanup);
    notif.once('failed', cleanup);
    if (typeof onClick === 'function') {
      notif.once('click', () => {
        try { onClick(); } catch {}
        cleanup();
      });
    }
    notif.show();
  } catch (e) {
    log('notification failed:', e?.message || e);
  }
}

function attachDownloadManager(ses) {
  ses.on('will-download', (_event, item) => {
    const id = ++downloadSeq;
    activeDownloads.set(id, {
      received: item.getReceivedBytes(),
      total: item.getTotalBytes(),
    });
    updateDownloadProgressBar();

    item.on('updated', (_e, state) => {
      activeDownloads.set(id, {
        received: item.getReceivedBytes(),
        total: item.getTotalBytes(),
      });
      if (state === 'progressing' || state === 'interrupted') {
        updateDownloadProgressBar();
      }
    });

    item.once('done', (_e, state) => {
      activeDownloads.delete(id);
      updateDownloadProgressBar();

      const filename = item.getFilename() || '文件';
      if (state === 'completed') {
        const savePath = item.getSavePath();
        if (savePath) {
          lastDownloadedPath = savePath;
        }
        log('download completed:', filename);
        showNativeNotification({
          title: '下载完成 · 星映工坊',
          body: `${filename}（点击打开所在文件夹）`,
          onClick: () => {
            if (savePath && fs.existsSync(savePath)) {
              shell.showItemInFolder(savePath);
            } else {
              shell.openPath(app.getPath('downloads')).catch(() => {});
            }
          },
        });
      } else if (state === 'interrupted') {
        log('download interrupted:', filename);
        showNativeNotification({
          title: '下载中断 · 星映工坊',
          body: `${filename} 下载中断，请检查网络后重试`,
        });
      }
    });
  });
}

// --- Lightweight Auto-Update Checker ---

function getUpdatePrefsPath() {
  return path.join(app.getPath('userData'), 'update-prefs.json');
}

function readUpdatePrefs() {
  try {
    const data = JSON.parse(fs.readFileSync(getUpdatePrefsPath(), 'utf8'));
    if (data && typeof data === 'object') return data;
  } catch {}
  return {};
}

function writeUpdatePrefs(prefs) {
  try {
    const filePath = getUpdatePrefsPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(prefs || {}, null, 2), 'utf8');
  } catch (e) {
    log('writeUpdatePrefs failed:', e?.message || e);
  }
}

function parseSemver(ver) {
  const cleaned = String(ver || '').trim().replace(/^v/i, '').split('+')[0];
  const dashIdx = cleaned.indexOf('-');
  const corePart = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
  const prePart = dashIdx === -1 ? '' : cleaned.slice(dashIdx + 1).trim();
  const parts = corePart.split('.').map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
  while (parts.length < 3) parts.push(0);
  return { parts, pre: prePart };
}

function comparePreRelease(a, b) {
  const pa = a.split('.');
  const pb = b.split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const ia = pa[i];
    const ib = pb[i];
    const numA = /^\d+$/.test(ia);
    const numB = /^\d+$/.test(ib);
    if (numA && numB) {
      const na = Number(ia);
      const nb = Number(ib);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  const len = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < len; i++) {
    const na = pa.parts[i] || 0;
    const nb = pb.parts[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre && pb.pre) return comparePreRelease(pa.pre, pb.pre);
  return 0;
}

function sanitizeDownloadUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {}
  return APP_URL;
}

async function showMessageBoxSafe(options) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return dialog.showMessageBox(mainWindow, options);
  }
  return dialog.showMessageBox(options);
}

async function checkForUpdates({ manual = false } = {}) {
  if (updateCheckInFlight) return;
  updateCheckInFlight = true;
  const currentVersion = getCurrentVersion();

  try {
    const res = await net.fetch(`${APP_ORIGIN}/api/public/desktop-version`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      },
      signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const raw = await res.json();
    const payload = raw && typeof raw === 'object' && !raw.latestVersion && raw.data && typeof raw.data === 'object'
      ? raw.data
      : raw;

    const latestVersion = String(payload?.latestVersion || '').trim().replace(/^v/i, '');
    const minVersion = String(payload?.minVersion || '').trim().replace(/^v/i, '');
    const releaseNotes = typeof payload?.releaseNotes === 'string' ? payload.releaseNotes.trim() : '';
    const safeDownloadUrl = sanitizeDownloadUrl(payload?.downloadUrl);

    if (!/^\d+(\.\d+){1,2}(-[0-9A-Za-z.-]+)?$/.test(latestVersion)) {
      throw new Error('invalid latestVersion payload');
    }

    const forceUpdate = Boolean(payload?.forceUpdate) ||
      (Boolean(minVersion) && compareSemver(minVersion, currentVersion) > 0);
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

    if (!hasUpdate) {
      log('update check: up to date', currentVersion);
      if (manual) {
        await showMessageBoxSafe({
          type: 'info',
          icon: getAppIcon(),
          title: '检查更新 · 星映工坊',
          message: `当前已是最新版本 (v${currentVersion})`,
          detail: '您正在使用最新版的星映工坊 · AstraFrame AI 桌面客户端。',
          buttons: ['确定'],
          noLink: true,
        });
      }
      return;
    }

    const prefs = readUpdatePrefs();
    if (!manual && !forceUpdate && prefs.skippedVersion === latestVersion) {
      log('update check: skipped version', latestVersion);
      return;
    }

    log('update available:', latestVersion, 'current:', currentVersion, 'force:', forceUpdate);
    const result = await showMessageBoxSafe({
      type: 'info',
      icon: getAppIcon(),
      title: '发现新版本 · 星映工坊',
      message: `发现星映工坊新版本 v${latestVersion}（当前 v${currentVersion}）`,
      detail: releaseNotes || '包含性能优化与体验改进，建议更新。',
      buttons: forceUpdate ? ['立即前往下载', '退出'] : ['立即前往下载', '稍后提醒', '跳过此版本'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });

    if (result.response === 0) {
      shell.openExternal(safeDownloadUrl).catch((e) => log('openExternal update failed:', e?.message || e));
    } else if (forceUpdate) {
      app.quit();
    } else if (result.response === 2) {
      writeUpdatePrefs({ ...prefs, skippedVersion: latestVersion });
    }
  } catch (err) {
    log('update check failed:', err?.message || err);
    if (manual) {
      await showMessageBoxSafe({
        type: 'warning',
        icon: getAppIcon(),
        title: '检查更新 · 星映工坊',
        message: '暂时无法检查更新',
        detail: '无法连接到星映工坊更新服务，请检查网络连接或系统代理设置后重试。',
        buttons: ['确定'],
        noLink: true,
      }).catch(() => {});
    }
  } finally {
    updateCheckInFlight = false;
  }
}

// --- Context Menu & WebContents Hardening ---

function buildContextMenuTemplate(wc, params) {
  const template = [];
  const pushSeparator = () => {
    if (template.length > 0 && template[template.length - 1].type !== 'separator') {
      template.push({ type: 'separator' });
    }
  };

  if (params.isEditable) {
    const flags = params.editFlags || {};
    template.push(
      { label: '撤销', role: 'undo', enabled: Boolean(flags.canUndo) },
      { label: '重做', role: 'redo', enabled: Boolean(flags.canRedo) },
      { type: 'separator' },
      { label: '剪切', role: 'cut', enabled: Boolean(flags.canCut) },
      { label: '复制', role: 'copy', enabled: Boolean(flags.canCopy) },
      { label: '粘贴', role: 'paste', enabled: Boolean(flags.canPaste) },
      { label: '全选', role: 'selectAll', enabled: Boolean(flags.canSelectAll) },
    );
  } else if (params.selectionText && params.selectionText.trim()) {
    template.push({ label: '复制', role: 'copy' });
  }

  if (params.mediaType === 'image') {
    pushSeparator();
    template.push(
      {
        label: '复制图片',
        click: () => {
          try { wc.copyImageAt(params.x, params.y); } catch {}
        },
      },
      {
        label: '图片另存为...',
        enabled: Boolean(params.srcURL),
        click: () => {
          if (params.srcURL) {
            try { wc.downloadURL(params.srcURL); } catch {}
          }
        },
      },
    );
  }

  let safeContextLink = '';
  if (params.linkURL) {
    try {
      const parsedLink = new URL(params.linkURL);
      if (parsedLink.protocol === 'http:' || parsedLink.protocol === 'https:') {
        safeContextLink = parsedLink.href;
      }
    } catch {}
  }

  if (safeContextLink) {
    pushSeparator();
    template.push(
      {
        label: '复制链接',
        click: () => {
          try { clipboard.writeText(safeContextLink); } catch {}
        },
      },
      {
        label: '在默认浏览器中打开',
        click: () => {
          shell.openExternal(safeContextLink).catch(() => {});
        },
      },
    );
  }

  if (!params.isEditable) {
    pushSeparator();
    template.push(
      {
        label: '返回上一页',
        enabled: canGoBack(wc),
        click: () => goBack(wc),
      },
      {
        label: '前进下一页',
        enabled: canGoForward(wc),
        click: () => goForward(wc),
      },
      {
        label: '刷新页面',
        click: () => reloadCurrentPage(wc, false),
      },
    );
  }

  return template;
}

function hardenWebContents(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (u.origin === APP_ORIGIN) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(url).catch(() => {});
        }
      } else if (u.protocol === 'http:' || u.protocol === 'https:') {
        shell.openExternal(url).catch(() => {});
      }
    } catch {}
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    if (!isAllowedTarget(url)) {
      event.preventDefault();
      log('blocked navigation:', url);
    }
  });

  wc.on('will-redirect', (event, url) => {
    if (!isAllowedTarget(url)) {
      event.preventDefault();
      log('blocked redirect:', url);
    }
  });

  wc.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toUpperCase();
    const ctrl = Boolean(input.control || input.meta);

    if (app.isPackaged) {
      const blocked =
        key === 'F12' ||
        (ctrl && input.shift && ['I', 'J', 'C', 'K'].includes(key)) ||
        (ctrl && ['U', 'P'].includes(key));
      if (blocked) {
        event.preventDefault();
        return;
      }
    }

    if (key === 'F5') {
      event.preventDefault();
      reloadCurrentPage(wc, ctrl || input.shift);
      return;
    }

    if (input.alt && !ctrl && !input.shift && (key === 'ARROWLEFT' || input.code === 'ArrowLeft')) {
      event.preventDefault();
      goBack(wc);
      return;
    }

    if (input.alt && !ctrl && !input.shift && (key === 'ARROWRIGHT' || input.code === 'ArrowRight')) {
      event.preventDefault();
      goForward(wc);
    }
  });

  wc.on('devtools-opened', () => {
    if (app.isPackaged) wc.closeDevTools();
  });

  wc.on('context-menu', (_event, params) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const template = buildContextMenuTemplate(wc, params);
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: mainWindow });
    }
  });

  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return;
    if (isOfflinePageUrl(validatedURL)) return;

    const target = isAllowedRemoteUrl(validatedURL) ? validatedURL : APP_URL;
    lastFailedUrl = target;
    log('did-fail-load:', errorCode, errorDescription, target);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(OFFLINE_HTML_PATH, {
        query: {
          origin: APP_ORIGIN,
          code: String(errorCode),
          reason: String(errorDescription || ''),
          target,
        },
      }).catch((e) => log('loadFile offline.html failed:', e?.message || e));
    }
  });

  wc.on('did-finish-load', () => {
    if (!autoUpdateScheduled && isAllowedRemoteUrl(wc.getURL())) {
      autoUpdateScheduled = true;
      setTimeout(() => {
        void checkForUpdates({ manual: false });
      }, UPDATE_CHECK_DELAY_MS).unref?.();
    }
  });
}

// --- Application Menu ---

function showAboutDialog() {
  void showMessageBoxSafe({
    type: 'info',
    icon: getAppIcon(),
    title: '关于星映工坊',
    message: '星映工坊 · AstraFrame AI',
    detail: [
      `版本：v${getCurrentVersion()}`,
      `Electron：${process.versions.electron}`,
      `Chromium：${process.versions.chrome}`,
      `服务地址：${APP_ORIGIN}`,
    ].join('\n'),
    buttons: ['确定'],
    noLink: true,
  });
}

function installMenu() {
  const viewSubmenu = [
    {
      label: '后退',
      accelerator: 'Alt+Left',
      click: () => goBack(mainWindow?.webContents),
    },
    {
      label: '前进',
      accelerator: 'Alt+Right',
      click: () => goForward(mainWindow?.webContents),
    },
    { type: 'separator' },
    {
      label: '放大',
      accelerator: 'CmdOrCtrl+=',
      click: () => adjustZoom(mainWindow?.webContents, 0.5),
    },
    {
      label: '缩小',
      accelerator: 'CmdOrCtrl+-',
      click: () => adjustZoom(mainWindow?.webContents, -0.5),
    },
    {
      label: '重置缩放',
      accelerator: 'CmdOrCtrl+0',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.setZoomLevel(0);
        }
      },
    },
    { type: 'separator' },
    {
      label: '全屏',
      role: 'togglefullscreen',
      accelerator: 'F11',
    },
  ];

  if (!app.isPackaged) {
    viewSubmenu.push({ label: '开发者工具', role: 'toggleDevTools' });
  }

  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '刷新',
          accelerator: 'CmdOrCtrl+R',
          click: () => reloadCurrentPage(mainWindow?.webContents, false),
        },
        {
          label: '强制刷新',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => reloadCurrentPage(mainWindow?.webContents, true),
        },
        {
          label: '打开最近下载位置',
          click: () => openRecentDownload(),
        },
        {
          label: '检查更新...',
          click: () => {
            void checkForUpdates({ manual: true });
          },
        },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: viewSubmenu,
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '检查更新...',
          click: () => {
            void checkForUpdates({ manual: true });
          },
        },
        {
          label: '在浏览器打开服务页',
          click: () => {
            shell.openExternal(APP_URL).catch(() => {});
          },
        },
        { type: 'separator' },
        {
          label: '关于星映工坊',
          click: () => showAboutDialog(),
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- Window Creation ---

function createWindow() {
  const initialState = loadWindowState();
  const hasSavedPos = Number.isFinite(initialState.x) && Number.isFinite(initialState.y);

  const winOptions = {
    width: initialState.width,
    height: initialState.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    ...(hasSavedPos ? { x: initialState.x, y: initialState.y } : { center: true }),
    show: false,
    icon: getAppIcon(),
    title: '星映工坊 · AstraFrame AI',
    autoHideMenuBar: app.isPackaged,
    backgroundColor: '#F8F9FB',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      devTools: !app.isPackaged,
      spellcheck: false,
      safeDialogs: true,
    },
  };

  mainWindow = new BrowserWindow(winOptions);
  attachWindowStatePersistence(mainWindow, initialState);
  hardenWebContents(mainWindow.webContents);

  let shown = false;
  let showFallbackTimer = null;

  function revealWindow() {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    if (initialState.isMaximized) {
      mainWindow.maximize();
    }
    mainWindow.show();
  }

  mainWindow.once('ready-to-show', revealWindow);
  showFallbackTimer = setTimeout(revealWindow, SHOW_FALLBACK_MS);
  showFallbackTimer.unref?.();

  mainWindow.loadURL(APP_URL).catch((e) => {
    log('loadURL failed:', e?.message || e);
  });

  mainWindow.on('closed', () => {
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    mainWindow = null;
  });
}

// --- App Lifecycle ---

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
});

app.on('certificate-error', (event, _wc, _url, _error, _certificate, callback) => {
  event.preventDefault();
  callback(false);
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;

  app.setName('AstraFrame AI');
  try { app.setAppUserModelId('com.astraframe.ai'); } catch {}

  log(`app ready v${getCurrentVersion()} origin=${APP_ORIGIN}`);

  try {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const origin = details?.requestingUrl
        ? (() => { try { return new URL(details.requestingUrl).origin; } catch { return ''; } })()
        : (() => { try { return new URL(wc?.getURL?.() || '').origin; } catch { return ''; } })();
      callback(origin === APP_ORIGIN && ALLOWED_PERMISSIONS.has(permission));
    });
    ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
      let origin = '';
      try { origin = new URL(requestingOrigin || '').origin; } catch {}
      return origin === APP_ORIGIN && ALLOWED_PERMISSIONS.has(permission);
    });
    ses.setProxy({ mode: 'system' }).catch((e) => log('setProxy failed:', e?.message || e));
    attachDownloadManager(ses);
  } catch (e) {
    log('session setup failed:', e?.message || e);
  }

  installMenu();
  createWindow();
  log('window created');
});

app.on('activate', () => {
  if (gotSingleInstanceLock && BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
