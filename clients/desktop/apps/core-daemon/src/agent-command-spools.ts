import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_AGENT_COMMAND_SPOOL_GRANTS,
  CORE_AGENT_COMMAND_SPOOL_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK,
} from '@canopy/protocol/canopy-core';
import { createDaemonCommandOutputSpools } from './chat-host-ports';

type DelegationCommandSpools = ReturnType<
  typeof createDaemonCommandOutputSpools
>;
type CommandSpool = Awaited<ReturnType<DelegationCommandSpools['acquire']>>;

export const DAEMON_COMMAND_SPOOL_MAX_GENERATIONS = 1024;
export const DAEMON_COMMAND_SPOOL_MAX_KEYS = 4096;
export const DAEMON_COMMAND_SPOOL_IDLE_EVICT_MS = 60 * 60 * 1000;

interface Generation {
  readonly owner: DelegationCommandSpools;
  readonly spools: Map<string, CommandSpool>;
  readonly reads: Map<string, Promise<string>>;
  lastUsed: number;
}

export interface DaemonCommandSpoolsOptions {
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly maxGenerations?: number;
  readonly maxKeys?: number;
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop stages delegated command output.',
      retry: { kind: 'never' },
    });
}

function notFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.agent.commandSpool.notFound',
    message:
      "The command's output is no longer staged. The run that staged it ended.",
    retry: { kind: 'never' },
  });
}

function failure(error: unknown, failed: string): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.agent.commandSpool.unavailable',
      message:
        error instanceof StorageWriteRefusedError
          ? `${failed} This device doesn't stage command output in the background service.`
          : failed,
      retry: { kind: 'never' },
    },
    error,
  );
}

function createDaemonCommandSpools(
  dataRoot: string,
  options: DaemonCommandSpoolsOptions = {},
): { readonly module: RuntimeModule; readonly closeAll: () => Promise<void> } {
  const now = options.now ?? Date.now;
  const maxGenerations =
    options.maxGenerations ?? DAEMON_COMMAND_SPOOL_MAX_GENERATIONS;
  const maxKeys = options.maxKeys ?? DAEMON_COMMAND_SPOOL_MAX_KEYS;
  const generations = new Map<string, Generation>();
  let stopped = false;

  async function end(id: string): Promise<void> {
    const generation = generations.get(id);
    if (!generation) return;
    generations.delete(id);
    await generation.owner.close();
  }

  function live(id: string): Generation {
    const generation = generations.get(id);
    if (!generation) throw notFound();
    generation.lastUsed = now();
    return generation;
  }

  function stoppingError(): CanopyOperationError {
    return new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.agent.commandSpool.unavailable',
      message:
        "Couldn't stage the command's output. The background service is stopping.",
      retry: { kind: 'never' },
    });
  }

  async function open(id: string): Promise<Generation> {
    if (stopped) throw stoppingError();
    const existing = generations.get(id);
    if (existing) {
      existing.lastUsed = now();
      return existing;
    }
    if (generations.size >= maxGenerations) {
      let oldest: [string, Generation] | undefined;
      for (const entry of generations)
        if (!oldest || entry[1].lastUsed < oldest[1].lastUsed) oldest = entry;
      if (
        !oldest ||
        now() - oldest[1].lastUsed < DAEMON_COMMAND_SPOOL_IDLE_EVICT_MS
      )
        throw new CanopyOperationError({
          kind: 'resource_exhausted',
          code: 'core.agent.commandSpool.unavailable',
          message:
            "Couldn't stage the command's output. Too many delegated runs are staging output now.",
          retry: { kind: 'never' },
        });
      await end(oldest[0]).catch(() => undefined);
      if (stopped) throw stoppingError();
      const opened = generations.get(id);
      if (opened) return opened;
    }
    const generation: Generation = {
      owner: createDaemonCommandOutputSpools(dataRoot, options.ownership),
      spools: new Map(),
      reads: new Map(),
      lastUsed: now(),
    };
    generations.set(id, generation);
    return generation;
  }

  const module = defineRuntimeModule({
    name: 'core.agent.commandSpool',
    plane: 'core',
    services: [
      {
        name: 'core.agent.commandSpool.owners',
        plane: 'core',
        stop: { 3: (): Promise<void> => closeAll() },
      },
    ],
    definitions: {
      queries: {},
      instructions: CORE_AGENT_COMMAND_SPOOL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.agent.commandSpool.acquire': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          const failed = "Couldn't stage the command's output.";
          const generation = await open(params.generation).catch(
            (error: unknown) => {
              throw failure(error, failed);
            },
          );
          if (generation.spools.has(params.key)) return {};
          if (generation.spools.size >= maxKeys)
            throw new CanopyOperationError({
              kind: 'resource_exhausted',
              code: 'core.agent.commandSpool.unavailable',
              message: `${failed} The run is staging too many commands at once.`,
              retry: { kind: 'never' },
            });
          try {
            generation.spools.set(
              params.key,
              await generation.owner.acquire(params.key),
            );
            return {};
          } catch (error) {
            if (generation.spools.size === 0)
              await end(params.generation).catch(() => undefined);
            throw failure(error, failed);
          }
        },
        'core.agent.commandSpool.append': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          const spool = live(params.generation).spools.get(params.key);
          if (!spool) throw notFound();
          try {
            await spool.append(params.text);
            return {};
          } catch (error) {
            throw failure(error, "Couldn't stage the command's output.");
          }
        },
        'core.agent.commandSpool.read': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          const generation = live(params.generation);
          const spool = generation.spools.get(params.key);
          if (!spool) throw notFound();
          let text = generation.reads.get(params.key);
          if (!text) {
            text = spool.read();
            generation.reads.set(params.key, text);
          }
          try {
            const whole = await text;
            return {
              text: whole.slice(
                params.offset,
                params.offset + CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK,
              ),
              length: whole.length,
            };
          } catch (error) {
            throw failure(error, "Couldn't read the command's output.");
          }
        },
        'core.agent.commandSpool.discard': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          const generation = generations.get(params.generation);
          const spool = generation?.spools.get(params.key);
          if (!generation || !spool) return {};
          generation.lastUsed = now();
          generation.spools.delete(params.key);
          generation.reads.delete(params.key);
          try {
            await spool.discard();
            return {};
          } catch (error) {
            throw failure(error, "Couldn't remove the command's output.");
          }
        },
        'core.agent.commandSpool.close': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          try {
            await end(params.generation);
            return {};
          } catch (error) {
            throw failure(error, "Couldn't remove the run's staged output.");
          }
        },
      },
      streams: {},
    },
  });

  async function closeAll(): Promise<void> {
    stopped = true;
    const ids = Array.from(generations.keys());
    const results = await Promise.allSettled(ids.map((id) => end(id)));
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) throw rejected.reason;
  }

  return { module, closeAll };
}

export const daemonCommandSpools = {
  create: createDaemonCommandSpools,
  callerGrants: [CORE_AGENT_COMMAND_SPOOL_GRANTS.host],
  operations: Object.keys(CORE_AGENT_COMMAND_SPOOL_INSTRUCTION_DEFINITIONS),
} as const;
