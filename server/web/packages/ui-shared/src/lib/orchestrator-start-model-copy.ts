import { ORCHESTRATOR_LABEL } from '@canopy/protocol';

export interface OrchestratorStartModelRowCopy {
  readonly title: string;
  readonly description: string;
}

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
