import { CORE_CHAT_PINNED_RESUME_MESSAGES } from '@canopy/protocol/canopy-core';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  accountProxyUnwired,
  replayNotSentKind,
} from '../canopy-runtime/daemon-chat-send-launch';
import {
  daemonHostSendUnwired,
  isPinnedUsageResumeSend,
} from '../canopy-runtime/daemon-host-chat-send';
import {
  isPinnedLaunchRefusal,
  pinnedRefusalOf,
} from '../canopy-runtime/daemon-pinned-resume-launch';
import {
  OWN_RESUME_SETTINGS_UNREAD,
  withoutBillingChoice,
  withStatedTools,
} from '../canopy-runtime/own-usage-resume';
import { SERVICE_BUSY_SEND_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import {
  ACCOUNT_PROXY_RESUME_UNSERVED,
  pinnedResumeRefusal,
} from './pinned-usage-resume';

export async function sendPinnedResumeThroughDaemon(
  request: ChatSendMessageRequest,
  connectionId: string,
  send: (request: ChatSendMessageRequest) => Promise<unknown>,
): Promise<void> {
  if (!isPinnedUsageResumeSend(request)) throw accountProxyUnwired();
  if (request.providerType !== 'claude')
    throw daemonHostSendUnwired(ACCOUNT_PROXY_RESUME_UNSERVED);
  const before = await pinnedResumeRefusal(request, connectionId);
  if (before !== undefined) throw new Error(before);
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(request);
  if (read.status === 'unread' && read.busy)
    throw daemonHostSendUnwired(SERVICE_BUSY_SEND_MESSAGE);
  const stated = await withStatedTools(withoutBillingChoice(request), read);
  if (!stated) throw daemonHostSendUnwired(OWN_RESUME_SETTINGS_UNREAD);
  try {
    await send(stated);
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.kind === 'invalid_argument'
    )
      throw daemonHostSendUnwired(ACCOUNT_PROXY_RESUME_UNSERVED);
    if (!isPinnedLaunchRefusal(error) || replayNotSentKind(error)) throw error;
    const refusal = pinnedRefusalOf(error);
    const shown =
      refusal === undefined ||
      refusal === 'billing_pinned_connection_unavailable'
        ? await pinnedResumeRefusal(request, connectionId)
        : undefined;
    if (shown === undefined && refusal === undefined) throw error;
    throw Object.assign(
      new Error(
        shown ??
          (refusal && CORE_CHAT_PINNED_RESUME_MESSAGES[refusal]) ??
          ACCOUNT_PROXY_RESUME_UNSERVED,
      ),
      { cause: error },
    );
  }
}
