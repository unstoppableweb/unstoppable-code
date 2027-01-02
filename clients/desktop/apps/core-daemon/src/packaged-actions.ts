import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isSea } from 'node:sea';

export function packagedAppActionsDir(): string | undefined {
  if (!isSea()) return undefined;
  const bin = dirname(realpathSync(process.execPath));
  const resources = dirname(bin);
  if (
    basename(bin).toLowerCase() !== 'bin' ||
    basename(resources).toLowerCase() !== 'resources'
  )
    return undefined;
  const actions = join(resources, 'actions');
  return existsSync(actions) ? actions : undefined;
}
