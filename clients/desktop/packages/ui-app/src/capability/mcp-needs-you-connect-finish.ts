import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RecommendedConnectorScopeEntry } from '@canopy/protocol/canopy-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { McpNeedsYouAccount } from './mcp-needs-you-model';
import type {
  McpNeedsYouHost,
  McpNeedsYouUseHereResult,
} from './McpNeedsYouSection';

/** How long a Connect waits for its sign-in: the OAuth flow's window. */
export const CONNECT_FINISH_WINDOW_MS = 10 * 60_000;

/** What a Connect from Needs you finished, for the section to show. */
export interface McpNeedsYouConnectFinishResult {
  readonly id: number;
  readonly name: string;
  readonly result: McpNeedsYouUseHereResult | null;
}

/**
 * Connect finishes the setup (CAN-8460 phase 04d). Owned by the host's page,
 * which outlives the section while a connector's detail is open.
 */
export interface McpNeedsYouConnectFinish {
  /** Called as Connect opens the connector, before the person signs in. */
  readonly begin: (row: {
    readonly serverKey: string;
    readonly name: string;
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
  }) => void;
  /** The last finished Use here, until another Use here or Connect. */
  readonly result: McpNeedsYouConnectFinishResult | null;
  /** Clears `result`, as the section's own Use here replaces it. */
  readonly clear: () => void;
  /** Stops a finish for `serverKey`, pending or writing (a Not now). */
  readonly stop: (serverKey: string) => void;
}

interface Pending {
  readonly session: object;
  /** The generation `begin` took; a newer action supersedes it. */
  readonly generation: number;
  readonly serverKey: string;
  readonly name: string;
  readonly scopes: readonly RecommendedConnectorScopeEntry[];
  /** Every account of the server the list held at the click. */
  readonly known: ReadonlySet<string>;
  /** When Connect was clicked: the sign-in must connect after it. */
  readonly since: number;
  /** The signed-in account key Connect saw, when the port knew it. */
  readonly accountKey: string | undefined;
  /**
   * The first new account of the server the list showed after the click,
   * in any state: the finish writes only that connection, so one removed
   * and replaced by another (same configuration, new id) never writes.
   */
  firstSeen?: string;
  readonly deadline: number;
}

/**
 * Whether the signed-in account is still the one Connect saw. A key the port
 * didn't know yet at the click (its first read was still out) can't have
 * changed since, so only two known keys can differ.
 */
function sameAccount(
  seen: string | undefined,
  now: string | undefined,
): boolean {
  return seen === undefined || now === undefined || seen === now;
}

/**
 * The one new account of `serverKey` a list holds beyond `known`: `'wait'`
 * while there is none, or it is still signing in; `'end'` for two or more,
 * or one that settled unusable; otherwise the account.
 */
export function newConnectedAccount(
  accounts: readonly McpNeedsYouAccount[],
  serverKey: string,
  known: ReadonlySet<string>,
): McpNeedsYouAccount | 'wait' | 'end' {
  const fresh = accounts.filter(
    (account) =>
      account.serverKey === serverKey && !known.has(account.connectionId),
  );
  if (fresh.length === 0) return 'wait';
  if (fresh.length > 1) return 'end';
  const [account] = fresh;
  if (account === undefined) return 'wait';
  if (account.state === 'connected') return account;
  // Not connected yet: a sign-in in progress reads as unusable until it
  // settles. One the host says ended without connecting (denied, refused),
  // or turned off, expired or unavailable, is no finished sign-in.
  return account.state === 'unusable' && account.signingIn !== false
    ? 'wait'
    : 'end';
}

/**
 * Wraps `host` so a Connect from Needs you, once its sign-in adds exactly one
 * new connected account of the connector, turns that account on in the
 * row's scopes through the host's Use here (CAN-8460 phase 04d).
 *
 * The proof is the new account, not the popup or the row, and the host's
 * word that this page's own sign-in connected it after the click
 * (`signedInHere`): an account the list already held (reused, or signed in
 * again) never writes, two new ones write nothing, and one another tab or
 * device connected waits for this page's own. A host that can't tell, or
 * whose Use here can't write any of the row's scopes, gets no finish. Use here rereads the recommendations and the account's
 * state and never replaces a choice, so a refused or failed write leaves the
 * new account connected. A second Connect, another session, or the end of
 * the sign-in window drops the finish; closing the detail does not, since a
 * browser sign-in often completes after the person returns to the list.
 */
export function useMcpNeedsYouConnectFinish(
  host: McpNeedsYouHost,
): McpNeedsYouHost {
  const client = useOptionalCanopyClient();
  const port = client?.recommendedConnectors;
  const session = useMemo(() => ({ client, port }), [client, port]);
  // On desktop the port outlives an account switch: the finish keeps the
  // live account key Connect saw, checked again before it writes and before
  // it shows a result. Read live, since the port learns it from its reads.
  const accountKeyOf = useCallback(
    (): string | undefined => port?.accountSession?.(),
    [port],
  );
  const accountKeyRef = useRef(accountKeyOf);
  accountKeyRef.current = accountKeyOf;
  const sessionRef = useRef<object>(session);
  sessionRef.current = session;
  const hostRef = useRef(host);
  hostRef.current = host;
  const pending = useRef<Pending | null>(null);
  // While a finish waits, a recheck every few seconds: the host's proof can
  // land after the account list it follows.
  const [armed, setArmed] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!armed) return;
    const timer = setInterval(() => setTick((count) => count + 1), 2_000);
    return (): void => clearInterval(timer);
  }, [armed]);
  // Bumped by every Connect and every Use here: only the latest publishes.
  const generation = useRef(0);
  // The finish writing now, so a Not now on its server can stop it.
  const writing = useRef<{
    readonly serverKey: string;
    readonly generation: number;
  } | null>(null);
  // Leaving the page stops a run still writing: a remounted page starts its
  // own generation, which this run's checks would never see.
  useEffect(
    () => (): void => {
      generation.current += 1;
      pending.current = null;
    },
    [],
  );
  const [result, setResult] = useState<{
    readonly session: object;
    /** The signed-in account it was written for; another never sees it. */
    readonly accountKey: string | undefined;
    readonly value: McpNeedsYouConnectFinishResult;
  } | null>(null);

  useEffect(() => {
    // Another session: what an earlier one connected isn't this one's.
    if (pending.current !== null && pending.current.session !== session)
      pending.current = null;
  }, [session]);

  const begin = useCallback<McpNeedsYouConnectFinish['begin']>(
    ({ serverKey, name, scopes }) => {
      const next = ++generation.current;
      setResult(null);
      const {
        accounts,
        useHere: writeAccount,
        signedInHere,
        canUseHereIn,
      } = hostRef.current;
      const writable = scopes.filter(
        (scope) =>
          !scope.dismissed &&
          (canUseHereIn === undefined || canUseHereIn(scope)),
      );
      pending.current =
        writeAccount !== undefined &&
        signedInHere !== undefined &&
        writable.length > 0 &&
        accounts !== null &&
        accounts !== 'unknown'
          ? {
              session: sessionRef.current,
              generation: next,
              serverKey,
              name,
              scopes: writable,
              known: new Set(
                accounts
                  .filter((candidate) => candidate.serverKey === serverKey)
                  .map((candidate) => candidate.connectionId),
              ),
              since: Date.now(),
              accountKey: accountKeyRef.current(),
              deadline: Date.now() + CONNECT_FINISH_WINDOW_MS,
            }
          : null;
      setArmed(pending.current !== null);
    },
    [],
  );

  const { accounts, useHereReady, signedOut } = host;
  // Signing out ends everything: a write still out stops, and its result
  // never shows, not even after signing back in to the same account.
  useEffect(() => {
    if (signedOut !== true) return;
    generation.current += 1;
    pending.current = null;
    writing.current = null;
    setArmed(false);
    setResult(null);
  }, [signedOut]);
  useEffect(() => {
    const finish = pending.current;
    if (finish === null) {
      setArmed(false);
      return;
    }
    // Signed out: nothing it connected applies.
    if (signedOut === true) {
      pending.current = null;
      setArmed(false);
      return;
    }
    if (
      finish.session !== session ||
      finish.generation !== generation.current ||
      Date.now() > finish.deadline ||
      !sameAccount(finish.accountKey, accountKeyRef.current())
    ) {
      pending.current = null;
      setArmed(false);
      return;
    }
    if (accounts === null || accounts === 'unknown') return;
    const fresh = accounts.filter(
      (candidate) =>
        candidate.serverKey === finish.serverKey &&
        !finish.known.has(candidate.connectionId),
    );
    const [only] = fresh;
    if (fresh.length === 1 && only !== undefined) {
      finish.firstSeen ??= only.connectionId;
      if (finish.firstSeen !== only.connectionId) {
        pending.current = null;
        setArmed(false);
        return;
      }
    }
    const found = newConnectedAccount(accounts, finish.serverKey, finish.known);
    if (found === 'wait') return;
    const { useHere: writeAccount, signedInHere } = hostRef.current;
    if (
      found === 'end' ||
      writeAccount === undefined ||
      signedInHere === undefined
    ) {
      pending.current = null;
      setArmed(false);
      return;
    }
    // A new account this page's sign-in didn't connect (another tab or
    // device) may still be followed by this page's own: keep waiting.
    if (!signedInHere(found, finish.since)) return;
    // Its destinations still loading: write once they are known.
    if (useHereReady === false) return;
    pending.current = null;
    setArmed(false);
    writing.current = {
      serverKey: finish.serverKey,
      generation: finish.generation,
    };
    void (async (): Promise<void> => {
      let value: McpNeedsYouUseHereResult | null = null;
      try {
        value = await writeAccount({
          serverKey: finish.serverKey,
          account: found,
          scopes: finish.scopes,
          isCurrent: () =>
            hostRef.current.signedOut !== true &&
            sessionRef.current === finish.session &&
            generation.current === finish.generation &&
            sameAccount(finish.accountKey, accountKeyRef.current()),
        });
      } catch {
        value = null;
      }
      if (writing.current?.generation === finish.generation)
        writing.current = null;
      if (
        hostRef.current.signedOut === true ||
        sessionRef.current !== finish.session ||
        generation.current !== finish.generation ||
        !sameAccount(finish.accountKey, accountKeyRef.current())
      )
        return;
      setResult({
        session: finish.session,
        accountKey: accountKeyRef.current() ?? finish.accountKey,
        value: { id: finish.generation, name: finish.name, result: value },
      });
    })();
  }, [accounts, session, useHereReady, signedOut, tick]);

  const stop = useCallback((serverKey: string): void => {
    // Only the latest finish, and only for this server: one a later Connect
    // superseded already stops on its own.
    const latest = generation.current;
    const waiting =
      pending.current?.serverKey === serverKey &&
      pending.current.generation === latest;
    const running =
      writing.current?.serverKey === serverKey &&
      writing.current.generation === latest;
    if (!waiting && !running) return;
    generation.current += 1;
    pending.current = null;
    writing.current = null;
    setArmed(false);
  }, []);
  const clear = useCallback((): void => {
    // A Use here started: an earlier Connect neither writes nor shows.
    generation.current += 1;
    pending.current = null;
    setArmed(false);
    setResult(null);
  }, []);
  // Signed out: the last result goes with the account.
  const shown =
    result !== null &&
    host.signedOut !== true &&
    result.session === session &&
    sameAccount(result.accountKey, accountKeyOf())
      ? result
      : null;
  return useMemo(
    () =>
      host.useHere === undefined
        ? host
        : {
            ...host,
            connectFinish: {
              begin,
              result: shown?.value ?? null,
              clear,
              stop,
            },
          },
    [host, begin, shown, clear, stop],
  );
}
