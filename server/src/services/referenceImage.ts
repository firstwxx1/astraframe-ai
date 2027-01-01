import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { AppError } from '../middleware/errorHandler.js';

const MAX_BYTES = 8 * 1024 * 1024;
const LIMIT_PIXELS = 24_000_000;
const ALLOWED_FORMATS = new Set(['png', 'jpeg', 'webp']);

const invalid = (): AppError =>
  new AppError(
    400,
    'INVALID_REFERENCE',
    '请上传一张有效的 JPG、PNG 或 WebP 静态图片（不超过 2400 万像素）'
  );

export interface UploadedReferenceImages {
  png: Buffer;
  images: Buffer[];
  dataUrls: string[];
  digest: string;
}

export async function readEditForm(
  data: unknown,
  contentType: string | undefined,
  maxPayloadBytes = 256 * 1024,
  options?: { optionalPayload?: boolean }
): Promise<{ fields: Record<string, unknown>; reference: UploadedReferenceImages }> {
  if (!contentType?.toLowerCase().startsWith('multipart/form-data') || !Buffer.isBuffer(data)) {
    throw new AppError(415, 'EDIT_FORM_REQUIRED', '请使用图片上传表单');
  }

  try {
    const form = await new Response(new Uint8Array(data), {
      headers: { 'Content-Type': contentType },
    }).formData();

    const files = form.getAll('image');
    const payloadEntries = form.getAll('payload');
    const payload = form.get('payload');
    const hasPayload = payloadEntries.length > 0;
    const totalKeys = [...form.keys()].length;

    if (!files.length || files.length > 4) {
      throw invalid();
    }

    let parsedFields: unknown = {};
    if (hasPayload) {
      if (
        typeof payload !== 'string' ||
        payloadEntries.length !== 1 ||
        totalKeys !== files.length + 1
      ) {
        throw invalid();
      }
      if (Buffer.byteLength(payload, 'utf8') > maxPayloadBytes) {
        throw new AppError(413, 'PROMPTS_TOO_LARGE', '提示词和设置过长，请拆成多批提交');
      }
      parsedFields = JSON.parse(payload);
      if (!parsedFields || typeof parsedFields !== 'object' || Array.isArray(parsedFields)) {
        throw invalid();
      }
    } else if (options?.optionalPayload && totalKeys === files.length) {
      parsedFields = {};
    } else {
      throw invalid();
    }

    const images: Buffer[] = [];
    const digests: string[] = [];
    let totalSize = 0;

    // Pre-validate file entries and total byte size before decoding any pixels with sharp.
    for (const file of files) {
      if (typeof file === 'string' || !file.size) {
        throw invalid();
      }
      totalSize += file.size;
      if (totalSize > MAX_BYTES) {
        throw new AppError(413, 'REFERENCE_TOO_LARGE', '参考图合计不得超过 8 MB');
      }
    }

    for (const file of files) {
      if (typeof file === 'string') {
        throw invalid();
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      const picture = sharp(bytes, { limitInputPixels: LIMIT_PIXELS, failOn: 'error' });
      const meta = await picture.metadata();

      const rawType = (file.type || '').trim().toLowerCase();
      const normalizedType = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
      const expectedMime = meta.format ? `image/${meta.format}` : '';
      const mimeMatches = normalizedType === '' || normalizedType === expectedMime;

      if (
        !meta.format ||
        !ALLOWED_FORMATS.has(meta.format) ||
        !mimeMatches ||
        (meta.pages ?? 1) !== 1 ||
        !meta.width ||
        !meta.height ||
        meta.width <= 0 ||
        meta.height <= 0 ||
        meta.width > 16000 ||
        meta.height > 16000
      ) {
        throw invalid();
      }

      // Re-encode to normalize EXIF orientation and strip embedded metadata.
      const png = await picture
        .rotate()
        .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();

      images.push(png);
      digests.push(createHash('sha256').update(bytes).digest('hex'));
    }

    const dataUrls = images.map((buf) => `data:image/png;base64,${buf.toString('base64')}`);
    const digest =
      digests.length === 1
        ? digests[0]
        : createHash('sha256').update(digests.join(':')).digest('hex');

    const reference: UploadedReferenceImages = {
      png: images[0],
      images,
      dataUrls,
      digest,
    };

    return { fields: parsedFields as Record<string, unknown>, reference };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw invalid();
  }
}
