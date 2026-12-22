import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
} from '@canopy/core-runtime';
import { isDeepStrictEqual } from 'node:util';
import {
  type CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS,
  type CORE_CATALOG_INSTALLED_ITEM_QUERIES,
  type CatalogInstalledItemSetStatusParams,
  type CatalogInstalledItemSetStatusResult,
  type InstalledItemStatusFacts,
  type InstalledItemStatusIntent,
  ORGANIZATION_LAYER_PEER_GRANT,
} from '@canopy/protocol/canopy-core';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  aggregateInstalledItemStatus,
  canonicalInstalledItemRef,
  installedItemKey,
  parseInstalledItemKey,
  type InstalledItemSnapshot,
  type InstalledItemSnapshotEntry,
} from '@canopy/protocol/installed-items';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  accountMcpConnectionForRef,
  organizationIdOfSkillSource,
} from './catalog-selection';
import { desktopSharedPluginSelectionsNormalizer as normalizePluginSelections } from './canopy-json-source';
import { fenceHolds } from './mcp-servers';

type Intent = Pick<
  PreferencesData,
  | 'disabledInstalledItems'
  | 'pendingInstalledItemUninstalls'
  | 'parkedCodexPlugins'
>;
export type InstalledItemPreferenceReader = () =>
  | Promise<{
      authority: 'ok' | 'absent' | 'unreadable';
      preferences: Intent;
    }>
  | undefined;

function requireDesktopPeer(grants: readonly string[]): void {
  if (!grants.includes(ORGANIZATION_LAYER_PEER_GRANT))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Installed item status requires the desktop peer.',
      retry: { kind: 'never' },
    });
}

export function installedItemStatusHandlers(
  read: InstalledItemPreferenceReader | undefined,
): CanopyDispatcherHandlerMap<typeof CORE_CATALOG_INSTALLED_ITEM_QUERIES> {
  return {
    'core.catalog.installedItems.listStatus': async (facts, context) => {
      requireDesktopPeer(context.caller.grants);
      const current = await read?.();
      if (!current || current.authority === 'unreadable')
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.catalog.installedItems.unavailable',
          message: 'Installed item preferences are unavailable.',
          retry: { kind: 'same_request' },
        });
      return listStatus(facts, current.preferences);
    },
  };
}

/** The document `installed-items:set-status` commits its intent to. */
export interface InstalledItemIntentDocument {
  readTyped(): Promise<{
    authority: 'ok' | 'absent' | 'unreadable';
    preferences: PreferencesData;
  }>;
  updateTyped(
    updater: (latest: PreferencesData) => Partial<PreferencesData> | null,
  ): Promise<unknown>;
}

const INTENT_FIELDS = [
  'disabledInstalledItems',
  'globalPluginSelections',
  'parkedCodexPlugins',
] as const;

/** Each field as the core compares it: absent is empty, selections normalized. */
function comparable(
  field: (typeof INTENT_FIELDS)[number],
  value: unknown,
): unknown {
  if (field === 'globalPluginSelections')
    return normalizePluginSelections(value);
  return value ?? [];
}

function currentIntent(
  preferences: PreferencesData,
): InstalledItemStatusIntent {
  return {
    disabledInstalledItems: preferences.disabledInstalledItems ?? [],
    globalPluginSelections: normalizePluginSelections(
      preferences.globalPluginSelections,
    ),
    parkedCodexPlugins: preferences.parkedCodexPlugins ?? [],
  };
}

function installedItemsUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.installedItems.unavailable',
    message,
    retry: { kind: 'never' },
  });
}

/**
 * `installed-items:set-status`'s intent commits (CAN-9911). The scope fence
 * main's admission names and the document's compare-and-set are decided in
 * one turn of this core's workspace context: a moved scope refuses before any
 * write, and fails closed when the context or the document is unavailable.
 */
export function installedItemSetStatusHandlers(options: {
  readonly preferences: () => InstalledItemIntentDocument | undefined;
  readonly workspaceContext:
    | Pick<DaemonWorkspaceContextStore, 'hold'>
    | undefined;
}): CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS
> {
  return {
    'core.catalog.installedItems.setStatus': async (params, context) => {
      requireDesktopPeer(context.caller.grants);
      const document = options.preferences();
      const store = options.workspaceContext;
      if (!document || !store)
        throw installedItemsUnavailable(
          'Installed item preferences are unavailable.',
        );
      return store.hold((current) => {
        if (!fenceHolds(current, params.scopeFence))
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.catalog.installedItems.scopeChanged',
            message:
              'The workspace context changed during the status operation.',
            retry: { kind: 'never' },
          });
        return commitIntent(document, params);
      });
    },
  };
}

async function commitIntent(
  document: InstalledItemIntentDocument,
  { expected, next }: CatalogInstalledItemSetStatusParams,
): Promise<CatalogInstalledItemSetStatusResult> {
  const read = await document.readTyped();
  if (read.authority === 'unreadable')
    throw installedItemsUnavailable(
      'Installed item preferences are unavailable.',
    );
  let conflict: InstalledItemStatusIntent | undefined;
  const update = document.updateTyped((latest) => {
    conflict = undefined;
    const patch: Partial<PreferencesData> = {};
    for (const field of INTENT_FIELDS) {
      if (!(field in next)) continue;
      if (
        !isDeepStrictEqual(
          comparable(field, latest[field]),
          comparable(field, expected[field]),
        )
      ) {
        conflict = currentIntent(latest);
        return null;
      }
    }
    if (next.disabledInstalledItems !== undefined)
      patch.disabledInstalledItems = next.disabledInstalledItems;
    if (next.globalPluginSelections !== undefined)
      patch.globalPluginSelections = normalizePluginSelections(
        next.globalPluginSelections,
      );
    if (next.parkedCodexPlugins !== undefined)
      patch.parkedCodexPlugins = next.parkedCodexPlugins;
    return patch;
  });
  // A refused or failed save is unconfirmed, so it is never replayed.
  await update.catch(() => {
    throw installedItemsUnavailable(
      'Installed item preferences could not be confirmed as saved.',
    );
  });
  return conflict === undefined
    ? { outcome: 'committed' }
    : { outcome: 'conflict', current: conflict };
}

// A list has no mutation fallback. Resolve identity and effective status
// against the daemon's authoritative intent, including interrupted writes.
function listStatus(
  {
    records,
    selections,
    marketplaces,
    deviceServerIds,
    context,
  }: InstalledItemStatusFacts,
  preferences: Intent,
): InstalledItemSnapshot {
  const disabled = new Set(
    (preferences.disabledInstalledItems ?? []).map((key) => {
      const ref = parseInstalledItemKey(key);
      return ref
        ? installedItemKey(canonicalInstalledItemRef(ref, marketplaces))
        : key;
    }),
  );
  for (const { refs } of preferences.pendingInstalledItemUninstalls ?? [])
    for (const ref of refs)
      if (ref.kind !== 'mcp-config' && ref.kind !== 'account-mcp')
        disabled.add(installedItemKey(ref));

  const selected = new Set<string>();
  for (const ref of selections.pluginRefs)
    selected.add(
      installedItemKey(
        canonicalInstalledItemRef({ kind: 'plugin', ...ref }, marketplaces),
      ),
    );
  for (const ref of selections.skillRefs)
    if (ref.owner?.organizationId === organizationIdOfSkillSource(ref.sourceId))
      selected.add(installedItemKey({ kind: 'skill', ...ref }));
  for (const collectionId of selections.collectionIds)
    selected.add(installedItemKey({ kind: 'collection', collectionId }));

  const servers = new Set(deviceServerIds);
  const accounts = records.flatMap(({ ref, account }) =>
    ref.kind === 'account-mcp' && account
      ? [{ ...account, id: ref.connectionId }]
      : [],
  );
  for (const ref of selections.mcpServerRefs) {
    if (ref.owner !== undefined) continue;
    if (servers.has(ref.serverId)) {
      selected.add(installedItemKey({ kind: 'mcp-config', ...ref }));
      continue;
    }
    const match = accountMcpConnectionForRef(ref, accounts, 'attended');
    if (
      match &&
      (match.status === 'CONNECTED' || match.status === 'REAUTH_REQUIRED')
    )
      selected.add(
        installedItemKey({ kind: 'account-mcp', connectionId: match.id }),
      );
  }
  const parked = new Map(
    (preferences.parkedCodexPlugins ?? []).map(({ key, state }) => [
      key,
      state,
    ]),
  );
  const configurations = new Map<string, InstalledItemSnapshotEntry[]>();
  const items: InstalledItemSnapshotEntry[] = records.map((record) => {
    const { ref, account } = record;
    const key = installedItemKey(ref);
    const intentDisabled = disabled.has(key);
    const recovery = parked.get(key);
    const status =
      intentDisabled || recovery || !record.enabled
        ? 'disabled'
        : selected.has(key)
          ? 'active'
          : 'available';
    const entry: InstalledItemSnapshotEntry = {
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
      ...(account
        ? {
            selectionRef: {
              serverId: account.serverKey,
              configId: account.configId,
            },
          }
        : {}),
      ...(record.listingName ? { listingName: record.listingName } : {}),
      ...(record.reason ? { reason: record.reason } : {}),
      ...(ref.kind !== 'mcp-config'
        ? {
            uninstallTarget: ref,
            removalScope: ref.kind === 'account-mcp' ? 'account' : 'item',
          }
        : {}),
      notices: [
        ...(intentDisabled && record.codexInstalled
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
        record.claudeInstalled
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
        ...(recovery && (!intentDisabled || recovery !== 'parked')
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
    if (ref.kind === 'mcp-config') {
      const group = configurations.get(ref.serverId) ?? [];
      group.push(entry);
      configurations.set(ref.serverId, group);
      servers.add(ref.serverId);
    }
    return entry;
  });
  for (const serverId of servers) {
    const configs = configurations.get(serverId) ?? [];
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
      configurations: configs.flatMap(({ target }) =>
        target.kind === 'mcp-config' ? [target] : [],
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
      (item) => JSON.stringify(item.target) === JSON.stringify(pending.target),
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
