/**
 * Stages the bundled skills beside a standalone daemon (CAN-4483): the
 * brand-rendered skills tree the desktop ships as `resources/skills`, copied
 * to `<targetDir>/resources/skills`, where the daemon's skill list resolves
 * it. The folder is always created, even with no skills, so a staged daemon
 * tells "no bundled skills" apart from "not staged". Refuses a link or any
 * entry other than a folder or a file: the daemon's reader would refuse it.
 */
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

/** Copies `sourceDir` (absent: no skills) beside the daemon in `targetDir`; returns the copy. */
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
