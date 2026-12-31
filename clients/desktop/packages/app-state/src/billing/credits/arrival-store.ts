import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { CreditsArrivalHandle } from './purchase-store';
import type {
  CreditsAccountIdentityReader,
  CreditsBalanceReading,
  CreditsChatTarget,
  CreditsScopeRequest,
  CreditsWorkScope,
} from './types';

export interface CreditsArrival<TOrigin extends string = string> {
  readonly handoffId: string;
  readonly accountId: string;
  readonly chatId: string;
  readonly scope: CreditsWorkScope;
  readonly origin: TOrigin;
}

export interface CreditsArrivalEvidence {
  readonly handoffId: string;
  readonly final: boolean;
  readonly addedCredits: number | null;
  readonly balanceCredits: number | null;
}

export interface CreditsArrivalState<TOrigin extends string = string> {
  readonly accountReady: boolean;
  readonly arrival: CreditsArrival<TOrigin> | null;
  readonly evidence: CreditsArrivalEvidence | null;
  readonly routed: boolean;
}

export const CREDITS_ARRIVAL_READ_OFFSETS_MS = [0, 1_500, 4_000] as const;
export const CREDITS_ARRIVAL_READ_TIMEOUT_MS = 4_000;

export interface CreditsArrivalBalanceRead {
  readonly outcome: 'usable' | 'definitive' | 'retry';
  readonly reading: CreditsBalanceReading | null;
}

export type CreditsArrivalBalanceReader = (
  scope: CreditsWorkScope,
) => Promise<CreditsArrivalBalanceRead>;

export interface CreditsArrivalStorePorts {
  readonly accountIdentityReader: () => CreditsAccountIdentityReader | null;
  readonly balanceReader: () => CreditsArrivalBalanceReader | null;
  readonly now?: () => number;
}

export interface CreditsArrivalHandoff extends CreditsArrivalHandle {
  readonly handoffId: string;
  isLive(): boolean;
  markExternalOpen(): void;
  retain(): void;
  recordCovered(): boolean;
  cancel(): void;
}

export interface CreditsArrivalStore<TOrigin extends string = string> {
  readonly useStore: UseBoundStore<StoreApi<CreditsArrivalState<TOrigin>>>;
  beginHandoff(
    scope: CreditsScopeRequest | undefined,
    origin: TOrigin,
    purchaseScopeKey?: string,
  ): CreditsArrivalHandoff | null;
  clear(handoffId: string): void;
  markRouted(handoffId: string): void;
  clearForChat(target: CreditsChatTarget): void;
  suspendAccount(): void;
  reconcileAccount(accountKey: string | null): void;
  hasSession(): boolean;
}

type BaselineState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly reading: CreditsBalanceReading };

interface QueuedArrival<TOrigin extends string> {
  readonly arrival: CreditsArrival<TOrigin>;
  readonly baseline: CreditsBalanceReading | null;
  readonly seq: number;
  readonly ownerKey: string;
  readonly sessionGeneration: number;
}

interface BalanceRun {
  readonly handoffId: string;
  readonly sessionGeneration: number;
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function arrivalChatKey(scope: CreditsWorkScope): string {
  return `${scope.projectId}/${scope.worktreeId ?? ''}/${scope.chatId ?? ''}`;
}

function arrivalMatchesChat<TOrigin extends string>(
  arrival: CreditsArrival<TOrigin> | null,
  target: CreditsChatTarget | null,
): arrival is CreditsArrival<TOrigin> {
  return (
    target !== null &&
    arrival !== null &&
    arrival.chatId === target.chatId &&
    arrival.scope.projectId === target.projectId &&
    (arrival.scope.worktreeId ?? '') === target.worktreeId
  );
}

function readDeadline(ms: number): {
  readonly promise: Promise<null>;
  readonly cancel: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const promise = new Promise<null>((resolve) => {
    timer = setTimeout((): void => resolve(null), ms);
  });
  return {
    promise,
    cancel: (): void => {
      if (timer !== null) clearTimeout(timer);
    },
  };
}

export function selectCreditsArrivalForChat<TOrigin extends string>(
  state: CreditsArrivalState<TOrigin>,
  target: CreditsChatTarget | null,
  origin: TOrigin | readonly TOrigin[],
): CreditsArrival<TOrigin> | null {
  const origins: readonly TOrigin[] =
    typeof origin === 'string' ? [origin] : origin;
  return state.accountReady &&
    !state.routed &&
    state.arrival !== null &&
    origins.includes(state.arrival.origin) &&
    arrivalMatchesChat(state.arrival, target)
    ? state.arrival
    : null;
}

export function selectRoutedCreditsArrivalForChat<TOrigin extends string>(
  state: CreditsArrivalState<TOrigin>,
  target: CreditsChatTarget | null,
): CreditsArrival<TOrigin> | null {
  return state.accountReady &&
    state.routed &&
    arrivalMatchesChat(state.arrival, target)
    ? state.arrival
    : null;
}

export function selectCreditsArrivalEvidence<TOrigin extends string>(
  state: CreditsArrivalState<TOrigin>,
  handoffId: string | undefined,
): CreditsArrivalEvidence | null {
  const { evidence } = state;
  return state.accountReady &&
    evidence !== null &&
    evidence.final &&
    evidence.handoffId === handoffId
    ? evidence
    : null;
}

export function createCreditsArrivalStore<TOrigin extends string = string>(
  ports: CreditsArrivalStorePorts,
): CreditsArrivalStore<TOrigin> {
  type Queued = QueuedArrival<TOrigin>;
  const now = ports.now ?? Date.now;
  const useStore = create<CreditsArrivalState<TOrigin>>(() => ({
    accountReady: true,
    arrival: null,
    evidence: null,
    routed: false,
  }));

  let sessionAccountKey: string | null | undefined;
  let sessionGeneration = 0;
  let handoffSeq = 0;
  const latestSeqByScope = new Map<string, number>();
  const identifyingHandoffs = new Set<string>();
  const seenHandoffIds = new Set<string>();
  let visibleSeq = 0;
  let visibleOwnerKey: string | null = null;
  let queued: Queued | null = null;
  let balanceRun: BalanceRun | null = null;
  let heldEvidence: CreditsArrivalEvidence | null = null;
  let heldGeneration = -1;
  let handoffCounter = 0;

  const isCurrentSession = (generation: number): boolean =>
    generation === sessionGeneration;

  function cancelBalanceRun(): void {
    if (balanceRun === null) return;
    balanceRun.cancelled = true;
    if (balanceRun.timer !== null) clearTimeout(balanceRun.timer);
    balanceRun = null;
  }

  function publishEvidence(evidence: CreditsArrivalEvidence): void {
    const state = useStore.getState();
    if (state.arrival?.handoffId !== evidence.handoffId) return;
    const previous = state.evidence;
    if (
      previous?.handoffId === evidence.handoffId &&
      previous.final === evidence.final &&
      previous.addedCredits === evidence.addedCredits &&
      previous.balanceCredits === evidence.balanceCredits
    )
      return;
    useStore.setState({ evidence });
  }

  function startBalanceRun(
    handoffId: string,
    scope: CreditsWorkScope,
    baseline: CreditsBalanceReading | null,
  ): void {
    cancelBalanceRun();
    const run: BalanceRun = {
      handoffId,
      sessionGeneration,
      cancelled: false,
      timer: null,
    };
    balanceRun = run;
    const read = ports.balanceReader();
    const isLive = (): boolean =>
      !run.cancelled &&
      balanceRun === run &&
      isCurrentSession(run.sessionGeneration) &&
      useStore.getState().arrival?.handoffId === handoffId;

    let attempts = 0;
    let firstStartedAt: number | null = null;
    let bestBalance: number | null = null;

    const finish = (
      addedCredits: number | null,
      balanceCredits: number | null,
    ): void => {
      if (!isLive()) return;
      const evidence: CreditsArrivalEvidence = {
        handoffId,
        final: true,
        addedCredits,
        balanceCredits,
      };
      if (balanceRun === run) balanceRun = null;
      if (!useStore.getState().accountReady) {
        heldEvidence = evidence;
        heldGeneration = run.sessionGeneration;
        return;
      }
      publishEvidence(evidence);
    };

    const attempt = async (): Promise<void> => {
      if (!isLive()) return;
      if (read === null) {
        finish(null, null);
        return;
      }
      firstStartedAt ??= now();
      attempts++;
      const deadline = readDeadline(CREDITS_ARRIVAL_READ_TIMEOUT_MS);
      const answer = await Promise.race([read(scope), deadline.promise]);
      deadline.cancel();
      if (!isLive()) return;
      if (answer === null) {
        finish(null, bestBalance);
        return;
      }
      if (answer.outcome === 'definitive') {
        finish(null, null);
        return;
      }
      const reading = answer.reading;
      if (reading !== null) {
        if (reading.credits > 0) bestBalance = reading.credits;
        if (baseline === null) {
          if (reading.credits > 0) {
            finish(null, reading.credits);
            return;
          }
        } else if (
          reading.source === baseline.source &&
          reading.email === baseline.email
        ) {
          const added =
            Math.round((reading.credits - baseline.credits) * 100) / 100;
          if (added > 0 && reading.credits > 0) {
            finish(added, reading.credits);
            return;
          }
        }
      }
      if (attempts >= CREDITS_ARRIVAL_READ_OFFSETS_MS.length) {
        finish(null, bestBalance);
        return;
      }
      const offset = CREDITS_ARRIVAL_READ_OFFSETS_MS[attempts] ?? 0;
      const wait = Math.max(0, (firstStartedAt ?? now()) + offset - now());
      run.timer = setTimeout((): void => {
        run.timer = null;
        void attempt();
      }, wait);
    };

    useStore.setState({
      evidence: {
        handoffId,
        final: false,
        addedCredits: null,
        balanceCredits: null,
      },
    });
    void attempt();
  }

  function commitArrival(entry: Queued): boolean {
    if (!isCurrentSession(entry.sessionGeneration)) return false;
    if (sessionAccountKey !== entry.arrival.accountId) return false;
    if (entry.seq !== latestSeqByScope.get(entry.ownerKey)) return false;
    if (seenHandoffIds.has(entry.arrival.handoffId)) return false;
    const visibleArrival = useStore.getState().arrival;
    if (
      visibleArrival !== null &&
      visibleOwnerKey === entry.ownerKey &&
      entry.seq < visibleSeq
    )
      return false;
    seenHandoffIds.add(entry.arrival.handoffId);
    visibleSeq = entry.seq;
    visibleOwnerKey = entry.ownerKey;
    heldEvidence = null;
    useStore.setState({
      arrival: entry.arrival,
      evidence: null,
      routed: false,
    });
    startBalanceRun(
      entry.arrival.handoffId,
      entry.arrival.scope,
      entry.baseline,
    );
    return true;
  }

  function clear(handoffId: string): void {
    if (useStore.getState().arrival?.handoffId !== handoffId) return;
    cancelBalanceRun();
    heldEvidence = null;
    useStore.setState({ arrival: null, evidence: null, routed: false });
  }

  function beginHandoff(
    scope: CreditsScopeRequest | undefined,
    origin: TOrigin,
    purchaseScopeKey?: string,
  ): CreditsArrivalHandoff | null {
    if (
      scope?.kind !== 'work' ||
      scope.chatId === undefined ||
      scope.chatId === ''
    )
      return null;
    const workScope: CreditsWorkScope = { ...scope };
    const chatId = scope.chatId;
    const ownerKey = purchaseScopeKey ?? arrivalChatKey(workScope);
    const generation = sessionGeneration;
    const seq = ++handoffSeq;
    latestSeqByScope.set(ownerKey, seq);
    const handoffId = `arrival-${now().toString(36)}-${++handoffCounter}`;
    let cancelled = false;
    let retained = false;
    let externalOpened = false;
    let baseline: BaselineState = { kind: 'pending' };
    let accountId: string | null | undefined;
    let coveredWhileIdentifying = false;

    const isLive = (): boolean =>
      !cancelled &&
      isCurrentSession(generation) &&
      seq === latestSeqByScope.get(ownerKey);
    const record = (): boolean => {
      if (!isLive() || typeof accountId !== 'string') return false;
      cancelled = true;
      const entry: Queued = {
        arrival: { handoffId, accountId, chatId, scope: workScope, origin },
        baseline: baseline.kind === 'known' ? baseline.reading : null,
        seq,
        ownerKey,
        sessionGeneration: generation,
      };
      if (!useStore.getState().accountReady) {
        if (queued === null || queued.seq < seq) queued = entry;
        return false;
      }
      return commitArrival(entry);
    };

    if (sessionAccountKey !== undefined && useStore.getState().accountReady) {
      accountId = sessionAccountKey;
    } else {
      const readIdentity = ports.accountIdentityReader();
      if (readIdentity === null) return null;
      identifyingHandoffs.add(handoffId);
      void readIdentity().then(
        (identity): void => {
          identifyingHandoffs.delete(handoffId);
          if (!isLive()) return;
          if (identity.kind !== 'account') {
            cancelled = true;
            return;
          }
          const key = identity.key;
          if (sessionAccountKey === undefined) sessionAccountKey = key;
          if (sessionAccountKey !== key) {
            cancelled = true;
            return;
          }
          accountId = key;
          if (coveredWhileIdentifying) record();
        },
        (): void => {
          identifyingHandoffs.delete(handoffId);
          cancelled = true;
        },
      );
    }

    const read = ports.balanceReader();
    if (read === null) {
      baseline = { kind: 'unknown' };
    } else {
      void read(workScope).then((answer): void => {
        if (!isLive() || baseline.kind !== 'pending') return;
        baseline =
          answer.reading === null || externalOpened
            ? { kind: 'unknown' }
            : { kind: 'known', reading: answer.reading };
      });
    }

    return {
      handoffId,
      get accountKey(): string | null | undefined {
        return isLive() ? accountId : undefined;
      },
      isLive,
      markExternalOpen(): void {
        if (!isLive()) return;
        externalOpened = true;
        if (baseline.kind === 'pending') baseline = { kind: 'unknown' };
      },
      retain(): void {
        if (isLive()) retained = true;
      },
      recordCovered(): boolean {
        if (!isLive() || !retained) return false;
        if (accountId === undefined) {
          coveredWhileIdentifying = true;
          return false;
        }
        return record();
      },
      cancel(): void {
        cancelled = true;
        identifyingHandoffs.delete(handoffId);
      },
    };
  }

  return {
    useStore,
    beginHandoff,
    clear,
    markRouted(handoffId: string): void {
      const state = useStore.getState();
      if (state.arrival?.handoffId !== handoffId || state.routed) return;
      useStore.setState({ routed: true });
    },
    clearForChat(target: CreditsChatTarget): void {
      const { arrival } = useStore.getState();
      if (arrivalMatchesChat(arrival, target)) clear(arrival.handoffId);
      if (queued !== null && arrivalMatchesChat(queued.arrival, target)) {
        queued = null;
      }
    },
    suspendAccount(): void {
      if (sessionAccountKey === undefined && identifyingHandoffs.size > 0) {
        sessionGeneration++;
        identifyingHandoffs.clear();
      }
      useStore.setState({ accountReady: false });
    },
    reconcileAccount(accountKey: string | null): void {
      const hadSession = sessionAccountKey !== undefined;
      if (sessionAccountKey !== accountKey) {
        sessionAccountKey = accountKey;
        if (hadSession || accountKey === null) {
          sessionGeneration++;
          identifyingHandoffs.clear();
          seenHandoffIds.clear();
          latestSeqByScope.clear();
          queued = null;
          heldEvidence = null;
          visibleSeq = 0;
          visibleOwnerKey = null;
          cancelBalanceRun();
          useStore.setState({
            accountReady: true,
            arrival: null,
            evidence: null,
            routed: false,
          });
          return;
        }
      }
      useStore.setState({ accountReady: true });
      const held = heldEvidence;
      heldEvidence = null;
      if (held !== null && isCurrentSession(heldGeneration))
        publishEvidence(held);
      const next = queued;
      queued = null;
      if (next !== null) commitArrival(next);
    },
    hasSession(): boolean {
      return sessionAccountKey !== undefined || identifyingHandoffs.size > 0;
    },
  };
}
