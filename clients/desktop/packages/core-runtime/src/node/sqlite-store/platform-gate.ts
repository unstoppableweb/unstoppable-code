import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { SqliteStoreError } from './errors';

/** Whether `value` names an operating system the host can report (`PlatformServices.os`). */
export function isPlatformOperatingSystem(
  value: unknown,
): value is PlatformOperatingSystem {
  return value === 'darwin' || value === 'win32' || value === 'linux';
}

/**
 * The Windows gate (model 3.5, answer A): the store refuses on Windows
 * before any file access, `STORE_UNAVAILABLE` with `step:
 * 'platform_unsupported'`. Windows keeps its current storage. The input is
 * the host's operating system (`PlatformServices.os`, the store host option
 * `platform`): `core-runtime` reads no `process.platform` for it. An absent
 * value (an open with no host value) is refused the same way: fail closed.
 */
export function refuseUnsupportedPlatform(
  platform: PlatformOperatingSystem | undefined,
): void {
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'platform_unsupported',
    });
  }
}
