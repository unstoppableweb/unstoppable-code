import {
  CORE_CHAT_HANDOFF_SUMMARY_GRANTS,
  type CanopyCallerDescriptor,
  type CoreChatHandoffSummaryGenerateParams,
  type CoreChatHandoffSummaryGenerateResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { ensureDaemonAgentOwnerSettlement } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

const owner = new AbortController();

export const ELECTRON_DAEMON_CHAT_HANDOFF_SUMMARY_CLIENT_ID =
  'electron-main:chat-handoff-summary';

export async function generateChatHandoffSummaryInDaemon(
  params: CoreChatHandoffSummaryGenerateParams,
  signal?: AbortSignal,
): Promise<CoreChatHandoffSummaryGenerateResult> {
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw new Error('core-daemon serves another data root.');
  }
  await ensureDaemonAgentOwnerSettlement(() => true, { forHelper: true });
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: ELECTRON_DAEMON_CHAT_HANDOFF_SUMMARY_CLIENT_ID,
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CHAT_HANDOFF_SUMMARY_GRANTS.generate],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (!client.manifest.has('operations', 'core.chat.handoffSummary.generate')) {
    throw new Error(
      'core-daemon does not advertise core.chat.handoffSummary.generate.',
    );
  }
  const callSignal = signal
    ? AbortSignal.any([owner.signal, signal])
    : owner.signal;
  return client.instruction('core.chat.handoffSummary.generate', params, {
    signal: callSignal,
  });
}
