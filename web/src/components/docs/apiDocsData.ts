import {
  getModelResolutions,
  getModelUnitLabel,
  getModelUnitPriceCents,
  isPerVideoModel,
} from '@/lib/format';
import type { ModelItem } from '@/types/api';

export type CodeLang = 'curl' | 'python' | 'node' | 'go';
export type WebhookLang = 'node' | 'python';

export type EndpointId =
  | 'models'
  | 'images-generations'
  | 'images-edits'
  | 'videos-generations'
  | 'videos-task'
  | 'account-balance';

export interface EndpointParam {
  name: string;
  location: 'Header' | 'Path' | 'Body';
  type: string;
  required: '必填' | '推荐' | '可选';
  constraint: string;
  description: string;
}

export interface EndpointDoc {
  id: EndpointId;
  index: number;
  shortLabel: string;
  method: 'GET' | 'POST';
  path: string;
  httpStatus: string;
  title: string;
  scope: string;
  limitNote?: string;
  modelCategory?: 'image' | 'video';
  summary: string;
  params: EndpointParam[];
  responseExample: string;
  snippets: Record<CodeLang, string>;
}

export interface ErrorCodeRow {
  http: string;
  tone: 'amber' | 'rose' | 'slate' | 'cyan';
  codes: string[];
  meaning: string;
  action: string;
}

export interface DocSectionLink {
  id: string;
  label: string;
  shortLabel: string;
}

export const PLACEHOLDER_API_KEY = 'pf_live_your_api_key';

export const DOC_SECTIONS: DocSectionLink[] = [
  { id: 'quickstart', label: '快速开始与在线联调', shortLabel: '快速开始' },
  { id: 'models', label: '1. 在售模型与积分速查', shortLabel: '模型速查' },
  { id: 'endpoints', label: '2. 统一核心接口文档', shortLabel: '核心接口' },
  { id: 'guides', label: '3. 安全规范与 Webhook', shortLabel: '安全 & 验签' },
  { id: 'errors', label: '4. 标准错误码与排障', shortLabel: '错误码' },
];

export const CODE_LANGS: Array<{ id: CodeLang; label: string }> = [
  { id: 'curl', label: 'cURL' },
  { id: 'python', label: 'Python' },
  { id: 'node', label: 'Node.js' },
  { id: 'go', label: 'Go' },
];

export function sanitizeApiKeyForSnippet(rawKey: string): string {
  const cleaned = rawKey.trim().replace(/[^A-Za-z0-9._-]/g, '');
  return cleaned || PLACEHOLDER_API_KEY;
}

export function isValidLiveApiKeyFormat(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  return /^pf_live_[0-9A-Za-z_-]{8,128}$/.test(trimmed);
}

function pickPreferredImageResolution(model: ModelItem | null): string {
  const list = getModelResolutions(model);
  if (model?.default_resolution && list.includes(model.default_resolution)) {
    return model.default_resolution;
  }
  return list[0] || '1024x1024';
}

function pickPreferredVideoResolution(model: ModelItem | null): string {
  const list = getModelResolutions(model);
  if (list.includes('1080p')) return '1080p';
  if (model?.default_resolution && list.includes(model.default_resolution)) {
    return model.default_resolution;
  }
  return list[0] || '720p';
}

export function buildApiEndpoints(options: {
  origin: string;
  apiKey: string;
  imageModel: ModelItem | null;
  videoModel: ModelItem | null;
}): EndpointDoc[] {
  const { origin, imageModel, videoModel } = options;
  const key = sanitizeApiKeyForSnippet(options.apiKey);

  const imgId = imageModel?.id || 'gpt-image-2';
  const imgName = imageModel?.name || '在售图像生成模型';
  const imgResList = getModelResolutions(imageModel);
  const imgRes = pickPreferredImageResolution(imageModel);
  const imgBaseDim = Number(imgRes.split('x')[0]) || 1024;
  const imgUnitCredits = imageModel ? getModelUnitPriceCents(imageModel, imgRes, true) : 15;
  const imgCount = 2;
  const imgCost = imgUnitCredits * imgCount;
  const imgBalanceAfter = Math.max(0, 50000 - imgCost);

  const vidId = videoModel?.id || 'veo-3.1-lite';
  const vidName = videoModel?.name || '在售视频生成模型';
  const vidResList = getModelResolutions(videoModel);
  const vidRes = pickPreferredVideoResolution(videoModel);
  const vidSupportsAudio = videoModel?.supports_audio !== false;
  const vidIsPerVideo = isPerVideoModel(videoModel);
  const vidUnitCredits = videoModel
    ? getModelUnitPriceCents(videoModel, vidRes, vidSupportsAudio)
    : 80;
  const vidDuration = 6;
  const vidFrozen = vidIsPerVideo ? vidUnitCredits : vidUnitCredits * vidDuration;
  const vidBalanceAfter = Math.max(0, 50000 - vidFrozen);

  const modelCatalogSamples: Array<Record<string, unknown>> = [];
  if (imageModel) {
    const matrix: Record<string, number> = {};
    for (const r of imgResList) {
      matrix[r] = getModelUnitPriceCents(imageModel, r, true);
    }
    modelCatalogSamples.push({
      id: imgId,
      name: imgName,
      unit_type: 'image',
      billing_unit: 'per_image',
      unit_label: '张',
      endpoint: '/api/v1/images/generations',
      supported_resolutions: imgResList,
      pricing_matrix: matrix,
    });
  }
  if (videoModel) {
    modelCatalogSamples.push({
      id: vidId,
      name: vidName,
      unit_type: 'video',
      billing_unit: videoModel.billing_unit || (vidIsPerVideo ? 'per_video' : 'per_second'),
      unit_label: getModelUnitLabel(videoModel),
      endpoint: '/api/v1/videos/generations',
      supports_audio: vidSupportsAudio,
      supported_resolutions: vidResList,
    });
  }
  const fallbackModelCatalogSample =
    modelCatalogSamples.length > 0
      ? modelCatalogSamples
      : [
          {
            id: imgId,
            name: imgName,
            unit_type: 'image',
            billing_unit: 'per_image',
            unit_label: '张',
            endpoint: '/api/v1/images/generations',
            supported_resolutions: imgResList,
          },
        ];

  const modelsResponse = JSON.stringify(
    {
      object: 'list',
      catalogVersion: 'cat_20261222_01',
      lastSyncedAt: '2026-12-22T12:00:00.000Z',
      data: fallbackModelCatalogSample,
      models: fallbackModelCatalogSample,
    },
    null,
    2,
  );

  const imageGenResponse = JSON.stringify(
    {
      job_id: 'job_8f4c12a9e0',
      model: imgId,
      status: 'succeeded',
      resolution: imgRes,
      aspect_ratio: '1:1',
      n: imgCount,
      unit_price_cents: imgUnitCredits,
      discount_bps: 10000,
      billing_mode: 'balance',
      quota_bucket: null,
      quota_units_used: 0,
      cost_cents: imgCost,
      credits_used: imgCost,
      balance_after_cents: imgBalanceAfter,
      credits_after: imgBalanceAfter,
      image_quota_remaining: 100,
      degraded_fields: [],
      idempotent_replay: false,
      data: [
        {
          index: 0,
          url: '/api/media/job_8f4c12a9e0/image_1.png?exp=1796340000&sig=...',
          thumb_url: '/api/media/job_8f4c12a9e0/image_1_thumb.webp?exp=1796340000&sig=...',
          filename: 'image_1.png',
          width: imgBaseDim,
          height: imgBaseDim,
        },
      ],
      created_at: '2026-12-22T10:15:00.000Z',
    },
    null,
    2,
  );

  const imageEditResponse = JSON.stringify(
    {
      job_id: 'job_edit_5c7d90a1',
      model: imgId,
      status: 'succeeded',
      resolution: imgRes,
      aspect_ratio: '9:16',
      n: 1,
      unit_price_cents: imgUnitCredits,
      discount_bps: 10000,
      billing_mode: 'quota',
      quota_bucket: 'image_lite',
      quota_units_used: 1,
      cost_cents: 0,
      credits_used: 0,
      balance_after_cents: 50000,
      credits_after: 50000,
      image_quota_remaining: 99,
      degraded_fields: [],
      idempotent_replay: false,
      data: [
        {
          index: 0,
          url: '/api/media/job_edit_5c7d90a1/image_1.png?exp=1796340000&sig=...',
          thumb_url: '/api/media/job_edit_5c7d90a1/image_1_thumb.webp?exp=1796340000&sig=...',
          filename: 'image_1.png',
          width: 1024,
          height: 1536,
        },
      ],
      created_at: '2026-12-22T10:18:00.000Z',
    },
    null,
    2,
  );

  const videoGenResponse = JSON.stringify(
    {
      task_id: 'job_vid_91c2b8',
      job_id: 'job_vid_91c2b8',
      model: vidId,
      status: 'queued',
      resolution: vidRes,
      aspect_ratio: '16:9',
      with_audio: vidSupportsAudio,
      requested_duration_seconds: vidDuration,
      unit_price_cents: vidUnitCredits,
      discount_bps: 10000,
      billing_mode: 'balance',
      quota_bucket: null,
      quota_units_frozen: 0,
      frozen_cents: vidFrozen,
      frozen_credits: vidFrozen,
      balance_after_cents: vidBalanceAfter,
      credits_after: vidBalanceAfter,
      video_seconds_remaining: 60,
      video_seconds_frozen: 0,
      idempotent_replay: false,
      created_at: '2026-12-22T10:20:00.000Z',
    },
    null,
    2,
  );

  const videoTaskResponse = JSON.stringify(
    {
      task_id: 'job_vid_91c2b8',
      job_id: 'job_vid_91c2b8',
      model: vidId,
      status: 'succeeded',
      progress: 100,
      resolution: vidRes,
      aspect_ratio: '16:9',
      with_audio: vidSupportsAudio,
      requested_duration_seconds: vidDuration,
      actual_duration_seconds: vidDuration,
      billing_mode: 'balance',
      frozen_cents: vidFrozen,
      frozen_credits: vidFrozen,
      actual_cost_cents: vidFrozen,
      credits_used: vidFrozen,
      refunded_cents: 0,
      refunded_credits: 0,
      degraded_fields: [],
      video_url: '/api/media/job_vid_91c2b8/video.mp4?exp=1796340000&sig=...',
      poster_url: '/api/media/job_vid_91c2b8/poster_frame.jpg?exp=1796340000&sig=...',
      error_message: null,
      created_at: '2026-12-22T10:20:00.000Z',
      completed_at: '2026-12-22T10:21:18.000Z',
    },
    null,
    2,
  );

  const balanceResponse = JSON.stringify(
    {
      org_id: 'org_astra_001',
      org_name: '星映商业创作工作室',
      credits: 50000,
      frozen_credits: 0,
      balance_cents: 50000,
      frozen_cents: 0,
      image_quota_remaining: 100,
      video_seconds_remaining: 60,
      video_seconds_frozen: 0,
      quota_buckets: [
        {
          bucketKey: 'image_lite',
          bucketLabel: `${imgName} 定向生图包`,
          unitType: 'image',
          allowedModels: [imgId],
          remaining: 100,
          frozen: 0,
        },
      ],
      discount_bps: 10000,
    },
    null,
    2,
  );

  return [
    {
      id: 'models',
      index: 1,
      shortLabel: '1. 模型清单',
      method: 'GET',
      path: '/api/v1/models',
      httpStatus: '200 OK',
      title: '实时查询全站在售生图与视频模型清单',
      scope: '任意有效 API Key',
      summary:
        '实时返回当前在售图像与视频模型的真实调用 ID、名称、分辨率积分矩阵与同步版本号（catalogVersion / lastSyncedAt），适合服务启动时或定时动态拉取模型目录，不消耗积分。',
      params: [
        {
          name: 'Authorization',
          location: 'Header',
          type: 'string',
          required: '必填',
          constraint: 'Bearer pf_live_...',
          description: '任意有效 API Key 均可访问，不要求特定 Scope；严禁传 Cookie。',
        },
      ],
      responseExample: modelsResponse,
      snippets: {
        curl: `curl -X GET "${origin}/api/v1/models" \\
  -H "Authorization: Bearer ${key}"`,
        python: `import requests

resp = requests.get(
    "${origin}/api/v1/models",
    headers={"Authorization": "Bearer ${key}"},
    timeout=15,
)
resp.raise_for_status()
catalog = resp.json()
print("catalogVersion:", catalog.get("catalogVersion"))
for m in catalog.get("data", []):
    print(f"[{m['unit_type']}] {m['id']} -> {m['endpoint']}")`,
        node: `const res = await fetch('${origin}/api/v1/models', {
  headers: { Authorization: 'Bearer ${key}' },
});
if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
const catalog = await res.json();
console.table(catalog.data.map((m) => ({ id: m.id, type: m.unit_type, endpoint: m.endpoint })));`,
        go: `package main

import (
	"fmt"
	"io"
	"net/http"
)

func main() {
	req, _ := http.NewRequest("GET", "${origin}/api/v1/models", nil)
	req.Header.Set("Authorization", "Bearer ${key}")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	fmt.Println(resp.Status, string(body))
}`,
      },
    },
    {
      id: 'images-generations',
      index: 2,
      shortLabel: '2. 文生图',
      method: 'POST',
      path: '/api/v1/images/generations',
      httpStatus: '200 OK',
      title: '同步生成图像（支持可选单图 / 多图参考）',
      scope: 'images:generate',
      limitNote: 'Body ≤ 15MB',
      modelCategory: 'image',
      summary:
        '同步生成 1~8 张商业级图像，按所选模型的分辨率积分矩阵一次性原子结算（优先抵扣适用定向生图包，失败不扣分）。支持直接传入单张 image 或最多 4 张 reference_images 垫图，强烈建议携带 Idempotency-Key。',
      params: [
        {
          name: 'Authorization',
          location: 'Header',
          type: 'string',
          required: '必填',
          constraint: 'Bearer pf_live_...',
          description: '需具备 images:generate 权限的 API Key。',
        },
        {
          name: 'Idempotency-Key',
          location: 'Header',
          type: 'string',
          required: '推荐',
          constraint: '8~128 字符',
          description: '每笔业务请求的唯一 UUID，网络超时重试将直接复用首次结果不二次扣分。',
        },
        {
          name: 'model',
          location: 'Body',
          type: 'string',
          required: '必填',
          constraint: '兼容别名 model_id',
          description: '在售生图模型 ID（见上方实时在售模型表）。',
        },
        {
          name: 'prompt',
          location: 'Body',
          type: 'string',
          required: '必填',
          constraint: '1~32000 字符',
          description: '正向画面提示词，支持中英文商业拍摄描述。',
        },
        {
          name: 'negative_prompt',
          location: 'Body',
          type: 'string',
          required: '可选',
          constraint: '≤ 4000 字符',
          description: '负向提示词，用于排除不需要的元素或瑕疵。',
        },
        {
          name: 'resolution',
          location: 'Body',
          type: 'enum',
          required: '可选',
          constraint: '1024x1024 | 1536x1536 | 2048x2048',
          description: '输出档位分辨率，省略时自动使用所选模型的默认分辨率。',
        },
        {
          name: 'aspect_ratio',
          location: 'Body',
          type: 'enum',
          required: '可选',
          constraint: '16:9 | 9:16 | 1:1 | 4:3 | 3:4',
          description: '画面宽高比，按比例自动换算实际像素尺寸。',
        },
        {
          name: 'n',
          location: 'Body',
          type: 'integer',
          required: '可选',
          constraint: '1~8，默认 1',
          description: '单次并发生成张数，总积分按 n 等比计算。',
        },
        {
          name: 'style',
          location: 'Body',
          type: 'string',
          required: '可选',
          constraint: '默认 studio（≤40 字符）',
          description: '画面渲染风格预设。',
        },
        {
          name: 'image / reference_images',
          location: 'Body',
          type: 'string | string[]',
          required: '可选',
          constraint: '合计最多 4 张（别名 images）',
          description:
            '可选参考图，仅支持 data:image/(png|jpeg|webp);base64,...（单张 ≤10MB）或同账号 fas_xxx。',
        },
        {
          name: 'shot_framing / camera_motion / seed',
          location: 'Body',
          type: 'string / int',
          required: '可选',
          constraint: 'seed: 0 ~ 2147483647',
          description: '景别（如 macro_detail）、机位语义与随机种子控制。',
        },
      ],
      responseExample: imageGenResponse,
      snippets: {
        curl: `curl -X POST "${origin}/api/v1/images/generations" \\
  -H "Authorization: Bearer ${key}" \\
  -H "Idempotency-Key: img_order_20261222_001" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${imgId}",
    "prompt": "极简奢华玻璃香水瓶商业棚拍，晨光折射与冰晶水波焦散光影，超清微距细节",
    "resolution": "${imgRes}",
    "aspect_ratio": "1:1",
    "n": ${imgCount}
  }'`,
        python: `import uuid, requests

resp = requests.post(
    "${origin}/api/v1/images/generations",
    headers={
        "Authorization": "Bearer ${key}",
        "Idempotency-Key": f"img_{uuid.uuid4().hex}",
    },
    json={
        "model": "${imgId}",
        "prompt": "极简奢华玻璃香水瓶商业棚拍，晨光折射与冰晶水波焦散光影，超清微距细节",
        "resolution": "${imgRes}",
        "aspect_ratio": "1:1",
        "n": ${imgCount},
    },
    timeout=120,
)
resp.raise_for_status()
result = resp.json()
print("job_id:", result["job_id"], "消耗积分:", result["credits_used"], "剩余积分:", result["credits_after"])
for item in result["data"]:
    print(item["index"], item["url"], f"{item['width']}x{item['height']}")`,
        node: `import crypto from 'node:crypto';

const res = await fetch('${origin}/api/v1/images/generations', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${key}',
    'Idempotency-Key': 'img_' + crypto.randomUUID(),
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    model: '${imgId}',
    prompt: '极简奢华玻璃香水瓶商业棚拍，晨光折射与冰晶水波焦散光影，超清微距细节',
    resolution: '${imgRes}',
    aspect_ratio: '1:1',
    n: ${imgCount},
  }),
});
const result = await res.json();
console.log(result.job_id, result.credits_used, result.data);`,
        go: `package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
)

func main() {
	payload, _ := json.Marshal(map[string]any{
		"model":        "${imgId}",
		"prompt":       "极简奢华玻璃香水瓶商业棚拍，晨光折射与冰晶水波焦散光影，超清微距细节",
		"resolution":   "${imgRes}",
		"aspect_ratio": "1:1",
		"n":            ${imgCount},
	})
	req, _ := http.NewRequest("POST", "${origin}/api/v1/images/generations", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer ${key}")
	req.Header.Set("Idempotency-Key", "img_go_20261222_001")
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	fmt.Println(resp.Status, string(body))
}`,
      },
    },
    {
      id: 'images-edits',
      index: 3,
      shortLabel: '3. 多图垫图 edits',
      method: 'POST',
      path: '/api/v1/images/edits',
      httpStatus: '200 OK',
      title: '多图垫图与商品 / 服装高保真还原',
      scope: 'images:generate',
      limitNote: 'Body ≤ 15MB · 1~4 张参考图',
      modelCategory: 'image',
      summary:
        '专为服装上身、商品换背景与多视角一致性还原设计的独立端点（与 /images/generations 同构）。支持传入 1~4 张 reference_images（或单张 image），仅接受合法 PNG/JPEG/WebP Base64 Data URL（单张 ≤10MB，严格魔数校验并剥离 EXIF）或同账号 Flow 素材 ID（fas_xxx），严禁外链 URL 与 SVG/HTML/GIF。',
      params: [
        {
          name: 'Authorization',
          location: 'Header',
          type: 'string',
          required: '必填',
          constraint: 'Bearer pf_live_...',
          description: '需具备 images:generate 权限的 API Key。',
        },
        {
          name: 'Idempotency-Key',
          location: 'Header',
          type: 'string',
          required: '推荐',
          constraint: '8~128 字符',
          description: '幂等防重放标识（与 /images/generations 命名空间隔离）。',
        },
        {
          name: 'model',
          location: 'Body',
          type: 'string',
          required: '必填',
          constraint: '兼容别名 model_id',
          description: '在售支持参考图编辑的图像模型 ID。',
        },
        {
          name: 'prompt',
          location: 'Body',
          type: 'string',
          required: '必填',
          constraint: '1~32000 字符',
          description: '描述需要保留的商品/服装细节以及目标模特、场景与光影。',
        },
        {
          name: 'reference_images',
          location: 'Body',
          type: 'string[]',
          required: '推荐',
          constraint: '1~4 张（兼容别名 images）',
          description:
            '多图垫图数组，每项为 data:image/(png|jpeg|webp);base64,...（≤10MB）或本账号 fas_xxx；不可传 http(s) 外链。',
        },
        {
          name: 'image',
          location: 'Body',
          type: 'string',
          required: '可选',
          constraint: '单张参考图',
          description: '单图垫图快捷字段（与 reference_images 合计不超过 4 张）。',
        },
        {
          name: 'aspect_ratio',
          location: 'Body',
          type: 'enum',
          required: '可选',
          constraint: '16:9 | 9:16 | 1:1 | 4:3 | 3:4',
          description: '电商竖版海报推荐使用 9:16 或 3:4。',
        },
        {
          name: 'resolution',
          location: 'Body',
          type: 'enum',
          required: '可选',
          constraint: '1024x1024 | 1536x1536 | 2048x2048',
          description: '清晰度档位，省略时默认取模型默认分辨率。',
        },
        {
          name: 'n',
          location: 'Body',
          type: 'integer',
          required: '可选',
          constraint: '1~8，默认 1',
          description: '单次出图张数，返回结果中附带 degraded_fields 提示兼容性信息。',
        },
      ],
      responseExample: imageEditResponse,
      snippets: {
        curl: `# 1) 本地 PNG/JPG/WebP 转 Data URL（≤10MB），也可直接传同账号 Flow 素材 ID（如 "fas_xxx"）
REF1="data:image/png;base64,$(base64 -w 0 garment_front.png)"
REF2="data:image/jpeg;base64,$(base64 -w 0 garment_detail.jpg)"

# 2) 调用 /api/v1/images/edits 多图垫图出图
curl -X POST "${origin}/api/v1/images/edits" \\
  -H "Authorization: Bearer ${key}" \\
  -H "Idempotency-Key: edit_garment_20261222_001" \\
  -H "Content-Type: application/json" \\
  -d "{
    \\"model\\": \\"${imgId}\\",
    \\"prompt\\": \\"时尚女模特身穿参考图同款针织外套，精准还原衣领剪裁、纽扣与袖口刺绣纹理，明亮北欧白昼影棚自然光，商业电商竖版海报\\",
    \\"aspect_ratio\\": \\"9:16\\",
    \\"n\\": 1,
    \\"reference_images\\": [\\"\${REF1}\\", \\"\${REF2}\\"]
  }"`,
        python: `import base64, mimetypes, uuid, requests

def to_data_url(path: str) -> str:
    mime = mimetypes.guess_type(path)[0] or "image/png"
    with open(path, "rb") as f:
        return f"data:{mime};base64,{base64.b64encode(f.read()).decode('ascii')}"

# 支持本地 PNG/JPG/WebP Data URL（≤10MB）或同账号 Flow 素材 ID（如 "fas_xxx"）
refs = [
    to_data_url("garment_front.png"),
    "fas_your_uploaded_detail_asset",
]

resp = requests.post(
    "${origin}/api/v1/images/edits",
    headers={
        "Authorization": "Bearer ${key}",
        "Idempotency-Key": f"edit_{uuid.uuid4().hex}",
    },
    json={
        "model": "${imgId}",
        "prompt": "时尚女模特身穿参考图同款针织外套，精准还原衣领剪裁、纽扣与袖口刺绣纹理，明亮北欧白昼影棚自然光，商业电商竖版海报",
        "aspect_ratio": "9:16",
        "n": 1,
        "reference_images": refs,  # 最多 4 张，严禁外链 URL
    },
    timeout=150,
)
resp.raise_for_status()
data = resp.json()
print("job_id:", data["job_id"], "消耗积分:", data["credits_used"], "降级字段:", data["degraded_fields"])`,
        node: `import crypto from 'node:crypto';
import fs from 'node:fs';

const toDataUrl = (filePath, mime = 'image/png') =>
  \`data:\${mime};base64,\${fs.readFileSync(filePath).toString('base64')}\`;

const res = await fetch('${origin}/api/v1/images/edits', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${key}',
    'Idempotency-Key': 'edit_' + crypto.randomUUID(),
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    model: '${imgId}',
    prompt: '时尚女模特身穿参考图同款针织外套，精准还原衣领剪裁、纽扣与袖口刺绣纹理，商业电商竖版海报',
    aspect_ratio: '9:16',
    n: 1,
    reference_images: [
      toDataUrl('garment_front.png', 'image/png'),
      'fas_your_uploaded_detail_asset',
    ],
  }),
});
const result = await res.json();
console.log(result.job_id, result.credits_used, result.data);`,
        go: `package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
)

func main() {
	// reference_images 支持 data:image/(png|jpeg|webp);base64,... 或同账号 fas_xxx 素材 ID
	payload, _ := json.Marshal(map[string]any{
		"model":        "${imgId}",
		"prompt":       "时尚女模特身穿参考图同款针织外套，精准还原衣领剪裁、纽扣与袖口刺绣纹理，商业电商竖版海报",
		"aspect_ratio": "9:16",
		"n":            1,
		"reference_images": []string{
			"fas_garment_front_asset",
			"fas_garment_detail_asset",
		},
	})
	req, _ := http.NewRequest("POST", "${origin}/api/v1/images/edits", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer ${key}")
	req.Header.Set("Idempotency-Key", "edit_go_20261222_001")
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	fmt.Println(resp.Status, string(body))
}`,
      },
    },
    {
      id: 'videos-generations',
      index: 4,
      shortLabel: '4. 视频生成',
      method: 'POST',
      path: '/api/v1/videos/generations',
      httpStatus: '202 Accepted',
      title: '提交异步视频生成任务（文生 / 首尾帧 / 参考图）',
      scope: 'videos:generate',
      limitNote: 'Body ≤ 15MB · 2~8 秒',
      modelCategory: 'video',
      summary:
        '提交 2~8 秒异步视频渲染任务（单段最长 8 秒封顶），同时支持文生视频、首尾帧图生视频与最多 3 张一致性参考图。提交时原子预冻结积分或定向视频时长包并立即返回 202 与 task_id，完成后按实际结果结算并自动退还差额（失败全额退还）。',
      params: [
        {
          name: 'Authorization',
          location: 'Header',
          type: 'string',
          required: '必填',
          constraint: 'Bearer pf_live_...',
          description: '需具备 videos:generate 权限的 API Key。',
        },
        {
          name: 'Idempotency-Key',
          location: 'Header',
          type: 'string',
          required: '推荐',
          constraint: '8~128 字符',
          description: '强烈建议传入唯一 UUID，防止重试导致重复创建任务与双冻结。',
        },
        {
          name: 'model',
          location: 'Body',
          type: 'string',
          required: '必填',
          constraint: '兼容别名 model_id',
          description: '在售视频模型 ID（按条固定计积分或按秒计积分见模型表）。',
        },
        {
          name: 'prompt',
          location: 'Body',
          type: 'string',
          required: '必填',
          constraint: '1~32000 字符',
          description: '正向视频镜头与动作提示词。',
        },
        {
          name: 'negative_prompt',
          location: 'Body',
          type: 'string',
          required: '可选',
          constraint: '≤ 4000 字符',
          description: '负向提示词，用于约束画面稳定性。',
        },
        {
          name: 'resolution',
          location: 'Body',
          type: 'enum',
          required: '可选',
          constraint: '360p | 720p | 1080p | 4K',
          description: '需在所选模型 supported_resolutions 范围内，否则返回 400 UNSUPPORTED_RESOLUTION。',
        },
        {
          name: 'aspect_ratio',
          location: 'Body',
          type: 'enum',
          required: '可选',
          constraint: '16:9 | 9:16 | 1:1 | 4:3 | 3:4',
          description: '视频画幅比例（横屏商业片推荐 16:9，短视频推荐 9:16）。',
        },
        {
          name: 'duration_seconds',
          location: 'Body',
          type: 'integer',
          required: '可选',
          constraint: '2~8 秒整数，默认 5',
          description: '目标生成时长，单段最长 8 秒封顶。',
        },
        {
          name: 'with_audio',
          location: 'Body',
          type: 'boolean',
          required: '可选',
          constraint: '默认 true',
          description: '是否生成原生同步音轨；部分模型关闭音轨享更低积分档位。',
        },
        {
          name: 'fps',
          location: 'Body',
          type: 'enum',
          required: '可选',
          constraint: '8 | 16 | 24 | 30，默认 24',
          description: '渲染帧率。',
        },
        {
          name: 'first_frame_image / last_frame_image',
          location: 'Body',
          type: 'string',
          required: '可选',
          constraint: '首帧兼容别名 image',
          description: '首帧 / 尾帧引导图，仅接受合法位图 Data URL（≤10MB）或本账号 fas_xxx。',
        },
        {
          name: 'reference_images',
          location: 'Body',
          type: 'string[]',
          required: '可选',
          constraint: '最多 3 张（别名 images）',
          description: '角色、服装或商品一致性参考图，仅接受合法 Data URL 或本账号 fas_xxx。',
        },
        {
          name: 'camera_motion / shot_framing / seed',
          location: 'Body',
          type: 'string / int',
          required: '可选',
          constraint: 'seed: 0 ~ 2147483647',
          description: '运镜轨迹（如 orbit_right）、景别与随机种子。',
        },
      ],
      responseExample: videoGenResponse,
      snippets: {
        curl: `curl -X POST "${origin}/api/v1/videos/generations" \\
  -H "Authorization: Bearer ${key}" \\
  -H "Idempotency-Key: vid_order_20261222_001" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${vidId}",
    "prompt": "黄昏现代玻璃建筑群无人机平滑推镜，金色余晖折射与电影宽银幕光晕",
    "resolution": "${vidRes}",
    "aspect_ratio": "16:9",
    "duration_seconds": ${vidDuration},
    "with_audio": ${vidSupportsAudio ? 'true' : 'false'},
    "fps": 24,
    "camera_motion": "dolly_in"
  }'`,
        python: `import uuid, requests

resp = requests.post(
    "${origin}/api/v1/videos/generations",
    headers={
        "Authorization": "Bearer ${key}",
        "Idempotency-Key": f"vid_{uuid.uuid4().hex}",
    },
    json={
        "model": "${vidId}",
        "prompt": "黄昏现代玻璃建筑群无人机平滑推镜，金色余晖折射与电影宽银幕光晕",
        "resolution": "${vidRes}",
        "aspect_ratio": "16:9",
        "duration_seconds": ${vidDuration},
        "with_audio": ${vidSupportsAudio ? 'True' : 'False'},
        "fps": 24,
        "camera_motion": "dolly_in",
        # 图生视频可按需附加:
        # "first_frame_image": "fas_start_frame_asset_id",
        # "last_frame_image": "fas_end_frame_asset_id",
        # "reference_images": ["fas_subject_asset_id"],  # 最多 3 张
    },
    timeout=30,
)
resp.raise_for_status()
task = resp.json()
print("task_id:", task["task_id"], "预冻结积分:", task["frozen_credits"])`,
        node: `import crypto from 'node:crypto';

const res = await fetch('${origin}/api/v1/videos/generations', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${key}',
    'Idempotency-Key': 'vid_' + crypto.randomUUID(),
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    model: '${vidId}',
    prompt: '黄昏现代玻璃建筑群无人机平滑推镜，金色余晖折射与电影宽银幕光晕',
    resolution: '${vidRes}',
    aspect_ratio: '16:9',
    duration_seconds: ${vidDuration},
    with_audio: ${vidSupportsAudio ? 'true' : 'false'},
    fps: 24,
    camera_motion: 'dolly_in',
    // 图生视频可按需传入 first_frame_image / last_frame_image / reference_images (最多 3 张)
  }),
});
const task = await res.json();
console.log(task.task_id, task.status, task.frozen_credits);`,
        go: `package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
)

func main() {
	payload, _ := json.Marshal(map[string]any{
		"model":            "${vidId}",
		"prompt":           "黄昏现代玻璃建筑群无人机平滑推镜，金色余晖折射与电影宽银幕光晕",
		"resolution":       "${vidRes}",
		"aspect_ratio":     "16:9",
		"duration_seconds": ${vidDuration},
		"with_audio":       ${vidSupportsAudio ? 'true' : 'false'},
		"fps":              24,
		"camera_motion":    "dolly_in",
	})
	req, _ := http.NewRequest("POST", "${origin}/api/v1/videos/generations", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer ${key}")
	req.Header.Set("Idempotency-Key", "vid_go_20261222_001")
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	fmt.Println(resp.Status, string(body))
}`,
      },
    },
    {
      id: 'videos-task',
      index: 5,
      shortLabel: '5. 查询视频任务',
      method: 'GET',
      path: '/api/v1/videos/tasks/:taskId',
      httpStatus: '200 OK',
      title: '轮询视频渲染进度与最终积分结算明细',
      scope: 'videos:generate',
      limitNote: '推荐 3~5 秒自适应退避轮询',
      modelCategory: 'video',
      summary:
        '查询异步视频任务状态（queued | processing | succeeded | failed）、实时进度、实扣积分、退还差额、视频签名下载链接与首帧封面 poster_url。推荐使用 3~5 秒自适应退避轮询，或配置 Webhook 接收 job.succeeded / job.failed 回调。',
      params: [
        {
          name: 'Authorization',
          location: 'Header',
          type: 'string',
          required: '必填',
          constraint: 'Bearer pf_live_...',
          description: '需具备 videos:generate 权限，仅允许查询本账户归属任务。',
        },
        {
          name: 'taskId',
          location: 'Path',
          type: 'string',
          required: '必填',
          constraint: '路径参数',
          description: 'POST /api/v1/videos/generations 返回的 task_id（如 job_vid_91c2b8）。',
        },
      ],
      responseExample: videoTaskResponse,
      snippets: {
        curl: `curl -X GET "${origin}/api/v1/videos/tasks/job_vid_91c2b8" \\
  -H "Authorization: Bearer ${key}"`,
        python: `import time, requests

task_id = "job_vid_91c2b8"
delay = 3.0  # 推荐 3~5 秒自适应退避轮询

while True:
    resp = requests.get(
        f"${origin}/api/v1/videos/tasks/{task_id}",
        headers={"Authorization": "Bearer ${key}"},
        timeout=15,
    )
    resp.raise_for_status()
    task = resp.json()
    print("status:", task["status"], "progress:", task["progress"])
    if task["status"] in ("succeeded", "failed"):
        print("video_url:", task.get("video_url"), "实扣积分:", task["credits_used"], "退还:", task["refunded_credits"])
        break
    time.sleep(delay)
    delay = min(5.0, delay + 0.5)`,
        node: `const taskId = 'job_vid_91c2b8';
let delayMs = 3000; // 推荐 3~5 秒自适应退避轮询

for (;;) {
  const res = await fetch(\`${origin}/api/v1/videos/tasks/\${taskId}\`, {
    headers: { Authorization: 'Bearer ${key}' },
  });
  if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
  const task = await res.json();
  if (task.status === 'succeeded' || task.status === 'failed') {
    console.log(task.status, task.video_url, task.poster_url, task.credits_used);
    break;
  }
  await new Promise((r) => setTimeout(r, delayMs));
  delayMs = Math.min(5000, delayMs + 500);
}`,
        go: `package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

func main() {
	delay := 3 * time.Second
	for {
		req, _ := http.NewRequest("GET", "${origin}/api/v1/videos/tasks/job_vid_91c2b8", nil)
		req.Header.Set("Authorization", "Bearer ${key}")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			panic(err)
		}
		var task map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&task)
		resp.Body.Close()

		status, _ := task["status"].(string)
		if status == "succeeded" || status == "failed" {
			fmt.Println("final:", status, "video:", task["video_url"])
			break
		}
		time.Sleep(delay)
		if delay < 5*time.Second {
			delay += 500 * time.Millisecond
		}
	}
}`,
      },
    },
    {
      id: 'account-balance',
      index: 6,
      shortLabel: '6. 账户余额',
      method: 'GET',
      path: '/api/v1/account/balance',
      httpStatus: '200 OK',
      title: '查询账户积分余额、定向算力包与专属系数',
      scope: 'billing:read',
      summary:
        '实时返回当前账户的可用积分（credits 与 balance_cents 1:1 整数等值）、冻结积分、剩余通用图片张数与视频时长、定向模型算力包明细（quota_buckets）及账户专属系数（discount_bps），只读不扣分。',
      params: [
        {
          name: 'Authorization',
          location: 'Header',
          type: 'string',
          required: '必填',
          constraint: 'Bearer pf_live_...',
          description: '需具备 billing:read 权限的 API Key。',
        },
      ],
      responseExample: balanceResponse,
      snippets: {
        curl: `curl -X GET "${origin}/api/v1/account/balance" \\
  -H "Authorization: Bearer ${key}"`,
        python: `import requests

resp = requests.get(
    "${origin}/api/v1/account/balance",
    headers={"Authorization": "Bearer ${key}"},
    timeout=15,
)
resp.raise_for_status()
acct = resp.json()
print(
    f"账户: {acct['org_name']} | 可用积分: {acct['credits']:,} | 冻结: {acct['frozen_credits']:,}",
    "定向算力包:", len(acct.get("quota_buckets", [])),
)`,
        node: `const res = await fetch('${origin}/api/v1/account/balance', {
  headers: { Authorization: 'Bearer ${key}' },
});
if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
const acct = await res.json();
console.log(acct.org_name, acct.credits, acct.frozen_credits, acct.quota_buckets);`,
        go: `package main

import (
	"fmt"
	"io"
	"net/http"
)

func main() {
	req, _ := http.NewRequest("GET", "${origin}/api/v1/account/balance", nil)
	req.Header.Set("Authorization", "Bearer ${key}")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	fmt.Println(resp.Status, string(body))
}`,
      },
    },
  ];
}

export const WEBHOOK_VERIFY_SNIPPETS: Record<
  WebhookLang,
  { filename: string; label: string; code: string }
> = {
  node: {
    filename: 'verifyWebhook.mjs',
    label: 'Node.js',
    code: `import crypto from 'node:crypto';

/**
 * 校验星映工坊 AstraFrame AI Webhook 请求签名（防篡改 + 5 分钟防重放 + 恒定时间比对）
 * 请求头：X-PrismForge-Signature: t=<unix_sec>,v1=<hmac_sha256_hex>
 */
export function verifyAstraFrameWebhook(rawBodyString, signatureHeader, signingSecret) {
  const parts = Object.fromEntries(
    (signatureHeader || '')
      .split(',')
      .map((pair) => pair.trim().split('='))
      .filter((kv) => kv.length === 2),
  );
  if (!parts.t || !parts.v1) return false;

  // 拒绝超过 5 分钟（300 秒）的重放请求
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', signingSecret)
    .update(\`\${parts.t}.\${rawBodyString}\`)
    .digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(parts.v1, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}`,
  },
  python: {
    filename: 'verify_webhook.py',
    label: 'Python',
    code: `import hashlib
import hmac
import time


def verify_astraframe_webhook(
    raw_body: bytes,
    signature_header: str,
    signing_secret: str,
    tolerance_seconds: int = 300,
) -> bool:
    """
    校验星映工坊 AstraFrame AI Webhook 请求签名（防篡改 + 5 分钟防重放 + 恒定时间比对）
    请求头：X-PrismForge-Signature: t=<unix_sec>,v1=<hmac_sha256_hex>
    """
    parts = {}
    for item in (signature_header or "").split(","):
        if "=" in item:
            k, v = item.strip().split("=", 1)
            parts[k] = v

    ts_raw, sig_v1 = parts.get("t"), parts.get("v1")
    if not ts_raw or not sig_v1:
        return False

    try:
        timestamp = int(ts_raw)
    except ValueError:
        return False

    if abs(int(time.time()) - timestamp) > tolerance_seconds:
        return False

    signed_payload = f"{ts_raw}.".encode("utf-8") + raw_body
    expected = hmac.new(
        signing_secret.encode("utf-8"),
        signed_payload,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, sig_v1)`,
  },
};

export const API_ERROR_CODES: ErrorCodeRow[] = [
  {
    http: '400',
    tone: 'amber',
    codes: [
      'VALIDATION_ERROR',
      'UNSUPPORTED_RESOLUTION',
      'EXTERNAL_IMAGE_URL_FORBIDDEN',
      'INVALID_IMAGE_MAGIC_BYTES',
      'CLIENT_PRICE_OVERRIDE_FORBIDDEN',
    ],
    meaning:
      '请求参数校验失败、所选模型不支持该分辨率、参考图传入外链 URL 或伪造位图/SVG/GIF，或请求体携带了禁止的计费字段。',
    action:
      '核对 GET /api/v1/models 返回的 supported_resolutions；参考图改传真实 PNG/JPEG/WebP Base64 Data URL 或本账号 fas_xxx；移除任何 *_cents / price 字段。',
  },
  {
    http: '401',
    tone: 'rose',
    codes: ['API_KEY_REQUIRED', 'API_KEY_INVALID'],
    meaning:
      '未携带 Authorization: Bearer pf_live_... 请求头（/api/v1/* 严禁使用浏览器 Cookie），或密钥无效、已禁用、已吊销。',
    action: '在「安全中心 → API Key」检查密钥状态并确认请求头格式为 Bearer pf_live_...。',
  },
  {
    http: '402',
    tone: 'amber',
    codes: ['INSUFFICIENT_BALANCE'],
    meaning: '当前模型无可用定向算力包，且账户可用通用积分不足以覆盖本次生成消耗。',
    action: '先调用 GET /api/v1/account/balance 核对余额，或前往兑换码中心补充积分 / 适用定向算力包。',
  },
  {
    http: '403',
    tone: 'rose',
    codes: [
      'INSUFFICIENT_SCOPE',
      'IP_NOT_ALLOWED',
      'API_KEY_MONTHLY_LIMIT_EXCEEDED',
      'ASSET_FORBIDDEN',
    ],
    meaning:
      'API Key 缺少对应 Scope、出口 IP 不在白名单、已触达单 Key 月积分上限，或引用了归属其他账号的参考素材。',
    action:
      '核对 API Key 权限勾选（images:generate / videos:generate / billing:read）、IP 白名单与月度限额；确保 fas_xxx 属于当前账户。',
  },
  {
    http: '404',
    tone: 'slate',
    codes: ['NOT_FOUND', 'MODEL_NOT_FOUND', 'TASK_NOT_FOUND'],
    meaning: '请求的接口路径、模型 ID 或视频任务 ID 不存在，或归属其他账户（跨账号严格隔离）。',
    action: '通过 GET /api/v1/models 核对最新在售模型 ID，或确认 task_id 由同一账户创建。',
  },
  {
    http: '409',
    tone: 'amber',
    codes: ['IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_IN_PROGRESS'],
    meaning:
      '同一 Idempotency-Key 携带了不同的请求参数（CONFLICT），或携带相同 Key 的上一笔请求仍在处理中（IN_PROGRESS）。',
    action:
      '修改请求参数时必须更换新的 UUID；遇到 IN_PROGRESS 可等待 1~2 秒后以原 Key 重试。',
  },
  {
    http: '413',
    tone: 'amber',
    codes: ['IMAGE_TOO_LARGE', 'PAYLOAD_TOO_LARGE'],
    meaning: '单张参考图体积超过 10MB，或整个 HTTP JSON 请求体超过 15MB 上限。',
    action: '先在本地压缩参考图（推荐长边 ≤2048px、WebP/JPEG）或先上传至 Flow 素材库后仅传 fas_xxx。',
  },
  {
    http: '429',
    tone: 'cyan',
    codes: ['RATE_LIMITED'],
    meaning: '触发该 API Key 配置的每分钟请求速率限制（RPM）。',
    action: '采用指数退避重试，或在安全中心按业务并发需求调高对应 API Key 的 RPM 限额。',
  },
  {
    http: '502',
    tone: 'rose',
    codes: ['UPSTREAM_GENERATION_FAILED'],
    meaning: '上游推理节点临时异常或内容安全拦截导致生成失败，系统已自动全额退还本次冻结积分 / 额度。',
    action: '检查提示词与参考图合规性后，使用新的 Idempotency-Key 稍后重试。',
  },
  {
    http: '504',
    tone: 'rose',
    codes: ['UPSTREAM_VIDEO_QUEUE_STALLED'],
    meaning: '上游视频渲染队列长时间无响应，系统已自动取消该任务并全额退还冻结积分 / 额度。',
    action: '可稍后使用新的 Idempotency-Key 重新提交，或切换至其他低负载在售视频模型。',
  },
];
