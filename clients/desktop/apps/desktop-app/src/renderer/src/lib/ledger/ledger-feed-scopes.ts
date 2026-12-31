import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  isLedgerTaskViewScope,
  type LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import {
  type CoworkWorkEntryMeta,
  type SidebarItem,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  ledgerGlobalContextLabel,
  type LedgerFeedScopeOption,
} from '@canopy/ui-app/ledger';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { getWorktreeBranchDisplayName } from '@/lib/worktreeDisplayName';
import {
  archivedWorktreeNameForId,
  type ArchivedWorktreeNameSources,
} from '@/lib/worktreeNameForId';

/*
 * How the Feed names this device's work: a project and its worktree or task,
 * as the sidebar does. Only this device's names; a row from another device
 * shows its device instead.
 */

/** What the Feed reads names from. */
export interface LedgerFeedScopeSources {
  readonly projects: readonly SidebarItem[];
  /** Each Cowork project's Work Entries, by project. */
  readonly coworkEntries: Readonly<
    Record<string, readonly CoworkWorkEntryMeta[]>
  >;
  /**
   * The signed-in account's organizations, which name a global (workflow)
   * Ledger's owner. Never the selected context: a workflow's owner is its
   * run's, whatever the sidebar shows.
   */
  readonly organizations: readonly WorkspaceContextOrganization[];
  /**
   * Archive data already loaded in the renderer, which names a worktree that
   * has been archived. Never loaded for the Feed.
   */
  readonly archivedWorktrees?: ArchivedWorktreeNameSources;
}

/** Branch names read raw in the Feed, as for live worktrees. */
const rawBranchName = (branchName: string): string => branchName;

function worktreeName(worktree: WorktreeData): string {
  const label = worktree.label?.trim() ?? '';
  return label.length > 0
    ? label
    : getWorktreeBranchDisplayName({
        rawBranch: worktree.branchName,
        worktreeName: worktreeNameOf(worktree),
        hasMultipleBranches: false,
        getBranchDisplayName: rawBranchName,
      });
}

/** An archived worktree's name from loaded archive data, or undefined. */
function archivedWorktreeName(
  scope: { readonly projectId: string; readonly worktreeId: string },
  sources: LedgerFeedScopeSources,
): string | undefined {
  if (sources.archivedWorktrees === undefined) return undefined;
  return archivedWorktreeNameForId(
    { ...sources.archivedWorktrees, getBranchDisplayName: rawBranchName },
    scope.projectId,
    scope.worktreeId,
  );
}

/**
 * A scope's project and task, or null when this device does not list it. A
 * global (workflow) scope reads `Workflows · Personal` or `Workflows ·
 * {organization}`, and `Workflows` for an organization the account no longer
 * has.
 */
export function describeLedgerScope(
  scope: LedgerViewScope,
  sources: LedgerFeedScopeSources,
): string | null {
  if (!isLedgerTaskViewScope(scope)) {
    const { owner } = scope;
    const organizationName =
      owner.kind === 'organization'
        ? sources.organizations.find(
            (organization) =>
              organization.id.toLowerCase() === owner.organizationId,
          )?.name
        : undefined;
    return ledgerGlobalContextLabel(owner, organizationName);
  }
  if (isBotProjectId(scope.projectId)) return ORCHESTRATOR_LABEL;
  const project = sources.projects.find((item) => item.id === scope.projectId);
  if (project === undefined) return null;
  const projectName = getWorkspaceDisplayName(project);
  if (project.type === 'cowork') {
    const entry = sources.coworkEntries[project.id]?.find(
      (candidate) => candidate.id === scope.worktreeId,
    );
    return entry === undefined
      ? projectName
      : `${projectName} · ${entry.title}`;
  }
  const worktree = project.worktrees.find((candidate) =>
    isSavedReferenceOfWorktreeRow(candidate, scope.worktreeId),
  );
  if (worktree !== undefined) {
    return `${projectName} · ${worktreeName(worktree)}`;
  }
  // An archived worktree keeps its name; an unknown one shows only its
  // project, never its ID.
  const archivedName = archivedWorktreeName(scope, sources);
  return archivedName === undefined
    ? projectName
    : `${projectName} · ${archivedName}`;
}

/** The worktrees and tasks "Add entry" offers, in sidebar order. */
export function ledgerFeedAddableScopes(
  sources: LedgerFeedScopeSources,
): LedgerFeedScopeOption[] {
  const options: LedgerFeedScopeOption[] = [];
  for (const project of sources.projects) {
    const projectName = getWorkspaceDisplayName(project);
    if (project.type === 'cowork') {
      for (const entry of sources.coworkEntries[project.id] ?? []) {
        options.push({
          scope: { projectId: project.id, worktreeId: entry.id },
          label: entry.title,
          project: projectName,
        });
      }
      continue;
    }
    for (const worktree of project.worktrees) {
      options.push({
        scope: { projectId: project.id, worktreeId: worktree.uuid },
        label: worktreeName(worktree),
        project: projectName,
      });
    }
  }
  return options;
}
