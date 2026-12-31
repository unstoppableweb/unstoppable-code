import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Esbuild from 'esbuild';
import { buildIdentityDefines } from '@canopy/protocol/brand';
import canopyBrand from '../../../../brands/canopy/brand.json';
import { DAEMON_W5_WORKER_FILE } from '../w5-worker-file';

let directory: string | undefined;
let mainEntry: string | undefined;
let grantMainEntry: string | undefined;
const common: Esbuild.BuildOptions = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['node:*'],
  logLevel: 'silent',
};

/** Lazy per-suite companion; unrelated Jest suites build nothing. */
export function daemonWorkerEntry(): string {
  if (!directory) {
    directory = mkdtempSync(join(tmpdir(), 'w5-source-'));
    const { buildSync } = jest.requireActual<typeof Esbuild>('esbuild');
    buildSync({
      ...common,
      entryPoints: [join(__dirname, '../w5-commit-log-worker.ts')],
      outfile: join(directory, DAEMON_W5_WORKER_FILE),
    });
  }
  return join(directory, DAEMON_W5_WORKER_FILE);
}

/** Startup validation cases supply their build globals before entering main. */
export function daemonBundleEntry(): string {
  daemonWorkerEntry();
  if (!mainEntry) {
    if (!directory) throw new Error('Missing test companion directory');
    mainEntry = join(directory, 'main.cjs');
    const { buildSync } = jest.requireActual<typeof Esbuild>('esbuild');
    buildSync({
      ...common,
      entryPoints: [join(__dirname, '../main.ts')],
      outfile: mainEntry,
      define: buildIdentityDefines(canopyBrand.id, 'dev', false),
    });
  }
  return mainEntry;
}

/**
 * A bundled production entry with the mutation-fence golden's two test-only
 * write grants. The source daemon, listener and lifetime are not replaced.
 */
export async function daemonGrantBundleEntry(): Promise<string> {
  daemonWorkerEntry();
  if (!grantMainEntry) {
    if (!directory) throw new Error('Missing test companion directory');
    const entry = join(directory, 'grant-main.cjs');
    const { build } = jest.requireActual<typeof Esbuild>('esbuild');
    const runtime = join(
      __dirname,
      '../../../../packages/core-runtime/src/index.ts',
    );
    const runtimeNode = join(
      __dirname,
      '../../../../packages/core-runtime/src/node/index.ts',
    );
    const shims: Record<string, string> = {
      runtime: `
        import * as actual from '#can7457-real-runtime';
        export * from '#can7457-real-runtime';
        export const createRuntimeProfileGraph = (options) =>
          actual.createRuntimeProfileGraph({
            ...options,
            ...(options.workerCaller && {
              workerCaller: {
                ...options.workerCaller,
                grants: [...options.workerCaller.grants, 'worker.filesystem.write'],
              },
            }),
          });
      `,
      node: `
        import * as actual from '#can7457-real-runtime-node';
        export * from '#can7457-real-runtime-node';
        export const serveCanopyDaemonControlPlane = (options) =>
          actual.serveCanopyDaemonControlPlane({
            ...options,
            callerFor: (identity) => {
              const caller = options.callerFor(identity);
              return {
                ...caller,
                grants: [...caller.grants, 'worker.filesystem.write'],
              };
            },
          });
      `,
    };
    await build({
      ...common,
      entryPoints: [join(__dirname, '../main.ts')],
      outfile: entry,
      define: {
        ...buildIdentityDefines(canopyBrand.id, 'dev', false),
        __CANOPY_DAEMON_BUILD_VERSION__: JSON.stringify('test'),
        __CANOPY_DAEMON_DATA_DIR_NAMES__: JSON.stringify(
          canopyBrand.storage.dataDirNames,
        ),
        __CANOPY_DAEMON_SECURE_DIR_NAMES__: JSON.stringify(
          canopyBrand.storage.secureDataDirNames,
        ),
        __CANOPY_DAEMON_RELEASE_FLAVOR__: JSON.stringify('dev'),
        __CANOPY_DAEMON_BUILD_BRAND_ID__: JSON.stringify(canopyBrand.id),
        __CANOPY_DAEMON_BUILD_COWORK_DIR_NAME__: JSON.stringify(
          canopyBrand.storage.projectConfigDirNames[0],
        ),
        __CANOPY_DAEMON_BUILD_TOOLS_NAMESPACE__: JSON.stringify(
          canopyBrand.tools.namespace,
        ),
      },
      plugins: [
        {
          name: 'mutation-fence-test-grants',
          setup(build): void {
            build.onResolve({ filter: /^@canopy\/core-runtime$/ }, () => ({
              path: 'runtime',
              namespace: 'mutation-fence-grant',
            }));
            build.onResolve(
              { filter: /^@canopy\/core-runtime\/node$/ },
              () => ({
                path: 'node',
                namespace: 'mutation-fence-grant',
              }),
            );
            build.onResolve({ filter: /^#can7457-real-runtime$/ }, () => ({
              path: runtime,
            }));
            build.onResolve({ filter: /^#can7457-real-runtime-node$/ }, () => ({
              path: runtimeNode,
            }));
            build.onLoad(
              { filter: /.*/, namespace: 'mutation-fence-grant' },
              ({ path }) => ({ contents: shims[path], loader: 'js' }),
            );
          },
        },
      ],
    });
    grantMainEntry = entry;
  }
  return grantMainEntry;
}

afterAll(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});
