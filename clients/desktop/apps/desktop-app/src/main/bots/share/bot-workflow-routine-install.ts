/**
 * Add one shared workflow routine to a shared Bot's new copy (CAN-9550
 * slice 3), held for review, as a user pipeline its routine owns.
 *
 * - I2: right before the pipeline is written, the one gate runs again on
 *   the exact text being written, and that text is what the store keeps.
 * - I3: the pipeline's id comes from the copy's id and the routine's id
 *   only, and is saved as a caller-chosen id, which the store never
 *   overwrites or replays. So a retry, a restart or a lost reply never
 *   makes a second pipeline.
 * - I4: before any pipeline write the stored pipeline is read by that id
 *   and compared by content hash and owner, never by revision (a revision
 *   is per write). A pipeline that holds other text, or another owner, was
 *   changed since an earlier attempt wrote it: the routine is skipped,
 *   never bound to it and never written over it.
 * - I5: the routine is the Add's keyed create (CAN-9833), found by its key
 *   before anything is written, so it is made once.
 * - I6: once the routine exists it claims its pipeline by the one claim
 *   rule, on every attempt.
 * - I7: the routine is saved off and held; no consent turns it on here.
 * - I9: it runs the pipeline with one input, `bot_id`, the copy's own id,
 *   and both records are Personal.
 * - I11: nothing is deleted. A step that stops leaves what it wrote, and
 *   the Add's next attempt finishes it.
 */
import { createHash } from 'node:crypto';
import {
  checkSharedBotWorkflowRoutine,
  type SharedBotWorkflowRoutineCandidate,
} from '@canopy/pipeline-interop/shared-bot-workflow-routine';
import type {
  SharedBotWorkflowRoutineAction,
  SharedWorkflowRoutine,
} from '@canopy/protocol/bots';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import type { AutomationCreateRequest } from '@canopy/desktop-shared/types';
import { SHARED_BOT_WORKFLOW_ID_PREFIX } from '../../automations/review-hold';
import {
  SharedBotRoutinesUnfinishedError,
  type SharedBotRoutineCreate,
  type SharedBotRoutineKey,
} from './bot-routines-install';

/** I9: the owner of a copy's workflow and of its routine. */
export const SHARED_WORKFLOW_OWNER = serializeWorkspaceContext(
  PERSONAL_WORKSPACE_CONTEXT,
);

/** A stored user pipeline as I4 compares it. */
export interface StoredSharedWorkflow {
  /** The stored text, verbatim. */
  readonly rawContent: string | undefined;
  /** The owner recorded for it. */
  readonly owner: string | undefined;
}

export interface SharedBotWorkflowRoutineDependencies {
  /** I5: whether a routine already carries `key`. Throws when unreadable. */
  hasRoutine: (key: SharedBotRoutineKey) => Promise<boolean>;
  /** I4: the stored user pipeline `pipelineId`, or null when none. */
  readPipeline: (pipelineId: string) => Promise<StoredSharedWorkflow | null>;
  /**
   * I3: saves `rawContent` as the user pipeline `pipelineId` (a new id
   * only), owned by {@link SHARED_WORKFLOW_OWNER}. Its outcome is read back,
   * not returned.
   */
  savePipeline: (write: {
    readonly pipelineId: string;
    readonly name: string;
    readonly rawContent: string;
  }) => Promise<void>;
  /** I5: the Add's keyed create, off and held. */
  createRoutine: (
    request: AutomationCreateRequest,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  /** I6: the routine under `key` claims `pipelineId` by the one claim rule. */
  claimPipeline: (
    key: SharedBotRoutineKey,
    pipelineId: string,
  ) => Promise<void>;
}

/**
 * I3: the user pipeline id of `routineId` on the copy `botId`, a UUID
 * (version 8) from stored ids only. Its first block is the one only these
 * ids have (`isSharedBotWorkflowId`), which is how one is held for review.
 */
export function sharedWorkflowPipelineId(
  botId: BotId,
  routineId: string,
): string {
  const hex = createHash('sha256')
    .update(['canopy-shared-bot-workflow', botId, routineId].join('\0'))
    .digest('hex');
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${SHARED_BOT_WORKFLOW_ID_PREFIX}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** I9: the routine as this computer saves it, for the copy `botId`. */
export function sharedWorkflowRoutineCreateRequest(
  botId: BotId,
  routine: SharedWorkflowRoutine,
  pipelineId: string,
): AutomationCreateRequest {
  return {
    name: routine.name,
    schedule: {
      kind: 'cron',
      expression: routine.schedule.expression,
      timezone: 'local',
    },
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId,
      pipelineSource: 'user',
      inputs: { bot_id: botId },
    },
    enabled: false,
    executionContext: SHARED_WORKFLOW_OWNER,
  };
}

/** I2: the one gate, on the exact text a write is about to store. */
export async function passesSharedWorkflowGate({
  pipeline: { rawPipeline, pipelineContentHash },
  inputNames,
}: SharedBotWorkflowRoutineAction): Promise<boolean> {
  const candidate: SharedBotWorkflowRoutineCandidate = {
    rawPipeline,
    pipelineContentHash,
    inputNames,
  };
  return (await checkSharedBotWorkflowRoutine(candidate)).ok;
}

/** I4: the pipeline an earlier attempt of this Add wrote, unchanged since. */
function isWrittenByThisAdd(
  stored: StoredSharedWorkflow,
  action: SharedBotWorkflowRoutineAction,
): boolean {
  return (
    stored.owner === SHARED_WORKFLOW_OWNER &&
    stored.rawContent !== undefined &&
    createHash('sha256').update(stored.rawContent, 'utf8').digest('hex') ===
      action.pipeline.pipelineContentHash
  );
}

/**
 * Adds `routine` to `botId` under the Add's `importKey`. Returns whether the
 * copy has it from this Add: false when it is skipped (a request this
 * version can't save, or a pipeline changed since an earlier attempt).
 * Throws {@link SharedBotRoutinesUnfinishedError} when a step stops, and
 * passes on a dependency's throw (an unknown outcome); the Add's next
 * attempt repeats the routine.
 */
export async function installSharedBotWorkflowRoutine(
  botId: BotId,
  importKey: string,
  routine: SharedWorkflowRoutine,
  dependencies: SharedBotWorkflowRoutineDependencies,
): Promise<boolean> {
  const key: SharedBotRoutineKey = { importKey, sharedRoutineId: routine.id };
  const pipelineId = sharedWorkflowPipelineId(botId, routine.id);
  if (!(await dependencies.hasRoutine(key))) {
    const request = sharedWorkflowRoutineCreateRequest(
      botId,
      routine,
      pipelineId,
    );
    // The one definitive refusal of the request, decided before any write.
    if (validateAutomationCreateRequest(request) !== null) return false;
    const { rawPipeline } = routine.action.pipeline;
    // I2: the gate `load` ran, again, on the exact text written below.
    if (!(await passesSharedWorkflowGate(routine.action)))
      throw new SharedBotRoutinesUnfinishedError(false);
    let stored = await dependencies.readPipeline(pipelineId);
    if (stored === null) {
      let stopped: Error | null = null;
      try {
        await dependencies.savePipeline({
          pipelineId,
          name: routine.name,
          rawContent: rawPipeline,
        });
      } catch (error) {
        stopped =
          error instanceof Error ? error : new Error('Pipeline save stopped.');
      }
      // I4: whatever the save answered (a lost reply included), the stored
      // pipeline decides; with none, the save's own stop is passed on.
      stored = await dependencies.readPipeline(pipelineId);
      if (stored === null) {
        if (stopped !== null) throw stopped;
        throw new SharedBotRoutinesUnfinishedError(false);
      }
    }
    if (!isWrittenByThisAdd(stored, routine.action)) return false;
    const outcome = await dependencies.createRoutine(request, key);
    if (outcome !== 'saved')
      throw new SharedBotRoutinesUnfinishedError(outcome === 'labs_off');
  }
  await dependencies.claimPipeline(key, pipelineId);
  return true;
}
