import { randomUUID } from 'node:crypto';
import type { CoreOrgMemberMultiRepoDeps } from '@canopy/core-runtime/node/org-projects/member-multi-repo-create';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import type { SharedMultiRepoSetupPort } from '@canopy/core-runtime/node/workspace/shared-multi-repo-create-daemon';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';

type MemberRequest = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.multiRepo.memberStep' }
>;
type SetupRequest = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.multiRepo.setup' }
>;

/** The materializer can clone several repositories under a 15 minute claim. */
const SETUP_TIMEOUT_MS = 30 * 60_000;

async function raise(
  owner: PipelineOwnerChannel | undefined,
  request: MemberRequest | SetupRequest,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<WorkerPipelineOwnerResult> {
  signal.throwIfAborted();
  if (
    !owner?.ownerSubscribed() ||
    !owner.broker.servesOwner(
      request.action,
      WORKER_PIPELINE_OWNER_SERVED_REVISIONS[request.action],
    )
  ) {
    throw new Error('The project setup owner is unavailable.');
  }
  // An outstanding mutation must never be replayed to a replacement owner.
  const lost = new AbortController();
  const unsubscribe = owner.onOwnerEpochEnd(() => lost.abort());
  try {
    const { result } = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: 'core:multi-repo',
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + timeoutMs).toISOString(),
        request,
      },
      AbortSignal.any([signal, lost.signal, AbortSignal.timeout(timeoutMs)]),
    );
    if (result.status !== 'owner') throw new Error('Project setup failed.');
    return result.value;
  } finally {
    unsubscribe();
  }
}

export function sharedProjectSetup(
  owner: PipelineOwnerChannel | undefined,
): SharedMultiRepoSetupPort['setup'] {
  return async (_caller, journal) => {
    const { projectId, organizationId } = journal.status;
    if (!projectId)
      return { state: 'setup-failed', errorCode: 'invalid-destination' };
    const reply = await raise(
      owner,
      {
        action: 'owner.multiRepo.setup',
        accountId: journal.accountId,
        deviceId: journal.deviceId,
        organizationId,
        projectId,
      },
      new AbortController().signal,
      SETUP_TIMEOUT_MS,
    );
    if (reply.kind !== 'multiRepo.setup')
      throw new Error('Unexpected setup result.');
    return { state: reply.state, errorCode: reply.errorCode };
  };
}

export function memberProjectEffects(
  owner: PipelineOwnerChannel | undefined,
  attemptId: string | undefined,
  account: () => string | undefined,
): Pick<CoreOrgMemberMultiRepoDeps, 'workspace' | 'materialization'> {
  async function run(
    step: MemberRequest['step'],
    signal: AbortSignal,
  ): Promise<
    Extract<
      WorkerPipelineOwnerResult,
      { kind: 'multiRepo.memberStep' }
    >['outcome']
  > {
    const accountId = account();
    if (!attemptId || !accountId)
      throw new Error('Missing member creation identity.');
    const reply = await raise(
      owner,
      { action: 'owner.multiRepo.memberStep', attemptId, accountId, step },
      signal,
      120_000,
    );
    if (reply.kind !== 'multiRepo.memberStep')
      throw new Error('Unexpected member creation result.');
    return reply.outcome;
  }
  async function add(
    step: MemberRequest['step'],
    signal: AbortSignal,
  ): Promise<string> {
    const outcome = await run(step, signal);
    if (outcome.kind !== 'added')
      throw new Error('The workspace was not added.');
    return outcome.workspaceId;
  }
  return {
    workspace: {
      create: (name, signal) => add({ kind: 'create', name }, signal),
      importFolder: (_path, signal) => add({ kind: 'import' }, signal),
      remove: async (_id, _options, signal) => {
        const outcome = await run({ kind: 'rollback' }, signal);
        if (outcome.kind !== 'removed')
          throw new Error('Workspace rollback failed.');
      },
    },
    materialization: {
      adoptMultiRepoWorkspace: async ({ workspaceId }, _options, signal) => {
        const outcome = await run({ kind: 'adopt', workspaceId }, signal);
        if (outcome.kind === 'refused')
          return { ok: false, code: outcome.code };
        if (outcome.kind !== 'adopted' || outcome.workspaceId !== workspaceId)
          throw new Error('Unexpected project binding.');
        return {
          ok: true,
          workspaceId,
          organizationProjectId: outcome.organizationProjectId,
        };
      },
    },
  };
}
