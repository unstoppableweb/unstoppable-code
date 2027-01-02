import type { ComponentsLabEntry } from './componentsLabCatalog';
import { OrchestratorIdentitySpecimen } from './componentsLabOrchestratorIdentity';
import { OrchestratorRetentionSpecimen } from './componentsLabOrchestratorRetention';

export const ORCHESTRATOR_IDENTITY_LAB_ENTRIES: readonly ComponentsLabEntry[] =
  [
    {
      id: 'orchestrator-identity-field',
      name: 'Default Bot identity rows',
      group: 'Unified',
      note: 'The avatar and name rows in the default Bot’s settings: default name, renamed with Reset, a name already used, and saving.',
      source: 'packages/ui-app/src/bots/OrchestratorAvatarField.tsx',
      prs: [],
      View: OrchestratorIdentitySpecimen,
    },
    {
      id: 'orchestrator-retention-rows',
      name: 'Default Bot chat cleanup rows',
      group: 'Unified',
      note: 'The rows on Advanced in the default Bot’s settings that say how long deleted chats are kept and whether idle chats are deleted.',
      source: 'packages/ui-shared/src/components/OrchestratorRetentionRows.tsx',
      prs: [],
      View: OrchestratorRetentionSpecimen,
    },
  ];
