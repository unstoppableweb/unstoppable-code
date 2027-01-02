import { useMemo } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type { SubagentViewerCapabilities } from '@canopy/ui-app/subagents';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { isWebCoreScope } from '@/lib/chat-authority';
import {
  useWebCoreServedOperationsFailed,
  useWebCoreServedOperationsKnown,
} from '@/lib/web-core-served-operations';
import type { SubagentHostScope } from './subagent-scope';
import { usePairedWorkflowRunReads } from '@/components/activity/usePairedActivityReads';

export function subagentViewerCapabilitiesFrom(
  capabilities: CanopyCapabilities,
): SubagentViewerCapabilities {
  return {
    stop: capabilities.delegationStop === true,
    messaging: capabilities.delegationMessaging === true,
    worktreeDetails: capabilities.delegationWorktreeDetails === true,
    nativeInterrupt: capabilities.nativeSubagentInterrupt === true,
    openWorkflow: capabilities.localExecution,
    stopWorkflow: capabilities.localExecution,
  };
}

export function useSubagentViewerCapabilities(
  scope: SubagentHostScope,
): SubagentViewerCapabilities {
  const capabilities = useScopeCapabilities({ projectId: scope.projectId });
  const pairedRuns = usePairedWorkflowRunReads(scope.projectId) === 'served';
  return useMemo(() => {
    const flags = subagentViewerCapabilitiesFrom(capabilities);
    return pairedRuns ? { ...flags, openWorkflow: true } : flags;
  }, [capabilities, pairedRuns]);
}

export type SubagentPanelsAvailability =
  | 'served'
  | 'pending'
  | 'failed'
  | 'unavailable';

export function useSubagentPanelsAvailability(
  scope: SubagentHostScope,
): SubagentPanelsAvailability {
  const capabilities = useScopeCapabilities({ projectId: scope.projectId });
  const manifestKnown = useWebCoreServedOperationsKnown();
  const manifestFailed = useWebCoreServedOperationsFailed();
  if (capabilities.subagentPanels === true) return 'served';
  if (isPairedComputerId(scope.projectId)) return 'unavailable';
  if (!isWebCoreScope(scope.projectId)) return 'served';
  if (manifestFailed) return 'failed';
  return manifestKnown ? 'unavailable' : 'pending';
}
