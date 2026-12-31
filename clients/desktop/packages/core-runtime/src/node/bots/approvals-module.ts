import {
  checkBotAppTool,
  claimBotAppTool,
  type BotAppToolCall,
  type BotAppToolRules,
  type BotApprovedToolClaim,
} from './app-tool-check';
import { checkBotTool, type BotToolSources } from './tool-check';
import { join } from 'node:path';
import {
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  type BotToolCheckParams,
  type BotToolCheckResult,
  type BotTurnOrigins,
  type BotApprovalAnswerParams,
  type BotApprovalAnswerResult,
  type BotApprovalClaimParams,
  type BotApprovalClaimResult,
  type BotApprovalListParams,
  type BotApprovalListResult,
  type BotApprovalRemoveRuleParams,
  type BotApprovalRemoveRuleResult,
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
export const BOT_UPLOAD_RULES_FILE_NAME = 'bot-upload-rules.json';

export interface CoreBotsApprovalsModuleOptions {
  readonly dataRoot: string;
  readonly botTools?: BotToolSources;
  readonly appToolRules?: BotAppToolRules;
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
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
}

export interface BotAppToolGate {
  readonly check: (
    call: BotAppToolCall,
    turn: BotTurnOrigins,
    signal: AbortSignal,
  ) => Promise<BotToolCheckResult>;
  readonly claim: (
    request: Parameters<typeof claimBotAppTool>[0],
    turn: BotTurnOrigins,
    signal: AbortSignal,
  ) => Promise<BotApprovedToolClaim>;
}

export interface CoreBotsApprovalsModuleResult {
  readonly module: RuntimeModule;
  readonly appTools: BotAppToolGate;
  readonly store: BotApprovalStore;
  readonly checkTool: (
    params: BotToolCheckParams,
    signal?: AbortSignal,
    turn?: BotTurnOrigins,
  ) => Promise<BotToolCheckResult>;
  readonly notices: BotApprovalNoticeDelivery;
}

export function createCoreBotsApprovalsModule(
  options: CoreBotsApprovalsModuleOptions,
): CoreBotsApprovalsModuleResult {
  const now = options.now ?? ((): Date => new Date());
  const log = (message: string, error: unknown): void =>
    options.log?.(message, error);
  const store = createBotApprovalStore({
    filePath: join(options.dataRoot, BOT_APPROVALS_FILE_NAME),
    exceptionsFilePath: join(options.dataRoot, BOT_MODE_EXCEPTIONS_FILE_NAME),
    uploadRulesFilePath: join(options.dataRoot, BOT_UPLOAD_RULES_FILE_NAME),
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
    turn?: BotTurnOrigins,
  ): Promise<BotToolCheckResult> =>
    serve(() => checkBotTool(params, options.botTools, store, signal, turn));

  const appToolPorts = {
    sources: options.botTools,
    store,
    rules: options.appToolRules ?? new Map(),
  };
  const appTools: BotAppToolGate = {
    check: (call, turn, signal) =>
      serve(() => checkBotAppTool(call, appToolPorts, turn, signal)),
    claim: (request, turn, signal) =>
      serve(() => claimBotAppTool(request, appToolPorts, turn, signal)),
  };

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
              return {
                approvals: [],
                exceptions: await store.exceptions(),
                uploadRules: await store.uploadRules(),
              };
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
              ...(params.uploadFolder === undefined
                ? {}
                : { uploadFolder: params.uploadFolder }),
            });
            if (result.kind === 'ok') void notices.flush();
            return result;
          }),
        'core.bots.approvals.removeRule': (
          params: BotApprovalRemoveRuleParams,
        ): Promise<BotApprovalRemoveRuleResult> =>
          serve(() => store.removeRule(params.rule)),
      },
      streams: {},
    },
  });
  return { module, store, notices, checkTool, appTools };
}
