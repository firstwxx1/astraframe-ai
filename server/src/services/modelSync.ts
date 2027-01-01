import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { AppError } from '../middleware/errorHandler.js';
import { recordAuditLog } from './audit.js';
import {
  parseApiAliases,
  resolveModelBillingUnit,
  type ModelBillingUnit,
  type ModelRow,
  type PricingMatrix,
} from './billing.js';
import {
  classifyModelUnitType,
  describeNetworkError,
  fetchUpstreamChannelModels,
  sanitizeSummaryText,
  type UpstreamChannelRow,
  type UpstreamHttpTransport,
} from './upstreamAdapter.js';

export interface ChannelSyncReport {
  channelId: string;
  channelName: string;
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  discoveredCount: number;
  filteredOutCount: number;
  added: string[];
  reactivated: string[];
  deactivated: string[];
  unchanged: number;
  summary: string;
  syncedAt: string;
}

export interface SyncAllReport {
  syncedAt: string;
  totalChannels: number;
  successChannels: number;
  added: string[];
  reactivated: string[];
  deactivated: string[];
  reports: ChannelSyncReport[];
}

export interface InferredModelSpec {
  id: string;
  name: string;
  unitType: 'image' | 'video';
  billingUnit?: ModelBillingUnit;
  pricePerUnitCents: number;
  description: string;
  badge: string;
  avgLatencySec: number;
  supportedResolutions: string[];
  defaultResolution: string;
  supportsAudio: 0 | 1;
  pricingMatrix: PricingMatrix;
  quotaMultipliers: Record<string, number>;
  features: string[];
  sortOrder: number;
}

export interface SyncChannelListMeta {
  httpStatus?: number | null;
  latencyMs?: number;
  filteredOutCount?: number;
  allowEmptyDeactivate?: boolean;
  trigger?: string;
  updateChannelMeta?: boolean;
  recordAudit?: boolean;
}

export interface PackageSyncResult {
  updatedProducts: Array<{ id: string; quotaBucket: string; allowedModels: string[] }>;
  updatedBuckets: number;
}

export interface SyncSingleChannelOptions {
  transport?: UpstreamHttpTransport;
  trigger?: string;
}

export interface SyncAllChannelsOptions {
  transport?: UpstreamHttpTransport;
  trigger?: string;
  includeManualChannels?: boolean;
}

export interface ReconcileChannelOptions {
  /** 当渠道即将被物理删除时传 true，对无备选渠道的独享模型顺便解绑 channel_id 并清理 fallback_channel_id */
  deleted?: boolean;
}

export interface ReconcileChannelResult {
  channelId: string;
  switched: Array<{ modelId: string; newChannelId: string }>;
  deactivated: string[];
  syncedAt: string;
}

export interface ModelAutoSyncSchedulerOptions {
  transport?: UpstreamHttpTransport;
  checkIntervalMs?: number;
  initialDelayMs?: number;
  runInitialSync?: boolean;
  forceStartInTest?: boolean;
  onError?: (err: unknown) => void;
}

type SyncModelRow = ModelRow & {
  auto_synced?: number;
  price_locked?: number;
};

interface BuiltinPackageRule {
  unitType: 'image' | 'video';
  maxPriceCents: number | null;
}

const BUILTIN_PACKAGE_RULES: Record<string, BuiltinPackageRule> = {
  image_lite: { unitType: 'image', maxPriceCents: 20 },
  image_pro: { unitType: 'image', maxPriceCents: 35 },
  image_all: { unitType: 'image', maxPriceCents: null },
  // 视频分档按标准 8 秒等效单条成本防倒挂：Veo Lite=10(<=15)、Veo Fast=20 / Omni 8s=24(<=30)、MiniMax H3 8s=64 / Veo Quality=100(仅 video_all)
  video_lite: { unitType: 'video', maxPriceCents: 15 },
  video_fast: { unitType: 'video', maxPriceCents: 30 },
  video_all: { unitType: 'video', maxPriceCents: null },
};

const DISPLAY_TOKEN_MAP: Record<string, string> = {
  gpt: 'GPT',
  sd: 'SD',
  sdxl: 'SDXL',
  hd: 'HD',
  uhd: 'UHD',
  '4k': '4K',
  '2k': '2K',
  ai: 'AI',
  xl: 'XL',
  pro: 'Pro',
  lite: 'Lite',
  fast: 'Fast',
  flash: 'Flash',
  quality: 'Quality',
  standard: 'Standard',
  turbo: 'Turbo',
  ultra: 'Ultra',
  max: 'Max',
  mini: 'Mini',
  omni: 'Omni',
  veo: 'Veo',
  sora: 'Sora',
  kling: 'Kling',
  runway: 'Runway',
  luma: 'Luma',
  pika: 'Pika',
  vidu: 'Vidu',
  flux: 'Flux',
  imagen: 'Imagen',
  midjourney: 'Midjourney',
  ideogram: 'Ideogram',
  recraft: 'Recraft',
  seedance: 'Seedance',
  jimeng: 'Jimeng',
  hailuo: 'Hailuo',
  minimax: 'MiniMax',
  h3: 'H3',
  wan: 'Wan',
  image: 'Image',
  video: 'Video',
  flare: 'Flare',
  sunburst: 'Sunburst',
  nano: 'Nano',
  banana: 'Banana',
};

// 按 DatabaseSync 实例隔离的单渠道并发同步锁，防同一渠道重入冲突且不污染并行测试数据库
const dbSyncLocks = new WeakMap<DatabaseSync, Map<string, Promise<ChannelSyncReport>>>();

function getChannelLockMap(db: DatabaseSync): Map<string, Promise<ChannelSyncReport>> {
  let map = dbSyncLocks.get(db);
  if (!map) {
    map = new Map<string, Promise<ChannelSyncReport>>();
    dbSyncLocks.set(db, map);
  }
  return map;
}

function runInTransactionIfNeeded<T>(db: DatabaseSync, fn: () => T): T {
  const isTx = (db as DatabaseSync & { isTransaction?: boolean }).isTransaction;
  if (isTx === true) {
    return fn();
  }
  return runImmediateTransaction(db, fn);
}

function getTableColumns(db: DatabaseSync, table: 'models' | 'upstream_channels'): Set<string> {
  const rows = queryAll<{ name: string }>(db, `PRAGMA table_info(${table})`);
  return new Set(rows.map((r) => r.name));
}

function mapChannelProtocolToModelProviderType(
  protocol: UpstreamChannelRow['protocol']
): 'openai_compatible' | 'custom_http' {
  return protocol === 'openai_compatible' ? 'openai_compatible' : 'custom_http';
}

function parseDiscoveredModels(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

/**
 * 规范化上游模型 ID：
 * 例：`"Veo 3.1 - Lite"` -> `"veo-3.1-lite"`，`"Omni 1.2 Flash"` -> `"omni-1.2-flash"`，`"gpt-image-2.6-flare"` -> `"gpt-image-2.6-flare"`
 */
export function toCanonicalModelId(upstreamModel: string): string {
  const trimmed = upstreamModel.trim().toLowerCase();
  const normalized = trimmed
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-+\./g, '.')
    .replace(/\.-+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');

  if (normalized.length >= 2 && /^[a-z0-9]/.test(normalized)) {
    return normalized.slice(0, 63);
  }
  const suffix = crypto.createHash('sha256').update(trimmed || 'model').digest('hex').slice(0, 8);
  return normalized ? `${normalized}-${suffix}`.slice(0, 63) : `model-${suffix}`;
}

/**
 * 生成清爽商业展示名称：
 * 例：`"gpt-image-2.6-flare"` -> `"GPT Image 2.6 Flare"`，`"Veo 3.1 - Lite"` -> `"Veo 3.1 Lite"`，`"Omni 1.2 Flash"` -> `"Omni 1.2 Flash"`
 */
export function toDisplayModelName(upstreamModel: string): string {
  const cleaned = upstreamModel
    .trim()
    .replace(/\s*[-–—]+\s*/g, (m) => (/\s/.test(m) ? ' ' : '-'))
    .replace(/\s+/g, ' ');

  if (!cleaned) return 'AI Model';

  // 先识别 DALL-E / Gen-3 等需保留连字符的专有名词（占位符不含空白、下划线、斜杠或连字符）
  const withPlaceholders = cleaned
    .replace(/\bdall[-_ ]e\b/gi, '@@DALLE@@')
    .replace(/\bgen-(\d+)\b/gi, '@@GEN:$1@@');

  const rawTokens = withPlaceholders.split(/[\s_/-]+/).filter((t) => t.length > 0);
  const formatted = rawTokens.map((tok) => {
    if (tok === '@@DALLE@@') return 'DALL-E';
    const genMatch = /^@@GEN:(\d+)@@$/.exec(tok);
    if (genMatch) return `Gen-${genMatch[1]}`;
    if (/^\d+(?:\.\d+)*$/.test(tok)) return tok;
    if (/^v\d+(?:\.\d+)*$/i.test(tok)) return `v${tok.slice(1)}`;
    const lower = tok.toLowerCase();
    if (DISPLAY_TOKEN_MAP[lower]) return DISPLAY_TOKEN_MAP[lower];
    if (/^[a-z]+$/.test(tok)) {
      return tok[0].toUpperCase() + tok.slice(1);
    }
    return tok;
  });

  const result = formatted.join(' ').trim();
  return (result || cleaned).slice(0, 64);
}

/**
 * 智能推断新同步模型的默认定价矩阵、支持分辨率、音画能力、配额倍率、徽章与商业简介
 */
export function inferDefaultModelSpec(
  upstreamModel: string,
  unitType: 'image' | 'video',
  channelCostCents: number
): InferredModelSpec {
  const canonicalId = toCanonicalModelId(upstreamModel);
  const displayName = toDisplayModelName(upstreamModel);
  const lower = upstreamModel.trim().toLowerCase();
  const safeCost = Number.isFinite(channelCostCents) && channelCostCents > 0 ? Math.floor(channelCostCents) : 0;

  if (unitType === 'video') {
    if (/veo.*lite/i.test(lower) || /veo.*lite/i.test(canonicalId)) {
      return {
        id: canonicalId,
        name: displayName,
        unitType: 'video',
        billingUnit: 'per_video',
        pricePerUnitCents: 10,
        description: `${displayName} 极速商业视频引擎，对齐 Google Flow 官方同价 10 积分/条按条结算（2~8 秒统一计价），适合短视频矩阵与创意试拍。`,
        badge: 'Veo 3.1 Lite',
        avgLatencySec: 12,
        supportedResolutions: ['720p', '1080p'],
        defaultResolution: '720p',
        supportsAudio: 1,
        pricingMatrix: {
          '720p': { audio: 10, silent: 10 },
          '1080p': { audio: 10, silent: 10 },
        },
        quotaMultipliers: { '720p': 1, '1080p': 1.5 },
        features: ['Google Flow 官方同价 10 积分/条', '支持 720p/1080p 原生音频输出', '下单冻结，失败全额退回'],
        sortOrder: 80,
      };
    }

    if (/veo.*fast/i.test(lower) || /veo.*fast/i.test(canonicalId)) {
      return {
        id: canonicalId,
        name: displayName,
        unitType: 'video',
        billingUnit: 'per_video',
        pricePerUnitCents: 20,
        description: `${displayName} 商业主力视频大模型，对齐 Google Flow 官方同价 20 积分/条按条结算，兼顾物理流体光影、原生环境音轨与 4K 超清输出。`,
        badge: 'Veo 3.1 Fast',
        avgLatencySec: 25,
        supportedResolutions: ['720p', '1080p', '4K'],
        defaultResolution: '1080p',
        supportsAudio: 1,
        pricingMatrix: {
          '720p': { audio: 20, silent: 20 },
          '1080p': { audio: 20, silent: 20 },
          '4K': { audio: 20, silent: 20 },
        },
        quotaMultipliers: { '720p': 1, '1080p': 1.25, '4K': 3 },
        features: ['Google Flow 官方同价 20 积分/条', '物理光影与原生环境音效', '支持 720p/1080p/4K 超清输出'],
        sortOrder: 90,
      };
    }

    if (/veo.*(quality|standard)/i.test(lower) || /veo.*(quality|standard)/i.test(canonicalId)) {
      return {
        id: canonicalId,
        name: displayName,
        unitType: 'video',
        billingUnit: 'per_video',
        pricePerUnitCents: 100,
        description: `${displayName} 旗舰广电母带级视频引擎，对齐 Google Flow 官方同价 100 积分/条按条结算，支持 720p/1080p/4K 高动态范围叙事与立体声场。`,
        badge: 'Veo 3.1 Quality',
        avgLatencySec: 45,
        supportedResolutions: ['720p', '1080p', '4K'],
        defaultResolution: '1080p',
        supportsAudio: 1,
        pricingMatrix: {
          '720p': { audio: 100, silent: 100 },
          '1080p': { audio: 100, silent: 100 },
          '4K': { audio: 100, silent: 100 },
        },
        quotaMultipliers: { '720p': 1, '1080p': 1.1, '4K': 1.5 },
        features: ['Google Flow 官方同价 100 积分/条', '广电母带级 4K 影视叙事', '精细镜头调度与原生立体声'],
        sortOrder: 100,
      };
    }

    if (/omni/i.test(lower) || /omni/i.test(canonicalId)) {
      return {
        id: canonicalId,
        name: displayName,
        unitType: 'video',
        billingUnit: 'per_second',
        pricePerUnitCents: 3,
        description: `${displayName} 多模态原生视频生成引擎，支持 360p（1 积分/秒）与 720p（3 积分/秒）按秒结算，对齐 Google Flow 官方标准。`,
        badge: 'Omni 视频',
        avgLatencySec: 15,
        supportedResolutions: ['360p', '720p'],
        defaultResolution: '720p',
        supportsAudio: 1,
        pricingMatrix: {
          '360p': { audio: 1, silent: 1 },
          '720p': { audio: 3, silent: 3 },
        },
        quotaMultipliers: { '360p': 0.34, '720p': 1 },
        features: ['Google Flow 官方同价（360p 1 积分/秒 · 720p 3 积分/秒）', '支持 360p/720p 快速出片', '秒级冻结按实结算'],
        sortOrder: 85,
      };
    }

    if (
      /minimax/i.test(lower) ||
      /minimax/i.test(canonicalId) ||
      /(?:^|[-_\s])h3(?:$|[-_\s])/i.test(lower) ||
      /(?:^|[-_])h3(?:$|[-_])/i.test(canonicalId)
    ) {
      return {
        id: canonicalId,
        name: displayName,
        unitType: 'video',
        billingUnit: 'per_second',
        pricePerUnitCents: 8,
        description: `${displayName} 商业视频生成引擎，支持 720p（8 积分/秒）与 1080p（13 积分/秒）按秒透明结算。`,
        badge: 'MiniMax H3',
        avgLatencySec: 18,
        supportedResolutions: ['720p', '1080p'],
        defaultResolution: '720p',
        supportsAudio: 1,
        pricingMatrix: {
          '720p': { audio: 8, silent: 8 },
          '1080p': { audio: 13, silent: 13 },
        },
        quotaMultipliers: { '720p': 1, '1080p': 1.5 },
        features: ['MiniMax H3 视频引擎', '720p 8 积分/秒 · 1080p 13 积分/秒', '秒级冻结按实结算'],
        sortOrder: 95,
      };
    }

    // 任意全新第三方视频模型：按成本 * 1.6 与保底价取大值防亏本
    const baseFloor = 100;
    const audio720 = Math.max(baseFloor, Math.ceil(safeCost * 1.6));
    const silent720 = Math.max(1, Math.round(audio720 * 0.75));
    const audio1080 = Math.max(audio720 + 1, Math.round(audio720 * 1.5));
    const silent1080 = Math.max(1, Math.round(audio1080 * 0.75));

    return {
      id: canonicalId,
      name: displayName,
      unitType: 'video',
      billingUnit: 'per_second',
      pricePerUnitCents: audio720,
      description: `${displayName} 商业视频生成模型（上游自动同步接入），支持 720p/1080p 含音频与纯画面按秒透明计费与开放 API 直连。`,
      badge: '视频新品',
      avgLatencySec: 20,
      supportedResolutions: ['720p', '1080p'],
      defaultResolution: '720p',
      supportsAudio: 1,
      pricingMatrix: {
        '720p': { audio: audio720, silent: silent720 },
        '1080p': { audio: audio1080, silent: silent1080 },
      },
      quotaMultipliers: { '720p': 1, '1080p': 1.5 },
      features: ['上游实时自动同步', '音画同步/纯画面按秒结算', '支持在线生成台与 Open API'],
      sortOrder: 120,
    };
  }

  // ===== 生图模型 =====
  if (canonicalId === 'gpt-image-2.6-flare' || (canonicalId.startsWith('gpt-image-2.6') && canonicalId.includes('flare'))) {
    return {
      id: canonicalId,
      name: displayName,
      unitType: 'image',
      billingUnit: 'per_image',
      pricePerUnitCents: 50,
      description: '旗舰 2.6 耀光艺术高定版，兼具 4K 工业级微距清晰度与华丽镜面高光，专为奢侈品、数码旗舰与视觉概念海报定制。',
      badge: '旗舰耀光',
      avgLatencySec: 7,
      supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
      defaultResolution: '1536x1536',
      supportsAudio: 0,
      pricingMatrix: { '1024x1024': 50, '1536x1536': 75, '2048x2048': 100 },
      quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
      features: ['4K 旗舰微距清晰度', '奢侈品镜面高光演绎', '复杂材质零伪影'],
      sortOrder: 60,
    };
  }

  if (canonicalId === 'gpt-image-2.6-sunburst' || (canonicalId.startsWith('gpt-image-2.6') && canonicalId.includes('sunburst'))) {
    return {
      id: canonicalId,
      name: displayName,
      unitType: 'image',
      billingUnit: 'per_image',
      pricePerUnitCents: 50,
      description: '旗舰 2.6 暖阳电影光影版，以极高解析力还原自然日光漫反射与空间纵深感，适合建筑外立面与高端杂志大片。',
      badge: '旗舰暖阳',
      avgLatencySec: 7,
      supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
      defaultResolution: '1536x1536',
      supportsAudio: 0,
      pricingMatrix: { '1024x1024': 50, '1536x1536': 75, '2048x2048': 100 },
      quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
      features: ['4K 电影级自然日光', '建筑空间纵深还原', '高端时尚杂志标准'],
      sortOrder: 70,
    };
  }

  if (canonicalId === 'gpt-image-2.6' || canonicalId.startsWith('gpt-image-2.6-')) {
    return {
      id: canonicalId,
      name: displayName,
      unitType: 'image',
      billingUnit: 'per_image',
      pricePerUnitCents: 48,
      description: '旗舰级超清商业图像模型，面向建筑空间表现、工业外观设计与出版印刷，提供极致锐利材质纹理与 4K 交付标准。',
      badge: '旗舰 4K',
      avgLatencySec: 7,
      supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
      defaultResolution: '1536x1536',
      supportsAudio: 0,
      pricingMatrix: { '1024x1024': 48, '1536x1536': 72, '2048x2048': 96 },
      quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
      features: ['旗舰超清工业细节', '建筑透视严格对齐', '4K 商业出版标准'],
      sortOrder: 50,
    };
  }

  if (canonicalId === 'gpt-image-2.5-flare' || (canonicalId.startsWith('gpt-image-2.5') && canonicalId.includes('flare'))) {
    return {
      id: canonicalId,
      name: displayName,
      unitType: 'image',
      billingUnit: 'per_image',
      pricePerUnitCents: 30,
      description: 'GPT Image 2.5 耀光高动态风格引擎，强化玻璃折射、霓虹辉光与戏剧化商业视觉张力，适合新品发布与潮玩广告。',
      badge: '耀光质感',
      avgLatencySec: 5,
      supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
      defaultResolution: '1024x1024',
      supportsAudio: 0,
      pricingMatrix: { '1024x1024': 30, '1536x1536': 45, '2048x2048': 60 },
      quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
      features: ['高动态耀光光效', '商业发布会主视觉', '细节通透色彩饱满'],
      sortOrder: 30,
    };
  }

  if (canonicalId === 'gpt-image-2.5-sunburst' || (canonicalId.startsWith('gpt-image-2.5') && canonicalId.includes('sunburst'))) {
    return {
      id: canonicalId,
      name: displayName,
      unitType: 'image',
      billingUnit: 'per_image',
      pricePerUnitCents: 30,
      description: 'GPT Image 2.5 暖阳自然光专精版本，擅长黄金时刻逆光、生活美学家居与高端消费品氛围大片。',
      badge: '暖阳大片',
      avgLatencySec: 5,
      supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
      defaultResolution: '1024x1024',
      supportsAudio: 0,
      pricingMatrix: { '1024x1024': 30, '1536x1536': 45, '2048x2048': 60 },
      quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
      features: ['自然暖阳逆光美学', '高端家居与人像氛围', '温润胶片色彩层次'],
      sortOrder: 40,
    };
  }

  if (canonicalId === 'gpt-image-2.5' || canonicalId.startsWith('gpt-image-2.5-')) {
    return {
      id: canonicalId,
      name: displayName,
      unitType: 'image',
      billingUnit: 'per_image',
      pricePerUnitCents: 28,
      description: '商业广告摄影与影棚布光主力生图引擎，呈现细腻皮肤质感、金属反光与精准构图，适配电商海报与品牌视觉。',
      badge: '商业主力',
      avgLatencySec: 5,
      supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
      defaultResolution: '1024x1024',
      supportsAudio: 0,
      pricingMatrix: { '1024x1024': 28, '1536x1536': 42, '2048x2048': 56 },
      quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
      features: ['商业影棚级布光质感', '电商商品一致性', '人像细节零畸变'],
      sortOrder: 20,
    };
  }

  if (canonicalId === 'gpt-image-2' || canonicalId.startsWith('gpt-image-2-')) {
    return {
      id: canonicalId,
      name: displayName,
      unitType: 'image',
      billingUnit: 'per_image',
      pricePerUnitCents: 15,
      description: 'OpenAI 新一代高性价比商业文生图模型，语义遵循精准、中文文字渲染清晰，专为电商主图与社媒创意生产优化。',
      badge: '高性价比',
      avgLatencySec: 4,
      supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
      defaultResolution: '1024x1024',
      supportsAudio: 0,
      pricingMatrix: { '1024x1024': 15, '1536x1536': 22, '2048x2048': 30 },
      quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
      features: ['GPT Image 2 原生引擎', '商用无水印授权', '精准中文提示词理解'],
      sortOrder: 10,
    };
  }

  // 任意全新第三方生图模型：按成本 * 1.6 与保底价（25 分）取大值防亏本并防止落入入门低价桶
  const baseFloor = 25;
  const price1024 = Math.max(baseFloor, Math.ceil(safeCost * 1.6));
  const price1536 = Math.max(price1024 + 1, Math.ceil(price1024 * 1.5));
  const price2048 = Math.max(price1536 + 1, price1024 * 2);

  return {
    id: canonicalId,
    name: displayName,
    unitType: 'image',
    billingUnit: 'per_image',
    pricePerUnitCents: price1024,
    description: `${displayName} 商业图像生成引擎（上游自动同步接入），支持 1024/1536/2048 高清出图、在线生成台与开放 API 统一调用。`,
    badge: '图像新品',
    avgLatencySec: 5,
    supportedResolutions: ['1024x1024', '1536x1536', '2048x2048'],
    defaultResolution: '1024x1024',
    supportsAudio: 0,
    pricingMatrix: {
      '1024x1024': price1024,
      '1536x1536': price1536,
      '2048x2048': price2048,
    },
    quotaMultipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
    features: ['上游实时自动同步', '商用高清无水印交付', '支持在线生成台与 Open API'],
    sortOrder: 110,
  };
}

function syncPackagesWithActiveModelsInternal(db: DatabaseSync, now: string): PackageSyncResult {
  const modelCols = getTableColumns(db, 'models');
  const hasBillingUnit = modelCols.has('billing_unit');
  const activeModels = queryAll<{
    id: string;
    unit_type: 'image' | 'video';
    billing_unit?: string;
    price_per_unit_cents: number;
  }>(
    db,
    hasBillingUnit
      ? "SELECT id, unit_type, billing_unit, price_per_unit_cents FROM models WHERE status = 'active' ORDER BY sort_order ASC, price_per_unit_cents ASC, id ASC"
      : "SELECT id, unit_type, '' AS billing_unit, price_per_unit_cents FROM models WHERE status = 'active' ORDER BY sort_order ASC, price_per_unit_cents ASC, id ASC"
  );

  const tierModelMap = new Map<string, string[]>();
  for (const [bucketKey, rule] of Object.entries(BUILTIN_PACKAGE_RULES)) {
    const matched = activeModels
      .filter((m) => {
        if (m.unit_type !== rule.unitType) return false;
        if (rule.maxPriceCents === null) return true;
        if (m.unit_type === 'image') {
          return m.price_per_unit_cents <= rule.maxPriceCents;
        }
        const billingUnit = resolveModelBillingUnit(m);
        const effectiveClipCost =
          billingUnit === 'per_video' ? m.price_per_unit_cents : m.price_per_unit_cents * 8;
        return effectiveClipCost <= rule.maxPriceCents;
      })
      .map((m) => m.id);
    tierModelMap.set(bucketKey, matched);
  }

  const products = queryAll<{
    id: string;
    quota_bucket: string;
    allowed_models_json: string;
  }>(db, 'SELECT id, quota_bucket, allowed_models_json FROM store_products');

  const updatedProducts: Array<{ id: string; quotaBucket: string; allowedModels: string[] }> = [];

  for (const prod of products) {
    const bucketKey = (prod.quota_bucket || '').trim();
    if (!tierModelMap.has(bucketKey)) {
      // 非内置分档（如 balance_all 或站长自定义手工套餐）严格保留原配置不动
      continue;
    }
    const targetModels = tierModelMap.get(bucketKey)!;
    // 防御：绝不写入空数组 '[]'（避免 billing.parseAllowedModels 将空数组回退为通配 '*' 导致倒挂！）
    if (targetModels.length === 0) {
      continue;
    }
    const nextJson = JSON.stringify(targetModels);
    if (prod.allowed_models_json !== nextJson) {
      execute(
        db,
        'UPDATE store_products SET allowed_models_json = ?, updated_at = ? WHERE id = ?',
        nextJson,
        now,
        prod.id
      );
      updatedProducts.push({ id: prod.id, quotaBucket: bucketKey, allowedModels: targetModels });
    }
  }

  // 同步更新机构已购内置定向额度桶的适用范围（同样严守防倒挂分档阈值，且绝不写入空数组）
  const buckets = queryAll<{
    id: string;
    bucket_key: string;
    allowed_models_json: string;
  }>(db, 'SELECT id, bucket_key, allowed_models_json FROM org_quota_buckets');

  let updatedBuckets = 0;
  for (const bkt of buckets) {
    const targetModels = tierModelMap.get(bkt.bucket_key);
    if (!targetModels || targetModels.length === 0) continue;
    const nextJson = JSON.stringify(targetModels);
    if (bkt.allowed_models_json !== nextJson) {
      execute(
        db,
        'UPDATE org_quota_buckets SET allowed_models_json = ?, updated_at = ? WHERE id = ?',
        nextJson,
        now,
        bkt.id
      );
      updatedBuckets += 1;
    }
  }

  return { updatedProducts, updatedBuckets };
}

/**
 * 套餐适用模型防倒挂联动：按当前在售（active）模型与单价分档刷新内置定向套餐及对应额度桶
 */
export function syncPackagesWithActiveModels(db: DatabaseSync): PackageSyncResult {
  const now = new Date().toISOString();
  return runInTransactionIfNeeded(db, () => syncPackagesWithActiveModelsInternal(db, now));
}

function findMatchingAlternativeChannel(
  model: SyncModelRow,
  otherEnabledChannels: UpstreamChannelRow[],
  allowUnprobedFallback: boolean
): { channel: UpstreamChannelRow; matchedUpstreamModelId: string | null } | null {
  const modelCanonical = model.id.toLowerCase();
  const modelUpstreamLower = model.upstream_model_id?.trim().toLowerCase() ?? '';
  const aliasSet = new Set(parseApiAliases(model.api_aliases_json).map((a) => a.toLowerCase()));

  const matchChannel = (ch: UpstreamChannelRow): { matched: boolean; rawName: string | null } => {
    if (ch.channel_type !== 'both' && ch.channel_type !== model.unit_type) {
      return { matched: false, rawName: null };
    }
    const discovered = parseDiscoveredModels(ch.discovered_models_json);
    for (const raw of discovered) {
      const lowerRaw = raw.toLowerCase();
      if (
        toCanonicalModelId(raw) === modelCanonical ||
        lowerRaw === modelCanonical ||
        (modelUpstreamLower && lowerRaw === modelUpstreamLower) ||
        aliasSet.has(lowerRaw)
      ) {
        return { matched: true, rawName: raw };
      }
    }
    return { matched: false, rawName: null };
  };

  // 1. 优先检查模型显式配置的备选渠道 fallback_channel_id
  if (model.fallback_channel_id) {
    const fb = otherEnabledChannels.find((ch) => ch.id === model.fallback_channel_id);
    if (fb) {
      const res = matchChannel(fb);
      if (res.matched) {
        return { channel: fb, matchedUpstreamModelId: res.rawName };
      }
      // 渠道被停用/删除时，若显式备选渠道尚未拉过 discovered_models_json 且类型兼容，则允许切换保活
      if (
        allowUnprobedFallback &&
        parseDiscoveredModels(fb.discovered_models_json).length === 0 &&
        (fb.channel_type === 'both' || fb.channel_type === model.unit_type)
      ) {
        return { channel: fb, matchedUpstreamModelId: model.upstream_model_id };
      }
    }
  }

  // 2. 其次检查其他已启用且按权重排序的渠道是否声明了该模型
  for (const ch of otherEnabledChannels) {
    if (ch.id === model.fallback_channel_id) continue;
    const res = matchChannel(ch);
    if (res.matched) {
      return { channel: ch, matchedUpstreamModelId: res.rawName };
    }
  }

  return null;
}

function findExistingModelForIncoming(
  allModels: SyncModelRow[],
  channelId: string,
  canonicalId: string,
  rawName: string
): SyncModelRow | undefined {
  const lowerRaw = rawName.toLowerCase();
  const lowerCanonical = canonicalId.toLowerCase();

  // 1. 精确主键 ID 命中
  const byExactId = allModels.find((m) => m.id === canonicalId || m.id.toLowerCase() === lowerCanonical);
  if (byExactId) return byExactId;

  // 2. 当前渠道绑定且 upstream_model_id 命中
  const bySameChannelUpstream = allModels.find(
    (m) => m.channel_id === channelId && m.upstream_model_id && m.upstream_model_id.trim().toLowerCase() === lowerRaw
  );
  if (bySameChannelUpstream) return bySameChannelUpstream;

  // 3. 任意行 upstream_model_id 命中
  const byAnyUpstream = allModels.find(
    (m) => m.upstream_model_id && m.upstream_model_id.trim().toLowerCase() === lowerRaw
  );
  if (byAnyUpstream) return byAnyUpstream;

  // 4. 别名数组命中（优先同渠道）
  let aliasMatch: SyncModelRow | undefined;
  for (const m of allModels) {
    const aliases = parseApiAliases(m.api_aliases_json);
    if (aliases.some((a) => a.toLowerCase() === lowerRaw || a.toLowerCase() === lowerCanonical)) {
      if (m.channel_id === channelId) return m;
      if (!aliasMatch) aliasMatch = m;
    }
  }
  return aliasMatch;
}

function mergeAliases(existingJson: string | undefined, modelId: string, rawName: string): { json: string; changed: boolean } {
  const existing = parseApiAliases(existingJson);
  const lowerSet = new Set(existing.map((a) => a.toLowerCase()));
  const next = [...existing];
  let changed = false;
  const trimmedRaw = rawName.trim();
  if (trimmedRaw && trimmedRaw !== modelId && !lowerSet.has(trimmedRaw.toLowerCase())) {
    next.push(trimmedRaw);
    changed = true;
  }
  return { json: JSON.stringify(next), changed };
}

function updateChannelSyncColumns(
  db: DatabaseSync,
  chCols: Set<string>,
  channelId: string,
  params: {
    discoveredModels?: string[];
    syncedAt: string;
    summary: string;
  }
): void {
  const sets: string[] = ['updated_at = ?'];
  const values: Array<string | number | null> = [params.syncedAt];

  if (params.discoveredModels !== undefined) {
    sets.push('discovered_models_json = ?');
    values.push(JSON.stringify(params.discoveredModels));
  }
  if (chCols.has('last_sync_at')) {
    sets.push('last_sync_at = ?');
    values.push(params.syncedAt);
  }
  if (chCols.has('last_sync_summary')) {
    sets.push('last_sync_summary = ?');
    values.push(params.summary);
  }
  values.push(channelId);
  execute(db, `UPDATE upstream_channels SET ${sets.join(', ')} WHERE id = ?`, ...values);
}

/**
 * 在 SQLite 事务内执行单渠道精准差量同步：
 * - 新增上游新模型（自动推断价格矩阵与别名，标记 `auto_synced = 1`）
 * - 恢复上游重新上线的已下架模型（绝不覆盖 `price_locked = 1` 的运营自定义定价）
 * - 软下架上游已移除且无其他启用渠道承接的独享模型（保留历史外键与自定义价格，支持备选渠道自动接管）
 * - 联动刷新防倒挂内置套餐适用模型范围
 */
export function syncChannelModelsFromList(
  db: DatabaseSync,
  channel: UpstreamChannelRow,
  filteredModels: string[],
  meta: SyncChannelListMeta = {}
): ChannelSyncReport {
  const syncedAt = new Date().toISOString();
  const httpStatus = meta.httpStatus !== undefined ? meta.httpStatus : 200;
  const latencyMs = meta.latencyMs ?? 0;
  const filteredOutCount = meta.filteredOutCount ?? 0;
  const trigger = meta.trigger ?? 'manual';
  const updateChannelMeta = meta.updateChannelMeta !== false;
  const shouldRecordAudit = meta.recordAudit !== false;

  // 清洗与去重（按 canonicalId 去重，保留首次出现的原始上游模型名）
  const entries: Array<{ rawName: string; canonicalId: string; unitType: 'image' | 'video' }> = [];
  const seenCanonical = new Set<string>();
  for (const raw of filteredModels) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const canonicalId = toCanonicalModelId(trimmed);
    if (seenCanonical.has(canonicalId)) continue;
    seenCanonical.add(canonicalId);
    entries.push({
      rawName: trimmed,
      canonicalId,
      unitType: classifyModelUnitType(trimmed, channel.channel_type),
    });
  }

  const added: string[] = [];
  const reactivated: string[] = [];
  const deactivated: string[] = [];
  let unchanged = 0;

  runInTransactionIfNeeded(db, () => {
    const modelCols = getTableColumns(db, 'models');
    const chCols = getTableColumns(db, 'upstream_channels');
    const hasAutoSynced = modelCols.has('auto_synced');
    const hasPriceLocked = modelCols.has('price_locked');
    const hasBillingUnit = modelCols.has('billing_unit');

    const allModels = queryAll<SyncModelRow>(db, 'SELECT * FROM models ORDER BY sort_order ASC, id ASC');
    const enabledChannels = queryAll<UpstreamChannelRow>(
      db,
      'SELECT * FROM upstream_channels WHERE enabled = 1 ORDER BY weight DESC, created_at ASC'
    );
    const enabledChannelIdSet = new Set(enabledChannels.map((c) => c.id));
    const otherEnabledChannels = enabledChannels.filter((c) => c.id !== channel.id);

    const providerType = mapChannelProtocolToModelProviderType(channel.protocol);
    const matchedModelIds = new Set<string>();

    // 1. 新增 / 重新上线 / 更新路由
    for (const entry of entries) {
      const existing = findExistingModelForIncoming(allModels, channel.id, entry.canonicalId, entry.rawName);

      if (!existing) {
        const spec = inferDefaultModelSpec(entry.rawName, entry.unitType, channel.cost_per_unit_cents);
        const specBillingUnit: ModelBillingUnit =
          spec.billingUnit ?? (spec.unitType === 'image' ? 'per_image' : 'per_second');
        const apiAliases = entry.rawName !== spec.id ? [entry.rawName] : [];

        if (hasAutoSynced && hasPriceLocked && hasBillingUnit) {
          execute(
            db,
            `INSERT INTO models (
              id, name, unit_type, billing_unit, price_per_unit_cents, description, badge, avg_latency_sec,
              supported_resolutions_json, default_resolution, pricing_matrix_json, supports_audio,
              quota_multipliers_json, api_aliases_json, features_json, status,
              provider_type, channel_id, upstream_model_id, fallback_channel_id,
              auto_synced, price_locked, sales_count, sort_order, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, 1, 0, 0, ?, ?, ?)`,
            spec.id,
            spec.name,
            spec.unitType,
            specBillingUnit,
            spec.pricePerUnitCents,
            spec.description,
            spec.badge,
            spec.avgLatencySec,
            JSON.stringify(spec.supportedResolutions),
            spec.defaultResolution,
            JSON.stringify(spec.pricingMatrix),
            spec.supportsAudio,
            JSON.stringify(spec.quotaMultipliers),
            JSON.stringify(apiAliases),
            JSON.stringify(spec.features),
            providerType,
            channel.id,
            entry.rawName,
            spec.sortOrder,
            syncedAt,
            syncedAt
          );
        } else if (hasAutoSynced && hasPriceLocked) {
          execute(
            db,
            `INSERT INTO models (
              id, name, unit_type, price_per_unit_cents, description, badge, avg_latency_sec,
              supported_resolutions_json, default_resolution, pricing_matrix_json, supports_audio,
              quota_multipliers_json, api_aliases_json, features_json, status,
              provider_type, channel_id, upstream_model_id, fallback_channel_id,
              auto_synced, price_locked, sales_count, sort_order, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, 1, 0, 0, ?, ?, ?)`,
            spec.id,
            spec.name,
            spec.unitType,
            spec.pricePerUnitCents,
            spec.description,
            spec.badge,
            spec.avgLatencySec,
            JSON.stringify(spec.supportedResolutions),
            spec.defaultResolution,
            JSON.stringify(spec.pricingMatrix),
            spec.supportsAudio,
            JSON.stringify(spec.quotaMultipliers),
            JSON.stringify(apiAliases),
            JSON.stringify(spec.features),
            providerType,
            channel.id,
            entry.rawName,
            spec.sortOrder,
            syncedAt,
            syncedAt
          );
        } else {
          execute(
            db,
            `INSERT INTO models (
              id, name, unit_type, price_per_unit_cents, description, badge, avg_latency_sec,
              supported_resolutions_json, default_resolution, pricing_matrix_json, supports_audio,
              quota_multipliers_json, api_aliases_json, features_json, status,
              provider_type, channel_id, upstream_model_id, fallback_channel_id,
              sales_count, sort_order, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, 0, ?, ?, ?)`,
            spec.id,
            spec.name,
            spec.unitType,
            spec.pricePerUnitCents,
            spec.description,
            spec.badge,
            spec.avgLatencySec,
            JSON.stringify(spec.supportedResolutions),
            spec.defaultResolution,
            JSON.stringify(spec.pricingMatrix),
            spec.supportsAudio,
            JSON.stringify(spec.quotaMultipliers),
            JSON.stringify(apiAliases),
            JSON.stringify(spec.features),
            providerType,
            channel.id,
            entry.rawName,
            spec.sortOrder,
            syncedAt,
            syncedAt
          );
        }

        const insertedRow: SyncModelRow = {
          id: spec.id,
          name: spec.name,
          unit_type: spec.unitType,
          billing_unit: specBillingUnit,
          price_per_unit_cents: spec.pricePerUnitCents,
          description: spec.description,
          badge: spec.badge,
          avg_latency_sec: spec.avgLatencySec,
          supported_resolutions_json: JSON.stringify(spec.supportedResolutions),
          default_resolution: spec.defaultResolution,
          pricing_matrix_json: JSON.stringify(spec.pricingMatrix),
          supports_audio: spec.supportsAudio,
          quota_multipliers_json: JSON.stringify(spec.quotaMultipliers),
          api_aliases_json: JSON.stringify(apiAliases),
          features_json: JSON.stringify(spec.features),
          status: 'active',
          provider_type: providerType,
          upstream_url: null,
          upstream_model: null,
          upstream_api_key_enc: null,
          channel_id: channel.id,
          upstream_model_id: entry.rawName,
          fallback_channel_id: null,
          auto_synced: 1,
          price_locked: 0,
          sales_count: 0,
          sort_order: spec.sortOrder,
          created_at: syncedAt,
          updated_at: syncedAt,
        };
        allModels.push(insertedRow);
        matchedModelIds.add(spec.id);
        added.push(spec.id);
        continue;
      }

      matchedModelIds.add(existing.id);
      const aliasMerge = mergeAliases(existing.api_aliases_json, existing.id, entry.rawName);
      const primaryIsOtherEnabled = Boolean(
        existing.channel_id &&
          existing.channel_id !== channel.id &&
          enabledChannelIdSet.has(existing.channel_id)
      );

      if (existing.status === 'inactive') {
        // 重新上线：严格保留运营自定义定价（尤其 price_locked = 1），仅恢复状态与渠道路由
        const shouldTakePrimary = !primaryIsOtherEnabled;
        const nextChannelId = shouldTakePrimary ? channel.id : existing.channel_id;
        const nextUpstreamModelId = shouldTakePrimary ? entry.rawName : existing.upstream_model_id || entry.rawName;
        const nextProviderType = shouldTakePrimary ? providerType : existing.provider_type;
        const nextFallbackId =
          !shouldTakePrimary && !existing.fallback_channel_id
            ? channel.id
            : existing.fallback_channel_id === nextChannelId
              ? null
              : existing.fallback_channel_id;

        const priceLocked = Number(existing.price_locked ?? 0) === 1;
        const emptyMatrix = !existing.pricing_matrix_json || existing.pricing_matrix_json.trim() === '{}';
        const missingBillingUnit = hasBillingUnit && (!existing.billing_unit || existing.billing_unit.trim() === '');

        if (!priceLocked && (emptyMatrix || missingBillingUnit)) {
          const fallbackSpec = inferDefaultModelSpec(entry.rawName, existing.unit_type, channel.cost_per_unit_cents);
          const nextBillingUnit =
            existing.billing_unit && existing.billing_unit.trim() !== ''
              ? existing.billing_unit
              : (fallbackSpec.billingUnit ?? (existing.unit_type === 'image' ? 'per_image' : 'per_second'));
          const nextMatrixJson = emptyMatrix
            ? JSON.stringify(fallbackSpec.pricingMatrix)
            : (existing.pricing_matrix_json ?? '{}');
          if (hasBillingUnit) {
            execute(
              db,
              `UPDATE models
               SET status = 'active', channel_id = ?, upstream_model_id = ?, provider_type = ?,
                   fallback_channel_id = ?, api_aliases_json = ?, pricing_matrix_json = ?,
                   billing_unit = ?, updated_at = ?
               WHERE id = ?`,
              nextChannelId,
              nextUpstreamModelId,
              nextProviderType,
              nextFallbackId,
              aliasMerge.json,
              nextMatrixJson,
              nextBillingUnit,
              syncedAt,
              existing.id
            );
            existing.billing_unit = nextBillingUnit;
          } else {
            execute(
              db,
              `UPDATE models
               SET status = 'active', channel_id = ?, upstream_model_id = ?, provider_type = ?,
                   fallback_channel_id = ?, api_aliases_json = ?, pricing_matrix_json = ?, updated_at = ?
               WHERE id = ?`,
              nextChannelId,
              nextUpstreamModelId,
              nextProviderType,
              nextFallbackId,
              aliasMerge.json,
              nextMatrixJson,
              syncedAt,
              existing.id
            );
          }
          existing.pricing_matrix_json = nextMatrixJson;
        } else {
          execute(
            db,
            `UPDATE models
             SET status = 'active', channel_id = ?, upstream_model_id = ?, provider_type = ?,
                 fallback_channel_id = ?, api_aliases_json = ?, updated_at = ?
             WHERE id = ?`,
            nextChannelId,
            nextUpstreamModelId,
            nextProviderType,
            nextFallbackId,
            aliasMerge.json,
            syncedAt,
            existing.id
          );
        }

        existing.status = 'active';
        existing.channel_id = nextChannelId;
        existing.upstream_model_id = nextUpstreamModelId;
        existing.fallback_channel_id = nextFallbackId;
        existing.api_aliases_json = aliasMerge.json;
        reactivated.push(existing.id);
      } else {
        // 已在线模型：仅在必要时补全路由/备选渠道/别名，绝不修改任何定价字段
        if (!primaryIsOtherEnabled) {
          const needsRouteUpdate =
            existing.channel_id !== channel.id ||
            existing.upstream_model_id !== entry.rawName ||
            existing.provider_type !== providerType ||
            aliasMerge.changed;
          if (needsRouteUpdate) {
            const nextFallbackId =
              existing.fallback_channel_id === channel.id ? null : existing.fallback_channel_id;
            execute(
              db,
              `UPDATE models
               SET channel_id = ?, upstream_model_id = ?, provider_type = ?,
                   fallback_channel_id = ?, api_aliases_json = ?, updated_at = ?
               WHERE id = ?`,
              channel.id,
              entry.rawName,
              providerType,
              nextFallbackId,
              aliasMerge.json,
              syncedAt,
              existing.id
            );
            existing.channel_id = channel.id;
            existing.upstream_model_id = entry.rawName;
            existing.provider_type = providerType;
            existing.fallback_channel_id = nextFallbackId;
            existing.api_aliases_json = aliasMerge.json;
          }
        } else {
          const needsFallbackOrAlias = !existing.fallback_channel_id || aliasMerge.changed;
          if (needsFallbackOrAlias) {
            const nextFallbackId = existing.fallback_channel_id ?? channel.id;
            execute(
              db,
              'UPDATE models SET fallback_channel_id = ?, api_aliases_json = ?, updated_at = ? WHERE id = ?',
              nextFallbackId,
              aliasMerge.json,
              syncedAt,
              existing.id
            );
            existing.fallback_channel_id = nextFallbackId;
            existing.api_aliases_json = aliasMerge.json;
          }
        }
        unchanged += 1;
      }
    }

    // 2. 自动软下架上游已移除的模型（空列表默认保护不误杀，除非显式 allowEmptyDeactivate = true）
    const canDeactivate = entries.length > 0 || meta.allowEmptyDeactivate === true;
    if (canDeactivate) {
      const boundActiveModels = allModels.filter(
        (m) => m.channel_id === channel.id && m.status === 'active'
      );
      for (const m of boundActiveModels) {
        if (matchedModelIds.has(m.id)) continue;

        const alt = findMatchingAlternativeChannel(
          m,
          otherEnabledChannels,
          meta.allowEmptyDeactivate === true
        );
        if (alt) {
          const nextFallback = m.fallback_channel_id === alt.channel.id ? null : m.fallback_channel_id;
          execute(
            db,
            `UPDATE models
             SET channel_id = ?, provider_type = ?, upstream_model_id = ?, fallback_channel_id = ?, updated_at = ?
             WHERE id = ?`,
            alt.channel.id,
            mapChannelProtocolToModelProviderType(alt.channel.protocol),
            alt.matchedUpstreamModelId || m.upstream_model_id,
            nextFallback,
            syncedAt,
            m.id
          );
          m.channel_id = alt.channel.id;
          m.fallback_channel_id = nextFallback;
        } else {
          // 软下架：保留行记录、历史外键与运营自定义定价，绝不物理删行
          execute(
            db,
            "UPDATE models SET status = 'inactive', updated_at = ? WHERE id = ?",
            syncedAt,
            m.id
          );
          m.status = 'inactive';
          deactivated.push(m.id);
        }
      }
    }

    // 3. 联动刷新内置防倒挂套餐与对应额度桶
    syncPackagesWithActiveModelsInternal(db, syncedAt);

    // 4. 更新渠道同步元信息与发现缓存
    if (updateChannelMeta) {
      const summaryText = buildSyncSummary({
        ok: true,
        httpStatus,
        latencyMs,
        discoveredCount: entries.length,
        filteredOutCount,
        added,
        reactivated,
        deactivated,
        unchanged,
      });
      updateChannelSyncColumns(db, chCols, channel.id, {
        discoveredModels: entries.length > 0 ? entries.map((e) => e.rawName) : undefined,
        syncedAt,
        summary: summaryText,
      });
    }
  });

  const summary = buildSyncSummary({
    ok: true,
    httpStatus,
    latencyMs,
    discoveredCount: entries.length,
    filteredOutCount,
    added,
    reactivated,
    deactivated,
    unchanged,
  });

  const hasDelta = added.length > 0 || reactivated.length > 0 || deactivated.length > 0;
  if (shouldRecordAudit && (trigger !== 'scheduler' || hasDelta)) {
    recordAuditLog(db, {
      actorType: trigger === 'scheduler' || trigger === 'startup' ? 'system' : 'user',
      action: 'channel.models_synced',
      resourceType: 'upstream_channel',
      resourceId: channel.id,
      status: 'success',
      metadata: {
        trigger,
        channelName: channel.name,
        discoveredCount: entries.length,
        filteredOutCount,
        added,
        reactivated,
        deactivated,
        unchanged,
        latencyMs,
      },
    });
  }

  return {
    channelId: channel.id,
    channelName: channel.name,
    ok: true,
    httpStatus,
    latencyMs,
    discoveredCount: entries.length,
    filteredOutCount,
    added,
    reactivated,
    deactivated,
    unchanged,
    summary,
    syncedAt,
  };
}

function buildSyncSummary(params: {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  discoveredCount: number;
  filteredOutCount: number;
  added: string[];
  reactivated: string[];
  deactivated: string[];
  unchanged: number;
  errorDetail?: string;
}): string {
  if (!params.ok) {
    const statusText = params.httpStatus !== null ? `HTTP ${params.httpStatus}，` : '';
    const detail = params.errorDetail ? `：${params.errorDetail}` : '';
    return `同步失败（${statusText}耗时 ${params.latencyMs}ms，已保留既有在售模型）${detail}`;
  }

  const filterNote = params.filteredOutCount > 0 ? `，过滤 ${params.filteredOutCount} 个无关模型` : '';
  if (params.discoveredCount === 0) {
    return `接口连通（HTTP ${params.httpStatus ?? 200}，耗时 ${params.latencyMs}ms${filterNote}），未匹配到可用模型，已保护既有在售模型不误下架`;
  }

  const hasChanges =
    params.added.length > 0 || params.reactivated.length > 0 || params.deactivated.length > 0;
  if (!hasChanges) {
    return `同步成功（发现 ${params.discoveredCount} 个模型，全部无变动${filterNote}，耗时 ${params.latencyMs}ms）`;
  }

  return `同步成功（发现 ${params.discoveredCount} 个模型，新增 ${params.added.length} 款 / 恢复 ${params.reactivated.length} 款 / 下架 ${params.deactivated.length} 款 / 保持 ${params.unchanged} 款${filterNote}，耗时 ${params.latencyMs}ms）`;
}

async function runSingleChannelSyncInner(
  db: DatabaseSync,
  config: AppConfig,
  channel: UpstreamChannelRow,
  options: SyncSingleChannelOptions
): Promise<ChannelSyncReport> {
  const trigger = options.trigger ?? 'manual';
  const startedMs = Date.now();
  const chCols = getTableColumns(db, 'upstream_channels');

  try {
    const fetchRes = await fetchUpstreamChannelModels(
      db,
      config,
      {
        channelId: channel.id,
        baseUrl: channel.base_url,
        channelType: channel.channel_type,
        protocol: channel.protocol,
        modelFilterInclude: channel.model_filter_include,
        modelFilterExclude: channel.model_filter_exclude,
        skipCacheUpdate: true,
      },
      options.transport
    );

    // 严格仅在 HTTP 200 时执行差量同步；任何非 200（如 502/500/401/超时）绝不误下架现有模型
    if (!fetchRes.ok || fetchRes.httpStatus !== 200) {
      const syncedAt = new Date().toISOString();
      const summary = buildSyncSummary({
        ok: false,
        httpStatus: fetchRes.httpStatus,
        latencyMs: fetchRes.latencyMs,
        discoveredCount: 0,
        filteredOutCount: fetchRes.filteredOutCount,
        added: [],
        reactivated: [],
        deactivated: [],
        unchanged: 0,
        errorDetail: fetchRes.sanitizedSummary,
      });

      try {
        updateChannelSyncColumns(db, chCols, channel.id, { syncedAt, summary });
      } catch {
        // ignore if channel was removed concurrently
      }

      recordAuditLog(db, {
        actorType: trigger === 'scheduler' || trigger === 'startup' ? 'system' : 'user',
        action: 'channel.models_synced',
        resourceType: 'upstream_channel',
        resourceId: channel.id,
        status: 'failure',
        metadata: {
          trigger,
          channelName: channel.name,
          httpStatus: fetchRes.httpStatus,
          latencyMs: fetchRes.latencyMs,
          summary,
        },
      });

      return {
        channelId: channel.id,
        channelName: channel.name,
        ok: false,
        httpStatus: fetchRes.httpStatus,
        latencyMs: fetchRes.latencyMs,
        discoveredCount: 0,
        filteredOutCount: fetchRes.filteredOutCount,
        added: [],
        reactivated: [],
        deactivated: [],
        unchanged: 0,
        summary,
        syncedAt,
      };
    }

    // 再次读取最新渠道行，避免异步 HTTP 期间渠道已被删除或停用
    const latestChannel = queryOne<UpstreamChannelRow>(
      db,
      'SELECT * FROM upstream_channels WHERE id = ?',
      channel.id
    );
    if (!latestChannel) {
      const syncedAt = new Date().toISOString();
      return {
        channelId: channel.id,
        channelName: channel.name,
        ok: false,
        httpStatus: fetchRes.httpStatus,
        latencyMs: fetchRes.latencyMs,
        discoveredCount: 0,
        filteredOutCount: fetchRes.filteredOutCount,
        added: [],
        reactivated: [],
        deactivated: [],
        unchanged: 0,
        summary: '同步已跳过：上游渠道在拉取期间已被删除',
        syncedAt,
      };
    }

    return syncChannelModelsFromList(db, latestChannel, fetchRes.models, {
      httpStatus: fetchRes.httpStatus,
      latencyMs: fetchRes.latencyMs,
      filteredOutCount: fetchRes.filteredOutCount,
      allowEmptyDeactivate: false,
      trigger,
      updateChannelMeta: true,
      recordAudit: true,
    });
  } catch (err) {
    const syncedAt = new Date().toISOString();
    const latencyMs = Date.now() - startedMs;
    const isSsrf = err instanceof AppError && err.code === 'SSRF_BLOCKED';
    const rawDetail = isSsrf ? err.message : describeNetworkError(err, channel.timeout_ms);
    const safeDetail = sanitizeSummaryText(rawDetail, []);
    const summary = buildSyncSummary({
      ok: false,
      httpStatus: null,
      latencyMs,
      discoveredCount: 0,
      filteredOutCount: 0,
      added: [],
      reactivated: [],
      deactivated: [],
      unchanged: 0,
      errorDetail: safeDetail,
    });

    try {
      updateChannelSyncColumns(db, chCols, channel.id, { syncedAt, summary });
    } catch {
      // non-fatal
    }

    recordAuditLog(db, {
      actorType: trigger === 'scheduler' || trigger === 'startup' ? 'system' : 'user',
      action: 'channel.models_synced',
      resourceType: 'upstream_channel',
      resourceId: channel.id,
      status: 'failure',
      metadata: {
        trigger,
        channelName: channel.name,
        latencyMs,
        ssrfBlocked: isSsrf,
        summary,
      },
    });

    return {
      channelId: channel.id,
      channelName: channel.name,
      ok: false,
      httpStatus: null,
      latencyMs,
      discoveredCount: 0,
      filteredOutCount: 0,
      added: [],
      reactivated: [],
      deactivated: [],
      unchanged: 0,
      summary,
      syncedAt,
    };
  }
}

/**
 * 拉取单条上游渠道 `/v1/models`（严格 SSRF 防护）并执行差量同步，内置单渠道防并发重入锁
 */
export async function syncSingleChannel(
  db: DatabaseSync,
  config: AppConfig,
  channelId: string,
  options: SyncSingleChannelOptions = {}
): Promise<ChannelSyncReport> {
  const channel = queryOne<UpstreamChannelRow>(
    db,
    'SELECT * FROM upstream_channels WHERE id = ?',
    channelId
  );
  if (!channel) {
    throw new AppError(404, 'CHANNEL_NOT_FOUND', '指定的上游渠道不存在');
  }

  const lockMap = getChannelLockMap(db);
  const existingPromise = lockMap.get(channelId);
  if (existingPromise) {
    return existingPromise;
  }

  const runPromise = runSingleChannelSyncInner(db, config, channel, options).finally(() => {
    lockMap.delete(channelId);
  });
  lockMap.set(channelId, runPromise);
  return runPromise;
}

/**
 * 并发同步所有已启用（且开启自动同步）的上游渠道，单条渠道失败绝不影响其他渠道
 */
export async function syncAllEnabledChannels(
  db: DatabaseSync,
  config: AppConfig,
  options: SyncAllChannelsOptions = {}
): Promise<SyncAllReport> {
  const chCols = getTableColumns(db, 'upstream_channels');
  const filterAutoSync = !options.includeManualChannels && chCols.has('auto_sync_enabled');
  const sql = filterAutoSync
    ? 'SELECT * FROM upstream_channels WHERE enabled = 1 AND auto_sync_enabled = 1 ORDER BY weight DESC, created_at ASC'
    : 'SELECT * FROM upstream_channels WHERE enabled = 1 ORDER BY weight DESC, created_at ASC';

  const channels = queryAll<UpstreamChannelRow>(db, sql);

  const reports = await Promise.all(
    channels.map(async (ch): Promise<ChannelSyncReport> => {
      try {
        return await syncSingleChannel(db, config, ch.id, {
          transport: options.transport,
          trigger: options.trigger ?? 'sync_all',
        });
      } catch (err) {
        const syncedAt = new Date().toISOString();
        const detail = sanitizeSummaryText(describeNetworkError(err), []);
        return {
          channelId: ch.id,
          channelName: ch.name,
          ok: false,
          httpStatus: null,
          latencyMs: 0,
          discoveredCount: 0,
          filteredOutCount: 0,
          added: [],
          reactivated: [],
          deactivated: [],
          unchanged: 0,
          summary: `同步异常（已跳过）：${detail}`,
          syncedAt,
        };
      }
    })
  );

  const syncedAt = new Date().toISOString();
  const successChannels = reports.filter((r) => r.ok).length;
  const added = Array.from(new Set(reports.flatMap((r) => r.added)));
  const reactivated = Array.from(new Set(reports.flatMap((r) => r.reactivated)));
  const deactivated = Array.from(new Set(reports.flatMap((r) => r.deactivated)));

  return {
    syncedAt,
    totalChannels: reports.length,
    successChannels,
    added,
    reactivated,
    deactivated,
    reports,
  };
}

/**
 * 上游渠道被停用或删除时立刻调用：
 * - 若模型存在可用备选渠道或其他声明该模型的已启用渠道，自动切换主渠道保持在线；
 * - 若为该渠道独享模型，则自动软下架（`status = 'inactive'`，保留历史外键与自定义定价）；
 * - 若传 `{ deleted: true }`，同时清理对已删渠道的 `channel_id` 与 `fallback_channel_id` 引用；
 * - 立刻刷新内置套餐与额度桶的适用模型集合。
 */
export function reconcileModelsForDisabledOrDeletedChannel(
  db: DatabaseSync,
  channelId: string,
  options: ReconcileChannelOptions = {}
): ReconcileChannelResult {
  const syncedAt = new Date().toISOString();
  const switched: Array<{ modelId: string; newChannelId: string }> = [];
  const deactivated: string[] = [];

  runInTransactionIfNeeded(db, () => {
    const channelRow = queryOne<{ id: string }>(
      db,
      'SELECT id FROM upstream_channels WHERE id = ?',
      channelId
    );
    const isDeleted = options.deleted === true || !channelRow;

    const boundActiveModels = queryAll<SyncModelRow>(
      db,
      "SELECT * FROM models WHERE channel_id = ? AND status = 'active' ORDER BY sort_order ASC, id ASC",
      channelId
    );

    const otherEnabledChannels = queryAll<UpstreamChannelRow>(
      db,
      'SELECT * FROM upstream_channels WHERE enabled = 1 AND id != ? ORDER BY weight DESC, created_at ASC',
      channelId
    );

    for (const m of boundActiveModels) {
      const alt = findMatchingAlternativeChannel(m, otherEnabledChannels, true);
      if (alt) {
        const nextFallback =
          m.fallback_channel_id === alt.channel.id || (isDeleted && m.fallback_channel_id === channelId)
            ? null
            : m.fallback_channel_id;
        execute(
          db,
          `UPDATE models
           SET channel_id = ?, provider_type = ?, upstream_model_id = ?, fallback_channel_id = ?, updated_at = ?
           WHERE id = ?`,
          alt.channel.id,
          mapChannelProtocolToModelProviderType(alt.channel.protocol),
          alt.matchedUpstreamModelId || m.upstream_model_id,
          nextFallback,
          syncedAt,
          m.id
        );
        switched.push({ modelId: m.id, newChannelId: alt.channel.id });
      } else {
        if (isDeleted) {
          execute(
            db,
            "UPDATE models SET status = 'inactive', channel_id = NULL, updated_at = ? WHERE id = ?",
            syncedAt,
            m.id
          );
        } else {
          execute(
            db,
            "UPDATE models SET status = 'inactive', updated_at = ? WHERE id = ?",
            syncedAt,
            m.id
          );
        }
        deactivated.push(m.id);
      }
    }

    if (isDeleted) {
      // 清理所有残留指向被删除渠道的外围引用（包括已停用模型）
      execute(db, 'UPDATE models SET channel_id = NULL, updated_at = ? WHERE channel_id = ?', syncedAt, channelId);
      execute(
        db,
        'UPDATE models SET fallback_channel_id = NULL, updated_at = ? WHERE fallback_channel_id = ?',
        syncedAt,
        channelId
      );
    }

    syncPackagesWithActiveModelsInternal(db, syncedAt);
  });

  if (switched.length > 0 || deactivated.length > 0) {
    recordAuditLog(db, {
      actorType: 'system',
      action: 'channel.models_reconciled',
      resourceType: 'upstream_channel',
      resourceId: channelId,
      status: 'success',
      metadata: {
        deleted: options.deleted === true,
        switched,
        deactivated,
      },
    });
  }

  return {
    channelId,
    switched,
    deactivated,
    syncedAt,
  };
}

/**
 * 后台轻量自动同步调度器：
 * - 测试环境（`NODE_ENV === 'test'`）默认跳过启动，避免后台定时器干扰测试与进程退出；
 * - 启动后默认延迟 3 秒执行一次静默首轮同步；
 * - 之后每 15 秒检查各已启用自动同步渠道是否距 `last_sync_at` 超过其 `sync_interval_sec`（默认 60 秒），到期即静默同步；
 * - 返回 `{ stop }` 句柄供优雅关闭清理。
 */
export function startModelAutoSyncScheduler(
  db: DatabaseSync,
  config: AppConfig,
  options: ModelAutoSyncSchedulerOptions = {}
): { stop: () => void } {
  const isTestEnv = config.nodeEnv === 'test' || process.env.NODE_ENV === 'test';
  if (isTestEnv && !options.forceStartInTest) {
    return { stop: () => {} };
  }

  const checkIntervalMs = Math.max(1_000, options.checkIntervalMs ?? 15_000);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 3_000);
  const runInitialSync = options.runInitialSync !== false;

  let stopped = false;
  let tickInFlight = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;

  if (runInitialSync) {
    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (stopped) return;
      void syncAllEnabledChannels(db, config, {
        transport: options.transport,
        trigger: 'startup',
      }).catch((err) => {
        options.onError?.(err);
      });
    }, initialDelayMs);
    startupTimer.unref?.();
  }

  intervalTimer = setInterval(() => {
    if (stopped || tickInFlight) return;
    tickInFlight = true;

    void (async () => {
      try {
        const chCols = getTableColumns(db, 'upstream_channels');
        const hasAutoSync = chCols.has('auto_sync_enabled');
        const hasInterval = chCols.has('sync_interval_sec');
        const hasLastSync = chCols.has('last_sync_at');

        const selectCols = [
          'id',
          hasInterval ? 'sync_interval_sec' : '60 AS sync_interval_sec',
          hasLastSync ? 'last_sync_at' : 'NULL AS last_sync_at',
        ].join(', ');
        const whereClause = hasAutoSync ? 'enabled = 1 AND auto_sync_enabled = 1' : 'enabled = 1';

        const channels = queryAll<{
          id: string;
          sync_interval_sec: number | null;
          last_sync_at: string | null;
        }>(db, `SELECT ${selectCols} FROM upstream_channels WHERE ${whereClause}`);

        const nowMs = Date.now();
        const dueChannelIds: string[] = [];
        for (const ch of channels) {
          const intervalSec = Math.min(3600, Math.max(30, Number(ch.sync_interval_sec) || 60));
          const lastSyncMs = ch.last_sync_at ? Date.parse(ch.last_sync_at) : Number.NaN;
          if (Number.isNaN(lastSyncMs) || nowMs - lastSyncMs >= intervalSec * 1000) {
            dueChannelIds.push(ch.id);
          }
        }

        if (dueChannelIds.length === 0 || stopped) return;

        await Promise.allSettled(
          dueChannelIds.map((chId) =>
            syncSingleChannel(db, config, chId, {
              transport: options.transport,
              trigger: 'scheduler',
            })
          )
        );
      } catch (err) {
        options.onError?.(err);
      } finally {
        tickInFlight = false;
      }
    })();
  }, checkIntervalMs);
  intervalTimer.unref?.();

  return {
    stop: () => {
      stopped = true;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (intervalTimer) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
    },
  };
}
