import {
  CORE_INITIATED_WORK_HOOK_RUN_CAUSE_KIND,
  HookRunCauseSchema,
  type HookRunCause,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';

import type { OperationServicePort } from '../operations/service';

export type CausedHookRun = Pick<
  OperationRecord,
  'operationId' | 'origin' | 'owner' | 'scope'
>;

const CAUSE_READ_LIMIT = 10;

export function pullRequestHookCause(
  pullRequest: { readonly repository: string; readonly number: number },
  triggerName: string,
): HookRunCause {
  return {
    kind: 'pullRequestEvent',
    triggerName,
    repository: pullRequest.repository,
    number: pullRequest.number,
  };
}

export async function recordHookRunCause(
  operations: Pick<OperationServicePort, 'admitInitiatedRuns'>,
  run: CausedHookRun,
  cause: HookRunCause,
): Promise<void> {
  await operations.admitInitiatedRuns({
    runs: [
      {
        request: {
          kind: CORE_INITIATED_WORK_HOOK_RUN_CAUSE_KIND,
          parentOperationId: run.operationId,
          origin: {
            kind: run.origin.kind,
            sourceId: run.origin.sourceId,
            context: HookRunCauseSchema.parse(cause),
          },
          owner: run.owner,
          scope: run.scope,
        },
        finishAs: { status: 'completed' },
      },
    ],
  });
}

export async function readHookRunCause(
  operations: Pick<OperationServicePort, 'list'>,
  runOperationId: string,
): Promise<HookRunCause | null> {
  const { items } = await operations.list({
    parentOperationId: runOperationId,
    kinds: [CORE_INITIATED_WORK_HOOK_RUN_CAUSE_KIND],
    limit: CAUSE_READ_LIMIT,
  });
  const causes = items.map((item) =>
    HookRunCauseSchema.safeParse(item.origin.context),
  );
  const first = causes[0];
  if (!first?.success) return null;
  const saved = stableStringify(first.data);
  return causes.every(
    (cause) => cause.success && stableStringify(cause.data) === saved,
  )
    ? first.data
    : null;
}
