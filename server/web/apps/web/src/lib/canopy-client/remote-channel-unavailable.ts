import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';

/**
 * Whether a direct call was refused by an older computer whose allowlist
 * lacks the channel (`remote_channel_unavailable`), as opposed to a timeout,
 * a dropped link or a host failure.
 */
export function isRemoteChannelUnavailable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === CHANNEL_UNAVAILABLE_CODE
  );
}
