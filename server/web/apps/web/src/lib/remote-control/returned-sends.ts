import type { SerializedFileReference } from '@canopy/ui-rich/types';

export class BufferedSendFailure extends Error {
  constructor(
    readonly chatId: string,
    cause: unknown,
  ) {
    super('Buffered message delivery failed.', { cause });
  }
}

export interface ReturnedSend {
  readonly text: string;
  readonly fileReferences: readonly SerializedFileReference[];
}

export type ChangeChatDraft = (
  change: (draft: ReturnedSend) => ReturnedSend,
) => boolean;

export function refusedSend(error: unknown): {
  readonly reason: unknown;
  readonly chatId?: string;
} {
  return error instanceof BufferedSendFailure
    ? { chatId: error.chatId, reason: error.cause }
    : { reason: error };
}

export function fileReferencesMatch(
  left: readonly SerializedFileReference[],
  right: readonly SerializedFileReference[],
): boolean {
  return (
    left.length === right.length &&
    left.every((reference, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        reference.displayPath === other.displayPath &&
        reference.absolutePath === other.absolutePath &&
        reference.repoName === other.repoName &&
        reference.kind === other.kind &&
        reference.textStart === other.textStart
      );
    })
  );
}

export function withReturnedSends(
  draft: ReturnedSend,
  sends: readonly ReturnedSend[],
): ReturnedSend {
  return sends.reduce((current, send) => {
    if (current.text.trim() === '' && current.fileReferences.length === 0)
      return send;
    if (
      current.text.trim() === send.text.trim() &&
      fileReferencesMatch(current.fileReferences, send.fileReferences)
    )
      return current;
    const start = current.text.length + 2;
    return {
      text: `${current.text}\n\n${send.text}`,
      fileReferences: [
        ...current.fileReferences,
        ...send.fileReferences.map((reference) =>
          reference.textStart === undefined
            ? reference
            : { ...reference, textStart: reference.textStart + start },
        ),
      ],
    };
  }, draft);
}
