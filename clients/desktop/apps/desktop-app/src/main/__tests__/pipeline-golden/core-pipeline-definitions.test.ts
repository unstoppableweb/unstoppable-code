// CAN-4139: core pipeline definition reads on the desktop dispatcher match
// the legacy readers of every source in the CAN-5061 golden world.
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  createCorePipelineDefinitionHandlers,
  createPipelineDefinitionService,
  createPipelineDefinitionReplayStore as createPortableReplayStore,
  pipelineDefinitionChecksum,
  pipelineDefinitionError,
  pipelineDefinitionReplayKey,
  pipelineDefinitionRequestFingerprint,
  PipelineDefinitionResumableWrite,
  type CorePipelineDefinitionHandlers,
  type PipelineDefinitionReplayLedger,
  type PipelineDefinitionReplayStore,
  type PipelineDefinitionService,
  type PipelineDefinitionSourceDocument,
} from '@canopy/core-runtime/node/pipeline';
import { createPipelineDefinitionReplaySidecar } from '../../pipelines/pipeline-replay-sidecar';
import { unusedPipelineDefinitionMethods } from './harness';
import {
  expectedEnablementGenerationFromSnapshot,
  isPreferencesEnablementChainUnbroken,
} from '@canopy/core-runtime/node/preferences';
import {
  inspectStoredPipelineDocument,
  restoreStoredPipelineDocumentBytesIfRevision,
  writeStoredPipeline,
} from '@canopy/execution-engine/pipelines/store';
import {
  getPipelineUpsertIntentsDir,
  getPreferencesFilePath,
} from '../../lib/paths';
import {
  readPreferencesEnablementSnapshot,
  readPreferencesFile,
  registerPipelineEnablementChangeObserver,
  updatePreferencesFile,
} from '../../lib/preferences-store';
import { assertWorkflowDataPathReadable } from '../../pipeline-editor/workflow-scope-access';
import {
  createWorkflowChatRegistry,
  type WorkflowChatRegistry,
} from '../../pipeline-editor/workflow-chat-registry';
import { createWorkflowSealedStorage } from '../../pipeline-editor/workflow-sealed-storage';
import {
  recordPipelineEnabled,
  recordPipelineEnabledIfUnbroken,
} from '../../pipelines/pipeline-enablement-commit';
import {
  confirmCommittedUserPipelineOwnerDurable,
  readPipelineLocalMetadata,
  recordPrecommitUserPipelineOwnerDurable,
  withRequiredUserPipelineMarker,
} from '../../pipelines/pipeline-local-metadata-store';
import {
  createPipelineUpsertIntentStore,
  sha256HexOf,
} from '../../pipelines/pipeline-upsert-intents';
import {
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_DEFINITION_IMPORT_GRANTS,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelineDefinition,
  type PipelineDefinitionDuplicateResult,
  type PipelineDefinitionListResult,
  type PipelineDefinitionUpsertParams,
} from '@canopy/protocol/canopy-core';
import {
  GOLDEN_BUNDLED_PIPELINE_ID,
  GOLDEN_INVALID_PIPELINE_YAML,
} from '@canopy/execution-engine/node/pipelines/__tests__/golden-fixtures';
import {
  deleteStoredPipeline,
  getStoredPipelineText,
  listStoredPipelines,
  pipelineDefinitionStore,
  updateStoredPipeline,
} from '@canopy/execution-engine/pipelines/store';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import * as atomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import {
  getUserPipelineIndexPath,
  getUserPipelinesDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  desktopPipelineDefinitionWriter,
  installSharedPipeline,
  sharedPipelineReadError,
  sharedPipelineRows,
  withPipelineImportBoundaryContext,
  withPipelineUpsertBoundaryContext,
} from '../../pipelines/core-pipeline-definition-sources';
import {
  getPipelineDefinitionReplaySidecarFilePath,
  getPipelineDefinitionReplaysFilePath,
  getPipelineLocalMetadataFilePath,
  getProjectPipelineShareLinksFilePath,
  getWorktreeDir,
} from '../../lib/paths';
import { isWorkflowSealedEnvelope } from '../../pipeline-editor/workflow-sealed-storage';
import { writeProjectPipelineRemoteMetadata } from '../../pipelines/pipeline-service';
import * as resourceLanes from '../../pipelines/resource-lanes';
import * as packageService from '../../pipelines/pipeline-package-service';
import * as installContext from '../../pipelines/pipeline-install-context';
import * as ownerPolicy from '../../pipelines/pipeline-owner-policy';
import * as sidebarItems from '../../lib/sidebar-items';
import * as normalizeModule from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { createCorePipelineDefinitionAdapter } from '../../canopy-runtime/core-pipeline-definition-adapter';
import { desktopPipelineDefinitionHost } from '../../canopy-runtime/core-pipeline-definition-adapter';
import { createPipelineDefinitionReplayStore } from '../../pipelines/pipeline-definition-replay-store';
import {
  listPipelinePackageInstalls,
  removePipelinePackageInstall,
  upsertPipelinePackageInstall,
} from '../../pipelines/pipeline-package-install-store';
import { getPipelinePackageInstallStorePath } from '../../lib/paths';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import {
  createPipelineGoldenWorld,
  GOLDEN_CURATED_KEY,
  GOLDEN_PROJECT_PIPELINE_ID,
  GOLDEN_SHARED_REMOTE_ID,
  GOLDEN_SHARED_YAML,
  GOLDEN_CURATED_YAML,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  type GoldenWorld,
} from './world';

jest.setTimeout(120_000);

let world: GoldenWorld;

beforeAll(async () => {
  world = await createPipelineGoldenWorld();
});

afterAll(async () => {
  await world.dispose();
});

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'golden',
  authorityId: 'local-desktop',
  interfaceKind: 'test',
  grants: [PIPELINE_GRANTS.read],
};
const scope = {
  workspaceId: GOLDEN_WORKSPACE_ID,
  worktreeId: GOLDEN_WORKTREE_ID,
};

function dispatcher(): CanopyDispatcher<
  typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  Record<never, never>,
  Record<never, never>
> {
  const adapter = createCorePipelineDefinitionAdapter();
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: { queries: adapter.queries, instructions: {}, streams: {} },
  });
}

describe('core pipeline definitions on the desktop', () => {
  it('lists every source in core order, matching the legacy readers', async () => {
    const result = await dispatcher().query(
      'core.pipeline.definition.list',
      { scope },
      { caller },
    );
    const stored = listStoredPipelines().data ?? [];
    expect(result.unavailableSources).toEqual([]);
    expect(
      result.items.map((item) => [item.source, item.definitionId]),
    ).toEqual([
      ...stored
        .filter((info) => info.source === 'bundled')
        .map((info) => ['bundled', info.id]),
      ...stored
        .filter((info) => info.source === 'user')
        .map((info) => ['user', info.id]),
      ['project', GOLDEN_PROJECT_PIPELINE_ID],
      ['curated', `curated:${GOLDEN_CURATED_KEY}`],
      ...result.items
        .filter((item) => item.source === 'shared')
        .map((item) => ['shared', item.definitionId]),
    ]);
    expect(
      result.items.some(
        (item) =>
          item.definitionId ===
          `shared:canopy-cloud:${GOLDEN_SHARED_REMOTE_ID}`,
      ),
    ).toBe(true);
  });

  it('reads each source document as its legacy reader does', async () => {
    const get = async (definitionId: string): Promise<PipelineDefinition> =>
      (
        await dispatcher().query(
          'core.pipeline.definition.get',
          { definitionId, scope },
          { caller },
        )
      ).definition;
    const user = await get(world.userPipelineId);
    expect(user.source).toBe('user');
    expect(user.document).toBe(
      getStoredPipelineText(world.userPipelineId).data,
    );
    const bundled = await get(GOLDEN_BUNDLED_PIPELINE_ID);
    expect(bundled).toMatchObject({ source: 'bundled', readonly: true });
    expect(bundled.document).toBe(
      getStoredPipelineText(GOLDEN_BUNDLED_PIPELINE_ID).data,
    );
    const project = await get(GOLDEN_PROJECT_PIPELINE_ID);
    expect(project.source).toBe('project');
    expect(project.document).toBe(
      readFileSync(
        `${world.worktreePath}/.canopy/pipelines/golden-project.yaml`,
        'utf8',
      ),
    );
    const curated = await get(`curated:${GOLDEN_CURATED_KEY}`);
    expect(curated).toMatchObject({ source: 'curated', readonly: true });
    expect(curated.normalized).toMatchObject({
      name: parsePipelineText(GOLDEN_CURATED_YAML).name,
    });
    expect(
      (await get(`shared:canopy-cloud:${GOLDEN_SHARED_REMOTE_ID}`)).document,
    ).toBe(GOLDEN_SHARED_YAML);
  });

  it('refuses a missing definition and a project id without a worktree', async () => {
    await expect(
      dispatcher().query(
        'core.pipeline.definition.get',
        { definitionId: 'missing-pipeline' },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: {
        code: 'core.pipeline.definitionNotFound',
        message: 'Workflow not found: missing-pipeline',
      },
    });
    await expect(
      dispatcher().query(
        'core.pipeline.definition.get',
        { definitionId: GOLDEN_PROJECT_PIPELINE_ID },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.scopeInvalid' },
    });
  });

  it('answers a missing curated or shared workflow as not found with its message', async () => {
    await expect(
      dispatcher().query(
        'core.pipeline.definition.get',
        { definitionId: 'curated:missing-curated' },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.pipeline.definitionNotFound',
        message:
          'This curated workflow is no longer available. Refresh the workflow list.',
      },
    });
    await expect(
      dispatcher().query(
        'core.pipeline.definition.get',
        { definitionId: 'shared:canopy-cloud:shared-missing' },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.pipeline.definitionNotFound',
        message: 'HTTP 404: Not found',
      },
    });
  });

  it('lists and reads only shares a definition id can address', async () => {
    expect(
      sharedPipelineRows([
        { id: GOLDEN_SHARED_REMOTE_ID },
        { id: 'bad:id' },
        { id: 'has/slash' },
        { id: 'x'.repeat(129) },
      ]).map((row) => row.id),
    ).toEqual([GOLDEN_SHARED_REMOTE_ID]);
    await expect(
      dispatcher().query(
        'core.pipeline.definition.get',
        { definitionId: `shared:canopy-cloud:${'x'.repeat(129)}` },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.definitionNotFound' },
    });
  });

  it('keeps a resource-context refusal of a share typed', () => {
    const refusal = new Error('Workflow unavailable (context-mismatch)');
    expect(sharedPipelineReadError(refusal)).toMatchObject({
      code: 'core.pipeline.contextMismatch',
      message: refusal.message,
    });
    const outage = new Error('socket hang up');
    expect(sharedPipelineReadError(outage)).toBe(outage);
  });

  it('reads curated bytes that match the listed content hash', async () => {
    const result = await dispatcher().query(
      'core.pipeline.definition.list',
      { sources: ['curated'] },
      { caller },
    );
    const listed = result.items[0].checksum;
    expect(listed).toMatch(/^sha256:[a-f0-9]{64}$/);
    const { definition } = await dispatcher().query(
      'core.pipeline.definition.get',
      { definitionId: result.items[0].definitionId },
      { caller },
    );
    expect(definition.document).toBe(GOLDEN_CURATED_YAML);
    expect(definition.checksum).toBe(listed);
    expect(
      `sha256:${createHash('sha256').update(definition.document).digest('hex')}`,
    ).toBe(listed);
  });

  it('fails closed on user definitions while saved owners are unreadable, and only then', async () => {
    const metadata = getPipelineLocalMetadataFilePath();
    const saved = existsSync(metadata) ? readFileSync(metadata) : undefined;
    writeFileSync(metadata, '{ not json');
    try {
      await expect(
        dispatcher().query(
          'core.pipeline.definition.get',
          { definitionId: world.userPipelineId },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.pipeline.contextMismatch' },
      });
      // A listing leaves out the user definitions it cannot attribute
      // (CAN-5368) rather than failing the bundled ones with them.
      expect(
        (
          await dispatcher().query(
            'core.pipeline.definition.list',
            { sources: ['user'] },
            { caller },
          )
        ).items,
      ).toEqual([]);
      // Without organization contexts the saved owner is never read.
      const contexts = jest
        .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
        .mockReturnValue(false);
      try {
        const listed = await dispatcher().query(
          'core.pipeline.definition.list',
          { sources: ['user'] },
          { caller },
        );
        expect(listed.items.map((item) => item.definitionId)).toContain(
          world.userPipelineId,
        );
        expect(listed.items.every((item) => item.owner === null)).toBe(true);
      } finally {
        contexts.mockRestore();
      }
      expect(
        (
          await dispatcher().query(
            'core.pipeline.definition.get',
            { definitionId: GOLDEN_BUNDLED_PIPELINE_ID },
            { caller },
          )
        ).definition.owner,
      ).toBeNull();
      const bundledOnly = await dispatcher().query(
        'core.pipeline.definition.list',
        { sources: ['bundled'] },
        { caller },
      );
      expect(bundledOnly.items.map((item) => item.definitionId)).toContain(
        GOLDEN_BUNDLED_PIPELINE_ID,
      );
    } finally {
      if (saved) writeFileSync(metadata, saved);
      else rmSync(metadata);
    }
  });

  it('never lists or reads a project definition linked from outside the checkout', async () => {
    const outside = join(world.root, 'outside-pipelines');
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      join(outside, 'escaped.yaml'),
      readFileSync(
        `${world.worktreePath}/.canopy/pipelines/golden-project.yaml`,
        'utf8',
      ).replace(/name: .*/, 'name: Escaped'),
    );
    const link = `${world.worktreePath}/.canopy/pipelines/escaped.yaml`;
    symlinkSync(join(outside, 'escaped.yaml'), link);
    try {
      const listed = await dispatcher().query(
        'core.pipeline.definition.list',
        { scope, sources: ['project'] },
        { caller },
      );
      expect(listed.items.map((item) => item.definitionId)).toEqual([
        GOLDEN_PROJECT_PIPELINE_ID,
      ]);
      await expect(
        dispatcher().query(
          'core.pipeline.definition.get',
          { definitionId: 'project--escaped.yaml', scope },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.pipeline.definitionNotFound' },
      });
    } finally {
      rmSync(link);
    }
  });

  it('lists project definitions within the unattended bounds when asked, and names a checkout that exceeds them unavailable (CAN-965)', async () => {
    const list = (
      projectDiscovery?: 'bounded',
    ): Promise<PipelineDefinitionListResult> =>
      dispatcher().query(
        'core.pipeline.definition.list',
        {
          scope,
          sources: ['project'],
          limit: 500,
          ...(projectDiscovery ? { projectDiscovery } : {}),
        },
        { caller },
      );
    // A bounded listing never projects the sidebar, whose reads may persist
    // cleanup or prepare checkouts: it resolves the checkout from the
    // project's own records.
    // Nor does it normalize documents, whose static matrices would expand:
    // a listing validates only the declared scopes.
    const sidebarRead = jest.spyOn(sidebarItems, 'readAllSidebarItems');
    const normalize = jest.spyOn(normalizeModule, 'normalizePipeline');
    const bounded = await list('bounded');
    expect(sidebarRead).not.toHaveBeenCalled();
    expect(normalize).not.toHaveBeenCalled();
    sidebarRead.mockRestore();
    normalize.mockRestore();
    expect(bounded.unavailableSources).toEqual([]);
    expect(bounded.items.map((item) => item.definitionId)).toEqual([
      GOLDEN_PROJECT_PIPELINE_ID,
    ]);

    // The owner can change while the checkout is read: rows are returned
    // only if it can still see the project afterwards.
    const changed = jest
      .spyOn(installContext, 'projectPipelinesVisible')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    try {
      expect((await list('bounded')).items).toEqual([]);
    } finally {
      changed.mockRestore();
    }

    // More files than an unattended scan reads: the bounded listing names
    // the source unavailable instead of listing part of it, and the
    // ordinary listing still reads every file.
    const pipelinesDir = `${world.worktreePath}/.canopy/pipelines`;
    const extra = Array.from(
      { length: 200 },
      (_, index) =>
        `${pipelinesDir}/bulk-${String(index).padStart(3, '0')}.yaml`,
    );
    const template = readFileSync(
      `${pipelinesDir}/golden-project.yaml`,
      'utf8',
    );
    for (const file of extra) writeFileSync(file, template);
    try {
      const cut = await list('bounded');
      expect(cut.unavailableSources).toEqual(['project']);
      expect(cut.items).toEqual([]);

      // An owner that loses the project mid-scan is never told it was cut.
      const lost = jest
        .spyOn(installContext, 'projectPipelinesVisible')
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      try {
        const hidden = await list('bounded');
        expect(hidden.unavailableSources).toEqual([]);
        expect(hidden.items).toEqual([]);
      } finally {
        lost.mockRestore();
      }
      const full = await list();
      expect(full.unavailableSources).toEqual([]);
      expect(full.items).toHaveLength(extra.length + 1);

      // A project the selected owner can't see lists nothing and is not
      // read, so a bounded listing never discloses that it is over a bound.
      const hidden = jest
        .spyOn(installContext, 'projectPipelinesVisible')
        .mockResolvedValue(false);
      try {
        const invisible = await list('bounded');
        expect(invisible.unavailableSources).toEqual([]);
        expect(invisible.items).toEqual([]);
      } finally {
        hidden.mockRestore();
      }
    } finally {
      for (const file of extra) rmSync(file);
    }
  });

  it('never reads a bounded checkout that is a link out of its project (CAN-965)', async () => {
    // A link at a worktree's path (one a worktree join leaves behind, say)
    // may point at another workspace's checkout: a bounded listing refuses
    // it rather than list that checkout's pipelines.
    const linked = getWorktreeDir(GOLDEN_WORKSPACE_ID, 'linked-worktree');
    symlinkSync(world.worktreePath, linked);
    try {
      const listed = await dispatcher().query(
        'core.pipeline.definition.list',
        {
          scope: {
            workspaceId: GOLDEN_WORKSPACE_ID,
            worktreeId: 'linked-worktree',
          },
          sources: ['project'],
          projectDiscovery: 'bounded',
        },
        { caller },
      );
      expect(listed.items).toEqual([]);
      expect(listed.unavailableSources).toEqual(['project']);
    } finally {
      rmSync(linked);
    }
  });

  it('writes nothing for a bounded listing, not even a share-link move a symlink would cause (CAN-965)', async () => {
    const pipelinesDir = `${world.worktreePath}/.canopy/pipelines`;
    const published = `${pipelinesDir}/golden-project.yaml`;
    const linksFile = getProjectPipelineShareLinksFilePath();
    const savedLinks = existsSync(linksFile)
      ? readFileSync(linksFile)
      : undefined;
    expect(
      writeProjectPipelineRemoteMetadata(published, {
        remoteId: 'remote-can-965',
        contentHash: 'hash-can-965',
        shareScope: 'team',
        sharedAt: '2026-11-19T12:00:00.000Z',
      }),
    ).toEqual({ success: true });
    // Same file identity under a name discovery visits first: reconciliation
    // would read it as a rename and move the published binding to it.
    const alias = `${pipelinesDir}/alias.yaml`;
    symlinkSync(published, alias);
    const before = readFileSync(linksFile, 'utf8');
    try {
      const listed = await dispatcher().query(
        'core.pipeline.definition.list',
        { scope, sources: ['project'], projectDiscovery: 'bounded' },
        { caller },
      );
      expect(listed.unavailableSources).toEqual([]);
      expect(readFileSync(linksFile, 'utf8')).toBe(before);
    } finally {
      rmSync(alias);
      if (savedLinks) writeFileSync(linksFile, savedLinks);
      else rmSync(linksFile);
    }
  });

  it('validates without saving anything', async () => {
    const before = listStoredPipelines().data?.length;
    expect(
      await dispatcher().query(
        'core.pipeline.definition.validate',
        {
          scope,
          targetId: 'in_process_worker',
          format: 'yaml',
          document: GOLDEN_INVALID_PIPELINE_YAML,
        },
        { caller },
      ),
    ).toMatchObject({
      valid: false,
      diagnostics: [{ code: 'core.pipeline.definitionInvalid' }],
    });
    expect(listStoredPipelines().data?.length).toBe(before);
  });

  it('summarizes a workflow pipeline with its workflow trigger (CAN-5782)', async () => {
    const id = await world.saveUserPipeline(
      [
        'pipeline:',
        '  name: Golden core workflow',
        '  on:',
        '    workflow:',
        '      inputs:',
        '        topic: { type: string }',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo workflow',
        '',
      ].join('\n'),
      'pipeline:core-workflow',
    );
    try {
      const result = await dispatcher().query(
        'core.pipeline.definition.list',
        { scope },
        { caller },
      );
      expect(
        result.items.find((item) => item.definitionId === id)?.triggerTypes,
      ).toEqual(['workflow']);
    } finally {
      deleteStoredPipeline(id);
    }
  });
});

// CAN-7497: a create or copy whose receipt was lost after its write
// committed, then resent with the same key, finds its own definition
// instead of writing a second one, and never answers with another caller's.
describe('a resent create after a lost replay receipt (CAN-7497)', () => {
  const writer: CanopyCallerDescriptor = {
    ...caller,
    clientInstanceId: 'golden-writer',
    grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
  };
  const other: CanopyCallerDescriptor = {
    ...writer,
    clientInstanceId: 'golden-other-writer',
  };
  // Each call builds a fresh ledger, as a restart does, over one receipts
  // file; `loseReceipts` makes every save fail after the write commits.
  function writes({ loseReceipts = false } = {}): CanopyDispatcher<
    typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
    typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
    Record<never, never>
  > {
    const receipts = createPipelineDefinitionReplayStore();
    const adapter = createCorePipelineDefinitionAdapter({
      ...desktopPipelineDefinitionHost,
      replays: {
        load: () => receipts.load(),
        save: (ledger) =>
          loseReceipts
            ? Promise.reject(new Error('receipt lost'))
            : receipts.save(ledger),
      },
    });
    return createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: adapter.queries,
        instructions: adapter.instructions,
        streams: {},
      },
    });
  }
  const userIds = (): string[] =>
    (listStoredPipelines().data ?? [])
      .filter((info) => info.source === 'user')
      .map((info) => info.id);
  const create = (
    name: string,
    idempotencyKey: string,
  ): PipelineDefinitionUpsertParams => ({
    definitionId: null,
    expectedRevision: null,
    scope: {},
    source: 'user' as const,
    name,
    description: '',
    icon: '',
    format: 'yaml' as const,
    document: {
      pipeline: {
        name,
        on: { dispatch: {} },
        jobs: { build: { steps: [{ id: 'echo', run: 'echo hi' }] } },
      },
    },
    _meta: { idempotencyKey },
  });
  const created: string[] = [];
  afterEach(() => {
    for (const id of created.splice(0)) deleteStoredPipeline(id);
  });

  it('answers a resent create with its own definition, writing no second one', async () => {
    const before = userIds();
    const first = await writes({ loseReceipts: true }).instruction(
      'core.pipeline.definition.upsert',
      create('Golden resent create', 'resent-create'),
      { caller: writer, metadata: { idempotencyKey: 'resent-create' } },
    );
    created.push(first.definition.definitionId);
    const resent = await writes().instruction(
      'core.pipeline.definition.upsert',
      create('Golden resent create', 'resent-create'),
      { caller: writer, metadata: { idempotencyKey: 'resent-create' } },
    );
    created.push(resent.definition.definitionId);
    expect(resent.definition.definitionId).toBe(first.definition.definitionId);
    expect(resent.definition.revision).toBe(first.definition.revision);
    expect(userIds()).toHaveLength(before.length + 1);
  });

  it('answers a resent copy with its own copy, writing no second one', async () => {
    const before = userIds();
    const params = {
      sourceDefinitionId: GOLDEN_BUNDLED_PIPELINE_ID,
      scope: {},
      _meta: { idempotencyKey: 'resent-copy' },
    };
    const first = await writes({ loseReceipts: true }).instruction(
      'core.pipeline.definition.duplicate',
      params,
      { caller: writer, metadata: { idempotencyKey: 'resent-copy' } },
    );
    created.push(first.definition.definitionId);
    const resent = await writes().instruction(
      'core.pipeline.definition.duplicate',
      params,
      { caller: writer, metadata: { idempotencyKey: 'resent-copy' } },
    );
    created.push(resent.definition.definitionId);
    expect(resent).toEqual(first);
    expect(userIds()).toHaveLength(before.length + 1);
  });

  it("never answers another caller's same key with the first caller's definition", async () => {
    const first = await writes({ loseReceipts: true }).instruction(
      'core.pipeline.definition.upsert',
      create('Golden first caller', 'shared-key'),
      { caller: writer, metadata: { idempotencyKey: 'shared-key' } },
    );
    created.push(first.definition.definitionId);
    const second = await writes().instruction(
      'core.pipeline.definition.upsert',
      create('Golden first caller', 'shared-key'),
      { caller: other, metadata: { idempotencyKey: 'shared-key' } },
    );
    created.push(second.definition.definitionId);
    expect(second.definition.definitionId).not.toBe(
      first.definition.definitionId,
    );
  });

  it('refuses the same key with another payload as a conflict', async () => {
    const before = userIds();
    const first = await writes({ loseReceipts: true }).instruction(
      'core.pipeline.definition.upsert',
      create('Golden first payload', 'reused-key'),
      { caller: writer, metadata: { idempotencyKey: 'reused-key' } },
    );
    created.push(first.definition.definitionId);
    await expect(
      writes().instruction(
        'core.pipeline.definition.upsert',
        create('Golden other payload', 'reused-key'),
        { caller: writer, metadata: { idempotencyKey: 'reused-key' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    expect(userIds()).toHaveLength(before.length + 1);
  });

  it('answers a resent create with the enabled state the definition has now', async () => {
    const params = {
      ...create('Golden enabled create', 'enabled-create'),
      enabled: true,
    };
    const first = await writes({ loseReceipts: true }).instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'enabled-create' } },
    );
    const { definitionId } = first.definition;
    created.push(definitionId);
    await writes().instruction(
      'core.pipeline.definition.setEnabled',
      {
        definitionId,
        enabled: false,
        _meta: { idempotencyKey: 'disable-after-create' },
      },
      { caller: writer, metadata: { idempotencyKey: 'disable-after-create' } },
    );
    const resent = await writes().instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'enabled-create' } },
    );
    expect(resent.definition.definitionId).toBe(definitionId);
    expect(resent.definition.revision).toBe(first.definition.revision);
    const read = await writes().query(
      'core.pipeline.definition.get',
      { definitionId, scope: {} },
      { caller: writer },
    );
    expect(read.definition.enabled).toBe(false);
  });

  // A kill between the document install and the index install leaves the
  // created document with no index entry.
  function dropIndexEntry(definitionId: string): void {
    const indexPath = getUserPipelineIndexPath();
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      pipelines: { id: string }[];
    };
    writeFileSync(
      indexPath,
      JSON.stringify({
        ...index,
        pipelines: index.pipelines.filter((entry) => entry.id !== definitionId),
      }),
    );
  }

  it('answers a resent create whose document was saved without its index entry', async () => {
    const before = userIds();
    const first = await writes({ loseReceipts: true }).instruction(
      'core.pipeline.definition.upsert',
      create('Golden unindexed create', 'unindexed-create'),
      { caller: writer, metadata: { idempotencyKey: 'unindexed-create' } },
    );
    const { definitionId } = first.definition;
    created.push(definitionId);
    const documentPath = join(getUserPipelinesDir(), `${definitionId}.yaml`);
    const bytes = readFileSync(documentPath);
    const { ino } = statSync(documentPath);
    dropIndexEntry(definitionId);
    expect(userIds()).toEqual(before);
    const resent = await writes().instruction(
      'core.pipeline.definition.upsert',
      create('Golden unindexed create', 'unindexed-create'),
      { caller: writer, metadata: { idempotencyKey: 'unindexed-create' } },
    );
    expect(resent.definition.definitionId).toBe(definitionId);
    expect(userIds()).toEqual([...before, definitionId]);
    // Adopted, not rewritten: the same file, byte for byte.
    expect(statSync(documentPath).ino).toBe(ino);
    expect(readFileSync(documentPath)).toEqual(bytes);
  });

  it('refuses a resent create whose unindexed document holds other bytes, leaving it as it is', async () => {
    const before = userIds();
    const first = await writes({ loseReceipts: true }).instruction(
      'core.pipeline.definition.upsert',
      create('Golden unindexed other bytes', 'unindexed-other'),
      { caller: writer, metadata: { idempotencyKey: 'unindexed-other' } },
    );
    const { definitionId } = first.definition;
    created.push(definitionId);
    const documentPath = join(getUserPipelinesDir(), `${definitionId}.yaml`);
    const other = Buffer.concat([
      readFileSync(documentPath),
      Buffer.from('# edited\n'),
    ]);
    writeFileSync(documentPath, other);
    dropIndexEntry(definitionId);
    await expect(
      writes().instruction(
        'core.pipeline.definition.upsert',
        create('Golden unindexed other bytes', 'unindexed-other'),
        { caller: writer, metadata: { idempotencyKey: 'unindexed-other' } },
      ),
    ).rejects.toThrow('Pipeline create identity already exists or is invalid');
    expect(userIds()).toEqual(before);
    expect(readFileSync(documentPath)).toEqual(other);
    rmSync(documentPath);
    created.splice(created.indexOf(definitionId), 1);
  });

  // A stored source's package install replaces the copy's document with the
  // package's own bytes, so the copy is not the document core serialized.
  it('answers a resent copy of a package-installed workflow with its own copy, writing no second one', async () => {
    const sourceId = await world.saveUserPipeline(
      [
        'pipeline:',
        '  name: Golden packaged source',
        '  on: { dispatch: {} }',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo packaged',
        '',
      ].join('\n'),
      'pipeline:packaged-source',
    );
    created.push(sourceId);
    const sourceText = getStoredPipelineText(sourceId).data ?? '';
    const installs = getPipelinePackageInstallStorePath();
    await upsertPipelinePackageInstall(installs, {
      localPipelineId: sourceId,
      originExternalId: 'golden-packaged-remote',
      pipelineContentHash: hashPipelinePackageYaml(sourceText),
      distributionMode: 'package',
      packageDigest: `pp:v1:${'a'.repeat(43)}`,
      installedAt: new Date().toISOString(),
    });
    try {
      const before = userIds();
      const params = {
        sourceDefinitionId: sourceId,
        scope: {},
        _meta: { idempotencyKey: 'resent-packaged-copy' },
      };
      const first = await writes({ loseReceipts: true }).instruction(
        'core.pipeline.definition.duplicate',
        params,
        {
          caller: writer,
          metadata: { idempotencyKey: 'resent-packaged-copy' },
        },
      );
      created.push(first.definition.definitionId);
      expect(getStoredPipelineText(first.definition.definitionId).data).toBe(
        sourceText,
      );
      const resent = await writes().instruction(
        'core.pipeline.definition.duplicate',
        params,
        {
          caller: writer,
          metadata: { idempotencyKey: 'resent-packaged-copy' },
        },
      );
      expect(resent).toEqual(first);
      expect(userIds()).toHaveLength(before.length + 1);
    } finally {
      for (const id of [sourceId, ...created])
        await removePipelinePackageInstall(installs, id);
    }
  });

  // An older build put a copy's package bytes in place, then recorded its
  // install: a crash between the two left the copy without its record.
  it('finishes a resent copy of a package-installed workflow whose install record was never saved', async () => {
    const sourceId = await world.saveUserPipeline(
      [
        'pipeline:',
        '  name: Golden packaged source without record',
        '  on: { dispatch: {} }',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo packaged',
        '',
      ].join('\n'),
      'pipeline:packaged-source-no-record',
    );
    created.push(sourceId);
    const sourceText = getStoredPipelineText(sourceId).data ?? '';
    const installs = getPipelinePackageInstallStorePath();
    await upsertPipelinePackageInstall(installs, {
      localPipelineId: sourceId,
      originExternalId: 'golden-packaged-remote',
      pipelineContentHash: hashPipelinePackageYaml(sourceText),
      distributionMode: 'package',
      packageDigest: `pp:v1:${'a'.repeat(43)}`,
      installedAt: new Date().toISOString(),
    });
    try {
      const before = userIds();
      const params = {
        sourceDefinitionId: sourceId,
        scope: {},
        _meta: { idempotencyKey: 'resent-packaged-copy-no-record' },
      };
      const first = await writes({ loseReceipts: true }).instruction(
        'core.pipeline.definition.duplicate',
        params,
        {
          caller: writer,
          metadata: { idempotencyKey: 'resent-packaged-copy-no-record' },
        },
      );
      const copyId = first.definition.definitionId;
      created.push(copyId);
      await removePipelinePackageInstall(installs, copyId);
      const resent = await writes().instruction(
        'core.pipeline.definition.duplicate',
        params,
        {
          caller: writer,
          metadata: { idempotencyKey: 'resent-packaged-copy-no-record' },
        },
      );
      expect(resent).toEqual(first);
      expect(userIds()).toHaveLength(before.length + 1);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(
        (await listPipelinePackageInstalls(installs)).find(
          (install) => install.localPipelineId === copyId,
        ),
      ).toMatchObject({
        pipelineContentHash: hashPipelinePackageYaml(sourceText),
      });
    } finally {
      for (const id of [sourceId, ...created])
        await removePipelinePackageInstall(installs, id);
    }
  });

  // A package-installed user source, recorded as installed.
  async function packagedSource(
    name: string,
    token: string,
  ): Promise<{ sourceId: string; sourceText: string }> {
    const sourceId = await world.saveUserPipeline(
      [
        'pipeline:',
        `  name: ${name}`,
        '  on: { dispatch: {} }',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo packaged',
        '',
      ].join('\n'),
      token,
    );
    created.push(sourceId);
    const sourceText = getStoredPipelineText(sourceId).data ?? '';
    await upsertPipelinePackageInstall(getPipelinePackageInstallStorePath(), {
      localPipelineId: sourceId,
      originExternalId: 'golden-packaged-remote',
      pipelineContentHash: hashPipelinePackageYaml(sourceText),
      distributionMode: 'package',
      packageDigest: `pp:v1:${'a'.repeat(43)}`,
      installedAt: new Date().toISOString(),
    });
    return { sourceId, sourceText };
  }

  it('leaves a complete resent copy of a package-installed workflow and its install record as they are', async () => {
    const installs = getPipelinePackageInstallStorePath();
    const { sourceId } = await packagedSource(
      'Golden packaged source complete',
      'pipeline:packaged-source-complete',
    );
    try {
      const params = {
        sourceDefinitionId: sourceId,
        scope: {},
        _meta: { idempotencyKey: 'resent-packaged-copy-complete' },
      };
      const metadata = { idempotencyKey: 'resent-packaged-copy-complete' };
      const first = await writes({ loseReceipts: true }).instruction(
        'core.pipeline.definition.duplicate',
        params,
        { caller: writer, metadata },
      );
      const copyId = first.definition.definitionId;
      created.push(copyId);
      const record = (): Promise<string> =>
        listPipelinePackageInstalls(installs).then((all) =>
          JSON.stringify(all.find((one) => one.localPipelineId === copyId)),
        );
      const recordBefore = await record();
      const documentPath = join(getUserPipelinesDir(), `${copyId}.yaml`);
      const { ino } = statSync(documentPath);
      const resent = await writes().instruction(
        'core.pipeline.definition.duplicate',
        params,
        { caller: writer, metadata },
      );
      expect(resent).toEqual(first);
      expect(await record()).toBe(recordBefore);
      expect(statSync(documentPath).ino).toBe(ino);
    } finally {
      for (const id of [sourceId, ...created])
        await removePipelinePackageInstall(installs, id);
    }
  });

  it('refuses a resent copy it cannot finish with a retryable error', async () => {
    const installs = getPipelinePackageInstallStorePath();
    const { sourceId } = await packagedSource(
      'Golden packaged source stale',
      'pipeline:packaged-source-stale',
    );
    try {
      const params = {
        sourceDefinitionId: sourceId,
        scope: {},
        _meta: { idempotencyKey: 'resent-packaged-copy-stale' },
      };
      const metadata = { idempotencyKey: 'resent-packaged-copy-stale' };
      const first = await writes({ loseReceipts: true }).instruction(
        'core.pipeline.definition.duplicate',
        params,
        { caller: writer, metadata },
      );
      const copyId = first.definition.definitionId;
      created.push(copyId);
      await removePipelinePackageInstall(installs, copyId);
      // The source's record no longer matches its bytes, so the copy's
      // install cannot be carried over.
      await upsertPipelinePackageInstall(installs, {
        localPipelineId: sourceId,
        originExternalId: 'golden-packaged-remote',
        pipelineContentHash: hashPipelinePackageYaml('pipeline: {}\n'),
        distributionMode: 'package',
        packageDigest: `pp:v1:${'a'.repeat(43)}`,
        installedAt: new Date().toISOString(),
      });
      await expect(
        writes().instruction('core.pipeline.definition.duplicate', params, {
          caller: writer,
          metadata,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(
        (await listPipelinePackageInstalls(installs)).some(
          (install) => install.localPipelineId === copyId,
        ),
      ).toBe(false);
    } finally {
      for (const id of [sourceId, ...created])
        await removePipelinePackageInstall(installs, id);
    }
  });

  // An older build saved core's own document first and put the package's
  // bytes in place after it: a crash between the two left core's document.
  it('finishes a resent copy of a package-installed workflow whose package bytes were never written', async () => {
    const installs = getPipelinePackageInstallStorePath();
    const sourceId = await world.saveUserPipeline(
      [
        'pipeline:',
        '  name: Golden packaged source before bytes',
        '  on: { dispatch: {} }',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo packaged',
        '',
      ].join('\n'),
      'pipeline:packaged-source-before-bytes',
    );
    created.push(sourceId);
    const sourceText = getStoredPipelineText(sourceId).data ?? '';
    try {
      const before = userIds();
      const params = {
        sourceDefinitionId: sourceId,
        scope: {},
        _meta: { idempotencyKey: 'resent-packaged-copy-before-bytes' },
      };
      const metadata = { idempotencyKey: 'resent-packaged-copy-before-bytes' };
      // Copied before the source's package install is recorded, the copy
      // holds core's serialized document, as the crash leaves it.
      const first = await writes({ loseReceipts: true }).instruction(
        'core.pipeline.definition.duplicate',
        params,
        { caller: writer, metadata },
      );
      const copyId = first.definition.definitionId;
      created.push(copyId);
      expect(getStoredPipelineText(copyId).data).not.toBe(sourceText);
      await upsertPipelinePackageInstall(installs, {
        localPipelineId: sourceId,
        originExternalId: 'golden-packaged-remote',
        pipelineContentHash: hashPipelinePackageYaml(sourceText),
        distributionMode: 'package',
        packageDigest: `pp:v1:${'a'.repeat(43)}`,
        installedAt: new Date().toISOString(),
      });
      const resent = await writes().instruction(
        'core.pipeline.definition.duplicate',
        params,
        { caller: writer, metadata },
      );
      expect(resent.definition.definitionId).toBe(copyId);
      expect(userIds()).toHaveLength(before.length + 1);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(resent.definition.document).toBe(sourceText);
      expect(
        (await listPipelinePackageInstalls(installs)).find(
          (install) => install.localPipelineId === copyId,
        ),
      ).toMatchObject({
        pipelineContentHash: hashPipelinePackageYaml(sourceText),
      });
    } finally {
      for (const id of [sourceId, ...created])
        await removePipelinePackageInstall(installs, id);
    }
  });

  it('refuses a resent copy of a package-installed workflow whose stored document is neither text the copy writes', async () => {
    const installs = getPipelinePackageInstallStorePath();
    const { sourceId, sourceText } = await packagedSource(
      'Golden packaged source other bytes',
      'pipeline:packaged-source-other-bytes',
    );
    try {
      const params = {
        sourceDefinitionId: sourceId,
        scope: {},
        _meta: { idempotencyKey: 'resent-packaged-copy-other-bytes' },
      };
      const metadata = { idempotencyKey: 'resent-packaged-copy-other-bytes' };
      const first = await writes({ loseReceipts: true }).instruction(
        'core.pipeline.definition.duplicate',
        params,
        { caller: writer, metadata },
      );
      const copyId = first.definition.definitionId;
      created.push(copyId);
      await removePipelinePackageInstall(installs, copyId);
      const documentPath = join(getUserPipelinesDir(), `${copyId}.yaml`);
      const other = `${sourceText}# edited\n`;
      writeFileSync(documentPath, other);
      await expect(
        writes().instruction('core.pipeline.definition.duplicate', params, {
          caller: writer,
          metadata,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      expect(readFileSync(documentPath, 'utf8')).toBe(other);
      expect(
        (await listPipelinePackageInstalls(installs)).some(
          (install) => install.localPipelineId === copyId,
        ),
      ).toBe(false);
    } finally {
      for (const id of [sourceId, ...created])
        await removePipelinePackageInstall(installs, id);
    }
  });

  // Finishing a resent copy and an edit of that copy take the same lock, so
  // the edit is never written over by the recovered bytes.
  it('keeps an edit made while a resent copy is being finished', async () => {
    const installs = getPipelinePackageInstallStorePath();
    const { sourceId } = await packagedSource(
      'Golden packaged source edited during recovery',
      'pipeline:packaged-source-edited',
    );
    const within = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<T>((_, reject) =>
          setTimeout(
            () => reject(new Error(`${label} did not settle`)),
            15_000,
          ),
        ),
      ]);
    const original = packageService.copyPackageInstall;
    let entered: () => void = () => undefined;
    const recovering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const params = {
      sourceDefinitionId: sourceId,
      scope: {},
      _meta: { idempotencyKey: 'resent-packaged-copy-edited' },
    };
    const metadata = { idempotencyKey: 'resent-packaged-copy-edited' };
    try {
      const first = await writes({ loseReceipts: true }).instruction(
        'core.pipeline.definition.duplicate',
        params,
        { caller: writer, metadata },
      );
      const copyId = first.definition.definitionId;
      created.push(copyId);
      await removePipelinePackageInstall(installs, copyId);
      const paused = jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementation(async (from, to) => {
          entered();
          await released;
          return original(from, to);
        });
      try {
        const resent = writes().instruction(
          'core.pipeline.definition.duplicate',
          params,
          { caller: writer, metadata },
        );
        await within(recovering, 'recovery');
        const editText = [
          'pipeline:',
          '  name: Golden edited during recovery',
          '  on:',
          '    dispatch: {}',
          '  jobs:',
          '    run:',
          '      steps:',
          '        - run: echo edited',
          '',
        ].join('\n');
        const edit = writes().instruction(
          'core.pipeline.definition.upsert',
          {
            definitionId: copyId,
            expectedRevision: first.definition.revision,
            scope: {},
            source: 'user' as const,
            name: 'Golden edited during recovery',
            description: '',
            icon: '',
            format: 'yaml' as const,
            document: editText,
            _meta: { idempotencyKey: 'edit-during-recovery' },
          },
          {
            caller: writer,
            metadata: { idempotencyKey: 'edit-during-recovery' },
          },
        );
        release();
        await within(resent, 'the resent copy');
        const edited = await within(edit, 'the edit');
        const read = await writes().query(
          'core.pipeline.definition.get',
          { definitionId: copyId, scope: {} },
          { caller: writer },
        );
        expect(getStoredPipelineText(copyId).data).toBe(editText);
        expect(read.definition.revision).toBe(edited.definition.revision);
        expect(read.definition.name).toBe('Golden edited during recovery');
      } finally {
        release();
        paused.mockRestore();
      }
    } finally {
      for (const id of [sourceId, ...created])
        await removePipelinePackageInstall(installs, id);
    }
  });

  // CAN-7590: a package-installed copy is recorded before it commits, and
  // commits the package's own bytes in one durable store write under the
  // cross-process writer lock, so nothing writes the copy after its commit.
  describe('a package-installed copy commits in one step (CAN-7590)', () => {
    const lockPath = (): string =>
      join(getCanopyDataDir(), 'locks', 'pipeline-definitions', 'writer.lock');
    const recordsOf = async (
      id: string,
    ): ReturnType<typeof listPipelinePackageInstalls> =>
      (
        await listPipelinePackageInstalls(getPipelinePackageInstallStorePath())
      ).filter((install) => install.localPipelineId === id);
    const copyOf = (
      sourceId: string,
      idempotencyKey: string,
      { loseReceipts = false } = {},
    ): Promise<PipelineDefinitionDuplicateResult> =>
      writes({ loseReceipts }).instruction(
        'core.pipeline.definition.duplicate',
        { sourceDefinitionId: sourceId, scope: {}, _meta: { idempotencyKey } },
        { caller: writer, metadata: { idempotencyKey } },
      );
    /** Every durable write of a user document, and whether the lock was held. */
    function documentWrites(): {
      file: string;
      data: string;
      locked: boolean;
    }[] {
      const real = atomicFile.writeFileAtomicallySync;
      const seen: { file: string; data: string; locked: boolean }[] = [];
      jest
        .spyOn(atomicFile, 'writeFileAtomicallySync')
        .mockImplementation((file, data, options) => {
          seen.push({
            file: String(file),
            data: String(data),
            locked: existsSync(lockPath()),
          });
          return real(file, data, options);
        });
      return seen;
    }
    // A copy an older build left at core's document with no install record.
    async function oldOrderCopy(
      name: string,
      idempotencyKey: string,
    ): Promise<{
      sourceId: string;
      sourceText: string;
      copyId: string;
      revision: number;
    }> {
      const sourceId = await world.saveUserPipeline(
        [
          'pipeline:',
          `  name: ${name}`,
          '  on: { dispatch: {} }',
          '  jobs:',
          '    run:',
          '      steps:',
          '        - run: echo packaged',
          '',
        ].join('\n'),
        `pipeline:${name.toLowerCase().replaceAll(' ', '-')}`,
      );
      created.push(sourceId);
      const first = await copyOf(sourceId, idempotencyKey, {
        loseReceipts: true,
      });
      const copyId = first.definition.definitionId;
      created.push(copyId);
      const sourceText = getStoredPipelineText(sourceId).data ?? '';
      await upsertPipelinePackageInstall(getPipelinePackageInstallStorePath(), {
        localPipelineId: sourceId,
        originExternalId: 'golden-packaged-remote',
        pipelineContentHash: hashPipelinePackageYaml(sourceText),
        distributionMode: 'package',
        packageDigest: `pp:v1:${'a'.repeat(43)}`,
        installedAt: new Date().toISOString(),
      });
      expect(getStoredPipelineText(copyId).data).not.toBe(sourceText);
      return {
        sourceId,
        sourceText,
        copyId,
        revision: first.definition.revision,
      };
    }
    afterEach(async () => {
      jest.restoreAllMocks();
      for (const id of created)
        await removePipelinePackageInstall(
          getPipelinePackageInstallStorePath(),
          id,
        );
    });

    it('records the copy before it commits, then commits the package bytes once, durably and under the writer lock', async () => {
      const { sourceId, sourceText } = await packagedSource(
        'Golden packaged source single step',
        'pipeline:packaged-source-single-step',
      );
      const before = userIds();
      const original = packageService.copyPackageInstall;
      let entered: () => void = () => undefined;
      const recording = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementationOnce(async (from, to) => {
          entered();
          await released;
          return original(from, to);
        });
      const seen = documentWrites();
      const pending = copyOf(sourceId, 'single-step-copy');
      await recording;
      // Paused while its record is written, there is no copy for a crash to
      // leave behind, or for another process to edit.
      expect(userIds()).toEqual(before);
      release();
      const copied = await pending;
      const copyId = copied.definition.definitionId;
      created.push(copyId);
      expect(
        seen
          .filter((write) => write.file.endsWith(`/${copyId}.yaml`))
          .map(({ data, locked }) => ({ data, locked })),
      ).toEqual([{ data: sourceText, locked: true }]);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(copied.definition.document).toBe(sourceText);
      expect(await recordsOf(copyId)).toEqual([
        expect.objectContaining({
          pipelineContentHash: hashPipelinePackageYaml(sourceText),
        }),
      ]);
    });

    it('completes a copy abandoned after its install record and before its commit when resent with the same key', async () => {
      const { sourceId, sourceText } = await packagedSource(
        'Golden packaged source abandoned',
        'pipeline:packaged-source-abandoned',
      );
      const before = userIds();
      const installs = getPipelinePackageInstallStorePath();
      let atCommit: { id: string; installs: string } | undefined;
      const commit = jest
        .spyOn(pipelineDefinitionStore, 'writeStoredPipeline')
        .mockImplementationOnce((_input, options) => {
          atCommit = {
            id: options?.createId ?? '',
            installs: readFileSync(installs, 'utf8'),
          };
          throw new Error('the process ended before the commit');
        });
      await expect(
        copyOf(sourceId, 'abandoned-copy', { loseReceipts: true }),
      ).rejects.toBeDefined();
      // The crash landed once, on the copy's own commit,
      expect(commit).toHaveBeenCalledTimes(1);
      const copyId = atCommit?.id ?? '';
      expect(copyId).toMatch(/\S/);
      expect(copyId).not.toBe(sourceId);
      expect(commit.mock.calls[0]?.[1]?.createId).toBe(copyId);
      // after its install record,
      expect(atCommit?.installs).toMatch(
        new RegExp(`"localPipelineId"\\s*:\\s*"${copyId}"`),
      );
      created.push(copyId);
      // A crash runs no rollback: the install store is left as the commit
      // found it, holding the copy's record.
      writeFileSync(installs, atCommit?.installs ?? '');
      expect(userIds()).toEqual(before);
      // and before it: the copy has no document yet.
      expect(getStoredPipelineText(copyId).data).toBeUndefined();
      expect(await recordsOf(copyId)).toHaveLength(1);
      const resent = await copyOf(sourceId, 'abandoned-copy');
      expect(resent.definition.definitionId).toBe(copyId);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await recordsOf(copyId)).toHaveLength(1);
      expect(userIds()).toHaveLength(before.length + 1);
    });

    it('finishes a copy an older build left without its package bytes by rewriting it through the store, then recording it', async () => {
      const { sourceId, sourceText, copyId, revision } = await oldOrderCopy(
        'Golden packaged source old order',
        'old-order-copy',
      );
      const seen = documentWrites();
      const resent = await copyOf(sourceId, 'old-order-copy');
      expect(resent.definition.definitionId).toBe(copyId);
      expect(
        seen
          .filter((write) => write.file.endsWith(`/${copyId}.yaml`))
          .map(({ data, locked }) => ({ data, locked })),
      ).toEqual([{ data: sourceText, locked: true }]);
      expect(resent.definition.revision).toBeGreaterThan(revision);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await recordsOf(copyId)).toHaveLength(1);
    });

    it('refuses to finish such a copy when another process edits it during the repair, keeping the edit', async () => {
      const { sourceId, copyId } = await oldOrderCopy(
        'Golden packaged source edited elsewhere',
        'old-order-copy-edited',
      );
      const real = pipelineDefinitionStore.writeStoredPipeline;
      let editText: string | undefined;
      // Another process commits an edit after the repair read the copy and
      // before its write, as the CLI can under the same lock.
      const repair = jest
        .spyOn(pipelineDefinitionStore, 'writeStoredPipeline')
        .mockImplementationOnce((input, options) => {
          const edited = updateStoredPipeline(copyId, {
            name: 'Golden edited elsewhere',
            description: '',
            icon: '',
            content: {
              name: 'Golden edited elsewhere',
              on: { dispatch: {} },
              jobs: { run: { steps: [{ id: 'echo', run: 'echo elsewhere' }] } },
            },
          });
          expect(edited.success).toBe(true);
          editText = getStoredPipelineText(copyId).data;
          return real(input, options);
        });
      await expect(
        copyOf(sourceId, 'old-order-copy-edited'),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      // The edit landed once, on the repair's own write of the copy.
      expect(repair).toHaveBeenCalledTimes(1);
      expect(repair.mock.calls[0]?.[0]?.id).toBe(copyId);
      expect(repair.mock.calls[0]?.[1]?.requireExisting).toBe(true);
      expect(editText).toBeDefined();
      expect(getStoredPipelineText(copyId).data).toBe(editText);
      // The record written before the repair doesn't pin the edit, so
      // execution drops it.
      expect(await pins(copyId)).not.toBe('pins');
    });

    /** Whether the copy's record, if any, pins the bytes it holds. */
    async function pins(
      copyId: string,
    ): Promise<'no record' | 'pins' | 'mismatch'> {
      const [record] = await recordsOf(copyId);
      if (!record) return 'no record';
      return record.pipelineContentHash ===
        hashPipelinePackageYaml(getStoredPipelineText(copyId).data ?? '')
        ? 'pins'
        : 'mismatch';
    }
    /** The package moves on: new source bytes, and a record pinning them. */
    async function updateSourcePackage(
      sourceId: string,
      run: string,
    ): Promise<string> {
      const edited = updateStoredPipeline(sourceId, {
        name: 'Golden updated source',
        description: '',
        icon: '',
        content: {
          name: 'Golden updated source',
          on: { dispatch: {} },
          jobs: { run: { steps: [{ id: 'echo', run }] } },
        },
      });
      expect(edited.success).toBe(true);
      const sourceText = getStoredPipelineText(sourceId).data ?? '';
      await upsertPipelinePackageInstall(getPipelinePackageInstallStorePath(), {
        localPipelineId: sourceId,
        originExternalId: 'golden-packaged-remote',
        pipelineContentHash: hashPipelinePackageYaml(sourceText),
        distributionMode: 'package',
        packageDigest: `pp:v1:${'a'.repeat(43)}`,
        installedAt: new Date().toISOString(),
      });
      return sourceText;
    }
    const outcomeOf = (request: Promise<unknown>): Promise<unknown> =>
      request.then(
        (result) => result,
        (error: unknown) => error,
      );
    const RETRYABLE = {
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    };

    // The repair records the copy first, then writes the bytes that record
    // pins, so a package update anywhere in it never leaves a copy whose
    // record and bytes disagree once it answers.
    it('finishes consistently when the package updates while the copy is recorded', async () => {
      const { sourceId, copyId } = await oldOrderCopy(
        'Golden packaged source updated while recorded',
        'old-order-copy-updated',
      );
      const original = packageService.copyPackageInstall;
      let updated = '';
      jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementationOnce(async (from, to) => {
          updated = await updateSourcePackage(sourceId, 'echo updated');
          return original(from, to);
        });
      await expect(
        copyOf(sourceId, 'old-order-copy-updated'),
      ).resolves.toMatchObject({ definition: { definitionId: copyId } });
      expect(getStoredPipelineText(copyId).data).toBe(updated);
      expect(await pins(copyId)).toBe('pins');
      await expect(
        copyOf(sourceId, 'old-order-copy-updated'),
      ).resolves.toMatchObject({ definition: { definitionId: copyId } });
      expect(await pins(copyId)).toBe('pins');
    });

    it('repairs a copy a crash left recorded but holding core’s document', async () => {
      const { sourceId, copyId } = await oldOrderCopy(
        'Golden packaged source crashed while repaired',
        'old-order-copy-crashed',
      );
      const sourceText = getStoredPipelineText(sourceId).data ?? '';
      // The record is written and the process ends before the bytes.
      await packageService.copyPackageInstall(sourceId, copyId);
      expect(await pins(copyId)).toBe('mismatch');
      await expect(
        copyOf(sourceId, 'old-order-copy-crashed'),
      ).resolves.toMatchObject({ definition: { definitionId: copyId } });
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await pins(copyId)).toBe('pins');
    });

    it('refuses a repair whose write fails after the record, and the next resend repairs it', async () => {
      const { sourceId, copyId } = await oldOrderCopy(
        'Golden packaged source failed while repaired',
        'old-order-copy-failed',
      );
      const sourceText = getStoredPipelineText(sourceId).data ?? '';
      const repair = jest
        .spyOn(pipelineDefinitionStore, 'writeStoredPipeline')
        .mockImplementationOnce(() => {
          throw new Error('The disk is full.');
        });
      await expect(
        copyOf(sourceId, 'old-order-copy-failed'),
      ).rejects.toBeDefined();
      // The failure landed once, on the repair's own write of the copy.
      expect(repair).toHaveBeenCalledTimes(1);
      expect(repair.mock.calls[0]?.[0]?.id).toBe(copyId);
      expect(repair.mock.calls[0]?.[1]?.requireExisting).toBe(true);
      expect(await pins(copyId)).toBe('mismatch');
      jest.restoreAllMocks();
      await expect(
        copyOf(sourceId, 'old-order-copy-failed'),
      ).resolves.toMatchObject({ definition: { definitionId: copyId } });
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await pins(copyId)).toBe('pins');
    });

    it('takes back the record when the package moves after the copy is recorded, leaving a plain copy', async () => {
      const { sourceId, copyId } = await oldOrderCopy(
        'Golden packaged source moving',
        'old-order-copy-moving',
      );
      const serialized = getStoredPipelineText(copyId).data;
      const original = packageService.copyPackageInstall;
      // The package moves after the copy is recorded, before its bytes.
      jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementationOnce(async (from, to) => {
          await original(from, to);
          await updateSourcePackage(sourceId, 'echo second');
        });
      await expect(
        outcomeOf(copyOf(sourceId, 'old-order-copy-moving')),
      ).resolves.toMatchObject(RETRYABLE);
      expect(getStoredPipelineText(copyId).data).toBe(serialized);
      expect(await pins(copyId)).toBe('no record');
      jest.restoreAllMocks();
      // The source has changed since the copy, so a resend is refused as a
      // conflict, as before this change; the copy stays a plain copy.
      await updateSourcePackage(sourceId, 'echo third');
      await expect(
        copyOf(sourceId, 'old-order-copy-moving'),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      expect(getStoredPipelineText(copyId).data).toBe(serialized);
      expect(await pins(copyId)).toBe('no record');
    });

    it('still refuses when taking back the record fails, leaving a record execution drops', async () => {
      const { sourceId, copyId } = await oldOrderCopy(
        'Golden packaged source moving undo fails',
        'old-order-copy-undo-fails',
      );
      const serialized = getStoredPipelineText(copyId).data;
      const original = packageService.copyPackageInstall;
      jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementationOnce(async (from, to) => {
          await original(from, to);
          await updateSourcePackage(sourceId, 'echo moved');
        });
      jest
        .spyOn(packageService, 'removePackageInstall')
        .mockRejectedValueOnce(new Error('The install store is unavailable.'));
      await expect(
        outcomeOf(copyOf(sourceId, 'old-order-copy-undo-fails')),
      ).resolves.toMatchObject(RETRYABLE);
      // The record no longer pins the copy, so execution drops it.
      expect(getStoredPipelineText(copyId).data).toBe(serialized);
      expect(await pins(copyId)).toBe('mismatch');
    });

    // Execution removes an install record that doesn't match its document,
    // and can run while a copy is recorded but its bytes aren't in place: a
    // copy or repair whose record is gone once its bytes land is refused for
    // a retry, never answered.
    const racingRun = async (copyId: string): Promise<void> => {
      await packageService
        .resolveInstalledPipelinePackageForExecution(copyId)
        .catch(() => undefined);
    };
    /** Removes the copy's record once its package bytes are in place. */
    function removeRecordOnceBytesLand(copyId: string, bytes: string): void {
      const original = packageService.listPackageInstalls;
      let removed = false;
      jest
        .spyOn(packageService, 'listPackageInstalls')
        .mockImplementation(async () => {
          if (!removed && getStoredPipelineText(copyId).data === bytes) {
            removed = true;
            await packageService.removePackageInstall(copyId);
          }
          return original();
        });
    }

    it('refuses a repair whose record a run removes before its bytes, and the next resend finishes it', async () => {
      const { sourceId, sourceText, copyId } = await oldOrderCopy(
        'Golden packaged source run before bytes',
        'old-order-copy-run-before-bytes',
      );
      const original = packageService.copyPackageInstall;
      jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementationOnce(async (from, to) => {
          await original(from, to);
          await racingRun(to);
        });
      await expect(
        outcomeOf(copyOf(sourceId, 'old-order-copy-run-before-bytes')),
      ).resolves.toMatchObject(RETRYABLE);
      expect(await pins(copyId)).toBe('no record');
      jest.restoreAllMocks();
      await expect(
        copyOf(sourceId, 'old-order-copy-run-before-bytes'),
      ).resolves.toMatchObject({ definition: { definitionId: copyId } });
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await pins(copyId)).toBe('pins');
    });

    it('refuses a repair whose record is removed as its bytes land, and the next resend records it without another write', async () => {
      const { sourceId, sourceText, copyId } = await oldOrderCopy(
        'Golden packaged source removed as bytes land',
        'old-order-copy-removed-as-bytes-land',
      );
      removeRecordOnceBytesLand(copyId, sourceText);
      await expect(
        outcomeOf(copyOf(sourceId, 'old-order-copy-removed-as-bytes-land')),
      ).resolves.toMatchObject(RETRYABLE);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await pins(copyId)).toBe('no record');
      jest.restoreAllMocks();
      const seen = documentWrites();
      await expect(
        copyOf(sourceId, 'old-order-copy-removed-as-bytes-land'),
      ).resolves.toMatchObject({ definition: { definitionId: copyId } });
      expect(
        seen.filter((write) => write.file.endsWith(`/${copyId}.yaml`)),
      ).toEqual([]);
      expect(await pins(copyId)).toBe('pins');
    });

    it('ends consistent after runs race two resends, with the last one writing nothing', async () => {
      const { sourceId, sourceText, copyId } = await oldOrderCopy(
        'Golden packaged source raced twice',
        'old-order-copy-raced-twice',
      );
      const original = packageService.copyPackageInstall;
      jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementationOnce(async (from, to) => {
          await original(from, to);
          await racingRun(to);
        });
      await expect(
        outcomeOf(copyOf(sourceId, 'old-order-copy-raced-twice')),
      ).resolves.toMatchObject(RETRYABLE);
      jest.restoreAllMocks();
      removeRecordOnceBytesLand(copyId, sourceText);
      await expect(
        outcomeOf(copyOf(sourceId, 'old-order-copy-raced-twice')),
      ).resolves.toMatchObject(RETRYABLE);
      jest.restoreAllMocks();
      const seen = documentWrites();
      await expect(
        copyOf(sourceId, 'old-order-copy-raced-twice'),
      ).resolves.toMatchObject({ definition: { definitionId: copyId } });
      expect(
        seen.filter((write) => write.file.endsWith(`/${copyId}.yaml`)),
      ).toEqual([]);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await pins(copyId)).toBe('pins');
    });

    it('rolls a copy back when a run removes its record before the commit, and a run during the rollback undoes none of it', async () => {
      const { sourceId, sourceText } = await packagedSource(
        'Golden packaged source run before commit',
        'pipeline:packaged-source-run-before-commit',
      );
      const before = userIds();
      const copyInstall = packageService.copyPackageInstall;
      const removeInstall = packageService.removePackageInstall;
      let copyId = '';
      jest
        .spyOn(packageService, 'copyPackageInstall')
        .mockImplementationOnce(async (from, to) => {
          copyId = to;
          await copyInstall(from, to);
          await racingRun(to);
        });
      jest
        .spyOn(packageService, 'removePackageInstall')
        .mockImplementationOnce(async (id) => {
          await Promise.all([racingRun(id), removeInstall(id)]);
        });
      await expect(
        outcomeOf(copyOf(sourceId, 'normal-copy-run-before-commit')),
      ).resolves.toMatchObject(RETRYABLE);
      expect(userIds()).toEqual(before);
      expect(await recordsOf(copyId)).toEqual([]);
      jest.restoreAllMocks();
      const copied = await copyOf(sourceId, 'normal-copy-run-before-commit');
      expect(copied.definition.definitionId).toBe(copyId);
      created.push(copyId);
      expect(getStoredPipelineText(copyId).data).toBe(sourceText);
      expect(await pins(copyId)).toBe('pins');
    });

    // After a copy completes, a resend is answered from its receipt. Once
    // that receipt is gone, a copy of a package revision that has since
    // moved on is refused as a conflict, as a normal copy is in that case.
    it('answers a resend after a finished repair from its receipt, and refuses one whose receipt is gone, as a normal copy is', async () => {
      const kept = await oldOrderCopy(
        'Golden packaged source repaired with receipt',
        'old-order-copy-receipt',
      );
      await copyOf(kept.sourceId, 'old-order-copy-receipt');
      const keptText = getStoredPipelineText(kept.copyId).data;
      await updateSourcePackage(kept.sourceId, 'echo moved');
      await expect(
        copyOf(kept.sourceId, 'old-order-copy-receipt'),
      ).resolves.toMatchObject({ definition: { definitionId: kept.copyId } });
      expect(getStoredPipelineText(kept.copyId).data).toBe(keptText);
      expect(await pins(kept.copyId)).toBe('pins');

      const lost = await oldOrderCopy(
        'Golden packaged source repaired without receipt',
        'old-order-copy-no-receipt',
      );
      await copyOf(lost.sourceId, 'old-order-copy-no-receipt', {
        loseReceipts: true,
      });
      const normal = await packagedSource(
        'Golden packaged source copied normally',
        'pipeline:packaged-source-copied-normally',
      );
      const copied = await copyOf(normal.sourceId, 'normal-copy-no-receipt', {
        loseReceipts: true,
      });
      created.push(copied.definition.definitionId);
      for (const [sourceId, key, copyId] of [
        [lost.sourceId, 'old-order-copy-no-receipt', lost.copyId],
        [
          normal.sourceId,
          'normal-copy-no-receipt',
          copied.definition.definitionId,
        ],
      ] as const) {
        const before = getStoredPipelineText(copyId).data;
        await updateSourcePackage(sourceId, 'echo moved');
        await expect(copyOf(sourceId, key)).rejects.toMatchObject({
          payload: { kind: 'conflict' },
        });
        expect(getStoredPipelineText(copyId).data).toBe(before);
        expect(await pins(copyId)).toBe('pins');
      }
    });
  });
});

describe('checksum-validated replays, encrypted sidecar survival, and recovered receipts (CAN-8244 phase 01h2)', () => {
  const writer: CanopyCallerDescriptor = {
    ...caller,
    clientInstanceId: 'golden-phase-01h2-writer',
    grants: [
      PIPELINE_GRANTS.read,
      PIPELINE_GRANTS.write,
      ...PIPELINE_DEFINITION_IMPORT_GRANTS,
    ],
  };
  const createParams = (
    name: string,
    idempotencyKey: string,
  ): PipelineDefinitionUpsertParams => ({
    definitionId: null,
    expectedRevision: null,
    scope: {},
    source: 'user',
    name,
    description: '',
    icon: '',
    format: 'yaml',
    document: {
      pipeline: {
        name,
        on: { dispatch: {} },
        jobs: {
          build: { steps: [{ id: 'echo', run: `echo ${idempotencyKey}` }] },
        },
      },
    },
    _meta: { idempotencyKey },
  });
  const userIds = (): string[] =>
    (listStoredPipelines().data ?? [])
      .filter((info) => info.source === 'user')
      .map((info) => info.id);

  function buildDispatcher(
    overrides: Partial<
      Parameters<typeof createCorePipelineDefinitionAdapter>[0]
    > = {},
  ): {
    adapter: CorePipelineDefinitionHandlers;
    dispatcher: CanopyDispatcher<
      typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
      Record<never, never>
    >;
  } {
    const adapter = createCorePipelineDefinitionAdapter({
      ...desktopPipelineDefinitionHost,
      replays: createPipelineDefinitionReplayStore(),
      ...overrides,
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: adapter.queries,
        instructions: adapter.instructions,
        streams: {},
      },
    });
    return { adapter, dispatcher: d };
  }

  const created: string[] = [];
  afterEach(() => {
    for (const id of created.splice(0)) deleteStoredPipeline(id);
  });

  it('revalidates stored checksum on same-process post-settlement replay', async () => {
    const { dispatcher: d } = buildDispatcher();
    const params = createParams(
      'Phase 01h2 same-process checksum',
      'p01h2-same-proc',
    );
    const first = await d.instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-same-proc' } },
    );
    created.push(first.definition.definitionId);

    // Same-process replay succeeds while stored checksum matches.
    const replayed = await d.instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-same-proc' } },
    );
    expect(replayed.definition.definitionId).toBe(
      first.definition.definitionId,
    );
    expect(replayed.definition.checksum).toBe(first.definition.checksum);

    // External content edit on disk at the same revision must fail closed on replay.
    const documentPath = join(
      getUserPipelinesDir(),
      `${first.definition.definitionId}.yaml`,
    );
    writeFileSync(
      documentPath,
      `${readFileSync(documentPath, 'utf8')}# external edit at same revision\n`,
    );
    const countBefore = userIds().length;
    await expect(
      d.instruction('core.pipeline.definition.upsert', params, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-same-proc' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(userIds()).toHaveLength(countBefore);
  });

  it('survives older-build rewrites of pipeline-definition-replays.json via the encrypted sidecar', async () => {
    const params = createParams('Phase 01h2 sidecar survival', 'p01h2-sidecar');
    const first = await buildDispatcher().dispatcher.instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-sidecar' } },
    );
    const { definitionId, checksum } = first.definition;
    created.push(definitionId);

    // Verify encrypted sidecar exists without plaintext leakage.
    const sidecarPath = getPipelineDefinitionReplaySidecarFilePath();
    expect(existsSync(sidecarPath)).toBe(true);
    const sidecarBytes = readFileSync(sidecarPath);
    expect(isWorkflowSealedEnvelope(sidecarBytes)).toBe(true);
    expect(sidecarBytes.toString('utf8')).not.toContain(definitionId);
    expect(sidecarBytes.toString('utf8')).not.toContain(checksum);

    // Simulate an older build stripping checksum and pinnedUntilPromoted from the plaintext JSON.
    const replaysPath = getPipelineDefinitionReplaysFilePath();
    const raw = JSON.parse(readFileSync(replaysPath, 'utf8')) as {
      version: number;
      entries: Array<{
        operation: string;
        key: string;
        fingerprint: string;
        receipt: Record<string, unknown>;
        pinnedUntilPromoted?: boolean;
      }>;
      expired: unknown[];
    };
    const stripped = {
      version: raw.version,
      entries: raw.entries.map((item) => {
        const restReceipt = Object.fromEntries(
          Object.entries(item.receipt).filter(([k]) => k !== 'checksum'),
        );
        return {
          operation: item.operation,
          key: item.key,
          fingerprint: item.fingerprint,
          receipt: restReceipt,
        };
      }),
      expired: raw.expired,
    };
    writeFileSync(replaysPath, `${JSON.stringify(stripped)}\n`);
    expect(readFileSync(replaysPath, 'utf8')).not.toContain(checksum);

    // Restart: sidecar restores checksum so matching replay still succeeds.
    const replayed = await buildDispatcher().dispatcher.instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-sidecar' } },
    );
    expect(replayed.definition.definitionId).toBe(definitionId);
    expect(replayed.definition.checksum).toBe(checksum);

    // After external edit at the same revision, sidecar-restored checksum refuses replay.
    const documentPath = join(getUserPipelinesDir(), `${definitionId}.yaml`);
    writeFileSync(
      documentPath,
      `${readFileSync(documentPath, 'utf8')}# tampered after older rewrite\n`,
    );
    await expect(
      buildDispatcher().dispatcher.instruction(
        'core.pipeline.definition.upsert',
        params,
        { caller: writer, metadata: { idempotencyKey: 'p01h2-sidecar' } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
  });

  it('refuses a genuine pre-upgrade legacy receipt without checksum and never reruns the write', async () => {
    const legacyKey = 'p01h2-legacy-no-checksum';
    const params = createParams('Phase 01h2 legacy receipt', legacyKey);
    const seed = await buildDispatcher().dispatcher.instruction(
      'core.pipeline.definition.upsert',
      createParams('Phase 01h2 legacy seed', 'p01h2-legacy-seed'),
      { caller: writer, metadata: { idempotencyKey: 'p01h2-legacy-seed' } },
    );
    const { definitionId, revision } = seed.definition;
    created.push(definitionId);

    const key = pipelineDefinitionReplayKey(writer, legacyKey);
    const fingerprint = pipelineDefinitionRequestFingerprint(params);
    const replaysPath = getPipelineDefinitionReplaysFilePath();
    const raw = JSON.parse(readFileSync(replaysPath, 'utf8')) as {
      version: number;
      entries: Array<Record<string, unknown>>;
      expired: unknown[];
    };
    raw.entries.push({
      operation: 'core.pipeline.definition.upsert',
      key,
      fingerprint,
      receipt: {
        kind: 'definition',
        definitionId,
        revision,
        enabled: true,
      },
    });
    writeFileSync(replaysPath, `${JSON.stringify(raw)}\n`);

    const idsBefore = userIds();
    await expect(
      buildDispatcher().dispatcher.instruction(
        'core.pipeline.definition.upsert',
        params,
        { caller: writer, metadata: { idempotencyKey: legacyKey } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(userIds()).toEqual(idsBefore);
  });

  it('resumes an interrupted import via importResumeOf and refuses if stored checksum drifted', async () => {
    const initialYaml =
      'pipeline:\n  name: Resumable Import\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    let currentText = initialYaml;
    let currentEnabled = false;
    let importCalls = 0;
    let resumeCalls = 0;
    const makeDef = (): PipelineDefinition => ({
      definitionId: 'imported-def-1',
      scope: {},
      source: 'user',
      owner: null,
      name: 'Resumable Import',
      description: '',
      icon: '',
      enabled: currentEnabled,
      readonly: false,
      format: 'yaml',
      revision: 1,
      checksum: pipelineDefinitionChecksum(currentText),
      triggerTypes: ['dispatch'],
      executionScopes: ['directory'],
      createdAt: null,
      updatedAt: null,
      document: currentText,
      normalized: { name: 'Resumable Import' },
      diagnostics: [],
    });

    const fakeService: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      get: () => Promise.resolve(makeDef()),
      validate: () => ({ valid: true, normalized: null, diagnostics: [] }),
      upsert: () => Promise.reject(new Error('unused')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: (pending) => {
        currentEnabled = pending.enabled ?? currentEnabled;
        return Promise.resolve();
      },
      reconcileOwnerEffects: () => Promise.resolve(),
      import: () => {
        importCalls += 1;
        return Promise.reject(
          pipelineDefinitionError(
            'core.pipeline.sourceUnavailable',
            'The workflow was installed, but its enabled state was not.',
            new PipelineDefinitionResumableWrite(
              'The workflow was installed, but its enabled state was not.',
              () => {
                resumeCalls += 1;
                currentEnabled = true;
                return Promise.resolve(makeDef());
              },
              {
                definitionId: 'imported-def-1',
                revision: 1,
                checksum: pipelineDefinitionChecksum(initialYaml),
                enabled: true,
                sourceDefinitionId: 'shared:canopy-cloud:remote-1',
                remoteVersion: 'v1',
              },
              () => false,
            ),
          ),
        );
      },
    };

    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(fakeService),
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });

    const importParams = {
      remoteDefinitionId: 'shared:canopy-cloud:remote-1',
      expectedRemoteVersion: 'v1',
      nameOverride: null,
      targetScope: {},
      _meta: { idempotencyKey: 'p01h2-import-resume' },
    };
    await expect(
      d.instruction('core.pipeline.definition.import', importParams, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-import-resume' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(importCalls).toBe(1);

    // Retry uses resume() without re-calling service.import().
    const resumed = await d.instruction(
      'core.pipeline.definition.import',
      importParams,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-import-resume' } },
    );
    expect(importCalls).toBe(1);
    expect(resumeCalls).toBe(1);
    expect(resumed).toMatchObject({
      remoteDefinitionId: 'shared:canopy-cloud:remote-1',
      remoteVersion: 'v1',
      definition: {
        definitionId: 'imported-def-1',
        enabled: true,
      },
    });

    // After content drift at the same revision, replay fails closed.
    currentText = `${initialYaml}# drifted\n`;
    await expect(
      d.instruction('core.pipeline.definition.import', importParams, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-import-resume' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(importCalls).toBe(1);
  });

  it('pins recovered receipts across REPLAY_LIMIT evictions until unpinned and rolls back on save failure', async () => {
    const pinnedKey = 'p01h2-pinned-recovered';
    const pinnedParams = createParams('Phase 01h2 pinned recovered', pinnedKey);
    const seed = await buildDispatcher().dispatcher.instruction(
      'core.pipeline.definition.upsert',
      createParams('Phase 01h2 pinned target', 'p01h2-pinned-target'),
      { caller: writer, metadata: { idempotencyKey: 'p01h2-pinned-target' } },
    );
    const { definitionId, revision, checksum } = seed.definition;
    created.push(definitionId);

    // Use real portable store + real encrypted sidecar without 520 F_FULLFSYNC directory flushes.
    const fastReplays = (): PipelineDefinitionReplayStore =>
      createPortableReplayStore({
        filePath: getPipelineDefinitionReplaysFilePath,
        write: (target, contents) => {
          writeFileSync(target, contents);
          return Promise.resolve();
        },
        sidecar: createPipelineDefinitionReplaySidecar({
          filePath: getPipelineDefinitionReplaySidecarFilePath,
          writeFile: (target, data) => {
            writeFileSync(target, data);
            return Promise.resolve();
          },
        }),
      });
    const { adapter, dispatcher: d } = buildDispatcher({
      replays: fastReplays(),
    });
    const pinnedReplayKey = pipelineDefinitionReplayKey(writer, pinnedKey);
    const pinnedFingerprint =
      pipelineDefinitionRequestFingerprint(pinnedParams);

    await adapter.replays.recordRecoveredReceipt({
      operation: 'core.pipeline.definition.upsert',
      key: pinnedReplayKey,
      fingerprint: pinnedFingerprint,
      receipt: {
        kind: 'definition',
        definitionId,
        revision,
        checksum,
        enabled: true,
      },
      pinnedUntilPromoted: true,
    });

    // Push > REPLAY_LIMIT (256) unpinned recovered receipts onto the same operation.
    for (let i = 0; i < 260; i += 1) {
      const fillerKey = pipelineDefinitionReplayKey(
        writer,
        `p01h2-filler-${i}`,
      );
      const fillerFingerprint = pipelineDefinitionRequestFingerprint({ i });
      await adapter.replays.recordRecoveredReceipt({
        operation: 'core.pipeline.definition.upsert',
        key: fillerKey,
        fingerprint: fillerFingerprint,
        receipt: {
          kind: 'definition',
          definitionId,
          revision,
          checksum,
          enabled: true,
        },
      });
    }

    // Pinned receipt survived all 260 evictions and replays cleanly.
    const replayed = await d.instruction(
      'core.pipeline.definition.upsert',
      pinnedParams,
      { caller: writer, metadata: { idempotencyKey: pinnedKey } },
    );
    expect(replayed.definition.definitionId).toBe(definitionId);

    // Survives restart even after older-build strips pinnedUntilPromoted + checksum.
    const replaysPath = getPipelineDefinitionReplaysFilePath();
    const raw = JSON.parse(readFileSync(replaysPath, 'utf8')) as {
      version: number;
      entries: Array<{
        operation: string;
        key: string;
        fingerprint: string;
        receipt: Record<string, unknown>;
      }>;
      expired: unknown[];
    };
    writeFileSync(
      replaysPath,
      `${JSON.stringify({
        version: raw.version,
        entries: raw.entries.map((item) => {
          const restReceipt = Object.fromEntries(
            Object.entries(item.receipt).filter(([k]) => k !== 'checksum'),
          );
          return {
            operation: item.operation,
            key: item.key,
            fingerprint: item.fingerprint,
            receipt: restReceipt,
          };
        }),
        expired: raw.expired,
      })}\n`,
    );

    const restarted = buildDispatcher({ replays: fastReplays() });
    const replayedAfterRestart = await restarted.dispatcher.instruction(
      'core.pipeline.definition.upsert',
      pinnedParams,
      { caller: writer, metadata: { idempotencyKey: pinnedKey } },
    );
    expect(replayedAfterRestart.definition.definitionId).toBe(definitionId);

    // Unpinning allows normal FIFO eviction once 260 newer entries arrive.
    await expect(
      restarted.adapter.replays.unpinPromotedReceipt(
        'core.pipeline.definition.upsert',
        pinnedReplayKey,
      ),
    ).resolves.toBe(true);
    for (let i = 260; i < 520; i += 1) {
      await restarted.adapter.replays.recordRecoveredReceipt({
        operation: 'core.pipeline.definition.upsert',
        key: pipelineDefinitionReplayKey(writer, `p01h2-filler-${i}`),
        fingerprint: pipelineDefinitionRequestFingerprint({ i }),
        receipt: {
          kind: 'definition',
          definitionId,
          revision,
          checksum,
          enabled: true,
        },
      });
    }
    await expect(
      restarted.dispatcher.instruction(
        'core.pipeline.definition.upsert',
        pinnedParams,
        { caller: writer, metadata: { idempotencyKey: pinnedKey } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });

    // Save failure during recordRecoveredReceipt rolls back cleanly.
    const failingReceipts = createPipelineDefinitionReplayStore();
    const failingAdapter = createCorePipelineDefinitionAdapter({
      ...desktopPipelineDefinitionHost,
      replays: {
        load: () => failingReceipts.load(),
        save: () => Promise.reject(new Error('disk full')),
      },
    });
    const rollbackKey = pipelineDefinitionReplayKey(writer, 'p01h2-rollback');
    await expect(
      failingAdapter.replays.recordRecoveredReceipt({
        operation: 'core.pipeline.definition.upsert',
        key: rollbackKey,
        fingerprint: pipelineDefinitionRequestFingerprint({ rollback: true }),
        receipt: {
          kind: 'definition',
          definitionId,
          revision,
          checksum,
          enabled: true,
        },
        pinnedUntilPromoted: true,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    await expect(
      failingAdapter.replays.unpinPromotedReceipt(
        'core.pipeline.definition.upsert',
        rollbackKey,
      ),
    ).resolves.toBe(false);
  });

  it('revalidates checksum after unpinning a receipt while a replay is in flight', async () => {
    const initialYaml =
      'pipeline:\n  name: Inflight Unpin\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    let currentText = initialYaml;
    let releaseGet: (() => void) | undefined;
    let getBlocked = false;
    const makeDef = (): PipelineDefinition => ({
      definitionId: 'inflight-unpin-def',
      scope: {},
      source: 'user',
      owner: null,
      name: 'Inflight Unpin',
      description: '',
      icon: '',
      enabled: true,
      readonly: false,
      format: 'yaml',
      revision: 1,
      checksum: pipelineDefinitionChecksum(currentText),
      triggerTypes: ['dispatch'],
      executionScopes: ['directory'],
      createdAt: null,
      updatedAt: null,
      document: currentText,
      normalized: { name: 'Inflight Unpin' },
      diagnostics: [],
    });

    const fakeService: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      get: async () => {
        if (!getBlocked) {
          getBlocked = true;
          await new Promise<void>((resolve) => {
            releaseGet = resolve;
          });
        }
        return makeDef();
      },
      validate: () => ({ valid: true, normalized: null, diagnostics: [] }),
      upsert: () => Promise.reject(new Error('should not rerun')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
      import: () => Promise.reject(new Error('unused')),
    };

    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(fakeService),
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });

    const params = createParams('Inflight Unpin', 'p01h2-inflight-unpin');
    const replayKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-inflight-unpin',
    );
    await handlers.replays.recordRecoveredReceipt({
      operation: 'core.pipeline.definition.upsert',
      key: replayKey,
      fingerprint: pipelineDefinitionRequestFingerprint(params),
      receipt: {
        kind: 'definition',
        definitionId: 'inflight-unpin-def',
        revision: 1,
        checksum: pipelineDefinitionChecksum(initialYaml),
        enabled: true,
      },
      pinnedUntilPromoted: true,
    });

    // Start a replay that pauses inside restore() / service.get().
    const inflightReplay = d.instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-inflight-unpin' } },
    );
    while (!releaseGet) await Promise.resolve();

    // Unpin while the replay is still in flight, then let the replay settle.
    await expect(
      handlers.replays.unpinPromotedReceipt(
        'core.pipeline.definition.upsert',
        replayKey,
      ),
    ).resolves.toBe(true);
    releaseGet();
    const first = await inflightReplay;
    expect(first.definition.checksum).toBe(
      pipelineDefinitionChecksum(initialYaml),
    );

    // Mutate stored definition at the same revision; next replay must revalidate
    // and fail closed instead of returning the stale resolved promise.
    currentText = `${initialYaml}# edited after inflight unpin\n`;
    await expect(
      d.instruction('core.pipeline.definition.upsert', params, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-inflight-unpin' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
  });

  it('does not evict an in-flight request into expired when 256 pinned receipts fill the cache', async () => {
    const initialYaml =
      'pipeline:\n  name: Pinned Capacity\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(initialYaml);
    let upsertCalls = 0;
    const makeDef = (): PipelineDefinition => ({
      definitionId: 'capacity-def-1',
      scope: {},
      source: 'user',
      owner: null,
      name: 'Pinned Capacity',
      description: '',
      icon: '',
      enabled: true,
      readonly: false,
      format: 'yaml',
      revision: 1,
      checksum,
      triggerTypes: ['dispatch'],
      executionScopes: ['directory'],
      createdAt: null,
      updatedAt: null,
      document: initialYaml,
      normalized: { name: 'Pinned Capacity' },
      diagnostics: [],
    });

    const fakeService: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      get: () => Promise.resolve(makeDef()),
      validate: () => ({ valid: true, normalized: null, diagnostics: [] }),
      upsert: () => {
        upsertCalls += 1;
        if (upsertCalls === 1) {
          return Promise.reject(
            pipelineDefinitionError(
              'core.pipeline.sourceUnavailable',
              'Transient failure before write',
            ),
          );
        }
        return Promise.resolve(makeDef());
      },
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
      import: () => Promise.reject(new Error('unused')),
    };

    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(fakeService),
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });

    // Fill the cache with 256 pinned receipts (REPLAY_LIMIT).
    for (let i = 0; i < 256; i += 1) {
      await handlers.replays.recordRecoveredReceipt({
        operation: 'core.pipeline.definition.upsert',
        key: pipelineDefinitionReplayKey(writer, `p01h2-cap-pin-${i}`),
        fingerprint: pipelineDefinitionRequestFingerprint({ cap: i }),
        receipt: {
          kind: 'definition',
          definitionId: 'capacity-def-1',
          revision: 1,
          checksum,
          enabled: true,
        },
        pinnedUntilPromoted: true,
      });
    }

    // A new unpinned request that fails transiently before writing must NOT be
    // evicted into expired while in flight, so same-key retry succeeds.
    const params = createParams('Pinned Capacity', 'p01h2-cap-retry');
    await expect(
      d.instruction('core.pipeline.definition.upsert', params, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-cap-retry' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(upsertCalls).toBe(1);

    const committed = await d.instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-cap-retry' } },
    );
    expect(committed.definition.definitionId).toBe('capacity-def-1');
    expect(upsertCalls).toBe(2);

    // Once settled, the unpinned receipt stays replayable rather than being
    // immediately evicted by the 256 pinned entries.
    const replayed = await d.instruction(
      'core.pipeline.definition.upsert',
      params,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-cap-retry' } },
    );
    expect(replayed.definition.definitionId).toBe('capacity-def-1');
    expect(upsertCalls).toBe(2);
  });

  it('serializes same-key dispatch behind in-flight recordRecoveredReceipt rollback', async () => {
    const initialYaml =
      'pipeline:\n  name: Concurrent Recovery\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(initialYaml);
    let upsertCalls = 0;
    let releaseFirstSave: ((error: Error) => void) | undefined;
    let saveCalls = 0;
    let persistedLedger: PipelineDefinitionReplayLedger = {
      entries: [],
      expired: [],
    };
    const makeDef = (id: string): PipelineDefinition => ({
      definitionId: id,
      scope: {},
      source: 'user',
      owner: null,
      name: 'Concurrent Recovery',
      description: '',
      icon: '',
      enabled: true,
      readonly: false,
      format: 'yaml',
      revision: 1,
      checksum,
      triggerTypes: ['dispatch'],
      executionScopes: ['directory'],
      createdAt: null,
      updatedAt: null,
      document: initialYaml,
      normalized: { name: 'Concurrent Recovery' },
      diagnostics: [],
    });

    const fakeService: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      get: (id) => Promise.resolve(makeDef(id)),
      validate: () => ({ valid: true, normalized: null, diagnostics: [] }),
      upsert: () => {
        upsertCalls += 1;
        return Promise.resolve(makeDef('fresh-def-1'));
      },
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
      import: () => Promise.reject(new Error('unused')),
    };

    const replays: PipelineDefinitionReplayStore = {
      load: () => Promise.resolve(persistedLedger),
      save: (nextLedger) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          return new Promise<void>((_resolve, reject) => {
            releaseFirstSave = reject;
          });
        }
        persistedLedger = nextLedger;
        return Promise.resolve();
      },
    };

    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(fakeService),
      replays,
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });

    const params = createParams(
      'Concurrent Recovery',
      'p01h2-concurrent-recovery',
    );
    const key = pipelineDefinitionReplayKey(
      writer,
      'p01h2-concurrent-recovery',
    );
    const fingerprint = pipelineDefinitionRequestFingerprint(params);

    // Start recovery recording that pauses in store.save().
    const recording = handlers.replays.recordRecoveredReceipt({
      operation: 'core.pipeline.definition.upsert',
      key,
      fingerprint,
      receipt: {
        kind: 'definition',
        definitionId: 'recovered-def-1',
        revision: 1,
        checksum,
        enabled: true,
      },
      pinnedUntilPromoted: true,
    });
    while (!releaseFirstSave) await Promise.resolve();

    // Launch an overlapping same-key dispatch; it must wait behind recovery.
    const overlapping = d.instruction(
      'core.pipeline.definition.upsert',
      params,
      {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-concurrent-recovery' },
      },
    );
    await Promise.resolve();
    expect(upsertCalls).toBe(0);

    // Fail recovery persistence: recovery rolls back cleanly and the waiting
    // dispatch runs against the rolled-back state rather than persisting an
    // unpinned copy of recovered-def-1.
    releaseFirstSave(new Error('disk full'));
    await expect(recording).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    const answered = await overlapping;
    expect(upsertCalls).toBe(1);
    expect(answered.definition.definitionId).toBe('fresh-def-1');
    expect(persistedLedger.entries).toHaveLength(1);
    expect(persistedLedger.entries[0]).toMatchObject({
      key,
      receipt: { kind: 'definition', definitionId: 'fresh-def-1' },
    });
    expect(
      persistedLedger.entries.some(
        (entry) =>
          entry.receipt.kind === 'definition' &&
          entry.receipt.definitionId === 'recovered-def-1',
      ),
    ).toBe(false);
  });

  it('does not leak a tentative recovery receipt into an earlier queued save', async () => {
    const initialYaml =
      'pipeline:\n  name: Queued Save Isolation\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(initialYaml);
    let releaseFirstSave: (() => void) | undefined;
    let saveCalls = 0;
    const savedSnapshots: PipelineDefinitionReplayLedger[] = [];
    const makeDef = (id: string): PipelineDefinition => ({
      definitionId: id,
      scope: {},
      source: 'user',
      owner: null,
      name: 'Queued Save Isolation',
      description: '',
      icon: '',
      enabled: true,
      readonly: false,
      format: 'yaml',
      revision: 1,
      checksum,
      triggerTypes: ['dispatch'],
      executionScopes: ['directory'],
      createdAt: null,
      updatedAt: null,
      document: initialYaml,
      normalized: { name: 'Queued Save Isolation' },
      diagnostics: [],
    });

    const fakeService: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      get: (id) => Promise.resolve(makeDef(id)),
      validate: () => ({ valid: true, normalized: null, diagnostics: [] }),
      upsert: () => Promise.resolve(makeDef('first-def')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
      import: () => Promise.reject(new Error('unused')),
    };

    const replays: PipelineDefinitionReplayStore = {
      load: () => Promise.resolve({ entries: [], expired: [] }),
      save: (snapshot) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstSave = (): void => {
              savedSnapshots.push(snapshot);
              resolve();
            };
          });
        }
        return Promise.reject(new Error('disk full'));
      },
    };

    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(fakeService),
      replays,
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });

    // Start an initial write whose ledger save pauses in flight.
    const firstWrite = d.instruction(
      'core.pipeline.definition.upsert',
      createParams('Queued Save Isolation', 'p01h2-queued-first'),
      { caller: writer, metadata: { idempotencyKey: 'p01h2-queued-first' } },
    );
    while (!releaseFirstSave) await Promise.resolve();

    // Queue a recovered receipt while the first save is in flight; its own save fails.
    const tentativeKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-queued-tentative',
    );
    const recording = handlers.replays.recordRecoveredReceipt({
      operation: 'core.pipeline.definition.upsert',
      key: tentativeKey,
      fingerprint: pipelineDefinitionRequestFingerprint({ tentative: true }),
      receipt: {
        kind: 'definition',
        definitionId: 'tentative-def',
        revision: 1,
        checksum,
        enabled: true,
      },
      pinnedUntilPromoted: true,
    });

    releaseFirstSave();
    await firstWrite;
    await expect(recording).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });

    // The earlier save must NEVER have captured the tentative recovery receipt.
    expect(savedSnapshots).toHaveLength(1);
    expect(
      savedSnapshots[0]?.entries.some((entry) => entry.key === tentativeKey),
    ).toBe(false);
    await expect(
      handlers.replays.unpinPromotedReceipt(
        'core.pipeline.definition.upsert',
        tentativeKey,
      ),
    ).resolves.toBe(false);
  });

  it('prevents enablement replay from undoing a concurrent disable or re-enabling after checksum drift', async () => {
    const initialYaml =
      'pipeline:\n  name: Enablement Race\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const initialChecksum = pipelineDefinitionChecksum(initialYaml);
    const createdDef = await buildDispatcher().dispatcher.instruction(
      'core.pipeline.definition.upsert',
      createParams('Enablement Race', 'p01h2-enablement-seed'),
      { caller: writer, metadata: { idempotencyKey: 'p01h2-enablement-seed' } },
    );
    const { definitionId, revision, checksum } = createdDef.definition;
    created.push(definitionId);
    expect(checksum).not.toBe(initialChecksum);

    // Disable the workflow, then replay a disk-restored enablement receipt for
    // the same revision after an external YAML edit (same revision, drifted checksum).
    const baseDispatcher = buildDispatcher().dispatcher;
    await baseDispatcher.instruction(
      'core.pipeline.definition.setEnabled',
      {
        definitionId,
        enabled: false,
        _meta: { idempotencyKey: 'p01h2-disable-before' },
      },
      { caller: writer, metadata: { idempotencyKey: 'p01h2-disable-before' } },
    );

    const documentPath = join(getUserPipelinesDir(), `${definitionId}.yaml`);
    const originalText = readFileSync(documentPath, 'utf8');
    writeFileSync(
      documentPath,
      `${originalText}# drifted before enablement replay\n`,
    );

    const enablementKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-enablement-drifted',
    );
    const enablementParams = createParams(
      'Enablement Race',
      'p01h2-enablement-drifted',
    );
    const enablementLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: 'core.pipeline.definition.upsert',
          key: enablementKey,
          fingerprint: pipelineDefinitionRequestFingerprint(enablementParams),
          receipt: {
            kind: 'enablement',
            definitionId,
            revision,
            enabled: true,
            checksum,
          },
        },
      ],
      expired: [],
    };
    const { dispatcher: driftDispatcher } = buildDispatcher({
      replays: {
        load: () => Promise.resolve(enablementLedger),
        save: () => Promise.resolve(),
      },
    });
    await expect(
      driftDispatcher.instruction(
        'core.pipeline.definition.upsert',
        enablementParams,
        {
          caller: writer,
          metadata: { idempotencyKey: 'p01h2-enablement-drifted' },
        },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    // The drifted workflow must stay disabled (resumeEnablement did not re-enable it).
    const afterDrift = await driftDispatcher.query(
      'core.pipeline.definition.get',
      { definitionId },
      { caller: writer },
    );
    expect(afterDrift.definition.enabled).toBe(false);

    // Restore exact original text, then run a real lock-contention race where
    // setEnabled(false) holds the definition lock while enablement replay starts:
    // resumeEnablement must capture the pre-disable generation before waiting on
    // the lock and reject without re-enabling the workflow.
    writeFileSync(documentPath, originalText);
    const disabled = new Set<string>();
    const setEnabledCalls: Array<{ id: string; enabled: boolean }> = [];
    let releaseDisable: (() => void) | undefined;
    const racingService = createPipelineDefinitionService({
      ports: [
        {
          sources: ['user'],
          list: (): Promise<readonly []> => Promise.resolve([]),
          read: (
            _source,
            id,
          ): Promise<PipelineDefinitionSourceDocument | null> =>
            Promise.resolve(
              id === definitionId
                ? {
                    source: 'user',
                    definitionId,
                    name: 'Enablement Race',
                    description: '',
                    icon: '',
                    readonly: false,
                    revision,
                    owner: null,
                    createdAt: null,
                    updatedAt: null,
                    format: 'yaml',
                    text: originalText,
                    checksum,
                  }
                : null,
            ),
        },
      ],
      writer: {
        upsert: () => Promise.reject(new Error('unused')),
        copy: () => Promise.reject(new Error('unused')),
        delete: () => Promise.reject(new Error('unused')),
        revision: (id) =>
          Promise.resolve(id === definitionId ? revision : null),
      },
      disabledDefinitionIds: () => Promise.resolve(new Set(disabled)),
      setDefinitionEnabled: async (id, enabled) => {
        setEnabledCalls.push({ id, enabled });
        if (!enabled) {
          await new Promise<void>((resolve) => {
            releaseDisable = resolve;
          });
          disabled.add(id);
        } else {
          disabled.delete(id);
        }
      },
    });
    const raceHandlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(racingService),
      replays: {
        load: () => Promise.resolve(enablementLedger),
        save: () => Promise.resolve(),
      },
    });
    const raceDispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: raceHandlers.queries,
        instructions: raceHandlers.instructions,
        streams: {},
      },
    });

    const disableCall = raceDispatcher.instruction(
      'core.pipeline.definition.setEnabled',
      {
        definitionId,
        enabled: false,
        _meta: { idempotencyKey: 'p01h2-disable-race' },
      },
      { caller: writer, metadata: { idempotencyKey: 'p01h2-disable-race' } },
    );
    while (!releaseDisable) await Promise.resolve();

    // Start enablement replay while setEnabled(false) holds the definition lock.
    const replayCall = raceDispatcher.instruction(
      'core.pipeline.definition.upsert',
      enablementParams,
      {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-enablement-drifted' },
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    releaseDisable();

    await disableCall;
    await expect(replayCall).rejects.toMatchObject({
      payload: { kind: 'conflict', code: 'core.pipeline.revisionConflict' },
    });
    expect(disabled.has(definitionId)).toBe(true);
    expect(setEnabledCalls).toEqual([{ id: definitionId, enabled: false }]);
  });

  it('routes transient checksum-read errors through resumable-write and rejects confirmed checksum drift without acknowledging unapplied disable', async () => {
    const yaml =
      'pipeline:\n  name: Disable Check\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const currentText = yaml;
    let saved = false;
    let failReadWithContextMismatch = true;
    const disabled = new Set<string>();
    const setEnabledCalls: Array<{ id: string; enabled: boolean }> = [];
    const savedDoc: PipelineDefinitionSourceDocument = {
      source: 'user',
      definitionId: 'def-disable-check',
      name: 'Disable Check',
      description: '',
      icon: '',
      readonly: false,
      revision: 1,
      owner: null,
      createdAt: null,
      updatedAt: null,
      format: 'yaml',
      text: yaml,
      checksum: pipelineDefinitionChecksum(yaml),
    };
    const svc = createPipelineDefinitionService({
      ports: [
        {
          sources: ['user'],
          list: (): Promise<readonly []> => Promise.resolve([]),
          read: (): Promise<PipelineDefinitionSourceDocument | null> => {
            if (failReadWithContextMismatch)
              return Promise.reject(
                pipelineDefinitionError(
                  'core.pipeline.contextMismatch',
                  'Workflow unavailable (context-mismatch)',
                ),
              );
            return Promise.resolve({
              ...savedDoc,
              text: currentText,
              checksum: pipelineDefinitionChecksum(currentText),
            });
          },
        },
      ],
      writer: {
        upsert: () => {
          saved = true;
          return Promise.resolve(savedDoc);
        },
        copy: () => Promise.reject(new Error('unused')),
        delete: () => Promise.reject(new Error('unused')),
        revision: () => Promise.resolve(saved ? 1 : null),
      },
      disabledDefinitionIds: () => Promise.resolve(new Set(disabled)),
      setDefinitionEnabled: (id, enabled) => {
        setEnabledCalls.push({ id, enabled });
        if (enabled) disabled.delete(id);
        else disabled.add(id);
        return Promise.resolve();
      },
    });
    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(svc),
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });
    const params: PipelineDefinitionUpsertParams = {
      ...createParams('Disable Check', 'p01h2-disable-context-err'),
      document: yaml,
      enabled: false,
    };

    // 1. Transient context-validation failure during post-write checksum read must
    // NOT return success with enabled: true; it routes through resumable-write.
    await expect(
      d.instruction('core.pipeline.definition.upsert', params, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-disable-context-err' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.sourceUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(setEnabledCalls).toEqual([]);
    expect(disabled.has('def-disable-check')).toBe(false);

    // 2. Once transient context validation clears and checksum matches, retry
    // finishes setEnabled(false).
    failReadWithContextMismatch = false;
    const finished = await d.instruction(
      'core.pipeline.definition.upsert',
      params,
      {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-disable-context-err' },
      },
    );
    expect(finished.definition.enabled).toBe(false);
    expect(disabled.has('def-disable-check')).toBe(true);
    expect(setEnabledCalls).toEqual([
      { id: 'def-disable-check', enabled: false },
    ]);

    // 3. Post-commit checksum drift on a fresh keyed update with
    // expectedRevision: null rejects with revisionConflict AND retains a
    // settled receipt so resending the same key never repeats the write.
    let upsertCalls = 0;
    let storedLedger: PipelineDefinitionReplayLedger = {
      entries: [],
      expired: [],
    };
    let driftText = yaml;
    const driftDoc: PipelineDefinitionSourceDocument = {
      ...savedDoc,
      definitionId: 'def-drift-once',
      revision: 2,
    };
    const driftSvc = createPipelineDefinitionService({
      ports: [
        {
          sources: ['user'],
          list: (): Promise<readonly []> => Promise.resolve([]),
          read: (): Promise<PipelineDefinitionSourceDocument | null> =>
            Promise.resolve({
              ...driftDoc,
              text: driftText,
              checksum: pipelineDefinitionChecksum(driftText),
            }),
        },
      ],
      writer: {
        upsert: () => {
          upsertCalls += 1;
          // Simulate an intervening external edit at the same revision right
          // after commit and before post-write enablement runs.
          driftText = `${yaml}# intervening edit at same revision\n`;
          return Promise.resolve(driftDoc);
        },
        copy: () => Promise.reject(new Error('unused')),
        delete: () => Promise.reject(new Error('unused')),
        revision: () => Promise.resolve(2),
      },
      disabledDefinitionIds: () => Promise.resolve(new Set<string>()),
      setDefinitionEnabled: () => {
        throw new Error('must not apply enablement after drift');
      },
    });
    const buildDriftDispatcher = (): CanopyDispatcher<
      typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
      Record<never, never>
    > => {
      const h = createCorePipelineDefinitionHandlers({
        authorityId: 'local-desktop',
        load: () => Promise.resolve(driftSvc),
        replays: {
          load: () => Promise.resolve(storedLedger),
          save: (next) => {
            storedLedger = next;
            return Promise.resolve();
          },
        },
      });
      return createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
          instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: h.queries,
          instructions: h.instructions,
          streams: {},
        },
      });
    };
    const driftParams: PipelineDefinitionUpsertParams = {
      ...createParams('Drift Once', 'p01h2-drift-once'),
      definitionId: 'def-drift-once',
      expectedRevision: null,
      document: yaml,
      enabled: false,
    };
    const driftDispatcher = buildDriftDispatcher();
    await expect(
      driftDispatcher.instruction(
        'core.pipeline.definition.upsert',
        driftParams,
        { caller: writer, metadata: { idempotencyKey: 'p01h2-drift-once' } },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        code: 'core.pipeline.revisionConflict',
      },
    });
    expect(upsertCalls).toBe(1);

    // Same-process resend AND post-restart resend must both refuse with
    // failed_precondition without repeating writer.upsert.
    await expect(
      driftDispatcher.instruction(
        'core.pipeline.definition.upsert',
        driftParams,
        { caller: writer, metadata: { idempotencyKey: 'p01h2-drift-once' } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    await expect(
      buildDriftDispatcher().instruction(
        'core.pipeline.definition.upsert',
        driftParams,
        { caller: writer, metadata: { idempotencyKey: 'p01h2-drift-once' } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(upsertCalls).toBe(1);
  });

  it('blocks duplicate curated imports when secure storage is unavailable or sidecar staging fails after commit', async () => {
    const tempDir = join(
      getCanopyDataDir(),
      `p01h2-curated-replay-${Date.now()}`,
    );
    mkdirSync(tempDir, { recursive: true });
    const replaysFile = join(tempDir, 'pipeline-definition-replays.json');
    const sidecarFile = join(
      tempDir,
      'pipeline-definition-replay-sidecar-v1.cwfenc',
    );
    const importCaller: CanopyCallerDescriptor = {
      ...writer,
      grants: [
        PIPELINE_GRANTS.read,
        PIPELINE_GRANTS.write,
        ...PIPELINE_DEFINITION_IMPORT_GRANTS,
      ],
    };
    const curatedParams = {
      remoteDefinitionId: `curated:${GOLDEN_CURATED_KEY}`,
      expectedRemoteVersion: null,
      nameOverride: 'Phase 01h2 Curated Guard',
      targetScope: {},
      _meta: { idempotencyKey: 'p01h2-curated-unavailable' },
    };
    const userIds = (): string[] =>
      (listStoredPipelines().data ?? [])
        .filter((info) => info.source === 'user')
        .map((info) => info.id);
    const beforeIds = userIds();

    try {
      // 1. Missing sidecar + unavailable metadata key fails BEFORE running the import.
      const unavailableStore = createPortableReplayStore({
        filePath: () => replaysFile,
        write: (target, contents) => {
          writeFileSync(target, contents, 'utf8');
          return Promise.resolve();
        },
        sidecar: {
          prepareWrite: () =>
            Promise.reject(new Error('metadata key unavailable')),
          load: () => Promise.resolve({ committed: { entries: [] } }),
          save: () => Promise.reject(new Error('metadata key unavailable')),
        },
      });
      await expect(
        buildDispatcher({ replays: unavailableStore }).dispatcher.instruction(
          'core.pipeline.definition.import',
          curatedParams,
          {
            caller: importCaller,
            metadata: { idempotencyKey: 'p01h2-curated-unavailable' },
          },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(userIds()).toEqual(beforeIds);

      // 2. If prepareWrite passes and the curated import commits, but sidecar
      // staging fails afterward, a durable stripped JSON marker is still written
      // so retrying with the same key after restart fails closed with no duplicate.
      const stagingParams = {
        ...curatedParams,
        _meta: { idempotencyKey: 'p01h2-curated-staging-fail' },
      };
      const stagingFailStore = createPortableReplayStore({
        filePath: () => replaysFile,
        write: (target, contents) => {
          writeFileSync(target, contents, 'utf8');
          return Promise.resolve();
        },
        sidecar: createPipelineDefinitionReplaySidecar({
          filePath: () => sidecarFile,
          writeFile: () => Promise.reject(new Error('sidecar seal disk error')),
        }),
      });
      const first = await buildDispatcher({
        replays: stagingFailStore,
      }).dispatcher.instruction(
        'core.pipeline.definition.import',
        stagingParams,
        {
          caller: importCaller,
          metadata: { idempotencyKey: 'p01h2-curated-staging-fail' },
        },
      );
      created.push(first.definition.definitionId);
      const afterFirstIds = userIds();
      expect(afterFirstIds).toContain(first.definition.definitionId);

      // Simulate restart with a fresh dispatcher reading the same files.
      const restartedStore = createPortableReplayStore({
        filePath: () => replaysFile,
        write: (target, contents) => {
          writeFileSync(target, contents, 'utf8');
          return Promise.resolve();
        },
        sidecar: createPipelineDefinitionReplaySidecar({
          filePath: () => sidecarFile,
          writeFile: (target, data) => {
            writeFileSync(target, data);
            return Promise.resolve();
          },
        }),
      });
      await expect(
        buildDispatcher({ replays: restartedStore }).dispatcher.instruction(
          'core.pipeline.definition.import',
          stagingParams,
          {
            caller: importCaller,
            metadata: { idempotencyKey: 'p01h2-curated-staging-fail' },
          },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
      });
      expect(userIds()).toEqual(afterFirstIds);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('executes only once when concurrent requests share an unused idempotency key across async prepareWrite', async () => {
    const yaml =
      'pipeline:\n  name: Concurrent Import\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    let importCalls = 0;
    let releasePrepare: (() => void) | undefined;
    let prepareWaiters = 0;
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: (id) =>
        Promise.resolve({
          definitionId: id,
          scope: {},
          source: 'user',
          owner: null,
          name: 'Concurrent Import',
          description: '',
          icon: '',
          enabled: true,
          readonly: false,
          format: 'yaml',
          revision: 1,
          checksum,
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: yaml,
          normalized: null,
          diagnostics: [],
        }),
      upsert: () => Promise.reject(new Error('unused')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: async () => {
        importCalls += 1;
        const id = `curated-copy-${importCalls}`;
        await Promise.resolve();
        return {
          definition: {
            definitionId: id,
            scope: {},
            source: 'user',
            owner: null,
            name: 'Concurrent Import',
            description: '',
            icon: '',
            enabled: true,
            readonly: false,
            format: 'yaml',
            revision: 1,
            checksum,
            triggerTypes: ['dispatch'],
            executionScopes: ['directory'],
            createdAt: null,
            updatedAt: null,
            document: yaml,
            normalized: null,
            diagnostics: [],
          },
          remoteDefinitionId: 'curated:example',
          remoteVersion: 'v1',
        };
      },
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };
    const gate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(svc),
      replays: {
        load: () => Promise.resolve({ entries: [], expired: [] }),
        save: () => Promise.resolve(),
        prepareWrite: async () => {
          prepareWaiters += 1;
          await gate;
        },
      },
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });
    const importCaller: CanopyCallerDescriptor = {
      ...writer,
      grants: [
        PIPELINE_GRANTS.read,
        PIPELINE_GRANTS.write,
        ...PIPELINE_DEFINITION_IMPORT_GRANTS,
      ],
    };
    const importParams = {
      remoteDefinitionId: 'curated:example',
      expectedRemoteVersion: 'v1',
      nameOverride: null,
      targetScope: {},
      _meta: { idempotencyKey: 'p01h2-concurrent-key' },
    };

    const firstCall = d.instruction(
      'core.pipeline.definition.import',
      importParams,
      {
        caller: importCaller,
        metadata: { idempotencyKey: 'p01h2-concurrent-key' },
      },
    );
    const secondCall = d.instruction(
      'core.pipeline.definition.import',
      importParams,
      {
        caller: importCaller,
        metadata: { idempotencyKey: 'p01h2-concurrent-key' },
      },
    );
    while (prepareWaiters < 2) await Promise.resolve();
    releasePrepare?.();

    const [firstResult, secondResult] = await Promise.all([
      firstCall,
      secondCall,
    ]);
    expect(importCalls).toBe(1);
    expect(firstResult.definition.definitionId).toBe('curated-copy-1');
    expect(secondResult.definition.definitionId).toBe('curated-copy-1');
  });

  it('keeps unrelated oldest receipts available when a recovered receipt save fails and rolls back at REPLAY_LIMIT', async () => {
    const yaml =
      'pipeline:\n  name: Eviction Isolation\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    const oldestParams = createParams('Oldest Receipt', 'p01h2-oldest-0');
    const oldestKey = pipelineDefinitionReplayKey(writer, 'p01h2-oldest-0');
    const initialEntries = [
      {
        operation: 'core.pipeline.definition.upsert' as const,
        key: oldestKey,
        fingerprint: pipelineDefinitionRequestFingerprint(oldestParams),
        receipt: {
          kind: 'definition' as const,
          definitionId: 'def-oldest-0',
          revision: 1,
          checksum,
          enabled: true,
        },
      },
      ...Array.from({ length: 255 }, (_, idx) => {
        const keyName = `p01h2-filler-${idx + 1}`;
        const p = createParams(`Filler ${idx + 1}`, keyName);
        return {
          operation: 'core.pipeline.definition.upsert' as const,
          key: pipelineDefinitionReplayKey(writer, keyName),
          fingerprint: pipelineDefinitionRequestFingerprint(p),
          receipt: {
            kind: 'definition' as const,
            definitionId: `def-filler-${idx + 1}`,
            revision: 1,
            checksum,
            enabled: true,
          },
        };
      }),
    ];

    let rejectRecoverySave: ((error: Error) => void) | undefined;
    let saveCalls = 0;
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: (id) =>
        Promise.resolve({
          definitionId: id,
          scope: {},
          source: 'user',
          owner: null,
          name: 'Oldest Receipt',
          description: '',
          icon: '',
          enabled: true,
          readonly: false,
          format: 'yaml',
          revision: 1,
          checksum,
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: yaml,
          normalized: null,
          diagnostics: [],
        }),
      upsert: () => Promise.reject(new Error('must not re-run oldest')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };
    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(svc),
      replays: {
        load: () => Promise.resolve({ entries: initialEntries, expired: [] }),
        save: () => {
          saveCalls += 1;
          if (saveCalls === 1) {
            return new Promise<void>((_, reject) => {
              rejectRecoverySave = reject;
            });
          }
          return Promise.resolve();
        },
      },
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });

    const recoveredParams = createParams('Recovered', 'p01h2-recovered-fail');
    const recoveryCall = handlers.replays.recordRecoveredReceipt({
      operation: 'core.pipeline.definition.upsert',
      key: pipelineDefinitionReplayKey(writer, 'p01h2-recovered-fail'),
      fingerprint: pipelineDefinitionRequestFingerprint(recoveredParams),
      receipt: {
        kind: 'definition',
        definitionId: 'def-recovered-fail',
        revision: 1,
        checksum,
        enabled: true,
      },
    });
    while (!rejectRecoverySave) await Promise.resolve();

    // Dispatching the oldest receipt while the unpinned recovery save is in
    // flight must wait for commit/rollback and succeed once recovery fails.
    const oldestReplay = d.instruction(
      'core.pipeline.definition.upsert',
      oldestParams,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-oldest-0' } },
    );
    await Promise.resolve();
    rejectRecoverySave(new Error('disk full during recovery'));

    await expect(recoveryCall).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    const replayedOldest = await oldestReplay;
    expect(replayedOldest.definition.definitionId).toBe('def-oldest-0');
  });

  it('persists eviction and expiry markers when an unchanged replay settles and evicts an older receipt', async () => {
    const yaml =
      'pipeline:\n  name: Evict On Replay\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    const oldestParams = createParams('Oldest', 'p01h2-settle-evict-0');
    const oldestKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-settle-evict-0',
    );
    const replayedParams = createParams('Last', 'p01h2-settle-evict-255');
    const replayedKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-settle-evict-255',
    );
    let persistedLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: 'core.pipeline.definition.upsert',
          key: oldestKey,
          fingerprint: pipelineDefinitionRequestFingerprint(oldestParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-evict-0',
            revision: 1,
            checksum,
            enabled: true,
          },
        },
        ...Array.from({ length: 254 }, (_, idx) => {
          const name = `p01h2-settle-evict-${idx + 1}`;
          const p = createParams(`Item ${idx + 1}`, name);
          return {
            operation: 'core.pipeline.definition.upsert' as const,
            key: pipelineDefinitionReplayKey(writer, name),
            fingerprint: pipelineDefinitionRequestFingerprint(p),
            receipt: {
              kind: 'definition' as const,
              definitionId: `def-evict-${idx + 1}`,
              revision: 1,
              checksum,
              enabled: true,
            },
          };
        }),
        {
          operation: 'core.pipeline.definition.upsert',
          key: replayedKey,
          fingerprint: pipelineDefinitionRequestFingerprint(replayedParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-evict-255',
            revision: 1,
            checksum,
            enabled: true,
          },
        },
      ],
      expired: [],
    };

    let releaseGet: (() => void) | undefined;
    const defFor = (definitionId: string): PipelineDefinition => ({
      definitionId,
      scope: {},
      source: 'user',
      owner: null,
      name: definitionId,
      description: '',
      icon: '',
      enabled: true,
      readonly: false,
      format: 'yaml',
      revision: 1,
      checksum,
      triggerTypes: ['dispatch'],
      executionScopes: ['directory'],
      createdAt: null,
      updatedAt: null,
      document: yaml,
      normalized: null,
      diagnostics: [],
    });
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: async (id) => {
        if (id === 'def-evict-255') {
          await new Promise<void>((resolve) => {
            releaseGet = resolve;
          });
        }
        return defFor(id);
      },
      upsert: () => Promise.resolve(defFor('def-evict-256')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };
    const build = (): CanopyDispatcher<
      typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
      Record<never, never>
    > => {
      const h = createCorePipelineDefinitionHandlers({
        authorityId: 'local-desktop',
        load: () => Promise.resolve(svc),
        replays: {
          load: () => Promise.resolve(persistedLedger),
          save: (next) => {
            persistedLedger = next;
            return Promise.resolve();
          },
        },
      });
      return createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
          instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: h.queries,
          instructions: h.instructions,
          streams: {},
        },
      });
    };

    const first = build();
    // 1. Start replay of stored entry #255 so it becomes in-flight.
    const inflightReplay = first.instruction(
      'core.pipeline.definition.upsert',
      replayedParams,
      {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-settle-evict-255' },
      },
    );
    while (!releaseGet) await Promise.resolve();

    // 2. While #255 is in-flight, commit a new write #256 (fills evictable to 256).
    const freshParams = createParams('Fresh 256', 'p01h2-settle-evict-256');
    await first.instruction('core.pipeline.definition.upsert', freshParams, {
      caller: writer,
      metadata: { idempotencyKey: 'p01h2-settle-evict-256' },
    });
    expect(persistedLedger.expired).toEqual([]);

    // 3. Settling the unchanged replay #255 pushes evictable count to 257 and
    // evicts #0; that eviction must be persisted to the store immediately.
    releaseGet();
    await inflightReplay;
    expect(persistedLedger.expired).toEqual([
      { operation: 'core.pipeline.definition.upsert', key: oldestKey },
    ]);

    // 4. After restart, #0 is rejected as expired rather than replayed.
    await expect(
      build().instruction('core.pipeline.definition.upsert', oldestParams, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-settle-evict-0' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
  });

  it('serializes replay settlement with unpin so FIFO evictions are persisted across restart', async () => {
    const yaml =
      'pipeline:\n  name: Unpin Settle Race\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    const oldestParams = createParams('Oldest', 'p01h2-unpin-race-0');
    const oldestKey = pipelineDefinitionReplayKey(writer, 'p01h2-unpin-race-0');
    const pinnedParams = createParams('Pinned', 'p01h2-unpin-race-pinned');
    const pinnedKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-unpin-race-pinned',
    );
    const inflightParams = createParams(
      'Inflight',
      'p01h2-unpin-race-inflight',
    );
    const inflightKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-unpin-race-inflight',
    );

    // 255 evictable + 1 pinned + 1 stored entry that will be in-flight during unpin.
    let persistedLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: 'core.pipeline.definition.upsert',
          key: oldestKey,
          fingerprint: pipelineDefinitionRequestFingerprint(oldestParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-unpin-race-0',
            revision: 1,
            checksum,
            enabled: true,
          },
        },
        ...Array.from({ length: 254 }, (_, idx) => {
          const name = `p01h2-unpin-race-${idx + 1}`;
          const p = createParams(`Item ${idx + 1}`, name);
          return {
            operation: 'core.pipeline.definition.upsert' as const,
            key: pipelineDefinitionReplayKey(writer, name),
            fingerprint: pipelineDefinitionRequestFingerprint(p),
            receipt: {
              kind: 'definition' as const,
              definitionId: `def-unpin-race-${idx + 1}`,
              revision: 1,
              checksum,
              enabled: true,
            },
          };
        }),
        {
          operation: 'core.pipeline.definition.upsert',
          key: pinnedKey,
          fingerprint: pipelineDefinitionRequestFingerprint(pinnedParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-unpin-race-pinned',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
        {
          operation: 'core.pipeline.definition.upsert',
          key: inflightKey,
          fingerprint: pipelineDefinitionRequestFingerprint(inflightParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-unpin-race-inflight',
            revision: 1,
            checksum,
            enabled: true,
          },
        },
      ],
      expired: [],
    };

    let releaseGet: (() => void) | undefined;
    let releaseUnpinSave: (() => void) | undefined;
    let saveCalls = 0;
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: async (id) => {
        if (id === 'def-unpin-race-inflight') {
          await new Promise<void>((resolve) => {
            releaseGet = resolve;
          });
        }
        return {
          definitionId: id,
          scope: {},
          source: 'user',
          owner: null,
          name: id,
          description: '',
          icon: '',
          enabled: true,
          readonly: false,
          format: 'yaml',
          revision: 1,
          checksum,
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: yaml,
          normalized: null,
          diagnostics: [],
        };
      },
      upsert: () => Promise.reject(new Error('unused')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };

    const build = (): {
      dispatcher: CanopyDispatcher<
        typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        Record<never, never>
      >;
      handlers: CorePipelineDefinitionHandlers;
    } => {
      const h = createCorePipelineDefinitionHandlers({
        authorityId: 'local-desktop',
        load: () => Promise.resolve(svc),
        replays: {
          load: () => Promise.resolve(persistedLedger),
          save: async (next) => {
            saveCalls += 1;
            if (saveCalls === 1) {
              await new Promise<void>((resolve) => {
                releaseUnpinSave = resolve;
              });
            }
            persistedLedger = next;
          },
        },
      });
      return {
        handlers: h,
        dispatcher: createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
            instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: {
            queries: h.queries,
            instructions: h.instructions,
            streams: {},
          },
        }),
      };
    };

    const { dispatcher: d, handlers: h } = build();
    // 1. Start unchanged replay of stored entry so it is in-flight.
    const replayCall = d.instruction(
      'core.pipeline.definition.upsert',
      inflightParams,
      {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-unpin-race-inflight' },
      },
    );
    while (!releaseGet) await Promise.resolve();

    // 2. Start unpin while replay is in-flight (projected evictable = 256, 0 evictions).
    const unpinCall = h.replays.unpinPromotedReceipt(
      'core.pipeline.definition.upsert',
      pinnedKey,
    );
    while (!releaseUnpinSave) await Promise.resolve();

    // 3. Complete the in-flight replay while unpin's save is still pending;
    // settlement must wait for unpin commit, observe evictable = 257, and
    // persist the eviction of oldestKey.
    releaseGet();
    await Promise.resolve();
    await Promise.resolve();
    releaseUnpinSave();

    await expect(unpinCall).resolves.toBe(true);
    await replayCall;

    expect(persistedLedger.expired).toEqual([
      { operation: 'core.pipeline.definition.upsert', key: oldestKey },
    ]);
    expect(
      persistedLedger.entries.some((entry) => entry.key === oldestKey),
    ).toBe(false);

    // 4. Restart must reject oldestKey as expired.
    await expect(
      build().dispatcher.instruction(
        'core.pipeline.definition.upsert',
        oldestParams,
        {
          caller: writer,
          metadata: { idempotencyKey: 'p01h2-unpin-race-0' },
        },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
  });

  it('serializes concurrent replay admission with unpin so disk and live eviction stay identical', async () => {
    const yaml =
      'pipeline:\n  name: Unpin Admission Race\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    const oldestParams = createParams('Oldest', 'p01h2-admit-race-0');
    const oldestKey = pipelineDefinitionReplayKey(writer, 'p01h2-admit-race-0');
    const secondParams = createParams('Second', 'p01h2-admit-race-1');
    const secondKey = pipelineDefinitionReplayKey(writer, 'p01h2-admit-race-1');
    const pinnedParams = createParams('Pinned', 'p01h2-admit-race-pinned');
    const pinnedKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-admit-race-pinned',
    );

    // 256 evictable entries + 1 pinned entry so unpinning projects evicting #0.
    let persistedLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: 'core.pipeline.definition.upsert',
          key: oldestKey,
          fingerprint: pipelineDefinitionRequestFingerprint(oldestParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-admit-0',
            revision: 1,
            checksum,
            enabled: true,
          },
        },
        {
          operation: 'core.pipeline.definition.upsert',
          key: secondKey,
          fingerprint: pipelineDefinitionRequestFingerprint(secondParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-admit-1',
            revision: 1,
            checksum,
            enabled: true,
          },
        },
        ...Array.from({ length: 254 }, (_, idx) => {
          const name = `p01h2-admit-race-${idx + 2}`;
          const p = createParams(`Item ${idx + 2}`, name);
          return {
            operation: 'core.pipeline.definition.upsert' as const,
            key: pipelineDefinitionReplayKey(writer, name),
            fingerprint: pipelineDefinitionRequestFingerprint(p),
            receipt: {
              kind: 'definition' as const,
              definitionId: `def-admit-${idx + 2}`,
              revision: 1,
              checksum,
              enabled: true,
            },
          };
        }),
        {
          operation: 'core.pipeline.definition.upsert',
          key: pinnedKey,
          fingerprint: pipelineDefinitionRequestFingerprint(pinnedParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-admit-pinned',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };

    let releaseUnpinSave: (() => void) | undefined;
    let saveCalls = 0;
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: (id) =>
        Promise.resolve({
          definitionId: id,
          scope: {},
          source: 'user',
          owner: null,
          name: id,
          description: '',
          icon: '',
          enabled: true,
          readonly: false,
          format: 'yaml',
          revision: 1,
          checksum,
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: yaml,
          normalized: null,
          diagnostics: [],
        }),
      upsert: () => Promise.reject(new Error('unused')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };
    const build = (): {
      dispatcher: CanopyDispatcher<
        typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        Record<never, never>
      >;
      handlers: CorePipelineDefinitionHandlers;
    } => {
      const h = createCorePipelineDefinitionHandlers({
        authorityId: 'local-desktop',
        load: () => Promise.resolve(svc),
        replays: {
          load: () => Promise.resolve(persistedLedger),
          save: async (next) => {
            saveCalls += 1;
            if (saveCalls === 1) {
              await new Promise<void>((resolve) => {
                releaseUnpinSave = resolve;
              });
            }
            persistedLedger = next;
          },
        },
      });
      return {
        handlers: h,
        dispatcher: createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
            instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: {
            queries: h.queries,
            instructions: h.instructions,
            streams: {},
          },
        }),
      };
    };

    const { dispatcher: d, handlers: h } = build();
    const unpinCall = h.replays.unpinPromotedReceipt(
      'core.pipeline.definition.upsert',
      pinnedKey,
    );
    while (!releaseUnpinSave) await Promise.resolve();

    // Start concurrent replays of #1 and #0 while unpin save is in flight.
    // Admission must wait for unpin commit so #1 does not drop evictableCount
    // and spare #0 in memory after #0 was persisted as expired on disk.
    const secondReplay = d.instruction(
      'core.pipeline.definition.upsert',
      secondParams,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-admit-race-1' } },
    );
    const oldestReplay = d.instruction(
      'core.pipeline.definition.upsert',
      oldestParams,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-admit-race-0' } },
    );
    await Promise.resolve();
    await Promise.resolve();
    releaseUnpinSave();

    await expect(unpinCall).resolves.toBe(true);
    await expect(secondReplay).resolves.toMatchObject({
      definition: { definitionId: 'def-admit-1' },
    });
    await expect(oldestReplay).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(persistedLedger.expired).toEqual([
      { operation: 'core.pipeline.definition.upsert', key: oldestKey },
    ]);

    // Also verify same-tick interleaving where replay admission and unpin both
    // resume right as load() settles: live and restarted outcomes must match.
    let raceLedger: PipelineDefinitionReplayLedger = {
      entries: [
        ...Array.from({ length: 128 }, (_, index) => {
          const p = createParams(`Race ${index}`, `p01h2-tick-race-${index}`);
          return {
            operation: 'core.pipeline.definition.upsert' as const,
            key: pipelineDefinitionReplayKey(
              writer,
              `p01h2-tick-race-${index}`,
            ),
            fingerprint: pipelineDefinitionRequestFingerprint(p),
            receipt: {
              kind: 'definition' as const,
              definitionId: `def-tick-${index}`,
              revision: 1,
              checksum,
              enabled: true,
            },
          };
        }),
        {
          operation: 'core.pipeline.definition.upsert' as const,
          key: pipelineDefinitionReplayKey(writer, 'p01h2-tick-race-pinned'),
          fingerprint: pipelineDefinitionRequestFingerprint(
            createParams('Race Pinned', 'p01h2-tick-race-pinned'),
          ),
          receipt: {
            kind: 'definition' as const,
            definitionId: 'def-tick-pinned',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    const raceOldestParams = createParams('Race 0', 'p01h2-tick-race-0');
    const raceOldestKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-tick-race-0',
    );
    const racePinnedKey = pipelineDefinitionReplayKey(
      writer,
      'p01h2-tick-race-pinned',
    );
    let releaseRaceLoad: (() => void) | undefined;
    let releaseRaceSave: (() => void) | undefined;
    const raceHandlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(svc),
      replays: {
        load: () =>
          new Promise<PipelineDefinitionReplayLedger>((resolve) => {
            releaseRaceLoad = (): void => resolve(raceLedger);
          }),
        save: async (next) => {
          if (!releaseRaceSave) {
            await new Promise<void>((resolve) => {
              releaseRaceSave = resolve;
            });
          }
          raceLedger = next;
        },
      },
    });
    const raceDispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: raceHandlers.queries,
        instructions: raceHandlers.instructions,
        streams: {},
      },
    });
    const raceUnpin = raceHandlers.replays.unpinPromotedReceipt(
      'core.pipeline.definition.upsert',
      racePinnedKey,
    );
    const raceReplay = raceDispatcher.instruction(
      'core.pipeline.definition.upsert',
      raceOldestParams,
      { caller: writer, metadata: { idempotencyKey: 'p01h2-tick-race-0' } },
    );
    while (!releaseRaceLoad) await Promise.resolve();
    releaseRaceLoad();
    while (!releaseRaceSave) await Promise.resolve();
    await Promise.resolve();
    releaseRaceSave();
    await expect(raceUnpin).resolves.toBe(true);
    const liveOutcome = await raceReplay.then(
      () => 'replayed' as const,
      () => 'expired' as const,
    );
    const persistedExpired = raceLedger.expired.some(
      (entry) => entry.key === raceOldestKey,
    );
    expect(persistedExpired).toBe(liveOutcome === 'expired');
  });

  it('does not invoke prepareWrite, write, or resume after aborting during admission waits', async () => {
    const yaml =
      'pipeline:\n  name: Abort Check\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    const pinnedParams = createParams('Pinned Abort', 'p01h2-abort-pinned');
    const pinnedKey = pipelineDefinitionReplayKey(writer, 'p01h2-abort-pinned');
    let persistedLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: 'core.pipeline.definition.upsert',
          key: pinnedKey,
          fingerprint: pipelineDefinitionRequestFingerprint(pinnedParams),
          receipt: {
            kind: 'definition',
            definitionId: 'def-abort-pinned',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    let releaseUnpinSave: (() => void) | undefined;
    let releasePrepareWrite: (() => void) | undefined;
    let prepareWriteCalls = 0;
    let upsertCalls = 0;
    let setEnabledCalls = 0;
    let failFirstEnable = true;
    const savedDoc: PipelineDefinitionSourceDocument = {
      source: 'user',
      definitionId: 'def-abort-resumable',
      name: 'Abort Resumable',
      description: '',
      icon: '',
      readonly: false,
      revision: 1,
      owner: null,
      createdAt: null,
      updatedAt: null,
      format: 'yaml',
      text: yaml,
      checksum,
    };
    const svc = createPipelineDefinitionService({
      ports: [
        {
          sources: ['user'],
          list: (): Promise<readonly []> => Promise.resolve([]),
          read: (): Promise<PipelineDefinitionSourceDocument | null> =>
            Promise.resolve(savedDoc),
        },
      ],
      writer: {
        upsert: () => {
          upsertCalls += 1;
          return Promise.resolve(savedDoc);
        },
        copy: () => Promise.reject(new Error('unused')),
        delete: () => Promise.reject(new Error('unused')),
        revision: () => Promise.resolve(upsertCalls > 0 ? 1 : null),
      },
      disabledDefinitionIds: () => Promise.resolve(new Set<string>()),
      setDefinitionEnabled: () => {
        setEnabledCalls += 1;
        if (failFirstEnable) {
          failFirstEnable = false;
          return Promise.reject(new Error('enable-transient'));
        }
        return Promise.resolve();
      },
    });
    const h = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(svc),
      replays: {
        load: () => Promise.resolve(persistedLedger),
        prepareWrite: async () => {
          prepareWriteCalls += 1;
          if (prepareWriteCalls === 2) {
            await new Promise<void>((resolve) => {
              releasePrepareWrite = resolve;
            });
          }
        },
        save: async (next) => {
          if (
            !releaseUnpinSave &&
            next.entries.every((e) => !e.pinnedUntilPromoted)
          ) {
            await new Promise<void>((resolve) => {
              releaseUnpinSave = resolve;
            });
          }
          persistedLedger = next;
        },
      },
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: h.queries,
        instructions: h.instructions,
        streams: {},
      },
    });

    // Seed a stored resumable write first (uses prepareWrite call #1).
    const resumableParams: PipelineDefinitionUpsertParams = {
      ...createParams('Abort Resumable', 'p01h2-abort-resumable'),
      document: yaml,
      enabled: false,
    };
    await expect(
      d.instruction('core.pipeline.definition.upsert', resumableParams, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-abort-resumable' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(upsertCalls).toBe(1);
    expect(setEnabledCalls).toBe(1);

    // 1. Abort while waiting on prepareWrite (call #2): writer.upsert must NOT run.
    const prepareAbort = new AbortController();
    const prepareWritePending = d.instruction(
      'core.pipeline.definition.upsert',
      createParams('Abort Prepare', 'p01h2-abort-prepare'),
      {
        caller: writer,
        signal: prepareAbort.signal,
        metadata: { idempotencyKey: 'p01h2-abort-prepare' },
      },
    );
    while (!releasePrepareWrite) await Promise.resolve();
    prepareAbort.abort();
    releasePrepareWrite();
    await expect(prepareWritePending).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(upsertCalls).toBe(1);

    // 2. Abort both a fresh write and a stored resume while waiting on activeMutation.
    const unpinPending = h.replays.unpinPromotedReceipt(
      'core.pipeline.definition.upsert',
      pinnedKey,
    );
    while (!releaseUnpinSave) await Promise.resolve();

    const freshAbort = new AbortController();
    const freshPending = d.instruction(
      'core.pipeline.definition.upsert',
      createParams('Abort Gate', 'p01h2-abort-gate'),
      {
        caller: writer,
        signal: freshAbort.signal,
        metadata: { idempotencyKey: 'p01h2-abort-gate' },
      },
    );
    const resumeAbort = new AbortController();
    const resumePending = d.instruction(
      'core.pipeline.definition.upsert',
      resumableParams,
      {
        caller: writer,
        signal: resumeAbort.signal,
        metadata: { idempotencyKey: 'p01h2-abort-resumable' },
      },
    );
    await Promise.resolve();
    freshAbort.abort();
    resumeAbort.abort();
    releaseUnpinSave();

    await expect(unpinPending).resolves.toBe(true);
    await expect(freshPending).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    await expect(resumePending).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(prepareWriteCalls).toBe(2);
    expect(upsertCalls).toBe(1);
    expect(setEnabledCalls).toBe(1);
  });

  it('persists replay order changes so eviction stays consistent across restarts at capacity', async () => {
    const yaml =
      'pipeline:\n  name: Order Check\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    let persistedLedger: PipelineDefinitionReplayLedger = {
      entries: Array.from({ length: 256 }, (_, index) => {
        const params = createParams(`Order ${index}`, `p01h2-order-${index}`);
        return {
          operation: 'core.pipeline.definition.upsert' as const,
          key: pipelineDefinitionReplayKey(writer, `p01h2-order-${index}`),
          fingerprint: pipelineDefinitionRequestFingerprint(params),
          receipt: {
            kind: 'definition' as const,
            definitionId: `def-order-${index}`,
            revision: 1,
            checksum,
            enabled: true,
          },
        };
      }),
      expired: [],
    };
    const key0 = pipelineDefinitionReplayKey(writer, 'p01h2-order-0');
    const key1 = pipelineDefinitionReplayKey(writer, 'p01h2-order-1');
    const params0 = createParams('Order 0', 'p01h2-order-0');
    const params256 = createParams('Order 256', 'p01h2-order-256');
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: (id) =>
        Promise.resolve({
          definitionId: id,
          scope: {},
          source: 'user',
          owner: null,
          name: id,
          description: '',
          icon: '',
          enabled: true,
          readonly: false,
          format: 'yaml',
          revision: 1,
          checksum,
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: yaml,
          normalized: null,
          diagnostics: [],
        }),
      upsert: () =>
        Promise.resolve({
          definitionId: 'def-order-256',
          scope: {},
          source: 'user',
          owner: null,
          name: 'Order 256',
          description: '',
          icon: '',
          enabled: true,
          readonly: false,
          format: 'yaml',
          revision: 1,
          checksum,
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: yaml,
          normalized: null,
          diagnostics: [],
        }),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };
    const build = (): CanopyDispatcher<
      typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
      Record<never, never>
    > => {
      const h = createCorePipelineDefinitionHandlers({
        authorityId: 'local-desktop',
        load: () => Promise.resolve(svc),
        replays: {
          load: () => Promise.resolve(persistedLedger),
          save: (next) => {
            persistedLedger = next;
            return Promise.resolve();
          },
        },
      });
      return createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
          instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: h.queries,
          instructions: h.instructions,
          streams: {},
        },
      });
    };

    // Replay oldest receipt (0), moving it to the end of eviction order.
    const live = build();
    await expect(
      live.instruction('core.pipeline.definition.upsert', params0, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-order-0' },
      }),
    ).resolves.toMatchObject({ definition: { definitionId: 'def-order-0' } });
    expect(persistedLedger.entries.at(-1)?.key).toBe(key0);

    // Restart from persisted ledger and write receipt 256: receipt 1 (not 0)
    // must be evicted on the restarted instance, matching the live order.
    const restarted = build();
    await restarted.instruction('core.pipeline.definition.upsert', params256, {
      caller: writer,
      metadata: { idempotencyKey: 'p01h2-order-256' },
    });
    expect(persistedLedger.expired).toEqual([
      { operation: 'core.pipeline.definition.upsert', key: key1 },
    ]);
    await expect(
      restarted.instruction('core.pipeline.definition.upsert', params0, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-order-0' },
      }),
    ).resolves.toMatchObject({ definition: { definitionId: 'def-order-0' } });
  });

  it('requires a boolean enabled state on recovered receipts and rejects replay when enabled drifts', async () => {
    const yaml =
      'pipeline:\n  name: Enabled Drift\n  on: { dispatch: {} }\n  jobs:\n    run:\n      steps:\n        - run: echo ok\n';
    const checksum = pipelineDefinitionChecksum(yaml);
    let currentEnabled = true;
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: (id) =>
        Promise.resolve({
          definitionId: id,
          scope: {},
          source: 'user',
          owner: null,
          name: id,
          description: '',
          icon: '',
          enabled: currentEnabled,
          readonly: false,
          format: 'yaml',
          revision: 1,
          checksum,
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: yaml,
          normalized: null,
          diagnostics: [],
        }),
      upsert: () => Promise.reject(new Error('unused')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };
    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      load: () => Promise.resolve(svc),
    });
    const d = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });
    const params = createParams('Enabled Drift', 'p01h2-enabled-drift');
    const key = pipelineDefinitionReplayKey(writer, 'p01h2-enabled-drift');
    const fingerprint = pipelineDefinitionRequestFingerprint(params);

    const missingEnabled = {
      kind: 'definition' as const,
      definitionId: 'def-enabled-drift',
      revision: 1,
      checksum,
      enabled: true,
    };
    Reflect.deleteProperty(missingEnabled, 'enabled');
    await expect(
      handlers.replays.recordRecoveredReceipt({
        operation: 'core.pipeline.definition.upsert',
        key,
        fingerprint,
        receipt: missingEnabled,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

    await handlers.replays.recordRecoveredReceipt({
      operation: 'core.pipeline.definition.upsert',
      key,
      fingerprint,
      receipt: {
        kind: 'definition',
        definitionId: 'def-enabled-drift',
        revision: 1,
        checksum,
        enabled: true,
      },
    });
    currentEnabled = false;
    await expect(
      d.instruction('core.pipeline.definition.upsert', params, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h2-enabled-drift' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
  });
});

describe('save-path hardening: pre-exposure owner stamp, commitMarkers, enablement chains, and sealed upsert intents (CAN-8244 phase 01h3)', () => {
  const writer: CanopyCallerDescriptor = {
    principalId: 'p01h3-user',
    clientInstanceId: 'p01h3-client',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
  };

  function makeVault(
    dataDir: string,
  ): ReturnType<typeof createWorkflowSealedStorage> {
    return createWorkflowSealedStorage({
      keysFilePath: join(dataDir, 'p01h3-vault-keys.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (plain: string): Buffer => Buffer.from(`enc:${plain}`, 'utf8'),
        decrypt: (buf: Buffer): string => {
          const text = buf.toString('utf8');
          if (!text.startsWith('enc:')) throw new Error('bad-key');
          return text.slice(4);
        },
      },
    });
  }

  function makeYaml(name: string, cmd: string): string {
    return `pipeline:\n  name: ${name}\n  on:\n    dispatch: {}\n  jobs:\n    run:\n      steps:\n        - run: ${cmd}\n`;
  }

  it('stamps owner durably before YAML exposure, rolls back on conflict, and confirms owners independently of revision', () => {
    const id = 'p01h3-owner-precommit';
    const owner = 'org:11111111-1111-4111-8111-111111111111';
    const otherOwner = 'org:22222222-2222-4222-8222-222222222222';
    const yaml = makeYaml('Precommit Owner', 'echo one');
    const parsed = parsePipelineText(yaml);

    let ownerBeforeYamlExposure: string | undefined;
    const origInstall = atomicFile.writeFileAtomicallySync;
    const spy = jest
      .spyOn(atomicFile, 'writeFileAtomicallySync')
      .mockImplementation((target, data, opts) => {
        if (String(target).endsWith(`${id}.yaml`)) {
          ownerBeforeYamlExposure = readPipelineLocalMetadata({
            type: 'stored',
            source: 'user',
            value: id,
          }).owner;
        }
        return origInstall(target, data, opts);
      });

    try {
      const result = withRequiredUserPipelineMarker(null, owner, () =>
        writeStoredPipeline(
          {
            name: 'Precommit Owner',
            description: '',
            icon: '',
            content: parsed,
            rawContent: yaml,
          },
          {
            createId: id,
            prepare: (createdId) => {
              const stamped = recordPrecommitUserPipelineOwnerDurable(
                createdId,
                owner,
              );
              return stamped.ok
                ? { ok: true, value: stamped.restore }
                : {
                    ok: false,
                    reason: 'finalization_failed',
                    message: stamped.message,
                  };
            },
          },
        ),
      );
      expect(result.ok).toBe(true);
      expect(ownerBeforeYamlExposure).toBe(owner);
    } finally {
      spy.mockRestore();
    }

    // Conflicting owner is rejected without overwriting the original owner.
    const conflict = recordPrecommitUserPipelineOwnerDurable(id, otherOwner);
    expect(conflict).toMatchObject({ ok: false, reason: 'owner_conflict' });
    expect(
      confirmCommittedUserPipelineOwnerDurable(id, otherOwner),
    ).toMatchObject({ ok: false, reason: 'owner_conflict' });

    // Even after a newer revision edit (e.g. by an older build), revision-independent
    // confirmCommittedUserPipelineOwnerDurable still succeeds for the original owner.
    const v2Yaml = makeYaml('Precommit Owner V2', 'echo two');
    const v2 = writeStoredPipeline(
      {
        id,
        name: 'Precommit Owner V2',
        description: '',
        icon: '',
        content: parsePipelineText(v2Yaml),
        rawContent: v2Yaml,
      },
      { expectedRevision: 1, requireExisting: true },
    );
    expect(v2.ok).toBe(true);
    expect(confirmCommittedUserPipelineOwnerDurable(id, owner)).toEqual({
      ok: true,
    });
    expect(
      readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id })
        .owner,
    ).toBe(owner);
  });

  it('persists atomic index commitMarkers, rejects older-build edits at targetRevision, and restores previousBytes on partial YAML writes', () => {
    const id = 'p01h3-commit-marker';
    const v1Yaml = makeYaml('Marker V1', 'echo v1');
    const v2Yaml = makeYaml('Marker V2', 'echo v2');
    const olderYaml = makeYaml('Older Build V2', 'echo older');
    const fp1 = '1'.repeat(64);
    const fp2 = '2'.repeat(64);

    const created = writeStoredPipeline(
      {
        name: 'Marker V1',
        description: '',
        icon: '',
        content: parsePipelineText(v1Yaml),
        rawContent: v1Yaml,
      },
      {
        createId: id,
        commitMarker: { commitToken: 'tok-v1', requestFingerprint: fp1 },
      },
    );
    expect(created.ok).toBe(true);
    const inspectedV1 = inspectStoredPipelineDocument(id);
    expect(inspectedV1).toEqual({
      kind: 'stored',
      rawContent: v1Yaml,
      revision: 1,
      commitMarker: {
        revision: 1,
        commitToken: 'tok-v1',
        requestFingerprint: fp1,
        contentSha256: sha256HexOf(v1Yaml),
      },
    });

    // Simulate a crash after replacement YAML bytes hit disk while index.json
    // stayed at revision 1: restoreStoredPipelineDocumentBytesIfRevision puts
    // v1Yaml back atomically and refuses unrelated bytes.
    const yamlPath = join(getUserPipelinesDir(), `${id}.yaml`);
    writeFileSync(yamlPath, v2Yaml, 'utf8');
    // Out-of-band YAML mismatch strips commitMarker on inspection.
    expect(inspectStoredPipelineDocument(id)).toEqual({
      kind: 'stored',
      rawContent: v2Yaml,
      revision: 1,
    });
    const wrongHashRestore = restoreStoredPipelineDocumentBytesIfRevision(
      id,
      1,
      'f'.repeat(64),
      v1Yaml,
    );
    expect(wrongHashRestore).toEqual({ ok: true, value: { restored: false } });
    expect(readFileSync(yamlPath, 'utf8')).toBe(v2Yaml);

    const restored = restoreStoredPipelineDocumentBytesIfRevision(
      id,
      1,
      sha256HexOf(v2Yaml),
      v1Yaml,
    );
    expect(restored).toEqual({ ok: true, value: { restored: true } });
    expect(readFileSync(yamlPath, 'utf8')).toBe(v1Yaml);

    // Simulate an older build editing the workflow to revision 2 while
    // preserving the unknown commitMarker field from revision 1: inspection
    // must NOT expose the stale rev-1 commitMarker as rev-2 provenance.
    const indexPath = getUserPipelineIndexPath();
    const rawIndex = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      pipelines: Array<Record<string, unknown>>;
    };
    writeFileSync(yamlPath, olderYaml, 'utf8');
    rawIndex.pipelines = rawIndex.pipelines.map((entry) =>
      entry.id === id
        ? { ...entry, revision: 2, name: 'Older Build V2' }
        : entry,
    );
    writeFileSync(indexPath, JSON.stringify(rawIndex, null, 2), 'utf8');
    const afterOlderEdit = inspectStoredPipelineDocument(id);
    expect(afterOlderEdit).toEqual({
      kind: 'stored',
      rawContent: olderYaml,
      revision: 2,
    });

    // A new-build write at revision 3 with commitMarker replaces the marker.
    const v3 = writeStoredPipeline(
      {
        id,
        name: 'Marker V2',
        description: '',
        icon: '',
        content: parsePipelineText(v2Yaml),
        rawContent: v2Yaml,
      },
      {
        expectedRevision: 2,
        requireExisting: true,
        commitMarker: { commitToken: 'tok-v3', requestFingerprint: fp2 },
      },
    );
    expect(v3.ok).toBe(true);
    expect(inspectStoredPipelineDocument(id)).toMatchObject({
      kind: 'stored',
      revision: 3,
      commitMarker: {
        revision: 3,
        commitToken: 'tok-v3',
        requestFingerprint: fp2,
        contentSha256: sha256HexOf(v2Yaml),
      },
    });
  });

  it('preserves Disables across older-build and subsequent new-build preference saves via enablementChainSinceGeneration and sealed upsert intent recovery', async () => {
    const dataDir = getCanopyDataDir();
    const vault = makeVault(dataDir);
    const id = 'p01h3-enablement-chain';
    const owner = 'personal';
    const v1Yaml = makeYaml('Enable Chain V1', 'echo v1');
    const v2Yaml = makeYaml('Enable Chain V2', 'echo v2');
    const v2Checksum = pipelineDefinitionChecksum(v2Yaml);
    const params: PipelineDefinitionUpsertParams = {
      definitionId: id,
      expectedRevision: 1,
      scope: {},
      source: 'user',
      name: 'Enable Chain V2',
      description: '',
      icon: '',
      enabled: true,
      format: 'yaml',
      document: v2Yaml,
      _meta: { idempotencyKey: 'p01h3-enable-chain-key' },
    };
    const callerKey = pipelineDefinitionReplayKey(
      writer,
      'p01h3-enable-chain-key',
    );
    const fingerprint = pipelineDefinitionRequestFingerprint(params);

    // Seed v1 and establish an enablement-aware preference baseline.
    expect(
      writeStoredPipeline(
        {
          name: 'Enable Chain V1',
          description: '',
          icon: '',
          content: parsePipelineText(v1Yaml),
          rawContent: v1Yaml,
        },
        { createId: id },
      ).ok,
    ).toBe(true);
    expect(recordPrecommitUserPipelineOwnerDurable(id, owner).ok).toBe(true);
    await updatePreferencesFile((prefs) => ({
      disabledPipelineIds: prefs.disabledPipelineIds.filter((x) => x !== id),
    }));
    const baselineSnapshot = await readPreferencesEnablementSnapshot();
    const expectedPrefs =
      expectedEnablementGenerationFromSnapshot(baselineSnapshot);
    if (!expectedPrefs) {
      throw new Error('Expected enablement baseline snapshot');
    }
    expect(
      isPreferencesEnablementChainUnbroken(expectedPrefs, baselineSnapshot),
    ).toBe(true);

    // Unrelated new-build save keeps the chain unbroken.
    await updatePreferencesFile((prefs) => ({
      personalCatalogOfferSeen: !prefs.personalCatalogOfferSeen,
    }));
    const afterUnrelated = await readPreferencesEnablementSnapshot();
    expect(
      isPreferencesEnablementChainUnbroken(expectedPrefs, afterUnrelated),
    ).toBe(true);

    // Prepare a sealed <callerKey>.cwfenc intent and commit v2 with commitMarker.
    const commitToken = 'tok-enable-chain';
    const registry: WorkflowChatRegistry = createWorkflowChatRegistry({
      filePath: join(dataDir, 'p01h3-enable-registry.cwfenc'),
      sealedStorage: vault,
    });
    const replayStore = createPortableReplayStore({
      filePath: () => join(dataDir, 'p01h3-enable-replays.json'),
      write: (target, contents) => {
        writeFileSync(target, contents);
        return Promise.resolve();
      },
      sidecar: createPipelineDefinitionReplaySidecar({
        filePath: () => join(dataDir, 'p01h3-enable-replays.cwfenc'),
        sealedStorage: () => vault,
        writeFile: (target, data) => {
          writeFileSync(target, data);
          return Promise.resolve();
        },
      }),
    });
    const svc: PipelineDefinitionService = {
      ...unusedPipelineDefinitionMethods,
      list: () => Promise.reject(new Error('unused')),
      validate: () => {
        throw new Error('unused');
      },
      get: async (defId) => {
        const doc = inspectStoredPipelineDocument(defId);
        if (doc.kind !== 'stored') throw new Error('missing');
        const prefs = await readPreferencesFile();
        return {
          definitionId: defId,
          scope: {},
          source: 'user',
          owner,
          name: 'Enable Chain V2',
          description: '',
          icon: '',
          enabled: !prefs.disabledPipelineIds.includes(defId),
          readonly: false,
          format: 'yaml',
          revision: doc.revision,
          checksum: pipelineDefinitionChecksum(doc.rawContent),
          triggerTypes: ['dispatch'],
          executionScopes: ['directory'],
          createdAt: null,
          updatedAt: null,
          document: doc.rawContent,
          normalized: null,
          diagnostics: [],
        };
      },
      upsert: () => Promise.reject(new Error('should-not-rerun')),
      delete: () => Promise.reject(new Error('unused')),
      duplicate: () => Promise.reject(new Error('unused')),
      import: () => Promise.reject(new Error('unused')),
      setEnabled: () => Promise.reject(new Error('unused')),
      resumeEnablement: () => Promise.resolve(),
      reconcileOwnerEffects: () => Promise.resolve(),
    };
    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: 'local-desktop',
      replays: replayStore,
      load: () => Promise.resolve(svc),
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });
    const intentsDir = join(dataDir, 'p01h3-upsert-intents-enable');
    const intentStore = createPipelineUpsertIntentStore({
      intentsDir: () => intentsDir,
      dataDir: () => dataDir,
      storage: () => vault,
      replays: () => handlers.replays,
      registry: () => registry,
    });
    await intentStore.writeIntent({
      version: 1,
      callerKey,
      idempotencyKey: 'p01h3-enable-chain-key',
      requestFingerprint: fingerprint,
      kind: 'update',
      definitionId: id,
      owner,
      baseRevision: 1,
      targetRevision: 2,
      commitToken,
      contentSha256: sha256HexOf(v2Yaml),
      checksum: v2Checksum,
      previousBytes: v1Yaml,
      desiredEnabled: true,
      previousEnabled: true,
      expectedPreferences: expectedPrefs,
      createdAt: new Date().toISOString(),
    });
    // Sealed envelope on disk must never leak plaintext YAML or owner.
    const rawIntentBytes = readFileSync(
      join(intentsDir, `${callerKey}.cwfenc`),
    );
    expect(isWorkflowSealedEnvelope(rawIntentBytes)).toBe(true);
    expect(rawIntentBytes.toString('utf8')).not.toContain('Enable Chain V2');
    expect(rawIntentBytes.toString('utf8')).not.toContain('Enable Chain V1');

    // Workflow data path guard refuses reading the upsert intents directory.
    await expect(
      assertWorkflowDataPathReadable(
        join(getPipelineUpsertIntentsDir(), `${callerKey}.cwfenc`),
      ),
    ).rejects.toThrow();

    expect(
      writeStoredPipeline(
        {
          id,
          name: 'Enable Chain V2',
          description: '',
          icon: '',
          content: parsePipelineText(v2Yaml),
          rawContent: v2Yaml,
        },
        {
          expectedRevision: 1,
          requireExisting: true,
          commitMarker: { commitToken, requestFingerprint: fingerprint },
        },
      ).ok,
    ).toBe(true);

    // Simulate an older build disabling the workflow (stripping both chain
    // fields and bumping generation), followed by an unrelated new-build save.
    const prefsPath = getPreferencesFilePath();
    const rawPrefs = JSON.parse(readFileSync(prefsPath, 'utf8')) as {
      version: number;
      generation: number;
      lastEnablementAwareGeneration?: number;
      enablementChainSinceGeneration?: number;
      preferences: { disabledPipelineIds?: string[] };
    };
    delete rawPrefs.lastEnablementAwareGeneration;
    delete rawPrefs.enablementChainSinceGeneration;
    rawPrefs.generation += 1;
    rawPrefs.preferences.disabledPipelineIds = [id];
    writeFileSync(prefsPath, JSON.stringify(rawPrefs, null, 2), 'utf8');
    writeFileSync(
      `${prefsPath}.generation`,
      JSON.stringify({ version: 1, generation: rawPrefs.generation }),
      'utf8',
    );

    // Unrelated new-build preference save detects the older-build gap and
    // resets enablementChainSinceGeneration to the new generation.
    await updatePreferencesFile((prefs) => ({
      personalCatalogOfferSeen: !prefs.personalCatalogOfferSeen,
    }));
    const postGapSnapshot = await readPreferencesEnablementSnapshot();
    expect(postGapSnapshot.status).toBe('ok');
    expect(postGapSnapshot.enablementChainSinceGeneration).toBe(
      postGapSnapshot.generation,
    );
    expect(
      isPreferencesEnablementChainUnbroken(expectedPrefs, postGapSnapshot),
    ).toBe(false);
    // Direct unbroken-chain helper refuses to re-enable.
    await expect(
      recordPipelineEnabledIfUnbroken(id, true, expectedPrefs),
    ).resolves.toEqual({ applied: false, currentEnabled: false });

    // Recovery settles the committed intent WITHOUT re-enabling the workflow,
    // publishing receipt.enabled = true so retry detects receipt_mismatch.
    const outcome = await intentStore.recoverIntent(callerKey);
    expect(outcome).toMatchObject({
      kind: 'committed',
      definitionId: id,
      revision: 2,
      checksum: v2Checksum,
      enabled: true,
    });
    expect(existsSync(join(intentsDir, `${callerKey}.cwfenc`))).toBe(false);
    expect((await readPreferencesFile()).disabledPipelineIds).toContain(id);

    await expect(
      dispatcher.instruction('core.pipeline.definition.upsert', params, {
        caller: writer,
        metadata: { idempotencyKey: 'p01h3-enable-chain-key' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    // Workflow remains disabled after the failed replay.
    expect((await readPreferencesFile()).disabledPipelineIds).toContain(id);

    // Current-build Disable also marks pending intents enablementSuperseded.
    await recordPipelineEnabled(id, true);
    const snap2 = await readPreferencesEnablementSnapshot();
    const exp2 = expectedEnablementGenerationFromSnapshot(snap2);
    if (!exp2) {
      throw new Error('Expected second enablement baseline snapshot');
    }
    const callerKey2 = pipelineDefinitionReplayKey(writer, 'p01h3-superseded');
    await intentStore.writeIntent({
      version: 1,
      callerKey: callerKey2,
      idempotencyKey: 'p01h3-superseded',
      requestFingerprint: fingerprint,
      kind: 'update',
      definitionId: id,
      owner,
      baseRevision: 1,
      targetRevision: 2,
      commitToken: 'tok-sup',
      contentSha256: sha256HexOf(v2Yaml),
      checksum: v2Checksum,
      previousBytes: v1Yaml,
      desiredEnabled: true,
      previousEnabled: true,
      expectedPreferences: exp2,
      createdAt: new Date().toISOString(),
    });
    expect(await intentStore.markEnablementSuperseded([id])).toBe(1);
    const reloadedIntent = await intentStore.readIntent(callerKey2);
    expect(reloadedIntent?.enablementSuperseded).toBe(true);
    await intentStore.removeIntent(callerKey2);
  });

  it('latches interruptedUpsertConflict when an older build wrote targetRevision without commitMarker, and restores previousBytes on uncommitted updates', async () => {
    const dataDir = getCanopyDataDir();
    const vault = makeVault(dataDir);
    const id = 'p01h3-older-edit-conflict';
    const owner = { kind: 'personal' as const };
    const draftKey = 'draft-p01h3-conflict';
    const v1Yaml = makeYaml('Conflict V1', 'echo v1');
    const v2Ours = makeYaml('Conflict Ours', 'echo ours');
    const v2Older = makeYaml('Conflict Older', 'echo older');
    const fp = '3'.repeat(64);
    const callerKey = pipelineDefinitionReplayKey(writer, 'p01h3-conflict-key');

    expect(
      writeStoredPipeline(
        {
          name: 'Conflict V1',
          description: '',
          icon: '',
          content: parsePipelineText(v1Yaml),
          rawContent: v1Yaml,
        },
        { createId: id },
      ).ok,
    ).toBe(true);
    const registry = createWorkflowChatRegistry({
      filePath: join(dataDir, 'p01h3-conflict-registry.cwfenc'),
      sealedStorage: vault,
    });
    await registry.resolveOrCreateWorkflowChatScope(
      { kind: 'draft', draftKey },
      owner,
    );
    await registry.promoteDraftWorkflowChatScope({
      draftKey,
      owner,
      receipt: {
        definitionId: id,
        revision: 1,
        checksum: pipelineDefinitionChecksum(v1Yaml),
        enabled: true,
        kind: 'upsert',
      },
      stagedCreate: {
        createIdempotencyKey: 'create-1',
        callerKey: 'a'.repeat(64),
        kind: 'upsert',
        stagedPayload: {},
        requestFingerprint: 'b'.repeat(64),
      },
    });

    const prefsSnap = await readPreferencesEnablementSnapshot();
    const expectedPrefs = expectedEnablementGenerationFromSnapshot(prefsSnap);
    if (!expectedPrefs) {
      throw new Error('Expected preferences baseline snapshot');
    }
    const intentsDir = join(dataDir, 'p01h3-upsert-intents-conflict');
    const intentStore = createPipelineUpsertIntentStore({
      intentsDir: () => intentsDir,
      dataDir: () => dataDir,
      storage: () => vault,
      replays: () => null,
      registry: () => registry,
    });
    await intentStore.writeIntent({
      version: 1,
      callerKey,
      idempotencyKey: 'p01h3-conflict-key',
      requestFingerprint: fp,
      kind: 'update',
      definitionId: id,
      draftKey,
      owner: 'personal',
      baseRevision: 1,
      targetRevision: 2,
      commitToken: 'tok-never-landed',
      contentSha256: sha256HexOf(v2Ours),
      checksum: pipelineDefinitionChecksum(v2Ours),
      previousBytes: v1Yaml,
      previousEnabled: true,
      expectedPreferences: expectedPrefs,
      createdAt: new Date().toISOString(),
    });

    // Older build edits workflow to revision 2 (no matching commitMarker).
    expect(
      writeStoredPipeline(
        {
          id,
          name: 'Conflict Older',
          description: '',
          icon: '',
          content: parsePipelineText(v2Older),
          rawContent: v2Older,
        },
        { expectedRevision: 1, requireExisting: true },
      ).ok,
    ).toBe(true);

    const conflictOutcome = await intentStore.recoverIntent(callerKey);
    expect(conflictOutcome).toMatchObject({
      kind: 'conflict',
      definitionId: id,
      baseRevision: 1,
      observedRevision: 2,
    });
    // Older build's YAML is preserved intact and interruptedUpsertConflict is latched.
    expect(inspectStoredPipelineDocument(id)).toEqual({
      kind: 'stored',
      rawContent: v2Older,
      revision: 2,
    });
    const draftState = await registry.getDraftWorkflowState(draftKey, owner);
    expect(draftState).toMatchObject({
      kind: 'promoted',
      promotedRevision: 1,
      interruptedUpsertConflict: {
        requestFingerprint: fp,
        baseRevision: 1,
        observedRevision: 2,
      },
    });
  });

  it('recovers committed enablement without deadlocking the preferences enablement observer and restores legacy revision-zero workflows', async () => {
    const dataDir = getCanopyDataDir();
    const vault = makeVault(dataDir);
    const id = 'p01h3-deadlock-free-enable';
    const owner = 'personal';
    const v1Yaml = makeYaml('Deadlock V1', 'echo v1');
    const v2Yaml = makeYaml('Deadlock V2', 'echo v2');
    const callerKey = pipelineDefinitionReplayKey(writer, 'p01h3-deadlock-key');
    const fp = '7'.repeat(64);
    const commitToken = 'tok-deadlock-free';

    expect(
      writeStoredPipeline(
        {
          name: 'Deadlock V1',
          description: '',
          icon: '',
          content: parsePipelineText(v1Yaml),
          rawContent: v1Yaml,
        },
        { createId: id },
      ).ok,
    ).toBe(true);
    expect(recordPrecommitUserPipelineOwnerDurable(id, owner).ok).toBe(true);
    await recordPipelineEnabled(id, true);

    const baseline = await readPreferencesEnablementSnapshot();
    const expectedPrefs = expectedEnablementGenerationFromSnapshot(baseline);
    if (!expectedPrefs) throw new Error('Expected baseline snapshot');

    const recorded: unknown[] = [];
    const intentsDir = join(dataDir, 'p01h3-upsert-intents-deadlock');
    const intentStore = createPipelineUpsertIntentStore({
      intentsDir: () => intentsDir,
      dataDir: () => dataDir,
      storage: () => vault,
      replays: () => ({
        recordRecoveredReceipt: (entry): Promise<void> => {
          recorded.push(entry);
          return Promise.resolve();
        },
        unpinPromotedReceipt: (): Promise<boolean> => Promise.resolve(true),
        isReceiptStored: (): boolean => true,
      }),
    });

    // Register a preferences observer that re-enters intentStore.markEnablementSuperseded
    // on the same store during beforeSave — verifying recoverIntent releases its queue.
    const unregister = registerPipelineEnablementChangeObserver(
      async (changedIds) => {
        await intentStore.markEnablementSuperseded(changedIds);
      },
    );
    try {
      await intentStore.writeIntent({
        version: 1,
        callerKey,
        idempotencyKey: 'p01h3-deadlock-key',
        requestFingerprint: fp,
        kind: 'update',
        definitionId: id,
        owner,
        baseRevision: 1,
        targetRevision: 2,
        commitToken,
        contentSha256: sha256HexOf(v2Yaml),
        checksum: pipelineDefinitionChecksum(v2Yaml),
        previousBytes: v1Yaml,
        desiredEnabled: false,
        previousEnabled: true,
        expectedPreferences: expectedPrefs,
        createdAt: new Date().toISOString(),
      });
      expect(
        writeStoredPipeline(
          {
            id,
            name: 'Deadlock V2',
            description: '',
            icon: '',
            content: parsePipelineText(v2Yaml),
            rawContent: v2Yaml,
          },
          {
            expectedRevision: 1,
            requireExisting: true,
            commitMarker: { commitToken, requestFingerprint: fp },
          },
        ).ok,
      ).toBe(true);

      const outcome = await intentStore.recoverIntent(callerKey);
      expect(outcome).toMatchObject({
        kind: 'committed',
        definitionId: id,
        revision: 2,
        enabled: false,
      });
      expect((await readPreferencesFile()).disabledPipelineIds).toContain(id);
      expect(recorded).toHaveLength(1);
      expect(existsSync(join(intentsDir, `${callerKey}.cwfenc`))).toBe(false);
    } finally {
      unregister();
    }

    // Legacy revision-0 workflow interrupted update restores previousBytes cleanly.
    const legacyId = 'p01h3-legacy-rev0';
    const legacyV0 = makeYaml('Legacy V0', 'echo v0');
    const legacyV1 = makeYaml('Legacy V1', 'echo v1');
    expect(
      writeStoredPipeline(
        {
          name: 'Legacy V0',
          description: '',
          icon: '',
          content: parsePipelineText(legacyV0),
          rawContent: legacyV0,
        },
        { createId: legacyId },
      ).ok,
    ).toBe(true);
    const indexPath = getUserPipelineIndexPath();
    const rawIdx = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      pipelines: Array<Record<string, unknown>>;
    };
    rawIdx.pipelines = rawIdx.pipelines.map((entry) => {
      if (entry.id !== legacyId) return entry;
      const copy = { ...entry };
      delete copy.revision;
      return copy;
    });
    writeFileSync(indexPath, JSON.stringify(rawIdx, null, 2), 'utf8');
    const legacyYamlPath = join(getUserPipelinesDir(), `${legacyId}.yaml`);
    writeFileSync(legacyYamlPath, legacyV1, 'utf8');

    const restoredLegacy = restoreStoredPipelineDocumentBytesIfRevision(
      legacyId,
      0,
      sha256HexOf(legacyV1),
      legacyV0,
    );
    expect(restoredLegacy).toEqual({ ok: true, value: { restored: true } });
    expect(readFileSync(legacyYamlPath, 'utf8')).toBe(legacyV0);
  });

  it('stamps caller owner on keyed creates without author marker and preserves captured owner on unkeyed shared imports', async () => {
    const ownerOrg = 'org:44444444-4444-4444-8444-444444444444';
    const createId = 'p01h3-keyed-no-marker';
    const yaml = makeYaml('Keyed No Marker', 'echo ok');
    const parsed = parsePipelineText(yaml);
    const callerKey = pipelineDefinitionReplayKey(
      writer,
      'p01h3-no-marker-key',
    );
    const fp = '8'.repeat(64);
    const controller = new AbortController();

    const written = await withPipelineUpsertBoundaryContext(
      {
        callerKey,
        idempotencyKey: 'p01h3-no-marker-key',
        requestFingerprint: fp,
        owner: ownerOrg,
      },
      () =>
        desktopPipelineDefinitionWriter().upsert(
          {
            definitionId: null,
            createId,
            expectedRevision: null,
            name: 'Keyed No Marker',
            description: '',
            icon: '',
            text: yaml,
            pipeline: parsed,
          },
          { scope: {}, signal: controller.signal },
        ),
    );
    expect(written.definitionId).toBe(createId);
    expect(
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: createId,
      }).owner,
    ).toBe(ownerOrg);

    // Unkeyed shared import with captured boundary owner uses that owner even if
    // the live selected owner differs.
    const capturedOwner = 'org:55555555-5555-4555-8555-555555555555';
    const importId = 'p01h3-unkeyed-shared-owner';
    const sharedYaml = makeYaml('Shared Captured Owner', 'echo shared');
    const detail = {
      id: 'remote-shared-owner-1',
      name: 'Shared Captured Owner',
      description: '',
      icon: '',
      version: '1.0.0',
      rawPipeline: sharedYaml,
      contentHash: sha256HexOf(sharedYaml),
      createdBy: { id: 'user-1', name: 'Test User' },
      canUpdate: false,
      canDelete: false,
      triggerTypes: ['dispatch' as const],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const receiptSpy = jest
      .spyOn(installContext, 'recordSharedPipelineInstall')
      .mockResolvedValue(undefined);
    const selectedSpy = jest
      .spyOn(ownerPolicy, 'selectedOwnerContext')
      .mockResolvedValue('org:99999999-9999-4999-8999-999999999999');
    let installed: Awaited<ReturnType<typeof installSharedPipeline>>;
    try {
      installed = await withPipelineImportBoundaryContext(
        { owner: capturedOwner },
        () =>
          installSharedPipeline(detail, {
            definitionId: importId,
            replaces: false,
            name: 'Shared Captured Owner',
            description: '',
            icon: '',
            text: sharedYaml,
            pipeline: parsePipelineText(sharedYaml),
          }),
      );
      expect(selectedSpy).not.toHaveBeenCalled();
    } finally {
      receiptSpy.mockRestore();
      selectedSpy.mockRestore();
    }
    expect(installed.id).toBe(importId);
    expect(
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: importId,
      }).owner,
    ).toBe(capturedOwner);
  });
});
