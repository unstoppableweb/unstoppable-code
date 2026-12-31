import type {
  ClaudeModPluginState,
  ClaudeModsState,
  ClaudeModsUpdate,
} from '@canopy/protocol/claude-mods';
import { CLAUDE_MODS_COPY } from './claudeModsCopy';

export interface ClaudeModAdmissionSwitchState {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly statusText: string | null;
}

export function claudeModAdmissionSwitchState(
  state: ClaudeModsState,
  plugin: ClaudeModPluginState,
  pending: boolean,
): ClaudeModAdmissionSwitchState {
  const statusText = state.modsDisabled
    ? CLAUDE_MODS_COPY.status.modsDisabled
    : state.authorityUnreadable
      ? CLAUDE_MODS_COPY.status.authorityUnreadable
      : plugin.status === 'changed'
        ? CLAUDE_MODS_COPY.status.changed
        : plugin.status === 'unavailable'
          ? CLAUDE_MODS_COPY.status.unavailable
          : null;
  const disabled =
    pending ||
    state.modsDisabled ||
    state.authorityUnreadable ||
    plugin.status === 'unavailable' ||
    (plugin.status !== 'allowed' && !plugin.contentDigest);
  return { checked: plugin.status === 'allowed', disabled, statusText };
}

export function claudeModAdmissionUpdate(
  plugin: ClaudeModPluginState,
  next: boolean,
): ClaudeModsUpdate | null {
  if (!next) return { action: 'disallow', pluginId: plugin.pluginId };
  if (!plugin.contentDigest) return null;
  return {
    action: 'allow',
    pluginId: plugin.pluginId,
    contentDigest: plugin.contentDigest,
  };
}
