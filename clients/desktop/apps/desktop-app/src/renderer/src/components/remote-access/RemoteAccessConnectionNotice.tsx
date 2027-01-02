import { useState, type JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { MacbookIcon } from '@canopy/ui-shared/icons/AppIcons';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import {
  HostUpdateNotice,
  LocalUpdateNotice,
  actionFailureText,
} from './ComputerUpdateNotices';

export function RemoteAccessConnectionNotice(): JSX.Element | null {
  const { remote, host, openMachine, updateHost } = useRemoteControlStore(
    useShallow((store) => {
      const context = store.context.mode === 'remote' ? store.context : null;
      return {
        remote: context,
        host: context
          ? (store.state.hosts.find(
              (entry) => entry.deviceId === context.deviceId,
            ) ?? null)
          : null,
        openMachine: store.openMachine,
        updateHost: store.updateHost,
      };
    }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!remote || !host) return null;
  const name = host.name;
  const maskedName = <span className={POSTHOG_REPLAY_MASK_CLASS}>{name}</span>;
  let notice: JSX.Element | null = null;

  if (host.update) {
    const reconnect = (): Promise<void> => openMachine(remote.deviceId);
    notice =
      host.update.target === 'host' ? (
        <HostUpdateNotice
          name={name}
          update={host.update}
          runStep={(action) =>
            updateHost({ deviceId: remote.deviceId, action })
          }
          onReconnect={reconnect}
          className="pointer-events-auto"
          data-testid="remote-access-connection-notice"
        />
      ) : (
        <LocalUpdateNotice
          name={name}
          update={host.update}
          onReconnect={reconnect}
          className="pointer-events-auto"
          data-testid="remote-access-connection-notice"
        />
      );
  } else if (host.ended) {
    const reconnect = (): void => {
      setBusy(true);
      setError(null);
      void openMachine(remote.deviceId)
        .catch((cause: unknown) => {
          setError(
            actionFailureText(
              toAppError(resolveClientAppError(cause)),
              "Couldn't reconnect. Try again.",
            ),
          );
        })
        .finally(() => setBusy(false));
    };
    notice = (
      <Notice
        intent="attention"
        icon={<MacbookIcon size={16} aria-hidden="true" />}
        title={<>Disconnected from {maskedName}</>}
        detail={error ?? undefined}
        className="pointer-events-auto"
        data-testid="remote-access-connection-notice"
        data-state="ended"
        actions={
          <NoticeButton
            variant="primary"
            disabled={busy}
            onClick={reconnect}
            data-testid="remote-access-connection-notice-reconnect"
          >
            Reconnect
          </NoticeButton>
        }
      >
        {host.error ?? 'The session ended.'}
      </Notice>
    );
  } else if (host.connection === 'connecting') {
    notice = (
      <Notice
        intent="neutral"
        icon={<MacbookIcon size={16} aria-hidden="true" />}
        title={<>Connecting to {maskedName}…</>}
        className="pointer-events-auto"
        data-testid="remote-access-connection-notice"
        data-state="reconnecting"
      >
        This window reloads once it is back.
      </Notice>
    );
  } else if (host.connection === 'error') {
    notice = (
      <Notice
        intent="attention"
        icon={<MacbookIcon size={16} aria-hidden="true" />}
        title={<>Can't reach {maskedName}</>}
        className="pointer-events-auto"
        data-testid="remote-access-connection-notice"
        data-state="reconnecting"
        detail="Trying again…"
      >
        {host.error ?? null}
      </Notice>
    );
  }

  if (!notice) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-12 z-toast flex justify-center px-4">
      <div className="electron-no-drag w-full max-w-xl">{notice}</div>
    </div>
  );
}
