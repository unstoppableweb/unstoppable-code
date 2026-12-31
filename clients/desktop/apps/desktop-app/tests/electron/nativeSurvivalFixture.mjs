import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyE2eDaemonHosts } from '../../../../scripts/lib/e2e-core-daemon-artifact.mjs';
import { expect } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import {
  closeCanopy,
  killRetainedDaemons,
  launchCanopy,
  removeTestDataDir,
} from './launchCanopy.mjs';
import {
  openWorkflowRunsTab,
  pipelineRunsSection,
  reopenCompletedStep,
} from './pipelineUi.mjs';
import { seedStoredPipeline } from './seeders/seedStoredPipeline.mjs';
import { openNativeObserver } from './nativeSurvivalClient';
import { connectMockCloudAccount } from './seeders/connectMockCloudAccount.mjs';
import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
  clearScenario,
} from './seeders/registerScenario.mjs';

const WORKTREE_BRANCH = 'demo-main';
const PIPELINE_NAME = 'E2E Background Workflow';

export async function launch(userDataDir, options = {}, beforeNavigation) {
  const { electronApp } = await launchCanopy({ userDataDir, ...options });
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await beforeNavigation?.(window);
    await app.openMainPage();
    await app.selectWorktree(WORKTREE_BRANCH);
    await openWorkflowRunsTab(window);
    return { electronApp, window };
  } catch (error) {
    await closeCanopy(electronApp, userDataDir, { keepUserData: true }).catch(
      () => undefined,
    );
    throw error;
  }
}

export function daemonPid(userDataDir) {
  const descriptor = path.join(
    realpathSync(userDataDir),
    'runtime',
    'core.json',
  );
  return existsSync(descriptor)
    ? JSON.parse(readFileSync(descriptor, 'utf8')).pid
    : undefined;
}

function daemonShutdownReceipt(userDataDir, pid) {
  const receipt = path.join(
    realpathSync(userDataDir),
    `e2e-daemon-shutdown-${pid}.json`,
  );
  if (!existsSync(receipt))
    throw new Error(`Daemon ${pid} wrote no shutdown receipt`);
  return JSON.parse(readFileSync(receipt, 'utf8'));
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function cleanup(userDataDir) {
  const pid = daemonPid(userDataDir);
  if (pid !== undefined && isAlive(pid)) {
    process.kill(pid, 'SIGTERM');
    await expect.poll(() => isAlive(pid), { timeout: 30_000 }).toBe(false);
  }
  await removeTestDataDir(userDataDir);
  await removeTestDataDir(`${userDataDir}-secure`);
}

export async function dispatch(window, name = PIPELINE_NAME) {
  const runsSection = await pipelineRunsSection(window);
  const cards = runsSection
    .locator('[data-testid^="pipeline-run-card-"]')
    .filter({ hasText: name });
  const before = new Set(
    await cards.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('data-testid')),
    ),
  );
  await new CanopyAppDriver(window).openPipelineDispatchModal(name);
  const runButton = window.getByTestId('pipeline-trigger-modal-run');
  await expect(runButton).toBeEnabled();
  if ((await runButton.textContent())?.trim() === 'Continue') {
    await runButton.click();
    await expect(runButton).not.toHaveText('Continue');
    await expect(runButton).toBeEnabled();
  }
  await runButton.click();
  let testId;
  await expect
    .poll(
      async () => {
        const ids = await cards.evaluateAll((elements) =>
          elements.map((element) => element.getAttribute('data-testid')),
        );
        testId = ids.find((id) => id && !before.has(id));
        return testId !== undefined;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  return {
    executionId: testId.slice('pipeline-run-card-'.length),
    runCard: runsSection.getByTestId(testId),
  };
}

const LEASE_FREE_INTERVAL_MS = 95_000;

async function mockControlPlaneQuery(endpoint) {
  const url = `${DEFAULT_MOCK_BASE_URL}/__mock/${endpoint}`;
  const signal = AbortSignal.timeout(10_000);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { connection: 'close' },
        signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      const code = error?.cause?.code ?? error?.code;
      if (
        attempt === 0 &&
        !signal.aborted &&
        (code === 'ECONNRESET' || code === 'EPIPE')
      )
        continue;
      throw new Error(
        `Mock control-plane GET ${url} failed${code ? ` (${code})` : ''}: ${String(error)}`,
        { cause: error },
      );
    }
  }
}

export async function mockState(endpoint, key) {
  return mockControlPlaneQuery(`${endpoint}?key=${encodeURIComponent(key)}`);
}

async function inferenceJournal(method, name) {
  const response = await fetch(
    `${DEFAULT_MOCK_BASE_URL}/__mock/inference-journal${method === 'POST' ? '' : `?name=${encodeURIComponent(name)}`}`,
    {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'POST'
        ? { body: JSON.stringify({ name, ownerPid: process.pid }) }
        : {}),
    },
  );
  if (!response.ok)
    throw new Error(
      `Mock inference journal ${method} failed: ${response.status} ${await response.text()}`,
    );
}

async function inferenceJournalRequests(name) {
  return (
    await mockControlPlaneQuery(
      `inference-journal?name=${encodeURIComponent(name)}`,
    )
  ).requests;
}

async function releaseMockBarrier(key, name) {
  const response = await fetch(`${DEFAULT_MOCK_BASE_URL}/__mock/barrier`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, name }),
  });
  expect(response.ok).toBe(true);
}

export async function waitingAt(key, name, execution) {
  let terminal;
  await expect
    .poll(
      async () => {
        const state = await execution?.();
        if (
          state &&
          ['success', 'failure', 'cancelled', 'paused'].includes(
            state.execution.status,
          )
        ) {
          terminal = state;
          return true;
        }
        return (await mockState('barrier', key)).barriers.some(
          (barrier) => barrier.name === name && barrier.waiting === 1,
        );
      },
      {
        timeout: 60_000,
        message: `native transport did not reach ${name}`,
      },
    )
    .toBe(true);
  expect(
    terminal,
    `Execution stopped before ${name}: ${JSON.stringify(terminal)}`,
  ).toBeUndefined();
}

async function nativeFailureExecution(observer, userDataDir, executionId) {
  let diagnosticObserver;
  try {
    const current =
      observer ?? (diagnosticObserver = await openNativeObserver(userDataDir));
    return await current.client.query('worker.pipeline.execution.get', {
      executionId,
      detail: true,
    });
  } catch (error) {
    return { unavailable: String(error) };
  } finally {
    await diagnosticObserver?.close().catch(() => {});
  }
}

const MANAGED_ORG_ID = 'c6997000-0000-4000-8000-000000000001';
const MANAGED_ADVERSE_CASES = [
  'unknown-policy',
  'organization-loss',
  'exhausted',
  'revoked',
  'disconnected',
];

export const GATEWAY_MODES = [
  'org-gateway',
  'account-gateway',
  'device-gateway',
];
export const GATEWAY_FAULTS = {
  'org-gateway': ['key-rotated', 'key-rejected', 'endpoint-changed'],
  'account-gateway': ['signed-out'],
  'device-gateway': ['account-device-separation'],
};
const SAME_STEP_FAULTS = new Set(['key-rotated', 'endpoint-changed']);
const SURVIVAL_GATEWAY_URL = 'https://survival-gateway.example.test';
const MOVED_GATEWAY_URL = 'https://survival-gateway-moved.example.test';
const ORG_GATEWAY_ID = 'c6997000-0000-4000-8000-000000000004';
const PERSONAL_ORG_ID = 'c6997000-0000-4000-8000-000000000005';
const PERSONAL_GATEWAY_ID = 'c6997000-0000-4000-8000-000000000006';
const GATEWAY_MODELS = [
  {
    id: 'survival-gateway-claude',
    gatewayId: 'anthropic/claude-sonnet-5.6',
    label: 'Survival gateway Claude',
    harness: 'claude',
    contextWindow: 200_000,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'standard',
  },
  {
    id: 'survival-gateway-codex',
    gatewayId: 'openai/gpt-6.1-terra',
    label: 'Survival gateway Codex',
    harness: 'codex',
    contextWindow: 200_000,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'standard',
  },
];
function gatewayModel(provider) {
  return GATEWAY_MODELS.find((entry) => entry.harness === provider);
}

const packageModels = JSON.parse(
  readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'),
);
function managedCloud(model, overrides = {}) {
  const governedId =
    [
      ...packageModels['claude-code'].models,
      ...packageModels.codex.models,
    ].find((entry) => entry.id === model)?.gatewayId ?? model;
  return {
    managedSurvival: true,
    account: { id: 'managed-survival-account', name: 'Managed survival' },
    extraCapabilities: ['enforce_model_policy'],
    organizations: [
      {
        id: MANAGED_ORG_ID,
        name: 'Survival organization',
        role: 'MEMBER',
        createdAt: '2026-11-16T12:00:00.000Z',
        updatedAt: '2026-11-16T12:00:00.000Z',
      },
    ],
    enforcedSettings: [
      {
        organizationId: MANAGED_ORG_ID,
        organizationName: 'Survival organization',
        policies: [
          {
            kind: 'model-policy',
            blockedModelIds: [],
            reviewedModelIds: [governedId],
          },
        ],
      },
    ],
    orgBillingStates: [
      {
        organizationId: MANAGED_ORG_ID,
        organizationName: 'Survival organization',
        teamsEntitled: true,
      },
    ],
    orgSpendableById: { [MANAGED_ORG_ID]: 'empty' },
    ...overrides,
  };
}

function gatewayCloud(
  mode,
  model,
  { baseUrl = SURVIVAL_GATEWAY_URL, ...overrides } = {},
) {
  const route = (organizationId, gatewayId, enforced) => ({
    kind: 'model-gateway',
    ...(mode === 'account-gateway' && { organizationId }),
    gatewayId,
    baseUrl,
    models: GATEWAY_MODELS,
    enforced,
    promptCachePassthrough: true,
  });
  if (mode === 'org-gateway') {
    const slug = GATEWAY_MODELS.find((entry) => entry.id === model).gatewayId;
    return managedCloud(model, {
      enforcedSettings: [
        {
          organizationId: MANAGED_ORG_ID,
          organizationName: 'Survival organization',
          policies: [
            {
              kind: 'model-policy',
              blockedModelIds: [],
              reviewedModelIds: [model, `${model}@${MANAGED_ORG_ID}`, slug],
            },
            route(MANAGED_ORG_ID, ORG_GATEWAY_ID, true),
          ],
        },
      ],
      ...overrides,
    });
  }
  const personal = route(PERSONAL_ORG_ID, PERSONAL_GATEWAY_ID, false);
  return managedCloud(model, {
    extraCapabilities: [],
    organizations: [],
    enforcedSettings: [],
    orgBillingStates: [],
    orgSpendableById: {},
    personalOrganizationId: PERSONAL_ORG_ID,
    ...(mode === 'account-gateway' && {
      personalModelGateway: personal,
      personalModelGateways: [personal],
      personalModelGatewayConfig: {
        organizationId: PERSONAL_ORG_ID,
        enabled: true,
        baseUrl,
      },
    }),
    ...overrides,
  });
}

async function saveGatewayKey(window, mode, apiKey, publicIsolated) {
  if (mode === 'device-gateway') {
    const saved = publicIsolated(
      await window.evaluate(
        async ({ baseUrl, models, apiKey: key }) => {
          const { organizationId } = await window.api.localModelGateway.read();
          const update = await window.api.localModelGateway.update({
            expectedOrganizationId: organizationId,
            expectedRevision: 'absent',
            baseUrl,
            enabled: true,
            models,
          });
          const connect = await window.api.localModelGateway.connect({
            expectedOrganizationId: organizationId,
            baseUrl,
            apiKey: key,
          });
          return { organizationId, update, connect };
        },
        { baseUrl: SURVIVAL_GATEWAY_URL, models: GATEWAY_MODELS, apiKey },
      ),
    );
    expect(saved.update.ok, JSON.stringify(saved)).toBe(true);
    expect(saved.connect.value?.status, JSON.stringify(saved)).toBe(
      'connected',
    );
    return saved.organizationId;
  }
  const [organizationId, gatewayId] =
    mode === 'org-gateway'
      ? [MANAGED_ORG_ID, ORG_GATEWAY_ID]
      : [PERSONAL_ORG_ID, PERSONAL_GATEWAY_ID];
  let last;
  await expect
    .poll(
      async () => {
        last = publicIsolated(
          await window.evaluate(
            (input) => window.api.saveModelGatewayCredential(input),
            {
              organizationId,
              baseUrl: SURVIVAL_GATEWAY_URL,
              apiKey,
              gatewayId,
            },
          ),
        );
        return last.valid === true;
      },
      {
        timeout: 30_000,
        intervals: [1000],
        message: `gateway key save: ${JSON.stringify(last)}`,
      },
    )
    .toBe(true);
  return organizationId;
}

function gatewayMarker(userDataDir) {
  const file = path.join(userDataDir, 'model-gateway-marker.json');
  if (!existsSync(file)) return null;
  const { updatedAt: _stamp, ...marker } = JSON.parse(
    readFileSync(file, 'utf8'),
  );
  return marker;
}

const DESKTOP_SIGN_IN_PROBES = 2;

async function signInDesktop(window, cloudKey, publicIsolated, beforeAttempt) {
  for (let attempt = 1; ; attempt++) {
    await beforeAttempt?.();
    let result;
    try {
      result = await window.evaluate(
        async (apiKey) => window.api.saveCanopyCloudApiKey({ apiKey }),
        cloudKey,
      );
    } catch (error) {
      throw new Error(`Desktop sign-in failed: ${String(error)}`, {
        cause: error,
      });
    }
    publicIsolated(result);
    if (
      attempt < 3 &&
      result.status?.authenticated !== true &&
      /changed while the API key was being validated/.test(
        result.status?.error ?? '',
      )
    )
      continue;
    expect(result.status, result.status?.error).toMatchObject({
      authenticated: true,
    });
    expect(result.account).toMatchObject({
      hasApiKey: true,
      account: { id: 'managed-survival-account' },
    });
    await window.evaluate(() => {
      window.dispatchEvent(new Event('canopy:cloud-account-changed'));
    });
    const loaded = publicIsolated(
      await window.evaluate(() => window.api.loadCanopyCloudAccount()),
    );
    expect(loaded).toMatchObject({
      hasApiKey: true,
      account: { id: 'managed-survival-account' },
    });
    return result;
  }
}

async function signInThenAwaitDaemonProbe(window, cloudKey, publicIsolated) {
  const probes = async () =>
    (await mockControlPlaneQuery(`activity/${encodeURIComponent(cloudKey)}`))
      .activity?.accountProbe ?? 0;
  let before = 0;
  const connected = await signInDesktop(
    window,
    cloudKey,
    publicIsolated,
    async () => {
      before = await probes();
    },
  );
  const afterSignIn = await probes();
  let total = afterSignIn;
  await expect
    .poll(async () => (total = await probes()), {
      timeout: 30_000,
      message: `one account probe beyond the desktop's ${DESKTOP_SIGN_IN_PROBES} (custody settle wait)`,
    })
    .toBeGreaterThan(before + DESKTOP_SIGN_IN_PROBES);
  return { connected, probes: { before, afterSignIn, total } };
}

async function signInManagedDesktop(window, cloudKey, publicIsolated) {
  await signInDesktop(window, cloudKey, publicIsolated);
  await expect
    .poll(
      async () =>
        publicIsolated(
          await window.evaluate(() => window.api.workspaceContext.get()),
        ).organizations.map((organization) => organization.id),
      { timeout: 30_000 },
    )
    .toContain(MANAGED_ORG_ID);
  publicIsolated(
    await window.evaluate(
      (organizationId) =>
        window.api.workspaceContext.set({
          context: { kind: 'organization', organizationId },
        }),
      MANAGED_ORG_ID,
    ),
  );
}

function isOrgOwned(mode) {
  return ['governed-native', 'ai-credits', 'org-gateway'].includes(mode);
}

export function nativeFixture(
  provider,
  withResources = false,
  mode = 'native',
  adverseConditions = MANAGED_ADVERSE_CASES,
) {
  const userDataDir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'c6996-native-')),
  );
  const seeded = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  const home = path.join(userDataDir, 'native-home');
  mkdirSync(home, { recursive: true });
  const model = GATEWAY_MODES.includes(mode)
    ? gatewayModel(provider).id
    : provider === 'claude'
      ? 'sonnet'
      : mode === 'native'
        ? 'gpt-6-sol'
        : 'gpt-6.1-terra';
  const key = `Canopy-C6996${provider}${path.basename(userDataDir).replaceAll('-', '')}`;
  const name = `${mode === 'native' ? 'Native' : mode} ${provider} survival`;
  if (isOrgOwned(mode)) {
    const workspaceFile = path.join(
      userDataDir,
      'workspaces',
      'demo-ts-pnpm-vite',
      'workspace.json',
    );
    const workspace = JSON.parse(readFileSync(workspaceFile, 'utf8'));
    writeFileSync(
      workspaceFile,
      JSON.stringify({
        ...workspace,
        owner: {
          type: 'organization',
          organizationId: MANAGED_ORG_ID,
          projectId: 'c6997000-0000-4000-8000-000000000002',
          instanceId: 'c6997000-0000-4000-8000-000000000003',
          bindingGeneration: 0,
        },
      }),
    );
    writeFileSync(
      path.join(userDataDir, 'pipeline-local-metadata.json'),
      JSON.stringify({
        version: 1,
        entries: Object.fromEntries(
          ['finish', 'cancel', ...adverseConditions].map((id) => [
            `stored:user:native-${id}`,
            { owner: `org:${MANAGED_ORG_ID}` },
          ]),
        ),
      }),
    );
    writeFileSync(
      path.join(userDataDir, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: {
          aiCreditsRoutingMode: mode === 'ai-credits' ? 'on' : 'off',
        },
      }),
    );
  }
  if (withResources) {
    const source = path.join(
      seeded.workspaces[0].worktreePath,
      'local-resources',
    );
    const installLocation = path.join(source, 'notes');
    const stamp = '2026-11-16T12:00:00.000Z';
    mkdirSync(path.join(installLocation, `.${provider}-plugin`), {
      recursive: true,
    });
    mkdirSync(path.join(installLocation, 'skills', 'notes'), {
      recursive: true,
    });
    writeFileSync(
      path.join(installLocation, `.${provider}-plugin`, 'plugin.json'),
      JSON.stringify({ name: 'notes', version: '1.0.0' }),
    );
    writeFileSync(
      path.join(installLocation, 'skills', 'notes', 'SKILL.md'),
      '---\nname: notes\ndescription: Preserve the native survival notes resource.\n---\n# Notes\nKeep accurate notes.',
    );
    const status = (harness) => ({
      provider: harness,
      state: harness === provider ? 'valid' : 'invalid',
      accepted: harness === provider,
      pluginCount: harness === provider ? 1 : 0,
      lastCheckedAt: stamp,
    });
    writeFileSync(
      path.join(userDataDir, 'plugins-cache.json'),
      JSON.stringify({
        version: 2,
        lastRefreshed: stamp,
        marketplaces: [
          {
            id: 'local-notes',
            name: 'Local notes',
            sourceType: 'directory',
            sourceUrl: source,
            installLocation: source,
            pluginCount: 1,
            providerStatus: {
              claude: status('claude'),
              codex: status('codex'),
            },
            validProviders: [provider],
            plugins: [
              {
                name: 'notes',
                marketplaceId: 'local-notes',
                sourcePath: './notes',
                providerSupport: {
                  claude: provider === 'claude' ? 'native' : 'none',
                  codex: provider === 'codex' ? 'native' : 'none',
                },
                facets: {
                  [provider]: {
                    provider,
                    mode: 'native',
                    name: 'notes',
                    sourcePath: './notes',
                    installLocation,
                  },
                },
              },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(userDataDir, 'agent-models.json'),
      JSON.stringify({
        version: 1,
        agents: [
          {
            id: 'agent_model_notes',
            name: 'Notes Agent',
            baseModel: model,
            instructions: 'Keep accurate notes while continuing the workflow.',
            pluginSelections: {
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [
                { marketplaceId: 'local-notes', pluginName: 'notes' },
              ],
              mcpServerRefs: [],
            },
            createdAt: stamp,
            updatedAt: stamp,
          },
        ],
      }),
    );
  }
  for (const [id, tags] of [
    ['finish', ['before', 'after']],
    ['cancel', ['cancel']],
    ...(mode === 'native'
      ? []
      : adverseConditions.map((id) => [id, [`before-${id}`, `after-${id}`]])),
  ]) {
    seedStoredPipeline({
      userDataDir,
      id: `native-${id}`,
      name: `${name} ${id}`,
      yaml: [
        `name: ${name} ${id}`,
        'on: dispatch',
        ...(withResources
          ? [
              'model_aliases:',
              '  - id: worker',
              '    name: Notes Agent',
              '    defaults:',
              '      agent_id: agent_model_notes',
            ]
          : []),
        'jobs:',
        '  work:',
        '    name: Work',
        '    steps:',
        ...tags.flatMap((tag) => [
          `      - id: ${tag.replaceAll('-', '_')}`,
          '        uses: builtin/agent-prompt',
          '        with:',
          `          model: ${withResources ? 'worker' : model}`,
          ...(withResources
            ? [
                `          permission_preset: ${provider === 'claude' ? 'dangerous_all' : 'read_only'}`,
              ]
            : []),
          `          prompt: "[${key}] [Canopy-Mock-Request:${tag}] Continue the workflow."`,
        ]),
        '',
      ].join('\n'),
    });
  }
  return { userDataDir, home, key, name, model };
}

export function nativeLaunchEnvironment(home, key) {
  const environment = Object.fromEntries(
    Object.keys(process.env)
      .filter((name) =>
        /^(?:CLAUDE_|CLAUDECODE$|ANTHROPIC_|CODEX_|OPENAI_|AZURE_OPENAI_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$)/i.test(
          name,
        ),
      )
      .map((name) => [name, '']),
  );
  return {
    ...environment,
    HOME: home,
    CANOPY_MOCK_API_KEY: key,
    CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
      'canopy-ledger-enabled': true,
    }),
  };
}

function assertManagedChildIsolation(
  pid,
  provider,
  keys,
  { requireProvider = true } = {},
) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const descendants = new Set([pid]);
  let size;
  do {
    size = descendants.size;
    for (const [child, parent] of rows)
      if (descendants.has(parent)) descendants.add(child);
  } while (size !== descendants.size);
  descendants.delete(pid);
  if (requireProvider)
    expect(descendants.size, 'live owned children').toBeGreaterThan(0);
  let providerSeen = false;
  for (const child of descendants) {
    if (!isAlive(child)) continue;
    let command;
    try {
      command = execFileSync(
        'ps',
        ['eww', '-p', String(child), '-o', 'command='],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      if (!isAlive(child)) continue;
      throw error;
    }
    providerSeen ||= new RegExp(`(?:^|/)${provider}(?:\\s|$)`).test(command);
    for (const key of keys)
      expect(
        command.includes(key),
        'upstream key in a child argv/environment',
      ).toBe(false);
  }
  if (requireProvider)
    expect(providerSeen, 'the real provider child was inspected').toBe(true);
  return descendants.size;
}

function assertManagedFileIsolation(userDataDir, keys, sinks, executionId) {
  let files = 0;
  let auditFiles = 0;
  let attributedAuditRecords = 0;
  function scan(directory, audit = false) {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' && !audit) return;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) scan(file, audit);
      else if (entry.isFile()) {
        let body;
        try {
          body = readFileSync(file);
        } catch (error) {
          if (error.code === 'ENOENT' && !audit) continue;
          throw error;
        }
        files++;
        if (audit) {
          auditFiles++;
          for (const line of body
            .toString('utf8')
            .split('\n')
            .filter(Boolean)) {
            const record = JSON.parse(line);
            if (record.pipelineExecutionId === executionId)
              attributedAuditRecords++;
          }
        }
        for (const key of keys)
          expect(
            body.includes(Buffer.from(key)),
            `upstream key in ${path.relative(userDataDir, file)}`,
          ).toBe(false);
      }
    }
  }
  for (const folder of [
    'logs',
    'pipeline-executions',
    'native-home',
    'provider-state',
    'runtime',
  ])
    scan(path.join(userDataDir, folder));
  for (const [sink, directory] of Object.entries(sinks))
    scan(directory, sink === 'audit');
  expect(auditFiles, 'persisted audit files inspected').toBeGreaterThan(0);
  expect(
    attributedAuditRecords,
    'persisted audit for the fixture execution',
  ).toBeGreaterThan(0);
  expect(
    files,
    'logs, visible run metadata and provider files inspected',
  ).toBeGreaterThan(0);
  return files;
}

function isSessionTitleRequest(request) {
  const system = request.body?.system;
  const text =
    typeof system === 'string'
      ? system
      : Array.isArray(system)
        ? system.map((block) => block.text ?? '').join('\n')
        : '';
  return /You are naming a coding session/i.test(text);
}

export async function runNativeSurvivalBatch(
  { mode, provider, adverseConditions, qualifyLease },
  testInfo,
) {
  expect(adverseConditions.length).toBeLessThanOrEqual(1);
  const gateway = GATEWAY_MODES.includes(mode);
  const withResources = !gateway;
  const { userDataDir, home, key, name, model } = nativeFixture(
    provider,
    withResources,
    mode,
    adverseConditions,
  );
  const managed = mode === 'governed-native' || mode === 'ai-credits';
  const credits = mode === 'ai-credits';
  const custodied = managed || gateway;
  const orgOwned = isOrgOwned(mode);
  const signedIn = custodied && mode !== 'device-gateway';
  const gatewaySlug = gateway ? gatewayModel(provider).gatewayId : undefined;
  const cloudLabels = ['initial', 'replacement', 'fault'];
  const cloudKeys = custodied
    ? cloudLabels.map((label) => `csk_${path.basename(userDataDir)}_${label}`)
    : [];
  const gatewayLabels = ['gateway-initial', 'gateway-rotated'];
  const gatewayKeys = gateway
    ? gatewayLabels.map(
        (label) => `sk-gw-${path.basename(userDataDir)}-${label}`,
      )
    : [];
  const secrets = [...cloudKeys, ...gatewayKeys];
  const accountCloud = (overrides) =>
    gateway
      ? gatewayCloud(mode, model, overrides)
      : managedCloud(model, overrides);
  const publicIsolated = (value) => {
    for (const secret of secrets)
      expect(
        JSON.stringify(value).includes(secret),
        'upstream key in a public result/event',
      ).toBe(false);
    return value;
  };
  const tool =
    provider === 'claude'
      ? 'mcp__canopy__SearchFeedEntries'
      : 'canopy_search_feed_entries';
  const ledgerCall = (id) =>
    provider === 'claude'
      ? { name: 'mcp__canopy__SearchFeedEntries', input: {}, id }
      : {
          type: 'custom',
          namespace: 'functions',
          name: 'exec',
          input: 'text(await tools.canopy_search_feed_entries({}));',
          id,
        };
  let electronApp;
  let observer;
  let stream;
  let failure;
  const evidence = {
    provider,
    composition: mode,
    qualifyLease,
    adverseConditions,
    transport: 'e2e mock',
    ownerDependency: 'unassessed',
    cleanup: 'pending',
  };
  try {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const manifest = JSON.parse(
      readFileSync(
        path.join(root, '.cache/e2e-core-daemon/manifest.json'),
        'utf8',
      ),
    );
    verifyE2eDaemonHosts({
      root,
      sourceSha: manifest.sourceSha,
      platform: process.platform,
      arch: process.arch,
    });
    evidence.artifact = manifest;
    if (custodied) {
      expect(
        testInfo.config.workers,
        'inference-journal specs run on one worker (the survival lane)',
      ).toBe(1);
      for (const [index, cloudKey] of cloudKeys.entries())
        await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKey, {
          cloud: accountCloud({ credentialLabel: cloudLabels[index] }),
        });
      for (const [index, gatewayKey] of gatewayKeys.entries())
        await registerScenario(DEFAULT_MOCK_BASE_URL, gatewayKey, {
          gatewayCredential: { label: gatewayLabels[index] },
        });
      await inferenceJournal('POST', key);
    }
    await registerScenario(DEFAULT_MOCK_BASE_URL, key, {
      authUsage: { scenario: 'authed-low-usage' },
      llm: {
        steps: [{ text: 'UNEXPECTED-REQUEST-TAG', stopReason: 'end_turn' }],
        captureRequestBodies: true,
        captureBrokerAuthentication: custodied,
        ...(withResources && {
          [provider === 'claude' ? 'requiredSystemText' : 'requiredUserText']: [
            'You are now a user defined agent with these additional instructions: Keep accurate notes while continuing the workflow.',
          ],
        }),
        openAiStepCursor: 'completed-scenario-tool-calls',
        stepsByRequestTag: {
          before: {
            stepId: 'ledger-turns',
            attempts: [
              {
                toolCalls: [ledgerCall('ledger-before-quit')],
              },
              {
                waitFor: 'quit',
                barrierTimeoutMs: 300_000,
                toolCalls: [ledgerCall('ledger-after-quit')],
              },
              { text: 'BEFORE-FINISHED' },
            ],
          },
          after: signedIn
            ? {
                stepId: 'ledger-next-step-turns',
                attempts: [
                  { toolCalls: [ledgerCall('ledger-next-step')] },
                  {
                    waitFor: 'finish',
                    barrierTimeoutMs: 300_000,
                    text: 'AFTER-FINISHED',
                  },
                ],
              }
            : {
                waitFor: 'finish',
                barrierTimeoutMs: 300_000,
                text: 'AFTER-FINISHED',
              },
          cancel: {
            waitFor: 'cancel',
            barrierTimeoutMs: 300_000,
            text: 'MUST-NOT-FINISH',
          },
          ...(custodied
            ? Object.fromEntries(
                adverseConditions.flatMap((condition) => [
                  [
                    `before-${condition}`,
                    SAME_STEP_FAULTS.has(condition)
                      ? {
                          stepId: `${condition}-turns`,
                          attempts: [
                            {
                              waitFor: condition,
                              barrierTimeoutMs: 600_000,
                              toolCalls: [ledgerCall(`ledger-${condition}`)],
                            },
                            { text: 'FIRST-STEP-FINISHED' },
                          ],
                        }
                      : {
                          waitFor: condition,
                          barrierTimeoutMs: 600_000,
                          text: 'FIRST-STEP-FINISHED',
                        },
                  ],
                  [`after-${condition}`, { text: 'ADVERSE-STEP-EXECUTED' }],
                ]),
              )
            : {}),
        },
        requestTextObservers: [
          ...['before', 'after'].map((requestTag) => ({
            key: `ledger-declarations-${requestTag}`,
            requestTag,
            scope: 'tools',
            text: tool,
          })),
          ...(withResources ? ['before', 'after'] : []).flatMap(
            (requestTag) => [
              {
                key: `agent-instructions-${requestTag}`,
                requestTag,
                text: 'Keep accurate notes while continuing the workflow.',
              },
              {
                key: `agent-resource-${requestTag}`,
                requestTag,
                text: 'Preserve the native survival notes resource.',
              },
            ],
          ),
          {
            key: 'ledger-open',
            lastMessageContaining: 'ledger-before-quit',
            text: 'entries',
          },
          {
            key: 'ledger-lost',
            lastMessageContaining: 'ledger-after-quit',
            text: 'ledger_runtime_unavailable',
          },
          {
            key: 'ledger-reopened',
            lastMessageContaining: 'ledger-next-step',
            text: 'entries',
          },
        ],
      },
    });
    const options = {
      retainDaemon: true,
      env: {
        ...nativeLaunchEnvironment(home, key),
        ...(custodied && {
          CANOPY_E2E_DAEMON_CLOUD_ACCOUNT: '1',
          CANOPY_E2E_CLOUD_BASE_URL: DEFAULT_MOCK_BASE_URL,
        }),
        ...((credits || gateway) && { CANOPY_E2E_CODEX_REAL_ROUTING: '1' }),
      },
    };
    const first = await launch(
      userDataDir,
      options,
      custodied
        ? async (window) => {
            if (signedIn) {
              await connectMockCloudAccount(window, cloudKeys[0], {
                expectedAccount: {
                  account: { id: 'managed-survival-account' },
                },
              });
              evidence.desktopAccountConnected = true;
            }
            if (gateway) {
              evidence.gatewayOrganizationId = await saveGatewayKey(
                window,
                mode,
                gatewayKeys[0],
                publicIsolated,
              );
              evidence.gatewayKeySaved = 'gateway-initial';
            }
            if (!orgOwned) return;
            await expect
              .poll(
                async () => {
                  const state = await window.evaluate(() =>
                    window.api.workspaceContext.get(),
                  );
                  return state.organizations.map(
                    (organization) => organization.id,
                  );
                },
                { timeout: 30_000 },
              )
              .toContain(MANAGED_ORG_ID);
            const context = await window.evaluate(
              (organizationId) =>
                window.api.workspaceContext.set({
                  context: { kind: 'organization', organizationId },
                }),
              MANAGED_ORG_ID,
            );
            expect(context.context).toEqual({
              kind: 'organization',
              organizationId: MANAGED_ORG_ID,
            });
          }
        : undefined,
    );
    electronApp = first.electronApp;
    const electronPid = await electronApp.evaluate(() => process.pid);
    evidence.electronPid = electronPid;
    if (custodied) {
      const receiptPath = path.join(
        userDataDir,
        'runtime/e2e-cloud-composition.json',
      );
      await expect
        .poll(
          () => {
            try {
              evidence.daemonComposition = JSON.parse(
                readFileSync(receiptPath, 'utf8'),
              );
              return evidence.daemonComposition;
            } catch {
              return null;
            }
          },
          {
            timeout: 15_000,
            message:
              'E2E daemon composition receipt must confirm the selector and resolved Cloud endpoint before dispatch',
          },
        )
        .toEqual({
          selectorReceived: true,
          activationSelected: true,
          cloudEndpointConfigured: true,
        });
    }
    const finish = await dispatch(first.window, `${name} finish`);
    observer = await openNativeObserver(userDataDir);
    Object.assign(evidence, observer.identity, {
      finishExecutionId: finish.executionId,
    });
    const admitted = publicIsolated(
      await observer.client.query('worker.pipeline.execution.get', {
        executionId: finish.executionId,
        detail: true,
      }),
    );
    evidence.ownerDependency = admitted.execution.survival?.blockers;
    evidence.workOwner = admitted.execution.owner;
    expect(admitted.execution.owner).toBe(
      orgOwned ? `org:${MANAGED_ORG_ID}` : 'personal',
    );
    expect(
      admitted.execution.survival?.disposition,
      JSON.stringify(admitted),
    ).toBe('continues');
    const finishState = () =>
      observer.client.query('worker.pipeline.execution.get', {
        executionId: finish.executionId,
        detail: true,
      });
    await waitingAt(key, 'quit', finishState);
    const activity = await mockControlPlaneQuery(
      `activity/${encodeURIComponent(key)}`,
    );
    evidence.preQuitActivity = activity;
    expect(activity.activity?.['llmObserved:ledger-open']).toBeGreaterThan(0);
    expect(
      activity.activity?.['llmObserved:ledger-declarations-before'],
    ).toBeGreaterThan(0);
    for (const fact of withResources
      ? ['agent-instructions', 'agent-resource']
      : [])
      expect(
        activity.activity?.[`llmObserved:${fact}-before`],
        fact,
      ).toBeGreaterThan(0);
    if (credits) {
      const beforeRequests = (await mockState('requests', key)).requests.filter(
        (request) =>
          request.tag === 'before' && !isSessionTitleRequest(request),
      );
      expect(
        beforeRequests.length,
        'pre-quit inference used the broker',
      ).toBeGreaterThan(0);
      for (const request of beforeRequests) {
        expect(request.brokerAuthenticated).toBe(true);
        expect(request.fixtureCredentialLabel).toBe('initial');
      }
      evidence.preQuitBrokerCredential = 'initial';
      evidence.preQuitInferenceRequests = beforeRequests.length;
    }
    if (gateway) {
      const beforeRequests = (await mockState('requests', key)).requests.filter(
        (request) =>
          request.tag === 'before' && !isSessionTitleRequest(request),
      );
      expect(
        beforeRequests.length,
        'pre-quit inference reached the gateway',
      ).toBeGreaterThan(0);
      for (const request of beforeRequests) {
        expect(request.brokerAuthenticated).toBe(false);
        expect(request.fixtureCredentialLabel).toBe('gateway-initial');
        expect(request.model).toBe(gatewaySlug);
      }
      evidence.preQuitGatewayCredential = 'gateway-initial';
      evidence.preQuitInferenceRequests = beforeRequests.length;
    }
    const cancel = await dispatch(first.window, `${name} cancel`);
    await waitingAt(key, 'cancel', () =>
      observer.client.query('worker.pipeline.execution.get', {
        executionId: cancel.executionId,
        detail: true,
      }),
    );
    const adverseRuns = new Map();
    evidence.workflowAdvisors = await first.window.evaluate(
      async (executionIds) =>
        Promise.all(
          executionIds.map(async (executionId) => {
            const result =
              await window.pipelines.getAdvisorSnapshot(executionId);
            const snapshot = result.success ? result.data : null;
            return {
              executionId,
              readSucceeded: result.success,
              status: snapshot?.status,
              model: snapshot?.model,
              lastError: snapshot?.lastError?.message,
            };
          }),
        ),
      [finish.executionId, cancel.executionId],
    );
    if (custodied) {
      for (const condition of adverseConditions) {
        const run = await dispatch(first.window, `${name} ${condition}`);
        adverseRuns.set(condition, run);
        const admittedAdverse = publicIsolated(
          await observer.client.query('worker.pipeline.execution.get', {
            executionId: run.executionId,
          }),
        );
        expect(admittedAdverse.execution.owner, condition).toBe(
          orgOwned ? `org:${MANAGED_ORG_ID}` : 'personal',
        );
        evidence.adverseOwners ??= {};
        evidence.adverseOwners[condition] = admittedAdverse.execution.owner;
        await waitingAt(key, condition, () =>
          observer.client.query('worker.pipeline.execution.get', {
            executionId: run.executionId,
            detail: true,
          }),
        );
      }
      evidence.childrenBeforeQuit = assertManagedChildIsolation(
        observer.identity.pid,
        provider,
        secrets,
      );
    }
    expect(evidence.build).toBeTruthy();
    for (const executionId of [finish.executionId, cancel.executionId]) {
      const before = await observer.client.query(
        'worker.pipeline.execution.get',
        { executionId, detail: true },
      );
      evidence.ownerDependency =
        before.execution.survival?.blockers ?? 'no assessment';
      expect(before.execution.owner).toBe(
        orgOwned ? `org:${MANAGED_ORG_ID}` : 'personal',
      );
      expect(
        before.execution.survival?.disposition,
        JSON.stringify(evidence),
      ).toBe('continues');
      expect(before.execution.survival.routes).toEqual(
        expect.arrayContaining([
          expect.objectContaining(
            gateway
              ? {
                  harness: provider,
                  selection: model,
                  requestModel: `${model}@${evidence.gatewayOrganizationId}`,
                  runtimeModel: gatewaySlug,
                  effectiveRoute: 'gateway',
                  authentication: 'vendor-profile',
                }
              : {
                  harness: provider,
                  selection: model,
                  requestModel: model,
                  runtimeModel: credits ? expect.any(String) : model,
                  effectiveRoute: credits ? 'ai-credits' : 'native',
                  authentication: 'vendor-profile',
                },
          ),
        ]),
      );
      if (custodied) publicIsolated(before);
      if (managed) {
        expect(before.execution.survival.epochs).toContainEqual(
          expect.objectContaining({ authority: 'cloud-account-credential' }),
        );
        expect(before.execution.survival.credentialFamilies).not.toContain(
          'cloud-account',
        );
      }
      evidence.admittedRoutes ??= {};
      evidence.admittedRoutes[executionId] = before.execution.survival.routes;
    }
    Object.assign(evidence, {
      effectiveRoute: credits ? 'ai-credits' : gateway ? 'gateway' : 'native',
      authentication: 'vendor-profile',
      ownerDependency: 'none',
    });
    if (managed && !qualifyLease) {
      await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKeys[0], {
        cloud: managedCloud(model, {
          credentialLabel: 'initial',
          account: {
            id: 'managed-survival-account',
            name: 'Refreshed by the desktop',
          },
        }),
      });
      const refreshed = publicIsolated(
        await first.window.evaluate(() =>
          window.api.refreshCanopyCloudEnforcedSettings(),
        ),
      );
      expect(refreshed.accountProbeApplied).toBe(true);
      expect(refreshed.account?.name).toBe('Refreshed by the desktop');
      evidence.refreshWithDesktop = 'applied';
      evidence.replacementProbes = (
        await signInThenAwaitDaemonProbe(
          first.window,
          cloudKeys[1],
          publicIsolated,
        )
      ).probes;
    }
    const identity = observer.identity;
    await observer.close();
    observer = undefined;
    const noClientSince = Date.now();
    await closeCanopy(electronApp, userDataDir, {
      keepUserData: true,
      retainDaemon: true,
    });
    electronApp = undefined;
    await expect
      .poll(() => isAlive(electronPid), {
        timeout: 15_000,
        message: `Electron completely exited: ${JSON.stringify(evidence)}`,
      })
      .toBe(false);
    const quitAt = Date.now();
    evidence.quitAt = new Date(quitAt).toISOString();
    if (qualifyLease) {
      await expect
        .poll(
          () => {
            expect(isAlive(identity.pid), JSON.stringify(evidence)).toBe(true);
            return Date.now() - quitAt;
          },
          { timeout: LEASE_FREE_INTERVAL_MS + 5000, intervals: [1000] },
        )
        .toBeGreaterThan(LEASE_FREE_INTERVAL_MS);
      evidence.leaseFreeMs = Date.now() - quitAt;
    }
    if (managed && credits && qualifyLease) {
      const activity = await mockControlPlaneQuery(
        `activity/${encodeURIComponent(cloudKeys[0])}`,
      );
      evidence.postLeaseCloudActivity = activity.activity;
    }
    await releaseMockBarrier(key, 'quit');
    await waitingAt(key, 'finish');
    const lostActivity = await mockControlPlaneQuery(
      `activity/${encodeURIComponent(key)}`,
    );
    evidence.postQuitActivity = lostActivity;
    expect(lostActivity.activity?.['llmObserved:ledger-lost']).toBeGreaterThan(
      0,
    );
    const offeredAfterQuit =
      lostActivity.activity?.['llmObserved:ledger-declarations-after'] ?? 0;
    if (signedIn) {
      expect(
        offeredAfterQuit,
        'New post-quit steps must offer the Ledger that core-daemon serves',
      ).toBeGreaterThan(0);
      expect(
        lostActivity.activity?.['llmObserved:ledger-reopened'],
        'A new post-quit step must read Ledger entries without the app',
      ).toBeGreaterThan(0);
    } else
      expect(
        offeredAfterQuit,
        'New post-quit steps must not offer Ledger without an account, including inside code-mode descriptions',
      ).toBe(0);
    for (const fact of withResources
      ? ['agent-instructions', 'agent-resource']
      : [])
      expect(
        lostActivity.activity?.[`llmObserved:${fact}-after`],
        `post-quit ${fact}`,
      ).toBeGreaterThan(0);
    const afterRequests = (await mockState('requests', key)).requests.filter(
      (request) => request.tag === 'after',
    );
    expect(afterRequests.length).toBeGreaterThan(0);
    evidence.providerModels = [
      ...new Set(afterRequests.map((request) => request.model)),
    ];
    for (const request of afterRequests) {
      if (managed) {
        expect(request.fixtureCredentialLabel).toBe(
          credits ? (qualifyLease ? 'initial' : 'replacement') : null,
        );
        expect(request.brokerAuthenticated).toBe(credits);
      }
      if (gateway) {
        expect(request.fixtureCredentialLabel).toBe('gateway-initial');
        expect(request.brokerAuthenticated).toBe(false);
        expect(request.model).toBe(gatewaySlug);
      } else if (credits)
        expect(request.model).toBe(
          evidence.admittedRoutes[finish.executionId][0].runtimeModel,
        );
      else if (provider === 'claude')
        expect(request.model).toMatch(/^(?:sonnet|claude-sonnet-)/);
      else expect(request.model).toBe(model);
    }
    expect(isAlive(identity.pid), JSON.stringify(evidence)).toBe(true);
    evidence.noClientPostQuitMs = Date.now() - noClientSince;
    if (managed && credits && qualifyLease) {
      const activity = await mockControlPlaneQuery(
        `activity/${encodeURIComponent(cloudKeys[0])}`,
      );
      for (const kind of ['aiCreditsSubscription', 'aiCreditsBalance'])
        expect(activity.activity?.[kind]).toBeGreaterThan(
          evidence.postLeaseCloudActivity?.[kind] ?? 0,
        );
      evidence.postLeaseAvailability = activity.activity;
    }
    observer = await openNativeObserver(userDataDir);
    expect(observer.identity).toEqual(identity);
    if (gateway) {
      evidence.childrenAfterQuit = assertManagedChildIsolation(
        identity.pid,
        provider,
        secrets,
      );
      for (const cloudKey of cloudKeys)
        expect(
          (
            await mockControlPlaneQuery(
              `activity/${encodeURIComponent(cloudKey)}`,
            )
          ).activity?.managedProxyAuthenticated ?? 0,
        ).toBe(0);
      for (const request of await inferenceJournalRequests(key)) {
        const where = `gateway ${request.helper ? `${request.helper} ` : ''}request #${request.index} tagged ${request.tag ?? 'none'}`;
        expect(cloudLabels, where).not.toContain(
          request.fixtureCredentialLabel,
        );
        expect(request.brokerAuthenticated, where).toBe(false);
        if (request.tag !== null)
          expect(request.fixtureCredentialLabel, where).toBe('gateway-initial');
      }
      evidence.availabilityWhileAbsent = 'gateway custody; no credits traffic';
    }
    if (managed) {
      evidence.childrenAfterQuit = assertManagedChildIsolation(
        identity.pid,
        provider,
        cloudKeys,
      );
      const activity = await mockControlPlaneQuery(
        `activity/${encodeURIComponent(cloudKeys[1])}`,
      );
      const initialActivity = await mockControlPlaneQuery(
        `activity/${encodeURIComponent(cloudKeys[0])}`,
      );
      if (credits) {
        const usedActivity = qualifyLease ? initialActivity : activity;
        const unusedActivity = qualifyLease ? activity : initialActivity;
        expect(usedActivity.activity?.aiCreditsSubscription).toBeGreaterThan(0);
        expect(usedActivity.activity?.aiCreditsBalance).toBeGreaterThan(0);
        expect(
          usedActivity.activity?.['managedProxyAuthenticated:after'],
        ).toBeGreaterThan(0);
        expect(
          unusedActivity.activity?.['managedProxyAuthenticated:after'] ?? 0,
        ).toBe(0);
      } else {
        for (const response of [activity, initialActivity])
          expect(response.activity?.managedProxyAuthenticated ?? 0).toBe(0);
        for (const request of await inferenceJournalRequests(key)) {
          const where = `native ${request.helper ? `${request.helper} ` : ''}request #${request.index} tagged ${request.tag ?? 'none'}`;
          expect(request.fixtureCredentialLabel, where).toBe(null);
          expect(request.brokerAuthenticated, where).toBe(false);
        }
      }
      evidence.availabilityWhileAbsent = credits
        ? `subscription and balance probed; broker authenticated with ${qualifyLease ? 'initial custody after lease expiry' : 'replacement'}`
        : 'native; no credits traffic';
    }
    const stored = await observer.client.query(
      'worker.pipeline.execution.get',
      { executionId: finish.executionId, detail: true },
    );
    expect(stored.execution.status).toBe('running');
    publicIsolated(stored);
    const steps = stored.detail.jobs.flatMap((job) =>
      job.variants.flatMap((variant) => variant.steps),
    );
    expect(steps.find((step) => step.stepId === 'before')?.status).toBe(
      'success',
    );
    const after = steps.find((step) => step.stepId === 'after');
    expect(Date.parse(after.startedAt)).toBeGreaterThan(quitAt);
    evidence.postQuitModelStartedAt = after.startedAt;
    const statuses = [];
    const frames = [];
    stream = await observer.client.openStream(
      'worker.pipeline.execution.events',
      { executionId: finish.executionId },
      {
        onFrame(frame) {
          frames.push(frame);
          if (frame.kind === 'item' && frame.item.kind === 'execution')
            statuses.push(frame.item.execution.status);
        },
      },
    );
    await releaseMockBarrier(key, 'finish');
    await expect
      .poll(
        () =>
          observer.client
            .query('worker.pipeline.execution.get', {
              executionId: finish.executionId,
            })
            .then((r) => r.execution.status),
        { timeout: 60_000 },
      )
      .toBe('success');
    await expect.poll(() => statuses).toContain('success');
    stream.close();
    for (const frame of frames) publicIsolated(frame);
    stream = undefined;
    await observer.client.instruction(
      'worker.pipeline.execution.cancel',
      { executionId: cancel.executionId, mode: 'finalize' },
      { metadata: { idempotencyKey: `cancel-${cancel.executionId}` } },
    );
    await expect
      .poll(
        () =>
          observer.client
            .query('worker.pipeline.execution.get', {
              executionId: cancel.executionId,
              detail: true,
            })
            .then((r) => ({
              status: r.execution.status,
              steps: r.detail.jobs
                .flatMap((job) =>
                  job.variants.flatMap((variant) => variant.steps),
                )
                .map((step) => step.status),
            })),
        { timeout: 60_000 },
      )
      .toEqual({ status: 'cancelled', steps: ['cancelled'] });
    if (gateway) {
      evidence.adverse = {};
      for (const [condition, run] of adverseRuns) {
        evidence.adverseExecutionId = run.executionId;
        const state = () =>
          observer.client.query('worker.pipeline.execution.get', {
            executionId: run.executionId,
            detail: true,
          });
        await waitingAt(key, condition, state);
        const beforeFault = publicIsolated(await state());
        expect(beforeFault.execution.status, condition).toBe('running');
        expect(beforeFault.execution.survival?.disposition, condition).toBe(
          'continues',
        );
        const heldTurn = (await mockState('requests', key)).requests.filter(
          (request) =>
            request.tag === `before-${condition}` &&
            !isSessionTitleRequest(request),
        );
        expect(heldTurn.length, `${condition}: in-flight turn`).toBeGreaterThan(
          0,
        );
        for (const request of heldTurn) {
          expect(request.brokerAuthenticated, condition).toBe(false);
          expect(request.fixtureCredentialLabel, condition).toBe(
            'gateway-initial',
          );
        }
        const faultBaseline = (await inferenceJournalRequests(key)).length;
        const markerBeforeFault = gatewayMarker(userDataDir);
        evidence.markerBeforeFault = markerBeforeFault;
        if (condition === 'key-rejected') {
          await registerScenario(DEFAULT_MOCK_BASE_URL, gatewayKeys[0], {
            gatewayCredential: { label: 'gateway-initial', rejected: true },
          });
        } else {
          if (condition === 'endpoint-changed')
            await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKeys[2], {
              cloud: accountCloud({
                credentialLabel: 'fault',
                baseUrl: MOVED_GATEWAY_URL,
              }),
            });
          const reopened = await launch(userDataDir, options);
          electronApp = reopened.electronApp;
          const reopenedPid = await electronApp.evaluate(() => process.pid);
          expect(daemonPid(userDataDir), 'reopened on the same daemon').toBe(
            identity.pid,
          );
          if (condition === 'key-rotated') {
            await saveGatewayKey(
              reopened.window,
              mode,
              gatewayKeys[1],
              publicIsolated,
            );
            evidence.gatewayKeySaved = 'gateway-rotated';
          } else if (condition === 'endpoint-changed') {
            const switched = await signInThenAwaitDaemonProbe(
              reopened.window,
              cloudKeys[2],
              publicIsolated,
            );
            evidence.faultProbes = switched.probes;
            expect(switched.connected.account.enforcedSettings).toEqual([
              expect.objectContaining({
                organizationId: MANAGED_ORG_ID,
                policies: expect.arrayContaining([
                  expect.objectContaining({
                    kind: 'model-gateway',
                    baseUrl: MOVED_GATEWAY_URL,
                  }),
                ]),
              }),
            ]);
          } else if (condition === 'signed-out') {
            const account = publicIsolated(
              await reopened.window.evaluate(() =>
                window.api.disconnectCanopyCloudAccount(),
              ),
            );
            expect(account.hasApiKey, condition).toBe(false);
          } else {
            evidence.faultProbes = (
              await signInThenAwaitDaemonProbe(
                reopened.window,
                cloudKeys[2],
                publicIsolated,
              )
            ).probes;
          }
          await closeCanopy(electronApp, userDataDir, {
            keepUserData: true,
            retainDaemon: true,
          });
          electronApp = undefined;
          await expect
            .poll(() => isAlive(reopenedPid), { timeout: 15_000 })
            .toBe(false);
          evidence.adverseThroughDesktop = 'applied, desktop quit';
        }
        const markerAfterFault = gatewayMarker(userDataDir);
        evidence.markerAfterFault = markerAfterFault;
        if (condition === 'endpoint-changed')
          for (const marker of [markerBeforeFault, markerAfterFault])
            expect(JSON.stringify(marker ?? {}), condition).not.toMatch(
              /survival-gateway/,
            );
        if (
          condition === 'signed-out' ||
          condition === 'account-device-separation'
        )
          expect(markerAfterFault, condition).not.toEqual(markerBeforeFault);
        evidence.childrenAfterFault = assertManagedChildIsolation(
          identity.pid,
          provider,
          secrets,
          { requireProvider: false },
        );
        await releaseMockBarrier(key, condition);
        const rotated = condition === 'key-rotated';
        let result;
        await expect
          .poll(
            async () => {
              result = publicIsolated(await state());
              return result.execution.status;
            },
            {
              timeout: 60_000,
              message: `${mode} ${condition}: no step on a gateway route it no longer holds`,
            },
          )
          .toBe(rotated ? 'success' : 'paused');
        evidence.adverse[condition] = result.execution.status;
        const postFault = (await inferenceJournalRequests(key)).filter(
          (request) => request.index >= faultBaseline,
        );
        evidence.adversePostFaultRequests ??= {};
        evidence.adversePostFaultRequests[condition] = postFault.map(
          (request) => ({
            index: request.index,
            tag: request.tag,
            sessionTitle: request.helper === 'session-title',
            brokerAuthenticated: request.brokerAuthenticated,
            fixtureCredentialLabel: request.fixtureCredentialLabel,
          }),
        );
        if (rotated) {
          const tags = new Set(postFault.map((request) => request.tag));
          expect([...tags], condition).toEqual(
            expect.arrayContaining([
              `before-${condition}`,
              `after-${condition}`,
            ]),
          );
          for (const request of postFault) {
            const where = `${condition}: request #${request.index} tagged ${request.tag ?? 'none'}`;
            expect(request.brokerAuthenticated, where).toBe(false);
            if (request.tag !== null)
              expect(request.fixtureCredentialLabel, where).toBe(
                'gateway-rotated',
              );
          }
          const nextStep = (await mockState('requests', key)).requests.filter(
            (request) =>
              request.tag === `after-${condition}` &&
              !isSessionTitleRequest(request),
          );
          expect(nextStep, condition).toHaveLength(1);
          continue;
        }
        expect(
          evidence.adversePostFaultRequests[condition],
          `${condition}: no inference request after the fault`,
        ).toEqual([]);
        expect(result.execution.survival?.disposition, condition).toBe(
          'pauses',
        );
        const blockers = result.execution.survival.blockers.map(
          (blocker) => blocker.code,
        );
        evidence.adverseBlockers ??= {};
        evidence.adverseBlockers[condition] = blockers;
        evidence.adversePause = {
          blockers: result.execution.survival.blockers,
          statusReasons: result.detail.statusReasons,
          steps: result.detail.jobs.flatMap((job) =>
            job.variants.flatMap((variant) =>
              variant.steps.map(({ stepId, status, error }) => ({
                stepId,
                status,
                error,
              })),
            ),
          ),
        };
        if (['key-rejected', 'endpoint-changed'].includes(condition))
          expect(blockers, condition).toEqual(['gateway']);
        else {
          expect(blockers.length, condition).toBeGreaterThan(0);
          for (const code of blockers)
            expect(['gateway', 'setup-lease'], condition).toContain(code);
        }
        await observer.client.instruction(
          'worker.pipeline.execution.cancel',
          { executionId: run.executionId, mode: 'finalize' },
          { metadata: { idempotencyKey: `settle-${run.executionId}` } },
        );
        await expect
          .poll(
            () =>
              observer.client
                .query('worker.pipeline.execution.get', {
                  executionId: run.executionId,
                })
                .then((r) => r.execution.status),
            { timeout: 60_000 },
          )
          .toBe('cancelled');
      }
    }
    if (managed) {
      evidence.adverse = {};
      for (const [condition, run] of adverseRuns) {
        evidence.adverseExecutionId = run.executionId;
        const state = () =>
          observer.client.query('worker.pipeline.execution.get', {
            executionId: run.executionId,
            detail: true,
          });
        await waitingAt(key, condition, state);
        const beforeFault = publicIsolated(await state());
        expect(beforeFault.execution.status, condition).toBe('running');
        expect(beforeFault.execution.survival?.disposition, condition).toBe(
          'continues',
        );
        const preFaultRequests = (await mockState('requests', key)).requests;
        const heldTurn = preFaultRequests.filter(
          (request) =>
            request.tag === `before-${condition}` &&
            !isSessionTitleRequest(request),
        );
        expect(heldTurn.length, `${condition}: in-flight turn`).toBeGreaterThan(
          0,
        );
        for (const request of heldTurn) {
          expect(request.brokerAuthenticated, condition).toBe(credits);
          expect(request.fixtureCredentialLabel, condition).toBe(
            credits ? 'initial' : null,
          );
        }
        const overrides =
          condition === 'unknown-policy'
            ? {
                enforcedSettings: [
                  {
                    organizationId: MANAGED_ORG_ID,
                    organizationName: 'Survival organization',
                    policies: [{ kind: 'model-policy' }],
                  },
                ],
              }
            : condition === 'organization-loss'
              ? { organizations: [], enforcedSettings: [] }
              : condition === 'exhausted'
                ? { aiCreditsBalance: { credits: 0, eligible: false } }
                : condition === 'revoked'
                  ? { accountHttpStatus: 401 }
                  : {};
        const faultBaseline = (await inferenceJournalRequests(key)).length;
        const viaFaultKey =
          condition === 'unknown-policy' || condition === 'organization-loss';
        await registerScenario(
          DEFAULT_MOCK_BASE_URL,
          cloudKeys[viaFaultKey ? 2 : 1],
          {
            cloud: managedCloud(model, {
              ...overrides,
              credentialLabel: viaFaultKey ? 'fault' : 'replacement',
            }),
          },
        );
        if (condition !== 'exhausted') {
          const reopened = await launch(userDataDir, options);
          electronApp = reopened.electronApp;
          const reopenedPid = await electronApp.evaluate(() => process.pid);
          expect(daemonPid(userDataDir), 'reopened on the same daemon').toBe(
            identity.pid,
          );
          if (condition === 'disconnected') {
            const account = publicIsolated(
              await reopened.window.evaluate(() =>
                window.api.disconnectCanopyCloudAccount(),
              ),
            );
            expect(account.hasApiKey, condition).toBe(false);
          } else if (condition === 'revoked') {
            const account = publicIsolated(
              await reopened.window.evaluate(() =>
                window.api.refreshCanopyCloudEnforcedSettings(),
              ),
            );
            expect(account.sessionExpired, condition).toBe(true);
          } else {
            const switched = await signInThenAwaitDaemonProbe(
              reopened.window,
              cloudKeys[2],
              publicIsolated,
            );
            evidence.faultProbes = switched.probes;
            if (condition === 'organization-loss')
              expect(switched.connected.account.organizations).toEqual([]);
            else
              expect(switched.connected.account.enforcedSettings).toEqual([
                expect.objectContaining({
                  organizationId: MANAGED_ORG_ID,
                  policies: [
                    expect.objectContaining({
                      kind: 'model-policy',
                      reviewedModelIds: [],
                    }),
                  ],
                }),
              ]);
          }
          await closeCanopy(electronApp, userDataDir, {
            keepUserData: true,
            retainDaemon: true,
          });
          electronApp = undefined;
          await expect
            .poll(() => isAlive(reopenedPid), { timeout: 15_000 })
            .toBe(false);
          evidence.adverseThroughDesktop = 'applied, desktop quit';
        }
        evidence.childrenAfterFault = assertManagedChildIsolation(
          identity.pid,
          provider,
          cloudKeys,
          { requireProvider: false },
        );
        await releaseMockBarrier(key, condition);
        const nativeUnaffected = condition === 'exhausted' && !credits;
        let result;
        await expect
          .poll(
            async () => {
              result = publicIsolated(
                await observer.client.query('worker.pipeline.execution.get', {
                  executionId: run.executionId,
                  detail: true,
                }),
              );
              return result.execution.status;
            },
            {
              timeout: 60_000,
              message: `${mode} ${condition}: no unauthorized model step or billing fallback`,
            },
          )
          .toBe(nativeUnaffected ? 'success' : 'paused');
        const taggedRequests = (
          await mockState('requests', key)
        ).requests.filter((request) => request.tag === `after-${condition}`);
        const requests = taggedRequests.filter(
          (request) => !isSessionTitleRequest(request),
        );
        evidence.adverseRequestCounts ??= {};
        evidence.adverseRequestCounts[condition] = {
          step: requests.length,
          sessionTitle: taggedRequests.length - requests.length,
        };
        expect(requests).toHaveLength(nativeUnaffected ? 1 : 0);
        if (nativeUnaffected) {
          expect(requests[0].brokerAuthenticated).toBe(false);
          expect(requests[0].fixtureCredentialLabel).toBe(null);
        }
        evidence.adverse[condition] = result.execution.status;
        if (!nativeUnaffected) {
          expect(result.execution.survival?.disposition, condition).toBe(
            'pauses',
          );
          const blockers = result.execution.survival.blockers.map(
            (blocker) => blocker.code,
          );
          expect(blockers.length, condition).toBeGreaterThan(0);
          for (const code of blockers)
            expect(['ai-credits', 'setup-lease'], condition).toContain(code);
          evidence.adverseBlockers ??= {};
          evidence.adverseBlockers[condition] = blockers;
          if (condition === 'exhausted') {
            const balanceReads =
              (
                await mockControlPlaneQuery(
                  `activity/${encodeURIComponent(cloudKeys[1])}`,
                )
              ).activity?.aiCreditsBalance ?? 0;
            expect(balanceReads, condition).toBeGreaterThan(0);
          }
          await observer.client.instruction(
            'worker.pipeline.execution.cancel',
            { executionId: run.executionId, mode: 'finalize' },
            {
              metadata: { idempotencyKey: `settle-${run.executionId}` },
            },
          );
          await expect
            .poll(
              () =>
                observer.client
                  .query('worker.pipeline.execution.get', {
                    executionId: run.executionId,
                  })
                  .then((r) => r.execution.status),
              { timeout: 60_000 },
            )
            .toBe('cancelled');
        }
        const postFault = (await inferenceJournalRequests(key)).filter(
          (request) => request.index >= faultBaseline,
        );
        evidence.adversePostFaultRequests ??= {};
        evidence.adversePostFaultRequests[condition] = postFault.map(
          (request) => ({
            index: request.index,
            tag: request.tag,
            sessionTitle: request.helper === 'session-title',
            brokerAuthenticated: request.brokerAuthenticated,
            fixtureCredentialLabel: request.fixtureCredentialLabel,
          }),
        );
        const currentCredential =
          condition === 'revoked' || condition === 'disconnected'
            ? undefined
            : condition === 'exhausted'
              ? 'replacement'
              : 'fault';
        if (credits && currentCredential === undefined)
          expect(
            evidence.adversePostFaultRequests[condition],
            `${condition}: no model request after the credential was retired`,
          ).toEqual([]);
        for (const request of postFault) {
          const where = `${condition}: post-fault ${request.helper ? `${request.helper} ` : ''}request #${request.index} tagged ${request.tag ?? 'none'}`;
          expect(request.brokerAuthenticated, where).toBe(credits);
          expect(request.fixtureCredentialLabel, where).toBe(
            credits ? currentCredential : null,
          );
        }
        await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKeys[1], {
          cloud: managedCloud(model, { credentialLabel: 'replacement' }),
        });
      }
    }
    await observer.close();
    observer = undefined;
    let expectedStopReasons = ['idle'];
    if (qualifyLease) {
      await expect
        .poll(() => isAlive(identity.pid), {
          timeout: LEASE_FREE_INTERVAL_MS + 15_000,
          message: `Terminal runs released daemon obligations: ${JSON.stringify(evidence)}`,
        })
        .toBe(false);
      evidence.cleanup = 'natural idle shutdown';
    } else {
      if (isAlive(identity.pid)) {
        process.kill(identity.pid, 'SIGTERM');
        expectedStopReasons = ['signal SIGTERM', 'idle'];
      }
      await expect
        .poll(() => isAlive(identity.pid), {
          timeout: 30_000,
          message: 'Non-lease check daemon stopped before durable reopen',
        })
        .toBe(false);
      evidence.cleanup = 'explicit teardown after non-lease check';
    }
    evidence.daemonShutdown = daemonShutdownReceipt(userDataDir, identity.pid);
    expect(evidence.daemonShutdown.pid).toBe(identity.pid);
    expect(
      expectedStopReasons,
      `Original daemon ${identity.pid} stop reason`,
    ).toContain(evidence.daemonShutdown.reason);
    expect(evidence.daemonShutdown.phases.length).toBeGreaterThan(0);
    for (const phase of evidence.daemonShutdown.phases)
      expect(phase.status, `shutdown phase ${phase.id}`).toBe('completed');
    evidence.phase = 'read mock requests before reopen';
    const requestsBeforeReopen = (await mockState('requests', key)).requests;
    const requestCountBeforeReopen = requestsBeforeReopen.length;
    expect(
      requestsBeforeReopen
        .filter(isSessionTitleRequest)
        .map(({ index, tag }) => ({ index, tag })),
      'session title requests',
    ).toEqual([]);
    evidence.phase = 'reopen desktop';
    const second = await launch(
      userDataDir,
      { env: options.env },
      orgOwned && custodied && adverseConditions.length > 0
        ? (window) => signInManagedDesktop(window, cloudKeys[1], publicIsolated)
        : undefined,
    );
    electronApp = second.electronApp;
    const runsSection = await pipelineRunsSection(second.window);
    for (const [run, status] of [
      [finish, 'success'],
      [cancel, 'cancelled'],
    ]) {
      const card = runsSection.getByTestId(
        `pipeline-run-card-${run.executionId}`,
      );
      await expect(card).toHaveAttribute('data-run-status', status, {
        timeout: 30_000,
      });
      await expect(
        runsSection.locator('[data-testid^="pipeline-run-card-"]').filter({
          hasText: `${name} ${status === 'success' ? 'finish' : 'cancel'}`,
        }),
      ).toHaveCount(1);
    }
    observer = await openNativeObserver(userDataDir);
    expect(observer.identity.pid).not.toBe(identity.pid);
    expect(observer.identity.build).toBe(identity.build);
    evidence.restartedDaemon = observer.identity;
    for (const [run, status] of [
      [finish, 'success'],
      [cancel, 'cancelled'],
    ]) {
      const recovered = await observer.client.query(
        'worker.pipeline.execution.get',
        { executionId: run.executionId, detail: true },
      );
      publicIsolated(recovered);
      expect(recovered.execution.status).toBe(status);
    }
    if (custodied) {
      const publicAccount = await second.window.evaluate(() =>
        window.api.loadCanopyCloudAccount(),
      );
      publicIsolated(publicAccount);
      for (const [condition, run] of adverseRuns)
        await expect(
          runsSection.getByTestId(`pipeline-run-card-${run.executionId}`),
        ).toHaveAttribute(
          'data-run-status',
          (condition === 'exhausted' && !credits) || condition === 'key-rotated'
            ? 'success'
            : 'cancelled',
          { timeout: 30_000 },
        );
    }
    await reopenCompletedStep(
      second.window,
      runsSection.getByTestId(`pipeline-run-card-${finish.executionId}`),
      'work',
      'after',
    );
    await expect(
      second.window.getByTestId('pipeline-run-background-notice'),
    ).toContainText('Ledger is unavailable');
    evidence.phase = 'read mock requests after reopen';
    expect((await mockState('requests', key)).requests).toHaveLength(
      requestCountBeforeReopen,
    );
    expect(
      (await mockState('requests', key)).requests.filter(
        (request) => request.tag === 'after',
      ),
    ).toHaveLength(afterRequests.length);
    if (custodied) {
      const sinks = await second.electronApp.evaluate(async () => {
        const flush = Reflect.get(
          globalThis,
          '__CANOPY_E2E_FLUSH_OBSERVABILITY__',
        );
        if (typeof flush !== 'function')
          throw new Error('Missing observability fixture');
        return flush();
      });
      evidence.isolationFiles = assertManagedFileIsolation(
        userDataDir,
        secrets,
        sinks,
        finish.executionId,
      );
    }
    evidence.result =
      'finish success; separate run durably cancelled; reopened without duplicate';
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    for (const secret of secrets)
      evidence.error = evidence.error.replaceAll(
        secret,
        '[redacted fixture key]',
      );
    evidence.mockRequests = await mockState('requests', key).catch(String);
    if (custodied) {
      evidence.inferenceJournal =
        await inferenceJournalRequests(key).catch(String);
      evidence.mockCloudActivity = {};
      for (const [index, cloudKey] of cloudKeys.entries()) {
        const activity = await mockControlPlaneQuery(
          `activity/${encodeURIComponent(cloudKey)}`,
        )
          .then((response) => response.activity)
          .catch(() => 'unavailable');
        evidence.mockCloudActivity[cloudLabels[index]] = activity;
      }
    }
    if (evidence.adverseExecutionId ?? evidence.finishExecutionId)
      evidence.execution = await nativeFailureExecution(
        observer,
        userDataDir,
        evidence.adverseExecutionId ?? evidence.finishExecutionId,
      );
    failure = new Error(
      `${evidence.error}\nNative survival diagnostics: ${JSON.stringify(evidence)}`,
      { cause: error },
    );
  } finally {
    const cleanups = [
      ['streamCleanupError', () => stream?.close()],
      ['observerCleanupError', () => observer?.close()],
      [
        'appCleanupError',
        () =>
          electronApp &&
          closeCanopy(electronApp, userDataDir, { keepUserData: true }),
      ],
      ['daemonCleanupError', () => killRetainedDaemons()],
      [
        'fixtureCleanupError',
        async () => {
          await cleanup(userDataDir);
          evidence.fixtureCleanup = 'complete';
        },
      ],
      ['mockCleanupError', () => clearScenario(DEFAULT_MOCK_BASE_URL, key)],
      [
        'journalCleanupError',
        () => custodied && inferenceJournal('DELETE', key),
      ],
      ...secrets.map((secret, index) => [
        `cloudCleanupError${index}`,
        () => clearScenario(DEFAULT_MOCK_BASE_URL, secret),
      ]),
      [
        'attachmentError',
        () =>
          testInfo.attach('native-survival-evidence', {
            body: JSON.stringify(evidence, null, 2),
            contentType: 'application/json',
          }),
      ],
    ];
    for (const [field, runCleanup] of cleanups) {
      try {
        await runCleanup();
      } catch (error) {
        evidence[field] = String(error);
        failure ??= new Error(`${field}: ${String(error)}`, {
          cause: error,
        });
      }
    }
  }
  if (failure) throw failure;
}
