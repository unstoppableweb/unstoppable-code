import type {
  ExternalAgentConfirmationClass,
  ExternalAgentServer,
} from '@canopy/protocol/external-agents';

/** The write-confirmation classes each browser server actually offers. */
export const CONFIRMATION_CLASSES_BY_SERVER: Readonly<
  Record<ExternalAgentServer, readonly ExternalAgentConfirmationClass[]>
> = {
  account: ['profile', 'settings', 'membership', 'sharing', 'content'],
  tasks: ['task', 'pipeline'],
};
