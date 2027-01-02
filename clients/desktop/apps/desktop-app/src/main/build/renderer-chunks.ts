import type { Plugin } from 'vite';

const VITE_PRELOAD_HELPER_ID = '\0vite/preload-helper.js';

export function rendererManualChunk(id: string): string | undefined {
  if (id === VITE_PRELOAD_HELPER_ID) {
    return 'vendor-vite-preload-helper';
  }
  if (
    id.includes('/node_modules/posthog-js/') ||
    id.includes('/node_modules/@posthog/')
  )
    return 'posthog-sdk';
  if (id.includes('/node_modules/pdfjs-dist/')) return 'vendor-pdfjs';
  if (id.includes('/ui-shared/src/assets/store-badges')) {
    return 'store-badges';
  }
  if (id.includes('/ui-shared/src/assets/welcome-app-window')) {
    return 'welcome-app-window';
  }
  if (id.includes('/node_modules/qrcode/')) {
    return 'vendor-qrcode';
  }
  if (
    id.includes('/node_modules/react/') ||
    id.includes('/node_modules/react-dom/') ||
    id.includes('/node_modules/scheduler/') ||
    id.includes('/node_modules/use-sync-external-store/')
  ) {
    return 'vendor-react';
  }
  if (
    id.includes('/node_modules/slate/') ||
    id.includes('/node_modules/slate-react/') ||
    id.includes('/node_modules/slate-dom/') ||
    id.includes('/node_modules/slate-history/')
  ) {
    return 'vendor-slate';
  }
  if (id.includes('/node_modules/markdown-to-jsx/')) {
    return 'vendor-markdown';
  }
  if (id.includes('/node_modules/react-diff-viewer-continued/')) {
    return 'vendor-diff';
  }
  if (id.includes('/node_modules/js-yaml/')) {
    return 'vendor-js-yaml';
  }
  if (id.includes('/node_modules/@xyflow/react/')) {
    return /\.css(?:$|\?)/.test(id) ? undefined : 'vendor-xyflow';
  }
  if (
    id.includes('/node_modules/@monaco-editor/react/') ||
    id.includes('/node_modules/@monaco-editor/loader/') ||
    id.includes('/node_modules/monaco-editor/')
  ) {
    return 'vendor-monaco';
  }
  return undefined;
}

export const RENDERER_ON_DEMAND_CHUNKS: readonly string[] = [
  'posthog-sdk',
  'store-badges',
  'vendor-diff',
  'vendor-monaco',
  'vendor-pdfjs',
  'vendor-qrcode',
  'vendor-xyflow',
  'welcome-app-window',
];

interface RendererOutputChunk {
  type: 'chunk';
  name: string;
  fileName: string;
  isEntry: boolean;
  facadeModuleId: string | null;
  imports: string[];
  moduleIds: string[];
}

type RendererOutput = RendererOutputChunk | { type: 'asset' };

export interface RendererStartupBoundary {
  entryModule: string;
  forbiddenModules: readonly string[];
}

function startupClosure(
  bundle: Readonly<Record<string, RendererOutput>>,
  entry: RendererOutputChunk,
): RendererOutputChunk[] {
  const visited = new Set<string>();
  const loaded: RendererOutputChunk[] = [];
  const queue = [entry.fileName];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const chunk = bundle[next];
    if (visited.has(next) || chunk?.type !== 'chunk') continue;
    visited.add(next);
    loaded.push(chunk);
    queue.push(...chunk.imports);
  }
  return loaded;
}

function boundaryAppliesTo(
  boundary: RendererStartupBoundary,
  entry: RendererOutputChunk,
): boolean {
  return [entry.facadeModuleId ?? entry.fileName, ...entry.moduleIds].some(
    (id) => id.endsWith(boundary.entryModule),
  );
}

function forbiddenModuleViolations(
  entryId: string,
  boundary: RendererStartupBoundary,
  loaded: readonly RendererOutputChunk[],
): string[] {
  return boundary.forbiddenModules.flatMap((forbidden) =>
    loaded
      .filter((chunk) => chunk.moduleIds.some((id) => id.endsWith(forbidden)))
      .map((chunk) => `${entryId} loads ${forbidden} (${chunk.fileName})`),
  );
}

export function findRendererStartupViolations(
  bundle: Readonly<Record<string, RendererOutput>>,
  boundaries: readonly RendererStartupBoundary[],
): string[] {
  const violations: string[] = [];
  const matchedBoundaries = new Set<RendererStartupBoundary>();
  for (const output of Object.values(bundle)) {
    if (output.type !== 'chunk' || !output.isEntry) continue;
    const loaded = startupClosure(bundle, output);
    const entryId = output.facadeModuleId ?? output.fileName;
    for (const chunk of loaded) {
      if (RENDERER_ON_DEMAND_CHUNKS.includes(chunk.name)) {
        violations.push(`${entryId} loads on-demand chunk ${chunk.name}`);
      }
    }
    for (const boundary of boundaries) {
      if (!boundaryAppliesTo(boundary, output)) continue;
      matchedBoundaries.add(boundary);
      violations.push(...forbiddenModuleViolations(entryId, boundary, loaded));
    }
  }
  for (const boundary of boundaries) {
    if (!matchedBoundaries.has(boundary)) {
      violations.push(`no renderer entry loads ${boundary.entryModule}`);
    }
  }
  return violations;
}

export function rendererStartupBoundaryPlugin(
  boundaries: readonly RendererStartupBoundary[],
): Plugin {
  return {
    name: 'canopy:renderer-startup-boundary',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_outputOptions, bundle): void {
        const violations = findRendererStartupViolations(bundle, boundaries);
        if (violations.length > 0) {
          this.error(
            `Renderer startup loads code it must load on demand: ${violations.join('; ')}`,
          );
        }
      },
    },
  };
}
