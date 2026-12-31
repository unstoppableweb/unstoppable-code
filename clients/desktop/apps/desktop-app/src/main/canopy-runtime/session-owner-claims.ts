import type { BackgroundServiceOwnerRefusal } from '@canopy/desktop-shared/lib/background-service-status';
import { hasDesktopProof, offersOwnerClaim } from './desktop-connection-proof';
import type { ElectronDaemonConnectionOptions } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type * as DaemonOwner from './electron-daemon-owner';

type Attach = ElectronDaemonConnectionOptions<ElectronDaemonClient>['attach'];

export const SESSION_CLAIM_WAIT_MS = 2_500;
export const SESSION_CLAIM_AGAIN_MS = 60_000;
export const OTHER_OWNER_EXIT_CHECK_MS = 5_000;

const REPLACE_THEIR_OWN_CONNECTION: ReadonlySet<string> = new Set([
  'electron-main:chat-events',
  'electron-main:pipelines',
]);
const CARRY_RUNNING_COMMANDS: ReadonlySet<string> = new Set([
  'electron-main:scripts',
  'electron-main:terminals',
  'electron-main:worktree-setup-cancel',
]);
const RECORD_CONNECTION = 'electron-main:w5-records:';

export function reconnectsForDesktopProof(
  client: ElectronDaemonClient,
  clientInstanceId: string,
): boolean {
  return (
    clientInstanceId.startsWith('electron-main:') &&
    !clientInstanceId.startsWith(RECORD_CONNECTION) &&
    !REPLACE_THEIR_OWN_CONNECTION.has(clientInstanceId) &&
    !CARRY_RUNNING_COMMANDS.has(clientInstanceId) &&
    offersOwnerClaim(client) &&
    !hasDesktopProof(client)
  );
}

type OwnerModule = Pick<
  typeof DaemonOwner,
  | 'getDaemonOwnerSession'
  | 'isDaemonOwnerClaimUnsupported'
  | 'isDaemonOwnerQuitting'
  | 'onDaemonOwnerClaimed'
  | 'onDaemonOwnerQuit'
  | 'otherDaemonOwner'
  | 'otherDaemonOwnerStillRuns'
>;

export interface SessionOwnerClaimPorts {
  readonly owner: () => Promise<OwnerModule>;
  readonly claimedHere: (signal: AbortSignal) => Promise<boolean>;
  readonly reconnectUnproven: () => void;
  readonly show: (refusal: BackgroundServiceOwnerRefusal | undefined) => void;
}

export interface SessionOwnerClaims {
  beforeSession(attach: Attach): Attach;
  stop(): void;
}

interface ClaimAttempt {
  readonly daemon: string;
  readonly deadline: AbortSignal;
  readonly done: Promise<boolean>;
  claimed: boolean;
  again: number;
}

function daemonOf({ identity }: ElectronDaemonClient): string {
  return `${identity.runtimeId}:${identity.daemonEpoch}`;
}

function claimedBefore(
  end: AbortSignal,
  attempt: ClaimAttempt,
): Promise<boolean> {
  return new Promise((resolve) => {
    const answer = (): void => {
      end.removeEventListener('abort', answer);
      resolve(attempt.claimed);
    };
    if (end.aborted) return answer();
    end.addEventListener('abort', answer, { once: true });
    void attempt.done.then(answer);
  });
}

export function createSessionOwnerClaims(
  ports: SessionOwnerClaimPorts,
): SessionOwnerClaims {
  let attempt: ClaimAttempt | undefined;
  let stopped = false;
  let ownerExitCheck: ReturnType<typeof setInterval> | undefined;
  let stopListening: (() => void) | undefined;

  const stopOwnerExitCheck = (): void => {
    clearInterval(ownerExitCheck);
    ownerExitCheck = undefined;
  };

  const settled = (): void => {
    attempt = undefined;
    stopOwnerExitCheck();
    ports.show(undefined);
  };

  const onClaimed = (): void => {
    if (attempt) attempt.claimed = true;
    stopOwnerExitCheck();
    ports.show(undefined);
    setImmediate(() => {
      if (!stopped) ports.reconnectUnproven();
    });
  };

  const claimOnceOwnerExits = (owner: OwnerModule, daemon: string): void => {
    stopOwnerExitCheck();
    const check = setInterval(() => {
      void owner.otherDaemonOwnerStillRuns().then((runs) => {
        if (runs || ownerExitCheck !== check) return;
        stopOwnerExitCheck();
        attempt = begin(daemon);
      });
    }, OTHER_OWNER_EXIT_CHECK_MS);
    check.unref();
    ownerExitCheck = check;
  };

  const showOtherOwner = (
    owner: OwnerModule,
    daemon: string,
    asked: number,
  ): boolean => {
    const other = owner.otherDaemonOwner(asked);
    if (!other) return false;
    ports.show('another_app');
    if (other.pid !== null) claimOnceOwnerExits(owner, daemon);
    return true;
  };

  const explain = (
    owner: OwnerModule,
    daemon: string,
    asked: number,
    error: unknown,
  ): void => {
    if (stopped || owner.isDaemonOwnerQuitting()) return;
    if (showOtherOwner(owner, daemon, asked)) return;
    ports.show(
      owner.isDaemonOwnerClaimUnsupported(error)
        ? 'not_offered'
        : 'not_confirmed',
    );
  };

  const claim = async (
    daemon: string,
    deadline: AbortSignal,
  ): Promise<boolean> => {
    const owner = await ports.owner();
    stopListening ??= owner.onDaemonOwnerClaimed(onClaimed);
    const asked = performance.now();
    const showWhileWaiting = (): void => {
      if (!stopped && !owner.isDaemonOwnerQuitting())
        showOtherOwner(owner, daemon, asked);
    };
    deadline.addEventListener('abort', showWhileWaiting, { once: true });
    try {
      return await Promise.race([
        owner.getDaemonOwnerSession({ reprobe: true }).then(() => true),
        new Promise<boolean>((resolve) => {
          owner.onDaemonOwnerQuit(() => resolve(false));
        }),
      ]);
    } catch (error) {
      explain(owner, daemon, asked, error);
      return false;
    } finally {
      deadline.removeEventListener('abort', showWhileWaiting);
    }
  };

  function begin(daemon: string): ClaimAttempt {
    const deadline = AbortSignal.timeout(SESSION_CLAIM_WAIT_MS);
    const started: ClaimAttempt = {
      daemon,
      deadline,
      claimed: false,
      again: Infinity,
      done: claim(daemon, deadline)
        .catch((): false => {
          ports.show('not_confirmed');
          return false;
        })
        .then((claimed) => {
          if (claimed) started.claimed = true;
          else claimAgainLater(started);
          return claimed;
        }),
    };
    return started;
  }

  function claimAgainLater(made: ClaimAttempt): void {
    made.again = performance.now() + SESSION_CLAIM_AGAIN_MS;
  }

  const currentAttempt = (daemon: string): ClaimAttempt => {
    const waitsForOwnerExit = ownerExitCheck !== undefined;
    if (
      attempt?.daemon === daemon &&
      (waitsForOwnerExit || performance.now() < attempt.again)
    )
      return attempt;
    if (attempt?.daemon !== daemon) settled();
    return (attempt = begin(daemon));
  };

  const explainMissingClaim = async (signal: AbortSignal): Promise<void> => {
    const claimed = await ports.claimedHere(signal).catch(() => true);
    if (!claimed && !stopped) ports.show('not_offered');
  };

  return {
    beforeSession:
      (attach) =>
      async (signal, ...callbacks) => {
        const client = await attach(signal, ...callbacks);
        if (hasDesktopProof(client)) {
          settled();
          return client;
        }
        if (stopped) return client;
        if (!offersOwnerClaim(client)) {
          await explainMissingClaim(signal);
          return client;
        }
        const made = currentAttempt(daemonOf(client));
        const end = AbortSignal.any([made.deadline, signal]);
        if (!(await claimedBefore(end, made)) || signal.aborted) return client;
        await client.close();
        const reconnected = await attach(signal, ...callbacks);
        if (hasDesktopProof(reconnected)) settled();
        else {
          made.claimed = false;
          claimAgainLater(made);
        }
        return reconnected;
      },
    stop(): void {
      stopped = true;
      stopOwnerExitCheck();
      stopListening?.();
    },
  };
}
