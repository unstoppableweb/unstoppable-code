import { isDeepStrictEqual } from 'node:util';
import {
  aggregateInstalledItemStatus,
  INSTALLED_ITEM_COMPANION_NOT_REMOVED,
  installedItemKey,
  normalizeInstalledItemRef,
  parseInstalledItemKey,
  SetInstalledItemStatusRequestSchema,
  UninstallInstalledItemRequestSchema,
  type InstalledItemRef,
  type InstalledItemTarget,
  type InstalledItemSnapshot,
  type InstalledItemSnapshotEntry,
  type InstalledItemMutationResult,
  type SetInstalledItemStatusRequest,
  type UninstallInstalledItemRequest,
  type InstalledItemStatus,
} from '@canopy/protocol/installed-items';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import type { CatalogMcpServerDeleteProjectOwner } from '@canopy/protocol/canopy-core';
import {
  isSameWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type {
  ForceMcpRemovalResult,
  McpRemovalRecovery,
} from '@canopy/protocol/mcp-removal';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { disabledInstalledItemIntentKeys } from './disabled-installed-item-intents';
import type { CatalogMcpServerDeleteScopeFence } from '@canopy/protocol/canopy-core';
import type { McpRemovalLeafIdentity } from '../mcp-removal-evidence';

/**
 * A device server's ordinary removal, as the host that holds the server
 * lease takes it (main's `McpOrdinaryRemovalOptions`).
 */
export interface McpOrdinaryRemovalOptions {
  validateCurrent?(this: void): Promise<void>;
  recordRecovery?(this: void, source: McpRemovalLeafIdentity): Promise<void>;
  expectedSource?: McpRemovalLeafIdentity;
  deleteScope?(
    this: void,
  ): Pick<
    CatalogMcpServerDeleteScopeFence,
    'accountId' | 'revision' | 'context' | 'project'
  >;
}

type ForcedMcpRemovalRecovery = Extract<McpRemovalRecovery, { version: 1 }>;

type McpServerRef = NonNullable<
  ChatTabPluginSelections['mcpServerRefs']
>[number];

/**
 * The saved-selection rules a host's selections follow (CAN-9911 L5): main
 * and the core daemon pass the same desktop-shared functions, so the status
 * service itself stays a core-runtime module. `union` and `subtract` serve
 * status changes only.
 */
export interface InstalledItemSelectionRules {
  normalize(this: void, input: unknown): ChatTabPluginSelections;
  organizationIdOfSkillSource(this: void, sourceId: string): string | undefined;
  accountMcpConnectionForRef(
    this: void,
    ref: McpServerRef,
    connections: readonly AccountMcpConnection[],
    resolution: 'attended',
  ): AccountMcpConnection | undefined;
  union?(
    this: void,
    a: ChatTabPluginSelections,
    b: ChatTabPluginSelections,
  ): ChatTabPluginSelections;
  subtract?(
    this: void,
    a: ChatTabPluginSelections,
    b: ChatTabPluginSelections,
  ): ChatTabPluginSelections;
}

export type ParkedCodexPlugin = NonNullable<
  PreferencesData['parkedCodexPlugins']
>[number];
export interface InstalledItemRecord {
  ref: InstalledItemRef;
  /** Selection identity differs from connection identity for account MCP. */
  selectionRef?: { serverId: string; configId: string };
  /** The plugin's marketplace listing, when it is listed under another name. */
  listingName?: string;
  accountConnection?: AccountMcpConnection;
  enabled: boolean;
  removable: boolean;
  reason?: string;
  claudeIds?: string[];
  claudeEnabled?: boolean;
  codex?: Omit<ParkedCodexPlugin, 'state' | 'key'>;
  codexEnabled?: boolean;
}

type PluginRef = Extract<InstalledItemRef, { kind: 'plugin' }>;

/** Extra plugin refs on a plugin receipt are admitted record-only cleanups.
 * They never authorize provider removal or selection pruning. */
export interface RecordOnlyCompanionCleanup {
  readonly pending: readonly PluginRef[];
  readonly keep?: 'all' | readonly string[];
  saveKeep(this: void, keep: 'all' | string[]): Promise<void>;
  admit(this: void, copy: PluginRef): Promise<void>;
}

export interface InstalledItemStatusPort {
  readonly selectionRules: InstalledItemSelectionRules;
  hostScope?(this: void): WorkspaceContext | null;
  readPreferences(this: void): Promise<PreferencesData>;
  updatePreferences(
    this: void,
    update: (
      current: PreferencesData,
    ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
    observer?: undefined,
    options?: { route: 'internal'; conditional: true },
  ): Promise<PreferencesData>;
  list(
    this: void,
    pluginMutationTarget?: InstalledItemRef,
    context?: WorkspaceContext | null,
  ): Promise<InstalledItemRecord[]>;
  /**
   * True when `list` failed only because the device MCP inventory couldn't
   * be read (CAN-10371), not because an item's own state is unknown.
   */
  inventoryUnavailable?(this: void, error: unknown): boolean;
  scopeSelections(
    this: void,
    context: WorkspaceContext | null | undefined,
    preferences: PreferencesData,
  ): Promise<ChatTabPluginSelections>;
  deviceServerIds?(this: void): readonly string[];
  canonical(this: void, ref: InstalledItemRef): Promise<InstalledItemRef>;
  serialize<T>(this: void, operation: () => Promise<T>): Promise<T>;
  codexInstallConflict(this: void, pluginName: string): Error | null;
  setClaudeEnabled(
    this: void,
    id: string,
    enabled: boolean,
    validateCurrent?: () => Promise<void>,
  ): Promise<void>;
  parkCodex(
    this: void,
    pluginId: string,
    validateCurrent?: () => Promise<void>,
  ): Promise<void>;
  restoreCodex(
    this: void,
    record: ParkedCodexPlugin,
    validateCurrent?: () => Promise<void>,
  ): Promise<void>;
  setMcpEnabled(
    this: void,
    ref: InstalledItemRef,
    enabled: boolean,
    validateCurrent?: () => Promise<void>,
  ): Promise<void>;
  remove(
    this: void,
    record: InstalledItemRecord,
    context?: WorkspaceContext | null,
    validateCurrent?: () => Promise<void>,
  ): Promise<void>;
  /**
   * A rejection whose error carries `serverUnlinked: true` confirms the
   * server file was removed before a later step, such as the index write,
   * failed.
   */
  removeDeviceServer(
    this: void,
    serverId: string,
    options?: McpOrdinaryRemovalOptions & DeviceMcpRemovalCall,
  ): Promise<void>;
  /** Re-checks the server definition under its per-server mutation lease. */
  confirmDeviceServerAbsent?(this: void, serverId: string): Promise<boolean>;
  /** Cleans stale index state only while the server remains absent under lease. */
  reconcileAbsentDeviceServer?(
    this: void,
    serverId: string,
    validateCurrent?: () => Promise<void>,
    options?: DeviceMcpRemovalCall,
  ): Promise<boolean>;
  /** Receipt-bound device repair, never the combined device/account remover. */
  resumeDeviceRemoval?(
    this: void,
    serverId: string,
    recovery: ForcedMcpRemovalRecovery,
    validateCurrent?: () => Promise<void>,
  ): Promise<ForceMcpRemovalResult>;
  reconcileDeviceRemoval?<T>(
    this: void,
    serverId: string,
    recovery: ForcedMcpRemovalRecovery,
    reconcile: () => Promise<T>,
  ): Promise<T>;
  assertAbsent?(
    this: void,
    ref: InstalledItemRef,
    context?: WorkspaceContext | null,
  ): Promise<void>;
  /** Resolves the linked copies the item's uninstall removed and kept. */
  prune(
    this: void,
    refs: InstalledItemRef[],
    target: InstalledItemTarget,
    validateCurrent?: () => Promise<void>,
    context?: WorkspaceContext,
    /** The copies the confirmation listed; only these may go (CAN-9832). */
    companions?: UninstallInstalledItemRequest['companions'],
    recordOnly?: RecordOnlyCompanionCleanup,
  ): Promise<InstalledItemPruneReport>;
  /**
   * `refreshed`: the core daemon's uninstall already refreshed the installed
   * catalog in its Codex plugin request; only announce the change.
   */
  publish(
    this: void,
    target: InstalledItemTarget,
    options?: { readonly refreshed?: boolean },
  ): Promise<void>;
  /** Records a provider step's underlying error; never throws. */
  logError?(this: void, message: string, error: unknown): void;
  /**
   * Whether a `removeDeviceServer` rejection changed nothing (main's
   * `removalChangedNothing`): the receipt just saved for it then goes.
   */
  removalChangedNothing?(this: void, error: unknown): boolean;
}

/** The copies an item's Add linked, as its uninstall left them (CAN-9832). */
export interface InstalledItemPruneReport {
  readonly companionsRemoved: readonly InstalledItemTarget[];
  /** Still installed: each is reported, never as raw error text. */
  readonly companionsKept: readonly InstalledItemTarget[];
}

/** Fixed copy for a linked copy its item's uninstall left installed. */
const COMPANION_NOT_REMOVED_MESSAGE =
  'A copy this item added for another harness could not be removed. It stays installed on its own; uninstall it from its own page.';

/** How a device MCP removal was asked for. */
export interface DeviceMcpRemovalCall {
  /**
   * The scope `validateCurrent` checks: the background service re-checks it
   * when its delete commits (CAN-10242). Absent, it checks none.
   */
  readonly requestedScope?: WorkspaceContext | null;
  /** The admission's calling project owner, for that delete's fence. */
  readonly projectOwner?: CatalogMcpServerDeleteProjectOwner;
}

/** Request-specific authority that must still hold when a mutation commits. */
export interface InstalledItemMutationAdmission {
  /** `null` means the request was admitted while workspace scoping was off. */
  readonly requestedScope?: WorkspaceContext | null;
  /**
   * The calling project's saved owner that `validateCurrent` also checks (an
   * agent's call). A device MCP delete's fence carries it, so the background
   * service refuses if the project's manifest records another owner when
   * the delete commits (CAN-10242).
   */
  readonly projectOwner?: CatalogMcpServerDeleteProjectOwner;
  /**
   * Saves this request's preference intent through the core's fenced write
   * (CAN-9911: `installed-items:set-status`), in place of the port's writer.
   */
  readonly commitPreferences?: (
    this: void,
    update: (current: PreferencesData) => Promise<Partial<PreferencesData>>,
  ) => Promise<PreferencesData>;
  validateCurrent(this: void): Promise<void>;
}

function requestedScopeFor(
  context: WorkspaceContext | null | undefined,
  admission: InstalledItemMutationAdmission | undefined,
  hostScope: (() => WorkspaceContext | null) | undefined,
): WorkspaceContext | null | undefined {
  if (context !== undefined) return context;
  if (admission?.requestedScope === null) return null;
  if (admission?.requestedScope !== undefined) return admission.requestedScope;
  return hostScope?.() ?? undefined;
}

class ScopeChangedAfterWriteError extends Error {
  constructor() {
    super(
      'Workspace scope changed after a provider or preference write may have been saved. Refresh to reconcile the current state.',
    );
    this.name = 'ScopeChangedAfterWriteError';
  }
}

/** Nothing was saved or changed: Codex is still adding the plugin (CAN-7546). */
class OpenInstallRefusal extends Error {}

type ProviderName = 'Claude' | 'Codex';

/** A provider's error as one plain line: its first line, CLI marks dropped. */
function providerReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const line =
    raw
      .split('\n')
      .map((part) => part.replace(/^[\s✘✖×!-]+/u, '').trim())
      .find((part) => part !== '') ?? 'Unknown error.';
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

/** The shape of a device MCP server id; anything else is not device-owned. */
const DEVICE_SERVER_ID_PATTERN = /^[a-f0-9-]{1,256}$/;

/**
 * The server id for a log line, only when it is a valid device id. An
 * uninstall request carries an unvalidated string, and the persistent log
 * ships in feedback bundles, so arbitrary text must not reach it.
 */
function loggableDeviceServerId(serverId: string): string {
  return DEVICE_SERVER_ID_PATTERN.test(serverId)
    ? serverId
    : 'invalid device MCP server ID';
}

/**
 * An uninstall failure as allowlisted tokens only: the error's `name`, an
 * errno-style `code` and a workspace plugins refusal `reason`. Message and
 * stack are never included: a cleanup step that parses chat files can throw
 * with file contents in them, and the persistent log ships in feedback
 * bundles regardless of chat sharing.
 */
function uninstallFailureDiagnostic(error: unknown): string {
  // Structural, not `instanceof`: errors from another realm are still read.
  if (typeof error !== 'object' || error === null)
    return `thrown=${typeof error}`;
  const rawName = 'name' in error ? error.name : undefined;
  const name =
    typeof rawName === 'string' && /^[A-Za-z_$][\w$]{0,63}$/.test(rawName)
      ? rawName
      : 'unnamed';
  const parts = [`name=${name}`];
  const code = 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && /^E[A-Z0-9_]{1,39}$/.test(code))
    parts.push(`code=${code}`);
  const reason = 'reason' in error ? error.reason : undefined;
  if (
    name === 'WorkspacePluginsRefusedError' &&
    typeof reason === 'string' &&
    /^[a-z]+(?:-[a-z]+){0,4}$/.test(reason)
  )
    parts.push(`reason=${reason}`);
  return parts.join(' ');
}

/**
 * Whether a `removeDeviceServer` rejection confirms the server file is gone.
 * Structural, like the diagnostic above: only the typed field counts.
 */
function rejectedAfterServerUnlink(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'serverUnlinked' in error &&
    error.serverUnlinked === true
  );
}

/**
 * A classified background-service outage keeps the route's own reason
 * (CAN-10223, q-69); forced removal's route raises it before anything is
 * sent. Any other cause keeps generic text. Structural, like the diagnostic
 * above.
 */
function serviceOutageMessage(error: unknown): string | undefined {
  if (
    readErrorClassification(error)?.code !== 'external.service_unavailable' ||
    typeof error !== 'object' ||
    error === null ||
    !('payload' in error)
  )
    return undefined;
  const { payload } = error;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('kind' in payload) ||
    payload.kind !== 'unavailable' ||
    !('message' in payload) ||
    typeof payload.message !== 'string' ||
    payload.message.length === 0
  )
    return undefined;
  return payload.message;
}

function selectionFor(
  rules: InstalledItemSelectionRules,
  ref: InstalledItemRef,
  record?: InstalledItemRecord,
): ChatTabPluginSelections {
  const selections = rules.normalize(undefined);
  switch (ref.kind) {
    case 'plugin':
      selections.pluginRefs.push({
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
      });
      break;
    case 'skill': {
      const organizationId = rules.organizationIdOfSkillSource(ref.sourceId);
      selections.skillRefs.push({
        sourceId: ref.sourceId,
        skillName: ref.skillName,
        ...(organizationId
          ? {
              owner: { type: 'organization' as const, organizationId },
            }
          : {}),
      });
      break;
    }
    case 'collection':
      selections.collectionIds.push(ref.collectionId);
      break;
    case 'mcp-config':
      selections.mcpServerRefs = [
        { serverId: ref.serverId, configId: ref.configId },
      ];
      break;
    case 'account-mcp':
      selections.mcpServerRefs = record?.selectionRef
        ? [record.selectionRef]
        : [];
      break;
  }
  return selections;
}

function selectsAccountConnection(
  rules: InstalledItemSelectionRules,
  record: InstalledItemRecord,
  ref: NonNullable<ChatTabPluginSelections['mcpServerRefs']>[number],
  accounts: readonly AccountMcpConnection[],
): boolean {
  if (
    record.ref.kind !== 'account-mcp' ||
    record.accountConnection === undefined ||
    ref.owner !== undefined
  )
    return false;
  return (
    rules.accountMcpConnectionForRef(ref, accounts, 'attended')?.id ===
    record.ref.connectionId
  );
}

function accountConnections(
  records: readonly InstalledItemRecord[],
): AccountMcpConnection[] {
  return records.flatMap(({ accountConnection }) =>
    accountConnection ? [accountConnection] : [],
  );
}

function selected(
  rules: InstalledItemSelectionRules,
  ref: InstalledItemRef,
  selections: ChatTabPluginSelections,
  record: InstalledItemRecord,
  allowOwnedPluginRefs = true,
  accounts: readonly AccountMcpConnection[] = accountConnections([record]),
): boolean {
  const target = selectionFor(rules, ref, record);
  return (
    target.collectionIds.some((id) => selections.collectionIds.includes(id)) ||
    target.pluginRefs.some((candidate) =>
      selections.pluginRefs.some(
        (entry) =>
          (allowOwnedPluginRefs || entry.owner === undefined) &&
          installedItemKey({ kind: 'plugin', ...entry }) ===
            installedItemKey({ kind: 'plugin', ...candidate }),
      ),
    ) ||
    target.skillRefs.some((candidate) =>
      selections.skillRefs.some(
        (entry) =>
          entry.owner?.organizationId ===
            rules.organizationIdOfSkillSource(candidate.sourceId) &&
          entry.sourceId === candidate.sourceId &&
          entry.skillName === candidate.skillName,
      ),
    ) ||
    (target.mcpServerRefs ?? []).some((candidate) =>
      selections.mcpServerRefs?.some(
        (entry) =>
          entry.owner === undefined &&
          entry.serverId === candidate.serverId &&
          entry.configId === candidate.configId,
      ),
    ) ||
    (ref.kind === 'account-mcp' &&
      selections.mcpServerRefs?.some((entry) =>
        selectsAccountConnection(rules, record, entry, accounts),
      ) === true) ||
    (ref.kind === 'account-mcp' &&
      selections.mcpServerRefs?.some(
        (entry) =>
          entry.owner === undefined &&
          entry.serverId === `account:${ref.connectionId}` &&
          entry.configId === record.selectionRef?.configId,
      ) === true)
  );
}

function recordsForTarget(
  records: InstalledItemRecord[],
  target: InstalledItemTarget,
): InstalledItemRecord[] {
  return records.filter((record) =>
    target.kind === 'mcp-server'
      ? record.ref.kind === 'mcp-config' &&
        record.ref.serverId === target.serverId
      : installedItemKey(record.ref) === installedItemKey(target),
  );
}

/** An uninstall's serialized outcome, before the refreshed snapshot. */
export interface InstalledItemUninstallCommit {
  readonly removed: InstalledItemTarget[];
  readonly errors: InstalledItemMutationResult['errors'];
  readonly target: InstalledItemTarget;
  readonly fallback?: InstalledItemSnapshot | undefined;
  readonly requestedScope?: WorkspaceContext | null | undefined;
}

/** As the daemon answers it: committed, or refused while Codex adds it. */
export type InstalledItemUninstallOutcome =
  | ({ readonly kind: 'committed' } & InstalledItemUninstallCommit)
  | {
      readonly kind: 'refused';
      readonly target: InstalledItemTarget;
      readonly message: string;
    };

type PendingInstalledItemUninstall = NonNullable<
  PreferencesData['pendingInstalledItemUninstalls']
>[number];

function sameOptionalWorkspaceContext(
  left: WorkspaceContext | undefined,
  right: WorkspaceContext | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return isSameWorkspaceContext(left, right);
}

function sameUninstallTarget(
  entry: PendingInstalledItemUninstall,
  target: InstalledItemTarget,
): boolean {
  return JSON.stringify(entry.target) === JSON.stringify(target);
}

function receiptInScope(
  entry: PendingInstalledItemUninstall,
  target: InstalledItemTarget,
  context: WorkspaceContext | undefined,
): boolean {
  return (
    sameUninstallTarget(entry, target) &&
    sameOptionalWorkspaceContext(entry.context, context)
  );
}

function sameReceipt(
  left: PendingInstalledItemUninstall,
  right: PendingInstalledItemUninstall,
): boolean {
  return isDeepStrictEqual(left, right);
}

export function createInstalledItemStatusService(
  port: InstalledItemStatusPort,
): {
  /**
   * Reconciles the saved uninstall bound to `recoveryId` after the caller's
   * own force completed. It never resumes force: the receipt fence re-reads
   * the receipt and requires the definition still absent before pruning.
   */
  finishDeviceMcpRemoval(
    this: void,
    serverId: string,
    recoveryId: string,
    context?: WorkspaceContext,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemMutationResult>;
  listStatus(
    this: void,
    context?: WorkspaceContext | null,
  ): Promise<InstalledItemSnapshot>;
  setStatus(
    this: void,
    request: SetInstalledItemStatusRequest,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemMutationResult>;
  uninstall(
    this: void,
    request: UninstallInstalledItemRequest,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemMutationResult>;
  /**
   * The core daemon's uninstall (CAN-9911 L5): its serialized effects, prune
   * and receipts, without the refreshed snapshot main builds afterwards.
   */
  uninstallCommitted(
    this: void,
    request: UninstallInstalledItemRequest,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemUninstallOutcome>;
  /** `finishDeviceMcpRemoval`'s serialized part, on the daemon. */
  finishCommitted(
    this: void,
    serverId: string,
    recoveryId: string,
    context?: WorkspaceContext,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemUninstallOutcome>;
  /**
   * Main's result for a daemon outcome: announce, then list again, while
   * `admission` (what the daemon admitted, as main checks it) still holds.
   */
  settleUninstall(
    this: void,
    outcome: InstalledItemUninstallOutcome,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemMutationResult>;
} {
  const rules = port.selectionRules;
  const { normalize: normalizePluginSelections, accountMcpConnectionForRef } =
    rules;
  function snapshot(
    records: InstalledItemRecord[],
    preferences: PreferencesData,
    selections = normalizePluginSelections(preferences.globalPluginSelections),
    context?: WorkspaceContext | null,
  ): InstalledItemSnapshot {
    const disabled = disabledInstalledItemIntentKeys(preferences);
    const parked = new Map(
      (preferences.parkedCodexPlugins ?? []).map((entry) => [entry.key, entry]),
    );
    const deviceIds = port.deviceServerIds?.() ?? [];
    const accounts = records.flatMap(({ accountConnection }) =>
      accountConnection ? [accountConnection] : [],
    );
    const selectedAccounts = new Set(
      selections.mcpServerRefs?.flatMap((ref) => {
        if (ref.owner !== undefined || deviceIds.includes(ref.serverId))
          return [];
        const connection = accountMcpConnectionForRef(
          ref,
          accounts,
          'attended',
        );
        return connection ? [connection.id] : [];
      }),
    );
    const items: InstalledItemSnapshotEntry[] = records.map((record) => {
      const { ref, accountConnection } = record;
      const key = installedItemKey(ref);
      const intentDisabled = disabled.has(key);
      const recovery = parked.get(key);
      const isSelected =
        ref.kind === 'account-mcp' && accountConnection
          ? (accountConnection.status === 'CONNECTED' ||
              accountConnection.status === 'REAUTH_REQUIRED') &&
            selectedAccounts.has(ref.connectionId)
          : selected(rules, ref, selections, record);
      const status =
        intentDisabled || recovery || !record.enabled
          ? 'disabled'
          : isSelected
            ? 'active'
            : 'available';
      return {
        target: ref,
        status,
        removable: ref.kind !== 'mcp-config' && record.removable,
        ...(ref.kind === 'mcp-config'
          ? {
              reason:
                'Delete the device server to delete all its configurations.',
            }
          : {}),
        uninstallDescription:
          ref.kind === 'collection'
            ? 'Removes the collection and its saved selections. Members stay installed.'
            : ref.kind === 'account-mcp'
              ? 'Removes this account connection and its login across the account.'
              : ref.kind === 'plugin'
                ? 'Removes the provider installations, managed cache and saved selections. Claude persistent data is kept.'
                : ref.kind === 'skill'
                  ? 'Removes the local skill files and saved selections.'
                  : 'Delete the device server to delete every configuration and its sign-ins.',
        ...(record.selectionRef ? { selectionRef: record.selectionRef } : {}),
        ...(record.listingName ? { listingName: record.listingName } : {}),
        ...(record.reason ? { reason: record.reason } : {}),
        ...(ref.kind !== 'mcp-config'
          ? {
              uninstallTarget: ref,
              removalScope: ref.kind === 'account-mcp' ? 'account' : 'item',
            }
          : {}),
        notices: [
          ...(intentDisabled && record.codex
            ? [
                {
                  code: 'provider_pending',
                  provider: 'codex',
                  message:
                    'Disabled in application loading. Codex may still load this plugin until parking completes; retry the status change.',
                  retryable: true,
                } as const,
              ]
            : []),
          ...(intentDisabled &&
          (record.claudeEnabled ?? record.enabled) &&
          record.claudeIds?.length
            ? [
                {
                  code: 'provider_pending',
                  provider: 'claude',
                  message:
                    'Disabled in application loading. Claude may still load this plugin until the provider applies the change; retry the status change.',
                  retryable: true,
                } as const,
              ]
            : []),
          ...(recovery && (!intentDisabled || recovery.state !== 'parked')
            ? [
                {
                  code: 'provider_pending',
                  provider: 'codex',
                  message:
                    'Codex plugin transition is incomplete. Retry to finish the saved transition.',
                  retryable: true,
                } as const,
              ]
            : []),
          ...(status === 'disabled'
            ? [
                {
                  code: 'session_recreation_required',
                  message:
                    'New sessions and supported next-turn refreshes apply this state. Already-running provider tools may require session recreation.',
                  retryable: false,
                } as const,
              ]
            : []),
        ],
      };
    });
    const servers = new Set([
      ...deviceIds,
      ...records.flatMap((record) =>
        record.ref.kind === 'mcp-config' ? [record.ref.serverId] : [],
      ),
    ]);
    for (const serverId of Array.from(servers)) {
      const configs = items.filter(
        (item) =>
          item.target.kind === 'mcp-config' &&
          item.target.serverId === serverId,
      );
      items.push({
        target: { kind: 'mcp-server', serverId },
        status: aggregateInstalledItemStatus(
          configs.flatMap((item) => (item.status ? [item.status] : [])),
        ),
        removable: true,
        uninstallTarget: { kind: 'mcp-server', serverId },
        removalScope: 'device-server',
        uninstallDescription:
          'Deletes this device server, all its configurations and their sign-ins.',
        configurations: records.flatMap((record) =>
          record.ref.kind === 'mcp-config' && record.ref.serverId === serverId
            ? [record.ref]
            : [],
        ),
        notices: [],
      });
    }
    for (const pending of preferences.pendingInstalledItemUninstalls ?? []) {
      const notice = {
        code: 'partial_removal',
        message:
          'Uninstall is incomplete. Retry to reconcile remaining installations and saved references.',
        retryable: true,
      } as const;
      const existing = items.find(
        (item) =>
          JSON.stringify(item.target) === JSON.stringify(pending.target),
      );
      const visibleInScope =
        (context == null && pending.context === undefined) ||
        (context != null &&
          pending.context !== undefined &&
          isSameWorkspaceContext(pending.context, context)) ||
        (pending.context === undefined && existing !== undefined);
      if (!visibleInScope) continue;
      if (existing) existing.notices.push(notice);
      else
        items.push({
          target: pending.target,
          status: null,
          removable: true,
          uninstallTarget: pending.target,
          notices: [notice],
        });
    }
    return { items };
  }

  async function scopedSnapshot(
    records: InstalledItemRecord[],
    preferences: PreferencesData,
    context?: WorkspaceContext | null,
  ): Promise<InstalledItemSnapshot> {
    const selections = await canonicalSelections(
      await port.scopeSelections(context, preferences),
    );
    return snapshot(records, preferences, selections, context);
  }

  async function canonicalPreferences(
    current: PreferencesData,
  ): Promise<PreferencesData> {
    const disabled = await Promise.all(
      (current.disabledInstalledItems ?? []).map(async (key) => {
        const ref = parseInstalledItemKey(key);
        return ref ? installedItemKey(await port.canonical(ref)) : key;
      }),
    );
    return {
      ...current,
      disabledInstalledItems: Array.from(new Set(disabled)),
      globalPluginSelections: await canonicalSelections(
        normalizePluginSelections(current.globalPluginSelections),
      ),
    };
  }

  async function canonicalSelections(
    selections: ChatTabPluginSelections,
  ): Promise<ChatTabPluginSelections> {
    const pluginRefs = await Promise.all(
      selections.pluginRefs.map(async (ref) => {
        const canonical = await port.canonical({ kind: 'plugin', ...ref });
        return canonical.kind === 'plugin'
          ? {
              ...ref,
              marketplaceId: canonical.marketplaceId,
              pluginName: canonical.pluginName,
            }
          : ref;
      }),
    );
    return { ...selections, pluginRefs };
  }

  async function readCanonicalPreferences(): Promise<PreferencesData> {
    return canonicalPreferences(await port.readPreferences());
  }

  async function authorizedEffect<T>(
    admission: InstalledItemMutationAdmission | undefined,
    effect: () => Promise<T>,
  ): Promise<T> {
    await admission?.validateCurrent();
    const value = await effect();
    try {
      await admission?.validateCurrent();
    } catch {
      throw new ScopeChangedAfterWriteError();
    }
    return value;
  }

  function authorizedPreferencesUpdate(
    admission: InstalledItemMutationAdmission | undefined,
    update: (
      current: PreferencesData,
    ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
    conditional = false,
  ): Promise<PreferencesData> {
    const fenced = async (
      current: PreferencesData,
    ): Promise<Partial<PreferencesData>> => {
      const next = await update(current);
      // This callback's return is the persistence boundary. A request that
      // lost its account epoch or membership while preparing the update
      // must not hand bytes to the preferences writer.
      await admission?.validateCurrent();
      return next;
    };
    const commit = conditional ? undefined : admission?.commitPreferences;
    return authorizedEffect(admission, () =>
      commit
        ? commit(fenced)
        : port.updatePreferences(
            fenced,
            undefined,
            conditional ? { route: 'internal', conditional: true } : undefined,
          ),
    );
  }

  /**
   * The refusal while Codex is still adding the plugin. Ask before an operation
   * reads or saves anything: installs start only in its queue, so none can
   * begin later in it, but one can end and make its list stale.
   */
  function openInstallRefusal(target: InstalledItemTarget): Error | null {
    const conflict =
      target.kind === 'plugin' && port.codexInstallConflict(target.pluginName);
    return conflict ? new OpenInstallRefusal(conflict.message) : null;
  }

  function reportRefusal(
    target: InstalledItemTarget,
    error: unknown,
  ): InstalledItemMutationResult {
    if (!(error instanceof OpenInstallRefusal)) throw error;
    const { message } = error;
    return {
      success: false,
      removed: [],
      errors: [{ target, code: 'provider_pending', message, retryable: true }],
      // Not read again: a Codex that isn't answering would hold it up.
      snapshot: { items: [] },
    };
  }

  async function updateSelections(
    record: InstalledItemRecord,
    status: InstalledItemStatus,
    accounts: readonly AccountMcpConnection[],
    admission?: InstalledItemMutationAdmission,
  ): Promise<void> {
    const { union: unionPluginSelections, subtract: subtractPluginSelections } =
      rules;
    if (!unionPluginSelections || !subtractPluginSelections)
      throw new Error('This host changes no saved selections.');
    await authorizedPreferencesUpdate(admission, async (stored) => {
      const current = await canonicalPreferences(stored);
      const key = installedItemKey(record.ref);
      const generic =
        record.ref.kind !== 'mcp-config' && record.ref.kind !== 'account-mcp';
      const disabled = new Set(current.disabledInstalledItems ?? []);
      if (generic) {
        if (status === 'disabled') disabled.add(key);
        else disabled.delete(key);
      }
      let selections = normalizePluginSelections(
        current.globalPluginSelections,
      );
      if (record.ref.kind === 'account-mcp' && record.selectionRef) {
        selections = {
          ...selections,
          mcpServerRefs: (selections.mcpServerRefs ?? []).filter(
            (entry) =>
              !selectsAccountConnection(rules, record, entry, accounts),
          ),
        };
      }
      const target = selectionFor(rules, record.ref, record);
      return {
        disabledInstalledItems: Array.from(disabled),
        globalPluginSelections:
          status === 'active'
            ? unionPluginSelections(selections, target)
            : subtractPluginSelections(selections, target),
      };
    });
  }

  async function transition(
    record: InstalledItemRecord,
    status: InstalledItemStatus,
    accounts: readonly AccountMcpConnection[],
    admission?: InstalledItemMutationAdmission,
  ): Promise<void> {
    const ref = normalizeInstalledItemRef(record.ref);
    const key = installedItemKey(ref);
    if (ref.kind === 'mcp-config' || ref.kind === 'account-mcp') {
      // An authoritative MCP write must succeed before selection bookkeeping changes.
      await authorizedEffect(admission, () =>
        port.setMcpEnabled(
          ref,
          status !== 'disabled',
          admission?.validateCurrent,
        ),
      );
      await updateSelections(record, status, accounts, admission);
      return;
    }
    if (status === 'disabled')
      await updateSelections(record, status, accounts, admission);
    let preferences = await port.readPreferences();
    let recovery = preferences.parkedCodexPlugins?.find(
      (entry) => entry.key === key,
    );
    if (
      status !== 'disabled' &&
      record.codex &&
      record.codexEnabled === false &&
      !recovery
    ) {
      const saved: ParkedCodexPlugin = {
        ...record.codex,
        key,
        state: 'parking',
      };
      await authorizedPreferencesUpdate(admission, (current) => ({
        parkedCodexPlugins: [
          ...(current.parkedCodexPlugins ?? []).filter(
            (entry) => entry.key !== key,
          ),
          saved,
        ],
      }));
      await authorizedEffect(admission, () =>
        port.parkCodex(saved.pluginId, admission?.validateCurrent),
      );
      recovery = saved;
    }
    const failures: { provider: ProviderName; error: unknown }[] = [];
    for (const id of record.claudeIds ?? []) {
      try {
        await authorizedEffect(admission, () =>
          port.setClaudeEnabled(
            id,
            status !== 'disabled',
            admission?.validateCurrent,
          ),
        );
      } catch (error) {
        if (error instanceof ScopeChangedAfterWriteError) throw error;
        failures.push({ provider: 'Claude', error });
      }
    }
    try {
      if (status === 'disabled') {
        if (!recovery && record.codex) {
          const saved: ParkedCodexPlugin = {
            ...record.codex,
            key,
            state: 'parking',
          };
          preferences = await authorizedPreferencesUpdate(
            admission,
            (current) => ({
              parkedCodexPlugins: [
                ...(current.parkedCodexPlugins ?? []).filter(
                  (entry) => entry.key !== key,
                ),
                saved,
              ],
            }),
          );
          recovery = saved;
        }
        if (recovery) {
          const currentRecovery = recovery;
          // Retry even for an unchanged status. `list` reconciles an interrupted park.
          if (record.codex)
            await authorizedEffect(admission, () =>
              port.parkCodex(
                currentRecovery.pluginId,
                admission?.validateCurrent,
              ),
            );
          await authorizedPreferencesUpdate(admission, (current) => ({
            parkedCodexPlugins: (current.parkedCodexPlugins ?? []).map(
              (entry) =>
                entry.key === key ? { ...entry, state: 'parked' } : entry,
            ),
          }));
        }
      } else if (recovery) {
        const currentRecovery = recovery;
        await authorizedPreferencesUpdate(admission, (current) => ({
          parkedCodexPlugins: (current.parkedCodexPlugins ?? []).map((entry) =>
            entry.key === key ? { ...entry, state: 'restoring' } : entry,
          ),
        }));
        await authorizedEffect(admission, () =>
          port.restoreCodex(currentRecovery, admission?.validateCurrent),
        );
        await authorizedPreferencesUpdate(admission, (current) => ({
          parkedCodexPlugins: (current.parkedCodexPlugins ?? []).filter(
            (entry) => entry.key !== key,
          ),
        }));
      }
    } catch (error) {
      if (error instanceof ScopeChangedAfterWriteError) throw error;
      failures.push({ provider: 'Codex', error });
    }
    if (failures.length) {
      for (const failure of failures)
        port.logError?.(
          `[installed-items] ${failure.provider} step failed setting ${key} to ${status}`,
          failure.error,
        );
      // One plain reason per provider: "Couldn't turn it on for Codex: …".
      const verb = status === 'disabled' ? 'turn it off' : 'turn it on';
      const reasons = new Map<ProviderName, string>();
      for (const failure of failures)
        if (!reasons.has(failure.provider))
          reasons.set(failure.provider, providerReason(failure.error));
      throw new Error(
        Array.from(
          reasons,
          ([provider, reason]) => `Couldn't ${verb} for ${provider}: ${reason}`,
        ).join(' '),
      );
    }
    if (status !== 'disabled')
      await updateSelections(record, status, accounts, admission);
  }

  async function verifyPersistedIntent(
    requestedStatus: InstalledItemStatus,
    target: InstalledItemTarget,
    requestedContext: WorkspaceContext | null | undefined,
    errors: InstalledItemMutationResult['errors'],
    admission?: InstalledItemMutationAdmission,
  ): Promise<void> {
    if (errors.length) return;
    await admission?.validateCurrent();
    const records =
      requestedContext === undefined
        ? await port.list()
        : await port.list(undefined, requestedContext);
    const preferences = await readCanonicalPreferences();
    await admission?.validateCurrent();
    const persistedTargets = recordsForTarget(records, target);
    const global = normalizePluginSelections(
      preferences.globalPluginSelections,
    );
    const accounts = accountConnections(records);
    const disabled = disabledInstalledItemIntentKeys(preferences);
    const matches =
      persistedTargets.length > 0 &&
      persistedTargets.every((record) => {
        const key = installedItemKey(record.ref);
        const enabled =
          record.enabled &&
          !disabled.has(key) &&
          !preferences.parkedCodexPlugins?.some((entry) => entry.key === key);
        return requestedStatus === 'disabled'
          ? !enabled
          : enabled &&
              selected(rules, record.ref, global, record, false, accounts) ===
                (requestedStatus === 'active');
      });
    if (!matches)
      errors.push({
        target,
        code: 'provider_pending',
        message:
          'The requested status has not taken effect. Retry after the provider becomes available.',
        retryable: true,
      });
  }

  async function result(
    requestedStatus: InstalledItemStatus | undefined,
    removed: InstalledItemTarget[],
    errors: InstalledItemMutationResult['errors'],
    target: InstalledItemTarget,
    fallback?: InstalledItemSnapshot,
    requestedContext?: WorkspaceContext | null,
    admission?: InstalledItemMutationAdmission,
    /** Every write the change made was acknowledged by its authority. */
    writesConfirmed = false,
    refreshed = false,
  ): Promise<InstalledItemMutationResult> {
    try {
      await admission?.validateCurrent();
      await port.publish(target, refreshed ? { refreshed } : undefined);
    } catch {
      errors.push({
        target,
        code: 'refresh_failed',
        message:
          'The change was saved, but the catalog could not be refreshed. Retry to reconcile its state.',
        retryable: true,
      });
    }
    let current: InstalledItemSnapshot;
    try {
      await admission?.validateCurrent();
      const context = requestedScopeFor(
        requestedContext,
        admission,
        port.hostScope,
      );
      const records = await port.list(undefined, context);
      const preferences = await readCanonicalPreferences();
      current = await scopedSnapshot(records, preferences, context);
    } catch (error) {
      let authorityCurrent = true;
      try {
        await admission?.validateCurrent();
      } catch {
        authorityCurrent = false;
      }
      current = authorityCurrent
        ? {
            items: (fallback?.items ?? []).map((item) => ({
              ...item,
              status: null,
              notices: [
                ...item.notices,
                {
                  code: 'provider_unavailable',
                  message:
                    'Current installed-item state could not be read. Retry to reconcile the saved operation.',
                  retryable: true,
                },
              ],
            })),
          }
        : { items: [] };
      // A confirmed change stays a success when only the refreshed list
      // couldn't be read: its items carry the unavailable notice instead.
      const staleListOnly =
        writesConfirmed &&
        authorityCurrent &&
        port.inventoryUnavailable?.(error) === true;
      for (const item of staleListOnly ? [] : current.items)
        errors.push({
          target: item.target,
          code: 'state_unavailable',
          message: 'Current installed-item state is unavailable.',
          retryable: true,
        });
      if (!staleListOnly && !current.items.length)
        errors.push({
          target,
          code: 'state_unavailable',
          message: 'Current installed-item state is unavailable.',
          retryable: true,
        });
    }
    try {
      await admission?.validateCurrent();
    } catch {
      current = { items: [] };
      if (!errors.some((error) => error.code === 'state_unavailable'))
        errors.push({
          target,
          code: 'state_unavailable',
          message:
            'The change may have been saved, but the authorized workspace state is no longer available.',
          retryable: true,
        });
    }
    return {
      success: errors.length === 0,
      ...(requestedStatus ? { requestedStatus } : {}),
      removed,
      errors,
      snapshot: current,
    };
  }

  async function uninstallWithinSerial(
    request: UninstallInstalledItemRequest,
    expectedRecoveryId?: string,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemMutationResult> {
    const committed = await commitUninstall(
      request,
      expectedRecoveryId,
      admission,
    );
    return result(
      undefined,
      committed.removed,
      committed.errors,
      committed.target,
      committed.fallback,
      committed.requestedScope,
      admission,
    );
  }

  /** The serialized part of an uninstall: effects, prune and receipts. */
  async function commitUninstall(
    request: UninstallInstalledItemRequest,
    expectedRecoveryId?: string,
    admission?: InstalledItemMutationAdmission,
  ): Promise<InstalledItemUninstallCommit> {
    return port.serialize(async () => {
      await admission?.validateCurrent();
      const deviceTarget = request.target;
      const requestedScope = requestedScopeFor(
        request.context,
        admission,
        port.hostScope,
      );
      const receiptScope = requestedScope ?? undefined;
      // The scope `validateCurrent` checks, for the daemon delete's fence.
      const fenceScope = admission?.requestedScope;
      const removalCall: DeviceMcpRemovalCall = {
        ...(fenceScope !== undefined && { requestedScope: fenceScope }),
        ...(admission?.projectOwner && {
          projectOwner: admission.projectOwner,
        }),
      };
      const refusal = openInstallRefusal(deviceTarget);
      if (refusal) throw refusal;
      if (
        deviceTarget.kind === 'mcp-server' &&
        DEVICE_SERVER_ID_PATTERN.test(deviceTarget.serverId)
      ) {
        // Saved device intent is sufficient to resume. Catalog, plugin,
        // skills, collection and account reads are not removal authority.
        const candidates = (
          (await port.readPreferences()).pendingInstalledItemUninstalls ?? []
        ).filter((entry) => sameUninstallTarget(entry, deviceTarget));
        let saved: PendingInstalledItemUninstall | undefined;
        if (expectedRecoveryId !== undefined) {
          const matching = candidates.filter(
            (entry) =>
              entry.mcpRemoval?.version === 1 &&
              entry.mcpRemoval.recoveryId === expectedRecoveryId,
          );
          if (matching.length !== 1)
            throw new Error('Saved device MCP uninstall identity changed.');
          const matchingReceipt = matching[0];
          if (
            matchingReceipt.context !== undefined &&
            !sameOptionalWorkspaceContext(matchingReceipt.context, receiptScope)
          )
            throw new Error(
              'Saved device MCP uninstall belongs to another workspace scope.',
            );
          saved = matchingReceipt;
        } else {
          const matching = candidates.filter((entry) =>
            sameOptionalWorkspaceContext(entry.context, receiptScope),
          );
          if (matching.length === 1) saved = matching[0];
          else if (
            matching.length === 0 &&
            receiptScope !== undefined &&
            candidates.length === 1 &&
            candidates[0]?.context === undefined
          )
            saved = candidates[0];
          if (!saved && candidates.length > 0)
            return {
              removed: [],
              errors: [
                {
                  target: deviceTarget,
                  code: 'uninstall_incomplete',
                  message:
                    'Uninstall is incomplete. Retry from the workspace scope that started it.',
                  retryable: true,
                },
              ],
              target: deviceTarget,
              fallback: undefined,
              requestedScope,
            };
        }
        if (saved) {
          let recoveryReceipt: PendingInstalledItemUninstall = saved;
          const errors: InstalledItemMutationResult['errors'] = [];
          const removed: InstalledItemTarget[] = [];
          const migrateRecoveryReceiptScope = async (): Promise<void> => {
            if (
              recoveryReceipt.context !== undefined ||
              receiptScope === undefined
            )
              return;
            const previous = recoveryReceipt;
            const migrated = { ...previous, context: receiptScope };
            await authorizedPreferencesUpdate(admission, (current) => {
              const entries = current.pendingInstalledItemUninstalls ?? [];
              const matching = entries.filter((entry) =>
                sameReceipt(entry, previous),
              );
              if (matching.length !== 1)
                throw new Error('Device MCP uninstall recovery changed.');
              return {
                pendingInstalledItemUninstalls: [
                  ...entries.filter((entry) => !sameReceipt(entry, previous)),
                  migrated,
                ],
              };
            });
            recoveryReceipt = migrated;
          };
          // Receipt-bound retries confirm inside their fenced reconciliation.
          // A finishing call (`expectedRecoveryId`) reconciles the outcome its
          // own force already produced: it never forces, clears or confirms
          // again, and the fence below still requires a complete receipt.
          let serverRemoved = false;
          let legacyAbsenceConfirmed = false;
          try {
            if (
              !recoveryReceipt.refs.every(
                (ref) =>
                  ref.kind === 'mcp-config' &&
                  ref.serverId === deviceTarget.serverId,
              )
            )
              throw new Error('Invalid device MCP uninstall references.');
            if (recoveryReceipt.mcpRemoval?.version === 1) {
              if (expectedRecoveryId === undefined) {
                const recovery = recoveryReceipt.mcpRemoval;
                const outcome = await authorizedEffect(admission, () =>
                  port.resumeDeviceRemoval
                    ? port.resumeDeviceRemoval(
                        deviceTarget.serverId,
                        recovery,
                        admission?.validateCurrent,
                      )
                    : Promise.resolve(undefined),
                );
                if (
                  outcome?.status !== 'complete' ||
                  outcome.serverId !== deviceTarget.serverId ||
                  outcome.recoveryId !== recovery.recoveryId ||
                  !outcome.custody ||
                  !outcome.credentials ||
                  outcome.index !== 'complete'
                )
                  throw new Error('Device MCP removal is incomplete.');
              }
            } else if (recoveryReceipt.mcpRemoval?.version === 2) {
              const recovery = recoveryReceipt.mcpRemoval;
              await authorizedEffect(admission, () =>
                port.removeDeviceServer(deviceTarget.serverId, {
                  validateCurrent: admission?.validateCurrent,
                  expectedSource: recovery.source,
                  ...removalCall,
                }),
              );
              serverRemoved = true;
              await migrateRecoveryReceiptScope();
            } else {
              // Legacy receipts have no incarnation identity. They can only
              // reconcile a server already confirmed absent; ordinary deletion
              // could otherwise remove a same-ID replacement.
              serverRemoved =
                (await authorizedEffect(admission, () =>
                  port.reconcileAbsentDeviceServer
                    ? port.reconcileAbsentDeviceServer(
                        deviceTarget.serverId,
                        admission?.validateCurrent,
                        removalCall,
                      )
                    : port.confirmDeviceServerAbsent
                      ? port.confirmDeviceServerAbsent(deviceTarget.serverId)
                      : Promise.resolve(false),
                )) === true;
              if (!serverRemoved)
                throw new Error(
                  'Legacy device MCP removal cannot identify the current server.',
                );
              legacyAbsenceConfirmed = true;
              await migrateRecoveryReceiptScope();
            }
            const reconcile = async (): Promise<void> => {
              const pending = (
                (await port.readPreferences()).pendingInstalledItemUninstalls ??
                []
              ).filter((entry) =>
                receiptInScope(entry, deviceTarget, recoveryReceipt.context),
              );
              if (
                pending.length !== 1 ||
                !sameReceipt(pending[0], recoveryReceipt)
              )
                throw new Error('Device MCP uninstall recovery changed.');
              await authorizedEffect(admission, () =>
                port.prune(
                  recoveryReceipt.refs,
                  deviceTarget,
                  admission?.validateCurrent,
                  recoveryReceipt.context,
                ),
              );
              await authorizedPreferencesUpdate(admission, (current) => {
                const entries = current.pendingInstalledItemUninstalls ?? [];
                const matching = entries.filter((entry) =>
                  receiptInScope(entry, deviceTarget, recoveryReceipt.context),
                );
                if (
                  matching.length !== 1 ||
                  !sameReceipt(matching[0], recoveryReceipt)
                )
                  throw new Error('Device MCP uninstall recovery changed.');
                return {
                  pendingInstalledItemUninstalls: entries.filter(
                    (entry) => !matching.includes(entry),
                  ),
                };
              });
            };
            if (recoveryReceipt.mcpRemoval?.version === 1) {
              const reconcileDeviceRemoval = port.reconcileDeviceRemoval;
              if (!reconcileDeviceRemoval)
                throw new Error(
                  'Device MCP recovery reconciliation is unavailable.',
                );
              const recovery = recoveryReceipt.mcpRemoval;
              await authorizedEffect(admission, () =>
                reconcileDeviceRemoval(
                  deviceTarget.serverId,
                  recovery,
                  async () => {
                    // Runs only once the server is confirmed absent under its
                    // lease; a same-ID recreation rejects before this.
                    await admission?.validateCurrent();
                    await migrateRecoveryReceiptScope();
                    serverRemoved = true;
                    await reconcile();
                  },
                ),
              );
            } else await reconcile();
            removed.push(deviceTarget);
          } catch (error) {
            if (
              legacyAbsenceConfirmed ||
              recoveryReceipt.mcpRemoval?.version === 2
            ) {
              try {
                serverRemoved =
                  (await port.confirmDeviceServerAbsent?.(
                    deviceTarget.serverId,
                  )) === true;
              } catch {
                serverRemoved = false;
              }
            }
            // The result keeps generic text unless the service reported its
            // own outage; only an allowlisted summary of the cause is logged.
            port.logError?.(
              `[installed-items] Saved uninstall of device MCP server ${loggableDeviceServerId(deviceTarget.serverId)} is incomplete`,
              uninstallFailureDiagnostic(error),
            );
            errors.push({
              target: deviceTarget,
              code: 'uninstall_incomplete',
              message:
                serviceOutageMessage(error) ??
                'Uninstall is incomplete. Retry to reconcile remaining installations and saved references.',
              retryable: true,
              ...(serverRemoved ? { serverRemoved: true } : {}),
            });
          }
          // Refresh can fail independently; `removed` still records confirmed
          // completion and the result never re-creates a consumed intent.
          return {
            removed,
            errors,
            target: deviceTarget,
            fallback: undefined,
            requestedScope,
          };
        }
      }
      const inventory = await port.list(
        deviceTarget.kind === 'plugin' ? deviceTarget : undefined,
        requestedScope,
      );
      const fallback = snapshot(
        inventory,
        await readCanonicalPreferences(),
        undefined,
        requestedScope,
      );
      const target = UninstallInstalledItemRequestSchema.shape.target.parse(
        request.target.kind === 'mcp-server'
          ? request.target
          : await port.canonical(request.target),
      );
      await admission?.validateCurrent();
      const records = inventory.filter((record) =>
        target.kind === 'mcp-server'
          ? record.ref.kind === 'mcp-config' &&
            record.ref.serverId === target.serverId
          : installedItemKey(record.ref) === installedItemKey(target),
      );
      const errors: InstalledItemMutationResult['errors'] = [];
      const removed: InstalledItemTarget[] = [];
      // Held outside the try: a later step's failure still reports the copies.
      const pruned: { report?: InstalledItemPruneReport } = {};
      // A successful ordinary removal is re-confirmed if a later step fails.
      let serverRemoved = false;
      let ordinaryDeviceRemovalSucceeded = false;
      try {
        const refused = records.find((record) => !record.removable);
        if (refused)
          throw new Error(
            refused.reason ?? 'This installed item cannot be removed.',
          );
        const pending = (await port.readPreferences())
          .pendingInstalledItemUninstalls;
        const candidates = (pending ?? []).filter((entry) =>
          sameUninstallTarget(entry, target),
        );
        const matching = candidates.filter((entry) =>
          receiptInScope(entry, target, receiptScope),
        );
        if (matching.length > 1)
          throw new Error('Installed item uninstall recovery is ambiguous.');
        let saved = matching[0];
        if (!saved && receiptScope !== undefined) {
          const legacy = candidates.filter(
            (entry) => entry.context === undefined,
          );
          if (legacy.length === 1 && candidates.length === 1) {
            if (!records.length && target.kind !== 'mcp-server')
              await port.assertAbsent?.(target, requestedScope);
            if (!records.length && target.kind === 'mcp-server')
              throw new Error(
                'Legacy device MCP removal cannot identify the current server.',
              );
            const previous = legacy[0];
            const migrated = { ...previous, context: receiptScope };
            await authorizedPreferencesUpdate(admission, (current) => {
              const entries = current.pendingInstalledItemUninstalls ?? [];
              const currentLegacy = entries.filter((entry) =>
                sameReceipt(entry, previous),
              );
              if (currentLegacy.length !== 1)
                throw new Error('Installed item uninstall recovery changed.');
              return {
                pendingInstalledItemUninstalls: [
                  ...entries.filter((entry) => !sameReceipt(entry, previous)),
                  migrated,
                ],
              };
            });
            saved = migrated;
          }
        }
        if (!saved && candidates.length > 0)
          throw new Error(
            'Installed item uninstall belongs to another workspace scope.',
          );
        if (!records.length && target.kind !== 'mcp-server') {
          if (receiptScope !== undefined && saved === undefined)
            throw new Error(
              'Installed item was not found in the requested scope.',
            );
          await port.assertAbsent?.(target, requestedScope);
        }
        const refs = [
          ...(saved?.refs ??
            (target.kind === 'mcp-server'
              ? records.map((record) => record.ref)
              : [target])),
        ];
        // Custody recovery is device-only and must validate the receipt's
        // original incarnation. Never downgrade it to ordinary delete, which
        // could adopt a newly created server at the same ID.
        if (saved?.mcpRemoval)
          throw new Error(
            'Resume device MCP removal through its repair operation.',
          );
        for (const record of records)
          if (record.ref.kind === 'account-mcp' && record.selectionRef)
            refs.push({ kind: 'mcp-config', ...record.selectionRef });
        let receipt: PendingInstalledItemUninstall = {
          ...(saved?.harnessKeep !== undefined
            ? { harnessKeep: saved.harnessKeep }
            : {}),
          target,
          refs,
          ...(receiptScope ? { context: receiptScope } : {}),
        };
        let receiptPersisted = saved !== undefined;
        const saveReceipt = async (
          previous: PendingInstalledItemUninstall | undefined,
          next: PendingInstalledItemUninstall,
        ): Promise<void> => {
          // A companion admission or a retry must be compared at the
          // authority. An outbox patch would replay the whole list blindly.
          const conditional =
            target.kind === 'plugin' && previous !== undefined;
          const committed = await authorizedPreferencesUpdate(
            admission,
            (current) => {
              const entries = current.pendingInstalledItemUninstalls ?? [];
              const matching = entries.filter((entry) =>
                receiptInScope(entry, target, receiptScope),
              );
              if (
                (previous === undefined && matching.length > 0) ||
                (previous !== undefined &&
                  (matching.length !== 1 ||
                    !sameReceipt(matching[0], previous)))
              )
                throw new Error('Installed item uninstall recovery changed.');
              return {
                pendingInstalledItemUninstalls: [
                  ...entries.filter(
                    (entry) => !receiptInScope(entry, target, receiptScope),
                  ),
                  next,
                ],
              };
            },
            conditional,
          );
          if (
            conditional &&
            !committed.pendingInstalledItemUninstalls?.some((entry) =>
              sameReceipt(entry, next),
            )
          )
            throw new Error('Installed item uninstall recovery changed.');
          receipt = next;
          receiptPersisted = true;
        };
        if (target.kind !== 'mcp-server') await saveReceipt(saved, receipt);
        if (target.kind === 'mcp-server') {
          const reconcileAbsentDeviceServer = port.reconcileAbsentDeviceServer;
          const reconciledAbsent =
            records.length === 0 &&
            DEVICE_SERVER_ID_PATTERN.test(target.serverId) &&
            reconcileAbsentDeviceServer !== undefined
              ? await authorizedEffect(admission, () =>
                  reconcileAbsentDeviceServer(
                    target.serverId,
                    admission?.validateCurrent,
                    removalCall,
                  ),
                )
              : false;
          if (reconciledAbsent) {
            serverRemoved = true;
            ordinaryDeviceRemovalSucceeded = true;
          }
          if (!reconciledAbsent) {
            try {
              await authorizedEffect(admission, () =>
                port.removeDeviceServer(target.serverId, {
                  validateCurrent: admission?.validateCurrent,
                  ...removalCall,
                  recordRecovery: async (source) => {
                    const recovered: PendingInstalledItemUninstall = {
                      ...receipt,
                      mcpRemoval: { version: 2, source },
                    };
                    await authorizedPreferencesUpdate(admission, (current) => {
                      const entries =
                        current.pendingInstalledItemUninstalls ?? [];
                      const matching = entries.filter((entry) =>
                        receiptInScope(entry, target, receiptScope),
                      );
                      if (
                        (saved === undefined && matching.length > 0) ||
                        (saved !== undefined &&
                          (matching.length !== 1 ||
                            !sameReceipt(matching[0], saved)))
                      )
                        throw new Error(
                          'Installed item uninstall recovery changed.',
                        );
                      return {
                        pendingInstalledItemUninstalls: [
                          ...entries.filter(
                            (entry) =>
                              !receiptInScope(entry, target, receiptScope),
                          ),
                          recovered,
                        ],
                      };
                    });
                    receipt = recovered;
                    receiptPersisted = true;
                  },
                }),
              );
            } catch (error) {
              // Nothing changed (`removalChangedNothing`): the receipt just
              // saved goes, while the caller's authority still holds.
              if (
                port.removalChangedNothing?.(error) === true &&
                receiptPersisted
              )
                await authorizedPreferencesUpdate(admission, (current) => {
                  const entries = current.pendingInstalledItemUninstalls ?? [];
                  const matching = entries.filter((entry) =>
                    receiptInScope(entry, target, receiptScope),
                  );
                  if (
                    matching.length !== 1 ||
                    !sameReceipt(matching[0], receipt)
                  )
                    throw new Error(
                      'Installed item uninstall recovery changed.',
                    );
                  return {
                    pendingInstalledItemUninstalls: entries.filter(
                      (entry) => !sameReceipt(entry, receipt),
                    ),
                  };
                });
              serverRemoved = rejectedAfterServerUnlink(error);
              throw error;
            }
            ordinaryDeviceRemovalSucceeded = true;
          }
        } else {
          const removalRecords: InstalledItemRecord[] =
            records.length === 0 && saved && target.kind === 'skill'
              ? [
                  {
                    ref: target,
                    enabled: true,
                    removable: true,
                  },
                ]
              : records;
          for (const record of removalRecords)
            await authorizedEffect(admission, () =>
              port.remove(record, requestedScope, admission?.validateCurrent),
            );
        }
        // An absent target is an idempotent retry, including cleanup after a crash.
        // Kept before the post-write check, which can still throw.
        await authorizedEffect(admission, async () => {
          // Keep the admitted copy on the scoped parent receipt even if the
          // daemon deletes both its record and the link before it can reply.
          const recordOnly: RecordOnlyCompanionCleanup | undefined =
            target.kind === 'plugin'
              ? {
                  keep: receipt.harnessKeep,
                  saveKeep: (keep) =>
                    saveReceipt(receipt, { ...receipt, harnessKeep: keep }),
                  pending: refs.filter(
                    (ref): ref is PluginRef =>
                      ref.kind === 'plugin' &&
                      installedItemKey(ref) !== installedItemKey(target),
                  ),
                  admit: (copy) =>
                    saveReceipt(receipt, {
                      ...receipt,
                      refs: [...receipt.refs, copy],
                    }),
                }
              : undefined;
          pruned.report = await port.prune(
            target.kind === 'plugin' ? [target] : refs,
            target,
            admission?.validateCurrent,
            receiptScope,
            request.companions,
            recordOnly,
          );
        });
        if (receiptPersisted)
          await authorizedPreferencesUpdate(
            admission,
            (current) => {
              const entries = current.pendingInstalledItemUninstalls ?? [];
              const matching = entries.filter((entry) =>
                receiptInScope(entry, target, receiptScope),
              );
              if (matching.length !== 1 || !sameReceipt(matching[0], receipt))
                throw new Error('Installed item uninstall recovery changed.');
              return {
                pendingInstalledItemUninstalls: entries.filter(
                  (entry) => !receiptInScope(entry, target, receiptScope),
                ),
              };
            },
            target.kind === 'plugin' &&
              (receipt.harnessKeep !== undefined || receipt.refs.length > 1),
          );
        removed.push(target);
      } catch (error) {
        if (ordinaryDeviceRemovalSucceeded && target.kind === 'mcp-server') {
          try {
            serverRemoved =
              (await port.confirmDeviceServerAbsent?.(target.serverId)) ===
              true;
          } catch {
            serverRemoved = false;
          }
        }
        const refused = records.find((record) => !record.removable);
        // The result keeps generic text unless the service reported its own
        // outage. Only the target's kind, its device server id and an
        // allowlisted summary of the cause are logged.
        port.logError?.(
          `[installed-items] Uninstall of ${
            target.kind === 'mcp-server'
              ? `device MCP server ${loggableDeviceServerId(target.serverId)}`
              : `a ${target.kind}`
          } is incomplete`,
          uninstallFailureDiagnostic(error),
        );
        errors.push({
          target,
          code: refused ? 'not_removable' : 'uninstall_incomplete',
          message:
            refused?.reason ??
            serviceOutageMessage(error) ??
            'Uninstall is incomplete. Retry to reconcile remaining installations and saved references.',
          retryable: !refused,
          ...(serverRemoved ? { serverRemoved: true } : {}),
        });
      }
      removed.push(...(pruned.report?.companionsRemoved ?? []));
      for (const copy of pruned.report?.companionsKept ?? [])
        errors.push({
          target: copy,
          code: INSTALLED_ITEM_COMPANION_NOT_REMOVED,
          message: COMPANION_NOT_REMOVED_MESSAGE,
          retryable: false,
        });
      return { removed, errors, target, fallback, requestedScope };
    });
  }

  function refusedCommit(
    target: InstalledItemTarget,
    error: unknown,
  ): InstalledItemUninstallOutcome {
    if (!(error instanceof OpenInstallRefusal)) throw error;
    return { kind: 'refused', target, message: error.message };
  }

  return {
    async listStatus(context): Promise<InstalledItemSnapshot> {
      // Resolve the applied scope before reading either half of the snapshot.
      const scope = context === undefined ? port.hostScope?.() : context;
      return scopedSnapshot(
        await port.list(undefined, scope),
        await readCanonicalPreferences(),
        scope,
      );
    },
    async setStatus(raw, admission): Promise<InstalledItemMutationResult> {
      const request = SetInstalledItemStatusRequestSchema.parse(raw);
      const change = port.serialize(async () => {
        await admission?.validateCurrent();
        const requestedScope = requestedScopeFor(
          request.context,
          admission,
          port.hostScope,
        );
        const refusal = openInstallRefusal(request.target);
        if (refusal && request.status === 'disabled') throw refusal;
        const listing = port.list(
          request.target.kind === 'plugin' ? request.target : undefined,
          requestedScope,
        );
        const records = await listing.catch((error: unknown) => {
          throw refusal ?? error;
        });
        const fallback = snapshot(
          records,
          await readCanonicalPreferences(),
          undefined,
          requestedScope,
        );
        const target =
          request.target.kind === 'mcp-server'
            ? request.target
            : await port.canonical(request.target);
        await admission?.validateCurrent();
        const targets = recordsForTarget(records, target);
        const accounts = accountConnections(records);
        const errors: InstalledItemMutationResult['errors'] = [];
        if (!targets.length)
          errors.push({
            target,
            code: 'not_found',
            message: 'Installed item was not found.',
            retryable: false,
          });
        // Turning it on asks Codex only if Codex has it disabled or parked.
        const { parkedCodexPlugins } = await port.readPreferences();
        const asksCodex = targets.some(
          ({ codexEnabled, ref }) =>
            codexEnabled === false ||
            parkedCodexPlugins?.some(
              ({ key }) => key === installedItemKey(ref),
            ),
        );
        if (refusal && asksCodex) throw refusal;
        for (const record of targets) {
          try {
            await transition(record, request.status, accounts, admission);
          } catch (error) {
            errors.push({
              target: record.ref,
              code: 'transition_failed',
              message:
                error instanceof Error
                  ? error.message
                  : 'Status change failed.',
              retryable: true,
            });
          }
        }
        // An MCP change is confirmed by its config write and selection
        // update; listing it again only re-reads them (CAN-10371).
        const writesConfirmed =
          errors.length === 0 &&
          targets.every(
            ({ ref }) =>
              ref.kind === 'mcp-config' || ref.kind === 'account-mcp',
          );
        try {
          await verifyPersistedIntent(
            request.status,
            target,
            requestedScope,
            errors,
            admission,
          );
        } catch (error) {
          if (writesConfirmed && port.inventoryUnavailable?.(error) === true)
            return {
              errors,
              target,
              fallback,
              requestedScope,
              writesConfirmed,
            };
          errors.push({
            target,
            code: 'state_unavailable',
            message:
              'The change may have been saved, but its current provider state could not be verified.',
            retryable: true,
          });
        }
        return { errors, target, fallback, requestedScope, writesConfirmed };
      });
      const committed = await change.catch((error: unknown) =>
        reportRefusal(request.target, error),
      );
      if ('success' in committed) return committed;
      return result(
        request.status,
        [],
        committed.errors,
        committed.target,
        committed.fallback,
        committed.requestedScope,
        admission,
        committed.writesConfirmed,
      );
    },
    uninstall(raw, admission): Promise<InstalledItemMutationResult> {
      return uninstallWithinSerial(
        UninstallInstalledItemRequestSchema.parse(raw),
        undefined,
        admission,
      ).catch((error: unknown) => reportRefusal(raw.target, error));
    },
    finishDeviceMcpRemoval(
      serverId: string,
      recoveryId: string,
      context?: WorkspaceContext,
      admission?: InstalledItemMutationAdmission,
    ): Promise<InstalledItemMutationResult> {
      return uninstallWithinSerial(
        UninstallInstalledItemRequestSchema.parse({
          target: { kind: 'mcp-server', serverId },
          ...(context === undefined ? {} : { context }),
        }),
        recoveryId,
        admission,
      );
    },
    uninstallCommitted(raw, admission): Promise<InstalledItemUninstallOutcome> {
      return commitUninstall(
        UninstallInstalledItemRequestSchema.parse(raw),
        undefined,
        admission,
      ).then(
        (committed): InstalledItemUninstallOutcome => ({
          kind: 'committed',
          ...committed,
        }),
        (error: unknown) => refusedCommit(raw.target, error),
      );
    },
    async finishCommitted(
      serverId,
      recoveryId,
      context,
      admission,
    ): Promise<InstalledItemUninstallOutcome> {
      const committed = await commitUninstall(
        UninstallInstalledItemRequestSchema.parse({
          target: { kind: 'mcp-server', serverId },
          ...(context === undefined ? {} : { context }),
        }),
        recoveryId,
        admission,
      );
      return { kind: 'committed', ...committed };
    },
    settleUninstall(outcome, admission): Promise<InstalledItemMutationResult> {
      if (outcome.kind === 'refused')
        return Promise.resolve(
          reportRefusal(
            outcome.target,
            new OpenInstallRefusal(outcome.message),
          ),
        );
      return result(
        undefined,
        [...outcome.removed],
        [...outcome.errors],
        outcome.target,
        outcome.fallback,
        outcome.requestedScope,
        admission,
        false,
        true,
      );
    },
  };
}
