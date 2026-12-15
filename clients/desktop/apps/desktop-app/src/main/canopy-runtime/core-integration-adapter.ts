import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
  CanopyServerStatus,
  GitHubCliStatus,
  LinearStatus,
  ModelGatewayCredentialValidation,
} from '@canopy/desktop-shared/types';
import {
  GITHUB_CLI_INTEGRATION_ID,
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
import { CanopyOperationError } from '@canopy/core-runtime';
import { BRAND } from '@canopy/brand/current';
import type { DesktopBrandRuntime } from '@canopy/protocol/brand';
import { desktopGitHubRequestHandle } from '../github/request-handle';
import { legacyGitHubCliStatus, observeGitHubCli } from '../lib/github-auth';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  getDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';
import { starSourceRepositoryOnDaemon } from './daemon-source-repository-star-route';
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

/** One projected call's capture of the legacy status its observation made. */
interface GitHubCliCapture {
  legacy?: GitHubCliStatus;
}

const gitHubCliCapture = new AsyncLocalStorage<GitHubCliCapture>();

/** One projected call's capture of the legacy Linear result its read made. */
interface LinearCapture {
  issue?: LinearIssuePreviewResult;
  teams?: LinearTeamKeysResult;
  validation?: LinearStatus;
}

const linearCapture = new AsyncLocalStorage<LinearCapture>();

export const INVALID_LINEAR_TOKEN =
  'Invalid API key or unable to reach Linear.';

/**
 * The machine's Linear connection over the reference-preview reader the
 * preview IPC shares, and the viewer probe, each loaded on first use so
 * startup pays nothing for them. Inside a projection it captures the legacy
 * result its read made.
 */
const desktopLinearIntegrationPort: LinearIntegrationPort = {
  readCredentialState: async () => {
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
    const { isLinearApiError, readLinearViewer } =
      await import('../lib/linear-api');
    const capture = linearCapture.getStore();
    try {
      const viewer = await readLinearViewer(secret.trim(), { signal });
      const displayName = viewer.displayName ?? viewer.name;
      if (capture)
        capture.validation = { authenticated: true, displayName, error: null };
      return displayName === ''
        ? { valid: true }
        : { valid: true, displayName };
    } catch (error: unknown) {
      if (capture)
        capture.validation = {
          authenticated: false,
          displayName: null,
          error: INVALID_LINEAR_TOKEN,
        };
      if (!isLinearApiError(error))
        return { valid: false, errorKind: 'unreachable' };
      return {
        valid: false,
        errorKind:
          error.type === 'authentication' || error.type === 'forbidden'
            ? 'unauthorized'
            : // Malformed input, or a response Linear's schema doesn't match.
              error.type === 'invalid_input' || error.type === 'unknown'
              ? 'invalid'
              : 'unreachable',
      };
    }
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
    const { legacy, outcome } = await probeCanopyCloudApiKey(secret, signal);
    signal.throwIfAborted();
    const capture = credentialCapture.getStore();
    if (capture) capture.canopyCloud = legacy;
    return outcome;
  },
};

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
 * Inside the `settings:github-cli-status` projection it also captures the
 * legacy status computed from the same observation.
 */
export const desktopCoreIntegrationHost: CoreIntegrationHost = {
  // No enrolled targets: any explicit target is refused.
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  github: desktopGitHubRequestHandle,
  observeGitHubCli: async () => {
    const observation = await observeGitHubCli();
    const capture = gitHubCliCapture.getStore();
    if (capture) capture.legacy = legacyGitHubCliStatus(observation);
    return observation;
  },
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
 * Dispatches `core.integration.get` for `github-cli` in the projection
 * context and returns the legacy status the host computed, error message and
 * raw CLI token source included, for the IPC channel to return byte for
 * byte. Once the host has read the CLI, a canonical mapping or validation
 * failure answers `canonicalResult: null` instead of replacing it.
 */
export async function queryGitHubCliStatusForLegacyIpc(
  dispatcher: CoreIntegrationDispatcher,
  options: CanopyQueryOptions,
): Promise<{
  canonicalResult: CoreIntegration | null;
  legacyResult: GitHubCliStatus;
}> {
  const capture: GitHubCliCapture = {};
  try {
    const canonicalResult = await gitHubCliCapture.run(capture, () =>
      dispatcher.query(
        'core.integration.get',
        { integrationId: GITHUB_CLI_INTEGRATION_ID },
        options,
      ),
    );
    if (capture.legacy === undefined)
      throw new Error('GitHub CLI status projection was not captured.');
    return { canonicalResult, legacyResult: capture.legacy };
  } catch (error) {
    if (capture.legacy !== undefined)
      return { canonicalResult: null, legacyResult: capture.legacy };
    throw error;
  }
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
