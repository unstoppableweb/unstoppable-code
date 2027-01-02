import { randomBytes } from 'node:crypto';
import {
  MCP_HARNESS_STAGE_LEASE_TTL_MS,
  type CatalogMcpHarnessInstallParams,
  type CatalogMcpHarnessRetryParams,
  type CatalogMcpHarnessStageParams,
  type McpHarnessStagingFacts,
} from '@canopy/protocol/canopy-core';
import type { McpHarnessInstallState } from '@canopy/protocol/mcp-servers';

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

export interface McpHarnessStagingPort {
  stage(input: {
    readonly serverId: string;
    readonly configId: string;
    readonly harnesses: readonly CoreStagedMcpHarness[];
    readonly facts: McpHarnessStagingFacts | undefined;
  }): Promise<{ digest: string; states: McpHarnessStates }>;
  digest(serverId: string): Promise<string | undefined>;
  withConfigurationFence<T>(work: () => Promise<T>): Promise<T>;
}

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

export const MCP_HARNESS_STAGE_LEASE_LIMIT = 32;

export interface McpHarnessClaimedStageLease extends Omit<
  LeaseEntry,
  'expiresAt'
> {
  assertLive(): void;
  settled(): void;
}

export interface McpHarnessStageLeases {
  issue(entry: Omit<LeaseEntry, 'expiresAt'>): string;
  take(lease: string): McpHarnessClaimedStageLease;
  whenSettled(lease: string): Promise<void>;
}

export function createMcpHarnessStageLeases(): McpHarnessStageLeases {
  const leases = new Map<string, LeaseEntry>();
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
      const at = Date.now();
      sweep(at);
      while (leases.size >= MCP_HARNESS_STAGE_LEASE_LIMIT) {
        const oldest = leases.keys().next().value;
        if (oldest === undefined) break;
        retire(oldest);
      }
      const lease = randomBytes(32).toString('hex');
      leases.set(lease, {
        ...entry,
        expiresAt: at + MCP_HARNESS_STAGE_LEASE_TTL_MS,
      });
      return lease;
    },
    take(lease) {
      const entry = leases.get(lease);
      if (entry === undefined) throw new McpHarnessStageLeaseRefusedError();
      leases.delete(lease);
      const { expiresAt, ...claimed } = entry;
      const assertLive = (): void => {
        if (expiresAt <= Date.now())
          throw new McpHarnessStageLeaseRefusedError();
      };
      if (expiresAt <= Date.now()) {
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
      let finish = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        const timer = issued
          ? setTimeout(
              () => {
                if (leases.has(lease)) retire(lease);
              },
              Math.max(0, issued.expiresAt - Date.now()),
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
