import { join } from 'node:path';
import {
  PLUGIN_STAND_INS_FILE,
  createPluginStandInReader,
  type PluginStandInReader,
} from '@canopy/core-runtime/node/catalog/plugin-stand-in-links';
import { getDataDir } from '../lib/paths';

// ---------------------------------------------------------------------------
// The publisher's MCP server standing in for a plugin's ChatGPT app
// (CAN-6818). Since CAN-9911 the core daemon writes the link file
// (`plugin-stand-ins.json`) with the install records; Electron main only
// reads it for the rows it serves.
// ---------------------------------------------------------------------------

export {
  pluginStandInHarnesses,
  servedStandIns,
  sessionHttpMcpHost,
} from '@canopy/core-runtime/node/catalog/plugin-stand-in-links';

/** Main's reader of the link file the daemon writes; it never writes it. */
export function createPluginStandInStore(
  filePath: () => string = () => join(getDataDir(), PLUGIN_STAND_INS_FILE),
): PluginStandInReader {
  return createPluginStandInReader(filePath);
}
