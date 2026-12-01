import type { CanopyCapabilities } from '@canopy/app-core';
import type { SubagentViewerCapabilities } from '@canopy/ui-app/subagents';

/** Viewer capabilities when the host announces nothing (default-deny). */
export const REMOTE_CONTROL_SUBAGENT_NO_CAPABILITIES: SubagentViewerCapabilities =
  {
    stop: false,
    messaging: false,
    worktreeDetails: false,
    nativeInterrupt: false,
    openWorkflow: false,
    stopWorkflow: false,
  };

/**
 * Maps the selected target's capabilities (resolved by the shell through
 * `capabilitiesForTarget`) to the subagent viewer's gates. Every field is
 * default-deny: only an explicit `true` enables a control.
 */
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

/**
 * Narrows the viewer's native Interrupt to what one cloud root chat offers
 * (CAN-5205): its Core must advertise task stop. Other roots keep the
 * target's gates.
 */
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
