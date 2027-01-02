import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import type {
  InstalledItemHostCallback,
  InstalledItemHostFailure,
  InstalledItemHostRecord,
  InstalledItemHostRequest,
  InstalledItemHostRequestBody,
  InstalledItemHostResponse,
} from '@canopy/protocol/canopy-core';
import { runInDaemonHeldPluginMutation } from '../plugins/plugin-mutation-queue';
import { installedItemDeleteScope } from './installed-item-admission';
import type { InstalledItemRecord } from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';

type Callback = (callback: InstalledItemHostCallback) => Promise<void>;

export function installedItemHostFailure(
  error: unknown,
  facts: {
    readonly changedNothing?: boolean;
    readonly serverUnlinked?: boolean;
  } = {},
): InstalledItemHostFailure {
  const object = typeof error === 'object' && error !== null ? error : {};
  const name = 'name' in object ? object.name : undefined;
  const code = 'code' in object ? object.code : undefined;
  const classification = readErrorClassification(error);
  const payload = 'payload' in object ? object.payload : undefined;
  const outage =
    typeof payload === 'object' &&
    payload !== null &&
    'kind' in payload &&
    ((classification?.code === 'external.service_unavailable' &&
      payload.kind === 'unavailable') ||
      (classification?.code === 'external.background_service_unavailable' &&
        payload.kind === 'capability_unavailable')) &&
    'message' in payload &&
    typeof payload.message === 'string' &&
    payload.message.length > 0
      ? payload.message.slice(0, 4096)
      : undefined;
  return {
    ...(typeof name === 'string' && /^[A-Za-z_$][\w$]{0,63}$/.test(name)
      ? { name }
      : {}),
    ...(typeof code === 'string' && /^E[A-Z0-9_]{1,39}$/.test(code)
      ? { code }
      : {}),
    message: (error instanceof Error ? error.message : 'Failed.').slice(
      0,
      4096,
    ),
    ...(facts.serverUnlinked && { serverUnlinked: true as const }),
    ...(facts.changedNothing && { changedNothing: true as const }),
    ...(outage !== undefined && { outage }),
  };
}

function hostRecord(record: InstalledItemRecord): InstalledItemHostRecord {
  const connection = record.accountConnection;
  const codex = record.codex;
  return {
    ref: record.ref,
    ...(record.selectionRef && { selectionRef: record.selectionRef }),
    ...(record.listingName !== undefined && {
      listingName: record.listingName,
    }),
    ...(connection && {
      accountConnection: {
        id: connection.id,
        serverKey: connection.serverKey,
        configId: connection.configId,
        displayName: connection.displayName,
        status: connection.status,
        routeId: connection.routeId,
        enabledTools: connection.enabledTools,
        kind: connection.kind,
        ...(connection.enabled !== undefined && {
          enabled: connection.enabled,
        }),
        ...(connection.isDefault !== undefined && {
          isDefault: connection.isDefault,
        }),
      },
    }),
    enabled: record.enabled,
    removable: record.removable,
    ...(record.reason !== undefined && { reason: record.reason }),
    ...(record.claudeIds && { claudeIds: record.claudeIds }),
    ...(record.claudeEnabled !== undefined && {
      claudeEnabled: record.claudeEnabled,
    }),
    ...(codex && {
      codex: {
        pluginId: codex.pluginId,
        ...(codex.sourceDigest !== undefined && {
          sourceDigest: codex.sourceDigest,
        }),
        ...(codex.marketplaceSourceDigest !== undefined && {
          marketplaceSourceDigest: codex.marketplaceSourceDigest,
        }),
        pluginName: codex.pluginName,
        ...(codex.marketplacePath !== undefined && {
          marketplacePath: codex.marketplacePath,
        }),
        ...(codex.remoteMarketplaceName !== undefined && {
          remoteMarketplaceName: codex.remoteMarketplaceName,
        }),
        ...(codex.version !== undefined && { version: codex.version }),
      },
    }),
    ...(record.codexEnabled !== undefined && {
      codexEnabled: record.codexEnabled,
    }),
  };
}

function validatorFor(
  fence: Extract<InstalledItemHostRequestBody, { fence?: unknown }>['fence'],
): (() => Promise<void>) | undefined {
  if (fence === undefined) return undefined;
  const { admissionId } = fence;
  return async (): Promise<void> => {
    const { runRegisteredAdmission } =
      await import('../lib/daemon-installed-item-uninstall-route');
    await runRegisteredAdmission(admissionId);
  };
}

async function answer(
  request: InstalledItemHostRequestBody,
  callback: Callback,
): Promise<unknown> {
  switch (request.kind) {
    case 'inventoryRead': {
      const read = request.read;
      switch (read.mode) {
        case 'list': {
          const { assertSavedChatsCanFollow } =
            await import('../plugins/saved-chat-selections');
          await assertSavedChatsCanFollow();
          const { readInstalledItemRecords } =
            await import('./installed-item-service');
          const inventory: {
            marketplaces: unknown[];
            deviceServerIds: string[];
          } = { marketplaces: [], deviceServerIds: [] };
          const records = await readInstalledItemRecords(
            read.pluginTarget,
            read.scope,
            undefined,
            'all',
            (marketplaces, ids) => {
              inventory.deviceServerIds = ids;
              inventory.marketplaces = marketplaces.map(
                ({ id, name, providerStatus }) => ({
                  id,
                  ...(name ? { name } : {}),
                  providerStatus: {
                    claude: {
                      ...(providerStatus.claude.marketplaceName && {
                        marketplaceName: providerStatus.claude.marketplaceName,
                      }),
                    },
                    codex: {
                      ...(providerStatus.codex.marketplaceName && {
                        marketplaceName: providerStatus.codex.marketplaceName,
                      }),
                    },
                  },
                }),
              );
            },
          );
          return { records: records.map(hostRecord), ...inventory };
        }
        case 'pluginRefs': {
          const { listInstalledPluginRefs } =
            await import('./installed-item-service');
          return listInstalledPluginRefs();
        }
        case 'installConflict': {
          const { codexPluginInstallConflict } =
            await import('../plugins/codex-marketplace-service');
          return {
            message:
              codexPluginInstallConflict(read.pluginName)?.message ?? null,
          };
        }
      }
      break;
    }
    case 'skillRemove': {
      const { removeSkillForContext } = await import('../skills/skill-service');
      const outcome = await removeSkillForContext(
        request.ref.sourceId,
        request.ref.skillName,
        request.scope ?? undefined,
        validatorFor(request.fence),
      );
      if (!outcome.success) throw new Error(outcome.error);
      return null;
    }
    case 'accountMcpRemove': {
      const { accountMcpConnectionsEditable } =
        await import('../canopy-cloud/mcp-connections');
      if (!(await accountMcpConnectionsEditable()))
        throw new Error('Account connection removal is unavailable.');
      const { removeAccountMcpConnectionOnMain } =
        await import('../mcp/account-mcp-main-route');
      const outcome = await removeAccountMcpConnectionOnMain(
        request.connectionId,
        validatorFor(request.fence),
      );
      if (!outcome.removed)
        throw new Error('The account connection could not be removed.');
      return null;
    }
    case 'codexPluginUninstall': {
      const validateCurrent = validatorFor(request.fence);
      const {
        removeInstalledPluginCache,
        pruneSelectionRefsForInstalledItem,
        refreshInstalledPluginCatalog,
      } = await import('../plugins/plugin-service');
      const { pruneInstalledItemSelections } =
        await import('../plugins/saved-chat-selections');
      await removeInstalledPluginCache(
        request.target.marketplaceId,
        request.target.pluginName,
        validateCurrent,
      );
      for (const ref of request.pruneRefs)
        await pruneInstalledItemSelections(ref, {
          ...(validateCurrent && { validateCurrent }),
          pruneOthers: () =>
            pruneSelectionRefsForInstalledItem(ref, {
              strictWorkspaceDiscovery: false,
              ...(validateCurrent && { validateCurrent }),
            }),
        });
      await refreshInstalledPluginCatalog(request.target.marketplaceId);
      return null;
    }
    case 'deviceMcpUninstall': {
      const { uninstallInstalledDeviceMcpServer } =
        await import('../ipc/mcp-servers');
      const validateCurrent = validatorFor(request.fence);
      const { fence, projectOwner } = request;
      await uninstallInstalledDeviceMcpServer(request.serverId, {
        ...(validateCurrent && { validateCurrent }),
        ...(request.expectedSource !== undefined && {
          expectedSource: request.expectedSource,
        }),
        ...(request.recordRecovery && {
          recordRecovery: (source): Promise<void> =>
            callback({ kind: 'recordRecovery', source }),
        }),
        ...(fence !== undefined && {
          deleteScope: (): ReturnType<typeof installedItemDeleteScope> =>
            installedItemDeleteScope(fence.scope, projectOwner),
        }),
      });
      return null;
    }
    case 'selectionPrune': {
      const { pruneSelectionRefsForInstalledItem } =
        await import('../plugins/plugin-service');
      const { pruneInstalledItemSelections } =
        await import('../plugins/saved-chat-selections');
      const validateCurrent = validatorFor(request.fence);
      await pruneInstalledItemSelections(request.ref, {
        ...(validateCurrent && { validateCurrent }),
        pruneOthers: () =>
          pruneSelectionRefsForInstalledItem(request.ref, {
            strictWorkspaceDiscovery: request.strictWorkspaceDiscovery,
            ...(validateCurrent && { validateCurrent }),
          }),
      });
      return null;
    }
    case 'deviceMcpRecovery': {
      const removal = await import('../ipc/mcp-servers');
      const validateCurrent = validatorFor(request.fence);
      const recovery = request.recovery;
      switch (recovery.mode) {
        case 'resume':
          return removal.resumeInstalledDeviceMcpServerRemoval(
            recovery.serverId,
            recovery.recoveryId,
            validateCurrent,
          );
        case 'reconcileForced':
          await removal.reconcileForcedDeviceMcpRemoval(
            recovery.serverId,
            recovery.recoveryId,
            () => callback({ kind: 'reconcile' }),
          );
          return null;
        case 'reconcileAbsent': {
          const fence = request.fence;
          return removal.reconcileInstalledDeviceMcpServerAbsent(
            recovery.serverId,
            validateCurrent,
            {
              ...(fence !== undefined && {
                deleteScope: () =>
                  installedItemDeleteScope(fence.scope, recovery.projectOwner),
              }),
            },
          );
        }
        case 'confirmAbsent':
          return removal.confirmInstalledDeviceMcpServerAbsent(
            recovery.serverId,
          );
      }
      break;
    }
    case 'companionState': {
      const harness = await import('../plugins/harness-install-runtime');
      const state = request.state;
      switch (state.mode) {
        case 'begin':
          if (state.item.kind !== 'plugin' && state.item.kind !== 'skill')
            throw new Error('Only plugins and skills have install records.');
          return { snapshotId: harness.beginDaemonItemForget(state.item) };
        case 'admit':
          return {
            admit: harness.admitDaemonCompanionRemoval(
              state.snapshotId,
              state.copy,
            ),
          };
        case 'rollbackAdmit':
          return {
            admit: await harness.rollbackAdmitCompanionRemoval(
              state.snapshotId,
              state.copy,
            ),
          };
        case 'forgotten':
          if (state.item.kind !== 'plugin' && state.item.kind !== 'skill')
            throw new Error('Only plugins and skills have install records.');
          harness.noteDaemonItemForgotten(state.item, state.repliedAt);
          return null;
        case 'end':
          if (state.item.kind !== 'plugin' && state.item.kind !== 'skill')
            throw new Error('Only plugins and skills have install records.');
          harness.endDaemonItemForget(state.snapshotId, state.item);
          return null;
      }
      break;
    }
    case 'collectionEffect': {
      const effects = await import('./installed-item-service');
      const validateCurrent = validatorFor(request.fence);
      const effect = request.effect;
      switch (effect.mode) {
        case 'remove':
          await effects.removeInstalledCollection(
            effect.collectionId,
            effect.scope,
            validateCurrent,
          );
          return null;
        case 'pruneMembers':
          await effects.pruneInstalledItemFromCollections(
            effect.ref,
            effect.scope ?? undefined,
            validateCurrent,
          );
          return null;
        case 'assertAbsent':
          await effects.assertInstalledCollectionAbsent(
            effect.collectionId,
            effect.scope,
          );
          return null;
      }
      break;
    }
    case 'admissionCheck': {
      const { runRegisteredAdmission } =
        await import('../lib/daemon-installed-item-uninstall-route');
      await runRegisteredAdmission(request.admissionId);
      return null;
    }
  }
  throw new Error('This installed-item host request is not served here.');
}

export async function respondToInstalledItemHostRequest(
  request: InstalledItemHostRequest,
  callback: Callback,
): Promise<InstalledItemHostResponse> {
  if (
    request.request.kind === 'admissionCheck' &&
    request.initiator !== 'agent' &&
    request.initiator !== 'main'
  )
    return {
      ok: false,
      failure: { message: 'This caller re-runs no admission here.' },
    };
  try {
    const value = await runInDaemonHeldPluginMutation(() =>
      answer(request.request, callback),
    );
    return { ok: true, valueJson: JSON.stringify(value ?? null) };
  } catch (error) {
    if (request.request.kind === 'deviceMcpUninstall') {
      const { removalChangedNothing } =
        await import('../mcp/config-removal-service');
      return {
        ok: false,
        failure: installedItemHostFailure(error, {
          changedNothing: removalChangedNothing(error),
          serverUnlinked:
            typeof error === 'object' &&
            error !== null &&
            'serverUnlinked' in error &&
            error.serverUnlinked === true,
        }),
      };
    }
    return { ok: false, failure: installedItemHostFailure(error) };
  }
}
