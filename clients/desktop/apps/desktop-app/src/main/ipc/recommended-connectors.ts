import {
  IPC_CHANNELS,
  type RecommendedConnectorsDismissIpcResult,
  type RecommendedConnectorsIpcFailure,
  type RecommendedConnectorsListIpcResult,
  type RecommendedConnectorsUseHereIpcResult,
} from '@canopy/desktop-shared/types';
import {
  CATALOG_RECOMMENDED_CONNECTORS_USE_HERE_ACCOUNT_MCP_REFS_REVISION,
  CanopyErrorPayloadSchema,
  CatalogRecommendedConnectorsDismissParamsSchema,
  CatalogRecommendedConnectorsListParamsSchema,
  CoreWorkspaceMcpAccountRefSchema,
  CoreWorkspaceMcpRefIdSchema,
  type CatalogRecommendedConnectorsDismissResult,
  type CanopyCallerDescriptor,
  type CatalogRecommendedConnectorsUseHereResult,
} from '@canopy/protocol/canopy-core';
import { CanopyClientError } from '@canopy/core-client';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { CanopyOperationError } from '@canopy/core-runtime';
import { z } from 'zod';
import {
  currentRecommendationAccount,
  dismissRecommendedConnector,
  listRecommendedConnectors,
  recommendationAccountGone,
  isRecommendationAccount,
  requireRecommendationAccount,
} from '../organization-capabilities/web-core-calls';
import {
  IN_PROCESS,
  WRITE_GRANTS,
  daemonNotOfferedError,
  daemonUnavailableError,
  dismissRecommendedConnectorInDaemon,
  listRecommendedConnectorsInDaemon,
  onDaemonSession,
  selectDaemonMcpCuratedPeer,
} from '../lib/daemon-mcp-curated-route';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { afterSave } from '../canopy-runtime/electron-daemon-worktree-settings-access';
import { routeDefaultPluginsSave } from '../canopy-runtime/workspace-guarded-dispatch';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  mcpAccountAddOwnerChanged,
  mcpAccountAddSelections,
  prepareLegacyMcpAccountAdd,
} from '../lib/workspace-plugin-defaults';
import {
  NORMALIZE_PROJECT_CHATS,
  WorkspaceConfigUnreadableError,
  prepareDaemonLegacyAccountSave,
  prepareDaemonPluginDefaultsSave,
} from '../lib/workspace-persistence';
import { daemonAccountMcpRefsAccount } from '../lib/daemon-account-mcp-refs';
import { withSignedInCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import { validateId } from '../lib/validation';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

const ListArgs = z.tuple([CatalogRecommendedConnectorsListParamsSchema]);
const DismissArgs = z.tuple([
  CatalogRecommendedConnectorsDismissParamsSchema.omit({ _meta: true }).extend({
    accountKey: z.string().regex(/^[a-f0-9]{64}$/),
    idempotencyKey:
      CatalogRecommendedConnectorsDismissParamsSchema.shape._meta.shape
        .idempotencyKey,
  }),
]);
const ConfigIdSchema = z.string().min(1).max(256).regex(/\S/);
const UseHereArgs = z.tuple([
  z.strictObject({
    accountKey: z.string().regex(/^[a-f0-9]{64}$/),
    projectId: z.string().min(1).max(256),
    ref: CoreWorkspaceMcpAccountRefSchema,
    replaceConfigIds: z.array(CoreWorkspaceMcpRefIdSchema).max(64),
    expectedOwner: z.strictObject({
      organizationId: ConfigIdSchema,
      projectId: ConfigIdSchema,
    }),
  }),
]);

const USE_HERE = 'core.catalog.recommendedConnectors.useHere';

const SKIP_OUTCOMES = {
  ownerChanged: 'excluded',
  unresolvedSelection: 'unresolved',
  alreadySelected: 'skipped',
} as const;

async function useRecommendedConnectorHereInDaemon(
  request: z.output<typeof UseHereArgs>[0],
  caller: CanopyCallerDescriptor,
  signedInAccountId: string,
): Promise<CatalogRecommendedConnectorsUseHereResult> {
  const workspaceId = request.projectId;
  assertWritableScope(workspaceId);
  if (!selectDaemonMcpCuratedPeer()) throw daemonUnavailableError();
  let sent = false;
  try {
    const answer = await onDaemonSession(
      async (session): Promise<CatalogRecommendedConnectorsUseHereResult> => {
        if (!session.manifest.has('operations', USE_HERE))
          throw daemonNotOfferedError();
        const change = {
          ...request,
          kind: 'addMcpAccount' as const,
          onlyIfNoneSelected: true,
        };
        const account = await daemonAccountMcpRefsAccount(
          session,
          USE_HERE,
          CATALOG_RECOMMENDED_CONNECTORS_USE_HERE_ACCOUNT_MCP_REFS_REVISION,
          signedInAccountId,
        );
        if (account !== null) {
          const pluginDefaultsPreimage = await prepareDaemonPluginDefaultsSave(
            workspaceId,
            (config, stored) =>
              stored.holdsLegacyAccountMcpRefs &&
              !mcpAccountAddOwnerChanged(config, change)
                ? NORMALIZE_PROJECT_CHATS
                : mcpAccountAddSelections(config, change),
          );
          sent = true;
          return session.instruction(USE_HERE, request, {
            signal: session.signal,
            metadata: {
              pluginDefaultsPreimage,
              expectedCloudAccountId: account,
            },
          });
        }
        const legacy = await prepareLegacyMcpAccountAdd(workspaceId, change);
        if (legacy.kind === 'unchanged') return { outcome: 'unchanged' };
        if (legacy.kind === 'skipped')
          return { outcome: SKIP_OUTCOMES[legacy.skipped] };
        if (legacy.kind === 'save') {
          if (
            (await routeDefaultPluginsSave(
              { workspaceId },
              legacy.next,
              caller,
              () =>
                prepareDaemonLegacyAccountSave(
                  workspaceId,
                  (config) => mcpAccountAddSelections(config, change),
                  legacy.next,
                ),
            )) === null
          )
            throw daemonUnavailableError();
          return { outcome: 'added' };
        }
        const pluginDefaultsPreimage = await prepareDaemonPluginDefaultsSave(
          workspaceId,
          (config) => mcpAccountAddSelections(config, change),
        );
        sent = true;
        return session.instruction(USE_HERE, request, {
          signal: session.signal,
          metadata: { pluginDefaultsPreimage },
        });
      },
      WRITE_GRANTS,
    );
    if (answer === IN_PROCESS) throw daemonUnavailableError();
    return answer;
  } catch (error) {
    if (error instanceof WorkspaceConfigUnreadableError)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: error.message,
        retry: { kind: 'never' },
      });
    if (readErrorClassification(error)?.code === 'external.state_changed')
      throw error;
    const reason = daemonUnreachableReason(error);
    if (reason !== null)
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
    if (
      reason !== null ||
      (error instanceof CanopyClientError &&
        error.payload.kind === 'not_found' &&
        error.payload.code === undefined)
    )
      throw daemonUnavailableError();
    throw error;
  } finally {
    if (sent)
      await afterSave({
        operation: 'core.workspace.plugins.update',
        workspaceId,
      });
  }
}

async function reply<T extends object>(
  call: () => Promise<T>,
): Promise<(T & { readonly ok: true }) | RecommendedConnectorsIpcFailure> {
  try {
    return { ...(await call()), ok: true };
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('payload' in error))
      throw error;
    if (readErrorClassification(error)?.code === 'external.state_changed')
      throw error;
    const payload = CanopyErrorPayloadSchema.safeParse(error.payload);
    if (!payload.success) throw error;
    const { kind, code, retry } = payload.data;
    return {
      ok: false,
      error: { kind, code, retry, message: 'Recommendation request failed.' },
    };
  }
}

export function registerRecommendedConnectorsHandlers(runtime: {
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  registerIpcHandler(
    IPC_CHANNELS.recommendedConnectorsList,
    async (
      _event,
      ...args: unknown[]
    ): Promise<RecommendedConnectorsListIpcResult> => {
      const [params] = ListArgs.parse(args);
      return reply(async () => {
        const account = await currentRecommendationAccount();
        if (account === null || account.accountId === null)
          return listRecommendedConnectors(params);
        const { accountKey, accountId } = account;
        let fallbackAccountKey: string | undefined;
        const value = await listRecommendedConnectorsInDaemon(
          params,
          accountId,
          async () => {
            const direct = await listRecommendedConnectors(params);
            fallbackAccountKey = direct.accountKey;
            return direct.value;
          },
        );
        return { accountKey: fallbackAccountKey ?? accountKey, value };
      });
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.recommendedConnectorsDismiss,
    async (
      _event,
      ...args: unknown[]
    ): Promise<RecommendedConnectorsDismissIpcResult> => {
      const [{ accountKey, idempotencyKey, ...params }] =
        DismissArgs.parse(args);
      return reply(
        async (): Promise<{
          value: CatalogRecommendedConnectorsDismissResult;
        }> => {
          const accountId = await requireRecommendationAccount(accountKey);
          const dismissParams = { ...params, _meta: { idempotencyKey } };
          const inProcess =
            (): Promise<CatalogRecommendedConnectorsDismissResult> =>
              dismissRecommendedConnector(accountKey, dismissParams);
          return {
            value: accountId
              ? await dismissRecommendedConnectorInDaemon(
                  dismissParams,
                  accountId,
                  inProcess,
                )
              : await inProcess(),
          };
        },
      );
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.recommendedConnectorsUseHere,
    async (
      event,
      ...args: unknown[]
    ): Promise<RecommendedConnectorsUseHereIpcResult> => {
      const [request] = UseHereArgs.parse(args);
      validateId(request.projectId, 'project id');
      return reply(
        async (): Promise<{
          outcome:
            | 'added'
            | 'skipped'
            | 'unchanged'
            | 'excluded'
            | 'unresolved';
        }> => {
          await requireRecommendationAccount(request.accountKey);
          const caller = runtime.resolveCaller(event);
          if (!isDaemonRoutableWindowCaller(caller))
            throw new Error('Not local.');
          let fencedAccountId = '';
          const outcome = await withSignedInCanopyCloudAccount(
            (signedIn) => {
              fencedAccountId = signedIn.accountId;
              return isRecommendationAccount(request.accountKey, signedIn);
            },
            () =>
              useRecommendedConnectorHereInDaemon(
                request,
                caller,
                fencedAccountId,
              ),
          );
          if (outcome === undefined) throw recommendationAccountGone();
          return outcome;
        },
      );
    },
  );
}
