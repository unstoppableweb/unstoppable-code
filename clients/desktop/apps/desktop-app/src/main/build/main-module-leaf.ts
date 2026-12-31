import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BuildOptions, Plugin } from 'esbuild';

export interface MainModuleLeaf {
  readonly entry: string;
  readonly entryImports: readonly string[];
  readonly owned: readonly string[];
}

const MAIN_MODULE_NAMESPACE = 'canopy-main-module';

export function mainModuleLeafPlugin(leaf: MainModuleLeaf): Plugin {
  const entry = realpathSync.native(leaf.entry);
  const owned = new Set(leaf.owned.map((path) => realpathSync.native(path)));
  return {
    name: 'canopy:main-module-leaf',
    setup(build): void {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.importer === entry) {
          if (leaf.entryImports.includes(args.path)) return undefined;
          return {
            errors: [
              { text: `The leaf entry may import only its owned modules.` },
            ],
          };
        }
        if (!owned.has(args.importer) || args.path.startsWith('node:')) {
          return undefined;
        }
        return { path: args.path, namespace: MAIN_MODULE_NAMESPACE };
      });
      build.onLoad({ filter: /.*/, namespace: 'file' }, (args) =>
        args.path === entry || owned.has(args.path)
          ? undefined
          : {
              errors: [{ text: `The leaf may bundle only its owned modules.` }],
            },
      );
      build.onLoad(
        { filter: /.*/, namespace: MAIN_MODULE_NAMESPACE },
        (args) => ({
          contents: `module.exports = mainModule(${JSON.stringify(args.path)});`,
          loader: 'js',
        }),
      );
    },
  };
}

export function mainModuleLeafOptions(
  leaf: MainModuleLeaf,
): Pick<BuildOptions, 'plugins' | 'banner' | 'footer'> {
  return {
    plugins: [mainModuleLeafPlugin(leaf)],
    banner: {
      js: 'module.exports = function (mainModule) { "use strict"; var module = { exports: {} };',
    },
    footer: { js: 'return module.exports; };' },
  };
}

export function actionCatalogLeaf(repoRoot: string): MainModuleLeaf {
  return {
    entry: resolve(
      repoRoot,
      'apps/desktop-app/src/main/app-advisor/action-catalog.ts',
    ),
    entryImports: ['@canopy/desktop-shared/lib/app-advisor-actions'],
    owned: [
      resolve(
        repoRoot,
        'packages/desktop-shared/src/lib/app-advisor-actions.ts',
      ),
    ],
  };
}
