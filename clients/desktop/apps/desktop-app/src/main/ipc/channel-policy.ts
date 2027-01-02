import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

export const IPC_PRIVATE_CHANNELS = new Set<string>([
  IPC_CHANNELS.appWorkspaceStartupWait,
  IPC_CHANNELS.botsGenerateAvatar,
  IPC_CHANNELS.botsShareFixLines,
  IPC_CHANNELS.botsSuggestJob,
  IPC_CHANNELS.orgProjectLinksList,
  IPC_CHANNELS.orgProjectLinksDecide,
  IPC_CHANNELS.scriptRun,
  IPC_CHANNELS.approvalSecretInput,
  IPC_CHANNELS.secretRequestSubmit,
  IPC_CHANNELS.secretRequestDecline,
  IPC_CHANNELS.agentSecretsList,
  IPC_CHANNELS.agentSecretsRevoke,
  IPC_CHANNELS.agentSecretsStorePasted,
  IPC_CHANNELS.agentSecretsRestart,
]);
