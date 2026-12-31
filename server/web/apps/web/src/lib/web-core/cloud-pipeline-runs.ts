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
  if (
    params.chat !== undefined &&
    (await isCloudProject(params.chat.projectId))
  )
    throw refuse(
      'invalid_argument',
      "The start's chat names a cloud project. A cloud chat's runs record their chat themselves.",
    );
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
  ...cloudRunReadOperations(async () =>
    (await import('@/lib/web-core/cloud-run-reads')).webCoreCloudRunReads(),
  ),
  ...cloudRunControlOperations(async () =>
    (
      await import('@/lib/web-core/cloud-run-controls')
    ).webCoreCloudRunControls(),
  ),
});
