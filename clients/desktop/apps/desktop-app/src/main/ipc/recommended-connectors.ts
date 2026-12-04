import {
  IPC_CHANNELS,
  type RecommendedConnectorsDismissIpcResult,
  type RecommendedConnectorsIpcFailure,
  type RecommendedConnectorsListIpcResult,
  type RecommendedConnectorsUseHereIpcResult,
} from '@canopy/desktop-shared/types';
import {
  CanopyErrorPayloadSchema,
  CatalogRecommendedConnectorsDismissParamsSchema,
  CatalogRecommendedConnectorsListParamsSchema,
  CoreWorkspaceMcpAccountRefSchema,
  CoreWorkspaceMcpRefIdSchema,
  type CatalogRecommendedConnectorsDismissResult,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import {
  dismissRecommendedConnector,
  listRecommendedConnectors,
  recommendationAccountGone,
  isRecommendationAccount,
  requireRecommendationAccount,
} from '../organization-capabilities/web-core-calls';
import { withSignedInCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { projectedWorkspaceGuardedCommands } from '../canopy-runtime/workspace-guarded-dispatch';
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
// Malformed requests are refused here, never left to the projection's
// direct-call fallback.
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

async function reply<T extends object>(
  call: () => Promise<T>,
): Promise<(T & { readonly ok: true }) | RecommendedConnectorsIpcFailure> {
  try {
    return { ...(await call()), ok: true };
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('payload' in error))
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
      return reply(
        (): ReturnType<typeof listRecommendedConnectors> =>
          listRecommendedConnectors(params),
      );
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
        }> => ({
          value: await dismissRecommendedConnector(accountKey, {
            ...params,
            _meta: { idempotencyKey },
          }),
        }),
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
          // The guarded add through core.workspace.plugins.update: inside
          // the workspace's write queue it skips a project that already
          // selects one of the member's accounts or is no longer the
          // organization project read. The account fence is held across the
          // whole write, so sign-out or another account waits for it and it
          // never lands for an account or credential that changed meanwhile:
          // the key is checked again under the fence.
          const outcome = await withSignedInCanopyCloudAccount(
            (signedIn) => isRecommendationAccount(request.accountKey, signedIn),
            () =>
              projectedWorkspaceGuardedCommands({
                dispatcher: runtime.dispatcher,
                caller: runtime.resolveCaller(event),
              }).updatePlugins({
                workspaceId: request.projectId,
                change: {
                  kind: 'addMcpAccount',
                  ref: request.ref,
                  replaceConfigIds: request.replaceConfigIds,
                  onlyIfNoneSelected: true,
                  expectedOwner: request.expectedOwner,
                },
                source: 'recommended_connectors',
              }),
          );
          if (outcome === undefined) throw recommendationAccountGone();
          return {
            outcome:
              outcome.skipped === 'ownerChanged'
                ? 'excluded'
                : outcome.skipped === 'unresolvedSelection'
                  ? 'unresolved'
                  : outcome.skipped === 'alreadySelected'
                    ? 'skipped'
                    : outcome.written
                      ? 'added'
                      : 'unchanged',
          };
        },
      );
    },
  );
}
