import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { evaluateStorageWrite, type StorageOwnershipRow } from '../../storage';

/*
 * Whether the daemon is file_annotations' writer on a host (CAN-4735). Outside
 * the annotation host, so presence and interface code can ask without
 * importing it.
 */

/**
 * Where the daemon writes annotations once the rows name it. Windows reads
 * annotations in process and Electron's engine refuses a version 2 file, so
 * Electron main keeps the store there.
 */
export const DAEMON_ANNOTATION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: false };

/** Whether `ownership` makes the daemon file_annotations' writer on `os`. */
export function isDaemonAnnotationsWriter(
  ownership: readonly StorageOwnershipRow[],
  os: PlatformOperatingSystem,
): boolean {
  return (
    DAEMON_ANNOTATION_WRITE_PLATFORMS[os] &&
    evaluateStorageWrite('file_annotations', 'daemon', ownership).allowed
  );
}
