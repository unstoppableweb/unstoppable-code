import type { ChatContentSource } from './content-lineage-rules';

/**
 * The record of where a chat's content went couldn't be written, so the
 * content wasn't sent or read (CAN-10777).
 */
export class ContentLineageUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      "Couldn't record where this chat's content goes, so this didn't go ahead. Check that the app can write to its data folder, then try again.",
    );
    this.name = 'ContentLineageUnavailableError';
    Object.defineProperty(this, 'cause', { value: cause });
  }
}

/**
 * Records, durably and before the content goes, that content from `source`
 * goes to another chat (`ChatSecretStore.noteContentShared`, CAN-10777).
 * Rejects with {@link ContentLineageUnavailableError} when it can't be
 * recorded durably; the caller must not send or return the content then.
 * A store that won't load restarts tracking instead of refusing. The store
 * loads on first use, so the senders and readers that call this don't
 * carry its module graph.
 */
export async function noteContentShared(
  source: ChatContentSource,
): Promise<void> {
  // A source with no project is a caller's bug, not a write failure.
  if (!source.projectId) throw new Error('A content source needs a project.');
  const { getChatSecretStore } = await import('./chat-secret-store');
  try {
    await getChatSecretStore().noteContentShared(source);
  } catch (error) {
    throw new ContentLineageUnavailableError(error);
  }
}

/**
 * Marks `source` as {@link noteContentShared} does, or returns the refusal's
 * plain message when the mark can't be written, for the caller to answer in
 * its own typed form (`policy_blocked` for agent actions, text for tools).
 * Null once marked.
 */
export async function contentShareRefusal(
  source: ChatContentSource,
): Promise<string | null> {
  try {
    await noteContentShared(source);
    return null;
  } catch (error) {
    if (error instanceof ContentLineageUnavailableError) return error.message;
    throw error;
  }
}
