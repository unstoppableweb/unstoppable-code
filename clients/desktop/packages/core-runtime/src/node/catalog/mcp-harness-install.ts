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

// ---------------------------------------------------------------------------
// One Add for every harness, the record side (CAN-6815; on the core since
// CAN-3166 S14). The one writer of `mcp-servers/harness-installs.json`: it
// commits what an Add, Try again or sync staged, and keeps the removal marks
// each of them checks before it writes. Staging and the setup checks are the
// caller's; they need the harness session adapters and sign-in state, which
// stay in Electron main. Nothing here reads a server file or a credential.
// ---------------------------------------------------------------------------

export { McpHarnessInstallsNewerError };

/** The record writer refused: the server was removed while this ran. */
export class McpHarnessInstallRemovedError extends Error {
  constructor() {
    super('This server was removed.');
    this.name = 'McpHarnessInstallRemovedError';
  }
}

export type McpHarnessInstallStore =
  HarnessInstallRecordStore<McpServerHarnessInstalls>;

/**
 * The record file. Writes rewrite only the named server's record and keep
 * every other entry as found, including ones this version cannot read.
 */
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

// Removals this store has seen, per server: a generation that moves on
// every removal, and when the latest one happened. An Add, Try again or sync
// that started before one never writes its record after it (CAN-6817). The
// caller stages before it sends, so a commit checks both: the generation it
// read when it arrived, and whether a removal landed at or after the time the
// caller says it started. Scoped per store instance so separate roots never
// share removal marks.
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

/**
 * Removing a server removes its record (CAN-6817): commits still running
 * discard their results, and a removal the disk refuses is retried; until it
 * lands every read in this process leaves the record out. Resolves whether it
 * is off the disk.
 */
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

/** What a harness whose setup check never answered records. */
const MCP_HARNESS_PENDING_REASON = "Its setup check didn't finish in time.";

/**
 * Commits one Add the caller staged: drops harnesses a catch-up's record
 * already lists, writes nothing when none is left, and merges the rest into
 * the latest record in one store step, so a concurrent Try again or sync
 * keeps its own harnesses. A removal since the Add started discards it.
 */
const SENSITIVE_WIRE_REASON_PATTERN =
  /https?:\/\/|(?:^|[\s"'(=])(?:[A-Za-z]:[\\/]|\/[A-Za-z0-9._-]+(?:\/[^\s"']+)+)/;

/**
 * Projects a persisted or staged harness failure reason into a wire-safe string
 * free of configured commands, URLs, and host paths (including legacy v1 records).
 */
function sanitizeMcpHarnessInstallReason(reason: string): string {
  if (reason.includes('command "') && reason.includes('was not found')) {
    return 'Cursor could not find the configured command on this machine.';
  }
  if (SENSITIVE_WIRE_REASON_PATTERN.test(reason)) {
    return 'This harness did not accept this server.';
  }
  return reason;
}

/** Projects every harness failure reason in one record into a wire-safe string. */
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

/**
 * Commits one Add the caller staged: drops harnesses a catch-up's record
 * already lists, writes nothing when none is left, and merges the rest into
 * the latest record in one serialized store step, so a concurrent Try again,
 * sync, or drain always orders cleanly around the entire commit lifecycle.
 */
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
      // A harness whose setup check never answered is recorded as failed, not
      // dropped, so its row offers Try again once it is ready.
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
      // A new Add keeps only what changed after it started; catching up a
      // newly set-up harness only adds harnesses the latest record has no
      // state for, and never rewrites a recorded one.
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

/** Commits one Try again: only the retried harness changes, merged into the latest record. */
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

/**
 * Commits a sync after a save (CAN-6817): each recorded harness takes its
 * fresh state, except one changed while the sync ran. A server or
 * configuration that is gone keeps its record as it is.
 */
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
