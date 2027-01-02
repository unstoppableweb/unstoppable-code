declare const __CODEX_COMPAT_BUILD_WORKER__: string | undefined;
import { Worker } from 'node:worker_threads';
import { uniqueCodexCapabilityPlugins } from '@canopy/core-runtime/node/catalog/codex-capability-plugins';
import {
  buildCodexCompatibleCapabilities,
  buildCodexQualifiedReferenceMap,
  ensureCodexCompatibleClaudePlugin,
  readClaudePluginCompatibilitySource,
  type CodexCompatibleCapabilitiesInput,
} from '@canopy/execution-engine/node/plugins/codex-plugin-compat';
import { scanPluginDetails } from '@canopy/execution-engine/node/plugins/plugin-scanner';

export interface CodexCompatBuildInput {
  readonly pluginName: string;
  readonly pluginPath: string;
  readonly marketplaceId: string;
  readonly category: string;
  readonly cacheRoot: string;
}

export interface CodexCompatBuilt {
  readonly pluginName: string;
  readonly category: string;
  readonly cacheDir: string;
  readonly details: unknown;
}

export type CodexCompatBuilder = (
  input: CodexCompatBuildInput,
) => Promise<CodexCompatBuilt>;

export function buildCodexCompatCopy(
  input: CodexCompatBuildInput,
): CodexCompatBuilt {
  const source = readClaudePluginCompatibilitySource({
    pluginName: input.pluginName,
    pluginPath: input.pluginPath,
    marketplaceId: input.marketplaceId,
    category: input.category,
  });
  const built = ensureCodexCompatibleClaudePlugin(
    source,
    buildCodexQualifiedReferenceMap([source]),
    { cacheRoot: input.cacheRoot, includeMcpServers: true },
  );
  return {
    pluginName: built.pluginName,
    category: built.category,
    cacheDir: built.cacheDir,
    details: scanPluginDetails(built.cacheDir, { manifestKind: 'codex' }),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function isCodexCompatBuildInput(
  value: unknown,
): value is CodexCompatBuildInput {
  return (
    isRecord(value) &&
    typeof value.pluginName === 'string' &&
    typeof value.pluginPath === 'string' &&
    typeof value.marketplaceId === 'string' &&
    typeof value.category === 'string' &&
    typeof value.cacheRoot === 'string'
  );
}

export type CodexTurnBuildInput = CodexCompatibleCapabilitiesInput & {
  readonly kind: 'turn';
};

export type CodexTurnBuilder = (
  input: Omit<CodexTurnBuildInput, 'kind'>,
) => Promise<string[]>;

export function buildCodexTurnFolders(
  input: Omit<CodexTurnBuildInput, 'kind'>,
): string[] {
  if (input.plugins.some((plugin) => plugin.removeMcpServers))
    throw new Error("A turn's plugin can't be split from its MCP servers.");
  const native = input.plugins
    .filter(({ provider, mode }) => provider === 'codex' && mode === 'native')
    .map(({ pluginName, pluginPath }) => ({ pluginName, cacheDir: pluginPath }))
    .filter(({ cacheDir }) => cacheDir !== '');
  const { selectedPlugins } = buildCodexCompatibleCapabilities({
    cacheRoot: input.cacheRoot,
    plugins: input.plugins,
    skills: input.skills,
  });
  return uniqueCodexCapabilityPlugins([
    ...native,
    ...selectedPlugins.map(({ pluginName, cacheDir }) => ({
      pluginName,
      cacheDir,
    })),
  ]).map(({ cacheDir }) => cacheDir);
}

export function isCodexTurnBuildInput(
  value: unknown,
): value is CodexTurnBuildInput {
  return (
    isRecord(value) &&
    value.kind === 'turn' &&
    typeof value.cacheRoot === 'string' &&
    Array.isArray(value.plugins) &&
    Array.isArray(value.skills)
  );
}

function foldersFromWorker(value: unknown): string[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.folders)) return undefined;
  const folders: unknown[] = value.folders;
  return folders.every((folder): folder is string => typeof folder === 'string')
    ? folders
    : undefined;
}

export function createCodexTurnBuilder(
  workerSource: string | undefined = embeddedCodexCompatBuildWorker(),
): CodexTurnBuilder {
  return (input) =>
    workerSource === undefined
      ? Promise.resolve().then(() => buildCodexTurnFolders(input))
      : offThreadBuildSlots(() =>
          runWorkerBuild(
            workerSource,
            CODEX_COMPAT_BUILD_WORKER_TIMEOUT_MS,
            {
              kind: 'turn',
              cacheRoot: input.cacheRoot,
              plugins: input.plugins,
              skills: input.skills,
            } satisfies CodexTurnBuildInput,
            foldersFromWorker,
          ),
        );
}

function builtFromWorker(value: unknown): CodexCompatBuilt | undefined {
  if (!isRecord(value) || !isRecord(value.built)) return undefined;
  const { pluginName, category, cacheDir, details } = value.built;
  if (
    typeof pluginName !== 'string' ||
    typeof category !== 'string' ||
    typeof cacheDir !== 'string' ||
    !isRecord(details) ||
    !Array.isArray(details.skills) ||
    !Array.isArray(details.agents) ||
    !Array.isArray(details.commands) ||
    !Array.isArray(details.hooks) ||
    !Array.isArray(details.mcpServers)
  )
    return undefined;
  return { pluginName, category, cacheDir, details };
}

export class CodexCompatBuildError extends Error {
  override readonly name = 'CodexCompatBuildError';
}

export const CODEX_COMPAT_BUILD_WORKER_TIMEOUT_MS = 120_000;
const CODEX_COMPAT_BUILD_WORKER_HEAP_MB = 512;
export const CODEX_COMPAT_BUILD_WORKER_SLOTS = 2;

export type CodexCompatBuildSlots = <T>(run: () => Promise<T>) => Promise<T>;

export function createCodexCompatBuildSlots(
  limit: number,
): CodexCompatBuildSlots {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

const offThreadBuildSlots = createCodexCompatBuildSlots(
  CODEX_COMPAT_BUILD_WORKER_SLOTS,
);

export function embeddedCodexCompatBuildWorker(): string | undefined {
  return typeof __CODEX_COMPAT_BUILD_WORKER__ === 'string'
    ? __CODEX_COMPAT_BUILD_WORKER__
    : undefined;
}

export function createOffThreadCodexCompatBuilder(options: {
  readonly workerSource: string;
  readonly timeoutMs?: number;
  readonly slots?: CodexCompatBuildSlots;
}): CodexCompatBuilder {
  const timeoutMs = options.timeoutMs ?? CODEX_COMPAT_BUILD_WORKER_TIMEOUT_MS;
  const slots = options.slots ?? offThreadBuildSlots;
  return (input) =>
    slots(() =>
      runWorkerBuild(
        options.workerSource,
        timeoutMs,
        {
          pluginName: input.pluginName,
          pluginPath: input.pluginPath,
          marketplaceId: input.marketplaceId,
          category: input.category,
          cacheRoot: input.cacheRoot,
        } satisfies CodexCompatBuildInput,
        builtFromWorker,
      ),
    );
}

function runWorkerBuild<T extends object>(
  workerSource: string,
  timeoutMs: number,
  input: CodexCompatBuildInput | CodexTurnBuildInput,
  read: (message: unknown) => T | undefined,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined;
    let settled = false;
    const finish = (outcome: T | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker?.terminate();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const timer = setTimeout(
      () =>
        finish(
          new CodexCompatBuildError(
            `Codex compatibility build exceeded its ${String(timeoutMs)}ms deadline.`,
          ),
        ),
      timeoutMs,
    );
    timer.unref?.();
    try {
      worker = new Worker(workerSource, {
        eval: true,
        workerData: input,
        resourceLimits: {
          maxOldGenerationSizeMb: CODEX_COMPAT_BUILD_WORKER_HEAP_MB,
        },
      });
    } catch (error) {
      finish(
        new CodexCompatBuildError(
          error instanceof Error ? error.message : String(error),
        ),
      );
      return;
    }
    worker.once('message', (message: unknown) => {
      const built = read(message);
      if (built) return finish(built);
      const failure =
        isRecord(message) && typeof message.error === 'string'
          ? message.error
          : 'Codex compatibility build answered with no build.';
      finish(new CodexCompatBuildError(failure));
    });
    worker.once('error', (error) =>
      finish(new CodexCompatBuildError(error.message)),
    );
    worker.once('exit', (code) =>
      finish(
        new CodexCompatBuildError(
          `Codex compatibility build worker exited before it answered (code ${String(code)}).`,
        ),
      ),
    );
  });
}
