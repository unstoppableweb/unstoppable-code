import { create } from 'zustand';
import type { AiCreditsScopeRequest } from '@canopy/desktop-shared/types';
import {
  aiCreditsConfirmationBalanceLoader,
  personalBalanceReading,
  readAiCreditsConfirmationBalance,
  type AiCreditsConfirmationBalanceOutcome,
  type PersonalBalanceReading,
} from '@/lib/aiCreditsConfirmationBalance';
import type { PendingModelUnlockIntent } from '@/lib/modelUnlockIntent';
import type { ChatBannerTarget } from '@/stores/aiCreditsBannerStore';

export interface ModelUnlockConfirmation {
  readonly requestId: string;
  readonly accountId: string;
  readonly owner: string;
  readonly chatId: string;
  readonly scope: Readonly<Extract<AiCreditsScopeRequest, { kind: 'work' }>>;
  readonly modelId: string | null;
  readonly startingBalance: PersonalBalanceReading | null;
}

interface ModelUnlockConfirmationBalance {
  readonly requestId: string;
  readonly scopeKey: string;
  readonly credits: number | null;
  readonly addedCredits: number | null;
}

interface ModelUnlockConfirmationState {
  readonly accountReady: boolean;
  readonly confirmation: ModelUnlockConfirmation | null;
  readonly balance: ModelUnlockConfirmationBalance | null;
}

export const useModelUnlockConfirmationStore =
  create<ModelUnlockConfirmationState>(() => ({
    accountReady: true,
    confirmation: null,
    balance: null,
  }));

export const MODEL_UNLOCK_BALANCE_RETRY_OFFSETS_MS = [1_500, 4_000] as const;

let sessionAccountKey: string | null | undefined;
const seenRequestIds = new Set<string>();

interface BalanceRun {
  readonly requestId: string;
  readonly scopeKey: string;
  readonly scope: AiCreditsScopeRequest;
  consumers: number;
  attempts: number;
  firstFinishedAt: number | null;
  finished: boolean;
  credits: number | null;
  reading: PersonalBalanceReading | null;
  generation: number;
  pending: boolean;
  wake: (() => void) | null;
}

const balanceRuns = new Map<string, BalanceRun>();
let balanceRun: BalanceRun | null = null;

function suspendBalanceRun(run: BalanceRun): void {
  run.generation++;
  run.wake?.();
  run.wake = null;
  if (balanceRun === run) balanceRun = null;
}

function cancelBalanceRun(): void {
  balanceRuns.forEach(suspendBalanceRun);
  balanceRuns.clear();
}

export function recordModelUnlockConfirmation(
  intent: PendingModelUnlockIntent,
): boolean {
  if (!useModelUnlockConfirmationStore.getState().accountReady) return false;
  if (
    intent.chatId === null ||
    intent.scope?.kind !== 'work' ||
    intent.scope.chatId !== intent.chatId
  )
    return false;
  if (sessionAccountKey === undefined) {
    sessionAccountKey = intent.accountId;
  } else if (sessionAccountKey !== intent.accountId) {
    return false;
  }
  if (seenRequestIds.has(intent.requestId)) return false;
  seenRequestIds.add(intent.requestId);
  cancelBalanceRun();
  useModelUnlockConfirmationStore.setState({
    confirmation: {
      requestId: intent.requestId,
      accountId: intent.accountId,
      owner: intent.owner,
      chatId: intent.chatId,
      scope: { ...intent.scope },
      modelId: intent.modelId,
      startingBalance: intent.startingBalance ?? null,
    },
    balance: null,
  });
  return true;
}

export function dismissModelUnlockConfirmation(requestId: string): void {
  if (
    useModelUnlockConfirmationStore.getState().confirmation?.requestId !==
    requestId
  ) {
    return;
  }
  cancelBalanceRun();
  useModelUnlockConfirmationStore.setState({
    confirmation: null,
    balance: null,
  });
}

export function reconcileModelUnlockConfirmationAccount(
  accountKey: string | null,
): void {
  useModelUnlockConfirmationStore.setState({ accountReady: true });
  if (sessionAccountKey === accountKey) return;
  const hadSession = sessionAccountKey !== undefined;
  sessionAccountKey = accountKey;
  if (!hadSession && accountKey !== null) return;
  seenRequestIds.clear();
  cancelBalanceRun();
  useModelUnlockConfirmationStore.setState({
    confirmation: null,
    balance: null,
  });
}

export function suspendModelUnlockConfirmationAccount(): void {
  balanceRuns.forEach(suspendBalanceRun);
  useModelUnlockConfirmationStore.setState({ accountReady: false });
}

export function hasModelUnlockConfirmationSession(): boolean {
  return sessionAccountKey !== undefined;
}

export function selectModelUnlockConfirmationForChat(
  state: ModelUnlockConfirmationState,
  target: ChatBannerTarget | null,
): ModelUnlockConfirmation | null {
  const { confirmation } = state;
  return state.accountReady &&
    target !== null &&
    confirmation?.chatId === target.chatId &&
    confirmation.scope.projectId === target.projectId &&
    (confirmation.scope.worktreeId ?? '') === target.worktreeId
    ? confirmation
    : null;
}

export function selectModelUnlockConfirmationCredits(
  state: ModelUnlockConfirmationState,
  requestId: string | undefined,
  scopeKey: string,
): number | null {
  const { balance } = state;
  return state.accountReady &&
    balance !== null &&
    balance.requestId === requestId &&
    balance.scopeKey === scopeKey
    ? balance.credits
    : null;
}

export function selectModelUnlockConfirmationAdded(
  state: ModelUnlockConfirmationState,
  requestId: string | undefined,
  scopeKey: string,
): number | null {
  const { balance } = state;
  return state.accountReady &&
    balance !== null &&
    balance.requestId === requestId &&
    balance.scopeKey === scopeKey
    ? balance.addedCredits
    : null;
}

function addedSinceStart(
  start: PersonalBalanceReading | null,
  run: BalanceRun,
): number | null {
  const end = run.reading;
  if (start === null || end === null) return null;
  if (start.source !== end.source || start.email !== end.email) return null;
  const added = Math.round((end.credits - start.credits) * 100) / 100;
  return added > 0 ? added : null;
}

type BalanceAttempt = AiCreditsConfirmationBalanceOutcome;

export function ensureModelUnlockConfirmationBalance(
  requestId: string,
  scope: AiCreditsScopeRequest,
  scopeKey: string,
): () => void {
  const { confirmation } = useModelUnlockConfirmationStore.getState();
  if (
    !useModelUnlockConfirmationStore.getState().accountReady ||
    confirmation?.requestId !== requestId
  )
    return (): void => {};
  const load = aiCreditsConfirmationBalanceLoader();
  if (load === null) return (): void => {};
  const run: BalanceRun = balanceRuns.get(scopeKey) ?? {
    requestId,
    scopeKey,
    scope,
    consumers: 0,
    attempts: 0,
    firstFinishedAt: null,
    finished: false,
    credits: null,
    reading: null,
    generation: 0,
    pending: false,
    wake: null,
  };
  balanceRuns.set(scopeKey, run);
  run.consumers++;
  if (balanceRun !== null && balanceRun !== run) suspendBalanceRun(balanceRun);
  balanceRun = run;
  const generation = run.generation;
  const isLive = (): boolean =>
    balanceRun === run &&
    run.generation === generation &&
    run.consumers > 0 &&
    useModelUnlockConfirmationStore.getState().confirmation?.requestId ===
      requestId;

  const attempt = async (): Promise<BalanceAttempt> => {
    run.attempts++;
    const read = await readAiCreditsConfirmationBalance(load, run.scope);
    if (!isLive()) return 'retry';
    if (read.outcome === 'usable') {
      run.credits = read.credits;
      run.reading = personalBalanceReading(read.response);
    }
    return read.outcome;
  };

  const publish = (): void => {
    if (!isLive()) return;
    const addedCredits = addedSinceStart(
      useModelUnlockConfirmationStore.getState().confirmation
        ?.startingBalance ?? null,
      run,
    );
    const previous = useModelUnlockConfirmationStore.getState().balance;
    if (
      previous?.requestId === requestId &&
      previous.scopeKey === scopeKey &&
      previous.credits === run.credits &&
      previous.addedCredits === addedCredits
    )
      return;
    useModelUnlockConfirmationStore.setState({
      balance: { requestId, scopeKey, credits: run.credits, addedCredits },
    });
  };

  const pump = async (): Promise<void> => {
    if (run.pending || !isLive()) return;
    if (run.finished) {
      publish();
      return;
    }
    run.pending = true;
    try {
      while (isLive() && !run.finished) {
        if (run.attempts >= 3) {
          run.finished = true;
          break;
        }
        const offset = MODEL_UNLOCK_BALANCE_RETRY_OFFSETS_MS[run.attempts - 1];
        if (run.firstFinishedAt !== null && offset !== undefined) {
          const wait = Math.max(0, run.firstFinishedAt + offset - Date.now());
          await new Promise<void>((resolve) => {
            const timer = setTimeout((): void => {
              run.wake = null;
              resolve();
            }, wait);
            run.wake = (): void => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        if (!isLive()) break;
        const outcome = await attempt();
        run.firstFinishedAt ??= Date.now();
        if (!isLive()) break;
        run.finished = outcome !== 'retry' || run.attempts >= 3;
      }
      if (run.finished) publish();
    } finally {
      run.pending = false;
      if (!isLive() && balanceRun === run && run.consumers > 0) {
        const release = ensureModelUnlockConfirmationBalance(
          requestId,
          scope,
          scopeKey,
        );
        release();
      }
    }
  };
  void pump();
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    run.consumers--;
    if (run.consumers === 0) {
      void Promise.resolve().then((): void => {
        if (run.consumers === 0) suspendBalanceRun(run);
      });
    }
  };
}
