/**
 * Moves a legacy Orchestrator task into a new Bot (CAN-9530 slice 2,
 * CAN-9555): the one route to main's `migrateLegacyTask`.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; a Remote Control bridge, another frame or any other page is
 *   refused before anything is read or written. The channel is `blocked` for
 *   Remote Control, and no agent action, tool or CLI command maps to it.
 * - Bots off: nothing is read or written.
 * - The service serializes calls per task id and journals each step, so a
 *   second window's call waits for the first and a re-call after a lost
 *   reply resumes the same Bot and archive.
 * - Rule M (CAN-9556): a call is `start` (no journal, with the fields) or
 *   `resume` (the journal's key only); the service refuses a call whose view
 *   main no longer holds, under the task's queue.
 * - Rule A (CAN-9556 custody): `delivered` names the Bot of a `done` whose
 *   handoff the Bot renderer's inbox now holds; only it removes the journal.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { BotIdSchema } from '@canopy/protocol/canopy-core';
import type {
  LegacyTaskMigrationListing,
  LegacyTaskMigrationResponse,
  LegacyTaskMigrationState,
  LegacyTaskMigrationStepName,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  LegacyTaskMigrationRequest,
  LegacyTaskMigrationResult,
  LegacyTaskMigrationStep,
} from '../bots/legacy-task-migration';
import { BotCreateRequestSchema } from './bot-create';
import { registerIpcHandler } from './register';

const TaskIdSchema = z.string().max(256).refine(isValidId);
const HandoffTextSchema = z.string().min(1).max(200_000);

/**
 * The dialog's request: a start the service journals, a resume by key, or
 * the ack that the handoff is delivered.
 */
const LegacyTaskMigrationRequestSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    taskId: TaskIdSchema,
    mode: z.literal('start'),
    handoffText: HandoffTextSchema,
    bot: BotCreateRequestSchema.omit({ idempotencyKey: true }),
  }),
  z.strictObject({
    taskId: TaskIdSchema,
    mode: z.literal('resume'),
    key: z.string().max(256),
  }),
  z.strictObject({
    taskId: TaskIdSchema,
    mode: z.literal('delivered'),
    botId: BotIdSchema,
  }),
]);

/** The read of a task's journal (CAN-9556). */
const LegacyTaskMigrationStateRequestSchema = z.strictObject({
  taskId: TaskIdSchema,
});

/** The service's `commit` is where the archive is admitted and bound. */
const STEP_NAMES: Record<LegacyTaskMigrationStep, LegacyTaskMigrationStepName> =
  {
    admission: 'admission',
    create: 'create',
    primary: 'primary',
    commit: 'accept',
    archive: 'archive',
  };

export interface LegacyTaskMigrationHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  migrate: (
    request: LegacyTaskMigrationRequest,
  ) => Promise<LegacyTaskMigrationResult>;
  /** Reads only: none, unreadable, or the journal's key, request and Bot. */
  readJournal: (taskId: string) => Promise<LegacyTaskMigrationState>;
  /** Reads only: each task with a readable journal, and its Bot's name. */
  listJournals: () => Promise<readonly LegacyTaskMigrationListing[]>;
}

function toResponse(
  result: LegacyTaskMigrationResult,
): LegacyTaskMigrationResponse {
  switch (result.status) {
    case 'done':
    case 'delivered':
      return result;
    case 'failed':
      return { ...result, step: STEP_NAMES[result.step] };
    case 'pending':
      return { status: 'pending', step: STEP_NAMES[result.step] };
  }
}

export function createLegacyTaskMigrationHandler(
  dependencies: LegacyTaskMigrationHandlerDependencies,
): (
  event: IpcMainInvokeEvent,
  request: unknown,
) => Promise<LegacyTaskMigrationResponse> {
  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Migrate moves a task only in this computer’s app window.',
      );
    const parsed = LegacyTaskMigrationRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid migrate request.');
    if (!dependencies.isEnabled())
      return { status: 'failed', step: 'admission', reason: 'experiment_off' };
    return toResponse(await dependencies.migrate(parsed.data));
  };
}

/**
 * Whether main holds a journal for the task, its key, the request it resumes
 * with and its Bot once created, so the dialog resumes it by key into that
 * Bot rather than starting a new one (CAN-9556 Rules 2 and M). Same sender
 * and Labs gate as the migrate call; no effects.
 */
export function createLegacyTaskMigrationStateHandler(
  dependencies: LegacyTaskMigrationHandlerDependencies,
): (
  event: IpcMainInvokeEvent,
  request: unknown,
) => Promise<LegacyTaskMigrationState> {
  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Migrate moves a task only in this computer’s app window.',
      );
    const parsed = LegacyTaskMigrationStateRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid migrate request.');
    if (!dependencies.isEnabled()) return { state: 'none' };
    return await dependencies.readJournal(parsed.data.taskId);
  };
}

/**
 * The tasks main holds a migration journal for (CAN-9556 Rule P), so a
 * window offers to finish each one even after its task row is gone. Same
 * sender and Labs gate as the migrate call; takes no request and has no
 * effects. Bots off lists none.
 */
export function createLegacyTaskMigrationListHandler(
  dependencies: LegacyTaskMigrationHandlerDependencies,
): (
  event: IpcMainInvokeEvent,
) => Promise<readonly LegacyTaskMigrationListing[]> {
  return async (event) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Migrate moves a task only in this computer’s app window.',
      );
    if (!dependencies.isEnabled()) return [];
    return await dependencies.listJournals();
  };
}

export function registerLegacyTaskMigrationHandler(
  dependencies: LegacyTaskMigrationHandlerDependencies,
): void {
  const handler = createLegacyTaskMigrationHandler(dependencies);
  registerIpcHandler<[unknown], LegacyTaskMigrationResponse>(
    IPC_CHANNELS.botsMigrateLegacyTask,
    (event, request) => handler(event, request),
  );
  const state = createLegacyTaskMigrationStateHandler(dependencies);
  registerIpcHandler<[unknown], LegacyTaskMigrationState>(
    IPC_CHANNELS.botsLegacyTaskMigrationState,
    (event, request) => state(event, request),
  );
  const list = createLegacyTaskMigrationListHandler(dependencies);
  registerIpcHandler<[], readonly LegacyTaskMigrationListing[]>(
    IPC_CHANNELS.botsLegacyTaskMigrations,
    (event) => list(event),
  );
}
