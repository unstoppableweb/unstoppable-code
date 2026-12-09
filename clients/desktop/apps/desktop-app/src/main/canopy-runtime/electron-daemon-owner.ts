import { setTimeout as sleep } from 'node:timers/promises';
import { app } from 'electron';
import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { probeCanopyDaemon } from '@canopy/core-client/node';
import type { OperationLedgerTransport } from '@canopy/core-runtime/node/operations';
import {
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  MUTATION_FENCE_GRANTS,
  OPERATION_LEDGER_GRANTS,
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonHost,
  peekElectronDaemonHost,
} from './electron-daemon-access';
import {
  createElectronDaemonConnectionService,
  type ElectronDaemonConnectionService,
  type ElectronDaemonSession,
} from './electron-daemon-connection';
import { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID } from './daemon-owner-identity';

/*
 * Electron main's daemon owner session (CAN-5771, CAN-5095): a leased
 * connection that proves this process spawned the running daemon, over which
 * Electron main settles that daemon's host requests. It never spawns a
 * daemon and makes no runtime reads; those stay on the interface session.
 */

export { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID };

/**
 * What the owner session calls on the daemon: the lease, runtime reads, the
 * host request channel, its mutation fences (CAN-4730 E2-G) and the
 * daemon's write activity (CAN-4730 E2 2b).
 */
export const ELECTRON_DAEMON_OWNER_DEFINITIONS = {
  queries: {
    ...CORE_TRANSPORT_QUERY_DEFINITIONS,
    // Only over the owner connection (CAN-6986 L3): the ledger's internal
    // reads and writes, where the daemon holds it, until E1 (CAN-4729).
    ...CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  },
  instructions: {
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
    ...CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
    'worker.pipeline.hostRequest.respond':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.hostRequest.respond'
      ],
    // Only over the owner connection (CAN-7523): the daemon serves the
    // import to its proven owner alone, until E1 (CAN-4729).
    'core.pipeline.definition.import':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.import'
      ],
    // CAN-7991: typing only. The preferences document's owner writes
    // (`core.config.document.own`); no daemon serves them until the
    // CAN-5722 flip, so the manifest refuses each call.
    'core.config.document.ownerUpdate':
      CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
        'core.config.document.ownerUpdate'
      ],
    'core.config.loadError.acknowledge':
      CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
        'core.config.loadError.acknowledge'
      ],
  },
  streams: {
    'worker.pipeline.hostRequests':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.hostRequests'],
    ...CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
    ...CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  },
};
type D = typeof ELECTRON_DAEMON_OWNER_DEFINITIONS;
export type ElectronDaemonOwnerClient = CanopyClient<
  D['queries'],
  D['instructions'],
  D['streams']
>;

const ownerUnavailableErrors = new WeakSet<object>();

function ownerUnavailable(): CanopyClientError {
  const error = new CanopyClientError({
    kind: 'failed_precondition',
    message: "This app is not the background service's owner.",
    retry: { kind: 'never' },
  });
  ownerUnavailableErrors.add(error);
  return error;
}

/** Whether `error` means this app may not be the running daemon's owner. */
export function isDaemonOwnerUnavailable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ownerUnavailableErrors.has(error)
  );
}

/**
 * CAN-6986: how long a takeover waits for a quitting owner. Past either bound
 * it gives up with `ownerStillRunning`, and later attempts try once without
 * waiting until one succeeds.
 */
export const OWNER_CLAIM_RETRY = {
  delayMs: 2_000,
  attempts: 15,
  budgetMs: 30_000,
} as const;
let claimExhausted = false;

/** Shown when the daemon's owner is another app that is still running. */
function ownerStillRunning(): CanopyClientError {
  const error = new CanopyClientError({
    kind: 'failed_precondition',
    message:
      'Another app window still owns the background service. Quit it, then try again.',
    retry: { kind: 'never' },
  });
  ownerUnavailableErrors.add(error);
  return error;
}

function claimRetryable(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    (error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive ||
      error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown)
  );
}

/**
 * CAN-6986: this app did not spawn the running daemon, so it takes over from
 * that daemon's dead owner. The daemon checks the user and process from the
 * socket. A running or unknown owner is retried within OWNER_CLAIM_RETRY;
 * anything else, and a daemon that does not offer the takeover, means not the
 * owner.
 */
async function claimOwnership(
  trusted: Awaited<ReturnType<typeof getElectronDaemonHost>>,
  signal: AbortSignal,
): Promise<void> {
  const { claim, connectClaim } = trusted.owner;
  if (!claim || !connectClaim) throw ownerUnavailable();
  const found = await probeCanopyDaemon({
    dataRootHash: trusted.launch.dataRootHash,
    ports: trusted.launch.ports,
    signal,
    connect: (endpoint, setup) =>
      connectClaim({
        endpoint,
        ...setup,
        clientName: 'desktop',
        clientVersion: app.getVersion(),
      }),
    dispose: (late) => late.close(),
  });
  if (found.kind !== 'live') throw ownerUnavailable();
  const client = found.value;
  try {
    if (!client.manifest.has('operations', 'core.runtime.claimOwner'))
      throw ownerUnavailable();
    const attempts = claimExhausted ? 1 : OWNER_CLAIM_RETRY.attempts;
    const deadline = Date.now() + OWNER_CLAIM_RETRY.budgetMs;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await claim(signal, async (secret) => {
          await client.instruction('core.runtime.claimOwner', { secret });
        });
        claimExhausted = false;
        break;
      } catch (error) {
        if (!claimRetryable(error)) throw error;
        // A transient miss of our own daemon: it was ours all along.
        if (await trusted.owner.isSpawnedDaemon(signal)) break;
        if (
          attempt >= attempts ||
          Date.now() + OWNER_CLAIM_RETRY.delayMs > deadline
        ) {
          claimExhausted = true;
          throw ownerStillRunning();
        }
        await sleep(OWNER_CLAIM_RETRY.delayMs, undefined, { signal });
      }
    }
  } catch (error) {
    // A refused user or claim is final; transport failures stay retryable.
    if (
      error instanceof CanopyClientError &&
      (error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused ||
        error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState)
    )
      ownerUnavailableErrors.add(error);
    throw error;
  } finally {
    await client.close();
  }
  if (!(await trusted.owner.isSpawnedDaemon(signal))) throw ownerUnavailable();
}

let service:
  | ElectronDaemonConnectionService<ElectronDaemonOwnerClient>
  | undefined;
let disposed = false;
// Main's own session, as CAN-5086's workflow route holds its own: no
// renderer document owns it, so it lives until quit.
const owner = new AbortController();

function ownerService(): ElectronDaemonConnectionService<ElectronDaemonOwnerClient> {
  service ??= createElectronDaemonConnectionService<ElectronDaemonOwnerClient>({
    enabled: !disposed,
    authorityId: async () => (await getElectronDaemonHost()).authorityId,
    // An owner failure is no background-service warning, so the session
    // reports no reachability and rides no shared observers.
    lease: {
      label: 'Workflow host steps',
      interactive: false,
      foreground: false,
    },
    attach: async (signal): Promise<ElectronDaemonOwnerClient> => {
      const trusted = await getElectronDaemonHost();
      if (!(await trusted.owner.isSpawnedDaemon(signal)))
        await claimOwnership(trusted, signal);
      try {
        // Attach only, as W5's attach-only path: the owner session never
        // spawns a daemon.
        const found = await probeCanopyDaemon({
          dataRootHash: trusted.launch.dataRootHash,
          ports: trusted.launch.ports,
          signal,
          connect: (endpoint, setup) =>
            trusted.owner.connect({
              endpoint,
              ...setup,
              clientName: 'desktop',
              clientVersion: app.getVersion(),
              definitions: ELECTRON_DAEMON_OWNER_DEFINITIONS,
            }),
          dispose: (late) => late.close(),
        });
        if (found.kind !== 'live') throw ownerUnavailable();
        return found.value;
      } catch (error) {
        // The daemon refused the proof: this app is not its owner.
        if (
          error instanceof CanopyClientError &&
          error.payload.kind === 'unauthenticated'
        )
          ownerUnavailableErrors.add(error);
        throw error;
      }
    },
  });
  return service;
}

/** True once this process has spawned a daemon, so it may be that daemon's owner. */
export function isDaemonPipelineOwnerPossible(): boolean {
  return peekElectronDaemonHost()?.owner.hasSpawned() === true;
}

/**
 * The owner session's client (CAN-5771, CAN-5095): a leased connection that
 * proved this process spawned the running daemon. Throws a `CanopyClientError`
 * for which `isDaemonOwnerUnavailable` is true when it did not.
 */
export async function getDaemonPipelineOwnerClient(): Promise<ElectronDaemonOwnerClient> {
  return (await getDaemonOwnerSession()).client;
}

export async function replaceDaemonOwnerConnection(
  stale: OperationLedgerTransport,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const current = (await getDaemonOwnerSession()).client;
  if (!signal.aborted && current === stale) await current.close();
}

/** The owner session itself, for observers of its lease (split-lock fences). */
export async function getDaemonOwnerSession(): Promise<
  ElectronDaemonSession<ElectronDaemonOwnerClient>
> {
  const { authorityId } = await getElectronDaemonHost();
  return await ownerService().get(
    {
      principalId: 'electron-main',
      clientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
      authorityId,
      interfaceKind: 'desktop',
      grants: [
        WORKER_PIPELINE_GRANTS.host,
        MUTATION_FENCE_GRANTS.publish,
        OPERATION_LEDGER_GRANTS.owner,
      ],
    },
    owner.signal,
  );
}

/**
 * Aborts once the owner is disposed at quit, so anything watching the owner
 * session stops with it (CAN-4730 E2-G's split-lock fence publisher).
 */
export function daemonOwnerLifetime(): AbortSignal {
  return owner.signal;
}

/** Closes the owner session; quit and tests. */
export async function disposeDaemonPipelineOwner(): Promise<void> {
  disposed = true;
  owner.abort();
  const current = service;
  service = undefined;
  await current?.dispose();
}
