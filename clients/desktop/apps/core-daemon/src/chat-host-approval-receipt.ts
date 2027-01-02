import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ApprovalSafetyNotice } from '@canopy/core-runtime/node/agent/approvals/safety-notice';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  CoreChatApprovalReceiptSchema,
  coreChatApprovalReceiptKey,
  type CanopySchemaOutput,
  type CoreChatApprovalReceiptSaveParamsSchema,
  type CoreChatApprovalReceiptSaveResultSchema,
} from '@canopy/protocol/canopy-core';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import {
  ownershipRefusal,
  type DaemonChatIngestModuleOptions,
} from './chat-host-ingest';
import { assertScopeServed } from './chat-host-lifecycle';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';

export const DAEMON_CHAT_APPROVAL_RECEIPT_MODULE =
  'core.daemon.chat-approval-receipt';

export const DAEMON_CHAT_APPROVAL_RECEIPT_OPERATIONS = [
  'core.chat.approvalReceipt.save',
] as const;

type Params = CanopySchemaOutput<
  typeof CoreChatApprovalReceiptSaveParamsSchema
>;
type Result = CanopySchemaOutput<
  typeof CoreChatApprovalReceiptSaveResultSchema
>;
type Receipt = Params['receipt'];
type StoredMessage = Extract<
  Receipt,
  { kind: 'safety_denied' | 'mode_change' }
>['message'];

const SAFETY_NOTICE_ID_PREFIX = 'approval-safety-';
const MODE_RECEIPT_ID_PREFIX = 'msg-';

function recordRefusal(receipt: Receipt): string | undefined {
  if (receipt.kind === 'mode_change_correction') return undefined;
  const { message } = receipt;
  const [block] = message.blocks;
  if (block.timestamp !== message.timestamp)
    return 'The receipt block and its message differ in time.';
  if (receipt.kind === 'mode_change')
    return message.id.startsWith(MODE_RECEIPT_ID_PREFIX)
      ? undefined
      : 'The mode-change receipt id is not one the approval service makes.';
  const notice = receipt.message.blocks[0];
  if (!message.id.startsWith(SAFETY_NOTICE_ID_PREFIX))
    return 'The safety notice id is not one the approval service makes.';
  if (notice.receiptId !== message.id)
    return 'The safety notice names another message.';
  if (redactSecrets(notice.command) !== notice.command)
    return 'The blocked command was not redacted.';
  return undefined;
}

function onlyDrops(
  stored: readonly string[],
  kept: readonly string[],
): boolean {
  const left = new Map<string, number>();
  for (const title of stored) left.set(title, (left.get(title) ?? 0) + 1);
  for (const title of kept) {
    const count = left.get(title) ?? 0;
    if (count === 0) return false;
    left.set(title, count - 1);
  }
  return true;
}

function isModeReceipt(message: {
  readonly role: string;
  readonly blocks: readonly { readonly type: string }[];
}): boolean {
  return (
    message.role === 'system' &&
    message.blocks.length === 1 &&
    message.blocks[0]?.type === 'approval_resolution_info'
  );
}

function sameRecord(
  stored: { readonly timestamp: number; readonly blocks: readonly object[] },
  sent: StoredMessage,
  kind: 'safety_denied' | 'mode_change',
): boolean {
  if (kind !== 'safety_denied') return isDeepStrictEqual(stored, sent);
  const untimed = (message: {
    readonly timestamp: number;
    readonly blocks: readonly object[];
  }): object => ({
    ...message,
    timestamp: 0,
    blocks: message.blocks.map((block) => ({ ...block, timestamp: 0 })),
  });
  return isDeepStrictEqual(untimed(stored), untimed(sent));
}

type Saved =
  | 'saved'
  | 'chat_missing'
  | 'conflict'
  | 'not_receipt'
  | 'receipt_missing'
  | 'cancelled';

async function saveReceipt(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  receipt: Receipt,
  signal: AbortSignal,
): Promise<Saved> {
  let outcome: Saved = 'chat_missing';
  await repository.transactWith(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    (current) => {
      if (signal.aborted) {
        outcome = 'cancelled';
        return [];
      }
      const tab = current.tabsFile.tabs.find(({ id }) => id === target.chatId);
      if (!tab || tab.kind === 'file') {
        outcome = 'chat_missing';
        return [];
      }
      if (receipt.kind !== 'mode_change_correction') {
        const message: StoredMessage = receipt.message;
        const same = tab.messages.find(({ id }) => id === message.id);
        if (same) {
          outcome = sameRecord(same, message, receipt.kind)
            ? 'saved'
            : 'conflict';
          return [];
        }
        outcome = 'saved';
        return [
          {
            type: 'message.upserted',
            chatId: target.chatId,
            message,
          },
        ];
      }
      const stored = tab.messages.find(({ id }) => id === receipt.messageId);
      if (!stored) {
        outcome = receipt.titles.length === 0 ? 'saved' : 'receipt_missing';
        return [];
      }
      const block = stored.blocks[0];
      if (
        !isModeReceipt(stored) ||
        block?.type !== 'approval_resolution_info' ||
        !onlyDrops(block.titles, receipt.titles)
      ) {
        outcome = 'not_receipt';
        return [];
      }
      outcome = 'saved';
      if (receipt.titles.length === 0)
        return [
          {
            type: 'message.removed',
            chatId: target.chatId,
            messageId: stored.id,
          },
        ];
      if (isDeepStrictEqual(block.titles, receipt.titles)) return [];
      return [
        {
          type: 'message.upserted',
          chatId: target.chatId,
          message: {
            ...stored,
            blocks: [{ ...block, titles: receipt.titles }],
          },
        },
      ];
    },
    { source: 'provider', chatIds: [target.chatId], fullTranscript: true },
  );
  return outcome;
}

export function createDaemonSafetyNotices(
  getRepository: () => Pick<ChatStateV2Repository, 'transactWith'> | undefined,
  onFailed: (error: unknown) => void,
): (
  chat: Parameters<typeof saveReceipt>[1],
  notice: ApprovalSafetyNotice,
) => Promise<void> {
  return async ({ projectId, worktreeId, chatId }, notice) => {
    try {
      const receipt = CoreChatApprovalReceiptSchema.parse({
        kind: 'safety_denied',
        message: notice,
      });
      const invalid = recordRefusal(receipt);
      if (invalid) throw new Error(invalid);
      const repository = getRepository();
      if (!repository) throw new Error('The chat host is not composed.');
      const saved = await runWorkflowScopeHostWork(
        [{ projectId, worktreeId }],
        () =>
          saveReceipt(
            repository,
            { projectId, worktreeId, chatId },
            receipt,
            new AbortController().signal,
          ),
      );
      if (saved !== 'saved') throw new Error(saved);
    } catch (error) {
      onFailed(error);
    }
  };
}

export function createDaemonChatApprovalReceiptModule(
  options: Pick<
    DaemonChatIngestModuleOptions,
    'dataRoot' | 'ownership' | 'getRepository' | 'admit'
  >,
): RuntimeModule {
  const save = async (
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<Result> => {
    const refusal = ownershipRefusal(options.ownership);
    if (refusal) throw refusal;
    if (context.caller.interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only this computer saves an approval receipt to a chat.',
        retry: { kind: 'never' },
      });
    const { chatId, receipt } = params;
    if (
      params._meta.idempotencyKey !==
      coreChatApprovalReceiptKey(chatId, receipt)
    )
      throw canopyInvalidArgumentError(
        'The idempotency key does not match the receipt.',
      );
    const invalid = recordRefusal(receipt);
    if (invalid) throw canopyInvalidArgumentError(invalid);
    const { projectId, worktreeId } = params.scope;
    try {
      validateChatScopeIds(projectId, worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    assertScopeServed({ projectId, worktreeId });
    let saved: Saved = 'chat_missing';
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: projectId,
        worktreeId,
      });
      const repository = options.getRepository();
      if (!repository)
        throw daemonChatExecutionUncomposed('The chat host is not composed.');
      saved = await saveReceipt(
        repository,
        { projectId, worktreeId, chatId },
        receipt,
        context.signal,
      );
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    if (saved === 'cancelled') throw canopyCancelledError();
    if (saved === 'conflict')
      throw canopyInvalidArgumentError(
        'Another message of this chat has this id.',
      );
    if (saved === 'not_receipt')
      throw canopyInvalidArgumentError(
        'A correction may only drop titles of a mode-change receipt.',
      );
    if (saved === 'receipt_missing')
      throw new CanopyOperationError({
        kind: 'not_found',
        message: 'The mode-change receipt was not found in this chat.',
        retry: { kind: 'never' },
      });
    if (saved === 'chat_missing')
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.chat.ingest.chatNotFound',
        message: 'The chat was not found in this scope.',
        retry: { kind: 'never' },
      });
    return { saved: true };
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_APPROVAL_RECEIPT_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.approvalReceipt.save':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.approvalReceipt.save'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: { 'core.chat.approvalReceipt.save': save },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
