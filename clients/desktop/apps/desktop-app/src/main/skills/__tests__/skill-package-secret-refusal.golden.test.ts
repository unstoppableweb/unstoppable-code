import { standIn } from '@canopy/core-runtime/platform/testing';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as directoryFlush from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import { CanopyOperationError } from '@canopy/core-runtime';
import { CatalogHostRefusedError } from '@canopy/core-runtime/node/catalog';
import { createCoreAutomationRunListHandlers } from '@canopy/core-runtime/node/automation/run-list';
import { createCorePipelinePackageDismissalHandlers } from '@canopy/core-runtime/node/pipeline/package-dismissals/commands';
import { pipelinePackageDismissalScopeKey } from '@canopy/core-runtime/node/pipeline/package-dismissals/scope-key';
import { createCorePipelinePackageInstallHandlers } from '@canopy/core-runtime/node/pipeline/package-installs/read';
import { createCorePipelinePackageReadinessHandlers } from '@canopy/core-runtime/node/pipeline/package-readiness/read';
import {
  createCorePipelinePackageInstallWriteHandlers,
  createPipelinePackageInstallWriter,
  type PipelinePackageInstallWriter,
} from '@canopy/core-runtime/node/pipeline/store/daemon';
import type { CanopyHandlerContext } from '@canopy/core-runtime/runtime/types';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import {
  analyzeCapabilityPackage,
  computePipelinePackageDigestSync,
  subjectCapabilityRequests,
} from '@canopy/desktop-shared/node';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  InvocableInventoryCache,
  InvocableInventoryEntry,
} from '@canopy/execution-engine/types/invocable-inventory';
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import {
  PIPELINE_PACKAGE_GRANTS,
  PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
  PipelinePackageDismissalScopeSchema,
  type CanopyCallerDescriptor,
  type PipelinePackageDismissalScope,
} from '@canopy/protocol/canopy-core';
import {
  CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
  type PipelinePackageManifestV1,
  type PipelinePackageResource,
} from '@canopy/protocol/pipelines';
import {
  encodeSharedContainerDefinitionDocument,
  validateSharedContainerDefinitionDocument,
} from '@canopy/protocol/shared-containers';
import type * as InvocableInventoryDaemonHelper from '../../__tests__/helpers/invocable-inventory-daemon';
import type * as PackageAnalysisDaemonHelper from '../../__tests__/helpers/package-analysis-daemon';
import * as electronDaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import type * as InProcessCollectionStore from '../../collections/__tests__/in-process-collection-store';
import { listAutomationRunsInDaemon } from '../../lib/daemon-automation-run-route';
import type * as PackageAnalysisRoute from '../../lib/daemon-package-analysis-route';
import * as packageRoute from '../../lib/daemon-pipeline-package-route';
import type * as MainPaths from '../../lib/paths';
import { findCapabilityPackageInstallByOwner } from '../../pipelines/pipeline-package-install-store';
import type * as PipelinePackageService from '../../pipelines/pipeline-package-service';
import type * as ResourceLanes from '../../pipelines/resource-lanes';
import { InMemoryRelayHub } from '../../remote-control/__tests__/in-memory-relay';
import {
  createTestDevice,
  openControlSession,
} from '../../remote-control/__tests__/session-pair';
import type { HostBridge } from '../../remote-control/host/bridge-window';
import { RemoteHostSession } from '../../remote-control/host/host-session';
import { RemoteUploadStore } from '../../remote-control/host/uploads';
import {
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../../remote-control/remote-protocol';
import { RpcPeer } from '../../remote-control/transport/rpc-peer';
import type * as InProcessSkillWriteRoute from './in-process-skill-write-route';
import { registerSkillStoreHostSuite } from './skill-store-host-suite';
import type {
  CapabilityPackageAnalysisInternal,
  AutomationPipelinePortableInput,
  AnalyzeCapabilityPackageInput,
} from '@canopy/desktop-shared/node';

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const containing = (text: string): unknown => expect.stringContaining(text);

jest.mock('../../collections/collection-store', () =>
  jest
    .requireActual<typeof InProcessCollectionStore>(
      '../../collections/__tests__/in-process-collection-store',
    )
    .inProcessCollectionStoreModule(() =>
      jest.requireActual<typeof MainPaths>('../../lib/paths').getDataDir(),
    ),
);
jest.mock('../../lib/daemon-skill-write-route', () =>
  jest
    .requireActual<typeof InProcessSkillWriteRoute>(
      './in-process-skill-write-route',
    )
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
jest.mock('../../lib/daemon-invocable-inventory-route', () =>
  jest
    .requireActual<typeof InvocableInventoryDaemonHelper>(
      '../../__tests__/helpers/invocable-inventory-daemon',
    )
    .inProcessInvocableInventoryRoute(),
);
jest.mock('../../lib/daemon-package-analysis-route', () =>
  jest
    .requireActual<typeof PackageAnalysisDaemonHelper>(
      '../../__tests__/helpers/package-analysis-daemon',
    )
    .inProcessPackageAnalysisRoute(),
);
const mockCloudAccount = {
  baseUrl: 'https://cloud.example.test',
  apiKey: 'key-1',
  account: {
    id: 'acct-1',
    name: 'Account',
    email: 'acct@example.test',
    role: 'DEVELOPER' as const,
  },
};
jest.mock('../../canopy-cloud/client', () => ({
  ...jest.requireActual<object>('../../canopy-cloud/client'),
  assertCanopyCloudCapability: (): Promise<void> => Promise.resolve(),
  resolveCanopyCloudCredentialContext: (): Promise<unknown> =>
    Promise.resolve(mockCloudAccount),
}));

jest.setTimeout(60_000);

type Input = Parameters<typeof analyzeCapabilityPackage>[0];
type Analysis = Awaited<ReturnType<typeof analyzeCapabilityPackage>>;
type Definition = NonNullable<Input['definitionResources']>[number];

const TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
const NPM_TOKEN = `np${'m'}_${'T'.repeat(36)}`;
const NPM_VALUE = `npm_${'Q'.repeat(12)}`;
const PASSWORD = `pw${'Z'.repeat(12)}`;
const DIGITS = '7'.repeat(12);
const NPM_LINE = `Run with NPM_TOKEN=${NPM_VALUE} set.\n`;
const URL_LINE = `Connect to postgres://admin:${PASSWORD}@db/app.\n`;
const PLACEHOLDERS =
  'Run with NPM_TOKEN=${{ secrets.NPM_TOKEN }} as <your token> against postgres://admin@db/app.\n';
const TOO_DEEP = `${'['.repeat(20_000)}${']'.repeat(20_000)}\n`;
const PIPELINE_YAML = 'name: deploy\njobs: {}\n';
const SUBJECT = CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY;

const skill = (name: string, body = 'Follow guide.md.\n'): string =>
  `---\nname: ${name}\ndescription: Helps.\n---\n${body}`;
const refusal = (owner: string, rule: string | null, file: string): string =>
  rule === null
    ? `${owner} has a file, ${file}, that is nested too deeply to check for secrets. Simplify it, then share again.`
    : `${owner} looks like it contains a secret (${rule} in ${file}). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`;
const shaOf = (content: string | Uint8Array): string =>
  createHash('sha256').update(content).digest('hex');
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const caught = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );
const service = (): Promise<typeof PipelinePackageService> =>
  import('../../pipelines/pipeline-package-service');

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = mockIpcHandlers.get(channel);
  if (handler === undefined) throw new Error(`no handler for ${channel}`);
  return handler({ sender: {} }, ...args);
}
function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !(key in value))
    throw new Error(`missing ${key}`);
  return Object.entries(value).find(([name]) => name === key)?.[1];
}

const roots: string[] = [];
function folder(files: Record<string, string>): string {
  const root = fs.mkdtempSync(join(tmpdir(), 'package-secret-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), text);
  }
  return root;
}

const requests: string[] = [];
function refuseUploads(): void {
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input: RequestInfo | URL): Promise<Response> => {
      requests.push(String(input instanceof Request ? input.url : input));
      return Promise.resolve(new Response('{}', { status: 503 }));
    });
}
const STORED_SKILLS: Record<string, string> = {
  'deploy-env': NPM_LINE,
  'deploy-db': URL_LINE,
  'deploy-npm': `Use ${NPM_TOKEN}.\n`,
  'clean-placeholder': PLACEHOLDERS,
  'clean-code':
    "```js\nconst authToken = randomBytes(32).toString('base64url');\n```\n",
  'clean-npm':
    'Set npm_config_registry, run npm publish, then print npm_package_version.\n',
  'keep-step': 'Read notes.md.\n',
};
beforeAll(async () => {
  const { writeRawSkill } = await import('../skill-service');
  for (const [skillName, body] of Object.entries(STORED_SKILLS))
    await writeRawSkill({ skillName, rawSkill: skill(skillName, body) });
  const { getSkillDir } = await import('../paths');
  fs.writeFileSync(
    join(getSkillDir('custom:app', 'keep-step'), 'notes.md'),
    'Background.\n',
  );
  const { registerSkillHandlers } = await import('../skill-handlers');
  registerSkillHandlers();
  const { registerCollectionHandlers } =
    await import('../../collections/collection-handlers');
  registerCollectionHandlers();
  const { registerChatProjectHandlers } =
    await import('../../ipc/chat-projects');
  const unexpected = (): never => {
    throw new Error('unexpected in process');
  };
  registerChatProjectHandlers({
    dispatcher: standIn({ query: unexpected, instruction: unexpected }),
    resolveCaller: unexpected,
  });
});
beforeEach(() => {
  requests.length = 0;
  refuseUploads();
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

const inventory = (
  entries: InvocableInventoryEntry[] = [],
): InvocableInventoryCache => ({
  version: 6,
  builtAt: '2026-11-11T00:00:00.000Z',
  entries,
});
const CLOUD_COPY: NonNullable<Input['cloudCopy']> = {
  gitIgnored: () => Promise.resolve({ isIgnored: () => false, checked: true }),
};
async function analyse(extra: Partial<Input>): Promise<Analysis> {
  const input: Input = {
    rawContent: 'Workflow.',
    invocableInventory: inventory(),
    capabilityInventoryEntryIdsByKey: {},
    sourceByInventoryEntryId: {},
    requests: [],
    ...extra,
  };
  const before = JSON.stringify(input);
  const analysis = await analyzeCapabilityPackage(input);
  expect(JSON.stringify(input)).toBe(before);
  return analysis;
}
const uploaded = (analysis: Analysis): string =>
  [...analysis.blobs.values()]
    .map((bytes) => Buffer.from(bytes).toString('utf8'))
    .join('\n');
const packaged = (analysis: Analysis): string[] =>
  (analysis.summary.manifest?.resources ?? []).flatMap((resource) =>
    resource.trees.flatMap((tree) => tree.entries.map(({ path }) => path)),
  );
const withheld = (analysis: Analysis): string[] =>
  (analysis.summary.withheldMemberFiles ?? []).map(
    ({ relativePath, reason }) => `${relativePath}:${reason}`,
  );
const blockers = (analysis: Analysis, code = 'SUSPECTED_SECRET'): unknown[] =>
  analysis.summary.blockers.filter((blocker) => blocker.code === code);
async function expectNowhere(
  analysis: Analysis,
  ...secrets: string[]
): Promise<void> {
  const { consentFactsForSummary } =
    await import('@canopy/core-runtime/node/catalog/package-analysis/registry');
  const shown = JSON.stringify([
    analysis.summary,
    consentFactsForSummary(analysis.summary, []),
    analysis.secretRefusal ?? null,
  ]);
  for (const secret of secrets) {
    expect(shown).not.toContain(secret);
    expect(uploaded(analysis)).not.toContain(secret);
  }
}

describe('sharing a skill or collection from the desktop', () => {
  const analyseSkillPackage = (skillName: string): Promise<unknown> =>
    invoke(SKILLS_CHANNELS.PACKAGE_ANALYZE, {
      sourceId: 'custom:app',
      skillName,
      rawSkill: skill(skillName, STORED_SKILLS[skillName]),
    });
  const commitSkill = (summary: unknown): Promise<unknown> =>
    invoke(SKILLS_CHANNELS.PACKAGE_COMMIT, {
      analysisId: field(summary, 'analysisId'),
    });
  async function shareCollection(skillNames: string[]): Promise<unknown[]> {
    const name = `Kit ${skillNames.join(' ')}`;
    const saved = await invoke(COLLECTIONS_CHANNELS.SAVE_COLLECTION, {
      name,
      description: 'Kit',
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
        description: 'Kit',
        items: [],
      }),
    });
    const result = await invoke(COLLECTIONS_CHANNELS.PACKAGE_COMMIT, {
      analysisId: field(summary, 'analysisId'),
    });
    return [summary, result];
  }
  function expectRefused(
    [summary, result]: unknown[],
    message: string,
    secret: string,
  ): void {
    expect(summary).toMatchObject({
      state: 'blocked',
      blockers: [{ code: 'SUSPECTED_SECRET', message }],
    });
    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'dependency-review', stage: 'prepare', message },
    });
    expect(JSON.stringify([summary, result])).not.toContain(secret);
    expect(requests).toEqual([]);
  }

  it.each([
    ['deploy-env', 'a credential variable', NPM_VALUE],
    ['deploy-db', 'a password in a URL', PASSWORD],
    ['deploy-npm', 'an npm token', NPM_TOKEN],
  ])(
    'refuses %s, whose SKILL.md holds %s, before any upload',
    async (name, rule, secret) => {
      const summary = await analyseSkillPackage(name);
      expectRefused(
        [summary, await commitSkill(summary)],
        refusal(`The skill "${name}"`, rule, 'SKILL.md'),
        secret,
      );
    },
  );

  it.each([
    ['only names placeholders', 'clean-placeholder'],
    ['has code that names a token', 'clean-code'],
    ["uses npm's own variables", 'clean-npm'],
  ])('uploads a skill that %s', async (_case, name) => {
    const summary = await analyseSkillPackage(name);
    expect(summary).toMatchObject({ state: 'ready' });
    await commitSkill(summary);
    expect(requests).not.toEqual([]);
  });

  it('refuses a collection naming the one skill that holds a secret', async () => {
    expectRefused(
      await shareCollection(['clean-placeholder', 'deploy-env']),
      refusal('The skill "deploy-env"', 'a credential variable', 'SKILL.md'),
      NPM_VALUE,
    );
  });

  it.each([[[]], [['clean-placeholder']]])(
    'uploads a collection of clean skills (%j)',
    async (skillNames: string[]) => {
      const [summary] = await shareCollection(skillNames);
      expect(summary).toMatchObject({ state: 'ready' });
      expect(requests).not.toEqual([]);
    },
  );

  it('reports a collection as not shared, and lets the person retry, when the upload reply is lost', async () => {
    jest
      .spyOn(
        jest.requireMock<typeof PackageAnalysisRoute>(
          '../../lib/daemon-package-analysis-route',
        ),
        'commitPackageAnalysisInDaemon',
      )
      .mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'Disconnected while uploading the package.',
          details: { writeSent: true },
          retry: { kind: 'never' },
        }),
      );
    expect(
      await invoke(COLLECTIONS_CHANNELS.PACKAGE_COMMIT, {
        analysisId: 'analysis-lost-reply',
      }),
    ).toMatchObject({
      ok: false,
      failure: {
        kind: 'connection',
        stage: 'commit',
        commitState: 'not-committed',
        retryable: true,
      },
    });
  });

  it('analyses a project template, and uploads it only while that analysis is live', async () => {
    const crud = await import('../../lib/cowork-workspace-crud');
    jest
      .spyOn(crud, 'listCoworkWorkspacesAsChatProjects')
      .mockResolvedValue([
        standIn({ id: 'template-project', name: 'Template' }),
      ]);
    const analyseTemplate = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.chatProjectTemplatePackageAnalyze, {
        projectId: 'template-project',
        document: {
          version: 1,
          name: 'Template',
          description: '',
          instructions: '',
          plugins: [],
          customSkills: [],
        },
      });
    const commit = (summary: unknown): Promise<unknown> =>
      invoke(IPC_CHANNELS.chatProjectTemplatePackageCommit, {
        analysisId: field(summary, 'analysisId'),
      });
    const cancelled = await analyseTemplate();
    expect(cancelled).toMatchObject({ state: 'ready' });
    await invoke(
      IPC_CHANNELS.chatProjectTemplatePackageCancelAnalysis,
      field(cancelled, 'analysisId'),
    );
    expect(await commit(cancelled)).toMatchObject({ ok: false });
    expect(requests).toEqual([]);
    await commit(await analyseTemplate());
    expect(requests).not.toEqual([]);
  });

  it('shows a paired device neither a secret file name nor a secret invocation', async () => {
    const invocation = `/sk-${'R'.repeat(24)}`;
    const rawSkill = skill('rc-notes', `When done, run ${invocation}.\n`);
    const { writeRawSkill } = await import('../skill-service');
    const { getSkillDir } = await import('../paths');
    await writeRawSkill({ skillName: 'rc-notes', rawSkill });
    fs.writeFileSync(
      join(getSkillDir('custom:app', 'rc-notes'), `${TOKEN}.txt`),
      'Plain notes.\n',
    );
    const version = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: '2.0.0',
    };
    const noop = (): void => undefined;
    const unexpected = (): Promise<never> =>
      Promise.reject(new Error('unexpected'));
    const hub = new InMemoryRelayHub();
    const devices = [
      createTestDevice(hub, 'Controller'),
      createTestDevice(hub, 'Host'),
    ] as const;
    const { initiator, responder } = await openControlSession(...devices);
    const host = new RemoteHostSession({
      session: responder,
      kind: 'desktop',
      attributedDeviceId: 'controller-device',
      createBridge: (): Promise<HostBridge> =>
        Promise.resolve({
          window: null,
          getChatInterest: (): undefined => undefined,
          invoke: (channel: string, args: unknown[]) =>
            invoke(channel, ...args),
          post: noop,
          onPush: () => noop,
          onClosed: () => noop,
          destroy: noop,
        }),
      mainWindowPushes: { subscribe: (): (() => void) => noop },
      uploads: new RemoteUploadStore(folder({})),
      readFile: unexpected,
      disposition: getRemoteChannelDisposition,
      isAuthorized: (): boolean => true,
      version,
      hello: (): { name: string; platform: 'darwin' } => ({
        name: 'Host',
        platform: 'darwin',
      }),
      onClose: noop,
    });
    const controller = new RpcPeer(initiator, {
      onRequest: unexpected,
      onEvent: noop,
    });
    try {
      await controller.request(REMOTE_METHODS.hello, { version });
      const payload = await controller.request(REMOTE_METHODS.invoke, {
        channel: SKILLS_CHANNELS.PACKAGE_ANALYZE,
        args: [{ sourceId: 'custom:app', skillName: 'rc-notes', rawSkill }],
      });
      expect(payload).toMatchObject({ state: 'blocked' });
      expect(JSON.stringify(payload)).not.toContain(TOKEN);
      expect(JSON.stringify(payload)).not.toContain(invocation.slice(1));
    } finally {
      controller.close('closed');
      host.rpc.close('closed');
      for (const device of devices) {
        device.manager.dispose();
        device.endpoint.stop();
      }
    }
  });
});

describe('uploading a package', () => {
  const PREPARE = 'POST /api/v1/pipeline-packages/uploads';
  const CLEAN = skill('clean', PLACEHOLDERS);
  const CLEAN_SHA = shaOf(CLEAN);
  const SECRET_NAME = `deploy ${TOKEN}`;
  const resource = (
    kind: PipelinePackageResource['kind'],
    name: string,
    text: string,
    path: string,
  ): PipelinePackageResource => ({
    id: `${kind}-${name}`,
    ...(kind === 'standalone_skill'
      ? {
          installedItemRef: {
            kind: 'skill' as const,
            sourceId: 'custom:app',
            skillName: name,
          },
        }
      : {}),
    kind,
    displayName: name,
    sourceLabel: 'Custom',
    sourceVisibility: 'local',
    invocationKeys: [],
    dependencyResourceIds: [],
    trees: [
      {
        provider: 'claude',
        runtimeKind:
          kind === 'standalone_skill' ? 'standalone_skill' : 'plugin_fragment',
        rootName: name,
        entries: [
          {
            path,
            sha256: shaOf(text),
            size: bytesOf(text).length,
            mode: 'read',
          },
        ],
      },
    ],
  });
  type Skill = readonly [name: string, text: string, path?: string];
  function packageOf(...skills: Skill[]): {
    manifest: PipelinePackageManifestV1;
    readBlob: (digest: string) => Uint8Array;
  } {
    const definitions = (
      [
        'agent_definition',
        'pipeline_definition',
        'automation_definition',
        'hook_definition',
      ] as const
    ).map((kind) => resource(kind, kind, '{}', 'definition.json'));
    const texts = new Map(
      ['{}', ...skills.map(([, text]) => text)].map((text) => [
        shaOf(text),
        bytesOf(text),
      ]),
    );
    const resources = [
      ...definitions,
      ...skills.map(([name, text, path = 'SKILL.md']) =>
        resource('standalone_skill', name, text, path),
      ),
    ];
    return {
      manifest: {
        version: 1,
        pipelineContentHash: 'a'.repeat(64),
        resources,
        bindings: [],
        environmentRequirements: [],
        totalFiles: resources.length,
        totalBytes: [...texts.values()].reduce((sum, b) => sum + b.length, 0),
      },
      readBlob: (digest) => {
        const bytes = texts.get(digest);
        if (bytes === undefined) throw new Error('missing blob');
        return bytes;
      },
    };
  }
  const sent: Array<{ step: string; body: string }> = [];
  const steps = (): string[] => sent.map(({ step }) => step);
  function acceptUploadAskingFor(...missingBlobs: string[]): void {
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        const body = init?.body;
        sent.push({
          step: `${init?.method ?? 'GET'} ${pathname}`,
          body: Buffer.isBuffer(body)
            ? body.toString('utf8')
            : typeof body === 'string'
              ? body
              : '',
        });
        if (init?.method === 'PUT')
          return Promise.resolve(new Response(null, { status: 204 }));
        return Promise.resolve(
          Response.json(
            pathname.endsWith('/commit')
              ? { uploadId: 'upload-1', digest: 'committed-digest' }
              : { uploadId: 'upload-1', expiresAt: '', missingBlobs },
          ),
        );
      });
  }
  beforeEach(() => {
    sent.length = 0;
  });

  const RENAME =
    'A skill it uses has a name that looks like it contains a secret (a GitHub token). Rename that skill, then share again.';
  it.each<[string, Skill[], string]>([
    [
      'whose SKILL.md holds a secret',
      [
        ['clean', CLEAN],
        ['deploy-env', skill('deploy-env', NPM_LINE)],
      ],
      refusal('The skill "deploy-env"', 'a credential variable', 'SKILL.md'),
    ],
    [
      'whose name is a secret, though a clean skill has the same bytes',
      [
        ['clean', CLEAN],
        [SECRET_NAME, CLEAN],
      ],
      RENAME,
    ],
    [
      'whose name is a secret and that has no SKILL.md',
      [[SECRET_NAME, 'Notes.\n', 'notes.md']],
      RENAME,
    ],
  ])('sends nothing for a skill %s', async (_case, skills, message) => {
    const { commitCapabilityPackageUpload } = await service();
    const { manifest, readBlob } = packageOf(...skills);
    const error = await caught(
      commitCapabilityPackageUpload(manifest, readBlob),
    );
    expect(error).toMatchObject({
      name: 'SkillSecretDetectedError',
      kind: 'unavailable',
      stage: 'prepare',
      message,
    });
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect(requests).toEqual([]);
  });

  it('sends a clean package exactly as checked, though the caller changes its copy meanwhile', async () => {
    const { commitCapabilityPackageUpload } = await service();
    const { manifest, readBlob } = packageOf(['clean', CLEAN]);
    const checked = structuredClone(manifest);
    acceptUploadAskingFor(CLEAN_SHA);
    expect(
      await commitCapabilityPackageUpload(
        manifest,
        readBlob,
        undefined,
        undefined,
        undefined,
        () => {
          manifest.resources = [];
        },
      ),
    ).toEqual({
      uploadId: 'upload-1',
      packageRef: { version: 1, digest: 'committed-digest' },
    });
    expect(steps()).toEqual([
      PREPARE,
      `PUT /api/v1/pipeline-packages/uploads/upload-1/blobs/${CLEAN_SHA}`,
      'POST /api/v1/pipeline-packages/uploads/upload-1/commit',
    ]);
    expect(JSON.parse(sent[0]?.body ?? '')).toMatchObject({
      manifest: checked,
    });
    expect(sent[1]?.body).toBe(CLEAN);
  });

  it('never sends bytes other than the ones it checked', async () => {
    const { commitCapabilityPackageUpload } = await service();
    const dirty = bytesOf(skill('clean', NPM_LINE));
    const { manifest, readBlob } = packageOf(['clean', CLEAN]);
    acceptUploadAskingFor(CLEAN_SHA);
    await expect(
      commitCapabilityPackageUpload(manifest, (digest) =>
        sent.length === 0 ? readBlob(digest) : dirty,
      ),
    ).rejects.toThrow();
    expect(steps()).toEqual([PREPARE]);
    const named = packageOf(['dirty', skill('clean', NPM_LINE)]).manifest;
    await expect(
      commitCapabilityPackageUpload(named, () => bytesOf(CLEAN)),
    ).rejects.toThrow();
    expect(steps()).toEqual([PREPARE]);
  });

  it('never reads a file the manifest does not name, whatever the cloud asks for', async () => {
    const { commitCapabilityPackageUpload } = await service();
    const { manifest, readBlob } = packageOf(['clean', CLEAN]);
    const named = new Set(
      manifest.resources.flatMap(({ trees }) =>
        trees.flatMap(({ entries }) => entries.map(({ sha256 }) => sha256)),
      ),
    );
    const outside: string[] = [];
    acceptUploadAskingFor('../outside.txt');
    await expect(
      commitCapabilityPackageUpload(manifest, (digest) => {
        if (named.has(digest)) return readBlob(digest);
        outside.push(digest);
        return bytesOf(NPM_LINE);
      }),
    ).rejects.toThrow();
    expect(outside).toEqual([]);
    expect(steps()).toEqual([PREPARE]);
  });

  it('uploads only a package the check returned', async () => {
    const { scanCapabilityPackage, startScannedPackageUpload } =
      await import('../../pipelines/scanned-package-upload');
    const { manifest, readBlob } = packageOf(['clean', CLEAN]);
    const scanned = await scanCapabilityPackage(manifest, readBlob);
    acceptUploadAskingFor();
    await expect(startScannedPackageUpload({ ...scanned })).rejects.toThrow(
      'Only a scanned package can be uploaded.',
    );
    expect(steps()).toEqual([]);
    await startScannedPackageUpload(scanned, {
      credentialContext: mockCloudAccount,
    });
    expect(steps()).toEqual([PREPARE]);
  });
});

interface SkillOptions {
  cloudCopy?: boolean;
  sourceId?: string;
  sourceLabel?: string;
}
function analyseSkill(
  files: Record<string, string>,
  { cloudCopy, sourceId = 'custom:app', sourceLabel }: SkillOptions = {},
  skillName = 'helper',
): Promise<Analysis> {
  const root = folder(
    Object.fromEntries(
      Object.entries({
        'SKILL.md': skill('helper'),
        'guide.md': 'Steps.\n',
        ...files,
      }).map(([path, text]) => [`${skillName}/${path}`, text]),
    ),
  );
  const key = `skill:${sourceId}:${skillName}`;
  return analyse({
    ...(cloudCopy ? { cloudCopy: CLOUD_COPY } : {}),
    invocableInventory: inventory([
      {
        id: 'e1',
        provider: 'claude',
        kind: 'skill',
        name: skillName,
        displayName: skillName,
        description: '',
        insertText: `/${skillName}`,
        invocationKey: skillName,
        ...(sourceLabel === undefined ? {} : { sourceLabel }),
        enableRef: { kind: 'skill', sourceId, skillName },
      },
    ]),
    capabilityInventoryEntryIdsByKey: { [key]: ['e1'] },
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
      { key, provider: 'claude', required: true, bindingKey: SUBJECT },
    ],
  });
}
function analysePlugin(
  files: Record<string, string>,
  cloudCopy: boolean,
  skillPath = 'skills/notes',
): Promise<Analysis> {
  const root = folder({
    '.claude-plugin/plugin.json': '{"name":"notes","description":"Notes."}\n',
    'skills/notes/SKILL.md': skill('notes'),
    'skills/notes/guide.md': 'Steps.\n',
    'commands/summarise.md': 'Summarise the notes.\n',
    ...files,
  });
  const key = 'plugin:local-tools:notes';
  const members = [
    ['plugin_skill', skillPath.split('/').at(-1) ?? '', skillPath],
    ['plugin_command', 'summarise', 'commands/summarise.md'],
  ] as const;
  return analyse({
    ...(cloudCopy ? { cloudCopy: CLOUD_COPY } : {}),
    invocableInventory: inventory(
      members.map(([kind, name], index) => ({
        id: `e${index}`,
        provider: 'claude',
        kind,
        name,
        displayName: name,
        description: '',
        insertText: `/notes:${name}`,
        invocationKey: `notes:${name}`,
        enableRef: {
          kind: 'plugin',
          marketplaceId: 'local-tools',
          pluginName: 'notes',
        },
      })),
    ),
    capabilityInventoryEntryIdsByKey: { [key]: ['e0', 'e1'] },
    sourceByInventoryEntryId: Object.fromEntries(
      members.map(([, , path], index) => [
        `e${index}`,
        {
          sourceRoot: root,
          memberPath: join(root, path),
          sourceVisibility: 'local' as const,
          runtimeKind: 'plugin_fragment' as const,
          rootName: 'notes',
        },
      ]),
    ),
    requests: [
      { key, provider: 'claude', required: true, bindingKey: SUBJECT },
    ],
  });
}

describe('checking a skill or plugin for secrets', () => {
  const THE_PLUGIN = 'The plugin "notes"';
  const THE_SKILL = 'The skill "notes"';
  const MANIFEST = '.claude-plugin/plugin.json';
  const SKILL_FILE = 'skills/notes/SKILL.md';
  const VALUE = 'a credential value';
  const ESCAPED = `"\\u0070assword":"${PASSWORD}"`;

  it.each<[string, string, string, string | null]>([
    ['a credential variable', 'notes.md', NPM_LINE, 'a credential variable'],
    ['a password in a URL', 'notes.md', URL_LINE, 'a password in a URL'],
    [
      'a URL password behind escaped slashes',
      'config.json',
      `{"db":"postgres:\\/\\/admin:${PASSWORD}@db\\/app"}\n`,
      'a password in a URL',
    ],
    ['an escaped password key', 'config.json', `{${ESCAPED}}\n`, VALUE],
    [
      'that key two levels down',
      'config.json',
      `{"db":{"primary":{${ESCAPED}}}}\n`,
      VALUE,
    ],
    [
      'a numeric password',
      'config.json',
      `{"\\u0070assword":${DIGITS}}\n`,
      VALUE,
    ],
    [
      'a partly escaped password key',
      'config.json',
      `{"pa\\u0073sword":"${PASSWORD}"}\n`,
      VALUE,
    ],
    [
      'an escaped password key in YAML',
      'config.yaml',
      `"\\u0070assword": "${PASSWORD}"\n`,
      VALUE,
    ],
    ['JSON nested too deeply to check', 'config.json', TOO_DEEP, null],
  ])(
    'a supporting file holding %s is left out of a cloud copy and blocks a share',
    async (_case, name, text, rule) => {
      const file = `skills/notes/${name}`;
      const copy = await analysePlugin({ [file]: text }, true);
      expect(copy.summary.state).toBe('ready');
      expect(withheld(copy)).toEqual([`${file}:suspected_secret`]);
      expect(packaged(copy)).toContain('skills/notes/guide.md');
      expect(packaged(copy)).not.toContain(file);
      const share = await analysePlugin({ [file]: text }, false);
      expect(share.summary.state).toBe('blocked');
      expect(blockers(share)).toEqual([
        {
          code: 'SUSPECTED_SECRET',
          message: refusal(THE_PLUGIN, rule, file),
          occurrences: [],
          subject: file,
          relativePath: file,
        },
      ]);
      expect(withheld(share)).toEqual([]);
      for (const analysis of [copy, share])
        await expectNowhere(analysis, NPM_VALUE, PASSWORD, DIGITS);
    },
  );

  it.each<[string, string, string, string]>([
    [
      'a URL password',
      SKILL_FILE,
      skill('notes', URL_LINE),
      'a password in a URL',
    ],
    [
      'an escaped password key in its frontmatter',
      SKILL_FILE,
      `---\nname: notes\ndescription: Notes.\n"\\u0070assword": "${PASSWORD}"\n---\nBody.\n`,
      VALUE,
    ],
    [
      'an escaped password in a frontmatter value',
      SKILL_FILE,
      `---\nname: notes\ndescription: "\\u0070assword: ${PASSWORD}"\n---\nBody.\n`,
      VALUE,
    ],
    [
      'an escaped password key in a JSON block',
      SKILL_FILE,
      skill('notes', `\`\`\`json\n{${ESCAPED}}\n\`\`\`\n`),
      VALUE,
    ],
    [
      'a credential variable',
      MANIFEST,
      `{"name":"notes","description":"Set NPM_TOKEN=${NPM_VALUE} first."}\n`,
      'a credential variable',
    ],
    [
      'a URL password behind escaped slashes',
      MANIFEST,
      `{"name":"notes","description":"Use postgres:\\/\\/admin:${PASSWORD}@db\\/app."}\n`,
      'a password in a URL',
    ],
    [
      'an escaped token',
      MANIFEST,
      `{"name":"notes","description":"Use gh\\u0070_${'Q'.repeat(30)}."}\n`,
      'a GitHub token',
    ],
    [
      'an escaped password key',
      MANIFEST,
      `{"name":"notes",${ESCAPED}}\n`,
      VALUE,
    ],
    [
      'an escaped password key under its author',
      MANIFEST,
      `{"name":"notes","author":{${ESCAPED}}}\n`,
      VALUE,
    ],
    [
      'an escaped password in its description',
      MANIFEST,
      `{"name":"notes","description":"\\u0070assword: ${PASSWORD}"}\n`,
      VALUE,
    ],
  ])(
    'a plugin with %s in %s is refused by a cloud copy and a share',
    async (_case, file, text, rule) => {
      for (const cloudCopy of [true, false]) {
        const analysis = await analysePlugin({ [file]: text }, cloudCopy);
        expect(analysis.summary.state).toBe('blocked');
        expect(analysis.secretRefusal).toBe(
          refusal(file === MANIFEST ? THE_PLUGIN : THE_SKILL, rule, file),
        );
        expect(blockers(analysis)).toEqual([
          expect.objectContaining({
            message: analysis.secretRefusal,
            relativePath: file,
          }),
        ]);
        expect(withheld(analysis)).toEqual([]);
        await expectNowhere(analysis, NPM_VALUE, PASSWORD, TOKEN);
      }
    },
  );

  it('names a standalone skill in its own refusals', async () => {
    const dirty = { 'SKILL.md': skill('helper', NPM_LINE) };
    expect((await analyseSkill(dirty, { cloudCopy: true })).secretRefusal).toBe(
      refusal('The skill "helper"', 'a credential variable', 'SKILL.md'),
    );
    expect(blockers(await analyseSkill({ 'notes.md': NPM_LINE }))).toEqual([
      expect.objectContaining({
        message: refusal(
          'The skill "helper"',
          'a credential variable',
          'notes.md',
        ),
      }),
    ]);
  });

  it('asks to drop an authorization header rather than use a placeholder', async () => {
    const copy = await analysePlugin(
      {
        [MANIFEST]:
          '{"name":"notes","description":"Send Authorization: Bearer ${{ secrets.API_TOKEN }} with each call."}\n',
      },
      true,
    );
    expect(copy.secretRefusal).toBe(
      'The plugin "notes" looks like it contains a secret (an authorization header in .claude-plugin/plugin.json). Remove the header line, or say which header to send without writing its value, then share again.',
    );
  });

  it.each([true, false])(
    'packages every file that only names placeholders or harmless escapes (cloud copy: %s)',
    async (cloudCopy) => {
      const text = skill(
        'notes',
        `${PLACEHOLDERS}See the caf\\u00e9 notes, the café menu and docs\\/guide.md.\n`,
      );
      const analysis = await analysePlugin(
        { [SKILL_FILE]: text, 'skills/notes/more.md': text },
        cloudCopy,
      );
      expect(analysis.summary.state).toBe('ready');
      expect(analysis.secretRefusal).toBeUndefined();
      expect(withheld(analysis)).toEqual([]);
      expect([...new Set(packaged(analysis))].sort()).toEqual([
        MANIFEST,
        'commands/summarise.md',
        SKILL_FILE,
        'skills/notes/guide.md',
        'skills/notes/more.md',
      ]);
    },
  );

  it.each([
    ['a token', TOKEN, NPM_LINE],
    ['a token, though its content is clean', TOKEN, 'Plain notes.\n'],
    ['a secret only as written', 'pwd=%53%65%63%72%65%74', NPM_LINE],
    [
      'a secret only when spaced',
      `done%0Agh${'p'}_${'V'.repeat(30)}`,
      NPM_LINE,
    ],
  ])(
    'a cloud copy leaves out a file whose name is %s, without showing the name',
    async (_case, name, text) => {
      const copy = await analyseSkill(
        { [`${name}.txt`]: text },
        { cloudCopy: true },
      );
      expect(copy.summary.state).toBe('ready');
      expect(withheld(copy)).toEqual(['[redacted path]:suspected_secret']);
      expect(packaged(copy)).toEqual(['SKILL.md', 'guide.md']);
      await expectNowhere(copy, name, text.trim());
    },
  );

  const HIDDEN_PATH = {
    subject: '[redacted path]',
    relativePath: '[redacted path]',
  };
  const named = (label: string): string =>
    `${label} looks like it contains a secret (a GitHub token). Rename it, then share again.`;
  const fileNamed = (owner: string): string =>
    `A file in ${owner} has a name that looks like it contains a secret (a GitHub token). Rename the file, then share again.`;
  it.each<[string, () => Promise<Analysis>, object]>([
    [
      'a plugin file',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analysePlugin({ [`skills/notes/${TOKEN}.txt`]: 'Notes.\n' }, false),
      { message: fileNamed('the plugin "notes"'), ...HIDDEN_PATH },
    ],
    [
      'a skill file',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analyseSkill({ [`${TOKEN}.txt`]: 'Notes.\n' }),
      { message: fileNamed('the skill "helper"'), ...HIDDEN_PATH },
    ],
    [
      'the folder of a file that is never shared',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analysePlugin({ [`skills/notes/${TOKEN}/.env`]: 'A=1\n' }, false),
      { code: 'EXPORT_DENIED_FILE', ...HIDDEN_PATH },
    ],
    [
      'a copied skill',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analyseSkill({}, { cloudCopy: true }, TOKEN),
      {
        message:
          "This skill's name looks like it contains a secret (a GitHub token). Rename the skill, then share again.",
      },
    ],
    [
      "a copied plugin's skill folder",
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analysePlugin(
          { [`skills/${TOKEN}/SKILL.md`]: skill('notes', URL_LINE) },
          true,
          `skills/${TOKEN}`,
        ),
      {
        message:
          'A skill it uses has a name that looks like it contains a secret (a GitHub token). Rename that skill, then share again.',
        ...HIDDEN_PATH,
      },
    ],
    [
      'a folder above a copied skill',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analysePlugin(
          { [`${TOKEN}/skills/notes/SKILL.md`]: skill('notes') },
          true,
          `${TOKEN}/skills/notes`,
        ),
      HIDDEN_PATH,
    ],
    [
      'the source label of a shared skill',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analyseSkill({}, { sourceLabel: TOKEN }),
      {
        message: named('A source label in this package'),
        subject: '[redacted name]',
      },
    ],
    [
      'the source label of a copied skill',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analyseSkill({}, { sourceLabel: TOKEN, cloudCopy: true }),
      {
        message: named('A source label in this package'),
        subject: '[redacted name]',
      },
    ],
    [
      'the source of an installed skill',
      (): Promise<CapabilityPackageAnalysisInternal> =>
        analyseSkill({}, { sourceId: `local:${TOKEN}` }),
      {
        message: named('An installed item in this package'),
        subject: '[redacted name]',
      },
    ],
  ])(
    'a secret naming %s blocks and is never shown',
    async (_case, run, blocker) => {
      const analysis = await run();
      expect(analysis.summary.state).toBe('blocked');
      expect(analysis.summary.blockers[0]).toMatchObject({
        code: 'SUSPECTED_SECRET',
        ...blocker,
      });
      await expectNowhere(analysis, TOKEN, PASSWORD);
    },
  );

  it('an unresolved invocation that looks like a secret is never shown and cannot be dismissed', async () => {
    const invocation = `/sk-${'Q'.repeat(24)}`;
    const analysis = await analyse({
      promptSources: [
        {
          provider: 'claude',
          target: 'subject',
          text: `Run ${invocation}, then /missing-helper and /dismissed-helper.`,
        },
      ],
      dismissedInvocations: [
        { provider: 'claude', token: invocation },
        { provider: 'claude', token: '/dismissed-helper' },
      ],
    });
    const [hidden, missing] = blockers(analysis, 'UNRESOLVED_INVOCATION');
    expect(hidden).toMatchObject({
      message:
        'A required invocation that looks like a secret (an API key) could not be resolved.',
      subject: '[redacted invocation]',
    });
    expect(hidden).not.toHaveProperty('dismissal');
    expect(missing).toMatchObject({
      message: 'Required invocation /missing-helper could not be resolved.',
      dismissal: { provider: 'claude', token: '/missing-helper' },
    });
    expect(analysis.summary.dismissedInvocations).toEqual([
      { provider: 'claude', token: '/dismissed-helper' },
    ]);
    expect(
      analysis.summary.manifest?.publisherNotes?.map(({ label }) => label),
    ).toEqual(['/dismissed-helper']);
    await expectNowhere(analysis, invocation.slice(1));
  });

  it('a cloud copy kept in step asks again once a consented file holds a secret', async () => {
    const { analyzeSkillCapabilityPackage, packageAnalysisConsentFacts } =
      await service();
    const { readRawSkill, writeRawSkill } = await import('../skill-service');
    const { getSkillDir } = await import('../paths');
    const { keepCloudSkillsInStep } = await import('../publish-skill-to-cloud');
    const at = '2026-11-20T00:00:00.000Z';
    const skillName = 'keep-step';
    const notes = join(getSkillDir('custom:app', skillName), 'notes.md');
    const analyseCopy = async (
      input: Parameters<typeof analyzeSkillCapabilityPackage>[0],
    ): Promise<string> =>
      (await analyzeSkillCapabilityPackage(input, { persistDismissals: false }))
        .analysisId;
    const consented = await packageAnalysisConsentFacts(
      await analyseCopy({
        sourceId: 'custom:app',
        skillName,
        rawSkill: await readRawSkill(`custom:app/${skillName}`),
        cloudCopy: true,
      }),
      [],
    );
    expect(consented?.ready).toBe(true);
    expect(consented?.files.join()).toContain('/notes.md');
    await writeRawSkill({
      skillName,
      rawSkill: skill(skillName, 'Read notes.md, then summarise.\n'),
    });
    fs.writeFileSync(notes, NPM_LINE);
    const unreached = (): Promise<never> =>
      Promise.reject(new Error('not reached'));
    const outcome = await keepCloudSkillsInStep(
      ['remote-keep'],
      { timeoutMs: 30_000 },
      {
        loadSkills: () =>
          Promise.resolve([
            {
              name: skillName,
              sourceId: 'custom:app',
              description: 'Helps.',
              source: 'Custom',
              installedAt: at,
              updatedAt: at,
              updateAvailable: false,
              remote: {
                accountId: 'acct-1',
                remoteId: 'remote-keep',
                contentHash: 'b'.repeat(64),
                shareScope: 'private',
                sharedAt: at,
              },
            },
          ]),
        readRawSkill,
        credentials: () =>
          Promise.resolve({ accountId: 'acct-1', context: mockCloudAccount }),
        analysisFacts: (analysisId, selected) =>
          Promise.resolve(packageAnalysisConsentFacts(analysisId, selected)),
        analyzeSkill: analyseCopy,
        readConsent: () =>
          Promise.resolve({
            accountId: 'acct-1',
            remoteId: 'remote-keep',
            keepInStep: true,
            consentedAt: at,
            selectedOptionalResourceIds: [],
            files: consented?.files ?? [],
            withheld: consented?.withheld ?? [],
            audience: 'private',
          }),
        linkedCopy: unreached,
        analysisResources: unreached,
        commitPackage: unreached,
        updateSharedSkill: unreached,
        writeLink: () => Promise.resolve(),
        writeConsent: () => Promise.resolve(),
      },
    );
    expect(outcome.usedLastCopy).toEqual([
      { name: skillName, reason: 'needs_consent' },
    ]);
    expect(requests).toEqual([]);
  });
});

const encoded = (value: unknown): Uint8Array => {
  const validated = validateSharedContainerDefinitionDocument(value);
  if (!validated.ok) throw new Error(validated.errors.join('; '));
  return encodeSharedContainerDefinitionDocument(validated.value);
};
const pipelineDefinition = (
  overrides: Partial<Definition> = {},
): Definition => ({
  kind: 'pipeline_definition',
  displayName: 'deploy',
  identity: 'pipeline:deploy',
  bindingKey: SUBJECT,
  document: encoded({
    version: 1,
    kind: 'pipeline_definition',
    references: [],
    name: 'deploy',
    yaml: 'steps:\n  - run: deploy\n',
  }),
  ...overrides,
});

describe('checking a workflow for secrets', () => {
  const pipeline = (
    rawContent = PIPELINE_YAML,
    name = 'deploy',
    pipelineKey = 'action',
  ): NonNullable<Input['automationPipelines']>[number] => ({
    pipelineKey,
    name,
    source: 'user',
    rawContent,
    bindingKey: SUBJECT,
  });
  const withAsset = (
    files: Record<string, string>,
    { assetId = 'data', path = 'data', name = 'deploy' } = {},
  ): Partial<Input> => {
    const homedir = folder({ 'data/readme.txt': 'Read me.\n', ...files });
    return {
      homedir,
      automationPipelines: [pipeline(PIPELINE_YAML, name)],
      fileAssets: [
        {
          pipelineKey: 'action',
          assetId,
          sourcePath: join(homedir, path),
          required: true,
          installMode: 'seed',
          localState: [],
        },
      ],
    };
  };
  const portable = (
    kind: 'pipeline_action' | 'child_pipeline',
    memberPath: string,
    files: Record<string, string>,
  ): Partial<Input> => {
    const root = folder(files);
    const displayName = kind === 'pipeline_action' ? 'build' : memberPath;
    return {
      portableResources: [
        {
          kind,
          displayName,
          invocationKeys: [displayName],
          bindingKey: SUBJECT,
          descriptor: {
            sourceRoot: root,
            memberPath,
            exportRoot: root,
            sourceVisibility: 'local',
            runtimeKind: 'plugin_fragment',
            rootName: 'pipelines-test',
          },
        },
      ],
    };
  };
  const withAction = (files: Record<string, string>): Partial<Input> =>
    portable('pipeline_action', 'actions/build', {
      'actions/build/run.sh': 'echo build\n',
      ...files,
    });
  const withRequirement = (
    overrides: Partial<
      NonNullable<Input['environmentRequirements']>[number]
    > = {},
  ): Partial<Input> => ({
    environmentRequirements: [
      {
        id: 'mcp:demo',
        kind: 'mcp',
        displayName: 'demo',
        required: true,
        affectedSteps: [],
        setupHint: 'Connect it.',
        ...overrides,
      },
    ],
  });
  const bigFile = (): Partial<Input> => {
    const input = withAsset({});
    fs.writeFileSync(
      join(input.homedir ?? '', 'data', `${TOKEN}.bin`),
      Buffer.alloc(PIPELINE_PACKAGE_MAX_FILE_BYTES + 1),
    );
    return input;
  };
  const NAME = {
    message: matching(
      /look(s like it contains| like they contain) a secret \(.*a GitHub token\)\. Rename (it|them), then share again\.$/,
    ),
    subject: '[redacted name]',
  };
  const PATH = {
    message:
      'A file path in this package looks like it contains a secret (a GitHub token). Rename it, then share again.',
    subject: '[redacted path]',
  };
  const STEP = {
    message:
      'A step name in this package looks like it contains a secret (a GitHub token). Rename it, then share again.',
    subject: '[redacted name]',
  };
  const jobId = TOKEN;
  const stepId = 'build';
  const HIDDEN_STEP = { jobId: '[redacted name]', stepId };

  it.each<[string, () => Partial<Input>, object, string?]>([
    [
      'a pipeline name',
      (): { automationPipelines: AutomationPipelinePortableInput[] } => ({
        automationPipelines: [pipeline(PIPELINE_YAML, TOKEN)],
      }),
      NAME,
    ],
    [
      'a pipeline key',
      (): Partial<Input> => ({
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
          pipeline(),
          pipeline(PIPELINE_YAML, 'deploy', TOKEN),
        ],
      }),
      NAME,
    ],
    [
      'an asset id',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAsset({}, { assetId: TOKEN }),
      NAME,
    ],
    [
      'an asset id and its pipeline name',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAsset({}, { assetId: TOKEN, name: TOKEN }),
      {
        message:
          'Names in this package look like they contain a secret (id, name, asset id, folder name, pipeline name; a GitHub token). Rename them, then share again.',
      },
    ],
    [
      'an asset file name',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAsset({ [`data/${TOKEN}.txt`]: 'Notes.\n' }),
      PATH,
    ],
    [
      'the folder of an asset file that is never shared',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAsset({ [`data/${TOKEN}/.env`]: 'A=1\n' }),
      PATH,
    ],
    [
      'the path of a missing asset folder',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAsset({}, { path: `${TOKEN}/data` }),
      {
        code: 'MISSING_REQUIRED_ASSET',
        message:
          'Asset "data" in "deploy" has no folder at [redacted path]. Create it, or mark the asset as not required.',
      },
      'refused as it is',
    ],
    [
      'the pipeline of a missing asset folder',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAsset({}, { path: 'gone', name: TOKEN }),
      {
        code: 'MISSING_REQUIRED_ASSET',
        message: containing(
          'Asset "data" in "[redacted name]" has no folder at ',
        ),
      },
    ],
    [
      'an asset file over the size limit',
      bigFile,
      {
        code: 'PACKAGE_LIMIT_EXCEEDED',
        message:
          'Part of this package looks like it contains a secret (a GitHub token), so the details are hidden. Rename it, then share again.',
      },
      'refused as it is',
    ],
    [
      'a child pipeline',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        portable('child_pipeline', `pipelines/${TOKEN}.yml`, {
          [`pipelines/${TOKEN}.yml`]: PIPELINE_YAML,
        }),
      NAME,
    ],
    [
      'an action file',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAction({ [`actions/build/${TOKEN}.txt`]: 'Notes.\n' }),
      PATH,
    ],
    [
      'an action file that also holds a secret',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withAction({ [`actions/build/${TOKEN}.md`]: URL_LINE }),
      {
        message: refusal(
          'The pipeline action "build"',
          'a password in a URL',
          '[redacted path]',
        ),
        subject: '[redacted path]',
      },
      'refused as it is',
    ],
    [
      'a requirement',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withRequirement({ displayName: TOKEN }),
      NAME,
    ],
    [
      'a requirement id',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withRequirement({ id: `mcp:${TOKEN}` }),
      NAME,
    ],
    [
      'a requirement setup hint',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withRequirement({ setupHint: `Connect ${TOKEN} first.` }),
      NAME,
    ],
    [
      'a requirement whose invocations were tried twice',
      (): Partial<Input> => ({
        ...withRequirement({ displayName: TOKEN }),
        promptSources: [
          {
            provider: 'claude',
            target: 'subject',
            text: 'Run /missing-helper.',
            unconfirmed: true,
          },
        ],
        dismissedReferences: [{ kind: 'child_pipeline_ref', token: TOKEN }],
      }),
      NAME,
    ],
    [
      'the step a requirement affects',
      (): Partial<AnalyzeCapabilityPackageInput> =>
        withRequirement({ affectedSteps: [{ jobId, stepId }] }),
      STEP,
    ],
    [
      'the step of a publisher note',
      (): {
        promptSources: {
          provider: 'claude';
          jobId: string;
          stepId: string;
          text: string;
        }[];
        dismissedInvocations: { provider: 'claude'; token: string }[];
      } => ({
        promptSources: [
          { provider: 'claude', jobId, stepId, text: 'Run /dismissed.' },
        ],
        dismissedInvocations: [{ provider: 'claude', token: '/dismissed' }],
      }),
      STEP,
    ],
    [
      'the step of an unresolved invocation',
      (): {
        promptSources: {
          provider: 'claude';
          jobId: string;
          stepId: string;
          text: string;
        }[];
      } => ({
        promptSources: [
          { provider: 'claude', jobId, stepId, text: 'Run /missing-tool.' },
        ],
      }),
      { code: 'UNRESOLVED_INVOCATION', occurrences: [HIDDEN_STEP] },
    ],
    [
      'the step of a blocker the app found',
      (): {
        hostBlockers: {
          code: 'INVALID_PACKAGE';
          message: string;
          subject: string;
          occurrences: { jobId: string; stepId: string }[];
        }[];
      } => ({
        hostBlockers: [
          {
            code: 'INVALID_PACKAGE',
            message: 'This step is not supported.',
            subject: 'build',
            occurrences: [{ jobId, stepId }],
          },
        ],
      }),
      { code: 'INVALID_PACKAGE', occurrences: [HIDDEN_STEP] },
    ],
  ])(
    'a secret naming %s blocks the share and is never shown',
    async (_case, input, blocker, otherwise = '') => {
      const supplied = input();
      const occurrence = supplied.hostBlockers?.[0]?.occurrences[0];
      const analysis = await analyse(supplied);
      expect(analysis.summary.blockers).toContainEqual(
        expect.objectContaining({ code: 'SUSPECTED_SECRET', ...blocker }),
      );
      if (supplied.hostBlockers)
        expect(occurrence).toEqual({ jobId: TOKEN, stepId: 'build' });
      expect(analysis.summary.state).toBe('blocked');
      if (otherwise === '')
        expect(analysis.secretRefusal).toMatch(/a GitHub token/);
      await expectNowhere(analysis, TOKEN);
    },
  );

  const secretDefinition = (overrides: Partial<Definition> = {}): Definition =>
    pipelineDefinition({
      displayName: TOKEN,
      identity: `pipeline:${TOKEN}`,
      ...overrides,
    });
  it.each<[string, Definition[], string]>([
    [
      'only its name is one',
      [secretDefinition({ identity: 'pipeline:deploy' })],
      'A pipeline',
    ],
    [
      'only its identity is one',
      [secretDefinition({ displayName: 'deploy' })],
      'A pipeline',
    ],
    [
      'it is listed twice',
      [secretDefinition(), secretDefinition()],
      'A pipeline',
    ],
    [
      'it cannot be read',
      [secretDefinition({ kind: 'agent_definition' })],
      'An agent',
    ],
    [
      'what it needs is missing',
      [
        secretDefinition({
          requestKeys: [
            {
              provider: 'claude',
              key: 'skill:custom:app:missing',
              required: true,
            },
          ],
          promptTexts: [{ provider: 'claude', text: 'Run /missing-tool.' }],
        }),
      ],
      'A pipeline',
    ],
  ])(
    'a definition named with a secret blocks on its name alone when %s',
    async (_case, definitionResources, label) => {
      const analysis = await analyse({ definitionResources });
      expect(analysis.summary.blockers).toEqual([
        expect.objectContaining({
          code: 'SUSPECTED_SECRET',
          message: `${label} has a name that looks like it contains a secret (a GitHub token). Rename it, then share again.`,
          subject: '[redacted name]',
        }),
      ]);
      await expectNowhere(analysis, TOKEN);
    },
  );

  it.each<[string, string, string, string | null]>([
    [
      'a token behind a JSON escape',
      'notes.json',
      `{"note":"see gh${'p'}\\u005f${'W'.repeat(30)}"}\n`,
      'a GitHub token',
    ],
    [
      'a token behind a text escape',
      'notes.md',
      `see gh${'p'}\\x5f${'W'.repeat(30)} for access\n`,
      'a GitHub token',
    ],
    ['a password in a URL', 'notes.md', URL_LINE, 'a password in a URL'],
    ['JSON nested too deeply to check', 'notes.json', TOO_DEEP, null],
  ])(
    'no asset, action, child pipeline or pipeline holding %s is uploaded',
    async (_case, file, text, rule) => {
      const asset = withAsset({ [`data/${file}`]: text });
      const child = portable('child_pipeline', 'pipelines/notes.yml', {
        'pipelines/notes.yml': text,
      });
      const action = withAction({ [`actions/build/${file}`]: text });
      const yaml = rule === null ? text : `${PIPELINE_YAML}# ${text}`;
      const actionFile = `actions/build/${file}`;
      const actionRefusal = refusal(
        'The pipeline action "build"',
        rule,
        actionFile,
      );
      const childRefusal = refusal(
        'The child pipeline "pipelines/notes.yml"',
        rule,
        'pipelines/notes.yml',
      );
      const cases: Array<[Partial<Input>, string]> = [
        [asset, refusal('The asset "data" in "deploy"', rule, file)],
        [action, actionRefusal],
        [{ ...action, cloudCopy: CLOUD_COPY }, actionRefusal],
        [child, childRefusal],
        [{ ...child, cloudCopy: CLOUD_COPY }, childRefusal],
        [
          { automationPipelines: [pipeline(yaml)] },
          refusal('The pipeline "deploy"', rule, 'pipeline.yaml'),
        ],
      ];
      for (const [input, message] of cases) {
        const analysis = await analyse(input);
        expect(blockers(analysis)).toEqual([
          expect.objectContaining({ message }),
        ]);
        expect(uploaded(analysis)).not.toContain(text.trim());
      }
      const copy = await analyse({ ...asset, cloudCopy: CLOUD_COPY });
      expect(blockers(copy)).toEqual([]);
      expect(copy.summary.withheldFiles).toEqual([
        {
          pipelineKey: 'action',
          assetId: 'data',
          relativePath: file,
          reason: 'suspected_secret',
        },
      ]);
      expect(uploaded(copy)).not.toContain(text.trim());
      expect(uploaded(copy)).toContain('Read me.');
    },
  );

  it.each([
    ['a raw line break', '\n'],
    ['an escaped line break', '\\n'],
    ['a unicode-escaped line break', '\\u000a'],
  ])(
    'a child pipeline is blocked when its plugin.json holds a token after %s',
    async (_case, lineBreak) => {
      const input = portable('child_pipeline', 'pipelines/notes.yml', {
        'pipelines/notes.yml': PIPELINE_YAML,
        '.claude-plugin/plugin.json': `{"name":"notes","description":"Done${lineBreak}${TOKEN}"}\n`,
      });
      for (const extra of [{}, { cloudCopy: CLOUD_COPY }]) {
        const analysis = await analyse({ ...input, ...extra });
        expect(blockers(analysis)).toEqual([
          expect.objectContaining({
            message: 'A dependency file may contain a credential.',
            relativePath: '.claude-plugin/plugin.json',
          }),
        ]);
        await expectNowhere(analysis, TOKEN);
      }
    },
  );

  it('blocks a run step that separates a URL credential with a tab', async () => {
    const analysis = await analyse({
      automationPipelines: [
        pipeline(
          'name: deploy\njobs:\n  build:\n    steps:\n      - run: curl -u\tadmin:hunter2pass https://example.com\n',
        ),
      ],
    });
    expect(blockers(analysis)).toEqual([
      expect.objectContaining({
        message: refusal(
          'The pipeline "deploy"',
          'a password in a URL',
          'pipeline.yaml',
        ),
      }),
    ]);
    await expectNowhere(analysis, 'hunter2pass');
  });

  it('packages ordinary names, placeholders and an empty credential export', async () => {
    const commit = 'a3bb15e1dae739c959ee1526cbeb28003ce77463';
    const analysis = await analyse({
      ...withAsset(
        { 'data/api-token.md': PLACEHOLDERS },
        { assetId: 'api-token-docs', name: 'api-key-rotation' },
      ),
      automationPipelines: [
        pipeline(PIPELINE_YAML, 'api-key-rotation'),
        pipeline(
          'name: deploy\njobs:\n  build:\n    steps:\n      - run: |\n          export NPM_TOKEN=\n          npm ci\n',
          'token-refresh',
          commit,
        ),
      ],
      pipelineInventory: [
        {
          key: commit,
          pipelineId: 'p1',
          name: 'token-refresh',
          source: 'user',
          path: '/pipelines/token-refresh.yml',
          hasInstalledPackage: false,
        },
      ],
      pipelineRequests: [{ pipelineId: 'p1', source: 'user' }],
      portableResources: [
        ...(withAction({
          'actions/build/secrets-manager/README.md': PLACEHOLDERS,
          'actions/build/password-reset.yaml': 'steps: []\n',
        }).portableResources ?? []),
        ...(portable('child_pipeline', 'pipelines/password-reset-flow.yml', {
          'pipelines/password-reset-flow.yml': `${PIPELINE_YAML}# ${PLACEHOLDERS}`,
        }).portableResources ?? []),
      ],
      definitionResources: [pipelineDefinition()],
    });
    expect(blockers(analysis)).toEqual([]);
    expect(analysis.summary.withheldFiles ?? []).toEqual([]);
    expect(JSON.stringify(analysis.summary)).not.toContain('[redacted');
    expect(packaged(analysis)).toEqual(
      expect.arrayContaining([
        'actions/build/secrets-manager/README.md',
        'actions/build/password-reset.yaml',
        'pipelines/password-reset-flow.yml',
      ]),
    );
    expect(uploaded(analysis)).toContain('export NPM_TOKEN=');
    expect(uploaded(analysis)).toContain(PLACEHOLDERS.trim());
  });
});

describe('committing an analysed package', () => {
  async function registerReady(
    analysisId: string,
    skillName: string,
    rawSkill: string,
    shared: 'on its own' | 'in the cloud' | 'inside another item',
  ): Promise<string> {
    const { registerPackageAnalysisInDaemon } =
      await import('../../lib/daemon-package-analysis-route');
    const sha256 = shaOf(rawSkill);
    const size = bytesOf(rawSkill).length;
    const id = `res-${skillName}`;
    await registerPackageAnalysisInDaemon({
      summary: {
        analysisId,
        state: 'ready',
        pipelineContentHash: sha256,
        manifest: {
          version: 1,
          pipelineContentHash: sha256,
          resources: [
            {
              id,
              kind: 'standalone_skill',
              ...(shared === 'inside another item' && {
                installedItemRef: {
                  kind: 'skill' as const,
                  sourceId: 'custom:app',
                  skillName,
                },
              }),
              displayName: skillName,
              sourceLabel: 'Custom',
              sourceVisibility: 'local',
              invocationKeys: [`/${skillName}`],
              dependencyResourceIds: [],
              trees: [
                {
                  provider: 'claude',
                  runtimeKind: 'standalone_skill',
                  rootName: skillName,
                  entries: [{ path: 'SKILL.md', sha256, size, mode: 'read' }],
                },
              ],
            },
          ],
          bindings: [{ target: 'subject', resourceIds: [id] }],
          environmentRequirements: [],
          totalFiles: 1,
          totalBytes: size,
        },
        blockers: [],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      optionalBindings: [],
      blobs: [{ sha256, dataBase64: Buffer.from(rawSkill).toString('base64') }],
      sourceStats: [],
      sourceDirectories: [],
      ...(shared !== 'inside another item' && {
        skill: {
          sourceId: 'custom:app',
          skillName,
          rawSkill,
          ...(shared === 'in the cloud' && { cloudCopy: true }),
        },
      }),
    });
    return sha256;
  }

  describe('checks a skill for secrets once more, although its package was ready', () => {
    const request = { analysisId: '', selectedOptionalResourceIds: [] };
    let made = 0;
    beforeEach(() => {
      made += 1;
      request.analysisId = `ready-with-secret-${made}`;
    });
    const failure = {
      kind: 'unavailable',
      stage: 'prepare',
      message: refusal(
        'The skill "deploy-env"',
        'a credential variable',
        'SKILL.md',
      ),
    };
    const register = (
      shared: Parameters<typeof registerReady>[3],
    ): Promise<string> =>
      registerReady(
        request.analysisId,
        'deploy-env',
        skill('deploy-env', NPM_LINE),
        shared,
      );

    it.each([
      ['a skill', SKILLS_CHANNELS.PACKAGE_COMMIT, 'on its own'],
      [
        'a collection',
        COLLECTIONS_CHANNELS.PACKAGE_COMMIT,
        'inside another item',
      ],
      [
        'a project template',
        IPC_CHANNELS.chatProjectTemplatePackageCommit,
        'inside another item',
      ],
    ] as const)('when %s is shared', async (_item, channel, shared) => {
      await register(shared);
      const { analysisId } = request;
      const result = await invoke(channel, { analysisId });
      expect(result).toMatchObject({ ok: false, failure });
      expect(JSON.stringify(result)).not.toContain(NPM_VALUE);
      expect(requests).toEqual([]);
    });

    it.each<
      [
        string,
        Parameters<typeof registerReady>[3],
        (service: typeof PipelinePackageService) => Promise<unknown>,
      ]
    >([
      [
        'a scheduled workflow is shared',
        'inside another item',
        (packages): Promise<unknown> =>
          packages.createPackagedAutomationCapabilityPackage(request),
      ],
      [
        'a workflow is shared',
        'inside another item',
        async (packages): Promise<unknown> => {
          jest
            .spyOn(
              await import('../../pipelines/resource-lanes'),
              'pipelineResourceContextEnabled',
            )
            .mockReturnValue(false);
          return packages.createPackagedSharedPipeline({
            ...request,
            rawPipeline: PIPELINE_YAML,
            distributionMode: 'package',
          });
        },
      ],
      [
        'a skill is added to the cloud',
        'in the cloud',
        async (packages): Promise<unknown> => {
          await packages.bindCloudCopyAnalysis(
            request.analysisId,
            'acct-1',
            'private',
          );
          return packages.createSkillCloudCopyCapabilityPackage(
            request,
            'private',
            mockCloudAccount,
          );
        },
      ],
    ])('when %s', async (_case, shared, commit) => {
      await register(shared);
      const error = await caught(commit(await service()));
      expect(error).toMatchObject({
        name: 'SkillSecretDetectedError',
        ...failure,
      });
      expect(JSON.stringify(error)).not.toContain(NPM_VALUE);
      expect(requests).toEqual([]);
    });
  });

  it('never uploads a workflow its analysis blocked', async () => {
    const { analyzePackageRequest, createPackagedSharedPipeline } =
      await service();
    const rawPipeline = `name: deploy\non: dispatch\ndependencies:\n  - id: tool\n    kind: local_runtime\n    runtime: node\n    required: true\n    install:\n      instructions: ${NPM_LINE}jobs:\n  build:\n    steps:\n      - id: compile\n        run: echo build\n`;
    const message =
      'A requirement name in this package looks like it contains a secret (a credential variable). Rename it, then share again.';
    const summary = await analyzePackageRequest(
      { rawPipeline },
      { persistDismissals: false },
    );
    expect(summary).toMatchObject({
      state: 'blocked',
      blockers: [{ message, subject: '[redacted name]' }],
    });
    expect(JSON.stringify(summary)).not.toContain(NPM_VALUE);
    const { analysisId } = summary;
    expect(
      await invoke(SKILLS_CHANNELS.PACKAGE_COMMIT, { analysisId }),
    ).toMatchObject({
      ok: false,
      failure: { kind: 'dependency-review', stage: 'prepare', message },
    });
    await expect(
      createPackagedSharedPipeline({
        rawPipeline,
        distributionMode: 'package',
        analysisId,
        selectedOptionalResourceIds: [],
      }),
    ).rejects.toMatchObject({ name: 'PackageAnalysisBlockedError', message });
    expect(requests).toEqual([]);
  });

  it('asks for a new review when the analysis is gone, before any request', async () => {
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
      ({ createPackagedSharedPipeline: create } = await service());
    });
    jest.dontMock('../../pipelines/resource-lanes');
    if (!create) throw new Error('service not loaded');
    await expect(
      create({
        sourcePipelineId: 'pipeline-local',
        rawPipeline: PIPELINE_YAML,
        distributionMode: 'package',
        analysisId: 'analysis-already-used',
        selectedOptionalResourceIds: [],
      }),
    ).rejects.toMatchObject({ name: 'PackageAnalysisMissingError' });
    expect(requests).toEqual([]);
    await expect(
      (await service()).bindCloudCopyAnalysis('gone', 'acct-1', 'private'),
    ).rejects.toMatchObject({ name: 'PackageAnalysisMissingError' });
  });

  it('commits a cloud copy only as one, and only to the account it was reviewed for', async () => {
    const {
      bindCloudCopyAnalysis,
      cancelPackageAnalysis,
      createSkillCloudCopyCapabilityPackage,
      createSubjectCapabilityPackage,
      readAnalyzedCapabilityPackage,
    } = await service();
    const request = {
      analysisId: 'skill-cloud-copy',
      selectedOptionalResourceIds: [],
    };
    const sha256 = await registerReady(
      request.analysisId,
      'pinned',
      skill('pinned'),
      'in the cloud',
    );
    await bindCloudCopyAnalysis(request.analysisId, 'acct-1', 'private');
    const message =
      'This review was not made for adding this item to the cloud. Review it again.';
    const copyRequest = {
      ...request,
      cloudCopyAccountId: 'acct-1',
      cloudCopyAudience: 'private' as const,
    };
    await expect(
      createSubjectCapabilityPackage(copyRequest),
    ).rejects.toMatchObject({ message });
    const { baseUrl, account } = mockCloudAccount;
    for (const context of [
      { ...mockCloudAccount, account: { ...account, id: 'acct-2' } },
      { baseUrl, apiKey: '' },
    ])
      await expect(
        createSkillCloudCopyCapabilityPackage(request, 'private', context),
      ).rejects.toMatchObject({ message });
    const prepared = await readAnalyzedCapabilityPackage(copyRequest);
    await cancelPackageAnalysis(request.analysisId);
    await expect(prepared.readBlob(sha256)).rejects.toMatchObject({
      name: 'PackageAnalysisMissingError',
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      void cancelPackageAnalysis('');
      await new Promise<void>((resolve): void => {
        setTimeout(resolve, 25);
      });
      expect(unhandled).toEqual([]);
      await expect(cancelPackageAnalysis('')).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('refuses to publish a plugin whose reviewed manifest is gone', async () => {
    const { publishPluginPackageToCloud } =
      await import('../../plugins/publish-plugin-to-cloud');
    const { PackageAnalysisMissingError } =
      await import('../../sharing/share-operation-result');
    const pluginName = 'plug-a';
    const marketplaceId = 'mkt-1';
    const upload = jest.fn().mockResolvedValue({
      marketplaceId: 'remote-mkt',
      pluginKey: pluginName,
      contentHash: 'h1',
    });
    const entries: PipelinePackageManifestV1['resources'][number]['trees'][number]['entries'] =
      [
        {
          path: '.claude-plugin/plugin.json',
          sha256: 'd'.repeat(64),
          size: 16,
          mode: 'read',
        },
      ];
    const blobs = new Map<string, Uint8Array>();
    const reads: string[] = [];
    let active = 0;
    let peak = 0;
    const publish = (): Promise<unknown> =>
      publishPluginPackageToCloud(
        {
          entryId: `plugin:${marketplaceId}/${pluginName}`,
          marketplaceId,
          pluginName,
          install: 'none',
        },
        {
          analysisId: 'missing-manifest',
          selectedOptionalResourceIds: [],
          keepInStep: false,
        },
        { id: marketplaceId, label: 'Local' },
        {
          readPackage: () =>
            Promise.resolve({
              manifest: {
                version: 1,
                pipelineContentHash: 'c'.repeat(64),
                resources: [
                  {
                    installedItemRef: {
                      kind: 'plugin',
                      marketplaceId,
                      pluginName,
                    },
                    id: 'res-plugin',
                    kind: 'plugin_skill',
                    displayName: pluginName,
                    sourceLabel: 'Local',
                    sourceVisibility: 'local',
                    invocationKeys: ['/plug-a'],
                    dependencyResourceIds: [],
                    trees: [
                      {
                        provider: 'claude',
                        runtimeKind: 'plugin_fragment',
                        rootName: pluginName,
                        entries,
                      },
                    ],
                  },
                ],
                bindings: [{ target: 'subject', resourceIds: ['res-plugin'] }],
                environmentRequirements: [],
                totalFiles: entries.length,
                totalBytes: entries.reduce(
                  (sum, entry): number => sum + entry.size,
                  0,
                ),
              },
              readBlob: async (digest: string): Promise<Uint8Array> => {
                const bytes = blobs.get(digest);
                if (!bytes) throw new PackageAnalysisMissingError();
                reads.push(digest);
                active += 1;
                peak = Math.max(peak, active);
                await Promise.resolve();
                active -= 1;
                return bytes;
              },
            }),
          credentials: () => Promise.resolve(mockCloudAccount),
          missingBlobs: (hashes): Promise<string[]> =>
            Promise.resolve([...hashes]),
          upload,
        },
        { expectedAccountId: 'acct-1' },
      );
    const error = await caught(publish());
    expect(error).toBeInstanceOf(CatalogHostRefusedError);
    expect(error).toMatchObject({ refusal: 'publish-package-stale' });
    expect(upload).not.toHaveBeenCalled();
    entries.length = 0;
    for (let i = 0; i < 32; i += 1) {
      const bytes = bytesOf(`skill-body-${i}\n`);
      const sha256 = shaOf(bytes);
      blobs.set(sha256, bytes);
      for (let copy = 0; copy < 5; copy += 1)
        entries.push({
          path: `skills/s-${i}-${copy}/SKILL.md`,
          sha256,
          size: bytes.byteLength,
          mode: 'read',
        });
    }
    await publish();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(reads.sort()).toEqual([...blobs.keys()].sort());
    expect(peak).toBeLessThanOrEqual(8);
  });
});

describe('sharing an installed plugin for Claude and Codex', () => {
  const KEY = 'plugin:local-tools:notes';
  interface Row {
    provider: 'claude' | 'codex';
    state?: 'unprepared' | 'no source';
    marketplaceId?: string;
  }
  const claude: Row = { provider: 'claude' };
  const codex: Row = { provider: 'codex' };
  const unprepared: Row = { provider: 'codex', state: 'unprepared' };
  const idOf = ({ provider }: Row): string => `${provider}-notes`;
  function installed(
    rows: Row[],
  ): Pick<Input, 'invocableInventory' | 'sourceByInventoryEntryId'> {
    return {
      invocableInventory: inventory(
        rows.map((row) => {
          const invocation = `${row.provider === 'codex' ? '$' : '/'}notes:notes`;
          return {
            id: idOf(row),
            provider: row.provider,
            kind: 'plugin_skill',
            name: 'notes',
            displayName: invocation,
            description: '',
            insertText: `${invocation} `,
            invocationKey: invocation,
            enableRef: {
              kind: 'plugin',
              marketplaceId: row.marketplaceId ?? 'local-tools',
              pluginName: 'notes',
            },
            ...(row.state === 'unprepared'
              ? { requiresCodexCompatPrepare: true }
              : {}),
          };
        }),
      ),
      sourceByInventoryEntryId: Object.fromEntries(
        rows
          .filter(({ state }) => state === undefined)
          .map((row) => [
            idOf(row),
            {
              sourceRoot: folder({
                [`.${row.provider}-plugin/plugin.json`]: '{"name":"notes"}\n',
                'skills/notes/SKILL.md': skill('notes', 'Take notes.\n'),
              }),
              memberPath: 'skills/notes',
              sourceVisibility: 'private' as const,
              runtimeKind: 'plugin_fragment' as const,
              rootName: 'notes',
            },
          ]),
      ),
    };
  }
  const analysePreset = (rows: Row[]): Promise<Analysis> => {
    const found = installed(rows);
    const capabilityInventoryEntryIdsByKey = { [KEY]: rows.map(idOf) };
    return analyse({
      rawContent: KEY,
      ...found,
      capabilityInventoryEntryIdsByKey,
      requests: subjectCapabilityRequests(
        [KEY],
        found.invocableInventory,
        capabilityInventoryEntryIdsByKey,
      ),
    });
  };
  const agent: Definition = {
    kind: 'agent_definition',
    displayName: 'Notes',
    identity: 'agent:agent_model_notes',
    bindingKey: SUBJECT,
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
    requestKeys: (['claude', 'codex'] as const).map((provider) => ({
      key: KEY,
      provider,
      required: true,
    })),
  };
  const analyseAgent = (rows: Row[]): Promise<Analysis> =>
    analyse({
      ...installed(rows),
      definitionResources: [
        agent,
        pipelineDefinition({ dependsOnIdentities: [agent.identity] }),
      ],
    });
  const outcome = (analysis: Analysis): [unknown[], string[]] => [
    analysis.summary.blockers.map(({ message }) => message),
    (analysis.summary.manifest?.resources ?? [])
      .filter(({ kind }) => kind.startsWith('plugin_'))
      .flatMap(({ trees }) => trees.map(({ provider }) => provider))
      .sort(),
  ];
  const CLAUDE_GONE = 'The source for /notes:notes is unavailable.';
  const PRESET_MISSING = `Required claude structured dependency ${KEY} could not be resolved.`;

  it.each<[string, Row[], string[]]>([
    ['its Codex copy not prepared', [claude, unprepared], ['claude']],
    ['Codex compatibility off', [claude], ['claude']],
    ['a prepared Codex copy', [claude, codex], ['claude', 'codex']],
  ])(
    'shares a model preset and an agent whose Claude plugin has %s',
    async (_case, rows, providers) => {
      expect(outcome(await analysePreset(rows))).toEqual([[], providers]);
      const shared = await analyseAgent(rows);
      expect(outcome(shared)).toEqual([[], providers]);
      expect(
        shared.summary.manifest?.resources
          .map(({ kind }) => kind)
          .filter((kind) => kind.endsWith('_definition'))
          .sort(),
      ).toEqual(['agent_definition', 'pipeline_definition']);
    },
  );

  it.each<[string, Row[], string]>([
    [
      'whose Claude copy is gone',
      [{ provider: 'claude', state: 'no source' }, unprepared],
      CLAUDE_GONE,
    ],
    ['that is not on this machine', [], PRESET_MISSING],
    ['that only Codex has', [codex], PRESET_MISSING],
  ])(
    'refuses a model preset with a plugin %s',
    async (_case, rows, message) => {
      const [messages] = outcome(await analysePreset(rows));
      expect(messages).toContain(message);
    },
  );

  it('refuses an agent whose plugin is missing, even beside another of the same name', async () => {
    const message = `Required claude dependency ${KEY} of Notes could not be resolved.`;
    for (const rows of [[], [{ ...claude, marketplaceId: 'other-tools' }]])
      expect(outcome(await analyseAgent(rows))[0]).toContain(message);
  });

  it('refuses a pipeline whose Codex step needs the unprepared copy', async () => {
    const analysis = await analyse({
      ...installed([claude, unprepared]),
      definitionResources: [
        pipelineDefinition({
          requestKeys: [{ key: KEY, provider: 'codex', required: true }],
        }),
      ],
    });
    expect(outcome(analysis)[0]).toContain(
      'The source for $notes:notes is unavailable.',
    );
  });
});

describe('package records kept by the daemon', () => {
  const { read, write } = PIPELINE_PACKAGE_GRANTS;
  const AT = '2026-12-17T00:00:00.000Z';
  let dataRoot = '';
  const storePath = (): string =>
    join(dataRoot, 'pipeline-package-installs.json');
  const stored = (): unknown =>
    JSON.parse(fs.readFileSync(storePath(), 'utf8'));
  const find = (
    owner: CapabilityPackageInstallOwner,
    root = dataRoot,
  ): Promise<CapabilityPackageInstallRecordV1 | null> =>
    findCapabilityPackageInstallByOwner(root, owner);
  const skillOwner = (localId: string): CapabilityPackageInstallOwner => ({
    kind: 'skill',
    localId,
  });
  const plain = (
    owner: CapabilityPackageInstallOwner,
    content = 'x',
  ): CapabilityPackageInstallRecordV1 => ({
    owner,
    pipelineContentHash: shaOf(content),
    distributionMode: 'definition_only',
    installedAt: AT,
  });
  const pinned = (
    owner: CapabilityPackageInstallOwner,
    letter: string,
    installedAt = AT,
  ): CapabilityPackageInstallRecordV1 => ({
    owner,
    pipelineContentHash: shaOf('x'),
    packageDigest: `pp:v1:${letter.repeat(43)}`,
    installedAt,
  });
  const writer = (
    flushDirectory = directoryFlush.flushDirectory,
    beforeLock = (): Promise<void> => Promise.resolve(),
    create = createPipelinePackageInstallWriter,
  ): PipelinePackageInstallWriter =>
    create({
      storePath: storePath(),
      flushDirectory,
      lock: {
        ensurePrivateLockDirectory,
        withOwnerLockFile: async (path, operation, options) => {
          await beforeLock();
          return withOwnerLockFile(path, operation, options);
        },
      },
    });
  function writerInAnotherProcess(): PipelinePackageInstallWriter {
    let create: typeof createPipelinePackageInstallWriter | undefined;
    jest.isolateModules(() => {
      ({ createPipelinePackageInstallWriter: create } = jest.requireActual<{
        createPipelinePackageInstallWriter: typeof createPipelinePackageInstallWriter;
      }>('@canopy/core-runtime/node/pipeline/store/daemon'));
    });
    return writer(undefined, undefined, create);
  }
  const contextFor = (
    caller: CanopyCallerDescriptor,
    idempotencyKey: string,
    signal = new AbortController().signal,
  ): CanopyHandlerContext => ({
    requestId: 'req-1',
    caller,
    metadata: { idempotencyKey },
    signal,
  });
  const DESKTOP: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pipeline-packages',
    authorityId: 'test-authority',
    interfaceKind: 'desktop',
    grants: [read, write],
  };
  function connectDaemon({
    grants = [read, write],
    flush = directoryFlush.flushDirectory,
    repliesLost = 0,
  }: {
    grants?: string[];
    flush?: typeof directoryFlush.flushDirectory;
    repliesLost?: number;
  } = {}): void {
    const handlers: Record<
      string,
      (params: never, context: CanopyHandlerContext) => Promise<unknown>
    > = {
      ...createCorePipelinePackageDismissalHandlers({ dataRoot }),
      ...createCorePipelinePackageInstallHandlers({ dataRoot }),
      ...createCorePipelinePackageInstallWriteHandlers(writer(flush)),
      ...createCorePipelinePackageReadinessHandlers({
        dataRoot,
        readStoredPipelineText: () => null,
        probeRequirement: () =>
          Promise.resolve({ status: 'unknown', detail: 'unprobed' }),
      }),
      ...createCoreAutomationRunListHandlers({ dataRoot }),
    };
    let lost = 0;
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'test-authority',
        canonicalDataRoot: dataRoot,
      });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue(
        standIn({
          get: (caller: CanopyCallerDescriptor) => {
            const allowed = {
              ...caller,
              grants: caller.grants.filter(
                (grant) =>
                  !grant.startsWith('core.pipeline.package.') ||
                  grants.includes(grant),
              ),
            };
            const call = async (
              name: string,
              params: unknown,
              options?: { metadata?: { idempotencyKey?: string } },
            ): Promise<unknown> => {
              const definition = Object.entries(
                PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
              ).find(([operation]) => operation === name)?.[1];
              const result = await handlers[name](
                standIn<never>(
                  Object.assign(
                    {},
                    definition ? definition.params.parse(params) : params,
                  ),
                ),
                contextFor(
                  allowed,
                  options?.metadata?.idempotencyKey ?? 'read',
                ),
              );
              if (definition && lost < repliesLost) {
                lost += 1;
                throw markUnreachable(
                  new Error('socket closed'),
                  'connection_lost',
                );
              }
              return result;
            };
            return Promise.resolve({
              client: {
                signal: new AbortController().signal,
                query: call,
                instruction: call,
              },
            });
          },
        }),
      );
  }
  beforeEach(() => {
    dataRoot = folder({});
  });

  it('keeps dismissed invocations for the pipeline they were dismissed in', async () => {
    connectDaemon();
    const scope: PipelinePackageDismissalScope = {
      worktree: { projectId: 'p-1', worktreeId: 'w-1', repoId: 'r-1' },
      pipeline: { pipelineId: 'pipe' },
    };
    const list = packageRoute.listPipelinePackageDismissalsInDaemon;
    expect(await list(scope)).toEqual({ status: 'missing', dismissals: [] });
    const dismissals = [
      { provider: 'claude' as const, token: '/review' },
      { provider: 'codex' as const, token: '$skill:lint' },
    ];
    await packageRoute.setPipelinePackageDismissalsInDaemon(scope, dismissals);
    expect(await list(scope)).toMatchObject({ status: 'ok', dismissals });
    expect(await list({ pipelineId: 'pipe' })).toMatchObject({
      dismissals: [],
    });
  });

  it.each<[PipelinePackageDismissalScope, string]>([
    [{ pipelineId: 'shared:srv:abc' }, 'shared:srv:abc'],
    [{ draftHash: 'd'.repeat(64) }, 'd'.repeat(64)],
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
  ])('keeps the stored name of dismissals for %j', (scope, stored_) => {
    expect(PipelinePackageDismissalScopeSchema.parse(scope)).toEqual(scope);
    expect(pipelinePackageDismissalScopeKey(scope)).toBe(stored_);
  });

  it('reviews a project template with device facts from the app, unless the app may not read packages', async () => {
    connectDaemon();
    const packages = [
      {
        environmentRequirements: [
          {
            kind: 'model',
            displayName: 'local',
            id: 'model:local',
            required: true,
            affectedSteps: [],
            setupHint: '',
          },
        ],
      },
    ];
    const review = (body: unknown[]): Promise<unknown> =>
      invoke(IPC_CHANNELS.chatProjectTemplatePackageReadiness, {
        packages: body,
      });
    const observe = jest
      .spyOn(await service(), 'observeTemplatePackageProbes')
      .mockResolvedValue([{ source: 'ollama', ready: true, installed: false }]);
    expect(await review(packages)).toMatchObject({
      status: 'setup_required',
      distributionMode: 'package',
      requirements: [{ id: 'model:local', status: 'missing' }],
    });
    observe.mockClear();
    await expect(review(Array(27).fill(packages[0]))).rejects.toThrow(
      'capability package review',
    );
    connectDaemon({ grants: [] });
    await expect(review(packages)).rejects.toThrow();
    expect(observe).not.toHaveBeenCalled();
  });

  it('records, pins, lists and removes installs', async () => {
    connectDaemon();
    const automation = {
      kind: 'automation' as const,
      localAutomationId: 'auto_1',
    };
    const pipe = { kind: 'pipeline' as const, localPipelineId: 'pipe-1' };
    const stray: object = { stray: true };
    await packageRoute.upsertPackageInstallInDaemon({
      ...plain(pipe),
      ...stray,
    });
    await packageRoute.upsertPackageInstallInDaemon(pinned(automation, 'a'));
    const repin = packageRoute.repinPackageInstallLocalContentInDaemon;
    const next = shaOf('next');
    expect(await repin(automation, shaOf('stale'), next)).toBe(false);
    expect(await repin(automation, shaOf('x'), next)).toBe(true);
    expect(await find(automation)).toMatchObject({ localContentHash: next });
    const listed = { ...plain(pipe), owner: undefined };
    const list = packageRoute.listPipelinePackageInstallsInDaemon;
    expect(await list()).toEqual([{ localPipelineId: 'pipe-1', ...listed }]);
    expect(JSON.stringify(stored())).not.toContain('stray');
    expect(
      await packageRoute.getPipelinePackageReadinessInDaemon('unknown'),
    ).toEqual({ status: 'ready', requirements: [] });
    await packageRoute.removePackageInstallInDaemon(pipe);
    expect(await list()).toEqual([]);
  });

  it('remembers the first share a skill came from, and refuses while the daemon is down', async () => {
    connectDaemon();
    const record = (
      localId: string,
      originExternalId: string,
      contentHash = shaOf(originExternalId),
    ): Promise<unknown> =>
      invoke(SKILLS_CHANNELS.RECORD_SHARE_ORIGIN, {
        localId,
        originExternalId,
        contentHash,
      });
    await record('origin', 'share-1');
    await record('origin', 'share-2');
    expect(await find(skillOwner('origin'))).toMatchObject({
      originExternalId: 'share-1',
      pipelineContentHash: shaOf('share-1'),
      distributionMode: 'definition_only',
    });
    await expect(record('bad', 'share-3', 'not-a-sha256')).rejects.toThrow(
      'Invalid pipeline package install record',
    );
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockRejectedValue(new Error('daemon down'));
    await expect(record('offline', 'share-4')).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(await find(skillOwner('bad'))).toBeNull();
    expect(await find(skillOwner('offline'))).toBeNull();
  });

  it('writes nothing without permission to change packages', async () => {
    connectDaemon({ grants: [read] });
    await expect(
      packageRoute.upsertPackageInstallInDaemon(plain(skillOwner('a'))),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(fs.existsSync(storePath())).toBe(false);
    await expect(
      createCorePipelinePackageDismissalHandlers({ dataRoot })[
        'core.pipeline.package.dismissal.list'
      ](
        { scope: { pipelineId: 'pipe' } },
        contextFor(
          { ...DESKTOP, principalId: 'remote-device:phone' },
          'refused',
        ),
      ),
    ).rejects.toBeInstanceOf(CanopyOperationError);
  });

  it('keeps every row when two processes write at once', async () => {
    const writers = [writer(), writerInAnotherProcess()] as const;
    const ids = Array.from({ length: 12 }, (_, index) => `skill-${index}`);
    await Promise.all(
      ids.map((id, index) =>
        writers[index % 2 ? 1 : 0].upsert(plain(skillOwner(id))),
      ),
    );
    for (const id of ids)
      expect(await find(skillOwner(id))).toEqual(plain(skillOwner(id)));
  });

  it('never lets an undo or a release drop a newer pin written meanwhile', async () => {
    const [main, daemon] = [writer(), writerInAnotherProcess()];
    const owner = { kind: 'pipeline' as const, localPipelineId: 'pipe-1' };
    const other = pinned({ ...owner, localPipelineId: 'pipe-2' }, 'B');
    const old = pinned(owner, 'A');
    const wrote = pinned(owner, 'B');
    const newer = pinned(owner, 'B', '2026-12-17T00:00:02.000Z');
    const undo = (): Promise<unknown> => main.restore(owner, wrote, old);
    const release = (): Promise<unknown> =>
      main.releasePackage(`pp:v1:${'B'.repeat(43)}`, [wrote, other]);
    for (const change of [undo, release])
      for (const run of [
        async (): Promise<void> => {
          await daemon.upsert(newer);
          await change();
        },
        async (): Promise<void> => {
          await change();
          await daemon.upsert(newer);
        },
        async (): Promise<void> => {
          await Promise.all([change(), daemon.upsert(newer)]);
        },
      ]) {
        await daemon.upsert(wrote);
        await daemon.upsert(other);
        await run();
        expect(await find(owner)).toEqual(newer);
        expect(await find(other.owner)).toEqual(
          change === release ? null : other,
        );
      }
    await daemon.upsert(wrote);
    expect(await undo()).toBe(true);
    expect(await find(owner)).toEqual(old);
  });

  it('answers a repeated request from its first outcome, also after a restart', async () => {
    const owner = {
      kind: 'automation' as const,
      localAutomationId: 'scheduled',
    };
    const first = pinned(owner, 'A');
    const newer = pinned(owner, 'B');
    const swap = { owner, expected: null, replacement: first };
    const send = (key: string, params: typeof swap = swap): Promise<unknown> =>
      createCorePipelinePackageInstallWriteHandlers(writer())[
        'core.pipeline.packageInstalls.restore'
      ](params, contextFor(DESKTOP, key));
    expect(await send('one')).toEqual({ restored: true });
    expect(await send('two')).toEqual({ restored: false });
    await writer().upsert(newer);
    expect(await send('one')).toEqual({ restored: true });
    await expect(
      send('one', { ...swap, replacement: newer }),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    expect(await find(owner)).toEqual(newer);
    await writer().remove(owner);
    expect(await send('two')).toEqual({ restored: false });
    expect(await find(owner)).toBeNull();
  });

  it('finishes a retried write whose first caller left, and drops one nobody waits for', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const marks: string[] = [];
    const writeText = jest.fn((path: string, text: string): Promise<void> =>
      fs.promises.writeFile(path, text, 'utf8'),
    );
    const upsert = createCorePipelinePackageInstallWriteHandlers(
      writer(
        undefined,
        (): Promise<void> => gate,
        (host): PipelinePackageInstallWriter =>
          createPipelinePackageInstallWriter({ ...host, writeText }),
      ),
    )['core.pipeline.packageInstalls.upsert'];
    const send = (
      key: string,
      record: CapabilityPackageInstallRecordV1,
      signal?: AbortSignal,
    ): Promise<unknown> =>
      upsert(
        { record },
        {
          ...contextFor(DESKTOP, key, signal),
          markDispatched: (): void => {
            marks.push(signal ? `${key}:first` : key);
          },
        },
      );
    const [kept, dropped, shared] = ['kept', 'dropped', 'shared'].map((id) =>
      plain(skillOwner(id)),
    );
    const leaving = new AbortController();
    const left = caught(send('kept', kept, leaving.signal));
    const abandoned = caught(send('dropped', dropped, leaving.signal));
    leaving.abort(new Error('connection lost'));
    const retried = send('kept', kept);
    try {
      await expect(send('kept', dropped)).rejects.toMatchObject({
        payload: { kind: 'conflict' },
      });
    } finally {
      open();
    }
    expect(await retried).toEqual({});
    expect(await left).toEqual(new Error('connection lost'));
    expect(await abandoned).toEqual(new Error('connection lost'));
    expect(marks).toEqual(['kept']);
    expect(writeText).toHaveBeenCalledTimes(1);
    const joining = new AbortController();
    const joined = Promise.all([
      send('shared', shared, joining.signal),
      send('shared', shared),
    ]);
    joining.abort(new Error('connection lost'));
    expect(await joined).toEqual([{}, {}]);
    expect(marks).toEqual(['kept', 'shared:first', 'shared']);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(await send('kept', kept)).toEqual({});
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(await find(kept.owner)).toEqual(kept);
    expect(await find(shared.owner)).toEqual(shared);
    expect(await find(dropped.owner)).toBeNull();
  });

  it('backs up an old ledger exactly before it upgrades it', async () => {
    connectDaemon();
    const legacyAt = `Thu Dec 17 2026 00:00:00 GMT+0000 (${'x'.repeat(300)})`;
    const legacy = ['pipe-1', 'pipe-2'].map((localPipelineId) =>
      pinned({ kind: 'pipeline', localPipelineId }, 'L', legacyAt),
    );
    const original = plain(skillOwner('original'));
    const source = `${JSON.stringify({ version: 1, records: [original, ...legacy] })}\n`;
    fs.writeFileSync(storePath(), source);
    const added = plain(skillOwner('added'));
    await packageRoute.upsertPackageInstallInDaemon(added);
    expect(stored()).toMatchObject({
      version: 2,
      writer: 'core-daemon',
      receipts: [expect.anything()],
    });
    const backup = `${storePath()}.v1-${shaOf(source)}.bak`;
    expect(fs.readFileSync(backup, 'utf8')).toBe(source);
    expect(await find(original.owner)).toEqual(original);
    const restored = folder({
      'pipeline-package-installs.json': fs.readFileSync(backup, 'utf8'),
    });
    expect(await find(original.owner, restored)).toEqual(original);
    expect(await find(added.owner, restored)).toBeNull();
    const [released, undone] = legacy;
    if (!released || !undone) throw new Error('expected two rows');
    expect(
      await packageRoute.releasePackageInstallsInDaemon(
        `pp:v1:${'L'.repeat(43)}`,
        [released],
      ),
    ).toBe(1);
    expect(
      await packageRoute.restorePackageInstallInDaemon(
        undone.owner,
        undone,
        null,
      ),
    ).toBe(true);
    for (const { owner } of legacy) expect(await find(owner)).toBeNull();
  });

  it('applies a write once when its reply is lost', async () => {
    connectDaemon({ repliesLost: 1 });
    expect(
      await packageRoute.insertPackageInstallIfAbsentInDaemon(
        plain(skillOwner('a')),
      ),
    ).toBe(true);
  });

  it('confirms a pin only once it is safely on disk', async () => {
    const failing = (): Promise<never> =>
      Promise.reject(new Error('Directory flush failed'));
    const pin = pinned(skillOwner('pin'), 'b');
    const upsert = (): Promise<void> =>
      packageRoute.upsertPackageInstallInDaemon(pin);
    connectDaemon({ flush: failing });
    await expect(upsert()).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.packageInstalls.flushFailed',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    connectDaemon({ repliesLost: 4 });
    await upsert();
    expect(await find(pin.owner)).toEqual(pin);
    connectDaemon({ repliesLost: 4 });
    jest.spyOn(directoryFlush, 'flushDirectory').mockImplementation(failing);
    await expect(upsert()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
  });

  it.each<[string, () => void, boolean, boolean]>([
    [
      'is undone when its record cannot be saved',
      (): void => {
        let failures = 4;
        connectDaemon({
          flush: (directory) =>
            failures-- > 0
              ? Promise.reject(new Error('Transient flush failure'))
              : directoryFlush.flushDirectory(directory),
        });
      },
      false,
      false,
    ],
    [
      'keeps its files and record when that undo fails too',
      (): void => {
        connectDaemon({
          flush: () => Promise.reject(new Error('Flush failure')),
        });
        jest
          .spyOn(packageRoute, 'restorePackageInstallInDaemon')
          .mockRejectedValue(new Error('unavailable'));
      },
      true,
      true,
    ],
    [
      'keeps its files when the daemon is lost before the record',
      (): void => {
        connectDaemon();
        for (const name of [
          'upsertPackageInstallInDaemon',
          'restorePackageInstallInDaemon',
        ] as const)
          jest
            .spyOn(packageRoute, name)
            .mockRejectedValue(new Error('unavailable'));
      },
      true,
      false,
    ],
  ])('a skill install %s', async (_case, arm, filesKept, recordKept) => {
    const mainPaths = await import('../../lib/paths');
    const { getSourceDir } = await import('../paths');
    const { installSubjectCapabilityPackage } =
      await import('../skill-package-install');
    jest.spyOn(mainPaths, 'getDataDir').mockReturnValue(dataRoot);
    jest
      .spyOn(mainPaths, 'getPipelinePackagesDir')
      .mockReturnValue(join(dataRoot, 'pipeline-packages', 'v1'));
    const files: Record<string, string> = {
      'SKILL.md': '# Demo Skill\n',
      'reference.md': 'reference\n',
    };
    const entries = Object.entries(files).map(([path, text]) => ({
      path,
      sha256: shaOf(text),
      size: text.length,
      mode: 'read' as const,
    }));
    const manifest: PipelinePackageManifestV1 = {
      version: 1,
      pipelineContentHash: shaOf(files['SKILL.md']),
      resources: [
        {
          id: 'res-skill-1',
          kind: 'standalone_skill',
          displayName: 'demo-skill',
          sourceLabel: 'Custom',
          sourceVisibility: 'local',
          invocationKeys: ['/demo-skill'],
          dependencyResourceIds: [],
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'standalone_skill',
              rootName: 'demo-skill',
              entries,
            },
          ],
        },
      ],
      bindings: [{ target: 'subject', resourceIds: ['res-skill-1'] }],
      environmentRequirements: [],
      totalFiles: 2,
      totalBytes: entries.reduce((sum, { size }) => sum + size, 0),
    };
    const digest = computePipelinePackageDigestSync(manifest);
    const installedDir = join(getSourceDir('custom:app'), 'demo');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(join(installedDir, 'SKILL.md'), files['SKILL.md']);
    arm();
    const owner = {
      kind: 'skill' as const,
      localId: 'custom:app/demo',
    };
    const error = await caught(
      installSubjectCapabilityPackage({
        owner,
        packageRef: { digest, version: 1 },
        download: { digest, manifest },
        fetchBlob: (sha256) =>
          Promise.resolve(
            bytesOf(
              Object.values(files).find((text) => shaOf(text) === sha256) ?? '',
            ),
          ),
        primarySkill: { localName: 'demo', rootName: 'demo-skill' },
      }),
    );
    expect(error).toBeInstanceOf(Error);
    if (filesKept) expect(String(error)).toMatch(/rollback was incomplete/);
    expect(fs.existsSync(join(installedDir, 'reference.md'))).toBe(filesKept);
    expect((await find(owner)) !== null).toBe(recordKept);
  });

  it('pages through the runs of an automation, newest first', async () => {
    connectDaemon();
    const activityId = 'daily';
    const run = (id: string, day: string): string =>
      JSON.stringify({
        id,
        activityId,
        activityName: 'Daily Sync',
        scheduledFor: `2026-12-${day}T08:00:00.000Z`,
        manual: false,
        trigger: 'scheduled',
        status: 'success',
        startedAt: `2026-12-${day}T08:00:01.000Z`,
      });
    fs.mkdirSync(join(dataRoot, 'automation-runs'));
    fs.writeFileSync(
      join(dataRoot, 'automation-runs', `${activityId}.jsonl`),
      `${run('old', '08')}\n${run('new', '09')}\n`,
    );
    const first = await listAutomationRunsInDaemon({ activityId, limit: 1 });
    expect(first).toMatchObject({ totalCount: 2, runs: [{ id: 'new' }] });
    if (first.nextCursor === null) throw new Error('expected another page');
    expect(
      await listAutomationRunsInDaemon({
        activityId,
        limit: 1,
        cursor: first.nextCursor,
      }),
    ).toMatchObject({ runs: [{ id: 'old' }], nextCursor: null });
  });
});

registerSkillStoreHostSuite();
