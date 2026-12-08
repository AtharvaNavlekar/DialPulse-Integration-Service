import { z } from 'zod';

export const CURRENT_CONTRACT_VERSION = '1.0' as const;
export const SUPPORTED_CONTRACT_VERSIONS = ['1.0'] as const;
export type SupportedContractVersion = (typeof SUPPORTED_CONTRACT_VERSIONS)[number];

export interface DeprecatedContractVersionInfo {
  version: string;
  deprecatedAt: string;
  sunsetAt: string;
  replacementVersion: SupportedContractVersion;
  migrationNote: string;
}

export const DEPRECATED_CONTRACT_VERSIONS: readonly DeprecatedContractVersionInfo[] = [];

export const CONTRACT_DEPRECATION_POLICY = {
  currentVersion: CURRENT_CONTRACT_VERSION,
  supportedVersions: [...SUPPORTED_CONTRACT_VERSIONS],
  minimumDeprecationNoticeDays: 90,
  backwardCompatibilityRule:
    'Additive optional fields are backward-compatible within a major.minor version. Breaking field removals, renames, or type narrowing require a new contract version and a minimum 90-day dual-support deprecation window.',
  sunsetBehavior:
    'Expired contract versions fail closed with CONTRACT_VERSION_UNSUPPORTED (HTTP 422) and are recorded in integration_delivery_attempts.',
} as const;

export type ContractCapabilityStatus =
  | 'VERIFIED_EXISTING'
  | 'VERIFIED_INCOMPLETE'
  | 'NOT_IMPLEMENTED'
  | 'BLOCKED_PENDING_OWNER_CONTRACT';

export interface ContractCompatibilityEvaluation {
  requestedVersion: string;
  compatible: boolean;
  deprecated: boolean;
  deprecationInfo: DeprecatedContractVersionInfo | null;
  reason?: string;
}

export function evaluateContractCompatibility(
  version: string | null | undefined
): ContractCompatibilityEvaluation {
  const normalized = (version ?? '').trim();
  if (!normalized) {
    return {
      requestedVersion: '',
      compatible: false,
      deprecated: false,
      deprecationInfo: null,
      reason: 'Contract version is required.',
    };
  }

  const deprecation =
    DEPRECATED_CONTRACT_VERSIONS.find((d) => d.version === normalized) ?? null;

  if (
    (SUPPORTED_CONTRACT_VERSIONS as readonly string[]).includes(normalized)
  ) {
    return {
      requestedVersion: normalized,
      compatible: true,
      deprecated: Boolean(deprecation),
      deprecationInfo: deprecation,
    };
  }

  return {
    requestedVersion: normalized,
    compatible: false,
    deprecated: Boolean(deprecation),
    deprecationInfo: deprecation,
    reason: `Contract version "${normalized}" is unsupported. Supported versions: ${SUPPORTED_CONTRACT_VERSIONS.join(', ')}.`,
  };
}

export const IntegrationErrorEnvelopeSchema = z.object({
  contractVersion: z.string().trim().min(1),
  error: z.object({
    code: z.string().trim().min(2).max(80),
    message: z.string().trim().min(1).max(400),
    retryable: z.boolean(),
    correlationId: z.string().trim().min(1).max(120),
    providerId: z.string().trim().min(1).max(80).optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  occurredAt: z.string().datetime(),
});

export type IntegrationErrorEnvelope = z.infer<typeof IntegrationErrorEnvelopeSchema>;

export function buildIntegrationErrorEnvelope(input: {
  code: string;
  message: string;
  retryable: boolean;
  correlationId: string;
  providerId?: string;
  contractVersion?: string;
  details?: Record<string, unknown>;
}): IntegrationErrorEnvelope {
  return IntegrationErrorEnvelopeSchema.parse({
    contractVersion: input.contractVersion ?? CURRENT_CONTRACT_VERSION,
    error: {
      code: input.code,
      message: input.message.slice(0, 400),
      retryable: input.retryable,
      correlationId: input.correlationId,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.details ? { details: input.details } : {}),
    },
    occurredAt: new Date().toISOString(),
  });
}

export const CorrelationContextSchema = z.object({
  correlationId: z.string().trim().min(4).max(128),
  tenantId: z.number().int().positive(),
  contractVersion: z.string().trim().min(1).default(CURRENT_CONTRACT_VERSION),
  idempotencyKey: z.string().trim().min(4).max(180).optional(),
});

export type CorrelationContext = z.infer<typeof CorrelationContextSchema>;

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:._-]{4,180}$/;

export function buildScopedIdempotencyKey(parts: {
  providerId: string;
  tenantId: number;
  capability: string;
  entityId: string | number;
  version?: string;
}): string {
  const cleanProvider = parts.providerId.replace(/[^A-Za-z0-9_-]/g, '');
  const cleanCapability = parts.capability.replace(/[^A-Za-z0-9_-]/g, '');
  const cleanEntity = String(parts.entityId).replace(/[^A-Za-z0-9._-]/g, '');
  const ver = (parts.version ?? CURRENT_CONTRACT_VERSION).replace(/[^A-Za-z0-9._-]/g, '');
  return `${cleanProvider}:v${ver}:t${parts.tenantId}:${cleanCapability}:${cleanEntity}`.slice(
    0,
    180
  );
}

export function validateIdempotencyKey(key: string): {
  valid: boolean;
  reason?: string;
} {
  const trimmed = key.trim();
  if (!IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
    return {
      valid: false,
      reason:
        'Idempotency key must be 4-180 characters using only alphanumeric, colon, dot, underscore, or hyphen.',
    };
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// Verified External Contract Schemas (Audited against actual repositories)
// ---------------------------------------------------------------------------

/**
 * Client CRM (`AtharvaNavlekar/Client-CRM` @ f9e24ec)
 * Verified existing endpoints:
 *  - GET /health/live
 *  - GET /health/ready
 *  - GET /api/health
 */
export const ClientCrmHealthLiveResponseSchema = z
  .object({
    status: z.string().trim().min(1),
  })
  .passthrough();

export const ClientCrmHealthReadyResponseSchema = z
  .object({
    status: z.string().trim().min(1),
    database: z.boolean().optional(),
    checks: z
      .object({
        database: z.unknown().optional(),
        redis: z.unknown().optional(),
        rateLimitStore: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * Client CRM lead submission contract (v1.0).
 * Audited route: POST /api/leads (human JWT only today — S2S auth & native
 * Idempotency-Key header remain BLOCKED_PENDING_OWNER_CONTRACT).
 * Also accepts DialPulse S2S response shape (`externalCrmRef`) or native Lead (`id`).
 */
export const ClientCrmLeadSubmitRequestSchema = z.object({
  tenantId: z.number().int().positive(),
  leadIntakeId: z.number().int().positive(),
  applicantName: z.string().trim().min(1).max(160),
  productInterest: z.string().trim().min(1).max(120),
  phone: z.string().trim().max(40).optional(),
  email: z.string().trim().email().max(160).optional(),
  source: z.string().trim().max(80).optional(),
  notes: z.string().trim().max(500).optional(),
});

export const ClientCrmLeadSubmitResponseSchema = z
  .object({
    externalCrmRef: z.string().trim().min(1).max(160).optional(),
    id: z.string().trim().min(1).max(160).optional(),
    syncedAt: z.string().trim().optional(),
    createdAt: z.string().trim().optional(),
  })
  .passthrough()
  .refine(
    (val) => Boolean(val.externalCrmRef || val.id),
    'Client CRM response must include either externalCrmRef or id.'
  );

export const ClientCrmLeadLookupResponseSchema = z
  .object({
    leads: z
      .array(
        z
          .object({
            id: z.string().trim().min(1),
            name: z.string().trim().min(1),
            stage: z.string().trim().optional(),
            source: z.string().trim().optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

/**
 * Central CRM (`AtharvaNavlekar/DialPulse-Central-CRM` @ 2e8b8fa)
 * Verified existing endpoint:
 *  - GET /api/platform/system/health
 */
export const CentralCrmSystemHealthResponseSchema = z
  .object({
    status: z.enum(['healthy', 'degraded', 'unhealthy', 'ok']),
    version: z.string().optional(),
    service: z.string().optional(),
    timestamp: z.string().optional(),
    uptimeSeconds: z.number().optional(),
    database: z
      .object({
        configured: z.boolean().optional(),
        reachable: z.boolean().optional(),
        message: z.string().optional(),
        latencyMs: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const CentralCrmTenantStatusResponseSchema = z
  .object({
    active: z.boolean().optional(),
    status: z.string().trim().optional(),
    tenantId: z.union([z.string(), z.number()]).optional(),
    id: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough()
  .refine(
    (val) => typeof val.active === 'boolean' || typeof val.status === 'string',
    'Central CRM tenant status response must provide active boolean or status string.'
  );

export const CentralCrmMembershipsResponseSchema = z.object({
  memberships: z.array(
    z
      .object({
        tenantId: z.number().int().positive(),
        tenantName: z.string().trim().min(1),
        tenantSlug: z.string().trim().min(1),
        roleKey: z.enum(['admin', 'manager', 'operator', 'viewer']),
        departmentName: z.string().trim().optional(),
      })
      .passthrough()
  ),
});

/**
 * DialPulse Web (`AtharvaNavlekar/DialPulse-Web` @ 0fbf99b)
 * Pure static Vite SPA — Workspace intake contracts are verified existing on
 * Workspace side (`POST /api/public/forms/:slug/submit` and
 * `POST /api/webhooks/dialpulse_web/:connectionId`), while website backend
 * dispatch is NOT_IMPLEMENTED.
 */
export const DialPulseWebEnquiryPayloadSchema = z
  .object({
    applicantName: z.string().trim().min(1).max(160).optional(),
    full_name: z.string().trim().min(1).max(160).optional(),
    email: z.string().trim().email().max(160).optional(),
    phone: z.string().trim().min(6).max(40).optional(),
    loan_product: z.string().trim().max(120).optional(),
    productInterest: z.string().trim().max(120).optional(),
    requested_amount_lakhs: z.union([z.number(), z.string()]).optional(),
    preferred_callback_date: z.string().trim().max(60).optional(),
    utmSource: z.string().trim().max(120).optional(),
    utmCampaign: z.string().trim().max(120).optional(),
    landingPage: z.string().trim().max(300).optional(),
    externalEnquiryId: z.string().trim().max(120).optional(),
  })
  .refine(
    (val) => Boolean(val.applicantName || val.full_name),
    'DialPulse Web enquiry payload requires applicantName or full_name.'
  );

export const ClientCrmWebhookDataSchema = z
  .object({
    externalLeadId: z.string().trim().min(1).max(160).optional(),
    internalLeadId: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional(),
    workflowStage: z.string().trim().min(1).max(80).optional(),
    assignedOwnerName: z.string().trim().max(120).optional(),
    syncStatus: z.string().trim().max(60).optional(),
    updatedAt: z.string().trim().max(80).optional(),
  })
  .refine(
    (val) => Boolean(val.externalLeadId || val.internalLeadId),
    'Client CRM webhook data requires externalLeadId or internalLeadId.'
  );

export const CentralCrmWebhookDataSchema = z
  .object({
    tenantStatus: z.string().trim().max(60).optional(),
    userUid: z.string().trim().max(160).optional(),
    externalStaffId: z.string().trim().max(160).optional(),
    roleKey: z.enum(['admin', 'manager', 'operator', 'viewer']).optional(),
    departmentName: z.string().trim().max(120).optional(),
    membershipStatus: z.string().trim().max(60).optional(),
  })
  .refine(
    (val) => Boolean(val.tenantStatus || val.userUid || val.membershipStatus),
    'Central CRM webhook data requires tenantStatus, userUid, or membershipStatus.'
  );

export function validateProviderWebhookData(
  providerId: string,
  _eventType: string,
  sanitizedData: Record<string, unknown>
): { valid: boolean; reason?: string } {
  if (providerId === 'dialpulse_web') {
    const res = DialPulseWebEnquiryPayloadSchema.safeParse(sanitizedData);
    return res.success
      ? { valid: true }
      : {
          valid: false,
          reason:
            res.error.issues[0]?.message ??
            'DialPulse Web webhook data failed contract schema validation.',
        };
  }
  if (providerId === 'client_crm') {
    const res = ClientCrmWebhookDataSchema.safeParse(sanitizedData);
    return res.success
      ? { valid: true }
      : {
          valid: false,
          reason:
            res.error.issues[0]?.message ??
            'Client CRM webhook data failed contract schema validation.',
        };
  }
  if (providerId === 'central_crm') {
    const res = CentralCrmWebhookDataSchema.safeParse(sanitizedData);
    return res.success
      ? { valid: true }
      : {
          valid: false,
          reason:
            res.error.issues[0]?.message ??
            'Central CRM webhook data failed contract schema validation.',
        };
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// Evidence-Backed Provider Capability Matrix
// ---------------------------------------------------------------------------

export interface ProviderCapabilityContract {
  capability: string;
  label: string;
  direction: 'outbound' | 'inbound' | 'bidirectional';
  contractVersion: SupportedContractVersion;
  status: ContractCapabilityStatus;
  auditedEndpoint: string | null;
  httpMethod: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'WEBHOOK' | null;
  authMechanism: string;
  idempotencySupported: boolean;
  duplicateSideEffectRisk: string;
  summary: string;
  blockerReason: string | null;
  proposedOwnerContract: string | null;
}

export interface ProviderContractDefinition {
  providerId: string;
  providerName: string;
  externalRepo: string;
  auditedCommitSha: string;
  contractVersion: SupportedContractVersion;
  errorEnvelopeFormat: string;
  capabilities: ProviderCapabilityContract[];
}

export const PROVIDER_CONTRACT_MATRIX: readonly ProviderContractDefinition[] = [
  {
    providerId: 'client_crm',
    providerName: 'DialPulse Client CRM',
    externalRepo: 'https://github.com/AtharvaNavlekar/Client-CRM',
    auditedCommitSha: 'f9e24ec752d169321ca4b1495a6d8f12337a9729',
    contractVersion: '1.0',
    errorEnvelopeFormat:
      '{ error: { code, message, requestId } } (global handler) or { error: string, code? } (inline handlers)',
    capabilities: [
      {
        capability: 'connection_health',
        label: 'Health & Readiness Probe',
        direction: 'outbound',
        contractVersion: '1.0',
        status: 'VERIFIED_EXISTING',
        auditedEndpoint: 'GET /health/ready (and GET /health/live)',
        httpMethod: 'GET',
        authMechanism: 'Public / unauthenticated liveness & readiness probe',
        idempotencySupported: true,
        duplicateSideEffectRisk: 'None (read-only GET).',
        summary:
          'Returns HTTP 200 { status: "ok", database: true, checks: { database, redis, rateLimitStore } } or HTTP 503 when degraded.',
        blockerReason: null,
        proposedOwnerContract: null,
      },
      {
        capability: 'lead_submission',
        label: 'Lead Intake Submission',
        direction: 'outbound',
        contractVersion: '1.0',
        status: 'VERIFIED_INCOMPLETE',
        auditedEndpoint: 'POST /api/leads',
        httpMethod: 'POST',
        authMechanism:
          'Human JWT session only (iss: dialpulse-crm, aud: dialpulse-client, DB sessions table) — no S2S service auth',
        idempotencySupported: false,
        duplicateSideEffectRisk:
          'HIGH: Client CRM POST /api/leads has NO Idempotency-Key guard (duplicateSubmissionGuard is only on export/import/bulk-update/messages). Retries without native idempotency or external_id_mappings reconciliation can create duplicate leads.',
        summary:
          'Creates a lead in Client CRM for interactive human sessions; lacks service-to-service auth and native Idempotency-Key deduplication.',
        blockerReason:
          'BLOCKED_PENDING_OWNER_CONTRACT: Requires S2S service JWT/HMAC auth middleware, tenant scope header binding, and Idempotency-Key persistence on POST /api/leads.',
        proposedOwnerContract:
          'POST /api/integrations/v1/leads with service JWT (aud: dialpulse-client-crm-s2s), X-Tenant-Id, X-Correlation-Id, mandatory Idempotency-Key stored uniquely per tenant, returning 200/201 { externalCrmRef, syncedAt }.',
      },
      {
        capability: 'customer_lookup',
        label: 'Lead / Customer Lookup',
        direction: 'outbound',
        contractVersion: '1.0',
        status: 'VERIFIED_INCOMPLETE',
        auditedEndpoint: 'GET /api/leads & GET /api/leads/:id',
        httpMethod: 'GET',
        authMechanism: 'Human JWT session only — no S2S service auth',
        idempotencySupported: true,
        duplicateSideEffectRisk: 'None (read-only GET). Hard limit(100), no cursor pagination.',
        summary:
          'Exists for human CRM sessions with repId/source/stage/search filters and hard 100-row cap.',
        blockerReason:
          'BLOCKED_PENDING_OWNER_CONTRACT: Requires S2S auth and cursor-based pagination contract.',
        proposedOwnerContract:
          'GET /api/integrations/v1/leads?cursor=&limit=50 with service JWT and tenant isolation.',
      },
      {
        capability: 'event_delivery',
        label: 'Webhook Event Delivery',
        direction: 'inbound',
        contractVersion: '1.0',
        status: 'NOT_IMPLEMENTED',
        auditedEndpoint: 'Workspace ready: POST /api/webhooks/client_crm/:connectionId (Client CRM emitter absent)',
        httpMethod: 'WEBHOOK',
        authMechanism:
          'Workspace enforces DialPulse HMAC-SHA256 (x-dialpulse-signature v1=..., x-dialpulse-timestamp, 300s replay window)',
        idempotencySupported: true,
        duplicateSideEffectRisk:
          'Workspace deduplicates inbound events via event_inbox unique (tenant_id, consumer_name, event_id).',
        summary:
          'Workspace webhook receiver and consumer are live and verified; Client CRM currently has no webhook emitter or receiver routes.',
        blockerReason:
          'BLOCKED_PENDING_OWNER_CONTRACT: Client CRM owner must implement signed outbound webhook dispatch.',
        proposedOwnerContract:
          'Client CRM emits lead_stage_changed / lead_assigned / lead_synced_ack to POST /api/webhooks/client_crm/:connectionId signed with v1=HMAC-SHA256(secret, `${ts}.${rawBody}`).',
      },
    ],
  },
  {
    providerId: 'central_crm',
    providerName: 'DialPulse Central CRM',
    externalRepo: 'https://github.com/AtharvaNavlekar/DialPulse-Central-CRM',
    auditedCommitSha: '2e8b8fa7a080a3d2a32b99ae6ae810ee49f0e920',
    contractVersion: '1.0',
    errorEnvelopeFormat: '{ error: string, message: string, requestId?: string }',
    capabilities: [
      {
        capability: 'connection_health',
        label: 'Platform System Health Probe',
        direction: 'outbound',
        contractVersion: '1.0',
        status: 'VERIFIED_EXISTING',
        auditedEndpoint: 'GET /api/platform/system/health',
        httpMethod: 'GET',
        authMechanism: 'Public / unauthenticated platform health endpoint',
        idempotencySupported: true,
        duplicateSideEffectRisk: 'None (read-only GET).',
        summary:
          'Returns HTTP 200 { status: "healthy"|"degraded", version, service, timestamp, uptimeSeconds, database: { configured, reachable, latencyMs } }.',
        blockerReason: null,
        proposedOwnerContract: null,
      },
      {
        capability: 'tenant_status_validation',
        label: 'Tenant Lifecycle Validation',
        direction: 'outbound',
        contractVersion: '1.0',
        status: 'VERIFIED_INCOMPLETE',
        auditedEndpoint: 'GET /api/platform/tenants/:id',
        httpMethod: 'GET',
        authMechanism:
          'Human platform staff JWT (requirePlatformAuth + platform:tenants:read) — string tenant IDs (tnt_<slug>_<ts>), no S2S auth',
        idempotencySupported: true,
        duplicateSideEffectRisk: 'None (read-only GET).',
        summary:
          'Tenant read route exists for platform staff sessions only; uses string tenant IDs rather than Workspace integer IDs.',
        blockerReason:
          'BLOCKED_PENDING_OWNER_CONTRACT: Requires S2S service JWT auth and canonical tenant slug/ID mapping.',
        proposedOwnerContract:
          'GET /api/integrations/v1/tenants/:tenantSlug/status returning { tenantSlug, status, active, updatedAt } under S2S JWT.',
      },
      {
        capability: 'staff_identity_validation',
        label: 'Staff Membership Lookup by Firebase UID',
        direction: 'outbound',
        contractVersion: '1.0',
        status: 'NOT_IMPLEMENTED',
        auditedEndpoint: null,
        httpMethod: 'GET',
        authMechanism: 'No endpoint exists in Central CRM (only GET /api/auth/me for logged-in staff)',
        idempotencySupported: true,
        duplicateSideEffectRisk: 'None (read-only GET).',
        summary:
          'Central CRM currently has no service endpoint to look up tenant memberships by Firebase UID.',
        blockerReason:
          'BLOCKED_PENDING_OWNER_CONTRACT: Central CRM owner must add Firebase UID -> tenant memberships S2S lookup endpoint.',
        proposedOwnerContract:
          'GET /api/integrations/v1/identities/:firebaseUid/memberships returning { memberships: [{ tenantSlug, roleKey, departmentName, status }] }.',
      },
      {
        capability: 'event_delivery',
        label: 'Webhook Event Delivery',
        direction: 'inbound',
        contractVersion: '1.0',
        status: 'NOT_IMPLEMENTED',
        auditedEndpoint: 'Workspace ready: POST /api/webhooks/central_crm/:connectionId (Central CRM emitter absent)',
        httpMethod: 'WEBHOOK',
        authMechanism:
          'Workspace enforces DialPulse HMAC-SHA256 (x-dialpulse-signature v1=..., x-dialpulse-timestamp, 300s replay window)',
        idempotencySupported: true,
        duplicateSideEffectRisk:
          'Workspace deduplicates via event_inbox unique (tenant_id, consumer_name, event_id).',
        summary:
          'Workspace webhook receiver and consumer exist; Central CRM has no webhook dispatcher routes (svc_webhook_dispatcher is static seed data only).',
        blockerReason:
          'BLOCKED_PENDING_OWNER_CONTRACT: Central CRM owner must implement signed webhook emission.',
        proposedOwnerContract:
          'Central CRM emits tenant_status_updated / membership_changed to POST /api/webhooks/central_crm/:connectionId signed with v1=HMAC-SHA256.',
      },
    ],
  },
  {
    providerId: 'dialpulse_web',
    providerName: 'DialPulse Public Website Intake',
    externalRepo: 'https://github.com/AtharvaNavlekar/DialPulse-Web',
    auditedCommitSha: '0fbf99b9fbcae2c618cd4445a8e557e61e08f1a2',
    contractVersion: '1.0',
    errorEnvelopeFormat:
      'Workspace intake returns { error: string } (HTTP 400/401/403/413/429/500)',
    capabilities: [
      {
        capability: 'website_enquiry_sync',
        label: 'Website Enquiry Intake',
        direction: 'inbound',
        contractVersion: '1.0',
        status: 'VERIFIED_INCOMPLETE',
        auditedEndpoint:
          'Workspace verified: POST /api/public/forms/:slug/submit & POST /api/webhooks/dialpulse_web/:connectionId (DialPulse-Web backend absent)',
        httpMethod: 'POST',
        authMechanism:
          'Public form slug (unauthenticated rate-limited) OR signed HMAC-SHA256 webhook from server/edge proxy (never browser-embedded secrets)',
        idempotencySupported: true,
        duplicateSideEffectRisk:
          'Workspace webhook intake deduplicates via event_inbox + lead_intake_records idempotencyKey; public form uses rate limiting & durable outbox.',
        summary:
          'Workspace intake endpoints and durable lead/automation pipelines are complete; DialPulse-Web is a pure client-side React/Vite SPA with simulated contact form submission.',
        blockerReason:
          'BLOCKED_PENDING_OWNER_CONTRACT: DialPulse-Web owner must either post browser forms directly to Workspace /api/public/forms/:slug/submit with approved CORS origins or introduce a server/edge proxy for HMAC-signed webhook delivery.',
        proposedOwnerContract:
          'Option A (recommended for static SPA): Browser POST to Workspace POST /api/public/forms/:slug/submit with explicit CORS allowlist. Option B: Edge function signs POST /api/webhooks/dialpulse_web/:connectionId with v1=HMAC-SHA256.',
      },
      {
        capability: 'connection_health',
        label: 'Website Backend Health Probe',
        direction: 'outbound',
        contractVersion: '1.0',
        status: 'NOT_IMPLEMENTED',
        auditedEndpoint: null,
        httpMethod: null,
        authMechanism: 'No backend server exists in DialPulse-Web (pure static Vite SPA)',
        idempotencySupported: true,
        duplicateSideEffectRisk: 'None.',
        summary:
          'DialPulse-Web has no backend health API; Workspace connection checks validate local webhook secret readiness and configuration only.',
        blockerReason:
          'NOT_IMPLEMENTED: Pure static marketing SPA without server health endpoint.',
        proposedOwnerContract: null,
      },
    ],
  },
];

export function getProviderContractDefinition(
  providerId: string
): ProviderContractDefinition | undefined {
  return PROVIDER_CONTRACT_MATRIX.find((p) => p.providerId === providerId);
}

export function getProviderContractRegistrySummary() {
  return {
    currentVersion: CURRENT_CONTRACT_VERSION,
    supportedVersions: [...SUPPORTED_CONTRACT_VERSIONS],
    deprecatedVersions: [...DEPRECATED_CONTRACT_VERSIONS],
    deprecationPolicy: CONTRACT_DEPRECATION_POLICY,
    conventions: {
      correlationHeader: 'X-Correlation-Id',
      tenantHeader: 'X-Tenant-Id',
      contractVersionHeader: 'X-DialPulse-Contract-Version',
      idempotencyHeader: 'Idempotency-Key',
      webhookSignatureHeader: 'x-dialpulse-signature',
      webhookTimestampHeader: 'x-dialpulse-timestamp',
      webhookEventIdHeader: 'x-dialpulse-event-id',
      deliverySemantics: 'at-least-once',
    },
    providers: PROVIDER_CONTRACT_MATRIX,
  };
}
