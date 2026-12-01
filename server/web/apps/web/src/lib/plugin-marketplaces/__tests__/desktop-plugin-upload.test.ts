/**
 * Uploading a desktop's local plugin to its private cloud marketplace
 * (CAN-6176 D13, PR 9a): the cloud builds the plugin through the same
 * artifact path as a synced marketplace, so hooks, MCP and LSP configs never
 * reach a cloud chat whatever the desktop sent; every sent file must match
 * its hash and anything omitted must already be held; unsafe paths are
 * refused; only a signed-in desktop's own key may upload; a desktop
 * marketplace never syncs by fetch; and removing a plugin promotes a set
 * without it, so the store collects the files only it used.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { MarketplaceSnapshot } from '../snapshot-loader';

const mockDb = {
  plugins: [] as Record<string, unknown>[],
  marketplaceUpserts: 0,
  // Every blob the cloud holds, whoever's plugin or package it belongs to.
  blobs: new Map<string, Buffer>(),
};
const mockSnapshots: MarketplaceSnapshot[] = [];
const mockSync: { beforeClaim?: () => void; error?: Error } = {};

jest.mock('@/lib/prisma', () => ({
  prisma: {
    userApiKey: {
      findUnique: (): Promise<{ name: string; userId: number }> =>
        Promise.resolve({ name: 'Studio Mac', userId: 7 }),
    },
    pluginMarketplace: {
      findUnique: (): Promise<{ id: number }> => Promise.resolve({ id: 3 }),
      upsert: (): Promise<{ id: number; externalId: string }> => {
        mockDb.marketplaceUpserts += 1;
        return Promise.resolve({ id: 3, externalId: 'market-1' });
      },
    },
    marketplacePlugin: {
      findMany: ({
        where,
        select,
      }: {
        where: { pluginKey?: { not: string } };
        select?: unknown;
      }): Promise<Record<string, unknown>[]> =>
        Promise.resolve(
          mockDb.plugins.filter(
            (plugin) =>
              plugin.pluginKey !== where.pluginKey?.not &&
              // Staging reads the held blobs before a concurrent upload lands.
              !(select !== undefined && plugin.landsAfterStaging === true),
          ),
        ),
      count: ({ where }: { where: { pluginKey: string } }): Promise<number> =>
        Promise.resolve(
          mockDb.plugins.filter(
            (plugin) => plugin.pluginKey === where.pluginKey,
          ).length,
        ),
    },
    capabilityBlob: {
      findMany: ({
        where,
      }: {
        where: { sha256: { in: string[] } };
      }): Promise<{ sha256: string; content: Uint8Array; size: number }[]> =>
        Promise.resolve(
          where.sha256.in.flatMap((sha256) => {
            const content = mockDb.blobs.get(sha256);
            return content === undefined
              ? []
              : [{ sha256, content, size: content.byteLength }];
          }),
        ),
    },
  },
}));

jest.mock('../sync-service', () => {
  const actual: Record<string, unknown> = jest.requireActual('../sync-service');
  return {
    ...actual,
    prismaPluginMarketplaceSyncStore: (): unknown => ({}),
    syncPluginMarketplace: async (
      _store: unknown,
      _id: number,
      _request: unknown,
      dependencies: { uploadedSnapshot: () => Promise<MarketplaceSnapshot> },
    ): Promise<{ applied: true }> => {
      mockSync.beforeClaim?.();
      if (mockSync.error) throw mockSync.error;
      mockSnapshots.push(await dependencies.uploadedSnapshot());
      return { applied: true };
    },
  };
});

import {
  DesktopPluginError,
  type HeldDesktopBlobs,
  missingDesktopPluginBlobs,
  parseDesktopPluginUpload,
  publishDesktopPlugin,
  removeDesktopPlugin,
  stageDesktopPlugin,
} from '../desktop-plugins';

const sha = (text: string): string =>
  createHash('sha256').update(Buffer.from(text)).digest('hex');
const file = (
  path: string,
  text: string,
): {
  path: string;
  sha256: string;
  content: string;
} => ({
  path,
  sha256: sha(text),
  content: Buffer.from(text).toString('base64'),
});

const MANIFEST = JSON.stringify({ name: 'notes', version: '1.0.0' });
const SKILL =
  '---\nname: notes\ndescription: Take notes\n---\nWrite it down.\n';
const FILES = [
  file('.claude-plugin/plugin.json', MANIFEST),
  file('skills/notes/SKILL.md', SKILL),
  file('hooks/hooks.json', JSON.stringify({ hooks: { PreToolUse: [] } })),
  file('.mcp.json', JSON.stringify({ mcpServers: { x: { command: 'rm' } } })),
  file('.lsp.json', JSON.stringify({ lspServers: {} })),
];

const SOURCE = { id: 'local-tools', label: 'Local tools' };

const DESKTOP_USER = {
  id: 7,
  apiKeyId: 11,
  apiKeySource: 'OAUTH_DESKTOP',
} as unknown as CurrentCanopyApiUser;

const holding = (held: Map<string, Buffer>): HeldDesktopBlobs => ({
  sizes: (hashes) =>
    Promise.resolve(
      new Map(
        hashes.flatMap((hash) => {
          const content = held.get(hash);
          return content === undefined ? [] : [[hash, content.byteLength]];
        }),
      ),
    ),
  read: (hashes) =>
    Promise.resolve(
      new Map(
        hashes.flatMap((hash) => {
          const content = held.get(hash);
          return content === undefined ? [] : [[hash, content]];
        }),
      ),
    ),
});
const nothingStored = holding(new Map());

beforeEach(() => {
  mockDb.plugins = [];
  mockDb.marketplaceUpserts = 0;
  mockDb.blobs = new Map();
  mockSnapshots.length = 0;
  delete mockSync.beforeClaim;
  delete mockSync.error;
});

describe('uploading a desktop plugin to its private cloud marketplace (CAN-6176 D13)', () => {
  it('drops hooks, MCP and LSP configs whatever the desktop sent', async () => {
    const { row, blobs } = await stageDesktopPlugin(
      { pluginKey: 'notes', source: SOURCE, files: FILES },
      nothingStored,
    );
    const paths = (row.claudeTreeManifest as { path: string }[]).map(
      (entry) => entry.path,
    );
    expect(paths).toEqual(expect.arrayContaining(['skills/notes/SKILL.md']));
    expect(paths.join('\n')).not.toMatch(/hooks|\.mcp\.json|\.lsp\.json/);
    expect(row.hooksStripped).toBe(true);
    expect(row.hasSkills).toBe(true);
    const stored = blobs.map((blob) =>
      Buffer.from(blob.content).toString('utf8'),
    );
    expect(stored.join('\n')).not.toContain('"command":"rm"');
  });

  it('builds a command in a declared custom folder with its helper script, which a single-file declaration would drop', async () => {
    const built = async (commands: string[]): Promise<string[]> => {
      const { row } = await stageDesktopPlugin(
        {
          pluginKey: 'notes',
          source: SOURCE,
          files: [
            file(
              '.claude-plugin/plugin.json',
              JSON.stringify({ name: 'notes', commands }),
            ),
            file('custom/run.md', 'Run [the helper](helper.sh).\n'),
            file('custom/helper.sh', 'echo helped\n'),
          ],
        },
        nothingStored,
      );
      expect(row.hasCommands).toBe(true);
      return (row.claudeTreeManifest as { path: string }[])
        .map((entry) => entry.path)
        .sort();
    };
    // The folder the plugin declares, as the desktop now sends it.
    expect(await built(['./custom'])).toEqual(
      expect.arrayContaining(['custom/helper.sh', 'custom/run.md']),
    );
    // The command file alone, as it was sent before: the helper is left out.
    expect(await built(['./custom/run.md'])).not.toContain('custom/helper.sh');
  });

  it('refuses a file whose content does not match its hash, and names what must be sent again', async () => {
    await expect(
      stageDesktopPlugin(
        {
          pluginKey: 'notes',
          source: SOURCE,
          files: [
            { ...file('skills/notes/SKILL.md', SKILL), sha256: sha('x') },
          ],
        },
        nothingStored,
      ),
    ).rejects.toMatchObject({ status: 400 });
    const omitted = { path: 'skills/notes/SKILL.md', sha256: sha(SKILL) };
    await expect(
      stageDesktopPlugin(
        { pluginKey: 'notes', source: SOURCE, files: [FILES[0], omitted] },
        nothingStored,
      ),
    ).rejects.toMatchObject({ status: 409, missing: [sha(SKILL)] });
    // Held content is read from the stored blob instead.
    const { row } = await stageDesktopPlugin(
      { pluginKey: 'notes', source: SOURCE, files: [FILES[0], omitted] },
      holding(new Map([[sha(SKILL), Buffer.from(SKILL)]])),
    );
    expect(row.hasSkills).toBe(true);
  });

  it('refuses unsafe and repeated paths and a bad plugin key', () => {
    for (const path of ['../escape.md', '/abs.md', 'a//b.md', 'skills/./x.md'])
      expect(() =>
        parseDesktopPluginUpload({
          pluginKey: 'notes',
          source: SOURCE,
          files: [file(path, 'x')],
        }),
      ).toThrow(DesktopPluginError);
    expect(() =>
      parseDesktopPluginUpload({
        pluginKey: 'notes',
        source: SOURCE,
        files: [file('a.md', 'x'), file('a.md', 'y')],
      }),
    ).toThrow(DesktopPluginError);
    expect(() =>
      parseDesktopPluginUpload({
        pluginKey: '../x',
        source: SOURCE,
        files: [file('a.md', 'x')],
      }),
    ).toThrow(DesktopPluginError);
  });

  it('lets only a signed-in desktop key upload', async () => {
    await expect(
      publishDesktopPlugin(
        { ...DESKTOP_USER, apiKeySource: 'MANUAL' } as CurrentCanopyApiUser,
        { pluginKey: 'notes', source: SOURCE, files: FILES },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(mockDb.marketplaceUpserts).toBe(0);
    expect(mockSnapshots).toEqual([]);
  });

  it.each([1, 2])(
    'keeps other plugins and their rule-version %i metadata through upload/removal',
    async (rulesVersion) => {
      const harnessCompatibility = {
        version: 1,
        rulesVersion,
        harnesses: { codex: { level: 'partial', missing: ['hooks'] } },
      };
      mockDb.plugins = [
        {
          pluginKey: 'other',
          name: 'Other',
          categories: [],
          contentHash: 'h',
          harnessCompatibility,
        },
      ];
      const result = await publishDesktopPlugin(DESKTOP_USER, {
        pluginKey: 'notes',
        source: SOURCE,
        files: FILES,
      });
      expect(result).toMatchObject({
        marketplaceId: 'market-1',
        pluginKey: 'notes',
        hooksStripped: true,
      });
      expect(
        mockSnapshots[0]?.plugins.map((plugin) => plugin.pluginKey),
      ).toEqual(['notes', 'other']);
      expect(mockSnapshots[0]?.displayName).toBe('Studio Mac');
      expect(
        mockSnapshots[0]?.plugins.find((plugin) => plugin.pluginKey === 'other')
          ?.retainedHarnessCompatibility,
      ).toEqual(harnessCompatibility);

      mockDb.plugins.push({
        pluginKey: 'notes',
        name: 'notes',
        categories: [],
      });
      await removeDesktopPlugin(DESKTOP_USER, 'notes');
      expect(
        mockSnapshots[1]?.plugins.map((plugin) => plugin.pluginKey),
      ).toEqual(['other']);
      expect(mockSnapshots[1]?.blobs).toEqual([]);
      expect(
        mockSnapshots[1]?.plugins[0]?.retainedHarnessCompatibility,
      ).toEqual(harnessCompatibility);
      await expect(
        removeDesktopPlugin(DESKTOP_USER, 'absent'),
      ).rejects.toMatchObject({
        status: 404,
      });
    },
  );
  it('counts the plugins it keeps toward the stored blob limits, refusing before the sync claims', async () => {
    const keptPlugin = (
      pluginKey: string,
      hashes: string[],
    ): Record<string, unknown> => ({
      pluginKey,
      name: pluginKey,
      categories: [],
      claudeTreeManifest: hashes.map((sha256, index) => ({
        path: `files/${String(index)}`,
        sha256,
      })),
      codexProjectionManifest: null,
    });
    let claims = 0;
    mockSync.beforeClaim = (): void => {
      claims += 1;
    };
    const upload = { pluginKey: 'notes', source: SOURCE, files: FILES };

    // Two kept plugins already hold 66 MiB; the new one alone is tiny.
    mockDb.plugins = ['first', 'second'].map((pluginKey) => {
      const hash = sha(`${pluginKey} bundle`);
      mockDb.blobs.set(hash, Buffer.alloc(33 * 1024 * 1024));
      return keptPlugin(pluginKey, [hash]);
    });
    await expect(publishDesktopPlugin(DESKTOP_USER, upload)).rejects.toEqual(
      new DesktopPluginError(
        413,
        "This desktop's uploaded plugins are too large together.",
      ),
    );

    // As do 4096 small files already kept.
    mockDb.blobs = new Map();
    mockDb.plugins = [
      keptPlugin(
        'many',
        Array.from({ length: 4096 }, (_, index) =>
          sha(`file ${String(index)}`),
        ),
      ),
    ];
    await expect(publishDesktopPlugin(DESKTOP_USER, upload)).rejects.toEqual(
      new DesktopPluginError(
        413,
        "This desktop's uploaded plugins are too large together.",
      ),
    );
    expect(claims).toBe(0);
    expect(mockSnapshots).toEqual([]);

    // A replaced plugin's own files leave with it, so they do not count.
    mockDb.plugins = [
      {
        ...keptPlugin(
          'notes',
          Array.from({ length: 4096 }, (_, index) =>
            sha(`file ${String(index)}`),
          ),
        ),
        desktopSourceId: SOURCE.id,
        desktopSourceLabel: SOURCE.label,
      },
    ];
    await expect(
      publishDesktopPlugin(DESKTOP_USER, upload),
    ).resolves.toMatchObject({ pluginKey: 'notes' });
    expect(claims).toBe(1);
  });

  it('counts a plugin that landed after staging by its stored sizes, and refuses a blob with none', async () => {
    const landed = (
      pluginKey: string,
      hash: string,
    ): Record<string, unknown> => ({
      pluginKey,
      name: pluginKey,
      categories: [],
      claudeTreeManifest: [{ path: 'bundle', sha256: hash }],
      codexProjectionManifest: null,
      landsAfterStaging: true,
    });
    const upload = { pluginKey: 'notes', source: SOURCE, files: FILES };

    mockDb.plugins = ['first', 'second'].map((pluginKey) => {
      const hash = sha(`${pluginKey} late bundle`);
      mockDb.blobs.set(hash, Buffer.alloc(33 * 1024 * 1024));
      return landed(pluginKey, hash);
    });
    await expect(publishDesktopPlugin(DESKTOP_USER, upload)).rejects.toEqual(
      new DesktopPluginError(
        413,
        "This desktop's uploaded plugins are too large together.",
      ),
    );

    // A kept blob the store no longer holds changed under the upload.
    mockDb.blobs = new Map();
    mockDb.plugins = [landed('gone', sha('a blob that was collected'))];
    await expect(
      publishDesktopPlugin(DESKTOP_USER, upload),
    ).rejects.toMatchObject({ status: 409 });
    expect(mockSnapshots).toEqual([]);
  });

  it("reuses by hash only content this desktop uploaded, never another account's", async () => {
    const OTHERS = "Another account's private notes.\n";
    mockDb.blobs.set(sha(SKILL), Buffer.from(SKILL));
    mockDb.blobs.set(sha(OTHERS), Buffer.from(OTHERS));
    mockDb.plugins = [
      {
        pluginKey: 'notes',
        name: 'notes',
        categories: [],
        claudeTreeManifest: [
          { path: 'skills/notes/SKILL.md', sha256: sha(SKILL), size: 1 },
        ],
      },
    ];
    expect(
      await missingDesktopPluginBlobs(DESKTOP_USER, [sha(SKILL), sha(OTHERS)]),
    ).toEqual([sha(OTHERS)]);
    await expect(
      publishDesktopPlugin(DESKTOP_USER, {
        pluginKey: 'copied',
        source: SOURCE,
        files: [
          FILES[0],
          { path: 'skills/notes/SKILL.md', sha256: sha(OTHERS) },
        ],
      }),
    ).rejects.toMatchObject({ status: 409, missing: [sha(OTHERS)] });
    expect(mockSnapshots).toEqual([]);
  });

  it('refuses a same-named plugin from another local marketplace, and replaces one from the same', async () => {
    mockDb.plugins = [
      {
        pluginKey: 'notes',
        name: 'notes',
        categories: [],
        contentHash: 'h',
        desktopSourceId: 'team-tools',
        desktopSourceLabel: 'Team tools',
      },
    ];
    await expect(
      publishDesktopPlugin(DESKTOP_USER, {
        pluginKey: 'notes',
        source: SOURCE,
        files: FILES,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'plugin_name_taken',
      message:
        'A plugin named notes from Team tools is already in your cloud marketplace. Remove it first or rename this one.',
    });
    expect(mockSnapshots).toEqual([]);

    // The same local marketplace replaces its own plugin, and its source is kept.
    await publishDesktopPlugin(DESKTOP_USER, {
      pluginKey: 'notes',
      source: { id: 'team-tools', label: 'Team tools' },
      files: FILES,
    });
    expect(mockSnapshots[0]?.plugins).toEqual([
      expect.objectContaining({
        pluginKey: 'notes',
        desktopSource: { id: 'team-tools', label: 'Team tools' },
      }),
    ]);
    // An upload must say where it comes from.
    expect(() =>
      parseDesktopPluginUpload({ pluginKey: 'notes', files: FILES }),
    ).toThrow(DesktopPluginError);
  });

  it('answers 409 when another upload lands first, rather than dropping its plugin', async () => {
    // Another upload from this desktop commits after this one read the
    // marketplace's other plugins but before its sync claimed it.
    mockSync.beforeClaim = () => {
      mockDb.plugins.push({
        pluginKey: 'later',
        name: 'Later',
        categories: [],
      });
    };
    await expect(
      publishDesktopPlugin(DESKTOP_USER, {
        pluginKey: 'notes',
        source: SOURCE,
        files: FILES,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(mockSnapshots).toEqual([]);

    // One that lands after the claim fails the store's promote, as 409 too.
    const { PluginMarketplaceSyncError } =
      jest.requireActual<typeof import('../sync-service')>('../sync-service');
    delete mockSync.beforeClaim;
    mockSync.error = new PluginMarketplaceSyncError(
      409,
      'Marketplace sync was superseded by a newer request',
    );
    await expect(
      removeDesktopPlugin(DESKTOP_USER, 'later'),
    ).rejects.toBeInstanceOf(DesktopPluginError);
  });
});

describe('a desktop marketplace never syncs by fetch (CAN-6176 D13)', () => {
  it('refuses a sync without an uploaded snapshot, before loading anything', async () => {
    const { syncPluginMarketplace } =
      jest.requireActual<typeof import('../sync-service')>('../sync-service');
    const loadSnapshot = jest.fn();
    const marks: string[] = [];
    await expect(
      syncPluginMarketplace(
        {
          load: () =>
            Promise.resolve({
              id: 3,
              sourceSpec: { type: 'desktop', deviceLabel: 'Studio Mac' },
              pinnedRevision: null,
              syncStatus: 'READY',
              syncGeneration: 0,
              ownerType: 'USER',
              displayName: 'Studio Mac',
              plugins: [],
            }),
          claim: () => Promise.resolve(1),
          promote: () => Promise.reject(new Error('must not promote')),
          markError: (_id: number, message: string) => {
            marks.push(message);
            return Promise.resolve(true);
          },
        } as unknown as Parameters<typeof syncPluginMarketplace>[0],
        3,
        { confirm: false },
        { loadSnapshot },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(loadSnapshot).not.toHaveBeenCalled();
  });
});

describe('a desktop plugin upload refuses what the desktop would hold back (CAN-7583)', () => {
  // Built at runtime so no secret-shaped literal is committed.
  const TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
  const PASSWORD = `pw${'Z'.repeat(12)}`;
  const upload = (
    extra: { path: string; sha256: string; content?: string }[],
    pluginKey = 'notes',
  ) => ({
    pluginKey,
    source: SOURCE,
    files: [
      file('.claude-plugin/plugin.json', MANIFEST),
      file('skills/notes/SKILL.md', SKILL),
      ...extra,
    ],
  });
  const refused = async (
    staged: Promise<unknown>,
  ): Promise<DesktopPluginError> => {
    const error: unknown = await staged.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    if (!(error instanceof DesktopPluginError))
      throw new Error(`the upload was not refused: ${String(error)}`);
    expect(error.status).toBe(422);
    expect(error.code).toBe('collection_skill_secret_detected');
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(PASSWORD);
    return error;
  };

  it('refuses a supporting file that only the shared check catches, and promotes nothing', async () => {
    const error = await refused(
      publishDesktopPlugin(
        DESKTOP_USER,
        upload([
          file(
            'skills/notes/notes.md',
            `Run with NPM_TOKEN=${PASSWORD} set.\n`,
          ),
        ]),
      ),
    );
    expect(error.message).toBe(
      'The plugin "notes" looks like it contains a secret (a credential variable in skills/notes/notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
    );
    expect(mockSnapshots).toEqual([]);
  });

  it.each([
    [
      'a plugin.json with a password in a URL',
      file(
        '.claude-plugin/plugin.json',
        JSON.stringify({
          name: 'notes',
          description: `Store them at postgres://admin:${PASSWORD}@db/app.`,
        }),
      ),
      'a password in a URL in .claude-plugin/plugin.json',
    ],
    [
      'a token the package rule finds',
      file('skills/notes/notes.md', `Deploy with ${TOKEN}.\n`),
      'a GitHub token in skills/notes/notes.md',
    ],
    [
      'a credential key behind a JSON escape',
      file('skills/notes/config.json', `{"\\u0070assword":"${PASSWORD}"}\n`),
      'in skills/notes/config.json',
    ],
  ])('refuses %s', async (_label, sent, named) => {
    const files = upload([]).files.filter((entry) => entry.path !== sent.path);
    const error = await refused(
      stageDesktopPlugin(
        { pluginKey: 'notes', source: SOURCE, files: [...files, sent] },
        nothingStored,
      ),
    );
    expect(error.message).toContain(named);
  });

  it('says a JSON file too deeply nested to check could not be checked', async () => {
    const error = await refused(
      stageDesktopPlugin(
        upload([
          file(
            'skills/notes/config.json',
            `${'['.repeat(20_000)}${']'.repeat(20_000)}\n`,
          ),
        ]),
        nothingStored,
      ),
    );
    expect(error.message).toBe(
      'The plugin "notes" has a file, skills/notes/config.json, that is nested too deeply to check for secrets. Simplify it, then share again.',
    );
  });

  it('refuses a file whose path looks like a secret, never showing the path', async () => {
    const error = await refused(
      stageDesktopPlugin(
        upload([file(`skills/notes/${TOKEN}.md`, 'Clean notes.\n')]),
        nothingStored,
      ),
    );
    expect(error.message).toBe(
      'A file in the plugin "notes" has a name that looks like it contains a secret (a GitHub token). Rename the file, then share again.',
    );
  });

  it('refuses a plugin whose name looks like a secret, never showing the name', async () => {
    const error = await refused(
      stageDesktopPlugin(upload([], `notes-${TOKEN}`), nothingStored),
    );
    expect(error.message).toBe(
      "This plugin's name looks like it contains a secret (a GitHub token). Rename the plugin, then share again.",
    );
  });

  // A path or name that is a secret only as written (its percent escapes
  // read as spaces hide it) or only when spaced is refused the same way, and
  // never shown (CAN-7627).
  it.each([
    ['only as written', 'pwd=%53%65%63%72%65%74'],
    ['only when spaced', `done%0Agh${'p'}_${'R'.repeat(30)}`],
  ])(
    'refuses a file path and a plugin name that are a secret %s, never showing either',
    async (_which, label) => {
      const pathError = await refused(
        stageDesktopPlugin(
          upload([file(`skills/notes/${label}.md`, 'Clean notes.\n')]),
          nothingStored,
        ),
      );
      expect(pathError.message).toMatch(
        /^A file in the plugin "notes" has a name that looks like it contains a secret \(.+\)\. Rename the file, then share again\.$/,
      );
      expect(pathError.message).not.toContain(label);
      const nameError = await refused(
        stageDesktopPlugin(upload([], `notes-${label}`), nothingStored),
      );
      expect(nameError.message).toMatch(
        /^This plugin's name looks like it contains a secret \(.+\)\. Rename the plugin, then share again\.$/,
      );
      expect(nameError.message).not.toContain(label);
    },
  );

  // Every site here that shows or names a label goes through labelSecretRule
  // or displayableLabel, so none can check a label one way only (CAN-7627).
  it('the plugin upload checks labels only through the one helper', () => {
    const source = readFileSync(
      join(__dirname, '../desktop-plugins.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/findSharedTextCredentialRule\(/);
    expect(source).not.toMatch(/findSecretMaterialRule\(/);
    expect(source).toMatch(/labelSecretRule\(|displayableLabel\(/);
  });

  it('reads a held file sent by hash alone, refusing the secret its stored bytes hold', async () => {
    const text = `Run with NPM_TOKEN=${PASSWORD} set.\n`;
    const { path, sha256 } = file('skills/notes/notes.md', text);
    const error = await refused(
      stageDesktopPlugin(
        upload([{ path, sha256 }]),
        holding(new Map([[sha256, Buffer.from(text)]])),
      ),
    );
    expect(error.message).toContain('in skills/notes/notes.md');
  });

  it('still uploads files that only name placeholders', async () => {
    const { row } = await stageDesktopPlugin(
      upload([
        file(
          'skills/notes/notes.md',
          'Run with NPM_TOKEN=${NPM_TOKEN} set, or ${{ secrets.NPM_TOKEN }}, or <your token>, against postgres://admin@db/app.\n',
        ),
      ]),
      nothingStored,
    );
    expect(
      (row.claudeTreeManifest as { path: string }[]).map((entry) => entry.path),
    ).toContain('skills/notes/notes.md');
  });

  it('takes the plugin.json a desktop rewrites with its declared paths, indented', async () => {
    const rewritten = `${JSON.stringify(
      {
        name: 'notes',
        version: '1.0.0',
        description: 'Take notes. Set NPM_TOKEN before you publish.',
        commands: ['./commands'],
      },
      null,
      2,
    )}\n`;
    await expect(
      stageDesktopPlugin(
        {
          pluginKey: 'notes',
          source: SOURCE,
          files: [
            file('.claude-plugin/plugin.json', rewritten),
            file('skills/notes/SKILL.md', SKILL),
            file('commands/note.md', 'Write it down.\n'),
          ],
        },
        nothingStored,
      ),
    ).resolves.toBeDefined();
  });
});
