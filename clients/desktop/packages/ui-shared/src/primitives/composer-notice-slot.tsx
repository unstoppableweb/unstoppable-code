'use client';

// The single slot above a chat's composer: every notice registers its kind
// with the nearest `ComposerNoticeScope`, and only the highest-ranked one
// renders. Ranks live in `composer-notice-order.ts`.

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

/**
 * `pending` before the notice has registered (it renders nothing and never
 * drops), `shown` while it holds the slot, `waiting` while a higher notice
 * does.
 */
export type ComposerNoticeSlotStatus = 'pending' | 'shown' | 'waiting';

interface SlotEntry {
  readonly rank: number;
  readonly sequence: number;
}

/**
 * One chat's entries, outside React state, so a registration never
 * re-renders the host. Every change notifies every subscriber; each notice's
 * `useSyncExternalStore` re-renders only when its own status changed.
 */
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

/**
 * `inactive` below an inactive scope (its notices render as if unscoped),
 * `suspended` below a hidden composer (its notices render nothing). Every
 * scope nested there keeps the mode, so none comes back to life.
 */
type ComposerNoticeScopeMode = 'live' | 'inactive' | 'suspended';

const ComposerNoticeScopeModeContext =
  createContext<ComposerNoticeScopeMode>('live');

/**
 * One chat's composer slot. A nested scope with the same `scopeKey` reuses
 * this one; a different key starts its own slot, so a second chat rendered
 * inside a chat surface never competes with the outer chat's notices, and a
 * chat switch never ranks the old chat's notices against the new one's.
 * An inactive scope (a hidden, kept-alive chat) registers nothing: its
 * notices render as if no scope were above, and never drop.
 */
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

/**
 * Takes a mounted but hidden composer out of its chat's slot while
 * `suspended` (a queued-message editor shows in its place): its stack's
 * notices render nothing, register nothing and never drop, so none records
 * being seen, and the visible composer has the slot to itself. Render it
 * whether or not it is suspended, so the composer below keeps its state.
 */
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

/** Whether this composer is suspended from its chat's slot. */
export function useComposerNoticeSuspended(): boolean {
  return useContext(ComposerNoticeScopeModeContext) === 'suspended';
}

const ComposerNoticeStackContext = createContext(false);

/** Marks its children as the members of a composer's notice stack. */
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

/** Whether a `Notice` renders as a member of a composer's notice stack. */
export function useInsideComposerNoticeStack(): boolean {
  return useContext(ComposerNoticeStackContext);
}

const ComposerNoticeRankContext = createContext<ComposerNoticeKind | null>(
  null,
);

/**
 * Sets the rank of the `Notice`s below it, so a host can rank a wrapper
 * component at its call site without the wrapper taking a prop.
 */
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

/** The rank set by the nearest `ComposerNoticeRank`, if any. */
export function useComposerNoticeRankContext(): ComposerNoticeKind | null {
  return useContext(ComposerNoticeRankContext);
}

/**
 * Resets the composer stack for content that portals or overlays away from
 * it (a dialog, popover or sheet opened from a stack member): a `Notice` in
 * there is not a composer notice and always renders.
 */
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

/**
 * Marks a notice whose owner already holds its place in the slot (through
 * `useComposerNoticeRankedSlot` or `useComposerNoticeSlot`) and renders it
 * only while it shows: a `Notice` below doesn't register a second time.
 * The scope stays, so a nested chat surface still finds it.
 */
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

/**
 * Registers a notice of `kind` with the nearest scope and returns whether it
 * holds the slot. Call it on every render. With a `null` kind, or no scope
 * above, it registers nothing and returns `shown`, so a notice outside a
 * composer behaves as before. A registered caller must render something
 * while `shown`: an empty winner blanks every notice below it, so pass
 * `null` whenever there is nothing to render.
 *
 * `onOutranked` runs once, after commit, each time a `drop` kind becomes
 * `waiting` (on registration, or after it has shown); a new handler
 * identity doesn't run it again.
 */
export function useComposerNoticeSlot(
  kind: ComposerNoticeKind | null,
  options?: {
    onOutranked?: () => void;
    /** Names the notice in development warnings, such as its test id. */
    label?: string;
  },
): ComposerNoticeSlotStatus {
  const scope = useContext(ComposerNoticeScopeContext);
  const mode = useContext(ComposerNoticeScopeModeContext);
  const store = kind === null ? null : (scope?.store ?? null);
  // A suspended (hidden) composer's member holds nothing and shows nothing.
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
    // Layout effects don't run on the server: a scoped notice renders
    // nothing there and settles after hydration.
    store !== null ? pendingSnapshot : unscoped,
  );

  const onOutranked = options?.onOutranked;
  const onOutrankedRef = useRef(onOutranked);
  useEffect(() => {
    onOutrankedRef.current = onOutranked;
  }, [onOutranked]);
  // Once per outranked spell of a kind: StrictMode's development re-run of
  // effects keeps refs, so it doesn't drop twice, and a notice that stays
  // mounted after its drop isn't dropped again in a loop. Showing again
  // re-arms it, so a later outranking drops that news too.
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
    // The record of news the user never saw, as a refused background
    // change is logged.
    // eslint-disable-next-line no-console -- the record of a dropped failure
    console.warn('Composer notice dropped behind a higher notice', {
      kind: registrationKey,
      notice: label,
    });
    onOutrankedRef.current?.();
  }, [registrationKey, drops, status, label]);

  return status;
}

/**
 * For a member whose effects of being seen (an impression, a shared
 * suggestion claim, a focus grab) must wait until it holds the slot: while
 * `wants`, registers under the nearest `ComposerNoticeRank` inside a
 * composer stack, and returns the status (`shown` outside a stack or scope).
 * Render the notice only while `shown`, inside `ComposerNoticeClaimed`, and
 * pass `false` once it has nothing to render.
 */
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
