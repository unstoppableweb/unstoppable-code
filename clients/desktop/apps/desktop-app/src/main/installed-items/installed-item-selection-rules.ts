import type { InstalledItemSelectionRules } from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';
import { organizationIdOfSkillSource } from '@canopy/desktop-shared/lib/organization-capabilities';
import {
  accountMcpConnectionForRef,
  subtractPluginSelections,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';

/**
 * The saved-selection rules main's installed-item service follows (CAN-9911
 * L5): the status service lives in core-runtime, so its host passes them.
 */
export const installedItemSelectionRules: InstalledItemSelectionRules = {
  normalize: normalizePluginSelections,
  organizationIdOfSkillSource,
  accountMcpConnectionForRef,
  union: unionPluginSelections,
  subtract: subtractPluginSelections,
};
