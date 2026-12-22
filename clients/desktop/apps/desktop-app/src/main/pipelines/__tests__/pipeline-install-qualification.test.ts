import type * as PackageInstallDaemonRouteHelper from '../../__tests__/helpers/package-install-daemon-route';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resetResolvedCanopyDataDirCache } from '@canopy/execution-engine/canopy-paths';
import * as pipelinePaths from '@canopy/execution-engine/pipelines/config-paths';
import {
  getStoredPipeline,
  getStoredPipelineText,
  listStoredPipelines,
} from '@canopy/execution-engine/pipelines/store';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import type { InstallReceipt } from '@canopy/execution-engine/lib/resource-context-policy';
import type { PipelinePackageInstallRecordV1 } from '@canopy/execution-engine/types/pipeline';

let mockRoot = '';
/**
 * The data root for the preference paths, which main's preferences port
 * resolves while the imports below still load (os-notifications claims its
 * outbox at import), before `mockRoot` is initialized. That claim only
 * resolves the path in memory, so an empty root then is harmless.
 */
function mockPreferencesRoot(): string {
  try {
    return mockRoot;
  } catch {
    return '';
  }
}
jest.mock('../../lib/paths', () => ({
  getDataDir: (): string => mockPreferencesRoot(),
  getPreferencesFilePath: (): string =>
    join(mockPreferencesRoot(), 'preferences.json'),
  getClientPreferencesFilePath: (): string =>
    join(mockPreferencesRoot(), 'client-preferences.json'),
  getPipelineInstallIntentsDir: (): string => `${mockRoot}/intents`,
  getPipelinePackageInstallStorePath: (): string =>
    `${mockRoot}/pipeline-package-installs.json`,
  getPipelineAssetsDir: (id: string): string =>
    `${mockRoot}/pipeline-data/${id}/assets`,
  getPipelineAssetsManifestPath: (id: string): string =>
    `${mockRoot}/pipeline-data/${id}/assets.json`,
}));
jest.mock('../../canopy-cloud/shared-item-subscriptions', () => ({
  recordSharedItemLocalUninstall: jest.fn(),
}));
jest.mock('../../lib/daemon-pipeline-package-route', () =>
  jest
    .requireActual<
      typeof PackageInstallDaemonRouteHelper
    >('../../__tests__/helpers/package-install-daemon-route')
    .packageInstallRouteInProcess(),
);
jest.mock('../pipeline-local-metadata-store', () => ({
  deleteUserPipelineLocalMetadata: jest.fn(),
}));

import { recordSharedItemLocalUninstall } from '../../canopy-cloud/shared-item-subscriptions';
import { createResourceInstallReceiptsStore } from '../../lib/resource-install-receipts';
import { deleteUserPipelineLocalMetadata } from '../pipeline-local-metadata-store';
import * as installStore from '../pipeline-package-install-store';
import { listPipelinePackageInstalls } from '../pipeline-package-install-store';
import { upsertPipelinePackageInstall } from '../../__tests__/helpers/package-install-writer';
import * as pipelineStore from '@canopy/execution-engine/pipelines/store';
import * as pipelineReadStore from '@canopy/execution-engine/pipelines/store-read';
import * as logging from '../../lib/main-process-logging';
import * as durableStoreWrite from '../../lib/durable-store-write';
import { installPipelineAssets } from '../pipeline-asset-install';
import {
  beginPipelineInstallIntent,
  isPipelineDefinitionClaimed,
  pipelineDefinitionRecoveryRefusal,
  recoverInterruptedPipelineInstalls,
  RUN_START_RECOVERY_WAIT_MS,
  type PipelineInstallIntent,
} from '../pipeline-install-intents';
import { setRunStartRecoveryWaitForTests } from '@canopy/core-runtime/node/pipeline/store/install-journal';
import {
  GOLDEN_RUN_START_RECOVERY_WAIT_MS,
  withGoldenRunStartRecoveryWait,
} from '../../__tests__/pipeline-golden/world';
import {
  daemonDefinitionStore,
  registerDaemonStoreDefinitionRoute,
} from './fixtures/daemon-store-definition-route';

const ACCOUNT = 'account-1';
const REMOTE = 'remote-1';
const DIGEST = `pp:v1:${'a'.repeat(43)}`;
const OLD_DIGEST = `pp:v1:${'b'.repeat(43)}`;

function yaml(name: string): string {
  return `name: ${name}\non: dispatch\njobs:\n  run:\n    steps:\n      - run: echo ${name}\n`;
}

/** An install's definition write, which the daemon commits (CAN-7524). */
function save(id: string, text: string, create: boolean): void {
  const saved = daemonDefinitionStore(mockRoot).saveStoredPipeline(
    {
      id,
      name: 'Installed',
      description: '',
      icon: '',
      content: parsePipelineText(text),
      rawContent: text,
    },
    create ? { id } : undefined,
  );
  if (!saved.success) throw new Error(saved.error);
}

function record(
  id: string,
  text: string,
  digest = DIGEST,
): PipelinePackageInstallRecordV1 {
  return {
    localPipelineId: id,
    originExternalId: REMOTE,
    pipelineContentHash: hashPipelinePackageYaml(text),
    distributionMode: 'package',
    packageDigest: digest,
    installedAt: new Date().toISOString(),
  };
}

function receipt(localIds: string[], text: string): InstallReceipt {
  return {
    family: 'pipelines',
    remoteId: REMOTE,
    localResourceIds: localIds,
    shareScope: 'team',
    ownerContext: {
      kind: 'organization',
      organizationId: '33333333-3333-4333-8333-333333333333',
    },
    hash: hashPipelinePackageYaml(text),
    authorizedAt: new Date().toISOString(),
  };
}

const receipts = (): ReturnType<typeof createResourceInstallReceiptsStore> =>
  createResourceInstallReceiptsStore(ACCOUNT);

async function installRecordFor(
  id: string,
): Promise<PipelinePackageInstallRecordV1 | undefined> {
  return (await listPipelinePackageInstalls(mockRoot)).find(
    (row) => row.localPipelineId === id,
  );
}

async function intentFiles(): Promise<string[]> {
  try {
    return await readdir(`${mockRoot}/intents`);
  } catch {
    return [];
  }
}

// Node can take seconds to start on a loaded Windows runner. The test outlasts
// the ready deadline, so a stuck holder is stopped and reported, not orphaned.
const LOCK_HOLDER_READY_MS = 10_000;
const LOCKED_TEST_MS = 30_000;

/** Keeps `folder` from being removed until the returned release runs. */
async function lockFolder(folder: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    await chmod(folder, 0o500);
    return () =>
      chmod(folder, 0o700).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
  }
  // Windows ignores a folder's mode, but refuses to remove a process's
  // working folder while it runs. The child opens that folder during its own
  // start, after `spawn` fires, so wait for it to report in from inside.
  const holder = spawn(
    process.execPath,
    ['-e', "process.stdout.write('ready\\n'); setInterval(() => {}, 1e9);"],
    { cwd: folder, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const stop = async (): Promise<void> => {
    // A holder that never started, or already exited, has no exit to wait for.
    if (
      holder.pid === undefined ||
      holder.exitCode !== null ||
      holder.signalCode !== null
    )
      return;
    // Listen first: a failed kill emits 'error', which rejects this wait
    // instead of leaving a live holder behind.
    const exited = once(holder, 'exit');
    holder.kill();
    await exited;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const settle = (error?: Error): void => {
        clearTimeout(deadline);
        if (error === undefined) resolve();
        else reject(error);
      };
      const deadline = setTimeout(
        () =>
          settle(
            new Error(
              `The folder lock holder was not ready within ${LOCK_HOLDER_READY_MS} ms`,
            ),
          ),
        LOCK_HOLDER_READY_MS,
      );
      let output = '';
      holder.stdout.setEncoding('utf8');
      holder.stdout.on('data', (chunk: string) => {
        output += chunk;
        if (output.includes('ready\n')) settle();
      });
      holder.once('error', settle);
      holder.once('exit', (code, signal) =>
        settle(
          new Error(
            `The folder lock holder exited before it was ready (code ${code}, signal ${signal})`,
          ),
        ),
      );
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return async () => {
    if (holder.exitCode !== null || holder.signalCode !== null) {
      throw new Error(
        `The folder lock holder exited before release (code ${holder.exitCode}, signal ${holder.signalCode})`,
      );
    }
    await stop();
  };
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/**
 * One install as an ordered list of steps, each note before its write, so a
 * test can stop after any of them as an exit would.
 */
function installSteps(
  intent: PipelineInstallIntent,
  id: string,
  text: string,
  change: 'created' | 'replaced',
): Array<() => Promise<void>> {
  const next = receipt([id], text);
  return [
    () =>
      intent.noteDefinition({
        definitionId: id,
        change,
        contentHash: hashPipelinePackageYaml(text),
      }),
    () => Promise.resolve(save(id, text, change === 'created')),
    async () => {
      await intent.noteReceipt(id, {
        accountId: ACCOUNT,
        receipt: next,
        previous: await receipts().find('pipelines', REMOTE),
      });
    },
    () => receipts().record(next),
    () => intent.noteInstallRecord(id, record(id, text)),
    () =>
      upsertPipelinePackageInstall(
        `${mockRoot}/pipeline-package-installs.json`,
        record(id, text),
      ),
  ];
}

// The daemon owns the definitions (CAN-7524): a rollback's restores and
// removals go out on main's route, here to a daemon in this process over
// each case's data root.
const processEnvironment = { ...process.env };
beforeAll(() => {
  registerDaemonStoreDefinitionRoute();
});

describe('pipeline install crash qualification (CAN-5633)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockRoot = await mkdtemp(join(tmpdir(), 'pipeline-install-intents-'));
    process.env.CANOPY_DATA_DIR = mockRoot;
    resetResolvedCanopyDataDirCache();
    jest
      .spyOn(pipelinePaths, 'getUserPipelinesDir')
      .mockReturnValue(join(mockRoot, 'pipelines'));
    jest
      .spyOn(pipelinePaths, 'getUserPipelineIndexPath')
      .mockReturnValue(join(mockRoot, 'pipelines', 'index.json'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    process.env = { ...processEnvironment };
    resetResolvedCanopyDataDirCache();
    await rm(mockRoot, { recursive: true, force: true });
  });

  it('retains an unlisted file and its matching intent while the index is damaged', async () => {
    const id = 'damaged-unlisted';
    const text = '{not yaml';
    const intent = await beginPipelineInstallIntent('shared');
    await intent.noteDefinition({
      definitionId: id,
      change: 'created',
      contentHash: hashPipelinePackageYaml(text),
    });
    const dir = pipelinePaths.getUserPipelinesDir();
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${id}.yaml`);
    await writeFile(file, text);
    await writeFile(pipelinePaths.getUserPipelineIndexPath(), '{broken');
    const remove = jest.spyOn(
      pipelineStore,
      'removeUnlistedStoredPipelineDocument',
    );
    await recoverInterruptedPipelineInstalls();
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(await intentFiles()).toHaveLength(1);
    expect(remove).not.toHaveBeenCalled();
    expect(
      await readFile(pipelinePaths.getUserPipelineIndexPath(), 'utf8'),
    ).toBe('{broken');
  });

  const recoveryChanges: readonly ('created' | 'replaced')[] = [
    'created',
    'replaced',
  ];
  it.each(recoveryChanges)(
    'recovers a %s install through the rebuilt damaged index view',
    async (change) => {
      const id = `damaged-index-${change}`;
      const before = yaml('Before');
      if (change === 'replaced') save(id, before, true);
      const text = yaml('Installed');
      const intent = await beginPipelineInstallIntent('shared');
      for (const step of installSteps(intent, id, text, change)) await step();
      await writeFile(pipelinePaths.getUserPipelineIndexPath(), '{broken');
      await recoverInterruptedPipelineInstalls();
      expect(await intentFiles()).toEqual([]);
      if (change === 'created')
        expect(getStoredPipelineText(id).success).toBe(false);
      else expect(getStoredPipelineText(id).data).toBe(before);
    },
  );

  it.each([1, 2, 3, 4, 5, 6])(
    'rolls back a new install that exited after step %i at the next start',
    async (completed) => {
      const id = 'created-1';
      const text = yaml('Created');
      const intent = await beginPipelineInstallIntent('shared');
      for (const step of installSteps(intent, id, text, 'created').slice(
        0,
        completed,
      ))
        await step();

      await recoverInterruptedPipelineInstalls();

      expect(getStoredPipelineText(id).success).toBe(false);
      expect(await installRecordFor(id)).toBeUndefined();
      expect(
        (await receipts().find('pipelines', REMOTE))?.localResourceIds ?? [],
      ).not.toContain(id);
      expect(await intentFiles()).toEqual([]);
      if (completed >= 2) {
        expect(deleteUserPipelineLocalMetadata).toHaveBeenCalledWith(id);
        expect(recordSharedItemLocalUninstall).toHaveBeenCalledWith({
          kind: 'pipeline',
          localId: id,
        });
      }
    },
  );

  it.each([1, 2, 3, 4, 5, 6])(
    'restores a replaced definition, its record and its receipt after an exit at step %i',
    async (completed) => {
      const id = 'replaced-1';
      const before = yaml('Before');
      const after = yaml('After');
      save(id, before, true);
      await upsertPipelinePackageInstall(
        `${mockRoot}/pipeline-package-installs.json`,
        record(id, before, OLD_DIGEST),
      );
      await receipts().record(receipt([id], before));
      const intent = await beginPipelineInstallIntent('shared');
      for (const step of installSteps(intent, id, after, 'replaced').slice(
        0,
        completed,
      ))
        await step();

      await recoverInterruptedPipelineInstalls();

      expect(getStoredPipelineText(id).data).toBe(before);
      expect(await installRecordFor(id)).toEqual(
        expect.objectContaining({
          pipelineContentHash: hashPipelinePackageYaml(before),
          packageDigest: OLD_DIGEST,
        }),
      );
      expect(
        (await receipts().find('pipelines', REMOTE))?.localResourceIds,
      ).toEqual([id]);
      expect(deleteUserPipelineLocalMetadata).not.toHaveBeenCalled();
      expect(await intentFiles()).toEqual([]);
    },
  );

  async function seedReplaced(id: string, before: string): Promise<void> {
    save(id, before, true);
    await upsertPipelinePackageInstall(
      `${mockRoot}/pipeline-package-installs.json`,
      record(id, before, OLD_DIGEST),
    );
    await receipts().record(receipt([id], before));
  }

  it('restores the receipt of a rolled-back replacement, so the organization content check still knows the restored copy', async () => {
    const id = 'replaced-org';
    const before = yaml('Before');
    await seedReplaced(id, before);
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(intent, id, yaml('After'), 'replaced'))
      await step();

    await intent.rollBack();

    expect(getStoredPipelineText(id).data).toBe(before);
    expect((await receipts().find('pipelines', REMOTE))?.hash).toBe(
      hashPipelinePackageYaml(before),
    );
    // What assertNewPipelineShareContent reads to refuse sharing this
    // organization's workflow into another context (CAN-5678).
    expect(
      await receipts().listOrganizationContentOwners(
        'pipelines',
        hashPipelinePackageYaml(before),
      ),
    ).toEqual(['33333333-3333-4333-8333-333333333333']);
  });

  it('compares share cleanup against the row recorded in the intent', async () => {
    const id = 'share-cleanup';
    await seedReplaced(id, yaml('Before'));
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(
      intent,
      id,
      yaml('After'),
      'replaced',
    ).slice(0, 4))
      await step();
    const newer = record(id, yaml('Concurrent'));
    const lookup = installStore.findCapabilityPackageInstallByOwner;
    const race = jest
      .spyOn(installStore, 'findCapabilityPackageInstallByOwner')
      .mockImplementationOnce(async (...args) => {
        const observed = await lookup(...args);
        await upsertPipelinePackageInstall(
          `${mockRoot}/pipeline-package-installs.json`,
          newer,
        );
        return observed;
      });
    try {
      await expect(intent.removeInstallRecord(id)).rejects.toThrow('changed');
      expect(await installRecordFor(id)).toEqual(newer);
      expect(await intentFiles()).toHaveLength(1);
    } finally {
      race.mockRestore();
    }
  });

  it('keeps a concurrent pin and leaves the journal pending on a refused restore', async () => {
    const id = 'concurrent-pin';
    await seedReplaced(id, yaml('Before'));
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(intent, id, yaml('After'), 'replaced'))
      await step();
    const newer = record(id, yaml('Concurrent'));
    const lookup = installStore.findCapabilityPackageInstallByOwner;
    const race = jest
      .spyOn(installStore, 'findCapabilityPackageInstallByOwner')
      .mockImplementationOnce(async (...args) => {
        const observed = await lookup(...args);
        await upsertPipelinePackageInstall(
          `${mockRoot}/pipeline-package-installs.json`,
          newer,
        );
        return observed;
      });
    try {
      await expect(intent.rollBack()).rejects.toThrow();
      expect(await installRecordFor(id)).toEqual(newer);
      expect(await intentFiles()).toHaveLength(1);
    } finally {
      race.mockRestore();
    }
  });

  it('keeps a receipt a later install recorded after the rolled-back replacement', async () => {
    const id = 'replaced-later';
    await seedReplaced(id, yaml('Before'));
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(
      intent,
      id,
      yaml('After'),
      'replaced',
    ).slice(0, 4))
      await step();
    const later = yaml('Later');
    await receipts().record(receipt([id], later));

    await intent.rollBack();

    expect((await receipts().find('pipelines', REMOTE))?.hash).toBe(
      hashPipelinePackageYaml(later),
    );
  });

  describe('a retried rollback recognizes its own restore', () => {
    /** A replacement that noted the revision it wrote, as installs do. */
    async function installReplacement(
      id: string,
      before: string,
      after: string,
    ): Promise<PipelineInstallIntent> {
      await seedReplaced(id, before);
      const intent = await beginPipelineInstallIntent('shared');
      const [note, write, ...rest] = installSteps(
        intent,
        id,
        after,
        'replaced',
      );
      await note();
      await write();
      const revision = getStoredPipeline(id).data?.info.revision;
      if (revision === undefined) throw new Error('No written revision');
      await intent.noteDefinitionWritten(id, revision);
      for (const step of rest) await step();
      return intent;
    }

    /** Loses the record of the restored revision, as an exit right after the restore would. */
    function loseRestoreNote(): { restore: () => void; lost: () => boolean } {
      const write = durableStoreWrite.writeStoreFileDurably;
      let lost = false;
      const spy = jest
        .spyOn(durableStoreWrite, 'writeStoreFileDurably')
        .mockImplementation(async (file, data, options) => {
          if (
            !lost &&
            typeof data === 'string' &&
            data.includes('"restoredRevision"')
          ) {
            lost = true;
            throw new Error('Exited before the restore was noted');
          }
          return write(file, data, options);
        });
      return { restore: () => spy.mockRestore(), lost: () => lost };
    }

    async function expectRestored(id: string, before: string): Promise<void> {
      expect(getStoredPipelineText(id).data).toBe(before);
      expect(await installRecordFor(id)).toEqual(
        expect.objectContaining({
          pipelineContentHash: hashPipelinePackageYaml(before),
          packageDigest: OLD_DIGEST,
        }),
      );
      expect((await receipts().find('pipelines', REMOTE))?.hash).toBe(
        hashPipelinePackageYaml(before),
      );
      expect(await intentFiles()).toEqual([]);
    }

    it('finishes the record and receipt when the live rollback lost the note of its restore', async () => {
      const id = 'restore-note-live';
      const before = yaml('Before');
      const intent = await installReplacement(id, before, yaml('After'));
      const fault = loseRestoreNote();

      await expect(intent.rollBack()).rejects.toThrow();
      fault.restore();
      expect(fault.lost()).toBe(true);
      expect(getStoredPipelineText(id).data).toBe(before);
      expect(await intentFiles()).toHaveLength(1);

      await recoverInterruptedPipelineInstalls();

      await expectRestored(id, before);
    });

    it('finishes the record and receipt when a startup recovery lost the note of its restore', async () => {
      const id = 'restore-note-recovery';
      const before = yaml('Before');
      await installReplacement(id, before, yaml('After'));
      const fault = loseRestoreNote();

      await recoverInterruptedPipelineInstalls();
      fault.restore();
      expect(fault.lost()).toBe(true);
      expect(getStoredPipelineText(id).data).toBe(before);
      expect(await intentFiles()).toHaveLength(1);

      await recoverInterruptedPipelineInstalls();

      await expectRestored(id, before);
    });

    it('keeps a replacement edited after the install wrote it, with its record and receipt', async () => {
      const id = 'replacement-edited';
      const after = yaml('After');
      await installReplacement(id, yaml('Before'), after);
      save(id, yaml('Edited'), false);

      await recoverInterruptedPipelineInstalls();

      expect(getStoredPipelineText(id).data).toBe(yaml('Edited'));
      expect((await installRecordFor(id))?.pipelineContentHash).toBe(
        hashPipelinePackageYaml(after),
      );
      expect((await receipts().find('pipelines', REMOTE))?.hash).toBe(
        hashPipelinePackageYaml(after),
      );
      expect(await intentFiles()).toEqual([]);
    });
  });

  it('keeps a definition changed after the install wrote it, with its record and receipt', async () => {
    const id = 'edited-1';
    const text = yaml('Installed');
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(intent, id, text, 'created')) await step();
    save(id, yaml('Edited'), false);

    await recoverInterruptedPipelineInstalls();

    expect(getStoredPipelineText(id).data).toBe(yaml('Edited'));
    expect(await installRecordFor(id)).toBeDefined();
    expect(
      (await receipts().find('pipelines', REMOTE))?.localResourceIds,
    ).toEqual([id]);
    expect(await intentFiles()).toEqual([]);
  });

  it('keeps a definition it cannot read, with its record, receipt and intent', async () => {
    const id = 'unreadable-1';
    const text = yaml('Unreadable');
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(intent, id, text, 'created')) await step();
    jest
      .spyOn(pipelineReadStore, 'inspectStoredPipelineDocument')
      .mockReturnValue({ kind: 'unreadable', message: 'EACCES' });

    await recoverInterruptedPipelineInstalls();

    jest.mocked(pipelineReadStore.inspectStoredPipelineDocument).mockRestore();
    expect(getStoredPipelineText(id).data).toBe(text);
    expect(await installRecordFor(id)).toBeDefined();
    expect(
      (await receipts().find('pipelines', REMOTE))?.localResourceIds,
    ).toEqual([id]);
    expect(await intentFiles()).toHaveLength(1);
  });

  it('removes the document of a save an exit interrupted before the store listed it', async () => {
    const id = 'unlisted-1';
    const text = yaml('Unlisted');
    const intent = await beginPipelineInstallIntent('shared');
    await intent.noteDefinition({
      definitionId: id,
      change: 'created',
      contentHash: hashPipelinePackageYaml(text),
    });
    await mkdir(join(mockRoot, 'pipelines'), { recursive: true });
    await writeFile(join(mockRoot, 'pipelines', `${id}.yaml`), text);

    await recoverInterruptedPipelineInstalls();

    expect(await readdir(join(mockRoot, 'pipelines'))).not.toContain(
      `${id}.yaml`,
    );
    expect(await intentFiles()).toEqual([]);
  });

  it('keeps a definition saved while the rollback looks up its record', async () => {
    const id = 'saved-during-1';
    const text = yaml('Installed');
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(intent, id, text, 'created').slice(0, 2))
      await step();
    const lookup = installStore.findCapabilityPackageInstallByOwner;
    jest
      .spyOn(installStore, 'findCapabilityPackageInstallByOwner')
      .mockImplementationOnce(async (...args) => {
        save(id, yaml('Edited meanwhile'), false);
        return lookup(...args);
      });

    await recoverInterruptedPipelineInstalls();

    expect(getStoredPipelineText(id).data).toBe(yaml('Edited meanwhile'));
  });

  it('finishes removing a copy whose document an interrupted rollback already deleted', async () => {
    const id = 'half-deleted-1';
    const text = yaml('Half deleted');
    const intent = await beginPipelineInstallIntent('shared');
    for (const step of installSteps(intent, id, text, 'created').slice(0, 2))
      await step();
    await rm(join(mockRoot, 'pipelines', `${id}.yaml`));

    await recoverInterruptedPipelineInstalls();

    expect(
      (listStoredPipelines().data ?? []).some((entry) => entry.id === id),
    ).toBe(false);
    expect(deleteUserPipelineLocalMetadata).toHaveBeenCalledWith(id);
    expect(await intentFiles()).toEqual([]);
  });

  it.each(['legacy', 'durable'])(
    'removes %s asset temporaries left by an exit before rename',
    async (format) => {
      const id = 'asset-temporary';
      const text = yaml('Existing');
      save(id, text, true);
      const intent = await beginPipelineInstallIntent('automation');
      await intent.noteDefinition({
        definitionId: id,
        change: 'linked',
        contentHash: hashPipelinePackageYaml(text),
      });
      await intent.noteAssetFiles(id, {
        files: [
          { path: 'script/run.sh', sha256: 'a'.repeat(64), executable: true },
        ],
        directories: ['.', 'script'],
        createdDirectories: ['.', 'script'],
        manifest: { version: 1, assets: {} },
        manifestText: '{"version":1,"assets":{}}\n',
        stagingName: `.install-${randomUUID()}`,
      });
      const data = join(mockRoot, 'pipeline-data', id);
      const script = join(data, 'assets', 'script');
      await mkdir(script, { recursive: true });
      const temporary = (name: string): string =>
        format === 'durable'
          ? `.${name}.${process.pid}.${randomUUID()}.tmp`
          : `${name}.${randomUUID()}.tmp`;
      await writeFile(join(script, temporary('run.sh')), 'partial script');
      await writeFile(join(data, temporary('assets.json')), 'partial manifest');

      await recoverInterruptedPipelineInstalls();

      expect(await readdir(data)).toEqual([]);
      expect(getStoredPipelineText(id).data).toBe(text);
      expect(await intentFiles()).toEqual([]);
    },
  );

  const staging = (): string => `.install-${randomUUID()}`;

  /**
   * A linked definition whose install noted `files`, none there before, and
   * `stage`, the staging folder name its install recorded.
   */
  async function noteLinkedInstall(
    id: string,
    files: Array<{ path: string; bytes: string }>,
  ): Promise<{
    text: string;
    data: string;
    intent: PipelineInstallIntent;
    stage: string;
  }> {
    const text = yaml('Existing');
    const stage = staging();
    save(id, text, true);
    const intent = await beginPipelineInstallIntent('automation');
    await intent.noteDefinition({
      definitionId: id,
      change: 'linked',
      contentHash: hashPipelinePackageYaml(text),
    });
    const folders = new Set<string>(['.']);
    for (const file of files) {
      const parts = file.path.split('/').slice(0, -1);
      for (let index = 1; index <= parts.length; index += 1)
        folders.add(parts.slice(0, index).join('/'));
    }
    await intent.noteAssetFiles(id, {
      files: files.map((file) => ({
        path: file.path,
        sha256: createHash('sha256').update(file.bytes).digest('hex'),
        executable: false,
      })),
      directories: [...folders],
      createdDirectories: [...folders],
      manifest: { version: 1, assets: {} },
      manifestText: '{"version":1,"assets":{}}\n',
      stagingName: stage,
    });
    return { text, data: join(mockRoot, 'pipeline-data', id), intent, stage };
  }

  it('removes the staging folders an exit left before any file moved into place (CAN-7058)', async () => {
    const id = 'staged-before-move';
    const {
      text,
      data,
      stage: name,
    } = await noteLinkedInstall(id, [
      { path: 'tools/run.sh', bytes: 'run\n' },
      { path: 'tools/bin/helper.sh', bytes: 'help\n' },
    ]);
    for (const [folder, file] of [
      ['tools', 'run.sh'],
      ['tools/bin', 'helper.sh'],
    ] as const) {
      const stage = join(data, 'assets', folder, name);
      await mkdir(stage, { recursive: true });
      await writeFile(join(stage, file), 'staged\n');
    }

    await recoverInterruptedPipelineInstalls();

    expect(await readdir(data)).toEqual([]);
    expect(getStoredPipelineText(id).data).toBe(text);
    expect(await intentFiles()).toEqual([]);
  });

  it('rolls back the files that moved and removes the staging folders of the rest (CAN-7058)', async () => {
    const id = 'staged-mid-move';
    const { data, stage: name } = await noteLinkedInstall(id, [
      { path: 'tools/run.sh', bytes: 'run\n' },
      { path: 'docs/notes.md', bytes: 'notes\n' },
    ]);
    // run.sh reached its place; notes.md was still staged at the exit.
    await mkdir(join(data, 'assets', 'tools'), { recursive: true });
    await writeFile(join(data, 'assets', 'tools', 'run.sh'), 'run\n');
    const stage = join(data, 'assets', 'docs', name);
    await mkdir(stage, { recursive: true });
    await writeFile(join(stage, 'notes.md'), 'notes\n');

    await recoverInterruptedPipelineInstalls();

    expect(await readdir(data)).toEqual([]);
    expect(await intentFiles()).toEqual([]);
  });

  it('never recreates a link an older record kept, and rolls back the rest (CAN-7058)', async () => {
    const id = 'old-link-record';
    const outside = join(mockRoot, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'target'), 'outside\n');
    const data = join(mockRoot, 'pipeline-data', id);
    await mkdir(join(data, 'assets', 'tools'), { recursive: true });
    await writeFile(join(data, 'assets', 'tools', 'run.sh'), 'old\n');
    await noteLinkedInstall(id, [{ path: 'tools/run.sh', bytes: 'run\n' }]);
    // Rewrite the record as a pre-CAN-7058 one that kept a link.
    const [name] = (await intentFiles()).filter((entry) =>
      entry.endsWith('.json'),
    );
    if (!name) throw new Error('no install record');
    const file = join(mockRoot, 'intents', name);
    const parsed = JSON.parse(await readFile(file, 'utf8')) as {
      definitions: Array<{
        assetFiles: { files: Array<{ previous: unknown }> };
      }>;
    };
    const first = parsed.definitions[0]?.assetFiles.files[0];
    if (!first) throw new Error('no noted file');
    first.previous = { kind: 'symlink', target: join(outside, 'target') };
    await writeFile(file, JSON.stringify(parsed));
    await writeFile(join(data, 'assets', 'tools', 'run.sh'), 'run\n');
    const warn = jest.spyOn(logging, 'logMainProcessWarn');

    await recoverInterruptedPipelineInstalls();

    const placed = await lstat(join(data, 'assets', 'tools', 'run.sh'));
    expect(placed.isSymbolicLink()).toBe(false);
    expect(
      await readFile(join(data, 'assets', 'tools', 'run.sh'), 'utf8'),
    ).toBe('run\n');
    expect(await readFile(join(outside, 'target'), 'utf8')).toBe('outside\n');
    // Handled, not failed: the record completes and claims nothing, so a
    // reinstall of the same workflow can start.
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'link_restore_retired' }),
    );
    expect(await intentFiles()).toEqual([]);
    expect(isPipelineDefinitionClaimed(id)).toBe(false);
    const reinstall = await beginPipelineInstallIntent('automation');
    await reinstall.noteDefinition({
      definitionId: id,
      change: 'linked',
      contentHash: hashPipelinePackageYaml(yaml('Existing')),
    });
    await reinstall.rollBack();
  });

  it('refuses to note a link where an install would write a file (CAN-7058)', async () => {
    const id = 'link-at-destination';
    const text = yaml('Existing');
    save(id, text, true);
    const outside = join(mockRoot, 'outside-file');
    await writeFile(outside, 'outside\n');
    const tools = join(mockRoot, 'pipeline-data', id, 'assets', 'tools');
    await mkdir(tools, { recursive: true });
    await symlink(outside, join(tools, 'run.sh'));
    const intent = await beginPipelineInstallIntent('automation');
    await intent.noteDefinition({
      definitionId: id,
      change: 'linked',
      contentHash: hashPipelinePackageYaml(text),
    });
    await expect(
      intent.noteAssetFiles(id, {
        files: [
          { path: 'tools/run.sh', sha256: 'a'.repeat(64), executable: false },
        ],
        directories: ['.', 'tools'],
        createdDirectories: [],
        manifest: { version: 1, assets: {} },
        manifestText: '{"version":1,"assets":{}}\n',
        stagingName: `.install-${randomUUID()}`,
      }),
    ).rejects.toThrow('is a link, so the update cannot replace it');
    await intent.rollBack();
    expect(await readFile(outside, 'utf8')).toBe('outside\n');
  });

  it.each([
    ['a staging-shaped link', 'link'],
    ['a staging-shaped name that is not a uuid', 'name'],
    ['a staging folder in a folder the record does not cover', 'elsewhere'],
    ['a staging folder behind a linked folder', 'linked-folder'],
  ])('leaves %s alone during recovery (CAN-7058)', async (_label, kind) => {
    const id = `look-alike-${kind}`;
    const outside = join(mockRoot, 'outside');
    const kept = join(outside, staging());
    await mkdir(kept, { recursive: true });
    await writeFile(join(kept, 'keep.txt'), 'keep\n');
    const data = join(mockRoot, 'pipeline-data', id);
    const assets = join(data, 'assets');
    await mkdir(join(assets, 'other'), { recursive: true });
    if (kind === 'linked-folder') {
      await symlink(outside, join(assets, 'tools'), 'dir');
    } else {
      await mkdir(join(assets, 'tools'), { recursive: true });
    }
    const { stage } = await noteLinkedInstall(id, [
      { path: 'tools/run.sh', bytes: 'run\n' },
    ]);
    const survivor =
      kind === 'link'
        ? join(assets, 'tools', stage)
        : kind === 'name'
          ? join(assets, 'tools', '.install-not-a-uuid')
          : kind === 'elsewhere'
            ? join(assets, 'other', stage)
            : null;
    if (kind === 'link') await symlink(outside, survivor ?? '', 'dir');
    else if (survivor) await mkdir(survivor);

    await recoverInterruptedPipelineInstalls();

    expect(await readFile(join(kept, 'keep.txt'), 'utf8')).toBe('keep\n');
    if (survivor) {
      const stats = await lstat(survivor);
      expect(stats.isSymbolicLink()).toBe(kind === 'link');
      if (kind !== 'link') expect(stats.isDirectory()).toBe(true);
    }
  });

  it("removes only its own staging folder, never a staging-shaped folder that isn't this install's (CAN-7058)", async () => {
    const id = 'staged-beside-another';
    const { data, stage } = await noteLinkedInstall(id, [
      { path: 'tools/run.sh', bytes: 'run\n' },
    ]);
    const tools = join(data, 'assets', 'tools');
    await mkdir(join(tools, stage), { recursive: true });
    await writeFile(join(tools, stage, 'run.sh'), 'staged\n');
    // An earlier install's asset folder may carry a staging-shaped name.
    const earlier = join(tools, staging());
    await mkdir(earlier);
    await writeFile(join(earlier, 'keep.txt'), 'keep\n');

    await recoverInterruptedPipelineInstalls();

    await expect(lstat(join(tools, stage))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(join(earlier, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(await intentFiles()).toEqual([]);
  });

  it("sets aside a record whose staging name isn't an install's (CAN-7058)", async () => {
    const { data } = await noteLinkedInstall('staged-unsafe-name', [
      { path: 'tools/run.sh', bytes: 'run\n' },
    ]);
    await mkdir(join(data, 'assets', 'tools', 'keep'), { recursive: true });
    await writeFile(join(data, 'assets', 'tools', 'keep', 'a.txt'), 'keep\n');
    const name = await rewriteRecord((parsed) => {
      const assets = parsed.definitions[0]?.assetFiles;
      if (typeof assets !== 'object' || assets === null)
        throw new Error('no noted files');
      Object.assign(assets, { staging: 'keep' });
    });

    await recoverInterruptedPipelineInstalls();

    expect(
      await readFile(join(data, 'assets', 'tools', 'keep', 'a.txt'), 'utf8'),
    ).toBe('keep\n');
    const left = await intentFiles();
    expect(left).not.toContain(name);
    expect(left.some((entry) => entry.startsWith(`${name}.unreadable-`))).toBe(
      true,
    );
  });

  it('leaves the staging folders of a record that never recorded their name, and rolls back the rest (CAN-7058)', async () => {
    const id = 'staged-unrecorded';
    const { data, stage } = await noteLinkedInstall(id, [
      { path: 'tools/run.sh', bytes: 'run\n' },
    ]);
    const tools = join(data, 'assets', 'tools');
    await mkdir(join(tools, stage), { recursive: true });
    await writeFile(join(tools, stage, 'run.sh'), 'staged\n');
    await writeFile(join(tools, 'run.sh'), 'run\n');
    await rewriteRecord((parsed) => {
      const assets = parsed.definitions[0]?.assetFiles;
      if (typeof assets !== 'object' || assets === null)
        throw new Error('no noted files');
      Reflect.deleteProperty(assets, 'staging');
    });

    await recoverInterruptedPipelineInstalls();

    expect(await readFile(join(tools, stage, 'run.sh'), 'utf8')).toBe(
      'staged\n',
    );
    await expect(lstat(join(tools, 'run.sh'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await intentFiles()).toEqual([]);
  });

  /**
   * Every entry under `root`: each file's text and modification time, each
   * folder's modification time, each link's target.
   */
  async function snapshotTree(root: string): Promise<Record<string, string>> {
    const tree: Record<string, string> = {};
    const walk = async (folder: string, prefix: string): Promise<void> => {
      for (const name of (await readdir(folder)).sort()) {
        const full = join(folder, name);
        const key = `${prefix}${name}`;
        const stats = await lstat(full);
        if (stats.isSymbolicLink()) tree[key] = `link:${await readlink(full)}`;
        else if (stats.isDirectory()) {
          tree[key] = `folder@${stats.mtimeMs}`;
          await walk(full, `${key}/`);
        } else
          tree[key] = `file:${await readFile(full, 'utf8')}@${stats.mtimeMs}`;
      }
    };
    await walk(root, '');
    return tree;
  }

  /** Rewrites the one install record on disk, as an older or forged one. */
  async function rewriteRecord(
    edit: (record: { definitions: Array<Record<string, unknown>> }) => void,
  ): Promise<string> {
    const [name] = (await intentFiles()).filter((entry) =>
      entry.endsWith('.json'),
    );
    if (!name) throw new Error('no install record');
    const file = join(mockRoot, 'intents', name);
    const parsed = JSON.parse(await readFile(file, 'utf8')) as {
      definitions: Array<Record<string, unknown>>;
    };
    edit(parsed);
    await writeFile(file, JSON.stringify(parsed));
    return name;
  }

  /**
   * Asserts every asset_path_link refusal logged so far names the definition
   * and no path.
   */
  function expectPathFreeRefusals(
    warn: jest.SpiedFunction<typeof logging.logMainProcessWarn>,
    definitionId: string,
  ): void {
    const refusals = warn.mock.calls
      .map((call): unknown => call[1])
      .filter(
        (details) =>
          typeof details === 'object' &&
          details !== null &&
          'reason' in details &&
          details.reason === 'asset_path_link',
      );
    expect(refusals.length).toBeGreaterThan(0);
    for (const details of refusals)
      expect(details).toEqual({ reason: 'asset_path_link', definitionId });
  }

  it.each([
    ['a file the install created', 'created'],
    ['a file the install replaced', 'replaced'],
    ['a folder the install created', 'folder'],
    ["the pipeline's data folder", 'data'],
  ])(
    'never writes or removes through a link swapped in for %s (CAN-7058)',
    async (_label, kind) => {
      const id = `swapped-${kind}`;
      const data = join(mockRoot, 'pipeline-data', id);
      const outside = join(mockRoot, 'outside');
      await mkdir(outside, { recursive: true });
      if (kind === 'replaced') {
        await mkdir(join(data, 'assets', 'tools'), { recursive: true });
        await writeFile(join(data, 'assets', 'tools', 'run.sh'), 'old\n');
      }
      await noteLinkedInstall(id, [
        {
          path: kind === 'folder' ? 'tools/sub/run.sh' : 'tools/run.sh',
          bytes: 'run\n',
        },
      ]);
      // After the install wrote, a folder on the path became a link to a
      // folder outside that holds what the install would roll back.
      if (kind === 'data') {
        await mkdir(join(outside, 'assets', 'tools'), { recursive: true });
        await writeFile(join(outside, 'assets', 'tools', 'run.sh'), 'run\n');
        await writeFile(
          join(outside, 'assets.json'),
          '{"version":1,"assets":{}}\n',
        );
        await rm(data, { recursive: true, force: true });
        await mkdir(join(mockRoot, 'pipeline-data'), { recursive: true });
        await symlink(outside, data, 'dir');
      } else {
        if (kind === 'folder') await mkdir(join(outside, 'sub'));
        else await writeFile(join(outside, 'run.sh'), 'run\n');
        await rm(join(data, 'assets', 'tools'), {
          recursive: true,
          force: true,
        });
        await mkdir(join(data, 'assets'), { recursive: true });
        await symlink(outside, join(data, 'assets', 'tools'), 'dir');
      }
      const link = kind === 'data' ? data : join(data, 'assets', 'tools');
      const before = await snapshotTree(outside);
      const warn = jest.spyOn(logging, 'logMainProcessWarn');

      await recoverInterruptedPipelineInstalls();

      // The link and everything behind it are left as they were.
      expect(await snapshotTree(outside)).toEqual(before);
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readlink(link)).toBe(outside);
      expectPathFreeRefusals(warn, id);
      expect(await intentFiles()).toEqual([]);
      expect(isPipelineDefinitionClaimed(id)).toBe(false);

      // Handled never becomes a write path: a reinstall over the same id is
      // refused by the install's own link check.
      const reinstalled = Buffer.from('reinstalled\n');
      const blob = createHash('sha256').update(reinstalled).digest('hex');
      await mkdir(join(mockRoot, 'package', 'blobs'), { recursive: true });
      await writeFile(join(mockRoot, 'package', 'blobs', blob), reinstalled);
      await expect(
        installPipelineAssets({
          localPipelineId: id,
          packagePath: join(mockRoot, 'package'),
          resources: [
            {
              id: 'tools',
              kind: 'file_asset',
              displayName: 'tools',
              sourceLabel: 'Package',
              sourceVisibility: 'local',
              invocationKeys: [],
              dependencyResourceIds: [],
              assetId: 'tools',
              installMode: 'replace',
              trees: [
                {
                  provider: 'codex',
                  runtimeKind: 'pipeline_asset',
                  rootName: 'tools',
                  entries: [
                    {
                      path: 'run.sh',
                      sha256: blob,
                      size: reinstalled.length,
                      mode: 'read',
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ).rejects.toThrow('include a link');
      expect(await snapshotTree(outside)).toEqual(before);
    },
  );

  it('never removes the assets of a created workflow through a linked data folder (CAN-7058)', async () => {
    const id = 'created-swapped';
    const intent = await beginPipelineInstallIntent('automation');
    await intent.noteDefinition({
      definitionId: id,
      change: 'created',
      contentHash: hashPipelinePackageYaml(yaml('Installed')),
      assets: true,
    });
    const outside = join(mockRoot, 'outside');
    await mkdir(join(outside, 'assets', 'tools'), { recursive: true });
    await writeFile(join(outside, 'assets', 'tools', 'run.sh'), 'run\n');
    await writeFile(join(outside, 'assets.json'), '{}\n');
    await mkdir(join(mockRoot, 'pipeline-data'), { recursive: true });
    await symlink(outside, join(mockRoot, 'pipeline-data', id), 'dir');
    const before = await snapshotTree(outside);
    const warn = jest.spyOn(logging, 'logMainProcessWarn');

    await recoverInterruptedPipelineInstalls();

    expect(await snapshotTree(outside)).toEqual(before);
    expect(
      (await lstat(join(mockRoot, 'pipeline-data', id))).isSymbolicLink(),
    ).toBe(true);
    expectPathFreeRefusals(warn, id);
    expect(await intentFiles()).toEqual([]);
  });

  it.each([
    ['../victim', 'renamed-up'],
    ['a/../../victim', 'renamed-through'],
  ])(
    'sets aside a record naming the id %j instead of rolling it back (CAN-7058)',
    async (unsafeId, notedId) => {
      const { stage } = await noteLinkedInstall(notedId, [
        { path: 'tools/run.sh', bytes: 'run\n' },
      ]);
      const victim = join(mockRoot, 'victim');
      await mkdir(join(victim, 'assets', 'tools', stage), {
        recursive: true,
      });
      await writeFile(join(victim, 'assets', 'tools', 'run.sh'), 'run\n');
      const name = await rewriteRecord((parsed) => {
        const [first] = parsed.definitions;
        if (!first) throw new Error('no noted definition');
        first.definitionId = unsafeId;
      });
      const before = await snapshotTree(victim);

      await recoverInterruptedPipelineInstalls();

      expect(await snapshotTree(victim)).toEqual(before);
      const left = await intentFiles();
      expect(left).not.toContain(name);
      expect(
        left.some((entry) => entry.startsWith(`${name}.unreadable-`)),
      ).toBe(true);
      expect(isPipelineDefinitionClaimed(unsafeId)).toBe(false);
    },
  );

  it('still rolls back a record whose id has capitals and underscores, as the store allows (CAN-7058)', async () => {
    const id = 'Mixed_Case-1';
    const intent = await beginPipelineInstallIntent('automation');
    await intent.noteDefinition({
      definitionId: id,
      change: 'linked',
      contentHash: hashPipelinePackageYaml(yaml('Existing')),
    });

    await recoverInterruptedPipelineInstalls();

    expect(await intentFiles()).toEqual([]);
    expect(isPipelineDefinitionClaimed(id)).toBe(false);
  });

  it('removes a link inside a staging folder as a link, leaving what it points to (CAN-7058)', async () => {
    const id = 'staged-link';
    const { data, stage: name } = await noteLinkedInstall(id, [
      { path: 'tools/run.sh', bytes: 'run\n' },
    ]);
    const outside = join(mockRoot, 'outside');
    await mkdir(join(outside, 'folder'), { recursive: true });
    await writeFile(join(outside, 'file'), 'keep\n');
    await writeFile(join(outside, 'folder', 'inner'), 'keep\n');
    const stage = join(data, 'assets', 'tools', name);
    await mkdir(stage, { recursive: true });
    await symlink(join(outside, 'file'), join(stage, 'run.sh'));
    await symlink(join(outside, 'folder'), join(stage, 'folder'), 'dir');
    const before = await snapshotTree(outside);

    await recoverInterruptedPipelineInstalls();

    expect(await snapshotTree(outside)).toEqual(before);
    expect(await readdir(data)).toEqual([]);
    expect(await intentFiles()).toEqual([]);
  });

  it(
    'logs a staging folder it cannot remove and finishes the rest of the rollback (CAN-7058)',
    async () => {
      const id = 'staged-stuck';
      const { data, stage } = await noteLinkedInstall(id, [
        { path: 'tools/run.sh', bytes: 'run\n' },
      ]);
      await mkdir(join(data, 'assets', 'tools'), { recursive: true });
      await writeFile(join(data, 'assets', 'tools', 'run.sh'), 'run\n');
      const locked = join(data, 'assets', 'tools', stage, 'locked');
      await mkdir(locked, { recursive: true });
      await writeFile(join(locked, 'run.sh'), 'staged\n');
      const release = await lockFolder(locked);
      const warn = jest.spyOn(logging, 'logMainProcessWarn');
      try {
        await recoverInterruptedPipelineInstalls();
      } finally {
        await release();
      }

      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ reason: 'staging_cleanup_failed' }),
      );
      await expect(
        lstat(join(data, 'assets', 'tools', 'run.sh')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await intentFiles()).toEqual([]);
      expect(isPipelineDefinitionClaimed(id)).toBe(false);
    },
    LOCKED_TEST_MS,
  );

  it('removes staging folders before the record, so a record an exit leaves is finished by the next start (CAN-7058)', async () => {
    const id = 'staged-then-exit';
    const {
      text,
      data,
      intent,
      stage: name,
    } = await noteLinkedInstall(id, [{ path: 'tools/run.sh', bytes: 'run\n' }]);
    await intent.noteInstallRecord(id, record(id, text));
    const stage = join(data, 'assets', 'tools', name);
    await mkdir(stage, { recursive: true });
    await writeFile(join(stage, 'run.sh'), 'staged\n');
    // The rollback stops after the files and before the record goes, as an
    // exit between the two would.
    jest
      .spyOn(installStore, 'findCapabilityPackageInstallByOwner')
      .mockRejectedValueOnce(new Error('exit'));

    await recoverInterruptedPipelineInstalls();

    expect(await readdir(data)).toEqual([]);
    expect(
      (await intentFiles()).filter((entry) => entry.endsWith('.json')),
    ).toHaveLength(1);
    expect(isPipelineDefinitionClaimed(id)).toBe(true);

    await recoverInterruptedPipelineInstalls();

    expect(await intentFiles()).toEqual([]);
    expect(isPipelineDefinitionClaimed(id)).toBe(false);
  });

  describe('a refused install puts back the files it wrote (CAN-7364)', () => {
    /** The package's `tools` asset holding `files`, with its blobs cached. */
    async function toolsAsset(
      files: Record<string, string>,
    ): Promise<Parameters<typeof installPipelineAssets>[0]['resources']> {
      await mkdir(join(mockRoot, 'package', 'blobs'), { recursive: true });
      const entries = [];
      for (const [path, text] of Object.entries(files)) {
        const bytes = Buffer.from(text);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        await writeFile(join(mockRoot, 'package', 'blobs', sha256), bytes);
        entries.push({
          path,
          sha256,
          size: bytes.length,
          mode: 'read' as const,
        });
      }
      return [
        {
          id: 'tools',
          kind: 'file_asset',
          displayName: 'tools',
          sourceLabel: 'Package',
          sourceVisibility: 'local',
          invocationKeys: [],
          dependencyResourceIds: [],
          assetId: 'tools',
          installMode: 'replace',
          trees: [
            {
              provider: 'codex',
              runtimeKind: 'pipeline_asset',
              rootName: 'tools',
              entries,
            },
          ],
        },
      ];
    }

    const tools = (id: string, file: string): string =>
      join(mockRoot, 'pipeline-data', id, 'assets', 'tools', file);
    const manifest = (id: string): string =>
      join(mockRoot, 'pipeline-data', id, 'assets.json');
    const contents = async (file: string): Promise<string | null> =>
      readFile(file, 'utf8').catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });

    /**
     * An update that wrote its files and saved its document, after which
     * another writer saved the document again and the person changed `b.txt`.
     */
    async function rewriteThenConcurrentWrite(id: string): Promise<{
      intent: PipelineInstallIntent;
      installedManifest: string | null;
    }> {
      save(id, yaml('Before'), true);
      await installPipelineAssets({
        localPipelineId: id,
        packagePath: join(mockRoot, 'package'),
        resources: await toolsAsset({
          'a.txt': 'before a\n',
          'b.txt': 'before b\n',
        }),
      });
      const installedManifest = await contents(manifest(id));
      const intent = await beginPipelineInstallIntent('automation');
      await intent.noteDefinition({
        definitionId: id,
        change: 'replaced',
        contentHash: hashPipelinePackageYaml(yaml('Installed')),
      });
      await installPipelineAssets({
        localPipelineId: id,
        packagePath: join(mockRoot, 'package'),
        resources: await toolsAsset({ 'a.txt': 'new a\n', 'b.txt': 'new b\n' }),
        beforeWrite: (plan) => intent.noteAssetFiles(id, plan),
      });
      save(id, yaml('Installed'), false);
      save(id, yaml('Writer'), false);
      await writeFile(tools(id, 'b.txt'), 'person b\n');
      return { intent, installedManifest };
    }

    it("restores the files an update wrote when another writer changed its document, and keeps the person's own changes", async () => {
      const id = 'edited-rewrite';
      const { intent, installedManifest } =
        await rewriteThenConcurrentWrite(id);

      await intent.rollBack();

      expect({
        document: getStoredPipelineText(id).data,
        a: await contents(tools(id, 'a.txt')),
        b: await contents(tools(id, 'b.txt')),
        manifest: await contents(manifest(id)),
        claimed: isPipelineDefinitionClaimed(id),
        refusal: await pipelineDefinitionRecoveryRefusal(id),
        intents: await intentFiles(),
      }).toEqual({
        document: yaml('Writer'),
        a: 'before a\n',
        b: 'person b\n',
        manifest: installedManifest,
        claimed: false,
        refusal: null,
        intents: [],
      });
    });

    it("removes the files a new workflow's install wrote when another writer changed its document, and keeps a file the person added", async () => {
      const id = 'edited-create';
      const intent = await beginPipelineInstallIntent('automation');
      await intent.noteDefinition({
        definitionId: id,
        change: 'created',
        contentHash: hashPipelinePackageYaml(yaml('Installed')),
        assets: true,
      });
      await installPipelineAssets({
        localPipelineId: id,
        packagePath: join(mockRoot, 'package'),
        resources: await toolsAsset({ 'a.txt': 'new a\n' }),
        beforeWrite: (plan) => intent.noteAssetFiles(id, plan),
      });
      save(id, yaml('Installed'), true);
      save(id, yaml('Writer'), false);
      await writeFile(tools(id, 'mine.txt'), 'person file\n');

      await intent.rollBack();

      expect({
        document: getStoredPipelineText(id).data,
        a: await contents(tools(id, 'a.txt')),
        mine: await contents(tools(id, 'mine.txt')),
        manifest: await contents(manifest(id)),
        claimed: isPipelineDefinitionClaimed(id),
        refusal: await pipelineDefinitionRecoveryRefusal(id),
        intents: await intentFiles(),
      }).toEqual({
        document: yaml('Writer'),
        a: null,
        mine: 'person file\n',
        manifest: null,
        claimed: false,
        refusal: null,
        intents: [],
      });
    });

    it('leaves the workflow unconfirmed, never removed, when a file it must restore has lost its kept copy', async () => {
      const id = 'edited-unconfirmed';
      const { intent } = await rewriteThenConcurrentWrite(id);
      for (const entry of await readdir(join(mockRoot, 'intents'), {
        withFileTypes: true,
      }))
        if (entry.isDirectory())
          await rm(join(mockRoot, 'intents', entry.name), {
            recursive: true,
            force: true,
          });

      const rolledBack = await intent.rollBack().then(
        () => 'resolved',
        () => 'rejected',
      );

      expect({
        rolledBack,
        document: getStoredPipelineText(id).data,
        a: await contents(tools(id, 'a.txt')),
        claimed: isPipelineDefinitionClaimed(id),
        refusal: (await pipelineDefinitionRecoveryRefusal(id))?.errorCode,
        records: (await intentFiles()).filter((entry) =>
          entry.endsWith('.json'),
        ).length,
      }).toEqual({
        rolledBack: 'rejected',
        document: yaml('Writer'),
        a: 'new a\n',
        claimed: true,
        refusal: 'pipeline_definition_unconfirmed',
        records: 1,
      });
    });
  });

  describe("a run start's recovery wait (CAN-9907)", () => {
    /** The waits a run start arms while it waits for its definition. */
    async function armedWaits(id: string): Promise<number[]> {
      const armed = jest.spyOn(global, 'setTimeout');
      try {
        expect(await pipelineDefinitionRecoveryRefusal(id)).toBeNull();
        return armed.mock.calls.map(([, ms]) => ms ?? 0);
      } finally {
        armed.mockRestore();
      }
    }

    afterEach(() => {
      setRunStartRecoveryWaitForTests(undefined);
    });

    it('waits 60 s by default, and a test override only when one is set', async () => {
      expect(RUN_START_RECOVERY_WAIT_MS).toBe(60_000);
      expect(await armedWaits('default-wait')).toContain(60_000);

      setRunStartRecoveryWaitForTests(1_234);
      const overridden = await armedWaits('overridden-wait');
      expect(overridden).toContain(1_234);
      expect(overridden).not.toContain(60_000);

      setRunStartRecoveryWaitForTests(undefined);
      expect(await armedWaits('restored-wait')).toContain(60_000);
    });

    it('ignores and refuses the override outside Jest, so a packaged app keeps 60 s', async () => {
      setRunStartRecoveryWaitForTests(1_234);
      delete process.env.JEST_WORKER_ID;
      try {
        const waits = await armedWaits('outside-jest');
        expect(waits).toContain(60_000);
        expect(waits).not.toContain(1_234);
        expect(() => setRunStartRecoveryWaitForTests(1_000)).toThrow(
          'test-only',
        );
        expect(() => setRunStartRecoveryWaitForTests(undefined)).toThrow(
          'test-only',
        );
      } finally {
        process.env.JEST_WORKER_ID = processEnvironment.JEST_WORKER_ID;
        setRunStartRecoveryWaitForTests(undefined);
      }

      for (const invalid of [0, -1, 1.5, Number.NaN])
        expect(() => setRunStartRecoveryWaitForTests(invalid)).toThrow(
          'Invalid run start recovery wait',
        );
    });

    describe('a golden world holds the cap for its whole life', () => {
      const GOLDEN = GOLDEN_RUN_START_RECOVERY_WAIT_MS;
      const world = (): Promise<{ dispose(): Promise<void> }> =>
        Promise.resolve({ dispose: (): Promise<void> => Promise.resolve() });

      it('keeps the outer world capped when a nested world is disposed', async () => {
        const outer = await withGoldenRunStartRecoveryWait(world);
        const inner = await withGoldenRunStartRecoveryWait(world);
        expect(await armedWaits('nested-both')).toContain(GOLDEN);

        await inner.dispose();
        const outerOnly = await armedWaits('nested-outer');
        expect(outerOnly).toContain(GOLDEN);
        expect(outerOnly).not.toContain(60_000);

        await outer.dispose();
        const none = await armedWaits('nested-none');
        expect(none).toContain(60_000);
        expect(none).not.toContain(GOLDEN);
      });

      it('puts back the override that was there before, even when dispose fails', async () => {
        setRunStartRecoveryWaitForTests(1_234);
        const failing = await withGoldenRunStartRecoveryWait(() =>
          Promise.resolve({
            dispose: (): Promise<void> =>
              Promise.reject(new Error('dispose failed')),
          }),
        );
        expect(await armedWaits('prior-held')).toContain(GOLDEN);

        await expect(failing.dispose()).rejects.toThrow('dispose failed');
        const restored = await armedWaits('prior-restored');
        expect(restored).toContain(1_234);
        expect(restored).not.toContain(GOLDEN);
      });

      it('leaves no cap behind when the world fails to build', async () => {
        await expect(
          withGoldenRunStartRecoveryWait(() =>
            Promise.reject(new Error('setup failed')),
          ),
        ).rejects.toThrow('setup failed');
        const waits = await armedWaits('failed-setup');
        expect(waits).toContain(60_000);
        expect(waits).not.toContain(GOLDEN);
      });

      it("keeps the outer world capped when a nested world's build fails", async () => {
        const outer = await withGoldenRunStartRecoveryWait(world);
        try {
          await expect(
            withGoldenRunStartRecoveryWait(() =>
              Promise.reject(new Error('nested setup failed')),
            ),
          ).rejects.toThrow('nested setup failed');
          expect(await armedWaits('failed-nested')).toContain(GOLDEN);
        } finally {
          await outer.dispose();
        }
        expect(await armedWaits('failed-nested-after')).toContain(60_000);
      });
    });
  });
});

import type * as PipelineExecutionRoute from '../../lib/daemon-pipeline-execution-route';
import type * as PipelineIpcPlatform from '@canopy/core-platform';
import type * as PipelineIpcRuntime from '@canopy/core-runtime';
import type * as PipelineIpcConnection from '../../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonPreferenceSessions } from '../../canopy-runtime/electron-daemon-access';
import type * as PipelineIpcHandlers from '../pipeline-handlers';
import type * as PipelineIpcChannels from '@canopy/desktop-shared/constants/ipc-channels';
import type * as PipelineAdvisorStore from '../pipeline-advisor-store';
import type * as PipelineAdvisorModule from '../pipeline-advisor';
import type * as PipelineAdvisorRoute from '../daemon-pipeline-advisor-route';
import type * as PipelineProtocolCore from '@canopy/protocol/canopy-core';
import type * as PipelineRelayDefinitions from '../../canopy-runtime/renderer-relay/definitions';
import type * as PipelineRelayIpc from '../../ipc/canopy-core-relay';
import type { PipelineAdvisorSnapshot } from '@canopy/execution-engine/types/pipeline';

// Both IPC fixtures need isolated daemon mocks, but can share the real
// protocol schemas already loaded by Jest setup. Rebuilding them in each
// registry exhausts the platform contracts worker's heap.
const protocol = jest.requireActual<typeof PipelineProtocolCore>(
  '@canopy/protocol/canopy-core',
);
jest.doMock('@canopy/protocol/canopy-core', () => protocol);
const protocolCore = jest.requireActual<object>(
  '@canopy/protocol/canopy-core/core',
);
jest.doMock('@canopy/protocol/canopy-core/core', () => protocolCore);

// CAN-9910: all pipeline ownership and visibility retry cases share this golden.
describe('Pipeline execution IPC migration (CAN-9910)', () => {
  // CAN-9910: ownership gate for GET_FOR_WORKTREE in Electron main. The IPC
  // handler must skip the daemon for a foreign project/worktreeId (one that
  // resolveWorktreeScope rejects) and fall through to getPipeline, which
  // returns not_found. A known worktreeId must reach the daemon.
  //
  // Runs the real handler registered by registerExecutionHandlers, with the
  // daemon route and the pipelines-service dynamic imports mocked so the
  // test never touches the filesystem.

  type Handler = (event: unknown, ...args: unknown[]) => unknown;

  const mockHandlers = new Map<string, Handler>();

  const mockGetWorktreePipelineInDaemon = jest.fn();
  const mockGetPipelineExecutionInDaemon = jest.fn();
  const mockListPipelineExecutionSummariesInDaemon = jest.fn();
  const mockReadPipelineReportFileInDaemon = jest.fn();
  const mockReadPipelineStepLogInDaemon = jest.fn();
  const mockSetPipelineExecutionHiddenInDaemon = jest.fn();
  const mockReconcilePendingVisibilityInDaemon = jest.fn();

  const mockListExecutionSummaries = jest.fn();
  const mockLoadExecutionState = jest.fn();
  const mockSetExecutionHidden = jest.fn();

  const mockGetStepLogGeneration = jest.fn();
  const mockReadStepLogFile = jest.fn().mockResolvedValue({ lines: [] });

  const mockResolveWorktreeScope = jest.fn();
  const mockGetPipeline = jest.fn();
  const mockProjectWorktreePipelineGetResult = jest.fn();

  const mockFilterStoredPipelineContexts = jest.fn();

  const mockHasActiveExecution = jest.fn().mockReturnValue(false);

  const mockGetDaemonConnection = jest.fn();
  const mockDaemonIsLatched = jest.fn().mockReturnValue(false);
  const mockDaemonInstruction = jest.fn<
    Promise<unknown>,
    [
      string,
      {
        readonly hidden: boolean;
        readonly _meta: { readonly idempotencyKey: string };
      },
    ]
  >();

  let hostPlatform: typeof PipelineIpcPlatform;
  let CanopyOperationError: typeof PipelineIpcRuntime.CanopyOperationError;
  let markUnreachable: typeof PipelineIpcConnection.markUnreachable;
  let registerExecutionHandlers: typeof PipelineIpcHandlers.registerExecutionHandlers;
  let PIPELINE_CHANNELS: typeof PipelineIpcChannels.PIPELINE_CHANNELS;
  let realPipelineRoute: typeof PipelineExecutionRoute;

  beforeAll(async () => {
    mockRoot = await mkdtemp(join(tmpdir(), 'pipeline-ipc-qualification-'));
    jest.isolateModules(() => {
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (channel: string, handler: Handler): void => {
          mockHandlers.set(channel, handler);
        },
      }));
      jest.doMock('../../lib/daemon-pipeline-execution-route', () => ({
        withPipelineExecutionVisibilityWrite: <T>(
          executionId: string,
          run: () => Promise<T>,
        ): Promise<T> =>
          realPipelineRoute.withPipelineExecutionVisibilityWrite(
            executionId,
            run,
          ),
        getWorktreePipelineInDaemon: (...args: unknown[]): unknown =>
          mockGetWorktreePipelineInDaemon(...args),
        getPipelineExecutionInDaemon: (...args: unknown[]): unknown =>
          mockGetPipelineExecutionInDaemon(...args),
        listPipelineExecutionSummariesInDaemon: (...args: unknown[]): unknown =>
          mockListPipelineExecutionSummariesInDaemon(...args),
        readPipelineReportFileInDaemon: (...args: unknown[]): unknown =>
          mockReadPipelineReportFileInDaemon(...args),
        readPipelineStepLogInDaemon: (...args: unknown[]): unknown =>
          mockReadPipelineStepLogInDaemon(...args),
        setPipelineExecutionHiddenInDaemon: (...args: unknown[]): unknown =>
          mockSetPipelineExecutionHiddenInDaemon(...args),
        reconcilePendingPipelineExecutionVisibilityInDaemon: (
          ...args: unknown[]
        ): unknown => mockReconcilePendingVisibilityInDaemon(...args),
      }));
      jest.doMock('@canopy/execution-engine/node/pipelines/executor', () => ({
        listExecutionSummaries: (...args: unknown[]): unknown =>
          mockListExecutionSummaries(...args),
        loadExecutionState: (...args: unknown[]): unknown =>
          mockLoadExecutionState(...args),
        setExecutionHidden: (...args: unknown[]): unknown =>
          mockSetExecutionHidden(...args),
      }));
      jest.doMock(
        '@canopy/execution-engine/node/pipelines/executor/step-log-positions',
        () => ({
          getStepLogGeneration: (...args: unknown[]): unknown =>
            mockGetStepLogGeneration(...args),
          readStepLogFile: (...args: unknown[]): unknown =>
            mockReadStepLogFile(...args),
        }),
      );
      jest.doMock('../execution-runtime', () => ({
        createElectronExecutionRuntime: (): { executionsDir: string } => ({
          executionsDir: '/mock/executions',
        }),
      }));
      jest.doMock('../../services/pipelines-service', () => ({
        resolveWorktreeScope: (...args: unknown[]): unknown =>
          mockResolveWorktreeScope(...args),
        getPipeline: (...args: unknown[]): unknown => mockGetPipeline(...args),
        projectWorktreePipelineGetResult: (...args: unknown[]): unknown =>
          mockProjectWorktreePipelineGetResult(...args),
        listPipelines: jest.fn().mockResolvedValue([]),
      }));
      jest.doMock('../pipeline-install-context', () => ({
        filterStoredPipelineContexts: (...args: unknown[]): unknown =>
          mockFilterStoredPipelineContexts(...args),
        authorizeProjectPipelineRequest: jest.fn(),
        assertStoredPipelineContext: jest.fn(),
        readStoredPipelineContext: jest.fn(),
        filterProjectPipelineContexts: jest.fn().mockResolvedValue([]),
      }));
      jest.doMock('../pipeline-execution-registry', () => ({
        getActiveExecutionHandle: jest.fn().mockReturnValue(null),
        hasActiveExecution: (...args: unknown[]): unknown =>
          mockHasActiveExecution(...args),
        isExecutionReservedBy: jest.fn().mockReturnValue(false),
        releaseExecutionReservation: jest.fn(),
        reserveExecution: jest.fn(),
        trackExecution: jest.fn(),
        tryReserveExecution: jest.fn(),
        followExecutionHandle: jest.fn(),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        // This fixture owns pipeline sessions only. The compiled preference
        // port still composes, but has no preference daemon to attach to.
        getElectronDaemonPreferenceSessions:
          (): ElectronDaemonPreferenceSessions => ({
            client: () => null,
            ownerClient: (): Promise<never> =>
              Promise.reject(
                new Error('No preference daemon in this fixture.'),
              ),
            isAnotherBuild: () => false,
            attempted: Promise.resolve(),
            onReached: () => (): void => undefined,
          }),
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'local-desktop' }),
        getElectronDaemonConnections: (): {
          get: typeof mockGetDaemonConnection;
        } => ({ get: mockGetDaemonConnection }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: jest.Mock;
          noteFallback: jest.Mock;
        } => ({
          isLatched: (): boolean => mockDaemonIsLatched() === true,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }));
      hostPlatform = jest.requireActual<typeof PipelineIpcPlatform>(
        '@canopy/core-platform',
      );
      ({ CanopyOperationError } = jest.requireActual<typeof PipelineIpcRuntime>(
        '@canopy/core-runtime',
      ));
      ({ markUnreachable } = jest.requireActual<typeof PipelineIpcConnection>(
        '../../canopy-runtime/electron-daemon-connection',
      ));
      ({ registerExecutionHandlers } = jest.requireActual<
        typeof PipelineIpcHandlers
      >('../pipeline-handlers'));
      ({ PIPELINE_CHANNELS } = jest.requireActual<typeof PipelineIpcChannels>(
        '@canopy/desktop-shared/constants/ipc-channels',
      ));
      realPipelineRoute = jest.requireActual<typeof PipelineExecutionRoute>(
        '../../lib/daemon-pipeline-execution-route',
      );
    });
  });

  describe('GET_FOR_WORKTREE ownership gate', () => {
    beforeAll(() => {
      registerExecutionHandlers(() => null);
    });

    beforeEach(() => {
      mockGetWorktreePipelineInDaemon.mockReset();
      mockResolveWorktreeScope.mockReset();
      mockGetPipeline.mockReset();
      mockFilterStoredPipelineContexts.mockReset();
      mockProjectWorktreePipelineGetResult.mockReset();
      mockGetPipeline.mockResolvedValue({ kind: 'not_found' });
      mockFilterStoredPipelineContexts.mockResolvedValue([]);
    });

    it('never calls the daemon for a foreign worktreeId', async () => {
      mockResolveWorktreeScope.mockResolvedValue(false);
      const handler = mockHandlers.get(PIPELINE_CHANNELS.GET_FOR_WORKTREE);
      expect(handler).toBeDefined();
      await handler?.(null, {
        projectId: 'foreign-proj',
        worktreeId: 'unknown-wt',
        pipelineId: 'test-guard',
      });
      expect(mockGetWorktreePipelineInDaemon).not.toHaveBeenCalled();
      expect(mockGetPipeline).toHaveBeenCalledWith(
        expect.objectContaining({ pipelineId: 'test-guard' }),
      );
    });

    it('calls the daemon for a known worktreeId', async () => {
      mockResolveWorktreeScope.mockResolvedValue(true);
      mockGetWorktreePipelineInDaemon.mockResolvedValue({
        served: true,
        found: true,
        data: {
          document:
            'pipeline:\n  name: T\n  on: dispatch\n  jobs:\n    j:\n      steps:\n        - run: echo 1\n',
        },
      });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.GET_FOR_WORKTREE);
      expect(handler).toBeDefined();
      await handler?.(null, {
        projectId: 'my-proj',
        worktreeId: 'my-wt',
        pipelineId: 'test-guard',
      });
      expect(mockGetWorktreePipelineInDaemon).toHaveBeenCalledWith(
        expect.objectContaining({
          pipelineId: 'test-guard',
          projectId: 'my-proj',
          worktreeId: 'my-wt',
        }),
      );
      // filterStoredPipelineContexts returns [] by default, so the daemon result
      // is discarded and the handler falls through to in-process getPipeline.
      expect(mockGetPipeline).toHaveBeenCalledWith(
        expect.objectContaining({ pipelineId: 'test-guard' }),
      );
    });

    it('returns projectWorktreePipelineGetResult when daemon serves the pipeline and context allows it', async () => {
      mockResolveWorktreeScope.mockResolvedValue(true);
      mockGetWorktreePipelineInDaemon.mockResolvedValue({
        served: true,
        found: true,
        data: {
          document:
            'pipeline:\n  name: T\n  on: dispatch\n  jobs:\n    j:\n      steps:\n        - run: echo 1\n',
        },
      });
      mockFilterStoredPipelineContexts.mockResolvedValue([
        { id: 'test-guard' },
      ]);
      const mockResult = { kind: 'found', pipeline: { id: 'test-guard' } };
      mockProjectWorktreePipelineGetResult.mockReturnValue(mockResult);
      const handler = mockHandlers.get(PIPELINE_CHANNELS.GET_FOR_WORKTREE);
      expect(handler).toBeDefined();
      const result = await handler?.(null, {
        projectId: 'my-proj',
        worktreeId: 'my-wt',
        pipelineId: 'test-guard',
      });
      expect(mockProjectWorktreePipelineGetResult).toHaveBeenCalled();
      expect(mockGetPipeline).not.toHaveBeenCalled();
      expect(result).toBe(mockResult);
    });

    it('falls through to getPipeline when daemon throws', async () => {
      mockResolveWorktreeScope.mockResolvedValue(true);
      mockGetWorktreePipelineInDaemon.mockRejectedValue(
        new Error('daemon error'),
      );
      mockGetPipeline.mockResolvedValue({ kind: 'not_found' });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.GET_FOR_WORKTREE);
      expect(handler).toBeDefined();
      await handler?.(null, {
        projectId: 'my-proj',
        worktreeId: 'my-wt',
        pipelineId: 'test-guard',
      });
      expect(mockGetPipeline).toHaveBeenCalledWith(
        expect.objectContaining({ pipelineId: 'test-guard' }),
      );
    });

    it('falls through to getPipeline when daemon reports {served:true, found:false}', async () => {
      mockResolveWorktreeScope.mockResolvedValue(true);
      mockGetWorktreePipelineInDaemon.mockResolvedValue({
        served: true,
        found: false,
      });
      mockGetPipeline.mockResolvedValue({ kind: 'not_found' });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.GET_FOR_WORKTREE);
      expect(handler).toBeDefined();
      await handler?.(null, {
        projectId: 'my-proj',
        worktreeId: 'my-wt',
        pipelineId: 'test-guard',
      });
      expect(mockGetPipeline).toHaveBeenCalledWith(
        expect.objectContaining({ pipelineId: 'test-guard' }),
      );
    });
  });

  describe('LIST_EXECUTIONS daemon fallback', () => {
    beforeEach(() => {
      mockListPipelineExecutionSummariesInDaemon.mockReset();
      mockListExecutionSummaries.mockReset();
    });

    it('returns {success:false} when daemon throws a real error', async () => {
      mockListPipelineExecutionSummariesInDaemon.mockRejectedValue(
        new Error('protocol error'),
      );
      const handler = mockHandlers.get(PIPELINE_CHANNELS.LIST_EXECUTIONS);
      expect(handler).toBeDefined();
      const result = await handler?.(null);
      expect(result).toMatchObject({ success: false });
      expect(mockListExecutionSummaries).not.toHaveBeenCalled();
    });

    it('falls back to in-process when daemon returns {served:false}', async () => {
      mockListPipelineExecutionSummariesInDaemon.mockResolvedValue({
        served: false,
      });
      mockListExecutionSummaries.mockResolvedValue([]);
      const handler = mockHandlers.get(PIPELINE_CHANNELS.LIST_EXECUTIONS);
      expect(handler).toBeDefined();
      const result = await handler?.(null);
      expect(result).toMatchObject({ success: true, data: [] });
      expect(mockListExecutionSummaries).toHaveBeenCalledWith(
        '/mock/executions',
      );
    });

    it('returns daemon data when daemon serves the list', async () => {
      const mockExecution = { id: 'exec-1', status: 'completed' };
      mockListPipelineExecutionSummariesInDaemon.mockResolvedValue({
        served: true,
        data: { executions: [mockExecution] },
      });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.LIST_EXECUTIONS);
      expect(handler).toBeDefined();
      const result = await handler?.(null);
      expect(result).toMatchObject({
        success: true,
        data: [mockExecution],
      });
      expect(mockListExecutionSummaries).not.toHaveBeenCalled();
    });
  });

  describe('GET_EXECUTION daemon fallback', () => {
    beforeEach(() => {
      mockGetPipelineExecutionInDaemon.mockReset();
      mockLoadExecutionState.mockReset();
    });

    it('falls back to in-process when daemon reports execution:null', async () => {
      mockGetPipelineExecutionInDaemon.mockResolvedValue({
        served: true,
        data: { execution: null },
      });
      mockLoadExecutionState.mockResolvedValue(null);
      const handler = mockHandlers.get(PIPELINE_CHANNELS.GET_EXECUTION);
      expect(handler).toBeDefined();
      await handler?.(null, 'exec-null-1');
      expect(mockLoadExecutionState).toHaveBeenCalledWith(
        'exec-null-1',
        '/mock/executions',
      );
    });

    it('returns daemon data when daemon serves the execution', async () => {
      const mockState = { id: 'exec-2', status: 'success' };
      mockGetPipelineExecutionInDaemon.mockResolvedValue({
        served: true,
        data: { execution: mockState },
      });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.GET_EXECUTION);
      expect(handler).toBeDefined();
      const result = await handler?.(null, 'exec-2');
      expect(result).toMatchObject({ success: true, data: mockState });
      expect(mockLoadExecutionState).not.toHaveBeenCalled();
    });
  });

  describe('SET_EXECUTION_HIDDEN daemon fallback', () => {
    beforeEach(() => {
      mockReconcilePendingVisibilityInDaemon.mockReset();
      mockSetPipelineExecutionHiddenInDaemon.mockReset();
      mockSetExecutionHidden.mockReset();
      mockHasActiveExecution.mockReturnValue(false);
    });

    it('skips daemon when hasActiveExecution returns true (reserved run)', async () => {
      mockHasActiveExecution.mockReturnValue(true);
      mockSetExecutionHidden.mockResolvedValue({ id: 'exec-r', hidden: true });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(handler).toBeDefined();
      await handler?.(null, 'exec-r', true);
      expect(mockSetPipelineExecutionHiddenInDaemon).not.toHaveBeenCalled();
      expect(mockSetExecutionHidden).toHaveBeenCalledWith(
        'exec-r',
        true,
        '/mock/executions',
      );
    });

    it('writes nothing locally when the daemon settles a run main does not hold', async () => {
      for (const [reason, error] of [
        ['not_found', 'Execution "exec-1" not found'],
        ['owned_elsewhere', 'Execution "exec-1" is running in another process'],
      ] as const) {
        mockSetPipelineExecutionHiddenInDaemon.mockResolvedValueOnce({
          served: true,
          found: false,
          reason,
        });
        const handler = mockHandlers.get(
          PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN,
        );
        expect(handler).toBeDefined();
        await expect(handler?.(null, 'exec-1', true)).resolves.toEqual({
          success: false,
          error,
        });
      }
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
    });

    it('writes locally only once main holds the run the daemon was fenced from', async () => {
      mockHasActiveExecution
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(true);
      mockSetPipelineExecutionHiddenInDaemon.mockResolvedValue({
        served: true,
        found: false,
        reason: 'owned_elsewhere',
      });
      mockSetExecutionHidden.mockResolvedValue({ id: 'exec-1', hidden: true });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      await expect(handler?.(null, 'exec-1', true)).resolves.toMatchObject({
        success: true,
      });
      expect(mockSetExecutionHidden).toHaveBeenCalledWith(
        'exec-1',
        true,
        '/mock/executions',
      );
    });

    it('returns daemon data when daemon serves setHidden', async () => {
      const mockState = { id: 'exec-2', hidden: true };
      mockSetPipelineExecutionHiddenInDaemon.mockResolvedValue({
        served: true,
        found: true,
        data: { execution: mockState },
      });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(handler).toBeDefined();
      const result = await handler?.(null, 'exec-2', true);
      expect(result).toMatchObject({ success: true, data: mockState });
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
    });
  });

  describe('visibility dispatch uncertainty through IPC', () => {
    beforeEach(() => {
      mockDaemonIsLatched.mockReturnValue(false);
      jest
        .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('linux');
      mockHasActiveExecution.mockReturnValue(false);
      mockSetExecutionHidden.mockReset();
      mockDaemonInstruction.mockReset();
      mockGetDaemonConnection.mockReset().mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: () => true },
          instruction: mockDaemonInstruction,
        },
      });
      const route = realPipelineRoute;
      mockSetPipelineExecutionHiddenInDaemon.mockImplementation(
        route.setPipelineExecutionHiddenInDaemon,
      );
      mockReconcilePendingVisibilityInDaemon.mockImplementation(
        route.reconcilePendingPipelineExecutionVisibilityInDaemon,
      );
    });

    afterEach(() => jest.restoreAllMocks());

    it('refuses a second local effect when a dispatched write loses its reply', async () => {
      mockDaemonInstruction.mockRejectedValue(
        markUnreachable(new Error('reply lost'), 'connection_lost'),
      );
      const result = await mockHandlers.get(
        PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN,
      )?.(null, 'exec-uncertain', true);
      expect(mockDaemonInstruction).toHaveBeenCalledTimes(1);
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false });
    });

    it('preserves the dispatched key in the uncertain failure', async () => {
      mockDaemonInstruction.mockRejectedValue(
        markUnreachable(new Error('reply lost'), 'connection_lost'),
      );
      const route = realPipelineRoute;
      const failure: unknown = await route
        .setPipelineExecutionHiddenInDaemon('exec-key-error', true)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CanopyOperationError);
      if (!(failure instanceof CanopyOperationError))
        throw new Error('Expected typed failure');
      expect(failure.payload).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
        details: {
          idempotencyKey:
            mockDaemonInstruction.mock.calls[0][1]._meta.idempotencyKey,
        },
      });
    });

    it('selects Windows visibility writes when its session grants the capability', async () => {
      jest
        .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('win32');
      mockDaemonInstruction.mockResolvedValue({
        executionId: 'exec-win32',
        hidden: true,
        execution: { id: 'exec-win32', hidden: true },
      });
      const result = await mockHandlers.get(
        PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN,
      )?.(null, 'exec-win32', true);
      expect(result).toMatchObject({
        success: true,
        data: { id: 'exec-win32', hidden: true },
      });
      expect(mockDaemonInstruction).toHaveBeenCalledTimes(1);
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
    });

    it('replays the original request when IPC retries after a lost reply', async () => {
      mockDaemonInstruction
        .mockRejectedValueOnce(
          markUnreachable(new Error('reply lost'), 'connection_lost'),
        )
        .mockResolvedValueOnce({
          executionId: 'exec-ipc-retry',
          hidden: true,
          execution: { id: 'exec-ipc-retry', hidden: true },
        })
        .mockResolvedValueOnce({
          executionId: 'exec-ipc-retry',
          hidden: false,
          execution: { id: 'exec-ipc-retry', hidden: false },
        });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(await handler?.(null, 'exec-ipc-retry', true)).toMatchObject({
        success: false,
      });
      expect(await handler?.(null, 'exec-ipc-retry', true)).toMatchObject({
        success: true,
      });
      expect(await handler?.(null, 'exec-ipc-retry', false)).toMatchObject({
        success: true,
        data: { hidden: false },
      });
      const keys = mockDaemonInstruction.mock.calls.map(
        ([, params]) => params._meta.idempotencyKey,
      );
      expect(keys).toHaveLength(3);
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
    });

    it('reconciles an earlier uncertain change before dispatching its opposite', async () => {
      const pending = new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'request pending',
        retry: { kind: 'never' },
      });
      mockDaemonInstruction
        .mockRejectedValueOnce(
          markUnreachable(new Error('reply lost'), 'connection_lost'),
        )
        .mockRejectedValueOnce(pending)
        .mockResolvedValueOnce({
          executionId: 'exec-opposite',
          hidden: true,
          execution: { id: 'exec-opposite', hidden: true },
        })
        .mockResolvedValueOnce({
          executionId: 'exec-opposite',
          hidden: false,
          execution: { id: 'exec-opposite', hidden: false },
        });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(await handler?.(null, 'exec-opposite', true)).toMatchObject({
        success: false,
      });
      expect(await handler?.(null, 'exec-opposite', false)).toMatchObject({
        success: false,
      });
      expect(
        mockDaemonInstruction.mock.calls.map(([, params]) => params.hidden),
      ).toEqual([true, true]);
      expect(await handler?.(null, 'exec-opposite', false)).toMatchObject({
        success: true,
        data: { hidden: false },
      });
      expect(
        mockDaemonInstruction.mock.calls.map(([, params]) => params.hidden),
      ).toEqual([true, true, true, false]);
      const keys = mockDaemonInstruction.mock.calls.map(
        ([, params]) => params._meta.idempotencyKey,
      );
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).toBe(keys[0]);
      expect(keys[3]).not.toBe(keys[0]);
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
    });

    it('dispatches the current choice after an earlier key replays an owner refusal', async () => {
      mockDaemonInstruction
        .mockRejectedValueOnce(
          markUnreachable(new Error('reply lost'), 'connection_lost'),
        )
        .mockRejectedValueOnce(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.pipeline.executionOwnedElsewhere',
            message: 'owned elsewhere',
            retry: { kind: 'never' },
          }),
        )
        .mockResolvedValueOnce({
          executionId: 'exec-owner-replay',
          hidden: false,
          execution: { id: 'exec-owner-replay', hidden: false },
        });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(await handler?.(null, 'exec-owner-replay', true)).toMatchObject({
        success: false,
      });
      // The earlier key settles as refused when the run was another
      // process's; the run has since settled, so the new choice is sent.
      expect(await handler?.(null, 'exec-owner-replay', false)).toMatchObject({
        success: true,
        data: { id: 'exec-owner-replay', hidden: false },
      });
      const calls = mockDaemonInstruction.mock.calls.map(([, params]) => ({
        hidden: params.hidden,
        key: params._meta.idempotencyKey,
      }));
      expect(calls.map((call) => call.hidden)).toEqual([true, true, false]);
      expect(calls[1].key).toBe(calls[0].key);
      expect(calls[2].key).not.toBe(calls[0].key);
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
    });

    it('settles a replayed owner refusal once before main writes a run it holds', async () => {
      mockDaemonInstruction
        .mockRejectedValueOnce(
          markUnreachable(new Error('reply lost'), 'connection_lost'),
        )
        .mockRejectedValueOnce(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.pipeline.executionOwnedElsewhere',
            message: 'owned elsewhere',
            retry: { kind: 'never' },
          }),
        );
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(await handler?.(null, 'exec-held', true)).toMatchObject({
        success: false,
      });
      mockHasActiveExecution.mockReturnValue(true);
      mockSetExecutionHidden.mockResolvedValue({
        id: 'exec-held',
        hidden: false,
      });
      expect(await handler?.(null, 'exec-held', false)).toMatchObject({
        success: true,
        data: { id: 'exec-held', hidden: false },
      });
      const keys = mockDaemonInstruction.mock.calls.map(
        ([, params]) => params._meta.idempotencyKey,
      );
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      expect(mockSetExecutionHidden).toHaveBeenCalledTimes(1);
    });

    it('keeps an uncertain request from falling back while daemon health is latched', async () => {
      mockDaemonInstruction.mockRejectedValue(
        markUnreachable(new Error('reply lost'), 'connection_lost'),
      );
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(await handler?.(null, 'exec-latched', true)).toMatchObject({
        success: false,
      });
      mockDaemonIsLatched.mockReturnValue(true);
      expect(await handler?.(null, 'exec-latched', false)).toMatchObject({
        success: false,
      });
      expect(mockDaemonInstruction).toHaveBeenCalledTimes(1);
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
    });

    it('settles an uncertain daemon request before a newly reserved execution writes locally', async () => {
      mockDaemonInstruction
        .mockRejectedValueOnce(
          markUnreachable(new Error('reply lost'), 'connection_lost'),
        )
        .mockImplementationOnce((): Promise<unknown> => {
          expect(mockSetExecutionHidden).not.toHaveBeenCalled();
          return Promise.resolve({
            executionId: 'exec-newly-owned',
            hidden: true,
            execution: { id: 'exec-newly-owned', hidden: true },
          });
        });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      expect(await handler?.(null, 'exec-newly-owned', true)).toMatchObject({
        success: false,
      });
      mockHasActiveExecution.mockReturnValue(true);
      mockSetExecutionHidden.mockResolvedValue({
        id: 'exec-newly-owned',
        hidden: false,
      });
      expect(await handler?.(null, 'exec-newly-owned', false)).toMatchObject({
        success: true,
        data: { hidden: false },
      });
      const keys = mockDaemonInstruction.mock.calls.map(
        ([, params]) => params._meta.idempotencyKey,
      );
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      expect(
        mockDaemonInstruction.mock.calls.map(([, params]) => params.hidden),
      ).toEqual([true, true]);
      expect(mockSetExecutionHidden).toHaveBeenCalledTimes(1);
    });

    it('keeps a paused local fallback ahead of a later daemon visibility choice', async () => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let hidden = false;
      mockDaemonIsLatched.mockReturnValue(true);
      mockSetExecutionHidden.mockImplementation(async () => {
        entered.resolve();
        await resume.promise;
        hidden = true;
        return { id: 'exec-fallback-order', hidden };
      });
      mockDaemonInstruction.mockImplementation((_operation, params) => {
        hidden = params.hidden;
        return Promise.resolve({
          executionId: 'exec-fallback-order',
          hidden,
          execution: { id: 'exec-fallback-order', hidden },
        });
      });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      const earlier = Promise.resolve(
        handler?.(null, 'exec-fallback-order', true),
      );
      await entered.promise;
      mockDaemonIsLatched.mockReturnValue(false);
      const later = Promise.resolve(
        handler?.(null, 'exec-fallback-order', false),
      );
      try {
        // Let the recovered daemon's asynchronous admission run while the
        // earlier local writer is paused before its state installation.
        await new Promise<void>((resolve) => setImmediate(resolve));
        resume.resolve();
        await expect(earlier).resolves.toMatchObject({ success: true });
        await expect(later).resolves.toMatchObject({ success: true });
        expect(hidden).toBe(false);
        expect(mockSetExecutionHidden).toHaveBeenCalledTimes(1);
        expect(mockDaemonInstruction).toHaveBeenCalledTimes(1);
      } finally {
        resume.resolve();
        await Promise.allSettled([earlier, later]);
      }
    });

    it('allows the existing local path when connection setup fails before dispatch', async () => {
      mockGetDaemonConnection.mockRejectedValue(
        markUnreachable(new Error('not connected'), 'host_unavailable'),
      );
      mockSetExecutionHidden.mockResolvedValue({
        id: 'exec-local',
        hidden: true,
      });
      const result = await mockHandlers.get(
        PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN,
      )?.(null, 'exec-local', true);
      expect(result).toMatchObject({
        success: true,
        data: { id: 'exec-local', hidden: true },
      });
      expect(mockDaemonInstruction).not.toHaveBeenCalled();
      expect(mockSetExecutionHidden).toHaveBeenCalledTimes(1);
    });

    it('allows local fallback after a definitive capability refusal', async () => {
      mockDaemonInstruction.mockRejectedValue(
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'not served',
          retry: { kind: 'never' },
        }),
      );
      mockSetExecutionHidden.mockResolvedValue({
        id: 'exec-local',
        hidden: false,
      });
      const result = await mockHandlers.get(
        PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN,
      )?.(null, 'exec-local', false);
      expect(result).toMatchObject({
        success: true,
        data: { id: 'exec-local', hidden: false },
      });
      expect(mockSetExecutionHidden).toHaveBeenCalledTimes(1);
    });

    it('settles an owner-fenced daemon refusal and hands the write to the run main now holds', async () => {
      const ownerRefusal = new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.pipeline.executionOwnedElsewhere',
        message: 'owned elsewhere',
        retry: { kind: 'never' },
      });
      mockDaemonInstruction.mockRejectedValue(ownerRefusal);
      const handler = mockHandlers.get(PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN);
      // Not main's run: the refusal is definitive and nothing is written.
      await expect(handler?.(null, 'exec-owned', true)).resolves.toEqual({
        success: false,
        error: 'Execution "exec-owned" is running in another process',
      });
      expect(mockSetExecutionHidden).not.toHaveBeenCalled();
      // The key settled, so a later choice dispatches fresh instead of
      // reconciling a stuck request; main writes once it holds the run.
      mockHasActiveExecution
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(true);
      mockSetExecutionHidden.mockResolvedValue({
        id: 'exec-owned',
        hidden: false,
      });
      await expect(handler?.(null, 'exec-owned', false)).resolves.toMatchObject(
        { success: true, data: { id: 'exec-owned', hidden: false } },
      );
      expect(
        mockDaemonInstruction.mock.calls.map(([operation]) => operation),
      ).toEqual([
        'core.pipeline.execution.setHidden',
        'core.pipeline.execution.setHidden',
      ]);
      const keys = mockDaemonInstruction.mock.calls.map(
        ([, params]) => params._meta.idempotencyKey,
      );
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);
      expect(mockSetExecutionHidden).toHaveBeenCalledTimes(1);
    });
  });

  describe('READ_REPORT_FILE daemon error codes', () => {
    beforeEach(() => {
      mockReadPipelineReportFileInDaemon.mockReset();
      mockLoadExecutionState.mockReset();
    });

    it('falls back to in-process on executionNotFound', async () => {
      mockReadPipelineReportFileInDaemon.mockResolvedValue({
        served: true,
        error: 'execution not found',
        code: 'core.pipeline.executionNotFound',
      });
      mockLoadExecutionState.mockResolvedValue(null);
      const handler = mockHandlers.get(PIPELINE_CHANNELS.READ_REPORT_FILE);
      expect(handler).toBeDefined();
      await handler?.(null, 'exec-1', 'text');
      expect(mockLoadExecutionState).toHaveBeenCalled();
    });

    it('returns error directly for non-executionNotFound codes', async () => {
      mockReadPipelineReportFileInDaemon.mockResolvedValue({
        served: true,
        error: 'report not found',
        code: 'core.pipeline.execution.reportNotFound',
      });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.READ_REPORT_FILE);
      expect(handler).toBeDefined();
      const result = await handler?.(null, 'exec-1', 'text');
      expect(result).toMatchObject({
        success: false,
        error: 'report not found',
      });
      expect(mockLoadExecutionState).not.toHaveBeenCalled();
    });
  });

  describe('READ_STEP_LOG generation gate', () => {
    beforeEach(() => {
      mockGetStepLogGeneration.mockReset();
      mockReadPipelineStepLogInDaemon.mockReset();
      mockReadStepLogFile.mockClear();
    });

    it('returns daemon data when no active positioned writer', async () => {
      mockGetStepLogGeneration.mockReturnValue(undefined);
      mockReadPipelineStepLogInDaemon.mockResolvedValue({
        served: true,
        data: { lines: ['step output'], generation: 1 },
      });
      const handler = mockHandlers.get(PIPELINE_CHANNELS.READ_STEP_LOG);
      expect(handler).toBeDefined();
      const result = await handler?.(null, {
        logFilePath: '/mock/executions/step.log',
      });
      expect(result).toMatchObject({ success: true });
      expect(result).toEqual({
        success: true,
        data: { lines: ['step output'], generation: 1 },
      });
      expect(mockReadPipelineStepLogInDaemon).toHaveBeenCalled();
      expect(mockReadStepLogFile).not.toHaveBeenCalled();
    });

    it('skips daemon when getStepLogGeneration is defined (active positioned writer)', async () => {
      mockGetStepLogGeneration.mockReturnValue(1);
      const handler = mockHandlers.get(PIPELINE_CHANNELS.READ_STEP_LOG);
      expect(handler).toBeDefined();
      await handler?.(null, { logFilePath: '/mock/executions/step.log' });
      expect(mockReadPipelineStepLogInDaemon).not.toHaveBeenCalled();
    });
  });

  afterAll(async () => {
    // Each suite loads main's pipeline handler graph in its own isolated
    // module registry (about 470 MB of heap). The handlers, the module
    // bindings below and the mocks' calls and implementations keep that
    // registry alive for the rest of the file, so drop them before the next
    // suite loads its own copy; keeping both pushed the platform contracts
    // worker past its heap on CI (CAN-10174). The suite below re-arms every
    // mock it uses in its own beforeEach.
    mockHandlers.clear();
    jest.resetAllMocks();
    hostPlatform = undefined as never;
    CanopyOperationError = undefined as never;
    markUnreachable = undefined as never;
    registerExecutionHandlers = undefined as never;
    PIPELINE_CHANNELS = undefined as never;
    realPipelineRoute = undefined as never;
    jest.dontMock('../../ipc/register');
    jest.dontMock('../../lib/daemon-pipeline-execution-route');
    jest.dontMock('@canopy/execution-engine/node/pipelines/executor');
    jest.dontMock(
      '@canopy/execution-engine/node/pipelines/executor/step-log-positions',
    );
    jest.dontMock('../execution-runtime');
    jest.dontMock('../../services/pipelines-service');
    jest.dontMock('../pipeline-install-context');
    jest.dontMock('../pipeline-execution-registry');
    jest.dontMock('../../canopy-runtime/electron-daemon-access');
    jest.dontMock('../../canopy-runtime/electron-daemon-health');
    await rm(mockRoot, { recursive: true, force: true });
  });
});

describe('Pipeline advisor snapshot reads IPC daemon routing (CAN-9910 P-Adv)', () => {
  type Handler = (event: unknown, ...args: unknown[]) => unknown;

  const advisorHandlers = new Map<string, Handler>();
  let executionsDir = '';

  const mockReadPipelineAdvisorSnapshot = jest.fn();
  const mockListPipelineAdvisorSnapshots = jest.fn();
  const mockLoadExecutionState = jest.fn();
  const mockGetActiveExecutionHandle = jest.fn();
  const mockGetDaemonConnection = jest.fn<
    Promise<unknown>,
    [unknown, unknown]
  >();
  const mockDaemonIsLatched = jest.fn().mockReturnValue(false);
  const mockDaemonQuery = jest.fn<
    Promise<unknown>,
    [string, unknown, { signal?: AbortSignal }?]
  >();
  const mockDaemonInstruction = jest.fn();
  const mockResolveHelperWorkOwner = jest.fn();
  const mockGetOwnerClient = jest.fn();
  const mockEnsureOwnerSettlement = jest.fn();
  const mockReadPreferencesFile = jest.fn();
  const mockIsModelBlockedByStoredPolicy = jest.fn();
  const sentToWindow: unknown[][] = [];
  const mockManifestHas = jest.fn().mockReturnValue(true);

  let hostPlatform: typeof PipelineIpcPlatform;
  let CanopyOperationError: typeof PipelineIpcRuntime.CanopyOperationError;
  let markUnreachable: typeof PipelineIpcConnection.markUnreachable;
  let registerExecutionHandlers: typeof PipelineIpcHandlers.registerExecutionHandlers;
  let PIPELINE_CHANNELS: typeof PipelineIpcChannels.PIPELINE_CHANNELS;
  let DAEMON_PIPELINE_EXECUTION_PLATFORMS: typeof PipelineExecutionRoute.DAEMON_PIPELINE_EXECUTION_PLATFORMS;
  let writePipelineAdvisorSnapshot: typeof PipelineAdvisorStore.writePipelineAdvisorSnapshot;
  let getPipelineAdvisorSnapshotPath: typeof PipelineAdvisorStore.getPipelineAdvisorSnapshotPath;
  let RENDERER_RELAY_GRANTS: typeof PipelineRelayIpc.RENDERER_RELAY_GRANTS;
  let RELAY_DEFINITIONS: typeof PipelineRelayDefinitions.RELAY_DEFINITIONS;
  let advisorService: ReturnType<
    typeof PipelineAdvisorModule.getPipelineAdvisorService
  >;
  let stopAdvisorFollows: typeof PipelineAdvisorRoute.stopDaemonPipelineAdvisorFollows;
  let followLimitMs: number;

  function makePortableDto(
    executionId: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      version: 1,
      executionId,
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      thinkingLevel: 'high',
      status: 'completed',
      turnCount: 2,
      backoffIndex: 0,
      lastUpdatedAt: '2026-12-12T10:30:00.000Z',
      pipelineStartedAt: '2026-12-12T10:00:00.000Z',
      reports: [],
      ...overrides,
    };
  }

  beforeAll(async () => {
    // The visibility suite loads an instruction-only daemon mock. Clear its
    // cached instance before installing the advisor query peer.
    jest.resetModules();
    executionsDir = await mkdtemp(join(tmpdir(), 'pipeline-adv-ipc-'));
    jest.isolateModules(() => {
      const actualAdvisorStore = jest.requireActual<
        typeof PipelineAdvisorStore
      >('../pipeline-advisor-store');
      writePipelineAdvisorSnapshot =
        actualAdvisorStore.writePipelineAdvisorSnapshot;
      getPipelineAdvisorSnapshotPath =
        actualAdvisorStore.getPipelineAdvisorSnapshotPath;

      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (channel: string, handler: Handler): void => {
          advisorHandlers.set(channel, handler);
        },
      }));
      jest.doMock('../pipeline-advisor-store', () => ({
        ...actualAdvisorStore,
        readPipelineAdvisorSnapshot: (...args: unknown[]): unknown =>
          mockReadPipelineAdvisorSnapshot(...args),
        listPipelineAdvisorSnapshots: (...args: unknown[]): unknown =>
          mockListPipelineAdvisorSnapshots(...args),
      }));
      jest.doMock('@canopy/execution-engine/node/pipelines/executor', () => ({
        listExecutionSummaries: jest.fn().mockResolvedValue([]),
        loadExecutionState: (...args: unknown[]): unknown =>
          mockLoadExecutionState(...args),
        setExecutionHidden: jest.fn(),
      }));
      jest.doMock(
        '@canopy/execution-engine/node/pipelines/executor/step-log-positions',
        () => ({
          getStepLogGeneration: jest.fn().mockReturnValue(undefined),
          readStepLogFile: jest.fn().mockResolvedValue({ lines: [] }),
        }),
      );
      jest.doMock('../execution-runtime', () => ({
        createElectronExecutionRuntime: (): { executionsDir: string } => ({
          executionsDir,
        }),
      }));
      // CAN-9910 run-advisor S1: the run's owner, as main's watcher binds it.
      jest.doMock('../../ollama/helper-invocation', () => ({
        ...jest.requireActual<object>('../../ollama/helper-invocation'),
        resolveHelperWorkOwner: (...args: unknown[]): unknown =>
          mockResolveHelperWorkOwner(...args),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-owner', () => ({
        ...jest.requireActual<object>(
          '../../canopy-runtime/electron-daemon-owner',
        ),
        getDaemonPipelineOwnerClient: (): unknown => mockGetOwnerClient(),
        ensureDaemonAgentOwnerSettlement: (...args: unknown[]): unknown =>
          mockEnsureOwnerSettlement(...args),
      }));
      jest.doMock('../../lib/window-send', () => ({
        ...jest.requireActual<object>('../../lib/window-send'),
        sendToWindow: (...args: unknown[]): void => {
          sentToWindow.push(args);
        },
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        ...jest.requireActual<object>('../../lib/preferences-store'),
        readPreferencesFile: (...args: unknown[]): unknown =>
          mockReadPreferencesFile(...args),
      }));
      jest.doMock('../../lib/model-policy-state', () => ({
        ...jest.requireActual<object>('../../lib/model-policy-state'),
        isModelBlockedByStoredPolicy: (...args: unknown[]): unknown =>
          mockIsModelBlockedByStoredPolicy(...args),
      }));
      jest.doMock('../pipeline-execution-registry', () => ({
        getActiveExecutionHandle: (...args: unknown[]): unknown =>
          mockGetActiveExecutionHandle(...args),
        hasActiveExecution: jest.fn().mockReturnValue(false),
        isExecutionReservedBy: jest.fn().mockReturnValue(false),
        releaseExecutionReservation: jest.fn(),
        reserveExecution: jest.fn(),
        trackExecution: jest.fn(),
        tryReserveExecution: jest.fn(),
        followExecutionHandle: jest.fn(),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonPreferenceSessions:
          (): ElectronDaemonPreferenceSessions => ({
            client: () => null,
            ownerClient: (): Promise<never> =>
              Promise.reject(
                new Error('No preference daemon in this fixture.'),
              ),
            isAnotherBuild: () => false,
            attempted: Promise.resolve(),
            onReached: () => (): void => undefined,
          }),
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'local-desktop' }),
        getElectronDaemonConnections: (): {
          get: typeof mockGetDaemonConnection;
        } => ({ get: mockGetDaemonConnection }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: jest.Mock;
          noteFallback: jest.Mock;
          noteSettingsHeld: jest.Mock;
        } => ({
          isLatched: (): boolean => mockDaemonIsLatched() === true,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
          noteSettingsHeld: jest.fn(),
        }),
      }));

      hostPlatform = jest.requireActual<typeof PipelineIpcPlatform>(
        '@canopy/core-platform',
      );
      ({ CanopyOperationError } = jest.requireActual<typeof PipelineIpcRuntime>(
        '@canopy/core-runtime',
      ));
      ({ markUnreachable } = jest.requireActual<typeof PipelineIpcConnection>(
        '../../canopy-runtime/electron-daemon-connection',
      ));
      ({ DAEMON_PIPELINE_EXECUTION_PLATFORMS } = jest.requireActual<
        typeof PipelineExecutionRoute
      >('../../lib/daemon-pipeline-execution-route'));
      ({ registerExecutionHandlers } = jest.requireActual<
        typeof PipelineIpcHandlers
      >('../pipeline-handlers'));
      ({ PIPELINE_CHANNELS } = jest.requireActual<typeof PipelineIpcChannels>(
        '@canopy/desktop-shared/constants/ipc-channels',
      ));
      ({ RELAY_DEFINITIONS } = jest.requireActual<
        typeof PipelineRelayDefinitions
      >('../../canopy-runtime/renderer-relay/definitions'));
      ({ RENDERER_RELAY_GRANTS } = jest.requireActual<typeof PipelineRelayIpc>(
        '../../ipc/canopy-core-relay',
      ));
      advisorService = jest
        .requireActual<typeof PipelineAdvisorModule>('../pipeline-advisor')
        .getPipelineAdvisorService();
      ({
        stopDaemonPipelineAdvisorFollows: stopAdvisorFollows,
        DAEMON_ADVISOR_FOLLOW_LIMIT_MS: followLimitMs,
      } = jest.requireActual<typeof PipelineAdvisorRoute>(
        '../daemon-pipeline-advisor-route',
      ));
    });

    registerExecutionHandlers(() => null);
  });

  beforeEach(() => {
    mockReadPipelineAdvisorSnapshot.mockReset().mockResolvedValue(null);
    mockListPipelineAdvisorSnapshots.mockReset().mockResolvedValue([]);
    mockLoadExecutionState.mockReset().mockResolvedValue(null);
    mockGetActiveExecutionHandle.mockReset().mockReturnValue(null);
    mockDaemonIsLatched.mockReset().mockReturnValue(false);
    mockManifestHas.mockReset().mockReturnValue(true);
    mockDaemonQuery.mockReset();
    mockDaemonInstruction.mockReset();
    mockResolveHelperWorkOwner
      .mockReset()
      .mockResolvedValue({ kind: 'organization', organizationId: 'org-run' });
    sentToWindow.length = 0;
    mockEnsureOwnerSettlement.mockReset().mockResolvedValue(undefined);
    mockReadPreferencesFile.mockReset().mockResolvedValue({
      pipelineAdvisorEnabled: true,
      pipelineAdvisorAutomaticRuns: 'all',
      pipelineAdvisorModel: 'claude-sonnet-4-6',
      pipelineAdvisorThinkingLevel: 'medium',
    });
    mockIsModelBlockedByStoredPolicy.mockReset().mockResolvedValue(false);
    mockGetOwnerClient.mockReset().mockResolvedValue({
      manifest: { has: mockManifestHas },
      instruction: mockDaemonInstruction,
    });
    mockGetDaemonConnection.mockReset().mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: { has: mockManifestHas },
        query: mockDaemonQuery,
        instruction: mockDaemonInstruction,
      },
    });
  });

  afterEach(() => {
    advisorService?.shutdown();
    stopAdvisorFollows?.();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    // Drop every reference into this fixture's isolated module registry so
    // the worker can collect it (see the release in the suite above).
    advisorHandlers.clear();
    jest.resetAllMocks();
    hostPlatform = undefined as never;
    CanopyOperationError = undefined as never;
    markUnreachable = undefined as never;
    registerExecutionHandlers = undefined as never;
    PIPELINE_CHANNELS = undefined as never;
    DAEMON_PIPELINE_EXECUTION_PLATFORMS = undefined as never;
    writePipelineAdvisorSnapshot = undefined as never;
    getPipelineAdvisorSnapshotPath = undefined as never;
    RENDERER_RELAY_GRANTS = undefined as never;
    RELAY_DEFINITIONS = undefined as never;
    advisorService = undefined as never;
    stopAdvisorFollows = undefined as never;
    followLimitMs = 0;
    jest.dontMock('../../ipc/register');
    jest.dontMock('../pipeline-advisor-store');
    jest.dontMock('@canopy/execution-engine/node/pipelines/executor');
    jest.dontMock(
      '@canopy/execution-engine/node/pipelines/executor/step-log-positions',
    );
    jest.dontMock('../execution-runtime');
    jest.dontMock('../pipeline-execution-registry');
    jest.dontMock('../../ollama/helper-invocation');
    jest.dontMock('../../lib/window-send');
    jest.dontMock('../../lib/preferences-store');
    jest.dontMock('../../lib/model-policy-state');
    jest.dontMock('../../canopy-runtime/electron-daemon-owner');
    jest.dontMock('../../canopy-runtime/electron-daemon-access');
    jest.dontMock('../../canopy-runtime/electron-daemon-health');
    if (executionsDir) {
      await rm(executionsDir, { recursive: true, force: true });
    }
  });

  it('routes pipelines:get-advisor through daemon-pipeline-execution-route on darwin, linux, and win32 and projects host paths', async () => {
    expect(DAEMON_PIPELINE_EXECUTION_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.GET_ADVISOR);
    expect(handler).toBeDefined();

    for (const os of ['darwin', 'linux', 'win32'] as const) {
      jest
        .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue(os);
      mockDaemonQuery.mockResolvedValueOnce({
        snapshot: makePortableDto('exec-adv-1'),
      });

      const result = await handler?.(null, 'exec-adv-1');
      expect(mockDaemonQuery).toHaveBeenLastCalledWith(
        'core.pipeline.execution.advisor.get',
        { executionId: 'exec-adv-1' },
      );
      expect(result).toMatchObject({
        success: true,
        data: {
          version: 1,
          executionId: 'exec-adv-1',
          executionDataDir: join(executionsDir, 'exec-adv-1'),
          stateFilePath: join(executionsDir, 'exec-adv-1.json'),
          pipelineStartedAt: '2026-12-12T10:00:00.000Z',
        },
      });
    }

    expect(mockReadPipelineAdvisorSnapshot).not.toHaveBeenCalled();
    expect(mockLoadExecutionState).not.toHaveBeenCalled();
  });

  it('routes pipelines:list-advisors for requested subsets and unfiltered lists through the daemon and projects host paths', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.LIST_ADVISORS);
    expect(handler).toBeDefined();

    const newer = makePortableDto('exec-adv-new', {
      lastUpdatedAt: '2026-12-12T11:00:00.000Z',
    });
    const older = makePortableDto('exec-adv-old', {
      lastUpdatedAt: '2026-12-12T09:00:00.000Z',
    });

    mockDaemonQuery.mockResolvedValueOnce({ snapshots: [newer, older] });
    const subset = await handler?.(null, ['exec-adv-old', 'exec-adv-new']);
    expect(mockDaemonQuery).toHaveBeenLastCalledWith(
      'core.pipeline.execution.advisor.list',
      { executionIds: ['exec-adv-old', 'exec-adv-new'] },
    );
    expect(subset).toEqual({
      success: true,
      data: [
        expect.objectContaining({
          executionId: 'exec-adv-new',
          executionDataDir: join(executionsDir, 'exec-adv-new'),
          stateFilePath: join(executionsDir, 'exec-adv-new.json'),
        }),
        expect.objectContaining({
          executionId: 'exec-adv-old',
          executionDataDir: join(executionsDir, 'exec-adv-old'),
          stateFilePath: join(executionsDir, 'exec-adv-old.json'),
        }),
      ],
    });

    mockDaemonQuery.mockResolvedValueOnce({ snapshots: [newer] });
    const all = await handler?.(null);
    expect(mockDaemonQuery).toHaveBeenLastCalledWith(
      'core.pipeline.execution.advisor.list',
      {},
    );
    expect(all).toMatchObject({
      success: true,
      data: [expect.objectContaining({ executionId: 'exec-adv-new' })],
    });
    expect(mockListPipelineAdvisorSnapshots).not.toHaveBeenCalled();
    expect(mockLoadExecutionState).not.toHaveBeenCalled();
  });

  it('preserves active execution start-time precedence over disk-only snapshots without reading disk locally', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const getHandler = advisorHandlers.get(PIPELINE_CHANNELS.GET_ADVISOR);
    const listHandler = advisorHandlers.get(PIPELINE_CHANNELS.LIST_ADVISORS);
    expect(getHandler).toBeDefined();
    expect(listHandler).toBeDefined();

    const withoutStartedAt = makePortableDto('exec-active');
    Reflect.deleteProperty(withoutStartedAt, 'pipelineStartedAt');
    mockGetActiveExecutionHandle.mockImplementation((id: string) =>
      id === 'exec-active'
        ? {
            getState: (): { started_at: string } => ({
              started_at: '2026-12-12T12:15:00.000Z',
            }),
          }
        : null,
    );

    mockDaemonQuery.mockResolvedValueOnce({ snapshot: withoutStartedAt });
    const single = await getHandler?.(null, 'exec-active');
    expect(mockDaemonQuery).toHaveBeenLastCalledWith(
      'core.pipeline.execution.advisor.get',
      { executionId: 'exec-active' },
    );
    expect(single).toMatchObject({
      success: true,
      data: {
        executionId: 'exec-active',
        pipelineStartedAt: '2026-12-12T12:15:00.000Z',
        executionDataDir: join(executionsDir, 'exec-active'),
        stateFilePath: join(executionsDir, 'exec-active.json'),
      },
    });

    const diskOnlyHydrated = makePortableDto('exec-disk-only', {
      pipelineStartedAt: '2026-12-10T07:00:00.000Z',
    });
    mockDaemonQuery.mockResolvedValueOnce({
      snapshots: [withoutStartedAt, diskOnlyHydrated],
    });
    const listed = await listHandler?.(null, ['exec-active', 'exec-disk-only']);
    expect(mockDaemonQuery).toHaveBeenLastCalledWith(
      'core.pipeline.execution.advisor.list',
      { executionIds: ['exec-active', 'exec-disk-only'] },
    );
    expect(listed).toEqual({
      success: true,
      data: [
        expect.objectContaining({
          executionId: 'exec-active',
          pipelineStartedAt: '2026-12-12T12:15:00.000Z',
        }),
        expect.objectContaining({
          executionId: 'exec-disk-only',
          pipelineStartedAt: '2026-12-10T07:00:00.000Z',
        }),
      ],
    });
    expect(mockReadPipelineAdvisorSnapshot).not.toHaveBeenCalled();
    expect(mockListPipelineAdvisorSnapshots).not.toHaveBeenCalled();
    expect(mockLoadExecutionState).not.toHaveBeenCalled();
  });

  it('refuses advisor reads with no local disk retry when daemon is latched, unreachable, missing peer capability, or unavailable', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const getHandler = advisorHandlers.get(PIPELINE_CHANNELS.GET_ADVISOR);
    const listHandler = advisorHandlers.get(PIPELINE_CHANNELS.LIST_ADVISORS);
    expect(getHandler).toBeDefined();
    expect(listHandler).toBeDefined();

    const expectRefused = (response: unknown): void => {
      expect(response).toMatchObject({ success: false });
      const error =
        typeof response === 'object' && response !== null && 'error' in response
          ? (response as { error?: unknown }).error
          : undefined;
      expect(typeof error).toBe('string');
    };

    // 1. Latched unreachable daemon
    mockDaemonIsLatched.mockReturnValue(true);
    expectRefused(await getHandler?.(null, 'exec-latched'));
    expectRefused(await listHandler?.(null, ['exec-latched']));

    // 2. Connection setup failure (unreachable daemon)
    mockDaemonIsLatched.mockReturnValue(false);
    mockGetDaemonConnection.mockRejectedValueOnce(
      markUnreachable(new Error('daemon offline'), 'host_unavailable'),
    );
    expectRefused(await getHandler?.(null, 'exec-offline'));
    mockGetDaemonConnection.mockRejectedValueOnce(
      markUnreachable(new Error('daemon offline'), 'host_unavailable'),
    );
    expectRefused(await listHandler?.(null));

    // 3. Unproven peer / missing manifest operation
    mockManifestHas.mockReturnValue(false);
    expectRefused(await getHandler?.(null, 'exec-unproven'));
    expectRefused(await listHandler?.(null));

    // 4. Capability unavailable from daemon
    mockManifestHas.mockReturnValue(true);
    const unavailable = new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'advisor reads unavailable',
      retry: { kind: 'never' },
    });
    mockDaemonQuery.mockRejectedValueOnce(unavailable);
    expectRefused(await getHandler?.(null, 'exec-cap'));
    mockDaemonQuery.mockRejectedValueOnce(unavailable);
    expectRefused(await listHandler?.(null));

    expect(mockReadPipelineAdvisorSnapshot).not.toHaveBeenCalled();
    expect(mockListPipelineAdvisorSnapshots).not.toHaveBeenCalled();
    expect(mockLoadExecutionState).not.toHaveBeenCalled();
  });

  it('keeps main advisor writer untouched and reuses core.pipeline.execution.read with no new renderer grant', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const snapshot: PipelineAdvisorSnapshot = {
      version: 1,
      executionId: 'exec-writer-intact',
      executionDataDir: join(executionsDir, 'exec-writer-intact'),
      stateFilePath: join(executionsDir, 'exec-writer-intact.json'),
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      thinkingLevel: 'medium',
      status: 'completed',
      turnCount: 1,
      backoffIndex: 0,
      lastUpdatedAt: '2026-12-12T12:00:00.000Z',
      pipelineStartedAt: '2026-12-12T11:55:00.000Z',
      reports: [],
    };
    await writePipelineAdvisorSnapshot(executionsDir, snapshot);
    const writtenPath = getPipelineAdvisorSnapshotPath(
      executionsDir,
      snapshot.executionId,
    );
    expect(JSON.parse(await readFile(writtenPath, 'utf8'))).toMatchObject({
      version: 1,
      executionId: 'exec-writer-intact',
      status: 'completed',
    });

    mockDaemonQuery.mockResolvedValueOnce({
      snapshot: makePortableDto('exec-writer-intact'),
    });
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.GET_ADVISOR);
    expect(handler).toBeDefined();
    await handler?.(null, 'exec-writer-intact');

    expect(mockGetDaemonConnection).toHaveBeenCalled();
    const firstConnectionCall: unknown[] =
      mockGetDaemonConnection.mock.calls[0] ?? [];
    const callerArg = firstConnectionCall[0] as
      | { grants?: readonly string[] }
      | undefined;
    expect(callerArg?.grants).toContain(
      protocol.PIPELINE_EXECUTION_GRANTS.read,
    );
    expect(firstConnectionCall[1]).toBeInstanceOf(AbortSignal);
    expect(mockDaemonQuery).toHaveBeenCalledWith(
      'core.pipeline.execution.advisor.get',
      { executionId: 'exec-writer-intact' },
    );
    expect(mockReadPipelineAdvisorSnapshot).not.toHaveBeenCalled();

    // No new renderer grant and neither advisor read is exposed on the renderer relay.
    expect(
      RENDERER_RELAY_GRANTS.filter((grant) => grant.includes('advisor')),
    ).toEqual([]);
    expect(RELAY_DEFINITIONS.queries).not.toHaveProperty(
      'core.pipeline.execution.advisor.get',
    );
    expect(RELAY_DEFINITIONS.queries).not.toHaveProperty(
      'core.pipeline.execution.advisor.list',
    );
  });

  // CAN-9910 run-advisor S1: core-daemon runs and writes the on-demand turn.
  function storedRun(executionId: string): Record<string, unknown> {
    return {
      id: executionId,
      status: 'failure',
      project_id: 'proj-run',
      execution_context: 'organization:org-run',
      started_at: '2026-12-18T10:00:00.000Z',
    };
  }

  it('routes pipelines:run-advisor to worker.pipeline.advisor.run on darwin, linux and win32 and writes nothing in main', async () => {
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    expect(handler).toBeDefined();
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );
    for (const os of ['darwin', 'linux', 'win32'] as const) {
      jest
        .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue(os);
      mockDaemonInstruction.mockResolvedValueOnce({
        snapshot: makePortableDto('exec-run'),
        started: false,
      });
      const result = await handler?.(null, 'exec-run');
      // The owner the run was started for, never live navigation.
      expect(mockDaemonInstruction).toHaveBeenLastCalledWith(
        'worker.pipeline.advisor.run',
        {
          executionId: 'exec-run',
          workOwner: { kind: 'organization', organizationId: 'org-run' },
        },
      );
      expect(result).toMatchObject({
        success: true,
        data: {
          executionId: 'exec-run',
          status: 'completed',
          executionDataDir: join(executionsDir, 'exec-run'),
          stateFilePath: join(executionsDir, 'exec-run.json'),
        },
      });
    }
    expect(mockResolveHelperWorkOwner).toHaveBeenCalledWith({
      workspaceId: 'proj-run',
      executionContext: 'organization:org-run',
    });
    // Only the run id and its owner cross: the daemon picks the model and
    // builds the prompt.
    const [, params] = mockDaemonInstruction.mock.calls[0] as [string, object];
    expect(Object.keys(params).sort()).toEqual(['executionId', 'workOwner']);
    // Sent over main's owner session, the only one holding the host grant.
    expect(mockGetOwnerClient).toHaveBeenCalled();
    // The helper owner subscription is open before the first request, so
    // the turn's model policy and route lookups reach this owner.
    expect(mockEnsureOwnerSettlement).toHaveBeenCalledTimes(3);
    const [daemonHostsAgents] = mockEnsureOwnerSettlement.mock.calls[0] as [
      () => boolean,
    ];
    expect(daemonHostsAgents()).toBe(true);
    for (const [
      index,
      order,
    ] of mockEnsureOwnerSettlement.mock.invocationCallOrder.entries())
      expect(order).toBeLessThan(
        mockDaemonInstruction.mock.invocationCallOrder[index] ?? 0,
      );
    expect(mockDaemonQuery).not.toHaveBeenCalled();
    await expect(
      readFile(getPipelineAdvisorSnapshotPath(executionsDir, 'exec-run')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    // The turn is no renderer operation.
    expect(RELAY_DEFINITIONS.instructions).not.toHaveProperty(
      'worker.pipeline.advisor.run',
    );
  });

  it('follows a started daemon turn with advisor reads until it settles', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );
    mockDaemonInstruction.mockResolvedValueOnce({
      snapshot: makePortableDto('exec-follow', { status: 'starting' }),
      started: true,
    });
    mockDaemonQuery
      .mockResolvedValueOnce({
        snapshot: makePortableDto('exec-follow', {
          status: 'running',
          lastUpdatedAt: '2026-12-18T10:00:01.000Z',
        }),
      })
      .mockResolvedValue({
        snapshot: makePortableDto('exec-follow', {
          status: 'completed',
          lastUpdatedAt: '2026-12-18T10:00:02.000Z',
        }),
      });
    await expect(handler?.(null, 'exec-follow')).resolves.toMatchObject({
      success: true,
      data: { executionId: 'exec-follow', status: 'starting' },
    });
    const deadline = Date.now() + 15_000;
    while (mockDaemonQuery.mock.calls.length < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    const followQueryCall = mockDaemonQuery.mock.calls[0];
    expect(followQueryCall?.[0]).toBe('core.pipeline.execution.advisor.get');
    expect(followQueryCall?.[1]).toEqual({ executionId: 'exec-follow' });
    expect(followQueryCall?.[2]?.signal).toBeInstanceOf(AbortSignal);
    // Settled: no further reads.
    const settledReads = mockDaemonQuery.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(mockDaemonQuery.mock.calls.length).toBe(settledReads);
    // Each state reaches the window once, in order.
    const statuses = sentToWindow
      .filter(([, channel]) => channel === PIPELINE_CHANNELS.ADVISOR_EVENT)
      .map(
        ([, , event]) =>
          (event as { snapshot: { status: string } }).snapshot.status,
      );
    expect(statuses).toEqual(['starting', 'running', 'completed']);
    await expect(
      readFile(getPipelineAdvisorSnapshotPath(executionsDir, 'exec-follow')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('keeps following a monitored daemon turn through its scheduled review to the final one', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('darwin');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );
    mockDaemonInstruction.mockResolvedValueOnce({
      snapshot: makePortableDto('exec-mon', { status: 'starting' }),
      started: true,
    });
    // An interim review, then a scheduled one (waiting with its next review
    // time is not settled), then the final review.
    mockDaemonQuery
      .mockResolvedValueOnce({
        snapshot: makePortableDto('exec-mon', {
          status: 'waiting',
          lastUpdatedAt: '2026-12-18T10:00:01.000Z',
          nextUpdateAt: new Date(Date.now()).toISOString(),
        }),
      })
      .mockResolvedValueOnce({
        snapshot: makePortableDto('exec-mon', {
          status: 'running',
          lastUpdatedAt: '2026-12-18T10:00:02.000Z',
        }),
      })
      .mockResolvedValue({
        snapshot: makePortableDto('exec-mon', {
          status: 'completed',
          lastUpdatedAt: '2026-12-18T10:00:03.000Z',
        }),
      });
    await handler?.(null, 'exec-mon');
    const statuses = (): string[] =>
      sentToWindow
        .filter(([, channel]) => channel === PIPELINE_CHANNELS.ADVISOR_EVENT)
        .map(
          ([, , event]) =>
            (event as { snapshot: { status: string } }).snapshot.status,
        );
    const deadline = Date.now() + 20_000;
    while (!statuses().includes('completed') && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(statuses()).toEqual(['starting', 'waiting', 'running', 'completed']);
  }, 30_000);

  function makeWatchOptions(
    executionId: string,
    status: 'running' | 'failure' = 'running',
  ): Parameters<typeof advisorService.watchExecution>[0] {
    const state = {
      ...storedRun(executionId),
      status,
    };
    return {
      handle: {
        id: executionId,
        getState: () => state,
        waitForCompletion: () => new Promise(() => undefined),
      } as unknown as Parameters<
        typeof advisorService.watchExecution
      >[0]['handle'],
      runtime: {
        executionsDir,
      } as unknown as Parameters<
        typeof advisorService.watchExecution
      >[0]['runtime'],
      getWindow: () => null,
    };
  }

  it("stops following once main's watcher writes during a read, even if the read resolves or rejects at the deadline after the watch ends", async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );
    mockDaemonInstruction.mockResolvedValueOnce({
      snapshot: makePortableDto('exec-take', { status: 'starting' }),
      started: true,
    });
    let resolvePoll: ((value: unknown) => void) | undefined;
    mockDaemonQuery.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePoll = resolve;
        }),
    );
    await handler?.(null, 'exec-take');
    sentToWindow.length = 0;
    const deadline = Date.now() + 10_000;
    while (!resolvePoll && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(resolvePoll).toBeDefined();
    // Main's real watcher writes the snapshot while the daemon poll is in
    // flight, then shuts down before the daemon replies: the delayed daemon
    // snapshot never overwrites main's event.
    advisorService.watchExecution(makeWatchOptions('exec-take'));
    const writeDeadline = Date.now() + 10_000;
    while (sentToWindow.length === 0 && Date.now() < writeDeadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sentToWindow).toHaveLength(1);
    advisorService.shutdown();
    expect(advisorService.isWatching('exec-take')).toBe(false);
    sentToWindow.length = 0;
    resolvePoll?.({
      snapshot: makePortableDto('exec-take', {
        status: 'running',
        lastUpdatedAt: '2026-12-18T10:00:01.000Z',
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(sentToWindow).toEqual([]);
    expect(mockDaemonQuery).toHaveBeenCalledTimes(1);

    // Same handover when the in-flight poll rejects right at the deadline:
    // no synthetic failure is published over main's newer snapshot.
    mockDaemonQuery.mockReset();
    mockDaemonInstruction.mockResolvedValueOnce({
      snapshot: makePortableDto('exec-take-reject', { status: 'starting' }),
      started: true,
    });
    let rejectPoll: ((reason?: unknown) => void) | undefined;
    mockDaemonQuery.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPoll = reject;
        }),
    );
    const baseNow = Date.now();
    let now = baseNow;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await handler?.(null, 'exec-take-reject');
      sentToWindow.length = 0;
      const pollWait = baseNow + 10_000;
      while (!rejectPoll && now < pollWait) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        now += 100;
      }
      expect(rejectPoll).toBeDefined();
      advisorService.watchExecution(makeWatchOptions('exec-take-reject'));
      for (let i = 0; i < 200 && sentToWindow.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sentToWindow).toHaveLength(1);
      advisorService.shutdown();
      sentToWindow.length = 0;
      now = baseNow + followLimitMs + 1_000;
      rejectPoll?.(new Error('daemon connection lost'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(sentToWindow).toEqual([]);
      expect(mockDaemonQuery).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  }, 30_000);

  it('keeps relaying the daemon snapshot to its settled state while a failed-runs-only watch writes nothing', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    mockReadPreferencesFile.mockResolvedValue({
      pipelineAdvisorEnabled: true,
      pipelineAdvisorAutomaticRuns: 'failed',
      pipelineAdvisorModel: 'claude-sonnet-4-6',
      pipelineAdvisorThinkingLevel: 'medium',
    });
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );
    mockDaemonInstruction.mockResolvedValueOnce({
      snapshot: makePortableDto('exec-failedonly', { status: 'starting' }),
      started: true,
    });
    await handler?.(null, 'exec-failedonly');
    // The run is resumed: main's real failed-runs-only watcher takes over
    // without writing; the daemon releases its fenced turn as waiting.
    advisorService.watchExecution(makeWatchOptions('exec-failedonly'));
    mockDaemonQuery
      .mockResolvedValueOnce({
        snapshot: makePortableDto('exec-failedonly', {
          status: 'running',
          lastUpdatedAt: '2026-12-18T10:00:01.000Z',
        }),
      })
      .mockResolvedValue({
        snapshot: makePortableDto('exec-failedonly', {
          status: 'waiting',
          lastUpdatedAt: '2026-12-18T10:00:02.000Z',
        }),
      });
    const statuses = (): string[] =>
      sentToWindow
        .filter(([, channel]) => channel === PIPELINE_CHANNELS.ADVISOR_EVENT)
        .map(
          ([, , event]) =>
            (event as { snapshot: { status: string } }).snapshot.status,
        );
    const deadline = Date.now() + 15_000;
    while (!statuses().includes('waiting') && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    // The spinner ends on the daemon's settled state, never stays running.
    expect(statuses()).toEqual(['starting', 'running', 'waiting']);
    expect(advisorService.isWatching('exec-failedonly')).toBe(true);
    await expect(
      readFile(
        getPipelineAdvisorSnapshotPath(executionsDir, 'exec-failedonly'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('follows a reopened daemon review through real watcher handover even when the first read fails or returns null, and honours teardown', async () => {
    const statuses = (): string[] =>
      sentToWindow
        .filter(([, channel]) => channel === PIPELINE_CHANNELS.ADVISOR_EVENT)
        .map(
          ([, , event]) =>
            (event as { snapshot: { status: string } }).snapshot.status,
        );

    // 1. Disabled watch after reopen: first daemon read rejects transiently,
    // follow retries and settles the spinner via the registered handover hook.
    mockReadPreferencesFile.mockResolvedValue({
      pipelineAdvisorEnabled: false,
      pipelineAdvisorAutomaticRuns: 'all',
      pipelineAdvisorModel: 'claude-sonnet-4-6',
      pipelineAdvisorThinkingLevel: 'medium',
    });
    mockDaemonQuery
      .mockRejectedValueOnce(new Error('transient daemon disconnect'))
      .mockResolvedValueOnce({
        snapshot: makePortableDto('exec-reopen-disabled', {
          status: 'running',
          lastUpdatedAt: '2026-12-18T10:00:01.000Z',
        }),
      })
      .mockResolvedValue({
        snapshot: makePortableDto('exec-reopen-disabled', {
          status: 'waiting',
          lastUpdatedAt: '2026-12-18T10:00:02.000Z',
        }),
      });
    advisorService.watchExecution(makeWatchOptions('exec-reopen-disabled'));
    let deadline = Date.now() + 15_000;
    while (!statuses().includes('waiting') && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(statuses()).toEqual(['running', 'waiting']);
    const disabledQueryCall = mockDaemonQuery.mock.calls[0];
    expect(disabledQueryCall?.[0]).toBe('core.pipeline.execution.advisor.get');
    expect(disabledQueryCall?.[1]).toEqual({
      executionId: 'exec-reopen-disabled',
    });
    expect(disabledQueryCall?.[2]?.signal).toBeInstanceOf(AbortSignal);

    // 2. Failed-runs-only watch after reopen: first daemon read returns null
    // during atomic snapshot replacement; retry picks up the settled snapshot.
    sentToWindow.length = 0;
    mockDaemonQuery.mockReset();
    mockReadPreferencesFile.mockResolvedValue({
      pipelineAdvisorEnabled: true,
      pipelineAdvisorAutomaticRuns: 'failed',
      pipelineAdvisorModel: 'claude-sonnet-4-6',
      pipelineAdvisorThinkingLevel: 'medium',
    });
    mockDaemonQuery
      .mockResolvedValueOnce({ snapshot: null })
      .mockResolvedValue({
        snapshot: makePortableDto('exec-reopen-failedonly', {
          status: 'waiting',
          lastUpdatedAt: '2026-12-18T10:00:02.000Z',
        }),
      });
    advisorService.watchExecution(makeWatchOptions('exec-reopen-failedonly'));
    deadline = Date.now() + 15_000;
    while (!statuses().includes('waiting') && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(statuses()).toEqual(['waiting']);
    await expect(
      readFile(
        getPipelineAdvisorSnapshotPath(executionsDir, 'exec-reopen-failedonly'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // 3. Teardown cancels an in-flight first handover read so it neither emits
    // nor schedules a retry timer, and aborts the underlying daemon query.
    sentToWindow.length = 0;
    mockDaemonQuery.mockReset();
    let resolveFirst: ((value: unknown) => void) | undefined;
    let firstReadSignal: AbortSignal | undefined;
    mockDaemonQuery.mockImplementationOnce(
      (_op: unknown, _params: unknown, options?: { signal?: AbortSignal }) => {
        firstReadSignal = options?.signal;
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      },
    );
    advisorService.watchExecution(makeWatchOptions('exec-reopen-stop'));
    deadline = Date.now() + 5_000;
    while (!resolveFirst && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(resolveFirst).toBeDefined();
    expect(firstReadSignal).toBeInstanceOf(AbortSignal);
    expect(firstReadSignal?.aborted).toBe(false);
    stopAdvisorFollows();
    expect(firstReadSignal?.aborted).toBe(true);
    resolveFirst?.({
      snapshot: makePortableDto('exec-reopen-stop', {
        status: 'running',
        lastUpdatedAt: '2026-12-18T10:00:01.000Z',
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(statuses()).toEqual([]);
    expect(mockDaemonQuery).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("returns main's newer snapshot instead of a stale daemon reply when main writes while run-advisor is in flight", async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );

    // 1. Main writes while worker.pipeline.advisor.run is in flight and shuts
    // down before the daemon replies: the IPC reply carries main's newer
    // snapshot (not the stale busy daemon snapshot), emits no daemon event,
    // and starts no follow.
    let resolveInstruction: ((value: unknown) => void) | undefined;
    mockDaemonInstruction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInstruction = resolve;
        }),
    );
    const runPromise = handler?.(null, 'exec-run-race');
    const instrDeadline = Date.now() + 5_000;
    while (!resolveInstruction && Date.now() < instrDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolveInstruction).toBeDefined();

    advisorService.watchExecution(makeWatchOptions('exec-run-race'));
    const writeDeadline = Date.now() + 5_000;
    while (sentToWindow.length === 0 && Date.now() < writeDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sentToWindow).toHaveLength(1);
    const mainEmitted = (
      sentToWindow[0]?.[2] as { snapshot: PipelineAdvisorSnapshot } | undefined
    )?.snapshot;
    expect(mainEmitted).toBeDefined();
    expect(mainEmitted?.status).toBe('waiting');

    advisorService.shutdown();
    sentToWindow.length = 0;

    resolveInstruction?.({
      snapshot: makePortableDto('exec-run-race', {
        status: 'starting',
        lastUpdatedAt: '2026-12-18T09:00:00.000Z',
      }),
      started: true,
    });
    const reply = await runPromise;
    expect(reply).toEqual({
      success: true,
      data: mainEmitted,
    });
    expect(sentToWindow).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(mockDaemonQuery).not.toHaveBeenCalled();

    // 2. Main writes while owner resolution is still pending: returns main's
    // newer snapshot without dispatching a competing daemon instruction.
    mockDaemonInstruction.mockReset();
    let resolveOwner: ((value: unknown) => void) | undefined;
    mockResolveHelperWorkOwner.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOwner = resolve;
        }),
    );
    const earlyRunPromise = handler?.(null, 'exec-run-early-race');
    const ownerDeadline = Date.now() + 5_000;
    while (!resolveOwner && Date.now() < ownerDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolveOwner).toBeDefined();

    advisorService.watchExecution(makeWatchOptions('exec-run-early-race'));
    const earlyWriteDeadline = Date.now() + 5_000;
    while (sentToWindow.length === 0 && Date.now() < earlyWriteDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    const earlyMainEmitted = (
      sentToWindow[0]?.[2] as { snapshot: PipelineAdvisorSnapshot } | undefined
    )?.snapshot;
    expect(earlyMainEmitted).toBeDefined();
    advisorService.shutdown();
    sentToWindow.length = 0;

    resolveOwner?.({ kind: 'organization', organizationId: 'org-run' });
    await expect(earlyRunPromise).resolves.toEqual({
      success: true,
      data: earlyMainEmitted,
    });
    expect(mockDaemonInstruction).not.toHaveBeenCalled();
    expect(sentToWindow).toEqual([]);
  }, 30_000);

  it('does not let a concurrent main write skip state or owner validation in run-advisor', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    expect(handler).toBeDefined();

    // 1. Main writes while owner resolution is pending and resolver returns
    // undefined: fails closed with owner-unavailable instead of returning
    // main's snapshot.
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );
    let resolveOwner: ((value: unknown) => void) | undefined;
    mockResolveHelperWorkOwner.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOwner = resolve;
        }),
    );
    const ownerFailPromise = handler?.(null, 'exec-owner-race-undef');
    let deadline = Date.now() + 5_000;
    while (!resolveOwner && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolveOwner).toBeDefined();

    advisorService.watchExecution(makeWatchOptions('exec-owner-race-undef'));
    deadline = Date.now() + 5_000;
    while (sentToWindow.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sentToWindow).toHaveLength(1);
    advisorService.shutdown();
    sentToWindow.length = 0;

    resolveOwner?.(undefined);
    const ownerFailReply = (await ownerFailPromise) as {
      success: boolean;
      error?: string;
    };
    expect(ownerFailReply.success).toBe(false);
    expect(ownerFailReply.error).toContain('could not confirm which account');
    expect(mockDaemonInstruction).not.toHaveBeenCalled();

    // 2. Main writes while loadExecutionState is pending and owner resolution
    // subsequently returns undefined: owner check still runs and fails closed.
    let resolveStateForOwnerFail: ((value: unknown) => void) | undefined;
    mockLoadExecutionState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStateForOwnerFail = resolve;
        }),
    );
    mockResolveHelperWorkOwner.mockClear();
    mockResolveHelperWorkOwner.mockResolvedValueOnce(undefined);
    const loadRaceOwnerFailPromise = handler?.(
      null,
      'exec-load-race-owner-undef',
    );
    deadline = Date.now() + 5_000;
    while (!resolveStateForOwnerFail && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolveStateForOwnerFail).toBeDefined();

    advisorService.watchExecution(
      makeWatchOptions('exec-load-race-owner-undef'),
    );
    deadline = Date.now() + 5_000;
    while (sentToWindow.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sentToWindow).toHaveLength(1);
    advisorService.shutdown();
    sentToWindow.length = 0;

    resolveStateForOwnerFail?.(storedRun('exec-load-race-owner-undef'));
    const loadRaceOwnerFailReply = (await loadRaceOwnerFailPromise) as {
      success: boolean;
      error?: string;
    };
    expect(mockResolveHelperWorkOwner).toHaveBeenCalledTimes(1);
    expect(loadRaceOwnerFailReply.success).toBe(false);
    expect(loadRaceOwnerFailReply.error).toContain(
      'could not confirm which account',
    );
    expect(mockDaemonInstruction).not.toHaveBeenCalled();

    // 3. Main writes while loadExecutionState is pending and state is missing:
    // fails closed with not-found without calling owner resolution or daemon.
    let resolveMissingState: ((value: unknown) => void) | undefined;
    mockLoadExecutionState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMissingState = resolve;
        }),
    );
    mockResolveHelperWorkOwner.mockClear();
    const loadRaceMissingPromise = handler?.(null, 'exec-load-race-missing');
    deadline = Date.now() + 5_000;
    while (!resolveMissingState && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolveMissingState).toBeDefined();

    advisorService.watchExecution(makeWatchOptions('exec-load-race-missing'));
    deadline = Date.now() + 5_000;
    while (sentToWindow.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sentToWindow).toHaveLength(1);
    advisorService.shutdown();
    sentToWindow.length = 0;

    resolveMissingState?.(null);
    const loadRaceMissingReply = (await loadRaceMissingPromise) as {
      success: boolean;
      error?: string;
    };
    expect(loadRaceMissingReply.success).toBe(false);
    expect(loadRaceMissingReply.error).toContain('not found');
    expect(mockResolveHelperWorkOwner).not.toHaveBeenCalled();
    expect(mockDaemonInstruction).not.toHaveBeenCalled();

    // 4. Main writes while loadExecutionState is pending and both state and
    // owner validate: returns main's newer snapshot without daemon dispatch.
    let resolveValidState: ((value: unknown) => void) | undefined;
    mockLoadExecutionState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveValidState = resolve;
        }),
    );
    mockResolveHelperWorkOwner.mockClear();
    mockResolveHelperWorkOwner.mockResolvedValueOnce({
      kind: 'organization',
      organizationId: 'org-run',
    });
    const loadRaceValidPromise = handler?.(null, 'exec-load-race-valid');
    deadline = Date.now() + 5_000;
    while (!resolveValidState && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolveValidState).toBeDefined();

    advisorService.watchExecution(makeWatchOptions('exec-load-race-valid'));
    deadline = Date.now() + 5_000;
    while (sentToWindow.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    const validMainEmitted = (
      sentToWindow[0]?.[2] as { snapshot: PipelineAdvisorSnapshot } | undefined
    )?.snapshot;
    expect(validMainEmitted).toBeDefined();
    advisorService.shutdown();
    sentToWindow.length = 0;

    resolveValidState?.(storedRun('exec-load-race-valid'));
    await expect(loadRaceValidPromise).resolves.toEqual({
      success: true,
      data: validMainEmitted,
    });
    expect(mockResolveHelperWorkOwner).toHaveBeenCalledTimes(1);
    expect(mockDaemonInstruction).not.toHaveBeenCalled();
  }, 30_000);

  it('resets empty-read streak on rejected handover polls and unpins a hung first probe at the deadline', async () => {
    jest.useFakeTimers();
    try {
      const statuses = (): string[] =>
        sentToWindow
          .filter(([, channel]) => channel === PIPELINE_CHANNELS.ADVISOR_EVENT)
          .map(
            ([, , event]) =>
              (event as { snapshot: { status: string } }).snapshot.status,
          );
      mockReadPreferencesFile.mockResolvedValue({
        pipelineAdvisorEnabled: false,
        pipelineAdvisorAutomaticRuns: 'all',
        pipelineAdvisorModel: 'claude-sonnet-4-6',
        pipelineAdvisorThinkingLevel: 'medium',
      });

      // 1. Interleaved rejection breaks the consecutive empty-read streak:
      // null, reject, null, null, settled still reaches the settled snapshot.
      mockDaemonQuery
        .mockResolvedValueOnce({ snapshot: null })
        .mockRejectedValueOnce(new Error('transient read error'))
        .mockResolvedValueOnce({ snapshot: null })
        .mockResolvedValueOnce({ snapshot: null })
        .mockResolvedValue({
          snapshot: makePortableDto('exec-null-reset', {
            status: 'waiting',
            lastUpdatedAt: '2026-12-18T10:00:05.000Z',
          }),
        });
      advisorService.watchExecution(makeWatchOptions('exec-null-reset'));
      await jest.advanceTimersByTimeAsync(15_000);
      expect(statuses()).toEqual(['waiting']);
      expect(mockDaemonQuery).toHaveBeenCalledTimes(5);

      // 2. An unanswered first probe does not pin the handover entry forever:
      // each timed-out poll aborts its underlying daemon query, once the
      // deadline lapses the probe stops, and a later handover succeeds.
      sentToWindow.length = 0;
      mockDaemonQuery.mockReset();
      const hungSignals: Array<AbortSignal | undefined> = [];
      mockDaemonQuery.mockImplementation(
        (
          _op: unknown,
          _params: unknown,
          options?: { signal?: AbortSignal },
        ) => {
          hungSignals.push(options?.signal);
          return new Promise(() => undefined);
        },
      );
      advisorService.watchExecution(makeWatchOptions('exec-hung-probe'));
      await jest.advanceTimersByTimeAsync(followLimitMs + 5_000);
      expect(statuses()).toEqual([]);
      expect(hungSignals.length).toBeGreaterThan(0);
      expect(
        hungSignals.every(
          (signal) => signal instanceof AbortSignal && signal.aborted,
        ),
      ).toBe(true);

      // Later handover for the same execution is not deduplicated against the
      // expired hung probe and settles cleanly.
      mockDaemonQuery.mockReset();
      mockDaemonQuery.mockResolvedValue({
        snapshot: makePortableDto('exec-hung-probe', {
          status: 'waiting',
          lastUpdatedAt: '2026-12-18T10:15:00.000Z',
        }),
      });
      advisorService.watchExecution(makeWatchOptions('exec-hung-probe'));
      await jest.advanceTimersByTimeAsync(5_000);
      expect(statuses()).toEqual(['waiting']);
      expect(mockDaemonQuery).toHaveBeenCalledTimes(1);
    } finally {
      stopAdvisorFollows();
      jest.useRealTimers();
    }
  }, 30_000);

  it('fails closed without a daemon turn and never writes in main', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    mockLoadExecutionState.mockImplementation((id: string) =>
      Promise.resolve(storedRun(id)),
    );
    // An owner that cannot be read is never replaced by live navigation.
    mockResolveHelperWorkOwner.mockResolvedValueOnce(undefined);
    const ownerless = (await handler?.(null, 'exec-off')) as {
      success: boolean;
      error?: string;
    };
    expect(ownerless.success).toBe(false);
    expect(ownerless.error).toContain('could not confirm which account');
    mockManifestHas.mockReturnValue(false);
    const unserved = (await handler?.(null, 'exec-off')) as {
      success: boolean;
      error?: string;
    };
    expect(unserved.success).toBe(false);
    expect(unserved.error).toContain('needs the background service');
    mockManifestHas.mockReturnValue(true);
    mockDaemonIsLatched.mockReturnValue(true);
    await expect(handler?.(null, 'exec-off')).resolves.toMatchObject({
      success: false,
    });
    expect(mockDaemonInstruction).not.toHaveBeenCalled();
    await expect(
      readFile(getPipelineAdvisorSnapshotPath(executionsDir, 'exec-off')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // A reached daemon's refusal is the answer.
    mockDaemonIsLatched.mockReturnValue(false);
    mockDaemonInstruction.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'unavailable',
        code: 'worker.pipeline.advisorUnavailable',
        message: 'Workflow Advisor settings are unavailable.',
        retry: { kind: 'never' },
      }),
    );
    const refused = (await handler?.(null, 'exec-off')) as {
      success: boolean;
      error?: string;
    };
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('settings are unavailable');
  });

  it('keeps a turn for a run main watches in main until the watcher handover', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('darwin');
    const handler = advisorHandlers.get(PIPELINE_CHANNELS.RUN_ADVISOR);
    jest.spyOn(advisorService, 'isWatching').mockReturnValue(true);
    const local = makePortableDto('exec-watched', {
      executionDataDir: join(executionsDir, 'exec-watched'),
      stateFilePath: join(executionsDir, 'exec-watched.json'),
    }) as unknown as PipelineAdvisorSnapshot;
    const run = jest
      .spyOn(advisorService, 'runForExistingExecution')
      .mockResolvedValue(local);
    await expect(handler?.(null, 'exec-watched')).resolves.toEqual({
      success: true,
      data: local,
    });
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: 'exec-watched' }),
    );
    expect(mockDaemonInstruction).not.toHaveBeenCalled();
  });
});

import type * as PipelineWorkerAdapter from '../../canopy-runtime/worker-pipeline-adapter';
import type * as PipelineRuntimeErrors from '@canopy/core-runtime/runtime/errors';
import type * as PipelineReadRoute from '../../lib/daemon-pipeline-read-route';
import type * as PipelineCoreClient from '@canopy/core-client';
import type * as PipelineCoreClientNode from '@canopy/core-client/node';

// CAN-9913: worker.pipeline.execution.get and .list fail closed for main's
// windows on a daemon outage; other callers keep the in-process fallback.
describe('Pipeline execution reads fail closed for windows (CAN-9913)', () => {
  const localGet = jest.fn();
  const localList = jest.fn();
  const getContext = jest.fn();
  const dial = jest.fn();
  const query = jest.fn();
  const isLatched = jest.fn();
  const noteFallback = jest.fn();

  let createWorkerPipelineAdapter: typeof PipelineWorkerAdapter.createWorkerPipelineAdapter;
  let CanopyOperationError: typeof PipelineRuntimeErrors.CanopyOperationError;
  let CanopyClientError: typeof PipelineCoreClient.CanopyClientError;
  let markUnreachable: typeof PipelineIpcConnection.markUnreachable;
  let canopyDaemonRefusalError: typeof PipelineCoreClientNode.canopyDaemonRefusalError;
  let createCanopyDispatcher: typeof PipelineIpcRuntime.createCanopyDispatcher;
  let readRoute: typeof PipelineReadRoute;
  let hostPlatform: typeof PipelineIpcPlatform;

  const view = (executionId: string, startedAt: string): unknown => ({
    execution: { executionId, startedAt },
  });
  const local = { execution: null };
  const localPage = {
    executions: [view('exec-main', '2026-12-16T10:00:00.000Z')],
    nextCursor: null,
  };
  const daemonPage = {
    executions: [view('exec-daemon', '2026-12-16T11:00:00.000Z')],
    nextCursor: null,
  };
  const caller = (
    principalId: string,
    clientInstanceId: string,
    interfaceKind: 'desktop' | 'mcp' = 'desktop',
  ): PipelineProtocolCore.CanopyCallerDescriptor => ({
    principalId,
    clientInstanceId,
    authorityId: 'local-desktop',
    interfaceKind,
    grants: [protocol.WORKER_PIPELINE_GRANTS.read],
  });
  const WINDOWS = [
    caller('local-desktop-user', 'electron-web-contents:7'),
    caller('local-desktop-renderer:main', 'renderer-relay:1'),
  ];
  const OTHERS = [
    caller('remote-device:controller-1', 'remote-bridge:3'),
    caller('local-desktop-user', 'agent-action:list-runs', 'mcp'),
  ];
  const OUTAGES = [
    'latched',
    'host_unavailable',
    'start_failed',
    'connection_lost',
    'lapsed',
    'expired',
  ] as const;
  // The daemon's own workflow host failing under the read: windows only, since
  // other callers get the daemon's typed refusal as before.
  // A shutting-down daemon answers a code-free unavailable (its dispatcher
  // closes before the control-plane socket), and the startup handoff leaves
  // its peer_held / version_skew attach refusals untagged. A read in flight
  // when the shutdown grace lapses is answered `cancelled`, retry never.
  const DAEMON_REFUSALS = [
    'host_spawn',
    'host_lost',
    'shutdown',
    'inflight_shutdown',
    'lease_moved',
    'daemon_deadline',
    'peer_held',
    'version_skew',
  ] as const;
  const WINDOW_OUTAGES = [...OUTAGES, ...DAEMON_REFUSALS] as const;
  const UNAVAILABLE = {
    kind: 'unavailable',
    code: 'worker.pipeline.hostUnavailable',
    message: 'The background service is unavailable. Try again.',
    retry: { kind: 'same_request' },
  };

  /**
   * The daemon's real answer to a read its dispatcher aborts once the shutdown
   * grace lapses (dispatcher.ts shutdown), as the wire carries it to main.
   */
  async function inFlightShutdown(
    name: 'worker.pipeline.execution.get' | 'worker.pipeline.execution.list',
  ): Promise<never> {
    const hang = (): Promise<never> => new Promise(() => undefined);
    const definitions = protocol.WORKER_PIPELINE_QUERY_DEFINITIONS;
    const dispatcher = createCanopyDispatcher({
      profile: 'worker',
      definitions: {
        queries: {
          'worker.pipeline.execution.get':
            definitions['worker.pipeline.execution.get'],
          'worker.pipeline.execution.list':
            definitions['worker.pipeline.execution.list'],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'worker.pipeline.execution.get': hang,
          'worker.pipeline.execution.list': hang,
        },
        instructions: {},
        streams: {},
      },
      shutdownTimeoutMs: 0,
    });
    const options = {
      caller: caller('local-desktop-user', 'electron-main:pipeline-reads'),
      metadata: {},
    };
    const read =
      name === 'worker.pipeline.execution.get'
        ? dispatcher.query(name, { executionId: 'exec-main' }, options)
        : dispatcher.query(name, {}, options);
    void dispatcher.shutdown();
    const error: unknown = await read.then(
      () => new Error('served'),
      (rejection: unknown) => rejection,
    );
    if (!(error instanceof CanopyOperationError)) throw error;
    throw new CanopyClientError(error.payload);
  }

  /** The daemon's own refusal setUp injected last, as the wire carries it. */
  let injected: { payload: unknown } | null = null;

  function setUp(outage: (typeof WINDOW_OUTAGES)[number] | null): void {
    injected = null;
    isLatched.mockReturnValue(outage === 'latched');
    const session = new AbortController();
    if (outage === 'host_unavailable')
      getContext.mockRejectedValueOnce(new Error('no host'));
    if (outage === 'start_failed')
      dial.mockRejectedValueOnce(
        markUnreachable(new Error('dial'), 'start_failed'),
      );
    if (outage === 'connection_lost')
      query.mockImplementationOnce(() => {
        session.abort();
        return Promise.reject(new Error('disconnected'));
      });
    if (outage === 'lapsed')
      query.mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      );
    // Daemon refusals reach the route as the client's wire error class.
    if (outage === 'expired')
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'not_found',
          message: 'The client lease expired.',
          retry: { kind: 'never' },
        }),
      );
    if (outage === 'host_spawn' || outage === 'host_lost')
      query.mockRejectedValueOnce(
        (injected = new CanopyClientError({
          kind: 'unavailable',
          code:
            outage === 'host_spawn'
              ? 'worker.pipeline.hostUnavailable'
              : 'worker.pipeline.hostLost',
          message: 'The background workflow service could not start.',
          retry: { kind: 'never' },
        })),
      );
    if (outage === 'shutdown')
      query.mockRejectedValueOnce(
        (injected = new CanopyClientError({
          kind: 'unavailable',
          message: 'The core is shutting down.',
          retry: { kind: 'same_request' },
        })),
      );
    if (outage === 'inflight_shutdown')
      query.mockImplementationOnce(inFlightShutdown);
    // The control plane fences a read whose lease rebound elsewhere.
    // The daemon ended the read at a deadline the window did not set.
    if (outage === 'daemon_deadline')
      query.mockRejectedValueOnce(
        (injected = new CanopyClientError({
          kind: 'deadline_exceeded',
          message: 'The request deadline passed.',
          retry: { kind: 'same_request' },
        })),
      );
    if (outage === 'lease_moved')
      query.mockRejectedValueOnce(
        (injected = new CanopyClientError({
          kind: 'failed_precondition',
          message: readRoute.LEASE_MOVED_MESSAGE,
          retry: { kind: 'never' },
        })),
      );
    if (outage === 'peer_held' || outage === 'version_skew')
      dial.mockRejectedValueOnce(
        (injected = canopyDaemonRefusalError(
          outage,
          'The background service cannot serve this app.',
        )),
      );
    dial.mockResolvedValue({ client: { signal: session.signal, query } });
  }

  async function run(
    op: 'get' | 'list',
    who: PipelineProtocolCore.CanopyCallerDescriptor,
    signal = new AbortController().signal,
    metadata: { deadlineAt?: string } = {},
  ): Promise<unknown> {
    const adapter = createWorkerPipelineAdapter(() =>
      Promise.resolve(Object.create(null)),
    );
    const context = { requestId: 'req-1', caller: who, metadata, signal };
    return op === 'get'
      ? await adapter.queries['worker.pipeline.execution.get'](
          { executionId: 'exec-main' },
          context,
        )
      : await adapter.queries['worker.pipeline.execution.list']({}, context);
  }

  beforeAll(() => {
    jest.resetModules();
    jest.isolateModules(() => {
      jest.doMock('../../execution-secrets/owner', () => ({
        getDesktopExecutionSecrets: (): object => ({}),
      }));
      const pipelineRuntime = jest.requireActual<object>(
        '@canopy/core-runtime/node/pipeline',
      );
      jest.doMock('@canopy/core-runtime/node/pipeline', () => ({
        ...pipelineRuntime,
        createWorkerPipelineHandlers: (): object => ({
          queries: {
            'worker.pipeline.execution.get': localGet,
            'worker.pipeline.execution.list': localList,
          },
          instructions: {},
          streams: {},
        }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): unknown => getContext(),
        getElectronDaemonConnections: (): object => ({ get: dial }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): object => ({
          isLatched,
          noteFallback,
          setConsumerEnabled: jest.fn(),
        }),
      }));
      // The route never imports the runtime client, so it loads first.
      const route = jest.requireActual<typeof PipelineReadRoute>(
        '../../lib/daemon-pipeline-read-route',
      );
      readRoute = route;
      jest.doMock(
        '../../canopy-runtime/electron-daemon-runtime-client',
        () => ({
          DAEMON_DOMAIN_IDS: { pipelineReads: 'core.pipelines.reads' },
          getDaemonDomainRoute: (): typeof PipelineReadRoute => route,
        }),
      );
      ({ createWorkerPipelineAdapter } = jest.requireActual<
        typeof PipelineWorkerAdapter
      >('../../canopy-runtime/worker-pipeline-adapter'));
      ({ CanopyOperationError } = jest.requireActual<
        typeof PipelineRuntimeErrors
      >('@canopy/core-runtime/runtime/errors'));
      ({ CanopyClientError } = jest.requireActual<typeof PipelineCoreClient>(
        '@canopy/core-client',
      ));
      ({ markUnreachable } = jest.requireActual<typeof PipelineIpcConnection>(
        '../../canopy-runtime/electron-daemon-connection',
      ));
      ({ canopyDaemonRefusalError } = jest.requireActual<
        typeof PipelineCoreClientNode
      >('@canopy/core-client/node'));
      ({ createCanopyDispatcher } = jest.requireActual<
        typeof PipelineIpcRuntime
      >('@canopy/core-runtime'));
      hostPlatform = jest.requireActual<typeof PipelineIpcPlatform>(
        '@canopy/core-platform',
      );
    });
  });

  beforeEach(() => {
    for (const mock of [localGet, localList, getContext, dial, query])
      mock.mockReset();
    noteFallback.mockReset();
    isLatched.mockReset();
    getContext.mockResolvedValue({ authorityId: 'local-desktop' });
    localGet.mockResolvedValue(local);
    localList.mockResolvedValue(localPage);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    jest.dontMock('../../execution-secrets/owner');
    jest.dontMock('@canopy/core-runtime/node/pipeline');
    jest.dontMock('../../canopy-runtime/electron-daemon-access');
    jest.dontMock('../../canopy-runtime/electron-daemon-health');
    jest.dontMock('../../canopy-runtime/electron-daemon-runtime-client');
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'throws unavailable for a window on every outage on %s and reads nothing in process',
    async (os) => {
      jest
        .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue(os);
      for (const op of ['get', 'list'] as const)
        for (const who of WINDOWS)
          for (const outage of WINDOW_OUTAGES) {
            noteFallback.mockClear();
            setUp(outage);
            await expect(run(op, who)).rejects.toHaveProperty(
              'payload',
              UNAVAILABLE,
            );
            expect(localGet).not.toHaveBeenCalled();
            expect(localList).not.toHaveBeenCalled();
            const unreachable =
              outage === 'host_unavailable' ||
              outage === 'start_failed' ||
              outage === 'connection_lost';
            expect(noteFallback.mock.calls).toEqual(
              unreachable ? [['pipelines', outage]] : [],
            );
          }
    },
  );

  it('keeps Remote Control and agent callers on the in-process fallback', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    for (const who of OTHERS)
      for (const outage of OUTAGES) {
        setUp(outage);
        await expect(run('get', who)).resolves.toEqual(local);
        setUp(outage);
        await expect(run('list', who)).resolves.toEqual(localPage);
      }
    expect(localGet).toHaveBeenCalledTimes(OTHERS.length * OUTAGES.length);
    expect(localList).toHaveBeenCalledTimes(OTHERS.length * OUTAGES.length);
  });

  it("passes the daemon's own refusal to Remote Control and agent callers", async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    for (const op of ['get', 'list'] as const)
      for (const who of OTHERS)
        for (const outage of DAEMON_REFUSALS) {
          setUp(outage);
          const refusal: unknown = await run(op, who).then(
            () => null,
            (error: unknown) => error,
          );
          // The daemon's payload unchanged: in flight, the dispatcher's cancel.
          expect(refusal).toHaveProperty(
            'payload',
            injected?.payload ?? {
              kind: 'cancelled',
              message: 'The operation was cancelled.',
              retry: { kind: 'never' },
            },
          );
        }
    expect(localGet).not.toHaveBeenCalled();
  });

  it('matches the lease-moved refusal the control plane sends', async () => {
    // The refusal is code-free, so the route matches its exact text.
    const source = await readFile(
      join(
        __dirname,
        '../../../../../../packages/core-runtime/src/node/daemon/control-plane.ts',
      ),
      'utf8',
    );
    expect(source).toContain(`message: '${readRoute.LEASE_MOVED_MESSAGE}'`);
  });

  it('fails a window closed when the daemon stalls past its wait, leaving shared health alone', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const stalled = (): Promise<never> => new Promise(() => undefined);
    jest.useFakeTimers();
    try {
      for (const op of ['get', 'list'] as const) {
        // A setup stalled before its lease.
        setUp(null);
        noteFallback.mockClear();
        dial.mockImplementationOnce(stalled);
        let answered = expect(run(op, WINDOWS[0])).rejects.toHaveProperty(
          'payload',
          UNAVAILABLE,
        );
        await jest.advanceTimersByTimeAsync(readRoute.WINDOW_DAEMON_WAIT_MS);
        await answered;
        // A read hung on an open session: its own query is cancelled.
        setUp(null);
        let sent: AbortSignal | undefined;
        query.mockImplementationOnce(
          (
            _name: string,
            _params: unknown,
            options: { signal: AbortSignal },
          ) => {
            sent = options.signal;
            return stalled();
          },
        );
        answered = expect(run(op, WINDOWS[0])).rejects.toHaveProperty(
          'payload',
          UNAVAILABLE,
        );
        await jest.advanceTimersByTimeAsync(readRoute.WINDOW_DAEMON_WAIT_MS);
        await answered;
        expect(sent?.aborted).toBe(true);
        expect(noteFallback).not.toHaveBeenCalled();
      }
      // One shared setup: the window gives up at its wait, Remote Control
      // waits on and is served, and the expired window read is never sent.
      setUp(null);
      let open: (session: unknown) => void = () => undefined;
      const opening = new Promise((resolve) => {
        open = resolve;
      });
      dial.mockImplementation(() => opening);
      const asked = query.mock.calls.length;
      const windowAnswer = expect(
        run('get', WINDOWS[0]),
      ).rejects.toHaveProperty('payload', UNAVAILABLE);
      const remote = run('get', OTHERS[0]);
      await jest.advanceTimersByTimeAsync(readRoute.WINDOW_DAEMON_WAIT_MS);
      await windowAnswer;
      const served = {
        execution: view('exec-daemon', '2026-12-16T11:00:00.000Z'),
      };
      query.mockResolvedValueOnce(served);
      open({ client: { signal: new AbortController().signal, query } });
      await expect(remote).resolves.toEqual(served);
      expect(query).toHaveBeenCalledTimes(asked + 1);
      expect(noteFallback).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
    expect(localGet).not.toHaveBeenCalled();
    expect(localList).not.toHaveBeenCalled();
  });

  it.each(['get', 'list'] as const)(
    "ends an expired window %s on the daemon at the window's deadline",
    async (op) => {
      jest
        .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('darwin');
      jest.useFakeTimers();
      const name =
        op === 'get'
          ? 'worker.pipeline.execution.get'
          : 'worker.pipeline.execution.list';
      let handled: AbortSignal | undefined;
      const hang = (
        _params: unknown,
        context: { signal: AbortSignal },
      ): Promise<never> => {
        handled = context.signal;
        return new Promise<never>(() => undefined);
      };
      const definitions = protocol.WORKER_PIPELINE_QUERY_DEFINITIONS;
      const dispatcher = createCanopyDispatcher({
        profile: 'worker',
        definitions: {
          queries: {
            'worker.pipeline.execution.get':
              definitions['worker.pipeline.execution.get'],
            'worker.pipeline.execution.list':
              definitions['worker.pipeline.execution.list'],
          },
          instructions: {},
          streams: {},
        },
        handlers: {
          queries: {
            'worker.pipeline.execution.get': hang,
            'worker.pipeline.execution.list': hang,
          },
          instructions: {},
          streams: {},
        },
        shutdownTimeoutMs: 60_000,
      });
      const daemonCaller = caller(
        'local-desktop-user',
        'electron-main:pipeline-reads',
      );
      try {
        setUp(null);
        // The daemon sees only what crosses the wire: params and `_meta`.
        query.mockImplementationOnce(
          (_name: string, _params: unknown, options: { metadata?: object }) => {
            const sent = {
              caller: daemonCaller,
              metadata: options.metadata ?? {},
            };
            const read =
              name === 'worker.pipeline.execution.get'
                ? dispatcher.query(name, { executionId: 'exec-main' }, sent)
                : dispatcher.query(name, {}, sent);
            return read.catch((error: unknown) => {
              throw error instanceof CanopyOperationError
                ? new CanopyClientError(error.payload)
                : error;
            });
          },
        );
        const answered = expect(run(op, WINDOWS[0])).rejects.toHaveProperty(
          'payload',
          UNAVAILABLE,
        );
        await jest.advanceTimersByTimeAsync(readRoute.WINDOW_DAEMON_WAIT_MS);
        await answered;
        expect(handled?.aborted).toBe(true);
        // Its slot is free: the dispatcher holds no call, so shutdown drains now.
        let drained = false;
        void dispatcher.shutdown().then(() => {
          drained = true;
        });
        await jest.advanceTimersByTimeAsync(0);
        expect(drained).toBe(true);
      } finally {
        jest.useRealTimers();
      }
      expect(localGet).not.toHaveBeenCalled();
      expect(localList).not.toHaveBeenCalled();
    },
  );

  it("sends the daemon a window caller's earlier deadline", async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    const deadlineAt = new Date(Date.now() + 2_000).toISOString();
    for (const op of ['get', 'list'] as const) {
      setUp(null);
      let sent: { metadata?: { deadlineAt?: string } } | undefined;
      query.mockImplementationOnce(
        (
          _name: string,
          _params: unknown,
          options: { metadata?: { deadlineAt?: string } },
        ) => {
          sent = options;
          return Promise.resolve(op === 'get' ? local : daemonPage);
        },
      );
      await run(op, WINDOWS[0], new AbortController().signal, { deadlineAt });
      expect(sent?.metadata?.deadlineAt).toBe(deadlineAt);
    }
  });

  it("keeps a window's own cancel as cancelled and reads nothing in process", async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    const cancelled = {
      kind: 'cancelled',
      message: 'The operation was cancelled.',
      retry: { kind: 'never' },
    } as const;
    for (const op of ['get', 'list'] as const) {
      const own = new AbortController();
      setUp(null);
      // Rejects only once the signal the adapter passed on aborts.
      query.mockImplementationOnce(
        (
          _name: string,
          _params: unknown,
          { signal }: { signal: AbortSignal },
        ) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new CanopyClientError(cancelled)),
            );
            own.abort();
          }),
      );
      await expect(run(op, WINDOWS[0], own.signal)).rejects.toMatchObject({
        payload: cancelled,
      });
    }
    expect(localGet).not.toHaveBeenCalled();
    expect(localList).not.toHaveBeenCalled();
  });

  it('serves a window from the daemon, merges main page and reads a run the daemon lacks in process', async () => {
    jest
      .spyOn(hostPlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    const [ownWindow] = WINDOWS;
    const served = {
      execution: view('exec-daemon', '2026-12-16T11:00:00.000Z'),
    };
    setUp(null);
    query.mockResolvedValueOnce(served);
    await expect(run('get', ownWindow)).resolves.toEqual(served);
    expect(localGet).not.toHaveBeenCalled();

    // Main's page waits for the daemon's: nothing local while it is pending.
    let answer: (page: unknown) => void = () => undefined;
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const asked = query.mock.calls.length;
    const listed = run('list', ownWindow);
    for (let turn = 0; turn < 100 && query.mock.calls.length === asked; turn++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(query).toHaveBeenCalledTimes(asked + 1);
    expect(localList).not.toHaveBeenCalled();
    answer(daemonPage);
    await expect(listed).resolves.toEqual({
      executions: [...daemonPage.executions, ...localPage.executions],
      nextCursor: null,
    });
    expect(localList).toHaveBeenCalledTimes(1);

    query.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'not_found',
        code: 'worker.pipeline.executionNotFound',
        message: 'No such run.',
        retry: { kind: 'never' },
      }),
    );
    await expect(run('get', ownWindow)).resolves.toEqual(local);
    expect(localGet).toHaveBeenCalledTimes(1);

    const refused = {
      kind: 'permission_denied',
      message: 'Refused.',
      retry: { kind: 'never' },
    } as const;
    query.mockRejectedValueOnce(new CanopyOperationError(refused));
    await expect(run('list', ownWindow)).rejects.toMatchObject({
      payload: refused,
    });
    expect(localList).toHaveBeenCalledTimes(1);
  });
});
