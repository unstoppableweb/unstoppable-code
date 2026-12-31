import type { ChatSendRefusal } from '@canopy/desktop-shared/types';

const refusedAfterSave = new WeakSet<Error>();

export function markRefusedAfterSave(error: unknown): void {
  if (error instanceof Error) refusedAfterSave.add(error);
}

export function savedSendRefusal(error: unknown): ChatSendRefusal | undefined {
  return error instanceof Error && refusedAfterSave.has(error)
    ? {
        code: 'background_service_unavailable',
        message: error.message,
        saved: true,
      }
    : undefined;
}
