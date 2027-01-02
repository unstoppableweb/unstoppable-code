import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DAEMON_BUNDLED_SKILLS_DIRECTORY } from '../../packages/core-platform/src/execution-host/daemon-payload.ts';

function assertPlainTree(dir, relativeName) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name =
      relativeName === '' ? entry.name : `${relativeName}/${entry.name}`;
    const info = lstatSync(join(dir, entry.name));
    if (info.isDirectory()) assertPlainTree(join(dir, entry.name), name);
    else if (!info.isFile())
      throw new Error(
        `The bundled skills hold an entry that is not a folder or a file: ${name}`,
      );
  }
}

export function stageDaemonBundledSkills({ sourceDir, targetDir }) {
  const destination = join(targetDir, ...DAEMON_BUNDLED_SKILLS_DIRECTORY);
  if (existsSync(sourceDir)) {
    if (!lstatSync(sourceDir).isDirectory())
      throw new Error('The bundled skills source is not a folder.');
    assertPlainTree(sourceDir, '');
  }
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(sourceDir))
    cpSync(sourceDir, destination, { recursive: true });
  else mkdirSync(destination);
  return destination;
}
