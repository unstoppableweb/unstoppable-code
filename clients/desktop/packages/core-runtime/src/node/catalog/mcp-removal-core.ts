import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MCP_REMOVAL_GRANT,
  mcpRemovalSavesHeldDetails,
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

/** The daemon's own preference document port, as its other modules use it. */
export interface DaemonMcpRemovalPreferences {
  /**
   * The stored document with its authority; reads never ask the write latch.
   * `unreadable` serves defaults or a last-good copy, which can't establish
   * whether this server has a pending uninstall.
   */
  read(): Promise<{
    readonly authority: 'ok' | 'absent' | 'unreadable';
    readonly preferences: Pick<
      PreferencesData,
      'pendingInstalledItemUninstalls'
    >;
  }>;
  /**
   * Throws the document's typed refusal unless it admits a client's save.
   * Once it admits one, it keeps admitting them.
   */
  admitWrite(): void;
  update(updater: PreferencesUpdater<PreferencesData>): Promise<unknown>;
  /** The document's hold on client saves. Absent: it never holds them. */
  readonly saves?: DaemonMcpRemovalSaves;
}

export interface DaemonMcpRemovalSaves {
  /** Why client saves are held now; undefined once they are open. */
  heldBy(): McpRemovalSavesHeldCause | undefined;
  /** As `read`, but it never restores a damaged document: it writes nothing. */
  readStored(): ReturnType<DaemonMcpRemovalPreferences['read']>;
  /**
   * Resolves when saves open or its bounded wait ends, and at once when
   * `signal` aborts or the daemon stops. `stopping` only for that last one.
   * It takes no lock and never rejects.
   */
  waitUntilOpen(signal?: AbortSignal): Promise<'settled' | 'stopping'>;
}

/**
 * The document's authoritative read for `DaemonMcpRemovalPreferences.read`.
 * A recovering read runs first, so a damaged primary that last-good can
 * restore answers `ok` rather than refusing; while saves are held nothing is
 * restored and it stays `unreadable`.
 */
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

/**
 * The stored pending uninstalls, only from the document's own state: a
 * fallback that drops a saved uninstall would skip its admission and pointer.
 */
async function authoritativePendingUninstalls(
  preferences: DaemonMcpRemovalPreferences,
): Promise<PendingUninstalls> {
  const read = await preferences.read().catch(() => undefined);
  if (read === undefined || read.authority === 'unreadable')
    throw removalUnavailable(
      "The app's settings can't be read right now, so this server can't be removed safely. Nothing was removed.",
      // Held saves also hold back the restore that could make them readable.
      preferences.saves?.heldBy(),
    );
  return read.preferences.pendingInstalledItemUninstalls ?? [];
}

/**
 * A finishing force resumes exactly one saved uninstall of this server,
 * already bound to this recovery (the daemon half of main's finish check;
 * main keeps the workspace-scope check and prunes the references).
 */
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

/** Whether binding `recoveryId` would change this server's pending uninstall. */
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
  /**
   * The one locked repository the `core.catalog.mcpServer` module writes
   * through (CAN-10225 requirement 1), with its removal evidence store.
   */
  readonly repository: McpServerDiskRepository;
  /** Reads pending MCP server uninstall IDs from the preferences file. */
  readonly readPendingUninstallServerIds?: () => Promise<{
    readonly serverIds: ReadonlySet<string>;
    readonly incomplete: boolean;
  }>;
  /**
   * The daemon's preference document, once composed. Without it, a forced
   * removal of a server with a pending uninstall refuses before any effect.
   */
  readonly preferences?: () => DaemonMcpRemovalPreferences | undefined;
  /** Runs after custody: the definition is no longer live. Never throws. */
  readonly onCustody?: (serverId: string) => void;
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

/**
 * Discovery, inspection and forced removal of device MCP servers on
 * core-daemon (CAN-9911 T15a, CAN-10223). Every disk step runs on the
 * shared locked repository. The daemon keeps each inspection's pin for one
 * forced removal by a caller holding the removal grant. Force takes custody
 * and stops: the credential owner clears the server's sign-ins, then the
 * confirm step records that and reconciles the index. Nothing here touches
 * OAuth tokens (they stay with Electron main until CAN-10239).
 */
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

  /** Single use: a token is consumed by its first force, whatever the outcome. */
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

  /**
   * Binds a pending uninstall of this server to the receipt before custody,
   * through the daemon's preference document (the non-finish rule of
   * Electron main's former `recordRecovery`). Main checks the finish
   * context before it sends a finishing force.
   */
  const bindRecoveryPointer = async (
    serverId: string,
    recoveryId: string,
    source: McpRemovalSourceIdentity | null,
  ): Promise<void> => {
    const preferences = options.preferences?.();
    // `assertPointerBindable` refused before preparation when this is unset.
    if (!preferences) return;
    // A save asks the latch before its updater runs: a force that changes no
    // pointer must not depend on preference saves being open.
    if (
      !pointerWriteNeeded(
        await authoritativePendingUninstalls(preferences),
        serverId,
        recoveryId,
      )
    )
      return;
    // A client's request, so client admission, as the Cursor and OpenCode
    // writers ask before saving through the same store.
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

  /**
   * Before anything is prepared: a finishing force must match its saved
   * uninstall, and without the preference document, while it can't be read,
   * or while it still holds saves, a pending uninstall's pointer can't be
   * bound, so its forced removal refuses. A force that changes no pointer
   * runs.
   */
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
      // Admitted now, so the bind after preparation is admitted too.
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

  /**
   * A daemon serves from 1 s after its start, even while it still takes
   * preferences over, so a removal that must save its pointer can arrive
   * before saves open (CAN-9911). It waits here, outside the server's lock and
   * before it spends its inspection; every check then runs on fresh state, and
   * `assertPointerBindable` still refuses if saves stayed held. A force that
   * saves nothing never waits.
   */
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
    // Raced, not awaited first: the read can queue behind the very save the
    // wait is for, which a cancel and the bound must both cut short.
    const needsNoSave = saves.readStored().then(
      ({ authority, preferences }) =>
        authority !== 'unreadable' &&
        // A finishing force's pointer is already bound, or it is refused.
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
      // Only a caller that may force keeps a pin; a read without the grant
      // cannot evict pending inspections.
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
        // Redeemed before any refusal, so a refused force spends its token too.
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
          // Refused before anything was prepared: the typed refusal passes
          // through the handler unchanged.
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
        } catch {
          // Health is a cache; custody already committed.
        }
        // The credential owner clears sign-ins next, then confirms.
        return result(serverId, 'pending', receipt);
      });
    },

    confirmCredentials({ serverId, recoveryId }) {
      return repository.withServerMutation(serverId, async () => {
        let receipt: McpRemovalReceipt;
        try {
          receipt = await repository.confirmRemovalCredentials(
            serverId,
            recoveryId,
          );
        } catch {
          // No stage is claimed: the receipt could not be confirmed.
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
