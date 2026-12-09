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
 *   reply resumes the same Bot, send and archive.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type {
  LegacyTaskMigrationResponse,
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

/** The dialog's request; the service journals it on the first call. */
const LegacyTaskMigrationRequestSchema = z.strictObject({
  taskId: z.string().max(256).refine(isValidId),
  handoffText: z.string().min(1).max(200_000),
  bot: BotCreateRequestSchema.omit({ idempotencyKey: true }),
});

/** The service's `commit` is where acceptance is confirmed and rebound. */
const STEP_NAMES: Record<LegacyTaskMigrationStep, LegacyTaskMigrationStepName> =
  {
    admission: 'admission',
    create: 'create',
    primary: 'primary',
    send: 'send',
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
}

function toResponse(
  result: LegacyTaskMigrationResult,
): LegacyTaskMigrationResponse {
  switch (result.status) {
    case 'done':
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

export function registerLegacyTaskMigrationHandler(
  dependencies: LegacyTaskMigrationHandlerDependencies,
): void {
  const handler = createLegacyTaskMigrationHandler(dependencies);
  registerIpcHandler<[unknown], LegacyTaskMigrationResponse>(
    IPC_CHANNELS.botsMigrateLegacyTask,
    (event, request) => handler(event, request),
  );
}
