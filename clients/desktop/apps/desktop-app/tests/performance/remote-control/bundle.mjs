import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));

export const TRANSPORT_MODULES = Object.freeze({
  'device-key': [
    'apps/desktop-app/src/main/remote-control/crypto/device-key.ts',
  ],
  'rpc-peer': [
    'apps/desktop-app/src/main/remote-control/transport/rpc-peer.ts',
  ],
  'session-manager': [
    'apps/desktop-app/src/main/remote-control/transport/session-manager.ts',
  ],
  'remote-protocol': [
    'apps/desktop-app/src/main/remote-control/remote-protocol.ts',
  ],
  'relay-client': [
    'apps/desktop-app/src/main/remote-control/transport/relay-client.ts',
  ],
  'one-window-channels': [
    'packages/protocol/src/remote-control/one-window-channels.ts',
  ],
});

export function resolveTransportModule(root, name) {
  const candidates = TRANSPORT_MODULES[name];
  if (!candidates) throw new Error(`Unknown transport module ${name}`);
  for (const candidate of candidates) {
    const resolved = path.join(root, candidate);
    if (existsSync(resolved)) return resolved;
  }
  throw new Error(
    `No transport module ${name} in ${root} (tried ${candidates.join(', ')})`,
  );
}

function transportPlugin(root) {
  return {
    name: 'canopy-transport',
    setup(builder) {
      builder.onResolve({ filter: /^canopy-transport\// }, (args) => ({
        path: resolveTransportModule(
          root,
          args.path.slice('canopy-transport/'.length),
        ),
      }));
    },
  };
}

export async function bundleComputer(root, { outDir } = {}) {
  return bundleTransportEntry(root, path.join(here, 'computer.mjs'), {
    outDir,
    prefix: 'canopy-remote-workload-',
    outName: 'computer.cjs',
  });
}

export async function bundleTransportEntry(
  root,
  entry,
  { outDir, prefix = 'canopy-remote-transport-', outName = 'entry.cjs' } = {},
) {
  if (!existsSync(path.join(root, 'node_modules'))) {
    throw new Error(
      `${root} has no node_modules; run \`pnpm install --frozen-lockfile\` there first.`,
    );
  }
  const directory = outDir ?? mkdtempSync(path.join(os.tmpdir(), prefix));
  const outfile = path.join(directory, outName);
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    outfile,
    external: ['electron'],
    define: { 'process.env.NODE_ENV': '"production"' },
    sourcemap: false,
    minify: false,
    logLevel: 'error',
    plugins: [transportPlugin(root)],
  });
  return outfile;
}
