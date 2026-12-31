import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ToolsOnMainReason } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { untilAborted } from '../lib/until-aborted';
import { daemonAnswersForItself } from './daemon-agent-custody';
import {
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';

const CONNECTION_WAIT_MS = 8_000;

type LoginReason = Extract<
  ToolsOnMainReason,
  'service_uses_own_login' | 'service_kind_unread'
>;

let notedReason: string | undefined;

function noteUnread(reason: string): 'service_kind_unread' {
  if (reason !== notedReason) {
    notedReason = reason;
    logMainProcessWarn(
      "[chat] Couldn't learn whose logins core-daemon uses, so the app keeps the chat",
      { reason },
    );
  }
  return 'service_kind_unread';
}

async function unreadReason(error: unknown): Promise<string> {
  const { daemonUnreachableReason } =
    await import('./electron-daemon-connection');
  const unreachable = daemonUnreachableReason(error);
  if (unreachable) return unreachable;
  const typed = typedChatDaemonError(error);
  if (typed instanceof CanopyOperationError) return typed.payload.kind;
  return error instanceof Error && error.name === 'TimeoutError'
    ? 'no_answer_in_time'
    : 'other';
}

async function appLoginsNeededBy(): Promise<LoginReason | undefined> {
  try {
    const client = await untilAborted(
      openDaemonChatSession('electron-main:chat-reads', ['core.chat.read']),
      AbortSignal.timeout(CONNECTION_WAIT_MS),
    );
    const custody = client.runtime?.agentCustody;
    if (
      custody !== undefined &&
      custody !== 'desktop' &&
      custody !== 'shared' &&
      custody !== 'daemon'
    )
      return noteUnread('unknown_login_kind');
    notedReason = undefined;
    return daemonAnswersForItself(client)
      ? 'service_uses_own_login'
      : undefined;
  } catch (error) {
    return noteUnread(await unreadReason(error));
  }
}

export async function keptByServiceLogins<Reason>(
  check: () => Promise<Reason | undefined>,
): Promise<Reason | LoginReason | undefined> {
  return (await appLoginsNeededBy()) ?? check();
}
