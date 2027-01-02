import type { CanopyCapabilities } from '@canopy/app-core';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { useWorkspaceCapabilities } from '@canopy/app-state/CanopyClientProvider';
import { useStore } from 'zustand';
import { cloudCoworkStore } from '@/cloud-chats/cloud-cowork-store';
import { cloudProjectIsCowork } from '@/cloud-chats/cloud-project-kind';
import { cloudTerminalsEnabled } from '@/lib/web-core-scope-capabilities';
import {
  useWebCoreServesChatFork,
  useWebCoreServesCost,
  useWebCoreServesDelegationStop,
} from '@/lib/web-core-served-operations';
import {
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
} from '@/stores/chat/paired-computer/connection-store';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useOneWindowEnabledWhen } from '@/stores/oneWindowStore';

export function useScopeCapabilities(scope: {
  readonly projectId: string;
}): CanopyCapabilities {
  const isPaired = isPairedComputerId(scope.projectId);
  useFeatureFlagsStore((s) => cloudTerminalsEnabled(s.isEnabled));
  useWebCoreServesCost();
  useWebCoreServesChatFork();
  useWebCoreServesDelegationStop();
  useStore(cloudCoworkStore, (state) =>
    cloudProjectIsCowork(scope.projectId, state.projects),
  );
  useOneWindowEnabledWhen(isPaired);
  usePairedComputerConnectionStore((state) =>
    isPaired
      ? pairedComputerConnectionForProject(state, scope.projectId)?.state
      : undefined,
  );
  return useWorkspaceCapabilities(scope.projectId);
}
