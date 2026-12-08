import {
  CURRENT_CONTRACT_VERSION,
  DialPulseWebEnquiryPayloadSchema,
} from '../integrations/contract-registry.ts';
import type { AdapterMode, SecretReference, SecretStore } from '../integrations/contracts.ts';
import { defaultSecretStore, validateSecretReference } from '../integrations/secret-store.ts';

export const DIALPULSE_WEB_MISSING_CONTRACT_DETAILS = [
  'DialPulse-Web (0fbf99b) is a pure client-side React/Vite SPA with no backend server or JSON health endpoint.',
  'Website Contact/Home forms currently simulate submission locally and do not yet dispatch to Workspace /api/public/forms/:slug/submit or a server-side HMAC webhook proxy.',
  'Browser code must never embed HMAC signing secrets; owner approval is required for either direct public-form submission with CORS allowlist or an edge/server webhook proxy.',
] as const;

export interface DialPulseWebHealthCheckResult {
  healthy: boolean;
  contractAvailable: boolean;
  status: 'workspace_intake_ready' | 'missing_secret' | 'contract_unavailable';
  httpStatus: number | null;
  latencyMs: number;
  message: string;
  errorCode?: string;
}

export class DialPulseWebAdapter {
  readonly mode: AdapterMode = 'live_api';
  readonly providerId = 'dialpulse_web';
  readonly contractVersion = CURRENT_CONTRACT_VERSION;
  readonly contractStatus: 'workspace_intake_ready_web_dispatch_unimplemented' =
    'workspace_intake_ready_web_dispatch_unimplemented';
  private readonly secretStore: SecretStore;

  constructor(options: { secretStore?: SecretStore } = {}) {
    this.secretStore = options.secretStore ?? defaultSecretStore;
  }

  getStatusSummary() {
    return {
      providerId: this.providerId,
      mode: this.mode,
      contractStatus: this.contractStatus,
      missingContractDetails: [...DIALPULSE_WEB_MISSING_CONTRACT_DETAILS],
    };
  }

  /**
   * DialPulse-Web has no backend health API; this probe honestly validates local
   * Workspace webhook secret resolution and allowedOrigins configuration without
   * claiming a remote DialPulse-Web backend handshake occurred.
   */
  async checkHealth(options: {
    secretRef: SecretReference;
    config?: Record<string, unknown>;
  }): Promise<DialPulseWebHealthCheckResult> {
    const started = Date.now();
    const secretCheck = await validateSecretReference(
      options.secretRef,
      this.secretStore
    );

    if (!secretCheck.valid) {
      return {
        healthy: false,
        contractAvailable: false,
        status: 'missing_secret',
        httpStatus: null,
        latencyMs: Date.now() - started,
        message:
          secretCheck.message ??
          'Webhook signing secret reference could not be resolved.',
        errorCode: secretCheck.code ?? 'SECRET_NOT_FOUND',
      };
    }

    const allowedOrigins = options.config?.allowedOrigins;
    const hasOrigins =
      Array.isArray(allowedOrigins) &&
      allowedOrigins.some((o) => typeof o === 'string' && o.trim().length > 0);

    return {
      healthy: true,
      contractAvailable: true,
      status: 'workspace_intake_ready',
      httpStatus: null,
      latencyMs: Date.now() - started,
      message: hasOrigins
        ? 'Workspace HMAC webhook intake secret verified and allowedOrigins configured. Remote DialPulse-Web server dispatch remains pending website owner implementation.'
        : 'Workspace HMAC webhook intake secret verified. Configure allowedOrigins in connection config once DialPulse-Web dispatch is implemented.',
    };
  }

  validateInboundEnquiry(payload: Record<string, unknown>) {
    return DialPulseWebEnquiryPayloadSchema.safeParse(payload);
  }
}
