import { join } from 'node:path';
import {
  PLUGIN_STAND_INS_FILE,
  createPluginStandInReader,
  type PluginStandInReader,
} from '@canopy/core-runtime/node/catalog/plugin-stand-in-links';
import { getDataDir } from '../lib/paths';

export { servedStandIns } from '@canopy/core-runtime/node/catalog/plugin-stand-in-links';

export function createPluginStandInStore(): PluginStandInReader {
  return createPluginStandInReader(() =>
    join(getDataDir(), PLUGIN_STAND_INS_FILE),
  );
}
