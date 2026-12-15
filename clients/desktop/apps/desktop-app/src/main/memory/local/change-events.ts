import { resolve } from 'node:path';
import { BrowserWindow, type WebContents } from 'electron';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  createMemoryScopeWatchRegistry,
  localMemoryScopeKey,
  MEMORY_SCOPE_WATCH_DEBOUNCE_MS,
  type MemoryScopeWatchRegistry,
} from '@canopy/core-runtime/node/memory/tools-handlers';
import {
  IPC_CHANNELS,
  type LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import { assertBotMemoryScopePathContained } from '@canopy/memory-store/memory-files';
import { isBotsExperimentEnabled } from '../../bots/gate';
import {
  openMemoryScopeEventsInDaemon,
  type DaemonMemoryScopeStreamHandle,
} from '../../lib/daemon-memory-tools-route';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { rendererContentsOf } from '../../lib/renderer-surface';
import { sendToWebContents } from '../../lib/web-contents-send';
import { resolveRemoteBridgeSender } from '../../remote-control/host/bridge-window';
import { isBotMemoryAdmitted } from './policy';

/**
 * Shell-side change notification bridge for the local memory Explorer
 * (CAN-9910 M1b).
 *
 * Device-local scope watches subscribe to `core.memory.scope.events` on
 * `core-daemon` (macOS, Linux, and Windows) and forward items to authorized
 * `BrowserWindow`s. For account replicas (M3) or when the daemon is
 * unavailable, watches fall back to the shared portable
 * `createMemoryScopeWatchRegistry` from `@canopy/core-runtime/node/memory`.
 * All Electron-specific Bot window gating stays in this shell bridge.
 */
export const LOCAL_MEMORY_CHANGE_DEBOUNCE_MS = MEMORY_SCOPE_WATCH_DEBOUNCE_MS;

export { localMemoryScopeKey };

export interface BotWatchAdmission {
  isCurrent(): boolean;
  onRegistered(): void;
}

interface ScopeSubscription {
  scope: LocalMemoryScopeRequest;
  scopeDir: string;
  subscribers: Map<number, number>;
  daemonStream: DaemonMemoryScopeStreamHandle | null;
  fallbackUnsubscribe: (() => void) | null;
  generation: number;
  attachingGeneration: number | null;
  fallbackAttachingGeneration: number | null;
}

const subscriptions = new Map<string, ScopeSubscription>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const destroyHooks = new Set<number>();
let botWatchGeneration = 0;

let fallbackRegistry: MemoryScopeWatchRegistry | null = null;
const fallbackDirs = new Map<string, string>();

function getFallbackRegistry(): MemoryScopeWatchRegistry {
  if (fallbackRegistry === null) {
    fallbackRegistry = createMemoryScopeWatchRegistry({
      scopeDir: (target) => fallbackDirs.get(localMemoryScopeKey(target)) ?? '',
      caseSensitivePaths: hostOperatingSystem() === 'linux',
      assertBotScopeContained: (dir) => assertBotMemoryScopePathContained(dir),
      isBotScopeEnabled: () => isBotsExperimentEnabled(),
      isBotScopeAdmitted: (botId) => isBotMemoryAdmitted(botId),
      onWarn: (message, details) => logMainProcessWarn(message, details),
    });
  }
  return fallbackRegistry;
}

function sendToAllWindows(scope: LocalMemoryScopeRequest): void {
  const botEntry =
    scope.scope === 'bot'
      ? subscriptions.get(localMemoryScopeKey(scope))
      : null;
  if (scope.scope === 'bot' && (!botEntry || !isBotsExperimentEnabled()))
    return;
  const delivered = new Set<number>();
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    let recipient: WebContents = window.webContents;
    if (scope.scope === 'bot') {
      const renderer = rendererContentsOf(window.webContents);
      if (
        renderer.isDestroyed() ||
        delivered.has(renderer.id) ||
        !botEntry?.subscribers.has(renderer.id) ||
        resolveRemoteBridgeSender(renderer) !== null
      )
        continue;
      delivered.add(renderer.id);
      recipient = renderer;
    }
    sendToWebContents(recipient, IPC_CHANNELS.localMemoryChanged, scope);
  }
}

function detachWatchHandles(entry: ScopeSubscription): void {
  entry.daemonStream?.close();
  entry.daemonStream = null;
  entry.fallbackUnsubscribe?.();
  entry.fallbackUnsubscribe = null;
}

function releaseSubscription(key: string, entry: ScopeSubscription): void {
  detachWatchHandles(entry);
  fallbackDirs.delete(key);
  if (subscriptions.get(key) === entry) subscriptions.delete(key);
}

function dropBotScope(key: string): void {
  const timer = debounceTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    debounceTimers.delete(key);
  }
  const entry = subscriptions.get(key);
  if (entry?.scope.scope === 'bot') releaseSubscription(key, entry);
}

export function broadcastLocalMemoryChanged(
  scope: LocalMemoryScopeRequest,
): void {
  const key = localMemoryScopeKey(scope);
  if (scope.scope === 'bot' && !isBotsExperimentEnabled()) {
    dropBotScope(key);
    return;
  }
  const existing = debounceTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout((): void => {
    debounceTimers.delete(key);
    if (scope.scope === 'bot' && !isBotsExperimentEnabled()) {
      dropBotScope(key);
      return;
    }
    sendToAllWindows(scope);
  }, LOCAL_MEMORY_CHANGE_DEBOUNCE_MS);
  timer.unref?.();
  debounceTimers.set(key, timer);
}

export function dropBotLocalMemoryWatches(): void {
  botWatchGeneration++;
  for (const key of Array.from(subscriptions.keys())) {
    if (key.startsWith('bot:')) dropBotScope(key);
  }
  fallbackRegistry?.dropBotWatches();
}

async function attachScopeWatch(
  key: string,
  entry: ScopeSubscription,
): Promise<void> {
  const generation = entry.generation;
  if (
    entry.attachingGeneration === generation ||
    entry.subscribers.size === 0 ||
    subscriptions.get(key) !== entry
  ) {
    return;
  }
  entry.attachingGeneration = generation;
  try {
    const stream = await openMemoryScopeEventsInDaemon(
      entry.scope,
      (changedTarget) => {
        if (
          subscriptions.get(key) !== entry ||
          entry.generation !== generation
        ) {
          return;
        }
        broadcastLocalMemoryChanged(changedTarget);
      },
      (reason) => {
        if (
          subscriptions.get(key) !== entry ||
          entry.generation !== generation
        ) {
          return;
        }
        entry.daemonStream = null;
        if (
          entry.attachingGeneration !== generation &&
          entry.subscribers.size > 0 &&
          entry.fallbackUnsubscribe === null
        ) {
          if (reason === 'disposed') {
            return;
          }
          // A clean daemon-side end for a Bot scope means admission was
          // revoked; never fall back to an in-process watcher for a revoked
          // Bot scope. Non-Bot scopes fall back to local watching across
          // daemon restarts or clean stream end.
          if (
            entry.scope.scope === 'bot' &&
            (reason === 'ended' || !isBotsExperimentEnabled())
          ) {
            dropBotScope(key);
          } else {
            void attachFallbackWatch(key, entry, generation);
          }
        }
      },
    );
    if (
      subscriptions.get(key) !== entry ||
      entry.subscribers.size === 0 ||
      entry.generation !== generation
    ) {
      if (stream !== null && stream !== 'refused' && stream !== 'disposed') {
        stream.close();
      }
      return;
    }
    if (stream === 'disposed') {
      return;
    }
    if (stream === 'refused') {
      if (entry.scope.scope === 'bot') dropBotScope(key);
      return;
    }
    if (stream !== null) {
      entry.daemonStream = stream;
      return;
    }
    await attachFallbackWatch(key, entry, generation);
  } finally {
    if (entry.attachingGeneration === generation) {
      entry.attachingGeneration = null;
    }
  }
}

async function attachFallbackWatch(
  key: string,
  entry: ScopeSubscription,
  generation: number,
): Promise<void> {
  if (
    subscriptions.get(key) !== entry ||
    entry.generation !== generation ||
    entry.subscribers.size === 0 ||
    entry.fallbackUnsubscribe !== null ||
    entry.fallbackAttachingGeneration === generation
  ) {
    return;
  }
  entry.fallbackAttachingGeneration = generation;
  fallbackDirs.set(key, entry.scopeDir);
  try {
    const unsubscribe = await getFallbackRegistry().watchScope(
      entry.scope,
      (item) => {
        if (
          subscriptions.get(key) !== entry ||
          entry.generation !== generation
        ) {
          return;
        }
        broadcastLocalMemoryChanged(item.target);
      },
    );
    if (
      subscriptions.get(key) !== entry ||
      entry.generation !== generation ||
      entry.subscribers.size === 0 ||
      entry.fallbackUnsubscribe !== null
    ) {
      unsubscribe();
      return;
    }
    entry.fallbackUnsubscribe = unsubscribe;
  } catch {
    if (entry.scope.scope === 'bot' && entry.generation === generation) {
      dropBotScope(key);
    }
  } finally {
    if (entry.fallbackAttachingGeneration === generation) {
      entry.fallbackAttachingGeneration = null;
    }
  }
}

function subscribeToScope(
  scope: LocalMemoryScopeRequest,
  scopeDir: string,
  sender: WebContents,
): ScopeSubscription {
  const key = localMemoryScopeKey(scope);
  const resolvedDir = resolve(scopeDir);
  let entry = subscriptions.get(key);
  if (!entry) {
    entry = {
      scope,
      scopeDir: resolvedDir,
      subscribers: new Map(),
      daemonStream: null,
      fallbackUnsubscribe: null,
      generation: 0,
      attachingGeneration: null,
      fallbackAttachingGeneration: null,
    };
    subscriptions.set(key, entry);
  } else if (entry.scopeDir !== resolvedDir) {
    entry.generation += 1;
    detachWatchHandles(entry);
    entry.scopeDir = resolvedDir;
  }
  entry.subscribers.set(sender.id, (entry.subscribers.get(sender.id) ?? 0) + 1);
  if (!destroyHooks.has(sender.id)) {
    destroyHooks.add(sender.id);
    const senderId = sender.id;
    sender.once('destroyed', (): void => {
      destroyHooks.delete(senderId);
      dropLocalMemoryWatchers(senderId);
    });
  }
  return entry;
}

export function retargetLocalMemoryWatches(
  dirFor: (scope: LocalMemoryScopeRequest) => string,
): void {
  for (const [key, entry] of Array.from(subscriptions.entries())) {
    if (entry.scope.scope === 'bot') continue;
    const nextDir = resolve(dirFor(entry.scope));
    if (nextDir === entry.scopeDir) continue;
    entry.generation += 1;
    detachWatchHandles(entry);
    entry.scopeDir = nextDir;
    void attachScopeWatch(key, entry);
    broadcastLocalMemoryChanged(entry.scope);
  }
}

export function watchLocalMemoryScope(
  scope: LocalMemoryScopeRequest,
  scopeDir: string,
  sender: WebContents,
): void {
  if (scope.scope === 'bot') {
    void watchBotLocalMemoryScope(scope, scopeDir, sender).catch(
      () => undefined,
    );
    return;
  }
  const key = localMemoryScopeKey(scope);
  const entry = subscribeToScope(scope, scopeDir, sender);
  if (entry.daemonStream === null && entry.fallbackUnsubscribe === null) {
    void attachScopeWatch(key, entry);
  }
}

export async function watchBotLocalMemoryScope(
  scope: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>,
  scopeDir: string,
  sender: WebContents,
  admission?: BotWatchAdmission,
): Promise<void> {
  const key = localMemoryScopeKey(scope);
  const generation = botWatchGeneration;
  const isCurrent = (): boolean =>
    generation === botWatchGeneration && (admission?.isCurrent() ?? true);
  if (!isCurrent() || !isBotsExperimentEnabled()) return;
  const resolvedScopeDir = resolve(scopeDir);
  try {
    await assertBotMemoryScopePathContained(resolvedScopeDir);
  } catch (error) {
    if (!isCurrent()) return;
    dropBotScope(key);
    throw error;
  }
  if (!isCurrent() || sender.isDestroyed() || !isBotsExperimentEnabled())
    return;
  const entry = subscribeToScope(scope, resolvedScopeDir, sender);
  admission?.onRegistered();
  if (entry.daemonStream === null && entry.fallbackUnsubscribe === null) {
    await attachScopeWatch(key, entry);
  }
}

export function unwatchLocalMemoryScope(
  scope: LocalMemoryScopeRequest,
  webContentsId: number,
): void {
  const key = localMemoryScopeKey(scope);
  const entry = subscriptions.get(key);
  if (!entry) return;
  const count = entry.subscribers.get(webContentsId) ?? 0;
  if (count <= 1) entry.subscribers.delete(webContentsId);
  else entry.subscribers.set(webContentsId, count - 1);
  if (entry.subscribers.size === 0) {
    releaseSubscription(key, entry);
  }
}

export function dropLocalMemoryWatchers(webContentsId: number): void {
  for (const [key, entry] of Array.from(subscriptions.entries())) {
    if (!entry.subscribers.delete(webContentsId)) continue;
    if (entry.subscribers.size === 0) {
      releaseSubscription(key, entry);
    }
  }
}
