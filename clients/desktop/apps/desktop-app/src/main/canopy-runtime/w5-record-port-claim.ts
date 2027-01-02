import { CanopyClientError } from '@canopy/core-client';
import type { W5RecordPortRunner } from '../lib/w5-daemon-record-store';
import { hasDesktopProof, offersOwnerClaim } from './desktop-connection-proof';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

type RecordSession = ElectronDaemonSession<ElectronDaemonClient>;

const CLAIM_BOUND_MS = 5_000;
const CLAIM_AGAIN_MS = 60_000;

export interface W5RecordPortClaimOptions {
  readonly run: W5RecordPortRunner;
  readonly session: (reprobe?: boolean) => Promise<RecordSession>;
  readonly held: () => boolean;
}

interface ClaimAttempt {
  readonly daemon: string;
  readonly deadline: AbortSignal;
  done: Promise<void>;
  again: number;
}

function lacksProof(client: ElectronDaemonClient): boolean {
  return offersOwnerClaim(client) && !hasDesktopProof(client);
}

async function settledBy(
  deadline: AbortSignal,
  work: Promise<unknown>,
): Promise<void> {
  if (deadline.aborted) return;
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      deadline.addEventListener('abort', () => resolve(), { once: true });
    }),
  ]);
}

function cancelledCall(): CanopyClientError {
  return new CanopyClientError({
    kind: 'cancelled',
    message: 'The operation was cancelled.',
    retry: { kind: 'never' },
  });
}

async function unlessCancelled(
  signal: AbortSignal | undefined,
  work: Promise<unknown>,
): Promise<void> {
  if (signal?.aborted) throw cancelledCall();
  let cancel = (): void => undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = (): void => reject(cancelledCall());
  });
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.race([cancelled, work]);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

async function claimDaemon(): Promise<boolean> {
  try {
    const { getDaemonOwnerSession, onDaemonOwnerQuit } =
      await import('./electron-daemon-owner');
    return await Promise.race([
      getDaemonOwnerSession({ reprobe: true }).then(() => true),
      new Promise<boolean>((resolve) => {
        onDaemonOwnerQuit(() => resolve(false));
      }),
    ]);
  } catch {
    return false;
  }
}

export function proveW5RecordPort({
  run,
  session,
  held,
}: W5RecordPortClaimOptions): W5RecordPortRunner {
  let claimed: ClaimAttempt | null = null;
  let replacing: Promise<boolean> | null = null;
  let active = 0;
  let onDrained: (() => void) | null = null;

  const replace = async (): Promise<boolean> => {
    try {
      if (active > 0)
        await new Promise<void>((resolve) => {
          onDrained = resolve;
        });
      onDrained = null;
      const current = await session();
      if (!lacksProof(current.client)) return true;
      await current.close();
      return !lacksProof((await session(true)).client);
    } catch {
      return false;
    } finally {
      replacing = null;
    }
  };

  const claim = async (attempt: ClaimAttempt): Promise<void> => {
    if ((await claimDaemon()) && (await (replacing ??= replace()))) return;
    attempt.again = performance.now() + CLAIM_AGAIN_MS;
  };

  const prove = async (): Promise<void> => {
    let client: ElectronDaemonClient;
    try {
      ({ client } = await session());
      if (!lacksProof(client)) return;
    } catch {
      return;
    }
    const { runtimeId, daemonEpoch } = client.identity;
    const daemon = `${runtimeId}:${daemonEpoch}`;
    if (claimed?.daemon !== daemon || performance.now() >= claimed.again) {
      claimed = {
        daemon,
        deadline: AbortSignal.timeout(CLAIM_BOUND_MS),
        done: Promise.resolve(),
        again: Infinity,
      };
      claimed.done = claim(claimed);
    }
    await settledBy(claimed.deadline, claimed.done);
  };

  return async (call) => {
    if (call.kind === 'instruction' && !held()) await prove();
    while (replacing)
      await unlessCancelled(
        call.kind === 'query' ? call.signal : undefined,
        replacing,
      );
    active += 1;
    try {
      return await run(call);
    } finally {
      active -= 1;
      if (active === 0) onDrained?.();
    }
  };
}
