import { readFile } from 'node:fs/promises';
import {
  MODEL_HARNESS_OVERRIDES_VERSION,
  normalizeModelHarnessOverrides,
  type ModelHarness,
  type ModelHarnessCatalog,
} from '@canopy/execution-engine/model-harnesses';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the saved model harness overrides without writing anything
 * (CAN-9905). The core daemon is the file's one writer
 * (`core.model.harnessOverrides.replace`); the desktop CLI reads through it
 * (`core.model.harnessAssignments.overrides.get`, CAN-4706). Electron main
 * takes them from the daemon's assignment snapshot (CAN-9909, CAN-5092) and
 * calls this only while the daemon cannot answer. A missing, unreadable, damaged or newer-version
 * file reads as no overrides and is left as it is; entries that are not a
 * model id mapped to a known harness are left out. A change reads the file
 * again through the daemon, which refuses it while the file cannot be read,
 * never writes over a newer version, and sets a damaged file aside first.
 */
export async function readModelHarnessOverridesWithoutWriting(
  filePath: string,
  modelAliases: ModelHarnessCatalog['modelAliases'],
): Promise<Record<string, ModelHarness>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return {};
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== MODEL_HARNESS_OVERRIDES_VERSION ||
    !isRecord(parsed.overrides)
  ) {
    return {};
  }
  return normalizeModelHarnessOverrides(parsed.overrides, modelAliases);
}
