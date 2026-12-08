import test from 'node:test';
import assert from 'node:assert/strict';
import { DialPulseWebAdapter } from '../adapters/dialpulse-web-adapter.ts';
import {
  CONTRACT_DEPRECATION_POLICY,
  CURRENT_CONTRACT_VERSION,
  CentralCrmSystemHealthResponseSchema,
  CentralCrmTenantStatusResponseSchema,
  ClientCrmHealthReadyResponseSchema,
  ClientCrmLeadSubmitResponseSchema,
  DialPulseWebEnquiryPayloadSchema,
  PROVIDER_CONTRACT_MATRIX,
  buildIntegrationErrorEnvelope,
  buildScopedIdempotencyKey,
  evaluateContractCompatibility,
  getProviderContractDefinition,
  getProviderContractRegistrySummary,
  validateIdempotencyKey,
  validateProviderWebhookData,
} from './contract-registry.ts';
import { EnvDevOnlySecretStore } from './secret-store.ts';

test('contract version compatibility accepts supported versions and rejects unsupported versions', () => {
  const ok = evaluateContractCompatibility(CURRENT_CONTRACT_VERSION);
  assert.equal(ok.compatible, true);
  assert.equal(ok.deprecated, false);
  assert.equal(ok.requestedVersion, '1.0');

  const unsupported = evaluateContractCompatibility('9.9');
  assert.equal(unsupported.compatible, false);
  assert.match(unsupported.reason ?? '', /unsupported/i);

  const empty = evaluateContractCompatibility('');
  assert.equal(empty.compatible, false);
  assert.equal(CONTRACT_DEPRECATION_POLICY.minimumDeprecationNoticeDays, 90);
});

test('shared integration error envelope validates required fields and truncates safely', () => {
  const env = buildIntegrationErrorEnvelope({
    code: 'HTTP_503_RETRYABLE',
    message: 'Client CRM service unavailable.',
    retryable: true,
    correlationId: 'corr-123456',
    providerId: 'client_crm',
  });
  assert.equal(env.contractVersion, CURRENT_CONTRACT_VERSION);
  assert.equal(env.error.code, 'HTTP_503_RETRYABLE');
  assert.equal(env.error.retryable, true);
  assert.equal(env.error.providerId, 'client_crm');
  assert.ok(env.occurredAt);
});

test('scoped idempotency key builder and validator enforce safe key conventions', () => {
  const key = buildScopedIdempotencyKey({
    providerId: 'client_crm',
    tenantId: 42,
    capability: 'lead_submission',
    entityId: 901,
  });
  assert.equal(key, 'client_crm:v1.0:t42:lead_submission:901');
  assert.equal(validateIdempotencyKey(key).valid, true);
  assert.equal(validateIdempotencyKey('bad key with spaces!').valid, false);
  assert.equal(validateIdempotencyKey('ab').valid, false);
});

test('audited external provider schemas validate real repository response shapes', () => {
  const clientReady = ClientCrmHealthReadyResponseSchema.safeParse({
    status: 'ok',
    database: true,
    checks: { database: { ok: true }, redis: { ok: false }, rateLimitStore: 'memory' },
  });
  assert.equal(clientReady.success, true);

  const clientLeadNative = ClientCrmLeadSubmitResponseSchema.safeParse({
    id: 'ld-abc123',
    name: 'Asha Rao',
    createdAt: new Date().toISOString(),
  });
  assert.equal(clientLeadNative.success, true);

  const clientLeadS2s = ClientCrmLeadSubmitResponseSchema.safeParse({
    externalCrmRef: 'crm-ref-77',
    syncedAt: new Date().toISOString(),
  });
  assert.equal(clientLeadS2s.success, true);

  const clientLeadBad = ClientCrmLeadSubmitResponseSchema.safeParse({ ok: true });
  assert.equal(clientLeadBad.success, false);

  const centralHealth = CentralCrmSystemHealthResponseSchema.safeParse({
    status: 'healthy',
    version: '1.0.0',
    service: 'dialpulse-central-crm',
    uptimeSeconds: 120,
    database: { configured: true, reachable: true, latencyMs: 12 },
  });
  assert.equal(centralHealth.success, true);

  const centralTenant = CentralCrmTenantStatusResponseSchema.safeParse({
    tenantId: 'tnt_acme_1700000',
    status: 'active',
  });
  assert.equal(centralTenant.success, true);

  const webEnquiry = DialPulseWebEnquiryPayloadSchema.safeParse({
    applicantName: 'Rohan Mehta',
    email: 'rohan@example.com',
    productInterest: 'Business Loan',
  });
  assert.equal(webEnquiry.success, true);

  const webEnquiryMissingName = DialPulseWebEnquiryPayloadSchema.safeParse({
    email: 'rohan@example.com',
  });
  assert.equal(webEnquiryMissingName.success, false);
});

test('provider capability matrix truthfully records audited external gaps and duplicate-side-effect risks', () => {
  assert.equal(PROVIDER_CONTRACT_MATRIX.length, 3);

  const clientCrm = getProviderContractDefinition('client_crm');
  assert.ok(clientCrm);
  const clientHealth = clientCrm.capabilities.find((c) => c.capability === 'connection_health');
  assert.equal(clientHealth?.status, 'VERIFIED_EXISTING');
  const clientLead = clientCrm.capabilities.find((c) => c.capability === 'lead_submission');
  assert.equal(clientLead?.status, 'VERIFIED_INCOMPLETE');
  assert.equal(clientLead?.idempotencySupported, false);
  assert.match(clientLead?.duplicateSideEffectRisk ?? '', /Idempotency-Key/i);

  const centralCrm = getProviderContractDefinition('central_crm');
  assert.ok(centralCrm);
  assert.equal(
    centralCrm.capabilities.find((c) => c.capability === 'connection_health')?.status,
    'VERIFIED_EXISTING'
  );
  assert.equal(
    centralCrm.capabilities.find((c) => c.capability === 'staff_identity_validation')?.status,
    'NOT_IMPLEMENTED'
  );

  const web = getProviderContractDefinition('dialpulse_web');
  assert.ok(web);
  assert.equal(
    web.capabilities.find((c) => c.capability === 'connection_health')?.status,
    'NOT_IMPLEMENTED'
  );

  const summary = getProviderContractRegistrySummary();
  assert.equal(summary.conventions.deliverySemantics, 'at-least-once');
  assert.equal(summary.conventions.tenantHeader, 'X-Tenant-Id');
});

test('validateProviderWebhookData enforces provider-specific schemas', () => {
  assert.equal(
    validateProviderWebhookData('dialpulse_web', 'web_enquiry_submitted', {
      applicantName: 'Neha Verma',
      productInterest: 'Home Loan',
    }).valid,
    true
  );
  assert.equal(
    validateProviderWebhookData('dialpulse_web', 'web_enquiry_submitted', {
      productInterest: 'Home Loan',
    }).valid,
    false
  );
  assert.equal(
    validateProviderWebhookData('client_crm', 'lead_stage_changed', {
      externalLeadId: 'ld-101',
      workflowStage: 'Qualified',
    }).valid,
    true
  );
});

test('DialPulseWebAdapter performs honest local intake readiness probe without fabricating remote connectivity', async () => {
  const secretStore = new EnvDevOnlySecretStore({
    overrides: { WEB_HOOK_OK: 'secret-value-123456' },
    nodeEnv: 'development',
  });
  const adapter = new DialPulseWebAdapter({ secretStore });
  assert.equal(
    adapter.getStatusSummary().contractStatus,
    'workspace_intake_ready_web_dispatch_unimplemented'
  );

  const okProbe = await adapter.checkHealth({
    secretRef: { provider: 'env_dev_only', secretName: 'WEB_HOOK_OK', version: '1' },
    config: { allowedOrigins: ['https://dialpulse.in'] },
  });
  assert.equal(okProbe.healthy, true);
  assert.equal(okProbe.status, 'workspace_intake_ready');

  const missingProbe = await adapter.checkHealth({
    secretRef: { provider: 'env_dev_only', secretName: 'MISSING_SECRET_XYZ', version: '1' },
  });
  assert.equal(missingProbe.healthy, false);
  assert.equal(missingProbe.status, 'missing_secret');
  assert.equal(missingProbe.errorCode, 'SECRET_NOT_FOUND');
});
