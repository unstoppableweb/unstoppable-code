import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { SqliteStoreError } from './errors';

export function refuseUnsupportedPlatform(
  platform: PlatformOperatingSystem | undefined,
): void {
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'platform_unsupported',
    });
  }
}
