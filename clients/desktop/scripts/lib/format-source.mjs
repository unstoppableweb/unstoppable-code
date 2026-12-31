import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const OXFMT_ENTRY = join('node_modules', 'oxfmt', 'bin', 'oxfmt');

export const formatSource = (path, text) =>
  execFileSync(
    process.execPath,
    [join(repoRoot, OXFMT_ENTRY), `--stdin-filepath=${path}`],
    {
      cwd: repoRoot,
      input: text,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    },
  );
