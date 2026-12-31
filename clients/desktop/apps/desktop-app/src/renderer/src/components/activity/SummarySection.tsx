import { useEffect, type JSX } from 'react';
import { ActivitySection } from './ActivitySection';
import { SummarySectionBody } from '@canopy/ui-app';
import { RefreshButton } from '@canopy/ui-shared/components';
import { SummaryIcon as CentralSummaryIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  useActivitySectionChrome,
  type CollapsedIconColor,
} from '@/components/shared/panel-section';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { formatRelativeTime } from '@/lib/format';
import { PairedActivityUpdateNotice } from './PairedActivityUpdateNotice';
import {
  usePairedActivityReads,
  usePairedSummaryRefresh,
} from './usePairedActivityReads';

/**
 * Reads a paired task's summary from its computer once that computer serves
 * it, and again on reconnect (CAN-7777); a local task's loads elsewhere.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function usePairedSummaryLoad(
  projectId: string,
  worktreeId: string,
): void {
  const reads = usePairedActivityReads(projectId);
  const loadWorktreeSummary = useActivityStore(
    (state) => state.loadWorktreeSummary,
  );
  useEffect(() => {
    if (reads === 'served') void loadWorktreeSummary(projectId, worktreeId);
  }, [reads, projectId, worktreeId, loadWorktreeSummary]);
}

// eslint-disable-next-line react-refresh/only-export-components
export function useSummaryHeaderChrome(scope?: {
  projectId: string;
  worktreeId: string;
}): {
  subtitle: string;
  collapsedIconColor: CollapsedIconColor;
} {
  const storedWorktree = useChatStore((state) => state.selectedWorktree);
  const selectedWorktree = scope ?? storedWorktree;
  const key = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : '';
  const summary = useActivityStore((state) =>
    key ? state.worktreeSummaries[key] : undefined,
  );
  const generating = useActivityStore((state) =>
    key ? state.summaryGenerating[key] === true : false,
  );
  // An older paired computer serves no summary yet (CAN-7777).
  const reads = usePairedActivityReads(selectedWorktree?.projectId ?? '');
  const refreshable = usePairedSummaryRefresh(
    selectedWorktree?.projectId ?? '',
  );
  if (reads === 'update')
    return { subtitle: 'Update needed', collapsedIconColor: 'muted' };
  return {
    // A task with no busy Refresh here says in its header it's generating.
    subtitle:
      generating && !refreshable
        ? 'Generating…'
        : summary
          ? `Updated ${formatRelativeTime(summary.generatedAt)}`
          : generating
            ? 'Generating…'
            : 'No summary yet',
    collapsedIconColor: summary ? 'blue' : 'muted',
  };
}

export function SummarySection({
  projectId,
  worktreeId,
}: {
  readonly projectId?: string;
  readonly worktreeId?: string;
} = {}): JSX.Element {
  const chrome = useActivitySectionChrome();
  const frameless = chrome === 'frameless';
  const sectionClassName = frameless ? 'flex min-h-0 flex-1 flex-col' : '';
  // In body-only chrome the shared section wrapper carries the container
  // testid (via the adapter's dataTestId override); emitting it here too
  // would duplicate the id.
  const sectionTestId =
    chrome === 'body-only' ? undefined : 'activity-summary-section';
  // A card names its task; a paired task's isn't the selected worktree.
  const storedWorktree = useChatStore((state) => state.selectedWorktree);
  const selectedWorktree =
    projectId && worktreeId ? { projectId, worktreeId } : storedWorktree;
  // A paired task's summary is read by its card too; its Refresh runs on its
  // computer, where that computer announces it (CAN-8903).
  const reads = usePairedActivityReads(selectedWorktree?.projectId ?? '');
  const refreshable = usePairedSummaryRefresh(
    selectedWorktree?.projectId ?? '',
  );
  usePairedSummaryLoad(
    selectedWorktree?.projectId ?? '',
    selectedWorktree?.worktreeId ?? '',
  );
  const worktreeSummaryEnabled = useActivityStore(
    (state) => state.worktreeSummaryEnabled,
  );
  const refreshWorktreeSummary = useActivityStore(
    (state) => state.refreshWorktreeSummary,
  );

  const summaryKey = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : '';
  const summary = useActivityStore((state) =>
    summaryKey ? state.worktreeSummaries[summaryKey] : undefined,
  );
  const generating = useActivityStore((state) =>
    summaryKey ? state.summaryGenerating[summaryKey] === true : false,
  );
  const headerChrome = useSummaryHeaderChrome(selectedWorktree ?? undefined);
  // This computer's summary setting governs its own tasks only.
  const refreshEnabled =
    refreshable && (reads !== 'local' || worktreeSummaryEnabled);
  if (!selectedWorktree) {
    return (
      <div data-testid={sectionTestId} className={sectionClassName}>
        <ActivitySection
          icon={<CentralSummaryIcon size="sm" />}
          title="Summary"
          subtitle={headerChrome.subtitle}
          collapsedIconColor={headerChrome.collapsedIconColor}
        />
      </div>
    );
  }

  const handleRefresh = (): void => {
    void refreshWorktreeSummary(
      selectedWorktree.projectId,
      selectedWorktree.worktreeId,
    );
  };

  const headerAction =
    refreshable && (refreshEnabled || generating) ? (
      <RefreshButton
        onClick={handleRefresh}
        disabled={!refreshEnabled}
        busy={generating}
        ariaLabel={generating ? 'Refreshing summary' : 'Refresh summary'}
      />
    ) : null;

  if (reads === 'update' || !summary) {
    return (
      <div data-testid={sectionTestId} className={sectionClassName}>
        <ActivitySection
          icon={<CentralSummaryIcon size="sm" />}
          title="Summary"
          subtitle={headerChrome.subtitle}
          collapsedIconColor={headerChrome.collapsedIconColor}
          headerAction={headerAction}
        >
          {reads === 'update' ? (
            <PairedActivityUpdateNotice
              projectId={selectedWorktree.projectId}
            />
          ) : null}
        </ActivitySection>
      </div>
    );
  }

  return (
    <div data-testid={sectionTestId} className={sectionClassName}>
      <ActivitySection
        icon={<CentralSummaryIcon size="sm" />}
        title="Summary"
        subtitle={headerChrome.subtitle}
        collapsedIconColor={headerChrome.collapsedIconColor}
        headerAction={headerAction}
      >
        <SummarySectionBody
          summary={summary}
          generating={generating}
          refreshEnabled={refreshEnabled}
          onRefresh={handleRefresh}
        />
      </ActivitySection>
    </div>
  );
}
