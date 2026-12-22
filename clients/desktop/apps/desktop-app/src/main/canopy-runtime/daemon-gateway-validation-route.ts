import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CredentialProbeOutcome,
  ModelGatewayCredentialPort,
} from '@canopy/core-runtime/node/github/core-integration';
import type { ModelGatewayCredentialValidation } from '@canopy/desktop-shared/types';
import {
  CORE_INTEGRATION_GRANTS,
  LOCAL_MODEL_GATEWAY_READ,
  type CoreIntegrationCredentialValidateParams,
} from '@canopy/protocol/canopy-core';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  GATEWAY_VALIDATE_REVISION,
  gatewayValidationVerdictSchema,
  type GatewayValidationVerdict,
} from '@canopy/protocol/model-gateway/discovery';
import { untilAborted } from '../canopy-cloud/daemon-cloud-endpoint-route';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const DAEMON_GATEWAY_VALIDATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const operation = 'core.integration.credential.validate';
const owner = new AbortController();
type Input = Parameters<ModelGatewayCredentialPort['validate']>[0];
type Request = Extract<
  CoreIntegrationCredentialValidateParams,
  { credentialKind: 'modelGateway.apiKey' }
> & {
  provisionalDeviceOrganizationId: string;
};

interface GatewaySession {
  readonly revision: number;
  validate(input: Request, signal: AbortSignal): Promise<unknown>;
}

async function attach(): Promise<GatewaySession | null> {
  if (getElectronDaemonHealth().isLatched()) return null;
  const { authorityId } = await getElectronDaemonFilesContext();
  const { client } = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:integration-credential',
      authorityId,
      interfaceKind: 'desktop',
      grants: [CORE_INTEGRATION_GRANTS.write, LOCAL_MODEL_GATEWAY_READ],
    },
    owner.signal,
  );
  if (
    isAdmittedAnotherBuildDaemon(client.identity) ||
    !client.manifest.has('operations', operation)
  )
    return null;
  return {
    revision: client.manifest.schemaRevisions?.get(operation) ?? 1,
    validate: (params, signal) =>
      client.instruction('core.integration.credential.validate', params, {
        signal,
      }),
  };
}

function legacyResult(
  input: Input,
  verdict: GatewayValidationVerdict,
): ModelGatewayCredentialValidation {
  if (verdict.valid) return { valid: true, error: null };
  const error =
    verdict.errorKind === 'invalid'
      ? !normalizeModelGatewayBaseUrl(input.baseUrl)
        ? 'The gateway URL is invalid.'
        : input.secret.trim()
          ? 'The gateway API key contains unsupported characters.'
          : 'Enter a gateway API key.'
      : verdict.errorKind === 'unauthorized'
        ? 'The gateway rejected this API key.'
        : 'Unable to reach the AI gateway.';
  return { valid: false, error };
}

/** Why core-daemon gave no verdict; logged as a fixed code, never daemon text. */
type GatewayUnavailableReason =
  | 'route_off'
  | 'not_offered'
  | 'old_revision'
  | 'malformed_reply'
  | 'deadline_exceeded'
  | 'daemon_refused'
  | 'daemon_unavailable';

function noteUnavailable(reason: GatewayUnavailableReason): void {
  logMainProcessWarn('AI gateway key validate daemon read', {
    code: 'daemon_unavailable',
    reason,
  });
}

// Bound attach and reply together. A lost reply never causes a second send.
export async function validateGatewayOnDaemon(
  input: Input,
  signal: AbortSignal,
  connect: () => Promise<GatewaySession | null> = attach,
): Promise<{
  outcome: CredentialProbeOutcome;
  legacy: ModelGatewayCredentialValidation | null;
}> {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  let verdict: GatewayValidationVerdict = {
    valid: false,
    errorKind: 'unreachable',
  };
  let unavailable: GatewayUnavailableReason | null = null;
  try {
    const session = DAEMON_GATEWAY_VALIDATE_PLATFORMS[
      hostPlatformOperatingSystem()
    ]
      ? await untilAborted(connect(), deadline)
      : null;
    if (session && session.revision >= GATEWAY_VALIDATE_REVISION) {
      // Only main supplies the provisional id, even on a renderer relay call.
      const { provisionalLocalGatewayId } = await untilAborted(
        import('../lib/local-model-gateway-store'),
        deadline,
      );
      deadline.throwIfAborted();
      const reply = await untilAborted(
        session.validate(
          {
            credentialKind: 'modelGateway.apiKey',
            organizationId: input.organizationId,
            baseUrl: input.baseUrl,
            secret: input.secret,
            ...(input.gatewayId && { gatewayId: input.gatewayId }),
            provisionalDeviceOrganizationId: provisionalLocalGatewayId(),
          },
          deadline,
        ),
        deadline,
      );
      const parsed = gatewayValidationVerdictSchema.safeParse(reply);
      if (parsed.success) verdict = parsed.data;
      else unavailable = 'malformed_reply';
    } else {
      unavailable = !DAEMON_GATEWAY_VALIDATE_PLATFORMS[
        hostPlatformOperatingSystem()
      ]
        ? 'route_off'
        : session
          ? 'old_revision'
          : 'not_offered';
    }
  } catch (error) {
    signal.throwIfAborted();
    // Never propagate daemon text, diagnostics or transport causes.
    if (error instanceof CanopyClientError) {
      const code = error.payload.code;
      if (code === 'core.integration.credential.outsideAccountPolicy')
        return {
          legacy: null,
          outcome: {
            kind: 'outside-account-policy',
            cause: new Error('AI gateway authorization is unavailable'),
          },
        };
      if (code === 'core.integration.credential.storageUnavailable') {
        const cause = new Error('Secure storage unavailable');
        cause.name = 'GatewayCredentialStorageUnavailableError';
        return {
          legacy: null,
          outcome: { kind: 'storage-unavailable', cause },
        };
      }
    }
    unavailable = deadline.aborted
      ? 'deadline_exceeded'
      : error instanceof CanopyClientError
        ? 'daemon_refused'
        : 'daemon_unavailable';
  }
  signal.throwIfAborted();
  if (unavailable) noteUnavailable(unavailable);
  return {
    legacy: legacyResult(input, verdict),
    outcome: { kind: 'verdict', verdict },
  };
}
