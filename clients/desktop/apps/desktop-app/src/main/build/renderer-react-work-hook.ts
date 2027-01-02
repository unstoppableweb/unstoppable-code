import { dirname } from 'node:path';
import { build } from 'esbuild';
import type { HtmlTagDescriptor, Plugin } from 'vite';

const INSTALLATION_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> =
  [
    { name: 'work-counter query', pattern: /__CANOPY_REACT_WORK__/ },
    {
      name: 'DevTools hook property',
      pattern: /["'`]__REACT_DEVTOOLS_GLOBAL_HOOK__["'`]/,
    },
    {
      name: 'DevTools hook assignment',
      pattern: /__REACT_DEVTOOLS_GLOBAL_HOOK__\s*=(?!=)/,
    },
  ];

export function findReactWorkHookInstallation(source: string): string[] {
  return INSTALLATION_PATTERNS.filter(({ pattern }) =>
    pattern.test(source),
  ).map(({ name }) => name);
}

export type RendererBundleOutput =
  | { type: 'chunk'; fileName: string; code: string }
  | { type: 'asset'; fileName: string; source: string | Uint8Array };

export function findReactWorkHookInOutputs(
  outputs: readonly RendererBundleOutput[],
): string[] {
  const findings: string[] = [];
  const decoder = new TextDecoder();
  for (const output of outputs) {
    if (!/\.(?:m?js|html)$/.test(output.fileName)) continue;
    const text =
      output.type === 'chunk'
        ? output.code
        : typeof output.source === 'string'
          ? output.source
          : decoder.decode(output.source);
    const evidence = findReactWorkHookInstallation(text);
    if (evidence.length > 0)
      findings.push(`${output.fileName}: ${evidence.join(', ')}`);
  }
  return findings;
}

export async function compileRendererReactWorkHook(
  hookModulePath: string,
): Promise<string> {
  const result = await build({
    stdin: {
      contents:
        "import { installReactWorkHook } from './react-work-hook';\ninstallReactWorkHook(globalThis);\n",
      resolveDir: dirname(hookModulePath),
      sourcefile: 'react-work-hook-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false,
    legalComments: 'none',
    define: { __CANOPY_E2E__: 'true' },
  });
  const [output] = result.outputFiles;
  if (!output)
    throw new Error('React work hook compilation produced no output');
  return output.text;
}

export async function reactWorkHookHtmlTags(
  e2e: boolean,
  compileHook: () => Promise<string>,
): Promise<HtmlTagDescriptor[]> {
  if (!e2e) return [];
  const code = await compileHook();
  return [
    {
      tag: 'script',
      children: code.replace(/<\/script/gi, '<\\/script'),
      injectTo: 'head',
    },
  ];
}

export function rendererReactWorkHookPlugin(options: {
  e2e: boolean;
  compileHook: () => Promise<string>;
}): Plugin {
  return {
    name: 'canopy:renderer-react-work-hook',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler: (): Promise<HtmlTagDescriptor[]> =>
        reactWorkHookHtmlTags(options.e2e, options.compileHook),
    },
    generateBundle: {
      order: 'post',
      handler(_outputOptions, bundle): void {
        if (options.e2e) return;
        const findings = findReactWorkHookInOutputs(Object.values(bundle));
        if (findings.length > 0) {
          this.error(
            `The production renderer must never install a React DevTools hook; found ${findings.join('; ')}`,
          );
        }
      },
    },
  };
}
