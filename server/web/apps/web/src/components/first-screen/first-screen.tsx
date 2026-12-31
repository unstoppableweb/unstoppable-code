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

const FIRST_SCREEN_TTL_MS = 5_000;

const FIRST_SCREEN_RENDER_WINDOW_MS = 30_000;

export const FIRST_SCREEN_WAIT_MS = 3_000;

export interface FirstScreenScope {
  peek(path: string): FirstScreenRead | undefined;
  take(path: string): FirstScreenRead | undefined;
  readonly selection: FirstScreenSelection | null | undefined;
  readonly starterPrompts: FirstScreenStarterPrompts | undefined;
  readonly pending: boolean;
  readonly ready: Promise<void>;
}

export function takeFirstScreen(
  scope: FirstScreenScope | null | undefined,
  path: string,
): Promise<FirstScreenRead | undefined> {
  if (!scope) return Promise.resolve(undefined);
  return scope.ready.then(() => scope.take(path));
}

export interface FirstScreenRequest {
  take(path: string): Promise<FirstScreenRead | undefined>;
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

interface FirstScreenStream {
  readonly settled: Promise<FirstScreenPayload | null>;
  readonly account: FirstScreenAccount;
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
  return typeof source === 'object' && source !== null && 'then' in source;
}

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

function isFulfilledThenable(
  source: Promise<FirstScreenPayload | null>,
): boolean {
  return 'status' in source && source.status === 'fulfilled';
}

interface HeldFirstScreenScope {
  readonly scope: FirstScreenScope;
  readonly identity: string | null;
  readonly parent: FirstScreenScope | null;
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
    const given = payload ?? null;
    return account === null || firstScreenPayloadMatches(given, account)
      ? given
      : null;
  };
  let payload: FirstScreenPayload | null | undefined = isPending(source)
    ? undefined
    : accept(source);
  let receivedAt = now();
  let revoked = false;
  let live = committed;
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

export function useFirstScreenRequest(): FirstScreenRequest {
  const scope = useContext(FirstScreenContext);
  const [request] = useState(() => firstScreenRequest(scope));
  return request;
}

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

export function useHydrating(): boolean {
  return useSyncExternalStore(
    noSubscription,
    () => false,
    () => true,
  );
}

function identityOf(account: FirstScreenAccount): string | null {
  return account.accountKey === undefined
    ? null
    : `${account.accountKey}\0${account.authGeneration ?? ''}`;
}

const scopeIdentities = new WeakMap<FirstScreenScope, string | null>();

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
  useEffect(() => {
    current.commit();
    return () => current.revoke();
  }, [current]);
  return current;
}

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
  const payload = use(stream.settled);
  return (
    <FirstScreenContext.Provider value={stream.parent}>
      <FirstScreenProvider payload={payload} account={stream.account}>
        {children}
      </FirstScreenProvider>
    </FirstScreenContext.Provider>
  );
}
