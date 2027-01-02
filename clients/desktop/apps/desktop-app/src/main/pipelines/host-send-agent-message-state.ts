import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { PIPELINE_HOST_FAILURE_REASONS } from '@canopy/execution-engine/pipelines/host-actions';
import { pipelineChatSendRecordSchema } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { writeFileAtomically } from '../lib/atomic-file';
import { isRecord } from '../lib/type-guards';
import { canonicalJson } from './host-create-worktree-state';

export const SEND_JOURNAL_FILE = 'send.json';

export const SEND_JOURNAL_PHASES = [
  'creating',
  'sending',
  'steering',
  'done',
] as const;

const outputsSchema = z.record(z.string(), z.string());

export const sendHostResultSchema = z.union([
  z.strictObject({
    status: z.literal('success'),
    outputs: outputsSchema,
    chatSend: pipelineChatSendRecordSchema.optional(),
  }),
  z.strictObject({
    status: z.literal('failure'),
    failureReason: z.enum(PIPELINE_HOST_FAILURE_REASONS),
    error: z.string(),
    outputs: outputsSchema,
    chatSend: pipelineChatSendRecordSchema.optional(),
    creditsRefusal: z
      .strictObject({
        billingOwner: z.string().max(80),
        signInProvider: z.enum(['claude', 'codex', 'either']).optional(),
      })
      .optional(),
  }),
]);

const sendJournalRecordSchema = z.strictObject({
  version: z.literal(1),
  idempotencyKey: z.string(),
  fingerprint: z.string(),
  phase: z.enum(SEND_JOURNAL_PHASES),
  ids: z.strictObject({
    commandId: z.string(),
    userMessageId: z.string(),
    tabId: z.string().optional(),
    reusedTab: z.literal(true).optional(),
    createTabCommandId: z.string().optional(),
    steerCommandId: z.string(),
  }),
  chatId: z.string().optional(),
  chatCreated: z.boolean().optional(),
  queuedMessageId: z.string().optional(),
  unsent: z.literal(true).optional(),
  result: sendHostResultSchema.optional(),
});

export type SendJournalRecord = z.infer<typeof sendJournalRecordSchema>;

export type SendJournalRead =
  | { kind: 'absent' }
  | { kind: 'corrupt' }
  | { kind: 'present'; record: SendJournalRecord };

export function createSendFingerprint(parts: {
  inputs: unknown;
  owner: unknown;
  agentOrigin: unknown;
  nativeGrant?: unknown;
}): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        action: 'send-agent-message',
        inputs: parts.inputs,
        owner: parts.owner,
        agentOrigin: parts.agentOrigin ?? null,
        ...(parts.nativeGrant !== undefined
          ? { nativeGrant: parts.nativeGrant }
          : {}),
      }),
    )
    .digest('hex');
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

export async function readSendJournal(
  artifactsDir: string,
  idempotencyKey: string,
): Promise<SendJournalRead> {
  let text: string;
  try {
    text = await readFile(path.join(artifactsDir, SEND_JOURNAL_FILE), 'utf8');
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
  const record = sendJournalRecordSchema.safeParse(parsed);
  if (!record.success) return { kind: 'corrupt' };
  return record.data.idempotencyKey === idempotencyKey
    ? { kind: 'present', record: record.data }
    : { kind: 'absent' };
}

const writeChains = new Map<string, Promise<void>>();

export function writeSendJournal(
  artifactsDir: string,
  record: SendJournalRecord,
): Promise<void> {
  const filePath = path.join(artifactsDir, SEND_JOURNAL_FILE);
  const checked = sendJournalRecordSchema.safeParse(record);
  if (!checked.success) {
    return Promise.reject(
      new Error('send-agent-message journal record is invalid'),
    );
  }
  const snapshot = structuredClone(checked.data);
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
