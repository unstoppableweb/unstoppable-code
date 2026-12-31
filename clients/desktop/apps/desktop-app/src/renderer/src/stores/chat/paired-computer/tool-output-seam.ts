import type {
  ChatVisualReadRequest,
  ChatVisualReadResult,
} from '@canopy/desktop-shared/types';
import type { PersistedToolOutputReference } from '@canopy/protocol/canopy-core/core';
import type { ToolOutputPage, ToolOutputReader } from '@canopy/ui-app';

/** One page of a paired tool result's full output, read there by ids. */
export interface PairedToolOutputRead {
  readonly messageId: string;
  readonly toolUseId: string;
  readonly requestId: string;
  readonly reference: PersistedToolOutputReference;
  readonly offset: number;
  readonly limit: number;
}

/** One byte range of a paired tool result's visual, read there by ids. */
export type PairedVisualRead = Pick<
  ChatVisualReadRequest,
  'messageId' | 'toolUseId' | 'reference' | 'offset' | 'limit'
>;

/**
 * A paired chat's full tool output (CAN-9186) and visuals (CAN-9383) pass from the paired backend
 * to the chat's output reader through this seam rather than an import, as a
 * paired chat's workflow run does.
 */
export interface PairedToolOutputSource {
  readonly read: (
    chat: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    request: PairedToolOutputRead,
  ) => Promise<{ text: string; nextOffset?: number; byteLength: number }>;
  readonly cancel: (
    chat: { readonly projectId: string },
    requestId: string,
  ) => void;
  readonly readVisual: (
    chat: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    request: PairedVisualRead,
  ) => Promise<ChatVisualReadResult>;
}

let source: PairedToolOutputSource | null = null;

export function setPairedToolOutputSource(
  next: PairedToolOutputSource | null,
): void {
  source = next;
}

export function pairedToolOutputSource(): PairedToolOutputSource | null {
  return source;
}

/**
 * A paired chat's full tool output, read from its computer by ids
 * (CAN-9186); null where that computer doesn't serve it, so the view keeps
 * saying it can't load there.
 */
export function pairedToolOutputReader(
  served: boolean,
  chat: { projectId: string; worktreeId: string; chatId: string },
): ToolOutputReader | null {
  const source = pairedToolOutputSource();
  if (!served || source === null) return null;
  return async (identity, offset, signal): Promise<ToolOutputPage> => {
    if (identity.kind !== 'reference')
      throw new Error("Couldn't load full output in this view.");
    signal.throwIfAborted();
    const requestId = crypto.randomUUID();
    const cancel = (): void => source.cancel(chat, requestId);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await source.read(chat, {
        messageId: identity.messageId,
        toolUseId: identity.toolUseId,
        requestId,
        reference: identity.reference,
        offset,
        limit: 65536,
      });
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };
}

/**
 * A paired chat's visual ranges, read from its computer by ids (CAN-9383);
 * null where that computer doesn't serve them, so the card keeps its
 * placeholder.
 */
export function pairedVisualRangeReader(
  served: boolean,
  chat: { projectId: string; worktreeId: string; chatId: string },
): ((request: ChatVisualReadRequest) => Promise<ChatVisualReadResult>) | null {
  const current = pairedToolOutputSource();
  if (!served || current === null) return null;
  return (request) =>
    current.readVisual(chat, {
      messageId: request.messageId,
      toolUseId: request.toolUseId,
      reference: request.reference,
      offset: request.offset,
      limit: request.limit,
    });
}
