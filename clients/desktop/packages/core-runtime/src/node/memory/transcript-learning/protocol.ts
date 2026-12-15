import { z } from 'zod';

export const CHAT_LEARNING_WORKER_LIMITS = {
  bytes: 16 * 1024 * 1024,
  rows: 20_000,
};
export const CHAT_LEARNING_WORKER_TIMEOUT_MS = 5_000;
export const CHAT_LEARNING_MAX_EVIDENCE_ENTRIES = 256;

const id = z.string().min(1).max(512);
const evidence = z
  .array(
    z.object({
      turnId: id,
      role: z.enum(['user', 'assistant']),
      text: z.string().max(3000),
      at: z.iso.datetime(),
    }),
  )
  .max(CHAT_LEARNING_MAX_EVIDENCE_ENTRIES);

export interface ChatLearningEvidenceEntry {
  turnId: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface ChatLearningExtractedFact {
  text: string;
  evidence: Array<{
    turnId: string;
    role: 'user' | 'assistant';
    quote: string;
  }>;
}

export interface ChatLearningExtraction {
  facts: ChatLearningExtractedFact[];
}

export interface ChatLearningNoteOrigin {
  organizationId?: string;
  projectId?: string;
}

export interface ChatLearningPreparedNote {
  filename: string;
  noteId: string;
  content: string;
  origin?: ChatLearningNoteOrigin;
}

export const ChatLearningWorkerRequestSchema = z.object({
  kind: z.literal('extract'),
  snapshot: z.object({
    fd: z.number().int().nonnegative(),
    size: z.number().int().min(0).max(CHAT_LEARNING_WORKER_LIMITS.bytes),
    count: z.number().int().min(0).max(CHAT_LEARNING_WORKER_LIMITS.rows),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  allowed: z.array(id).max(200),
});
export type ChatLearningWorkerRequest = z.output<
  typeof ChatLearningWorkerRequestSchema
>;

export const ChatLearningWorkerResultSchema = z.object({
  kind: z.literal('evidence'),
  evidence,
  prompt: z.string().max(24_000),
});
export type ChatLearningWorkerResult = z.output<
  typeof ChatLearningWorkerResultSchema
>;
