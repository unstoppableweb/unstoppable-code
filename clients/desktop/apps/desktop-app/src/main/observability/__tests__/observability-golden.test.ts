import type { FileHandle } from 'node:fs/promises';
import type * as WorkflowScopeAccessModule from '../../pipeline-editor/workflow-scope-access';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  WorkflowChatScopeAccessError,
  setWorkflowScopeOwnerSourcesForTesting,
  setWorkflowScopeSelectedOwnerReader,
} from '../../pipeline-editor/workflow-scope-access';
import {
  createCoreObservabilityAdapter,
  withWorkflowScopeAccess,
} from '../../canopy-runtime/core-observability-adapter';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { ObservabilityReadModel } from '@canopy/core-runtime/observability';
import type { CanopyStreamCursor } from '@canopy/protocol/canopy-core';
import { dirname, win32 } from 'node:path';
import { isSafeWorkflowTranscriptPath } from '../worktree-cleanup';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type AgentObservabilityUpdateEvent,
} from '@canopy/desktop-shared/types';
import {
  createWorkflowSealedStorage,
  isWorkflowSealedEnvelope,
  type WorkflowSealedStorage,
} from '../../pipeline-editor/workflow-sealed-storage';
import { constants as fsConstants } from 'node:fs';
import {
  projectWorkflowAuditEntry,
  workflowModelId,
} from '../workflow-audit-projection';
import {
  WORKFLOW_TRANSCRIPT_MAX_FRAME_BYTES,
  WORKFLOW_TRANSCRIPT_WRITE_FLAGS,
  forgetWorkflowTranscript,
  isWorkflowAuditTranscript,
  appendWorkflowTranscript,
  auditTranscriptPath,
  workflowTranscriptIdentity,
  readWorkflowTranscript,
  workflowTranscriptHasDisplayableRecord,
  retainWorkflowTranscripts,
  setWorkflowTranscriptFsForTesting,
} from '../workflow-transcripts';
import {
  getAgentObservabilityTranscriptIndexDayFilePath,
  getAgentObservabilityAuditDayFilePath,
  getAgentObservabilityTranscriptFilePath,
} from '../../lib/paths';
import { appendFile, chmod } from 'node:fs/promises';
import type * as ChatScopeFileCodec from '../../lib/chat-scope-file-codec';
import type * as InlineHelperRuns from '../../__tests__/helpers/inline-helper-runs';
import type * as DesktopSharedTypes from '@canopy/desktop-shared/types';
import type * as WorktreeChatTurn from '../../lib/worktree-chat-turn';
import type * as WorkflowTranscripts from '../workflow-transcripts';

let mockWorkflowVault: WorkflowSealedStorage | undefined;
let mockWorkflowAppend:
  | ((handle: FileHandle, contents: string, position: number) => Promise<void>)
  | undefined;
// The service runs in an isolated module registry, so its workflow scope
// check is driven by the scopes a test refuses here; the check itself is
// pinned by the workflow scope sealing golden.
const mockRefusedWorkflowScopes = new Set<string>();
jest.mock('../../pipeline-editor/workflow-scope-access', () => {
  const actual = jest.requireActual<typeof WorkflowScopeAccessModule>(
    '../../pipeline-editor/workflow-scope-access',
  );
  return {
    ...actual,
    assertWorkflowChatScopeAccess: (
      projectId: string,
      worktreeId: string | null | undefined,
    ): Promise<void> =>
      mockRefusedWorkflowScopes.has(`${projectId}/${worktreeId ?? ''}`)
        ? Promise.reject(new actual.WorkflowChatScopeAccessError())
        : Promise.resolve(),
  };
});

jest.mock('../workflow-transcripts', () => {
  const actual = jest.requireActual<typeof WorkflowTranscripts>(
    '../workflow-transcripts',
  );
  return {
    ...actual,
    appendWorkflowTranscript: async (
      identity: Parameters<typeof actual.appendWorkflowTranscript>[0],
      lines: readonly string[],
    ): Promise<void> => {
      const append = mockWorkflowAppend;
      if (!append) return actual.appendWorkflowTranscript(identity, lines);
      // The direct rollback test resets the real module's fs seam. Jest caches
      // this mock across isolated service boots, so install per gated call,
      // not once in the mock factory (otherwise the gate is never entered).
      actual.setWorkflowTranscriptFsForTesting({
        writeAt: append,
        truncate: (handle, length): Promise<void> => handle.truncate(length),
      });
      try {
        await actual.appendWorkflowTranscript(identity, lines);
      } finally {
        actual.setWorkflowTranscriptFsForTesting(undefined);
      }
    },
  };
});

jest.mock('../../lib/chat-scope-file-codec', () => ({
  ...jest.requireActual<typeof ChatScopeFileCodec>(
    '../../lib/chat-scope-file-codec',
  ),
  getChatScopeSealedStorage: (): Promise<WorkflowSealedStorage> =>
    mockWorkflowVault
      ? Promise.resolve(mockWorkflowVault)
      : Promise.reject(new Error('Secure storage unavailable')),
}));
// CAN-4070 rule, for CAN-5065: observability outputs captured on unchanged
// code before the ingest is extracted (CAN-4136). The real
// `ObservabilityService` writes into a temporary data root; only provider
// accounts, prices, feature flags and the service locator are host inputs
// here, and the harness in `golden/` fixes them for every host. Any change
// to a stored line or an aggregated read fails the snapshot. These audit
// outputs also feed the legacy observability:event push to both windows;
// this golden covers their data, not Electron window delivery.
import { join } from 'node:path';
import { isRecord } from '@canopy/core-runtime/observability';
import {
  mkdir,
  mkdtemp,
  readFile,
  link,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  nodeCrashDumpSweepFs,
  sweepCrashDumps,
  sweepStartupCrashDumps,
} from '../crash-dump-sweep';
import type {
  AntigravityAccountSnapshot,
  OpenCodeAccountSnapshot,
} from '@canopy/protocol/remote-control/shell';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type {
  CostScopeRef,
  CostScopeView,
  CostViewResult,
} from '@canopy/protocol/cost-view';
import type {
  AgentAuditEntry,
  AgentProviderType,
} from '@canopy/desktop-shared/types';
import type { OpenAiPricingCacheState } from '../../openai-pricing/pricing-client';
import {
  GOLDEN_CODEX_MODEL,
  GOLDEN_START_TIME,
  captureAggregates,
  captureStores,
  diffGolden,
  readFinalAuditLines,
  renderGolden,
  runGoldenScenario,
  type GoldenAggregates,
  type GoldenRun,
  type GoldenScenario,
} from './golden/harness';
import {
  GOLDEN_PRICING_STATE,
  createDesktopHost,
  disposeAll,
  finalAuditEntries,
  goldenAccount,
  restoreGoldenEnvironment,
  useGoldenTimers,
  type DesktopHost,
} from './golden/desktop-host';
import { CHUNKING_SCENARIO, GOLDEN_SCENARIOS } from './golden/scenarios';
import {
  CLAUDE_MODEL,
  PROJECT,
  WORKTREE,
  chatStart,
  claudeResult,
  jsonl,
  codexChatEvent,
  codexTurnEvents,
  delegationEvent,
  agentStep,
  job,
  pipelineState,
  helperEntry,
} from './golden/fixtures';
import {
  ObservabilityAuditEntrySchema,
  PipelineRunCostViewSchema,
} from '@canopy/protocol/canopy-core';
import { stepBillingRoute } from '@canopy/execution-engine/pipelines/step-billing-route';
import type { StepResult } from '@canopy/execution-engine/node/pipelines/executor/types';

const mockPricing = GOLDEN_PRICING_STATE;
const mockAccount = goldenAccount;
let mockOpenCodeAccounts: OpenCodeAccountSnapshot | undefined;
const mockRefreshOpenCodeAccounts = jest.fn<Promise<void>, []>();

jest.mock('../../opencode/connection', () => ({
  refreshOpenCodeAccounts: (): Promise<void> => mockRefreshOpenCodeAccounts(),
}));
jest.mock('../../opencode/account-information', () => ({
  peekOpenCodeAccounts: (): OpenCodeAccountSnapshot | undefined =>
    mockOpenCodeAccounts,
  onOpenCodeAccountsChanged: (): (() => void) => (): void => undefined,
}));

/** The incarnation `getObservabilityService()` returns to producers. */
let mockCurrentService: unknown = null;
function setCurrentService(service: unknown): void {
  mockCurrentService = service;
}

jest.mock('../index', () => ({
  getObservabilityService: (): unknown => mockCurrentService,
  peekObservabilityService: (): unknown => mockCurrentService,
}));
let mockTitleHelperPreferences = false;
jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<{
    auditRetentionDays: number;
    cursorEnabled: boolean;
    copilotEnabled: boolean;
    summaryModel?: string;
    summaryThinkingLevel?: 'off';
  }> =>
    Promise.resolve({
      auditRetentionDays: 7,
      cursorEnabled: false,
      copilotEnabled: false,
      ...(mockTitleHelperPreferences
        ? { summaryModel: 'haiku', summaryThinkingLevel: 'off' as const }
        : {}),
    }),
  readLocalMemoryEnabledPreference: (): Promise<boolean> =>
    Promise.resolve(false),
}));
jest.mock('../../auth/provider-auth-state', () => ({
  checkClaudeAuthStatusObserved: (): Promise<{ authenticated: false }> =>
    Promise.resolve({ authenticated: false }),
  peekProviderAccountIdentity: (provider: AgentProviderType): unknown => {
    const account = mockAccount(provider);
    return account ? { ...account.identity } : null;
  },
  peekProviderBillingAccountKind: (provider: AgentProviderType): string =>
    mockAccount(provider)?.billingAccountKind ?? 'unknown',
  warmProviderAccountIdentity: (): void => undefined,
}));
jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { onSnapshotChanged: () => () => void } => ({
    onSnapshotChanged: (): (() => void) => (): void => undefined,
  }),
}));
jest.mock('../../cursor/feature-flag', () => ({
  isCursorHarnessEnabled: (): boolean => false,
}));
jest.mock('../../cursor/account-usage', () => ({
  readCursorAccountUsage: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../../copilot/feature-flag', () => ({
  isCopilotHarnessEnabled: (): boolean => false,
}));
let mockAntigravityEnabled = false;
let mockAntigravityAccount: AntigravityAccountSnapshot | undefined;
const mockRefreshAntigravityAccount = jest.fn<Promise<void>, []>();
jest.mock('../../antigravity/feature-flag', () => ({
  isAntigravityHarnessEnabled: (): boolean => mockAntigravityEnabled,
}));
jest.mock('../../antigravity/account', () => ({
  peekAntigravityAccount: (): AntigravityAccountSnapshot | undefined =>
    mockAntigravityAccount,
  onAntigravityAccountChanged: (): (() => void) => (): void => undefined,
}));
jest.mock('../../antigravity/models', () => ({
  refreshAntigravityAccount: (): Promise<void> =>
    mockRefreshAntigravityAccount(),
}));
jest.mock('../../copilot/account-usage', () => ({
  readCopilotUsageSummary: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../../copilot/usage-events', () => ({
  onCopilotUsageChanged: (): (() => void) => (): void => undefined,
}));
jest.mock('../../codex/runtime-service', () => ({
  getCodexRuntimeService: (): unknown => ({
    admin: (): unknown => ({
      request: (): Promise<{ account: null }> =>
        Promise.resolve({ account: null }),
      onAccountUpdated: (): (() => void) => (): void => undefined,
      onRateLimitsUpdated: (): (() => void) => (): void => undefined,
    }),
  }),
}));
jest.mock('../../account-proxy/service', () => ({
  getAccountProxyUsageInventory: (): [] => [],
  fetchAccountProxyUsage: (): Promise<never> =>
    Promise.reject(new Error('No account proxy in the golden host')),
  publishAccountProxyStatus: (): Promise<void> => Promise.resolve(),
  onAccountProxyInventoryChanged: (): (() => void) => (): void => undefined,
}));
jest.mock('../../openai-pricing/pricing-client', () => ({
  getOpenAiPricingForCostingSync: (): OpenAiPricingCacheState => mockPricing,
  getOpenAiPricingForCosting: (): Promise<OpenAiPricingCacheState> =>
    Promise.resolve(mockPricing),
  prewarmOpenAiPricingCache: (): void => undefined,
}));
jest.mock('../../lib/pipeline-run-completion-emitter', () => ({
  emitPipelineRunCompletion: (): void => undefined,
}));
jest.mock('../../pipelines/action-resolver', () => ({
  resolveAction: (): undefined => undefined,
}));

import { CostIndexStore } from '../../cost-index/store';
import { classifyAuditEntry } from '../../cost-index/classifier';
import type {
  CostIndexHost,
  CostScopeLocation,
  CostTurnRecord,
} from '../../cost-index/types';

jest.setTimeout(300_000);

function auditScopes(
  entries: readonly AgentAuditEntry[],
): Map<string, { scope: CostScopeRef; chats: Set<string>; runs: Set<string> }> {
  const scopes = new Map<
    string,
    { scope: CostScopeRef; chats: Set<string>; runs: Set<string> }
  >();
  for (const entry of entries) {
    if (!entry.projectId || !entry.worktreeId) continue;
    const key = `${entry.projectId}/${entry.worktreeId}`;
    const scope = scopes.get(key) ?? {
      scope: {
        kind: 'entry',
        projectId: entry.projectId,
        worktreeId: entry.worktreeId,
      },
      chats: new Set<string>(),
      runs: new Set<string>(),
    };
    if (entry.chatId) scope.chats.add(entry.chatId);
    const run = entry.rootPipelineExecutionId ?? entry.pipelineExecutionId;
    if (run) scope.runs.add(run);
    if (entry.pipelineExecutionId) scope.runs.add(entry.pipelineExecutionId);
    scopes.set(key, scope);
  }
  return scopes;
}

/**
 * Runs zero-delay timers until `work` settles, without moving the clock: the
 * cost store defers its repair passes to `setTimeout(0)`.
 */
async function withZeroDelayTimers<T>(work: Promise<T>): Promise<T> {
  let settled = false;
  const markSettled = (): void => {
    settled = true;
  };
  void work.then(markSettled, markSettled);
  while (!settled) {
    // Async ticks defer promise-scheduled timeout(0) to now + 1 ms.
    jest.advanceTimersByTime(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return work;
}

/** Every cost-index view over the stored audit, built by the real store. */
function captureCostIndex(
  run: GoldenRun,
  dataRoot: string,
): Promise<{
  views: Record<string, unknown>;
  scopeViews: Map<string, CostViewResult<CostScopeView>>;
}> {
  return withZeroDelayTimers(buildCostIndexViews(run, dataRoot));
}

async function buildCostIndexViews(
  run: GoldenRun,
  dataRoot: string,
): Promise<{
  views: Record<string, unknown>;
  scopeViews: Map<string, CostViewResult<CostScopeView>>;
}> {
  const entries = finalAuditEntries(await readFinalAuditLines(dataRoot));
  const scopes = auditScopes(entries);
  const locations = new Map<string, CostScopeLocation>();
  for (const [key, { scope }] of Array.from(scopes.entries())) {
    locations.set(key, {
      scope,
      directory: join(dataRoot, 'golden-cost-index', key),
      incarnation: '2026-10-01T00:00:00.000Z',
      createdAt: '2026-10-01T00:00:00.000Z',
    });
  }
  const keyOf = (scope: CostScopeRef): string =>
    scope.kind === 'entry' ? `${scope.projectId}/${scope.worktreeId}` : '';
  const host: CostIndexHost = {
    auditDirectory: () => join(dataRoot, 'agent-observability', 'audit'),
    checkpointPath: () =>
      join(dataRoot, 'golden-cost-index', 'checkpoint.json'),
    resolveScope: (scope) =>
      Promise.resolve(locations.get(keyOf(scope)) ?? null),
    listRetainedScopes: () => Promise.resolve([]),
    withRetainedLock: (_scope, action) => action(),
    readChats: (scope) =>
      Promise.resolve(
        Array.from(scopes.get(keyOf(scope))?.chats ?? []).map((chatId) => ({
          chatId,
          label: `Chat ${chatId}`,
          state: 'open' as const,
        })),
      ),
    readPipelineRun: () => Promise.resolve(null),
    readProxyAccountLabels: () => Promise.resolve(new Map()),
    retentionDays: () => 7,
    flush: () => run.context.ingest.flush(),
    now: () => new Date(),
    yield: () => Promise.resolve(),
  };
  const store = new CostIndexStore(host);
  await store.refreshInternal('idle');
  await store.waitForIdle();
  const views: Record<string, unknown> = {};
  const scopeViews = new Map<string, CostViewResult<CostScopeView>>();
  for (const [key, { scope, chats, runs }] of Array.from(scopes.entries())) {
    const scopeView = await store.getScope({ scope });
    scopeViews.set(key, scopeView);
    views[`${key}/scope`] = scopeView;
    for (const chatId of Array.from(chats).sort()) {
      views[`${key}/chat/${chatId}`] = await store.getChat({ scope, chatId });
    }
    for (const executionId of Array.from(runs).sort()) {
      views[`${key}/run/${executionId}`] = await store.getPipelineRun({
        scope,
        executionId,
      });
    }
  }
  await store.waitForIdle();
  return { views, scopeViews };
}

interface CapturedScenario {
  host: DesktopHost;
  stores: string;
  aggregates: GoldenAggregates;
  restartedAggregates: GoldenAggregates;
  costIndex: Awaited<ReturnType<typeof captureCostIndex>>;
  auditEntries: AgentAuditEntry[];
}

async function captureScenario(
  scenario: GoldenScenario,
): Promise<CapturedScenario> {
  const host = createDesktopHost(setCurrentService);
  try {
    const run = await runGoldenScenario(host, scenario);
    const aggregates = await captureAggregates(run.context.ingest);
    const stores = await captureStores(host.dataRoot);
    const auditEntries = finalAuditEntries(
      await readFinalAuditLines(host.dataRoot),
    );
    // A fresh process reads only what the earlier ones stored.
    const restarted = await host.boot();
    await restarted.start();
    const restartedAggregates = await captureAggregates(restarted);
    const costIndex = await captureCostIndex(run, host.dataRoot);
    return {
      host,
      stores,
      aggregates,
      restartedAggregates,
      costIndex,
      auditEntries,
    };
  } catch (error) {
    await disposeAll(host);
    throw error;
  }
}

it('observability:refresh-usage projects OpenCode quota outcomes without persisting account facts', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  try {
    await host.boot();
    const service = host.incarnations[0]?.service;
    if (!service) throw new Error('Observability service did not boot');
    const ready: OpenCodeAccountSnapshot = {
      status: 'ready',
      updatedAt: '2026-11-07T12:00:00.000Z',
      providers: [
        {
          id: 'opencode-go',
          name: 'OpenCode Go',
          accounts: [
            {
              label: 'Volatile fixture account',
              method: 'key',
              selected: true,
              needsSignIn: false,
              usage: {
                status: 'ready',
                plan: 'OpenCode Go',
                checkedAt: '2026-11-07T12:00:00.000Z',
                windows: [
                  {
                    id: 'rolling',
                    percent: 25,
                    resetsAt: '2026-11-08T00:00:00.000Z',
                  },
                  {
                    id: 'weekly',
                    percent: 5,
                    resetsAt: '2026-11-12T00:00:00.000Z',
                  },
                  {
                    id: 'monthly',
                    percent: 70,
                    resetsAt: '2026-12-01T00:00:00.000Z',
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    mockRefreshOpenCodeAccounts.mockImplementationOnce(() => {
      mockOpenCodeAccounts = ready;
      return Promise.resolve();
    });
    expect(service.loadSnapshot().usage.openCodeAccounts).toBeUndefined();
    expect(mockRefreshOpenCodeAccounts).not.toHaveBeenCalled();
    await service.refreshProviderUsage('opencode');
    expect(mockRefreshOpenCodeAccounts).toHaveBeenCalledTimes(1);
    expect(service.loadSnapshot().usage.openCodeAccounts).toEqual(ready);
    await service.flush();
    const stored = await readFile(
      join(host.dataRoot, 'agent-observability', 'snapshot.json'),
      'utf8',
    );
    expect(stored).not.toContain('openCodeAccounts');
    expect(stored).not.toContain('Volatile fixture account');
    const failed: OpenCodeAccountSnapshot = {
      status: 'unavailable',
      updatedAt: '2026-11-07T12:01:00.000Z',
      providers: [],
    };
    mockRefreshOpenCodeAccounts.mockImplementationOnce(() => {
      mockOpenCodeAccounts = failed;
      return Promise.resolve();
    });
    await service.refreshProviderUsage('opencode');
    expect(service.loadSnapshot().usage.openCodeAccounts).toEqual(failed);
    expect(JSON.stringify(service.loadSnapshot())).not.toContain(
      'Volatile fixture account',
    );
  } finally {
    await disposeAll(host);
    mockOpenCodeAccounts = undefined;
    mockRefreshOpenCodeAccounts.mockReset();
    restoreGoldenEnvironment(setCurrentService);
  }
});

// The Antigravity plan label lives only in memory and is written by a native
// model discovery, so after a restart nothing re-reads it until a Usage
// surface asks: the explicit refresh must run that read.
it('observability:refresh-usage reads the Antigravity account a restart left empty', async () => {
  useGoldenTimers();
  mockAntigravityEnabled = true;
  const host = createDesktopHost(setCurrentService);
  try {
    await host.boot();
    const service = host.incarnations[0]?.service;
    if (!service) throw new Error('Observability service did not boot');
    const ready: AntigravityAccountSnapshot = {
      status: 'ready',
      updatedAt: '2026-11-07T12:00:00.000Z',
      planLabel: 'Google AI Pro',
    };
    mockRefreshAntigravityAccount.mockImplementationOnce(() => {
      mockAntigravityAccount = ready;
      return Promise.resolve();
    });
    expect(service.loadSnapshot().usage.antigravityAccount).toBeUndefined();
    await service.refreshProviderUsage('antigravity');
    expect(mockRefreshAntigravityAccount).toHaveBeenCalledTimes(1);
    expect(service.loadSnapshot().usage.antigravityAccount).toEqual(ready);
    await service.flush();
    const stored = await readFile(
      join(host.dataRoot, 'agent-observability', 'snapshot.json'),
      'utf8',
    );
    expect(stored).not.toContain('antigravityAccount');

    // Off the rollout the read never reaches Google.
    mockAntigravityEnabled = false;
    mockRefreshAntigravityAccount.mockClear();
    await service.refreshProviderUsage('antigravity');
    expect(mockRefreshAntigravityAccount).not.toHaveBeenCalled();
    expect(service.loadSnapshot().usage.antigravityAccount).toBeUndefined();
  } finally {
    await disposeAll(host);
    mockAntigravityEnabled = false;
    mockAntigravityAccount = undefined;
    mockRefreshAntigravityAccount.mockReset();
    restoreGoldenEnvironment(setCurrentService);
  }
});

describe.each(GOLDEN_SCENARIOS.map((scenario) => [scenario.name, scenario]))(
  'observability golden: %s',
  (_name, scenario) => {
    let captured: CapturedScenario;

    beforeAll(async () => {
      useGoldenTimers();
      captured = await captureScenario(scenario);
    });

    afterAll(async () => {
      try {
        await disposeAll(captured?.host);
      } finally {
        restoreGoldenEnvironment(setCurrentService);
      }
    });

    it('stores the golden records', () => {
      expect(captured.stores).toMatchSnapshot();
    });

    it('serves the golden aggregates', () => {
      expect(
        renderGolden(captured.aggregates, captured.host.dataRoot),
      ).toMatchSnapshot();
    });

    it('builds the golden cost index', () => {
      expect(
        renderGolden(captured.costIndex.views, captured.host.dataRoot),
      ).toMatchSnapshot();
    });

    // Differential: what a fresh process serves from the stores alone,
    // against what the live process served. Today's divergences are part of
    // the golden; an empty list means the reads agree.
    it('serves the golden differences after a restart', () => {
      expect(
        diffGolden(captured.aggregates, captured.restartedAggregates),
      ).toMatchSnapshot();
    });

    it('totals each cost scope as the sum of its classified records', () => {
      const classified = captured.auditEntries.map((entry) => ({
        entry,
        record: classifyAuditEntry(entry),
      }));
      expect(captured.costIndex.scopeViews.size).toBeGreaterThan(0);
      for (const [key, view] of Array.from(
        captured.costIndex.scopeViews.entries(),
      )) {
        if (view.status !== 'ok') throw new Error(`No view for ${key}`);
        const records = classified
          .filter(
            ({ entry }) => `${entry.projectId}/${entry.worktreeId}` === key,
          )
          .map(({ record }) => record)
          .filter((record) => record !== null);
        const sum = (pick: (record: CostTurnRecord) => number): number =>
          records.reduce((total, record) => total + pick(record), 0);
        expect(view.value.totals.usd).toBeCloseTo(
          sum((record) => record.costUsd ?? 0),
          6,
        );
        expect(view.value.totals.tokens).toEqual({
          input: sum((record) => record.tokens.input),
          output: sum((record) => record.tokens.output),
          cacheReadInputTokens: sum(
            (record) => record.tokens.cacheReadInputTokens,
          ),
          cacheCreationInputTokens: sum(
            (record) => record.tokens.cacheCreationInputTokens,
          ),
          reasoningOutputTokens: sum(
            (record) => record.tokens.reasoningOutputTokens,
          ),
        });
      }
    });
  },
);

describe('observability golden: pipeline output chunking', () => {
  const captures: string[] = [];
  const hosts: DesktopHost[] = [];

  beforeAll(async () => {
    useGoldenTimers();
    for (const chunking of ['whole', 'per-character', 'crlf-split'] as const) {
      const host = createDesktopHost(setCurrentService);
      hosts.push(host);
      await runGoldenScenario(host, CHUNKING_SCENARIO, chunking);
      captures.push(await captureStores(host.dataRoot));
    }
  });

  afterAll(async () => {
    for (const host of hosts) await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  });

  it('stores the same records however pipeline output is chunked', () => {
    expect(captures).toHaveLength(3);
    expect(captures[1]).toBe(captures[0]);
    expect(captures[2]).toBe(captures[0]);
  });
});

// Every boot loads its own module graph, and each scenario's host stays
// referenced until the file ends. A disposed host that kept its incarnations
// held every graph the file loaded, which ran a CI Jest worker out of heap.
describe('observability golden: disposed hosts', () => {
  const RELEASE_ROUNDS = 20;
  const isGc = (value: unknown): value is () => void =>
    typeof value === 'function';

  /**
   * Boots and disposes a host in its own frame, so only the host and the weak
   * references outlive it: one to each incarnation's service and one to a
   * module from its isolated graph.
   */
  async function bootAndDispose(
    boots: number,
  ): Promise<{ host: DesktopHost; booted: WeakRef<object>[] }> {
    useGoldenTimers();
    try {
      const host = createDesktopHost(setCurrentService);
      const booted: WeakRef<object>[] = [];
      try {
        for (let boot = 0; boot < boots; boot += 1) {
          const ingest = await host.boot();
          await ingest.start();
          const incarnation = host.incarnations.at(-1);
          if (!incarnation) throw new Error('Expected a booted incarnation');
          booted.push(
            new WeakRef(incarnation.service),
            new WeakRef(incarnation.attribution),
          );
        }
      } finally {
        await disposeAll(host);
      }
      return { host, booted };
    } finally {
      restoreGoldenEnvironment(setCurrentService);
    }
  }

  it('releases every incarnation the host booted', async () => {
    const { host, booted } = await bootAndDispose(2);
    // Let the job that created the references end so it holds nothing.
    await new Promise<void>((resolve) => setImmediate(resolve));
    setFlagsFromString('--expose-gc');
    const gc: unknown = runInNewContext('gc');
    if (!isGc(gc)) throw new Error('Expected V8 to expose gc');
    const live = (): boolean[] =>
      booted.map((ref) => ref.deref() !== undefined);
    gc();
    for (
      let round = 0;
      round < RELEASE_ROUNDS && live().includes(true);
      round += 1
    ) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
      gc();
    }
    expect(live()).toEqual([false, false, false, false]);
    // The host stays referenced to here, as a scenario's capture is.
    expect(host.incarnations).toHaveLength(0);
  });
});

it('keeps a moved Crashpad dump eligible for the next sweep', async () => {
  const root = await mkdtemp(join(tmpdir(), 'canopy-crash-move-'));
  try {
    const pending = join(root, 'pending');
    const completed = join(root, 'completed');
    await mkdir(pending);
    await mkdir(completed);
    const listed = join(pending, 'report.dmp');
    const moved = join(completed, 'report.dmp');
    await writeFile(listed, 'fixture');
    const { mtimeMs } = await stat(listed);
    const first = await sweepCrashDumps({
      crashDumpsDir: root,
      fs: {
        ...nodeCrashDumpSweepFs,
        lstat: async (path) => {
          if (path === listed) await rename(path, moved);
          return nodeCrashDumpSweepFs.lstat(path);
        },
      },
    });
    expect(first).toMatchObject({ listed: 1, errors: 0, complete: false });
    const kept = jest.fn();
    const next = await sweepCrashDumps({ crashDumpsDir: root, onKept: kept });
    expect(next).toMatchObject({ listed: 1, errors: 0, complete: true });
    expect(kept).toHaveBeenCalledWith(moved, mtimeMs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps a Crashpad dump eligible when it completes after enumeration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'canopy-crash-finalizing-'));
  try {
    const staging = join(root, 'new');
    const completed = join(root, 'completed');
    await mkdir(staging);
    await mkdir(completed);
    const pending = join(staging, 'finishing.dmp');
    const moved = join(completed, 'finishing.dmp');
    await writeFile(pending, 'pending fixture');
    await writeFile(join(completed, 'visible.dmp'), 'retained fixture');
    const { mtimeMs } = await stat(pending);
    const first = await sweepCrashDumps({
      crashDumpsDir: root,
      fs: {
        ...nodeCrashDumpSweepFs,
        readdir: async (path, options) => {
          const entries = await nodeCrashDumpSweepFs.readdir(path, options);
          if (path === completed) await rename(pending, moved);
          return entries;
        },
      },
    });
    expect(first).toMatchObject({ listed: 1, kept: 1, complete: false });
    const kept = jest.fn();
    const next = await sweepCrashDumps({ crashDumpsDir: root, onKept: kept });
    expect(next).toMatchObject({ listed: 2, complete: true });
    expect(kept).toHaveBeenCalledWith(moved, mtimeMs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('enforces local Crashpad retention across launches with reporting blocked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'canopy-crash-retention-'));
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  let acknowledged: ReadonlySet<string> = new Set();
  const receipts = {
    read: jest.fn(
      (): Promise<ReadonlySet<string>> => Promise.resolve(acknowledged),
    ),
    save: jest.fn((ids: ReadonlySet<string>): void => {
      acknowledged = ids;
    }),
  };
  const report = jest
    .fn<Promise<boolean>, [readonly string[], (name: string) => void]>()
    .mockResolvedValue(true);
  let policy: 'allow' | 'deny' | 'unavailable' = 'deny';
  const launch = (): Promise<unknown> =>
    sweepStartupCrashDumps({
      crashDumpsDir: root,
      policy: () => policy,
      receipts,
      report,
    });
  const addDump = async (name: string, age: number): Promise<void> => {
    const path = join(root, name);
    await writeFile(path, 'local crash fixture');
    const time = new Date(now - age);
    await utimes(path, time, time);
  };

  try {
    await addDump('expired.dmp', 31 * day);
    await addDump('kept.dmp', 29 * day);
    await launch();
    expect(await readdir(root)).toEqual(['kept.dmp']);

    const newest = Array.from(
      { length: 20 },
      (_, index) => `recent-${String(index).padStart(2, '0')}.dmp`,
    );
    await Promise.all(
      newest.map((name, index) => addDump(name, day + index * 1_000)),
    );
    policy = 'unavailable';
    await launch();
    expect((await readdir(root)).sort()).toEqual(newest);

    await addDump('oldest-recent.dmp', 3 * day);
    policy = 'allow';
    receipts.read.mockRejectedValueOnce(new Error('Unreadable receipts'));
    await launch();
    expect((await readdir(root)).sort()).toEqual(newest);
    expect(report).not.toHaveBeenCalled();
    expect(receipts.save).not.toHaveBeenCalled();

    report.mockImplementationOnce((_paths, delivered): Promise<boolean> => {
      delivered('recent-00.dmp');
      return Promise.resolve(true);
    });
    await launch();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      newest.map((name) => join(root, name)),
      expect.any(Function),
    );
    expect(receipts.save).toHaveBeenCalledWith(new Set(['recent-00.dmp']));
    await launch();
    expect(report).toHaveBeenLastCalledWith(
      newest.slice(1).map((name) => join(root, name)),
      expect.any(Function),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe('observability Agent and model identity', () => {
  const agentId = 'agent_model_reviewer';
  const model = GOLDEN_CODEX_MODEL;
  const route = `${agentId}@${model}`;

  beforeEach(() => useGoldenTimers());
  afterEach(() => restoreGoldenEnvironment(setCurrentService));

  it.each([
    { selected: route, runtime: route },
    { selected: route, runtime: model },
    { selected: agentId, runtime: model },
  ])(
    'stores and serves $selected on $runtime separately, with real-model usage and cost rollups after restart',
    async ({ selected, runtime }) => {
      const captured = await captureScenario({
        name: 'Agent on an overridden model',
        run: async (context) => {
          context.ingest.startChatTurn(
            chatStart('agent-chat', 'codex', {
              model: runtime,
              requestedModel: selected,
            }),
          );
          for (const event of codexTurnEvents({
            threadId: 'agent-thread',
            turnId: 'agent-turn',
            input: 100,
            cachedInput: 20,
            output: 10,
            reasoning: 2,
          })) {
            context.ingest.observeChatEvent(
              PROJECT,
              WORKTREE,
              'agent-chat',
              codexChatEvent(event),
            );
          }
          context.host.advanceClock(1_000);
          context.ingest.completeChatTurn(
            PROJECT,
            WORKTREE,
            'agent-chat',
            'success',
          );
          await context.settle();
          context.host.advanceClock(1);
        },
      });
      try {
        expect(captured.auditEntries).toHaveLength(1);
        const entry = captured.auditEntries[0];
        expect(entry).toMatchObject({
          agentId,
          model,
          requestedModel: selected,
        });
        expect(ObservabilityAuditEntrySchema.parse(entry)).toMatchObject({
          agentId,
          model,
        });
        expect(entry && classifyAuditEntry(entry)).toMatchObject({
          agentId,
          model,
        });
        expect(captured.stores).toContain(`"agentId": "${agentId}"`);
        const usageLines = await readFile(
          join(
            captured.host.dataRoot,
            'agent-observability',
            'usage-events',
            '2026-10-20.jsonl',
          ),
          'utf8',
        );
        expect(
          usageLines
            .trim()
            .split('\n')
            .map((line): unknown => JSON.parse(line)),
        ).toEqual([
          expect.objectContaining({
            type: 'chat_turn_started',
            agentId,
            model,
          }),
          expect.objectContaining({
            type: 'chat_turn_completed',
            agentId,
            model,
          }),
        ]);
        const restarted = captured.host.incarnations.at(-1)?.service;
        if (!restarted) throw new Error('Expected a restarted service');
        expect((await restarted.loadHistory({})).entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ agentId, model })]),
        );
        for (const search of [agentId, selected.toUpperCase(), model]) {
          expect((await restarted.loadHistory({ search })).entries).toEqual([
            expect.objectContaining({ agentId, model }),
          ]);
        }
        expect(
          (await restarted.loadHistory({ search: 'agent_model_unrelated' }))
            .entries,
        ).toEqual([]);
        const view = await restarted.loadUsageMetricsView({
          tab: 'cost',
          metric: 'cost_total_usd',
          groupBy: 'model',
          window: { kind: 'allTime' },
        });
        expect(view.rows).toHaveLength(1);
        expect(view.rows[0]?.key).toBe(model);
        expect(captured.costIndex.scopeViews.size).toBeGreaterThan(0);
        for (const result of captured.costIndex.scopeViews.values()) {
          if (result.status !== 'ok') throw new Error('Expected a cost view');
          expect(result.value.chats.flatMap((chat) => chat.models)).toEqual([
            model,
          ]);
        }
      } finally {
        await disposeAll(captured.host);
      }
    },
  );

  it.each([route, agentId])(
    'finds historical Agent selection %s loaded from disk',
    async (legacyModel) => {
      const host = createDesktopHost(setCurrentService);
      try {
        host.setClock(GOLDEN_START_TIME);
        const auditDir = join(host.dataRoot, 'agent-observability', 'audit');
        await mkdir(auditDir, { recursive: true });
        const legacyEntry: AgentAuditEntry = {
          ...helperEntry({
            taskKey: 'legacy-agent-turn',
            eventType: 'worktree_chat',
            provider: 'codex',
            model: legacyModel,
            label: 'Historical turn',
            startedAt: GOLDEN_START_TIME,
          }),
          status: 'success',
          completedAt: GOLDEN_START_TIME,
        };
        await writeFile(
          join(auditDir, '2026-10-20.jsonl'),
          `${JSON.stringify(legacyEntry)}\n`,
        );
        const restarted = await host.boot();
        await restarted.start();
        for (const search of [
          agentId.toUpperCase(),
          legacyModel.toUpperCase(),
        ]) {
          expect((await restarted.loadHistory({ search })).entries).toEqual([
            expect.objectContaining({
              id: legacyEntry.id,
              agentId,
              model: legacyModel === route ? model : undefined,
            }),
          ]);
        }
        if (legacyModel === route) {
          expect(
            (await restarted.loadHistory({ search: model })).entries,
          ).toEqual([
            expect.objectContaining({ requestedModel: route, model }),
          ]);
        }
      } finally {
        await disposeAll(host);
      }
    },
  );

  it('keeps a delegation Agent when its route already names a real runtime model', async () => {
    const captured = await captureScenario({
      name: 'Agent delegation',
      run: async (context) => {
        context.ingest.startChatTurn(chatStart('parent', 'claude'));
        const event = delegationEvent({
          delegationId: 'agent-delegation',
          parentTurnId: 'parent-turn',
          status: 'completed',
          sequence: 1,
          createdAt: Date.parse(GOLDEN_START_TIME),
          itemTimes: [],
          usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.01 },
        });
        if (
          !isRecord(event.delegation) ||
          !isRecord(event.delegation.snapshot)
        ) {
          throw new Error('Expected a delegation fixture');
        }
        const snapshot = event.delegation.snapshot;
        if (!isRecord(snapshot.routeSnapshot)) {
          throw new Error('Expected a route snapshot');
        }
        snapshot.routeSnapshot = {
          ...snapshot.routeSnapshot,
          selectedModelId: route,
          runtimeModelId: model,
        };
        context.ingest.observeChatEvent(PROJECT, WORKTREE, 'parent', event);
        context.ingest.completeChatTurn(PROJECT, WORKTREE, 'parent', 'success');
        await context.settle();
      },
    });
    try {
      const entry = captured.auditEntries.find(
        (candidate) => candidate.eventType === 'managed_delegation',
      );
      expect(entry).toMatchObject({ agentId, model });
      expect(entry && classifyAuditEntry(entry)).toMatchObject({
        agentId,
        model,
      });
    } finally {
      await disposeAll(captured.host);
    }
  });

  it('projects alias metadata for current, retried and iterated steps without losing fast mode', async () => {
    const host = createDesktopHost(setCurrentService);
    try {
      const ingest = await host.boot();
      await ingest.start();
      const step = {
        ...agentStep({
          provider: 'codex',
          harness: 'codex',
          model: 'review-alias',
          startedAt: GOLDEN_START_TIME,
          status: 'success',
        }),
        agent_runtime_model: model,
        agent_model_config: { agentId, baseModel: model, fastMode: true },
      };
      const state = pipelineState({
        id: 'agent-run',
        status: 'success',
        startedAt: GOLDEN_START_TIME,
        jobs: {
          review: {
            ...job('success', { current: step }),
            retry_count: 1,
            iteration_count: 1,
            iteration_history: [
              { iteration: 0, status: 'success', steps: { iteration: step } },
            ],
            retry_history: [
              {
                attempt: 0,
                status: 'success',
                steps: { retry: step },
                iteration_history: [
                  {
                    iteration: 0,
                    status: 'success',
                    steps: { retryIteration: step },
                  },
                ],
              },
            ],
          },
        },
      });
      state.model_config = { thinkingLevel: 'high', fastMode: false };
      ingest.syncPipelineExecutionState(state);
      await ingest.flush();
      await ingest.flush();
      const entries = (await ingest.loadHistory({})).entries;
      expect(entries).toHaveLength(4);
      for (const entry of entries) {
        expect(entry).toMatchObject({
          agentId,
          model,
          serviceTier: 'priority',
        });
      }
    } finally {
      await disposeAll(host);
    }
  });
});

test('Google pipeline patches and native result persist under Google attribution', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const ingest = await host.boot();
    await ingest.start();
    const state = pipelineState({
      id: 'google-run',
      status: 'running',
      startedAt: GOLDEN_START_TIME,
      jobs: {
        main: job('running', {
          prompt: agentStep({
            provider: 'antigravity',
            harness: 'antigravity',
            model: 'antigravity:gemini-3.8-flash',
            startedAt: GOLDEN_START_TIME,
          }),
        }),
      },
    });
    ingest.syncPipelineExecutionState(state);
    const events = [
      {
        type: 'system',
        subtype: 'init',
        provider: 'antigravity',
        session_id: 'google-session',
      },
      {
        type: 'canopy_assistant_patch',
        provider: 'antigravity',
        messageId: 'google-message',
        timestamp: Date.parse(GOLDEN_START_TIME),
        role: 'assistant',
        revision: 1,
        patches: [
          {
            op: 'set',
            index: 0,
            block: { type: 'text', text: 'Google answer' },
          },
          {
            op: 'set',
            index: 1,
            block: {
              type: 'tool_use',
              toolUseId: 'tool-1',
              toolName: 'read_file',
              input: 'file.txt',
              display: { toolName: 'Read', input: 'file.txt' },
            },
          },
        ],
      },
      {
        type: 'result',
        provider: 'antigravity',
        is_error: false,
        session_id: 'google-session',
        result: 'Google answer',
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          reasoning_tokens: 10,
          cache_read_input_tokens: 3,
        },
      },
    ];
    for (const event of events)
      ingest.observePipelineOutput({
        executionId: state.id,
        jobId: 'main',
        stepId: 'prompt',
        attempt: 0,
        data: JSON.stringify(event) + '\n',
      });
    state.jobs.main.steps.prompt.status = 'success';
    state.jobs.main.status = 'success';
    state.status = 'success';
    ingest.syncPipelineExecutionState(state);
    await ingest.flush();
    const entries = (await ingest.loadHistory({})).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: 'antigravity',
      executionHarness: 'antigravity',
      sdkSessionId: 'google-session',
      messageCount: 1,
      assistantMessageCount: 1,
      toolUseCount: 1,
      tokens: {
        input: 100,
        output: 20,
        reasoningOutputTokens: 10,
        cacheReadInputTokens: 3,
      },
    });
    expect(entries[0].totalCostUsd).toBeUndefined();
    const stores = await captureStores(host.dataRoot);
    expect(JSON.stringify(stores)).toContain('Google answer');
    const reboot = await host.boot();
    await reboot.start();
    expect((await reboot.loadHistory({})).entries[0]).toMatchObject({
      provider: 'antigravity',
      toolUseCount: 1,
      tokens: { input: 100, output: 20 },
    });
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

it('reloads local-memory injection and holdout anchors for newly supported providers', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer did not boot');
    await writer.start();
    for (const provider of ['antigravity', 'copilot'] as const) {
      for (const holdout of [false, true]) {
        const chatId = `${provider}-memory-${holdout}`;
        writer.startChatTurn({
          ...chatStart(chatId, provider),
          injectedPrompts: [
            {
              kind: 'local_memory',
              provider,
              applicationCondition: holdout
                ? 'local_memory_withheld_for_turn'
                : 'local_memory_enabled_for_turn',
              text: holdout ? '' : 'Delivered local recall',
            },
          ],
        });
        writer.observeChatEvent(PROJECT, WORKTREE, chatId, {
          type: 'system',
          subtype: 'init',
          provider,
          session_id: chatId,
        });
        writer.completeChatTurn(PROJECT, WORKTREE, chatId, 'success');
      }
    }
    await writer.flush();
    const entries = (await writer.loadHistory({})).entries;
    expect(entries).toHaveLength(4);
    await host.boot();
    const reader = host.incarnations[1]?.service;
    if (!reader) throw new Error('Reader did not boot');
    await reader.start();
    for (const entry of entries) {
      const response = await reader.loadTranscript(entry);
      expect(response.type).toBe('success');
      if (response.type !== 'success')
        throw new Error('Transcript unavailable');
      const holdout = entry.chatId?.endsWith('-true') === true;
      expect(response.injectedPrompts).toEqual([
        {
          kind: 'local_memory',
          provider: entry.provider,
          applicationCondition: holdout
            ? 'local_memory_withheld_for_turn'
            : 'local_memory_enabled_for_turn',
          text: holdout ? '' : 'Delivered local recall',
        },
      ]);
    }
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// CAN-7305: a workflow step that pauses on the Claude limit and resumes on AI
// Credits bills each attempt on its own route, and every step's latest record
// bills the way its outputs say it ran.
describe('observability golden: mixed-source run with a resumed step (CAN-7305)', () => {
  const executionId = 'exec-mixed-source';
  const startMs = Date.parse(GOLDEN_START_TIME);
  const isoAt = (offsetMs: number): string =>
    new Date(startMs + offsetMs).toISOString();
  const minute = 60_000;
  const credits = { canopy_ai_credits_routed: 'true' };
  const gateway = {
    canopy_model_gateway_routed: 'true',
    canopy_ai_credits_routed: 'true',
  };
  const routeBasis = {
    ai_credits: 'ai_credits',
    model_gateway: 'org_gateway',
    account_proxy: 'account_proxy',
  } as const;

  beforeEach(() => useGoldenTimers());
  afterEach(() => restoreGoldenEnvironment(setCurrentService));

  function claude(
    options: Omit<Parameters<typeof agentStep>[0], 'provider' | 'model'>,
  ): StepResult {
    return agentStep({ provider: 'claude', model: CLAUDE_MODEL, ...options });
  }

  function runState(
    steps: Record<string, StepResult>,
    done = false,
  ): ReturnType<typeof pipelineState> {
    return pipelineState({
      id: executionId,
      status: done ? 'success' : 'running',
      startedAt: isoAt(0),
      ...(done ? { completedAt: isoAt(20 * minute) } : {}),
      jobs: { build: job(done ? 'success' : 'running', steps) },
    });
  }

  function claudeOutput(
    context: Parameters<GoldenScenario['run']>[0],
    stepId: string,
    sessionId: string,
    costUsd: number,
    recovery?: number,
  ): void {
    context.pipelineOutput({
      executionId,
      jobId: 'build',
      stepId,
      attempt: 0,
      ...(recovery === undefined ? {} : { recovery }),
      data: jsonl([
        claudeResult({
          sessionId,
          input: 1_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          runningCostUsd: costUsd,
        }),
      ]),
    });
  }

  it('records the paused attempt and the resumed attempt on their own routes, and totals the run by basis', async () => {
    const codex = (status?: StepResult['status']): StepResult =>
      agentStep({
        provider: 'codex',
        harness: 'codex',
        model: GOLDEN_CODEX_MODEL,
        startedAt: isoAt(0),
        ...(status ? { status, completedAt: isoAt(2 * minute) } : {}),
      });
    const local = (status?: StepResult['status']): StepResult =>
      agentStep({
        provider: 'ollama',
        model: 'llama3',
        startedAt: isoAt(0),
        ...(status ? { status, completedAt: isoAt(2 * minute) } : {}),
      });
    const finished = (outputs: Record<string, string> = {}): StepResult =>
      claude({
        startedAt: isoAt(0),
        status: 'success',
        completedAt: isoAt(2 * minute),
        outputs,
      });
    const settledSteps = {
      native: finished(),
      gateway: finished(gateway),
      local: local('success'),
      'api-key': codex('success'),
    };
    const captured = await captureScenario({
      name: 'Mixed-source run with a resumed step',
      run: async (context) => {
        context.host.setClock(isoAt(0));
        context.ingest.syncPipelineExecutionState(
          runState({
            native: claude({ startedAt: isoAt(0) }),
            resumed: claude({ startedAt: isoAt(0) }),
            gateway: claude({ startedAt: isoAt(0) }),
            local: local(),
            'api-key': codex(),
          }),
        );
        claudeOutput(context, 'native', 'session-native', 0.05);
        claudeOutput(context, 'resumed', 'session-paused', 0.1);
        claudeOutput(context, 'gateway', 'session-gateway', 0.2);
        claudeOutput(context, 'local', 'session-local', 0.3);
        context.pipelineOutput({
          executionId,
          jobId: 'build',
          stepId: 'api-key',
          attempt: 0,
          data: jsonl(
            codexTurnEvents({
              threadId: 'thread-api-key',
              turnId: 'turn-api-key',
              input: 900,
              cachedInput: 0,
              output: 90,
              reasoning: 0,
            }),
          ),
        });
        context.host.setClock(isoAt(2 * minute));
        // The resumed step pauses on the limit; the rest finish.
        const paused = (recoveryCount?: number): StepResult =>
          claude({
            startedAt: isoAt(0),
            status: 'paused',
            ...(recoveryCount === undefined ? {} : { recoveryCount }),
          });
        context.ingest.syncPipelineExecutionState(
          runState({ ...settledSteps, resumed: paused() }),
        );
        await context.shutdownAndRestart();
        // The resume raises the recovery number while the step is paused.
        context.host.setClock(isoAt(10 * minute));
        context.ingest.syncPipelineExecutionState(
          runState({ ...settledSteps, resumed: paused(1) }),
        );
        context.ingest.syncPipelineExecutionState(
          runState({
            ...settledSteps,
            resumed: claude({
              startedAt: isoAt(10 * minute),
              recoveryCount: 1,
            }),
          }),
        );
        // A resume continues the paused session, whose running total
        // includes the paused attempt's 0.10.
        claudeOutput(context, 'resumed', 'session-paused', 0.35, 1);
        context.host.setClock(isoAt(12 * minute));
        context.ingest.syncPipelineExecutionState(
          runState(
            {
              ...settledSteps,
              resumed: claude({
                startedAt: isoAt(10 * minute),
                recoveryCount: 1,
                status: 'success',
                completedAt: isoAt(12 * minute),
                outputs: credits,
              }),
            },
            true,
          ),
        );
        await context.settle();
      },
    });
    try {
      const view =
        captured.costIndex.views[`${PROJECT}/${WORKTREE}/run/${executionId}`];
      if (!isRecord(view) || view.status !== 'ok' || !isRecord(view.value)) {
        throw new Error('Expected a run cost view');
      }
      const run = PipelineRunCostViewSchema.parse(view.value);
      const steps: readonly {
        stepId: string;
        outputs: Record<string, string>;
        basis: string;
      }[] = [
        { stepId: 'native', outputs: {}, basis: 'subscription' },
        { stepId: 'resumed', outputs: credits, basis: 'ai_credits' },
        { stepId: 'gateway', outputs: gateway, basis: 'org_gateway' },
        { stepId: 'local', outputs: {}, basis: 'local' },
        { stepId: 'api-key', outputs: {}, basis: 'api_key' },
      ];

      // The resumed step: two records, each attempt on its own route.
      const resumed = captured.auditEntries
        .filter((entry) => entry.stepId === 'resumed')
        .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
      expect(resumed).toEqual([
        expect.objectContaining({
          billingBasis: 'subscription',
          status: 'interrupted',
          totalCostUsd: 0.1,
        }),
        expect.objectContaining({
          recovery: 1,
          billingBasis: 'ai_credits',
          status: 'success',
          totalCostUsd: 0.25,
        }),
      ]);
      expect(resumed[1]?.id).toContain('/resumed/0/r1:');
      expect(resumed[0]?.id).not.toContain('/r1');
      for (const entry of resumed) {
        expect(ObservabilityAuditEntrySchema.parse(entry)).toMatchObject({
          stepId: 'resumed',
        });
      }
      const resumedRow = run.steps.find((step) => step.stepId === 'resumed');
      expect(resumedRow?.attemptCount).toBe(2);
      // Never 100% Subscription once the resumed attempt ran on AI Credits.
      expect(resumedRow?.totals.byBilling.ai_credits).toBeCloseTo(0.25, 6);
      expect(resumedRow?.totals.byBilling.subscription).toBeCloseTo(0.1, 6);
      expect(run.run.agentStepCount).toBe(5);

      // Every step's latest record bills the way its outputs say it ran.
      for (const { stepId, outputs, basis } of steps) {
        const latest = captured.auditEntries
          .filter((entry) => entry.stepId === stepId)
          .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
          .at(0);
        const route = stepBillingRoute(outputs);
        if (route !== undefined) expect(routeBasis[route]).toBe(basis);
        expect([stepId, latest?.billingBasis]).toEqual([stepId, basis]);
      }

      // The gateway step is unpriced and still named; the split sums to the
      // overall unpriced count, and the run total to its per-basis amounts.
      const totals = run.run.totals;
      expect(totals.byBilling.org_gateway).toBe(0);
      expect(totals.notPricedByBilling).toEqual({ org_gateway: 1, local: 1 });
      expect(
        Object.values(totals.notPricedByBilling ?? {}).reduce(
          (sum, count) => sum + count,
          0,
        ),
      ).toBe(totals.notPricedCount);
      expect(totals.usd).toBeCloseTo(
        Object.values(totals.byBilling).reduce((sum, usd) => sum + usd, 0),
        6,
      );
      expect(totals.byBilling.subscription).toBeCloseTo(0.15, 6);
      expect(totals.byBilling.ai_credits).toBeCloseTo(0.25, 6);
      expect(totals.byBilling.api_key).toBeGreaterThan(0);
    } finally {
      await disposeAll(captured.host);
    }
  });
});

// Before this change all four cases create plaintext JSONL; the workflow cases
// fail at the sealed-path assertion, while the ordinary cases pin byte parity.
it.each([
  { workflow: true, helper: false },
  { workflow: true, helper: true },
  { workflow: false, helper: false },
  { workflow: false, helper: true },
])(
  'keeps workflow=$workflow helper=$helper audit transcript bytes private and viewer-readable',
  async ({ workflow, helper }) => {
    useGoldenTimers();
    const host = createDesktopHost(setCurrentService);
    host.setClock(GOLDEN_START_TIME);
    const secret = 'audit-secret-prompt-tool-output-01e1';
    try {
      mockWorkflowVault = createWorkflowSealedStorage({
        keysFilePath: join(host.dataRoot, 'test-vault.bin'),
        encryption: {
          assertCanRead: (): void => undefined,
          assertCanWrite: (): void => undefined,
          encrypt: (text): Buffer => Buffer.from(text, 'utf8'),
          decrypt: (bytes): string => bytes.toString('utf8'),
        },
      });
      await host.boot();
      const writer = host.incarnations[0]?.service;
      if (!writer) throw new Error('Writer missing');
      await writer.start();
      const projectId = workflow ? PIPELINE_EDITOR_PROJECT_ID : PROJECT;
      const worktreeId = 'pipeline-editor'; // An ordinary worktree with this id is NOT sealed.
      const key = helper
        ? 'helper-sealed-title'
        : `chat:${projectId}/${worktreeId}/sealed-chat`;
      if (helper) {
        writer.startObservedTask(key, {
          ...helperEntry({
            taskKey: key,
            eventType: 'chat_summary',
            provider: 'claude',
            model: CLAUDE_MODEL,
            label: 'Title',
            startedAt: GOLDEN_START_TIME,
          }),
          projectId,
          worktreeId,
        });
        writer.seedTranscript(key, {
          provider: 'claude',
          originalText: secret,
          submittedText: secret,
          planMode: false,
        });
      } else {
        writer.startChatTurn({
          ...chatStart('sealed-chat', 'claude'),
          projectId,
          worktreeId,
          assistantMode: workflow ? 'pipeline-editor' : undefined,
          originalUserText: secret,
          submittedText: secret,
        });
      }
      const payload = {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: secret },
            { type: 'tool_use', id: 'tool', name: 'Read', input: { secret } },
          ],
        },
      };
      writer.appendTranscriptRecord(key, payload);
      await writer.flush();
      const entry = (await writer.loadHistory({})).entries.find(
        (row) => row.projectId === projectId && row.worktreeId === worktreeId,
      );
      if (!entry) throw new Error('Audit missing');
      const path = auditTranscriptPath(entry);
      const bytes = await readFile(path);
      if (workflow) {
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
        expect(bytes.includes(Buffer.from(secret, 'utf16le'))).toBe(false);
        for (const line of bytes.toString('ascii').trimEnd().split('\n'))
          expect(isWorkflowSealedEnvelope(Buffer.from(line, 'base64'))).toBe(
            true,
          );
        await expect(
          readFile(getAgentObservabilityTranscriptFilePath(entry)),
        ).rejects.toThrow();
        const identity = workflowTranscriptIdentity(entry);
        if (!identity) throw new Error('Identity missing');
        expect(await readWorkflowTranscript(identity)).toContain(secret);
        const inspect = async (directory: string): Promise<void> => {
          for (const file of await readdir(directory, {
            withFileTypes: true,
          })) {
            const source = join(directory, file.name);
            if (
              source ===
              join(
                host.dataRoot,
                'workflow-assistant-chats-v1',
                'audit-transcripts',
              )
            )
              continue;
            if (file.isDirectory()) await inspect(source);
            else if (file.isFile()) {
              const stored = await readFile(source);
              expect(stored.includes(Buffer.from(secret))).toBe(false);
              expect(stored.includes(Buffer.from(secret, 'utf16le'))).toBe(
                false,
              );
            }
          }
        };
        await inspect(host.dataRoot);
        // Only the unfinished tail is repaired; the committed prefix is unchanged.
        await appendFile(path, 'torn-tail');
        writer.appendTranscriptRecord(key, { type: 'result', result: secret });
        await writer.flush();
        expect((await readFile(path)).subarray(0, bytes.length)).toEqual(bytes);
        expect((await readFile(path)).includes(Buffer.from('torn-tail'))).toBe(
          false,
        );
      } else {
        expect(path).toBe(getAgentObservabilityTranscriptFilePath(entry));
        expect(bytes.toString('utf8')).toContain(
          JSON.stringify(payload) + '\n',
        );
      }
      expect((await writer.loadTranscript(entry)).type).toBe('success');
      if (helper) writer.finalizeObservedTask(key, 'success');
      else {
        writer.completeChatTurn(
          projectId,
          worktreeId,
          'sealed-chat',
          'success',
        );
        await writer.flush();
        await writer.appendFinalizedChatTranscriptRecord(
          projectId,
          worktreeId,
          'sealed-chat',
          { type: 'result', result: secret },
        );
      }
      await writer.flush();
      await host.boot();
      const reader = host.incarnations[1]?.service;
      if (!reader) throw new Error('Reader missing');
      await reader.start();
      expect((await reader.loadTranscript(entry)).type).toBe('success');
      if (workflow) {
        const tampered = await readFile(path);
        tampered[10] = tampered[10] === 65 ? 66 : 65;
        await writeFile(path, tampered);
        expect((await reader.loadTranscript(entry)).type).toBe('not_available');
        const identity = workflowTranscriptIdentity(entry);
        if (!identity) throw new Error('Identity missing');
        await expect(
          appendWorkflowTranscript(identity, [
            '{"type":"result","result":"after-corruption"}',
          ]),
        ).rejects.toThrow();
        expect(await readFile(path)).toEqual(tampered);
      }
      await reader.purgeWorktreeData(projectId, worktreeId);
      await expect(readFile(path)).rejects.toThrow();
      if (workflow) {
        const live: AgentAuditEntry = {
          ...entry,
          id: `${entry.id}-live`,
          status: 'running',
        };
        reader.startObservedTask('live-purge', live);
        reader.appendTranscriptRecord('live-purge', payload);
        await reader.flush();
        const livePath = auditTranscriptPath(live);
        expect((await readFile(livePath)).length).toBeGreaterThan(0);
        mockWorkflowVault = undefined;
        await reader.purgeWorktreeData(projectId, worktreeId);
        await expect(readFile(livePath)).rejects.toThrow();
      }
    } finally {
      await disposeAll(host);
      mockWorkflowVault = undefined;
      restoreGoldenEnvironment(setCurrentService);
    }
  },
);

// Unchanged code retains a plaintext record while the vault is absent; there
// is no sealed orphan to collect once its audit row is gone.
it('drops unavailable workflow audit records without starving ordinary writes, recovers and retains orphaned sealed files', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    await writer.start();
    const entry = {
      ...helperEntry({
        taskKey: 'unavailable',
        eventType: 'chat_summary',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Title',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    writer.startObservedTask('unavailable', entry);
    writer.appendTranscriptRecord('unavailable', {
      type: 'result',
      result: 'dropped-secret',
    });
    writer.startChatTurn(chatStart('ordinary-unblocked', 'claude'));
    await writer.flush();
    expect((await writer.loadTranscript(entry)).type).toBe('not_available');
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    const ordinary = (await writer.loadHistory({})).entries.find(
      (row) => row.chatId === 'ordinary-unblocked',
    );
    if (!ordinary) throw new Error('Ordinary entry missing');
    expect((await writer.loadTranscript(ordinary)).type).toBe('success');
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    writer.appendTranscriptRecord('unavailable', {
      type: 'result',
      result: 'recovered',
    });
    await writer.flush();
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    const plaintext = await readWorkflowTranscript(identity);
    expect(plaintext).toContain('recovered');
    expect(plaintext).not.toContain('dropped-secret');
    mockWorkflowVault = undefined;
    await rm(
      getAgentObservabilityAuditDayFilePath(GOLDEN_START_TIME.slice(0, 10)),
      { force: true },
    );
    await retainWorkflowTranscripts(Date.parse(GOLDEN_START_TIME) + 86400000);
    await expect(readFile(auditTranscriptPath(entry))).rejects.toThrow();
  } finally {
    await disposeAll(host);
    mockWorkflowVault = undefined;
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Before the verified-prefix cache every append re-opens every earlier frame;
// this pins linear steady-state work while cold and externally-grown tails
// still authenticate and complete corrupt lines never count as torn tails.
it('authenticates only new sealed audit frames and rechecks forgotten or shortened files', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__linear-append',
  };
  const path = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
    identity.scopeId,
    identity.auditFileId + '.cwfenc',
  );
  try {
    const vault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'linear-test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    const openFrame = jest.fn(
      (...args: Parameters<WorkflowSealedStorage['open']>) =>
        vault.open(...args),
    );
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: openFrame,
    };
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"first"}',
    ]);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"second"}',
    ]);
    expect(openFrame).toHaveBeenCalledTimes(0);
    const prefix = await readFile(path);
    const external = await vault.seal(
      'transcript',
      {
        purpose: 'workflow-audit-transcript',
        ...identity,
        offset: prefix.length,
      },
      '{"type":"result","result":"external"}',
    );
    await appendFile(path, external.toString('base64') + '\n' + 'torn');
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"fourth"}',
    ]);
    expect(openFrame).toHaveBeenCalledTimes(1);
    expect((await readFile(path)).subarray(0, prefix.length)).toEqual(prefix);
    forgetWorkflowTranscript(path);
    openFrame.mockClear();
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"fifth"}',
    ]);
    expect(openFrame).toHaveBeenCalledTimes(4);
    // A shorter file cannot inherit an old verified offset.
    await writeFile(path, prefix);
    openFrame.mockClear();
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"after-shortening"}',
    ]);
    expect(openFrame).toHaveBeenCalledTimes(2);
    const verifiedBeforeCorruption = await readFile(path);
    await appendFile(path, 'corrupt-complete-frame\n');
    const corrupt = await readFile(path);
    await expect(appendWorkflowTranscript(identity, ['{}'])).rejects.toThrow();
    expect(await readFile(path)).toEqual(corrupt);
    await retainWorkflowTranscripts(Date.parse(GOLDEN_START_TIME) + 86400000);
    await expect(readFile(path)).rejects.toThrow();
    // Retention invalidates the cached offset even if a replacement happens
    // to have exactly the earlier verified size.
    verifiedBeforeCorruption[10] =
      verifiedBeforeCorruption[10] === 65 ? 66 : 65;
    await writeFile(path, verifiedBeforeCorruption);
    await expect(appendWorkflowTranscript(identity, ['{}'])).rejects.toThrow();
  } finally {
    forgetWorkflowTranscript(path);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Removing service.ts's retainWorkflowTranscripts call leaves the expired
// orphan intact: no audit row, index row, live state or legacy sidecar exists
// for any other startup cleanup or worktree purge to discover it.
it('startup retention removes expired sealed audit orphans without a vault and preserves fresh sidecars', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const expired = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-01__retention-orphan',
  };
  const fresh = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__retention-fresh',
  };
  const pathFor = (identity: {
    scopeId: string;
    auditFileId: string;
  }): string =>
    join(
      host.dataRoot,
      'workflow-assistant-chats-v1',
      'audit-transcripts',
      identity.scopeId,
      identity.auditFileId + '.cwfenc',
    );
  try {
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'retention-test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    await appendWorkflowTranscript(expired, [
      '{"type":"result","result":"expired"}',
    ]);
    await appendWorkflowTranscript(fresh, [
      '{"type":"result","result":"fresh"}',
    ]);
    const expiredBytes = await readFile(pathFor(expired));
    const freshBytes = await readFile(pathFor(fresh));
    expect(expiredBytes.length).toBeGreaterThan(0);
    expect(freshBytes.length).toBeGreaterThan(0);
    // The golden host sets seven-day retention. Await start(), which awaits
    // pruneOldDayFiles; do not invoke retainWorkflowTranscripts directly.
    mockWorkflowVault = undefined;
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Retention reader missing');
    await reader.start();
    await expect(readFile(pathFor(expired))).rejects.toThrow();
    expect(await readFile(pathFor(fresh))).toEqual(freshBytes);
  } finally {
    forgetWorkflowTranscript(pathFor(expired));
    forgetWorkflowTranscript(pathFor(fresh));
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// A running workflow row with no worktreeId made auditTranscriptPath throw
// synchronously inside startup recovery, before the retention sweep ran.
it('completes startup recovery and retention when a running workflow row has no scope', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const expired = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-01__recovery-orphan',
  };
  const expiredPath = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
    expired.scopeId,
    expired.auditFileId + '.cwfenc',
  );
  try {
    installReviewVault(host.dataRoot);
    await appendWorkflowTranscript(expired, [
      '{"type":"result","result":"expired"}',
    ]);
    const { worktreeId: _scope, ...unscoped } = {
      ...helperEntry({
        taskKey: 'unscoped-running',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      status: 'running' as const,
      hasTranscript: true,
    };
    expect(_scope).toBe('pipeline-editor');
    await mkdir(join(host.dataRoot, 'agent-observability'), {
      recursive: true,
    });
    await writeFile(
      join(host.dataRoot, 'agent-observability', 'snapshot.json'),
      JSON.stringify({ version: 1, recentEntries: [unscoped] }),
    );
    mockWorkflowVault = undefined;
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    await reader.start();
    await expect(readFile(expiredPath)).rejects.toThrow();
    expect(
      reader.loadSnapshot().recentEntries.find((row) => row.id === unscoped.id)
        ?.status,
    ).toBe('interrupted');
  } finally {
    forgetWorkflowTranscript(expiredPath);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Sealed scopes are keyed by worktree id alone, so an ordinary project's
// worktree with the same id once swept the workflow scope's sidecars.
it('sweeps a sealed scope only when purging the workflow project worktree', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const identity = {
    scopeId: 'shared-worktree-id',
    auditFileId: '2026-10-20__scope-collision',
  };
  const sealedPath = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
    identity.scopeId,
    identity.auditFileId + '.cwfenc',
  );
  try {
    installReviewVault(host.dataRoot);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"workflow-scope-survives"}',
    ]);
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    await reader.purgeWorktreeData('ordinary-project', identity.scopeId);
    await reader.purgePersistedWorktreeData(
      'ordinary-project',
      identity.scopeId,
    );
    expect(await readWorkflowTranscript(identity)).toContain(
      'workflow-scope-survives',
    );
    await reader.purgePersistedWorktreeData(
      PIPELINE_EDITOR_PROJECT_ID,
      identity.scopeId,
    );
    await expect(stat(sealedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    forgetWorkflowTranscript(sealedPath);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// A locked expired file used to abort the sweep and reject service.start().
it('startup retention tolerates a locked sealed file and still deletes other expired files', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const root = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
  );
  // A read-only scope folder makes deleting its file fail with EACCES, as a
  // lock held by another process would.
  const lockedScope = join(root, 'a-locked-scope');
  const locked = join(lockedScope, '2026-10-01__locked.cwfenc');
  const removable = join(
    root,
    'pipeline-editor',
    '2026-10-01__removable.cwfenc',
  );
  const otherScope = join(root, 'wf-other', '2026-10-01__other.cwfenc');
  try {
    for (const path of [locked, removable, otherScope])
      await mkdir(dirname(path), { recursive: true });
    await writeFile(locked, 'locked');
    await writeFile(removable, 'removable');
    await writeFile(otherScope, 'other');
    await chmod(lockedScope, 0o555);
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    await expect(reader.start()).resolves.toBeUndefined();
    expect(await readFile(locked, 'utf8')).toBe('locked');
    await expect(readFile(removable)).rejects.toThrow();
    await expect(readFile(otherScope)).rejects.toThrow();
  } finally {
    await chmod(lockedScope, 0o755).catch(() => undefined);
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// The old slash-only shape test rejected native Windows index paths.
it('accepts contained two-segment Windows sealed transcript paths and refuses escapes', () => {
  const root = win32.join(
    'C:\\Canopy',
    'workflow-assistant-chats-v1',
    'audit-transcripts',
  );
  expect(
    isSafeWorkflowTranscriptPath(
      root,
      win32.join(root, 'pipeline-editor', '2026-10-20__audit.cwfenc'),
      win32,
    ),
  ).toBe(true);
  for (const path of [
    win32.join(root, '..', 'outside.cwfenc'),
    win32.join(root, 'scope', 'nested', 'audit.cwfenc'),
    win32.join(root, 'scope', 'audit.jsonl'),
    win32.join('D:\\Other', 'scope', 'audit.cwfenc'),
  ])
    expect(isSafeWorkflowTranscriptPath(root, path, win32)).toBe(false);
});

// Legacy flags and even a legacy index cannot authenticate workflow content.
it.each(['pipeline_editor', 'chat_summary'] as const)(
  'does not read or advertise legacy-only %s transcripts and retains their cleanup',
  async (eventType) => {
    useGoldenTimers();
    const host = createDesktopHost(setCurrentService);
    host.setClock(GOLDEN_START_TIME);
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: `legacy-${eventType}`,
        eventType,
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Legacy',
        startedAt: GOLDEN_START_TIME,
      }),
      status: 'success',
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      hasTranscript: true,
    };
    const legacyPath = getAgentObservabilityTranscriptFilePath(entry);
    try {
      const auditPath = getAgentObservabilityAuditDayFilePath(
        GOLDEN_START_TIME.slice(0, 10),
      );
      await mkdir(dirname(auditPath), { recursive: true });
      await mkdir(dirname(legacyPath), { recursive: true });
      await writeFile(auditPath, JSON.stringify(entry) + '\n');
      await writeFile(
        legacyPath,
        '{"type":"result","result":"legacy-secret"}\n',
      );
      // Include a snapshot to cover startup/snapshot projection, not only history.
      await writeFile(
        join(host.dataRoot, 'agent-observability', 'snapshot.json'),
        JSON.stringify({ version: 1, recentEntries: [entry] }),
      );
      await host.boot();
      const reader = host.incarnations[0]?.service;
      if (!reader) throw new Error('Reader missing');
      await reader.start();
      expect(await reader.loadTranscript(entry)).toEqual({
        type: 'not_available',
      });
      expect(
        (await reader.loadHistory({})).entries.find(
          (row) => row.id === entry.id,
        )?.hasTranscript,
      ).toBe(false);
      expect(
        reader.loadSnapshot().recentEntries.find((row) => row.id === entry.id)
          ?.hasTranscript,
      ).toBe(false);
      const updates: boolean[] = [];
      const unsubscribe = reader.subscribe((event) => {
        if (event.type === 'entries')
          for (const row of event.entries)
            if (row.id === entry.id) updates.push(row.hasTranscript);
      });
      reader.startObservedTask('legacy-live', { ...entry, status: 'running' });
      unsubscribe();
      expect(updates).toContain(false);
      await reader.purgeWorktreeData(
        PIPELINE_EDITOR_PROJECT_ID,
        'pipeline-editor',
      );
      await expect(readFile(legacyPath)).rejects.toThrow();
      // Legacy retention remains independent of audit/index rows and the vault.
      const expired = getAgentObservabilityTranscriptFilePath({
        ...entry,
        startedAt: '2026-10-01T09:00:00.000Z',
      });
      await mkdir(dirname(expired), { recursive: true });
      await writeFile(expired, 'expired legacy secret');
      await host.boot();
      const sweeper = host.incarnations[1]?.service;
      if (!sweeper) throw new Error('Sweeper missing');
      await sweeper.start();
      await expect(readFile(expired)).rejects.toThrow();
    } finally {
      await disposeAll(host);
      restoreGoldenEnvironment(setCurrentService);
    }
  },
);

// mkdir used to happen before the sealed failure boundary, starving every
// ordinary transcript queued behind the failing workflow state.
it('drops failed sealed-directory writes without blocking ordinary transcripts or replaying dropped records', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const scope = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
    'pipeline-editor',
  );
  try {
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    await writer.start();
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'mkdir-test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    await mkdir(dirname(scope), { recursive: true });
    await writeFile(scope, 'not-a-directory');
    const workflow: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'mkdir-workflow',
        eventType: 'chat_summary',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Title',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    writer.startObservedTask('mkdir-workflow', workflow);
    writer.appendTranscriptRecord('mkdir-workflow', {
      type: 'result',
      result: 'must-be-dropped',
    });
    writer.startChatTurn(chatStart('after-failed-mkdir', 'claude'));
    await writer.flush();
    const ordinary = (await writer.loadHistory({})).entries.find(
      (row) => row.chatId === 'after-failed-mkdir',
    );
    if (!ordinary) throw new Error('Ordinary audit missing');
    expect((await writer.loadTranscript(ordinary)).type).toBe('success');
    expect((await writer.loadTranscript(workflow)).type).toBe('not_available');
    await rm(scope);
    writer.appendTranscriptRecord('mkdir-workflow', {
      type: 'result',
      result: 'recovered-after-mkdir',
    });
    await writer.flush();
    const identity = workflowTranscriptIdentity(workflow);
    if (!identity) throw new Error('Identity missing');
    const recovered = await readWorkflowTranscript(identity);
    expect(recovered).toContain('recovered-after-mkdir');
    expect(recovered).not.toContain('must-be-dropped');
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Without dual-format purge the audit-row pass deletes only the sealed path,
// leaving pre-upgrade plaintext permanently behind when no index row exists.
it.each([false, true])(
  'purges legacy workflow sidecars without an index row (live=%s)',
  async (live) => {
    useGoldenTimers();
    const host = createDesktopHost(setCurrentService);
    host.setClock(GOLDEN_START_TIME);
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'legacy-purge',
        eventType: 'chat_summary',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Title',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      status: 'success',
      hasTranscript: true,
    };
    const legacyPath = getAgentObservabilityTranscriptFilePath(entry);
    const auditPath = getAgentObservabilityAuditDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    const indexPath = getAgentObservabilityTranscriptIndexDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    try {
      await mkdir(dirname(legacyPath), { recursive: true });
      await mkdir(dirname(auditPath), { recursive: true });
      await writeFile(
        legacyPath,
        '{"type":"result","result":"legacy-purge-secret"}\n',
      );
      await writeFile(auditPath, JSON.stringify(entry) + '\n');
      await host.boot();
      const reader = host.incarnations[0]?.service;
      if (!reader) throw new Error('Reader missing');
      await reader.start();
      if (live) {
        reader.startObservedTask('legacy-purge', {
          ...entry,
          status: 'running',
        });
        await reader.flush();
        // Force the live branch to delete the legacy path, not an audit/index pass.
        await rm(auditPath, { force: true });
      }
      await rm(indexPath, { force: true });
      await expect(readFile(indexPath)).rejects.toThrow();
      if (live)
        await reader.purgeWorktreeData(
          PIPELINE_EDITOR_PROJECT_ID,
          'pipeline-editor',
        );
      else
        await reader.purgePersistedWorktreeData(
          PIPELINE_EDITOR_PROJECT_ID,
          'pipeline-editor',
        );
      await expect(readFile(legacyPath)).rejects.toThrow();
    } finally {
      await disposeAll(host);
      restoreGoldenEnvironment(setCurrentService);
    }
  },
);

// A forged plaintext index previously authorized planted workflow plaintext.
it.each([true, false])(
  'refuses planted plaintext and forged legacy provenance for a missing sealed-era sidecar (forged index=%s)',
  async (retainIndex) => {
    useGoldenTimers();
    const host = createDesktopHost(setCurrentService);
    host.setClock(GOLDEN_START_TIME);
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'forged-legacy',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    try {
      mockWorkflowVault = createWorkflowSealedStorage({
        keysFilePath: join(host.dataRoot, 'provenance-test-vault.bin'),
        encryption: {
          assertCanRead: (): void => undefined,
          assertCanWrite: (): void => undefined,
          encrypt: (text): Buffer => Buffer.from(text),
          decrypt: (bytes): string => bytes.toString('utf8'),
        },
      });
      await host.boot();
      const writer = host.incarnations[0]?.service;
      if (!writer) throw new Error('Writer missing');
      writer.startObservedTask('forged-legacy', entry);
      writer.appendTranscriptRecord('forged-legacy', {
        type: 'result',
        result: 'authentic',
      });
      writer.finalizeObservedTask('forged-legacy', 'success');
      await writer.flush();
      await rm(auditTranscriptPath(entry));
      const legacyPath = getAgentObservabilityTranscriptFilePath(entry);
      await mkdir(dirname(legacyPath), { recursive: true });
      await writeFile(legacyPath, '{"type":"result","result":"forged"}\n');
      if (retainIndex) {
        await appendFile(
          getAgentObservabilityTranscriptIndexDayFilePath(
            GOLDEN_START_TIME.slice(0, 10),
          ),
          JSON.stringify({
            version: 1,
            projectId: entry.projectId,
            worktreeId: entry.worktreeId,
            entryId: entry.id,
            eventType: entry.eventType,
            startedAt: entry.startedAt,
            transcriptPath: legacyPath,
          }) + '\n',
        );
      } else
        await rm(
          getAgentObservabilityTranscriptIndexDayFilePath(
            GOLDEN_START_TIME.slice(0, 10),
          ),
        );
      await host.boot();
      const reader = host.incarnations[1]?.service;
      if (!reader) throw new Error('Reader missing');
      expect(await reader.loadTranscript(entry)).toEqual({
        type: 'not_available',
      });
      expect(
        (await reader.loadHistory({})).entries.find(
          (row) => row.id === entry.id,
        )?.hasTranscript,
      ).toBe(false);
    } finally {
      mockWorkflowVault = undefined;
      await disposeAll(host);
      restoreGoldenEnvironment(setCurrentService);
    }
  },
);

// A rejected append previously left a visible, unaccounted prefix on disk.
// Windows opens an O_APPEND handle without the write access truncate needs,
// which broke torn-tail repair and rollback there. The repair and rollback
// goldens below run through positional writes on this same handle.
it('opens sealed transcript writers without O_APPEND and repairs a torn tail through that handle', async () => {
  expect(WORKFLOW_TRANSCRIPT_WRITE_FLAGS & fsConstants.O_APPEND).toBe(0);
  expect(WORKFLOW_TRANSCRIPT_WRITE_FLAGS & fsConstants.O_RDWR).toBe(
    fsConstants.O_RDWR,
  );
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__torn-tail-repair',
  };
  try {
    installReviewVault(host.dataRoot);
    await appendWorkflowTranscript(identity, ['{"result":"before"}']);
    const path = join(
      host.dataRoot,
      'workflow-assistant-chats-v1',
      'audit-transcripts',
      identity.scopeId,
      identity.auditFileId + '.cwfenc',
    );
    // A crash mid-write leaves an unterminated frame after the last good one.
    await appendFile(path, 'torn-partial-frame');
    forgetWorkflowTranscript(path);
    await appendWorkflowTranscript(identity, ['{"result":"after-repair"}']);
    expect(await readWorkflowTranscript(identity)).toBe(
      '{"result":"before"}\n{"result":"after-repair"}\n',
    );
    expect(await readFile(path, 'utf8')).not.toContain('torn-partial-frame');
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

it('rolls back a partially written sealed batch before accepting later appends', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__partial',
  };
  try {
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'partial-test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    await appendWorkflowTranscript(identity, ['{"result":"before"}']);
    const path = join(
      host.dataRoot,
      'workflow-assistant-chats-v1',
      'audit-transcripts',
      identity.scopeId,
      identity.auditFileId + '.cwfenc',
    );
    const before = await readFile(path);
    setWorkflowTranscriptFsForTesting({
      writeAt: async (target, contents, position): Promise<void> => {
        // Persist one whole new frame AND a torn next frame before failing.
        await target.write(
          contents.slice(0, contents.indexOf('\n') + 12),
          position,
        );
        throw new Error('Injected partial append failure');
      },
      truncate: (handle, length): Promise<void> => handle.truncate(length),
    });
    await expect(
      appendWorkflowTranscript(identity, [
        '{"result":"dropped-one"}',
        '{"result":"dropped-two"}',
      ]),
    ).rejects.toThrow('Injected partial append failure');
    expect(await readFile(path)).toEqual(before);
    setWorkflowTranscriptFsForTesting(undefined);
    await appendWorkflowTranscript(identity, ['{"result":"after"}']);
    expect(await readWorkflowTranscript(identity)).toBe(
      '{"result":"before"}\n{"result":"after"}\n',
    );
  } finally {
    setWorkflowTranscriptFsForTesting(undefined);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Unlike the seed-boundary cases, this drives the actual scheduler -> project
// title adapter -> generateChatSummary -> provider event/seed producer chain.
// Previously the helper was initialized as an ordinary plaintext sidecar.
it('seals the real pipeline editor title scheduler helper prompt and provider response', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const secret = 'production-title-helper-secret-01e1';
  const title = 'Private Workflow Title';
  // This hoisted mock is already cached by the host before isolateModules.
  // Configure its shared input rather than replacing its factory too late.
  mockTitleHelperPreferences = true;
  const mockedModules = [
    '../../lib/background-helper-queue',
    '../../services/chat-state-service',
    '../../helper-runs/helper-runs',
    '../../lib/model-policy-state',
    '../../ollama/helper-invocation',
    '../../agents/no-billing-source-refusal',
    '../../pipelines/config-paths',
    '@anthropic-ai/claude-agent-sdk',
  ];
  try {
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'scheduler-test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    await writer.start();
    let committedTitle: string | undefined;
    let providerCalls = 0;
    await jest.isolateModulesAsync(async (): Promise<void> => {
      let finishTask: () => void = (): void => undefined;
      let failTask: (error: unknown) => void = (): void => undefined;
      const finished = new Promise<void>((resolve, reject) => {
        finishTask = resolve;
        failTask = reject;
      });
      jest.doMock('../../lib/background-helper-queue', (): unknown => ({
        BACKGROUND_HELPER_PRIORITIES: { chatMetadata: 1 },
        enqueueBackgroundHelperTask: (options: {
          task: () => Promise<void>;
        }): Promise<void> => {
          const work = options.task();
          void work.then(finishTask, failTask);
          return work;
        },
      }));
      jest.doMock('../../services/chat-state-service', (): unknown => ({
        getChatStateService: (): unknown => ({
          getInitialChatTitlePrompt: (): Promise<string> =>
            Promise.resolve(secret),
          commitInitialChatTitle: (
            _scope: unknown,
            _chatId: string,
            text: string,
          ): Promise<boolean> => {
            committedTitle = text;
            return Promise.resolve(true);
          },
        }),
      }));
      jest.doMock('../../helper-runs/helper-runs', (): unknown => {
        const { inlineHelperRunsModule } = jest.requireActual<
          typeof InlineHelperRuns
        >('../../__tests__/helpers/inline-helper-runs');
        return inlineHelperRunsModule();
      });
      jest.doMock('../../lib/model-policy-state', (): unknown => ({
        isModelBlockedByStoredPolicy: (): Promise<boolean> =>
          Promise.resolve(false),
      }));
      jest.doMock('../../ollama/helper-invocation', (): unknown => ({
        resolveHelperWorkOwner: (): Promise<unknown> =>
          Promise.resolve({ kind: 'personal' }),
        resolveHelperInvocation: (): Promise<unknown> =>
          Promise.resolve({
            harness: 'claude',
            source: 'claude',
            providerType: 'claude',
            sdkModel: 'haiku',
            aiCreditsRouted: false,
          }),
      }));
      jest.doMock('../../agents/no-billing-source-refusal', (): unknown => ({
        isHelperNoBillingSourceRefusalCached: (): boolean => false,
      }));
      jest.doMock('../../pipelines/config-paths', (): unknown => ({
        getBundledClaudeBinaryPath: (): string =>
          join(host.dataRoot, 'mock-claude'),
        getBundledRgBinaryPath: (): string => join(host.dataRoot, 'mock-rg'),
        getEnhancedEnv: (): Record<string, string> => ({}),
      }));
      jest.doMock('@anthropic-ai/claude-agent-sdk', (): unknown => ({
        query: async function* (input: {
          prompt: string;
          options: { persistSession?: boolean };
        }): AsyncGenerator<unknown> {
          await Promise.resolve();
          providerCalls += 1;
          expect(input.prompt).toContain(secret);
          expect(input.options.persistSession).toBe(false);
          yield {
            type: 'result',
            subtype: 'success',
            result: title,
            usage: { input_tokens: 5, output_tokens: 3 },
          };
        },
      }));
      const { initClaudeModels } = jest.requireActual<
        typeof DesktopSharedTypes
      >('@canopy/desktop-shared/types');
      initClaudeModels([{ id: 'haiku', label: 'Haiku' }]);
      const { scheduleChatSummary } = jest.requireActual<
        typeof WorktreeChatTurn
      >('../../lib/worktree-chat-turn');
      scheduleChatSummary({
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        chatId: 'real-title-helper',
        cwd: host.dataRoot,
        getWindow: () => null,
        workOwner: Promise.resolve({ kind: 'personal' }),
      });
      await finished;
    });
    expect(providerCalls).toBe(1);
    expect(committedTitle).toBe(title);
    await writer.flush();
    const entry = (await writer.loadHistory({})).entries.find(
      (row) =>
        row.chatId === 'real-title-helper' && row.eventType === 'chat_summary',
    );
    if (!entry) throw new Error('Scheduled helper audit missing');
    const identity = workflowTranscriptIdentity(entry);
    if (!identity)
      throw new Error('Scheduled helper workflow identity missing');
    expect(await readWorkflowTranscript(identity)).toContain(secret);
    expect(await readWorkflowTranscript(identity)).toContain(title);
    await expect(
      readFile(getAgentObservabilityTranscriptFilePath(entry)),
    ).rejects.toThrow();
    const inspect = async (directory: string): Promise<void> => {
      for (const file of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, file.name);
        if (file.isDirectory()) await inspect(path);
        else if (file.isFile()) {
          const bytes = await readFile(path);
          expect(bytes.includes(Buffer.from(secret))).toBe(false);
          expect(bytes.includes(Buffer.from(secret, 'utf16le'))).toBe(false);
          expect(bytes.includes(Buffer.from(title))).toBe(false);
          expect(bytes.includes(Buffer.from(title, 'utf16le'))).toBe(false);
        }
      }
    };
    await inspect(join(host.dataRoot, 'agent-observability'));
    for (const line of (await readFile(auditTranscriptPath(entry), 'ascii'))
      .trimEnd()
      .split('\n'))
      expect(isWorkflowSealedEnvelope(Buffer.from(line, 'base64'))).toBe(true);
  } finally {
    for (const name of mockedModules) jest.dontMock(name);
    mockTitleHelperPreferences = false;
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// A sealed truncation marker is not displayable transcript content.
it('does not advertise a marker-only workflow transcript and enables a later displayable append', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const entry: AgentAuditEntry = {
    ...helperEntry({
      taskKey: 'marker-only',
      eventType: 'pipeline_editor',
      provider: 'claude',
      model: CLAUDE_MODEL,
      label: 'Workflow',
      startedAt: GOLDEN_START_TIME,
    }),
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId: 'pipeline-editor',
  };
  try {
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'marker-test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    writer.startObservedTask('marker-only', entry);
    writer.appendTranscriptRecord('marker-only', {
      type: 'result',
      result: 'x'.repeat(9 * 1024 * 1024),
    });
    writer.finalizeObservedTask('marker-only', 'success');
    await writer.flush();
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    expect(await readWorkflowTranscript(identity)).toContain(
      'canopy_transcript_truncated',
    );
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    expect(
      writer.loadSnapshot().recentEntries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    await host.boot();
    const reader = host.incarnations[1]?.service;
    if (!reader) throw new Error('Cold reader missing');
    await reader.start();
    expect(
      (await reader.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    // A new service has no in-memory exhausted budget. Subsequent content for
    // the retained identity must publish availability only after its append.
    reader.startObservedTask('marker-later', { ...entry, status: 'running' });
    reader.appendTranscriptRecord('marker-later', {
      type: 'result',
      result: 'later-displayable',
    });
    await reader.flush();
    expect(
      (await reader.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(true);
    expect(
      reader.loadSnapshot().recentEntries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(true);
    expect(await readWorkflowTranscript(identity)).toContain(
      'later-displayable',
    );
    reader.finalizeObservedTask('marker-later', 'success');
    await reader.flush();
    await host.boot();
    const cold = host.incarnations[2]?.service;
    if (!cold) throw new Error('Cold availability reader missing');
    await cold.start();
    expect(
      (await cold.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(true);
    expect(
      cold.loadSnapshot().recentEntries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(true);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Startup previously decrypted every record sequentially before resolving.
// The blocked vault makes the ordering deterministic, independent of timings.
it.each([false, true])(
  'defers bounded startup availability probes and stops after displayable content (dispose=%s)',
  async (cancelDuringProbe) => {
    useGoldenTimers();
    const host = createDesktopHost(setCurrentService);
    host.setClock(GOLDEN_START_TIME);
    const entries: AgentAuditEntry[] = Array.from(
      { length: 16 },
      (_, index): AgentAuditEntry => ({
        ...helperEntry({
          taskKey: `deferred-availability-${index}`,
          eventType: 'pipeline_editor',
          provider: 'claude',
          model: CLAUDE_MODEL,
          label: 'Workflow',
          startedAt: GOLDEN_START_TIME,
        }),
        status: 'success',
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        hasTranscript: true,
      }),
    );
    let release: () => void = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opened: () => void = (): void => undefined;
    const firstOpen = new Promise<void>((resolve) => {
      opened = resolve;
    });
    let opens = 0;
    try {
      const vault = createWorkflowSealedStorage({
        keysFilePath: join(host.dataRoot, 'deferred-availability-vault.bin'),
        encryption: {
          assertCanRead: (): void => undefined,
          assertCanWrite: (): void => undefined,
          encrypt: (text): Buffer => Buffer.from(text),
          decrypt: (bytes): string => bytes.toString('utf8'),
        },
      });
      mockWorkflowVault = vault;
      for (const entry of entries) {
        const identity = workflowTranscriptIdentity(entry);
        if (!identity) throw new Error('Workflow identity missing');
        await appendWorkflowTranscript(identity, [
          '{"type":"canopy_injected_prompt","text":"system"}',
          '{"type":"canopy_transcript_truncated"}',
          '{"type":"result","result":"first-displayable"}',
          ...Array.from(
            { length: 64 },
            () => '{"type":"result","result":"not-needed-for-availability"}',
          ),
        ]);
      }
      await mkdir(join(host.dataRoot, 'agent-observability'), {
        recursive: true,
      });
      await writeFile(
        join(host.dataRoot, 'agent-observability', 'snapshot.json'),
        JSON.stringify({ version: 1, recentEntries: entries }),
      );
      mockWorkflowVault = {
        seal: (purpose, aad, bytes): Promise<Buffer> =>
          vault.seal(purpose, aad, bytes),
        open: async (purpose, aad, bytes): Promise<Buffer> => {
          opens += 1;
          opened();
          await gate;
          return vault.open(purpose, aad, bytes);
        },
      };
      await host.boot();
      const reader = host.incarnations[0]?.service;
      if (!reader) throw new Error('Reader missing');
      let completed = false;
      const updated = new Promise<void>((resolve) => {
        reader.subscribe((event) => {
          if (
            event.type === 'snapshot' &&
            event.snapshot.recentEntries.length === entries.length &&
            event.snapshot.recentEntries.every((entry) => entry.hasTranscript)
          ) {
            completed = true;
            resolve();
          }
        });
      });
      let started = false;
      const start = reader.start().then((): void => {
        started = true;
      });
      await Promise.race([start, firstOpen]);
      expect(started).toBe(true);
      expect(
        reader
          .loadSnapshot()
          .recentEntries.every((entry) => !entry.hasTranscript),
      ).toBe(true);
      await firstOpen;
      expect(opens).toBe(1);
      expect(completed).toBe(false);
      if (cancelDuringProbe) {
        let disposed = false;
        const disposal = reader.dispose().then((): void => {
          disposed = true;
        });
        await Promise.resolve();
        expect(disposed).toBe(false);
        release();
        await disposal;
        expect(opens).toBe(1); // No more frames/files after cancellation.
        expect(completed).toBe(false);
      } else {
        release();
        await updated;
        expect(opens).toBe(entries.length * 3); // Never the remaining 64 frames.
        expect(
          reader
            .loadSnapshot()
            .recentEntries.every((entry) => entry.hasTranscript),
        ).toBe(true);
        await reader.loadHistory({});
        expect(opens).toBe(entries.length * 3); // History reuses positive facts.
      }
      await start;
    } finally {
      release();
      mockWorkflowVault = undefined;
      await disposeAll(host);
      restoreGoldenEnvironment(setCurrentService);
    }
  },
);

it('short-circuit availability probes fail closed for missing and unauthenticated first frames', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__probe',
  };
  try {
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'probe-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"displayable"}',
    ]);
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(true);
    const path = join(
      host.dataRoot,
      'workflow-assistant-chats-v1',
      'audit-transcripts',
      identity.scopeId,
      identity.auditFileId + '.cwfenc',
    );
    await writeFile(path, 'Zm9yZ2Vk\n');
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// The probe stops at the first displayable frame, so a failed full read used
// to be followed by a probe that advertised the corrupt transcript again.
it('keeps a transcript with a corrupt later frame unadvertised until the file changes', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'corrupt-later-frame',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    writer.startObservedTask('corrupt-later-frame', entry);
    writer.appendTranscriptRecord('corrupt-later-frame', {
      type: 'result',
      result: 'first-authentic',
    });
    await writer.flush();
    writer.appendTranscriptRecord('corrupt-later-frame', {
      type: 'result',
      result: 'second-authentic',
    });
    await writer.flush();
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    const path = auditTranscriptPath(entry);
    const [first, second] = (await readFile(path, 'utf8')).split('\n');
    if (!first || !second) throw new Error('Expected two sealed frames');
    // Keep the frame canonical base64 so only authentication rejects it.
    const middle = Math.floor(second.length / 2);
    const flipped =
      second.slice(0, middle) +
      (second[middle] === 'A' ? 'B' : 'A') +
      second.slice(middle + 1);
    await writeFile(path, `${first}\n${flipped}\n`);
    expect(await writer.loadTranscript(entry)).toEqual({
      type: 'not_available',
    });
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
    // A changed file is examined afresh.
    await writeFile(path, `${first}\n`);
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(true);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Share Run reads history for metadata only; it must not open the sealed
// sidecars of sibling workflow chats it is about to discard.
it('skips sealed availability probes for metadata-only history loads', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const vault = installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'metadata-only-history',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    // Sealed outside the service, so availability is not cached.
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"sibling-chat"}',
    ]);
    writer.startObservedTask('metadata-only-history', entry);
    const opens = jest.fn(
      (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): ReturnType<WorkflowSealedStorage['open']> => vault.open(...args),
    );
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: opens,
    };
    const metadata = await writer.loadHistory(
      {},
      { probeTranscriptAvailability: false },
    );
    expect(metadata.entries.some((row) => row.id === entry.id)).toBe(true);
    expect(opens).not.toHaveBeenCalled();
    const viewer = await writer.loadHistory({});
    expect(opens).toHaveBeenCalled();
    expect(
      viewer.entries.find((row) => row.id === entry.id)?.hasTranscript,
    ).toBe(true);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// History reads persisted rows before awaiting the availability probe; a
// purge finishing during that await used to leave the purged rows on the page.
it('drops rows purged while a history availability probe is held', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    const vault = installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'purged-during-probe',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    // Sealed outside the service, so history must probe it.
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"purged"}',
    ]);
    writer.startObservedTask('purged-during-probe', entry);
    writer.finalizeObservedTask('purged-during-probe', 'success');
    await writer.flush();
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: async (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): Promise<Awaited<ReturnType<WorkflowSealedStorage['open']>>> => {
        entered();
        await gate;
        return vault.open(...args);
      },
    };
    const history = writer.loadHistory({});
    await entering;
    await writer.purgeWorktreeData(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
    );
    release();
    expect((await history).entries.map((row) => row.id)).not.toContain(
      entry.id,
    );
  } finally {
    release();
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// A reader that opened the sidecar before a quarantine rename used to look up
// the committed limit only after stat(), find it cleared, and read the
// rejected batch through its still-open descriptor.
it('refuses a quarantined batch to a reader opened before the quarantine rename', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__open-reader-quarantine',
  };
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    installReviewVault(host.dataRoot);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"committed-before"}',
    ]);
    const rollback = (): Promise<void> =>
      Promise.reject(new Error('Injected rollback failure'));
    // Hold the reader between open and stat.
    setWorkflowTranscriptFsForTesting({
      stat: async (handle) => {
        entered();
        await gate;
        return handle.stat();
      },
      writeAt: async (handle, contents, position): Promise<void> => {
        await handle.write(contents, position);
      },
      truncate: rollback,
    });
    const reader = readWorkflowTranscript(identity).catch(
      (): string => 'refused',
    );
    await entering;
    setWorkflowTranscriptFsForTesting({
      writeAt: async (handle, contents, position): Promise<void> => {
        await handle.write(contents, position);
        throw new Error('Injected append failure');
      },
      truncate: rollback,
    });
    await expect(
      appendWorkflowTranscript(identity, [
        '{"type":"result","result":"quarantined-secret"}',
      ]),
    ).rejects.toThrow('Injected append failure');
    // A replacement sidecar at the same path, read in full, must not lift the
    // refusal for the reader still holding the quarantined inode.
    setWorkflowTranscriptFsForTesting(undefined);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"replacement"}',
    ]);
    expect(await readWorkflowTranscript(identity)).toContain('replacement');
    // Retention deleting the expired .rejected file must not lift the refusal
    // either: the held reader can still reach the unlinked inode.
    await retainWorkflowTranscripts(Date.parse('2026-11-01T00:00:00.000Z'));
    release();
    expect(await reader).not.toContain('quarantined-secret');
  } finally {
    release();
    setWorkflowTranscriptFsForTesting(undefined);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Viewer reads and probes awaited vault I/O without noticing a purge that
// completed meanwhile, so they returned the purged body or cached it again.
it('discards viewer reads and availability probes that span a worktree purge', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  let release: () => void = (): void => undefined;
  let entered: () => void = (): void => undefined;
  const hold = (vault: WorkflowSealedStorage): Promise<void> => {
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: async (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): Promise<Awaited<ReturnType<WorkflowSealedStorage['open']>>> => {
        entered();
        await gate;
        return vault.open(...args);
      },
    };
    return entering;
  };
  try {
    const vault = installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'purge-spans-read',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    // Viewer read held across a purge.
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"purged-body"}',
    ]);
    writer.startObservedTask('purge-spans-read', entry);
    writer.finalizeObservedTask('purge-spans-read', 'success');
    await writer.flush();
    const entering = hold(vault);
    const read = writer.loadTranscript(entry);
    await entering;
    // Purging an unrelated worktree must not discard the in-flight read.
    await writer.purgeWorktreeData('ordinary-project', 'other-worktree');
    release();
    const kept = await read;
    expect(kept.type).toBe('success');
    expect(JSON.stringify(kept)).toContain('purged-body');
    // Nor may an ordinary project's worktree that shares the sealed scope id.
    const colliding = hold(vault);
    const collidingRead = writer.loadTranscript(entry);
    await colliding;
    await writer.purgeWorktreeData('ordinary-project', 'pipeline-editor');
    release();
    expect((await collidingRead).type).toBe('success');
    const rereading = hold(vault);
    const reread = writer.loadTranscript(entry);
    await rereading;
    await writer.purgeWorktreeData(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
    );
    release();
    expect(await reread).toEqual({ type: 'not_available' });
    // Availability probe held across a purge must not re-cache the path.
    mockWorkflowVault = vault;
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"probed-body"}',
    ]);
    writer.startObservedTask('purge-spans-read', entry);
    writer.finalizeObservedTask('purge-spans-read', 'success');
    await writer.flush();
    const probing = hold(vault);
    const history = writer.loadHistory({});
    await probing;
    await writer.purgeWorktreeData(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
    );
    release();
    await history;
    mockWorkflowVault = vault;
    writer.startObservedTask('purge-spans-read', entry);
    expect(
      writer.loadSnapshot().recentEntries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
  } finally {
    release();
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 20_000);

// A steering turn inherited its event type from the previous audit row, so a
// workflow chat whose row had aged out was labelled worktree_chat and written
// as a plaintext transcript.
it('seals a workflow steering turn whose previous audit row is gone', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const secret = 'steering-turn-secret-01e1';
    writer.observeSteeringInput({
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      chatId: 'steer-after-eviction',
      provider: 'claude',
      userMessageId: 'steer-message',
      originalUserText: secret,
      submittedText: secret,
      planMode: false,
      initiationSource: 'user',
      startsTurn: true,
    });
    writer.observeChatEvent(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
      'steer-after-eviction',
      { type: 'result', result: secret },
    );
    writer.completeChatTurn(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
      'steer-after-eviction',
      'success',
    );
    await writer.flush();
    const row = (await writer.loadHistory({})).entries.find(
      (item) => item.chatId === 'steer-after-eviction',
    );
    if (!row) throw new Error('Steering row missing');
    expect(row.eventType).toBe('pipeline_editor');
    await expect(
      stat(getAgentObservabilityTranscriptFilePath(row)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const identity = workflowTranscriptIdentity(row);
    if (!identity) throw new Error('Identity missing');
    expect(await readWorkflowTranscript(identity)).toContain(secret);
    // Rows an older build labelled as ordinary chats stay classified as
    // workflow transcripts for sealing, telemetry and feedback.
    expect(
      isWorkflowAuditTranscript({
        eventType: 'worktree_chat',
        projectId: PIPELINE_EDITOR_PROJECT_ID,
      }),
    ).toBe(true);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// The cold lookup ran only for pipeline_editor and chat_summary requests, so a
// legacy workflow turn labelled worktree_chat was read from plaintext.
it('never reads a cold legacy workflow worktree_chat transcript from plaintext', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'legacy-workflow-chat',
        eventType: 'worktree_chat',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Chat',
        startedAt: GOLDEN_START_TIME,
      }),
      id: `chat:${PIPELINE_EDITOR_PROJECT_ID}/pipeline-editor/legacy-chat:${GOLDEN_START_TIME}`,
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      status: 'success',
      hasTranscript: true,
    };
    const plaintext = getAgentObservabilityTranscriptFilePath(entry);
    await mkdir(dirname(plaintext), { recursive: true });
    await writeFile(
      plaintext,
      '{"type":"result","result":"legacy-plaintext-secret"}\n',
    );
    const audit = getAgentObservabilityAuditDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    await mkdir(dirname(audit), { recursive: true });
    await writeFile(audit, JSON.stringify(entry) + '\n');
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    const request = {
      id: entry.id,
      eventType: entry.eventType,
      startedAt: entry.startedAt,
    };
    expect(await reader.loadTranscript(request)).toEqual({
      type: 'not_available',
    });
    // Without a resolvable audit row the request still fails closed.
    await writeFile(audit, '');
    expect(await reader.loadTranscript(request)).toEqual({
      type: 'not_available',
    });
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// An injected prompt whose sealed write failed stayed in the open turn's memory
// and was returned by the viewer once a later append made the file readable.
it('never shows a workflow injected prompt whose sealed write failed', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const dropped = 'dropped-injected-prompt-01e1';
    mockWorkflowAppend = (): Promise<void> =>
      Promise.reject(new Error('Injected first sealed flush failure'));
    writer.startChatTurn({
      ...chatStart('workflow-dropped-prompt', 'claude', {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        assistantMode: 'pipeline-editor',
      }),
      injectedPrompts: [
        {
          kind: 'local_memory',
          provider: 'claude',
          applicationCondition: 'local_memory_enabled_for_turn',
          text: dropped,
        },
      ],
    });
    await writer.flush();
    mockWorkflowAppend = undefined;
    writer.observeChatEvent(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
      'workflow-dropped-prompt',
      { type: 'result', result: 'persisted-after-failure' },
    );
    await writer.flush();
    const entry = (await writer.loadHistory({})).entries.find(
      (row) => row.chatId === 'workflow-dropped-prompt',
    );
    if (!entry) throw new Error('Workflow row missing');
    const response = await writer.loadTranscript(entry);
    expect(response.type).toBe('success');
    if (response.type !== 'success') throw new Error('Transcript unavailable');
    expect(JSON.stringify(response.lines)).toContain('persisted-after-failure');
    expect(JSON.stringify(response.injectedPrompts)).not.toContain(dropped);
  } finally {
    mockWorkflowAppend = undefined;
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// The probe compared one service-wide write epoch, so a flush of another
// transcript discarded an authenticated result and hid the Transcript action.
it('keeps a probed transcript advertised when another transcript is written meanwhile', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    const vault = installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const workflowEntry = (taskKey: string): AgentAuditEntry => ({
      ...helperEntry({
        taskKey,
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    });
    const probed = workflowEntry('probed-transcript');
    const other = workflowEntry('other-transcript');
    const identity = workflowTranscriptIdentity(probed);
    if (!identity) throw new Error('Identity missing');
    // Sealed outside the service, so history must probe it.
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"probed"}',
    ]);
    writer.startObservedTask('probed-transcript', probed);
    writer.startObservedTask('other-transcript', other);
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: async (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): Promise<Awaited<ReturnType<WorkflowSealedStorage['open']>>> => {
        entered();
        await gate;
        return vault.open(...args);
      },
    };
    const history = writer.loadHistory({});
    await entering;
    writer.appendTranscriptRecord('other-transcript', {
      type: 'result',
      result: 'other-write',
    });
    await writer.flush();
    release();
    expect(
      (await history).entries.find((row) => row.id === probed.id)
        ?.hasTranscript,
    ).toBe(true);
  } finally {
    release();
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// O_NOFOLLOW guards only the last component: a scope directory swapped for a
// symlink after the containment check used to let repair and append write
// outside the sealed tree.
it('refuses an append whose scope directory is swapped for a symlink before open', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__swapped-scope',
  };
  const scope = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
    identity.scopeId,
  );
  const outside = join(host.dataRoot, 'outside-swapped-scope');
  const outsideFile = join(outside, identity.auditFileId + '.cwfenc');
  try {
    installReviewVault(host.dataRoot);
    await appendWorkflowTranscript(identity, ['{"result":"inside"}']);
    await mkdir(outside, { recursive: true });
    // No trailing newline: torn-tail repair would truncate this file.
    await writeFile(outsideFile, 'outside-untouched-torn-tail');
    forgetWorkflowTranscript(join(scope, identity.auditFileId + '.cwfenc'));
    setWorkflowTranscriptFsForTesting({
      beforeOpen: async (): Promise<void> => {
        await rename(scope, scope + '-moved');
        await symlink(outside, scope);
      },
      writeAt: async (handle, contents, position): Promise<void> => {
        await handle.write(contents, position);
      },
      truncate: (handle, length): Promise<void> => handle.truncate(length),
    });
    await expect(
      appendWorkflowTranscript(identity, ['{"result":"redirected"}']),
    ).rejects.toThrow('Unsafe workflow transcript file');
    expect(await readFile(outsideFile, 'utf8')).toBe(
      'outside-untouched-torn-tail',
    );
  } finally {
    setWorkflowTranscriptFsForTesting(undefined);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// A stale read that failed after a newer append published availability used
// to delete that availability, hiding a readable transcript.
it('keeps availability published by a newer append when a stale read fails', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    const vault = installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'stale-read',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    writer.startObservedTask('stale-read', entry);
    writer.appendTranscriptRecord('stale-read', {
      type: 'result',
      result: 'first',
    });
    await writer.flush();
    let holdNext = true;
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: async (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): Promise<Awaited<ReturnType<WorkflowSealedStorage['open']>>> => {
        if (holdNext) {
          holdNext = false;
          entered();
          await gate;
          throw new Error('Injected stale read failure');
        }
        return vault.open(...args);
      },
    };
    const stale = writer.loadTranscript(entry);
    await entering;
    writer.appendTranscriptRecord('stale-read', {
      type: 'result',
      result: 'newer',
    });
    await writer.flush();
    release();
    expect(await stale).toEqual({ type: 'not_available' });
    expect(
      writer.loadSnapshot().recentEntries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(true);
  } finally {
    release();
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Phase 01e2: workflow turns reach the plaintext audit, snapshot, usage and
// diagnostics records only in their content-free form; other chats are
// unchanged.
it('writes only content-free records for workflow turns and keeps ordinary chats unchanged', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const secret = 'WorkflowContentSecret01e2';
  const ordinarySecret = 'OrdinaryContentSecret01e2';
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    await writer.start();
    const sessionKey = `chat:${PIPELINE_EDITOR_PROJECT_ID}/pipeline-editor/workflow-content-free`;
    writer.startChatTurn(
      chatStart('workflow-content-free', 'claude', {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        assistantMode: 'pipeline-editor',
      }),
    );
    writer.observeChatEvent(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
      'workflow-content-free',
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-01e2',
        tool_use_id: 'toolu_01e2',
        task_type: 'local_agent',
        subagent_type: secret,
      },
    );
    writer.recordSessionDiagnostic({
      version: 1,
      timestamp: GOLDEN_START_TIME,
      kind: 'codex_process_exit',
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      chatId: 'workflow-content-free',
      providerType: 'claude',
      sessionKey,
      stderrTail: `stderr ${secret}`,
      error: `diagnostic ${secret}`,
      exitCode: 1,
    });
    writer.recordSessionDiagnostic({
      version: 1,
      timestamp: GOLDEN_START_TIME,
      kind: 'chat_event_dropped',
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      chatId: 'workflow-content-free',
      providerType: 'claude',
      sessionKey,
      chatEventDropReason: `dropped ${secret}`,
    });
    writer.completeChatTurn(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
      'workflow-content-free',
      'failure',
      `Provider error ${secret}`,
    );
    writer.startChatTurn(chatStart('ordinary-content', 'claude'));
    writer.completeChatTurn(
      PROJECT,
      WORKTREE,
      'ordinary-content',
      'failure',
      `Provider error ${ordinarySecret}`,
    );
    await writer.flush();
    const files: string[] = [];
    const collect = async (directory: string): Promise<void> => {
      for (const file of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, file.name);
        if (file.isDirectory()) await collect(path);
        else if (file.isFile()) files.push(path);
      }
    };
    await collect(join(host.dataRoot, 'agent-observability'));
    let ordinaryKept = false;
    for (const path of files) {
      const bytes = await readFile(path);
      expect(bytes.includes(Buffer.from(secret))).toBe(false);
      expect(bytes.includes(Buffer.from(secret, 'utf16le'))).toBe(false);
      if (bytes.includes(Buffer.from(ordinarySecret))) ordinaryKept = true;
    }
    expect(ordinaryKept).toBe(true);
    const workflowRow = (await writer.loadHistory({})).entries.find(
      (row) => row.chatId === 'workflow-content-free',
    );
    expect(workflowRow?.eventType).toBe('pipeline_editor');
    const persisted = (
      await readFile(
        getAgentObservabilityAuditDayFilePath(GOLDEN_START_TIME.slice(0, 10)),
        'utf8',
      )
    )
      .trimEnd()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
      .filter(
        (row): row is object =>
          typeof row === 'object' &&
          row !== null &&
          Reflect.get(row, 'chatId') === 'workflow-content-free',
      );
    expect(persisted.length).toBeGreaterThan(0);
    const failed = persisted.filter(
      (row) => Reflect.get(row, 'status') === 'failure',
    );
    expect(failed.length).toBeGreaterThan(0);
    // A failed row must keep its reason, as a closed code only.
    for (const row of failed)
      expect(Reflect.get(row, 'error')).toMatch(/^failure:[a-z_]+$/);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Phase 01e2: a failing workflow title helper leaves no provider error text in
// the audit records or the main log.
it('keeps a failing workflow title helper error out of plaintext records and the main log', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const secret = 'failing-title-helper-prompt-01e2';
  const providerSecret = 'ProviderErrorSecret01e2';
  const errorLog = jest
    .spyOn(console, 'error')
    .mockImplementation((): void => undefined);
  // This hoisted mock is already cached by the host before isolateModules.
  // Configure its shared input rather than replacing its factory too late.
  mockTitleHelperPreferences = true;
  const mockedModules = [
    '../../lib/background-helper-queue',
    '../../services/chat-state-service',
    '../../helper-runs/helper-runs',
    '../../lib/model-policy-state',
    '../../ollama/helper-invocation',
    '../../agents/no-billing-source-refusal',
    '../../pipelines/config-paths',
    '@anthropic-ai/claude-agent-sdk',
  ];
  try {
    mockWorkflowVault = createWorkflowSealedStorage({
      keysFilePath: join(host.dataRoot, 'scheduler-test-vault.bin'),
      encryption: {
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: (text): Buffer => Buffer.from(text),
        decrypt: (bytes): string => bytes.toString('utf8'),
      },
    });
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    await writer.start();
    let providerCalls = 0;
    const providerInputs: {
      prompt: string;
      persistSession: boolean | undefined;
    }[] = [];
    await jest.isolateModulesAsync(async (): Promise<void> => {
      let finishTask: () => void = (): void => undefined;
      let failTask: (error: unknown) => void = (): void => undefined;
      const finished = new Promise<void>((resolve, reject) => {
        finishTask = resolve;
        failTask = reject;
      });
      jest.doMock('../../lib/background-helper-queue', (): unknown => ({
        BACKGROUND_HELPER_PRIORITIES: { chatMetadata: 1 },
        enqueueBackgroundHelperTask: (options: {
          task: () => Promise<void>;
        }): Promise<void> => {
          const work = options.task();
          void work.then(finishTask, failTask);
          return work;
        },
      }));
      jest.doMock('../../services/chat-state-service', (): unknown => ({
        getChatStateService: (): unknown => ({
          getInitialChatTitlePrompt: (): Promise<string> =>
            Promise.resolve(secret),
          commitInitialChatTitle: (): Promise<boolean> => Promise.resolve(true),
        }),
      }));
      jest.doMock('../../helper-runs/helper-runs', (): unknown => {
        const { inlineHelperRunsModule } = jest.requireActual<
          typeof InlineHelperRuns
        >('../../__tests__/helpers/inline-helper-runs');
        return inlineHelperRunsModule();
      });
      jest.doMock('../../lib/model-policy-state', (): unknown => ({
        isModelBlockedByStoredPolicy: (): Promise<boolean> =>
          Promise.resolve(false),
      }));
      jest.doMock('../../ollama/helper-invocation', (): unknown => ({
        resolveHelperWorkOwner: (): Promise<unknown> =>
          Promise.resolve({ kind: 'personal' }),
        resolveHelperInvocation: (): Promise<unknown> =>
          Promise.resolve({
            harness: 'claude',
            source: 'claude',
            providerType: 'claude',
            sdkModel: 'haiku',
            aiCreditsRouted: false,
          }),
      }));
      jest.doMock('../../agents/no-billing-source-refusal', (): unknown => ({
        isHelperNoBillingSourceRefusalCached: (): boolean => false,
      }));
      jest.doMock('../../pipelines/config-paths', (): unknown => ({
        getBundledClaudeBinaryPath: (): string =>
          join(host.dataRoot, 'mock-claude'),
        getBundledRgBinaryPath: (): string => join(host.dataRoot, 'mock-rg'),
        getEnhancedEnv: (): Record<string, string> => ({}),
      }));
      jest.doMock('@anthropic-ai/claude-agent-sdk', (): unknown => ({
        query: async function* (input: {
          prompt: string;
          options: { persistSession?: boolean };
        }): AsyncGenerator<unknown> {
          await Promise.resolve();
          // Record only: an assertion thrown here would be swallowed by the
          // helper as an ordinary provider failure.
          providerCalls += 1;
          providerInputs.push({
            prompt: input.prompt,
            persistSession: input.options.persistSession,
          });
          yield* [];
          throw new Error(`Provider refused: ${providerSecret}`);
        },
      }));
      const { initClaudeModels } = jest.requireActual<
        typeof DesktopSharedTypes
      >('@canopy/desktop-shared/types');
      initClaudeModels([{ id: 'haiku', label: 'Haiku' }]);
      const { scheduleChatSummary } = jest.requireActual<
        typeof WorktreeChatTurn
      >('../../lib/worktree-chat-turn');
      scheduleChatSummary({
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        chatId: 'failing-title-helper',
        cwd: host.dataRoot,
        getWindow: () => null,
        workOwner: Promise.resolve({ kind: 'personal' }),
      });
      await finished;
    });
    expect(providerCalls).toBeGreaterThan(0);
    for (const recorded of providerInputs) {
      expect(recorded.prompt).toContain(secret);
      expect(recorded.persistSession).toBe(false);
    }
    // The helper reached the provider-error path and logged only a category.
    expect(errorLog).toHaveBeenCalledWith(
      '[generateChatSummary] failed:',
      'other',
    );
    await writer.flush();
    const entry = (await writer.loadHistory({})).entries.find(
      (row) =>
        row.chatId === 'failing-title-helper' &&
        row.eventType === 'chat_summary',
    );
    if (!entry) throw new Error('Failing helper audit missing');
    for (const call of errorLog.mock.calls)
      expect(JSON.stringify(call.map(String))).not.toContain(providerSecret);
    const inspect = async (directory: string): Promise<void> => {
      for (const file of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, file.name);
        if (file.isDirectory()) await inspect(path);
        else if (file.isFile()) {
          const bytes = await readFile(path);
          expect(bytes.includes(Buffer.from(providerSecret))).toBe(false);
          expect(bytes.includes(Buffer.from(providerSecret, 'utf16le'))).toBe(
            false,
          );
        }
      }
    };
    await inspect(join(host.dataRoot, 'agent-observability'));
  } finally {
    errorLog.mockRestore();
    for (const name of mockedModules) jest.dontMock(name);
    mockTitleHelperPreferences = false;
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Restored snapshot rows are projected again on the next write; an existing
// failure code used to be re-classified from its own text into failure:other.
it('keeps workflow failure codes through a snapshot restore and repeated projection', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const coded = (error: string, taskKey: string): AgentAuditEntry => ({
      ...helperEntry({
        taskKey,
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      status: 'failure',
      error,
    });
    for (const code of ['failure:no_credits', 'failure:provider_auth']) {
      const once = projectWorkflowAuditEntry(coded(code, code));
      expect(projectWorkflowAuditEntry(once).error).toBe(code);
    }
    const restored = coded('failure:provider_auth', 'restored-coded-row');
    const snapshotPath = join(
      host.dataRoot,
      'agent-observability',
      'snapshot.json',
    );
    await mkdir(dirname(snapshotPath), { recursive: true });
    await writeFile(
      snapshotPath,
      JSON.stringify({ version: 1, recentEntries: [restored] }),
    );
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    await reader.start();
    reader.startObservedTask('force-snapshot-write', {
      ...coded('failure:other', 'force-snapshot-write'),
      status: 'running',
    });
    await reader.flush();
    expect(
      (await reader.loadHistory({})).entries.find(
        (row) => row.id === restored.id,
      )?.error,
    ).toBe('failure:provider_auth');
    const written: unknown = JSON.parse(await readFile(snapshotPath, 'utf8'));
    const rows: unknown =
      typeof written === 'object' && written !== null
        ? Reflect.get(written, 'recentEntries')
        : undefined;
    const persisted: unknown = Array.isArray(rows)
      ? rows.find(
          (row: unknown) =>
            typeof row === 'object' &&
            row !== null &&
            Reflect.get(row, 'id') === restored.id,
        )
      : undefined;
    expect(
      typeof persisted === 'object' && persisted !== null
        ? Reflect.get(persisted, 'error')
        : undefined,
    ).toBe('failure:provider_auth');
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// A cleanup rewrite carried retained legacy workflow rows forward verbatim,
// so text written before phase 01e2 survived in the rewritten files.
it('writes retained legacy workflow rows content-free when a worktree purge rewrites their files', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const secret = 'LegacyWorkflowSecret01e2';
  try {
    const day = GOLDEN_START_TIME.slice(0, 10);
    const legacy: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'legacy-workflow-row',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      status: 'failure',
      error: `Provider error ${secret}`,
      repoLabel: `repo ${secret}`,
      accountProxy: {
        connectionId: 'proxy-connection',
        accounts: [
          {
            authIndex: 'auth-1',
            label: `account ${secret}`,
            provider: 'claude',
            requests: 2,
          },
        ],
      },
    };
    // An older build wrote workflow rows for a provider the audit parser no
    // longer accepts; cleanup must still recognise and scrub them.
    const legacyCopilot = {
      ...legacy,
      id: 'legacy-copilot-workflow-row',
      provider: 'copilot',
      error: `Copilot error ${secret}`,
    };
    const purged: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'purged-ordinary-row',
        eventType: 'worktree_chat',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Chat',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: 'ordinary-project',
      worktreeId: 'purge-me',
    };
    const observability = join(host.dataRoot, 'agent-observability');
    const audit = getAgentObservabilityAuditDayFilePath(day);
    await mkdir(dirname(audit), { recursive: true });
    await writeFile(
      audit,
      `${JSON.stringify(legacy)}\n${JSON.stringify(legacyCopilot)}\n${JSON.stringify(purged)}\n`,
    );
    await writeFile(
      join(observability, 'snapshot.json'),
      JSON.stringify({
        version: 1,
        recentEntries: [legacy, legacyCopilot, purged],
      }),
    );
    const sessionEvents = join(
      observability,
      'diagnostics',
      'session-events',
      `${day}.jsonl`,
    );
    await mkdir(dirname(sessionEvents), { recursive: true });
    const diagnostic = (projectId: string, worktreeId: string): string =>
      JSON.stringify({
        version: 1,
        timestamp: GOLDEN_START_TIME,
        kind: 'codex_process_exit',
        projectId,
        worktreeId,
        chatId: 'chat',
        providerType: 'claude',
        stderrTail: `stderr ${secret}`,
      });
    await writeFile(
      sessionEvents,
      `${diagnostic(PIPELINE_EDITOR_PROJECT_ID, 'pipeline-editor')}\n${diagnostic('ordinary-project', 'purge-me')}\n`,
    );
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    await reader.purgePersistedWorktreeData('ordinary-project', 'purge-me');
    for (const path of [
      audit,
      join(observability, 'snapshot.json'),
      sessionEvents,
    ]) {
      const text = await readFile(path, 'utf8');
      expect(text).not.toContain(secret);
    }
    const rows = (await readFile(audit, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
      .filter(
        (row): row is object =>
          typeof row === 'object' &&
          row !== null &&
          Reflect.get(row, 'id') === legacy.id,
      );
    expect(rows).toHaveLength(1);
    expect(Reflect.get(rows[0] ?? {}, 'error')).toMatch(/^failure:[a-z_]+$/);
    const copilotRow = (await readFile(audit, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
      .find(
        (row): row is object =>
          typeof row === 'object' &&
          row !== null &&
          Reflect.get(row, 'id') === legacyCopilot.id,
      );
    expect(Reflect.get(copilotRow ?? {}, 'error')).toBe('failure:other');
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// A provider can report its own model string; workflow records keep a model
// id only when it is a registered model list entry or a provider-dated Claude
// id.
it('keeps provider-reported model text out of workflow audit, snapshot and usage records', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const secret = 'ModelFieldSecret01e3';
  try {
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    await writer.start();
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'model-field',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      model: `claude<${secret}>`,
      modelUsage: [
        {
          model: `usage<${secret}>`,
          inputTokens: 1,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUsd: 0,
        },
      ],
    };
    writer.startObservedTask('model-field', entry);
    writer.finalizeObservedTask('model-field', 'success');
    writer.recordUsageMetricEvent({
      version: 1,
      id: 'model-field-usage',
      type: 'chat_turn_completed',
      timestamp: GOLDEN_START_TIME,
      workspaceId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      chatId: 'model-field-chat',
      turnStartedAt: GOLDEN_START_TIME,
      model: `event<${secret}>`,
    });
    await writer.flush();
    await writer.flushUsageMetricEvents();
    const files: string[] = [];
    const collect = async (directory: string): Promise<void> => {
      for (const file of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, file.name);
        if (file.isDirectory()) await collect(path);
        else if (file.isFile()) files.push(path);
      }
    };
    await collect(join(host.dataRoot, 'agent-observability'));
    expect(files.some((path) => path.includes('usage-events'))).toBe(true);
    for (const path of files)
      expect((await readFile(path)).includes(Buffer.from(secret))).toBe(false);
    expect(workflowModelId(CLAUDE_MODEL)).toBe(CLAUDE_MODEL);
    expect(workflowModelId('claude-sonnet-4-5[1m]')).toBe(
      'claude-sonnet-4-5[1m]',
    );
    expect(workflowModelId(`model<${secret}>`)).toBe('unknown');
    expect(workflowModelId(`model ${secret}`)).toBe('unknown');
    expect(workflowModelId('claude-opus-4-5-20251101')).toBe(
      'claude-opus-4-5-20251101',
    );
    // Identifier-shaped text the catalog doesn't know is still free text.
    expect(workflowModelId('/private/workflows/strategy.txt')).toBe('unknown');
    expect(workflowModelId(`claude-${secret}`)).toBe('unknown');
    // A well-formed vendor-prefixed id that no catalog entry registers.
    expect(
      workflowModelId(
        `copilot:${encodeURIComponent('/private/workflows/strategy.txt')}`,
      ),
    ).toBe('unknown');
    expect(workflowModelId(`cursor:${secret}`)).toBe('unknown');
    expect(workflowModelId(`opencode:${secret}`)).toBe('unknown');
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

function installReviewVault(dataRoot: string): WorkflowSealedStorage {
  const vault = createWorkflowSealedStorage({
    keysFilePath: join(dataRoot, 'review-vault.bin'),
    encryption: {
      assertCanRead: (): void => undefined,
      assertCanWrite: (): void => undefined,
      encrypt: (text): Buffer => Buffer.from(text),
      decrypt: (bytes): string => bytes.toString('utf8'),
    },
  });
  mockWorkflowVault = vault;
  return vault;
}

it('refuses unresolved chat_summary plaintext but reads a resolvable ordinary helper', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const entry = helperEntry({
      taskKey: 'unresolved-summary',
      eventType: 'chat_summary',
      provider: 'claude',
      model: CLAUDE_MODEL,
      label: 'Title',
      startedAt: GOLDEN_START_TIME,
    });
    const path = getAgentObservabilityTranscriptFilePath(entry);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '{"type":"result","result":"planted-secret"}\n');
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    expect(await reader.loadTranscript(entry)).toEqual({
      type: 'not_available',
    });
    const ordinary = {
      ...entry,
      projectId: PROJECT,
      worktreeId: WORKTREE,
      status: 'success' as const,
      hasTranscript: true,
    };
    const audit = getAgentObservabilityAuditDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    await mkdir(dirname(audit), { recursive: true });
    await writeFile(audit, JSON.stringify(ordinary) + '\n');
    const response = await reader.loadTranscript(entry);
    expect(response.type).toBe('success');
    if (response.type === 'success')
      expect(response.lines.join('\n')).toContain('planted-secret');
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

it('preserves newer finalized context while a late sealed append publishes availability', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const start = chatStart('late-context', 'claude', {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      assistantMode: 'pipeline-editor',
    });
    writer.startChatTurn(start);
    writer.completeChatTurn(
      start.projectId,
      start.worktreeId,
      start.chatId,
      'success',
    );
    await writer.flush();
    mockWorkflowAppend = async (handle, contents, position): Promise<void> => {
      entered();
      await gate;
      await handle.write(contents, position);
    };
    const append = writer.appendFinalizedChatTranscriptRecord(
      start.projectId,
      start.worktreeId,
      start.chatId,
      { type: 'result', result: 'late notification' },
    );
    await append;
    const flush = writer.flush();
    await Promise.race([
      entering,
      flush.then((): never => {
        throw new Error('Flush completed without entering the append gate');
      }),
    ]);
    writer.observeChatEvent(start.projectId, start.worktreeId, start.chatId, {
      type: 'canopy_context_snapshot',
      context: { endTokens: 4321, windowTokens: 200000 },
    });
    const before = (await writer.loadHistory({})).entries.find(
      (entry) => entry.chatId === start.chatId,
    );
    expect(before?.context).toBeDefined();
    release();
    await flush;
    const after = (await writer.loadHistory({})).entries.find(
      (entry) => entry.chatId === start.chatId,
    );
    expect(after?.context).toEqual(before?.context);
  } finally {
    release();
    mockWorkflowAppend = undefined;
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

it('does not cache availability from a probe racing a partially written rolled-back batch', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'rollback-probe',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    writer.startObservedTask('rollback-probe', entry);
    writer.appendTranscriptRecord('rollback-probe', {
      type: 'result',
      result: 'must-be-dropped',
    });
    mockWorkflowAppend = async (handle, contents, position): Promise<void> => {
      await handle.write(contents, position);
      entered();
      await gate;
      throw new Error('Injected failed batch');
    };
    const flush = writer.flush();
    await Promise.race([
      entering,
      flush.then((): never => {
        throw new Error('Flush completed without entering the append gate');
      }),
    ]);
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    release();
    await flush;
    expect((await stat(auditTranscriptPath(entry))).size).toBe(0);
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
  } finally {
    release();
    mockWorkflowAppend = undefined;
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

it('refuses a symlinked sealed sidecar without touching its outside target or advertising it', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'symlink-workflow',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    writer.startObservedTask('symlink-workflow', entry);
    writer.appendTranscriptRecord('symlink-workflow', {
      type: 'result',
      result: 'original',
    });
    await writer.flush();
    const path = auditTranscriptPath(entry);
    const outside = join(host.dataRoot, 'outside-target.txt');
    await writeFile(outside, 'outside-untouched-with-torn-tail');
    await rm(path);
    await symlink(outside, path);
    writer.appendTranscriptRecord('symlink-workflow', {
      type: 'result',
      result: 'dropped',
    });
    await writer.flush();
    expect(await readFile(outside, 'utf8')).toBe(
      'outside-untouched-with-torn-tail',
    );
    // The append failure itself must revoke the previously cached positive fact,
    // before any viewer error has a chance to invalidate it.
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    expect(await writer.loadTranscript(entry)).toEqual({
      type: 'not_available',
    });
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    await rm(path);
    mockWorkflowAppend = undefined;
    writer.appendTranscriptRecord('symlink-workflow', {
      type: 'result',
      result: 'recovered',
    });
    await writer.flush();
    const text = await readWorkflowTranscript(identity);
    expect(text).toContain('recovered');
    expect(text).not.toContain('dropped');
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

it('refuses a hard-linked sealed sidecar without truncating or writing its outside name', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'hardlink-workflow',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    writer.startObservedTask('hardlink-workflow', entry);
    writer.appendTranscriptRecord('hardlink-workflow', {
      type: 'result',
      result: 'original',
    });
    await writer.flush();
    const path = auditTranscriptPath(entry);
    // No trailing newline: torn-tail repair would truncate this to zero bytes.
    const outside = join(host.dataRoot, 'outside-hardlink-target.txt');
    await writeFile(outside, 'outside-untouched-with-torn-tail');
    await rm(path);
    await link(outside, path);
    writer.appendTranscriptRecord('hardlink-workflow', {
      type: 'result',
      result: 'dropped',
    });
    await writer.flush();
    expect(await readFile(outside, 'utf8')).toBe(
      'outside-untouched-with-torn-tail',
    );
    expect(
      (await writer.loadHistory({})).entries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(false);
    expect(await writer.loadTranscript(entry)).toEqual({
      type: 'not_available',
    });
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

it('answers history from live filtered rows when a turn finalizes during a held availability probe', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    const vault = installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'held-probe',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    // Sealed outside the service, so its availability cache must probe.
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"seeded"}',
    ]);
    writer.startObservedTask('held-probe', entry);
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: async (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): Promise<Awaited<ReturnType<WorkflowSealedStorage['open']>>> => {
        entered();
        await gate;
        return vault.open(...args);
      },
    };
    const history = writer.loadHistory({});
    const active = writer.loadHistory({ activeOnly: true });
    await entering;
    writer.finalizeObservedTask('held-probe', 'success');
    release();
    const row = (await history).entries.find((item) => item.id === entry.id);
    expect(row?.status).toBe('success');
    expect(row?.hasTranscript).toBe(true);
    // The probe started while the turn was running; the response must still
    // honour the active-only filter against the live, finalized row.
    expect((await active).entries.map((item) => item.id)).not.toContain(
      entry.id,
    );
  } finally {
    release();
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

it('ignores a forged purge index path pointing at another sealed scope', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    const other: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'other-scope-transcript',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Other',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'other-scope',
    };
    const identity = workflowTranscriptIdentity(other);
    if (!identity) throw new Error('Identity missing');
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"must-survive"}',
    ]);
    const otherPath = auditTranscriptPath(other);
    const bytes = await readFile(otherPath);
    const index = getAgentObservabilityTranscriptIndexDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    await mkdir(dirname(index), { recursive: true });
    await writeFile(
      index,
      JSON.stringify({
        version: 1,
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        entryId: other.id,
        eventType: other.eventType,
        startedAt: other.startedAt,
        transcriptPath: otherPath,
      }) + '\n',
    );
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    await reader.purgePersistedWorktreeData(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
    );
    expect(await readFile(otherPath)).toEqual(bytes);
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously readdir followed a linked sealed root and deleted outside files.
it('retention refuses linked sealed roots and scope directories', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const root = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
  );
  const outside = join(host.dataRoot, 'outside-retention');
  const outsideScope = join(outside, 'pipeline-editor');
  const file = join(outsideScope, '2020-01-01__expired.cwfenc');
  try {
    await mkdir(outsideScope, { recursive: true });
    await writeFile(file, 'outside');
    await mkdir(root, { recursive: true });
    await symlink(outsideScope, join(root, 'pipeline-editor'));
    await retainWorkflowTranscripts(Date.parse(GOLDEN_START_TIME));
    expect(await readFile(file, 'utf8')).toBe('outside');
    await rm(root, { recursive: true });
    await symlink(outside, root);
    await retainWorkflowTranscripts(Date.parse(GOLDEN_START_TIME));
    expect(await readFile(file, 'utf8')).toBe('outside');
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously the cold purge removed dirname(target) even after the sealed
// helper refused it, following a linked audit root out of the data directory.
it('cold purge never removes an empty scope directory through a linked audit root', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  const root = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
  );
  const outside = join(host.dataRoot, 'outside-purge-root');
  const outsideScope = join(outside, 'pipeline-editor');
  try {
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'linked-root-purge',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    await mkdir(outsideScope, { recursive: true });
    await mkdir(dirname(root), { recursive: true });
    await symlink(outside, root);
    const index = getAgentObservabilityTranscriptIndexDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    await mkdir(dirname(index), { recursive: true });
    await writeFile(
      index,
      JSON.stringify({
        version: 1,
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        entryId: entry.id,
        eventType: entry.eventType,
        startedAt: entry.startedAt,
        transcriptPath: auditTranscriptPath(entry),
      }) + '\n',
    );
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    await reader.purgePersistedWorktreeData(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
    );
    expect((await stat(outsideScope)).isDirectory()).toBe(true);
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously the index-only legacy path mismatched the sealed-only candidate.
it('purges a legacy workflow index sidecar without an audit row', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'legacy-index-only',
        eventType: 'chat_summary',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Title',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    const path = getAgentObservabilityTranscriptFilePath(entry);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '{"result":"legacy-secret"}\n');
    const index = getAgentObservabilityTranscriptIndexDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    await mkdir(dirname(index), { recursive: true });
    await writeFile(
      index,
      JSON.stringify({
        version: 1,
        entryId: entry.id,
        eventType: entry.eventType,
        startedAt: entry.startedAt,
        projectId: entry.projectId,
        worktreeId: entry.worktreeId,
        transcriptPath: path,
      }) + '\n',
    );
    await host.boot();
    const service = host.incarnations[0]?.service;
    if (!service) throw new Error('Service missing');
    await service.purgePersistedWorktreeData(
      PIPELINE_EDITOR_PROJECT_ID,
      'pipeline-editor',
    );
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously the probe buffered the entire tail and the reader accepted it as empty.
it('bounds reads of an oversized unterminated sealed frame', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__oversized-frame',
  };
  const path = join(
    host.dataRoot,
    'workflow-assistant-chats-v1',
    'audit-transcripts',
    identity.scopeId,
    identity.auditFileId + '.cwfenc',
  );
  let readBytes = 0;
  try {
    installReviewVault(host.dataRoot);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      Buffer.alloc(WORKFLOW_TRANSCRIPT_MAX_FRAME_BYTES + 1024 * 1024, 65),
    );
    setWorkflowTranscriptFsForTesting({
      writeAt: async (handle, contents, position): Promise<void> => {
        await handle.write(contents, position);
      },
      truncate: (handle, length): Promise<void> => handle.truncate(length),
      read: async (
        handle,
        buffer,
        length,
        position,
      ): Promise<{ bytesRead: number }> => {
        const result = await handle.read(buffer, 0, length, position);
        readBytes += result.bytesRead;
        return result;
      },
    });
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
    expect(readBytes).toBeGreaterThan(0);
    expect(readBytes).toBeLessThanOrEqual(
      WORKFLOW_TRANSCRIPT_MAX_FRAME_BYTES + 64 * 1024,
    );
    await expect(readWorkflowTranscript(identity)).rejects.toThrow(
      'frame exceeds budget',
    );
    // A cold append (no cached verified length) must also stop at the frame
    // budget instead of reading the whole unverified suffix first.
    forgetWorkflowTranscript(path);
    readBytes = 0;
    const before = (await stat(path)).size;
    await expect(
      appendWorkflowTranscript(identity, ['{"result":"refused"}']),
    ).rejects.toThrow('frame exceeds budget');
    expect(readBytes).toBeGreaterThan(0);
    expect(readBytes).toBeLessThanOrEqual(
      WORKFLOW_TRANSCRIPT_MAX_FRAME_BYTES + 64 * 1024,
    );
    expect((await stat(path)).size).toBe(before);
  } finally {
    setWorkflowTranscriptFsForTesting(undefined);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Previously revival decrypted the full sidecar before consulting the cached budget.
it('reuses the cached logical budget across successive late sealed appends', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const vault = installReviewVault(host.dataRoot);
    // The vault is frozen, so count opens through a wrapper instead of a spy.
    const opens = jest.fn(
      (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): ReturnType<WorkflowSealedStorage['open']> => vault.open(...args),
    );
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: opens,
    };
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const start = chatStart('late-budget-cache', 'claude', {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      assistantMode: 'pipeline-editor',
    });
    writer.startChatTurn(start);
    writer.observeChatEvent(start.projectId, start.worktreeId, start.chatId, {
      type: 'result',
      result: 'initial content',
    });
    writer.completeChatTurn(
      start.projectId,
      start.worktreeId,
      start.chatId,
      'success',
    );
    await writer.flush();
    opens.mockClear();
    for (let index = 0; index < 3; index += 1) {
      await writer.appendFinalizedChatTranscriptRecord(
        start.projectId,
        start.worktreeId,
        start.chatId,
        { type: 'result', result: `late-${index}` },
      );
      await writer.flush();
    }
    expect(opens).not.toHaveBeenCalled();
    opens.mockRestore();
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously a failed rollback left authenticated rejected frames visible to readers.
it('quarantines rejected frames when both append and rollback fail, then repairs before writing', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__quarantine',
  };
  try {
    installReviewVault(host.dataRoot);
    const marker = '{"type":"canopy_transcript_truncated"}';
    await appendWorkflowTranscript(identity, [marker]);
    setWorkflowTranscriptFsForTesting({
      writeAt: async (handle, contents, position): Promise<void> => {
        await handle.write(contents, position);
        throw new Error('Injected append failure');
      },
      truncate: (): Promise<void> =>
        Promise.reject(new Error('Injected truncate failure')),
      rename: (): Promise<void> =>
        Promise.reject(new Error('Injected rename failure')),
    });
    await expect(
      appendWorkflowTranscript(identity, [
        '{"type":"result","result":"rejected-secret"}',
      ]),
    ).rejects.toThrow('Injected append failure');
    expect(await readWorkflowTranscript(identity)).toBe(marker + '\n');
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
    setWorkflowTranscriptFsForTesting(undefined);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"accepted"}',
    ]);
    const result = await readWorkflowTranscript(identity);
    expect(result).toContain('accepted');
    expect(result).not.toContain('rejected-secret');
  } finally {
    setWorkflowTranscriptFsForTesting(undefined);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously the root itself was trusted after realpath, even through a linked parent.
it('anchors sealed retention reads and appends below the canonical data directory', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2020-01-01__redirected-parent',
  };
  try {
    const vault = installReviewVault(host.dataRoot);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"outside-secret"}',
    ]);
    const parent = join(host.dataRoot, 'workflow-assistant-chats-v1');
    const outside = join(host.dataRoot, 'outside-parent-target');
    await rename(parent, outside);
    await symlink(outside, parent);
    const outsideFile = join(
      outside,
      'audit-transcripts',
      identity.scopeId,
      identity.auditFileId + '.cwfenc',
    );
    const before = await readFile(outsideFile);
    // The vault is frozen, so count opens through a wrapper instead of a spy.
    const opens = jest.fn(
      (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): ReturnType<WorkflowSealedStorage['open']> => vault.open(...args),
    );
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: opens,
    };
    await expect(readWorkflowTranscript(identity)).rejects.toThrow(
      'Unsafe workflow transcript',
    );
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
    expect(opens).not.toHaveBeenCalled();
    await retainWorkflowTranscripts(Date.parse(GOLDEN_START_TIME));
    await expect(
      appendWorkflowTranscript(identity, ['{"result":"must-not-write"}']),
    ).rejects.toThrow('Unsafe workflow transcript');
    expect(await readFile(outsideFile)).toEqual(before);
    opens.mockRestore();
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously the forged projectId demoted a scheduler workflow identity to plaintext.
it('refuses a cold title helper whose journal project disagrees with its encoded workflow identity', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const original: AgentAuditEntry = {
      ...helperEntry({
        taskKey: `helper:chat-summary:${PIPELINE_EDITOR_PROJECT_ID}/pipeline-editor/private-chat:123`,
        eventType: 'chat_summary',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Title',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      status: 'success',
      hasTranscript: true,
    };
    const forged = { ...original, projectId: PROJECT };
    const audit = getAgentObservabilityAuditDayFilePath(
      GOLDEN_START_TIME.slice(0, 10),
    );
    const plaintext = getAgentObservabilityTranscriptFilePath(original);
    await mkdir(dirname(audit), { recursive: true });
    await mkdir(dirname(plaintext), { recursive: true });
    await writeFile(audit, JSON.stringify(forged) + '\n');
    await writeFile(
      plaintext,
      '{"type":"result","result":"forged-private-title"}\n',
    );
    await host.boot();
    const reader = host.incarnations[0]?.service;
    if (!reader) throw new Error('Reader missing');
    expect(await reader.loadTranscript(original)).toEqual({
      type: 'not_available',
    });
  } finally {
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
});

// Previously a vault read error seeded a zero-byte budget and accepted the failed record.
it('retries late sealed budget discovery after a vault failure instead of caching zero', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    const vault = installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const start = chatStart('late-budget-vault-recovery', 'claude', {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      assistantMode: 'pipeline-editor',
    });
    writer.startChatTurn(start);
    writer.observeChatEvent(start.projectId, start.worktreeId, start.chatId, {
      type: 'result',
      result: 'original-record',
    });
    writer.completeChatTurn(
      start.projectId,
      start.worktreeId,
      start.chatId,
      'success',
    );
    await writer.flush();
    const entry = (await writer.loadHistory({})).entries.find(
      (row) => row.chatId === start.chatId,
    );
    if (!entry) throw new Error('Finalized entry missing');
    const before = await readFile(auditTranscriptPath(entry));
    await host.boot();
    const reader = host.incarnations[1]?.service;
    if (!reader) throw new Error('Reader missing');
    // Wait for startup availability to finish before injecting the discovery error.
    const hydrated = new Promise<void>((resolve) => {
      reader.subscribe((event) => {
        if (
          event.type === 'snapshot' &&
          event.snapshot.recentEntries.some(
            (row) => row.id === entry.id && row.hasTranscript,
          )
        )
          resolve();
      });
    });
    await reader.start();
    await hydrated;
    // The vault is frozen, so count opens through a wrapper instead of a spy.
    const opens = jest.fn(
      (
        ...args: Parameters<WorkflowSealedStorage['open']>
      ): ReturnType<WorkflowSealedStorage['open']> => vault.open(...args),
    );
    mockWorkflowVault = {
      seal: (
        ...args: Parameters<WorkflowSealedStorage['seal']>
      ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
      open: opens,
    };
    opens.mockRejectedValueOnce(new Error('Injected vault discovery error'));
    await reader.appendFinalizedChatTranscriptRecord(
      start.projectId,
      start.worktreeId,
      start.chatId,
      { type: 'result', result: 'dropped-discovery-record' },
    );
    await reader.flush();
    expect(await readFile(auditTranscriptPath(entry))).toEqual(before);
    expect(opens).toHaveBeenCalledTimes(1);
    opens.mockClear();
    await reader.appendFinalizedChatTranscriptRecord(
      start.projectId,
      start.worktreeId,
      start.chatId,
      { type: 'result', result: 'accepted-after-discovery-recovery' },
    );
    await reader.flush();
    expect(opens).toHaveBeenCalled();
    const identity = workflowTranscriptIdentity(entry);
    if (!identity) throw new Error('Identity missing');
    const text = await readWorkflowTranscript(identity);
    expect(text).toContain('original-record');
    expect(text).toContain('accepted-after-discovery-recovery');
    expect(text).not.toContain('dropped-discovery-record');
    opens.mockRestore();
  } finally {
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Previously complete authenticated frames were visible before appendFile settled.
it('hides uncommitted frames from readers and probes during a failing sealed append', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  const identity = {
    scopeId: 'pipeline-editor',
    auditFileId: '2026-10-20__inflight-read',
  };
  let release: () => void = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = (): void => undefined;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let settled: Promise<void> | undefined;
  try {
    installReviewVault(host.dataRoot);
    const marker = '{"type":"canopy_transcript_truncated"}';
    await appendWorkflowTranscript(identity, [marker]);
    setWorkflowTranscriptFsForTesting({
      writeAt: async (handle, contents, position): Promise<void> => {
        await handle.write(contents, position);
        entered();
        await gate;
        throw new Error('Injected in-flight append failure');
      },
      truncate: (handle, length): Promise<void> => handle.truncate(length),
    });
    const append = appendWorkflowTranscript(identity, [
      '{"type":"result","result":"uncommitted-secret"}',
    ]);
    settled = expect(append).rejects.toThrow(
      'Injected in-flight append failure',
    );
    await Promise.race([
      entering,
      settled.then((): never => {
        throw new Error('Append did not enter gate');
      }),
    ]);
    expect(await readWorkflowTranscript(identity)).toBe(marker + '\n');
    expect(await workflowTranscriptHasDisplayableRecord(identity)).toBe(false);
    await expect(
      appendWorkflowTranscript(identity, ['{"result":"overlap"}']),
    ).rejects.toThrow('Workflow append already active');
    release();
    await settled;
    expect(await readWorkflowTranscript(identity)).toBe(marker + '\n');
    setWorkflowTranscriptFsForTesting(undefined);
    await appendWorkflowTranscript(identity, [
      '{"type":"result","result":"committed-after-recovery"}',
    ]);
    expect(await readWorkflowTranscript(identity)).toContain(
      'committed-after-recovery',
    );
  } finally {
    release();
    await settled;
    setWorkflowTranscriptFsForTesting(undefined);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Previously firstAppendSucceeded suppressed the recovery publication on a
// finalized state whose earlier successful append had since been invalidated.
it('republishes a finalized workflow row when a later append restores availability', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    await host.boot();
    const writer = host.incarnations[0]?.service;
    if (!writer) throw new Error('Writer missing');
    const entry: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'recovered-publication',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
    };
    const updates: boolean[] = [];
    const unsubscribe = writer.subscribe((event) => {
      if (event.type === 'entries')
        for (const row of event.entries)
          if (row.id === entry.id) updates.push(row.hasTranscript);
    });
    writer.startObservedTask('recovered-publication', entry);
    writer.appendTranscriptRecord('recovered-publication', {
      type: 'result',
      result: 'first-success',
    });
    await writer.flush();
    expect(updates).toContain(true);
    mockWorkflowAppend = (): Promise<void> =>
      Promise.reject(new Error('Injected second append failure'));
    writer.appendTranscriptRecord('recovered-publication', {
      type: 'result',
      result: 'second-failure',
    });
    await writer.flush();
    mockWorkflowAppend = undefined;
    // Keep the same firstAppendSucceeded state alive across finalization.
    writer.appendTranscriptRecord('recovered-publication', {
      type: 'result',
      result: 'third-success',
    });
    writer.finalizeObservedTask('recovered-publication', 'success');
    expect(updates[updates.length - 1]).toBe(false);
    updates.length = 0;
    await writer.flush();
    expect(updates).toContain(true);
    expect(
      writer.loadSnapshot().recentEntries.find((row) => row.id === entry.id)
        ?.hasTranscript,
    ).toBe(true);
    unsubscribe();
  } finally {
    mockWorkflowAppend = undefined;
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// Previously the double failure left an ordinary .cwfenc containing rejected
// authenticated frames; a new process had no memory of the committed boundary.
it('durably quarantines rejected appends across restart and collects rejected siblings in retention and both purges', async () => {
  useGoldenTimers();
  const host = createDesktopHost(setCurrentService);
  host.setClock(GOLDEN_START_TIME);
  try {
    installReviewVault(host.dataRoot);
    for (const cleanup of ['retention', 'live', 'cold']) {
      const entry: AgentAuditEntry = {
        ...helperEntry({
          taskKey: `durable-quarantine-${cleanup}`,
          eventType: 'pipeline_editor',
          provider: 'claude',
          model: CLAUDE_MODEL,
          label: 'Workflow',
          startedAt: '2026-10-01T09:00:00.000Z',
        }),
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: 'pipeline-editor',
        status: 'success',
        hasTranscript: true,
      };
      const identity = workflowTranscriptIdentity(entry);
      if (!identity) throw new Error('Identity missing');
      const path = auditTranscriptPath(entry);
      const rejected = path + '.rejected';
      await appendWorkflowTranscript(identity, [
        '{"type":"result","result":"previous-committed"}',
      ]);
      setWorkflowTranscriptFsForTesting({
        writeAt: async (handle, contents, position): Promise<void> => {
          await handle.write(contents, position);
          throw new Error('Injected durable append failure');
        },
        truncate: (): Promise<void> =>
          Promise.reject(new Error('Injected durable rollback failure')),
      });
      await expect(
        appendWorkflowTranscript(identity, [
          '{"type":"result","result":"rejected-durable-secret"}',
        ]),
      ).rejects.toThrow('Injected durable append failure');
      setWorkflowTranscriptFsForTesting(undefined);
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await stat(rejected)).isFile()).toBe(true);
      const audit = getAgentObservabilityAuditDayFilePath(
        entry.startedAt.slice(0, 10),
      );
      await mkdir(dirname(audit), { recursive: true });
      await writeFile(audit, JSON.stringify(entry) + '\n');
      await host.boot();
      const reader = host.incarnations[host.incarnations.length - 1]?.service;
      if (!reader) throw new Error('Reader missing');
      expect(await reader.loadTranscript(entry)).toEqual({
        type: 'not_available',
      });
      // Load a new module graph too: no committed-limit or verified-length maps.
      let restarted: typeof WorkflowTranscripts | undefined;
      jest.isolateModules(() => {
        restarted = jest.requireActual<typeof WorkflowTranscripts>(
          '../workflow-transcripts',
        );
      });
      if (!restarted) throw new Error('Restarted storage missing');
      expect(
        await restarted.workflowTranscriptHasDisplayableRecord(identity),
      ).toBe(false);
      await restarted.appendWorkflowTranscript(identity, [
        '{"type":"result","result":"fresh-after-restart"}',
      ]);
      const recovered = await restarted.readWorkflowTranscript(identity);
      expect(recovered).toContain('fresh-after-restart');
      expect(recovered).not.toContain('rejected-durable-secret');
      expect(recovered).not.toContain('previous-committed');
      // With neither audit nor index rows, rejected siblings must still collect.
      await rm(audit);
      if (cleanup === 'retention')
        await restarted.retainWorkflowTranscripts(
          Date.parse(GOLDEN_START_TIME),
        );
      else if (cleanup === 'live')
        await reader.purgeWorktreeData(
          PIPELINE_EDITOR_PROJECT_ID,
          'pipeline-editor',
        );
      else
        await reader.purgePersistedWorktreeData(
          PIPELINE_EDITOR_PROJECT_ID,
          'pipeline-editor',
        );
      await expect(stat(rejected)).rejects.toMatchObject({ code: 'ENOENT' });
      // The sealed sidecar is flushed before its rows; a crash can orphan it.
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally {
    setWorkflowTranscriptFsForTesting(undefined);
    mockWorkflowVault = undefined;
    await disposeAll(host);
    restoreGoldenEnvironment(setCurrentService);
  }
}, 15_000);

// CAN-8244 phase 01f2: a workflow assistant scope's audit rows and
// transcripts leave main only toward the scope's pinned owner.
describe('workflow scope audit reads', () => {
  const SCOPE = 'wf-4d5e6f70-8192-4a34-b5c6-d7e8f90a1b2c';
  const ORG_A: WorkspaceContext = {
    kind: 'organization',
    organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
  };
  let selected: WorkspaceContext;

  beforeEach(() => {
    selected = ORG_A;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (scopeId) =>
        Promise.resolve(scopeId === SCOPE ? ORG_A : null),
      selectedOwner: () => Promise.resolve(selected),
    });
    setWorkflowScopeSelectedOwnerReader(() => selected);
  });

  afterEach(() => {
    setWorkflowScopeOwnerSourcesForTesting(null);
    setWorkflowScopeSelectedOwnerReader(null);
  });

  it('reads a workflow scope transcript only for its pinned owner', async () => {
    useGoldenTimers();
    const host = createDesktopHost(setCurrentService);
    host.setClock(GOLDEN_START_TIME);
    try {
      const vault = installReviewVault(host.dataRoot);
      await host.boot();
      const writer = host.incarnations[0]?.service;
      if (!writer) throw new Error('Writer missing');
      const entry: AgentAuditEntry = {
        ...helperEntry({
          taskKey: 'owner-read',
          eventType: 'pipeline_editor',
          provider: 'claude',
          model: CLAUDE_MODEL,
          label: 'Workflow',
          startedAt: GOLDEN_START_TIME,
        }),
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: SCOPE,
      };
      const identity = workflowTranscriptIdentity(entry);
      if (!identity) throw new Error('Identity missing');
      await appendWorkflowTranscript(identity, [
        '{"type":"result","result":"org-a-transcript"}',
      ]);
      writer.startObservedTask('owner-read', entry);
      writer.finalizeObservedTask('owner-read', 'success');
      await writer.flush();
      const read = await writer.loadTranscript(entry);
      expect(read.type).toBe('success');
      expect(JSON.stringify(read)).toContain('org-a-transcript');
      // Refused before the read: nothing is decrypted for another owner.
      let opened = 0;
      let release: () => void = (): void => undefined;
      let entered: () => void = (): void => undefined;
      let gate: Promise<void> = Promise.resolve();
      mockWorkflowVault = {
        seal: (
          ...args: Parameters<WorkflowSealedStorage['seal']>
        ): ReturnType<WorkflowSealedStorage['seal']> => vault.seal(...args),
        open: async (
          ...args: Parameters<WorkflowSealedStorage['open']>
        ): Promise<Awaited<ReturnType<WorkflowSealedStorage['open']>>> => {
          opened += 1;
          entered();
          await gate;
          return vault.open(...args);
        },
      };
      mockRefusedWorkflowScopes.add(`${PIPELINE_EDITOR_PROJECT_ID}/${SCOPE}`);
      expect(await writer.loadTranscript(entry)).toEqual({
        type: 'not_available',
      });
      expect(opened).toBe(0);
      // Refused while the read runs: its result is not returned.
      mockRefusedWorkflowScopes.clear();
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entering = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = writer.loadTranscript(entry);
      await entering;
      mockRefusedWorkflowScopes.add(`${PIPELINE_EDITOR_PROJECT_ID}/${SCOPE}`);
      release();
      expect(await held).toEqual({ type: 'not_available' });
    } finally {
      mockRefusedWorkflowScopes.clear();
      await disposeAll(host);
      restoreGoldenEnvironment(setCurrentService);
    }
  });

  it('leaves hidden workflow rows out of audit history, overview and the audit events stream, live or replayed', async () => {
    const row = (worktreeId: string): AgentAuditEntry => ({
      ...helperEntry({
        taskKey: worktreeId,
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId,
    });
    const workflowRow = row(SCOPE);
    const sharedRow = row('pipeline-editor');
    const listeners: Array<(event: AgentObservabilityUpdateEvent) => void> = [];
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    const raw: ObservabilityReadModel = {
      loadAuditOverview: () => ({
        version: 1,
        historicalMode: 'forward-only',
        retentionDays: 30,
        recentEntries: [workflowRow, sharedRow],
      }),
      loadHistory: () => Promise.resolve({ entries: [workflowRow, sharedRow] }),
      loadTranscript: unused,
      loadUsageTimeseries: unused,
      loadUsageMetrics: unused,
      loadUsageMetricsView: unused,
      loadUsageTabSummary: unused,
      getRetentionDays: () => 30,
      subscribe: (listener): (() => void) => {
        listeners.push(listener);
        return (): void => undefined;
      },
    };
    const model = withWorkflowScopeAccess(raw);
    // The wrapped model.subscribe feeds the stream's audit journal unfiltered;
    // the stream filters each item as it is emitted.
    const adapter = createCoreObservabilityAdapter(() => Promise.resolve(raw));
    const context: CanopyHandlerContext = {
      requestId: 'request-1',
      caller: {
        principalId: 'portal:abc',
        clientInstanceId: 'test',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.observability.read'],
      },
      metadata: {},
      signal: new AbortController().signal,
    };
    type AuditEventsItem = Parameters<
      Parameters<
        (typeof adapter.streams)['core.observability.audit.events']
      >[2]['emitAt']
    >[1];
    type Emitted = { cursor: CanopyStreamCursor; item: AuditEventsItem };
    type Opened = {
      emitted: Emitted[];
      endedWith: () => string | undefined;
      stop: () => void;
    };
    const open = async (cursor: CanopyStreamCursor | null): Promise<Opened> => {
      const emitted: Emitted[] = [];
      let endCode: string | undefined;
      const stop = await adapter.streams['core.observability.audit.events'](
        { cursor },
        context,
        {
          emit: () => null,
          emitAt: (at, item) => {
            emitted.push({ cursor: at, item });
            return at;
          },
          end: (_outcome, error) => {
            endCode = error?.code ?? 'ended';
          },
          endAt: () => undefined,
        },
      );
      return {
        emitted,
        endedWith: () => endCode,
        stop: stop ?? ((): void => undefined),
      };
    };
    const entriesOf = (emitted: Emitted[]): AgentAuditEntry[] =>
      emitted.flatMap(({ item }) =>
        item.kind === 'entries' ? item.entries : [],
      );
    const overviewCursor = (opened: Opened): CanopyStreamCursor => {
      const first = opened.emitted[0];
      if (first?.item.kind !== 'overview') throw new Error('No overview');
      return first.cursor;
    };
    const SNAPSHOT_REQUIRED = 'core.observability.snapshotRequired';

    selected = { kind: 'personal' };
    expect((await model.loadHistory({})).entries).toEqual([sharedRow]);
    expect(model.loadAuditOverview().recentEntries).toEqual([sharedRow]);
    const personal = await open(null);
    const personalStart = overviewCursor(personal);
    listeners[0]?.({ type: 'entries', entries: [workflowRow] });
    listeners[0]?.({ type: 'entries', entries: [sharedRow] });
    expect(entriesOf(personal.emitted)).toEqual([sharedRow]);

    // Another owner is selected: the open stream ends at its next item
    // instead of carrying on with cursors that skipped org A's row.
    selected = ORG_A;
    expect((await model.loadHistory({})).entries).toEqual([
      workflowRow,
      sharedRow,
    ]);
    listeners[0]?.({ type: 'entries', entries: [sharedRow] });
    expect(entriesOf(personal.emitted)).toEqual([sharedRow]);
    expect(personal.endedWith()).toBe(SNAPSHOT_REQUIRED);
    personal.stop();

    // A cursor issued under Personal does not resume under org A, so org A
    // starts again from an overview, which holds its row.
    await expect(open(personalStart)).rejects.toMatchObject({
      payload: { code: SNAPSHOT_REQUIRED },
    });
    const pinned = await open(null);
    const pinnedStart = overviewCursor(pinned);
    const overview = pinned.emitted[0]?.item;
    expect(
      overview?.kind === 'overview' ? overview.overview.recentEntries : [],
    ).toEqual([workflowRow, sharedRow]);
    pinned.stop();

    // The journal kept every row: org A resuming from its own cursor gets
    // the row published since, and Personal cannot resume from that cursor.
    listeners[0]?.({ type: 'entries', entries: [workflowRow] });
    const resumed = await open(pinnedStart);
    expect(entriesOf(resumed.emitted)).toEqual([workflowRow]);
    resumed.stop();
    selected = { kind: 'personal' };
    await expect(open(pinnedStart)).rejects.toMatchObject({
      payload: { code: SNAPSHOT_REQUIRED },
    });
  });

  it('fills audit history pages past hidden workflow rows and never pages from one', async () => {
    let switchDuringRefill = (): void => undefined;
    const row = (id: string, worktreeId: string): AgentAuditEntry => ({
      ...helperEntry({
        taskKey: id,
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      id,
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId,
    });
    const rows = [
      row('shared-1', 'pipeline-editor'),
      row('workflow-1', SCOPE),
      row('workflow-2', SCOPE),
      row('shared-2', 'pipeline-editor'),
      row('shared-3', 'pipeline-editor'),
    ];
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    // Pages the way the service does: by position, the cursor naming the
    // last row of the page.
    const model = withWorkflowScopeAccess({
      loadAuditOverview: () => ({
        version: 1,
        historicalMode: 'forward-only',
        retentionDays: 30,
        recentEntries: [],
      }),
      loadHistory: (request) => {
        if (request.cursor !== undefined) switchDuringRefill();
        const limit = request.limit ?? 50;
        const start =
          request.cursor === undefined
            ? 0
            : rows.findIndex((entry) => entry.id === request.cursor) + 1;
        const page = rows.slice(start, start + limit);
        return Promise.resolve({
          entries: page,
          nextCursor:
            start + limit < rows.length ? page[page.length - 1]?.id : undefined,
        });
      },
      loadTranscript: unused,
      loadUsageTimeseries: unused,
      loadUsageMetrics: unused,
      loadUsageMetricsView: unused,
      loadUsageTabSummary: unused,
      getRetentionDays: () => 30,
      subscribe: (): (() => void) => (): void => undefined,
    });
    const ids = (entries: AgentAuditEntry[]): string[] =>
      entries.map((entry) => entry.id);

    selected = { kind: 'personal' };
    const first = await model.loadHistory({ limit: 2 });
    expect(ids(first.entries)).toEqual(['shared-1', 'shared-2']);
    expect(first.nextCursor).toBe('shared-2');
    const second = await model.loadHistory({
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(ids(second.entries)).toEqual(['shared-3']);
    expect(second.nextCursor).toBeUndefined();

    selected = ORG_A;
    const pinned = await model.loadHistory({ limit: 2 });
    expect(ids(pinned.entries)).toEqual(['shared-1', 'workflow-1']);
    expect(pinned.nextCursor).toBe('workflow-1');

    // A page filled from several reads is refused when the owner changes
    // between them, rather than mixing two owners' rows.
    selected = { kind: 'personal' };
    switchDuringRefill = (): void => {
      selected = ORG_A;
    };
    await expect(model.loadHistory({ limit: 2 })).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
  });

  it('resolves the owners of overview rows before an overview is served', async () => {
    const workflowRow: AgentAuditEntry = {
      ...helperEntry({
        taskKey: 'cold-overview',
        eventType: 'pipeline_editor',
        provider: 'claude',
        model: CLAUDE_MODEL,
        label: 'Workflow',
        startedAt: GOLDEN_START_TIME,
      }),
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
    };
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    const raw: ObservabilityReadModel = {
      loadAuditOverview: () => ({
        version: 1,
        historicalMode: 'forward-only',
        retentionDays: 30,
        recentEntries: [workflowRow],
      }),
      loadHistory: unused,
      loadTranscript: unused,
      loadUsageTimeseries: unused,
      loadUsageMetrics: unused,
      loadUsageMetricsView: unused,
      loadUsageTabSummary: unused,
      getRetentionDays: () => 30,
      subscribe: (): (() => void) => (): void => undefined,
    };
    const adapter = createCoreObservabilityAdapter(() => Promise.resolve(raw));
    const context: CanopyHandlerContext = {
      requestId: 'request-1',
      caller: {
        principalId: 'portal:abc',
        clientInstanceId: 'test',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.observability.read'],
      },
      metadata: {},
      signal: new AbortController().signal,
    };
    // A cold cache, and a registry read that settles only after a timer,
    // as a file read does: no microtask ordering can make it pass.
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (scopeId) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(scopeId === SCOPE ? ORG_A : null), 5),
        ),
      selectedOwner: () => Promise.resolve(selected),
    });
    await expect(
      adapter.queries['core.observability.summary.get'](
        { kind: 'overview' },
        context,
      ),
    ).resolves.toMatchObject({
      kind: 'overview',
      overview: { recentEntries: [workflowRow] },
    });
    // A cold cache, and a registry read that settles only after a timer,
    // as a file read does: no microtask ordering can make it pass.
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (scopeId) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(scopeId === SCOPE ? ORG_A : null), 5),
        ),
      selectedOwner: () => Promise.resolve(selected),
    });
    const overviews: unknown[] = [];
    const stop = await adapter.streams['core.observability.audit.events'](
      { cursor: null },
      context,
      {
        emit: () => null,
        emitAt: (at, item) => {
          if (item.kind === 'overview')
            overviews.push(item.overview.recentEntries);
          return at;
        },
        end: () => undefined,
        endAt: () => undefined,
      },
    );
    stop?.();
    expect(overviews).toEqual([[workflowRow]]);
  });
});
