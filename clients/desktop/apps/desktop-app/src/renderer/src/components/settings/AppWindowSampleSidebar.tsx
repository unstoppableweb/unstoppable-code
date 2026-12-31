import { useState, type JSX } from 'react';
import {
  SidebarSurface,
  type SidebarSelection,
  type SidebarSurfaceSnapshot,
  type UseWorktreeRowOverrides,
} from '@canopy/ui-app';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/protocol/ui-labels';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { SAMPLE_CHAT_TITLE } from './AppWindowSampleChat';

type SampleWorktree = SidebarSurfaceSnapshot['worktrees'][number];

const SAMPLE_PROJECT_NAME = 'Atlas';
const SAMPLE_PROJECT_COLOR = PROJECT_COLORS[0];
const SAMPLE_BRANCH = 'dark-mode-toggle';

const WEBSITE = 'preview-website';
const MOBILE = 'preview-mobile-app';
const CHATS = DEFAULT_COWORK_WORKSPACE_ID;
const OPEN_WORKTREE = 'otter';

const MINUTE_MS = 60_000;

function minutesBefore(now: number, minutes: number): string {
  return new Date(now - minutes * MINUTE_MS).toISOString();
}

function openPullRequest(
  now: number,
  prNumber: number,
  title: string,
): NonNullable<SampleWorktree['lastKnownPrStatus']> {
  const checkedAt = minutesBefore(now, 4);
  return {
    repos: [
      {
        repoId: 'atlas',
        repoName: 'atlas',
        status: {
          prNumber,
          prUrl: '',
          state: 'open',
          title,
          checkStatus: 'passing',
          reviewStatus: 'approved',
          hasConflicts: false,
          commentCount: 0,
          updatedAt: checkedAt,
        },
      },
    ],
    lastCheckedAt: checkedAt,
  };
}

function sampleSnapshot(now: number): SidebarSurfaceSnapshot {
  return {
    workspaces: [
      {
        localId: CHATS,
        name: 'Chats',
        type: 'cowork',
        layout: 'flat',
        chatsHome: true,
      },
      {
        localId: WEBSITE,
        name: SAMPLE_PROJECT_NAME,
        type: 'single-repo',
        color: SAMPLE_PROJECT_COLOR,
        itemSortMode: 'manual',
        order: 0,
      },
      {
        localId: MOBILE,
        name: 'Mobile app',
        type: 'single-repo',
        color: PROJECT_COLORS[3],
        itemSortMode: 'manual',
        order: 1,
      },
    ],
    worktrees: [
      {
        localId: OPEN_WORKTREE,
        workspaceLocalId: WEBSITE,
        branch: SAMPLE_BRANCH,
        label: SAMPLE_CHAT_TITLE,
        order: 0,
        isStreaming: true,
        lastActivityAt: minutesBefore(now, 0),
        diffStats: { insertions: 42, deletions: 7 },
      },
      {
        localId: 'heron',
        workspaceLocalId: WEBSITE,
        branch: 'checkout-validation',
        label: 'Checkout form validation',
        order: 1,
        hasUnread: true,
        lastActivityAt: minutesBefore(now, 12),
        diffStats: { insertions: 128, deletions: 31 },
      },
      {
        localId: 'lynx',
        workspaceLocalId: WEBSITE,
        branch: 'fix-flaky-upload',
        label: 'Fix flaky upload test',
        order: 2,
        awaitingApproval: true,
        lastActivityAt: minutesBefore(now, 25),
      },
      {
        localId: 'finch',
        workspaceLocalId: WEBSITE,
        branch: 'billing-export',
        label: 'Add billing export',
        order: 3,
        lastActivityAt: minutesBefore(now, 90),
        diffStats: { insertions: 310, deletions: 12 },
        lastKnownPrStatus: openPullRequest(now, 482, 'Add billing export'),
      },
      {
        localId: 'marten',
        workspaceLocalId: MOBILE,
        branch: 'onboarding-screens',
        label: 'Onboarding screens',
        order: 0,
        status: 'done',
        lastActivityAt: minutesBefore(now, 60 * 5),
      },
      {
        localId: 'puffin',
        workspaceLocalId: MOBILE,
        branch: 'push-settings',
        label: 'Push notification settings',
        order: 1,
        lastActivityAt: minutesBefore(now, 60 * 26),
      },
    ],
    standaloneChats: [
      {
        localId: 'preview-chat-pricing',
        projectLocalId: CHATS,
        title: 'Review the pricing copy',
        workEntryId: 'preview-chat-pricing',
        workEntryTitle: 'Review the pricing copy',
        workEntryCreatedAt: minutesBefore(now, 50),
        workEntryLastMessageAt: minutesBefore(now, 8),
        providerType: 'claude',
        hasUnread: true,
      },
      {
        localId: 'preview-chat-hosting',
        projectLocalId: CHATS,
        title: 'Compare hosting options',
        workEntryId: 'preview-chat-hosting',
        workEntryTitle: 'Compare hosting options',
        workEntryCreatedAt: minutesBefore(now, 60 * 4),
        workEntryLastMessageAt: minutesBefore(now, 60 * 3),
        providerType: 'claude',
      },
    ],
  };
}

const SELECTION: SidebarSelection = {
  kind: 'worktree',
  workspaceLocalId: WEBSITE,
  worktreeLocalId: OPEN_WORKTREE,
};

const useCompactRowOverrides: UseWorktreeRowOverrides = ({ worktree }) => ({
  statusModel: 'focused',
  ...(worktree.lastActivityAt === undefined
    ? {}
    : { lastActivityAt: worktree.lastActivityAt }),
});

function ignoreSelect(): void {}

export function AppWindowSampleSidebar({
  compact,
}: {
  readonly compact: boolean;
}): JSX.Element {
  const [snapshot] = useState(() => sampleSnapshot(Date.now()));
  return (
    <SidebarSurface
      key={compact ? 'default' : 'advanced'}
      useWorktreeRowOverrides={compact ? useCompactRowOverrides : undefined}
      variant="drawer"
      pointer="fine"
      chrome="navigation-only"
      scrollOwner="host"
      snapshot={snapshot}
      selection={SELECTION}
      onSelect={ignoreSelect}
      capabilities={ipcCanopyClient.capabilities}
      contentState="ready"
      workspacesSectionCollapsible
      workspaceNameTogglesCollapse
      chatsRowStatusPlacement={compact ? 'leading' : 'trailing'}
      hideWorkspaceCounts={compact}
      worktreeRowGap={compact ? 'hairline' : undefined}
      compactWorktreeHoverActions={compact}
      sentenceCaseMenuLabels={compact}
    />
  );
}
