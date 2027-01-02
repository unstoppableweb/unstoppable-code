import type { InstalledItemUninstallTarget } from '@canopy/protocol/installed-items';
import type { UnifiedEntryRef } from '@canopy/protocol/unified-entry';
import { displayVersion } from './display-version';
import type {
  UnifiedEntryPluginLink,
  UnifiedPluginEntry,
} from './unified-plugin-entry';

export type RemovalVerb = 'Uninstall' | 'Remove' | 'Delete';

export const CUSTOM_SKILL_EDIT_UNAVAILABLE_REASON =
  'Edit this skill in the desktop app.';

export const BUNDLED_SKILL_FOOTNOTE =
  "A skill that comes with a plugin follows that plugin's status.";

export function isBundledSkill(
  entry: UnifiedPluginEntry,
): entry is UnifiedPluginEntry & { bundledBy: UnifiedEntryPluginLink } {
  return (
    entry.kind === 'skill' &&
    entry.ref.type === 'plugin-skill' &&
    entry.bundledBy !== undefined
  );
}

export function isPluginServerResult(
  entry: UnifiedPluginEntry,
): entry is UnifiedPluginEntry & { bundledBy: UnifiedEntryPluginLink } {
  return entry.pluginServerResult === true && entry.bundledBy !== undefined;
}

export function mcpEntryPluginLink(
  entry: UnifiedPluginEntry,
): UnifiedEntryPluginLink | undefined {
  return entry.kind === 'app'
    ? (entry.bundledBy ?? entry.installedVia)
    : undefined;
}

export function bundledSkillStatusReason(pluginName: string): string {
  return `Change the ${pluginName} plugin's status instead`;
}

export function createdByViewer(entry: UnifiedPluginEntry): boolean {
  if (entry.kind === 'collection' && entry.ref.type === 'local-collection') {
    if (entry.sharedSource || entry.collectionProvenanceUnknown)
      return entry.ownedByViewer === true;
    return entry.ownedByViewer !== false;
  }
  if (entry.custom === true || entry.ownedByViewer === true) return true;
  return refCreatedByViewer(entry.ref, entry.origin);
}

function refCreatedByViewer(
  ref: UnifiedEntryRef,
  origin: UnifiedPluginEntry['origin'],
): boolean {
  switch (ref.type) {
    case 'local-collection':
    case 'local-agent':
      return true;
    case 'automation':
      return origin === 'custom';
    case 'public-share':
    case 'curated-plugin':
    case 'curated-pipeline':
    case 'marketplace-plugin':
    case 'plugin-skill':
    case 'curated-mcp':
    case 'local-mcp':
    case 'mcp-server':
    case 'skill':
    case 'shared-skill':
    case 'pipeline':
    case 'shared-collection':
    case 'shared-agent':
    case 'shared-plugin':
    case 'shared-blueprint':
    case 'shared-automation':
    case 'curated-automation':
    case 'provider-connector':
    case 'claude-code-mcp':
      return false;
    default: {
      const unhandled: never = ref;
      return unhandled;
    }
  }
}

export function pendingSignInLabel(count: number): string {
  return count === 1 ? '1 login pending' : `${count} logins pending`;
}

export function removalVerb(
  entry: UnifiedPluginEntry,
  target?: InstalledItemUninstallTarget,
): RemovalVerb {
  if (target?.kind === 'mcp-server') return 'Delete';
  if (entry.kind === 'collection')
    return createdByViewer(entry) ? 'Delete' : 'Remove';
  if (
    entry.custom === true ||
    entry.ref.type === 'local-collection' ||
    entry.ref.type === 'local-agent'
  ) {
    return 'Delete';
  }
  switch (entry.kind) {
    case 'app':
      return 'Remove';
    case 'plugin':
    case 'skill':
    case 'pipeline':
    case 'automation':
    case 'blueprint':
    case 'agent':
      return 'Uninstall';
    default: {
      const unhandled: never = entry.kind;
      return unhandled;
    }
  }
}

export function removalMenuLabel(
  entry: UnifiedPluginEntry,
  target?: InstalledItemUninstallTarget,
): string {
  return `${removalVerb(entry, target)}…`;
}

export function removalConfirmTitle(
  entry: UnifiedPluginEntry,
  target?: InstalledItemUninstallTarget,
): string {
  return `${removalVerb(entry, target)} ${entry.name}?`;
}

export function removalBusyLabel(verb: RemovalVerb): string {
  switch (verb) {
    case 'Uninstall':
      return 'Uninstalling…';
    case 'Remove':
      return 'Removing…';
    case 'Delete':
      return 'Deleting…';
    default: {
      const unhandled: never = verb;
      return unhandled;
    }
  }
}

export function removalFallbackError(verb: RemovalVerb): string {
  return `Could not ${verb.toLowerCase()}. Try again.`;
}

export function updateMenuLabel(latestVersion: string | undefined): string {
  const latest = displayVersion(latestVersion);
  return latest ? `Update to ${latest}` : 'Update';
}
