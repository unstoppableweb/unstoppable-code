/**
 * The plugins the calling desktop uploaded (CAN-6725): at
 * `core.catalog.snapshot.get` revision 4, a desktop's own connection learns
 * which cloud plugins it copied, by local name and local marketplace, so its
 * picker stops offering them. Pins that the mark reaches only that desktop
 * key's own connection, never names the key, and that older readers and
 * browser sessions read the snapshot as before.
 */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));

interface MarketplaceRow {
  ownerUserId: number;
  sourceKey: string;
  externalId: string;
  plugins: { pluginKey: string; desktopSourceId: string | null }[];
}
const marketplaces: MarketplaceRow[] = [];
const marketplaceReads: unknown[] = [];

jest.mock('@/lib/prisma', () => ({
  prisma: {
    pluginMarketplace: {
      findUnique: (args: {
        where: {
          ownerUserId_sourceKey: { ownerUserId: number; sourceKey: string };
        };
      }) => {
        marketplaceReads.push(args.where);
        const { ownerUserId, sourceKey } = args.where.ownerUserId_sourceKey;
        const row = marketplaces.find(
          (candidate) =>
            candidate.ownerUserId === ownerUserId &&
            candidate.sourceKey === sourceKey,
        );
        return Promise.resolve(
          row === undefined
            ? null
            : { externalId: row.externalId, plugins: row.plugins },
        );
      },
    },
  },
}));

const catalogPlugins: {
  marketplaceId: string;
  pluginName: string;
  name: string;
  description: string;
  marketplaceName: string;
  claudeSupported: boolean;
  codexSupported: boolean;
}[] = [];
jest.mock('@/lib/cloud/read-responses/capability-catalog', () => ({
  loadCloudCapabilityCatalog: () =>
    Promise.resolve({
      version: 1,
      marketplacesEnabled: true,
      catalog: {
        collections: [],
        skills: [],
        plugins: catalogPlugins,
        mcpServers: [],
      },
    }),
}));

import {
  CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
  CatalogSnapshotGetParamsSchema,
  CatalogSnapshotGetResultSchema,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_CATALOG_HANDLERS } from '@/lib/web-core/catalogs/operations';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_SCHEMA_REVISIONS } from '@/lib/web-core/manifest';
import { webCoreTestSession } from './outcome';

const USER = 7;
/** This desktop's key, another desktop's of the same account, and their marketplaces. */
const MY_KEY = 41;
const OTHER_KEY = 42;
const MINE = '00000000-0000-4000-8000-000000000041';
const THEIRS = '00000000-0000-4000-8000-000000000042';

const desktop = (userApiKeyId: number): WebCoreSession => ({
  ...webCoreTestSession(USER),
  auth: { kind: 'desktop-key', userApiKeyId },
});

const plugin = (externalId: string, pluginName: string) => ({
  marketplaceId: `marketplace:${externalId}`,
  pluginName,
  name: pluginName,
  description: '',
  marketplaceName: 'Laptop',
  claudeSupported: true,
  codexSupported: false,
});

beforeEach(() => {
  marketplaces.splice(0);
  marketplaceReads.splice(0);
  catalogPlugins.splice(0);
  marketplaces.push(
    {
      ownerUserId: USER,
      sourceKey: `desktop:${String(MY_KEY)}`,
      externalId: MINE,
      plugins: [
        { pluginKey: 'review', desktopSourceId: 'local-tools' },
        // Uploaded before uploads recorded their local marketplace.
        { pluginKey: 'legacy', desktopSourceId: null },
      ],
    },
    {
      ownerUserId: USER,
      sourceKey: `desktop:${String(OTHER_KEY)}`,
      externalId: THEIRS,
      plugins: [{ pluginKey: 'review', desktopSourceId: 'local-tools' }],
    },
  );
  catalogPlugins.push(
    plugin(MINE, 'review'),
    plugin(MINE, 'legacy'),
    plugin(THEIRS, 'review'),
    plugin('11111111-1111-4111-8111-111111111111', 'curated-tool'),
  );
});

async function snapshot(
  session: WebCoreSession,
  revision?: 2 | 3 | 4 | 5,
): Promise<{
  readonly result: ReturnType<typeof CatalogSnapshotGetResultSchema.parse>;
  readonly marked: Record<string, unknown>;
}> {
  const raw = await WEB_CORE_CATALOG_HANDLERS[
    'core.catalog.snapshot.get'
  ].handle({
    session,
    params: {
      scope: { workspaceId: 'ws-1' },
      kinds: ['plugin'],
      includeUnavailable: true,
      ...(revision === undefined ? {} : { revision }),
    },
  });
  const result = CatalogSnapshotGetResultSchema.parse(raw);
  const marked: Record<string, unknown> = {};
  for (const entry of result.entries)
    if (
      entry.content.kind === 'plugin' &&
      entry.content.uploadedFromThisDesktop !== undefined
    )
      marked[entry.entryId] = entry.content.uploadedFromThisDesktop;
  return { result, marked };
}

describe('the plugins this desktop uploaded (CAN-6725)', () => {
  // Revision 5 (CAN-6807) carries everything revision 4 does; the cloud chat
  // catalog sends 5, and the desktop relay never lowers it to 4.
  it.each([
    CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
    CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
  ] as const)(
    'marks this desktop’s own uploads, with their local name and marketplace, for its own connection at revision %p',
    async (revision) => {
      const { result, marked } = await snapshot(desktop(MY_KEY), revision);
      expect(result.thisDesktopUploads).toBe(true);
      expect(marked).toEqual({
        [`plugin:marketplace:${MINE}/review`]: {
          sourcePluginKey: 'review',
          sourceMarketplaceId: 'local-tools',
        },
      });
      // Only this account's marketplace for this desktop key was read.
      expect(marketplaceReads).toEqual([
        {
          ownerUserId_sourceKey: {
            ownerUserId: USER,
            sourceKey: `desktop:${String(MY_KEY)}`,
          },
        },
      ]);
    },
  );

  it('marks another desktop’s uploads for that desktop only, never this one’s', async () => {
    const { marked } = await snapshot(
      desktop(OTHER_KEY),
      CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
    );
    expect(Object.keys(marked)).toEqual([
      `plugin:marketplace:${THEIRS}/review`,
    ]);
  });

  it('never names the desktop key', async () => {
    const { result } = await snapshot(
      desktop(MY_KEY),
      CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
    );
    const sent = JSON.stringify(result);
    expect(sent).not.toContain(`desktop:${String(MY_KEY)}`);
    expect(sent).not.toMatch(/"(desktopKey|hostApiKeyId|userApiKeyId)"/);
  });

  it('marks nothing for a desktop that never uploaded, yet says it checked', async () => {
    marketplaces.splice(0);
    const { result, marked } = await snapshot(
      desktop(MY_KEY),
      CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
    );
    expect(result.thisDesktopUploads).toBe(true);
    expect(marked).toEqual({});
  });

  it('gives a browser session neither field, and reads no marketplace for it', async () => {
    const { result, marked } = await snapshot(
      webCoreTestSession(USER),
      CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
    );
    expect(result).not.toHaveProperty('thisDesktopUploads');
    expect(marked).toEqual({});
    expect(marketplaceReads).toEqual([]);
  });

  it.each([undefined, 2, 3] as const)(
    'reads as before for a desktop that sends revision %p, whose strict reader has neither field',
    async (revision) => {
      const { result, marked } = await snapshot(desktop(MY_KEY), revision);
      expect(result).not.toHaveProperty('thisDesktopUploads');
      expect(marked).toEqual({});
      expect(JSON.stringify(result)).not.toContain('uploadedFromThisDesktop');
      expect(marketplaceReads).toEqual([]);
    },
  );

  it('accepts revision 4, which the web core advertises or exceeds', () => {
    expect(
      CatalogSnapshotGetParamsSchema.safeParse({
        scope: {},
        kinds: ['plugin'],
        includeUnavailable: true,
        revision: CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
      }).success,
    ).toBe(true);
    // Revision 5 (CAN-6807) carries everything revision 4 does, and the
    // desktop relay raises its read to 4 whenever the manifest advertises it
    // or later.
    expect(
      WEB_CORE_SCHEMA_REVISIONS['core.catalog.snapshot.get'],
    ).toBeGreaterThanOrEqual(
      CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
    );
  });
});
