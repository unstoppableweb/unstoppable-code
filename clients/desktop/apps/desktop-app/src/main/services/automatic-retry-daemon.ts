import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { daemonHostSendUnwired } from '../canopy-runtime/daemon-host-chat-send';
import {
  mainHostedRetries,
  retrySendOf,
} from '../canopy-runtime/main-hosted-retries';
import { ownRetryForDaemon } from '../canopy-runtime/own-usage-resume';

const NOT_STARTED = 'This chat cannot start a turn right now.';

export async function sendRetryThroughDaemon(
  request: ChatSendMessageRequest,
  send: (request: ChatSendMessageRequest) => Promise<boolean>,
): Promise<void> {
  const retry = retrySendOf(request);
  const sent = ownRetryForDaemon(request);
  if (!retry || !sent || !(await send(sent)))
    throw daemonHostSendUnwired(NOT_STARTED);
  retry.noteSent();
  mainHostedRetries()?.end(request, 'runs-in-core-daemon');
}
