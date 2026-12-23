import { checkBotTool, type BotToolSources } from './tool-check';
import { join } from 'node:path';
import {
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  type BotToolCheckParams,
  type BotToolCheckResult,
  type BotApprovalAnswerParams,
  type BotApprovalAnswerResult,
  type BotApprovalClaimParams,
  type BotApprovalClaimResult,
  type BotApprovalListParams,
  type BotApprovalListResult,
  type BotApprovalResolveParams,
  type BotApprovalResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  createBotApprovalNoticeDelivery,
  type BotApprovalNoticeDelivery,
} from './approval-notices';
import {
  BotApprovalStoreError,
  createBotApprovalStore,
  type BotApprovalStore,
} from './approval-store';
import type {
  BotProposalNoticeDeliveryOutcome,
  BotProposalNoticeMessage,
} from './proposal-notices';

export const BOT_APPROVALS_FILE_NAME = 'bot-approvals.json';
export const BOT_MODE_EXCEPTIONS_FILE_NAME = 'bot-mode-exceptions.json';

export interface CoreBotsApprovalsModuleOptions {
  readonly dataRoot: string;
  readonly botTools?: BotToolSources;
  readonly isEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly deliverWatcherMessage: (
    message: BotProposalNoticeMessage,
  ) => Promise<BotProposalNoticeDeliveryOutcome>;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly now?: () => Date;
  readonly log?: (message: string, error?: unknown) => void;
  /** The host's folder flush for durable writes (CAN-10870). */
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
}

export interface CoreBotsApprovalsModuleResult {
  readonly module: RuntimeModule;
  readonly store: BotApprovalStore;
  readonly checkTool: (
    params: BotToolCheckParams,
    signal?: AbortSignal,
  ) => Promise<BotToolCheckResult>;
  readonly notices: BotApprovalNoticeDelivery;
}

/**
 * CAN-10157 (Bot modes S6b): serves `core.bots.approvals.*` over the
 * approvals store in `<dataRoot>/bot-approvals.json` and flushes its notices
 * into the Bots' chats (R8). Each call is one locked store run; a store
 * failure is a typed `unavailable`, never a grant.
 */
export function createCoreBotsApprovalsModule(
  options: CoreBotsApprovalsModuleOptions,
): CoreBotsApprovalsModuleResult {
  const now = options.now ?? ((): Date => new Date());
  const log = (message: string, error: unknown): void =>
    options.log?.(message, error);
  const store = createBotApprovalStore({
    filePath: join(options.dataRoot, BOT_APPROVALS_FILE_NAME),
    exceptionsFilePath: join(options.dataRoot, BOT_MODE_EXCEPTIONS_FILE_NAME),
    now,
    log,
    ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
  });
  const notices = createBotApprovalNoticeDelivery({
    store,
    deliver: options.deliverWatcherMessage,
    brand: options.brand,
    now,
    log,
  });
  let stopped = false;

  async function serve<T>(run: () => Promise<T>): Promise<T> {
    if (options.refreshEnabled) await options.refreshEnabled();
    if (stopped || !options.isEnabled()) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'Bot approvals are not available.',
        details: { reason: 'experiment_off' },
        retry: { kind: 'never' },
      });
    }
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof BotApprovalStoreError)) throw error;
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.bots.storageFailed',
        message: 'Bot approvals could not be read or saved.',
        details: {
          reason: 'storage_failed',
          outcomeUnknown: error.outcomeUnknown,
        },
        retry: { kind: 'never' },
      });
    }
  }

  const checkTool = (
    params: BotToolCheckParams,
    signal?: AbortSignal,
  ): Promise<BotToolCheckResult> =>
    serve(() => checkBotTool(params, options.botTools, store, signal));

  const module = defineRuntimeModule({
    name: 'core.bots.approvals',
    plane: 'core',
    services: [
      {
        name: 'core.bots.approvals',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: BOT_APPROVAL_QUERY_DEFINITIONS,
      instructions: BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.approvals.list': (
          params: BotApprovalListParams,
        ): Promise<BotApprovalListResult> =>
          serve(async () => {
            if (params.only === 'exceptions')
              return { approvals: [], exceptions: await store.exceptions() };
            const chat = params.chat;
            const rows = await store.list();
            return {
              approvals: chat
                ? rows.filter(
                    (row) =>
                      row.chat.projectId === chat.projectId &&
                      row.chat.worktreeId === chat.worktreeId &&
                      row.chat.chatId === chat.chatId,
                  )
                : rows,
            };
          }),
      },
      instructions: {
        'core.bots.approvals.checkTool': (params, context) =>
          checkTool(params, context.signal),
        'core.bots.approvals.resolve': (
          params: BotApprovalResolveParams,
        ): Promise<BotApprovalResolveResult> =>
          serve(() => store.resolve(params.request, params.toolUseId)),
        'core.bots.approvals.claim': (
          params: BotApprovalClaimParams,
        ): Promise<BotApprovalClaimResult> =>
          serve(() =>
            store.claim({
              approvalId: params.approvalId,
              botId: params.botId,
              chat: params.chat,
              contextKey: params.contextKey,
              toolUseId: params.toolUseId,
              replayable: params.replayable,
            }),
          ),
        'core.bots.approvals.answer': (
          params: BotApprovalAnswerParams,
        ): Promise<BotApprovalAnswerResult> =>
          serve(async () => {
            const result = await store.answer({
              approvalId: params.approvalId,
              expectedRevision: params.expectedRevision,
              decision: params.decision,
              ...(params.alwaysAllow === undefined
                ? {}
                : { alwaysAllow: params.alwaysAllow }),
            });
            // The notice is on disk with the answer; send it now. A failed
            // send waits for the next flush (owner resubscribe, restart).
            if (result.kind === 'ok') void notices.flush();
            return result;
          }),
      },
      streams: {},
    },
  });
  return { module, store, notices, checkTool };
}
