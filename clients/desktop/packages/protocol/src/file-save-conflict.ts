import { classifyError } from './app-errors/classification';

export class FileSaveConflictError extends Error {
  override readonly name = 'FileSaveConflictError';

  constructor(message = 'The document changed after you started editing.') {
    super(message);
    classifyError(this, 'external.state_changed');
  }
}

export function isFileSaveConflictError(
  error: unknown,
): error is FileSaveConflictError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'FileSaveConflictError' &&
    'message' in error &&
    typeof error.message === 'string'
  );
}
