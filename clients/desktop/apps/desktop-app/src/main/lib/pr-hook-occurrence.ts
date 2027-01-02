import { pullRequestHookCause } from '@canopy/core-runtime/node/initiated-work/hook-run-cause';
import type { HookRunCause } from '@canopy/protocol/canopy-core';
import type { PersistedPrSnapshotFileV1 } from '@canopy/desktop-shared/types/github';

export {
  prHookOccurrenceKey,
  prHookOccurrencePullRequest,
} from '@canopy/core-runtime/node/github/pr-hook-occurrence';

export function prHookCause(
  snapshot: PersistedPrSnapshotFileV1,
  triggerName: string,
): HookRunCause {
  return pullRequestHookCause(
    { repository: snapshot.repository.fullName, number: snapshot.pr.number },
    triggerName,
  );
}
