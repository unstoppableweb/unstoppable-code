import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { readCodexReconstructionSeedItems } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-items';

/*
 * Electron main's Codex reconstruction seed reads (CAN-9909). Core-daemon is
 * the seeds' single writer (P4a): main publishes through
 * `core.agent.codexReconstructionSeed.publish` and only reads here.
 */
export async function readCodexReconstructionSeed(
  seedId: string,
): Promise<JsonValue[]> {
  return readCodexReconstructionSeedItems(getCanopyDataDir(), seedId);
}
