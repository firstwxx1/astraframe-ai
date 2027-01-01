export interface CapturedVideoFrame {
  base64: string;
  mimeType: 'image/png';
  width: number;
  height: number;
}

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const MAX_CAPTURE_SIDE = 1920;
const DEFAULT_TIMEOUT_MS = 15_000;

function computeClampedDimensions(
  rawWidth: number,
  rawHeight: number,
  maxSide = MAX_CAPTURE_SIDE,
): { width: number; height: number } {
  const maxDim = Math.max(rawWidth, rawHeight);
  const scale = maxDim > maxSide ? maxSide / maxDim : 1;
  return {
    width: Math.max(1, Math.round(rawWidth * scale)),
    height: Math.max(1, Math.round(rawHeight * scale)),
  };
}

function drawVideoToPngBase64(videoEl: HTMLVideoElement): CapturedVideoFrame {
  if (!videoEl) {
    throw new Error('未找到有效的视频播放元素，无法截取画面。');
  }
  const rawWidth = videoEl.videoWidth;
  const rawHeight = videoEl.videoHeight;
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth <= 0 || rawHeight <= 0) {
    throw new Error('视频画面尚未加载完成，请稍候再试。');
  }

  const { width, height } = computeClampedDimensions(rawWidth, rawHeight);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器画布初始化失败，无法导出当前帧。');
    }

    ctx.drawImage(videoEl, 0, 0, width, height);

    let dataUrl = '';
    try {
      dataUrl = canvas.toDataURL('image/png');
    } catch {
      throw new Error('无法从该视频源读取像素数据，请确认媒体与当前站点同源。');
    }

    if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
      throw new Error('画面编码失败，未生成有效的 PNG 数据。');
    }

    const base64 = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
    if (!base64) {
      throw new Error('截取的视频帧内容为空，请重试。');
    }

    return {
      base64,
      mimeType: 'image/png',
      width,
      height,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * 在浏览器端直接从正在播放/暂停的 <video> 元素截取当前帧为纯 PNG Base64。
 * 全程基于离屏 Canvas 编码，不发起任何额外网络请求，完全符合严格 CSP 策略。
 */
export function captureVideoElementCurrentFrameBase64(
  videoEl: HTMLVideoElement,
): CapturedVideoFrame {
  if (!videoEl || videoEl.readyState < 2) {
    throw new Error('当前视频帧尚未解码完成，请等待画面显示后再截取。');
  }
  return drawVideoToPngBase64(videoEl);
}

/**
 * `captureVideoElementCurrentFrameBase64` 的别名，便于灯箱审片组件按需导入。
 */
export const captureVideoCurrentFrameBase64 = captureVideoElementCurrentFrameBase64;

/**
 * 加载同源视频 URL，定位到指定秒数或末尾帧，并在离屏 Canvas 上抽取 PNG Base64。
 * 带 15 秒超时保护，并在 finally 块中彻底释放视频 src 与解码器资源。
 */
export async function captureVideoFrameAsBase64(
  videoUrl: string,
  target: 'last' | number = 'last',
): Promise<CapturedVideoFrame> {
  if (!videoUrl || typeof videoUrl !== 'string') {
    throw new Error('视频地址无效，无法抽取画面帧。');
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', 'true');
  video.preload = 'auto';

  let timeoutId: number | null = null;
  const boundListeners: Array<{ event: string; handler: EventListener }> = [];

  const bind = (event: string, handler: EventListener, options?: AddEventListenerOptions) => {
    video.addEventListener(event, handler, options);
    boundListeners.push({ event, handler });
  };

  try {
    return await new Promise<CapturedVideoFrame>((resolve, reject) => {
      let settled = false;

      const finish = (err: Error | null, result?: CapturedVideoFrame) => {
        if (settled) return;
        settled = true;
        if (err) {
          reject(err);
        } else if (result) {
          resolve(result);
        } else {
          reject(new Error('视频抽帧未返回有效图像。'));
        }
      };

      const captureNow = () => {
        try {
          finish(null, drawVideoToPngBase64(video));
        } catch (err) {
          finish(err instanceof Error ? err : new Error('视频画面抽取失败。'));
        }
      };

      const handleReadyToCapture = () => {
        if (settled) return;
        if (video.readyState >= 2) {
          captureNow();
        }
      };

      const handleSeeked = () => {
        if (settled) return;
        if (video.readyState >= 2) {
          captureNow();
        } else {
          bind('loadeddata', handleReadyToCapture, { once: true });
          bind('canplay', handleReadyToCapture, { once: true });
        }
      };

      const handleLoadedMetadata = () => {
        if (settled) return;
        const duration = video.duration;
        const hasFiniteDuration = Number.isFinite(duration) && duration > 0;

        let targetTime = 0;
        if (target === 'last') {
          targetTime = hasFiniteDuration ? Math.max(0, duration - 0.12) : 0;
        } else {
          const numericTarget = Number.isFinite(target) ? target : 0;
          targetTime = hasFiniteDuration
            ? Math.min(Math.max(0, numericTarget), Math.max(0, duration - 0.05))
            : Math.max(0, numericTarget);
        }

        if (Math.abs(video.currentTime - targetTime) < 0.001) {
          if (video.readyState >= 2) {
            captureNow();
          } else {
            bind('loadeddata', handleReadyToCapture, { once: true });
            bind('canplay', handleReadyToCapture, { once: true });
          }
          return;
        }

        try {
          video.currentTime = targetTime;
        } catch (err) {
          finish(err instanceof Error ? err : new Error('定位视频时间点失败。'));
        }
      };

      const handleError = () => {
        const code = video.error?.code;
        const detail =
          code === MediaError.MEDIA_ERR_NETWORK
            ? '网络中断导致视频加载失败'
            : code === MediaError.MEDIA_ERR_DECODE
              ? '视频解码失败'
              : code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
                ? '当前浏览器不支持该视频格式或访问已过期'
                : '视频加载失败';
        finish(new Error(`${detail}，无法抽取帧画面。`));
      };

      const handleAbort = () => {
        finish(new Error('视频加载被中断，抽帧已取消。'));
      };

      timeoutId = window.setTimeout(() => {
        finish(new Error('视频抽帧超时（15 秒），请稍后重试。'));
      }, DEFAULT_TIMEOUT_MS);

      bind('loadedmetadata', handleLoadedMetadata, { once: true });
      bind('seeked', handleSeeked);
      bind('error', handleError, { once: true });
      bind('abort', handleAbort, { once: true });

      video.src = videoUrl;
      try {
        video.load();
      } catch {
        // Some browsers start loading automatically once src is assigned
      }
    });
  } finally {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
      timeoutId = null;
    }
    for (const { event, handler } of boundListeners) {
      video.removeEventListener(event, handler);
    }
    try {
      video.pause();
    } catch {
      // Ignore pause errors during cleanup
    }
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      // Ignore reload errors during cleanup
    }
  }
}

/**
 * 抽取同源视频末尾帧为纯 PNG Base64 的快捷封装。
 */
export function captureVideoLastFrameBase64(videoUrl: string): Promise<CapturedVideoFrame> {
  return captureVideoFrameAsBase64(videoUrl, 'last');
}
