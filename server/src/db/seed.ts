import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { execute, queryAll, queryOne, runImmediateTransaction } from '../db/connection.js';
import { hashPassword, validatePasswordStrength } from '../security/crypto.js';
import { generateBuiltinImages, generateBuiltinVideo } from '../services/mediaGenerator.js';
import { filterModelsByChannelType } from '../services/upstreamAdapter.js';

function isoDaysAgo(daysAgo: number, hourOffset = 0): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000 + hourOffset * 3_600_000);
  return d.toISOString();
}

export function seedDatabase(db: DatabaseSync, config: AppConfig): void {
  const now = new Date().toISOString();

  runImmediateTransaction(db, () => {
    // 1. 预置 10 款最终在售真实模型目录（7 款 GPT 生图 + 3 款 Gemini Veo 3.1 视频；零聊天/无关模型；支持旧库无损迁移与渠道自动对接）
    interface SeedModelDef {
      id: string;
      legacy_id?: string;
      name: string;
      unit_type: 'image' | 'video';
      billing_unit: 'per_image' | 'per_second' | 'per_video';
      price_per_unit_cents: number;
      description: string;
      badge: string;
      avg_latency_sec: number;
      supported_resolutions: string[];
      default_resolution: string;
      supports_audio: number;
      pricing_matrix: Record<string, number | { audio: number; silent: number }>;
      quota_multipliers: Record<string, number>;
      upstream_model_id: string;
      api_aliases: string[];
      channel_group: 'gpt' | 'gemini_video';
      features: string[];
    }

    const models: SeedModelDef[] = [
      {
        id: 'gpt-image-2',
        legacy_id: 'prism-vision-xl',
        name: 'GPT Image 2',
        unit_type: 'image',
        billing_unit: 'per_image',
        price_per_unit_cents: 15,
        description: 'OpenAI 新一代高性价比商业文生图模型，语义遵循精准、中文文字渲染清晰，专为电商主图与社媒创意生产优化。',
        badge: '高性价比',
        avg_latency_sec: 4,
        supported_resolutions: ['1024x1024', '1536x1536', '2048x2048'],
        default_resolution: '1024x1024',
        supports_audio: 0,
        pricing_matrix: { '1024x1024': 15, '1536x1536': 22, '2048x2048': 30 },
        quota_multipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
        upstream_model_id: 'gpt-image-2',
        api_aliases: ['prism-vision-xl'],
        channel_group: 'gpt',
        features: ['GPT Image 2 原生引擎', '商用无水印授权', '精准中文提示词理解'],
      },
      {
        id: 'gpt-image-2.5',
        legacy_id: 'prism-studio-pro',
        name: 'GPT Image 2.5',
        unit_type: 'image',
        billing_unit: 'per_image',
        price_per_unit_cents: 28,
        description: '商业广告摄影与影棚布光主力生图引擎，呈现细腻皮肤质感、金属反光与精准构图，适配电商海报与品牌视觉。',
        badge: '商业主力',
        avg_latency_sec: 5,
        supported_resolutions: ['1024x1024', '1536x1536', '2048x2048'],
        default_resolution: '1024x1024',
        supports_audio: 0,
        pricing_matrix: { '1024x1024': 28, '1536x1536': 42, '2048x2048': 56 },
        quota_multipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
        upstream_model_id: 'gpt-image-2.5',
        api_aliases: ['prism-studio-pro'],
        channel_group: 'gpt',
        features: ['商业影棚级布光质感', '电商商品一致性', '人像细节零畸变'],
      },
      {
        id: 'gpt-image-2.5-flare',
        name: 'GPT Image 2.5 Flare',
        unit_type: 'image',
        billing_unit: 'per_image',
        price_per_unit_cents: 30,
        description: 'GPT Image 2.5 耀光高动态风格引擎，强化玻璃折射、霓虹辉光与戏剧化商业视觉张力，适合新品发布与潮玩广告。',
        badge: '耀光质感',
        avg_latency_sec: 5,
        supported_resolutions: ['1024x1024', '1536x1536', '2048x2048'],
        default_resolution: '1024x1024',
        supports_audio: 0,
        pricing_matrix: { '1024x1024': 30, '1536x1536': 45, '2048x2048': 60 },
        quota_multipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
        upstream_model_id: 'gpt-image-2.5-flare',
        api_aliases: [],
        channel_group: 'gpt',
        features: ['高动态耀光光效', '商业发布会主视觉', '细节通透色彩饱满'],
      },
      {
        id: 'gpt-image-2.5-sunburst',
        name: 'GPT Image 2.5 Sunburst',
        unit_type: 'image',
        billing_unit: 'per_image',
        price_per_unit_cents: 30,
        description: 'GPT Image 2.5 暖阳自然光专精版本，擅长黄金时刻逆光、生活美学家居与高端消费品氛围大片。',
        badge: '暖阳大片',
        avg_latency_sec: 5,
        supported_resolutions: ['1024x1024', '1536x1536', '2048x2048'],
        default_resolution: '1024x1024',
        supports_audio: 0,
        pricing_matrix: { '1024x1024': 30, '1536x1536': 45, '2048x2048': 60 },
        quota_multipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
        upstream_model_id: 'gpt-image-2.5-sunburst',
        api_aliases: [],
        channel_group: 'gpt',
        features: ['自然暖阳逆光美学', '高端家居与人像氛围', '温润胶片色彩层次'],
      },
      {
        id: 'gpt-image-2.6',
        legacy_id: 'prism-arch-4k',
        name: 'GPT Image 2.6',
        unit_type: 'image',
        billing_unit: 'per_image',
        price_per_unit_cents: 48,
        description: '旗舰级超清商业图像模型，面向建筑空间表现、工业外观设计与出版印刷，提供极致锐利材质纹理与 4K 交付标准。',
        badge: '旗舰 4K',
        avg_latency_sec: 7,
        supported_resolutions: ['1024x1024', '1536x1536', '2048x2048'],
        default_resolution: '1536x1536',
        supports_audio: 0,
        pricing_matrix: { '1024x1024': 48, '1536x1536': 72, '2048x2048': 96 },
        quota_multipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
        upstream_model_id: 'gpt-image-2.6',
        api_aliases: ['prism-arch-4k'],
        channel_group: 'gpt',
        features: ['旗舰超清工业细节', '建筑透视严格对齐', '4K 商业出版标准'],
      },
      {
        id: 'gpt-image-2.6-flare',
        name: 'GPT Image 2.6 Flare',
        unit_type: 'image',
        billing_unit: 'per_image',
        price_per_unit_cents: 50,
        description: '旗舰 2.6 耀光艺术高定版，兼具 4K 工业级微距清晰度与华丽镜面高光，专为奢侈品、数码旗舰与视觉概念海报定制。',
        badge: '旗舰耀光',
        avg_latency_sec: 7,
        supported_resolutions: ['1024x1024', '1536x1536', '2048x2048'],
        default_resolution: '1536x1536',
        supports_audio: 0,
        pricing_matrix: { '1024x1024': 50, '1536x1536': 75, '2048x2048': 100 },
        quota_multipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
        upstream_model_id: 'gpt-image-2.6-flare',
        api_aliases: [],
        channel_group: 'gpt',
        features: ['4K 旗舰微距清晰度', '奢侈品镜面高光演绎', '复杂材质零伪影'],
      },
      {
        id: 'gpt-image-2.6-sunburst',
        name: 'GPT Image 2.6 Sunburst',
        unit_type: 'image',
        billing_unit: 'per_image',
        price_per_unit_cents: 50,
        description: '旗舰 2.6 暖阳电影光影版，以极高解析力还原自然日光漫反射与空间纵深感，适合建筑外立面与高端杂志大片。',
        badge: '旗舰暖阳',
        avg_latency_sec: 7,
        supported_resolutions: ['1024x1024', '1536x1536', '2048x2048'],
        default_resolution: '1536x1536',
        supports_audio: 0,
        pricing_matrix: { '1024x1024': 50, '1536x1536': 75, '2048x2048': 100 },
        quota_multipliers: { '1024x1024': 1, '1536x1536': 1.5, '2048x2048': 2 },
        upstream_model_id: 'gpt-image-2.6-sunburst',
        api_aliases: [],
        channel_group: 'gpt',
        features: ['4K 电影级自然日光', '建筑空间纵深还原', '高端时尚杂志标准'],
      },
      {
        id: 'veo-3.1-lite',
        legacy_id: 'prism-motion-turbo',
        name: 'Veo 3.1 Lite',
        unit_type: 'video',
        billing_unit: 'per_video',
        price_per_unit_cents: 10,
        description: 'Google Veo 3.1 Lite 极速商业视频引擎，对齐 Google Flow 官方同价 10 积分/条按条结算（2~8 秒统一计价），适合短视频矩阵与创意试拍。',
        badge: 'Veo 3.1 Lite',
        avg_latency_sec: 12,
        supported_resolutions: ['720p', '1080p'],
        default_resolution: '720p',
        supports_audio: 1,
        pricing_matrix: {
          '720p': { audio: 10, silent: 10 },
          '1080p': { audio: 10, silent: 10 },
        },
        quota_multipliers: { '720p': 1, '1080p': 1.5 },
        upstream_model_id: 'Veo 3.1 - Lite',
        api_aliases: ['prism-motion-turbo', 'Veo 3.1 - Lite'],
        channel_group: 'gemini_video',
        features: ['Google Flow 官方同价 10 积分/条', '支持 720p/1080p 原生音频输出', '下单冻结，失败全额退回'],
      },
      {
        id: 'veo-3.1-fast',
        legacy_id: 'prism-cinema-v2',
        name: 'Veo 3.1 Fast',
        unit_type: 'video',
        billing_unit: 'per_video',
        price_per_unit_cents: 20,
        description: 'Google Veo 3.1 Fast 商业主力视频大模型，对齐 Google Flow 官方同价 20 积分/条按条结算，兼顾物理流体光影、原生环境音轨与 4K 超清输出。',
        badge: 'Veo 3.1 Fast',
        avg_latency_sec: 25,
        supported_resolutions: ['720p', '1080p', '4K'],
        default_resolution: '1080p',
        supports_audio: 1,
        pricing_matrix: {
          '720p': { audio: 20, silent: 20 },
          '1080p': { audio: 20, silent: 20 },
          '4K': { audio: 20, silent: 20 },
        },
        quota_multipliers: { '720p': 1, '1080p': 1.25, '4K': 3 },
        upstream_model_id: 'Veo 3.1 - Fast',
        api_aliases: ['prism-cinema-v2', 'Veo 3.1 - Fast'],
        channel_group: 'gemini_video',
        features: ['Google Flow 官方同价 20 积分/条', '物理光影与原生环境音效', '支持 720p/1080p/4K 超清输出'],
      },
      {
        id: 'veo-3.1-quality',
        legacy_id: 'prism-director-4k',
        name: 'Veo 3.1 Quality',
        unit_type: 'video',
        billing_unit: 'per_video',
        price_per_unit_cents: 100,
        description: 'Google Veo 3.1 Quality 旗舰广电母带级视频引擎，对齐 Google Flow 官方同价 100 积分/条按条结算，支持 720p/1080p/4K 高动态范围叙事与立体声场。',
        badge: 'Veo 3.1 Quality',
        avg_latency_sec: 45,
        supported_resolutions: ['720p', '1080p', '4K'],
        default_resolution: '1080p',
        supports_audio: 1,
        pricing_matrix: {
          '720p': { audio: 100, silent: 100 },
          '1080p': { audio: 100, silent: 100 },
          '4K': { audio: 100, silent: 100 },
        },
        quota_multipliers: { '720p': 1, '1080p': 1.1, '4K': 1.5 },
        upstream_model_id: 'Veo 3.1 - Quality',
        api_aliases: ['prism-director-4k', 'Veo 3.1 - Quality'],
        channel_group: 'gemini_video',
        features: ['Google Flow 官方同价 100 积分/条', '广电母带级 4K 影视叙事', '精细镜头调度与原生立体声'],
      },
    ];

    const LEGACY_TO_NEW_MODEL_ID: Record<string, string> = {
      'prism-vision-xl': 'gpt-image-2',
      'prism-studio-pro': 'gpt-image-2.5',
      'prism-arch-4k': 'gpt-image-2.6',
      'prism-motion-turbo': 'veo-3.1-lite',
      'prism-cinema-v2': 'veo-3.1-fast',
      'prism-director-4k': 'veo-3.1-quality',
      'nano-banana-2-lite': 'gpt-image-2',
      'nano-banana-2.1': 'gpt-image-2.5',
      'nano-banana-pro': 'gpt-image-2.6',
    };

    interface ExistingLegacyModelRow {
      id: string;
      status: string;
      provider_type: string;
      upstream_url: string | null;
      upstream_model: string | null;
      upstream_api_key_enc: string | null;
      channel_id: string | null;
      upstream_model_id: string | null;
      fallback_channel_id: string | null;
      sales_count: number;
    }

    const legacyRowsByNewId = new Map<string, ExistingLegacyModelRow>();
    const foundLegacyIds: string[] = [];
    for (const [legacyId, newId] of Object.entries(LEGACY_TO_NEW_MODEL_ID)) {
      const legacyRow = queryOne<ExistingLegacyModelRow>(
        db,
        `SELECT id, status, provider_type, upstream_url, upstream_model, upstream_api_key_enc,
                channel_id, upstream_model_id, fallback_channel_id, sales_count
         FROM models WHERE id = ?`,
        legacyId
      );
      if (legacyRow) {
        if (!legacyRowsByNewId.has(newId) || legacyId.startsWith('prism-')) {
          legacyRowsByNewId.set(newId, legacyRow);
        }
        foundLegacyIds.push(legacyId);
      }
    }

    // 步骤 1：幂等写入 10 款真实对外模型（若存在旧 prism-* 行，先完整继承其已绑定的上游渠道、密钥、状态与销量）
    for (let idx = 0; idx < models.length; idx++) {
      const m = models[idx];
      const sortOrder = (idx + 1) * 10;
      const pricingMatrixStr = JSON.stringify(m.pricing_matrix);
      const quotaMultipliersStr = JSON.stringify(m.quota_multipliers);
      const apiAliasesStr = JSON.stringify(m.api_aliases);
      const existingModel = queryOne<{
        id: string;
        pricing_matrix_json: string;
        api_aliases_json: string;
        billing_unit?: string;
        price_locked?: number;
      }>(
        db,
        'SELECT id, pricing_matrix_json, api_aliases_json, billing_unit, price_locked FROM models WHERE id = ?',
        m.id
      );

      if (!existingModel) {
        const legacy = legacyRowsByNewId.get(m.id);
        const inheritedChannelId = legacy?.channel_id ?? null;
        const inheritedFallbackId = legacy?.fallback_channel_id ?? null;
        const inheritedProviderType = legacy?.provider_type ?? 'builtin';
        const inheritedUpstreamUrl = legacy?.upstream_url ?? null;
        const inheritedUpstreamModel = legacy?.upstream_model ?? null;
        const inheritedKeyEnc = legacy?.upstream_api_key_enc ?? null;
        const inheritedStatus = legacy?.status ?? 'active';
        const inheritedSales = legacy?.sales_count ?? 0;
        const inheritedUpstreamModelId =
          legacy?.upstream_model_id &&
          legacy.upstream_model_id.trim().length > 0 &&
          !legacy.upstream_model_id.startsWith('prism-') &&
          !/nano\s+banana/i.test(legacy.upstream_model_id)
            ? legacy.upstream_model_id.trim()
            : m.upstream_model_id;

        execute(
          db,
          `INSERT INTO models (
            id, name, unit_type, billing_unit, price_per_unit_cents, description, badge, avg_latency_sec,
            supported_resolutions_json, default_resolution, pricing_matrix_json, supports_audio,
            quota_multipliers_json, api_aliases_json, features_json, status,
            provider_type, upstream_url, upstream_model, upstream_api_key_enc,
            channel_id, upstream_model_id, fallback_channel_id, sales_count, sort_order,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          m.id,
          m.name,
          m.unit_type,
          m.billing_unit,
          m.price_per_unit_cents,
          m.description,
          m.badge,
          m.avg_latency_sec,
          JSON.stringify(m.supported_resolutions),
          m.default_resolution,
          pricingMatrixStr,
          m.supports_audio,
          quotaMultipliersStr,
          apiAliasesStr,
          JSON.stringify(m.features),
          inheritedStatus,
          inheritedProviderType,
          inheritedUpstreamUrl,
          inheritedUpstreamModel,
          inheritedKeyEnc,
          inheritedChannelId,
          inheritedUpstreamModelId,
          inheritedFallbackId,
          inheritedSales,
          sortOrder,
          now,
          now
        );
      } else {
        const needsAliases =
          (!existingModel.api_aliases_json || existingModel.api_aliases_json.trim() === '[]') &&
          m.api_aliases.length > 0;
        const needsBillingUnitUpgrade = !existingModel.billing_unit || existingModel.billing_unit.trim() === '';
        const priceLocked = Number(existingModel.price_locked ?? 0) === 1;

        if (needsBillingUnitUpgrade && m.unit_type === 'video' && !priceLocked) {
          execute(
            db,
            `UPDATE models
             SET billing_unit = ?, price_per_unit_cents = ?, pricing_matrix_json = ?,
                 supported_resolutions_json = ?, default_resolution = ?, quota_multipliers_json = ?,
                 description = ?, features_json = ?, api_aliases_json = ?, updated_at = ?
             WHERE id = ?`,
            m.billing_unit,
            m.price_per_unit_cents,
            pricingMatrixStr,
            JSON.stringify(m.supported_resolutions),
            m.default_resolution,
            quotaMultipliersStr,
            m.description,
            JSON.stringify(m.features),
            needsAliases ? apiAliasesStr : existingModel.api_aliases_json,
            now,
            m.id
          );
        } else if (needsBillingUnitUpgrade || needsAliases) {
          execute(
            db,
            'UPDATE models SET billing_unit = ?, api_aliases_json = ?, updated_at = ? WHERE id = ?',
            needsBillingUnitUpgrade ? m.billing_unit : (existingModel.billing_unit ?? m.billing_unit),
            needsAliases ? apiAliasesStr : existingModel.api_aliases_json,
            now,
            m.id
          );
        }
      }
    }

    // 步骤 2：无损迁移旧 jobs.model_id、org_quota_buckets.allowed_models_json 后安全清理旧占位模型行（全程满足外键约束）
    if (foundLegacyIds.length > 0) {
      const modelNameById = new Map(models.map((m) => [m.id, m.name]));
      for (const [legacyId, newId] of Object.entries(LEGACY_TO_NEW_MODEL_ID)) {
        if (!foundLegacyIds.includes(legacyId)) continue;
        execute(
          db,
          'UPDATE jobs SET model_id = ?, model_name = ? WHERE model_id = ?',
          newId,
          modelNameById.get(newId) || newId,
          legacyId
        );
      }

      const existingBuckets = queryAll<{ id: string; bucket_key: string; allowed_models_json: string }>(
        db,
        'SELECT id, bucket_key, allowed_models_json FROM org_quota_buckets'
      );
      for (const bkt of existingBuckets) {
        try {
          const parsed = JSON.parse(bkt.allowed_models_json) as unknown;
          if (!Array.isArray(parsed)) continue;
          let changed = false;
          const mapped: string[] = [];
          for (const rawId of parsed) {
            if (typeof rawId !== 'string') continue;
            const replacement = LEGACY_TO_NEW_MODEL_ID[rawId];
            if (replacement) {
              changed = true;
              mapped.push(replacement);
            } else {
              mapped.push(rawId);
            }
          }
          if (changed) {
            if (bkt.bucket_key === 'image_pro' && mapped.includes('gpt-image-2.5')) {
              for (const extra of ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']) {
                if (!mapped.includes(extra)) mapped.push(extra);
              }
            } else if (bkt.bucket_key === 'image_all' && mapped.includes('gpt-image-2.6')) {
              for (const extra of [
                'gpt-image-2.5-flare',
                'gpt-image-2.5-sunburst',
                'gpt-image-2.6-flare',
                'gpt-image-2.6-sunburst',
              ]) {
                if (!mapped.includes(extra)) mapped.push(extra);
              }
            }
            execute(
              db,
              'UPDATE org_quota_buckets SET allowed_models_json = ?, updated_at = ? WHERE id = ?',
              JSON.stringify(Array.from(new Set(mapped))),
              now,
              bkt.id
            );
          }
        } catch {
          // ignore malformed json
        }
      }

      for (const legacyId of foundLegacyIds) {
        execute(db, 'DELETE FROM models WHERE id = ?', legacyId);
      }
    }

    // 步骤 2.1：幂等一次性升级既有库中尚未写入 billing_unit 的非预置模型（如历史同步的 Omni / MiniMax 视频模型），已锁价模型绝不覆盖单价
    const unmigratedModels = queryAll<{
      id: string;
      name: string;
      unit_type: 'image' | 'video';
      price_locked: number;
    }>(db, "SELECT id, name, unit_type, price_locked FROM models WHERE billing_unit = ''");
    for (const row of unmigratedModels) {
      const locked = Number(row.price_locked ?? 0) === 1;
      if (row.unit_type === 'image') {
        execute(db, "UPDATE models SET billing_unit = 'per_image', updated_at = ? WHERE id = ?", now, row.id);
      } else if (!locked && /omni/i.test(row.id)) {
        execute(
          db,
          `UPDATE models
           SET billing_unit = 'per_second', price_per_unit_cents = 3,
               supported_resolutions_json = ?, default_resolution = '720p',
               pricing_matrix_json = ?, quota_multipliers_json = ?,
               description = ?, features_json = ?, updated_at = ?
           WHERE id = ?`,
          JSON.stringify(['360p', '720p']),
          JSON.stringify({ '360p': { audio: 1, silent: 1 }, '720p': { audio: 3, silent: 3 } }),
          JSON.stringify({ '360p': 0.34, '720p': 1 }),
          `${row.name} 多模态原生视频生成引擎，支持 360p（1 积分/秒）与 720p（3 积分/秒）按秒结算，对齐 Google Flow 官方标准。`,
          JSON.stringify([
            'Google Flow 官方同价（360p 1 积分/秒 · 720p 3 积分/秒）',
            '支持 360p/720p 快速出片',
            '秒级冻结按实结算',
          ]),
          now,
          row.id
        );
      } else if (!locked && (/minimax/i.test(row.id) || /(?:^|[-_])h3(?:$|[-_])/i.test(row.id))) {
        execute(
          db,
          `UPDATE models
           SET billing_unit = 'per_second', price_per_unit_cents = 8,
               supported_resolutions_json = ?, default_resolution = '720p',
               pricing_matrix_json = ?, quota_multipliers_json = ?,
               description = ?, features_json = ?, updated_at = ?
           WHERE id = ?`,
          JSON.stringify(['720p', '1080p']),
          JSON.stringify({ '720p': { audio: 8, silent: 8 }, '1080p': { audio: 13, silent: 13 } }),
          JSON.stringify({ '720p': 1, '1080p': 1.5 }),
          `${row.name} 商业视频生成引擎，支持 720p（8 积分/秒）与 1080p（13 积分/秒）按秒透明结算。`,
          JSON.stringify(['MiniMax H3 视频引擎', '720p 8 积分/秒 · 1080p 13 积分/秒', '秒级冻结按实结算']),
          now,
          row.id
        );
      } else {
        execute(db, "UPDATE models SET billing_unit = 'per_second', updated_at = ? WHERE id = ?", now, row.id);
      }
    }

    // 步骤 3：清洗线上上游渠道的 discovered_models_json（按 channel_type 剔除非生图/非视频对话模型），并智能绑定 10 款模型
    const activeChannels = queryAll<{
      id: string;
      name: string;
      channel_type: 'image' | 'video' | 'both';
      base_url: string;
      discovered_models_json: string;
      model_filter_include: string;
      model_filter_exclude: string;
    }>(
      db,
      'SELECT id, name, channel_type, base_url, discovered_models_json, model_filter_include, model_filter_exclude FROM upstream_channels WHERE enabled = 1 ORDER BY weight DESC, created_at ASC'
    );

    for (const ch of activeChannels) {
      try {
        const rawList = JSON.parse(ch.discovered_models_json || '[]') as unknown;
        if (Array.isArray(rawList) && rawList.length > 0) {
          const rawStrings = rawList.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
          const filtered = filterModelsByChannelType(rawStrings, ch.channel_type, {
            includePatterns: ch.model_filter_include,
            excludePatterns: ch.model_filter_exclude,
          });
          if (filtered.length !== rawStrings.length) {
            execute(
              db,
              'UPDATE upstream_channels SET discovered_models_json = ?, updated_at = ? WHERE id = ?',
              JSON.stringify(filtered),
              now,
              ch.id
            );
          }
        }
      } catch {
        // ignore malformed discovered_models_json
      }
    }

    const gptChannel = activeChannels.find((ch) => {
      const lowerName = ch.name.toLowerCase();
      const lowerDisc = (ch.discovered_models_json || '').toLowerCase();
      return (
        (ch.channel_type === 'image' || ch.channel_type === 'both') &&
        (lowerDisc.includes('gpt-image-2') || lowerName === 'gpt')
      );
    });

    const geminiVideoChannel = activeChannels.find((ch) => {
      const lowerName = ch.name.toLowerCase();
      const lowerDisc = (ch.discovered_models_json || '').toLowerCase();
      return (
        (ch.channel_type === 'video' || ch.channel_type === 'both') &&
        (lowerDisc.includes('veo 3.1') || lowerName.includes('gemini-video'))
      );
    });

    // 确保 Gemini-Video 渠道保持纯视频类型（严禁错误改成 both）
    if (geminiVideoChannel && geminiVideoChannel.name.toLowerCase().includes('gemini-video') && geminiVideoChannel.channel_type !== 'video') {
      execute(
        db,
        "UPDATE upstream_channels SET channel_type = 'video', updated_at = ? WHERE id = ?",
        now,
        geminiVideoChannel.id
      );
    }

    for (const m of models) {
      const targetChannel = m.channel_group === 'gpt' ? gptChannel : geminiVideoChannel;
      if (!targetChannel) continue;

      const cur = queryOne<{ channel_id: string | null; upstream_model_id: string | null }>(
        db,
        'SELECT channel_id, upstream_model_id FROM models WHERE id = ?',
        m.id
      );
      if (!cur) continue;

      // 若本次由旧 prism-* 迁移，或模型尚未绑定渠道，或绑定的渠道并非目标类型渠道且未填 upstream_model_id，则精准绑定至对应规范渠道
      const migratedFromLegacy = foundLegacyIds.length > 0 && Boolean(m.legacy_id && foundLegacyIds.includes(m.legacy_id));
      const shouldRebind = !cur.channel_id || (migratedFromLegacy && cur.channel_id !== targetChannel.id);

      if (shouldRebind) {
        execute(
          db,
          `UPDATE models
           SET channel_id = ?, provider_type = 'openai_compatible',
               upstream_model_id = ?,
               updated_at = ?
           WHERE id = ?`,
          targetChannel.id,
          m.upstream_model_id,
          now,
          m.id
        );
      } else if (!cur.upstream_model_id || cur.upstream_model_id.trim() === '') {
        execute(
          db,
          'UPDATE models SET upstream_model_id = ?, updated_at = ? WHERE id = ?',
          m.upstream_model_id,
          now,
          m.id
        );
      }
    }

    // 1.5 预置 9 款防倒挂分档商业套餐商品（精确绑定最终 10 款真实模型：7 款 GPT 生图 + 3 款 Veo 3.1 视频；全站去价格全面切换为积分与额度文案）
    const storeProducts = [
      {
        id: 'prod_img_100',
        sku: 'PF-IMG-100',
        name: 'GPT Image 2 入门生图包 · 100 张',
        subtitle: '仅限 GPT Image 2，兑换码即时入账 100 张额度',
        product_type: 'image_pack',
        price_cents: 1200,
        original_price_cents: 1500,
        grant_balance_cents: 0,
        grant_image_units: 100,
        grant_video_seconds: 0,
        allowed_models: ['gpt-image-2'],
        quota_bucket: 'image_lite',
        badge: '入门特惠',
        features: ['含 100 张 GPT Image 2 标准生图额度', '支持 1536/2048 高清按倍率折算', 'Flow 工作室与开放 API 双端抵扣'],
        sort_order: 10,
      },
      {
        id: 'prod_img_1000',
        sku: 'PF-IMG-1000',
        name: 'GPT Image 2.5 商业生图包 · 500 张',
        subtitle: '适用 GPT Image 2 / 2.5 / 2.5 Flare / 2.5 Sunburst，兑换码即时入账',
        product_type: 'image_pack',
        price_cents: 11800,
        original_price_cents: 14000,
        grant_balance_cents: 0,
        grant_image_units: 500,
        grant_video_seconds: 0,
        allowed_models: ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'],
        quota_bucket: 'image_pro',
        badge: '热门推荐',
        features: ['含 500 张商业主力生图标准额度', '覆盖 GPT Image 2 及 2.5 全系 3 款版本', 'Flow 工作室与开放 API 通用抵扣'],
        sort_order: 20,
      },
      {
        id: 'prod_img_5000',
        sku: 'PF-IMG-5000',
        name: 'GPT Image 2.6 全系旗舰生图包 · 1,000 张',
        subtitle: '全系 7 款 GPT Image 生图模型通用（含 2.6 / Flare / Sunburst）',
        product_type: 'image_pack',
        price_cents: 39800,
        original_price_cents: 48000,
        grant_balance_cents: 0,
        grant_image_units: 1000,
        grant_video_seconds: 0,
        allowed_models: [
          'gpt-image-2',
          'gpt-image-2.5',
          'gpt-image-2.5-flare',
          'gpt-image-2.5-sunburst',
          'gpt-image-2.6',
          'gpt-image-2.6-flare',
          'gpt-image-2.6-sunburst',
        ],
        quota_bucket: 'image_all',
        badge: '人气精选',
        features: ['含 1,000 张全系生图标准额度', '解锁 GPT Image 2.6 全系 4K 旗舰画质', '支持合作商城购买兑换码即时核销入账'],
        sort_order: 30,
      },
      {
        id: 'prod_vid_60',
        sku: 'PF-VID-60',
        name: 'Veo 3.1 Lite 视频包 · 60 秒',
        subtitle: '仅限 Veo 3.1 Lite，兑换码即时入账 60 秒额度',
        product_type: 'video_pack',
        price_cents: 3200,
        original_price_cents: 3600,
        grant_balance_cents: 0,
        grant_image_units: 0,
        grant_video_seconds: 60,
        allowed_models: ['veo-3.1-lite'],
        quota_bucket: 'video_lite',
        badge: '尝鲜优选',
        features: ['含 60 秒 Veo 3.1 Lite 720p 基准时长', '1080p 按 1.5x 精准折算，失败全额退回', '专为短视频矩阵与创意试拍打造'],
        sort_order: 40,
      },
      {
        id: 'prod_vid_300',
        sku: 'PF-VID-300',
        name: 'Veo 3.1 Fast 商业视频包 · 120 秒',
        subtitle: '适用 Veo 3.1 Lite / Veo 3.1 Fast，兑换码即时入账',
        product_type: 'video_pack',
        price_cents: 12800,
        original_price_cents: 14400,
        grant_balance_cents: 0,
        grant_image_units: 0,
        grant_video_seconds: 120,
        allowed_models: ['veo-3.1-lite', 'veo-3.1-fast'],
        quota_bucket: 'video_fast',
        badge: '热门推荐',
        features: ['含 120 秒 Veo 3.1 Fast 商业视频时长', '覆盖 Veo 3.1 Lite 与 Fast（支持 4K）', '按实际出片秒数结算，多冻结自动退差'],
        sort_order: 50,
      },
      {
        id: 'prod_vid_1200',
        sku: 'PF-VID-1200',
        name: 'Veo 3.1 Quality 旗舰视频包 · 60 秒',
        subtitle: '全系 3 款 Veo 3.1 视频模型通用（含 Quality 4K）',
        product_type: 'video_pack',
        price_cents: 24000,
        original_price_cents: 27000,
        grant_balance_cents: 0,
        grant_image_units: 0,
        grant_video_seconds: 60,
        allowed_models: ['veo-3.1-lite', 'veo-3.1-fast', 'veo-3.1-quality'],
        quota_bucket: 'video_all',
        badge: '旗舰母带',
        features: ['含 60 秒 Veo 3.1 Quality 广电母带级时长', '全系 3 款 Veo 3.1 视频模型通用', '支持多 API Key 共享与 Webhook 回调'],
        sort_order: 60,
      },
      {
        id: 'prod_bal_100',
        sku: 'PF-BAL-100',
        name: '启航通用积分包 · 10,000 积分',
        subtitle: '含 10,000 通用积分，全站生图与视频模型按量通用',
        product_type: 'balance_pack',
        price_cents: 10000,
        original_price_cents: 10000,
        grant_balance_cents: 10000,
        grant_image_units: 0,
        grant_video_seconds: 0,
        allowed_models: ['*'],
        quota_bucket: 'balance_all',
        badge: '灵活通用',
        features: ['含 10,000 全站通用积分', '全站 7 款 GPT 生图 + 3 款 Veo 3.1 视频模型通用', '永久有效，兑换码核销即时入账'],
        sort_order: 70,
      },
      {
        id: 'prod_bal_500',
        sku: 'PF-BAL-500',
        name: '成长通用积分包 · 54,000 积分',
        subtitle: '含 50,000 基础积分 + 赠 4,000 积分，全站模型按量通用',
        product_type: 'balance_pack',
        price_cents: 50000,
        original_price_cents: 54000,
        grant_balance_cents: 54000,
        grant_image_units: 0,
        grant_video_seconds: 0,
        allowed_models: ['*'],
        quota_bucket: 'balance_all',
        badge: '热门推荐',
        features: ['含 50,000 基础积分 + 赠 4,000 积分', '支持多 Key 分权与月积分上限治理', '完整积分收支流水支持一键 CSV 导出'],
        sort_order: 80,
      },
      {
        id: 'prod_bal_2000',
        sku: 'PF-BAL-2000',
        name: '旗舰通用积分包 · 220,000 积分',
        subtitle: '含 200,000 基础积分 + 赠 20,000 积分，全站模型按量通用',
        product_type: 'balance_pack',
        price_cents: 200000,
        original_price_cents: 220000,
        grant_balance_cents: 220000,
        grant_image_units: 0,
        grant_video_seconds: 0,
        allowed_models: ['*'],
        quota_bucket: 'balance_all',
        badge: '赠 10%',
        features: ['含 200,000 基础积分 + 赠 20,000 积分', '支持合作商城购买兑换码即时核销入账', '高并发稳定调度与多 Key 灵活分配'],
        sort_order: 90,
      },
    ];

    // 线上旧库幂等一次性升级预置商品至 V4 真实 10 模型绑定（完整保留既有 sales_count 与 enabled，二次重启绝不覆盖站长改价）
    const legacyMarker = queryOne<{ quota_bucket: string; allowed_models_json: string }>(
      db,
      "SELECT quota_bucket, allowed_models_json FROM store_products WHERE id = 'prod_img_100'"
    );
    const shouldUpgradeLegacyProducts = Boolean(
      legacyMarker &&
        (legacyMarker.quota_bucket === 'balance_all' ||
          (legacyMarker.allowed_models_json || '').includes('prism-vision-xl') ||
          (legacyMarker.allowed_models_json || '').includes('nano-banana'))
    );

    for (const sp of storeProducts) {
      if (shouldUpgradeLegacyProducts) {
        execute(
          db,
          `UPDATE store_products
           SET name = ?, subtitle = ?, product_type = ?, price_cents = ?, original_price_cents = ?,
               grant_balance_cents = ?, grant_image_units = ?, grant_video_seconds = ?,
               allowed_models_json = ?, quota_bucket = ?, badge = ?, features_json = ?,
               sort_order = ?, updated_at = ?
           WHERE id = ?`,
          sp.name,
          sp.subtitle,
          sp.product_type,
          sp.price_cents,
          sp.original_price_cents,
          sp.grant_balance_cents,
          sp.grant_image_units,
          sp.grant_video_seconds,
          JSON.stringify(sp.allowed_models),
          sp.quota_bucket,
          sp.badge,
          JSON.stringify(sp.features),
          sp.sort_order,
          now,
          sp.id
        );
      }

      execute(
        db,
        `INSERT OR IGNORE INTO store_products (
          id, sku, name, subtitle, product_type, price_cents, original_price_cents,
          grant_balance_cents, grant_image_units, grant_video_seconds,
          allowed_models_json, quota_bucket,
          badge, features_json, sales_count, sort_order, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?)`,
        sp.id,
        sp.sku,
        sp.name,
        sp.subtitle,
        sp.product_type,
        sp.price_cents,
        sp.original_price_cents,
        sp.grant_balance_cents,
        sp.grant_image_units,
        sp.grant_video_seconds,
        JSON.stringify(sp.allowed_models),
        sp.quota_bucket,
        sp.badge,
        JSON.stringify(sp.features),
        sp.sort_order,
        now,
        now
      );
    }

    // 1.5.1 幂等清理既有线上库中 store_products 遗留的价格/余额/旧词文案（¥/元/折合/实付/到账/余额/机构/对公/汇款/专票），绝不触碰价格列/额度列/销量/buy_url/状态
    const seedStoreProductMap = new Map(storeProducts.map((sp) => [sp.id, sp]));
    const LEGACY_STORE_COPY_RE = /(¥|￥|元|折合|实付|到账|余额|人民币|CNY|机构|对公|汇款|专票|专用发票)/;
    const existingStoreRows = queryAll<{
      id: string;
      name: string;
      subtitle: string;
      badge: string;
      features_json: string;
    }>(db, 'SELECT id, name, subtitle, badge, features_json FROM store_products');
    for (const row of existingStoreRows) {
      const canonical = seedStoreProductMap.get(row.id);
      let nextName = row.name;
      let nextSubtitle = row.subtitle;
      let nextBadge = row.badge;
      let nextFeaturesJson = row.features_json;
      let changed = false;

      if (canonical) {
        if (LEGACY_STORE_COPY_RE.test(nextName) && nextName !== canonical.name) {
          nextName = canonical.name;
          changed = true;
        }
        if (LEGACY_STORE_COPY_RE.test(nextSubtitle) && nextSubtitle !== canonical.subtitle) {
          nextSubtitle = canonical.subtitle;
          changed = true;
        }
        if ((nextBadge === '机构优选' || LEGACY_STORE_COPY_RE.test(nextBadge)) && nextBadge !== canonical.badge) {
          nextBadge = canonical.badge;
          changed = true;
        }
        const canonicalFeaturesJson = JSON.stringify(canonical.features);
        if (LEGACY_STORE_COPY_RE.test(nextFeaturesJson) && nextFeaturesJson !== canonicalFeaturesJson) {
          nextFeaturesJson = canonicalFeaturesJson;
          changed = true;
        }
      } else {
        if (nextBadge === '机构优选') {
          nextBadge = '人气精选';
          changed = true;
        }
        if (nextFeaturesJson && /(对公|汇款|专票|专用发票|机构)/.test(nextFeaturesJson)) {
          try {
            const parsed = JSON.parse(nextFeaturesJson) as unknown;
            if (Array.isArray(parsed)) {
              const updated = parsed.map((item) => {
                if (typeof item !== 'string') return item;
                if (item === '支持企业对公汇款与增值税专票' || item === '支持开具企业增值税专用发票') {
                  return '支持合作商城购买兑换码即时核销入账';
                }
                return item
                  .replace(/支持企业对公汇款与增值税专票/g, '支持合作商城购买兑换码即时核销入账')
                  .replace(/支持开具企业增值税专用发票/g, '支持合作商城购买兑换码即时核销入账')
                  .replace(/对公汇款/g, '合作商城兑换码')
                  .replace(/增值税专票/g, '兑换码即时核销')
                  .replace(/机构/g, '团队');
              });
              const serialized = JSON.stringify(updated);
              if (serialized !== nextFeaturesJson) {
                nextFeaturesJson = serialized;
                changed = true;
              }
            }
          } catch {
            // ignore malformed features_json
          }
        }
      }

      if (changed) {
        execute(
          db,
          `UPDATE store_products
           SET name = ?, subtitle = ?, badge = ?, features_json = ?, updated_at = ?
           WHERE id = ?`,
          nextName,
          nextSubtitle,
          nextBadge,
          nextFeaturesJson,
          now,
          row.id
        );
      }
    }

    // 1.6 预置 4 种商城收款/发卡配置（幂等插入；纯激活码模式默认仅启用 card_redeem，关闭全部站内支付通道）
    const defaultPayments = [
      {
        provider: 'bank_transfer',
        enabled: config.redeemOnlyMode ? 0 : 1,
        config: {
          bankName: '招商银行北京分行营业部',
          accountName: '棱镜工坊科技有限公司',
          accountNumber: '请联系商务客服获取正式对公账号',
          tip: '汇款备注请填写您的注册邮箱，提交银行回单流水号后由平台财务核验并自动发货。',
        },
      },
      {
        provider: 'card_redeem',
        enabled: 1,
        config: {
          shopName: '官方兑换码发卡商城',
          buyUrl: '',
          purchaseUrl: '',
          tip: '请前往合作商城购买对应套餐或积分兑换码，返回本站输入兑换码即可即时核销入账。',
        },
      },
      {
        provider: 'qrcode',
        enabled: 0,
        config: {
          alipayQrUrl: '',
          wxpayQrUrl: '',
          tip: '扫码支付订单对应金额后，请务必填写微信/支付宝账单中的交易单号提交核销。',
        },
      },
      {
        provider: 'epay',
        enabled: 0,
        config: {
          gatewayUrl: '',
          merchantId: '',
          enableAlipay: true,
          enableWxpay: true,
          notifyBaseUrl: '',
        },
      },
    ];

    for (const pm of defaultPayments) {
      execute(
        db,
        `INSERT OR IGNORE INTO payment_configs (provider, enabled, config_json, secret_encrypted, secret_last4, updated_at)
         VALUES (?, ?, ?, NULL, '', ?)`,
        pm.provider,
        pm.enabled,
        JSON.stringify(pm.config),
        now
      );
    }

    // 纯激活码模式下，平滑升级既有库时自动关闭旧站内支付通道并确保 card_redeem 开启（绝不覆盖运营已填的外部商城名称与链接）
    if (config.redeemOnlyMode) {
      execute(
        db,
        "UPDATE payment_configs SET enabled = 0, updated_at = ? WHERE provider IN ('epay', 'qrcode', 'bank_transfer') AND enabled != 0",
        now
      );
      execute(
        db,
        "UPDATE payment_configs SET enabled = 1, updated_at = ? WHERE provider = 'card_redeem' AND enabled != 1",
        now
      );
    }

    // 1.7 幂等清理线上旧默认占位文案（仅替换遗留的含「管理员」旧默认值，绝不覆盖站长自定义配置）
    const existingBankCfg = queryOne<{ config_json: string }>(
      db,
      "SELECT config_json FROM payment_configs WHERE provider = 'bank_transfer'"
    );
    if (existingBankCfg?.config_json && existingBankCfg.config_json.includes('管理员')) {
      try {
        const parsed = JSON.parse(existingBankCfg.config_json) as Record<string, unknown>;
        let changed = false;
        if (
          typeof parsed.accountNumber === 'string' &&
          parsed.accountNumber.includes('超级管理员后台')
        ) {
          parsed.accountNumber = '请联系商务客服获取正式对公账号';
          changed = true;
        }
        if (typeof parsed.tip === 'string' && parsed.tip.includes('管理员')) {
          parsed.tip = parsed.tip
            .replace(/由超级管理员/g, '由平台财务')
            .replace(/由管理员/g, '由平台财务')
            .replace(/管理员/g, '平台财务');
          changed = true;
        }
        if (changed) {
          execute(
            db,
            "UPDATE payment_configs SET config_json = ?, updated_at = ? WHERE provider = 'bank_transfer'",
            JSON.stringify(parsed),
            now
          );
        }
      } catch {
        // ignore malformed custom json
      }
    }

    // 1.7.1 幂等清理 card_redeem 默认提示中的「余额/到账」旧文案（绝不覆盖运营自定义的 shopName / buyUrl / tip）
    const existingCardCfg = queryOne<{ config_json: string }>(
      db,
      "SELECT config_json FROM payment_configs WHERE provider = 'card_redeem'"
    );
    if (existingCardCfg?.config_json && existingCardCfg.config_json.includes('余额激活码')) {
      try {
        const parsed = JSON.parse(existingCardCfg.config_json) as Record<string, unknown>;
        if (typeof parsed.tip === 'string' && parsed.tip.includes('余额激活码')) {
          parsed.tip = parsed.tip
            .replace(/余额激活码/g, '积分兑换码')
            .replace(/输入激活码即可即时核销到账/g, '输入兑换码即可即时核销入账');
          execute(
            db,
            "UPDATE payment_configs SET config_json = ?, updated_at = ? WHERE provider = 'card_redeem'",
            JSON.stringify(parsed),
            now
          );
        }
      } catch {
        // ignore malformed custom json
      }
    }

    // 2. 预置 4 款商业积分资源包（幂等插入；全积分文案无价格字样）
    const packages = [
      {
        id: 'pkg-starter',
        name: '启航积分包',
        pay_amount_cents: 10000,
        bonus_cents: 0,
        credit_cents: 10000,
        badge: '入门试用',
        description: '适合个人创作者与技术团队快速完成创意生成与接口联调，含 10,000 通用积分。',
        features: ['含 10,000 通用积分，永久有效不过期', '全系列图像与视频模型通用', '支持合作商城购买兑换码即时核销入账'],
        sort_order: 1,
      },
      {
        id: 'pkg-growth',
        name: '成长积分包',
        pay_amount_cents: 50000,
        bonus_cents: 5000,
        credit_cents: 55000,
        badge: '最受欢迎',
        description: '面向设计团队、内容创作者与开发团队，含 50,000 基础积分 + 赠 5,000 积分。',
        features: ['核销即赠 10% 额外通用积分', '支持多 API Key 积分上限分权管理', 'Webhook 异步回调与积分流水导出'],
        sort_order: 2,
      },
      {
        id: 'pkg-enterprise',
        name: '专业尊享积分包',
        pay_amount_cents: 200000,
        bonus_cents: 30000,
        credit_cents: 230000,
        badge: '团队首选',
        description: '高并发商业生产环境推荐，含 200,000 基础积分 + 赠 30,000 积分，支持兑换码即时核销入账。',
        features: ['核销即赠 15% 通用积分', '支持合作商城购买兑换码即时核销入账', '高并发优先调度队列'],
        sort_order: 3,
      },
      {
        id: 'pkg-flagship',
        name: '影视集群积分包',
        pay_amount_cents: 1000000,
        bonus_cents: 200000,
        credit_cents: 1200000,
        badge: '高并发首选',
        description: '面向影视制作团队与高频 AI 创作平台，含 1,000,000 基础积分 + 赠 200,000 积分并享专属阶梯折扣。',
        features: ['核销即赠 20%（200,000 积分）', '高可用稳定调度与多 Key 灵活分配', '专属技术对接与定制上游通道'],
        sort_order: 4,
      },
    ];

    for (const p of packages) {
      execute(
        db,
        `INSERT OR IGNORE INTO packages (
          id, name, pay_amount_cents, bonus_cents, credit_cents, badge, description, features_json, sort_order, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
        p.id,
        p.name,
        p.pay_amount_cents,
        p.bonus_cents,
        p.credit_cents,
        p.badge,
        p.description,
        JSON.stringify(p.features),
        p.sort_order
      );
    }

    // 2.1 幂等清理既有线上库中 packages 遗留的价格/旧词文案（绝不覆盖数值列与启用状态）
    const seedPkgMap = new Map(packages.map((p) => [p.id, p]));
    const LEGACY_PKG_COPY_RE = /(¥|￥|元|实付|算力金|对公|汇款|专票|专用发票|机构|企业尊享包|成长机构包|成长算力包|启航开发包)/;
    const existingPkgRows = queryAll<{
      id: string;
      name: string;
      badge: string;
      description: string;
      features_json: string;
    }>(db, 'SELECT id, name, badge, description, features_json FROM packages');
    for (const pkg of existingPkgRows) {
      const canonical = seedPkgMap.get(pkg.id);
      let nextName = pkg.name;
      let nextBadge = pkg.badge;
      let nextDesc = pkg.description;
      let nextFeaturesJson = pkg.features_json;
      let changed = false;

      if (canonical) {
        if (LEGACY_PKG_COPY_RE.test(nextName) && nextName !== canonical.name) {
          nextName = canonical.name;
          changed = true;
        }
        if ((nextBadge === '企业首选' || LEGACY_PKG_COPY_RE.test(nextBadge)) && nextBadge !== canonical.badge) {
          nextBadge = canonical.badge;
          changed = true;
        }
        if (LEGACY_PKG_COPY_RE.test(nextDesc) && nextDesc !== canonical.description) {
          nextDesc = canonical.description;
          changed = true;
        }
        const canonicalFeaturesJson = JSON.stringify(canonical.features);
        if (LEGACY_PKG_COPY_RE.test(nextFeaturesJson) && nextFeaturesJson !== canonicalFeaturesJson) {
          nextFeaturesJson = canonicalFeaturesJson;
          changed = true;
        }
      }
      if (changed) {
        execute(
          db,
          'UPDATE packages SET name = ?, badge = ?, description = ?, features_json = ? WHERE id = ?',
          nextName,
          nextBadge,
          nextDesc,
          nextFeaturesJson,
          pkg.id
        );
      }
    }

    // 3. 超级管理员机构与账号（幂等；生产模式空库严禁回落硬编码默认密码）
    const adminOrgId = 'org_prismforge_admin';
    const adminUserId = 'usr_prismforge_admin';
    const existingAdmin = queryOne<{ id: string }>(
      db,
      "SELECT id FROM users WHERE role = 'admin' LIMIT 1"
    );
    if (!existingAdmin) {
      const isProd = config.nodeEnv === 'production';
      let adminEmail: string;
      let adminPassword: string;

      if (isProd) {
        if (!config.adminInitEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.adminInitEmail)) {
          throw new Error('生产模式启动中止：首次初始化空库必须提供合法环境变量 ADMIN_INIT_EMAIL');
        }
        if (!config.adminInitPassword) {
          throw new Error('生产模式启动中止：首次初始化空库必须提供环境变量 ADMIN_INIT_PASSWORD，禁止回落默认密码');
        }
        const pwCheck = validatePasswordStrength(config.adminInitPassword);
        if (!pwCheck.valid) {
          throw new Error(`生产模式启动中止：ADMIN_INIT_PASSWORD 强度不足（${pwCheck.reason}）`);
        }
        adminEmail = config.adminInitEmail;
        adminPassword = config.adminInitPassword;
      } else {
        adminEmail = config.adminInitEmail || 'admin@prismforge.ai';
        adminPassword = config.adminInitPassword || 'Admin#Prism2026!';
        const pwCheck = validatePasswordStrength(adminPassword);
        if (!pwCheck.valid) {
          throw new Error(`初始化管理员密码强度不足：${pwCheck.reason}`);
        }
      }

      const initialAdminBalance = config.allowDemoAccounts ? 100000 : 0;
      execute(
        db,
        `INSERT OR IGNORE INTO organizations (id, name, balance_cents, frozen_cents, discount_bps, status, created_at, updated_at)
         VALUES (?, ?, ?, 0, 10000, 'active', ?, ?)`,
        adminOrgId,
        '棱镜工坊平台运营中心',
        initialAdminBalance,
        isProd ? now : isoDaysAgo(30),
        now
      );
      execute(
        db,
        `INSERT INTO users (id, org_id, email, name, password_hash, role, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`,
        adminUserId,
        adminOrgId,
        adminEmail,
        '平台运营负责人',
        hashPassword(adminPassword),
        isProd ? now : isoDaysAgo(30),
        now
      );
      if (initialAdminBalance > 0) {
        execute(
          db,
          `INSERT OR IGNORE INTO ledger_entries (
            id, org_id, type, amount_cents, frozen_delta_cents, billed_cents,
            balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
          ) VALUES (?, ?, 'admin_adjust', 100000, 0, 0, 100000, 0, 'seed', 'seed_admin', '运营测试机构初始化额度', ?)`,
          'led_seed_admin_01',
          adminOrgId,
          isoDaysAgo(30)
        );
      }
    } else {
      // 幂等清理既有默认运营账号名称中的「管理员」字样（不影响自定义姓名）
      execute(
        db,
        "UPDATE users SET name = '平台运营负责人', updated_at = ? WHERE role = 'admin' AND name = '平台超级管理员'",
        now
      );
    }

    // 生产安全锁死：当 ALLOW_DEMO_ACCOUNTS=false 时，严禁创建演示机构账号与演示兑换码
    if (!config.allowDemoAccounts) {
      return;
    }

    // 4. 演示机构「星辰视觉传媒机构」及精确平账的演示数据（余额严格为 50000 分 = ¥500.00）
    const demoOrgId = 'org_stellar_media';
    const demoUserId = 'usr_stellar_owner';
    const existingDemo = queryOne<{ id: string }>(db, 'SELECT id FROM users WHERE email = ?', 'org@stellar-media.cn');
    if (!existingDemo) {
      execute(
        db,
        `INSERT OR IGNORE INTO organizations (id, name, balance_cents, frozen_cents, discount_bps, status, created_at, updated_at)
         VALUES (?, ?, 50000, 0, 10000, 'active', ?, ?)`,
        demoOrgId,
        '星辰视觉传媒机构',
        isoDaysAgo(14),
        now
      );
      execute(
        db,
        `INSERT INTO users (id, org_id, email, name, password_hash, role, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'org_owner', 'active', ?, ?)`,
        demoUserId,
        demoOrgId,
        'org@stellar-media.cn',
        '林致远（技术总监）',
        hashPassword('Org#Stellar2026!'),
        isoDaysAgo(14),
        now
      );

      // 历史充值订单（已支付：成长机构包 ¥500 -> ¥550）
      execute(
        db,
        `INSERT OR IGNORE INTO orders (
          id, org_id, user_id, package_id, package_name, payment_method,
          amount_cents, bonus_cents, credit_cents, status, note, created_at, paid_at, updated_at
        ) VALUES (?, ?, ?, 'pkg-growth', '成长机构包', 'sandbox', 50000, 5000, 55000, 'paid', '首期接入充值', ?, ?, ?)`,
        'ord_seed_paid_01',
        demoOrgId,
        demoUserId,
        isoDaysAgo(12),
        isoDaysAgo(12),
        isoDaysAgo(12)
      );

      // 待审核企业对公银行转账订单（供管理后台演练审批）
      execute(
        db,
        `INSERT OR IGNORE INTO orders (
          id, org_id, user_id, package_id, package_name, payment_method,
          amount_cents, bonus_cents, credit_cents, status, bank_reference, note, created_at, updated_at
        ) VALUES (?, ?, ?, 'pkg-enterprise', '企业尊享包', 'bank_transfer', 200000, 30000, 230000, 'pending', 'CMB-20261202-889012', '招商银行北京分行对公汇款', ?, ?)`,
        'ord_seed_bank_02',
        demoOrgId,
        demoUserId,
        isoDaysAgo(1),
        isoDaysAgo(1)
      );

      // 账本初始入账 +55000 分
      execute(
        db,
        `INSERT OR IGNORE INTO ledger_entries (
          id, org_id, type, amount_cents, frozen_delta_cents, billed_cents,
          balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
        ) VALUES (?, ?, 'topup_sandbox', 55000, 0, 0, 55000, 0, 'order', 'ord_seed_paid_01', '在线充值入账：成长机构包（含赠送 ¥50.00）', ?)`,
        'led_seed_demo_01',
        demoOrgId,
        isoDaysAgo(12)
      );

      // 5 笔历史真实生成任务，总消耗 = 200 + 400 + 1800 + 2400 + 200 = 5000 分 -> 最终余额严格为 50000 分
      const seedJobs = [
        {
          id: 'job_seed_img_01',
          model_id: 'gpt-image-2.5',
          model_name: 'GPT Image 2.5',
          unit_type: 'image' as const,
          prompt: '高端奢华机械腕表微距商业广告摄影，暗曜石背景，琥珀金轮廓光，影棚级布光',
          resolution: '2048x2048',
          style: 'studio',
          qty: 4,
          unitAdj: 50,
          cost: 200,
          daysAgo: 9,
          balanceAfter: 54800,
        },
        {
          id: 'job_seed_img_02',
          model_id: 'gpt-image-2.6',
          model_name: 'GPT Image 2.6',
          unit_type: 'image' as const,
          prompt: '未来主义极简玻璃幕墙美术馆建筑外观，黄昏暖金天际线倒影，超清建筑表现',
          resolution: '2048x2048',
          style: 'architectural',
          qty: 5,
          unitAdj: 80,
          cost: 400,
          daysAgo: 7,
          balanceAfter: 54400,
        },
        {
          id: 'job_seed_vid_01',
          model_id: 'veo-3.1-fast',
          model_name: 'Veo 3.1 Fast',
          unit_type: 'video' as const,
          prompt: '霓虹雨夜赛博都市航拍镜头缓慢推进，冰晶青与琥珀金反光在湿润街道流动，电影级调色',
          resolution: '1080p',
          style: 'cinematic',
          qty: 10,
          unitAdj: 180,
          cost: 1800,
          daysAgo: 5,
          balanceAfter: 52600,
        },
        {
          id: 'job_seed_vid_02',
          model_id: 'veo-3.1-quality',
          model_name: 'Veo 3.1 Quality',
          unit_type: 'video' as const,
          prompt: '新能源汽车穿越北欧冰川隧道，动态车灯拖影与大气雾光，广电母带级画面',
          resolution: '720p',
          style: 'cinematic',
          qty: 10,
          unitAdj: 240,
          cost: 2400,
          daysAgo: 3,
          balanceAfter: 50200,
        },
        {
          id: 'job_seed_img_03',
          model_id: 'gpt-image-2.5',
          model_name: 'GPT Image 2.5',
          unit_type: 'image' as const,
          prompt: '东方美学青瓷茶器礼盒电商主图，冷调石材纹理桌面，柔和侧逆光',
          resolution: '1024x1024',
          style: 'studio',
          qty: 8,
          unitAdj: 25,
          cost: 200,
          daysAgo: 1,
          balanceAfter: 50000,
        },
      ];

      let ledSeq = 2;
      for (const j of seedJobs) {
        const ts = isoDaysAgo(j.daysAgo);
        const outputsJson =
          j.unit_type === 'image'
            ? JSON.stringify([
                { index: 0, filename: 'image_1.png', type: 'image', width: 512, height: 512, size_bytes: 0 },
              ])
            : JSON.stringify([
                {
                  index: 0,
                  filename: 'video.mp4',
                  type: 'video',
                  width: 192,
                  height: 112,
                  size_bytes: 0,
                  duration_seconds: j.qty,
                },
              ]);
        const posterFile = j.unit_type === 'image' ? 'image_1.png' : 'poster.png';

        execute(
          db,
          `INSERT OR IGNORE INTO jobs (
            id, org_id, user_id, source, model_id, model_name, unit_type,
            status, progress, prompt, negative_prompt, resolution, style, fps,
            requested_quantity, actual_quantity, unit_adjusted_cents, discount_bps,
            estimated_cost_cents, frozen_cents, actual_cost_cents, refunded_cents,
            outputs_json, poster_url, created_at, started_at, completed_at
          ) VALUES (?, ?, ?, 'playground', ?, ?, ?, 'succeeded', 100, ?, '', ?, ?, ?, ?, ?, ?, 10000, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
          j.id,
          demoOrgId,
          demoUserId,
          j.model_id,
          j.model_name,
          j.unit_type,
          j.prompt,
          j.resolution,
          j.style,
          j.unit_type === 'video' ? 24 : null,
          j.qty,
          j.qty,
          j.unitAdj,
          j.cost,
          j.unit_type === 'video' ? j.cost : 0,
          j.cost,
          outputsJson,
          posterFile,
          ts,
          ts,
          ts
        );

        if (j.unit_type === 'image') {
          execute(
            db,
            `INSERT OR IGNORE INTO ledger_entries (
              id, org_id, type, amount_cents, frozen_delta_cents, billed_cents,
              balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'image_charge', ?, 0, ?, ?, 0, 'job', ?, ?, ?)`,
            `led_seed_demo_0${ledSeq++}`,
            demoOrgId,
            -j.cost,
            j.cost,
            j.balanceAfter,
            j.id,
            `图像生成按张计费：${j.model_name} (${j.resolution}) × ${j.qty} 张`,
            ts
          );
        } else {
          execute(
            db,
            `INSERT OR IGNORE INTO ledger_entries (
              id, org_id, type, amount_cents, frozen_delta_cents, billed_cents,
              balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'video_freeze', ?, ?, 0, ?, ?, 'job', ?, ?, ?)`,
            `led_seed_demo_0${ledSeq++}`,
            demoOrgId,
            -j.cost,
            j.cost,
            j.balanceAfter,
            j.cost,
            j.id,
            `视频生成下单预冻结：${j.model_name} (${j.resolution}) × ${j.qty} 秒`,
            ts
          );
          execute(
            db,
            `INSERT OR IGNORE INTO ledger_entries (
              id, org_id, type, amount_cents, frozen_delta_cents, billed_cents,
              balance_after_cents, frozen_after_cents, reference_type, reference_id, description, created_at
            ) VALUES (?, ?, 'video_charge', 0, ?, ?, ?, 0, 'job', ?, ?, ?)`,
            `led_seed_demo_0${ledSeq++}`,
            demoOrgId,
            -j.cost,
            j.cost,
            j.balanceAfter,
            j.id,
            `视频生成按秒结算：${j.model_name} (${j.resolution}) × ${j.qty} 秒`,
            ts
          );
        }
      }

      // 预置电子发票样本
      execute(
        db,
        `INSERT OR IGNORE INTO invoices (
          id, org_id, user_id, title, tax_id, amount_cents, email, invoice_type, status, invoice_no, created_at
        ) VALUES (?, ?, ?, '星辰视觉传媒有限公司', '91110108MA01STELLR', 50000, 'finance@stellar-media.cn', 'vat_special', 'issued', 'PF-INV-20261201-0001', ?)`,
        'inv_seed_demo_01',
        demoOrgId,
        demoUserId,
        isoDaysAgo(10)
      );

      // 预置审计日志样本
      execute(
        db,
        `INSERT OR IGNORE INTO audit_logs (
          id, org_id, user_id, actor_email, actor_type, action, resource_type, resource_id,
          ip_address, user_agent, status, metadata_json, created_at
        ) VALUES (?, ?, ?, 'org@stellar-media.cn', 'user', 'billing.order.paid', 'order', 'ord_seed_paid_01',
          '127.0.0.1', 'PrismForge-Seed/1.0', 'success', '{"package_id":"pkg-growth","credit_cents":55000}', ?)`,
        'aud_seed_demo_01',
        demoOrgId,
        demoUserId,
        isoDaysAgo(12)
      );
    }

    // 5. 预置 2 张演示兑换码（幂等）
    const demoCodes = [
      {
        id: 'rc_seed_demo_100',
        code: 'PRISM-DEMO-100Y',
        value_cents: 10000,
        note: '演示机构体验兑换码（¥100.00）',
      },
      {
        id: 'rc_seed_vip_500',
        code: 'PRISM-VIP-500Y',
        value_cents: 50000,
        note: '企业合作 VIP 抵扣券（¥500.00）',
      },
    ];
    for (const c of demoCodes) {
      execute(
        db,
        `INSERT OR IGNORE INTO redeem_codes (
          id, code, value_cents, amount_cents, product_type, status, note, created_by, created_at
        ) VALUES (?, ?, ?, ?, 'balance', 'unused', ?, ?, ?)`,
        c.id,
        c.code,
        c.value_cents,
        c.value_cents,
        c.note,
        adminUserId,
        now
      );
    }
  });

  if (!config.allowDemoAccounts) {
    return;
  }

  // 6. 为演示历史任务生成真实可渲染/可播放的媒体文件（仅当文件尚不存在时生成）
  const seedArtifacts: Array<{ id: string; type: 'image' | 'video'; prompt: string; style: string; duration?: number }> = [
    { id: 'job_seed_img_01', type: 'image', prompt: '高端奢华机械腕表微距商业广告摄影，琥珀金轮廓光', style: 'studio' },
    { id: 'job_seed_img_02', type: 'image', prompt: '未来主义极简玻璃幕墙美术馆建筑外观，黄昏暖金天际线', style: 'architectural' },
    { id: 'job_seed_vid_01', type: 'video', prompt: '霓虹雨夜赛博都市航拍镜头缓慢推进，冰晶青与琥珀金反光', style: 'cinematic', duration: 6 },
    { id: 'job_seed_vid_02', type: 'video', prompt: '新能源汽车穿越北欧冰川隧道，动态车灯拖影与大气雾光', style: 'cinematic', duration: 6 },
    { id: 'job_seed_img_03', type: 'image', prompt: '东方美学青瓷茶器礼盒电商主图，冷调石材纹理桌面', style: 'studio' },
  ];

  for (const item of seedArtifacts) {
    const checkFile = path.join(config.mediaDir, item.id, item.type === 'image' ? 'image_1.png' : 'video.mp4');
    if (fs.existsSync(checkFile)) continue;
    if (item.type === 'image') {
      generateBuiltinImages({
        mediaDir: config.mediaDir,
        jobId: item.id,
        prompt: item.prompt,
        style: item.style,
        resolution: '1024x1024',
        count: 1,
      });
    } else {
      generateBuiltinVideo({
        mediaDir: config.mediaDir,
        jobId: item.id,
        prompt: item.prompt,
        style: item.style,
        resolution: '720p',
        durationSeconds: item.duration ?? 5,
      });
    }
  }
}
