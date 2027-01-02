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
} from '@canopy/core-runtime/node/bots/share/routine-install';

export {
  SHARED_WORKFLOW_OWNER,
  sharedWorkflowPipelineId,
  type StoredSharedWorkflow,
} from '@canopy/core-runtime/node/bots/share/routine-install';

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
  createRoutine: (
    request: AutomationCreateRequest,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
}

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
