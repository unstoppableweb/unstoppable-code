'use client';
import type { JSX } from 'react';
import {
  OrchestratorRemoteSettingsModal,
  type OrchestratorRemoteSettingsModalProps,
} from '@canopy/ui-app/orchestrator/OrchestratorRemoteSettingsModal';
import { useBrandOptional } from '@/components/brand-provider';

export type RemoteControlAppAdvisorSettingsModalProps = Omit<
  OrchestratorRemoteSettingsModalProps,
  'brandDisplayName'
>;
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
