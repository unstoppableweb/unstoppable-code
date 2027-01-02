import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import type {
  BotApprovalChat,
  BotApprovalRowView,
  BotApprovalsAnswerResponse,
  BotApprovalsListResponse,
  BotApprovalViewAlwaysAllow,
  BotApprovalViewNow,
  BotApprovalViewUpload,
  BotRuleRemoveResponse,
  BotRulesListResponse,
} from '@canopy/desktop-shared/lib/bot-approvals';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { EffectiveBotMode } from '@canopy/protocol/bots/bot-mode';
import {
  botApprovalNudgeOutcomes,
  type BotModeNudgeOutcomes,
} from '@canopy/protocol/bots/bot-mode-nudge';
import {
  botUploadFolderChoices,
  isBotModeExceptable,
  sameBotRuleScope,
  BotModeExceptionRuleTargetSchema,
  BotUploadRuleTargetSchema,
  type BotApprovalAnswerParams,
  type BotApprovalAnswerResult,
  type BotApprovalRemoveRuleParams,
  type BotApprovalRemoveRuleResult,
  type BotApprovalRow,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  DEFAULT_BOT_MODE_GATE_DEPS,
  botApprovalContextKey,
  botModeAllowsGrant,
  botModeLetsCallRun,
  botModeOrgLimitHoldsExceptions,
  type BotModeGateDeps,
} from '../app-advisor/bot-mode-gate';
import {
  forgetRealCall,
  forgetSettledCall,
} from '../app-advisor/held-real-calls';
import {
  classifyStoredCall,
  storedToolKey,
} from '../app-advisor/run-approved-action';
import {
  answerBotApprovalInDaemon,
  listBotApprovalsInDaemon,
  listBotSavedRulesInDaemon,
  onBotApprovalsChanged,
  onBotSavedRulesChanged,
  removeBotRuleInDaemon,
  type BotApprovalRouteFailure,
  type BotSavedRules,
} from '../lib/daemon-bots-route';
import {
  isWorkflowBrowserBoard,
  isWorkflowBrowserRunChatId,
  workflowBrowserBoardChat,
} from '@canopy/protocol/bots/workflow-browser-chat';
import { isBotUploadWaiting } from '../browser/bot-upload-approval';
import { validateId } from '../lib/validation';
import { sendToAllWindows } from '../lib/window-send';
import { registerIpcHandler } from './register';

function isValidId(value: string): boolean {
  try {
    validateId(value, 'id');
    return true;
  } catch {
    return false;
  }
}

const RuleRequestSchema = z.discriminatedUnion('kind', [
  BotModeExceptionRuleTargetSchema,
  BotUploadRuleTargetSchema.omit({ scope: true }),
]);

const IdSchema = z.string().min(1).max(256).refine(isValidId);
const ChatSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});
const AnswerSchema = z
  .strictObject({
    chat: ChatSchema,
    approvalId: z.string().regex(/^bot_approval_[0-9a-f-]{36}$/),
    expectedRevision: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    decision: z.enum(['approved', 'declined']),
    alwaysAllow: z.boolean().optional(),
    uploadFolder: z.string().min(1).max(4096).nullable().optional(),
  })
  .refine(
    (answer) => answer.alwaysAllow !== true || answer.decision === 'approved',
  )
  .refine(
    (answer) =>
      answer.uploadFolder === undefined || answer.alwaysAllow === true,
  );

export interface BotApprovalHandlerDependencies {
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  list?: (chat: BotApprovalChat) => Promise<readonly BotApprovalRow[] | null>;
  listAll?: () => Promise<readonly BotApprovalRow[] | null>;
  now?: () => Date;
  answer?: (
    params: BotApprovalAnswerParams,
    chat: BotApprovalChat,
  ) => Promise<BotApprovalAnswerResult | BotApprovalRouteFailure>;
  gate?: BotModeGateDeps;
  listRules?: () => Promise<BotSavedRules | null>;
  removeRule?: (
    params: BotApprovalRemoveRuleParams,
  ) => Promise<BotApprovalRemoveRuleResult | BotApprovalRouteFailure>;
}

export interface BotApprovalHandlers {
  list(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotApprovalsListResponse>;
  answer(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotApprovalsAnswerResponse>;
  listRules(event: IpcMainInvokeEvent): Promise<BotRulesListResponse>;
  removeRule(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotRuleRemoveResponse>;
}

function ruleScopeOf(
  context: WorkspaceContext,
): BotApprovalRemoveRuleParams['rule']['scope'] {
  return context.kind === 'organization'
    ? { kind: 'organization', organizationId: context.organizationId }
    : { kind: 'personal' };
}

export interface BotApprovalNowReads {
  readonly botId: BotId | null;
  readonly context: WorkspaceContext | null;
  readonly accountId: string | null;
  readonly mode: (
    botId: BotId,
    context: WorkspaceContext,
  ) => Promise<EffectiveBotMode | null>;
}

function contextKey(context: WorkspaceContext): string {
  return context.kind === 'organization'
    ? `organization\n${context.organizationId}`
    : 'personal';
}

export async function readBotApprovalNow(
  projectId: string,
  deps: BotModeGateDeps,
): Promise<BotApprovalNowReads> {
  const modes = new Map<string, Promise<EffectiveBotMode | null>>();
  const mode = (
    botId: BotId,
    context: WorkspaceContext,
  ): Promise<EffectiveBotMode | null> => {
    const key = `${botId}\n${contextKey(context)}`;
    let read = modes.get(key);
    if (read === undefined) {
      read = deps.readMode(botId, context).catch(() => null);
      modes.set(key, read);
    }
    return read;
  };
  const botId = await deps.resolveActingBot(projectId).catch(() => null);
  let context: WorkspaceContext | null = null;
  let accountId: string | null = null;
  try {
    context = await deps.readContext(botId);
    accountId = await deps.readAccountId();
  } catch {
    context = null;
  }
  return { botId, context, accountId, mode };
}

export async function botApprovalNow(
  row: BotApprovalRow,
  reads: BotApprovalNowReads,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
): Promise<BotApprovalViewNow | null> {
  if (row.state !== 'pending' && row.state !== 'approved') return null;
  const { botId, context } = reads;
  if (botId === null || botId !== row.botId) return { kind: 'bot-gone' };
  if (context === null) return null;
  if (
    botApprovalContextKey(botId, row.chat, context, reads.accountId) !==
    row.contextKey
  )
    return { kind: 'other-context' };
  const effective = await reads.mode(botId, context);
  if (effective === null) return null;
  const key = storedToolKey(row.toolKey);
  const stored = key === null ? null : classifyStoredCall(key, row.call);
  if (stored === null) return null;
  const mode = effective.mode;
  if (!botModeAllowsGrant(stored.actionClass, mode))
    return { kind: 'wont-run', mode };
  if (
    row.state === 'pending' &&
    row.upload === undefined &&
    (await botModeLetsCallRun(
      stored.actionClass,
      row.actionKey,
      botId,
      context,
      effective,
      deps,
    ).catch(() => false))
  )
    return { kind: 'allowed-now', mode };
  return effective.cappedByOrg ? { kind: 'capped-by-org', mode } : null;
}

async function botApprovalAlwaysAllow(
  row: BotApprovalRow,
  reads: BotApprovalNowReads,
): Promise<BotApprovalViewAlwaysAllow> {
  if (
    row.upload === undefined &&
    !isBotModeExceptable(row.actionClass, row.actionKey)
  )
    return { offered: false };
  const effective =
    reads.botId !== null && reads.botId === row.botId
      ? await reads.mode(reads.botId, row.context)
      : null;
  return {
    offered: true,
    orgLimitApplies:
      effective === null
        ? row.context.kind === 'organization'
        : botModeOrgLimitHoldsExceptions(effective),
  };
}

export function botApprovalUploadView(
  row: BotApprovalRow,
  waiting: (row: BotApprovalRow) => boolean = isBotUploadWaiting,
): BotApprovalViewUpload | null {
  const upload = row.upload;
  if (upload === undefined) return null;
  return {
    botId: row.botId,
    origin: upload.origin,
    topOrigin: upload.topOrigin,
    files: upload.files.map((file) => ({
      name: file.name,
      displayPath: file.displayPath,
      sizeBytes: file.sizeBytes,
    })),
    folderChoices: botUploadFolderChoices(upload),
    savedFolder: row.answer?.uploadFolder ?? null,
    waiting: waiting(row),
  };
}

export function botApprovalRowView(
  row: BotApprovalRow,
  now: BotApprovalViewNow | null,
  alwaysAllow: BotApprovalViewAlwaysAllow,
): BotApprovalRowView {
  const shownNow =
    now?.kind === 'capped-by-org' &&
    alwaysAllow.offered &&
    alwaysAllow.orgLimitApplies
      ? null
      : now;
  const upload = botApprovalUploadView(row);
  return {
    approvalId: row.approvalId,
    revision: row.revision,
    state: row.state,
    actionClass: row.actionClass,
    requestedMode: row.requestedMode,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    grantExpiresAt: row.grantExpiresAt,
    answer:
      row.answer === null
        ? null
        : {
            decision: row.answer.decision,
            alwaysAllow: row.answer.alwaysAllow,
          },
    details: row.call,
    now: shownNow,
    alwaysAllow,
    ...(upload === null ? {} : { upload }),
  };
}

async function viewOf(
  row: BotApprovalRow,
  reads: BotApprovalNowReads,
  deps: BotModeGateDeps,
): Promise<BotApprovalRowView> {
  const [now, alwaysAllow] = await Promise.all([
    botApprovalNow(row, reads, deps),
    botApprovalAlwaysAllow(row, reads),
  ]);
  return botApprovalRowView(row, now, alwaysAllow);
}

function nudgeOutcomes(
  all: readonly BotApprovalRow[],
  reads: BotApprovalNowReads,
  now: Date,
): BotModeNudgeOutcomes | null {
  const { botId, context, accountId } = reads;
  if (botId === null || context === null) return null;
  return botApprovalNudgeOutcomes(
    all,
    botId,
    (row) =>
      botApprovalContextKey(botId, row.chat, context, accountId) ===
      row.contextKey,
    now,
  );
}

function inChat(row: BotApprovalRow, chat: BotApprovalChat): boolean {
  if (isWorkflowBrowserBoard(chat))
    return (
      row.chat.projectId === chat.projectId &&
      isWorkflowBrowserRunChatId(row.chat.chatId)
    );
  return (
    row.chat.projectId === chat.projectId &&
    row.chat.worktreeId === chat.worktreeId &&
    row.chat.chatId === chat.chatId
  );
}

function refuseUntrusted(
  dependencies: BotApprovalHandlerDependencies,
  event: IpcMainInvokeEvent,
): void {
  if (!dependencies.isTrustedSender(event))
    throw new Error('Bot approvals answer only in this computer’s app window.');
}

export function createBotApprovalHandlers(
  dependencies: BotApprovalHandlerDependencies,
): BotApprovalHandlers {
  const gate = dependencies.gate ?? DEFAULT_BOT_MODE_GATE_DEPS;
  const now = dependencies.now ?? ((): Date => new Date());
  type Rows = Promise<readonly BotApprovalRow[] | null>;
  const list =
    dependencies.list ??
    ((chat: BotApprovalChat): Rows => listBotApprovalsInDaemon({ chat }));
  const listAll =
    dependencies.listAll ?? ((): Rows => listBotApprovalsInDaemon({}));
  const answer =
    dependencies.answer ??
    ((
      params: BotApprovalAnswerParams,
      chat: BotApprovalChat,
    ): Promise<BotApprovalAnswerResult | BotApprovalRouteFailure> =>
      answerBotApprovalInDaemon(params, chat));
  const listRules = dependencies.listRules ?? listBotSavedRulesInDaemon;
  const removeRule = dependencies.removeRule ?? removeBotRuleInDaemon;
  const unreadable = (error: unknown): null => {
    reportMainAppError(error, { source: 'bot_approvals_list' });
    return null;
  };
  const listRows = async (
    chat: BotApprovalChat,
  ): Promise<readonly BotApprovalRow[] | null> => {
    const rows = await (
      isWorkflowBrowserBoard(chat) ? listAll() : list(chat)
    ).catch(unreadable);
    return rows === null ? null : rows.filter((row) => inChat(row, chat));
  };
  return {
    async list(event, request) {
      refuseUntrusted(dependencies, event);
      const parsed = ChatSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot approvals request.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      const chat = parsed.data;
      const all = await listAll().catch(unreadable);
      if (all === null) return { kind: 'unavailable' };
      const rows = all.filter((row) => inChat(row, chat));
      const reads = await readBotApprovalNow(chat.projectId, gate);
      return {
        kind: 'ok',
        rows: await Promise.all(rows.map((row) => viewOf(row, reads, gate))),
        nudge: nudgeOutcomes(all, reads, now()),
      };
    },

    async answer(event, request) {
      refuseUntrusted(dependencies, event);
      const parsed = AnswerSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot approval answer.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      const {
        chat,
        approvalId,
        expectedRevision,
        decision,
        alwaysAllow,
        uploadFolder,
      } = parsed.data;
      const rows = await listRows(chat);
      if (rows === null) return { kind: 'unavailable' };
      const asked = rows.find((row) => row.approvalId === approvalId);
      if (asked === undefined) return { kind: 'not_found' };
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      let result: BotApprovalAnswerResult | BotApprovalRouteFailure;
      try {
        result = await answer(
          {
            approvalId,
            expectedRevision,
            decision,
            ...(alwaysAllow === true ? { alwaysAllow: true } : {}),
            ...(uploadFolder === undefined ? {} : { uploadFolder }),
          },
          asked.chat,
        );
      } catch {
        result = { kind: 'outcome_unknown' };
      }
      if ('row' in result) forgetSettledCall(result.row);
      else if (decision === 'declined' && result.kind !== 'unavailable')
        forgetRealCall(approvalId);
      switch (result.kind) {
        case 'ok':
        case 'changed':
        case 'already_answered':
        case 'expired':
        case 'not_eligible': {
          if (!inChat(result.row, chat)) return { kind: 'not_found' };
          const reads = await readBotApprovalNow(chat.projectId, gate);
          return {
            kind: result.kind,
            row: await viewOf(result.row, reads, gate),
          };
        }
        case 'not_found':
        case 'unavailable':
        case 'outcome_unknown':
          return { kind: result.kind };
      }
    },

    async listRules(event) {
      refuseUntrusted(dependencies, event);
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      const [rules, context] = await Promise.all([
        listRules().catch(() => null),
        gate.readContext(null).catch(() => null),
      ]);
      if (rules === null || context === null) return { kind: 'unavailable' };
      return {
        kind: 'ok',
        uploadRules: rules.uploadRules
          .filter((rule) => sameBotRuleScope(rule.scope, context))
          .map((rule) => ({
            ruleId: rule.ruleId,
            botId: rule.botId,
            origin: rule.origin,
            path: rule.path ?? null,
            scope: rule.scope,
            createdAt: rule.createdAt,
          })),
        exceptions: rules.exceptions
          .filter((exception) => sameBotRuleScope(exception.scope, context))
          .map((exception) => ({
            botId: exception.botId,
            actionKey: exception.actionKey,
            actionClass: exception.actionClass,
            scope: exception.scope,
            createdAt: exception.createdAt,
          })),
      };
    },

    async removeRule(event, request) {
      refuseUntrusted(dependencies, event);
      const parsed = RuleRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot rule.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      const context = await gate.readContext(null).catch(() => null);
      if (context === null) return { kind: 'unavailable' };
      const target = parsed.data;
      if (
        target.kind === 'mode-exception' &&
        !sameBotRuleScope(target.scope, context)
      )
        return { kind: 'not_found' };
      try {
        return {
          kind: (
            await removeRule({
              rule:
                target.kind === 'upload'
                  ? { ...target, scope: ruleScopeOf(context) }
                  : target,
            })
          ).kind,
        };
      } catch {
        return { kind: 'outcome_unknown' };
      }
    },
  };
}

let stopChangeForwarding: (() => void) | null = null;
let stopRuleChangeForwarding: (() => void) | null = null;

export function registerBotApprovalHandlers(
  dependencies: BotApprovalHandlerDependencies,
): void {
  const handlers = createBotApprovalHandlers(dependencies);
  stopChangeForwarding?.();
  stopChangeForwarding = onBotApprovalsChanged((chat) => {
    if (!dependencies.isEnabled()) return;
    sendToAllWindows(IPC_CHANNELS.botApprovalsChanged, chat);
    if (!isWorkflowBrowserRunChatId(chat.chatId)) return;
    sendToAllWindows(
      IPC_CHANNELS.botApprovalsChanged,
      workflowBrowserBoardChat(chat.projectId),
    );
    void import('../pipelines/browser-step-restart')
      .then((restart) => restart.continueAnsweredBrowserStep(chat))
      .catch((error: unknown) =>
        reportMainAppError(error, { source: 'workflow_browser_step_restart' }),
      );
  });
  registerIpcHandler<[unknown], BotApprovalsListResponse>(
    IPC_CHANNELS.botApprovalsList,
    (event, request) => handlers.list(event, request),
  );
  registerIpcHandler<[unknown], BotApprovalsAnswerResponse>(
    IPC_CHANNELS.botApprovalsAnswer,
    (event, request) => handlers.answer(event, request),
  );
  stopRuleChangeForwarding?.();
  stopRuleChangeForwarding = onBotSavedRulesChanged(() => {
    if (dependencies.isEnabled())
      sendToAllWindows(IPC_CHANNELS.botRulesChanged);
  });
  registerIpcHandler<[], BotRulesListResponse>(
    IPC_CHANNELS.botRulesList,
    (event) => handlers.listRules(event),
  );
  registerIpcHandler<[unknown], BotRuleRemoveResponse>(
    IPC_CHANNELS.botRulesRemove,
    (event, request) => handlers.removeRule(event, request),
  );
}
