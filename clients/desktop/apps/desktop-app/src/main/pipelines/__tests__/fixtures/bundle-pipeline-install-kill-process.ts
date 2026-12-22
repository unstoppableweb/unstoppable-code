import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, type Loader, type Plugin } from 'esbuild';

/*
 * The kill qualification starts one child per filesystem boundary, a few
 * hundred in all, four at a time. Under a TypeScript loader each child
 * transpiles the whole main install graph again; on a Windows runner that put
 * the suite past its job limit (CAN-9910). This bundles the child once per
 * suite, so each child is a plain `node <bundle>` start.
 *
 * Only the repository's own sources go into the bundle. Packages from
 * node_modules stay external, required by their absolute paths with their
 * CommonJS entry, as `tsx/cjs` used to load them. Each bundled source keeps
 * its own `__dirname`, `__filename` and `import.meta.url`, because some read
 * files next to themselves.
 */

const FIXTURE = path.join(__dirname, 'pipeline-install-kill-process.ts');
// Main's package route, served in process in the child (CAN-9910).
const PACKAGE_ROUTE_IN_PROCESS = path.join(
  __dirname,
  'package-install-route-in-process.ts',
);
// Main's workflow marker client, served in process in the child (CAN-9910).
const LOCAL_METADATA_CLIENT_IN_PROCESS = path.join(
  __dirname,
  'local-metadata-client-in-process.ts',
);
const ELECTRON_MOCK = path.resolve(
  __dirname,
  '../../../../__tests__/electronMock.ts',
);

const LOADERS: Readonly<Record<string, Loader>> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
};

const inNodeModules = (file: string): boolean =>
  file.split(/[\\/]/).includes('node_modules');

function declares(source: string, name: string): boolean {
  return new RegExp(`\\b(?:const|let|var|function)\\s+${name}\\b`).test(source);
}

/** Pins each bundled source's own location, as if it ran unbundled. */
function pinLocation(source: string, file: string): string {
  // Replacement callbacks: a `$` in a checkout path stays literal.
  const literal = (value: string) => (): string => JSON.stringify(value);
  const pinned = source
    .replace(/\bimport\.meta\.url\b/g, literal(pathToFileURL(file).href))
    .replace(/\bimport\.meta\.dirname\b/g, literal(path.dirname(file)))
    .replace(/\bimport\.meta\.filename\b/g, literal(file));
  const head = [
    declares(pinned, '__dirname')
      ? ''
      : `var __dirname = ${JSON.stringify(path.dirname(file))};`,
    declares(pinned, '__filename')
      ? ''
      : `var __filename = ${JSON.stringify(file)};`,
  ].join('');
  const shebang = /^#![^\n]*\n/.exec(pinned)?.[0] ?? '';
  return `${shebang}${head}${pinned.slice(shebang.length)}`;
}

function childPlugin(electronMock: string): Plugin {
  return {
    name: 'pipeline-install-kill-child',
    setup(bundle) {
      // Main modules reach `electron`: every one gets the bundled mock.
      bundle.onResolve({ filter: /^electron$/ }, () => ({
        path: electronMock,
        external: true,
      }));
      // Every import of main's package route but the stand-in's own.
      bundle.onResolve(
        { filter: /[\\/]daemon-pipeline-package-route$/ },
        (args) =>
          args.importer === PACKAGE_ROUTE_IN_PROCESS
            ? undefined
            : { path: PACKAGE_ROUTE_IN_PROCESS },
      );
      // Every import of main's workflow marker client but the stand-in's own
      // (CAN-9910 O3a-R): the child has no daemon to answer it.
      bundle.onResolve(
        { filter: /[\\/]pipeline-local-metadata-client$/ },
        (args) =>
          args.importer === LOCAL_METADATA_CLIENT_IN_PROCESS
            ? undefined
            : { path: LOCAL_METADATA_CLIENT_IN_PROCESS },
      );
      // Packages from node_modules load from where they are installed.
      bundle.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData === 'resolving' || args.path.startsWith('node:'))
          return undefined;
        const resolved = await bundle.resolve(args.path, {
          kind: 'require-call',
          importer: args.importer,
          resolveDir: args.resolveDir,
          pluginData: 'resolving',
        });
        if (resolved.errors.length > 0 || resolved.external) return undefined;
        return inNodeModules(resolved.path)
          ? { path: resolved.path, external: true }
          : resolved;
      });
      // The external packages' own `require('electron')` gets the mock too.
      bundle.onLoad({ filter: /[\\/]use-electron-mock\.ts$/ }, () => ({
        loader: 'js',
        contents: [
          "const Module = require('node:module');",
          'const resolveFilename = Module._resolveFilename;',
          'Module._resolveFilename = function (request, ...rest) {',
          `  return resolveFilename.call(this, request === 'electron' ? ${JSON.stringify(electronMock)} : request, ...rest);`,
          '};',
        ].join('\n'),
      }));
      bundle.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        if (inNodeModules(args.path)) return undefined;
        const source = await readFile(args.path, 'utf8');
        if (!/__dirname|__filename|import\.meta/.test(source)) return undefined;
        return {
          contents: pinLocation(source, args.path),
          loader: LOADERS[path.extname(args.path)] ?? 'js',
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
}

/**
 * Bundles pipeline-install-kill-process.ts into `directory` and returns the
 * script to start with plain `node`.
 */
export async function bundlePipelineInstallKillProcess(
  directory: string,
): Promise<string> {
  const options = {
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    logLevel: 'error',
  } as const;
  const electronMock = path.join(directory, 'electron-mock.cjs');
  await build({
    ...options,
    entryPoints: [ELECTRON_MOCK],
    outfile: electronMock,
  });
  const outfile = path.join(directory, 'pipeline-install-kill-process.cjs');
  await build({
    ...options,
    entryPoints: [FIXTURE],
    outfile,
    plugins: [childPlugin(electronMock)],
  });
  return outfile;
}
