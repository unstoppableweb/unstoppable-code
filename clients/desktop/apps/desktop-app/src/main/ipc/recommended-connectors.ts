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

/**
 * A recommended connector's "use here" (CAN-9911) is decided by the daemon's
 * W5 host, the workspace manifest's only writer, on every platform the
 * curated peer routes select (`DAEMON_MCP_CURATED_PEER_PLATFORMS`: macOS,
 * Linux and Windows). Main keeps what only main has: the signed-in account
 * fence (its caller holds it across the send), the project chats'
 * normalization against the manifest preimage the daemon checks, and the
 * plugin-defaults refresh after. It fails closed: an unselected host, a
 * latched or unreachable daemon, another data root or a daemon without the
 * host is a typed refusal, never an in-process write. A daemon advertising
 * useHere revision 2 resolves legacy account refs in the stored defaults
 * itself, for the fenced account main names (CAN-10590).
 */
const USE_HERE = 'core.catalog.recommendedConnectors.useHere';

/** A skip's answer, as the daemon maps its own (CAN-9911). */
const SKIP_OUTCOMES = {
  ownerChanged: 'excluded',
  unresolvedSelection: 'unresolved',
  alreadySelected: 'skipped',
} as const;

async function useRecommendedConnectorHereInDaemon(
  request: z.output<typeof UseHereArgs>[0],
  caller: CanopyCallerDescriptor,
  /** The signed-in account the fence holds across this call. */
  signedInAccountId: string,
): Promise<CatalogRecommendedConnectorsUseHereResult> {
  const workspaceId = request.projectId;
  assertWritableScope(workspaceId);
  if (!selectDaemonMcpCuratedPeer()) throw daemonUnavailableError();
  let sent = false;
  try {
    const answer = await onDaemonSession(
      async (session): Promise<CatalogRecommendedConnectorsUseHereResult> => {
        // An attached desktop that isn't the proven peer is not offered it.
        if (!session.manifest.has('operations', USE_HERE))
          throw daemonNotOfferedError();
        // The request's ref, replaceConfigIds and expectedOwner, as main's
        // own add took them.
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
          // The daemon resolves stored legacy refs and decides the add on
          // them. Their stored bytes always normalize the chats: its list
          // may map them where main's read did not (CAN-10590). A project
          // bound to another owner since is never normalized: the daemon
          // answers `excluded` at commit, and main writes nothing for it.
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
        // An older daemon can't resolve legacy account refs: main decides on
        // its resolved read, as its own add did (compatibility debt until
        // CAN-10573). A skip answers here, writing nothing; an add saves the
        // resolved defaults with the account added.
        const legacy = await prepareLegacyMcpAccountAdd(workspaceId, change);
        if (legacy.kind === 'unchanged') return { outcome: 'unchanged' };
        if (legacy.kind === 'skipped')
          return { outcome: SKIP_OUTCOMES[legacy.skipped] };
        if (legacy.kind === 'save') {
          // One daemon decision, bound to the read main decided on.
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
    // Another data root: nothing was sent, and nothing runs in process.
    if (answer === IN_PROCESS) throw daemonUnavailableError();
    return answer;
  } catch (error) {
    // An unreadable project file refuses as main's own add did.
    if (error instanceof WorkspaceConfigUnreadableError)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: error.message,
        retry: { kind: 'never' },
      });
    // A plugins save that may have landed stays refresh-first, even when its
    // lost connection also tagged it unreachable (CAN-10276).
    if (readErrorClassification(error)?.code === 'external.state_changed')
      throw error;
    const reason = daemonUnreachableReason(error);
    if (reason !== null)
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
    // Lost before or after the send (the add is inherently idempotent, so
    // the same request may be asked again), or an uncoded not_found: the
    // lease's, required or expired (the daemon's own carries
    // recommendedConnectors.notFound).
    if (
      reason !== null ||
      (error instanceof CanopyClientError &&
        error.payload.kind === 'not_found' &&
        error.payload.code === undefined)
    )
      throw daemonUnavailableError();
    throw error;
  } finally {
    // The daemon may have written the manifest: refresh main's views of it.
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
    // A save main marked refresh-first (a lost reply that may have landed,
    // CAN-10276) keeps its mark: rebuilt below, it would read as failed.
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
        // The key and the account it names come from one credential read: the
        // daemon serves only that account and refuses before any cloud call
        // otherwise, so the label always names the account read (CAN-9911).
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
          // Only this computer's windows reach this channel (CAN-9913).
          { failClosed: true },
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
          // Bind the daemon's dismiss to the account `accountKey` names: the
          // daemon refuses before any cloud call when its credential is
          // another account's (CAN-9911).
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
                  { failClosed: true },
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
          // Only the local window's own request; nothing runs in process.
          const caller = runtime.resolveCaller(event);
          if (!isDaemonRoutableWindowCaller(caller))
            throw new Error('Not local.');
          // The daemon decides the guarded add on its W5 host (CAN-9911):
          // inside the workspace's write it skips a project that already
          // selects one of the member's accounts or is no longer the
          // organization project read. The account fence is held across the
          // whole call, so sign-out or another account waits for it and it
          // never lands for an account or credential that changed meanwhile:
          // the key is checked again under the fence.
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
