/**
 * CAN-7226: sharing a single skill never uploads SKILL.md text that looks
 * like it holds a secret. `createSharedSkill` and `updateSharedSkill` in the
 * skill cloud client are what the share dialog's IPC handlers and the
 * `skills.share` agent action send through; they refuse before sending any
 * request, with a message naming the skill, file and rule, never the secret,
 * even when the secret sits in the skill's name. The publish flow carries
 * SKILL.md in its package, so it refuses before the package commit. An
 * update that resends the stored text unchanged, or makes it private, isn't a
 * new share and still goes through, as on the server.
 *
 * Sharing a collection does the same for each inline custom skill:
 * `createSharedCollection` and `updateSharedCollection` in the collection
 * cloud client, which the share dialog, the Collections tab, Remote Control
 * and App Advisor all reach through the collection handlers, refuse before
 * any read or request, so a refused share or update makes no network call.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CatalogHostRefusedError } from '@canopy/core-runtime/node/catalog';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import { buildSharedCollectionPayload } from '@canopy/desktop-shared/collections/shared-collection-payload';
import type { CollectionConfig } from '@canopy/desktop-shared/types/collections';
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
import {
  CloudCopyConsentStore,
  type CloudCopyConsent,
} from '../cloud-copy-consents';

// Every other cloud request a collection share could make is recorded, so a
// refusal can show it made none at all.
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
// Off unless a case turns it on: with it on, an update reads the stored
// share before its PUT, and a refusal must come before that read too.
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
jest.mock('../resource-lanes', () => ({
  ...jest.requireActual<object>('../resource-lanes'),
  skillResourceContextEnabled: (): boolean => false,
}));
jest.mock('../skill-service', () => ({
  writeSkillRemoteMetadata: (): Promise<void> => Promise.resolve(),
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
jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
}));
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: IpcHandler): void => {
    mockIpcHandlers.set(channel, handler);
  },
}));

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
import { SkillSecretDetectedError } from '../../sharing/share-operation-result';
import {
  publishSkillToCloud,
  type KeepInStepDeps,
  type KeepInStepOutcome,
  type PublishSkillDeps,
} from '../publish-skill-to-cloud';
import type * as PublishSkillModule from '../publish-skill-to-cloud';

// Built at runtime so no secret-shaped literal is committed.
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
  return handler({}, body);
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
  // The sentinel reaches no main-process log line on any path.
  expect(mockWarnings.join('\n')).not.toContain(SENTINEL);
});

describe('desktop single-skill share refuses secret-looking text before upload (CAN-7226)', () => {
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
        // The same stored text reaching a team that may not own it is a share.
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
    // The person sees a rename ask, never the name or a placeholder for it.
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
  it('the client refuses a skill holding a bare npm token before any request (CAN-7475)', async () => {
    const npmToken = `np${'m'}_${'Q'.repeat(36)}`;
    const error: unknown = await createSharedSkill({
      rawSkill: `---\nname: deploy-helper\ndescription: Deploys.\n---\nPublish with ${npmToken}.\n`,
      shareScope: 'private',
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      name: 'SkillSecretDetectedError',
      kind: 'unavailable',
      stage: 'access',
      message: MESSAGE.replace('a GitHub token', 'an npm token'),
    });
    expect(JSON.stringify(error)).not.toContain(npmToken);
    expect(mockWarnings.join('\n')).not.toContain(npmToken);
    expect(request).not.toHaveBeenCalled();
  });

  it("still shares a skill that only names npm's own variables, with one request (CAN-7475)", async () => {
    const rawSkill =
      '---\nname: deploy-helper\ndescription: Deploys.\n---\nSet npm_config_registry, then run npm publish.\n';
    request.mockResolvedValue(detail(rawSkill));
    await expect(
      invoke(SKILLS_CHANNELS.SHARED_CREATE, {
        rawSkill,
        shareScope: 'private',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('publishing a skill to the cloud (core.catalog.entry.publish) refuses a secret-looking SKILL.md before its package uploads (CAN-7226)', () => {
  const ENTRY = 'skill:custom:app/helper';
  // Each trips only the shared profile: the package check lets it through,
  // so before this the package commit carried it to the cloud.
  const SHARED_ONLY = [
    [
      'a credential variable',
      `---\nname: helper\n---\nRun with NPM_TOKEN=npm_${'x'.repeat(8)} set.\n`,
    ],
    [
      'a password in a URL',
      '---\nname: helper\n---\nConnect to postgres://admin:pw@db/app.\n',
    ],
  ] as const;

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

  it.each(SHARED_ONLY)(
    'refuses SKILL.md holding %s with no package upload and no request',
    async (label, rawSkill) => {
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
      // Its own refusal, so core shows the skill, file and rule.
      expect(error).toMatchObject({ refusal: 'publish-secret-detected' });
      const cause = error instanceof Error ? error.cause : undefined;
      expect(cause instanceof Error && cause.message).toBe(
        `The skill "helper" looks like it contains a secret (${label} in SKILL.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`,
      );
      expect(commits).toEqual([]);
      expect(creates).toEqual([]);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it('maps a custom skill the package carries that looks like it holds a secret to its own refusal', async () => {
    const { deps, creates } = publishFakes(PLACEHOLDER_SKILL);
    // The upload's own check refuses a dependency skill; that's a secret
    // refusal naming it, never an unreachable cloud.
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
  it('refuses a SKILL.md holding a bare npm token with no package upload and no request (CAN-7475)', async () => {
    const npmToken = `np${'m'}_${'Q'.repeat(36)}`;
    const { deps, commits, creates } = publishFakes(
      `---\nname: helper\n---\nPublish with ${npmToken}.\n`,
    );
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
      'The skill "helper" looks like it contains a secret (an npm token in SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
    );
    expect(JSON.stringify(error)).not.toContain(npmToken);
    expect(commits).toEqual([]);
    expect(creates).toEqual([]);
    expect(request).not.toHaveBeenCalled();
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
      // The advisor's own read of the current share carries no skill text.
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

  it('the client refuses an inline custom skill holding a bare npm token, with zero requests (CAN-7475)', async () => {
    const npmToken = `np${'m'}_${'Q'.repeat(36)}`;
    const error = await caught(
      createSharedCollection({
        sourceCollectionId: 'local-c1',
        rawCollection: RAW_COLLECTION,
        customSkills: skills(
          `---\nname: deploy-helper\ndescription: Deploys.\n---\nPublish with ${npmToken}.\n`,
        ),
        shareScope: 'private',
      }),
    );
    expect(error).toBeInstanceOf(SkillSecretDetectedError);
    expect(error).toMatchObject({
      kind: 'unavailable',
      stage: 'access',
      message: COLLECTION_MESSAGE.replace('a GitHub token', 'an npm token'),
    });
    expect(JSON.stringify(error)).not.toContain(npmToken);
    expect(consoleLines.join('\n')).not.toContain(npmToken);
    expectNoRequest();
  });
});

/**
 * CAN-7733: an exit at any step of publishing a skill to the cloud leaves a
 * state the next publish or cloud chat send finishes, never a link stuck at
 * an old version, another package overwritten, or a wider consent than the
 * person last gave. Here because this file already drives publishSkillToCloud
 * with injected deps. The cloud is faked, as the external boundary; consents
 * are the real store on a temporary skills root, so write order is evidence.
 * The link store stays an in-memory map: its writer is the skill service,
 * which this file mocks for the CAN-7226 cases. A fresh module load stands
 * for a restart (it drops queued link writes).
 */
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
    /** The analysed package's resources; the twin rows add a Codex copy. */
    resources: PipelinePackageManifestV1['resources'];
    /** The package each update named as the one it replaces. */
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

  // The cloud error class the latest fresh module sees, so instanceof holds.
  let CloudError: ClientModule['CanopyCloudClientError'];
  const restarted = (): PublishModule => {
    let loaded: PublishModule | undefined;
    jest.isolateModules(() => {
      loaded = jest.requireActual<PublishModule>('../publish-skill-to-cloud');
      CloudError = jest.requireMock<ClientModule>(
        '../../canopy-cloud/client',
      ).CanopyCloudClientError;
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

  /** The package a selection commits to: its digest names the selection. */
  const digestFor = (selected: readonly string[]): string =>
    `pp:v1:${selected.length > 0 ? selected.join(',') : 'none'}`;
  type Resource = PipelinePackageManifestV1['resources'][number];
  /** A skill packaged for one provider; same root and kind make twins. */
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
  /** The cloud's summary of a package: it lists the selection it names. */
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

  /** Linked to remote-1 at `raw`, with a kept-in-step consent for `selected`. */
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
          // Another publish of the same SKILL.md attaches its package just
          // after this read.
          world.fired.push('packageRace');
          world.exitAt = undefined;
          world.copy = { ...read, package: packageOf(digestFor(['res-r'])) };
        }
        return Promise.resolve(read);
      },
      createSharedSkill: (createRequest) => {
        // Content-addressed: the same text answers with the same row; any
        // other text is a new row with its own id.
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
      // Async, as the real writers are: an exit rejects, never throws in place.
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
    // Another desktop, or a publish meanwhile, put the same SKILL.md there
    // with another package.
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
      // An interrupted update left this text and package in the cloud.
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
    // Its link write is queued; the next send waits for it to land.
    await mod.keepCloudSkillsInStep([], {}, depsFor(linked));
    await new Promise((resolve) => setImmediate(resolve));
    expect(linked.link?.contentHash).toBe(sha256(V2));
  });

  it('a send whose consent predates a narrower publish of the same text keeps that narrower package', async () => {
    // The send read the consent before a publish dropped the optional file
    // and put the same SKILL.md in the cloud without it.
    const linked = linkedWorld(V1, ['res-r']);
    linked.copy = copyOf(V2, 'remote-1', digestFor([]));
    linked.raw = V2;
    await keepInStep(restarted(), linked);
    expect(linked.commits.flat()).not.toContain('res-r');
    expect(linked.copy.package?.digest).toBe(digestFor([]));
  });

  it('a send after a narrower publish from elsewhere never reattaches the file it removed', async () => {
    // Another desktop republished the same SKILL.md without the optional file.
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
    // The cloud lists res-s, but neither copy of the res-r pair.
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
      // The person edits SKILL.md again, and a cloud chat send keeps it in step.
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
    // The wider package landed; the consent still names the earlier one.
    expect(linked.copy?.package?.digest).toBe(digestFor(['res-r']));
    expect(consentOf(linked)?.selectedOptionalResourceIds).toEqual([]);
    linked.raw = V3;
    linked.commits.length = 0;
    await keepInStep(restarted(), linked);
    // Fails closed: nothing outside the earlier consent goes up.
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
    // Not the new folder's, so the skill still offers "Update in cloud".
    expect(consentOf(linked)?.sourceFingerprint).toBe('folder-0');
  });
});
