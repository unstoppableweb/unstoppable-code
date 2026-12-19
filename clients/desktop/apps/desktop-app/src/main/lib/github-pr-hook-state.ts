// Electron main hosts the core-runtime PR state module (CAN-4176 PR 5): it binds
// the module's host names to the main-process implementations and re-exports
// the module, so every importer keeps this path.
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { bindPrStateHost } from '@canopy/core-runtime/node/github/pr-state/host';
import type * as Mirrors from '@canopy/protocol/github-pr-state';
import type { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/desktop-shared/types';
import type * as Shared from '@canopy/desktop-shared/types/github';
import type * as SharedQueue from '@canopy/desktop-shared/lib/pr-merge-queue';
import {
  interpretPrMergeQueueHookSample,
  readPrMergeQueueSnapshot,
} from '@canopy/desktop-shared/lib/pr-merge-queue';
import {
  mkdir,
  promote,
  rename,
  rm,
  writeFile,
} from './github-pr-state-writer';
import { getGitHubPrStateDir, getWorktreeDataDir } from './paths';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { logMainProcessWarn } from './main-process-logging';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const mirrorsMatch: [
  Same<Mirrors.PersistedPrSnapshotFileV1, Shared.PersistedPrSnapshotFileV1>,
  Same<Mirrors.PrTrackingStateFile, Shared.PrTrackingStateFile>,
  Same<Mirrors.GitHubCheckSnapshot, Shared.GitHubCheckSnapshot>,
  Same<Mirrors.GitHubMergeConflictSnapshot, Shared.GitHubMergeConflictSnapshot>,
  Same<Mirrors.PrMergeQueueSnapshot, Shared.PrMergeQueueSnapshot>,
  Same<
    Mirrors.PrMergeQueueHookSampleInput,
    SharedQueue.PrMergeQueueHookSampleInput
  >,
  Same<Mirrors.PrMergeQueueHookSample, SharedQueue.PrMergeQueueHookSample>,
  Same<
    typeof Mirrors.SINGLE_REPO_USAGE_REPO_ID,
    typeof SINGLE_REPO_USAGE_REPO_ID
  >,
] = [true, true, true, true, true, true, true, true];
void mirrorsMatch;

bindPrStateHost({
  platform: hostOperatingSystem(),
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
});

export * from '@canopy/core-runtime/node/github/pr-state/hook-state';
