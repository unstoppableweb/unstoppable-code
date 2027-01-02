import {
  extractIpcErrorMessage,
  extractIpcErrorName,
} from '@canopy/protocol/app-errors/ipc-rejection';

export {
  extractIpcErrorMessage,
  extractIpcErrorName,
  ipcErrorFacts,
  projectDeletionRefusalMessage,
} from '@canopy/protocol/app-errors/ipc-rejection';

export interface FailureDetails {
  readonly shown: string;
  readonly details: string;
}

export function failureDetails(shown: string, cause: unknown): FailureDetails {
  return { shown, details: extractIpcErrorMessage(cause) };
}

export function detailsFor(
  shown: string | null | undefined,
  failure: FailureDetails | null,
): string | undefined {
  return shown && failure?.shown === shown ? failure.details : undefined;
}

export function isIpcCancellation(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  return extractIpcErrorName(error) === 'AbortError';
}
