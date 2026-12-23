import {
  CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS,
  type CanopyCallerDescriptor,
  type CorePullRequestCommitMessagesGenerateParams,
  type CorePullRequestCommitMessagesGenerateResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { ensureDaemonAgentOwnerSettlement } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/*
 * Electron main's proven-peer access to `core.pullRequest.commitMessages.generate`
 * (CAN-9912 L6, `github:generate-commit-messages`).
 *
 * Ensures the owner helper-request settlement channel is open so the daemon's
 * structured helper host can ask main for stored policy checks and route
 * resolution over `worker.agent.hostRequests`, then sends the portable request
 * over main's shared proven-peer connection.
 */

const owner = new AbortController();

export const ELECTRON_DAEMON_COMMIT_MESSAGES_CLIENT_ID =
  'electron-main:commit-messages';

export interface DaemonCommitMessagesClient {
  generate(
    params: CorePullRequestCommitMessagesGenerateParams,
    signal?: AbortSignal,
  ): Promise<CorePullRequestCommitMessagesGenerateResult>;
}

/** Sends `core.pullRequest.commitMessages.generate` to core-daemon as the proven peer. */
export async function generateCommitMessagesInDaemon(
  params: CorePullRequestCommitMessagesGenerateParams,
  signal?: AbortSignal,
): Promise<CorePullRequestCommitMessagesGenerateResult> {
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw new Error('core-daemon serves another data root.');
  }
  await ensureDaemonAgentOwnerSettlement(() => true, { forHelper: true });
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: ELECTRON_DAEMON_COMMIT_MESSAGES_CLIENT_ID,
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS.generate],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (
    !client.manifest.has(
      'operations',
      'core.pullRequest.commitMessages.generate',
    )
  ) {
    throw new Error(
      'core-daemon does not advertise core.pullRequest.commitMessages.generate.',
    );
  }
  const callSignal = signal
    ? AbortSignal.any([owner.signal, signal])
    : owner.signal;
  return client.instruction(
    'core.pullRequest.commitMessages.generate',
    params,
    {
      signal: callSignal,
    },
  );
}
