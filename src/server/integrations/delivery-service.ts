import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  eventInbox,
  eventOutbox,
  integrationConnections,
  integrationDeliveryAttempts,
} from '../../db/schema.ts';
import { sanitizeEventError } from '../events/retry-policy.ts';
import { CURRENT_CONTRACT_VERSION } from './contract-registry.ts';
import { assertNonSensitiveConfig } from './secret-store.ts';

export type DeliveryDirection = 'outbound' | 'inbound' | 'health_check';
export type DeliveryAttemptStatus =
  | 'succeeded'
  | 'failed'
  | 'retryable_failed'
  | 'blocked';

export interface RecordDeliveryAttemptInput {
  tenantId: number;
  connectionId?: number | null;
  providerId: string;
  contractVersion?: string;
  capability: string;
  direction: DeliveryDirection;
  eventId?: string | null;
  correlationId?: string | null;
  idempotencyKey?: string | null;
  attemptNumber?: number;
  status: DeliveryAttemptStatus;
  httpStatus?: number | null;
  latencyMs?: number | null;
  errorCode?: string | null;
  error?: unknown;
  metadata?: Record<string, unknown>;
  updateConnectionMetrics?: boolean;
  authStatusUpdate?: 'unverified' | 'verified' | 'failed' | 'missing_secret' | 'revoked';
}

function sanitizeMetadataSafe(
  raw?: Record<string, unknown>
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  try {
    assertNonSensitiveConfig(raw);
    return raw;
  } catch {
    return { sanitized: true };
  }
}

export async function recordDeliveryAttempt(input: RecordDeliveryAttemptInput) {
  const sanitizedError =
    input.error !== undefined && input.error !== null
      ? sanitizeEventError(input.error).slice(0, 350)
      : null;

  const [attempt] = await db
    .insert(integrationDeliveryAttempts)
    .values({
      tenantId: input.tenantId,
      connectionId: input.connectionId ?? null,
      providerId: input.providerId,
      contractVersion: input.contractVersion ?? CURRENT_CONTRACT_VERSION,
      capability: input.capability,
      direction: input.direction,
      eventId: input.eventId ?? null,
      correlationId: input.correlationId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      attemptNumber: Math.max(1, input.attemptNumber ?? 1),
      status: input.status,
      httpStatus: input.httpStatus ?? null,
      latencyMs:
        typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs)
          ? Math.max(0, Math.round(input.latencyMs))
          : null,
      errorCode: input.errorCode ? input.errorCode.slice(0, 80) : null,
      sanitizedError,
      metadata: sanitizeMetadataSafe(input.metadata),
    })
    .returning();

  if (input.updateConnectionMetrics !== false && input.connectionId) {
    const now = new Date();
    const isSuccess = input.status === 'succeeded';
    const isHealthCheck = input.direction === 'health_check';

    if (isSuccess) {
      await db
        .update(integrationConnections)
        .set({
          ...(isHealthCheck ? { lastCheckedAt: now } : { lastDeliveryAt: now }),
          lastSuccessAt: now,
          lastErrorSummary: null,
          lastFailureCode: null,
          ...(input.authStatusUpdate ? { authStatus: input.authStatusUpdate } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(integrationConnections.id, input.connectionId),
            eq(integrationConnections.tenantId, input.tenantId)
          )
        );
    } else {
      await db
        .update(integrationConnections)
        .set({
          ...(isHealthCheck ? { lastCheckedAt: now } : { lastDeliveryAt: now }),
          lastErrorAt: now,
          lastErrorSummary: sanitizedError ? sanitizedError.slice(0, 300) : 'Integration attempt failed.',
          lastFailureCode: input.errorCode ? input.errorCode.slice(0, 80) : input.status,
          failureCount: sql`${integrationConnections.failureCount} + 1`,
          ...(input.authStatusUpdate ? { authStatus: input.authStatusUpdate } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(integrationConnections.id, input.connectionId),
            eq(integrationConnections.tenantId, input.tenantId)
          )
        );
    }
  }

  return attempt!;
}

export interface DeliveryAttemptQueryFilters {
  connectionId?: number;
  providerId?: string;
  direction?: DeliveryDirection;
  status?: DeliveryAttemptStatus;
  limit?: number;
  offset?: number;
}

export async function queryDeliveryAttemptsByTenant(
  tenantId: number,
  filters: DeliveryAttemptQueryFilters = {}
) {
  const limit = Math.max(1, Math.min(100, filters.limit ?? 25));
  const offset = Math.max(0, filters.offset ?? 0);
  const conditions = [eq(integrationDeliveryAttempts.tenantId, tenantId)];

  if (filters.connectionId) {
    conditions.push(eq(integrationDeliveryAttempts.connectionId, filters.connectionId));
  }
  if (filters.providerId) {
    conditions.push(eq(integrationDeliveryAttempts.providerId, filters.providerId));
  }
  if (filters.direction) {
    conditions.push(eq(integrationDeliveryAttempts.direction, filters.direction));
  }
  if (filters.status) {
    conditions.push(eq(integrationDeliveryAttempts.status, filters.status));
  }

  const whereExpr = and(...conditions);
  const [countRows, rows] = await Promise.all([
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(integrationDeliveryAttempts)
      .where(whereExpr),
    db
      .select()
      .from(integrationDeliveryAttempts)
      .where(whereExpr)
      .orderBy(desc(integrationDeliveryAttempts.createdAt))
      .limit(limit)
      .offset(offset),
  ]);

  return {
    attempts: rows,
    total: Number(countRows[0]?.total ?? 0),
  };
}

export interface ProviderQueueStats {
  pendingEventsCount: number;
  dlqEventsCount: number;
}

/**
 * Computes real persisted pending & dead-letter counts per provider for a tenant
 * from `event_inbox` (webhook & provider delivery consumers) and `event_outbox`.
 */
export async function getProviderQueueStatsByTenant(
  tenantId: number
): Promise<Map<string, ProviderQueueStats>> {
  const [inboxRows, outboxRows] = await Promise.all([
    db
      .select({
        consumerName: eventInbox.consumerName,
        status: eventInbox.status,
        count: sql<number>`count(*)::int`,
      })
      .from(eventInbox)
      .where(eq(eventInbox.tenantId, tenantId))
      .groupBy(eventInbox.consumerName, eventInbox.status),
    db
      .select({
        eventType: eventOutbox.eventType,
        status: eventOutbox.status,
        count: sql<number>`count(*)::int`,
      })
      .from(eventOutbox)
      .where(eq(eventOutbox.tenantId, tenantId))
      .groupBy(eventOutbox.eventType, eventOutbox.status),
  ]);

  const map = new Map<string, ProviderQueueStats>();
  const bump = (providerId: string, field: keyof ProviderQueueStats, delta: number) => {
    const existing = map.get(providerId) ?? {
      pendingEventsCount: 0,
      dlqEventsCount: 0,
    };
    existing[field] += delta;
    map.set(providerId, existing);
  };

  for (const row of inboxRows) {
    const c = Number(row.count ?? 0);
    let providerId: string | null = null;
    if (row.consumerName.startsWith('webhook:')) {
      providerId = row.consumerName.slice('webhook:'.length);
    } else if (row.consumerName.startsWith('provider:')) {
      providerId = row.consumerName.slice('provider:'.length);
    }
    if (!providerId) continue;

    if (row.status === 'received' || row.status === 'processing') {
      bump(providerId, 'pendingEventsCount', c);
    } else if (row.status === 'dead_letter') {
      bump(providerId, 'dlqEventsCount', c);
    }
  }

  for (const row of outboxRows) {
    const c = Number(row.count ?? 0);
    let providerId: string | null = null;
    if (row.eventType === 'integration_lead_sync_requested') {
      providerId = 'client_crm';
    } else if (row.eventType === 'integration_tenant_sync_requested') {
      providerId = 'central_crm';
    }
    if (!providerId) continue;

    if (row.status === 'pending' || row.status === 'processing') {
      bump(providerId, 'pendingEventsCount', c);
    } else if (row.status === 'dead_letter') {
      bump(providerId, 'dlqEventsCount', c);
    }
  }

  return map;
}
