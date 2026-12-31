import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BuildOptions, Plugin } from 'esbuild';

/**
 * A built leaf that holds only the modules it owns and uses main's own
 * instance of every other module it imports (CAN-10058).
 *
 * An ordinary leaf bundles its whole import graph, so a class or a stateful
 * module it shares with main is a second copy: `instanceof` against main's
 * class fails and a module-level cache splits in two. This build bundles the
 * owned modules only. Every other import they make (except `node:*`)
 * becomes `mainModule("<specifier>")`, and the file is wrapped as
 * `module.exports = function (mainModule) { ...; return module.exports; }`,
 * so main calls it with a lookup over its own imports.
 */
export interface MainModuleLeaf {
  /** Absolute path of the entry. It may import only `entryImports`. */
  readonly entry: string;
  /** The specifiers the entry imports, each resolving to an owned module. */
  readonly entryImports: readonly string[];
  /** Absolute paths of the modules bundled into the leaf. */
  readonly owned: readonly string[];
}

const MAIN_MODULE_NAMESPACE = 'canopy-main-module';

export function mainModuleLeafPlugin(leaf: MainModuleLeaf): Plugin {
  // esbuild reports real paths, so compare real paths.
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
      // The allow-list: a file other than the entry and the owned modules
      // would be a copy of main's, so it fails the build.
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

/** The plugin and the factory wrapper, for an esbuild `format: 'cjs'` build. */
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

const BOT_PROPOSALS_OWNED = [
  'proposals.ts',
  'proposal-notices.ts',
  'proposal-view.ts',
];

/** The Bot proposals leaf, `out/main/bot-proposals-logic.js`. */
export function botProposalsLeaf(repoRoot: string): MainModuleLeaf {
  return {
    entry: resolve(
      repoRoot,
      'apps/desktop-app/src/main/lib/bot-proposals-logic.ts',
    ),
    entryImports: BOT_PROPOSALS_OWNED.map(
      (file) => `@canopy/core-runtime/node/bots/${file.replace(/\.ts$/, '')}`,
    ),
    owned: BOT_PROPOSALS_OWNED.map((file) =>
      resolve(repoRoot, 'packages/core-runtime/src/node/bots', file),
    ),
  };
}
