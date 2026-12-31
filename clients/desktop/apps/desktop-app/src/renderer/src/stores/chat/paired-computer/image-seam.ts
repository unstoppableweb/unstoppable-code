export const PAIRED_IMAGE_BUSY = Object.freeze({ busy: true as const });

export type PairedImageSource = (
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  messageId: string,
  blockOrdinal: number,
) => Promise<string | null | typeof PAIRED_IMAGE_BUSY>;

let source: PairedImageSource | null = null;

export function setPairedImageSource(next: PairedImageSource | null): void {
  source = next;
}

export function pairedImageSource(): PairedImageSource | null {
  return source;
}
