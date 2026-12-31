import type {
  WorkerAgentHostRequestKind,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { DaemonAgentWorker } from './agent-host-worker';
import type { DaemonSelfCustody } from './agent-self-custody';
import {
  DaemonStandInLoginRefusedError,
  type DaemonTurnCredentialAttestOptions,
  type DaemonTurnCredentials,
} from './chat-turn-credentials';

export interface DaemonAgentStandIn {
  readonly custody: DaemonSelfCustody;
  readonly active: () => boolean;
  readonly isStillSignedIn: (signIn: string) => Promise<boolean>;
}

export const DAEMON_STAND_IN_KINDS: ReadonlySet<WorkerAgentHostRequestKind> =
  new Set<WorkerAgentHostRequestKind>([
    'helper.policy.check',
    'helper.route.resolve',
    'helper.route.release',
    'owner.app.isPackaged',
    'owner.model.default',
    'owner.model.invocation',
    'owner.model.routing',
  ]);

export const DAEMON_STAND_IN_TURN_KINDS: ReadonlySet<WorkerAgentHostRequestKind> =
  new Set<WorkerAgentHostRequestKind>([
    'owner.turnCredential.attest',
    'owner.turnCredential.release',
  ]);

const namesAnotherPayer = (
  options: DaemonTurnCredentialAttestOptions | undefined,
): boolean =>
  options?.chatRouting !== undefined ||
  options?.subscriptionBillingOverride === true ||
  options?.insteadOfCredits === true ||
  (options?.executionContext !== undefined &&
    options.executionContext !== 'personal');

export function joinTurnCredentials(
  app: DaemonTurnCredentials,
  daemon: DaemonTurnCredentials,
  {
    standsIn,
    isStillSignedIn,
  }: {
    readonly standsIn: () => boolean;
    readonly isStillSignedIn: DaemonAgentStandIn['isStillSignedIn'];
  },
): DaemonTurnCredentials {
  const boundAttempts = new Set<string>();
  return {
    servesBilling: () => app.servesBilling?.() === true,
    async attest(binding, options) {
      const { attemptRef } = binding;
      if (boundAttempts.has(attemptRef))
        return { ok: false, reason: 'run_bound' };
      const here = standsIn();
      if (here && (options?.signIn === undefined || namesAnotherPayer(options)))
        return {
          ok: false,
          reason: 'route_unsupported',
          unsure: 'unanswered',
        };
      const [asked, other] = here ? [daemon, app] : [app, daemon];
      const outcome = await asked.attest(binding, options);
      if (!outcome.ok) return outcome;
      if (boundAttempts.has(attemptRef)) {
        asked.discardUnbound(attemptRef, outcome.attestationId);
        return { ok: false, reason: 'run_bound' };
      }
      const older = other.unbound(attemptRef);
      if (older) other.discardUnbound(attemptRef, older.attestationId);
      return here ? { ...outcome, bySelf: true } : outcome;
    },
    attestDelegate: async (binding, options) =>
      (await app.attestDelegate?.(binding, options)) ?? {
        ok: false,
        reason: 'owner_unavailable',
      },
    discardUnbound(attemptRef, attestationId) {
      app.discardUnbound(attemptRef, attestationId);
      daemon.discardUnbound(attemptRef, attestationId);
    },
    unbound: (attemptRef) =>
      daemon.unbound(attemptRef) ?? app.unbound(attemptRef),
    forRun: (turnRunId) => daemon.forRun(turnRunId) ?? app.forRun(turnRunId),
    holdLease: (turnRunId) => app.holdLease?.(turnRunId),
    wrap(worker): DaemonAgentWorker {
      const byApp = app.wrap(worker);
      const requireSender = async ({
        turnRunId,
      }: WorkerAgentTurnRunParams): Promise<void> => {
        const signIn = daemon.forRun(turnRunId)?.signIn;
        if (signIn === undefined || !(await isStillSignedIn(signIn)))
          throw new DaemonStandInLoginRefusedError();
      };
      const byDaemon = daemon.wrap({
        ...worker,
        async bindTurn(params, attempt, signal, sink) {
          await requireSender(params);
          const run = await worker.bindTurn(params, attempt, signal, sink);
          try {
            await requireSender(params);
          } catch (error) {
            void run.result.catch(() => undefined);
            run.revoke();
            throw error;
          }
          return run;
        },
      });
      return {
        ...worker,
        async bindTurn(params, attempt, signal, sink) {
          const { attemptRef } = attempt;
          const here = daemon.unbound(attemptRef) !== undefined;
          const vouched = here ? byDaemon : byApp;
          if (!here && !app.unbound(attemptRef))
            return vouched.bindTurn(params, attempt, signal, sink);
          boundAttempts.add(attemptRef);
          try {
            const run = await vouched.bindTurn(params, attempt, signal, sink);
            void run.result
              .catch(() => undefined)
              .finally(() => boundAttempts.delete(attemptRef));
            return run;
          } catch (error) {
            boundAttempts.delete(attemptRef);
            throw error;
          }
        },
      };
    },
    size: () => app.size() + daemon.size(),
    close() {
      app.close();
      daemon.close();
    },
  };
}
