import { createHash } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  type InputLedger,
  type InputRow,
  isInputLedger,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  type CoreChatInputDeliveryTerminalParams as TerminalParams,
  type CoreChatInputDeliveryTerminalResult as TerminalResult,
  type CoreChatInputDeliveryObserveParams as Params,
  type CoreChatInputDeliveryObserveResult as Result,
  CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REVISION,
  CORE_CHAT_TERMINAL_REVIEW_REVISION,
} from '@canopy/protocol/canopy-core';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { parseChatAgentSentInfo } from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  ChatTurnLaunchAttemptsView,
  chatTurnPromptAcceptedKey,
  type PersistedChatTab,
  DAEMON_CHAT_AGENT_SEND_GRANT,
  isChatTurnAgentSend,
} from './chat-host-ports';
import {
  commitTerminalPlanInput,
  createTerminalPlanLeases,
  sweepTerminalPlans,
  TERMINAL_PLAN_SWEEP_INPUT_ID,
  terminalInputKind,
  terminalPlanLeaseEnded,
  type DaemonTerminalPlanPort,
  type TerminalPlanLeases,
  type TerminalPlanOptions,
} from './chat-host-terminal-plan';
import { assertScopeServed } from './chat-host-lifecycle';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { stableStringify } from '@canopy/protocol/plans';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import { commitInputDelivery } from './chat-input-delivery-commit';
import type {
  HeldMainHostedTurn,
  MainHostedTurnKey,
} from './chat-turn-main-hosted';

export const DAEMON_CHAT_INPUT_DELIVERY_OPERATIONS = [
  'core.chat.inputDelivery.observe',
  'core.chat.inputDelivery.terminal',
] as const;
const INPUT_DELIVERY_TERMINAL = 'core.chat.inputDelivery.terminal';

export interface DeliveryRun {
  readonly messageId: string;
  readonly writerRun: Pick<HeldMainHostedTurn['writerRun'], 'ordered'>;
}

export interface InputDeliveryOptions {
  readonly held: (
    key: MainHostedTurnKey,
    lease: string,
  ) => DeliveryRun | undefined;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly now?: () => number;
  readonly countUnheld?: () => void;
}

function notHeld(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.ingest.turnNotHeld',
    message: 'The desktop no longer holds this turn.',
    retry: { kind: 'never' },
  });
}

export function createInputDeliveryObserver(
  options: InputDeliveryOptions,
): (params: Params, context: CanopyHandlerContext) => Promise<Result> {
  const windows = new WeakMap<
    DeliveryRun,
    Map<string, { signature: string; result: Result }>
  >();
  return async (params, context) => {
    if (!context.caller.grants.includes(CORE_CHAT_INGEST_GRANT))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'A desktop chat grant is required.',
        retry: { kind: 'never' },
      });
    const lease = context.lease?.leaseId;
    const run =
      lease &&
      context.caller.interfaceKind === 'desktop' &&
      options.held(params, lease);
    if (!run) {
      options.countUnheld?.();
      throw notHeld();
    }
    const key = params.mutationId;
    if (
      params._meta.idempotencyKey !== key ||
      (context.metadata.idempotencyKey !== undefined &&
        context.metadata.idempotencyKey !== key)
    )
      throw canopyInvalidArgumentError(
        'The delivery key must match the mutation id.',
      );
    context.markDispatched?.();
    return run.writerRun.ordered(async () => {
      const replay =
        windows.get(run) ??
        new Map<string, { signature: string; result: Result }>();
      const signature = stableStringify(params.event);
      const prior = replay.get(key);
      if (prior) {
        if (prior.signature !== signature)
          throw canopyInvalidArgumentError(
            'The delivery key already identifies another event.',
          );
        return prior.result;
      }
      const result = await commitInputDelivery(options, run, params);
      replay.set(key, { signature, result });
      windows.set(run, replay);
      const oldest = replay.keys().next().value;
      if (replay.size > 256 && oldest !== undefined) replay.delete(oldest);
      return result;
    });
  };
}

export interface TerminalOptions extends InputDeliveryOptions {
  readonly dataRoot: string;
  readonly requireWriter: () => void;
  readonly hasForeground: (
    params: Pick<TerminalParams, 'scope' | 'chatId'>,
  ) => boolean;
  readonly terminalPlans?: DaemonTerminalPlanPort;
  readonly planLeases?: TerminalPlanLeases;
}

function planUnserved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This core does not take a plan approval for a terminal chat.',
    details: { reason: 'unserved', unsupported: ['plan'] },
    retry: { kind: 'never' },
  });
}

function planOptions(options: TerminalOptions): TerminalPlanOptions {
  return {
    getRepository: options.getRepository,
    port: options.terminalPlans,
    leases: options.planLeases ?? createTerminalPlanLeases(),
    hasForeground: options.hasForeground,
    ...(options.now && { now: options.now }),
  };
}

export function inputDeliveryLeaseEnded(
  options: TerminalOptions,
  leaseId: string,
): Promise<void> {
  return options.planLeases
    ? terminalPlanLeaseEnded(planOptions(options), leaseId)
    : Promise.resolve();
}

const SUPERSEDED = 'Superseded by native delivery';

function digest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function terminalKey(chatId: string, key: string): string {
  return 'terminal:' + digest([chatId, key]);
}

function denied(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'A trusted desktop chat session is required.',
    retry: { kind: 'never' },
  });
}

function retainedRow(
  params: TerminalParams,
  ledger: InputLedger,
  previous: InputRow | undefined,
  tab: PersistedChatTab,
  now: number,
): InputRow | undefined {
  const { input, scope, chatId, inputId } = params;
  if (input.action !== 'retain') return;
  const { text, agentSend, nativeAutomationRunInputId } = input;
  if (
    (!agentSend && !nativeAutomationRunInputId) ||
    (nativeAutomationRunInputId !== undefined &&
      nativeAutomationRunInputId !== inputId)
  )
    throw canopyInvalidArgumentError(
      'The retained input must match its trusted origin.',
    );
  const agentSent = agentSend && parseChatAgentSentInfo(agentSend.agentSent);
  if (
    agentSend &&
    (!agentSent ||
      !isChatTurnAgentSend(
        {
          provenance: agentSend.provenance,
          hiddenContext: agentSend.hiddenContext,
        },
        inputId,
      ) ||
      stableStringify(agentSent.sender) !==
        stableStringify(agentSend.provenance.sender))
  )
    throw canopyInvalidArgumentError(
      'The retained input has invalid sender evidence.',
    );
  if (previous) {
    const payload = previous.payload;
    if (
      payload.text !== text ||
      payload.nativeAutomationRunInputId !== nativeAutomationRunInputId ||
      stableStringify([
        payload.agentSent,
        payload.agentSenderProvenance,
        payload.hiddenContext,
      ]) !==
        stableStringify([
          agentSent,
          agentSend?.provenance,
          agentSend?.hiddenContext,
        ])
    )
      throw canopyInvalidArgumentError(
        'The input id already identifies a different request.',
      );
    if (
      previous.state !== 'queued' ||
      !payload.agentSent ||
      previous.attempts.some(
        (a) =>
          a.generation === 'managed-terminal' || a.pickedUpAt !== undefined,
      )
    )
      return;
  }
  if (ledger.rows.some((row) => row.attempts.some((a) => a.id === inputId)))
    return;
  const row = {
    id: inputId,
    revision: (previous?.revision ?? 0) + 1,
    createdAt: previous?.createdAt ?? now,
    state: 'sending',
    text,
    settingsKey: previous?.settingsKey ?? '',
    payload: previous?.payload ?? {
      ...scope,
      chatId,
      userMessageId: inputId,
      text,
      ...(nativeAutomationRunInputId && { nativeAutomationRunInputId }),
      ...(agentSend && {
        agentSent,
        agentSenderProvenance: agentSend.provenance,
        hiddenContext: agentSend.hiddenContext,
      }),
      pendingSystemInstructions: tab.pendingSystemInstructions,
    },
    currentAttemptId: inputId,
    attempts: [
      ...(previous?.attempts ?? []),
      {
        id: inputId,
        provider: 'claude',
        generation: 'managed-terminal',
        createdAt: now,
      },
    ],
  };
  const candidate: unknown = { version: 1, epoch: ledger.epoch, rows: [row] };
  if (!isInputLedger(candidate))
    throw canopyInvalidArgumentError('Invalid terminal input.');
  return candidate.rows[0];
}

function claimProof(
  row: InputRow,
  epoch: number,
  state: 'sending' | 'pending',
): string {
  return digest(['terminal-claim', row, epoch, state]);
}

function changeRetainedRow(
  row: InputRow,
  params: TerminalParams,
  epoch: number,
  now: number,
  receipt: { entityId?: string },
  proof: string | undefined,
): InputRow | undefined {
  const { input, inputId, chatId } = params;
  const { payload } = row;
  const attempt = row.attempts.find(
    (a) => a.id === row.currentAttemptId && a.generation === 'managed-terminal',
  );
  if (
    !attempt ||
    payload.chatId !== chatId ||
    payload.userMessageId !== inputId ||
    (payload.nativeAutomationRunInputId !== inputId &&
      !(
        payload.agentSent &&
        payload.agentSenderProvenance?.acceptedInputId === inputId &&
        payload.hiddenContext?.kind === 'agent-sender-context'
      )) ||
    row.attempts.some((a) => a.pickedUpAt !== undefined) ||
    attempt.completedAt !== undefined ||
    attempt.uncertainAt !== undefined
  )
    return;
  const superseded = row.state === 'cancelled' && row.reason === SUPERSEDED;
  if (input.action === 'restore') {
    if (!superseded || !proof) return;
    const state = (['sending', 'pending'] as const).find(
      (s) => proof === claimProof(row, epoch, s),
    );
    if (!state) return;
    const restored = { ...attempt };
    delete restored.withdrawnAt;
    delete restored.turnOutcome;
    delete restored.turnSettledAt;
    const next = {
      ...row,
      state,
      revision: row.revision + 1,
      attempts: row.attempts.map((a) => (a === attempt ? restored : a)),
    };
    delete next.reason;
    return next;
  }
  if (input.action !== 'claim' && input.action !== 'cancel') return;
  if (input.action === 'cancel' && input.attemptId !== attempt.id) return;
  if (
    !superseded &&
    (attempt.withdrawnAt !== undefined ||
      attempt.turnSettledAt !== undefined ||
      attempt.turnOutcome !== undefined ||
      (row.state !== 'sending' && row.state !== 'pending'))
  )
    return;
  const next: InputRow = {
    ...row,
    revision: row.revision + 1,
    state: 'cancelled',
    reason: input.action === 'claim' ? SUPERSEDED : 'Cancelled before delivery',
    attempts: row.attempts.map((a) =>
      a === attempt
        ? {
            ...a,
            withdrawnAt: a.withdrawnAt ?? now,
            turnOutcome: 'cancelled',
            turnSettledAt: now,
          }
        : a,
    ),
  };
  if (input.action === 'claim') {
    if (
      row.reason !== undefined ||
      (row.state !== 'sending' && row.state !== 'pending')
    )
      return;
    receipt.entityId = claimProof(next, epoch, row.state);
  }
  return next;
}

async function commitTerminal(
  options: TerminalOptions,
  params: TerminalParams,
): Promise<TerminalResult> {
  const { scope, chatId, inputId, input, mutationId, turnRunId } = params;
  if (!turnRunId && options.hasForeground(params)) throw notHeld();
  const repo = options.getRepository();
  if (!repo)
    throw daemonChatExecutionUncomposed('The chat host is not composed.');
  const commandId = terminalKey(chatId, mutationId);
  const fingerprint = digest([
    INPUT_DELIVERY_TERMINAL,
    scope,
    chatId,
    inputId,
    turnRunId,
    input,
  ]);
  const receipt: {
    commandId: string;
    outcome: 'applied';
    entityId?: string;
    queueRequestFingerprint: string;
  } = {
    commandId,
    outcome: 'applied',
    queueRequestFingerprint: fingerprint,
  };
  const proof =
    input.action === 'restore'
      ? (
          await repo.getReceipt(
            scope,
            terminalKey(chatId, input.claimMutationId),
          )
        )?.entityId
      : undefined;
  const known = new ChatTurnLaunchAttemptsView(
    await repo.getTurnLaunchAttempts(scope),
    0,
  ).forMessage(chatId, inputId);
  const hosted =
    known?.claim?.host === 'electron_main' ? known.claim.turnRunId : undefined;
  const accepted =
    hosted === undefined
      ? (input.action === 'restore' || input.action === 'claim') &&
        (await repo.hasMutation(scope, chatId + ':' + inputId + ':accepted'))
      : (turnRunId !== hosted && known?.state === 'accepted') ||
        (await repo.hasMutation(scope, chatTurnPromptAcceptedKey(hosted)));
  const result = await repo.transactWith(
    scope,
    (current, _, transaction) => {
      const attempts = transaction.turnLaunchAttempts;
      if (
        !turnRunId &&
        (options.hasForeground(params) ||
          attempts
            ?.toLedger()
            .records.some((r) => r.chatId === chatId && r.state === 'accepted'))
      )
        throw notHeld();
      const tab = current.tabsFile.tabs.find(
        (t) => t.id === chatId && t.kind !== 'file',
      );
      if (!tab)
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.chat.ingest.chatNotFound',
          message: 'The chat was not found in this scope.',
          retry: { kind: 'never' },
        });
      if (tab.readOnly)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.chat.scopeReadOnly',
          message: 'The chat is read-only.',
          retry: { kind: 'never' },
        });
      const ledger = tab.inputDelivery ?? {
        version: 1 as const,
        epoch: 0,
        rows: [],
      };
      if (!isInputLedger(ledger))
        throw canopyInvalidArgumentError('Unsupported terminal input history.');
      const row = ledger.rows.find((r) => r.id === inputId);
      const runtime = current.runtimeByChatId[chatId];
      const launch = attempts?.forMessage(chatId, inputId);
      const admitted =
        accepted ||
        (hosted === undefined
          ? launch?.state === 'accepted' ||
            launch?.state === 'ended' ||
            runtime?.activeTurn?.userMessageId === inputId
          : launch?.claim?.turnRunId !== hosted ||
            launch.state !== known?.state);
      if (
        (input.action === 'claim' ||
          input.action === 'restore' ||
          row?.reason === SUPERSEDED) &&
        admitted
      )
        return [];
      if (
        input.action === 'restore' &&
        runtime?.queuedMessages?.some(
          (m) => m.request.userMessageId === inputId,
        )
      )
        return [];
      const now = (options.now ?? Date.now)();
      const next =
        input.action === 'retain'
          ? retainedRow(params, ledger, row, tab, now)
          : row &&
            changeRetainedRow(row, params, ledger.epoch, now, receipt, proof);
      if (!next) return [];
      const rows = row
        ? ledger.rows.map((r) => (r === row ? next : r))
        : [...ledger.rows, next];
      return [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: { inputDelivery: { ...ledger, rows } },
        },
      ];
    },
    {
      source: 'provider',
      chatIds: [chatId],
      mutationId: commandId,
      commandResult: receipt,
    },
  );
  if (result.applied) return { outcome: 'applied' };
  const prior = await repo.getReceipt(scope, commandId);
  if (!prior) return { outcome: 'not-applied' };
  if (prior.queueRequestFingerprint !== fingerprint)
    throw canopyInvalidArgumentError(
      'The terminal key already identifies another request.',
    );
  return { outcome: 'applied' };
}

async function commitTerminalOrPlan(
  options: TerminalOptions,
  params: TerminalParams,
  caller: { readonly leaseId: string; readonly proven: boolean },
): Promise<TerminalResult> {
  const { scope, chatId, inputId, input, turnRunId } = params;
  try {
    await assertDerivedChatStorageConfined(options.dataRoot, {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
  } catch (error) {
    translateChatReadError(error, 'list');
  }
  const sweep =
    inputId === TERMINAL_PLAN_SWEEP_INPUT_ID &&
    params.mainProcessId !== undefined &&
    options.terminalPlans !== undefined &&
    (input.action === 'claim' ||
      (input.action === 'cancel' && input.attemptId === inputId));
  const kind = sweep
    ? 'none'
    : input.action === 'retain'
      ? input.plan !== undefined
        ? 'plan'
        : 'other'
      : turnRunId === undefined && options.getRepository() !== undefined
        ? await terminalInputKind(options, scope, chatId, inputId)
        : 'other';
  if (kind !== 'plan' && !sweep) return commitTerminal(options, params);
  if (!options.terminalPlans) throw planUnserved();
  if (!caller.proven) throw denied();
  if (sweep && params.mainProcessId !== undefined)
    return sweepTerminalPlans(
      planOptions(options),
      scope,
      params.mainProcessId,
    );
  return commitTerminalPlanInput(planOptions(options), params, caller.leaseId);
}

function createTerminalInputHandler(options: TerminalOptions) {
  return async (
    params: TerminalParams,
    context: CanopyHandlerContext,
  ): Promise<TerminalResult> => {
    const { scope, chatId, inputId, turnRunId, input, mutationId } = params;
    const lease = context.lease?.leaseId;
    if (
      !lease ||
      context.caller.interfaceKind !== 'desktop' ||
      !context.caller.grants.includes(CORE_CHAT_INGEST_GRANT) ||
      (input.action === 'retain' &&
        input.agentSend &&
        !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT))
    )
      throw denied();
    if (
      params._meta.idempotencyKey !== mutationId ||
      (context.metadata.idempotencyKey !== undefined &&
        context.metadata.idempotencyKey !== mutationId)
    )
      throw canopyInvalidArgumentError(
        'The terminal key must match the mutation id.',
      );
    options.requireWriter();
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
    if (!isValidId(chatId) || !isValidId(inputId))
      throw canopyInvalidArgumentError('Invalid terminal input identifier.');
    const run = turnRunId
      ? options.held({ scope, chatId, turnRunId }, lease)
      : undefined;
    if (turnRunId && !run) throw notHeld();
    context.markDispatched?.();
    const work = (): Promise<TerminalResult> =>
      commitTerminalOrPlan(options, params, {
        leaseId: lease,
        proven: context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT),
      });
    return run ? run.writerRun.ordered(work) : work();
  };
}

export function createInputDeliveryModule(
  options: TerminalOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.daemon.chat-input-delivery',
    plane: 'core',
    definitions: {
      queries: {},
      streams: {},
      instructions: {
        'core.chat.inputDelivery.terminal':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.inputDelivery.terminal'
          ],
        'core.chat.inputDelivery.observe':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.inputDelivery.observe'
          ],
      },
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.chat.inputDelivery.terminal': createTerminalInputHandler(options),
        'core.chat.inputDelivery.observe': createInputDeliveryObserver(options),
      },
    },
    ...(options.terminalPlans && {
      schemaRevisions: {
        [INPUT_DELIVERY_TERMINAL]: options.terminalPlans.approveReview
          ? CORE_CHAT_TERMINAL_REVIEW_REVISION
          : CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REVISION,
      },
    }),
  });
}
