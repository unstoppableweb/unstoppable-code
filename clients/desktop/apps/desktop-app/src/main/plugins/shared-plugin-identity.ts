import {
  samePluginName,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';

export {
  listedPluginName,
  recordedClaudeEntryName,
  samePluginName,
  sharedPluginNames,
  sharedPluginRow,
} from '@canopy/execution-engine/plugin-refs';

export function selectedPluginRefs(
  selected: ReadonlyArray<{
    readonly ref: ShareablePluginRef;
    readonly selection: {
      readonly kind: 'skill' | 'plugin';
      readonly pluginName?: string;
    };
  }>,
): ShareablePluginRef[] {
  return selected.flatMap(({ ref, selection }) =>
    ref.type === 'skill' ||
    selection.pluginName === undefined ||
    samePluginName(ref.plugin_name, selection.pluginName)
      ? []
      : [{ ...ref, plugin_name: selection.pluginName }],
  );
}
