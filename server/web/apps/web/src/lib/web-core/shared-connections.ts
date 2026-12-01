// ---------------------------------------------------------------------------
// Web core shared connections (CAN-6243, CAN-6247).
//
// `core.integration.sharedConnection.session.issue` signs the claim a desktop
// chat in an organization project sends with every call to the project's
// shared connections, after the shared connections service checks that the
// person was added to the project, has it set up, and that the chat belongs
// there. Only a desktop's own key may ask: the claim is bound to that key,
// and the proxy refuses it from any other. The desktop core does not serve
// this operation; desktop main calls it here.
//
// `core.integration.sharedConnection.{list,connect,reconnect,disconnect,
// remove}` (CAN-6245) let organization owners and admins manage the
// connections the organization holds, over the organization connections
// service, which checks the role on every call; `.projects.update` sets
// where one is used, in one transaction.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { z, ZodType } from 'zod';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import { signedIn } from '@/lib/web-core/catalogs/operations';
import type {
  SharedConnectionSessionError,
  SharedConnectionStore,
} from '@/lib/shared-connections/service';

/** Loaded on first call, as the catalog operations load theirs. */
async function loadSharedConnections() {
  const [service, store] = await Promise.all([
    import('@/lib/shared-connections/service'),
    import('@/lib/shared-connections/prisma-store'),
  ]);
  return { ...service, ...store };
}

let storeOverride: SharedConnectionStore | null = null;

/** Tests run the handler over another store. */
export function setSharedConnectionStoreForTests(
  store: SharedConnectionStore | null,
): void {
  storeOverride = store;
}

function refusalOf(error: SharedConnectionSessionError) {
  switch (error.code) {
    case 'notFound':
      return refuse('not_found', error.message);
    case 'notOnProject':
      return refuse('permission_denied', error.message, {
        code: 'core.integration.sharedConnection.notOnProject',
      });
    case 'projectArchived':
      return refuse('failed_precondition', error.message, {
        code: 'core.integration.sharedConnection.projectArchived',
      });
    case 'projectNotSetUp':
      return refuse('failed_precondition', error.message, {
        code: 'core.integration.sharedConnection.projectNotSetUp',
      });
    case 'chatInOtherProject':
      return refuse('failed_precondition', error.message, {
        code: 'core.integration.sharedConnection.chatInOtherProject',
      });
  }
}

const SESSION_ISSUE = 'core.integration.sharedConnection.session.issue';

/** The desktop key the session was opened with, or null for any other. */
function desktopKeyOf(session: WebCoreSession): number | null {
  return session.auth.kind === 'desktop-key' ? session.auth.userApiKeyId : null;
}

export const WEB_CORE_SHARED_CONNECTION_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  [SESSION_ISSUE]: defineWebCoreOperation(
    SESSION_ISSUE,
    CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS[SESSION_ISSUE],
    async ({ session, params }) => {
      const apiKeyId = desktopKeyOf(session);
      if (apiKeyId === null)
        throw refuse(
          'permission_denied',
          'Shared connections are used from a desktop chat in their project.',
          { code: 'core.integration.sharedConnection.desktopOnly' },
        );
      const loaded = await loadSharedConnections();
      try {
        return await loaded.issueSharedConnectionSession(
          storeOverride ?? loaded.prismaSharedConnectionStore,
          {
            userId: session.user.id,
            apiKeyId,
            projectExternalId: params.projectId,
            chatId: params.chatId,
            ...(params.run === undefined ? {} : { run: params.run }),
            ...(params.writes === undefined ? {} : { writes: params.writes }),
          },
        );
      } catch (error) {
        if (error instanceof loaded.SharedConnectionSessionError)
          throw refusalOf(error);
        throw error;
      }
    },
    signedIn,
  ),
};

/** The organization connections service, loaded on first call. */
async function loadOrganizationConnections() {
  const [service, connections, brand, idempotency] = await Promise.all([
    import('@/lib/shared-connections/organization-connections'),
    import('@/lib/mcp-connections/service'),
    import('@/lib/brand'),
    import('@/lib/web-core/idempotency'),
  ]);
  return { ...service, ...connections, ...brand, ...idempotency };
}

type OrganizationConnections = Awaited<
  ReturnType<typeof loadOrganizationConnections>
>;

const ORGANIZATION_CODE = {
  notFound: 'core.integration.sharedConnection.notFound',
  serverUnavailable: 'core.integration.sharedConnection.serverUnavailable',
  changed: 'core.integration.sharedConnection.changed',
} as const;

/** Runs `call`, its refusals as typed web core errors. */
async function managing<T>(
  call: (loaded: OrganizationConnections) => Promise<T>,
): Promise<T> {
  const loaded = await loadOrganizationConnections();
  try {
    return await call(loaded);
  } catch (error) {
    if (error instanceof loaded.OrganizationConnectionError) {
      if (error.code === 'permissionDenied')
        throw refuse('permission_denied', error.message);
      throw refuse(
        error.code === 'notFound' ? 'not_found' : 'failed_precondition',
        error.message,
        { code: ORGANIZATION_CODE[error.code] },
      );
    }
    // The hosted connections service's own refusals (a server it cannot
    // reach, a sign-in it cannot start) keep their code as the message.
    if (error instanceof loaded.McpConnectionError)
      throw refuse(
        error.status === 404 ? 'not_found' : 'failed_precondition',
        error.code,
      );
    throw error;
  }
}

/** A keyed write: replays answer the first outcome. */
function keyed<Result extends ZodType>(
  session: WebCoreSession,
  name: string,
  result: Result,
  key: string,
  params: unknown,
  write: (loaded: OrganizationConnections) => Promise<z.output<Result>>,
): Promise<z.output<Result>> {
  return managing((loaded) =>
    loaded.withIdempotency(session, { name, result }, key, params, () =>
      write(loaded),
    ),
  );
}

function sessionBrand(
  loaded: OrganizationConnections,
  session: WebCoreSession,
) {
  const brand = loaded.resolveBrandById(session.brandId);
  if (!brand) throw refuse('failed_precondition', 'brand_not_found');
  return { id: brand.id, displayName: brand.displayName };
}

const LIST = 'core.integration.sharedConnection.list';
const TOOLS = 'core.integration.sharedConnection.tools';
const USAGE = 'core.integration.sharedConnection.usage.list';
const CONNECT = 'core.integration.sharedConnection.connect';
const RECONNECT = 'core.integration.sharedConnection.reconnect';
const DISCONNECT = 'core.integration.sharedConnection.disconnect';
const REMOVE = 'core.integration.sharedConnection.remove';
const PROJECTS = 'core.integration.sharedConnection.projects.update';
const MANAGE = CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS;

export const WEB_CORE_ORGANIZATION_CONNECTION_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  [LIST]: defineWebCoreOperation(
    LIST,
    CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS[LIST],
    ({ session, params }) =>
      managing((loaded) =>
        loaded.listOrganizationConnections(
          session.user.id,
          params.organizationId,
          undefined,
          session.brandId,
        ),
      ),
    signedIn,
  ),
  [USAGE]: defineWebCoreOperation(
    USAGE,
    CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS[USAGE],
    ({ session, params }) =>
      managing((loaded) =>
        loaded.listSharedConnectionUses(session.user.id, params),
      ),
    signedIn,
  ),
  [TOOLS]: defineWebCoreOperation(
    TOOLS,
    CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS[TOOLS],
    ({ session, params }) =>
      managing((loaded) =>
        loaded.listOrganizationConnectionTools(
          session.user.id,
          params.organizationId,
          params.connectionId,
          params.projectId,
        ),
      ),
    signedIn,
  ),
  [CONNECT]: defineWebCoreOperation(
    CONNECT,
    MANAGE[CONNECT],
    ({ session, params }) =>
      keyed(
        session,
        CONNECT,
        MANAGE[CONNECT].result,
        params._meta.idempotencyKey,
        params,
        (loaded) =>
          loaded.connectOrganizationConnection({
            user: { id: session.user.id },
            brand: sessionBrand(loaded, session),
            organizationId: params.organizationId,
            serverKey: params.serverKey,
            ...(params.label === undefined ? {} : { label: params.label }),
            ...(params.endpointUrl === undefined
              ? {}
              : { endpointUrl: params.endpointUrl }),
            ...(params.returnTo === undefined
              ? {}
              : { returnTo: params.returnTo }),
            ...(params.projectId === undefined
              ? {}
              : { projectId: params.projectId }),
          }),
      ),
    signedIn,
  ),
  [RECONNECT]: defineWebCoreOperation(
    RECONNECT,
    MANAGE[RECONNECT],
    ({ session, params }) =>
      keyed(
        session,
        RECONNECT,
        MANAGE[RECONNECT].result,
        params._meta.idempotencyKey,
        params,
        (loaded) =>
          loaded.reconnectOrganizationConnection({
            user: { id: session.user.id },
            brand: sessionBrand(loaded, session),
            organizationId: params.organizationId,
            connectionId: params.connectionId,
            ...(params.returnTo === undefined
              ? {}
              : { returnTo: params.returnTo }),
          }),
      ),
    signedIn,
  ),
  [DISCONNECT]: defineWebCoreOperation(
    DISCONNECT,
    MANAGE[DISCONNECT],
    ({ session, params }) =>
      keyed(
        session,
        DISCONNECT,
        MANAGE[DISCONNECT].result,
        params._meta.idempotencyKey,
        params,
        async (loaded) => ({
          connection: await loaded.disconnectOrganizationConnection(
            session.user.id,
            params.organizationId,
            params.connectionId,
          ),
        }),
      ),
    signedIn,
  ),
  [REMOVE]: defineWebCoreOperation(
    REMOVE,
    MANAGE[REMOVE],
    ({ session, params }) =>
      keyed(
        session,
        REMOVE,
        MANAGE[REMOVE].result,
        params._meta.idempotencyKey,
        params,
        (loaded) =>
          loaded.removeOrganizationConnection(
            session.user.id,
            params.organizationId,
            params.connectionId,
          ),
      ),
    signedIn,
  ),
  [PROJECTS]: defineWebCoreOperation(
    PROJECTS,
    MANAGE[PROJECTS],
    // The update and its replayable outcome commit together, so a retry
    // under the same key never reruns a committed update.
    ({ session, params }) =>
      managing(async (loaded) => {
        // A replay answers only a caller who is still an owner or admin.
        await loaded.assertOrganizationAdmin(
          session.user.id,
          params.organizationId,
        );
        const saved = await loaded.withTransactionalIdempotency(
          session,
          { name: PROJECTS, result: MANAGE[PROJECTS].result },
          params._meta.idempotencyKey,
          params,
          async (tx) => ({
            connection: await loaded.applyOrganizationConnectionProjects(
              tx,
              session.user.id,
              params.organizationId,
              params.connectionId,
              {
                everyProject: params.everyProject,
                expectedEveryProject: params.expectedEveryProject,
                changes: params.changes,
              },
            ),
          }),
        );
        // Again after a replay that waited on an in-flight original: a
        // caller demoted meanwhile gets nothing back.
        await loaded.assertOrganizationAdmin(
          session.user.id,
          params.organizationId,
        );
        return saved;
      }),
    signedIn,
  ),
};
