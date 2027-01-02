'use client';

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import {
  composerNoticeOrderEntry,
  composerNoticeRank,
  type ComposerNoticeKind,
} from './composer-notice-order';
import { warnComposerNoticeOnce } from './composer-notice-dev';

export type ComposerNoticeSlotStatus = 'pending' | 'shown' | 'waiting';

interface SlotEntry {
  readonly rank: number;
  readonly sequence: number;
}

class ComposerNoticeSlotStore {
  private readonly entries = new Map<string, SlotEntry>();
  private readonly listeners = new Set<() => void>();
  private nextSequence = 1;
  private winner: string | null = null;

  register(id: string, kind: ComposerNoticeKind): void {
    this.entries.set(id, {
      rank: composerNoticeRank(kind),
      sequence: this.nextSequence,
    });
    this.nextSequence += 1;
    this.settle();
  }

  unregister(id: string): void {
    if (!this.entries.delete(id)) return;
    this.settle();
  }

  status(id: string): ComposerNoticeSlotStatus {
    if (!this.entries.has(id)) return 'pending';
    return this.winner === id ? 'shown' : 'waiting';
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private settle(): void {
    let best: string | null = null;
    let bestEntry: SlotEntry | null = null;
    for (const [id, entry] of this.entries) {
      if (
        bestEntry === null ||
        entry.rank < bestEntry.rank ||
        (entry.rank === bestEntry.rank && entry.sequence < bestEntry.sequence)
      ) {
        best = id;
        bestEntry = entry;
      }
    }
    this.winner = best;
    for (const listener of this.listeners) listener();
  }
}

interface ComposerNoticeScopeValue {
  readonly scopeKey: string;
  readonly store: ComposerNoticeSlotStore;
}

const ComposerNoticeScopeContext =
  createContext<ComposerNoticeScopeValue | null>(null);

type ComposerNoticeScopeMode = 'live' | 'inactive' | 'suspended';

const ComposerNoticeScopeModeContext =
  createContext<ComposerNoticeScopeMode>('live');

export function ComposerNoticeScope({
  scopeKey,
  active = true,
  children,
}: {
  scopeKey: string;
  active?: boolean;
  children: ReactNode;
}): JSX.Element {
  const parent = useContext(ComposerNoticeScopeContext);
  const parentMode = useContext(ComposerNoticeScopeModeContext);
  const mode: ComposerNoticeScopeMode =
    parentMode !== 'live' ? parentMode : active ? 'live' : 'inactive';
  const reuseParent = parent !== null && parent.scopeKey === scopeKey;
  const value = useMemo<ComposerNoticeScopeValue>(
    () => ({ scopeKey, store: new ComposerNoticeSlotStore() }),
    [scopeKey],
  );
  const resolved = mode !== 'live' ? null : reuseParent ? parent : value;
  return (
    <ComposerNoticeScopeModeContext.Provider value={mode}>
      <ComposerNoticeScopeContext.Provider value={resolved}>
        {children}
      </ComposerNoticeScopeContext.Provider>
    </ComposerNoticeScopeModeContext.Provider>
  );
}

export function ComposerNoticeSuspend({
  suspended,
  children,
}: {
  suspended: boolean;
  children: ReactNode;
}): JSX.Element {
  const parent = useContext(ComposerNoticeScopeContext);
  const parentMode = useContext(ComposerNoticeScopeModeContext);
  return (
    <ComposerNoticeScopeModeContext.Provider
      value={suspended ? 'suspended' : parentMode}
    >
      <ComposerNoticeScopeContext.Provider value={suspended ? null : parent}>
        {children}
      </ComposerNoticeScopeContext.Provider>
    </ComposerNoticeScopeModeContext.Provider>
  );
}

export function useComposerNoticeSuspended(): boolean {
  return useContext(ComposerNoticeScopeModeContext) === 'suspended';
}

const ComposerNoticeStackContext = createContext(false);

export function ComposerNoticeStackMembers({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <ComposerNoticeStackContext.Provider value>
      {children}
    </ComposerNoticeStackContext.Provider>
  );
}

export function useInsideComposerNoticeStack(): boolean {
  return useContext(ComposerNoticeStackContext);
}

const ComposerNoticeRankContext = createContext<ComposerNoticeKind | null>(
  null,
);

export function ComposerNoticeRank({
  kind,
  children,
}: {
  kind: ComposerNoticeKind;
  children: ReactNode;
}): JSX.Element {
  return (
    <ComposerNoticeRankContext.Provider value={kind}>
      {children}
    </ComposerNoticeRankContext.Provider>
  );
}

export function useComposerNoticeRankContext(): ComposerNoticeKind | null {
  return useContext(ComposerNoticeRankContext);
}

export function ComposerNoticeOverlayBoundary({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <ComposerNoticeScopeModeContext.Provider value="live">
      <ComposerNoticeScopeContext.Provider value={null}>
        <ComposerNoticeStackContext.Provider value={false}>
          <ComposerNoticeRankContext.Provider value={null}>
            {children}
          </ComposerNoticeRankContext.Provider>
        </ComposerNoticeStackContext.Provider>
      </ComposerNoticeScopeContext.Provider>
    </ComposerNoticeScopeModeContext.Provider>
  );
}

export function ComposerNoticeClaimed({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <ComposerNoticeStackContext.Provider value={false}>
      <ComposerNoticeRankContext.Provider value={null}>
        {children}
      </ComposerNoticeRankContext.Provider>
    </ComposerNoticeStackContext.Provider>
  );
}

const subscribeNothing = (): (() => void) => () => {};
const shownSnapshot = (): ComposerNoticeSlotStatus => 'shown';
const pendingSnapshot = (): ComposerNoticeSlotStatus => 'pending';

export function useComposerNoticeSlot(
  kind: ComposerNoticeKind | null,
  options?: {
    onOutranked?: () => void;
    label?: string;
  },
): ComposerNoticeSlotStatus {
  const scope = useContext(ComposerNoticeScopeContext);
  const mode = useContext(ComposerNoticeScopeModeContext);
  const store = kind === null ? null : (scope?.store ?? null);
  const unscoped =
    mode === 'suspended' && kind !== null ? pendingSnapshot : shownSnapshot;
  const id = useId();

  useLayoutEffect(() => {
    if (store === null || kind === null) return undefined;
    store.register(id, kind);
    return (): void => {
      store.unregister(id);
    };
  }, [store, id, kind]);

  const status = useSyncExternalStore<ComposerNoticeSlotStatus>(
    store?.subscribe ?? subscribeNothing,
    store !== null
      ? (): ComposerNoticeSlotStatus => store.status(id)
      : unscoped,
    store !== null ? pendingSnapshot : unscoped,
  );

  const onOutranked = options?.onOutranked;
  const onOutrankedRef = useRef(onOutranked);
  useEffect(() => {
    onOutrankedRef.current = onOutranked;
  }, [onOutranked]);
  const droppedRef = useRef<string | null>(null);
  const registrationKey = store !== null && kind !== null ? kind : null;
  const drops =
    kind !== null && composerNoticeOrderEntry(kind)?.whenOutranked === 'drop';
  const hasOnOutranked = onOutranked !== undefined;
  const label = options?.label ?? '(no data-testid)';
  useEffect(() => {
    if (registrationKey === null) return;
    if (registrationKey === 'unranked') {
      warnComposerNoticeOnce(
        `unranked:${label}`,
        `${label} declares no rank: give it a composerRank or wrap it in a ComposerNoticeRank (COMPOSER_NOTICE_ORDER).`,
      );
    }
    if (drops && !hasOnOutranked) {
      warnComposerNoticeOnce(
        `drop-without-dismiss:${registrationKey}:${label}`,
        `${label} ranks as ${registrationKey}, which drops when outranked, but has no onDismiss to clear it.`,
      );
    }
  }, [registrationKey, drops, hasOnOutranked, label]);
  useEffect(() => {
    if (status === 'shown') droppedRef.current = null;
    if (registrationKey === null || !drops || status !== 'waiting') return;
    if (droppedRef.current === registrationKey) return;
    droppedRef.current = registrationKey;
    // eslint-disable-next-line no-console -- the record of a dropped failure
    console.warn('Composer notice dropped behind a higher notice', {
      kind: registrationKey,
      notice: label,
    });
    onOutrankedRef.current?.();
  }, [registrationKey, drops, status, label]);

  return status;
}

export function useComposerNoticeRankedSlot(
  wants: boolean,
  options?: { label?: string },
): ComposerNoticeSlotStatus {
  const insideStack = useInsideComposerNoticeStack();
  const rank = useComposerNoticeRankContext();
  return useComposerNoticeSlot(
    wants && insideStack ? (rank ?? 'unranked') : null,
    options?.label !== undefined ? { label: options.label } : undefined,
  );
}
