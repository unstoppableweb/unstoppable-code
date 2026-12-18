import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { readCodexReconstructionSeedItems } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-items';
import { publishCodexReconstructionSeed as publishCodexReconstructionSeedToRoot } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer';

/*
 * Electron main's Codex reconstruction seed store (CAN-9909 P4-0). Delegates
 * both publication and reads to the shared format and writer in core-runtime
 * under `getCanopyDataDir()`, preserving Electron main as the writer until
 * P4a flips publication to `core.agent.codexReconstructionSeed.publish`.
 */
export async function publishCodexReconstructionSeed(
  items: readonly JsonValue[],
): Promise<string> {
  return publishCodexReconstructionSeedToRoot(getCanopyDataDir(), items);
}

export async function readCodexReconstructionSeed(
  seedId: string,
): Promise<JsonValue[]> {
  return readCodexReconstructionSeedItems(getCanopyDataDir(), seedId);
}
