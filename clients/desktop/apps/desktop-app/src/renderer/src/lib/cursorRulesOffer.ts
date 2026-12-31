import type { AppAdvisorRepoRulesModalSource } from '@canopy/desktop-shared/types';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { openRepoRulesModal } from '@/stores/repoRulesModalStore';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';

const MAX_PRESENCE_CHECKS = 10;

const checkedWorkspaceIds = new Set<string>();

export interface NewWorkspace {
  readonly workspaceId: string;
  readonly displayName?: string;
}

async function needsRulesReview(
  workspaceId: string,
): Promise<boolean | undefined> {
  try {
    const status = await ipcCanopyClient.query('repoRules.status', {
      workspaceId,
    });
    if (status.enabled || status.reviewedAt !== undefined) return false;
    const presence = await ipcCanopyClient.query('editorSetup.presence', {
      workspaceId,
    });
    return presence.cursorRulesPresent === true;
  } catch {
    return undefined;
  }
}

function projectName(workspace: NewWorkspace): string | undefined {
  return (
    workspace.displayName ??
    useProjectsStore
      .getState()
      .projects.find((project) => project.id === workspace.workspaceId)?.name
  );
}

export async function offerCursorRulesReview(
  workspaces: readonly NewWorkspace[],
  source: Extract<
    AppAdvisorRepoRulesModalSource,
    'add-project' | 'first-run-import'
  >,
): Promise<void> {
  const candidates = workspaces
    .filter((workspace) => !checkedWorkspaceIds.has(workspace.workspaceId))
    .slice(0, MAX_PRESENCE_CHECKS);
  if (candidates.length === 0) return;
  for (const workspace of candidates)
    checkedWorkspaceIds.add(workspace.workspaceId);
  const needed = await Promise.all(
    candidates.map((workspace) => needsRulesReview(workspace.workspaceId)),
  );
  candidates.forEach((workspace, index) => {
    if (needed[index] === undefined)
      checkedWorkspaceIds.delete(workspace.workspaceId);
  });
  const withRules = candidates.filter((_, index) => needed[index] === true);
  const [first] = withRules;
  if (!first) return;
  const single = withRules.length === 1;
  const name = single ? projectName(first) : undefined;
  useGitHubStore
    .getState()
    .addToast(
      single
        ? 'Review them to use them in new chats. The repository stays unchanged.'
        : `${withRules.length} new projects have Cursor rules. Review them to use them in new chats. The repositories stay unchanged.`,
      'info',
      undefined,
      {
        title: 'Cursor rules found',
        persistent: true,
        suppressOsNotification: true,
        ...(name ? { workspaceName: name } : {}),
        ...(single ? { projectId: first.workspaceId } : {}),
        action: {
          label: 'Review Cursor rules',
          onClick: (): void =>
            openRepoRulesModal(
              single
                ? { source, workspaceId: first.workspaceId }
                : {
                    source,
                    workspaceIds: withRules.map(
                      (workspace) => workspace.workspaceId,
                    ),
                  },
            ),
        },
      },
    );
}
