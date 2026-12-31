import { dirname } from 'node:path';
import {
  projectBackgroundWorkspaceTarget,
  type BackgroundWorkspaceTarget,
} from './workspace-owner-projection';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  isAddressableSharedPipelineRemoteId,
  parseSharedPipelineLocalId,
} from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import type { createBackgroundCapabilityResolver } from './background-capability-context';
import type { ExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import type { getStoredPipelineBySource } from '@canopy/execution-engine/pipelines/store-read';
import {
  pipelineContextResources,
  localPipelineContextResources,
  type PipelineContextLocation,
} from '@canopy/desktop-shared/node/background-execution-context';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import type { ChildPipelineAuthorization } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { backgroundExecutionDeniedMessage } from '@canopy/desktop-shared/node/background-execution-context';
import {
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  authorizePipelineContextResources,
  type PipelineContextResource,
} from '@canopy/desktop-shared/node/background-execution-context';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { createResourceInstallReceiptsStore } from '../lib/resource-install-receipts';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import type {
  ResourceContextDecision,
  ResourceContextInput,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  recordedOwnershipChange,
  type WorkspaceOwnershipChange,
} from './background-execution-rebinding';
import type {
  AutomationAction,
  AutomationsListResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  automationContextRefusalMessage,
  workspaceContextDisplayLabel,
  type AutomationContextRefusalAction,
  type BackgroundContextMismatchDetails,
} from '@canopy/execution-engine/lib/automation-context-copy';
import {
  isGlobalPipelineAutomationAction,
  resolveAutomationPipelineTarget,
} from '@canopy/desktop-shared/lib/automation-pipeline-target';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

export function backgroundExecutionContextEnabled(): boolean {
  return organizationProjectsAvailable();
}

export async function captureBackgroundExecutionContext(): Promise<
  string | undefined
> {
  if (!backgroundExecutionContextEnabled()) return undefined;
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return serializeWorkspaceContext(service.getState().context);
}

export async function resolveBackgroundWorkspaceTarget(
  projectId: string,
  worktreeId?: string,
): Promise<BackgroundWorkspaceTarget> {
  if (isBotProjectId(projectId))
    return {
      workspaceOwner: { kind: 'personal' },
      linkedPersonalCandidate: false,
      ownershipTransferred: false,
      privateMemory: false,
      memoryMalformed: false,
    };
  let workspaceId = projectId;
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    if (!worktreeId)
      throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
    workspaceId = resolveCoworkWorkspaceId(worktreeId);
  }
  const { readWorkspaceConfigDetailed } =
    await import('../lib/workspace-persistence');
  const read = await readWorkspaceConfigDetailed(workspaceId);
  return projectBackgroundWorkspaceTarget(read);
}

export async function resolveBackgroundWorkspaceContext(
  projectId: string,
  worktreeId?: string,
): Promise<string> {
  const target = await resolveBackgroundWorkspaceTarget(projectId, worktreeId);
  return serializeWorkspaceContext(target.workspaceOwner);
}

export function persistedPipelineContextResources(
  state: ExecutionState | null,
  lookup: typeof getStoredPipelineBySource,
): PipelineContextResource[] {
  if (!state) return [{ owner: undefined }];
  const location: PipelineContextLocation = {
    cwd: state.cwd,
    repoPath: state.repo_path,
    pipelineId: state.pipeline_id,
    pipelineFileDir: state.pipeline_file_dir,
    pipelinePreferenceLocator: state.pipeline_preference_locator,
    pluginCollectionPreferences: state.plugin_collection_preferences,
    modelAliasPreferences: state.model_alias_preferences,
    resolvedPluginCollections: state.resolved_plugin_collections,
    preferencesResolved: true,
  };
  const locator = state.pipeline_preference_locator;
  if (locator?.type === 'file')
    return localPipelineContextResources(state.pipeline_snapshot, {
      ...location,
      pipelineFileDir: dirname(locator.value),
    });
  if (locator?.type === 'shared') {
    const parsed = parseSharedPipelineLocalId(`shared:${locator.value}`);
    if (
      parsed?.serverId === CANOPY_CLOUD_SERVER_ID &&
      isAddressableSharedPipelineRemoteId(parsed.remoteId) &&
      (!state.shared_pipeline_source ||
        (state.shared_pipeline_source.serverId === parsed.serverId &&
          state.shared_pipeline_source.remoteId === parsed.remoteId))
    ) {
      const resources = pipelineContextResources(
        state.pipeline_snapshot,
        undefined,
        location,
      );
      resources[0] = {
        owner: undefined,
        requiresHostAuthorization: true,
        capabilities: { sharedPipeline: { remoteId: parsed.remoteId } },
      };
      return resources;
    }
  }
  if (locator?.type === 'stored' && locator.source === 'curated') {
    if (
      state.curated_pipeline_source &&
      `curated:${state.curated_pipeline_source.key}` === locator.value &&
      (locator.contentHash === undefined ||
        state.curated_pipeline_source.contentHash === locator.contentHash)
    )
      return pipelineContextResources(
        state.pipeline_snapshot,
        { type: 'system' },
        location,
      );
  }
  if (
    locator?.type === 'shared' ||
    (locator?.type === 'stored' && locator.source === 'curated') ||
    (!locator && parseSharedPipelineLocalId(state.pipeline_id))
  )
    return pipelineContextResources(
      state.pipeline_snapshot,
      undefined,
      location,
    );
  if (
    locator?.type === 'stored' &&
    (locator.source === 'bundled' || locator.source === 'user')
  ) {
    const stored = lookup(locator.source, locator.value);
    if (stored.success && stored.data)
      return pipelineContextResources(
        state.pipeline_snapshot,
        stored.data.info.owner ??
          (locator.source === 'bundled'
            ? { type: 'system' }
            : locator.source === 'user'
              ? { shareScope: 'private' }
              : undefined),
        location,
        stored.data.info.remoteId ?? stored.data.info.id,
      );
  }
  return pipelineContextResources(
    state.pipeline_snapshot,
    undefined,
    location,
    state.pipeline_id,
  );
}

export interface BackgroundTargetContext {
  matches: boolean;
  target: NonNullable<ResourceContextInput['target']>;
  targetOwner: WorkspaceContext;
  ownershipTransferred: boolean;
}

export async function resolveBackgroundTargetContext(
  destination: { projectId: string; worktreeId?: string },
  context: WorkspaceContext,
  workspaceTarget?: Pick<
    Awaited<ReturnType<typeof resolveBackgroundWorkspaceTarget>>,
    'workspaceOwner' | 'linkedPersonalCandidate' | 'ownershipTransferred'
  >,
): Promise<BackgroundTargetContext> {
  if (isBotProjectId(destination.projectId))
    return {
      matches: true,
      target: { workspaceOwner: context, linkedOrganizationIds: [] },
      targetOwner: context,
      ownershipTransferred: false,
    };
  const { workspaceOwner, linkedPersonalCandidate, ownershipTransferred } =
    workspaceTarget ??
    (await resolveBackgroundWorkspaceTarget(
      destination.projectId,
      destination.worktreeId,
    ));
  const { resolveWorkspaceTarget } = await import('./workspace-target');
  const target = await resolveWorkspaceTarget(destination.projectId, {
    workspaceOwner,
    linkedPersonalCandidate,
    ...(context.kind === 'organization'
      ? { organizationId: context.organizationId }
      : {}),
  });
  const matches =
    (context.kind === 'personal' &&
      target.workspaceOwner.kind === 'personal') ||
    (context.kind === 'organization' &&
      ((target.workspaceOwner.kind === 'organization' &&
        target.workspaceOwner.organizationId === context.organizationId) ||
        (target.workspaceOwner.kind === 'personal' &&
          target.linkedOrganizationIds.includes(context.organizationId))));
  return {
    matches,
    target,
    targetOwner: target.workspaceOwner,
    ownershipTransferred,
  };
}

export async function authorizeBackgroundExecution(
  executionContext: string | undefined,
  resources: readonly PipelineContextResource[],
  destination?:
    | { scope: 'global' }
    | { projectId: string; worktreeId?: string },
  authorizations?: ChildPipelineAuthorization[],
): Promise<ResourceContextDecision> {
  return decideBackgroundAccess(
    executionContext,
    resources,
    destination,
    authorizations,
    'execute',
  );
}

export function authorizeBackgroundRead(
  executionContext: string | undefined,
  resources: readonly PipelineContextResource[],
  destination: { scope: 'global' } | { projectId: string; worktreeId?: string },
): Promise<ResourceContextDecision> {
  return decideBackgroundAccess(
    executionContext,
    resources,
    destination,
    undefined,
    'read',
  );
}

async function decideBackgroundAccess(
  executionContext: string | undefined,
  resources: readonly PipelineContextResource[],
  destination:
    | { scope: 'global' }
    | { projectId: string; worktreeId?: string }
    | undefined,
  authorizations: ChildPipelineAuthorization[] | undefined,
  purpose: 'read' | 'execute',
): Promise<ResourceContextDecision> {
  if (!backgroundExecutionContextEnabled()) return { allow: true };
  try {
    if (!destination) return { allow: false, reason: 'unknown-provenance' };
    const context: WorkspaceContext | null =
      executionContext === undefined
        ? { kind: 'personal' }
        : parseWorkspaceContext(executionContext);
    if (!context) return { allow: false, reason: 'unsupported-target' };
    let target: ResourceContextInput['target'];
    if (!('scope' in destination)) {
      const { WorkspaceTargetResolutionError } =
        await import('./workspace-target');
      let resolved: BackgroundTargetContext;
      try {
        resolved = await resolveBackgroundTargetContext(destination, context);
      } catch (error) {
        if (error instanceof WorkspaceTargetResolutionError)
          return {
            allow: false,
            reason: error.reason,
            ...(error.transient ? { transient: true } : {}),
          };
        throw error;
      }
      if (!resolved.matches)
        return { allow: false, reason: 'context-mismatch' };
      target = resolved.target;
    }
    const { getResourceContextPolicyService } =
      await import('./resource-context-policy-service');
    const decide = async (
      resource: PipelineContextResource,
    ): Promise<ResourceContextDecision> => {
      let provenance = resource.provenance;
      if (resource.storedPipelineId) {
        const account = await readCanopyCloudAccountWithStatus();
        const accountId =
          account.status === 'ok' ? account.entry?.account?.id : undefined;
        if (!accountId && resource.requiresHostAuthorization)
          return account.status === 'ok'
            ? { allow: false, reason: 'unknown-provenance' }
            : { allow: false, reason: 'unknown-provenance', transient: true };
        if (accountId)
          provenance = await createResourceInstallReceiptsStore(accountId).find(
            'pipelines',
            resource.storedPipelineId,
          );
      }
      return getResourceContextPolicyService().decide(
        {
          resource: {
            owner: resource.owner,
            ...(provenance ? { provenance } : {}),
            ...(resource.subject ? { subject: resource.subject } : {}),
          },
          target,
          invocation: {
            mode: 'background',
            context,
            executionContext,
          },
        },
        { recordDenial: purpose === 'execute' },
      );
    };
    let resolveCapabilities:
      | ReturnType<typeof createBackgroundCapabilityResolver>
      | undefined;
    const decideCapabilities = async (
      capabilities: NonNullable<PipelineContextResource['capabilities']>,
    ): Promise<ResourceContextDecision> => {
      resolveCapabilities ??= (
        await import('./background-capability-context')
      ).createBackgroundCapabilityResolver(decide);
      return resolveCapabilities(capabilities);
    };
    const definitions: readonly PipelineContextResource[] = resources.length
      ? resources
      : [{ owner: undefined }];
    if (purpose === 'read') {
      for (const resource of definitions) {
        if (resource.childPipeline || resource.unsupportedTarget)
          return { allow: false, reason: 'unsupported-target' };
        const installedAutomation = resource.capabilities?.installedAutomation;
        if (resource.capabilities && !installedAutomation)
          return { allow: false, reason: 'unknown-provenance' };
        const decision = installedAutomation
          ? await decideCapabilities({ installedAutomation })
          : await decide(resource);
        if (!decision.allow) return decision;
      }
      return { allow: true };
    }
    return await authorizePipelineContextResources(
      definitions,
      (resource) =>
        resource.capabilities
          ? decideCapabilities(resource.capabilities)
          : decide(resource),
      new Set(),
      authorizations,
    );
  } catch (error) {
    const { isTransientCanopyCloudFailure } =
      await import('../canopy-cloud/client');
    return isTransientCanopyCloudFailure(error)
      ? { allow: false, reason: 'unknown-provenance', transient: true }
      : { allow: false, reason: 'unknown-provenance' };
  }
}

export function automationActionDestination(
  action: AutomationAction,
): { projectId: string; worktreeId?: string } | null {
  switch (action.type) {
    case 'worktree_prompt':
    case 'worktree_session_prompt':
      return { projectId: action.workspaceId };
    case 'worktree_pipeline': {
      const target = resolveAutomationPipelineTarget(action);
      if (!target || target.kind === 'global') return null;
      return target.kind === 'task'
        ? { projectId: target.workspaceId, worktreeId: target.taskId }
        : { projectId: target.workspaceId };
    }
    case 'standalone_prompt':
      return { projectId: resolveCoworkWorkspaceId(action.chatProjectId) };
    case 'pipeline_execution_resume':
      return action.projectId
        ? {
            projectId: action.projectId,
            ...(action.worktreeId ? { worktreeId: action.worktreeId } : {}),
          }
        : null;
    case 'app_advisor_prompt':
      return null;
  }
}

export function backgroundDestinationWorkspaceId(destination: {
  projectId: string;
  worktreeId?: string;
}): string | null {
  if (isBotProjectId(destination.projectId)) return null;
  if (destination.projectId === STANDALONE_CHAT_PROJECT_ID)
    return destination.worktreeId
      ? resolveCoworkWorkspaceId(destination.worktreeId)
      : null;
  return destination.projectId;
}

export async function resolveMovedTargetOwnershipChange(
  action: AutomationAction,
  executionContext: string | undefined,
): Promise<WorkspaceOwnershipChange | null> {
  const destination = automationActionDestination(action);
  const workspaceId = destination
    ? backgroundDestinationWorkspaceId(destination)
    : null;
  if (!workspaceId) return null;
  const { readWorkspaceConfigDetailed } =
    await import('../lib/workspace-persistence');
  const read = await readWorkspaceConfigDetailed(workspaceId);
  if (read.authority !== 'ok' || read.ownerMalformed) return null;
  const change = recordedOwnershipChange(workspaceId, read.config);
  if (
    !change ||
    (executionContext ?? 'personal') !== serializeWorkspaceContext(change.from)
  )
    return null;
  return (await accountMayRunIn(change.to)) ? change : null;
}

export async function accountMayRunIn(
  context: WorkspaceContext,
): Promise<boolean> {
  if (context.kind === 'personal') return true;
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return service
    .getState()
    .organizations.some(
      (organization) => organization.id === context.organizationId,
    );
}

export async function automationBindingContext(
  destination: { projectId: string; worktreeId?: string },
  selectedContext: string,
): Promise<string> {
  const context = parseWorkspaceContext(selectedContext);
  if (!context) return selectedContext;
  let resolved: BackgroundTargetContext;
  try {
    resolved = await resolveBackgroundTargetContext(destination, context);
  } catch {
    return selectedContext;
  }
  if (resolved.matches || !(await accountMayRunIn(resolved.targetOwner)))
    return selectedContext;
  return serializeWorkspaceContext(resolved.targetOwner);
}

export type AutomationContextMismatch = BackgroundContextMismatchDetails;

export async function describeAutomationContextMismatch(
  action: AutomationAction,
  executionContext: string | undefined,
): Promise<AutomationContextMismatch | null> {
  if (!backgroundExecutionContextEnabled() || executionContext === undefined)
    return null;
  const context = parseWorkspaceContext(executionContext);
  const destination = automationActionDestination(action);
  if (!context || !destination) return null;
  let resolved: BackgroundTargetContext;
  try {
    resolved = await resolveBackgroundTargetContext(destination, context);
  } catch {
    return null;
  }
  if (resolved.matches) return null;
  const workspaceId =
    destination.projectId === STANDALONE_CHAT_PROJECT_ID &&
    destination.worktreeId
      ? resolveCoworkWorkspaceId(destination.worktreeId)
      : destination.projectId;
  let targetName = 'This project';
  try {
    const { readWorkspaceIndexEntry } = await import('../lib/sidebar-items');
    const entry = await readWorkspaceIndexEntry(workspaceId);
    if (entry?.name.trim()) targetName = entry.name.trim();
  } catch {}
  const { organizations } = getWorkspaceContextService().getState();
  return {
    targetName,
    targetContext: workspaceContextDisplayLabel(
      resolved.targetOwner,
      organizations,
      context.kind === 'personal' ? 'an organization' : 'another organization',
    ),
    boundContext: workspaceContextDisplayLabel(
      context,
      organizations,
      'your organization',
    ),
    ...(resolved.ownershipTransferred ? { projectMoved: true } : {}),
  };
}

export async function automationContextRefusal(
  action: AutomationAction,
  executionContext: string | undefined,
  verb: AutomationContextRefusalAction,
): Promise<string | null> {
  const mismatch = await describeAutomationContextMismatch(
    action,
    executionContext,
  );
  return mismatch
    ? automationContextRefusalMessage({
        targetName: mismatch.targetName,
        action: verb,
      })
    : null;
}

export async function automationTargetInContext(
  action: AutomationAction,
  context: WorkspaceContext,
): Promise<boolean> {
  const destination = automationActionDestination(action);
  if (!destination) return true;
  try {
    return (await resolveBackgroundTargetContext(destination, context)).matches;
  } catch {
    return true;
  }
}

export async function automationInContext(
  activity: Pick<ScheduledActivity, 'action' | 'executionContext'>,
  context: WorkspaceContext,
): Promise<boolean> {
  if (isGlobalPipelineAutomationAction(activity.action))
    return (
      (activity.executionContext ?? 'personal') ===
      serializeWorkspaceContext(context)
    );
  return automationTargetInContext(activity.action, context);
}

export async function scopeAutomationsToSelectedContext(
  list: AutomationsListResponse,
): Promise<AutomationsListResponse> {
  const serialized = await captureBackgroundExecutionContext();
  const context =
    serialized === undefined ? null : parseWorkspaceContext(serialized);
  if (!context) return list;
  const verdicts = new Map<string, Promise<boolean>>();
  const keep = await Promise.all(
    list.activities.map((activity) => {
      const destination = automationActionDestination(activity.action);
      const key = isGlobalPipelineAutomationAction(activity.action)
        ? `owner:${activity.executionContext ?? 'personal'}`
        : destination
          ? `${destination.projectId}:${destination.worktreeId ?? ''}`
          : '';
      let verdict = verdicts.get(key);
      if (!verdict) {
        verdict = automationInContext(activity, context);
        verdicts.set(key, verdict);
      }
      return verdict;
    }),
  );
  const activities = list.activities.filter((_activity, index) => keep[index]);
  const ids = new Set(activities.map((activity) => activity.id));
  return {
    ...list,
    activities,
    recentRuns: list.recentRuns.filter((run) => ids.has(run.activityId)),
  };
}
