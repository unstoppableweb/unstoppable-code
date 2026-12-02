import { ORCHESTRATOR_LABEL } from '@canopy/protocol';

/** The title and description of the Orchestrator settings model row. */
export interface OrchestratorStartModelRowCopy {
  readonly title: string;
  readonly description: string;
}

/**
 * The model row's copy, shared by the desktop dialog and Remote Control. With
 * Labs › Bots on, the row edits the Default Bot model (CAN-7405, BOTS-26),
 * which replaced the Orchestrator's own model for every Bot chat; otherwise
 * it edits the Orchestrator's model.
 */
export function orchestratorStartModelRowCopy(
  defaultBotModel: boolean,
): OrchestratorStartModelRowCopy {
  return defaultBotModel
    ? {
        title: 'Default Bot model',
        description: 'Model and thinking level new Bot chats start with.',
      }
    : {
        title: 'Default model',
        description: `Model and thinking level used for new ${ORCHESTRATOR_LABEL} chats.`,
      };
}
