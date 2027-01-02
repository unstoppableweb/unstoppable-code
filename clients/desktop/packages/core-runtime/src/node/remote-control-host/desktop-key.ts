import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { CORE_REMOTE_CONTROL_HOST_ERROR_CODES } from '@canopy/protocol/canopy-core';
import {
  COMPUTER_NAME_LABEL,
  REMOTE_CONTROL_LABEL,
} from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '../../runtime/errors';
import { REMOTE_CONTROL_DEVICE_KEY_FILE } from '../vault/remote-control-device-id-record';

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

function desktopHostPresent(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.desktopHostPresent,
    message,
    retry: { kind: 'never' },
  });
}

export function remoteControlDesktopHostPresent(): CanopyOperationError {
  return desktopHostPresent(
    `${REMOTE_CONTROL_LABEL} is already set up in the desktop app on this computer. Use it there.`,
  );
}

export function remoteControlNameSetInDesktopApp(): CanopyOperationError {
  return desktopHostPresent(
    `The desktop app handles ${REMOTE_CONTROL_LABEL} on this computer, so change the name there: Settings → ${REMOTE_CONTROL_LABEL} → ${COMPUTER_NAME_LABEL}.`,
  );
}
