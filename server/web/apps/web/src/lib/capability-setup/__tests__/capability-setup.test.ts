import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { standIn } from '@/test/stand-in';
import {
  CanopyJsonValueSchema,
  CapabilitySetupSuggestedBotItemSchema,
  CatalogOrganizationDefaultsGetResultSchema,
  CatalogOrganizationDefaultsUpdateResultSchema,
  CatalogOrganizationRecommendedConnectorsListResultSchema,
  CatalogProjectSetupGetResultSchema,
  CatalogProjectSetupUpdateResultSchema,
  CatalogRecommendedConnectorCandidatesResultSchema,
  CatalogRecommendedConnectorProjectsUpdateResultSchema,
  CatalogRecommendedConnectorsListResultSchema,
  isBoundedCanopyJsonValue,
} from '@canopy/protocol/canopy-core';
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
import type { McpConnectionStatusRow } from '@/lib/mcp-connections/service';
import {
  setCapabilitySetupStoreForTests,
  WEB_CORE_CAPABILITY_SETUP_HANDLERS,
} from '@/lib/web-core/catalogs/capability-setup';
import {
  setOrganizationRecommendedConnectorsStoreForTests,
  setRecommendedConnectorsStoreForTests,
  WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS,
} from '@/lib/web-core/catalogs/recommended-connectors';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { Prisma } from '../../../../generated/client';
import { readOrganizationCapabilityLayer } from '../organization-layer';
import {
  withOrganizationRecommendationWriteGate,
  type OrganizationRecommendedConnectorProjectRow,
  type OrganizationRecommendedConnectorsStore,
} from '../organization-recommended-connectors';
import {
  recommendationsLeaving,
  type RecommendationDismissal,
  type RecommendedConnectorsStore,
} from '../recommended-connectors';
import {
  capabilitySetupDigestInput,
  OrganizationDefaultsUpdateReceiptSchema,
  organizationDefaultsUpdateResult,
  updateOrganizationCapabilityDefaults,
  type CapabilitySetupStore,
  type ConnectorRecord,
  type OrganizationBotRecord,
  type OrganizationItemRecord,
  type RecommendedCatalogServer,
  type RecommendedConnectorCandidatesStore,
} from '../service';

let mockCandidatesStore: RecommendedConnectorCandidatesStore;
const mockOutcomes = new Map<string, unknown>();
jest.mock('server-only', () => ({}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({ kind: 'user', key: 'm' }),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/capability-setup/prisma-store', () => ({
  get prismaCapabilitySetupStore() {
    return mockCandidatesStore;
  },
  createPrismaCapabilitySetupStore: () => ({}),
}));
jest.mock('@/lib/web-core/idempotency', () => {
  const keyed = async (
    session: { principalId: string },
    operation: { name: string },
    key: string,
    _params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => {
    const id = [session.principalId, operation.name, key].join('|');
    if (!mockOutcomes.has(id)) mockOutcomes.set(id, await run({}));
    return mockOutcomes.get(id);
  };
  return { withTransactionalIdempotency: keyed, withIdempotency: keyed };
});

type Role = 'OWNER' | 'ADMIN' | 'MEMBER';
type ProjectRow = OrganizationRecommendedConnectorProjectRow & {
  setup: unknown;
  issueTracker?: unknown;
};
type Bot = OrganizationBotRecord & { organizationId: number | null };

const uuid = (tail: string) => `00000000-0000-4000-8000-${tail}`;
const ORG = { id: 1, externalId: uuid('0000000000aa') };
const OTHER_ORG = 2;
const PROJECT = uuid('0000000000b1');
const OTHER_PROJECT = uuid('0000000000b2');
const PRIVATE_PROJECT = uuid('0000000000b3');
const ARCHIVED_PROJECT = uuid('0000000000b4');
const [ADMIN, MEMBER, STRANGER, CREATOR, OWNER] = [10, 11, 12, 13, 14];

const skill = (id: string) => ({ kind: 'skill' as const, id });
const REVIEW = skill(uuid('00000000c001'));
const STYLE = skill(uuid('00000000c002'));
const FOREIGN = skill(uuid('00000000c003'));
const PLUGIN = {
  kind: 'marketplacePlugin' as const,
  ref: {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/plugins' },
    plugin_name: 'lint',
  },
};
const connection = (id: string) => ({ kind: 'connector' as const, id });
const SLACK = connection(uuid('00000000d001'));
const LINEAR = connection(uuid('00000000d002'));
const OTHER_ORG_SLACK = connection(uuid('00000000d003'));
const PERSONAL_SLACK = connection(uuid('00000000d004'));
const DESIGN_BOT = uuid('00000000e001');
const TRIAGE_BOT = uuid('00000000e002');
const FOREIGN_BOT = uuid('00000000e003');
const bot = (botId: string, shareVersion = 1) => ({
  kind: 'suggestedBot' as const,
  botId,
  shareVersion,
});
const service = (serverKey: string) => ({
  kind: 'recommendedConnector' as const,
  serverKey,
});

let roles: Map<number, Role>;
let demotedAtLock: number | null;
let defaults: {
  items: unknown;
  connectorItems: unknown;
  recommendedConnectorItems: unknown;
  suggestedBotItems: unknown;
  issueTracker: unknown;
  revision: number;
};
let projects: ProjectRow[];
let records: OrganizationItemRecord[];
let connections: ConnectorRecord[];
let bots: Bot[];
let hides: Set<string>;
let catalog: Array<RecommendedCatalogServer & { brandId: string }>;
let dismissals: Array<RecommendationDismissal & { userId: number }>;
let accounts: McpConnectionStatusRow[];
let projectUsers: Set<number>;

const projectRow = (
  id: number,
  externalId: string,
  name: string,
  change: Partial<ProjectRow> = {},
): ProjectRow => ({
  id,
  externalId,
  name,
  state: 'ACTIVE',
  visibility: 'ORGANIZATION',
  purpose: 'PROJECT',
  recommendedConnectorSetup: { added: [], removed: [] },
  capabilitySetupRevision: 0,
  setup: null,
  ...change,
});
const server = (
  key: string,
  change: Partial<RecommendedCatalogServer & { brandId: string }> = {},
) => ({
  key,
  name: key[0].toUpperCase() + key.slice(1),
  logoUrl: null,
  desktopOnly: false,
  available: true,
  brandId: 'test-brand',
  ...change,
});
const connectionRecord = (
  { id }: { id: string },
  name: string,
  serverKey: string,
  ownerOrganizationId: number | null,
): ConnectorRecord => ({
  id,
  name,
  serverKey,
  configId: 'default',
  identityKind: 'bot',
  status: 'connected',
  ownerOrganizationId,
  connectedByName: 'Dana Chen',
});
const botRecord = (id: string, name: string, organizationId: number): Bot => ({
  id,
  name,
  description: `About ${name}`,
  contentHash: 'a'.repeat(64),
  organizationId,
  shareVersion: 1,
});
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const projectOf = (match: number | string) => {
  const found = projects.find(
    (row) => row.id === match || row.externalId === match,
  );
  if (!found) throw new Error(`no project ${match}`);
  return found;
};
function saveProject(id: number, expected: number, change: object) {
  if (projectOf(id).capabilitySetupRevision !== expected) return false;
  projects = projects.map((row) =>
    row.id === id
      ? { ...row, ...change, capabilitySetupRevision: expected + 1 }
      : row,
  );
  return true;
}
function moveBot(id: string, organizationId: number | null | undefined) {
  bots = bots.flatMap((row) => {
    if (row.id !== id) return [row];
    if (organizationId === undefined) return [];
    return [{ ...row, organizationId, shareVersion: row.shareVersion + 1 }];
  });
}

const catalogServers = async (brandId: string, keys: readonly string[]) =>
  catalog.filter((row) => row.brandId === brandId && keys.includes(row.key));

const store: CapabilitySetupStore = {
  catalogServers,
  organization: async (externalId) =>
    externalId === ORG.externalId ? ORG : null,
  role: async (_organization, userId) => roles.get(userId) ?? null,
  lockRole: async (_organization, userId) =>
    userId === demotedAtLock ? 'MEMBER' : (roles.get(userId) ?? null),
  projectAccess: async (userId, projectId) => {
    const row = projects.find((project) => project.externalId === projectId);
    if (!row || !roles.has(userId)) return null;
    return {
      trackedWorkspaceId: row.id,
      projectExternalId: projectId,
      organization: ORG,
      canRead: true,
      canEdit: userId === ADMIN || userId === CREATOR,
    };
  },
  readDefaults: async () => defaults,
  writeDefaults: async (_organization, written, expected) => {
    if (expected !== defaults.revision) return { ok: false };
    defaults = {
      items: json(written.items),
      connectorItems: json(written.connectorItems),
      recommendedConnectorItems: json(written.recommendedConnectorItems),
      suggestedBotItems: json(written.suggestedBotItems),
      issueTracker:
        written.issueTracker === undefined
          ? defaults.issueTracker
          : written.issueTracker,
      revision: expected + 1,
    };
    return { ok: true, revision: expected + 1 };
  },
  readProjectSetup: async (id) => ({
    ...projectOf(id),
    revision: projectOf(id).capabilitySetupRevision,
  }),
  writeProjectSetup: async (id, setup, expected, recommended, issueTracker) =>
    saveProject(id, expected, {
      setup: json(setup),
      recommendedConnectorSetup: json(recommended),
      ...(issueTracker !== undefined && { issueTracker }),
    })
      ? { ok: true, revision: expected + 1 }
      : { ok: false },
  suggestedBotHides: async (userId, organizationId, ids) =>
    ids.filter((id) => hides.has(`${userId}|${organizationId}|${id}`)),
  setSuggestedBotHide: async (userId, organizationId, id, hidden) => {
    const key = `${userId}|${organizationId}|${id}`;
    if (hidden) hides.add(key);
    else hides.delete(key);
  },
  organizationBots: async (organizationId, viewer, refs) => {
    const role = roles.get(viewer.userId);
    if (!role || (viewer.editor && role === 'MEMBER')) return [];
    return bots.filter(
      (row) =>
        row.organizationId === organizationId &&
        (!refs ||
          refs.some(
            (ref) =>
              ref.botId === row.id && ref.shareVersion === row.shareVersion,
          )),
    );
  },
  items: async (refs) =>
    records.filter((row) =>
      refs.some((ref) => ref.kind === row.kind && ref.id === row.id),
    ),
  ownedItems: async (organizationId) =>
    records.filter((row) => row.ownerOrganizationId === organizationId),
  connections: async (ids) => connections.filter((row) => ids.includes(row.id)),
  ownedConnections: async (organizationId) =>
    connections.filter((row) => row.ownerOrganizationId === organizationId),
  canUseSharedConnections: async (userId) => projectUsers.has(userId),
};

const memberStore: RecommendedConnectorsStore = {
  setup: store,
  organizations: async (userId) =>
    roles.has(userId) ? [{ ...ORG, name: 'Acme' }] : [],
  projects: async (userId, _organizations, only) =>
    projectUsers.has(userId) && (only ?? PROJECT) === PROJECT
      ? [
          {
            trackedWorkspaceId: projectOf(PROJECT).id,
            externalId: PROJECT,
            name: 'Alpha',
            organizationId: ORG.id,
          },
        ]
      : [],
  lockScope: async () => undefined,
  accounts: async () => accounts,
  accountEligible: async (brand, requestBrand) => brand === requestBrand,
  dismissals: async (userId) =>
    dismissals.filter((row) => row.userId === userId),
  setDismissal: async (userId, scope) => {
    dismissals.push({ ...scope, userId });
  },
  clearDismissal: async (userId, scope, serverKey) => {
    const scopeKey =
      scope.kind === 'project' ? `project:${scope.projectId}` : 'organization';
    dismissals = dismissals.filter(
      (row) =>
        row.userId !== userId ||
        row.scopeKey !== scopeKey ||
        row.serverKey !== serverKey,
    );
  },
};

const organizationStore: OrganizationRecommendedConnectorsStore = {
  organization: store.organization,
  role: store.role,
  lockRole: store.lockRole,
  lockOrganizationWrite: async () => undefined,
  readDefaults: async () => defaults,
  listProjects: async () => projects,
  writeProjectSetup: async (id, expected, recommendedConnectorSetup) =>
    saveProject(id, expected, { recommendedConnectorSetup }),
  writeDefaults: async (_organization, expected, items) => {
    if (defaults.revision !== expected) return false;
    defaults = {
      ...defaults,
      recommendedConnectorItems: items,
      revision: expected + 1,
    };
    return true;
  },
  deleteDismissals: async (organizationId, scopes) => {
    dismissals = dismissals.filter(
      (row) =>
        row.organizationId !== organizationId ||
        !scopes.some(
          (scope) =>
            scope.scopeKey === row.scopeKey &&
            scope.serverKeys.includes(row.serverKey),
        ),
    );
  },
  catalogServers,
};

beforeEach(() => {
  mockOutcomes.clear();
  roles = new Map<number, Role>([
    [OWNER, 'OWNER'],
    [ADMIN, 'ADMIN'],
    [MEMBER, 'MEMBER'],
    [CREATOR, 'MEMBER'],
  ]);
  demotedAtLock = null;
  defaults = {
    items: [],
    connectorItems: [],
    recommendedConnectorItems: [],
    suggestedBotItems: [],
    issueTracker: null,
    revision: 0,
  };
  projects = [
    projectRow(100, PROJECT, 'Alpha'),
    projectRow(101, OTHER_PROJECT, 'Beta'),
  ];
  records = [
    { ...REVIEW, name: 'Review', description: 'Reviews' },
    { ...STYLE, name: 'Style', description: null },
  ].map((row) => ({
    ...row,
    ownerOrganizationId: ORG.id,
    sharedByName: 'Dana Chen',
  }));
  records.push({
    ...FOREIGN,
    name: 'Foreign',
    description: null,
    ownerOrganizationId: OTHER_ORG,
  });
  connections = [
    connectionRecord(SLACK, 'Acme Slack', 'slack', ORG.id),
    connectionRecord(LINEAR, 'Acme Linear', 'linear', ORG.id),
    connectionRecord(OTHER_ORG_SLACK, 'Globex Slack', 'slack', OTHER_ORG),
    connectionRecord(PERSONAL_SLACK, 'My Slack', 'slack', null),
  ];
  bots = [
    botRecord(DESIGN_BOT, 'Design Bot', ORG.id),
    botRecord(TRIAGE_BOT, 'Triage Bot', ORG.id),
    botRecord(FOREIGN_BOT, 'Foreign Bot', OTHER_ORG),
  ];
  hides = new Set();
  catalog = [
    server('slack', { logoUrl: 'https://x.test/slack.png' }),
    server('linear'),
    server('inactive', { available: false }),
    server('other-brand', { brandId: 'other-brand' }),
    server('desktop', { desktopOnly: true, available: false }),
    server('long-logo', { logoUrl: `https://x.test/${'l'.repeat(600)}` }),
  ];
  dismissals = [];
  accounts = [];
  projectUsers = new Set([MEMBER]);
  mockCandidatesStore = {
    ...store,
    listCatalogServers: async (brandId) =>
      catalog.filter((row) => row.brandId === brandId),
  };
  setCapabilitySetupStoreForTests(store);
  setRecommendedConnectorsStoreForTests(memberStore);
  setOrganizationRecommendedConnectorsStoreForTests(organizationStore);
});
afterAll(() => {
  setCapabilitySetupStoreForTests(null);
  setRecommendedConnectorsStoreForTests(null);
  setOrganizationRecommendedConnectorsStoreForTests(null);
});

function session(userId: number, isAnonymous = false): WebCoreSession {
  return standIn({
    brandId: 'test-brand',
    principalId: `user:${userId}`,
    user: { id: userId, isAnonymous },
  });
}
const operationOf = (name: string) => {
  const operation = {
    ...WEB_CORE_CAPABILITY_SETUP_HANDLERS,
    ...WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS,
  }[`core.catalog.${name}`];
  if (!operation) throw new Error(`no handler for ${name}`);
  return operation;
};
let keys = 0;
async function call(
  name: string,
  userId: number,
  params: object,
  key = `call-${(keys += 1)}`,
): Promise<unknown> {
  const writes = /update|hide|dismiss$/.test(name);
  return operationOf(name).handle({
    session: session(userId),
    params: writes ? { ...params, _meta: { idempotencyKey: key } } : params,
  });
}
async function refusalPayload(answer: Promise<unknown>): Promise<unknown> {
  const error: unknown = await answer.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof Error) || !('payload' in error))
    throw new Error(`not refused: ${String(error)}`);
  return error.payload;
}
async function refused(answer: Promise<unknown>) {
  const { kind, code } = Object(await refusalPayload(answer));
  return [kind, String(code ?? '').replace(/^core\.catalog\.\w+\./, '')];
}
const INVALID_ITEM = ['invalid_argument', 'invalidItem'];
const CHANGED = ['failed_precondition', 'changed'];

const inOrganization = { organizationId: ORG.externalId };
const readDefaults = async (userId: number) =>
  CatalogOrganizationDefaultsGetResultSchema.parse(
    await call('organizationDefaults.get', userId, inOrganization),
  );
const saveDefaults = async (userId: number, change: object, key?: string) =>
  CatalogOrganizationDefaultsUpdateResultSchema.parse(
    await call(
      'organizationDefaults.update',
      userId,
      {
        ...inOrganization,
        expectedRevision: defaults.revision,
        items: [],
        ...change,
      },
      key,
    ),
  );
const readSetup = async (userId: number, projectId = PROJECT) =>
  CatalogProjectSetupGetResultSchema.parse(
    await call('projectSetup.get', userId, { projectId }),
  );
const saveSetup = async (userId: number, change: object) =>
  CatalogProjectSetupUpdateResultSchema.parse(
    await call('projectSetup.update', userId, {
      projectId: PROJECT,
      expectedRevision: projectOf(PROJECT).capabilitySetupRevision,
      added: [],
      removed: [],
      dismissedRecommendations: [],
      ...change,
    }),
  );
const refsOf = (rows: ReadonlyArray<{ ref: unknown }> | undefined) =>
  rows?.map((row) => row.ref);

it('serves the recommendation operations to a signed-in person, never a guest', async () => {
  for (const name of [
    'recommendedConnectors.list',
    'recommendedConnectors.candidates',
    'recommendedConnectors.organization.list',
    'recommendedConnectors.projects.update',
  ]) {
    expect(await operationOf(name).available?.(session(ADMIN))).toBe(true);
    expect(await operationOf(name).available?.(session(ADMIN, true))).toBe(
      false,
    );
  }
});

describe('organization defaults', () => {
  it('are read by members, changed by owners and admins, and hidden from everyone else', async () => {
    for (const editor of [OWNER, ADMIN]) {
      const saved = await saveDefaults(editor, { items: [REVIEW, REVIEW] });
      expect(saved.items).toMatchObject([
        { ref: REVIEW, name: 'Review', available: true },
      ]);
      expect(JSON.stringify(saved)).not.toContain('Dana Chen');
    }
    const read = await readDefaults(MEMBER);
    expect(read).toMatchObject({
      revision: 2,
      canEdit: false,
      items: [{ ref: REVIEW, sharedBy: { name: 'Dana Chen' } }],
    });
    expect(refsOf(read.candidates)).toEqual([REVIEW, STYLE]);
    expect((await readDefaults(ADMIN)).canEdit).toBe(true);

    expect(await refused(saveDefaults(MEMBER, { items: [STYLE] }))).toEqual([
      'permission_denied',
      '',
    ]);
    demotedAtLock = ADMIN;
    expect(await refused(saveDefaults(ADMIN, { items: [STYLE] }))).toEqual([
      'permission_denied',
      '',
    ]);
    for (const attempt of [readDefaults(STRANGER), saveDefaults(STRANGER, {})])
      expect(await refused(attempt)).toEqual(['not_found', 'notFound']);
    expect(refsOf((await readDefaults(MEMBER)).items)).toEqual([REVIEW]);
  });

  it('read an editor’s role under a lock, taking the organization’s first as a demotion does', async () => {
    const { createPrismaCapabilitySetupStore } =
      jest.requireActual<typeof import('../prisma-store')>('../prisma-store');
    const locks: string[] = [];
    const locking = createPrismaCapabilitySetupStore(
      standIn({
        $queryRaw: async (sql: TemplateStringsArray) => {
          locks.push(sql.join('?').replace(/\s+/g, ' ').trim());
          return [{ id: ORG.id, role: 'ADMIN' }];
        },
      }),
    );
    expect(await locking.lockRole(ORG.id, ADMIN)).toBe('ADMIN');
    expect(locks).toEqual([
      expect.stringMatching(/FROM organizations .*FOR KEY SHARE$/),
      expect.stringMatching(/FROM organization_users .*FOR SHARE$/),
    ]);
  });

  it('keep the first of two changes made from the same page, and apply a retried one once', async () => {
    const first = { items: [REVIEW], expectedRevision: 0 };
    await saveDefaults(ADMIN, first, 'retried');
    expect((await saveDefaults(ADMIN, first, 'retried')).revision).toBe(1);
    expect(
      await refused(
        saveDefaults(ADMIN, { items: [STYLE], expectedRevision: 0 }),
      ),
    ).toEqual(['conflict', 'revisionConflict']);
    expect(refsOf((await readDefaults(ADMIN)).items)).toEqual([REVIEW]);
  });

  it.each([
    ['another organization’s skill', { items: [FOREIGN] }],
    ['a marketplace plugin', { items: [PLUGIN] }],
    ['another organization’s connection', { connectors: [OTHER_ORG_SLACK] }],
    ['a person’s own connection', { connectors: [PERSONAL_SLACK] }],
    ['another organization’s Bot', { suggestedBots: [bot(FOREIGN_BOT)] }],
    ['an unknown Bot', { suggestedBots: [bot(uuid('00000000e0ff'))] }],
    ['a Bot’s other share version', { suggestedBots: [bot(DESIGN_BOT, 2)] }],
  ])('refuse %s', async (_what, change) => {
    expect(await refused(saveDefaults(ADMIN, change))).toEqual(INVALID_ITEM);
    expect(defaults.revision).toBe(0);
  });

  it('keep connections, suggested Bots and recommendations when an older app saves without them', async () => {
    await saveDefaults(ADMIN, {
      connectors: [SLACK],
      suggestedBots: [bot(DESIGN_BOT)],
      recommendedConnectors: [service('linear')],
    });
    await saveDefaults(ADMIN, { items: [STYLE] });
    const read = await readDefaults(MEMBER);
    expect(refsOf(read.items)).toEqual([STYLE]);
    expect(read.connectors?.items).toMatchObject([
      {
        ref: SLACK,
        name: 'Acme Slack',
        identityKind: 'bot',
        connectedBy: { name: 'Dana Chen' },
      },
    ]);
    expect(read.suggestedBots?.items).toMatchObject([{ ref: bot(DESIGN_BOT) }]);
    expect(refsOf(read.recommendedConnectors?.items)).toEqual([
      service('linear'),
    ]);
  });

  it('clip a long name and description, and hide the details of a skill that left the organization', async () => {
    records[0] = {
      ...records[0],
      name: '😀'.repeat(300),
      description: `😀${'x'.repeat(5000)}`,
    };
    const { items } = await saveDefaults(ADMIN, { items: [REVIEW, STYLE] });
    expect(items[0]?.name).toHaveLength(512);
    expect(items[0]?.description).toHaveLength(4000);

    records[1] = {
      ...records[1],
      name: 'Private now',
      ownerOrganizationId: null,
    };
    expect((await readSetup(MEMBER)).effective[1]?.item).toEqual({
      ref: STYLE,
      name: STYLE.id,
      description: null,
      sharedBy: null,
      available: false,
    });
  });
});

describe('a project’s own setup', () => {
  const inForce = async (projectId?: string) =>
    (await readSetup(MEMBER, projectId)).effective.map(({ item, source }) => [
      item.ref,
      source,
    ]);

  it('starts from the organization defaults, and changes only this project', async () => {
    await saveDefaults(ADMIN, { items: [REVIEW, STYLE] });
    const inherited = [
      [REVIEW, 'organization'],
      [STYLE, 'organization'],
    ];
    expect(await inForce()).toEqual(inherited);

    const own = [
      [STYLE, 'project'],
      [PLUGIN, 'project'],
    ];
    await saveSetup(ADMIN, { added: [STYLE, PLUGIN], removed: [REVIEW] });
    expect(await inForce()).toEqual(own);
    expect(await inForce(OTHER_PROJECT)).toEqual(inherited);

    await saveDefaults(ADMIN, { items: [] });
    expect(await inForce()).toEqual(own);
    expect(await inForce(OTHER_PROJECT)).toEqual([]);
  });

  it('is changed only by someone who administers the project, one change at a time', async () => {
    expect(await readSetup(MEMBER)).toMatchObject({ canEdit: false });
    expect(await refused(saveSetup(MEMBER, { added: [STYLE] }))).toEqual([
      'permission_denied',
      '',
    ]);
    expect(await refused(readSetup(STRANGER))).toEqual([
      'not_found',
      'notFound',
    ]);
    expect((await saveSetup(CREATOR, { added: [STYLE] })).revision).toBe(1);
    expect(await refused(saveSetup(ADMIN, { expectedRevision: 0 }))).toEqual([
      'conflict',
      'revisionConflict',
    ]);
    expect(await inForce()).toEqual([[STYLE, 'project']]);
  });

  it('refuses another organization’s skill and a plugin pinned to a commit', async () => {
    const pinned = {
      ...PLUGIN,
      ref: { ...PLUGIN.ref, revision: 'ab'.repeat(20) },
    };
    for (const change of [
      { added: [FOREIGN] },
      { added: [pinned] },
      { removed: [pinned] },
      { added: [PLUGIN, pinned] },
    ])
      expect(await refused(saveSetup(ADMIN, change))).toEqual(INVALID_ITEM);
    expect(await inForce()).toEqual([]);
  });

  it('adds, switches off and limits shared connections for this project only', async () => {
    const inUse = async (projectId?: string) =>
      (await readSetup(MEMBER, projectId)).connectors?.effective.map(
        ({ item, source, limit }) => [item.ref, source, limit],
      );
    await saveDefaults(ADMIN, { connectors: [SLACK] });
    expect(await inUse()).toEqual([[SLACK, 'organization', null]]);

    const limits = { [SLACK.id]: ['read_channel', 'read_channel'] };
    await saveSetup(ADMIN, {
      connectors: { added: [LINEAR], removed: [], limits },
    });
    expect(await inUse()).toEqual([
      [SLACK, 'organization', ['read_channel']],
      [LINEAR, 'project', null],
    ]);

    await saveSetup(ADMIN, {
      connectors: { added: [LINEAR], removed: [SLACK], limits: {} },
    });
    await saveSetup(ADMIN, { added: [STYLE] });
    expect(await inUse()).toEqual([[LINEAR, 'project', null]]);
    expect(await inUse(OTHER_PROJECT)).toEqual([[SLACK, 'organization', null]]);
  });

  it('lets only organization owners and admins change its shared connections', async () => {
    const using = (added: object[], limits = {}) => ({
      connectors: { added, removed: [], limits },
    });
    await saveSetup(ADMIN, using([LINEAR]));
    expect((await readSetup(ADMIN)).connectors).toMatchObject({
      canEdit: true,
      candidates: [{ ref: SLACK }, { ref: LINEAR }],
    });
    expect(await readSetup(CREATOR)).toMatchObject({
      canEdit: true,
      connectors: { canEdit: false, canUse: false, candidates: [] },
    });
    expect((await readSetup(MEMBER)).connectors?.canUse).toBe(true);
    for (const change of [
      using([LINEAR, SLACK]),
      using([LINEAR], { [LINEAR.id]: [] }),
    ])
      expect(await refused(saveSetup(CREATOR, change))).toEqual([
        'permission_denied',
        '',
      ]);
    const saved = await saveSetup(CREATOR, {
      ...using([LINEAR]),
      added: [STYLE],
    });
    expect(refsOf(saved.added)).toEqual([STYLE]);
    for (const change of [
      using([OTHER_ORG_SLACK]),
      using([], { [LINEAR.id]: [] }),
    ])
      expect(await refused(saveSetup(ADMIN, change))).toEqual(INVALID_ITEM);
  });
});

describe('the issue tracker', () => {
  const LINEAR_TRACKER = { providerId: 'linear', site: null };
  const ACME = { providerId: 'acme-tracker', site: 'one.acme.example' };
  const inForce = async () =>
    Promise.all(
      [PROJECT, OTHER_PROJECT].map(async (project) => {
        const { issueTracker } = await readSetup(MEMBER, project);
        return [issueTracker?.chosen, issueTracker?.organizationDefault];
      }),
    );

  it('is the organization’s in every project that chose none, and stays through a save that does not name it', async () => {
    expect(await inForce()).toEqual([
      [null, null],
      [null, null],
    ]);
    await saveDefaults(ADMIN, { issueTracker: ACME });
    await saveSetup(CREATOR, { issueTracker: LINEAR_TRACKER });
    await saveDefaults(ADMIN, { items: [REVIEW] });
    await saveSetup(CREATOR, { removed: [REVIEW] });
    expect(await inForce()).toEqual([
      [LINEAR_TRACKER, ACME],
      [null, ACME],
    ]);
    await saveDefaults(ADMIN, { issueTracker: null });
    expect(await inForce()).toEqual([
      [LINEAR_TRACKER, null],
      [null, null],
    ]);
    await saveSetup(CREATOR, { issueTracker: null });
    expect((await inForce())[0]).toEqual([null, null]);
  });

  it('is changed only by who may change the rest, to a tracker that exists, and every member sees it', async () => {
    await saveDefaults(ADMIN, { issueTracker: ACME });
    const change = { issueTracker: LINEAR_TRACKER };
    for (const attempt of [
      saveDefaults(MEMBER, change),
      saveDefaults(CREATOR, change),
      saveSetup(MEMBER, change),
    ])
      expect(await refused(attempt)).toEqual(['permission_denied', '']);
    for (const issueTracker of [
      { providerId: 'github', site: null },
      { ...ACME, token: 'not-stored' },
    ])
      expect((await refused(saveDefaults(ADMIN, { issueTracker })))[0]).toBe(
        'invalid_argument',
      );
    expect(await readDefaults(MEMBER)).toMatchObject({
      canEdit: false,
      issueTracker: ACME,
    });
    expect((await inForce())[0]).toEqual([null, ACME]);
  });

  it('stays stored when this server can’t read one a newer server saved', async () => {
    const newer = { providerId: 'Newer Tracker', site: null };
    defaults = { ...defaults, issueTracker: newer };
    saveProject(100, 0, { issueTracker: newer });
    expect((await saveDefaults(ADMIN, {})).issueTracker).toBeNull();
    await saveSetup(ADMIN, {});
    expect(await inForce()).toEqual([
      [null, null],
      [null, null],
    ]);
    expect([defaults, projectOf(PROJECT)]).toMatchObject([
      { issueTracker: newer },
      { issueTracker: newer },
    ]);
  });
});

describe('suggested Bots', () => {
  const suggest = (...suggestedBots: object[]) => ({ suggestedBots });
  const suggestedTo = async (userId: number) =>
    (await readDefaults(userId)).suggestedBots?.items.map(
      (entry) => CapabilitySetupSuggestedBotItemSchema.parse(entry).ref,
    );
  const offeredTo = async (userId: number) =>
    (await readDefaults(userId)).suggestedBots?.candidates.map(
      (entry) => CapabilitySetupSuggestedBotItemSchema.parse(entry).ref,
    );

  it('reach every member, and only owners and admins are offered more', async () => {
    const saved = await saveDefaults(
      OWNER,
      suggest(bot(DESIGN_BOT.toUpperCase()), bot(DESIGN_BOT)),
    );
    expect(saved.suggestedBots?.items).toEqual([
      {
        ref: bot(DESIGN_BOT),
        name: 'Design Bot',
        description: 'About Design Bot',
        contentHash: 'a'.repeat(64),
      },
    ]);
    expect(await suggestedTo(MEMBER)).toEqual([bot(DESIGN_BOT)]);
    expect(await offeredTo(MEMBER)).toEqual([]);
    expect(await offeredTo(ADMIN)).toEqual([bot(DESIGN_BOT), bot(TRIAGE_BOT)]);
    await saveDefaults(ADMIN, suggest(bot(TRIAGE_BOT)));
    expect(await suggestedTo(MEMBER)).toEqual([bot(TRIAGE_BOT)]);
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
    expect(migration).toContain(
      'NEW.share_version := OLD.share_version + 1; ELSE NEW.share_version := OLD.share_version;',
    );
  });

  it.each([
    ['sharing stops', [null]],
    ['it is shared again after a stop', [null, ORG.id]],
    ['it goes to another organization and back', [OTHER_ORG, ORG.id]],
    ['it is deleted', [undefined]],
  ])('end when %s, until an admin approves it again', async (_what, moves) => {
    const first = {
      ...suggest(bot(DESIGN_BOT), bot(TRIAGE_BOT)),
      expectedRevision: 0,
    };
    await saveDefaults(ADMIN, first, 'first');
    bots[0] = { ...bots[0], name: 'Renamed' };
    expect(await suggestedTo(MEMBER)).toEqual([
      bot(DESIGN_BOT),
      bot(TRIAGE_BOT),
    ]);
    for (const organizationId of moves) moveBot(DESIGN_BOT, organizationId);

    expect(await suggestedTo(MEMBER)).toEqual([bot(TRIAGE_BOT)]);
    const retried = await saveDefaults(ADMIN, first, 'first');
    expect(retried.suggestedBots?.items).toMatchObject([
      { ref: bot(TRIAGE_BOT) },
    ]);
    expect(
      await refused(saveDefaults(ADMIN, suggest(bot(DESIGN_BOT)))),
    ).toEqual(INVALID_ITEM);
    await saveDefaults(ADMIN, {});
    expect(await suggestedTo(MEMBER)).toEqual([bot(TRIAGE_BOT)]);

    const live = bots.find(
      (row) => row.id === DESIGN_BOT && row.organizationId === ORG.id,
    );
    if (!live) {
      expect(await offeredTo(ADMIN)).toEqual([bot(TRIAGE_BOT)]);
      return;
    }
    await saveDefaults(ADMIN, suggest(bot(DESIGN_BOT, live.shareVersion)));
    expect(await suggestedTo(MEMBER)).toEqual([
      bot(DESIGN_BOT, live.shareVersion),
    ]);
  });

  it('are never named to someone who has left, on a retry or in what a retry stores', async () => {
    const change = { ...suggest(bot(DESIGN_BOT)), expectedRevision: 0 };
    await saveDefaults(ADMIN, change, 'first');
    expect(JSON.stringify([...mockOutcomes.values()])).not.toContain(
      DESIGN_BOT,
    );
    roles.delete(ADMIN);
    const departed = await saveDefaults(ADMIN, change, 'first');
    expect(departed.revision).toBe(1);
    expect(JSON.stringify(departed)).not.toMatch(/Design Bot|00000000e001/);
    roles.set(ADMIN, 'ADMIN');
    await saveDefaults(ADMIN, suggest(bot(TRIAGE_BOT)));
    const late = await saveDefaults(ADMIN, change, 'first');
    expect(late).toMatchObject({ revision: 1 });
    expect(late.suggestedBots).toBeUndefined();

    setCapabilitySetupStoreForTests({
      ...store,
      role: async (organizationId, userId) => {
        const role = await store.role(organizationId, userId);
        roles.delete(userId);
        return role;
      },
    });
    expect((await readDefaults(ADMIN)).suggestedBots).toEqual({
      items: [],
      candidates: [],
    });
  });

  it('answer a retry stored by an earlier release that kept Bot ids', async () => {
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
    const older = OrganizationDefaultsUpdateReceiptSchema.parse({
      ...receipt,
      suggestedBotIds: [TRIAGE_BOT],
    });
    const answer = await organizationDefaultsUpdateResult(store, ADMIN, older);
    expect(answer.suggestedBots?.items).toMatchObject([
      { ref: bot(DESIGN_BOT) },
    ]);
    expect(JSON.stringify(answer)).not.toContain(TRIAGE_BOT);
  });

  it('are read in one query limited to the caller’s membership and each approved share', async () => {
    const { createPrismaCapabilitySetupStore } =
      jest.requireActual<typeof import('../prisma-store')>('../prisma-store');
    const queries: unknown[] = [];
    const reader = createPrismaCapabilitySetupStore(
      standIn({
        customBot: {
          findMany: async ({ where }: { where: unknown }) => {
            queries.push(where);
            return [];
          },
        },
      }),
    );
    const refs = [bot(DESIGN_BOT, 3), bot('not-a-uuid')];
    await reader.organizationBots(ORG.id, { userId: MEMBER }, refs);
    await reader.organizationBots(ORG.id, { userId: ADMIN, editor: true });
    const seenBy = (user: object) => ({
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: ORG.id,
      ownerOrganization: { deletedAt: null, users: { some: user } },
    });
    expect(queries).toEqual([
      {
        ...seenBy({ userId: MEMBER }),
        OR: [{ externalId: DESIGN_BOT, shareVersion: 3 }],
      },
      seenBy({ userId: ADMIN, role: { in: ['OWNER', 'ADMIN'] } }),
    ]);
  });

  it('fit what an earlier app can read, however many and however long', async () => {
    const escaped = '"\u0001'.repeat(100);
    bots = Array.from({ length: 50 }, (_, index) => ({
      ...botRecord(uuid(String(index).padStart(12, '0')), escaped, ORG.id),
      description: escaped,
    }));
    const refs = bots.slice(0, 20).map((row) => bot(row.id));
    const saved = await saveDefaults(ADMIN, suggest(...refs));
    const read = await readDefaults(ADMIN);
    expect(await suggestedTo(ADMIN)).toEqual(refs);
    expect(read.suggestedBots?.candidates.length).toBeGreaterThan(0);
    for (const block of [saved.suggestedBots, read.suggestedBots])
      expect(isBoundedCanopyJsonValue(block)).toBe(true);
    expect(
      CatalogOrganizationDefaultsGetResultSchema.omit({ suggestedBots: true })
        .catchall(CanopyJsonValueSchema)
        .safeParse(read).success,
    ).toBe(true);
  });

  describe('a member can hide', () => {
    const hide = (userId: number, botId: string, hidden = true) =>
      call('suggestedBots.hide', userId, { ...inOrganization, botId, hidden });
    const hiddenFor = async (userId: number) =>
      (await readDefaults(userId)).suggestedBots?.hiddenBotIds;
    beforeEach(() =>
      saveDefaults(OWNER, suggest(bot(DESIGN_BOT), bot(TRIAGE_BOT))),
    );

    it('for themselves only, until they show it again', async () => {
      expect(await hide(MEMBER, DESIGN_BOT.toUpperCase())).toMatchObject({
        botId: DESIGN_BOT,
        hidden: true,
      });
      expect(await hiddenFor(MEMBER)).toEqual([DESIGN_BOT]);
      expect(await hiddenFor(ADMIN)).toBeUndefined();
      expect(await suggestedTo(MEMBER)).toHaveLength(2);

      moveBot(DESIGN_BOT, null);
      moveBot(DESIGN_BOT, ORG.id);
      expect(JSON.stringify(await readDefaults(MEMBER))).not.toContain(
        DESIGN_BOT,
      );
      await saveDefaults(OWNER, suggest(bot(DESIGN_BOT, 3)));
      expect(await hiddenFor(MEMBER)).toEqual([DESIGN_BOT]);
      await hide(MEMBER, DESIGN_BOT, false);
      expect(await hiddenFor(MEMBER)).toBeUndefined();
    });

    it('only when it is suggested to them', async () => {
      for (const [userId, botId] of [
        [MEMBER, FOREIGN_BOT],
        [MEMBER, uuid('00000000e0ff')],
        [STRANGER, DESIGN_BOT],
      ] as const) {
        const payload = await refusalPayload(hide(userId, botId));
        expect(payload).toMatchObject({ kind: 'not_found' });
        expect(JSON.stringify(payload)).not.toContain(botId);
      }
      expect(hides.size).toBe(0);
    });
  });
});

describe('cloud chats in an organization’s workspace', () => {
  type Skills = RemoteControlChatTabPluginSelections['skillRefs'];
  const owner = {
    type: 'organization' as const,
    organizationId: ORG.externalId,
  };
  const own = ({ id }: { id: string }) => ({
    sourceId: 'cloud-custom',
    skillName: id,
  });
  const shared = (item: { id: string }) => ({ ...own(item), owner });
  const picks = (...skillRefs: Skills) => ({
    collectionIds: [],
    skillRefs,
    pluginRefs: [],
    mcpServerRefs: [],
  });
  const MINE = skill(uuid('00000000c009'));
  const workspace = picks(own(MINE));
  const layerNow = () =>
    readOrganizationCapabilityLayer(ORG, standIn({}), store);
  const save = (...items: object[]) => saveDefaults(ADMIN, { items });

  it('load the organization’s defaults beside the workspace’s own, less what the chat turned off', async () => {
    await save(REVIEW, STYLE);
    const layer = await layerNow();
    expect(layer).toEqual({
      organizationId: ORG.externalId,
      revision: 1,
      selections: picks(shared(REVIEW), shared(STYLE)),
    });
    const inherited = chatDefaultPluginSelections(workspace, layer);
    const choices = { added: picks(), removed: picks(shared(STYLE)) };
    expect(effectivePluginSelections(inherited, choices).skillRefs).toEqual([
      shared(REVIEW),
      own(MINE),
    ]);
    expect(
      effectivePluginSelections(
        inherited,
        legacyChatPluginSelectionOverrides(workspace, workspace, layer),
      ).skillRefs,
    ).toEqual([shared(REVIEW), shared(STYLE), own(MINE)]);
    expect(chatDefaultPluginSelections(workspace, null)).toEqual(workspace);
    expect(organizationDefaultsBehind(null, null)).toBe(false);
  });

  it('pick up a change on the next turn and drop what the organization took away', async () => {
    await save(REVIEW);
    const before = await layerNow();
    const carried = picks(shared(REVIEW), own(MINE));
    expect(organizationDefaultsBehind(before?.revision, 1)).toBe(false);
    expect(carriesWithdrawnOrganizationRefs(carried, before)).toBe(false);

    await save(STYLE);
    const now = await layerNow();
    expect(organizationDefaultsBehind(before?.revision, now?.revision)).toBe(
      true,
    );
    const both = picks(shared(REVIEW), own(REVIEW));
    expect(
      withOnlyAllowedOrganizationOverrides(
        { added: both, removed: picks() },
        now,
      )?.added.skillRefs,
    ).toEqual([own(REVIEW)]);

    records = records.filter((row) => row.id !== STYLE.id);
    const withdrawn = await layerNow();
    expect(withdrawn).toMatchObject({
      revision: 2,
      selections: { skillRefs: [] },
    });
    expect(
      carriesWithdrawnOrganizationRefs(picks(shared(STYLE)), withdrawn),
    ).toBe(true);
  });

  it('drop an organization skill that was deleted and keep the person’s own copy', () => {
    const gone = selectionsOfUnavailableRecords([
      {
        ref: { kind: 'skill', ...shared(REVIEW), via: { kind: 'direct' } },
        reason: 'deleted',
        disposition: 'gone',
      },
    ]);
    const both = picks(shared(REVIEW), own(REVIEW));
    expect(subtractPluginSelections(both, gone).skillRefs).toEqual([
      own(REVIEW),
    ]);
  });

  it('keep a default the organization’s when an app sends the chat’s skills back without owners', async () => {
    await save(REVIEW);
    const layer = await layerNow();
    const inherited = chatDefaultPluginSelections(workspace, layer);
    const resent = withSelectionOwnersRestored(picks(own(REVIEW), own(MINE)), {
      previous: inherited,
      layer,
    });
    expect(
      withSelectionOwnersRestored(picks(own(REVIEW)), {
        previous: picks(shared(REVIEW), own(REVIEW)),
        layer,
      }).skillRefs,
    ).toEqual([shared(REVIEW), own(REVIEW)]);
    const choices = splitPluginSelections(resent, inherited);
    expect(choices).toMatchObject({
      added: { skillRefs: [] },
      removed: { skillRefs: [] },
    });
    await save();
    expect(
      effectivePluginSelections(
        chatDefaultPluginSelections(workspace, await layerNow()),
        choices,
      ).skillRefs,
    ).toEqual([own(MINE)]);
  });
});

describe('recommended connectors', () => {
  const recommend = (...recommendedConnectors: object[]) => ({
    recommendedConnectors,
  });
  const forProject = (added: string[], removed: string[] = []) => ({
    recommendedConnectors: {
      added: added.map(service),
      removed: removed.map(service),
    },
  });

  it('come from the organization and the project, which can switch one off', async () => {
    const saved = await saveDefaults(
      ADMIN,
      recommend(service('slack'), service('slack'), service('long-logo')),
    );
    expect(saved.recommendedConnectors?.items).toMatchObject([
      { ref: service('slack'), logoUrl: 'https://x.test/slack.png' },
      { ref: service('long-logo'), logoUrl: null, available: true },
    ]);
    await saveSetup(CREATOR, forProject(['linear', 'linear'], ['slack']));
    await saveSetup(CREATOR, { added: [STYLE] });
    const effective = async (projectId?: string) =>
      (await readSetup(MEMBER, projectId)).recommendedConnectors?.effective.map(
        ({ ref, source }) => [ref.serverKey, source],
      );
    expect(await effective()).toEqual([
      ['long-logo', 'organization'],
      ['linear', 'project'],
    ]);
    expect(await effective(OTHER_PROJECT)).toEqual([
      ['slack', 'organization'],
      ['long-logo', 'organization'],
    ]);
    for (const attempt of [
      saveDefaults(MEMBER, recommend(service('linear'))),
      saveSetup(MEMBER, forProject(['slack'])),
    ])
      expect(await refused(attempt)).toEqual(['permission_denied', '']);
  });

  it.each(['unknown', 'inactive', 'other-brand', 'desktop', 'bad\u0000key'])(
    'refuse to add %j, which this product can’t connect',
    async (key) => {
      for (const attempt of [
        saveDefaults(ADMIN, recommend(service(key))),
        saveSetup(ADMIN, forProject([key])),
      ])
        expect((await refused(attempt))[0]).toBe('invalid_argument');
    },
  );

  it('stay readable and removable after the service leaves the catalog', async () => {
    expect(
      (await refused(saveSetup(ADMIN, forProject([], ['bad\u0000key']))))[0],
    ).toBe('invalid_argument');
    await saveDefaults(ADMIN, recommend(service('slack')));
    await saveSetup(ADMIN, forProject(['linear']));
    catalog = [];
    expect((await readSetup(ADMIN)).recommendedConnectors).toMatchObject({
      organizationDefaults: [{ name: 'slack', available: false }],
      added: [{ name: 'linear', available: false }],
    });
    await saveSetup(ADMIN, forProject(['linear'], ['slack', 'never-listed']));
    await saveDefaults(ADMIN, recommend(service('slack')));
    const cleared = await saveSetup(ADMIN, forProject([], ['slack']));
    expect(cleared.recommendedConnectors?.effective).toEqual([]);
  });

  it('hold ten each, and the largest lists still fit an earlier app', async () => {
    const longest = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) =>
        `${prefix}-${index}`.padEnd(64, 'k'),
      );
    const [team, own] = [longest('org', 11), longest('own', 10)];
    catalog = [...team, ...own].map((key) =>
      server(key, {
        name: 'N'.repeat(96),
        logoUrl: `https://x.test/${'l'.repeat(490)}`,
      }),
    );
    expect(
      (await refused(saveDefaults(ADMIN, recommend(...team.map(service)))))[0],
    ).toBe('invalid_argument');
    await saveDefaults(ADMIN, recommend(...team.slice(1).map(service)));
    const saved = await saveSetup(ADMIN, forProject(own));
    expect(saved.recommendedConnectors?.effective).toHaveLength(20);
    expect(isBoundedCanopyJsonValue(saved.recommendedConnectors)).toBe(true);
  });

  it('are checked against the brand a retry was first made on', () => {
    const legacy = { organizationId: 'org', items: [] };
    expect(capabilitySetupDigestInput(legacy, 'a')).toEqual(legacy);
    const change = { ...legacy, ...recommend(service('linear')) };
    expect(capabilitySetupDigestInput(change, 'a')).not.toEqual(
      capabilitySetupDigestInput(change, 'b'),
    );
  });

  describe('an editor looking for one to add', () => {
    const project = { kind: 'project', projectId: PROJECT };
    const organization = { kind: 'organization', ...inOrganization };
    const find = async (userId: number, params: object) =>
      CatalogRecommendedConnectorCandidatesResultSchema.parse(
        await call('recommendedConnectors.candidates', userId, {
          scope: organization,
          ...params,
        }),
      );

    it.each([
      ['an admin', ADMIN, project, null],
      ['an admin', ADMIN, organization, null],
      ['the project’s creator', CREATOR, project, null],
      ['the project’s creator', CREATOR, organization, 'notEditor'],
      ['a member', MEMBER, project, 'notEditor'],
      ['a member', MEMBER, organization, 'notEditor'],
      ['a stranger', STRANGER, project, 'notFound'],
      ['a stranger', STRANGER, organization, 'notFound'],
      ['an admin', ADMIN, { ...project, projectId: 'missing' }, 'notFound'],
    ])('as %s (%i) of %j: %s', async (_who, userId, scope, code) => {
      if (code === null)
        expect((await find(userId, { scope })).items).not.toEqual([]);
      else
        expect(await refused(find(userId, { scope }))).toEqual([
          code === 'notFound' ? 'not_found' : 'permission_denied',
          code,
        ]);
    });

    it('searches names and keys of what this product connects, a page at a time', async () => {
      catalog.push(server('a-lin', { name: 'Linear' }));
      const found = async (params: object) => {
        const page = await find(ADMIN, params);
        return [page.items.map(({ ref }) => ref.serverKey), page.nextCursor];
      };
      expect(await found({})).toEqual([
        ['a-lin', 'linear', 'long-logo', 'slack'],
        null,
      ]);
      expect(await found({ query: 'A-LIN' })).toEqual([['a-lin'], null]);
      const [first, cursor] = await found({ query: 'LiNeAr', limit: 1 });
      expect(first).toEqual(['a-lin']);
      expect(await found({ query: 'LiNeAr', limit: 1, cursor })).toEqual([
        ['linear'],
        null,
      ]);
      expect((await refused(find(ADMIN, { cursor: 'invalid' })))[0]).toBe(
        'invalid_argument',
      );

      catalog = Array.from({ length: 51 }, (_, index) =>
        server(`page-${index}`, { name: 'N'.repeat(120) }),
      );
      const page = await find(ADMIN, {});
      expect(page.items).toHaveLength(20);
      expect(page.items[0]?.name).toHaveLength(96);
      expect((await find(ADMIN, { limit: 50 })).items).toHaveLength(50);
      expect((await refused(find(ADMIN, { limit: 51 })))[0]).toBe(
        'invalid_argument',
      );
    });
  });

  describe('for a member to connect', () => {
    const list = async (params: object = {}, userId = MEMBER) =>
      CatalogRecommendedConnectorsListResultSchema.parse(
        await call('recommendedConnectors.list', userId, params),
      ).items;
    const listed = async (params?: object, userId?: number) =>
      (await list(params, userId)).map((item) => item.serverKey);
    const inProject = { kind: 'project', projectId: PROJECT };
    const everywhere = { kind: 'organization', ...inOrganization };
    const dismiss = (
      scope: object,
      serverKey: string,
      dismissed = true,
      userId = MEMBER,
    ) =>
      call('recommendedConnectors.dismiss', userId, {
        scope,
        serverKey,
        dismissed,
      });
    const account = (
      id: string,
      status: McpConnectionStatusRow['status'],
      change: Partial<McpConnectionStatusRow> = {},
    ): McpConnectionStatusRow => ({
      id,
      kind: 'CURATED',
      serverKey: 'slack',
      configId: id,
      status,
      enabled: true,
      brandExternalId: 'test-brand',
      label: null,
      displayName: 'Account',
      isDefault: false,
      ...change,
    });
    const seed = (team: string[], added: string[], removed: string[] = []) => {
      defaults.recommendedConnectorItems = team.map(service);
      projects[0] = {
        ...projects[0],
        recommendedConnectorSetup: forProject(added, removed)
          .recommendedConnectors,
      };
    };

    it('say who recommends each, and which of their accounts work', async () => {
      seed(
        ['slack', 'desktop', 'inactive', 'other-brand', 'retired'],
        ['linear'],
      );
      accounts = [
        account('a', 'CONNECTED'),
        account('b', 'REAUTH_REQUIRED'),
        account('c', 'PENDING'),
        account('d', 'DISCONNECTED'),
        account('e', 'CONNECTED', { enabled: false }),
        account('f', 'CONNECTED', { brandExternalId: 'delisted' }),
        account('g', 'CONNECTED', { serverKey: 'desktop' }),
      ];
      const items = await list();
      expect(items.map(({ serverKey }) => serverKey)).toEqual([
        'desktop',
        'linear',
        'slack',
      ]);
      const [desktop, linear, slack] = items;
      expect(desktop).toMatchObject({
        serverKey: 'desktop',
        desktopOnly: true,
        hasUsableAccount: false,
        accounts: [{ state: 'unavailable' }],
      });
      expect(linear).toMatchObject({
        serverKey: 'linear',
        hasUsableAccount: false,
        scopes: [
          {
            ...inProject,
            projectName: 'Alpha',
            organizationId: ORG.externalId,
            dismissed: false,
          },
        ],
      });
      expect(slack).toMatchObject({
        serverKey: 'slack',
        hasUsableAccount: true,
        scopes: [{ ...everywhere, organizationName: 'Acme', dismissed: false }],
      });
      expect(
        slack.accounts.map((row) => `${row.connectionId} ${row.state}`),
      ).toEqual([
        'a connected',
        'b needsSignIn',
        'c needsSignIn',
        'd needsSignIn',
        'e disabled',
        'f unavailable',
      ]);

      accounts = Array.from({ length: 70 }, (_, index) =>
        account(`${index}`, index === 69 ? 'CONNECTED' : 'REAUTH_REQUIRED'),
      );
      const many = (await list()).find((item) => item.serverKey === 'slack');
      expect(many).toMatchObject({ hasUsableAccount: true });
      expect(many?.accounts).toHaveLength(64);
      expect(many?.accounts[0]?.connectionId).toBe('69');
    });

    it('leave out what isn’t theirs, is switched off, or the project already shares', async () => {
      seed(['slack', 'linear'], ['long-logo'], ['slack']);
      expect(await listed()).toEqual(['linear', 'long-logo', 'slack']);
      expect(await listed({ projectId: PROJECT })).toEqual([
        'linear',
        'long-logo',
      ]);
      await saveSetup(ADMIN, {
        connectors: { added: [LINEAR], removed: [], limits: {} },
      });
      expect(await listed({ projectId: PROJECT })).toEqual(['long-logo']);
      expect(await listed({ organizationId: 'another' })).toEqual([]);
      expect(await listed({}, STRANGER)).toEqual([]);
      projectUsers.clear();
      expect(await listed({ projectId: PROJECT })).toEqual([]);
      expect(await listed()).toEqual(['linear', 'slack']);
    });

    it('can be put off by each person, for the organization or one project', async () => {
      seed(['slack'], ['slack']);
      const putOff = async (params?: object, userId?: number) =>
        (await list(params, userId))[0]?.scopes.map((row) => row.dismissed);
      expect(await dismiss(everywhere, 'slack')).toMatchObject({
        dismissed: true,
      });
      expect(await putOff()).toEqual([true, false]);
      expect(await putOff({}, ADMIN)).toEqual([false]);
      await dismiss(inProject, 'slack');
      await dismiss(everywhere, 'slack', false);
      expect(await putOff()).toEqual([false, true]);
      seed(['slack'], []);
      expect(await putOff({ projectId: PROJECT })).toEqual([true]);
      expect(await putOff()).toEqual([false]);
      expect(
        await dismiss({ ...inProject, projectId: 'gone' }, 'slack', false),
      ).toMatchObject({ dismissed: false });
    });

    it('can’t be put off where they aren’t in force or aren’t the person’s', async () => {
      seed(['slack'], ['linear'], ['slack']);
      await expect(
        call('recommendedConnectors.dismiss', MEMBER, {
          scope: everywhere,
          serverKey: 'slack',
          dismissed: true,
          userId: ADMIN,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      const notInForce = ['invalid_argument', 'notInForce'];
      expect(await refused(dismiss(everywhere, 'linear'))).toEqual(notInForce);
      expect(await refused(dismiss(inProject, 'slack'))).toEqual(notInForce);
      const notFound = ['not_found', 'notFound'];
      projectUsers.clear();
      expect(await refused(dismiss(inProject, 'linear'))).toEqual(notFound);
      expect(
        await refused(dismiss(everywhere, 'slack', true, STRANGER)),
      ).toEqual(notFound);
      expect(dismissals).toEqual([]);
    });

    const none = forProject([]).recommendedConnectors;
    const adds = forProject(['slack']).recommendedConnectors;
    const swapped = forProject([], ['slack']).recommendedConnectors;
    const linearToo = forProject(['linear']).recommendedConnectors;
    it.each([
      ['the organization drops it', [1, 0], none, none, ['organization', 'p']],
      ['a project still adds it', [1, 0], adds, adds, ['organization']],
      ['a project switches it off', [1, 1], linearToo, swapped, ['p+linear']],
      ['it is newly recommended', [0, 1], none, none, []],
    ])('come back after %s', (_what, [was, is], before, after, cleared) => {
      const team = (on: number) => (on ? [service('slack')] : []);
      expect(
        recommendationsLeaving({ before: team(was), after: team(is) }, [
          { externalId: PROJECT, before, after },
        ]).map(({ scopeKey, serverKeys }) =>
          [scopeKey, ...serverKeys].join(' '),
        ),
      ).toEqual(
        cleared.map((scope) =>
          scope === 'organization'
            ? 'organization slack'
            : `project:${PROJECT} slack${scope === 'p' ? '' : ' linear'}`,
        ),
      );
    });

    it('come back in the same save that removes them, for this organization only', async () => {
      const {
        createPrismaCapabilitySetupStore,
        createPrismaRecommendedConnectorsStore,
      } =
        jest.requireActual<typeof import('../prisma-store')>('../prisma-store');
      const calls: unknown[] = [];
      const cleared: unknown[] = [];
      const trackers: unknown[] = [];
      const wrote = async ({ data }: { data: Record<string, unknown> }) => {
        calls.push('write');
        trackers.push(data.issueTracker ?? data.capabilityIssueTracker);
        return { count: 1 };
      };
      const db = standIn<
        Parameters<typeof createPrismaCapabilitySetupStore>[0]
      >({
        $executeRaw: async (
          sql: TemplateStringsArray,
          ...values: unknown[]
        ): Promise<number> => {
          calls.push([
            sql.join('?').match(/pg_advisory_xact_lock(?:_shared)?/)?.[0],
            values[1],
          ]);
          return 1;
        },
        organizationCapabilityDefaults: {
          findUnique: async () => ({
            recommendedConnectorItems: [service('slack')],
          }),
          updateMany: wrote,
        },
        trackedWorkspace: {
          findUnique: async () => ({
            externalId: PROJECT,
            ownerOrganizationId: ORG.id,
            recommendedConnectorSetup: linearToo,
          }),
          findMany: async () => [
            { externalId: PROJECT, recommendedConnectorSetup: linearToo },
          ],
          updateMany: wrote,
        },
        recommendedConnectorDismissal: {
          deleteMany: async ({ where }: { where: unknown }) => {
            cleared.push(where);
          },
          createMany: async (args: unknown): Promise<{ count: number }> => {
            calls.push(args);
            return { count: 1 };
          },
        },
      });
      const saving = createPrismaCapabilitySetupStore(db);
      const empty = {
        items: [],
        connectorItems: [],
        recommendedConnectorItems: [],
        suggestedBotItems: [],
        issueTracker: undefined,
      };
      await saving.writeDefaults(ORG.id, empty, 1, ADMIN);
      const inScope = (scopeKey: string, key: string) => ({
        organizationId: ORG.id,
        scopeKey,
        serverKey: { in: [key] },
      });
      expect(cleared.splice(0)).toEqual([
        inScope('organization', 'slack'),
        inScope(`project:${PROJECT}`, 'slack'),
      ]);
      const setup = {
        version: 1 as const,
        added: [],
        removed: [],
        dismissedRecommendations: [],
      };
      await saving.writeProjectSetup(100, setup, 1, none, undefined);
      expect(cleared).toEqual([inScope(`project:${PROJECT}`, 'linear')]);

      const chosen = { providerId: 'linear', site: null };
      for (const issueTracker of [null, chosen]) {
        await saving.writeDefaults(ORG.id, { ...empty, issueTracker }, 1, 10);
        await saving.writeProjectSetup(100, setup, 1, none, issueTracker);
      }
      expect(trackers).toStrictEqual([
        undefined,
        undefined,
        Prisma.DbNull,
        Prisma.DbNull,
        chosen,
        chosen,
      ]);
      expect(calls.splice(0)).toEqual(
        Array.from({ length: 6 }, () => [
          ['pg_advisory_xact_lock', ORG.id],
          'write',
        ]).flat(),
      );
      const member = createPrismaRecommendedConnectorsStore(db);
      const scope = {
        organizationId: ORG.id,
        scopeKey: 'organization',
        serverKey: 'slack',
      };
      await member.lockScope(ORG.id);
      await member.setDismissal(MEMBER, scope, null);
      expect(calls).toEqual([
        ['pg_advisory_xact_lock_shared', ORG.id],
        {
          data: [{ userId: MEMBER, ...scope, trackedWorkspaceId: null }],
          skipDuplicates: true,
        },
      ]);
    });
  });

  describe('managed for the whole organization', () => {
    const list = async (userId: number, params: object = {}) =>
      CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
        await call('recommendedConnectors.organization.list', userId, {
          ...inOrganization,
          ...params,
        }),
      );
    const update = async (change: object, userId = ADMIN, key?: string) =>
      CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
        await call(
          'recommendedConnectors.projects.update',
          userId,
          {
            ...inOrganization,
            serverKey: 'linear',
            everyProject: false,
            expectedEveryProject: false,
            changes: [],
            ...change,
          },
          key,
        ),
      ).item;
    const on = (projectId: string) => ({
      projectId,
      recommend: true,
      recommending: false,
    });
    const off = (projectId: string, recommending = true) => ({
      projectId,
      recommend: false,
      recommending,
    });
    const EVERY = { everyProject: true, expectedEveryProject: false };
    const NOT_EVERY = { everyProject: false, expectedEveryProject: true };
    const manyProjects = (count: number) => {
      projects = Array.from({ length: count }, (_, index) => {
        const number = String(index + 1).padStart(4, '0');
        return projectRow(
          index,
          uuid(number.padStart(12, '0')),
          `Project ${number}`,
        );
      });
    };

    it('is for organization owners and admins', async () => {
      await update({ ...EVERY }, ADMIN, 'retried');
      expect(await update({ ...EVERY }, ADMIN, 'retried')).toMatchObject({
        organizationDefault: true,
      });
      expect(defaults.revision).toBe(1);
      for (const userId of [MEMBER, CREATOR, STRANGER])
        for (const attempt of [
          list(userId),
          update({ changes: [on(PROJECT)] }, userId),
        ])
          expect(await refused(attempt)).toEqual(
            userId === STRANGER
              ? ['not_found', 'notFound']
              : ['permission_denied', 'notEditor'],
          );
      demotedAtLock = ADMIN;
      expect((await refused(update({ ...NOT_EVERY })))[1]).toBe('notEditor');
      demotedAtLock = null;
      roles.set(ADMIN, 'MEMBER');
      expect((await refused(update({ ...EVERY }, ADMIN, 'retried')))[1]).toBe(
        'notEditor',
      );
    });

    it('covers chosen projects or all but some, and never touches a private or archived one', async () => {
      const untouched = [
        projectRow(102, PRIVATE_PROJECT, 'Secret', {
          visibility: 'PRIVATE',
          recommendedConnectorSetup: forProject(['slack'], ['linear'])
            .recommendedConnectors,
        }),
        projectRow(103, ARCHIVED_PROJECT, 'Old', { state: 'ARCHIVED' }),
        projectRow(104, uuid('0000000000b5'), 'Chats', { purpose: 'DEFAULT' }),
      ];
      projects.push(...untouched);
      expect((await list(ADMIN)).items).toEqual([]);

      const alpha = [{ id: PROJECT, name: 'Alpha' }];
      const beta = [{ id: OTHER_PROJECT, name: 'Beta' }];
      expect(await update({ changes: [on(PROJECT)] })).toMatchObject({
        organizationDefault: false,
        projects: alpha,
        excludedProjects: [],
      });
      const everywhere = {
        serverKey: 'linear',
        organizationDefault: true,
        projects: alpha,
        excludedProjects: beta,
        projectCount: 1,
      };
      expect(
        await update({ ...EVERY, changes: [off(OTHER_PROJECT, false)] }),
      ).toMatchObject(everywhere);
      expect(await list(ADMIN)).toMatchObject({
        items: [everywhere],
        organizationDefaultCount: 1,
        totalCount: 1,
      });

      const scopes = ['organization', `project:${PROJECT}`];
      for (const scopeKey of scopes)
        dismissals.push({
          userId: MEMBER,
          organizationId: ORG.id,
          scopeKey,
          serverKey: 'linear',
        });
      expect(
        await update({ ...NOT_EVERY, changes: [off(PROJECT)] }),
      ).toBeNull();
      expect(dismissals).toEqual([]);
      expect(projects.slice(2)).toEqual(untouched);
      for (const row of untouched)
        expect(
          (await refused(update({ changes: [on(row.externalId)] })))[1],
        ).toBe('notFound');
    });

    it.each([
      ['another admin already turned it on', NOT_EVERY, CHANGED],
      [
        'a project has since changed',
        { ...EVERY, changes: [off(PROJECT)] },
        CHANGED,
      ],
      [
        'the service can’t be connected here',
        { ...EVERY, serverKey: 'inactive' },
        ['invalid_argument', 'invalidServer'],
      ],
      [
        'a project is listed twice',
        { changes: [on(PROJECT), on(PROJECT)] },
        ['invalid_argument'],
      ],
      [
        'it asks for everywhere and nowhere',
        { ...EVERY, removeEverywhere: true },
        ['invalid_argument'],
      ],
      [
        'it covers every project without saying which were seen',
        { ...EVERY, applyEveryVisibleProject: true },
        ['invalid_argument'],
      ],
    ])('refuses a change when %s', async (_what, change, expected) => {
      expect((await refused(update(change))).slice(0, expected.length)).toEqual(
        expected,
      );
      expect(defaults.revision).toBe(0);
      expect(projects[0]?.capabilitySetupRevision).toBe(0);
    });

    it('keeps to ten a list, dropping switch-offs that no longer matter', async () => {
      const ten = (prefix: string) =>
        Array.from({ length: 10 }, (_, index) => `${prefix}-${index}`);
      const switchedOff = (removed: string[]) => {
        projects[0] = {
          ...projects[0],
          recommendedConnectorSetup: forProject([], removed)
            .recommendedConnectors,
        };
      };
      const both = [{ id: PROJECT }, { id: OTHER_PROJECT }];
      switchedOff(ten('stale'));
      expect(
        await update({ ...EVERY, changes: [off(PROJECT, false)] }),
      ).toMatchObject({ excludedProjects: both });

      const tooMany = ['failed_precondition', 'tooMany'];
      const slack = { ...EVERY, serverKey: 'slack' };
      defaults.recommendedConnectorItems = ten('live').map(service);
      expect(await refused(update(slack))).toEqual(tooMany);
      defaults.recommendedConnectorItems = ten('live').slice(1).map(service);
      switchedOff(ten('live').slice(1));
      expect(
        await update({ ...slack, changes: [off(PROJECT, false)] }),
      ).toMatchObject({ excludedProjects: both });

      defaults.recommendedConnectorItems = [service('inactive')];
      expect(
        await update({
          ...NOT_EVERY,
          serverKey: 'inactive',
          changes: [off(PROJECT), off(OTHER_PROJECT)],
        }),
      ).toBeNull();
    });

    it('is removed everywhere only if the admin saw every project it was in', async () => {
      await update({ ...EVERY, changes: [on(PROJECT), on(OTHER_PROJECT)] });
      const removal = { ...NOT_EVERY, removeEverywhere: true };
      expect(
        await refused(update({ ...removal, changes: [off(PROJECT)] })),
      ).toEqual(CHANGED);
      expect(
        await update({
          ...removal,
          changes: [off(PROJECT), off(OTHER_PROJECT)],
        }),
      ).toBeNull();
    });

    it('covers more projects than one page lists', async () => {
      manyProjects(2050);
      const lastId = projects[2049].externalId;
      const seen = await list(ADMIN, { serverKey: 'linear' });
      const bulk = {
        ...EVERY,
        applyEveryVisibleProject: true,
        expectedVisibleProjectsFingerprint: seen.visibleProjectsFingerprint,
        expectedAffectedProjectsFingerprint: seen.affectedProjectsFingerprint,
        changes: [off(lastId, false)],
      };
      const late = projectRow(9999, PROJECT, 'Late');
      projects.push(late);
      expect(await refused(update(bulk))).toEqual(CHANGED);
      projects.pop();
      expect(await update(bulk)).toMatchObject({
        organizationDefault: true,
        projectCount: 2049,
        excludedProjects: [{ id: lastId }],
      });

      const pageOf = async (projectsCursor?: string | null) => {
        const page = await list(ADMIN, {
          serverKey: 'linear',
          ...(projectsCursor ? { projectsCursor } : {}),
        });
        return { ...page, projects: page.items[0]?.projects };
      };
      const first = await pageOf();
      expect(first.projects).toHaveLength(2048);
      const second = await pageOf(first.nextProjectsCursor);
      expect(second.projects).toHaveLength(1);
      expect(second.nextProjectsCursor).toBeNull();
      projects[0] = { ...projects[0], name: 'ZZZ' };
      expect(await refused(pageOf(first.nextProjectsCursor))).toEqual(CHANGED);
      for (const params of [
        { projectsCursor: '0' },
        { serverKey: 'linear', projectsCursor: 'not-a-number' },
      ])
        expect((await refused(list(ADMIN, params)))[0]).toBe(
          'invalid_argument',
        );

      const removal = {
        ...NOT_EVERY,
        removeEverywhere: true,
        expectedAffectedProjectsFingerprint: (await list(ADMIN)).items[0]
          ?.affectedProjectsFingerprint,
      };
      projects.push(late);
      expect(await refused(update(removal))).toEqual(CHANGED);
      projects.pop();
      expect(await update(removal)).toBeNull();
      expect((await list(ADMIN)).items).toEqual([]);
    });

    it('lists and searches past the first two hundred', async () => {
      manyProjects(21);
      projects = projects.map((row, index) => ({
        ...row,
        recommendedConnectorSetup: forProject(
          Array.from(
            { length: 10 },
            (_, offset) =>
              `conn-${String(index * 10 + offset + 1).padStart(3, '0')}`,
          ),
        ).recommendedConnectors,
      }));
      const first = await list(ADMIN);
      expect(first.totalCount).toBe(210);
      expect(first.items).toHaveLength(200);
      const second = await list(ADMIN, { cursor: first.nextCursor });
      expect(second.items).toHaveLength(10);
      expect(second.nextCursor).toBeNull();
      expect(await list(ADMIN, { query: 'CONN-210' })).toMatchObject({
        items: [{ serverKey: 'conn-210' }],
        totalCount: 1,
      });
      projects.pop();
      expect(await refused(list(ADMIN, { cursor: first.nextCursor }))).toEqual(
        CHANGED,
      );
    });

    it('reads defaults and projects from one moment, and lets one save through at a time', async () => {
      const recommended = [service('linear')];
      setOrganizationRecommendedConnectorsStoreForTests({
        ...organizationStore,
        snapshot: (read) =>
          read({
            ...organizationStore,
            readDefaults: async () => ({
              recommendedConnectorItems: recommended,
              revision: 1,
            }),
          }),
      });
      expect((await list(ADMIN)).items).toMatchObject([{ projectCount: 2 }]);

      let finish = () => {};
      const saving = withOrganizationRecommendationWriteGate(
        ORG.externalId,
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const competing = jest.fn(async (): Promise<number> => 1);
      const next = (): Promise<number> =>
        withOrganizationRecommendationWriteGate(ORG.externalId, competing);
      try {
        await expect(next()).rejects.toMatchObject({ code: 'changed' });
        expect(competing).not.toHaveBeenCalled();
      } finally {
        finish();
        await saving;
      }
      expect(await next()).toBe(1);
    });
  });
});
