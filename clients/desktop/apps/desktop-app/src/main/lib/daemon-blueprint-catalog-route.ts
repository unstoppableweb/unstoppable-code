import { setTimeout as delay } from 'node:timers/promises';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { retryAtFromDelay } from '@canopy/desktop-shared/node/lib/app-error-classification';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  ListWorkspaceTemplateSharesRequest,
  ListWorkspaceTemplateSharesResponse,
} from '@canopy/protocol';
import { isCanopyCloudSessionExpired } from '../canopy-cloud/session-status';
import {
  loadCanopyCloudAccountPublicState,
  peekCanopyCloudAccount,
  peekCanopyCloudAccountId,
  subscribeCanopyCloudAccountChanges,
} from './canopy-cloud-account-store';
import type {
  DesktopBlueprintCatalogEntry,
  DesktopBlueprintCatalogResponse,
} from '@canopy/desktop-shared/types';
import {
  CATALOG_GRANTS,
  SHARED_BLUEPRINT_READ_GRANT,
  type CanopyCallerDescriptor,
  type CatalogBlueprintListParams,
  type CatalogBlueprintListResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  isElectronDaemonRefusal,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  daemonHostPlatform,
  daemonUnavailableError,
  declinedKind,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for the curated Cowork blueprint catalog
 * (`core.catalog.blueprint.list` and `core.catalog.blueprint.refresh`, CAN-9199 S38).
 *
 * Core-daemon is the sole writer and reader of `<data>/blueprint-catalog-cache.json`.
 * Electron main never reads or writes that file directly: an unselected host, a
 * latched or unreachable daemon, another data root, a closed session, or a
 * daemon that declines the operation returns the typed unavailable response
 * (`{ blueprints: [], available: false }`) rather than falling back to a second
 * local writer.
 */

export const DAEMON_BLUEPRINT_CATALOG_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export type BlueprintSeedResolution =
  | { status: 'verified'; blueprints: DesktopBlueprintCatalogEntry[] }
  | { status: 'unavailable' };

type BlueprintFallbackCode =
  | 'platform_unselected'
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

const READ_GRANTS = [CATALOG_GRANTS.read] as const;
const WRITE_GRANTS = [CATALOG_GRANTS.read, CATALOG_GRANTS.write] as const;
const UNAVAILABLE_RESPONSE: CatalogBlueprintListResult = {
  blueprints: [],
  available: false,
};

const owner = new AbortController();
const UNAVAILABLE = Symbol('unavailable');

type CallerGrants = readonly CanopyCallerDescriptor['grants'][number][];

export function selectDaemonBlueprintCatalog(): boolean {
  const platform = daemonHostPlatform();
  return (
    platform !== null &&
    DAEMON_BLUEPRINT_CATALOG_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

function noteUnavailable(code: BlueprintFallbackCode, reason: string): void {
  logMainProcessWarn('Blueprint catalog daemon operation unavailable', {
    code,
    reason,
  });
}

async function onDaemonSession<T>(
  run: (session: ElectronDaemonClient) => Promise<T | typeof UNAVAILABLE>,
  grants: CallerGrants,
): Promise<T | typeof UNAVAILABLE> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_mcp_curated', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable('data_root_mismatch', 'another data root spelling');
    return UNAVAILABLE;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-blueprints',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await run(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

async function callDaemonBlueprintCatalog(
  grants: CallerGrants,
  run: (
    session: ElectronDaemonClient,
  ) => Promise<CatalogBlueprintListResult | typeof UNAVAILABLE>,
): Promise<CatalogBlueprintListResult> {
  if (!selectDaemonBlueprintCatalog()) {
    noteUnavailable(
      'platform_unselected',
      getElectronDaemonHealth().isLatched()
        ? 'daemon_latched'
        : 'host_platform_unselected',
    );
    return UNAVAILABLE_RESPONSE;
  }
  try {
    const answer = await onDaemonSession(run, grants);
    return answer === UNAVAILABLE ? UNAVAILABLE_RESPONSE : answer;
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
      noteUnavailable('daemon_unreachable', reason);
      return UNAVAILABLE_RESPONSE;
    }
    const declined = declinedKind(error);
    if (declined !== null) {
      noteUnavailable('daemon_declined', declined);
      return UNAVAILABLE_RESPONSE;
    }
    noteUnavailable('daemon_declined', 'unexpected_error');
    return UNAVAILABLE_RESPONSE;
  }
}

function sharedOutage(): CanopyOperationError {
  return classifyError(
    daemonUnavailableError(),
    'external.service_unavailable',
  );
}

// Account shares fail closed. An outage must not look like a verified empty list.
export async function listSharedTemplatesInDaemon(
  request: ListWorkspaceTemplateSharesRequest = {},
): Promise<ListWorkspaceTemplateSharesResponse> {
  if (!selectDaemonBlueprintCatalog()) throw sharedOutage();
  let expectedCloudAccountId = peekCanopyCloudAccountId();
  if (expectedCloudAccountId === undefined) {
    const state = await loadCanopyCloudAccountPublicState().catch(() => null);
    if (!state || (state.read && state.read !== 'ok')) throw sharedOutage();
    expectedCloudAccountId = state.account?.id;
  }
  const signIn = (): CanopyOperationError =>
    classifyError(
      new CanopyOperationError({
        kind: 'unauthenticated',
        message: 'Sign in to load shared project templates.',
        retry: { kind: 'never' },
      }),
      'external.sign_in_required',
    );
  if (!expectedCloudAccountId) throw signIn();
  const changed = new AbortController();
  // The credential held when an attempt's admission began. A replacement
  // saved since, even unprovisioned, means admission and any expiry answer
  // may concern the old key: admit again before sending, or report an outage.
  let armed: { key: string | undefined } | undefined;
  let replaced = false;
  const arm = (): void => {
    armed = { key: peekCanopyCloudAccount()?.apiKey };
    replaced = false;
  };
  const unsubscribe = subscribeCanopyCloudAccountChanges((entry) => {
    if (entry?.account?.id !== expectedCloudAccountId) changed.abort();
    else if (armed && entry.apiKey !== armed.key) replaced = true;
  });
  const checkAccount = (admitted = expectedCloudAccountId): void => {
    const current = peekCanopyCloudAccountId();
    if (
      admitted !== expectedCloudAccountId ||
      changed.signal.aborted ||
      (current !== undefined && current !== expectedCloudAccountId)
    )
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'The signed-in account changed. Try again.',
        retry: { kind: 'never' },
      });
  };
  try {
    const result = await onDaemonSession(
      async (session) => {
        const accountRoute = getDaemonDomainRoute<CloudAccountDaemonRoute>(
          DAEMON_DOMAIN_IDS.cloudAccount,
        );
        // Wait for this session's provisioning, including same-account key
        // rotation. False: reconciled custody refused this sign-in (CAN-6997).
        const confirm = async (): Promise<boolean> => {
          const admitted = await accountRoute?.admissionIdentity(session);
          if (session.signal.aborted) throw sharedOutage();
          if (admitted) {
            checkAccount(admitted);
            return true;
          }
          // Unsettled admission stays the retryable outage.
          if (!accountRoute?.admissionRefused(session)) throw sharedOutage();
          const entry = peekCanopyCloudAccount();
          if (
            entry?.account?.id === expectedCloudAccountId &&
            isCanopyCloudSessionExpired(entry)
          )
            throw signIn();
          return false;
        };
        const signal = AbortSignal.any([changed.signal, session.signal]);
        const list = (
          custodyOnly?: true,
        ): Promise<ListWorkspaceTemplateSharesResponse> =>
          session.query(
            'core.catalog.blueprint.shared.list',
            custodyOnly
              ? { custodyOnly }
              : { createdBy: request.createdBy, query: request.query },
            {
              signal,
              metadata: {
                expectedCloudAccountId,
                deadlineAt: new Date(Date.now() + 60000).toISOString(),
              },
            },
          );
        // Transient outages retry here, not in the daemon: every attempt is
        // admitted again, and a sign-out or switch ends the wait at once.
        const waits = [400, 1500];
        for (let attempt = 0; ; attempt++) {
          arm();
          if (!(await confirm())) {
            // Custody refused a session Electron has not seen expire: ask
            // the daemon's custody alone, which never calls Cloud. Only its
            // expiry or sign-out answer asks for sign-in.
            const expired = await list(true).then(
              () => false,
              (error: unknown) =>
                error instanceof CanopyClientError &&
                error.payload.kind === 'unauthenticated',
            );
            throw expired && !replaced ? signIn() : sharedOutage();
          }
          if (replaced) {
            if (attempt >= waits.length) throw sharedOutage();
            continue;
          }
          try {
            const shares = await list();
            if (!(await confirm())) throw sharedOutage();
            return shares;
          } catch (error) {
            const wait = waits[attempt];
            if (
              wait === undefined ||
              !(error instanceof CanopyClientError) ||
              error.payload.kind !== 'unavailable' ||
              error.payload.retry.kind !== 'same_request'
            )
              throw error;
            const delayMs = error.payload.retry.delayMs ?? wait;
            await delay(Math.min(delayMs, 5000), undefined, { signal });
          }
        }
      },
      [SHARED_BLUEPRINT_READ_GRANT],
    );
    checkAccount();
    if (result === UNAVAILABLE) throw sharedOutage();
    return result;
  } catch (error) {
    checkAccount();
    const reason = daemonUnreachableReason(error);
    if (reason)
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
    if (reason || isElectronDaemonRefusal(error) || declinedKind(error))
      throw sharedOutage();
    if (error instanceof CanopyOperationError) throw error;
    if (!(error instanceof CanopyClientError)) throw sharedOutage();
    const failure = new CanopyOperationError(error.payload, error);
    const { kind, retry } = failure.payload;
    if (kind === 'unauthenticated')
      throw replaced
        ? sharedOutage()
        : classifyError(failure, 'external.sign_in_required');
    if (kind === 'unavailable' || kind === 'deadline_exceeded')
      throw classifyError(failure, 'external.service_unavailable');
    if (kind === 'resource_exhausted')
      throw classifyError(failure, 'external.rate_limited', {
        retryAt: retryAtFromDelay(
          retry.kind === 'same_request' ? retry.delayMs : undefined,
        ),
      });
    throw failure;
  } finally {
    unsubscribe();
  }
}

export async function listBlueprintsInDaemon(
  params?: Pick<CatalogBlueprintListParams, 'allowStaleCache'>,
): Promise<CatalogBlueprintListResult> {
  return callDaemonBlueprintCatalog(READ_GRANTS, (session) =>
    session.query(
      'core.catalog.blueprint.list',
      params?.allowStaleCache !== undefined
        ? { allowStaleCache: params.allowStaleCache }
        : {},
    ),
  );
}

export async function refreshBlueprintsInDaemon(): Promise<DesktopBlueprintCatalogResponse> {
  const result = await callDaemonBlueprintCatalog(WRITE_GRANTS, (session) => {
    if (!session.manifest.has('operations', 'core.catalog.blueprint.refresh')) {
      noteUnavailable('daemon_declined', 'operation_not_advertised');
      return Promise.resolve(UNAVAILABLE);
    }
    return session.instruction('core.catalog.blueprint.refresh', {});
  });
  return {
    blueprints: result.blueprints,
    available: result.available,
  };
}

/** Startup prefetch through core-daemon; returns false when refresh did not succeed. */
export async function prefetchBlueprintsInDaemon(): Promise<boolean> {
  const result = await listBlueprintsInDaemon();
  return result.available && result.staleFallback !== true;
}

/** Resolve cached or refreshed blueprints for curated Cowork seeding. */
export async function resolveBlueprintsForSeedingInDaemon(): Promise<BlueprintSeedResolution> {
  const result = await listBlueprintsInDaemon({ allowStaleCache: true });
  return result.available
    ? { status: 'verified', blueprints: result.blueprints }
    : { status: 'unavailable' };
}
