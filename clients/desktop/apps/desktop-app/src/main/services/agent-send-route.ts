import type { BackgroundServiceStatus } from '@canopy/desktop-shared/lib/background-service-status';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { connectTrustedMainSends } from '../canopy-runtime/daemon-trusted-host-connection';
import { serveAgentSends } from './agent-chat-daemon-send';

export function connectAgentSendRoute(): () => void {
  const health = getElectronDaemonHealth();
  const follow = ({ state }: Pick<BackgroundServiceStatus, 'state'>): void =>
    serveAgentSends(state === 'ok' ? connectTrustedMainSends : undefined);
  const stopFollowing = health.onStatusChanged(follow);
  follow(health.getStatus());
  return () => {
    stopFollowing();
    serveAgentSends(undefined);
  };
}
