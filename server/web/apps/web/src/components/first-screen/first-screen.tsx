'use client';

import {
  Suspense,
  createContext,
  use,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import {
  firstScreenPayloadMatches,
  type FirstScreenPayload,
  type FirstScreenRead,
  type FirstScreenSelection,
  type FirstScreenSource,
  type FirstScreenStarterPrompts,
} from '@/lib/first-screen/first-screen-payload';

/**
 * How long after hydration the first-screen reads may stand in for the
 * requests a surface makes as it mounts. Anything later goes to the network.
 */
const FIRST_SCREEN_TTL_MS = 5_000;

/**
 * How long after hydration a mounting surface may still start from the
 * reads: long enough for anything hydrating late, short enough that a surface
 * a client-side navigation mounts minutes later starts from fresh data.
 */
const FIRST_SCREEN_RENDER_WINDOW_MS = 30_000;

/**
 * How long a surface's first request waits for first-screen data still on its
 * way before it asks the network itself. The server gives each read its own
 * deadline well inside this, so the wait ends when the data streams in; the
 * bound only covers a stream that stalls.
 */
export const FIRST_SCREEN_WAIT_MS = 3_000;

/**
 * The first-screen reads visible to a subtree: the reads of every boundary
 * above it, the nearest first. Created per boundary and account identity
 * (account key and auth generation); never module state, so nothing one
 * request reads can reach another. A scope whose identity was replaced answers
 * nothing, so a reference a surface kept from before cannot reach it.
 *
 * A provider's reads may still be streaming when its surface renders. The
 * surface renders once: its data regions ({@link FirstScreenRegion}) wait for
 * the reads and render filled from them, on the server too; everything
 * outside a region renders without them, and its first requests wait for them
 * through {@link FirstScreenScope.ready} (see {@link takeFirstScreen}).
 */
export interface FirstScreenScope {
  /**
   * The read as the server answered it, for a first render while recent.
   * Not consumed. `undefined` while it is still on its way.
   */
  peek(path: string): FirstScreenRead | undefined;
  /**
   * The read in place of a surface's first request for `path`, while fresh.
   * Call it for that first request only; later requests go to the network.
   * `undefined` while it is still on its way: use {@link takeFirstScreen}.
   */
  take(path: string): FirstScreenRead | undefined;
  /**
   * The chat selection the server painted with: `undefined` when no payload
   * carries one (the browser then restores its own), else the selection or
   * `null` for none.
   */
  readonly selection: FirstScreenSelection | null | undefined;
  /** The starter prompts the server picked for the project it opened on. */
  readonly starterPrompts: FirstScreenStarterPrompts | undefined;
  /** True while reads this scope may answer from are still on their way. */
  readonly pending: boolean;
  /**
   * Settles once no read this scope may answer from is on its way: at once
   * when none is, else when they arrive, or after {@link FIRST_SCREEN_WAIT_MS}
   * (they are then given up). Never rejects.
   */
  readonly ready: Promise<void>;
}

/**
 * The first-screen read for a surface's first request for `path`, once any
 * read still on its way has arrived; `undefined` to ask the network.
 */
export function takeFirstScreen(
  scope: FirstScreenScope | null | undefined,
  path: string,
): Promise<FirstScreenRead | undefined> {
  if (!scope) return Promise.resolve(undefined);
  return scope.ready.then(() => scope.take(path));
}

/**
 * A consumer's first request, answered from the first-screen reads at most
 * once. The first `take` waits for any read still on its way and answers with
 * it (`undefined` to ask the network); every later `take`, and any after
 * `retire`, answers `undefined`, so a Retry, a refresh or a new query always
 * reaches the network instead of the response the page arrived with.
 */
export interface FirstScreenRequest {
  take(path: string): Promise<FirstScreenRead | undefined>;
  /** Give it up unused: the first request was answered another way. */
  retire(): void;
}

export function firstScreenRequest(
  scope: FirstScreenScope | null | undefined,
): FirstScreenRequest {
  let open = scope !== null && scope !== undefined;
  return {
    take(path) {
      if (!open) return Promise.resolve(undefined);
      open = false;
      return takeFirstScreen(scope, path);
    },
    retire() {
      open = false;
    },
  };
}

const FirstScreenContext = createContext<FirstScreenScope | null>(null);

/** The reads a provider is still waiting for, for the regions inside it. */
interface FirstScreenStream {
  /**
   * The reads, or `null` once the scope gives them up (they stalled past
   * {@link FIRST_SCREEN_WAIT_MS}, or the scope was revoked). One promise per
   * stream, so a region suspends on the same one every render.
   */
  readonly settled: Promise<FirstScreenPayload | null>;
  readonly account: FirstScreenAccount;
  /** The scope above the provider: a region's scope replaces the provider's. */
  readonly parent: FirstScreenScope | null;
}

const FirstScreenStreamContext = createContext<FirstScreenStream | null>(null);

interface FirstScreenAccount {
  readonly accountKey?: string;
  readonly authGeneration?: string;
}

function isPending(
  source: FirstScreenSource,
): source is Promise<FirstScreenPayload | null> {
  // Checked as an object first: `in` throws on anything else.
  return typeof source === 'object' && source !== null && 'then' in source;
}

/**
 * `source` as a promise that can be chained. A promise a server component
 * hands a client component arrives, in the browser and in the server render
 * alike, as React Flight's thenable: its `then` registers the callbacks and
 * returns nothing, so anything chained off it settles at once with
 * `undefined` instead of waiting. Settles with `null` when it fails; never
 * rejects, and never settles when Flight halts it (callers bound the wait).
 */
function settleSource(
  source: Promise<FirstScreenPayload | null>,
): Promise<FirstScreenPayload | null> {
  return new Promise((resolve) => {
    try {
      source.then(resolve, () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

/**
 * Whether React has already seen `source` fulfil: a Flight promise that
 * arrived before hydration carries the status `use` reads synchronously.
 */
function isFulfilledThenable(
  source: Promise<FirstScreenPayload | null>,
): boolean {
  return 'status' in source && source.status === 'fulfilled';
}

/**
 * A scope and its lifecycle: `commit` once its provider has committed (a
 * payload that streamed in is applied from then on), `revoke` once replaced
 * or unmounted (it answers nothing from then on).
 */
interface HeldFirstScreenScope {
  readonly scope: FirstScreenScope;
  readonly identity: string | null;
  readonly parent: FirstScreenScope | null;
  /** The reads still on their way when the scope was held, if any. */
  readonly stream: FirstScreenStream | null;
  commit(): void;
  revoke(): void;
}

function holdFirstScreenScope(
  source: FirstScreenSource,
  account: FirstScreenAccount | null,
  parent: FirstScreenScope | null,
  identity: string | null,
  now: () => number,
  committed: boolean,
): HeldFirstScreenScope {
  const accept = (
    payload: FirstScreenPayload | null,
  ): FirstScreenPayload | null => {
    // What a Flight promise settles with is not checked against its type: a
    // missing payload (`undefined`) is no payload, never one still on its way.
    const given = payload ?? null;
    return account === null || firstScreenPayloadMatches(given, account)
      ? given
      : null;
  };
  // `undefined` while the payload is on its way.
  let payload: FirstScreenPayload | null | undefined = isPending(source)
    ? undefined
    : accept(source);
  let receivedAt = now();
  let revoked = false;
  let live = committed;
  // A payload that streamed in before the provider committed, held back:
  // every render up to the commit (hydration included) must see what the
  // server rendered.
  let arrived: { readonly value: FirstScreenPayload | null } | null = null;
  let settleOwn: () => void = () => {};
  const ownArrived =
    payload === undefined
      ? new Promise<void>((resolve) => {
          settleOwn = resolve;
        })
      : null;
  const apply = (value: FirstScreenPayload | null): void => {
    if (payload === undefined) {
      payload = accept(value);
      receivedAt = now();
    }
    settleOwn();
  };
  if (isPending(source)) {
    // React's Flight thenables call back at once when already fulfilled,
    // even inside a render; `live` keeps that from changing what it renders.
    source.then(
      (resolved) => {
        if (live) apply(resolved);
        else arrived = { value: resolved };
      },
      () => {
        if (live) apply(null);
        else arrived = { value: null };
      },
    );
  }
  // Resolved once the scope gives up on reads still on their way: they stalled
  // past FIRST_SCREEN_WAIT_MS, or the scope was revoked. A late arrival then
  // stands in for nothing.
  let abandon: () => void = () => {};
  const abandoned = new Promise<void>((resolve) => {
    abandon = resolve;
  });
  const giveUp = (): void => {
    if (payload === undefined) {
      payload = null;
      abandon();
    }
  };
  // Started on first use, which a server render reaches only through a data
  // region: it bounds the region's wait too.
  let waited: Promise<void> | null = null;
  const waitOwn = (): Promise<void> => {
    waited ??=
      ownArrived === null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, FIRST_SCREEN_WAIT_MS);
            void ownArrived.then(() => {
              clearTimeout(timer);
              resolve();
            });
          }).then(giveUp);
    return waited;
  };
  let ready: Promise<void> | null = null;
  const own = (path: string): FirstScreenRead | undefined =>
    payload && Object.hasOwn(payload.reads, path)
      ? payload.reads[path]
      : undefined;
  const scope: FirstScreenScope = {
    get selection() {
      if (revoked) return undefined;
      return payload?.selection === undefined
        ? parent?.selection
        : payload.selection;
    },
    get starterPrompts() {
      if (revoked) return undefined;
      return payload?.starterPrompts ?? parent?.starterPrompts;
    },
    get pending() {
      return !revoked && (payload === undefined || parent?.pending === true);
    },
    get ready() {
      // Started on first use, which is in the browser: a server render never
      // waits, so it never starts the timer.
      // Given up: the surface asks the network, and a late arrival can no
      // longer stand in for it.
      ready ??= Promise.all([waitOwn(), parent?.ready]).then(() => undefined);
      return ready;
    },
    peek(path) {
      if (revoked) return undefined;
      const read = own(path);
      if (read === undefined) return parent?.peek(path);
      return now() - receivedAt > FIRST_SCREEN_RENDER_WINDOW_MS
        ? undefined
        : read;
    },
    take(path) {
      if (revoked) return undefined;
      const read = own(path);
      if (read === undefined) return parent?.take(path);
      return now() - receivedAt > FIRST_SCREEN_TTL_MS ? undefined : read;
    },
  };
  let settled: Promise<FirstScreenPayload | null> | null = null;
  const stream = (
    pending: Promise<FirstScreenPayload | null>,
    streamAccount: FirstScreenAccount,
  ): FirstScreenStream => ({
    get settled() {
      if (settled === null) {
        if (isFulfilledThenable(pending)) {
          settled = pending;
        } else {
          // The region waits no longer than the scope does.
          void waitOwn();
          settled = Promise.race([
            settleSource(pending),
            abandoned.then(() => null),
          ]);
        }
      }
      return settled;
    },
    account: streamAccount,
    parent,
  });
  return {
    scope,
    identity,
    parent,
    stream:
      account !== null && isPending(source) ? stream(source, account) : null,
    commit() {
      revoked = false;
      live = true;
      if (arrived !== null) apply(arrived.value);
    },
    revoke() {
      revoked = true;
      giveUp();
      settleOwn();
    },
  };
}

export function createFirstScreenScope(
  source: FirstScreenSource,
  parent: FirstScreenScope | null,
  now: () => number = Date.now,
): FirstScreenScope {
  return holdFirstScreenScope(source, null, parent, null, now, true).scope;
}

export function useFirstScreen(): FirstScreenScope | null {
  return useContext(FirstScreenContext);
}

/** This component's {@link FirstScreenRequest}, from the scope it mounted in. */
export function useFirstScreenRequest(): FirstScreenRequest {
  const scope = useContext(FirstScreenContext);
  const [request] = useState(() => firstScreenRequest(scope));
  return request;
}

/** The read a component started from, fixed for its lifetime. */
export function useFirstScreenInitialRead(
  path: string | null,
): FirstScreenRead | undefined {
  const scope = useContext(FirstScreenContext);
  const [read] = useState(() =>
    path === null ? undefined : scope?.peek(path),
  );
  return read;
}

const noSubscription = (): (() => void) => (): void => {};

/**
 * True while this render is hydrating the server HTML, when a first render
 * must match what the server rendered rather than browser-local state.
 */
export function useHydrating(): boolean {
  return useSyncExternalStore(
    noSubscription,
    () => false,
    () => true,
  );
}

/** Who a scope's reads belong to; `null` for no signed-in account. */
function identityOf(account: FirstScreenAccount): string | null {
  return account.accountKey === undefined
    ? null
    : `${account.accountKey}\0${account.authGeneration ?? ''}`;
}

/** The identity each mounted scope belongs to, for its nested boundaries. */
const scopeIdentities = new WeakMap<FirstScreenScope, string | null>();

/**
 * The scope for this boundary and account. Its identity follows the account:
 * when the account or its auth generation changes, the scope it held is
 * revoked and a new one starts from `source` only if `source` was read for
 * the new identity, with nothing carried over. A nested boundary takes nothing
 * from a parent that belongs to another identity. Within one identity the
 * first `source` is kept: later ones refresh through the surfaces' own reads.
 */
function useFirstScreenScope(
  source: FirstScreenSource,
  account: FirstScreenAccount,
): HeldFirstScreenScope {
  const parent = useContext(FirstScreenContext);
  const identity = identityOf(account);
  const hold = (): HeldFirstScreenScope => {
    const parentAgrees =
      parent === null || scopeIdentities.get(parent) === identity;
    const held = holdFirstScreenScope(
      parentAgrees ? source : null,
      account,
      parentAgrees ? parent : null,
      identity,
      Date.now,
      false,
    );
    scopeIdentities.set(held.scope, identity);
    return held;
  };
  const [held, setHeld] = useState(hold);
  let current = held;
  if (held.identity !== identity || held.parent !== parent) {
    current = hold();
    setHeld(current);
  }
  // Committed after the render that mounted it (hydration included), revoked
  // once replaced or unmounted so a reference kept from before can answer
  // nothing. (Committed again on a remount of the same scope.)
  useEffect(() => {
    current.commit();
    return () => current.revoke();
  }, [current]);
  return current;
}

/**
 * Renders `children` with the first-screen reads of `payload` (or none).
 * Never suspends itself, so the surface is rendered once and anything typed or
 * focused in it stays. While the reads are on their way, only its data
 * regions ({@link FirstScreenRegion}) wait for them; other first requests
 * wait through {@link takeFirstScreen}.
 */
export function FirstScreenProvider({
  payload,
  account,
  children,
}: {
  readonly payload: FirstScreenSource;
  readonly account: FirstScreenAccount;
  readonly children: ReactNode;
}): JSX.Element {
  const held = useFirstScreenScope(payload, account);
  return (
    <FirstScreenContext.Provider value={held.scope}>
      <FirstScreenStreamContext.Provider value={held.stream}>
        {children}
      </FirstScreenStreamContext.Provider>
    </FirstScreenContext.Provider>
  );
}

/**
 * A data region: the part of a surface that shows the first-screen reads.
 *
 * While the reads are still on their way it shows `fallback`, which must be
 * the region's own placeholder at the same geometry as the filled region, and
 * never anything the visitor can type into or focus: the reads replace it.
 * Once they arrive it renders `children` with them, so on the server the
 * filled region streams into the page as soon as they arrive, and in the
 * browser its hooks start from them synchronously. A read the server gave up
 * on is absent, and the region's hooks fetch it as they would without one.
 *
 * Keep interactive controls, and any state they own, outside the region:
 * lift what must survive (a search query, a draft) above it.
 */
export function FirstScreenRegion({
  fallback,
  children,
}: {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  const stream = useContext(FirstScreenStreamContext);
  if (stream === null) return <>{children}</>;
  return (
    <Suspense fallback={fallback}>
      <ResolvedFirstScreenRegion stream={stream}>
        {children}
      </ResolvedFirstScreenRegion>
    </Suspense>
  );
}

function ResolvedFirstScreenRegion({
  stream,
  children,
}: {
  readonly stream: FirstScreenStream;
  readonly children: ReactNode;
}): JSX.Element {
  // `null` once the reads were given up: the children then fetch for
  // themselves, and a late arrival primes nothing.
  const payload = use(stream.settled);
  // Beside the provider's own scope, not under it: the region holds the same
  // reads, already arrived, so nothing in it waits for that scope.
  return (
    <FirstScreenContext.Provider value={stream.parent}>
      <FirstScreenProvider payload={payload} account={stream.account}>
        {children}
      </FirstScreenProvider>
    </FirstScreenContext.Provider>
  );
}
