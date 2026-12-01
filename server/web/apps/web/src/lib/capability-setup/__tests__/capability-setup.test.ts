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
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/capability-setup/prisma-store', () => ({
  prismaCapabilitySetupStore: {},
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
import type {
  CapabilitySetupStore,
  ConnectorRecord,
  OrganizationItemRecord,
} from '../service';

const ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000aa' };
const OTHER_ORG_ID = 2;
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const OTHER_PROJECT = '00000000-0000-4000-8000-0000000000b2';
const ADMIN = 10;
const MEMBER = 11;
const STRANGER = 12;
/** A plain member who administers the project because they created it. */
const CREATOR = 13;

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
  },
  {
    id: LINEAR.id,
    name: 'Linear',
    serverKey: 'linear',
    configId: 'default',
    identityKind: 'user',
    status: 'needsSignIn',
    ownerOrganizationId: ORG.id,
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

function memoryStore(): CapabilitySetupStore {
  let defaults = {
    items: [] as unknown,
    connectorItems: [] as unknown,
    revision: 0,
  };
  const setups = new Map<number, { setup: unknown; revision: number }>();
  records = [
    {
      ...REVIEW,
      name: 'Review',
      description: 'Reviews',
      ownerOrganizationId: ORG.id,
    },
    { ...STYLE, name: 'Style', description: null, ownerOrganizationId: ORG.id },
    {
      ...FOREIGN,
      name: 'Foreign',
      description: null,
      ownerOrganizationId: OTHER_ORG_ID,
    },
  ];
  return {
    organization: async (externalId) =>
      externalId === ORG.externalId ? ORG : null,
    role: async (_org, userId) =>
      userId === ADMIN
        ? 'ADMIN'
        : userId === MEMBER || userId === CREATOR
          ? 'MEMBER'
          : null,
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
        revision: expected + 1,
      };
      return { ok: true, revision: defaults.revision };
    },
    readProjectSetup: async (id) =>
      setups.get(id) ?? { setup: null, revision: 0 },
    writeProjectSetup: async (
      id,
      setup: StoredProjectCapabilitySetup,
      expected,
    ) => {
      const current = setups.get(id) ?? { setup: null, revision: 0 };
      if (current.revision !== expected) return { ok: false };
      setups.set(id, {
        setup: JSON.parse(JSON.stringify(setup)),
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
    principalId: `user:${userId}`,
    user: { id: userId, isAnonymous: false },
  } as unknown as WebCoreSession;
}

type Name =
  | 'core.catalog.organizationDefaults.get'
  | 'core.catalog.organizationDefaults.update'
  | 'core.catalog.projectSetup.get'
  | 'core.catalog.projectSetup.update';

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
    // A writer from before connectors (no `connectors`) leaves them alone.
    await defaultsUpdate(ADMIN, {
      organizationId: ORG.externalId,
      expectedRevision: 1,
      items: [REVIEW, STYLE],
      _meta: meta('conn-defaults-2'),
    });
    const read = await defaultsGet(MEMBER, { organizationId: ORG.externalId });
    expect(read.items.map((item) => item.ref)).toEqual([REVIEW, STYLE]);
    expect(read.connectors?.items.map((item) => item.ref)).toEqual([SLACK]);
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
