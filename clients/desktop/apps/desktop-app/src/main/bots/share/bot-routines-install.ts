/**
 * Add a shared Bot's chat routines to its new copy (CAN-9833), each off and
 * held for review. CAN-9910 BS-4 moved the steps to
 * `@canopy/core-runtime/node/bots` (`share/routine-install.ts`); callers pass
 * main's create check and model-field split. Main keeps this path for them.
 * BS-5 added the workflow routine steps and the routine projection there;
 * main binds their ports in `bot-workflow-routine-install.ts`,
 * `bot-update-diff.ts` and `import-shared-bot.ts`.
 */
export {
  installSharedBotRoutines,
  installSharedBotWorkflowRoutine,
  routineProjectionHash,
  SHARED_WORKFLOW_OWNER,
  sharedRoutineConsented,
  sharedRoutineCreateRequest,
  SharedBotRoutinesUnfinishedError,
  sharedWorkflowPipelineId,
  sharedWorkflowRoutineCreateRequest,
  type SharedBotRoutineCreate,
  type SharedBotRoutineKey,
  type SharedBotWorkflowRoutineDependencies,
  type StoredSharedWorkflow,
} from '@canopy/core-runtime/node/bots/share/routine-install';
