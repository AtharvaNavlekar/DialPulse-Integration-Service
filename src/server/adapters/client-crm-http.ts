import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { integrationConnections } from '../../db/schema.ts';
import type {
  AdapterMode,
  ClientCrmAdapter,
  ClientCrmLeadSyncInput,
  ClientCrmLeadSyncResult,
  SecretReference,
  SecretStore,
} from '../integrations/contracts.ts';
import {
  CURRENT_CONTRACT_VERSION,
  ClientCrmHealthReadyResponseSchema,
  ClientCrmLeadLookupResponseSchema,
  ClientCrmLeadSubmitResponseSchema,
  buildScopedIdempotencyKey,
} from '../integrations/contract-registry.ts';
import { recordDeliveryAttempt } from '../integrations/delivery-service.ts';
import {
  DbExternalIdMappingService,
  externalIdMappingService,
} from '../integrations/external-mappings.ts';
import {
  SafeHttpClientError,
  SafeIntegrationHttpClient,
  type SafeHttpClientOptions,
} from '../integrations/http-client.ts';
import { getProviderRegistryEntry } from '../integrations/provider-registry.ts';
import { NonRetryableEventError, sanitizeEventError } from '../events/retry-policy.ts';
import type { RetryBackoffOptions } from '../events/retry-policy.ts';

export const CLIENT_CRM_MISSING_CONTRACT_DETAILS = [
  'Audited GET /health/ready & GET /health/live exist, but POST /api/leads & GET /api/leads accept human JWT sessions only (no S2S service JWT/HMAC auth).',
  'Audited POST /api/leads lacks native Idempotency-Key persistence (duplicateSubmissionGuard covers export/import/bulk-update/messages only), creating duplicate-lead risk on retries.',
  'Client CRM currently has no outbound webhook emitter for lead_stage_changed / lead_assigned / lead_synced_ack.',
] as const;

export class UnconfiguredEcosystemAdapterError extends NonRetryableEventError {
  readonly missingContractDetails: readonly string[];

  constructor(
    providerId: string,
    message: string,
    missingContractDetails: readonly string[]
  ) {
    super(message, `UNCONFIGURED_ADAPTER_${providerId.toUpperCase()}`);
    this.name = 'UnconfiguredEcosystemAdapterError';
    this.missingContractDetails = missingContractDetails;
  }
}

export interface ClientCrmHttpEndpointConfig {
  contractConfirmed: boolean;
  baseUrl?: string;
  allowedHosts?: string[];
  healthPath?: string;
  leadIntakePath?: string;
  leadLookupPath?: string;
  allowInsecureLocalhost?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  backoffOptions?: RetryBackoffOptions;
}

export interface HttpClientCrmAdapterOptions {
  endpointConfig?: ClientCrmHttpEndpointConfig;
  secretStore?: SecretStore;
  mappingService?: DbExternalIdMappingService;
  fetchImpl?: SafeHttpClientOptions['fetchImpl'];
  nodeEnv?: string;
}

export interface ProviderHealthCheckOutcome {
  healthy: boolean;
  contractAvailable: boolean;
  httpStatus: number | null;
  latencyMs: number;
  message: string;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export class HttpClientCrmAdapter implements ClientCrmAdapter {
  readonly mode: AdapterMode = 'live_api';
  readonly providerId = 'client_crm';
  readonly contractVersion = CURRENT_CONTRACT_VERSION;
  readonly contractStatus: 'blocked_pending_api_contract' | 'contract_configured_for_endpoint';
  private readonly endpointConfig: ClientCrmHttpEndpointConfig;
  private readonly secretStore?: SecretStore;
  private readonly mappingService: DbExternalIdMappingService;
  private readonly fetchImpl?: SafeHttpClientOptions['fetchImpl'];
  private readonly nodeEnv?: string;

  constructor(options: HttpClientCrmAdapterOptions = {}) {
    this.endpointConfig = options.endpointConfig ?? { contractConfirmed: false };
    this.contractStatus =
      this.endpointConfig.contractConfirmed && Boolean(this.endpointConfig.baseUrl)
        ? 'contract_configured_for_endpoint'
        : 'blocked_pending_api_contract';
    this.secretStore = options.secretStore;
    this.mappingService = options.mappingService ?? externalIdMappingService;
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
          ? [...CLIENT_CRM_MISSING_CONTRACT_DETAILS]
          : [],
    };
  }

  /**
   * Probes the verified Client CRM readiness contract (`GET /health/ready`).
   * Does not require S2S lead-submission approval, only a configured baseUrl
   * and approved allowedHosts entry.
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
          'Client CRM baseUrl and allowedHosts must be configured before testing health against GET /health/ready.',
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

    const healthPath = this.endpointConfig.healthPath || '/health/ready';
    const started = Date.now();
    try {
      const response = await client.requestJson<unknown>({
        method: 'GET',
        path: healthPath,
        tenantId: options.tenantId,
        correlationId: options.correlationId,
        contractVersion: this.contractVersion,
      });

      const parsed = ClientCrmHealthReadyResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        return {
          healthy: false,
          contractAvailable: true,
          httpStatus: response.status,
          latencyMs: response.latencyMs,
          errorCode: 'CONTRACT_RESPONSE_INVALID',
          message:
            parsed.error.issues[0]?.message ??
            'Client CRM health response did not match audited v1.0 schema.',
        };
      }

      const isHealthy =
        parsed.data.status.toLowerCase() === 'ok' &&
        parsed.data.database !== false;

      return {
        healthy: isHealthy,
        contractAvailable: true,
        httpStatus: response.status,
        latencyMs: response.latencyMs,
        message: isHealthy
          ? `Client CRM readiness probe (${healthPath}) succeeded (HTTP ${response.status}).`
          : `Client CRM readiness probe reported degraded status "${parsed.data.status}".`,
        errorCode: isHealthy ? undefined : 'PROVIDER_DEGRADED',
        details: {
          status: parsed.data.status,
          database: parsed.data.database ?? null,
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

  async lookupLeads(options: {
    tenantId: number;
    connectionId?: number;
    correlationId?: string;
    search?: string;
  }): Promise<{ leads: Array<{ id: string; name: string; stage?: string; source?: string }> }> {
    if (
      !this.endpointConfig.contractConfirmed ||
      !this.endpointConfig.baseUrl ||
      !this.endpointConfig.leadLookupPath ||
      !this.endpointConfig.allowedHosts?.length
    ) {
      throw new UnconfiguredEcosystemAdapterError(
        this.providerId,
        'Client CRM customer_lookup capability is blocked pending S2S authentication and pagination contract approval.',
        CLIENT_CRM_MISSING_CONTRACT_DETAILS
      );
    }

    const connections = await db
      .select()
      .from(integrationConnections)
      .where(
        options.connectionId
          ? and(
              eq(integrationConnections.id, options.connectionId),
              eq(integrationConnections.tenantId, options.tenantId),
              eq(integrationConnections.providerId, this.providerId),
              eq(integrationConnections.status, 'active')
            )
          : and(
              eq(integrationConnections.tenantId, options.tenantId),
              eq(integrationConnections.providerId, this.providerId),
              eq(integrationConnections.status, 'active')
            )
      )
      .limit(1);

    const connection = connections[0];
    if (!connection) {
      throw new NonRetryableEventError(
        `No active client_crm integration connection exists for tenant ${options.tenantId}.`,
        'NO_ACTIVE_CLIENT_CRM_CONNECTION'
      );
    }

    if (!(connection.allowedScopes ?? []).includes('leads:read')) {
      throw new NonRetryableEventError(
        `Active client_crm connection #${connection.id} lacks required scope "leads:read".`,
        'MISSING_REQUIRED_SCOPE'
      );
    }

    const client = new SafeIntegrationHttpClient({
      providerId: this.providerId,
      baseUrl: this.endpointConfig.baseUrl,
      allowedHosts: this.endpointConfig.allowedHosts,
      allowInsecureLocalhost: this.endpointConfig.allowInsecureLocalhost,
      timeoutMs: this.endpointConfig.timeoutMs,
      maxRetries: this.endpointConfig.maxRetries,
      backoffOptions: this.endpointConfig.backoffOptions,
      secretStore: this.secretStore,
      fetchImpl: this.fetchImpl,
      nodeEnv: this.nodeEnv,
    });

    const queryPath = options.search
      ? `${this.endpointConfig.leadLookupPath}?search=${encodeURIComponent(options.search)}`
      : this.endpointConfig.leadLookupPath;

    const response = await client.requestJson<unknown>({
      method: 'GET',
      path: queryPath,
      tenantId: options.tenantId,
      correlationId: options.correlationId,
      contractVersion: connection.contractVersion,
      secretRef: connection.secretRef as SecretReference,
    });

    const parsed = ClientCrmLeadLookupResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new NonRetryableEventError(
        'Client CRM lead lookup response failed v1.0 schema validation.',
        'INVALID_CLIENT_CRM_RESPONSE'
      );
    }

    return { leads: parsed.data.leads ?? [] };
  }

  async syncLeadIntake(
    input: ClientCrmLeadSyncInput & {
      connectionId?: number;
      idempotencyKey?: string;
      eventId?: string;
      extraFields?: Record<string, unknown>;
    }
  ): Promise<ClientCrmLeadSyncResult> {
    if (
      !this.endpointConfig.contractConfirmed ||
      !this.endpointConfig.baseUrl ||
      !this.endpointConfig.leadIntakePath ||
      !this.endpointConfig.allowedHosts?.length
    ) {
      if (input.connectionId) {
        await recordDeliveryAttempt({
          tenantId: input.tenantId,
          connectionId: input.connectionId,
          providerId: this.providerId,
          capability: 'lead_submission',
          direction: 'outbound',
          eventId: input.eventId ?? null,
          correlationId: input.correlationId ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          status: 'blocked',
          errorCode: 'UNCONFIGURED_ADAPTER_CLIENT_CRM',
          error:
            'Client CRM live HTTP adapter is blocked pending S2S API contract approval.',
          updateConnectionMetrics: false,
        });
      }
      throw new UnconfiguredEcosystemAdapterError(
        this.providerId,
        'Client CRM live HTTP adapter is blocked: confirmed API endpoint contract and approved credentials are not configured.',
        CLIENT_CRM_MISSING_CONTRACT_DETAILS
      );
    }

    const connections = await db
      .select()
      .from(integrationConnections)
      .where(
        input.connectionId
          ? and(
              eq(integrationConnections.id, input.connectionId),
              eq(integrationConnections.tenantId, input.tenantId),
              eq(integrationConnections.providerId, this.providerId),
              eq(integrationConnections.status, 'active')
            )
          : and(
              eq(integrationConnections.tenantId, input.tenantId),
              eq(integrationConnections.providerId, this.providerId),
              eq(integrationConnections.status, 'active')
            )
      )
      .limit(1);

    const connection = connections[0];
    if (!connection) {
      throw new NonRetryableEventError(
        `No active client_crm integration connection exists for tenant ${input.tenantId}.`,
        'NO_ACTIVE_CLIENT_CRM_CONNECTION'
      );
    }

    const provider = getProviderRegistryEntry(this.providerId);
    const scopeSet = new Set(connection.allowedScopes ?? []);
    if (!scopeSet.has('leads:write')) {
      throw new NonRetryableEventError(
        `Active client_crm connection #${connection.id} lacks required scope "leads:write".`,
        'MISSING_REQUIRED_SCOPE'
      );
    }

    const idempotencyKey =
      input.idempotencyKey ||
      buildScopedIdempotencyKey({
        providerId: this.providerId,
        tenantId: input.tenantId,
        capability: 'lead_submission',
        entityId: input.leadIntakeId,
        version: connection.contractVersion,
      });

    // Idempotent reconciliation: avoid duplicate Client CRM leads on retry/replay
    // when an external_id_mapping already exists for this lead_intake record.
    const existingMapping = await this.mappingService.resolveByInternal({
      tenantId: input.tenantId,
      connectionId: connection.id,
      internalEntityType: 'lead_intake',
      internalEntityId: String(input.leadIntakeId),
    });

    if (existingMapping) {
      const syncedAt = (existingMapping.lastSyncedAt ?? new Date()).toISOString();
      await recordDeliveryAttempt({
        tenantId: input.tenantId,
        connectionId: connection.id,
        providerId: this.providerId,
        contractVersion: connection.contractVersion,
        capability: 'lead_submission',
        direction: 'outbound',
        eventId: input.eventId ?? null,
        correlationId: input.correlationId ?? null,
        idempotencyKey,
        status: 'succeeded',
        httpStatus: 200,
        latencyMs: 0,
        metadata: {
          reconciledFromMapping: true,
          externalEntityId: existingMapping.externalEntityId,
        },
        updateConnectionMetrics: false,
      });

      return {
        adapter: 'HttpClientCrmAdapter',
        mode: this.mode,
        externalCrmRef: existingMapping.externalEntityId,
        syncedAt,
      };
    }

    const client = new SafeIntegrationHttpClient({
      providerId: this.providerId,
      baseUrl: this.endpointConfig.baseUrl,
      allowedHosts: this.endpointConfig.allowedHosts,
      allowInsecureLocalhost: this.endpointConfig.allowInsecureLocalhost,
      timeoutMs: this.endpointConfig.timeoutMs,
      maxRetries: this.endpointConfig.maxRetries,
      backoffOptions: this.endpointConfig.backoffOptions,
      secretStore: this.secretStore,
      fetchImpl: this.fetchImpl,
      nodeEnv: this.nodeEnv,
    });

    const started = Date.now();
    try {
      const response = await client.requestJson<unknown>({
        method: 'POST',
        path: this.endpointConfig.leadIntakePath,
        tenantId: input.tenantId,
        correlationId: input.correlationId,
        idempotencyKey,
        contractVersion: connection.contractVersion,
        secretRef: connection.secretRef as SecretReference,
        body: {
          ...(input.extraFields ?? {}),
          tenantId: input.tenantId,
          leadIntakeId: input.leadIntakeId,
          applicantName: input.applicantName,
          productInterest: input.productInterest,
        },
        egressPolicy: {
          maxAllowedClassification: provider?.maxDataClassification ?? 'confidential',
          approvedFieldAllowlist: [
            'tenantId',
            'leadIntakeId',
            'applicantName',
            'productInterest',
          ],
          purpose: 'client_crm_lead_intake_sync',
          hasPermission: true,
          providerApproved: true,
        },
      });

      const parsed = ClientCrmLeadSubmitResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new NonRetryableEventError(
          'Client CRM response did not contain a valid externalCrmRef.',
          'INVALID_CLIENT_CRM_RESPONSE'
        );
      }

      const externalCrmRef = String(
        parsed.data.externalCrmRef ?? parsed.data.id ?? ''
      ).trim();
      const syncedAt =
        parsed.data.syncedAt ?? parsed.data.createdAt ?? new Date().toISOString();

      await this.mappingService.upsertConnectionMapping({
        tenantId: input.tenantId,
        connectionId: connection.id,
        providerId: this.providerId,
        internalEntityType: 'lead_intake',
        internalEntityId: String(input.leadIntakeId),
        externalEntityType: 'client_crm_lead',
        externalEntityId: externalCrmRef,
        lastSyncedAt: new Date(syncedAt),
      });

      await recordDeliveryAttempt({
        tenantId: input.tenantId,
        connectionId: connection.id,
        providerId: this.providerId,
        contractVersion: connection.contractVersion,
        capability: 'lead_submission',
        direction: 'outbound',
        eventId: input.eventId ?? null,
        correlationId: response.correlationId,
        idempotencyKey,
        attemptNumber: response.attempts,
        status: 'succeeded',
        httpStatus: response.status,
        latencyMs: response.latencyMs,
        metadata: {
          externalEntityId: externalCrmRef,
          blockedEgressFieldsCount: response.blockedEgressFields.length,
        },
        authStatusUpdate: 'verified',
      });

      return {
        adapter: 'HttpClientCrmAdapter',
        mode: this.mode,
        externalCrmRef,
        syncedAt,
      };
    } catch (error) {
      const isRetryable =
        error instanceof SafeHttpClientError ? error.retryable : false;
      const httpStatus =
        error instanceof SafeHttpClientError ? error.statusCode ?? null : null;
      const errorCode =
        error instanceof SafeHttpClientError || error instanceof NonRetryableEventError
          ? error.code
          : 'CLIENT_CRM_SYNC_ERROR';

      await recordDeliveryAttempt({
        tenantId: input.tenantId,
        connectionId: connection.id,
        providerId: this.providerId,
        contractVersion: connection.contractVersion,
        capability: 'lead_submission',
        direction: 'outbound',
        eventId: input.eventId ?? null,
        correlationId: input.correlationId ?? null,
        idempotencyKey,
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
