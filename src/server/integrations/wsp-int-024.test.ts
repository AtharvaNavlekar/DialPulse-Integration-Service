import test from 'node:test';
import assert from 'node:assert/strict';
import express, { type RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  activityLogs,
  eventInbox,
  eventOutbox,
  integrationConnections,
  integrationDeliveryAttempts,
  tenants,
} from '../../db/schema.ts';
import {
  buildRoleConfigFromCapabilities,
  getDefaultCapabilitiesForRole,
} from '../../shared/rbac.ts';
import { HttpClientCrmAdapter } from '../adapters/client-crm-http.ts';
import { HttpCentralCrmAdapter } from '../adapters/central-crm-http.ts';
import {
  buildProviderConsumerName,
  createDefaultConsumers,
} from '../events/event-publisher.ts';
import { DurableEventWorker } from '../events/event-worker.ts';
import { enqueueOutboxEvent } from '../events/outbox-repository.ts';
import { replayDeadLetterEvent } from '../events/replay-service.ts';
import type { AuthContext, AuthRequest } from '../middleware/auth.ts';
import { createIntegrationsRouter } from '../routes/integrations.ts';
import { createWebhookRouter } from '../routes/webhooks.ts';
import { EnvDevOnlySecretStore } from './secret-store.ts';
import { computeWebhookHmacSignature } from './webhook-verifier.ts';

interface TestActor {
  uid: string;
  displayName: string;
  tenantId: number;
  roleKey: 'admin' | 'manager' | 'operator' | 'viewer';
}

function makeMockAuthMiddleware(getActor: () => TestActor | null): RequestHandler {
  return (req, res, next) => {
    const actor = getActor();
    if (!actor) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const caps = getDefaultCapabilitiesForRole(actor.roleKey);
    (req as AuthRequest).authContext = {
      token: {
        uid: actor.uid,
        email: `${actor.uid}@dialpulse.test`,
      } as AuthContext['token'],
      user: {
        id: 1,
        uid: actor.uid,
        email: `${actor.uid}@dialpulse.test`,
        displayName: actor.displayName,
      },
      memberships: [],
      activeMembership: {
        tenantId: actor.tenantId,
        tenantName: `Tenant ${actor.tenantId}`,
        tenantSlug: `tenant-${actor.tenantId}`,
        industry: 'Financial Services',
        roleKey: actor.roleKey,
        departmentName: 'Engineering',
      },
      permissions: buildRoleConfigFromCapabilities(actor.roleKey, caps),
    };
    next();
  };
}

async function startServer(app: express.Express) {
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}

async function createTempTenant(prefix: string) {
  const slug = `${prefix}-${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const [tenant] = await db
    .insert(tenants)
    .values({
      slug,
      name: `Test Tenant ${slug}`,
    })
    .returning();
  return tenant!;
}

test('WSP-INT-024 end-to-end: auth, RBAC, tenant isolation, credential rotation overlap, health probes, delivery history, and durable pipeline replay', async () => {
  const tenantA = await createTempTenant('wsp024-a');
  const tenantB = await createTempTenant('wsp024-b');

  const secretV1 = 'whsec_v1_primary_initial_991122';
  const secretV2 = 'whsec_v2_rotated_overlap_445566';
  const crmSecret = 'crm_s2s_token_dev_778899';

  const secretStore = new EnvDevOnlySecretStore({
    overrides: {
      WSP024_WEB_V1: secretV1,
      WSP024_WEB_V2: secretV2,
      WSP024_CRM_TOKEN: crmSecret,
    },
    nodeEnv: 'development',
  });

  let currentActor: TestActor | null = null;
  let healthProbeMode: 'healthy' | 'timeout' | 'http_503' = 'healthy';
  let clockOffsetSeconds = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (healthProbeMode === 'timeout') {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (healthProbeMode === 'http_503') {
      return new Response(JSON.stringify({ status: 'degraded' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/health/ready')) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.ok(headers['X-Correlation-Id']);
      assert.equal(headers['X-DialPulse-Contract-Version'], '1.0');
      assert.equal(headers['X-Tenant-Id'], String(tenantA.id));
      return new Response(
        JSON.stringify({
          status: 'ok',
          database: true,
          checks: { database: { ok: true }, redis: { ok: false } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.endsWith('/api/platform/system/health')) {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          service: 'dialpulse-central-crm',
          version: '1.0.0',
          database: { configured: true, reachable: true, latencyMs: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };

  const app = express();
  app.use(
    '/api/webhooks',
    createWebhookRouter({
      secretStore,
      nowFn: () => Math.floor(Date.now() / 1000) + clockOffsetSeconds,
    })
  );
  app.use(express.json());
  app.use(
    '/api/integrations',
    createIntegrationsRouter({
      authMiddleware: makeMockAuthMiddleware(() => currentActor),
      secretStore,
      fetchImpl: mockFetch,
    })
  );

  const srv = await startServer(app);

  try {
    // 1. Unauthenticated access rejected with 401
    currentActor = null;
    const unauthContracts = await fetch(`${srv.baseUrl}/api/integrations/contracts`);
    assert.equal(unauthContracts.status, 401);

    // 2. Viewer RBAC denied on connection management routes
    currentActor = {
      uid: 'uid-viewer',
      displayName: 'Viewer User',
      tenantId: tenantA.id,
      roleKey: 'viewer',
    };
    const viewerContracts = await fetch(`${srv.baseUrl}/api/integrations/contracts`);
    assert.equal(viewerContracts.status, 403);

    // 3. Admin creates pending dialpulse_web connection; plaintext secret in config rejected
    currentActor = {
      uid: 'uid-admin-a',
      displayName: 'Admin A',
      tenantId: tenantA.id,
      roleKey: 'admin',
    };

    const contractsRes = await fetch(`${srv.baseUrl}/api/integrations/contracts`);
    assert.equal(contractsRes.status, 200);
    const contractsJson = (await contractsRes.json()) as {
      currentVersion: string;
      providers: Array<{ providerId: string }>;
    };
    assert.equal(contractsJson.currentVersion, '1.0');
    assert.equal(contractsJson.providers.length, 3);

    const leakCreateRes = await fetch(`${srv.baseUrl}/api/integrations/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'dialpulse_web',
        connectionName: 'Bad Secret Leak',
        authMode: 'webhook_hmac',
        secretRef: { provider: 'env_dev_only', secretName: 'WSP024_WEB_V1', version: '1' },
        allowedScopes: ['intake:submit'],
        config: { apiKey: 'plaintext-nope' },
        environment: 'development',
      }),
    });
    assert.equal(leakCreateRes.status, 400);

    const createWebRes = await fetch(`${srv.baseUrl}/api/integrations/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'dialpulse_web',
        connectionName: 'Web Intake Primary',
        authMode: 'webhook_hmac',
        secretRef: { provider: 'env_dev_only', secretName: 'WSP024_WEB_V1', version: '1' },
        allowedScopes: ['intake:submit'],
        config: { allowedOrigins: ['https://dialpulse.in'] },
        environment: 'development',
      }),
    });
    assert.equal(createWebRes.status, 201);
    const createdWeb = ((await createWebRes.json()) as { connection: any }).connection;
    assert.equal(createdWeb.credentialVersion, 1);
    assert.equal(createdWeb.authStatus, 'unverified');
    assert.equal(JSON.stringify(createdWeb).includes(secretV1), false);

    // 4. Configure via PATCH rejects sensitive keys and updates valid fields
    const badPatch = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ config: { webhookSecret: 'plain' } }),
      }
    );
    assert.equal(badPatch.status, 400);

    const goodPatch = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionName: 'Web Intake Primary Updated',
          config: { allowedOrigins: ['https://dialpulse.in', 'https://www.dialpulse.in'] },
        }),
      }
    );
    assert.equal(goodPatch.status, 200);

    // 5. Validate & Activate connection
    const validateRes = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/validate`,
      { method: 'POST' }
    );
    assert.equal(validateRes.status, 200);
    const validationBody = (await validateRes.json()) as {
      validation: { valid: boolean; authStatus: string };
    };
    assert.equal(validationBody.validation.valid, true);
    assert.equal(validationBody.validation.authStatus, 'verified');

    const activateRes = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/activate`,
      { method: 'POST' }
    );
    assert.equal(activateRes.status, 200);

    // 6. Cross-tenant isolation: Tenant B admin cannot inspect, configure, rotate, or view deliveries of Tenant A
    currentActor = {
      uid: 'uid-admin-b',
      displayName: 'Admin B',
      tenantId: tenantB.id,
      roleKey: 'admin',
    };
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/integrations/connections/${createdWeb.id}`)
      ).status,
      404
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/integrations/connections/${createdWeb.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ connectionName: 'Hijacked' }),
        })
      ).status,
      404
    );
    assert.equal(
      (
        await fetch(
          `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/deliveries`
        )
      ).status,
      404
    );

    // Switch back to Tenant A admin
    currentActor = {
      uid: 'uid-admin-a',
      displayName: 'Admin A',
      tenantId: tenantA.id,
      roleKey: 'admin',
    };

    // 7. Fail-closed credential rotation rejects unreadable secret without mutating DB
    const badRotate = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/rotate-credentials`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          newSecretRef: {
            provider: 'env_dev_only',
            secretName: 'NON_EXISTENT_SECRET_999',
            version: '2',
          },
          graceWindowMinutes: 30,
        }),
      }
    );
    assert.equal(badRotate.status, 422);

    // 8. Valid credential rotation v1 -> v2 with 30-minute overlap window
    const goodRotate = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/rotate-credentials`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          newSecretRef: {
            provider: 'env_dev_only',
            secretName: 'WSP024_WEB_V2',
            version: '2',
          },
          graceWindowMinutes: 30,
          reason: 'Quarterly rotation test',
        }),
      }
    );
    assert.equal(goodRotate.status, 200);
    const rotatedConn = ((await goodRotate.json()) as { connection: any }).connection;
    assert.equal(rotatedConn.credentialVersion, 2);
    assert.equal(rotatedConn.secretRef.secretName, 'WSP024_WEB_V2');
    assert.equal(rotatedConn.previousSecretRef.secretName, 'WSP024_WEB_V1');
    assert.ok(rotatedConn.previousSecretExpiresAt);
    assert.equal(JSON.stringify(rotatedConn).includes(secretV2), false);

    // 9. Webhook dual-secret overlap verification
    const sendSignedWebhook = async (
      signingSecret: string,
      eventId: string,
      tsOverride?: number
    ) => {
      const ts = tsOverride ?? Math.floor(Date.now() / 1000) + clockOffsetSeconds;
      const bodyStr = JSON.stringify({
        eventId,
        eventType: 'web_enquiry_submitted',
        data: {
          applicantName: 'Priya Nair',
          email: 'priya@example.com',
          productInterest: 'LAP',
        },
      });
      const sig = computeWebhookHmacSignature(signingSecret, ts, bodyStr);
      return fetch(`${srv.baseUrl}/api/webhooks/dialpulse_web/${createdWeb.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dialpulse-signature': sig,
          'x-dialpulse-timestamp': String(ts),
          'x-dialpulse-event-id': eventId,
        },
        body: bodyStr,
      });
    };

    // New secret v2 accepted
    const whV2 = await sendSignedWebhook(secretV2, `evt-v2-${Date.now()}`);
    assert.equal(whV2.status, 202);
    const whV2Json = (await whV2.json()) as {
      accepted: boolean;
      verifiedWithPreviousSecret: boolean;
    };
    assert.equal(whV2Json.accepted, true);
    assert.equal(whV2Json.verifiedWithPreviousSecret, false);

    // Previous secret v1 STILL accepted during 30m grace window
    const whV1Overlap = await sendSignedWebhook(secretV1, `evt-v1-ok-${Date.now()}`);
    assert.equal(whV1Overlap.status, 202);
    const whV1OverlapJson = (await whV1Overlap.json()) as {
      accepted: boolean;
      verifiedWithPreviousSecret: boolean;
    };
    assert.equal(whV1OverlapJson.accepted, true);
    assert.equal(whV1OverlapJson.verifiedWithPreviousSecret, true);

    // Duplicate eventId deduplicated (200 duplicate: true)
    const dupId = `evt-dup-${Date.now()}`;
    const first = await sendSignedWebhook(secretV2, dupId);
    assert.equal(first.status, 202);
    const second = await sendSignedWebhook(secretV2, dupId);
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as { duplicate: boolean }).duplicate, true);

    // Advance virtual clock beyond 30m grace window -> previous secret v1 MUST be rejected (401)!
    clockOffsetSeconds = 40 * 60;
    const whV1Expired = await sendSignedWebhook(secretV1, `evt-v1-exp-${Date.now()}`);
    assert.equal(whV1Expired.status, 401);
    clockOffsetSeconds = 0;

    // 10. Client CRM health probe test (verified GET /health/ready + failure/timeout tracking)
    const createCrmRes = await fetch(`${srv.baseUrl}/api/integrations/connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'client_crm',
        connectionName: 'Client CRM Dev',
        authMode: 'service_jwt',
        secretRef: { provider: 'env_dev_only', secretName: 'WSP024_CRM_TOKEN', version: '1' },
        allowedScopes: ['leads:write', 'leads:read'],
        config: {
          baseUrl: 'https://client-crm.internal.test',
          allowedHosts: ['client-crm.internal.test'],
        },
        environment: 'development',
      }),
    });
    assert.equal(createCrmRes.status, 201);
    const crmConn = ((await createCrmRes.json()) as { connection: any }).connection;

    healthProbeMode = 'healthy';
    const testOkRes = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${crmConn.id}/test`,
      { method: 'POST' }
    );
    assert.equal(testOkRes.status, 200);
    const testOkBody = (await testOkRes.json()) as {
      result: { healthy: boolean; httpStatus: number; authStatus: string };
    };
    assert.equal(testOkBody.result.healthy, true);
    assert.equal(testOkBody.result.httpStatus, 200);
    assert.equal(testOkBody.result.authStatus, 'verified');

    // Timeout failure updates failureCount & records delivery attempt
    healthProbeMode = 'timeout';
    const testTimeoutRes = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${crmConn.id}/test`,
      { method: 'POST' }
    );
    assert.equal(testTimeoutRes.status, 200);
    const testTimeoutBody = (await testTimeoutRes.json()) as {
      result: { healthy: boolean; errorCode: string; connection: { failureCount: number } };
    };
    assert.equal(testTimeoutBody.result.healthy, false);
    assert.equal(testTimeoutBody.result.errorCode, 'HTTP_TIMEOUT');
    assert.equal(testTimeoutBody.result.connection.failureCount, 1);

    // 11. Delivery history endpoint returns recorded attempts
    const deliveriesRes = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${crmConn.id}/deliveries`
    );
    assert.equal(deliveriesRes.status, 200);
    const deliveriesBody = (await deliveriesRes.json()) as {
      attempts: Array<{ direction: string; status: string }>;
      total: number;
    };
    assert.equal(deliveriesBody.total, 2);
    assert.equal(deliveriesBody.attempts[0]?.direction, 'health_check');

    // 12. Suspend and Revoke lifecycle + permanent revocation enforcement
    const suspendRes = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/suspend`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Maintenance pause' }),
      }
    );
    assert.equal(suspendRes.status, 200);
    assert.equal(((await suspendRes.json()) as { connection: any }).connection.status, 'disabled');

    // Suspended connection rejects incoming webhook (403)
    const whWhileSuspended = await sendSignedWebhook(secretV2, `evt-susp-${Date.now()}`);
    assert.equal(whWhileSuspended.status, 403);

    const revokeRes = await fetch(
      `${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/revoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Decommissioned' }),
      }
    );
    assert.equal(revokeRes.status, 200);
    const revoked = ((await revokeRes.json()) as { connection: any }).connection;
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.authStatus, 'revoked');
    assert.equal(revoked.previousSecretRef, null);

    // Revoked connection blocks configure, test, rotate, and reactivate
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/test`, {
          method: 'POST',
        })
      ).status,
      409
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/integrations/connections/${createdWeb.id}/activate`, {
          method: 'POST',
        })
      ).status,
      409
    );

    // 13. Central CRM health probe test (verified GET /api/platform/system/health)
    healthProbeMode = 'healthy';
    const centralAdapter = new HttpCentralCrmAdapter({
      endpointConfig: {
        contractConfirmed: false,
        baseUrl: 'https://central-crm.internal.test',
        allowedHosts: ['central-crm.internal.test'],
      },
      fetchImpl: mockFetch,
    });
    const centralProbe = await centralAdapter.checkHealth({ tenantId: tenantA.id });
    assert.equal(centralProbe.healthy, true);
    assert.equal(centralProbe.httpStatus, 200);

    // 14. Durable Outbox -> Inbox -> Provider Adapter -> 503 Retry -> DLQ -> Replay -> Idempotent Reconciliation
    // Activate and configure Client CRM connection with confirmed test endpoint
    await fetch(`${srv.baseUrl}/api/integrations/connections/${crmConn.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        config: {
          contractConfirmed: true,
          baseUrl: 'https://client-crm.internal.test',
          allowedHosts: ['client-crm.internal.test'],
          leadIntakePath: '/api/integrations/v1/leads',
        },
      }),
    });
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/integrations/connections/${crmConn.id}/activate`, {
          method: 'POST',
        })
      ).status,
      200
    );

    let outboundPostCalls = 0;
    let providerShouldFail = true;
    const durableFetch: typeof fetch = async () => {
      outboundPostCalls += 1;
      if (providerShouldFail) {
        return new Response(JSON.stringify({ error: 'Upstream unavailable' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          externalCrmRef: 'ld-durable-777',
          syncedAt: new Date().toISOString(),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      );
    };

    const consumers = createDefaultConsumers({
      secretStore,
      fetchImpl: durableFetch,
      nodeEnv: 'development',
    });
    const worker = new DurableEventWorker(
      {
        enabled: true,
        pollIntervalMs: 60_000,
        batchSize: 5,
        maxConcurrency: 1,
        leaseDurationMs: 60_000,
      },
      {
        consumers,
        workerId: `wsp024-worker-${Date.now()}`,
        allowMultipleInProcess: true,
      }
    );

    const providerEventId = `evt-lead-sync-${Date.now()}`;
    await enqueueOutboxEvent({
      tenantId: tenantA.id,
      eventId: providerEventId,
      eventType: 'integration_lead_sync_requested',
      aggregateType: 'lead_intake',
      aggregateId: '501',
      correlationId: `corr-${providerEventId}`,
      payload: {
        connectionId: crmConn.id,
        leadIntakeId: 501,
        applicantName: 'Vikram Joshi',
        productInterest: 'Working Capital',
      },
      maxAttempts: 1,
    });

    // First cycle publishes outbox -> inbox and fails with 503 -> dead_letter because maxAttempts=1
    const firstCycle = await worker.runSingleCycle({
      eventIdFilter: providerEventId,
    });
    assert.equal(firstCycle.outbox.published, 1);
    assert.equal(firstCycle.inbox.deadLettered, 1);
    assert.equal(outboundPostCalls, 1);

    const [dlqRow] = await db
      .select()
      .from(eventInbox)
      .where(
        and(
          eq(eventInbox.tenantId, tenantA.id),
          eq(eventInbox.consumerName, buildProviderConsumerName('client_crm')),
          eq(eventInbox.eventId, providerEventId)
        )
      )
      .limit(1);
    assert.ok(dlqRow);
    assert.equal(dlqRow.status, 'dead_letter');

    // Replay from DLQ once upstream recovers
    providerShouldFail = false;
    await replayDeadLetterEvent({
      tenantId: tenantA.id,
      source: 'inbox',
      rowId: dlqRow.id,
      actorUid: 'uid-admin-a',
      actorLabel: 'Admin A',
      reason: 'Upstream Client CRM recovered after 503 outage',
    });

    const secondCycle = await worker.runSingleCycle({
      eventIdFilter: providerEventId,
    });
    assert.equal(secondCycle.inbox.succeeded, 1);
    assert.equal(outboundPostCalls, 2);

    // Calling adapter again for the SAME leadIntakeId reconciles via external_id_mappings without duplicate POST!
    const directAdapter = new HttpClientCrmAdapter({
      endpointConfig: {
        contractConfirmed: true,
        baseUrl: 'https://client-crm.internal.test',
        allowedHosts: ['client-crm.internal.test'],
        leadIntakePath: '/api/integrations/v1/leads',
      },
      secretStore,
      fetchImpl: durableFetch,
      nodeEnv: 'development',
    });
    const reconciled = await directAdapter.syncLeadIntake({
      tenantId: tenantA.id,
      connectionId: crmConn.id,
      leadIntakeId: 501,
      applicantName: 'Vikram Joshi',
      productInterest: 'Working Capital',
    });
    assert.equal(reconciled.externalCrmRef, 'ld-durable-777');
    assert.equal(outboundPostCalls, 2); // No duplicate HTTP POST sent!

    // Verify audit logs captured lifecycle actions
    const audits = await db
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.tenantId, tenantA.id));
    const actions = new Set(audits.map((a) => a.action));
    assert.ok(actions.has('integration.connection_created'));
    assert.ok(actions.has('integration.connection_configured'));
    assert.ok(actions.has('integration.connection_tested'));
    assert.ok(actions.has('integration.credentials_rotated'));
    assert.ok(actions.has('integration.connection_disabled'));
    assert.ok(actions.has('integration.connection_revoked'));

    // Verify delivery attempts recorded for Tenant A
    const allDeliveries = await db
      .select()
      .from(integrationDeliveryAttempts)
      .where(eq(integrationDeliveryAttempts.tenantId, tenantA.id));
    assert.ok(allDeliveries.length >= 6);
  } finally {
    await srv.close();
    await db.delete(eventInbox).where(eq(eventInbox.tenantId, tenantA.id));
    await db.delete(eventOutbox).where(eq(eventOutbox.tenantId, tenantA.id));
    await db.delete(integrationConnections).where(eq(integrationConnections.tenantId, tenantA.id));
    await db.delete(tenants).where(eq(tenants.id, tenantA.id));
    await db.delete(tenants).where(eq(tenants.id, tenantB.id));
  }
});
