import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
} from '@canopy/core-runtime';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  isInputLedger,
  type InputLedger,
  type InputRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  type CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REFUSALS,
  type CoreChatInputDeliveryTerminalParams as TerminalParams,
  type CoreChatInputDeliveryTerminalResult as TerminalResult,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import { getModelSource } from './chat-repository-port';

type TransactBuild = Parameters<ChatStateV2Repository['transactWith']>[1];
type ChatState = Parameters<TransactBuild>[0];
type ChatMutation = Awaited<ReturnType<TransactBuild>>[number];
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatRuntime = ChatState['runtimeByChatId'][string];
type PlanPatch = Extract<
  ChatMutation,
  { type: 'tab.metadata_patched' }
>['patch'];
type ChatScope = { readonly projectId: string; readonly worktreeId: string };
type TerminalPlan = NonNullable<InputRow['terminalPlan']>;
type PlanPhase = 'started' | 'completed' | 'failed' | 'cancelled';
type Refusal = (typeof CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REFUSALS)[number];

export interface TerminalReviewedPlan {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly planId: string;
  readonly revisionNumber: number;
}

export interface TerminalPlanImplementation {
  readonly planId: string;
  readonly revisionNumber: number;
  readonly userMessageId: string;
  readonly startedAt: string;
}

export interface DaemonTerminalPlanPort {
  approveReview?(
    plan: TerminalReviewedPlan,
    approvedAt: string,
  ): Promise<boolean>;
  whileApproved<T>(
    plan: TerminalReviewedPlan,
    commit: (source: PersistedTab['trackedPlanSource']) => Promise<T>,
    pending?: boolean,
  ): Promise<
    | { readonly accepted: false }
    | { readonly accepted: true; readonly result: T }
  >;
  implementationBlocked(
    state: Pick<ChatState, 'runtimeByChatId' | 'tabsFile'>,
    tab: PersistedTab,
    implementation: Pick<
      TerminalPlanImplementation,
      'planId' | 'revisionNumber'
    >,
  ): boolean;
  planSendPatches(
    tab: PersistedTab,
    messageId: string,
    implementation: TerminalPlanImplementation,
    source: PersistedTab['trackedPlanSource'],
  ): {
    readonly patch: PlanPatch;
    readonly restore: { readonly tracking?: PlanPatch };
  };
  readonly reasons: {
    readonly savedPlanChanged: string;
    readonly targetBusy: string;
  };
}

export const TERMINAL_PLAN_MAY_HAVE_BEEN_SENT =
  'May have been sent to the terminal. Check the terminal.';
export const TERMINAL_PLAN_NOT_SENT = 'Not sent to the terminal.';
const NOT_TERMINAL_CHAT =
  'This chat no longer runs in a Claude Code terminal. Implement the plan again.';
const ALREADY_ANSWERED = 'This message was already sent.';

export interface TerminalPlanKey {
  readonly scope: ChatScope;
  readonly chatId: string;
  readonly inputId: string;
}

export interface TerminalPlanLeases {
  readonly bootId: string;
  noteRetained(leaseId: string, key: TerminalPlanKey): boolean;
  noteClaimed(leaseId: string, key: TerminalPlanKey): boolean;
  forget(
    leaseId: string,
    key: TerminalPlanKey,
    by: 'retained' | 'claimed',
  ): void;
  hasEnded(leaseId: string): boolean;
  live(retained: TerminalPlan['retained']): boolean;
  ended(leaseId: string): {
    readonly retained: readonly TerminalPlanKey[];
    readonly claimed: readonly TerminalPlanKey[];
  };
}

export function createTerminalPlanLeases(
  bootId: string = randomUUID(),
): TerminalPlanLeases {
  const retained = new Map<string, Map<string, TerminalPlanKey>>();
  const claimed = new Map<string, Map<string, TerminalPlanKey>>();
  const endedLeases = new Set<string>();
  const ENDED_KEPT = 4096;
  const note = (
    map: Map<string, Map<string, TerminalPlanKey>>,
    leaseId: string,
    key: TerminalPlanKey,
  ): boolean => {
    const keys = map.get(leaseId) ?? new Map<string, TerminalPlanKey>();
    const id = stableStringify(key);
    const added = !keys.has(id);
    keys.set(id, key);
    map.set(leaseId, keys);
    return added;
  };
  return {
    bootId,
    noteRetained: (leaseId, key) => note(retained, leaseId, key),
    noteClaimed: (leaseId, key) => note(claimed, leaseId, key),
    forget(leaseId, key, by) {
      const map = by === 'retained' ? retained : claimed;
      const keys = map.get(leaseId);
      keys?.delete(stableStringify(key));
      if (keys?.size === 0) map.delete(leaseId);
    },
    hasEnded: (leaseId) => endedLeases.has(leaseId),
    live: (by) =>
      by.bootId === bootId &&
      retained.has(by.leaseId) &&
      !endedLeases.has(by.leaseId),
    ended(leaseId) {
      const out = {
        retained: [...(retained.get(leaseId)?.values() ?? [])],
        claimed: [...(claimed.get(leaseId)?.values() ?? [])],
      };
      retained.delete(leaseId);
      claimed.delete(leaseId);
      endedLeases.add(leaseId);
      if (endedLeases.size > ENDED_KEPT)
        for (const oldest of endedLeases) {
          endedLeases.delete(oldest);
          break;
        }
      return out;
    },
  };
}

export function planImplementationMutations(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  userMessageId: string,
  phase: PlanPhase,
  at: number,
): { matched: boolean; mutations: ChatMutation[] } {
  const link = tab.trackedPlanImplementation;
  if (!link || link.outcome || link.userMessageId !== userMessageId) {
    return { matched: false, mutations: [] };
  }
  const otherRunning =
    runtime?.activeTurn !== undefined &&
    runtime.activeTurn.userMessageId !== userMessageId &&
    RUNNING_STATUSES.has(runtime.status);
  if (phase === 'started' && otherRunning) {
    return { matched: false, mutations: [] };
  }
  if (
    phase === 'started' &&
    runtime?.status === 'streaming' &&
    runtime.activeTurn?.userMessageId === userMessageId
  ) {
    return { matched: true, mutations: [] };
  }
  const mutations: ChatMutation[] =
    phase === 'started'
      ? []
      : [
          {
            type: 'tab.metadata_patched',
            tabId: tab.id,
            patch: {
              turnEnds: withTurnEnd(
                tab.turnEnds,
                userMessageId,
                phase,
                at,
                tab.lastAcceptedUserMessageId,
              ),
            },
          },
        ];
  if (!otherRunning) {
    mutations.push({
      type: 'runtime.patched',
      chatId: tab.id,
      runtime: {
        ...runtime,
        status: phase === 'started' ? 'streaming' : phase,
        queuedMessageIds: runtime?.queuedMessageIds ?? [],
        activeTurn: {
          userMessageId,
          startedAt: Date.parse(link.startedAt),
        },
        lastActivityAt: at,
      },
    });
  }
  return { matched: true, mutations };
}

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function ledgerOf(tab: PersistedTab): InputLedger {
  const ledger = tab.kind === 'file' ? undefined : tab.inputDelivery;
  return isInputLedger(ledger) ? ledger : { version: 1, epoch: 0, rows: [] };
}

function currentAttempt(
  row: InputRow,
): InputRow['attempts'][number] | undefined {
  return row.attempts.find((attempt) => attempt.id === row.currentAttemptId);
}

export function isTerminalInputOf(
  tab: PersistedTab,
  messageId: string,
): boolean {
  return ledgerOf(tab).rows.some(
    (row) =>
      row.id === messageId &&
      (row.terminalPlan !== undefined ||
        currentAttempt(row)?.generation === 'managed-terminal'),
  );
}

function isOpenPlanRow(row: InputRow): boolean {
  const attempt = currentAttempt(row);
  return (
    row.terminalPlan !== undefined &&
    attempt !== undefined &&
    attempt.turnOutcome === undefined &&
    (row.state === 'sending' ||
      row.state === 'pending' ||
      row.state === 'picked-up')
  );
}

function withRow(ledger: InputLedger, next: InputRow): InputLedger {
  return {
    ...ledger,
    rows: ledger.rows.map((row) => (row.id === next.id ? next : row)),
  };
}

function settledAttempts(
  row: InputRow,
  facts: Partial<InputRow['attempts'][number]>,
): InputRow['attempts'] {
  return row.attempts.map((attempt) =>
    attempt.id === row.currentAttemptId ? { ...attempt, ...facts } : attempt,
  );
}

function cancelledRow(
  tab: PersistedTab,
  ledger: InputLedger,
  row: InputRow,
  at: number,
): PlanPatch {
  const next: InputRow = {
    ...row,
    revision: row.revision + 1,
    state: 'cancelled',
    reason: TERMINAL_PLAN_NOT_SENT,
    attempts: settledAttempts(row, {
      withdrawnAt: at,
      turnOutcome: 'cancelled',
      turnSettledAt: at,
    }),
  };
  const linked = tab.trackedPlanImplementation?.userMessageId === row.id;
  const restore = linked
    ? (row.terminalPlan?.restore as PlanPatch | undefined)
    : undefined;
  return {
    ...restore,
    turnEnds: withTurnEnd(
      tab.turnEnds,
      row.id,
      'failed',
      at,
      tab.lastAcceptedUserMessageId,
    ),
    inputDelivery: withRow(ledger, next),
  };
}

function uncertainRow(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  ledger: InputLedger,
  row: InputRow,
  at: number,
): { ledger: InputLedger; mutations: ChatMutation[] } {
  return {
    ledger: withRow(ledger, {
      ...row,
      revision: row.revision + 1,
      state: 'uncertain',
      reason: TERMINAL_PLAN_MAY_HAVE_BEEN_SENT,
      attempts: settledAttempts(row, {
        uncertainAt: at,
        turnOutcome: 'failed',
        turnSettledAt: at,
      }),
    }),
    mutations: linkedOrUnlinkedEnd(tab, runtime, row.id, at),
  };
}

function linkedOrUnlinkedEnd(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  userMessageId: string,
  at: number,
): ChatMutation[] {
  const linked = planImplementationMutations(
    tab,
    runtime,
    userMessageId,
    'failed',
    at,
  );
  return linked.matched
    ? linked.mutations
    : unlinkedPlanEndMutations(tab, runtime, userMessageId, 'failed', at);
}

export const TERMINAL_PLAN_SWEEP_INPUT_ID = 'main-process-start';

export function isUnclaimedPlanRow(
  tab: PersistedTab,
  userMessageId: string,
): boolean {
  const row = ledgerOf(tab).rows.find(({ id }) => id === userMessageId);
  return row?.terminalPlan !== undefined && !row.terminalPlan.claim;
}

export function runningTerminalPlanId(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
): string | undefined {
  const link = tab.trackedPlanImplementation;
  if (!link || link.outcome) return undefined;
  return runtime?.activeTurn?.userMessageId === link.userMessageId &&
    RUNNING_STATUSES.has(runtime.status)
    ? link.userMessageId
    : undefined;
}

function staleRowMutations(
  state: ChatState,
  mainProcessId: string | undefined,
  leases: TerminalPlanLeases,
  at: number,
): ChatMutation[] {
  const mutations: ChatMutation[] = [];
  for (const original of state.tabsFile.tabs) {
    if (original.kind === 'file') continue;
    const work: { tab: PersistedTab; patch?: PlanPatch } = { tab: original };
    let runtime = state.runtimeByChatId[original.id];
    let runtimeChanged = false;
    const take = (next: PlanPatch): void => {
      work.patch = { ...work.patch, ...next };
      work.tab = withPatch(work.tab, next);
    };
    for (const row of ledgerOf(original).rows) {
      const plan = row.terminalPlan;
      const tab = work.tab;
      const current = ledgerOf(tab).rows.find(({ id }) => id === row.id);
      if (!plan || !current || !isOpenPlanRow(current)) continue;
      if (
        !plan.claim &&
        current.state === 'sending' &&
        !leases.live(plan.retained)
      ) {
        take(cancelledRow(tab, ledgerOf(tab), current, at));
      } else if (
        plan.claim &&
        mainProcessId !== undefined &&
        plan.claim.mainProcessId !== mainProcessId
      ) {
        const uncertain = uncertainRow(
          tab,
          runtime,
          ledgerOf(tab),
          current,
          at,
        );
        take({ inputDelivery: uncertain.ledger });
        for (const mutation of uncertain.mutations)
          if (mutation.type === 'tab.metadata_patched') take(mutation.patch);
          else if (mutation.type === 'runtime.patched') {
            runtime = mutation.runtime;
            runtimeChanged = true;
          }
      }
    }
    if (!work.patch) continue;
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: original.id,
      patch: work.patch,
    });
    if (runtimeChanged && runtime)
      mutations.push({ type: 'runtime.patched', chatId: original.id, runtime });
  }
  return mutations;
}

function withPatch(tab: PersistedTab, patch: PlanPatch): PersistedTab {
  const next: PersistedTab = { ...tab };
  for (const [key, value] of Object.entries(patch))
    if (value === null) Reflect.deleteProperty(next, key);
    else if (value !== undefined) Reflect.set(next, key, value);
  return next;
}

export function terminalPlanSettledLedger(
  tab: PersistedTab,
  userMessageId: string,
  phase: PlanPhase,
  at: number,
): InputLedger | undefined {
  const ledger = ledgerOf(tab);
  const row = ledger.rows.find((candidate) => candidate.id === userMessageId);
  const attempt = row && currentAttempt(row);
  if (
    !row?.terminalPlan ||
    !attempt ||
    !isOpenPlanRow(row) ||
    (phase === 'started' &&
      (!row.terminalPlan.claim || attempt.pickedUpAt !== undefined))
  )
    return undefined;
  const kept: InputRow = { ...row };
  delete kept.reason;
  if (phase === 'started')
    return withRow(ledger, {
      ...kept,
      revision: row.revision + 1,
      state: 'picked-up',
      attempts: settledAttempts(row, { pickedUpAt: at }),
    });
  if (!row.terminalPlan.claim)
    return withRow(ledger, {
      ...kept,
      revision: row.revision + 1,
      state: 'cancelled',
      reason: TERMINAL_PLAN_NOT_SENT,
      attempts: settledAttempts(row, {
        withdrawnAt: at,
        turnOutcome: phase,
        turnSettledAt: at,
      }),
    });
  const ran = attempt.pickedUpAt !== undefined || phase === 'completed';
  return withRow(ledger, {
    ...kept,
    revision: row.revision + 1,
    state: ran ? 'picked-up' : 'uncertain',
    ...(!ran && { reason: TERMINAL_PLAN_MAY_HAVE_BEEN_SENT }),
    attempts: settledAttempts(row, {
      ...(ran && attempt.pickedUpAt === undefined && { pickedUpAt: at }),
      ...(!ran && { uncertainAt: at }),
      turnOutcome: phase,
      turnSettledAt: at,
      ...(phase === 'completed' && { completedAt: at }),
    }),
  });
}

export function unlinkedPlanEndMutations(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  userMessageId: string,
  phase: Exclude<PlanPhase, 'started'>,
  at: number,
): ChatMutation[] {
  const mutations: ChatMutation[] = [];
  if (tab.turnEnds?.[userMessageId] === undefined)
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: {
        turnEnds: withTurnEnd(
          tab.turnEnds,
          userMessageId,
          phase,
          at,
          tab.lastAcceptedUserMessageId,
        ),
      },
    });
  if (
    runtime?.activeTurn?.userMessageId === userMessageId &&
    RUNNING_STATUSES.has(runtime.status)
  )
    mutations.push({
      type: 'runtime.patched',
      chatId: tab.id,
      runtime: { ...runtime, status: phase, lastActivityAt: at },
    });
  return mutations;
}

export function terminalPlanLaunchKind(
  row: InputRow,
): 'ordinary' | 'withdrawn' | 'requires-host' | undefined {
  if (!row.terminalPlan) return undefined;
  if (!isOpenPlanRow(row)) return 'withdrawn';
  if (!row.terminalPlan.claim) return 'requires-host';
  return row.state === 'pending' ? 'ordinary' : 'withdrawn';
}

export interface TerminalPlanOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly port: DaemonTerminalPlanPort | undefined;
  readonly leases: TerminalPlanLeases;
  readonly hasForeground: (target: {
    scope: ChatScope;
    chatId: string;
  }) => boolean;
  readonly now?: () => number;
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function terminalPlanCommandId(
  chatId: string,
  mutationId: string,
): string {
  return 'terminal:' + digest([chatId, mutationId]);
}

function refused(code: Refusal, message: string): TerminalResult {
  return { outcome: 'not-applied', refusal: { code, message } };
}

function chatNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.chat.ingest.chatNotFound',
    message: 'The chat was not found in this scope.',
    retry: { kind: 'never' },
  });
}

function readOnly(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.scopeReadOnly',
    message: 'The chat is read-only.',
    retry: { kind: 'never' },
  });
}

function isTerminalClaudeChat(tab: PersistedTab): boolean {
  if (tab.kind === 'file') return false;
  const source = tab.model
    ? getModelSource(tab.model)
    : tab.providerType === 'claude' || tab.providerType === undefined
      ? 'claude-managed'
      : undefined;
  return (
    source === 'claude-managed' &&
    (tab.interfaceMode === 'claude-code' || tab.interfaceMode === 'auto')
  );
}

function matchesCard(
  tab: PersistedTab,
  plan: Pick<TerminalPlan, 'planId' | 'revisionNumber' | 'reviewRequestId'>,
): boolean {
  return (
    isTerminalClaudeChat(tab) &&
    !tab.readOnly &&
    tab.trackedPlanId === plan.planId &&
    tab.latestRevisionNumber === plan.revisionNumber &&
    tab.trackedPlanReviewStatus === 'pending' &&
    (tab.trackedPlanSource ?? 'claude') === 'claude' &&
    (tab.pendingPlanExit?.source ?? 'claude') === 'claude' &&
    (tab.pendingPlanExitRequestId ?? null) === plan.reviewRequestId
  );
}

function openPlanRowBlocks(
  state: ChatState,
  chatId: string,
  plan: Pick<TerminalPlan, 'planId' | 'revisionNumber'>,
): boolean {
  return state.tabsFile.tabs.some(
    (tab) =>
      tab.kind !== 'file' &&
      ledgerOf(tab).rows.some(
        (row) =>
          isOpenPlanRow(row) &&
          (tab.id === chatId ||
            (row.terminalPlan?.planId === plan.planId &&
              row.terminalPlan.revisionNumber === plan.revisionNumber)),
      ),
  );
}

function repositoryOf(
  options: Pick<TerminalPlanOptions, 'getRepository'>,
): ChatStateV2Repository {
  const repository = options.getRepository();
  if (!repository)
    throw daemonChatExecutionUncomposed('The chat host is not composed.');
  return repository;
}

async function settleStale(
  options: TerminalPlanOptions,
  repository: ChatStateV2Repository,
  scope: ChatScope,
  mainProcessId: string | undefined,
): Promise<void> {
  const at = (options.now ?? Date.now)();
  await repository.transactWith(
    scope,
    (current) => staleRowMutations(current, mainProcessId, options.leases, at),
    { source: 'renderer-command' },
  );
}

interface Receipt {
  commandId: string;
  outcome: 'applied';
  queueRequestFingerprint: string;
}

async function replayed(
  repository: ChatStateV2Repository,
  scope: ChatScope,
  receipt: Receipt,
): Promise<TerminalResult | undefined> {
  const prior = await repository.getReceipt(scope, receipt.commandId);
  if (!prior) return undefined;
  if (prior.queueRequestFingerprint !== receipt.queueRequestFingerprint)
    throw canopyInvalidArgumentError(
      'The terminal key already identifies another request.',
    );
  return { outcome: 'applied' };
}

export async function terminalInputKind(
  options: Pick<TerminalPlanOptions, 'getRepository'>,
  scope: ChatScope,
  chatId: string,
  inputId: string,
): Promise<'plan' | 'other' | 'none'> {
  const state = await repositoryOf(options).getState(scope);
  const tab = state.tabsFile.tabs.find((candidate) => candidate.id === chatId);
  const row = tab && ledgerOf(tab).rows.find(({ id }) => id === inputId);
  return !row ? 'none' : row.terminalPlan ? 'plan' : 'other';
}

export async function sweepTerminalPlans(
  options: TerminalPlanOptions,
  scope: ChatScope,
  mainProcessId: string,
): Promise<TerminalResult> {
  await settleStale(options, repositoryOf(options), scope, mainProcessId);
  return { outcome: 'not-applied' };
}

export async function commitTerminalPlanInput(
  options: TerminalPlanOptions,
  params: TerminalParams,
  leaseId: string,
): Promise<TerminalResult> {
  const { scope, chatId, inputId, mutationId, input } = params;
  const mainProcessId = params.mainProcessId;
  if (mainProcessId === undefined)
    throw canopyInvalidArgumentError('A plan input names its main process.');
  if (input.action === 'restore') return { outcome: 'not-applied' };
  const repository = repositoryOf(options);
  const receipt: Receipt = {
    commandId: terminalPlanCommandId(chatId, mutationId),
    outcome: 'applied',
    queueRequestFingerprint: digest([
      'core.chat.inputDelivery.terminal',
      'plan',
      scope,
      chatId,
      inputId,
      mainProcessId,
      input,
    ]),
  };
  const prior = await replayed(repository, scope, receipt);
  if (prior) return prior;
  await settleStale(options, repository, scope, mainProcessId);
  const key: TerminalPlanKey = { scope, chatId, inputId };
  const now = options.now ?? Date.now;
  const commitOptions = {
    source: 'renderer-command' as const,
    chatIds: [chatId],
    mutationId: receipt.commandId,
    commandResult: receipt,
  };

  if (input.action === 'retain') {
    const plan = input.plan;
    const port = options.port;
    if (!plan || !port) throw canopyInvalidArgumentError('Not a plan input.');
    const noted = options.leases.noteRetained(leaseId, key);
    const answer: { refusal?: { code: Refusal; message: string } } = {};
    const seen = { same: false };
    const guarded = await port.whileApproved(
      {
        ...scope,
        chatId,
        planId: plan.planId,
        revisionNumber: plan.revisionNumber,
      },
      async (source) => {
        const commit = await repository.transactWith(
          scope,
          (current) => {
            delete answer.refusal;
            seen.same = false;
            const tab = current.tabsFile.tabs.find(
              (candidate) => candidate.id === chatId,
            );
            if (!tab) throw chatNotFound();
            if (tab.readOnly) throw readOnly();
            if (!isTerminalClaudeChat(tab)) {
              answer.refusal = {
                code: 'not_terminal_chat',
                message: NOT_TERMINAL_CHAT,
              };
              return [];
            }
            const ledger = ledgerOf(tab);
            const existing = ledger.rows.find((row) => row.id === inputId);
            if (
              existing ||
              tab.messages.some((message) => message.id === inputId)
            ) {
              seen.same =
                existing?.terminalPlan?.planId === plan.planId &&
                existing.terminalPlan.revisionNumber === plan.revisionNumber &&
                existing.terminalPlan.reviewRequestId ===
                  plan.reviewRequestId &&
                existing.text === input.text;
              if (!seen.same)
                answer.refusal = {
                  code: 'already_answered',
                  message: ALREADY_ANSWERED,
                };
              return [];
            }
            if (
              plan.reviewRequestId !== undefined &&
              (!port.approveReview || !matchesCard(tab, plan))
            ) {
              answer.refusal = {
                code: 'plan_changed',
                message: port.reasons.savedPlanChanged,
              };
              return [];
            }
            if (
              options.hasForeground({ scope, chatId }) ||
              port.implementationBlocked(current, tab, plan) ||
              openPlanRowBlocks(current, chatId, plan)
            ) {
              answer.refusal = {
                code: 'chat_busy',
                message: port.reasons.targetBusy,
              };
              return [];
            }
            const at = now();
            const patches = port.planSendPatches(
              tab,
              inputId,
              {
                planId: plan.planId,
                revisionNumber: plan.revisionNumber,
                userMessageId: inputId,
                startedAt: plan.startedAt,
              },
              source,
            );
            const facts = {
              ...(plan.fileReferences && {
                fileReferences: plan.fileReferences,
              }),
              ...(plan.attachmentPaths && {
                attachmentPaths: plan.attachmentPaths,
              }),
              ...(plan.attachmentPromptContexts && {
                attachmentPromptContexts: plan.attachmentPromptContexts,
              }),
              ...(plan.inputMode && { inputMode: plan.inputMode }),
            };
            const row: InputRow = {
              id: inputId,
              revision: 1,
              createdAt: at,
              state: 'sending',
              text: input.text,
              settingsKey: '',
              origin: 'desktop',
              payload: {
                projectId: scope.projectId,
                worktreeId: scope.worktreeId,
                chatId,
                userMessageId: inputId,
                text: input.text,
                ...facts,
              },
              currentAttemptId: inputId,
              attempts: [
                {
                  id: inputId,
                  provider: 'claude',
                  generation: 'managed-terminal',
                  createdAt: at,
                },
              ],
              terminalPlan: {
                planId: plan.planId,
                revisionNumber: plan.revisionNumber,
                ...(plan.reviewRequestId !== undefined && {
                  reviewRequestId: plan.reviewRequestId,
                }),
                retained: {
                  bootId: options.leases.bootId,
                  leaseId,
                  mainProcessId,
                },
                ...(plan.reviewRequestId === undefined &&
                  patches.restore.tracking && {
                    restore: patches.restore.tracking,
                  }),
              },
            };
            return [
              {
                type: 'message.upserted',
                chatId,
                message: {
                  id: inputId,
                  role: 'user',
                  timestamp: at,
                  userMessageSource: 'human',
                  ...(plan.attachmentPaths && {
                    attachmentPaths: plan.attachmentPaths,
                  }),
                  ...(plan.attachmentPromptContexts && {
                    attachmentPromptContexts: plan.attachmentPromptContexts,
                  }),
                  ...(plan.inputMode && { inputMode: plan.inputMode }),
                  blocks: [
                    ...(plan.fileReferences?.length
                      ? [
                          {
                            type: 'file_references' as const,
                            references: plan.fileReferences,
                          },
                        ]
                      : []),
                    { type: 'text' as const, text: input.text },
                  ],
                },
              },
              {
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: {
                  ...(plan.reviewRequestId === undefined && patches.patch),
                  inputDelivery: { ...ledger, rows: [...ledger.rows, row] },
                },
              },
            ];
          },
          commitOptions,
        );
        return commit.applied;
      },
      plan.reviewRequestId !== undefined,
    );
    if (noted && (!guarded.accepted || !guarded.result))
      options.leases.forget(leaseId, key, 'retained');
    if (!guarded.accepted)
      return refused('plan_changed', port.reasons.savedPlanChanged);
    if (answer.refusal)
      return refused(answer.refusal.code, answer.refusal.message);
    if (guarded.result) {
      if (options.leases.hasEnded(leaseId))
        await endWithLease(options, repository, key, leaseId, 'retained');
      return { outcome: 'applied' };
    }
    if (seen.same) return { outcome: 'applied' };
    return (
      (await replayed(repository, scope, receipt)) ?? {
        outcome: 'not-applied',
      }
    );
  }

  let review: TerminalReviewedPlan | undefined;
  if (input.action === 'claim') {
    const current = await repository.getState(scope, { chatIds: [] });
    const tab = current.tabsFile.tabs.find(
      (candidate) => candidate.id === chatId,
    );
    const row =
      tab && ledgerOf(tab).rows.find((candidate) => candidate.id === inputId);
    const plan = row?.terminalPlan;
    if (tab && row && plan && plan.reviewRequestId !== undefined) {
      if (
        plan.claim ||
        !isOpenPlanRow(row) ||
        row.state !== 'sending' ||
        plan.retained.mainProcessId !== mainProcessId ||
        !options.leases.live(plan.retained) ||
        !matchesCard(tab, plan) ||
        options.hasForeground({ scope, chatId }) ||
        !options.port?.approveReview ||
        options.port.implementationBlocked(current, tab, plan)
      )
        return { outcome: 'not-applied' };
      review = {
        ...scope,
        chatId,
        planId: plan.planId,
        revisionNumber: plan.revisionNumber,
      };
      if (
        !(await options.port.approveReview(
          review,
          new Date(now()).toISOString(),
        ))
      )
        return { outcome: 'not-applied' };
    }
  }
  const claimNoted =
    input.action === 'claim' && options.leases.noteClaimed(leaseId, key);
  const found = { orphan: false };
  const commitClaim = async (): Promise<boolean> =>
    (
      await repository.transactWith(
        scope,
        (current) => {
          found.orphan = false;
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === chatId,
          );
          if (!tab) throw chatNotFound();
          const ledger = ledgerOf(tab);
          const row = ledger.rows.find((candidate) => candidate.id === inputId);
          const plan = row?.terminalPlan;
          if (
            !row ||
            !plan ||
            plan.claim ||
            plan.retained.mainProcessId !== mainProcessId ||
            row.state !== 'sending' ||
            !isOpenPlanRow(row) ||
            (input.action === 'cancel' &&
              input.attemptId !== row.currentAttemptId)
          )
            return [];
          if (input.action === 'cancel')
            return [
              {
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: cancelledRow(tab, ledger, row, now()),
              },
            ];
          if (!options.leases.live(plan.retained)) {
            found.orphan = true;
            return [];
          }
          if (
            plan.reviewRequestId !== undefined &&
            (!review ||
              !matchesCard(tab, plan) ||
              options.hasForeground({ scope, chatId }) ||
              options.port?.implementationBlocked(current, tab, plan))
          )
            return [];
          const at = now();
          return [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: {
                ...(review && {
                  planMode: false,
                  proposalMode: 'optional' as const,
                  pendingPlanExit: null,
                  pendingPlanExitRequestId: null,
                  hasOutstandingProposal: false,
                  trackedPlanReviewStatus: 'approved' as const,
                  trackedPlanImplementation: {
                    planId: plan.planId,
                    revisionNumber: plan.revisionNumber,
                    userMessageId: inputId,
                    startedAt: new Date(row.createdAt).toISOString(),
                  },
                }),
                inputDelivery: withRow(ledger, {
                  ...row,
                  revision: row.revision + 1,
                  state: 'pending',
                  attempts: settledAttempts(row, { admittedAt: at }),
                  terminalPlan: {
                    ...plan,
                    claim: { mainProcessId, leaseId, at },
                  },
                }),
              },
            },
          ];
        },
        commitOptions,
      )
    ).applied;
  const guarded = review
    ? await options.port?.whileApproved(
        review,
        async (source) => source === 'claude' && (await commitClaim()),
      )
    : undefined;
  const applied = review
    ? guarded?.accepted && guarded.result
    : await commitClaim();
  if (claimNoted && !applied) options.leases.forget(leaseId, key, 'claimed');
  if (found.orphan) {
    await settleStale(options, repository, scope, undefined);
    return { outcome: 'not-applied' };
  }
  if (applied) {
    if (input.action === 'claim' && options.leases.hasEnded(leaseId))
      await endWithLease(options, repository, key, leaseId, 'claimed');
    return { outcome: 'applied' };
  }
  return (
    (await replayed(repository, scope, receipt)) ?? { outcome: 'not-applied' }
  );
}

export async function terminalPlanLeaseEnded(
  options: TerminalPlanOptions,
  leaseId: string,
): Promise<void> {
  const { retained, claimed } = options.leases.ended(leaseId);
  const repository = options.getRepository();
  if (!repository) return;
  for (const key of retained)
    await endWithLease(options, repository, key, leaseId, 'retained');
  for (const key of claimed)
    await endWithLease(options, repository, key, leaseId, 'claimed');
}

async function endWithLease(
  options: TerminalPlanOptions,
  repository: ChatStateV2Repository,
  key: TerminalPlanKey,
  leaseId: string,
  by: 'retained' | 'claimed',
): Promise<void> {
  const at = (options.now ?? Date.now)();
  const change = (
    patchOf: (
      tab: PersistedTab,
      ledger: InputLedger,
      row: InputRow,
    ) => PlanPatch | undefined,
  ): Promise<unknown> =>
    repository.transactWith(
      key.scope,
      (current) => {
        const tab = current.tabsFile.tabs.find(({ id }) => id === key.chatId);
        if (!tab) return [];
        const ledger = ledgerOf(tab);
        const row = ledger.rows.find(({ id }) => id === key.inputId);
        const patch = row && isOpenPlanRow(row) && patchOf(tab, ledger, row);
        return patch
          ? [{ type: 'tab.metadata_patched', tabId: tab.id, patch }]
          : [];
      },
      { source: 'renderer-command', chatIds: [key.chatId] },
    );
  if (by === 'retained')
    await change((tab, ledger, row) =>
      !row.terminalPlan?.claim &&
      row.state === 'sending' &&
      row.terminalPlan?.retained.leaseId === leaseId
        ? cancelledRow(tab, ledger, row, at)
        : undefined,
    );
  else
    await change((_tab, ledger, row) =>
      row.terminalPlan?.claim?.leaseId === leaseId &&
      row.reason !== TERMINAL_PLAN_MAY_HAVE_BEEN_SENT
        ? {
            inputDelivery: withRow(ledger, {
              ...row,
              revision: row.revision + 1,
              reason: TERMINAL_PLAN_MAY_HAVE_BEEN_SENT,
            }),
          }
        : undefined,
    );
}
