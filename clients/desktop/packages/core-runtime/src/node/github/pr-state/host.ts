// The names the PR state module takes from its host. Electron main binds them
// once at start; until then each throws, so a missing binding fails loudly.
import type { GitHubPrStateWriter } from '../pr-state-store';
import type {
  PrMergeQueueHookSample,
  PrMergeQueueHookSampleInput,
  PrMergeQueueSnapshot,
} from '@canopy/protocol/github-pr-state';
import type { UsageMetricEvent } from '@canopy/protocol/observability';

export interface PrStateHost {
  mkdir: GitHubPrStateWriter['mkdir'];
  writeFile: GitHubPrStateWriter['writeFile'];
  rename: GitHubPrStateWriter['rename'];
  rm: GitHubPrStateWriter['rm'];
  promote: GitHubPrStateWriter['promote'];
  getGitHubPrStateDir: (
    workspaceId: string,
    worktreeId: string,
    repoStorageKey: string,
  ) => string;
  getWorktreeDataDir: (workspaceId: string, worktreeId: string) => string;
  getExecutionObservabilityIngest: () => {
    recordUsageMetricEvent: (event: UsageMetricEvent) => unknown;
  };
  logMainProcessWarn: (message: string, ...rest: unknown[]) => void;
  interpretPrMergeQueueHookSample: (
    input: PrMergeQueueHookSampleInput,
  ) => PrMergeQueueHookSample;
  readPrMergeQueueSnapshot: (
    value: unknown,
  ) => PrMergeQueueSnapshot | undefined;
  /** Host platform for staged rename retries. */
  platform: string | null;
  /** Optional retry backoff delay override for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class PrStateHostUnboundError extends Error {
  constructor(name: string) {
    super(`PR state host is not bound: ${name}`);
    this.name = 'PrStateHostUnboundError';
  }
}

const unbound = (name: string) => (): never => {
  throw new PrStateHostUnboundError(name);
};

export let mkdir: PrStateHost['mkdir'] = unbound('mkdir');
export let writeFile: PrStateHost['writeFile'] = unbound('writeFile');
export let rename: PrStateHost['rename'] = unbound('rename');
export let rm: PrStateHost['rm'] = unbound('rm');
export let promote: PrStateHost['promote'] = unbound('promote');
export let getGitHubPrStateDir: PrStateHost['getGitHubPrStateDir'] = unbound(
  'getGitHubPrStateDir',
);
export let getWorktreeDataDir: PrStateHost['getWorktreeDataDir'] =
  unbound('getWorktreeDataDir');
export let getExecutionObservabilityIngest: PrStateHost['getExecutionObservabilityIngest'] =
  unbound('getExecutionObservabilityIngest');
export let logMainProcessWarn: PrStateHost['logMainProcessWarn'] =
  unbound('logMainProcessWarn');
export let interpretPrMergeQueueHookSample: PrStateHost['interpretPrMergeQueueHookSample'] =
  unbound('interpretPrMergeQueueHookSample');
export let readPrMergeQueueSnapshot: PrStateHost['readPrMergeQueueSnapshot'] =
  unbound('readPrMergeQueueSnapshot');
export let renamePlatform: PrStateHost['platform'];
export let renameSleep: PrStateHost['sleep'];

let boundHost: PrStateHost | null = null;

export function isPrStateHostBound(): boolean {
  return boundHost !== null;
}

export function bindPrStateHost(host: PrStateHost): void {
  if (boundHost === host) return;
  if (boundHost)
    throw new Error('PR state host is already bound to another host');
  boundHost = host;
  ({
    mkdir,
    writeFile,
    rename,
    rm,
    promote,
    getGitHubPrStateDir,
    getWorktreeDataDir,
    getExecutionObservabilityIngest,
    logMainProcessWarn,
    interpretPrMergeQueueHookSample,
    readPrMergeQueueSnapshot,
    platform: renamePlatform,
    sleep: renameSleep,
  } = host);
}
