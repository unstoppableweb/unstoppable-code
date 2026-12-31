/** That computer turned the read away for now; it may be asked again (CAN-9639). */
export const PAIRED_IMAGE_BUSY = Object.freeze({ busy: true as const });

/** A paired chat's saved image as a data URL, null, or busy (CAN-9186). */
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
