import { createHash } from 'node:crypto';
import {
  CoreChatQueueEntryFileSchema,
  type CoreChatQueueEntryFile,
  type CORE_CHAT_QUEUE_ENTRY_FILE_KINDS,
} from '@canopy/protocol/canopy-core';

export type QueuedRowFileKind =
  (typeof CORE_CHAT_QUEUE_ENTRY_FILE_KINDS)[number];

export interface QueuedRowFile {
  readonly fileId: string;
  readonly kind: QueuedRowFileKind;
  readonly entry: unknown;
}

type Row = Readonly<Record<string, unknown>>;
type Attempt = {
  readonly attemptRef: string;
  readonly admissionGeneration: number;
};

const FILE_FIELDS: readonly (readonly [string, QueuedRowFileKind])[] = [
  ['fileReferences', 'fileReference'],
  ['attachmentPaths', 'attachmentPath'],
  ['attachmentPromptContexts', 'attachmentPromptContext'],
];

export function queuedRowFiles(
  attempt: Attempt,
  request: object,
): readonly QueuedRowFile[] {
  return FILE_FIELDS.flatMap(([field, kind]) => {
    const stored: unknown = Reflect.get(request, field);
    if (!Array.isArray(stored)) return [];
    return stored.map((entry: unknown, index) => ({
      fileId: `qf_${createHash('sha256')
        .update(
          JSON.stringify([
            attempt.attemptRef,
            attempt.admissionGeneration,
            kind,
            index,
            entry,
          ]),
        )
        .digest('base64url')}`,
      kind,
      entry,
    }));
  });
}

export function holdsQueuedRowFiles(row: object): boolean {
  return FILE_FIELDS.some(([field]) => {
    const stored: unknown = Reflect.get(row, field);
    return Array.isArray(stored) && stored.length > 0;
  });
}

export const OFFER_FILES_MAX = 3_000;
export const OFFER_FILES_BYTES = 2 * 1024 * 1024;

export function offerFilesFit(files: readonly QueuedRowFile[]): boolean {
  return readableRowFiles(files) !== undefined;
}

export function readableRowFiles(
  files: readonly QueuedRowFile[],
): readonly CoreChatQueueEntryFile[] | undefined {
  if (
    files.length > OFFER_FILES_MAX ||
    Buffer.byteLength(JSON.stringify(files), 'utf8') > OFFER_FILES_BYTES
  )
    return undefined;
  const readable: CoreChatQueueEntryFile[] = [];
  for (const file of files) {
    const parsed = CoreChatQueueEntryFileSchema.safeParse(file);
    if (!parsed.success) return undefined;
    readable.push(parsed.data);
  }
  return readable;
}

export function sameQueuedRowFiles(
  claimed: readonly { readonly fileId: string }[] | undefined,
  held: readonly QueuedRowFile[],
): boolean {
  const ids = claimed ?? [];
  return (
    ids.length === held.length &&
    ids.every(({ fileId }, at) => held[at]?.fileId === fileId)
  );
}

export function queuedRowFromAgent(
  request: Row,
  record: { readonly agentSend?: unknown; readonly agentSent?: unknown },
): boolean {
  return (
    record.agentSend !== undefined ||
    record.agentSent !== undefined ||
    (request.agentSent !== undefined && request.agentSent !== null) ||
    (request.agentSenderProvenance !== undefined &&
      request.agentSenderProvenance !== null)
  );
}
