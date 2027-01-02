import { useEffect, useMemo, useRef, type JSX } from 'react';
import { useStore } from 'zustand';
import {
  MoreRow,
  MoreWorktreesPage,
  Notice,
  NoticeButton,
  useOverlayEscape,
  type MoreWorktreeItem,
} from '@canopy/ui-shared/components';
import {
  formatMoreWorktreeDate,
  formatRestoreNote,
  untitledTaskLabel,
  useHiddenMoreWorktreeItems,
} from '@canopy/ui-app';
import { webCoreLocalId } from '@/lib/chat-authority';
import { openArchivedOverviewSurface } from '@/lib/archivedContainerNavigation';
import { MorePageTopBar } from '@/components/archive/MorePageTopBar';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { cloudCoworkStore } from './cloud-cowork-store';
import {
  cloudArchivedTaskCount,
  useCloudArchivedTasksStore,
} from './cloud-archived-tasks';

const TEST_ID = 'cloud-more-tasks';

export const CLOUD_TASK_RESTORE_FAILED =
  "Couldn't restore the task. Try again.";

export function CloudArchivedTasksPage({
  projectId,
  onClose,
}: {
  readonly projectId: string;
  readonly onClose?: () => void;
}): JSX.Element {
  const entry = useCloudArchivedTasksStore((s) => s.byProject[projectId]);
  const load = useCloudArchivedTasksStore((s) => s.load);
  const restore = useCloudArchivedTasksStore((s) => s.restore);
  const workspaceId = webCoreLocalId(projectId);
  const projectName = useStore(
    cloudCoworkStore,
    (s) =>
      s.projects.find((project) => project.workspaceId === workspaceId)?.name,
  );

  const online = useStore(cloudCoworkStore, (s) => s.status === 'online');
  const generation = useStore(cloudCoworkStore, (s) => s.generation);
  useEffect(() => {
    if (online) void load(projectId);
  }, [generation, load, online, projectId]);

  const showing = useRef<string | null>(projectId);
  useEffect(() => {
    showing.current = projectId;
    return (): void => {
      showing.current = null;
    };
  }, [projectId]);

  useOverlayEscape(onClose !== undefined, () => onClose?.(), undefined, {
    layer: 'page',
  });

  const hiddenItems = useHiddenMoreWorktreeItems(projectId, {
    ...(onClose === undefined ? {} : { onBeforeOpen: onClose }),
    testIdPrefix: TEST_ID,
  });

  const items = useMemo((): readonly MoreWorktreeItem[] | null => {
    if (
      hiddenItems.length === 0 &&
      (entry === undefined ||
        (entry.status === 'loading' && entry.tasks.length === 0))
    ) {
      return null;
    }
    const retained = (entry?.tasks ?? []).map((task): MoreWorktreeItem => {
      const busy = entry?.restoring.includes(task.archiveId) === true;
      const restoreNote =
        task.state === 'deleted'
          ? formatRestoreNote(task.expiresAt)
          : undefined;
      return {
        id: task.archiveId,
        state: task.state,
        title: untitledTaskLabel(task.title),
        date: formatMoreWorktreeDate(task.archivedAt),
        ...(restoreNote === undefined ? {} : { restoreNote }),
        ...(busy ? { progressLabel: 'Restoring…' } : {}),
        primaryAction: {
          label: 'Restore',
          onClick: () =>
            void restore(projectId, task.archiveId).then((restored) => {
              if (restored && showing.current === projectId) onClose?.();
            }),
          disabled: busy,
          testId: `${TEST_ID}-restore-${task.archiveId}`,
        },
        testId: `${TEST_ID}-item-${task.archiveId}`,
      };
    });
    return [...hiddenItems, ...retained];
  }, [entry, hiddenItems, onClose, projectId, restore]);

  const notices =
    entry?.status === 'failed' ? (
      <Notice
        intent="destructive"
        errorSource="cloud-archived-tasks-load"
        data-testid={`${TEST_ID}-load-failed`}
        actions={
          <NoticeButton onClick={() => void load(projectId)}>
            Try again
          </NoticeButton>
        }
      >
        Archived and deleted tasks couldn't load.
      </Notice>
    ) : entry?.restoreFailed != null ? (
      <Notice
        intent="destructive"
        errorSource="cloud-archived-tasks-restore"
        data-testid={`${TEST_ID}-restore-failed`}
      >
        {CLOUD_TASK_RESTORE_FAILED}
      </Notice>
    ) : undefined;

  return (
    <MoreWorktreesPage
      topBar={<MorePageTopBar />}
      projectName={projectName ?? 'project'}
      unitLabelPlural="tasks"
      items={items}
      initialTab="all"
      emptyMessage="No hidden, archived or deleted tasks."
      {...(notices === undefined ? {} : { notices })}
      testIdPrefix={TEST_ID}
    />
  );
}

export function CloudArchivedNavLink({
  projectId,
  hiddenCount = 0,
}: {
  readonly projectId: string;
  readonly hiddenCount?: number;
}): JSX.Element | null {
  const count = useCloudArchivedTasksStore((s) =>
    cloudArchivedTaskCount(s, projectId),
  );
  const load = useCloudArchivedTasksStore((s) => s.load);
  const selected = useArchivedContainersStore(
    (s) => s.overview?.workspaceId === projectId,
  );
  const online = useStore(cloudCoworkStore, (s) => s.status === 'online');
  const generation = useStore(cloudCoworkStore, (s) => s.generation);
  useEffect(() => {
    if (online) void load(projectId);
  }, [generation, load, online, projectId]);
  return (
    <MoreRow
      count={count + hiddenCount}
      selected={selected}
      onOpen={() => openArchivedOverviewSurface(projectId)}
      testId={`sidebar-project-${projectId}-archived-link`}
    />
  );
}
