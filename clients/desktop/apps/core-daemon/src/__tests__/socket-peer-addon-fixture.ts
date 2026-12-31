import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function socketPeerAddon(): string {
  const root = join(__dirname, '../../../..');
  const addon = join(
    root,
    '.cache/native-owned-child',
    `${process.platform}-${process.arch}`,
    'core-owned-child.node',
  );
  if (!existsSync(addon))
    execFileSync(
      process.execPath,
      [join(root, 'scripts/build-owned-child.mjs')],
      { cwd: root, stdio: 'pipe' },
    );
  return addon;
}
