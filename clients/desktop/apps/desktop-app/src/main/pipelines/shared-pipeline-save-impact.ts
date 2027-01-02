import type { SharedPipelineSaveImpact } from '@canopy/execution-engine/types/pipeline';

export async function getSharedPipelineSaveImpact(
  remoteId: string,
): Promise<SharedPipelineSaveImpact> {
  const { sharedAutomationDaemon } =
    await import('../automations/daemon-shared-route');
  return sharedAutomationDaemon.saveImpact(remoteId);
}
