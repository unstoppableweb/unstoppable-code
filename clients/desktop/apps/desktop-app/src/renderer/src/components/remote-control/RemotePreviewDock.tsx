import { useEffect, useId, type JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import { REMOTE_PREVIEW_BROWSER_PROJECT_ID } from '@canopy/execution-engine/types/browser';
import {
  HeaderActionButton,
  Heading,
  Surface,
  TabBar,
  type TabBarItem,
} from '@canopy/ui-shared/components';
import { CloseIcon } from '@canopy/ui-shared/icons/AppIcons';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { BrowserPane } from '@/components/browser/BrowserPane';
import { whenInAppNotificationPrefsLoaded } from '@/lib/osNotifications';
import { requestBrowserSessionDestruction } from '@/lib/panels/browser-panel-sync';
import { ensureBrowserEventSubscription } from '@/stores/browserEventSubscription';
import { selectBrowserSnapshot, useBrowserStore } from '@/stores/browserStore';
import {
  replayPreviewEndedNotice,
  useRemotePreviewStore,
} from '@/stores/remotePreviewStore';
import { addToast } from '@/stores/toastStore';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { RemotePreviewCertificateDialog } from './RemotePreviewCertificateDialog';

/** Width of the dock, which App's root gives up while it shows. */
const DOCK_WIDTH = 'min(50vw, 720px)';
const DOCK_WIDTH_VARIABLE = '--remote-preview-dock-width';

/** A tab's label: its page title, else its address without the scheme. */
function tabLabel(title: string | undefined, url: string | undefined): string {
  if (title) return title;
  if (url) return url.replace(/^https?:\/\//, '');
  return 'Loading';
}

/**
 * A paired computer's preview tabs (CAN-8744), docked at the right of the
 * window that shows that computer. Its localhost links open here, loaded
 * from that computer through Remote Control; main makes each tab and closes
 * them all when the computer stops offering web preview. Renders nothing in
 * this computer's own windows or while no tab is open.
 *
 * Desktop only: the web's Remote Control has no in-app browser and can't
 * reach a paired computer's localhost (docs/parity/registry.yaml).
 */
export function RemotePreviewDock(): JSX.Element | null {
  const context = readRemoteControlContext();
  const headingId = useId();
  const deviceId = context.mode === 'remote' ? context.deviceId : null;
  const { tabs, activeId, select, certificateRequest } = useRemotePreviewStore(
    useShallow((state) => ({
      tabs: state.tabs,
      activeId: state.activeId,
      select: state.select,
      certificateRequest: state.certificateRequest,
    })),
  );
  const labels = useBrowserStore(
    useShallow((state) =>
      tabs.map((browserId) => {
        const snapshot =
          deviceId === null
            ? undefined
            : selectBrowserSnapshot(
                state,
                REMOTE_PREVIEW_BROWSER_PROJECT_ID,
                deviceId,
                browserId,
              );
        return tabLabel(snapshot?.title, snapshot?.url);
      }),
    ),
  );
  const open = deviceId !== null && tabs.length > 0 && activeId !== null;

  useEffect(() => {
    if (deviceId === null) return;
    ensureBrowserEventSubscription();
    // The window reloads when it reconnects, usually right after the notice.
    return whenInAppNotificationPrefsLoaded(() =>
      replayPreviewEndedNotice((message) => addToast(message, 'info')),
    );
  }, [deviceId]);
  useEffect(() => {
    const root = document.documentElement;
    if (open) root.style.setProperty(DOCK_WIDTH_VARIABLE, DOCK_WIDTH);
    else root.style.removeProperty(DOCK_WIDTH_VARIABLE);
    return (): void => {
      root.style.removeProperty(DOCK_WIDTH_VARIABLE);
    };
  }, [open]);

  if (!open || context.mode !== 'remote') return null;
  const items: TabBarItem<string>[] = tabs.map((browserId, index) => ({
    id: browserId,
    label: labels[index] ?? 'Loading',
    // Labels are the paired computer's page titles and addresses.
    replay: 'mask',
    dataTestId: 'remote-preview-dock-tab',
  }));
  const closeActive = (): void => {
    requestBrowserSessionDestruction(
      REMOTE_PREVIEW_BROWSER_PROJECT_ID,
      context.deviceId,
      activeId,
    );
  };
  return (
    <Surface
      as="aside"
      variant="pane"
      boundary="left"
      padding="section-top-tight"
      gap="item"
      data-testid="remote-preview-dock"
      aria-labelledby={headingId}
      className="fixed inset-y-0 right-0 z-30"
      paneWidth={`var(${DOCK_WIDTH_VARIABLE})`}
    >
      <div className="flex items-center justify-between gap-2 px-3">
        {/* A computer's name is often its owner's. */}
        <Heading id={headingId} level={3} variant="title" truncate>
          <span className={POSTHOG_REPLAY_MASK_CLASS}>
            {`${context.name} preview`}
          </span>
        </Heading>
        <HeaderActionButton
          iconOnly
          aria-label="Close preview tab"
          data-testid="remote-preview-dock-close-tab"
          onClick={closeActive}
        >
          <CloseIcon />
        </HeaderActionButton>
      </div>
      {tabs.length > 1 && (
        <TabBar
          items={items}
          value={activeId}
          onChange={(next) => select(next)}
          label="Preview tabs"
          density="compact"
          scrollable
        />
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <BrowserPane
          projectId={REMOTE_PREVIEW_BROWSER_PROJECT_ID}
          worktreeId={context.deviceId}
          browserId={activeId}
          visible
          maskServerFromReplay
        />
      </div>
      {certificateRequest && (
        <RemotePreviewCertificateDialog
          key={certificateRequest.id}
          request={certificateRequest}
          computerName={context.name}
        />
      )}
    </Surface>
  );
}
