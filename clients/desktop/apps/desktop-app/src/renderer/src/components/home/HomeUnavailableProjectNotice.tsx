import { useEffect, useRef, useState, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  dismissHomeSeedFallback,
  type HomeSeedFallbackNotice,
} from './homeSeedFallback';

interface HomeUnavailableProjectNoticeProps {
  readonly notice: HomeSeedFallbackNotice;
  readonly onChangeProject: () => void;
}

export function HomeUnavailableProjectNotice({
  notice,
  onChangeProject,
}: HomeUnavailableProjectNoticeProps): JSX.Element {
  const inventoryLoading = useProjectsStore(
    (state) => state.projectInventoryStatus === 'loading',
  );
  const [isReloading, setIsReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const { unavailableWorkspaceId } = notice;
  const reload = async (): Promise<void> => {
    if (
      isReloading ||
      useProjectsStore.getState().projectInventoryStatus === 'loading'
    )
      return;
    setIsReloading(true);
    setReloadFailed(false);
    let threw = false;
    try {
      await useProjectsStore.getState().loadProjects({ silent: true });
    } catch (error) {
      threw = true;
      reportClientAppError(error, { source: 'home.seed_fallback_reload' });
    } finally {
      if (mounted.current) {
        setIsReloading(false);
        setReloadFailed(
          threw ||
            useProjectsStore
              .getState()
              .failedWorkspaceIds.has(unavailableWorkspaceId),
        );
      }
    }
  };

  const failedName = (
    <span className={POSTHOG_REPLAY_MASK_CLASS}>{notice.failedName}</span>
  );
  const targetName = (
    <span className={POSTHOG_REPLAY_MASK_CLASS}>{notice.targetName}</span>
  );
  return (
    <Notice
      data-testid="home-project-unavailable"
      intent="attention"
      className="pointer-events-auto"
      title={<>{failedName} couldn’t load</>}
      detail={reloadFailed ? 'It still couldn’t load.' : undefined}
      announceDetail={reloadFailed}
      onDismiss={(): void => dismissHomeSeedFallback(unavailableWorkspaceId)}
      dismissLabel="Dismiss"
      dismissTestId="home-project-unavailable-dismiss"
      actions={
        <>
          <NoticeButton
            data-testid="home-project-unavailable-change-project"
            onClick={onChangeProject}
          >
            Change project
          </NoticeButton>
          <NoticeButton
            variant="primary"
            data-testid="home-project-unavailable-reload"
            busy={isReloading || inventoryLoading}
            busyLabel="Reloading…"
            onClick={(): void => {
              void reload();
            }}
          >
            Reload
          </NoticeButton>
        </>
      }
    >
      {notice.failedCode === 'invalid-canopy-json' &&
      notice.failedFileName !== null ? (
        <>
          Its {notice.failedFileName} is invalid. New tasks will go to{' '}
          {targetName}.
        </>
      ) : (
        <>New tasks will go to {targetName}.</>
      )}
    </Notice>
  );
}
