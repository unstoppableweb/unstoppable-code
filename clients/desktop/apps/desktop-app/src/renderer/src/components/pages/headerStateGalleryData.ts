import type {
  PrStatusData,
  WorktreePrStatus,
} from '@canopy/desktop-shared/types/github';
import type { SidebarItem } from '@canopy/desktop-shared/types';

export const HEADER_STATE_GALLERY_PROJECT_ID = 'header-states-gallery';

export interface HeaderGalleryState {
  id: string;
  title: string;
  branchName: string;
  archivedChats?: number;
  projects?: {
    uncommittedChanges?: boolean;
    hasUnpushedCommits?: boolean;
    hasRemoteTracking?: boolean;
    hasOriginRemote?: boolean;
    hasBranchBeenPushed?: boolean;
  };
  prStatus?: WorktreePrStatus | null;
}

function pr(overrides: Partial<PrStatusData> = {}): PrStatusData {
  return {
    prNumber: 2441,
    prUrl: 'https://github.com/canopy-demo/repo/pull/2441',
    state: 'open',
    title: 'feat(desktop): move archived chats to the worktree header',
    body: 'Demo pull request.',
    checkStatus: 'passing',
    checkDetails: [],
    reviewStatus: 'none',
    reviewers: [],
    hasConflicts: false,
    commentCount: 0,
    updatedAt: '2026-08-19T12:00:00.000Z',
    ...overrides,
  };
}

function singleRepo(status: PrStatusData | null): WorktreePrStatus {
  return {
    repos: [{ repoId: 'repo-1', repoName: 'repo', status }],
    lastCheckedAt: '2026-08-19T12:00:00.000Z',
  };
}

export const HEADER_GALLERY_STATES: readonly HeaderGalleryState[] = [
  {
    id: 'uncommitted',
    title: 'Uncommitted changes',
    branchName: 'demo/uncommitted-work',
    projects: { uncommittedChanges: true, hasRemoteTracking: true },
    prStatus: singleRepo(null),
    archivedChats: 2,
  },
  {
    id: 'unpushed',
    title: 'Committed, not pushed',
    branchName: 'demo/unpushed-commits',
    projects: { hasUnpushedCommits: true, hasRemoteTracking: true },
    prStatus: singleRepo(null),
  },
  {
    id: 'pr-failing',
    title: 'PR open, checks failing',
    branchName: 'demo/pr-checks-failing',
    prStatus: singleRepo(
      pr({
        checkStatus: 'failing',
        checkDetails: [
          {
            name: 'Lint & Typecheck',
            status: 'failing',
            detailsUrl: 'https://ci.example/1',
          },
          { name: 'Unit Tests', status: 'passing', detailsUrl: null },
        ],
      }),
    ),
  },
  {
    id: 'pr-conflicts',
    title: 'PR open, conflicting',
    branchName: 'demo/pr-conflicts',
    prStatus: singleRepo(pr({ hasConflicts: true, checkStatus: 'passing' })),
  },
  {
    id: 'pr-approved',
    title: 'PR approved, ready to merge',
    branchName: 'demo/pr-approved',
    prStatus: singleRepo(
      pr({
        checkStatus: 'passing',
        reviewStatus: 'approved',
        reviewers: [{ login: 'canopy-demo', state: 'approved' }],
      }),
    ),
  },
  {
    id: 'local-only',
    title: 'Local-only repository, uncommitted changes',
    branchName: 'demo/local-only-commit',
    projects: {
      uncommittedChanges: true,
      hasOriginRemote: false,
      hasRemoteTracking: false,
      hasBranchBeenPushed: false,
    },
    prStatus: singleRepo(null),
  },
];

export function buildDemoProject(
  states: readonly HeaderGalleryState[],
): SidebarItem {
  return {
    type: 'single-repo',
    id: HEADER_STATE_GALLERY_PROJECT_ID,
    name: 'Header States (demo)',
    repoPath: '/demo/header-gallery',
    color: 'blue',
    collapsed: false,
    order: 0,
    worktrees: states.map((state) => ({
      uuid: state.id,
      displayName: state.title,
      branchName: state.branchName,
      createdAt: '2026-08-19T12:00:00.000Z',
    })),
    worktreeEffective: Object.fromEntries(
      states.map((state) => [
        state.id,
        { effectiveScripts: { launch: 'npm run dev' } },
      ]),
    ),
  };
}
