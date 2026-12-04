// CAN-8809: Electron main and the core daemon normalize a workspace manifest
// with one normalizer in core-runtime, each filling its port from its own
// imports. For every manifest shape below, including one the normalizers
// reject and one that can't be read, both produce the same normalized config,
// and main's own config read agrees with it.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isChatTabPluginSelections,
  normalizeHookInputMap,
  normalizePluginSelections,
} from '@canopy/desktop-shared/hooks';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { createWorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type * as PlanDetection from '@canopy/protocol/plan-detection';
import { getWorkspacesRootDir } from '../../lib/paths';
import {
  desktopWorkspaceConfigNormalizer,
  readWorkspaceConfigDetailed,
} from '../../lib/workspace-persistence';

jest.setTimeout(60_000);

// No stored manifest shape makes the normalizers throw, so a sentinel plan
// detection value stands for one they reject, on both hosts.
jest.mock('@canopy/protocol/plan-detection', () => {
  const actual = jest.requireActual<typeof PlanDetection>(
    '@canopy/protocol/plan-detection',
  );
  return {
    ...actual,
    normalizeWorkspacePlanDetection: (
      value: unknown,
    ): ReturnType<typeof actual.normalizeWorkspacePlanDetection> => {
      if (typeof value === 'object' && value !== null && 'rejected' in value)
        throw new Error('A manifest the normalizers reject');
      return actual.normalizeWorkspacePlanDetection(value);
    },
  };
});

/** The daemon's fill, as apps/core-daemon composes it from desktop-shared's hooks. */
const daemonNormalizer = createWorkspaceConfigNormalizer({
  normalizeHookInputMap,
  normalizePluginSelections,
  isChatTabPluginSelections,
});

const ORG = '0b6f3c1e-8a4d-4c55-9f0e-2d3b1a7c9e11';
const HASH = 'a'.repeat(64);

const MANIFESTS: Record<string, string | Record<string, unknown>> = {
  minimal: { version: 1, type: 'multi-repo' },
  'single-legacy-scripts': {
    version: 1,
    type: 'single-repo',
    repoPath: '/repo',
    setupScript: 'npm ci',
    runScript: 'npm start',
    scripts: { teardown: null, lint: { command: 'npm run lint' }, bad: 3 },
  },
  'multi-repos-hooks': {
    version: 1,
    type: 'multi-repo',
    sourceRepoPath: '/source',
    repos: [
      {
        id: 'web',
        name: 'Web',
        repoPath: '/web',
        source: 'manifest',
        manifestUrl: 'https://example.com/web.git',
        scripts: { setup: 'make' },
      },
      { id: 'bad', name: 7, repoPath: '/bad' },
      null,
    ],
    suppressedRepoIds: ['web', '', 4, 'api'],
    hooks: {
      worktree_created: [
        { type: 'command', command: 'echo hi' },
        { type: 'chat', prompt: 'Review', thinking: 'high' },
        { type: 'pipeline', source: 'local', id: 'ci', inputs: { a: 'b' } },
        { type: 'chat', prompt: '   ' },
        null,
      ],
      worktree_removed: null,
      junk: 'x',
    },
    defaultPluginSelections: { plugins: [], collectionIds: ['c1'] },
    disabledGlobalPluginSelections: { plugins: ['p'] },
  },
  cowork: {
    version: 1,
    type: 'cowork',
    folderPath: '/notes',
    cowork: {
      createdAt: '2026-12-01T00:00:00.000Z',
      description: 'Notes',
      presets: [
        { id: 'p1', name: 'Writer', pluginSelections: {} },
        { id: 'p2', name: 3 },
      ],
      starterPrompts: [],
      startPage: 'chat',
    },
  },
  owned: {
    version: 1,
    type: 'multi-repo',
    owner: {
      type: 'organization',
      organizationId: ORG,
      projectId: ORG,
      instanceId: ORG,
      bindingGeneration: 0,
    },
    detachedOwner: { organizationId: 'x' },
    ownershipTransfer: { state: 'nope' },
    privateMemory: true,
    privateMemoryManagedBy: 'organization',
  },
  'malformed-owner': {
    version: 1,
    type: 'single-repo',
    repoPath: '/repo',
    owner: { type: 'organization', organizationId: 'not-a-uuid' },
  },
  provenance: {
    version: 1,
    type: 'multi-repo',
    sharedTemplatePublicationKey: '3e1d2c4b-5a6f-4b7c-8d9e-0f1a2b3c4d5e',
    sharedTemplateExternalId: '  ',
    sharedTemplateContentHash: HASH,
    installedFromTemplateExternalId: 'tpl',
    installedFromTemplateContentHash: 'short',
    seededFromBlueprintExternalId: 'bp',
    archiveRetentionDays: 30,
    autoArchiveDays: -1,
    itemSortMode: 'last-updated',
    alwaysShow: false,
    temporary: true,
    temporarySourceWorkspaceIds: ['a', 'a', ' b '],
    temporaryRepoIdentityKeys: [1, 'k'],
    recommendedPluginOptOutKeys: ['x'],
  },
  'plan-detection': {
    version: 1,
    type: 'multi-repo',
    planDetection: {
      disabledRuleIds: ['r1'],
      customRules: [{ id: 'c', pattern: 'docs/*.md', kind: 'markdown' }],
    },
  },
  rejected: {
    version: 1,
    type: 'multi-repo',
    planDetection: { rejected: true },
  },
  unreadable: '{"version": 1,',
};

function writeManifests(): void {
  const root = getWorkspacesRootDir();
  rmSync(root, { recursive: true, force: true });
  for (const [workspaceId, manifest] of Object.entries(MANIFESTS)) {
    mkdirSync(join(root, workspaceId), { recursive: true });
    writeFileSync(
      join(root, workspaceId, 'workspace.json'),
      typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
    );
  }
}

/** The account MCP fields main rebuilds after normalizing; the daemon doesn't. */
const ACCOUNT_MCP_FIELDS = new Set([
  'defaultPluginSelections',
  'disabledGlobalPluginSelections',
]);

function withoutAccountMcpFields(config: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).filter(([key]) => !ACCOUNT_MCP_FIELDS.has(key)),
  );
}

describe('main and the daemon normalize a workspace manifest alike (CAN-8809)', () => {
  beforeAll(writeManifests);

  const manifests = createW5RecordImageReaders({
    root: getWorkspacesRootDir,
    store: { read: readNodeW5File },
  }).manifest();

  test.each(Object.keys(MANIFESTS))('%s', async (workspaceId) => {
    const read = await manifests.read(workspaceId);
    const daemon = daemonNormalizer.normalizeWorkspaceConfig(read);
    expect(daemon).toEqual(
      desktopWorkspaceConfigNormalizer.normalizeWorkspaceConfig(read),
    );
    const desktop = await readWorkspaceConfigDetailed(workspaceId);
    expect({
      ...daemon,
      config: withoutAccountMcpFields(daemon.config),
    }).toEqual({
      ...desktop,
      config: withoutAccountMcpFields(desktop.config),
    });
  });

  test('a manifest the normalizers reject reads as unreadable on both hosts', async () => {
    const read = await manifests.read('rejected');
    expect(daemonNormalizer.normalizeWorkspaceConfig(read).authority).toBe(
      'unreadable',
    );
    expect((await readWorkspaceConfigDetailed('rejected')).authority).toBe(
      'unreadable',
    );
  });
});
