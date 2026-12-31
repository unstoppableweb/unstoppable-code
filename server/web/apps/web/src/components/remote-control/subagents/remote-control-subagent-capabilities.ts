import type { CanopyCapabilities } from '@canopy/app-core';
import type { SubagentViewerCapabilities } from '@canopy/ui-app/subagents';

export const REMOTE_CONTROL_SUBAGENT_NO_CAPABILITIES: SubagentViewerCapabilities =
  {
    stop: false,
    messaging: false,
    worktreeDetails: false,
    nativeInterrupt: false,
    openWorkflow: false,
    stopWorkflow: false,
  };

export function remoteControlSubagentViewerCapabilities(
  capabilities: CanopyCapabilities | undefined,
): SubagentViewerCapabilities {
  if (!capabilities) return REMOTE_CONTROL_SUBAGENT_NO_CAPABILITIES;
  return {
    stop: capabilities.delegationStop === true,
    messaging: capabilities.delegationMessaging === true,
    worktreeDetails: capabilities.delegationWorktreeDetails === true,
    nativeInterrupt: capabilities.nativeSubagentInterrupt === true,
    openWorkflow: false,
    stopWorkflow: false,
  };
}

export function remoteControlSubagentChatCapabilities(
  capabilities: SubagentViewerCapabilities,
  chatTaskStop: boolean | undefined,
): SubagentViewerCapabilities {
  if (chatTaskStop === undefined || !capabilities.nativeInterrupt)
    return capabilities;
  return chatTaskStop
    ? capabilities
    : { ...capabilities, nativeInterrupt: false };
}
