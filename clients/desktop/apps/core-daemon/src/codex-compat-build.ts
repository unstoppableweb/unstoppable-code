declare const __CODEX_COMPAT_BUILD_WORKER__: string | undefined;
import { Worker } from 'node:worker_threads';
import {
  buildCodexQualifiedReferenceMap,
  ensureCodexCompatibleClaudePlugin,
  readClaudePluginCompatibilitySource,
} from '@canopy/execution-engine/node/plugins/codex-plugin-compat';
import { scanPluginDetails } from '@canopy/execution-engine/node/plugins/plugin-scanner';

/** One Claude plugin's Codex compatibility build (CAN-9911). */
export interface CodexCompatBuildInput {
  readonly pluginName: string;
  readonly pluginPath: string;
  readonly marketplaceId: string;
  readonly category: string;
  /** `<dataRoot>/plugin-cache/codex-compatibility`, P0's immutable key dirs. */
  readonly cacheRoot: string;
}

/**
 * What the build made: the key dir copy and its scanned details. The details
 * stay `unknown` (a worker's come back structured-cloned); the host's reply
 * schema narrows them before anything is published.
 */
export interface CodexCompatBuilt {
  readonly pluginName: string;
  readonly category: string;
  readonly cacheDir: string;
  readonly details: unknown;
}

export type CodexCompatBuilder = (
  input: CodexCompatBuildInput,
) => Promise<CodexCompatBuilt>;

/**
 * The build main's materialization worker runs for one plugin: the MCP
 * compatibility copy into its key dir (a published key is never replaced),
 * then the copy's details. Synchronous fs throughout.
 */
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

/** The worker's input, as `workerData` carries it; anything else is refused. */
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
  // The scanner's own value, cloned; the host's reply schema checks the row
  // before anything is published.
  return { pluginName, category, cacheDir, details };
}

/** A build the worker thread did not finish: its message, or why it ended. */
export class CodexCompatBuildError extends Error {
  override readonly name = 'CodexCompatBuildError';
}

export const CODEX_COMPAT_BUILD_WORKER_TIMEOUT_MS = 120_000;
const CODEX_COMPAT_BUILD_WORKER_HEAP_MB = 512;
/** Worker builds at once, daemon-wide, so over-bound prepares cannot stack heaps. */
export const CODEX_COMPAT_BUILD_WORKER_SLOTS = 2;

/** Runs a task once one of `limit` slots is free; a slot frees however it ends. */
export type CodexCompatBuildSlots = <T>(run: () => Promise<T>) => Promise<T>;

export function createCodexCompatBuildSlots(
  limit: number,
): CodexCompatBuildSlots {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (active < limit) active += 1;
    // A released slot passes straight to the next waiter.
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

/**
 * The worker bundle the compiled daemon embeds (scripts/build-core-daemon.mjs
 * defines it); undefined in a source (tsx or Jest) run, which has none.
 */
export function embeddedCodexCompatBuildWorker(): string | undefined {
  return typeof __CODEX_COMPAT_BUILD_WORKER__ === 'string'
    ? __CODEX_COMPAT_BUILD_WORKER__
    : undefined;
}

/**
 * CAN-9911: {@link buildCodexCompatCopy} on a worker thread, one per build,
 * so a source of any size never holds up the daemon's event loop. The
 * worker gets only the build's paths and names, and is terminated past
 * `timeoutMs`; any end but its answer rejects with
 * {@link CodexCompatBuildError}. A terminated build leaves at most its
 * private temp beside the key dir, for the cache GC: a key is renamed in
 * only once complete. At most {@link CODEX_COMPAT_BUILD_WORKER_SLOTS} workers
 * run at once daemon-wide; the deadline starts once a build has its slot.
 */
export function createOffThreadCodexCompatBuilder(options: {
  /** The worker's bundled source, run with `eval`. */
  readonly workerSource: string;
  readonly timeoutMs?: number;
  /** Defaults to the daemon-wide slots. */
  readonly slots?: CodexCompatBuildSlots;
}): CodexCompatBuilder {
  const timeoutMs = options.timeoutMs ?? CODEX_COMPAT_BUILD_WORKER_TIMEOUT_MS;
  const slots = options.slots ?? offThreadBuildSlots;
  return (input) =>
    slots(() => runWorkerBuild(options.workerSource, timeoutMs, input));
}

function runWorkerBuild(
  workerSource: string,
  timeoutMs: number,
  input: CodexCompatBuildInput,
): Promise<CodexCompatBuilt> {
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined;
    let settled = false;
    const finish = (outcome: CodexCompatBuilt | Error): void => {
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
        workerData: {
          pluginName: input.pluginName,
          pluginPath: input.pluginPath,
          marketplaceId: input.marketplaceId,
          category: input.category,
          cacheRoot: input.cacheRoot,
        } satisfies CodexCompatBuildInput,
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
      const built = builtFromWorker(message);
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
