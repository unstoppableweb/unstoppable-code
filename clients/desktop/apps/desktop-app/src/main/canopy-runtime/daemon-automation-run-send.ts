import { readChatSecretPresence } from '@canopy/core-runtime/node/agent/secrets';
import type {
  ApprovalMode,
  ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_MESSAGE_SEND_AUTOMATION_RUN_REVISION,
  CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
} from '@canopy/protocol/canopy-core';
import { getDataDir } from '../lib/paths';
import type { ChatSendBeforeCommitCheck } from '../services/chat-dispatch-authorization';
import {
  isLostReply,
  routeChatSendToDaemon,
  type DaemonChatSendLaunchDependencies,
  type TrustedHostSend,
} from './daemon-chat-send-launch';
import {
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import { daemonHostSendUnwired } from './daemon-host-chat-send';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { whileSendIsWanted } from './service-overload-repeat';

export class AutomationRunStoppedError extends Error {
  constructor() {
    super('The message was stopped before its turn started.');
    this.name = 'AutomationRunStoppedError';
  }
}

type SendParams = Parameters<DaemonChatSendLaunchDependencies['send']>[0];
type SendResult = Awaited<ReturnType<DaemonChatSendLaunchDependencies['send']>>;

export interface AutomationRunSendWatch {
  readonly asked: (params: SendParams) => void;
  readonly answered: (sent: SendResult) => void;
  readonly failed: (error: unknown) => void;
}

export interface AutomationRunSend {
  readonly request: ChatSendMessageRequest;
  readonly run: NonNullable<TrustedHostSend['automationRun']>;
  readonly savedApprovalMode: ApprovalMode;
  readonly unnamedTakesSavedMode?: true;
  readonly beforeCommit?: ChatSendBeforeCommitCheck;
  readonly watch?: AutomationRunSendWatch;
}

export type DaemonAutomationRunSend = (
  send: AutomationRunSend,
) => Promise<void>;

let automationRunSend: DaemonAutomationRunSend | undefined;

export function setDaemonAutomationRunSend(
  send: DaemonAutomationRunSend | undefined,
): void {
  automationRunSend = send;
}

export function sendAutomationRunThroughDaemon(
  send: AutomationRunSend,
): Promise<void> {
  if (!automationRunSend)
    throw daemonHostSendUnwired(
      'The background service is not ready for this message yet.',
    );
  return automationRunSend(send);
}

export async function savedSecretsKeepInMain(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<'secrets_present' | 'secrets_unread' | undefined> {
  const { current, allChats, files, ambient } = await readChatSecretPresence({
    dataRoot: getDataDir(),
    scope,
  });
  const found = [current, allChats, files, ambient];
  if (!found.every((each) => each === 'absent' || each === 'present'))
    return 'secrets_unread';
  return found.includes('present') ? 'secrets_present' : undefined;
}

async function daemonServes(
  operation: 'core.chat.message.send' | 'core.chat.turn.launch',
  revision: number,
): Promise<boolean> {
  try {
    const { manifest } = await openDaemonChatSession(
      'electron-main:chat-messaging',
      ['core.chat.write'],
    );
    return (manifest.schemaRevisions?.get(operation) ?? 1) >= revision;
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export const daemonServesAutomationRuns = (): Promise<boolean> =>
  daemonServes(
    'core.chat.message.send',
    CORE_CHAT_MESSAGE_SEND_AUTOMATION_RUN_REVISION,
  );

export const daemonServesLimitedTurns = (): Promise<boolean> =>
  daemonServes(
    'core.chat.message.send',
    CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
  );

export const daemonReadsBillingChoice = (): Promise<boolean> =>
  daemonServes('core.chat.turn.launch', CORE_CHAT_TURN_LAUNCH_BILLING_REVISION);

export function createDaemonAutomationRunSend(
  deps: Omit<
    DaemonChatSendLaunchDependencies,
    'caller' | 'trustedHostSend' | 'committedApprovalMode'
  > & { readonly hasRuntime: () => boolean },
): DaemonAutomationRunSend {
  const { hasRuntime, ...send } = deps;
  return async ({
    request,
    run,
    savedApprovalMode,
    unnamedTakesSavedMode,
    beforeCommit,
    watch,
  }) => {
    let left = false;
    let stopped = false;
    const attempt = async (): Promise<void> => {
      const sent = await routeChatSendToDaemon(request, {
        ...send,
        ...((request.executionHarness ?? request.providerType) !== 'claude' && {
          rulesLeftToWorker: true as const,
        }),
        assertCanRun: async (checked) => {
          if (send.route) return;
          const { assertDaemonCanRun } =
            await import('../lib/stored-send-settings');
          await assertDaemonCanRun(checked, { sender: 'schedule' });
        },
        send: async (params, options) => {
          const assertWanted = left ? undefined : beforeCommit;
          assertWanted?.();
          left = true;
          return whileSendIsWanted({ assertWanted }, async () => {
            watch?.asked(params);
            try {
              const sent = await send.send(params, options);
              watch?.answered(sent);
              return sent;
            } catch (error) {
              watch?.failed(error);
              throw error;
            }
          });
        },
        committedApprovalMode: () => Promise.resolve(savedApprovalMode),
        ...(unnamedTakesSavedMode && {
          unnamedTakesCommittedMode: true as const,
        }),
        onStoppedBeforeStart: () => {
          stopped = true;
        },
        trustedHostSend: {
          feature: 'automation-run',
          initiator: 'local',
          automationRun: run,
        },
        caller: () => {
          if (!hasRuntime())
            throw daemonHostSendUnwired(
              'The background service is not ready for this message yet.',
            );
          return {
            principalId: 'local-desktop-user',
            clientInstanceId: 'desktop-main:automation-run',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: ['core.chat.write'],
          };
        },
      });
      if (stopped) throw new AutomationRunStoppedError();
      if (sent === undefined)
        throw daemonHostSendUnwired(
          'This message cannot run on the background service yet.',
        );
    };
    try {
      await attempt();
    } catch (error) {
      if (!isLostReply(error)) throw error;
      await attempt();
    }
  };
}
