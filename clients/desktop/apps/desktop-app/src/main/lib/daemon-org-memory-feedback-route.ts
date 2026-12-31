import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import type {
  OrgMemoryFeedbackQuery,
  OrgMemoryFeedbackQueryResponse,
} from '@canopy/desktop-shared/types';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  MEMORY_GRANTS,
  ORG_MEMORY_FEEDBACK_CLOUD_RETRY_BUDGET_MS,
} from '@canopy/protocol/canopy-core';
import { DAEMON_ACCOUNT_ADMISSION_TIMEOUT_MS } from '../canopy-cloud/daemon-account-route';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  daemonUnreachableReason,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import { isCanopyCloudSessionExpired } from '../canopy-cloud/session-status';
import {
  peekCanopyCloudAccount,
  peekCanopyCloudAccountId,
  readCanopyCloudAccountWithStatus,
} from './canopy-cloud-account-store';
import { daemonHostPlatform } from './daemon-mcp-curated-route';
import { isLapsedLease } from './daemon-memory-session';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_ORG_MEMORY_FEEDBACK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const ORG_MEMORY_FEEDBACK_UNCONFIRMED_REASON =
  'outcome_unconfirmed' as const;

const OP_ORG_MEMORY_FEEDBACK_GET = 'core.memory.orgFeedback.get' as const;
const ROUTE_DISPATCH_OVERHEAD_MS = 3_000;
export const ORG_MEMORY_FEEDBACK_ROUTE_TIMEOUT_MS =
  DAEMON_ACCOUNT_ADMISSION_TIMEOUT_MS +
  ORG_MEMORY_FEEDBACK_CLOUD_RETRY_BUDGET_MS +
  ROUTE_DISPATCH_OVERHEAD_MS;

const EMPTY_FEEDBACK: OrgMemoryFeedbackQueryResponse = {
  feedback: null,
  canSubmit: false,
};

function selectDaemonOrgMemoryFeedback(): boolean {
  const platform = daemonHostPlatform();
  return (
    platform !== null && DAEMON_ORG_MEMORY_FEEDBACK_PLATFORMS[platform] === true
  );
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function capabilityUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The app's background service does not support organization memory feedback.",
    retry: { kind: 'never' },
  });
}

function unauthenticatedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unauthenticated',
    message: 'Sign in to view organization memory feedback.',
    retry: { kind: 'never' },
  });
}

function accountChangedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'The signed-in account changed. Try again.',
    retry: { kind: 'never' },
  });
}

function postDispatchUnconfirmedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The background service connection ended before organization memory feedback could be confirmed. Try again.',
    details: { reason: ORG_MEMORY_FEEDBACK_UNCONFIRMED_REASON },
    retry: { kind: 'same_request' },
  });
}

function isOutcomeUnknownRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.code === CANOPY_OUTCOME_UNKNOWN_CODE;
}

function isDeadlineExceededRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'deadline_exceeded';
}

let routeSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
const sessions = (): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
  (routeSessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [OP_ORG_MEMORY_FEEDBACK_GET],
    clientInstanceId: 'electron-main:memory-reads',
    grants: [MEMORY_GRANTS.read],
    selected: selectDaemonOrgMemoryFeedback,
    unavailable: unavailableError,
    notOffered: capabilityUnavailableError,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('memory_reads', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('memory_reads', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
    rpcTimeoutMs: ORG_MEMORY_FEEDBACK_ROUTE_TIMEOUT_MS,
  }));

type SignedInAccountState =
  | { readonly kind: 'signed_out' }
  | {
      readonly kind: 'signed_in';
      readonly accountId: string;
      readonly savedKey: string;
      readonly keyFromWarmCache: boolean;
    };

async function resolveSignedInAccount(): Promise<SignedInAccountState> {
  let entry = peekCanopyCloudAccount();
  let keyFromWarmCache = entry !== null;

  if (peekCanopyCloudAccountId() === undefined) {
    const result = await readCanopyCloudAccountWithStatus().catch(() => null);
    if (!result || result.status !== 'ok') {
      throw unavailableError();
    }
    entry = result.entry;
    keyFromWarmCache = peekCanopyCloudAccount() !== null;
  }

  const hasCredential =
    entry !== null &&
    typeof entry.apiKey === 'string' &&
    entry.apiKey.trim().length > 0;
  const accountId =
    entry !== null && hasCredential && !isGuestAccount(entry)
      ? entry.account?.id
      : undefined;
  if (!accountId || !entry) return { kind: 'signed_out' };
  return {
    kind: 'signed_in',
    accountId,
    savedKey: entry.apiKey,
    keyFromWarmCache,
  };
}

async function admit(
  session: ElectronDaemonClient,
  accountId: string,
): Promise<void> {
  const route = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  if (!route) throw unavailableError();
  const admitted = await route.admissionIdentity(session);
  if (session.signal.aborted) throw unavailableError();
  if (admitted === accountId) return;
  if (admitted) throw accountChangedError();
  const entry = peekCanopyCloudAccount();
  if (
    route.admissionRefused(session) &&
    entry?.account?.id === accountId &&
    isCanopyCloudSessionExpired(entry)
  ) {
    throw unauthenticatedError();
  }
  throw unavailableError();
}

export async function getOrgMemoryFeedbackInDaemon(
  request: OrgMemoryFeedbackQuery,
): Promise<OrgMemoryFeedbackQueryResponse> {
  const signedIn = await resolveSignedInAccount();
  if (signedIn.kind === 'signed_out') {
    return EMPTY_FEEDBACK;
  }

  if (
    !selectDaemonOrgMemoryFeedback() ||
    getElectronDaemonHealth().isLatched()
  ) {
    throw unavailableError();
  }

  const expectedCloudAccountId = signedIn.accountId;
  let savedKey: string = signedIn.savedKey;
  let keyFromWarmCache = signedIn.keyFromWarmCache;

  const moved = (): boolean => {
    const now = peekCanopyCloudAccountId();
    return now !== undefined && now !== expectedCloudAccountId;
  };
  const replaced = (): boolean => {
    const now = peekCanopyCloudAccount();
    if (now === null) return keyFromWarmCache;
    return now.apiKey !== savedKey;
  };

  let dispatched = false;
  let preDispatchError: CanopyOperationError | undefined;
  let postDispatchError: CanopyOperationError | undefined;
  let daemonAnswerError: CanopyOperationError | undefined;

  const runInSession = sessions().run(
    OP_ORG_MEMORY_FEEDBACK_GET,
    async (session, callOptions) => {
      const beforeAdmit = peekCanopyCloudAccount();
      if (beforeAdmit !== null) {
        if (savedKey !== undefined && beforeAdmit.apiKey !== savedKey) {
          preDispatchError = accountChangedError();
          throw preDispatchError;
        }
        savedKey = beforeAdmit.apiKey;
        keyFromWarmCache = true;
      }

      try {
        await admit(session, expectedCloudAccountId);
      } catch (error) {
        if (error instanceof CanopyOperationError) {
          preDispatchError = error;
        }
        throw error;
      }
      if (moved() || replaced()) {
        preDispatchError = accountChangedError();
        throw preDispatchError;
      }

      dispatched = true;
      try {
        const result = await session.query(
          'core.memory.orgFeedback.get',
          {
            organizationExternalId: request.organizationExternalId,
            searchId: request.searchId,
            factId: request.factId,
          },
          {
            signal: AbortSignal.any([callOptions.signal, session.signal]),
            metadata: {
              ...callOptions.metadata,
              expectedCloudAccountId,
            },
          },
        );
        if (moved() || replaced()) {
          postDispatchError = accountChangedError();
          throw postDispatchError;
        }
        return result;
      } catch (error) {
        if (postDispatchError !== undefined) throw postDispatchError;
        if (moved() || replaced()) {
          postDispatchError = accountChangedError();
          throw postDispatchError;
        }
        if (
          session.signal.aborted ||
          callOptions.signal.aborted ||
          daemonUnreachableReason(error) !== null ||
          isLapsedLease(error) ||
          isOutcomeUnknownRefusal(error) ||
          isDeadlineExceededRefusal(error)
        ) {
          postDispatchError = postDispatchUnconfirmedError();
          throw isDeadlineExceededRefusal(error) ? postDispatchError : error;
        }
        if (error instanceof CanopyClientError) {
          daemonAnswerError = new CanopyOperationError(error.payload, error);
          throw daemonAnswerError;
        }
        if (error instanceof CanopyOperationError) {
          daemonAnswerError = error;
          throw error;
        }
        postDispatchError = postDispatchUnconfirmedError();
        throw error;
      }
    },
  );

  try {
    return await runInSession;
  } catch (error) {
    if (postDispatchError !== undefined) throw postDispatchError;
    if (dispatched) {
      if (moved() || replaced()) throw accountChangedError();
      if (daemonAnswerError !== undefined) throw daemonAnswerError;
      throw postDispatchUnconfirmedError();
    }
    if (preDispatchError !== undefined) throw preDispatchError;
    throw error;
  }
}
