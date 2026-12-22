/**
 * CAN-7226: the skill share dialog commits a skill's capability package,
 * which carries its SKILL.md, before it creates or updates the shared skill.
 * The package check lets through text that only the stricter shared check
 * catches (a credential variable, a password in a URL), so the commit itself
 * checks the analyzed SKILL.md and refuses before any upload request. This
 * drives the real skills:package-analyze and skills:package-commit handlers
 * over the real skill store on the isolated test data root; only IPC
 * registration, Electron's window lookup, the cloud capability check and
 * HTTP are replaced.
 *
 * A cloud copy of a skill or plugin (CAN-6176) withholds a supporting file
 * that looks like it holds a secret, now by the shared check too, and refuses
 * a SKILL.md or plugin.json that does, since leaving either out would ship a
 * broken copy: the real analyzer, over real folders.
 */
import type * as PipelinePackageService from '../../pipelines/pipeline-package-service';
import type * as ResourceLanes from '../../pipelines/resource-lanes';
import type * as InvocableInventoryDaemonHelper from '../../__tests__/helpers/invocable-inventory-daemon';
import type * as PackageAnalysisDaemonHelper from '../../__tests__/helpers/package-analysis-daemon';
import type * as PackageAnalysisRoute from '../../lib/daemon-package-analysis-route';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  analyzeCapabilityPackage,
  subjectCapabilityRequests,
} from '@canopy/desktop-shared/node';
import type {
  InvocableInventoryCache,
  InvocableInventoryEntry,
} from '@canopy/execution-engine/types/invocable-inventory';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import {
  CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
  type PipelinePackageManifestV1,
  type PipelinePackageResource,
} from '@canopy/protocol/pipelines';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import {
  findPackageFileCredentialRule,
  findSharedMemberFileCredentialRule,
  scanSharedSkillForSecrets,
  sharedSkillSecretRuleLabel,
} from '@canopy/protocol/skills';
import {
  encodeSharedContainerDefinitionDocument,
  validateSharedContainerDefinitionDocument,
} from '@canopy/protocol/shared-containers';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import type { HostBridge } from '../../remote-control/host/bridge-window';
import { RemoteHostSession } from '../../remote-control/host/host-session';
import { RemoteUploadStore } from '../../remote-control/host/uploads';
import { RpcPeer } from '../../remote-control/transport/rpc-peer';
import {
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../../remote-control/remote-protocol';
import { InMemoryRelayHub } from '../../remote-control/__tests__/in-memory-relay';
import {
  createTestDevice,
  openControlSession,
} from '../../remote-control/__tests__/session-pair';

import type * as InProcessCollectionStore from '../../collections/__tests__/in-process-collection-store';
import type * as InProcessSkillWriteRoute from './in-process-skill-write-route';
import type * as CollectionStorePaths from '../../lib/paths';

// CAN-9911 T02: the collection store is the core daemon's; without a daemon
// socket here, its exports run the daemon's own store in process.
jest.mock('../../collections/collection-store', () =>
  jest
    .requireActual<
      typeof InProcessCollectionStore
    >('../../collections/__tests__/in-process-collection-store')
    .inProcessCollectionStoreModule(() =>
      jest
        .requireActual<typeof CollectionStorePaths>('../../lib/paths')
        .getDataDir(),
    ),
);

// CAN-9911: the `<data>/skills` writer is core-daemon's; without a daemon
// socket here, its route exports run core-runtime's store in process.
jest.mock('../../lib/daemon-skill-write-route', () =>
  jest
    .requireActual<
      typeof InProcessSkillWriteRoute
    >('./in-process-skill-write-route')
    .inProcessSkillWriteRouteModule(),
);

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const mockIpcHandlers = new Map<string, IpcHandler>();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: IpcHandler): void => {
    mockIpcHandlers.set(channel, handler);
  },
}));
jest.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: (): unknown[] => [],
    fromWebContents: (): null => null,
  },
}));
// Electron main routes the invocable inventory to core-daemon (CAN-9911);
// jest has no daemon, so the daemon's own module serves it in process.
jest.mock('../../lib/daemon-invocable-inventory-route', () =>
  jest
    .requireActual<
      typeof InvocableInventoryDaemonHelper
    >('../../__tests__/helpers/invocable-inventory-daemon')
    .inProcessInvocableInventoryRoute(),
);
// Electron main routes the package analysis registry to core-daemon (CAN-9911);
// jest has no daemon, so the daemon's own registry serves it in process.
jest.mock('../../lib/daemon-package-analysis-route', () =>
  jest
    .requireActual<
      typeof PackageAnalysisDaemonHelper
    >('../../__tests__/helpers/package-analysis-daemon')
    .inProcessPackageAnalysisRoute(),
);
jest.mock('../../canopy-cloud/client', () => ({
  ...jest.requireActual<object>('../../canopy-cloud/client'),
  assertCanopyCloudCapability: (): Promise<void> => Promise.resolve(),
  resolveCanopyCloudCredentialContext: (): Promise<unknown> =>
    Promise.resolve({
      baseUrl: 'https://cloud.example.test',
      apiKey: 'key-1',
      account: {
        id: 'acct-1',
        name: 'Account',
        email: 'acct@example.test',
        role: 'DEVELOPER',
      },
    }),
}));

jest.setTimeout(60_000);

const requests: string[] = [];

const ENV_SKILL = `---\nname: deploy-env\ndescription: Deploys.\n---\nRun with NPM_TOKEN=npm_${'x'.repeat(8)} set.\n`;
const URL_SKILL =
  '---\nname: deploy-db\ndescription: Deploys.\n---\nConnect to postgres://admin:pw@db/app.\n';
const PLACEHOLDER_SKILL =
  '---\nname: deploy-placeholder\ndescription: Deploys.\n---\nSet api_key: ${{ secrets.API_KEY }}\n';
// A bare npm token trips the token rule alone (CAN-7475); npm's own
// variables do not.
const NPM_TOKEN = `np${'m'}_${'T'.repeat(36)}`;
const NPM_SKILL = `---\nname: deploy-npm\ndescription: Publishes.\n---\nPublish with ${NPM_TOKEN}.\n`;
const NPM_CONFIG_SKILL =
  '---\nname: deploy-npm-config\ndescription: Publishes.\n---\nSet npm_config_registry, run npm publish, then print npm_package_version.\n';
// Code that assigns identifiers ending in Token, as a skill's script does: no
// credential, so its share goes ahead (CAN-7614).
const CODE_SKILL =
  "---\nname: deploy-code\ndescription: Deploys.\n---\n```js\nconst authToken = randomBytes(32).toString('base64url');\nconst packageScriptToken = packageManagerCommandPattern.test(command);\n```\n";
const KEEP_STEP_SKILL =
  '---\nname: keep-step\ndescription: Keeps notes.\n---\nRead notes.md.\n';
// A share over Remote Control (CAN-7476): a clean file named after a token
// sits beside it, and its body names a token-shaped invocation.
const RC_FILE_TOKEN = `gh${'p'}_${'R'.repeat(30)}`;
const RC_INVOCATION = `/sk-${'R'.repeat(24)}`;
const RC_SKILL = `---\nname: rc-notes\ndescription: Takes notes.\n---\nWhen done, run ${RC_INVOCATION}.\n`;
const SKILLS: Record<string, string> = {
  'rc-notes': RC_SKILL,
  'deploy-env': ENV_SKILL,
  'deploy-db': URL_SKILL,
  'deploy-placeholder': PLACEHOLDER_SKILL,
  'deploy-npm': NPM_SKILL,
  'deploy-npm-config': NPM_CONFIG_SKILL,
  'deploy-code': CODE_SKILL,
  'keep-step': KEEP_STEP_SKILL,
};

/**
 * Every analysis in this file runs through here: the analysis must never
 * change anything its caller passed in, since a confirmed retry reuses the
 * same input (CAN-7476).
 */
async function analyzeUnchanged(
  input: Parameters<typeof analyzeCapabilityPackage>[0],
): ReturnType<typeof analyzeCapabilityPackage> {
  const before = JSON.stringify(input);
  const analysis = await analyzeCapabilityPackage(input);
  expect(JSON.stringify(input)).toBe(before);
  return analysis;
}

function invoke(channel: string, body: object): Promise<unknown> {
  const handler = mockIpcHandlers.get(channel);
  if (handler === undefined) throw new Error(`no handler for ${channel}`);
  return handler({ sender: {} }, body);
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !(key in value))
    throw new Error(`missing ${key}`);
  return (value as Record<string, unknown>)[key];
}

/**
 * A share's analysis reads the skill with the shared check (CAN-7476), so a
 * secret-holding SKILL.md already blocks there, with the message the commit
 * gives; the commit still refuses it.
 */
async function analyzeAndCommit(
  skillName: string,
  rawSkill: string,
  refusal?: string,
): Promise<unknown> {
  const summary = await invoke(SKILLS_CHANNELS.PACKAGE_ANALYZE, {
    sourceId: 'custom:app',
    skillName,
    rawSkill,
  });
  if (refusal === undefined) expect(field(summary, 'state')).toBe('ready');
  else
    expect(summary).toMatchObject({
      state: 'blocked',
      blockers: [{ code: 'SUSPECTED_SECRET', message: refusal }],
    });
  return invoke(SKILLS_CHANNELS.PACKAGE_COMMIT, {
    analysisId: field(summary, 'analysisId'),
  });
}

beforeAll(async () => {
  // Written before the first analysis, which loads the skill inventory.
  const { writeRawSkill } = await import('../skill-service');
  for (const [skillName, rawSkill] of Object.entries(SKILLS))
    await writeRawSkill({ skillName, rawSkill });
  const { getSkillDir } = await import('../paths');
  writeFileSync(
    join(getSkillDir('custom:app', 'keep-step'), 'notes.md'),
    'Background.\n',
  );
  writeFileSync(
    join(getSkillDir('custom:app', 'rc-notes'), `${RC_FILE_TOKEN}.txt`),
    'Plain notes.\n',
  );
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input: RequestInfo | URL): Promise<Response> => {
      requests.push(String(input instanceof Request ? input.url : input));
      return Promise.resolve(new Response('{}', { status: 503 }));
    });
  const { registerSkillHandlers } = await import('../skill-handlers');
  registerSkillHandlers();
  const { registerCollectionHandlers } =
    await import('../../collections/collection-handlers');
  registerCollectionHandlers();
});
beforeEach(() => {
  requests.length = 0;
});

describe('committing a skill package refuses a secret-looking SKILL.md before any upload (CAN-7226)', () => {
  it.each([
    ['deploy-env', 'a credential variable', ENV_SKILL],
    ['deploy-db', 'a password in a URL', URL_SKILL],
  ])(
    '%s: SKILL.md holding %s blocks the share and sends no request',
    async (skillName, label, rawSkill) => {
      // The package check passes it; only the shared check catches it.
      expect(
        findPackageFileCredentialRule(new TextEncoder().encode(rawSkill)),
      ).toBeNull();
      expect(
        scanSharedSkillForSecrets({
          skillName,
          files: [{ path: 'SKILL.md', text: rawSkill }],
        }),
      ).not.toBeNull();

      const message = `The skill "${skillName}" looks like it contains a secret (${label} in SKILL.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;
      const result = await analyzeAndCommit(skillName, rawSkill, message);
      // A blocked share analysis fails as a dependency review, carrying the
      // refusal (CAN-7476).
      expect(result).toMatchObject({
        ok: false,
        failure: { kind: 'dependency-review', stage: 'prepare', message },
      });
      expect(requests).toEqual([]);
    },
  );

  it('still commits the package of a SKILL.md that only names a placeholder', async () => {
    const result = await analyzeAndCommit(
      'deploy-placeholder',
      PLACEHOLDER_SKILL,
    );
    // Past the check the upload starts; this cloud refuses it.
    expect(requests.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toMatchObject({ failure: { kind: 'unavailable' } });
  });
});

describe('committing a skill package lets code that names a token through (CAN-7614)', () => {
  it('commits a SKILL.md whose script assigns identifiers ending in Token', async () => {
    const result = await analyzeAndCommit('deploy-code', CODE_SKILL);
    // Past the check the upload starts; this cloud refuses it.
    expect(requests.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toMatchObject({
      failure: { kind: 'dependency-review' },
    });
  });
});

describe('committing a skill package refuses a SKILL.md holding a bare npm token before any upload (CAN-7475)', () => {
  it('blocks the share, naming the rule only, and sends no request', async () => {
    const message =
      'The skill "deploy-npm" looks like it contains a secret (an npm token in SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';
    const result = await analyzeAndCommit('deploy-npm', NPM_SKILL, message);
    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'dependency-review', stage: 'prepare', message },
    });
    expect(requests).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(NPM_TOKEN);
  });

  it("still commits a SKILL.md that only uses npm and npm's own variables", async () => {
    const result = await analyzeAndCommit(
      'deploy-npm-config',
      NPM_CONFIG_SKILL,
    );
    // Past the check the upload starts; this cloud refuses it.
    expect(requests.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toMatchObject({ failure: { kind: 'unavailable' } });
  });
});

describe('committing a collection package refuses a custom skill whose SKILL.md looks like it holds a secret (CAN-7226)', () => {
  async function analyzeAndCommitCollection(
    name: string,
    skillNames: readonly string[],
    refusal?: string,
  ): Promise<unknown> {
    const saved = await invoke(COLLECTIONS_CHANNELS.SAVE_COLLECTION, {
      name,
      description: `${name} kit`,
      skills: skillNames.map((skillName) => ({
        sourceId: 'custom:app',
        skillName,
      })),
      plugins: [],
      mcpServers: [],
    });
    const summary = await invoke(COLLECTIONS_CHANNELS.PACKAGE_ANALYZE, {
      collectionId: field(saved, 'id'),
      rawCollection: JSON.stringify({
        version: 1,
        name,
        description: `${name} kit`,
        items: [],
      }),
    });
    // A share's analysis already blocks a secret-holding skill (CAN-7476).
    if (refusal === undefined) expect(field(summary, 'state')).toBe('ready');
    else
      expect(summary).toMatchObject({
        state: 'blocked',
        blockers: [{ code: 'SUSPECTED_SECRET', message: refusal }],
      });
    return invoke(COLLECTIONS_CHANNELS.PACKAGE_COMMIT, {
      analysisId: field(summary, 'analysisId'),
    });
  }

  it('refuses a collection with one clean and one secret-holding custom skill, naming that skill, with no request', async () => {
    const message = `The skill "deploy-env" looks like it contains a secret (a credential variable in SKILL.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;
    const result = await analyzeAndCommitCollection(
      'Deploy kit',
      ['deploy-placeholder', 'deploy-env'],
      message,
    );
    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'dependency-review', stage: 'prepare', message },
    });
    expect(JSON.stringify(result)).not.toContain(`npm_${'x'.repeat(8)}`);
    expect(requests).toEqual([]);
  });

  it('a package reply lost after handoff leaves the collection not shared and retryable (CAN-9911)', async () => {
    // The renderer creates or updates the collection only after this receipt,
    // so a lost reply means that write never started. The route keeps the
    // package upload's own uncertainty in its details.
    const route = jest.requireMock<typeof PackageAnalysisRoute>(
      '../../lib/daemon-package-analysis-route',
    );
    const lostReply = new CanopyOperationError({
      kind: 'unavailable',
      message:
        "The app's background service disconnected while uploading the package. Check whether it already landed before trying again.",
      details: { writeSent: true },
      retry: { kind: 'never' },
    });
    const spy = jest
      .spyOn(route, 'commitPackageAnalysisInDaemon')
      .mockRejectedValueOnce(lostReply);
    try {
      const result = await invoke(COLLECTIONS_CHANNELS.PACKAGE_COMMIT, {
        analysisId: 'analysis-lost-reply',
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: 'connection',
          stage: 'commit',
          commitState: 'not-committed',
          retryable: true,
        },
      });
      expect(lostReply.payload.details).toEqual({ writeSent: true });
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['no custom skills', []],
    ['a custom skill that only names a placeholder', ['deploy-placeholder']],
  ])('still commits a collection with %s', async (_case, skillNames) => {
    const result = await analyzeAndCommitCollection(
      `Kit ${skillNames.length}`,
      skillNames,
    );
    // Past the check the upload starts; this cloud refuses it.
    expect(requests.length).toBeGreaterThan(0);
    expect(result).not.toMatchObject({ failure: { kind: 'unavailable' } });
  });
});

/**
 * Every desktop package upload, from any share or publish surface, ends in
 * commitCapabilityPackageUpload, which checks each custom skill's SKILL.md
 * before the prepare request. The table builds the package each surface
 * sends, with a custom skill beside that surface's own resource; the guard
 * below proves each surface's path reaches the function and that nothing
 * else starts an upload.
 */
describe('every package upload refuses a custom skill whose SKILL.md looks like it holds a secret (CAN-7226)', () => {
  const sha = (bytes: Uint8Array): string =>
    createHash('sha256').update(bytes).digest('hex');

  function skillResource(
    skillName: string,
    bytes: Uint8Array,
  ): PipelinePackageResource {
    return {
      id: `skill-${skillName}`,
      installedItemRef: { kind: 'skill', sourceId: 'custom:app', skillName },
      kind: 'standalone_skill',
      displayName: `/${skillName}`,
      sourceLabel: 'Custom',
      sourceVisibility: 'local',
      invocationKeys: [`/${skillName}`],
      dependencyResourceIds: [],
      trees: (['claude', 'codex'] as const).map((provider) => ({
        provider,
        runtimeKind: 'standalone_skill',
        rootName: skillName,
        entries: [
          {
            path: 'SKILL.md',
            sha256: sha(bytes),
            size: bytes.length,
            mode: 'read',
          },
        ],
      })),
    };
  }

  function definitionResource(
    kind: PipelinePackageResource['kind'],
    bytes: Uint8Array,
  ): PipelinePackageResource {
    return {
      id: `definition-${kind}`,
      kind,
      displayName: kind,
      sourceLabel: 'Custom',
      sourceVisibility: 'local',
      invocationKeys: [],
      dependencyResourceIds: [],
      trees: [
        {
          provider: 'claude',
          runtimeKind: 'plugin_fragment',
          rootName: kind,
          entries: [
            {
              path: 'definition.json',
              sha256: sha(bytes),
              size: bytes.length,
              mode: 'read',
            },
          ],
        },
      ],
    };
  }

  // The resources each surface's package carries beside its custom skills.
  const SURFACES: ReadonlyArray<
    readonly [string, readonly PipelinePackageResource['kind'][]]
  > = [
    ['skill', []],
    ['collection', []],
    ['agent', ['agent_definition']],
    ['chat project', []],
    ['pipeline', ['pipeline_definition']],
    ['automation', ['automation_definition']],
    ['shared container', ['hook_definition']],
  ];

  function packageFor(
    kinds: readonly PipelinePackageResource['kind'][],
    skills: ReadonlyArray<readonly [string, string]>,
  ): {
    manifest: PipelinePackageManifestV1;
    readBlob: (sha256: string) => Uint8Array;
  } {
    const blobs = new Map<string, Uint8Array>();
    const add = (text: string): Uint8Array => {
      const bytes = new TextEncoder().encode(text);
      blobs.set(sha(bytes), bytes);
      return bytes;
    };
    const resources = [
      ...kinds.map((kind) => definitionResource(kind, add('{}'))),
      ...skills.map(([name, text]) => skillResource(name, add(text))),
    ];
    return {
      manifest: {
        version: 1,
        pipelineContentHash: 'a'.repeat(64),
        resources,
        bindings: [],
        environmentRequirements: [],
        totalFiles: resources.length,
        totalBytes: [...blobs.values()].reduce((n, b) => n + b.length, 0),
      },
      readBlob: (digest) => {
        const bytes = blobs.get(digest);
        if (bytes === undefined) throw new Error('missing blob');
        return bytes;
      },
    };
  }

  async function upload(
    kinds: readonly PipelinePackageResource['kind'][],
    skills: ReadonlyArray<readonly [string, string]>,
  ): Promise<unknown> {
    const { commitCapabilityPackageUpload } =
      await import('../../pipelines/pipeline-package-service');
    const { manifest, readBlob } = packageFor(kinds, skills);
    return commitCapabilityPackageUpload(manifest, readBlob).then(
      () => undefined,
      (caught: unknown) => caught,
    );
  }

  it.each(SURFACES)(
    '%s: a dirty custom SKILL.md is refused with no request',
    async (_surface, kinds) => {
      const error = await upload(kinds, [
        ['deploy-placeholder', PLACEHOLDER_SKILL],
        ['deploy-env', ENV_SKILL],
      ]);
      expect(error).toMatchObject({
        name: 'SkillSecretDetectedError',
        kind: 'unavailable',
        stage: 'prepare',
        message: `The skill "deploy-env" looks like it contains a secret (a credential variable in SKILL.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`,
      });
      expect(requests).toEqual([]);
    },
  );

  it.each(SURFACES)(
    '%s: a carried skill whose name looks like a secret is refused without naming it',
    async (_surface, kinds) => {
      const secretName = `deploy gh${'p'}_${'N'.repeat(30)}`;
      const error = await upload(kinds, [
        [secretName, '---\nname: deploy\n---\nDeploy.\n'],
      ]);
      expect(error).toMatchObject({
        name: 'SkillSecretDetectedError',
        message:
          'A skill it uses has a name that looks like it contains a secret (a GitHub token). Rename that skill, then share again.',
      });
      expect(JSON.stringify(error)).not.toContain(secretName);
      expect(requests).toEqual([]);
    },
  );

  it.each(SURFACES)(
    '%s: a secret-looking name is checked even when its SKILL.md bytes match a clean skill',
    async (_surface, kinds) => {
      const secretName = `deploy gh${'p'}_${'D'.repeat(30)}`;
      const error = await upload(kinds, [
        ['deploy-placeholder', PLACEHOLDER_SKILL],
        [secretName, PLACEHOLDER_SKILL],
      ]);
      expect(error).toMatchObject({
        name: 'SkillSecretDetectedError',
        message:
          'A skill it uses has a name that looks like it contains a secret (a GitHub token). Rename that skill, then share again.',
      });
      expect(JSON.stringify(error)).not.toContain(secretName);
      expect(requests).toEqual([]);
    },
  );

  it('checks provider twins of one skill (same name, same bytes) once', async () => {
    const { commitCapabilityPackageUpload } =
      await import('../../pipelines/pipeline-package-service');
    const { manifest, readBlob } = packageFor(
      [],
      [['deploy-placeholder', PLACEHOLDER_SKILL]],
    );
    // The resource carries a claude and a codex tree with the same SKILL.md.
    expect(manifest.resources[0]?.trees).toHaveLength(2);
    const skillSha = manifest.resources[0]?.trees[0]?.entries[0]?.sha256;
    let scansBeforeRequest = 0;
    const counted = (digest: string): Uint8Array => {
      if (digest === skillSha && requests.length === 0) scansBeforeRequest += 1;
      return readBlob(digest);
    };
    await commitCapabilityPackageUpload(manifest, counted).then(
      () => undefined,
      () => undefined,
    );
    expect(scansBeforeRequest).toBe(1);
    // Past the check the upload starts.
    expect(requests.length).toBeGreaterThan(0);
  });

  it('checks both names when two skills in one package carry identical SKILL.md bytes', async () => {
    const { commitCapabilityPackageUpload } =
      await import('../../pipelines/pipeline-package-service');
    const secretName = `deploy gh${'p'}_${'F'.repeat(30)}`;
    const { manifest, readBlob } = packageFor(
      [],
      [
        ['deploy-placeholder', PLACEHOLDER_SKILL],
        [secretName, PLACEHOLDER_SKILL],
      ],
    );
    const skillSha = manifest.resources[0]?.trees[0]?.entries[0]?.sha256;
    // Same bytes in both resources, each with a claude and a codex tree.
    expect(manifest.resources[1]?.trees[0]?.entries[0]?.sha256).toBe(skillSha);
    let scansBeforeRequest = 0;
    const counted = (digest: string): Uint8Array => {
      if (digest === skillSha && requests.length === 0) scansBeforeRequest += 1;
      return readBlob(digest);
    };
    const error = await commitCapabilityPackageUpload(manifest, counted).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ name: 'SkillSecretDetectedError' });
    expect(JSON.stringify(error)).not.toContain(secretName);
    // One scan per name: the clean one, then the secret one; twins once each.
    expect(scansBeforeRequest).toBe(2);
    expect(requests).toEqual([]);
  });

  it('checks a carried skill name even without a SKILL.md entry', async () => {
    const { commitCapabilityPackageUpload } =
      await import('../../pipelines/pipeline-package-service');
    const secretName = `deploy gh${'p'}_${'E'.repeat(30)}`;
    const { manifest, readBlob } = packageFor([], [[secretName, 'unused']]);
    const nameOnly: PipelinePackageManifestV1 = {
      ...manifest,
      resources: manifest.resources.map((resource) => ({
        ...resource,
        trees: resource.trees.map((tree) => ({
          ...tree,
          entries: tree.entries.map((entry) => ({
            ...entry,
            path: 'notes.md',
          })),
        })),
      })),
    };
    const error = await commitCapabilityPackageUpload(nameOnly, readBlob).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ name: 'SkillSecretDetectedError' });
    expect(JSON.stringify(error)).not.toContain(secretName);
    expect(requests).toEqual([]);
  });

  it.each(SURFACES)(
    '%s: a placeholder-only custom SKILL.md still starts its upload',
    async (_surface, kinds) => {
      const error = await upload(kinds, [
        ['deploy-placeholder', PLACEHOLDER_SKILL],
      ]);
      expect(error).not.toMatchObject({ name: 'SkillSecretDetectedError' });
      expect(requests.length).toBeGreaterThan(0);
    },
  );

  it('guard: every surface reaches commitCapabilityPackageUpload, the one place that starts an upload', () => {
    const root = join(__dirname, '..', '..');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name === '__tests__' || name === 'node_modules') continue;
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(root);
    const callers = (pattern: RegExp): string[] =>
      files
        .filter((file) => pattern.test(readFileSync(file, 'utf8')))
        .map((file) => relative(root, file).split('\\').join('/'))
        .sort();
    // A new upload path must reach the checked function, not start its own.
    expect(callers(/(?<!function )\bpreparePipelinePackageUpload\(/)).toEqual([
      'pipelines/pipeline-package-service.ts',
    ]);
    expect(callers(/(?<!function )\bcommitCapabilityPackageUpload\(/)).toEqual([
      'pipelines/pipeline-package-service.ts',
    ]);
    const service = readFileSync(
      join(root, 'pipelines', 'pipeline-package-service.ts'),
      'utf8',
    );
    const body = service.slice(
      service.indexOf('export async function commitCapabilityPackageUpload('),
    );
    // The check runs before the first request.
    expect(
      body.indexOf('await assertCustomSkillsHoldNoSecret('),
    ).toBeGreaterThan(0);
    expect(body.indexOf('await assertCustomSkillsHoldNoSecret(')).toBeLessThan(
      body.indexOf('preparePipelinePackageUpload('),
    );
  });
});

describe('a cloud copy withholds a supporting file and refuses a SKILL.md or plugin.json that looks like it holds a secret (CAN-7226)', () => {
  // Built at runtime so no secret-shaped literal is committed. Each trips
  // only the shared check: the package check lets it through.
  const NPM_SENTINEL = `npm_${'Q'.repeat(12)}`;
  const URL_SENTINEL = `pw${'Z'.repeat(12)}`;
  const SHARED_ONLY = [
    ['a credential variable', `Run with NPM_TOKEN=${NPM_SENTINEL} set.\n`],
    [
      'a password in a URL',
      `Connect to postgres://admin:${URL_SENTINEL}@db/app.\n`,
    ],
  ] as const;
  const CLEAN_SKILL = (name: string): string =>
    `---\nname: ${name}\ndescription: Helps.\n---\nFollow guide.md.\n`;
  const PLACEHOLDER_NOTE = 'Run with NPM_TOKEN=${{ secrets.NPM_TOKEN }} set.\n';

  type Analysis = Awaited<ReturnType<typeof analyzeCapabilityPackage>>;
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });
  function folder(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'cloud-copy-secret-'));
    roots.push(root);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }
  const NOT_IGNORED = {
    gitIgnored: (): Promise<{
      isIgnored: (absolutePath: string) => boolean;
      checked: true;
    }> => Promise.resolve({ isIgnored: () => false, checked: true }),
  };
  function analyseSkill(
    root: string,
    skillName: string,
    cloudCopy: boolean,
  ): Promise<Analysis> {
    return analyzeUnchanged({
      rawContent: readFileSync(join(root, skillName, 'SKILL.md'), 'utf8'),
      ...(cloudCopy ? { cloudCopy: NOT_IGNORED } : {}),
      invocableInventory: {
        version: 6,
        builtAt: '2026-11-11T00:00:00.000Z',
        entries: [
          {
            id: 'e1',
            provider: 'claude',
            kind: 'skill',
            name: skillName,
            displayName: skillName,
            description: '',
            insertText: `/${skillName}`,
            invocationKey: skillName,
            enableRef: { kind: 'skill', sourceId: 'custom:app', skillName },
          },
        ],
      },
      capabilityInventoryEntryIdsByKey: {
        [`skill:custom:app:${skillName}`]: ['e1'],
      },
      sourceByInventoryEntryId: {
        e1: {
          sourceRoot: root,
          memberPath: join(root, skillName),
          sourceVisibility: 'local',
          runtimeKind: 'standalone_skill',
          rootName: skillName,
        },
      },
      requests: [
        {
          key: `skill:custom:app:${skillName}`,
          provider: 'claude',
          required: true,
          bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
        },
      ],
    });
  }
  function analysePlugin(
    root: string,
    cloudCopy: boolean,
    skillName = 'notes',
    skillPath = `skills/${skillName}`,
  ): Promise<Analysis> {
    const enableRef = {
      kind: 'plugin',
      marketplaceId: 'local-tools',
      pluginName: 'notes',
    } as const;
    const members = [
      { kind: 'plugin_skill', name: skillName, path: skillPath },
      {
        kind: 'plugin_command',
        name: 'summarise',
        path: 'commands/summarise.md',
      },
    ] as const;
    return analyzeUnchanged({
      rawContent: 'plugin:local-tools:notes',
      ...(cloudCopy ? { cloudCopy: NOT_IGNORED } : {}),
      invocableInventory: {
        version: 6,
        builtAt: '2026-11-11T00:00:00.000Z',
        entries: members.map(
          (member, index): InvocableInventoryEntry => ({
            id: `e${index}`,
            provider: 'claude',
            kind: member.kind,
            name: member.name,
            displayName: member.name,
            description: '',
            insertText: `/notes:${member.name}`,
            invocationKey: `notes:${member.name}`,
            enableRef,
          }),
        ),
      },
      capabilityInventoryEntryIdsByKey: {
        'plugin:local-tools:notes': members.map((_, index) => `e${index}`),
      },
      sourceByInventoryEntryId: Object.fromEntries(
        members.map((member, index) => [
          `e${index}`,
          {
            sourceRoot: root,
            memberPath: join(root, member.path),
            sourceVisibility: 'local',
            runtimeKind: 'plugin_fragment',
            rootName: 'notes',
          } as const,
        ]),
      ),
      requests: [
        {
          key: 'plugin:local-tools:notes',
          provider: 'claude',
          required: true,
          bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
        },
      ],
    });
  }
  const packaged = (analysis: Analysis): string[] =>
    (analysis.summary.manifest?.resources ?? [])
      .flatMap((resource) =>
        resource.trees.flatMap((tree) =>
          tree.entries.map((entry) => `${tree.rootName}/${entry.path}`),
        ),
      )
      .sort();
  const withheld = (analysis: Analysis): string[] =>
    (analysis.summary.withheldMemberFiles ?? []).map(
      (file) => `${file.relativePath}:${file.reason}`,
    );
  const secretBlockers = (analysis: Analysis): unknown[] =>
    analysis.summary.blockers.filter(
      (blocker) => blocker.code === 'SUSPECTED_SECRET',
    );
  const expectNoSentinel = (analysis: Analysis): void => {
    const text = [
      JSON.stringify(analysis.summary),
      ...[...analysis.blobs.values()].map((bytes) =>
        Buffer.from(bytes).toString('utf8'),
      ),
    ].join('\n');
    expect(text).not.toContain(NPM_SENTINEL);
    expect(text).not.toContain(URL_SENTINEL);
  };
  const sharedOnly = (text: string): void => {
    expect(findPackageFileCredentialRule(new TextEncoder().encode(text))).toBe(
      null,
    );
    expect(
      scanSharedSkillForSecrets({
        skillName: 'helper',
        files: [{ path: 'notes.md', text }],
      }),
    ).not.toBeNull();
  };

  it.each(SHARED_ONLY)(
    'a skill copy withholds a supporting file holding %s and copies the rest, and a share blocks on it, naming the skill, file and rule',
    async (label, secret) => {
      sharedOnly(secret);
      const root = folder({
        'helper/SKILL.md': CLEAN_SKILL('helper'),
        'helper/guide.md': 'Steps.\n',
        'helper/notes.md': secret,
      });
      const copy = await analyseSkill(root, 'helper', true);
      expect(copy.summary.state).toBe('ready');
      expect(withheld(copy)).toEqual(['notes.md:suspected_secret']);
      expect(packaged(copy)).toContain('helper/guide.md');
      expect(packaged(copy)).not.toContain('helper/notes.md');
      expectNoSentinel(copy);
      // A share reads it with the shared check too and blocks rather than
      // leave it out (CAN-7476).
      const share = await analyseSkill(root, 'helper', false);
      expect(share.summary.state).toBe('blocked');
      expect(secretBlockers(share)).toEqual([
        {
          code: 'SUSPECTED_SECRET',
          message: `The skill "helper" looks like it contains a secret (${label} in notes.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`,
          occurrences: [],
          subject: 'notes.md',
          relativePath: 'notes.md',
        },
      ]);
      expect(withheld(share)).toEqual([]);
      expectNoSentinel(share);
    },
  );

  it.each(SHARED_ONLY)(
    'a skill copy refuses a SKILL.md holding %s, naming the skill, file and rule',
    async (label, secret) => {
      const root = folder({
        'helper/SKILL.md': `${CLEAN_SKILL('helper')}${secret}`,
      });
      const copy = await analyseSkill(root, 'helper', true);
      const message = `The skill "helper" looks like it contains a secret (${label} in SKILL.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;
      expect(copy.summary.state).toBe('blocked');
      expect(secretBlockers(copy)).toEqual([
        expect.objectContaining({ message }),
      ]);
      expect(copy.secretRefusal).toBe(message);
      expect(withheld(copy)).toEqual([]);
      expectNoSentinel(copy);
    },
  );

  it('a skill copy never names a skill whose name looks like a secret', async () => {
    const name = `gh${'p'}_${'Q'.repeat(30)}`;
    const root = folder({ [`${name}/SKILL.md`]: CLEAN_SKILL('helper') });
    const copy = await analyseSkill(root, name, true);
    expect(copy.summary.state).toBe('blocked');
    expect(copy.secretRefusal).toBe(
      "This skill's name looks like it contains a secret (a GitHub token). Rename the skill, then share again.",
    );
    expect(JSON.stringify(copy.summary.blockers)).not.toContain(name);
  });

  it('a skill copy never shows a withheld file whose own name looks like a secret, in the summary, the withheld list or the consent facts', async () => {
    const token = `gh${'p'}_${'Q'.repeat(30)}`;
    const root = folder({
      'helper/SKILL.md': CLEAN_SKILL('helper'),
      'helper/guide.md': 'Steps.\n',
      [`helper/${token}.txt`]: SHARED_ONLY[0][1],
    });
    const copy = await analyseSkill(root, 'helper', true);
    expect(copy.summary.state).toBe('ready');
    expect(withheld(copy)).toEqual(['[redacted path]:suspected_secret']);
    expect(packaged(copy)).toContain('helper/guide.md');
    expect(JSON.stringify(copy.summary)).not.toContain(token);
    const { consentFactsOf } =
      await import('../../pipelines/pipeline-package-service');
    expect(JSON.stringify(consentFactsOf(copy.summary, []))).not.toContain(
      token,
    );
    expectNoSentinel(copy);
  });

  // A name that is a secret only as written (its percent escapes read as
  // spaces hide it) or only when spaced is never shown either (CAN-7627).
  it.each([
    ['only as written', 'pwd=%53%65%63%72%65%74'],
    ['only when spaced', `done%0Agh${'p'}_${'V'.repeat(30)}`],
  ])(
    'a skill copy never shows a withheld file whose own name is a secret %s',
    async (_which, name) => {
      const root = folder({
        'helper/SKILL.md': CLEAN_SKILL('helper'),
        'helper/guide.md': 'Steps.\n',
        [`helper/${name}.txt`]: SHARED_ONLY[0][1],
      });
      const copy = await analyseSkill(root, 'helper', true);
      expect(withheld(copy)).toEqual(['[redacted path]:suspected_secret']);
      expect(packaged(copy)).toContain('helper/guide.md');
      expect(JSON.stringify(copy.summary)).not.toContain(name);
      const { consentFactsOf } =
        await import('../../pipelines/pipeline-package-service');
      expect(JSON.stringify(consentFactsOf(copy.summary, []))).not.toContain(
        name,
      );
      expectNoSentinel(copy);
    },
  );

  it('a skill copy still packages a supporting file that only names a placeholder', async () => {
    const root = folder({
      'helper/SKILL.md': CLEAN_SKILL('helper'),
      'helper/notes.md': PLACEHOLDER_NOTE,
    });
    const copy = await analyseSkill(root, 'helper', true);
    expect(copy.summary.state).toBe('ready');
    expect(withheld(copy)).toEqual([]);
    expect(packaged(copy)).toContain('helper/notes.md');
  });

  const PLUGIN = (files: Record<string, string> = {}): string =>
    folder({
      '.claude-plugin/plugin.json': `${JSON.stringify({ name: 'notes', description: 'Notes.' })}\n`,
      'skills/notes/SKILL.md': CLEAN_SKILL('notes'),
      'skills/notes/reference.md': 'Background.\n',
      'commands/summarise.md': 'Summarise the notes.\n',
      ...files,
    });

  it.each(SHARED_ONLY)(
    'a plugin copy withholds a supporting file holding %s and copies the rest',
    async (_label, secret) => {
      const copy = await analysePlugin(
        PLUGIN({ 'skills/notes/reference.md': secret }),
        true,
      );
      expect(copy.summary.state).toBe('ready');
      expect(withheld(copy)).toEqual([
        'skills/notes/reference.md:suspected_secret',
      ]);
      expect(packaged(copy)).toContain('notes/skills/notes/SKILL.md');
      expect(packaged(copy)).not.toContain('notes/skills/notes/reference.md');
      expectNoSentinel(copy);
    },
  );

  it("a plugin copy refuses a skill whose SKILL.md holds a password in a URL, naming the plugin's skill and file", async () => {
    const copy = await analysePlugin(
      PLUGIN({
        'skills/notes/SKILL.md': `${CLEAN_SKILL('notes')}${SHARED_ONLY[1][1]}`,
      }),
      true,
    );
    const message =
      'The skill "notes" looks like it contains a secret (a password in a URL in skills/notes/SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';
    expect(copy.summary.state).toBe('blocked');
    expect(secretBlockers(copy)).toEqual([
      expect.objectContaining({ message }),
    ]);
    expect(copy.secretRefusal).toBe(message);
    expect(withheld(copy)).toEqual([]);
    expectNoSentinel(copy);
  });

  it('a plugin copy refuses a plugin.json that looks like it holds a secret, naming the plugin and file', async () => {
    const copy = await analysePlugin(
      PLUGIN({
        '.claude-plugin/plugin.json': `${JSON.stringify({ name: 'notes', description: `Set NPM_TOKEN=${NPM_SENTINEL} first.` })}\n`,
      }),
      true,
    );
    const message =
      'The plugin "notes" looks like it contains a secret (a credential variable in .claude-plugin/plugin.json). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';
    expect(copy.summary.state).toBe('blocked');
    expect(secretBlockers(copy)).toEqual([
      expect.objectContaining({ message }),
    ]);
    expect(copy.secretRefusal).toBe(message);
    expect(withheld(copy)).toEqual([]);
    expectNoSentinel(copy);
  });

  it("a plugin copy never shows a skill folder whose name looks like a secret, in the message or the blocker's path", async () => {
    const token = `gh${'p'}_${'Q'.repeat(30)}`;
    const copy = await analysePlugin(
      PLUGIN({
        [`skills/${token}/SKILL.md`]: `${CLEAN_SKILL('notes')}${SHARED_ONLY[1][1]}`,
      }),
      true,
      token,
    );
    expect(copy.summary.state).toBe('blocked');
    expect(secretBlockers(copy)).toEqual([
      expect.objectContaining({
        subject: '[redacted path]',
        relativePath: '[redacted path]',
        message:
          'A skill it uses has a name that looks like it contains a secret (a GitHub token). Rename that skill, then share again.',
      }),
      // The skill's name also reaches the manifest, so the final check
      // redacts it there and blocks too (CAN-7476).
      expect.objectContaining({ subject: '[redacted name]' }),
    ]);
    expect(JSON.stringify(copy.summary)).not.toContain(token);
    expect(copy.secretRefusal).not.toContain(token);
  });

  it('a plugin copy refusing an authorization header in plugin.json asks to drop the value, not for a placeholder', async () => {
    const copy = await analysePlugin(
      PLUGIN({
        '.claude-plugin/plugin.json': `${JSON.stringify({ name: 'notes', description: 'Send Authorization: Bearer \${{ secrets.API_TOKEN }} with each call.' })}\n`,
      }),
      true,
    );
    expect(copy.secretRefusal).toBe(
      'The plugin "notes" looks like it contains a secret (an authorization header in .claude-plugin/plugin.json). Remove the header line, or say which header to send without writing its value, then share again.',
    );
  });

  it('a plugin copy leaves out a clean file whose own name looks like a secret, and its name goes nowhere', async () => {
    const token = `gh${'p'}_${'Q'.repeat(30)}`;
    const copy = await analysePlugin(
      PLUGIN({ [`skills/notes/${token}.txt`]: 'Plain notes.\n' }),
      true,
    );
    expect(copy.summary.state).toBe('ready');
    expect(withheld(copy)).toEqual(['[redacted path]:suspected_secret']);
    expect(packaged(copy)).toContain('notes/skills/notes/reference.md');
    expect(packaged(copy).some((file) => file.includes(token))).toBe(false);
    expect(JSON.stringify(copy.summary)).not.toContain(token);
    expect(JSON.stringify(copy.summary.manifest)).not.toContain(token);
    const { consentFactsOf } =
      await import('../../pipelines/pipeline-package-service');
    expect(JSON.stringify(consentFactsOf(copy.summary, []))).not.toContain(
      token,
    );
    // Its content never became a blob either.
    for (const bytes of copy.blobs.values())
      expect(Buffer.from(bytes).toString('utf8')).not.toBe('Plain notes.\n');
  });

  it('a plugin copy refuses a plugin.json whose credential is hidden behind JSON escapes, scanning the manifest it would upload', async () => {
    // Written by hand: `\/` decodes to `/`, so the uploaded manifest holds
    // the URL with its password.
    const copy = await analysePlugin(
      PLUGIN({
        '.claude-plugin/plugin.json': `{"name":"notes","description":"Store them at postgres:\\/\\/admin:${URL_SENTINEL}@db\\/app."}\n`,
      }),
      true,
    );
    expect(copy.summary.state).toBe('blocked');
    expect(copy.secretRefusal).toBe(
      'The plugin "notes" looks like it contains a secret (a password in a URL in .claude-plugin/plugin.json). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
    );
    expectNoSentinel(copy);
  });

  it('a plugin copy refuses, and a share blocks, a plugin.json whose token is hidden behind a \\u escape, scanning the manifest it would upload', async () => {
    const token = `gh${'p'}_${'Q'.repeat(30)}`;
    // Written by hand: `p` decodes to `p`, so neither check sees a
    // token in the source text, but the uploaded manifest holds it.
    const source = `{"name":"notes","description":"Deploy with gh\\u0070_${'Q'.repeat(30)}."}\n`;
    expect(
      findPackageFileCredentialRule(new TextEncoder().encode(source)),
    ).toBe(null);
    expect(
      scanSharedSkillForSecrets({
        skillName: 'notes',
        files: [{ path: 'plugin.json', text: source }],
      }),
    ).toBeNull();
    const root = PLUGIN({ '.claude-plugin/plugin.json': source });
    const copy = await analysePlugin(root, true);
    expect(copy.summary.state).toBe('blocked');
    expect(copy.secretRefusal).toBe(
      'The plugin "notes" looks like it contains a secret (a GitHub token in .claude-plugin/plugin.json). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
    );
    const share = await analysePlugin(root, false);
    expect(share.summary.state).toBe('blocked');
    expect(secretBlockers(share)).toEqual([
      expect.objectContaining({ relativePath: '.claude-plugin/plugin.json' }),
    ]);
    for (const analysis of [copy, share])
      for (const bytes of analysis.blobs.values())
        expect(Buffer.from(bytes).toString('utf8')).not.toContain(token);
  });

  it('a plugin copy withholds a supporting JSON file whose credential is hidden behind JSON escapes', async () => {
    const copy = await analysePlugin(
      PLUGIN({
        'skills/notes/config.json': `{"database":"postgres:\\/\\/admin:${URL_SENTINEL}@db\\/app"}\n`,
      }),
      true,
    );
    expect(withheld(copy)).toEqual([
      'skills/notes/config.json:suspected_secret',
    ]);
    expect(copy.summary.state).toBe('ready');
    expect(packaged(copy)).toContain('notes/skills/notes/reference.md');
    expect(packaged(copy)).not.toContain('notes/skills/notes/config.json');
    expectNoSentinel(copy);
  });

  const NUMERIC_SENTINEL = '7'.repeat(12);
  const expectNowhere = async (
    analysis: Analysis,
    needle: string,
  ): Promise<void> => {
    const { consentFactsOf } =
      await import('../../pipelines/pipeline-package-service');
    expect(JSON.stringify(analysis.summary)).not.toContain(needle);
    expect(JSON.stringify(consentFactsOf(analysis.summary, []))).not.toContain(
      needle,
    );
    for (const bytes of analysis.blobs.values())
      expect(Buffer.from(bytes).toString('utf8')).not.toContain(needle);
  };

  // Written by hand: each `\u00NN` decodes to a letter of the key, so the
  // source text has no credential key, and the decoded key and value say
  // nothing on their own.
  it.each([
    [
      'a unicode-escaped password key',
      `{"\\u0070assword":"${URL_SENTINEL}"}\n`,
      URL_SENTINEL,
    ],
    [
      'that key two levels down',
      `{"db":{"primary":{"\\u0070assword":"${URL_SENTINEL}"}}}\n`,
      URL_SENTINEL,
    ],
    [
      'a numeric password value',
      `{"\\u0070assword":${NUMERIC_SENTINEL}}\n`,
      NUMERIC_SENTINEL,
    ],
    [
      'a password key escaped only in part',
      `{"pa\\u0073sword":"${URL_SENTINEL}"}\n`,
      URL_SENTINEL,
    ],
  ])(
    'a plugin copy withholds a supporting JSON file holding %s',
    async (_label, source, needle) => {
      expect(
        findPackageFileCredentialRule(new TextEncoder().encode(source)),
      ).toBe(null);
      expect(
        scanSharedSkillForSecrets({
          skillName: 'notes',
          files: [{ path: 'config.json', text: source }],
        }),
      ).toBeNull();
      const copy = await analysePlugin(
        PLUGIN({ 'skills/notes/config.json': source }),
        true,
      );
      expect(withheld(copy)).toEqual([
        'skills/notes/config.json:suspected_secret',
      ]);
      expect(copy.summary.state).toBe('ready');
      expect(packaged(copy)).toContain('notes/skills/notes/reference.md');
      expect(packaged(copy)).not.toContain('notes/skills/notes/config.json');
      await expectNowhere(copy, needle);
    },
  );

  it('a plugin copy withholds a supporting JSON file too deeply nested to check, rather than failing', async () => {
    const depth = 20_000;
    const copy = await analysePlugin(
      PLUGIN({
        'skills/notes/config.json': `${'['.repeat(depth)}${']'.repeat(depth)}\n`,
      }),
      true,
    );
    expect(copy.summary.state).toBe('ready');
    expect(withheld(copy)).toEqual([
      'skills/notes/config.json:suspected_secret',
    ]);
    expect(packaged(copy)).toContain('notes/skills/notes/reference.md');
  });

  it('a plugin copy and a share refuse a plugin.json whose credential key hides behind an escape, and an escape in its description refuses a copy and blocks a share', async () => {
    const PLUGIN_REFUSAL =
      'The plugin "notes" looks like it contains a secret (a credential value in .claude-plugin/plugin.json). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';
    for (const source of [
      `{"name":"notes","description":"Notes.","\\u0070assword":"${URL_SENTINEL}"}\n`,
      `{"name":"notes","description":"Notes.","author":{"\\u0070assword":"${URL_SENTINEL}"}}\n`,
    ]) {
      const root = PLUGIN({ '.claude-plugin/plugin.json': source });
      const copy = await analysePlugin(root, true);
      expect(copy.summary.state).toBe('blocked');
      expect(copy.secretRefusal).toBe(PLUGIN_REFUSAL);
      await expectNowhere(copy, URL_SENTINEL);
      // A share reads the source with its escapes decoded too, so it refuses
      // the same plugin.json (CAN-7476).
      const share = await analysePlugin(root, false);
      expect(share.summary.state).toBe('blocked');
      expect(share.secretRefusal).toBe(PLUGIN_REFUSAL);
      await expectNowhere(share, URL_SENTINEL);
    }
    const describedRoot = PLUGIN({
      '.claude-plugin/plugin.json': `{"name":"notes","description":"\\u0070assword: ${URL_SENTINEL}"}\n`,
    });
    const share = await analysePlugin(describedRoot, false);
    expect(share.summary.state).toBe('blocked');
    expect(secretBlockers(share)).toEqual([
      expect.objectContaining({ relativePath: '.claude-plugin/plugin.json' }),
    ]);
    await expectNowhere(share, URL_SENTINEL);
    const described = await analysePlugin(describedRoot, true);
    expect(described.summary.state).toBe('blocked');
    expect(described.secretRefusal).toBe(PLUGIN_REFUSAL);
    await expectNowhere(described, URL_SENTINEL);
  });

  // Written by hand: YAML double-quoted strings decode `\u0070` to `p`, so
  // the uploaded SKILL.md reads as a password to any YAML reader.
  const ESCAPED_KEY_FRONTMATTER = (name: string, description: string): string =>
    `---\nname: ${name}\ndescription: ${description}\n"\\u0070assword": "${URL_SENTINEL}"\n---\n\nBody.\n`;
  it.each([
    ['its frontmatter key', ESCAPED_KEY_FRONTMATTER('notes', 'Notes.')],
    [
      'its frontmatter value',
      `---\nname: notes\ndescription: "\\u0070assword: ${URL_SENTINEL}"\n---\n\nBody.\n`,
    ],
    [
      'a JSON block in its body',
      `${CLEAN_SKILL('notes')}\n\`\`\`json\n{"\\u0070assword":"${URL_SENTINEL}"}\n\`\`\`\n`,
    ],
  ])(
    'a plugin copy refuses a skill whose SKILL.md hides a password key behind an escape in %s',
    async (_label, skill) => {
      expect(
        scanSharedSkillForSecrets({
          skillName: 'notes',
          files: [{ path: 'SKILL.md', text: skill }],
        }),
      ).toBeNull();
      const copy = await analysePlugin(
        PLUGIN({ 'skills/notes/SKILL.md': skill }),
        true,
      );
      expect(copy.summary.state).toBe('blocked');
      expect(copy.secretRefusal).toBe(
        'The skill "notes" looks like it contains a secret (a credential value in skills/notes/SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
      );
      await expectNowhere(copy, URL_SENTINEL);
    },
  );

  it('a skill copy refuses a SKILL.md whose frontmatter hides a password key behind an escape', async () => {
    const root = folder({
      'helper/SKILL.md': ESCAPED_KEY_FRONTMATTER('helper', 'Helps.'),
      'helper/guide.md': 'Steps.\n',
    });
    const copy = await analyseSkill(root, 'helper', true);
    expect(copy.summary.state).toBe('blocked');
    expect(copy.secretRefusal).toBe(
      'The skill "helper" looks like it contains a secret (a credential value in SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
    );
    await expectNowhere(copy, URL_SENTINEL);
  });

  it('a plugin copy withholds a supporting YAML file whose password key is hidden behind an escape', async () => {
    const source = `"\\u0070assword": "${URL_SENTINEL}"\n`;
    expect(
      scanSharedSkillForSecrets({
        skillName: 'notes',
        files: [{ path: 'config.yaml', text: source }],
      }),
    ).toBeNull();
    const copy = await analysePlugin(
      PLUGIN({ 'skills/notes/config.yaml': source }),
      true,
    );
    expect(copy.summary.state).toBe('ready');
    expect(withheld(copy)).toEqual([
      'skills/notes/config.yaml:suspected_secret',
    ]);
    expect(packaged(copy)).toContain('notes/skills/notes/reference.md');
    await expectNowhere(copy, URL_SENTINEL);
  });

  it('a plugin copy still copies a SKILL.md and a note holding a harmless escaped letter and an escaped slash', async () => {
    const text = `${CLEAN_SKILL('notes')}\nSee the caf\\u00e9 notes, the café menu and docs\\/guide.md.\n`;
    const copy = await analysePlugin(
      PLUGIN({
        'skills/notes/SKILL.md': text,
        'skills/notes/reference.md': text,
      }),
      true,
    );
    expect(copy.summary.state).toBe('ready');
    expect(withheld(copy)).toEqual([]);
    expect(packaged(copy)).toEqual(
      expect.arrayContaining([
        'notes/skills/notes/SKILL.md',
        'notes/skills/notes/reference.md',
      ]),
    );
  });

  it('a plugin copy refuses a skill whose SKILL.md sits under a folder whose name looks like a secret, and the name goes nowhere', async () => {
    const token = `gh${'p'}_${'Q'.repeat(30)}`;
    const copy = await analysePlugin(
      PLUGIN({
        [`${token}/skills/notes/SKILL.md`]: CLEAN_SKILL('notes'),
      }),
      true,
      'notes',
      `${token}/skills/notes`,
    );
    expect(copy.summary.state).toBe('blocked');
    expect(secretBlockers(copy)).toEqual([
      expect.objectContaining({
        subject: '[redacted path]',
        relativePath: '[redacted path]',
      }),
    ]);
    expect(copy.secretRefusal).toBeDefined();
    expect(copy.secretRefusal).not.toContain(token);
    expect(JSON.stringify(copy.summary)).not.toContain(token);
    expect(JSON.stringify(copy.summary.manifest)).not.toContain(token);
    const { consentFactsOf } =
      await import('../../pipelines/pipeline-package-service');
    expect(JSON.stringify(consentFactsOf(copy.summary, []))).not.toContain(
      token,
    );
  });

  describe('a share reads every member with the shared check, and blocks rather than leave a file out (CAN-7476)', () => {
    const TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
    const blockersOf = (
      analysis: Analysis,
    ): Array<{
      code: string;
      message: string;
      subject?: string;
      relativePath?: string;
    }> =>
      analysis.summary.blockers.map(
        ({ code, message, subject, relativePath }) => ({
          code,
          message,
          ...(subject === undefined ? {} : { subject }),
          ...(relativePath === undefined ? {} : { relativePath }),
        }),
      );
    const PLUGIN_FILE_REFUSAL = (rule: string, file: string): string =>
      `The plugin "notes" looks like it contains a secret (${rule} in ${file}). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;

    it.each([
      [
        'plugin',
        (): Promise<Analysis> =>
          analysePlugin(
            PLUGIN({ [`skills/notes/${TOKEN}.txt`]: 'Plain notes.\n' }),
            false,
          ),
      ],
      [
        'skill',
        (): Promise<Analysis> =>
          analyseSkill(
            folder({
              'helper/SKILL.md': CLEAN_SKILL('helper'),
              'helper/guide.md': 'Steps.\n',
              [`helper/${TOKEN}.txt`]: 'Plain notes.\n',
            }),
            'helper',
            false,
          ),
      ],
    ])(
      'a %s share blocks on a clean file whose name looks like a secret, and the name goes nowhere',
      async (kind, analyse) => {
        const share = await analyse();
        expect(share.summary.state).toBe('blocked');
        expect(blockersOf(share)).toEqual([
          {
            code: 'SUSPECTED_SECRET',
            message: `A file in the ${kind} "${kind === 'plugin' ? 'notes' : 'helper'}" has a name that looks like it contains a secret (a GitHub token). Rename the file, then share again.`,
            subject: '[redacted path]',
            relativePath: '[redacted path]',
          },
        ]);
        expect(withheld(share)).toEqual([]);
        await expectNowhere(share, TOKEN);
      },
    );

    it.each([
      [
        'a unicode-escaped password key',
        `{"\\u0070assword":"${URL_SENTINEL}"}\n`,
        URL_SENTINEL,
      ],
      [
        'that key two levels down',
        `{"db":{"primary":{"\\u0070assword":"${URL_SENTINEL}"}}}\n`,
        URL_SENTINEL,
      ],
      [
        'a numeric password value',
        `{"\\u0070assword":${NUMERIC_SENTINEL}}\n`,
        NUMERIC_SENTINEL,
      ],
      [
        'a password key escaped only in part',
        `{"pa\\u0073sword":"${URL_SENTINEL}"}\n`,
        URL_SENTINEL,
      ],
    ])(
      'a share blocks on a supporting JSON file holding %s, naming the plugin, file and rule',
      async (_label, source, needle) => {
        const share = await analysePlugin(
          PLUGIN({ 'skills/notes/config.json': source }),
          false,
        );
        expect(share.summary.state).toBe('blocked');
        expect(blockersOf(share)).toEqual([
          {
            code: 'SUSPECTED_SECRET',
            message: PLUGIN_FILE_REFUSAL(
              'a credential value',
              'skills/notes/config.json',
            ),
            subject: 'skills/notes/config.json',
            relativePath: 'skills/notes/config.json',
          },
        ]);
        await expectNowhere(share, needle);
      },
    );

    it.each([
      ['its frontmatter key', ESCAPED_KEY_FRONTMATTER('notes', 'Notes.')],
      [
        'its frontmatter value',
        `---\nname: notes\ndescription: "\\u0070assword: ${URL_SENTINEL}"\n---\n\nBody.\n`,
      ],
      [
        'a JSON block in its body',
        `${CLEAN_SKILL('notes')}\n\`\`\`json\n{"\\u0070assword":"${URL_SENTINEL}"}\n\`\`\`\n`,
      ],
    ])(
      'a share refuses a skill whose SKILL.md hides a password key behind an escape in %s',
      async (_label, skill) => {
        const share = await analysePlugin(
          PLUGIN({ 'skills/notes/SKILL.md': skill }),
          false,
        );
        expect(share.summary.state).toBe('blocked');
        expect(share.secretRefusal).toBe(
          'The skill "notes" looks like it contains a secret (a credential value in skills/notes/SKILL.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
        );
        await expectNowhere(share, URL_SENTINEL);
      },
    );

    it('a share blocks on a supporting YAML file whose password key is hidden behind an escape', async () => {
      const share = await analysePlugin(
        PLUGIN({
          'skills/notes/config.yaml': `"\\u0070assword": "${URL_SENTINEL}"\n`,
        }),
        false,
      );
      expect(blockersOf(share)).toEqual([
        {
          code: 'SUSPECTED_SECRET',
          message: PLUGIN_FILE_REFUSAL(
            'a credential value',
            'skills/notes/config.yaml',
          ),
          subject: 'skills/notes/config.yaml',
          relativePath: 'skills/notes/config.yaml',
        },
      ]);
      await expectNowhere(share, URL_SENTINEL);
    });

    it('a share blocks on a JSON file too deeply nested to check, saying so', async () => {
      const depth = 20_000;
      const share = await analysePlugin(
        PLUGIN({
          'skills/notes/config.json': `${'['.repeat(depth)}${']'.repeat(depth)}\n`,
        }),
        false,
      );
      expect(blockersOf(share)).toEqual([
        {
          code: 'SUSPECTED_SECRET',
          message:
            'The plugin "notes" has a file, skills/notes/config.json, that is nested too deeply to check for secrets. Simplify it, then share again.',
          subject: 'skills/notes/config.json',
          relativePath: 'skills/notes/config.json',
        },
      ]);
    });

    it('a share never shows a path that looks like a secret in any other member blocker', async () => {
      const share = await analysePlugin(
        PLUGIN({ [`skills/notes/${TOKEN}/.env`]: 'MODE=1\n' }),
        false,
      );
      expect(share.summary.state).toBe('blocked');
      expect(blockersOf(share)).toEqual([
        expect.objectContaining({
          code: 'EXPORT_DENIED_FILE',
          subject: '[redacted path]',
          relativePath: '[redacted path]',
        }),
      ]);
      await expectNowhere(share, TOKEN);
    });

    it.each([
      ['share', false],
      ['cloud copy', true],
    ])(
      'a %s blocks on a skill whose source label looks like a secret, and the label goes nowhere',
      async (_label, cloudCopy) => {
        const root = folder({
          'helper/SKILL.md': CLEAN_SKILL('helper'),
          'helper/guide.md': 'Steps.\n',
        });
        const analysis = await analyzeUnchanged({
          rawContent: readFileSync(join(root, 'helper', 'SKILL.md'), 'utf8'),
          ...(cloudCopy ? { cloudCopy: NOT_IGNORED } : {}),
          invocableInventory: {
            version: 6,
            builtAt: '2026-11-11T00:00:00.000Z',
            entries: [
              {
                id: 'e1',
                provider: 'claude',
                kind: 'skill',
                name: 'helper',
                displayName: 'helper',
                description: '',
                insertText: '/helper',
                invocationKey: 'helper',
                sourceLabel: TOKEN,
                enableRef: {
                  kind: 'skill',
                  sourceId: 'custom:app',
                  skillName: 'helper',
                },
              },
            ],
          },
          capabilityInventoryEntryIdsByKey: {
            'skill:custom:app:helper': ['e1'],
          },
          sourceByInventoryEntryId: {
            e1: {
              sourceRoot: root,
              memberPath: join(root, 'helper'),
              sourceVisibility: 'local',
              runtimeKind: 'standalone_skill',
              rootName: 'helper',
            },
          },
          requests: [
            {
              key: 'skill:custom:app:helper',
              provider: 'claude',
              required: true,
              bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
            },
          ],
        });
        expect(analysis.summary.state).toBe('blocked');
        expect(blockersOf(analysis)).toEqual([
          {
            code: 'SUSPECTED_SECRET',
            message:
              'A source label in this package looks like it contains a secret (a GitHub token). Rename it, then share again.',
            subject: '[redacted name]',
          },
        ]);
        expect(analysis.secretRefusal).toBe(
          'A source label in this package looks like it contains a secret (a GitHub token). Rename it, then share again.',
        );
        await expectNowhere(analysis, TOKEN);
      },
    );

    it('a share blocks on a skill whose installed source id looks like a secret', async () => {
      const root = folder({
        'helper/SKILL.md': CLEAN_SKILL('helper'),
        'helper/guide.md': 'Steps.\n',
      });
      const sourceId = `local:${TOKEN}`;
      const analysis = await analyzeUnchanged({
        rawContent: readFileSync(join(root, 'helper', 'SKILL.md'), 'utf8'),
        invocableInventory: {
          version: 6,
          builtAt: '2026-11-11T00:00:00.000Z',
          entries: [
            {
              id: 'e1',
              provider: 'claude',
              kind: 'skill',
              name: 'helper',
              displayName: 'helper',
              description: '',
              insertText: '/helper',
              invocationKey: 'helper',
              enableRef: { kind: 'skill', sourceId, skillName: 'helper' },
            },
          ],
        },
        capabilityInventoryEntryIdsByKey: {
          [`skill:${sourceId}:helper`]: ['e1'],
        },
        sourceByInventoryEntryId: {
          e1: {
            sourceRoot: root,
            memberPath: join(root, 'helper'),
            sourceVisibility: 'local',
            runtimeKind: 'standalone_skill',
            rootName: 'helper',
          },
        },
        requests: [
          {
            key: `skill:${sourceId}:helper`,
            provider: 'claude',
            required: true,
            bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
          },
        ],
      });
      expect(analysis.summary.state).toBe('blocked');
      expect(blockersOf(analysis)).toEqual([
        {
          code: 'SUSPECTED_SECRET',
          message:
            'An installed item in this package looks like it contains a secret (a GitHub token). Rename it, then share again.',
          subject: '[redacted name]',
        },
      ]);
      await expectNowhere(analysis, TOKEN);
    });

    it('a share still packages a placeholder note and a clean plugin', async () => {
      const share = await analysePlugin(
        PLUGIN({ 'skills/notes/reference.md': PLACEHOLDER_NOTE }),
        false,
      );
      expect(share.summary.state).toBe('ready');
      expect(share.secretRefusal).toBeUndefined();
      expect(packaged(share)).toEqual(
        expect.arrayContaining([
          'notes/.claude-plugin/plugin.json',
          'notes/skills/notes/SKILL.md',
          'notes/skills/notes/reference.md',
        ]),
      );
    });
  });

  it('a clean plugin still copies every file', async () => {
    const copy = await analysePlugin(PLUGIN(), true);
    expect(copy.summary.state).toBe('ready');
    expect(withheld(copy)).toEqual([]);
    expect(copy.secretRefusal).toBeUndefined();
    expect(packaged(copy)).toEqual(
      expect.arrayContaining([
        'notes/.claude-plugin/plugin.json',
        'notes/commands/summarise.md',
        'notes/skills/notes/SKILL.md',
        'notes/skills/notes/reference.md',
      ]),
    );
  });
});

describe('keeping a cloud copy in step stops when a consented supporting file now looks like it holds a secret (CAN-7226)', () => {
  it('asks for consent again and commits nothing', async () => {
    const { analyzeSkillCapabilityPackage, packageAnalysisConsentFacts } =
      await import('../../pipelines/pipeline-package-service');
    const { readRawSkill } = await import('../skill-service');
    const { getSkillDir } = await import('../paths');
    const { keepCloudSkillsInStep } = await import('../publish-skill-to-cloud');
    const AT = '2026-11-20T00:00:00.000Z';
    const analyse = async (): Promise<string> =>
      (
        await analyzeSkillCapabilityPackage(
          {
            sourceId: 'custom:app',
            skillName: 'keep-step',
            rawSkill: await readRawSkill('custom:app/keep-step'),
            cloudCopy: true,
          },
          { persistDismissals: false },
        )
      ).analysisId;
    const consented = await packageAnalysisConsentFacts(await analyse(), []);
    expect(consented?.ready).toBe(true);
    expect(consented?.files.some((file) => file.endsWith('/notes.md'))).toBe(
      true,
    );
    // The skill changes after consent, and its consented note now holds a
    // token the package check lets through.
    const token = `npm_${'Q'.repeat(12)}`;
    const dir = getSkillDir('custom:app', 'keep-step');
    writeFileSync(join(dir, 'SKILL.md'), `${KEEP_STEP_SKILL}Then summarise.\n`);
    writeFileSync(join(dir, 'notes.md'), `Run with NPM_TOKEN=${token} set.\n`);
    const commits: unknown[] = [];
    const outcome = await keepCloudSkillsInStep(
      ['remote-keep'],
      { timeoutMs: 30_000 },
      {
        loadSkills: () =>
          Promise.resolve([
            {
              name: 'keep-step',
              sourceId: 'custom:app',
              description: 'Keeps notes.',
              source: 'Custom',
              installedAt: AT,
              updatedAt: AT,
              updateAvailable: false,
              remote: {
                accountId: 'acct-1',
                remoteId: 'remote-keep',
                contentHash: 'b'.repeat(64),
                shareScope: 'private',
                sharedAt: AT,
              },
            },
          ]),
        readRawSkill,
        credentials: () =>
          Promise.resolve({
            accountId: 'acct-1',
            context: { baseUrl: 'https://cloud.example.test', apiKey: 'k' },
          }),
        analysisFacts: (analysisId, selected) =>
          Promise.resolve(packageAnalysisConsentFacts(analysisId, selected)),
        analyzeSkill: async (input) =>
          (
            await analyzeSkillCapabilityPackage(input, {
              persistDismissals: false,
            })
          ).analysisId,
        readConsent: () =>
          Promise.resolve({
            accountId: 'acct-1',
            remoteId: 'remote-keep',
            keepInStep: true,
            consentedAt: AT,
            selectedOptionalResourceIds: [],
            files: consented?.files ?? [],
            withheld: consented?.withheld ?? [],
            audience: 'private',
          }),
        linkedCopy: () => Promise.reject(new Error('not reached')),
        analysisResources: () => Promise.reject(new Error('not reached')),
        commitPackage: (pkg) => {
          commits.push(pkg);
          return Promise.resolve({
            capabilityPackage: { version: 1, digest: 'pp:v1:abc' },
            committedPackageUploadId: 'upload-1',
          });
        },
        updateSharedSkill: () => Promise.reject(new Error('not reached')),
        writeLink: () => Promise.resolve(),
        writeConsent: () => Promise.resolve(),
      },
    );
    expect(outcome.usedLastCopy).toEqual([
      { name: 'keep-step', reason: 'needs_consent' },
    ]);
    expect(commits).toEqual([]);
    expect(requests).toEqual([]);
  });
});

describe('CAN-9911 daemon package analysis desktop guards', () => {
  it('refuses cloud-copy binding failure instead of reporting ready', async () => {
    const { bindCloudCopyAnalysis } =
      await import('../../pipelines/pipeline-package-service');
    const { PackageAnalysisMissingError } =
      await import('../../sharing/share-operation-result');
    await expect(
      bindCloudCopyAnalysis('nonexistent-analysis-id', 'acct-1', 'private'),
    ).rejects.toBeInstanceOf(PackageAnalysisMissingError);
  });

  it('never lets generic commit callers supply cloud-copy context, and pins skill cloud copies to the upload account', async () => {
    const service = await import('../../pipelines/pipeline-package-service');
    const route = await import('../../lib/daemon-package-analysis-route');
    const { ShareOperationError } =
      await import('../../sharing/share-operation-result');
    const rawSkill = '---\nname: pinned\ndescription: x\n---\nBody\n';
    const body = Buffer.from(rawSkill);
    const sha = createHash('sha256').update(body).digest('hex');
    const manifest: PipelinePackageManifestV1 = {
      version: 1,
      pipelineContentHash: sha,
      resources: [
        {
          id: 'res-pinned',
          kind: 'standalone_skill',
          displayName: 'pinned',
          sourceLabel: 'Custom',
          sourceVisibility: 'local',
          invocationKeys: ['/pinned'],
          dependencyResourceIds: [],
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'standalone_skill',
              rootName: 'pinned',
              entries: [
                {
                  path: 'SKILL.md',
                  sha256: sha,
                  size: body.byteLength,
                  mode: 'read',
                },
              ],
            },
          ],
        },
      ],
      bindings: [{ target: 'subject', resourceIds: ['res-pinned'] }],
      environmentRequirements: [],
      totalFiles: 1,
      totalBytes: body.byteLength,
    };
    await route.registerPackageAnalysisInDaemon({
      summary: {
        analysisId: 'skill-cloud-copy-pinned',
        state: 'ready',
        pipelineContentHash: sha,
        manifest,
        blockers: [],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      optionalBindings: [],
      blobs: [{ sha256: sha, dataBase64: body.toString('base64') }],
      sourceStats: [],
      sourceDirectories: [],
      skill: {
        sourceId: 'custom:app',
        skillName: 'pinned',
        rawSkill,
        cloudCopy: true,
      },
    });
    await service.bindCloudCopyAnalysis(
      'skill-cloud-copy-pinned',
      'acct-1',
      'private',
    );
    // A renderer request carrying the bound account and audience is projected
    // to the generic fields only, so the daemon refuses the cloud-copy review.
    const rendererRequest = {
      analysisId: 'skill-cloud-copy-pinned',
      selectedOptionalResourceIds: [],
      cloudCopyAccountId: 'acct-1',
      cloudCopyAudience: 'private',
    };
    const generic = await service
      .createSubjectCapabilityPackage(rendererRequest)
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(generic).toBeInstanceOf(ShareOperationError);
    expect(generic).toMatchObject({
      message:
        'This review was not made for adding this item to the cloud. Review it again.',
    });
    // The dedicated entry derives the account from the upload credentials: a
    // switched account or a signed-out context never reaches the upload.
    for (const context of [
      {
        baseUrl: 'https://cloud.example.test',
        apiKey: 'k',
        account: {
          id: 'acct-2',
          name: 'Other',
          email: 'other@example.test',
          role: 'DEVELOPER' as const,
        },
      },
      { baseUrl: 'https://cloud.example.test', apiKey: '' },
    ]) {
      await expect(
        service.createSkillCloudCopyCapabilityPackage(
          {
            analysisId: 'skill-cloud-copy-pinned',
            selectedOptionalResourceIds: [],
          },
          'private',
          context,
        ),
      ).rejects.toMatchObject({
        message:
          'This review was not made for adding this item to the cloud. Review it again.',
      });
    }
    await service.cancelPackageAnalysis('skill-cloud-copy-pinned');
  });

  it('maps missing daemon blob errors during readBlob to PackageAnalysisMissingError', async () => {
    const { cancelPackageAnalysis, readAnalyzedCapabilityPackage } =
      await import('../../pipelines/pipeline-package-service');
    const route = await import('../../lib/daemon-package-analysis-route');
    const { PackageAnalysisMissingError } =
      await import('../../sharing/share-operation-result');
    const body = Buffer.from('---\nname: evict\ndescription: x\n---\nBody\n');
    const sha = createHash('sha256').update(body).digest('hex');
    const manifest: PipelinePackageManifestV1 = {
      version: 1,
      pipelineContentHash: sha,
      resources: [
        {
          id: 'res-evict',
          kind: 'standalone_skill',
          displayName: 'evict',
          sourceLabel: 'Custom',
          sourceVisibility: 'local',
          invocationKeys: ['/evict'],
          dependencyResourceIds: [],
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'standalone_skill',
              rootName: 'evict',
              entries: [
                {
                  path: 'SKILL.md',
                  sha256: sha,
                  size: body.byteLength,
                  mode: 'read',
                },
              ],
            },
          ],
        },
      ],
      bindings: [{ target: 'subject', resourceIds: ['res-evict'] }],
      environmentRequirements: [],
      totalFiles: 1,
      totalBytes: body.byteLength,
    };
    await route.registerPackageAnalysisInDaemon({
      summary: {
        analysisId: 'evicted-mid-upload',
        state: 'ready',
        pipelineContentHash: sha,
        manifest,
        blockers: [],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      optionalBindings: [],
      blobs: [{ sha256: sha, dataBase64: body.toString('base64') }],
      sourceStats: [],
      sourceDirectories: [],
    });
    const prepared = await readAnalyzedCapabilityPackage({
      analysisId: 'evicted-mid-upload',
      selectedOptionalResourceIds: [],
    });
    // Cancel between prepareCommit and readBlob to simulate mid-upload eviction.
    await cancelPackageAnalysis('evicted-mid-upload');
    await expect(prepared.readBlob(sha)).rejects.toBeInstanceOf(
      PackageAnalysisMissingError,
    );
  });

  it('deduplicates plugin blob reads with bounded concurrency and wraps manifest blob read failures', async () => {
    const { publishPluginPackageToCloud } =
      await import('../../plugins/publish-plugin-to-cloud');
    const { CatalogHostRefusedError } =
      await import('@canopy/core-runtime/node/catalog');
    const { PackageAnalysisMissingError } =
      await import('../../sharing/share-operation-result');

    const blobs = new Map<string, Uint8Array>();
    const entries: PipelinePackageManifestV1['resources'][number]['trees'][number]['entries'] =
      [];
    for (let i = 0; i < 32; i += 1) {
      const bytes = Buffer.from(`skill-body-${i}\n`, 'utf8');
      const digest = createHash('sha256').update(bytes).digest('hex');
      blobs.set(digest, bytes);
      for (let dup = 0; dup < 5; dup += 1) {
        entries.push({
          path: `skills/s-${i}-${dup}/SKILL.md`,
          sha256: digest,
          size: bytes.byteLength,
          mode: 'read',
        });
      }
    }
    const manifest: PipelinePackageManifestV1 = {
      version: 1,
      pipelineContentHash: 'c'.repeat(64),
      resources: [
        {
          installedItemRef: {
            kind: 'plugin',
            marketplaceId: 'mkt-1',
            pluginName: 'plug-a',
          },
          id: 'res-plugin',
          kind: 'plugin_skill',
          displayName: 'plug-a',
          sourceLabel: 'Local',
          sourceVisibility: 'local',
          invocationKeys: ['/plug-a'],
          dependencyResourceIds: [],
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'plugin_fragment',
              rootName: 'plug-a',
              entries,
            },
          ],
        },
      ],
      bindings: [{ target: 'subject', resourceIds: ['res-plugin'] }],
      environmentRequirements: [],
      totalFiles: entries.length,
      totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    };
    let inFlight = 0;
    let peakInFlight = 0;
    let readCount = 0;
    await publishPluginPackageToCloud(
      {
        entryId: 'plugin:mkt-1/plug-a',
        marketplaceId: 'mkt-1',
        pluginName: 'plug-a',
        install: 'none',
      },
      {
        analysisId: 'a-plug',
        selectedOptionalResourceIds: [],
        keepInStep: false,
      },
      { id: 'mkt-1', label: 'Local' },
      {
        readPackage: () =>
          Promise.resolve({
            manifest,
            readBlob: async (digest) => {
              readCount += 1;
              inFlight += 1;
              if (inFlight > peakInFlight) peakInFlight = inFlight;
              await new Promise((resolve) => setTimeout(resolve, 4));
              inFlight -= 1;
              const bytes = blobs.get(digest);
              if (!bytes) throw new PackageAnalysisMissingError();
              return bytes;
            },
          }),
        credentials: () =>
          Promise.resolve({
            baseUrl: 'https://cloud.example.test',
            apiKey: 'k',
            account: {
              id: 'acct-1',
              name: 'Account',
              email: 'acct@example.test',
              role: 'DEVELOPER',
            },
          }),
        missingBlobs: (hashes) => Promise.resolve([...hashes]),
        upload: () =>
          Promise.resolve({
            marketplaceId: 'remote-mkt',
            pluginKey: 'plug-a',
            contentHash: 'h1',
          }),
      },
      { expectedAccountId: 'acct-1' },
    );
    expect(readCount).toBe(32);
    expect(peakInFlight).toBeLessThanOrEqual(8);

    const manifestBlobDigest = 'd'.repeat(64);
    const firstPluginResource = manifest.resources[0];
    if (!firstPluginResource) throw new Error('expected plugin resource');
    const manifestOnly: PipelinePackageManifestV1 = {
      ...manifest,
      resources: [
        {
          ...firstPluginResource,
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'plugin_fragment',
              rootName: 'plug-a',
              entries: [
                {
                  path: '.claude-plugin/plugin.json',
                  sha256: manifestBlobDigest,
                  size: 16,
                  mode: 'read',
                },
              ],
            },
          ],
        },
      ],
      totalFiles: 1,
      totalBytes: 16,
    };
    let manifestReadError: unknown;
    try {
      await publishPluginPackageToCloud(
        {
          entryId: 'plugin:mkt-1/plug-a',
          marketplaceId: 'mkt-1',
          pluginName: 'plug-a',
          install: 'none',
        },
        {
          analysisId: 'a-plug-missing-manifest',
          selectedOptionalResourceIds: [],
          keepInStep: false,
        },
        { id: 'mkt-1', label: 'Local' },
        {
          readPackage: () =>
            Promise.resolve({
              manifest: manifestOnly,
              readBlob: () => Promise.reject(new PackageAnalysisMissingError()),
            }),
          credentials: () =>
            Promise.resolve({
              baseUrl: 'https://cloud.example.test',
              apiKey: 'k',
              account: {
                id: 'acct-1',
                name: 'Account',
                email: 'acct@example.test',
                role: 'DEVELOPER',
              },
            }),
          missingBlobs: () => Promise.resolve([]),
          upload: () => Promise.reject(new Error('should not upload')),
        },
        { expectedAccountId: 'acct-1' },
      );
    } catch (error) {
      manifestReadError = error;
    }
    expect(manifestReadError).toBeInstanceOf(CatalogHostRefusedError);
    expect(
      manifestReadError instanceof CatalogHostRefusedError
        ? manifestReadError.refusal
        : undefined,
    ).toBe('publish-package-stale');
  });

  it('prevents unhandled rejections from fire-and-forget cancelPackageAnalysis while preserving rejection for awaiting callers', async () => {
    const { cancelPackageAnalysis } =
      await import('../../pipelines/pipeline-package-service');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // Empty analysisId fails protocol schema validation in the real dispatcher.
      // Fire-and-forget caller (e.g., skills:package-cancel-analysis):
      void cancelPackageAnalysis('');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      // Awaiting caller still observes the exact daemon error:
      await expect(cancelPackageAnalysis('')).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('an unresolved invocation that looks like a secret is never shown, dismissed or uploaded (CAN-7476)', () => {
  // `/sk-…` matches the API key rule; nothing resolves either token.
  const SECRET_TOKEN = `/sk-${'Q'.repeat(24)}`;
  function analyse(
    dismissedInvocations: Array<{ provider: 'claude'; token: string }>,
  ): ReturnType<typeof analyzeCapabilityPackage> {
    return analyzeUnchanged({
      rawContent: 'Prompt.',
      invocableInventory: {
        version: 6,
        builtAt: '2026-11-11T00:00:00.000Z',
        entries: [],
      },
      capabilityInventoryEntryIdsByKey: {},
      sourceByInventoryEntryId: {},
      requests: [],
      promptSources: [
        {
          provider: 'claude',
          target: 'subject',
          text: `Run ${SECRET_TOKEN}, then /missing-helper and /dismissed-helper.`,
        },
      ],
      dismissedInvocations,
    });
  }
  const invocationBlockers = (
    analysis: Awaited<ReturnType<typeof analyse>>,
  ): unknown[] =>
    analysis.summary.blockers.filter(
      (blocker) => blocker.code === 'UNRESOLVED_INVOCATION',
    );

  it('names the rule, never the token, offers no dismissal, ignores a stored one, and emits no note', async () => {
    const analysis = await analyse([
      { provider: 'claude', token: SECRET_TOKEN },
      { provider: 'claude', token: '/dismissed-helper' },
    ]);
    expect(invocationBlockers(analysis)).toEqual([
      expect.objectContaining({
        message:
          'A required invocation that looks like a secret (an API key) could not be resolved.',
        subject: '[redacted invocation]',
      }),
      expect.objectContaining({
        message: 'Required invocation /missing-helper could not be resolved.',
        subject: '/missing-helper',
        dismissal: { provider: 'claude', token: '/missing-helper' },
      }),
    ]);
    expect(invocationBlockers(analysis)[0]).not.toHaveProperty('dismissal');
    // An ordinary dismissal still works and still becomes a publisher note.
    expect(analysis.summary.dismissedInvocations).toEqual([
      { provider: 'claude', token: '/dismissed-helper' },
    ]);
    expect(
      (analysis.summary.manifest?.publisherNotes ?? []).map(
        (note) => note.label,
      ),
    ).toEqual(['/dismissed-helper']);
    expect(JSON.stringify(analysis.summary)).not.toContain(
      SECRET_TOKEN.slice(1),
    );
  });
});

describe('the Remote Control projection of a share analysis carries no secret-shaped path or token (CAN-7476)', () => {
  const PEER_VERSION = {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    appVersion: '2.0.0',
  };
  const noop = (): void => undefined;

  it('tunnels skills:package-analyze with the file name and the invocation token redacted', async () => {
    // The skill share dialog's analysis reaches a paired controller.
    expect(getRemoteChannelDisposition(SKILLS_CHANNELS.PACKAGE_ANALYZE)).toBe(
      'tunnel',
    );
    const hub = new InMemoryRelayHub();
    const controllerDevice = createTestDevice(hub, 'Controller');
    const hostDevice = createTestDevice(hub, 'Host');
    const { initiator, responder } = await openControlSession(
      controllerDevice,
      hostDevice,
    );
    const uploads = mkdtempSync(join(tmpdir(), 'rc-share-uploads-'));
    const host = new RemoteHostSession({
      session: responder,
      kind: 'desktop',
      attributedDeviceId: 'controller-device',
      createBridge: (): Promise<HostBridge> =>
        Promise.resolve({
          window: null,
          getChatInterest: (): undefined => undefined,
          invoke: (channel: string, args: unknown[]): Promise<unknown> => {
            const [request] = args;
            if (typeof request !== 'object' || request === null)
              throw new Error('expected a request');
            return invoke(channel, request);
          },
          post: noop,
          onPush: () => noop,
          onClosed: () => noop,
          destroy: noop,
        }),
      mainWindowPushes: { subscribe: (): (() => void) => noop },
      uploads: new RemoteUploadStore(uploads),
      readFile: (): Promise<never> =>
        Promise.reject(new Error('Unexpected file read')),
      disposition: getRemoteChannelDisposition,
      isAuthorized: (): boolean => true,
      version: PEER_VERSION,
      hello: (): { name: string; platform: 'darwin' } => ({
        name: 'Host',
        platform: 'darwin',
      }),
      onClose: noop,
    });
    const controller = new RpcPeer(initiator, {
      onRequest: (): Promise<never> =>
        Promise.reject(new Error('Unexpected host request')),
      onEvent: noop,
    });
    try {
      await controller.request(REMOTE_METHODS.hello, {
        version: PEER_VERSION,
      });
      const payload = await controller.request(REMOTE_METHODS.invoke, {
        channel: SKILLS_CHANNELS.PACKAGE_ANALYZE,
        args: [
          { sourceId: 'custom:app', skillName: 'rc-notes', rawSkill: RC_SKILL },
        ],
      });
      expect(payload).toMatchObject({ state: 'blocked' });
      const text = JSON.stringify(payload);
      expect(text).not.toContain(RC_FILE_TOKEN);
      expect(text).not.toContain(RC_INVOCATION.slice(1));
    } finally {
      controller.close('closed');
      host.rpc.close('closed');
      for (const device of [controllerDevice, hostDevice]) {
        device.manager.dispose();
        device.endpoint.stop();
      }
      rmSync(uploads, { recursive: true, force: true });
    }
  });
});

describe('a definition whose name looks like a secret blocks before it is read, and the name goes nowhere (CAN-7476)', () => {
  const TOKEN = `gh${'p'}_${'D'.repeat(30)}`;
  function document(): Uint8Array {
    const validated = validateSharedContainerDefinitionDocument({
      version: 1,
      kind: 'pipeline_definition',
      references: [],
      name: 'deploy',
      yaml: 'steps:\n  - run: deploy\n',
    });
    if (!validated.ok) throw new Error(validated.errors.join('; '));
    return encodeSharedContainerDefinitionDocument(validated.value);
  }
  type Definition = NonNullable<
    Parameters<typeof analyzeCapabilityPackage>[0]['definitionResources']
  >[number];
  const definition = (overrides: Partial<Definition> = {}): Definition => ({
    kind: 'pipeline_definition',
    displayName: TOKEN,
    identity: `pipeline:${TOKEN}`,
    document: document(),
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    ...overrides,
  });
  function analyse(
    definitionResources: Definition[],
  ): ReturnType<typeof analyzeCapabilityPackage> {
    return analyzeUnchanged({
      rawContent: 'Definition.',
      invocableInventory: {
        version: 6,
        builtAt: '2026-11-11T00:00:00.000Z',
        entries: [],
      },
      capabilityInventoryEntryIdsByKey: {},
      sourceByInventoryEntryId: {},
      requests: [],
      definitionResources,
    });
  }
  const blockerText = (
    analysis: Awaited<ReturnType<typeof analyse>>,
  ): Array<{ code: string; message: string; subject?: string }> =>
    analysis.summary.blockers.map(({ code, message, subject }) => ({
      code,
      message,
      ...(subject === undefined ? {} : { subject }),
    }));

  const nameBlocker = (label: string): object => ({
    code: 'SUSPECTED_SECRET',
    message: `${label} has a name that looks like it contains a secret (a GitHub token). Rename it, then share again.`,
    subject: '[redacted name]',
  });

  it.each([
    ['display name', { displayName: TOKEN, identity: 'pipeline:deploy' }],
    ['identity', { displayName: 'deploy', identity: `pipeline:${TOKEN}` }],
  ])(
    'a valid definition whose %s looks like a secret blocks, and the name goes nowhere',
    async (_label, names) => {
      const analysis = await analyse([definition(names)]);
      expect(analysis.summary.state).toBe('blocked');
      expect(blockerText(analysis)).toEqual([nameBlocker('A pipeline')]);
      expect(JSON.stringify(analysis.summary)).not.toContain(TOKEN);
      expect(analysis.summary.manifest?.publisherNotes ?? []).toEqual([]);
    },
  );

  it('a duplicated, invalid or unresolvable definition with such a name blocks on its name alone', async () => {
    // Identical blockers are reported once.
    const twice = await analyse([definition(), definition()]);
    expect(blockerText(twice)).toEqual([nameBlocker('A pipeline')]);
    const invalid = await analyse([definition({ kind: 'agent_definition' })]);
    expect(blockerText(invalid)).toEqual([nameBlocker('An agent')]);
    const unresolved = await analyse([
      definition({
        requestKeys: [
          {
            provider: 'claude',
            key: 'skill:custom:app:missing',
            required: true,
          },
        ],
        promptTexts: [{ provider: 'claude', text: 'Run /missing-tool.' }],
      }),
    ]);
    expect(blockerText(unresolved)).toEqual([nameBlocker('A pipeline')]);
    for (const analysis of [twice, invalid, unresolved])
      expect(JSON.stringify(analysis.summary)).not.toContain(TOKEN);
  });

  it('a definition with an ordinary name still packages under that name', async () => {
    const analysis = await analyse([
      definition({ displayName: 'deploy', identity: 'pipeline:deploy' }),
    ]);
    expect(analysis.summary.state).toBe('ready');
    expect(
      (analysis.summary.manifest?.resources ?? []).map(
        (resource) => resource.displayName,
      ),
    ).toEqual(['deploy']);
  });
});

describe('a workflow share blocks on a pipeline, asset or child resource whose name or path looks like a secret (CAN-7476)', () => {
  const TOKEN = `gh${'p'}_${'W'.repeat(30)}`;
  const PIPELINE_YAML = 'name: deploy\njobs: {}\n';
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });
  function folder(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'workflow-secret-'));
    roots.push(root);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }
  type Input = Parameters<typeof analyzeCapabilityPackage>[0];
  function analyse(
    extra: Partial<Input>,
  ): ReturnType<typeof analyzeCapabilityPackage> {
    return analyzeUnchanged({
      rawContent: 'Workflow.',
      invocableInventory: {
        version: 6,
        builtAt: '2026-11-11T00:00:00.000Z',
        entries: [],
      },
      capabilityInventoryEntryIdsByKey: {},
      sourceByInventoryEntryId: {},
      requests: [],
      ...extra,
    });
  }
  const actionPipeline = (
    name = 'deploy',
  ): NonNullable<Input['automationPipelines']>[number] => ({
    pipelineKey: 'action',
    name,
    source: 'user',
    rawContent: PIPELINE_YAML,
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  });
  // Name blockers share a subject, so one stands for every name field the
  // final check redacted and lists their kinds; a path blocker is always
  // about a file path.
  const gateBlocker = (isPath = false): unknown => {
    const message: unknown = isPath
      ? 'A file path in this package looks like it contains a secret (a GitHub token). Rename it, then share again.'
      : expect.stringMatching(
          /^(An? [a-z ]+ in this package looks like it contains a secret \(a GitHub token\)\. Rename it|Names in this package look like they contain a secret \([a-z ]+(, [a-z ]+)+; a GitHub token\)\. Rename them), then share again\.$/,
        );
    return expect.objectContaining({
      code: 'SUSPECTED_SECRET',
      message,
      subject: isPath ? '[redacted path]' : '[redacted name]',
    });
  };
  const expectNowhere = (
    analysis: Awaited<ReturnType<typeof analyse>>,
  ): void => {
    expect(JSON.stringify(analysis.summary)).not.toContain(TOKEN);
    for (const bytes of analysis.blobs.values())
      expect(Buffer.from(bytes).toString('utf8')).not.toContain(TOKEN);
  };

  it('blocks an automation pipeline whose name looks like a secret', async () => {
    const analysis = await analyse({
      automationPipelines: [actionPipeline(TOKEN)],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expectNowhere(analysis);
  });

  it('blocks an automation pipeline whose key looks like a secret', async () => {
    const analysis = await analyse({
      pipelineInventory: [
        {
          key: TOKEN,
          pipelineId: 'p1',
          name: 'deploy',
          source: 'user',
          path: '/pipelines/deploy.yml',
          hasInstalledPackage: false,
        },
      ],
      pipelineRequests: [{ pipelineId: 'p1', source: 'user' }],
      automationPipelines: [
        actionPipeline(),
        { ...actionPipeline(), pipelineKey: TOKEN },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expectNowhere(analysis);
  });

  it('blocks an asset whose id looks like a secret', async () => {
    const home = folder({ 'data/notes.txt': 'Notes.\n' });
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline()],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: TOKEN,
          sourcePath: join(home, 'data'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expectNowhere(analysis);
  });

  it('blocks a file in an asset whose name looks like a secret', async () => {
    const home = folder({
      'data/notes.txt': 'Notes.\n',
      [`data/${TOKEN}.txt`]: 'Plain notes.\n',
    });
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline()],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: 'data',
          sourcePath: join(home, 'data'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker(true));
    expectNowhere(analysis);
  });

  it('never shows an asset folder path that looks like a secret in its blocker', async () => {
    const home = folder({ 'other/notes.txt': 'Notes.\n' });
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline()],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: 'data',
          sourcePath: join(home, TOKEN, 'data'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(
      expect.objectContaining({
        code: 'MISSING_REQUIRED_ASSET',
        message:
          'Asset "data" in "deploy" has no folder at [redacted path]. Create it, or mark the asset as not required.',
      }),
    );
    expectNowhere(analysis);
  });

  const portable = (
    root: string,
    overrides: Partial<NonNullable<Input['portableResources']>[number]> = {},
  ): NonNullable<Input['portableResources']>[number] => ({
    kind: 'pipeline_action',
    displayName: 'build',
    invocationKeys: ['build'],
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    descriptor: {
      sourceRoot: root,
      memberPath: 'actions/build',
      exportRoot: root,
      sourceVisibility: 'local',
      runtimeKind: 'plugin_fragment',
      rootName: 'pipelines-test',
    },
    ...overrides,
  });

  it('blocks a child pipeline whose name looks like a secret', async () => {
    const root = folder({ [`pipelines/${TOKEN}.yml`]: PIPELINE_YAML });
    const analysis = await analyse({
      portableResources: [
        portable(root, {
          kind: 'child_pipeline',
          displayName: `pipelines/${TOKEN}.yml`,
          invocationKeys: [`pipelines/${TOKEN}.yml`],
          descriptor: {
            sourceRoot: root,
            memberPath: `pipelines/${TOKEN}.yml`,
            exportRoot: root,
            sourceVisibility: 'local',
            runtimeKind: 'plugin_fragment',
            rootName: 'pipelines-test',
          },
        }),
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expectNowhere(analysis);
  });

  it('carries the token nowhere in anything the analysis returns or uploads, however many fields hold it', async () => {
    const home = folder({
      'data/notes.txt': 'Notes.\n',
      [`more/${TOKEN}.txt`]: 'Plain notes.\n',
      'big/notes.txt': 'Notes.\n',
      [`pipelines/${TOKEN}.yml`]: PIPELINE_YAML,
      'actions/build/run.sh': 'echo build\n',
      [`actions/build/${TOKEN}.txt`]: 'Plain notes.\n',
    });
    const asset = (
      assetId: string,
      folderName: string,
    ): NonNullable<Input['fileAssets']>[number] => ({
      pipelineKey: 'action',
      assetId,
      sourcePath: join(home, folderName),
      required: true,
      installMode: 'seed',
      localState: [],
    });
    // Too big to package, and a required asset with no folder: both
    // blockers would name the file or the pipeline.
    writeFileSync(
      join(home, 'big', `${TOKEN}.bin`),
      Buffer.alloc(PIPELINE_PACKAGE_MAX_FILE_BYTES + 1),
    );
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline(TOKEN)],
      fileAssets: [
        asset(TOKEN, 'data'),
        asset('more', 'more'),
        asset('big', 'big'),
        asset('gone', 'gone'),
      ],
      portableResources: [
        portable(home),
        portable(home, {
          kind: 'child_pipeline',
          displayName: `pipelines/${TOKEN}.yml`,
          invocationKeys: [`pipelines/${TOKEN}.yml`],
          descriptor: {
            sourceRoot: home,
            memberPath: `pipelines/${TOKEN}.yml`,
            exportRoot: home,
            sourceVisibility: 'local',
            runtimeKind: 'plugin_fragment',
            rootName: 'pipelines-test',
          },
        }),
      ],
    });
    expect(analysis.summary.state).toBe('blocked');
    // Everything that leaves the analysis: the summary main returns to the
    // dialog and Remote Control (manifest included), the blobs it uploads,
    // and the refusal a publish names.
    const returned = JSON.stringify({
      summary: analysis.summary,
      blobs: [...analysis.blobs.values()].map((bytes) =>
        Buffer.from(bytes).toString('utf8'),
      ),
      secretRefusal: analysis.secretRefusal ?? null,
    });
    expect(returned.split(TOKEN).length - 1).toBe(0);
  });

  it('never shows a pipeline name that looks like a secret in a missing asset folder blocker', async () => {
    const home = folder({ 'data/notes.txt': 'Notes.\n' });
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline(TOKEN)],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: 'gone',
          sourcePath: join(home, 'gone'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(
      expect.objectContaining({
        code: 'MISSING_REQUIRED_ASSET',
        message: expect.stringContaining(
          'Asset "gone" in "[redacted name]" has no folder at ',
        ) as unknown,
      }),
    );
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expectNowhere(analysis);
  });

  it('hides the details of a size-limit blocker whose file name looks like a secret, keeping its code', async () => {
    const home = folder({ 'data/notes.txt': 'Notes.\n' });
    writeFileSync(
      join(home, 'data', `${TOKEN}.bin`),
      Buffer.alloc(PIPELINE_PACKAGE_MAX_FILE_BYTES + 1),
    );
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline()],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: 'data',
          sourcePath: join(home, 'data'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(
      expect.objectContaining({
        code: 'PACKAGE_LIMIT_EXCEEDED',
        message:
          'Part of this package looks like it contains a secret (a GitHub token), so the details are hidden. Rename it, then share again.',
      }),
    );
    expectNowhere(analysis);
  });

  it('keeps a secret blocker through the confirmed retry, and leaves the input as it was', async () => {
    const input: Partial<Input> = {
      // Blocks only while unconfirmed, so the analysis retries without it.
      promptSources: [
        {
          provider: 'claude',
          target: 'subject',
          text: 'Run /missing-helper.',
          unconfirmed: true,
        },
      ],
      environmentRequirements: [
        {
          id: 'mcp:demo',
          kind: 'mcp',
          displayName: TOKEN,
          required: true,
          affectedSteps: [],
          setupHint: 'Connect it.',
        },
      ],
      dismissedReferences: [{ kind: 'child_pipeline_ref', token: TOKEN }],
    };
    const original = JSON.parse(JSON.stringify(input)) as Partial<Input>;
    const analysis = await analyse(input);
    expect(analysis.summary.state).toBe('blocked');
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expect(analysis.secretRefusal).toMatch(/a GitHub token/);
    expect(input.environmentRequirements).toEqual(
      original.environmentRequirements,
    );
    expect(input.dismissedReferences).toEqual(original.dismissedReferences);
    expectNowhere(analysis);
  });

  it.each([
    [
      'a requirement',
      {
        environmentRequirements: [
          {
            id: 'mcp:demo',
            kind: 'mcp' as const,
            displayName: 'demo',
            required: true,
            affectedSteps: [{ jobId: TOKEN, stepId: 'build' }],
            setupHint: 'Connect it.',
          },
        ],
      },
    ],
    [
      'a publisher note',
      {
        promptSources: [
          {
            provider: 'claude' as const,
            jobId: TOKEN,
            stepId: 'build',
            text: 'Run /dismissed-helper.',
          },
        ],
        dismissedInvocations: [
          { provider: 'claude' as const, token: '/dismissed-helper' },
        ],
      },
    ],
  ])(
    'blocks a step name that looks like a secret in the steps %s affects',
    async (_label, extra) => {
      const analysis = await analyse(extra);
      expect(analysis.summary.blockers).toContainEqual(
        expect.objectContaining({
          code: 'SUSPECTED_SECRET',
          message:
            'A step name in this package looks like it contains a secret (a GitHub token). Rename it, then share again.',
          subject: '[redacted name]',
        }),
      );
      expectNowhere(analysis);
    },
  );

  it("never writes a redaction into the caller's own blocker locations", async () => {
    const occurrence = { jobId: TOKEN, stepId: 'build' };
    const analysis = await analyse({
      hostBlockers: [
        {
          code: 'INVALID_PACKAGE',
          message: 'This step is not supported.',
          subject: 'build',
          occurrences: [occurrence],
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(
      expect.objectContaining({
        code: 'INVALID_PACKAGE',
        occurrences: [{ jobId: '[redacted name]', stepId: 'build' }],
      }),
    );
    expect(occurrence).toEqual({ jobId: TOKEN, stepId: 'build' });
    expectNowhere(analysis);
  });

  it('blocks a requirement whose name looks like a secret', async () => {
    const analysis = await analyse({
      environmentRequirements: [
        {
          id: 'mcp:demo',
          kind: 'mcp',
          displayName: TOKEN,
          required: true,
          affectedSteps: [],
          setupHint: 'Connect it.',
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expectNowhere(analysis);
  });

  it('names every kind of field it blocked on in one message, never a value', async () => {
    const home = folder({ 'data/notes.txt': 'Notes.\n' });
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline(TOKEN)],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: TOKEN,
          sourcePath: join(home, 'data'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    });
    const names = analysis.summary.blockers.filter(
      (blocker) => blocker.subject === '[redacted name]',
    );
    // The asset's resource takes its id, name and folder from the asset id;
    // its source label is the pipeline name, which it gets already redacted.
    expect(names.map((blocker) => blocker.message)).toEqual([
      'Names in this package look like they contain a secret (id, name, asset id, folder name, pipeline name; a GitHub token). Rename them, then share again.',
    ]);
    expect(analysis.secretRefusal).toBe(names[0]?.message);
    expectNowhere(analysis);
  });

  it('blocks a requirement whose id or setup hint holds a name that looks like a secret', async () => {
    const analysis = await analyse({
      environmentRequirements: [
        {
          id: `mcp:${TOKEN}`,
          kind: 'mcp',
          displayName: 'demo',
          required: true,
          affectedSteps: [],
          setupHint: `Connect ${TOKEN} first.`,
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker());
    expectNowhere(analysis);
  });

  it("never shows a step name that looks like a secret in a blocker's location, and blocks on it", async () => {
    const analysis = await analyse({
      promptSources: [
        {
          provider: 'claude',
          jobId: TOKEN,
          stepId: 'build',
          text: 'Run /missing-tool.',
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(
      expect.objectContaining({
        code: 'UNRESOLVED_INVOCATION',
        occurrences: [{ jobId: '[redacted name]', stepId: 'build' }],
      }),
    );
    expect(analysis.summary.blockers).toContainEqual(
      expect.objectContaining({
        code: 'SUSPECTED_SECRET',
        message:
          'A step name in this package looks like it contains a secret (a GitHub token). Rename it, then share again.',
        subject: '[redacted name]',
      }),
    );
    expectNowhere(analysis);
  });

  it('blocks an asset file left out under a folder whose name looks like a secret', async () => {
    const home = folder({
      'data/notes.txt': 'Notes.\n',
      [`data/${TOKEN}/.env`]: 'MODE=1\n',
    });
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [actionPipeline()],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: 'data',
          sourcePath: join(home, 'data'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker(true));
    expectNowhere(analysis);
  });

  it('lets ordinary names and paths that only mention a secret through', async () => {
    const sha = 'a3bb15e1dae739c959ee1526cbeb28003ce77463';
    const home = folder({
      'api-token-docs/notes.md': 'Notes.\n',
      'actions/build/run.sh': 'echo build\n',
      'actions/build/secrets-manager/README.md': 'How we manage them.\n',
      'actions/build/password-reset.yaml': 'steps: []\n',
      'actions/build/token-refresh/guide.md': 'Refresh it.\n',
      'actions/build/api-key-rotation.md': 'Rotate.\n',
      'actions/build/github-token-helper/run.md': 'Run.\n',
      'pipelines/password-reset-flow.yml': PIPELINE_YAML,
    });
    const analysis = await analyse({
      homedir: home,
      pipelineInventory: [
        {
          key: sha,
          pipelineId: 'p1',
          name: 'token-refresh',
          source: 'user',
          path: '/pipelines/token-refresh.yml',
          hasInstalledPackage: false,
        },
      ],
      pipelineRequests: [{ pipelineId: 'p1', source: 'user' }],
      automationPipelines: [
        actionPipeline('api-key-rotation'),
        { ...actionPipeline('token-refresh'), pipelineKey: sha },
      ],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId: 'api-token-docs',
          sourcePath: join(home, 'api-token-docs'),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
      portableResources: [
        portable(home),
        portable(home, {
          kind: 'child_pipeline',
          displayName: 'pipelines/password-reset-flow.yml',
          invocationKeys: ['pipelines/password-reset-flow.yml'],
          descriptor: {
            sourceRoot: home,
            memberPath: 'pipelines/password-reset-flow.yml',
            exportRoot: home,
            sourceVisibility: 'local',
            runtimeKind: 'plugin_fragment',
            rootName: 'github-token-helper',
          },
        }),
      ],
    });
    expect(
      analysis.summary.blockers.filter(
        (blocker) => blocker.code === 'SUSPECTED_SECRET',
      ),
    ).toEqual([]);
    expect(JSON.stringify(analysis.summary)).not.toContain('[redacted');
    expect(
      (analysis.summary.manifest?.resources ?? []).flatMap((resource) =>
        resource.trees.flatMap((tree) =>
          tree.entries.map((entry) => entry.path),
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        'actions/build/secrets-manager/README.md',
        'actions/build/password-reset.yaml',
        'actions/build/token-refresh/guide.md',
      ]),
    );
  });

  it('blocks a file in a pipeline action whose name looks like a secret, and packages a clean one', async () => {
    const root = folder({
      'actions/build/run.sh': 'echo build\n',
      [`actions/build/${TOKEN}.txt`]: 'Plain notes.\n',
    });
    const analysis = await analyse({ portableResources: [portable(root)] });
    expect(analysis.summary.blockers).toContainEqual(gateBlocker(true));
    expectNowhere(analysis);
    const clean = folder({ 'actions/build/run.sh': 'echo build\n' });
    const ready = await analyse({ portableResources: [portable(clean)] });
    expect(
      ready.summary.blockers.filter(
        (blocker) => blocker.code === 'SUSPECTED_SECRET',
      ),
    ).toEqual([]);
    expect(
      (ready.summary.manifest?.resources ?? []).map(
        (resource) => resource.displayName,
      ),
    ).toContain('build');
  });
});

describe('a workflow share reads asset, child pipeline, action and pipeline files with the shared member check (CAN-7492)', () => {
  const W = 'W'.repeat(30);
  // Each is caught by the shared member check and missed by the package rule.
  const FIXTURES = [
    [
      'a JSON-escaped token',
      'notes.json',
      `{"note":"see gh${'p'}\\u005f${W}"}\n`,
      'a GitHub token',
    ],
    [
      'a text-escaped token',
      'notes.md',
      `see gh${'p'}\\x5f${W} for access\n`,
      'a GitHub token',
    ],
    [
      'a password in a URL',
      'notes.md',
      'Connect to postgres://admin:hunter2pass@db.internal/app\n',
      'a password in a URL',
    ],
    [
      'JSON nested too deeply to check',
      'notes.json',
      `${'['.repeat(20_000)}${']'.repeat(20_000)}\n`,
      null,
    ],
  ] as const;
  const PLACEHOLDERS =
    'Run with NPM_TOKEN=${NPM_TOKEN} or ${{ secrets.NPM_TOKEN }} as <your token> against postgres://admin@db/app.\n';
  const PIPELINE_YAML = 'name: deploy\njobs: {}\n';
  const NOT_IGNORED = {
    gitIgnored: (): Promise<{
      isIgnored: (absolutePath: string) => boolean;
      checked: true;
    }> => Promise.resolve({ isIgnored: () => false, checked: true }),
  };
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });
  function folder(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'workflow-member-'));
    roots.push(root);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }
  type Input = Parameters<typeof analyzeCapabilityPackage>[0];
  function analyse(
    extra: Partial<Input>,
  ): ReturnType<typeof analyzeCapabilityPackage> {
    return analyzeUnchanged({
      rawContent: 'Workflow.',
      invocableInventory: {
        version: 6,
        builtAt: '2026-11-11T00:00:00.000Z',
        entries: [],
      },
      capabilityInventoryEntryIdsByKey: {},
      sourceByInventoryEntryId: {},
      requests: [],
      ...extra,
    });
  }
  const pipeline = (
    rawContent = PIPELINE_YAML,
  ): NonNullable<Input['automationPipelines']>[number] => ({
    pipelineKey: 'action',
    name: 'deploy',
    source: 'user',
    rawContent,
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  });
  const asset = (home: string): NonNullable<Input['fileAssets']>[number] => ({
    pipelineKey: 'action',
    assetId: 'data',
    sourcePath: join(home, 'data'),
    required: true,
    installMode: 'seed',
    localState: [],
  });
  const action = (
    root: string,
  ): NonNullable<Input['portableResources']>[number] => ({
    kind: 'pipeline_action',
    displayName: 'build',
    invocationKeys: ['build'],
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    descriptor: {
      sourceRoot: root,
      memberPath: 'actions/build',
      exportRoot: root,
      sourceVisibility: 'local',
      runtimeKind: 'plugin_fragment',
      rootName: 'pipelines-test',
    },
  });
  const childPipeline = (
    root: string,
  ): NonNullable<Input['portableResources']>[number] => ({
    kind: 'child_pipeline',
    displayName: 'pipelines/notes.yml',
    invocationKeys: ['pipelines/notes.yml'],
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    descriptor: {
      sourceRoot: root,
      memberPath: 'pipelines/notes.yml',
      exportRoot: root,
      sourceVisibility: 'local',
      runtimeKind: 'plugin_fragment',
      rootName: 'pipelines-test',
    },
  });
  // The rule and the file, never the value.
  const secretMessage = (
    owner: string,
    file: string,
    label: string | null,
  ): string =>
    label === null
      ? `${owner} has a file, ${file}, that is nested too deeply to check for secrets. Simplify it, then share again.`
      : `${owner} looks like it contains a secret (${label} in ${file}). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;
  const secretBlockers = (
    analysis: Awaited<ReturnType<typeof analyse>>,
  ): unknown[] =>
    analysis.summary.blockers.filter(
      (blocker) => blocker.code === 'SUSPECTED_SECRET',
    );
  const uploaded = (analysis: Awaited<ReturnType<typeof analyse>>): string =>
    [...analysis.blobs.values()]
      .map((bytes) => Buffer.from(bytes).toString('utf8'))
      .join('\n');

  it.each(FIXTURES)(
    'blocks a share whose asset file holds %s, naming the asset, its pipeline, the rule and the file',
    async (_label, file, text, rule) => {
      const home = folder({
        'data/readme.txt': 'Read me.\n',
        [`data/${file}`]: text,
      });
      const analysis = await analyse({
        homedir: home,
        automationPipelines: [pipeline()],
        fileAssets: [asset(home)],
      });
      expect(secretBlockers(analysis)).toEqual([
        expect.objectContaining({
          message: secretMessage('The asset "data" in "deploy"', file, rule),
          subject: file,
          relativePath: file,
        }),
      ]);
      expect(analysis.summary.withheldFiles ?? []).toEqual([]);
      expect(uploaded(analysis)).not.toContain(text);
    },
  );

  it.each(FIXTURES)(
    'withholds an asset file that holds %s from a cloud copy instead',
    async (_label, file, text) => {
      const home = folder({
        'data/readme.txt': 'Read me.\n',
        [`data/${file}`]: text,
      });
      const analysis = await analyse({
        cloudCopy: NOT_IGNORED,
        homedir: home,
        automationPipelines: [pipeline()],
        fileAssets: [asset(home)],
      });
      expect(secretBlockers(analysis)).toEqual([]);
      expect(analysis.summary.withheldFiles).toEqual([
        {
          pipelineKey: 'action',
          assetId: 'data',
          relativePath: file,
          reason: 'suspected_secret',
        },
      ]);
      expect(uploaded(analysis)).not.toContain(text);
      expect(uploaded(analysis)).toContain('Read me.');
    },
  );

  it.each(FIXTURES)(
    'blocks a pipeline action file that holds %s, in a share and a cloud copy alike',
    async (_label, file, text, rule) => {
      const root = folder({
        'actions/build/run.sh': 'echo build\n',
        [`actions/build/${file}`]: text,
      });
      for (const cloudCopy of [undefined, NOT_IGNORED]) {
        const analysis = await analyse({
          ...(cloudCopy === undefined ? {} : { cloudCopy }),
          portableResources: [action(root)],
        });
        expect(secretBlockers(analysis)).toEqual([
          expect.objectContaining({
            message: secretMessage(
              'The pipeline action "build"',
              `actions/build/${file}`,
              rule,
            ),
          }),
        ]);
        expect(uploaded(analysis)).not.toContain(text);
      }
    },
  );

  it.each(FIXTURES)(
    'blocks a child pipeline whose file holds %s, in a share and a cloud copy alike',
    async (_label, _file, text, rule) => {
      const root = folder({ 'pipelines/notes.yml': text });
      for (const cloudCopy of [undefined, NOT_IGNORED]) {
        const analysis = await analyse({
          ...(cloudCopy === undefined ? {} : { cloudCopy }),
          portableResources: [childPipeline(root)],
        });
        expect(secretBlockers(analysis)).toEqual([
          expect.objectContaining({
            message: secretMessage(
              'The child pipeline "pipelines/notes.yml"',
              'pipelines/notes.yml',
              rule,
            ),
          }),
        ]);
        expect(uploaded(analysis)).not.toContain(text);
      }
    },
  );

  // A child pipeline's plugin.json is read with the package check alone, so
  // that check must keep line boundaries (CAN-7626). This row pins a:
  // raw line break in plugin.json source; develop accepted it, though no blob carried it
  it('blocks a child pipeline whose plugin.json holds a token at the start of a line, in a share and a cloud copy alike (CAN-7626)', async () => {
    const token = `gh${'p'}_${'N'.repeat(30)}`;
    const root = folder({
      'pipelines/notes.yml': PIPELINE_YAML,
      '.claude-plugin/plugin.json': `{"name":"notes","description":"Deploys when done\n${token}"}\n`,
    });
    for (const cloudCopy of [undefined, NOT_IGNORED]) {
      const analysis = await analyse({
        ...(cloudCopy === undefined ? {} : { cloudCopy }),
        portableResources: [childPipeline(root)],
      });
      expect(secretBlockers(analysis)).toEqual([
        {
          code: 'SUSPECTED_SECRET',
          message: 'A dependency file may contain a credential.',
          subject: '.claude-plugin/plugin.json',
          relativePath: '.claude-plugin/plugin.json',
          occurrences: [],
        },
      ]);
      expect(uploaded(analysis)).not.toContain(token);
    }
  });

  // The same check reads an escape written as text as a boundary
  // (CAN-7627). JSON keeps `\n` as two characters, and the generated
  // manifest writes a decoded line break back as `\n`, so on develop the
  // token reached the uploaded files.
  it.each([
    ['an escaped line break', '\\n'],
    ['a unicode-escaped line break', '\\u000a'],
  ])(
    'blocks a child pipeline whose plugin.json holds a token after %s, in a share and a cloud copy alike, uploading no file that holds it (CAN-7627)',
    async (_label, escape) => {
      const token = `gh${'p'}_${'E'.repeat(30)}`;
      const root = folder({
        'pipelines/notes.yml': PIPELINE_YAML,
        '.claude-plugin/plugin.json': `{"name":"notes","description":"Deploys when done${escape}${token}"}\n`,
      });
      for (const cloudCopy of [undefined, NOT_IGNORED]) {
        const analysis = await analyse({
          ...(cloudCopy === undefined ? {} : { cloudCopy }),
          portableResources: [childPipeline(root)],
        });
        expect(secretBlockers(analysis)).toEqual([
          {
            code: 'SUSPECTED_SECRET',
            message: 'A dependency file may contain a credential.',
            subject: '.claude-plugin/plugin.json',
            relativePath: '.claude-plugin/plugin.json',
            occurrences: [],
          },
        ]);
        expect(uploaded(analysis)).not.toContain(token);
      }
    },
  );

  it.each(FIXTURES)(
    'blocks an automation pipeline whose YAML holds %s',
    async (_label, _file, text, rule) => {
      // JSON this deep is caught as a whole file, so that pipeline is
      // nothing but the JSON; the others carry their text in a comment.
      const rawContent =
        rule === null ? text : `${PIPELINE_YAML}# ${text.trim()}\n`;
      const analysis = await analyse({
        automationPipelines: [pipeline(rawContent)],
      });
      expect(secretBlockers(analysis)).toEqual([
        expect.objectContaining({
          message: secretMessage(
            'The pipeline "deploy"',
            'pipeline.yaml',
            rule,
          ),
          subject: 'deploy',
          relativePath: 'pipeline.yaml',
        }),
      ]);
      expect(uploaded(analysis)).not.toContain(text.trim());
    },
  );

  it('never shows a file name that looks like a secret in the blocker for its content', async () => {
    const token = `gh${'p'}_${W}`;
    const root = folder({
      'actions/build/run.sh': 'echo build\n',
      [`actions/build/${token}.md`]: FIXTURES[2][2],
    });
    const analysis = await analyse({ portableResources: [action(root)] });
    expect(secretBlockers(analysis)).toContainEqual(
      expect.objectContaining({
        message: secretMessage(
          'The pipeline action "build"',
          '[redacted path]',
          'a password in a URL',
        ),
        subject: '[redacted path]',
      }),
    );
    expect(JSON.stringify(analysis.summary)).not.toContain(token);
  });

  // The YAML is read as it uploads, whitespace and all: a tab can carry a URL
  // credential, and a line break ends an empty assignment.
  const TAB_CREDENTIAL_YAML =
    'name: deploy\njobs:\n  build:\n    steps:\n      - run: curl -u\tadmin:hunter2pass https://example.com\n';
  const EMPTY_EXPORT_YAML =
    'name: deploy\njobs:\n  build:\n    steps:\n      - run: |\n          export NPM_TOKEN=\n          npm ci\n';

  it('blocks an automation pipeline whose run step separates a URL credential with a tab', async () => {
    const analysis = await analyse({
      automationPipelines: [pipeline(TAB_CREDENTIAL_YAML)],
    });
    expect(secretBlockers(analysis)).toEqual([
      expect.objectContaining({
        message: secretMessage(
          'The pipeline "deploy"',
          'pipeline.yaml',
          'a password in a URL',
        ),
      }),
    ]);
    expect(JSON.stringify(analysis.summary)).not.toContain('hunter2pass');
    expect(uploaded(analysis)).not.toContain('hunter2pass');
  });

  it('lets an empty credential export followed by another command through', async () => {
    const analysis = await analyse({
      automationPipelines: [pipeline(EMPTY_EXPORT_YAML)],
    });
    expect(secretBlockers(analysis)).toEqual([]);
    expect(uploaded(analysis)).toContain('export NPM_TOKEN=');
  });

  it.each([
    ['a tab-separated URL credential', TAB_CREDENTIAL_YAML],
    ['an empty export followed by another command', EMPTY_EXPORT_YAML],
  ])(
    "gives pipeline YAML holding %s the hosted check's verdict on the same bytes",
    async (_label, yaml) => {
      // The hosted check reads the uploaded blob with this rule (CAN-7492).
      const hosted = findSharedMemberFileCredentialRule(
        new TextEncoder().encode(yaml),
      );
      const analysis = await analyse({ automationPipelines: [pipeline(yaml)] });
      expect(secretBlockers(analysis)).toEqual(
        hosted === null
          ? []
          : [
              expect.objectContaining({
                message: secretMessage(
                  'The pipeline "deploy"',
                  'pipeline.yaml',
                  hosted === 'unreadable'
                    ? null
                    : sharedSkillSecretRuleLabel(hosted),
                ),
              }),
            ],
      );
    },
  );

  it('lets asset, action, child pipeline and pipeline files that only name placeholders through', async () => {
    const home = folder({
      'data/notes.md': PLACEHOLDERS,
      'actions/build/notes.md': PLACEHOLDERS,
      'pipelines/notes.yml': `${PIPELINE_YAML}# ${PLACEHOLDERS}`,
    });
    const analysis = await analyse({
      homedir: home,
      automationPipelines: [
        pipeline(`${PIPELINE_YAML}# ${PLACEHOLDERS.trim()}\n`),
      ],
      fileAssets: [asset(home)],
      portableResources: [action(home), childPipeline(home)],
    });
    expect(secretBlockers(analysis)).toEqual([]);
    expect(analysis.summary.withheldFiles ?? []).toEqual([]);
    expect(uploaded(analysis)).toContain(PLACEHOLDERS.trim());
  });
});

describe('a result the final check blocked can never be uploaded or committed (CAN-7476)', () => {
  // A name the package check lets through and only the shared check catches,
  // so the final check is the one thing that blocks this pipeline.
  const HINT = `Run with NPM_TOKEN=npm_${'g'.repeat(8)} set.`;
  const PIPELINE = [
    'name: deploy',
    'on: dispatch',
    'dependencies:',
    '  - id: tool',
    '    kind: local_runtime',
    '    runtime: node',
    '    required: true',
    '    install:',
    `      instructions: ${HINT}`,
    'jobs:',
    '  build:',
    '    steps:',
    '      - id: compile',
    '        run: echo build',
    '',
  ].join('\n');
  const REFUSAL =
    'A requirement name in this package looks like it contains a secret (a credential variable). Rename it, then share again.';

  it('refuses the commit and the shared workflow before any upload request', async () => {
    const { analyzePackageRequest, createPackagedSharedPipeline } =
      await import('../../pipelines/pipeline-package-service');
    const summary = await analyzePackageRequest(
      { rawPipeline: PIPELINE },
      { persistDismissals: false },
    );
    expect(summary).toMatchObject({
      state: 'blocked',
      blockers: [
        {
          code: 'SUSPECTED_SECRET',
          message: REFUSAL,
          subject: '[redacted name]',
        },
      ],
    });
    expect(JSON.stringify(summary)).not.toContain(HINT);
    // The manifest's redacted ids no longer match each other, which is safe
    // only because nothing commits a blocked result.
    const commit = await invoke(SKILLS_CHANNELS.PACKAGE_COMMIT, {
      analysisId: summary.analysisId,
    });
    expect(commit).toMatchObject({
      ok: false,
      failure: {
        kind: 'dependency-review',
        stage: 'prepare',
        message: REFUSAL,
      },
    });
    const create = await createPackagedSharedPipeline({
      rawPipeline: PIPELINE,
      distributionMode: 'package',
      analysisId: summary.analysisId,
      selectedOptionalResourceIds: [],
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(create).toMatchObject({
      name: 'PackageAnalysisBlockedError',
      message: REFUSAL,
    });
    expect(requests).toEqual([]);
  });
});

// CAN-9910 S6+S8: desktop daemon routes for pipeline package installs/readiness/dismissals
// and automation run archive reads.
import * as s6s8Crypto from 'node:crypto';
import * as s6s8FsPromises from 'node:fs/promises';
import * as s6s8Os from 'node:os';
import * as s6s8Path from 'node:path';
import {
  AUTOMATION_GRANTS,
  PIPELINE_PACKAGE_GRANTS,
  PipelinePackageDismissalScopeSchema,
  PipelinePackageReviewParamsSchema,
  type CanopyCallerDescriptor,
  type PipelinePackageDismissalScope,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CanopyHandlerContext } from '@canopy/core-runtime/runtime/types';
import { createCorePipelinePackageDismissalHandlers } from '@canopy/core-runtime/node/pipeline/package-dismissals/commands';
import { pipelinePackageDismissalScopeKey } from '@canopy/core-runtime/node/pipeline/package-dismissals/scope-key';
import { createCorePipelinePackageInstallHandlers } from '@canopy/core-runtime/node/pipeline/package-installs/read';
import {
  createCorePipelinePackageInstallWriteHandlers,
  createPipelinePackageInstallWriter,
} from '@canopy/core-runtime/node/pipeline/store/daemon';
import * as s6s8DirectoryFlush from '@canopy/core-platform/directory-flush';
import { flushDirectory as s6s8FlushDirectory } from '@canopy/core-platform/directory-flush';
import type * as S6s8WriterModule from '@canopy/core-runtime/node/pipeline/store/daemon';
import {
  ensurePrivateLockDirectory as s6s8EnsurePrivateLockDirectory,
  withOwnerLockFile as s6s8WithOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import { PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { findCapabilityPackageInstallByOwner as s6s8FindInstall } from '../../pipelines/pipeline-package-install-store';
import { upsertCapabilityPackageInstall as s6s8FixtureUpsert } from '../../__tests__/helpers/package-install-writer';
import { createCorePipelinePackageReadinessHandlers } from '@canopy/core-runtime/node/pipeline/package-readiness/read';
import { createCoreAutomationRunListHandlers } from '@canopy/core-runtime/node/automation/run-list';
import * as electronDaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable as s6s8MarkUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import {
  getPipelinePackageReadinessInDaemon,
  reviewTemplatePackagesInDaemon,
  insertPackageInstallIfAbsentInDaemon,
  listPipelinePackageDismissalsInDaemon,
  listPipelinePackageInstallsInDaemon,
  releasePackageInstallsInDaemon,
  removePackageInstallInDaemon,
  repinPackageInstallLocalContentInDaemon,
  restorePackageInstallInDaemon,
  setPipelinePackageDismissalsInDaemon,
  upsertPackageInstallInDaemon,
} from '../../lib/daemon-pipeline-package-route';
import { listAutomationRunsInDaemon } from '../../lib/daemon-automation-run-route';

describe('desktop daemon routes for pipeline packages and automation run archive (CAN-9910 S6+S8)', () => {
  let routeDataRoot: string;

  beforeEach(async () => {
    routeDataRoot = await s6s8FsPromises.mkdtemp(
      s6s8Path.join(s6s8Os.tmpdir(), 's6s8-route-'),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await s6s8FsPromises.rm(routeDataRoot, { recursive: true, force: true });
  });

  function mockDaemonSession(
    grants: readonly string[] = [
      PIPELINE_PACKAGE_GRANTS.read,
      PIPELINE_PACKAGE_GRANTS.write,
    ],
    loseUpsertReply = false,
    flushDirectory = s6s8FlushDirectory,
  ): void {
    const installWriteHandlers = createCorePipelinePackageInstallWriteHandlers(
      createPipelinePackageInstallWriter({
        flushDirectory,
        storePath: s6s8Path.join(
          routeDataRoot,
          'pipeline-package-installs.json',
        ),
        lock: {
          ensurePrivateLockDirectory: s6s8EnsurePrivateLockDirectory,
          withOwnerLockFile: s6s8WithOwnerLockFile,
        },
      }),
    );
    const dismissalHandlers = createCorePipelinePackageDismissalHandlers({
      dataRoot: routeDataRoot,
    });
    const installHandlers = createCorePipelinePackageInstallHandlers({
      dataRoot: routeDataRoot,
    });
    const readinessHandlers = createCorePipelinePackageReadinessHandlers({
      dataRoot: routeDataRoot,
      readStoredPipelineText: () => null,
      probeRequirement: () =>
        Promise.resolve({ status: 'unknown', detail: 'unprobed' }),
    });
    const automationRunHandlers = createCoreAutomationRunListHandlers({
      dataRoot: routeDataRoot,
    });

    const contextFor = (
      caller: CanopyCallerDescriptor,
    ): CanopyHandlerContext => ({
      requestId: 'req-s6s8',
      caller,
      metadata: { idempotencyKey: 'idem-s6s8' },
      signal: new AbortController().signal,
    });

    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'test-authority',
        canonicalDataRoot: routeDataRoot,
      });

    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: (caller: CanopyCallerDescriptor) => {
          const ctx = contextFor({
            ...caller,
            // Only the package grants vary; the others stay as sent.
            grants: caller.grants.filter(
              (grant) =>
                !grant.startsWith('core.pipeline.package.') ||
                grants.includes(grant),
            ),
          });
          const sessionSignal = new AbortController().signal;
          return Promise.resolve({
            client: {
              signal: sessionSignal,
              query: (name: string, params: unknown) => {
                if (name === 'core.pipeline.package.dismissal.list') {
                  return dismissalHandlers[
                    'core.pipeline.package.dismissal.list'
                  ](params as never, ctx);
                }
                if (name === 'core.pipeline.package.installs.list') {
                  return installHandlers['core.pipeline.package.installs.list'](
                    params as never,
                    ctx,
                  );
                }
                if (name === 'core.pipeline.package.readiness.review') {
                  return readinessHandlers[name](
                    PipelinePackageReviewParamsSchema.parse(params),
                    ctx,
                  );
                }
                if (name === 'core.pipeline.package.readiness.get') {
                  return readinessHandlers[
                    'core.pipeline.package.readiness.get'
                  ](params as never, ctx);
                }
                if (name === 'core.automation.run.list') {
                  return automationRunHandlers['core.automation.run.list'](
                    params as never,
                    ctx,
                  );
                }
                throw new Error(`Unexpected query: ${name}`);
              },
              instruction: (
                name: string,
                params: unknown,
                options?: { metadata?: CanopyHandlerContext['metadata'] },
              ) => {
                if (name === 'core.pipeline.package.dismissal.set') {
                  return dismissalHandlers[
                    'core.pipeline.package.dismissal.set'
                  ](params as never, ctx);
                }
                if (name in installWriteHandlers) {
                  const op = name as keyof typeof installWriteHandlers;
                  // What reaches the daemon is what the wire schema admits.
                  const parsed =
                    PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS[op].params.parse(
                      params,
                    );
                  // Each call carries its own idempotency key, as on the wire.
                  const result = installWriteHandlers[op](parsed as never, {
                    ...ctx,
                    metadata: options?.metadata ?? ctx.metadata,
                  });
                  if (
                    loseUpsertReply &&
                    op === 'core.pipeline.packageInstalls.upsert'
                  )
                    return result.then(() => {
                      throw s6s8MarkUnreachable(
                        new Error('socket closed'),
                        'connection_lost',
                      );
                    });
                  return result;
                }
                throw new Error(`Unexpected instruction: ${name}`);
              },
            },
          });
        },
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
  }

  it('round-trips core.pipeline.package.dismissal.set -> core.pipeline.package.dismissal.list over the desktop daemon route for pipelines:package-readiness', async () => {
    mockDaemonSession();
    const scope: PipelinePackageDismissalScope = {
      worktree: { projectId: 'proj-1', worktreeId: 'wt-1', repoId: 'repo-1' },
      pipeline: { pipelineId: 'pipe-route' },
    };
    expect(await listPipelinePackageDismissalsInDaemon(scope)).toEqual({
      status: 'missing',
      dismissals: [],
    });
    expect(
      await setPipelinePackageDismissalsInDaemon(scope, [
        { provider: 'claude', token: '/review' },
        { provider: 'codex', token: '$skill:lint' },
      ]),
    ).toEqual({ outcome: 'replaced' });
    const listed = await listPipelinePackageDismissalsInDaemon(scope);
    expect(listed.status).toBe('ok');
    expect(
      listed.dismissals.map(({ provider, token }) => ({ provider, token })),
    ).toEqual([
      { provider: 'claude', token: '/review' },
      { provider: 'codex', token: '$skill:lint' },
    ]);
  });

  it('routes a template review to the daemon before reading device state and fails closed on grant refusal', async () => {
    mockDaemonSession();
    const requirement = {
      kind: 'model' as const,
      displayName: 'local',
      id: 'model:local',
      required: true,
      affectedSteps: [],
      setupHint: '',
    };
    const packages = [{ environmentRequirements: [requirement] }];
    const observe = jest.fn(() =>
      Promise.resolve([
        { source: 'ollama' as const, ready: true, installed: false },
      ]),
    );
    expect(
      await reviewTemplatePackagesInDaemon(packages, observe),
    ).toMatchObject({
      status: 'setup_required',
      distributionMode: 'package',
      requirements: [{ ...requirement, status: 'missing' }],
    });
    expect(observe).toHaveBeenCalledWith([
      { kind: 'model', displayName: 'local' },
    ]);
    expect(
      PipelinePackageReviewParamsSchema.safeParse({
        packages: Array(27).fill(packages[0]),
      }).success,
    ).toBe(false);
    mockDaemonSession([]);
    await expect(
      reviewTemplatePackagesInDaemon(packages, observe),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('serves chat-project:template-package-readiness with core.pipeline.package.readiness.review on the daemon, observing device facts in main only', async () => {
    mockDaemonSession();
    await registerTemplatePackageChannels();
    const service = await import('../../pipelines/pipeline-package-service');
    const observe = jest
      .spyOn(service, 'observeTemplatePackageProbes')
      .mockResolvedValue([{ source: 'ollama', ready: true, installed: false }]);
    const requirement = {
      kind: 'model' as const,
      displayName: 'local',
      id: 'model:local',
      required: true,
      affectedSteps: [],
      setupHint: '',
    };
    await expect(
      callChannel(IPC_CHANNELS.chatProjectTemplatePackageReadiness, {
        packages: [{ environmentRequirements: [requirement] }],
      }),
    ).resolves.toMatchObject({
      status: 'setup_required',
      distributionMode: 'package',
      requirements: [{ ...requirement, status: 'missing' }],
    });
    expect(observe).toHaveBeenCalledWith([
      { kind: 'model', displayName: 'local' },
    ]);
    // Over the review's package bound: refused in main, nothing observed.
    await expect(
      callChannel(IPC_CHANNELS.chatProjectTemplatePackageReadiness, {
        packages: Array(27).fill({ environmentRequirements: [requirement] }),
      }),
    ).rejects.toThrow('capability package review');
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('routes core.pipeline.package.installs.list (pipelines:package-installs-list) and core.pipeline.package.readiness.get (pipelines:package-readiness) through the desktop daemon route', async () => {
    mockDaemonSession();
    const hash = s6s8Crypto
      .createHash('sha256')
      .update('name: demo\n')
      .digest('hex');
    await s6s8FsPromises.writeFile(
      s6s8Path.join(routeDataRoot, 'pipeline-package-installs.json'),
      JSON.stringify({
        version: 1,
        records: [
          {
            owner: { kind: 'pipeline', localPipelineId: 'pipe-1' },
            pipelineContentHash: hash,
            distributionMode: 'definition_only',
            installedAt: '2026-12-09T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );
    expect(await listPipelinePackageInstallsInDaemon()).toEqual([
      {
        localPipelineId: 'pipe-1',
        pipelineContentHash: hash,
        distributionMode: 'definition_only',
        installedAt: '2026-12-09T00:00:00.000Z',
      },
    ]);
    expect(await getPipelinePackageReadinessInDaemon('pipe-unknown')).toEqual({
      status: 'ready',
      requirements: [],
    });
  });

  it('writes the install ledger through core.pipeline.packageInstalls.{upsert,insertIfAbsent,repinLocalContent,remove} over the desktop daemon route (CAN-9910, Audit #430)', async () => {
    mockDaemonSession();
    const hashOf = (text: string): string =>
      s6s8Crypto.createHash('sha256').update(text).digest('hex');
    const storePath = s6s8Path.join(
      routeDataRoot,
      'pipeline-package-installs.json',
    );
    const automation = {
      kind: 'automation' as const,
      localAutomationId: 'auto_1',
    };
    const skill = { kind: 'skill' as const, localId: 'skill-1' };
    await upsertPackageInstallInDaemon({
      owner: { kind: 'pipeline', localPipelineId: 'pipe-1' },
      pipelineContentHash: hashOf('pipe'),
      distributionMode: 'definition_only',
      installedAt: '2026-12-17T00:00:00.000Z',
      // Not a ledger field: dropped before it reaches the daemon.
      ...({ stray: true } as object),
    });
    await upsertPackageInstallInDaemon({
      owner: automation,
      pipelineContentHash: hashOf('auto'),
      packageDigest: `pp:v1:${'a'.repeat(43)}`,
      installedAt: '2026-12-17T00:00:00.000Z',
    });
    const fallback = {
      owner: skill,
      originExternalId: 'skill-remote',
      pipelineContentHash: hashOf('skill'),
      distributionMode: 'definition_only' as const,
      installedAt: '2026-12-17T00:00:00.000Z',
    };
    expect(await insertPackageInstallIfAbsentInDaemon(fallback)).toBe(true);
    expect(
      await insertPackageInstallIfAbsentInDaemon({
        ...fallback,
        originExternalId: 'other-remote',
      }),
    ).toBe(false);
    expect(
      await repinPackageInstallLocalContentInDaemon(
        automation,
        hashOf('stale'),
        hashOf('next'),
      ),
    ).toBe(false);
    expect(
      await repinPackageInstallLocalContentInDaemon(
        automation,
        hashOf('auto'),
        hashOf('next'),
      ),
    ).toBe(true);
    expect(
      await s6s8FindInstall(s6s8Path.dirname(storePath), automation),
    ).toMatchObject({
      localContentHash: hashOf('next'),
    });
    expect(
      await s6s8FindInstall(s6s8Path.dirname(storePath), skill),
    ).toMatchObject({
      originExternalId: 'skill-remote',
    });
    expect(await listPipelinePackageInstallsInDaemon()).toEqual([
      {
        localPipelineId: 'pipe-1',
        pipelineContentHash: hashOf('pipe'),
        distributionMode: 'definition_only',
        installedAt: '2026-12-17T00:00:00.000Z',
      },
    ]);
    expect(
      JSON.stringify(
        JSON.parse(await s6s8FsPromises.readFile(storePath, 'utf8')),
      ),
    ).not.toContain('stray');
    await removePackageInstallInDaemon({
      kind: 'pipeline',
      localPipelineId: 'pipe-1',
    });
    expect(await listPipelinePackageInstallsInDaemon()).toEqual([]);
  });

  it('routes skills:record-share-origin through core.pipeline.packageInstalls.insertIfAbsent on core-daemon and fails closed when unavailable (CAN-9911)', async () => {
    mockDaemonSession();
    const { recordSkillShareOriginForCaller } =
      await import('../skill-handlers');
    const hashA = s6s8Crypto
      .createHash('sha256')
      .update('---\nname: origin-skill\n---\nBody A\n')
      .digest('hex');
    const hashB = s6s8Crypto
      .createHash('sha256')
      .update('---\nname: origin-skill\n---\nBody B\n')
      .digest('hex');
    const storePath = s6s8Path.join(
      routeDataRoot,
      'pipeline-package-installs.json',
    );
    const owner = { kind: 'skill' as const, localId: 'origin-skill' };

    // IPC handler path: first call records a definition_only row in the daemon ledger.
    await invoke(SKILLS_CHANNELS.RECORD_SHARE_ORIGIN, {
      localId: 'origin-skill',
      originExternalId: 'share-origin-1',
      contentHash: hashA,
    });
    const storedAfterFirst = await s6s8FindInstall(routeDataRoot, owner);
    expect(storedAfterFirst).toMatchObject({
      owner,
      originExternalId: 'share-origin-1',
      pipelineContentHash: hashA,
      distributionMode: 'definition_only',
    });
    expect(
      JSON.parse(await s6s8FsPromises.readFile(storePath, 'utf8')),
    ).toMatchObject({
      version: 2,
      writer: 'core-daemon',
    });

    // Second call for the same skill preserves the original pin (insert-if-absent).
    await recordSkillShareOriginForCaller({
      localId: 'origin-skill',
      originExternalId: 'share-origin-2',
      contentHash: hashB,
    });
    expect(await s6s8FindInstall(routeDataRoot, owner)).toEqual(
      storedAfterFirst,
    );

    // Malformed content hash is rejected before any daemon write.
    await expect(
      recordSkillShareOriginForCaller({
        localId: 'origin-skill-bad',
        originExternalId: 'share-origin-bad',
        contentHash: 'not-a-sha256',
      }),
    ).rejects.toThrow('Invalid pipeline package install record');
    expect(
      await s6s8FindInstall(routeDataRoot, {
        kind: 'skill',
        localId: 'origin-skill-bad',
      }),
    ).toBeNull();

    // Daemon outage fails closed with no Electron-main fallback write.
    jest.restoreAllMocks();
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockRejectedValue(new Error('daemon down'));
    await expect(
      recordSkillShareOriginForCaller({
        localId: 'origin-skill-offline',
        originExternalId: 'share-origin-offline',
        contentHash: hashA,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(
      await s6s8FindInstall(routeDataRoot, {
        kind: 'skill',
        localId: 'origin-skill-offline',
      }),
    ).toBeNull();
  }, 30_000);

  it('keeps every row when independent daemon writers write the install ledger at once (only the owner lock orders them)', async () => {
    const hash = s6s8Crypto.createHash('sha256').update('x').digest('hex');
    const storePath = s6s8Path.join(
      routeDataRoot,
      'pipeline-package-installs.json',
    );
    // A second copy of the writer module has its own per-path queue, as the
    // daemon process does; only the cross-process owner lock orders it
    // against the independent fixture writer.
    let daemonWriterModule: typeof S6s8WriterModule | undefined;
    jest.isolateModules(() => {
      daemonWriterModule = jest.requireActual<typeof S6s8WriterModule>(
        '@canopy/core-runtime/node/pipeline/store/daemon',
      );
    });
    if (!daemonWriterModule) throw new Error('writer module not loaded');
    expect(daemonWriterModule.createPipelinePackageInstallWriter).not.toBe(
      createPipelinePackageInstallWriter,
    );
    const daemonWriter = daemonWriterModule.createPipelinePackageInstallWriter({
      flushDirectory: s6s8FlushDirectory,
      storePath,
      lock: {
        ensurePrivateLockDirectory: s6s8EnsurePrivateLockDirectory,
        withOwnerLockFile: s6s8WithOwnerLockFile,
      },
    });
    const row = (localId: string): Parameters<typeof s6s8FixtureUpsert>[1] => ({
      owner: { kind: 'skill' as const, localId },
      pipelineContentHash: hash,
      distributionMode: 'definition_only' as const,
      installedAt: '2026-12-17T00:00:00.000Z',
    });
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        index % 2 === 0
          ? daemonWriter.upsert(row(`daemon-${index}`))
          : s6s8FixtureUpsert(storePath, row(`main-${index}`)),
      ),
    );
    const written = JSON.parse(
      await s6s8FsPromises.readFile(storePath, 'utf8'),
    ) as { records: { owner: { localId: string } }[] };
    expect(
      written.records.map((record) => record.owner.localId).sort(),
    ).toEqual(
      Array.from({ length: 12 }, (_, index) =>
        index % 2 === 0 ? `daemon-${index}` : `main-${index}`,
      ).sort(),
    );
  });

  it("answers a replayed key from the first write, never inherits a gone request's cancel, and marks the commit boundary (core.pipeline.packageInstalls.*)", async () => {
    const hash = s6s8Crypto.createHash('sha256').update('x').digest('hex');
    let releaseLock: () => void = () => undefined;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let writes = 0;
    const handlers = createCorePipelinePackageInstallWriteHandlers(
      createPipelinePackageInstallWriter({
        flushDirectory: s6s8FlushDirectory,
        storePath: s6s8Path.join(
          routeDataRoot,
          'pipeline-package-installs.json',
        ),
        lock: {
          ensurePrivateLockDirectory: s6s8EnsurePrivateLockDirectory,
          withOwnerLockFile: async (lockPath, operation, options) => {
            await lockHeld;
            return s6s8WithOwnerLockFile(lockPath, operation, options);
          },
        },
        writeText: async (target, text) => {
          writes += 1;
          await s6s8FsPromises.writeFile(target, text, 'utf8');
        },
      }),
    );
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:pipeline-packages',
      authorityId: 'test-authority',
      interfaceKind: 'desktop',
      grants: [PIPELINE_PACKAGE_GRANTS.write],
    };
    const contextOf = (
      controller: AbortController,
      idempotencyKey: string,
      markDispatched: () => void,
    ): CanopyHandlerContext => ({
      requestId: 'req-replay',
      caller,
      metadata: { idempotencyKey },
      signal: controller.signal,
      markDispatched,
    });
    const record = {
      owner: { kind: 'skill' as const, localId: 'skill-1' },
      pipelineContentHash: hash,
      distributionMode: 'definition_only' as const,
      installedAt: '2026-12-17T00:00:00.000Z',
    };
    const first = new AbortController();
    const retry = new AbortController();
    const marks: string[] = [];
    const firstCall = handlers['core.pipeline.packageInstalls.upsert'](
      { record },
      contextOf(first, 'key-1', () => marks.push('first')),
    );
    // The first request goes (a lost connection) while the write waits for
    // the lock; the resend under the same key joins it and stays live.
    first.abort(new Error('connection lost'));
    const retryCall = handlers['core.pipeline.packageInstalls.upsert'](
      { record },
      contextOf(retry, 'key-1', () => marks.push('retry')),
    );
    await expect(
      handlers['core.pipeline.packageInstalls.upsert'](
        { record: { ...record, originExternalId: 'other' } },
        contextOf(new AbortController(), 'key-1', () => undefined),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    releaseLock();
    await expect(retryCall).resolves.toEqual({});
    // The abandoned first write never passed its commit boundary, so it
    // stopped without writing; only the resend wrote, once.
    await expect(firstCall).rejects.toThrow('connection lost');
    expect(writes).toBe(1);
    expect(marks).toEqual(['retry']);
    // A resend that joins a live write is marked at the same boundary.
    const third = new AbortController();
    const fourth = new AbortController();
    const joined: string[] = [];
    const thirdCall = handlers['core.pipeline.packageInstalls.remove'](
      { owner: record.owner },
      contextOf(third, 'key-3', () => joined.push('third')),
    );
    const fourthCall = handlers['core.pipeline.packageInstalls.remove'](
      { owner: record.owner },
      contextOf(fourth, 'key-3', () => joined.push('fourth')),
    );
    third.abort(new Error('connection lost'));
    await expect(fourthCall).resolves.toEqual({});
    await expect(thirdCall).resolves.toEqual({});
    expect(joined.sort()).toEqual(['fourth', 'third']);
    expect(writes).toBe(2);
    await handlers['core.pipeline.packageInstalls.upsert'](
      { record },
      contextOf(new AbortController(), 'key-4', () => undefined),
    );
    expect(writes).toBe(3);
    // A replay after it settled answers the first result and writes nothing.
    await expect(
      handlers['core.pipeline.packageInstalls.upsert'](
        { record },
        contextOf(new AbortController(), 'key-1', () => undefined),
      ),
    ).resolves.toEqual({});
    expect(writes).toBe(3);

    // A write every request left before it took the lock never lands.
    let releaseSecond: () => void = () => undefined;
    const secondLock = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const gated = createCorePipelinePackageInstallWriteHandlers(
      createPipelinePackageInstallWriter({
        flushDirectory: s6s8FlushDirectory,
        storePath: s6s8Path.join(
          routeDataRoot,
          'pipeline-package-installs.json',
        ),
        lock: {
          ensurePrivateLockDirectory: s6s8EnsurePrivateLockDirectory,
          withOwnerLockFile: async (lockPath, operation, options) => {
            await secondLock;
            return s6s8WithOwnerLockFile(lockPath, operation, options);
          },
        },
      }),
    );
    const gone = new AbortController();
    let dispatched = false;
    const removal = gated['core.pipeline.packageInstalls.remove'](
      { owner: record.owner },
      contextOf(gone, 'key-2', () => {
        dispatched = true;
      }),
    );
    gone.abort(new Error('cancelled'));
    releaseSecond();
    await expect(removal).rejects.toBeDefined();
    expect(dispatched).toBe(false);
    expect(await s6s8FindInstall(routeDataRoot, record.owner)).not.toBeNull();
  });

  it('replays the original package swap and refusal after daemon restart without replacing a later pin (CAN-9910)', async () => {
    const storePath = s6s8Path.join(
      routeDataRoot,
      'pipeline-package-installs.json',
    );
    const restart = (): ReturnType<
      typeof createCorePipelinePackageInstallWriteHandlers
    > =>
      createCorePipelinePackageInstallWriteHandlers(
        createPipelinePackageInstallWriter({
          flushDirectory: s6s8FlushDirectory,
          storePath,
          lock: {
            ensurePrivateLockDirectory: s6s8EnsurePrivateLockDirectory,
            withOwnerLockFile: s6s8WithOwnerLockFile,
          },
        }),
      );
    const context = (idempotencyKey: string): CanopyHandlerContext => ({
      requestId: 'restart',
      metadata: { idempotencyKey },
      signal: new AbortController().signal,
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pipeline-packages',
        authorityId: 'test-authority',
        interfaceKind: 'desktop',
        grants: [PIPELINE_PACKAGE_GRANTS.write],
      },
    });
    const owner = {
      kind: 'automation' as const,
      localAutomationId: 'scheduled',
    };
    const record = {
      owner,
      pipelineContentHash: s6s8Crypto
        .createHash('sha256')
        .update('workflow')
        .digest('hex'),
      packageDigest: 'pp:v1:' + 'A'.repeat(43),
      installedAt: '2026-12-17T00:00:00.000Z',
    };
    const replace = { owner, expected: null, replacement: record };
    const swap = restart()['core.pipeline.packageInstalls.restore'];
    expect(await swap(replace, context('first'))).toEqual({ restored: true });
    expect(await swap(replace, context('second'))).toEqual({ restored: false });
    const newer = { ...record, packageDigest: 'pp:v1:' + 'B'.repeat(43) };
    await s6s8FixtureUpsert(storePath, newer);
    const replay = restart()['core.pipeline.packageInstalls.restore'];
    expect(await replay(replace, context('first'))).toEqual({ restored: true });
    await expect(
      replay({ ...replace, replacement: newer }, context('first')),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    expect(await s6s8FindInstall(s6s8Path.dirname(storePath), owner)).toEqual(
      newer,
    );
    await restart()['core.pipeline.packageInstalls.remove'](
      { owner },
      context('third'),
    );
    expect(
      await restart()['core.pipeline.packageInstalls.restore'](
        replace,
        context('second'),
      ),
    ).toEqual({ restored: false });
    expect(
      await s6s8FindInstall(s6s8Path.dirname(storePath), owner),
    ).toBeNull();
  });

  it('backs up the exact v1 ledger before fencing older writers and restores its rows (CAN-9910)', async () => {
    mockDaemonSession();
    const store = s6s8Path.join(
      routeDataRoot,
      'pipeline-package-installs.json',
    );
    const before = {
      owner: { kind: 'skill' as const, localId: 'original' },
      pipelineContentHash: 'a'.repeat(64),
      distributionMode: 'definition_only' as const,
      installedAt: '2026-12-17T00:00:00.000Z',
    };
    const source = JSON.stringify({ version: 1, records: [before] }) + '\n';
    await s6s8FsPromises.writeFile(store, source);
    await upsertPackageInstallInDaemon({
      ...before,
      owner: { kind: 'skill', localId: 'additional' },
    });
    expect(
      JSON.parse(await s6s8FsPromises.readFile(store, 'utf8')),
    ).toMatchObject({
      version: 2,
      writer: 'core-daemon',
      receipts: [expect.anything()],
    });
    const backup =
      store +
      '.v1-' +
      s6s8Crypto.createHash('sha256').update(source).digest('hex') +
      '.bak';
    expect(await s6s8FsPromises.readFile(backup, 'utf8')).toBe(source);
    expect(await s6s8FindInstall(routeDataRoot, before.owner)).toEqual(before);
    const restored = s6s8Path.join(routeDataRoot, 'restored');
    await s6s8FsPromises.mkdir(restored);
    await s6s8FsPromises.copyFile(
      backup,
      s6s8Path.join(restored, 'pipeline-package-installs.json'),
    );
    expect(await s6s8FindInstall(restored, before.owner)).toEqual(before);
    expect(
      await s6s8FindInstall(restored, { kind: 'skill', localId: 'additional' }),
    ).toBeNull();
  });

  it('flushes the ledger directory through the host before acknowledging the pin (CAN-9910)', async () => {
    const flushDirectory = jest.fn(s6s8FlushDirectory);
    const writer = createPipelinePackageInstallWriter({
      storePath: s6s8Path.join(routeDataRoot, 'pipeline-package-installs.json'),
      lock: {
        ensurePrivateLockDirectory: s6s8EnsurePrivateLockDirectory,
        withOwnerLockFile: s6s8WithOwnerLockFile,
      },
      flushDirectory,
    });
    await writer.upsert({
      owner: { kind: 'skill', localId: 'host-flush' },
      pipelineContentHash: 'a'.repeat(64),
      distributionMode: 'definition_only',
      installedAt: '2026-12-18T00:00:00.000Z',
    });
    expect(flushDirectory).toHaveBeenCalledWith(routeDataRoot);
  });

  it('does not acknowledge an unflushed pin just because the renamed file is visible (CAN-9910)', async () => {
    const flush = jest.fn(() =>
      Promise.reject(new Error('Directory flush failed')),
    );
    mockDaemonSession(undefined, false, flush);
    const row = {
      owner: { kind: 'skill' as const, localId: 'unflushed' },
      pipelineContentHash: 'a'.repeat(64),
      distributionMode: 'definition_only' as const,
      installedAt: '2026-12-18T00:00:00.000Z',
    };
    await expect(upsertPackageInstallInDaemon(row)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.packageInstalls.flushFailed',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(flush.mock.calls.length).toBeGreaterThan(1);
    expect(await s6s8FindInstall(routeDataRoot, row.owner)).toEqual(row);
  }, 30_000);

  it('confirms a committed skill pin after every upsert reply is lost (CAN-9910)', async () => {
    mockDaemonSession(undefined, true);
    const row = {
      owner: { kind: 'skill' as const, localId: 'reply-lost' },
      pipelineContentHash: 'a'.repeat(64),
      packageDigest: `pp:v1:${'b'.repeat(43)}`,
      supportingFilesComplete: true,
      installedAt: '2026-12-18T00:00:00.000Z',
    };
    await expect(upsertPackageInstallInDaemon(row)).resolves.toBeUndefined();
    expect(await s6s8FindInstall(routeDataRoot, row.owner)).toEqual(row);
  }, 30_000);

  it('refuses to confirm a lost-reply upsert when parent directory durability cannot be confirmed (CAN-9910)', async () => {
    mockDaemonSession(undefined, true);
    const flushSpy = jest
      .spyOn(s6s8DirectoryFlush, 'flushDirectory')
      .mockRejectedValue(new Error('Directory flush failed'));
    const row = {
      owner: { kind: 'skill' as const, localId: 'reply-lost-unflushed' },
      pipelineContentHash: 'a'.repeat(64),
      packageDigest: `pp:v1:${'c'.repeat(43)}`,
      supportingFilesComplete: true,
      installedAt: '2026-12-18T00:00:00.000Z',
    };
    try {
      await expect(upsertPackageInstallInDaemon(row)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(flushSpy).toHaveBeenCalledWith(routeDataRoot);
    } finally {
      flushSpy.mockRestore();
    }
  }, 30_000);

  it('rolls back a skill install ledger row after flushFailed and preserves files if ledger rollback also fails (CAN-9910)', async () => {
    const mainPaths = await import('../../lib/paths');
    const skillPaths = await import('../paths');
    const { installSubjectCapabilityPackage } =
      await import('../skill-package-install');
    const { computePipelinePackageDigestSync } =
      await import('@canopy/desktop-shared/node');
    const packagesRoot = s6s8Path.join(
      routeDataRoot,
      'pipeline-packages',
      'v1',
    );
    jest.spyOn(mainPaths, 'getDataDir').mockReturnValue(routeDataRoot);
    jest
      .spyOn(mainPaths, 'getPipelinePackagesDir')
      .mockReturnValue(packagesRoot);
    // The skill store materializes packages under the data dir's custom
    // source (CAN-9911), so files are read where the store writes them.
    const skillsRoot = skillPaths.getSourceDir('custom:app');
    await s6s8FsPromises.mkdir(skillsRoot, { recursive: true });

    const skillBytes = Buffer.from('# Demo Skill\n', 'utf8');
    const skillSha = s6s8Crypto
      .createHash('sha256')
      .update(skillBytes)
      .digest('hex');
    // The import writes SKILL.md itself; the install copies supporting files.
    const refBytes = Buffer.from('reference\n', 'utf8');
    const refSha = s6s8Crypto
      .createHash('sha256')
      .update(refBytes)
      .digest('hex');
    const writeImportedSkill = async (localName: string): Promise<void> => {
      await s6s8FsPromises.mkdir(s6s8Path.join(skillsRoot, localName), {
        recursive: true,
      });
      await s6s8FsPromises.writeFile(
        s6s8Path.join(skillsRoot, localName, 'SKILL.md'),
        skillBytes,
      );
    };
    const manifest = {
      version: 1 as const,
      pipelineContentHash: skillSha,
      resources: [
        {
          id: 'res-skill-1',
          kind: 'standalone_skill' as const,
          displayName: 'demo-skill',
          sourceLabel: 'Custom',
          sourceVisibility: 'local' as const,
          invocationKeys: ['/demo-skill'],
          dependencyResourceIds: [],
          trees: [
            {
              provider: 'claude' as const,
              runtimeKind: 'standalone_skill' as const,
              rootName: 'demo-skill',
              entries: [
                {
                  path: 'SKILL.md',
                  sha256: skillSha,
                  size: skillBytes.length,
                  mode: 'read' as const,
                },
                {
                  path: 'reference.md',
                  sha256: refSha,
                  size: refBytes.length,
                  mode: 'read' as const,
                },
              ],
            },
          ],
        },
      ],
      bindings: [
        {
          target: 'subject' as const,
          resourceIds: ['res-skill-1'],
        },
      ],
      environmentRequirements: [],
      totalFiles: 2,
      totalBytes: skillBytes.length + refBytes.length,
    };
    const digest = computePipelinePackageDigestSync(manifest);
    const makeRequest = (
      localId: string,
      rootName: string,
    ): Parameters<typeof installSubjectCapabilityPackage>[0] => ({
      owner: { kind: 'skill' as const, localId },
      packageRef: {
        digest,
        version: 1 as const,
      },
      download: { digest, manifest },
      fetchBlob: (sha256) =>
        Promise.resolve(
          new Uint8Array(sha256 === refSha ? refBytes : skillBytes),
        ),
      primarySkill: {
        localName: rootName,
        rootName: 'demo-skill',
      },
    });

    // Case 1: flush fails during upsert (after rename), then succeeds on rollback restore.
    let failCount = 4; // 1 initial attempt + 3 keyed resends of upsert
    const transientFlush = jest.fn((dir: string) => {
      if (failCount > 0) {
        failCount -= 1;
        return Promise.reject(new Error('Transient flush failure'));
      }
      return s6s8FlushDirectory(dir);
    });
    mockDaemonSession(undefined, false, transientFlush);
    const owner1 = {
      kind: 'skill' as const,
      localId: 'custom:app/demo-transient',
    };
    await writeImportedSkill('demo-transient');
    await expect(
      installSubjectCapabilityPackage(
        makeRequest(owner1.localId, 'demo-transient'),
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.packageInstalls.flushFailed' },
    });
    expect(await s6s8FindInstall(routeDataRoot, owner1)).toBeNull();
    // The ledger was put back, so the copied supporting file is undone.
    await expect(
      s6s8FsPromises.stat(
        s6s8Path.join(skillsRoot, 'demo-transient', 'reference.md'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Case 2: the upsert's rename lands but its flush fails, and the daemon
    // is then unreachable for the rollback restore, so the visible row stays.
    // Do not delete skill files out from under an un-reverted ledger pin.
    const persistentFlush = jest.fn(() =>
      Promise.reject(new Error('Persistent flush failure')),
    );
    mockDaemonSession(undefined, false, persistentFlush);
    const route = await import('../../lib/daemon-pipeline-package-route');
    const restoreSpy = jest
      .spyOn(route, 'restorePackageInstallInDaemon')
      .mockRejectedValue(new Error('The background service is unavailable.'));
    const owner2 = {
      kind: 'skill' as const,
      localId: 'custom:app/demo-persistent',
    };
    await writeImportedSkill('demo-persistent');
    try {
      await expect(
        installSubjectCapabilityPackage(
          makeRequest(owner2.localId, 'demo-persistent'),
        ),
      ).rejects.toThrow(/rollback was incomplete/);
      expect(restoreSpy).toHaveBeenCalled();
    } finally {
      restoreSpy.mockRestore();
    }
    expect(await s6s8FindInstall(routeDataRoot, owner2)).not.toBeNull();
    expect(
      await s6s8FsPromises.readFile(
        s6s8Path.join(skillsRoot, 'demo-persistent', 'reference.md'),
        'utf8',
      ),
    ).toBe('reference\n');

    // Case 3: the upsert's outcome is unknown and the restore throws while
    // the previous row (none) is still what the ledger shows. The upsert can
    // still land after that read, so the files stay.
    mockDaemonSession();
    const lateUpsert = jest
      .spyOn(route, 'upsertPackageInstallInDaemon')
      .mockRejectedValue(new Error('The background service is unavailable.'));
    const lateRestore = jest
      .spyOn(route, 'restorePackageInstallInDaemon')
      .mockRejectedValue(new Error('The background service is unavailable.'));
    const owner3 = {
      kind: 'skill' as const,
      localId: 'custom:app/demo-late',
    };
    await writeImportedSkill('demo-late');
    try {
      await expect(
        installSubjectCapabilityPackage(
          makeRequest(owner3.localId, 'demo-late'),
        ),
      ).rejects.toThrow(/rollback was incomplete/);
      expect(lateUpsert).toHaveBeenCalled();
      expect(lateRestore).toHaveBeenCalled();
    } finally {
      lateUpsert.mockRestore();
      lateRestore.mockRestore();
    }
    expect(await s6s8FindInstall(routeDataRoot, owner3)).toBeNull();
    expect(
      await s6s8FsPromises.readFile(
        s6s8Path.join(skillsRoot, 'demo-late', 'reference.md'),
        'utf8',
      ),
    ).toBe('reference\n');
  }, 60_000);

  it('resends a write whose reply was lost under the same idempotency key (core.pipeline.packageInstalls.remove)', async () => {
    const keys: string[] = [];
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'test-authority',
        canonicalDataRoot: routeDataRoot,
      });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: () =>
          Promise.resolve({
            client: {
              signal: new AbortController().signal,
              instruction: (
                _name: string,
                _params: unknown,
                options: { metadata: { idempotencyKey: string } },
              ) => {
                keys.push(options.metadata.idempotencyKey);
                if (keys.length === 1)
                  return Promise.reject(
                    s6s8MarkUnreachable(
                      new Error('socket closed'),
                      'connection_lost',
                    ),
                  );
                return Promise.resolve({});
              },
            },
          }),
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
    await removePackageInstallInDaemon({
      kind: 'pipeline',
      localPipelineId: 'pipe-1',
    });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  /** Two writers with their own queues, ordered only by the owner lock. */
  function twoProcessWriters(): {
    storePath: string;
    main: ReturnType<typeof createPipelinePackageInstallWriter>;
    daemon: ReturnType<typeof createPipelinePackageInstallWriter>;
  } {
    const storePath = s6s8Path.join(
      routeDataRoot,
      'pipeline-package-installs.json',
    );
    let isolated: typeof S6s8WriterModule | undefined;
    jest.isolateModules(() => {
      isolated = jest.requireActual<typeof S6s8WriterModule>(
        '@canopy/core-runtime/node/pipeline/store/daemon',
      );
    });
    if (!isolated) throw new Error('writer module not loaded');
    const lock = {
      ensurePrivateLockDirectory: s6s8EnsurePrivateLockDirectory,
      withOwnerLockFile: s6s8WithOwnerLockFile,
    };
    return {
      storePath,
      main: createPipelinePackageInstallWriter({
        flushDirectory: s6s8FlushDirectory,
        storePath,
        lock,
      }),
      daemon: isolated.createPipelinePackageInstallWriter({
        flushDirectory: s6s8FlushDirectory,
        storePath,
        lock,
      }),
    };
  }

  it('never lets an undo overwrite a newer pin written at the same time, in either order (core.pipeline.packageInstalls.restore)', async () => {
    const { storePath, main, daemon } = twoProcessWriters();
    const hash = s6s8Crypto.createHash('sha256').update('x').digest('hex');
    const owner = {
      kind: 'automation' as const,
      localAutomationId: 'auto_race',
    };
    const pin = (
      letter: string,
      at: string,
    ): Parameters<typeof s6s8FixtureUpsert>[1] => ({
      owner,
      pipelineContentHash: hash,
      packageDigest: `pp:v1:${letter.repeat(43)}`,
      installedAt: at,
    });
    const old = pin('A', '2026-12-17T00:00:00.000Z');
    const wrote = pin('B', '2026-12-17T00:00:01.000Z');
    const newer = pin('D', '2026-12-17T00:00:02.000Z');
    const runs: Array<() => Promise<unknown>> = [
      // The newer pin lands first, then the undo.
      async () => {
        await daemon.upsert(newer);
        return main.restore(owner, wrote, old);
      },
      // The undo lands first, then the newer pin.
      async () => {
        await main.restore(owner, wrote, old);
        return daemon.upsert(newer);
      },
      // Both at once from two processes.
      () =>
        Promise.all([main.restore(owner, wrote, old), daemon.upsert(newer)]),
    ];
    for (const run of runs) {
      for (let round = 0; round < 4; round += 1) {
        await daemon.upsert(wrote);
        await run();
        expect(
          await s6s8FindInstall(s6s8Path.dirname(storePath), owner),
        ).toEqual(newer);
      }
    }
    // With nothing newer, the undo puts the old pin back.
    await daemon.upsert(wrote);
    expect(await main.restore(owner, wrote, old)).toBe(true);
    expect(await s6s8FindInstall(s6s8Path.dirname(storePath), owner)).toEqual(
      old,
    );
  });

  it('releases a package all at once and never drops a link written at the same time, in either order (core.pipeline.packageInstalls.releasePackage)', async () => {
    const { storePath, main, daemon } = twoProcessWriters();
    const hash = s6s8Crypto.createHash('sha256').update('x').digest('hex');
    const digest = `pp:v1:${'E'.repeat(43)}`;
    const link = (
      id: string,
      at: string,
    ): Parameters<typeof s6s8FixtureUpsert>[1] => ({
      owner: { kind: 'pipeline' as const, localPipelineId: id },
      pipelineContentHash: hash,
      packageDigest: digest,
      installedAt: at,
    });
    const stale = link('pipe-1', '2026-12-17T00:00:00.000Z');
    const other = link('pipe-2', '2026-12-17T00:00:00.000Z');
    const fresh = link('pipe-1', '2026-12-17T00:00:03.000Z');
    const runs: Array<() => Promise<unknown>> = [
      async () => {
        await daemon.upsert(fresh);
        return main.releasePackage(digest, [stale, other]);
      },
      async () => {
        await main.releasePackage(digest, [stale, other]);
        return daemon.upsert(fresh);
      },
      () =>
        Promise.all([
          main.releasePackage(digest, [stale, other]),
          daemon.upsert(fresh),
        ]),
    ];
    for (const run of runs) {
      for (let round = 0; round < 4; round += 1) {
        await daemon.upsert(stale);
        await daemon.upsert(other);
        await run();
        expect(
          await s6s8FindInstall(s6s8Path.dirname(storePath), fresh.owner),
        ).toEqual(fresh);
        expect(
          await s6s8FindInstall(s6s8Path.dirname(storePath), other.owner),
        ).toBeNull();
      }
    }
    // An automation that installs the package meanwhile keeps every link.
    await daemon.upsert(stale);
    await daemon.upsert(other);
    const automation = {
      owner: { kind: 'automation' as const, localAutomationId: 'auto_e' },
      pipelineContentHash: hash,
      packageDigest: digest,
      installedAt: '2026-12-17T00:00:04.000Z',
    };
    await Promise.all([
      daemon.upsert(automation),
      main.releasePackage(digest, [stale, other]),
    ]);
    const links = [
      await s6s8FindInstall(s6s8Path.dirname(storePath), stale.owner),
      await s6s8FindInstall(s6s8Path.dirname(storePath), other.owner),
    ].filter((row) => row !== null).length;
    // Either the release went first (both gone) or the install did (both
    // kept); never one without the other.
    expect([0, 2]).toContain(links);
  });

  it('matches a legacy row whose installedAt is past the wire bound in the ISO form the route sends it in (core.pipeline.packageInstalls.{restore,releasePackage})', async () => {
    mockDaemonSession();
    const hash = s6s8Crypto.createHash('sha256').update('x').digest('hex');
    const digest = `pp:v1:${'L'.repeat(43)}`;
    // Parseable, but longer than the 256 characters the wire carries.
    const legacyAt = `Thu Dec 17 2026 00:00:00 GMT+0000 (${'x'.repeat(300)})`;
    const legacy = (id: string): Parameters<typeof s6s8FixtureUpsert>[1] => ({
      owner: { kind: 'pipeline' as const, localPipelineId: id },
      pipelineContentHash: hash,
      packageDigest: digest,
      installedAt: legacyAt,
    });
    const storePath = s6s8Path.join(
      routeDataRoot,
      'pipeline-package-installs.json',
    );
    await s6s8FsPromises.writeFile(
      storePath,
      JSON.stringify({
        version: 1,
        records: [legacy('pipe-legacy-1'), legacy('pipe-legacy-2')],
      }),
      'utf8',
    );
    // The rows as main read them go out in ISO form and still match.
    expect(
      await releasePackageInstallsInDaemon(digest, [legacy('pipe-legacy-1')]),
    ).toBe(1);
    expect(
      await restorePackageInstallInDaemon(
        legacy('pipe-legacy-2').owner,
        legacy('pipe-legacy-2'),
        null,
      ),
    ).toBe(true);
    expect(
      await s6s8FindInstall(
        s6s8Path.dirname(storePath),
        legacy('pipe-legacy-1').owner,
      ),
    ).toBeNull();
    expect(
      await s6s8FindInstall(
        s6s8Path.dirname(storePath),
        legacy('pipe-legacy-2').owner,
      ),
    ).toBeNull();
  });

  it('refuses core.pipeline.packageInstalls.* without the package write grant and never writes the ledger', async () => {
    mockDaemonSession([PIPELINE_PACKAGE_GRANTS.read]);
    const hash = s6s8Crypto.createHash('sha256').update('x').digest('hex');
    await expect(
      upsertPackageInstallInDaemon({
        owner: { kind: 'pipeline', localPipelineId: 'pipe-1' },
        pipelineContentHash: hash,
        distributionMode: 'definition_only',
        installedAt: '2026-12-17T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    await expect(
      s6s8FsPromises.access(
        s6s8Path.join(routeDataRoot, 'pipeline-package-installs.json'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('routes core.automation.run.list (automations:list-runs) over the desktop daemon route against a fixture archive', async () => {
    mockDaemonSession();
    const runsDir = s6s8Path.join(routeDataRoot, 'automation-runs');
    await s6s8FsPromises.mkdir(runsDir, { recursive: true });
    const activityId = 'route_fixture_auto';
    await s6s8FsPromises.writeFile(
      s6s8Path.join(runsDir, `${activityId}.jsonl`),
      [
        JSON.stringify({
          id: 'r-old',
          activityId,
          activityName: 'Daily Sync',
          scheduledFor: '2026-12-08T08:00:00.000Z',
          manual: false,
          trigger: 'scheduled',
          status: 'success',
          startedAt: '2026-12-08T08:00:01.000Z',
        }),
        JSON.stringify({
          id: 'r-new',
          activityId,
          activityName: 'Daily Sync',
          scheduledFor: '2026-12-09T08:00:00.000Z',
          manual: true,
          trigger: 'manual',
          status: 'failure',
          startedAt: '2026-12-09T08:00:01.000Z',
          error: 'failed',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const firstPage = await listAutomationRunsInDaemon({
      activityId,
      limit: 1,
    });
    expect(firstPage.totalCount).toBe(2);
    expect(firstPage.runs.map((run) => run.id)).toEqual(['r-new']);
    expect(firstPage.nextCursor).not.toBeNull();
    const firstPageCursor = firstPage.nextCursor;
    if (firstPageCursor === null) throw new Error('expected nextCursor');

    const secondPage = await listAutomationRunsInDaemon({
      activityId,
      limit: 1,
      cursor: firstPageCursor,
    });
    expect(secondPage.runs.map((run) => run.id)).toEqual(['r-old']);
    expect(secondPage.nextCursor).toBeNull();
  });

  it('rebuilds scope keys byte-for-byte and refuses unauthorized callers', async () => {
    const draftHash = s6s8Crypto
      .createHash('sha256')
      .update('name: draft\n')
      .digest('hex');
    const pairs: Array<[PipelinePackageDismissalScope, string]> = [
      [{ pipelineId: 'shared:srv:abc' }, 'shared:srv:abc'],
      [{ draftHash }, draftHash],
      [
        {
          worktree: { projectId: 'p-1', worktreeId: 'w-1', repoId: 'r-1' },
          pipeline: { pipelineId: 'pipe' },
        },
        'worktree:p-1:w-1:r-1:pipe',
      ],
      [{ automationId: 'auto_1' }, 'automation:auto_1'],
      [
        { skill: { sourceId: 'custom:app', skillName: 'deploy' } },
        'skill:custom:app:deploy',
      ],
      [{ subject: { kind: 'agent', id: 'agent-1' } }, 'agent:agent-1'],
    ];
    for (const [scope, expected] of pairs) {
      expect(PipelinePackageDismissalScopeSchema.parse(scope)).toEqual(scope);
      expect(pipelinePackageDismissalScopeKey(scope)).toBe(expected);
    }

    const handlers = createCorePipelinePackageDismissalHandlers({
      dataRoot: routeDataRoot,
    });
    const refusedCaller: CanopyCallerDescriptor = {
      principalId: 'remote-device:phone',
      clientInstanceId: 'portal-session:1',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: [
        PIPELINE_PACKAGE_GRANTS.read,
        PIPELINE_PACKAGE_GRANTS.write,
        AUTOMATION_GRANTS.read,
      ],
    };
    await expect(
      handlers['core.pipeline.package.dismissal.list'](
        { scope: { pipelineId: 'pipe' } },
        {
          requestId: 'req-refused',
          caller: refusedCaller,
          metadata: {},
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toBeInstanceOf(CanopyOperationError);
  });
});

describe('a workflow share whose analysis is gone asks for a new review, not for an owner it cannot confirm (CAN-10122)', () => {
  it('refuses a used, evicted or pre-restart analysis as missing, before any request, with the resource context on', async () => {
    let create:
      | typeof PipelinePackageService.createPackagedSharedPipeline
      | undefined;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../pipelines/resource-lanes', () => ({
        ...jest.requireActual<typeof ResourceLanes>(
          '../../pipelines/resource-lanes',
        ),
        pipelineResourceContextEnabled: (): boolean => true,
      }));
      ({ createPackagedSharedPipeline: create } =
        await import('../../pipelines/pipeline-package-service'));
    });
    if (!create) throw new Error('service not loaded');
    const refusal = await create({
      sourcePipelineId: 'pipeline-local',
      rawPipeline: 'name: deploy\non: dispatch\njobs: {}\n',
      distributionMode: 'package',
      analysisId: 'analysis-already-used',
      selectedOptionalResourceIds: [],
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(refusal).toMatchObject({ name: 'PackageAnalysisMissingError' });
    expect(requests).toEqual([]);
  });
});

describe('a model preset share needs no prepared Codex copy of an installed Claude plugin: its Claude copy carries the Codex dependency (CAN-10038)', () => {
  const KEY = 'plugin:local-tools:notes';
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });
  function pluginFolder(manifestDir: string): string {
    const root = mkdtempSync(join(tmpdir(), 'codex-beside-claude-'));
    roots.push(root);
    for (const [path, text] of Object.entries({
      [`${manifestDir}/plugin.json`]: '{"name":"notes"}\n',
      'skills/notes/SKILL.md':
        '---\nname: notes\ndescription: Takes notes.\n---\nTake notes.\n',
    })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }
  // `unprepared`: an unprepared compatibility row; `noSource`: files gone.
  type Row = {
    provider: 'claude' | 'codex';
    unprepared?: true;
    noSource?: true;
    /** Another plugin under the same name (CAN-10051). */
    marketplace?: string;
  };
  const row = ({
    provider,
    unprepared,
    marketplace = 'local-tools',
  }: Row): InvocableInventoryEntry => {
    const invocation = provider === 'codex' ? '$notes:notes' : '/notes:notes';
    return {
      id: `${provider}-notes`,
      provider,
      kind: 'plugin_skill',
      name: 'notes',
      displayName: invocation,
      description: '',
      insertText: `${invocation} `,
      invocationKey: invocation,
      enableRef: {
        kind: 'plugin',
        marketplaceId: marketplace,
        pluginName: 'notes',
      },
      ...(unprepared ? { requiresCodexCompatPrepare: true } : {}),
    };
  };
  /**
   * The preset share's analysis input, with its requests from the real
   * builder. Rows are as the inventory lists them: a Claude row, or a native
   * or prepared Codex row, has files; an unprepared compatibility row has no
   * source, as `loadPipelinePackageInventorySources` records none for it.
   */
  type Input = Parameters<typeof analyzeCapabilityPackage>[0];
  function inventoryFor(
    rows: Row[],
  ): Pick<Input, 'invocableInventory' | 'sourceByInventoryEntryId'> {
    const sources: Parameters<
      typeof analyzeCapabilityPackage
    >[0]['sourceByInventoryEntryId'] = {};
    for (const item of rows) {
      if (item.unprepared || item.noSource) continue;
      sources[`${item.provider}-notes`] = {
        sourceRoot: pluginFolder(
          item.provider === 'codex' ? '.codex-plugin' : '.claude-plugin',
        ),
        memberPath: 'skills/notes',
        sourceVisibility: 'private',
        runtimeKind: 'plugin_fragment',
        rootName: 'notes',
      };
    }
    const invocableInventory: InvocableInventoryCache = {
      version: 6,
      builtAt: '2026-12-12T00:00:00.000Z',
      entries: rows.map(row),
    };
    return { invocableInventory, sourceByInventoryEntryId: sources };
  }
  function analyse(rows: Row[]): ReturnType<typeof analyzeCapabilityPackage> {
    const { invocableInventory, sourceByInventoryEntryId } = inventoryFor(rows);
    const capabilityInventoryEntryIdsByKey = {
      [KEY]: rows.map((item) => `${item.provider}-notes`),
    };
    return analyzeUnchanged({
      rawContent: KEY,
      invocableInventory,
      capabilityInventoryEntryIdsByKey,
      sourceByInventoryEntryId,
      requests: subjectCapabilityRequests(
        [KEY],
        invocableInventory,
        capabilityInventoryEntryIdsByKey,
      ),
    });
  }
  type Analysis = Awaited<ReturnType<typeof analyse>>;
  const missing = (analysis: Analysis): string[] =>
    analysis.summary.blockers
      .filter((blocker) => blocker.code === 'MISSING_DEPENDENCY_SOURCE')
      .map((blocker) => blocker.message);
  const treeProviders = (analysis: Analysis): string[] =>
    (analysis.summary.manifest?.resources ?? [])
      .filter((resource) => resource.kind.startsWith('plugin_'))
      .flatMap((resource) => resource.trees.map((tree) => tree.provider))
      .sort();
  // One blocker per subject: the Claude request's, as before.
  const claudeMissing = `Required claude structured dependency ${KEY} could not be resolved.`;

  it('shares a preset whose Claude plugin has no prepared Codex copy, carrying the Claude copy', async () => {
    const analysis = await analyse([
      { provider: 'claude' },
      { provider: 'codex', unprepared: true },
    ]);
    expect(analysis.summary.blockers).toEqual([]);
    expect(treeProviders(analysis)).toEqual(['claude']);
  });

  it('shares a preset whose Claude plugin has Codex compatibility off (no Codex rows)', async () => {
    const analysis = await analyse([{ provider: 'claude' }]);
    expect(analysis.summary.blockers).toEqual([]);
    expect(treeProviders(analysis)).toEqual(['claude']);
  });

  it('still packages a prepared Codex copy beside the Claude copy', async () => {
    const analysis = await analyse([
      { provider: 'claude' },
      { provider: 'codex' },
    ]);
    expect(analysis.summary.blockers).toEqual([]);
    expect(treeProviders(analysis)).toEqual(['claude', 'codex']);
  });

  it('still refuses when the Claude copy itself is gone, whatever the Codex side', async () => {
    const analysis = await analyse([
      { provider: 'claude', noSource: true },
      { provider: 'codex', unprepared: true },
    ]);
    expect(missing(analysis)).toEqual([
      'The source for /notes:notes is unavailable.',
    ]);
  });

  it('still refuses a plugin that is not on this machine, with the same text', async () => {
    expect(missing(await analyse([]))).toEqual([claudeMissing]);
  });

  it('leaves a Codex-only plugin unchanged: Codex stays required, its copy ships and the Claude request still blocks', async () => {
    const codexOnly: InvocableInventoryCache = {
      version: 6,
      builtAt: '',
      entries: [row({ provider: 'codex' })],
    };
    expect(
      subjectCapabilityRequests([KEY], codexOnly, { [KEY]: ['codex-notes'] }),
    ).toMatchObject([
      { provider: 'claude', unconfirmed: false },
      { provider: 'codex', unconfirmed: false },
    ]);
    const analysis = await analyse([{ provider: 'codex' }]);
    expect(missing(analysis)).toEqual([claudeMissing]);
    expect(treeProviders(analysis)).toEqual(['codex']);
  });

  // CAN-10051: an Agent inside a code worktree or Cowork share is an
  // `agent_definition` resource with the requests `selectionRequests` builds.
  // The container leaves a unit out exactly when its own run blocks.
  type Definition = NonNullable<
    Parameters<typeof analyzeCapabilityPackage>[0]['definitionResources']
  >[number];
  const encoded = (value: unknown): Uint8Array => {
    const validated = validateSharedContainerDefinitionDocument(value);
    if (!validated.ok) throw new Error(validated.errors.join('; '));
    return encodeSharedContainerDefinitionDocument(validated.value);
  };
  const both = (['claude', 'codex'] as const).map((provider) => ({
    key: KEY,
    provider,
    required: true,
  }));
  const agent: Definition = {
    kind: 'agent_definition',
    displayName: 'Notes',
    identity: 'agent:agent_model_notes',
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    document: encoded({
      version: 1,
      kind: 'agent_definition',
      references: [],
      agent: {
        version: 1,
        id: 'agent_model_notes',
        name: 'Notes',
        baseModel: 'default',
        instructions: 'Take notes.',
        plugins: [],
      },
    }),
    requestKeys: both,
  };
  const pipeline = (overrides: Partial<Definition>): Definition => ({
    kind: 'pipeline_definition',
    displayName: 'deploy',
    identity: 'pipeline:deploy',
    bindingKey: CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    document: encoded({
      version: 1,
      kind: 'pipeline_definition',
      references: [],
      name: 'deploy',
      yaml: 'steps:\n  - run: deploy\n',
    }),
    ...overrides,
  });
  function container(
    rows: Row[],
    definitionResources: Definition[],
  ): ReturnType<typeof analyzeCapabilityPackage> {
    return analyzeUnchanged({
      rawContent: 'Container.',
      ...inventoryFor(rows),
      capabilityInventoryEntryIdsByKey: {},
      requests: [],
      definitionResources,
    });
  }
  const kinds = (analysis: Analysis): string[] =>
    (analysis.summary.manifest?.resources ?? [])
      .map((resource) => resource.kind)
      .filter((kind) => kind.endsWith('_definition'))
      .sort();
  const unprepared: Row[] = [
    { provider: 'claude' },
    { provider: 'codex', unprepared: true },
  ];

  it.each([
    ['no prepared Codex copy', unprepared],
    ['Codex compatibility off', [{ provider: 'claude' } satisfies Row]],
  ])(
    'packages an Agent in a container share whose Claude plugin has %s, and what depends on it',
    async (_case, rows) => {
      const alone = await container(rows, [agent]);
      expect(alone.summary.blockers).toEqual([]);
      expect(treeProviders(alone)).toEqual(['claude']);
      const withDependent = await container(rows, [
        agent,
        pipeline({ dependsOnIdentities: [agent.identity] }),
      ]);
      expect(withDependent.summary.blockers).toEqual([]);
      expect(kinds(withDependent)).toEqual([
        'agent_definition',
        'pipeline_definition',
      ]);
    },
  );

  it("still packages an Agent plugin's prepared or native Codex copy", async () => {
    const analysis = await container(
      [{ provider: 'claude' }, { provider: 'codex' }],
      [agent],
    );
    expect(analysis.summary.blockers).toEqual([]);
    expect(treeProviders(analysis)).toEqual(['claude', 'codex']);
  });

  it('still blocks a pipeline whose Codex step needs the unprepared plugin', async () => {
    const analysis = await container(unprepared, [
      pipeline({
        requestKeys: [{ key: KEY, provider: 'codex', required: true }],
      }),
    ]);
    expect(missing(analysis)).toEqual([
      'The source for $notes:notes is unavailable.',
    ]);
  });

  // A guard: the Agent's own Claude request blocks on its own, so a copy of
  // another plugin under the same name can never let it through.
  it('still blocks an Agent whose plugin is not on this machine, even beside another plugin under the same name', async () => {
    // One blocker per subject: the Claude request's, as before.
    const neither = [
      `Required claude dependency ${KEY} of Notes could not be resolved.`,
    ];
    const other = await container(
      [{ provider: 'claude', marketplace: 'other-tools' }],
      [agent],
    );
    expect(missing(other)).toEqual(neither);
    expect(missing(await container([], [agent]))).toEqual(neither);
  });
});

import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

/** Registers chat-project:* once; the template package channels are CAN-9910's. */
let templatePackageChannels: Promise<void> | undefined;
function registerTemplatePackageChannels(): Promise<void> {
  templatePackageChannels ??= import('../../ipc/chat-projects').then(
    ({ registerChatProjectHandlers }) =>
      registerChatProjectHandlers({
        dispatcher: {
          query: () => Promise.reject(new Error('unexpected in process')),
          instruction: () => Promise.reject(new Error('unexpected in process')),
        } as never,
        resolveCaller: () => {
          throw new Error('unexpected caller');
        },
      }),
  );
  return templatePackageChannels;
}

function callChannel(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = mockIpcHandlers.get(channel);
  if (handler === undefined) throw new Error(`no handler for ${channel}`);
  return handler({ sender: {} }, ...args);
}

// CAN-9910: a project template's package review runs on the daemon registry.
// The template channels drive core.catalog.packageAnalysis.analyzeSubject,
// core.catalog.packageAnalysis.cancel and core.catalog.packageAnalysis.commit
// through the daemon's own registry (the in-process route above); a cancelled
// analysis can never be uploaded.
describe('project template package channels on the daemon package analysis registry (CAN-9910)', () => {
  const document = {
    version: 1,
    name: 'Template',
    description: '',
    instructions: '',
    plugins: [],
    customSkills: [],
  };

  it('analyzes with core.catalog.packageAnalysis.analyzeSubject, cancels with core.catalog.packageAnalysis.cancel, and uploads only a live analysis with core.catalog.packageAnalysis.commit', async () => {
    await registerTemplatePackageChannels();
    const crud = await import('../../lib/cowork-workspace-crud');
    const projects = jest
      .spyOn(crud, 'listCoworkWorkspacesAsChatProjects')
      .mockResolvedValue([
        { id: 'template-project', name: 'Template' } as never,
      ]);
    const uploads: string[] = [];
    const cloud = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL): Promise<Response> => {
        uploads.push(String(input instanceof Request ? input.url : input));
        return Promise.resolve(new Response('{}', { status: 503 }));
      });
    try {
      const analyze = (): Promise<unknown> =>
        callChannel(IPC_CHANNELS.chatProjectTemplatePackageAnalyze, {
          projectId: 'template-project',
          document,
        });
      const cancelled = await analyze();
      expect(field(cancelled, 'state')).toBe('ready');
      await expect(
        callChannel(
          IPC_CHANNELS.chatProjectTemplatePackageCancelAnalysis,
          field(cancelled, 'analysisId'),
        ),
      ).resolves.toBeUndefined();
      await expect(
        callChannel(IPC_CHANNELS.chatProjectTemplatePackageCommit, {
          analysisId: field(cancelled, 'analysisId'),
        }),
      ).resolves.toMatchObject({ ok: false });
      expect(uploads).toEqual([]);

      const live = await analyze();
      expect(field(live, 'analysisId')).not.toBe(
        field(cancelled, 'analysisId'),
      );
      await expect(
        callChannel(IPC_CHANNELS.chatProjectTemplatePackageCommit, {
          analysisId: field(live, 'analysisId'),
        }),
      ).resolves.toMatchObject({ ok: false });
      expect(uploads.length).toBeGreaterThan(0);
    } finally {
      cloud.mockRestore();
      projects.mockRestore();
    }
  });
});

import { registerSkillStoreHostSuite } from './skill-store-host-suite';

registerSkillStoreHostSuite();
