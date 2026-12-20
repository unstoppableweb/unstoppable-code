import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
  CanopyServerStatus,
  LinearStatus,
  ModelGatewayCredentialValidation,
} from '@canopy/desktop-shared/types';
import type { CanopyAccountSnapshot } from '@canopy/protocol/canopy-server/account-snapshot';
import {
  CORE_INTEGRATION_GRANTS,
  REQUIRED_CANOPY_CLOUD_CAPABILITIES,
  type CanopyCloudCredentialStatus,
  type CoreIntegration,
  type CoreIntegrationCredentialClearParams,
  type CoreIntegrationCredentialResult,
  type CoreIntegrationCredentialSetParams,
  type CoreIntegrationCredentialValidateParams,
  type CoreIntegrationCredentialValidateResult,
  type CoreIntegrationGetParams,
  type CoreIntegrationListParams,
  type CoreIntegrationListResult,
  type CoreIntegrationResourceGetParams,
  type CoreIntegrationResourceGetResult,
  type CoreIntegrationResourceListParams,
  type CoreIntegrationResourceListResult,
  type CoreIntegrationSourceRepositoryStarParams,
  type CoreIntegrationSourceRepositoryStarResult,
} from '@canopy/protocol/canopy-core';
import type {
  LinearIssuePreviewResult,
  LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
import { parseGitHubRepositoryUrl } from '@canopy/protocol/settings/github-repository-url';
import type {
  CanopyHandlerContext,
  CanopyInstructionOptions,
  CanopyQueryOptions,
} from '@canopy/core-runtime';
import {
  createCoreIntegrationHandlers,
  createCoreIntegrationInstructionHandlers,
  type CoreIntegrationHandlers,
  type CoreIntegrationHost,
  type CloudAccountCredentialPort,
  type CoreIntegrationInstructionHandlers,
  type GitHubRepositoryTarget,
  type LinearIntegrationPort,
  type ModelGatewayCredentialPort,
} from '@canopy/core-runtime/node/github';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { BRAND } from '@canopy/brand/current';
import type { DesktopBrandRuntime } from '@canopy/protocol/brand';
import { desktopGitHubRequestHandle } from '../github/request-handle';
import { observeGitHubCli } from '../lib/github-auth';
import { LINEAR_TOKEN_OWNED_CUSTODY } from '../lib/linear-token-owned-custody';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { markUnreachable } from './electron-daemon-connection';
import {
  getDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';
import { starSourceRepositoryOnDaemon } from './daemon-source-repository-star-route';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import { validateCanopyCloudApiKeyInDaemon } from '../canopy-cloud/daemon-cloud-endpoint-route';
import type { IntegrationCredentialDaemonRoute } from '../lib/daemon-integration-credential-seam-route';

/** The dispatcher surface the `core.integration.*` projections use. */
export interface CoreIntegrationDispatcher {
  query(
    name: 'core.integration.get',
    params: CoreIntegrationGetParams,
    options: CanopyQueryOptions,
  ): Promise<CoreIntegration>;
  query(
    name: 'core.integration.list',
    params: CoreIntegrationListParams,
    options: CanopyQueryOptions,
  ): Promise<CoreIntegrationListResult>;
  query(
    name: 'core.integration.resource.list',
    params: CoreIntegrationResourceListParams,
    options: CanopyQueryOptions,
  ): Promise<CoreIntegrationResourceListResult>;
  query(
    name: 'core.integration.resource.get',
    params: CoreIntegrationResourceGetParams,
    options: CanopyQueryOptions,
  ): Promise<CoreIntegrationResourceGetResult>;
  instruction(
    name: 'core.integration.sourceRepository.star',
    params: CoreIntegrationSourceRepositoryStarParams,
    options: CanopyInstructionOptions,
  ): Promise<CoreIntegrationSourceRepositoryStarResult>;
  instruction(
    name: 'core.integration.credential.validate',
    params: CoreIntegrationCredentialValidateParams,
    options: CanopyInstructionOptions,
  ): Promise<CoreIntegrationCredentialValidateResult>;
}

/** One projected call's capture of the legacy Linear result its read made. */
interface LinearCapture {
  issue?: LinearIssuePreviewResult;
  teams?: LinearTeamKeysResult;
  validation?: LinearStatus;
}

const linearCapture = new AsyncLocalStorage<LinearCapture>();

export const INVALID_LINEAR_TOKEN =
  'Invalid API key or unable to reach Linear.';

/** Which hosts validate candidate Linear API tokens on the core daemon. */
export const DAEMON_LINEAR_TOKEN_VALIDATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** How long main waits for the daemon's Linear validation reply. */
export const LINEAR_TOKEN_VALIDATE_REPLY_DEADLINE_MS = 25_000;
const LINEAR_SECRET_MAX_LENGTH = 16_384;

const linearValidateOwner = new AbortController();

function untilAborted<T>(
  step: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('cancelled'));
  const promise = step();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error('cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Validates a candidate Linear API token on the core daemon; fails closed. */
export async function validateLinearTokenOnDaemon(
  secret: string,
  { signal }: { readonly signal: AbortSignal },
): Promise<CoreIntegrationCredentialValidateResult> {
  const trimmed = secret.trim();
  if (!trimmed || trimmed.length > LINEAR_SECRET_MAX_LENGTH)
    return { valid: false, errorKind: 'invalid' };
  if (!DAEMON_LINEAR_TOKEN_VALIDATE_PLATFORMS[hostPlatformOperatingSystem()])
    return { valid: false, errorKind: 'unreachable' };
  const reply = new AbortController();
  const cancel = (): void => reply.abort(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const { authorityId } = await untilAborted(
      () =>
        getElectronDaemonFilesContext().catch((error: unknown) => {
          throw markUnreachable(error, 'host_unavailable');
        }),
      signal,
    );
    const { client } = await untilAborted(
      () =>
        getElectronDaemonConnections().get(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:linear-token-validate',
            authorityId,
            interfaceKind: 'desktop',
            grants: [CORE_INTEGRATION_GRANTS.write],
          },
          linearValidateOwner.signal,
        ),
      signal,
    );
    deadline = setTimeout(
      () => reply.abort(new Error('timeout')),
      LINEAR_TOKEN_VALIDATE_REPLY_DEADLINE_MS,
    );
    deadline.unref?.();
    if (signal.aborted) cancel();
    return await untilAborted(
      () =>
        client.instruction(
          'core.integration.credential.validate',
          { credentialKind: 'linear.apiToken', secret: trimmed },
          { signal: reply.signal },
        ),
      reply.signal,
    );
  } catch {
    return { valid: false, errorKind: 'unreachable' };
  } finally {
    if (deadline) clearTimeout(deadline);
    signal.removeEventListener('abort', cancel);
  }
}

/**
 * The machine's Linear connection over the reference-preview reader the
 * preview IPC shares, and the viewer probe, each loaded on first use so
 * startup pays nothing for them. Inside a projection it captures the legacy
 * result its read made.
 */
const desktopLinearIntegrationPort: LinearIntegrationPort = {
  readCredentialState: async () => {
    // CAN-10593: under owned custody the daemon's vault is the only copy.
    if (LINEAR_TOKEN_OWNED_CUSTODY) {
      const { readLinearCredentialPresenceOnDaemon } =
        await import('./daemon-linear-token-route');
      return readLinearCredentialPresenceOnDaemon();
    }
    const { readStoredLinearTokenWithStatus } =
      await import('../lib/linear-auth');
    const read = await readStoredLinearTokenWithStatus();
    if (read.status !== 'ok') return 'unreadable';
    return read.value?.trim() ? 'stored' : 'absent';
  },
  readCurrentScope: async () => {
    const { sharedLinearReferencePreviewReader } =
      await import('../lib/linear-reference-preview');
    return (await sharedLinearReferencePreviewReader().readScope()).scope;
  },
  // The reader coalesces reads across windows and caches the catalog for
  // five minutes, so one caller's signal must not abort them.
  readTeamKeys: async () => {
    const { sharedLinearReferencePreviewReader } =
      await import('../lib/linear-reference-preview');
    const result = await sharedLinearReferencePreviewReader().readTeamKeys();
    const capture = linearCapture.getStore();
    if (capture) capture.teams = result;
    return result;
  },
  readIssue: async (request) => {
    const { sharedLinearReferencePreviewReader } =
      await import('../lib/linear-reference-preview');
    const result =
      await sharedLinearReferencePreviewReader().readIssue(request);
    const capture = linearCapture.getStore();
    if (capture) capture.issue = result;
    return result;
  },
  validate: async (secret, { signal }) => {
    const capture = linearCapture.getStore();
    const result = await validateLinearTokenOnDaemon(secret, { signal });
    if (capture) {
      capture.validation = result.valid
        ? {
            authenticated: true,
            displayName: result.displayName ?? '',
            error: null,
          }
        : {
            authenticated: false,
            displayName: null,
            error: INVALID_LINEAR_TOKEN,
          };
    }
    return result;
  },
};

/** One projected call's capture of the legacy value its credential probe made. */
interface CredentialCapture {
  canopyCloud?: CanopyServerStatus;
  modelGateway?: ModelGatewayCredentialValidation;
}

const credentialCapture = new AsyncLocalStorage<CredentialCapture>();

/*
 * The Cloud and gateway probes behind `core.integration.credential.validate`,
 * each loaded on first use. The Settings owners keep the probes; inside a
 * projection each port captures the legacy value its probe made. A cancelled
 * call captures nothing: an aborted gateway probe reads as unreachable, and
 * the legacy channel must keep answering a shutdown with its cancellation.
 */
const desktopCloudAccountCredentialPort: CloudAccountCredentialPort = {
  // The probe keeps its own request deadline, as the legacy channel did.
  validate: async (secret, { signal }) => {
    const { probeCanopyCloudApiKey } = await import('../ipc/settings');
    // CAN-9905: a candidate key goes to core-daemon when its Cloud is main's.
    if (secret) {
      let expected: string | null = null;
      try {
        expected = getCanopyCloudBaseUrl();
      } catch {
        // No Cloud: main's probe answers, as before.
      }
      const answer = await validateCanopyCloudApiKeyInDaemon(
        expected,
        secret,
        signal,
      );
      signal.throwIfAborted();
      if (answer) {
        const { cloudStatus, ...verdict } = answer;
        const capture = credentialCapture.getStore();
        if (capture)
          capture.canopyCloud = legacyCloudStatus(verdict, cloudStatus);
        return { kind: 'verdict', verdict };
      }
    }
    const { legacy, outcome } = await probeCanopyCloudApiKey(secret, signal);
    signal.throwIfAborted();
    const capture = credentialCapture.getStore();
    if (capture) capture.canopyCloud = legacy;
    return outcome;
  },
};

/** `parseCanopyAccountSnapshot`'s key order after `capabilities`. */
const SNAPSHOT_KEY_ORDER = [
  'personalOrganizationId',
  'organizations',
  'organizationsRefreshed',
  'personalModelGateway',
  'personalModelGateways',
  'personalModelGatewayEnforcementUnavailable',
  'personalModelGatewayConfig',
  'organizationModelGatewayConfigs',
  'teams',
  'enforcedSettings',
  'telemetryEnforcementUnavailable',
  'modelGatewayEnforcementUnavailable',
  'orgBillingStates',
  'memorySearchOrganizationExternalId',
  'memorySearchOrganizationExternalIds',
] as const satisfies readonly Exclude<
  keyof CanopyAccountSnapshot,
  'capabilities'
>[];

/**
 * The Settings status main's own probe builds, from the daemon's answer: the
 * same fields in the same order (CAN-8608). `missingCapabilities` and a
 * failure's empty lists derive from the verdict; the snapshot rows were built
 * by the shared normalizer on the daemon.
 */
export function legacyCloudStatus(
  verdict: CoreIntegrationCredentialValidateResult,
  status: CanopyCloudCredentialStatus,
): CanopyServerStatus & { credentialRejected?: true } {
  // A success carries its own list: redaction may alter a capability name.
  const missingCapabilities = verdict.valid
    ? [...(verdict.missingCapabilities ?? [])]
    : REQUIRED_CANOPY_CLOUD_CAPABILITIES.filter(
        (capability) => !status.capabilities.includes(capability),
      );
  if (verdict.valid && status.snapshot) {
    // The wire orders keys by schema; rebuild the normalizer's own order.
    const wire: Record<string, unknown> = status.snapshot;
    const snapshot: Record<string, unknown> = {};
    for (const key of SNAPSHOT_KEY_ORDER)
      if (wire[key] !== undefined) snapshot[key] = wire[key];
    return {
      capabilities: status.capabilities,
      ...(snapshot as unknown as Omit<CanopyAccountSnapshot, 'capabilities'>),
      authenticated: true,
      missingCapabilities,
      account: status.account as CanopyServerStatus['account'],
      error: status.error,
    };
  }
  return {
    ...(status.credentialRejected ? { credentialRejected: true } : {}),
    authenticated: false,
    capabilities: status.capabilities,
    missingCapabilities,
    account: null,
    organizations: [],
    teams: [],
    error: status.error,
  };
}

const desktopModelGatewayCredentialPort: ModelGatewayCredentialPort = {
  validate: async (
    { organizationId, baseUrl, secret, gatewayId },
    { signal },
  ) => {
    const { probeModelGatewayCredentialOutcome } =
      await import('../ipc/settings');
    const { legacy, outcome } = await probeModelGatewayCredentialOutcome(
      {
        organizationId,
        baseUrl,
        apiKey: secret,
        ...(gatewayId ? { gatewayId } : {}),
      },
      signal,
    );
    signal.throwIfAborted();
    const capture = credentialCapture.getStore();
    if (capture && legacy) capture.modelGateway = legacy;
    return outcome;
  },
};

// The annotated alias: the generated per-brand module infers a narrow `web`
// shape that omits `marketing` for brands that do not declare it.
const brand: DesktopBrandRuntime = BRAND;

/**
 * The github.com repository a brand's `sourceRepository` names, or `null`
 * when it declares none or the URL is not a github.com repository.
 */
export function resolveBrandSourceRepository(
  url: string | undefined,
): GitHubRepositoryTarget | null {
  if (url === undefined) return null;
  const parsed = parseGitHubRepositoryUrl(url);
  return parsed.ok ? { owner: parsed.owner, repo: parsed.repo } : null;
}

/**
 * The desktop host for `core.integration.*`: Canopy's credential through the
 * results-only request handle, the bundled GitHub CLI's own status, and the
 * source repository star, which the core daemon runs.
 */
export const desktopCoreIntegrationHost: CoreIntegrationHost = {
  // No enrolled targets: any explicit target is refused.
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  github: desktopGitHubRequestHandle,
  observeGitHubCli: ({ signal }) => observeGitHubCli(signal),
  sourceRepository: resolveBrandSourceRepository(
    brand.web.marketing?.sourceRepository?.url,
  ),
  // CAN-9907: the daemon runs `gh`; main never does for the star.
  starRepository: starSourceRepositoryOnDaemon,
  linear: desktopLinearIntegrationPort,
  cloudAccount: desktopCloudAccountCredentialPort,
  modelGateway: desktopModelGatewayCredentialPort,
};

/** `core.integration.*` handlers over the desktop host. */
export function createCoreIntegrationAdapter(
  host: CoreIntegrationHost = desktopCoreIntegrationHost,
): {
  queries: CoreIntegrationHandlers;
  instructions: CoreIntegrationInstructionHandlers & {
    'core.integration.credential.set'(
      params: CoreIntegrationCredentialSetParams,
      context: CanopyHandlerContext,
    ): Promise<CoreIntegrationCredentialResult>;
    'core.integration.credential.clear'(
      params: CoreIntegrationCredentialClearParams,
      context: CanopyHandlerContext,
    ): Promise<CoreIntegrationCredentialResult>;
  };
} {
  return {
    queries: createCoreIntegrationHandlers(host),
    instructions: {
      ...createCoreIntegrationInstructionHandlers(host),
      'core.integration.credential.set': async (params, context) => {
        const route = getDaemonDomainRoute<IntegrationCredentialDaemonRoute>(
          DAEMON_DOMAIN_IDS.integrationCredential,
        );
        if (!route)
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.integration.credential.writeFailed',
            message:
              'Credential write requires a daemon session on this platform.',
            retry: { kind: 'never' },
          });
        return route.set(params, {
          idempotencyKey: context.metadata.idempotencyKey ?? randomUUID(),
          signal: context.signal,
        });
      },
      'core.integration.credential.clear': async (params, context) => {
        const route = getDaemonDomainRoute<IntegrationCredentialDaemonRoute>(
          DAEMON_DOMAIN_IDS.integrationCredential,
        );
        if (!route)
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.integration.credential.removeFailed',
            message:
              'Credential write requires a daemon session on this platform.',
            retry: { kind: 'never' },
          });
        return route.clear(params, {
          signal: context.signal,
        });
      },
    },
  };
}

/**
 * Runs one Linear projection's dispatch and returns the legacy result the
 * host captured, for the IPC channel to return byte for byte. As with the
 * GitHub CLI status, once the host has read Linear a canonical mapping,
 * typed failure or validation failure still answers the captured result.
 */
export async function captureLinearForLegacyIpc<
  Key extends keyof LinearCapture,
>(
  key: Key,
  dispatch: () => Promise<unknown>,
): Promise<NonNullable<LinearCapture[Key]>> {
  const capture: LinearCapture = {};
  try {
    await linearCapture.run(capture, dispatch);
  } catch (error) {
    const legacy = capture[key];
    if (legacy !== undefined) return legacy;
    throw error;
  }
  const legacy = capture[key];
  if (legacy === undefined)
    throw new Error('Linear projection was not captured.');
  return legacy;
}

/**
 * Runs one credential validate projection's dispatch and returns the legacy
 * value its probe captured, as the Linear projections do. A typed error after
 * the probe still answers the captured value; without one the error is
 * rethrown for the caller to unwrap.
 */
export async function captureCredentialForLegacyIpc<
  Key extends keyof CredentialCapture,
>(
  key: Key,
  dispatch: () => Promise<unknown>,
): Promise<NonNullable<CredentialCapture[Key]>> {
  const capture: CredentialCapture = {};
  try {
    await credentialCapture.run(capture, dispatch);
  } catch (error) {
    const legacy = capture[key];
    if (legacy !== undefined) return legacy;
    throw error;
  }
  const legacy = capture[key];
  if (legacy === undefined)
    throw new Error('Credential validate projection was not captured.');
  return legacy;
}
