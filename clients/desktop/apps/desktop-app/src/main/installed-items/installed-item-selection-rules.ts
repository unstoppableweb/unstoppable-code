import type { InstalledItemSelectionRules } from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';
import { organizationIdOfSkillSource } from '@canopy/desktop-shared/lib/organization-capabilities';
import {
  accountMcpConnectionForRef,
  subtractPluginSelections,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';

export const installedItemSelectionRules: InstalledItemSelectionRules = {
  normalize: normalizePluginSelections,
  organizationIdOfSkillSource,
  accountMcpConnectionForRef,
  union: unionPluginSelections,
  subtract: subtractPluginSelections,
};
