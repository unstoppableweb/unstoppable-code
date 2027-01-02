import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { writeFileAtomically } from '../lib/atomic-file';
import { isRecord } from '../lib/type-guards';
import { canonicalJson, hostResultSchema } from './host-create-worktree-state';

export const ENTRY_ATTEMPT_JOURNAL_FILE = 'attempt.json';

export const ENTRY_ATTEMPT_PHASES = [
  'creating',
  'created',
  'finalized',
] as const;

const entryAttemptRecordSchema = z.object({
  version: z.literal(1),
  idempotencyKey: z.string(),
  fingerprint: z.string(),
  phase: z.enum(ENTRY_ATTEMPT_PHASES),
  taskId: z.string(),
  chatId: z.string().optional(),
  group: z.record(z.string(), z.string()).optional(),
  result: hostResultSchema.optional(),
});

export type EntryAttemptRecord = z.infer<typeof entryAttemptRecordSchema>;

export type EntryAttemptRead =
  | { kind: 'absent' }
  | { kind: 'corrupt' }
  | { kind: 'present'; record: EntryAttemptRecord };

export function createEntryFingerprint(request: {
  action: string;
  inputs: unknown;
}): string {
  return createHash('sha256')
    .update(canonicalJson({ action: request.action, inputs: request.inputs }))
    .digest('hex');
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

export async function readEntryAttempt(
  artifactsDir: string,
  idempotencyKey: string,
): Promise<EntryAttemptRead> {
  let text: string;
  try {
    text = await readFile(
      path.join(artifactsDir, ENTRY_ATTEMPT_JOURNAL_FILE),
      'utf8',
    );
  } catch (error) {
    if (isMissingFileError(error)) return { kind: 'absent' };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'corrupt' };
  }
  const record = entryAttemptRecordSchema.safeParse(parsed);
  if (!record.success) return { kind: 'corrupt' };
  return record.data.idempotencyKey === idempotencyKey
    ? { kind: 'present', record: record.data }
    : { kind: 'absent' };
}

const writeChains = new Map<string, Promise<void>>();

export function writeEntryAttempt(
  artifactsDir: string,
  record: EntryAttemptRecord,
): Promise<void> {
  const filePath = path.join(artifactsDir, ENTRY_ATTEMPT_JOURNAL_FILE);
  const snapshot = structuredClone(record);
  const previous = writeChains.get(filePath) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      await mkdir(artifactsDir, { recursive: true });
      await writeFileAtomically(
        filePath,
        `${JSON.stringify(snapshot, null, 2)}\n`,
        { encoding: 'utf8', durable: true },
      );
    });
  writeChains.set(filePath, next);
  void next
    .finally(() => {
      if (writeChains.get(filePath) === next) writeChains.delete(filePath);
    })
    .catch(() => undefined);
  return next;
}
