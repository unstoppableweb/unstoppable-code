/**
 * Two desktop uploads racing for one marketplace (CAN-6176 D13): each fits
 * the stored blob quota alone, but not together. Through the real sync, with
 * a store that claims and promotes by generation as the database does,
 * exactly one is promoted and the marketplace never holds both, whether the
 * two collide at the claim or one lands while the other is still checking.
 */
import { createHash } from 'node:crypto';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { StagedMarketplacePlugin } from '../snapshot-loader';

type Stage = 'load' | 'claim';

const mockDb = {
  generation: 0,
  plugins: [] as StagedMarketplacePlugin[],
  blobs: new Map<string, number>(),
  /** Every promote the store accepted, as the plugin keys it left. */
  promoted: [] as string[][],
  /** Holds a sync at a stage, so a test can order two of them. */
  gate: undefined as ((stage: Stage) => Promise<void>) | undefined,
};

jest.mock('@/lib/prisma', () => ({
  prisma: {
    userApiKey: {
      findUnique: (): Promise<{ name: string; userId: number }> =>
        Promise.resolve({ name: 'Studio Mac', userId: 7 }),
    },
    pluginMarketplace: {
      upsert: (): Promise<{ id: number; externalId: string }> =>
        Promise.resolve({ id: 3, externalId: 'market-1' }),
    },
    marketplacePlugin: {
      findMany: (): Promise<Record<string, unknown>[]> =>
        Promise.resolve(
          mockDb.plugins.map((plugin) => ({
            ...plugin,
            desktopSourceId: plugin.desktopSource?.id ?? null,
            desktopSourceLabel: plugin.desktopSource?.label ?? null,
          })),
        ),
    },
    capabilityBlob: {
      findMany: ({
        where,
      }: {
        where: { sha256: { in: string[] } };
      }): Promise<{ sha256: string; size: number }[]> =>
        Promise.resolve(
          where.sha256.in.flatMap((sha256) => {
            const size = mockDb.blobs.get(sha256);
            return size === undefined ? [] : [{ sha256, size }];
          }),
        ),
    },
  },
}));

jest.mock('../sync-service', () => {
  const actual: Record<string, unknown> = jest.requireActual('../sync-service');
  return {
    ...actual,
    // A small quota, so two modest plugins fill it.
    MARKETPLACE_MAX_STORED_BLOB_BYTES: 1024 * 1024,
    prismaPluginMarketplaceSyncStore: (): unknown => ({
      load: async (id: number) => {
        await mockDb.gate?.('load');
        return {
          id,
          sourceSpec: { type: 'desktop', deviceLabel: 'Studio Mac' },
          pinnedRevision: null,
          syncStatus: 'SYNCED',
          syncGeneration: mockDb.generation,
          plugins: mockDb.plugins.map(({ pluginKey, contentHash }) => ({
            pluginKey,
            contentHash,
          })),
          ownerType: 'USER',
        };
      },
      claim: async (_id: number, expectedGeneration: number) => {
        await mockDb.gate?.('claim');
        if (expectedGeneration !== mockDb.generation) return null;
        mockDb.generation += 1;
        return mockDb.generation;
      },
      promote: (
        _id: number,
        snapshot: {
          plugins: StagedMarketplacePlugin[];
          blobs: { sha256: string; size: number }[];
        },
        syncGeneration: number,
      ) => {
        if (syncGeneration !== mockDb.generation) return Promise.resolve(false);
        mockDb.plugins = snapshot.plugins;
        for (const blob of snapshot.blobs)
          mockDb.blobs.set(blob.sha256, blob.size);
        mockDb.promoted.push(
          snapshot.plugins.map((plugin) => plugin.pluginKey),
        );
        return Promise.resolve(true);
      },
      markError: (_id: number, _message: string, syncGeneration: number) =>
        Promise.resolve(syncGeneration === mockDb.generation),
    }),
  };
});

import { publishDesktopPlugin } from '../desktop-plugins';

const DESKTOP_USER = {
  id: 7,
  apiKeyId: 11,
  apiKeySource: 'OAUTH_DESKTOP',
} as unknown as CurrentCanopyApiUser;

const file = (
  path: string,
  content: Buffer,
): { path: string; sha256: string; content: string } => ({
  path,
  sha256: createHash('sha256').update(content).digest('hex'),
  content: content.toString('base64'),
});

/** A plugin of about 600 KiB: either fits the 1 MiB quota, both don't. */
const upload = (name: string): Parameters<typeof publishDesktopPlugin>[1] => ({
  pluginKey: name,
  source: { id: 'local-tools', label: 'Local tools' },
  files: [
    file(
      '.claude-plugin/plugin.json',
      Buffer.from(JSON.stringify({ name, version: '1.0.0' })),
    ),
    file(
      `skills/${name}/SKILL.md`,
      Buffer.from(
        `---\nname: ${name}\ndescription: Notes\n---\n${name.repeat(120_000)}`,
      ),
    ),
  ],
});

const storedBytes = (): number =>
  [...mockDb.blobs.values()].reduce((sum, size) => sum + size, 0);

beforeEach(() => {
  mockDb.generation = 0;
  mockDb.plugins = [];
  mockDb.blobs = new Map();
  mockDb.promoted = [];
  mockDb.gate = undefined;
});

describe('two desktop uploads that fit alone but not together (CAN-6176 D13)', () => {
  it('promotes exactly one when both read the empty marketplace and claim together', async () => {
    // Both syncs load the same generation before either claims.
    let arrived = 0;
    let release: () => void = () => undefined;
    const bothAtClaim = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockDb.gate = async (stage) => {
      if (stage !== 'claim') return;
      arrived += 1;
      if (arrived === 2) release();
      await bothAtClaim;
    };
    const outcomes = await Promise.allSettled([
      publishDesktopPlugin(DESKTOP_USER, upload('alpha')),
      publishDesktopPlugin(DESKTOP_USER, upload('bravo')),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(
      outcomes.find((outcome) => outcome.status === 'rejected'),
    ).toMatchObject({ reason: { status: 409 } });
    expect(mockDb.promoted).toHaveLength(1);
    expect(mockDb.plugins).toHaveLength(1);
    expect(storedBytes()).toBeLessThanOrEqual(1024 * 1024);
  });

  it('refuses the second when the first lands while it is still checking', async () => {
    // Bravo has read the empty marketplace and passed its quota check; alpha
    // then lands before bravo's sync loads.
    let alphaDone: () => void = () => undefined;
    const landed = new Promise<void>((resolve) => {
      alphaDone = resolve;
    });
    let held = false;
    mockDb.gate = async (stage) => {
      if (stage !== 'load' || held) return;
      held = true;
      await landed;
    };
    const bravo = publishDesktopPlugin(DESKTOP_USER, upload('bravo')).then(
      () => null,
      (error: unknown) => error,
    );
    // Let bravo reach its held load before alpha starts.
    while (!held) await new Promise((resolve) => setImmediate(resolve));
    await expect(
      publishDesktopPlugin(DESKTOP_USER, upload('alpha')),
    ).resolves.toMatchObject({ pluginKey: 'alpha' });
    alphaDone();
    expect(await bravo).toMatchObject({ status: 409 });
    expect(mockDb.promoted).toEqual([['alpha']]);
    expect(mockDb.plugins.map((plugin) => plugin.pluginKey)).toEqual(['alpha']);
    expect(storedBytes()).toBeLessThanOrEqual(1024 * 1024);
  });

  it('refuses the second outright once the first has landed', async () => {
    await publishDesktopPlugin(DESKTOP_USER, upload('alpha'));
    await expect(
      publishDesktopPlugin(DESKTOP_USER, upload('bravo')),
    ).rejects.toMatchObject({ status: 413 });
    expect(mockDb.plugins.map((plugin) => plugin.pluginKey)).toEqual(['alpha']);
  });
});
