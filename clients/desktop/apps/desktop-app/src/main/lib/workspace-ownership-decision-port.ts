import { getWorkspaceIndexRepository } from './sidebar-items';
import {
  ensureOrganizationSourceHookBindings,
  ensurePersonalCatalogId,
  updateWorkspaceCloudBinding,
  updateWorkspaceConfig,
  updateWorkspaceOwnership,
} from './workspace-persistence';
import {
  applyAdoptedWorkspaceIndexReleaseTo,
  applyHookExecutionContextsRebindTo,
  applyOrganizationPrivateMemoryTo,
  applyWorkspaceOwnerDecisionTo,
  checkAdoptedWorkspaceRelease,
  decideOrganizationOwnerRefresh,
} from './worktree-record-decision-apply';
import type {
  AdoptedWorkspaceIndexReleaseDecision,
  AdoptedWorkspaceReleaseDecision,
  HookExecutionContextsRebindDecision,
  OrganizationHookBindingsDecision,
  OrganizationHookBindingsOutcome,
  OrganizationOwnerBinding,
  OrganizationOwnerRefreshDecision,
  OrganizationOwnerRefreshOutcome,
  OrganizationPrivateMemoryDecision,
  OrganizationPrivateMemoryStatus,
  PersonalCatalogIdDecision,
  WorkspaceCloudBindingCompare,
  WorkspaceOwnerCompare,
  WorkspaceOwnershipDecision,
  WorkspaceOwnershipDecisionOutcome,
  WorkspaceOwnershipRecordStatus,
} from './worktree-record-decisions';

export async function applyWorkspaceOwnerDecision(
  workspaceId: string,
  compare: WorkspaceOwnerCompare,
): Promise<WorkspaceOwnershipRecordStatus>;
export async function applyWorkspaceOwnerDecision(
  workspaceId: string,
  decision: OrganizationOwnerRefreshDecision,
): Promise<OrganizationOwnerRefreshOutcome>;
export async function applyWorkspaceOwnerDecision(
  workspaceId: string,
  decision: WorkspaceOwnerCompare | OrganizationOwnerRefreshDecision,
): Promise<WorkspaceOwnershipRecordStatus | OrganizationOwnerRefreshOutcome>;
export async function applyWorkspaceOwnerDecision(
  workspaceId: string,
  decision: WorkspaceOwnerCompare | OrganizationOwnerRefreshDecision,
): Promise<WorkspaceOwnershipRecordStatus | OrganizationOwnerRefreshOutcome> {
  if (typeof decision === 'function')
    return updateWorkspaceOwnership(workspaceId, (current) => {
      const replacement = decision(current);
      return replacement && applyWorkspaceOwnerDecisionTo(replacement);
    });
  const decided: { held?: OrganizationOwnerBinding } = {};
  const status = await updateWorkspaceOwnership(workspaceId, (current) => {
    const pass = decideOrganizationOwnerRefresh(current, decision);
    decided.held = pass.held;
    return pass.replacement && applyWorkspaceOwnerDecisionTo(pass.replacement);
  });
  return decided.held ? { status, held: decided.held } : { status };
}

export function applyPersonalCatalogIdDecision(
  workspaceId: string,
  _decision: PersonalCatalogIdDecision,
  allowed: () => Promise<boolean>,
): Promise<string | undefined> {
  return ensurePersonalCatalogId(workspaceId, allowed);
}

export function applyWorkspaceCloudBindingDecision(
  workspaceId: string,
  compare: WorkspaceCloudBindingCompare,
): Promise<WorkspaceOwnershipRecordStatus> {
  return updateWorkspaceCloudBinding(workspaceId, compare);
}

export async function applyWorkspaceOwnershipDecision(
  workspaceId: string,
  decision: OrganizationHookBindingsDecision,
): Promise<OrganizationHookBindingsOutcome>;
export async function applyWorkspaceOwnershipDecision(
  workspaceId: string,
  decision: HookExecutionContextsRebindDecision,
): Promise<string[]>;
export async function applyWorkspaceOwnershipDecision(
  workspaceId: string,
  decision: OrganizationPrivateMemoryDecision,
): Promise<OrganizationPrivateMemoryStatus>;
export async function applyWorkspaceOwnershipDecision(
  workspaceId: string,
  decision: WorkspaceOwnershipDecision,
): Promise<WorkspaceOwnershipDecisionOutcome>;
export async function applyWorkspaceOwnershipDecision(
  workspaceId: string,
  decision: WorkspaceOwnershipDecision,
): Promise<WorkspaceOwnershipDecisionOutcome> {
  switch (decision.kind) {
    case 'ownership.hook-bindings':
      return ensureOrganizationSourceHookBindings({
        workspaceId,
        ...(decision.repoId === undefined ? {} : { repoId: decision.repoId }),
        source: decision.sourceHooks,
        local: decision.localHooks,
        owner: decision.owner,
      });
    case 'ownership.hook-contexts.rebind':
      return updateWorkspaceConfig(
        workspaceId,
        (config): string[] =>
          applyHookExecutionContextsRebindTo(config, decision),
        { shouldWrite: (ids): boolean => ids.length > 0 },
      );
    case 'ownership.private-memory':
      return updateWorkspaceConfig(
        workspaceId,
        (config, read): OrganizationPrivateMemoryStatus =>
          applyOrganizationPrivateMemoryTo(config, read, decision),
        { shouldWrite: (status): boolean => status === 'recorded' },
      );
  }
}

export async function applyAdoptedWorkspaceRelease(
  workspaceId: string,
  decision: AdoptedWorkspaceReleaseDecision,
): Promise<boolean> {
  return updateWorkspaceConfig(
    workspaceId,
    async (config, read): Promise<boolean> => {
      const check = checkAdoptedWorkspaceRelease(config, read, decision);
      if (check === 'absent') return true;
      if (check === 'owner-unreadable') return false;
      if (!(await isIndexed(workspaceId))) return true;
      if (check === 'bound-elsewhere') return false;
      await applyAdoptedWorkspaceIndexRelease(decision.index);
      return true;
    },
    { shouldWrite: (): boolean => false },
  );
}

async function isIndexed(workspaceId: string): Promise<boolean> {
  return (await getWorkspaceIndexRepository().read()).entries.some(
    (entry) => entry.id === workspaceId,
  );
}

async function applyAdoptedWorkspaceIndexRelease(
  decision: AdoptedWorkspaceIndexReleaseDecision,
): Promise<void> {
  await getWorkspaceIndexRepository().update(({ entries }) => {
    const remaining = applyAdoptedWorkspaceIndexReleaseTo(entries, decision);
    return remaining
      ? { result: undefined, entries: remaining }
      : { result: undefined };
  });
}
