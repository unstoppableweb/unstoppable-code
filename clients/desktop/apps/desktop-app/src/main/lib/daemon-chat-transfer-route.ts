import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  ChatSessionCloudExportListRequest,
  ChatSessionCloudExportListResponse,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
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
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { isCanopyCloudSessionExpired } from '../canopy-cloud/session-status';
import {
  loadCanopyCloudAccountPublicState,
  peekCanopyCloudAccount,
  peekCanopyCloudAccountId,
} from './canopy-cloud-account-store';
import { daemonHostPlatform } from './daemon-mcp-curated-route';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for `core.chat.transfer.list` (CAN-9199 L2
 * T1). Core-daemon calls the Cloud
 * with its own account custody (CAN-6997), pinned to the account main has
 * signed in. Main never sends these with its own credential again: an
 * unselected host, a latched or unreachable daemon, another data root or an
 * unadmitted account fails closed. Windows included: Cloud only, no paths.
 */

export const DAEMON_CHAT_TRANSFER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const owner = new AbortController();

const fail = (
  kind: 'unavailable' | 'unauthenticated' | 'failed_precondition',
): CanopyOperationError =>
  new CanopyOperationError({
    kind,
    message: {
      unavailable:
        "The app's background service is unavailable. Try again in a moment.",
      unauthenticated: 'Sign in to transfer chat sessions.',
      failed_precondition: 'The signed-in account changed. Try again.',
    }[kind],
    retry: { kind: 'never' },
  });
const outage = (): CanopyOperationError => fail('unavailable');

async function signedInAccountId(): Promise<string> {
  let entry:
    | (NonNullable<Parameters<typeof isGuestAccount>[0]> & {
        account?: { id?: string } | null;
      })
    | null = peekCanopyCloudAccount();
  if (peekCanopyCloudAccountId() === undefined) {
    const state = await loadCanopyCloudAccountPublicState().catch(() => null);
    if (!state || (state.read && state.read !== 'ok')) throw outage();
    entry = state;
  }
  // A guest cannot transfer chat sessions, as in main's session transfer.
  const accountId = isGuestAccount(entry) ? undefined : entry?.account?.id;
  if (!accountId) throw fail('unauthenticated');
  return accountId;
}

/** This session's account admission must be the signed-in account. */
async function admit(
  session: ElectronDaemonClient,
  accountId: string,
): Promise<void> {
  const route = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  const admitted = await route?.admissionIdentity(session);
  if (session.signal.aborted) throw outage();
  if (admitted === accountId) return;
  if (admitted) throw fail('failed_precondition');
  const entry = peekCanopyCloudAccount();
  if (
    route?.admissionRefused(session) &&
    entry?.account?.id === accountId &&
    isCanopyCloudSessionExpired(entry)
  )
    throw fail('unauthenticated');
  throw outage();
}

async function callDaemonChatTransfer<T>(
  grant: 'core.chat.read',
  run: (
    session: ElectronDaemonClient,
    metadata: { expectedCloudAccountId: string },
  ) => Promise<T>,
): Promise<T> {
  const platform = daemonHostPlatform();
  if (
    platform === null ||
    !DAEMON_CHAT_TRANSFER_PLATFORMS[platform] ||
    getElectronDaemonHealth().isLatched()
  )
    throw outage();
  const expectedCloudAccountId = await signedInAccountId();
  try {
    let context: { authorityId: string; canonicalDataRoot: string };
    try {
      context = await getElectronDaemonFilesContext();
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
      throw outage();
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:chat-transfer',
      authorityId: context.authorityId,
      interfaceKind: 'desktop',
      grants: [grant],
    };
    const session = (
      await getElectronDaemonConnections().get(caller, owner.signal)
    ).client;
    // The stored key before admission. One saved since, for the same account
    // too, means the reply or a 401 may concern the replaced credential.
    const key = peekCanopyCloudAccount()?.apiKey;
    const replaced = (): boolean =>
      key !== undefined && peekCanopyCloudAccount()?.apiKey !== key;
    await admit(session, expectedCloudAccountId);
    try {
      const result = await run(session, { expectedCloudAccountId });
      if (replaced()) throw fail('failed_precondition');
      return result;
    } catch (error) {
      if (replaced()) throw fail('failed_precondition');
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (
      daemonUnreachableReason(error) !== null ||
      isElectronDaemonRefusal(error) ||
      !(error instanceof CanopyClientError)
    )
      throw outage();
    throw new CanopyOperationError(error.payload, error);
  }
}

export function listChatTransfersInDaemon(
  request: ChatSessionCloudExportListRequest,
): Promise<ChatSessionCloudExportListResponse> {
  return callDaemonChatTransfer('core.chat.read', async (session, metadata) => {
    // Another account signed in while the daemon read: neither the list
    // nor the failure (a 401 included) is about the account now signed in.
    const moved = (): boolean => {
      const now = peekCanopyCloudAccountId();
      return now !== undefined && now !== metadata.expectedCloudAccountId;
    };
    const result = await session
      .query(
        'core.chat.transfer.list',
        {
          ...(request.q === undefined ? {} : { query: request.q }),
          ...(request.cursor ? { cursor: request.cursor } : {}),
          ...(request.limit === undefined ? {} : { limit: request.limit }),
        },
        { signal: session.signal, metadata },
      )
      .catch((error: unknown) => {
        throw moved() ? fail('failed_precondition') : error;
      });
    if (moved()) throw fail('failed_precondition');
    return {
      data: result.transfers.map(({ transferId, ...rest }) => ({
        id: transferId,
        ...rest,
      })),
      nextCursor: result.nextCursor,
    };
  });
}
