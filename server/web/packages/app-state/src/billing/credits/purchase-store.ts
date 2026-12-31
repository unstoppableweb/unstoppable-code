import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { CreditsHandoffOpener, CreditsHandoffOpenResult } from './openers';
import type {
  CreditsAccountIdentity,
  CreditsAccountIdentityReader,
  CreditsCheckFeedbackKind,
} from './types';

export const CREDITS_HANDOFF_MAX_AGE_MS = 10 * 60_000;

export interface CreditsArrivalHandle {
  readonly accountKey?: string | null;
  recordCovered(): boolean;
  cancel(): void;
}

export interface CreditsHandoffRecord<TOrigin extends string = string> {
  readonly id: string;
  readonly walletKey: string;
  readonly originChatKey: string | null;
  readonly originScopeKey: string;
  readonly origin: TOrigin | null;
  readonly startedAt: number;
  readonly feedback: CreditsCheckFeedbackKind | null;
  readonly accountKey: string | undefined;
  readonly identityUnverified: boolean;
  readonly accountGeneration: number;
}

export interface CreditsPurchaseState<TOrigin extends string = string> {
  readonly records: Readonly<Record<string, CreditsHandoffRecord<TOrigin>>>;
  readonly accountGeneration: number;
}

export interface BeginCreditsHandoffInput<TOrigin extends string = string> {
  readonly walletKey: string;
  readonly originChatKey: string | null;
  readonly originScopeKey: string;
  readonly origin: TOrigin | null;
  readonly accountGeneration: number;
  readonly arrival: CreditsArrivalHandle | null;
}

export interface CreditsPurchaseStorePorts<TOpenRequest = never> {
  readonly openHandoff?: CreditsHandoffOpener<TOpenRequest>;
  readonly accountIdentityReader: () => CreditsAccountIdentityReader | null;
  readonly now?: () => number;
}

export interface CreditsPurchaseStore<
  TOrigin extends string = string,
  TOpenRequest = never,
> {
  readonly useStore: UseBoundStore<StoreApi<CreditsPurchaseState<TOrigin>>>;
  openHandoff(request: TOpenRequest): Promise<CreditsHandoffOpenResult>;
  expire(now?: number): void;
  isCurrent(walletKey: string, id: string, accountGeneration: number): boolean;
  hasHandoffs(): boolean;
  claimOpening(walletKey: string): object | null;
  releaseOpening(walletKey: string, token: object): void;
  begin(
    input: BeginCreditsHandoffInput<TOrigin>,
  ): CreditsHandoffRecord<TOrigin> | null;
  setFeedback(
    walletKey: string,
    id: string,
    accountGeneration: number,
    feedback: CreditsCheckFeedbackKind | null,
  ): void;
  complete(walletKey: string, id: string, accountGeneration: number): boolean;
  end(walletKey: string, id: string, accountGeneration: number): void;
  suspendAccount(): void;
  reconcileAccount(identity: CreditsAccountIdentity): void;
}

export function selectCreditsHandoff<TOrigin extends string>(
  state: CreditsPurchaseState<TOrigin>,
  walletKey: string | null,
): CreditsHandoffRecord<TOrigin> | null {
  return walletKey === null ? null : (state.records[walletKey] ?? null);
}

export function createCreditsPurchaseStore<
  TOrigin extends string = string,
  TOpenRequest = never,
>(
  ports: CreditsPurchaseStorePorts<TOpenRequest>,
): CreditsPurchaseStore<TOrigin, TOpenRequest> {
  type HandoffRecord = CreditsHandoffRecord<TOrigin>;
  type Records = Readonly<Record<string, HandoffRecord>>;
  const now = ports.now ?? Date.now;
  const useStore = create<CreditsPurchaseState<TOrigin>>(() => ({
    records: {},
    accountGeneration: 0,
  }));

  const arrivalHandles = new Map<string, CreditsArrivalHandle>();
  const openingLatches = new Map<string, object>();
  let knownAccountKey: string | null | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let handoffCounter = 0;
  const invalidatedIdentities = new Set<string>();

  const isExpired = (record: HandoffRecord, at: number): boolean =>
    at >= record.startedAt + CREDITS_HANDOFF_MAX_AGE_MS;

  const releaseHandle = (id: string): void => {
    arrivalHandles.get(id)?.cancel();
    arrivalHandles.delete(id);
    invalidatedIdentities.delete(id);
  };

  const setRecords = (records: Records, accountGeneration?: number): void => {
    useStore.setState(
      accountGeneration === undefined
        ? { records }
        : { records, accountGeneration },
    );
    scheduleExpiry();
  };

  const withoutRecord = (walletKey: string): Records => {
    const next = { ...useStore.getState().records };
    delete next[walletKey];
    return next;
  };

  function scheduleExpiry(): void {
    if (expiryTimer !== null) clearTimeout(expiryTimer);
    expiryTimer = null;
    const records = Object.values(useStore.getState().records);
    if (records.length === 0) return;
    const deadline = Math.min(
      ...records.map((r) => r.startedAt + CREDITS_HANDOFF_MAX_AGE_MS),
    );
    expiryTimer = setTimeout(
      (): void => {
        expiryTimer = null;
        expire();
      },
      Math.max(0, deadline - now()),
    );
  }

  function expire(at = now()): void {
    const { records } = useStore.getState();
    const expired = Object.values(records).filter((r) => isExpired(r, at));
    if (expired.length === 0) return;
    const next = { ...records };
    for (const record of expired) {
      delete next[record.walletKey];
      releaseHandle(record.id);
    }
    setRecords(next);
  }

  function isCurrent(
    walletKey: string,
    id: string,
    accountGeneration: number,
  ): boolean {
    expire();
    const state = useStore.getState();
    return (
      state.accountGeneration === accountGeneration &&
      state.records[walletKey]?.id === id
    );
  }

  function updateRecord(
    walletKey: string,
    id: string,
    accountGeneration: number,
    patch: Partial<
      Pick<HandoffRecord, 'feedback' | 'accountKey' | 'identityUnverified'>
    >,
  ): boolean {
    if (!isCurrent(walletKey, id, accountGeneration)) return false;
    const { records } = useStore.getState();
    const record = records[walletKey];
    if (!record) return false;
    setRecords({ ...records, [walletKey]: { ...record, ...patch } });
    return true;
  }

  const markUnverified = (record: HandoffRecord): void => {
    updateRecord(record.walletKey, record.id, record.accountGeneration, {
      identityUnverified: true,
    });
  };

  function end(walletKey: string, id: string, accountGeneration: number): void {
    if (!isCurrent(walletKey, id, accountGeneration)) return;
    releaseHandle(id);
    setRecords(withoutRecord(walletKey));
  }

  function identifyAccount(record: HandoffRecord): void {
    const readIdentity = ports.accountIdentityReader();
    if (readIdentity === null) {
      markUnverified(record);
      return;
    }
    const settle = (key: string | null): void => {
      if (!isCurrent(record.walletKey, record.id, record.accountGeneration))
        return;
      if (key === null) {
        markUnverified(record);
        return;
      }
      if (
        (record.accountKey !== undefined && record.accountKey !== key) ||
        (knownAccountKey !== undefined && knownAccountKey !== key)
      ) {
        end(record.walletKey, record.id, record.accountGeneration);
        return;
      }
      knownAccountKey = key;
      updateRecord(record.walletKey, record.id, record.accountGeneration, {
        accountKey: key,
        identityUnverified: false,
      });
    };
    void Promise.resolve()
      .then(() => readIdentity())
      .then(
        (identity): void => {
          if (identity.kind === 'unreadable') {
            settle(null);
            return;
          }
          if (identity.kind === 'signed-out') {
            if (
              isCurrent(record.walletKey, record.id, record.accountGeneration)
            ) {
              reconcileAccount({ kind: 'signed-out' });
            }
            return;
          }
          settle(identity.key);
        },
        (): void => settle(null),
      );
  }

  function endSession(): void {
    const state = useStore.getState();
    for (const id of arrivalHandles.keys()) releaseHandle(id);
    openingLatches.clear();
    invalidatedIdentities.clear();
    setRecords({}, state.accountGeneration + 1);
  }

  function reconcileAccount(identity: CreditsAccountIdentity): void {
    if (identity.kind === 'unreadable') {
      const { records } = useStore.getState();
      const next: Record<string, HandoffRecord> = {};
      for (const [key, record] of Object.entries(records)) {
        next[key] = { ...record, identityUnverified: true };
      }
      if (Object.keys(next).length > 0) setRecords(next);
      return;
    }
    if (identity.kind === 'signed-out') {
      knownAccountKey = null;
      endSession();
      return;
    }
    const changed =
      knownAccountKey !== undefined && knownAccountKey !== identity.key;
    knownAccountKey = identity.key;
    if (changed) {
      endSession();
      return;
    }
    const { records } = useStore.getState();
    const next: Record<string, HandoffRecord> = {};
    let dropped = false;
    for (const [key, record] of Object.entries(records)) {
      if (
        invalidatedIdentities.has(record.id) ||
        (record.accountKey !== undefined && record.accountKey !== identity.key)
      ) {
        releaseHandle(record.id);
        dropped = true;
        continue;
      }
      next[key] =
        record.accountKey === identity.key
          ? { ...record, identityUnverified: false }
          : record;
    }
    if (dropped || Object.keys(next).length > 0) setRecords(next);
  }

  return {
    useStore,
    async openHandoff(
      request: TOpenRequest,
    ): Promise<CreditsHandoffOpenResult> {
      const open = ports.openHandoff;
      if (open === undefined) return 'failed';
      try {
        return await open(request);
      } catch {
        return 'failed';
      }
    },
    expire,
    isCurrent,
    hasHandoffs(): boolean {
      return (
        openingLatches.size > 0 ||
        Object.keys(useStore.getState().records).length > 0
      );
    },
    claimOpening(walletKey: string): object | null {
      expire();
      if (openingLatches.has(walletKey)) return null;
      if (useStore.getState().records[walletKey]) return null;
      const token = {};
      openingLatches.set(walletKey, token);
      return token;
    },
    releaseOpening(walletKey: string, token: object): void {
      if (openingLatches.get(walletKey) === token)
        openingLatches.delete(walletKey);
    },
    begin(input: BeginCreditsHandoffInput<TOrigin>): HandoffRecord | null {
      expire();
      const state = useStore.getState();
      if (state.accountGeneration !== input.accountGeneration) {
        input.arrival?.cancel();
        return null;
      }
      const existing = state.records[input.walletKey];
      if (existing) {
        input.arrival?.cancel();
        return existing;
      }
      const startedAt = now();
      const record: HandoffRecord = {
        id: `credits-handoff-${startedAt.toString(36)}-${++handoffCounter}`,
        walletKey: input.walletKey,
        originChatKey: input.originChatKey,
        originScopeKey: input.originScopeKey,
        origin: input.origin,
        startedAt,
        feedback: null,
        accountKey: input.arrival?.accountKey ?? undefined,
        identityUnverified: false,
        accountGeneration: state.accountGeneration,
      };
      if (input.arrival !== null) arrivalHandles.set(record.id, input.arrival);
      setRecords({ ...state.records, [input.walletKey]: record });
      identifyAccount(record);
      return record;
    },
    setFeedback(
      walletKey: string,
      id: string,
      accountGeneration: number,
      feedback: CreditsCheckFeedbackKind | null,
    ): void {
      const record = useStore.getState().records[walletKey];
      if (record?.id === id && record.feedback === feedback) return;
      updateRecord(walletKey, id, accountGeneration, { feedback });
    },
    complete(
      walletKey: string,
      id: string,
      accountGeneration: number,
    ): boolean {
      if (!isCurrent(walletKey, id, accountGeneration)) return false;
      const record = useStore.getState().records[walletKey];
      if (
        record?.identityUnverified !== false ||
        record.accountKey === undefined
      )
        return false;
      const handle = arrivalHandles.get(id);
      arrivalHandles.delete(id);
      invalidatedIdentities.delete(id);
      handle?.recordCovered();
      setRecords(withoutRecord(walletKey));
      return true;
    },
    end,
    suspendAccount(): void {
      const state = useStore.getState();
      const accountGeneration = state.accountGeneration + 1;
      const records: Record<string, HandoffRecord> = {};
      for (const [key, record] of Object.entries(state.records)) {
        if (record.accountKey === undefined)
          invalidatedIdentities.add(record.id);
        records[key] = {
          ...record,
          accountGeneration,
          identityUnverified: true,
        };
      }
      openingLatches.clear();
      setRecords(records, accountGeneration);
    },
    reconcileAccount,
  };
}
