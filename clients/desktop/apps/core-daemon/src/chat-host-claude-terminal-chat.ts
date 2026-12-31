import {
  CanopyOperationError,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  observeTerminalInputDelivery,
  retainedTerminalInput,
} from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import {
  isInputLedger,
  type InputRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { recordUnacceptedTurnEnd } from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import {
  CoreChatMessageSendAgentSendSchema,
  type CoreTerminalClaudeChatInput,
  type CoreTerminalClaudeInputOutcome,
  type CoreTerminalClaudeInputStatus,
  type CoreTerminalClaudeLaunchSettleOutcome,
  type CoreTerminalClaudeLaunchSettleResult,
  type CoreTerminalClaudeOpenTurn,
  type CoreTerminalClaudeRuntimeState,
} from '@canopy/protocol/canopy-core';

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Tab = State['tabsFile']['tabs'][number];
type Mutation = Awaited<
  ReturnType<Parameters<ChatStateV2Repository['transactWith']>[1]>
>[number];
type Scope = { readonly projectId: string; readonly worktreeId: string };

function refusal(
  kind: 'permission_denied' | 'failed_precondition',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({ kind, message, retry: { kind: 'never' } });
}

export function assertClaudeTerminalDesktopPeer(
  context: Pick<CanopyHandlerContext, 'caller'>,
): void {
  if (
    context.caller.interfaceKind !== 'desktop' ||
    !isDesktopPeerCaller(context.caller)
  )
    throw refusal(
      'permission_denied',
      'Only this computer can use a Claude Code terminal chat.',
    );
}

const findTab = (state: State, chatId: string): Tab | undefined =>
  state.tabsFile.tabs.find((tab) => tab.id === chatId);

const findRow = (tab: Tab, inputId: string): InputRow | undefined =>
  isInputLedger(tab.inputDelivery)
    ? tab.inputDelivery.rows.find((row) => row.id === inputId)
    : undefined;

function isWithdrawn(tab: Tab, row: InputRow | undefined): boolean {
  if (!row) return false;
  const { payload } = row;
  const stored =
    payload.nativeAutomationRunInputId === row.id ||
    (payload.agentSent !== undefined &&
      payload.agentSenderProvenance?.acceptedInputId === row.id &&
      payload.hiddenContext?.kind === 'agent-sender-context');
  return (
    stored &&
    payload.userMessageId === row.id &&
    payload.chatId === tab.id &&
    row.attempts.some(
      (attempt) =>
        attempt.generation === 'managed-terminal' &&
        attempt.withdrawnAt !== undefined,
    )
  );
}

function projectRetained(
  row: InputRow,
  request: InputRow['payload'],
): NonNullable<CoreTerminalClaudeChatInput['retained']> {
  const attempt = row.attempts.find(({ id }) => id === row.currentAttemptId);
  if (!attempt)
    throw refusal('failed_precondition', 'This message has no open attempt.');
  const nativeAutomation = request.nativeAutomationRunInputId === row.id;
  let agentSend: NonNullable<
    CoreTerminalClaudeChatInput['retained']
  >['agentSend'];
  if (
    request.agentSent !== undefined ||
    request.agentSenderProvenance !== undefined ||
    request.agentSendSetup !== undefined
  ) {
    const parsed = CoreChatMessageSendAgentSendSchema.safeParse({
      version: 1,
      agentSent: request.agentSent,
      provenance: request.agentSenderProvenance,
      hiddenContext: request.hiddenContext,
      ...(request.agentSendSetup && { setup: request.agentSendSetup }),
    });
    if (!parsed.success)
      throw refusal(
        'failed_precondition',
        'The sender of this message cannot be checked.',
      );
    agentSend = parsed.data;
  }
  return {
    revision: row.revision,
    attempt: { id: attempt.id, provider: attempt.provider },
    nativeAutomation,
    ...(nativeAutomation &&
      request.nativeAutomationScheduleId !== undefined && {
        scheduleId: request.nativeAutomationScheduleId,
      }),
    pickedUp: attempt.pickedUpAt !== undefined,
    remoteInput: request.remoteInput === true,
    turnSource: request.turnSource ?? 'agent',
    ...(agentSend && { agentSend }),
  };
}

type Root = Tab['messages'][number];

function projectInput(
  tab: Tab,
  inputId: string,
  roots: readonly Root[],
): CoreTerminalClaudeChatInput {
  const row = findRow(tab, inputId);
  const withdrawn = isWithdrawn(tab, row);
  const request = withdrawn ? undefined : retainedTerminalInput(tab, inputId);
  const attempt = row?.attempts.find(({ id }) => id === row.currentAttemptId);
  const sourceInputId =
    roots.find((root) => root.id === inputId)?.id ??
    attempt?.rootUserMessageId ??
    row?.payload.userMessageId ??
    inputId;
  const sourceAcceptedAt =
    roots.find((root) => root.id === sourceInputId)?.timestamp ??
    row?.createdAt;
  const watcherDeliveryId = row?.payload.watcherDeliveryId;
  return {
    status: withdrawn ? 'withdrawn' : request ? 'retained' : 'unretained',
    ...(row && request && { retained: projectRetained(row, request) }),
    ...(watcherDeliveryId && { watcherDeliveryId }),
    sourceInputId,
    ...(sourceAcceptedAt !== undefined && { sourceAcceptedAt }),
  };
}

function portableState(
  state: NonNullable<Tab['claudeTerminal']>,
): CoreTerminalClaudeRuntimeState {
  const { turnState, lastError, ...rest } = state;
  return {
    turnState,
    ...(rest.terminalId !== undefined && { terminalId: rest.terminalId }),
    ...(rest.sessionKey !== undefined && { sessionKey: rest.sessionKey }),
    ...(rest.sdkSessionId !== undefined && { sdkSessionId: rest.sdkSessionId }),
    ...(rest.readyForInput !== undefined && {
      readyForInput: rest.readyForInput,
    }),
    ...(rest.firstOutputAt !== undefined && {
      firstOutputAt: rest.firstOutputAt,
    }),
    ...(rest.startedAt !== undefined && { startedAt: rest.startedAt }),
    ...(rest.lastHookAt !== undefined && { lastHookAt: rest.lastHookAt }),
    ...(rest.lastSyncAt !== undefined && { lastSyncAt: rest.lastSyncAt }),
    ...(lastError !== undefined && { lastError: lastError.slice(0, 4_096) }),
  };
}

type ChatOutcome = Extract<
  CoreTerminalClaudeLaunchSettleOutcome,
  { kind: 'progress' | 'chatStarted' | 'chat' | 'input' }
>;

export function isClaudeTerminalChatOutcome(
  outcome: CoreTerminalClaudeLaunchSettleOutcome,
): outcome is ChatOutcome {
  return (
    outcome.kind === 'progress' ||
    outcome.kind === 'chatStarted' ||
    outcome.kind === 'chat' ||
    outcome.kind === 'input'
  );
}

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function openTurnOf(
  runtime: State['runtimeByChatId'][string] | undefined,
): CoreTerminalClaudeOpenTurn | undefined {
  if (!runtime || !RUNNING_STATUSES.has(runtime.status)) return undefined;
  const { activeTurn } = runtime;
  if (activeTurn)
    return {
      userMessageId: activeTurn.userMessageId,
      startedAt: activeTurn.startedAt,
    };
  const current = runtime.turn?.current;
  return current?.userMessageId === undefined
    ? undefined
    : { userMessageId: current.userMessageId, startedAt: current.startedAtMs };
}

async function readChat(
  repository: ChatStateV2Repository,
  scope: Scope,
  chatId: string,
  params: Extract<ChatOutcome, { kind: 'chat' }>,
): Promise<CoreTerminalClaudeLaunchSettleResult> {
  const state = await repository.getState(
    scope,
    {
      chatIds: [chatId],
      ...(params.includeRoots && { fullTranscript: true }),
    },
    { initializeIfMissing: false },
  );
  const tab = findTab(state, chatId);
  if (!tab) return { applied: false, superseded: false };
  const roots = params.includeRoots
    ? tab.messages.filter(
        (message) => message.role === 'user' && !message.parentToolUseId,
      )
    : [];
  const last = roots[roots.length - 1];
  const openTurn = openTurnOf(state.runtimeByChatId[chatId]);
  return {
    applied: false,
    superseded: false,
    ...(tab.claudeTerminal && { state: portableState(tab.claudeTerminal) }),
    chat: {
      ...(params.includeHookPrompt &&
        tab.hookTerminalPrompt && {
          hookTerminalPrompt: tab.hookTerminalPrompt,
        }),
      ...(tab.sdkSessionId && { sdkSessionId: tab.sdkSessionId }),
      ...(tab.interfaceMode && { interfaceMode: tab.interfaceMode }),
      chatStartedPending: tab.newChatStartedWatcherPending === true,
      chatStartedFired: tab.newChatStartedWatcherFiredAt !== undefined,
      ...(openTurn && { openTurn }),
      ...(params.inputId !== undefined && {
        input: projectInput(tab, params.inputId, roots),
      }),
      ...(params.includeRoots && {
        roots: {
          count: roots.length,
          ...(last && { lastId: last.id }),
        },
      }),
    },
  };
}

async function settleInput(
  repository: ChatStateV2Repository,
  scope: Scope,
  chatId: string,
  { inputId, step }: CoreTerminalClaudeInputOutcome,
  now: () => number,
): Promise<CoreTerminalClaudeInputStatus> {
  let status: CoreTerminalClaudeInputStatus = 'withdrawn';
  await repository.transactWith(
    scope,
    (current): Mutation[] => {
      status = 'withdrawn';
      const tab = findTab(current, chatId);
      if (!tab) return [];
      const row = findRow(tab, inputId);
      if (isWithdrawn(tab, row)) return [];
      const request = retainedTerminalInput(tab, inputId);
      const retained = row && request ? row : undefined;
      if (step.kind === 'pickedUp') {
        status = 'changed';
        if (request?.nativeAutomationRunInputId !== inputId) return [];
        if (
          step.attemptId !== undefined &&
          step.attemptId !== row?.currentAttemptId
        )
          return [];
        status = 'allowed';
        const { inputDelivery } = observeTerminalInputDelivery(
          tab,
          inputId,
          now(),
        );
        return inputDelivery === tab.inputDelivery
          ? []
          : [
              {
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: { inputDelivery },
              },
            ];
      }
      if (retained?.revision !== step.revision) {
        status = 'changed';
        return [];
      }
      if (step.kind === 'confirm') {
        status = 'allowed';
        return [];
      }
      if (!retained || !isInputLedger(tab.inputDelivery)) return [];
      const at = now();
      const mutations: Mutation[] = [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: {
            inputDelivery: {
              ...tab.inputDelivery,
              rows: tab.inputDelivery.rows.map((candidate) =>
                candidate.id === inputId
                  ? {
                      ...candidate,
                      state: 'cancelled',
                      revision: candidate.revision + 1,
                      reason: step.reason,
                      attempts: candidate.attempts.map((attempt) =>
                        attempt.generation === 'managed-terminal'
                          ? {
                              ...attempt,
                              withdrawnAt: attempt.withdrawnAt ?? at,
                              turnOutcome: 'cancelled',
                              turnSettledAt: at,
                            }
                          : attempt,
                      ),
                    }
                  : candidate,
              ),
            },
          },
        },
      ];
      if (
        tab.turnEnds?.[inputId] === undefined &&
        tab.unacceptedTurnEnds?.[inputId] === undefined
      )
        mutations.push(recordUnacceptedTurnEnd(tab, inputId, 'cancelled', at));
      return mutations;
    },
    { source: 'provider', chatIds: [chatId] },
  );
  return status;
}

const MAX_SEQUENCED_SESSIONS = 512;

export interface ClaudeTerminalChatRecorder {
  record(
    repository: ChatStateV2Repository,
    scope: Scope,
    target: { readonly chatId: string; readonly sessionKey: string },
    outcome: ChatOutcome,
  ): Promise<CoreTerminalClaudeLaunchSettleResult>;
  nextSequence(sessionKey: string): number;
  end(sessionKey: string): void;
}

export function createClaudeTerminalChatRecorder(
  now: () => number,
): ClaudeTerminalChatRecorder {
  const sequences = new Map<string, number>();
  const claimSequence = (sessionKey: string, sequence: number): boolean => {
    if (sequence < (sequences.get(sessionKey) ?? 0)) return false;
    sequences.delete(sessionKey);
    sequences.set(sessionKey, sequence);
    const oldest = sequences.keys().next().value;
    if (sequences.size > MAX_SEQUENCED_SESSIONS && oldest !== undefined)
      sequences.delete(oldest);
    return true;
  };
  const record: ClaudeTerminalChatRecorder['record'] = async (
    repository,
    scope,
    { chatId, sessionKey },
    outcome,
  ) => {
    if (outcome.kind === 'chat')
      return readChat(repository, scope, chatId, outcome);
    if (outcome.kind === 'input')
      return {
        applied: true,
        superseded: false,
        input: await settleInput(repository, scope, chatId, outcome, now),
      };
    let result: CoreTerminalClaudeLaunchSettleResult = {
      applied: false,
      superseded: true,
    };
    await repository.transactWith(
      scope,
      (current): Mutation[] => {
        result = { applied: false, superseded: true };
        const tab = findTab(current, chatId);
        if (!tab) return [];
        if (outcome.kind === 'chatStarted') {
          result = { applied: false, superseded: false };
          if (tab.newChatStartedWatcherFiredAt !== undefined) return [];
          result = { applied: true, superseded: false };
          return [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: {
                newChatStartedWatcherPending: null,
                newChatStartedWatcherFiredAt: outcome.firedAt,
              },
            },
          ];
        }
        const stored = tab.claudeTerminal;
        if (
          stored?.sessionKey !== sessionKey ||
          !claimSequence(sessionKey, outcome.sequence)
        )
          return [];
        const { sdkSessionId, terminalId } = stored;
        const next = {
          ...outcome.state,
          sessionKey,
          sdkSessionId,
          terminalId: terminalId ?? outcome.state.terminalId,
        };
        result = {
          applied: true,
          superseded: false,
          state: portableState(next),
        };
        return [
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: { claudeTerminal: portableState(next) },
          },
        ];
      },
      { source: 'provider', chatIds: [chatId] },
    );
    return result;
  };
  return {
    record,
    nextSequence: (sessionKey): number => {
      const saved = sequences.get(sessionKey) ?? 0;
      const last = Number.isFinite(saved) ? Math.floor(saved) : 0;
      return Math.max(Date.now(), last) + 0.5;
    },
    end: (sessionKey): void => {
      claimSequence(sessionKey, Infinity);
    },
  };
}
