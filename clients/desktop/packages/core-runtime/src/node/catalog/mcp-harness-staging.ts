import { randomBytes } from 'node:crypto';
import {
  MCP_HARNESS_STAGE_LEASE_TTL_MS,
  type CatalogMcpHarnessInstallParams,
  type CatalogMcpHarnessRetryParams,
  type CatalogMcpHarnessStageParams,
  type McpHarnessStagingFacts,
} from '@canopy/protocol/canopy-core';
import type { McpHarnessInstallState } from '@canopy/protocol/mcp-servers';

// ---------------------------------------------------------------------------
// One Add for every harness, staged on the core (CAN-9911 T14). Two steps:
// `stage` reads the server file, stages each core harness through its session
// adapter and returns the states with a lease bound to the file it read;
// Electron main then re-checks its account fence; `commit` consumes the lease
// and writes the record. A lease is single-use, expires, and is refused when
// the server file changed since the stage. The core holds no account identity:
// main keeps that check, between the two steps.
// ---------------------------------------------------------------------------

/** The harnesses the core stages; Copilot stays with main. */
export type CoreStagedMcpHarness = 'claude' | 'codex' | 'cursor' | 'opencode';

const CORE_STAGED: readonly string[] = [
  'claude',
  'codex',
  'cursor',
  'opencode',
];
const NEEDS_FACTS: readonly string[] = ['cursor', 'opencode'];

export type McpHarnessStates = Partial<
  Record<
    CatalogMcpHarnessInstallParams['targets'][number],
    McpHarnessInstallState
  >
>;

/** What the core reads and stages; the daemon implements it over its data root. */
export interface McpHarnessStagingPort {
  /**
   * Reads the server file, stages each harness for one configuration and
   * answers the states with the digest of the bytes it staged. Throws a
   * TypeError when the server or configuration is gone.
   */
  stage(input: {
    readonly serverId: string;
    readonly configId: string;
    readonly harnesses: readonly CoreStagedMcpHarness[];
    readonly facts: McpHarnessStagingFacts | undefined;
  }): Promise<{ digest: string; states: McpHarnessStates }>;
  /** The digest of the server file as it is now; `undefined` when it is absent. */
  digest(serverId: string): Promise<string | undefined>;
  /**
   * Runs `work` holding the configuration writers' cross-process fence: the
   * lock every MCP server save and delete takes on `mcp-servers/index.json`,
   * in main and in the daemon. A commit holds it from its digest check
   * through record publication, so no save lands in between.
   *
   * Lock order: this fence, then the record file's write lock. No holder of
   * the record lock takes this fence, and no configuration writer takes the
   * record lock while it holds this fence, so the two never wait on each
   * other. `work` must not take this fence again (it is not reentrant).
   */
  withConfigurationFence<T>(work: () => Promise<T>): Promise<T>;
}

/** A lease that is unknown, spent, expired, or whose server file changed. */
export class McpHarnessStageLeaseRefusedError extends Error {
  constructor(
    message = 'This change expired. Reopen this connection and try again.',
  ) {
    super(message);
    this.name = 'McpHarnessStageLeaseRefusedError';
  }
}

export type McpHarnessStagedCommit =
  | {
      readonly kind: 'install';
      readonly params: Omit<CatalogMcpHarnessInstallParams, '_meta'>;
    }
  | {
      readonly kind: 'retry';
      readonly params: Omit<CatalogMcpHarnessRetryParams, '_meta'>;
    };

interface LeaseEntry {
  readonly serverId: string;
  readonly digest: string;
  readonly expiresAt: number;
  readonly commit: McpHarnessStagedCommit;
}

/** Most leases held at once; the oldest is dropped past it. */
export const MCP_HARNESS_STAGE_LEASE_LIMIT = 32;

/** A lease already spent by `take`, carrying the deadline it was issued with. */
export interface McpHarnessClaimedStageLease extends Omit<
  LeaseEntry,
  'expiresAt'
> {
  /** Throws when the lease's lifetime ran out since it was taken. */
  assertLive(): void;
  settled(): void;
}

export interface McpHarnessStageLeases {
  issue(entry: Omit<LeaseEntry, 'expiresAt'>): string;
  /**
   * Spends the lease at once, synchronously, whatever happens next; throws
   * when it cannot be used.
   */
  take(lease: string): McpHarnessClaimedStageLease;
  /** A reconnect can overtake the original commit, even before take(). */
  whenSettled(lease: string): Promise<void>;
}

export function createMcpHarnessStageLeases(options?: {
  readonly now?: () => number;
  readonly ttlMs?: number;
}): McpHarnessStageLeases {
  const now = options?.now ?? ((): number => Date.now());
  const ttl = options?.ttlMs ?? MCP_HARNESS_STAGE_LEASE_TTL_MS;
  const leases = new Map<string, LeaseEntry>();
  // An issued lease may still arrive on the old connection. A claimed
  // lease may still be publishing, even past its admission deadline.
  const publishing = new Set<string>();
  const waiting = new Map<
    string,
    { done: Promise<void>; finish: () => void }
  >();
  const retire = (lease: string): void => {
    leases.delete(lease);
    publishing.delete(lease);
    waiting.get(lease)?.finish();
    waiting.delete(lease);
  };
  const sweep = (at: number): void => {
    for (const [key, entry] of leases) if (entry.expiresAt <= at) retire(key);
  };
  return {
    issue(entry) {
      const at = now();
      sweep(at);
      while (leases.size >= MCP_HARNESS_STAGE_LEASE_LIMIT) {
        const oldest = leases.keys().next().value;
        if (oldest === undefined) break;
        retire(oldest);
      }
      const lease = randomBytes(32).toString('hex');
      leases.set(lease, { ...entry, expiresAt: at + ttl });
      return lease;
    },
    take(lease) {
      const entry = leases.get(lease);
      if (entry === undefined) throw new McpHarnessStageLeaseRefusedError();
      leases.delete(lease);
      const { expiresAt, ...claimed } = entry;
      const assertLive = (): void => {
        if (expiresAt <= now()) throw new McpHarnessStageLeaseRefusedError();
      };
      if (expiresAt <= now()) {
        retire(lease);
        throw new McpHarnessStageLeaseRefusedError();
      }
      publishing.add(lease);
      return { ...claimed, assertLive, settled: () => retire(lease) };
    },
    async whenSettled(lease) {
      const current = waiting.get(lease);
      if (current) return current.done;
      const issued = leases.get(lease);
      if (!issued && !publishing.has(lease)) return;
      // Only a lost reply needs a waiter. If the original request never
      // arrives, stop waiting when the unclaimed lease expires. Once taken,
      // only the writer's finally can release the wait, even past expiry.
      let finish = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        const timer = issued
          ? setTimeout(
              () => {
                if (leases.has(lease)) retire(lease);
              },
              Math.max(0, issued.expiresAt - now()),
            ).unref()
          : undefined;
        finish = (): void => {
          clearTimeout(timer);
          resolve();
        };
      });
      waiting.set(lease, { done, finish });
      return done;
    },
  };
}

function isCoreStaged(harness: string): harness is CoreStagedMcpHarness {
  return CORE_STAGED.includes(harness);
}

/** Checks one stage request; a TypeError is the caller's mistake. */
function plan(params: Omit<CatalogMcpHarnessStageParams, '_meta'>): {
  core: CoreStagedMcpHarness[];
} {
  const core = params.targets.filter(isCoreStaged);
  const mainKeys = Object.keys(params.mainStates);
  if (params.kind === 'retry') {
    if (
      params.targets.length !== 1 ||
      core.length !== 1 ||
      params.pending.length !== 0 ||
      mainKeys.length !== 0 ||
      params.mode !== undefined
    )
      throw new TypeError('A retry stages exactly one core harness.');
  } else {
    for (const key of mainKeys)
      if (
        isCoreStaged(key) ||
        !params.targets.some((target): boolean => target === key)
      )
        throw new TypeError('Main stages only its own target harnesses.');
    for (const harness of params.targets)
      if (!isCoreStaged(harness) && !mainKeys.includes(harness))
        throw new TypeError('Every main-staged target needs its state.');
  }
  if (params.facts === undefined && core.some((h) => NEEDS_FACTS.includes(h)))
    throw new TypeError('Cursor and OpenCode staging need the host facts.');
  return { core };
}

/** Stages one request on the core and issues its lease. */
export async function stageMcpHarnesses(
  port: McpHarnessStagingPort,
  leases: McpHarnessStageLeases,
  params: Omit<CatalogMcpHarnessStageParams, '_meta'>,
): Promise<{ lease: string; states: McpHarnessStates }> {
  const { core } = plan(params);
  const staged = await port.stage({
    serverId: params.serverId,
    configId: params.configId,
    harnesses: core,
    facts: params.facts,
  });
  // Target order, as the record has always been written.
  const states: McpHarnessStates = {};
  for (const harness of params.targets) {
    const state = isCoreStaged(harness)
      ? staged.states[harness]
      : params.mainStates[harness];
    if (state !== undefined) states[harness] = state;
  }
  const retried = core[0];
  const retriedState =
    retried === undefined ? undefined : staged.states[retried];
  if (params.kind === 'retry' && retriedState === undefined)
    throw new TypeError('A retry stages exactly one core harness.');
  const commit: McpHarnessStagedCommit =
    params.kind === 'retry' &&
    retried !== undefined &&
    retriedState !== undefined
      ? {
          kind: 'retry',
          params: {
            serverId: params.serverId,
            harness: retried,
            configId: params.configId,
            startedAt: params.startedAt,
            state: retriedState,
          },
        }
      : {
          kind: 'install',
          params: {
            serverId: params.serverId,
            configId: params.configId,
            ...(params.mode !== undefined ? { mode: params.mode } : {}),
            startedAt: params.startedAt,
            targets: params.targets,
            pending: params.pending,
            states,
          },
        };
  const lease = leases.issue({
    serverId: params.serverId,
    digest: staged.digest,
    commit,
  });
  return { lease, states };
}

/**
 * Spends one lease: synchronously, before the commit waits for anything, so
 * an answered commit never leaves it usable (a fence that fails to open still
 * spends it). Refused at once when it is unknown, spent or expired. `admit`
 * runs once the commit holds the configuration fence: it refuses the lease if
 * its lifetime ran out while the commit waited, or if the server file is not
 * the one staged, and answers what to commit and the same digest check, which
 * the commit runs again under the record writer's lock, so a server file
 * changed while the commit waited is never published.
 */
export function claimMcpHarnessStageLease(
  port: McpHarnessStagingPort,
  leases: McpHarnessStageLeases,
  lease: string,
): {
  settled(): void;
  admit(): Promise<{
    commit: McpHarnessStagedCommit;
    assertStaged: () => Promise<void>;
  }>;
} {
  const entry = leases.take(lease);
  const assertStaged = async (): Promise<void> => {
    if ((await port.digest(entry.serverId)) !== entry.digest)
      throw new McpHarnessStageLeaseRefusedError(
        'The saved configuration changed. Reopen this connection.',
      );
    entry.assertLive();
  };
  return {
    settled: () => entry.settled(),
    admit: async () => {
      entry.assertLive();
      await assertStaged();
      return { commit: entry.commit, assertStaged };
    },
  };
}
