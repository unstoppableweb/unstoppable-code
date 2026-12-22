import type { SharedPipelineSaveImpact } from '@canopy/execution-engine/types/pipeline';

export async function getSharedPipelineSaveImpact(
  remoteId: string,
): Promise<SharedPipelineSaveImpact> {
  // CAN-9910 W623: core-daemon reads the committed schedules, each linked
  // share and the selected workspace context, and names a schedule only
  // when that context can see it. With the daemon unavailable the read
  // fails, and the editor treats an unknown impact as affected and asks
  // before saving.
  const { sharedAutomationDaemon } =
    await import('../automations/daemon-shared-route');
  return sharedAutomationDaemon.saveImpact(remoteId);
}
