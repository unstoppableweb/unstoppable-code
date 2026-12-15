import {
  samePluginName,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';

// The identity lives with the portable ref contracts, so the renderer, the
// shared import code and the daemon name and look up a plugin by it too
// (CAN-10001). Main keeps this import path.
export {
  listedPluginName,
  recordedClaudeEntryName,
  samePluginName,
  sharedPluginNames,
  sharedPluginRow,
  type SharedPluginRow,
} from '@canopy/execution-engine/plugin-refs';

/**
 * The refs of the plugins an import is about to select, by the names it
 * selects them under where those differ from the share's (CAN-9966). A
 * selection keeps only that name, and the marketplace can give it to another
 * listing later, so it is recorded as shared too.
 */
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
