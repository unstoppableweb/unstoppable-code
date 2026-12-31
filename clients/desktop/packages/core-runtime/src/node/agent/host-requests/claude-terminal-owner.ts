import type {
  CoreTerminalClaudePromptOrigin,
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type { CanopyJsonValue } from '@canopy/protocol/canopy-core';

import type { AgentHostRequestBroker } from './broker';

export const CLAUDE_TERMINAL_BOT_MODE_UNAVAILABLE =
  "The Bot's mode check didn't answer, so this tool call is denied.";

export const CLAUDE_TERMINAL_CREDENTIALS_DEADLINE_MS = 10_000;
export const CLAUDE_TERMINAL_CARD_DEADLINE_MS = 590_000;
export const CLAUDE_TERMINAL_ADVISORY_DEADLINE_MS = 2_000;
export const CLAUDE_TERMINAL_OBSERVED_DEADLINE_MS = 30_000;

export interface ClaudeTerminalOwnerScope {
  readonly sessionKey: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ClaudeTerminalObservedHook extends ClaudeTerminalOwnerScope {
  readonly hookEventName: Extract<
    WorkerAgentHostActionRequest,
    { kind: 'claudeTerminal.hook.observed' }
  >['hookEventName'];
  readonly hookPayload: CanopyJsonValue;
  readonly origin?: CoreTerminalClaudePromptOrigin;
  readonly receivedAt: number;
}

type CardRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'claudeTerminal.approval.card' }
>;
export type ClaudeTerminalCardPresentation = CardRequest['presentation'];
export type ClaudeTerminalRuleTarget = NonNullable<
  CardRequest['suggestedTarget']
>;
export type ClaudeTerminalCardDecision = NonNullable<
  Extract<
    WorkerAgentHostResult,
    { status: 'claudeTerminal.approval.answer' }
  >['decision']
>;

export interface ClaudeTerminalOwnerPort {
  answers(): boolean;
  credentials(
    scope: ClaudeTerminalOwnerScope & { readonly launchId: string },
    signal: AbortSignal,
  ): Promise<string | null>;
  approvalCard(
    sessionKey: string,
    card: {
      readonly presentation: ClaudeTerminalCardPresentation;
      readonly suggestedTarget?: ClaudeTerminalRuleTarget;
    },
    signal: AbortSignal,
  ): Promise<ClaudeTerminalCardDecision | null>;
  codeGraphContext(
    scope: ClaudeTerminalOwnerScope & {
      readonly hookEventName: 'PreToolUse' | 'SubagentStart';
      readonly toolName?: string;
      readonly toolInput?: CanopyJsonValue;
    },
    signal: AbortSignal,
  ): Promise<{
    context: string | null;
    orientationCurrent: boolean;
  } | null>;
  promptFacts(
    scope: ClaudeTerminalOwnerScope,
    signal: AbortSignal,
  ): Promise<{ ledgerHint: string | null; botModesGovern: boolean }>;
  botModeCheck(
    scope: ClaudeTerminalOwnerScope & {
      readonly toolName: string;
      readonly toolInput: CanopyJsonValue;
      readonly toolUseId?: string;
    },
    signal: AbortSignal,
  ): Promise<string | null>;
  observed(
    hook: ClaudeTerminalObservedHook,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export function createClaudeTerminalOwnerPort(
  broker: Pick<
    AgentHostRequestBroker,
    'raise' | 'ownerAnswersClaudeTerminals' | 'canAwaitDesktopOwner'
  >,
): ClaudeTerminalOwnerPort {
  async function raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
    deadlineMs: number,
  ): Promise<WorkerAgentHostResult | null> {
    const held =
      request.kind === 'claudeTerminal.approval.card' &&
      broker.canAwaitDesktopOwner();
    if (signal.aborted || (!held && !broker.ownerAnswersClaudeTerminals()))
      return null;
    try {
      return await broker.raise(request, signal, {
        deadlineMs,
        ...((request.kind === 'claudeTerminal.approval.card' ||
          request.kind === 'claudeTerminal.botMode.check') && {
          outlastsBroker: true,
        }),
        ...(held && { holdWithoutOwner: true }),
      });
    } catch {
      return null;
    }
  }

  return {
    answers: () => broker.ownerAnswersClaudeTerminals(),
    async credentials(scope, signal) {
      const result = await raise(
        {
          kind: 'claudeTerminal.launch.credentials',
          sessionKey: scope.sessionKey,
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          launchId: scope.launchId,
        },
        signal,
        CLAUDE_TERMINAL_CREDENTIALS_DEADLINE_MS,
      );
      return result?.status === 'claudeTerminal.launch.credentials'
        ? result.token
        : null;
    },
    async approvalCard(sessionKey, card, signal) {
      const result = await raise(
        {
          kind: 'claudeTerminal.approval.card',
          sessionKey,
          presentation: card.presentation,
          ...(card.suggestedTarget !== undefined && {
            suggestedTarget: card.suggestedTarget,
          }),
        },
        signal,
        CLAUDE_TERMINAL_CARD_DEADLINE_MS,
      );
      return result?.status === 'claudeTerminal.approval.answer'
        ? result.decision
        : null;
    },
    async codeGraphContext(scope, signal) {
      const result = await raise(
        {
          kind: 'claudeTerminal.codeGraph.context',
          sessionKey: scope.sessionKey,
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          hookEventName: scope.hookEventName,
          ...(scope.toolName !== undefined && { toolName: scope.toolName }),
          ...(scope.toolInput !== undefined && { toolInput: scope.toolInput }),
        },
        signal,
        CLAUDE_TERMINAL_ADVISORY_DEADLINE_MS,
      );
      return result?.status === 'claudeTerminal.codeGraph.facts'
        ? {
            context: result.context,
            orientationCurrent: result.orientationCurrent,
          }
        : null;
    },
    async promptFacts(scope, signal) {
      const result = await raise(
        {
          kind: 'claudeTerminal.prompt.facts',
          sessionKey: scope.sessionKey,
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
        signal,
        CLAUDE_TERMINAL_ADVISORY_DEADLINE_MS,
      );
      return result?.status === 'claudeTerminal.prompt.facts'
        ? {
            ledgerHint: result.ledgerHint,
            botModesGovern: result.botModesGovern,
          }
        : { ledgerHint: null, botModesGovern: true };
    },
    async botModeCheck(scope, signal) {
      const result = await raise(
        {
          kind: 'claudeTerminal.botMode.check',
          sessionKey: scope.sessionKey,
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          toolName: scope.toolName,
          toolInput: scope.toolInput,
          ...(scope.toolUseId !== undefined && { toolUseId: scope.toolUseId }),
        },
        signal,
        CLAUDE_TERMINAL_CARD_DEADLINE_MS,
      );
      return result?.status === 'claudeTerminal.botMode.verdict'
        ? result.refusal
        : CLAUDE_TERMINAL_BOT_MODE_UNAVAILABLE;
    },
    async observed(hook, signal) {
      const result = await raise(
        {
          kind: 'claudeTerminal.hook.observed',
          sessionKey: hook.sessionKey,
          projectId: hook.projectId,
          worktreeId: hook.worktreeId,
          chatId: hook.chatId,
          hookEventName: hook.hookEventName,
          hookPayload: hook.hookPayload,
          ...(hook.origin !== undefined && { origin: hook.origin }),
          receivedAt: hook.receivedAt,
        },
        signal,
        CLAUDE_TERMINAL_OBSERVED_DEADLINE_MS,
      );
      return result?.status === 'claudeTerminal.hook.projected';
    },
  };
}
