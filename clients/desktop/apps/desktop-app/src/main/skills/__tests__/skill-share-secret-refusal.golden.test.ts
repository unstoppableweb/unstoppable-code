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
import { CatalogHostRefusedError } from '@canopy/core-runtime/node/catalog';
import { listSkillFiles } from '@canopy/core-runtime/node/catalog/skill-store-reads';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import type * as InProcessSkillWriteRoute from './in-process-skill-write-route';
import type * as PackageInstallDaemonRoute from '../../__tests__/helpers/package-install-daemon-route';
import { buildSharedCollectionPayload } from '@canopy/desktop-shared/collections/shared-collection-payload';
import type { CollectionConfig } from '@canopy/desktop-shared/types/collections';
import type { SaveCustomSkillRequest } from '@canopy/desktop-shared/types/skills';
import type {
  SharedCollectionCustomSkillPayload,
  SharedCollectionDetail,
} from '@canopy/protocol/collections';
import {
  findPackageFileCredentialRule,
  type InstalledSkillInfo,
  type SharedSkillDetail,
} from '@canopy/protocol/skills';
import type {
  PipelinePackageManifestV1,
  PipelinePackageSummary,
} from '@canopy/protocol/pipelines';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import { requestCanopyCloudJson } from '../../canopy-cloud/client';
import type * as CloudClientModule from '../../canopy-cloud/client';
import type * as DaemonAccessModule from '../../canopy-runtime/electron-daemon-access';
import type * as RegisterModule from '../../ipc/register';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { createDaemonPreferenceLinks } from '../../__tests__/helpers/daemon-preference-links';
import {
  CloudCopyConsentStore,
  type CloudCopyConsent,
} from '../cloud-copy-consents';

jest.setTimeout(20_000);

const mockProtocolCopies = new Map<string, object>();
const protocolRoot = dirname(require.resolve('@canopy/protocol'));
let protocolFiles = 0;
for (const entry of readdirSync(protocolRoot, { recursive: true })) {
  const name = String(entry);
  if (
    !/\.tsx?$/.test(name) ||
    /\.d\.ts$|\.test\.tsx?$|(^|[/\\])__(tests|fixtures)__([/\\]|$)/.test(name)
  )
    continue;
  const file = join(protocolRoot, name);
  protocolFiles += 1;
  jest.doMock(file, () => {
    if (!mockProtocolCopies.has(file))
      mockProtocolCopies.set(file, jest.requireActual<object>(file));
    return mockProtocolCopies.get(file);
  });
}
if (protocolFiles === 0)
  throw new Error(`No @canopy/protocol sources under ${protocolRoot}`);

const mockOtherRequests: string[] = [];
jest.mock('../../canopy-cloud/client', () => {
  const actual = jest.requireActual<
    Record<string, (...args: unknown[]) => unknown>
  >('../../canopy-cloud/client');
  const recorded =
    (name: string) =>
    (...args: unknown[]): unknown => {
      mockOtherRequests.push(name);
      return actual[name]?.(...args);
    };
  return {
    ...actual,
    requestCanopyCloudJson: jest.fn(),
    requestCanopyCloudJsonConditional: recorded(
      'requestCanopyCloudJsonConditional',
    ),
    requestCanopyCloudNoContent: recorded('requestCanopyCloudNoContent'),
    requestCanopyCloudBinary: recorded('requestCanopyCloudBinary'),
    requestCanopyCloudPublicBinary: recorded('requestCanopyCloudPublicBinary'),
    requestCanopyCloudPublicJson: recorded('requestCanopyCloudPublicJson'),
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
const mockStoreReads: string[] = [];
jest.mock('../../collections/collection-store', () => ({
  readCollectionConfig: (id: string): Promise<unknown> => {
    mockStoreReads.push(id);
    return Promise.resolve({
      collection: { id, name: 'Deploy kit', mcpServers: [] },
    });
  },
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
let activeIsolatedSkillWriteRoute: ReturnType<
  typeof InProcessSkillWriteRoute.inProcessSkillWriteRouteModule
> | null = null;
jest.mock('../../lib/daemon-skill-write-route', () => {
  const { inProcessSkillWriteRouteModule } = jest.requireActual<
    typeof InProcessSkillWriteRoute
  >('./in-process-skill-write-route');
  const base = inProcessSkillWriteRouteModule(jest.requireActual);
  return new Proxy(base, {
    get(target, prop, receiver): unknown {
      const current = activeIsolatedSkillWriteRoute ?? target;
      return Reflect.get(current, prop, receiver);
    },
  });
});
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
const mockWarnings: string[] = [];
jest.mock('../../lib/main-process-logging', () => ({
  ...jest.requireActual<object>('../../lib/main-process-logging'),
  logMainProcessWarn: (...args: unknown[]): void => {
    mockWarnings.push(JSON.stringify(args));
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
  registerCollectionHandlers,
  updateSharedCollectionForCaller,
} from '../../collections/collection-handlers';
import {
  createSharedCollection,
  updateSharedCollection,
} from '../../collections/canopy-server-client';
import {
  dispatchAdvisorCollectionSharingAction,
  type AdvisorCollectionSharingHost,
} from '../../app-advisor/advisor-collection-sharing-actions';
import { createSharedSkill, updateSharedSkill } from '../canopy-server-client';
import {
  PackageAnalysisMissingError,
  ShareStageError,
  SkillSecretDetectedError,
} from '../../sharing/share-operation-result';
import {
  publishSkillToCloud,
  type KeepInStepDeps,
  type KeepInStepOutcome,
  type PublishSkillDeps,
} from '../publish-skill-to-cloud';
import type * as PublishSkillModule from '../publish-skill-to-cloud';
import type * as ShareOperationResultModule from '../../sharing/share-operation-result';
import type * as SkillServiceModule from '../skill-service';
import type * as LockFileModule from '../lock-file';
import type * as ResourceLanesModule from '../resource-lanes';
import type * as SkillPathsModule from '../paths';
import type * as SkillMutationsModule from '../skill-mutations';
import type * as ReceiptsModule from '../../lib/resource-install-receipts';
import type * as PackageInstallModule from '../skill-package-install';
import type * as SkillStoreModule from '@canopy/core-runtime/node/catalog/skill-store/skill-service';
import { computePipelinePackageDigestSync } from '@canopy/execution-engine/node/pipelines/package-contract';
import type { InstallReceipt } from '@canopy/execution-engine/lib/resource-context-policy';

const SENTINEL = `gh${'p'}_${'Q'.repeat(30)}`;
const SECRET_SKILL = `---\nname: deploy-helper\ndescription: Deploys.\n---\nUse ${SENTINEL} to deploy.\n`;
const PLACEHOLDER_SKILL =
  '---\nname: deploy-helper\ndescription: Deploys.\n---\nSet api_key: ${{ secrets.API_KEY }}\n';
const MESSAGE =
  'The skill "deploy-helper" looks like it contains a secret (a GitHub token in SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';
const AT = '2026-11-19T00:00:00.000Z';
const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

const detail = (rawSkill: string): SharedSkillDetail => ({
  id: 'remote-1',
  name: 'deploy-helper',
  description: 'Deploys.',
  contentHash: sha256(rawSkill),
  shareScope: 'private',
  owner: { type: 'user', id: 'u1', name: null },
  createdBy: { id: 'u1', name: null, email: null },
  createdAt: AT,
  updatedAt: AT,
  canUpdate: true,
  canDelete: true,
  publicShare: null,
  rawSkill,
});

const request = jest.mocked(requestCanopyCloudJson);
const invoke = (channel: string, body: object): Promise<unknown> => {
  const handler = mockIpcHandlers.get(channel);
  if (handler === undefined) throw new Error(`no handler for ${channel}`);
  return handler({ sender: { id: -1 } }, body);
};

beforeAll(() => {
  registerSkillHandlers();
  registerCollectionHandlers();
});
beforeEach(() => {
  request.mockReset();
  mockWarnings.length = 0;
  mockOtherRequests.length = 0;
  mockStoreReads.length = 0;
  mockResourceContextOn = false;
});
afterEach(() => {
  expect(mockWarnings.join('\n')).not.toContain(SENTINEL);
});
afterEach(() => {
  mockDaemonLinks.release();
});

function behindDaemonWithoutShareOps(): void {
  const daemonSpies: jest.SpyInstance[] = [];
  beforeEach(() => {
    const access = jest.requireMock<typeof DaemonAccessModule>(
      '../../canopy-runtime/electron-daemon-access',
    );
    daemonSpies.push(
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() =>
          Promise.resolve({
            authorityId: 'local',
            canonicalDataRoot: jest
              .requireActual<{ getDataDir: () => string }>('../../lib/paths')
              .getDataDir(),
          }),
        ),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          Promise.resolve({
            client: { manifest: { has: (): boolean => false } },
          }),
      } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
      jest
        .spyOn(
          jest
            .requireActual<{
              getElectronDaemonHealth: () => { isLatched: () => boolean };
            }>('../../canopy-runtime/electron-daemon-health')
            .getElectronDaemonHealth(),
          'isLatched',
        )
        .mockReturnValue(false),
    );
  });
  afterEach(() => {
    for (const spy of daemonSpies.splice(0)) spy.mockRestore();
  });
}

describe('desktop single-skill share refuses secret-looking text before upload (CAN-7226)', () => {
  behindDaemonWithoutShareOps();
  it.each([
    [
      'create',
      SKILLS_CHANNELS.SHARED_CREATE,
      { rawSkill: SECRET_SKILL, shareScope: 'private' },
    ],
    [
      'update',
      SKILLS_CHANNELS.SHARED_UPDATE,
      { skillId: 'remote-1', rawSkill: SECRET_SKILL },
    ],
  ])(
    'the share dialog %s fails as unavailable, naming skill, file and rule, and sends nothing',
    async (_case, channel, body) => {
      const result = await invoke(channel, body);
      expect(result).toMatchObject({
        ok: false,
        failure: { kind: 'unavailable', stage: 'access', message: MESSAGE },
      });
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it('the client every share path calls refuses create and update before any request', async () => {
    for (const call of [
      (): Promise<unknown> =>
        createSharedSkill({ rawSkill: SECRET_SKILL, shareScope: 'private' }),
      (): Promise<unknown> =>
        updateSharedSkill({ skillId: 'remote-1', rawSkill: SECRET_SKILL }),
      (): Promise<unknown> =>
        updateSharedSkill({
          skillId: 'remote-1',
          rawSkill: SECRET_SKILL,
          expectedContentHash: sha256(SECRET_SKILL),
          shareScope: 'team',
          teamId: 'team-1',
        }),
    ]) {
      const error: unknown = await call().then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({
        name: 'SkillSecretDetectedError',
        kind: 'unavailable',
        stage: 'access',
        message: MESSAGE,
      });
      expect(JSON.stringify(error)).not.toContain(SENTINEL);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('names a skill without frontmatter by its first heading', async () => {
    const error: unknown = await createSharedSkill({
      rawSkill: `# Deploy helper\n\nUse ${SENTINEL} to deploy.\n`,
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error instanceof Error && error.message).toContain(
      'The skill "Deploy helper"',
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('never repeats a secret that sits in the skill name', async () => {
    const error: unknown = await createSharedSkill({
      rawSkill: `# Deploy ${SENTINEL}\n\nUse ${SENTINEL} to deploy.\n`,
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error instanceof Error && error.message).toBe(
      "This skill's name looks like it contains a secret (a GitHub token). Rename the skill, then share again.",
    );
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(request).not.toHaveBeenCalled();
  });

  it('still shares skill text that only names a placeholder, with one request', async () => {
    request.mockResolvedValue(detail(PLACEHOLDER_SKILL));
    await expect(
      invoke(SKILLS_CHANNELS.SHARED_CREATE, {
        rawSkill: PLACEHOLDER_SKILL,
        shareScope: 'private',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('never rescans a stored skill: resending its text unchanged still updates', async () => {
    request.mockResolvedValue(detail(SECRET_SKILL));
    await expect(
      updateSharedSkill({
        skillId: 'remote-1',
        rawSkill: SECRET_SKILL,
        expectedContentHash: sha256(SECRET_SKILL),
      }),
    ).resolves.toMatchObject({ id: 'remote-1' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('a takedown that keeps the stored package sends one PUT with preservePackage and no package fields', async () => {
    request.mockResolvedValue(detail(SECRET_SKILL));
    await expect(
      invoke(SKILLS_CHANNELS.SHARED_UPDATE, {
        skillId: 'remote-1',
        rawSkill: SECRET_SKILL,
        expectedContentHash: sha256(SECRET_SKILL),
        shareScope: 'private',
        preservePackage: true,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
    const init = request.mock.calls[0]?.[1];
    const body: unknown =
      typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    expect(body).toMatchObject({
      preservePackage: true,
      shareScope: 'private',
    });
    expect(body).not.toHaveProperty('capabilityPackage');
    expect(body).not.toHaveProperty('committedPackageUploadId');
  });

  it('an update names the package it expects to replace, or none, and omits it when not given', async () => {
    request.mockResolvedValue(detail(PLACEHOLDER_SKILL));
    const bodies: unknown[] = [];
    for (const expectedCurrentPackageDigest of ['pp:v1:old', null, undefined]) {
      request.mockClear();
      await updateSharedSkill({
        skillId: 'remote-1',
        rawSkill: PLACEHOLDER_SKILL,
        ...(expectedCurrentPackageDigest === undefined
          ? {}
          : { expectedCurrentPackageDigest }),
      });
      const init = request.mock.calls[0]?.[1];
      bodies.push(
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      );
    }
    expect(bodies[0]).toMatchObject({
      expectedCurrentPackageDigest: 'pp:v1:old',
    });
    expect(bodies[1]).toMatchObject({ expectedCurrentPackageDigest: null });
    expect(bodies[2]).not.toHaveProperty('expectedCurrentPackageDigest');
  });

  it('never blocks a takedown: stored text made private still updates', async () => {
    request.mockResolvedValue(detail(SECRET_SKILL));
    await expect(
      invoke(SKILLS_CHANNELS.SHARED_UPDATE, {
        skillId: 'remote-1',
        rawSkill: SECRET_SKILL,
        expectedContentHash: sha256(SECRET_SKILL),
        shareScope: 'private',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('publishing a skill to the cloud (core.catalog.entry.publish) refuses a secret-looking SKILL.md before its package uploads (CAN-7226)', () => {
  const ENTRY = 'skill:custom:app/helper';
  function publishFakes(rawSkill: string): {
    deps: PublishSkillDeps;
    commits: unknown[];
    creates: unknown[];
  } {
    const commits: unknown[] = [];
    const creates: unknown[] = [];
    const hash = sha256(rawSkill);
    const skill: InstalledSkillInfo = {
      name: 'helper',
      sourceId: 'custom:app',
      description: '',
      source: 'Custom',
      installedAt: AT,
      updatedAt: AT,
      updateAvailable: false,
    };
    const deps: PublishSkillDeps = {
      loadSkills: () => Promise.resolve([skill]),
      readRawSkill: () => Promise.resolve(rawSkill),
      installedSkillsEnabled: () => Promise.resolve(false),
      readInstalledSkill: () => Promise.reject(new Error('not installed')),
      fingerprintInstalledSkill: () =>
        Promise.reject(new Error('not installed')),
      assertCreateAudienceSupported: () =>
        Promise.reject(new Error('not asked for a custom skill')),
      analysisSubject: () =>
        Promise.resolve({
          sourceId: 'custom:app',
          skillName: 'helper',
          contentHash: hash,
          cloudCopy: true,
          audience: 'private',
          accountId: 'acct-1',
        }),
      analysisFacts: () =>
        Promise.resolve({
          contentHash: hash,
          ready: true,
          files: ['skill|claude|helper/SKILL.md'],
          withheld: [],
        }),
      credentials: () =>
        Promise.resolve({
          accountId: 'acct-1',
          context: { baseUrl: 'https://cloud.example', apiKey: 'k' },
        }),
      commitPackage: (pkg) => {
        commits.push(pkg);
        return Promise.resolve({
          capabilityPackage: { version: 1, digest: 'pp:v1:abc' },
          committedPackageUploadId: 'upload-1',
        });
      },
      createSharedSkill: (createRequest) => {
        creates.push(createRequest);
        return Promise.resolve({ ...detail(rawSkill), id: 'remote-new' });
      },
      updateSharedSkill: () => Promise.reject(new Error('no linked copy')),
      writeLink: () => Promise.resolve(),
      writeConsent: () => Promise.resolve(),
      now: () => AT,
      linkedCopy: () => Promise.resolve(null),
    };
    return { deps, commits, creates };
  }

  const PKG = {
    analysisId: 'analysis-1',
    selectedOptionalResourceIds: [],
    keepInStep: true,
  };

  it('refuses SKILL.md holding a credential variable with no package upload and no request', async () => {
    const token = `npm_${'x'.repeat(8)}`;
    const rawSkill = `---\nname: helper\n---\nRun with NPM_TOKEN=${token} set.\n`;
    expect(
      findPackageFileCredentialRule(new TextEncoder().encode(rawSkill)),
    ).toBeNull();
    const { deps, commits, creates } = publishFakes(rawSkill);
    const error: unknown = await publishSkillToCloud(ENTRY, PKG, deps, {
      expectedAccountId: 'acct-1',
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CatalogHostRefusedError);
    expect(error).toMatchObject({ refusal: 'publish-secret-detected' });
    const cause = error instanceof Error ? error.cause : undefined;
    expect(cause instanceof Error && cause.message).toBe(
      `The skill "helper" looks like it contains a secret (a credential variable in SKILL.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`,
    );
    expect(JSON.stringify(error)).not.toContain(token);
    expect(commits).toEqual([]);
    expect(creates).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('maps a custom skill the package carries that looks like it holds a secret to its own refusal', async () => {
    const { deps, creates } = publishFakes(PLACEHOLDER_SKILL);
    deps.commitPackage = (): Promise<never> =>
      Promise.reject(
        new SkillSecretDetectedError(
          'The skill "deploy-env" looks like it contains a secret (a credential variable in SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
          'prepare',
        ),
      );
    const error: unknown = await publishSkillToCloud(ENTRY, PKG, deps, {
      expectedAccountId: 'acct-1',
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CatalogHostRefusedError);
    expect(error).toMatchObject({ refusal: 'publish-secret-detected' });
    expect(creates).toEqual([]);
  });

  it('sends a blob that vanished mid-upload back to review, never calling the cloud unreachable (CAN-9911)', async () => {
    const { deps, creates } = publishFakes(PLACEHOLDER_SKILL);
    deps.commitPackage = (): Promise<never> =>
      Promise.reject(
        new ShareStageError('upload', new PackageAnalysisMissingError()),
      );
    const error: unknown = await publishSkillToCloud(ENTRY, PKG, deps, {
      expectedAccountId: 'acct-1',
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CatalogHostRefusedError);
    expect(error).toMatchObject({ refusal: 'publish-package-stale' });
    expect(creates).toEqual([]);
  });

  it('names a skill the copy carries that looks like it holds a secret, never calling the files changed', async () => {
    const { deps, commits, creates } = publishFakes(PLACEHOLDER_SKILL);
    const message =
      'The skill "deploy-env" looks like it contains a secret (a credential variable in SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';
    const ready = deps.analysisFacts;
    deps.analysisFacts = async (
      analysisId,
      selected,
    ): ReturnType<typeof ready> => {
      const facts = await ready(analysisId, selected);
      return facts === null
        ? null
        : { ...facts, ready: false, secretRefusal: message };
    };
    const error: unknown = await publishSkillToCloud(ENTRY, PKG, deps, {
      expectedAccountId: 'acct-1',
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ refusal: 'publish-secret-detected' });
    const cause = error instanceof Error ? error.cause : undefined;
    expect(cause instanceof Error && cause.message).toBe(message);
    expect(commits).toEqual([]);
    expect(creates).toEqual([]);
  });

  it('still uploads the package of a SKILL.md that only names a placeholder', async () => {
    const { deps, commits, creates } = publishFakes(PLACEHOLDER_SKILL);
    await expect(
      publishSkillToCloud(ENTRY, PKG, deps, { expectedAccountId: 'acct-1' }),
    ).resolves.toMatchObject({ publicationId: 'remote-new' });
    expect(commits).toEqual([PKG]);
    expect(creates).toHaveLength(1);
  });
});

describe('desktop collection share refuses an inline custom skill holding secret-looking text before any request (CAN-7226)', () => {
  const COLLECTION_MESSAGE = MESSAGE;
  const RENAME_MESSAGE =
    "One of this collection's skills has a name that looks like it contains a secret (a GitHub token). Rename it, then share again.";
  const RAW_COLLECTION = JSON.stringify({
    version: 1,
    name: 'Deploy kit',
    description: '',
    items: [
      { type: 'custom_skill', clientKey: 'k1', skill_name: 'deploy-helper' },
    ],
  });
  const skills = (
    rawSkill: string,
    name = 'deploy-helper',
  ): SharedCollectionCustomSkillPayload[] => [
    { clientKey: 'k1', name, rawSkill },
  ];
  const collectionDetail = (): SharedCollectionDetail => ({
    id: 'remote-c1',
    name: 'Deploy kit',
    description: '',
    contentHash: sha256(RAW_COLLECTION),
    itemCounts: { skills: 0, plugins: 0, customSkills: 1 },
    shareScope: 'private',
    owner: { type: 'user', id: 'u1', name: null },
    createdBy: { id: 'u1', name: null, email: null },
    createdAt: AT,
    updatedAt: AT,
    canUpdate: true,
    canDelete: true,
    publicShare: null,
    rawCollection: RAW_COLLECTION,
    collection: {
      version: 1,
      name: 'Deploy kit',
      description: '',
      items: [],
    },
    customSkills: [],
  });

  const consoleLines: string[] = [];
  const spies: jest.SpyInstance[] = [];
  beforeEach(() => {
    consoleLines.length = 0;
    for (const method of ['log', 'info', 'warn', 'error'] as const)
      spies.push(
        jest.spyOn(console, method).mockImplementation((...args) => {
          consoleLines.push(JSON.stringify(args));
        }),
      );
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    expect(consoleLines.join('\n')).not.toContain(SENTINEL);
  });

  const expectNoRequest = (): void => {
    expect(request).not.toHaveBeenCalled();
    expect(mockOtherRequests).toEqual([]);
    expect(mockStoreReads).toEqual([]);
  };
  behindDaemonWithoutShareOps();
  const caught = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => undefined,
      (error: unknown) => error,
    );

  it.each([
    [
      'create',
      COLLECTIONS_CHANNELS.SHARED_CREATE,
      {
        rawCollection: RAW_COLLECTION,
        customSkills: skills(SECRET_SKILL),
        shareScope: 'private',
      },
    ],
    [
      'update',
      COLLECTIONS_CHANNELS.SHARED_UPDATE,
      {
        collectionId: 'remote-c1',
        rawCollection: RAW_COLLECTION,
        customSkills: skills(SECRET_SKILL),
      },
    ],
  ])(
    'the share dialog %s fails as unavailable, naming skill, file and rule, and sends nothing',
    async (_case, channel, body) => {
      const result = await invoke(channel, body);
      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: 'unavailable',
          stage: 'access',
          message: COLLECTION_MESSAGE,
        },
      });
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
      expectNoRequest();
    },
  );

  it('the client refuses create and update, even an update that would first read the stored share, with zero requests', async () => {
    mockResourceContextOn = true;
    for (const call of [
      (): Promise<unknown> =>
        createSharedCollection({
          sourceCollectionId: 'local-c1',
          rawCollection: RAW_COLLECTION,
          customSkills: skills(PLACEHOLDER_SKILL).concat(skills(SECRET_SKILL)),
          shareScope: 'team',
          teamId: 'team-1',
        }),
      (): Promise<unknown> =>
        updateSharedCollection({
          sourceCollectionId: 'local-c1',
          collectionId: 'remote-c1',
          rawCollection: RAW_COLLECTION,
          customSkills: skills(SECRET_SKILL),
          shareScope: 'organization',
          organizationId: 'org-1',
        }),
    ]) {
      const error = await caught(call());
      expect(error).toBeInstanceOf(SkillSecretDetectedError);
      expect(error).toMatchObject({
        kind: 'unavailable',
        stage: 'access',
        message: COLLECTION_MESSAGE,
      });
      expect(JSON.stringify(error)).not.toContain(SENTINEL);
    }
    expectNoRequest();
  });

  it('never repeats a secret that sits in a custom skill name', async () => {
    for (const call of [
      (): Promise<unknown> =>
        createSharedCollectionForCaller({
          rawCollection: RAW_COLLECTION,
          customSkills: skills(PLACEHOLDER_SKILL, `deploy-${SENTINEL}`),
        }),
      (): Promise<unknown> =>
        updateSharedCollectionForCaller({
          collectionId: 'remote-c1',
          rawCollection: RAW_COLLECTION,
          customSkills: skills(SECRET_SKILL, `deploy-${SENTINEL}`),
        }),
    ]) {
      const result = await call();
      expect(result).toMatchObject({
        ok: false,
        failure: { kind: 'unavailable', message: RENAME_MESSAGE },
      });
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
    }
    expectNoRequest();
  });

  describe('App Advisor, through the real collection handlers', () => {
    const LOCAL: CollectionConfig = {
      id: 'local-c1',
      name: 'Deploy kit',
      description: '',
      skills: [],
      plugins: [],
      mcpServers: [],
      createdAt: AT,
      updatedAt: AT,
    };
    const advisorHost = (rawSkill: string): AdvisorCollectionSharingHost => ({
      selectedOrganizationId: () => undefined,
      memberOrganizationIds: () => Promise.resolve(new Set<string>()),
      loadCollection: () => Promise.resolve(LOCAL),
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
      listShared: () => Promise.reject(new Error('not listed')),
      getShared: () => Promise.resolve(collectionDetail()),
      createShared: createSharedCollectionForCaller,
      updateShared: updateSharedCollectionForCaller,
      deleteShared: () => Promise.reject(new Error('not deleted')),
      resolveImport: () => Promise.reject(new Error('not imported')),
      saveCollection: () => Promise.reject(new Error('not saved')),
      installPackage: () => Promise.reject(new Error('not installed')),
      confirm: () => Promise.reject(new Error('not asked')),
    });

    it.each([
      [
        'collections.share',
        {
          type: 'collections.share',
          id: 'local-c1',
          shareScope: 'team',
          teamId: 'team-1',
        },
      ],
      [
        'collections.update_shared',
        {
          type: 'collections.update_shared',
          id: 'local-c1',
          collectionId: 'remote-c1',
        },
      ],
    ] as const)(
      '%s fails as execution_failed with the refusal and sends nothing',
      async (_case, action) => {
        const response = await dispatchAdvisorCollectionSharingAction(
          action,
          advisorHost(SECRET_SKILL),
        );
        expect(response).toMatchObject({
          ok: false,
          error: { code: 'execution_failed', message: COLLECTION_MESSAGE },
        });
        expect(JSON.stringify(response)).not.toContain(SENTINEL);
        expectNoRequest();
      },
    );

    it('refuses to import a share read without its custom skill texts, before asking or installing anything (CAN-9911 T04)', async () => {
      const detail: Partial<SharedCollectionDetail> = collectionDetail();
      delete detail.customSkills;
      const response = await dispatchAdvisorCollectionSharingAction(
        { type: 'collections.import_shared', collectionId: 'remote-c1' },
        {
          ...advisorHost(PLACEHOLDER_SKILL),
          getShared: () =>
            Promise.resolve({
              ...detail,
              customSkillsOmitted: true,
            } as SharedCollectionDetail),
        },
      );
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'invalid_target' },
      });
      expectNoRequest();
    });

    it('still shares a collection whose skill only names a placeholder, with one request', async () => {
      request.mockResolvedValue(collectionDetail());
      const response = await dispatchAdvisorCollectionSharingAction(
        {
          type: 'collections.share',
          id: 'local-c1',
          shareScope: 'team',
          teamId: 'team-1',
        },
        advisorHost(PLACEHOLDER_SKILL),
      );
      expect(response).toMatchObject({ ok: true });
      expect(request).toHaveBeenCalledTimes(1);
      const init = request.mock.calls[0]?.[1];
      const body: unknown =
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      expect(body).toMatchObject({
        customSkills: skills(PLACEHOLDER_SKILL),
      });
    });
  });

  it.each([
    [
      'create',
      COLLECTIONS_CHANNELS.SHARED_CREATE,
      {
        rawCollection: RAW_COLLECTION,
        customSkills: skills(PLACEHOLDER_SKILL),
        shareScope: 'private',
      },
    ],
    [
      'update',
      COLLECTIONS_CHANNELS.SHARED_UPDATE,
      {
        collectionId: 'remote-c1',
        rawCollection: RAW_COLLECTION,
        customSkills: skills(PLACEHOLDER_SKILL),
      },
    ],
  ])(
    'still sends a %s whose skills only name a placeholder, with one request',
    async (_case, channel, body) => {
      request.mockResolvedValue(collectionDetail());
      await expect(invoke(channel, body)).resolves.toMatchObject({
        ok: true,
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(mockOtherRequests).toEqual([]);
    },
  );

  it('still sends an update that links its custom skills and carries no inline text', async () => {
    request.mockResolvedValue(collectionDetail());
    await expect(
      updateSharedCollection({
        collectionId: 'remote-c1',
        rawCollection: RAW_COLLECTION,
        shareScope: 'private',
      }),
    ).resolves.toMatchObject({ id: 'remote-c1' });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('Skill crash recovery (CAN-7733)', () => {
  type PublishModule = typeof PublishSkillModule;
  type ClientModule = typeof CloudClientModule;
  type Step =
    | 'afterCreate'
    | 'afterUpdate'
    | 'link'
    | 'consent'
    | 'updateFails'
    | 'commitFails'
    | 'blobVanished'
    | 'packageRace'
    | 'commit';
  interface World {
    sourceId: string;
    raw: string;
    fingerprint: string;
    copy: SharedSkillDetail | null;
    createdIds: string[];
    updates: number;
    link: ShareRemoteMetadata | undefined;
    consents: CloudCopyConsentStore;
    commits: string[][];
    resources: PipelinePackageManifestV1['resources'];
    sent: (string | null | undefined)[];
    exitAt?: Step;
    fired: Step[];
  }

  const CUSTOM = 'custom:app';
  const INSTALLED = 'github:acme:skills';
  const V1 = '---\nname: helper\n---\nOne.\n';
  const V2 = '---\nname: helper\n---\nTwo.\n';
  const V3 = '---\nname: helper\n---\nThree.\n';
  const SKILL_FILE = 'skill|claude|helper/SKILL.md';
  const R_FILE = 'res-r|claude|helper/r.md';
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  let CloudError: ClientModule['CanopyCloudClientError'];
  type ShareResultModule = typeof ShareOperationResultModule;
  let shareResult: ShareResultModule | undefined;
  const restarted = (): PublishModule => {
    let loaded: PublishModule | undefined;
    jest.isolateModules(() => {
      loaded = jest.requireActual<PublishModule>('../publish-skill-to-cloud');
      CloudError = jest.requireMock<ClientModule>(
        '../../canopy-cloud/client',
      ).CanopyCloudClientError;
      shareResult = jest.requireActual<ShareResultModule>(
        '../../sharing/share-operation-result',
      );
    });
    if (loaded === undefined) throw new Error('publish module not loaded');
    return loaded;
  };

  class Exit extends Error {}
  function exitIf(world: World, step: Step): void {
    if (world.exitAt !== step) return;
    world.fired.push(step);
    world.exitAt = undefined;
    throw new Exit(step);
  }

  const digestFor = (selected: readonly string[]): string =>
    `pp:v1:${selected.length > 0 ? selected.join(',') : 'none'}`;
  type Resource = PipelinePackageManifestV1['resources'][number];
  const resourceOf = (id: string, provider: 'claude' | 'codex'): Resource => ({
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
  const listedAs = (
    id: string,
  ): PipelinePackageSummary['resources'][number] => ({
    id,
    displayName: id,
    kind: 'standalone_skill',
    sourceLabel: 'Custom',
    fileCount: 1,
    totalBytes: 1,
    affectedSteps: [],
  });
  const packageOf = (digest: string): PipelinePackageSummary => ({
    digest,
    version: 1,
    resources: digest.endsWith(':none')
      ? []
      : digest.slice('pp:v1:'.length).split(',').map(listedAs),
    environmentRequirements: [],
    totalFiles: 0,
    totalBytes: 0,
  });
  const copyOf = (
    raw: string,
    id: string,
    digest: string,
    over: Partial<SharedSkillDetail> = {},
  ): SharedSkillDetail => ({
    ...detail(raw),
    id,
    name: 'helper',
    package: packageOf(digest),
    ...over,
  });
  const localOf = (world: World): string => `${world.sourceId}/helper`;
  const consentOf = (world: World): CloudCopyConsent | null =>
    world.consents.get(localOf(world));

  function freshWorld(sourceId: string, raw: string, exitAt?: Step): World {
    const root = mkdtempSync(join(tmpdir(), 'can-7733-'));
    roots.push(root);
    return {
      sourceId,
      raw,
      fingerprint: 'folder-1',
      copy: null,
      createdIds: [],
      updates: 0,
      link: undefined,
      consents: CloudCopyConsentStore.inSkillsRoot(root),
      commits: [],
      resources: [resourceOf('res-r', 'claude')],
      sent: [],
      fired: [],
      ...(exitAt === undefined ? {} : { exitAt }),
    };
  }

  function linkedWorld(
    raw: string,
    selected: string[] = [],
    sourceId = CUSTOM,
  ): World {
    const linked = freshWorld(sourceId, raw);
    linked.copy = copyOf(raw, 'remote-1', digestFor(selected));
    linked.createdIds.push('remote-1');
    linked.link = {
      accountId: 'acct-1',
      remoteId: 'remote-1',
      contentHash: linked.copy.contentHash,
      shareScope: linked.copy.shareScope,
      sharedAt: linked.copy.updatedAt,
    };
    linked.consents.set(localOf(linked), {
      accountId: 'acct-1',
      remoteId: 'remote-1',
      keepInStep: sourceId === CUSTOM,
      consentedAt: AT,
      selectedOptionalResourceIds: selected,
      files: [SKILL_FILE, ...(selected.length > 0 ? [R_FILE] : [])],
      withheld: [],
      audience: 'private',
      ...(sourceId === CUSTOM ? {} : { sourceFingerprint: 'folder-0' }),
    });
    return linked;
  }

  function depsFor(world: World): PublishSkillDeps & KeepInStepDeps {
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
      fingerprintInstalledSkill: () => Promise.resolve(world.fingerprint),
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
          ready: true,
          files: [SKILL_FILE, ...(selected.length > 0 ? [R_FILE] : [])],
          withheld: [],
        }),
      analyzeSkill: () => Promise.resolve('analysis-keep'),
      analysisResources: () => Promise.resolve(world.resources),
      readConsent: (localId) => Promise.resolve(world.consents.get(localId)),
      credentials: () =>
        Promise.resolve({
          accountId: 'acct-1',
          context: { baseUrl: 'https://cloud.example.test', apiKey: 'k' },
        }),
      commitPackage: (pkg) => {
        if (world.exitAt === 'commit') {
          world.fired.push('commit');
          world.exitAt = undefined;
          return Promise.reject(new Exit('commit'));
        }
        if (world.exitAt === 'blobVanished') {
          world.fired.push('blobVanished');
          world.exitAt = undefined;
          if (shareResult === undefined)
            return Promise.reject(new Error('share module not loaded'));
          return Promise.reject(
            new shareResult.ShareStageError(
              'upload',
              new shareResult.PackageAnalysisMissingError(),
            ),
          );
        }
        if (world.exitAt === 'commitFails') {
          world.fired.push('commitFails');
          world.exitAt = undefined;
          return Promise.reject(new CloudError('network-error', 'offline'));
        }
        world.commits.push([...pkg.selectedOptionalResourceIds]);
        return Promise.resolve({
          capabilityPackage: {
            version: 1,
            digest: digestFor(pkg.selectedOptionalResourceIds),
          },
          committedPackageUploadId: 'upload-1',
        });
      },
      linkedCopy: (skillId) => {
        const read = world.copy?.id === skillId ? world.copy : null;
        if (read !== null && world.exitAt === 'packageRace') {
          world.fired.push('packageRace');
          world.exitAt = undefined;
          world.copy = { ...read, package: packageOf(digestFor(['res-r'])) };
        }
        return Promise.resolve(read);
      },
      createSharedSkill: (createRequest) => {
        if (world.copy?.contentHash !== sha256(createRequest.rawSkill)) {
          const id = `remote-${world.createdIds.length + 1}`;
          world.createdIds.push(id);
          world.copy = copyOf(
            createRequest.rawSkill,
            id,
            createRequest.capabilityPackage.digest,
          );
        }
        const created = world.copy;
        exitIf(world, 'afterCreate');
        return Promise.resolve(created);
      },
      updateSharedSkill: (updateRequest) => {
        if (world.exitAt === 'updateFails') {
          world.fired.push('updateFails');
          world.exitAt = undefined;
          return Promise.reject(new CloudError('network-error', 'offline'));
        }
        if (world.copy?.id !== updateRequest.skillId)
          return Promise.reject(new CloudError('http-error', 'gone', 404));
        world.sent.push(updateRequest.expectedCurrentPackageDigest);
        if (
          world.copy.contentHash !== updateRequest.expectedContentHash ||
          (updateRequest.expectedCurrentPackageDigest !== undefined &&
            updateRequest.expectedCurrentPackageDigest !==
              (world.copy.package?.digest ?? null))
        )
          return Promise.reject(new CloudError('http-error', 'moved', 409));
        world.updates += 1;
        world.copy = copyOf(
          updateRequest.rawSkill,
          updateRequest.skillId,
          updateRequest.capabilityPackage.digest,
        );
        const updated = world.copy;
        exitIf(world, 'afterUpdate');
        return Promise.resolve(updated);
      },
      writeLink: async (_localId, remote) => {
        await Promise.resolve();
        exitIf(world, 'link');
        world.link = remote;
      },
      writeConsent: async (localId, consent) => {
        await Promise.resolve();
        exitIf(world, 'consent');
        world.consents.set(localId, consent);
      },
      now: () => AT,
    };
  }

  const publish = (
    mod: PublishModule,
    world: World,
    selected: string[] = [],
  ): Promise<unknown> =>
    mod
      .publishSkillToCloud(
        `skill:${localOf(world)}`,
        {
          analysisId: 'analysis-1',
          selectedOptionalResourceIds: selected,
          keepInStep: true,
        },
        depsFor(world),
        { expectedAccountId: 'acct-1' },
      )
      .catch((error: unknown) => error);

  const keepInStep = (
    mod: PublishModule,
    world: World,
  ): Promise<KeepInStepOutcome> =>
    mod.keepCloudSkillsInStep(['remote-1'], {}, depsFor(world));

  it('an exit after a new copy is created, before its link: the next publish links that one copy', async () => {
    const created = freshWorld(CUSTOM, V1, 'afterCreate');
    expect(await publish(restarted(), created)).toBeInstanceOf(Error);
    expect(created.fired).toEqual(['afterCreate']);
    expect(created.link).toBeUndefined();
    expect(await publish(restarted(), created)).toMatchObject({
      publicationId: 'remote-1',
    });
    expect(created.createdIds).toEqual(['remote-1']);
    expect(created.link).toMatchObject({
      remoteId: 'remote-1',
      contentHash: sha256(V1),
    });
    expect(consentOf(created)).toMatchObject({ remoteId: 'remote-1' });
  });

  it('an exit after an update, before its link: the next publish ends linked at the new version', async () => {
    const linked = linkedWorld(V1);
    linked.raw = V2;
    linked.exitAt = 'afterUpdate';
    expect(await publish(restarted(), linked)).toBeInstanceOf(Error);
    expect(linked.fired).toEqual(['afterUpdate']);
    expect(linked.link?.contentHash).toBe(sha256(V1));
    expect(linked.copy?.contentHash).toBe(sha256(V2));
    expect(await publish(restarted(), linked)).toMatchObject({
      publicationId: 'remote-1',
      revision: sha256(V2),
    });
    expect(linked.link?.contentHash).toBe(sha256(V2));
  });

  it('a copy the cloud holds at other text is still refused as moved', async () => {
    const linked = linkedWorld(V1);
    linked.copy = copyOf(V3, 'remote-1', digestFor([]));
    linked.raw = V2;
    expect(await publish(restarted(), linked)).toMatchObject({
      refusal: 'publish-revision-moved',
    });
    expect(linked.link?.contentHash).toBe(sha256(V1));
  });

  it('a copy at this text with another package is refused as moved and keeps its package', async () => {
    const linked = linkedWorld(V1);
    linked.copy = copyOf(V2, 'remote-1', digestFor(['res-r']));
    linked.raw = V2;
    expect(await publish(restarted(), linked)).toMatchObject({
      refusal: 'publish-revision-moved',
    });
    expect(linked.updates).toBe(0);
    expect(linked.copy.package?.digest).toBe(digestFor(['res-r']));
  });

  it.each(['publish', 'send'] as const)(
    'a package another publish attaches between the read and the update is kept: the %s is refused',
    async (path) => {
      const linked = linkedWorld(V1);
      linked.copy = copyOf(V2, 'remote-1', digestFor([]));
      linked.raw = V2;
      linked.exitAt = 'packageRace';
      const mod = restarted();
      if (path === 'publish')
        expect(await publish(mod, linked)).toMatchObject({
          refusal: 'publish-revision-moved',
        });
      else
        expect((await keepInStep(mod, linked)).usedLastCopy).toEqual([
          { name: 'helper', reason: 'changed_elsewhere' },
        ]);
      expect(linked.fired).toEqual(['packageRace']);
      expect(linked.sent).toEqual([digestFor([])]);
      expect(linked.updates).toBe(0);
      expect(linked.copy?.package?.digest).toBe(digestFor(['res-r']));
    },
  );

  it('a blob that vanishes mid-upload sends a cloud chat send back to consent (CAN-9911)', async () => {
    const linked = linkedWorld(V1);
    linked.raw = V2;
    linked.exitAt = 'blobVanished';
    expect((await keepInStep(restarted(), linked)).usedLastCopy).toEqual([
      { name: 'helper', reason: 'needs_consent' },
    ]);
    expect(linked.fired).toEqual(['blobVanished']);
    expect(linked.updates).toBe(0);
  });

  it('a copy at this text but shared more widely since is refused and left as it is', async () => {
    const linked = linkedWorld(V1);
    linked.copy = copyOf(V2, 'remote-1', digestFor([]), {
      shareScope: 'team',
    });
    linked.raw = V2;
    expect(await publish(restarted(), linked)).toMatchObject({
      refusal: 'publish-package-stale',
    });
    expect(linked.updates).toBe(0);
    expect(linked.link?.contentHash).toBe(sha256(V1));
  });

  it("an exit that loses a cloud chat send's queued link write: the next send republishes and links it", async () => {
    const linked = linkedWorld(V1);
    linked.raw = V2;
    linked.exitAt = 'link';
    expect((await keepInStep(restarted(), linked)).republished).toEqual([
      'helper',
    ]);
    expect(linked.fired).toEqual(['link']);
    expect(linked.link?.contentHash).toBe(sha256(V1));
    const mod = restarted();
    const next = await keepInStep(mod, linked);
    expect(next.usedLastCopy).toEqual([]);
    expect(next.republished).toEqual(['helper']);
    await mod.keepCloudSkillsInStep([], {}, depsFor(linked));
    await new Promise((resolve) => setImmediate(resolve));
    expect(linked.link?.contentHash).toBe(sha256(V2));
  });

  it('a send whose consent predates a narrower publish of the same text keeps that narrower package', async () => {
    const linked = linkedWorld(V1, ['res-r']);
    linked.copy = copyOf(V2, 'remote-1', digestFor([]));
    linked.raw = V2;
    await keepInStep(restarted(), linked);
    expect(linked.commits.flat()).not.toContain('res-r');
    expect(linked.copy.package?.digest).toBe(digestFor([]));
  });

  it('a send after a narrower publish from elsewhere never reattaches the file it removed', async () => {
    const linked = linkedWorld(V1, ['res-r']);
    linked.copy = copyOf(V1, 'remote-1', digestFor([]));
    linked.raw = V2;
    expect((await keepInStep(restarted(), linked)).republished).toEqual([
      'helper',
    ]);
    expect(linked.commits).toEqual([[]]);
    expect(linked.copy?.package?.digest).toBe(digestFor([]));
  });

  it('a send after a publish the race refused leaves the winning package', async () => {
    const linked = linkedWorld(V1);
    linked.exitAt = 'packageRace';
    expect(await publish(restarted(), linked, [])).toMatchObject({
      refusal: 'publish-revision-moved',
    });
    expect(linked.fired).toEqual(['packageRace']);
    linked.commits.length = 0;
    await keepInStep(restarted(), linked);
    expect(linked.commits).toEqual([]);
    expect(linked.copy?.package?.digest).toBe(digestFor(['res-r']));
  });

  it('a send uploads both copies of a twin pair the cloud lists once, by its lead', async () => {
    const both = digestFor(['res-r', 'res-r-codex']);
    const linked = linkedWorld(V1, ['res-r', 'res-r-codex']);
    linked.resources = [
      resourceOf('res-r', 'claude'),
      resourceOf('res-r-codex', 'codex'),
    ];
    linked.copy = copyOf(V1, 'remote-1', both, {
      package: { ...packageOf(both), resources: [listedAs('res-r')] },
    });
    linked.raw = V2;
    expect((await keepInStep(restarted(), linked)).republished).toEqual([
      'helper',
    ]);
    expect(linked.commits).toEqual([['res-r', 'res-r-codex']]);
  });

  it('a send drops a consented resource the cloud package carries no copy of', async () => {
    const linked = linkedWorld(V1, ['res-r-codex', 'res-s']);
    linked.resources = [
      resourceOf('res-r', 'claude'),
      resourceOf('res-r-codex', 'codex'),
      resourceOf('res-s', 'claude'),
    ];
    linked.copy = copyOf(V1, 'remote-1', digestFor(['res-s']));
    linked.raw = V2;
    await keepInStep(restarted(), linked);
    expect(linked.commits).toEqual([['res-s']]);
  });

  it('an exit after a new copy is linked, before its consent: no send keeps it in step', async () => {
    const created = freshWorld(CUSTOM, V1, 'consent');
    expect(await publish(restarted(), created)).toBeInstanceOf(Exit);
    expect(created.fired).toEqual(['consent']);
    expect(created.link?.remoteId).toBe('remote-1');
    created.raw = V2;
    created.commits.length = 0;
    expect((await keepInStep(restarted(), created)).republished).toEqual([]);
    expect(created.commits).toEqual([]);
  });

  it.each(['afterUpdate', 'link', 'consent'] as const)(
    'a publish that drops an optional file and exits at %s never uploads it again from a send',
    async (step) => {
      const linked = linkedWorld(V1, ['res-r']);
      linked.raw = V2;
      linked.exitAt = step;
      expect(await publish(restarted(), linked, [])).toBeInstanceOf(Error);
      expect(linked.fired).toEqual([step]);
      linked.raw = V3;
      linked.commits.length = 0;
      await keepInStep(restarted(), linked);
      expect(linked.commits.flat()).not.toContain('res-r');
    },
  );

  it.each(['commitFails', 'updateFails'] as const)(
    'a publish that drops an optional file and %s leaves the consent and the cloud copy as they were',
    async (step) => {
      const linked = linkedWorld(V1, ['res-r']);
      linked.raw = V2;
      linked.exitAt = step;
      expect(await publish(restarted(), linked, [])).toMatchObject({
        refusal: 'publish-remote-unavailable',
      });
      expect(linked.fired).toEqual([step]);
      expect(linked.updates).toBe(0);
      expect(consentOf(linked)?.selectedOptionalResourceIds).toEqual(['res-r']);
      expect(linked.copy?.package?.digest).toBe(digestFor(['res-r']));
    },
  );

  it.each(['commitFails', 'updateFails', 'packageRace'] as const)(
    'a publish that widens the selection and is refused (%s) leaves the consent untouched and the next send narrow',
    async (step) => {
      const linked = linkedWorld(V1);
      linked.raw = V2;
      linked.exitAt = step;
      expect(await publish(restarted(), linked, ['res-r'])).toBeInstanceOf(
        Error,
      );
      expect(linked.fired).toEqual([step]);
      expect(consentOf(linked)?.selectedOptionalResourceIds).toEqual([]);
      linked.commits.length = 0;
      await keepInStep(restarted(), linked);
      expect(linked.commits.flat()).not.toContain('res-r');
    },
  );

  it.each(['commit', 'updateFails'] as const)(
    'a narrowing-only publish interrupted at %s leaves the consent and the cloud copy as they were',
    async (step) => {
      const linked = linkedWorld(V1, ['res-r']);
      linked.exitAt = step;
      expect(await publish(restarted(), linked, [])).toBeInstanceOf(Error);
      expect(linked.fired).toEqual([step]);
      expect(consentOf(linked)?.selectedOptionalResourceIds).toEqual(['res-r']);
      expect(linked.copy?.package?.digest).toBe(digestFor(['res-r']));
      expect(linked.link?.contentHash).toBe(sha256(V1));
    },
  );

  it('known limit: a widening whose consent write an exit loses leaves later sends on the earlier selection', async () => {
    const linked = linkedWorld(V1);
    linked.raw = V2;
    linked.exitAt = 'consent';
    expect(await publish(restarted(), linked, ['res-r'])).toBeInstanceOf(Exit);
    expect(linked.fired).toEqual(['consent']);
    expect(linked.copy?.package?.digest).toBe(digestFor(['res-r']));
    expect(consentOf(linked)?.selectedOptionalResourceIds).toEqual([]);
    linked.raw = V3;
    linked.commits.length = 0;
    await keepInStep(restarted(), linked);
    expect(linked.commits).toEqual([[]]);
  });

  it('an installed skill whose update fails keeps the folder fingerprint of its last upload', async () => {
    const linked = linkedWorld(V1, [], INSTALLED);
    linked.fingerprint = 'folder-1';
    linked.exitAt = 'updateFails';
    expect(await publish(restarted(), linked)).toMatchObject({
      refusal: 'publish-remote-unavailable',
    });
    expect(linked.fired).toEqual(['updateFails']);
    expect(consentOf(linked)?.sourceFingerprint).toBe('folder-0');
  });
});

describe('Skill uninstall and save recovery (CAN-7733)', () => {
  interface Started {
    skills: typeof SkillServiceModule;
    lock: typeof LockFileModule;
    paths: typeof SkillPathsModule;
    mutations: typeof SkillMutationsModule;
    receipts: typeof ReceiptsModule;
    packages: typeof PackageInstallModule;
    store: typeof SkillStoreModule;
  }
  interface World {
    root: string;
    started: Started;
    frozen?: string;
    fired: string[];
    full: boolean;
  }

  class Exit extends Error {}
  const CUSTOM = 'custom:app';
  const INSTALLED = 'github:acme:skills';
  const LINK: ShareRemoteMetadata = {
    remoteId: 'remote-1',
    contentHash: 'a'.repeat(64),
    shareScope: 'private',
    sharedAt: '2026-12-01T00:00:00.000Z',
  };
  const ONE = (name: string): string =>
    `---\nname: ${name}\ndescription: Helps.\n---\nOne.\n`;
  const savedDataDir = process.env.CANOPY_DATA_DIR;
  const roots: string[] = [];
  afterEach(() => {
    activeIsolatedSkillWriteRoute = null;
    jest.restoreAllMocks();
  });
  afterAll(() => {
    process.env.CANOPY_DATA_DIR = savedDataDir;
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  const notLoaded = (name: string): never =>
    new Proxy(
      {},
      {
        get: () => {
          throw new Error(`${name} is loaded only by newWorld(true)`);
        },
      },
    ) as never;

  const start = (root: string, full: boolean): Started => {
    process.env.CANOPY_DATA_DIR = root;
    let started: Started | undefined;
    jest.isolateModules(() => {
      const isolatedRoute = jest
        .requireActual<typeof InProcessSkillWriteRoute>(
          './in-process-skill-write-route',
        )
        .inProcessSkillWriteRouteModule(jest.requireActual);
      activeIsolatedSkillWriteRoute = isolatedRoute;
      started = {
        skills: jest.requireActual<Started['skills']>('../skill-service'),
        lock: jest.requireActual<Started['lock']>(
          '@canopy/core-runtime/node/catalog/skill-store/lock-file',
        ),
        paths: jest.requireActual<Started['paths']>('../paths'),
        mutations:
          jest.requireActual<Started['mutations']>('../skill-mutations'),
        receipts: jest.requireActual<Started['receipts']>(
          '../../lib/resource-install-receipts',
        ),
        packages: full
          ? jest.requireActual<Started['packages']>('../skill-package-install')
          : notLoaded('packages'),
        store: jest.requireActual<Started['store']>(
          '@canopy/core-runtime/node/catalog/skill-store/skill-service',
        ),
      };
    });
    if (started === undefined) throw new Error('skill service not loaded');
    return started;
  };

  function newWorld(full = false): World {
    const root = mkdtempSync(join(tmpdir(), 'can-7733-u-'));
    roots.push(root);
    return { root, started: start(root, full), fired: [], full };
  }

  function atExit(world: World): World {
    jest.restoreAllMocks();
    if (world.frozen === undefined) throw new Error('no exit fired');
    return {
      root: world.frozen,
      started: start(world.frozen, world.full),
      fired: [],
      full: world.full,
    };
  }

  async function restart(
    world: World,
    arm?: (next: World) => void,
  ): Promise<World> {
    jest.restoreAllMocks();
    const root = world.frozen ?? world.root;
    const next: World = {
      root,
      started: start(root, world.full),
      fired: [],
      full: world.full,
    };
    arm?.(next);
    next.started.skills.loadSkills();
    await next.started.mutations.runSkillMutation(() => Promise.resolve());
    return next;
  }

  const dirOf = (world: World, sourceId: string, name: string): string =>
    world.started.paths.getSkillDir(sourceId, name);
  const sourceDirOf = (world: World, sourceId: string): string =>
    world.started.paths.getSourceDir(sourceId);
  const linksFile = (world: World): string =>
    join(world.started.paths.getSkillsRootDir(), '.share-links.json');

  function installed(
    world: World,
    sourceId: string,
    name = 'helper',
    link: ShareRemoteMetadata | null = LINK,
  ): string {
    const dir = dirOf(world, sourceId, name);
    mkdirSync(join(dir, 'refs'), { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), ONE(name));
    writeFileSync(join(dir, 'refs', 'a.md'), 'A.\n');
    if (sourceId !== CUSTOM)
      world.started.lock.addLockEntry(sourceId, name, {
        sourceId,
        source: 'acme/skills',
        sourceType: 'github',
        sourceUrl: 'https://github.com/acme/skills',
        skillPath: `skills/${name}`,
        skillFolderHash: 'tree-1',
        installedAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
    if (link)
      writeFileSync(
        linksFile(world),
        JSON.stringify({ [`${sourceId}/${name}`]: link }),
      );
    return dir;
  }

  function exit(world: World, step: string): never {
    world.fired.push(step);
    world.frozen = `${world.root}-exit-${roots.length}`;
    roots.push(world.frozen);
    renameSync(world.root, world.frozen);
    throw new Exit(step);
  }

  function exitBefore(
    world: World,
    method: 'renameSync' | 'rmSync',
    matches: (target: string) => boolean,
    step: string,
    before?: (target: string) => void,
  ): void {
    const original = realFs[method];
    jest
      .spyOn(realFs, method)
      .mockImplementation((...args: unknown[]): void => {
        const target = String(args[0]);
        if (world.frozen === undefined && matches(target)) {
          before?.(target);
          exit(world, step);
        }
        Reflect.apply(original, realFs, args);
      });
  }

  function exitAfter(
    world: World,
    method: 'rename' | 'mkdir' | 'rm',
    matches: (from: string, to: string) => boolean,
    step: string,
  ): void {
    const original = realFsp[method];
    jest.spyOn(realFsp, method).mockImplementation((async (
      ...args: unknown[]
    ): Promise<unknown> => {
      const result: unknown = await Reflect.apply(original, realFsp, args);
      if (
        world.frozen === undefined &&
        matches(String(args[0]), String(args[1]))
      )
        exit(world, step);
      return result;
    }) as never);
  }

  const remove = (
    world: World,
    sourceId: string,
    name = 'helper',
  ): Promise<{ success: boolean; error?: string }> =>
    world.started.skills.removeSkillForContext(sourceId, name);

  const listed = (world: World): string[] => {
    const result = world.started.skills.loadSkills();
    if (!result.success || !result.data)
      throw new Error(result.error ?? 'loadSkills: no data');
    return result.data.map((skill) => `${skill.sourceId}/${skill.name}`);
  };
  const linkOf = (world: World, localId: string): unknown =>
    existsSync(linksFile(world))
      ? (
          JSON.parse(readFileSync(linksFile(world), 'utf8')) as Record<
            string,
            unknown
          >
        )[localId]
      : undefined;
  const lockHas = (world: World, sourceId: string, name: string): boolean =>
    `${sourceId}/${name}` in world.started.lock.readLockFile().skills;
  const leftovers = (world: World): string[] =>
    readdirSync(world.started.paths.getSkillsRootDir(), { recursive: true })
      .map(String)
      .filter((name) => /(^|\/)\.canopy-|\.claimed$/.test(name));
  const seedLedger = (world: World): string => {
    const ledger = join(world.root, 'shared-item-update-subscriptions.json');
    writeFileSync(
      ledger,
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
    return ledger;
  };
  const ledgerInstalls = (ledger: string): unknown[] =>
    (JSON.parse(readFileSync(ledger, 'utf8')) as { installs: unknown[] })
      .installs;
  const skillText = (world: World, name: string): string | null => {
    const file = join(dirOf(world, CUSTOM, name), 'SKILL.md');
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  };

  describe('uninstall', () => {
    it.each([CUSTOM, INSTALLED])(
      'an exit after the link is cleared, before the folder goes, is undone: %s stays installed and linked',
      async (sourceId) => {
        const world = newWorld();
        const dir = installed(world, sourceId);
        exitBefore(world, 'renameSync', (t) => t === dir, 'folder');
        exitBefore(world, 'rmSync', (t) => t === dir, 'folder');
        await remove(world, sourceId);
        expect(world.fired).toEqual(['folder']);
        const frozen = atExit(world);
        expect(linkOf(frozen, `${sourceId}/helper`)).toBeUndefined();
        expect(existsSync(dirOf(frozen, sourceId, 'helper'))).toBe(true);
        expect(
          leftovers(frozen).filter((name) =>
            name.startsWith('.canopy-uninstall-'),
          ),
        ).toHaveLength(1);
        const next = await restart(frozen);
        expect(listed(next)).toContain(`${sourceId}/helper`);
        expect(linkOf(next, `${sourceId}/helper`)).toEqual(LINK);
        expect(leftovers(next)).toEqual([]);
      },
    );

    it.each([CUSTOM, INSTALLED])(
      'an exit part way through deleting the folder never leaves part of %s at its name',
      async (sourceId) => {
        const world = newWorld();
        const dir = installed(world, sourceId);
        const deleting = (t: string): boolean =>
          t === dir || basename(t).startsWith('.canopy-skill-uninstall-');
        const partial = (t: string): void => rmSync(join(t, 'SKILL.md'));
        exitBefore(world, 'rmSync', deleting, 'delete', partial);
        const rm = realFsp.rm;
        jest.spyOn(realFsp, 'rm').mockImplementation((target, options) => {
          if (world.frozen === undefined && deleting(String(target))) {
            partial(String(target));
            exit(world, 'delete');
          }
          return rm(target, options);
        });
        await remove(world, sourceId);
        expect(world.fired).toEqual(['delete']);
        const next = await restart(world);
        expect(existsSync(dirOf(next, sourceId, 'helper'))).toBe(false);
        expect(listed(next)).not.toContain(`${sourceId}/helper`);
        expect(lockHas(next, sourceId, 'helper')).toBe(false);
        expect(leftovers(next)).toEqual([]);
      },
    );

    it('an exit after the folder is gone, before its records, finishes them', async () => {
      const world = newWorld();
      installed(world, INSTALLED);
      jest
        .spyOn(world.started.lock, 'removeLockEntry')
        .mockImplementation(() => exit(world, 'records'));
      await remove(world, INSTALLED);
      expect(world.fired).toEqual(['records']);
      const next = await restart(world);
      expect(lockHas(next, INSTALLED, 'helper')).toBe(false);
      expect(listed(next)).not.toContain(`${INSTALLED}/helper`);
      expect(linkOf(next, `${INSTALLED}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('a folder move that fails, and a link put back that fails too, is undone on the next start', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      const links = linksFile(world);
      let linkWrites = 0;
      const realRename = realFs.renameSync;
      const realRm = realFs.rmSync;
      const failed = (): never => {
        throw Object.assign(new Error('i/o'), { code: 'EIO' });
      };
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === dir) failed();
        if (String(to) === links && ++linkWrites === 2) failed();
        realRename(from, to);
      });
      jest.spyOn(realFs, 'rmSync').mockImplementation((target, options) => {
        if (String(target) === dir) failed();
        realRm(target, options);
      });
      expect(await remove(world, CUSTOM)).toMatchObject({ success: false });
      expect(linkWrites).toBe(2);
      const next = await restart(world);
      expect(listed(next)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(next, `${CUSTOM}/helper`)).toEqual(LINK);
      expect(leftovers(next)).toEqual([]);
    });

    it('an exit after the moved folder is deleted, before the uninstall record goes, finishes with nothing left', async () => {
      const world = newWorld();
      installed(world, CUSTOM);
      exitAfter(
        world,
        'rm',
        (target) => target.includes('.canopy-skill-uninstall-'),
        'trash',
      );
      expect(await remove(world, CUSTOM)).toMatchObject({ success: false });
      expect(world.fired).toEqual(['trash']);
      const next = await restart(world);
      expect(listed(next)).not.toContain(`${CUSTOM}/helper`);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('a folder installed again at the name after the exit is left alone, with its records', async () => {
      const world = newWorld();
      installed(world, INSTALLED);
      jest
        .spyOn(world.started.lock, 'removeLockEntry')
        .mockImplementation(() => exit(world, 'records'));
      await remove(world, INSTALLED);
      const frozen = atExit(world);
      installed(frozen, INSTALLED, 'helper', null);
      const next = await restart(frozen);
      expect(listed(next)).toContain(`${INSTALLED}/helper`);
      expect(lockHas(next, INSTALLED, 'helper')).toBe(true);
      expect(leftovers(next)).toEqual([]);
    });

    it('an uninstall record that cannot be parsed is kept aside, unlogged, and another skill still uninstalls', async () => {
      const world = newWorld();
      installed(world, CUSTOM, 'helper', null);
      installed(world, CUSTOM, 'other', null);
      const record = join(
        world.started.paths.getSkillsRootDir(),
        '.canopy-uninstall-00000000-0000-4000-8000-000000000000.json',
      );
      writeFileSync(record, '{"private":"not json');
      mockWarnings.length = 0;
      expect(await remove(world, CUSTOM, 'other')).toEqual({
        success: true,
        data: undefined,
      });
      expect(existsSync(record)).toBe(false);
      expect(readFileSync(`${record}.unreadable`, 'utf8')).toBe(
        '{"private":"not json',
      );
      expect(mockWarnings.join('\n')).not.toContain('private');
      expect(listed(world)).toEqual([`${CUSTOM}/helper`]);
    });

    it('a share deleted while an uninstall was interrupted gets no link back', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      exitBefore(world, 'renameSync', (t) => t === dir, 'folder');
      await remove(world, CUSTOM);
      const frozen = atExit(world);
      await frozen.started.skills.clearSkillRemoteMetadataByRemoteId(
        LINK.remoteId,
      );
      const next = await restart(frozen);
      expect(listed(next)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('a share deleted while an interrupted uninstall record cannot be read gets no link back', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      exitBefore(world, 'renameSync', (t) => t === dir, 'folder');
      await remove(world, CUSTOM);
      const frozen = atExit(world);
      const readFile = realFsp.readFile;
      let failures = 0;
      jest.spyOn(realFsp, 'readFile').mockImplementation((file, options) => {
        if (
          typeof file === 'string' &&
          basename(file).startsWith('.canopy-uninstall-')
        ) {
          failures += 1;
          return Promise.reject(
            Object.assign(new Error('i/o'), { code: 'EIO' }),
          );
        }
        return readFile(file, options);
      });
      await frozen.started.skills.clearSkillRemoteMetadataByRemoteId(
        LINK.remoteId,
      );
      expect(failures).toBeGreaterThan(0);
      const next = await restart(frozen);
      expect(listed(next)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('an account or workspace change while the folder is read stops the uninstall before anything changes', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      let stale = false;
      const lstat = realFsp.lstat;
      jest.spyOn(realFsp, 'lstat').mockImplementation((target, options) => {
        if (String(target) === dir) stale = true;
        return lstat(target, options);
      });
      const result = await world.started.skills.removeSkillForContext(
        CUSTOM,
        'helper',
        undefined,
        () => (stale ? Promise.reject(new Error('stale')) : Promise.resolve()),
      );
      expect(stale).toBe(true);
      expect(result).toEqual({ success: false, error: 'stale' });
      jest.restoreAllMocks();
      expect(listed(world)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(world, `${CUSTOM}/helper`)).toEqual(LINK);
      expect(leftovers(world)).toEqual([]);
    });

    it('a subscription ledger that cannot be written keeps the uninstall pending, and the next start finishes it', async () => {
      const world = newWorld();
      installed(world, CUSTOM, 'helper', null);
      const ledger = seedLedger(world);
      const open = realFsp.open;
      jest
        .spyOn(realFsp, 'open')
        .mockImplementation((file, ...rest) =>
          basename(String(file)).startsWith(`.${basename(ledger)}.`)
            ? Promise.reject(Object.assign(new Error('i/o'), { code: 'EIO' }))
            : Reflect.apply(open, realFsp, [file, ...rest]),
        );
      expect(await remove(world, CUSTOM)).toMatchObject({ success: false });
      expect(
        leftovers(world).filter((name) =>
          name.startsWith('.canopy-uninstall-'),
        ),
      ).toHaveLength(1);
      const next = await restart(world);
      expect(listed(next)).not.toContain(`${CUSTOM}/helper`);
      expect(ledgerInstalls(ledger)).toEqual([]);
      expect(leftovers(next)).toEqual([]);
    });

    it('a share deleted while its uninstall record cannot be rewritten gets no link back', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      exitBefore(world, 'renameSync', (t) => t === dir, 'folder');
      await remove(world, CUSTOM);
      const frozen = atExit(world);
      const open = realFsp.open;
      let failures = 0;
      jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
        if (
          typeof file === 'string' &&
          basename(file).startsWith('..canopy-uninstall-')
        ) {
          failures += 1;
          return Promise.reject(
            Object.assign(new Error('i/o'), { code: 'EIO' }),
          );
        }
        return Reflect.apply(open, realFsp, [file, ...rest]);
      });
      await frozen.started.skills
        .clearSkillRemoteMetadataByRemoteId(LINK.remoteId)
        .catch(() => undefined);
      expect(failures).toBeGreaterThan(0);
      const next = await restart(frozen);
      expect(listed(next)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('a subscription ledger that cannot be read keeps the uninstall pending, and the next start finishes it', async () => {
      const world = newWorld();
      installed(world, CUSTOM, 'helper', null);
      const ledger = seedLedger(world);
      const readFile = realFsp.readFile;
      let failures = 0;
      jest.spyOn(realFsp, 'readFile').mockImplementation((file, options) => {
        if (failures === 0 && file === ledger) {
          failures += 1;
          return Promise.reject(
            Object.assign(new Error('i/o'), { code: 'EIO' }),
          );
        }
        return readFile(file, options);
      });
      expect(await remove(world, CUSTOM)).toMatchObject({ success: false });
      expect(failures).toBe(1);
      expect(
        leftovers(world).filter((name) =>
          name.startsWith('.canopy-uninstall-'),
        ),
      ).toHaveLength(1);
      const next = await restart(world);
      expect(listed(next)).not.toContain(`${CUSTOM}/helper`);
      expect(ledgerInstalls(ledger)).toEqual([]);
      expect(leftovers(next)).toEqual([]);
    });

    it.each([
      ['with its folder at the name', true],
      ['before its folder lands', false],
    ])(
      'an install that takes no skill lock and writes its own lock entry during the uninstall, %s, keeps the entry',
      async (_case, withFolder) => {
        const world = newWorld();
        const dir = installed(world, INSTALLED);
        const sourceDir = sourceDirOf(world, INSTALLED);
        const open = realFsp.open;
        let reinstalled = false;
        jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
          if (!reinstalled && file === sourceDir) {
            reinstalled = true;
            const entry =
              world.started.lock.readLockFile().skills[`${INSTALLED}/helper`];
            if (!entry) throw new Error('no lock entry');
            if (withFolder) {
              mkdirSync(dir);
              writeFileSync(join(dir, 'SKILL.md'), ONE('helper'));
            }
            world.started.lock.addLockEntry(INSTALLED, 'helper', {
              ...entry,
              updatedAt: new Date(
                Date.parse(entry.updatedAt) + 1,
              ).toISOString(),
            });
          }
          return Reflect.apply(open, realFsp, [file, ...rest]);
        });
        expect(await remove(world, INSTALLED)).toEqual({
          success: true,
          data: undefined,
        });
        expect(reinstalled).toBe(true);
        jest.restoreAllMocks();
        expect(lockHas(world, INSTALLED, 'helper')).toBe(true);
        expect(listed(world).includes(`${INSTALLED}/helper`)).toBe(withFolder);
        expect(leftovers(world)).toEqual([]);
      },
    );

    it('an exit before the link is cleared, with no folder at the name, finishes with no link left', async () => {
      const world = newWorld();
      installed(world, CUSTOM);
      rmSync(dirOf(world, CUSTOM, 'helper'), { recursive: true });
      const links = linksFile(world);
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        if (world.frozen === undefined && String(to) === links)
          exit(world, 'link');
        realRename(from, to);
      });
      await remove(world, CUSTOM);
      expect(world.fired).toEqual(['link']);
      const next = await restart(world);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('a catalog remove whose account or workspace changes during the folder read stops before anything changes', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      let stale = false;
      const lstat = realFsp.lstat;
      jest.spyOn(realFsp, 'lstat').mockImplementation((target, options) => {
        if (String(target) === dir) stale = true;
        return lstat(target, options);
      });
      expect(
        await world.started.skills.removeSkillForContext(
          CUSTOM,
          'helper',
          undefined,
          () =>
            stale ? Promise.reject(new Error('stale')) : Promise.resolve(),
        ),
      ).toEqual({ success: false, error: 'stale' });
      expect(stale).toBe(true);
      jest.restoreAllMocks();
      expect(listed(world)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(world, `${CUSTOM}/helper`)).toEqual(LINK);
      expect(leftovers(world)).toEqual([]);
    });

    it('an install that takes no skill lock and publishes while the uninstall reads an empty name keeps its lock entry', async () => {
      const world = newWorld();
      const dir = installed(world, INSTALLED, 'helper', null);
      rmSync(dir, { recursive: true });
      const lstat = realFsp.lstat;
      let published = false;
      jest.spyOn(realFsp, 'lstat').mockImplementation((target, options) => {
        const result = lstat(target, options);
        if (published || String(target) !== dir) return result;
        published = true;
        return result.finally(() => {
          const entry =
            world.started.lock.readLockFile().skills[`${INSTALLED}/helper`];
          if (!entry) throw new Error('no lock entry');
          mkdirSync(dir);
          writeFileSync(join(dir, 'SKILL.md'), ONE('helper'));
          world.started.lock.addLockEntry(INSTALLED, 'helper', {
            ...entry,
            updatedAt: new Date(Date.parse(entry.updatedAt) + 1).toISOString(),
          });
        });
      });
      await remove(world, INSTALLED);
      expect(published).toBe(true);
      jest.restoreAllMocks();
      expect(lockHas(world, INSTALLED, 'helper')).toBe(true);
      expect(listed(world)).toContain(`${INSTALLED}/helper`);
      expect(leftovers(world)).toEqual([]);
    });

    function duringFolderRead(
      dir: string,
      meanwhile: () => void,
    ): () => number {
      const lstat = realFsp.lstat;
      let runs = 0;
      jest.spyOn(realFsp, 'lstat').mockImplementation((target, options) => {
        const result = lstat(target, options);
        if (runs > 0 || String(target) !== dir) return result;
        runs += 1;
        return result.finally(meanwhile);
      });
      return () => runs;
    }

    it('an install that takes no skill lock and replaces the folder while the uninstall reads it stops the uninstall', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      const TWO = '---\nname: helper\ndescription: Helps.\n---\nTwo.\n';
      const runs = duringFolderRead(dir, () => {
        rmSync(dir, { recursive: true });
        mkdirSync(dir);
        writeFileSync(join(dir, 'SKILL.md'), TWO);
      });
      const changed: unknown = expect.stringContaining('changed while');
      expect(await remove(world, CUSTOM)).toMatchObject({
        success: false,
        error: changed,
      });
      expect(runs()).toBe(1);
      jest.restoreAllMocks();
      expect(skillText(world, 'helper')).toBe(TWO);
      expect(linkOf(world, `${CUSTOM}/helper`)).toEqual(LINK);
      expect(leftovers(world)).toEqual([]);
    });

    it('an install that takes no skill lock and writes its entry while the uninstall reads the folder stops the uninstall', async () => {
      const world = newWorld();
      const dir = installed(world, INSTALLED);
      const updatedAt = '2026-12-02T00:00:00.000Z';
      const runs = duringFolderRead(dir, () => {
        const entry =
          world.started.lock.readLockFile().skills[`${INSTALLED}/helper`];
        if (!entry) throw new Error('no lock entry');
        world.started.lock.addLockEntry(INSTALLED, 'helper', {
          ...entry,
          updatedAt,
        });
      });
      expect(await remove(world, INSTALLED)).toMatchObject({ success: false });
      expect(runs()).toBe(1);
      jest.restoreAllMocks();
      expect(listed(world)).toContain(`${INSTALLED}/helper`);
      expect(
        world.started.lock.readLockFile().skills[`${INSTALLED}/helper`],
      ).toMatchObject({ updatedAt });
      expect(leftovers(world)).toEqual([]);
    });

    it('a skills lock that cannot be read when the uninstall finishes keeps it pending, and the next start removes the entry', async () => {
      const world = newWorld();
      const dir = installed(world, INSTALLED);
      const lockFile = world.started.paths.getSkillsLockFilePath();
      let moved = false;
      let failures = 0;
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        realRename(from, to);
        if (String(from) === dir) moved = true;
      });
      const realRead = realFs.readFileSync;
      jest.spyOn(realFs, 'readFileSync').mockImplementation(((
        ...args: unknown[]
      ): unknown => {
        if (moved && failures === 0 && String(args[0]) === lockFile) {
          failures += 1;
          throw Object.assign(new Error('i/o'), { code: 'EIO' });
        }
        return Reflect.apply(realRead, realFs, args);
      }) as never);
      expect(await remove(world, INSTALLED)).toMatchObject({ success: false });
      expect(failures).toBe(1);
      jest.restoreAllMocks();
      expect(lockHas(world, INSTALLED, 'helper')).toBe(true);
      expect(
        leftovers(world).filter((name) =>
          name.startsWith('.canopy-uninstall-'),
        ),
      ).toHaveLength(1);
      const next = await restart(world);
      expect(lockHas(next, INSTALLED, 'helper')).toBe(false);
      expect(listed(next)).not.toContain(`${INSTALLED}/helper`);
      expect(leftovers(next)).toEqual([]);
    });

    it('a skills lock whose second read fails as the uninstall finishes still loses the entry', async () => {
      const world = newWorld();
      const dir = installed(world, INSTALLED);
      const lockFile = world.started.paths.getSkillsLockFilePath();
      let moved = false;
      let reads = 0;
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        realRename(from, to);
        if (String(from) === dir) moved = true;
      });
      const realRead = realFs.readFileSync;
      jest.spyOn(realFs, 'readFileSync').mockImplementation(((
        ...args: unknown[]
      ): unknown => {
        if (moved && String(args[0]) === lockFile && ++reads === 2)
          throw Object.assign(new Error('i/o'), { code: 'EIO' });
        return Reflect.apply(realRead, realFs, args);
      }) as never);
      expect(await remove(world, INSTALLED)).toEqual({
        success: true,
        data: undefined,
      });
      expect(reads).toBeGreaterThan(2);
      jest.restoreAllMocks();
      expect(lockHas(world, INSTALLED, 'helper')).toBe(false);
      expect(listed(world)).not.toContain(`${INSTALLED}/helper`);
      expect(leftovers(world)).toEqual([]);
    });

    async function interruptedBeforeLinkClear(world: World): Promise<World> {
      installed(world, CUSTOM);
      const links = linksFile(world);
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        if (world.frozen === undefined && String(to) === links)
          exit(world, 'link');
        realRename(from, to);
      });
      await remove(world, CUSTOM);
      expect(world.fired).toEqual(['link']);
      return atExit(world);
    }

    it('a share deleted while the link is still stored and the record cannot be rewritten leaves no link', async () => {
      const frozen = await interruptedBeforeLinkClear(newWorld());
      expect(linkOf(frozen, `${CUSTOM}/helper`)).toEqual(LINK);
      const open = realFsp.open;
      let failures = 0;
      jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
        if (
          typeof file === 'string' &&
          basename(file).startsWith('..canopy-uninstall-')
        ) {
          failures += 1;
          return Promise.reject(
            Object.assign(new Error('i/o'), { code: 'EIO' }),
          );
        }
        return Reflect.apply(open, realFsp, [file, ...rest]);
      });
      expect(
        await frozen.started.skills.clearSkillRemoteMetadataByRemoteId(
          LINK.remoteId,
        ),
      ).toBe(1);
      expect(failures).toBeGreaterThan(0);
      expect(linkOf(frozen, `${CUSTOM}/helper`)).toBeUndefined();
      const next = await restart(frozen);
      expect(listed(next)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('an undone uninstall drops a stored link whose share the deleted-shares list names', async () => {
      const frozen = await interruptedBeforeLinkClear(newWorld());
      writeFileSync(
        join(
          frozen.started.paths.getSkillsRootDir(),
          '.deleted-share-remotes.json',
        ),
        JSON.stringify([LINK.remoteId]),
      );
      const next = await restart(frozen);
      expect(listed(next)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    async function shareDeleteExits(
      at: 'before the stored-link write' | 'at the record rewrite',
      folder: 'gone' | 'kept',
      list?: string,
    ): Promise<World> {
      const frozen = await interruptedBeforeLinkClear(newWorld());
      if (list !== undefined)
        writeFileSync(
          join(
            frozen.started.paths.getSkillsRootDir(),
            '.deleted-share-remotes.json',
          ),
          list,
        );
      const links = linksFile(frozen);
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        if (
          at === 'before the stored-link write' &&
          frozen.frozen === undefined &&
          String(to) === links
        )
          exit(frozen, at);
        realRename(from, to);
      });
      const open = realFsp.open;
      jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
        if (
          at === 'at the record rewrite' &&
          frozen.frozen === undefined &&
          typeof file === 'string' &&
          basename(file).startsWith('..canopy-uninstall-')
        )
          exit(frozen, at);
        return Reflect.apply(open, realFsp, [file, ...rest]);
      });
      await frozen.started.skills
        .clearSkillRemoteMetadataByRemoteId(LINK.remoteId)
        .catch(() => undefined);
      expect(frozen.fired).toEqual([at]);
      const second = atExit(frozen);
      expect(linkOf(second, `${CUSTOM}/helper`)).toEqual(
        at === 'before the stored-link write' ? LINK : undefined,
      );
      if (folder === 'gone')
        rmSync(dirOf(second, CUSTOM, 'helper'), { recursive: true });
      const next = await restart(second);
      expect(listed(next).includes(`${CUSTOM}/helper`)).toBe(folder === 'kept');
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
      return next;
    }

    it.each([
      ['before the stored-link write', 'gone'],
      ['before the stored-link write', 'kept'],
      ['at the record rewrite', 'gone'],
      ['at the record rewrite', 'kept'],
    ] as const)(
      'a share delete that exits %s leaves no link, with the folder %s',
      async (at, folder) => {
        await shareDeleteExits(at, folder);
      },
    );

    it.each([
      ['before the stored-link write', 'gone'],
      ['at the record rewrite', 'kept'],
    ] as const)(
      "a share delete that exits %s while the deleted-shares list can't be read leaves no link and holds nothing back, with the folder %s",
      async (at, folder) => {
        const next = await shareDeleteExits(at, folder, 'damaged');
        await expect(
          next.started.store.assertNoUninstallRecord(),
        ).resolves.toBeUndefined();
      },
    );

    const REPLACEMENT = '---\nname: helper\ndescription: Helps.\n---\nTwo.\n';
    const replaceFolder = (dir: string): void => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      writeFileSync(join(dir, 'SKILL.md'), REPLACEMENT);
    };

    it('a folder replaced while recovery reads the deleted-shares list gets no link back, and the old copy is forgotten', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      exitBefore(world, 'renameSync', (t) => t === dir, 'folder');
      await remove(world, CUSTOM);
      let recordRead = false;
      let replaced = 0;
      const next = await restart(atExit(world), (started) => {
        const startedDir = dirOf(started, CUSTOM, 'helper');
        const readFile = realFsp.readFile;
        jest.spyOn(realFsp, 'readFile').mockImplementation((file, options) => {
          if (
            typeof file === 'string' &&
            basename(file).startsWith('.canopy-uninstall-')
          )
            recordRead = true;
          return readFile(file, options);
        });
        const lstat = realFsp.lstat;
        jest.spyOn(realFsp, 'lstat').mockImplementation((target, options) => {
          const result = lstat(target, options);
          if (!recordRead || replaced > 0 || String(target) !== startedDir)
            return result;
          replaced += 1;
          return result.finally(() => replaceFolder(startedDir));
        });
      });
      expect(replaced).toBe(1);
      expect(skillText(next, 'helper')).toBe(REPLACEMENT);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('an install that writes the same lock entry while the uninstall flushes keeps its entry and folder', async () => {
      const world = newWorld();
      const dir = installed(world, INSTALLED, 'helper', null);
      const entry =
        world.started.lock.readLockFile().skills[`${INSTALLED}/helper`];
      if (!entry) throw new Error('no lock entry');
      const sourceDir = sourceDirOf(world, INSTALLED);
      let moved = false;
      let installs = 0;
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        realRename(from, to);
        if (String(from) === dir) moved = true;
      });
      const open = realFsp.open;
      jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
        if (moved && installs === 0 && String(file) === sourceDir) {
          installs += 1;
          mkdirSync(dir);
          writeFileSync(join(dir, 'SKILL.md'), ONE('helper'));
          world.started.lock.addLockEntry(INSTALLED, 'helper', entry);
        }
        return Reflect.apply(open, realFsp, [file, ...rest]);
      });
      expect(await remove(world, INSTALLED)).toEqual({
        success: true,
        data: undefined,
      });
      expect(installs).toBe(1);
      jest.restoreAllMocks();
      expect(
        world.started.lock.readLockFile().skills[`${INSTALLED}/helper`],
      ).toEqual(entry);
      expect(listed(world)).toContain(`${INSTALLED}/helper`);
      expect(leftovers(world)).toEqual([]);
    });

    it('a folder another install put at the name after an exit before the link is cleared gets no link', async () => {
      const frozen = await interruptedBeforeLinkClear(newWorld());
      expect(linkOf(frozen, `${CUSTOM}/helper`)).toEqual(LINK);
      replaceFolder(dirOf(frozen, CUSTOM, 'helper'));
      const next = await restart(frozen);
      expect(skillText(next, 'helper')).toBe(REPLACEMENT);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it('a skills root that cannot be listed still lists every skill', async () => {
      const world = newWorld();
      installed(world, INSTALLED, 'helper', null);
      const root = world.started.paths.getSkillsRootDir();
      const readdir = realFs.readdirSync;
      let refusals = 0;
      jest.spyOn(realFs, 'readdirSync').mockImplementation(((
        target: unknown,
        ...rest: unknown[]
      ): unknown => {
        if (String(target) === root) {
          refusals += 1;
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return Reflect.apply(readdir, realFs, [target, ...rest]);
      }) as never);
      const result = world.started.skills.loadSkills();
      expect(refusals).toBeGreaterThan(0);
      jest.restoreAllMocks();
      expect(result.success).toBe(true);
      expect(
        (result.data ?? []).map((skill) => `${skill.sourceId}/${skill.name}`),
      ).toContain(`${INSTALLED}/helper`);
      await world.started.mutations.runSkillMutation(() => Promise.resolve());
    });

    it('a share that read the skill before an uninstall whose folder flush fails links no copy later put at the name', async () => {
      const world = newWorld();
      const dir = installed(world, INSTALLED, 'helper', null);
      const sourceDir = sourceDirOf(world, INSTALLED);
      const linkSince = Date.now();
      let moved = false;
      let failures = 0;
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        realRename(from, to);
        if (String(from) === dir) moved = true;
      });
      const open = realFsp.open;
      jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
        if (moved && failures === 0 && String(file) === sourceDir) {
          failures += 1;
          return Promise.reject(
            Object.assign(new Error('i/o'), { code: 'EIO' }),
          );
        }
        return Reflect.apply(open, realFsp, [file, ...rest]);
      });
      expect(await remove(world, INSTALLED)).toMatchObject({ success: false });
      expect(failures).toBe(1);
      jest.restoreAllMocks();
      mkdirSync(dir);
      writeFileSync(join(dir, 'SKILL.md'), ONE('helper'));
      await expect(
        world.started.skills.writeSkillRemoteMetadata(
          `${INSTALLED}/helper`,
          LINK,
          linkSince,
        ),
      ).rejects.toMatchObject({ name: 'SkillLinkNotSavedError' });
      expect(linkOf(world, `${INSTALLED}/helper`)).toBeUndefined();
    });

    it('a subscription ledger whose flush fails keeps the uninstall pending, and the next start finishes it', async () => {
      const world = newWorld();
      installed(world, CUSTOM, 'helper', null);
      const ledger = seedLedger(world);
      const open = realFsp.open;
      let failures = 0;
      jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
        if (
          failures === 0 &&
          typeof file === 'string' &&
          basename(file) === basename(world.root)
        ) {
          failures += 1;
          return Promise.reject(
            Object.assign(new Error('i/o'), { code: 'EIO' }),
          );
        }
        return Reflect.apply(open, realFsp, [file, ...rest]);
      });
      expect(await remove(world, CUSTOM)).toMatchObject({ success: false });
      expect(failures).toBe(1);
      expect(
        leftovers(world).filter((name) =>
          name.startsWith('.canopy-uninstall-'),
        ),
      ).toHaveLength(1);
      let flushes = 0;
      const next = await restart(world, (started) => {
        const reopen = realFsp.open;
        jest.spyOn(realFsp, 'open').mockImplementation((file, ...rest) => {
          if (
            typeof file === 'string' &&
            basename(file) === basename(started.root)
          )
            flushes += 1;
          return Reflect.apply(reopen, realFsp, [file, ...rest]);
        });
      });
      expect(flushes).toBeGreaterThan(0);
      expect(listed(next)).not.toContain(`${CUSTOM}/helper`);
      expect(ledgerInstalls(ledger)).toEqual([]);
      expect(leftovers(next)).toEqual([]);
    });

    it.each([
      ['cannot be parsed', '{"not json'],
      ['is in a format it cannot read', '{"version":99}'],
    ])(
      'an uninstall leaves a subscription ledger that %s as it was',
      async (_case, text) => {
        const world = newWorld();
        installed(world, CUSTOM, 'helper', null);
        const ledger = join(
          world.root,
          'shared-item-update-subscriptions.json',
        );
        writeFileSync(ledger, text);
        expect(await remove(world, CUSTOM)).toEqual({
          success: true,
          data: undefined,
        });
        expect(readFileSync(ledger, 'utf8')).toBe(text);
        expect(listed(world)).not.toContain(`${CUSTOM}/helper`);
        expect(leftovers(world)).toEqual([]);
      },
    );

    it('a staging folder left beside a skill cannot be read by its name', () => {
      const world = newWorld();
      const name =
        '.canopy-skill-uninstall-00000000-0000-4000-8000-000000000000';
      const dir = dirOf(world, CUSTOM, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), ONE('helper'));
      for (const spelling of [
        name,
        '.Canopy-Skill-Uninstall-00000000-0000-4000-8000-000000000000',
      ])
        expect(world.started.skills.readSkillContent(CUSTOM, spelling)).toEqual(
          { success: false, error: 'Invalid skill path.' },
        );
    });

    it.each([
      ['names its share', JSON.stringify([LINK.remoteId])],
      ["can't be read", 'damaged'],
    ])(
      'an undone uninstall restores no link while the deleted-shares list %s',
      async (_case, list) => {
        const world = newWorld();
        const dir = installed(world, CUSTOM);
        exitBefore(world, 'renameSync', (t) => t === dir, 'folder');
        await remove(world, CUSTOM);
        const frozen = atExit(world);
        writeFileSync(
          join(
            frozen.started.paths.getSkillsRootDir(),
            '.deleted-share-remotes.json',
          ),
          list,
        );
        const next = await restart(frozen);
        expect(listed(next)).toContain(`${CUSTOM}/helper`);
        expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
        expect(leftovers(next)).toEqual([]);
      },
    );

    it('a symlinked skill folder goes as the link, never its target', async () => {
      const world = newWorld();
      const target = mkdtempSync(join(tmpdir(), 'can-7733-target-'));
      roots.push(target);
      writeFileSync(join(target, 'SKILL.md'), ONE('helper'));
      const dir = dirOf(world, CUSTOM, 'helper');
      mkdirSync(sourceDirOf(world, CUSTOM), { recursive: true });
      symlinkSync(target, dir);
      expect(await remove(world, CUSTOM)).toEqual({
        success: true,
        data: undefined,
      });
      expect(existsSync(join(target, 'SKILL.md'))).toBe(true);
      expect(existsSync(dir)).toBe(false);
      expect(leftovers(world)).toEqual([]);
    });

    it('a folder move refused across devices changes nothing', async () => {
      const world = newWorld();
      const dir = installed(world, CUSTOM);
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === dir)
          throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
        realRename(from, to);
      });
      expect(await remove(world, CUSTOM)).toMatchObject({ success: false });
      jest.restoreAllMocks();
      expect(listed(world)).toContain(`${CUSTOM}/helper`);
      expect(linkOf(world, `${CUSTOM}/helper`)).toEqual(LINK);
      expect(leftovers(world)).toEqual([]);
    });

    it("lists neither an uninstall's record nor its moved folder as a skill", async () => {
      const world = newWorld();
      installed(world, CUSTOM, 'helper', null);
      const id = '00000000-0000-4000-8000-000000000001';
      for (const dir of [
        sourceDirOf(world, CUSTOM),
        world.started.paths.getSkillsRootDir(),
      ]) {
        mkdirSync(join(dir, `.canopy-skill-uninstall-${id}`));
        writeFileSync(
          join(dir, `.canopy-skill-uninstall-${id}`, 'SKILL.md'),
          ONE('ghost'),
        );
        writeFileSync(join(dir, `.canopy-uninstall-${id}.json`), '{}');
      }
      expect(listed(world)).toEqual([`${CUSTOM}/helper`]);
      await world.started.mutations.runSkillMutation(() => Promise.resolve());
    });

    describe('receipts', () => {
      const localId = `${CUSTOM}/helper`;
      const receipt: InstallReceipt = {
        family: 'skills',
        remoteId: 'remote-1',
        shareScope: 'private',
        ownerContext: { kind: 'personal' },
        hash: 'h'.repeat(64),
        authorizedAt: '2026-12-01T00:00:00.000Z',
        localResourceIds: [localId],
      };
      const id = '00000000-0000-4000-8000-000000000002';

      async function interruptedSignedIn(world: World): Promise<string> {
        await world.started.receipts
          .createResourceInstallReceiptsStore('acct-1', world.root)
          .record(receipt);
        const trash = join(
          sourceDirOf(world, CUSTOM),
          `.canopy-skill-uninstall-${id}`,
        );
        mkdirSync(trash, { recursive: true });
        writeFileSync(join(trash, 'SKILL.md'), ONE('helper'));
        const record = join(
          world.started.paths.getSkillsRootDir(),
          `.canopy-uninstall-${id}.json`,
        );
        writeFileSync(
          record,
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
        return record;
      }

      async function installEmptyPackage(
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
        return await world.started.packages.installSubjectCapabilityPackage({
          owner: {
            kind: locked ? 'collection' : 'agent',
            localId: 'subject-1',
          },
          packageRef: { version: 1, digest },
          download: { digest, manifest },
          fetchBlob: () => Promise.reject(new Error('no blobs')),
          ...(locked
            ? {
                serializeMaterialization:
                  world.started.mutations.runSkillMutation,
              }
            : {}),
        });
      }

      async function expectPackageRefused(
        world: World,
        locked: boolean,
      ): Promise<void> {
        await expect(installEmptyPackage(world, locked)).rejects.toThrow(
          'interrupted uninstall',
        );
        expect(
          existsSync(join(world.root, 'pipeline-package-installs.json')),
        ).toBe(false);
      }

      it('signed out at the next start, the removal is recorded under the account that installed it', async () => {
        const world = newWorld();
        const record = await interruptedSignedIn(world);
        const next = await restart(world);
        const [row] = await next.started.receipts
          .createResourceInstallReceiptsStore('acct-1', next.root)
          .listForAccount();
        expect(row?.uninstalledLocalResourceIds).toEqual([localId]);
        expect(existsSync(record)).toBe(false);
        expect(leftovers(next)).toEqual([]);
      });

      it('a folder another install put at the name before the next start keeps it, and the old copy still leaves its receipt and the ledger', async () => {
        const world = newWorld();
        const record = await interruptedSignedIn(world);
        const ledger = seedLedger(world);
        installed(world, CUSTOM, 'helper', null);
        const next = await restart(world);
        const [row] = await next.started.receipts
          .createResourceInstallReceiptsStore('acct-1', next.root)
          .listForAccount();
        expect(row?.uninstalledLocalResourceIds).toEqual([localId]);
        expect(ledgerInstalls(ledger)).toEqual([]);
        expect(listed(next)).toContain(localId);
        expect(existsSync(record)).toBe(false);
        expect(leftovers(next)).toEqual([]);
      });

      it('a file that only shares the uninstall record prefix holds back no install that takes no skill lock', async () => {
        const world = newWorld(true);
        const root = world.started.paths.getSkillsRootDir();
        mkdirSync(root, { recursive: true });
        const stray = join(root, '.canopy-uninstall-backup.json');
        writeFileSync(stray, '{}');
        await expect(installEmptyPackage(world, false)).resolves.toMatchObject({
          installedSkills: [],
        });
        expect(
          existsSync(join(world.root, 'pipeline-package-installs.json')),
        ).toBe(true);
        expect(readFileSync(stray, 'utf8')).toBe('{}');
      });

      it.each([
        ['on', true],
        ['off', false],
      ])(
        'with resource context %s, a share install refuses while an uninstall it might collide with is pending, and claims no name',
        async (_case, contextOn) => {
          const world = newWorld();
          await interruptedSignedIn(world);
          writeFileSync(
            join(world.root, 'resource-install-receipts.json'),
            'damaged',
          );
          mockSkillContextOn = contextOn;
          try {
            await expect(
              world.started.skills.writeRawSkillForContext({
                skillName: 'helper',
                rawSkill: ONE('helper'),
                ...(contextOn ? { sourceRemoteId: 'remote-2' } : {}),
              }),
            ).rejects.toThrow('interrupted uninstall');
          } finally {
            mockSkillContextOn = false;
          }
          expect(existsSync(dirOf(world, CUSTOM, 'helper'))).toBe(false);
        },
      );

      it('a receipt store that cannot be read keeps the uninstall pending, and the skill, in any case, refuses a remove', async () => {
        const world = newWorld();
        const record = await interruptedSignedIn(world);
        const store = join(world.root, 'resource-install-receipts.json');
        writeFileSync(store, 'damaged');
        const next = await restart(world);
        expect(existsSync(record)).toBe(true);
        for (const name of ['helper', 'HELPER']) {
          const result = await remove(next, CUSTOM, name);
          expect(result.success).toBe(false);
          expect(result.error).toContain('interrupted uninstall');
        }
        expect(readFileSync(store, 'utf8')).toBe('damaged');
      });

      it.each([
        ['a Collections install, under the skill lock', true],
        ['an install that takes no skill lock', false],
      ])(
        '%s refuses while an uninstall it might collide with is pending, and records no install',
        async (_case, locked) => {
          const world = newWorld(true);
          await interruptedSignedIn(world);
          writeFileSync(
            join(world.root, 'resource-install-receipts.json'),
            'damaged',
          );
          await expectPackageRefused(world, locked);
        },
      );

      it.each([['a Collections install'], ['a custom save'], ['an uninstall']])(
        'an uninstall record that cannot be read holds back %s',
        async (kind) => {
          const world = newWorld(true);
          installed(world, CUSTOM, 'helper', null);
          writeFileSync(
            join(
              world.started.paths.getSkillsRootDir(),
              `.canopy-uninstall-${id}.json`,
            ),
            '{}',
          );
          const readFile = realFsp.readFile;
          jest
            .spyOn(realFsp, 'readFile')
            .mockImplementation((file, options) =>
              typeof file === 'string' &&
              basename(file).startsWith('.canopy-uninstall-')
                ? Promise.reject(
                    Object.assign(new Error('i/o'), { code: 'EIO' }),
                  )
                : readFile(file, options),
            );
          if (kind === 'a Collections install') {
            await expectPackageRefused(world, true);
            return;
          }
          const pending: unknown = expect.stringContaining(
            'interrupted uninstall',
          );
          if (kind === 'an uninstall') {
            expect(await remove(world, CUSTOM)).toMatchObject({
              success: false,
              error: pending,
            });
            expect(listed(world)).toContain(`${CUSTOM}/helper`);
            return;
          }
          expect(
            await world.started.store.saveCustomSkill({
              name: 'renamed',
              originalName: 'helper',
              description: 'Helps.',
              body: 'Two.\n',
            }),
          ).toMatchObject({ success: false, error: pending });
          expect(skillText(world, 'renamed')).toBeNull();
        },
      );
    });
  });

  describe('custom save', () => {
    const save = (
      world: World,
    ): Promise<{ success: boolean; error?: string }> =>
      world.started.store
        .saveCustomSkill({
          name: 'renamed',
          originalName: 'helper',
          description: 'Helps.',
          body: 'Two.\n',
        })
        .catch(() => ({ success: false }));
    const swap = (p: string): boolean => p.includes('.canopy-skill-swap-');
    const oldDir = (world: World): string => dirOf(world, CUSTOM, 'helper');

    function expectUndone(next: World): void {
      expect(skillText(next, 'helper')).toBe(ONE('helper'));
      expect(
        existsSync(join(dirOf(next, CUSTOM, 'helper'), 'refs', 'a.md')),
      ).toBe(true);
      expect(linkOf(next, `${CUSTOM}/helper`)).toEqual(LINK);
      expect(linkOf(next, `${CUSTOM}/renamed`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    }
    function expectFinished(next: World): void {
      expect(skillText(next, 'renamed')).toContain('Two.');
      expect(existsSync(oldDir(next))).toBe(false);
      expect(linkOf(next, `${CUSTOM}/renamed`)).toEqual(LINK);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    }

    describe('the folder of a skill', () => {
      const change = (
        world: World,
        extra: Partial<SaveCustomSkillRequest> = {},
      ): Promise<{ success: boolean; error?: string }> =>
        world.started.store.saveCustomSkill({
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
              const content = entry.isSymbolicLink()
                ? `link to ${readlinkSync(file)}`
                : entry.isFile()
                  ? readFileSync(file, 'utf8')
                  : 'folder';
              return [relative(dir, file), content];
            }),
        );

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
        [
          'more files than the list has',
          (dir): void => {
            for (let file = 0; file < 501; file += 1)
              writeFileSync(join(dir, 'refs', `${file}.md`), `${file}\n`);
          },
        ],
      ])(
        'a save with files is refused with %s in it, and a new text and name keep each entry',
        async (_what, add) => {
          const world = newWorld();
          const dir = installed(world, CUSTOM, 'helper', null);
          add(dir);
          const before = treeOf(dir);
          expect(await list(world)).toMatchObject({ truncated: true });
          expect(
            await world.started.store.listSkillFiles(CUSTOM, 'helper'),
          ).toMatchObject({ data: { truncated: true } });
          expect(
            await change(world, { files: await shown(world) }),
          ).toMatchObject({ success: false });
          expect(treeOf(dir)).toEqual(before);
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
      );

      it('a save with files is refused when a hidden file came after the list was read', async () => {
        const world = newWorld();
        const dir = installed(world, CUSTOM, 'helper', null);
        const files = await shown(world);
        writeFileSync(join(dir, '.env'), 'KEY=1\n');
        const before = treeOf(dir);
        expect(await change(world, { files })).toMatchObject({
          success: false,
        });
        expect(treeOf(dir)).toEqual(before);
        expect(leftovers(world)).toEqual([]);
      });

      it.each([
        ['a file', 'refs/a.md'],
        ['a folder', 'refs'],
      ])(
        'a save with files is refused when the main file became a link to %s, and a new text takes the place of the link only',
        async (_what, target) => {
          const world = newWorld();
          const dir = installed(world, CUSTOM, 'helper', null);
          const files = await shown(world);
          rmSync(join(dir, 'SKILL.md'));
          symlinkSync(target, join(dir, 'SKILL.md'));
          const before = treeOf(dir);
          expect(await change(world, { files })).toMatchObject({
            success: false,
          });
          expect(treeOf(dir)).toEqual(before);
          expect(await change(world)).toMatchObject({ success: true });
          const outsideTheLink = Object.fromEntries(
            Object.entries(before).filter(
              ([file]) => !file.startsWith('SKILL.md'),
            ),
          );
          expect(treeOf(dir)).toEqual({
            ...outsideTheLink,
            'SKILL.md': twoIn('helper'),
          });
          expect(readFileSync(join(dir, 'refs', 'a.md'), 'utf8')).toBe('A.\n');
          expect(leftovers(world)).toEqual([]);
        },
      );

      it.each(['skill.md', 'SKILL.md'])(
        'a new text is refused when a folder called %s is in the place of the main file, and the folder keeps its files',
        async (name) => {
          const world = newWorld();
          const dir = installed(world, CUSTOM, 'helper', null);
          rmSync(join(dir, 'SKILL.md'));
          mkdirSync(join(dir, name));
          writeFileSync(join(dir, name, 'notes.md'), 'Notes.\n');
          const before = treeOf(dir);
          expect(await change(world)).toMatchObject({ success: false });
          expect(treeOf(dir)).toEqual(before);
          expect(leftovers(world)).toEqual([]);
        },
      );

      it('the list has all of 500 files beside an empty folder, and says so when there is one more', async () => {
        const world = newWorld();
        const dir = installed(world, CUSTOM, 'helper', null);
        for (let file = 1; file < 500; file += 1)
          writeFileSync(join(dir, 'refs', `${file}.md`), `${file}\n`);
        mkdirSync(join(dir, 'refs', 'empty'));
        const all = await list(world);
        expect(all.truncated).toBe(false);
        expect(all.files).toHaveLength(501);
        writeFileSync(join(dir, 'refs', 'empty', 'b.md'), 'B.\n');
        expect(await list(world)).toMatchObject({ truncated: true });
        rmSync(join(dir, 'refs', 'empty', 'b.md'));
        expect(
          await change(world, { files: [{ path: 'refs/a.md' }] }),
        ).toMatchObject({ success: true });
        expect(treeOf(dir)).toEqual({
          'SKILL.md': twoIn('helper'),
          refs: 'folder',
          'refs/a.md': 'A.\n',
        });
      });

      it('a main file called skill.md gets the new text and keeps its name', async () => {
        const world = newWorld();
        const dir = installed(world, CUSTOM, 'helper', null);
        renameSync(join(dir, 'SKILL.md'), join(dir, 'skill.md'));
        const before = treeOf(dir);
        expect(await list(world)).toMatchObject({ truncated: true });
        expect(
          await change(world, { files: [{ path: 'refs/a.md' }] }),
        ).toMatchObject({ success: false });
        expect(treeOf(dir)).toEqual(before);
        expect(await change(world)).toMatchObject({ success: true });
        expect(treeOf(dir)).toEqual({
          ...before,
          'skill.md': twoIn('helper'),
        });
      });

      it('a save with files adds, takes out and renames files when the list has all of them, also beside a .DS_Store', async () => {
        const world = newWorld();
        const dir = installed(world, CUSTOM, 'helper', null);
        writeFileSync(join(dir, '.DS_Store'), 'Finder');
        mkdirSync(join(dir, 'old'));
        writeFileSync(join(dir, 'old', 'b.md'), 'B.\n');
        expect(await list(world)).toMatchObject({
          files: ['SKILL.md', 'old/b.md', 'refs/a.md'],
          truncated: false,
        });
        expect(await change(world)).toMatchObject({ success: true });
        expect(existsSync(join(dir, '.DS_Store'))).toBe(true);
        expect(
          await change(world, {
            files: [
              { path: 'Refs/A.md' },
              { path: 'docs/c.md', content: 'C.\n' },
            ],
          }),
        ).toMatchObject({ success: true });
        expect(treeOf(dir)).toEqual({
          'SKILL.md': twoIn('helper'),
          Refs: 'folder',
          'Refs/A.md': 'A.\n',
          docs: 'folder',
          'docs/c.md': 'C.\n',
        });
        expect(existsSync(join(dir, '.DS_Store'))).toBe(false);
      });
    });

    it.each<
      [
        string,
        'rename' | 'mkdir',
        (w: World, from: string, to: string) => boolean,
      ]
    >([
      ['the swap folder is made', 'mkdir', (_w, from): boolean => swap(from)],
      [
        'the rename intent is written',
        'rename',
        (_w, _from, to): boolean => to.endsWith('.origin'),
      ],
      [
        'the old copy moves into the swap',
        'rename',
        (w, from): boolean => from === oldDir(w),
      ],
    ])(
      'an exit after %s is undone, and no new copy is left',
      async (_step, method, matches) => {
        const world = newWorld();
        installed(world, CUSTOM);
        exitAfter(
          world,
          method,
          (from, to) => matches(world, from, to),
          'save',
        );
        await save(world);
        expect(world.fired).toEqual(['save']);
        const next = await restart(world);
        expectUndone(next);
        expect(existsSync(dirOf(next, CUSTOM, 'renamed'))).toBe(false);
      },
    );

    it('an exit after the new copy moves in, before the link moves, is undone', async () => {
      const world = newWorld();
      installed(world, CUSTOM);
      exitAfter(
        world,
        'rename',
        (from) => from.includes('.canopy-skill-stage-'),
        'save',
      );
      await save(world);
      expect(world.fired).toEqual(['save']);
      expectUndone(await restart(world));
    });

    it('an exit after the link moves, before the save commits, puts the old copy back and leaves the link with the new one', async () => {
      const world = newWorld();
      installed(world, CUSTOM);
      const links = linksFile(world);
      const realRename = realFs.renameSync;
      jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        realRename(from, to);
        if (world.frozen === undefined && String(to) === links)
          exit(world, 'save');
      });
      await save(world);
      expect(world.fired).toEqual(['save']);
      const next = await restart(world);
      expect(skillText(next, 'helper')).toBe(ONE('helper'));
      expect(
        existsSync(join(dirOf(next, CUSTOM, 'helper'), 'refs', 'a.md')),
      ).toBe(true);
      expect(skillText(next, 'renamed')).toContain('Two.');
      expect(linkOf(next, `${CUSTOM}/renamed`)).toEqual(LINK);
      expect(linkOf(next, `${CUSTOM}/helper`)).toBeUndefined();
      expect(leftovers(next)).toEqual([]);
    });

    it.each<
      [string, (from: string, to: string) => boolean, 'mkdir' | 'rename']
    >([
      [
        'the save commits',
        (from): boolean => from.endsWith('.committed'),
        'mkdir',
      ],
      [
        'the old copy is moved to be deleted',
        (from, to): boolean =>
          swap(from) && to.includes('.canopy-skill-trash-'),
        'rename',
      ],
    ])('an exit after %s is finished', async (_step, matches, method) => {
      const world = newWorld();
      installed(world, CUSTOM);
      exitAfter(world, method, matches, 'save');
      await save(world);
      expect(world.fired).toEqual(['save']);
      expectFinished(await restart(world));
    });

    it('an exit while recovery puts the old copy back resumes into the same folder', async () => {
      const world = newWorld();
      installed(world, CUSTOM);
      exitAfter(world, 'rename', (from) => from === oldDir(world), 'save');
      await save(world);
      const first = await restart(world, (next) =>
        exitAfter(
          next,
          'rename',
          (from, to) => swap(from) && to.startsWith(`${oldDir(next)}/`),
          'restore',
        ),
      );
      expect(first.fired).toEqual(['restore']);
      expectUndone(await restart(first));
    });

    it('a skill with a link at its top comes back after an exit, also when putting it back stops too', async () => {
      const world = newWorld();
      const link = (w: World): string => join(oldDir(w), 'alias.md');
      installed(world, CUSTOM);
      symlinkSync('refs/a.md', link(world));
      exitAfter(world, 'rename', (from) => from === oldDir(world), 'save');
      await save(world);
      const first = await restart(world, (next) =>
        exitAfter(
          next,
          'rename',
          (from, to) => swap(from) && to === link(next),
          'restore',
        ),
      );
      expect(first.fired).toEqual(['restore']);
      const next = await restart(first);
      expectUndone(next);
      expect(realFs.readlinkSync(link(next))).toBe('refs/a.md');
    });
  });
});

describe('hosted Collections fail closed on a pre-send daemon outage (CAN-9913 7.11be)', () => {
  type Health = { isLatched: () => boolean };
  const access = jest.requireMock<typeof DaemonAccessModule>(
    '../../canopy-runtime/electron-daemon-access',
  );
  const route = jest.requireActual<{
    DAEMON_COLLECTION_SHARED_PLATFORMS: Record<string, boolean>;
  }>('../../lib/daemon-collection-shared-route');
  type Payload = {
    kind: string;
    message: string;
    code?: string;
    retry: { kind: string };
  };
  const { CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
    jest.requireActual<{
      CanopyOperationError: new (payload: Payload) => Error & {
        payload: Payload;
      };
      DAEMON_LEASE_REQUIRED_MESSAGE: string;
    }>('@canopy/core-runtime');
  const { CanopyClientError } = jest.requireActual<{
    CanopyClientError: new (payload: Payload) => Error;
  }>('@canopy/core-client');
  const { markUnreachable } = jest.requireActual<{
    markUnreachable: (error: Error, reason: string) => Error;
  }>('../../canopy-runtime/electron-daemon-connection');
  const health = jest
    .requireActual<{
      getElectronDaemonHealth: () => Health;
    }>('../../canopy-runtime/electron-daemon-health')
    .getElectronDaemonHealth();
  const bridge = jest.requireActual<{
    isRemoteBridgeSender: (sender: { id: number }) => boolean;
  }>('../../remote-control/host/bridge-window');
  const accountStore = jest.requireActual<{
    peekCanopyCloudAccountId: () => string | undefined;
  }>('../../lib/canopy-cloud-account-store');
  const paths = jest.requireActual<{ getDataDir: () => string }>(
    '../../lib/paths',
  );
  const { getSharedCollectionForCaller } = jest.requireActual<{
    getSharedCollectionForCaller: (collectionId: string) => Promise<unknown>;
  }>('../../collections/collection-handlers');

  const RAW = JSON.stringify({
    version: 1,
    name: 'Kit',
    description: '',
    items: [],
  });
  const share: SharedCollectionDetail = {
    id: 'remote-k1',
    name: 'Kit',
    description: '',
    contentHash: sha256(RAW),
    itemCounts: { skills: 0, plugins: 0, customSkills: 0 },
    shareScope: 'private',
    owner: { type: 'user', id: 'u1', name: null },
    createdBy: { id: 'u1', name: null, email: null },
    createdAt: AT,
    updatedAt: AT,
    canUpdate: true,
    canDelete: true,
    publicShare: null,
    rawCollection: RAW,
    collection: { version: 1, name: 'Kit', description: '', items: [] },
    customSkills: [],
  };
  const CALLS = [
    ['list', COLLECTIONS_CHANNELS.SHARED_LIST, {}, false],
    ['get', COLLECTIONS_CHANNELS.SHARED_GET, 'remote-k1', false],
    [
      'create',
      COLLECTIONS_CHANNELS.SHARED_CREATE,
      { rawCollection: RAW, shareScope: 'private' },
      true,
    ],
    [
      'update',
      COLLECTIONS_CHANNELS.SHARED_UPDATE,
      { collectionId: 'remote-k1', rawCollection: RAW },
      true,
    ],
    [
      'delete',
      COLLECTIONS_CHANNELS.SHARED_DELETE,
      { collectionId: 'remote-k1' },
      false,
    ],
    [
      'publishToPublic',
      COLLECTIONS_CHANNELS.SHARED_PUBLIC_PUBLISH,
      'remote-k1',
      false,
    ],
    [
      'revokePublic',
      COLLECTIONS_CHANNELS.SHARED_PUBLIC_REVOKE,
      'remote-k1',
      false,
    ],
  ] as const;
  const PLATFORMS = ['darwin', 'linux', 'win32'] as const;
  type Outage =
    | 'latched'
    | 'host_unavailable'
    | 'start_failed'
    | 'connection_lost'
    | 'lease';
  const OUTAGES: readonly Outage[] = [
    'latched',
    'host_unavailable',
    'start_failed',
    'connection_lost',
    'lease',
  ];

  const windowSender = { sender: { id: 41 } };
  const call = (channel: string, body: unknown): Promise<unknown> => {
    const handler = mockIpcHandlers.get(channel);
    if (handler === undefined) throw new Error(`no handler for ${channel}`);
    return handler(windowSender, body);
  };
  const settle = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  const viaRealIpc = async (
    channel: string,
    body: unknown,
  ): Promise<ReturnType<typeof decodeIpcAppError>> => {
    const handler = mockIpcHandlers.get(channel);
    if (handler === undefined) throw new Error(`no handler for ${channel}`);
    jest
      .requireActual<typeof RegisterModule>('../../ipc/register')
      .registerIpcHandler(channel, handler);
    const listener = mockIpcListeners.get(channel);
    if (listener === undefined) throw new Error(`no listener for ${channel}`);
    const rejection = await listener(windowSender, body).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    if (rejection === undefined) throw new Error('expected a rejection');
    return decodeIpcAppError(
      formatIpcLegacyError(channel, `${rejection.name}: ${rejection.message}`),
    );
  };

  const spies: jest.SpyInstance[] = [];
  const platformDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'platform',
  );
  type DaemonCall = jest.Mock<Promise<unknown>, unknown[]>;
  let daemon: { query: DaemonCall; instruction: DaemonCall };
  let session: AbortController;
  let bridged = false;
  let account: string | undefined = 'acct-1';

  const world = (
    platform: (typeof PLATFORMS)[number],
    outage?: Outage,
  ): void => {
    Object.defineProperty(process, 'platform', { value: platform });
    session = new AbortController();
    daemon = {
      query: jest.fn<Promise<unknown>, unknown[]>(),
      instruction: jest.fn<Promise<unknown>, unknown[]>(),
    };
    const client = {
      manifest: { has: (): boolean => true, schemaRevisions: new Map() },
      signal: session.signal,
      ...daemon,
    };
    if (outage === 'connection_lost') {
      session.abort();
      daemon.query.mockRejectedValue(new Error('session closed'));
      daemon.instruction.mockRejectedValue(new Error('session closed'));
    }
    if (outage === 'lease') {
      const lapsed = new CanopyClientError({
        kind: 'not_found',
        message: DAEMON_LEASE_REQUIRED_MESSAGE,
        retry: { kind: 'never' },
      });
      daemon.query.mockRejectedValue(lapsed);
      daemon.instruction.mockRejectedValue(lapsed);
    }
    spies.push(
      jest.spyOn(health, 'isLatched').mockReturnValue(outage === 'latched'),
      jest.spyOn(paths, 'getDataDir').mockReturnValue('/data'),
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccountId')
        .mockImplementation(() => account),
      jest
        .spyOn(bridge, 'isRemoteBridgeSender')
        .mockImplementation(() => bridged),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() =>
          outage === 'host_unavailable'
            ? Promise.reject(new Error('no daemon host'))
            : Promise.resolve({
                authorityId: 'local',
                canonicalDataRoot: '/data',
              }),
        ),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          outage === 'start_failed'
            ? Promise.reject(
                markUnreachable(new Error('dial refused'), 'start_failed'),
              )
            : Promise.resolve({ client, signal: session.signal }),
      } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
    );
  };
  const inProcessAnswers = (): void => {
    request.mockResolvedValue(share);
  };
  const inProcessCalls = (): number =>
    request.mock.calls.length + mockOtherRequests.length;

  beforeEach(() => {
    bridged = false;
    account = 'acct-1';
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    if (platformDescriptor)
      Object.defineProperty(process, 'platform', platformDescriptor);
  });

  describe.each(PLATFORMS)('on %s', (platform) => {
    it('selects the daemon for every share op (win32 included)', () => {
      expect(route.DAEMON_COLLECTION_SHARED_PLATFORMS[platform]).toBe(true);
    });

    describe.each(OUTAGES)('a %s outage', (outage) => {
      it.each(
        outage === 'connection_lost'
          ? CALLS.filter(([op]) => op === 'list' || op === 'get')
          : CALLS,
      )(
        'a window %s refuses as retryable unavailable, with nothing in process',
        async (_op, channel, body, shareResult) => {
          world(platform, outage);
          inProcessAnswers();
          const outcome = await settle(call(channel, body));
          if (shareResult) {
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
          } else {
            const { error } = outcome as { error: unknown };
            expect(error).toBeInstanceOf(CanopyOperationError);
            const { payload } = error as { payload: Payload };
            expect(payload).toMatchObject({
              kind: 'unavailable',
              retry: { kind: 'same_request' },
            });
            expect(payload.code).toBeUndefined();
          }
          expect(inProcessCalls()).toBe(0);
          if (outage !== 'connection_lost' && outage !== 'lease') {
            expect(daemon.query).not.toHaveBeenCalled();
            expect(daemon.instruction).not.toHaveBeenCalled();
          }
        },
      );
    });

    it('a Remote Control bridge sender keeps the in-process fallback', async () => {
      world(platform, 'host_unavailable');
      bridged = true;
      inProcessAnswers();
      await expect(
        call(COLLECTIONS_CHANNELS.SHARED_GET, 'remote-k1'),
      ).resolves.toMatchObject({ id: 'remote-k1' });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('a reachable daemon serves a window read, with nothing in process', async () => {
      world(platform);
      daemon.query.mockResolvedValue(share);
      await expect(
        call(COLLECTIONS_CHANNELS.SHARED_GET, 'remote-k1'),
      ).resolves.toMatchObject({ id: 'remote-k1' });
      expect(daemon.query.mock.calls[0]?.slice(0, 2)).toEqual([
        'core.catalog.collection.shared.get',
        {
          collectionId: 'remote-k1',
          _meta: { expectedCloudAccountId: 'acct-1' },
        },
      ]);
      expect(inProcessCalls()).toBe(0);
    });

    describe.each(OUTAGES)(
      'a %s outage through the real IPC adapter in stable mode',
      (outage) => {
        it.each(
          CALLS.filter(
            ([op, , , shareResult]) =>
              !shareResult &&
              (outage !== 'connection_lost' || op === 'list' || op === 'get'),
          ),
        )(
          'a window %s gets the retryable outage error',
          async (_op, channel, body) => {
            world(platform, outage);
            inProcessAnswers();
            const decoded = await viaRealIpc(channel, body);
            expect(decoded?.appError).toMatchObject({
              code: 'external.service_unavailable',
              kind: 'external',
              recovery: 'try_again',
              copy: { title: "The service didn't respond." },
              detail: { message: 'external.service_unavailable' },
            });
            expect(decoded?.legacy).toMatch(/try again/i);
            expect(decoded?.legacy).not.toMatch(
              /reload|restart|something went wrong|background service/i,
            );
            expect(decoded?.operationFailure).toMatchObject({
              status: 'unavailable',
              retry: { kind: 'same_request' },
            });
            expect(decoded?.operationFailure).not.toHaveProperty('code');
            expect(inProcessCalls()).toBe(0);
          },
        );
      },
    );

    it("a daemon's own failure still reads as unexpected through the real IPC adapter", async () => {
      world(platform);
      daemon.query.mockRejectedValue(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'The daemon could not read the share.',
          retry: { kind: 'same_request' },
        }),
      );
      const decoded = await viaRealIpc(
        COLLECTIONS_CHANNELS.SHARED_GET,
        'remote-k1',
      );
      expect(decoded?.appError).toMatchObject({ code: 'app.unexpected' });
      expect(inProcessCalls()).toBe(0);
    });

    describe.each(OUTAGES)(
      'a %s outage on the access read under a ready write session',
      (outage) => {
        const breakNestedRead = (): (() => boolean) => {
          if (outage === 'latched') {
            const latched = jest
              .spyOn(health, 'isLatched')
              .mockReturnValueOnce(false)
              .mockReturnValue(true);
            return () => latched.mock.calls.length === 2;
          }
          if (outage === 'host_unavailable') {
            const host = jest
              .spyOn(access, 'getElectronDaemonFilesContext')
              .mockImplementationOnce(() =>
                Promise.resolve({
                  authorityId: 'local',
                  canonicalDataRoot: '/data',
                }),
              )
              .mockImplementation(() =>
                Promise.reject(new Error('no daemon host')),
              );
            return () => host.mock.calls.length === 2;
          }
          if (outage === 'start_failed') {
            const ready = access.getElectronDaemonConnections();
            let dials = 0;
            jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
              get: (...args: Parameters<typeof ready.get>) =>
                dials++ === 0
                  ? ready.get(...args)
                  : Promise.reject(
                      markUnreachable(
                        new Error('dial refused'),
                        'start_failed',
                      ),
                    ),
            } as unknown as ReturnType<
              typeof access.getElectronDaemonConnections
            >);
            return () => dials === 2;
          }
          if (outage === 'connection_lost') {
            session.abort();
            daemon.query.mockRejectedValue(new Error('session closed'));
          } else {
            daemon.query.mockRejectedValue(
              new CanopyClientError({
                kind: 'not_found',
                message: DAEMON_LEASE_REQUIRED_MESSAGE,
                retry: { kind: 'never' },
              }),
            );
          }
          return () =>
            daemon.query.mock.calls.length === 1 &&
            daemon.query.mock.calls[0]?.[0] ===
              'core.catalog.collection.shared.get';
        };

        it.each([
          [
            'create (installed source)',
            COLLECTIONS_CHANNELS.SHARED_CREATE,
            {
              sourceCollectionId: 'local-k1',
              rawCollection: RAW,
              shareScope: 'private',
            },
            true,
          ],
          [
            'update',
            COLLECTIONS_CHANNELS.SHARED_UPDATE,
            { collectionId: 'remote-k1', rawCollection: RAW },
            true,
          ],
          ...CALLS.filter(
            ([op]) =>
              op === 'delete' ||
              op === 'publishToPublic' ||
              op === 'revokePublic',
          ),
        ] as const)(
          'a window %s refuses, sending no write and nothing in process',
          async (_op, channel, body, shareResult) => {
            mockResourceContextOn = true;
            world(platform);
            spies.push(
              jest
                .spyOn(
                  jest.requireActual<{
                    readCanopyCloudAccountWithStatus: () => Promise<unknown>;
                  }>('../../lib/canopy-cloud-account-store'),
                  'readCanopyCloudAccountWithStatus',
                )
                .mockResolvedValue({
                  status: 'ok',
                  entry: { account: { id: 'acct-1' } },
                }),
              jest
                .spyOn(
                  jest.requireActual<typeof ReceiptsModule>(
                    '../../lib/resource-install-receipts',
                  ),
                  'createResourceInstallReceiptsStore',
                )
                .mockReturnValue({
                  findLocal: (family: string, localId: string) =>
                    Promise.resolve(
                      family === 'collections' && localId === 'local-k1'
                        ? {
                            accountId: 'acct-1',
                            receipt: {
                              family: 'collections',
                              remoteId: 'remote-k1',
                              shareScope: 'private',
                              ownerContext: { kind: 'personal' },
                              hash: share.contentHash,
                              authorizedAt: AT,
                              localResourceIds: ['local-k1'],
                            },
                          }
                        : undefined,
                    ),
                } as unknown as ReturnType<
                  typeof ReceiptsModule.createResourceInstallReceiptsStore
                >),
            );
            const reachedNestedRead = breakNestedRead();
            inProcessAnswers();
            const outcome = await settle(call(channel, body));
            if (shareResult) {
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
            } else {
              const { error } = outcome as { error: unknown };
              expect(error).toBeInstanceOf(CanopyOperationError);
              const { payload } = error as { payload: Payload };
              expect(payload).toMatchObject({
                kind: 'unavailable',
                retry: { kind: 'same_request' },
              });
              expect(payload.code).toBeUndefined();
            }
            expect(reachedNestedRead()).toBe(true);
            expect(daemon.instruction).not.toHaveBeenCalled();
            expect(inProcessCalls()).toBe(0);
          },
        );
      },
    );

    describe('concurrent window and fallback lists', () => {
      const cloud = jest.requireMock<typeof CloudClientModule>(
        '../../canopy-cloud/client',
      );
      const page = {
        status: 'fresh' as const,
        body: { collections: [share] },
        etag: '"e1"',
      };
      const ticks = async (): Promise<void> => {
        for (let i = 0; i < 20; i += 1)
          await new Promise((resolve) => setImmediate(resolve));
      };
      let conditional: jest.SpyInstance;
      let epoch = 0;
      beforeEach(() => {
        epoch += 1;
        mockResourceContextOn = true;
        world(platform);
        conditional = jest.spyOn(cloud, 'requestCanopyCloudJsonConditional');
        spies.push(
          conditional,
          jest
            .spyOn(
              jest.requireMock<{
                assertResourceContextSnapshot: () => Promise<void>;
              }>('../../lib/resource-context'),
              'assertResourceContextSnapshot',
            )
            .mockResolvedValue(undefined),
          jest
            .spyOn(
              jest.requireActual<{
                getWorkspaceContextService: () => unknown;
              }>('../../lib/workspace-context-service'),
              'getWorkspaceContextService',
            )
            .mockReturnValue({
              accountEpoch: () => epoch,
              getState: () => ({ context: { kind: 'personal' } }),
              personalOrganizationId: () => null,
            }),
        );
      });
      const list = (asBridge: boolean): Promise<unknown> => {
        bridged = asBridge;
        const listed = settle(call(COLLECTIONS_CHANNELS.SHARED_LIST, {}));
        bridged = false;
        return listed;
      };
      const expectRefused = (outcome: unknown): void => {
        const { error } = outcome as { error: unknown };
        expect(error).toBeInstanceOf(CanopyOperationError);
        expect((error as { payload: Payload }).payload).toMatchObject({
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        });
      };

      it('a window list never joins a fallback list in flight', async () => {
        jest
          .spyOn(access, 'getElectronDaemonFilesContext')
          .mockImplementation(() =>
            Promise.reject(new Error('no daemon host')),
          );
        let answer: (value: unknown) => void = () => undefined;
        conditional.mockImplementation(
          () => new Promise((resolve) => (answer = resolve)),
        );
        const fallback = list(true);
        await ticks();
        expect(conditional).toHaveBeenCalledTimes(1);
        const window = list(false);
        await ticks();
        answer(page);
        expect(await fallback).toMatchObject({
          value: { collections: [{ id: 'remote-k1' }] },
        });
        expectRefused(await window);
        expect(conditional).toHaveBeenCalledTimes(1);
        expect(request).not.toHaveBeenCalled();
      });

      it('a fallback list never joins a window list in flight', async () => {
        const lapsed = new CanopyClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        });
        let lapse: (error: unknown) => void = () => undefined;
        daemon.query
          .mockImplementationOnce(
            () => new Promise((_resolve, reject) => (lapse = reject)),
          )
          .mockRejectedValue(lapsed);
        conditional.mockResolvedValue(page);
        const window = list(false);
        await ticks();
        expect(daemon.query).toHaveBeenCalledTimes(1);
        const fallback = list(true);
        await ticks();
        lapse(lapsed);
        expectRefused(await window);
        expect(await fallback).toMatchObject({
          value: { collections: [{ id: 'remote-k1' }] },
        });
        expect(daemon.query).toHaveBeenCalledTimes(2);
        expect(conditional).toHaveBeenCalledTimes(1);
      });

      const daemonPage = {
        collections: [{ ...share, id: 'remote-d1' }],
        etag: '"d1"',
      };
      const lapsed = (): Error =>
        new CanopyClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        });
      const answered = (id: string): object => ({
        value: { collections: [{ id }] },
      });
      const soon = (listed: Promise<unknown>): Promise<unknown> =>
        Promise.race([listed, ticks().then(() => 'pending')]);

      it('a fallback list in flight and a window list read together, each answered by its own read', async () => {
        let answerWindow: (value: unknown) => void = () => undefined;
        let answerFallback: (value: unknown) => void = () => undefined;
        daemon.query
          .mockRejectedValueOnce(lapsed())
          .mockImplementationOnce(
            () => new Promise((resolve) => (answerWindow = resolve)),
          );
        conditional.mockImplementation(
          () => new Promise((resolve) => (answerFallback = resolve)),
        );
        const fallback = list(true);
        await ticks();
        expect(conditional).toHaveBeenCalledTimes(1);
        const window = list(false);
        await ticks();
        expect(daemon.query).toHaveBeenCalledTimes(2);
        answerWindow(daemonPage);
        expect(await soon(window)).toMatchObject(answered('remote-d1'));
        answerFallback(page);
        expect(await soon(fallback)).toMatchObject(answered('remote-k1'));
        expect(request).not.toHaveBeenCalled();
      });

      it('a window list in flight and a fallback list read together, each answered by its own read', async () => {
        let answerWindow: (value: unknown) => void = () => undefined;
        let answerFallback: (value: unknown) => void = () => undefined;
        daemon.query
          .mockImplementationOnce(
            () => new Promise((resolve) => (answerWindow = resolve)),
          )
          .mockRejectedValueOnce(lapsed());
        conditional.mockImplementation(
          () => new Promise((resolve) => (answerFallback = resolve)),
        );
        const window = list(false);
        await ticks();
        expect(daemon.query).toHaveBeenCalledTimes(1);
        const fallback = list(true);
        await ticks();
        expect(conditional).toHaveBeenCalledTimes(1);
        answerFallback(page);
        expect(await soon(fallback)).toMatchObject(answered('remote-k1'));
        answerWindow(daemonPage);
        expect(await soon(window)).toMatchObject(answered('remote-d1'));
      });

      it('a fallback list that never settles never blocks a window list', async () => {
        daemon.query
          .mockRejectedValueOnce(lapsed())
          .mockResolvedValueOnce(daemonPage);
        conditional.mockImplementation(() => new Promise(() => undefined));
        void list(true);
        await ticks();
        expect(await soon(list(false))).toMatchObject(answered('remote-d1'));
      });

      it('a window list that never settles never blocks a fallback list', async () => {
        daemon.query
          .mockImplementationOnce(() => new Promise(() => undefined))
          .mockRejectedValueOnce(lapsed());
        conditional.mockResolvedValue(page);
        void list(false);
        await ticks();
        expect(await soon(list(true))).toMatchObject(answered('remote-k1'));
      });

      const unanswered = (
        _op: unknown,
        _params: unknown,
        options: unknown,
      ): Promise<unknown> =>
        new Promise((_resolve, reject) =>
          (options as { signal: AbortSignal }).signal.addEventListener(
            'abort',
            () => reject(new Error('cancelled')),
          ),
        );

      it.each([
        ['window', false],
        ['fallback', true],
      ] as const)(
        'a %s list the daemon never answers settles at its deadline and frees its lane',
        async (_policy, asBridge) => {
          const deadline = new AbortController();
          spies.push(
            jest
              .spyOn(AbortSignal, 'timeout')
              .mockReturnValueOnce(deadline.signal),
          );
          daemon.query
            .mockImplementationOnce(unanswered)
            .mockResolvedValueOnce(daemonPage);
          conditional.mockResolvedValue(page);
          const stuck = list(asBridge);
          expect(await soon(stuck)).toBe('pending');
          deadline.abort();
          const settled = await soon(stuck);
          if (asBridge) expect(settled).toMatchObject(answered('remote-k1'));
          else expectRefused(settled);
          expect(await soon(list(asBridge))).toMatchObject(
            answered('remote-d1'),
          );
        },
      );
    });
  });

  it('App Advisor (a direct caller) keeps the in-process fallback', async () => {
    world('linux', 'latched');
    inProcessAnswers();
    await expect(
      getSharedCollectionForCaller('remote-k1'),
    ).resolves.toMatchObject({ id: 'remote-k1' });
    await expect(
      createSharedCollectionForCaller({
        rawCollection: RAW,
        shareScope: 'private',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('an OS the daemon is not selected on keeps the in-process fallback', async () => {
    world('win32', 'latched');
    route.DAEMON_COLLECTION_SHARED_PLATFORMS['win32'] = false;
    try {
      inProcessAnswers();
      await expect(
        call(COLLECTIONS_CHANNELS.SHARED_GET, 'remote-k1'),
      ).resolves.toMatchObject({ id: 'remote-k1' });
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      route.DAEMON_COLLECTION_SHARED_PLATFORMS['win32'] = true;
    }
  });

  it('a signed-out app keeps the in-process path, sending the daemon nothing', async () => {
    world('darwin');
    account = undefined;
    inProcessAnswers();
    await expect(
      call(COLLECTIONS_CHANNELS.SHARED_GET, 'remote-k1'),
    ).resolves.toMatchObject({ id: 'remote-k1' });
    expect(daemon.query).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("the daemon's typed accountMismatch refusal keeps the in-process path", async () => {
    world('linux');
    daemon.query.mockRejectedValue(
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.catalog.collection.shared.accountMismatch',
        message: 'Another account.',
        retry: { kind: 'never' },
      }),
    );
    inProcessAnswers();
    await expect(
      call(COLLECTIONS_CHANNELS.SHARED_GET, 'remote-k1'),
    ).resolves.toMatchObject({ id: 'remote-k1' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('a write the daemon may have sent is never run again in process, nor reported as an outage', async () => {
    world('win32');
    daemon.instruction.mockRejectedValue(
      new CanopyClientError({
        kind: 'internal',
        message: 'The write may have landed.',
        retry: { kind: 'never' },
      }),
    );
    inProcessAnswers();
    const { error } = (await settle(
      call(COLLECTIONS_CHANNELS.SHARED_DELETE, { collectionId: 'remote-k1' }),
    )) as { error: unknown };
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(CanopyOperationError);
    expect(daemon.instruction).toHaveBeenCalledTimes(1);
    expect(inProcessCalls()).toBe(0);
  });
});
