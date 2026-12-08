import React, { useEffect } from 'react';
import { Activity, AlertTriangle, X } from 'lucide-react';
import {
  deriveConnectionDisplayState,
  mapCapabilityStatusMeta,
  mapWebhookOutcomeTone,
  maskSecretReferenceLabel,
  truncateDigest,
} from '../../shared/integrations-console.ts';
import type {
  ConnectionDetailsPayload,
  IntegrationConnectionRecord,
} from '../../shared/types.ts';
import { AlertBanner, Button, StatusIndicator } from '../ui/Primitives.tsx';

interface ConnectionDetailsDrawerProps {
  open: boolean;
  details: ConnectionDetailsPayload | null;
  loading: boolean;
  error: string | null;
  canManage?: boolean;
  onTestConnection?: (conn: IntegrationConnectionRecord) => Promise<void>;
  onOpenDlq?: () => void;
  onClose: () => void;
  formatTimestamp: (iso: string | Date) => string;
}

export function ConnectionDetailsDrawer({
  open,
  details,
  loading,
  error,
  canManage = false,
  onTestConnection,
  onOpenDlq,
  onClose,
  formatTimestamp,
}: ConnectionDetailsDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  if (!open) return null;

  const displayState = details
    ? deriveConnectionDisplayState(details.connection, details.provider)
    : null;
  const deliveryAttempts = details?.deliveryAttempts ?? [];
  const capabilities = details?.contractCapabilities ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="connection-details-title"
      className="fixed inset-0 z-50 flex justify-end bg-black/50"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-[var(--dp-background)] border-l border-[var(--dp-outline-variant)] h-full flex flex-col shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-[var(--dp-outline-variant)] flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h2
              id="connection-details-title"
              className="text-[17px] font-semibold text-[var(--dp-on-surface)] truncate"
            >
              {details?.connection.connectionName || 'Connection Details'}
            </h2>
            <p className="text-[12px] font-mono text-[var(--dp-on-surface-variant)]">
              {details
                ? `${details.connection.providerId} · #${details.connection.id} · contract v${details.connection.contractVersion ?? '1.0'}`
                : 'Inspecting connection...'}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close connection details"
            onClick={onClose}
            className="p-1.5 rounded-[var(--dp-radius-sm)] text-[var(--dp-on-surface-variant)] hover:text-[var(--dp-on-surface)] hover:bg-[var(--dp-surface-variant)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-6 text-[13px]">
          {loading && !details && (
            <div className="text-[var(--dp-on-surface-variant)]">
              Loading connection sections...
            </div>
          )}

          {error && <AlertBanner tone="error" message={error} />}

          {details && displayState && (
            <>
              {/* 1. Overview */}
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                    1. Connection State & Health
                  </h3>
                  <div className="flex items-center gap-2">
                    {canManage &&
                      onTestConnection &&
                      details.connection.status !== 'revoked' && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void onTestConnection(details.connection)}
                        >
                          <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                          Run Health Probe
                        </Button>
                      )}
                    {onOpenDlq && (details.connection.dlqEventsCount ?? 0) > 0 && (
                      <Button variant="secondary" size="sm" onClick={onOpenDlq}>
                        <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                        Inspect DLQ ({details.connection.dlqEventsCount})
                      </Button>
                    )}
                  </div>
                </div>
                <div className="p-4 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] bg-[var(--dp-surface-container-low)] grid grid-cols-2 sm:grid-cols-3 gap-3 text-[12px]">
                  <div>
                    <div className="text-[var(--dp-on-surface-variant)]">Operational State</div>
                    <div className="mt-1">
                      <StatusIndicator
                        tone={displayState.tone}
                        label={displayState.label}
                      />
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--dp-on-surface-variant)]">Auth Status</div>
                    <div className="font-mono text-[var(--dp-on-surface)] mt-1">
                      {details.connection.authStatus ?? 'unverified'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--dp-on-surface-variant)]">Environment</div>
                    <div className="font-mono text-[var(--dp-on-surface)] mt-1">
                      {details.connection.environment}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--dp-on-surface-variant)]">Last Check</div>
                    <div className="font-mono tabular-nums text-[var(--dp-on-surface)] mt-0.5">
                      {details.connection.lastCheckedAt
                        ? formatTimestamp(details.connection.lastCheckedAt)
                        : 'Never'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--dp-on-surface-variant)]">Last Delivery</div>
                    <div className="font-mono tabular-nums text-[var(--dp-on-surface)] mt-0.5">
                      {details.connection.lastDeliveryAt
                        ? formatTimestamp(details.connection.lastDeliveryAt)
                        : 'None'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--dp-on-surface-variant)]">Failures / Queues</div>
                    <div className="font-mono tabular-nums text-[var(--dp-on-surface)] mt-0.5">
                      {details.connection.failureCount ?? 0} fails ·{' '}
                      {details.connection.pendingEventsCount ?? 0} pending ·{' '}
                      {details.connection.dlqEventsCount ?? 0} DLQ
                    </div>
                  </div>
                </div>
                {details.connection.lastErrorSummary && (
                  <AlertBanner
                    tone="error"
                    message={`${details.connection.lastFailureCode ? `[${details.connection.lastFailureCode}] ` : ''}${details.connection.lastErrorSummary}`}
                  />
                )}
              </section>

              {/* 2. Masked Secret Reference & Credential Rotation */}
              <section className="space-y-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                  2. Credentials & Rotation Status
                </h3>
                <div className="p-3.5 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] bg-[var(--dp-surface-container-low)] space-y-2 text-[12px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--dp-on-surface-variant)]">
                      Active Secret Reference (v{details.connection.credentialVersion ?? 1})
                    </span>
                    <span className="font-mono text-[var(--dp-on-surface)]">
                      {maskSecretReferenceLabel(details.connection.secretRef)}
                    </span>
                  </div>
                  {details.connection.rotatedAt && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--dp-on-surface-variant)]">Last Rotated</span>
                      <span className="font-mono tabular-nums text-[var(--dp-on-surface)]">
                        {formatTimestamp(details.connection.rotatedAt)} by{' '}
                        {details.connection.rotatedByUid ?? 'admin'}
                      </span>
                    </div>
                  )}
                  {details.connection.previousSecretRef &&
                    details.connection.previousSecretExpiresAt && (
                      <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--dp-outline-variant)]">
                        <span className="text-[var(--dp-on-surface-variant)]">
                          Overlap Grace Secret
                        </span>
                        <span className="font-mono text-[var(--dp-on-surface)]">
                          {maskSecretReferenceLabel(details.connection.previousSecretRef)} (until{' '}
                          {formatTimestamp(details.connection.previousSecretExpiresAt)})
                        </span>
                      </div>
                    )}
                  <div className="text-[11px] text-[var(--dp-on-surface-variant)]">
                    Plaintext secret values are never stored in PostgreSQL or returned to the browser.
                  </div>
                </div>
              </section>

              {/* 3. Audited Contract Capabilities */}
              {capabilities.length > 0 && (
                <section className="space-y-2">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                    3. Contract Capabilities (v{details.connection.contractVersion ?? '1.0'})
                  </h3>
                  <div className="overflow-x-auto border border-[var(--dp-outline-variant)] rounded-[var(--dp-radius-sm)]">
                    <table className="w-full text-left text-[12px]">
                      <thead className="bg-[var(--dp-surface-container-low)] border-b border-[var(--dp-outline-variant)] text-[var(--dp-on-surface-variant)]">
                        <tr>
                          <th className="py-2 px-3 font-medium">Capability</th>
                          <th className="py-2 px-3 font-medium">Audit Status</th>
                          <th className="py-2 px-3 font-medium">Idempotent</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--dp-outline-variant)]">
                        {capabilities.map((cap) => {
                          const meta = mapCapabilityStatusMeta(cap.status);
                          return (
                            <tr key={cap.capability} className="align-top">
                              <td className="py-2 px-3">
                                <div className="font-medium text-[var(--dp-on-surface)]">
                                  {cap.label}
                                </div>
                                <div className="font-mono text-[11px] text-[var(--dp-on-surface-variant)]">
                                  {cap.auditedEndpoint || 'No external endpoint'}
                                </div>
                              </td>
                              <td className="py-2 px-3">
                                <StatusIndicator tone={meta.tone} label={meta.label} />
                              </td>
                              <td className="py-2 px-3 font-mono">
                                {cap.idempotencySupported ? 'Yes' : 'No (risk)'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 4. Delivery Attempt History */}
              <section className="space-y-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                  4. Delivery & Health Attempt History ({details.deliveryTotal ?? deliveryAttempts.length})
                </h3>
                {deliveryAttempts.length === 0 ? (
                  <div className="p-3.5 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] text-[12px] text-[var(--dp-on-surface-variant)]">
                    No outbound deliveries, inbound webhooks, or health probes recorded yet.
                  </div>
                ) : (
                  <div className="overflow-x-auto border border-[var(--dp-outline-variant)] rounded-[var(--dp-radius-sm)]">
                    <table className="w-full text-left text-[12px]">
                      <thead className="bg-[var(--dp-surface-container-low)] border-b border-[var(--dp-outline-variant)] text-[var(--dp-on-surface-variant)]">
                        <tr>
                          <th className="py-2 px-3 font-medium">Time</th>
                          <th className="py-2 px-3 font-medium">Capability</th>
                          <th className="py-2 px-3 font-medium">Outcome</th>
                          <th className="py-2 px-3 font-medium">HTTP / ms</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--dp-outline-variant)]">
                        {deliveryAttempts.map((att) => (
                          <tr key={att.id} className="align-top">
                            <td className="py-2 px-3 font-mono tabular-nums">
                              {formatTimestamp(att.createdAt)}
                            </td>
                            <td className="py-2 px-3 font-mono">
                              <div>{att.capability}</div>
                              <div className="text-[11px] text-[var(--dp-on-surface-variant)]">
                                {att.direction}
                              </div>
                            </td>
                            <td className="py-2 px-3">
                              <StatusIndicator
                                tone={
                                  att.status === 'succeeded'
                                    ? 'success'
                                    : att.status === 'blocked'
                                      ? 'warning'
                                      : 'error'
                                }
                                label={att.status}
                              />
                              {att.sanitizedError && (
                                <div className="text-[11px] text-[var(--dp-error)] mt-0.5 max-w-xs truncate">
                                  {att.errorCode ? `[${att.errorCode}] ` : ''}
                                  {att.sanitizedError}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums">
                              {att.httpStatus ?? '—'} / {att.latencyMs ?? '—'}ms
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 5. Non-sensitive Provider Config & Scopes */}
              <section className="space-y-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                  5. Non-Sensitive Config & Granted Scopes
                </h3>
                <div className="p-3 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] bg-[var(--dp-surface-container-low)] font-mono text-[12px] text-[var(--dp-on-surface)]">
                  Scopes:{' '}
                  {details.connection.allowedScopes.length > 0
                    ? details.connection.allowedScopes.join(', ')
                    : 'None'}
                </div>
                <pre className="p-3.5 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] bg-[var(--dp-surface-container-low)] font-mono text-[12px] overflow-x-auto text-[var(--dp-on-surface)]">
                  {JSON.stringify(details.connection.config ?? {}, null, 2)}
                </pre>
              </section>

              {/* 6. Webhook Activity */}
              <section className="space-y-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                  6. Webhook Activity ({details.webhookTotal})
                </h3>
                {details.recentWebhooks.length === 0 ? (
                  <div className="p-3.5 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] text-[12px] text-[var(--dp-on-surface-variant)]">
                    No inbound webhook deliveries recorded for this connection yet.
                  </div>
                ) : (
                  <div className="overflow-x-auto border border-[var(--dp-outline-variant)] rounded-[var(--dp-radius-sm)]">
                    <table className="w-full text-left text-[12px]">
                      <thead className="bg-[var(--dp-surface-container-low)] border-b border-[var(--dp-outline-variant)] text-[var(--dp-on-surface-variant)]">
                        <tr>
                          <th className="py-2 px-3 font-medium">Received</th>
                          <th className="py-2 px-3 font-medium">Outcome</th>
                          <th className="py-2 px-3 font-medium">SHA-256</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--dp-outline-variant)]">
                        {details.recentWebhooks.map((log) => (
                          <tr key={log.id}>
                            <td className="py-2 px-3 font-mono tabular-nums">
                              {formatTimestamp(log.receivedAt)}
                            </td>
                            <td className="py-2 px-3">
                              <StatusIndicator
                                tone={mapWebhookOutcomeTone(log.verificationOutcome)}
                                label={log.verificationOutcome}
                              />
                            </td>
                            <td className="py-2 px-3 font-mono">
                              {truncateDigest(log.payloadSha256)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 7. Related External Mappings */}
              <section className="space-y-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                  7. Related External Mappings ({details.relatedMappings.length})
                </h3>
                {details.relatedMappings.length === 0 ? (
                  <div className="p-3.5 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] text-[12px] text-[var(--dp-on-surface-variant)]">
                    No external ID mappings linked to this connection.
                  </div>
                ) : (
                  <div className="overflow-x-auto border border-[var(--dp-outline-variant)] rounded-[var(--dp-radius-sm)]">
                    <table className="w-full text-left text-[12px]">
                      <thead className="bg-[var(--dp-surface-container-low)] border-b border-[var(--dp-outline-variant)] text-[var(--dp-on-surface-variant)]">
                        <tr>
                          <th className="py-2 px-3 font-medium">Internal</th>
                          <th className="py-2 px-3 font-medium">External</th>
                          <th className="py-2 px-3 font-medium">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--dp-outline-variant)]">
                        {details.relatedMappings.map((m) => (
                          <tr key={m.id}>
                            <td className="py-2 px-3 font-mono">
                              {m.internalEntityType}:{m.internalEntityId}
                            </td>
                            <td className="py-2 px-3 font-mono">
                              {m.externalEntityType}:{m.externalEntityId}
                            </td>
                            <td className="py-2 px-3 font-mono">{m.mappingStatus}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 8. Audit History */}
              <section className="space-y-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--dp-on-surface-variant)]">
                  8. Audit History ({details.auditHistory.length})
                </h3>
                {details.auditHistory.length === 0 ? (
                  <div className="p-3.5 rounded-[var(--dp-radius-sm)] border border-[var(--dp-outline-variant)] text-[12px] text-[var(--dp-on-surface-variant)]">
                    No connection lifecycle audit events recorded yet.
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--dp-outline-variant)] border border-[var(--dp-outline-variant)] rounded-[var(--dp-radius-sm)]">
                    {details.auditHistory.map((entry) => (
                      <div key={entry.id} className="p-3 space-y-1 text-[12px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-[var(--dp-on-surface)]">
                            {entry.action}
                          </span>
                          <span className="font-mono tabular-nums text-[11px] text-[var(--dp-on-surface-variant)]">
                            {formatTimestamp(entry.createdAt)}
                          </span>
                        </div>
                        <div className="text-[var(--dp-on-surface-variant)]">
                          {entry.summary}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        <div className="px-6 py-3.5 border-t border-[var(--dp-outline-variant)] flex justify-end">
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
