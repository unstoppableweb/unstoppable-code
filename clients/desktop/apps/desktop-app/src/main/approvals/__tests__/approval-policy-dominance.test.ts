import { standIn } from '@canopy/core-runtime/platform/testing';
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAntigravityHost } from '@canopy/desktop-shared/node/antigravity/cli-host';
import { openAntigravityRuntime } from '@canopy/desktop-shared/node/antigravity/runtime';
import type { AcpClient } from '@canopy/desktop-shared/node/acp';

jest.mock('@canopy/desktop-shared/node/antigravity/runtime', () => ({
  openAntigravityRuntime: jest.fn(),
}));
jest.mock(
  '../../canopy-runtime/daemon-approval-pending-route',
  (): unknown =>
    jest
      .requireActual<typeof InMemoryApprovalDaemonModule>(
        '../../__tests__/helpers/in-memory-approval-daemon',
      )
      .sharedApprovalDaemon().route,
);
jest.mock('../../observability/ingest', (): unknown => ({
  ...jest.requireActual<object>('../../observability/ingest'),
  getExecutionObservabilityIngest: (): object => ({
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
  }),
}));
jest.mock('../../services/attention-tracker', (): unknown => ({
  getAttentionTracker: (): object => ({ mark: jest.fn(), clear: jest.fn() }),
}));

import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/approvals/tool-checks';
import {
  ClaudeSessionMcpServers,
  gatedClaudeMcpTarget,
} from '@canopy/desktop-shared/node/claude/claude-session-mcp-servers';
import type {
  ApprovalCheck,
  ApprovalMode,
  ApprovalRule,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { seedEmptyApprovalRuleSources } from '../../__tests__/helpers/approval-rule-sources';
import {
  createDesktopEnvironmentPort,
  desktopEnvironmentPortDeps,
  type DesktopEnvironmentPort,
} from '../../agent-actions/desktop-environment-port';
import { windowAgentInterfacePort } from '../../agent-host-adapters/window-agent-interface-port';
import type { CanopyInjectedToolRuntime } from '../../canopy-tools/core';
import { chatTabFieldUnread } from '../../canopy-runtime/daemon-chat-tab-fields';
import { getDataDir } from '../../lib/paths';
import * as resolveWorktree from '../../lib/resolve-worktree';
import * as constructionGate from '../../services/chat-state-construction-gate';
import * as chatState from '../../services/chat-state-service';
import * as chatScopeReads from '../../services/session-chat-scope-reads';
import {
  DelegationNativePolicy,
  delegatedToolDenialReason,
} from '@canopy/desktop-shared/node/delegation/native-policy';
import {
  inheritedDenyRules,
  isApprovalPolicyWithin,
  startedChatApprovalMode,
} from '../approval-policy-dominance';
import {
  effectiveApprovalPolicy,
  type EffectiveApprovalPolicy,
} from '../effective-approval-policy';
import type { ApprovalSessionHandle } from '../approval-service';
import { registerApprovalModesMainHostedSuite } from './approval-modes-main-hosted-suite';

interface ChatApprovalPolicy {
  mode: ApprovalMode;
  sessionRules: readonly ApprovalRule[];
  root?: string;
}
type Target = ApprovalRule['target'];

const ruleOf =
  (behavior: ApprovalRule['behavior']) =>
  (target: Target): ApprovalRule => ({
    id: `${behavior}-${JSON.stringify(target)}`,
    behavior,
    target,
    createdAt: '2026-01-01T00:00:00.000Z',
    origin: 'prompt',
  });
const allow = ruleOf('allow');
const deny = ruleOf('deny');

const outcome = (policy: ChatApprovalPolicy, check: ApprovalCheck): string =>
  evaluateApproval(check, {
    mode: policy.mode,
    rules: { session: [...policy.sessionRules], project: [], global: [] },
    ...(policy.root ? { workspaceRoot: policy.root } : {}),
  }).outcome;

const write = (path: string): ApprovalCheck => ({
  kind: 'file-write',
  path,
  resolvedPath: path,
});

const effective = ({
  root,
  ...policy
}: ChatApprovalPolicy): Promise<EffectiveApprovalPolicy | undefined> =>
  effectiveApprovalPolicy({
    projectId: 'ws-dominance',
    worktreeId: 'wt-1',
    ...policy,
    ...(root ? { workspaceRoot: root } : {}),
  });

async function within(
  target: ChatApprovalPolicy,
  caller: ChatApprovalPolicy,
): Promise<boolean> {
  return isApprovalPolicyWithin(
    await effective(target),
    await effective(caller),
  );
}

const temporary: string[] = [];
async function temporaryDirectory(name: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), name));
  temporary.push(path);
  return path;
}

beforeAll(async () => {
  await seedEmptyApprovalRuleSources(['ws-dominance']);
});
afterAll(async () => {
  await Promise.all(
    temporary.map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('an agent acting on another chat', () => {
  const A = '/ws/w1/repo-a';
  const B = '/ws/w1/repo-b';
  const chat =
    (mode: ApprovalMode) =>
    (root?: string, ...sessionRules: ApprovalRule[]): ChatApprovalPolicy => ({
      mode,
      sessionRules,
      ...(root ? { root } : {}),
    });
  const ask = chat('ask');
  const auto = chat('auto');
  const full = chat('full-access');

  const file = (path: string): Target => ({ kind: 'file-write', path });
  const npmTest: Target = { kind: 'command', pattern: 'npm test' };
  const mcp: Target = { kind: 'mcp', server: 'github', tool: 'merge' };
  const tool: Target = { kind: 'tool', toolName: 'WebFetch' };
  const npm: Target = { kind: 'network', host: 'registry.npmjs.org' };
  const anyNpm: Target = { kind: 'network', host: '*.npmjs.org' };
  const upload: Target = {
    kind: 'browser-upload',
    origin: 'https://canopy.ud-staging.com',
  };
  const reports: Target = { ...upload, path: 'reports/**' };
  const config = 'deploy/config.ts';

  it('applies file grants inside their root and runs a command only with its grant', (): void => {
    for (const [caller, target] of [
      [auto(A), auto(B)],
      [ask(A, allow(file(config))), ask(B, allow(file(config)))],
    ]) {
      expect(outcome(caller, write(`${B}/${config}`))).toBe('prompt');
      expect(outcome(target, write(`${B}/${config}`))).toBe('allow');
    }
    for (const cwd of [A, B]) {
      const command = { kind: 'command', command: 'npm test', cwd } as const;
      expect(outcome(ask(cwd), command)).toBe('prompt');
      expect(outcome(ask(cwd, allow(npmTest)), command)).toBe('allow');
    }
  });

  type Row = [string, ChatApprovalPolicy, ChatApprovalPolicy];

  it.each<Row>([
    ['works without asking in the same folder', auto(A), auto(A)],
    [
      'works without asking below its folder',
      auto(`${A}/packages/app`),
      auto(A),
    ],
    ['asks, wherever it works', ask(B), auto(A)],
    ['does anything, when the caller has Full Access', auto(B), full(A)],
    [
      'may write the same file, spelled differently',
      ask(A, allow(file(`./${config}`))),
      ask(A, allow(file(config))),
    ],
    [
      "may write the caller's file, named in full",
      ask(A, allow(file(`${A}/${config}`))),
      ask(A, allow(file(config))),
    ],
    [
      "may write only the caller's file from another folder",
      ask(B, allow(file(`${A}/${config}`))),
      ask(A, allow(file(config))),
    ],
    [
      'may run the same command there',
      ask(A, allow(npmTest)),
      ask(A, allow(npmTest)),
    ],
    ['may use the same MCP tool there', ask(A, allow(mcp)), ask(A, allow(mcp))],
    ['may use the same tool there', ask(A, allow(tool)), ask(A, allow(tool))],
    [
      'may reach the same host from anywhere',
      ask(B, allow(npm)),
      ask(A, allow(npm)),
    ],
    [
      'may reach a host the caller allows by pattern',
      ask(B, allow(npm)),
      ask(A, allow(anyNpm)),
    ],
    [
      'is denied the same command',
      ask(B, deny(npmTest)),
      ask(A, deny(npmTest)),
    ],
    [
      'may upload to the same site',
      ask(A, allow(upload)),
      ask(A, allow(upload)),
    ],
    ['may upload fewer files', ask(A, allow(reports)), ask(A, allow(upload))],
    [
      'may upload to the same site from anywhere, both with Full Access',
      full(B, allow(upload)),
      full(A, allow(upload)),
    ],
    [
      'may upload fewer files than a Full Access caller',
      ask(B, allow(reports)),
      full(A, allow(upload)),
    ],
    [
      'is denied the same uploads',
      full(A, deny(reports)),
      full(A, deny(reports)),
    ],
    ['is denied more uploads', full(B, deny(upload)), full(A, deny(reports))],
  ])('may act on one that %s', async (_what, target, caller) => {
    expect(await within(target, caller)).toBe(true);
  });

  it.each<Row>([
    ['works without asking in another folder', auto(B), auto(A)],
    [
      'works in a folder whose name only starts the same',
      auto(`${A}b`),
      auto(A),
    ],
    ['works in an unknown folder', auto(), auto(A)],
    ['works in a folder when its own is unknown', auto(B), auto()],
    [
      'may write the same relative path in another folder',
      ask(B, allow(file(config))),
      ask(A, allow(file(config))),
    ],
    [
      'is denied that relative path only in another folder',
      ask(B, deny(file(config))),
      ask(A, deny(file(config))),
    ],
    [
      'may write a relative path when neither folder is known',
      ask(undefined, allow(file(config))),
      ask(undefined, allow(file(config))),
    ],
    [
      "does not follow the caller's deny, whose folder is unknown",
      ask(A, deny(file(config))),
      ask(undefined, deny(file(config))),
    ],
    [
      'may run the command in another folder',
      ask(B, allow(npmTest)),
      ask(A, allow(npmTest)),
    ],
    [
      'may run the command in a folder below',
      ask(`${A}/packages/app`, allow(npmTest)),
      ask(A, allow(npmTest)),
    ],
    [
      'may run the command in the folder above',
      ask('/ws/w1', allow(npmTest)),
      ask(A, allow(npmTest)),
    ],
    [
      'may run the command in an unknown folder',
      ask(undefined, allow(npmTest)),
      ask(A, allow(npmTest)),
    ],
    [
      'may run a command the caller may, but nobody knows where',
      ask(A, allow(npmTest)),
      ask(undefined, allow(npmTest)),
    ],
    ['is not denied what the caller is', ask(B), ask(A, deny(npmTest))],
    [
      'may use the MCP tool in another folder',
      ask(B, allow(mcp)),
      ask(A, allow(mcp)),
    ],
    [
      'may use the tool in another folder',
      ask(B, allow(tool)),
      ask(A, allow(tool)),
    ],
    ['may reach a host the caller may not', ask(A, allow(npm)), ask(A)],
    [
      'may upload from another folder',
      ask(B, allow(upload)),
      ask(A, allow(upload)),
    ],
    ['may upload more files', ask(A, allow(upload)), ask(A, allow(reports))],
    ['may upload when the caller may not', ask(A, allow(upload)), ask(A)],
    [
      'may upload when a Full Access caller may not',
      full(B, allow(upload)),
      full(A),
    ],
    [
      'is denied those uploads only in another folder',
      full(B, deny(reports)),
      full(A, deny(reports)),
    ],
    ['is denied fewer uploads', full(B, deny(reports)), full(A, deny(upload))],
  ])('may not act on one that %s', async (_what, target, caller) => {
    expect(await within(target, caller)).toBe(false);
  });

  it.each([
    ['auto', 'full-access', 'auto'],
    ['full-access', 'ask', 'ask'],
    ['ask', 'auto', 'ask'],
  ] as const)(
    'starts a chat from a %s caller, where new chats default to %s, in %s mode',
    (caller, destination, expected) => {
      expect(startedChatApprovalMode(caller, destination)).toBe(expected);
    },
  );

  it("starts a chat with the caller's denies, still naming the caller's folder, and none of its grants", async () => {
    const rule = deny(file('src/**'));
    const caller = await effective(ask(A, rule, allow(npmTest)));
    const elsewhere = await effective(ask(B, rule));
    if (!caller || !elsewhere) throw new Error('no policy');
    const seeded = inheritedDenyRules(caller, caller);
    expect(seeded).toEqual([
      expect.objectContaining({ ...rule, target: file(`${A}/src/**`) }),
    ]);
    const both = inheritedDenyRules(caller, elsewhere);
    expect(both.map(({ target }) => target)).toEqual(
      [A, B].map((folder) => file(`${folder}/src/**`)),
    );
    expect(new Set(both.map(({ id }) => id)).size).toBe(2);
    const started = ask('/ws/w2/repo-a', ...seeded);
    expect(outcome(started, write(`${A}/src/index.ts`))).toBe('deny');
    expect(await within(started, ask(A, ...seeded))).toBe(true);
  });
});

const TASK_ROOT = '/ws/worktrees/a';
const caller = {
  workspaceId: 'ws-dominance',
  worktreeId: 'wt-1',
  chatId: 'chat-caller',
};
const target = {
  ...caller,
  worktreeId: 'wt-target',
  chatId: 'chat-target',
};
const { workspaceId: projectId, worktreeId, chatId } = caller;
const host: CanopyInjectedToolRuntime = {
  requestUserAnswers: () => Promise.resolve([]),
  loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
  worktreeActionRuntime: {
    projectId,
    worktreeId,
    chatId,
    cwd: TASK_ROOT,
    getWindow: () => null,
    interfacePort: windowAgentInterfacePort(() => null),
  },
  worktreeWatcherRuntime: { projectId, worktreeId, chatId, chatTurn: true },
};

describe('an agent message to a chat that writes the workspace CLAUDE.md without asking', () => {
  const root = TASK_ROOT;
  function port(dropTargetWriteOnly: boolean): DesktopEnvironmentPort {
    return createDesktopEnvironmentPort({
      runtime: () => {
        throw new Error('The message admission reaches no operation.');
      },
      listModels: () => Promise.reject(new Error('unused')),
      listWorkEntries: () => Promise.resolve([]),
      chatApprovalPolicy: () =>
        Promise.resolve({ mode: 'auto', sessionRules: [], root }),
      effectiveApprovalPolicy: async (source) => {
        const policy = await effectiveApprovalPolicy(source);
        return dropTargetWriteOnly &&
          policy &&
          source.worktreeId === target.worktreeId
          ? { ...policy, protectedFileWriteOnlyPaths: [] }
          : policy;
      },
      newChatApprovalMode: () => Promise.resolve('auto'),
      liveApprovalMode: (_chat, mode) => mode,
      callerSessionApprovalRules: (_chat, rules) => rules,
      approvalSettingsRevision: () => 0,
      chatApprovalStateRevision: () => 0,
      chatExecutionRoot: () => Promise.resolve(root),
      terminalDrivenChatIds: () => Promise.resolve([]),
      terminalTurnStates: () => Promise.resolve(() => undefined),
    });
  }

  it('is refused once that chat stops asking before writing it', async () => {
    const admit = (dropped: boolean): Promise<unknown> =>
      port(dropped).agentMessageAdmission(target, { scope: caller, host });
    await expect(admit(false)).resolves.toBeDefined();
    await expect(admit(true)).rejects.toMatchObject({
      code: 'authorization_conflict',
    });
  });
});

describe('an agent acting on chats the background service owns', () => {
  const chats = new Map<string, PersistedChatTab>();
  const stores = (
    { worktreeId, chatId }: typeof caller,
    approvalMode: ApprovalMode,
    settings: Partial<PersistedChatTab> = {},
  ): PersistedChatTab => {
    const tab: PersistedChatTab = {
      id: chatId,
      title: chatId,
      createdAt: '2026-01-01T00:00:00.000Z',
      messages: [],
      providerType: 'codex',
      model: 'gpt-5.4',
      approvalMode,
      sessionApprovalRules: [],
      selectedRepoId: 'repo-1',
      ...settings,
    };
    chats.set(worktreeId, tab);
    return tab;
  };
  const port = createDesktopEnvironmentPort(
    desktopEnvironmentPortDeps({
      runtime: () => {
        throw new Error('The admission reaches no operation.');
      },
      newChatApprovalMode: () => Promise.resolve('auto'),
      chatExecutionRoot: () => Promise.resolve(TASK_ROOT),
      terminalTurnStates: () => Promise.resolve(() => undefined),
    }),
  );
  const call = { scope: caller, host };
  const message = (): ReturnType<typeof port.agentMessageAdmission> =>
    port.agentMessageAdmission(target, call);

  beforeEach(() => {
    chats.clear();
    jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    jest.spyOn(chatState, 'getChatStateService').mockImplementation(() => {
      throw new Error('The service owns the chats.');
    });
    jest
      .spyOn(chatScopeReads, 'readSessionChatScope')
      .mockImplementation((_projectId, id) => {
        const tab = chats.get(id);
        return Promise.resolve({
          tabsFile: { version: 1, tabs: tab ? [tab] : [], activeTabId: '' },
        });
      });
    jest
      .spyOn(resolveWorktree, 'resolveWorktreeCwd')
      .mockReturnValue(TASK_ROOT);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sends a message only within both chats’ stored approvals, still so when it is sent', async () => {
    stores(caller, 'full-access');
    const asking = stores(target, 'ask');
    const admission = await message();
    expect(admission.check(asking)).toBeUndefined();
    expect(admission.check(stores(target, 'full-access'))).toContain(
      'changed while it was checked',
    );
    stores(caller, 'ask');
    await expect(message()).rejects.toMatchObject({
      code: 'authorization_conflict',
    });
  });

  it('sends none to a chat it cannot read in full, or one a terminal drives', async () => {
    stores(caller, 'full-access');
    await expect(message()).rejects.toThrow('archived or no longer open');
    stores(target, 'ask');
    jest
      .mocked(chatScopeReads.readSessionChatScope)
      .mockRejectedValueOnce(new Error('The service is gone.'));
    await expect(message()).rejects.toThrow('The service is gone.');
    delete stores(target, 'ask').sessionApprovalRules;
    await expect(message()).rejects.toMatchObject(
      chatTabFieldUnread('sessionApprovalRules'),
    );
    for (const session of [{ sdkSessionId: 'session-1' }, {}]) {
      stores(target, 'ask', {
        providerType: 'claude',
        model: 'claude-opus-4-6',
        interfaceMode: 'claude-code',
        ...session,
      });
      await expect(message()).rejects.toMatchObject({ code: 'invalid_target' });
    }
  });

  it('starts a chat only when the calling chat’s stored approvals can be read and bind it to nothing more', async () => {
    const { workspaceId } = target;
    const starts = [
      (): Promise<unknown> => port.agentChatStartAdmission(target, true, call),
      (): Promise<unknown> => port.agentChatStartPrecheck(workspaceId, call),
    ];
    stores(caller, 'full-access');
    expect(await Promise.all(starts.map((start) => start()))).toEqual([
      { approvalMode: 'auto' },
      undefined,
    ]);
    stores(caller, 'full-access', {
      sessionApprovalRules: [deny({ kind: 'command', pattern: 'npm test' })],
    });
    for (const start of starts)
      await expect(start()).rejects.toMatchObject({
        code: 'authorization_conflict',
      });
    chats.clear();
    for (const start of starts)
      await expect(start()).rejects.toThrow('archived or no longer open');
  });
});

it('an agent asks before writing the chat store backups, and not for other data files', async () => {
  const root = await realpath(getDataDir());
  const policy = await effective({ mode: 'auto', sessionRules: [], root });
  if (!policy) throw new Error('no policy');
  const writing = (...path: string[]): string =>
    evaluateApproval(write(join(root, ...path)), {
      mode: 'auto',
      rules: { session: [], project: [], global: [] },
      workspaceRoot: policy.root ?? root,
      pathCaseInsensitive: policy.pathCaseInsensitive ?? false,
      protectedFileWritePaths: policy.protectedFileWritePaths ?? [],
    }).outcome;
  const backups = join('backups', 'chat-storage');
  expect(writing('notes.txt')).toBe('allow');
  for (const path of [
    '',
    'before-flip/records.json',
    'before-flip/chat_storage_v2/workspaces/ws/chat-storage-v2/scope/transcripts/chat.jsonl',
    'before-flip.pre-restore-1/chat_storage_v2/chat-storage-v2/scope/live-index.json',
  ])
    expect([path, writing(backups, path)]).toEqual([path, 'prompt']);
});

it.each(['is disconnected', 'can no longer be read'])(
  'a running Antigravity step stops when its Google account %s',
  async (change) => {
    const root = await temporaryDirectory('native-policy-withdrawal-');
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    const save = (googleSubscriptionDisconnected: boolean): string =>
      JSON.stringify({
        version: 1,
        preferences: {
          globalApprovalRules: [],
          googleSubscriptionDisconnected,
        },
      });
    const preferences = join(root, 'preferences.json');
    await writeFile(preferences, save(false));
    let stopped: AbortSignal | undefined;
    jest.mocked(openAntigravityRuntime).mockImplementation((input) => {
      stopped = input.signal;
      return Promise.resolve({
        client: standIn<AcpClient>({}),
        close: (): Promise<void> => Promise.resolve(),
      });
    });
    const host = createCliAntigravityHost({
      cwd,
      environment: {},
      model: 'antigravity:gemini-test',
      permissionPreset: 'dangerous_all',
      prompt: 'fixture',
      totalTimeoutMs: 5000,
      executionsDir: join(root, 'runs'),
      executionId: 'policy',
      jobId: 'main',
      stepId: 'native',
      attempt: 1,
    });
    try {
      await host.open({
        profile: join(root, 'profile'),
        signal: new AbortController().signal,
        mcpServerNames: [],
        onUpdate() {},
        onPermission: (): Promise<'deny'> => Promise.resolve('deny'),
      });
      expect(stopped?.aborted).toBe(false);
      await writeFile(
        preferences,
        change === 'is disconnected' ? save(true) : '{broken',
      );
      for (let poll = 0; poll < 500 && !stopped?.aborted; poll += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(stopped?.aborted).toBe(true);
      await expect(host.assertEnabled()).rejects.toThrow();
    } finally {
      await host.dispose?.();
      jest.mocked(openAntigravityRuntime).mockReset();
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
    }
  },
);

type Outcome = ReturnType<typeof evaluateApproval>['outcome'];

async function delegate(
  options: {
    rules?: ApprovalRule[];
    answer?: (check: ApprovalCheck) => 'allow' | 'deny';
    allowed?: () => Promise<boolean>;
    botModeRefusal?: string;
    mcpServerNames?: string[];
    mode?: ApprovalMode;
  } = {},
): Promise<{
  tools: DelegationNativePolicy;
  asked: ApprovalCheck[];
  cwd: string;
}> {
  const {
    rules = [],
    answer = (): 'allow' => 'allow',
    mode = 'ask' as const,
  } = options;
  const cwd = await temporaryDirectory('delegate-');
  const asked: ApprovalCheck[] = [];
  const decide = (check: ApprovalCheck): Outcome =>
    evaluateApproval(check, {
      mode,
      rules: { session: rules, project: [], global: [] },
    }).outcome;
  const approval: ApprovalSessionHandle = {
    check: (check) => {
      const decided = decide(check);
      if (decided !== 'prompt') return Promise.resolve({ decision: decided });
      asked.push(check);
      return Promise.resolve({ decision: answer(check) });
    },
    evaluate: (check) => Promise.resolve(decide(check)),
    setMode: () => undefined,
    policyContextKey: () => 'policy',
    reevaluatePendingApprovals: () => Promise.resolve(),
    botModeToolRefusal: () => Promise.resolve(options.botModeRefusal ?? null),
    dispose: () => undefined,
  };
  const tools = new DelegationNativePolicy({
    cwd,
    writePaths: [],
    approval,
    mode: (): ApprovalMode => mode,
    allowed: options.allowed ?? ((): Promise<boolean> => Promise.resolve(true)),
    signal: new AbortController().signal,
    delegationId: 'delegate',
    ...(options.mcpServerNames
      ? { mcpServerNames: options.mcpServerNames }
      : {}),
    emit: (): Promise<void> => Promise.resolve(),
  });
  return { tools, asked, cwd };
}

describe.each<ApprovalMode>(['ask', 'auto', 'full-access'])(
  'what a delegate may read in %s mode',
  (mode) => {
    const TOOLS = ['Read', 'Grep', 'Glob'];
    const inputFor = (tool: string, path: string): Record<string, unknown> =>
      tool === 'Read' ? { file_path: path } : { pattern: '*', path };
    const allowReads = TOOLS.map((toolName): ApprovalRule => ({
      id: `allow-${toolName}`,
      behavior: 'allow',
      target: { kind: 'tool', toolName },
      createdAt: '2026-12-28T00:00:00.000Z',
      origin: 'prompt',
    }));

    it.each(TOOLS)(
      'a %s path that can name a file elsewhere is refused without asking, even under a saved allow',
      async (tool) => {
        const outside = await temporaryDirectory('delegate-outside-');
        for (const rules of [[], allowReads]) {
          const { tools, asked, cwd } = await delegate({ rules, mode });
          const spaced = join(cwd, 'my docs');
          const link = join(cwd, 'link');
          await mkdir(spaced);
          await symlink(outside, link, 'junction');
          const allowed: string[] = [];
          for (const path of [
            link,
            `${link} `,
            'link ',
            `${link}\t`,
            outside,
            ` ${outside}`,
            '~',
            '~/notes',
            ' ~/notes',
            `${spaced} `,
          ])
            if (await tools.authorize(tool, inputFor(tool, path), path))
              allowed.push(path);
          expect(allowed).toEqual([]);
          expect(asked).toEqual([]);
          if (rules.length === 0) continue;
          for (const path of [spaced, 'my docs', cwd])
            expect([
              path,
              await tools.authorize(tool, inputFor(tool, path), path),
            ]).toEqual([path, true]);
        }
      },
    );
  },
);

it('tells a delegate how to write a path it was refused for', () => {
  for (const path of ['docs ', '~/docs'])
    expect(delegatedToolDenialReason('Grep', { path })).toContain(
      'without spaces at either end',
    );
  expect(delegatedToolDenialReason('Grep', { path: 'my docs' })).toBe(
    undefined,
  );
});

describe("a delegate's web research stays within its parent's policy", () => {
  const networkDeny = deny({ kind: 'network', host: 'internal.example.com' });
  const forecast = { query: 'forecast' };
  const bounded = { query: 'q', allowed_domains: ['weather.gov', 'noaa.gov'] };

  it('asks the parent for every host before a search, and any network deny refuses it', async () => {
    const open = await delegate();
    expect(await open.tools.authorize('WebSearch', forecast, 's1')).toBe(true);
    expect(open.asked).toEqual([{ kind: 'network', host: '*', isGrant: true }]);
    expect(await open.tools.codexWebSearchDenied()).toBe(false);

    const denied = await delegate({ rules: [networkDeny] });
    expect(await denied.tools.authorize('WebSearch', forecast, 's2')).toBe(
      false,
    );
    expect(denied.asked).toEqual([]);
    expect(await denied.tools.codexWebSearchDenied()).toBe(true);
  });

  it('needs every named domain allowed, and asks nothing more once authority is lost', async () => {
    const partial = await delegate({
      answer: (check) =>
        check.kind === 'network' && check.host === 'noaa.gov'
          ? 'deny'
          : 'allow',
    });
    expect(await partial.tools.authorize('WebSearch', bounded, 's3')).toBe(
      false,
    );
    expect(partial.asked).toHaveLength(2);

    let entries = 0;
    const lost = await delegate({
      allowed: () => Promise.resolve(++entries <= 1),
    });
    expect(await lost.tools.authorize('WebSearch', bounded, 's4')).toBe(false);
    expect(lost.asked).toHaveLength(1);
  });

  it('is refused while the root turn is held under Bot mode', async () => {
    const { tools, asked } = await delegate({ botModeRefusal: 'held' });
    const page = { url: 'https://example.com/', prompt: 'p' };
    expect(await tools.authorize('WebSearch', forecast, 's5')).toBe(false);
    expect(await tools.authorize('WebFetch', page, 'f1')).toBe(false);
    expect(asked).toEqual([]);
    expect(await tools.codexWebSearchDenied()).toBe(true);
  });
});

describe('a flattened MCP tool name is approved only as its exact server and tool', () => {
  const server = (name: string, tool?: string): Target => ({
    kind: 'mcp',
    server: name,
    ...(tool === undefined ? {} : { tool }),
  });
  const SCRIPT = 'mcp__aws-mcp__aws___run_script';
  const SEARCH = 'mcp__docs__api__search';

  async function call(
    toolName: string,
    servers: {
      configured?: string[];
      reported?: string[];
      live?: string[] | 'unreadable';
    },
    ...rules: ApprovalRule[]
  ): Promise<[ApprovalCheck, string] | string> {
    const { configured = [], reported = [], live = [] } = servers;
    const session = new ClaudeSessionMcpServers(() => configured);
    session.observeInit({
      type: 'system',
      subtype: 'init',
      mcp_servers: reported.map((name) => ({ name, status: 'connected' })),
    });
    const mcpServers = await session.forTool(toolName, {
      mcpServerStatus: () =>
        live === 'unreadable'
          ? Promise.reject(new Error('The session closed.'))
          : Promise.resolve(live.map((name) => ({ name }))),
    });
    const { check, failClosedReason } = approvalCheckForClaudeTool(
      toolName,
      {},
      '/ws',
      { mcpServers },
    );
    return (
      failClosedReason ?? [
        check,
        outcome({ mode: 'ask', sessionRules: rules }, check),
      ]
    );
  }

  it.each([
    [
      SCRIPT,
      { configured: ['github'], live: ['aws-mcp'] },
      'aws-mcp',
      'aws___run_script',
    ],
    [
      'mcp__team__docs__search',
      { configured: ['team__docs'] },
      'team__docs',
      'search',
    ],
    [
      'mcp__claude_ai_Gmail__list__threads',
      { reported: ['claude.ai Gmail'] },
      'claude_ai_Gmail',
      'list__threads',
    ],
    [
      'mcp__github__create_issue',
      { live: 'unreadable' as const },
      'github',
      'create_issue',
    ],
  ])(
    'asks about %s as the server and tool it is',
    async (name, servers, owner, tool) => {
      expect(await call(name, servers)).toEqual([
        server(owner, tool),
        'prompt',
      ]);
    },
  );

  it.each([
    ['docs__api', 'prompt', [allow(server('docs', 'api__search'))]],
    ['docs__api', 'prompt', [allow(server('docs'))]],
    ['docs__api', 'allow', [allow(server('docs__api', 'search'))]],
    [
      'docs__api',
      'deny',
      [deny(server('docs__api')), allow(server('docs', 'api__search'))],
    ],
    ['docs', 'prompt', [allow(server('docs__api', 'search'))]],
  ])(
    'applies only the saved rules of its own server %s: %s',
    async (owner, expected, rules) => {
      expect(await call(SEARCH, { configured: [owner] }, ...rules)).toEqual([
        owner === 'docs'
          ? server('docs', 'api__search')
          : server('docs__api', 'search'),
        expected,
      ]);
    },
  );

  it('is denied before any rule or prompt when its server is unclear, naming the candidates', async () => {
    expect(
      await call(
        SEARCH,
        { configured: ['docs'], live: ['docs__api'] },
        allow(server('docs')),
        allow(server('docs__api')),
      ),
    ).toMatch(
      /^Couldn't tell which MCP server runs mcp__docs__api__search: it could be server "docs" with tool "api__search" or server "docs__api" with tool "search", and both servers are connected\./,
    );
    expect(await call(SCRIPT, { configured: ['github'] })).toContain(
      'no connected server is named "aws-mcp", "aws-mcp__aws", or "aws-mcp__aws_"',
    );
    expect(
      await call(
        SCRIPT,
        { configured: ['aws-mcp'], live: 'unreadable' },
        allow(server('aws-mcp')),
      ),
    ).toContain("couldn't list its connected servers");
    expect(
      await call('mcp__my_api__list__items', {
        configured: ['my.api'],
        reported: ['my_api'],
      }),
    ).toContain(
      'servers "my.api" and "my_api" both appear as "my_api" in tool calls',
    );
    expect(
      approvalCheckForClaudeTool(SEARCH, {}, '/ws').failClosedReason,
    ).toMatch(/^Couldn't tell which MCP server runs/);
    const stopped = new AbortController();
    stopped.abort();
    expect(
      await new ClaudeSessionMcpServers(() => ['aws-mcp']).forTool(
        SCRIPT,
        { mcpServerStatus: () => new Promise(() => undefined) },
        stopped.signal,
      ),
    ).toBeUndefined();
  });

  it("asks a delegate's parent about a gated server's tool, and denies a name that may belong to one", async () => {
    const delegated = async (
      toolName: string,
      gated: string[],
      selected: string[],
    ): Promise<[boolean | string, ApprovalCheck[]]> => {
      const { tools, asked } = await delegate({ mcpServerNames: selected });
      const target = gatedClaudeMcpTarget(
        toolName,
        gated,
        await new ClaudeSessionMcpServers(() => selected).forTool(toolName, {
          mcpServerStatus: () =>
            Promise.resolve(selected.map((name) => ({ name }))),
        }),
      );
      if (!target) return ['left to the transport', asked];
      if ('denied' in target) return [target.denied, asked];
      return [
        await tools.authorizeMcpToolUse(target.server, target.tool, {}, 'use'),
        asked,
      ];
    };
    expect(await delegated(SCRIPT, ['aws-mcp'], ['aws-mcp', 'github'])).toEqual(
      [true, [server('aws-mcp', 'aws___run_script')]],
    );
    expect(
      await delegated(SEARCH, ['docs__api'], ['docs', 'docs__api']),
    ).toEqual([
      expect.stringMatching(/^Couldn't tell which MCP server runs/),
      [],
    ]);
    expect(await delegated(SEARCH, ['github'], ['docs', 'github'])).toEqual([
      'left to the transport',
      [],
    ]);
  });
});

registerApprovalModesMainHostedSuite();
