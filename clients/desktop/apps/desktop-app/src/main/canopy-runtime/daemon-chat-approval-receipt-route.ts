import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { stableNoticeCommand } from '@canopy/core-runtime/node/agent/approvals/safety-notice';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import {
  CORE_APPROVAL_PENDING_TEXT_MAX,
  CORE_CHAT_INGEST_GRANT,
  CoreChatApprovalReceiptSchema,
  coreChatApprovalReceiptKey,
} from '@canopy/protocol/canopy-core';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  DAEMON_CHAT_INGEST_PLATFORMS,
  type ChatTurnPauseRouteOptions,
} from './daemon-chat-ingest-route';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

const OPERATION = 'core.chat.approvalReceipt.save';

interface ReceiptChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type ApprovalReceiptWrite =
  | {
      readonly kind: 'safety_denied' | 'mode_change';
      readonly message: PersistedChatMessage;
    }
  | {
      readonly kind: 'mode_change_correction';
      readonly messageId: string;
      readonly titles: readonly string[];
    };

const routesToDaemon = (options: ChatTurnPauseRouteOptions): boolean =>
  resolveDaemonChatRoute(DAEMON_CHAT_INGEST_PLATFORMS, options)() === 'daemon';

const UNTITLED_CARD = 'Approval request';

export function receiptCardTitle(title: string): string {
  if (title.length === 0) return UNTITLED_CARD;
  if (title.length <= CORE_APPROVAL_PENDING_TEXT_MAX) return title;
  let end = CORE_APPROVAL_PENDING_TEXT_MAX - 1;
  const code = title.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${title.slice(0, end)}…`;
}

function withStableCommand(
  message: PersistedChatMessage,
): PersistedChatMessage {
  return {
    ...message,
    blocks: message.blocks.map((block) =>
      block.type === 'approval_safety_denied_info'
        ? { ...block, command: stableNoticeCommand(block.command) }
        : block,
    ),
  };
}

function wireReceipt(
  write: ApprovalReceiptWrite,
): ReturnType<typeof CoreChatApprovalReceiptSchema.parse> {
  return CoreChatApprovalReceiptSchema.parse(
    write.kind === 'mode_change_correction'
      ? {
          kind: write.kind,
          messageId: write.messageId,
          titles: [...write.titles],
        }
      : {
          kind: write.kind,
          message:
            write.kind === 'safety_denied'
              ? withStableCommand(write.message)
              : write.message,
        },
  );
}

async function sendReceipt(
  { projectId, worktreeId, chatId }: ReceiptChat,
  write: ApprovalReceiptWrite,
  options: ChatTurnPauseRouteOptions,
): Promise<void> {
  const scope = canonicalDaemonChatScope({ projectId, worktreeId });
  const receipt = wireReceipt(write);
  await runAgentHostWrite({
    operation: OPERATION,
    daemon: async (attempt) => {
      const client = await (
        options.session ??
        ((): ReturnType<typeof openDaemonChatSession> =>
          openDaemonChatSession('electron-main:chat-ingest', [
            CORE_CHAT_INGEST_GRANT,
          ]))
      )();
      attempt.markReached();
      attempt.markDispatched();
      try {
        return await client.instruction(OPERATION, {
          scope,
          chatId,
          receipt,
          _meta: {
            idempotencyKey: coreChatApprovalReceiptKey(chatId, receipt),
          },
        });
      } catch (error) {
        if (client.signal?.aborted) throw new CanopyOutcomeUnknownError();
        throw error;
      }
    },
  });
}

function failureOf(error: unknown): string {
  const typed = typedChatDaemonError(error);
  if (typed instanceof CanopyOperationError)
    return typed.payload.code ?? typed.payload.kind;
  return typed instanceof Error ? typed.name : 'unknown';
}

async function saveInDaemon(
  chat: ReceiptChat,
  write: ApprovalReceiptWrite,
  options: ChatTurnPauseRouteOptions,
): Promise<void> {
  try {
    await sendReceipt(chat, write, options);
  } catch (error) {
    if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
    try {
      await sendReceipt(chat, write, options);
    } catch (again) {
      if (write.kind === 'mode_change')
        await sendReceipt(
          chat,
          {
            kind: 'mode_change_correction',
            messageId: write.message.id,
            titles: [],
          },
          options,
        ).catch(() => undefined);
      throw again;
    }
  }
}

export async function commitChatApprovalReceipt(
  chat: ReceiptChat,
  write: ApprovalReceiptWrite,
  inProcess: () => Promise<boolean>,
  options: ChatTurnPauseRouteOptions = {},
): Promise<boolean> {
  if (!routesToDaemon(options)) return inProcess();
  try {
    await saveInDaemon(chat, write, options);
    return true;
  } catch (error) {
    logMainProcessWarn(
      `[approvals] Could not save the ${write.kind} approval record for chat ${chat.projectId}/${chat.worktreeId}/${chat.chatId} (${failureOf(error)})`,
    );
    throw error;
  }
}
