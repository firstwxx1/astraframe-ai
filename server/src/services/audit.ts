import type { DatabaseSync } from 'node:sqlite';
import { execute } from '../db/connection.js';
import { generateId } from '../security/crypto.js';
import { redactSensitiveData } from '../security/sanitize.js';

export interface AuditLogInput {
  orgId?: string | null;
  userId?: string | null;
  actorEmail?: string;
  actorType?: 'user' | 'api_key' | 'system' | 'anonymous';
  action: string;
  resourceType?: string;
  resourceId?: string;
  ipAddress?: string;
  userAgent?: string;
  status?: 'success' | 'failure';
  metadata?: Record<string, unknown>;
}

export function recordAuditLog(db: DatabaseSync, input: AuditLogInput): void {
  try {
    const safeMeta = redactSensitiveData(input.metadata ?? {});
    const safeUa = (input.userAgent ?? '').slice(0, 240);
    execute(
      db,
      `INSERT INTO audit_logs (
        id, org_id, user_id, actor_email, actor_type, action,
        resource_type, resource_id, ip_address, user_agent, status, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      generateId('aud'),
      input.orgId ?? null,
      input.userId ?? null,
      input.actorEmail ?? '',
      input.actorType ?? 'user',
      input.action,
      input.resourceType ?? '',
      input.resourceId ?? '',
      input.ipAddress ?? '',
      safeUa,
      input.status ?? 'success',
      JSON.stringify(safeMeta),
      new Date().toISOString()
    );
  } catch {
    // Audit logging should never crash a committed business transaction
  }
}
