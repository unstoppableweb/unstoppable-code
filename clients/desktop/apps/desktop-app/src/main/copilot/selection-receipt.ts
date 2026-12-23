import {
  createCopilotSelectionReceipt as createSharedCopilotSelectionReceipt,
  type CopilotSelectionReceiptPort,
  type CopilotSelectionRepository,
} from '@canopy/core-runtime/node/vault';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { CopilotSetupLineage } from './setup-lineage';
import {
  readPreferencesFileDetailed,
  updatePreferencesFile,
} from '../lib/preferences-store';

export type { CopilotSelectionRepository } from '@canopy/core-runtime/node/vault';

/** Served defaults/last-good are not evidence for custody or a pin acknowledgement. */
export async function readCopilotSelectionPreferences(): Promise<PreferencesData> {
  const read = await readPreferencesFileDetailed();
  if (read.authority !== 'ok' && read.authority !== 'absent')
    throw new Error('Copilot runtime is unavailable.');
  return read.preferences;
}

/** Main's receipt over its own preferences file (the shared receipt, CAN-10637). */
export function createCopilotSelectionReceipt(
  repository: CopilotSelectionRepository = {
    read: readCopilotSelectionPreferences,
    update: (updater) => updatePreferencesFile(updater),
  },
  lineage?: CopilotSetupLineage,
): CopilotSelectionReceiptPort {
  return createSharedCopilotSelectionReceipt(repository, lineage);
}
