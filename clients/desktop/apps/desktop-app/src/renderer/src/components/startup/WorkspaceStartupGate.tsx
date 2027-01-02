import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { LoadingRegion, Surface } from '@canopy/ui-shared/components';
import { AppLoadingScreen } from '@/components/onboarding/AppLoadingScreen';
import { useLocalBackgroundServiceNotice } from '@/components/background-service/useLocalBackgroundServiceNotice';
import { setComposerRunId } from '@/stores/chat/ids';
import { brand } from '@/lib/brand';
import { applyDisplayPreferences } from '@/lib/theme';
import { StartupFailedScreen } from './StartupFailedScreen';
import { StartupWait } from './StartupWait';

type StartupState =
  | { state: 'pending' | 'ready' }
  | { state: 'failed'; error: Error };

export function WorkspaceStartupGate({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const [startup, setStartup] = useState<StartupState>({ state: 'pending' });
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    let disposed = false;
    let waiting = true;
    void window.api.loadPreferences().then(
      (preferences) => {
        if (!disposed && waiting) applyDisplayPreferences(preferences);
      },
      () => undefined,
    );
    void window.api.waitForWorkspaceStartup().then(
      (startup) => {
        waiting = false;
        if (!disposed) {
          setComposerRunId(startup?.composerRunId);
          if (startup?.serviceFailed) setBlocked(true);
          setStartup({ state: 'ready' });
        }
      },
      (error: unknown) => {
        waiting = false;
        if (!disposed)
          setStartup({
            state: 'failed',
            error: error instanceof Error ? error : new Error(String(error)),
          });
      },
    );
    return (): void => {
      disposed = true;
    };
  }, []);

  const pending = startup.state === 'pending';
  const service = useLocalBackgroundServiceNotice(pending || blocked);
  const failed = service?.status?.handoff !== undefined;
  useEffect(() => {
    if (failed) setBlocked(true);
  }, [failed]);

  if (startup.state === 'failed') throw startup.error;
  if (startup.state === 'ready' && !blocked && !failed) return <>{children}</>;
  if (brand.assets.loadingMaskSvg)
    return (
      <>
        {failed ? <StartupFailedScreen service={service} /> : null}
        <AppLoadingScreen
          waitingForWorkspaces
          handoff={failed ? 'leaving' : undefined}
        />
      </>
    );
  if (failed) return <StartupFailedScreen service={service} />;
  return (
    <Surface
      variant="pane"
      extent="viewport"
      padding="roomy"
      className="flex w-full items-center justify-center"
      data-testid="workspace-startup-loading"
      aria-busy="true"
    >
      <div className="relative max-w-full text-center">
        <LoadingRegion layout="intrinsic" />
        <StartupWait className="absolute left-1/2 top-full w-max -translate-x-1/2 pt-3" />
      </div>
    </Surface>
  );
}
