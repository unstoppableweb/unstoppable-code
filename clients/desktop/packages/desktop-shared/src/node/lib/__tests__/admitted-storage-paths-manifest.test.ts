import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import yaml from 'js-yaml';
import {
  AGENT_HOST_NAMESPACES,
  isAgentDaemonHostingRequired,
} from '@canopy/core-runtime/node/agent/hosting';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  admittedStorageRowForPath,
  admittedStorageRowForSyncWrite,
  isAdmittedStorageCandidate,
} from '@canopy/execution-engine/node/lib/admitted-storage-paths';
import {
  writeFileAtomically,
  writeFileAtomicallySync,
} from '@canopy/execution-engine/node/lib/atomic-file';
import {
  registerCanopyDataRootResolver,
  registerCanopySecureRootResolver,
} from '@canopy/execution-engine/node/lib/canopy-data-root-registration';
import { selectAgentHostRoute } from '../../agent-host-route/selector';

// Reads the planning census, so the desktop public export excludes this suite.
const MANIFEST = resolve(
  __dirname,
  '../../../../../../docs/planning/2026-07-31-desktop-core-daemon/artifacts/storage-ownership.yaml',
);
const ROOT = resolve('/data/canopy');
const SECURE = resolve('/secure/canopy');

interface ManifestRow {
  id: string;
  admittedWriters?: string[];
  patterns?: string[];
  pathPatterns?: string[];
}

function manifestRows(): ManifestRow[] {
  const document: unknown = yaml.load(readFileSync(MANIFEST, 'utf8'));
  if (
    typeof document !== 'object' ||
    document === null ||
    !('rows' in document) ||
    !Array.isArray(document.rows)
  )
    throw new Error('storage-ownership.yaml has no rows');
  const rows: unknown[] = document.rows;
  return rows.filter(isAdmittedManifestRow);
}

function isAdmittedManifestRow(row: unknown): row is ManifestRow {
  return (
    typeof row === 'object' &&
    row !== null &&
    'id' in row &&
    typeof row.id === 'string' &&
    'admittedWriters' in row &&
    Array.isArray(row.admittedWriters)
  );
}

it('classifies every manifest pattern of each admitted row, and only those rows', () => {
  const rows = manifestRows();
  expect(rows.map((row) => row.id).sort()).toEqual(
    STORAGE_OWNERSHIP.filter((row) => 'admittedWriters' in row)
      .map((row) => row.id)
      .sort(),
  );
  for (const row of rows) {
    const patterns = [...(row.patterns ?? []), ...(row.pathPatterns ?? [])];
    expect(patterns.length).toBeGreaterThan(0);
    for (const pattern of patterns) {
      const path = join(
        pattern.startsWith('<secure>/') ? SECURE : ROOT,
        ...pattern
          .replace(/^<(?:data|secure)>\//, '')
          .replaceAll('{}', 'id-1')
          .split('/'),
      );
      const dottedPath = `${dirname(path)}${sep}.${sep}${basename(path)}`;
      for (const spelling of [path, dottedPath]) {
        expect(isAdmittedStorageCandidate(spelling)).toBe(true);
        expect(admittedStorageRowForPath(spelling, ROOT, SECURE)).toBe(row.id);
        expect(admittedStorageRowForPath(spelling, null)).toBe(row.id);
        expect(
          admittedStorageRowForPath(
            spelling,
            join(ROOT, 'other'),
            join(SECURE, 'other'),
          ),
        ).toBeUndefined();
      }
      expect(
        admittedStorageRowForPath(
          join(dirname(path), 'unowned', basename(path)),
          ROOT,
          SECURE,
        ),
      ).toBeUndefined();
      if (pattern.startsWith('<secure>/')) {
        expect(isAdmittedStorageCandidate(`${path}.unowned`)).toBe(false);
        expect(
          admittedStorageRowForPath(`${path}.unowned`, ROOT, SECURE),
        ).toBeUndefined();
      }
    }
  }
});

it('does not admit secure files under the data root or an unrelated secure root', () => {
  for (const tail of [
    'github-pat-fence.json',
    'vault',
    'vault/vault.sqlite',
    'vault/vault.sqlite-wal',
    'vault/vault.sqlite-shm',
  ]) {
    expect(
      admittedStorageRowForPath(join(ROOT, tail), ROOT, SECURE),
    ).toBeUndefined();
    expect(admittedStorageRowForPath(join(SECURE, tail), ROOT)).toBeUndefined();
    expect(
      admittedStorageRowForPath(
        join(SECURE, tail),
        ROOT,
        join(SECURE, 'other'),
      ),
    ).toBeUndefined();
  }
});

it('guards MCP config/index files and private evidence without claiming other MCP storage', () => {
  for (const [tail, row] of [
    ['mcp-servers/server-id-1.json', 'mcp_server_configs'],
    ...(sep === '/'
      ? [['mcp-servers/server-id\\part.json', 'mcp_server_configs']]
      : []),
    ['mcp-servers/index.json', 'mcp_servers_index'],
    ['mcp-servers/removal-evidence', 'mcp_removal_evidence'],
    ['mcp-servers/removal-evidence/operation-id', 'mcp_removal_evidence'],
    [
      'mcp-servers/removal-evidence/operation-id/receipt.json',
      'mcp_removal_evidence',
    ],
    [
      'mcp-servers/removal-evidence/operation-id/evidence',
      'mcp_removal_evidence',
    ],
    ...['\n', '\r', '\u2028', '\u2029'].map((separator) => [
      `mcp-servers/removal-evidence/operation${separator}id/receipt.json`,
      'mcp_removal_evidence',
    ]),
  ]) {
    const target = join(ROOT, tail);
    expect(isAdmittedStorageCandidate(target)).toBe(true);
    expect(admittedStorageRowForPath(target, ROOT)).toBe(row);
    expect(admittedStorageRowForPath(target, null)).toBe(row);
    expect(
      admittedStorageRowForPath(target, join(ROOT, 'another-root')),
    ).toBeUndefined();
    const namedRoot = join(ROOT, 'mcp-servers');
    expect(admittedStorageRowForPath(join(namedRoot, tail), namedRoot)).toBe(
      row,
    );
    expect(() => writeFileAtomicallySync(target, '{}')).toThrow(
      /unadmitted_writer/,
    );
  }
  for (const tail of [
    'mcp-servers',
    'mcp-servers/server-.json',
    'mcp-servers/server-id-1.json.unowned',
    'mcp-servers/index.json.unowned',
    'mcp-servers/unowned/server-id-1.json',
    'mcp-servers/unowned/index.json',
    'mcp-servers/unowned/removal-evidence',
    'mcp-servers/removal-evidence.unowned',
    'mcp-servers/harness-installs.json',
    'mcp-servers/tools-cache/id-1.json',
    'mcp-servers/index.json\n',
    'mcp-servers/server-id-1.json\n',
    ...(sep === '/' ? ['mcp-servers\\index.json'] : []),
  ]) {
    const target = join(ROOT, tail);
    expect(isAdmittedStorageCandidate(target)).toBe(false);
    expect(admittedStorageRowForPath(target, ROOT)).toBeUndefined();
    expect(admittedStorageRowForPath(target, null)).toBeUndefined();
  }
  expect(
    admittedStorageRowForPath(join(ROOT, 'other/mcp-servers/index.json'), ROOT),
  ).toBeUndefined();
});

it('guards native snapshot directories and exact members without admitting nested or unrelated paths', () => {
  for (const tail of [
    'native-artifacts',
    'native-artifacts/run-id',
    'native-artifacts/run-id/owner.json',
    'native-artifacts/run-id/core-secret-protection.node',
    'native-artifacts/native-artifacts',
    'native-artifacts/native-artifacts/owner.json',
    'native-artifacts/owner.json',
  ]) {
    const namedRoot = join(ROOT, 'native-artifacts');
    expect(admittedStorageRowForPath(join(namedRoot, tail), namedRoot)).toBe(
      'daemon_native_artifact_snapshots',
    );
    const target = join(ROOT, tail);
    expect(admittedStorageRowForPath(target, ROOT, SECURE)).toBe(
      'daemon_native_artifact_snapshots',
    );
    expect(() => writeFileAtomicallySync(target, 'unadmitted')).toThrow(
      /daemon_native_artifact_snapshots.*unadmitted_writer/,
    );
    expect(
      admittedStorageRowForPath(join(SECURE, tail), ROOT, SECURE),
    ).toBeUndefined();
  }
  for (const tail of [
    'native-artifacts/run-id/unowned.json',
    'native-artifacts/run-id/nested/owner.json',
    'native-artifacts/run-id/core-secret-protection.node.tmp',
    'runtime/run-id/owner.json',
    'other/native-artifacts/run-id/owner.json',
  ])
    expect(
      admittedStorageRowForPath(join(ROOT, tail), ROOT, SECURE),
    ).toBeUndefined();
});

it('guards plugin catalog files and payload trees without claiming the compatibility subnamespace', () => {
  for (const [tail, row] of [
    ['plugins-cache.json', 'plugins_cache'],
    ['plugin-cache-index.json', 'plugin_cache_index'],
    ['plugin-cache', 'plugin_cache'],
    ['plugin-cache/p-abcd', 'plugin_cache'],
    ['plugin-cache/p-abcd/.claude-plugin/plugin.json', 'plugin_cache'],
  ]) {
    const target = join(ROOT, tail);
    expect(isAdmittedStorageCandidate(target)).toBe(true);
    expect(admittedStorageRowForPath(target, ROOT)).toBe(row);
    expect(
      admittedStorageRowForPath(target, join(ROOT, 'another-root')),
    ).toBeUndefined();
    expect(() => writeFileAtomicallySync(target, '{}')).toThrow(
      /unadmitted_writer/,
    );
  }
  for (const tail of [
    'plugin-cache/codex-compatibility',
    'plugin-cache/codex-compatibility/p-abcd/plugin.json',
    'plugin-cache/codex-compatibility/plugin-cache/p-abcd',
    'unrelated/plugin-cache/p-abcd',
  ])
    expect(admittedStorageRowForPath(join(ROOT, tail), ROOT)).toBeUndefined();
  // Null-root synchronous admission also must not swallow a nested name in the separate tree.
  expect(
    admittedStorageRowForPath(
      join(ROOT, 'plugin-cache/codex-compatibility/plugin-cache/p-abcd'),
      null,
    ),
  ).toBeUndefined();
});

describe('Bot memory folders (CAN-7379)', () => {
  const STORE = {
    namespace: 'bot_memory',
    writer: 'electron_main',
    module: 'main/memory/local/store',
  } as const;
  let base = '';
  let data = '';
  const saved = {
    data: process.env.CANOPY_DATA_DIR,
    secure: process.env.CANOPY_SECURE_DATA_DIR,
  };

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'bot-memory-admission-')));
    data = join(base, 'data');
    mkdirSync(join(data, 'bots', 'id-1', 'memory'), { recursive: true });
    // The async writer loads canopy-paths, which honours these overrides; the
    // sync writer reads the root canopy-paths would register.
    process.env.CANOPY_DATA_DIR = data;
    process.env.CANOPY_SECURE_DATA_DIR = join(base, 'secure');
    registerCanopyDataRootResolver(() => data);
    registerCanopySecureRootResolver(() => join(base, 'secure'));
  });
  afterAll(() => {
    if (saved.data === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = saved.data;
    if (saved.secure === undefined) delete process.env.CANOPY_SECURE_DATA_DIR;
    else process.env.CANOPY_SECURE_DATA_DIR = saved.secure;
    rmSync(base, { recursive: true, force: true });
  });

  it('classifies the folder and its subtree, and nothing beside it', () => {
    for (const tail of [
      'bots/id-1/memory',
      'bots/id-1/memory/MEMORY.md',
      'bots/id-1/memory/topics/x.md',
      'Bots/ID-1/Memory/MEMORY.md',
    ]) {
      const target = join(ROOT, tail);
      expect(isAdmittedStorageCandidate(target)).toBe(true);
      expect(admittedStorageRowForPath(target, ROOT)).toBe('bot_memory');
      expect(admittedStorageRowForPath(target, null)).toBe('bot_memory');
    }
    // Under the root, a file name another row claims elsewhere is Bot memory;
    // without one, that row's shape keeps precedence.
    const named = join(ROOT, 'bots/id-1/memory/preferences.json');
    expect(admittedStorageRowForPath(named, ROOT)).toBe('bot_memory');
    expect(admittedStorageRowForPath(named, null)).toBe('preferences');
    for (const tail of [
      'bots',
      'bots/id-1',
      'bots/id-1/memory.md',
      'bots/id-1/unowned/memory/x',
      'bots/memory/x',
      'other/bots/id-1/memory/x',
      'bots.json',
    ])
      expect(admittedStorageRowForPath(join(ROOT, tail), ROOT)).toBeUndefined();
  });

  it('refuses shared-writer writes without an admitted module, before writing', async () => {
    const file = join(data, 'bots', 'id-1', 'memory', 'MEMORY.md');
    expect(() => writeFileAtomicallySync(file, 'x')).toThrow(
      /bot_memory.*unadmitted_writer/,
    );
    await expect(writeFileAtomically(file, 'x')).rejects.toThrow(
      /bot_memory.*unadmitted_writer/,
    );
    const other = { ...STORE, module: 'main/memory/local/not-admitted' };
    expect(() =>
      writeFileAtomicallySync(file, 'x', { admittedWriter: other }),
    ).toThrow(/unadmitted_writer/);
    await expect(
      writeFileAtomically(file, 'x', { admittedWriter: other }),
    ).rejects.toThrow(/unadmitted_writer/);
    expect(existsSync(file)).toBe(false);
  });

  it('admits a module on the row', async () => {
    const file = join(data, 'bots', 'id-1', 'memory', 'MEMORY.md');
    writeFileAtomicallySync(file, 'sync', { admittedWriter: STORE });
    expect(readFileSync(file, 'utf8')).toBe('sync');
    await writeFileAtomically(file, 'async', { admittedWriter: STORE });
    expect(readFileSync(file, 'utf8')).toBe('async');
  });

  it('binds the synchronous writer to the registered data root', () => {
    // A checkout may hold its own `bots/<name>/memory` folder.
    const checkout = join(base, 'checkout', 'bots', 'x', 'memory');
    mkdirSync(checkout, { recursive: true });
    writeFileAtomicallySync(join(checkout, 'file'), 'user');
    expect(readFileSync(join(checkout, 'file'), 'utf8')).toBe('user');
    expect(admittedStorageRowForSyncWrite(join(checkout, 'file'))).toBe(
      undefined,
    );
    expect(
      admittedStorageRowForSyncWrite(
        join(data, 'bots', 'id-1', 'memory', 'file'),
      ),
    ).toBe('bot_memory');
    // Before canopy-paths registers a root, the folder stays unfenced.
    jest.isolateModules(() => {
      const fresh = jest.requireActual<{
        admittedStorageRowForSyncWrite: typeof admittedStorageRowForSyncWrite;
      }>('@canopy/execution-engine/node/lib/admitted-storage-paths');
      expect(
        fresh.admittedStorageRowForSyncWrite(
          join(data, 'bots', 'id-1', 'memory', 'file'),
        ),
      ).toBeUndefined();
    });
    // A legacy shape keeps its shape-only refusal inside such a folder.
    expect(() =>
      writeFileAtomicallySync(join(checkout, 'mcp-servers', 'index.json'), ''),
    ).toThrow(/mcp_servers_index.*unadmitted_writer/);
  });
});

/*
 * CAN-6995 S7a: clients route chat commands to the daemon only when the daemon
 * composes the chat host, from the same compiled rows. A client that routed
 * while the daemon declined, or the reverse, would strand every chat write.
 */
describe('agent host route selector (CAN-9129)', () => {
  function row(
    id: string,
    transitionOwner: StorageOwnershipRow['transitionOwner'],
  ): StorageOwnershipRow {
    return {
      id,
      transitionOwner,
      currentWriters: ['electron_main'],
      schemaVersion: 1,
      backupPolicy:
        transitionOwner === 'daemon' ? 'required_before_flip' : 'none',
    };
  }

  const ALL_DAEMON: readonly StorageOwnershipRow[] = [
    ...STORAGE_OWNERSHIP,
    ...AGENT_HOST_NAMESPACES.map((namespace) => row(namespace, 'daemon')),
  ];

  const MIXED: readonly (readonly [string, readonly StorageOwnershipRow[]])[] =
    AGENT_HOST_NAMESPACES.flatMap((namespace) => [
      [
        `${namespace} legacy`,
        [
          ...STORAGE_OWNERSHIP,
          ...AGENT_HOST_NAMESPACES.map((other) =>
            row(other, other === namespace ? 'legacy' : 'daemon'),
          ),
        ],
      ] as const,
      [
        `${namespace} missing`,
        [
          ...STORAGE_OWNERSHIP,
          ...AGENT_HOST_NAMESPACES.filter((other) => other !== namespace).map(
            (other) => row(other, 'daemon'),
          ),
        ],
      ] as const,
    ]);

  describe('selector', () => {
    it('keeps chats in process under the compiled rows', () => {
      expect(selectAgentHostRoute()).toBe('in_process');
    });

    it('routes to the daemon only when every agent namespace admits it', () => {
      expect(selectAgentHostRoute(ALL_DAEMON)).toBe('daemon');
    });

    it.each(MIXED)('stays in process when %s', (_name, rows) => {
      expect(selectAgentHostRoute(rows)).toBe('in_process');
    });

    it.each([
      ['compiled', STORAGE_OWNERSHIP],
      ['all daemon', ALL_DAEMON],
      ...MIXED,
    ] as const)(
      'agrees with the daemon host selection for %s rows',
      (_name, rows) => {
        expect(selectAgentHostRoute(rows) === 'daemon').toBe(
          isAgentDaemonHostingRequired(rows),
        );
      },
    );
  });
});
