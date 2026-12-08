# DialPulse Integration Contracts & Connectivity Registry (`WSP-INT-024`)

**Owner Product:** DialPulse Workspace & Integration Platform (`AtharvaNavlekar/DialPulse-Integration-Service`)  
**Current Contract Version:** `1.0` (`CURRENT_CONTRACT_VERSION = '1.0'`)  
**Supported Contract Versions:** `['1.0']`  
**Contract Registry Source of Truth:** `src/server/integrations/contract-registry.ts`  
**Authenticated Discovery Endpoint:** `GET /api/integrations/contracts`

---

## 1. Architectural Ownership & Non-Negotiable Boundaries

DialPulse Workspace & Integration Platform is a single modular monolith. External applications remain separate systems and MUST be integrated exclusively through authenticated, versioned API contracts and approved event contracts:

| External System | Repository | Audited Commit SHA | Authority & Boundary |
| --- | --- | --- | --- |
| **Client CRM** | `AtharvaNavlekar/Client-CRM` | `f9e24ec752d169321ca4b1495a6d8f12337a9729` | Canonical leads, customer lifecycle, tenant CRM business rules |
| **Central CRM** | `AtharvaNavlekar/DialPulse-Central-CRM` | `2e8b8fa7a080a3d2a32b99ae6ae810ee49f0e920` | Platform staff identity, tenant provisioning, global governance |
| **DialPulse Web** | `AtharvaNavlekar/DialPulse-Web` | `0fbf99b9fbcae2c618cd4445a8e557e61e08f1a2` | Public marketing website and web acquisition intake |

**Strict Rules:**
- NEVER connect directly to Client CRM, Central CRM, or DialPulse Web production databases.
- NEVER modify external repository codebases from Workspace tasks.
- NEVER assume Firebase Auth UID equals Central CRM staff ID (`staffId`).
- NEVER expose plaintext secrets in PostgreSQL, API responses, logs, or frontend bundles.
- NEVER send `restricted` KYC/financial fields (`Aadhaar`, `PAN`, bank accounts, IFSC, salary slips, ITR, CVV) to unapproved external endpoints (`evaluateDataEgressPolicy`).

---

## 2. Versioning, Headers, Error Envelopes & Deprecation Policy

### 2.1 Standard Transport & Correlation Headers
Every outbound integration HTTP request (`SafeIntegrationHttpClient`) sends:
- `X-Correlation-Id` — End-to-end distributed trace identifier propagated from HTTP ingress -> `event_outbox` -> `event_inbox` -> outbound provider request -> `integration_delivery_attempts`.
- `X-Tenant-Id` — Internal verified DialPulse tenant identifier for explicit tenant scoping (never trusted unverified on inbound webhooks; derived server-side from `connectionId`).
- `X-DialPulse-Contract-Version` — Negotiated contract version (`1.0`).
- `Idempotency-Key` — Deterministic tenant-scoped key (`buildScopedIdempotencyKey`: `dp:<tenantId>:<scope>:<entityId>`) held constant across all bounded retries.

### 2.2 Standard Inbound Webhook Security Headers
Every inbound webhook to `POST /api/integrations/webhooks/:providerId/:connectionId` requires:
- `Content-Type: application/json` (body limit `256kb`, captured as raw bytes before JSON parsing)
- `x-dialpulse-signature: v1=<64-hex-hmac-sha256>` computed over `${timestamp}.${rawBodyBytes}`
- `x-dialpulse-timestamp: <unix-epoch-seconds>` (`<= 300s` replay window, `<= 60s` future clock skew guard)
- `x-dialpulse-event-id: <provider-event-id>` (or top-level `eventId` in verified JSON body)

### 2.3 Canonical Error Envelope (`IntegrationErrorEnvelopeSchema`)
All normalized contract errors carry:
```json
{
  "errorCode": "CONTRACT_UNAVAILABLE",
  "message": "Sanitized, secret-free human-readable description",
  "retryable": false,
  "contractVersion": "1.0",
  "correlationId": "corr-...",
  "httpStatus": 503,
  "details": {}
}
```

### 2.4 Deprecation & Backward Compatibility Policy (`CONTRACT_DEPRECATION_POLICY`)
- **Backward Compatibility:** Additive optional fields remain within the same major contract version (`1.x`). Breaking schema or semantic changes increment major version (`2.0`).
- **Minimum Deprecation Notice:** `90` days prior to sunset (`evaluateContractCompatibility` returns `{ compatible: true, deprecated: true, warning }` during the deprecation window).
- **Sunset Behavior:** Requests or connections targeting unsupported or sunset versions fail closed with `CONTRACT_VERSION_UNSUPPORTED` (non-retryable).

---

## 3. Audited Real External API Contract Matrix

Each external capability is classified strictly by direct audit of the external repository source code:
- `VERIFIED_EXISTING` — Real endpoint verified in external repo and callable without missing contract parts.
- `VERIFIED_INCOMPLETE` — Real endpoint exists in external repo, but lacks S2S auth, tenant scoping, or idempotency required for safe production automation.
- `NOT_IMPLEMENTED` — No endpoint or server implementation exists in the external repo.
- `BLOCKED_PENDING_OWNER_CONTRACT` — Cannot proceed until external system owner publishes and deploys a signed S2S contract.

### 3.1 Client CRM (`AtharvaNavlekar/Client-CRM` @ `f9e24ec`)

| Capability | Audited Endpoint | Audit Status | Auth & Tenant Scope | Idempotency & Duplicate Risk |
| --- | --- | --- | --- | --- |
| Readiness Health Check | `GET /health/ready` | `VERIFIED_EXISTING` | Public readiness probe (no tenant header required) | Idempotent `GET` (no side effects). Validated via `ClientCrmHealthResponseSchema`. |
| Outbound Lead Creation / Sync | `POST /api/leads` | `VERIFIED_INCOMPLETE` | **Human JWT only** (`req.user.tenantId`); **NO S2S auth or `X-Tenant-Id` service grant** | **NOT idempotent** (direct SQL `INSERT`, no `Idempotency-Key` guard). **HIGH duplicate side-effect risk** on crash-before-ack. Workspace mitigates via `external_id_mappings` pre-flight check before `POST`, and keeps live sync `BLOCKED` until S2S idempotent endpoint ships. |
| Lead Lookup / Reconciliation | `GET /api/leads` | `VERIFIED_INCOMPLETE` | Human JWT only (`req.user.tenantId`); hard `limit(100)`, no cursor pagination | Read-only `GET`. Cannot reconcile reliably for >100 leads or via S2S token yet. |
| Outbound Webhooks to Workspace | None | `NOT_IMPLEMENTED` | None | No webhook emitter exists in `Client-CRM`. |

**Proposed Owner Contract (Required in `Client-CRM` before Live Cutover):**
- `POST /api/integrations/v1/leads` — S2S JWT (`aud: client-crm`, `iss: dialpulse-workspace`, `scope: leads:write`, `tenantId` claim), mandatory `Idempotency-Key` persisted in DB (`201` created / `200` replay), standard error envelope, returns `{ externalCrmRef, syncedAt }`.
- `GET /api/integrations/v1/leads?externalRef=...&cursor=...&limit=...` — S2S JWT (`scope: leads:read`) with cursor pagination.
- Outbound HMAC-SHA256 webhooks (`v1=<hex>`) targeting `POST /api/integrations/webhooks/client_crm/:connectionId` for `lead.status_changed` / `lead.converted`.

### 3.2 Central CRM (`AtharvaNavlekar/DialPulse-Central-CRM` @ `2e8b8fa`)

| Capability | Audited Endpoint | Audit Status | Auth & Tenant Scope | Idempotency & Duplicate Risk |
| --- | --- | --- | --- | --- |
| Platform System Health | `GET /api/platform/system/health` | `VERIFIED_EXISTING` | Public / platform health check | Idempotent `GET`. Validated via `CentralCrmHealthResponseSchema`. |
| Tenant Status Inspection | `GET /api/platform/tenants/:id` | `VERIFIED_INCOMPLETE` | **Human platform staff JWT only**; string tenant IDs (`tnt_<slug>_<ts>`) — no numeric Workspace ID mapping | Read-only `GET`. Requires S2S service JWT and tenant external-ID mapping before live status enforcement. |
| Firebase UID Membership Lookup | None | `NOT_IMPLEMENTED` | None (`users` table uses internal `staffId`, not Firebase `uid`) | Not implemented in `DialPulse-Central-CRM`. |
| Outbound Tenant Lifecycle Webhooks | None (`svc_webhook_dispatcher` is static seed data only) | `NOT_IMPLEMENTED` | None | No live HTTP webhook dispatcher implemented in `DialPulse-Central-CRM`. |

**Proposed Owner Contract (Required in `DialPulse-Central-CRM` before Live Cutover):**
- `GET /api/integrations/v1/tenants/:externalTenantId/status` — S2S JWT (`scope: tenants:read`) returning `{ tenantId, status: 'active' | 'suspended' | 'offboarded', active: boolean }`.
- `GET /api/integrations/v1/users/:firebaseUid/memberships` — S2S JWT (`scope: memberships:read`) backed by explicit `firebase_uid -> staff_id` link table.
- Outbound HMAC-SHA256 webhooks (`tenant.suspended`, `tenant.reactivated`, `membership.revoked`) targeting `POST /api/integrations/webhooks/central_crm/:connectionId`.

### 3.3 DialPulse Web (`AtharvaNavlekar/DialPulse-Web` @ `0fbf99b`)

| Capability | Audited Endpoint | Audit Status | Auth & Tenant Scope | Idempotency & Duplicate Risk |
| --- | --- | --- | --- | --- |
| Workspace Public Form & Webhook Intake | `POST /api/public/forms/:slug/submit` & `POST /api/integrations/webhooks/dialpulse_web/:connectionId` | `VERIFIED_EXISTING` | Public slug + rate limit (`25/min`), or raw-body HMAC-SHA256 webhook (`v1=<hex>`) | Fully idempotent (`uq_form_submissions_form_idempotency` / `uq_event_inbox_tenant_consumer_event`). |
| Website Server-Side Lead Dispatch | None (static React 19 + Vite marketing SPA with no backend server) | `NOT_IMPLEMENTED` | N/A | Marketing site currently renders static frontend pages without backend form dispatch to Workspace. |
| Website Health Probe | None | `NOT_IMPLEMENTED` | N/A | No API health endpoint exists on static SPA; `DialPulseWebAdapter.checkHealth()` honestly checks local Workspace intake configuration & secret reference resolution. |

**Proposed Owner Contract (Required in `DialPulse-Web` when Backend/Edge Intake Launches):**
- Website form submissions either embed/post directly to `POST /api/public/forms/:slug/submit` with `Idempotency-Key`, OR dispatch signed server-side webhooks (`web_enquiry_submitted`, `callback_requested`) to `POST /api/integrations/webhooks/dialpulse_web/:connectionId` conforming to `DialPulseWebEnquiryPayloadSchema`.

---

## 4. Secure Credential Management, Rotation & Webhook Overlap

### 4.1 Zero-Plaintext Storage Policy
- PostgreSQL `integration_connections` stores ONLY `SecretReference` metadata (`{ provider: 'gcp_secret_manager' | 'env_dev_only', secretName, version }`), NEVER plaintext tokens, passwords, or HMAC signing keys.
- `assertNonSensitiveConfig` rejects sensitive keys (`secret`, `token`, `password`, `api_key`, `private_key`, `hmac_key`, `credential`, `dsn`, etc.) inside `config` JSONB.
- `env_dev_only` is **strictly blocked in `NODE_ENV=production`** (`SECRET_ENV_DISALLOWED_IN_PROD`).
- `GoogleSecretManagerSecretStore` enforces `GCP_SECRET_MANAGER_PROJECT_ALLOWLIST` and uses Google ADC (`@google-cloud/secret-manager`). Live Cloud IAM connectivity remains explicitly `BLOCKED` in environments without configured allowlist + IAM `secretmanager.secretAccessor` bindings.

### 4.2 Credential Rotation with Grace-Window Overlap (`POST /api/integrations/connections/:id/rotate-credentials`)
1. Authorized administrator (`canManageConnections` / `canManageSettings`) submits `{ secretRef, graceWindowMinutes (0..1440), reason }`.
2. Backend validates the new `SecretReference` format AND verifies the new secret resolves non-empty via `SecretStore` BEFORE updating PostgreSQL (fails closed on missing/unreadable secret without breaking the active secret).
3. Inside `db.transaction`:
   - Moves the prior `secret_ref` to `previous_secret_ref`.
   - Sets `previous_secret_expires_at = now + graceWindowMinutes` (when `graceWindowMinutes > 0`; `null` for immediate cutover).
   - Stores new `secret_ref`, increments `credential_version`, sets `rotated_at` and `rotated_by_uid`.
   - Appends an immutable `activity_logs` audit entry (`integration.credentials_rotated`) containing ONLY masked reference labels (`provider:secretName@version`), never secret values.
4. **Dual-Secret Webhook Verification (`DialPulseHmacSha256Verifier`):**
   - Verifies incoming HMAC-SHA256 signatures against the active `secret_ref` first (`matchedSecretVersion: 'primary'`).
   - If active signature does not match AND `previous_secret_ref` is present AND `previous_secret_expires_at > now`, verifies against `previous_secret_ref` (`matchedSecretVersion: 'previous'`, `verifiedWithPreviousSecret: true`).
   - Immediately rejects `previous_secret_ref` signatures once `previous_secret_expires_at <= now` (`invalid_signature`, HTTP `401`).

---

## 5. Connection Operational States & Lifecycle API

Every tenant connection is classified into one of **7 explicit, honest operational states** (`deriveConnectionDisplayState` in `src/shared/integrations-console.ts`):
1. **Not configured** (`pending`, unverified)
2. **Credentials missing** (`authStatus = 'missing_secret'` or `SECRET_*` error code)
3. **Contract unavailable** (`planned_unapproved` provider or `CONTRACT_UNAVAILABLE` / `UNCONFIGURED_ADAPTER_*` error code)
4. **Connection failed** (`status = 'error'` or `authStatus = 'failed'`)
5. **Connected** (`status = 'active'` and verified)
6. **Suspended** (`status = 'disabled'`)
7. **Revoked** (`status = 'revoked'`, terminal — cannot be reactivated)

### Lifecycle & Diagnostics Endpoints (`/api/integrations/*`)
- `GET /api/integrations/contracts` — Versioned contract registry, audited external capability matrix, deprecation policy, and transport header conventions.
- `PATCH /api/integrations/connections/:id` — Configure non-sensitive config, scopes, `contractVersion`, `secretRef`, and `environment`.
- `POST /api/integrations/connections/:id/validate` — Non-mutating validation report (contract version compatibility, scope coverage, config safety, secret resolution check, adapter readiness).
- `POST /api/integrations/connections/:id/test` — Executes real adapter health probe (`checkHealth()`), persists `integration_delivery_attempts` (`direction: 'health_check'`), updates `lastCheckedAt` / `authStatus` / `lastFailureCode` / `failureCount`, and records audit log.
- `POST /api/integrations/connections/:id/rotate-credentials` — Atomic credential rotation with optional overlap grace window.
- `POST /api/integrations/connections/:id/activate` — Activates validated connection (blocks `planned_unapproved`, missing secrets, or revoked connections).
- `POST /api/integrations/connections/:id/suspend` (alias: `/disable`) — Suspends connection cleanly (blocks inbound webhooks and outbound deliveries).
- `POST /api/integrations/connections/:id/revoke` — Permanently revokes connection and clears overlap grace credentials.
- `GET /api/integrations/connections/:id/deliveries` — Paginated `integration_delivery_attempts` history (`outbound`, `inbound`, `health_check`) scoped to tenant.

---

## 6. Durable Delivery Pipeline Integration

- All outbound provider dispatches (e.g., `integration_lead_sync_requested` -> `provider:client_crm` consumer in `src/server/events/event-publisher.ts`) flow through `event_outbox` -> `event_inbox` (`DurableEventWorker`).
- Every outbound attempt, inbound webhook, and health probe records a row in `integration_delivery_attempts` (`tenant_id`, `connection_id`, `provider_id`, `contract_version`, `capability`, `direction`, `event_id`, `correlation_id`, `idempotency_key`, `attempt_number`, `status`, `http_status`, `latency_ms`, `error_code`, `sanitized_error`).
- Retryable upstream failures (`5xx`, `429`, timeouts, network errors) retry with exponential backoff + jitter up to `maxAttempts`, then transition cleanly to `dead_letter` (DLQ) for authorized replay (`POST /api/automations/events/:source/:id/replay`).
- Non-retryable contract/schema/auth errors (`4xx`, `INVALID_CLIENT_CRM_RESPONSE`, `CONTRACT_VERSION_UNSUPPORTED`) fail immediately to `dead_letter` without wasteful retry storms.
- `HttpClientCrmAdapter.syncLeadIntake` checks `external_id_mappings` BEFORE sending `POST` to Client CRM so crash-recovery retries or DLQ replays never duplicate an already-mapped lead.

---

## 7. Operational Runbook

1. **Onboarding a Provider Connection:** Create pending connection (`POST /api/integrations/connections`) with masked `SecretReference` -> Validate (`POST .../validate`) -> Run Health Probe (`POST .../test`) -> Activate (`POST .../activate`).
2. **Zero-Downtime Webhook Secret Rotation:** Provision version `N+1` in Secret Manager -> Call `POST .../rotate-credentials` with `graceWindowMinutes: 60` -> Update external sender to sign with version `N+1` -> Monitor `Webhook Activity` & `Delivery Attempts` -> After grace window expires, old secret is automatically rejected.
3. **Investigating Failures / DLQ:** Open `/settings/integrations` -> Check Connection operational state & `failureCount` / `dlqEventsCount` -> Inspect `ConnectionDetailsDrawer` Section 4 (Delivery & Health Attempt History) -> Fix root cause (endpoint/secret/contract) -> Replay from Dead-Letter Queue with operational reason.
4. **Live Cutover Gate (`WSP-INT-018`):** Live traffic to Client CRM or Central CRM MUST remain `BLOCKED` until: (a) external owners deploy the proposed S2S endpoints with native idempotency, (b) `GCP_SECRET_MANAGER_PROJECT_ALLOWLIST` and Cloud Run IAM `secretmanager.secretAccessor` are verified in staging, and (c) staging contract tests pass against live staging endpoints.
