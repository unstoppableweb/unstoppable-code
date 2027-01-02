import type {
  GitHubCloudTargetDto,
  GitHubCloudTargetState,
} from '@canopy/protocol/settings/account-github';
import type { GitHubCloudConnectionController } from './use-github-cloud-connection';

export type GitHubCloudSelectionStatus =
  | 'unselected'
  | 'active'
  | 'pending'
  | 'blocked'
  | 'unavailable';

export interface GitHubCloudSelection {
  readonly status: GitHubCloudSelectionStatus;
  readonly target: GitHubCloudTargetDto | null;
}

const UNSELECTED: GitHubCloudSelection = {
  status: 'unselected',
  target: null,
};

export type GitHubCloudSelectedAccount =
  | {
      readonly selectedInstallationId?: string;
      readonly selectedAccountLogin?: undefined;
    }
  | {
      readonly selectedInstallationId?: undefined;
      readonly selectedAccountLogin?: string;
    };

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

const STATE_RANK: Readonly<Record<GitHubCloudTargetState, number>> = {
  ACTIVE: 0,
  PENDING_ADOPTION: 1,
  NEEDS_APPROVAL: 2,
  SUSPENDED: 2,
  REMOVED: 3,
};

function bestRanked(
  rows: readonly GitHubCloudTargetDto[],
): GitHubCloudTargetDto | null {
  let best: GitHubCloudTargetDto | null = null;
  for (const row of rows) {
    if (best === null || STATE_RANK[row.state] < STATE_RANK[best.state]) {
      best = row;
    }
  }
  return best;
}

export function classifySelection(
  targets: readonly GitHubCloudTargetDto[],
  selected: GitHubCloudSelectedAccount = {},
): GitHubCloudSelection {
  const installationId = nonBlank(selected.selectedInstallationId);
  const login = nonBlank(selected.selectedAccountLogin)?.toLowerCase();
  if (installationId === undefined && login === undefined) return UNSELECTED;
  const target = bestRanked(
    targets.filter((entry) =>
      installationId !== undefined
        ? entry.installationId === installationId
        : entry.accountLogin.toLowerCase() === login,
    ),
  );
  switch (target?.state) {
    case 'ACTIVE':
      return { status: 'active', target };
    case 'PENDING_ADOPTION':
      return { status: 'pending', target };
    case 'NEEDS_APPROVAL':
    case 'SUSPENDED':
      return { status: 'blocked', target };
    case 'REMOVED':
    case undefined:
      return { status: 'unavailable', target };
  }
}

export function isGitHubCloudReady(
  controller: GitHubCloudConnectionController,
  selected: GitHubCloudSelectedAccount = {},
): boolean {
  const ready =
    controller.verified &&
    controller.connection?.state === 'ACTIVE' &&
    controller.connection.readyForProjects;
  if (!ready || controller.stale) return false;
  const selection = classifySelection(
    controller.connection?.targets ?? [],
    selected,
  );
  return selection.status === 'unselected' || selection.status === 'active';
}
