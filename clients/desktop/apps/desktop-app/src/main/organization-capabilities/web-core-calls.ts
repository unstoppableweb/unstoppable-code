import { app } from 'electron';
import { createHmac, randomBytes } from 'node:crypto';
import {
  CanopyClientError,
  createCanopyClient,
  type CanopyClient,
} from '@canopy/core-client';
import {
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CatalogOrganizationRecommendedConnectorsListResultSchema,
  CatalogRecommendedConnectorCandidatesResultSchema,
  CatalogRecommendedConnectorProjectsUpdateResultSchema,
  CatalogRecommendedConnectorsDismissResultSchema,
  CatalogSuggestedBotsHideResultSchema,
  type CatalogSuggestedBotsHideParamsSchema,
  type CatalogSuggestedBotsHideResult,
  CatalogRecommendedConnectorsListResultSchema,
  type CatalogOrganizationRecommendedConnectorsListParams,
  type CatalogOrganizationRecommendedConnectorsListResult,
  type CatalogRecommendedConnectorProjectsUpdateParams,
  type CatalogRecommendedConnectorProjectsUpdateResult,
  type CatalogRecommendedConnectorsDismissParamsSchema,
  type CatalogRecommendedConnectorsDismissResult,
  type CatalogRecommendedConnectorsListParamsSchema,
  type CatalogRecommendedConnectorsListResult,
  type CatalogRecommendedConnectorCandidatesParams,
  type CatalogRecommendedConnectorCandidatesResult,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CatalogOrganizationDefaultsGetResultSchema,
  CatalogOrganizationDefaultsUpdateResultSchema,
  CatalogProjectSetupGetResultSchema,
  CatalogProjectSetupUpdateResultSchema,
  composeCanopyInstructionRegistries,
  composeCanopyQueryRegistries,
  type CapabilitySetupItemRef,
  type CapabilitySetupRecommendedConnectorRef,
  type CatalogOrganizationDefaultsGetResult,
  type CatalogProjectSetupGetResult,
  CORE_ORGANIZATION_TRANSCRIPT_INSTRUCTIONS,
  CORE_ORGANIZATION_TRANSCRIPT_QUERIES,
  OrgTranscriptAccessEventsListResultSchema,
  OrgTranscriptExportEstimateResultSchema,
  OrgTranscriptExportSchema,
  OrgTranscriptExportsListResultSchema,
  OrgTranscriptSessionGetResultSchema,
  OrgTranscriptSessionsListResultSchema,
  type OrgTranscriptAccessEventsListParams,
  type OrgTranscriptAccessEventsListResult,
  type OrgTranscriptExport,
  type OrgTranscriptExportDeleteParams,
  type OrgTranscriptExportEstimateResult,
  type OrgTranscriptExportRequestParams,
  type OrgTranscriptExportsListParams,
  type OrgTranscriptExportsListResult,
  type OrgTranscriptSessionGetParams,
  type OrgTranscriptSessionGetResult,
  type OrgTranscriptSessionsListParams,
  type OrgTranscriptSessionsListResult,
  type CapabilitySetupConnectorRef,
  type CapabilitySetupSuggestedBotRef,
  type StoredProjectConnectorSetup,
  type StoredProjectRecommendedConnectorSetup,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  connectWebCore,
  type WebCoreBindingOptions,
  type WebCoreCredentials,
} from '../canopy-cloud/web-core-connection';
import { desktopWebCoreBindingOptions } from '../ipc/cloud-chats';
import {
  readCapabilitySetupInDaemon,
  writeCapabilitySetupInDaemon,
  type CapabilitySetupReadOperation,
  type CapabilitySetupReadParams,
  type CapabilitySetupWriteOperation,
  type CapabilitySetupWriteParams,
} from '../lib/daemon-mcp-curated-route';

/**
 * What a read answered: the result; `unavailable` when the web core does not
 * offer the operation (an older web), read as no organization setup; or
 * `refused` when the web core says the account may not read it (not found or
 * permission denied), so a set kept from before must stop applying. Any other
 * failure throws and is transient.
 */
export type OrganizationCapabilityRead<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'refused' };

/**
 * The web core reads behind an organization's shared skills and plugins
 * (CAN-6236). Each call opens its own connection as the signed-in account
 * and closes it once it settles.
 */
export interface OrganizationCapabilityCalls {
  projectSetup(
    projectId: string,
  ): Promise<OrganizationCapabilityRead<CatalogProjectSetupGetResult>>;
  organizationDefaults(
    organizationId: string,
  ): Promise<OrganizationCapabilityRead<CatalogOrganizationDefaultsGetResult>>;
}

const REFUSALS = new Set(['not_found', 'permission_denied']);

const CALL_TIMEOUT_MS = 30_000;

const DEFINITIONS = {
  queries: composeCanopyQueryRegistries(
    CORE_TRANSPORT_QUERY_DEFINITIONS,
    CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  ),
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  ),
  streams: {},
};

type Client = CanopyClient<
  (typeof DEFINITIONS)['queries'],
  (typeof DEFINITIONS)['instructions']
>;

/** One connection as the signed-in account, closed once `call` settles. */
async function withWebCoreClient<T>(
  call: (client: Client) => Promise<T>,
  accountBinding: WebCoreBindingOptions = desktopWebCoreBindingOptions(),
): Promise<T> {
  // Not behind the cloud chats flag: the web core gates these calls itself.
  const binding = {
    ...accountBinding,
    isEnabled: (): boolean => true,
  };
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const client: Client = await createCanopyClient({
    connection: await connectWebCore(binding, signal),
    clientName: 'canopy-desktop-organization-capabilities',
    clientVersion: app.getVersion(),
    definitions: DEFINITIONS,
    signal,
  });
  try {
    return await call(client);
  } finally {
    await client.close();
  }
}

let recommendationKeySecret: Buffer | undefined;

function recommendationAccountKey(
  credentials: Pick<WebCoreCredentials, 'accountId' | 'apiKey'>,
): string {
  recommendationKeySecret ??= randomBytes(32);
  return createHmac('sha256', recommendationKeySecret)
    .update(JSON.stringify([credentials.accountId, credentials.apiKey]))
    .digest('hex');
}

function recommendationAccountChanged(): CanopyClientError {
  return new CanopyClientError({
    kind: 'failed_precondition',
    message: 'The recommendation account changed.',
    retry: { kind: 'never' },
  });
}

/**
 * Refuses unless the signed-in account is the one `accountKey` names: a Use
 * here started under one account never writes after a switch (CAN-8460).
 */
export async function requireRecommendationAccount(
  accountKey: string,
): Promise<string> {
  let credentials: WebCoreCredentials;
  try {
    credentials = await desktopWebCoreBindingOptions().readCredentials();
  } catch {
    throw recommendationAccountChanged();
  }
  if (recommendationAccountKey(credentials) !== accountKey)
    throw recommendationAccountChanged();
  // The id the key names binds a daemon call to it (CAN-9911).
  return credentials.accountId.trim();
}

/** Whether `signedIn`, read under the account fence, is what `accountKey` names. */
export function isRecommendationAccount(
  accountKey: string,
  signedIn: Pick<WebCoreCredentials, 'accountId' | 'apiKey'>,
): boolean {
  return recommendationAccountKey(signedIn) === accountKey;
}

/** The account a recommendation write was authorized for is gone. */
export function recommendationAccountGone(): CanopyClientError {
  return recommendationAccountChanged();
}

/**
 * The signed-in account's HMAC binding key and the account id it names, read
 * together, or null when signed out. The id binds a daemon call to the
 * account the key labels its result with (CAN-9911).
 */
export async function currentRecommendationAccount(): Promise<{
  readonly accountKey: string;
  readonly accountId: string | null;
} | null> {
  try {
    const credentials = await desktopWebCoreBindingOptions().readCredentials();
    const accountId = credentials.accountId.trim();
    return {
      accountKey: recommendationAccountKey(credentials),
      accountId: accountId.length > 0 ? accountId : null,
    };
  } catch {
    return null;
  }
}

async function withRecommendationAccount<T>(
  expectedAccountKey: string | undefined,
  call: (client: Client) => Promise<T>,
  /** Refuses before sending unless the credential is this account's. */
  expectedAccountId?: string,
): Promise<{ accountKey: string; value: T }> {
  const binding = desktopWebCoreBindingOptions();
  let accountKey: string | undefined;
  let mismatch: CanopyClientError | undefined;
  try {
    return await withWebCoreClient(
      async (client): Promise<{ accountKey: string; value: T }> => {
        if (accountKey === undefined) throw recommendationAccountChanged();
        return { accountKey, value: await call(client) };
      },
      {
        ...binding,
        readCredentials: async (): Promise<WebCoreCredentials> => {
          const credentials = await binding.readCredentials();
          accountKey = recommendationAccountKey(credentials);
          if (
            (expectedAccountKey !== undefined &&
              accountKey !== expectedAccountKey) ||
            (expectedAccountId !== undefined &&
              credentials.accountId !== expectedAccountId)
          ) {
            mismatch = recommendationAccountChanged();
            throw mismatch;
          }
          return credentials;
        },
      },
    );
  } catch (error) {
    // The binding maps credential failures to a generic signed-out error.
    throw mismatch ?? error;
  }
}

/**
 * A read through core-daemon bound to the signed-in account (CAN-9911), or
 * `inProcess` when signed out or when the daemon declines before sending.
 */
async function readInDaemon<O extends CapabilitySetupReadOperation>(
  method: O,
  params: CapabilitySetupReadParams<O>,
  inProcess: () => Promise<unknown>,
  failClosed = false,
): Promise<unknown> {
  const accountId = (await currentRecommendationAccount())?.accountId;
  const options = failClosed ? { failClosed: true } : undefined;
  return accountId
    ? readCapabilitySetupInDaemon(method, params, accountId, inProcess, options)
    : inProcess();
}

/**
 * A keyed organization-admin write through core-daemon bound to the signed-in
 * account (CAN-9911); in process when signed out or when the daemon declines
 * before sending. The web core keeps the admin check either way.
 */
async function writeInDaemon<O extends CapabilitySetupWriteOperation>(
  method: O,
  params: CapabilitySetupWriteParams<O> & {
    readonly _meta: { readonly idempotencyKey: string };
  },
  failClosed = false,
): Promise<unknown> {
  const inProcess = (): Promise<unknown> =>
    withWebCoreClient(async (client) => {
      requireOperation(client, method);
      return client.instruction(method, params as never);
    });
  const accountId = (await currentRecommendationAccount())?.accountId;
  const options = failClosed ? { failClosed: true } : undefined;
  return accountId
    ? writeCapabilitySetupInDaemon(
        method,
        params,
        accountId,
        inProcess,
        options,
      )
    : inProcess();
}

const readSettingsInDaemon = <O extends CapabilitySetupReadOperation>(
  method: O,
  params: CapabilitySetupReadParams<O>,
  inProcess: () => Promise<unknown>,
): Promise<unknown> => readInDaemon(method, params, inProcess, true);

const writeSettingsInDaemon = <O extends CapabilitySetupWriteOperation>(
  method: O,
  params: CapabilitySetupWriteParams<O> & {
    readonly _meta: { readonly idempotencyKey: string };
  },
): Promise<unknown> => writeInDaemon(method, params, true);

const NOT_OFFERED = Symbol('not offered');

export function createWebCoreOrganizationCapabilityCalls(): OrganizationCapabilityCalls {
  async function withClient<O extends CapabilitySetupReadOperation, T>(
    method: O,
    params: CapabilitySetupReadParams<O>,
    parse: (raw: unknown) => T,
  ): Promise<OrganizationCapabilityRead<T>> {
    try {
      const raw = await readInDaemon(method, params, () =>
        withWebCoreClient(async (client) =>
          client.manifest.has('operations', method)
            ? client.query(method, params as never)
            : NOT_OFFERED,
        ),
      );
      return raw === NOT_OFFERED
        ? { kind: 'unavailable' }
        : { kind: 'ok', value: parse(raw) };
    } catch (error) {
      if (
        error instanceof CanopyClientError &&
        REFUSALS.has(error.payload.kind)
      )
        return { kind: 'refused' };
      throw error;
    }
  }
  return {
    projectSetup: (projectId) =>
      withClient('core.catalog.projectSetup.get', { projectId }, (raw) =>
        CatalogProjectSetupGetResultSchema.parse(raw),
      ),
    organizationDefaults: (organizationId) =>
      withClient(
        'core.catalog.organizationDefaults.get',
        { organizationId },
        (raw) => CatalogOrganizationDefaultsGetResultSchema.parse(raw),
      ),
  };
}

export type OrganizationDefaultsUpdateResult = z.output<
  typeof CatalogOrganizationDefaultsUpdateResultSchema
>;

/**
 * The organization Settings Project defaults page's calls (CAN-6237): the
 * same operations as the reads above, as the signed-in account, with every
 * refusal left as the web core's `CanopyClientError` so the settings page can
 * tell a stale revision from lost access. A web core that does not offer the
 * operation answers `capability_unavailable`.
 */
type CandidatePage = Omit<CatalogRecommendedConnectorCandidatesParams, 'scope'>;

export interface OrganizationDefaultsSettingsCalls {
  candidates(
    input: CandidatePage & { organizationId: string },
  ): Promise<CatalogRecommendedConnectorCandidatesResult>;
  recommendedConnectors(
    params: CatalogOrganizationRecommendedConnectorsListParams,
  ): Promise<CatalogOrganizationRecommendedConnectorsListResult>;
  updateRecommendedConnectorProjects(
    input: Omit<CatalogRecommendedConnectorProjectsUpdateParams, '_meta'> & {
      readonly idempotencyKey: string;
    },
  ): Promise<CatalogRecommendedConnectorProjectsUpdateResult>;
  read(organizationId: string): Promise<CatalogOrganizationDefaultsGetResult>;
  update(input: {
    readonly organizationId: string;
    readonly expectedRevision: number;
    readonly items: readonly CapabilitySetupItemRef[];
    /** The default connections (CAN-6246); absent leaves them unchanged. */
    readonly connectors?: readonly CapabilitySetupConnectorRef[];
    /** Recommended catalog connectors (CAN-8460); absent leaves them unchanged. */
    readonly recommendedConnectors?: readonly CapabilitySetupRecommendedConnectorRef[];
    /** Suggested Bots (CAN-9817); absent leaves them unchanged. */
    readonly suggestedBots?: readonly CapabilitySetupSuggestedBotRef[];
    readonly idempotencyKey: string;
  }): Promise<OrganizationDefaultsUpdateResult>;
}

function requireOperation(client: Client, method: string): void {
  if (!client.manifest.has('operations', method))
    throw new CanopyClientError({
      kind: 'capability_unavailable',
      message: `The web core does not serve ${method}.`,
      retry: { kind: 'never' },
    });
}

export function listRecommendedConnectors(
  params: z.output<typeof CatalogRecommendedConnectorsListParamsSchema>,
): Promise<{
  accountKey: string;
  value: CatalogRecommendedConnectorsListResult;
}> {
  const method = 'core.catalog.recommendedConnectors.list';
  return withRecommendationAccount(
    undefined,
    async (client): Promise<CatalogRecommendedConnectorsListResult> => {
      requireOperation(client, method);
      return CatalogRecommendedConnectorsListResultSchema.parse(
        await client.query(method, params),
      );
    },
  );
}

export async function dismissRecommendedConnector(
  accountKey: string,
  params: z.output<typeof CatalogRecommendedConnectorsDismissParamsSchema>,
): Promise<CatalogRecommendedConnectorsDismissResult> {
  const method = 'core.catalog.recommendedConnectors.dismiss';
  const { value } = await withRecommendationAccount(
    accountKey,
    async (client): Promise<CatalogRecommendedConnectorsDismissResult> => {
      requireOperation(client, method);
      return CatalogRecommendedConnectorsDismissResultSchema.parse(
        await client.instruction(method, params),
      );
    },
  );
  return value;
}

/**
 * A member's own Hide of a suggested Bot (CAN-9818, rule A): sent only with
 * the credential of `accountId`, the account the member's list was read for.
 */
export async function hideSuggestedBot(
  accountId: string,
  params: z.output<typeof CatalogSuggestedBotsHideParamsSchema>,
): Promise<CatalogSuggestedBotsHideResult> {
  const method = 'core.catalog.suggestedBots.hide';
  const { value } = await withRecommendationAccount(
    undefined,
    async (client): Promise<CatalogSuggestedBotsHideResult> => {
      requireOperation(client, method);
      return CatalogSuggestedBotsHideResultSchema.parse(
        await client.instruction(method, params),
      );
    },
    accountId,
  );
  return value;
}

async function readRecommendedConnectorCandidates(
  params: CatalogRecommendedConnectorCandidatesParams,
): Promise<CatalogRecommendedConnectorCandidatesResult> {
  const candidatesMethod = 'core.catalog.recommendedConnectors.candidates';
  return CatalogRecommendedConnectorCandidatesResultSchema.parse(
    await readSettingsInDaemon(candidatesMethod, params, () =>
      withWebCoreClient(async (client) => {
        requireOperation(client, candidatesMethod);
        return client.query(candidatesMethod, params);
      }),
    ),
  );
}

export function createWebCoreOrganizationDefaultsSettingsCalls(): OrganizationDefaultsSettingsCalls {
  return {
    candidates: ({ organizationId, ...page }) =>
      readRecommendedConnectorCandidates({
        ...page,
        scope: { kind: 'organization', organizationId },
      }),
    recommendedConnectors: async (params) => {
      const listMethod = 'core.catalog.recommendedConnectors.organization.list';
      return CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await readSettingsInDaemon(listMethod, params, () =>
          withWebCoreClient(async (client) => {
            requireOperation(client, listMethod);
            return client.query(listMethod, params);
          }),
        ),
      );
    },
    updateRecommendedConnectorProjects: async ({ idempotencyKey, ...params }) =>
      CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
        await writeSettingsInDaemon(
          'core.catalog.recommendedConnectors.projects.update',
          { ...params, _meta: { idempotencyKey } },
        ),
      ),
    read: async (organizationId) => {
      const method = 'core.catalog.organizationDefaults.get';
      return CatalogOrganizationDefaultsGetResultSchema.parse(
        await readSettingsInDaemon(method, { organizationId }, () =>
          withWebCoreClient(async (client) => {
            requireOperation(client, method);
            return client.query(method, { organizationId });
          }),
        ),
      );
    },
    update: ({
      organizationId,
      expectedRevision,
      items,
      connectors,
      recommendedConnectors,
      suggestedBots,
      idempotencyKey,
    }) =>
      writeSettingsInDaemon('core.catalog.organizationDefaults.update', {
        organizationId,
        expectedRevision,
        items: [...items],
        ...(connectors === undefined ? {} : { connectors: [...connectors] }),
        ...(recommendedConnectors === undefined
          ? {}
          : { recommendedConnectors: [...recommendedConnectors] }),
        ...(suggestedBots === undefined
          ? {}
          : { suggestedBots: [...suggestedBots] }),
        _meta: { idempotencyKey },
      }).then((raw) =>
        CatalogOrganizationDefaultsUpdateResultSchema.parse(raw),
      ),
  };
}

/**
 * The shared project setup panel's calls (CAN-6239), as the organization
 * defaults calls above: `core.catalog.projectSetup.get` and `.update` as the
 * signed-in account, refusals left as the web core's `CanopyClientError`.
 */
export interface ProjectSetupSettingsCalls {
  candidates(
    input: CandidatePage & { projectId: string },
  ): Promise<CatalogRecommendedConnectorCandidatesResult>;
  read(projectId: string): Promise<CatalogProjectSetupGetResult>;
  update(input: {
    readonly projectId: string;
    readonly expectedRevision: number;
    readonly added: readonly CapabilitySetupItemRef[];
    readonly removed: readonly CapabilitySetupItemRef[];
    readonly dismissedRecommendations: readonly string[];
    /**
     * The project's connections and tool limits (CAN-6246, CAN-6248);
     * absent leaves them unchanged.
     */
    readonly connectors?: StoredProjectConnectorSetup;
    /** Recommended catalog connectors (CAN-8460); absent leaves them unchanged. */
    readonly recommendedConnectors?: StoredProjectRecommendedConnectorSetup;
    readonly idempotencyKey: string;
  }): Promise<CatalogProjectSetupGetResult>;
}

export function createWebCoreProjectSetupSettingsCalls(): ProjectSetupSettingsCalls {
  return {
    candidates: ({ projectId, ...page }) =>
      readRecommendedConnectorCandidates({
        ...page,
        scope: { kind: 'project', projectId },
      }),
    read: async (projectId) => {
      const method = 'core.catalog.projectSetup.get';
      return CatalogProjectSetupGetResultSchema.parse(
        await readSettingsInDaemon(method, { projectId }, () =>
          withWebCoreClient(async (client) => {
            requireOperation(client, method);
            return client.query(method, { projectId });
          }),
        ),
      );
    },
    update: ({
      idempotencyKey,
      added,
      removed,
      dismissedRecommendations,
      ...input
    }) =>
      writeSettingsInDaemon('core.catalog.projectSetup.update', {
        ...input,
        added: [...added],
        removed: [...removed],
        dismissedRecommendations: [...dismissedRecommendations],
        ...(input.recommendedConnectors === undefined
          ? {}
          : {
              recommendedConnectors: {
                added: [...input.recommendedConnectors.added],
                removed: [...input.recommendedConnectors.removed],
              },
            }),
        _meta: { idempotencyKey },
      }).then((raw) => CatalogProjectSetupUpdateResultSchema.parse(raw)),
  };
}

const ORGANIZATION_TRANSCRIPT_DEFINITIONS = {
  queries: composeCanopyQueryRegistries(
    CORE_TRANSPORT_QUERY_DEFINITIONS,
    CORE_ORGANIZATION_TRANSCRIPT_QUERIES,
  ),
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_ORGANIZATION_TRANSCRIPT_INSTRUCTIONS,
  ),
  streams: {},
};

type OrganizationTranscriptClient = CanopyClient<
  (typeof ORGANIZATION_TRANSCRIPT_DEFINITIONS)['queries'],
  (typeof ORGANIZATION_TRANSCRIPT_DEFINITIONS)['instructions']
>;

/** As {@link withWebCoreClient}, over the organization transcript operations. */
async function withOrganizationTranscriptClient<T>(
  method: string,
  call: (client: OrganizationTranscriptClient) => Promise<T>,
): Promise<T> {
  // Not behind the cloud chats flag: the web core gates these calls itself.
  const binding = {
    ...desktopWebCoreBindingOptions(),
    isEnabled: (): boolean => true,
  };
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const client: OrganizationTranscriptClient = await createCanopyClient({
    connection: await connectWebCore(binding, signal),
    clientName: 'canopy-desktop-organization-transcripts',
    clientVersion: app.getVersion(),
    definitions: ORGANIZATION_TRANSCRIPT_DEFINITIONS,
    signal,
  });
  try {
    if (!client.manifest.has('operations', method))
      throw new CanopyClientError({
        kind: 'capability_unavailable',
        message: `The web core does not serve ${method}.`,
        retry: { kind: 'never' },
      });
    return await call(client);
  } finally {
    await client.close();
  }
}

/**
 * The organization Transcripts pages' calls: `core.organizationTranscripts.*`
 * as the signed-in account, refusals left as the web core's
 * `CanopyClientError`. Owners only; every call reauthorizes on the server.
 */
export interface OrganizationTranscriptSettingsCalls {
  sessions(
    params: OrgTranscriptSessionsListParams,
  ): Promise<OrgTranscriptSessionsListResult>;
  session(
    params: OrgTranscriptSessionGetParams,
  ): Promise<OrgTranscriptSessionGetResult>;
  exports(
    params: OrgTranscriptExportsListParams,
  ): Promise<OrgTranscriptExportsListResult>;
  estimate(
    params: OrgTranscriptExportRequestParams,
  ): Promise<OrgTranscriptExportEstimateResult>;
  accessEvents(
    params: OrgTranscriptAccessEventsListParams,
  ): Promise<OrgTranscriptAccessEventsListResult>;
  createExport(
    params: OrgTranscriptExportRequestParams,
    idempotencyKey: string,
  ): Promise<OrgTranscriptExport>;
  deleteExport(
    params: Omit<OrgTranscriptExportDeleteParams, '_meta'>,
    idempotencyKey: string,
  ): Promise<OrgTranscriptExport>;
}

export function createWebCoreOrganizationTranscriptSettingsCalls(): OrganizationTranscriptSettingsCalls {
  const SESSIONS = 'core.organizationTranscripts.sessions.list';
  const SESSION = 'core.organizationTranscripts.session.get';
  const EXPORTS = 'core.organizationTranscripts.exports.list';
  const ESTIMATE = 'core.organizationTranscripts.exports.estimate';
  const ACCESS = 'core.organizationTranscripts.accessEvents.list';
  const CREATE = 'core.organizationTranscripts.exports.create';
  const DELETE = 'core.organizationTranscripts.exports.delete';
  return {
    sessions: (params) =>
      withOrganizationTranscriptClient(SESSIONS, async (client) =>
        OrgTranscriptSessionsListResultSchema.parse(
          await client.query(SESSIONS, params),
        ),
      ),
    session: (params) =>
      withOrganizationTranscriptClient(SESSION, async (client) =>
        OrgTranscriptSessionGetResultSchema.parse(
          await client.query(SESSION, params),
        ),
      ),
    exports: (params) =>
      withOrganizationTranscriptClient(EXPORTS, async (client) =>
        OrgTranscriptExportsListResultSchema.parse(
          await client.query(EXPORTS, params),
        ),
      ),
    estimate: (params) =>
      withOrganizationTranscriptClient(ESTIMATE, async (client) =>
        OrgTranscriptExportEstimateResultSchema.parse(
          await client.query(ESTIMATE, params),
        ),
      ),
    accessEvents: (params) =>
      withOrganizationTranscriptClient(ACCESS, async (client) =>
        OrgTranscriptAccessEventsListResultSchema.parse(
          await client.query(ACCESS, params),
        ),
      ),
    createExport: (params, idempotencyKey) =>
      withOrganizationTranscriptClient(CREATE, async (client) =>
        OrgTranscriptExportSchema.parse(
          await client.instruction(CREATE, {
            ...params,
            _meta: { idempotencyKey },
          }),
        ),
      ),
    deleteExport: (params, idempotencyKey) =>
      withOrganizationTranscriptClient(DELETE, async (client) =>
        OrgTranscriptExportSchema.parse(
          await client.instruction(DELETE, {
            ...params,
            _meta: { idempotencyKey },
          }),
        ),
      ),
  };
}
