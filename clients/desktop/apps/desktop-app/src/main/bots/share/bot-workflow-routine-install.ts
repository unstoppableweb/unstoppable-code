/**
 * Add one shared workflow routine to a shared Bot's new copy (CAN-9550
 * slice 3), held for review, as a user pipeline its routine owns. CAN-9910
 * BS-5 moved the steps to `@canopy/core-runtime/node/bots`
 * (`share/routine-install.ts`, rules I2-I11 there); this binds main's
 * create check and the one gate. Main keeps this path for its callers.
 */
import {
  checkSharedBotWorkflowRoutine,
  type SharedBotWorkflowRoutineCandidate,
} from '@canopy/pipeline-interop/shared-bot-workflow-routine';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import type { AutomationCreateRequest } from '@canopy/desktop-shared/types';
import type {
  SharedBotWorkflowRoutineAction,
  SharedWorkflowRoutine,
} from '@canopy/protocol/bots';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  installSharedBotWorkflowRoutine as installWorkflowRoutine,
  type SharedBotRoutineCreate,
  type SharedBotRoutineKey,
  type SharedBotWorkflowRoutineDependencies as WorkflowRoutineSteps,
} from './bot-routines-install';

export {
  SHARED_WORKFLOW_OWNER,
  sharedWorkflowPipelineId,
  sharedWorkflowRoutineCreateRequest,
  type StoredSharedWorkflow,
} from './bot-routines-install';
/**
 * The id rule {@link sharedWorkflowPipelineId} follows (review hold). It also
 * keeps `automations/review-hold.ts` in the Update leaf's main modules, which
 * the bot-share golden lists exactly.
 */
export { isSharedBotWorkflowId } from '../../automations/review-hold';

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

export interface SharedBotWorkflowRoutineDependencies extends Omit<
  WorkflowRoutineSteps,
  'createRoutine' | 'validateCreateRequest' | 'passesGate'
> {
  /** I5: the Add's keyed create, off and held. */
  createRoutine: (
    request: AutomationCreateRequest,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
}

/**
 * Adds `routine` to `botId` under the Add's `importKey`, checked by main's
 * `validateAutomationCreateRequest` and the one gate before any write. See
 * `installSharedBotWorkflowRoutine` in core for what it returns and throws.
 */
export function installSharedBotWorkflowRoutine(
  botId: BotId,
  importKey: string,
  routine: SharedWorkflowRoutine,
  dependencies: SharedBotWorkflowRoutineDependencies,
): Promise<boolean> {
  return installWorkflowRoutine(botId, importKey, routine, {
    ...dependencies,
    validateCreateRequest: validateAutomationCreateRequest,
    passesGate: passesSharedWorkflowGate,
  });
}
