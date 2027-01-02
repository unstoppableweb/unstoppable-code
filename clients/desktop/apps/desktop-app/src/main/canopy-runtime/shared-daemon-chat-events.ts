import type { CanopyClientStreamFrame } from '@canopy/core-client';
import {
  CORE_CHAT_EVENTS_INITIATED_REVISION,
  type CanopyStreamEnd,
  type CanopyStreamParams,
} from '@canopy/protocol/canopy-core';
import type { ChatEventsItem } from './legacy-chat-events';

export type ChatEventsParams = CanopyStreamParams<'core.chat.events'>;
export type ChatEventsFrame = CanopyClientStreamFrame<
  ChatEventsItem,
  CanopyStreamEnd<'core.chat.events'>
>;

export interface ChatEventsReader {
  readonly signal: AbortSignal;
  readonly onFrame: (frame: ChatEventsFrame) => void;
}

export type OpenChatEvents = (
  params: ChatEventsParams,
  reader: ChatEventsReader,
) => Promise<{ close(): void }>;

interface SharedStream {
  readonly readers: Set<(frame: ChatEventsFrame) => void>;
  readonly controller: AbortController;
  opened?: Promise<void>;
  handle?: { close(): void };
}

const SHARING_CLIENTS: ReadonlySet<string> = new Set([
  'electron-main-chat-push',
  'electron-main-initiated-presentation',
]);

export function sharesAllChatEvents(
  params: ChatEventsParams,
  clientInstanceId: string,
): boolean {
  return (
    params.scope === 'all' &&
    (params.cursor ?? null) === null &&
    SHARING_CLIENTS.has(clientInstanceId)
  );
}

function withInitiatedStandIns(frame: ChatEventsFrame): ChatEventsFrame {
  if (
    frame.kind === 'end' ||
    !frame.item.changes.some(({ type }) => type === 'chat.initiated')
  )
    return frame;
  return {
    ...frame,
    item: {
      ...frame.item,
      changes: frame.item.changes.map(
        (change): ChatEventsItem['changes'][number] =>
          change.type === 'chat.initiated'
            ? { type: 'tab.metadata_patched', tabId: change.chatId, patch: {} }
            : change,
      ),
    },
  };
}

export function createSharedChatEvents(open: OpenChatEvents): OpenChatEvents {
  let current: SharedStream | undefined;

  const deliver = (stream: SharedStream, frame: ChatEventsFrame): void => {
    const readers = Array.from(stream.readers);
    if (frame.kind === 'end') {
      stream.readers.clear();
      if (current === stream) current = undefined;
    }
    let failed: { readonly error: unknown } | undefined;
    for (const reader of readers) {
      if (frame.kind === 'item' && !stream.readers.has(reader)) continue;
      try {
        reader(frame);
      } catch (error) {
        failed ??= { error };
      }
    }
    if (failed) throw failed.error;
  };

  const start = async (stream: SharedStream): Promise<void> => {
    try {
      const handle = await open(
        { scope: 'all', revision: CORE_CHAT_EVENTS_INITIATED_REVISION },
        {
          signal: stream.controller.signal,
          onFrame: (frame) => deliver(stream, frame),
        },
      );
      stream.handle = handle;
      if (stream.controller.signal.aborted) handle.close();
    } catch (error) {
      if (current === stream) current = undefined;
      throw error;
    }
  };

  return async (params, { signal, onFrame }): Promise<{ close(): void }> => {
    signal.throwIfAborted();
    const stream = (current ??= {
      readers: new Set(),
      controller: new AbortController(),
    });
    const reader =
      params.revision === CORE_CHAT_EVENTS_INITIATED_REVISION
        ? (frame: ChatEventsFrame): void => onFrame(frame)
        : (frame: ChatEventsFrame): void =>
            onFrame(withInitiatedStandIns(frame));
    const close = (): void => {
      signal.removeEventListener('abort', close);
      if (!stream.readers.delete(reader) || stream.readers.size > 0) return;
      if (current === stream) current = undefined;
      stream.controller.abort();
      stream.handle?.close();
    };
    stream.readers.add(reader);
    signal.addEventListener('abort', close, { once: true });
    try {
      await (stream.opened ??= start(stream));
      signal.throwIfAborted();
    } catch (error) {
      close();
      throw error;
    }
    return { close };
  };
}
