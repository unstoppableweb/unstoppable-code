import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { PipelinePluginDefault } from './document';

export function getPipelinePluginDefaultRef(
  defaultRef: PipelinePluginDefault,
): ShareablePluginRef {
  if (defaultRef.type === 'skill') {
    return {
      type: 'skill',
      source: defaultRef.source,
      skill_name: defaultRef.skill_name,
    };
  }

  if (defaultRef.type === 'codex_plugin') {
    return {
      type: 'codex_plugin',
      marketplace: defaultRef.marketplace,
      plugin_name: defaultRef.plugin_name,
    };
  }

  if (defaultRef.type === 'plugin') {
    return {
      type: 'plugin',
      marketplace: defaultRef.marketplace,
      plugin_name: defaultRef.plugin_name,
    };
  }

  return {
    type: 'claude_plugin',
    marketplace: defaultRef.marketplace,
    plugin_name: defaultRef.plugin_name,
  };
}

export function getPipelinePluginDefaultKey(
  defaultRef: PipelinePluginDefault,
): string {
  return getShareablePluginRefKey(getPipelinePluginDefaultRef(defaultRef));
}
