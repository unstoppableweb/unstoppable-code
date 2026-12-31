import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RecommendedConnectorScopeEntry } from '@canopy/protocol/canopy-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { McpNeedsYouAccount } from './mcp-needs-you-model';
import type {
  McpNeedsYouHost,
  McpNeedsYouUseHereResult,
} from './mcp-needs-you-host';

export const CONNECT_FINISH_WINDOW_MS = 10 * 60_000;

export interface McpNeedsYouConnectFinishResult {
  readonly id: number;
  readonly name: string;
  readonly result: McpNeedsYouUseHereResult | null;
}

export interface McpNeedsYouConnectFinish {
  readonly begin: (row: {
    readonly serverKey: string;
    readonly name: string;
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
  }) => void;
  readonly result: McpNeedsYouConnectFinishResult | null;
  readonly clear: () => void;
  readonly stop: (serverKey: string) => void;
}

interface Pending {
  readonly session: object;
  readonly generation: number;
  readonly serverKey: string;
  readonly name: string;
  readonly scopes: readonly RecommendedConnectorScopeEntry[];
  readonly known: ReadonlySet<string>;
  readonly since: number;
  readonly accountKey: string | undefined;
  firstSeen?: string;
  readonly deadline: number;
}

function sameAccount(
  seen: string | undefined,
  now: string | undefined,
): boolean {
  return seen === undefined || now === undefined || seen === now;
}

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
  return account.state === 'unusable' && account.signingIn !== false
    ? 'wait'
    : 'end';
}

export function useMcpNeedsYouConnectFinish(
  host: McpNeedsYouHost,
): McpNeedsYouHost {
  const client = useOptionalCanopyClient();
  const port = client?.recommendedConnectors;
  const session = useMemo(() => ({ client, port }), [client, port]);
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
  const [armed, setArmed] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!armed) return;
    const timer = setInterval(() => setTick((count) => count + 1), 2_000);
    return (): void => clearInterval(timer);
  }, [armed]);
  const generation = useRef(0);
  const writing = useRef<{
    readonly serverKey: string;
    readonly generation: number;
  } | null>(null);
  useEffect(
    () => (): void => {
      generation.current += 1;
      pending.current = null;
    },
    [],
  );
  const [result, setResult] = useState<{
    readonly session: object;
    readonly accountKey: string | undefined;
    readonly value: McpNeedsYouConnectFinishResult;
  } | null>(null);

  useEffect(() => {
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
    if (!signedInHere(found, finish.since)) return;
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
    generation.current += 1;
    pending.current = null;
    setArmed(false);
    setResult(null);
  }, []);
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
