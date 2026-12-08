import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { integrationConnections } from '../../db/schema.ts';
import type { TenantMembershipSummary } from '../../shared/types.ts';
import type {
  AdapterMode,
  CentralCrmAdapter,
  SecretReference,
  SecretStore,
} from '../integrations/contracts.ts';
import {
  CURRENT_CONTRACT_VERSION,
  CentralCrmMembershipsResponseSchema,
  CentralCrmSystemHealthResponseSchema,
  CentralCrmTenantStatusResponseSchema,
} from '../integrations/contract-registry.ts';
import { recordDeliveryAttempt } from '../integrations/delivery-service.ts';
import {
  SafeHttpClientError,
  SafeIntegrationHttpClient,
  type SafeHttpClientOptions,
} from '../integrations/http-client.ts';
import { NonRetryableEventError, sanitizeEventError } from '../events/retry-policy.ts';
import type { RetryBackoffOptions } from '../events/retry-policy.ts';
import {
  UnconfiguredEcosystemAdapterError,
  type ProviderHealthCheckOutcome,
} from './client-crm-http.ts';

export const CENTRAL_CRM_MISSING_CONTRACT_DETAILS = [
  'Audited GET /api/platform/system/health exists, but GET /api/platform/tenants/:id requires human platform staff JWT (no S2S service JWT auth) and uses string tenant IDs (tnt_<slug>_<ts>).',
  'Central CRM currently has no endpoint to resolve staff memberships by Firebase UID (only GET /api/auth/me for logged-in platform staff).',
  'Central CRM has no outbound webhook dispatcher routes (svc_webhook_dispatcher is static seed data only).',
] as const;

export interface CentralCrmHttpEndpointConfig {
  contractConfirmed: boolean;
  baseUrl?: string;
  allowedHosts?: string[];
  healthPath?: string;
  membershipsPathTemplate?: string;
  tenantStatusPathTemplate?: string;
  allowInsecureLocalhost?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  backoffOptions?: RetryBackoffOptions;
}

export interface HttpCentralCrmAdapterOptions {
  endpointConfig?: CentralCrmHttpEndpointConfig;
  secretStore?: SecretStore;
  fetchImpl?: SafeHttpClientOptions['fetchImpl'];
  nodeEnv?: string;
}

export class HttpCentralCrmAdapter implements CentralCrmAdapter {
  readonly mode: AdapterMode = 'live_api';
  readonly providerId = 'central_crm';
  readonly contractVersion = CURRENT_CONTRACT_VERSION;
  readonly contractStatus: 'blocked_pending_api_contract' | 'contract_configured_for_endpoint';
  private readonly endpointConfig: CentralCrmHttpEndpointConfig;
  private readonly secretStore?: SecretStore;
  private readonly fetchImpl?: SafeHttpClientOptions['fetchImpl'];
  private readonly nodeEnv?: string;

  constructor(options: HttpCentralCrmAdapterOptions = {}) {
    this.endpointConfig = options.endpointConfig ?? { contractConfirmed: false };
    this.contractStatus =
      this.endpointConfig.contractConfirmed && Boolean(this.endpointConfig.baseUrl)
        ? 'contract_configured_for_endpoint'
        : 'blocked_pending_api_contract';
    this.secretStore = options.secretStore;
    this.fetchImpl = options.fetchImpl;
    this.nodeEnv = options.nodeEnv;
  }

  getStatusSummary() {
    return {
      providerId: this.providerId,
      mode: this.mode,
      contractStatus: this.contractStatus,
      missingContractDetails:
        this.contractStatus === 'blocked_pending_api_contract'
          ? [...CENTRAL_CRM_MISSING_CONTRACT_DETAILS]
          : [],
    };
  }

  /**
   * Probes the verified Central CRM platform health endpoint
   * (`GET /api/platform/system/health`).
   */
  async checkHealth(options: {
    tenantId: number;
    connectionId?: number;
    correlationId?: string;
    baseUrl?: string;
    allowedHosts?: string[];
  }): Promise<ProviderHealthCheckOutcome> {
    const baseUrl = options.baseUrl ?? this.endpointConfig.baseUrl;
    const allowedHosts = options.allowedHosts ?? this.endpointConfig.allowedHosts;
    if (!baseUrl || !allowedHosts?.length) {
      return {
        healthy: false,
        contractAvailable: false,
        httpStatus: null,
        latencyMs: 0,
        errorCode: 'ENDPOINT_NOT_CONFIGURED',
        message:
          'Central CRM baseUrl and allowedHosts must be configured before testing GET /api/platform/system/health.',
      };
    }

    const client = new SafeIntegrationHttpClient({
      providerId: this.providerId,
      baseUrl,
      allowedHosts,
      allowInsecureLocalhost: this.endpointConfig.allowInsecureLocalhost,
      timeoutMs: this.endpointConfig.timeoutMs ?? 5_000,
      maxRetries: 0,
      secretStore: this.secretStore,
      fetchImpl: this.fetchImpl,
      nodeEnv: this.nodeEnv,
    });

    const healthPath = this.endpointConfig.healthPath || '/api/platform/system/health';
    const started = Date.now();
    try {
      const response = await client.requestJson<unknown>({
        method: 'GET',
        path: healthPath,
        tenantId: options.tenantId,
        correlationId: options.correlationId,
        contractVersion: this.contractVersion,
      });

      const parsed = CentralCrmSystemHealthResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        return {
          healthy: false,
          contractAvailable: true,
          httpStatus: response.status,
          latencyMs: response.latencyMs,
          errorCode: 'CONTRACT_RESPONSE_INVALID',
          message:
            parsed.error.issues[0]?.message ??
            'Central CRM system health response did not match audited v1.0 schema.',
        };
      }

      const isHealthy =
        (parsed.data.status === 'healthy' || parsed.data.status === 'ok') &&
        parsed.data.database?.reachable !== false;

      return {
        healthy: isHealthy,
        contractAvailable: true,
        httpStatus: response.status,
        latencyMs: response.latencyMs,
        message: isHealthy
          ? `Central CRM platform health probe (${healthPath}) succeeded (HTTP ${response.status}).`
          : `Central CRM reported status "${parsed.data.status}".`,
        errorCode: isHealthy ? undefined : 'PROVIDER_DEGRADED',
        details: {
          status: parsed.data.status,
          service: parsed.data.service ?? null,
          version: parsed.data.version ?? null,
          databaseReachable: parsed.data.database?.reachable ?? null,
        },
      };
    } catch (error) {
      const httpStatus =
        error instanceof SafeHttpClientError ? error.statusCode ?? null : null;
      const errorCode =
        error instanceof SafeHttpClientError || error instanceof NonRetryableEventError
          ? error.code
          : 'HEALTH_PROBE_FAILED';
      return {
        healthy: false,
        contractAvailable: true,
        httpStatus,
        latencyMs: Math.max(0, Date.now() - started),
        errorCode,
        message: sanitizeEventError(error),
      };
    }
  }

  private assertConfigured() {
    if (
      !this.endpointConfig.contractConfirmed ||
      !this.endpointConfig.baseUrl ||
      !this.endpointConfig.allowedHosts?.length
    ) {
      throw new UnconfiguredEcosystemAdapterError(
        this.providerId,
        'Central CRM live HTTP adapter is blocked: confirmed API endpoint contract and approved credentials are not configured.',
        CENTRAL_CRM_MISSING_CONTRACT_DETAILS
      );
    }
  }

  private async resolveActiveConnection(tenantId: number, requiredScope: string) {
    const rows = await db
      .select()
      .from(integrationConnections)
      .where(
        and(
          eq(integrationConnections.tenantId, tenantId),
          eq(integrationConnections.providerId, this.providerId),
          eq(integrationConnections.status, 'active')
        )
      )
      .limit(1);

    const conn = rows[0];
    if (!conn) {
      throw new NonRetryableEventError(
        `No active central_crm integration connection exists for tenant ${tenantId}.`,
        'NO_ACTIVE_CENTRAL_CRM_CONNECTION'
      );
    }
    if (!(conn.allowedScopes ?? []).includes(requiredScope)) {
      throw new NonRetryableEventError(
        `Active central_crm connection #${conn.id} lacks required scope "${requiredScope}".`,
        'MISSING_REQUIRED_SCOPE'
      );
    }
    return conn;
  }

  private createHttpClient(): SafeIntegrationHttpClient {
    return new SafeIntegrationHttpClient({
      providerId: this.providerId,
      baseUrl: this.endpointConfig.baseUrl!,
      allowedHosts: this.endpointConfig.allowedHosts!,
      allowInsecureLocalhost: this.endpointConfig.allowInsecureLocalhost,
      timeoutMs: this.endpointConfig.timeoutMs,
      maxRetries: this.endpointConfig.maxRetries,
      backoffOptions: this.endpointConfig.backoffOptions,
      secretStore: this.secretStore,
      fetchImpl: this.fetchImpl,
      nodeEnv: this.nodeEnv,
    });
  }

  async resolvePlatformMemberships(
    userUid: string,
    contextTenantId = 0
  ): Promise<TenantMembershipSummary[]> {
    this.assertConfigured();
    if (!this.endpointConfig.membershipsPathTemplate) {
      throw new UnconfiguredEcosystemAdapterError(
        this.providerId,
        'Central CRM memberships endpoint template is unconfigured.',
        CENTRAL_CRM_MISSING_CONTRACT_DETAILS
      );
    }

    const conn =
      contextTenantId > 0
        ? await this.resolveActiveConnection(contextTenantId, 'memberships:read')
        : null;

    const client = this.createHttpClient();
    const path = this.endpointConfig.membershipsPathTemplate.replace(
      '{userUid}',
      encodeURIComponent(userUid)
    );

    const res = await client.requestJson<unknown>({
      method: 'GET',
      path,
      tenantId: contextTenantId,
      contractVersion: conn?.contractVersion ?? this.contractVersion,
      secretRef: conn ? (conn.secretRef as SecretReference) : undefined,
    });

    const parsed = CentralCrmMembershipsResponseSchema.safeParse(res.data);
    if (!parsed.success) {
      throw new NonRetryableEventError(
        'Central CRM memberships response failed v1.0 schema validation.',
        'INVALID_CENTRAL_CRM_RESPONSE'
      );
    }

    return parsed.data.memberships.map((m) => ({
      tenantId: m.tenantId,
      tenantName: m.tenantName,
      tenantSlug: m.tenantSlug,
      industry: typeof m.industry === 'string' && m.industry.trim() ? m.industry : 'Unknown',
      roleKey: m.roleKey,
      departmentName: m.departmentName ?? 'General',
    }));
  }

  async isTenantActive(tenantId: number): Promise<boolean> {
    this.assertConfigured();
    if (!this.endpointConfig.tenantStatusPathTemplate) {
      throw new UnconfiguredEcosystemAdapterError(
        this.providerId,
        'Central CRM tenant status endpoint template is unconfigured.',
        CENTRAL_CRM_MISSING_CONTRACT_DETAILS
      );
    }

    const conn = await this.resolveActiveConnection(tenantId, 'tenants:read');
    const client = this.createHttpClient();
    const path = this.endpointConfig.tenantStatusPathTemplate.replace(
      '{tenantId}',
      encodeURIComponent(String(tenantId))
    );

    const started = Date.now();
    try {
      const res = await client.requestJson<unknown>({
        method: 'GET',
        path,
        tenantId,
        contractVersion: conn.contractVersion,
        secretRef: conn.secretRef as SecretReference,
      });

      const parsed = CentralCrmTenantStatusResponseSchema.safeParse(res.data);
      if (!parsed.success) {
        throw new NonRetryableEventError(
          'Central CRM tenant status response failed v1.0 schema validation.',
          'INVALID_CENTRAL_CRM_RESPONSE'
        );
      }

      const active =
        typeof parsed.data.active === 'boolean'
          ? parsed.data.active
          : parsed.data.status?.toLowerCase() === 'active';

      await recordDeliveryAttempt({
        tenantId,
        connectionId: conn.id,
        providerId: this.providerId,
        contractVersion: conn.contractVersion,
        capability: 'tenant_status_validation',
        direction: 'outbound',
        correlationId: res.correlationId,
        attemptNumber: res.attempts,
        status: 'succeeded',
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        metadata: { active },
        authStatusUpdate: 'verified',
      });

      return active;
    } catch (error) {
      const isRetryable =
        error instanceof SafeHttpClientError ? error.retryable : false;
      const httpStatus =
        error instanceof SafeHttpClientError ? error.statusCode ?? null : null;
      const errorCode =
        error instanceof SafeHttpClientError || error instanceof NonRetryableEventError
          ? error.code
          : 'CENTRAL_CRM_STATUS_ERROR';

      await recordDeliveryAttempt({
        tenantId,
        connectionId: conn.id,
        providerId: this.providerId,
        contractVersion: conn.contractVersion,
        capability: 'tenant_status_validation',
        direction: 'outbound',
        status: isRetryable ? 'retryable_failed' : 'failed',
        httpStatus,
        latencyMs: Math.max(0, Date.now() - started),
        errorCode,
        error,
        authStatusUpdate:
          httpStatus === 401 || httpStatus === 403 ? 'failed' : undefined,
      });

      throw error;
    }
  }
}
