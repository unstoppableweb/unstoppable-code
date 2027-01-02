import { basename, resolve } from 'node:path';
import { build, type Metafile } from 'esbuild';
import type { Plugin } from 'vite';

export interface SandboxedPreloadEntry {
  readonly entry: string;
  readonly fileName: string;
}

export interface SandboxedPreloadOptions {
  readonly entries: readonly SandboxedPreloadEntry[];
  readonly alias: Record<string, string>;
  readonly define: Record<string, string>;
  readonly sourcemap: boolean;
}

const SANDBOX_REQUIRABLE = 'electron';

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
