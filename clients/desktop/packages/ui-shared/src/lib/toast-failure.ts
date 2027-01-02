import {
  AppErrorCopySchema,
  AppErrorDetailSchema,
  createAppError,
  toAppError,
  type AppError,
} from '@canopy/protocol/app-errors';

const MAX_TITLE_LENGTH = AppErrorCopySchema.shape.title.maxLength ?? 256;
const MAX_MESSAGE_LENGTH = AppErrorDetailSchema.shape.message.maxLength ?? 4096;

export function ownWorkToastError(title: string): AppError {
  const trimmed = title.trim();
  return createAppError(
    'input.not_accepted',
    trimmed === ''
      ? {}
      : { copy: { title: trimmed.slice(0, MAX_TITLE_LENGTH) } },
  );
}

export function unclassifiedToastError(failure?: unknown): AppError {
  if (typeof failure === 'string')
    return createAppError(
      'app.unexpected',
      failure.trim().length === 0
        ? {}
        : {
            detail: {
              name: 'Error',
              message: failure.slice(0, MAX_MESSAGE_LENGTH),
            },
          },
    );
  return (
    (failure === undefined ? undefined : toAppError(failure)) ??
    createAppError('app.unexpected')
  );
}
