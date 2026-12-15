import { AsyncLocalStorage } from 'node:async_hooks';
import { join, resolve, sep } from 'node:path';
import { registeredCanopyDataRootResolver } from '@canopy/execution-engine/node/lib/canopy-data-root-registration';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';

const scopedMemoryDataDir = new AsyncLocalStorage<string>();

/**
 * Binds `dataDir` for memory path containment checks within `fn` without
 * mutating the process-global data root resolver (CAN-9910 M1b).
 */
export function runWithMemoryDataDir<T>(dataDir: string, fn: () => T): T {
  return scopedMemoryDataDir.run(dataDir, fn);
}

/**
 * The data root for the active async context or registered host, or null when
 * neither is bound. The Electron host registers a resolver when it loads its
 * data paths; core-daemon scopes each module's data root via
 * {@link runWithMemoryDataDir}.
 */
export function registeredMemoryDataDir(): string | null {
  return (
    scopedMemoryDataDir.getStore() ??
    registeredCanopyDataRootResolver()?.() ??
    null
  );
}

/** Parent directory for every Bot's local memory scope under `dataDir`. */
export function botMemoriesRootDirUnder(dataDir: string): string {
  return join(dataDir, 'bots');
}

/**
 * One Bot's local memory store (`<data>/bots/<botId>/memory/`) under
 * `dataDir`. Throws for a malformed Bot ID, so no caller can build a path
 * from an unchecked value.
 */
export function botMemoryDirUnder(dataDir: string, botId: BotId): string {
  if (!isBotId(botId)) throw new Error('Malformed Bot ID');
  return join(botMemoriesRootDirUnder(dataDir), botId, 'memory');
}

/**
 * The Bot ID when `scopeDir` is a Bot's canonical local memory folder under
 * the registered data root; null for any other folder or without a root.
 */
export function botIdForMemoryScopeDir(
  scopeDir: string,
  dataDir: string | null = registeredMemoryDataDir(),
): BotId | null {
  if (dataDir === null) return null;
  const absolute = resolve(scopeDir);
  const [botsDirectory, candidate, memoryDirectory] = absolute
    .split(sep)
    .slice(-3);
  if (
    botsDirectory !== 'bots' ||
    memoryDirectory !== 'memory' ||
    candidate === undefined ||
    !isBotId(candidate)
  ) {
    return null;
  }
  return absolute === resolve(botMemoryDirUnder(dataDir, candidate))
    ? candidate
    : null;
}

/** Whether `scopeDir` is the canonical local memory folder of one Bot. */
export function isBotMemoryScopeDir(
  scopeDir: string,
  dataDir: string | null = registeredMemoryDataDir(),
): boolean {
  return botIdForMemoryScopeDir(scopeDir, dataDir) !== null;
}
