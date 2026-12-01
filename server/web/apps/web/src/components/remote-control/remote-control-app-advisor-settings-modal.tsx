'use client';
import type { JSX } from 'react';
import { OrchestratorRemoteSettingsModal } from '@canopy/ui-app/orchestrator/OrchestratorRemoteSettingsModal';
import type { OrchestratorRemoteSettingsSource } from '@canopy/app-state';
import { useBrandOptional } from '@/components/brand-provider';

export interface RemoteControlAppAdvisorSettingsModalProps extends OrchestratorRemoteSettingsSource {
  readonly onClose: () => void;
}
export function RemoteControlAppAdvisorSettingsModal(
  props: RemoteControlAppAdvisorSettingsModalProps,
): JSX.Element {
  const brand = useBrandOptional();
  return (
    <OrchestratorRemoteSettingsModal
      {...props}
      brandDisplayName={brand?.displayName ?? 'the desktop app'}
    />
  );
}
