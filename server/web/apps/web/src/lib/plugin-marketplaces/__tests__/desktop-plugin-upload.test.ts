import { createHash } from 'node:crypto';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { MarketplaceSnapshot } from '../snapshot-loader';

type Row = Record<string, unknown>;

const mockDb: {
  keyOwner: number;
  plugins: Row[];
  blobs: Map<string, { content: Buffer; size: number }>;
  promoted: MarketplaceSnapshot[];
  beforeClaim: () => void;
} = {
  keyOwner: 7,
  plugins: [],
  blobs: new Map(),
  promoted: [],
  beforeClaim: () => undefined,
};

jest.mock('@/lib/prisma', () => ({
  prisma: {
    userApiKey: {
      findUnique: async () => ({ name: 'Studio Mac', userId: mockDb.keyOwner }),
    },
    pluginMarketplace: {
      findUnique: async () => ({ id: 3 }),
      upsert: async () => ({ id: 3, externalId: 'market-1' }),
    },
    marketplacePlugin: { findMany: async () => [...mockDb.plugins] },
    capabilityBlob: {
      findMany: async (query: { where: { sha256: { in: string[] } } }) =>
        query.where.sha256.in.flatMap((sha256) => {
          const blob = mockDb.blobs.get(sha256);
          return blob === undefined ? [] : [{ sha256, ...blob }];
        }),
    },
  },
}));

jest.mock('../sync-service', () => {
  const actual: Row = jest.requireActual('../sync-service');
  return {
    ...actual,
    prismaPluginMarketplaceSyncStore: () => ({}),
    syncPluginMarketplace: async (
      _store: unknown,
      _id: number,
      _request: unknown,
      upload: { uploadedSnapshot: () => Promise<MarketplaceSnapshot> },
    ) => {
      mockDb.beforeClaim();
      mockDb.promoted.push(await upload.uploadedSnapshot());
      return { applied: true };
    },
  };
});

import {
  DesktopPluginError,
  missingDesktopPluginBlobs,
  parseDesktopPluginUpload,
  publishDesktopPlugin,
  removeDesktopPlugin,
} from '../desktop-plugins';

const actualSync =
  jest.requireActual<typeof import('../sync-service')>('../sync-service');

const USER = {
  id: 7,
  apiKeyId: 11,
  apiKeySource: 'OAUTH_DESKTOP',
} as unknown as CurrentCanopyApiUser;
const SOURCE = { id: 'local-tools', label: 'Local tools' };
const TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
const PASSWORD = `pw${'Z'.repeat(12)}`;

const sha = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const file = (path: string, text: string) => ({
  path,
  sha256: sha(text),
  content: Buffer.from(text).toString('base64'),
});
const byHash = ({ path, sha256 }: ReturnType<typeof file>) => ({
  path,
  sha256,
});
const manifest = (fields: Row = {}) =>
  file(
    '.claude-plugin/plugin.json',
    `${JSON.stringify({ name: 'notes', version: '1.0.0', ...fields }, null, 2)}\n`,
  );
const SKILL_TEXT =
  '---\nname: notes\ndescription: Take notes\n---\nWrite it down.\n';
const SKILL = file('skills/notes/SKILL.md', SKILL_TEXT);
const FILES = [manifest(), SKILL];

const stored = (
  pluginKey: string,
  hashes: string[] = [],
  fields: Row = {},
) => ({
  pluginKey,
  name: pluginKey,
  categories: [],
  claudeTreeManifest: hashes.map((sha256, index) => ({
    path: `files/${String(index)}`,
    sha256,
  })),
  codexProjectionManifest: null,
  desktopSourceId: SOURCE.id,
  desktopSourceLabel: SOURCE.label,
  ...fields,
});
const hold = (text: string, size = text.length): string => {
  mockDb.blobs.set(sha(text), { content: Buffer.from(text), size });
  return sha(text);
};

const upload = async (files: unknown[] = FILES, fields: Row = {}) =>
  publishDesktopPlugin(
    USER,
    parseDesktopPluginUpload({
      pluginKey: 'notes',
      source: SOURCE,
      files,
      ...fields,
    }),
  );
const refusal = async (attempt: Promise<unknown>) => {
  const error: unknown = await attempt.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof DesktopPluginError))
    throw new Error(`It was not refused: ${String(error)}`);
  expect(mockDb.promoted).toEqual([]);
  return error;
};
const promoted = () => {
  const snapshot = mockDb.promoted.at(-1);
  if (snapshot === undefined) throw new Error('Nothing was promoted.');
  const notes = snapshot.plugins.find(({ pluginKey }) => pluginKey === 'notes');
  return {
    ...snapshot,
    keys: snapshot.plugins.map(({ pluginKey }) => pluginKey),
    notes,
    tree: JSON.stringify(notes?.claudeTreeManifest),
  };
};

beforeEach(() => {
  Object.assign(mockDb, {
    keyOwner: 7,
    plugins: [],
    blobs: new Map(),
    promoted: [],
    beforeClaim: () => undefined,
  });
});

describe('uploading a desktop plugin to its private cloud marketplace', () => {
  it('drops hooks, MCP and LSP configs whatever the desktop sent', async () => {
    const result = await upload([
      ...FILES,
      file('hooks/hooks.json', JSON.stringify({ hooks: { PreToolUse: [] } })),
      file('.mcp.json', '{"mcpServers":{"x":{"command":"rm"}}}'),
      file('.lsp.json', JSON.stringify({ lspServers: {} })),
    ]);
    expect(result).toMatchObject({
      marketplaceId: 'market-1',
      pluginKey: 'notes',
      hooksStripped: true,
    });
    const { tree, blobs, notes } = promoted();
    expect(notes).toMatchObject({ hooksStripped: true, hasSkills: true });
    expect(tree).toContain('skills/notes/SKILL.md');
    expect(tree).not.toMatch(/hooks|\.mcp\.json|\.lsp\.json/);
    expect(
      blobs.map(({ content }) => Buffer.from(content).toString()).join('\n'),
    ).not.toContain('"command":"rm"');
  });

  it.each([
    ['with the helper script of a declared folder', './custom', true],
    ['without one for a declared single file', './custom/run.md', false],
  ])('builds a custom command %s', async (_case, commands, helper) => {
    await upload([
      manifest({ commands: [commands] }),
      file('custom/run.md', 'Run [the helper](helper.sh).\n'),
      file('custom/helper.sh', 'echo helped\n'),
    ]);
    expect(promoted().notes?.hasCommands).toBe(true);
    expect(promoted().tree.includes('custom/helper.sh')).toBe(helper);
  });

  it.each([
    [
      'a path out of the plugin',
      { files: [file('../escape.md', 'x')] },
      'path is invalid or repeated',
    ],
    [
      'an absolute path',
      { files: [file('/abs.md', 'x')] },
      'path is invalid or repeated',
    ],
    [
      'an empty path segment',
      { files: [file('a//b.md', 'x')] },
      'path is invalid or repeated',
    ],
    [
      'a dot path segment',
      { files: [file('skills/./x.md', 'x')] },
      'path is invalid or repeated',
    ],
    [
      'a repeated path',
      { files: [file('a.md', 'x'), file('a.md', 'y')] },
      'path is invalid or repeated',
    ],
    ['a plugin key that is a path', { pluginKey: '../x' }, 'key is invalid'],
    ['no local marketplace', { source: undefined }, 'local marketplace'],
    [
      'another hash than its content',
      { files: [{ ...SKILL, sha256: sha('x') }] },
      'does not match its hash',
    ],
  ])('refuses an upload with %s', async (_case, fields, says) => {
    const error = await refusal(upload(FILES, fields));
    expect(error.status).toBe(400);
    expect(error.message).toContain(says);
  });

  it('takes uploads only with the person’s own signed-in desktop key', async () => {
    const parsed = parseDesktopPluginUpload({
      pluginKey: 'notes',
      source: SOURCE,
      files: FILES,
    });
    expect(
      await refusal(
        publishDesktopPlugin({ ...USER, apiKeySource: 'MANUAL' }, parsed),
      ),
    ).toMatchObject({ status: 403 });
    mockDb.keyOwner = 8;
    expect(await refusal(upload())).toMatchObject({ status: 403 });
  });

  it('takes by hash alone only what this desktop uploaded, never another account’s content', async () => {
    const others = file('skills/notes/notes.md', 'Another account’s notes.\n');
    hold('Another account’s notes.\n');
    mockDb.plugins = [stored('notes', [hold(SKILL_TEXT)])];
    expect(
      await missingDesktopPluginBlobs(USER, [SKILL.sha256, others.sha256]),
    ).toEqual([others.sha256]);
    expect(
      await refusal(upload([manifest(), byHash(SKILL), byHash(others)])),
    ).toMatchObject({ status: 409, missing: [others.sha256] });

    await upload([manifest(), byHash(SKILL)]);
    expect(promoted().notes?.hasSkills).toBe(true);
  });

  it.each([1, 2])(
    'keeps other plugins and their version %i compatibility through an upload and a removal',
    async (rulesVersion) => {
      const harnessCompatibility = {
        version: 1,
        rulesVersion,
        harnesses: { codex: { level: 'partial', missing: ['hooks'] } },
      };
      const kept = {
        pluginKey: 'other',
        retainedHarnessCompatibility: harnessCompatibility,
      };
      mockDb.plugins = [stored('other', [], { harnessCompatibility })];
      expect(await refusal(removeDesktopPlugin(USER, 'notes'))).toMatchObject({
        status: 404,
      });
      await upload();
      expect(promoted()).toMatchObject({
        displayName: 'Studio Mac',
        plugins: [{ pluginKey: 'notes' }, kept],
      });
      mockDb.plugins.push(stored('notes'));
      await removeDesktopPlugin(USER, 'notes');
      expect(promoted()).toMatchObject({ plugins: [kept], blobs: [] });
      expect(promoted().keys).toEqual(['other']);
    },
  );

  it('replaces a plugin from the same local marketplace, and refuses its name from another', async () => {
    const source = { id: 'team-tools', label: 'Team tools' };
    mockDb.plugins = [
      stored('notes', [], {
        desktopSourceId: source.id,
        desktopSourceLabel: source.label,
      }),
    ];
    expect(await refusal(upload())).toMatchObject({
      status: 409,
      code: 'plugin_name_taken',
      message:
        'A plugin named notes from Team tools is already in your cloud marketplace. Remove it first or rename this one.',
    });
    await upload(FILES, { source });
    expect(promoted().keys).toEqual(['notes']);
    expect(promoted().notes?.desktopSource).toEqual(source);
  });

  it('counts the plugins it keeps toward the storage limits, but not the one it replaces', async () => {
    const mib = 1024 * 1024;
    const many = Array.from({ length: 4096 }, (_, index) =>
      hold(`file ${String(index)}`),
    );
    const tooLarge = {
      status: 413,
      message: "This desktop's uploaded plugins are too large together.",
    };
    mockDb.plugins = ['first', 'second'].map((key) =>
      stored(key, [hold(key, 33 * mib)]),
    );
    expect(await refusal(upload())).toMatchObject(tooLarge);
    mockDb.plugins = [stored('many', many)];
    expect(await refusal(upload())).toMatchObject(tooLarge);
    mockDb.plugins = [stored('gone', [sha('a blob that was collected')])];
    expect(await refusal(upload())).toMatchObject({ status: 409 });

    mockDb.plugins = [stored('notes', many)];
    await upload();
    expect(promoted().keys).toEqual(['notes']);
  });

  it('asks to try again when another change lands first, keeping that change', async () => {
    mockDb.beforeClaim = () => {
      mockDb.plugins.push(stored('later'));
    };
    expect(await refusal(upload())).toMatchObject({ status: 409 });
    mockDb.beforeClaim = () => {
      throw new actualSync.PluginMarketplaceSyncError(409, 'Superseded');
    };
    expect(await refusal(removeDesktopPlugin(USER, 'later'))).toMatchObject({
      status: 409,
    });
  });

  it('never syncs a desktop marketplace by fetching it', async () => {
    const loadSnapshot = jest.fn();
    const store: Parameters<typeof actualSync.syncPluginMarketplace>[0] = {
      load: async () => ({
        id: 3,
        sourceSpec: { type: 'desktop', deviceLabel: 'Studio Mac' },
        pinnedRevision: null,
        syncStatus: 'SYNCED',
        syncGeneration: 0,
        ownerType: 'USER',
        displayName: 'Studio Mac',
        plugins: [],
      }),
      claim: async () => 1,
      promote: () => Promise.reject(new Error('must not promote')),
      markError: async () => true,
    };
    await expect(
      actualSync.syncPluginMarketplace(
        store,
        3,
        { confirm: false },
        { loadSnapshot },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(loadSnapshot).not.toHaveBeenCalled();
  });
});

describe('a desktop plugin that looks like it holds a secret', () => {
  const NOTES = 'skills/notes/notes.md';
  const CONFIG = 'skills/notes/config.json';
  const inFile = (what: string): string =>
    `The plugin "notes" looks like it contains a secret (${what}). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;
  const inPath = (what: string): string =>
    `A file in the plugin "notes" has a name that looks like it contains a secret (${what}). Rename the file, then share again.`;
  const inName = (what: string): string =>
    `This plugin's name looks like it contains a secret (${what}). Rename the plugin, then share again.`;
  const secretRefusal = async (attempt: Promise<unknown>) => {
    const error = await refusal(attempt);
    expect(error).toMatchObject({
      status: 422,
      code: 'collection_skill_secret_detected',
    });
    return error.message;
  };

  it.each([
    [
      'a credential variable in a supporting file',
      file(NOTES, `Run with NPM_TOKEN=${PASSWORD} set.\n`),
      inFile(`a credential variable in ${NOTES}`),
    ],
    [
      'a password in a URL in plugin.json',
      manifest({ description: `At postgres://admin:${PASSWORD}@db/app.` }),
      inFile('a password in a URL in .claude-plugin/plugin.json'),
    ],
    [
      'a token',
      file(NOTES, `Deploy with ${TOKEN}.\n`),
      inFile(`a GitHub token in ${NOTES}`),
    ],
    [
      'a credential key behind a JSON escape',
      file(CONFIG, `{"\\u0070assword":"${PASSWORD}"}\n`),
      `in ${CONFIG}`,
    ],
    [
      'a JSON file nested too deeply to check',
      file(CONFIG, `${'['.repeat(20_000)}${']'.repeat(20_000)}\n`),
      `The plugin "notes" has a file, ${CONFIG}, that is nested too deeply to check for secrets. Simplify it, then share again.`,
    ],
  ])('is refused for %s, without repeating it', async (_case, sent, says) => {
    const files = FILES.filter(({ path }) => path !== sent.path);
    const message = await secretRefusal(upload([...files, sent]));
    expect(message).toContain(says);
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain(TOKEN);
  });

  it.each([
    ['a token', TOKEN],
    ['a secret only as written', 'pwd=%53%65%63%72%65%74'],
    ['a secret only when spaced', `done%0Agh${'p'}_${'R'.repeat(30)}`],
  ])(
    'is refused for a file path or plugin name that is %s, never showing it',
    async (_case, label) => {
      const path = await secretRefusal(
        upload([...FILES, file(`skills/notes/${label}.md`, 'Clean.\n')]),
      );
      const name = await secretRefusal(
        upload(FILES, { pluginKey: `notes-${label}` }),
      );
      const what = (message: string): string =>
        /secret \((.+)\)\. Rename/.exec(message)?.[1] ?? 'nothing';
      expect(path).toBe(inPath(what(path)));
      expect(name).toBe(inName(what(name)));
      if (label === TOKEN)
        expect([what(path), what(name)]).toEqual([
          'a GitHub token',
          'a GitHub token',
        ]);
      expect(path + name).not.toContain(label);
    },
  );

  it('is refused for a file sent by hash alone, by its stored bytes', async () => {
    const text = `Run with NPM_TOKEN=${PASSWORD} set.\n`;
    mockDb.plugins = [stored('notes', [hold(text)])];
    expect(
      await secretRefusal(upload([...FILES, byHash(file(NOTES, text))])),
    ).toContain(`in ${NOTES}`);
  });

  it('is still taken when its files and plugin.json only name placeholders', async () => {
    await upload([
      manifest({
        description: 'Take notes. Set NPM_TOKEN before you publish.',
        commands: ['./commands'],
      }),
      SKILL,
      file('commands/note.md', 'Write it down.\n'),
      file(
        NOTES,
        'Run with NPM_TOKEN=${NPM_TOKEN} set, or ${{ secrets.NPM_TOKEN }}, or <your token>, against postgres://admin@db/app.\n',
      ),
    ]);
    expect(promoted().tree).toContain(NOTES);
  });
});
