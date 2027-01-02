import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { readCodexReconstructionSeedItems } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-items';

export async function readCodexReconstructionSeed(
  seedId: string,
): Promise<JsonValue[]> {
  return readCodexReconstructionSeedItems(getCanopyDataDir(), seedId);
}
