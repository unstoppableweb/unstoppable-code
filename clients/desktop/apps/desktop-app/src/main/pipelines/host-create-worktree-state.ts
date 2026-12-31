import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { PIPELINE_HOST_FAILURE_REASONS } from '@canopy/execution-engine/pipelines/host-actions';
import type { CreateWorktreeInputs } from '@canopy/execution-engine/pipelines/host-create-worktree';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import { writeFileAtomically } from '../lib/atomic-file';
import { isRecord } from '../lib/type-guards';

export const ATTEMPT_JOURNAL_FILE = 'attempt.json';

export const ATTEMPT_PHASES = [
  'creating',
  'created',
  'setup_starting',
  'setup_running',
  'finalized',
  'uncertain',
] as const;

const attemptScriptSchema = z.object({
  scriptKey: z.string(),
  runId: z.string(),
  target: z.enum(['project', 'workspace-root', 'workspace-repo']),
  lifecycle: z.enum(['before-setup', 'setup', 'after-setup']),
  repoId: z.string().optional(),
  logProjectId: z.string().optional(),
  logFile: z.string().optional(),
});

export type AttemptScript = z.infer<typeof attemptScriptSchema>;

export const hostResultSchema = z.union([
  z.object({
    status: z.literal('success'),
    outputs: z.record(z.string(), z.string()),
  }),
  z.object({
    status: z.literal('failure'),
    failureReason: z.enum(PIPELINE_HOST_FAILURE_REASONS),
    error: z.string(),
    outputs: z.record(z.string(), z.string()),
  }),
]);

const attemptRecordSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  owner: z.string().nullable(),
  attempt: z.object({
    executionId: z.string(),
    jobId: z.string(),
    childId: z.string().optional(),
    stepId: z.string(),
    attempt: z.number(),
    iteration: z.number(),
  }),
  phase: z.enum(ATTEMPT_PHASES),
  worktree: z
    .object({
      taskId: z.string(),
      branchName: z.string(),
      createdAt: z.string(),
      path: z.string(),
      workspaceKind: z.enum(['single-repo', 'multi-repo']),
    })
    .optional(),
  setupConfigured: z.boolean().optional(),
  setupSettled: z.boolean().optional(),
  setupRunFailed: z.boolean().optional(),
  scripts: z.array(attemptScriptSchema),
  group: z.record(z.string(), z.string()).optional(),
  result: hostResultSchema.optional(),
});

export type AttemptRecord = z.infer<typeof attemptRecordSchema>;

export type AttemptRead =
  | { kind: 'absent' }
  | { kind: 'corrupt' }
  | { kind: 'ok'; record: AttemptRecord };

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function createWorktreeRequestFingerprint(
  inputs: CreateWorktreeInputs,
): string {
  return createHash('sha256').update(canonicalJson(inputs)).digest('hex');
}

export function newAttemptRecord(
  inputs: CreateWorktreeInputs,
  caller: PipelineHostActionCaller,
): AttemptRecord {
  return {
    version: 1,
    fingerprint: createWorktreeRequestFingerprint(inputs),
    owner: caller.executionContext ?? null,
    attempt: {
      executionId: caller.executionId,
      jobId: caller.jobId,
      ...(caller.childId !== undefined ? { childId: caller.childId } : {}),
      stepId: caller.stepId,
      attempt: caller.attempt,
      iteration: caller.iteration,
    },
    phase: 'creating',
    scripts: [],
  };
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

export async function readAttemptRecord(
  artifactsDir: string,
): Promise<AttemptRead> {
  let text: string;
  try {
    text = await readFile(
      path.join(artifactsDir, ATTEMPT_JOURNAL_FILE),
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
  const record = attemptRecordSchema.safeParse(parsed);
  return record.success
    ? { kind: 'ok', record: record.data }
    : { kind: 'corrupt' };
}

const writeChains = new Map<string, Promise<void>>();

export function writeAttemptRecord(
  artifactsDir: string,
  record: AttemptRecord,
): Promise<void> {
  const filePath = path.join(artifactsDir, ATTEMPT_JOURNAL_FILE);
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
