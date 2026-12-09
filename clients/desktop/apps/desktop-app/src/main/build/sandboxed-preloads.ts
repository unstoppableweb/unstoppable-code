import { basename, resolve } from 'node:path';
import { build, type Metafile } from 'esbuild';
import type { Plugin } from 'vite';

/**
 * Builds the preloads of sandboxed windows as single self-contained files.
 *
 * A sandboxed renderer's preload can `require` only `electron` and a few
 * Node built-ins, never another file. In the shared preload build, Rollup
 * moves any module two preloads import into `chunks/` and has each preload
 * `require` it, so a sandboxed preload that shares a module with the main
 * preload throws `module not found` before it runs, and its window silently
 * does nothing. That is how phone and web voice calls stopped answering
 * once the main preload started importing the call window's media channels.
 *
 * Each entry here is bundled on its own by esbuild, with everything but
 * `electron` inlined, and the build fails if one ever loads anything else.
 * The files land in the preload output beside the shared entries, under the
 * same names, so windows load them by the same paths.
 */
export interface SandboxedPreloadEntry {
  /** Absolute path of the preload source. */
  readonly entry: string;
  /** Output file name, for example `voice-call-media.js`. */
  readonly fileName: string;
}

export interface SandboxedPreloadOptions {
  readonly entries: readonly SandboxedPreloadEntry[];
  readonly alias: Record<string, string>;
  readonly define: Record<string, string>;
  readonly sourcemap: boolean;
}

/** The only module a sandboxed preload may load. */
const SANDBOX_REQUIRABLE = 'electron';

/**
 * What `metafile` says the output loads besides its own code, as messages;
 * empty when it loads only `electron`.
 */
export function sandboxedPreloadViolations(
  fileName: string,
  metafile: Metafile,
): string[] {
  const violations: string[] = [];
  for (const [outputPath, output] of Object.entries(metafile.outputs)) {
    if (outputPath.endsWith('.map')) continue;
    for (const imported of output.imports) {
      if (imported.external && imported.path === SANDBOX_REQUIRABLE) continue;
      violations.push(
        `${fileName} loads ${JSON.stringify(imported.path)} (${imported.kind}); a sandboxed preload may load only "${SANDBOX_REQUIRABLE}".`,
      );
    }
  }
  return violations;
}

interface BuiltFile {
  readonly fileName: string;
  readonly source: Uint8Array;
}

export function sandboxedPreloadsPlugin(
  options: SandboxedPreloadOptions,
): Plugin {
  let built: BuiltFile[] = [];
  return {
    name: 'canopy:sandboxed-preloads',
    apply: 'build',
    async buildStart(): Promise<void> {
      built = [];
      const workingDir = process.cwd();
      for (const { entry, fileName } of options.entries) {
        const result = await build({
          absWorkingDir: workingDir,
          entryPoints: [entry],
          // Names the output; nothing is written, Rollup emits it below.
          outfile: fileName,
          write: false,
          bundle: true,
          platform: 'browser',
          format: 'cjs',
          target: 'es2022',
          minify: true,
          sourcemap: options.sourcemap ? 'linked' : false,
          logLevel: 'warning',
          alias: options.alias,
          define: options.define,
          external: [SANDBOX_REQUIRABLE],
          metafile: true,
        });
        const violations = sandboxedPreloadViolations(
          fileName,
          result.metafile,
        );
        if (violations.length > 0) throw new Error(violations.join('\n'));
        // Dev watch rebuilds when any inlined file changes, and the E2E
        // input guard sees every file this preload was built from.
        for (const input of Object.keys(result.metafile.inputs))
          this.addWatchFile(resolve(workingDir, input));
        for (const file of result.outputFiles)
          built.push({ fileName: basename(file.path), source: file.contents });
      }
    },
    generateBundle(): void {
      for (const file of built)
        this.emitFile({
          type: 'asset',
          fileName: file.fileName,
          source: file.source,
        });
    },
  };
}
