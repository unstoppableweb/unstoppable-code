import { backgroundExecutionDeniedMessage } from '@canopy/execution-engine/lib/automation-context-copy';
import type {
  PipelineOwnershipPort,
  PipelineOwnershipWorktreeTarget,
} from '@canopy/execution-engine/node/pipelines/executor';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import { PipelineHostRefusal } from '@canopy/execution-engine/pipelines/host-actions';
import { isTopLevelGlobalRun } from '@canopy/execution-engine/node/pipelines/executor';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { getStoredPipelinePathWithSource } from '@canopy/execution-engine/pipelines/store-read';
import {
  PIPELINE_NOW_OWNED_ERROR_CODE,
  PIPELINE_NOW_OWNED_MESSAGE,
  type Pipeline,
  type PipelineExecutionInitiator,
  type PipelineExecutionScope,
  type ResolvedPipelineExecutionTarget,
} from '@canopy/execution-engine/types/pipeline';
import type { ProjectOwnerContext } from '@canopy/desktop-shared/types';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  decideSameOwnerAccess,
  resolveProjectSavedOwner,
  type ProjectOwnerTarget,
  type ResolvedProjectOwner,
} from '../lib/project-owner';
import {
  backgroundExecutionContextEnabled,
  captureBackgroundExecutionContext,
  resolveBackgroundTargetContext,
} from '../services/background-execution-context';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { pairedProjectRefusal } from '../automations/paired-schedule-limit';
import type { PipelineHostTarget } from './host-task-resolution';
import {
  isPipelineLocalMetadataReadable,
  readPipelineLocalMetadata,
  readUserPipelineMetadata,
  type PipelineLocalMetadata,
} from './pipeline-local-metadata-store';
import {
  metadataUpdateLanded,
  updateUserPipelineMetadata,
} from './pipeline-local-metadata-client';

export async function selectedOwnerContext(): Promise<string> {
  if (!backgroundExecutionContextEnabled()) return 'personal';
  return (await captureBackgroundExecutionContext()) ?? 'personal';
}

export function isLocalUserPipeline(pipelineId: string): boolean {
  const stored = getStoredPipelinePathWithSource(pipelineId);
  return stored.success && stored.data?.source === 'user';
}

export async function getUserPipelineOwner(
  pipelineId: string,
): Promise<string> {
  const metadata = await readUserPipelineMetadata(pipelineId, 'ownership');
  if (!metadata)
    throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
  return resolveUserPipelineOwner(pipelineId, metadata.owner);
}

export async function getUserPipelineOwnerAndMetadata(
  pipelineId: string,
): Promise<{ owner: string; previous: PipelineLocalMetadata }> {
  const metadata = await readUserPipelineMetadata(pipelineId);
  if (!metadata)
    throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
  return {
    owner: await resolveUserPipelineOwner(pipelineId, metadata.owner),
    previous: metadata,
  };
}

async function resolveUserPipelineOwner(
  pipelineId: string,
  stored: string | undefined,
): Promise<string> {
  if (stored !== undefined) return stored;
  const owner = await selectedOwnerContext();
  await bindUnownedUserPipeline(pipelineId, owner);
  return owner;
}

export async function bindUnownedUserPipeline(
  pipelineId: string,
  requestedOwner: string,
): Promise<void> {
  const context = parseWorkspaceContext(requestedOwner);
  if (!context)
    throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
  const owner = serializeWorkspaceContext(context);
  const result = await updateUserPipelineMetadata(pipelineId, [
    { kind: 'bindOwnerIfAbsent', owner },
  ]);
  if (!metadataUpdateLanded(result) || result.entry?.owner === undefined)
    throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
  const confirmed = parseWorkspaceContext(result.entry.owner);
  if (!confirmed || !isSameWorkspaceContext(context, confirmed))
    throw new PipelineNowOwnedError();
}

type OwnerResult = { owner: string } | { refusal: string };

type ExecutionOwnerResult =
  | { owner: string; bindUserPipelineId?: string }
  | { refusal: string; code?: typeof PIPELINE_NOW_OWNED_ERROR_CODE };

export class PipelineNowOwnedError extends Error {
  readonly code = PIPELINE_NOW_OWNED_ERROR_CODE;

  constructor() {
    super(PIPELINE_NOW_OWNED_MESSAGE);
    this.name = 'PipelineNowOwnedError';
  }
}

export const CHOOSE_RUN_OWNER_MESSAGE = 'Choose an owner for this run.';
export const RUN_OWNER_UNAVAILABLE_MESSAGE =
  "That owner isn't available. Choose another owner.";

export function isAcceptableRequestedOwner(requestedOwner: string): boolean {
  const parsed = parseWorkspaceContext(requestedOwner);
  if (parsed === null) return false;
  return backgroundExecutionContextEnabled() || parsed.kind === 'personal';
}

export function readUserPipelineLocalRunOwner(
  pipelineId: string,
): string | undefined {
  if (!isPipelineLocalMetadataReadable())
    throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
  return readPipelineLocalMetadata({
    type: 'stored',
    source: 'user',
    value: pipelineId,
  }).owner;
}

async function accountHasOrganizations(): Promise<boolean> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return service.getState().organizations.length > 0;
}

async function resolvePersonGlobalOwner(
  requestedOwner: string | undefined,
  userPipelineId: string | undefined,
): Promise<ExecutionOwnerResult> {
  if (
    requestedOwner !== undefined &&
    !isAcceptableRequestedOwner(requestedOwner)
  )
    return { refusal: RUN_OWNER_UNAVAILABLE_MESSAGE };
  if (!backgroundExecutionContextEnabled()) return { owner: 'personal' };
  let saved: string | undefined;
  if (userPipelineId !== undefined) {
    const metadata = await readUserPipelineMetadata(
      userPipelineId,
      'ownership',
    );
    if (!metadata)
      return {
        refusal: backgroundExecutionDeniedMessage('unknown-provenance'),
      };
    saved = metadata.owner;
  }
  const requested =
    requestedOwner === undefined
      ? undefined
      : parseWorkspaceContext(requestedOwner);
  if (saved !== undefined) {
    const stored = parseWorkspaceContext(saved);
    if (requested && (!stored || !isSameWorkspaceContext(requested, stored)))
      return {
        refusal: PIPELINE_NOW_OWNED_MESSAGE,
        code: PIPELINE_NOW_OWNED_ERROR_CODE,
      };
    return { owner: saved };
  }
  if (!requested) return { refusal: CHOOSE_RUN_OWNER_MESSAGE };
  const chosen =
    requested.kind !== 'personal' || (await accountHasOrganizations());
  return {
    owner: serializeWorkspaceContext(requested),
    ...(userPipelineId === undefined || !chosen
      ? {}
      : { bindUserPipelineId: userPipelineId }),
  };
}

export interface ExecutionOwnerRequest {
  explicit: string | undefined;
  captured: string | undefined;
  scope: PipelineExecutionScope | undefined;
  parentExecutionId: string | undefined;
  projectId: string | undefined;
  worktreeId: string | undefined;
  target?: ResolvedPipelineExecutionTarget;
  userPipelineId: string | undefined;
  person?: { requestedOwner: string | undefined };
}

export async function resolveExecutionOwnerContext(
  request: ExecutionOwnerRequest,
): Promise<ExecutionOwnerResult> {
  if (request.explicit !== undefined) return { owner: request.explicit };
  const topLevelGlobal = isTopLevelGlobalRun({
    scope: request.scope,
    parentExecutionId: request.parentExecutionId,
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    target: request.target,
  });
  if (request.person !== undefined && topLevelGlobal)
    return await resolvePersonGlobalOwner(
      request.person.requestedOwner,
      request.userPipelineId,
    );
  if (!backgroundExecutionContextEnabled()) return { owner: 'personal' };
  if (request.userPipelineId !== undefined && topLevelGlobal) {
    const metadata = await readUserPipelineMetadata(
      request.userPipelineId,
      'ownership',
    );
    if (!metadata)
      return {
        refusal: backgroundExecutionDeniedMessage('unknown-provenance'),
      };
    return {
      owner: await resolveUserPipelineOwner(
        request.userPipelineId,
        metadata.owner,
      ),
    };
  }
  if (!request.projectId) {
    return { owner: request.captured ?? (await selectedOwnerContext()) };
  }
  const saved = await resolveProjectSavedOwner({
    projectId: request.projectId,
    ...(request.worktreeId ? { worktreeId: request.worktreeId } : {}),
  });
  if (saved.kind === 'unknown')
    return { refusal: backgroundExecutionDeniedMessage('unknown-provenance') };
  if (saved.kind === 'none') return { owner: 'personal' };
  return { owner: serializeWorkspaceContext(saved) };
}

export async function agentPipelineOwnerContext(target: {
  projectId: string;
  worktreeId?: string;
}): Promise<OwnerResult> {
  if (!backgroundExecutionContextEnabled()) return { owner: 'personal' };
  const saved = await resolveProjectSavedOwner(target);
  if (saved.kind === 'unknown')
    return { refusal: backgroundExecutionDeniedMessage('unknown-provenance') };
  if (saved.kind === 'none') return { owner: await selectedOwnerContext() };
  return { owner: serializeWorkspaceContext(saved) };
}

export function pipelineHostCallerOwner(
  executionContext: string | undefined,
): ProjectOwnerContext | { kind: 'unknown' } {
  return (
    parseWorkspaceContext(executionContext ?? 'personal') ?? {
      kind: 'unknown',
    }
  );
}

async function isPersonalProjectLinkedToCaller(
  caller: ResolvedProjectOwner,
  target: ProjectOwnerTarget,
): Promise<boolean> {
  if (caller.kind !== 'organization') return false;
  try {
    const resolved = await resolveBackgroundTargetContext(target, caller);
    return resolved.matches && resolved.targetOwner.kind === 'personal';
  } catch {
    return false;
  }
}

type SameOwnerTargetAccess = 'allowed' | 'hidden' | 'unknown';

async function sameOwnerTargetAccess(
  executionContext: string | undefined,
  target: ProjectOwnerTarget,
): Promise<SameOwnerTargetAccess> {
  const caller: ResolvedProjectOwner =
    pipelineHostCallerOwner(executionContext);
  const decision = await decideSameOwnerAccess(caller, target);
  switch (decision.kind) {
    case 'allowed':
      return 'allowed';
    case 'hidden':
      return (await isPersonalProjectLinkedToCaller(caller, target))
        ? 'allowed'
        : 'hidden';
    case 'caller_owner_unknown':
    case 'target_owner_unknown':
      return 'unknown';
  }
}

function projectHiddenMessage(projectId: string): string {
  return `Project \`${projectId}\` isn't available to this pipeline`;
}

function projectUncheckedMessage(projectId: string): string {
  return `Project \`${projectId}\` can't be checked right now. Try again.`;
}

async function sameOwnerTargetError(
  executionContext: string | undefined,
  target: ProjectOwnerTarget,
): Promise<string | null> {
  switch (await sameOwnerTargetAccess(executionContext, target)) {
    case 'allowed':
      return null;
    case 'hidden':
      return projectHiddenMessage(target.projectId);
    case 'unknown':
      return projectUncheckedMessage(target.projectId);
  }
}

export async function assertPipelineHostTargetOwner(
  caller: PipelineHostActionCaller,
  target: PipelineHostTarget,
): Promise<void> {
  if (target.kind === 'bot') return;
  const refused = await pairedProjectRefusal(
    caller.initiator,
    target.projectId,
  );
  if (refused !== null) throw new PipelineHostRefusal('not_found', refused);
  const access = await sameOwnerTargetAccess(caller.executionContext, {
    projectId: target.projectId,
    ...(target.taskId !== undefined ? { worktreeId: target.taskId } : {}),
  });
  switch (access) {
    case 'allowed':
      return;
    case 'hidden':
      throw new PipelineHostRefusal(
        'not_found',
        projectHiddenMessage(target.projectId),
      );
    case 'unknown':
      throw new PipelineHostRefusal(
        'owner_context_unavailable',
        projectUncheckedMessage(target.projectId),
      );
  }
}

export async function assertRunPipelineTargetOwner(args: {
  executionContext: string | undefined;
  initiator?: PipelineExecutionInitiator | undefined;
  target: PipelineOwnershipWorktreeTarget | ResolvedPipelineExecutionTarget;
}): Promise<void> {
  if (args.target.scope !== 'worktree') return;
  const refused = await pairedProjectRefusal(
    args.initiator,
    args.target.workspace_id,
  );
  if (refused !== null) throw new Error(refused);
  const error = await sameOwnerTargetError(args.executionContext, {
    projectId: args.target.workspace_id,
    worktreeId: args.target.worktree_id,
  });
  if (error !== null) throw new Error(error);
}

function isLiteral(value: string): boolean {
  return !value.includes('${{');
}

const HOST_STEP_PROJECT_INPUTS: Readonly<Record<string, readonly string[]>> = {
  'builtin/move-to-group': ['project_id'],
  'builtin/create-worktree': ['project_id', 'workspace_id'],
  'builtin/create-project-entry': ['project_id'],
  'builtin/send-agent-message': ['project_id'],
  'builtin/wait-for-agent-reply': ['project_id'],
};

function literalHostStepProject(step: {
  uses?: string;
  with?: Record<string, unknown>;
}): string | undefined {
  const inputs = step.uses ? HOST_STEP_PROJECT_INPUTS[step.uses] : undefined;
  if (!inputs) return undefined;
  for (const name of inputs) {
    const value = step.with?.[name];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed && isLiteral(trimmed)) return trimmed;
  }
  return undefined;
}

export async function validatePipelineOwnerTargetsOnSave(
  pipeline: Pipeline,
  ownerContext: string,
): Promise<string | null> {
  let normalized: ReturnType<typeof normalizePipeline>;
  try {
    normalized = normalizePipeline(pipeline);
  } catch {
    return null;
  }
  if (!normalized.scope.includes('global')) return null;
  for (const job of Object.values(normalized.jobs)) {
    for (const step of job.steps) {
      const hostProject = literalHostStepProject(step);
      if (hostProject !== undefined) {
        const error = await sameOwnerTargetError(ownerContext, {
          projectId: hostProject,
        });
        if (error !== null) return error;
      }
      const target = step.target;
      if (target?.scope !== 'worktree' || !isLiteral(target.workspace_id))
        continue;
      const worktreeId =
        'id' in target.worktree && isLiteral(target.worktree.id)
          ? target.worktree.id
          : undefined;
      const error = await sameOwnerTargetError(ownerContext, {
        projectId: target.workspace_id,
        ...(worktreeId ? { worktreeId } : {}),
      });
      if (error !== null) return error;
    }
  }
  return null;
}

export function createDesktopPipelineOwnershipPort(): PipelineOwnershipPort {
  return {
    authorizeTarget: assertRunPipelineTargetOwner,
    readAgentAuthor: (locator) => {
      const author = readPipelineLocalMetadata(locator).agentAuthor;
      if (author === undefined) return undefined;
      const { turnOrigin, ...rest } = author;
      void turnOrigin;
      return rest;
    },
  };
}
