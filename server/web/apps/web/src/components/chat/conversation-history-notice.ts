import {
  CONVERSATION_TOO_LARGE,
  CONVERSATION_UNSCOPED,
} from '@/lib/cloud-client/session-v2/host-binding';
import { CONVERSATION_NOT_LOADED } from '@/lib/cloud-client/session-v2/store';

const shown = (message: string): string | null =>
  message === CONVERSATION_NOT_LOADED || message === CONVERSATION_UNSCOPED
    ? null
    : message;

export function conversationHistoryNotice(input: {
  readonly loadError: string | undefined;
  readonly olderError:
    | { readonly message: string; readonly retryable: boolean }
    | null
    | undefined;
  readonly authoritative: boolean | undefined;
}): {
  readonly message: string | null;
  readonly retry: 'chat' | 'older' | 'reload' | null;
} | null {
  const { loadError, olderError, authoritative } = input;
  if (loadError !== undefined)
    return {
      message: shown(loadError),
      retry:
        loadError === CONVERSATION_TOO_LARGE
          ? null
          : loadError === CONVERSATION_UNSCOPED
            ? 'reload'
            : 'chat',
    };
  if (olderError != null)
    return {
      message: shown(olderError.message),
      retry: olderError.retryable ? 'older' : null,
    };
  return authoritative === false ? { message: null, retry: 'reload' } : null;
}
