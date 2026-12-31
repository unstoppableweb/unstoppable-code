import { z } from 'zod';

export type TurnOrigin = 'user' | 'steer' | 'autonomous' | 'restart';

export interface SpawnedBy {
  taskId?: string;
  toolUseId?: string;
  event?: true;
  scheduled?: true;
  toolsLoaded?: true;
  peerMessage?: true;
}

export interface TurnBinding {
  turnId: string;
  origin: TurnOrigin;
  binding: 'pending' | 'bound' | 'unbound';
  submissionIds: string[];
  userMessageIds: string[];
  providerUserMessageUuids: string[];
  providerOriginKind?: string;
  resultIndex?: number;
  spawnedBy?: SpawnedBy;
}

export interface ProducerBase {
  version: 1;
  provider:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
  projectId: string;
  worktreeId: string;
  chatId: string;
  processEpoch?: string;
  sequence: number;
  eventId: string;
  observedAtMs: number;
  providerSessionId?: string;
  sourceFrameUuid?: string;
}

export interface TurnStarted extends ProducerBase, TurnBinding {
  type: 'TurnStarted';
  phase: 'start' | 'binding-update';
  startedAtMs: number;
}

export interface TurnEnded extends ProducerBase, TurnBinding {
  type: 'TurnEnded';
  endedAtMs: number;
  outcome: 'completed' | 'cancelled' | 'failed';
  terminalReason?: string;
  durationMs?: number;
  source: 'result' | 'abort-fallback' | 'turn-completed';
}

export interface SessionState extends ProducerBase {
  type: 'SessionState';
  state: 'running' | 'requires_action' | 'idle' | 'reconnecting';
  observedDuringTurnId?: string;
  source: 'provider' | 'result-fallback';
}

export interface BackgroundSet extends ProducerBase {
  type: 'BackgroundSet';
  semantics: 'replace';
  observedDuringTurnId?: string;
  native: Array<{
    id: string;
    taskType?: string;
    toolUseId?: string;
    spawnedByTurnId?: string;
  }>;
  managed: { live: number; queued: number };
}

export type ChatTurnLifecycleEvent =
  | TurnStarted
  | TurnEnded
  | SessionState
  | BackgroundSet;

export type ClaudeLifecycleEvent = ChatTurnLifecycleEvent;

const identifierSchema = z.string().min(1).max(512);
const timestampSchema = z.number().finite().nonnegative();

export const TurnOriginSchema = z.enum([
  'user',
  'steer',
  'autonomous',
  'restart',
]);

export const SpawnedBySchema = z.strictObject({
  taskId: identifierSchema.optional(),
  toolUseId: identifierSchema.optional(),
  event: z.literal(true).optional(),
  scheduled: z.literal(true).optional(),
  toolsLoaded: z.literal(true).optional(),
  peerMessage: z.literal(true).optional(),
});

export const TurnStartedSchema = z.strictObject({
  version: z.literal(1),
  provider: z.enum([
    'claude',
    'codex',
    'cursor',
    'copilot',
    'antigravity',
    'opencode',
  ]),
  projectId: identifierSchema,
  worktreeId: identifierSchema,
  chatId: identifierSchema,
  processEpoch: identifierSchema.optional(),
  sequence: z.number().int().positive(),
  eventId: identifierSchema,
  observedAtMs: timestampSchema,
  providerSessionId: identifierSchema.optional(),
  sourceFrameUuid: identifierSchema.optional(),
  turnId: identifierSchema,
  origin: TurnOriginSchema,
  binding: z.enum(['pending', 'bound', 'unbound']),
  submissionIds: z.array(identifierSchema),
  userMessageIds: z.array(identifierSchema),
  providerUserMessageUuids: z.array(identifierSchema),
  providerOriginKind: z.string().optional(),
  resultIndex: z.number().int().nonnegative().optional(),
  spawnedBy: SpawnedBySchema.optional(),
  type: z.literal('TurnStarted'),
  phase: z.enum(['start', 'binding-update']),
  startedAtMs: timestampSchema,
});

export const TurnEndedSchema = z.strictObject({
  version: z.literal(1),
  provider: z.enum([
    'claude',
    'codex',
    'cursor',
    'copilot',
    'antigravity',
    'opencode',
  ]),
  projectId: identifierSchema,
  worktreeId: identifierSchema,
  chatId: identifierSchema,
  processEpoch: identifierSchema.optional(),
  sequence: z.number().int().positive(),
  eventId: identifierSchema,
  observedAtMs: timestampSchema,
  providerSessionId: identifierSchema.optional(),
  sourceFrameUuid: identifierSchema.optional(),
  turnId: identifierSchema,
  origin: TurnOriginSchema,
  binding: z.enum(['pending', 'bound', 'unbound']),
  submissionIds: z.array(identifierSchema),
  userMessageIds: z.array(identifierSchema),
  providerUserMessageUuids: z.array(identifierSchema),
  providerOriginKind: z.string().optional(),
  resultIndex: z.number().int().nonnegative().optional(),
  spawnedBy: SpawnedBySchema.optional(),
  type: z.literal('TurnEnded'),
  endedAtMs: timestampSchema,
  outcome: z.enum(['completed', 'cancelled', 'failed']),
  terminalReason: z.string().optional(),
  durationMs: timestampSchema.optional(),
  source: z.enum(['result', 'abort-fallback', 'turn-completed']),
});

export const SessionStateSchema = z.strictObject({
  version: z.literal(1),
  provider: z.enum([
    'claude',
    'codex',
    'cursor',
    'copilot',
    'antigravity',
    'opencode',
  ]),
  projectId: identifierSchema,
  worktreeId: identifierSchema,
  chatId: identifierSchema,
  processEpoch: identifierSchema.optional(),
  sequence: z.number().int().positive(),
  eventId: identifierSchema,
  observedAtMs: timestampSchema,
  providerSessionId: identifierSchema.optional(),
  sourceFrameUuid: identifierSchema.optional(),
  type: z.literal('SessionState'),
  state: z.enum(['running', 'requires_action', 'idle', 'reconnecting']),
  observedDuringTurnId: identifierSchema.optional(),
  source: z.enum(['provider', 'result-fallback']),
});

export const BackgroundSetSchema = z.strictObject({
  version: z.literal(1),
  provider: z.enum([
    'claude',
    'codex',
    'cursor',
    'copilot',
    'antigravity',
    'opencode',
  ]),
  projectId: identifierSchema,
  worktreeId: identifierSchema,
  chatId: identifierSchema,
  processEpoch: identifierSchema.optional(),
  sequence: z.number().int().positive(),
  eventId: identifierSchema,
  observedAtMs: timestampSchema,
  providerSessionId: identifierSchema.optional(),
  sourceFrameUuid: identifierSchema.optional(),
  type: z.literal('BackgroundSet'),
  semantics: z.literal('replace'),
  observedDuringTurnId: identifierSchema.optional(),
  native: z.array(
    z.strictObject({
      id: identifierSchema,
      taskType: z.string().optional(),
      toolUseId: identifierSchema.optional(),
      spawnedByTurnId: identifierSchema.optional(),
    }),
  ),
  managed: z.strictObject({
    live: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
  }),
});

export const ChatTurnLifecycleEventSchema = z.discriminatedUnion('type', [
  TurnStartedSchema,
  TurnEndedSchema,
  SessionStateSchema,
  BackgroundSetSchema,
]);
