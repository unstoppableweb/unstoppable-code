import type {
  ExternalAgentConfirmationClass,
  ExternalAgentServer,
} from '@canopy/protocol/external-agents';

export const CONFIRMATION_CLASSES_BY_SERVER: Readonly<
  Record<ExternalAgentServer, readonly ExternalAgentConfirmationClass[]>
> = {
  account: ['profile', 'settings', 'membership', 'sharing', 'content'],
  tasks: ['task', 'pipeline'],
};
