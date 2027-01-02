import type * as SealedStorage from '../../pipeline-editor/workflow-sealed-storage';
import log from 'electron-log/main.js';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  pipelineDefinitionChecksum,
  type CorePipelineDefinitionReplayControls,
} from '@canopy/core-runtime/node/pipeline';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import { buildSharedPipelineId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { createRoutedCorePipelineDefinitionAdapter } from '../../canopy-runtime/core-pipeline-definition-adapter';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import {
  getPipelineInstallIntentsDir,
  getPipelineUpsertIntentsDir,
} from '../../lib/paths';
import { readPreferencesEnablementSnapshot } from '../../lib/preferences-store';
import { isRecord } from '../../lib/type-guards';
import {
  getWorkflowChatRegistry,
  type StagedDraftWorkflowCreate,
} from '../../pipeline-editor/workflow-chat-registry';
import { saveDraftEditorPipeline } from '../pipeline-draft-save';
import {
  beginPipelineInstallIntent,
  findUnresolvedCommittedImport,
  isPipelineDefinitionClaimed,
  recoverInterruptedPipelineInstalls,
  sealCommittedImportReceipt,
} from '../pipeline-install-intents';
import {
  getPipelineUpsertIntentStore,
  sha256HexOf,
} from '../pipeline-upsert-intents';
import {
  setUpDaemonStoreDefinitionRoute,
  type DaemonStoreDefinitionRoute,
} from './fixtures/daemon-store-definition-route';

const DEFINITION_ID = 'recovered-workflow';
const DRAFT_KEY = 'draft-1';
const CALLER_KEY = 'a'.repeat(64);
const FINGERPRINT = 'b'.repeat(64);
const COMMIT_TOKEN = 'commit-token-1';
const REMOTE_ID = 'remote-1';
const OWNER = PERSONAL_WORKSPACE_CONTEXT;
const TEXT =
  'name: Recovered\non: dispatch\njobs:\n  run:\n    steps:\n      - run: echo recovered\n';
const CHECKSUM = pipelineDefinitionChecksum(TEXT);
const OTHER_DRAFT_KEY = 'draft-2';
const SHARED_REMOTE_ID = buildSharedPipelineId(
  CANOPY_CLOUD_SERVER_ID,
  REMOTE_ID,
);

let root: string;
let daemon: DaemonStoreDefinitionRoute;
let replays: CorePipelineDefinitionReplayControls;

function startWith(controls: CorePipelineDefinitionReplayControls): void {
  setDesktopCanopyRuntime({
    pipelineDefinitionReplays: controls,
  } as unknown as DesktopCanopyDispatcher);
}

const daemonAway = (): CorePipelineDefinitionReplayControls => ({
  ...replays,
  recordRecoveredReceipt: () =>
    Promise.reject(new Error('The background service is away.')),
});

function storeWorkflow(): void {
  const written = daemon.store().writeStoredPipeline(
    {
      id: DEFINITION_ID,
      name: 'Recovered',
      description: '',
      icon: '',
      content: parsePipelineText(TEXT),
      rawContent: TEXT,
    },
    {
      createId: DEFINITION_ID,
      commitMarker: {
        commitToken: COMMIT_TOKEN,
        requestFingerprint: FINGERPRINT,
      },
    },
  );
  if (!written.ok) throw new Error(written.message);
}

async function openDraft(draftKey: string): Promise<void> {
  await getWorkflowChatRegistry().resolveOrCreateWorkflowChatScope(
    { kind: 'draft', draftKey },
    OWNER,
  );
}

async function stageDraft(staged: StagedDraftWorkflowCreate): Promise<void> {
  await openDraft(DRAFT_KEY);
  await getWorkflowChatRegistry().stageDraftWorkflowCreate(
    DRAFT_KEY,
    OWNER,
    staged,
  );
}

const draftState = (): ReturnType<
  ReturnType<typeof getWorkflowChatRegistry>['getDraftWorkflowState']
> => getWorkflowChatRegistry().getDraftWorkflowState(DRAFT_KEY, OWNER);

async function interruptedImport(
  remoteDefinitionId: string = REMOTE_ID,
): Promise<void> {
  await stageDraft({
    createIdempotencyKey: 'create-1',
    callerKey: CALLER_KEY,
    kind: 'import',
    stagedPayload: {
      remoteDefinitionId,
      expectedRemoteVersion: '1',
    },
    requestFingerprint: FINGERPRINT,
    expectedRemoteVersion: '1',
  });
  const intent = await beginPipelineInstallIntent('shared');
  await intent.noteDefinition({
    definitionId: DEFINITION_ID,
    change: 'created',
    contentHash: hashPipelinePackageYaml(TEXT),
  });
  storeWorkflow();
  await intent.finish(
    [{ definitionId: DEFINITION_ID, revision: 1 }],
    undefined,
    await sealCommittedImportReceipt(intent.id, {
      version: 1,
      draftKey: DRAFT_KEY,
      callerKey: CALLER_KEY,
      createIdempotencyKey: 'create-1',
      requestFingerprint: FINGERPRINT,
      definitionId: DEFINITION_ID,
      revision: 1,
      checksum: CHECKSUM,
      enabled: true,
      owner: serializeWorkspaceContext(OWNER),
      remoteDefinitionId,
      remoteVersion: '1',
    }),
    { deferCommitReceiptFinalization: true },
  );
}

async function interruptedSave(): Promise<void> {
  await stageDraft({
    createIdempotencyKey: 'create-1',
    callerKey: CALLER_KEY,
    kind: 'upsert',
    stagedPayload: { definitionId: DEFINITION_ID },
    requestFingerprint: FINGERPRINT,
  });
  const preferences = await readPreferencesEnablementSnapshot();
  if (preferences.status === 'unreadable')
    throw new Error('The preferences are unreadable.');
  await getPipelineUpsertIntentStore().writeIntent({
    version: 1,
    callerKey: CALLER_KEY,
    idempotencyKey: 'create-1',
    requestFingerprint: FINGERPRINT,
    kind: 'create',
    definitionId: DEFINITION_ID,
    draftKey: DRAFT_KEY,
    owner: serializeWorkspaceContext(OWNER),
    baseRevision: null,
    targetRevision: 1,
    commitToken: COMMIT_TOKEN,
    contentSha256: sha256HexOf(TEXT),
    checksum: CHECKSUM,
    previousBytes: null,
    previousEnabled: true,
    expectedPreferences: {
      existed: preferences.status === 'ok',
      generation: preferences.generation,
      lastEnablementAwareGeneration: preferences.lastEnablementAwareGeneration,
    },
    createdAt: '2026-12-25T00:00:00.000Z',
  });
  storeWorkflow();
}

const importRecords = (): string[] =>
  readdirSync(getPipelineInstallIntentsDir()).filter((name) =>
    name.endsWith('.json'),
  );

function damageReceipt(): string {
  const file = join(getPipelineInstallIntentsDir(), importRecords()[0]);
  const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isRecord(record) || typeof record.commitReceiptCiphertext !== 'string')
    throw new Error('The import record has no receipt.');
  const envelope = Buffer.from(record.commitReceiptCiphertext, 'base64');
  envelope[envelope.length - 1] ^= 1;
  const commitReceiptCiphertext = envelope.toString('base64');
  writeFileSync(
    file,
    JSON.stringify({
      ...record,
      commitReceiptCiphertext,
      subscription: {
        localId: DEFINITION_ID,
        remoteId: REMOTE_ID,
        sourceKind: 'shared',
        contentHash: '1',
      },
    }),
  );
  return commitReceiptCiphertext;
}

const saveRecord = (callerKey: string): string =>
  join(getPipelineUpsertIntentsDir(), `${callerKey}.cwfenc`);

function damageSaveRecord(): Buffer {
  const envelope = readFileSync(saveRecord(CALLER_KEY));
  envelope[envelope.length - 1] ^= 1;
  writeFileSync(saveRecord(CALLER_KEY), envelope);
  return envelope;
}

const setAsideRecords = (): string[] =>
  readdirSync(getPipelineInstallIntentsDir()).filter((name) =>
    name.endsWith('.json.unopenable'),
  );

async function whileKeyStoreIsLocked(run: () => Promise<void>): Promise<void> {
  const sealed = jest.requireMock<typeof SealedStorage>(
    '../../pipeline-editor/workflow-sealed-storage',
  );
  const unlocked = sealed.getWorkflowSealedStorage();
  const locked = jest
    .spyOn(sealed, 'getWorkflowSealedStorage')
    .mockReturnValue({
      seal: (purpose, aad, plaintext): Promise<Buffer> =>
        unlocked.seal(purpose, aad, plaintext),
      open: (): Promise<Buffer> =>
        Promise.reject(
          new sealed.WorkflowSealedStorageError('secure_storage_unavailable'),
        ),
    });
  try {
    await run();
  } finally {
    locked.mockRestore();
  }
}

const saveDraft = (
  draftKey: string,
): ReturnType<typeof saveDraftEditorPipeline> =>
  saveDraftEditorPipeline({
    input: {
      draftKey,
      name: 'Recovered',
      description: '',
      icon: '',
      content: parsePipelineText(TEXT),
      rawContent: TEXT,
    },
    newPipelineOwner: serializeWorkspaceContext(OWNER),
    callbacks: {
      recordUserSave: () => Promise.resolve(),
      checkScheduleRefusal: () => Promise.resolve(null),
      afterExistingPipelineSaved: () => Promise.resolve(),
      authorOfSave: () => ({ author: null }),
      withCrudTelemetry: (_action, _hasPipelineId, run) => run(),
    },
  });

const PROMOTED = {
  kind: 'promoted',
  promotedDefinitionId: DEFINITION_ID,
  promotedRevision: 1,
};

const RECEIPT = {
  status: 'found',
  fingerprint: FINGERPRINT,
  receipt: { definitionId: DEFINITION_ID, revision: 1, checksum: CHECKSUM },
};

export function registerCommittedDraftRecoverySuite(): void {
  describe('a draft whose workflow was committed before the app stopped, on a daemon that holds the definitions', () => {
    const previousDataDir = process.env.CANOPY_DATA_DIR;

    beforeEach(() => {
      root = realpathSync(
        mkdtempSync(join(tmpdir(), 'committed-draft-recovery-')),
      );
      process.env.CANOPY_DATA_DIR = root;
      daemon = setUpDaemonStoreDefinitionRoute({ receiptOwner: true });
      replays = createRoutedCorePipelineDefinitionAdapter({
        route: daemon.route,
        writeRoute: () => null,
      }).replays;
    });

    afterEach(async () => {
      setDesktopCanopyRuntime(null);
      await daemon.tearDown();
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });

    it('is promoted and receipted when an interrupted import recovers', async () => {
      await interruptedImport();
      expect(await draftState()).toMatchObject({ kind: 'staged' });

      startWith(replays);
      await recoverInterruptedPipelineInstalls();

      expect(await draftState()).toMatchObject(PROMOTED);
      expect(
        await replays.getReceipt('core.pipeline.definition.import', CALLER_KEY),
      ).toMatchObject(RECEIPT);
      expect(importRecords()).toEqual([]);
    });

    it('keeps an import for the next recovery while the daemon is away, without claiming the workflow', async () => {
      await interruptedImport();

      startWith(daemonAway());
      await recoverInterruptedPipelineInstalls();

      expect(await draftState()).toMatchObject({ kind: 'staged' });
      expect(importRecords()).toHaveLength(1);
      expect(isPipelineDefinitionClaimed(DEFINITION_ID)).toBe(false);

      startWith(replays);
      await recoverInterruptedPipelineInstalls();

      expect(await draftState()).toMatchObject(PROMOTED);
      expect(importRecords()).toEqual([]);
    });

    it('is promoted and receipted when an interrupted save recovers', async () => {
      await interruptedSave();

      startWith(daemonAway());
      expect(
        await getPipelineUpsertIntentStore().recoverIntent(CALLER_KEY),
      ).toMatchObject({ kind: 'unresolved', reason: 'replay_unconfirmed' });
      expect(await draftState()).toMatchObject({ kind: 'staged' });

      startWith(replays);
      expect(
        await getPipelineUpsertIntentStore().recoverIntent(CALLER_KEY),
      ).toMatchObject({ kind: 'committed', definitionId: DEFINITION_ID });

      expect(await draftState()).toMatchObject(PROMOTED);
      expect(
        await replays.getReceipt('core.pipeline.definition.upsert', CALLER_KEY),
      ).toMatchObject(RECEIPT);
      expect(readdirSync(getPipelineUpsertIntentsDir())).toEqual([]);
    });

    describe('a save record that cannot be opened', () => {
      it.each([
        ['fails authentication', damageSaveRecord],
        [
          'is not a sealed record',
          (): Buffer => {
            const bytes = Buffer.from('not a sealed record');
            writeFileSync(saveRecord(CALLER_KEY), bytes);
            return bytes;
          },
        ],
      ])(
        'lets an unrelated draft save, but not its own, when it %s',
        async (_reason, damage) => {
          await openDraft(OTHER_DRAFT_KEY);
          await interruptedSave();
          const kept = damage();
          startWith(replays);

          expect(await saveDraft(OTHER_DRAFT_KEY)).toMatchObject({
            success: true,
          });
          expect(await saveDraft(DRAFT_KEY)).toMatchObject({
            success: false,
            outcome: 'unknown',
          });

          expect(await draftState()).toMatchObject({ kind: 'staged' });
          expect(readFileSync(saveRecord(CALLER_KEY))).toEqual(kept);
        },
      );

      it('refuses every draft while the key store is locked, then recovers', async () => {
        await openDraft(OTHER_DRAFT_KEY);
        await interruptedSave();
        startWith(replays);
        const findForOtherDraft = (): ReturnType<
          ReturnType<
            typeof getPipelineUpsertIntentStore
          >['findUnresolvedIntent']
        > =>
          getPipelineUpsertIntentStore().findUnresolvedIntent({
            draftKey: OTHER_DRAFT_KEY,
            owner: serializeWorkspaceContext(OWNER),
          });

        await whileKeyStoreIsLocked(async () => {
          expect(await findForOtherDraft()).toMatchObject({
            callerKey: CALLER_KEY,
            unreadable: true,
          });
        });

        expect(await findForOtherDraft()).toBeNull();
        expect(
          await getPipelineUpsertIntentStore().recoverIntent(CALLER_KEY),
        ).toMatchObject({ kind: 'committed', definitionId: DEFINITION_ID });
        expect(await draftState()).toMatchObject(PROMOTED);
      });
    });

    describe('a committed import whose receipt cannot be opened', () => {
      it('is set aside with its cause logged, and its workflow is not claimed', async () => {
        await interruptedImport(SHARED_REMOTE_ID);
        const ciphertext = damageReceipt();
        const warn = jest
          .spyOn(log, 'warn')
          .mockImplementation(() => undefined);

        try {
          startWith(replays);
          await recoverInterruptedPipelineInstalls();

          expect(importRecords()).toEqual([]);
          const [kept, ...others] = setAsideRecords();
          expect(others).toEqual([]);
          expect(
            JSON.parse(
              readFileSync(join(getPipelineInstallIntentsDir(), kept), 'utf8'),
            ),
          ).toMatchObject({ commitReceiptCiphertext: ciphertext });
          expect(isPipelineDefinitionClaimed(DEFINITION_ID)).toBe(false);
          expect(await draftState()).toMatchObject({ kind: 'staged' });
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('Kept a committed import'),
            {
              intentId: kept.slice(0, -'.json.unopenable'.length),
              reason: 'receipt_unopenable',
              cause: {
                name: 'WorkflowSealedStorageError',
                message:
                  'Workflow sealed storage failed: authentication_failed',
                code: 'authentication_failed',
              },
            },
          );

          await recoverInterruptedPipelineInstalls();
          expect(setAsideRecords()).toEqual([kept]);
        } finally {
          warn.mockRestore();
        }
      });

      it('lets an unrelated draft save, but not the draft it was importing', async () => {
        await openDraft(OTHER_DRAFT_KEY);
        await interruptedImport(SHARED_REMOTE_ID);
        damageReceipt();
        startWith(replays);
        await recoverInterruptedPipelineInstalls();
        await recoverInterruptedPipelineInstalls();

        expect(await saveDraft(OTHER_DRAFT_KEY)).toMatchObject({
          success: true,
        });
        expect(
          await getWorkflowChatRegistry().getDraftWorkflowState(
            OTHER_DRAFT_KEY,
            OWNER,
          ),
        ).toMatchObject({ kind: 'promoted' });

        expect(await saveDraft(DRAFT_KEY)).toMatchObject({
          success: false,
          outcome: 'unknown',
        });
        expect(await draftState()).toMatchObject({ kind: 'staged' });
      });

      it('is retried, not set aside, while the key store is locked', async () => {
        await interruptedImport();
        startWith(replays);

        await whileKeyStoreIsLocked(async () => {
          await recoverInterruptedPipelineInstalls();

          expect(importRecords()).toHaveLength(1);
          expect(setAsideRecords()).toEqual([]);
          expect(isPipelineDefinitionClaimed(DEFINITION_ID)).toBe(false);
          expect(
            await findUnresolvedCommittedImport({
              draftKey: OTHER_DRAFT_KEY,
              owner: serializeWorkspaceContext(OWNER),
            }),
          ).toMatchObject({ unreadable: true });
        });

        await recoverInterruptedPipelineInstalls();

        expect(await draftState()).toMatchObject(PROMOTED);
        expect(importRecords()).toEqual([]);
      });
    });
  });
}
