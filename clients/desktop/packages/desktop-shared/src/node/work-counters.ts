import { AsyncLocalStorage } from 'node:async_hooks';
import { CANOPY_ERROR_KINDS } from '@canopy/protocol/canopy-core';
import { serialize } from 'node:v8';
import {
  BACKGROUND_SERVICE_UNREACHABLE_REASONS,
  type BackgroundServiceUnreachableReason,
} from '../lib/background-service-status';
import {
  BoundedCounters,
  chatStorageWorkCounters,
  WORK_COUNTER_OVERFLOW_KEY,
} from '@canopy/core-runtime/node/chat/chat-storage-activity';
export {
  WORK_COUNTER_KEY_LIMIT,
  WORK_COUNTER_OVERFLOW_KEY,
  classifyChatStorageFile,
  isChatStoragePath,
  recordChatStorageFileWrite,
  recordChatStorageFileSync,
  recordChatStorageDirectorySync,
  recordChatStorageAtomicReplacement,
  recordChatStorageDeltaJournalCheckpoint,
  recordChatStorageCommit,
  recordChatStorageMutations,
  recordChatStorageIndexClone,
  recordChatStorageIndexSerializations,
  recordChatStorageIndexParses,
  recordChatStoragePayloadPass,
  recordChatStorageArtifactPublished,
  type ChatStorageFileClass,
} from '@canopy/core-runtime/node/chat/chat-storage-activity';

export type WorkCounterSource =
  | 'ipc'
  | 'chatStorage'
  | 'provider'
  | 'route'
  | 'w5'
  | 'metadata'
  | 'stale'
  | 'w5Caller';

export interface WorkCountersSnapshot {
  generation: number;
  ipc: Record<string, number>;
  chatStorage: Record<string, number>;
  provider: Record<string, number>;
  route: Record<string, number>;
  w5: Record<string, number>;
  metadata: Record<string, number>;
  stale: Record<string, number>;
  w5Caller: Record<string, number>;
}

export interface WorkCountersResetOptions {
  estimateIpcBytes?: boolean;
  estimateDelegationBytes?: boolean;
}

export interface WorkCountersQuery {
  snapshot(): WorkCountersSnapshot;
  reset(options?: WorkCountersResetOptions): WorkCountersSnapshot;
}

declare global {
  var __CANOPY_WORK_COUNTERS__: WorkCountersQuery | undefined;
}

export const WORK_COUNTERS_QUERY_KEY = '__CANOPY_WORK_COUNTERS__';

const counters: Record<WorkCounterSource, BoundedCounters> = {
  ipc: new BoundedCounters(),
  chatStorage: chatStorageWorkCounters,
  provider: new BoundedCounters(),
  route: new BoundedCounters(),
  w5: new BoundedCounters(),
  metadata: new BoundedCounters(),
  stale: new BoundedCounters(),
  w5Caller: new BoundedCounters(),
};
let generation = 0;
let estimateIpcBytes = false;
let estimateDelegationBytes = false;

function isE2eBuild(): boolean {
  return typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__;
}

export function snapshotWorkCounters(): WorkCountersSnapshot {
  return {
    generation,
    ipc: counters.ipc.snapshot(),
    chatStorage: counters.chatStorage.snapshot(),
    provider: counters.provider.snapshot(),
    route: counters.route.snapshot(),
    w5: counters.w5.snapshot(),
    metadata: counters.metadata.snapshot(),
    stale: counters.stale.snapshot(),
    w5Caller: counters.w5Caller.snapshot(),
  };
}

export function resetWorkCounters(
  options: WorkCountersResetOptions = {},
): WorkCountersSnapshot {
  counters.ipc.clear();
  counters.chatStorage.clear();
  counters.provider.clear();
  counters.route.clear();
  counters.w5.clear();
  counters.metadata.clear();
  counters.stale.clear();
  counters.w5Caller.clear();
  generation += 1;
  estimateIpcBytes = options.estimateIpcBytes === true;
  estimateDelegationBytes = options.estimateDelegationBytes === true;
  return snapshotWorkCounters();
}

export function estimateIpcPayloadBytes(
  args: readonly unknown[],
): number | undefined {
  try {
    return serialize(args).byteLength;
  } catch {
    return undefined;
  }
}

export function recordIpcInvoke(channel: string): void {
  counters.ipc.add(`invoke.${channel}`, 1);
}

export function recordIpcSend(
  channel: string,
  windowLabel: string,
  args: readonly unknown[],
): void {
  const key = `send.${channel}.${windowLabel}`;
  counters.ipc.add(`${key}.messages`, 1);
  if (isE2eBuild() && estimateIpcBytes) {
    const bytes = estimateIpcPayloadBytes(args);
    if (bytes !== undefined) counters.ipc.add(`${key}.bytes`, bytes);
  }
}

export function recordProviderEventIngested(): void {
  counters.provider.add('eventsIngested', 1);
}

export function recordProviderEventApplied(): void {
  counters.provider.add('eventsApplied', 1);
}

export function recordDelegationSnapshot(
  stage: 'offered' | 'published' | 'admitted',
  transcript: unknown,
): void {
  const key = `delegationSnapshots.${stage}`;
  try {
    counters.provider.add(key, 1);
    if (!isE2eBuild() || !estimateDelegationBytes) return;
    const serialized = JSON.stringify(transcript);
    if (typeof serialized !== 'string') return;
    counters.provider.add(
      `${key}.bytes`,
      Buffer.byteLength(serialized, 'utf8'),
    );
  } catch {}
}

export type FilesRouteOperation =
  | 'roots'
  | 'directory'
  | 'file'
  | 'search'
  | 'delete'
  | 'copy'
  | 'move'
  | 'link';

export function recordFilesRouteSelected(
  operation: FilesRouteOperation,
  backend: 'direct' | 'daemon',
): void {
  counters.route.add(`files.${operation}.${backend}`, 1);
}

export function recordFilesRouteOutcome(
  operation: FilesRouteOperation,
  outcome:
    | 'daemon.queries'
    | 'daemon.retries'
    | 'daemon.served'
    | `daemon.failed.${string}`
    | `daemon.fallback.${BackgroundServiceUnreachableReason}`
    | 'daemon.bypassed'
    | 'daemon.not_capable'
    | 'direct.discarded',
): void {
  counters.route.add(`files.${operation}.${outcome}`, 1);
}

export function recordW5Work(key: string, delta = 1): void {
  counters.w5.add(key, delta);
  if (isE2eBuild()) chargeW5Caller(key);
}

export type MetadataReadCaller =
  | 'sidebar.project'
  | 'sidebar.worktree'
  | 'worktree.effective'
  | 'remote.projects-load';

const metadataReadCaller = new AsyncLocalStorage<MetadataReadCaller>();

export function runWithMetadataReadCaller<T>(
  caller: MetadataReadCaller,
  work: () => T,
): T {
  return metadataReadCaller.run(caller, work);
}

export function recordMetadataRead(key: string): void {
  counters.metadata.add(
    `${key}.${metadataReadCaller.getStore() ?? 'other'}`,
    1,
  );
}

export function recordMetadataWork(key: string, delta = 1): void {
  counters.metadata.add(key, delta);
}

export function recordStaleWork(key: string, delta = 1): void {
  counters.stale.add(key, delta);
}

export type ScriptReadRouteOperation = 'get' | 'list' | 'groupMembers';

export function recordScriptReadRoute(
  operation: ScriptReadRouteOperation,
  outcome: 'daemon.served' | 'daemon.refused' | 'daemon.unavailable' | 'direct',
): void {
  counters.route.add(`scripts.${operation}.${outcome}`, 1);
}

export type ScriptDefinitionReadRouteOperation = 'list' | 'get';

export function recordScriptDefinitionReadRoute(
  operation: ScriptDefinitionReadRouteOperation,
  outcome: 'daemon.served' | 'daemon.refused' | 'daemon.unavailable' | 'direct',
): void {
  counters.route.add(`scriptDefinitions.${operation}.${outcome}`, 1);
}

export type ScriptDefinitionWriteRouteOperation = 'upsert' | 'delete';

export function recordScriptDefinitionWriteRoute(
  operation: ScriptDefinitionWriteRouteOperation,
  outcome: 'daemon.served' | 'daemon.failed' | 'direct',
): void {
  counters.route.add(`scriptDefinitions.${operation}.${outcome}`, 1);
}

export type ScriptStopRouteOutcome =
  | 'daemon.served'
  | 'daemon.refused'
  | 'daemon.unavailable'
  | 'daemon.outcomeUnknown'
  | 'direct';

export function recordScriptStopRoute(outcome: ScriptStopRouteOutcome): void {
  counters.route.add(`scripts.stop.${outcome}`, 1);
}

export type PipelineReadRouteOperation = 'get' | 'list';

export function recordPipelineReadRoute(
  operation: PipelineReadRouteOperation,
  outcome: 'daemon.served' | 'daemon.refused' | 'daemon.fallback' | 'direct',
): void {
  counters.route.add(`pipelines.${operation}.${outcome}`, 1);
}

export type CodeGraphReadRouteOperation = 'status' | 'languages' | 'query';

export function recordCodeGraphReadRoute(
  operation: CodeGraphReadRouteOperation,
  outcome:
    | 'daemon.served'
    | 'daemon.refused'
    | 'daemon.fallback'
    | 'daemon.not_dispatched'
    | `in_process.${'platform' | 'latched' | 'workspace' | 'unavailable'}`,
): void {
  counters.route.add(`codeGraph.${operation}.${outcome}`, 1);
}

export type ScriptWriteRouteOperation = 'clear';

export function recordScriptWriteRoute(
  operation: ScriptWriteRouteOperation,
  outcome: 'daemon.served' | 'daemon.failed' | 'daemon.unavailable' | 'direct',
): void {
  counters.route.add(`scripts.${operation}.${outcome}`, 1);
}

type W5CallerWork = 'capture' | 'storeRead';

interface W5CallerKeys {
  readonly capture: string;
  readonly storeRead: string;
}

const W5_OTHER_CALLER = 'other';
const w5Caller = new AsyncLocalStorage<string>();
const w5CallerKeys = new Map<string, W5CallerKeys>();

function keysForW5Caller(caller: string): W5CallerKeys {
  let keys = w5CallerKeys.get(caller);
  if (!keys) {
    keys = { capture: `${caller}.capture`, storeRead: `${caller}.storeRead` };
    w5CallerKeys.set(caller, keys);
  }
  return keys;
}

export function runWithW5Caller<T>(caller: string, work: () => T): T {
  return isE2eBuild() ? w5Caller.run(caller, work) : work();
}

function chargeW5Caller(key: string): void {
  let kind: W5CallerWork | undefined;
  if (key === 'read.backend.capture' || key === 'readView.captured')
    kind = 'capture';
  else if (key.startsWith('read.') && key.endsWith('.store'))
    kind = 'storeRead';
  if (!kind) return;
  counters.w5Caller.add(
    keysForW5Caller(w5Caller.getStore() ?? W5_OTHER_CALLER)[kind],
    1,
  );
}

export function installWorkCountersQuery(): boolean {
  if (!isE2eBuild()) return false;
  const query: WorkCountersQuery = Object.freeze({
    snapshot: snapshotWorkCounters,
    reset: resetWorkCounters,
  });
  Object.defineProperty(globalThis, WORK_COUNTERS_QUERY_KEY, {
    configurable: true,
    value: query,
  });
  return true;
}

export interface FilesWorkCountersSnapshot {
  generation: number;
  overflow: number;
  invocations: {
    roots: number;
    directory: number;
    file: number;
    search: number;
    link: number;
  };
  route: Record<string, number>;
}

export function snapshotFilesWorkCounters(): FilesWorkCountersSnapshot {
  const ipc = counters.ipc.snapshot();
  const route = counters.route.snapshot();
  const operations: FilesRouteOperation[] = [
    'roots',
    'directory',
    'file',
    'search',
    'link',
  ];
  const outcomes = [
    'direct',
    'daemon',
    'daemon.queries',
    'daemon.retries',
    'daemon.served',
    'daemon.bypassed',
    ...BACKGROUND_SERVICE_UNREACHABLE_REASONS.map(
      (reason) => `daemon.fallback.${reason}`,
    ),
    'direct.discarded',
  ];
  const failures = CANOPY_ERROR_KINDS;
  return {
    generation,
    overflow:
      (ipc[WORK_COUNTER_OVERFLOW_KEY] ?? 0) +
      (route[WORK_COUNTER_OVERFLOW_KEY] ?? 0),
    invocations: {
      roots: ipc['invoke.file-tree:roots'] ?? 0,
      directory: ipc['invoke.file-tree:directory'] ?? 0,
      file: ipc['invoke.file:read-content'] ?? 0,
      search: ipc['invoke.file-index:get'] ?? 0,
      link: ipc['invoke.file-reference:resolve'] ?? 0,
    },
    route: Object.fromEntries(
      operations.flatMap((operation) =>
        [...outcomes, ...failures.map((kind) => `daemon.failed.${kind}`)].map(
          (outcome) => {
            const key = `files.${operation}.${outcome}`;
            return [key, route[key] ?? 0];
          },
        ),
      ),
    ),
  };
}
