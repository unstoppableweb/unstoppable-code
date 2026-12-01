// CAN-8034: every failed chat turn reports `failure_code`, the runtime state
// it ended in, from a closed set. Drives the real service on the CAN-5065
// golden host, records what its instrumentation receives, and projects each
// `chat:turn_end` through the PostHog operation tracker, so only declared
// keys and fixed values can reach PostHog.
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import {
  createPostHogOperationTracker,
  DESKTOP_OPERATIONS,
} from '@canopy/desktop-instrumentation/operations';
import type * as NodeInstrumentationModule from '@canopy/desktop-instrumentation/node';
import type { OpenAiPricingCacheState } from '../../openai-pricing/pricing-client';
import type { ObservabilityService } from '../service';
import { CodexTurnTransportFailureError } from '@canopy/execution-engine/node/codex-runtime/transport-errors';
import {
  claudeQueryFailureState,
  codexTurnFailureState,
  turnEndStateStamp,
  type TurnEndState,
} from '../../agents/turn-end-state';
import { CHAT_TURN_FAILURE_CODES } from '../chat-turn-failure';
import {
  GOLDEN_PRICING_STATE,
  createDesktopHost,
  disposeAll,
  goldenAccount,
  restoreGoldenEnvironment,
  useGoldenTimers,
} from './golden/desktop-host';
import { PROJECT, WORKTREE, chatStart } from './golden/fixtures';
import {
  runGoldenScenario,
  type GoldenScenarioContext,
} from './golden/harness';

const mockPricing = GOLDEN_PRICING_STATE;
const mockAccount = goldenAccount;
const mockRecords: NodeInstrumentationModule.NodeInstrumentationRecord[] = [];

/** The incarnation `getObservabilityService()` returns to producers. */
let mockCurrentService: unknown = null;
function setCurrentService(service: unknown): void {
  mockCurrentService = service;
}

jest.mock('@canopy/desktop-instrumentation/node', () => {
  const actual = jest.requireActual<typeof NodeInstrumentationModule>(
    '@canopy/desktop-instrumentation/node',
  );
  return {
    ...actual,
    createNodeInstrumentation:
      (): NodeInstrumentationModule.NodeInstrumentation =>
        actual.createNodeInstrumentation({
          sink: (record): void => {
            mockRecords.push(record);
          },
        }),
  };
});
jest.mock('../index', () => ({
  getObservabilityService: (): unknown => mockCurrentService,
  peekObservabilityService: (): unknown => mockCurrentService,
}));
jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<{
    auditRetentionDays: number;
    cursorEnabled: boolean;
    copilotEnabled: boolean;
  }> =>
    Promise.resolve({
      auditRetentionDays: 7,
      cursorEnabled: false,
      copilotEnabled: false,
    }),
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
jest.mock('../../antigravity/feature-flag', () => ({
  isAntigravityHarnessEnabled: (): boolean => false,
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

jest.setTimeout(120_000);

/** Text no PostHog property may ever carry. */
const PRIVATE_TEXT = [
  '/Users/someone/project/secret.ts',
  'sk-ant-api03-not-a-real-key',
  'the provider said no',
];
const ERROR_TEXT = PRIVATE_TEXT.join(' ');

interface Turn {
  chatId: string;
  provider: AgentProviderType;
  events?: readonly Record<string, unknown>[];
  status?: 'failure' | 'success' | 'cancelled';
  error?: string;
  setupFailure?: boolean;
}

interface FinishedTurn {
  record: NodeInstrumentationModule.NodeInstrumentationRecord;
  properties: Record<string, unknown>;
}

function codexError(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'result',
    is_error: true,
    result: ERROR_TEXT,
    subtype: 'codex_error',
    errors: [ERROR_TEXT],
    ...extra,
  };
}

/**
 * Runs each turn to its end on one booted service and returns, in order,
 * what instrumentation received for it and the PostHog properties it
 * projects to.
 */
async function finishTurns(turns: readonly Turn[]): Promise<FinishedTurn[]> {
  mockRecords.splice(0);
  const host = createDesktopHost(setCurrentService);
  try {
    await runGoldenScenario(host, {
      name: 'failure-codes',
      run: (context: GoldenScenarioContext): Promise<void> => {
        const service = context.ingest as unknown as ObservabilityService;
        for (const turn of turns) {
          context.ingest.startChatTurn(chatStart(turn.chatId, turn.provider));
          for (const event of turn.events ?? []) {
            context.ingest.observeChatEvent(
              PROJECT,
              WORKTREE,
              turn.chatId,
              event,
            );
          }
          service.completeChatTurn(
            PROJECT,
            WORKTREE,
            turn.chatId,
            turn.status ?? 'failure',
            turn.error,
            turn.setupFailure === true ? { setupFailure: true } : undefined,
          );
        }
        return Promise.resolve();
      },
    });
  } finally {
    await disposeAll(host);
  }
  const tracker = createPostHogOperationTracker();
  return mockRecords
    .filter(
      (record) =>
        record.kind !== 'error' &&
        record.kind !== 'operation_started' &&
        record.name === 'canopy.chat_turn',
    )
    .map((record) => {
      const event = tracker.finish(
        'canopy.chat_turn',
        record.kind === 'operation_failed'
          ? { status: 'failure', failureReason: record.failureReason }
          : { status: 'success' },
        'main',
        record.context === undefined ? undefined : { context: record.context },
      );
      return { record, properties: event?.properties ?? {} };
    });
}

/** An error shaped like the ones the SDK and the Node runtime throw. */
function runtimeError(fields: Record<string, unknown>): Error {
  return Object.assign(new Error(ERROR_TEXT), fields);
}

/** Wraps an error in Error.cause, as the app-server connection does. */
function wrapped(cause: unknown): Error {
  return Object.defineProperty(new Error(ERROR_TEXT), 'cause', {
    value: cause,
    enumerable: false,
  });
}

/** The terminal error event a session emits after stamping its state. */
function sessionTerminal(state: TurnEndState | null): Record<string, unknown> {
  return { type: 'error', error: ERROR_TEXT, ...turnEndStateStamp(state) };
}

async function failureCodes(turns: readonly Turn[]): Promise<unknown[]> {
  const finished = await finishTurns(turns);
  expect(finished).toHaveLength(turns.length);
  return finished.map(({ properties }) => properties.failure_code);
}

describe('chat:turn_end failure_code', () => {
  beforeEach(() => {
    useGoldenTimers();
  });
  afterEach(() => {
    restoreGoldenEnvironment(setCurrentService);
  });

  it('every failed turn carries the code for the state it ended in', async () => {
    const codes = await failureCodes([
      {
        chatId: 'claude-provider-result',
        provider: 'claude',
        events: [
          {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: ERROR_TEXT,
          },
        ],
      },
      {
        chatId: 'cursor-runner-result',
        provider: 'cursor',
        events: [{ type: 'error', error: ERROR_TEXT }],
      },
      {
        chatId: 'claude-child-exited',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            canopy_turn_end_state: 'child_exited',
          },
        ],
      },
      {
        chatId: 'claude-launch-failed',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            canopy_turn_end_state: 'child_launch_failed',
          },
        ],
      },
      {
        chatId: 'codex-thread-closing',
        provider: 'codex',
        events: [codexError({ codex_error_code: 'thread_closing' })],
      },
      {
        chatId: 'codex-request-timeout',
        provider: 'codex',
        events: [
          codexError({
            codex_error_code: 'app_server_request_timeout',
            codex_error_method: 'turn/start',
          }),
        ],
      },
      {
        chatId: 'codex-shared-restart',
        provider: 'codex',
        events: [codexError({ codex_error_code: 'app_server_shared_restart' })],
      },
      {
        chatId: 'claude-managed-session',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            canopy_turn_end_state: 'managed_session_failed',
          },
        ],
      },
      {
        chatId: 'claude-dispatch',
        provider: 'claude',
        error: ERROR_TEXT,
        setupFailure: true,
      },
      {
        chatId: 'claude-policy-refusal',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            error_code: 'model_policy_blocked',
          },
        ],
      },
      {
        chatId: 'codex-own-error',
        provider: 'codex',
        events: [codexError()],
      },
      {
        chatId: 'codex-provider-failed',
        provider: 'codex',
        events: [
          {
            type: 'codex',
            event: { type: 'turn.failed', error: { message: ERROR_TEXT } },
          },
          codexError(),
        ],
      },
      {
        chatId: 'claude-no-terminal',
        provider: 'claude',
        error: ERROR_TEXT,
      },
    ]);
    expect(codes).toEqual([
      'provider_error_result',
      'runner_error_result',
      'child_exited',
      'child_launch_failed',
      'transport_closed',
      'deadline',
      'shared_restart',
      'managed_session_failed',
      'dispatch_failed',
      'canopy_error',
      'canopy_error',
      'provider_error_result',
      'no_terminal_event',
    ]);
  });

  it('the stamp decides first, an unknown stamp is ignored, and a dispatch failure beats the terminal shape', async () => {
    const codes = await failureCodes([
      {
        chatId: 'stamp-over-marker',
        provider: 'codex',
        events: [
          codexError({
            codex_error_code: 'thread_closing',
            canopy_turn_end_state: 'child_exited',
          }),
        ],
      },
      {
        chatId: 'unknown-stamp',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            canopy_turn_end_state: 'something_new',
          },
        ],
      },
      {
        chatId: 'dispatch-over-shape',
        provider: 'claude',
        events: [{ type: 'error', error: ERROR_TEXT }],
        error: ERROR_TEXT,
        setupFailure: true,
      },
    ]);
    expect(codes).toEqual(['child_exited', 'canopy_error', 'dispatch_failed']);
  });

  it('successful and abandoned turns carry no code', async () => {
    const finished = await finishTurns([
      {
        chatId: 'succeeded',
        provider: 'claude',
        events: [{ type: 'result', is_error: false, result: 'done' }],
        status: 'success',
      },
      {
        chatId: 'cancelled',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            canopy_turn_end_state: 'child_exited',
          },
        ],
        status: 'cancelled',
      },
    ]);
    expect(finished.map(({ record }) => record.kind)).toEqual([
      'operation_succeeded',
      'operation_failed',
    ]);
    for (const { properties } of finished) {
      expect(properties).not.toHaveProperty('failure_code');
    }
  });

  it("a sub-agent's state never sets the root turn's code", async () => {
    const codes = await failureCodes([
      {
        chatId: 'sub-agent-only',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            parent_tool_use_id: 'tool-1',
            canopy_turn_end_state: 'child_exited',
          },
        ],
        error: ERROR_TEXT,
      },
    ]);
    expect(codes).toEqual(['no_terminal_event']);
  });

  it('failure_code is a declared chat:turn_end key and the stamp is not', () => {
    const { contextKeys } = DESKTOP_OPERATIONS['canopy.chat_turn'];
    expect(contextKeys).toContain('failure_code');
    expect(contextKeys).not.toContain('canopy_turn_end_state');
  });

  it('no stamp, error text or path reaches a PostHog property', async () => {
    const finished = await finishTurns([
      {
        chatId: 'stamped',
        provider: 'claude',
        events: [
          {
            type: 'error',
            error: ERROR_TEXT,
            canopy_turn_end_state: 'child_exited',
          },
        ],
      },
      {
        chatId: 'runner',
        provider: 'opencode',
        events: [{ type: 'error', error: ERROR_TEXT }],
      },
    ]);
    expect(finished).toHaveLength(2);
    for (const { properties } of finished) {
      expect(properties).not.toHaveProperty('canopy_turn_end_state');
      const values = JSON.stringify(Object.values(properties));
      for (const text of PRIVATE_TEXT) expect(values).not.toContain(text);
    }
  });

  describe('terminal events stamped by the sessions from real error shapes', () => {
    async function codeFor(
      provider: AgentProviderType,
      state: TurnEndState | null,
    ): Promise<unknown> {
      const [code] = await failureCodes([
        {
          chatId: 'session-stamped',
          provider,
          events: [sessionTerminal(state)],
        },
      ]);
      return code;
    }

    it('an SDK child that exited reports child_exited', async () => {
      const state = claudeQueryFailureState(
        runtimeError({ errorClass: 'process_exited_nonzero', exitCode: 1 }),
      );
      expect(await codeFor('claude', state)).toBe('child_exited');
    });

    it('an SDK spawn_failed reports child_launch_failed', async () => {
      const state = claudeQueryFailureState(
        runtimeError({ errorClass: 'spawn_failed', code: 'EAGAIN' }),
      );
      expect(await codeFor('claude', state)).toBe('child_launch_failed');
    });

    it('an SDK initialize timeout reports deadline', async () => {
      const state = claudeQueryFailureState(
        runtimeError({ errorClass: 'initialize_timeout' }),
      );
      expect(await codeFor('claude', state)).toBe('deadline');
    });

    it('a broken pipe wrapped in Error.cause reports transport_closed', async () => {
      const state = codexTurnFailureState(
        wrapped(runtimeError({ code: 'EPIPE', syscall: 'write' })),
        false,
      );
      expect(await codeFor('codex', state)).toBe('transport_closed');
    });

    it('a failed spawn wrapped the way the connection wraps it reports child_launch_failed', async () => {
      const state = codexTurnFailureState(
        wrapped(
          runtimeError({
            code: 'ENOENT',
            errno: -2,
            syscall: 'spawn provider-cli',
            path: 'provider-cli',
          }),
        ),
        false,
      );
      expect(await codeFor('codex', state)).toBe('child_launch_failed');
    });

    it('an app-server request timeout reports deadline', async () => {
      const state = codexTurnFailureState(
        new CodexTurnTransportFailureError(ERROR_TEXT, {
          codex_error_code: 'app_server_request_timeout',
          codex_error_method: 'turn/start',
        }),
        false,
      );
      expect(await codeFor('codex', state)).toBe('deadline');
    });

    it('a cause chain that loops ends and reports canopy_error', async () => {
      const looped = new Error(ERROR_TEXT);
      Object.defineProperty(looped, 'cause', { value: wrapped(looped) });
      const state = codexTurnFailureState(looped, false);
      expect(await codeFor('codex', state)).toBe('canopy_error');
    });
  });

  it('the failure code set is closed and in order', () => {
    expect(CHAT_TURN_FAILURE_CODES).toEqual([
      'provider_error_result',
      'runner_error_result',
      'child_exited',
      'child_launch_failed',
      'transport_closed',
      'deadline',
      'shared_restart',
      'managed_session_failed',
      'dispatch_failed',
      'canopy_error',
      'no_terminal_event',
      'unknown',
    ]);
  });
});
