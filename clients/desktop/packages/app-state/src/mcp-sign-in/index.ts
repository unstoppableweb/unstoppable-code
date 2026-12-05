import { createStore, type StoreApi } from 'zustand/vanilla';

export interface McpSignInTarget {
  readonly serverId: string;
  readonly configId: string;
}

export interface McpSignInScope {
  readonly accountId: string | null;
  readonly key: string;
  readonly serverId?: string;
}

export const mcpSignInTargetKey = (target: McpSignInTarget): string =>
  JSON.stringify([target.serverId, target.configId]);

type Failure = { kind: 'failed' } | { kind: 'unavailable' };
type Cancelled = { kind: 'cancelled' };
type Authorization = 'authorized' | 'already_authorized' | 'no_auth_needed';
type Usable = {
  kind: 'usable';
  tools: readonly string[];
  expiresAtMs?: number;
};
type AuthorizationRequired = {
  kind: 'authorization_required';
  configurationRevision: string;
  rejectedRevision?: string;
};

export type McpSignInStart =
  | { kind: 'authorization_required' }
  | { kind: Authorization }
  | { kind: 'uncertain' }
  | Failure
  | Cancelled;

interface Operation {
  readonly accountId: string | null;
  readonly attemptId: string;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}

export interface McpSignInPort<SaveInput> {
  save(
    request: Operation & { input: SaveInput },
  ): Promise<{ kind: 'saved'; target: McpSignInTarget } | Failure>;
  start(
    request: Operation & {
      target: McpSignInTarget;
      configurationRevision: string;
      rejectedRevision?: string;
    },
  ): Promise<McpSignInStart>;
  poll(
    request: Operation & { target: McpSignInTarget },
  ): Promise<
    | { kind: 'pending' | 'uncertain' }
    | { kind: 'authorized' }
    | Failure
    | Cancelled
  >;
  cancel(request: Pick<Operation, 'accountId' | 'attemptId'>): Promise<void>;
  verify(
    request: Operation & {
      target: McpSignInTarget;
      configurationRevision?: string;
    },
  ): Promise<
    (Usable & { usedAuthorization: boolean }) | AuthorizationRequired | Failure
  >;
}

export type McpSignInOutcome =
  | {
      kind:
        | 'idle'
        | 'saved'
        | 'authorization_required'
        | 'pending'
        | 'uncertain';
    }
  | (Usable & { authorization: Authorization })
  | Failure
  | Cancelled;

export interface McpSignInState {
  readonly definitionRevision: number;
  readonly phase:
    | 'idle'
    | 'saving'
    | 'checking'
    | 'starting'
    | 'authorizing'
    | 'verifying';
  readonly target?: McpSignInTarget;
  readonly saved?: boolean;
  readonly outcome: McpSignInOutcome;
}

export type McpSignInCommand<Input> =
  | { kind: 'install'; input: Input }
  | { kind: 'connect' | 'probe'; target: McpSignInTarget };

export interface McpSignInSession<Input> {
  readonly store: Pick<
    StoreApi<McpSignInState>,
    'getState' | 'getInitialState' | 'subscribe'
  >;
  run(
    command: McpSignInCommand<Input>,
    onProbeStarted?: () => void,
  ): Promise<McpSignInOutcome>;
  cancel(): void;
}

export interface McpSignInLease<Input> {
  readonly session: McpSignInSession<Input>;
  close(): void;
}

export interface McpSignInSessions<Input> {
  open(scope: McpSignInScope): McpSignInLease<Input>;
  invalidateServer(serverId: string): void;
}

interface Owner<Input> {
  session: McpSignInSession<Input>;
  attach(serverId?: string): McpSignInLease<Input>;
  invalidateServer(serverId: string): void;
  retireDetached(accountId: string | null): void;
}

function verifiedOutcome(
  { usedAuthorization, ...health }: Usable & { usedAuthorization: boolean },
  authorization: Authorization,
): McpSignInOutcome {
  return {
    ...health,
    authorization: usedAuthorization ? authorization : 'no_auth_needed',
  };
}

interface Options {
  createKey(): string;
  startTimeoutMs?: number;
  authorizationTimeoutMs?: number;
  verificationTimeoutMs?: number;
  pollIntervalMs?: number;
}

const initial: McpSignInState = {
  definitionRevision: 0,
  phase: 'idle',
  outcome: { kind: 'idle' },
};

function bounded<Result>(
  signal: AbortSignal,
  deadlineMs: number,
  invoke: (signal: AbortSignal) => Promise<Result>,
  timeout: Result,
  failed: Result,
): Promise<Result> {
  if (signal.aborted) return Promise.resolve(failed);
  if (Date.now() >= deadlineMs) return Promise.resolve(timeout);
  return new Promise((resolve) => {
    const request = new AbortController();
    const settle = (result: Result): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = (): void => {
      settle(failed);
      request.abort();
    };
    const timer = setTimeout(() => {
      settle(timeout);
      request.abort();
    }, deadlineMs - Date.now());
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve()
      .then(() => {
        if (Date.now() >= deadlineMs) return timeout;
        if (!request.signal.aborted) return invoke(request.signal);
        return failed;
      })
      .then(
        (result) => settle(Date.now() < deadlineMs ? result : timeout),
        () => settle(Date.now() < deadlineMs ? failed : timeout),
      );
  });
}

export function createMcpSignInSessions<Input>(
  port: McpSignInPort<Input>,
  options: Options,
): McpSignInSessions<Input> {
  const startTimeout = options.startTimeoutMs ?? 15_000;
  const authorizationTimeout = options.authorizationTimeoutMs ?? 5 * 60_000;
  const verificationTimeout = options.verificationTimeoutMs ?? 20_000;
  const pollInterval = options.pollIntervalMs ?? 500;
  const owners = new Map<string, Owner<Input>>();
  const pendingSaves = new Map<string, Promise<void>>();
  const scopeKey = (scope: McpSignInScope): string =>
    JSON.stringify([scope.accountId, scope.key]);

  function createOwner(scope: McpSignInScope): Owner<Input> {
    const store = createStore<McpSignInState>(() => initial);
    const ownerKey = scopeKey(scope);
    const keys = new Set([ownerKey]);
    const knownServerIds = new Set<string>();
    let references = 0;
    let closed = false;
    let boundTargetKey: string | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let active:
      | {
          controller: AbortController;
          attemptId: string;
          dispatched: boolean;
          probeStarted: boolean;
          probeListeners: Set<() => void>;
          command: McpSignInCommand<Input>;
          result: Promise<McpSignInOutcome>;
          cancelForwarded?: () => void;
        }
      | undefined;
    let replay:
      | {
          attemptId: string;
          target: McpSignInTarget;
          configurationRevision: string;
          rejectedRevision?: string;
        }
      | undefined;

    function clearExpiry(): void {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }

    function publish(state: Partial<McpSignInState>): void {
      if (!state.outcome) {
        store.setState(state);
        return;
      }
      clearExpiry();
      const outcome = state.outcome;
      const expiresAtMs =
        outcome.kind === 'usable' ? outcome.expiresAtMs : undefined;
      if (expiresAtMs !== undefined && Number.isFinite(expiresAtMs)) {
        const expire = (): void => {
          if (closed || store.getState().outcome !== outcome) return;
          const remaining = expiresAtMs - Date.now();
          if (remaining > 0) {
            expiryTimer = setTimeout(
              expire,
              Math.min(remaining, 2_147_483_647),
            );
          } else {
            publish({ outcome: { kind: 'authorization_required' } });
          }
        };
        expiryTimer = setTimeout(
          expire,
          Math.max(0, Math.min(expiresAtMs - Date.now(), 2_147_483_647)),
        );
      }
      store.setState(state);
    }

    const sendCancel = (attemptId: string): void => {
      void Promise.resolve()
        .then(() => port.cancel({ accountId: scope.accountId, attemptId }))
        .catch(() => undefined);
    };

    const stop = (cancelForwarded = false): boolean => {
      const current = active;
      const key = current?.dispatched ? current.attemptId : replay?.attemptId;
      active = undefined;
      const hadWork = current !== undefined || replay !== undefined;
      replay = undefined;
      if (cancelForwarded) current?.cancelForwarded?.();
      current?.controller.abort();
      if (key !== undefined) sendCancel(key);
      return hadWork;
    };

    // The last lease closing only detaches observers. Leaving the page must not
    // cancel a browser sign-in, so a running attempt keeps the owner, which a
    // returning lease reattaches to, until the attempt settles.
    const release = (): void => {
      closed = true;
      clearExpiry();
      stop();
      for (const key of keys) if (owners.get(key) === owner) owners.delete(key);
    };
    const releaseIfDetached = (): void => {
      if (!closed && references === 0 && !active) release();
    };

    const session: McpSignInSession<Input> = {
      store,
      cancel() {
        if (!closed && stop(true))
          publish({ phase: 'idle', outcome: { kind: 'cancelled' } });
      },
      run(command, onProbeStarted) {
        if (closed) return Promise.resolve({ kind: 'cancelled' });
        if (
          command.kind !== 'install' &&
          boundTargetKey !== undefined &&
          mcpSignInTargetKey(command.target) !== boundTargetKey
        )
          return Promise.resolve({ kind: 'unavailable' });
        if (active) {
          const previous = active.command;
          if (
            command.kind === 'probe' ||
            (previous.kind !== 'probe' &&
              (command.kind === 'install' ||
                previous.kind === 'install' ||
                mcpSignInTargetKey(previous.target) ===
                  mcpSignInTargetKey(command.target)))
          ) {
            if (onProbeStarted) {
              if (active.probeStarted) onProbeStarted();
              else active.probeListeners.add(onProbeStarted);
            }
            return active.result;
          }
          stop();
        }
        if (command.kind === 'probe' && replay)
          return Promise.resolve({ kind: 'uncertain' });
        let target =
          command.kind === 'install' ? store.getState().target : command.target;
        if (
          replay &&
          (!target ||
            mcpSignInTargetKey(target) !== mcpSignInTargetKey(replay.target))
        )
          stop();
        const retry = replay;
        replay = undefined;
        const current: NonNullable<typeof active> = {
          controller: new AbortController(),
          attemptId: retry?.attemptId ?? options.createKey(),
          dispatched: retry !== undefined,
          probeStarted: false,
          probeListeners: new Set(onProbeStarted ? [onProbeStarted] : []),
          command,
          result: Promise.resolve().then(execute).finally(releaseIfDetached),
        };
        active = current;
        return current.result;

        function reportProbeStarted(): void {
          if (closed || active !== current || current.probeStarted) return;
          current.probeStarted = true;
          const listeners = [...current.probeListeners];
          current.probeListeners.clear();
          for (const listener of listeners) listener();
        }

        async function execute(): Promise<McpSignInOutcome> {
          const signal = current.controller.signal;
          const isCurrent = (): boolean => !closed && active === current;
          if (!isCurrent()) return { kind: 'cancelled' };
          const update = (state: Partial<McpSignInState>): void => {
            if (isCurrent()) publish(state);
          };
          const finish = (outcome: McpSignInOutcome): McpSignInOutcome => {
            if (!isCurrent()) return { kind: 'cancelled' };
            active = undefined;
            const settled =
              outcome.kind === 'usable' &&
              outcome.expiresAtMs !== undefined &&
              outcome.expiresAtMs <= Date.now()
                ? { kind: 'authorization_required' as const }
                : outcome;
            publish({ phase: 'idle', outcome: settled });
            return settled;
          };
          const args = {
            accountId: scope.accountId,
            attemptId: current.attemptId,
          };
          const failure = { kind: 'failed' } satisfies Failure;
          const startDeadline = Date.now() + startTimeout;
          if (!target && command.kind === 'install') {
            update({ phase: 'saving', outcome: { kind: 'pending' } });
            const saved = await bounded(
              signal,
              startDeadline,
              async (requestSignal) => {
                let pending = pendingSaves.get(ownerKey);
                while (pending && !requestSignal.aborted) {
                  await pending;
                  pending = pendingSaves.get(ownerKey);
                }
                if (requestSignal.aborted || Date.now() >= startDeadline)
                  return failure;
                const write = port.save({
                  ...args,
                  input: command.input,
                  deadlineMs: startDeadline,
                  signal: requestSignal,
                });
                const release = (): void => {
                  pendingSaves.delete(ownerKey);
                };
                pendingSaves.set(ownerKey, write.then(release, release));
                return write;
              },
              failure,
              failure,
            );
            if (!isCurrent()) return { kind: 'cancelled' };
            if (saved.kind !== 'saved') return finish(saved);
            target = saved.target;
            update({
              target,
              saved: true,
              outcome: { kind: 'saved' },
            });
          }
          if (!target) return finish({ kind: 'unavailable' });
          const selected = target;
          boundTargetKey = mcpSignInTargetKey(selected);
          const alias = scopeKey({
            ...scope,
            key: boundTargetKey,
          });
          const existing = owners.get(alias);
          if (existing && existing.session !== session) {
            const lease = existing.attach(selected.serverId);
            const unsubscribe = lease.session.store.subscribe(
              ({ phase, outcome }) => update({ phase, outcome }),
            );
            current.cancelForwarded = (): void => lease.session.cancel();
            let resolveDetached: (outcome: Cancelled) => void = () => undefined;
            const detached = new Promise<Cancelled>((resolve) => {
              resolveDetached = resolve;
            });
            const detach = (): void => {
              unsubscribe();
              lease.close();
              resolveDetached({ kind: 'cancelled' });
            };
            signal.addEventListener('abort', detach, { once: true });
            try {
              const { phase, outcome: currentOutcome } =
                lease.session.store.getState();
              update({
                phase,
                outcome: currentOutcome,
                target: selected,
              });
              const outcome = await Promise.race([
                detached,
                lease.session.run(
                  {
                    kind: command.kind === 'probe' ? 'probe' : 'connect',
                    target: selected,
                  },
                  reportProbeStarted,
                ),
              ]);
              return finish(outcome);
            } finally {
              signal.removeEventListener('abort', detach);
              detach();
            }
          }
          owners.set(alias, owner);
          keys.add(alias);
          const context = { ...args, target: selected };
          const verify = (
            deadlineMs: number,
            configurationRevision?: string,
          ): ReturnType<McpSignInPort<Input>['verify']> =>
            bounded(
              signal,
              deadlineMs,
              (requestSignal) => {
                const result = port.verify({
                  ...context,
                  deadlineMs,
                  configurationRevision,
                  signal: requestSignal,
                });
                reportProbeStarted();
                return result;
              },
              failure,
              failure,
            );
          let rejectedRevision = retry?.rejectedRevision;
          let configurationRevision = retry?.configurationRevision;
          if (!retry) {
            update({
              target: selected,
              phase: 'checking',
              outcome: { kind: 'pending' },
            });
            const health = await verify(Date.now() + verificationTimeout);
            if (!isCurrent()) return { kind: 'cancelled' };
            if (health.kind === 'usable')
              return finish(verifiedOutcome(health, 'already_authorized'));
            if (
              health.kind !== 'authorization_required' ||
              command.kind === 'probe'
            )
              return finish(health);
            rejectedRevision = health.rejectedRevision;
            configurationRevision = health.configurationRevision;
          }
          if (configurationRevision === undefined) return finish(failure);
          const admittedRevision = configurationRevision;
          update({
            phase: 'starting',
            outcome: { kind: 'authorization_required' },
          });
          current.dispatched = true;
          const deadlineMs = Date.now() + startTimeout;
          const start = await bounded<McpSignInStart>(
            signal,
            deadlineMs,
            (requestSignal) =>
              port.start({
                ...context,
                deadlineMs,
                configurationRevision: admittedRevision,
                signal: requestSignal,
                rejectedRevision,
              }),
            { kind: 'uncertain' },
            { kind: 'uncertain' },
          );
          if (!isCurrent()) return { kind: 'cancelled' };
          if (start.kind === 'uncertain') {
            replay = {
              attemptId: current.attemptId,
              target: selected,
              configurationRevision: admittedRevision,
              rejectedRevision,
            };
            return finish(start);
          }
          if (
            start.kind === 'failed' ||
            start.kind === 'unavailable' ||
            start.kind === 'cancelled'
          )
            return finish(start);
          let authorization: Authorization = 'authorized';
          if (start.kind === 'authorization_required') {
            update({ phase: 'authorizing', outcome: { kind: 'pending' } });
            const deadlineMs = Date.now() + authorizationTimeout;
            for (;;) {
              const status = await bounded(
                signal,
                deadlineMs,
                (requestSignal) =>
                  port.poll({ ...context, deadlineMs, signal: requestSignal }),
                failure,
                failure,
              );
              if (!isCurrent()) return { kind: 'cancelled' };
              if (status.kind === 'authorized') break;
              if (status.kind === 'uncertain') {
                replay = {
                  attemptId: current.attemptId,
                  target: selected,
                  configurationRevision: admittedRevision,
                  rejectedRevision,
                };
                return finish(status);
              }
              if (status.kind !== 'pending') {
                sendCancel(current.attemptId);
                return finish(status);
              }
              await bounded(
                signal,
                deadlineMs,
                (requestSignal) =>
                  new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, pollInterval);
                    requestSignal.addEventListener(
                      'abort',
                      () => clearTimeout(timer),
                      { once: true },
                    );
                  }),
                undefined,
                undefined,
              );
              if (!isCurrent()) return { kind: 'cancelled' };
            }
          } else {
            authorization = start.kind;
          }
          current.dispatched = false;
          update({ phase: 'verifying', outcome: { kind: 'pending' } });
          const verified = await verify(
            Date.now() + verificationTimeout,
            admittedRevision,
          );
          return finish(
            verified.kind === 'usable'
              ? verifiedOutcome(
                  verified,
                  authorization === 'no_auth_needed'
                    ? 'already_authorized'
                    : authorization,
                )
              : verified.kind === 'authorization_required'
                ? failure
                : verified,
          );
        }
      },
    };

    const owner = {
      session,
      invalidateServer(serverId: string): void {
        if (closed) return;
        const { target, saved, definitionRevision } = store.getState();
        const command = active?.command;
        if (
          !knownServerIds.has(serverId) &&
          target?.serverId !== serverId &&
          (!command ||
            command.kind === 'install' ||
            command.target.serverId !== serverId)
        )
          return;
        stop();
        publish({
          definitionRevision: definitionRevision + 1,
          phase: 'idle',
          outcome: { kind: saved ? 'saved' : 'idle' },
        });
      },
      retireDetached(accountId: string | null): void {
        if (!closed && references === 0 && scope.accountId !== accountId)
          release();
      },
      attach(serverId?: string): McpSignInLease<Input> {
        if (serverId !== undefined) knownServerIds.add(serverId);
        references += 1;
        let detached = false;
        return {
          session,
          close() {
            if (detached) return;
            detached = true;
            references -= 1;
            releaseIfDetached();
          },
        };
      },
    };
    return owner;
  }

  return {
    invalidateServer(serverId): void {
      for (const owner of new Set(owners.values())) {
        owner.invalidateServer(serverId);
      }
    },
    open(scope: McpSignInScope): McpSignInLease<Input> {
      // A detached attempt belongs to the account that started it.
      for (const owner of new Set(owners.values()))
        owner.retireDetached(scope.accountId);
      const key = scopeKey(scope);
      const owner = owners.get(key) ?? createOwner(scope);
      owners.set(key, owner);
      return owner.attach(scope.serverId);
    },
  };
}
