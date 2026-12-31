export type RemoteHostUpdateTarget = 'host' | 'this-computer';

export const REMOTE_HOST_UPDATE_PHASES = [
  'ready',
  'checking',
  'downloading',
  'downloaded',
  'waiting',
  'restarting',
  'not-back',
  'reconnecting',
  'up-to-date',
  'failed',
  'unavailable',
] as const;
export type RemoteHostUpdatePhase = (typeof REMOTE_HOST_UPDATE_PHASES)[number];

export const REMOTE_HOST_UPDATE_REASONS = [
  'remote-updates-off',
  'development-build',
  'manual-update',
  'windows-host',
  'restarted-without-updating',
  'cancelled-at-host',
  'targeted-update-pending',
] as const;
export type RemoteHostUpdateReason =
  (typeof REMOTE_HOST_UPDATE_REASONS)[number];

export interface RemoteHostUpdateStatus {
  readonly target: RemoteHostUpdateTarget;
  readonly hostVersion: string;
  readonly localVersion: string;
  readonly hostFlavor: string | null;
  readonly localFlavor: string | null;
  readonly phase: RemoteHostUpdatePhase;
  readonly reason: RemoteHostUpdateReason | null;
  readonly progress: number | null;
  readonly detail: string | null;
  readonly waitingForChats: boolean;
  readonly requestedBy: string | null;
  readonly canCancel: boolean;
}
