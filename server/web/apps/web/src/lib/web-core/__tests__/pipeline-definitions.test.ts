// CAN-6341 (plan CP-39): the web core lists the workflows a cloud run can
// use, curated first and then the shared ones the account may read, and reads
// one's document so a client can show the inputs it declares. Other sources
// are named unavailable, a failing source never hides the other, and a read
// for a run owner is refused. The listing logic runs over in-memory sources;
// the registered operations run over a Prisma double with the stored rows, so
// the flag gate, the row mapping and the definition read are the ones served.
const mockPrisma = {
  pipeline: { findMany: jest.fn(), findUnique: jest.fn() },
  curatedPipeline: { findMany: jest.fn(), findFirst: jest.fn() },
};
// Read when called: modules load before this file's constants are set.
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockPrisma;
  },
}));
jest.mock('@/lib/feature-flags/cloud-pipelines', () => ({
  isCloudPipelinesEnabledFor: (user: { externalId: string }) =>
    Promise.resolve(user.externalId !== 'u-2'),
}));
// A configured cloud runtime: without Agentic Core the cloud pipeline flag
// reads off whatever the rollout says (CAN-7958).
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual<object>('@/lib/agentic-core/config'),
  isAgenticCoreConfigured: () => true,
}));

import {
  PipelineDefinitionGetResultSchema,
  PipelineDefinitionListResultSchema,
} from '@canopy/protocol/canopy-core';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import type {
  CloudRunDefinitionRow,
  CloudRunDefinitionSources,
} from '../cloud-run-definitions';
import type { CloudRunAccount } from '../cloud-run-owner-policy';
import {
  createPipelineDefinitionReads,
  WEB_CORE_PIPELINE_DEFINITION_OPERATIONS,
  type CloudDefinitionListRow,
  type CloudDefinitionListing,
} from '../pipeline-definitions';
import { outcome, webCoreTestSession } from './outcome';

const ORG = '00000000-0000-4000-8000-00000000000a';
const MINE = '00000000-0000-4000-8000-0000000000f1';
const ORGS = '00000000-0000-4000-8000-0000000000f2';
const OTHERS = '00000000-0000-4000-8000-0000000000f3';

const account: CloudRunAccount = {
  principalId: 'user:u-1',
  userExternalId: 'u-1',
  organizationExternalIds: [ORG],
  organizationTeamExternalIds: [],
  personalOrganizationExternalId: null,
};
const reader = { account, brandId: 'canopy' };

const DOCUMENT = `name: Release notes
on:
  dispatch:
    inputs:
      version:
        type: string
        required: true
jobs:
  write:
    steps:
      - run: echo "\${{ inputs.version }}"
`;

function listRow(
  key: string,
  name: string,
  owner: ResourceOwner,
  at: number,
): CloudDefinitionListRow {
  return {
    key,
    name,
    description: `${name} description`,
    icon: '',
    owner,
    triggerTypes: ['dispatch'],
    scopes: ['global'],
    contentHash: null,
    createdAt: new Date(at),
    updatedAt: new Date(at),
  };
}

const curatedRows = [
  listRow('code-review', 'Code review', { type: 'system' }, 1),
];
const sharedRows = [
  listRow(MINE, 'Mine', { type: 'user', id: 'u-1', name: 'Me' }, 3),
  listRow(
    ORGS,
    'Team release',
    { type: 'organization', id: ORG, name: 'Org' },
    2,
  ),
];

function memoryListing(
  failing: ReadonlySet<'curated' | 'shared'> = new Set(),
): CloudDefinitionListing & { readonly reads: string[] } {
  const reads: string[] = [];
  const page = (
    source: 'curated' | 'shared',
    rows: readonly CloudDefinitionListRow[],
    { query, offset, limit }: { query?: string; offset: number; limit: number },
  ) => {
    reads.push(`${source}@${offset}`);
    if (failing.has(source)) throw new Error(`${source} is down`);
    const matched = rows.filter(
      (row) =>
        query === undefined ||
        row.name.toLowerCase().includes(query.toLowerCase()),
    );
    return Promise.resolve({
      rows: matched.slice(offset, offset + limit),
      more: matched.length > offset + limit,
    });
  };
  return {
    reads,
    curated: (_brandId, request) => page('curated', curatedRows, request),
    shared: (_account, request) => page('shared', sharedRows, request),
  };
}

function definitionRow(
  owner: ResourceOwner,
  readable: boolean,
): CloudRunDefinitionRow {
  return {
    rawPipeline: DOCUMENT,
    name: 'Release notes',
    description: '',
    icon: '',
    owner,
    readable,
    packageDigest: null,
    createdAt: new Date(1),
    updatedAt: new Date(1),
  };
}

const sources: CloudRunDefinitionSources = {
  shared: (remoteId) =>
    Promise.resolve(
      remoteId === MINE
        ? definitionRow({ type: 'user', id: 'u-1', name: 'Me' }, true)
        : remoteId === OTHERS
          ? definitionRow({ type: 'user', id: 'u-2', name: 'Them' }, false)
          : null,
    ),
  curated: () => Promise.resolve(null),
};

describe('web core pipeline definition reads (CAN-6341)', () => {
  it('lists curated workflows, then the shared ones the account may read', async () => {
    const reads = createPipelineDefinitionReads(memoryListing(), sources);
    const result = PipelineDefinitionListResultSchema.parse(
      await reads.list({}, reader),
    );
    expect(
      result.items.map((item) => [item.definitionId, item.source, item.owner]),
    ).toEqual([
      ['curated:code-review', 'curated', null],
      [`shared:canopy-cloud:${MINE}`, 'shared', 'personal'],
      [`shared:canopy-cloud:${ORGS}`, 'shared', `org:${ORG}`],
    ]);
    expect(result.items[0]).toMatchObject({
      triggerTypes: ['dispatch'],
      executionScopes: ['global'],
      readonly: true,
      enabled: true,
    });
    expect(result.nextCursor).toBeNull();
    // Definitions that live with a desktop or a checkout aren't here.
    expect([...result.unavailableSources].sort()).toEqual([
      'bundled',
      'project',
      'user',
      'workspace',
    ]);
  });

  it('pages across both sources and matches the query', async () => {
    const listing = memoryListing();
    const reads = createPipelineDefinitionReads(listing, sources);
    const first = await reads.list({ limit: 2 }, reader);
    expect(first.items.map((item) => item.name)).toEqual([
      'Code review',
      'Mine',
    ]);
    expect(first.nextCursor).not.toBeNull();
    const second = await reads.list(
      { limit: 2, cursor: first.nextCursor ?? undefined },
      reader,
    );
    expect(second.items.map((item) => item.name)).toEqual(['Team release']);
    expect(second.nextCursor).toBeNull();

    const matched = await reads.list(
      { query: 'release', sources: ['shared'] },
      reader,
    );
    expect(matched.items.map((item) => item.name)).toEqual(['Team release']);
    expect(matched.unavailableSources).toEqual([]);
    expect(
      await outcome(reads.list({ cursor: 'not-a-cursor' }, reader)),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
  });

  it('names a source that fails and still lists the other', async () => {
    const reads = createPipelineDefinitionReads(
      memoryListing(new Set(['curated'])),
      sources,
    );
    const result = await reads.list({ sources: ['curated', 'shared'] }, reader);
    expect(result.items.map((item) => item.source)).toEqual([
      'shared',
      'shared',
    ]);
    expect(result.unavailableSources).toEqual(['curated']);
  });

  it('reads a workflow the account may read, with the inputs it declares', async () => {
    const reads = createPipelineDefinitionReads(memoryListing(), sources);
    const { definition } = PipelineDefinitionGetResultSchema.parse(
      await reads.get({ definitionId: `shared:canopy-cloud:${MINE}` }, reader),
    );
    expect(definition).toMatchObject({
      source: 'shared',
      owner: 'personal',
      document: DOCUMENT,
      triggerTypes: ['dispatch'],
      diagnostics: [],
    });
    expect(JSON.stringify(definition.normalized)).toContain('version');

    // Someone else's private workflow reads as missing.
    expect(
      await outcome(
        reads.get({ definitionId: `shared:canopy-cloud:${OTHERS}` }, reader),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.pipeline.definitionNotFound' },
    });
    // A stored document larger than a read may carry is refused, not sent.
    const large = createPipelineDefinitionReads(memoryListing(), {
      ...sources,
      shared: () =>
        Promise.resolve({
          ...definitionRow({ type: 'user', id: 'u-1', name: 'Me' }, true),
          rawPipeline: `${DOCUMENT}#${'x'.repeat(1_048_576)}\n`,
        }),
    });
    expect(
      await outcome(
        large.get({ definitionId: `shared:canopy-cloud:${MINE}` }, reader),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pipeline.definitionUnreadable',
      },
    });
    // Only the cloud run service reads a workflow for a run owner.
    expect(
      await outcome(
        reads.get(
          { definitionId: `shared:canopy-cloud:${MINE}`, owner: 'personal' },
          reader,
        ),
      ),
    ).toMatchObject({ ok: false, error: { kind: 'permission_denied' } });
  });

  describe('served on the web core', () => {
    const LIST =
      WEB_CORE_PIPELINE_DEFINITION_OPERATIONS['core.pipeline.definition.list'];
    const GET =
      WEB_CORE_PIPELINE_DEFINITION_OPERATIONS['core.pipeline.definition.get'];
    const LEGACY = `${DOCUMENT}scope: global\n`;
    const stored = {
      externalId: MINE,
      name: 'Release notes',
      description: '',
      icon: '',
      // Saved before scopes were stored.
      scopes: [],
      triggerTypes: ['DISPATCH', 'WORKFLOW'],
      contentHash: 'a'.repeat(64),
      createdAt: new Date(1),
      updatedAt: new Date(2),
      ownerType: 'USER',
      ownerUser: { externalId: 'u-1', name: 'Me' },
      createdByUser: { externalId: 'u-1', name: 'Me' },
      ownerOrganizationTeam: null,
      ownerOrganization: null,
      packageLink: null,
      rawPipeline: LEGACY,
    };

    beforeEach(() => {
      mockPrisma.curatedPipeline.findMany.mockResolvedValue([]);
      mockPrisma.pipeline.findMany.mockImplementation(
        (args: { select: { rawPipeline?: boolean } }) =>
          Promise.resolve(
            args.select.rawPipeline === true
              ? [{ externalId: MINE, rawPipeline: LEGACY }]
              : [stored],
          ),
      );
      mockPrisma.pipeline.findUnique.mockResolvedValue(stored);
    });

    it('serves only behind the cloud pipelines flag', async () => {
      await expect(LIST.available?.(webCoreTestSession(1))).resolves.toBe(true);
      await expect(GET.available?.(webCoreTestSession(2))).resolves.toBe(false);
    });

    it("lists a stored row with its document's scopes when none were stored", async () => {
      const result = PipelineDefinitionListResultSchema.parse(
        await LIST.handle({ session: webCoreTestSession(1), params: {} }),
      );
      expect(result.items).toEqual([
        expect.objectContaining({
          definitionId: `shared:canopy-cloud:${MINE}`,
          owner: 'personal',
          triggerTypes: ['dispatch', 'workflow'],
          executionScopes: ['global'],
          checksum: `sha256:${'a'.repeat(64)}`,
        }),
      ]);
      const { definition } = PipelineDefinitionGetResultSchema.parse(
        await GET.handle({
          session: webCoreTestSession(1),
          params: { definitionId: `shared:canopy-cloud:${MINE}` },
        }),
      );
      expect(definition.executionScopes).toEqual(['global']);
      expect(definition.document).toBe(LEGACY);
    });

    it('refuses a scope this core does not serve', async () => {
      expect(
        await outcome(
          LIST.handle({
            session: webCoreTestSession(1),
            params: { scope: { workspaceId: 'ws-1' } },
          }),
        ),
      ).toMatchObject({
        ok: false,
        error: { kind: 'capability_unavailable' },
      });
    });
  });
});
