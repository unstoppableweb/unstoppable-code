import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { CORE_REMOTE_CONTROL_HOST_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '../../runtime/errors';
import { REMOTE_CONTROL_DEVICE_KEY_FILE } from '../vault/remote-control-device-id-record';

/**
 * Whether the desktop app keeps its own Remote Control key in this data root
 * (CAN-10761): its `remote-control-identity.key`, checked by presence only and
 * never opened. Until one computer's two hosts share a key (CAN-8398), the
 * CLI doesn't make a second one, so the computer never shows up as two
 * devices. A root that can't be checked counts as holding one: fail closed.
 */
export async function remoteControlDesktopKeyPresent(
  dataRoot: string,
): Promise<boolean> {
  try {
    await lstat(join(dataRoot, REMOTE_CONTROL_DEVICE_KEY_FILE));
    return true;
  } catch (error) {
    return !(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    );
  }
}

export function remoteControlDesktopHostPresent(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.desktopHostPresent,
    message: `${REMOTE_CONTROL_LABEL} is already set up in the desktop app on this computer. Use it there.`,
    retry: { kind: 'never' },
  });
}
