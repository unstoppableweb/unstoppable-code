import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';

export function isRemoteChannelUnavailable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === CHANNEL_UNAVAILABLE_CODE
  );
}
