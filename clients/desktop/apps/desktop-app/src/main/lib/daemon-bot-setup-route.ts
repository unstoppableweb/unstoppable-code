import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { getDaemonPipelineOwnerClient } from '../canopy-runtime/electron-daemon-owner';
import {
  DAEMON_BOTS_PLATFORMS,
  isCurrentBotsGateGeneration,
  syncEffectiveBotsGateForDaemon,
} from './daemon-bots-route';

/** Only the proven owner can confirm pins. Never read the index in main. */
export async function readBotSetupPinsInDaemon(
  projectIds: string[],
): Promise<string[]> {
  if (!DAEMON_BOTS_PLATFORMS[hostPlatformOperatingSystem()]) return [];
  const generation = await syncEffectiveBotsGateForDaemon();
  if (!generation) return [];
  const client = await getDaemonPipelineOwnerClient();
  if (!client.manifest.has('operations', 'core.bots.setup.pins')) return [];
  if (!isCurrentBotsGateGeneration(generation)) return [];
  const { pins } = await client.query('core.bots.setup.pins', { projectIds });
  if (!isCurrentBotsGateGeneration(generation)) return [];
  const confirmed = new Set(pins);
  return projectIds.filter((id) => confirmed.has(id));
}
