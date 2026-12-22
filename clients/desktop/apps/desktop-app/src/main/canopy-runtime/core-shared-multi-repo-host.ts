import { randomUUID } from 'node:crypto';
import type {
  CoreOrgProjectMemberMultiRepoCreateParams,
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';
import { getInstallId } from '../lib/install-identity';
import { getOrgProjectMaterialization } from '../lib/org-project-materialization';
import { resolveOrgProjectSetupDestination } from '../lib/org-project-setup-destination';
import { inspectOrgMemberFolderInDaemon } from '../lib/org-member-folder-inspection';
import { NOTHING_CREATED } from '../lib/org-member-multi-repo-create';
import { getOrgMemberMultiRepoCreator } from '../lib/org-member-multi-repo-create-deps';
import { isOrgMemberCodeOperationEligible } from '../lib/org-cowork-binding-deps';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerOpened,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
import { resumeSharedMultiRepoInDaemon } from './electron-daemon-shared-multi-repo-create-access';

type Setup = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.multiRepo.setup' }
>;
type Step = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.multiRepo.memberStep' }
>;
type SetupReply = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'multiRepo.setup' }
>;
type MemberReply = Extract<
  WorkerPipelineOwnerResult,
  { kind: 'multiRepo.memberStep' }
>;

interface Attempt {
  readonly request: CoreOrgProjectMemberMultiRepoCreateParams;
  readonly accountId: string;
  phase: 'initial' | 'adding' | 'added' | 'binding' | 'refused' | 'done';
  addedId?: string;
}

const attempts = new Map<string, Attempt>();

/**
 * One live desktop call owns its native folder choice and any rollback. When
 * the daemon call fails after this attempt added a local workspace, `recover`
 * returns a resumable result for it instead of orphaning it.
 */
export async function withMemberProjectAttempt<T>(
  request: CoreOrgProjectMemberMultiRepoCreateParams,
  send: (attemptId: string) => Promise<T>,
  recover?: (localWorkspaceId: string) => T,
): Promise<T> {
  const accountId = (await getCanopyCloudCredentials()).account?.id;
  if (
    !accountId ||
    !(await isOrgMemberCodeOperationEligible(request.organizationId))
  )
    throw new Error('Organization access is unavailable');
  await ensureMultiRepoOwner();
  const attemptId = randomUUID();
  const attempt: Attempt = { request, accountId, phase: 'initial' };
  attempts.set(attemptId, attempt);
  try {
    return await send(attemptId);
  } catch (error: unknown) {
    if (recover && attempt.addedId && attempt.phase !== 'refused') {
      logMainProcessWarn('[org-member-multi-repo] create did not finish', {
        error,
      });
      return recover(attempt.addedId);
    }
    throw error;
  } finally {
    attempts.delete(attemptId);
  }
}

async function memberStep(
  { attemptId, accountId, step }: Step,
  signal: AbortSignal,
): Promise<MemberReply['outcome']> {
  const attempt = attempts.get(attemptId);
  if (!attempt || attempt.accountId !== accountId)
    throw new Error('Unknown member project request');
  const { request } = attempt;
  const { organizationId, folderPath, localWorkspaceId, privateMemory } =
    request;
  async function check(): ReturnType<typeof getCanopyCloudCredentials> {
    if (!(await isOrgMemberCodeOperationEligible(organizationId)))
      throw new Error('Organization access is unavailable');
    const credentials = await getCanopyCloudCredentials();
    if (
      credentials.account?.id !== accountId ||
      attempts.get(attemptId) !== attempt
    )
      throw new Error('Organization access is unavailable');
    signal.throwIfAborted();
    return credentials;
  }
  await check();
  const { workspace } = getOrgMemberMultiRepoCreator();
  switch (step.kind) {
    case 'create':
    case 'import': {
      if (attempt.phase !== 'initial' || localWorkspaceId !== undefined)
        throw new Error('Invalid project addition');
      attempt.phase = 'adding';
      let workspaceId: string;
      if (
        step.kind === 'create' &&
        folderPath === undefined &&
        step.name === request.name.trim()
      ) {
        workspaceId = await workspace.create(step.name);
      } else if (step.kind === 'import' && folderPath) {
        workspaceId = await workspace.importFolder(folderPath);
      } else throw new Error('Invalid project source');
      attempt.addedId = workspaceId;
      attempt.phase = 'added';
      return { kind: 'added', workspaceId };
    }
    case 'adopt': {
      if (attempt.phase !== 'initial' && attempt.phase !== 'added')
        throw new Error('Invalid project binding');
      attempt.phase = 'binding';
      let expectedId = attempt.addedId ?? localWorkspaceId;
      if (!expectedId && folderPath) {
        const inspection = await inspectOrgMemberFolderInDaemon(
          organizationId,
          folderPath,
        );
        if (inspection.kind === 'multi-repo')
          expectedId = inspection.personalWorkspaceId;
      }
      if (step.workspaceId !== expectedId)
        throw new Error('Invalid project binding');
      const credentialContext = await check();
      const result =
        await getOrgProjectMaterialization().convertMultiRepoWorkspace(
          { organizationId, workspaceId: step.workspaceId },
          {
            memberCreated: true,
            credentialContext,
            beforeMutation: async (): Promise<void> => {
              await check();
            },
            ...(privateMemory !== undefined && { privateMemory }),
          },
        );
      if (!result.ok) {
        attempt.phase = NOTHING_CREATED.includes(result.code)
          ? 'refused'
          : 'done';
        return { kind: 'refused', code: result.code };
      }
      attempt.phase = 'done';
      return {
        kind: 'adopted',
        workspaceId: result.workspaceId,
        organizationProjectId: result.owner.projectId,
      };
    }
    case 'rollback': {
      if (attempt.phase !== 'refused' || !attempt.addedId)
        throw new Error('Invalid project rollback');
      attempt.phase = 'done';
      await workspace.remove(attempt.addedId, {
        sourceRepo: folderPath === undefined,
      });
      return { kind: 'removed' };
    }
  }
}

async function setup(
  { projectId, accountId, deviceId, organizationId }: Setup,
  signal: AbortSignal,
): Promise<SetupReply> {
  const destinationRoot = await resolveOrgProjectSetupDestination();
  const credentials = await getCanopyCloudCredentials();
  if (
    credentials.account?.id !== accountId ||
    (await getInstallId()) !== deviceId ||
    !credentials.organizations?.some((org) => org.id === organizationId)
  )
    throw new Error('The account or desktop changed');
  signal.throwIfAborted();
  const materialization = getOrgProjectMaterialization();
  return new Promise<SetupReply>((resolve, reject) => {
    const unsubscribe = materialization.subscribe((progress): void => {
      if (
        progress.projectId !== projectId ||
        !['ready', 'failed', 'cancelled'].includes(progress.state)
      )
        return;
      close();
      resolve({
        kind: 'multiRepo.setup',
        state:
          progress.state === 'ready'
            ? 'ready'
            : progress.state === 'cancelled'
              ? 'setup-cancelled'
              : progress.errorCode === 'completion-pending'
                ? 'completion-pending'
                : 'setup-failed',
        errorCode: progress.errorCode,
      });
    });
    function close(): void {
      unsubscribe();
      signal.removeEventListener('abort', abort);
    }
    function abort(): void {
      close();
      reject(new Error('Setup observer closed'));
    }
    signal.addEventListener('abort', abort, { once: true });
    void materialization
      .startSetup(projectId, destinationRoot, {
        organizationId,
        accountId,
        deviceId,
      })
      .catch((error: unknown): void => {
        close();
        reject(error instanceof Error ? error : new Error('Setup unavailable'));
      });
  });
}

async function answer(
  { request }: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  if (request.action === 'owner.multiRepo.setup') {
    return { result: { status: 'owner', value: await setup(request, signal) } };
  }
  if (request.action === 'owner.multiRepo.memberStep') {
    return {
      result: {
        status: 'owner',
        value: {
          kind: 'multiRepo.memberStep',
          outcome: await memberStep(request, signal),
        },
      },
    };
  }
  throw new Error('Unknown project setup step');
}

export async function ensureMultiRepoOwner(): Promise<void> {
  setDaemonPipelineOwnerScopeHandler('core:multi-repo', answer);
  await ensureDaemonPipelineOwnerSettlement();
}

let resumeOnOwnerOpen = false;
let resuming: Promise<void> | undefined;

async function resumeOnce(): Promise<void> {
  const credentials = await getCanopyCloudCredentials();
  if (!credentials.account?.id) return;
  await resumeSharedMultiRepoInDaemon();
}

/**
 * The startup sweep must finish before the daemon resumes accepted work. After
 * that, every owner reconnect resumes again, so a daemon restart or an owner
 * epoch lost mid-setup re-drives its accepted creations.
 */
export async function resumeDesktopSharedMultiRepoCreations(): Promise<void> {
  if (!resumeOnOwnerOpen) {
    resumeOnOwnerOpen = true;
    onDaemonPipelineOwnerOpened((): void => {
      resuming ??= resumeOnce()
        .catch((error: unknown): void => {
          logMainProcessWarn('[shared-multi-repo] resume failed', { error });
        })
        .finally((): void => {
          resuming = undefined;
        });
    });
  }
  await resumeOnce();
}
