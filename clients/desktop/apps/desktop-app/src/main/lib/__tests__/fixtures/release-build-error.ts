import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/desktop-shared/ipc/app-error-rejection';
import {
  AppErrorSchema,
  presentAppError,
  type AppError,
} from '@canopy/protocol/app-errors';
import { inlineFailure } from '../../../../renderer/src/lib/inline-app-error';
import * as appErrorPolicy from '../../../ipc/app-error-policy';
import { toIpcRejection } from '../../../ipc/app-error-rejection';

export const GENERIC_FAILURE =
  'Something went wrong. Reload to get back to a working state.';

export function inReleaseBuild(
  channel: string,
  thrown: unknown,
): {
  readonly shown: string;
  readonly sent: string;
} {
  const release = jest
    .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
    .mockReturnValue(false);
  let rejection: Error;
  try {
    rejection = toIpcRejection(channel, thrown);
  } finally {
    release.mockRestore();
  }
  const sent = formatIpcLegacyError(
    channel,
    `${rejection.name}: ${rejection.message}`,
  );
  const { error } = inlineFailure(
    AppErrorSchema.parse(decodeIpcAppError(sent)?.appError),
    "Couldn't finish.",
  );
  const copy: AppError['copy'] =
    typeof error === 'string'
      ? { title: error }
      : presentAppError(error, {}).copy;
  return {
    shown: [copy.title, copy.description].filter(Boolean).join(' '),
    sent,
  };
}
