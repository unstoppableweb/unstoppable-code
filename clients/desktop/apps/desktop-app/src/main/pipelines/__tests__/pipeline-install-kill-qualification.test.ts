import type * as PackageInstallDaemonRouteHelper from '../../__tests__/helpers/package-install-daemon-route';
import type * as SealedStorage from '../../pipeline-editor/workflow-sealed-storage';
jest.mock('../../lib/daemon-pipeline-package-route', () =>
  jest
    .requireActual<typeof PackageInstallDaemonRouteHelper>(
      '../../__tests__/helpers/package-install-daemon-route',
    )
    .packageInstallRouteInProcess(),
);
jest.mock('../../pipeline-editor/workflow-sealed-storage', () => {
  const actual = jest.requireActual<typeof SealedStorage>(
    '../../pipeline-editor/workflow-sealed-storage',
  );
  const storages = new Map<string, SealedStorage.WorkflowSealedStorage>();
  return {
    ...actual,
    getWorkflowSealedStorage: (): SealedStorage.WorkflowSealedStorage => {
      const keysFilePath = `${process.env.CANOPY_DATA_DIR}/test-vault-keys.bin`;
      const storage =
        storages.get(keysFilePath) ??
        actual.createWorkflowSealedStorage({
          keysFilePath,
          encryption: {
            assertCanRead: () => undefined,
            assertCanWrite: () => undefined,
            encrypt: (text) => Buffer.from(text, 'utf8').reverse(),
            decrypt: (wrapped) =>
              Buffer.from(wrapped).reverse().toString('utf8'),
          },
        });
      storages.set(keysFilePath, storage);
      return storage;
    },
  };
});

import { spawn } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { getStoredPipelineText } from '@canopy/execution-engine/pipelines/store';
import { createResourceInstallReceiptsStore } from '../../lib/resource-install-receipts';
import { recoverInterruptedPipelineInstalls } from '../pipeline-install-intents';
import { listPipelinePackageInstalls } from '../pipeline-package-install-store';
import { upsertPipelinePackageInstall } from '../../__tests__/helpers/package-install-writer';
import {
  KILL_FIXTURE,
  KILL_FIXTURE_TEXT,
  killFixtureReceipt,
  killFixtureRecord,
  type KillBoundary,
} from './fixtures/pipeline-install-kill-process';
import { registerCommittedDraftRecoverySuite } from './committed-draft-recovery-suite';
import { bundlePipelineInstallKillProcess } from './fixtures/bundle-pipeline-install-kill-process';
import {
  daemonDefinitionStore,
  registerDaemonStoreDefinitionRoute,
} from './fixtures/daemon-store-definition-route';

jest.setTimeout(900_000);

const REPOSITORY_ROOT = resolve(__dirname, '../../../../../..');
const memoryLimit = process.constrainedMemory();
const PARALLEL_KILLS = memoryLimit && memoryLimit <= 5 * 1024 ** 3 ? 1 : 4;
const INTENT_RECORD = /^pipeline-install-intents\/[0-9a-f-]{36}\.json$/;
const TEMPORARY = /(^|\/)\.[^/]+\.\d+\.[0-9a-f-]{36}\.tmp$/;

const located = { path: z.string() };
const COUNTED = z.object({
  boundaries: z.array(
    z.union([
      z.object({
        op: z.enum(['create', 'flush']),
        ...located,
        directory: z.boolean(),
      }),
      z.object({ op: z.enum(['rename', 'link']), ...located, to: z.string() }),
      z.object({ op: z.literal('remove'), ...located }),
    ]),
  ),
});

type Scenario = 'created' | 'replaced' | 'rollback' | 'recover';

type Install = 'created' | 'replaced';

let childScript = '';
let bundleDirectory = '';

function runChild(
  dataDir: string,
  scenario: Scenario,
  killAt: number,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const child = spawn(
    process.execPath,
    [childScript, scenario, String(killAt)],
    {
      cwd: REPOSITORY_ROOT,
      env: {
        ...process.env,
        CANOPY_DATA_DIR: dataDir,
        NODE_COMPILE_CACHE: join(bundleDirectory, 'compile-cache'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  return new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((done, fail) => {
    child.once('error', fail);
    child.once('close', (code, signal) =>
      done({ code, signal, stdout, stderr }),
    );
  });
}

async function countBoundaries(
  dataDir: string,
  scenario: Scenario,
): Promise<KillBoundary[]> {
  const { stdout, ...result } = await runChild(dataDir, scenario, 0);
  expect(result).toEqual({ code: 0, signal: null, stderr: '' });
  const { boundaries } = COUNTED.parse(JSON.parse(stdout));
  expect(boundaries.length).toBeGreaterThan(0);
  return boundaries;
}

async function killAt(
  dataDir: string,
  scenario: Scenario,
  boundary: number,
): Promise<void> {
  const { code, signal, stdout, stderr } = await runChild(
    dataDir,
    scenario,
    boundary,
  );
  expect({
    boundary,
    finished: stdout.includes('"done"') || (code === 0 && signal === null),
    stderr,
  }).toEqual({ boundary, finished: false, stderr: '' });
}

async function killAtEach(
  killed: readonly string[],
  scenario: Scenario,
): Promise<void> {
  const failures: unknown[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!failures.length && next < killed.length) {
      const index = next;
      next += 1;
      await killAt(killed[index], scenario, index + 1).catch((error) =>
        failures.push(error),
      );
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_KILLS }, worker));
  if (failures.length) throw failures[0];
}

let roots: string[] = [];
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeAll(async () => {
  registerDaemonStoreDefinitionRoute();
  bundleDirectory = mkdtempSync(
    join(tmpdir(), 'pipeline-install-kill-bundle-'),
  );
  childScript = await bundlePipelineInstallKillProcess(bundleDirectory);
});

afterAll(() => {
  rmSync(bundleDirectory, { recursive: true, force: true, maxRetries: 5 });
});

function newRoot(): string {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'pipeline-install-kill-')),
  );
  roots.push(root);
  return root;
}

function copyOf(source: string): string {
  const root = newRoot();
  cpSync(source, root, { recursive: true });
  return root;
}

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  for (const root of roots)
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  roots = [];
});

interface InstallState {
  readonly text: string | null;
  readonly recordHash: string | null;
  readonly recordDigest: string | null;
  readonly receiptHash: string | null;
}

const ABSENT: InstallState = {
  text: null,
  recordHash: null,
  recordDigest: null,
  receiptHash: null,
};

function stateOf(text: string, digest: string): InstallState {
  const hash = hashPipelinePackageYaml(text);
  return { text, recordHash: hash, recordDigest: digest, receiptHash: hash };
}

const INSTALLED = stateOf(KILL_FIXTURE_TEXT.installed, KILL_FIXTURE.digest);
const BEFORE = stateOf(KILL_FIXTURE_TEXT.before, KILL_FIXTURE.previousDigest);

async function observe(dataDir: string): Promise<InstallState> {
  process.env.CANOPY_DATA_DIR = dataDir;
  const id = KILL_FIXTURE.definitionId;
  const stored = getStoredPipelineText(id);
  const record = (await listPipelinePackageInstalls(dataDir)).find(
    (row) => row.localPipelineId === id,
  );
  const receipt = await createResourceInstallReceiptsStore(
    KILL_FIXTURE.accountId,
  ).find('pipelines', KILL_FIXTURE.remoteId);
  return {
    text: stored.success && stored.data !== undefined ? stored.data : null,
    recordHash: record?.pipelineContentHash ?? null,
    recordDigest: record?.packageDigest ?? null,
    receiptHash: receipt?.localResourceIds?.includes(id) ? receipt.hash : null,
  };
}

function ownerlessWriterLock(dataDir: string): string | null {
  const lock = join(dataDir, 'locks', 'pipeline-definitions', 'writer.lock');
  try {
    return readFileSync(lock, 'utf8') === '' ? lock : null;
  } catch {
    return null;
  }
}

async function recoverSkippingWaits(): Promise<void> {
  const now = Date.now.bind(Date);
  const wait = globalThis.setTimeout;
  let skipped = 0;
  const spies = [
    jest.spyOn(Date, 'now').mockImplementation(() => now() + skipped),
    jest.spyOn(Atomics, 'wait').mockImplementation((...args) => {
      skipped += args[3] ?? 0;
      return 'timed-out';
    }),
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback: () => void, delay = 0) =>
        delay > 8_000
          ? wait(callback, delay)
          : wait(() => {
              skipped += delay;
              callback();
            }, 0),
      ),
  ];
  try {
    await recoverInterruptedPipelineInstalls();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

async function recoverAsNextStart(dataDir: string): Promise<void> {
  process.env.CANOPY_DATA_DIR = dataDir;
  const lock = ownerlessWriterLock(dataDir);
  const before = await observe(dataDir);
  const records = intentRecords(dataDir);
  await recoverSkippingWaits();
  if (lock === null || intentRecords(dataDir).length === 0) return;
  expect(await observe(dataDir)).toEqual(before);
  expect(intentRecords(dataDir)).toEqual(records);
  const past = new Date(Date.now() - 31_000);
  utimesSync(lock, past, past);
  await recoverSkippingWaits();
}

function intentRecords(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, 'pipeline-install-intents')).filter(
      (name) => /^[0-9a-f-]{36}\.json$/.test(name),
    );
  } catch {
    return [];
  }
}

async function seedBefore(dataDir: string): Promise<void> {
  process.env.CANOPY_DATA_DIR = dataDir;
  const text = KILL_FIXTURE_TEXT.before;
  const saved = daemonDefinitionStore().saveStoredPipeline(
    {
      id: KILL_FIXTURE.definitionId,
      name: 'Before',
      description: '',
      icon: '',
      content: parsePipelineText(text),
      rawContent: text,
    },
    { id: KILL_FIXTURE.definitionId },
  );
  if (!saved.success) throw new Error(saved.error);
  await upsertPipelinePackageInstall(
    join(dataDir, 'pipeline-package-installs.json'),
    killFixtureRecord(text, KILL_FIXTURE.previousDigest),
  );
  await createResourceInstallReceiptsStore(KILL_FIXTURE.accountId).record(
    killFixtureReceipt(text),
  );
}

async function newInstallRoot(install: Install): Promise<string> {
  const root = newRoot();
  if (install === 'replaced') await seedBefore(root);
  return root;
}

function recordRemoval(boundaries: readonly KillBoundary[]): number {
  const index = boundaries.findIndex(
    (boundary) => boundary.op === 'remove' && INTENT_RECORD.test(boundary.path),
  );
  if (index < 0) throw new Error('The install never removed its record');
  return index + 1;
}

const parentOf = (entry: string): string =>
  entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/')) : '';

const isBookkeeping = (entry: string): boolean =>
  entry === 'locks' || entry.startsWith('locks/') || TEMPORARY.test(entry);

function auditFlushOrder(
  boundaries: readonly KillBoundary[],
  options: { recordAtStart: boolean },
): string[] {
  const entries = new Set<string>();
  const contents = new Set<string>();
  const violations: string[] = [];
  let record: string | null = options.recordAtStart
    ? 'pipeline-install-intents/<earlier>.json'
    : null;
  const recordDurable = (): boolean =>
    record !== null &&
    !contents.has(record) &&
    !entries.has(record) &&
    ![...entries].some(
      (entry) => entry !== '' && `${record}`.startsWith(`${entry}/`),
    );
  boundaries.forEach((boundary, index) => {
    const at = `${index + 1} ${boundary.op} ${boundary.path}`;
    const target =
      boundary.op === 'rename' || boundary.op === 'link'
        ? boundary.to
        : boundary.path;
    const covered =
      boundary.op !== 'flush' &&
      !isBookkeeping(target) &&
      !target.startsWith('pipeline-install-intents') &&
      !(boundary.op === 'create' && !boundary.directory);
    if (covered && !recordDurable())
      violations.push(`${at}: written before its install record was durable`);
    if (boundary.op === 'remove' && INTENT_RECORD.test(boundary.path)) {
      const lost = [
        ...[...entries].filter(
          (entry) => !isBookkeeping(entry) && entry !== boundary.path,
        ),
        ...[...contents].filter((file) => !isBookkeeping(file)),
      ];
      if (lost.length > 0)
        violations.push(
          `${at}: record removed while ${lost.join(', ')} could still be lost`,
        );
      record = null;
    }
    switch (boundary.op) {
      case 'create':
        entries.add(boundary.path);
        if (!boundary.directory) contents.add(boundary.path);
        break;
      case 'rename':
        entries.add(boundary.path);
        entries.add(boundary.to);
        if (contents.delete(boundary.path)) contents.add(boundary.to);
        else contents.delete(boundary.to);
        if (INTENT_RECORD.test(boundary.to)) record = boundary.to;
        break;
      case 'link':
        entries.add(boundary.to);
        if (contents.has(boundary.path)) contents.add(boundary.to);
        break;
      case 'remove':
        entries.add(boundary.path);
        for (const file of [...contents])
          if (file === boundary.path || file.startsWith(`${boundary.path}/`))
            contents.delete(file);
        break;
      case 'flush':
        if (boundary.directory) {
          for (const entry of [...entries])
            if (parentOf(entry) === boundary.path) entries.delete(entry);
        } else contents.delete(boundary.path);
        break;
    }
  });
  return violations;
}

async function expectWholeAfterEveryKill(
  scenario: Scenario,
  boundaries: readonly KillBoundary[],
  before: string,
  expected: (boundary: number) => InstallState,
): Promise<void> {
  const killed = boundaries.map(() => copyOf(before));
  await killAtEach(killed, scenario);
  for (const [index, root] of killed.entries()) {
    const boundary = index + 1;
    await recoverAsNextStart(root);
    expect({
      boundary,
      state: await observe(root),
      intents: intentRecords(root),
    }).toEqual({ boundary, state: expected(boundary), intents: [] });
  }
}

describe('a pipeline install when the app or the computer stops midway', () => {
  describe.each<[Install, InstallState]>([
    ['created', ABSENT],
    ['replaced', BEFORE],
  ])('%s', (install, before) => {
    it('is whole or rolled back after the next start, wherever it stopped', async () => {
      const seeded = await newInstallRoot(install);
      const counted = copyOf(seeded);
      const boundaries = await countBoundaries(counted, install);
      expect(await observe(counted)).toEqual(INSTALLED);
      expect(auditFlushOrder(boundaries, { recordAtStart: false })).toEqual([]);
      const removal = recordRemoval(boundaries);
      await expectWholeAfterEveryKill(install, boundaries, seeded, (boundary) =>
        boundary >= removal ? INSTALLED : before,
      );
    });

    it('is still rolled back when the start undoing it is stopped too', async () => {
      const partial = await newInstallRoot(install);
      const complete = await countBoundaries(copyOf(partial), install);
      await killAt(partial, install, recordRemoval(complete) - 1);
      expect(intentRecords(partial)).toHaveLength(1);
      const counted = copyOf(partial);
      const boundaries = await countBoundaries(counted, 'recover');
      expect(await observe(counted)).toEqual(before);
      expect(auditFlushOrder(boundaries, { recordAtStart: true })).toEqual([]);
      await expectWholeAfterEveryKill(
        'recover',
        boundaries,
        partial,
        () => before,
      );
    });
  });

  it('undoes a failed install in an order a power cut cannot break', async () => {
    const boundaries = await countBoundaries(newRoot(), 'rollback');
    expect(auditFlushOrder(boundaries, { recordAtStart: false })).toEqual([]);
  });
});

registerCommittedDraftRecoverySuite();
