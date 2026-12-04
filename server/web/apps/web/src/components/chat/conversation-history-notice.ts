import {
  CONVERSATION_TOO_LARGE,
  CONVERSATION_UNSCOPED,
} from '@/lib/cloud-client/session-v2/host-binding';
import { CONVERSATION_NOT_LOADED } from '@/lib/cloud-client/session-v2/store';

/** Generic failures show the title alone: its Try again says what to do. */
const shown = (message: string): string | null =>
  message === CONVERSATION_NOT_LOADED || message === CONVERSATION_UNSCOPED
    ? null
    : message;

/**
 * What a cloud chat's "Couldn't load chat history" notice says, and what its
 * Try again does (CAN-6924): the snapshot's failure first, else an older
 * page's, else a history the listing could not read. Null: no notice. A
 * failure refused for good (one message too large) has no Try again.
 */
export function conversationHistoryNotice(input: {
  /** The snapshot's typed failure. */
  readonly loadError: string | undefined;
  /** The last older page's failure, apart from the snapshot's. */
  readonly olderError:
    | { readonly message: string; readonly retryable: boolean }
    | null
    | undefined;
  /** False when the listing's history read was not authoritative. */
  readonly authoritative: boolean | undefined;
}): {
  readonly message: string | null;
  readonly retry: 'chat' | 'older' | 'reload' | null;
} | null {
  const { loadError, olderError, authoritative } = input;
  if (loadError !== undefined)
    return {
      message: shown(loadError),
      // A chat the web core does not scope yet comes back with the listing.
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
