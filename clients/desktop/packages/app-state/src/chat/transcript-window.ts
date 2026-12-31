export interface TranscriptWindowIdentity {
  readonly chatId: string;
  readonly generation: number;
}

export function isTranscriptPageForCurrentWindow(
  requested: TranscriptWindowIdentity,
  current: TranscriptWindowIdentity | undefined,
): boolean {
  return (
    current !== undefined &&
    current.chatId === requested.chatId &&
    current.generation === requested.generation
  );
}
