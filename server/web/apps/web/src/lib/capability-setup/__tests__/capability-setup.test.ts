/**
 * Organization skills and plugins for every project (CAN-6236, CAN-6237,
 * CAN-6238). The web core serves an organization's defaults and each
 * organization project's own setup, and every reader (desktop sessions, cloud
 * chats, the settings pages) trusts what these operations answer. The test
 * drives the four operations through their web core handlers over an
 * in-memory store: who may read and write, the revision compare-and-set,
 * keyed replays, item validation, and the resolution
 * `added ∪ (defaults − removed)`. A break here lets a member change the
 * team's setup, loses an admin's change, or loads a removed item everywhere.
 *
 * Cloud chats read the same defaults (CAN-6237, web): a chat in a workspace
 * the organization owns inherits them beside the workspace's own, as refs
 * owned by the organization, picks up a change on its next turn, and loses an
 * organization pick the defaults no longer hold; a Personal workspace is
 * unchanged, and pruning an unavailable organization ref leaves a person's
 * own ref of the same item. A managed write that resends an organization
 * default without its owner keeps it the organization's, an item withdrawn
 * without a revision change makes a bundle that carries it stale, and a chat
 * from before overrides gains a new organization default.
 *
 * Organization connections (CAN-6246, CAN-6248) sit beside the other items:
 * an admin names the organization's own connections as defaults or project
 * additions, and limits a connection's tools in one project. A writer from
 * before connectors (no `connectors` field) must never drop them, and another
 * organization's or a person's connection must never be accepted. A break
 * here shares a connection with the wrong project or silently unshares it.
 */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({
    kind: 'user',
    key: 'member',
  }),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
let mockCandidatesStore: RecommendedConnectorCandidatesStore;
jest.mock('@/lib/capability-setup/prisma-store', () => ({
  get prismaCapabilitySetupStore() {
    return mockCandidatesStore;
  },
  createPrismaCapabilitySetupStore: () => ({}),
}));
jest.mock('@/lib/web-core/idempotency', () => {
  const outcomes = new Map<string, unknown>();
  const keyed = async (
    session: { principalId: string },
    operation: { name: string },
    key: string,
    _params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => {
    const id = `${session.principalId}\0${operation.name}\0${key}`;
    if (outcomes.has(id)) return outcomes.get(id);
    const outcome = await run({});
    outcomes.set(id, outcome);
    return outcome;
  };
  return {
    withTransactionalIdempotency: keyed,
    withIdempotency: async (
      session: { principalId: string },
      operation: { name: string },
      key: string,
      _params: unknown,
      run: () => Promise<unknown>,
    ) => {
      const id = `${session.principalId}\0${operation.name}\0${key}`;
      if (outcomes.has(id)) return outcomes.get(id);
      const outcome = await run();
      outcomes.set(id, outcome);
      return outcome;
    },
  };
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CatalogOrganizationDefaultsGetResultSchema,
  CatalogOrganizationDefaultsUpdateResultSchema,
  CatalogProjectSetupGetResultSchema,
  CatalogProjectSetupUpdateResultSchema,
  type StoredProjectCapabilitySetup,
} from '@canopy/protocol/canopy-core';
import {
  setCapabilitySetupStoreForTests,
  WEB_CORE_CAPABILITY_SETUP_HANDLERS,
} from '@/lib/web-core/catalogs/capability-setup';
import type { WebCoreSession } from '@/lib/web-core/connections';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  carriesWithdrawnOrganizationRefs,
  chatDefaultPluginSelections,
  effectivePluginSelections,
  legacyChatPluginSelectionOverrides,
  organizationDefaultsBehind,
  selectionsOfUnavailableRecords,
  splitPluginSelections,
  subtractPluginSelections,
  withOnlyAllowedOrganizationOverrides,
  withSelectionOwnersRestored,
} from '@/lib/capabilities/plugin-selection-overrides';
import type { Prisma } from '../../../../generated/client';
import { readOrganizationCapabilityLayer } from '../organization-layer';
import { CapabilitySetupSuggestedBotItemSchema } from '@canopy/protocol/canopy-core';
import type {
  CapabilitySetupStore,
  ConnectorRecord,
  RecommendedCatalogServer,
  RecommendedConnectorCandidatesStore,
  OrganizationItemRecord,
} from '../service';
import {
  capabilitySetupDigestInput,
  getOrganizationCapabilityDefaults,
  OrganizationDefaultsUpdateReceiptSchema,
  organizationDefaultsUpdateResult,
  updateOrganizationCapabilityDefaults,
} from '../service';
import {
  CanopyJsonValueSchema,
  isBoundedCanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import {
  CatalogOrganizationRecommendedConnectorsListResultSchema,
  CatalogRecommendedConnectorCandidatesResultSchema,
  CatalogRecommendedConnectorProjectsUpdateResultSchema,
  CatalogRecommendedConnectorsListResultSchema,
  type RecommendedConnectorScope,
} from '@canopy/protocol/canopy-core';
import type { McpConnectionStatusRow } from '@/lib/mcp-connections/service';
import {
  recommendationsLeaving,
  type RecommendedConnectorsStore,
  type RecommendationDismissal,
} from '../recommended-connectors';
import {
  WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS,
  setOrganizationRecommendedConnectorsStoreForTests,
  setRecommendedConnectorsStoreForTests,
} from '@/lib/web-core/catalogs/recommended-connectors';
import {
  OrganizationRecommendedConnectorError,
  withOrganizationRecommendationWriteGate,
  type OrganizationRecommendedConnectorProjectRow,
  type OrganizationRecommendedConnectorsStore,
} from '../organization-recommended-connectors';
import type { RecommendationsLeavingScope } from '../recommended-connectors';

const ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000aa' };
const OTHER_ORG_ID = 2;
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const OTHER_PROJECT = '00000000-0000-4000-8000-0000000000b2';
const ADMIN = 10;
const MEMBER = 11;
const STRANGER = 12;
/** A plain member who administers the project because they created it. */
const CREATOR = 13;
const OWNER = 14;

const skill = (id: string) => ({ kind: 'skill' as const, id });
const REVIEW = skill('00000000-0000-4000-8000-00000000c001');
const STYLE = skill('00000000-0000-4000-8000-00000000c002');
const FOREIGN = skill('00000000-0000-4000-8000-00000000c003');
const RECOMMENDED = {
  kind: 'marketplacePlugin' as const,
  ref: {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/plugins' },
    plugin_name: 'lint',
  },
};

let records: OrganizationItemRecord[] = [];

const connector = (id: string) => ({ kind: 'connector' as const, id });
const SLACK = connector('00000000-0000-4000-8000-00000000d001');
const LINEAR = connector('00000000-0000-4000-8000-00000000d002');
const OTHER_ORG_SLACK = connector('00000000-0000-4000-8000-00000000d003');
const PERSONAL_SLACK = connector('00000000-0000-4000-8000-00000000d004');
/** People the shared connections use rule lets use the project's. */
const sharedConnectionUsers = new Set<number>();
const connectorRecords: ConnectorRecord[] = [
  {
    id: SLACK.id,
    name: 'Acme Slack',
    serverKey: 'slack',
    configId: 'default',
    identityKind: 'bot',
    status: 'connected',
    ownerOrganizationId: ORG.id,
    connectedByName: 'Dana Chen',
  },
  {
    id: LINEAR.id,
    name: 'Linear',
    serverKey: 'linear',
    configId: 'default',
    identityKind: 'user',
    status: 'needsSignIn',
    ownerOrganizationId: ORG.id,
    connectedByName: null,
  },
  {
    id: OTHER_ORG_SLACK.id,
    name: 'Globex Slack',
    serverKey: 'slack',
    configId: 'default',
    identityKind: 'bot',
    status: 'connected',
    ownerOrganizationId: OTHER_ORG_ID,
  },
  {
    id: PERSONAL_SLACK.id,
    name: 'My Slack',
    serverKey: 'slack',
    configId: 'default',
    identityKind: 'user',
    status: 'connected',
    ownerOrganizationId: null,
  },
];

/** Bots shared with the whole of each organization (CAN-9817). */
const DESIGN_BOT = '00000000-0000-4000-8000-00000000e001';
const TRIAGE_BOT = '00000000-0000-4000-8000-00000000e002';
const TEAM_BOT = '00000000-0000-4000-8000-00000000e003';
let orgBots: Array<{
  id: string;
  name: string;
  description: string | null;
  contentHash: string;
  /** The organization the Bot is shared with; null for a person or team. */
  organizationId: number | null;
  /** What the `custom_bots` trigger keeps: one more per audience change. */
  shareVersion: number;
}> = [];
/**
 * Changes who a Bot is shared with the way any server does, older or rolled
 * back, with no prune: the database trigger bumps its share version
 * (rule S). `null` makes it a person's or a team's; `undefined` deletes it.
 */
function moveBot(id: string, organizationId: number | null | undefined) {
  orgBots = orgBots.flatMap((record) =>
    record.id !== id
      ? [record]
      : organizationId === undefined
        ? []
        : [
            {
              ...record,
              organizationId,
              shareVersion: record.shareVersion + 1,
            },
          ],
  );
}
/** The fake `suggested_bot_hides` rows (CAN-9818): member|org|Bot. */
let suggestedBotHides = new Set<string>();
/** The members whose role a write read under a row lock, in order. */
let roleLocks: number[] = [];
/** A member whose demotion committed before the write's role lock. */
let demotedBeforeRoleLock: number | null = null;
/** A member who has since left the organization. */
let departedMember: number | null = null;

let catalog: Array<RecommendedCatalogServer & { brandId: string }> = [];
function memoryStore(): CapabilitySetupStore {
  orgBots = [
    {
      id: DESIGN_BOT,
      name: 'Design Review Bot',
      description: 'Reviews designs',
      contentHash: 'a'.repeat(64),
      organizationId: ORG.id,
      shareVersion: 1,
    },
    {
      id: TRIAGE_BOT,
      name: 'Triage Bot',
      description: null,
      contentHash: 'b'.repeat(64),
      organizationId: ORG.id,
      shareVersion: 1,
    },
    // Shared with another organization, so never ORG's to suggest.
    {
      id: TEAM_BOT,
      name: 'Other Bot',
      description: null,
      contentHash: 'c'.repeat(64),
      organizationId: OTHER_ORG_ID,
      shareVersion: 1,
    },
  ];
  suggestedBotHides = new Set();
  roleLocks = [];
  demotedBeforeRoleLock = null;
  departedMember = null;
  catalog = [
    {
      key: 'slack',
      name: 'Slack',
      logoUrl: 'https://x.test/slack.png',
      desktopOnly: false,
      available: true,
      brandId: 'test-brand',
    },
    {
      key: 'linear',
      name: 'Linear',
      logoUrl: null,
      desktopOnly: false,
      available: true,
      brandId: 'test-brand',
    },
    {
      key: 'inactive',
      name: 'Inactive',
      logoUrl: null,
      desktopOnly: false,
      available: false,
      brandId: 'test-brand',
    },
    {
      key: 'other-brand',
      name: 'Other brand',
      logoUrl: null,
      desktopOnly: false,
      available: true,
      brandId: 'other-brand',
    },
    {
      key: 'desktop',
      name: 'Desktop',
      logoUrl: null,
      desktopOnly: true,
      available: false,
      brandId: 'test-brand',
    },
    {
      key: 'provider',
      name: 'Provider',
      logoUrl: null,
      desktopOnly: true,
      available: false,
      brandId: 'test-brand',
    },
    {
      // A URL the catalog accepts but longer than 512 UTF-16 code units.
      key: 'long-logo',
      name: 'Long logo',
      logoUrl: `https://x.test/${'\u{1F600}'.repeat(300)}.png`,
      desktopOnly: false,
      available: true,
      brandId: 'test-brand',
    },
  ];
  let defaults = {
    items: [] as unknown,
    connectorItems: [] as unknown,
    recommendedConnectorItems: [] as unknown,
    suggestedBotItems: [] as unknown,
    revision: 0,
  };
  const setups = new Map<
    number,
    { setup: unknown; recommendedConnectorSetup: unknown; revision: number }
  >();
  records = [
    {
      ...REVIEW,
      name: 'Review',
      description: 'Reviews',
      ownerOrganizationId: ORG.id,
      sharedByName: 'Dana Chen',
    },
    {
      ...STYLE,
      name: 'Style',
      description: null,
      ownerOrganizationId: ORG.id,
      sharedByName: 'Alex Rivera',
    },
    {
      ...FOREIGN,
      name: 'Foreign',
      description: null,
      ownerOrganizationId: OTHER_ORG_ID,
    },
  ];
  const roleOf = (userId: number) =>
    userId === departedMember
      ? null
      : userId === OWNER
        ? 'OWNER'
        : userId === ADMIN
          ? 'ADMIN'
          : userId === MEMBER || userId === CREATOR
            ? 'MEMBER'
            : null;
  return {
    catalogServers: async (brandId, keys) =>
      catalog
        .filter((record) => keys.includes(record.key))
        .map((record) => ({
          ...record,
          available: record.available && record.brandId === brandId,
        })),
    organization: async (externalId) =>
      externalId === ORG.externalId ? ORG : null,
    role: async (_org, userId) => roleOf(userId),
    lockRole: async (_org, userId) => {
      roleLocks.push(userId);
      return userId === demotedBeforeRoleLock ? 'MEMBER' : roleOf(userId);
    },
    projectAccess: async (userId, projectId) => {
      if (userId === STRANGER) return null;
      const trackedWorkspaceId =
        projectId === PROJECT ? 100 : projectId === OTHER_PROJECT ? 101 : null;
      if (trackedWorkspaceId === null) return null;
      return {
        trackedWorkspaceId,
        projectExternalId: projectId,
        organization: ORG,
        canRead: true,
        canEdit: userId === ADMIN || userId === CREATOR,
      };
    },
    readDefaults: async () => defaults,
    writeDefaults: async (_org, written, expected) => {
      if (expected !== defaults.revision) return { ok: false };
      defaults = {
        items: JSON.parse(JSON.stringify(written.items)),
        connectorItems: JSON.parse(JSON.stringify(written.connectorItems)),
        recommendedConnectorItems: written.recommendedConnectorItems,
        suggestedBotItems: JSON.parse(
          JSON.stringify(written.suggestedBotItems),
        ),
        revision: expected + 1,
      };
      return { ok: true, revision: defaults.revision };
    },
    // A member's hides (CAN-9818): one row per member, organization and Bot
    // however often it is set, as the unique key keeps it; an id no Bot has
    // sets nothing. A deleted Bot's hides go with it (cascade).
    suggestedBotHides: async (userId, organizationId, botIds) =>
      botIds.filter(
        (botId) =>
          suggestedBotHides.has(`${userId}|${organizationId}|${botId}`) &&
          orgBots.some((record) => record.id === botId),
      ),
    setSuggestedBotHide: async (userId, organizationId, botId, hidden) => {
      const key = `${userId}|${organizationId}|${botId}`;
      if (!hidden) suggestedBotHides.delete(key);
      else if (orgBots.some((record) => record.id === botId))
        suggestedBotHides.add(key);
    },
    // One statement decides access and visibility (rule K): only a caller
    // who is a member when the Bots are read, and for candidates an owner or
    // admin, sees any; a ref matches only at its share version (rule S).
    organizationBots: async (organizationId, viewer, refs) =>
      orgBots
        .filter(
          (bot) =>
            bot.organizationId === organizationId &&
            (viewer.editor
              ? ['OWNER', 'ADMIN'].includes(roleOf(viewer.userId) ?? '')
              : roleOf(viewer.userId) !== null) &&
            (refs === undefined ||
              refs.some(
                (ref) =>
                  ref.botId === bot.id && ref.shareVersion === bot.shareVersion,
              )),
        )
        .map(({ id, name, description, contentHash, shareVersion }) => ({
          id,
          name,
          description,
          contentHash,
          shareVersion,
        })),
    readProjectSetup: async (id) =>
      setups.get(id) ?? {
        setup: null,
        recommendedConnectorSetup: { added: [], removed: [] },
        revision: 0,
      },
    writeProjectSetup: async (
      id,
      setup: StoredProjectCapabilitySetup,
      expected,
      recommendedConnectorSetup,
    ) => {
      const current = setups.get(id) ?? {
        setup: null,
        recommendedConnectorSetup: { added: [], removed: [] },
        revision: 0,
      };
      if (current.revision !== expected) return { ok: false };
      setups.set(id, {
        setup: JSON.parse(JSON.stringify(setup)),
        recommendedConnectorSetup,
        revision: expected + 1,
      });
      return { ok: true, revision: expected + 1 };
    },
    items: async (refs) =>
      records.filter((record) =>
        refs.some((ref) => ref.kind === record.kind && ref.id === record.id),
      ),
    ownedItems: async (organizationId) =>
      records.filter((record) => record.ownerOrganizationId === organizationId),
    connections: async (ids) =>
      connectorRecords.filter((record) => ids.includes(record.id)),
    ownedConnections: async (organizationId) =>
      connectorRecords.filter(
        (record) => record.ownerOrganizationId === organizationId,
      ),
    // The shared connections use rule (CAN-6247): a direct or team grant.
    canUseSharedConnections: async (userId) =>
      sharedConnectionUsers.has(userId),
  };
}

function session(userId: number): WebCoreSession {
  return {
    brandId: 'test-brand',
    principalId: `user:${userId}`,
    user: { id: userId, isAnonymous: false },
  } as unknown as WebCoreSession;
}

function guestSession(userId: number): WebCoreSession {
  const signedIn = session(userId);
  return { ...signedIn, user: { ...signedIn.user, isAnonymous: true } };
}

type Name =
  | 'core.catalog.organizationDefaults.get'
  | 'core.catalog.organizationDefaults.update'
  | 'core.catalog.projectSetup.get'
  | 'core.catalog.projectSetup.update'
  | 'core.catalog.suggestedBots.hide';

async function handle(name: Name, userId: number, params: unknown) {
  const operation = WEB_CORE_CAPABILITY_SETUP_HANDLERS[name];
  if (!operation) throw new Error(`no handler for ${name}`);
  return operation.handle({ session: session(userId), params });
}

const defaultsGet = async (userId: number, params: unknown) =>
  CatalogOrganizationDefaultsGetResultSchema.parse(
    await handle('core.catalog.organizationDefaults.get', userId, params),
  );
const defaultsUpdate = async (userId: number, params: unknown) =>
  CatalogOrganizationDefaultsUpdateResultSchema.parse(
    await handle('core.catalog.organizationDefaults.update', userId, params),
  );
const setupGet = async (userId: number, params: unknown) =>
  CatalogProjectSetupGetResultSchema.parse(
    await handle('core.catalog.projectSetup.get', userId, params),
  );
const setupUpdate = async (userId: number, params: unknown) =>
  CatalogProjectSetupUpdateResultSchema.parse(
    await handle('core.catalog.projectSetup.update', userId, params),
  );

async function refusal(
  name: Name,
  userId: number,
  params: unknown,
): Promise<{ kind: string; code?: string }> {
  try {
    await handle(name, userId, params);
  } catch (error) {
    const payload = (error as { payload?: { kind: string; code?: string } })
      .payload;
    if (payload) return payload;
    throw error;
  }
  throw new Error(`${name} did not refuse`);
}

const meta = (key: string) => ({ idempotencyKey: key });

let store: CapabilitySetupStore;
beforeEach(() => {
  store = memoryStore();
  setCapabilitySetupStoreForTests(store);
});
afterAll(() => setCapabilitySetupStoreForTests(null));

describe('member recommended connectors (CAN-8460)', () => {
  const ref = (serverKey: string) => ({
    kind: 'recommendedConnector' as const,
    serverKey,
  });
  let dismissals: Array<RecommendationDismissal & { userId: number }>;
  let accounts: McpConnectionStatusRow[];
  let memberStore: RecommendedConnectorsStore;
  let previousSharedConnectionUsers: number[];
  let locks: number[];
  const organizationScope: RecommendedConnectorScope = {
    kind: 'organization',
    organizationId: ORG.externalId,
  };
  const projectScope: RecommendedConnectorScope = {
    kind: 'project',
    projectId: PROJECT,
  };

  async function memberCall(
    name:
      | 'core.catalog.recommendedConnectors.list'
      | 'core.catalog.recommendedConnectors.dismiss',
    params: unknown,
    userId = MEMBER,
  ): Promise<unknown> {
    const operation = WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS[name];
    if (!operation) throw new Error(`no handler for ${name}`);
    return operation.handle({ session: session(userId), params });
  }
  async function list(
    params: { organizationId?: string; projectId?: string } = {},
    userId = MEMBER,
  ) {
    return CatalogRecommendedConnectorsListResultSchema.parse(
      await memberCall(
        'core.catalog.recommendedConnectors.list',
        params,
        userId,
      ),
    );
  }
  const dismiss = (
    scope: RecommendedConnectorScope,
    serverKey: string,
    dismissed = true,
    key = `member-${JSON.stringify(scope)}-${serverKey}-${dismissed}`,
    userId = MEMBER,
  ) =>
    memberCall(
      'core.catalog.recommendedConnectors.dismiss',
      { scope, serverKey, dismissed, _meta: meta(key) },
      userId,
    );

  beforeEach(() => {
    dismissals = [];
    accounts = [];
    locks = [];
    previousSharedConnectionUsers = [...sharedConnectionUsers];
    sharedConnectionUsers.add(MEMBER);
    memberStore = {
      setup: store,
      organizations: async (userId) =>
        userId === STRANGER ? [] : [{ ...ORG, name: 'Acme' }],
      projects: async (userId, organizationIds, projectExternalId) =>
        organizationIds.includes(ORG.id) &&
        sharedConnectionUsers.has(userId) &&
        (projectExternalId === undefined || projectExternalId === PROJECT)
          ? [
              {
                trackedWorkspaceId: 100,
                externalId: PROJECT,
                name: 'Project',
                organizationId: ORG.id,
              },
            ]
          : [],
      lockScope: async (organizationId) => {
        locks.push(organizationId);
      },
      accounts: async () => accounts,
      accountEligible: async (brand, requestBrand) =>
        brand !== null && brand === requestBrand,
      dismissals: async (userId) =>
        dismissals.filter((row) => row.userId === userId),
      setDismissal: async (userId, scope) => {
        if (
          !dismissals.some(
            (row) =>
              row.userId === userId &&
              row.organizationId === scope.organizationId &&
              row.scopeKey === scope.scopeKey &&
              row.serverKey === scope.serverKey,
          )
        )
          dismissals.push({ ...scope, userId });
      },
      clearDismissal: async (userId, scope, serverKey) => {
        const scopeKey =
          scope.kind === 'organization'
            ? 'organization'
            : `project:${scope.projectId}`;
        dismissals = dismissals.filter(
          (row) =>
            !(
              row.userId === userId &&
              row.scopeKey === scopeKey &&
              row.serverKey === serverKey &&
              (scope.kind !== 'organization' ||
                scope.organizationId === ORG.externalId)
            ),
        );
      },
    };
    setRecommendedConnectorsStoreForTests(memberStore);
  });
  afterEach(() => {
    setRecommendedConnectorsStoreForTests(null);
    sharedConnectionUsers.clear();
    for (const userId of previousSharedConnectionUsers)
      sharedConnectionUsers.add(userId);
  });

  async function seed(
    org = ['slack'],
    added = ['linear'],
    removed: string[] = [],
  ): Promise<void> {
    await store.writeDefaults(
      ORG.id,
      {
        items: [],
        connectorItems: [],
        recommendedConnectorItems: org.map(ref),
        suggestedBotItems: [],
      },
      0,
      ADMIN,
    );
    await store.writeProjectSetup(
      100,
      { version: 1, added: [], removed: [], dismissedRecommendations: [] },
      0,
      { added: added.map(ref), removed: removed.map(ref) },
    );
  }

  it('reports organization and project scopes and every account state with brand refusal precedence', async () => {
    await seed();
    const account = (
      id: string,
      status: McpConnectionStatusRow['status'],
      enabled = true,
      brandExternalId: string | null = 'test-brand',
    ): McpConnectionStatusRow => ({
      id,
      kind: 'CURATED',
      serverKey: 'slack',
      configId: id,
      status,
      enabled,
      brandExternalId,
      label: null,
      displayName: 'Account',
      isDefault: id === 'a',
    });
    accounts = [
      account('a', 'CONNECTED'),
      account('b', 'REAUTH_REQUIRED'),
      account('c', 'PENDING'),
      account('d', 'DISCONNECTED'),
      account('e', 'CONNECTED', false, null),
      account('f', 'CONNECTED', true, 'delisted-brand'),
      account('g', 'REAUTH_REQUIRED', true, null),
    ];
    const result = await list();
    expect(result.items.map((item) => [item.serverKey, item.scopes])).toEqual([
      [
        'linear',
        [
          {
            kind: 'project',
            projectId: PROJECT,
            projectName: 'Project',
            organizationId: ORG.externalId,
            dismissed: false,
          },
        ],
      ],
      [
        'slack',
        [
          {
            kind: 'organization',
            organizationId: ORG.externalId,
            organizationName: 'Acme',
            dismissed: false,
          },
        ],
      ],
    ]);
    expect(
      result.items[1]?.accounts.map((row) => [
        row.connectionId,
        row.state,
        row.label,
      ]),
    ).toEqual([
      ['a', 'connected', 'Account'],
      ['b', 'needsSignIn', 'Account'],
      ['c', 'needsSignIn', 'Account'],
      ['d', 'needsSignIn', 'Account'],
      ['e', 'disabled', 'Account'],
      ['f', 'unavailable', 'Account'],
      ['g', 'unavailable', 'Account'],
    ]);
    expect(result.items[1]?.hasUsableAccount).toBe(true);
    expect(result.items[0]?.hasUsableAccount).toBe(false);
    accounts = accounts.filter((row) => row.id !== 'a');
    expect((await list()).items[1]?.hasUsableAccount).toBe(false);
  });

  it('keeps listed desktop-only recommendations actionable without a usable hosted account', async () => {
    await seed(['desktop', 'inactive', 'other-brand'], []);
    accounts = [
      {
        id: 'old-desktop-account',
        kind: 'CURATED',
        serverKey: 'desktop',
        configId: 'default',
        status: 'CONNECTED',
        enabled: true,
        brandExternalId: 'test-brand',
        isDefault: true,
        displayName: 'Old desktop account',
        label: null,
      },
    ];

    const result = await list();
    expect(result.items).toEqual([
      expect.objectContaining({
        serverKey: 'desktop',
        desktopOnly: true,
        hasUsableAccount: false,
        accounts: [expect.objectContaining({ state: 'unavailable' })],
        scopes: [
          expect.objectContaining({ kind: 'organization', dismissed: false }),
        ],
      }),
    ]);

    await dismiss(organizationScope, 'desktop');
    expect((await list()).items[0]?.scopes[0]?.dismissed).toBe(true);
  });

  it('stores one dismissal per caller and scope, replays a key, and clears unknown scopes', async () => {
    await seed(['slack'], ['slack']);
    await dismiss(organizationScope, 'slack');
    await dismiss(organizationScope, 'slack');
    await dismiss(organizationScope, 'slack', true, 'member-another-key');
    expect(dismissals).toHaveLength(1);
    expect(
      (await list()).items[0]?.scopes.map((scope) => scope.dismissed),
    ).toEqual([true, false]);
    await dismiss(projectScope, 'slack');
    expect(dismissals).toHaveLength(2);
    expect((await list({}, ADMIN)).items[0]?.scopes[0]?.dismissed).toBe(false);
    await dismiss(organizationScope, 'slack', false);
    expect(dismissals).toHaveLength(1);
    await expect(
      dismiss(
        { kind: 'project', projectId: 'unknown' },
        'slack',
        false,
        'clear-unknown',
      ),
    ).resolves.toMatchObject({ dismissed: false });
    await expect(
      dismiss(
        { kind: 'organization', organizationId: 'unknown' },
        'slack',
        false,
        'clear-unknown-org',
      ),
    ).resolves.toMatchObject({ dismissed: false });
    await expect(
      memberCall('core.catalog.recommendedConnectors.dismiss', {
        scope: organizationScope,
        serverKey: 'slack',
        dismissed: true,
        userId: ADMIN,
        _meta: meta('other-person'),
      }),
    ).rejects.toBeDefined();
  });

  it('omits inaccessible projects, retired keys and other organizations, and suppresses only the project that shares a server', async () => {
    await seed(['slack', 'retired'], ['linear']);
    sharedConnectionUsers.delete(MEMBER);
    expect((await list()).items.map((item) => item.serverKey)).toEqual([
      'slack',
    ]);
    expect((await list({ projectId: PROJECT })).items).toEqual([]);
    sharedConnectionUsers.add(MEMBER);
    await store.writeProjectSetup(
      100,
      {
        version: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: { added: [LINEAR], removed: [], limits: {} },
      },
      1,
      { added: [ref('linear')], removed: [] },
    );
    expect((await list()).items.map((item) => item.serverKey)).toEqual([
      'slack',
    ]);
    expect((await list({ organizationId: 'another-org' })).items).toEqual([]);
    expect((await list({}, STRANGER)).items).toEqual([]);
  });

  it('filters inherited recommendations switched off or shared by the selected project', async () => {
    await seed(['slack', 'linear'], [], ['slack']);
    expect((await list()).items.map((item) => item.serverKey)).toEqual([
      'linear',
      'slack',
    ]);
    expect(
      (await list({ projectId: PROJECT })).items.map((item) => item.serverKey),
    ).toEqual(['linear']);
    await store.writeProjectSetup(
      100,
      {
        version: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: { added: [LINEAR], removed: [], limits: {} },
      },
      1,
      { added: [], removed: [ref('slack')] },
    );
    expect((await list({ projectId: PROJECT })).items).toEqual([]);
    expect((await list()).items).toHaveLength(2);
  });

  it('refuses inaccessible scopes and recommendations not in force but allows inherited project dismissals', async () => {
    await seed();
    await expect(
      dismiss(organizationScope, 'linear', true, 'not-in-force'),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.catalog.recommendedConnectors.notInForce',
      },
    });
    await expect(
      dismiss(projectScope, 'slack', true, 'inherited'),
    ).resolves.toMatchObject({ dismissed: true });
    expect(locks).toEqual([ORG.id, ORG.id]);
    const slackScopes = async (
      params: { projectId?: string } = {},
    ): Promise<unknown> =>
      (await list(params)).items.find((item) => item.serverKey === 'slack')
        ?.scopes;
    // Read back on that project's read; the organization-wide one is untouched.
    expect(await slackScopes({ projectId: PROJECT })).toMatchObject([
      { kind: 'organization', dismissed: true },
    ]);
    expect(await slackScopes()).toMatchObject([
      { kind: 'organization', dismissed: false },
    ]);
    await store.writeProjectSetup(
      100,
      { version: 1, added: [], removed: [], dismissedRecommendations: [] },
      1,
      { added: [ref('linear')], removed: [ref('slack')] },
    );
    await expect(
      dismiss(projectScope, 'slack', true, 'switched-off'),
    ).rejects.toMatchObject({
      payload: { code: 'core.catalog.recommendedConnectors.notInForce' },
    });
    sharedConnectionUsers.delete(MEMBER);
    await expect(
      dismiss(projectScope, 'linear', true, 'no-project-access'),
    ).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.catalog.recommendedConnectors.notFound',
      },
    });
    await expect(
      dismiss(organizationScope, 'slack', true, 'no-membership', STRANGER),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  });

  it('lists usable accounts first so the cap never hides them', async () => {
    await seed(['slack'], []);
    accounts = Array.from(
      { length: 70 },
      (_, index): McpConnectionStatusRow => ({
        id: `acct-${String(index).padStart(2, '0')}`,
        kind: 'CURATED',
        serverKey: 'slack',
        configId: `config-${index}`,
        status: index === 69 ? 'CONNECTED' : 'REAUTH_REQUIRED',
        enabled: true,
        brandExternalId: 'test-brand',
        label: null,
        displayName: 'Account',
        isDefault: false,
      }),
    );
    const [item] = (await list()).items;
    expect(item?.accounts).toHaveLength(64);
    expect(item?.accounts[0]).toMatchObject({
      connectionId: 'acct-69',
      state: 'connected',
    });
    expect(item?.hasUsableAccount).toBe(true);
  });

  it('is available to a signed-in person, not a guest', async () => {
    const operation =
      WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS[
        'core.catalog.recommendedConnectors.list'
      ];
    expect(await operation?.available?.(session(MEMBER))).toBe(true);
    expect(await operation?.available?.(guestSession(MEMBER))).toBe(false);
  });

  it('decides which dismissals a setup write clears', () => {
    const defaults = (before: string[], after: string[]) => ({
      before: before.map(ref),
      after: after.map(ref),
    });
    const project = (before: unknown, after: unknown) => ({
      externalId: PROJECT,
      before,
      after,
    });
    const none = { added: [], removed: [] };
    // Leaving the organization clears it there and in projects inheriting it.
    expect(
      recommendationsLeaving(defaults(['slack', 'jira'], ['jira']), [
        project(none, none),
      ]),
    ).toEqual([
      { scopeKey: 'organization', serverKeys: ['slack'] },
      { scopeKey: `project:${PROJECT}`, serverKeys: ['slack'] },
    ]);
    // A project that still adds it keeps its own Not now.
    const adds = { added: [ref('slack')], removed: [] };
    expect(
      recommendationsLeaving(defaults(['slack'], []), [project(adds, adds)]),
    ).toEqual([{ scopeKey: 'organization', serverKeys: ['slack'] }]);
    // Switching off an inherited one, or dropping an addition, clears only
    // that project.
    expect(
      recommendationsLeaving(defaults(['slack'], ['slack']), [
        project(
          { added: [ref('linear')], removed: [] },
          { added: [], removed: [ref('slack')] },
        ),
      ]),
    ).toEqual([
      { scopeKey: `project:${PROJECT}`, serverKeys: ['slack', 'linear'] },
    ]);
    expect(
      recommendationsLeaving(defaults([], ['slack']), [project(none, none)]),
    ).toEqual([]);
  });

  it('runs the cleanup and dismissal writes in the Prisma store under the organization lock', async () => {
    const {
      createPrismaCapabilitySetupStore,
      createPrismaRecommendedConnectorsStore,
    } = jest.requireActual<typeof import('../prisma-store')>('../prisma-store');
    const calls: unknown[] = [];
    let stored: { defaults: unknown; project: unknown } = {
      defaults: [ref('slack')],
      project: { added: [ref('linear')], removed: [] },
    };
    const tx = {
      $executeRaw: async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        calls.push([
          'lock',
          strings.join('?').includes('_shared') ? 'shared' : 'exclusive',
          values[1],
        ]);
        return 1;
      },
      organizationCapabilityDefaults: {
        findUnique: async () => ({
          recommendedConnectorItems: stored.defaults,
        }),
        updateMany: async (args: {
          data: { recommendedConnectorItems: unknown };
        }) => {
          stored = { ...stored, defaults: args.data.recommendedConnectorItems };
          return { count: 1 };
        },
      },
      trackedWorkspace: {
        findUnique: async () => ({
          externalId: PROJECT,
          ownerOrganizationId: ORG.id,
          recommendedConnectorSetup: stored.project,
        }),
        findMany: async () => [
          { externalId: PROJECT, recommendedConnectorSetup: stored.project },
        ],
        updateMany: async (args: {
          data: { recommendedConnectorSetup: unknown };
        }) => {
          stored = { ...stored, project: args.data.recommendedConnectorSetup };
          return { count: 1 };
        },
      },
      recommendedConnectorDismissal: {
        deleteMany: async (args: unknown) => {
          calls.push(['delete', args]);
          return { count: 0 };
        },
        createMany: async (args: unknown) => {
          calls.push(['create', args]);
          return { count: 1 };
        },
      },
    };
    // A transaction double: only the delegates these writes use.
    const db = tx as unknown as Parameters<
      typeof createPrismaCapabilitySetupStore
    >[0];
    const setupStore = createPrismaCapabilitySetupStore(db);
    await setupStore.writeDefaults(
      ORG.id,
      {
        items: [],
        connectorItems: [],
        recommendedConnectorItems: [],
        suggestedBotItems: [],
      },
      1,
      ADMIN,
    );
    expect(calls).toEqual([
      ['lock', 'exclusive', ORG.id],
      [
        'delete',
        {
          where: {
            organizationId: ORG.id,
            scopeKey: 'organization',
            serverKey: { in: ['slack'] },
          },
        },
      ],
      [
        'delete',
        {
          where: {
            organizationId: ORG.id,
            scopeKey: `project:${PROJECT}`,
            serverKey: { in: ['slack'] },
          },
        },
      ],
    ]);
    calls.length = 0;
    await setupStore.writeProjectSetup(
      100,
      { version: 1, added: [], removed: [], dismissedRecommendations: [] },
      1,
      { added: [], removed: [] },
    );
    expect(calls).toEqual([
      ['lock', 'exclusive', ORG.id],
      [
        'delete',
        {
          where: {
            organizationId: ORG.id,
            scopeKey: `project:${PROJECT}`,
            serverKey: { in: ['linear'] },
          },
        },
      ],
    ]);
    calls.length = 0;
    const memberStore = createPrismaRecommendedConnectorsStore(db);
    await memberStore.lockScope(ORG.id);
    const scope = {
      organizationId: ORG.id,
      scopeKey: 'organization',
      serverKey: 'slack',
    };
    await memberStore.setDismissal(MEMBER, scope, null);
    expect(calls).toEqual([
      ['lock', 'shared', ORG.id],
      [
        'create',
        {
          data: [{ userId: MEMBER, ...scope, trackedWorkspaceId: null }],
          skipDuplicates: true,
        },
      ],
    ]);
  });
});

describe('suggested Bots (CAN-9817)', () => {
  const bot = (botId: string, shareVersion = 1) => ({
    kind: 'suggestedBot' as const,
    botId,
    shareVersion,
  });
  // Readers parse each entry on its own.
  const refsOf = (entries: unknown) =>
    (Array.isArray(entries) ? entries : []).map(
      (entry) => CapabilitySetupSuggestedBotItemSchema.parse(entry).ref,
    );
  const suggest = (
    suggestedBots: unknown,
    expectedRevision: number,
    key: string,
  ) => ({
    organizationId: ORG.externalId,
    expectedRevision,
    items: [],
    suggestedBots,
    _meta: meta(key),
  });

  it('lets owners and admins suggest an org-shared Bot and refuses members', async () => {
    const written = await defaultsUpdate(
      OWNER,
      suggest([bot(DESIGN_BOT), bot(DESIGN_BOT)], 0, 'owner-on'),
    );
    expect(written.suggestedBots?.items).toEqual([
      {
        ref: bot(DESIGN_BOT),
        name: 'Design Review Bot',
        description: 'Reviews designs',
        contentHash: 'a'.repeat(64),
      },
    ]);
    expect(
      refsOf(
        (await defaultsUpdate(ADMIN, suggest([bot(TRIAGE_BOT)], 1, 'admin-on')))
          .suggestedBots?.items,
      ),
    ).toEqual([bot(TRIAGE_BOT)]);
    expect(
      await refusal(
        'core.catalog.organizationDefaults.update',
        MEMBER,
        suggest([bot(DESIGN_BOT)], 2, 'member-on'),
      ),
    ).toMatchObject({ kind: 'permission_denied' });

    // Members read the suggestion; only editors are offered candidates.
    const member = await defaultsGet(MEMBER, {
      organizationId: ORG.externalId,
    });
    expect(refsOf(member.suggestedBots?.items)).toEqual([bot(TRIAGE_BOT)]);
    expect(member.suggestedBots?.candidates).toEqual([]);
    const admin = await defaultsGet(ADMIN, { organizationId: ORG.externalId });
    expect(refsOf(admin.suggestedBots?.candidates)).toEqual([
      bot(DESIGN_BOT),
      bot(TRIAGE_BOT),
    ]);
  });

  it('authorizes the write by the role read under a row lock, so a demotion that commits first refuses it (rule L)', async () => {
    // The unlocked check saw ADMIN; the demotion committed before the write
    // held the membership row (`FOR SHARE`), so the locked read decides.
    demotedBeforeRoleLock = ADMIN;
    expect(
      await refusal(
        'core.catalog.organizationDefaults.update',
        ADMIN,
        suggest([bot(DESIGN_BOT)], 0, 'demoted'),
      ),
    ).toMatchObject({ kind: 'permission_denied' });
    expect(roleLocks).toEqual([ADMIN]);
    expect(
      (await defaultsGet(MEMBER, { organizationId: ORG.externalId }))
        .suggestedBots?.items,
    ).toEqual([]);
    // Still an admin: the write goes through.
    demotedBeforeRoleLock = null;
    await defaultsUpdate(ADMIN, suggest([bot(DESIGN_BOT)], 0, 'kept'));
    expect(roleLocks).toEqual([ADMIN, ADMIN]);
  });

  it('refuses a Bot not shared with the organization, and a writer without the block keeps the suggestions', async () => {
    for (const botId of [TEAM_BOT, '00000000-0000-4000-8000-00000000e0ff'])
      expect(
        await refusal(
          'core.catalog.organizationDefaults.update',
          ADMIN,
          suggest([bot(DESIGN_BOT), bot(botId)], 0, `bad-${botId}`),
        ),
      ).toMatchObject({
        kind: 'invalid_argument',
        code: 'core.catalog.capabilitySetup.invalidItem',
      });
    await defaultsUpdate(ADMIN, suggest([bot(DESIGN_BOT)], 0, 'on'));
    // A writer from before suggestions leaves them as they are.
    const older = await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [REVIEW],
      _meta: meta('older'),
    });
    expect(refsOf(older.suggestedBots?.items)).toEqual([bot(DESIGN_BOT)]);
  });

  it('turning the suggestion off, or stopping the share, removes it for every member', async () => {
    await defaultsUpdate(
      ADMIN,
      suggest([bot(DESIGN_BOT), bot(TRIAGE_BOT)], 0, 'both'),
    );
    const off = await defaultsUpdate(
      ADMIN,
      suggest([bot(TRIAGE_BOT)], 1, 'design-off'),
    );
    expect(refsOf(off.suggestedBots?.items)).toEqual([bot(TRIAGE_BOT)]);
    // Stop sharing: the Bot is no longer the organization's, so no reader is
    // shown it, and an admin can't turn it back on.
    moveBot(TRIAGE_BOT, null);
    expect(
      (await defaultsGet(MEMBER, { organizationId: ORG.externalId }))
        .suggestedBots?.items,
    ).toEqual([]);
    expect(
      await refusal(
        'core.catalog.organizationDefaults.update',
        ADMIN,
        suggest([bot(TRIAGE_BOT)], 2, 'stopped-on'),
      ),
    ).toMatchObject({ code: 'core.catalog.capabilitySetup.invalidItem' });
  });

  it('locks the organization row before the membership row, the order a demotion takes them', async () => {
    const { createPrismaCapabilitySetupStore } =
      jest.requireActual<typeof import('../prisma-store')>('../prisma-store');
    const statements: string[] = [];
    const tx = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        statements.push(strings.join('?').replace(/\s+/g, ' ').trim());
        return statements.length === 1 ? [{ id: ORG.id }] : [{ role: 'ADMIN' }];
      },
    } as unknown as Parameters<typeof createPrismaCapabilitySetupStore>[0];
    expect(
      await createPrismaCapabilitySetupStore(tx).lockRole(ORG.id, ADMIN),
    ).toBe('ADMIN');
    // The first defaults insert takes the organization row's key-share lock
    // for its foreign key; taking it here first keeps every path in the
    // organization → membership order, so a demotion cannot deadlock it.
    expect(statements).toEqual([
      expect.stringMatching(/FROM organizations WHERE id = \? FOR KEY SHARE$/),
      expect.stringMatching(/FROM organization_users .* FOR SHARE$/),
    ]);
  });

  it('a retry answers the write’s revision, with the Bots read live from the defaults still at that revision', async () => {
    const params = suggest([bot(DESIGN_BOT), bot(TRIAGE_BOT)], 0, 'replay');
    const first = await defaultsUpdate(ADMIN, params);
    expect(refsOf(first.suggestedBots?.items)).toEqual([
      bot(DESIGN_BOT),
      bot(TRIAGE_BOT),
    ]);
    // Renamed and one share stopped since: the retry shows what is live.
    moveBot(TRIAGE_BOT, null);
    orgBots = orgBots.map((record) =>
      record.id === DESIGN_BOT ? { ...record, name: 'Renamed Bot' } : record,
    );
    const retried = await defaultsUpdate(ADMIN, params);
    expect(retried.revision).toBe(1);
    expect(retried.suggestedBots?.items).toEqual([
      expect.objectContaining({ ref: bot(DESIGN_BOT), name: 'Renamed Bot' }),
    ]);
    // The caller left the organization: the retry still answers the write's
    // revision, but no Bot detail, id or hash.
    departedMember = ADMIN;
    const departed = await defaultsUpdate(ADMIN, params);
    expect(departed.revision).toBe(1);
    expect(departed.suggestedBots).toBeUndefined();
    const text = JSON.stringify(departed);
    for (const leaked of [
      DESIGN_BOT,
      'Renamed Bot',
      'Reviews designs',
      'a'.repeat(64),
    ])
      expect(text).not.toContain(leaked);
    // A later write moved the defaults on: the block would answer for
    // another revision, so the retry of the first write leaves it out.
    departedMember = null;
    await defaultsUpdate(ADMIN, suggest([bot(DESIGN_BOT)], 1, 'replay-later'));
    const stale = await defaultsUpdate(ADMIN, params);
    expect(stale.revision).toBe(1);
    expect(stale.suggestedBots).toBeUndefined();
  });

  it('stores a receipt without Bot ids and still reads a receipt stored with them (rule R′)', async () => {
    const receipt = await updateOrganizationCapabilityDefaults(
      store,
      ADMIN,
      {
        organizationId: ORG.externalId,
        expectedRevision: 0,
        items: [],
        suggestedBots: [bot(DESIGN_BOT)],
      },
      'test-brand',
    );
    // An older server replays the stored receipt as it is, without checking
    // membership again, so it names no Bot.
    expect(receipt).not.toHaveProperty('suggestedBotIds');
    expect(JSON.stringify(receipt)).not.toContain(DESIGN_BOT);
    expect(
      refsOf(
        (await organizationDefaultsUpdateResult(store, ADMIN, receipt))
          .suggestedBots?.items,
      ),
    ).toEqual([bot(DESIGN_BOT)]);
    // A receipt stored before this change parses; its ids are never echoed.
    const older = OrganizationDefaultsUpdateReceiptSchema.parse({
      ...receipt,
      suggestedBotIds: [TRIAGE_BOT],
    });
    const answer = await organizationDefaultsUpdateResult(store, ADMIN, older);
    expect(answer).not.toHaveProperty('suggestedBotIds');
    expect(refsOf(answer.suggestedBots?.items)).toEqual([bot(DESIGN_BOT)]);
  });

  it('decides access and visibility in the Bot read itself, so a membership revoked after the role check shows no Bot (rule K)', async () => {
    await defaultsUpdate(ADMIN, suggest([bot(DESIGN_BOT)], 0, 'rule-k'));
    const receipt = await updateOrganizationCapabilityDefaults(
      store,
      ADMIN,
      { organizationId: ORG.externalId, expectedRevision: 1, items: [] },
      'test-brand',
    );
    // The role check passes; the membership is revoked before the Bots are
    // read, in a statement of its own.
    const racing: CapabilitySetupStore = {
      ...store,
      role: async (organizationId, userId) => {
        const role = await store.role(organizationId, userId);
        departedMember = userId;
        return role;
      },
    };
    const read = await getOrganizationCapabilityDefaults(
      racing,
      ADMIN,
      ORG.externalId,
      'test-brand',
    );
    departedMember = null;
    const answer = await organizationDefaultsUpdateResult(
      racing,
      ADMIN,
      receipt,
    );
    expect(read.suggestedBots).toEqual({ items: [], candidates: [] });
    expect(answer.suggestedBots?.items ?? []).toEqual([]);
    for (const result of [read, answer]) {
      const text = JSON.stringify(result);
      for (const leaked of [
        DESIGN_BOT,
        TRIAGE_BOT,
        'Design Review Bot',
        'Reviews designs',
        'a'.repeat(64),
      ])
        expect(text).not.toContain(leaked);
    }
  });

  it('reads the Bots in one statement that matches each ref’s share version and joins the caller’s membership, an owner’s or admin’s for candidates (rules K and S)', async () => {
    const { createPrismaCapabilitySetupStore } =
      jest.requireActual<typeof import('../prisma-store')>('../prisma-store');
    const queries: unknown[] = [];
    const tx = {
      customBot: {
        findMany: async ({ where }: { where: unknown }) => {
          queries.push(where);
          return [];
        },
      },
    } as unknown as Parameters<typeof createPrismaCapabilitySetupStore>[0];
    const reader = createPrismaCapabilitySetupStore(tx);
    await reader.organizationBots(ORG.id, { userId: MEMBER }, [
      bot(DESIGN_BOT, 3),
      bot(TRIAGE_BOT),
      bot('not-a-uuid'),
    ]);
    await reader.organizationBots(ORG.id, { userId: ADMIN, editor: true });
    const shared = (users: unknown) => ({
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: ORG.id,
      ownerOrganization: { deletedAt: null, users: { some: users } },
    });
    expect(queries).toEqual([
      {
        ...shared({ userId: MEMBER }),
        OR: [
          { externalId: DESIGN_BOT, shareVersion: 3 },
          { externalId: TRIAGE_BOT, shareVersion: 1 },
        ],
      },
      shared({ userId: ADMIN, role: { in: ['OWNER', 'ADMIN'] } }),
    ]);
  });

  it('accepts an eligible Bot id in uppercase and stores it lowercase', async () => {
    const written = await defaultsUpdate(
      ADMIN,
      suggest([bot(DESIGN_BOT.toUpperCase()), bot(DESIGN_BOT)], 0, 'uppercase'),
    );
    expect(refsOf(written.suggestedBots?.items)).toEqual([bot(DESIGN_BOT)]);
    expect(
      refsOf(
        (await defaultsGet(MEMBER, { organizationId: ORG.externalId }))
          .suggestedBots?.items,
      ),
    ).toEqual([bot(DESIGN_BOT)]);
  });

  it.each([
    ['stops the share', [null]],
    ['moves it to a team and back', [null, ORG.id]],
    ['moves it to another organization and back', [OTHER_ORG_ID, ORG.id]],
    ['stops the share and shares it again', [null, ORG.id]],
    ['deletes the Bot', [undefined]],
  ] as const)(
    'a suggestion lives only as long as the share it was approved under: a server that %s, with no prune, ends it (rule S)',
    async (history, moves: readonly (number | null | undefined)[]) => {
      // Receipts outlive a test, so each history keys its own writes.
      const key = (step: string) => `rule-s-${step}-${history}`;
      const params = suggest([bot(DESIGN_BOT), bot(TRIAGE_BOT)], 0, key('on'));
      await defaultsUpdate(ADMIN, params);
      // Any server, older or rolled back, changes the audience; only the
      // database trigger runs, bumping the share version.
      for (const organizationId of moves) moveBot(DESIGN_BOT, organizationId);
      const live = orgBots.find(
        (record) =>
          record.id === DESIGN_BOT && record.organizationId === ORG.id,
      );

      // Get, a fresh update without the block, and a replay: not suggested.
      const member = await defaultsGet(MEMBER, {
        organizationId: ORG.externalId,
      });
      const admin = await defaultsGet(ADMIN, {
        organizationId: ORG.externalId,
      });
      const replay = await defaultsUpdate(ADMIN, params);
      expect(replay.revision).toBe(1);
      const older = await defaultsUpdate(ADMIN, {
        organizationId: ORG.externalId,
        expectedRevision: 1,
        items: [],
        _meta: meta(key('older-writer')),
      });
      for (const result of [member, admin, replay, older])
        expect(refsOf(result.suggestedBots?.items)).toEqual([bot(TRIAGE_BOT)]);
      // An admin is offered it again only at its new version.
      expect(refsOf(admin.suggestedBots?.candidates)).toEqual(
        live === undefined
          ? [bot(TRIAGE_BOT)]
          : expect.arrayContaining([bot(DESIGN_BOT, live.shareVersion)]),
      );
      // A stale page that echoes the old ref cannot turn it back on.
      expect(
        await refusal(
          'core.catalog.organizationDefaults.update',
          ADMIN,
          suggest([bot(DESIGN_BOT), bot(TRIAGE_BOT)], 2, key('stale')),
        ),
      ).toMatchObject({ code: 'core.catalog.capabilitySetup.invalidItem' });
      if (live === undefined) return;
      // Turning it on again is a new approval at the candidate's version.
      const again = await defaultsUpdate(
        ADMIN,
        suggest(
          [bot(DESIGN_BOT, live.shareVersion), bot(TRIAGE_BOT)],
          2,
          key('again'),
        ),
      );
      expect(refsOf(again.suggestedBots?.items)).toEqual([
        bot(DESIGN_BOT, live.shareVersion),
        bot(TRIAGE_BOT),
      ]);
    },
  );

  it('a name or content edit keeps the share version, so the Bot stays suggested (rule S control)', async () => {
    await defaultsUpdate(ADMIN, suggest([bot(DESIGN_BOT)], 0, 'rule-s-edit'));
    orgBots = orgBots.map((record) =>
      record.id === DESIGN_BOT
        ? { ...record, name: 'Renamed Bot', contentHash: 'e'.repeat(64) }
        : record,
    );
    expect(
      (await defaultsGet(MEMBER, { organizationId: ORG.externalId }))
        .suggestedBots?.items,
    ).toEqual([
      expect.objectContaining({
        ref: bot(DESIGN_BOT),
        name: 'Renamed Bot',
        contentHash: 'e'.repeat(64),
      }),
    ]);
  });

  it('refuses a save that names a Bot at a share version other than its current one (rule S)', async () => {
    for (const shareVersion of [2, 7])
      expect(
        await refusal(
          'core.catalog.organizationDefaults.update',
          ADMIN,
          suggest(
            [bot(TRIAGE_BOT), bot(DESIGN_BOT, shareVersion)],
            0,
            `rule-s-version-${shareVersion}`,
          ),
        ),
      ).toMatchObject({
        kind: 'invalid_argument',
        code: 'core.catalog.capabilitySetup.invalidItem',
      });
    expect(
      (await defaultsGet(MEMBER, { organizationId: ORG.externalId }))
        .suggestedBots?.items,
    ).toEqual([]);
  });

  it('bumps the share version in the database on every change to the four owner columns, whichever server writes (rule S)', () => {
    const migration = readFileSync(
      join(
        __dirname,
        '../../../../prisma/migrations/20261209140000_add_custom_bot_share_version/migration.sql',
      ),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(migration).toContain(
      'ADD COLUMN "share_version" INTEGER NOT NULL DEFAULT 1',
    );
    expect(migration).toMatch(
      /CREATE TRIGGER custom_bot_share_version_bump BEFORE UPDATE ON custom_bots FOR EACH ROW EXECUTE FUNCTION bump_custom_bot_share_version\(\)/,
    );
    for (const column of [
      'owner_type',
      'owner_user_id',
      'owner_organization_team_id',
      'owner_organization_id',
    ])
      expect(migration).toContain(
        `NEW.${column} IS DISTINCT FROM OLD.${column}`,
      );
    // Bumped when the audience changes, kept otherwise: an update never
    // sets it.
    expect(migration).toContain(
      'NEW.share_version := OLD.share_version + 1; ELSE NEW.share_version := OLD.share_version;',
    );
  });

  it('keeps the suggestedBots block within an older reader’s 32,768-character budget at its largest (rule 3)', async () => {
    // Fifty Bots shared with the organization, each with the longest name
    // and description, made of characters JSON escapes; twenty suggested.
    const escaped = '"\u0001'.repeat(100);
    const ids = Array.from(
      { length: 50 },
      (_, index) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    orgBots = ids.map((id) => ({
      id,
      name: escaped,
      description: escaped,
      contentHash: 'd'.repeat(64),
      organizationId: ORG.id,
      shareVersion: 1,
    }));
    const suggested = ids.slice(0, 20).map((id) => bot(id));
    const written = await defaultsUpdate(
      ADMIN,
      suggest(suggested, 0, 'largest'),
    );
    const read = await defaultsGet(ADMIN, { organizationId: ORG.externalId });
    for (const result of [written, read]) {
      expect(refsOf(result.suggestedBots?.items)).toEqual(suggested);
      expect(isBoundedCanopyJsonValue(result.suggestedBots)).toBe(true);
    }
    // Candidates are offered as far as the budget allows.
    expect(read.suggestedBots?.candidates.length).toBeGreaterThan(0);
    // A desktop from before suggestions reads the block as unknown JSON.
    expect(
      CatalogOrganizationDefaultsGetResultSchema.omit({ suggestedBots: true })
        .catchall(CanopyJsonValueSchema)
        .safeParse(read).success,
    ).toBe(true);
    expect(
      CatalogOrganizationDefaultsUpdateResultSchema.omit({
        suggestedBots: true,
      })
        .catchall(CanopyJsonValueSchema)
        .safeParse(written).success,
    ).toBe(true);
  });
});

describe('hiding a suggested Bot (CAN-9818)', () => {
  const bot = (botId: string, shareVersion = 1) => ({
    kind: 'suggestedBot' as const,
    botId,
    shareVersion,
  });
  const hide = (botId: string, name: string, hidden = true) =>
    handle('core.catalog.suggestedBots.hide', MEMBER, {
      organizationId: ORG.externalId,
      botId,
      hidden,
      _meta: meta(key(name)),
    });
  // Idempotency keys outlive a test's store, so each run's keys are new.
  let run = 0;
  const key = (name: string) => `${name}-${run}`;
  const hiddenFor = async (userId: number) =>
    (await defaultsGet(userId, { organizationId: ORG.externalId }))
      .suggestedBots?.hiddenBotIds;
  beforeEach(async () => {
    run += 1;
    await defaultsUpdate(OWNER, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [],
      suggestedBots: [bot(DESIGN_BOT), bot(TRIAGE_BOT)],
      _meta: meta(key('suggest')),
    });
  });

  it('keeps a member’s hide for that member only, through the organization’s updates and a new approval (rules H, R)', async () => {
    expect(await hiddenFor(MEMBER)).toBeUndefined();
    expect(await hide(DESIGN_BOT.toUpperCase(), 'h1')).toEqual({
      organizationId: ORG.externalId,
      botId: DESIGN_BOT,
      hidden: true,
    });
    // The same key replays; another key keeps one hide.
    await hide(DESIGN_BOT, 'h1');
    await hide(DESIGN_BOT, 'h2');
    expect(await hiddenFor(MEMBER)).toEqual([DESIGN_BOT]);
    // Items stay whole: an admin's card still lists the hidden Bot.
    expect(
      (
        await defaultsGet(ADMIN, { organizationId: ORG.externalId })
      ).suggestedBots?.items.map(
        (item) => CapabilitySetupSuggestedBotItemSchema.parse(item).ref.botId,
      ),
    ).toEqual([DESIGN_BOT, TRIAGE_BOT]);
    expect(await hiddenFor(ADMIN)).toBeUndefined();
    // The organization updates the Bot, then shares it again and approves it
    // at the new share version: still hidden.
    orgBots = orgBots.map((record) =>
      record.id === DESIGN_BOT
        ? { ...record, contentHash: 'd'.repeat(64) }
        : record,
    );
    moveBot(DESIGN_BOT, null);
    moveBot(DESIGN_BOT, ORG.id);
    expect(await hiddenFor(MEMBER)).toBeUndefined();
    await defaultsUpdate(OWNER, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [],
      suggestedBots: [bot(DESIGN_BOT, 3), bot(TRIAGE_BOT)],
      _meta: meta(key('again')),
    });
    expect(await hiddenFor(MEMBER)).toEqual([DESIGN_BOT]);
    // Clearing always succeeds and shows it again.
    await hide(DESIGN_BOT, 'show', false);
    expect(await hiddenFor(MEMBER)).toBeUndefined();
  });

  it('refuses a Bot not suggested to the caller, and a non-member, without repeating the request (rule W)', async () => {
    for (const [userId, botId] of [
      [MEMBER, TEAM_BOT],
      [MEMBER, '00000000-0000-4000-8000-00000000e0ff'],
      [STRANGER, DESIGN_BOT],
    ] as const) {
      const refused = await refusal('core.catalog.suggestedBots.hide', userId, {
        organizationId: ORG.externalId,
        botId,
        hidden: true,
        _meta: meta(key(`bad-${userId}-${botId}`)),
      });
      expect(refused).toMatchObject({ kind: 'not_found' });
      expect(JSON.stringify(refused)).not.toContain(botId);
    }
    expect(suggestedBotHides.size).toBe(0);
  });

  it('serves only hides of Bots suggested now (rule R)', async () => {
    await hide(TRIAGE_BOT, 'h');
    // The organization stops suggesting it: the hide is not served.
    await defaultsUpdate(OWNER, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [],
      suggestedBots: [bot(DESIGN_BOT)],
      _meta: meta(key('fewer')),
    });
    const read = await defaultsGet(MEMBER, { organizationId: ORG.externalId });
    expect(read.suggestedBots?.hiddenBotIds).toBeUndefined();
    expect(JSON.stringify(read)).not.toContain(TRIAGE_BOT);
  });
});

describe('organization defaults (CAN-6237)', () => {
  it('members read, admins write, others are not told it exists', async () => {
    const read = await defaultsGet(MEMBER, {
      organizationId: ORG.externalId,
    });
    expect(read).toMatchObject({ revision: 0, items: [], canEdit: false });
    expect(read.candidates.map((item) => item.ref)).toEqual([REVIEW, STYLE]);
    expect(
      await refusal('core.catalog.organizationDefaults.get', STRANGER, {
        organizationId: ORG.externalId,
      }),
    ).toMatchObject({
      kind: 'not_found',
      code: 'core.catalog.capabilitySetup.notFound',
    });
    expect(
      await refusal('core.catalog.organizationDefaults.update', MEMBER, {
        organizationId: ORG.externalId,
        expectedRevision: 0,
        items: [REVIEW],
        _meta: meta('m1'),
      }),
    ).toMatchObject({ kind: 'permission_denied' });

    const written = await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW, REVIEW],
      _meta: meta('a1'),
    });
    expect(written.revision).toBe(1);
    expect(written.items).toEqual([
      expect.objectContaining({ ref: REVIEW, name: 'Review', available: true }),
    ]);
    // Mutation outcomes omit user attribution so idempotency replays never
    // retain a name after account deletion.
    expect('sharedBy' in written.items[0]!).toBe(false);
  });

  it('refuses a stale revision, replays a key, and refuses foreign items', async () => {
    const first = {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW],
      _meta: meta('k'),
    };
    await defaultsUpdate(ADMIN, first);
    expect((await defaultsUpdate(ADMIN, first)).revision).toBe(1);
    expect(
      await refusal('core.catalog.organizationDefaults.update', ADMIN, {
        ...first,
        _meta: meta('k2'),
      }),
    ).toMatchObject({
      kind: 'conflict',
      code: 'core.catalog.capabilitySetup.revisionConflict',
    });
    for (const items of [[FOREIGN], [RECOMMENDED]])
      expect(
        await refusal('core.catalog.organizationDefaults.update', ADMIN, {
          organizationId: ORG.externalId,
          expectedRevision: 1,
          items,
          _meta: meta(`bad-${items[0]?.kind}`),
        }),
      ).toMatchObject({
        kind: 'invalid_argument',
        code: 'core.catalog.capabilitySetup.invalidItem',
      });
  });
});

describe('organization connections in the store (CAN-6246, CAN-6248)', () => {
  it('holds default connections apart from the other items', async () => {
    const before = await defaultsGet(ADMIN, { organizationId: ORG.externalId });
    expect(before.connectors?.candidates.map((item) => item.ref)).toEqual([
      SLACK,
      LINEAR,
    ]);
    const written = await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW],
      connectors: [SLACK],
      _meta: meta('conn-defaults-1'),
    });
    expect(written.items.map((item) => item.ref)).toEqual([REVIEW]);
    expect(written.connectors?.items).toEqual([
      expect.objectContaining({
        ref: SLACK,
        name: 'Acme Slack',
        identityKind: 'bot',
        available: true,
      }),
    ]);
    expect('connectedBy' in written.connectors!.items[0]!).toBe(false);
    // A writer from before connectors (no `connectors`) leaves them alone.
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [REVIEW, STYLE],
      _meta: meta('conn-defaults-2'),
    });
    const read = await defaultsGet(MEMBER, { organizationId: ORG.externalId });
    expect(read.items).toEqual([
      expect.objectContaining({
        ref: REVIEW,
        sharedBy: { name: 'Dana Chen' },
      }),
      expect.objectContaining({
        ref: STYLE,
        sharedBy: { name: 'Alex Rivera' },
      }),
    ]);
    expect(read.connectors?.items).toEqual([
      expect.objectContaining({
        ref: SLACK,
        identityKind: 'bot',
        connectedBy: { name: 'Dana Chen' },
      }),
    ]);
  });

  it('refuses another organization’s or a person’s connection', async () => {
    for (const ref of [OTHER_ORG_SLACK, PERSONAL_SLACK])
      expect(
        await refusal('core.catalog.organizationDefaults.update', ADMIN, {
          organizationId: ORG.externalId,
          expectedRevision: 0,
          items: [],
          connectors: [ref],
          _meta: meta(`conn-foreign-${ref.id}`),
        }),
      ).toMatchObject({
        kind: 'invalid_argument',
        code: 'core.catalog.capabilitySetup.invalidItem',
      });
  });

  it('resolves a project’s connections with their limits', async () => {
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [],
      connectors: [SLACK],
      _meta: meta('conn-project-defaults'),
    });
    const empty = await setupGet(ADMIN, { projectId: PROJECT });
    expect(empty.connectors?.effective).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ ref: SLACK }),
        source: 'organization',
        limit: null,
      }),
    ]);
    expect(
      (await setupGet(MEMBER, { projectId: PROJECT })).connectors?.candidates,
    ).toEqual([]);

    const written = await setupUpdate(ADMIN, {
      projectId: PROJECT,
      expectedRevision: 0,
      added: [],
      removed: [],
      dismissedRecommendations: [],
      connectors: {
        added: [LINEAR],
        removed: [],
        limits: { [SLACK.id]: ['read_channel', 'read_channel'] },
      },
      _meta: meta('conn-project-1'),
    });
    expect(
      written.connectors?.effective.map(({ item, source, limit }) => [
        item.ref.id,
        source,
        limit,
      ]),
    ).toEqual([
      [SLACK.id, 'organization', ['read_channel']],
      [LINEAR.id, 'project', null],
    ]);

    // Switching the default off here leaves it in the other project.
    await setupUpdate(ADMIN, {
      projectId: PROJECT,
      expectedRevision: 1,
      added: [],
      removed: [],
      dismissedRecommendations: [],
      connectors: { added: [LINEAR], removed: [SLACK], limits: {} },
      _meta: meta('conn-project-2'),
    });
    expect(
      (
        await setupGet(MEMBER, { projectId: PROJECT })
      ).connectors?.effective.map(({ item }) => item.ref),
    ).toEqual([LINEAR]);
    expect(
      (
        await setupGet(MEMBER, { projectId: OTHER_PROJECT })
      ).connectors?.effective.map(({ item }) => item.ref),
    ).toEqual([SLACK]);

    // A writer from before connectors keeps the project's connections.
    await setupUpdate(ADMIN, {
      projectId: PROJECT,
      expectedRevision: 2,
      added: [STYLE],
      removed: [],
      dismissedRecommendations: [],
      _meta: meta('conn-project-3'),
    });
    expect(
      (
        await setupGet(MEMBER, { projectId: PROJECT })
      ).connectors?.effective.map(({ item }) => item.ref),
    ).toEqual([LINEAR]);
  });

  it('lets only organization owners and admins change a project’s connections', async () => {
    await setupUpdate(ADMIN, {
      projectId: PROJECT,
      expectedRevision: 0,
      added: [],
      removed: [],
      dismissedRecommendations: [],
      connectors: { added: [LINEAR], removed: [], limits: {} },
      _meta: meta('conn-creator-seed'),
    });
    // A member who administers the project (they created it) sees no
    // organization connections to add and may not bind one.
    const read = await setupGet(CREATOR, { projectId: PROJECT });
    expect(read.canEdit).toBe(true);
    expect(read.connectors).toMatchObject({
      canEdit: false,
      candidates: [],
      canUse: false,
    });
    // Whether they may use the connections follows the use rule, not
    // whether they may change them.
    sharedConnectionUsers.add(CREATOR);
    expect(
      (await setupGet(CREATOR, { projectId: PROJECT })).connectors?.canUse,
    ).toBe(true);
    sharedConnectionUsers.delete(CREATOR);
    expect(
      await refusal('core.catalog.projectSetup.update', CREATOR, {
        projectId: PROJECT,
        expectedRevision: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: { added: [LINEAR, SLACK], removed: [], limits: {} },
        _meta: meta('conn-creator-bind'),
      }),
    ).toMatchObject({ kind: 'permission_denied' });
    expect(
      await refusal('core.catalog.projectSetup.update', CREATOR, {
        projectId: PROJECT,
        expectedRevision: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: {
          added: [LINEAR],
          removed: [],
          limits: { [LINEAR.id]: [] },
        },
        _meta: meta('conn-creator-limit'),
      }),
    ).toMatchObject({ kind: 'permission_denied' });
    // Resending the connections unchanged still saves their other changes.
    const saved = await setupUpdate(CREATOR, {
      projectId: PROJECT,
      expectedRevision: 1,
      added: [STYLE],
      removed: [],
      dismissedRecommendations: [],
      connectors: { added: [LINEAR], removed: [], limits: {} },
      _meta: meta('conn-creator-skills'),
    });
    expect(saved.added.map((item) => item.ref)).toEqual([STYLE]);
    expect(saved.connectors?.added.map((item) => item.ref)).toEqual([LINEAR]);
  });

  it('refuses a limit outside the set, a foreign connection and a member', async () => {
    const write = (connectors: unknown, key: string, userId = ADMIN) =>
      refusal('core.catalog.projectSetup.update', userId, {
        projectId: PROJECT,
        expectedRevision: 0,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors,
        _meta: meta(key),
      });
    expect(
      await write(
        { added: [], removed: [], limits: { [LINEAR.id]: [] } },
        'conn-bad-limit',
      ),
    ).toMatchObject({
      kind: 'invalid_argument',
      code: 'core.catalog.capabilitySetup.invalidItem',
    });
    expect(
      await write(
        { added: [OTHER_ORG_SLACK], removed: [], limits: {} },
        'conn-bad-foreign',
      ),
    ).toMatchObject({ kind: 'invalid_argument' });
    expect(
      await write(
        { added: [LINEAR], removed: [], limits: {} },
        'conn-bad-member',
        MEMBER,
      ),
    ).toMatchObject({ kind: 'permission_denied' });
  });
});

describe('project setup (CAN-6236, CAN-6238)', () => {
  let seeded = 0;
  beforeEach(async () => {
    seeded += 1;
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW, STYLE],
      _meta: meta(`defaults-${seeded}`),
    });
  });

  it('a new project starts with the organization defaults', async () => {
    const setup = await setupGet(MEMBER, {
      projectId: PROJECT,
    });
    expect(setup).toMatchObject({
      revision: 0,
      organizationDefaultsRevision: 1,
      canEdit: false,
    });
    expect(
      setup.effective.map(
        (entry: { item: { ref: unknown }; source: string }) => [
          entry.item.ref,
          entry.source,
        ],
      ),
    ).toEqual([
      [REVIEW, 'organization'],
      [STYLE, 'organization'],
    ]);
  });

  it('switching a default off here leaves it everywhere else; additions stay', async () => {
    const written = await setupUpdate(ADMIN, {
      projectId: PROJECT,
      expectedRevision: 0,
      added: [STYLE, RECOMMENDED],
      removed: [REVIEW],
      dismissedRecommendations: [],
      _meta: meta('p1'),
    });
    expect(written.revision).toBe(1);
    const pairs = (setup: {
      effective: { item: { ref: unknown }; source: string }[];
    }) => setup.effective.map((entry) => [entry.item.ref, entry.source]);
    expect(pairs(written)).toEqual([
      [STYLE, 'project'],
      [RECOMMENDED, 'project'],
    ]);
    const other = await setupGet(MEMBER, {
      projectId: OTHER_PROJECT,
    });
    expect(pairs(other)).toEqual([
      [REVIEW, 'organization'],
      [STYLE, 'organization'],
    ]);

    // Removing the defaults leaves the project's own addition only here.
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [],
      _meta: meta(`clear-${seeded}`),
    });
    expect(
      pairs(
        await setupGet(MEMBER, {
          projectId: PROJECT,
        }),
      ),
    ).toEqual([
      [STYLE, 'project'],
      [RECOMMENDED, 'project'],
    ]);
    expect(
      pairs(
        await setupGet(MEMBER, {
          projectId: OTHER_PROJECT,
        }),
      ),
    ).toEqual([]);
  });

  it('only an administrator writes, under the setup revision', async () => {
    const params = {
      projectId: PROJECT,
      expectedRevision: 0,
      added: [],
      removed: [STYLE],
      dismissedRecommendations: ['marketplacePlugin:x'],
      _meta: meta('w'),
    };
    expect(
      await refusal('core.catalog.projectSetup.update', MEMBER, params),
    ).toMatchObject({ kind: 'permission_denied' });
    expect(
      await refusal('core.catalog.projectSetup.get', STRANGER, {
        projectId: PROJECT,
      }),
    ).toMatchObject({ kind: 'not_found' });
    await setupUpdate(ADMIN, params);
    expect(
      await refusal('core.catalog.projectSetup.update', ADMIN, {
        ...params,
        _meta: meta('w2'),
      }),
    ).toMatchObject({
      kind: 'conflict',
      code: 'core.catalog.capabilitySetup.revisionConflict',
    });
    expect(
      await refusal('core.catalog.projectSetup.update', ADMIN, {
        ...params,
        expectedRevision: 1,
        added: [FOREIGN],
        _meta: meta('w3'),
      }),
    ).toMatchObject({ code: 'core.catalog.capabilitySetup.invalidItem' });
    // CAN-10044: the protocol reads a pinned marketplace plugin, but a
    // project's setup stores none, since released desktops read the setup
    // with a schema that refuses one. Refused in either list and in any
    // order (the item key ignores the pin), without echoing it.
    const commit = 'ab'.repeat(20);
    const pinned = {
      ...RECOMMENDED,
      ref: { ...RECOMMENDED.ref, revision: commit },
    };
    for (const [key, change] of [
      ['pin-added', { added: [pinned] }],
      ['pin-removed', { removed: [pinned] }],
      ['pin-second', { added: [RECOMMENDED, pinned] }],
    ] as const) {
      const refused = await refusal('core.catalog.projectSetup.update', ADMIN, {
        ...params,
        expectedRevision: 1,
        ...change,
        _meta: meta(key),
      });
      expect(refused).toMatchObject({
        code: 'core.catalog.capabilitySetup.invalidItem',
        message: 'A project’s setup can’t pin a plugin to a commit.',
      });
      expect(JSON.stringify(refused)).not.toContain(commit);
    }
    const kept = await setupGet(ADMIN, { projectId: PROJECT });
    expect(kept.revision).toBe(1);
    expect(JSON.stringify(kept)).not.toContain(commit);
    // A pin on a ref that can't carry one is refused by the params schema,
    // before the service.
    expect(
      await refusal('core.catalog.projectSetup.update', ADMIN, {
        ...params,
        expectedRevision: 1,
        added: [
          {
            ...RECOMMENDED,
            ref: {
              ...RECOMMENDED.ref,
              marketplace: { type: 'builtin', id: 'app' },
              revision: commit,
            },
          },
        ],
        _meta: meta('pin-builtin'),
      }),
    ).toEqual(
      expect.not.objectContaining({
        code: 'core.catalog.capabilitySetup.invalidItem',
      }),
    );
    // The same plugin unpinned still saves.
    expect(
      (
        await setupUpdate(ADMIN, {
          ...params,
          expectedRevision: 1,
          added: [RECOMMENDED],
          _meta: meta('unpinned'),
        })
      ).revision,
    ).toBe(2);
  });
});

describe('what readers are shown (review)', () => {
  it('clips long descriptions and hides items that left the organization', async () => {
    records = records.map((record) =>
      record.id === REVIEW.id
        ? {
            ...record,
            name: '😀'.repeat(300),
            description: `😀${'x'.repeat(5000)}`,
          }
        : record,
    );
    const params = {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW, STYLE],
      _meta: meta('long'),
    };
    const written = await defaultsUpdate(ADMIN, params);
    expect(written.items[0]?.description?.length).toBeLessThanOrEqual(4000);
    expect(written.items[0]?.name).toHaveLength(512);
    // A keyed replay re-reads the stored outcome through the result schema.
    expect((await defaultsUpdate(ADMIN, params)).revision).toBe(1);
    const read = await defaultsGet(MEMBER, { organizationId: ORG.externalId });
    expect(read.candidates[0]?.description?.length).toBeLessThanOrEqual(4000);

    records = records.map((record) =>
      record.id === STYLE.id
        ? { ...record, name: 'Private now', ownerOrganizationId: null }
        : record,
    );
    const after = await setupGet(MEMBER, { projectId: PROJECT });
    expect(after.effective.map((entry) => entry.item)).toContainEqual({
      ref: STYLE,
      name: STYLE.id,
      description: null,
      sharedBy: null,
      available: false,
    });
  });
});

describe("cloud chats in an organization's workspace (CAN-6237, web)", () => {
  // Skill defaults only: mapping them reads nothing beyond the store.
  const db = {} as Prisma.TransactionClient;
  const owner = {
    type: 'organization' as const,
    organizationId: ORG.externalId,
  };
  const organizationRef = (item: { id: string }) => ({
    sourceId: 'cloud-custom',
    skillName: item.id,
    owner,
  });
  const personalRef = (item: { id: string }) => ({
    sourceId: 'cloud-custom',
    skillName: item.id,
  });
  const selection = (
    skillRefs: RemoteControlChatTabPluginSelections['skillRefs'],
  ): RemoteControlChatTabPluginSelections => ({
    collectionIds: [],
    skillRefs,
    pluginRefs: [],
    mcpServerRefs: [],
  });
  const OWN = skill('00000000-0000-4000-8000-00000000c009');
  const workspaceOwn = selection([personalRef(OWN)]);

  it('an organization default reaches the chat; a Personal workspace is unchanged', async () => {
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW, STYLE],
      _meta: meta('cloud-1'),
    });
    const layer = await readOrganizationCapabilityLayer(ORG, db, store);
    expect(layer).toEqual({
      organizationId: ORG.externalId,
      revision: 1,
      selections: selection([organizationRef(REVIEW), organizationRef(STYLE)]),
    });
    // The chat turned STYLE off; it inherits REVIEW and the workspace's own.
    const overrides = {
      added: selection([]),
      removed: selection([organizationRef(STYLE)]),
    };
    expect(
      effectivePluginSelections(
        chatDefaultPluginSelections(workspaceOwn, layer),
        overrides,
      ).skillRefs,
    ).toEqual([organizationRef(REVIEW), personalRef(OWN)]);

    expect(await readOrganizationCapabilityLayer(null, db, store)).toBeNull();
    expect(chatDefaultPluginSelections(workspaceOwn, null)).toBe(workspaceOwn);
    expect(organizationDefaultsBehind(null, null)).toBe(false);
  });

  it('a change reaches the chat on its next turn and a dropped default leaves its picks', async () => {
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW],
      _meta: meta('cloud-2'),
    });
    const built = await readOrganizationCapabilityLayer(ORG, db, store);
    expect(organizationDefaultsBehind(built?.revision, built?.revision)).toBe(
      false,
    );

    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [STYLE],
      _meta: meta('cloud-3'),
    });
    const now = await readOrganizationCapabilityLayer(ORG, db, store);
    expect(now?.revision).toBe(2);
    // The chat's bundle was built at revision 1: its next turn rebuilds.
    expect(organizationDefaultsBehind(built?.revision, now?.revision)).toBe(
      true,
    );
    // An organization pick the defaults no longer hold leaves the chat; the
    // person's own pick of the same item stays.
    const picks = {
      added: selection([organizationRef(REVIEW), personalRef(REVIEW)]),
      removed: selection([]),
    };
    expect(
      withOnlyAllowedOrganizationOverrides(picks, now)?.added.skillRefs,
    ).toEqual([personalRef(REVIEW)]);

    // An item that left the organization is not loaded.
    records = records.map((record) =>
      record.id === STYLE.id
        ? { ...record, ownerOrganizationId: null }
        : record,
    );
    expect(
      (await readOrganizationCapabilityLayer(ORG, db, store))?.selections
        .skillRefs,
    ).toEqual([]);
  });

  it("an unavailable organization ref is pruned, the person's own ref stays", () => {
    const gone: CapabilityUnavailable = {
      ref: {
        kind: 'skill',
        sourceId: 'cloud-custom',
        skillName: REVIEW.id,
        owner,
        via: { kind: 'direct' },
      },
      reason: 'deleted',
      disposition: 'gone',
    };
    expect(
      subtractPluginSelections(
        selection([organizationRef(REVIEW), personalRef(REVIEW)]),
        selectionsOfUnavailableRecords([gone]),
      ).skillRefs,
    ).toEqual([personalRef(REVIEW)]);
  });
  it("a managed write resending an organization default keeps it the organization's", async () => {
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW],
      _meta: meta('cloud-4'),
    });
    const layer = await readOrganizationCapabilityLayer(ORG, db, store);
    const defaults = chatDefaultPluginSelections(workspaceOwn, layer);
    const previous = effectivePluginSelections(defaults, {
      added: selection([]),
      removed: selection([]),
    });
    // A managed writer sends the chat's set back by identity, owners lost.
    const resent = selection([personalRef(REVIEW), personalRef(OWN)]);
    const overrides = splitPluginSelections(
      withSelectionOwnersRestored(resent, { previous, layer }),
      defaults,
    );
    expect(overrides.removed.skillRefs).toEqual([]);
    expect(overrides.added.skillRefs).toEqual([]);

    // The organization removes it: the chat stops loading it.
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [],
      _meta: meta('cloud-5'),
    });
    const after = await readOrganizationCapabilityLayer(ORG, db, store);
    expect(
      effectivePluginSelections(
        chatDefaultPluginSelections(workspaceOwn, after),
        withOnlyAllowedOrganizationOverrides(overrides, after) ?? overrides,
      ).skillRefs,
    ).toEqual([personalRef(OWN)]);

    // A chat with both the person's and the organization's ref keeps both.
    expect(
      withSelectionOwnersRestored(selection([personalRef(REVIEW)]), {
        previous: selection([organizationRef(REVIEW), personalRef(REVIEW)]),
        layer,
      }).skillRefs,
    ).toEqual([organizationRef(REVIEW), personalRef(REVIEW)]);
  });

  it('an item withdrawn without a revision change makes a bundle carrying it stale', async () => {
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW],
      _meta: meta('cloud-6'),
    });
    const before = await readOrganizationCapabilityLayer(ORG, db, store);
    const carried = selection([organizationRef(REVIEW), personalRef(OWN)]);
    expect(carriesWithdrawnOrganizationRefs(carried, before)).toBe(false);
    records = records.filter((record) => record.id !== REVIEW.id);
    const after = await readOrganizationCapabilityLayer(ORG, db, store);
    expect(after?.revision).toBe(before?.revision);
    expect(carriesWithdrawnOrganizationRefs(carried, after)).toBe(true);
    expect(
      carriesWithdrawnOrganizationRefs(selection([personalRef(OWN)]), null),
    ).toBe(false);
  });

  it('a chat from before overrides gains a new organization default', async () => {
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW],
      _meta: meta('cloud-7'),
    });
    const layer = await readOrganizationCapabilityLayer(ORG, db, store);
    // Its bundle predates the organization's default.
    const overrides = legacyChatPluginSelectionOverrides(
      selection([personalRef(OWN)]),
      workspaceOwn,
      layer,
    );
    expect(overrides.removed.skillRefs).toEqual([]);
    expect(
      effectivePluginSelections(
        chatDefaultPluginSelections(workspaceOwn, layer),
        overrides,
      ).skillRefs,
    ).toEqual([organizationRef(REVIEW), personalRef(OWN)]);
  });
});

describe('personal-account recommendations', () => {
  const ref = (serverKey: string) => ({
    kind: 'recommendedConnector' as const,
    serverKey,
  });
  const orgWrite = (
    recommendedConnectors: unknown,
    expectedRevision = 0,
    key = 'recommend-org',
  ) => ({
    organizationId: ORG.externalId,
    expectedRevision,
    items: [],
    recommendedConnectors,
    _meta: meta(key),
  });
  const projectWrite = (
    recommendedConnectors: unknown,
    expectedRevision = 0,
    key = 'recommend-project',
  ) => ({
    projectId: PROJECT,
    expectedRevision,
    added: [],
    removed: [],
    dismissedRecommendations: [],
    recommendedConnectors,
    _meta: meta(key),
  });

  it('resolves organization defaults, project additions and switched-off defaults without granting connections', async () => {
    const org = await defaultsUpdate(
      ADMIN,
      orgWrite([ref('slack'), ref('slack'), ref('linear')]),
    );
    expect(
      org.recommendedConnectors?.items.map((item) => item.ref.serverKey),
    ).toEqual(['slack', 'linear']);
    // A project creator can recommend even though they cannot bind shared credentials.
    const project = await setupUpdate(
      CREATOR,
      projectWrite({
        added: [ref('linear'), ref('linear')],
        removed: [ref('slack')],
      }),
    );
    expect(
      project.recommendedConnectors?.effective.map(({ ref, source }) => [
        ref.serverKey,
        source,
      ]),
    ).toEqual([['linear', 'project']]);
    expect(project.recommendedConnectors?.canEdit).toBe(true);
    expect(project.connectors?.canEdit).toBe(false);
    expect(project.connectors?.effective).toEqual([]);
    const inherited = await setupGet(ADMIN, { projectId: OTHER_PROJECT });
    expect(
      inherited.recommendedConnectors?.effective.map((item) => item.source),
    ).toEqual(['organization', 'organization']);
    const kept = await setupUpdate(
      CREATOR,
      projectWrite(undefined, 1, 'recommend-project-keep'),
    );
    expect(kept.recommendedConnectors).toEqual(project.recommendedConnectors);
    const keptOrg = await defaultsUpdate(
      ADMIN,
      orgWrite(undefined, 1, 'recommend-org-keep'),
    );
    expect(keptOrg.recommendedConnectors).toEqual(org.recommendedConnectors);
  });

  it.each(['unknown', 'inactive', 'other-brand', 'desktop', 'provider'])(
    'refuses a newly added %s key in either list',
    async (key) => {
      expect(
        await refusal(
          'core.catalog.organizationDefaults.update',
          ADMIN,
          orgWrite([ref(key)], 0, 'reject-org-' + key),
        ),
      ).toMatchObject({ kind: 'invalid_argument' });
      expect(
        await refusal(
          'core.catalog.projectSetup.update',
          CREATOR,
          projectWrite(
            { added: [ref(key)], removed: [] },
            0,
            'reject-project-' + key,
          ),
        ),
      ).toMatchObject({ kind: 'invalid_argument' });
    },
  );

  it('keeps retired refs readable and removable, and never validates removal tombstones', async () => {
    await defaultsUpdate(ADMIN, orgWrite([ref('slack')], 0, 'retired-org'));
    await setupUpdate(
      CREATOR,
      projectWrite(
        { added: [ref('linear')], removed: [] },
        0,
        'retired-project',
      ),
    );
    catalog = [];
    const read = await setupGet(ADMIN, { projectId: PROJECT });
    expect(read.recommendedConnectors?.organizationDefaults[0]).toMatchObject({
      name: 'slack',
      available: false,
    });
    expect(read.recommendedConnectors?.added[0]).toMatchObject({
      name: 'linear',
      available: false,
    });
    // An unchanged stored addition need not pass current catalog validation.
    await setupUpdate(
      CREATOR,
      projectWrite(
        {
          added: [ref('linear')],
          removed: [ref('slack'), ref('never-listed')],
        },
        1,
        'retired-keep',
      ),
    );
    const cleared = await setupUpdate(
      CREATOR,
      projectWrite({ added: [], removed: [ref('slack')] }, 2, 'retired-clear'),
    );
    expect(cleared.recommendedConnectors?.effective).toEqual([]);
    await defaultsUpdate(
      ADMIN,
      orgWrite([ref('slack')], 1, 'retired-org-keep'),
    );
    const org = await defaultsUpdate(
      ADMIN,
      orgWrite([], 2, 'retired-org-clear'),
    );
    expect(org.recommendedConnectors?.items).toEqual([]);
  });

  it('refuses a key with a control character as an invalid argument, not a failed write', async () => {
    expect(
      await refusal(
        'core.catalog.projectSetup.update',
        ADMIN,
        projectWrite(
          { added: [], removed: [ref('bad\u0000key')] },
          0,
          'nul-key',
        ),
      ),
    ).toMatchObject({ kind: 'invalid_argument' });
  });

  it('refuses more recommendations than a list holds', async () => {
    const keys = Array.from({ length: 11 }, (_, index) => `server-${index}`);
    for (const key of keys)
      catalog.push({
        key,
        name: key,
        logoUrl: null,
        desktopOnly: false,
        available: true,
        brandId: 'test-brand',
      });
    expect(
      await refusal(
        'core.catalog.organizationDefaults.update',
        ADMIN,
        orgWrite(keys.map(ref), 0, 'too-many'),
      ),
    ).toMatchObject({ kind: 'invalid_argument' });
  });

  it('keeps a project block at its largest within what older readers accept', async () => {
    // Ten organization defaults and ten project additions, each with the
    // longest catalog name and logo URL: the block older readers take as
    // bounded JSON must still fit.
    const key = (prefix: string, index: number) =>
      `${prefix}-${index}`.padEnd(64, 'k');
    const longest = (serverKey: string) => ({
      key: serverKey,
      name: 'N'.repeat(96),
      logoUrl: `https://x.test/${'l'.repeat(490)}`,
      desktopOnly: false,
      available: true,
      brandId: 'test-brand',
    });
    const org = Array.from({ length: 10 }, (_, index) => key('org', index));
    const own = Array.from({ length: 10 }, (_, index) => key('own', index));
    catalog.push(...org.map(longest), ...own.map(longest));
    await defaultsUpdate(ADMIN, orgWrite(org.map(ref), 0, 'largest-org'));
    const project = await setupUpdate(
      ADMIN,
      projectWrite({ added: own.map(ref), removed: [] }, 0, 'largest-project'),
    );
    expect(project.recommendedConnectors?.effective).toHaveLength(20);
    expect(isBoundedCanopyJsonValue(project.recommendedConnectors)).toBe(true);
  });

  it('leaves out a logo URL longer than the wire allows instead of failing the result', async () => {
    const org = await defaultsUpdate(
      ADMIN,
      orgWrite([ref('long-logo')], 0, 'recommend-long-logo'),
    );
    expect(org.recommendedConnectors?.items).toEqual([
      expect.objectContaining({
        ref: ref('long-logo'),
        logoUrl: null,
        available: true,
      }),
    ]);
  });

  it('lists no candidates and limits changes by the setup permission, not shared-credential permissions', async () => {
    // Candidates are not part of these results, so a large catalog never
    // pushes them past an older reader's limits.
    const admin = await defaultsGet(ADMIN, { organizationId: ORG.externalId });
    expect(admin.recommendedConnectors).not.toHaveProperty('candidates');
    expect(
      (await setupGet(MEMBER, { projectId: PROJECT })).recommendedConnectors,
    ).not.toHaveProperty('candidates');
    expect(
      await refusal(
        'core.catalog.organizationDefaults.update',
        MEMBER,
        orgWrite([ref('slack')], 0, 'member-recommend'),
      ),
    ).toMatchObject({ kind: 'permission_denied' });
    expect(
      await refusal(
        'core.catalog.projectSetup.update',
        MEMBER,
        projectWrite(
          { added: [ref('slack')], removed: [] },
          0,
          'member-project-recommend',
        ),
      ),
    ).toMatchObject({ kind: 'permission_denied' });
  });
});

test('a setup write digests its brand only when it carries recommendations', () => {
  const legacy = { organizationId: 'org', expectedRevision: 1, items: [] };
  expect(capabilitySetupDigestInput(legacy, 'brand-a')).toBe(legacy);
  const meta = { idempotencyKey: 'k', traceparent: 't1' };
  const withRecommendations = {
    organizationId: 'org',
    expectedRevision: 1,
    items: [],
    recommendedConnectors: [
      { kind: 'recommendedConnector' as const, serverKey: 'linear' },
    ],
    _meta: meta,
  };
  const digest = capabilitySetupDigestInput(withRecommendations, 'brand-a');
  expect(digest).toEqual({ ...withRecommendations, brandId: 'brand-a' });
  // `_meta` stays at the top level, where the idempotency helper strips it.
  expect(digest._meta).toBe(meta);
  expect(
    capabilitySetupDigestInput(withRecommendations, 'brand-b'),
  ).not.toEqual(digest);
});

describe('recommended connector candidates', () => {
  const organization = {
    kind: 'organization',
    organizationId: ORG.externalId,
  };
  const project = { kind: 'project', projectId: PROJECT };
  const operation =
    WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS[
      'core.catalog.recommendedConnectors.candidates'
    ];

  function candidates(userId: number, params: unknown): Promise<unknown> {
    if (!operation) throw new Error('Missing candidates handler');
    return operation.handle({ session: session(userId), params });
  }

  beforeEach(() => {
    mockCandidatesStore = {
      ...memoryStore(),
      listCatalogServers: async (brandId) =>
        catalog.filter((record) => record.brandId === brandId),
    };
  });

  test('requires the editor of the requested scope and hides inaccessible scopes', async () => {
    for (const scope of [organization, project]) {
      await expect(candidates(ADMIN, { scope })).resolves.toMatchObject({
        items: expect.any(Array),
      });
      await expect(candidates(MEMBER, { scope })).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: 'core.catalog.recommendedConnectors.notEditor',
        },
      });
      await expect(candidates(STRANGER, { scope })).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.catalog.recommendedConnectors.notFound',
        },
      });
    }
    await expect(
      candidates(CREATOR, { scope: project }),
    ).resolves.toMatchObject({
      items: expect.any(Array),
    });
    await expect(
      candidates(CREATOR, { scope: organization }),
    ).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    await expect(
      candidates(ADMIN, {
        scope: { ...project, projectId: 'missing-project' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  });

  test('searches and pages only hosted catalog candidates listed for the request brand', async () => {
    catalog.push({
      key: 'a-linear',
      name: 'Linear',
      logoUrl: 'https://x.test/"logo"',
      available: true,
      desktopOnly: false,
      brandId: 'test-brand',
    });
    const read = async (params: object) =>
      CatalogRecommendedConnectorCandidatesResultSchema.parse(
        await candidates(ADMIN, { scope: organization, ...params }),
      );
    const all = await read({});
    expect(all.items.map(({ ref }) => ref.serverKey)).toEqual([
      'a-linear',
      'linear',
      'long-logo',
      'slack',
    ]);
    expect(
      all.items.every(
        ({ available, desktopOnly }) => available && !desktopOnly,
      ),
    ).toBe(true);
    expect(
      all.items.find(({ ref }) => ref.serverKey === 'long-logo')?.logoUrl,
    ).toBeNull();

    const first = await read({ query: 'LiNeAr', limit: 1 });
    expect(first.items).toMatchObject([
      { ref: { serverKey: 'a-linear' }, logoUrl: null },
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const last = await read({
      query: 'LiNeAr',
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(last.items).toMatchObject([{ ref: { serverKey: 'linear' } }]);
    expect(last.nextCursor).toBeNull();
    const byKey = await read({ query: 'A-LINEAR' });
    expect(byKey.items).toMatchObject([{ ref: { serverKey: 'a-linear' } }]);
    await expect(read({ cursor: 'invalid' })).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
  });

  test('defaults to twenty candidates, caps pages at fifty and clips display names', async () => {
    catalog.push(
      ...Array.from({ length: 51 }, (_, index) => ({
        key: `page-${index}`,
        name: 'N'.repeat(120),
        logoUrl: null,
        available: true,
        desktopOnly: false,
        brandId: 'test-brand',
      })),
    );
    const scope = organization;
    const defaultPage = CatalogRecommendedConnectorCandidatesResultSchema.parse(
      await candidates(ADMIN, { scope, query: 'page-' }),
    );
    expect(defaultPage.items).toHaveLength(20);
    expect(defaultPage.items[0]?.name).toBe('N'.repeat(96));
    const maxPage = CatalogRecommendedConnectorCandidatesResultSchema.parse(
      await candidates(ADMIN, { scope, query: 'page-', limit: 50 }),
    );
    expect(maxPage.items).toHaveLength(50);
    expect(maxPage.nextCursor).toEqual(expect.any(String));
    await expect(candidates(ADMIN, { scope, limit: 51 })).rejects.toMatchObject(
      {
        payload: { kind: 'invalid_argument' },
      },
    );
  });

  test('advertises candidates only to a signed-in person', async () => {
    expect(await operation?.available?.(session(ADMIN))).toBe(true);
    expect(await operation?.available?.(guestSession(ADMIN))).toBe(false);
  });
});

describe('organization recommended connectors management', () => {
  const listOp =
    WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS[
      'core.catalog.recommendedConnectors.organization.list'
    ];
  const updateOp =
    WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS[
      'core.catalog.recommendedConnectors.projects.update'
    ];
  const PRIVATE_PROJECT = '00000000-0000-4000-8000-0000000000b3';
  const ARCHIVED_PROJECT = '00000000-0000-4000-8000-0000000000b4';
  const DEFAULT_CHAT = '00000000-0000-4000-8000-0000000000b5';

  let orgDefaults: {
    recommendedConnectorItems: Array<{
      kind: 'recommendedConnector';
      serverKey: string;
    }>;
    revision: number;
  };
  let orgProjects: OrganizationRecommendedConnectorProjectRow[];
  let deletedDismissals: Array<{
    organizationId: number;
    scopes: readonly RecommendationsLeavingScope[];
  }>;
  let adminDemoted: boolean;

  function buildOrgStore(): OrganizationRecommendedConnectorsStore {
    const roleFor = (userId: number) => {
      if (userId === ADMIN) return adminDemoted ? 'MEMBER' : 'ADMIN';
      if (userId === MEMBER || userId === CREATOR) return 'MEMBER';
      return null;
    };
    return {
      organization: async (externalId) =>
        externalId === ORG.externalId ? ORG : null,
      role: async (_organizationId, userId) => roleFor(userId),
      lockRole: async (_organizationId, userId) => roleFor(userId),
      lockOrganizationWrite: async () => undefined,
      readDefaults: async () => ({
        recommendedConnectorItems: [...orgDefaults.recommendedConnectorItems],
        revision: orgDefaults.revision,
      }),
      listProjects: async () => orgProjects.map((project) => ({ ...project })),
      writeProjectSetup: async (projectId, expectedRevision, setup) => {
        const target = orgProjects.find((project) => project.id === projectId);
        if (!target || target.capabilitySetupRevision !== expectedRevision)
          return false;
        Object.assign(target, {
          recommendedConnectorSetup: {
            added: [...setup.added],
            removed: [...setup.removed],
          },
          capabilitySetupRevision: expectedRevision + 1,
        });
        return true;
      },
      writeDefaults: async (_organizationId, expectedRevision, items) => {
        if (orgDefaults.revision !== expectedRevision) return false;
        orgDefaults = {
          recommendedConnectorItems: [...items],
          revision: expectedRevision + 1,
        };
        return true;
      },
      deleteDismissals: async (organizationId, scopes) => {
        deletedDismissals.push({ organizationId, scopes });
      },
      catalogServers: async (brandId, keys) =>
        catalog.filter(
          (record) => record.brandId === brandId && keys.includes(record.key),
        ),
    };
  }

  const listOrg = (
    userId: number,
    options?: {
      cursor?: string;
      query?: string;
      serverKey?: string;
      projectsCursor?: string;
    },
  ) => {
    if (!listOp) throw new Error('Missing org list handler');
    return listOp.handle({
      session: session(userId),
      params: { organizationId: ORG.externalId, ...options },
    });
  };
  const updateOrgProjects = (
    userId: number,
    input: {
      serverKey: string;
      everyProject: boolean;
      expectedEveryProject: boolean;
      changes: Array<{
        projectId: string;
        recommend: boolean;
        recommending: boolean;
      }>;
      applyEveryVisibleProject?: boolean;
      removeEverywhere?: boolean;
      expectedAffectedProjectsFingerprint?: string;
      expectedVisibleProjectsFingerprint?: string;
      idempotencyKey: string;
    },
  ) => {
    if (!updateOp) throw new Error('Missing org projects update handler');
    const { idempotencyKey, ...rest } = input;
    return updateOp.handle({
      session: session(userId),
      params: {
        organizationId: ORG.externalId,
        ...rest,
        _meta: { idempotencyKey },
      },
    });
  };

  beforeEach(() => {
    memoryStore();
    adminDemoted = false;
    deletedDismissals = [];
    orgDefaults = { recommendedConnectorItems: [], revision: 1 };
    orgProjects = [
      {
        id: 1,
        externalId: PROJECT,
        name: 'Alpha',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        purpose: 'PROJECT',
        recommendedConnectorSetup: { added: [], removed: [] },
        capabilitySetupRevision: 0,
      },
      {
        id: 2,
        externalId: OTHER_PROJECT,
        name: 'Beta',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        purpose: 'PROJECT',
        recommendedConnectorSetup: { added: [], removed: [] },
        capabilitySetupRevision: 0,
      },
      {
        id: 3,
        externalId: PRIVATE_PROJECT,
        name: 'Secret',
        state: 'ACTIVE',
        visibility: 'PRIVATE',
        purpose: 'PROJECT',
        recommendedConnectorSetup: {
          added: [{ kind: 'recommendedConnector', serverKey: 'slack' }],
          removed: [],
        },
        capabilitySetupRevision: 0,
      },
      {
        id: 4,
        externalId: ARCHIVED_PROJECT,
        name: 'Old',
        state: 'ARCHIVED',
        visibility: 'ORGANIZATION',
        purpose: 'PROJECT',
        recommendedConnectorSetup: { added: [], removed: [] },
        capabilitySetupRevision: 0,
      },
      {
        id: 5,
        externalId: DEFAULT_CHAT,
        name: 'Default',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        purpose: 'DEFAULT',
        recommendedConnectorSetup: { added: [], removed: [] },
        capabilitySetupRevision: 0,
      },
    ];
    setOrganizationRecommendedConnectorsStoreForTests(buildOrgStore());
  });

  afterEach(() => {
    setOrganizationRecommendedConnectorsStoreForTests(null);
  });

  test('restricts list and updates to organization owners and admins and hides private or archived projects', async () => {
    const listed =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN),
      );
    expect(listed).toEqual({
      organizationId: ORG.externalId,
      items: [],
      organizationDefaultCount: 0,
      nextCursor: null,
      totalCount: 0,
      visibleProjectsFingerprint: expect.any(String),
    });

    await expect(listOrg(MEMBER)).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.recommendedConnectors.notEditor',
      },
    });
    await expect(listOrg(CREATOR)).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.recommendedConnectors.notEditor',
      },
    });
    await expect(listOrg(STRANGER)).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.catalog.recommendedConnectors.notFound',
      },
    });
    await expect(
      updateOrgProjects(MEMBER, {
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
        idempotencyKey: 'org-rec-member-write',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.recommendedConnectors.notEditor',
      },
    });
    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: false,
        expectedEveryProject: false,
        changes: [
          {
            projectId: PRIVATE_PROJECT,
            recommend: true,
            recommending: false,
          },
        ],
        idempotencyKey: 'org-rec-private-project',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.catalog.recommendedConnectors.notFound',
      },
    });
  });

  test('pre-selects chosen projects, promotes to every project with exclusions, and preserves private projects', async () => {
    const chosen = CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
      await updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: false,
        expectedEveryProject: false,
        changes: [
          {
            projectId: PROJECT,
            recommend: true,
            recommending: false,
          },
        ],
        idempotencyKey: 'org-rec-preselect-alpha',
      }),
    );
    expect(chosen.item).toMatchObject({
      serverKey: 'linear',
      organizationDefault: false,
      projects: [{ id: PROJECT, name: 'Alpha' }],
      excludedProjects: [],
    });

    const everyWithExclusion =
      CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
        await updateOrgProjects(ADMIN, {
          serverKey: 'linear',
          everyProject: true,
          expectedEveryProject: false,
          changes: [
            {
              projectId: OTHER_PROJECT,
              recommend: false,
              recommending: false,
            },
          ],
          idempotencyKey: 'org-rec-every-except-beta',
        }),
      );
    expect(everyWithExclusion.item).toMatchObject({
      serverKey: 'linear',
      organizationDefault: true,
      projects: [{ id: PROJECT, name: 'Alpha' }],
      excludedProjects: [{ id: OTHER_PROJECT, name: 'Beta' }],
    });

    // Private project is outside the org admin's bulk scope: its setup and
    // revision are never written and no exclusion slot is consumed.
    const privateAfter = orgProjects.find(
      (project) => project.externalId === PRIVATE_PROJECT,
    );
    expect(privateAfter?.recommendedConnectorSetup).toEqual({
      added: [{ kind: 'recommendedConnector', serverKey: 'slack' }],
      removed: [],
    });
    expect(privateAfter?.capabilitySetupRevision).toBe(0);

    const listed =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN),
      );
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      serverKey: 'linear',
      organizationDefault: true,
      projects: [{ id: PROJECT, name: 'Alpha' }],
      excludedProjects: [{ id: OTHER_PROJECT, name: 'Beta' }],
    });

    // Switching back off every project and clearing Alpha removes it completely
    // and cleans up member dismissals for the scopes it left.
    const removed = CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
      await updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: false,
        expectedEveryProject: true,
        changes: [
          {
            projectId: PROJECT,
            recommend: false,
            recommending: true,
          },
        ],
        idempotencyKey: 'org-rec-remove-linear',
      }),
    );
    expect(removed.item).toBeNull();
    expect(deletedDismissals).toHaveLength(1);
    expect(deletedDismissals[0]).toEqual({
      organizationId: ORG.id,
      scopes: expect.arrayContaining([
        { scopeKey: 'organization', serverKeys: ['linear'] },
        { scopeKey: `project:${PROJECT}`, serverKeys: ['linear'] },
      ]),
    });
  });

  test('rejects stale expectations, unavailable additions, and scope limits while pruning stale exclusions', async () => {
    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: true,
        changes: [],
        idempotencyKey: 'org-rec-stale-default',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.changed',
      },
    });

    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'inactive',
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
        idempotencyKey: 'org-rec-inactive-add',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.catalog.recommendedConnectors.invalidServer',
      },
    });

    // An already-recommended inactive server can still be removed everywhere.
    orgDefaults.recommendedConnectorItems = [
      { kind: 'recommendedConnector', serverKey: 'inactive' },
    ];
    const removedInactive = await updateOrgProjects(ADMIN, {
      serverKey: 'inactive',
      everyProject: false,
      expectedEveryProject: true,
      changes: [
        { projectId: PROJECT, recommend: false, recommending: true },
        { projectId: OTHER_PROJECT, recommend: false, recommending: true },
      ],
      idempotencyKey: 'org-rec-inactive-remove',
    });
    expect(removedInactive).toEqual({ item: null });

    // Stale switch-offs for servers no longer in defaults are pruned before
    // enforcing the 10-item cap on a project exclusion.
    orgDefaults.recommendedConnectorItems = [
      { kind: 'recommendedConnector', serverKey: 'slack' },
    ];
    Object.assign(orgProjects[0]!, {
      recommendedConnectorSetup: {
        added: [],
        removed: Array.from({ length: 10 }, (_, index) => ({
          kind: 'recommendedConnector' as const,
          serverKey: `stale-${index}`,
        })),
      },
    });
    const prunedExclusion = await updateOrgProjects(ADMIN, {
      serverKey: 'slack',
      everyProject: true,
      expectedEveryProject: true,
      changes: [
        {
          projectId: PROJECT,
          recommend: false,
          recommending: true,
        },
      ],
      idempotencyKey: 'org-rec-prune-stale-removed',
    });
    expect(prunedExclusion).toMatchObject({
      item: {
        serverKey: 'slack',
        excludedProjects: [{ id: PROJECT, name: 'Alpha' }],
      },
    });

    // Filling all 10 org defaults refuses an 11th default with tooMany.
    orgDefaults.recommendedConnectorItems = Array.from(
      { length: 10 },
      (_, index) => ({
        kind: 'recommendedConnector' as const,
        serverKey: `cap-${index}`,
      }),
    );
    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
        idempotencyKey: 'org-rec-default-cap',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.tooMany',
      },
    });
  });

  test('replays keyed updates for admins, refuses demoted callers, and follows account connections availability', async () => {
    const first = await updateOrgProjects(ADMIN, {
      serverKey: 'slack',
      everyProject: true,
      expectedEveryProject: false,
      changes: [],
      idempotencyKey: 'org-rec-replay-key',
    });
    const replay = await updateOrgProjects(ADMIN, {
      serverKey: 'slack',
      everyProject: true,
      expectedEveryProject: false,
      changes: [],
      idempotencyKey: 'org-rec-replay-key',
    });
    expect(replay).toEqual(first);

    adminDemoted = true;
    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'slack',
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
        idempotencyKey: 'org-rec-replay-key',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.recommendedConnectors.notEditor',
      },
    });
    adminDemoted = false;

    expect(await listOp?.available?.(session(ADMIN))).toBe(true);
    expect(await updateOp?.available?.(session(ADMIN))).toBe(true);
    expect(await listOp?.available?.(guestSession(ADMIN))).toBe(false);
    expect(await updateOp?.available?.(guestSession(ADMIN))).toBe(false);
  });

  test('paginates complete active project membership via serverKey/projectsCursor and guards removeEverywhere under the write lock', async () => {
    orgDefaults.recommendedConnectorItems = [
      { kind: 'recommendedConnector', serverKey: 'linear' },
    ];
    orgProjects = Array.from({ length: 2050 }, (_, index) => ({
      id: index + 1,
      externalId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      name: `Project ${String(index + 1).padStart(4, '0')}`,
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: { added: [], removed: [] },
      capabilitySetupRevision: 0,
    }));

    const page1 =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { serverKey: 'linear' }),
      );
    expect(page1.organizationDefaultCount).toBe(1);
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.projects).toHaveLength(2048);
    expect(page1.nextProjectsCursor).toMatch(/^2048:[0-9a-f]{64}$/);

    const page2 =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, {
          serverKey: 'linear',
          projectsCursor: page1.nextProjectsCursor ?? undefined,
        }),
      );
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.projects).toHaveLength(2);
    expect(page2.nextProjectsCursor).toBeNull();

    await expect(listOrg(ADMIN, { projectsCursor: '0' })).rejects.toMatchObject(
      { payload: { kind: 'invalid_argument' } },
    );
    await expect(
      listOrg(ADMIN, { serverKey: 'linear', projectsCursor: 'not-a-number' }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

    orgProjects = [
      {
        id: 1,
        externalId: PROJECT,
        name: 'Alpha',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        purpose: 'PROJECT',
        recommendedConnectorSetup: { added: [], removed: [] },
        capabilitySetupRevision: 0,
      },
      {
        id: 2,
        externalId: OTHER_PROJECT,
        name: 'Beta',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        purpose: 'PROJECT',
        recommendedConnectorSetup: { added: [], removed: [] },
        capabilitySetupRevision: 0,
      },
    ];

    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: false,
        expectedEveryProject: true,
        changes: [{ projectId: PROJECT, recommend: false, recommending: true }],
        removeEverywhere: true,
        idempotencyKey: 'org-rec-remove-missing-beta',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.changed',
      },
    });

    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: true,
        changes: [],
        removeEverywhere: true,
        idempotencyKey: 'org-rec-remove-every-true',
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

    const removedAll = await updateOrgProjects(ADMIN, {
      serverKey: 'linear',
      everyProject: false,
      expectedEveryProject: true,
      changes: [
        { projectId: PROJECT, recommend: false, recommending: true },
        { projectId: OTHER_PROJECT, recommend: false, recommending: true },
      ],
      removeEverywhere: true,
      idempotencyKey: 'org-rec-remove-all-confirmed',
    });
    expect(removedAll).toEqual({ item: null });
  });

  test('removes >2,048 affected projects by fingerprint, revalidates visible projects when enabling everyProject, and preserves private-project exclusions', async () => {
    // 1) Atomic removal above 2,048 affected active org-visible projects via server-issued fingerprint.
    orgDefaults.recommendedConnectorItems = [
      { kind: 'recommendedConnector', serverKey: 'linear' },
    ];
    orgProjects = Array.from({ length: 2050 }, (_, index) => ({
      id: index + 1,
      externalId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      name: `Project ${String(index + 1).padStart(4, '0')}`,
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: { added: [], removed: [] },
      capabilitySetupRevision: 0,
    }));

    const listedLarge =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN),
      );
    const largeItem = listedLarge.items[0]!;
    expect(largeItem.projectCount).toBe(2050);
    expect(largeItem.projects).toHaveLength(2048);
    expect(largeItem.affectedProjectsFingerprint).toEqual(expect.any(String));

    // A stale fingerprint (after another active project starts inheriting) is refused with changed.
    orgProjects.push({
      id: 2051,
      externalId: '00000000-0000-4000-8000-000000002051',
      name: 'Project 2051',
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: { added: [], removed: [] },
      capabilitySetupRevision: 0,
    });
    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: false,
        expectedEveryProject: true,
        changes: [],
        removeEverywhere: true,
        expectedAffectedProjectsFingerprint:
          largeItem.affectedProjectsFingerprint,
        idempotencyKey: 'org-rec-large-remove-stale',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.changed',
      },
    });

    // Re-reading yields the updated fingerprint and removes all 2,051 projects atomically.
    const refreshedLarge =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN),
      );
    expect(refreshedLarge.items[0]?.projectCount).toBe(2051);
    const removedLarge = await updateOrgProjects(ADMIN, {
      serverKey: 'linear',
      everyProject: false,
      expectedEveryProject: true,
      changes: [],
      removeEverywhere: true,
      expectedAffectedProjectsFingerprint:
        refreshedLarge.items[0]?.affectedProjectsFingerprint,
      idempotencyKey: 'org-rec-large-remove-ok',
    });
    expect(removedLarge).toEqual({ item: null });
    expect(
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN),
      ).items,
    ).toEqual([]);

    // 2) Revalidating visibleProjectsFingerprint when enabling everyProject catches newly created projects.
    orgProjects = [
      {
        id: 1,
        externalId: PROJECT,
        name: 'Alpha',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        purpose: 'PROJECT',
        recommendedConnectorSetup: { added: [], removed: [] },
        capabilitySetupRevision: 0,
      },
    ];
    const snapshotBeforeNewProject =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { serverKey: 'linear' }),
      );
    expect(snapshotBeforeNewProject.visibleProjectsFingerprint).toEqual(
      expect.any(String),
    );

    orgProjects.push({
      id: 2,
      externalId: OTHER_PROJECT,
      name: 'Beta',
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: { added: [], removed: [] },
      capabilitySetupRevision: 0,
    });
    await expect(
      updateOrgProjects(ADMIN, {
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: false,
        changes: [{ projectId: PROJECT, recommend: true, recommending: false }],
        expectedVisibleProjectsFingerprint:
          snapshotBeforeNewProject.visibleProjectsFingerprint,
        idempotencyKey: 'org-rec-every-stale-visible',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.changed',
      },
    });

    // After refreshing, both Alpha and Beta are included with no silent exclusion on Beta.
    const snapshotAfterNewProject =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { serverKey: 'linear' }),
      );
    const enabledEvery =
      CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
        await updateOrgProjects(ADMIN, {
          serverKey: 'linear',
          everyProject: true,
          expectedEveryProject: false,
          changes: [
            { projectId: PROJECT, recommend: true, recommending: false },
            { projectId: OTHER_PROJECT, recommend: true, recommending: false },
          ],
          expectedVisibleProjectsFingerprint:
            snapshotAfterNewProject.visibleProjectsFingerprint,
          idempotencyKey: 'org-rec-every-fresh-visible',
        }),
      );
    expect(enabledEvery.item).toMatchObject({
      organizationDefault: true,
      excludedProjects: [],
      projectCount: 2,
    });

    // 3) Private projects are never mutated by org-default updates: existing
    // exclusions (even at the 10-item cap) and revision stay completely untouched.
    const existingPrivateRemoved = Array.from({ length: 10 }, (_, index) => ({
      kind: 'recommendedConnector' as const,
      serverKey: `private-opt-out-${index}`,
    }));
    orgProjects.push({
      id: 3,
      externalId: PRIVATE_PROJECT,
      name: 'Secret',
      state: 'ACTIVE',
      visibility: 'PRIVATE',
      purpose: 'PROJECT',
      recommendedConnectorSetup: {
        added: [],
        removed: existingPrivateRemoved,
      },
      capabilitySetupRevision: 0,
    });
    const enabledWithPrivate =
      CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
        await updateOrgProjects(ADMIN, {
          serverKey: 'slack',
          everyProject: true,
          expectedEveryProject: false,
          changes: [
            { projectId: PROJECT, recommend: true, recommending: false },
            { projectId: OTHER_PROJECT, recommend: true, recommending: false },
          ],
          idempotencyKey: 'org-rec-private-exclusions-untouched',
        }),
      );
    expect(enabledWithPrivate.item?.organizationDefault).toBe(true);
    const privateRow = orgProjects.find(
      (project) => project.externalId === PRIVATE_PROJECT,
    );
    expect(privateRow?.recommendedConnectorSetup).toEqual({
      added: [],
      removed: existingPrivateRemoved,
    });
    expect(privateRow?.capabilitySetupRevision).toBe(0);
  });

  test('supports bulk every-project saves above 2,048 projects, snapshot-bound membership pagination, and overview pagination/search above 200 connectors', async () => {
    // 1) Bulk applyEveryVisibleProject across 2,050 projects with 1 exclusion.
    orgProjects = Array.from({ length: 2050 }, (_, index) => ({
      id: index + 1,
      externalId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      name: `Project ${String(index + 1).padStart(4, '0')}`,
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: { added: [], removed: [] },
      capabilitySetupRevision: 0,
    }));
    const excludedId = orgProjects[1]!.externalId;
    const beforeBulk =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { serverKey: 'linear' }),
      );
    expect(beforeBulk.affectedProjectsFingerprint).toEqual(expect.any(String));

    const savedBulk =
      CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
        await updateOrgProjects(ADMIN, {
          serverKey: 'linear',
          everyProject: true,
          expectedEveryProject: false,
          applyEveryVisibleProject: true,
          expectedVisibleProjectsFingerprint:
            beforeBulk.visibleProjectsFingerprint,
          expectedAffectedProjectsFingerprint:
            beforeBulk.affectedProjectsFingerprint,
          changes: [
            { projectId: excludedId, recommend: false, recommending: false },
          ],
          idempotencyKey: 'org-rec-bulk-every-2050',
        }),
      );
    expect(savedBulk.item).toMatchObject({
      organizationDefault: true,
      projectCount: 2049,
      excludedProjects: [{ id: excludedId, name: 'Project 0002' }],
    });

    // 2) Snapshot-bound projectsCursor refuses with changed if a rename shifts
    // name-ordered pagination between pages, while keeping affectedProjectsFingerprint
    // order-independent for write preconditions.
    const page1 =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { serverKey: 'linear' }),
      );
    expect(page1.nextProjectsCursor).toMatch(/^2048:[0-9a-f]{64}$/);
    // Rename Project 0001 to sort after Project 2050 without changing the ID set.
    Object.assign(orgProjects[0]!, { name: 'ZZZ Project 0001' });
    await expect(
      listOrg(ADMIN, {
        serverKey: 'linear',
        projectsCursor: page1.nextProjectsCursor ?? undefined,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.changed',
      },
    });
    const afterRename =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { serverKey: 'linear' }),
      );
    expect(afterRename.affectedProjectsFingerprint).toBe(
      page1.affectedProjectsFingerprint,
    );
    expect(afterRename.nextProjectsCursor).not.toBe(page1.nextProjectsCursor);
    // Membership changes also invalidate the cursor.
    Object.assign(orgProjects[0]!, {
      recommendedConnectorSetup: {
        added: [],
        removed: [{ kind: 'recommendedConnector', serverKey: 'linear' }],
      },
    });
    await expect(
      listOrg(ADMIN, {
        serverKey: 'linear',
        projectsCursor: afterRename.nextProjectsCursor ?? undefined,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.changed',
      },
    });

    // 3) Overview pagination and full-set search cover >200 connectors without hiding rows.
    orgDefaults.recommendedConnectorItems = [];
    orgProjects = Array.from({ length: 21 }, (_, pIdx) => ({
      id: pIdx + 1,
      externalId: `00000000-0000-4000-8000-${String(pIdx + 1).padStart(12, '0')}`,
      name: `Org Project ${pIdx + 1}`,
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: {
        added: Array.from({ length: 10 }, (_, cIdx) => ({
          kind: 'recommendedConnector' as const,
          serverKey: `conn-${String(pIdx * 10 + cIdx + 1).padStart(3, '0')}`,
        })),
        removed: [],
      },
      capabilitySetupRevision: 0,
    }));

    const overview1 =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN),
      );
    expect(overview1.totalCount).toBe(210);
    expect(overview1.items).toHaveLength(200);
    expect(overview1.nextCursor).toMatch(/^200:[0-9a-f]{64}$/);

    const overview2 =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { cursor: overview1.nextCursor ?? undefined }),
      );
    expect(overview2.totalCount).toBe(210);
    expect(overview2.items).toHaveLength(10);
    expect(overview2.nextCursor).toBeNull();
    expect(overview2.items[9]?.serverKey).toBe('conn-210');

    // Full-set search finds connectors sorted beyond the 200-row page cap.
    const searched =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN, { query: 'conn-210' }),
      );
    expect(searched.totalCount).toBe(1);
    expect(searched.items.map((item) => item.serverKey)).toEqual(['conn-210']);
    expect(searched.nextCursor).toBeNull();
  });

  test('withOrganizationRecommendationWriteGate rejects overlapping same-org writes before opening a transaction', async () => {
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      void withOrganizationRecommendationWriteGate(ORG.externalId, async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
      });
    });
    await firstEntered;

    let secondRan = false;
    await expect(
      withOrganizationRecommendationWriteGate(ORG.externalId, async () => {
        secondRan = true;
      }),
    ).rejects.toMatchObject({
      code: 'changed',
    } satisfies Partial<OrganizationRecommendedConnectorError>);
    expect(secondRan).toBe(false);

    releaseFirst();
    // Next microtask releases the gate so a subsequent write proceeds.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(
      withOrganizationRecommendationWriteGate(ORG.externalId, async () => 'ok'),
    ).resolves.toBe('ok');
  });

  test('reads organization defaults and project setups in one snapshot transaction', async () => {
    orgDefaults = {
      recommendedConnectorItems: [
        { kind: 'recommendedConnector', serverKey: 'linear' },
      ],
      revision: 1,
    };
    let snapshotCalls = 0;
    let outerReadCalled = false;
    const baseStore = buildOrgStore();
    setOrganizationRecommendedConnectorsStoreForTests({
      ...baseStore,
      readDefaults: async () => {
        outerReadCalled = true;
        return { recommendedConnectorItems: [], revision: 2 };
      },
      listProjects: async () => {
        outerReadCalled = true;
        return orgProjects;
      },
      snapshot: async (read) => {
        snapshotCalls += 1;
        const frozenDefaults = {
          recommendedConnectorItems: [...orgDefaults.recommendedConnectorItems],
          revision: orgDefaults.revision,
        };
        const frozenProjects = orgProjects.map((project) => ({ ...project }));
        return read({
          ...baseStore,
          readDefaults: async () => {
            // Mutate live state mid-read to simulate a concurrent save converting
            // the org default into a project-specific addition.
            orgDefaults = { recommendedConnectorItems: [], revision: 2 };
            return frozenDefaults;
          },
          listProjects: async () => frozenProjects,
        });
      },
    });

    const listed =
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await listOrg(ADMIN),
      );
    expect(snapshotCalls).toBe(1);
    expect(outerReadCalled).toBe(false);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      serverKey: 'linear',
      organizationDefault: true,
      projectCount: 2,
    });
  });
});
