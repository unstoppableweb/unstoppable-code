import {
  isNativeSubagentKind,
  isSubagentGroupKind,
  nativeSubagentInterruptSupported,
  type SubagentKind,
} from '@canopy/ui-shared';
import type { SubagentViewerCapabilities } from './types';

export function subagentCapabilitiesForKind(
  capabilities: SubagentViewerCapabilities,
  kind: SubagentKind,
): SubagentViewerCapabilities {
  if (kind === 'managed') return capabilities;

  const workflowReadOnly =
    kind === 'workflow-agent' || isSubagentGroupKind(kind);
  const nativeInterrupt =
    workflowReadOnly ||
    (isNativeSubagentKind(kind) && !nativeSubagentInterruptSupported(kind))
      ? false
      : capabilities.nativeInterrupt;
  const stop = workflowReadOnly ? false : capabilities.stop;
  const messaging = workflowReadOnly ? false : capabilities.messaging;
  const worktreeDetails = workflowReadOnly
    ? false
    : capabilities.worktreeDetails;
  if (
    nativeInterrupt === capabilities.nativeInterrupt &&
    stop === capabilities.stop &&
    messaging === capabilities.messaging &&
    worktreeDetails === capabilities.worktreeDetails
  ) {
    return capabilities;
  }
  return { ...capabilities, nativeInterrupt, stop, messaging, worktreeDetails };
}
