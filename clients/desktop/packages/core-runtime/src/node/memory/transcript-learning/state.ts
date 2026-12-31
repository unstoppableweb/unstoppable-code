import { join } from 'node:path';
import { z } from 'zod';

export const CHAT_LEARNING_INTERVAL_MS = 6 * 60 * 60_000;
export const CHAT_LEARNING_RETENTION_MS = 7 * 24 * 60 * 60_000;

export const LearningTurnSchema = z.object({
  projectId: z.string(),
  worktreeId: z.string(),
  chatId: z.string(),
  userMessageId: z.string(),
  at: z.number().finite(),
  accountId: z.string().nullable(),
  accountBindingVersion: z.literal(1).optional(),
  owner: z
    .object({ organizationId: z.string(), projectId: z.string() })
    .optional(),
});
export type LearningTurn = z.output<typeof LearningTurnSchema>;
export type LearningChatRef = Pick<
  LearningTurn,
  'projectId' | 'worktreeId' | 'chatId'
>;

export const LearningStateSchema = z.object({
  version: z.literal(1),
  lastAttemptAt: z.number().finite().optional(),
  lastConsideredChat: LearningTurnSchema.pick({
    projectId: true,
    worktreeId: true,
    chatId: true,
  }).optional(),
  turns: z.array(LearningTurnSchema).max(200),
});
export type LearningState = z.output<typeof LearningStateSchema>;

const STATE_FILE = 'chat-learning-state.json';

/** Storage and cross-process locking port injected from `@canopy/memory-store`. */
export interface LearningStateStoragePort {
  withMemoryWriteLock<T>(dir: string, write: () => Promise<T>): Promise<T>;
  assertMemoryPathContained(root: string, filePath: string): Promise<void>;
  readMemoryText(filePath: string, root: string): Promise<string | null>;
  writeMemoryFileAtomically(
    root: string,
    filePath: string,
    content: string,
  ): Promise<void>;
}

export async function readLearningJson(
  dir: string,
  name: string,
  storage: LearningStateStoragePort,
): Promise<unknown> {
  const file = join(dir, name);
  await storage.assertMemoryPathContained(dir, file);
  // Corrupt state must not reset throttles or spending: only a missing file
  // reads as no state.
  const text = await storage.readMemoryText(file, dir);
  if (text === null) return undefined;
  const value: unknown = JSON.parse(text);
  return value;
}

export async function readLearningState(
  dir: string,
  storage: LearningStateStoragePort,
): Promise<LearningState> {
  const value = await readLearningJson(dir, STATE_FILE, storage);
  return value === undefined
    ? { version: 1, turns: [] }
    : LearningStateSchema.parse(value);
}

export async function updateLearningState(
  dir: string,
  update: (state: LearningState) => void,
  storage: LearningStateStoragePort,
): Promise<void> {
  await storage.withMemoryWriteLock(dir, async () => {
    const state = await readLearningState(dir, storage);
    update(state);
    await storage.writeMemoryFileAtomically(
      dir,
      join(dir, STATE_FILE),
      JSON.stringify(state),
    );
  });
}

export async function queueLearningTurn(
  dir: string,
  turn: LearningTurn,
  storage: LearningStateStoragePort,
): Promise<void> {
  await updateLearningState(
    dir,
    (state) => {
      state.turns = state.turns.filter(
        (entry) =>
          entry.at >= turn.at - CHAT_LEARNING_RETENTION_MS &&
          (entry.userMessageId !== turn.userMessageId ||
            entry.chatId !== turn.chatId ||
            entry.projectId !== turn.projectId ||
            entry.worktreeId !== turn.worktreeId),
      );
      state.turns.push(turn);
      state.turns = state.turns.slice(-200);
    },
    storage,
  );
}
