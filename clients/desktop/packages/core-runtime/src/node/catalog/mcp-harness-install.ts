import type { HarnessCompatibilityHarness } from '@canopy/protocol/plugins';
import {
  MCP_INSTALL_HARNESSES,
  MCP_SERVER_HARNESS_INSTALLS_VERSION,
  parseMcpServerHarnessInstalls,
  type McpHarnessInstallState,
  type McpServerHarnessInstalls,
} from '@canopy/protocol/mcp-servers';
import type {
  CatalogMcpHarnessInstallParams,
  CatalogMcpHarnessResyncParams,
  CatalogMcpHarnessRetryParams,
} from '@canopy/protocol/canopy-core';
import {
  createHarnessInstallRecordStore,
  McpHarnessInstallsNewerError,
  type HarnessInstallRecordStore,
  type HarnessInstallStoreDisk,
  type HarnessInstallUpdateOptions,
} from './harness-install-record-store';

export { McpHarnessInstallsNewerError };

export class McpHarnessInstallRemovedError extends Error {
  constructor() {
    super('This server was removed.');
    this.name = 'McpHarnessInstallRemovedError';
  }
}

export type McpHarnessInstallStore =
  HarnessInstallRecordStore<McpServerHarnessInstalls>;

export function createMcpHarnessInstallRecordStore(
  path: () => string,
  disk: HarnessInstallStoreDisk,
): McpHarnessInstallStore {
  return createHarnessInstallRecordStore({
    path,
    collection: 'servers',
    parse: parseMcpServerHarnessInstalls,
    newerError: () => new McpHarnessInstallsNewerError(),
    disk,
  });
}

export interface McpHarnessInstallRecordPort {
  readonly store: McpHarnessInstallStore;
  readonly now: () => string;
}

const removalsByStore = new WeakMap<
  McpHarnessInstallStore,
  Map<string, { generation: number; atMs: number }>
>();

function removalsFor(
  store: McpHarnessInstallStore,
): Map<string, { generation: number; atMs: number }> {
  let map = removalsByStore.get(store);
  if (map === undefined) {
    map = new Map();
    removalsByStore.set(store, map);
  }
  return map;
}

function removalGeneration(
  store: McpHarnessInstallStore,
  serverId: string,
): number {
  return removalsFor(store).get(serverId)?.generation ?? 0;
}

function removedSince(
  store: McpHarnessInstallStore,
  serverId: string,
  generation: number,
  startedAt: string,
): boolean {
  const mark = removalsFor(store).get(serverId);
  if (mark === undefined) return false;
  if (mark.generation !== generation) return true;
  const startedMs = Date.parse(startedAt);
  return !Number.isFinite(startedMs) || mark.atMs >= startedMs;
}

export async function forgetMcpHarnessInstallRecord(
  store: McpHarnessInstallStore,
  serverId: string,
): Promise<boolean> {
  removalsFor(store).set(serverId, {
    generation: removalGeneration(store, serverId) + 1,
    atMs: Date.now(),
  });
  return store.remove(serverId);
}

function keepMcpChangedSince(
  record: McpServerHarnessInstalls | undefined,
  since: string,
): McpServerHarnessInstalls | undefined {
  if (record === undefined) return undefined;
  const harnesses: Partial<
    Record<HarnessCompatibilityHarness, McpHarnessInstallState>
  > = {};
  for (const harness of MCP_INSTALL_HARNESSES) {
    const state = record.harnesses[harness];
    if (state !== undefined && state.updatedAt >= since)
      harnesses[harness] = state;
  }
  return Object.keys(harnesses).length === 0
    ? undefined
    : { ...record, harnesses };
}

const MCP_HARNESS_PENDING_REASON = "Its setup check didn't finish in time.";

const SENSITIVE_WIRE_REASON_PATTERN =
  /https?:\/\/|(?:^|[\s"'(=])(?:[A-Za-z]:[\\/]|\/[A-Za-z0-9._-]+(?:\/[^\s"']+)+)/;

function sanitizeMcpHarnessInstallReason(reason: string): string {
  if (reason.includes('command "') && reason.includes('was not found')) {
    return 'Cursor could not find the configured command on this machine.';
  }
  if (SENSITIVE_WIRE_REASON_PATTERN.test(reason)) {
    return 'This harness did not accept this server.';
  }
  return reason;
}

export function sanitizeMcpHarnessInstallRecord(
  record: McpServerHarnessInstalls,
): McpServerHarnessInstalls {
  let changed = false;
  const harnesses: Partial<
    Record<HarnessCompatibilityHarness, McpHarnessInstallState>
  > = {};
  for (const [key, state] of Object.entries(record.harnesses)) {
    if (state === undefined) continue;
    const harness = MCP_INSTALL_HARNESSES.find((entry) => entry === key);
    if (harness === undefined) continue;
    if (state.status === 'failed') {
      const clean = sanitizeMcpHarnessInstallReason(state.reason);
      if (clean !== state.reason) {
        changed = true;
        harnesses[harness] = { ...state, reason: clean };
        continue;
      }
    }
    harnesses[harness] = state;
  }
  return changed ? { ...record, harnesses } : record;
}

export async function commitMcpHarnessInstall(
  port: McpHarnessInstallRecordPort,
  request: Omit<CatalogMcpHarnessInstallParams, '_meta'>,
  options?: HarnessInstallUpdateOptions,
): Promise<McpServerHarnessInstalls | null> {
  const generation = removalGeneration(port.store, request.serverId);
  if (
    removedSince(port.store, request.serverId, generation, request.startedAt)
  ) {
    await port.store.drain();
    return null;
  }
  const catchUp = request.mode === 'catch-up';
  let resultRecord: McpServerHarnessInstalls | null = null;
  await port.store.update(
    request.serverId,
    (existing) => {
      if (
        removedSince(
          port.store,
          request.serverId,
          generation,
          request.startedAt,
        )
      ) {
        resultRecord = null;
        return existing;
      }
      const sameConfig =
        existing?.configId === request.configId ? existing : undefined;
      const recorded = catchUp ? sameConfig : undefined;
      const absent = (harness: HarnessCompatibilityHarness): boolean =>
        recorded?.harnesses[harness] === undefined;
      const targets = MCP_INSTALL_HARNESSES.filter(
        (harness) => request.targets.includes(harness) && absent(harness),
      );
      const pending = MCP_INSTALL_HARNESSES.filter(
        (harness) =>
          request.pending.includes(harness) &&
          !targets.includes(harness) &&
          absent(harness),
      );
      if (targets.length === 0 && pending.length === 0) {
        resultRecord = recorded ?? null;
        return existing;
      }
      const harnesses: Partial<
        Record<HarnessCompatibilityHarness, McpHarnessInstallState>
      > = {};
      for (const harness of targets) {
        const state = request.states[harness];
        if (state === undefined)
          throw new TypeError(`No staged state for ${harness}.`);
        harnesses[harness] = state;
      }
      for (const harness of pending)
        harnesses[harness] = {
          status: 'failed',
          reason: MCP_HARNESS_PENDING_REASON,
          updatedAt: port.now(),
        };
      const now = port.now();
      const kept = catchUp
        ? sameConfig
        : keepMcpChangedSince(sameConfig, request.startedAt);
      const added: typeof harnesses = {};
      for (const harness of MCP_INSTALL_HARNESSES) {
        const state = harnesses[harness];
        if (state !== undefined && !(catchUp && kept?.harnesses[harness]))
          added[harness] = state;
      }
      const next: McpServerHarnessInstalls = {
        version: MCP_SERVER_HARNESS_INSTALLS_VERSION,
        configId: request.configId,
        harnesses: { ...kept?.harnesses, ...added },
        createdAt: kept?.createdAt ?? now,
        updatedAt: now,
      };
      resultRecord = next;
      return next;
    },
    options,
  );
  return resultRecord;
}

export async function commitMcpHarnessRetry(
  port: McpHarnessInstallRecordPort,
  request: Omit<CatalogMcpHarnessRetryParams, '_meta'>,
  options?: HarnessInstallUpdateOptions,
): Promise<McpServerHarnessInstalls> {
  const generation = removalGeneration(port.store, request.serverId);
  const now = port.now();
  let gone = removedSince(
    port.store,
    request.serverId,
    generation,
    request.startedAt,
  );
  if (gone) await port.store.drain();
  const record = gone
    ? undefined
    : await port.store.update(
        request.serverId,
        (latest) => {
          if (
            latest === undefined ||
            latest.configId !== request.configId ||
            removedSince(
              port.store,
              request.serverId,
              generation,
              request.startedAt,
            )
          ) {
            gone = true;
            return latest;
          }
          return {
            ...latest,
            harnesses: {
              ...latest.harnesses,
              [request.harness]: request.state,
            },
            updatedAt: now,
          };
        },
        options,
      );
  if (gone || record === undefined) throw new McpHarnessInstallRemovedError();
  return record;
}

export function commitMcpHarnessResync(
  port: McpHarnessInstallRecordPort,
  request: Omit<CatalogMcpHarnessResyncParams, '_meta'>,
): Promise<McpServerHarnessInstalls | undefined> {
  const generation = removalGeneration(port.store, request.serverId);
  const now = port.now();
  return port.store.update(request.serverId, (latest) => {
    if (
      latest === undefined ||
      latest.configId !== request.configId ||
      removedSince(port.store, request.serverId, generation, request.startedAt)
    )
      return latest;
    const harnesses = { ...latest.harnesses };
    for (const harness of MCP_INSTALL_HARNESSES) {
      const state = request.states[harness];
      const current = latest.harnesses[harness];
      if (state === undefined) continue;
      if (current !== undefined && current.updatedAt > request.startedAt)
        continue;
      harnesses[harness] = state;
    }
    return { ...latest, harnesses, updatedAt: now };
  });
}
