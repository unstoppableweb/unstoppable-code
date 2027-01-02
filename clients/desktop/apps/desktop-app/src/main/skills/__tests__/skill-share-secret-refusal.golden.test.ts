import { z } from 'zod';
import { standIn } from '@canopy/core-runtime/platform/testing';
import { createHash } from 'node:crypto';
import realFs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import realFsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type * as CatalogModule from '@canopy/core-runtime/node/catalog';
import { listSkillFiles } from '@canopy/core-runtime/node/catalog/skill-store-reads';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import { buildSharedCollectionPayload } from '@canopy/desktop-shared/collections/shared-collection-payload';
import type { CollectionConfig } from '@canopy/desktop-shared/types/collections';
import type { SaveCustomSkillRequest } from '@canopy/desktop-shared/types/skills';
import type {
  SharedCollectionCustomSkillPayload,
  SharedCollectionDetail,
} from '@canopy/protocol/collections';
import {
  findPackageFileCredentialRule,
  type SharedSkillDetail,
} from '@canopy/protocol/skills';
import type {
  PipelinePackageManifestV1,
  PipelinePackageSummary,
} from '@canopy/protocol/pipelines';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { computePipelinePackageDigestSync } from '@canopy/execution-engine/node/pipelines/package-contract';
import type { InstallReceipt } from '@canopy/execution-engine/lib/resource-context-policy';
import type * as SkillStoreModule from '@canopy/core-runtime/node/catalog/skill-store/skill-service';
import type * as InProcessSkillWriteRoute from './in-process-skill-write-route';
import type * as PackageInstallDaemonRoute from '../../__tests__/helpers/package-install-daemon-route';
import { createDaemonPreferenceLinks } from '../../__tests__/helpers/daemon-preference-links';
import { requestCanopyCloudJson } from '../../canopy-cloud/client';
import type * as CloudClientModule from '../../canopy-cloud/client';
import type * as DaemonAccessModule from '../../canopy-runtime/electron-daemon-access';
import type * as RegisterModule from '../../ipc/register';
import type * as ReceiptsModule from '../../lib/resource-install-receipts';
import type * as ShareOperationResultModule from '../../sharing/share-operation-result';
import type * as LockFileModule from '../lock-file';
import type * as SkillPathsModule from '../paths';
import type * as PublishSkillModule from '../publish-skill-to-cloud';
import type * as ResourceLanesModule from '../resource-lanes';
import type * as SkillMutationsModule from '../skill-mutations';
import type * as PackageInstallModule from '../skill-package-install';
import type * as SkillServiceModule from '../skill-service';
import {
  CloudCopyConsentStore,
  type CloudCopyConsent,
} from '../cloud-copy-consents';

jest.setTimeout(20_000);

const mockProtocolCopies = new Map<string, object>();
const protocolRoot = dirname(require.resolve('@canopy/protocol'));
for (const entry of readdirSync(protocolRoot, { recursive: true })) {
  const name = String(entry);
  if (
    !/\.tsx?$/.test(name) ||
    /\.d\.ts$|\.test\.tsx?$|(^|[/\\])__(tests|fixtures)__([/\\]|$)/.test(name)
  )
    continue;
  const file = join(protocolRoot, name);
  jest.doMock(file, () => {
    if (!mockProtocolCopies.has(file))
      mockProtocolCopies.set(file, jest.requireActual<object>(file));
    return mockProtocolCopies.get(file);
  });
}

const mockOtherRequests: string[] = [];
jest.mock('../../canopy-cloud/client', () => {
  const actual = jest.requireActual<
    Record<string, (...args: unknown[]) => unknown>
  >('../../canopy-cloud/client');
  const recorded = (name: string): Record<string, unknown> => ({
    [name]: (...args: unknown[]): unknown => {
      mockOtherRequests.push(name);
      return actual[name]?.(...args);
    },
  });
  return {
    ...actual,
    ...recorded('requestCanopyCloudJsonConditional'),
    ...recorded('requestCanopyCloudNoContent'),
    ...recorded('requestCanopyCloudBinary'),
    ...recorded('requestCanopyCloudPublicBinary'),
    ...recorded('requestCanopyCloudPublicJson'),
    requestCanopyCloudJson: jest.fn(),
    resolveCanopyCloudCredentialContext: (): Promise<unknown> =>
      Promise.resolve({ apiKey: 'k', account: { id: 'acct-1' } }),
    assertCanopyCloudCapability: (): Promise<void> => Promise.resolve(),
  };
});
let mockResourceContextOn = false;
jest.mock('../../lib/resource-context', () => ({
  ...jest.requireActual<object>('../../lib/resource-context'),
  resourceContextEnabled: (): boolean => mockResourceContextOn,
  resourceContextSnapshot: (): Promise<string> => Promise.resolve('snapshot'),
  assertResourceContext: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../collections/collection-store', () => ({
  readCollectionConfig: (id: string): Promise<unknown> =>
    Promise.resolve({ collection: { id, name: 'Deploy kit', mcpServers: [] } }),
  writeCollectionRemoteMetadata: (): Promise<boolean> => Promise.resolve(true),
  clearCollectionRemoteMetadataByRemoteId: (): Promise<void> =>
    Promise.resolve(),
}));
let mockSkillContextOn = false;
jest.mock('../resource-lanes', () => {
  const actual =
    jest.requireActual<typeof ResourceLanesModule>('../resource-lanes');
  return {
    ...actual,
    skillResourceContextEnabled: (): boolean => mockSkillContextOn,
    skillContextSnapshot: (): Promise<string> =>
      mockSkillContextOn
        ? Promise.resolve('fixed')
        : actual.skillContextSnapshot(),
    assertSkillContextSnapshot: (snapshot: string): Promise<void> =>
      mockSkillContextOn
        ? Promise.resolve()
        : actual.assertSkillContextSnapshot(snapshot),
  };
});
jest.mock('../skill-service', () => ({
  writeSkillRemoteMetadata: (): Promise<void> => Promise.resolve(),
}));
let mockSkillWriteRoute: ReturnType<
  typeof InProcessSkillWriteRoute.inProcessSkillWriteRouteModule
> | null = null;
jest.mock(
  '../../lib/daemon-skill-write-route',
  () =>
    new Proxy(
      jest
        .requireActual<typeof InProcessSkillWriteRoute>(
          './in-process-skill-write-route',
        )
        .inProcessSkillWriteRouteModule(jest.requireActual),
      {
        get: (target, prop, receiver): unknown =>
          Reflect.get(mockSkillWriteRoute ?? target, prop, receiver),
      },
    ),
);
jest.mock('../../lib/daemon-pipeline-package-route', () =>
  jest
    .requireActual<typeof PackageInstallDaemonRoute>(
      '../../__tests__/helpers/package-install-daemon-route',
    )
    .packageInstallRouteInProcess(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordSessionDiagnostic: (): void => undefined,
  }),
  peekObservabilityService: (): null => null,
}));
const mockLogged: string[] = [];
jest.mock('../../lib/main-process-logging', () => ({
  ...jest.requireActual<object>('../../lib/main-process-logging'),
  logMainProcessWarn: (...args: unknown[]): void => {
    mockLogged.push(JSON.stringify(args));
  },
}));
type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const mockIpcHandlers = new Map<string, IpcHandler>();
const mockIpcListeners = new Map<string, IpcHandler>();
jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
  ipcMain: {
    removeHandler: (channel: string): void => {
      mockIpcListeners.delete(channel);
    },
    handle: (channel: string, listener: IpcHandler): void => {
      mockIpcListeners.set(channel, listener);
    },
  },
}));
jest.mock('../../ipc/app-error-policy', () => ({
  ipcShowsRawErrorDetail: (): boolean => false,
}));
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: IpcHandler): void => {
    mockIpcHandlers.set(channel, handler);
  },
}));
const mockDaemonLinks = createDaemonPreferenceLinks();
jest.mock('../../canopy-runtime/electron-daemon-access', () => {
  const actual = jest.requireActual<typeof DaemonAccessModule>(
    '../../canopy-runtime/electron-daemon-access',
  );
  return {
    ...actual,
    getElectronDaemonPreferenceSessions: (
      clientInstanceId: string,
    ): ReturnType<typeof actual.getElectronDaemonPreferenceSessions> =>
      mockDaemonLinks.track(
        actual.getElectronDaemonPreferenceSessions(clientInstanceId),
      ),
  };
});

import { registerSkillHandlers } from '../skill-handlers';
import {
  createSharedCollectionForCaller,
  getSharedCollectionForCaller,
  registerCollectionHandlers,
  updateSharedCollectionForCaller,
} from '../../collections/collection-handlers';
import { updateSharedSkill } from '../canopy-server-client';
import { updateSharedCollection } from '../../collections/canopy-server-client';
import { SkillSecretDetectedError } from '../../sharing/share-operation-result';
import {
  dispatchAdvisorCollectionSharingAction,
  type AdvisorCollectionSharingHost,
} from '../../app-advisor/advisor-collection-sharing-actions';

const AT = '2026-11-19T00:00:00.000Z';
const CUSTOM = 'custom:app';
const INSTALLED = 'github:acme:skills';
const GITHUB_TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;
const skillSaying = (line: string, name = 'deploy-helper'): string =>
  `---\nname: ${name}\ndescription: Deploys.\n---\n${line}\n`;
const SECRET_SKILL = skillSaying(`Use ${GITHUB_TOKEN} to deploy.`);
const NPM_SKILL = skillSaying(`Publish with ${NPM_TOKEN}.`);
const CLEAN_SKILL = skillSaying('Set api_key: ${{ secrets.API_KEY }}');
const looksSecret = (rule: string, name = 'deploy-helper'): string =>
  `The skill "${name}" looks like it contains a secret (${rule} in SKILL.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;
const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

const remoteFields = {
  description: '',
  shareScope: 'private' as const,
  owner: { type: 'user' as const, id: 'u1', name: null },
  createdBy: { id: 'u1', name: null, email: null },
  createdAt: AT,
  updatedAt: AT,
  canUpdate: true,
  canDelete: true,
  publicShare: null,
};
const sharedSkill = (rawSkill: string): SharedSkillDetail => ({
  ...remoteFields,
  id: 'remote-1',
  name: 'deploy-helper',
  contentHash: sha256(rawSkill),
  rawSkill,
});
const RAW_COLLECTION = JSON.stringify({
  version: 1,
  name: 'Deploy kit',
  description: '',
  items: [
    { type: 'custom_skill', clientKey: 'k1', skill_name: 'deploy-helper' },
  ],
});
const sharedCollection: SharedCollectionDetail = {
  ...remoteFields,
  id: 'remote-c1',
  name: 'Deploy kit',
  contentHash: sha256(RAW_COLLECTION),
  itemCounts: { skills: 0, plugins: 0, customSkills: 1 },
  rawCollection: RAW_COLLECTION,
  collection: { version: 1, name: 'Deploy kit', description: '', items: [] },
  customSkills: [],
};

const access = jest.requireMock<typeof DaemonAccessModule>(
  '../../canopy-runtime/electron-daemon-access',
);
const health = jest
  .requireActual<{
    getElectronDaemonHealth: () => { isLatched: () => boolean };
  }>('../../canopy-runtime/electron-daemon-health')
  .getElectronDaemonHealth();
const paths = jest.requireActual<{ getDataDir: () => string }>(
  '../../lib/paths',
);
const request = jest.mocked(requestCanopyCloudJson);
const requestsSent = (): number =>
  request.mock.calls.length + mockOtherRequests.length;
const sentBody = (): unknown => {
  const body = request.mock.calls.at(-1)?.[1]?.body;
  return typeof body === 'string' ? JSON.parse(body) : undefined;
};
const invoke = (channel: string, body: unknown): Promise<unknown> => {
  const handler = mockIpcHandlers.get(channel);
  if (handler === undefined) throw new Error(`no handler for ${channel}`);
  return handler({ sender: { id: 41 } }, body);
};

function connectDaemon(connection: object): void {
  jest.spyOn(health, 'isLatched').mockReturnValue(false);
  jest.spyOn(access, 'getElectronDaemonFilesContext').mockImplementation(() =>
    Promise.resolve({
      authorityId: 'local',
      canonicalDataRoot: paths.getDataDir(),
    }),
  );
  jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue(
    standIn<ReturnType<typeof access.getElectronDaemonConnections>>({
      get: () => Promise.resolve(connection),
    }),
  );
}

beforeAll(() => {
  registerSkillHandlers();
  registerCollectionHandlers();
});
beforeEach(() => {
  request.mockReset();
  mockLogged.length = 0;
  mockOtherRequests.length = 0;
  mockResourceContextOn = false;
});
afterEach(() => {
  mockSkillWriteRoute = null;
  jest.restoreAllMocks();
  mockDaemonLinks.release();
  expect(mockLogged.join('\n')).not.toContain(GITHUB_TOKEN);
  expect(mockLogged.join('\n')).not.toContain(NPM_TOKEN);
});

describe('sharing a skill or collection from the desktop', () => {
  beforeEach(() => {
    connectDaemon({ client: { manifest: { has: (): boolean => false } } });
    for (const method of ['log', 'info', 'warn', 'error'] as const)
      jest.spyOn(console, method).mockImplementation((...args) => {
        mockLogged.push(JSON.stringify(args));
      });
  });
  const inline = (
    rawSkill: string,
    name = 'deploy-helper',
  ): SharedCollectionCustomSkillPayload => ({
    clientKey: 'k1',
    name,
    rawSkill,
  });
  const collection = (
    ...customSkills: SharedCollectionCustomSkillPayload[]
  ): object => ({ rawCollection: RAW_COLLECTION, customSkills });
  const stored = {
    skillId: 'remote-1',
    rawSkill: SECRET_SKILL,
    expectedContentHash: sha256(SECRET_SKILL),
  };

  it('refuses a secret before reading a collection shared with an organization', async () => {
    mockResourceContextOn = true;
    const update = updateSharedCollection({
      sourceCollectionId: 'local-c1',
      collectionId: 'remote-c1',
      rawCollection: RAW_COLLECTION,
      customSkills: [inline(SECRET_SKILL)],
      shareScope: 'organization',
      organizationId: 'org-1',
    });
    await expect(update).rejects.toBeInstanceOf(SkillSecretDetectedError);
    await expect(update).rejects.toMatchObject({
      kind: 'unavailable',
      stage: 'access',
      message: looksSecret('a GitHub token'),
    });
    expect(requestsSent()).toBe(0);
  });

  it.each<[string, string, object, string]>([
    [
      'a new skill',
      SKILLS_CHANNELS.SHARED_CREATE,
      { rawSkill: SECRET_SKILL, shareScope: 'private' },
      looksSecret('a GitHub token'),
    ],
    [
      'a changed skill',
      SKILLS_CHANNELS.SHARED_UPDATE,
      { skillId: 'remote-1', rawSkill: SECRET_SKILL },
      looksSecret('a GitHub token'),
    ],
    [
      'an unchanged skill made visible to a team',
      SKILLS_CHANNELS.SHARED_UPDATE,
      { ...stored, shareScope: 'team', teamId: 'team-1' },
      looksSecret('a GitHub token'),
    ],
    [
      'a skill holding a bare npm token',
      SKILLS_CHANNELS.SHARED_CREATE,
      { rawSkill: NPM_SKILL, shareScope: 'private' },
      looksSecret('an npm token'),
    ],
    [
      'a skill known only by its heading',
      SKILLS_CHANNELS.SHARED_CREATE,
      { rawSkill: `# Deploy helper\n\nUse ${GITHUB_TOKEN}.\n` },
      looksSecret('a GitHub token', 'Deploy helper'),
    ],
    [
      'a skill whose name is a secret',
      SKILLS_CHANNELS.SHARED_CREATE,
      { rawSkill: `# Deploy ${GITHUB_TOKEN}\n\nUse ${GITHUB_TOKEN}.\n` },
      "This skill's name looks like it contains a secret (a GitHub token). Rename the skill, then share again.",
    ],
    [
      'a new collection whose second skill holds a secret',
      COLLECTIONS_CHANNELS.SHARED_CREATE,
      {
        ...collection(inline(CLEAN_SKILL), inline(SECRET_SKILL)),
        shareScope: 'team',
        teamId: 'team-1',
      },
      looksSecret('a GitHub token'),
    ],
    [
      'a changed collection',
      COLLECTIONS_CHANNELS.SHARED_UPDATE,
      { collectionId: 'remote-c1', ...collection(inline(NPM_SKILL)) },
      looksSecret('an npm token'),
    ],
    [
      'a collection skill whose name is a secret',
      COLLECTIONS_CHANNELS.SHARED_CREATE,
      collection(inline(CLEAN_SKILL, `deploy-${GITHUB_TOKEN}`)),
      "One of this collection's skills has a name that looks like it contains a secret (a GitHub token). Rename it, then share again.",
    ],
  ])(
    'refuses %s before anything is sent, never repeating the secret',
    async (_case, channel, body, message) => {
      const result = await invoke(channel, body);
      expect(result).toMatchObject({
        ok: false,
        failure: { kind: 'unavailable', stage: 'access', message },
      });
      expect(JSON.stringify(result)).not.toMatch(
        new RegExp(`${GITHUB_TOKEN}|${NPM_TOKEN}`),
      );
      expect(requestsSent()).toBe(0);
    },
  );

  it.each<[string, string, object, object]>([
    [
      'a skill naming only a placeholder',
      SKILLS_CHANNELS.SHARED_CREATE,
      { rawSkill: CLEAN_SKILL, shareScope: 'private' },
      { rawSkill: CLEAN_SKILL },
    ],
    [
      "a skill naming npm's own variables",
      SKILLS_CHANNELS.SHARED_CREATE,
      { rawSkill: skillSaying('Set npm_config_registry, then npm publish.') },
      {},
    ],
    [
      'the unchanged text of a stored skill',
      SKILLS_CHANNELS.SHARED_UPDATE,
      stored,
      {},
    ],
    [
      'a stored skill made private, keeping its package',
      SKILLS_CHANNELS.SHARED_UPDATE,
      { ...stored, shareScope: 'private', preservePackage: true },
      { shareScope: 'private', preservePackage: true },
    ],
    [
      'a collection naming only a placeholder',
      COLLECTIONS_CHANNELS.SHARED_CREATE,
      { ...collection(inline(CLEAN_SKILL)), shareScope: 'private' },
      { customSkills: [inline(CLEAN_SKILL)] },
    ],
    [
      'a collection update without inline skills',
      COLLECTIONS_CHANNELS.SHARED_UPDATE,
      { collectionId: 'remote-c1', rawCollection: RAW_COLLECTION },
      { rawCollection: RAW_COLLECTION },
    ],
  ])('sends %s', async (_case, channel, body, sent) => {
    request.mockResolvedValue(
      'rawCollection' in body ? sharedCollection : sharedSkill(SECRET_SKILL),
    );
    await expect(invoke(channel, body)).resolves.toMatchObject({ ok: true });
    expect(requestsSent()).toBe(1);
    expect(sentBody()).toMatchObject(sent);
    expect(sentBody()).not.toHaveProperty('capabilityPackage');
    expect(sentBody()).not.toHaveProperty('committedPackageUploadId');
  });

  it('names the package an update expects to replace, or none, only when given', async () => {
    request.mockResolvedValue(sharedSkill(CLEAN_SKILL));
    const update = async (expected: object): Promise<unknown> => {
      await updateSharedSkill({
        skillId: 'remote-1',
        rawSkill: CLEAN_SKILL,
        ...expected,
      });
      return sentBody();
    };
    for (const expectedCurrentPackageDigest of ['pp:v1:old', null])
      expect(await update({ expectedCurrentPackageDigest })).toMatchObject({
        expectedCurrentPackageDigest,
      });
    expect(await update({})).not.toHaveProperty('expectedCurrentPackageDigest');
  });

  it('App Advisor gets the same refusals and shares a clean collection', async () => {
    const local: CollectionConfig = {
      id: 'local-c1',
      name: 'Deploy kit',
      description: '',
      skills: [],
      plugins: [],
      mcpServers: [],
      createdAt: AT,
      updatedAt: AT,
    };
    const unused = (): Promise<never> => Promise.reject(new Error('not used'));
    const host = (rawSkill: string): AdvisorCollectionSharingHost => ({
      selectedOrganizationId: () => undefined,
      memberOrganizationIds: () => Promise.resolve(new Set<string>()),
      loadCollection: () => Promise.resolve(local),
      editable: () =>
        Promise.resolve({
          remoteId: '',
          name: 'Deploy kit',
          description: '',
          items: [
            {
              kind: 'draft_custom_skill',
              clientKey: 'k1',
              localSkillId: 'custom:app/deploy-helper',
              skillName: 'deploy-helper',
            },
          ],
        }),
      payload: (editable) =>
        buildSharedCollectionPayload({
          ...editable,
          customSkillReader: () => Promise.resolve(rawSkill),
        }),
      listShared: unused,
      getShared: () => Promise.resolve(sharedCollection),
      createShared: createSharedCollectionForCaller,
      updateShared: updateSharedCollectionForCaller,
      deleteShared: unused,
      resolveImport: unused,
      saveCollection: unused,
      installPackage: unused,
      confirm: unused,
    });
    const share = {
      type: 'collections.share',
      id: 'local-c1',
      shareScope: 'team',
      teamId: 'team-1',
    } as const;
    const update = {
      type: 'collections.update_shared',
      id: 'local-c1',
      collectionId: 'remote-c1',
    } as const;
    for (const action of [share, update]) {
      const refused = await dispatchAdvisorCollectionSharingAction(
        action,
        host(SECRET_SKILL),
      );
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: 'execution_failed',
          message: looksSecret('a GitHub token'),
        },
      });
      expect(JSON.stringify(refused)).not.toContain(GITHUB_TOKEN);
    }
    const withoutTexts: Partial<SharedCollectionDetail> = {
      ...sharedCollection,
    };
    delete withoutTexts.customSkills;
    expect(
      await dispatchAdvisorCollectionSharingAction(
        { type: 'collections.import_shared', collectionId: 'remote-c1' },
        {
          ...host(CLEAN_SKILL),
          getShared: () =>
            Promise.resolve(
              standIn<SharedCollectionDetail>({
                ...withoutTexts,
                customSkillsOmitted: true,
              }),
            ),
        },
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_target' } });
    expect(requestsSent()).toBe(0);
    request.mockResolvedValue(sharedCollection);
    expect(
      await dispatchAdvisorCollectionSharingAction(share, host(CLEAN_SKILL)),
    ).toMatchObject({ ok: true });
    expect(sentBody()).toMatchObject({ customSkills: [inline(CLEAN_SKILL)] });
  });
});

describe('publishing a skill to the cloud', () => {
  type PublishModule = typeof PublishSkillModule;
  type ShareResultModule = typeof ShareOperationResultModule;
  type Step =
    | 'afterCreate'
    | 'afterUpdate'
    | 'link'
    | 'consent'
    | 'updateFails'
    | 'commitFails'
    | 'blobVanished'
    | 'packagedSecret'
    | 'packageRace';
  interface World {
    sourceId: string;
    raw: string;
    copy: SharedSkillDetail | null;
    created: string[];
    updates: number;
    link: ShareRemoteMetadata | undefined;
    consents: CloudCopyConsentStore;
    commits: string[][];
    resources: PipelinePackageManifestV1['resources'];
    secretRefusal?: string;
    stopAt: Step | undefined;
  }
  type Deps = PublishSkillModule.PublishSkillDeps &
    PublishSkillModule.KeepInStepDeps;

  const V1 = skillSaying('One.', 'helper');
  const V2 = skillSaying('Two.', 'helper');
  const V3 = skillSaying('Three.', 'helper');
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  const digestFor = (selected: readonly string[]): string =>
    `pp:v1:${selected.join(',') || 'none'}`;
  const NARROW = digestFor([]);
  const WIDE = digestFor(['res-r']);
  const filesFor = (selected: readonly string[]): string[] => [
    'skill|claude|helper/SKILL.md',
    ...(selected.length > 0 ? ['res-r|claude|helper/r.md'] : []),
  ];
  const resource = (
    id: string,
    provider: 'claude' | 'codex' = 'claude',
  ): PipelinePackageManifestV1['resources'][number] => ({
    id,
    kind: 'standalone_skill',
    displayName: id,
    sourceLabel: 'Custom',
    sourceVisibility: 'local',
    invocationKeys: [],
    dependencyResourceIds: [],
    trees: [
      {
        provider,
        runtimeKind: 'standalone_skill',
        rootName: id.replace(/-codex$/, ''),
        entries: [],
      },
    ],
  });
  const packageOf = (
    digest: string,
    listed = digest === NARROW ? [] : digest.slice('pp:v1:'.length).split(','),
  ): PipelinePackageSummary => ({
    digest,
    version: 1,
    resources: listed.map((id) => ({
      id,
      displayName: id,
      kind: 'standalone_skill',
      sourceLabel: 'Custom',
      fileCount: 1,
      totalBytes: 1,
      affectedSteps: [],
    })),
    environmentRequirements: [],
    totalFiles: 0,
    totalBytes: 0,
  });
  const copyOf = (
    raw: string,
    digest: string,
    over: Partial<SharedSkillDetail> = {},
  ): SharedSkillDetail => ({
    ...sharedSkill(raw),
    name: 'helper',
    package: packageOf(digest),
    ...over,
  });
  const localOf = (world: World): string => `${world.sourceId}/helper`;
  const consentOf = (world: World): CloudCopyConsent | null =>
    world.consents.get(localOf(world));

  function unpublished(raw = V1, stopAt?: Step): World {
    const root = mkdtempSync(join(tmpdir(), 'skill-publish-'));
    roots.push(root);
    return {
      sourceId: CUSTOM,
      raw,
      copy: null,
      created: [],
      updates: 0,
      link: undefined,
      consents: CloudCopyConsentStore.inSkillsRoot(root),
      commits: [],
      resources: [resource('res-r')],
      stopAt,
    };
  }
  function published(
    selected: string[] = [],
    over: Partial<World> = {},
  ): World {
    const copy = copyOf(V1, digestFor(selected));
    const world: World = {
      ...unpublished(V2),
      copy,
      link: {
        accountId: 'acct-1',
        remoteId: copy.id,
        contentHash: copy.contentHash,
        shareScope: copy.shareScope,
        sharedAt: copy.updatedAt,
      },
      ...over,
    };
    world.consents.set(localOf(world), {
      accountId: 'acct-1',
      remoteId: copy.id,
      keepInStep: world.sourceId === CUSTOM,
      consentedAt: AT,
      selectedOptionalResourceIds: selected,
      files: filesFor(selected),
      withheld: [],
      audience: 'private',
      ...(world.sourceId === CUSTOM ? {} : { sourceFingerprint: 'folder-0' }),
    });
    return world;
  }

  interface Started {
    publish: PublishModule;
    cloud: typeof CloudClientModule;
    share: ShareResultModule;
    refused: typeof CatalogModule.CatalogHostRefusedError;
  }
  const start = (): Started => {
    let started: Started | undefined;
    jest.isolateModules(() => {
      started = {
        refused: jest.requireActual<typeof CatalogModule>(
          '@canopy/core-runtime/node/catalog',
        ).CatalogHostRefusedError,
        publish: jest.requireActual<PublishModule>('../publish-skill-to-cloud'),
        cloud: jest.requireMock<typeof CloudClientModule>(
          '../../canopy-cloud/client',
        ),
        share: jest.requireActual<ShareResultModule>(
          '../../sharing/share-operation-result',
        ),
      };
    });
    if (started === undefined) throw new Error('publish module not loaded');
    return started;
  };

  function depsFor(world: World, { cloud, share }: Started): Deps {
    const stops = (step: Step): boolean => {
      if (world.stopAt !== step) return false;
      world.stopAt = undefined;
      return true;
    };
    const exitAt = (step: Step): void => {
      if (stops(step)) throw new Error(`the app exited at ${step}`);
    };
    const offline = (): Error =>
      new cloud.CanopyCloudClientError('network-error', 'offline');
    return {
      loadSkills: () =>
        Promise.resolve([
          {
            name: 'helper',
            sourceId: world.sourceId,
            description: '',
            source: world.sourceId === CUSTOM ? 'Custom' : 'GitHub',
            installedAt: AT,
            updatedAt: AT,
            updateAvailable: false,
            ...(world.sourceId === CUSTOM ? { custom: true } : {}),
            ...(world.link === undefined ? {} : { remote: world.link }),
          },
        ]),
      readRawSkill: () => Promise.resolve(world.raw),
      installedSkillsEnabled: () => Promise.resolve(true),
      readInstalledSkill: () => Promise.resolve(world.raw),
      fingerprintInstalledSkill: () => Promise.resolve('folder-1'),
      assertCreateAudienceSupported: () => Promise.resolve(),
      analysisSubject: () =>
        Promise.resolve({
          sourceId: world.sourceId,
          skillName: 'helper',
          contentHash: sha256(world.raw),
          cloudCopy: true,
          audience: 'private',
          accountId: 'acct-1',
        }),
      analysisFacts: (_analysisId, selected) =>
        Promise.resolve({
          contentHash: sha256(world.raw),
          ready: world.secretRefusal === undefined,
          files: filesFor(selected),
          withheld: [],
          ...(world.secretRefusal === undefined
            ? {}
            : { secretRefusal: world.secretRefusal }),
        }),
      analyzeSkill: () => Promise.resolve('analysis-keep'),
      analysisResources: () => Promise.resolve(world.resources),
      readConsent: (localId) => Promise.resolve(world.consents.get(localId)),
      credentials: () =>
        Promise.resolve({
          accountId: 'acct-1',
          context: { baseUrl: 'https://cloud.example.test', apiKey: 'k' },
        }),
      commitPackage: async (pkg) => {
        await Promise.resolve();
        if (stops('commitFails')) throw offline();
        if (stops('blobVanished'))
          throw new share.ShareStageError(
            'upload',
            new share.PackageAnalysisMissingError(),
          );
        if (stops('packagedSecret'))
          throw new share.SkillSecretDetectedError(
            looksSecret('a credential variable', 'deploy-env'),
            'prepare',
          );
        world.commits.push([...pkg.selectedOptionalResourceIds]);
        return {
          capabilityPackage: {
            version: 1,
            digest: digestFor(pkg.selectedOptionalResourceIds),
          },
          committedPackageUploadId: 'upload-1',
        };
      },
      linkedCopy: (skillId) => {
        const read = world.copy?.id === skillId ? world.copy : null;
        if (read !== null && stops('packageRace'))
          world.copy = { ...read, package: packageOf(WIDE) };
        return Promise.resolve(read);
      },
      createSharedSkill: async (body) => {
        await Promise.resolve();
        if (world.copy?.contentHash !== sha256(body.rawSkill)) {
          const id = `remote-${world.created.length + 1}`;
          world.created.push(id);
          world.copy = copyOf(body.rawSkill, body.capabilityPackage.digest, {
            id,
          });
        }
        exitAt('afterCreate');
        return world.copy;
      },
      updateSharedSkill: async (body) => {
        await Promise.resolve();
        if (stops('updateFails')) throw offline();
        if (world.copy?.id !== body.skillId)
          throw new cloud.CanopyCloudClientError('http-error', 'gone', 404);
        if (
          world.copy.contentHash !== body.expectedContentHash ||
          (body.expectedCurrentPackageDigest !== undefined &&
            body.expectedCurrentPackageDigest !==
              (world.copy.package?.digest ?? null))
        )
          throw new cloud.CanopyCloudClientError('http-error', 'moved', 409);
        world.updates += 1;
        world.copy = copyOf(body.rawSkill, body.capabilityPackage.digest);
        const updated = world.copy;
        exitAt('afterUpdate');
        return updated;
      },
      writeLink: async (_localId, remote) => {
        await Promise.resolve();
        exitAt('link');
        world.link = remote;
      },
      writeConsent: async (localId, consent) => {
        await Promise.resolve();
        exitAt('consent');
        world.consents.set(localId, consent);
      },
      now: () => AT,
    };
  }

  const publish = async (
    world: World,
    selected: string[] = [],
    expectSecret = false,
  ): Promise<unknown> => {
    const started = start();
    const attempt = started.publish.publishSkillToCloud(
      `skill:${localOf(world)}`,
      {
        analysisId: 'analysis-1',
        selectedOptionalResourceIds: selected,
        keepInStep: true,
      },
      depsFor(world, started),
      { expectedAccountId: 'acct-1' },
    );
    if (expectSecret) {
      await expect(attempt).rejects.toBeInstanceOf(started.refused);
      expect(started.cloud.requestCanopyCloudJson).not.toHaveBeenCalled();
      expect(requestsSent()).toBe(0);
    }
    const outcome = await attempt.catch((error: unknown) => error);
    expect(world.stopAt).toBeUndefined();
    return outcome;
  };
  const send = async (
    world: World,
  ): Promise<PublishSkillModule.KeepInStepOutcome> => {
    const started = start();
    const deps = depsFor(world, started);
    const outcome = await started.publish.keepCloudSkillsInStep(
      ['remote-1'],
      {},
      deps,
    );
    await started.publish.keepCloudSkillsInStep([], {}, deps);
    await new Promise((resolve) => setImmediate(resolve));
    expect(world.stopAt).toBeUndefined();
    return outcome;
  };

  it.each<[string, string, boolean, string]>([
    [
      'a credential variable',
      `Run with NPM_TOKEN=npm_${'x'.repeat(8)} set.`,
      true,
      `npm_${'x'.repeat(8)}`,
    ],
    [
      'a password in a URL',
      'Connect to postgres://admin:pw@db/app.',
      true,
      'pw',
    ],
    ['an npm token', `Publish with ${NPM_TOKEN}.`, false, NPM_TOKEN],
  ])(
    'refuses a SKILL.md holding %s before its package uploads',
    async (rule, line, onlyInSkillText, secret) => {
      const raw = skillSaying(line, 'helper');
      expect(
        findPackageFileCredentialRule(new TextEncoder().encode(raw)) === null,
      ).toBe(onlyInSkillText);
      const world = unpublished(raw);
      const refused = await publish(world, [], true);
      expect(refused).toMatchObject({
        refusal: 'publish-secret-detected',
        cause: { message: looksSecret(rule, 'helper') },
      });
      expect(JSON.stringify(refused)).not.toContain(NPM_TOKEN);
      expect(JSON.stringify(refused)).not.toContain(secret);
      expect([world.commits, world.created]).toEqual([[], []]);
    },
  );

  it('names a carried skill that holds a secret, whether the review or the upload finds it', async () => {
    const message = looksSecret('a credential variable', 'deploy-env');
    const reviewed = { ...unpublished(), secretRefusal: message };
    for (const world of [reviewed, unpublished(V1, 'packagedSecret')]) {
      expect(await publish(world, [], true)).toMatchObject({
        refusal: 'publish-secret-detected',
        cause: { message },
      });
      expect([world.commits, world.created]).toEqual([[], []]);
    }
  });

  it('asks for a new review when a packaged file vanishes during the upload', async () => {
    const created = unpublished(V1, 'blobVanished');
    expect(await publish(created)).toMatchObject({
      refusal: 'publish-package-stale',
    });
    expect(created.created).toEqual([]);
    const linked = published([], { stopAt: 'blobVanished' });
    expect((await send(linked)).usedLastCopy).toEqual([
      { name: 'helper', reason: 'needs_consent' },
    ]);
    expect(linked.updates).toBe(0);
  });

  it('links the one copy it created when the app exits before the link is saved', async () => {
    const world = unpublished(V1, 'afterCreate');
    expect(await publish(world)).toBeInstanceOf(Error);
    expect(world.link).toBeUndefined();
    expect(await publish(world)).toMatchObject({ publicationId: 'remote-1' });
    expect(world.created).toEqual(['remote-1']);
    expect(world.link).toMatchObject({
      remoteId: 'remote-1',
      contentHash: sha256(V1),
    });
    expect(consentOf(world)).toMatchObject({ remoteId: 'remote-1' });
  });

  it('ends linked at the new version after an exit between the update and its link', async () => {
    const updated = published([], { stopAt: 'afterUpdate' });
    expect(await publish(updated)).toBeInstanceOf(Error);
    expect(updated.link?.contentHash).toBe(sha256(V1));
    expect(await publish(updated)).toMatchObject({
      publicationId: 'remote-1',
      revision: sha256(V2),
    });
    expect(updated.link?.contentHash).toBe(sha256(V2));

    const sent = published([], { stopAt: 'link' });
    expect((await send(sent)).republished).toEqual(['helper']);
    expect(sent.link?.contentHash).toBe(sha256(V1));
    expect(await send(sent)).toMatchObject({
      usedLastCopy: [],
      republished: ['helper'],
    });
    expect(sent.link?.contentHash).toBe(sha256(V2));
  });

  it.each([
    ['holds other text', copyOf(V3, NARROW), 'publish-revision-moved'],
    ['has another package', copyOf(V2, WIDE), 'publish-revision-moved'],
    [
      'is shared more widely',
      copyOf(V2, NARROW, { shareScope: 'team' }),
      'publish-package-stale',
    ],
  ])(
    'refuses to overwrite a cloud copy that %s now',
    async (_case, copy, refusal) => {
      const world = published([], { copy });
      expect(await publish(world)).toMatchObject({ refusal });
      expect(world.copy).toBe(copy);
      expect(world.link?.contentHash).toBe(sha256(V1));
    },
  );

  it('keeps a package someone else attaches while a publish or a send is under way', async () => {
    const world = published([], {
      copy: copyOf(V2, NARROW),
      stopAt: 'packageRace',
    });
    expect(await publish(world)).toMatchObject({
      refusal: 'publish-revision-moved',
    });
    expect(world.copy?.package?.digest).toBe(WIDE);
    world.stopAt = 'packageRace';
    world.copy = copyOf(V2, NARROW);
    expect((await send(world)).usedLastCopy).toEqual([
      { name: 'helper', reason: 'changed_elsewhere' },
    ]);
    expect(world.updates).toBe(0);
    expect(world.copy.package?.digest).toBe(WIDE);
  });

  it.each([
    ['the same text', V2],
    ['the earlier text', V1],
  ])(
    'never reattaches a file someone removed by publishing %s',
    async (_case, text) => {
      const world = published(['res-r'], { copy: copyOf(text, NARROW) });
      await send(world);
      expect(world.commits.flat()).not.toContain('res-r');
      expect(world.copy).toMatchObject({
        contentHash: sha256(V2),
        package: { digest: NARROW },
      });
    },
  );

  it('sends both copies of a pair the cloud lists once, and drops a file the cloud copy lost', async () => {
    const pair = ['res-r', 'res-r-codex'];
    const resources = [
      resource('res-r'),
      resource('res-r-codex', 'codex'),
      resource('res-s'),
    ];
    const paired = published(pair, {
      resources,
      copy: copyOf(V1, digestFor(pair), {
        package: packageOf(digestFor(pair), ['res-r']),
      }),
    });
    expect((await send(paired)).republished).toEqual(['helper']);
    expect(paired.commits).toEqual([pair]);
    const lost = published(['res-r-codex', 'res-s'], {
      resources,
      copy: copyOf(V1, digestFor(['res-s'])),
    });
    await send(lost);
    expect(lost.commits).toEqual([['res-s']]);
  });

  it('does not keep a new copy in step when the app exits before consent is saved', async () => {
    const world = unpublished(V1, 'consent');
    expect(await publish(world)).toBeInstanceOf(Error);
    expect(world.link?.remoteId).toBe('remote-1');
    world.raw = V2;
    world.commits.length = 0;
    expect((await send(world)).republished).toEqual([]);
    expect(world.commits).toEqual([]);
  });

  it.each<[string, Step, string[], string[]]>([
    ['drops a file and exits after the update', 'afterUpdate', ['res-r'], []],
    ['drops a file and exits before the link', 'link', ['res-r'], []],
    ['drops a file and exits before consent', 'consent', ['res-r'], []],
    ['adds a file and exits before consent', 'consent', [], ['res-r']],
  ])(
    'a publish that %s leaves later sends without that file',
    async (_case, stopAt, before, selected) => {
      const world = published(before, { stopAt });
      expect(await publish(world, selected)).toBeInstanceOf(Error);
      if (selected.length > 0) {
        expect(world.copy?.package?.digest).toBe(digestFor(selected));
        expect(consentOf(world)?.selectedOptionalResourceIds).toEqual(before);
      }
      world.raw = V3;
      world.commits.length = 0;
      await send(world);
      expect(world.commits.flat()).not.toContain('res-r');
      if (selected.length > 0) expect(world.commits).toEqual([[]]);
    },
  );

  it.each<[string, Step, string, string[], string[]]>([
    ['upload while dropping a file', 'commitFails', CUSTOM, ['res-r'], []],
    ['update while dropping a file', 'updateFails', CUSTOM, ['res-r'], []],
    ['update while adding a file', 'updateFails', CUSTOM, [], ['res-r']],
    ['update of an installed skill', 'updateFails', INSTALLED, [], []],
  ])(
    'a failed %s leaves the consent and the cloud copy as they were',
    async (_case, stopAt, sourceId, before, selected) => {
      const world = published(before, { stopAt, sourceId });
      const [consent, copy] = [consentOf(world), world.copy];
      expect(await publish(world, selected)).toMatchObject({
        refusal: 'publish-remote-unavailable',
      });
      expect(consentOf(world)).toEqual(consent);
      expect(world.copy).toBe(copy);
    },
  );
});

describe('uninstalling and saving skills across failures and exits', () => {
  interface World {
    root: string;
    frozen?: string;
    full: boolean;
    skills: typeof SkillServiceModule;
    lock: typeof LockFileModule;
    paths: typeof SkillPathsModule;
    mutations: typeof SkillMutationsModule;
    receipts: typeof ReceiptsModule;
    store: typeof SkillStoreModule;
    packages: typeof PackageInstallModule | undefined;
  }

  const LINK: ShareRemoteMetadata = {
    remoteId: 'remote-1',
    contentHash: 'a'.repeat(64),
    shareScope: 'private',
    sharedAt: AT,
  };
  const ONE = skillSaying('One.', 'helper');
  const TWO = skillSaying('Two.', 'helper');
  const LATER = '2026-12-02T00:00:00.000Z';
  const OPERATION = '00000000-0000-4000-8000-000000000002';
  const PENDING = 'interrupted uninstall';
  const savedDataDir = process.env.CANOPY_DATA_DIR;
  const roots: string[] = [];
  let hits = 0;
  beforeEach(() => {
    hits = 0;
  });
  afterEach(() => {
    mockSkillContextOn = false;
  });
  afterAll(() => {
    if (savedDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = savedDataDir;
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function start(root: string, full: boolean): World {
    process.env.CANOPY_DATA_DIR = root;
    let world: World | undefined;
    jest.isolateModules(() => {
      mockSkillWriteRoute = jest
        .requireActual<typeof InProcessSkillWriteRoute>(
          './in-process-skill-write-route',
        )
        .inProcessSkillWriteRouteModule(jest.requireActual);
      world = {
        root,
        full,
        skills: jest.requireActual<World['skills']>('../skill-service'),
        lock: jest.requireActual<World['lock']>(
          '@canopy/core-runtime/node/catalog/skill-store/lock-file',
        ),
        paths: jest.requireActual<World['paths']>('../paths'),
        mutations: jest.requireActual<World['mutations']>('../skill-mutations'),
        receipts: jest.requireActual<World['receipts']>(
          '../../lib/resource-install-receipts',
        ),
        store: jest.requireActual<World['store']>(
          '@canopy/core-runtime/node/catalog/skill-store/skill-service',
        ),
        packages: full
          ? jest.requireActual<typeof PackageInstallModule>(
              '../skill-package-install',
            )
          : undefined,
      };
    });
    if (world === undefined) throw new Error('skill service not loaded');
    return world;
  }
  function newWorld(full = false): World {
    const root = mkdtempSync(join(tmpdir(), 'skill-recovery-'));
    roots.push(root);
    return start(root, full);
  }
  function relaunch(world: World): World {
    jest.restoreAllMocks();
    return start(world.frozen ?? world.root, world.full);
  }
  async function recover(
    world: World,
    arm?: (next: World) => void,
  ): Promise<World> {
    const next = relaunch(world);
    arm?.(next);
    next.skills.loadSkills();
    await next.mutations.runSkillMutation(() => Promise.resolve());
    return next;
  }
  function exit(world: World): never {
    if (world.frozen === undefined) {
      hits += 1;
      world.frozen = `${world.root}-exit-${roots.length}`;
      roots.push(world.frozen);
      renameSync(world.root, world.frozen);
    }
    throw new Error('the app exited');
  }
  function fail(code = 'EIO'): never {
    hits += 1;
    throw Object.assign(new Error('i/o'), { code });
  }

  type Hook = (first: string, second: string) => void;
  const nothing = (): void => undefined;
  function around(
    method: 'renameSync' | 'readFileSync' | 'readdirSync',
    before: Hook,
    after: Hook = nothing,
  ): void {
    const original = realFs[method];
    jest.spyOn(realFs, method).mockImplementation(
      standIn((...args: unknown[]): unknown => {
        const [first, second] = [String(args[0]), String(args[1])];
        before(first, second);
        const result: unknown = Reflect.apply(original, realFs, args);
        after(first, second);
        return result;
      }),
    );
  }
  function aroundAsync(
    method: 'rename' | 'mkdir' | 'rm' | 'open' | 'lstat' | 'readFile',
    before: Hook,
    after: Hook = nothing,
  ): void {
    const original = realFsp[method];
    jest.spyOn(realFsp, method).mockImplementation(
      standIn(async (...args: unknown[]): Promise<unknown> => {
        const [first, second] = [String(args[0]), String(args[1])];
        before(first, second);
        const result: unknown = await Reflect.apply(original, realFsp, args);
        after(first, second);
        return result;
      }),
    );
  }

  const dirOf = (world: World, sourceId = CUSTOM, name = 'helper'): string =>
    world.paths.getSkillDir(sourceId, name);
  const rootFile = (world: World, name: string): string =>
    join(world.paths.getSkillsRootDir(), name);
  const linksFile = (world: World): string =>
    rootFile(world, '.share-links.json');
  const recordFile = (world: World): string =>
    rootFile(world, `.canopy-uninstall-${OPERATION}.json`);
  const ledgerFile = (world: World): string =>
    join(world.root, 'shared-item-update-subscriptions.json');
  const isRecord = (file: string): boolean =>
    basename(file).startsWith('.canopy-uninstall-');
  const isRecordRewrite = (file: string): boolean =>
    basename(file).startsWith('..canopy-uninstall-');
  const isTrash = (file: string): boolean =>
    file.includes('.canopy-skill-uninstall-');

  function putFolder(dir: string, text: string): void {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, 'refs'), { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), text);
    writeFileSync(join(dir, 'refs', 'a.md'), 'A.\n');
  }
  const record = (world: World, updatedAt = AT): void =>
    world.lock.addLockEntry(INSTALLED, 'helper', {
      sourceId: INSTALLED,
      source: 'acme/skills',
      sourceType: 'github',
      sourceUrl: 'https://github.com/acme/skills',
      skillPath: 'skills/helper',
      skillFolderHash: 'tree-1',
      installedAt: AT,
      updatedAt,
    });
  function installed(
    world: World,
    sourceId = CUSTOM,
    link: ShareRemoteMetadata | null = LINK,
  ): string {
    const dir = dirOf(world, sourceId);
    putFolder(dir, ONE);
    if (sourceId === INSTALLED) record(world);
    if (link)
      writeFileSync(
        linksFile(world),
        JSON.stringify({ [`${sourceId}/helper`]: link }),
      );
    return dir;
  }
  const remove = (
    world: World,
    sourceId = CUSTOM,
    name = 'helper',
  ): Promise<{ success: boolean; error?: string }> =>
    world.skills.removeSkillForContext(sourceId, name);

  const leftovers = (world: World): string[] =>
    readdirSync(world.paths.getSkillsRootDir(), { recursive: true })
      .map(String)
      .filter((name) => /(^|\/)\.canopy-|\.claimed$/.test(name));
  const pendingRecords = (world: World): number =>
    leftovers(world).filter(isRecord).length;
  const links = (world: World): Record<string, unknown> =>
    existsSync(linksFile(world))
      ? z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(readFileSync(linksFile(world), 'utf8')))
      : {};
  function listed(world: World): string[] {
    const result = world.skills.loadSkills();
    if (!result.success || !result.data) throw new Error(result.error);
    return result.data.map((skill) => `${skill.sourceId}/${skill.name}`);
  }
  const state = (world: World, sourceId = CUSTOM): object => ({
    listed: listed(world).includes(`${sourceId}/helper`),
    locked: `${sourceId}/helper` in world.lock.readLockFile().skills,
    link: links(world)[`${sourceId}/helper`] ?? null,
    leftovers: leftovers(world),
  });
  const kept = (sourceId = CUSTOM, link: unknown = LINK): object => ({
    listed: true,
    locked: sourceId === INSTALLED,
    link,
    leftovers: [],
  });
  const GONE = { listed: false, locked: false, link: null, leftovers: [] };
  const textAt = (dir: string): string | null =>
    existsSync(join(dir, 'SKILL.md'))
      ? readFileSync(join(dir, 'SKILL.md'), 'utf8')
      : null;

  const exitBeforeFolderMoves = (world: World, dir: string): void =>
    around('renameSync', (from) => {
      if (from === dir) exit(world);
    });
  const exitBeforeLinkClears = (world: World): void =>
    around('renameSync', (_from, to) => {
      if (to === linksFile(world)) exit(world);
    });
  const exitBeforeLockEntryGoes = (world: World): void => {
    jest
      .spyOn(world.lock, 'removeLockEntry')
      .mockImplementation(() => exit(world));
  };

  it.each<[string, string, (world: World, dir: string) => void, object]>([
    [
      'undoes a custom skill uninstall that stopped before its folder moved',
      CUSTOM,
      exitBeforeFolderMoves,
      kept(),
    ],
    [
      'undoes an installed skill uninstall that stopped before its folder moved',
      INSTALLED,
      exitBeforeFolderMoves,
      kept(INSTALLED),
    ],
    [
      'finishes an uninstall that stopped part way through deleting the folder',
      INSTALLED,
      (world): void =>
        aroundAsync('rm', (target) => {
          if (!isTrash(target)) return;
          rmSync(join(target, 'SKILL.md'), { force: true });
          exit(world);
        }),
      GONE,
    ],
    [
      'finishes an uninstall that stopped before its lock entry was removed',
      INSTALLED,
      exitBeforeLockEntryGoes,
      GONE,
    ],
    [
      'finishes an uninstall that stopped before its record was removed',
      CUSTOM,
      (world): void =>
        aroundAsync('rm', nothing, (target) => {
          if (isTrash(target)) exit(world);
        }),
      GONE,
    ],
    [
      'finishes an uninstall of a missing folder that stopped before its link was cleared',
      CUSTOM,
      (world, dir): void => {
        rmSync(dir, { recursive: true });
        exitBeforeLinkClears(world);
      },
      GONE,
    ],
  ])('%s', async (_case, sourceId, arm, expected) => {
    const world = newWorld();
    arm(world, installed(world, sourceId));
    await remove(world, sourceId);
    expect(hits).toBe(1);
    expect(state(await recover(world), sourceId)).toEqual(expected);
  });

  it('undoes an uninstall whose folder move and link repair both fail', async () => {
    const world = newWorld();
    const dir = installed(world);
    let linkWrites = 0;
    around('renameSync', (from, to) => {
      if (from === dir) fail();
      if (to === linksFile(world) && ++linkWrites === 2) fail();
    });
    expect(await remove(world)).toMatchObject({ success: false });
    expect(hits).toBe(2);
    expect(state(await recover(world))).toEqual(kept());
  });

  it('changes nothing when the folder cannot be moved or the account changes meanwhile', async () => {
    const world = newWorld();
    const dir = installed(world);
    around('renameSync', (from) => {
      if (from === dir) fail('EXDEV');
    });
    expect(await remove(world)).toMatchObject({ success: false });
    jest.restoreAllMocks();
    expect(state(world)).toEqual(kept());
    let stale = false;
    aroundAsync('lstat', (target) => {
      if (target === dir) stale = true;
    });
    expect(
      await world.skills.removeSkillForContext(
        CUSTOM,
        'helper',
        undefined,
        () => (stale ? Promise.reject(new Error('stale')) : Promise.resolve()),
      ),
    ).toEqual({ success: false, error: 'stale' });
    jest.restoreAllMocks();
    expect(state(world)).toEqual(kept());
  });

  const recordUnwritable = (): void =>
    aroundAsync('open', (file) => {
      if (isRecordRewrite(file)) fail();
    });
  const NAMED = JSON.stringify([LINK.remoteId]);
  it.each<
    [string, 'folder' | 'link', ((world: World) => void) | null, string?]
  >([
    ['while the uninstall was interrupted', 'folder', nothing],
    [
      'while the uninstall record cannot be read',
      'folder',
      (): void =>
        aroundAsync('readFile', (file) => {
          if (isRecord(file)) fail();
        }),
    ],
    [
      'while the uninstall record cannot be rewritten',
      'folder',
      recordUnwritable,
    ],
    [
      'while its link is still stored and the record cannot be rewritten',
      'link',
      recordUnwritable,
    ],
    [
      'by an app that exits before clearing the link',
      'link',
      exitBeforeLinkClears,
    ],
    [
      'by an app that exits at the record rewrite with a damaged deleted-shares list',
      'link',
      (world): void =>
        aroundAsync('open', (file) => {
          if (isRecordRewrite(file)) exit(world);
        }),
      'damaged',
    ],
    ['according to the deleted-shares list', 'folder', null, NAMED],
    [
      'according to the deleted-shares list, with its link still stored',
      'link',
      null,
      NAMED,
    ],
    [
      'perhaps, when the deleted-shares list cannot be read',
      'folder',
      null,
      'damaged',
    ],
  ])(
    'an undone uninstall never links the skill to a share deleted %s',
    async (_case, stoppedAt, fault, list = '') => {
      const world = newWorld();
      const dir = installed(world);
      if (stoppedAt === 'folder') exitBeforeFolderMoves(world, dir);
      else exitBeforeLinkClears(world);
      await remove(world);
      const next = relaunch(world);
      if (list !== '')
        writeFileSync(rootFile(next, '.deleted-share-remotes.json'), list);
      if (fault) {
        fault(next);
        await next.skills
          .clearSkillRemoteMetadataByRemoteId(LINK.remoteId)
          .catch(nothing);
        expect(hits).toBeGreaterThan(fault === nothing ? 0 : 1);
      }
      expect(state(await recover(next))).toEqual(kept(CUSTOM, null));
    },
  );

  it.each<[string, string, (world: World, dir: string) => void]>([
    ['lock entry was removed', INSTALLED, exitBeforeLockEntryGoes],
    ['link was cleared', CUSTOM, exitBeforeLinkClears],
  ])(
    'leaves a skill installed again after an uninstall stopped before its %s, without the old link',
    async (_case, sourceId, arm) => {
      const world = newWorld();
      arm(world, installed(world, sourceId));
      await remove(world, sourceId);
      expect(hits).toBe(1);
      const next = relaunch(world);
      putFolder(dirOf(next, sourceId), TWO);
      if (sourceId === INSTALLED) record(next);
      const recovered = await recover(next);
      expect(state(recovered, sourceId)).toEqual(kept(sourceId, null));
      expect(textAt(dirOf(recovered, sourceId))).toBe(TWO);
    },
  );

  it('gives a skill installed while an interrupted uninstall is undone no old link', async () => {
    const world = newWorld();
    exitBeforeFolderMoves(world, installed(world));
    await remove(world);
    const next = await recover(world, (started) =>
      aroundAsync('open', (file) => {
        if (basename(file) !== '.deleted-share-remotes.json') return;
        hits += 1;
        putFolder(dirOf(started), TWO);
      }),
    );
    expect(hits).toBe(2);
    expect(state(next)).toEqual(kept(CUSTOM, null));
    expect(textAt(dirOf(next))).toBe(TWO);
  });

  it.each([
    ['a new entry and folder', LATER, true],
    ['the same entry and a folder', AT, true],
    ['only its entry so far', LATER, false],
  ])(
    'keeps an install that writes %s while the uninstall finishes',
    async (_case, updatedAt, withFolder) => {
      const world = newWorld();
      const dir = installed(world, INSTALLED, null);
      let moved = false;
      around('renameSync', nothing, (from) => {
        if (from === dir) moved = true;
      });
      aroundAsync('open', (file) => {
        if (!moved || hits > 0 || file !== dirname(dir)) return;
        hits += 1;
        if (withFolder) putFolder(dir, TWO);
        record(world, updatedAt);
      });
      expect(await remove(world, INSTALLED)).toMatchObject({ success: true });
      expect(hits).toBe(1);
      jest.restoreAllMocks();
      expect(state(world, INSTALLED)).toEqual({
        ...kept(INSTALLED, null),
        listed: withFolder,
      });
    },
  );

  it.each([
    ['replaces the folder', CUSTOM, true, true],
    ['writes its lock entry', INSTALLED, true, false],
    ['fills a name whose folder was missing', INSTALLED, false, true],
  ])(
    'keeps an install that %s while the uninstall reads the folder',
    async (_case, sourceId, present, replaces) => {
      const world = newWorld();
      const link = present ? LINK : null;
      const dir = installed(world, sourceId, link);
      if (!present) rmSync(dir, { recursive: true });
      const land = (target: string): void => {
        if (hits > 0 || target !== dir) return;
        hits += 1;
        if (replaces) putFolder(dir, TWO);
        if (sourceId === INSTALLED) record(world, LATER);
      };
      const lstat = realFsp.lstat;
      jest
        .spyOn(realFsp, 'lstat')
        .mockImplementation((target, options) =>
          lstat(target, options).finally(() => land(String(target))),
        );
      const result = await remove(world, sourceId);
      if (present) expect(result.success).toBe(false);
      expect(hits).toBe(1);
      jest.restoreAllMocks();
      expect(state(world, sourceId)).toEqual(kept(sourceId, link));
      expect(textAt(dir)).toBe(replaces ? TWO : ONE);
    },
  );

  it('removes the lock entry even if its second read fails after the move', async () => {
    const world = newWorld();
    const dir = installed(world, INSTALLED);
    const lockFile = world.paths.getSkillsLockFilePath();
    let moved = false;
    around('renameSync', nothing, (from) => {
      if (from === dir) moved = true;
    });
    let reads = 0;
    around('readFileSync', (file) => {
      if (moved && file === lockFile && ++reads === 2) fail();
    });
    expect(await remove(world, INSTALLED)).toEqual({
      success: true,
      data: undefined,
    });
    expect(hits).toBe(1);
    expect(reads).toBeGreaterThan(2);
    jest.restoreAllMocks();
    expect(state(world, INSTALLED)).toEqual(GONE);
  });

  it('retries the lock entry of an uninstall whose lock could not be read', async () => {
    const world = newWorld();
    const dir = installed(world, INSTALLED);
    const lockFile = world.paths.getSkillsLockFilePath();
    let moved = false;
    around('renameSync', nothing, (from) => {
      if (from === dir) moved = true;
    });
    around('readFileSync', (file) => {
      if (moved && hits === 0 && file === lockFile) fail();
    });
    expect(await remove(world, INSTALLED)).toMatchObject({ success: false });
    expect(hits).toBe(1);
    jest.restoreAllMocks();
    expect(pendingRecords(world)).toBe(1);
    expect(state(await recover(world), INSTALLED)).toEqual(GONE);
  });

  const seedLedger = (world: World): void =>
    writeFileSync(
      ledgerFile(world),
      JSON.stringify({
        version: 1,
        installs: [
          {
            kind: 'skill',
            remoteId: 'remote-1',
            sourceKind: 'shared',
            contentHash: null,
            localIds: [`${CUSTOM}/helper`],
          },
        ],
        byAccount: {},
      }),
    );
  const ledger = (world: World): unknown =>
    JSON.parse(readFileSync(ledgerFile(world), 'utf8'));

  it.each<[string, (world: World) => void]>([
    [
      'read',
      (world): void =>
        aroundAsync('readFile', (file) => {
          if (file === ledgerFile(world)) fail();
        }),
    ],
    [
      'written',
      (world): void =>
        aroundAsync('open', (file) => {
          if (basename(file).startsWith(`.${basename(ledgerFile(world))}.`))
            fail();
        }),
    ],
    [
      'flushed',
      (world): void =>
        aroundAsync('open', (file) => {
          if (basename(file) === basename(world.root)) fail();
        }),
    ],
  ])(
    'finishes an uninstall later when its update subscription cannot be %s',
    async (_case, arm) => {
      const world = newWorld();
      installed(world, CUSTOM, null);
      seedLedger(world);
      arm(world);
      expect(await remove(world)).toMatchObject({ success: false });
      expect(hits).toBeGreaterThan(0);
      expect(pendingRecords(world)).toBe(1);
      const next = await recover(world);
      expect(state(next)).toEqual(GONE);
      expect(ledger(next)).toMatchObject({ installs: [] });
    },
  );

  it.each(['{"not json', '{"version":99}'])(
    'uninstalls without touching a subscription file it cannot understand: %s',
    async (text) => {
      const world = newWorld();
      installed(world);
      writeFileSync(ledgerFile(world), text);
      expect(await remove(world)).toMatchObject({ success: true });
      expect(readFileSync(ledgerFile(world), 'utf8')).toBe(text);
      expect(state(world)).toEqual(GONE);
    },
  );

  it('uninstalls a symlinked skill without touching its target', async () => {
    const world = newWorld();
    const target = mkdtempSync(join(tmpdir(), 'skill-target-'));
    roots.push(target);
    writeFileSync(join(target, 'SKILL.md'), ONE);
    mkdirSync(dirname(dirOf(world)), { recursive: true });
    symlinkSync(target, dirOf(world));
    expect(await remove(world)).toMatchObject({ success: true });
    expect(textAt(target)).toBe(ONE);
    expect(state(world)).toEqual(GONE);
  });

  it('sets a damaged uninstall record aside unlogged and still uninstalls', async () => {
    const world = newWorld();
    installed(world);
    writeFileSync(recordFile(world), '{"private":"not json');
    expect(await remove(world)).toMatchObject({ success: true });
    expect(existsSync(recordFile(world))).toBe(false);
    expect(readFileSync(`${recordFile(world)}.unreadable`, 'utf8')).toBe(
      '{"private":"not json',
    );
    expect(mockLogged.join('\n')).not.toContain('private');
    expect(listed(world)).toEqual([]);
  });

  it('never lists or reads the working files of an uninstall as a skill', async () => {
    const world = newWorld();
    const dir = installed(world);
    const trash = `.canopy-skill-uninstall-${OPERATION}`;
    for (const parent of [dirname(dir), world.paths.getSkillsRootDir()]) {
      putFolder(join(parent, trash), skillSaying('Boo.', 'ghost'));
      writeFileSync(join(parent, basename(recordFile(world))), '{}');
    }
    expect(listed(world)).toEqual([`${CUSTOM}/helper`]);
    for (const name of [trash, trash.replace('canopy-skill', 'Canopy-Skill')])
      expect(world.skills.readSkillContent(CUSTOM, name)).toEqual({
        success: false,
        error: 'Invalid skill path.',
      });
    await world.mutations.runSkillMutation(() => Promise.resolve());
  });

  it('lists every skill when the skills folder itself cannot be listed', async () => {
    const world = newWorld();
    installed(world, INSTALLED, null);
    const root = world.paths.getSkillsRootDir();
    around('readdirSync', (target) => {
      if (target === root) fail('EACCES');
    });
    expect(listed(world)).toContain(`${INSTALLED}/helper`);
    expect(hits).toBeGreaterThan(0);
    jest.restoreAllMocks();
    await world.mutations.runSkillMutation(() => Promise.resolve());
  });

  it('never links a share begun before an uninstall to a skill installed after it', async () => {
    const world = newWorld();
    const dir = installed(world, INSTALLED, null);
    const since = Date.now();
    let moved = false;
    around('renameSync', nothing, (from) => {
      if (from === dir) moved = true;
    });
    aroundAsync('open', (file) => {
      if (moved && hits === 0 && file === dirname(dir)) fail();
    });
    expect(await remove(world, INSTALLED)).toMatchObject({ success: false });
    jest.restoreAllMocks();
    putFolder(dir, TWO);
    await expect(
      world.skills.writeSkillRemoteMetadata(`${INSTALLED}/helper`, LINK, since),
    ).rejects.toMatchObject({ name: 'SkillLinkNotSavedError' });
    expect(links(world)).toEqual({});
  });

  describe('with an uninstall still pending', () => {
    const receipt: InstallReceipt = {
      family: 'skills',
      remoteId: 'remote-1',
      shareScope: 'private',
      ownerContext: { kind: 'personal' },
      hash: 'h'.repeat(64),
      authorizedAt: AT,
      localResourceIds: [`${CUSTOM}/helper`],
    };
    const receiptsFile = (world: World): string =>
      join(world.root, 'resource-install-receipts.json');
    const installsFile = (world: World): string =>
      join(world.root, 'pipeline-package-installs.json');
    async function interruptedSignedIn(world: World): Promise<void> {
      await world.receipts
        .createResourceInstallReceiptsStore('acct-1', world.root)
        .record(receipt);
      putFolder(
        join(dirname(dirOf(world)), `.canopy-skill-uninstall-${OPERATION}`),
        ONE,
      );
      writeFileSync(
        recordFile(world),
        JSON.stringify({
          version: 1,
          sourceId: CUSTOM,
          skillName: 'helper',
          identity: '1:2:3',
          link: null,
          binding: { accountId: 'acct-1', receipt },
          lock: null,
        }),
      );
    }
    async function installPackage(
      world: World,
      locked: boolean,
    ): Promise<unknown> {
      const manifest: PipelinePackageManifestV1 = {
        version: 1,
        pipelineContentHash: 'a'.repeat(64),
        resources: [],
        bindings: [],
        environmentRequirements: [],
        totalFiles: 0,
        totalBytes: 0,
      };
      const digest = computePipelinePackageDigestSync(manifest);
      return await world.packages?.installSubjectCapabilityPackage({
        owner: { kind: locked ? 'collection' : 'agent', localId: 'subject-1' },
        packageRef: { version: 1, digest },
        download: { digest, manifest },
        fetchBlob: () => Promise.reject(new Error('no blobs')),
        ...(locked
          ? { serializeMaterialization: world.mutations.runSkillMutation }
          : {}),
      });
    }

    it.each([
      ['', false],
      [', leaving a skill another install put at the name', true],
    ])(
      'finishes it signed out, under the account that installed it%s',
      async (_case, reinstalled) => {
        const world = newWorld();
        await interruptedSignedIn(world);
        seedLedger(world);
        if (reinstalled) installed(world, CUSTOM, null);
        const next = await recover(world);
        expect(
          await next.receipts
            .createResourceInstallReceiptsStore('acct-1', next.root)
            .listForAccount(),
        ).toMatchObject([
          { uninstalledLocalResourceIds: [`${CUSTOM}/helper`] },
        ]);
        expect(ledger(next)).toMatchObject({ installs: [] });
        expect(state(next)).toEqual(reinstalled ? kept(CUSTOM, null) : GONE);
      },
    );

    it('refuses every change to skills while it cannot be finished', async () => {
      const world = newWorld(true);
      await interruptedSignedIn(world);
      writeFileSync(receiptsFile(world), 'damaged');
      const next = await recover(world);
      for (const name of ['helper', 'HELPER'])
        expect((await remove(next, CUSTOM, name)).error).toContain(PENDING);
      for (const on of [true, false]) {
        mockSkillContextOn = on;
        await expect(
          next.skills.writeRawSkillForContext({
            skillName: 'helper',
            rawSkill: ONE,
            ...(on ? { sourceRemoteId: 'remote-2' } : {}),
          }),
        ).rejects.toThrow(PENDING);
        await expect(installPackage(next, on)).rejects.toThrow(PENDING);
      }
      expect(existsSync(dirOf(next))).toBe(false);
      expect(existsSync(installsFile(next))).toBe(false);
      expect(existsSync(recordFile(next))).toBe(true);
      expect(readFileSync(receiptsFile(next), 'utf8')).toBe('damaged');
    });

    it('refuses installs, saves and uninstalls while its record cannot be read', async () => {
      const world = newWorld(true);
      const dir = installed(world, CUSTOM, null);
      writeFileSync(recordFile(world), '{}');
      aroundAsync('readFile', (file) => {
        if (isRecord(file)) fail();
      });
      await expect(installPackage(world, true)).rejects.toThrow(PENDING);
      expect((await remove(world)).error).toContain(PENDING);
      const saved = await world.store.saveCustomSkill({
        name: 'renamed',
        originalName: 'helper',
        description: 'Helps.',
        body: 'Two.\n',
      });
      expect(saved.error).toContain(PENDING);
      expect(existsSync(installsFile(world))).toBe(false);
      expect(textAt(dir)).toBe(ONE);
      expect(existsSync(dirOf(world, CUSTOM, 'renamed'))).toBe(false);
    });

    it('is not mistaken for a file that only shares its name prefix', async () => {
      const world = newWorld(true);
      installed(world);
      const stray = rootFile(world, '.canopy-uninstall-backup.json');
      writeFileSync(stray, '{}');
      await expect(installPackage(world, false)).resolves.toMatchObject({
        installedSkills: [],
      });
      expect(existsSync(installsFile(world))).toBe(true);
      expect(readFileSync(stray, 'utf8')).toBe('{}');
    });
  });

  describe('renaming a custom skill', () => {
    const save = (world: World): Promise<unknown> =>
      world.store
        .saveCustomSkill({
          name: 'renamed',
          originalName: 'helper',
          description: 'Helps.',
          body: 'Two.\n',
        })
        .catch(nothing);
    const isSwap = (file: string): boolean =>
      file.includes('.canopy-skill-swap-');
    const outcome = (world: World): object => ({
      helper: textAt(dirOf(world)),
      refs: existsSync(join(dirOf(world), 'refs', 'a.md')),
      renamed:
        textAt(dirOf(world, CUSTOM, 'renamed'))?.includes('Two.') ?? false,
      links: links(world),
      leftovers: leftovers(world),
    });
    const renamed: unknown = expect.any(Boolean);
    const undone = {
      helper: ONE,
      refs: true,
      renamed: false,
      links: { [`${CUSTOM}/helper`]: LINK },
      leftovers: [],
    };
    const finished = {
      helper: null,
      refs: false,
      renamed: true,
      links: { [`${CUSTOM}/renamed`]: LINK },
      leftovers: [],
    };
    const exitAfter =
      (
        method: 'rename' | 'mkdir',
        matches: (from: string, to: string, dir: string) => boolean,
      ) =>
      (world: World, dir: string): void =>
        aroundAsync(method, nothing, (from, to) => {
          if (matches(from, to, dir)) exit(world);
        });
    const exitAfterOldMoves = exitAfter(
      'rename',
      (from, _to, dir) => from === dir,
    );

    it.each<[string, (world: World, dir: string) => void, object]>([
      ['the swap folder is made', exitAfter('mkdir', isSwap), undone],
      [
        'the rename is recorded',
        exitAfter('rename', (_from, to) => to.endsWith('.origin')),
        undone,
      ],
      ['the old copy moves out', exitAfterOldMoves, undone],
      [
        'the new copy moves in',
        exitAfter('rename', (from) => from.includes('.canopy-skill-stage-')),
        { ...undone, renamed },
      ],
      [
        'the link moves',
        (world): void =>
          around('renameSync', nothing, (_from, to) => {
            if (to === linksFile(world)) exit(world);
          }),
        { ...finished, helper: ONE, refs: true },
      ],
      [
        'the save commits',
        exitAfter('mkdir', (path) => path.endsWith('.committed')),
        finished,
      ],
      [
        'the old copy is moved to be deleted',
        exitAfter(
          'rename',
          (from, to) => isSwap(from) && to.includes('.canopy-skill-trash-'),
        ),
        finished,
      ],
    ])(
      'recovers from an exit after %s without losing a copy or its link',
      async (_case, arm, expected) => {
        const world = newWorld();
        arm(world, installed(world));
        await save(world);
        expect(hits).toBe(1);
        expect(outcome(await recover(world))).toEqual(expected);
      },
    );

    it.each(['refs', 'alias.md'])(
      'resumes putting the old copy back after an exit during that recovery, once %s is back',
      async (entry) => {
        const world = newWorld();
        const dir = installed(world);
        symlinkSync('refs/a.md', join(dir, 'alias.md'));
        exitAfterOldMoves(world, dir);
        await save(world);
        const first = await recover(world, (next) =>
          exitAfter(
            'rename',
            (from, to, back) => isSwap(from) && to === join(back, entry),
          )(next, dirOf(next)),
        );
        expect(hits).toBe(2);
        const last = await recover(first);
        expect(outcome(last)).toEqual(undone);
        expect(readlinkSync(join(dirOf(last), 'alias.md'))).toBe('refs/a.md');
      },
    );
  });

  describe('saving a custom skill whose folder holds more than its text', () => {
    const change = (
      world: World,
      extra: Partial<SaveCustomSkillRequest> = {},
    ): Promise<{ success: boolean; error?: string }> =>
      world.store.saveCustomSkill({
        name: 'helper',
        originalName: 'helper',
        description: 'Helps.',
        body: 'Two.\n',
        ...extra,
      });
    const list = (
      world: World,
    ): Promise<{ files: string[]; truncated: boolean }> =>
      listSkillFiles(
        { dataRoot: world.root, platform: process.platform },
        { sourceId: CUSTOM, skillName: 'helper' },
      );
    const shown = async (
      world: World,
    ): Promise<NonNullable<SaveCustomSkillRequest['files']>> =>
      (await list(world)).files
        .filter((path) => path !== 'SKILL.md')
        .slice(0, 100)
        .map((path) => ({ path }));
    const twoIn = (name: string): string =>
      `---\nname: ${name}\ndescription: Helps.\n---\n\nTwo.\n`;
    const treeOf = (dir: string): Record<string, string> =>
      Object.fromEntries(
        readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter(({ name }) => name !== '.DS_Store')
          .map((entry) => {
            const file = join(entry.parentPath, entry.name);
            if (entry.isSymbolicLink())
              return [relative(dir, file), `link to ${readlinkSync(file)}`];
            return [
              relative(dir, file),
              entry.isFile() ? readFileSync(file, 'utf8') : 'folder',
            ];
          }),
      );
    const addFiles = (dir: string, count: number): void => {
      for (let file = 0; file < count; file += 1)
        writeFileSync(join(dir, 'refs', `${file}.md`), `${file}\n`);
    };
    async function expectRefused(
      world: World,
      dir: string,
      extra: Partial<SaveCustomSkillRequest>,
    ): Promise<Record<string, string>> {
      const before = treeOf(dir);
      expect(await change(world, extra)).toMatchObject({ success: false });
      expect(treeOf(dir)).toEqual(before);
      expect(leftovers(world)).toEqual([]);
      return before;
    }

    it.each<[string, (dir: string) => void]>([
      [
        'a hidden file',
        (dir): void => writeFileSync(join(dir, 'refs', '.env'), 'KEY=1\n'),
      ],
      [
        'a hidden folder',
        (dir): void => {
          mkdirSync(join(dir, '.github'));
          writeFileSync(join(dir, '.github', 'check.yml'), 'on: push\n');
        },
      ],
      [
        'a link to a file',
        (dir): void => symlinkSync('refs/a.md', join(dir, 'alias.md')),
      ],
      [
        'a link to a folder',
        (dir): void => symlinkSync('refs', join(dir, 'guides')),
      ],
      ['more files than are listed', (dir): void => addFiles(dir, 501)],
    ])(
      'refuses to change its files when it has %s, and keeps every entry when only its text and name change',
      async (_what, add) => {
        const world = newWorld();
        const dir = installed(world, CUSTOM, null);
        add(dir);
        expect(await list(world)).toMatchObject({ truncated: true });
        expect(
          await world.store.listSkillFiles(CUSTOM, 'helper'),
        ).toMatchObject({ data: { truncated: true } });
        const before = await expectRefused(world, dir, {
          files: await shown(world),
        });
        expect(await change(world, { name: 'renamed' })).toMatchObject({
          success: true,
        });
        expect(existsSync(dir)).toBe(false);
        expect(treeOf(dirOf(world, CUSTOM, 'renamed'))).toEqual({
          ...before,
          'SKILL.md': twoIn('renamed'),
        });
        expect(leftovers(world)).toEqual([]);
      },
      60_000,
    );

    it('refuses to change its files when a hidden file came after they were listed', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM, null);
      const files = await shown(world);
      writeFileSync(join(dir, '.env'), 'KEY=1\n');
      await expectRefused(world, dir, { files });
    });

    it.each(['refs/a.md', 'refs'])(
      'refuses to change its files when its text became a link to %s, and a new text replaces only the link',
      async (target) => {
        const world = newWorld();
        const dir = installed(world, CUSTOM, null);
        const files = await shown(world);
        rmSync(join(dir, 'SKILL.md'));
        symlinkSync(target, join(dir, 'SKILL.md'));
        await expectRefused(world, dir, { files });
        expect(await change(world)).toMatchObject({ success: true });
        expect(treeOf(dir)).toEqual({
          refs: 'folder',
          'refs/a.md': 'A.\n',
          'SKILL.md': twoIn('helper'),
        });
        expect(leftovers(world)).toEqual([]);
      },
    );

    it.each(['skill.md', 'SKILL.md'])(
      'refuses a new text when a folder called %s is in its place',
      async (name) => {
        const world = newWorld();
        const dir = installed(world, CUSTOM, null);
        rmSync(join(dir, 'SKILL.md'));
        mkdirSync(join(dir, name));
        writeFileSync(join(dir, name, 'notes.md'), 'Notes.\n');
        await expectRefused(world, dir, {});
      },
    );

    it('keeps the name of a text called skill.md, and refuses to change the files beside it', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM, null);
      renameSync(join(dir, 'SKILL.md'), join(dir, 'skill.md'));
      expect(await list(world)).toMatchObject({ truncated: true });
      const before = await expectRefused(world, dir, {
        files: [{ path: 'refs/a.md' }],
      });
      expect(await change(world)).toMatchObject({ success: true });
      expect(treeOf(dir)).toEqual({ ...before, 'skill.md': twoIn('helper') });
    });

    it('lists up to 500 files, and takes out the ones a person removes from a full list', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM, null);
      addFiles(dir, 499);
      mkdirSync(join(dir, 'refs', 'empty'));
      const all = await list(world);
      expect(all.truncated).toBe(false);
      expect(all.files).toHaveLength(501);
      const oneMore = join(dir, 'refs', 'empty', 'b.md');
      writeFileSync(oneMore, 'B.\n');
      expect(await list(world)).toMatchObject({ truncated: true });
      rmSync(oneMore);
      expect(
        await change(world, { files: [{ path: 'refs/a.md' }] }),
      ).toMatchObject({ success: true });
      expect(treeOf(dir)).toEqual({
        'SKILL.md': twoIn('helper'),
        refs: 'folder',
        'refs/a.md': 'A.\n',
      });
    }, 60_000);

    it('adds, removes and renames files, and does not count a .DS_Store as one', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM, null);
      const finder = join(dir, '.DS_Store');
      writeFileSync(finder, 'Finder');
      mkdirSync(join(dir, 'old'));
      writeFileSync(join(dir, 'old', 'b.md'), 'B.\n');
      expect(await list(world)).toMatchObject({
        files: ['SKILL.md', 'old/b.md', 'refs/a.md'],
        truncated: false,
      });
      expect(await change(world)).toMatchObject({ success: true });
      expect(existsSync(finder)).toBe(true);
      const files = [
        { path: 'Refs/A.md' },
        { path: 'docs/c.md', content: 'C.\n' },
      ];
      expect(await change(world, { files })).toMatchObject({ success: true });
      expect(treeOf(dir)).toEqual({
        'SKILL.md': twoIn('helper'),
        Refs: 'folder',
        'Refs/A.md': 'A.\n',
        docs: 'folder',
        'docs/c.md': 'C.\n',
      });
      expect(existsSync(finder)).toBe(false);
    });
  });
});

describe('shared collections when the local daemon is unreachable', () => {
  type Payload = {
    kind: string;
    message: string;
    code?: string;
    retry: { kind: string };
  };
  type Outage =
    | 'latched'
    | 'host_unavailable'
    | 'start_failed'
    | 'connection_lost'
    | 'lease';
  type DaemonCall = jest.Mock<Promise<unknown>, unknown[]>;
  const { DAEMON_COLLECTION_SHARED_PLATFORMS: platforms } = jest.requireActual<{
    DAEMON_COLLECTION_SHARED_PLATFORMS: Record<string, boolean>;
  }>('../../lib/daemon-collection-shared-route');
  const { CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
    jest.requireActual<{
      CanopyOperationError: new (payload: Payload) => Error;
      DAEMON_LEASE_REQUIRED_MESSAGE: string;
    }>('@canopy/core-runtime');
  const { CanopyClientError } = jest.requireActual<{
    CanopyClientError: new (payload: Payload) => Error;
  }>('@canopy/core-client');
  const { markUnreachable } = jest.requireActual<{
    markUnreachable: (error: Error, reason: string) => Error;
  }>('../../canopy-runtime/electron-daemon-connection');
  const bridge = jest.requireActual<{
    isRemoteBridgeSender: (sender: { id: number }) => boolean;
  }>('../../remote-control/host/bridge-window');
  const accountStore = jest.requireActual<{
    peekCanopyCloudAccountId: () => string | undefined;
    readCanopyCloudAccountWithStatus: () => Promise<unknown>;
  }>('../../lib/canopy-cloud-account-store');

  const ID = 'remote-c1';
  const LIST = COLLECTIONS_CHANNELS.SHARED_LIST;
  const GET = COLLECTIONS_CHANNELS.SHARED_GET;
  const READS: [string, unknown][] = [
    [LIST, {}],
    [GET, ID],
  ];
  const WRITES: [string, unknown][] = [
    [
      COLLECTIONS_CHANNELS.SHARED_CREATE,
      {
        sourceCollectionId: 'local-c1',
        rawCollection: RAW_COLLECTION,
        shareScope: 'private',
      },
    ],
    [
      COLLECTIONS_CHANNELS.SHARED_UPDATE,
      { collectionId: ID, rawCollection: RAW_COLLECTION },
    ],
    [COLLECTIONS_CHANNELS.SHARED_DELETE, { collectionId: ID }],
    [COLLECTIONS_CHANNELS.SHARED_PUBLIC_PUBLISH, ID],
    [COLLECTIONS_CHANNELS.SHARED_PUBLIC_REVOKE, ID],
  ];

  const clientError = (kind: string, message: string, retry = 'never'): Error =>
    new CanopyClientError({ kind, message, retry: { kind: retry } });
  const leaseLapsed = (): Error =>
    clientError('not_found', DAEMON_LEASE_REQUIRED_MESSAGE);
  const platformDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'platform',
  );
  let daemon: { query: DaemonCall; instruction: DaemonCall };
  let session: AbortController;
  let bridged = false;
  let account: string | undefined;

  function dropDaemon(outage: Outage): void {
    if (outage === 'connection_lost') session.abort();
    for (const call of [daemon.query, daemon.instruction])
      call.mockRejectedValue(
        outage === 'lease' ? leaseLapsed() : new Error('session closed'),
      );
  }
  function world(outage?: Outage, platform = 'darwin'): void {
    Object.defineProperty(process, 'platform', { value: platform });
    session = new AbortController();
    daemon = {
      query: jest.fn<Promise<unknown>, unknown[]>(),
      instruction: jest.fn<Promise<unknown>, unknown[]>(),
    };
    jest.spyOn(paths, 'getDataDir').mockReturnValue('/data');
    connectDaemon({
      client: {
        manifest: { has: (): boolean => true, schemaRevisions: new Map() },
        signal: session.signal,
        ...daemon,
      },
      signal: session.signal,
    });
    jest
      .spyOn(accountStore, 'peekCanopyCloudAccountId')
      .mockImplementation(() => account);
    jest
      .spyOn(bridge, 'isRemoteBridgeSender')
      .mockImplementation(() => bridged);
    if (outage === 'latched')
      jest.spyOn(health, 'isLatched').mockReturnValue(true);
    if (outage === 'host_unavailable')
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockRejectedValue(new Error('no daemon host'));
    if (outage === 'start_failed')
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue(
        standIn<ReturnType<typeof access.getElectronDaemonConnections>>({
          get: () =>
            Promise.reject(
              markUnreachable(new Error('dial refused'), 'start_failed'),
            ),
        }),
      );
    if (outage === 'connection_lost' || outage === 'lease') dropDaemon(outage);
    request.mockResolvedValue(sharedCollection);
  }
  beforeEach(() => {
    bridged = false;
    account = 'acct-1';
  });
  afterEach(() => {
    platforms['win32'] = true;
    if (platformDescriptor)
      Object.defineProperty(process, 'platform', platformDescriptor);
  });

  const settle = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  function expectRetryable(outcome: unknown): void {
    const { error } = z.object({ error: z.unknown() }).parse(outcome);
    expect(error).toBeInstanceOf(CanopyOperationError);
    const { payload } = z
      .object({ payload: z.looseObject({}) })
      .parse(Object.assign({}, error));
    expect(payload).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'same_request' },
    });
    expect(payload.code).toBeUndefined();
  }
  async function expectRefused(channel: string, body: unknown): Promise<void> {
    const outcome = await settle(invoke(channel, body));
    if (
      channel === COLLECTIONS_CHANNELS.SHARED_CREATE ||
      channel === COLLECTIONS_CHANNELS.SHARED_UPDATE
    )
      expect(outcome).toMatchObject({
        value: {
          ok: false,
          failure: {
            kind: 'connection',
            stage: 'access',
            commitState: 'not-committed',
            retryable: true,
          },
        },
      });
    else expectRetryable(outcome);
    expect(requestsSent()).toBe(0);
  }
  async function getThroughIpc(): Promise<
    ReturnType<typeof decodeIpcAppError>
  > {
    const handler = mockIpcHandlers.get(GET);
    if (handler === undefined) throw new Error('no handler');
    jest
      .requireActual<typeof RegisterModule>('../../ipc/register')
      .registerIpcHandler(GET, handler);
    const rejection: unknown = await mockIpcListeners
      .get(GET)?.({ sender: { id: 41 } }, ID)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    if (!(rejection instanceof Error)) throw new Error('expected a rejection');
    return decodeIpcAppError(
      formatIpcLegacyError(GET, `${rejection.name}: ${rejection.message}`),
    );
  }

  it.each<[Outage, string]>([
    ['latched', 'darwin'],
    ['host_unavailable', 'linux'],
    ['start_failed', 'win32'],
    ['connection_lost', 'darwin'],
    ['lease', 'linux'],
  ])(
    'a window is told to try again and nothing is sent around the daemon (%s on %s)',
    async (outage, platform) => {
      world(outage, platform);
      for (const [channel, body] of [
        ...READS,
        ...(outage === 'connection_lost' ? [] : WRITES),
      ])
        await expectRefused(channel, body);
      const decoded = await getThroughIpc();
      expect(decoded?.appError).toMatchObject({
        code: 'external.service_unavailable',
        kind: 'external',
        recovery: 'try_again',
        copy: { title: "The service didn't respond." },
        detail: { message: 'external.service_unavailable' },
      });
      expect(decoded?.legacy).toMatch(/try again/i);
      expect(decoded?.operationFailure).toMatchObject({
        status: 'unavailable',
        retry: { kind: 'same_request' },
      });
      expect(decoded?.operationFailure).not.toHaveProperty('code');
    },
  );

  it.each<Outage>(['connection_lost', 'lease'])(
    'sends no write when the check before it loses the daemon (%s)',
    async (outage) => {
      mockResourceContextOn = true;
      jest
        .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
        .mockResolvedValue({
          status: 'ok',
          entry: { account: { id: 'acct-1' } },
        });
      const receipt = {
        family: 'collections',
        remoteId: ID,
        shareScope: 'private',
        ownerContext: { kind: 'personal' },
        hash: sharedCollection.contentHash,
        authorizedAt: AT,
        localResourceIds: ['local-c1'],
      };
      jest
        .spyOn(
          jest.requireActual<typeof ReceiptsModule>(
            '../../lib/resource-install-receipts',
          ),
          'createResourceInstallReceiptsStore',
        )
        .mockReturnValue(
          standIn<
            ReturnType<typeof ReceiptsModule.createResourceInstallReceiptsStore>
          >({
            findLocal: (family: string, localId: string) =>
              Promise.resolve(
                family === 'collections' && localId === 'local-c1'
                  ? { accountId: 'acct-1', receipt }
                  : undefined,
              ),
          }),
        );
      for (const [channel, body] of WRITES) {
        world();
        dropDaemon(outage);
        await expectRefused(channel, body);
        expect(daemon.query.mock.calls.map(([op]) => op)).toEqual([
          'core.catalog.collection.shared.get',
        ]);
        expect(daemon.instruction).not.toHaveBeenCalled();
      }
    },
  );

  it('a reachable daemon serves a window, and its own failure is not called an outage', async () => {
    world();
    daemon.query.mockResolvedValueOnce(sharedCollection);
    await expect(invoke(GET, ID)).resolves.toMatchObject({ id: ID });
    expect(daemon.query.mock.calls[0]?.slice(0, 2)).toEqual([
      'core.catalog.collection.shared.get',
      { collectionId: ID, _meta: { expectedCloudAccountId: 'acct-1' } },
    ]);
    daemon.query.mockRejectedValueOnce(
      clientError('unavailable', 'Could not read the share.', 'same_request'),
    );
    expect((await getThroughIpc())?.appError).toMatchObject({
      code: 'app.unexpected',
    });
    expect(requestsSent()).toBe(0);
  });

  it('a write the daemon may have sent is never sent again or reported as an outage', async () => {
    world();
    daemon.instruction.mockRejectedValue(
      clientError('internal', 'The write may have landed.'),
    );
    const { error } = z
      .object({ error: z.unknown() })
      .parse(
        await settle(
          invoke(COLLECTIONS_CHANNELS.SHARED_DELETE, { collectionId: ID }),
        ),
      );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CanopyOperationError);
    expect(daemon.instruction).toHaveBeenCalledTimes(1);
    expect(requestsSent()).toBe(0);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'Remote Control',
      (): Promise<unknown> => {
        world('host_unavailable');
        bridged = true;
        return invoke(GET, ID);
      },
    ],
    [
      'App Advisor',
      (): Promise<unknown> => {
        world('latched');
        return getSharedCollectionForCaller(ID);
      },
    ],
    [
      'a platform without the daemon route',
      (): Promise<unknown> => {
        world('latched', 'win32');
        platforms['win32'] = false;
        return invoke(GET, ID);
      },
    ],
    [
      'a signed-out app',
      (): Promise<unknown> => {
        world();
        account = undefined;
        return invoke(GET, ID);
      },
    ],
    [
      'a daemon signed in to another account',
      (): Promise<unknown> => {
        world();
        daemon.query.mockRejectedValue(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.catalog.collection.shared.accountMismatch',
            message: 'Another account.',
            retry: { kind: 'never' },
          }),
        );
        return invoke(GET, ID);
      },
    ],
  ])('%s still reads a share directly', async (_case, read) => {
    await expect(read()).resolves.toMatchObject({ id: ID });
    expect(request).toHaveBeenCalledTimes(1);
  });

  describe('when a window and Remote Control list at once', () => {
    const daemonPage = {
      collections: [{ ...sharedCollection, id: 'remote-d1' }],
      etag: '"d1"',
    };
    const cloudPage = {
      status: 'fresh' as const,
      body: { collections: [sharedCollection] },
      etag: '"e1"',
    };
    let conditional: jest.SpyInstance;
    let epoch = 0;
    beforeEach(() => {
      epoch += 1;
      mockResourceContextOn = true;
      world();
      conditional = jest.spyOn(
        jest.requireMock<typeof CloudClientModule>('../../canopy-cloud/client'),
        'requestCanopyCloudJsonConditional',
      );
      jest
        .spyOn(
          jest.requireMock<{
            assertResourceContextSnapshot: () => Promise<void>;
          }>('../../lib/resource-context'),
          'assertResourceContextSnapshot',
        )
        .mockResolvedValue(undefined);
      jest
        .spyOn(
          jest.requireActual<{ getWorkspaceContextService: () => unknown }>(
            '../../lib/workspace-context-service',
          ),
          'getWorkspaceContextService',
        )
        .mockReturnValue({
          accountEpoch: () => epoch,
          getState: () => ({ context: { kind: 'personal' } }),
          personalOrganizationId: () => null,
        });
    });
    const ticks = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1)
        await new Promise((resolve) => setImmediate(resolve));
    };
    const begin = (asBridge: boolean): Promise<unknown> => {
      bridged = asBridge;
      const outcome = settle(invoke(LIST, {}));
      bridged = false;
      return outcome;
    };
    const list = (asBridge: boolean): Promise<unknown> =>
      Promise.race([begin(asBridge), ticks().then(() => 'pending')]);
    const answered = (id: string): object => ({
      value: { collections: [{ id }] },
    });
    const never = (): Promise<never> => new Promise(() => undefined);

    it('a stuck Remote Control list never holds up or answers a window', async () => {
      daemon.query
        .mockRejectedValueOnce(leaseLapsed())
        .mockRejectedValueOnce(leaseLapsed())
        .mockResolvedValueOnce(daemonPage);
      conditional.mockImplementation(never);
      expect(await list(true)).toBe('pending');
      expectRetryable(await list(false));
      expect(await list(false)).toMatchObject(answered('remote-d1'));
      expect(conditional).toHaveBeenCalledTimes(1);
    });

    it('a stuck window list never holds up or answers Remote Control', async () => {
      daemon.query
        .mockImplementationOnce(never)
        .mockRejectedValueOnce(leaseLapsed());
      conditional.mockResolvedValue(cloudPage);
      expect(await list(false)).toBe('pending');
      expect(await list(true)).toMatchObject(answered(ID));
    });

    it.each([
      ['window', false],
      ['Remote Control', true],
    ])(
      'a %s list the daemon never answers ends at its deadline and the next one works',
      async (_case, asBridge) => {
        const deadline = new AbortController();
        jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
        daemon.query
          .mockImplementationOnce(
            (_op, _params, options) =>
              new Promise((_resolve, reject) =>
                z
                  .object({ signal: z.instanceof(AbortSignal) })
                  .parse(options)
                  .signal.addEventListener('abort', () =>
                    reject(new Error('cancelled')),
                  ),
              ),
          )
          .mockResolvedValueOnce(daemonPage);
        conditional.mockResolvedValue(cloudPage);
        const stuck = begin(asBridge);
        await ticks();
        deadline.abort();
        const outcome = await stuck;
        if (asBridge) expect(outcome).toMatchObject(answered(ID));
        else expectRetryable(outcome);
        expect(await list(asBridge)).toMatchObject(answered('remote-d1'));
      },
    );
  });
});
