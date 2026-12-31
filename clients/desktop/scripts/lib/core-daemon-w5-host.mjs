import { build } from 'esbuild';
import { join } from 'node:path';

export async function bundleDaemonW5Worker({ root, outfile }) {
  return await build({
    entryPoints: [
      join(root, 'apps', 'core-daemon', 'src', 'w5-commit-log-worker.ts'),
    ],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    outfile,
    external: ['node:*'],
    metafile: true,
    logLevel: 'warning',
  });
}
