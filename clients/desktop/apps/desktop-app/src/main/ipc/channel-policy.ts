import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

export const IPC_PRIVATE_CHANNELS = new Set<string>([
  // Startup has its own loading state; keep its channel out of IPC error sources.
  IPC_CHANNELS.appWorkspaceStartupWait,
  // The Generate tab shows its own spinner while a Bot avatar generates.
  IPC_CHANNELS.botsGenerateAvatar,
  // The Share dialog's problems table shows its own spinner while it fixes.
  IPC_CHANNELS.botsShareFixLines,
  // The New Bot setup shows its own status while it describes a typed job.
  IPC_CHANNELS.botsSuggestJob,
  // Even a decision count would disclose that a private relationship exists.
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
