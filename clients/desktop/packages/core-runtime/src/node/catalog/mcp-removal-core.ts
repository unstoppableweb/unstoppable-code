import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MCP_REMOVAL_GRANT,
  mcpRemovalSavesHeldDetails,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
  McpRemovalCandidatesResult,
  McpRemovalSavesHeldCause,
  McpRemovalSourceIdentity,
} from '@canopy/protocol/mcp-removal';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { CanopyOperationError } from '../../runtime/errors';
import type { PreferencesUpdater } from '../preferences/repository';
import {
  McpRemovalEvidenceError,
  McpRemovalPreparationError,
  sameMcpRemovalLeaf,
  type McpRemovalReceipt,
} from './mcp-removal-evidence';
import {
  McpRemovalRefusedError,
  type McpServerDiskRepository,
} from './mcp-server-repository';
import type { CoreMcpRemovalHost } from './mcp-removal-handlers';

const DEVICE_ID_RE = /^[a-f0-9-]{1,256}$/;
const MAX_CANDIDATES = 256;
const MAX_INSPECTIONS = 64;
const INSPECTION_TTL_MS = 10 * 60 * 1000;

export interface DaemonMcpRemovalPreferences {
  read(): Promise<{
    readonly authority: 'ok' | 'absent' | 'unreadable';
    readonly preferences: Pick<
      PreferencesData,
      'pendingInstalledItemUninstalls'
    >;
  }>;
  admitWrite(): void;
  update(updater: PreferencesUpdater<PreferencesData>): Promise<unknown>;
  readonly saves?: DaemonMcpRemovalSaves;
}

export interface DaemonMcpRemovalSaves {
  heldBy(): McpRemovalSavesHeldCause | undefined;
  readStored(): ReturnType<DaemonMcpRemovalPreferences['read']>;
  waitUntilOpen(signal?: AbortSignal): Promise<'settled' | 'stopping'>;
}

export async function readMcpRemovalPreferencesAuthority(document: {
  readonly hostStore: { read(): Promise<unknown> };
  readTyped(): ReturnType<DaemonMcpRemovalPreferences['read']>;
}): ReturnType<DaemonMcpRemovalPreferences['read']> {
  await document.hostStore.read().catch((): void => undefined);
  return document.readTyped();
}

type PendingUninstalls = NonNullable<
  PreferencesData['pendingInstalledItemUninstalls']
>;

function removalUnavailable(
  message: string,
  heldBy?: McpRemovalSavesHeldCause,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpServer.removalUnavailable',
    message,
    ...(heldBy && { details: mcpRemovalSavesHeldDetails(heldBy) }),
    retry: { kind: 'never' },
  });
}

async function authoritativePendingUninstalls(
  preferences: DaemonMcpRemovalPreferences,
): Promise<PendingUninstalls> {
  const read = await preferences.read().catch(() => undefined);
  if (read === undefined || read.authority === 'unreadable')
    throw removalUnavailable(
      "The app's settings can't be read right now, so this server can't be removed safely. Nothing was removed.",
      preferences.saves?.heldBy(),
    );
  return read.preferences.pendingInstalledItemUninstalls ?? [];
}

function assertFinishIntent(
  entries: PendingUninstalls,
  serverId: string,
  recoveryId: string | undefined,
): void {
  const matching = entries.filter(
    (intent) =>
      intent.target.kind === 'mcp-server' &&
      intent.target.serverId === serverId,
  );
  const pointer = matching.length === 1 ? matching[0].mcpRemoval : undefined;
  if (
    recoveryId === undefined ||
    pointer?.version !== 1 ||
    pointer.recoveryId !== recoveryId
  )
    throw removalUnavailable(
      "This server's saved uninstall doesn't match this removal, so it can't be finished. Nothing was removed.",
    );
}

function pointerWriteNeeded(
  entries: PendingUninstalls,
  serverId: string,
  recoveryId: string | undefined,
): boolean {
  const matching = entries.filter(
    (intent) =>
      intent.target.kind === 'mcp-server' &&
      intent.target.serverId === serverId,
  );
  if (matching.length === 0) return false;
  const pointer = matching.length === 1 ? matching[0].mcpRemoval : undefined;
  return !(
    recoveryId !== undefined &&
    pointer?.version === 1 &&
    pointer.recoveryId === recoveryId
  );
}

export interface DaemonMcpRemovalHostOptions {
  readonly repository: McpServerDiskRepository;
  readonly readPendingUninstallServerIds?: () => Promise<{
    readonly serverIds: ReadonlySet<string>;
    readonly incomplete: boolean;
  }>;
  readonly preferences?: () => DaemonMcpRemovalPreferences | undefined;
  readonly onCustody?: (serverId: string) => void;
  readonly clearCredentials?: (serverId: string) => Promise<void>;
  readonly now?: () => number;
}

interface InspectedRemoval {
  readonly serverId: string;
  readonly statePin: string;
  readonly expires: number;
}

function result(
  serverId: string,
  status: ForceMcpRemovalResult['status'],
  receipt?: McpRemovalReceipt,
  code?: ForceMcpRemovalResult['code'],
): ForceMcpRemovalResult {
  return {
    serverId,
    status,
    ...(receipt ? { recoveryId: receipt.recoveryId } : {}),
    custody: receipt?.custody ?? false,
    credentials: receipt?.credentials ?? false,
    index: receipt?.index ?? 'pending',
    ...(code ? { code } : {}),
  };
}

export function createDaemonMcpRemovalHost(
  options: DaemonMcpRemovalHostOptions,
): CoreMcpRemovalHost {
  const { repository } = options;
  const now = options.now ?? Date.now;
  const inspected = new Map<string, InspectedRemoval>();

  const remember = (token: string, entry: InspectedRemoval): void => {
    const at = now();
    for (const [key, value] of inspected)
      if (value.expires <= at) inspected.delete(key);
    if (inspected.size >= MAX_INSPECTIONS) {
      const first = inspected.keys().next();
      if (!first.done) inspected.delete(first.value);
    }
    inspected.set(token, entry);
  };

  const redeem = (token: string, serverId: string): InspectedRemoval | null => {
    const entry = inspected.get(token);
    inspected.delete(token);
    if (!entry || entry.serverId !== serverId || entry.expires <= now())
      return null;
    return entry;
  };

  const definitionNames = async (): Promise<string[]> => {
    try {
      return await readdir(join(repository.dataRoot, 'mcp-servers'));
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return [];
      throw error;
    }
  };

  const bindRecoveryPointer = async (
    serverId: string,
    recoveryId: string,
    source: McpRemovalSourceIdentity | null,
  ): Promise<void> => {
    const preferences = options.preferences?.();
    if (!preferences) return;
    if (
      !pointerWriteNeeded(
        await authoritativePendingUninstalls(preferences),
        serverId,
        recoveryId,
      )
    )
      return;
    preferences.admitWrite();
    await preferences.update((current) => {
      const entries = current.pendingInstalledItemUninstalls ?? [];
      const matching = entries.filter(
        (intent) =>
          intent.target.kind === 'mcp-server' &&
          intent.target.serverId === serverId,
      );
      if (matching.length === 0) return null;
      if (matching.length !== 1)
        throw new Error('Device MCP uninstall recovery is ambiguous.');
      const pending = matching[0];
      if (
        pending.mcpRemoval?.version === 1 &&
        pending.mcpRemoval.recoveryId === recoveryId
      )
        return null;
      if (
        pending.mcpRemoval?.version === 1 ||
        (pending.mcpRemoval?.version === 2 &&
          source !== null &&
          !sameMcpRemovalLeaf(pending.mcpRemoval.source, source))
      )
        throw new Error('Device MCP uninstall recovery identity changed.');
      const replacement = {
        ...pending,
        mcpRemoval: { version: 1 as const, recoveryId },
      };
      return {
        pendingInstalledItemUninstalls: entries.map((intent) =>
          intent === pending ? replacement : intent,
        ),
      };
    });
  };

  const assertPointerBindable = async (
    request: ForceMcpRemovalRequest,
  ): Promise<void> => {
    const { serverId, recoveryId } = request;
    const preferences = options.preferences?.();
    if (preferences) {
      const entries = await authoritativePendingUninstalls(preferences);
      if (request.finishUninstall)
        assertFinishIntent(entries, serverId, recoveryId);
      if (!pointerWriteNeeded(entries, serverId, recoveryId)) return;
      try {
        preferences.admitWrite();
      } catch {
        throw removalUnavailable(
          "The app's background service isn't saving settings yet, so this server's uninstall can't be finished. Nothing was removed.",
          preferences.saves?.heldBy() ?? 'starting',
        );
      }
      return;
    }
    const pending = await options
      .readPendingUninstallServerIds?.()
      .catch(() => undefined);
    if (
      request.finishUninstall ||
      !pending ||
      pending.incomplete ||
      pending.serverIds.has(serverId)
    )
      throw removalUnavailable(
        "This server's uninstall can't be finished by the app's background service yet. Nothing was removed.",
      );
  };

  const waitForSaves = async (
    request: ForceMcpRemovalRequest,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    const { serverId, recoveryId, finishUninstall } = request;
    const saves = options.preferences?.()?.saves;
    if (!saves?.heldBy()) return;
    const done = new AbortController();
    const opened = saves.waitUntilOpen(
      signal ? AbortSignal.any([signal, done.signal]) : done.signal,
    );
    const needsNoSave = saves.readStored().then(
      ({ authority, preferences }) =>
        authority !== 'unreadable' &&
        (finishUninstall === true ||
          !pointerWriteNeeded(
            preferences.pendingInstalledItemUninstalls ?? [],
            serverId,
            recoveryId,
          )),
      () => false,
    );
    try {
      const ended = await Promise.race([
        opened,
        needsNoSave.then((skip) => (skip ? ('settled' as const) : opened)),
      ]);
      if (signal?.aborted)
        throw new CanopyOperationError({
          kind: 'cancelled',
          message: 'The removal was cancelled. Nothing was removed.',
          retry: { kind: 'never' },
        });
      if (ended === 'stopping')
        throw removalUnavailable(
          "The app's background service is stopping. Nothing was removed.",
        );
    } finally {
      done.abort();
    }
  };

  return {
    async candidates(): Promise<McpRemovalCandidatesResult> {
      const ids = new Set<string>();
      let incomplete = false;
      try {
        for (const name of await definitionNames()) {
          const match = /^server-([a-f0-9-]{1,256})\.json$/.exec(name);
          if (match?.[1]) ids.add(match[1]);
        }
      } catch {
        incomplete = true;
      }
      try {
        for (const receipt of await repository.listRemovalReceipts())
          ids.add(receipt.serverId);
      } catch {
        incomplete = true;
      }

      const discoveredIds = [...ids].sort();
      const boundedIds = new Set(discoveredIds.slice(0, MAX_CANDIDATES));
      if (discoveredIds.length > MAX_CANDIDATES) incomplete = true;

      const pending = new Set<string>();
      if (options.readPendingUninstallServerIds) {
        try {
          const read = await options.readPendingUninstallServerIds();
          if (read.incomplete) incomplete = true;
          for (const serverId of read.serverIds) {
            if (DEVICE_ID_RE.test(serverId)) {
              pending.add(serverId);
              boundedIds.add(serverId);
            }
          }
        } catch {
          incomplete = true;
        }
      }
      const sorted = [...boundedIds].sort(
        (a, b) =>
          Number(pending.has(b)) - Number(pending.has(a)) || a.localeCompare(b),
      );
      return {
        candidates: sorted.slice(0, MAX_CANDIDATES).map((serverId) => ({
          serverId,
          pendingUninstall: pending.has(serverId),
        })),
        incomplete: incomplete || sorted.length > MAX_CANDIDATES,
      };
    },

    async inspect({ serverId }, caller) {
      if (!DEVICE_ID_RE.test(serverId))
        throw new Error('Invalid MCP device server ID.');
      const answer = await repository.inspectRemoval(serverId);
      if (
        answer.statePin !== undefined &&
        answer.scope === 'preserve-evidence' &&
        caller?.grants.includes(MCP_REMOVAL_GRANT) === true
      )
        remember(answer.inspectedState, {
          serverId,
          statePin: answer.statePin,
          expires: now() + INSPECTION_TTL_MS,
        });
      return answer;
    },

    async force(request, _caller, signal) {
      const { serverId } = request;
      await waitForSaves(request, signal);
      return repository.withServerMutation(serverId, async () => {
        let receipt: McpRemovalReceipt | undefined;
        let custodyAttempted = false;
        const entry =
          request.inspectedState === undefined
            ? undefined
            : redeem(request.inspectedState, serverId);
        try {
          await assertPointerBindable(request);
          if (request.inspectedState !== undefined) {
            if (!entry)
              return result(serverId, 'refused', undefined, 'state_changed');
            receipt = await repository.prepareForcedRemoval(
              serverId,
              request.inspectedState,
              entry.statePin,
            );
          }
          const id = receipt?.recoveryId ?? request.recoveryId;
          if (id === undefined)
            return result(serverId, 'refused', undefined, 'state_changed');
          receipt = await repository.validateRemovalCustody(serverId, id);
          await bindRecoveryPointer(serverId, id, receipt.source);
          custodyAttempted = true;
          receipt = await repository.takeRemovalCustody(serverId, id);
        } catch (error) {
          if (
            error instanceof CanopyOperationError &&
            !receipt &&
            !custodyAttempted
          )
            throw error;
          if (error instanceof McpRemovalPreparationError)
            return {
              ...result(serverId, 'unknown', receipt, 'custody_failed'),
              recoveryId: error.recoveryId,
            };
          const refused =
            error instanceof McpRemovalRefusedError ||
            error instanceof McpRemovalEvidenceError;
          const code =
            error instanceof McpRemovalRefusedError &&
            error.code === 'previous_removal_pending'
              ? 'previous_removal_pending'
              : refused
                ? 'state_changed'
                : 'custody_failed';
          return {
            ...result(
              serverId,
              refused && !receipt && !custodyAttempted ? 'refused' : 'unknown',
              receipt,
              code,
            ),
            ...(request.recoveryId ? { recoveryId: request.recoveryId } : {}),
          };
        }
        try {
          options.onCustody?.(serverId);
        } catch {}
        await options.clearCredentials?.(serverId).catch(() => undefined);
        return result(serverId, 'pending', receipt);
      });
    },

    confirmCredentials({ serverId, recoveryId }) {
      return repository.withServerMutation(serverId, async () => {
        let receipt: McpRemovalReceipt;
        try {
          if (options.clearCredentials) {
            await repository.assertRemovalCustodyHeld(serverId, recoveryId);
            await options.clearCredentials(serverId);
          }
          receipt = await repository.confirmRemovalCredentials(
            serverId,
            recoveryId,
          );
        } catch {
          return {
            ...result(serverId, 'unknown', undefined, 'credentials_failed'),
            recoveryId,
          };
        }
        try {
          receipt = await repository.reconcileRemovalIndex(
            serverId,
            recoveryId,
          );
        } catch {
          return result(serverId, 'unknown', receipt, 'index_failed');
        }
        if (receipt.index !== 'complete')
          return result(serverId, 'unresolved', receipt, 'index_unresolved');
        return result(serverId, 'complete', receipt);
      });
    },
  };
}

export async function sweepMcpRemovalCredentialOrphans(
  repository: Pick<McpServerDiskRepository, 'listRemovalReceipts'>,
  host: Pick<CoreMcpRemovalHost, 'confirmCredentials'>,
): Promise<boolean> {
  const confirm = host.confirmCredentials?.bind(host);
  if (!confirm) return false;
  let receipts: McpRemovalReceipt[];
  try {
    receipts = await repository.listRemovalReceipts();
  } catch {
    return false;
  }
  let settled = true;
  for (const receipt of receipts) {
    if (!receipt.custody || receipt.credentials) continue;
    try {
      const confirmed = await confirm(
        { serverId: receipt.serverId, recoveryId: receipt.recoveryId },
        SWEEP_CALLER,
      );
      if (confirmed.code === 'credentials_failed') settled = false;
    } catch {
      settled = false;
    }
  }
  return settled;
}

export interface DeferredMcpRemovalCredentialClear {
  clear(serverId: string): Promise<void>;
  replay(
    repository: Pick<McpServerDiskRepository, 'listRemovalReceipts'>,
    host: Pick<CoreMcpRemovalHost, 'confirmCredentials'>,
  ): Promise<boolean>;
}

export function createDeferredMcpRemovalCredentialClear(options: {
  readonly clear: (serverId: string) => Promise<void>;
  readonly isUnavailable: (error: unknown) => boolean;
  readonly warn: (serverId: string) => void;
}): DeferredMcpRemovalCredentialClear {
  const deferred = new Set<string>();
  const warned = new Set<string>();
  return {
    async clear(serverId) {
      try {
        await options.clear(serverId);
        deferred.delete(serverId);
        warned.delete(serverId);
      } catch (error) {
        if (!options.isUnavailable(error)) throw error;
        if (!warned.has(serverId)) options.warn(serverId);
        warned.add(serverId);
        deferred.add(serverId);
      }
    },
    async replay(repository, host) {
      const confirm = host.confirmCredentials?.bind(host);
      if (!confirm || deferred.size === 0) return deferred.size === 0;
      const pending = new Set(deferred);
      let receipts: McpRemovalReceipt[];
      try {
        receipts = await repository.listRemovalReceipts();
      } catch {
        return false;
      }
      for (const serverId of pending) deferred.delete(serverId);
      for (const receipt of receipts) {
        if (!receipt.custody || !pending.has(receipt.serverId)) continue;
        try {
          const confirmed = await confirm(
            { serverId: receipt.serverId, recoveryId: receipt.recoveryId },
            SWEEP_CALLER,
          );
          if (confirmed.code !== 'credentials_failed')
            pending.delete(receipt.serverId);
        } catch {}
      }
      return deferred.size === 0;
    },
  };
}

const SWEEP_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'mcp-removal-sweep',
  authorityId: 'core',
  interfaceKind: 'daemon',
  grants: [],
};
