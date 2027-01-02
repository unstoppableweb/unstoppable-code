import type { JSX } from 'react';
import {
  CHAT_UNIT_LABEL_PLURAL,
  WORKSPACE_LABEL_PLURAL,
} from '@canopy/protocol/ui-labels';
import {
  RailSectionHeader,
  SKELETON_KEEP,
  Skeleton,
  WorkEntryRow,
  WorkspaceSectionHeader,
  WorktreeRow,
} from '@canopy/ui-shared/components';

const SAMPLE_CHATS: readonly string[] = [
  'Plan the release notes',
  'Fix the login redirect',
  'Review pricing copy',
];

const SAMPLE_PROJECTS: readonly string[] = ['canopy', 'website'];

const SAMPLE_WORKTREES: readonly (readonly [string, string])[] = [
  ['fix/login-redirect', 'brave-otter'],
  ['docs/onboarding', 'quiet-heron'],
];

const noop = (): void => undefined;

export type SidebarSkeletonRowStatus = 'trailing' | 'leading';

export function SidebarChatsSkeleton({
  rowStatusPlacement = 'trailing',
}: {
  readonly rowStatusPlacement?: SidebarSkeletonRowStatus;
}): JSX.Element {
  return (
    <Skeleton loading label="Loading chats">
      <RailSectionHeader
        kind="chats"
        label={CHAT_UNIT_LABEL_PLURAL}
        sticky={false}
        {...SKELETON_KEEP}
      />
      <div className="flex flex-col gap-px">
        {SAMPLE_CHATS.map((title) => (
          <WorkEntryRow
            key={title}
            title={title}
            entryId={title}
            testId={`sidebar-skeleton-chat-${title}`}
            statusPlacement={rowStatusPlacement}
          />
        ))}
      </div>
    </Skeleton>
  );
}

export function SidebarProjectsSkeleton({
  testId,
  header = false,
  rowStatusPlacement = 'trailing',
}: {
  readonly testId?: string;
  readonly header?: boolean;
  readonly rowStatusPlacement?: SidebarSkeletonRowStatus;
}): JSX.Element {
  return (
    <Skeleton loading label="Loading projects" testId={testId}>
      {header && (
        <RailSectionHeader
          kind="projects"
          label={WORKSPACE_LABEL_PLURAL}
          sticky={false}
          {...SKELETON_KEEP}
        />
      )}
      <div className="flex flex-col gap-1">
        {SAMPLE_PROJECTS.map((name, index) => (
          <div key={name} className="flex flex-col gap-px">
            <WorkspaceSectionHeader
              name={name}
              workspaceType="single-repo"
              worktreeCount={0}
              countPresentation="hidden"
              textScale="sidebar"
              collapsed={index > 0}
              disableDrag
              inlineCollapseChevron
              showCollapseChevron={false}
              onToggleCollapse={noop}
            />
            {index === 0 &&
              SAMPLE_WORKTREES.map(([branch, worktree]) => (
                <WorktreeRow
                  key={branch}
                  branchLabel={branch}
                  worktreeId={worktree}
                  uiStatus="idle"
                  statusModel={
                    rowStatusPlacement === 'leading' ? 'focused' : 'classic'
                  }
                  textScale="sidebar"
                />
              ))}
          </div>
        ))}
      </div>
    </Skeleton>
  );
}

export function SidebarRailSkeleton({
  testId,
  rowStatusPlacement = 'trailing',
}: {
  readonly testId?: string;
  readonly rowStatusPlacement?: SidebarSkeletonRowStatus;
}): JSX.Element {
  return (
    <>
      <SidebarChatsSkeleton rowStatusPlacement={rowStatusPlacement} />
      <div aria-hidden="true" className="h-3" />
      <SidebarProjectsSkeleton
        testId={testId}
        header
        rowStatusPlacement={rowStatusPlacement}
      />
    </>
  );
}

export function SidebarActivitySkeleton({
  rowStatusPlacement = 'trailing',
}: {
  readonly rowStatusPlacement?: SidebarSkeletonRowStatus;
}): JSX.Element {
  return (
    <Skeleton loading label="Loading activity">
      <div className="flex flex-col gap-px">
        {SAMPLE_CHATS.map((title) => (
          <WorkEntryRow
            key={title}
            title={title}
            entryId={title}
            testId={`sidebar-skeleton-activity-${title}`}
            statusPlacement={rowStatusPlacement}
          />
        ))}
      </div>
    </Skeleton>
  );
}
