import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  PLUGIN_HARNESS_INSTALLS_FILE,
  createItemHarnessInstallReader,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import {
  PROVIDER_CLI_TIMEOUT_MS,
  type ProviderLaunchPort,
} from '@canopy/core-runtime/node/catalog/provider-launch';
import type {
  DaemonWorkspaceContextHeld,
  DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  createInstalledItemStatusService,
  type InstalledItemMutationAdmission,
  type InstalledItemRecord,
  type InstalledItemStatusPort,
  type InstalledItemUninstallOutcome,
  type RecordOnlyCompanionCleanup,
} from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';
import {
  expandInstalledItemPruneRefs,
  pruneInstalledItemRefs,
} from '@canopy/core-runtime/node/catalog/installed-items/installed-item-ref-prune';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS,
  CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_STREAMS,
  InstalledItemHostAnswerSchemas,
  PLUGIN_MUTATION_HOLD_MS,
  type CatalogMcpServerDeleteProjectOwner,
  type CodexPluginCommand,
  type CodexPluginOutcome,
  type InstalledItemHostFence,
  type InstalledItemHostRequestBody,
  type InstalledItemUninstallAdmission,
  type InstalledItemUninstallCommitted,
  type InstalledItemUninstallInitiator,
  type PluginMutationRequest,
} from '@canopy/protocol/canopy-core';
import {
  canonicalInstalledItemRef,
  type InstalledItemRef,
  type InstalledItemTarget,
  type UninstallInstalledItemRequest,
} from '@canopy/protocol/installed-items';
import {
  UNINSTALL_REMOVES_COMPANIONS,
  companionKeysLinkedElsewhere,
  harnessInstallItemKey,
  type HarnessInstallItemRef,
  type ItemHarnessInstalls,
} from '@canopy/protocol/plugins';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';
import {
  accountMcpConnectionForRef,
  organizationIdOfSkillSource,
} from './catalog-selection';
import {
  createInstalledItemHostChannel,
  type InstalledItemHostCallbackRun,
  type InstalledItemHostChannel,
} from './installed-item-host-channel';

/*
 * CAN-9911 L5: `core.catalog.installedItems.uninstall` and
 * `.finishDeviceMcpRemoval` on the core daemon.
 *
 * The daemon owns the uninstall end to end: admission over its workspace
 * context (expected revision and account epoch, the host-derived scope), the
 * plugin mutation slot every plugin change holds, the recovery receipts in
 * its preferences document, prune, the companion cascade and the outcome. It
 * runs the same orchestration main ran (`createInstalledItemStatusService`),
 * with a port whose main-only effects are typed host requests. Each one runs
 * in main under main's own lease and authority, and any failure leaves the
 * item not removed with its receipt kept for a retry.
 *
 * The caller (a window, Remote Control, an agent or main) is recorded on the
 * daemon log line and on every host request the uninstall raises.
 */

type PluginRef = Extract<InstalledItemRef, { kind: 'plugin' }>;
type Marketplace = Parameters<typeof canonicalInstalledItemRef>[1][number] & {
  readonly providerStatus: {
    readonly claude: { readonly marketplaceName?: string };
    readonly codex: { readonly marketplaceName?: string };
  };
};

const SLOT_LEASE_ID = 'core-daemon:installed-items';
const PREFERENCES_UPDATE_ATTEMPTS = 5;

/** A Claude plugin id the bundled CLI takes, never an option. */
const CLAUDE_PLUGIN_ID = /^[A-Za-z0-9._@:+-][A-Za-z0-9._@:+/-]{0,511}$/;

function stateChanged(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.installedItems.unavailable',
    message,
    retry: { kind: 'after_refresh', resource: 'core.catalog.installedItems' },
    details: { reason: 'state_changed' },
  });
}

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.installedItems.unavailable',
    message,
    retry: { kind: 'same_request' },
  });
}

/** One FIFO with every plugin change; nested work in it runs inline. */
export interface DaemonPluginMutationSlot {
  run<T>(operation: () => Promise<T>): Promise<T>;
  /**
   * One Codex command on the queue's checked writer, bound to the ticket
   * this slot holds (I3). Refuses outside the slot or without a writer.
   */
  codex(command: CodexPluginCommand): Promise<CodexPluginOutcome>;
}

export function createDaemonPluginMutationSlot(queue: {
  request(
    leaseId: string,
    request: PluginMutationRequest,
    signal: AbortSignal,
  ): Promise<{ held: boolean }>;
  runCodex?(
    leaseId: string,
    ticket: string,
    command: CodexPluginCommand,
    signal: AbortSignal,
  ): Promise<CodexPluginOutcome>;
}): DaemonPluginMutationSlot {
  const held = new AsyncLocalStorage<
    { readonly ticket: string; readonly signal: AbortSignal } | undefined
  >();
  return {
    codex(command) {
      const slot = held.getStore();
      if (!slot || !queue.runCodex)
        return Promise.reject(
          unavailable('The Codex plugin writer is unavailable here.'),
        );
      return queue.runCodex(SLOT_LEASE_ID, slot.ticket, command, slot.signal);
    },
    async run(operation) {
      if (held.getStore() !== undefined) return operation();
      const ticket = randomUUID();
      const lifetime = new AbortController();
      const send = (
        action: 'acquire' | 'renew' | 'release',
      ): Promise<{ held: boolean }> =>
        queue.request(SLOT_LEASE_ID, { action, ticket }, lifetime.signal);
      if (!(await send('acquire')).held)
        throw unavailable('The plugin change queue did not admit this change.');
      const renew = setInterval(() => {
        void send('renew').catch(() => undefined);
      }, PLUGIN_MUTATION_HOLD_MS / 3);
      renew.unref?.();
      try {
        return await held.run({ ticket, signal: lifetime.signal }, operation);
      } finally {
        clearInterval(renew);
        await send('release').catch(() => undefined);
        lifetime.abort();
      }
    },
  };
}

export interface InstalledItemUninstallPreferences {
  readTyped(): Promise<{
    preferences: PreferencesData;
    authority: 'ok' | 'absent' | 'unreadable';
  }>;
  updateTyped(
    updater: (latest: PreferencesData) => Partial<PreferencesData> | null,
  ): Promise<{ previous: PreferencesData; next: PreferencesData }>;
}

export interface DaemonInstalledItemUninstallOptions {
  readonly dataRoot: string;
  readonly workspaceContext: () =>
    | Pick<DaemonWorkspaceContextStore, 'hold'>
    | undefined;
  readonly preferences: () => InstalledItemUninstallPreferences | undefined;
  readonly slot: DaemonPluginMutationSlot;
  readonly harnessRecords: () =>
    | Required<Pick<CoreCatalogPluginWriteHost, 'updateHarnessRecords'>>
    | undefined;
  /** The bundled Claude CLI (H); absent, a Claude facet can't be removed. */
  readonly claudeLauncher: () => ProviderLaunchPort | undefined;
  readonly readHarnessRecords?: () => Promise<
    Record<string, ItemHarnessInstalls>
  >;
  readonly channel?: InstalledItemHostChannel;
  readonly log?: (line: string) => void;
}

export interface DaemonInstalledItemUninstall {
  readonly module: RuntimeModule;
  readonly channel: InstalledItemHostChannel;
  close(): void;
}

/** The parent uninstall's authority, carried into each copy's uninstall. */
interface CompanionAdmission {
  readonly context?: WorkspaceContext;
  readonly validateCurrent?: () => Promise<void>;
  readonly recordOnly?: RecordOnlyCompanionCleanup;
  readonly fence?: InstalledItemHostFence;
  readonly projectOwner?: CatalogMcpServerDeleteProjectOwner;
}

/** What one uninstall was admitted under. */
interface Admitted {
  readonly admission?: InstalledItemMutationAdmission;
  readonly fence?: InstalledItemHostFence;
  /** The scope the request runs in: explicit or host-derived. */
  readonly context?: WorkspaceContext;
}

function heldScopeHolds(
  current: DaemonWorkspaceContextHeld,
  scope: WorkspaceContext | null,
): boolean {
  if (scope === null) return !current.organizationProjectsAvailable;
  return (
    current.organizationProjectsAvailable &&
    (scope.kind === 'personal' ||
      current.snapshot.organizations.some(
        (organization) => organization.id === scope.organizationId,
      ))
  );
}

/** Codex's checked uninstall of one plugin id, settled before it returns. */
function codexUninstaller(
  slot: DaemonPluginMutationSlot,
): (pluginId: string) => Promise<void> {
  return async (pluginId) => {
    const attemptId = randomUUID();
    const outcome = await slot.codex({
      kind: 'uninstall',
      pluginId,
      attemptId,
      sendBefore: Date.now() + PROVIDER_CLI_TIMEOUT_MS,
    });
    if (outcome.kind === 'answered') return;
    // A sent write the provider has not answered yet: wait for it to settle
    // before this uninstall can let the queue go (the completion barrier).
    if (outcome.kind === 'unknown' && outcome.pending)
      await slot.codex({ kind: 'settle', attemptId });
    throw new Error('Codex did not confirm the plugin removal.');
  };
}

async function claudeUninstall(
  launcher: ProviderLaunchPort,
  id: string,
): Promise<void> {
  if (!CLAUDE_PLUGIN_ID.test(id))
    throw new Error('The Claude plugin id is not one the CLI takes.');
  const child = await launcher.launch({
    provider: 'claude',
    args: ['plugin', 'uninstall', id, '--scope', 'user', '--keep-data'],
    timeoutMs: PROVIDER_CLI_TIMEOUT_MS,
  });
  child.stdin.end();
  const read = async (stream?: NodeJS.ReadableStream): Promise<string> => {
    let out = '';
    for await (const chunk of stream ?? []) out += String(chunk);
    return out;
  };
  const [out, err, exit] = await Promise.all([
    read(child.stdout),
    read(child.stderr),
    child.exited,
  ]);
  if (exit.code !== 0)
    throw new Error(
      (
        err.trim() ||
        out.trim() ||
        `Claude exited with ${exit.signal ?? `code ${exit.code}`}.`
      ).slice(0, 4096),
    );
}

export function createDaemonInstalledItemUninstall(
  options: DaemonInstalledItemUninstallOptions,
): DaemonInstalledItemUninstall {
  const channel = options.channel ?? createInstalledItemHostChannel();
  const log =
    options.log ??
    ((line: string): void => {
      process.stderr.write(`${line}\n`);
    });
  const readHarnessRecords =
    options.readHarnessRecords ??
    ((): Promise<Record<string, ItemHarnessInstalls>> =>
      createItemHarnessInstallReader(() =>
        join(options.dataRoot, PLUGIN_HARNESS_INSTALLS_FILE),
      ).read());
  // Items whose forget is running in this daemon: a copy that links its own
  // parent back (P→X→P) leaves it to the uninstall already removing it.
  const forgettingItems = new Set<string>();
  const codexUninstall = codexUninstaller(options.slot);

  function workspace(): Pick<DaemonWorkspaceContextStore, 'hold'> {
    const store = options.workspaceContext();
    if (!store)
      throw unavailable("The app's workspace context isn't available yet.");
    return store;
  }

  function preferences(): InstalledItemUninstallPreferences {
    const document = options.preferences();
    if (!document)
      throw unavailable("The app's preferences aren't loaded yet.");
    return document;
  }

  async function readPreferences(): Promise<PreferencesData> {
    const read = await preferences().readTyped();
    // A fallback can't decide a pending uninstall.
    if (read.authority === 'unreadable')
      throw unavailable('Installed item preferences are unavailable.');
    return read.preferences;
  }

  /**
   * The status service's async preference update on the document's sync
   * one: the change is prepared on a read and committed only while every
   * key it writes is still as read. A concurrent change retries it.
   */
  async function updatePreferences(
    update: (
      current: PreferencesData,
    ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
  ): Promise<PreferencesData> {
    const document = preferences();
    for (let attempt = 0; attempt < PREFERENCES_UPDATE_ATTEMPTS; attempt += 1) {
      const read = await readPreferences();
      // A JSON document: its copy is plain JSON in this realm.
      const patch = await update(
        JSON.parse(JSON.stringify(read)) as PreferencesData,
      );
      const keys = Object.keys(patch) as (keyof PreferencesData)[];
      let conflict = false;
      const { next } = await document.updateTyped((latest) => {
        conflict = keys.some(
          (key) => !isDeepStrictEqual(latest[key], read[key]),
        );
        return conflict || keys.length === 0 ? null : patch;
      });
      if (!conflict) return next;
    }
    throw new Error('Installed item preferences kept changing. Retry.');
  }

  /**
   * The daemon's own admission of one call (C1). Main checked the caller's
   * expected revision and account epoch on main's counters and keeps that
   * admission for its effects; here the daemon captures and holds its own
   * instance, account, epoch and (when strict) revision. The two are bound
   * by the account and the scope only, never by a counter value.
   */
  async function admit(input: {
    readonly admission: InstalledItemUninstallAdmission;
    readonly projectOwner?: CatalogMcpServerDeleteProjectOwner;
    readonly initiator: InstalledItemUninstallInitiator;
  }): Promise<Admitted> {
    const store = workspace();
    const { admission } = input;
    const scope = admission.scope;
    const admitted = await store.hold((current) => {
      if (current.accountId !== admission.accountId)
        throw stateChanged(
          'The signed-in account changed during the status operation.',
        );
      if (!heldScopeHolds(current, scope))
        throw stateChanged(
          scope === null
            ? 'Workspace scoping changed during the status operation.'
            : scope.kind === 'organization'
              ? 'Current organization membership could not be verified.'
              : 'Current workspace scope could not be verified.',
        );
      return Promise.resolve({
        instanceId: current.instanceId,
        accountId: current.accountId,
        accountEpoch: current.snapshot.accountEpoch,
        revision: admission.strictRevision
          ? current.snapshot.revision
          : undefined,
      });
    });
    const fence: InstalledItemHostFence = {
      admissionId: admission.admissionId,
      scope,
    };
    // The daemon's own context only: it never spends a caller's one-shot
    // admission (an agent's Stop) before the slot admits the call (I1).
    const ownContextHolds = async (): Promise<void> => {
      await store.hold((current) => {
        if (
          current.instanceId !== admitted.instanceId ||
          current.accountId !== admitted.accountId ||
          current.snapshot.accountEpoch !== admitted.accountEpoch
        )
          throw stateChanged(
            'The signed-in account changed during the status operation.',
          );
        if (
          admitted.revision !== undefined &&
          current.snapshot.revision !== admitted.revision
        )
          throw stateChanged(
            'The workspace context changed during the status operation.',
          );
        if (!heldScopeHolds(current, scope))
          throw stateChanged('Current workspace scope could not be verified.');
        return Promise.resolve();
      });
    };
    const validateCurrent = async (): Promise<void> => {
      await ownContextHolds();
      // R2: main re-runs the call's own admission (an agent's). The first
      // time is the slot-entry check, inside the slot, before any write.
      if (admission.recheck)
        await channel.request(input.initiator, {
          kind: 'admissionCheck',
          admissionId: admission.admissionId,
        });
    };
    await ownContextHolds();
    return {
      admission: {
        requestedScope: scope,
        ...(input.projectOwner && { projectOwner: input.projectOwner }),
        validateCurrent,
      },
      fence,
      ...(scope !== null && { context: scope }),
    };
  }

  /** The status service for one uninstall, its effects as host requests. */
  function serviceFor(call: {
    readonly initiator: InstalledItemUninstallInitiator;
    readonly fence?: InstalledItemHostFence;
    readonly projectOwner?: CatalogMcpServerDeleteProjectOwner;
    readonly requestTarget: InstalledItemTarget;
  }): ReturnType<typeof createInstalledItemStatusService> {
    const host = (
      body: InstalledItemHostRequestBody,
      callback?: InstalledItemHostCallbackRun,
    ): Promise<unknown> => channel.request(call.initiator, body, callback);
    let marketplaces: Marketplace[] = [];
    let deviceServerIds: string[] = [];
    let installConflict: Error | null = null;
    const fence = call.fence;

    const port: InstalledItemStatusPort = {
      // The selection rules main's selections follow, under the daemon's
      // desktop-shared exceptions (catalog-selection, canopy-json-source).
      selectionRules: {
        normalize: desktopSharedPluginSelectionsNormalizer,
        organizationIdOfSkillSource,
        accountMcpConnectionForRef,
      },
      readPreferences,
      updatePreferences: (update) => updatePreferences(update),
      async list(pluginTarget, context) {
        const value = await host({
          kind: 'inventoryRead',
          read: {
            mode: 'list',
            ...(pluginTarget !== undefined && { pluginTarget }),
            ...(context !== undefined && { scope: context }),
          },
        });
        const inventory =
          InstalledItemHostAnswerSchemas.inventoryList.parse(value);
        marketplaces = inventory.marketplaces;
        deviceServerIds = inventory.deviceServerIds;
        return inventory.records as InstalledItemRecord[];
      },
      scopeSelections: () =>
        Promise.reject(new Error('Main lists the refreshed snapshot.')),
      deviceServerIds: () => deviceServerIds,
      canonical: (ref) =>
        Promise.resolve(canonicalInstalledItemRef(ref, marketplaces)),
      serialize: (operation) =>
        options.slot.run(async () => {
          // Asked inside the slot: no install starts in it from here on.
          if (call.requestTarget.kind === 'plugin') {
            const answer = InstalledItemHostAnswerSchemas.installConflict.parse(
              await host({
                kind: 'inventoryRead',
                read: {
                  mode: 'installConflict',
                  pluginName: call.requestTarget.pluginName,
                },
              }),
            );
            installConflict =
              answer.message === null ? null : new Error(answer.message);
          }
          return operation();
        }),
      codexInstallConflict: () => installConflict,
      setClaudeEnabled: () => Promise.reject(new Error('Status only.')),
      parkCodex: () => Promise.reject(new Error('Status only.')),
      restoreCodex: () => Promise.reject(new Error('Status only.')),
      setMcpEnabled: () => Promise.reject(new Error('Status only.')),
      async remove(record, context) {
        const ref = record.ref;
        switch (ref.kind) {
          case 'plugin': {
            // H: each Claude facet through the daemon's bundled CLI.
            const launcher = options.claudeLauncher();
            const ids = record.claudeIds ?? [];
            const outcomes = await Promise.allSettled(
              ids.map((id) =>
                launcher
                  ? claudeUninstall(launcher, id)
                  : Promise.reject(
                      new Error('The Claude CLI is unavailable here.'),
                    ),
              ),
            );
            // I3: the Codex facet on the queue's checked writer, bound to
            // the ticket this uninstall holds. Attempt every owned facet;
            // keep the cache and references until every provider succeeds.
            const codex = record.codex
              ? await codexUninstall(record.codex.pluginId).then(
                  () => true,
                  () => false,
                )
              : true;
            if (
              !codex ||
              outcomes.some((outcome) => outcome.status === 'rejected')
            )
              throw new Error(
                'Some provider installations remain. Retry Uninstall to remove them.',
              );
            return;
          }
          case 'skill':
            await host({
              kind: 'skillRemove',
              ref,
              ...(context !== undefined && { scope: context }),
              ...(fence && { fence }),
            });
            return;
          case 'collection':
            await host({
              kind: 'collectionEffect',
              effect: {
                mode: 'remove',
                collectionId: ref.collectionId,
                ...(context !== undefined && { scope: context }),
              },
              ...(fence && { fence }),
            });
            return;
          case 'account-mcp':
            await host({
              kind: 'accountMcpRemove',
              connectionId: ref.connectionId,
              ...(fence && { fence }),
            });
            return;
          case 'mcp-config':
            throw new Error(
              'Uninstall the device server explicitly to remove all configurations.',
            );
        }
      },
      async removeDeviceServer(serverId, removal = {}) {
        const recordRecovery = removal.recordRecovery;
        await host(
          {
            kind: 'deviceMcpUninstall',
            serverId,
            ...(removal.expectedSource !== undefined && {
              expectedSource: removal.expectedSource,
            }),
            recordRecovery: recordRecovery !== undefined,
            ...(call.projectOwner && { projectOwner: call.projectOwner }),
            ...(fence && { fence }),
          },
          recordRecovery
            ? {
                kind: 'recordRecovery',
                run: (source): Promise<void> => recordRecovery(source),
              }
            : undefined,
        );
      },
      async confirmDeviceServerAbsent(serverId) {
        return InstalledItemHostAnswerSchemas.boolean.parse(
          await host({
            kind: 'deviceMcpRecovery',
            recovery: { mode: 'confirmAbsent', serverId },
          }),
        );
      },
      async reconcileAbsentDeviceServer(serverId) {
        return InstalledItemHostAnswerSchemas.boolean.parse(
          await host({
            kind: 'deviceMcpRecovery',
            recovery: {
              mode: 'reconcileAbsent',
              serverId,
              ...(call.projectOwner && { projectOwner: call.projectOwner }),
            },
            ...(fence && { fence }),
          }),
        );
      },
      async resumeDeviceRemoval(serverId, recovery) {
        return InstalledItemHostAnswerSchemas.forceResult.parse(
          await host({
            kind: 'deviceMcpRecovery',
            recovery: {
              mode: 'resume',
              serverId,
              recoveryId: recovery.recoveryId,
            },
            ...(fence && { fence }),
          }),
        );
      },
      async reconcileDeviceRemoval(serverId, recovery, reconcile) {
        let value: Awaited<ReturnType<typeof reconcile>> | undefined;
        let ran = false;
        await host(
          {
            kind: 'deviceMcpRecovery',
            recovery: {
              mode: 'reconcileForced',
              serverId,
              recoveryId: recovery.recoveryId,
            },
            ...(fence && { fence }),
          },
          {
            kind: 'reconcile',
            run: async () => {
              value = await reconcile();
              ran = true;
            },
          },
        );
        if (!ran)
          throw new Error('Device MCP recovery reconciliation did not run.');
        return value as Awaited<ReturnType<typeof reconcile>>;
      },
      async assertAbsent(ref, context) {
        if (ref.kind === 'skill')
          await host({
            kind: 'inventoryRead',
            read: {
              mode: 'assertSkillAbsent',
              ref,
              ...(context !== undefined && { scope: context }),
            },
          });
        if (ref.kind === 'collection')
          await host({
            kind: 'collectionEffect',
            effect: {
              mode: 'assertAbsent',
              collectionId: ref.collectionId,
              ...(context !== undefined && { scope: context }),
            },
            ...(fence && { fence }),
          });
      },
      async prune(
        refs,
        target,
        validateCurrent,
        context,
        companions,
        recordOnly,
      ) {
        const expandedRefs = expandInstalledItemPruneRefs(refs, marketplaces);
        if (target.kind === 'plugin') {
          // C: once every provider let go, the cache, the plugin's saved
          // selections and the installed catalog, as one request.
          await host({
            kind: 'codexPluginUninstall',
            target,
            pruneRefs: expandedRefs.filter(
              (ref): ref is PluginRef => ref.kind === 'plugin',
            ),
            ...(fence && { fence }),
          });
        }
        for (const ref of expandedRefs) {
          await updatePreferences(async (current) => {
            const next = structuredClone(current);
            pruneInstalledItemRefs(next, ref);
            await validateCurrent?.();
            // Keep curated seeding receipts: an explicit uninstall is not
            // first-run setup.
            return next;
          });
          if (target.kind !== 'plugin')
            await host({
              kind: 'selectionPrune',
              ref,
              strictWorkspaceDiscovery: target.kind === 'mcp-server',
              ...(fence && { fence }),
            });
          if (ref.kind !== 'collection')
            await host({
              kind: 'collectionEffect',
              effect: {
                mode: 'pruneMembers',
                ref,
                ...(context !== undefined && { scope: context }),
              },
              ...(fence && { fence }),
            });
        }
        // One Add for every harness (CAN-6816): an uninstalled plugin or
        // skill goes for every harness, its record with it, and the linked
        // copies the confirmation listed go in this slot (CAN-9832).
        const removed: InstalledItemTarget[] = [];
        const kept: InstalledItemTarget[] = [];
        for (const ref of refs)
          if (ref.kind === 'plugin' || ref.kind === 'skill') {
            await validateCurrent?.();
            const report = await forgetItemHarnessInstalls(
              ref,
              {
                ...(context !== undefined && { context }),
                ...(validateCurrent !== undefined && { validateCurrent }),
                ...(companions !== undefined && { companions }),
                ...(recordOnly !== undefined && { recordOnly }),
                ...(fence && { fence }),
                ...(call.projectOwner && { projectOwner: call.projectOwner }),
              },
              call.initiator,
            );
            removed.push(...report.removed);
            kept.push(...report.failed);
          }
        return { companionsRemoved: removed, companionsKept: kept };
      },
      publish: () => Promise.resolve(),
      logError: (message, error) => {
        log(`${message}: ${typeof error === 'string' ? error : 'failed'}`);
      },
      removalChangedNothing: (error) =>
        typeof error === 'object' &&
        error !== null &&
        'changedNothing' in error &&
        error.changedNothing === true,
    };

    return createInstalledItemStatusService(port);
  }

  /** The record write that ends an uninstall, confirmed or thrown. */
  async function settleForget(
    item: HarnessInstallItemRef,
    keep: readonly string[] | 'all',
    initiator: InstalledItemUninstallInitiator,
  ): Promise<void> {
    const records = options.harnessRecords();
    if (!records) throw unavailable('The install records are unavailable.');
    const result = await records.updateHarnessRecords({
      change: {
        kind: 'forget',
        item,
        keep: keep === 'all' ? 'all' : [...keep],
      },
    });
    if (result.removed !== true)
      throw new Error('The daemon could not remove an install record yet.');
    // Main's next Add for this item stamps after this forget.
    await channel.request(initiator, {
      kind: 'companionState',
      state: { mode: 'forgotten', item, repliedAt: Date.now() },
    });
  }

  /**
   * Main's `forgetItemHarnessInstalls`, run in this daemon's slot (design P).
   * Main answers only what its Add holds in memory (`companionState`); the
   * daemon reads and writes the records and runs each copy's uninstall here.
   * TODO(CAN-9832): main keeps its copy of this cascade for its Add.
   */
  async function forgetItemHarnessInstalls(
    item: HarnessInstallItemRef,
    admission: CompanionAdmission & {
      readonly companions?: readonly PluginRef[];
    },
    initiator: InstalledItemUninstallInitiator,
  ): Promise<{ removed: PluginRef[]; failed: PluginRef[] }> {
    const key = harnessInstallItemKey(item);
    const { snapshotId } = InstalledItemHostAnswerSchemas.begin.parse(
      await channel.request(initiator, {
        kind: 'companionState',
        state: { mode: 'begin', item: item as InstalledItemRef },
      }),
    );
    forgettingItems.add(key);
    try {
      const pending = [...(admission.recordOnly?.pending ?? [])];
      for (const copy of pending) {
        await admission.validateCurrent?.();
        await forgetItemHarnessInstalls(copy, {}, initiator);
      }
      const savedKeep = admission.recordOnly?.keep;
      if (savedKeep !== undefined) {
        await admission.validateCurrent?.();
        await settleForget(item, savedKeep, initiator);
        return { removed: pending, failed: [] };
      }
      const records = await readHarnessRecords().catch(
        (): undefined => undefined,
      );
      const cascades = UNINSTALL_REMOVES_COMPANIONS && item.kind === 'plugin';
      const confirmed = new Set(
        (cascades ? (admission.companions ?? []) : []).map(
          harnessInstallItemKey,
        ),
      );
      const links = (records?.[key]?.companions ?? []).filter((entry) =>
        confirmed.has(harnessInstallItemKey(entry.item)),
      );
      if (records === undefined) {
        log(
          '[installed-items] Could not read install records; linked copies stay installed.',
        );
        if (cascades) {
          await admission.recordOnly?.saveKeep('all');
          await settleForget(item, 'all', initiator);
          return {
            removed: pending,
            failed: [...(admission.companions ?? [])],
          };
        }
      }
      let report: { removed: PluginRef[]; failed: PluginRef[] } = {
        removed: [],
        failed: [],
      };
      if (links.length > 0)
        report = await removeItemCompanions(
          key,
          item,
          links.map((entry) => ({ ...entry.item })),
          snapshotId,
          admission,
          initiator,
        );
      const keep = report.failed.map(harnessInstallItemKey);
      if (links.length > 0) await admission.recordOnly?.saveKeep(keep);
      await settleForget(item, keep, initiator);
      return {
        removed: [...pending, ...report.removed],
        failed: report.failed,
      };
    } finally {
      forgettingItems.delete(key);
      await channel
        .request(initiator, {
          kind: 'companionState',
          state: { mode: 'end', snapshotId, item: item as InstalledItemRef },
        })
        .catch(() => undefined);
    }
  }

  /** Main's `removeItemCompanions`, one copy at a time in key order. */
  async function removeItemCompanions(
    parentKey: string,
    parent: InstalledItemRef,
    links: readonly PluginRef[],
    snapshotId: string,
    admission: CompanionAdmission,
    initiator: InstalledItemUninstallInitiator,
  ): Promise<{ removed: PluginRef[]; failed: PluginRef[] }> {
    const copies = new Map(
      links.map((copy) => [harnessInstallItemKey(copy), copy]),
    );
    const removed: PluginRef[] = [];
    const failed: PluginRef[] = [];
    for (const [key, copy] of [...copies].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (forgettingItems.has(key)) continue;
      const records = await readHarnessRecords().catch(
        (): undefined => undefined,
      );
      const installed = await channel
        .request(initiator, {
          kind: 'inventoryRead',
          read: { mode: 'pluginRefs' },
        })
        .then((value) => InstalledItemHostAnswerSchemas.pluginRefs.parse(value))
        .catch((): undefined => undefined);
      // Unreadable state keeps the copy and its link.
      if (records === undefined || installed === undefined) {
        failed.push(copy);
        continue;
      }
      const links = Object.entries(records).map(
        ([recordKey, record]): [string, string[]] => [
          recordKey,
          (record.companions ?? []).map((entry) =>
            harnessInstallItemKey(entry.item),
          ),
        ],
      );
      if (
        !(records[parentKey]?.companions ?? []).some(
          (entry) => harnessInstallItemKey(entry.item) === key,
        ) ||
        companionKeysLinkedElsewhere(parentKey, links).has(key)
      )
        continue;
      // Main's Add bookkeeping: claimed since, or an Add still adopting it.
      const { admit: admitted } = InstalledItemHostAnswerSchemas.admit.parse(
        await channel.request(initiator, {
          kind: 'companionState',
          state: { mode: 'admit', snapshotId, parent, copy },
        }),
      );
      if (!admitted) continue;
      if (!installed.some((ref) => harnessInstallItemKey(ref) === key)) {
        // Installed only through its own record: forgetting it is the
        // uninstall.
        if (Object.keys(records[key]?.harnesses ?? {}).length > 0) {
          try {
            await admission.validateCurrent?.();
          } catch {
            failed.push(copy);
            continue;
          }
          // From admission onward a refusal must keep the parent receipt.
          if (!admission.recordOnly)
            throw new Error('The install record forget was not confirmed.');
          await admission.recordOnly.admit(copy);
          await admission.validateCurrent?.();
          await forgetItemHarnessInstalls(copy, {}, initiator);
          removed.push(copy);
          continue;
        }
        removed.push(copy);
        continue;
      }
      try {
        // Inline in this slot, with the parent's scope and authority and
        // never its confirmed copies.
        const outcome = await serviceFor({
          initiator,
          requestTarget: copy,
          ...(admission.fence && { fence: admission.fence }),
          ...(admission.projectOwner && {
            projectOwner: admission.projectOwner,
          }),
        }).uninstallCommitted(
          {
            target: { ...copy },
            ...(admission.context !== undefined && {
              context: admission.context,
            }),
          },
          admission.validateCurrent
            ? {
                requestedScope: admission.context ?? null,
                validateCurrent: admission.validateCurrent,
              }
            : undefined,
        );
        (outcome.kind === 'committed' &&
        outcome.removed.some(
          (target) =>
            target.kind === 'plugin' && harnessInstallItemKey(target) === key,
        )
          ? removed
          : failed
        ).push(copy);
      } catch {
        failed.push(copy);
      }
    }
    if (failed.length > 0)
      log(
        `[installed-items] ${failed.length} linked copies of an uninstalled item stay installed.`,
      );
    return { removed, failed };
  }

  function wire(
    outcome: InstalledItemUninstallOutcome,
  ): InstalledItemUninstallCommitted {
    if (outcome.kind === 'refused') return outcome;
    return {
      kind: 'committed',
      removed: outcome.removed,
      errors: outcome.errors,
      target: outcome.target,
      ...(outcome.requestedScope !== undefined && {
        requestedScope: outcome.requestedScope,
      }),
      ...(outcome.fallback !== undefined && { fallback: outcome.fallback }),
    };
  }

  async function uninstall(params: {
    readonly request: UninstallInstalledItemRequest;
    readonly initiator: InstalledItemUninstallInitiator;
    readonly admission?: InstalledItemUninstallAdmission;
    readonly projectOwner?: CatalogMcpServerDeleteProjectOwner;
    readonly rollbackSnapshotId?: string;
  }): Promise<InstalledItemUninstallCommitted> {
    // Main checked the caller's expected revision and epoch on its own
    // counters (C1); the daemon's are another core's and never compared.
    const { target: requested, companions, context } = params.request;
    const operation = {
      target: requested,
      ...(companions !== undefined && { companions }),
      ...(context !== undefined && { context }),
    };
    log(
      `[installed-items] uninstall of a ${operation.target.kind} initiator=${params.initiator}`,
    );
    if (params.admission?.recheck === true && params.initiator !== 'agent')
      throw stateChanged('Only an agent uninstall re-runs an agent admission.');
    if (params.rollbackSnapshotId !== undefined) {
      // R3: an Add's rollback, re-admitted per copy inside the slot; it was
      // never admitted under a scope, as main's in-slot call wasn't.
      const target = operation.target;
      if (params.initiator !== 'main' || target.kind !== 'plugin')
        throw stateChanged('Only main rolls back an Add’s plugin copy.');
      const rollbackSnapshotId = params.rollbackSnapshotId;
      return options.slot.run(async () => {
        const { admit: admitted } = InstalledItemHostAnswerSchemas.admit.parse(
          await channel.request(params.initiator, {
            kind: 'companionState',
            state: {
              mode: 'rollbackAdmit',
              snapshotId: rollbackSnapshotId,
              copy: target,
            },
          }),
        );
        if (!admitted)
          return { kind: 'committed', removed: [], errors: [], target };
        const scope = await workspace().hold((current) =>
          Promise.resolve(
            current.organizationProjectsAvailable
              ? current.snapshot.context
              : undefined,
          ),
        );
        return wire(
          await serviceFor({
            initiator: params.initiator,
            requestTarget: target,
          }).uninstallCommitted({
            target,
            ...(scope !== undefined && { context: scope }),
          }),
        );
      });
    }
    if (params.admission === undefined)
      throw stateChanged('An uninstall needs main’s admission.');
    const admitted = await admit({
      admission: params.admission,
      ...(params.projectOwner && { projectOwner: params.projectOwner }),
      initiator: params.initiator,
    });
    const service = serviceFor({
      initiator: params.initiator,
      requestTarget: operation.target,
      ...(admitted.fence && { fence: admitted.fence }),
      ...(params.projectOwner && { projectOwner: params.projectOwner }),
    });
    return wire(
      await service.uninstallCommitted(
        {
          ...operation,
          ...(admitted.context !== undefined && {
            context: admitted.context,
          }),
        },
        admitted.admission,
      ),
    );
  }

  async function finish(params: {
    readonly serverId: string;
    readonly recoveryId: string;
    readonly context?: WorkspaceContext;
    readonly admission?: InstalledItemUninstallAdmission;
    readonly initiator: InstalledItemUninstallInitiator;
  }): Promise<InstalledItemUninstallCommitted> {
    log(
      `[installed-items] finish of a device MCP removal initiator=${params.initiator}`,
    );
    // I4: the repair's own admission, re-run by main at each check.
    const admitted: Admitted = params.admission
      ? await admit({
          admission: params.admission,
          initiator: params.initiator,
        })
      : {};
    const service = serviceFor({
      initiator: params.initiator,
      requestTarget: { kind: 'mcp-server', serverId: params.serverId },
      ...(admitted.fence && { fence: admitted.fence }),
    });
    return wire(
      await service.finishCommitted(
        params.serverId,
        params.recoveryId,
        params.context,
        admitted.admission,
      ),
    );
  }

  const module = defineRuntimeModule({
    name: 'core.catalog.installedItems.uninstall',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS,
      streams: CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_STREAMS,
    },
    handlers: {
      queries: {},
      instructions: {
        'core.catalog.installedItems.uninstall': (params) =>
          uninstall({
            request: params.request,
            initiator: params.initiator,
            ...(params.admission && { admission: params.admission }),
            ...(params.projectOwner && { projectOwner: params.projectOwner }),
            ...(params.rollbackSnapshotId !== undefined && {
              rollbackSnapshotId: params.rollbackSnapshotId,
            }),
          }),
        'core.catalog.installedItems.finishDeviceMcpRemoval': (params) =>
          finish({
            serverId: params.serverId,
            recoveryId: params.recoveryId,
            ...(params.context !== undefined && { context: params.context }),
            ...(params.admission && { admission: params.admission }),
            initiator: params.initiator,
          }),
        ...channel.handlers.instructions,
      },
      streams: channel.handlers.streams,
    },
  });

  return {
    module,
    channel,
    close: () => channel.close(),
  };
}
