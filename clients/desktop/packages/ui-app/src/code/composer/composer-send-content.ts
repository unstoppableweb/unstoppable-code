export function composerHasSendableContent(input: {
  readonly text: string;
  readonly attachmentCount: number;
  readonly fileReferenceCount?: number;
  readonly attachmentsCarried?: boolean;
}): boolean {
  if (input.text.trim().length > 0) return true;
  if ((input.fileReferenceCount ?? 0) > 0) return true;
  return (input.attachmentsCarried ?? true) && input.attachmentCount > 0;
}
