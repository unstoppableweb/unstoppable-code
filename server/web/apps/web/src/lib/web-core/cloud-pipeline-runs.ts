// ---------------------------------------------------------------------------
// Web core cloud pipeline runs (CAN-6085, plan CP-22): the gate every cloud
// run operation is served behind. Clients offer "Run on: Cloud" only while
// the manifest reports `CORE_PIPELINE_CLOUD_RUN_OPERATIONS` available, so
// they gate on operation availability, never on runtime kind.
//
// The start (CAN-6187, plan CP-37) is the first run operation; CP-21
// (CAN-6214) serves a cloud run's reads, live events and cancel
// (`cloud-run-reads.ts`) and its recovery controls (`cloud-run-controls.ts`).
// A run operation registers here, keyed by its name
// in that list: the map's type makes it serve every name in the list and
// nothing else, and `gated` puts each one behind the `canopy-cloud-pipelines`
// rollout flag before its own predicate.
//
// The run location travels as `scope.targetId` (decision P6). The web core
// refuses every execution target it doesn't serve (`unservedScope`); the
// start serves exactly one, its cloud target. Beside it, `scope.workspaceId`
// names the cloud project whose folder the run executes in, and
// `scope.worktreeId` one of its worktrees (CAN-6672); nothing else in the
// scope is served.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CLOUD_PIPELINE_RUN_TARGET_ID,
  CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS,
  type CloudPipelineRunStartParams,
  type CorePipelineCloudRunOperation,
} from '@canopy/protocol/canopy-core';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import { cloudRunControlOperations } from '@/lib/web-core/cloud-run-controls';
import type { CloudRunAgentChat } from '@/lib/web-core/cloud-run-agent-chat';
import { cloudRunReadOperations } from '@/lib/web-core/cloud-run-reads';
import type { CloudRunStartResult } from '@/lib/web-core/cloud-run-service';
import {
  WEB_CORE_KEYED_META,
  defineWebCoreOperation,
  refuse,
  unservedScope,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const START =
  CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS[
    'core.pipeline.execution.start'
  ];

type StartParams = CloudPipelineRunStartParams & {
  readonly _meta: { readonly idempotencyKey: string };
};

/**
 * The `core.pipeline.execution.start` handler's body. `trusted` is context
 * no wire caller can supply: a cloud chat's agent actions start a run as its
 * agent chat (CAN-6339), after `servedWebCoreOperation` passed the
 * dispatcher's gates for the chat owner's session.
 */
export async function startWebCoreCloudRun(
  session: WebCoreSession,
  params: StartParams,
  trusted: { readonly agent?: CloudRunAgentChat } = {},
): Promise<CloudRunStartResult> {
  const unserved = unservedScope(
    session,
    params.scope,
    ['targetId', 'workspaceId', 'worktreeId'],
    ['targetId'],
  );
  if (unserved !== null) throw unserved;
  const { workspaceId, worktreeId } = params.scope;
  if (worktreeId !== undefined && workspaceId === undefined)
    throw refuse('invalid_argument', 'The scope needs workspaceId.');
  if (
    params.checkout !== undefined &&
    (workspaceId !== undefined || worktreeId !== undefined)
  )
    throw refuse(
      'invalid_argument',
      'A start names a pushed branch or a cloud project, not both.',
    );
  if (params.scope.targetId !== CLOUD_PIPELINE_RUN_TARGET_ID)
    throw refuse(
      'capability_unavailable',
      'This core runs workflows only in the cloud.',
      { code: 'core.pipeline.targetUnavailable' },
    );
  // A wire caller's chat is its own host's (CAN-6391); naming one of this
  // core's projects would make it read as that cloud chat's run.
  if (
    params.chat !== undefined &&
    (await isCloudProject(params.chat.projectId))
  )
    throw refuse(
      'invalid_argument',
      "The start's chat names a cloud project. A cloud chat's runs record their chat themselves.",
    );
  // Loaded lazily: the run service reads this module's flag gate.
  const { webCoreCloudRunService } =
    await import('@/lib/web-core/cloud-run-service');
  return webCoreCloudRunService.start(session, {
    definitionId: params.definitionId,
    owner: params.owner,
    inputs: params.inputs ?? {},
    ...(params.eventName === undefined ? {} : { eventName: params.eventName }),
    ...(params.plan === undefined ? {} : { plan: params.plan }),
    ...(params.task === undefined ? {} : { task: params.task }),
    ...(params.modelChoices === undefined
      ? {}
      : { modelChoices: params.modelChoices }),
    origin: { kind: 'client', sourceId: session.principalId },
    ...(trusted.agent === undefined ? {} : { agent: trusted.agent }),
    ...(params.chat === undefined || trusted.agent !== undefined
      ? {}
      : { callerChat: params.chat }),
    // A pushed branch (CAN-6869) resolves in the run service, after the
    // key's receipt is read.
    ...(params.checkout === undefined ? {} : { checkout: params.checkout }),
    ...(workspaceId === undefined
      ? {}
      : {
          place: {
            projectId: workspaceId,
            ...(worktreeId === undefined ? {} : { worktreeId }),
          },
        }),
    idempotencyKey: params._meta.idempotencyKey,
  });
}

/** Whether `projectId` is a cloud project's id, of any account. */
async function isCloudProject(projectId: string): Promise<boolean> {
  if (!isUuid(projectId)) return false;
  const project = await prisma.cloudWorkspace.findFirst({
    where: { externalId: projectId.toLowerCase() },
    select: { id: true },
  });
  return project !== null;
}

type CloudPipelineRunOperations = Readonly<
  Record<CorePipelineCloudRunOperation, WebCoreDomainOperation>
>;

/** Each operation behind the flag first, then its own predicate, if any. */
function gated(
  operations: CloudPipelineRunOperations,
): Readonly<Record<string, WebCoreDomainOperation>> {
  const entries: [string, WebCoreDomainOperation][] =
    Object.entries(operations);
  return Object.fromEntries(
    entries.map(([name, operation]) => [
      name,
      {
        ...operation,
        available: async (session: WebCoreSession) =>
          (await cloudPipelineRunsEnabled(session)) &&
          (operation.available === undefined ||
            (await operation.available(session))),
      },
    ]),
  );
}

export const WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = gated({
  'core.pipeline.execution.start': defineWebCoreOperation(
    'core.pipeline.execution.start',
    {
      ...START,
      params: START.params.extend(WEB_CORE_KEYED_META),
    },
    async ({ session, params }) => {
      const started = await startWebCoreCloudRun(session, params);
      return {
        operation: started.operation.record,
        statusReason: started.operation.statusReason,
        admission: started.admission,
        replayed: started.replayed,
      };
    },
  ),
  // Loaded lazily: the reads load this module's flag gate.
  ...cloudRunReadOperations(async () =>
    (await import('@/lib/web-core/cloud-run-reads')).webCoreCloudRunReads(),
  ),
  ...cloudRunControlOperations(async () =>
    (
      await import('@/lib/web-core/cloud-run-controls')
    ).webCoreCloudRunControls(),
  ),
});
