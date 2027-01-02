import { openCopilotLocalChannel } from '@canopy/copilot-recipient/local-channel';
import {
  createCopilotLocalRecipientHost,
  type CopilotLocalHostOptions,
} from '@canopy/copilot-recipient/local-host';
import type { WorkerAgentCopilotSignInRefusal } from '@canopy/protocol/canopy-core';
import {
  createDaemonCopilotConnection,
  createDaemonCopilotKeptModels,
  DAEMON_COPILOT_REVOKED,
  DAEMON_COPILOT_SIGN_IN_MESSAGES,
  type CopilotSignInReason,
  type DaemonCopilotConnection,
  type DaemonCopilotHeldAccount,
  type DaemonCopilotOpen,
  type DaemonCopilotTurnFailureReport,
  type DaemonCopilotTurnSource,
} from './agent-copilot-turn-source';
import {
  COPILOT_OPEN_DEADLINE_MS,
  type DaemonCopilotPilotRuntime,
} from './copilot-pilot';
import type {
  DaemonCopilotLender,
  DaemonCopilotLentAccess,
} from './copilot-sign-in-lender';
import type { DaemonCopilotPolicyStore } from './copilot-vault-connection';

const RUNTIMES_MAX = 32;
export const COPILOT_LENT_RENEW_MS = 60 * 60_000;

const REFUSED: Readonly<
  Record<WorkerAgentCopilotSignInRefusal, CopilotSignInReason>
> = {
  moving: 'sign_in_pending',
  moved: 'sign_in_pending',
  expired: 'sign_in_expired',
  signed_out: 'signed_out',
  unread: 'sign_in_unread',
};

const refusalOf = (reason: CopilotSignInReason): Error =>
  new Error(DAEMON_COPILOT_SIGN_IN_MESSAGES[reason]);

class CopilotSignInMovedError extends Error {
  constructor() {
    super(DAEMON_COPILOT_SIGN_IN_MESSAGES.sign_in_pending);
    this.name = 'CopilotSignInMovedError';
  }
}

export interface DaemonLentCopilotTurnSource {
  reason(): Promise<CopilotSignInReason | undefined>;
  connection(): DaemonCopilotConnection;
  stop(): void;
}

export function createDaemonLentCopilotTurnSource(options: {
  readonly lender: DaemonCopilotLender;
  readonly runtime: () => Promise<
    Pick<
      DaemonCopilotPilotRuntime,
      'capable' | 'recoverRuntimeReceipts' | 'start'
    >
  >;
  readonly policies: DaemonCopilotPolicyStore;
  readonly signIn: () => Promise<CopilotSignInReason | undefined>;
  readonly onTurnFailure?: DaemonCopilotTurnFailureReport;
  readonly rejected?: CopilotLocalHostOptions['rejected'];
}): DaemonLentCopilotTurnSource {
  const { lender } = options;
  const models = createDaemonCopilotKeptModels();
  const live = new Set<() => void>();
  let runtimes = 0;
  let stopped = false;

  const connection = (): DaemonCopilotConnection => {
    const ended = new AbortController();
    const closers = new Set<() => void>();
    let watching = false;
    let forgetLost = (): void => undefined;
    let lent: Omit<DaemonCopilotLentAccess, 'accessToken'> | undefined;
    let next: DaemonCopilotLentAccess | undefined;
    let held: DaemonCopilotHeldAccount | undefined;

    const end = (): void => {
      next = undefined;
      forgetLost();
      live.delete(end);
      ended.abort();
      for (const close of Array.from(closers)) close();
      closers.clear();
    };
    const isCurrent = (): boolean => !stopped && !ended.signal.aborted;
    const admit = (): void => {
      if (stopped) throw refusalOf('sign_in_unread');
      if (ended.signal.aborted)
        throw held
          ? new Error(DAEMON_COPILOT_REVOKED)
          : refusalOf('sign_in_in_app');
    };

    const ask = async (
      signal: AbortSignal,
    ): Promise<DaemonCopilotLentAccess | CopilotSignInReason> => {
      admit();
      if (!watching) {
        watching = true;
        live.add(end);
        forgetLost = lender.onLost(end);
      }
      const place = await options.signIn();
      admit();
      if (place !== 'sign_in_in_app') {
        if (held) {
          end();
          admit();
        }
        if (place === undefined) throw new CopilotSignInMovedError();
        return place;
      }
      const answer = await lender.lend(AbortSignal.any([signal, ended.signal]));
      signal.throwIfAborted();
      admit();
      if (!answer) return 'sign_in_in_app';
      if (answer.state === 'unavailable') {
        if (answer.reason === 'moved' && !held)
          throw new CopilotSignInMovedError();
        return REFUSED[answer.reason];
      }
      if (
        lent &&
        (lent.generation !== answer.generation ||
          lent.account.id !== answer.account.id ||
          lent.account.host !== answer.account.host)
      ) {
        end();
        admit();
      }
      return answer;
    };

    const connect = async (
      signal: AbortSignal,
    ): Promise<DaemonCopilotHeldAccount> => {
      if (held && next) {
        admit();
        return held;
      }
      const answer = await ask(signal);
      if (typeof answer === 'string') throw refusalOf(answer);
      next = answer;
      if (held) return held;
      const { accessToken: _token, ...known } = answer;
      void _token;
      lent = known;
      held = {
        epoch: `${known.generation}:${known.account.id}`,
        account: { host: known.account.host, login: known.account.login },
        current: isCurrent,
      };
      void lender.untilEnded(known.generation, ended.signal).then(end, end);
      return held;
    };

    const open: DaemonCopilotOpen = async (
      purpose,
      audience,
      policyKey,
      write,
      signal,
    ) => {
      signal?.throwIfAborted();
      const runtime = await options.runtime();
      signal?.throwIfAborted();
      admit();
      if (!lent || purpose === 'setup-probe' || runtimes >= RUNTIMES_MAX)
        throw new Error('Copilot runtime is unavailable.');
      const { account, generation } = lent;
      const host = createCopilotLocalRecipientHost({
        capable: () => runtime.capable(),
        current: isCurrent,
        renewAccessMs: COPILOT_LENT_RENEW_MS,
        start: async (starting) => {
          await runtime.recoverRuntimeReceipts?.();
          starting.throwIfAborted();
          admit();
          return runtime.start(policyKey, starting);
        },
        present: async (handle) => {
          const first = next;
          next = undefined;
          const access = first ?? (await ask(ended.signal));
          if (typeof access === 'string')
            return {
              kind: 'blocked',
              reason:
                access === 'sign_in_expired' ? 'expired' : 'refresh_failed',
            };
          host.recipient.deliver(
            handle,
            access.accessToken,
            access.expiresAtMs,
          );
          return undefined;
        },
        ...(options.rejected && { rejected: options.rejected }),
      });
      runtimes += 1;
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        runtimes -= 1;
        closers.delete(close);
        signal?.removeEventListener('abort', close);
        host.close();
      };
      closers.add(close);
      signal?.addEventListener('abort', close, { once: true });
      try {
        const channel = await openCopilotLocalChannel(
          host,
          {
            head: {
              epoch: generation,
              account: { host: account.host, id: account.id },
              pin: {
                ref: { vaultId: 'desktop-app', entryId: account.id },
                revision: 1,
              },
            },
            authorityGeneration: 0,
            publicationGeneration: 0,
            audience,
            purpose,
            deadline: performance.now() + COPILOT_OPEN_DEADLINE_MS,
          },
          write,
        );
        return {
          ...channel,
          disconnect: (): void => {
            channel.disconnect();
            close();
          },
        };
      } catch {
        close();
        throw new Error('Copilot runtime is unavailable.');
      }
    };

    return createDaemonCopilotConnection({
      policies: options.policies,
      admit,
      open,
      connect,
      held: () => held,
      models,
      close: end,
      ...(options.onTurnFailure && { onTurnFailure: options.onTurnFailure }),
    });
  };

  return {
    reason: async () => {
      if (stopped) return 'sign_in_unread';
      const answer = await lender
        .check(new AbortController().signal)
        .catch(() => undefined);
      if (answer === undefined) return 'sign_in_in_app';
      return answer === 'ready' ? undefined : REFUSED[answer.reason];
    },
    connection,
    stop: () => {
      stopped = true;
      for (const end of Array.from(live)) end();
    },
  };
}

export function daemonCopilotTurnSourceOf(options: {
  readonly signIn: () => Promise<CopilotSignInReason | undefined>;
  readonly lent: Pick<DaemonLentCopilotTurnSource, 'connection'>;
  readonly vault?: DaemonCopilotTurnSource;
}): DaemonCopilotTurnSource {
  const { lent, vault } = options;
  return {
    vaultReason: () => vault?.vaultReason() ?? Promise.resolve(undefined),
    connection: () => {
      let chosen: DaemonCopilotConnection | undefined;
      const using = async <T>(
        use: (connection: DaemonCopilotConnection) => Promise<T>,
      ): Promise<T> => {
        chosen ??=
          vault && (await options.signIn()) !== 'sign_in_in_app'
            ? vault.connection()
            : lent.connection();
        try {
          return await use(chosen);
        } catch (error) {
          if (!vault || !(error instanceof CopilotSignInMovedError))
            throw error;
          chosen.close();
          chosen = vault.connection();
          return use(chosen);
        }
      };
      return {
        open: (given) => using((connection) => connection.open(given)),
        model: (model, given) =>
          using((connection) => connection.model(model, given)),
        assertCurrent: () => {
          if (!chosen) throw new Error(DAEMON_COPILOT_REVOKED);
          chosen.assertCurrent();
        },
        close: () => chosen?.close(),
      };
    },
  };
}
