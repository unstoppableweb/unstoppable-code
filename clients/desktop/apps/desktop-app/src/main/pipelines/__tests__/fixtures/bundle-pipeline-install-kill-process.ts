import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, type Loader, type Plugin } from 'esbuild';

const FIXTURE = path.join(__dirname, 'pipeline-install-kill-process.ts');
const PACKAGE_ROUTE_IN_PROCESS = path.join(
  __dirname,
  'package-install-route-in-process.ts',
);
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

function pinLocation(source: string, file: string): string {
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
      bundle.onResolve({ filter: /^electron$/ }, () => ({
        path: electronMock,
        external: true,
      }));
      bundle.onResolve(
        { filter: /[\\/]daemon-pipeline-package-route$/ },
        (args) =>
          args.importer === PACKAGE_ROUTE_IN_PROCESS
            ? undefined
            : { path: PACKAGE_ROUTE_IN_PROCESS },
      );
      bundle.onResolve(
        { filter: /[\\/]pipeline-local-metadata-client$/ },
        (args) =>
          args.importer === LOCAL_METADATA_CLIENT_IN_PROCESS
            ? undefined
            : { path: LOCAL_METADATA_CLIENT_IN_PROCESS },
      );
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
