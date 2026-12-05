// CAN-5096: a worktree chat turn on the local worker starts, updates and
// finalizes its audit entry through the agent ingest port, never through the
// desktop service, so observability:load-history,
// observability:load-transcript and observability:load-usage-metrics read the
// same records. The harness is CAN-4115's worker qualification harness.
import { isAgentDelegationTranscript } from '@canopy/protocol/delegation';
import { currentAgentWorkerContext } from '../../agent-runs/agent-worker-context';
import type { AgentSession } from '../../agents/types';
import type { inlineTurnRunsModule } from '../../__tests__/helpers/inline-agent-runs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as preferencesStore from '../../lib/preferences-store';
import * as localMemoryPolicy from '../../memory/local/policy';
import { localMemoryStore } from '../../memory/local/memory-store';
import { flushPendingMemoryUsageForScope } from '../../memory/local/usage';
import { dispatchWorktreeChatTurn } from '../worktree-chat-turn';

type ProviderHandler = (data: unknown) => void | Promise<void>;
interface FakeProvider {
  handler: ProviderHandler | undefined;
  frames: unknown[];
  contexts: Array<ReturnType<typeof currentAgentWorkerContext>>;
  sent: number;
  onAcquire: (() => void) | undefined;
  onRemoved: (() => void) | undefined;
  disposed: boolean;
}
const provider: FakeProvider = {
  handler: undefined,
  frames: [],
  contexts: [],
  sent: 0,
  onAcquire: undefined,
  onRemoved: undefined,
  disposed: false,
};

type RecordedCall = [string, ...unknown[]];
jest.mock(
  '../../observability',
  (): {
    getObservabilityService: () => never;
    peekObservabilityService: () => null;
  } => ({
    getObservabilityService: (): never => {
      throw new Error('service used directly');
    },
    peekObservabilityService: (): null => null,
  }),
);
jest.mock(
  '../../observability/ingest',
  (): {
    getExecutionObservabilityIngest: () => object;
    __calls: RecordedCall[];
  } => {
    const calls: RecordedCall[] = [];
    const methods = [
      'startChatTurn',
      'observeChatEvent',
      'completeChatTurn',
      'pauseChatTurn',
      'resumeChatTurn',
      'recordInjectedPromptForOpenChatTurn',
      'observeSteeringInput',
      'setChatTurnServedModel',
      'setChatTurnAccountProxyRouted',
      'beginClaudeQuery',
      'endClaudeQuery',
      'startObservedTask',
      'updateObservedTask',
      'finalizeObservedTask',
      'interruptMatchingEntries',
      'seedTranscript',
      'appendTranscriptRecord',
      'observeClaudeEvent',
      'appendFinalizedChatTranscriptRecord',
      'markObservedTaskAccountProxyRouted',
      'recordUsageMetricEvent',
      'recordCreatedPullRequest',
      'recordSessionDiagnostic',
      'recordAppDiagnostic',
    ];
    const port = Object.fromEntries(
      methods.map((method) => [
        method,
        (...args: unknown[]): void => {
          calls.push([method, ...args]);
        },
      ]),
    );
    return {
      getExecutionObservabilityIngest: (): object => port,
      __calls: calls,
    };
  },
);
jest.mock('../../agent-runs/turn-runs', () =>
  jest
    .requireActual<{
      inlineTurnRunsModule: typeof inlineTurnRunsModule;
    }>('../../__tests__/helpers/inline-agent-runs')
    .inlineTurnRunsModule(),
);
jest.mock('../../agents/session-event-router', () => ({
  ...jest.requireActual<object>('../../agents/session-event-router'),
  getLiveRoutedSession: (): undefined => undefined,
  getOrCreateRoutedSession: (
    _options: unknown,
    handler: ProviderHandler,
    _getWindow: unknown,
    lifecycle?: { onRemoved?: () => void },
  ): Promise<Partial<AgentSession>> => {
    provider.handler = handler;
    provider.onRemoved = lifecycle?.onRemoved;
    provider.contexts.push(currentAgentWorkerContext());
    provider.onAcquire?.();
    const methods: Partial<AgentSession> = {
      isDisposed: () => provider.disposed,
      sendMessage: () => {
        provider.sent += 1;
        provider.contexts.push(currentAgentWorkerContext());
        // Providers report output as it arrives, before the send returns.
        for (const frame of provider.frames) void provider.handler?.(frame);
      },
    };
    // Every other session member is a live setter the turn awaits.
    const session = new Proxy(methods, {
      get: (target, key): unknown =>
        key === 'then'
          ? undefined
          : ((key in target ? Reflect.get(target, key) : undefined) ??
            ((): Promise<void> => Promise.resolve())),
    });
    return Promise.resolve(session);
  },
}));
jest.mock('../../services/chat-state-service', () => ({
  getChatStateService: (): object => ({
    holdRuntimeHost: (): (() => void) => () => undefined,
    runWithScopeActivity: <T>(_scope: unknown, run: () => T): T => run(),
  }),
}));
jest.mock('../../services/chat-dispatch-authorization', () => ({
  ...jest.requireActual<object>('../../services/chat-dispatch-authorization'),
  consumeDispatchAuthorization: (): void => undefined,
}));
jest.mock('../../agents/agent-model-runtime', () => ({
  resolveAgentModelRuntime: (options: {
    systemPromptAppend?: string;
  }): Promise<object> =>
    Promise.resolve({
      selectedModel: 'claude-sonnet-4-6',
      runtimeModel: 'claude-sonnet-4-6',
      providerType: 'claude',
      executionHarness: 'claude',
      systemPromptAppend: options.systemPromptAppend,
    }),
}));
jest.mock('../../resource-monitor', () => ({
  getResourceMonitorService: (): object => ({
    reserveChatTurnStart: (): Promise<{ release: () => void }> =>
      Promise.resolve({ release: () => undefined }),
  }),
}));

const turnRuns = jest.requireMock<ReturnType<typeof inlineTurnRunsModule>>(
  '../../agent-runs/turn-runs',
);

const scope = { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' };
function dispatch(
  onBeforeChatEvent: (event: { data: unknown }) => Promise<void> = () =>
    Promise.resolve(),
): Promise<void> {
  return dispatchWorktreeChatTurn({
    ...scope,
    userMessageId: 'message',
    text: 'hello',
    planMode: false,
    model: 'claude-sonnet-4-6',
    providerType: 'claude',
    initiationSource: 'user',
    getWindow: () => null,
    onBeforeChatEvent,
  });
}
async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !check(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

const calls = jest.requireMock<{ __calls: RecordedCall[] }>(
  '../../observability/ingest',
).__calls;
function callsOf(method: string): unknown[][] {
  return calls.filter(([name]) => name === method).map(([, ...args]) => args);
}

beforeEach(() => {
  calls.length = 0;
  turnRuns.runs.length = 0;
  provider.handler = undefined;
  provider.frames = [];
  provider.contexts = [];
  provider.sent = 0;
  provider.onAcquire = undefined;
  provider.onRemoved = undefined;
  provider.disposed = false;
});

it('a worktree turn on the local worker starts, updates and finalizes its audit entry through the port', async () => {
  const assistant = {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'hi' }] },
  };
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'ok',
  };
  provider.frames = [assistant, result];
  await dispatch();
  await waitFor(() => callsOf('completeChatTurn').length > 0);

  expect(callsOf('startChatTurn')).toEqual([[expect.objectContaining(scope)]]);
  expect(callsOf('observeChatEvent')).toEqual([
    ['ws', 'wt', 'chat', assistant],
    ['ws', 'wt', 'chat', result],
  ]);
  expect(callsOf('completeChatTurn')).toEqual([
    ['ws', 'wt', 'chat', 'success', undefined],
  ]);
  const names = calls.map(([name]) => name);
  expect(names.indexOf('startChatTurn')).toBeLessThan(
    names.indexOf('observeChatEvent'),
  );
  expect(names.lastIndexOf('observeChatEvent')).toBeLessThan(
    names.indexOf('completeChatTurn'),
  );
});

it('one turn writes one audit start and one completion, agreeing with its run', async () => {
  provider.frames = [{ type: 'result', is_error: true, result: 'boom' }];
  await dispatch();
  await waitFor(
    () =>
      callsOf('completeChatTurn').length > 0 &&
      turnRuns.runs[0]?.settledWith != null,
  );

  expect(callsOf('startChatTurn')).toHaveLength(1);
  expect(callsOf('completeChatTurn')).toEqual([
    ['ws', 'wt', 'chat', 'failure', 'boom'],
  ]);
  expect(turnRuns.runs[0]?.settledWith).toBe('failed');
});

it('managed subagent frames reach the audit through the port', async () => {
  const delegation = {
    delegationId: 'delegation-1',
    runGeneration: 1,
    sequence: 0,
    createdAt: 0,
    parentHarnessId: 'claude',
    parentTurnId: 'turn-1',
    parentToolCallId: 'tool-1',
    task: {
      description: 'Look',
      prompt: 'Look around',
      executionMode: 'foreground',
    },
    snapshot: {
      delegationId: 'delegation-1',
      status: 'pending',
      outputTruncated: false,
      requestedModelId: 'claude-sonnet-4-6',
    },
    transcript: [],
  };
  expect(isAgentDelegationTranscript(delegation)).toBe(true);
  const frame = { type: 'canopy_delegation', delegation };
  provider.frames = [
    frame,
    { type: 'result', subtype: 'success', is_error: false, result: 'ok' },
  ];
  await dispatch();
  await waitFor(() => callsOf('completeChatTurn').length > 0);

  expect(callsOf('observeChatEvent')).toContainEqual([
    'ws',
    'wt',
    'chat',
    frame,
  ]);
});

/**
 * Runs one worktree turn with real memory preparation over `index` as the
 * user MEMORY.md, in this test's own data directory (never an inherited one),
 * and returns the `<local_memory>` block the provider was sent.
 */
// The topic keys `usage.json` held after the last turn, read from disk.
let persistedUsageKeys: string[] = [];

async function submittedMemoryBlock(
  index: string,
  missingTopics: readonly string[] = [],
): Promise<string> {
  const inheritedDataDir = process.env.CANOPY_DATA_DIR;
  const dataDir = mkdtempSync(join(tmpdir(), 'can-8741-turn-'));
  process.env.CANOPY_DATA_DIR = dataDir;
  const preferences = jest
    .spyOn(preferencesStore, 'readPreferencesFile')
    .mockResolvedValue({
      localMemoryEnabled: true,
    } as Awaited<ReturnType<typeof preferencesStore.readPreferencesFile>>);
  const policy = jest
    .spyOn(localMemoryPolicy, 'resolveLocalMemoryPolicy')
    .mockResolvedValue({ kind: 'unscoped' });
  try {
    const { dir } = localMemoryStore.resolve({ scope: 'user' });
    mkdirSync(join(dir, 'topics'), { recursive: true });
    writeFileSync(join(dir, 'MEMORY.md'), index);
    // Every linked topic file exists unless the case names it missing.
    for (const [, path] of index.matchAll(/\]\((?:\.\/)?(topics\/[^)\s]+)\)/g))
      if (path && !missingTopics.includes(path))
        writeFileSync(join(dir, path.replace(/[#?].*$/, '')), '# Topic\n');
    const done = callsOf('completeChatTurn').length;
    provider.frames = [
      { type: 'result', subtype: 'success', is_error: false, result: 'ok' },
    ];
    await dispatchWorktreeChatTurn({
      ...scope,
      userMessageId: 'message',
      text: 'How do I get my pull request through the merge queue?',
      planMode: false,
      model: 'claude-sonnet-4-6',
      providerType: 'claude',
      initiationSource: 'user',
      getWindow: () => null,
      onBeforeChatEvent: () => Promise.resolve(),
    });
    await waitFor(() => callsOf('completeChatTurn').length > done);
    // Rendering never writes memory.
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe(index);
    // Apply the turn's batched usage and read what reached disk, before the
    // fixture is removed.
    await flushPendingMemoryUsageForScope(dir);
    const usagePath = join(dir, 'usage.json');
    const usage: unknown = existsSync(usagePath)
      ? (JSON.parse(readFileSync(usagePath, 'utf8')) as unknown)
      : null;
    const entries: unknown =
      usage !== null && typeof usage === 'object'
        ? Reflect.get(usage, 'entries')
        : undefined;
    persistedUsageKeys =
      entries !== null && typeof entries === 'object'
        ? Object.keys(entries)
        : [];
    const start: unknown = callsOf('startChatTurn').at(-1)?.[0];
    const submitted =
      start !== null && typeof start === 'object'
        ? String(Reflect.get(start, 'submittedText'))
        : '';
    return /<local_memory>[\s\S]*?<\/local_memory>/.exec(submitted)?.[0] ?? '';
  } finally {
    preferences.mockRestore();
    policy.mockRestore();
    if (inheritedDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = inheritedDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const memoryProse =
  'Merge queue rules and the CI labels it needs, with the preflight, reruns and owners. ';

/** A long index entry linking `path`. */
function longEntry(label: string, path: string): string {
  return `[${label}](${path}): ${memoryProse.repeat(4)}`.trimEnd();
}

it('a turn submits long index entries as titles only, and records their topics as used', async () => {
  const long = longEntry('Merge queue', 'topics/merge-queue.md');
  const listed =
    `- [Checks](topics/checks.md): Run \`pnpm run checks:dirty\` first. ${memoryProse.repeat(3)}`.trimEnd();
  const short = '[Short](topics/short.md): One short line.';
  const prose =
    `Free prose that is not an entry. ${memoryProse.repeat(3)}`.trimEnd();
  const block = await submittedMemoryBlock(
    `## Queue\n${long}\n\n${listed}\n\n${short}\n\n${prose}`,
  );
  // A long entry keeps only its marker and link, exactly as written.
  expect(block).toContain('## Queue\n[Merge queue](topics/merge-queue.md)\n\n');
  expect(block).toContain('\n- [Checks](topics/checks.md)\n\n');
  expect(block).not.toContain(long);
  expect(block).not.toContain(listed);
  expect(block).not.toContain('pnpm run checks:dirty');
  // A short entry and a non-entry paragraph are kept as written.
  expect(block).toContain(short);
  expect(block).toContain(prose);
  // Topics of title-only entries are still recorded as used, on disk.
  expect(persistedUsageKeys).toEqual(
    expect.arrayContaining([
      'topics/merge-queue.md',
      'topics/checks.md',
      'topics/short.md',
    ]),
  );
});

// Entries are found with the Markdown parser: an entry-shaped line inside
// code, an HTML block or a code span crossing lines is not an entry, while a
// real entry after it is still shown title-only.
const outside = longEntry('Outside', 'topics/outside.md');

async function expectOnlyOutsideCompacted(kept: string): Promise<void> {
  const block = await submittedMemoryBlock(`${kept}\n\n${outside}`);
  expect(block).toContain(`${kept}\n\n[Outside](topics/outside.md)`);
  expect(block).not.toContain(outside);
}

it('a turn keeps an entry inside a tilde fence as written', async () => {
  await expectOnlyOutsideCompacted(
    `~~~\n${longEntry('T', 'topics/t.md')}\n~~~`,
  );
});

it('a turn keeps an entry inside an HTML comment as written', async () => {
  await expectOnlyOutsideCompacted(
    `<!--\n${longEntry('T', 'topics/t.md')}\n-->`,
  );
});

it('a turn keeps an entry inside a code span crossing lines as written', async () => {
  // One backtick on each of two lines: the span holds the entry's line.
  await expectOnlyOutsideCompacted(
    `A code span opens \`here\n${longEntry('T', 'topics/t.md')}\nand closes\` there`,
  );
});

it('a turn keeps an entry inside a backtick run as written', async () => {
  // A double-backtick span crossing lines, and a four-backtick fence.
  await expectOnlyOutsideCompacted(
    `Run \`\`a\n${longEntry('T', 'topics/t.md')}\nb\`\` now`,
  );
  await expectOnlyOutsideCompacted(
    `\`\`\`\`\n${longEntry('T', 'topics/t.md')}\n\`\`\`\``,
  );
});

it('a turn keeps an entry after an escaped backtick as written', async () => {
  // The escaped backtick is literal, so a real span crosses lines.
  await expectOnlyOutsideCompacted(
    `Literal \\\` and a span \`opens\n${longEntry('T', 'topics/t.md')}\ncloses\` here`,
  );
});

it('a turn keeps an entry indented as code inside a list item as written', async () => {
  await expectOnlyOutsideCompacted(
    `-     ${longEntry('Deploy', 'topics/deploy.md')}`,
  );
});

it('a turn keeps an entry naming another topic whole, and records that topic as used', async () => {
  const entry =
    `[Queue](topics/queue.md): See topics/Related.MD first. ${memoryProse.repeat(3)}`.trimEnd();
  expect(await submittedMemoryBlock(entry)).toContain(entry);
  // Both topics reach usage.json on disk.
  expect(persistedUsageKeys).toEqual(
    expect.arrayContaining(['topics/queue.md', 'topics/related.md']),
  );
  // Encoded spellings of a topic reference keep the entry whole too, and so
  // does a continuation line that links one.
  for (const description of [
    'See topics/related%2Emd first.',
    'See topics/related&#46;md first.',
    `${memoryProse}\n[Related](topics/related.md): next.`,
  ]) {
    const line =
      `[Queue](topics/queue.md): ${description} ${memoryProse.repeat(3)}`.trimEnd();
    expect(await submittedMemoryBlock(line)).toContain(line);
  }
});

it('a turn keeps an entry with a reference-style link whole', async () => {
  // The link's topic is in a definition elsewhere, and its identifier is not
  // visible text, so neither a long nor a short description is shortened.
  const longId = `${'checks-'.repeat(30)}ref`;
  for (const index of [
    `[Queue](topics/queue.md): See [checks][ref]. ${memoryProse.repeat(3)}`.trimEnd() +
      '\n\n[ref]: topics/checks.md',
    `[Queue](topics/queue.md): Run [checks][${longId}].\n\n[${longId}]: topics/checks.md`,
  ])
    expect(await submittedMemoryBlock(index)).toContain(index);
});

it('a turn keeps a long entry whole when its topic file is missing', async () => {
  const missing = longEntry('Gone', 'topics/gone.md');
  const present = longEntry('Here', 'topics/here.md');
  const block = await submittedMemoryBlock(`${missing}\n\n${present}`, [
    'topics/gone.md',
  ]);
  // The description is the only copy of a missing topic's text.
  expect(block).toContain(missing);
  expect(block).toContain('\n[Here](topics/here.md)\n');
  expect(block).not.toContain(present);
});

it('a turn keeps the generated chat-history profile entry whole', async () => {
  const profile = longEntry(
    'Chat history profile',
    'topics/chat-history-profile.md',
  );
  const normal = longEntry('Here', 'topics/here.md');
  const block = await submittedMemoryBlock(`${profile}\n\n${normal}`);
  // The profile entry carries facts every turn needs.
  expect(block).toContain(profile);
  expect(block).toContain('\n[Here](topics/here.md)\n');
  expect(block).not.toContain(normal);
});

it('a turn keeps a long entry whole when ReadMemory cannot open its link', async () => {
  // Each linked topic file exists; ReadMemory rejects each link as written.
  for (const path of [
    'topics/here.md#usage',
    'topics/here.md?x=1',
    'topics/my%20topic.md',
    'topics/release..notes.md',
    './topics/here.md',
  ]) {
    const entry = longEntry('X', path);
    expect(await submittedMemoryBlock(entry)).toContain(entry);
  }
});
