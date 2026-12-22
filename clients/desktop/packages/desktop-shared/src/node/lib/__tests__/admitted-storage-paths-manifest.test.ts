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
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  assertStorageWriteAllowed,
  evaluateDaemonStorageWrite,
  evaluateAdmittedWriter,
  evaluateStorageWrite,
} from '@canopy/core-runtime/storage';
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

// CAN-9909 P4a: the seed directory's own shape only, with or without a root.
it('claims only the Codex seed directory shape for the seed row', () => {
  const seeds = join(ROOT, 'codex-reconstruction-seeds');
  const seedFile = join(seeds, 'v1', `${'a'.repeat(64)}.json`);
  const seedTemp = join(seeds, 'v1', `.${'a'.repeat(64)}.id-1.tmp`);
  for (const path of [seeds, join(seeds, 'v1'), seedFile, seedTemp]) {
    expect(admittedStorageRowForPath(path, ROOT)).toBe(
      'codex_reconstruction_seeds',
    );
    expect(admittedStorageRowForSyncWrite(path)).toBe(
      'codex_reconstruction_seeds',
    );
  }
  // A folder of the same name elsewhere keeps its own files' rows.
  const elsewhere = join(
    resolve('/volumes/codex-reconstruction-seeds/canopy'),
    'pipeline-local-metadata.json',
  );
  expect(admittedStorageRowForSyncWrite(elsewhere)).toBe(
    'pipeline_local_metadata',
  );
  for (const path of [
    join(seeds, 'v1', 'notes.json'),
    join(seeds, 'v2', `${'a'.repeat(64)}.json`),
    join(seeds, 'v1', 'nested', `${'a'.repeat(64)}.json`),
  ])
    expect(admittedStorageRowForPath(path, ROOT)).toBeUndefined();
});

// CAN-9909 W-a1': a worker folder's staged files only, with or without a root.
it('claims only the Claude worker runtime folder shape for the worker row', () => {
  const workers = join(ROOT, 'claude-workers');
  const folder = join(workers, '3b9f0a6e-1c2d-4e5f-8a7b-9c0d1e2f3a4b');
  for (const path of [
    workers,
    folder,
    join(folder, 'canopy-settings.json'),
    join(folder, 'canopy-mcp.json'),
    join(folder, 'canopy-hook-callback.cmd'),
    join(folder, 'transcript-cursor.json'),
    join(folder, '.transcript-cursor.json.id-1.tmp'),
    join(folder, 'bin', 'caffeinate'),
  ]) {
    expect(admittedStorageRowForPath(path, ROOT)).toBe('claude_worker_runtime');
    expect(admittedStorageRowForSyncWrite(path)).toBe('claude_worker_runtime');
  }
  // A folder of the same name elsewhere keeps its own files' rows.
  const elsewhere = join(
    resolve('/volumes/claude-workers/canopy'),
    'pipeline-local-metadata.json',
  );
  expect(admittedStorageRowForSyncWrite(elsewhere)).toBe(
    'pipeline_local_metadata',
  );
  for (const path of [
    join(folder, 'notes.txt'),
    join(folder, 'bin', 'other'),
    join(folder, 'nested', 'deeper', 'runtime.json'),
  ])
    expect(admittedStorageRowForPath(path, ROOT)).toBeUndefined();
});

// CAN-9909: a run generation's directory and its spool files only.
it('claims only the delegated command spool directory shape for the spool row', () => {
  const spools = join(ROOT, 'delegation-transcript-spools');
  const run = join(spools, '3b9f0a6e-1c2d-4e5f-8a7b-9c0d1e2f3a4b');
  for (const path of [
    spools,
    run,
    join(run, '.7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f.tmp'),
  ]) {
    expect(admittedStorageRowForPath(path, ROOT)).toBe(
      'delegation_transcript_spools',
    );
    expect(admittedStorageRowForSyncWrite(path)).toBe(
      'delegation_transcript_spools',
    );
  }
  // A folder of the same name elsewhere keeps its own files' rows.
  const elsewhere = join(
    resolve('/volumes/delegation-transcript-spools/canopy'),
    'pipeline-local-metadata.json',
  );
  expect(admittedStorageRowForSyncWrite(elsewhere)).toBe(
    'pipeline_local_metadata',
  );
  for (const path of [
    join(run, 'notes.txt'),
    join(run, '.7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f'),
    join(run, 'nested', '.7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f.tmp'),
  ])
    expect(admittedStorageRowForPath(path, ROOT)).toBeUndefined();
});

it('classifies delegation records by native segments, binding synchronous writes to the data root (CAN-9909 B4-0)', () => {
  const scope = join(ROOT, 'app-workspaces', 'p', 'worktree-data', 'w');
  const runs = join(scope, 'delegation', 'runs');
  expect(admittedStorageRowForPath(join(runs, 'id.json'), ROOT, SECURE)).toBe(
    'delegation_records',
  );
  // Under an explicit data root, a data-root file basename inside a valid
  // delegation directory falls through to delegation_records.
  expect(
    admittedStorageRowForPath(
      join(runs, 'turn-feedback-outbox.json'),
      ROOT,
      SECURE,
    ),
  ).toBe('delegation_records');
  for (const path of [
    join(runs, 'nested', 'id.json'),
    join(runs, '.json'),
    join(scope, 'delegation', 'notice-acks.json'),
    join(
      ROOT,
      'other',
      'workspaces',
      'p',
      'worktree-data',
      'w',
      'delegation',
      'runs',
    ),
  ])
    expect(admittedStorageRowForPath(path, ROOT, SECURE)).toBeUndefined();
  // On POSIX a backslash is a file name character, not a separator.
  if (sep === '/')
    expect(
      admittedStorageRowForPath(
        `${join(scope, 'delegation')}/runs\\summary.json`,
        ROOT,
        SECURE,
      ),
    ).toBeUndefined();
  // A root file's name there keeps its shape-only row.
  expect(
    admittedStorageRowForSyncWrite(
      join(
        tmpdir(),
        'x',
        'workspaces',
        'p',
        'worktree-data',
        'w',
        'delegation',
        'runs',
        'preferences.json',
      ),
    ),
  ).toBe('preferences');
  // A checkout file shaped like a record is not fenced by the shared writer.
  const checkout = join(
    tmpdir(),
    'checkout',
    'workspaces',
    'p',
    'worktree-data',
  );
  expect(
    admittedStorageRowForSyncWrite(
      join(checkout, 'w', 'delegation', 'runs', 'id.json'),
    ),
  ).toBeUndefined();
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

// CAN-9905 LG-2a: the daemon's Ledger store custody alone writes these.
it('guards the Ledger store and journals under <data>/ledger only, admitting only the daemon custody', () => {
  const CUSTODY = 'packages/core-runtime/src/node/ledger/store-custody.ts';
  for (const [tail, row] of [
    ['ledger/ledger.sqlite', 'ledger_database'],
    ['ledger/guest-rebind-intents.json', 'ledger_guest_rebind_intents'],
    ['ledger/lifecycle-intents.json', 'ledger_lifecycle_intents'],
  ] as const) {
    const target = join(ROOT, tail);
    expect(isAdmittedStorageCandidate(target)).toBe(true);
    expect(admittedStorageRowForPath(target, ROOT)).toBe(row);
    expect(admittedStorageRowForPath(target, null)).toBe(row);
    expect(
      admittedStorageRowForPath(target, join(ROOT, 'another-root')),
    ).toBeUndefined();
    expect(() => writeFileAtomicallySync(target, '{}')).toThrow(
      new RegExp(`${row}.*unadmitted_writer`),
    );
    expect(() =>
      writeFileAtomicallySync(target, '{}', {
        admittedWriter: {
          namespace: row,
          writer: 'electron_main',
          module: CUSTODY,
        },
      }),
    ).toThrow(/daemon_owned/);
    expect(evaluateStorageWrite(row, 'daemon', STORAGE_OWNERSHIP)).toEqual({
      allowed: true,
    });
  }
  for (const tail of [
    'ledger.sqlite',
    'lifecycle-intents.json',
    'ledger/session-end-intents.json',
    'ledger/ledger.sqlite-wal',
    'ledger/lifecycle-intents.json.corrupt-2026-12-14',
    'ledger/.lifecycle-intents.json.1.id-1.tmp',
    'ledger/nested/ledger.sqlite',
    'other/ledger/ledger.sqlite',
    'operations/operation-ledger.sqlite',
  ])
    expect(admittedStorageRowForPath(join(ROOT, tail), ROOT)).toBeUndefined();
});

it('refuses unadmitted synchronous writes to the personal organization upgrade journal', () => {
  const target = join(ROOT, 'personal-organization-upgrade.json');
  expect(admittedStorageRowForSyncWrite(target)).toBe(
    'personal_organization_upgrade',
  );
  expect(() => writeFileAtomicallySync(target, '{}')).toThrow(
    /personal_organization_upgrade.*unadmitted_writer/,
  );
});

it('refuses unadmitted synchronous writes to the shared multi-repo creations folder', () => {
  const target = join(ROOT, 'org-shared-multi-repo-creations');
  expect(admittedStorageRowForSyncWrite(target)).toBe(
    'org_shared_multi_repo_creations',
  );
  expect(() => writeFileAtomicallySync(target, '{}')).toThrow(
    /org_shared_multi_repo_creations.*unadmitted_writer/,
  );
});

// CAN-9910: core-daemon's script-actions service alone writes these two files.
it('guards script-actions and script-aliases paths without claiming app-workspaces or nested files', () => {
  for (const [tail, row] of [
    ['script-aliases.json', 'personal_script_aliases'],
    ['Script-Aliases.json', 'personal_script_aliases'],
    ['workspaces/id-1/script-actions.json', 'script_action_preferences'],
    ['Workspaces/ID-1/Script-Actions.json', 'script_action_preferences'],
  ] as const) {
    const target = join(ROOT, tail);
    expect(isAdmittedStorageCandidate(target)).toBe(true);
    expect(admittedStorageRowForPath(target, ROOT)).toBe(row);
    expect(admittedStorageRowForPath(target, null)).toBe(row);
    expect(
      admittedStorageRowForPath(target, join(ROOT, 'another-root')),
    ).toBeUndefined();
    expect(() => writeFileAtomicallySync(target, '{}')).toThrow(
      new RegExp(`${row}.*unadmitted_writer`),
    );
  }
  for (const tail of [
    'script-actions.json',
    'workspaces/script-actions.json',
    'workspaces/id-1/unowned/script-actions.json',
    'app-workspaces/id-1/script-actions.json',
    'other/workspaces/id-1/script-actions.json',
    'other/script-aliases.json',
  ]) {
    expect(admittedStorageRowForPath(join(ROOT, tail), ROOT)).toBeUndefined();
  }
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

  it('CAN-9910 Bot usage admits the daemon alongside main without transferring ownership', async () => {
    const usage = {
      ...STORE,
      writer: 'daemon',
      module: 'packages/memory-store/src/usage.ts',
    } as const;
    for (const os of ['darwin', 'linux', 'win32'] as const) {
      expect(
        evaluateDaemonStorageWrite(STORE.namespace, STORAGE_OWNERSHIP, os),
      ).toEqual({ allowed: true });
      expect(
        evaluateStorageWrite(STORE.namespace, 'daemon', STORAGE_OWNERSHIP, os),
      ).toEqual({ allowed: false, reason: 'unlisted_writer' });
      expect(
        evaluateAdmittedWriter(
          STORE.namespace,
          'daemon',
          usage.module,
          STORAGE_OWNERSHIP,
          os,
        ),
      ).toEqual({ allowed: true });
      expect(
        evaluateAdmittedWriter(
          STORE.namespace,
          'daemon',
          'other/module',
          STORAGE_OWNERSHIP,
          os,
        ),
      ).toEqual({ allowed: false, reason: 'unadmitted_writer' });
    }
    const file = join(data, 'bots', 'id-1', 'memory', 'usage.json');
    await writeFileAtomically(file, '{}', { admittedWriter: usage });
    expect(readFileSync(file, 'utf8')).toBe('{}');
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

describe('Collection store paths (CAN-9911)', () => {
  const ADMITTED_STORE_MODULE =
    'packages/core-runtime/src/node/catalog/collection-store.ts';
  let base = '';
  let data = '';
  const saved = {
    data: process.env.CANOPY_DATA_DIR,
    secure: process.env.CANOPY_SECURE_DATA_DIR,
  };

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'collections-admission-')));
    data = join(base, 'data');
    mkdirSync(join(data, 'collections'), { recursive: true });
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

  it('does not refuse checkout collections files outside the registered data root', async () => {
    const checkoutCollections = join(base, 'checkout', 'collections');
    mkdirSync(checkoutCollections, { recursive: true });
    const checkoutIndex = join(checkoutCollections, 'index.json');
    const checkoutConfig = join(checkoutCollections, 'collection-astro.json');

    expect(admittedStorageRowForSyncWrite(checkoutCollections)).toBeUndefined();
    expect(admittedStorageRowForSyncWrite(checkoutIndex)).toBeUndefined();
    expect(admittedStorageRowForSyncWrite(checkoutConfig)).toBeUndefined();

    writeFileAtomicallySync(checkoutIndex, '{"astro":true}');
    expect(readFileSync(checkoutIndex, 'utf8')).toBe('{"astro":true}');
    writeFileAtomicallySync(checkoutConfig, '{"items":[]}');
    expect(readFileSync(checkoutConfig, 'utf8')).toBe('{"items":[]}');

    await writeFileAtomically(checkoutIndex, '{"astro":"async"}');
    expect(readFileSync(checkoutIndex, 'utf8')).toBe('{"astro":"async"}');
    await writeFileAtomically(checkoutConfig, '{"items":["async"]}');
    expect(readFileSync(checkoutConfig, 'utf8')).toBe('{"items":["async"]}');

    // Nested `collections` paths under the data root are not store paths.
    for (const nested of [
      join(data, 'other', 'collections', 'index.json'),
      join(data, 'other', 'collections', 'collection-id-1.json'),
      join(data, 'collections', 'nested', 'index.json'),
      join(data, 'collections', 'nested', 'collection-id-1.json'),
    ]) {
      expect(admittedStorageRowForPath(nested, data)).toBeUndefined();
      expect(admittedStorageRowForSyncWrite(nested)).toBeUndefined();
    }
  });

  it('binds registered data root collections paths and refuses non-admitted writers', async () => {
    const dataRootDir = join(data, 'collections');
    const dataIndex = join(dataRootDir, 'index.json');
    const dataConfig = join(dataRootDir, 'collection-id-1.json');

    expect(admittedStorageRowForSyncWrite(dataRootDir)).toBe(
      'collections_root',
    );
    expect(admittedStorageRowForSyncWrite(dataIndex)).toBe('collections_index');
    expect(admittedStorageRowForSyncWrite(dataConfig)).toBe(
      'collection_configs',
    );

    expect(() => writeFileAtomicallySync(dataRootDir, '{}')).toThrow(
      /collections_root.*unadmitted_writer/,
    );
    expect(() => writeFileAtomicallySync(dataIndex, '{}')).toThrow(
      /collections_index.*unadmitted_writer/,
    );
    expect(() => writeFileAtomicallySync(dataConfig, '{}')).toThrow(
      /collection_configs.*unadmitted_writer/,
    );
    await expect(writeFileAtomically(dataIndex, '{}')).rejects.toThrow(
      /collections_index.*unadmitted_writer/,
    );
    await expect(writeFileAtomically(dataConfig, '{}')).rejects.toThrow(
      /collection_configs.*unadmitted_writer/,
    );

    // Daemon-owned since CAN-10233: the daemon still needs the admitted
    // store module, and Electron main is refused whatever module it names.
    const nonAdmittedIndex = {
      namespace: 'collections_index',
      writer: 'daemon',
      module: 'main/collections/not-admitted',
    } as const;
    const nonAdmittedConfig = {
      namespace: 'collection_configs',
      writer: 'electron_main',
      module: ADMITTED_STORE_MODULE,
    } as const;
    expect(() =>
      writeFileAtomicallySync(dataIndex, '{}', {
        admittedWriter: nonAdmittedIndex,
      }),
    ).toThrow(/collections_index.*unadmitted_writer/);
    await expect(
      writeFileAtomically(dataIndex, '{}', {
        admittedWriter: nonAdmittedIndex,
      }),
    ).rejects.toThrow(/collections_index.*unadmitted_writer/);
    expect(() =>
      writeFileAtomicallySync(dataConfig, '{}', {
        admittedWriter: nonAdmittedConfig,
      }),
    ).toThrow(/collection_configs.*daemon_owned/);
    await expect(
      writeFileAtomically(dataConfig, '{}', {
        admittedWriter: nonAdmittedConfig,
      }),
    ).rejects.toThrow(/collection_configs.*daemon_owned/);

    expect(existsSync(dataIndex)).toBe(false);
    expect(existsSync(dataConfig)).toBe(false);

    await writeFileAtomically(dataConfig, '{"version":2}', {
      admittedWriter: {
        namespace: 'collection_configs',
        writer: 'daemon',
        module: ADMITTED_STORE_MODULE,
      },
    });
    expect(readFileSync(dataConfig, 'utf8')).toBe('{"version":2}');

    // Before canopy-paths registers a root, the sync writer stays unfenced.
    jest.isolateModules(() => {
      const fresh = jest.requireActual<{
        admittedStorageRowForSyncWrite: typeof admittedStorageRowForSyncWrite;
      }>('@canopy/execution-engine/node/lib/admitted-storage-paths');
      expect(fresh.admittedStorageRowForSyncWrite(dataRootDir)).toBeUndefined();
      expect(fresh.admittedStorageRowForSyncWrite(dataIndex)).toBeUndefined();
      expect(fresh.admittedStorageRowForSyncWrite(dataConfig)).toBeUndefined();
    });
  });
});

describe('Labs store paths (CAN-9905 follow-up A)', () => {
  const LABS_STORE = 'packages/core-runtime/src/node/labs/store.ts';
  const FILES = [
    ['labs-experiments/choices.json', 'labs_experiment_choices'],
    ['labs-experiments/pending-sync.json', 'labs_experiment_pending_sync'],
    [
      'feature-flags/labs-experiments-cache.json',
      'labs_experiment_availability_cache',
    ],
  ] as const;
  let base = '';
  let data = '';
  const saved = {
    data: process.env.CANOPY_DATA_DIR,
    secure: process.env.CANOPY_SECURE_DATA_DIR,
  };
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'labs-admission-')));
    data = join(base, 'data');
    for (const dir of ['labs-experiments', 'feature-flags'])
      mkdirSync(join(data, dir), { recursive: true });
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

  it('classifies the three files case-insensitively, and nothing beside them', () => {
    for (const [tail, row] of FILES) {
      const upper = tail
        .split('/')
        .map((part) => part[0]?.toUpperCase() + part.slice(1))
        .join('/');
      for (const spelling of [tail, upper]) {
        const target = join(ROOT, spelling);
        expect(isAdmittedStorageCandidate(target)).toBe(true);
        expect(admittedStorageRowForPath(target, ROOT)).toBe(row);
        expect(admittedStorageRowForPath(target, null)).toBe(row);
      }
    }
    for (const tail of [
      'choices.json',
      'other/choices.json',
      'labs-experiments/unowned/choices.json',
      'labs-experiments/choices.json.tmp',
      'labs-experiments/labs-experiments-cache.json',
      'feature-flags/choices.json',
      'feature-flags/pending-sync.json',
      'pending-sync.json',
    ])
      expect(admittedStorageRowForPath(join(ROOT, tail), ROOT)).toBeUndefined();
  });

  it('refuses shared-writer writes without the core-runtime store claim, and admits that claim', async () => {
    for (const [tail, namespace] of FILES) {
      const file = join(data, tail);
      expect(() => writeFileAtomicallySync(file, '{}')).toThrow(
        new RegExp(`${namespace}.*unadmitted_writer`),
      );
      await expect(writeFileAtomically(file, '{}')).rejects.toThrow(
        new RegExp(`${namespace}.*unadmitted_writer`),
      );
      // The old core-daemon service module and Electron main are not admitted.
      await expect(
        writeFileAtomically(file, '{}', {
          admittedWriter: {
            namespace,
            writer: 'daemon',
            module: 'apps/core-daemon/src/labs-experiments-service.ts',
          },
        }),
      ).rejects.toThrow(/unadmitted_writer/);
      await expect(
        writeFileAtomically(file, '{}', {
          admittedWriter: {
            namespace,
            writer: 'electron_main',
            module: LABS_STORE,
          },
        }),
      ).rejects.toThrow(/daemon_owned/);
      expect(existsSync(file)).toBe(false);
      await writeFileAtomically(file, '{"version":1}', {
        admittedWriter: { namespace, writer: 'daemon', module: LABS_STORE },
      });
      expect(readFileSync(file, 'utf8')).toBe('{"version":1}');
    }
  });
});

describe('Turn feedback outbox paths (CAN-9905)', () => {
  const OUTBOX_STORE =
    'packages/core-runtime/src/node/feedback/turn-feedback-outbox.ts';
  const OUTBOX_FILES = [
    'turn-feedback-outbox.json',
    '.turn-feedback-outbox.json.id-1.tmp',
  ] as const;
  let base = '';
  let data = '';
  const saved = {
    data: process.env.CANOPY_DATA_DIR,
    secure: process.env.CANOPY_SECURE_DATA_DIR,
  };

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'feedback-outbox-')));
    data = join(base, 'data');
    mkdirSync(data, { recursive: true });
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

  it('binds synchronous writes to the registered data root without fencing unrelated checkout files', async () => {
    const checkout = join(base, 'checkout');
    mkdirSync(checkout, { recursive: true });

    for (const name of OUTBOX_FILES) {
      const checkoutFile = join(checkout, name);
      expect(admittedStorageRowForSyncWrite(checkoutFile)).toBeUndefined();
      writeFileAtomicallySync(checkoutFile, '{"checkout":true}');
      expect(readFileSync(checkoutFile, 'utf8')).toBe('{"checkout":true}');
      await writeFileAtomically(checkoutFile, '{"checkout":"async"}');
      expect(readFileSync(checkoutFile, 'utf8')).toBe('{"checkout":"async"}');

      const dataFile = join(data, name);
      expect(admittedStorageRowForSyncWrite(dataFile)).toBe(
        'turn_feedback_outbox',
      );
      expect(() => writeFileAtomicallySync(dataFile, '{}')).toThrow(
        /turn_feedback_outbox.*unadmitted_writer/,
      );
      await expect(writeFileAtomically(dataFile, '{}')).rejects.toThrow(
        /turn_feedback_outbox.*unadmitted_writer/,
      );
      expect(() =>
        writeFileAtomicallySync(dataFile, '{}', {
          admittedWriter: {
            namespace: 'turn_feedback_outbox',
            writer: 'electron_main',
            module: OUTBOX_STORE,
          },
        }),
      ).toThrow(/turn_feedback_outbox.*daemon_owned/);
      expect(existsSync(dataFile)).toBe(false);

      await writeFileAtomically(dataFile, '{"version":1,"entries":[]}', {
        admittedWriter: {
          namespace: 'turn_feedback_outbox',
          writer: 'daemon',
          module: OUTBOX_STORE,
        },
      });
      expect(readFileSync(dataFile, 'utf8')).toBe('{"version":1,"entries":[]}');
    }

    // Inside a valid delegation directory under the data root, the outbox
    // basename falls through to delegation_records for sync writes too.
    expect(
      admittedStorageRowForSyncWrite(
        join(
          data,
          'app-workspaces',
          'p',
          'worktree-data',
          'w',
          'delegation',
          'runs',
          'turn-feedback-outbox.json',
        ),
      ),
    ).toBe('delegation_records');

    // Before canopy-paths registers a root, the sync writer stays unfenced.
    jest.isolateModules(() => {
      const fresh = jest.requireActual<{
        admittedStorageRowForSyncWrite: typeof admittedStorageRowForSyncWrite;
      }>('@canopy/execution-engine/node/lib/admitted-storage-paths');
      for (const name of OUTBOX_FILES)
        expect(
          fresh.admittedStorageRowForSyncWrite(join(data, name)),
        ).toBeUndefined();
    });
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

  // The compiled rows without any agent host row, so each fixture names
  // every agent host row exactly once, before and after the flip.
  const OTHER_ROWS: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP.filter(
    (entry) => !(AGENT_HOST_NAMESPACES as readonly string[]).includes(entry.id),
  );

  const ALL_DAEMON: readonly StorageOwnershipRow[] = [
    ...OTHER_ROWS,
    ...AGENT_HOST_NAMESPACES.map((namespace) => row(namespace, 'daemon')),
  ];

  const MIXED: readonly (readonly [string, readonly StorageOwnershipRow[]])[] =
    AGENT_HOST_NAMESPACES.flatMap((namespace) => [
      [
        `${namespace} legacy`,
        [
          ...OTHER_ROWS,
          ...AGENT_HOST_NAMESPACES.map((other) =>
            row(other, other === namespace ? 'legacy' : 'daemon'),
          ),
        ],
      ] as const,
      [
        `${namespace} missing`,
        [
          ...OTHER_ROWS,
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

  /*
   * CAN-7085: the rows the census admits for the flip, and the shapes it
   * refuses. Any row that is offline, duplicated or legacy (even one that
   * lists the daemon) keeps every chat in process on both sides.
   */
  describe('hosting', () => {
    const [first] = AGENT_HOST_NAMESPACES;
    const flipped = (
      change: (row: StorageOwnershipRow) => StorageOwnershipRow,
    ): readonly StorageOwnershipRow[] => [
      ...OTHER_ROWS,
      ...AGENT_HOST_NAMESPACES.map((namespace) =>
        namespace === first
          ? change(row(namespace, 'daemon'))
          : row(namespace, 'daemon'),
      ),
    ];
    const DAEMON_WRITER = flipped((entry) => entry).map((entry) =>
      (AGENT_HOST_NAMESPACES as readonly string[]).includes(entry.id)
        ? { ...entry, currentWriters: ['daemon'] as const }
        : entry,
    );

    // CAN-9909 Proposal S: only the PID rows, the Codex seeds (P4a), the
    // Claude worker runtime folders (W-a1'), since CAN-9911 Option A the
    // generated chat plugin folders, and the delegated command output
    // spools (CAN-9909) flip ahead of the others, with the daemon their
    // only writer; hosting still needs every row. CAN-6995 Path 2: the chat
    // rows are compiled legacy with Electron main as a current writer, and
    // the main-owned delegation rows never list the daemon.
    it('keeps compiled agent host rows unflipped except the early-flipped PID, Codex seed, Claude worker runtime, chat plugin and command spool rows (the chat and delegation rows are legacy)', () => {
      const pidRow = (id: string): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 2,
        backupPolicy: 'none',
        admittedWriters: [
          'packages/core-runtime/src/node/agent/process-pid-files.ts',
        ],
      });
      expect(
        STORAGE_OWNERSHIP.filter((entry) =>
          (AGENT_HOST_NAMESPACES as readonly string[]).includes(entry.id),
        ),
      ).toEqual([
        {
          id: 'chat_history_legacy',
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
          schemaVersion: 1,
          backupPolicy: 'none',
        },
        {
          id: 'chat_import_staging',
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
          schemaVersion: 'none',
          backupPolicy: 'none',
        },
        {
          id: 'chat_plugins',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 'none',
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/catalog/chat-plugins/chat-plugin-store.ts',
          ],
        },
        {
          id: 'chat_search_index',
          transitionOwner: 'legacy',
          currentWriters: ['daemon', 'electron_main'],
          schemaVersion: 12,
          backupPolicy: 'none',
        },
        {
          id: 'chat_storage_manifests',
          transitionOwner: 'legacy',
          currentWriters: ['daemon', 'electron_main'],
          schemaVersion: 1,
          backupPolicy: 'none',
        },
        {
          id: 'chat_storage_v2',
          transitionOwner: 'legacy',
          currentWriters: ['daemon', 'electron_main'],
          schemaVersion: 2,
          backupPolicy: 'none',
        },
        pidRow('claude_process_pids'),
        {
          id: 'claude_worker_runtime',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 'none',
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/agent/claude-worker-runtime-files.ts',
          ],
        },
        pidRow('codex_app_server_pids'),
        {
          id: 'codex_reconstruction_seeds',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 'none',
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/agent/providers/codex/reconstruction-seed-writer.ts',
          ],
        },
        // CAN-9909 B4-0: credits the daemon's guarded writer; still legacy.
        {
          id: 'delegation_records',
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
          schemaVersion: 'none',
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/agent/delegation-actor/run-storage.ts',
          ],
        },
        {
          id: 'delegation_startup_stream_repair_checkpoint',
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
          schemaVersion: 2,
          backupPolicy: 'none',
        },
        {
          id: 'delegation_transcript_spools',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 'none',
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/chat/storage/command-output-spools.ts',
          ],
        },
        // CAN-9909 (#15032): the durable resume queue.
        {
          id: 'resume_queue',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 1,
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/resume-queue/store.ts',
          ],
        },
        // CAN-9909: the usage-limited chats registry and its resume grants.
        {
          id: 'usage_limit_resume_authorizations',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 1,
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/chat/usage-limited-chats-store.ts',
          ],
        },
        {
          id: 'usage_limited_chats',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 1,
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/chat/usage-limited-chats-store.ts',
          ],
        },
        {
          id: 'workspace_derived',
          transitionOwner: 'legacy',
          currentWriters: ['daemon', 'electron_main'],
          schemaVersion: 'none',
          backupPolicy: 'none',
          admittedWriters: [
            'packages/core-runtime/src/node/workspace/cowork-derived-dir.ts',
          ],
        },
      ]);
      expect(isAgentDaemonHostingRequired()).toBe(false);
    });

    it('hosts in the daemon when every row names it as the writer', () => {
      expect(isAgentDaemonHostingRequired(DAEMON_WRITER)).toBe(true);
      expect(selectAgentHostRoute(DAEMON_WRITER)).toBe('daemon');
    });

    it.each([
      [
        'offline',
        (entry: StorageOwnershipRow): StorageOwnershipRow => ({
          ...entry,
          transitionOwner: 'offline' as const,
        }),
      ],
      [
        'legacy listing the daemon',
        (entry: StorageOwnershipRow): StorageOwnershipRow => ({
          ...entry,
          transitionOwner: 'legacy' as const,
          currentWriters: ['electron_main', 'daemon'] as const,
        }),
      ],
    ] as const)('stays in process when one row is %s', (_name, change) => {
      const rows = flipped(change);
      expect(isAgentDaemonHostingRequired(rows)).toBe(false);
      expect(selectAgentHostRoute(rows)).toBe('in_process');
    });

    it('stays in process when one row is duplicated', () => {
      const rows = [...ALL_DAEMON, row(first, 'daemon')];
      expect(isAgentDaemonHostingRequired(rows)).toBe(false);
      expect(selectAgentHostRoute(rows)).toBe('in_process');
    });
  });

  describe('writer authority', () => {
    const LEGACY_PRINCIPALS = [
      'electron_main',
      'desktop_cli',
      'renderer',
      'utility_process',
      'provider_native',
    ] as const;

    it.each(AGENT_HOST_NAMESPACES)(
      'enforces compiled pre-flip write admission on %s',
      (namespace) => {
        const rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP;
        // CAN-9909 Proposal S: the daemon alone writes the PID rows and,
        // since P4a, the Codex reconstruction seeds and, since W-a1', the
        // Claude worker runtime folders; since CAN-9911 Option A, the
        // generated chat plugin folders; and the delegated command spools.
        if (
          namespace === 'claude_process_pids' ||
          namespace === 'codex_app_server_pids' ||
          namespace === 'codex_reconstruction_seeds' ||
          namespace === 'claude_worker_runtime' ||
          // CAN-9909: the usage-limited chats registry, its grants, and the
          // durable resume queue (#15006, #15032).
          namespace === 'usage_limited_chats' ||
          namespace === 'usage_limit_resume_authorizations' ||
          namespace === 'resume_queue' ||
          namespace === 'chat_plugins' ||
          namespace === 'delegation_transcript_spools'
        ) {
          expect(evaluateStorageWrite(namespace, 'daemon', rows)).toEqual({
            allowed: true,
          });
          for (const writer of LEGACY_PRINCIPALS)
            expect(evaluateStorageWrite(namespace, writer, rows)).toEqual({
              allowed: false,
              reason: 'daemon_owned',
            });
          return;
        }
        // CAN-6995 (boss ruling 2a-3): the daemon-only bundle staging area
        // is not compiled until the flip.
        if (namespace === 'chat_bundle_staging') {
          for (const writer of ['electron_main', 'daemon'] as const)
            expect(evaluateStorageWrite(namespace, writer, rows)).toEqual({
              allowed: false,
              reason: 'unknown_namespace',
            });
          return;
        }
        // CAN-9909 B4-0 and CAN-6995 Path 2: every other agent host row is
        // compiled legacy, so the daemon's own write is refused and Electron
        // main writes it.
        expect(evaluateStorageWrite(namespace, 'daemon', rows)).toEqual({
          allowed: false,
          reason: 'unlisted_writer',
        });
        expect(evaluateStorageWrite(namespace, 'electron_main', rows)).toEqual({
          allowed: true,
        });
      },
    );

    it.each(AGENT_HOST_NAMESPACES)(
      'admits only the daemon to a flipped %s',
      (namespace) => {
        expect(evaluateStorageWrite(namespace, 'daemon', ALL_DAEMON)).toEqual({
          allowed: true,
        });
        for (const writer of LEGACY_PRINCIPALS)
          expect(evaluateStorageWrite(namespace, writer, ALL_DAEMON)).toEqual({
            allowed: false,
            reason: 'daemon_owned',
          });
      },
    );

    it('refuses Electron main with a typed error before it writes a flipped row', () => {
      const [namespace] = AGENT_HOST_NAMESPACES;
      expect(() =>
        assertStorageWriteAllowed(namespace, 'electron_main', ALL_DAEMON),
      ).toThrow(StorageWriteRefusedError);
      expect(() =>
        assertStorageWriteAllowed(namespace, 'electron_main', ALL_DAEMON),
      ).toThrow(
        `Storage write to ${namespace} by electron_main refused: daemon_owned`,
      );
    });

    it.each(MIXED)('decides each row on its own when %s', (_name, rows) => {
      for (const namespace of AGENT_HOST_NAMESPACES) {
        const owner = rows.find(
          (entry) => entry.id === namespace,
        )?.transitionOwner;
        const daemon = evaluateStorageWrite(namespace, 'daemon', rows);
        const electron = evaluateStorageWrite(namespace, 'electron_main', rows);
        if (owner === 'daemon') {
          expect(daemon).toEqual({ allowed: true });
          expect(electron).toEqual({ allowed: false, reason: 'daemon_owned' });
        } else if (owner === 'legacy') {
          expect(daemon).toEqual({ allowed: false, reason: 'unlisted_writer' });
          expect(electron).toEqual({ allowed: true });
        } else {
          expect(daemon).toEqual({
            allowed: false,
            reason: 'unknown_namespace',
          });
          expect(electron).toEqual({
            allowed: false,
            reason: 'unknown_namespace',
          });
        }
      }
    });
  });
});
