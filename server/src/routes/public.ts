import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { sanitizeDesktopDownloadUrl, type AppConfig } from '../config.js';
import { queryAll, queryOne } from '../db/connection.js';
import { createOptionalSessionMiddleware } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import {
  calculatePriceQuote,
  evaluateOrgModelQuota,
  getCatalogVersionInfo,
  isModelChannelReady,
  loadActiveModelMetaList,
  loadEnabledChannelIdSet,
  loadModelMetaMap,
  parseAllowedModels,
  parseApiAliases,
  parsePricingMatrix,
  parseQuotaMultipliers,
  resolveAllowedModelItems,
  resolveAllowedModelNames,
  resolveModelBillingUnit,
  resolveModelByIdOrAlias,
  type ModelMetaItem,
  type ModelRow,
  type OrgRow,
  type StoreProductRow,
} from '../services/billing.js';
import {
  formatPublicPaymentMethods,
  getPublicRedeemShop,
  isEffectiveRedeemOnly,
} from '../services/epay.js';
import { imageSizes } from '../services/imageSizes.js';
import { imageEditChannels } from '../services/upstreamAdapter.js';

export function formatPublicModel(
  m: ModelRow,
  enabledChannelIds?: Set<string>,
  db?: DatabaseSync
) {
  const supportedResolutions = JSON.parse(m.supported_resolutions_json) as string[];
  const pricingMatrix = parsePricingMatrix(m.pricing_matrix_json);
  const quotaMultipliers = parseQuotaMultipliers(m.quota_multipliers_json, m.unit_type, supportedResolutions);
  const supportsAudio = m.supports_audio === 1;
  const apiAliases = parseApiAliases(m.api_aliases_json);
  const channelReady = isModelChannelReady(m, enabledChannelIds);
  const endpoint = m.unit_type === 'image' ? '/api/v1/images/generations' : '/api/v1/videos/generations';
  const billingUnit = resolveModelBillingUnit(m);
  const resolvedImageSizes = m.unit_type === 'image' ? imageSizes(supportedResolutions) : undefined;
  const editReady =
    m.unit_type === 'image'
      ? db
        ? imageEditChannels(db, m).length > 0
        : channelReady
      : undefined;

  return {
    id: m.id,
    name: m.name,
    unit_type: m.unit_type,
    unitType: m.unit_type,
    billing_unit: billingUnit,
    billingUnit,
    endpoint,
    price_per_unit_cents: m.price_per_unit_cents,
    unit_label: m.unit_type === 'image' ? '张' : billingUnit === 'per_video' ? '条' : '秒',
    description: m.description,
    badge: m.badge,
    avg_latency_sec: m.avg_latency_sec,
    image_sizes: resolvedImageSizes,
    sizes: resolvedImageSizes,
    supported_resolutions: supportedResolutions,
    supportedResolutions,
    default_resolution: m.default_resolution,
    pricing_matrix: pricingMatrix,
    pricingMatrix,
    supports_audio: supportsAudio,
    supportsAudio,
    quota_multipliers: quotaMultipliers,
    quotaMultipliers,
    resolution_multipliers: quotaMultipliers,
    api_aliases: apiAliases,
    apiAliases,
    edit_ready: editReady,
    channel_ready: channelReady,
    channelReady,
    features: JSON.parse(m.features_json) as string[],
    min_quantity: m.unit_type === 'image' ? 1 : 2,
    max_quantity: m.unit_type === 'image' ? 8 : 8,
    sales_count: m.sales_count ?? 0,
    sort_order: m.sort_order ?? 100,
    status: m.status,
  };
}

export function formatPublicProduct(
  p: StoreProductRow,
  modelMetaMap?: Map<string, ModelMetaItem>,
  activeModelList?: ModelMetaItem[],
  options: { activeOnly?: boolean; fallbackBuyUrl?: string; includeAdminCustomBuyUrl?: boolean } = {}
) {
  const rawAllowedModels = parseAllowedModels(p.allowed_models_json);
  const activeSet = activeModelList ? new Set(activeModelList.map((m) => m.id)) : null;
  const allowedModels =
    options.activeOnly && activeSet && !rawAllowedModels.includes('*')
      ? rawAllowedModels.filter((id) => activeSet.has(id))
      : rawAllowedModels;
  const nameMap = modelMetaMap
    ? new Map(Array.from(modelMetaMap.entries()).map(([k, v]) => [k, v.name]))
    : undefined;
  const allowedModelNames = nameMap
    ? resolveAllowedModelNames(allowedModels, nameMap)
    : allowedModels.includes('*')
      ? ['全站全部模型通用']
      : allowedModels;
  const allowedModelItems = modelMetaMap
    ? resolveAllowedModelItems(allowedModels, modelMetaMap, activeModelList, {
        activeOnly: options.activeOnly,
      })
    : allowedModels.includes('*')
      ? (activeModelList ?? [])
      : allowedModels.map((id) => ({ id, name: id, unitType: 'image' as const, unit_type: 'image' as const }));
  const quotaBucket = p.quota_bucket || 'balance_all';
  const customBuyUrl = (p.buy_url || '').trim();
  const effectiveBuyUrl = customBuyUrl || (options.fallbackBuyUrl || '').trim();

  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    subtitle: p.subtitle,
    product_type: p.product_type,
    price_cents: p.price_cents,
    original_price_cents: p.original_price_cents,
    grant_balance_cents: p.grant_balance_cents,
    grant_image_units: p.grant_image_units,
    grant_video_seconds: p.grant_video_seconds,
    allowed_models: allowedModels,
    allowedModels,
    allowed_model_names: allowedModelNames,
    allowedModelNames,
    allowed_model_items: allowedModelItems,
    allowedModelItems,
    quota_bucket: quotaBucket,
    quotaBucket,
    buyUrl: effectiveBuyUrl,
    buy_url: effectiveBuyUrl,
    ...(options.includeAdminCustomBuyUrl
      ? { customBuyUrl, custom_buy_url: customBuyUrl }
      : {}),
    badge: p.badge,
    features: JSON.parse(p.features_json || '[]') as string[],
    sales_count: p.sales_count,
    sort_order: p.sort_order,
    enabled: p.enabled === 1,
  };
}

const estimateSchema = z.object({
  model_id: z.string().min(1).max(64),
  resolution: z.string().min(1).max(32).optional(),
  n: z.number().int().min(1).max(8).optional(),
  duration_seconds: z.number().int().min(2).max(8).optional(),
  with_audio: z.boolean().optional(),
  withAudio: z.boolean().optional(),
  monthly_calls: z.number().int().min(1).max(1_000_000).optional(),
});

export function createPublicRouter(db: DatabaseSync, config: AppConfig): Router {
  const router = Router();
  const optionalSession = createOptionalSessionMiddleware(db);

  router.get(
    '/health',
    asyncHandler((_req, res) => {
      const check = queryOne<{ ok: number }>(db, 'SELECT 1 AS ok');
      res.json({
        status: 'ok',
        service: 'prismforge-ai',
        db: check?.ok === 1 ? 'ok' : 'error',
        timestamp: new Date().toISOString(),
      });
    })
  );

  router.get(
    '/public/config',
    asyncHandler((_req, res) => {
      const redeemOnly = isEffectiveRedeemOnly(db, config);
      const redeemShop = getPublicRedeemShop(db);
      res.json({
        siteName: '星映工坊 AstraFrame AI',
        allowDemoAccounts: config.allowDemoAccounts,
        allowSandboxPay: redeemOnly ? false : config.allowSandboxPay,
        mode: config.nodeEnv,
        redeemOnly,
        redeem_only: redeemOnly,
        redeemShop,
        redeem_shop: redeemShop,
      });
    })
  );

  router.get(
    '/public/desktop-version',
    asyncHandler((_req, res) => {
      const safeDownloadUrl = sanitizeDesktopDownloadUrl(config.desktopDownloadUrl);
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json({
        platform: 'win32',
        latestVersion: config.desktopLatestVersion,
        latest_version: config.desktopLatestVersion,
        minVersion: config.desktopMinVersion,
        min_version: config.desktopMinVersion,
        forceUpdate: config.desktopForceUpdate,
        force_update: config.desktopForceUpdate,
        downloadUrl: safeDownloadUrl,
        download_url: safeDownloadUrl,
        releaseNotes: config.desktopReleaseNotes,
        release_notes: config.desktopReleaseNotes,
      });
    })
  );

  router.get(
    '/public/store',
    asyncHandler((_req, res) => {
      const models = queryAll<ModelRow>(
        db,
        "SELECT * FROM models WHERE status = 'active' ORDER BY sort_order ASC, unit_type ASC, price_per_unit_cents ASC"
      );
      const products = queryAll<StoreProductRow>(
        db,
        'SELECT * FROM store_products WHERE enabled = 1 ORDER BY sort_order ASC, price_cents ASC'
      );
      const enabledChannelIds = loadEnabledChannelIdSet(db);
      const modelMetaMap = loadModelMetaMap(db);
      const activeModels = loadActiveModelMetaList(db);
      const { catalogVersion, lastSyncedAt } = getCatalogVersionInfo(db);
      const redeemOnly = isEffectiveRedeemOnly(db, config);
      const redeemShop = getPublicRedeemShop(db);

      res.json({
        config: {
          siteName: '星映工坊 AstraFrame AI',
          allowDemoAccounts: config.allowDemoAccounts,
          allowSandboxPay: redeemOnly ? false : config.allowSandboxPay,
          mode: config.nodeEnv,
          redeemOnly,
          redeem_only: redeemOnly,
          redeemShop,
          redeem_shop: redeemShop,
        },
        redeemOnly,
        redeem_only: redeemOnly,
        redeemShop,
        redeem_shop: redeemShop,
        catalogVersion,
        catalog_version: catalogVersion,
        lastSyncedAt,
        last_synced_at: lastSyncedAt,
        models: models.map((m) => formatPublicModel(m, enabledChannelIds, db)),
        products: products.map((p) =>
          formatPublicProduct(p, modelMetaMap, activeModels, {
            activeOnly: true,
            fallbackBuyUrl: redeemShop.buyUrl,
          })
        ),
        paymentMethods: formatPublicPaymentMethods(db, config),
      });
    })
  );

  router.get(
    '/public/models',
    asyncHandler((req, res) => {
      const unitType = typeof req.query.unit_type === 'string' ? req.query.unit_type : undefined;
      if (unitType && unitType !== 'image' && unitType !== 'video') {
        throw new AppError(400, 'INVALID_UNIT_TYPE', 'unit_type 仅支持 image 或 video');
      }

      const rows = unitType
        ? queryAll<ModelRow>(
            db,
            "SELECT * FROM models WHERE status = 'active' AND unit_type = ? ORDER BY sort_order ASC, price_per_unit_cents ASC",
            unitType
          )
        : queryAll<ModelRow>(
            db,
            "SELECT * FROM models WHERE status = 'active' ORDER BY sort_order ASC, unit_type ASC, price_per_unit_cents ASC"
          );

      const enabledChannelIds = loadEnabledChannelIdSet(db);
      const { catalogVersion, lastSyncedAt } = getCatalogVersionInfo(db);
      res.json({
        models: rows.map((m) => formatPublicModel(m, enabledChannelIds, db)),
        catalogVersion,
        catalog_version: catalogVersion,
        lastSyncedAt,
        last_synced_at: lastSyncedAt,
      });
    })
  );

  router.get(
    '/public/packages',
    asyncHandler((_req, res) => {
      const rows = queryAll<{
        id: string;
        name: string;
        pay_amount_cents: number;
        bonus_cents: number;
        credit_cents: number;
        badge: string;
        description: string;
        features_json: string;
      }>(db, "SELECT * FROM packages WHERE status = 'active' ORDER BY sort_order ASC");

      const activeModels = loadActiveModelMetaList(db);
      res.json({
        packages: rows.map((p) => ({
          id: p.id,
          name: p.name,
          pay_amount_cents: p.pay_amount_cents,
          bonus_cents: p.bonus_cents,
          credit_cents: p.credit_cents,
          badge: p.badge,
          description: p.description,
          features: JSON.parse(p.features_json) as string[],
          allowed_models: ['*'],
          allowedModels: ['*'],
          allowed_model_names: ['全站全部模型通用'],
          allowedModelNames: ['全站全部模型通用'],
          allowed_model_items: activeModels,
          allowedModelItems: activeModels,
          quota_bucket: 'balance_all',
          quotaBucket: 'balance_all',
        })),
      });
    })
  );

  router.post(
    '/public/estimate',
    optionalSession,
    asyncHandler((req, res) => {
      const body = estimateSchema.parse(req.body);
      const model = resolveModelByIdOrAlias(db, body.model_id, { activeOnly: true });
      if (!model) {
        throw new AppError(404, 'MODEL_NOT_FOUND', '模型不存在或已下架');
      }

      let discountBps = 10000;
      let org: OrgRow | undefined;
      if (req.authSession) {
        org = queryOne<OrgRow>(db, 'SELECT * FROM organizations WHERE id = ?', req.authSession.orgId);
        if (org) discountBps = org.discount_bps;
      }

      const resolution = body.resolution || model.default_resolution;
      const quantity =
        model.unit_type === 'image' ? (body.n ?? 1) : (body.duration_seconds ?? 5);
      const withAudio = body.with_audio ?? body.withAudio ?? true;
      const quote = calculatePriceQuote(model, resolution, quantity, discountBps, withAudio);
      const monthlyCalls = body.monthly_calls ?? 100;

      const quotaEval = org
        ? evaluateOrgModelQuota(db, org, model.unit_type, model.id, quote.requiredQuotaUnits)
        : { canUseQuota: false, matchedBucket: null, availableQuotaUnits: 0 };

      res.json({
        model_id: quote.modelId,
        model_name: quote.modelName,
        unit_type: quote.unitType,
        billing_unit: quote.billingUnit,
        billingUnit: quote.billingUnit,
        resolution: quote.resolution,
        with_audio: quote.withAudio,
        withAudio: quote.withAudio,
        resolution_multiplier: quote.resolutionMultiplier,
        base_unit_cents: quote.baseUnitCents,
        unit_adjusted_cents: quote.unitAdjustedCents,
        quantity: quote.quantity,
        required_quota_units: quote.requiredQuotaUnits,
        unit_label: model.unit_type === 'image' ? '张' : quote.billingUnit === 'per_video' ? '条' : '秒',
        subtotal_cents: quote.subtotalCents,
        discount_bps: quote.discountBps,
        estimated_cost_cents: quote.totalCents,
        monthly_calls: monthlyCalls,
        monthly_estimated_cents: quote.totalCents * monthlyCalls,
        recommended_billing_mode: quotaEval.canUseQuota ? 'quota' : 'balance',
        matched_bucket: quotaEval.matchedBucket,
        matchedBucket: quotaEval.matchedBucket,
        available_quota_units: quotaEval.availableQuotaUnits,
      });
    })
  );

  return router;
}
