import { basename, join } from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'vite';

const main = 'apps/desktop-app/src/main';
const pacmanEntry =
  'apps/desktop-app/src/main/updater/linux-pacman-repository.ts';
const pacmanFile = 'linux-pacman-repository.js';
const diagnosticsEntry =
  'apps/desktop-app/src/main/lib/e2e-diagnostics-entry.ts';
const diagnosticsFile = 'e2e-diagnostics.js';
const searchScanEntry =
  'packages/execution-engine/src/node/claude/code-graph-search-scan.ts';
const searchScanFile = 'code-graph-search-scan.js';
const usageEntry =
  'packages/core-runtime/src/observability/usage-tab-aggregation.ts';
const usageFile = 'usage-tab-aggregation.js';
const openCodeApprovalEntry =
  'packages/desktop-shared/src/node/opencode/approval-plugin.ts';
const openCodeApprovalFile = 'opencode-approval-plugin.js';
const codexBackgroundWorkEntry =
  'packages/execution-engine/src/node/codex-runtime/background-work-registry.ts';
const codexBackgroundWorkFile = 'codex-background-work-registry.js';
const browserValidationEntry =
  'apps/desktop-app/src/main/browser/actions/automation-validation.ts';
const browserValidationFile = 'browser-automation-validation.js';
const schemaValidatorEntry =
  'packages/desktop-shared/src/lib/json-schema-validator-entry.ts';
const schemaValidatorFile = 'json-schema-validator.js';
const markdownEntry = 'apps/desktop-app/src/main/lib/markdown-parser-entry.ts';
const markdownFile = 'markdown-parser.js';

interface SeparateModule {
  readonly file: string;
  readonly functions: readonly string[];
}

const separateModules: Readonly<Record<string, SeparateModule>> = {
  [`${main}/updater/linux-pacman-repository.ts`]: {
    file: pacmanFile,
    functions: ['readPacmanRepository'],
  },
  [`${main}/lib/e2e-windows-boundary-diagnostics.ts`]: {
    file: diagnosticsFile,
    functions: ['installE2eWindowsBoundaryDiagnostics'],
  },
  [`${main}/lib/e2e-profile-operation-diagnostics.ts`]: {
    file: diagnosticsFile,
    functions: [
      'captureBrowserBoundary',
      'observeBrowserCreate',
      'observeLoadedTaskReset',
      'observeProfileOperations',
    ],
  },
  [searchScanEntry]: {
    file: searchScanFile,
    functions: [
      'sourceSearchScope',
      'scanShellSearches',
      'isBroadGrepCall',
      'isBroadGlobCall',
    ],
  },
  [usageEntry]: {
    file: usageFile,
    functions: [
      'toDelegationStatisticsEvent',
      'resolveWindow',
      'earliestEventAt',
      'computeTabSummary',
      'computeMetricsView',
      'computeCountsTimeseries',
      'computeDistributionTimeseries',
      'bucketEntries',
    ],
  },
  [openCodeApprovalEntry]: {
    file: openCodeApprovalFile,
    functions: ['openCodeApprovalPlugin'],
  },
  [codexBackgroundWorkEntry]: {
    file: codexBackgroundWorkFile,
    functions: [
      'encodeCodexBackgroundWorkId',
      'createCodexBackgroundWorkRegistry',
      'readAllCodexBackgroundTerminalPages',
    ],
  },
  [browserValidationEntry]: {
    file: browserValidationFile,
    functions: ['validateBrowserAutomationCommand', 'requestFrame'],
  },
};

interface SeparateLibrary {
  readonly file: string;
  readonly functions?: readonly string[];
  readonly defaultFunction?: string;
  readonly defaultClass?: string;
}

const separateLibraries: ReadonlyMap<string, SeparateLibrary> = new Map([
  ['ajv', { file: schemaValidatorFile, defaultClass: 'Ajv' }],
  ['ajv/dist/2019', { file: schemaValidatorFile, defaultClass: 'Ajv2019' }],
  ['ajv/dist/2020', { file: schemaValidatorFile, defaultClass: 'Ajv2020' }],
  ['ajv-formats', { file: schemaValidatorFile, defaultFunction: 'addFormats' }],
  [
    'mdast-util-from-markdown',
    { file: markdownFile, functions: ['fromMarkdown'] },
  ],
  ['mdast-util-gfm', { file: markdownFile, functions: ['gfmFromMarkdown'] }],
  [
    'micromark',
    { file: markdownFile, functions: ['parse', 'postprocess', 'preprocess'] },
  ],
  ['micromark-extension-gfm', { file: markdownFile, functions: ['gfm'] }],
  [
    'micromark-util-decode-string',
    { file: markdownFile, functions: ['decodeString'] },
  ],
]);

const separateFiles = new Set(
  [...Object.values(separateModules), ...separateLibraries.values()].map(
    ({ file }) => file,
  ),
);

const output = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  minify: true,
  keepNames: true,
  logLevel: 'warning',
} as const;

const prefix = '\0canopy:separate-main-file:';
const libraryPrefix = '\0canopy:separate-main-library:';

function loaderSource({ file, functions }: SeparateModule): string {
  return functions
    .map(
      (name) =>
        `export function ${name}(...input) {\n  return require('./${file}').${name}(...input);\n}\n`,
    )
    .join('');
}

function libraryLoaderSource(library: SeparateLibrary): string {
  const { file, functions = [], defaultFunction, defaultClass } = library;
  const source = loaderSource({ file, functions });
  if (defaultFunction)
    return `${source}export default function ${defaultFunction}(...input) {\n  return require('./${file}').${defaultFunction}(...input);\n}\n`;
  if (defaultClass)
    return `${source}export default function ${defaultClass}(...input) {\n  return new (require('./${file}').${defaultClass})(...input);\n}\n`;
  return source;
}

export function separateMainFilesPlugin(repoRoot: string): Plugin {
  const used = new Set<string>();
  return {
    name: 'canopy:separate-main-files',
    apply: 'build',
    enforce: 'pre',
    async resolveId(source, importer): Promise<string | null> {
      if (separateLibraries.has(source)) return libraryPrefix + source;
      if (
        !importer ||
        !Object.keys(separateModules).some((path) =>
          path.endsWith(`/${basename(source)}.ts`),
        )
      )
        return null;
      const result = await this.resolve(source, importer, { skipSelf: true });
      const path = result?.id.replace(/\\/g, '/');
      const module = Object.keys(separateModules).find((candidate) =>
        path?.endsWith(`/${candidate}`),
      );
      return module === undefined ? null : prefix + module;
    },
    load(id): string | null {
      const library = id.startsWith(libraryPrefix)
        ? separateLibraries.get(id.slice(libraryPrefix.length))
        : undefined;
      if (library) return libraryLoaderSource(library);
      if (!id.startsWith(prefix)) return null;
      const path = id.slice(prefix.length);
      const module = separateModules[path];
      this.addWatchFile(join(repoRoot, path));
      return loaderSource(module);
    },
    generateBundle(_options, bundle): void {
      used.clear();
      for (const chunk of Object.values(bundle))
        if (chunk.type === 'chunk')
          for (const file of separateFiles)
            if (chunk.code.includes(`./${file}`)) used.add(file);
    },
    async writeBundle(options): Promise<void> {
      if (!options.dir) throw new Error('Expected a main output directory');
      if (used.has(pacmanFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [pacmanEntry],
          outfile: join(options.dir, pacmanFile),
          ...output,
          external: ['openpgp'],
        });
      if (used.has(diagnosticsFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [diagnosticsEntry],
          outfile: join(options.dir, diagnosticsFile),
          ...output,
          external: ['electron'],
          define: { __CANOPY_E2E__: 'true' },
        });
      if (used.has(searchScanFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [searchScanEntry],
          outfile: join(options.dir, searchScanFile),
          ...output,
        });
      if (used.has(usageFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [usageEntry],
          outfile: join(options.dir, usageFile),
          ...output,
        });
      if (used.has(openCodeApprovalFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [openCodeApprovalEntry],
          outfile: join(options.dir, openCodeApprovalFile),
          ...output,
        });
      if (used.has(codexBackgroundWorkFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [codexBackgroundWorkEntry],
          outfile: join(options.dir, codexBackgroundWorkFile),
          ...output,
        });
      if (used.has(browserValidationFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [browserValidationEntry],
          outfile: join(options.dir, browserValidationFile),
          ...output,
        });
      if (used.has(schemaValidatorFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [schemaValidatorEntry],
          outfile: join(options.dir, schemaValidatorFile),
          ...output,
        });
      if (used.has(markdownFile))
        await build({
          absWorkingDir: repoRoot,
          entryPoints: [markdownEntry],
          outfile: join(options.dir, markdownFile),
          ...output,
        });
    },
  };
}
