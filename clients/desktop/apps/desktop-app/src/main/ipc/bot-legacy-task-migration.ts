import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  BotIdSchema,
  type BotLegacyMigrationRunParams,
  type BotLegacyMigrationRunResult,
  type BotLegacyMigrationStep,
} from '@canopy/protocol/canopy-core';
import type {
  LegacyTaskMigrationListing,
  LegacyTaskMigrationResponse,
  LegacyTaskMigrationState,
  LegacyTaskMigrationStepName,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { BotCreateEntryRequestSchema } from './bot-create';
import { registerIpcHandler } from './register';

const TaskIdSchema = z.string().max(256).refine(isValidId);
const HandoffTextSchema = z.string().min(1).max(200_000);

const LegacyTaskMigrationRequestSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    taskId: TaskIdSchema,
    mode: z.literal('start'),
    handoffText: HandoffTextSchema,
    bot: BotCreateEntryRequestSchema.omit({ idempotencyKey: true }),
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

const LegacyTaskMigrationStateRequestSchema = z.strictObject({
  taskId: TaskIdSchema,
});

const STEP_NAMES: Record<BotLegacyMigrationStep, LegacyTaskMigrationStepName> =
  {
    admission: 'admission',
    create: 'create',
    primary: 'primary',
    commit: 'accept',
    archive: 'archive',
  };

export interface LegacyTaskMigrationHandlerDependencies {
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  migrate: (
    request: BotLegacyMigrationRunParams,
  ) => Promise<BotLegacyMigrationRunResult>;
  readJournal: (taskId: string) => Promise<LegacyTaskMigrationState>;
  listJournals: () => Promise<readonly LegacyTaskMigrationListing[]>;
}

function toResponse(
  result: BotLegacyMigrationRunResult,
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
