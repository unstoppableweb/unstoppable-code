import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { botTargetName } from '@canopy/protocol/ui-labels';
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

export interface LedgerFeedScopeSources {
  readonly projects: readonly SidebarItem[];
  readonly coworkEntries: Readonly<
    Record<string, readonly CoworkWorkEntryMeta[]>
  >;
  readonly organizations: readonly WorkspaceContextOrganization[];
  readonly archivedWorktrees?: ArchivedWorktreeNameSources;
  readonly botName: (botId: string) => string | undefined;
}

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
  const botId = botIdForProjectId(scope.projectId);
  if (botId !== null)
    return botId === APP_ADVISOR_BOT_ID
      ? botTargetName(botId, sources.botName)
      : (sources.botName(botId) ?? 'A Bot');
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
  const archivedName = archivedWorktreeName(scope, sources);
  return archivedName === undefined
    ? projectName
    : `${projectName} · ${archivedName}`;
}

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
