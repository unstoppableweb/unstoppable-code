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

/** One generation's owner, as the host ports' installer builds it. */
type DelegationCommandSpools = ReturnType<
  typeof createDaemonCommandOutputSpools
>;
type CommandSpool = Awaited<ReturnType<DelegationCommandSpools['acquire']>>;

/*
 * Delegated command output spools on core-daemon (CAN-9909), their single
 * writer on macOS, Linux and Windows. Electron main stages a delegated Codex
 * run's command output through these operations as the launching desktop's
 * proven peer and never writes the spool directory itself. The daemon keeps
 * one spool owner per run generation (a UUID main draws), each with its own
 * random directory under `<data>/delegation-transcript-spools`; a command key
 * only names an in-memory spool, never a path. The owner refuses (nothing
 * written, no directory made) on a host whose compiled row does not name the
 * daemon.
 */

/** Live generations: far more delegated runs than one desktop runs at once. */
export const DAEMON_COMMAND_SPOOL_MAX_GENERATIONS = 1024;
/** Live spools in one generation: one per command still streaming. */
export const DAEMON_COMMAND_SPOOL_MAX_KEYS = 4096;
/**
 * A full table closes the least recently used generation idle this long, so
 * a desktop that quit without closing its runs never blocks new ones.
 */
export const DAEMON_COMMAND_SPOOL_IDLE_EVICT_MS = 60 * 60 * 1000;

interface Generation {
  readonly owner: DelegationCommandSpools;
  readonly spools: Map<string, CommandSpool>;
  /** Each spool's whole text once read, shared by every page. */
  readonly reads: Map<string, Promise<string>>;
  lastUsed: number;
}

export interface DaemonCommandSpoolsOptions {
  /** Tests only: the compiled storage rows otherwise. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** Tests only. */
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

/**
 * Every failure is typed and final: the spool latches a failed write, and a
 * row refusal holds on this host. `failed` says what the call couldn't do.
 */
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

  /** Ends a generation: its owner closes every spool and removes its directory. */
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
      // The least recently used idle generation makes room; none, refuse.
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
      // The daemon may have begun stopping, or a concurrent acquire opened
      // this generation, while the eviction ran.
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
        // Cancel-work: every live owner closes and removes its directory.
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
            // A refused first acquire leaves no owner behind.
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

/**
 * What the daemon composes: the module, the grant only the launching
 * desktop's proven peer gets (`connectionCaller`), and the operations bound
 * to an interface lease.
 */
export const daemonCommandSpools = {
  create: createDaemonCommandSpools,
  callerGrants: [CORE_AGENT_COMMAND_SPOOL_GRANTS.host],
  operations: Object.keys(CORE_AGENT_COMMAND_SPOOL_INSTRUCTION_DEFINITIONS),
} as const;
