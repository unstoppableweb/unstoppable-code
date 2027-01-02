import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const previousDataDir = process.env.CANOPY_DATA_DIR;
export const dataRoot = join(
  realpathSync.native(mkdtempSync(join(tmpdir(), 'can4476-'))),
  'data',
);
process.env.CANOPY_DATA_DIR = dataRoot;
