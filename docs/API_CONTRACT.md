# 星映工坊 AstraFrame AI — 后端 API 接口契约（V4.0 真实模型目录与防倒挂商城版）

本文档定义 `backend`、`frontend`、`deployer` 与 `verifier` 共同遵循的 HTTP API 规范、10 款真实对外模型目录（7 款 GPT 生图 + 3 款 Gemini Veo 3.1 视频）、模型别名兼容、防倒挂模型定向额度桶、上游渠道按类型自动过滤与收款/管理 API 约定。

## 1. 基础约定与安全基线

- **默认服务地址**：`http://127.0.0.1:4000`（生产域名示例：`https://your-domain.example.com`）
- **请求/响应格式**：除文件下载、媒体流与易支付 `success` 纯文本回调外，均为 `application/json; charset=utf-8`，JSON Body 上限 `256KB`。
- **货币与额度单位**：
  - 金额均以 **整数「分」（`cents`，1 元 = 100 分）** 存储与计算；
  - 图像张数包额度以 **标准张数（`image_quota_remaining` / `imageQuotaRemaining`）** 整数存储；
  - 视频时长包额度以 **标准秒数（`video_seconds_remaining` / `videoSecondsRemaining`、`video_seconds_frozen` / `videoSecondsFrozen`）** 整数存储。
- **统一错误响应格式**：
```json
{
  "error": {
    "code": "INSUFFICIENT_BALANCE",
    "message": "账户可用余额不足，请先充值或购买算力包",
    "details": {}
  }
}
```
- **核心认证方式**：
  1. **Web 会话认证**：`pf_session`（`HttpOnly; SameSite=Lax; Path=/`，生产带 `Secure`）+ Double-Submit CSRF（`pf_csrf` Cookie 与 `X-CSRF-Token` 请求头恒定时间比对，覆盖全部会话态写操作）。
  2. **客户开放 API（`/api/v1/*`）**：严格仅接受 `Authorization: Bearer pf_live_<32hex>`（绝不接受 Cookie）。
  3. **管理员开放 API（`/api/admin/*` 与 `/api/admin/v1/*`）**：支持「管理员 Session + CSRF」或「`Authorization: Bearer pf_admin_<32hex>`（免 CSRF，按 Scope 与 RPM 鉴权，严禁 `pf_live_` 客户密钥访问）」。

---

## 2. 10 款真实对外模型目录、别名解析与防倒挂双轨原子计费

1. **10 款标准真实模型目录（7 款 GPT 生图 + 3 款 Gemini Veo 3.1 视频，零聊天/无关模型，支持 `/admin` 增删改与自定义定价）**：
   - **图像生成模型（按张计费，绑定 `gpt` 渠道，API 端点 `/api/v1/images/generations`，共 7 款）**：
     - `gpt-image-2`（**GPT Image 2**，别名 `prism-vision-xl`）：`1024x1024: 15` / `1536x1536: 22` / `2048x2048: 30` 分
     - `gpt-image-2.5`（**GPT Image 2.5**，别名 `prism-studio-pro`）：`1024x1024: 28` / `1536x1536: 42` / `2048x2048: 56` 分
     - `gpt-image-2.5-flare`（**GPT Image 2.5 Flare**）：`1024x1024: 30` / `1536x1536: 45` / `2048x2048: 60` 分
     - `gpt-image-2.5-sunburst`（**GPT Image 2.5 Sunburst**）：`1024x1024: 30` / `1536x1536: 45` / `2048x2048: 60` 分
     - `gpt-image-2.6`（**GPT Image 2.6**，别名 `prism-arch-4k`）：`1024x1024: 48` / `1536x1536: 72` / `2048x2048: 96` 分
     - `gpt-image-2.6-flare`（**GPT Image 2.6 Flare**）：`1024x1024: 50` / `1536x1536: 75` / `2048x2048: 100` 分
     - `gpt-image-2.6-sunburst`（**GPT Image 2.6 Sunburst**）：`1024x1024: 50` / `1536x1536: 75` / `2048x2048: 100` 分
   - **视频生成模型（按秒计费，绑定 `Gemini-Video` 渠道，API 端点 `/api/v1/videos/generations`，支持 `withAudio` / `with_audio` 默认 `true`，共 3 款）**：
     - `veo-3.1-lite`（**Veo 3.1 Lite**，上游 `Veo 3.1 - Lite`，别名 `prism-motion-turbo`、`Veo 3.1 - Lite`，仅开放 `720p` / `1080p`，请求 `4K` 返回 `400 UNSUPPORTED_RESOLUTION`）：`720p: { audio: 60, silent: 38 }`、`1080p: { audio: 95, silent: 60 }`
     - `veo-3.1-fast`（**Veo 3.1 Fast**，上游 `Veo 3.1 - Fast`，别名 `prism-cinema-v2`、`Veo 3.1 - Fast`）：`720p: { audio: 120, silent: 95 }`、`1080p: { audio: 150, silent: 120 }`、`4K: { audio: 360, silent: 300 }`
     - `veo-3.1-quality`（**Veo 3.1 Quality**，上游 `Veo 3.1 - Quality`，别名 `prism-director-4k`、`Veo 3.1 - Quality`）：`720p: { audio: 450, silent: 240 }`、`1080p: { audio: 480, silent: 260 }`、`4K: { audio: 680, silent: 460 }`
2. **统一模型解析助手（`resolveModelByIdOrAlias`）**：
   - `/api/public/estimate`、`/api/console/playground/image|video`、`/api/v1/images/generations`、`/api/v1/videos/generations` 均先精确匹配 `models.id`，未命中再不区分大小写匹配 `api_aliases_json` 与 `upstream_model_id`，无缝兼容标准 ID、上游原名与旧版 `prism-*` ID。
3. **轨道一（定向模型资源包防倒挂优先，`billingMode = 'quota'`）**：
   - 机构定向额度账本表 `org_quota_buckets` 按 `bucket_key`（`image_lite` / `image_pro` / `image_all` / `video_lite` / `video_fast` / `video_all`）独立存储 `remaining` 与 `frozen`。
   - 调用某模型时，按该模型 `quotaMultipliers[resolution]` 向上取整折算标准单位（`required_quota_units = ceil(quantity * multiplier)`），**仅匹配 `allowedModels` 明确包含该 `model.id`（或 `"*"`）的定向桶，并按最窄适用范围优先扣减/冻结**（严防低价入门包抵扣高价旗舰模型倒挂！）。
   - 视频异步完成按实际秒数折算结算，多冻结部分或失败全额原子退回原 `bucket_key`；无匹配且充足的定向包时自动无缝切换轨道二余额扣费。
4. **轨道二（钱包分余额兜底，`billingMode = 'balance'`）**：
   - `unit_adjusted_cents` 取自 `pricingMatrix[resolution]`（视频按 `withAudio ? audio : silent`），`total_cents = ceil(unit_adjusted_cents * quantity * discount_bps / 10000)`。

---

## 3. 公共与商城接口（`/api/health`, `/api/public/*`）

### `GET /api/health`
返回 `{ status: "ok", service: "prismforge-ai", db: "ok", timestamp }`。

### `GET /api/public/config`
返回 `{ siteName: "星映工坊 AstraFrame AI", allowDemoAccounts: boolean, allowSandboxPay: boolean, mode: string, redeemOnly: boolean, redeem_only: boolean, redeemShop: { shopName, buyUrl, tip }, redeem_shop }`（生产模式 `NODE_ENV=production` 默认 `REDEEM_ONLY_MODE=true`，彻底关闭站内支付通道）。

### `GET /api/public/store`（商城首页聚合接口）
返回 `{ config, redeemOnly, redeem_only, redeemShop, redeem_shop, catalogVersion, lastSyncedAt, models, products, paymentMethods }`：
- 当 `redeemOnly === true` 时，`paymentMethods` 中 `epay`/`qrcode`/`bank_transfer`/`bankTransfer`/`sandbox` 全部返回 `enabled: false` 且不暴露任何银行账号/收款码，仅启用 `card_redeem` / `cardRedeem`（含 `shopName`, `buyUrl`, `purchaseUrl`, `tip`）；
- 每个 `products` 商品新增 `buyUrl` / `buy_url`（优先取商品自身 `buy_url`，留空自动回落全站 `redeemShop.buyUrl`；管理端额外透出 `customBuyUrl` 便于单品编辑）。
- `models`：已上架 10 款真实模型列表（7 款 GPT 生图 + 3 款 Veo 3.1 视频，每项含 `id, name, unit_type, unitType, endpoint, price_per_unit_cents, unit_label, description, badge, avg_latency_sec, supported_resolutions, supportedResolutions, default_resolution, resolution_multipliers, pricingMatrix, pricing_matrix, supportsAudio, supports_audio, quotaMultipliers, quota_multipliers, apiAliases, api_aliases, channelReady, channel_ready, features, min_quantity, max_quantity, sales_count, sort_order, status`；绝不泄露上游 URL/Key/成本价）。
- `products`：已上架 9 款防倒挂商城套餐商品列表（3 款 `image_pack` + 3 款 `video_pack` + 3 款 `balance_pack`），每项含明确适用真实模型绑定明细：
```json
{
  "id": "prod_vid_300",
  "sku": "PF-VID-300",
  "name": "Veo 3.1 Fast 商业视频包 · 120 秒",
  "subtitle": "适用 Veo 3.1 Lite / Veo 3.1 Fast，折合 ¥1.067/秒",
  "product_type": "video_pack",
  "price_cents": 12800,
  "original_price_cents": 14400,
  "grant_balance_cents": 0,
  "grant_image_units": 0,
  "grant_video_seconds": 120,
  "allowedModels": ["veo-3.1-lite", "veo-3.1-fast"],
  "allowed_models": ["veo-3.1-lite", "veo-3.1-fast"],
  "allowedModelNames": ["Veo 3.1 Lite", "Veo 3.1 Fast"],
  "allowed_model_names": ["Veo 3.1 Lite", "Veo 3.1 Fast"],
  "allowedModelItems": [
    { "id": "veo-3.1-lite", "name": "Veo 3.1 Lite", "unitType": "video", "unit_type": "video" },
    { "id": "veo-3.1-fast", "name": "Veo 3.1 Fast", "unitType": "video", "unit_type": "video" }
  ],
  "allowed_model_items": [
    { "id": "veo-3.1-lite", "name": "Veo 3.1 Lite", "unitType": "video", "unit_type": "video" },
    { "id": "veo-3.1-fast", "name": "Veo 3.1 Fast", "unitType": "video", "unit_type": "video" }
  ],
  "quotaBucket": "video_fast",
  "quota_bucket": "video_fast",
  "badge": "热门推荐",
  "features": ["..."],
  "sales_count": 0,
  "sort_order": 50,
  "enabled": true
}
```
- `paymentMethods`（仅暴露已启用收款方式与公开引导信息，零密钥泄露）：
```json
{
  "epay": { "enabled": false, "alipayEnabled": true, "wxpayEnabled": true },
  "qrcode": { "enabled": false, "alipayQrUrl": "", "wxpayQrUrl": "", "tip": "" },
  "bank_transfer": { "enabled": true, "bankName": "...", "accountName": "...", "accountNumber": "...", "tip": "..." },
  "card_redeem": { "enabled": true, "purchaseUrl": "", "tip": "..." },
  "sandbox": { "enabled": false }
}
```

### `GET /api/public/models` / `GET /api/public/packages` / `POST /api/public/estimate`
- `GET /api/public/store`、`GET /api/public/models` 与 `GET /api/v1/models` 严格仅返回当前 `status = 'active'` 在售模型，并新增返回目录变动探测字段：`catalogVersion` / `catalog_version`（16 位在售目录指纹哈希）与 `lastSyncedAt` / `last_synced_at`（最近一次上游同步 UTC 时间或 `null`）；套餐与 `quotaBuckets` 中的 `allowedModels` / `allowedModelNames` / `allowedModelItems` 在客户侧严格只展示当前在售 `active` 模型。
- `POST /api/public/estimate` 请求体新增可选 `withAudio` / `with_audio`（默认 `true`），返回 `with_audio`、`withAudio`、`required_quota_units`、`recommended_billing_mode: 'quota' | 'balance'`、`matched_bucket`、`available_quota_units`。

---

## 4. 认证与账户资产字段（`/api/auth/*` 与 `/api/admin/auth/login`）

- 全部 V1 认证路由保持兼容（`csrf`, `register`, `login`, `me`, `logout`, `logout-all`, `change-password`, `2fa/setup`, `2fa/verify`, `2fa/disable`）。
- **专属运营中心登录 `POST /api/admin/auth/login`**：
  - 请求体：`{ email, password, totp_code? }`
  - 与 `/api/auth/login` 共用 IP+账号双维度防爆破限流/锁定（`429`）、`scrypt` 恒定时间比对与 RFC 6238 TOTP 2FA 校验；
  - **严格角色前置门禁**：仅当 `user.role === 'admin'` 且账号状态正常时才签发 `pf_session`（`HttpOnly; SameSite=Lax; Path=/`；生产带 `Secure`）与 `pf_csrf` Cookie 并返回 `200 { user, org, organization, csrfToken }`；
  - 账号不存在、密码错误或为普通客户账号（`role !== 'admin'`）时统一返回泛化 `401 INVALID_CREDENTIALS`（`账号或密码错误，或无运营访问权限`），绝不签发任何 Cookie，并写入脱敏审计日志 `admin.login_failed` / `admin.login_success`。
- `organization` / `org` 对象及 `GET /api/auth/me`、`GET /api/console/overview`、`GET /api/billing/summary`、`GET /api/v1/account/balance` 统一返回：
  - `image_quota_remaining` / `imageQuotaRemaining`（全桶图片额度汇总）
  - `video_seconds_remaining` / `videoSecondsRemaining`（全桶视频秒数汇总）
  - `video_seconds_frozen` / `videoSecondsFrozen`（全桶视频冻结汇总）
  - `quotaBuckets` / `quota_buckets`: `Array<{ id, bucketKey, bucket_key, bucketLabel, bucket_label, unitType, unit_type, allowedModels, allowed_models, allowedModelNames, allowed_model_names, allowedModelItems, allowed_model_items, remaining, frozen, totalGranted, total_granted }>`（各定向资源包明细，每项附带具体模型数组 `allowedModelItems: Array<{ id, name, unitType, unit_type }>`）
- `POST /api/console/playground/video` 与 `POST /api/v1/videos/generations` 支持可选参数 `withAudio` / `with_audio`（默认 `true`），并在响应与任务详情中返回 `with_audio`、`withAudio`、`quota_bucket`、`quotaBucket`。
- `POST/PATCH /api/admin/models` 新增支持编辑 `pricingMatrix`（兼容 `pricing_matrix`）、`supportsAudio`（兼容 `supports_audio`）、`supportedResolutions`（兼容 `supported_resolutions`）、`quotaMultipliers`（兼容 `quota_multipliers`）、`apiAliases`（兼容 `api_aliases`）。
- `POST/PATCH /api/admin/store-products` 新增支持编辑 `allowedModels`（兼容 `allowed_models`）、`quotaBucket`（兼容 `quota_bucket`）。

---

## 5. 控制台、体验室与双轨计费（`/api/console/*`, `/api/billing/*`）

- `GET /api/console/overview`：`organization` 与 `kpis` 均包含 `image_quota_remaining`/`imageQuotaRemaining`、`video_seconds_remaining`/`videoSecondsRemaining`、`video_seconds_frozen`/`videoSecondsFrozen`。
- `POST /api/console/playground/image` 与 `POST /api/console/playground/video`：
  - 支持超长影视分镜剧本提示词：`prompt` 最长 **`32,000`** 字符、`negative_prompt` 最长 **`4,000`** 字符（视频 `duration_seconds`: `2~30` 秒）；
  - 返回 `job`（含 `billing_mode` / `billingMode`: `'quota' | 'balance'`、`quota_units_used`、`quota_units_frozen`、`quota_units_refunded`）及最新 `balance_cents`、`frozen_cents`、`image_quota_remaining`、`imageQuotaRemaining`、`video_seconds_remaining`、`videoSecondsRemaining`、`video_seconds_frozen`、`videoSecondsFrozen`。
- `GET /api/billing/summary`：新增 `image_quota_remaining` / `imageQuotaRemaining`、`video_seconds_remaining` / `videoSecondsRemaining`、`video_seconds_frozen` / `videoSecondsFrozen`。
- `GET /api/billing/ledger`：每条新增 `billing_mode`、`quota_delta`、`quota_unit`；支持新流水类型：`topup_epay`, `topup_qrcode`, `quota_grant`, `quota_image_charge`, `quota_image_refund`, `quota_video_freeze`, `quota_video_charge`, `quota_video_refund`。
- **纯激活码模式（`REDEEM_ONLY_MODE=true`，生产默认开启）**：
  - `POST /api/billing/orders`、`POST /api/billing/orders/:id/sandbox-pay`、`GET/POST /api/billing/notify/epay` 均严格返回 **`HTTP 403 PAYMENT_CHANNEL_DISABLED`**；
  - `POST /api/billing/redeem`：支持全类型激活码（绑定商城定向生图包 / 定向视频包 / 余额充值包 / 自定义余额），`BEGIN IMMEDIATE` 原子防并发抢兑，返回 `{ ok, code, productId, productName, productType, creditedCents, credit_cents, grantImageUnits, grantVideoSeconds, quotaBucket, allowedModels, allowedModelItems, balanceAfterCents, balance_cents, imageQuotaRemaining, videoSecondsRemaining, quotaBuckets }`（同时提供 snake_case 别名）；
  - `GET /api/billing/redemptions`：返回当前用户/机构历史激活码核销记录 `{ redemptions }`（严格 `org_id` 隔离）。
- `POST /api/billing/orders`（仅在 `REDEEM_ONLY_MODE=false` 测试/兼容模式下开放）：
  - 请求体（兼容 camelCase 与 snake_case）：
    ```json
    {
      "product_id": "prod_img_1000",
      "package_id": "pkg-growth",
      "amount_cents": 10000,
      "payment_channel": "epay_alipay | epay_wxpay | qrcode_alipay | qrcode_wxpay | bank_transfer | sandbox",
      "external_trade_no": "202612042200...",
      "bank_reference": "CMB-...",
      "payer_note": "备注信息"
    }
    ```
    （同时兼容 `productId`, `packageId`, `customAmountCents`, `paymentChannel`, `payment_method`, `externalTradeNo`, `payerNote`）
  - 规则：
    - 当 `ALLOW_SANDBOX_PAY=false` 且渠道为 `sandbox` / `sandbox_pay` 时返回 `403 SANDBOX_DISABLED`；
    - 当选择 `epay_alipay` / `epay_wxpay` 且管理员已配置启用易支付网关时，服务端生成标准签名支付链接返回 `{ order, pay_url, payUrl }`；
    - 当选择 `qrcode_alipay` / `qrcode_wxpay` 或 `bank_transfer` 时需填写交易单号/回单号（至少 4 位），创建 `pending` 订单由管理员审核发货。
- `GET /api/billing/orders/:id`：查询单笔订单状态（供收银台轮询易支付到账状态，严格 `org_id` 隔离）。
- `GET /api/billing/notify/epay` & `POST /api/billing/notify/epay`：易支付异步通知回调（公开入口，严格恒定时间验证签名 + 核对 `money` 与订单 `amount_cents` 完全一致 + `BEGIN IMMEDIATE` 幂等发货，成功返回纯文本 `success`）。

### 5.5 批量并发做图工厂（Batch Studio，`/api/console/batches/*`）
> 全套路由强制 `requireSession` 会话鉴权 + 写操作强制 Double-Submit CSRF + 严格 `org_id` 多租户隔离（跨机构访问返回 `404 BATCH_NOT_FOUND`）；专属 JSON Body 限额提升至 **`1MB`** 以容纳 200 条长提示词（其他路由仍维持 `256KB`）。

- **`POST /api/console/batches`**（支持 `Idempotency-Key` 幂等防重复建批）：
  - 请求体（兼容 camelCase / snake_case）：
    ```json
    {
      "title": "TikTok 装饰画跑量批次",
      "modelId": "gpt-image-2",
      "resolution": "1024x1024",
      "aspect_ratio": "9:16",
      "reference_asset_ids": ["fas_xxxx", "fas_yyyy"],
      "style": "studio",
      "negativePrompt": "",
      "concurrency": 10,
      "prompts": ["prompt 1", "prompt 2"],
      "promptsText": "可选：按换行拆分的多行文本（与 prompts 二选一）"
    }
    ```
    （`prompts` 经去空行后需 `1~200` 条、每条 `1~32,000` 字；`negativePrompt` `<= 4,000` 字；`concurrency` 整数 `1~50`，默认 `10`；`aspect_ratio`/`aspectRatio` 可选 `'1:1' | '9:16' | '16:9' | '3:4' | '4:3'`，默认 `'1:1'`；`reference_asset_ids`/`referenceAssetIds` 最多 `3` 个，严格校验全部归属当前租户 `flow_assets`（跨租户返回 `403 ASSET_FORBIDDEN`，不存在返回 `400 ASSET_NOT_FOUND`）；有参考图时自动经上游 `POST /v1/images/edits` `multipart/form-data` 真实垫图并发生成；校验账户至少具备跑 1 张的积分或适用定向图片额度，否则返回 `402 INSUFFICIENT_BALANCE`）。
  - 响应：**`HTTP 202`** `{ batch, items, idempotent_replay?: boolean }`（`< 100ms` 秒返，云端受控并发 Worker Pool 异步执行，单张优先原子扣减定向图片包、失败自动重试 1 次且仍失败 100% 原子全额退费、积分中途耗尽安全停跑剩余项绝不为负）。
- **`GET /api/console/batches?limit=20`**：返回当前账户最近批量任务列表 `{ batches }`（`limit`: `1~100`，默认 `20`）。
- **`GET /api/console/batches/:id`**（`Cache-Control: no-store`）：返回当前批次详情 `{ batch, items }`：
  - `batch` 同时提供 camelCase 与 snake_case 字段：`id`, `orgId`/`org_id`, `userId`/`user_id`, `title`, `modelId`/`model_id`, `modelName`/`model_name`, `resolution`, `aspectRatio`/`aspect_ratio`, `referenceAssetIds`/`reference_asset_ids`, `referenceAssets`/`reference_assets`（数组项含 `id`, `name`, `thumbUrl`, `url`）, `style`, `negativePrompt`/`negative_prompt`, `concurrency`, `totalItems`/`total_items`, `completedItems`/`completed_items`, `succeededItems`/`succeeded_items`, `failedItems`/`failed_items`, `cancelledItems`/`cancelled_items`, `status` (`queued` | `running` | `completed` | `partial_failed` | `failed` | `cancelled`), `estimatedUnitCostCents`/`estimated_unit_cost_cents`, `totalChargedCents`/`total_charged_cents`, `totalQuotaUsed`/`total_quota_used`, `createdAt`/`created_at`, `updatedAt`/`updated_at`, `completedAt`/`completed_at`。
  - `items` 每项含：`id`, `batchId`/`batch_id`, `seq`, `prompt`, `status` (`queued` | `running` | `succeeded` | `failed` | `cancelled`), `attempts`, `jobId`/`job_id`, `filename`, `mediaUrl`/`media_url`（稳定 6 小时桶签名无损原图 `/api/media/:jobId/:filename?exp=...&sig=...`）, `thumbUrl`/`thumb_url`（极速 WebP 缩略图 `...&variant=thumb&w=480`）, `width`, `height`, `sizeBytes`/`size_bytes`, `billingMode`/`billing_mode` (`quota` | `balance` | `none`), `quotaBucket`/`quota_bucket`, `quotaUnitsUsed`/`quota_units_used`, `costCents`/`cost_cents`, `errorMessage`/`error_message`, `startedAt`/`started_at`, `completedAt`/`completed_at`。
- **`POST /api/console/batches/:id/cancel`**：原子取消当前批次所有尚未开始的 `queued` 项（不扣费，保留已成功成品），返回 `200 { batch, items }`。
- **`POST /api/console/batches/:id/retry-failed`**：仅将当前批次中 `failed` / `cancelled` 项重置为 `queued` 并重新拉起并发执行（已成功项不重复扣费），返回 **`HTTP 202`** `{ batch, items, retriedCount, retried_count }`。
- **`GET /api/console/batches/:id/download-zip`**：实时构建零依赖标准 ZIP（含全部已成功且磁盘存在的 PNG 文件 + 带 UTF-8 BOM 且防 Excel 公式注入的 `manifest.csv`），返回 `200`、`Content-Type: application/zip`、`Content-Disposition: attachment; filename="prismforge-batch-<id>.zip"`、`Cache-Control: private, no-store`；若暂无成功图片返回 `400 NO_SUCCEEDED_IMAGES`。

### 5.6 受控媒体分发、WebP 极速缩略图与浏览器强缓存（`/api/media/:jobId/:filename`）
- **稳定签名窗口**：所有受控媒体签名（`getStableMediaExpiry`）按 6 小时整点桶对齐（剩余有效期恒在 6~12 小时），保证同一窗口内同一资产的 `url`/`mediaUrl` 与 `thumbUrl` 恒定不变，充分激活浏览器缓存与 `ETag`。
- **多资产归属扩展**：`:jobId` 目录段除 `jobs.id` 外，自动兼容 `flow_assets.storage_dir`（素材原图/提取尾帧）与 `flow_exports.output_dir`（导出 MP4 与 ZIP 分镜包；`.zip` 后缀仅对 `flow_exports` 记录放行，普通 `jobs`/`flow_assets` 严禁放行 `.zip` 与 `.svg`），统一执行完全相同的三合一鉴权（有效 HMAC 签名 / 同租户或运营会话 / 同租户有效 Bearer Key）与 `realpath` 位于 `mediaDir` 内的路径遍历防护；大体积 MP4 / ZIP 响应附带 `X-Accel-Buffering: no`。
- **WebP 缩略图（`?variant=thumb&w=320|480|720`）**：
  - 严格保留原有路径遍历防护与三合一鉴权（有效签名 / 同租户或运营会话 / 同租户有效 API Key；跨租户无签名返回 `403 MEDIA_FORBIDDEN`）；
  - 当 `variant=thumb` 且原图为 `.png`/`.webp`/`.jpg`/`.jpeg` 时，宽度 `w` 严格白名单校验（仅允许 `320 | 480 | 720`，其他任意值安全回落 `480` 防爆盘 DoS），调用 `sharp` 在原图同目录生成持久化原子缓存 `.thumb_<w>.webp` 并返回 `Content-Type: image/webp`（编码异常时自动优雅回落无损原图，绝不报 `500`）；
  - 原图请求（不带 `variant`）仍完整返回无损原始 PNG/MP4；携带 `?download=1` 时附带 `Content-Disposition: attachment`。
- **强缓存与 304 协商**：全部媒体响应返回 `ETag` 与 `Cache-Control: private, max-age=86400, immutable`，命中 `If-None-Match` 直接返回 **`HTTP 304 Not Modified`**；Playground 任务输出（`outputs[]`）、Flow 成片/素材与开放 API `/api/v1/images/generations` 同步附带 `thumbUrl` / `thumb_url`。

### 5.7 Flow 创作工作室全套接口（`/api/flow/*`）
> 全部路由强制 `requireSession` 会话鉴权，所有写操作（`POST` / `PATCH` / `PUT` / `DELETE`）强制 Double-Submit CSRF（`X-CSRF-Token`）与客户端价格篡改拦截，并严格按 `req.auth.orgId` 进行多租户隔离（越权访问统一返回 `403` / `404`）。错误响应统一沿用 `{ error: { code, message } }`。
> Body 限额：`/api/flow/assets/upload` 为 `11mb` raw binary/上传，`/api/flow/assets/extract-frame` 为 `10mb` JSON（用于客户端兜底尾帧 `fallback_image_base64`），其余 `/api/flow/*` 为 `1mb` JSON。

#### 项目管理（Projects）
- **`GET /api/flow/projects`**：返回 `{ projects: FlowProjectSummary[], ffmpegAvailable: boolean }`，每项含 `id`, `org_id`, `user_id`, `title`, `description`, `aspect_ratio`, `cover_url`（实时签名 URL 或 `null`）, `clip_count`, `asset_count`, `job_count`, `created_at`, `updated_at`。
- **`POST /api/flow/projects`**：新建 Flow 项目，请求体 `{ title (1~80 字), description? (<=400), aspect_ratio?: "16:9" | "9:16" | "1:1" | "4:3" | "3:4" (默认 "16:9"), settings_json? }`，返回 **`201`** `{ project }`。
- **`GET /api/flow/projects/:projectId`**：拉取项目完整工作区，返回 `{ project, jobs, assets, clips, exports, ffmpegAvailable }`：
  - `jobs`（按 `created_at DESC`）：含签名 `outputs[]`（每项含 `url` + `thumbUrl`）、`video_url`、`poster_url`、`project_id`、`flow_mode`、`stack_id`、`parent_job_id`、`is_favorite` 与解析后的 `params` 对象（含 `aspect_ratio`, `seed`, `camera_motion`, `shot_framing`, `start_frame_asset_id`, `end_frame_asset_id`, `ingredient_asset_ids`, `with_audio`, `degraded_fields`）；
  - `assets`：含实时签名 `url` 与 `thumbUrl`；
  - `clips`（按 `position ASC`）：含关联 `job` 的签名 `url`、`thumbUrl`、`posterUrl`、`prompt`、`model_name`；
  - `exports`（按 `created_at DESC`）：已成功项含签名 `downloadUrl`（`/api/media/:outputDir/:outputFilename?exp=...&sig=...&download=1`）。
- **`PATCH /api/flow/projects/:projectId`**：更新 `{ title?, description?, aspect_ratio?, cover_url?, settings_json? }`，返回 `200 { project }`。
- **`DELETE /api/flow/projects/:projectId`**：删除项目（级联清理 `flow_scene_clips` / `flow_exports`，素材 `project_id` 置空保留），返回 `200 { deleted: true }`。
- **`POST /api/flow/projects/:projectId/duplicate`**：复制项目元信息与时间轴分镜编排，返回 **`201`** `{ project }`。

#### 多模式生成、收藏、提示词扩写与剧本拆镜
- **`POST /api/flow/projects/:projectId/generate`**：
  - 请求体：`{ flow_mode: "text_to_video" | "frames_to_video" | "ingredients_to_video" | "create_image" | "extend" | "jump_to", model_id, prompt (1~32000), negative_prompt? (<=4000), aspect_ratio?, resolution?, duration_seconds? (2~30), with_audio?, fps? (8|16|24|30), count? (1~4, 默认 1), seed?, camera_motion?, shot_framing?, start_frame_asset_id?, end_frame_asset_id?, ingredient_asset_ids? (<=3), parent_job_id?, auto_add_to_scene?, insert_after_clip_id? }`。
  - 严格校验传入的所有 `asset_id` 归属当前租户，复用双轨防倒挂原子计费（定向包优先 → 钱包余额兜底），上游不支持的高级扩展字段自动降级并记录于 `degraded_fields`。
  - `create_image` 同步返回 **`201`**，视频模式异步入队返回 **`202`**，响应体统一为 `{ stack_id, jobs, degraded_fields, auto_added_clips, org }`（同批 `count` 共享 `stack_id`；`auto_add_to_scene=true` 时首条视频自动插入分镜时间轴并支持 `insert_after_clip_id`）。
- **`PATCH /api/flow/jobs/:jobId/favorite`**：切换收藏状态 `{ is_favorite: boolean }`，返回 `200 { job_id, is_favorite }`。
- **`POST /api/flow/prompt/enhance`**：免扣费电影级提示词扩写，请求体 `{ prompt, mode, cameraMotion?, shotFraming?, aspectRatio?, ingredients? }`，返回 `200 { enhancedPrompt, addedDirectives, notes }`。
- **`POST /api/flow/storyboard/breakdown`**：免扣费 AI 导演剧本拆镜（3~12 镜），请求体 `{ concept, shotCount, style?, aspectRatio?, ingredients? }`，返回 `200 { title, summary, shots }`。

#### 一致性素材库（Ingredients / Frames）与安全抽帧
- **`GET /api/flow/assets?project_id=...&category=...`**：查询当前租户素材列表，返回 `200 { assets }`。
- **`POST /api/flow/assets/upload`**（限流每分钟每租户最多 30 次，大小上限 `10MB`）：
  - 支持 raw binary（`Content-Type: image/png | image/jpeg | image/webp | application/octet-stream`，元数据经 `X-Asset-Name` URL 编码、`X-Asset-Category`、`X-Project-Id`、`X-Asset-Description` 透传）及兼容 multipart / JSON base64；
  - 严格三重安全校验：Magic Bytes 仅放行 PNG (`89 50 4E 47`) / JPEG (`FF D8 FF`) / WebP (`RIFF....WEBP`)，严禁 SVG / HTML / GIF（返回 `400`），经 `sharp(..., { limitInputPixels: 40_000_000 })` 重编码剥离 EXIF 后落盘并异步预热 480px WebP 缩略图，返回 **`201`** `{ asset }`。
- **`POST /api/flow/assets/from-job`**：从当前租户已有 `jobs` 或 `batch_items` 成品提升为 `flow_assets`（`{ job_id, output_index?, project_id?, name?, category?, description? }`），返回 **`201`** `{ asset }`。
- **`POST /api/flow/assets/extract-frame`**：从已成功视频任务抽取指定时间点或尾帧（`{ project_id?, job_id, timestamp_sec?: number | "last", name?, fallback_image_base64? }`）；优先调用服务端 `ffmpeg`（`shell: false` + `-protocol_whitelist file`），若本机未装 `ffmpeg` 则接受经 Magic Bytes + `sharp` 校验的 `fallback_image_base64` 或视频 `poster` 兜底，返回 **`201`** `{ asset, method: "ffmpeg" | "client_canvas" }`（无可用兜底时返回 `422`）。
- **`PATCH /api/flow/assets/:assetId`**：更新 `{ name?, category?, description? }`，返回 `200 { asset }`。
- **`DELETE /api/flow/assets/:assetId`**：删除素材记录并同步清理磁盘文件，返回 `200 { deleted: true }`。

#### Scenebuilder 分镜时间轴编排与导出引擎
- **`GET /api/flow/projects/:projectId/clips`**：按 `position ASC` 返回 `{ clips }`。
- **`POST /api/flow/projects/:projectId/clips`**：添加分镜（`{ job_id, output_index?, title?, duration_sec?, trim_start_sec?, trim_end_sec?, transition?: "cut" | "fade", notes?, insert_after_clip_id? }`），返回 **`201`** `{ clip }`。
- **`PATCH /api/flow/projects/:projectId/clips/:clipId`**：微调入出点与属性（严格校验 `0 <= trim_start_sec < trim_end_sec <= duration_sec`，越界返回 `400`），返回 `200 { clip }`。
- **`PUT /api/flow/projects/:projectId/clips/reorder`**：事务内按 `{ clip_ids: string[] }` 重排 `position = 0..n-1`，返回 `200 { clips }`。
- **`DELETE /api/flow/projects/:projectId/clips/:clipId`**：删除分镜片段，返回 `200 { deleted: true }`。
- **`POST /api/flow/projects/:projectId/exports`**：异步提交导出任务（`{ export_type: "mp4" | "zip", resolution?: "720p" | "1080p", aspect_ratio?, fps?: 24 | 30 }`，要求项目含 `1~30` 个分镜），返回 **`202`** `{ export }`：
  - `zip`：零依赖打包全部分镜原媒体文件 + `storyboard.json` + `script.md` 输出 `storyboard_pack.zip`；
  - `mp4`：服务端 FFmpeg 逐段裁切统一编码并无损 concat 输出 `scene_export.mp4`（未安装 `ffmpeg` 时明确置为 `failed` 并提示改用 ZIP 导出）。
- **`GET /api/flow/projects/:projectId/exports`**：返回 `{ exports, ffmpegAvailable }`。
- **`GET /api/flow/exports/:exportId`**：轮询单条导出任务进度与签名 `downloadUrl`，返回 `200 { export }`（跨租户严格 `404`）。

---

## 6. 开放 API（`/api/v1/*`，严格仅 Bearer `pf_live_...`）

> Body 限额：`/api/v1/images/generations`、`/api/v1/images/edits` 与 `/api/v1/videos/generations` 专属放宽至 **`15MB`** JSON 以容纳多张垫图/首尾帧 Base64 data URL（其余 `/api/v1/*` 保持 `256KB` 防 DoS）。

- `GET /api/v1/models`：返回 `{ object: "list", data, models }`，包含全站在售生图与生视频真实模型（每项均含 `id`、`name`、`unit_type`、`unitType`、`endpoint`（`/api/v1/images/generations` 或 `/api/v1/videos/generations`）、`pricing_matrix`/`pricingMatrix`、`supported_resolutions`/`supportedResolutions`、`supports_audio`/`supportsAudio`、`api_aliases`/`apiAliases`、`channel_ready`/`channelReady`）。
- `GET /api/v1/account/balance`：同时返回 `credits`（等于 `balance_cents`）、`frozen_credits`（等于 `frozen_cents`）、`balance_cents`、`frozen_cents`、`image_quota_remaining` / `imageQuotaRemaining`、`video_seconds_remaining` / `videoSecondsRemaining`、`video_seconds_frozen` / `videoSecondsFrozen` 与 `quotaBuckets` / `quota_buckets`（含 `allowedModelItems`）。
- **`POST /api/v1/images/generations`** 与同构别名 **`POST /api/v1/images/edits`**（支持真实多图垫图生图与竖版/横版画幅）：
  - 除原有 `model`、`prompt`（最长 `32,000` 字）、`negative_prompt`（最长 `4,000` 字）、`size`/`resolution`、`n`（1~8）、`style` 外，新增可选参数：
    - `aspect_ratio`：`'16:9' | '9:16' | '1:1' | '4:3' | '3:4'`（上游 `gpt-image-*` 自动映射为 `1536x1024` 横版 / `1024x1536` 竖版等原生尺寸，并以 `sharp` 精准回填实际生成图 `width`/`height`）；
    - `image`：单张参考图（合法 `data:image/(png|jpeg|webp);base64,...` `<= 10MB` 或同租户 `flow_assets.id`）；
    - `reference_images` / `images`：最多 `4` 张参考图数组（每项支持合法 PNG/JPEG/WebP data URL 或同租户 `asset_id`；严禁 SVG/HTML/GIF 返回 `400 UNSUPPORTED_IMAGE_FORMAT`/`INVALID_IMAGE_MAGIC_BYTES`、外链 URL 返回 `400 EXTERNAL_IMAGE_URL_FORBIDDEN`、单图超 10MB 返回 `413 IMAGE_TOO_LARGE`，全部经 Magic Bytes + `sharp` 重编码剥离 EXIF；跨租户 `asset_id` 严格返回 `403 ASSET_FORBIDDEN`，不存在返回 `400 ASSET_NOT_FOUND`）；
    - `camera_motion`、`shot_framing`、`seed`。
  - **真实上游 `/v1/images/edits` 路由**：当 `openai_compatible` 上游通道收到参考图时，服务端自动构造标准 `multipart/form-data`（多张 `image` Blob + `model` + `prompt` + `size` + `n`）直连上游 `POST /v1/images/edits`（`degraded_fields` 不含 `reference_images`）；仅当上游明确返回 `404`/`405` 时才平滑回落 JSON `/v1/images/generations` 并在响应中标记 `degraded_fields: ["reference_images"]`。
  - 响应附加 `aspect_ratio`、`credits_used`、`credits_after`、`billing_mode`/`billingMode`、`quota_bucket`/`quotaBucket`、`quota_units_used`、`degraded_fields`/`degradedFields` 及每张图的 `url` + `thumbUrl`/`thumb_url`。
- **`POST /api/v1/videos/generations`** & **`GET /api/v1/videos/tasks/:taskId`**：
  - 支持超长提示词（`prompt` 最长 **`32,000`** 字符、`negative_prompt` 最长 **`4,000`** 字符），新增可选参数：`aspect_ratio`/`aspectRatio`（`'16:9' | '9:16' | '1:1' | '4:3' | '3:4'`）、`first_frame_image` / `image`（单图 data URL 或同租户 `asset_id`）、`last_frame_image`、`reference_images` / `images`（最多 `3` 张）、`camera_motion`、`shot_framing`、`seed`（所有图片同样严格执行 PNG/JPEG/WebP 魔数 + `sharp` 清洗与多租户隔离，严禁 SVG/外链 SSRF，跨租户返回 `403 ASSET_FORBIDDEN`）。
  - 响应附加 `aspect_ratio`、`frozen_credits`、`credits_after`（轮询接口同步返回 `aspect_ratio`、`frozen_credits`、`credits_used`、`refunded_credits`、`degraded_fields`/`degradedFields`）。
  - **OpenAI 视频双协议通吃**：`openai_compatible` 视频渠道自动兼容 `/v1/videos/generations` 与标准 OpenAI Videos API（遇到 `404`/`405` 自动回退 `POST /v1/videos` → `GET /v1/videos/{id}` → 同源自动携带鉴权下载 `GET /v1/videos/{id}/content`，跨源签名链接自动剥离 `Authorization` 防密钥外泄），同步透传 `aspect`/`aspect_ratio`、`image`/`first_frame_image`、`images`/`reference_images` 并支持 400 分步剥离降级重试。

---

## 7. 超级管理员后台与开放管理 API（`/api/admin/*` 与 `/api/admin/v1/*`）

> 均支持「管理员 Session + CSRF」或「`Authorization: Bearer pf_admin_<32hex>`」。严禁 `pf_live_...` 客户密钥访问（返回 `403 FORBIDDEN_ADMIN_ONLY`）。

### 7.1 运营与利润大盘
- `GET /api/admin/overview`：`kpis` 新增 `estimated_cost_cents` / `estimatedCostCents`、`estimated_gross_profit_cents` / `estimatedGrossProfitCents`、`active_channels_count` / `activeChannelsCount`、`pending_orders_count` / `pendingOrdersCount`（同时保留原有字段）。

### 7.2 上游图片/视频 API 渠道接入中心、模型直拉与全自动同步
- `GET /api/admin/channels`：返回 `{ channels }`，每项包含 `id, name, channel_type, protocol, base_url, auth_header, auth_prefix, has_api_key, hasApiKey, api_key_mask, default_headers, request_template, response_mapping, discoveredModels, discovered_models, cost_per_unit_cents, weight, timeout_ms, enabled, auto_sync_enabled, autoSyncEnabled, sync_interval_sec, syncIntervalSec, model_filter_include, modelFilterInclude, model_filter_exclude, modelFilterExclude, last_sync_at, lastSyncAt, last_sync_summary, lastSyncSummary, last_test_status, last_test_latency_ms, last_test_message, last_tested_at, created_at, updated_at`（**永不回显明文 `api_key`**；默认 `timeout_ms = 120000`，上限 `300000`；默认 `auto_sync_enabled = true`、`sync_interval_sec = 60`，范围 `30~3600`）。
- `POST /api/admin/channels`：新建上游渠道（严格 SSRF 校验 `base_url`，`api_key` 使用 AES-256-GCM 加密存储，支持 `autoSyncEnabled`/`auto_sync_enabled`、`syncIntervalSec`/`sync_interval_sec`、`modelFilterInclude`/`model_filter_include`、`modelFilterExclude`/`model_filter_exclude` 与 `discoveredModels`；创建启用且开启自动同步的渠道时立即自动将模型同步上架至商城与生成台，响应附带可选 `syncReport`）。
- `PATCH /api/admin/channels/:id`：更新渠道配置（支持上述自动同步与过滤词字段；若渠道启用且开启自动同步，自动同步更新模型；若改为停用 `enabled = false`，立即切换备选渠道或软下架该渠道独享模型并联动刷新套餐）。
- `DELETE /api/admin/channels/:id`：删除渠道（立即切换备选渠道或软下架该渠道独享模型、解绑 `channel_id`/`fallback_channel_id` 并联动刷新套餐）。
- `POST /api/admin/channels/:id/sync`：立即执行单条渠道上游模型差量同步（新增自动上架、重现自动恢复、上游移除自动软下架 `inactive` 且保留历史外键与 `price_locked` 运营改价、联动防倒挂套餐），返回 `ChannelSyncReport`（含 `channelId, channelName, ok, httpStatus, latencyMs, discoveredCount, filteredOutCount, added, reactivated, deactivated, unchanged, summary, syncedAt`）。
- `POST /api/admin/channels/sync-all`：立即并发同步全部 `enabled = 1` 的上游渠道，返回 `SyncAllReport`（含 `syncedAt, totalChannels, successChannels, added, reactivated, deactivated, reports`）。
- `POST /api/admin/channels/fetch-models`：添加/编辑渠道时一键直拉上游模型列表（严格 SSRF 校验 + 安全手动重定向 + 按 `channelType`/`channel_type` 与白/黑名单关键词 `modelFilterInclude`/`modelFilterExclude` 自动过滤，视频渠道正式包含 `omni` 如 `Omni 1.2 Flash`）：
  - 请求体：`{ baseUrl, channelType?, channel_type?, modelFilterInclude?, model_filter_include?, modelFilterExclude?, model_filter_exclude?, protocol?, authHeader?, authPrefix?, apiKey?, channelId?, defaultHeaders?, timeoutMs? }`（若传 `channelId` 且未传新 `apiKey`，自动复用库内加密密钥；若未传 `channelType`/过滤词且传了 `channelId`，自动读取该渠道配置；拉取成功自动缓存至 `discovered_models_json`）。
  - 响应体：`{ ok, httpStatus, latencyMs, models: string[], filteredOutCount: number, endpointPathHint, sanitizedSummary }`。
- `POST /api/admin/channels/:id/test`：请求体 `{ prompt?, model?, mode?: "connectivity" | "generate" }`（`prompt` 最长 **`32,000`** 字符），执行严格 SSRF 校验的真实上游探测并落库，返回 `{ ok, httpStatus, latencyMs, extractedPreview, sanitizedSummary, testedAt }`。

### 7.2.5 运营后台专属「生图与视频实测台」（免扣费、零脏数据、视频异步 202 防网关超时）
- `POST /api/admin/playground/test`：运营专属免扣费生图/生视频实测（不扣减任何机构余额/额度，不写入 `orders`/`ledger_entries`/`jobs`，仅写入脱敏审计日志 `admin.playground_test`；支持最长 **15 分钟（900s）** 上游长视频渲染且轮询瞬断自动容错重试）：
  - 请求体：`{ mode: "image" | "video", targetType: "channel" | "model", channelId?, upstreamModel?, modelId?, prompt, negativePrompt?, resolution?, count?, durationSeconds?, fps?, style?, async? }`（`prompt`: 1~**32,000** 字、`negativePrompt`: <=**4,000** 字、`count`: 1~4、`durationSeconds`: **2~30** 秒、`fps`: 12~60；`async` 对视频默认 `true`，传 `false` 可兼容同步模式）。
  - 图像模式同步返回 `HTTP 200`（`async: false, status: "succeeded", progress: 100`）：
    ```json
    {
      "ok": true,
      "async": false,
      "status": "succeeded",
      "progress": 100,
      "stage": "生图完成",
      "testId": "admtest_...",
      "mode": "image",
      "latencyMs": 1240,
      "channelName": "gpt",
      "upstreamModel": "gpt-image-2",
      "providerSource": "channel",
      "media": [
        { "index": 0, "url": "/api/admin/playground/media/admtest_.../image_1.png", "mimeType": "image/png", "width": 1024, "height": 1024, "sizeBytes": 123456 }
      ],
      "sanitizedSummary": "运营实测生图成功（1 张，耗时 1240ms）"
    }
    ```
  - 视频模式默认秒级异步返回 **`HTTP 202`**（`< 100ms`，彻底规避 504/499 网关与浏览器断连）：
    ```json
    {
      "ok": true,
      "async": true,
      "testId": "admtest_...",
      "mode": "video",
      "status": "processing",
      "progress": 5,
      "stage": "已提交，正在连接上游视频渠道...",
      "latencyMs": 0,
      "channelName": "h3",
      "upstreamModel": "minimax-h3",
      "providerSource": "channel",
      "media": [],
      "sanitizedSummary": "视频实测任务已提交，后台正在异步渲染与轮询"
    }
    ```
- `GET /api/admin/playground/test/:testId`：运营异步视频实测任务轻量轮询接口（严格要求管理员认证，未登录 `401`、普通客户 `403`、`testId` 格式非法 `400 INVALID_TEST_ID`、任务不存在或超 24h 清理返回 `404 TEST_TASK_NOT_FOUND`，响应头带 `Cache-Control: no-store`）。返回 `{ ok, async: true, testId, mode, status: "processing" | "succeeded" | "failed", progress, stage, upstreamStatus?, upstreamTaskId?, latencyMs, channelName, upstreamModel, providerSource, media, sanitizedSummary, error? }`；成片就绪后 `media[0]` 含受控 MP4 `url`、`posterUrl` 与 `durationSeconds`，失败则 `ok: false` 并返回脱敏摘要（绝不泄露明文密钥或内网地址）。
- `GET /api/admin/playground/media/:testId/:filename`：受控运营实测媒体读取（严格要求管理员认证，正则与根目录前缀校验防路径遍历，支持视频 `Range` `206 Partial Content` 流式播放与 `Cache-Control: private, no-store`）。

### 7.3 模型商品上下架（支持绑定主/备上游渠道与自动同步锁价）
- `GET /api/admin/models`、`POST /api/admin/models`、`PATCH /api/admin/models/:id`：支持 `channel_id`、`upstream_model_id`、`fallback_channel_id`、`sales_count`、`sort_order`、`pricingMatrix`、`supportsAudio`、`quotaMultipliers`、`apiAliases`、`autoSynced`/`auto_synced`、`priceLocked`/`price_locked`；管理后台手动调整价格/定价矩阵/倍率时自动置 `price_locked = 1`，避免被上游自动同步覆盖。列表返回绑定渠道名称与成本分价 `channel_cost_per_unit_cents` 便于前台计算毛利率。

### 7.4 商城套餐包管理
- `GET /api/admin/store-products`
- `POST /api/admin/store-products`：`{ sku, name, subtitle?, product_type, price_cents, original_price_cents?, grant_balance_cents?, grant_image_units?, grant_video_seconds?, allowed_models?, quota_bucket?, buyUrl?, badge?, features?, sort_order?, enabled? }`（`buyUrl` 仅允许 `http://` / `https://` 或空字符串，禁止 `javascript:` 防 XSS）
- `PATCH /api/admin/store-products/:id`
- `DELETE /api/admin/store-products/:id`

### 7.5 外部发卡商城与收款配置
- `GET /api/admin/payment-configs`：返回 `{ configs, redeemOnly, redeem_only, redeemShop, redeem_shop }`（`card_redeem` 含 `shopName`, `buyUrl`, `purchaseUrl`, `tip`, `enabled`）。
- `PUT /api/admin/payment-configs`：支持简洁保存 `card_redeem` / `cardRedeem: { shopName?, buyUrl?, tip?, enabled? }`（严格校验 `buyUrl` 为 `http/https` 防 XSS），同步返回最新 `{ configs, redeemOnly, redeemShop }`。

### 7.6 激活码发卡中心（支持绑定套餐生码、外部商城 API 自动发码、筛选、作废与 TXT/CSV 导出）
- `GET /api/admin/codes?status=unused|redeemed|revoked|expired&productId=...&batchTag=...&q=...&limit=200`：筛选查询激活码台账，含套餐权益、在售适用模型、`redeemedOrgName`/`redeemedUserEmail` 等完整字段。
- `POST /api/admin/codes/batch`（同时支持 `POST /api/admin/v1/codes/batch` + `Bearer pf_admin_...` 给外部商城自动发码对接）：
  - 请求体：`{ count (1~500), productId?, amountCents? (兼容 value_cents >= 100), prefix?, expiresAt?, note? }`；
  - 返回 `201 { batchTag, batch_tag, codes }`（排除易混淆字符 `0/O/1/I/L` 的高熵前缀编码如 `PFIMG-XXXX-XXXX-XXXX`）。
- `POST /api/admin/codes/:id/revoke`：作废未核销激活码（已核销返回 `409 CODE_ALREADY_REDEEMED`），返回 `{ ok: true, code }`。
- `GET /api/admin/codes/export?format=txt|csv&status=unused&productId=...&batchTag=...&q=...`：`txt` 返回纯卡密每行一条（零多余表头，直接粘贴/导入外部商城）；`csv` 返回带 UTF-8 BOM 防 Excel 公式注入完整台账。
- `GET /api/admin/orders`：含商品信息（`product_id, product_name, product_type, grant_image_units, grant_video_seconds`）、`payment_channel`、`external_trade_no`、`payer_note`。
- `POST /api/admin/orders/:id/approve`：原子更新订单为 `paid` 并自动发放对应余额 / 图片张数额度 / 视频秒数额度 + 累加销量 + 写入账本与审计日志。
- `POST /api/admin/orders/:id/reject`：驳回待审核订单。

### 7.7 管理员开放 API 密钥管理
- `GET /api/admin/api-keys`：返回 `{ keys }`（仅含 `key_prefix`，永不返回明文/哈希）。
- `POST /api/admin/api-keys`：请求体 `{ name, scopes?, rate_limit_rpm? }`，返回 `201 { api_key, plain_key, plainKey }`（**明文仅此次返回一次**）。
- `DELETE /api/admin/api-keys/:id`：立即吊销。

### 7.8 客户治理、卡密与审计日志
- 保持原有 `/api/admin/orgs*`、`/api/admin/codes*`、`/api/admin/audit-logs` 全部兼容，`/api/admin/orgs` 同步展示客户的三项资产（余额、剩余图片张数、剩余视频秒数）。
