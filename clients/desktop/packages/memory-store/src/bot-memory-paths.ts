import { AsyncLocalStorage } from 'node:async_hooks';
import { join, resolve, sep } from 'node:path';
import { registeredCanopyDataRootResolver } from '@canopy/execution-engine/node/lib/canopy-data-root-registration';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';

const scopedMemoryDataDir = new AsyncLocalStorage<string>();

export function runWithMemoryDataDir<T>(dataDir: string, fn: () => T): T {
  return scopedMemoryDataDir.run(dataDir, fn);
}

export function registeredMemoryDataDir(): string | null {
  return (
    scopedMemoryDataDir.getStore() ??
    registeredCanopyDataRootResolver()?.() ??
    null
  );
}

export function botMemoriesRootDirUnder(dataDir: string): string {
  return join(dataDir, 'bots');
}

export function botMemoryDirUnder(dataDir: string, botId: BotId): string {
  if (!isBotId(botId)) throw new Error('Malformed Bot ID');
  return join(botMemoriesRootDirUnder(dataDir), botId, 'memory');
}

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

export function isBotMemoryScopeDir(
  scopeDir: string,
  dataDir: string | null = registeredMemoryDataDir(),
): boolean {
  return botIdForMemoryScopeDir(scopeDir, dataDir) !== null;
}
