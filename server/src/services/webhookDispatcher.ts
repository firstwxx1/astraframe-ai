import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { execute, queryAll } from '../db/connection.js';
import { decryptSecret, generateId, hmacSha256Hex } from '../security/crypto.js';
import { validateOutboundUrl } from '../security/ssrf.js';

export interface WebhookRow {
  id: string;
  org_id: string;
  url: string;
  events_json: string;
  description: string;
  signing_secret_enc: string;
  status: 'active' | 'disabled';
  last_delivery_status: number | null;
  last_delivery_at: string | null;
  last_error: string | null;
  created_at: string;
}

export interface WebhookDeliveryResult {
  delivered: boolean;
  status_code: number | null;
  error: string | null;
  delivery_id: string;
  signature_header: string;
}

export async function sendSignedWebhook(
  db: DatabaseSync,
  config: AppConfig,
  webhook: WebhookRow,
  event: string,
  data: Record<string, unknown>
): Promise<WebhookDeliveryResult> {
  const deliveryId = generateId('whd');
  const timestampSec = Math.floor(Date.now() / 1000);
  const bodyStr = JSON.stringify({
    id: deliveryId,
    event,
    created_at: new Date().toISOString(),
    data,
  });

  const secret = decryptSecret(webhook.signing_secret_enc, config.appMasterKey);
  const sigHex = hmacSha256Hex(secret, `${timestampSec}.${bodyStr}`);
  const signatureHeader = `t=${timestampSec},v1=${sigHex}`;
  const now = new Date().toISOString();

  // 出站投递前再次严格执行 SSRF + DNS 解析校验，阻断 DNS 重绑定攻击
  const ssrf = await validateOutboundUrl(webhook.url, { requireDnsSuccess: true });
  if (!ssrf.allowed || !ssrf.normalizedUrl) {
    const errMsg = ssrf.reason || 'Webhook 地址被 SSRF 防护拦截';
    execute(
      db,
      'UPDATE webhooks SET last_delivery_status = NULL, last_delivery_at = ?, last_error = ? WHERE id = ?',
      now,
      errMsg,
      webhook.id
    );
    return {
      delivered: false,
      status_code: null,
      error: errMsg,
      delivery_id: deliveryId,
      signature_header: signatureHeader,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(ssrf.normalizedUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'PrismForge-Webhook/1.0',
        'X-PrismForge-Event': event,
        'X-PrismForge-Delivery': deliveryId,
        'X-PrismForge-Signature': signatureHeader,
      },
      body: bodyStr,
      redirect: 'error',
      signal: controller.signal,
    });

    const delivered = resp.status >= 200 && resp.status < 300;
    execute(
      db,
      'UPDATE webhooks SET last_delivery_status = ?, last_delivery_at = ?, last_error = ? WHERE id = ?',
      resp.status,
      now,
      delivered ? null : `目标端点返回 HTTP ${resp.status}`,
      webhook.id
    );
    return {
      delivered,
      status_code: resp.status,
      error: delivered ? null : `目标端点返回 HTTP ${resp.status}`,
      delivery_id: deliveryId,
      signature_header: signatureHeader,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : '网络请求超时或目标不可达';
    execute(
      db,
      'UPDATE webhooks SET last_delivery_status = NULL, last_delivery_at = ?, last_error = ? WHERE id = ?',
      now,
      message.slice(0, 240),
      webhook.id
    );
    return {
      delivered: false,
      status_code: null,
      error: message.slice(0, 240),
      delivery_id: deliveryId,
      signature_header: signatureHeader,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function dispatchOrgWebhooksAsync(
  db: DatabaseSync,
  config: AppConfig,
  orgId: string,
  event: string,
  data: Record<string, unknown>
): void {
  const hooks = queryAll<WebhookRow>(
    db,
    "SELECT * FROM webhooks WHERE org_id = ? AND status = 'active'",
    orgId
  );

  for (const hook of hooks) {
    let subscribed: string[] = [];
    try {
      subscribed = JSON.parse(hook.events_json) as string[];
    } catch {
      continue;
    }
    if (!subscribed.includes(event) && !subscribed.includes('*')) continue;
    void sendSignedWebhook(db, config, hook, event, data).catch(() => {
      // Delivery errors are already recorded on the webhook row
    });
  }
}
