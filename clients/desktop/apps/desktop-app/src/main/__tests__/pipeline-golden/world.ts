import type * as LinuxSecretService from '../../lib/linux-secret-service';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { setRunStartRecoveryWaitForTests } from '@canopy/core-runtime/node/pipeline/store/install-journal';
import { parseSharedItemSubscriptionBatch } from '@canopy/protocol/shared-item-subscriptions';
import type { WorkerPipelineExecution } from '@canopy/protocol/canopy-core';
import {
  GOLDEN_PROJECT_PIPELINE_YAML,
  GOLDEN_USER_PIPELINE_YAML,
  writeGoldenBundledResources,
} from '@canopy/execution-engine/node/pipelines/__tests__/golden-fixtures';

export const GOLDEN_WORKSPACE_ID = 'golden-ws';
const GOLDEN_WORKTREE_NAME = 'golden-wt';
const GOLDEN_WORKTREE_CREATED_AT = '2026-10-01T00:00:00.000Z';
export const GOLDEN_WORKTREE_ID = deriveWorktreeUuid(
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_NAME,
  GOLDEN_WORKTREE_CREATED_AT,
);
export const GOLDEN_PROJECT_PIPELINE_FILE = 'golden-project.yaml';
const GOLDEN_CLOUD_BASE_URL = 'https://cloud.golden.test';
const GOLDEN_CLOUD_CAPABILITIES = ['pipelines-crud-v1'];

export interface GoldenWorld {
  root: string;
  dataDir: string;
  sourceRepo: string;
  worktreePath: string;
  saveUserPipeline(yaml: string, token: string): Promise<string>;
  dispose(): Promise<void>;
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function routeCloudRequest(path: string): Response {
  if (path === '/.well-known/canopy')
    return json(200, { capabilities: GOLDEN_CLOUD_CAPABILITIES });
  if (path === '/api/v1/desktop-app/pipelines')
    return json(200, { data: [], nextCursor: null });
  return json(404, { error: 'Not found' });
}

function installGoldenCloud(): () => void {
  const original = global.fetch;
  const golden = globalThis as Record<string, unknown>;
  const originalBaseUrl = golden.__CANOPY_CLOUD_BASE_URL__;
  golden.__CANOPY_CLOUD_BASE_URL__ = GOLDEN_CLOUD_BASE_URL;
  global.fetch = (input, init): Promise<Response> => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (url.origin !== GOLDEN_CLOUD_BASE_URL)
      return Promise.reject(new Error(`Unexpected request to ${url.origin}`));
    if (
      method === 'POST' &&
      url.pathname === '/api/v1/shared-item-subscriptions/batch'
    ) {
      const batch =
        typeof init?.body === 'string'
          ? parseSharedItemSubscriptionBatch(JSON.parse(init.body))
          : null;
      if (!batch) return Promise.resolve(json(400, { error: 'Invalid batch' }));
      const response = json(200, {
        upserts: batch.upserts.map(() => ({ ok: true })),
        removals: batch.removals.map(() => ({ ok: true })),
      });
      response.json = async function parseInJestRealm(): Promise<unknown> {
        return JSON.parse(await response.text());
      };
      return Promise.resolve(response);
    }
    return Promise.resolve(routeCloudRequest(url.pathname));
  };
  return () => {
    global.fetch = original;
    golden.__CANOPY_CLOUD_BASE_URL__ = originalBaseUrl;
  };
}

const ENV_KEYS = [
  'CANOPY_DATA_DIR',
  'CANOPY_SECURE_DATA_DIR',
  'CANOPY_BUNDLED_RESOURCES_DIR',
] as const;

export async function keepPipelineStartsInProcess(): Promise<void> {
  const context = await import('../../pipelines/daemon-pipeline-route-context');
  const route = await import('../../pipelines/daemon-pipeline-route');
  jest.spyOn(context, 'resolvePipelineDaemonRoute').mockImplementation(() =>
    Promise.resolve({
      ...route,
      selectDaemonPipeline: () => false,
      cancelPipelineInDaemon: cancelAsPipelineHost,
    }),
  );
}

export async function cancelAsPipelineHost(
  executionId: string,
): Promise<WorkerPipelineExecution> {
  const { cancelPipelineExecution } =
    await import('@canopy/execution-engine/node/pipelines/executor');
  const { createDaemonPipelineRuntime } =
    await import('@canopy/execution-engine/node/pipelines/daemon-host/runtime');
  const { projectPipelineExecution } =
    await import('@canopy/execution-engine/node/pipelines/execution-projection');
  const { createElectronExecutionRuntime } =
    await import('../../pipelines/execution-runtime');
  return projectPipelineExecution(
    await cancelPipelineExecution(
      executionId,
      createDaemonPipelineRuntime({
        executionsDir: createElectronExecutionRuntime().executionsDir,
        bundledActionsDir: '',
        processEnvironment: {},
      }),
    ),
  );
}

export async function createPipelineGoldenWorld(): Promise<GoldenWorld> {
  const recoveryWait = setRunStartRecoveryWaitForTests(5_000);
  try {
    return await buildWorld(recoveryWait);
  } catch (error) {
    setRunStartRecoveryWaitForTests(recoveryWait);
    throw error;
  }
}

async function buildWorld(
  recoveryWait: number | undefined,
): Promise<GoldenWorld> {
  await keepPipelineStartsInProcess();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pipeline-golden-')));
  const dataDir = join(root, 'data');
  const originalEnv = new Map<string, string | undefined>(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  process.env.CANOPY_DATA_DIR = dataDir;
  process.env.CANOPY_SECURE_DATA_DIR = join(root, 'secure');
  process.env.CANOPY_BUNDLED_RESOURCES_DIR = writeGoldenBundledResources(
    join(root, 'resources'),
  );
  const restoreCloud = installGoldenCloud();

  const sourceRepo = join(root, 'repos', 'source');
  mkdirSync(join(sourceRepo, '.canopy', 'pipelines'), { recursive: true });
  git(sourceRepo, ['init', '-q', '-b', 'main']);
  git(sourceRepo, ['config', 'user.email', 'golden@example.com']);
  git(sourceRepo, ['config', 'user.name', 'Golden']);
  writeFileSync(join(sourceRepo, 'README.md'), 'golden\n');
  writeFileSync(
    join(sourceRepo, '.canopy', 'pipelines', GOLDEN_PROJECT_PIPELINE_FILE),
    GOLDEN_PROJECT_PIPELINE_YAML,
  );
  git(sourceRepo, ['add', '.']);
  git(sourceRepo, ['commit', '-q', '-m', 'init']);

  const workspaceDir = join(dataDir, 'workspaces', GOLDEN_WORKSPACE_ID);
  const worktreePath = join(workspaceDir, 'worktrees', GOLDEN_WORKTREE_NAME);
  mkdirSync(join(worktreePath, '..'), { recursive: true });
  git(sourceRepo, ['worktree', 'add', '-q', '-b', 'golden', worktreePath]);
  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      {
        id: GOLDEN_WORKSPACE_ID,
        name: 'Golden',
        type: 'single-repo',
        color: '#38BDF8',
        collapsed: false,
        order: 0,
      },
    ],
  });
  writeJson(join(workspaceDir, 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: sourceRepo,
    repos: [],
  });
  writeJson(join(workspaceDir, 'worktrees.json'), {
    version: 1,
    worktrees: [
      {
        id: GOLDEN_WORKTREE_NAME,
        branchName: 'golden',
        createdAt: GOLDEN_WORKTREE_CREATED_AT,
      },
    ],
  });

  const { seedAsDefinitionsWriter } =
    await import('@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-seed');
  const { parsePipelineText } =
    await import('@canopy/execution-engine/pipelines/parse-pipeline');
  const saveUserPipeline: GoldenWorld['saveUserPipeline'] = (yaml) => {
    const content = parsePipelineText(yaml);
    const saved = seedAsDefinitionsWriter((seeds) =>
      seeds.saveStoredPipeline({
        name: content.name,
        description: content.description ?? '',
        icon: '',
        content,
      }),
    );
    if (!saved.success || !saved.data)
      throw new Error(saved.error ?? 'Could not save a golden pipeline');
    return Promise.resolve(saved.data.id);
  };
  await saveUserPipeline(GOLDEN_USER_PIPELINE_YAML, 'user-pipeline-id');

  const metadata = jest.requireActual<typeof LinuxSecretService>(
    '../../lib/linux-secret-service',
  );
  const metadataProbe = jest
    .spyOn(metadata, 'getLinuxSecretServiceState')
    .mockReturnValue('secure');
  const asyncMetadataProbe = jest
    .spyOn(metadata, 'getLinuxSecretServiceStateAsync')
    .mockResolvedValue('secure');
  jest.doMock('../../lib/linux-secret-service', () => metadata);
  const subscriptions =
    await import('../../canopy-cloud/shared-item-subscriptions');
  const { saveCanopyCloudAccount } =
    await import('../../lib/canopy-cloud-account-store');
  await saveCanopyCloudAccount({
    apiKey: 'csk_golden',
    capabilities: GOLDEN_CLOUD_CAPABILITIES,
    account: {
      id: 'acct-golden',
      email: 'golden@example.com',
      name: 'Golden',
      role: 'DEVELOPER',
    },
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  });

  return {
    root,
    dataDir,
    sourceRepo,
    worktreePath,
    saveUserPipeline,
    dispose: async (): Promise<void> => {
      try {
        const currentSubscriptions =
          await import('../../canopy-cloud/shared-item-subscriptions');
        await subscriptions.flushSharedItemSubscriptions();
        if (currentSubscriptions !== subscriptions)
          await currentSubscriptions.flushSharedItemSubscriptions();
        metadataProbe.mockRestore();
        asyncMetadataProbe.mockRestore();
        jest.dontMock('../../lib/linux-secret-service');
        restoreCloud();
        originalEnv.forEach((value, key) => {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        });
        rmSync(root, { recursive: true, force: true });
      } finally {
        setRunStartRecoveryWaitForTests(recoveryWait);
      }
    },
  };
}
