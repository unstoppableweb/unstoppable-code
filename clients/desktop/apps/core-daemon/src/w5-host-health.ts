import type { RuntimeService } from '@canopy/core-runtime';

export const DAEMON_W5_HOST_SERVICE = 'core.daemon.w5-commit-log';

export const DAEMON_W5_HOST_UNAVAILABLE_REASONS = [
  'writer_unavailable',
] as const;

export type DaemonW5HostUnavailableReason =
  (typeof DAEMON_W5_HOST_UNAVAILABLE_REASONS)[number];

const MESSAGES: Record<DaemonW5HostUnavailableReason, string> = {
  writer_unavailable:
    'Another process holds the W5 commit log, so this daemon serves without it.',
};

export function unavailableDaemonW5HostService(
  reason: DaemonW5HostUnavailableReason,
): RuntimeService {
  return {
    name: DAEMON_W5_HOST_SERVICE,
    plane: 'core',
    required: false,
    health: () => ({
      name: DAEMON_W5_HOST_SERVICE,
      status: 'warn',
      message: MESSAGES[reason],
      reason,
    }),
  };
}
