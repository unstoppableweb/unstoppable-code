// CAN-4484 golden: custom skill publication's local stores, qualified under
// their current owner, Electron main: the skills' share links, the
// cloud-copy consents and the custom skill save swap. It drives the real
// skill service and consent store on a data root the suite owns; only
// GitHub, the feature flags and logging are replaced. Each case starts a
// fresh module, as a restart does; a case that seeds a half-finished save
// reproduces what an exit leaves on disk.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { getDataDir, getPipelinePackagesDir } from '../../lib/paths';
import { computePipelinePackageDigestSync } from '@canopy/execution-engine/node/pipelines/package-contract';
import type {
  PipelinePackageManifestV1,
  PipelinePackageRef,
} from '@canopy/protocol/pipelines';
import type { CollectionConfig } from '@canopy/protocol/collections';
import type { SharedSkillDetail } from '@canopy/protocol/skills';
import type * as AtomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import type * as DamagedCopies from '@canopy/execution-engine/node/lib/damaged-copies';
import type * as FsPromises from 'node:fs/promises';
import type * as SkillMutations from '../skill-mutations';
import type * as NodeFs from 'node:fs';
import type * as InstallReceipts from '../../lib/resource-install-receipts';
import type * as LocalAtomicFile from '../../lib/atomic-file';
import type { PathLike as FsPathLike } from 'node:fs';
import type * as CloudClient from '../../canopy-cloud/client';
import type { AgentResourceActionRuntime } from '../../canopy-tools/resource-actions';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  CloudCopyConsent,
  CloudCopyConsentStore,
} from '../cloud-copy-consents';

jest.mock('../skill-discovery', () => ({
  getGitHubToken: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../../lib/http', () => ({
  httpsGetBuffer: (): Promise<Buffer> => Promise.reject(new Error('offline')),
  httpsGet: (): Promise<string> => Promise.reject(new Error('offline')),
}));
jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { isEnabled: () => boolean } => ({
    isEnabled: (): boolean => false,
  }),
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: jest.fn(),
  logMainProcessError: jest.fn(),
  logMainProcessInfo: jest.fn(),
}));

const skillsDir = (): string => join(getDataDir(), 'skills');
const linksPath = (): string => join(skillsDir(), '.share-links.json');
const consentsPath = (): string =>
  join(skillsDir(), '.cloud-copy-consents.json');

const remote = (remoteId: string): ShareRemoteMetadata => ({
  accountId: 'acct',
  remoteId,
  contentHash: `hash-${remoteId}`,
  shareScope: 'private',
  sharedAt: '2026-11-01T00:00:00.000Z',
});

const consent = (remoteId: string): CloudCopyConsent => ({
  accountId: 'acct',
  remoteId,
  keepInStep: true,
  consentedAt: '2026-11-01T00:00:00.000Z',
  selectedOptionalResourceIds: [],
  files: [],
  withheld: [],
});

/** Not valid UTF-8, so only a byte-for-byte copy keeps it. */
const DAMAGED_BYTES = Buffer.from([0x7b, 0xff, 0xfe, 0x00, 0x22, 0xc3]);

/** Valid JSON whose `field` string holds a byte that isn't valid UTF-8. */
function withInvalidByte(json: string, marker: string): Buffer {
  const [before, after] = json.split(marker);
  return Buffer.concat([
    Buffer.from(before ?? ''),
    Buffer.from([0xff]),
    Buffer.from(after ?? ''),
  ]);
}

function storedLinks(): unknown {
  return JSON.parse(fs.readFileSync(linksPath(), 'utf8'));
}

function storedLinkIds(): string[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(linksPath(), 'utf8'));
  return typeof parsed === 'object' && parsed !== null
    ? Object.keys(parsed)
    : [];
}

function setAside(file: string): string[] {
  return fs
    .readdirSync(skillsDir())
    .filter((name) => name.startsWith(`${file}.damaged-`));
}

async function customDir(): Promise<string> {
  const { getSourceDir, CUSTOM_SOURCE_ID } = await import('../paths');
  return getSourceDir(CUSTOM_SOURCE_ID);
}

async function customId(name: string): Promise<string> {
  const { CUSTOM_SOURCE_ID } = await import('../paths');
  return `${CUSTOM_SOURCE_ID}/${name}`;
}

async function seedCustomSkill(name: string, body = 'Body'): Promise<string> {
  const dir = join(await customDir(), name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n\n${body}\n`,
  );
  return dir;
}

/**
 * Another writer's folder in place of the one at `name`. The old folder stays
 * until the new one exists: Linux would otherwise hand the new one its freed
 * inode, and a birth time in the same clock tick, so it passed for the old.
 */
async function replaceWithOtherWriter(name: string): Promise<void> {
  const replaced = join(await customDir(), `${name}-replaced`);
  fs.renameSync(join(await customDir(), name), replaced);
  await seedCustomSkill(name, 'Other writer');
  fs.rmSync(replaced, { recursive: true });
}

/** The id part of a folder a save generates, as `randomUUID()` names it. */
const SEEDED_ID = '00000000-0000-4000-8000-000000000000';

/** What an exit between a save's two renames leaves: the old copy aside. */
async function seedMovedAside(
  oldName: string,
  committed = false,
): Promise<string> {
  const holder = join(await customDir(), `.canopy-skill-swap-${SEEDED_ID}`);
  fs.mkdirSync(holder, { recursive: true });
  if (committed) fs.mkdirSync(join(holder, '.committed'));
  const old = join(holder, oldName);
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(
    join(old, 'SKILL.md'),
    `---\nname: ${oldName}\ndescription: ${oldName} skill\n---\n\nOld\n`,
  );
  return holder;
}

async function listedNames(): Promise<string[]> {
  const { loadSkills } = await import('../skill-service');
  const listed = loadSkills();
  if (!listed.success || !listed.data) throw new Error(listed.error);
  return listed.data.map((skill) => skill.name).sort();
}

const save = async (
  name: string,
  originalName?: string,
): Promise<{ success: boolean }> => {
  const { saveCustomSkill } = await import('../skill-service');
  return saveCustomSkill({
    name,
    description: `${name} skill`,
    body: 'New',
    ...(originalName ? { originalName } : {}),
  });
};

/**
 * Turns resource contexts on and binds `from` to a cloud install receipt,
 * as an installed shared skill has. Returns the receipts file and its bytes.
 */
function seedInstallReceipt(from: string): {
  receipts: string;
  before: object;
} {
  const receipts = join(getDataDir(), 'resource-install-receipts.json');
  const before = {
    version: 1,
    byAccount: {
      acct: [
        {
          localResourceIds: [from, 'custom:app/gone'],
          uninstalledLocalResourceIds: ['custom:app/gone'],
          localResourceRoles: { [from]: 'primary' },
          family: 'skills',
          remoteId: 'rs',
          shareScope: 'private',
          ownerContext: { kind: 'personal' },
          hash: 'h',
          authorizedAt: '2026-11-01T00:00:00.000Z',
        },
      ],
    },
  };
  fs.writeFileSync(receipts, JSON.stringify(before));
  jest.doMock('../resource-lanes', (): object => ({
    ...jest.requireActual<object>('../resource-lanes'),
    skillResourceContextEnabled: (): boolean => true,
    assertSkillContext: (): Promise<void> => Promise.resolve(),
  }));
  jest.doMock('../../lib/canopy-cloud-account-store', (): object => ({
    ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
    readCanopyCloudAccountWithStatus: (): Promise<object> =>
      Promise.resolve({ status: 'ok', entry: { account: { id: 'acct' } } }),
  }));
  jest.doMock('../canopy-server-client', (): object => ({
    ...jest.requireActual<object>('../canopy-server-client'),
    getSharedSkill: (): Promise<object> =>
      Promise.resolve({ owner: { type: 'user', id: 'u', name: null } }),
  }));
  return { receipts, before };
}

/** The aliases the seeded receipt (remote `rs`) holds, as stored. */
function receiptAliases(receipts: string): string[] {
  const file: unknown = JSON.parse(fs.readFileSync(receipts, 'utf8'));
  const rows: unknown[] =
    typeof file === 'object' &&
    file !== null &&
    'byAccount' in file &&
    typeof file.byAccount === 'object' &&
    file.byAccount !== null
      ? Object.values(file.byAccount).flat()
      : [];
  return rows.flatMap((row) =>
    typeof row === 'object' &&
    row !== null &&
    'remoteId' in row &&
    row.remoteId === 'rs' &&
    'localResourceIds' in row &&
    Array.isArray(row.localResourceIds)
      ? row.localResourceIds.filter(
          (id): id is string => typeof id === 'string',
        )
      : [],
  );
}

/** Sets a field of the stored receipt, as a later update would. */
function setReceiptField(receipts: string, field: string, value: string): void {
  const text = fs.readFileSync(receipts, 'utf8');
  fs.writeFileSync(
    receipts,
    JSON.stringify(
      JSON.parse(text, (key: string, stored: unknown) =>
        key === field ? value : stored,
      ),
    ),
  );
}

/** A field of the stored receipt. */
function receiptField(receipts: string, field: string): unknown {
  let found: unknown;
  JSON.parse(
    fs.readFileSync(receipts, 'utf8'),
    (key: string, value: unknown) => {
      if (key === field) found = value;
      return value;
    },
  );
  return found;
}

/** Another remote's receipt row in the same account, its alias kept after an uninstall. */
const foreignRow = (alias: string): object => ({
  localResourceIds: [alias],
  uninstalledLocalResourceIds: [alias],
  family: 'skills',
  remoteId: 'rf',
  shareScope: 'private',
  ownerContext: { kind: 'personal' },
  hash: 'hf',
  authorizedAt: '2026-11-01T00:00:00.000Z',
});

/** The stored receipt rows by account. */
function receiptRows(receipts: string): Record<string, unknown[]> {
  const file: unknown = JSON.parse(fs.readFileSync(receipts, 'utf8'));
  if (
    typeof file !== 'object' ||
    file === null ||
    !('byAccount' in file) ||
    typeof file.byAccount !== 'object' ||
    file.byAccount === null
  )
    throw new Error('Unexpected receipts file');
  return Object.fromEntries(
    Object.entries(file.byAccount).map(([id, rows]) => [
      id,
      Array.isArray(rows) ? rows : [],
    ]),
  );
}

/** Rewrites the stored receipts by account, as another install's write would. */
function editReceipts(
  receipts: string,
  edit: (byAccount: Record<string, unknown[]>) => void,
): void {
  const byAccount = receiptRows(receipts);
  edit(byAccount);
  fs.writeFileSync(receipts, JSON.stringify({ version: 1, byAccount }));
}

/** The seeded receipt (remote `rs`) also keeps `alias` as a removed alias. */
function addRemovedAlias(receipts: string, alias: string): void {
  const list = (value: unknown): unknown[] =>
    Array.isArray(value) ? value : [];
  editReceipts(receipts, (byAccount) => {
    byAccount.acct = (byAccount.acct ?? []).map((row) =>
      typeof row === 'object' &&
      row !== null &&
      'localResourceIds' in row &&
      'uninstalledLocalResourceIds' in row
        ? {
            ...row,
            localResourceIds: [...list(row.localResourceIds), alias],
            uninstalledLocalResourceIds: [
              ...list(row.uninstalledLocalResourceIds),
              alias,
            ],
          }
        : row,
    );
  });
}

/** The seeded receipt marks `alias` removed, as an uninstall of it does. */
function markRemoved(receipts: string, alias: string): void {
  const list = (value: unknown): unknown[] =>
    Array.isArray(value) ? value : [];
  editReceipts(receipts, (byAccount) => {
    byAccount.acct = (byAccount.acct ?? []).map((row) =>
      typeof row === 'object' && row !== null
        ? {
            ...row,
            uninstalledLocalResourceIds: [
              ...list(
                'uninstalledLocalResourceIds' in row
                  ? row.uninstalledLocalResourceIds
                  : [],
              ),
              alias,
            ],
          }
        : row,
    );
  });
}

/** Sets the seeded receipt's per-copy hash for `alias`. */
function setPerCopyHash(receipts: string, alias: string, hash: string): void {
  editReceipts(receipts, (byAccount) => {
    byAccount.acct = (byAccount.acct ?? []).map((row) =>
      typeof row === 'object' && row !== null
        ? {
            ...row,
            localContentHashes: {
              ...('localContentHashes' in row &&
              typeof row.localContentHashes === 'object' &&
              row.localContentHashes !== null
                ? row.localContentHashes
                : {}),
              [alias]: hash,
            },
          }
        : row,
    );
  });
}

/** The seeded receipt's per-copy hash for `alias`. */
function perCopyHash(receipts: string, alias: string): unknown {
  const [row] = receiptRows(receipts).acct ?? [];
  if (
    typeof row !== 'object' ||
    row === null ||
    !('localContentHashes' in row) ||
    typeof row.localContentHashes !== 'object' ||
    row.localContentHashes === null
  )
    return undefined;
  const hashes: [string, unknown][] = Object.entries(row.localContentHashes);
  return hashes.find(([id]) => id === alias)?.[1];
}

/**
 * What an exit leaves once a rename's restore put the old copy back but
 * didn't reconcile: the swap holds only its intent and claim record, and
 * `link` still names the new name. Returns the restored folder.
 */
async function seedRestoredRename(link: ShareRemoteMetadata): Promise<string> {
  const restored = await seedCustomSkill('a', 'Old');
  const { dev, ino, birthtimeNs } = fs.lstatSync(restored, { bigint: true });
  const holder = join(await customDir(), `.canopy-skill-swap-${SEEDED_ID}`);
  fs.mkdirSync(holder);
  fs.writeFileSync(join(holder, '.claimed'), `${dev}:${ino}:${birthtimeNs}`);
  fs.writeFileSync(
    join(holder, '.origin'),
    JSON.stringify({
      version: 1,
      from: 'a',
      to: 'b',
      stage: '0:0',
      link: { remote: remote('ra'), previousDestination: null },
      receipt: null,
    }),
  );
  fs.writeFileSync(
    linksPath(),
    JSON.stringify({ [await customId('b')]: link }),
  );
  return restored;
}

/** Folders a recovery or rollback kept aside for a person. */
/** Swaps recovery hasn't settled. */
async function swapsLeft(): Promise<string[]> {
  return fs
    .readdirSync(await customDir())
    .filter((name) => name.startsWith('.canopy-skill-swap-'));
}
async function keptAside(): Promise<string[]> {
  return fs
    .readdirSync(await customDir())
    .filter((name) => name.startsWith('.canopy-skill-kept-'));
}

/**
 * Runs recovery once with the process exiting on a move into `destination`
 * after `moved` entries got there, as a restore cut short after its claim
 * leaves things.
 */
async function interruptRestoreAt(
  destination: string,
  moved = 0,
): Promise<void> {
  let exited = false;
  let moves = 0;
  jest.doMock('node:fs/promises', (): object => {
    const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
    const alive = (): void => {
      if (exited) throw new Error('the process exited');
    };
    return {
      ...actual,
      mkdir: async (
        ...args: Parameters<typeof actual.mkdir>
      ): Promise<string | undefined> => {
        alive();
        return actual.mkdir(...args);
      },
      rmdir: async (
        ...args: Parameters<typeof actual.rmdir>
      ): Promise<void> => {
        alive();
        await actual.rmdir(...args);
      },
      rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
        alive();
        if (dirname(String(to)) === destination && moves++ === moved) {
          exited = true;
          throw new Error('the process exited');
        }
        await actual.rename(from, to);
      },
    };
  });
  await listedNames();
  const { runSkillMutation } = await import('../skill-mutations');
  await runSkillMutation(() => Promise.resolve());
  expect(exited).toBe(true);
  jest.dontMock('node:fs/promises');
  jest.resetModules();
}

/** Runs the recovery a listing queues, and waits for it. */
async function recoverNow(): Promise<void> {
  await listedNames();
  const { runSkillMutation } = await import('../skill-mutations');
  await runSkillMutation(() => Promise.resolve());
}

/** The share link the production listing attaches to each skill. */
async function listedRemotes(): Promise<Record<string, unknown>> {
  const { loadSkills } = await import('../skill-service');
  const listed = loadSkills();
  if (!listed.success || !listed.data) throw new Error(listed.error);
  return Object.fromEntries(
    listed.data.map((skill) => [skill.name, skill.remote ?? null]),
  );
}

/** Records the durable option of every atomic write to a matching path. */
function recordDurableWrites(matches: (path: string) => boolean): boolean[] {
  const durable: boolean[] = [];
  jest.doMock(
    '@canopy/execution-engine/node/lib/atomic-file',
    (): typeof AtomicFile => {
      const actual = jest.requireActual<typeof AtomicFile>(
        '@canopy/execution-engine/node/lib/atomic-file',
      );
      return {
        ...actual,
        writeFileAtomicallySync: (
          ...args: Parameters<typeof actual.writeFileAtomicallySync>
        ): void => {
          if (matches(String(args[0]))) durable.push(args[2]?.durable === true);
          actual.writeFileAtomicallySync(...args);
        },
      };
    },
  );
  return durable;
}

/** The store's next read of `target` fails with EIO; later reads succeed. */
function failNextRead(target: () => string): void {
  let failed = false;
  jest.doMock('node:fs', (): object => {
    const actual = jest.requireActual<typeof fs>('node:fs');
    const readFileSync = (
      ...args: Parameters<typeof actual.readFileSync>
    ): string | Buffer => {
      if (!failed && String(args[0]) === target()) {
        failed = true;
        throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      }
      return actual.readFileSync(...args);
    };
    return { ...actual, readFileSync };
  });
}

/** Rewrites `target` just before its damaged copy is named. */
function changeBeforeCopy(target: () => string, bytes: Buffer): void {
  jest.doMock(
    '@canopy/execution-engine/node/lib/damaged-copies',
    (): typeof DamagedCopies => {
      const actual = jest.requireActual<typeof DamagedCopies>(
        '@canopy/execution-engine/node/lib/damaged-copies',
      );
      return {
        ...actual,
        damagedCopyPath: (...args): string => {
          if (args[0] === target()) fs.writeFileSync(target(), bytes);
          return actual.damagedCopyPath(...args);
        },
      };
    },
  );
}

// Own the data roots: never seed or delete files in an inherited directory.
const inheritedDirs = {
  CANOPY_DATA_DIR: process.env.CANOPY_DATA_DIR,
  CANOPY_SECURE_DATA_DIR: process.env.CANOPY_SECURE_DATA_DIR,
};
// Shared across reloads to cut per-case load time; no case mocks inside them.
const sharedBarrels = [
  '@canopy/core-runtime',
  '@canopy/core-platform',
  '@canopy/protocol/canopy-core',
];
const sharedCopies = new Map<string, object>();
let ownedRoot = '';
beforeAll(() => {
  for (const name of sharedBarrels)
    sharedCopies.set(name, jest.requireActual<object>(name));
  ownedRoot = fs.mkdtempSync(join(tmpdir(), 'can-4484-'));
  process.env.CANOPY_DATA_DIR = join(ownedRoot, 'data');
  process.env.CANOPY_SECURE_DATA_DIR = join(ownedRoot, 'secure');
});
afterAll(() => {
  for (const [name, value] of Object.entries(inheritedDirs)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(ownedRoot, { recursive: true, force: true });
});

beforeEach(() => {
  expect(getDataDir()).toBe(join(ownedRoot, 'data'));
  fs.rmSync(skillsDir(), { recursive: true, force: true });
  jest.resetModules();
  for (const name of sharedBarrels)
    jest.doMock(name, () => sharedCopies.get(name));
});

afterEach(() => {
  jest.dontMock('node:fs');
  jest.dontMock('@canopy/execution-engine/node/lib/damaged-copies');
  jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
  jest.dontMock('../../canopy-cloud/client');
  jest.dontMock('../canopy-server-client');
  jest.dontMock('../resource-lanes');
  jest.dontMock('../../lib/canopy-cloud-account-store');
  jest.dontMock('../../lib/resource-context');
  jest.dontMock('node:fs/promises');
  jest.dontMock('../../pipelines/canopy-server-client');
  jest.dontMock('../../lib/resource-install-receipts');
  jest.dontMock('../../lib/atomic-file');
  jest.dontMock('fs');
  jest.dontMock('../../collections/canopy-server-client');
  jest.dontMock('../skill-mutations');
});

describe('skill share links', () => {
  test('a damaged share-link store lists every skill with no share state', async () => {
    await seedCustomSkill('a');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('r1') }),
    );
    expect(await listedRemotes()).toEqual({ a: remote('r1') });

    fs.writeFileSync(linksPath(), '{ not json');

    expect(await listedRemotes()).toEqual({ a: null });
  });

  test('a link written over a damaged store keeps a durable, exact copy and writes a fresh store', async () => {
    await seedCustomSkill('a');
    fs.writeFileSync(linksPath(), DAMAGED_BYTES);
    const copies = recordDurableWrites((path) =>
      path.startsWith(`${linksPath()}.damaged-`),
    );
    const { writeSkillRemoteMetadata } = await import('../skill-service');

    await writeSkillRemoteMetadata(await customId('a'), remote('r1'));

    const [copy] = setAside('.share-links.json');
    expect(fs.readFileSync(join(skillsDir(), copy ?? ''))).toEqual(
      DAMAGED_BYTES,
    );
    expect(copies).toEqual([true]);
    expect(storedLinks()).toEqual({ [await customId('a')]: remote('r1') });
    expect(await listedRemotes()).toEqual({ a: remote('r1') });
  });

  test('an uninstall whose share-link store cannot be read keeps the skill folder', async () => {
    const dir = await seedCustomSkill('a');
    fs.mkdirSync(linksPath());
    const { removeSkill } = await import('../skill-service');
    const { CUSTOM_SOURCE_ID } = await import('../paths');

    expect(removeSkill(CUSTOM_SOURCE_ID, 'a').success).toBe(false);
    expect(fs.existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('an uninstall whose link cannot be cleared keeps the skill folder and its link', async () => {
    const dir = await seedCustomSkill('a');
    const links = JSON.stringify({ [await customId('a')]: remote('r1') });
    fs.writeFileSync(linksPath(), links);
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          writeFileAtomicallySync: (
            ...args: Parameters<typeof actual.writeFileAtomicallySync>
          ): void => {
            if (String(args[0]) === linksPath())
              throw Object.assign(new Error('read-only'), { code: 'EROFS' });
            actual.writeFileAtomicallySync(...args);
          },
        };
      },
    );
    const { removeSkill } = await import('../skill-service');
    const { CUSTOM_SOURCE_ID } = await import('../paths');

    expect(removeSkill(CUSTOM_SOURCE_ID, 'a').success).toBe(false);
    expect(fs.existsSync(join(dir, 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(linksPath(), 'utf8')).toBe(links);
  });

  test('an uninstall clears the skill link and removes the folder', async () => {
    const dir = await seedCustomSkill('a');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({
        [await customId('a')]: remote('r1'),
        [await customId('b')]: remote('r2'),
      }),
    );
    const { removeSkill } = await import('../skill-service');
    const { CUSTOM_SOURCE_ID } = await import('../paths');

    expect(removeSkill(CUSTOM_SOURCE_ID, 'a').success).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(storedLinkIds()).toEqual([await customId('b')]);
    // The uninstall queues a shared-item flush; settle it before teardown.
    const { flushSharedItemSubscriptions } =
      await import('../../canopy-cloud/shared-item-subscriptions');
    await flushSharedItemSubscriptions();
  });

  test('a scoped uninstall carries its admitted context to the removal boundary', async () => {
    const dir = await seedCustomSkill('a');
    const context: WorkspaceContext = {
      kind: 'organization',
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const checked: Array<WorkspaceContext | undefined> = [];
    jest.doMock('../resource-lanes', (): object => ({
      ...jest.requireActual<object>('../resource-lanes'),
      skillResourceContextEnabled: (): boolean => true,
      assertSkillContext: (
        _input: unknown,
        _projectId: unknown,
        actual: WorkspaceContext | undefined,
      ): Promise<void> => {
        checked.push(actual);
        return Promise.resolve();
      },
    }));
    const { removeSkillForContext } = await import('../skill-service');
    const { CUSTOM_SOURCE_ID } = await import('../paths');

    const result = await removeSkillForContext(CUSTOM_SOURCE_ID, 'a', context);
    if (!result.success) throw new Error(result.error);
    expect(checked).toEqual([context, context]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  test('a scope revoked at the skill removal boundary preserves the skill', async () => {
    const dir = await seedCustomSkill('a');
    const context: WorkspaceContext = { kind: 'personal' };
    let checks = 0;
    jest.doMock('../resource-lanes', (): object => ({
      ...jest.requireActual<object>('../resource-lanes'),
      skillResourceContextEnabled: (): boolean => true,
      assertSkillContext: (
        _input: unknown,
        _projectId: unknown,
        actual: WorkspaceContext | undefined,
      ): Promise<void> => {
        expect(actual).toEqual(context);
        checks += 1;
        return checks === 1
          ? Promise.resolve()
          : Promise.reject(new Error('Skill unavailable (access-removed)'));
      },
    }));
    const { removeSkillForContext } = await import('../skill-service');
    const { CUSTOM_SOURCE_ID } = await import('../paths');

    await expect(
      removeSkillForContext(CUSTOM_SOURCE_ID, 'a', context),
    ).resolves.toMatchObject({
      success: false,
      error: 'Skill unavailable (access-removed)',
    });
    expect(checks).toBe(2);
    expect(fs.existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('a prepared uninstall records its marker without a post-delete cloud authorization', async () => {
    const dir = await seedCustomSkill('a');
    const localId = await customId('a');
    const { receipts } = seedInstallReceipt(localId);
    const context: WorkspaceContext = { kind: 'personal' };
    let checks = 0;
    jest.doMock('../canopy-server-client', (): object => ({
      ...jest.requireActual<object>('../canopy-server-client'),
      getSharedSkill: (): Promise<object> =>
        Promise.resolve({ owner: { type: 'user', id: 'u', name: null } }),
      getSharedSkillForContext: (): Promise<object> =>
        Promise.resolve({ owner: { type: 'user', id: 'u', name: null } }),
    }));
    jest.doMock('../resource-lanes', (): object => ({
      ...jest.requireActual<object>('../resource-lanes'),
      skillResourceContextEnabled: (): boolean => true,
      assertSkillContext: (): Promise<void> => {
        checks += 1;
        return checks <= 2
          ? Promise.resolve()
          : Promise.reject(new Error('Skill unavailable (access-removed)'));
      },
    }));
    const { removeSkillForContext } = await import('../skill-service');
    const { CUSTOM_SOURCE_ID } = await import('../paths');

    await expect(
      removeSkillForContext(CUSTOM_SOURCE_ID, 'a', context),
    ).resolves.toMatchObject({ success: true });
    expect(checks).toBe(2);
    expect(fs.existsSync(dir)).toBe(false);
    const { flushSharedItemSubscriptions } =
      await import('../../canopy-cloud/shared-item-subscriptions');
    await flushSharedItemSubscriptions();
    const stored: unknown = JSON.parse(fs.readFileSync(receipts, 'utf8'));
    if (
      typeof stored !== 'object' ||
      stored === null ||
      !('byAccount' in stored)
    )
      throw new Error('Expected account-partitioned install receipts');
    const byAccount: unknown = stored.byAccount;
    if (
      typeof byAccount !== 'object' ||
      byAccount === null ||
      !('acct' in byAccount) ||
      !Array.isArray(byAccount.acct) ||
      byAccount.acct.length === 0
    )
      throw new Error('Expected an account install receipt');
    const receipt: unknown = byAccount.acct[byAccount.acct.length - 1];
    if (
      typeof receipt !== 'object' ||
      receipt === null ||
      !('uninstalledLocalResourceIds' in receipt)
    )
      throw new Error('Expected an uninstall marker');
    expect(receipt.uninstalledLocalResourceIds).toContain(localId);
  }, 30_000);

  test('an explicit skill detail read does not authorize through the Desktop sidebar first', async () => {
    const context: WorkspaceContext = {
      kind: 'organization',
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const localId = await customId('a');
    fs.mkdirSync(getDataDir(), { recursive: true });
    fs.writeFileSync(
      join(getDataDir(), 'resource-install-receipts.json'),
      JSON.stringify({
        version: 1,
        byAccount: {
          acct: [
            {
              family: 'skills',
              remoteId: 'remote-skill',
              localResourceIds: [localId],
              shareScope: 'organization',
              ownerContext: context,
              hash: 'hash',
              authorizedAt: '2026-11-27T00:00:00.000Z',
            },
          ],
        },
      }),
    );
    const checked: Array<WorkspaceContext | undefined> = [];
    jest.doMock('../resource-lanes', (): object => ({
      ...jest.requireActual<object>('../resource-lanes'),
      skillResourceContextEnabled: (): boolean => true,
      skillContextSnapshot: (): Promise<string> =>
        Promise.resolve('desktop-personal'),
      assertSkillContextSnapshot: (): Promise<void> => Promise.resolve(),
      assertSkillContext: (
        _input: unknown,
        _projectId: unknown,
        actual: WorkspaceContext | undefined,
      ): Promise<void> => {
        checked.push(actual);
        return actual === undefined
          ? Promise.reject(new Error('Skill unavailable (sidebar-denied)'))
          : Promise.resolve();
      },
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', (): object => ({
      ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
      readCanopyCloudAccountWithStatus: (): Promise<object> =>
        Promise.resolve({ status: 'ok', entry: { account: { id: 'acct' } } }),
    }));
    jest.doMock('../../lib/resource-context', (): object => ({
      ...jest.requireActual<object>('../../lib/resource-context'),
      resourceAccountSnapshot: (): Promise<number> => Promise.resolve(1),
      assertResourceAccountSnapshot: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../../canopy-cloud/client', (): object => ({
      ...jest.requireActual<object>('../../canopy-cloud/client'),
      requestCanopyCloudJson: (): Promise<object> =>
        Promise.resolve({
          id: 'remote-skill',
          owner: {
            type: 'organization',
            id: context.organizationId,
            name: null,
          },
          shareScope: 'organization',
          rawSkill: '---\nname: remote\n---\n',
          contentHash: 'hash',
        }),
    }));
    const { assertStoredSkillContext } =
      await import('../skill-install-context');

    await expect(
      assertStoredSkillContext(localId, undefined, undefined, context),
    ).resolves.toBeUndefined();
    expect(checked).toEqual([context, context]);
    jest.dontMock('../resource-lanes');
    jest.dontMock('../../lib/resource-context');
    jest.resetModules();
  });

  test('a queued provenance receipt stays bound to the account epoch that selected its partition', async () => {
    const context: WorkspaceContext = {
      kind: 'organization',
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    let epoch = 1;
    let accountId = 'account-a';
    let accountRead!: () => void;
    const accountWasRead = new Promise<void>((resolve) => {
      accountRead = resolve;
    });
    jest.doMock('../../lib/resource-context', (): object => ({
      ...jest.requireActual<object>('../../lib/resource-context'),
      resourceContextEnabled: (): boolean => true,
      assertResourceContextForContext: (): Promise<void> => Promise.resolve(),
      resourceAccountSnapshot: (): Promise<number> => Promise.resolve(epoch),
      assertResourceAccountSnapshot: (snapshot: number): Promise<void> =>
        snapshot === epoch
          ? Promise.resolve()
          : Promise.reject(new Error('Resource unavailable (account-changed)')),
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', (): object => ({
      ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
      readCanopyCloudAccountWithStatus: (): Promise<object> => {
        accountRead();
        return Promise.resolve({
          status: 'ok',
          entry: { account: { id: accountId } },
        });
      },
    }));
    const { createResourceInstallReceiptsStore } =
      await import('../../lib/resource-install-receipts');
    let release!: () => void;
    let queueReached!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      queueReached = resolve;
    });
    const blocker = createResourceInstallReceiptsStore('queue-owner').record(
      {
        family: 'collections',
        remoteId: 'queue-blocker',
        localResourceIds: ['queue-blocker'],
        shareScope: 'private',
        ownerContext: { kind: 'personal' },
        hash: 'blocker',
        authorizedAt: '2026-11-27T00:00:00.000Z',
      },
      async () => {
        queueReached();
        await held;
      },
    );
    await reached;
    const { recordResourceInstall } =
      await import('../../lib/resource-install-context');
    const recording = recordResourceInstall(
      'collections',
      {
        id: 'remote-collection',
        owner: {
          type: 'organization',
          id: context.organizationId,
          name: null,
        },
        shareScope: 'organization',
        contentHash: 'hash',
      },
      ['local-collection'],
      undefined,
      context,
    );
    await accountWasRead;
    accountId = 'account-b';
    epoch = 2;
    release();
    await blocker;

    await expect(recording).rejects.toThrow(
      'Resource unavailable (account-changed)',
    );
    await expect(
      createResourceInstallReceiptsStore('account-a').find(
        'collections',
        'remote-collection',
        true,
      ),
    ).resolves.toBeUndefined();
    jest.dontMock('../../lib/resource-context');
    jest.dontMock('../../lib/canopy-cloud-account-store');
    jest.resetModules();
  });

  test('a revoked admitted request cannot delete a skill after entering the mutation queue', async () => {
    const dir = await seedCustomSkill('a');
    const context: WorkspaceContext = { kind: 'personal' };
    const validateCurrent = jest.fn(() =>
      Promise.reject(new Error('workspace authority changed')),
    );
    const { removeSkillForContext } = await import('../skill-service');
    const { CUSTOM_SOURCE_ID } = await import('../paths');

    await expect(
      Reflect.apply(removeSkillForContext, undefined, [
        CUSTOM_SOURCE_ID,
        'a',
        context,
        validateCurrent,
      ]),
    ).resolves.toMatchObject({
      success: false,
      error: 'workspace authority changed',
    });
    expect(validateCurrent).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('a rename over a malformed store commits, moves no link and leaves the damaged file as it is', async () => {
    await seedCustomSkill('a');
    fs.writeFileSync(linksPath(), DAMAGED_BYTES);
    const { saveCustomSkill } = await import('../skill-service');

    const saved = await saveCustomSkill({
      name: 'b',
      description: 'b skill',
      body: 'Renamed',
      originalName: 'a',
    });

    expect(saved.success).toBe(true);
    expect(await listedRemotes()).toEqual({ b: null });
    expect(fs.readFileSync(linksPath())).toEqual(DAMAGED_BYTES);
    expect(setAside('.share-links.json')).toEqual([]);
  });

  test('a rename whose share-link store cannot be read is refused', async () => {
    const dir = await seedCustomSkill('a');
    fs.mkdirSync(linksPath());
    const { saveCustomSkill } = await import('../skill-service');

    const saved = await saveCustomSkill({
      name: 'b',
      description: 'b skill',
      body: 'Renamed',
      originalName: 'a',
    });

    expect(saved.success).toBe(false);
    expect(fs.existsSync(join(dir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(join(await customDir(), 'b'))).toBe(false);
  });

  test('the damaged share-link copy holds the bytes that were judged damaged', async () => {
    await seedCustomSkill('a');
    fs.writeFileSync(linksPath(), DAMAGED_BYTES);
    changeBeforeCopy(linksPath, Buffer.from('{}'));
    const { writeSkillRemoteMetadata } = await import('../skill-service');

    await writeSkillRemoteMetadata(await customId('a'), remote('r1'));

    const [copy] = setAside('.share-links.json');
    expect(fs.readFileSync(join(skillsDir(), copy ?? ''))).toEqual(
      DAMAGED_BYTES,
    );
  });

  test('a store with invalid UTF-8 inside a string reads as damaged and is copied byte for byte', async () => {
    await seedCustomSkill('a');
    const bytes = withInvalidByte(
      JSON.stringify({
        [await customId('a')]: { ...remote('r1'), ownerName: 'MARK' },
      }),
      'MARK',
    );
    fs.writeFileSync(linksPath(), bytes);
    expect(await listedRemotes()).toEqual({ a: null });
    const { writeSkillRemoteMetadata } = await import('../skill-service');

    await writeSkillRemoteMetadata(await customId('a'), remote('r2'));

    const [copy] = setAside('.share-links.json');
    expect(fs.readFileSync(join(skillsDir(), copy ?? ''))).toEqual(bytes);
  });

  test('share-link writes are durable', async () => {
    await seedCustomSkill('a');
    const durable = recordDurableWrites((path) => path === linksPath());
    const { writeSkillRemoteMetadata, clearSkillRemoteMetadataByRemoteId } =
      await import('../skill-service');

    await writeSkillRemoteMetadata(await customId('a'), {
      remoteId: 'r1',
      contentHash: 'h',
      shareScope: 'private',
      sharedAt: '2026-11-01T00:00:00.000Z',
    });
    await clearSkillRemoteMetadataByRemoteId('r1');

    expect(durable).toEqual([true, true]);
  });

  // CAN-8020: a share reads its skill by name before the cloud call, and its
  // link write waits for the skill lock; by then the name may be gone.
  test('a share that read a skill uninstalled and re-created since links nothing', async () => {
    await seedCustomSkill('a');
    const { CUSTOM_SOURCE_ID } = await import('../paths');
    const { skillLinkGeneration } = await import('../skill-link-log');
    const { removeSkillForContext, writeSkillRemoteMetadata } =
      await import('../skill-service');
    const since = skillLinkGeneration();
    expect((await removeSkillForContext(CUSTOM_SOURCE_ID, 'a')).success).toBe(
      true,
    );
    expect((await save('a')).success).toBe(true);

    await writeSkillRemoteMetadata(await customId('a'), remote('r1'), since);

    expect(fs.existsSync(linksPath())).toBe(false);
    expect(await listedNames()).toEqual(['a']);
  });

  test('a share for a skill whose folder is gone links nothing', async () => {
    const { writeSkillRemoteMetadata } = await import('../skill-service');

    await writeSkillRemoteMetadata(await customId('a'), remote('r1'));

    expect(fs.existsSync(linksPath())).toBe(false);
  });

  test('a share older than the renames kept in memory links nothing', async () => {
    await seedCustomSkill('a');
    const { logSkillLinkMove, skillLinkGeneration } =
      await import('../skill-link-log');
    const { writeSkillRemoteMetadata } = await import('../skill-service');
    const since = skillLinkGeneration();
    for (let i = 0; i < 257; i += 1)
      logSkillLinkMove(await customId(`x${i}`), await customId(`y${i}`));

    await writeSkillRemoteMetadata(await customId('a'), remote('r1'), since);

    expect(fs.existsSync(linksPath())).toBe(false);
  });

  // The share may have read either skill: the renamed one, or the one that
  // took its old name after the rename.
  test.each([
    ['still there', false],
    ['uninstalled again', true],
  ])(
    'a share that read a skill whose old name another skill took since links nothing (%s)',
    async (_label, uninstallAgain) => {
      await seedCustomSkill('a');
      const { CUSTOM_SOURCE_ID } = await import('../paths');
      const { skillLinkGeneration } = await import('../skill-link-log');
      const { removeSkillForContext, writeSkillRemoteMetadata } =
        await import('../skill-service');
      const since = skillLinkGeneration();
      expect((await save('b', 'a')).success).toBe(true);
      expect((await save('a')).success).toBe(true);
      if (uninstallAgain)
        expect(
          (await removeSkillForContext(CUSTOM_SOURCE_ID, 'a')).success,
        ).toBe(true);

      await writeSkillRemoteMetadata(await customId('a'), remote('r1'), since);

      expect(fs.existsSync(linksPath())).toBe(false);
    },
  );

  test('a folder lookup that fails for another reason than a missing folder fails the link write', async () => {
    await seedCustomSkill('a');
    const dir = join(await customDir(), 'a');
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        stat: (...args: Parameters<typeof actual.stat>): Promise<unknown> =>
          String(args[0]) === dir
            ? Promise.reject(
                Object.assign(new Error('i/o error'), { code: 'EIO' }),
              )
            : actual.stat(...args),
      };
    });
    const { writeSkillRemoteMetadata } = await import('../skill-service');

    // Rejected, so the caller keeps it to write again; not dropped as absent.
    await expect(
      writeSkillRemoteMetadata(await customId('a'), remote('r1')),
    ).rejects.toThrow('i/o error');
    expect(fs.existsSync(linksPath())).toBe(false);
  });

  test('a republished link queued behind a share delete leaves the link cleared', async () => {
    await seedCustomSkill('a');
    const id = await customId('a');
    fs.writeFileSync(linksPath(), JSON.stringify({ [id]: remote('ra') }));
    const { runSkillMutation } = await import('../skill-mutations');
    const { clearSkillRemoteMetadataByRemoteId, writeSkillRemoteMetadata } =
      await import('../skill-service');
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = runSkillMutation(() => gate);
    // The delete takes the lock first; keep-in-step's write waits behind it.
    const cleared = clearSkillRemoteMetadataByRemoteId('ra');
    const written = writeSkillRemoteMetadata(
      id,
      {
        ...remote('ra'),
        contentHash: 'newer',
        sharedAt: '2026-11-02T00:00:00.000Z',
      },
      undefined,
      { replaceOnly: true },
    );
    release();
    await Promise.all([held, cleared, written]);

    expect(storedLinks()).toEqual({});
  });

  test('a share that followed a rename never replaces the link the new name got since', async () => {
    await seedCustomSkill('a');
    const { skillLinkGeneration } = await import('../skill-link-log');
    const { writeSkillRemoteMetadata } = await import('../skill-service');
    const since = skillLinkGeneration();
    expect((await save('b', 'a')).success).toBe(true);
    // The renamed skill is shared on its own first.
    await writeSkillRemoteMetadata(await customId('b'), remote('r2'));

    await writeSkillRemoteMetadata(await customId('a'), remote('r1'), since);

    expect(storedLinks()).toEqual({ [await customId('b')]: remote('r2') });
  });

  test('a share that followed a rename never replaces a newer link the new name got to the same copy', async () => {
    await seedCustomSkill('a');
    const { skillLinkGeneration } = await import('../skill-link-log');
    const { writeSkillRemoteMetadata } = await import('../skill-service');
    const since = skillLinkGeneration();
    expect((await save('b', 'a')).success).toBe(true);
    // The renamed skill's own update of the same copy lands first.
    const newer = {
      ...remote('r1'),
      contentHash: 'hash-newer',
      sharedAt: '2026-11-02T00:00:00.000Z',
    };
    await writeSkillRemoteMetadata(await customId('b'), newer);

    await writeSkillRemoteMetadata(await customId('a'), remote('r1'), since);

    expect(storedLinks()).toEqual({ [await customId('b')]: newer });
  });

  test('a share that landed for a cloud copy uninstalled since refreshes the link the uninstall kept', async () => {
    const source = 'local:shelf';
    const { getSourceDir } = await import('../paths');
    const dir = join(getSourceDir(source), 'a');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'SKILL.md'), '---\nname: a\n---\n\nBody\n');
    const id = `${source}/a`;
    fs.writeFileSync(linksPath(), JSON.stringify({ [id]: remote('r1') }));
    const { CloudCopyConsentStore } = await import('../cloud-copy-consents');
    CloudCopyConsentStore.inSkillsRoot(skillsDir()).set(id, consent('r1'));
    const { skillLinkGeneration } = await import('../skill-link-log');
    const { removeSkill, writeSkillRemoteMetadata } =
      await import('../skill-service');
    const since = skillLinkGeneration();
    expect(removeSkill(source, 'a').success).toBe(true);
    expect(storedLinks()).toEqual({ [id]: remote('r1') });

    const newer = {
      ...remote('r1'),
      contentHash: 'hash-newer',
      sharedAt: '2026-11-02T00:00:00.000Z',
    };
    await writeSkillRemoteMetadata(id, newer, since);

    // A reinstall reuses this link, so it holds the hash the cloud has.
    expect(storedLinks()).toEqual({ [id]: newer });
  });

  test("a share that followed a rename to a name another skill took refreshes the renamed skill's link to the same copy", async () => {
    await seedCustomSkill('a');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('r1') }),
    );
    const { skillLinkGeneration } = await import('../skill-link-log');
    const { writeSkillRemoteMetadata } = await import('../skill-service');
    const since = skillLinkGeneration();
    expect((await save('b', 'a')).success).toBe(true);
    await seedCustomSkill('a');

    const newer = {
      ...remote('r1'),
      contentHash: 'hash-newer',
      sharedAt: '2026-11-02T00:00:00.000Z',
    };
    await writeSkillRemoteMetadata(await customId('a'), newer, since);

    expect(storedLinks()).toEqual({ [await customId('b')]: newer });
  });

  test('a share that followed renames past a name another skill took refreshes the link at the name its skill holds now', async () => {
    await seedCustomSkill('a');
    await seedCustomSkill('x');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('r1') }),
    );
    const { skillLinkGeneration } = await import('../skill-link-log');
    const { writeSkillRemoteMetadata } = await import('../skill-service');
    const since = skillLinkGeneration();
    expect((await save('b', 'a')).success).toBe(true);
    expect((await save('a', 'x')).success).toBe(true);
    expect((await save('c', 'b')).success).toBe(true);
    const newer = { ...remote('r1'), sharedAt: '2026-11-02T00:00:00.000Z' };

    await writeSkillRemoteMetadata(await customId('a'), newer, since);

    expect(storedLinks()).toEqual({ [await customId('c')]: newer });
  });

  describe('a share that followed renames ends at the name its skill holds now', () => {
    const newer = { ...remote('r1'), sharedAt: '2026-11-02T00:00:00.000Z' };
    async function linked(name: string): Promise<number> {
      await seedCustomSkill(name);
      fs.writeFileSync(
        linksPath(),
        JSON.stringify({ [await customId(name)]: remote('r1') }),
      );
      const { skillLinkGeneration } = await import('../skill-link-log');
      return skillLinkGeneration();
    }
    async function land(since: number): Promise<void> {
      const { writeSkillRemoteMetadata } = await import('../skill-service');
      await writeSkillRemoteMetadata(await customId('a'), newer, since);
    }

    test('a share that followed two renames links the name its skill holds now', async () => {
      const since = await linked('a');
      expect((await save('b', 'a')).success).toBe(true);
      expect((await save('c', 'b')).success).toBe(true);
      await land(since);
      expect(storedLinks()).toEqual({ [await customId('c')]: newer });
    });

    test('a share that followed a rename and back links the name it started from', async () => {
      const since = await linked('a');
      expect((await save('b', 'a')).success).toBe(true);
      expect((await save('a', 'b')).success).toBe(true);
      await land(since);
      expect(storedLinks()).toEqual({ [await customId('a')]: newer });
    });

    test("a share that followed a rename past a name another skill took and gave up again refreshes the renamed skill's link", async () => {
      const since = await linked('a');
      await seedCustomSkill('x');
      expect((await save('b', 'a')).success).toBe(true);
      expect((await save('a', 'x')).success).toBe(true);
      const { removeSkill } = await import('../skill-service');
      const { CUSTOM_SOURCE_ID } = await import('../paths');
      expect(removeSkill(CUSTOM_SOURCE_ID, 'a').success).toBe(true);
      await land(since);
      expect(storedLinks()).toEqual({ [await customId('b')]: newer });
    });

    test('a share older than the log that followed a rename it still holds refreshes the link at the new name', async () => {
      const since = await linked('a');
      const { logSkillLinkMove } = await import('../skill-link-log');
      for (let i = 0; i < 257; i += 1)
        logSkillLinkMove(await customId(`x${i}`), await customId(`y${i}`));
      expect((await save('b', 'a')).success).toBe(true);
      await land(since);
      expect(storedLinks()).toEqual({ [await customId('b')]: newer });
    });
  });

  test('a share that landed for a skill whose folder was deleted outside the app refreshes its kept link', async () => {
    const dir = await seedCustomSkill('a');
    const id = await customId('a');
    fs.writeFileSync(linksPath(), JSON.stringify({ [id]: remote('r1') }));
    fs.rmSync(dir, { recursive: true });
    const { writeSkillRemoteMetadata } = await import('../skill-service');
    const newer = {
      ...remote('r1'),
      contentHash: 'hash-newer',
      sharedAt: '2026-11-02T00:00:00.000Z',
    };

    await writeSkillRemoteMetadata(id, newer);

    // A reinstall at that name reuses the link, with the cloud's hash.
    await seedCustomSkill('a');
    expect(storedLinks()).toEqual({ [id]: newer });
  });

  test("a share older than the renames kept in memory refreshes the same copy's link at its name", async () => {
    await seedCustomSkill('a');
    const id = await customId('a');
    fs.writeFileSync(linksPath(), JSON.stringify({ [id]: remote('r1') }));
    const { logSkillLinkMove, skillLinkGeneration } =
      await import('../skill-link-log');
    const { writeSkillRemoteMetadata } = await import('../skill-service');
    const since = skillLinkGeneration();
    for (let i = 0; i < 257; i += 1)
      logSkillLinkMove(await customId(`x${i}`), await customId(`y${i}`));
    const newer = { ...remote('r1'), sharedAt: '2026-11-02T00:00:00.000Z' };

    await writeSkillRemoteMetadata(id, newer, since);

    expect(storedLinks()).toEqual({ [id]: newer });
  });
});

describe('cloud-copy consents', () => {
  async function store(): Promise<CloudCopyConsentStore> {
    const { CloudCopyConsentStore } = await import('../cloud-copy-consents');
    return CloudCopyConsentStore.inSkillsRoot(skillsDir());
  }

  test('a damaged consents file reads as no consent', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    fs.writeFileSync(consentsPath(), '{ not json');

    expect((await store()).get('custom:app/a')).toBeNull();
  });

  test('a consent written over a damaged file keeps a durable, exact copy', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    fs.writeFileSync(consentsPath(), DAMAGED_BYTES);
    const copies = recordDurableWrites((path) =>
      path.startsWith(`${consentsPath()}.damaged-`),
    );
    const consents = await store();

    consents.set('custom:app/a', consent('r1'));

    const [copy] = setAside('.cloud-copy-consents.json');
    expect(fs.readFileSync(join(skillsDir(), copy ?? ''))).toEqual(
      DAMAGED_BYTES,
    );
    expect(copies).toEqual([true]);
    expect(consents.get('custom:app/a')).toEqual(consent('r1'));
  });

  test('an entry this version cannot read is carried through writes and never counts as consent', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    const unknown = { remoteId: 'r9', future: true };
    fs.writeFileSync(
      consentsPath(),
      JSON.stringify({ version: 1, entries: { 'custom:app/b': unknown } }),
    );
    const consents = await store();

    expect(consents.get('custom:app/b')).toBeNull();
    consents.set('custom:app/a', consent('r1'));
    consents.clearByRemoteId('r1');

    const stored: unknown = JSON.parse(fs.readFileSync(consentsPath(), 'utf8'));
    expect(stored).toEqual({
      version: 1,
      entries: { 'custom:app/b': unknown },
    });
  });

  test('removing a cloud copy also drops an entry for it this version cannot read', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    const other = { remoteId: 'r2', future: true };
    fs.writeFileSync(
      consentsPath(),
      JSON.stringify({
        version: 1,
        entries: {
          'custom:app/a': { remoteId: 'r1', future: true },
          'custom:app/b': other,
        },
      }),
    );

    (await store()).clearByRemoteId('r1');

    const stored: unknown = JSON.parse(fs.readFileSync(consentsPath(), 'utf8'));
    expect(stored).toEqual({ version: 1, entries: { 'custom:app/b': other } });
  });

  test('removing a cloud copy leaves a newer consents file as it is', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    const newer = JSON.stringify({
      version: 2,
      entries: { x: { remoteId: 'r1' } },
    });
    fs.writeFileSync(consentsPath(), newer);
    const consents = await store();

    expect(() => consents.clearByRemoteId('r1')).not.toThrow();
    expect(fs.readFileSync(consentsPath(), 'utf8')).toBe(newer);
    expect(() => consents.set('custom:app/a', consent('r1'))).toThrow();
  });

  test('a consent save over a file that could not be read is refused and changes nothing', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    const intact = Buffer.from(
      JSON.stringify({
        version: 1,
        entries: { 'custom:app/b': consent('r2') },
      }),
    );
    fs.writeFileSync(consentsPath(), intact);
    failNextRead(consentsPath);
    const consents = await store();

    expect(() => consents.set('custom:app/a', consent('r1'))).toThrow(
      "can't be read",
    );
    expect(fs.readFileSync(consentsPath())).toEqual(intact);
    expect(setAside('.cloud-copy-consents.json')).toEqual([]);
    expect(consents.get('custom:app/b')).toEqual(consent('r2'));
  });

  test('clearing consents over a file that could not be read is refused and changes nothing', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    const intact = Buffer.from(
      JSON.stringify({
        version: 1,
        entries: { 'custom:app/a': consent('r1') },
      }),
    );
    fs.writeFileSync(consentsPath(), intact);
    failNextRead(consentsPath);
    const consents = await store();

    expect(() => consents.clearByRemoteId('r1')).toThrow("can't be read");
    expect(fs.readFileSync(consentsPath())).toEqual(intact);
    expect(setAside('.cloud-copy-consents.json')).toEqual([]);
  });

  test('the damaged copy holds the bytes that were judged damaged, even if the file changed since', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    fs.writeFileSync(consentsPath(), DAMAGED_BYTES);
    changeBeforeCopy(consentsPath, Buffer.from('{"version":2,"entries":{}}'));
    const consents = await store();

    consents.set('custom:app/a', consent('r1'));

    const [copy] = setAside('.cloud-copy-consents.json');
    expect(fs.readFileSync(join(skillsDir(), copy ?? ''))).toEqual(
      DAMAGED_BYTES,
    );
  });

  test('a consents file with invalid UTF-8 inside a string reads as damaged and is copied byte for byte', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    const bytes = withInvalidByte(
      JSON.stringify({
        version: 1,
        entries: { 'custom:app/a': { ...consent('r1'), consentedAt: 'MARK' } },
      }),
      'MARK',
    );
    fs.writeFileSync(consentsPath(), bytes);
    const consents = await store();
    expect(consents.get('custom:app/a')).toBeNull();

    consents.set('custom:app/b', consent('r2'));

    const [copy] = setAside('.cloud-copy-consents.json');
    expect(fs.readFileSync(join(skillsDir(), copy ?? ''))).toEqual(bytes);
  });

  test('consent writes are durable', async () => {
    const durable = recordDurableWrites((path) => path === consentsPath());
    const consents = await store();

    consents.set('custom:app/a', consent('r1'));
    consents.clearByRemoteId('r1');

    expect(durable).toEqual([true, true]);
  });
});

describe('unpublish', () => {
  test('a consent write that fails keeps the link, and a retry clears both', async () => {
    await seedCustomSkill('a');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('r1') }),
    );
    // An entry this version can't parse still goes with its cloud copy.
    fs.writeFileSync(
      consentsPath(),
      JSON.stringify({
        version: 1,
        entries: { [await customId('a')]: { remoteId: 'r1' } },
      }),
    );
    let consentWriteFails = true;
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          writeFileAtomicallySync: (
            ...args: Parameters<typeof actual.writeFileAtomicallySync>
          ): void => {
            if (consentWriteFails && String(args[0]) === consentsPath())
              throw Object.assign(new Error('read-only'), { code: 'EROFS' });
            actual.writeFileAtomicallySync(...args);
          },
        };
      },
    );
    // Only the account and the cloud are replaced; the copy is already gone.
    jest.doMock('../../canopy-cloud/client', (): object => ({
      ...jest.requireActual<object>('../../canopy-cloud/client'),
      resolveCanopyCloudCredentialContext: (): Promise<object> =>
        Promise.resolve({
          baseUrl: 'http://127.0.0.1:9',
          apiKey: 'test',
          account: { id: 'acct' },
        }),
    }));
    jest.doMock('../canopy-server-client', (): object => {
      const { CanopyCloudClientError } = jest.requireActual<typeof CloudClient>(
        '../../canopy-cloud/client',
      );
      return {
        ...jest.requireActual<object>('../canopy-server-client'),
        getSharedSkill: (): Promise<never> =>
          Promise.reject(new CanopyCloudClientError('http-error', 'gone', 404)),
      };
    });
    const { unpublishSkillFromCloud } =
      await import('../publish-skill-to-cloud');

    await expect(unpublishSkillFromCloud('r1', null)).rejects.toThrow(
      'read-only',
    );
    expect(storedLinkIds()).toEqual([await customId('a')]);

    consentWriteFails = false;
    await expect(unpublishSkillFromCloud('r1', null)).resolves.toBeUndefined();
    expect(storedLinkIds()).toEqual([]);
    expect(fs.readFileSync(consentsPath(), 'utf8')).not.toContain('r1');
  });
});

describe('custom skill save', () => {
  test('a save flushes the new copy and its folder before it reports success', async () => {
    await seedCustomSkill('a');
    const synced: string[] = [];
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          syncDirectory: async (dir: string): Promise<void> => {
            synced.push(dir);
            await actual.syncDirectory(dir);
          },
          syncTreeDurably: async (root: string): Promise<void> => {
            synced.push(`tree:${root}`);
            await actual.syncTreeDurably(root);
          },
        };
      },
    );

    expect((await save('a', 'a')).success).toBe(true);
    expect(synced.some((entry) => entry.startsWith('tree:'))).toBe(true);
    expect(synced).toContain(await customDir());
  });

  test('a save interrupted after the old copy moved aside is restored by the next save', async () => {
    const holder = await seedMovedAside('a');

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['a', 'b']);
    expect(
      fs.readFileSync(join(await customDir(), 'a', 'SKILL.md'), 'utf8'),
    ).toContain('Old');
    expect(fs.existsSync(holder)).toBe(false);
  });

  test('a rename interrupted after the old copy moved aside restores the old name', async () => {
    await seedMovedAside('a');

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['a', 'b']);
  });

  test('a committed save interrupted before its cleanup drops the old copy', async () => {
    await seedCustomSkill('renamed', 'New');
    const holder = await seedMovedAside('a', true);

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['b', 'renamed']);
    expect(fs.existsSync(holder)).toBe(false);
  });

  test('a save interrupted after the new copy moved in but before it committed restores the old copy and deletes nothing', async () => {
    // The saved copy at the new name, complete as the swap moved it in.
    const saved = await seedCustomSkill('renamed', 'Saved');
    fs.mkdirSync(join(saved, 'references'));
    fs.writeFileSync(join(saved, 'references', 'notes.md'), 'saved notes');
    const savedSkill = fs.readFileSync(join(saved, 'SKILL.md'), 'utf8');
    await seedMovedAside('a');

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['a', 'b', 'renamed']);
    expect(fs.readFileSync(join(saved, 'SKILL.md'), 'utf8')).toBe(savedSkill);
    expect(fs.readFileSync(join(saved, 'references', 'notes.md'), 'utf8')).toBe(
      'saved notes',
    );
    expect(
      fs.readFileSync(join(await customDir(), 'a', 'SKILL.md'), 'utf8'),
    ).toContain('Old');
  });

  test('recovery never deletes a skill another writer saved at the interrupted target name', async () => {
    await seedMovedAside('a');
    await seedCustomSkill('b', 'Claimed later');

    await listedNames();
    const { runSkillMutation } = await import('../skill-mutations');
    await runSkillMutation(() => Promise.resolve());

    expect(await listedNames()).toEqual(['a', 'b']);
    expect(
      fs.readFileSync(join(await customDir(), 'b', 'SKILL.md'), 'utf8'),
    ).toContain('Claimed later');
  });

  test('an uncommitted swap whose old name is taken is kept aside and both copies stay', async () => {
    await seedCustomSkill('a', 'New');
    await seedMovedAside('a');

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['a', 'b']);
    const kept = fs
      .readdirSync(await customDir())
      .filter((name) => name.startsWith('.canopy-skill-kept-'));
    expect(kept).toHaveLength(1);
    expect(
      fs.readFileSync(
        join(await customDir(), kept[0] ?? '', 'a', 'SKILL.md'),
        'utf8',
      ),
    ).toContain('Old');
  });

  // Every name a package install refuses is one Windows can't create as a
  // single folder, so this case runs where the filesystem allows it.
  const refusedNameTest = process.platform === 'win32' ? test.skip : test;
  refusedNameTest(
    'recovery never restores a folder under a name a package install would refuse',
    async () => {
      await seedMovedAside('bad\\name');

      expect((await save('b')).success).toBe(true);
      expect(fs.existsSync(join(await customDir(), 'bad\\name'))).toBe(false);
      expect(await listedNames()).toEqual(['b']);
    },
  );

  test('recovery restores an installed skill whose name a custom save would refuse', async () => {
    await seedMovedAside('Build_Helper');

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['Build_Helper', 'b']);
    expect(
      fs.readFileSync(
        join(await customDir(), 'Build_Helper', 'SKILL.md'),
        'utf8',
      ),
    ).toContain('Old');
  });

  test('a committed swap left part deleted never brings the old name back', async () => {
    await seedCustomSkill('renamed', 'New');
    const trash = join(await customDir(), `.canopy-skill-trash-${SEEDED_ID}`);
    fs.mkdirSync(join(trash, 'a'), { recursive: true });
    fs.writeFileSync(join(trash, 'a', 'SKILL.md'), 'half deleted');

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['b', 'renamed']);
    expect(fs.existsSync(trash)).toBe(false);
  });

  test('a first save whose folder flush fails leaves no skill, and a retry saves it', async () => {
    const custom = await customDir();
    let fail = true;
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          syncDirectory: async (dir: string): Promise<void> => {
            if (fail && dir === custom)
              throw Object.assign(new Error('flush failed'), { code: 'EIO' });
            await actual.syncDirectory(dir);
          },
        };
      },
    );

    expect((await save('n')).success).toBe(false);
    expect(fs.existsSync(join(custom, 'n'))).toBe(false);
    fail = false;
    expect((await save('n')).success).toBe(true);
    expect(await listedNames()).toEqual(['n']);
  });

  test('listing restores a moved-aside copy without waiting for a save', async () => {
    await seedMovedAside('a');
    const { runSkillMutation } = await import('../skill-mutations');

    await listedNames();
    await runSkillMutation(() => Promise.resolve());

    expect(await listedNames()).toEqual(['a']);
  });

  test('staging an exit left behind is removed by the next save', async () => {
    const stage = join(await customDir(), `.canopy-skill-stage-${SEEDED_ID}`);
    fs.mkdirSync(stage, { recursive: true });
    fs.writeFileSync(join(stage, 'SKILL.md'), 'partial');

    expect((await save('b')).success).toBe(true);
    expect(fs.existsSync(stage)).toBe(false);
  });

  test.each(['.canopy-skill-swap-x', '.canopy-skill-kept-x', '.hidden'])(
    'a package install refuses the reserved skill folder name %s before writing anything',
    async (reserved) => {
      const { installSkillCapabilityPackage } =
        await import('../skill-package-install');

      await expect(
        installSkillCapabilityPackage({
          remoteId: 'r1',
          skillName: reserved,
          primaryRootName: 'x',
          packageRef: { version: 1, digest: 'sha256:0' },
        }),
      ).rejects.toThrow('Invalid skillName');
      expect(fs.existsSync(join(await customDir(), reserved))).toBe(false);
    },
  );

  test('an interrupted earlier install in a dot-prefixed folder is still cleaned up', async () => {
    const folder = join(await customDir(), '.earlier-install');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(join(folder, 'SKILL.md'), 'packaged');
    const { createHash } = await import('node:crypto');
    const sha256 = createHash('sha256').update('packaged').digest('hex');
    const { removeMaterializedSkillFolder } =
      await import('../skill-package-install');

    await expect(
      removeMaterializedSkillFolder('.earlier-install', [
        { path: 'SKILL.md', sha256 },
      ]),
    ).resolves.toBe('removed');
    expect(fs.existsSync(folder)).toBe(false);
  });

  test('a backup in the earlier layout is kept for a person to recover', async () => {
    const legacy = join(await customDir(), '.canopy-skill-backup-legacy');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(join(legacy, 'SKILL.md'), 'old copy');

    expect((await save('b')).success).toBe(true);
    expect(fs.readFileSync(join(legacy, 'SKILL.md'), 'utf8')).toBe('old copy');
  });
  test('a rename whose commit marker fails gives the install receipt back', async () => {
    await seedCustomSkill('a', 'Old');
    const from = await customId('a');
    const to = await customId('b');
    const { receipts, before } = seedInstallReceipt(from);
    let markerFaults = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed')) {
            markerFaults++;
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return actual.mkdir(...args);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    expect(markerFaults).toBe(1);
    expect(await listedNames()).toEqual(['a']);
    const after: unknown = JSON.parse(fs.readFileSync(receipts, 'utf8'));
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toContain(to);
  });

  test('a rename whose commit marker fails puts the original back in place, whole', async () => {
    const original = await seedCustomSkill('a', 'Old');
    fs.writeFileSync(join(original, 'notes.md'), 'old notes');
    const skill = fs.readFileSync(join(original, 'SKILL.md'), 'utf8');
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    // Restored by the save itself, not left for recovery.
    expect(
      fs
        .readdirSync(await customDir())
        .filter((entry) => entry.startsWith('.canopy-skill-')),
    ).toEqual([]);
    expect(fs.readFileSync(join(original, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readFileSync(join(original, 'notes.md'), 'utf8')).toBe(
      'old notes',
    );
  });

  test('a rename whose commit marker fails puts back an original holding a symlink', async () => {
    const original = await seedCustomSkill('a', 'Old');
    const target = join(ownedRoot, 'shared-ref.md');
    fs.writeFileSync(target, 'shared');
    fs.symlinkSync(target, join(original, 'ref.md'));
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    jest.dontMock('node:fs/promises');
    expect(await listedNames()).toEqual(['a']);
    const { runSkillMutation } = await import('../skill-mutations');
    await runSkillMutation(() => Promise.resolve());
    expect(fs.readlinkSync(join(original, 'ref.md'))).toBe(target);
    expect(fs.readFileSync(target, 'utf8')).toBe('shared');
    expect(
      fs
        .readdirSync(await customDir())
        .filter((entry) => entry.startsWith('.canopy-skill-')),
    ).toEqual([]);
  });

  test('a restore moves the main file last whatever its case', async () => {
    const holder = await seedMovedAside('a');
    const moved = join(holder, 'a');
    fs.rmSync(join(moved, 'SKILL.md'));
    fs.writeFileSync(join(moved, 'skill.md'), 'main');
    fs.writeFileSync(join(moved, 'zz-notes.md'), 'notes');
    const order: string[] = [];
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          if (String(from).startsWith(`${moved}${sep}`))
            order.push(basename(String(from)));
          await actual.rename(from, to);
        },
      };
    });

    await recoverNow();
    expect(order).toEqual(['zz-notes.md', 'skill.md']);
  });

  test('an install that reserves the original name during a failed commit rollback never takes the original', async () => {
    const original = await seedCustomSkill('a', 'Old');
    fs.writeFileSync(join(original, 'notes.md'), 'old notes');
    const skill = fs.readFileSync(join(original, 'SKILL.md'), 'utf8');
    // A package install reserves with a plain mkdir and, on failure, removes
    // what it reserved.
    let installerOwns = false;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
        rename: async (
          ...args: Parameters<typeof actual.rename>
        ): Promise<void> => {
          await actual.rename(...args);
          // The failed copy has just left: the original name is free.
          if (String(args[1]).includes('.canopy-skill-trash-')) {
            fs.mkdirSync(original);
            installerOwns = true;
          }
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    expect(installerOwns).toBe(true);
    // The install fails and rolls back what it reserved.
    fs.rmSync(original, { recursive: true, force: true });
    jest.dontMock('node:fs/promises');
    await listedNames();
    const { runSkillMutation } = await import('../skill-mutations');
    await runSkillMutation(() => Promise.resolve());
    expect(fs.readFileSync(join(original, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readFileSync(join(original, 'notes.md'), 'utf8')).toBe(
      'old notes',
    );
  });

  test('recovery never follows a symlink out of the skills folder', async () => {
    const outside = join(ownedRoot, 'outside');
    const linkedSwap = join(outside, 'swap');
    fs.mkdirSync(join(linkedSwap, 'a'), { recursive: true });
    fs.writeFileSync(join(linkedSwap, 'a', 'SKILL.md'), 'outside');
    const linkedSource = join(outside, 'source');
    fs.mkdirSync(join(linkedSource, `.canopy-skill-trash-${SEEDED_ID}`), {
      recursive: true,
    });
    const custom = await customDir();
    fs.mkdirSync(custom, { recursive: true });
    fs.symlinkSync(linkedSwap, join(custom, `.canopy-skill-swap-${SEEDED_ID}`));

    // A swap entry that links out is left alone.
    await listedNames();
    const { runSkillMutation } = await import('../skill-mutations');
    await runSkillMutation(() => Promise.resolve());
    expect(fs.readFileSync(join(linkedSwap, 'a', 'SKILL.md'), 'utf8')).toBe(
      'outside',
    );
    expect(fs.existsSync(join(custom, 'a'))).toBe(false);

    // So is a custom source folder that is itself a link.
    fs.rmSync(custom, { recursive: true, force: true });
    fs.symlinkSync(linkedSource, custom);
    await listedNames();
    await runSkillMutation(() => Promise.resolve());
    expect(
      fs.existsSync(join(linkedSource, `.canopy-skill-trash-${SEEDED_ID}`)),
    ).toBe(true);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  test('an install that reserves the old name while recovery restores it never gets the restored copy', async () => {
    await seedMovedAside('a');
    const destination = join(await customDir(), 'a');
    // A package install reserves with a plain mkdir and, on failure, removes
    // what it reserved.
    let installerOwns = false;
    let raced = false;
    const install = (): void => {
      if (raced) return;
      raced = true;
      try {
        fs.mkdirSync(destination);
        installerOwns = true;
      } catch {
        installerOwns = false;
      }
    };
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        lstat: async (
          ...args: Parameters<typeof actual.lstat>
        ): Promise<unknown> => {
          try {
            return await actual.lstat(...args);
          } finally {
            if (String(args[0]) === destination) install();
          }
        },
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          try {
            return await actual.mkdir(...args);
          } finally {
            if (String(args[0]) === destination) install();
          }
        },
      };
    });

    expect((await save('b')).success).toBe(true);
    expect(raced).toBe(true);
    // The install fails and rolls back what it reserved.
    if (installerOwns) fs.rmSync(destination, { recursive: true, force: true });
    jest.dontMock('node:fs/promises');
    // Recovery's path check sees the name free and the installer takes it
    // there, so the restore's claim is refused and the copy is kept aside whole.
    expect(installerOwns).toBe(true);
    expect(await keptAside()).toEqual([`.canopy-skill-kept-${SEEDED_ID}`]);
    expect(
      fs.readFileSync(
        join(
          await customDir(),
          `.canopy-skill-kept-${SEEDED_ID}`,
          'a',
          'SKILL.md',
        ),
        'utf8',
      ),
    ).toBe('---\nname: a\ndescription: a skill\n---\n\nOld\n');
  });

  test('a restore whose move fails part way deletes nothing and finishes on the next run', async () => {
    const holder = await seedMovedAside('a');
    fs.writeFileSync(join(holder, 'a', 'notes.md'), 'old notes');
    const skill = fs.readFileSync(join(holder, 'a', 'SKILL.md'), 'utf8');
    const destination = join(await customDir(), 'a');
    let moved = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          // One entry moves; the second fails.
          if (dirname(String(to)) === destination && ++moved === 2)
            throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          await actual.rename(from, to);
        },
      };
    });

    expect((await save('b')).success).toBe(true);
    expect(moved).toBe(2);
    jest.dontMock('node:fs/promises');
    jest.resetModules();
    // One entry is at the old name and one still waits in the swap.
    expect(fs.readdirSync(destination)).toHaveLength(1);

    expect((await save('c')).success).toBe(true);
    expect(await listedNames()).toEqual(['a', 'b', 'c']);
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readFileSync(join(destination, 'notes.md'), 'utf8')).toBe(
      'old notes',
    );
    expect(fs.existsSync(holder)).toBe(false);
  }, 30_000);

  test('recovery leaves a folder it did not create, even one named like its staging', async () => {
    const custom = await customDir();
    const userFolders = [
      '.canopy-skill-stage-report',
      '.canopy-skill-trash-notes',
    ];
    for (const name of userFolders) {
      fs.mkdirSync(join(custom, name), { recursive: true });
      fs.writeFileSync(join(custom, name, 'SKILL.md'), 'user files');
    }

    expect((await save('b')).success).toBe(true);
    for (const name of userFolders)
      expect(fs.readFileSync(join(custom, name, 'SKILL.md'), 'utf8')).toBe(
        'user files',
      );
  });

  /**
   * A share update for the old name that arrives once the rename has moved
   * its link. It is never awaited inside the rename, as a share outside the
   * skill lock isn't; a writer that ran inside the lock would hang here.
   */
  function shareDuringRename(
    from: string,
    update: ShareRemoteMetadata,
    renameFails: boolean,
  ): { written: () => Promise<void> | undefined } {
    let written: Promise<void> | undefined;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed')) {
            const service = await import('../skill-service');
            written = service.writeSkillRemoteMetadata(from, update);
            if (renameFails)
              throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return actual.mkdir(...args);
        },
      };
    });
    return { written: () => written };
  }

  test('a share update that arrives during a rename waits for it and links the new name', async () => {
    await seedCustomSkill('a', 'Old');
    const from = await customId('a');
    fs.writeFileSync(linksPath(), JSON.stringify({ [from]: remote('ra') }));
    const newer = { ...remote('ra'), contentHash: 'newer' };
    const share = shareDuringRename(from, newer, false);

    expect((await save('b', 'a')).success).toBe(true);
    expect(share.written()).toBeDefined();
    await share.written();

    expect(storedLinks()).toEqual({ [await customId('b')]: newer });
    expect(await listedNames()).toEqual(['b']);
  });

  test('a failed rename never restores a link an outside editor cleared while it ran', async () => {
    await seedCustomSkill('a', 'Old');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('ra') }),
    );
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed')) {
            // The app's writers wait for the rename; only an outside edit
            // changes the store meanwhile.
            fs.writeFileSync(linksPath(), '{}');
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return actual.mkdir(...args);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    expect(storedLinks()).toEqual({});
    expect(await listedNames()).toEqual(['a']);
  });

  test('a share update that arrives during a rename that fails links the old name', async () => {
    await seedCustomSkill('a', 'Old');
    const from = await customId('a');
    fs.writeFileSync(linksPath(), JSON.stringify({ [from]: remote('ra') }));
    const newer = { ...remote('ra'), contentHash: 'newer' };
    const share = shareDuringRename(from, newer, true);

    expect((await save('b', 'a')).success).toBe(false);
    expect(share.written()).toBeDefined();
    await share.written();

    expect(storedLinks()).toEqual({ [from]: newer });
    expect(await listedNames()).toEqual(['a']);
  });

  test.each([
    'an entry move',
    'the swap listing',
    'the skills folder listing',
    'the swap path check',
    'the restore path check',
  ])(
    'a save of a skill whose interrupted restore is still unresolved is refused, and its files come back (%s fails)',
    async (fault) => {
      const holder = await seedMovedAside('a');
      const logo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
      fs.writeFileSync(join(holder, 'a', 'logo.png'), logo);
      const moved = join(holder, 'a');
      const skill = fs.readFileSync(join(moved, 'SKILL.md'), 'utf8');
      // A rollback restore that stopped part way: the claim is recorded and
      // still missing its entries.
      const claim = join(await customDir(), 'a');
      fs.mkdirSync(claim);
      const { dev, ino, birthtimeNs } = fs.lstatSync(claim, { bigint: true });
      fs.writeFileSync(
        join(holder, '.claimed'),
        `${dev}:${ino}:${birthtimeNs}`,
      );
      let faults = 0;
      let rootChecks = 0;
      const eio = (): Error =>
        Object.assign(new Error('i/o error'), { code: 'EIO' });
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          // A skills root that can't be resolved, once: at recovery's swap
          // check (the 1st time) or its restore's check (the 2nd). It clears
          // before the save runs.
          realpath: async (
            ...args: Parameters<typeof actual.realpath>
          ): Promise<unknown> => {
            if (String(args[0]) === skillsDir()) {
              rootChecks++;
              if (
                (fault === 'the swap path check' && rootChecks === 1) ||
                (fault === 'the restore path check' && rootChecks === 2)
              ) {
                faults++;
                throw eio();
              }
            }
            return actual.realpath(...args);
          },
          // An unreadable swap, or skills folder, names no skill, so every
          // save is refused.
          readdir: async (
            ...args: Parameters<typeof actual.readdir>
          ): Promise<unknown> => {
            const listed = String(args[0]);
            if (
              (fault === 'the swap listing' && listed === holder) ||
              (fault === 'the skills folder listing' &&
                listed === dirname(claim) &&
                faults === 0)
            ) {
              faults++;
              throw eio();
            }
            return actual.readdir(...args);
          },
          rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
            if (
              fault === 'an entry move' &&
              String(from).startsWith(`${moved}${sep}`)
            ) {
              faults++;
              throw eio();
            }
            await actual.rename(from, to);
          },
        };
      });

      // An editor that loaded the skill earlier saves it again.
      const saved = await save('a', 'a');
      expect(faults).toBeGreaterThan(0);
      expect(saved.success).toBe(false);
      jest.dontMock('node:fs/promises');
      jest.resetModules();

      await recoverNow();
      expect(fs.readFileSync(join(claim, 'logo.png'))).toEqual(logo);
      expect(fs.readFileSync(join(claim, 'SKILL.md'), 'utf8')).toBe(skill);
    },
    30_000,
  );

  test('a save spelled in another case than an unresolved restore is refused too', async () => {
    const holder = await seedMovedAside('Helper');
    const claim = join(await customDir(), 'Helper');
    fs.mkdirSync(claim);
    const { dev, ino, birthtimeNs } = fs.lstatSync(claim, { bigint: true });
    fs.writeFileSync(join(holder, '.claimed'), `${dev}:${ino}:${birthtimeNs}`);
    const moved = join(holder, 'Helper');
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          if (String(from).startsWith(`${moved}${sep}`))
            throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          await actual.rename(from, to);
        },
      };
    });

    const saved = await save('helper', 'helper');
    // On a case-insensitive volume, `helper` is the partial `Helper` folder.
    if (fs.existsSync(join(await customDir(), 'helper')))
      expect(saved).toEqual({
        success: false,
        error:
          "Couldn't save this skill while an interrupted save is being recovered. Try again.",
      });
    else expect(saved.success).toBe(false);
  });

  // POSIX only: Windows keeps no folder mode beyond a read-only flag.
  (process.platform === 'win32' ? test.skip : test)(
    'a rename whose commit marker fails puts the original back with its folder mode',
    async () => {
      const original = await seedCustomSkill('a', 'Old');
      fs.chmodSync(original, 0o700);
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          mkdir: async (
            ...args: Parameters<typeof actual.mkdir>
          ): Promise<string | undefined> => {
            if (String(args[0]).endsWith('.committed'))
              throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
            return actual.mkdir(...args);
          },
        };
      });

      expect((await save('b', 'a')).success).toBe(false);
      expect(fs.statSync(original).mode & 0o777).toBe(0o700);
    },
  );

  test('a package whose root name starts with a dot still installs into its local folder', async () => {
    const requested = (): Promise<never> =>
      Promise.reject(new Error('package requested'));
    jest.doMock('../../pipelines/canopy-server-client', (): object => ({
      getSkillPackage: requested,
      getSkillPackageBlob: requested,
      getPublicSkillPackage: requested,
      getPublicSkillPackageBlob: requested,
    }));
    const { installSkillCapabilityPackage } =
      await import('../skill-package-install');

    // The root name is the package's lookup key, not a folder; the guard
    // reaches only the local folder name, so the install goes on to fetch.
    await expect(
      installSkillCapabilityPackage({
        remoteId: 'r',
        skillName: 'helper',
        primaryRootName: '.helper',
        packageRef: { version: 1, digest: 'sha256:abc' },
      }),
    ).rejects.toThrow('package requested');
    await expect(
      installSkillCapabilityPackage({
        remoteId: 'r',
        skillName: '.helper',
        primaryRootName: 'helper',
        packageRef: { version: 1, digest: 'sha256:abc' },
      }),
    ).rejects.toThrow('Invalid skillName');
  });

  test('a restore never renames onto an existing folder, which Windows refuses', async () => {
    await seedMovedAside('a');
    const destination = join(await customDir(), 'a');
    // Windows can't rename a folder onto any existing folder, empty or not.
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          if (fs.existsSync(String(to)))
            throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
          await actual.rename(from, to);
        },
      };
    });
    expect((await save('b')).success).toBe(true);
    jest.dontMock('node:fs/promises');

    expect(await listedNames()).toEqual(['a', 'b']);
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toContain(
      'Old',
    );
  });

  test('a restore an exit cut short after its claim resumes on the next run', async () => {
    await seedMovedAside('a');
    const destination = join(await customDir(), 'a');
    let exited = false;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      const alive = (): void => {
        if (exited) throw new Error('the process exited');
      };
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          alive();
          return actual.mkdir(...args);
        },
        rmdir: async (
          ...args: Parameters<typeof actual.rmdir>
        ): Promise<void> => {
          alive();
          await actual.rmdir(...args);
        },
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          alive();
          // The first move into the old name is where the process exits.
          if (String(to).startsWith(destination)) {
            exited = true;
            throw new Error('the process exited');
          }
          await actual.rename(from, to);
        },
      };
    });
    await listedNames();
    const { runSkillMutation } = await import('../skill-mutations');
    await runSkillMutation(() => Promise.resolve());
    expect(exited).toBe(true);
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    expect((await save('b')).success).toBe(true);
    expect(await listedNames()).toEqual(['a', 'b']);
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toContain(
      'Old',
    );
  }, 30_000);

  test('an exit during a failed save’s rollback never leaves the skill unlisted', async () => {
    await seedCustomSkill('a', 'Old');
    const live = join(await customDir(), 'a');
    let exited = false;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      const alive = (): void => {
        if (exited) throw new Error('the process exited');
      };
      let markerFailed = false;
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          alive();
          if (String(args[0]).endsWith('.committed')) {
            markerFailed = true;
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return actual.mkdir(...args);
        },
        // The rollback's first touch of the failed copy at the live path is
        // where the process exits: a delete gets part way first.
        rm: async (...args: Parameters<typeof actual.rm>): Promise<void> => {
          alive();
          if (markerFailed && String(args[0]) === live) {
            fs.rmSync(join(live, 'SKILL.md'));
            exited = true;
            throw new Error('the process exited');
          }
          await actual.rm(...args);
        },
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          alive();
          if (markerFailed && String(from) === live) {
            exited = true;
            throw new Error('the process exited');
          }
          await actual.rename(from, to);
        },
      };
    });
    await save('a', 'a');
    expect(exited).toBe(true);
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    await listedNames();
    const { runSkillMutation } = await import('../skill-mutations');
    await runSkillMutation(() => Promise.resolve());
    expect(await listedNames()).toEqual(['a']);
  }, 30_000);

  test('a rename rollback keeps the install receipt until the renamed copy is gone', async () => {
    await seedCustomSkill('a', 'Old');
    const from = await customId('a');
    const to = await customId('b');
    const renamed = join(await customDir(), 'b');
    const { receipts } = seedInstallReceipt(from);
    let exited = false;
    let renamedLiveWhenReceiptUndone: boolean | undefined;
    jest.doMock('../../lib/resource-install-receipts', (): object => {
      const actual = jest.requireActual<typeof InstallReceipts>(
        '../../lib/resource-install-receipts',
      );
      return {
        ...actual,
        createResourceInstallReceiptsStore: (
          ...args: Parameters<typeof actual.createResourceInstallReceiptsStore>
        ): object => {
          const store = actual.createResourceInstallReceiptsStore(...args);
          return {
            ...store,
            rollbackInstall: async (
              ...rollback: Parameters<typeof store.rollbackInstall>
            ): Promise<void> => {
              await store.rollbackInstall(...rollback);
              renamedLiveWhenReceiptUndone = fs.existsSync(renamed);
              // The process exits right after the receipt is undone.
              exited = true;
            },
          };
        },
      };
    });
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      const alive = (): void => {
        if (exited) throw new Error('the process exited');
      };
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          alive();
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
        rm: async (...args: Parameters<typeof actual.rm>): Promise<void> => {
          alive();
          await actual.rm(...args);
        },
        rename: async (src: FsPathLike, dest: FsPathLike): Promise<void> => {
          alive();
          await actual.rename(src, dest);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    expect(renamedLiveWhenReceiptUndone).toBe(false);
    expect(fs.readFileSync(receipts, 'utf8')).not.toContain(to);
  });

  test('a resume never writes into a folder that replaced its claim', async () => {
    await seedMovedAside('a');
    const destination = join(await customDir(), 'a');
    await interruptRestoreAt(destination);
    // Another writer replaces the empty claim with its own skill.
    fs.rmSync(destination, { recursive: true, force: true });
    await seedCustomSkill('a', 'Replacement');
    const replacement = fs.readFileSync(join(destination, 'SKILL.md'), 'utf8');

    await recoverNow();
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(
      replacement,
    );
    expect(fs.readdirSync(destination)).toEqual(['SKILL.md']);
    const custom = await customDir();
    const kept = fs
      .readdirSync(custom)
      .filter((name) => name.startsWith('.canopy-skill-kept-'));
    expect(kept).toHaveLength(1);
    expect(
      fs.readFileSync(join(custom, kept[0], 'a', 'SKILL.md'), 'utf8'),
    ).toContain('Old');
  }, 30_000);

  test('a resume never follows a claim replaced by a symlink', async () => {
    await seedMovedAside('a');
    const destination = join(await customDir(), 'a');
    await interruptRestoreAt(destination);
    const outside = join(ownedRoot, 'outside-claim');
    fs.mkdirSync(outside, { recursive: true });
    fs.rmSync(destination, { recursive: true, force: true });
    fs.symlinkSync(outside, destination);

    await recoverNow();
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(outside, { recursive: true, force: true });
  }, 30_000);

  test('a restore refuses an old copy holding a symlink', async () => {
    const holder = await seedMovedAside('a');
    const outside = join(ownedRoot, 'outside-target');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(join(outside, 'secret.txt'), 'outside');
    fs.symlinkSync(join(outside, 'secret.txt'), join(holder, 'a', 'link.txt'));

    await recoverNow();
    // The copy is kept aside, never made live with a link out.
    expect(fs.existsSync(join(await customDir(), 'a'))).toBe(false);
    expect(fs.readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe(
      'outside',
    );
    fs.rmSync(outside, { recursive: true, force: true });
  });

  test('a restore whose claim fails with an i/o error retries on the next run', async () => {
    await seedMovedAside('a');
    const destination = join(await customDir(), 'a');
    let failed = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]) === destination && failed++ === 0)
            throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          return actual.mkdir(...args);
        },
      };
    });
    await recoverNow();
    expect(failed).toBe(1);
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toContain(
      'Old',
    );
  }, 30_000);

  test('a resume whose claim record cannot be read retries on the next run', async () => {
    const holder = await seedMovedAside('a');
    fs.writeFileSync(join(holder, 'a', 'notes.md'), 'old notes');
    const skill = fs.readFileSync(join(holder, 'a', 'SKILL.md'), 'utf8');
    const destination = join(await customDir(), 'a');
    await interruptRestoreAt(destination, 1);
    expect(fs.readdirSync(destination)).toHaveLength(1);
    let failed = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        readFile: async (
          ...args: Parameters<typeof actual.readFile>
        ): Promise<string | Buffer> => {
          const [file] = args;
          if (
            typeof file === 'string' &&
            file.endsWith('.claimed') &&
            failed++ === 0
          )
            throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          return actual.readFile(...args);
        },
      };
    });
    await recoverNow();
    expect(failed).toBe(1);
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    await recoverNow();
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readFileSync(join(destination, 'notes.md'), 'utf8')).toBe(
      'old notes',
    );
    expect(fs.existsSync(holder)).toBe(false);
    expect(
      fs
        .readdirSync(await customDir())
        .filter((name) => name.startsWith('.canopy-skill-kept-')),
    ).toEqual([]);
  }, 30_000);

  // Case variants too: macOS and Windows volumes resolve them as the marker.
  test.each([
    '.committed',
    '.claimed',
    '.origin',
    '.CLAIMED',
    '.Committed',
    '.Origin',
  ])(
    'a rename of a skill named %s is refused and its copy stays in place',
    async (name) => {
      const original = join(await seedCustomSkill(name, 'Legacy'), 'SKILL.md');
      const skill = fs.readFileSync(original, 'utf8');
      let exited = false;
      let asideMoved = false;
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        const alive = (): void => {
          if (exited) throw new Error('the process exited');
        };
        return {
          ...actual,
          mkdir: async (
            ...args: Parameters<typeof actual.mkdir>
          ): Promise<string | undefined> => {
            alive();
            return actual.mkdir(...args);
          },
          rm: async (...args: Parameters<typeof actual.rm>): Promise<void> => {
            alive();
            await actual.rm(...args);
          },
          rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
            alive();
            // The process exits once the old copy is in the swap.
            if (asideMoved) {
              exited = true;
              throw new Error('the process exited');
            }
            await actual.rename(from, to);
            if (String(to).includes('.canopy-skill-swap-')) asideMoved = true;
          },
        };
      });
      // Refused before anything moves: the copy stays where it was, and no
      // swap holds it.
      expect(await save('renamed', name)).toMatchObject({
        success: false,
        error: `Couldn't save this skill because ${name} is a reserved name. Save its content as a new skill with another name.`,
      });
      expect(
        fs
          .readdirSync(await customDir())
          .filter((entry) => entry.startsWith('.canopy-skill-swap-')),
      ).toEqual([]);
      jest.dontMock('node:fs/promises');
      jest.resetModules();

      await recoverNow();
      expect(fs.readFileSync(original, 'utf8')).toBe(skill);
      expect(
        fs
          .readdirSync(await customDir())
          .filter((entry) => entry.startsWith('.canopy-skill-')),
      ).toEqual([]);
    },
    30_000,
  );

  test('an interrupted save of a dot-named skill never discards its old copy', async () => {
    await seedMovedAside('.helper');
    await recoverNow();
    const custom = await customDir();
    const copies = [
      join(custom, '.helper'),
      ...fs
        .readdirSync(custom)
        .filter((name) => name.startsWith('.canopy-skill-kept-'))
        .map((name) => join(custom, name, '.helper')),
    ].filter((dir) => fs.existsSync(join(dir, 'SKILL.md')));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(join(copies[0], 'SKILL.md'), 'utf8')).toContain(
      'Old',
    );
  });

  test('a resume never replaces a file another writer put in its claim', async () => {
    const holder = await seedMovedAside('a');
    fs.writeFileSync(join(holder, 'a', 'notes.md'), 'old notes');
    const destination = join(await customDir(), 'a');
    await interruptRestoreAt(destination, 1);
    const [waiting] = fs.readdirSync(join(holder, 'a'));
    // A Collections install, which takes no lock, adds the same file.
    fs.writeFileSync(join(destination, waiting), 'install bytes');

    await recoverNow();
    expect(fs.readFileSync(join(destination, waiting), 'utf8')).toBe(
      'install bytes',
    );
    const custom = await customDir();
    const kept = fs
      .readdirSync(custom)
      .filter((name) => name.startsWith('.canopy-skill-kept-'));
    expect(kept).toHaveLength(1);
    expect(fs.existsSync(join(custom, kept[0], 'a', waiting))).toBe(true);
  }, 30_000);

  test.each([
    ['flushes the copy’s move before it undoes the receipt', false],
    ['whose flush fails keeps the receipt', true],
  ])('a rename rollback %s', async (_label, flushFails) => {
    await seedCustomSkill('a', 'Old');
    const to = await customId('b');
    const { receipts } = seedInstallReceipt(await customId('a'));
    const events: string[] = [];
    jest.doMock('../../lib/atomic-file', (): object => {
      const actual = jest.requireActual<typeof LocalAtomicFile>(
        '../../lib/atomic-file',
      );
      return {
        ...actual,
        syncDirectory: async (dir: string): Promise<void> => {
          if (!events.includes('marker failed'))
            return actual.syncDirectory(dir);
          events.push('flush');
          if (flushFails)
            throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          await actual.syncDirectory(dir);
        },
      };
    });
    jest.doMock('../../lib/resource-install-receipts', (): object => {
      const actual = jest.requireActual<typeof InstallReceipts>(
        '../../lib/resource-install-receipts',
      );
      return {
        ...actual,
        createResourceInstallReceiptsStore: (
          ...args: Parameters<typeof actual.createResourceInstallReceiptsStore>
        ): object => {
          const store = actual.createResourceInstallReceiptsStore(...args);
          return {
            ...store,
            rollbackInstall: (
              ...rollback: Parameters<typeof store.rollbackInstall>
            ): Promise<void> => {
              events.push('receipt undone');
              return store.rollbackInstall(...rollback);
            },
          };
        },
      };
    });
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed')) {
            events.push('marker failed');
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return actual.mkdir(...args);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    if (flushFails) {
      expect(events).toEqual(['marker failed', 'flush']);
      expect(fs.readFileSync(receipts, 'utf8')).toContain(to);
    } else {
      // The restored folder's claim, then the skills folder.
      expect(events).toEqual([
        'marker failed',
        'flush',
        'flush',
        'receipt undone',
      ]);
      expect(fs.readFileSync(receipts, 'utf8')).not.toContain(to);
    }
  });

  /** An old copy with two supporting files beside its SKILL.md. */
  async function seedSupportedAside(): Promise<string> {
    const holder = await seedMovedAside('a');
    fs.writeFileSync(join(holder, 'a', 'notes.md'), 'old notes');
    fs.writeFileSync(join(holder, 'a', 'extra.md'), 'old extra');
    return holder;
  }

  test('a part-restored skill is not listed until its restore finishes', async () => {
    await seedSupportedAside();
    const destination = join(await customDir(), 'a');
    // Both supporting files are back; the process exits before the last move.
    await interruptRestoreAt(destination, 2);
    expect(fs.readdirSync(destination)).toHaveLength(2);
    const { loadSkills } = await import('../skill-service');
    const listed = loadSkills();
    expect(listed.data?.map((skill) => skill.name)).toEqual([]);

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect((await save('a', 'a')).success).toBe(true);
    expect(fs.readFileSync(join(destination, 'notes.md'), 'utf8')).toBe(
      'old notes',
    );
    expect(fs.readFileSync(join(destination, 'extra.md'), 'utf8')).toBe(
      'old extra',
    );
  }, 30_000);

  test.each([
    ['an empty claim', 0],
    ['a part-filled claim', 2],
  ])(
    'a raw import during an interrupted restore into %s takes the next name',
    async (_label, moved) => {
      const holder = await seedSupportedAside();
      const skill = fs.readFileSync(join(holder, 'a', 'SKILL.md'), 'utf8');
      const destination = join(await customDir(), 'a');
      await interruptRestoreAt(destination, moved);
      const { writeRawSkill } = await import('../skill-service');
      const imported = writeRawSkill({
        skillName: 'a',
        rawSkill: '---\nname: a\ndescription: imported\n---\n\nImported\n',
      });
      expect(imported.skillName).toBe('a-2');

      await recoverNow();
      expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(
        skill,
      );
      expect(fs.readdirSync(destination).sort()).toEqual([
        'SKILL.md',
        'extra.md',
        'notes.md',
      ]);
      expect(
        fs.readFileSync(join(await customDir(), 'a-2', 'SKILL.md'), 'utf8'),
      ).toContain('Imported');
      expect(fs.existsSync(holder)).toBe(false);
    },
    30_000,
  );

  test('a restore whose half-filled claim was deleted keeps the rest aside', async () => {
    const holder = await seedSupportedAside();
    const destination = join(await customDir(), 'a');
    await interruptRestoreAt(destination, 1);
    const waiting = fs.readdirSync(join(holder, 'a')).sort();
    // Something outside recovery removes the unlisted, half-filled claim.
    fs.rmSync(destination, { recursive: true, force: true });

    await recoverNow();
    expect(fs.existsSync(destination)).toBe(false);
    expect(await listedNames()).toEqual([]);
    const custom = await customDir();
    const kept = fs
      .readdirSync(custom)
      .filter((name) => name.startsWith('.canopy-skill-kept-'));
    expect(kept).toHaveLength(1);
    expect(fs.readdirSync(join(custom, kept[0], 'a')).sort()).toEqual(waiting);
  }, 30_000);

  test('a stray temp file beside the old copy never sends the swap aside', async () => {
    const holder = await seedMovedAside('a');
    // What an interrupted atomic write of the record leaves behind.
    fs.writeFileSync(
      join(holder, `.claimed.4242.${SEEDED_ID}.tmp`),
      'torn record',
    );

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(
      fs.readFileSync(join(await customDir(), 'a', 'SKILL.md'), 'utf8'),
    ).toContain('Old');
    expect(fs.existsSync(holder)).toBe(false);
  });

  test('a restore whose claim record write fails retries on the next run', async () => {
    const holder = await seedSupportedAside();
    const skill = fs.readFileSync(join(holder, 'a', 'SKILL.md'), 'utf8');
    const destination = join(await customDir(), 'a');
    let failed = 0;
    jest.doMock('../../lib/atomic-file', (): object => {
      const actual = jest.requireActual<typeof LocalAtomicFile>(
        '../../lib/atomic-file',
      );
      return {
        ...actual,
        writeFileAtomically: async (
          ...args: Parameters<typeof actual.writeFileAtomically>
        ): Promise<void> => {
          if (String(args[0]).endsWith('.claimed') && failed++ === 0)
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          await actual.writeFileAtomically(...args);
        },
      };
    });
    await recoverNow();
    expect(failed).toBe(1);
    jest.dontMock('../../lib/atomic-file');
    jest.resetModules();

    await recoverNow();
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readdirSync(destination).sort()).toEqual([
      'SKILL.md',
      'extra.md',
      'notes.md',
    ]);
    expect(fs.existsSync(holder)).toBe(false);
    expect(
      fs
        .readdirSync(await customDir())
        .filter((name) => name.startsWith('.canopy-skill-kept-')),
    ).toEqual([]);
  }, 30_000);

  test('a restore whose new claim cannot be identified retries on the next run', async () => {
    const holder = await seedSupportedAside();
    const skill = fs.readFileSync(join(holder, 'a', 'SKILL.md'), 'utf8');
    const destination = join(await customDir(), 'a');
    let failed = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        lstat: async (
          ...args: Parameters<typeof actual.lstat>
        ): Promise<unknown> => {
          const [target, options] = args;
          // The lookup right after the claim mkdir fails once.
          if (
            target === destination &&
            options?.bigint === true &&
            failed++ === 0
          )
            throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          return actual.lstat(...args);
        },
      };
    });
    await recoverNow();
    expect(failed).toBeGreaterThan(0);
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    await recoverNow();
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readdirSync(destination).sort()).toEqual([
      'SKILL.md',
      'extra.md',
      'notes.md',
    ]);
    expect(
      fs
        .readdirSync(await customDir())
        .filter((name) => name.startsWith('.canopy-skill-kept-')),
    ).toEqual([]);
  }, 30_000);

  test('a raw import whose SKILL.md write fails leaves no folder, so a retry keeps its name', async () => {
    const rawSkill = '---\nname: a\ndescription: imported\n---\n\nImported\n';
    const skillMd = join(await customDir(), 'a', 'SKILL.md');
    let failed = 0;
    jest.doMock('fs', (): object => {
      const actual = jest.requireActual<typeof NodeFs>('fs');
      // The open succeeds; the write to its descriptor fails, once.
      let opened: number | null = null;
      return {
        ...actual,
        openSync: (...args: Parameters<typeof actual.openSync>): number => {
          const fd = actual.openSync(...args);
          if (args[0] === skillMd) opened = fd;
          return fd;
        },
        writeFileSync: (
          ...args: Parameters<typeof actual.writeFileSync>
        ): void => {
          if (opened !== null && args[0] === opened && failed++ === 0)
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          actual.writeFileSync(...args);
        },
      };
    });
    const { writeRawSkill } = await import('../skill-service');
    expect(() => writeRawSkill({ skillName: 'a', rawSkill })).toThrow(
      'no space',
    );
    expect(failed).toBe(1);
    expect(fs.existsSync(join(await customDir(), 'a'))).toBe(false);
    jest.dontMock('fs');
    jest.resetModules();

    const retried = await import('../skill-service');
    expect(retried.writeRawSkill({ skillName: 'a', rawSkill }).skillName).toBe(
      'a',
    );
    expect(fs.readFileSync(skillMd, 'utf8')).toContain('Imported');
  }, 30_000);

  test.each([
    ['flushes the moved entries before it discards the swap', false],
    ['whose flush fails keeps the swap for the next run', true],
  ])(
    'a restore %s',
    async (_label, flushFails) => {
      const holder = await seedSupportedAside();
      const skill = fs.readFileSync(join(holder, 'a', 'SKILL.md'), 'utf8');
      const custom = await customDir();
      const destination = join(custom, 'a');
      const events: string[] = [];
      jest.doMock('../../lib/atomic-file', (): object => {
        const actual = jest.requireActual<typeof LocalAtomicFile>(
          '../../lib/atomic-file',
        );
        return {
          ...actual,
          syncDirectory: async (dir: string): Promise<void> => {
            if (events.includes('move')) {
              events.push(
                `flush ${dir === destination ? 'claim' : dir === custom ? 'source' : dir}`,
              );
              if (flushFails)
                throw Object.assign(new Error('i/o error'), { code: 'EIO' });
            }
            await actual.syncDirectory(dir);
          },
        };
      });
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
            if (dirname(String(to)) === destination) {
              if (events.at(-1) !== 'move') events.push('move');
            } else if (String(from) === holder) events.push('discard');
            await actual.rename(from, to);
          },
          rmdir: async (
            ...args: Parameters<typeof actual.rmdir>
          ): Promise<void> => {
            if (String(args[0]) === join(holder, 'a'))
              events.push('source removed');
            await actual.rmdir(...args);
          },
        };
      });
      await recoverNow();
      jest.dontMock('node:fs/promises');
      jest.dontMock('../../lib/atomic-file');
      jest.resetModules();

      if (flushFails) {
        expect(events).toEqual(['move', 'flush claim']);
        expect(fs.existsSync(join(holder, '.claimed'))).toBe(true);
        await recoverNow();
      } else {
        expect(events).toEqual([
          'move',
          'flush claim',
          'flush source',
          'source removed',
          'discard',
        ]);
      }
      expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(
        skill,
      );
      expect(fs.readdirSync(destination).sort()).toEqual([
        'SKILL.md',
        'extra.md',
        'notes.md',
      ]);
      expect(fs.existsSync(holder)).toBe(false);
    },
    30_000,
  );

  test('a resume whose claim identity cannot be read retries on the next run', async () => {
    const holder = await seedMovedAside('a');
    fs.writeFileSync(join(holder, 'a', 'notes.md'), 'old notes');
    const skill = fs.readFileSync(join(holder, 'a', 'SKILL.md'), 'utf8');
    const destination = join(await customDir(), 'a');
    await interruptRestoreAt(destination, 1);
    let failed = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        lstat: async (
          ...args: Parameters<typeof actual.lstat>
        ): Promise<unknown> => {
          const [target, options] = args;
          if (
            target === destination &&
            options?.bigint === true &&
            failed++ === 0
          )
            throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          return actual.lstat(...args);
        },
      };
    });
    await recoverNow();
    expect(failed).toBe(1);
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    await recoverNow();
    expect(fs.readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readFileSync(join(destination, 'notes.md'), 'utf8')).toBe(
      'old notes',
    );
    expect(fs.existsSync(holder)).toBe(false);
    expect(
      fs
        .readdirSync(await customDir())
        .filter((name) => name.startsWith('.canopy-skill-kept-')),
    ).toEqual([]);
  }, 30_000);

  test('a rename onto a name another origin’s receipt keeps is refused before anything moves', async () => {
    await seedCustomSkill('a', 'Old');
    const { receipts } = seedInstallReceipt(await customId('a'));
    const foreign = foreignRow(await customId('b'));
    editReceipts(receipts, (byAccount) => {
      byAccount.acct = [...(byAccount.acct ?? []), foreign];
    });
    const dir = await customDir();
    const moved: string[] = [];
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          moved.push(String(from), String(to));
          await actual.rename(from, to);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    // Refused before the swap: neither name is ever renamed from or to.
    expect(
      moved.filter((at) => at === join(dir, 'a') || at === join(dir, 'b')),
    ).toEqual([]);
    expect(
      fs.readdirSync(dir).filter((name) => name.startsWith('.canopy-skill-')),
    ).toEqual([]);
    expect(await listedNames()).toEqual(['a']);
    expect(fs.readFileSync(join(dir, 'a', 'SKILL.md'), 'utf8')).toMatch(/Old/);
    expect(receiptRows(receipts).acct).toContainEqual(foreign);
    expect(receiptAliases(receipts)).not.toContain(await customId('b'));
  });

  test('a rename whose new name another origin’s receipt takes during its swap is refused by the receipt write and rolled back', async () => {
    await seedCustomSkill('a', 'Old');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('ra') }),
    );
    const { receipts } = seedInstallReceipt(await customId('a'));
    const foreign = foreignRow(await customId('b'));
    let taken = 0;
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          writeFileAtomicallySync: (
            ...args: Parameters<typeof actual.writeFileAtomicallySync>
          ): void => {
            actual.writeFileAtomicallySync(...args);
            // Between the link move and the receipt write, as an install
            // that takes no skill lock records one.
            if (String(args[0]) === linksPath() && taken++ === 0)
              editReceipts(receipts, (byAccount) => {
                byAccount.acct = [...(byAccount.acct ?? []), foreign];
              });
          },
        };
      },
    );

    expect((await save('b', 'a')).success).toBe(false);
    expect(taken).toBeGreaterThan(0);
    expect(await listedNames()).toEqual(['a']);
    expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
    expect(receiptRows(receipts).acct).toContainEqual(foreign);
    expect(receiptAliases(receipts)).not.toContain(await customId('b'));
  });

  test('a rename onto a name its own origin’s receipt removed makes that alias live again', async () => {
    await seedCustomSkill('a', 'Old');
    const { receipts } = seedInstallReceipt(await customId('a'));
    addRemovedAlias(receipts, await customId('b'));

    expect((await save('b', 'a')).success).toBe(true);
    expect(receiptAliases(receipts)).toContain(await customId('b'));
    expect(receiptField(receipts, 'uninstalledLocalResourceIds')).toEqual([
      'custom:app/gone',
    ]);
  });

  test('a rename rollback cut short once its copy left the live path puts the old copy, receipt and link back on recovery', async () => {
    await seedCustomSkill('a', 'Old');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('ra') }),
    );
    const { receipts } = seedInstallReceipt(await customId('a'));
    let trashed = false;
    let cut = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          await actual.rename(from, to);
          if (String(to).includes('.canopy-skill-trash-')) trashed = true;
        },
        // The restore's first write after its claim: what an exit right
        // after the trash rename leaves, as the claim is undone.
        chmod: async (target: FsPathLike, mode: number): Promise<void> => {
          if (trashed && cut++ === 0)
            throw Object.assign(new Error('the process exited'), {
              code: 'EIO',
            });
          await actual.chmod(target, mode);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    expect(cut).toBe(1);
    // The new copy is in trash, the old one in the swap, and the link and
    // receipt still name the new name.
    expect(storedLinks()).toEqual({ [await customId('b')]: remote('ra') });
    expect(receiptAliases(receipts)).toContain(await customId('b'));
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
    expect(receiptAliases(receipts)).not.toContain(await customId('b'));
    expect(
      fs
        .readdirSync(await customDir())
        .filter((name) => name.startsWith('.canopy-skill-')),
    ).toEqual([]);
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('a rename rollback restores the link even when the receipt undo fails', async () => {
    await seedCustomSkill('a', 'Old');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('ra') }),
    );
    seedInstallReceipt(await customId('a'));
    jest.doMock('../../lib/resource-install-receipts', (): object => {
      const actual = jest.requireActual<typeof InstallReceipts>(
        '../../lib/resource-install-receipts',
      );
      return {
        ...actual,
        createResourceInstallReceiptsStore: (
          ...args: Parameters<typeof actual.createResourceInstallReceiptsStore>
        ): object => ({
          ...actual.createResourceInstallReceiptsStore(...args),
          rollbackInstall: (): Promise<void> =>
            Promise.reject(new Error('receipt store unavailable')),
        }),
      };
    });
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
      };
    });

    expect((await save('b', 'a')).success).toBe(false);
    expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
  });

  test('a rename whose rollback restore fails puts its receipt and link back on recovery, however often it runs', async () => {
    await seedCustomSkill('a', 'Old');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('ra') }),
    );
    const { receipts } = seedInstallReceipt(await customId('a'));
    const restored = join(await customDir(), 'a');
    let flushFaults = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
      };
    });
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          syncDirectory: async (dir: string): Promise<void> => {
            // The rollback can't flush the folder it put back.
            if (dir === restored && flushFaults++ === 0)
              throw Object.assign(new Error('flush failed'), { code: 'EIO' });
            await actual.syncDirectory(dir);
          },
        };
      },
    );
    expect((await save('b', 'a')).success).toBe(false);
    expect(flushFaults).toBe(1);
    jest.dontMock('node:fs/promises');
    jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
    jest.resetModules();

    // The first recovery can't discard the swap, so the next reconciles again.
    let discardFaults = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          if (
            String(from).includes('.canopy-skill-swap-') &&
            String(to).includes('.canopy-skill-trash-') &&
            discardFaults++ === 0
          )
            throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          await actual.rename(from, to);
        },
      };
    });
    await recoverNow();
    expect(discardFaults).toBe(1);
    // Reconciled before the failed cleanup: the retry only removes the swap.
    const reconciled = async (): Promise<void> => {
      expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
      const aliases = receiptAliases(receipts);
      expect(aliases).toContain(await customId('a'));
      expect(aliases).not.toContain(await customId('b'));
    };
    await reconciled();
    expect(await swapsLeft()).toHaveLength(1);
    jest.dontMock('node:fs/promises');
    jest.resetModules();
    await recoverNow();

    expect(await listedNames()).toEqual(['a']);
    await reconciled();
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('a swap whose intent can’t be read stays, and its skill waits for it', async () => {
    const holder = await seedMovedAside('a');
    fs.writeFileSync(join(holder, '.origin'), '{"version":');

    await recoverNow();
    expect(fs.existsSync(join(holder, 'a', 'SKILL.md'))).toBe(true);
    expect(await listedNames()).toEqual([]);
    expect((await save('a')).success).toBe(false);
  }, 30_000);

  /**
   * Renames `a` to `b`, past its link move, then fails the commit, and the
   * rollback can't flush the folder it put back: the swap and its intent
   * stay, with `b` gone and the link at `b`.
   */
  async function leaveRenameUnsettled(): Promise<void> {
    const restored = join(await customDir(), 'a');
    let flushFaults = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (String(args[0]).endsWith('.committed'))
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return actual.mkdir(...args);
        },
      };
    });
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          syncDirectory: async (dir: string): Promise<void> => {
            if (dir === restored && flushFaults++ === 0)
              throw Object.assign(new Error('flush failed'), { code: 'EIO' });
            await actual.syncDirectory(dir);
          },
        };
      },
    );
    expect((await save('b', 'a')).success).toBe(false);
    expect(flushFaults).toBe(1);
    jest.dontMock('node:fs/promises');
    jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
    jest.resetModules();
  }

  test('a share deleted before recovery settles a rename never comes back at the new name the rename linked before', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    // `b` holds a link whose folder went: the rename saves it in its intent.
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    expect(storedLinks()).toEqual({ [b]: remote('ra') });

    // Before any listing queues recovery, the user deletes `b`'s old share.
    const { clearSkillRemoteMetadataByRemoteId } =
      await import('../skill-service');
    await clearSkillRemoteMetadataByRemoteId('rp');
    await recoverNow();

    expect(await listedNames()).toEqual(['a']);
    expect(storedLinks()).toEqual({ [a]: remote('ra') });
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('a delete of the renamed skill’s share before recovery puts back the new name’s earlier link', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    // `b` held another share's link: the rename saves it in its intent.
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    expect(storedLinks()).toEqual({ [b]: remote('ra') });

    const { clearSkillRemoteMetadataByRemoteId } =
      await import('../skill-service');
    await clearSkillRemoteMetadataByRemoteId('ra');
    // The rollback writes back what the move overwrote; the deleted share's
    // link goes nowhere.
    expect(storedLinks()).toEqual({ [b]: remote('rp') });
    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(storedLinks()).toEqual({ [b]: remote('rp') });
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('a share delete that exits once its recovery settled a rename never leaves the deleted share’s link', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    expect(storedLinks()).toEqual({ [b]: remote('ra') });

    // The delete's recovery settles the rename, and the app exits as the
    // swap goes: no later write reaches the links file.
    let exited = false;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          await actual.rename(from, to);
          if (
            String(from).includes('.canopy-skill-swap-') &&
            String(to).includes('.canopy-skill-trash-')
          )
            exited = true;
        },
      };
    });
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          writeFileAtomicallySync: (
            ...args: Parameters<typeof actual.writeFileAtomicallySync>
          ): void => {
            if (exited) throw new Error('the process exited');
            actual.writeFileAtomicallySync(...args);
          },
        };
      },
    );
    const { clearSkillRemoteMetadataByRemoteId } =
      await import('../skill-service');
    await clearSkillRemoteMetadataByRemoteId('rp').catch(() => 0);
    expect(exited).toBe(true);
    jest.dontMock('node:fs/promises');
    jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
    jest.resetModules();

    await recoverNow();
    expect(storedLinks()).toEqual({ [a]: remote('ra') });
    expect(await listedNames()).toEqual(['a']);
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('recovery never puts the new name’s earlier link on a folder another writer puts there while it settles', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    // An install that takes no skill lock fills the free name after
    // recovery's emptiness check, as it reads the deleted-share list.
    const custom = await customDir();
    let installs = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        open: async (
          ...args: Parameters<typeof actual.open>
        ): ReturnType<typeof actual.open> => {
          if (
            String(args[0]).endsWith('.deleted-share-remotes.json') &&
            installs++ === 0
          ) {
            fs.mkdirSync(join(custom, 'b'));
            fs.writeFileSync(
              join(custom, 'b', 'SKILL.md'),
              '---\nname: b\ndescription: b skill\n---\n\nOther writer\n',
            );
          }
          return actual.open(...args);
        },
      };
    });
    await recoverNow();
    expect(installs).toBe(1);
    jest.dontMock('node:fs/promises');
    jest.resetModules();

    expect(await listedNames()).toEqual(['a', 'b']);
    // Keep-in-step would upload the other writer's folder to `rp`.
    expect(storedLinks()).toEqual({ [a]: remote('ra') });
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('recovery never puts the new name’s earlier link on a folder another writer put there', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    // Another writer takes the free name before recovery runs.
    await seedCustomSkill('b', 'Other writer');

    await recoverNow();
    expect(await listedNames()).toEqual(['a', 'b']);
    // Keep-in-step would upload the other writer's folder to `rp`.
    expect(storedLinks()).toEqual({ [a]: remote('ra') });
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  // The renamed skill's share deleted: the new name's earlier link goes back
  // (this row pinned its loss until R12).
  test.each([
    {
      deleted: 'the new name’s earlier share',
      remoteId: 'rp',
      kept: { name: 'a', link: 'ra' },
    },
    {
      deleted: 'the renamed skill’s share',
      remoteId: 'ra',
      kept: { name: 'b', link: 'rp' },
    },
  ])(
    'a delete of $deleted while recovery can’t settle the rename keeps its link from coming back',
    async ({ remoteId, kept }) => {
      await seedCustomSkill('a', 'Old');
      const a = await customId('a');
      const b = await customId('b');
      fs.writeFileSync(
        linksPath(),
        JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
      );
      seedInstallReceipt(a);
      const custom = await customDir();
      // The rollback's restore and the delete's recovery both fail to claim
      // the old name; the next recovery succeeds.
      let claimFaults = 0;
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          mkdir: async (
            ...args: Parameters<typeof actual.mkdir>
          ): Promise<string | undefined> => {
            if (String(args[0]).endsWith('.committed'))
              throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
            if (String(args[0]) === join(custom, 'a') && claimFaults < 2) {
              claimFaults++;
              throw Object.assign(new Error('busy'), { code: 'EIO' });
            }
            return actual.mkdir(...args);
          },
        };
      });
      expect((await save('b', 'a')).success).toBe(false);
      const { clearSkillRemoteMetadataByRemoteId } =
        await import('../skill-service');
      await clearSkillRemoteMetadataByRemoteId(remoteId);
      expect(claimFaults).toBe(2);
      jest.dontMock('node:fs/promises');
      jest.resetModules();

      await recoverNow();
      expect(await listedNames()).toEqual(['a']);
      expect(storedLinks()).toEqual({
        [kept.name === 'a' ? a : b]: remote(kept.link),
      });
      expect(
        fs
          .readdirSync(custom)
          .filter((name) => name.startsWith('.canopy-skill-swap-')),
      ).toEqual([]);
    },
    30_000,
  );

  const deletedRemotesPath = (): string =>
    join(skillsDir(), '.deleted-share-remotes.json');

  test('a share deleted while a pending intent can’t be read never comes back once the intent can be read', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    const [swap] = await swapsLeft();
    const intent = join(await customDir(), swap ?? '', '.origin');
    const written = fs.readFileSync(intent);
    fs.writeFileSync(intent, '{');

    const { clearSkillRemoteMetadataByRemoteId } =
      await import('../skill-service');
    await expect(clearSkillRemoteMetadataByRemoteId('rp')).resolves.toBe(0);
    expect(JSON.parse(fs.readFileSync(deletedRemotesPath(), 'utf8'))).toEqual([
      'rp',
    ]);
    if (process.platform !== 'win32')
      expect(fs.statSync(deletedRemotesPath()).mode & 0o777).toBe(0o600);

    // The intent can be read again: recovery settles it, the deleted share's
    // link stays gone and, with every swap settled, so does the list.
    fs.writeFileSync(intent, written);
    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(storedLinks()).toEqual({ [a]: remote('ra') });
    expect(fs.existsSync(deletedRemotesPath())).toBe(false);
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('a deleted-share list that can’t be read lets recovery restore no link', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    fs.writeFileSync(deletedRemotesPath(), '{');

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    // Fails closed: neither the moved link nor the name's earlier one.
    expect(storedLinks()).toEqual({});
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('an agent’s shared skill delete clears the link on this computer and the one a pending rename saved', async () => {
    await seedCustomSkill('a', 'Old');
    const a = await customId('a');
    const b = await customId('b');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [a]: remote('ra'), [b]: remote('rp') }),
    );
    seedInstallReceipt(a);
    await leaveRenameUnsettled();
    const deleted: string[] = [];
    jest.doMock('electron', () => ({
      app: {
        getPath: (): string => '/nonexistent/canopy-test',
        isPackaged: false,
      },
      BrowserWindow: { getAllWindows: (): unknown[] => [] },
      ipcMain: { on: jest.fn(), handle: jest.fn(), removeHandler: jest.fn() },
    }));
    jest.doMock('../../canopy-cloud/client', (): object => ({
      ...jest.requireActual<object>('../../canopy-cloud/client'),
      assertCanopyCloudCapability: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../canopy-server-client', (): object => ({
      ...jest.requireActual<object>('../canopy-server-client'),
      getSharedSkill: (): Promise<object> =>
        Promise.resolve({ id: 'rp', canDelete: true }),
      deleteSharedSkill: (request: { skillId: string }): Promise<void> => {
        deleted.push(request.skillId);
        return Promise.resolve();
      },
    }));
    const { dispatchAgentResourceAction } =
      await import('../../canopy-tools/resource-actions');
    const runtime: AgentResourceActionRuntime = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      cwd: '/worktrees/project-1/worktree-1',
      getWindow: () => null,
    };

    await expect(
      dispatchAgentResourceAction(
        { type: 'skills.delete_shared', skillId: 'rp' },
        runtime,
      ),
    ).resolves.toMatchObject({ ok: true });
    jest.dontMock('electron');
    expect(deleted).toEqual(['rp']);
    // Recovery settled the rename first, so the delete saw its saved link.
    expect(storedLinks()).toEqual({ [a]: remote('ra') });
    await recoverNow();
    expect(storedLinks()).toEqual({ [a]: remote('ra') });
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('an agent’s shared skill delete whose local cleanup fails says the shared copy is gone', async () => {
    await seedCustomSkill('a', 'Old');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('ra') }),
    );
    const deleted: string[] = [];
    jest.doMock('electron', () => ({
      app: {
        getPath: (): string => '/nonexistent/canopy-test',
        isPackaged: false,
      },
      BrowserWindow: { getAllWindows: (): unknown[] => [] },
      ipcMain: { on: jest.fn(), handle: jest.fn(), removeHandler: jest.fn() },
    }));
    jest.doMock('../../canopy-cloud/client', (): object => ({
      ...jest.requireActual<object>('../../canopy-cloud/client'),
      assertCanopyCloudCapability: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../canopy-server-client', (): object => ({
      ...jest.requireActual<object>('../canopy-server-client'),
      getSharedSkill: (): Promise<object> =>
        Promise.resolve({ id: 'ra', canDelete: true }),
      deleteSharedSkill: (request: { skillId: string }): Promise<void> => {
        deleted.push(request.skillId);
        return Promise.resolve();
      },
    }));
    // The links file can't be written after the cloud delete.
    jest.doMock(
      '@canopy/execution-engine/node/lib/atomic-file',
      (): typeof AtomicFile => {
        const actual = jest.requireActual<typeof AtomicFile>(
          '@canopy/execution-engine/node/lib/atomic-file',
        );
        return {
          ...actual,
          writeFileAtomicallySync: (
            ...args: Parameters<typeof actual.writeFileAtomicallySync>
          ): void => {
            if (String(args[0]) === linksPath())
              throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
            actual.writeFileAtomicallySync(...args);
          },
        };
      },
    );
    const { dispatchAgentResourceAction } =
      await import('../../canopy-tools/resource-actions');
    const runtime: AgentResourceActionRuntime = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      cwd: '/worktrees/project-1/worktree-1',
      getWindow: () => null,
    };

    await expect(
      dispatchAgentResourceAction(
        { type: 'skills.delete_shared', skillId: 'ra' },
        runtime,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'validation_failed',
        message:
          "The shared copy was deleted, but its link on this computer couldn't be cleared.",
      },
    });
    jest.dontMock('electron');
    jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
    expect(deleted).toEqual(['ra']);
    expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
  }, 30_000);

  test('an earlier build’s swap holding a skill named .origin recovers it and lets saves go on', async () => {
    const holder = await seedMovedAside('.origin');
    const seeded = fs.readFileSync(join(holder, '.origin', 'SKILL.md'));
    await seedCustomSkill('z', 'Unrelated');

    await recoverNow();
    expect(fs.existsSync(holder)).toBe(false);
    // A safe name that is free: the old copy returns under it, whole.
    const restored = join(await customDir(), '.origin', 'SKILL.md');
    expect(fs.readFileSync(restored)).toEqual(seeded);
    expect(await keptAside()).toEqual([]);
    expect((await save('z', 'z')).success).toBe(true);
  }, 30_000);

  test('recovery never moves a rename’s link onto a skill that took the old name after its restore', async () => {
    const restored = await seedRestoredRename(remote('ra'));
    // Another skill replaces the restored one; both exist for a moment, so
    // the new folder can't reuse the old one's identity.
    const other = await seedCustomSkill('other', 'Other writer');
    fs.rmSync(restored, { recursive: true });
    fs.renameSync(other, restored);

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    // Keep-in-step would upload the new skill under the old consent.
    expect(storedLinks()).toEqual({});
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('recovery moves the link the new name holds now back to the restored skill', async () => {
    const newer = { ...remote('ra'), contentHash: 'hash-newer' };
    await seedRestoredRename(newer);

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(storedLinks()).toEqual({ [await customId('a')]: newer });
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('a swap left with only an intent that can’t be read makes every save wait', async () => {
    const holder = join(await customDir(), `.canopy-skill-swap-${SEEDED_ID}`);
    fs.mkdirSync(holder, { recursive: true });
    fs.writeFileSync(join(holder, '.origin'), '{"version":');
    await seedCustomSkill('z', 'Unrelated');

    await recoverNow();
    expect(fs.existsSync(join(holder, '.origin'))).toBe(true);
    expect((await save('z', 'z')).success).toBe(false);
  }, 30_000);

  /** An outside editor runs `edit` as the swap starts. Returns how often. */
  function duringSwap(edit: () => void): () => number {
    let edits = 0;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          if (basename(String(args[0])).startsWith('.canopy-skill-swap-')) {
            edits++;
            edit();
          }
          return actual.mkdir(...args);
        },
      };
    });
    return () => edits;
  }

  // A share during the swap waits for the lock and follows the rename: CAN-8020's
  // 'a share update that arrives during a rename waits for it and links the
  // new name'. Only an outside edit changes what the rename planned, and a
  // value absent at the plan counts as a change too.
  test.each([
    {
      change: 'changes the old name’s share link',
      linked: true,
      edit: { a: remote('ra2') },
      record: null,
    },
    {
      change: 'changes the new name’s share link',
      linked: true,
      edit: { a: remote('ra'), b: remote('rx') },
      record: null,
    },
    {
      change: 'adds a share link at an unlinked skill’s old name',
      linked: false,
      edit: { a: remote('rx') },
      record: null,
    },
    {
      change: 'adds a share link at an unlinked skill’s new name',
      linked: false,
      edit: { b: remote('rx') },
      record: null,
    },
    {
      change: 'adds an install record for an unrecorded skill',
      linked: false,
      edit: null,
      record: 'add',
    },
    {
      change: 'removes the old name’s install record',
      linked: false,
      edit: null,
      record: 'remove',
    },
    {
      change: 'replaces the old name’s install record',
      linked: false,
      edit: null,
      record: 'replace',
    },
  ])(
    'a rename is refused when an outside edit $change during its swap, and the edit stays as found',
    async ({ linked, edit, record }) => {
      await seedCustomSkill('a', 'Old');
      const a = await customId('a');
      const b = await customId('b');
      // The record row binds `a`, except where the edit adds one.
      const { receipts } = seedInstallReceipt(
        record === 'add' ? await customId('z') : a,
      );
      const before = linked ? { [a]: remote('ra') } : {};
      fs.writeFileSync(linksPath(), JSON.stringify(before));
      const links =
        edit === null
          ? before
          : Object.fromEntries(
              Object.entries(edit).map(([name, link]) => [
                name === 'a' ? a : b,
                link,
              ]),
            );
      let edited = '';
      const edits = duringSwap(() => {
        fs.writeFileSync(linksPath(), JSON.stringify(links));
        editReceipts(receipts, (byAccount) => {
          const rows = byAccount.acct ?? [];
          if (record === 'add')
            byAccount.acct = [
              ...rows,
              { ...foreignRow(a), uninstalledLocalResourceIds: [] },
            ];
          if (record === 'remove') byAccount.acct = [];
          if (record === 'replace')
            byAccount.acct = rows.map((row) =>
              typeof row === 'object' && row !== null
                ? { ...row, hash: 'h2' }
                : row,
            );
        });
        edited = fs.readFileSync(receipts, 'utf8');
      });

      expect((await save('b', 'a')).success).toBe(false);
      expect(edits()).toBe(1);
      expect(storedLinks()).toEqual(links);
      expect(fs.readFileSync(receipts, 'utf8')).toBe(edited);
      expect(await listedNames()).toEqual(['a']);
      expect(receiptAliases(receipts)).not.toContain(b);
    },
  );

  // Every exit after the intent and before the link move leaves the link
  // unmoved, so recovery must not undo it. A crash in that window is a Known
  // limit: no catch runs to rewrite the intent.
  test.each([
    {
      exit: 'the share-link re-check refuses',
      error: 'share link changed',
      recorded: false,
      fault: null,
    },
    {
      exit: 'the install-record re-check refuses',
      error: 'install record changed',
      recorded: true,
      fault: null,
    },
    {
      exit: 'moving the new copy in fails',
      error: 'fault at new moved in',
      recorded: false,
      fault: 'new moved in',
    },
    // No cleanup runs here: the swap holds no copy, so it stays as it is.
    {
      exit: 'moving the old copy aside fails',
      error: 'fault at old moved aside',
      recorded: false,
      fault: 'old moved aside',
    },
  ])(
    'when $exit and the swap stays, recovery leaves an outside link with the same remote at the new name as found',
    async ({ error, recorded, fault }) => {
      await seedCustomSkill('a', 'Old');
      const a = await customId('a');
      const b = await customId('b');
      const { receipts } = seedInstallReceipt(await customId('z'));
      fs.writeFileSync(linksPath(), JSON.stringify({ [a]: remote('ra') }));
      // An outside editor copies the link to the new name as the swap starts.
      const links = { [a]: remote('ra'), [b]: remote('ra') };
      const custom = await customDir();
      let edits = 0;
      let cleanupFaults = 0;
      const eio = (step: string): never => {
        throw Object.assign(new Error(`fault at ${step}`), { code: 'EIO' });
      };
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          mkdir: async (
            ...args: Parameters<typeof actual.mkdir>
          ): Promise<string | undefined> => {
            if (
              edits === 0 &&
              basename(String(args[0])).startsWith('.canopy-skill-swap-')
            ) {
              edits++;
              fs.writeFileSync(linksPath(), JSON.stringify(links));
              if (recorded)
                editReceipts(receipts, (byAccount) => {
                  byAccount.acct = [
                    ...(byAccount.acct ?? []),
                    { ...foreignRow(a), uninstalledLocalResourceIds: [] },
                  ];
                });
            }
            return actual.mkdir(...args);
          },
          rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
            if (
              fault === 'new moved in' &&
              String(from).includes('.canopy-skill-stage-')
            )
              eio(fault);
            if (
              fault === 'old moved aside' &&
              String(from) === join(custom, 'a') &&
              String(to).includes('.canopy-skill-swap-')
            )
              eio(fault);
            // The save's swap cleanup fails, so its intent stays for recovery.
            // A swap left with no copy gets no cleanup, so recovery's isn't faulted.
            if (
              fault !== 'old moved aside' &&
              basename(String(from)).startsWith('.canopy-skill-swap-') &&
              String(to).includes('.canopy-skill-trash-') &&
              cleanupFaults++ === 0
            )
              eio('cleanup');
            await actual.rename(from, to);
          },
        };
      });

      const result = await save('b', 'a');
      jest.dontMock('node:fs/promises');
      expect(result.success).toBe(false);
      // Each row exits where it says: its own error, not another check's.
      expect(JSON.stringify(result)).toContain(error);
      expect(edits).toBe(1);
      expect(cleanupFaults).toBe(fault === 'old moved aside' ? 0 : 1);
      const swaps = (): string[] =>
        fs
          .readdirSync(custom)
          .filter((entry) => entry.startsWith('.canopy-skill-swap-'));
      expect(swaps()).toHaveLength(1);
      await recoverNow();
      expect(swaps()).toEqual([]);
      expect(await listedNames()).toEqual(['a']);
      expect(storedLinks()).toEqual(links);
    },
  );

  test('a swap an earlier build left without an intent recovers as before', async () => {
    await seedMovedAside('a');
    fs.writeFileSync(
      linksPath(),
      JSON.stringify({ [await customId('a')]: remote('ra') }),
    );
    const { receipts, before } = seedInstallReceipt(await customId('a'));

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
    const after: unknown = JSON.parse(fs.readFileSync(receipts, 'utf8'));
    expect(after).toEqual(before);
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  test('a restore an earlier build claimed by device and inode only finishes after the upgrade', async () => {
    const holder = await seedMovedAside('a');
    const moved = join(holder, 'a');
    fs.writeFileSync(join(moved, 'notes.md'), 'notes');
    const skill = fs.readFileSync(join(moved, 'SKILL.md'), 'utf8');
    // The earlier build exited mid-restore: the claim is recorded in its
    // two-part form and holds one entry; SKILL.md, which moves last, is aside.
    const claim = join(await customDir(), 'a');
    fs.mkdirSync(claim);
    const { dev, ino } = fs.lstatSync(claim, { bigint: true });
    fs.writeFileSync(join(holder, '.claimed'), `${dev}:${ino}`);
    fs.renameSync(join(moved, 'notes.md'), join(claim, 'notes.md'));

    await recoverNow();
    expect(await listedNames()).toEqual(['a']);
    expect(fs.readFileSync(join(claim, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(fs.readFileSync(join(claim, 'notes.md'), 'utf8')).toBe('notes');
    expect(await keptAside()).toEqual([]);
    expect(await swapsLeft()).toEqual([]);
  }, 30_000);

  describe('a save interrupted at each step keeps the old copy, the new copy or both', () => {
    type Mode = 'throws' | 'exits';
    const STEPS = [
      'stage written',
      'stage flushed',
      'intent written',
      'old moved aside',
      'new moved in',
      'folder flushed',
      'link moved',
      'receipt recorded',
      'committed written',
      'committed flushed',
      'cleanup',
    ] as const;
    type Step = (typeof STEPS)[number];
    /** Steps only a rename has: its link, receipt and their intent. */
    const RENAME_STEPS: readonly Step[] = [
      'intent written',
      'link moved',
      'receipt recorded',
    ];

    /**
     * Faults one step; after an exit nothing else reaches the disk. Returns
     * how many times the fault fired.
     */
    async function installFault(step: Step, mode: Mode): Promise<() => number> {
      const custom = await customDir();
      let exited = false;
      let movedIn = false;
      let committed = false;
      let fired = 0;
      const fault = (): never => {
        fired++;
        if (mode === 'exits') exited = true;
        throw Object.assign(new Error(`fault at ${step}`), { code: 'EIO' });
      };
      const alive = (): void => {
        if (exited) throw new Error('the process exited');
      };
      // Typed as object: fs/promises' overloads can't be restated per mock.
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          writeFile: async (
            ...args: Parameters<typeof actual.writeFile>
          ): Promise<void> => {
            alive();
            if (
              step === 'stage written' &&
              typeof args[0] === 'string' &&
              args[0].includes('.canopy-skill-stage-')
            )
              fault();
            await actual.writeFile(...args);
          },
          cp: async (...args: Parameters<typeof actual.cp>): Promise<void> => {
            alive();
            await actual.cp(...args);
          },
          rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
            alive();
            const source = String(from);
            const target = String(to);
            if (
              step === 'old moved aside' &&
              source === join(custom, 'a') &&
              target.includes('.canopy-skill-swap-')
            )
              fault();
            if (
              step === 'new moved in' &&
              source.includes('.canopy-skill-stage-')
            )
              fault();
            if (step === 'cleanup' && target.includes('.canopy-skill-trash-'))
              fault();
            await actual.rename(from, to);
            if (source.includes('.canopy-skill-stage-')) movedIn = true;
            // A rollback moved the new copy out again.
            if (String(to).includes('.canopy-skill-trash-')) movedIn = false;
          },
          mkdir: async (
            ...args: Parameters<typeof actual.mkdir>
          ): Promise<string | undefined> => {
            alive();
            const target = String(args[0]);
            if (step === 'committed written' && target.endsWith('.committed'))
              fault();
            const made = await actual.mkdir(...args);
            if (target.endsWith('.committed')) committed = true;
            return made;
          },
          rm: async (...args: Parameters<typeof actual.rm>): Promise<void> => {
            alive();
            await actual.rm(...args);
          },
        };
      });
      jest.doMock(
        '@canopy/execution-engine/node/lib/atomic-file',
        (): typeof AtomicFile => {
          const actual = jest.requireActual<typeof AtomicFile>(
            '@canopy/execution-engine/node/lib/atomic-file',
          );
          return {
            ...actual,
            syncTreeDurably: async (root: string): Promise<void> => {
              alive();
              if (step === 'stage flushed') fault();
              await actual.syncTreeDurably(root);
            },
            syncDirectory: async (dir: string): Promise<void> => {
              alive();
              if (
                step === 'folder flushed' &&
                movedIn &&
                !committed &&
                dir === custom
              )
                fault();
              if (step === 'committed flushed' && committed && dir !== custom)
                fault();
              await actual.syncDirectory(dir);
            },
            writeFileAtomicallySync: (
              ...args: Parameters<typeof actual.writeFileAtomicallySync>
            ): void => {
              alive();
              if (step === 'link moved' && String(args[0]) === linksPath())
                fault();
              actual.writeFileAtomicallySync(...args);
            },
            writeFileAtomically: async (
              ...args: Parameters<typeof actual.writeFileAtomically>
            ): Promise<void> => {
              alive();
              if (
                step === 'intent written' &&
                String(args[0]).endsWith('.origin')
              )
                fault();
              await actual.writeFileAtomically(...args);
            },
          };
        },
      );
      jest.doMock('../../lib/resource-install-receipts', (): object => {
        const actual = jest.requireActual<typeof InstallReceipts>(
          '../../lib/resource-install-receipts',
        );
        return {
          ...actual,
          createResourceInstallReceiptsStore: (
            ...args: Parameters<
              typeof actual.createResourceInstallReceiptsStore
            >
          ): object => {
            const store = actual.createResourceInstallReceiptsStore(...args);
            return {
              ...store,
              record: async (
                ...receipt: Parameters<typeof store.record>
              ): Promise<void> => {
                alive();
                if (step === 'receipt recorded') fault();
                await store.record(...receipt);
              },
              rollbackInstall: async (
                ...undo: Parameters<typeof store.rollbackInstall>
              ): Promise<void> => {
                alive();
                await store.rollbackInstall(...undo);
              },
            };
          },
        };
      });
      return () => fired;
    }

    /** Steps after the commit point: the save stands. */
    const COMMITTED_STEPS: readonly Step[] = ['committed flushed', 'cleanup'];
    /** Steps by which a rename's link move is on disk and not undone. */
    const linkMoved = (step: Step, mode: Mode): boolean =>
      COMMITTED_STEPS.includes(step) ||
      (mode === 'exits' &&
        (step === 'committed written' || step === 'receipt recorded'));

    /** Steps after which an exit leaves the new copy live beside the swap. */
    const LIVE_STEPS: readonly Step[] = [
      'folder flushed',
      'link moved',
      'receipt recorded',
      'committed written',
    ];
    /**
     * The live copies recovery leaves, by name, and the one it keeps aside:
     * the save stands once committed. Before that an exit with the new copy
     * live keeps it, and the old copy goes back only under a free name: a
     * rename's old name is free, an edit's isn't, so its old copy is kept
     * aside whole. Otherwise the old copy is back.
     */
    function expected(
      step: Step,
      kind: 'edit' | 'rename',
      mode: Mode,
    ): { live: Record<string, 'Old' | 'New'>; keptAside: 'Old' | null } {
      if (COMMITTED_STEPS.includes(step))
        return {
          live: kind === 'edit' ? { a: 'New' } : { b: 'New' },
          keptAside: null,
        };
      if (mode === 'exits' && LIVE_STEPS.includes(step))
        return kind === 'edit'
          ? { live: { a: 'New' }, keptAside: 'Old' }
          : { live: { a: 'Old', b: 'New' }, keptAside: null };
      return { live: { a: 'Old' }, keptAside: null };
    }

    async function recoveredNames(): Promise<string[]> {
      jest.dontMock('node:fs/promises');
      jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
      jest.dontMock('../../lib/resource-install-receipts');
      jest.resetModules();
      await listedNames();
      const { runSkillMutation } = await import('../skill-mutations');
      await runSkillMutation(() => Promise.resolve());
      return listedNames();
    }

    const cases = STEPS.flatMap((step) =>
      (['edit', 'rename'] as const)
        .filter((kind) => kind === 'rename' || !RENAME_STEPS.includes(step))
        .flatMap((kind) =>
          (['throws', 'exits'] as const).map(
            (mode) => [step, kind, mode] as const,
          ),
        ),
    );

    test.each(cases)(
      'a fault at %s during an %s that %s',
      async (step, kind, mode) => {
        await seedCustomSkill('a', 'Old');
        await seedCustomSkill('z', 'Unrelated');
        fs.writeFileSync(
          linksPath(),
          JSON.stringify({
            [await customId('a')]: remote('ra'),
            [await customId('z')]: remote('rz'),
          }),
        );
        const { receipts } = seedInstallReceipt(await customId('a'));
        const original = fs.readFileSync(
          join(await customDir(), 'a', 'SKILL.md'),
        );
        const target = kind === 'edit' ? 'a' : 'b';
        const fired = await installFault(step, mode);
        const saved = await save(target, 'a');
        expect(fired()).toBe(1);
        expect(saved.success).toBe(COMMITTED_STEPS.includes(step));

        const names = await recoveredNames();
        const dir = await customDir();
        const { live, keptAside: kept } = expected(step, kind, mode);
        // Exactly the copies this step leaves, each with its content.
        expect(
          Object.fromEntries(
            names
              .filter((name) => name === 'a' || name === 'b')
              .map((name) => [
                name,
                /Old|New/.exec(
                  fs.readFileSync(join(dir, name, 'SKILL.md'), 'utf8'),
                )?.[0],
              ]),
          ),
        ).toEqual(live);
        // No live skill folder is deleted.
        expect(names).toContain('z');
        // Both seeded links survive, each naming a folder that exists.
        const linked =
          kind === 'rename' && linkMoved(step, mode) ? target : 'a';
        expect(storedLinks()).toEqual({
          [await customId(linked)]: remote('ra'),
          [await customId('z')]: remote('rz'),
        });
        expect(names).toContain(linked);
        // Every copy of the skill left live keeps its receipt, and the new
        // name has an alias only while its copy is live.
        const aliases = receiptAliases(receipts);
        for (const name of Object.keys(live))
          expect(aliases).toContain(await customId(name));
        if (!(target in live))
          expect(aliases).not.toContain(await customId(target));
        // The listing skips hidden folders: a kept-aside copy is checked
        // here, whole, and none is kept where the old copy went back.
        const aside = await keptAside();
        if (kept) {
          expect(aside).toHaveLength(1);
          expect(
            fs.readFileSync(join(dir, aside[0] ?? '', 'a', 'SKILL.md')),
          ).toEqual(original);
        } else expect(aside).toEqual([]);
        expect(await swapsLeft()).toEqual([]);
      },
      30_000,
    );

    test('a folder another writer puts at the new name is never taken for the new copy, even on the inode the copy freed', async () => {
      await seedCustomSkill('a', 'Old');
      fs.writeFileSync(
        linksPath(),
        JSON.stringify({ [await customId('a')]: remote('ra') }),
      );
      const { receipts } = seedInstallReceipt(await customId('a'));
      const fired = await installFault('committed written', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      const dir = await customDir();
      const copy = join(dir, 'b');
      const { ino: freed, birthtimeNs: born } = fs.lstatSync(copy, {
        bigint: true,
      });
      // Another writer replaces the new copy; as Linux does, the new folder
      // gets the inode the copy freed. Only its birth time tells it apart, so
      // it is made again until that falls in a later clock tick.
      do {
        fs.rmSync(copy, { recursive: true });
        await seedCustomSkill('b', 'Other writer');
      } while (
        born !== 0n &&
        fs.lstatSync(copy, { bigint: true }).birthtimeNs === born
      );
      jest.dontMock('node:fs/promises');
      jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
      jest.dontMock('../../lib/resource-install-receipts');
      jest.resetModules();
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          lstat: async (
            ...args: Parameters<typeof actual.lstat>
          ): Promise<unknown> => {
            const stats = await actual.lstat(...args);
            if (String(args[0]) !== copy) return stats;
            return {
              ...stats,
              ino: freed,
              isDirectory: () => stats.isDirectory(),
              isFile: () => stats.isFile(),
              isSymbolicLink: () => stats.isSymbolicLink(),
            };
          },
        };
      });
      await recoverNow();
      jest.dontMock('node:fs/promises');
      jest.resetModules();

      expect(await listedNames()).toEqual(['a', 'b']);
      // Keep-in-step would upload the other writer's folder to `ra`.
      expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      expect(await swapsLeft()).toEqual([]);
    }, 30_000);

    test('a rename an exit cut short takes its link off a folder another writer put at the new name and leaves that name’s receipt as found', async () => {
      await seedCustomSkill('a', 'Old');
      fs.writeFileSync(
        linksPath(),
        JSON.stringify({ [await customId('a')]: remote('ra') }),
      );
      const { receipts } = seedInstallReceipt(await customId('a'));
      const fired = await installFault('committed written', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      // What the exit leaves: the new copy, with the link and receipt alias.
      const dir = await customDir();
      expect(fs.existsSync(join(dir, 'b', 'SKILL.md'))).toBe(true);
      expect(storedLinks()).toEqual({ [await customId('b')]: remote('ra') });
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      // Another writer replaces the new copy before recovery runs.
      await replaceWithOtherWriter('b');

      expect(await recoveredNames()).toEqual(['a', 'b']);
      expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
      // The name's binding may be a later install's: dropping it would read
      // that copy as personal.
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      expect(await swapsLeft()).toEqual([]);
    }, 30_000);

    test('a rename an exit cut short never puts an older receipt back over a later update', async () => {
      await seedCustomSkill('a', 'Old');
      const { receipts } = seedInstallReceipt(await customId('a'));
      setPerCopyHash(receipts, await customId('a'), 'a'.repeat(64));
      const fired = await installFault('committed written', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      // A later update records newer package content for the receipt and
      // for the new copy.
      setReceiptField(receipts, 'hash', 'h2');
      setPerCopyHash(receipts, await customId('b'), 'b'.repeat(64));

      expect(await recoveredNames()).toEqual(['a', 'b']);
      expect(await swapsLeft()).toEqual([]);
      expect(receiptField(receipts, 'hash')).toBe('h2');
      expect(perCopyHash(receipts, await customId('b'))).toBe('b'.repeat(64));
    }, 30_000);

    test('a rename an exit cut short before its receipt, onto a name another origin’s receipt took since, ends as a refused rename', async () => {
      await seedCustomSkill('a', 'Old');
      fs.writeFileSync(
        linksPath(),
        JSON.stringify({ [await customId('a')]: remote('ra') }),
      );
      const { receipts } = seedInstallReceipt(await customId('a'));
      const fired = await installFault('receipt recorded', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      // An earlier build, or an install before recovery, binds the new name.
      const foreign = foreignRow(await customId('b'));
      editReceipts(receipts, (byAccount) => {
        byAccount.acct = [...(byAccount.acct ?? []), foreign];
      });

      expect(await recoveredNames()).toEqual(['a']);
      const [kept] = await keptAside();
      expect(
        fs.readFileSync(
          join(await customDir(), kept ?? '', 'SKILL.md'),
          'utf8',
        ),
      ).toMatch(/New/);
      expect(storedLinks()).toEqual({ [await customId('a')]: remote('ra') });
      expect(receiptAliases(receipts)).toContain(await customId('a'));
      expect(receiptAliases(receipts)).not.toContain(await customId('b'));
      expect(receiptRows(receipts).acct).toContainEqual(foreign);
      expect(await swapsLeft()).toEqual([]);
    }, 30_000);

    test('a rename an exit cut short before its receipt, onto a name its own origin’s receipt removed, makes that alias live', async () => {
      await seedCustomSkill('a', 'Old');
      const { receipts } = seedInstallReceipt(await customId('a'));
      const fired = await installFault('receipt recorded', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      addRemovedAlias(receipts, await customId('b'));

      expect(await recoveredNames()).toEqual(['a', 'b']);
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      expect(receiptField(receipts, 'uninstalledLocalResourceIds')).toEqual([
        'custom:app/gone',
      ]);
      expect(await swapsLeft()).toEqual([]);
    }, 30_000);

    // (A) guards the reviewer's sequence: the replay records what the plan
    // did, so rollback's snapshot path puts the marker back. (B) adds a
    // same-remote update in between, which takes the fallback path.
    test.each([
      { label: '', update: false },
      { label: ', after a same-remote update', update: true },
    ])(
      'a rename onto a removed alias that recovery replayed and then rolled back marks the alias removed again$label',
      async ({ update }) => {
        await seedCustomSkill('a', 'Old');
        const a = await customId('a');
        const b = await customId('b');
        const { receipts } = seedInstallReceipt(a);
        addRemovedAlias(receipts, b);
        const fired = await installFault('receipt recorded', 'exits');
        expect((await save('b', 'a')).success).toBe(false);
        expect(fired()).toBe(1);
        jest.dontMock('node:fs/promises');
        jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
        jest.dontMock('../../lib/resource-install-receipts');
        jest.resetModules();

        // Recovery replays the receipt, reviving `b`, and can't discard.
        let discardFaults = 0;
        jest.doMock('node:fs/promises', (): object => {
          const actual =
            jest.requireActual<typeof FsPromises>('node:fs/promises');
          return {
            ...actual,
            rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
              if (
                String(from).includes('.canopy-skill-swap-') &&
                String(to).includes('.canopy-skill-trash-') &&
                discardFaults++ === 0
              )
                throw Object.assign(new Error('busy'), { code: 'EBUSY' });
              await actual.rename(from, to);
            },
          };
        });
        await recoverNow();
        expect(discardFaults).toBe(1);
        jest.dontMock('node:fs/promises');
        jest.resetModules();
        expect(receiptField(receipts, 'uninstalledLocalResourceIds')).toEqual([
          'custom:app/gone',
        ]);

        // The new copy goes before the retry, so the retry rolls it back.
        fs.rmSync(join(await customDir(), 'b'), { recursive: true });
        if (update) setPerCopyHash(receipts, a, 'c'.repeat(64));
        await recoverNow();

        expect(await listedNames()).toEqual(['a']);
        expect(receiptAliases(receipts)).toContain(a);
        expect(receiptAliases(receipts)).toContain(b);
        expect(receiptField(receipts, 'uninstalledLocalResourceIds')).toEqual(
          expect.arrayContaining(['custom:app/gone', b]),
        );
        // The later update stays.
        if (update) expect(perCopyHash(receipts, a)).toBe('c'.repeat(64));
        expect(await swapsLeft()).toEqual([]);
      },
      30_000,
    );

    test('a rename’s intent, which holds receipt data, is readable by its owner only', async () => {
      await seedCustomSkill('a', 'Old');
      seedInstallReceipt(await customId('a'));
      const fired = await installFault('old moved aside', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      const dir = await customDir();
      const [holder] = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith('.canopy-skill-swap-'));
      const intent = join(dir, holder ?? '', '.origin');
      const written: unknown = JSON.parse(fs.readFileSync(intent, 'utf8'));
      expect(written).toMatchObject({ version: 1, from: 'a', to: 'b' });
      // Windows reports mode bits from the read-only attribute, not its ACLs.
      if (process.platform !== 'win32')
        expect(fs.statSync(intent).mode & 0o777).toBe(0o600);
    }, 30_000);

    test.each([
      { when: 'commits', exits: false },
      { when: 'replays after an exit', exits: true },
    ])(
      'a rename that $when records its alias beside an unrelated malformed receipt row, which stays as found',
      async ({ exits }) => {
        await seedCustomSkill('a', 'Old');
        const { receipts } = seedInstallReceipt(await customId('a'));
        const malformed = { family: 'skills', remoteId: 'other' };
        editReceipts(receipts, (byAccount) => {
          byAccount.acct = [...(byAccount.acct ?? []), malformed];
        });
        if (exits) {
          // Before the live commit reads the receipts, so only the replay does.
          const fired = await installFault('folder flushed', 'exits');
          expect((await save('b', 'a')).success).toBe(false);
          expect(fired()).toBe(1);
          expect(await recoveredNames()).toEqual(['a', 'b']);
        } else {
          expect((await save('b', 'a')).success).toBe(true);
          expect(await listedNames()).toEqual(['b']);
        }
        expect(receiptAliases(receipts)).toContain(await customId('b'));
        expect(receiptRows(receipts).acct).toContainEqual(malformed);
        expect(await swapsLeft()).toEqual([]);
      },
      30_000,
    );

    test('a rename an exit cut short before its receipt keeps an update recorded before recovery', async () => {
      await seedCustomSkill('a', 'Old');
      const { receipts } = seedInstallReceipt(await customId('a'));
      const fired = await installFault('receipt recorded', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      // A later update records newer package content before recovery runs.
      setReceiptField(receipts, 'hash', 'h2');

      expect(await recoveredNames()).toEqual(['a', 'b']);
      expect(receiptField(receipts, 'hash')).toBe('h2');
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      expect(await swapsLeft()).toEqual([]);
    }, 30_000);

    test('a kept-aside rename never writes its link at its old name, even when its receipt undo fails, and the next recovery finishes', async () => {
      await seedCustomSkill('a', 'Old');
      fs.writeFileSync(
        linksPath(),
        JSON.stringify({ [await customId('a')]: remote('ra') }),
      );
      const { receipts } = seedInstallReceipt(await customId('a'));
      // After the receipt write, so recovery has an alias to take off.
      const fired = await installFault('committed written', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      expect(storedLinks()).toEqual({ [await customId('b')]: remote('ra') });
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      jest.dontMock('node:fs/promises');
      jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
      jest.dontMock('../../lib/resource-install-receipts');
      const dir = await customDir();
      // The new copy is gone and another writer holds the old name.
      fs.rmSync(join(dir, 'b'), { recursive: true });
      await seedCustomSkill('a', 'Other writer');
      // Every links write during both recoveries, as written.
      const written: unknown[] = [];
      jest.doMock(
        '@canopy/execution-engine/node/lib/atomic-file',
        (): typeof AtomicFile => {
          const actual = jest.requireActual<typeof AtomicFile>(
            '@canopy/execution-engine/node/lib/atomic-file',
          );
          return {
            ...actual,
            writeFileAtomicallySync: (
              ...args: Parameters<typeof actual.writeFileAtomicallySync>
            ): void => {
              if (String(args[0]) === linksPath())
                written.push(JSON.parse(String(args[1])));
              actual.writeFileAtomicallySync(...args);
            },
          };
        },
      );

      let undone = 0;
      jest.doMock('../../lib/resource-install-receipts', (): object => {
        const actual = jest.requireActual<typeof InstallReceipts>(
          '../../lib/resource-install-receipts',
        );
        return {
          ...actual,
          createResourceInstallReceiptsStore: (
            ...args: Parameters<
              typeof actual.createResourceInstallReceiptsStore
            >
          ): object => ({
            ...actual.createResourceInstallReceiptsStore(...args),
            rollbackInstall: (): Promise<void> => {
              undone++;
              return Promise.reject(new Error('receipts unavailable'));
            },
          }),
        };
      });
      jest.resetModules();
      await recoverNow();
      expect(undone).toBe(1);
      expect(await keptAside()).toEqual([]);
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      // Keep-in-step would upload the other writer's folder under it.
      expect(storedLinks()).toEqual({});
      jest.dontMock('../../lib/resource-install-receipts');
      jest.resetModules();

      await recoverNow();
      expect(await keptAside()).toHaveLength(1);
      expect(await listedNames()).toEqual(['a']);
      expect(storedLinks()).toEqual({});
      expect(receiptAliases(receipts)).not.toContain(await customId('b'));
      // Not even for a moment: keep-in-step would upload the other writer's folder.
      expect(written.length).toBeGreaterThan(0);
      const from = await customId('a');
      for (const links of written) expect(links).not.toHaveProperty([from]);
      jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
      expect(await swapsLeft()).toEqual([]);
    }, 30_000);

    test('a rename an exit cut short after its receipt keeps the new name’s alias an uninstall marked removed before recovery', async () => {
      await seedCustomSkill('a', 'Old');
      const { receipts } = seedInstallReceipt(await customId('a'));
      const fired = await installFault('committed written', 'exits');
      expect((await save('b', 'a')).success).toBe(false);
      expect(fired()).toBe(1);
      // The new copy is uninstalled first: its folder goes and its alias is
      // marked removed.
      fs.rmSync(join(await customDir(), 'b'), { recursive: true });
      markRemoved(receipts, await customId('b'));

      expect(await recoveredNames()).toEqual(['a']);
      expect(receiptAliases(receipts)).toContain(await customId('b'));
      // Still removed: the alias isn't made live again.
      expect(receiptField(receipts, 'uninstalledLocalResourceIds')).toEqual(
        expect.arrayContaining([await customId('b')]),
      );
      // The row stays valid, so a strict read of the account still works.
      const { createResourceInstallReceiptsStore } =
        await import('../../lib/resource-install-receipts');
      await expect(
        createResourceInstallReceiptsStore('acct').listForAccount(true),
      ).resolves.toHaveLength(1);
      expect(await swapsLeft()).toEqual([]);
    }, 30_000);

    test.each(['its new copy', 'another writer’s copy'] as const)(
      'a kept-aside rename with %s at the new name settles its receipt and drops the link its old name holds, retrying a failed receipt write',
      async (atNewName) => {
        await seedCustomSkill('a', 'Old');
        fs.writeFileSync(
          linksPath(),
          JSON.stringify({ [await customId('a')]: remote('ra') }),
        );
        const { receipts } = seedInstallReceipt(await customId('a'));
        const fired = await installFault('folder flushed', 'exits');
        expect((await save('b', 'a')).success).toBe(false);
        expect(fired()).toBe(1);
        jest.dontMock('node:fs/promises');
        jest.dontMock('@canopy/execution-engine/node/lib/atomic-file');
        jest.dontMock('../../lib/resource-install-receipts');
        const dir = await customDir();
        // Other writers take the old name, and maybe the new one, first.
        fs.rmSync(join(dir, 'a'), { recursive: true, force: true });
        await seedCustomSkill('a', 'Other writer');
        if (atNewName === 'another writer’s copy')
          await replaceWithOtherWriter('b');

        // A receipt write that fails keeps the swap for the next run.
        let refused = 0;
        jest.doMock('../../lib/resource-install-receipts', (): object => {
          const actual = jest.requireActual<typeof InstallReceipts>(
            '../../lib/resource-install-receipts',
          );
          return {
            ...actual,
            createResourceInstallReceiptsStore: (
              ...args: Parameters<
                typeof actual.createResourceInstallReceiptsStore
              >
            ): object => ({
              ...actual.createResourceInstallReceiptsStore(...args),
              record: (): Promise<void> => {
                refused++;
                return Promise.reject(new Error('receipts unavailable'));
              },
            }),
          };
        });
        jest.resetModules();
        await recoverNow();
        if (atNewName === 'its new copy') {
          expect(refused).toBe(1);
          expect(await keptAside()).toEqual([]);
        }
        jest.dontMock('../../lib/resource-install-receipts');
        jest.resetModules();

        await recoverNow();
        expect(await keptAside()).toHaveLength(1);
        expect(await listedNames()).toEqual(['a', 'b']);
        // Keep-in-step would upload the other writer's folder under it.
        expect(storedLinks()).toEqual({});
        if (atNewName === 'its new copy')
          expect(receiptAliases(receipts)).toContain(await customId('b'));
        else
          expect(receiptAliases(receipts)).not.toContain(await customId('b'));
        expect(await swapsLeft()).toEqual([]);
      },
      30_000,
    );
  });
});

describe('Collections installs and custom saves', () => {
  type Caller = 'shared update' | 'package install';
  const CALLERS: readonly Caller[] = ['shared update', 'package install'];
  const REMOTE = 'collection-remote';
  const STAMP_25 = '2026-11-25T00:00:00.000Z';

  interface PackagedSkill {
    id: string;
    rootName: string;
    body: string;
    provider?: 'claude' | 'codex';
    /** The SKILL.md frontmatter name; the root name by default. */
    skillName?: string;
    /** One supporting file beside SKILL.md. */
    notes?: string;
  }

  /** A package of standalone skills, all bound to its subject. */
  function packageOf(skills: readonly PackagedSkill[]): {
    download: { digest: string; manifest: PipelinePackageManifestV1 };
    blobs: Map<string, Uint8Array>;
  } {
    const blobs = new Map<string, Uint8Array>();
    const resources = skills.map(
      (skill): PipelinePackageManifestV1['resources'][number] => {
        const entry = (
          path: string,
          text: string,
        ): PipelinePackageManifestV1['resources'][number]['trees'][number]['entries'][number] => {
          const bytes = new TextEncoder().encode(text);
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          blobs.set(sha256, bytes);
          return { path, sha256, size: bytes.byteLength, mode: 'read' };
        };
        const entries = [
          entry(
            'SKILL.md',
            `---\nname: ${skill.skillName ?? skill.rootName}\ndescription: packaged\n---\n${skill.body}\n`,
          ),
          ...(skill.notes === undefined
            ? []
            : [entry('notes.md', skill.notes)]),
        ];
        return {
          id: skill.id,
          kind: 'standalone_skill',
          displayName: skill.rootName,
          sourceLabel: 'Custom',
          sourceVisibility: 'private',
          invocationKeys: [skill.rootName],
          dependencyResourceIds: [],
          trees: [
            {
              provider: skill.provider ?? 'claude',
              runtimeKind: 'standalone_skill',
              rootName: skill.rootName,
              entries,
            },
          ],
        };
      },
    );
    const manifest: PipelinePackageManifestV1 = {
      version: 1,
      pipelineContentHash: 'c'.repeat(64),
      resources,
      bindings: [
        { target: 'subject', resourceIds: skills.map((skill) => skill.id) },
      ],
      environmentRequirements: [],
      totalFiles: resources.reduce(
        (total, resource) => total + (resource.trees[0]?.entries.length ?? 0),
        0,
      ),
      totalBytes: resources.reduce(
        (total, resource) =>
          total +
          (resource.trees[0]?.entries ?? []).reduce(
            (sum, entry) => sum + entry.size,
            0,
          ),
        0,
      ),
    };
    return {
      download: {
        digest: computePipelinePackageDigestSync(manifest),
        manifest,
      },
      blobs,
    };
  }

  /**
   * Serves a Collections package from a fake package client: `rootName`
   * and any `more` skills. Blob fetches are logged; everything else in the
   * client stays real.
   */
  function serveCollectionPackage(
    rootName: string,
    events: string[],
    more: readonly Omit<PackagedSkill, 'id'>[] = [],
  ): { ref: PipelinePackageRef; contentHash: string } {
    // Every case fetches its blob: none finds an earlier case's cached package.
    fs.rmSync(getPipelinePackagesDir(), { recursive: true, force: true });
    const { download, blobs } = packageOf([
      { id: 'skill-packaged', rootName, body: 'Packaged' },
      ...more.map((skill, index) => ({ ...skill, id: `skill-more-${index}` })),
    ]);
    const fetchDownload = (): Promise<object> => Promise.resolve(download);
    const blob = (
      _remoteId: string,
      _digest: string,
      sha256: string,
    ): Promise<Uint8Array> => {
      events.push('blob fetched');
      const bytes = blobs.get(sha256);
      return bytes
        ? Promise.resolve(bytes)
        : Promise.reject(new Error('Unknown blob'));
    };
    jest.doMock('../../collections/canopy-server-client', (): object => ({
      ...jest.requireActual<object>('../../collections/canopy-server-client'),
      getCollectionPackage: fetchDownload,
      getPublicCollectionPackage: fetchDownload,
      getCollectionPackageBlob: blob,
      getPublicCollectionPackageBlob: blob,
    }));
    // The shared update captures a skill context; resource contexts are off.
    jest.doMock('../resource-lanes', (): object => ({
      ...jest.requireActual<object>('../resource-lanes'),
      skillContextSnapshot: (): Promise<string> => Promise.resolve('context'),
      assertSkillContextSnapshot: (): Promise<void> => Promise.resolve(),
    }));
    return {
      ref: { version: 1, digest: download.digest },
      contentHash: download.manifest.pipelineContentHash,
    };
  }

  async function installCollection(
    caller: Caller,
    served: { ref: PipelinePackageRef; contentHash: string },
    assertCurrent = (): Promise<void> => Promise.resolve(),
  ): Promise<void> {
    const sharedSource = { remoteId: REMOTE, fetchedAt: STAMP_25 };
    if (caller === 'package install') {
      const { installCollectionPackageForCaller } =
        await import('../../collections/collection-handlers');
      const subscriptions =
        await import('../../canopy-cloud/shared-item-subscriptions');
      try {
        await installCollectionPackageForCaller({
          collectionId: REMOTE,
          packageRef: served.ref,
          createCollection: { name: 'Team kit', description: '', sharedSource },
        });
      } finally {
        // Wait for the subscription upload the install starts: its ledger
        // write, then its flush.
        await subscriptions.readSharedItemSubscriptionLedger();
        await subscriptions.flushSharedItemSubscriptions();
      }
      return;
    }
    const { collectionMutationPorts } =
      await import('../../collections/collection-mutation-ports');
    const initial: CollectionConfig = {
      id: 'local-collection',
      name: 'Team kit',
      description: '',
      skills: [],
      plugins: [],
      mcpServers: [],
      updatedAt: STAMP_25,
      sharedSource,
    };
    await collectionMutationPorts.installPackage(
      {
        contentHash: served.contentHash,
        collection: {
          version: 1,
          name: 'Team kit',
          description: '',
          items: [],
        },
        customSkills: [],
        package: served.ref,
      },
      initial,
      assertCurrent,
    );
  }

  /** A promise and the function that settles it. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open = (): void => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  /** Waits until `done()` holds; fails if it hasn't within `ms`. */
  async function waitUntil(
    done: () => boolean,
    ms: number,
    what: string,
  ): Promise<void> {
    const until = Date.now() + ms;
    while (!done()) {
      if (Date.now() > until) throw new Error(`Timed out waiting: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Counts the writers waiting for the skill mutation lock. */
  function watchSkillLock(): { waiting: () => number } {
    let requested = 0;
    let entered = 0;
    jest.doMock('../skill-mutations', (): object => {
      const actual =
        jest.requireActual<typeof SkillMutations>('../skill-mutations');
      return {
        ...actual,
        runSkillMutation: <T>(work: () => Promise<T>): Promise<T> => {
          requested += 1;
          return actual.runSkillMutation(() => {
            entered += 1;
            return work();
          });
        },
      };
    });
    return { waiting: () => requested - entered };
  }

  /**
   * Logs the save's swap steps and the install's folder reservations. The
   * save parks once with its old copy moved aside, until `release` opens.
   */
  async function logSkillWrites(
    events: string[],
    release: Promise<void>,
  ): Promise<{ parked: Promise<void> }> {
    const custom = await customDir();
    const parked = gate();
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        mkdir: async (
          ...args: Parameters<typeof actual.mkdir>
        ): Promise<string | undefined> => {
          const target = String(args[0]);
          const made = await actual.mkdir(...args);
          if (target.endsWith('.committed')) events.push('save committed');
          else if (
            dirname(target) === custom &&
            !basename(target).startsWith('.')
          )
            events.push(`reserved ${basename(target)}`);
          return made;
        },
        rename: async (from: FsPathLike, to: FsPathLike): Promise<void> => {
          await actual.rename(from, to);
          if (
            String(from) === join(custom, 'helper') &&
            String(to).includes('.canopy-skill-swap-')
          ) {
            events.push('old moved aside');
            parked.open();
            await release;
          }
        },
      };
    });
    return { parked: parked.opened };
  }

  test.each(CALLERS)(
    'a Collections %s of a name a save is swapping waits for the save',
    async (caller) => {
      await seedCustomSkill('helper', 'Old');
      const events: string[] = [];
      const release = gate();
      const { parked } = await logSkillWrites(events, release.opened);
      const lock = watchSkillLock();
      const served = serveCollectionPackage('helper', events);

      const saving = save('helper', 'helper');
      await parked;
      const installing = installCollection(caller, served);
      // The install queues behind the parked save before it reserves anything.
      await waitUntil(
        () => lock.waiting() === 1,
        10_000,
        'the install to queue behind the save',
      );
      expect(events.some((event) => event.startsWith('reserved'))).toBe(false);
      release.open();
      expect((await saving).success).toBe(true);
      await installing;

      const reserved = events.findIndex((event) =>
        event.startsWith('reserved'),
      );
      expect(reserved).toBeGreaterThan(events.indexOf('save committed'));
      const dir = await customDir();
      expect(
        fs.readFileSync(join(dir, 'helper', 'SKILL.md'), 'utf8'),
      ).toContain('New');
      expect(
        fs.readFileSync(join(dir, 'helper-2', 'SKILL.md'), 'utf8'),
      ).toContain('Packaged');
    },
    30_000,
  );

  test.each(CALLERS)(
    'a Collections %s fetches its blobs without the skill lock',
    async (caller) => {
      await seedCustomSkill('helper', 'Old');
      const events: string[] = [];
      const release = gate();
      const { parked } = await logSkillWrites(events, release.opened);
      const served = serveCollectionPackage('helper', events);

      const saving = save('helper', 'helper');
      await parked;
      const installing = installCollection(caller, served);
      // The save still holds the lock while the install fetches.
      await waitUntil(
        () => events.includes('blob fetched'),
        10_000,
        'the install to fetch its blob',
      );
      expect(events).toEqual(['old moved aside', 'blob fetched']);
      release.open();
      expect((await saving).success).toBe(true);
      await installing;
    },
    30_000,
  );

  test.each(CALLERS)(
    'a failed Collections %s rolls back before a queued save of the same name runs',
    async (caller) => {
      const custom = await customDir();
      const events: string[] = [];
      const release = gate();
      const reserved = gate();
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          mkdir: async (
            ...args: Parameters<typeof actual.mkdir>
          ): Promise<string | undefined> => {
            const made = await actual.mkdir(...args);
            if (String(args[0]) === join(custom, 'helper') && !events.length) {
              events.push('reserved helper');
              reserved.open();
              await release.opened;
            }
            return made;
          },
          writeFile: async (
            ...args: Parameters<typeof actual.writeFile>
          ): Promise<void> => {
            if (args[0] === join(custom, 'helper', 'SKILL.md'))
              if (events.length === 1) {
                events.push('install write failed');
                throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
              }
            await actual.writeFile(...args);
          },
        };
      });
      const lock = watchSkillLock();
      const served = serveCollectionPackage('helper', []);

      const installing = installCollection(caller, served).then(
        () => 'installed',
        (error: unknown) => String(error),
      );
      await reserved.opened;
      const saving = save('helper');
      // The save waits behind the install's reservation and writes nothing.
      await waitUntil(
        () => lock.waiting() === 1,
        10_000,
        'the save to queue behind the install',
      );
      expect(fs.readdirSync(join(custom, 'helper'))).toEqual([]);
      release.open();

      expect(await installing).toContain('no space');
      expect((await saving).success).toBe(true);
      expect(await listedNames()).toEqual(['helper']);
      expect(
        fs.readFileSync(join(custom, 'helper', 'SKILL.md'), 'utf8'),
      ).toContain('New');
    },
    30_000,
  );

  /** Holds the install's check-budget timer, so a case can run it out. */
  async function holdCheckBudget(): Promise<{
    started: () => boolean;
    expire: () => void;
  }> {
    const { MATERIALIZATION_CHECK_BUDGET_MS } =
      await import('../skill-package-install');
    const realSetTimeout = globalThis.setTimeout;
    let held: (() => void) | undefined;
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback: () => void, ms?: number) => {
        if (ms !== MATERIALIZATION_CHECK_BUDGET_MS)
          return realSetTimeout(callback, ms);
        held = callback;
        return realSetTimeout(() => {}, 0);
      });
    return { started: () => held !== undefined, expire: () => held?.() };
  }

  /**
   * Turns resource contexts on and binds `helper`, and any `more` names,
   * to one install receipt, so the install looks its share up through
   * `lookup`.
   */
  async function bindHelperReceipt(
    lookup: () => Promise<object>,
    more: readonly string[] = [],
  ): Promise<void> {
    fs.mkdirSync(getDataDir(), { recursive: true });
    const { receipts, before } = seedInstallReceipt(await customId('helper'));
    const bound = [await customId('helper')];
    for (const name of more) bound.push(await customId(name));
    fs.writeFileSync(
      receipts,
      JSON.stringify(before).replace(
        JSON.stringify(bound[0]),
        bound.map((id) => JSON.stringify(id)).join(','),
      ),
    );
    jest.doMock('../resource-lanes', (): object => ({
      ...jest.requireActual<object>('../resource-lanes'),
      skillResourceContextEnabled: (): boolean => true,
      assertSkillContext: (): Promise<void> => Promise.resolve(),
      skillContextSnapshot: (): Promise<string> => Promise.resolve('context'),
      assertSkillContextSnapshot: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../canopy-server-client', (): object => ({
      ...jest.requireActual<object>('../canopy-server-client'),
      getSharedSkill: lookup,
    }));
  }

  /** The skill folders in the custom source, hidden ones left out. */
  async function customFolders(): Promise<string[]> {
    const custom = await customDir();
    if (!fs.existsSync(custom)) return [];
    return fs
      .readdirSync(custom, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each(['re-check', 'receipt lookup'])(
    'a shared update whose %s outlasts the check budget writes nothing and frees the lock',
    async (slow) => {
      const events: string[] = [];
      const served = serveCollectionPackage('helper', events);
      const hang = (): Promise<never> => new Promise(() => {});
      const reached = gate();
      if (slow === 'receipt lookup')
        await bindHelperReceipt(() => {
          reached.open();
          return hang();
        });
      // Only the re-check after the blob fetch, inside the lock, is slow.
      const assertCurrent = (): Promise<void> => {
        if (slow !== 're-check' || !events.includes('blob fetched'))
          return Promise.resolve();
        reached.open();
        return hang();
      };
      const budget = await holdCheckBudget();

      const installing = installCollection(
        'shared update',
        served,
        assertCurrent,
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await reached.opened;
      await waitUntil(budget.started, 10_000, 'the check budget to start');
      expect(await customFolders()).toEqual([]);
      budget.expire();

      const failure = await installing;
      expect(failure).toHaveProperty('code', 'conflict');
      expect(failure instanceof Error && failure.message).toContain(
        'Try again',
      );
      expect(await customFolders()).toEqual([]);
      expect((await save('other')).success).toBe(true);
      expect(await customFolders()).toEqual(['other']);
    },
    30_000,
  );

  test('a shared update of a receipt-bound name makes every cloud read before its first write', async () => {
    const events: string[] = [];
    await logSkillWrites(events, Promise.resolve());
    const served = serveCollectionPackage('helper', events);
    await bindHelperReceipt(() => {
      events.push('receipt lookup');
      return Promise.resolve({ owner: { type: 'user', id: 'u', name: null } });
    });
    const assertCurrent = (): Promise<void> => {
      events.push('re-check');
      return Promise.resolve();
    };

    await installCollection('shared update', served, assertCurrent);

    expect(
      fs.readFileSync(join(await customDir(), 'helper', 'SKILL.md'), 'utf8'),
    ).toContain('Packaged');
    const firstWrite = events.indexOf('reserved helper');
    expect(firstWrite).toBeGreaterThan(events.lastIndexOf('receipt lookup'));
    expect(firstWrite).toBeGreaterThan(events.lastIndexOf('re-check'));
    expect(events.indexOf('receipt lookup')).toBeGreaterThan(
      events.indexOf('blob fetched'),
    );
    // The in-lock re-check comes after the lookups, right before the write.
    expect(events.lastIndexOf('re-check')).toBeGreaterThan(
      events.lastIndexOf('receipt lookup'),
    );
  }, 30_000);

  test.each(CALLERS)(
    'a Collections %s refuses a planned name another writer takes first',
    async (caller) => {
      const custom = await customDir();
      jest.doMock('node:fs/promises', (): object => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        let taken = false;
        return {
          ...actual,
          mkdir: async (
            ...args: Parameters<typeof actual.mkdir>
          ): Promise<string | undefined> => {
            if (args[0] === join(custom, 'helper') && !taken) {
              // An installer that takes no skill lock gets there first.
              taken = true;
              await actual.mkdir(join(custom, 'helper'), { recursive: true });
              await actual.writeFile(join(custom, 'helper', 'theirs'), 'x');
            }
            return actual.mkdir(...args);
          },
        };
      });
      const served = serveCollectionPackage('helper', []);

      await expect(installCollection(caller, served)).rejects.toThrow(
        `Couldn't reserve the folder name "helper": another skill change took it. Try again.`,
      );
      expect(await customFolders()).toEqual(['helper']);
      expect(fs.readdirSync(join(custom, 'helper'))).toEqual(['theirs']);
    },
    30_000,
  );

  test.each(['with', 'without'])(
    'a scoped import %s the skill lock installs a dependency and its provider twin into one folder',
    async (lock) => {
      await bindHelperReceipt(() =>
        Promise.resolve({ owner: { type: 'user', id: 'u', name: null } }),
      );
      const { download, blobs } = packageOf([
        { id: 'dep-claude', rootName: 'dep', body: 'Dep', provider: 'claude' },
        { id: 'dep-codex', rootName: 'dep', body: 'Dep', provider: 'codex' },
      ]);
      const detail: SharedSkillDetail = {
        id: 'rs',
        name: 'primary',
        description: '',
        contentHash: 'h',
        shareScope: 'private',
        owner: { type: 'user', id: 'u', name: null },
        createdBy: { id: 'u', name: null, email: null },
        createdAt: STAMP_25,
        updatedAt: STAMP_25,
        canUpdate: false,
        canDelete: false,
        publicShare: null,
        rawSkill: 'x',
      };
      const { installSubjectCapabilityPackage } =
        await import('../skill-package-install');
      const { runSkillMutation } = await import('../skill-mutations');

      await installSubjectCapabilityPackage({
        owner: { kind: 'skill', localId: 'primary' },
        originExternalId: 'rs',
        packageRef: { version: 1, digest: download.digest },
        download,
        fetchBlob: (sha256) => {
          const bytes = blobs.get(sha256);
          return bytes
            ? Promise.resolve(bytes)
            : Promise.reject(new Error('Unknown blob'));
        },
        skillContext: { snapshot: 'context', detail, reusableIds: new Set() },
        // With the lock, the serialized planner picks the names.
        ...(lock === 'with'
          ? { serializeMaterialization: runSkillMutation }
          : {}),
      });

      expect(await customFolders()).toEqual(['dep']);
    },
    30_000,
  );

  test.each(CALLERS)(
    'a Collections %s installs skills whose names differ only by case',
    async (caller) => {
      const served = serveCollectionPackage(
        'Helper',
        [],
        [{ rootName: 'helper', body: 'Other' }],
      );

      await installCollection(caller, served);

      // Two folders that stay distinct on a volume that ignores case, each
      // holding its own skill.
      const folders = await customFolders();
      expect(new Set(folders.map((name) => name.toLowerCase())).size).toBe(2);
      const custom = await customDir();
      const bodies = folders.map((name) =>
        fs.readFileSync(join(custom, name, 'SKILL.md'), 'utf8').trim(),
      );
      expect(bodies.map((body) => body.split('\n').pop()).sort()).toEqual([
        'Other',
        'Packaged',
      ]);
    },
    30_000,
  );

  test('a shared update whose check budget ran out starts no further receipt lookup', async () => {
    const served = serveCollectionPackage(
      'helper',
      [],
      [{ rootName: 'other', body: 'Other' }],
    );
    let lookups = 0;
    const answer = gate();
    await bindHelperReceipt(async () => {
      lookups += 1;
      await answer.opened;
      return { owner: { type: 'user', id: 'u', name: null } };
    }, ['other']);
    const budget = await holdCheckBudget();

    const installing = installCollection('shared update', served).then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitUntil(
      () => lookups === 1 && budget.started(),
      10_000,
      'the first receipt lookup inside the budget',
    );
    budget.expire();
    expect(await installing).toBeInstanceOf(Error);
    answer.open();
    // The abandoned pass would start the next lookup right after this one.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(lookups).toBe(1);
    expect(await customFolders()).toEqual([]);
  }, 30_000);

  test('a shared update whose check budget runs out during a receipt read starts no lookup', async () => {
    const served = serveCollectionPackage('helper', []);
    let lookups = 0;
    await bindHelperReceipt(() => {
      lookups += 1;
      return Promise.resolve({ owner: { type: 'user', id: 'u', name: null } });
    });
    // The first account read inside the budget, before the receipt's lookup.
    // Mocked before holdCheckBudget loads the installer and its imports.
    const read = gate();
    let paused = false;
    let budgetStarted = (): boolean => false;
    jest.doMock('../../lib/canopy-cloud-account-store', (): object => ({
      ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
      readCanopyCloudAccountWithStatus: async (): Promise<object> => {
        if (budgetStarted() && !paused) {
          paused = true;
          await read.opened;
        }
        return { status: 'ok', entry: { account: { id: 'acct' } } };
      },
    }));
    const budget = await holdCheckBudget();
    budgetStarted = (): boolean => budget.started();

    const installing = installCollection('shared update', served).then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitUntil(() => paused, 10_000, 'the receipt read inside the budget');
    budget.expire();
    expect(await installing).toBeInstanceOf(Error);
    read.open();
    // The abandoned pass would start the lookup right after the read.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(lookups).toBe(0);
    expect(await customFolders()).toEqual([]);
  }, 30_000);

  test('a shared update whose check budget runs out during its revision read starts no live read', async () => {
    const served = serveCollectionPackage('helper', []);
    const budget = await holdCheckBudget();
    const { collectionMutationPorts } =
      await import('../../collections/collection-mutation-ports');
    const { applyCollectionUpdate } =
      await import('../../collections/collection-mutations');
    const config: CollectionConfig = {
      id: 'c011ec7e-0000-4000-8000-000000000001',
      name: 'Team kit',
      description: '',
      skills: [],
      plugins: [],
      mcpServers: [],
      createdAt: STAMP_25,
      updatedAt: STAMP_25,
      revision: 'r1',
      sharedSource: { remoteId: REMOTE, fetchedAt: STAMP_25 },
    };
    let liveReads = 0;
    // The first revision read inside the budget: the end-of-pass-1 re-check's.
    const read = gate();
    let paused = false;
    const updating = applyCollectionUpdate(
      { collectionId: config.id, expectedRevision: 'r1' },
      {
        ...collectionMutationPorts,
        captureContext: () => Promise.resolve('context'),
        assertContext: () => Promise.resolve(),
        read: async () => {
          if (budget.started() && !paused) {
            paused = true;
            await read.opened;
          }
          return config;
        },
        live: () => {
          liveReads += 1;
          return Promise.resolve({
            contentHash: served.contentHash,
            collection: {
              version: 1,
              name: 'Team kit',
              description: '',
              items: [],
            },
            customSkills: [],
            package: served.ref,
          });
        },
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitUntil(
      () => paused,
      10_000,
      'the revision read inside the budget',
    );
    const before = liveReads;
    budget.expire();
    expect(await updating).toBeInstanceOf(Error);
    read.open();
    // The abandoned re-check would start its live read right after the read.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(liveReads).toBe(before);
    expect(await customFolders()).toEqual([]);
  }, 30_000);

  test.each(CALLERS)(
    'a Collections %s installs case-variant roots with the same SKILL.md into their own folders',
    async (caller) => {
      const served = serveCollectionPackage(
        'Helper',
        [],
        [
          {
            rootName: 'helper',
            skillName: 'Helper',
            body: 'Packaged',
            notes: 'two',
          },
        ],
      );

      await installCollection(caller, served);

      const folders = await customFolders();
      expect(new Set(folders.map((name) => name.toLowerCase())).size).toBe(2);
      const custom = await customDir();
      const notes = folders.map((name) =>
        fs.existsSync(join(custom, name, 'notes.md'))
          ? fs.readFileSync(join(custom, name, 'notes.md'), 'utf8')
          : 'none',
      );
      expect(notes.sort()).toEqual(['none', 'two']);
    },
    30_000,
  );

  test('an unlocked install keeps the files a save swaps into its reused folder', async () => {
    const custom = await customDir();
    // An existing `dep` with the package's exact SKILL.md, so it's reused.
    fs.mkdirSync(join(custom, 'dep'), { recursive: true });
    fs.writeFileSync(
      join(custom, 'dep', 'SKILL.md'),
      '---\nname: dep\ndescription: packaged\n---\nDep\n',
    );
    let swapped = false;
    jest.doMock('node:fs/promises', (): object => {
      const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
      return {
        ...actual,
        writeFile: async (
          ...args: Parameters<typeof actual.writeFile>
        ): Promise<void> => {
          await actual.writeFile(...args);
          // Right after the first provider tree adds its notes, a custom save
          // swaps the user's edited `dep` into place.
          if (args[0] === join(custom, 'dep', 'notes.md') && !swapped) {
            swapped = true;
            await actual.rename(join(custom, 'dep'), join(custom, '.old-dep'));
            await actual.mkdir(join(custom, 'dep'));
            await actual.writeFile(
              join(custom, 'dep', 'SKILL.md'),
              '---\nname: dep\ndescription: edited\n---\nEdited\n',
            );
            await actual.writeFile(join(custom, 'dep', 'notes.md'), 'mine');
          }
        },
      };
    });
    const { download, blobs } = packageOf([
      {
        id: 'dep-claude',
        rootName: 'dep',
        body: 'Dep',
        notes: 'package',
        provider: 'claude',
      },
      {
        id: 'dep-codex',
        rootName: 'dep',
        body: 'Dep',
        notes: 'package',
        provider: 'codex',
      },
    ]);
    const { installSubjectCapabilityPackage } =
      await import('../skill-package-install');

    const installed = await installSubjectCapabilityPackage({
      owner: { kind: 'skill', localId: 'primary' },
      packageRef: { version: 1, digest: download.digest },
      download,
      fetchBlob: (sha256) => {
        const bytes = blobs.get(sha256);
        return bytes
          ? Promise.resolve(bytes)
          : Promise.reject(new Error('Unknown blob'));
      },
    });

    expect(swapped).toBe(true);
    // The twin no longer matches the edited `dep`, so it takes `dep-2`.
    expect(
      installed.installedSkills.map((skill) => skill.localName).sort(),
    ).toEqual(['dep', 'dep-2']);
    expect((await customFolders()).sort()).toEqual(['dep', 'dep-2']);
    expect(fs.readFileSync(join(custom, 'dep', 'notes.md'), 'utf8')).toBe(
      'mine',
    );
    expect(fs.readFileSync(join(custom, 'dep', 'SKILL.md'), 'utf8')).toContain(
      'Edited',
    );
  }, 30_000);

  test('a shared update refuses a reused folder another writer changed during its checks', async () => {
    const custom = await customDir();
    // An existing `helper` with the package's exact SKILL.md, so it's planned for reuse.
    fs.mkdirSync(join(custom, 'helper'), { recursive: true });
    fs.writeFileSync(
      join(custom, 'helper', 'SKILL.md'),
      '---\nname: helper\ndescription: packaged\n---\nPackaged\n',
    );
    const events: string[] = [];
    await logSkillWrites(events, Promise.resolve());
    // The installer copies the bound resources last first, so `other` is
    // created before `helper` is re-checked and the refusal has one to undo.
    const served = serveCollectionPackage('helper', events, [
      { rootName: 'other', body: 'Other' },
    ]);
    // During the in-lock re-check, a writer without the lock edits `helper`.
    // Each blob fetch re-checks first, so only the call after both blobs is it.
    const assertCurrent = (): Promise<void> => {
      if (events.filter((event) => event === 'blob fetched').length === 2)
        fs.writeFileSync(
          join(custom, 'helper', 'SKILL.md'),
          '---\nname: helper\ndescription: edited\n---\nEdited\n',
        );
      return Promise.resolve();
    };

    await expect(
      installCollection('shared update', served, assertCurrent),
    ).rejects.toThrow(
      `Couldn't reserve the folder name "helper": another skill change took it. Try again.`,
    );
    // `other` was created, then rolled back; the edit is untouched.
    expect(events).toContain('reserved other');
    expect(await customFolders()).toEqual(['helper']);
    expect(fs.readdirSync(join(custom, 'helper'))).toEqual(['SKILL.md']);
    expect(
      fs.readFileSync(join(custom, 'helper', 'SKILL.md'), 'utf8'),
    ).toContain('Edited');
  }, 30_000);
});
