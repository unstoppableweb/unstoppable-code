import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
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
import { getDataDir } from '../../lib/paths';
import * as ResolveWorktree from '../../lib/resolve-worktree';
import { chatTabFieldUnread } from '../../canopy-runtime/daemon-chat-tab-fields';
import * as TerminalSessions from '../../integration/claude-terminal-session-service';
import * as ChatStateConstructionGate from '../../services/chat-state-construction-gate';
import * as ChatStateService from '../../services/chat-state-service';
import * as SessionChatScopeReads from '../../services/session-chat-scope-reads';
import {
  DelegationNativePolicy,
  delegatedToolDenialReason,
} from '../../agents/delegation/native-policy';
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

const write = (path: string): ApprovalCheck => ({
  kind: 'file-write',
  path,
  resolvedPath: path,
});

function outcome(policy: ChatApprovalPolicy, path: string): string {
  return evaluateApproval(write(path), {
    mode: policy.mode,
    rules: { session: [...policy.sessionRules], project: [], global: [] },
    ...(policy.root ? { workspaceRoot: policy.root } : {}),
  }).outcome;
}

function effective(
  policy: ChatApprovalPolicy,
): Promise<EffectiveApprovalPolicy | undefined> {
  return effectiveApprovalPolicy({
    projectId: 'ws-dominance',
    worktreeId: 'wt-1',
    mode: policy.mode,
    sessionRules: policy.sessionRules,
    ...(policy.root ? { workspaceRoot: policy.root } : {}),
  });
}

async function within(
  target: ChatApprovalPolicy,
  bound: ChatApprovalPolicy,
): Promise<boolean> {
  const [t, b] = await Promise.all([effective(target), effective(bound)]);
  return isApprovalPolicyWithin(t, b);
}

beforeAll(async () => {
  await seedEmptyApprovalRuleSources(['ws-dominance']);
});

describe('approval policy dominance', () => {
  const callerA: ChatApprovalPolicy = {
    mode: 'auto',
    sessionRules: [],
    root: '/ws/worktrees/a',
  };
  const siblingB: ChatApprovalPolicy = {
    mode: 'auto',
    sessionRules: [],
    root: '/ws/worktrees/b',
  };

  it('refuses an Auto target whose worktree lies outside an Auto caller', async () => {
    expect(outcome(callerA, '/ws/worktrees/b/src/index.ts')).toBe('prompt');
    expect(outcome(siblingB, '/ws/worktrees/b/src/index.ts')).toBe('allow');
    expect(await within(siblingB, callerA)).toBe(false);
  });

  it('accepts an Auto target in the caller worktree or below it', async () => {
    expect(
      await within({ ...siblingB, root: '/ws/worktrees/a' }, callerA),
    ).toBe(true);
    expect(
      await within(
        { ...siblingB, root: '/ws/worktrees/a/packages/app' },
        callerA,
      ),
    ).toBe(true);
    expect(
      await within({ ...siblingB, root: '/ws/worktrees/ab' }, callerA),
    ).toBe(false);
  });

  it('fails closed when either Auto root is unknown', async () => {
    expect(await within({ mode: 'auto', sessionRules: [] }, callerA)).toBe(
      false,
    );
    expect(await within(siblingB, { mode: 'auto', sessionRules: [] })).toBe(
      false,
    );
  });

  it('ignores roots when the target asks, or when the caller has Full Access', async () => {
    expect(await within({ ...siblingB, mode: 'ask' }, callerA)).toBe(true);
    expect(await within(siblingB, { ...callerA, mode: 'full-access' })).toBe(
      true,
    );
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

  it("seeds a started chat with the caller's denies of every tier, absolute in its root, and no grants", async () => {
    const caller = await effective({
      mode: 'ask',
      root: '/ws/w1/repo-a',
      sessionRules: [
        {
          id: 'deny-src',
          behavior: 'deny',
          target: { kind: 'file-write', path: 'src/**' },
          createdAt: '2026-01-01T00:00:00.000Z',
          origin: 'prompt',
        },
        {
          id: 'allow-test',
          behavior: 'allow',
          target: { kind: 'command', pattern: 'npm test' },
          createdAt: '2026-01-01T00:00:00.000Z',
          origin: 'prompt',
        },
      ],
    });
    expect(caller).toBeDefined();
    const seeded = inheritedDenyRules(...(caller ? [caller, caller] : []));
    expect(seeded).toEqual([
      expect.objectContaining({
        id: 'deny-src',
        behavior: 'deny',
        target: { kind: 'file-write', path: '/ws/w1/repo-a/src/**' },
      }),
    ]);
    const child = { mode: 'ask' as const, sessionRules: seeded };
    expect(
      outcome(
        { ...child, root: '/ws/w2/repo-a' },
        '/ws/w1/repo-a/src/index.ts',
      ),
    ).toBe('deny');
    expect(
      await within(
        { ...child, root: '/ws/w2/repo-a' },
        {
          mode: 'ask',
          root: '/ws/w1/repo-a',
          sessionRules: seeded,
        },
      ),
    ).toBe(true);
  });

  describe('relative file-write rules', () => {
    const rule = (behavior: 'allow' | 'deny', path: string): ApprovalRule => ({
      id: `${behavior}-${path}`,
      behavior,
      target: { kind: 'file-write', path },
      createdAt: '2026-01-01T00:00:00.000Z',
      origin: 'prompt',
    });
    const askIn = (
      root: string | undefined,
      rules: readonly ApprovalRule[],
    ): ChatApprovalPolicy => ({
      mode: 'ask',
      sessionRules: rules,
      ...(root ? { root } : {}),
    });

    it('refuses two Ask chats in different repositories that hold the same relative grant', async () => {
      const grant = rule('allow', 'deploy/config.ts');
      const callerRepoA = askIn('/ws/w1/repo-a', [grant]);
      const targetRepoB = askIn('/ws/w1/repo-b', [grant]);
      expect(outcome(callerRepoA, '/ws/w1/repo-b/deploy/config.ts')).toBe(
        'prompt',
      );
      expect(outcome(targetRepoB, '/ws/w1/repo-b/deploy/config.ts')).toBe(
        'allow',
      );
      expect(await within(targetRepoB, callerRepoA)).toBe(false);
    });

    it('accepts the same relative grant when both chats share a root, or an absolute grant naming the same file', async () => {
      const callerRepoA = askIn('/ws/w1/repo-a', [
        rule('allow', 'deploy/config.ts'),
      ]);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [rule('allow', './deploy/config.ts')]),
          callerRepoA,
        ),
      ).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [
            rule('allow', '/ws/w1/repo-a/deploy/config.ts'),
          ]),
          callerRepoA,
        ),
      ).toBe(true);
    });

    it("accepts a target in another root whose grant names the caller's same file, absolutely", async () => {
      expect(
        await within(
          askIn('/ws/w1/repo-b', [
            rule('allow', '/ws/w1/repo-a/deploy/config.ts'),
          ]),
          askIn('/ws/w1/repo-a', [rule('allow', 'deploy/config.ts')]),
        ),
      ).toBe(true);
    });

    it("refuses when the caller's relative deny names another file in the target's root", async () => {
      const deny = rule('deny', 'deploy/config.ts');
      expect(
        await within(
          askIn('/ws/w1/repo-b', [deny]),
          askIn('/ws/w1/repo-a', [deny]),
        ),
      ).toBe(false);
    });

    it('fails closed when a chat holding a relative rule has no root', async () => {
      const grant = rule('allow', 'deploy/config.ts');
      expect(
        await within(askIn(undefined, [grant]), askIn(undefined, [grant])),
      ).toBe(false);
      const deny = rule('deny', 'deploy/config.ts');
      expect(
        await within(askIn('/ws/w1/repo-a', [deny]), askIn(undefined, [deny])),
      ).toBe(false);
    });
  });

  describe('grants that run in the chat root', () => {
    const grant = (target: ApprovalRule['target']): ApprovalRule => ({
      id: `allow-${JSON.stringify(target)}`,
      behavior: 'allow',
      target,
      createdAt: '2026-01-01T00:00:00.000Z',
      origin: 'prompt',
    });
    const npmTest = grant({ kind: 'command', pattern: 'npm test' });
    const askIn = (
      root: string | undefined,
      rules: readonly ApprovalRule[],
    ): ChatApprovalPolicy => ({
      mode: 'ask',
      sessionRules: rules,
      ...(root ? { root } : {}),
    });
    const commandOutcome = (policy: ChatApprovalPolicy): string =>
      evaluateApproval(
        {
          kind: 'command',
          command: 'npm test',
          ...(policy.root ? { cwd: policy.root } : {}),
        },
        {
          mode: policy.mode,
          rules: { session: [...policy.sessionRules], project: [], global: [] },
          ...(policy.root ? { workspaceRoot: policy.root } : {}),
        },
      ).outcome;

    it('refuses two Ask chats in repo-a and repo-b that both hold a npm test grant', async () => {
      const callerRepoA = askIn('/ws/w1/repo-a', [npmTest]);
      const targetRepoB = askIn('/ws/w1/repo-b', [npmTest]);
      expect(commandOutcome(callerRepoA)).toBe('allow');
      expect(commandOutcome(targetRepoB)).toBe('allow');
      expect(commandOutcome(askIn('/ws/w1/repo-a', []))).toBe('prompt');
      expect(await within(targetRepoB, callerRepoA)).toBe(false);
    });

    it('accepts the same npm test grant only in the same root', async () => {
      const callerRepoA = askIn('/ws/w1/repo-a', [npmTest]);
      const sameRoot = askIn('/ws/w1/repo-a', [npmTest]);
      expect(commandOutcome(sameRoot)).toBe('allow');
      expect(await within(sameRoot, callerRepoA)).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-a/packages/app', [npmTest]),
          callerRepoA,
        ),
      ).toBe(false);
      expect(await within(askIn('/ws/w1', [npmTest]), callerRepoA)).toBe(false);
    });

    it('accepts a network grant the caller holds, wherever the target runs', async () => {
      const held = grant({ kind: 'network', host: 'registry.npmjs.org' });
      expect(
        await within(
          askIn('/ws/w1/repo-b', [held]),
          askIn('/ws/w1/repo-a', [held]),
        ),
      ).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-b', [held]),
          askIn('/ws/w1/repo-a', [
            grant({ kind: 'network', host: '*.npmjs.org' }),
          ]),
        ),
      ).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [held]),
          askIn('/ws/w1/repo-a', []),
        ),
      ).toBe(false);
    });

    it.each([
      ['an MCP', grant({ kind: 'mcp', server: 'github', tool: 'merge' })],
      ['a tool', grant({ kind: 'tool', toolName: 'WebFetch' })],
    ])(
      "refuses %s grant held by a target outside the caller's root",
      async (_kind, held) => {
        expect(
          await within(
            askIn('/ws/w1/repo-b', [held]),
            askIn('/ws/w1/repo-a', [held]),
          ),
        ).toBe(false);
        expect(
          await within(
            askIn('/ws/w1/repo-a', [held]),
            askIn('/ws/w1/repo-a', [held]),
          ),
        ).toBe(true);
      },
    );

    it('compares browser upload grants in every mode, in the root they upload from, and denies by origin and path', async () => {
      const staging = grant({
        kind: 'browser-upload',
        origin: 'https://canopy.ud-staging.com',
      });
      const reports = grant({
        kind: 'browser-upload',
        origin: 'https://canopy.ud-staging.com',
        path: 'reports/**',
      });
      const fullAccessIn = (
        root: string,
        rules: readonly ApprovalRule[],
      ): ChatApprovalPolicy => ({
        mode: 'full-access',
        sessionRules: rules,
        root,
      });
      expect(
        await within(
          fullAccessIn('/ws/worktrees/b', [staging]),
          fullAccessIn('/ws/worktrees/a', [staging]),
        ),
      ).toBe(true);
      expect(
        await within(
          fullAccessIn('/ws/worktrees/b', [staging]),
          fullAccessIn('/ws/worktrees/a', []),
        ),
      ).toBe(false);
      expect(
        await within(
          askIn('/ws/worktrees/b', [reports]),
          fullAccessIn('/ws/worktrees/a', [staging]),
        ),
      ).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [staging]),
          askIn('/ws/w1/repo-a', [staging]),
        ),
      ).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [reports]),
          askIn('/ws/w1/repo-a', [staging]),
        ),
      ).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-b', [staging]),
          askIn('/ws/w1/repo-a', [staging]),
        ),
      ).toBe(false);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [staging]),
          askIn('/ws/w1/repo-a', [reports]),
        ),
      ).toBe(false);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [staging]),
          askIn('/ws/w1/repo-a', []),
        ),
      ).toBe(false);
      const deny = (rule: ApprovalRule): ApprovalRule => ({
        ...rule,
        id: `deny-${rule.id}`,
        behavior: 'deny',
      });
      expect(
        await within(
          fullAccessIn('/ws/worktrees/a', [deny(reports)]),
          fullAccessIn('/ws/worktrees/a', [deny(reports)]),
        ),
      ).toBe(true);
      expect(
        await within(
          fullAccessIn('/ws/worktrees/b', [deny(reports)]),
          fullAccessIn('/ws/worktrees/a', [deny(reports)]),
        ),
      ).toBe(false);
      expect(
        await within(
          fullAccessIn('/ws/worktrees/b', [deny(staging)]),
          fullAccessIn('/ws/worktrees/a', [deny(reports)]),
        ),
      ).toBe(true);
      expect(
        await within(
          fullAccessIn('/ws/worktrees/b', [deny(reports)]),
          fullAccessIn('/ws/worktrees/a', [deny(staging)]),
        ),
      ).toBe(false);
    });

    it('fails closed when a chat holding a grant has no root', async () => {
      expect(
        await within(
          askIn(undefined, [npmTest]),
          askIn('/ws/w1/repo-a', [npmTest]),
        ),
      ).toBe(false);
      expect(
        await within(
          askIn('/ws/w1/repo-a', [npmTest]),
          askIn(undefined, [npmTest]),
        ),
      ).toBe(false);
    });

    it("keeps a grant-free target outside the caller's root as before, and the caller's deny rules as they are", async () => {
      const deny: ApprovalRule = {
        ...npmTest,
        id: 'deny-npm-test',
        behavior: 'deny',
      };
      expect(
        await within(
          askIn('/ws/w1/repo-b', [deny]),
          askIn('/ws/w1/repo-a', [deny]),
        ),
      ).toBe(true);
      expect(
        await within(
          askIn('/ws/w1/repo-b', []),
          askIn('/ws/w1/repo-a', [deny]),
        ),
      ).toBe(false);
    });
  });
});

describe('an agent message to a chat that writes the workspace CLAUDE.md without asking (CAN-4735)', () => {
  const root = '/ws/worktrees/a';
  const caller = {
    workspaceId: 'ws-dominance',
    worktreeId: 'wt-1',
    chatId: 'chat-caller',
  };
  const target = {
    workspaceId: 'ws-dominance',
    worktreeId: 'wt-target',
    chatId: 'chat-target',
  };
  const host: CanopyInjectedToolRuntime = {
    requestUserAnswers: () => Promise.resolve([]),
    loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
    worktreeActionRuntime: {
      projectId: caller.workspaceId,
      worktreeId: caller.worktreeId,
      chatId: caller.chatId,
      cwd: root,
      getWindow: () => null,
      interfacePort: windowAgentInterfacePort(() => null),
    },
    worktreeWatcherRuntime: {
      projectId: caller.workspaceId,
      worktreeId: caller.worktreeId,
      chatId: caller.chatId,
      chatTurn: true,
    },
  };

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

  it('admits it while the target asks before writing them, as the caller does', async () => {
    await expect(
      port(false).agentMessageAdmission(target, { scope: caller, host }),
    ).resolves.toBeDefined();
  });

  it('refuses it when the target dropped that protection', async () => {
    await expect(
      port(true).agentMessageAdmission(target, { scope: caller, host }),
    ).rejects.toMatchObject({ code: 'authorization_conflict' });
  });
});

describe('CAN-9908: what an agent’s message or new chat is admitted against once core-daemon owns the chats', () => {
  const caller = {
    workspaceId: 'ws-dominance',
    worktreeId: 'wt-1',
    chatId: 'chat-caller',
  };
  const target = {
    workspaceId: 'ws-dominance',
    worktreeId: 'wt-target',
    chatId: 'chat-target',
  };
  const host: CanopyInjectedToolRuntime = {
    requestUserAnswers: () => Promise.resolve([]),
    loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
    worktreeActionRuntime: {
      projectId: caller.workspaceId,
      worktreeId: caller.worktreeId,
      chatId: caller.chatId,
      cwd: '/ws/worktrees/a',
      getWindow: () => null,
      interfacePort: windowAgentInterfacePort(() => null),
    },
    worktreeWatcherRuntime: {
      projectId: caller.workspaceId,
      worktreeId: caller.worktreeId,
      chatId: caller.chatId,
      chatTurn: true,
    },
  };
  const call = { scope: caller, host };
  const chats = new Map<string, PersistedChatTab>();

  function stores(
    { worktreeId, chatId }: typeof caller,
    approvalMode: ApprovalMode,
    settings: Partial<PersistedChatTab> = {},
  ): void {
    chats.set(worktreeId, {
      id: chatId,
      title: chatId,
      createdAt: 1,
      messages: [],
      providerType: 'codex',
      model: 'gpt-5.4',
      approvalMode,
      sessionApprovalRules: [],
      selectedRepoId: 'repo-1',
      ...settings,
    } as PersistedChatTab);
  }

  const port = (): DesktopEnvironmentPort =>
    createDesktopEnvironmentPort(
      desktopEnvironmentPortDeps({
        runtime: () => {
          throw new Error('The message admission reaches no operation.');
        },
        newChatApprovalMode: () => Promise.resolve('auto'),
        chatExecutionRoot: () => Promise.resolve('/ws/worktrees/a'),
        terminalTurnStates: () => Promise.resolve(() => undefined),
      }),
    );

  beforeEach(() => {
    chats.clear();
    jest
      .spyOn(ChatStateConstructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    jest
      .spyOn(ChatStateService, 'getChatStateService')
      .mockImplementation(() => {
        throw new Error('The daemon owns the chats.');
      });
    jest
      .spyOn(SessionChatScopeReads, 'readSessionChatScope')
      .mockImplementation((_projectId, worktreeId) => {
        const tab = chats.get(worktreeId);
        return Promise.resolve({
          tabsFile: { tabs: tab ? [tab] : [] },
        } as never);
      });
    jest
      .spyOn(ResolveWorktree, 'resolveWorktreeCwd')
      .mockReturnValue('/ws/worktrees/a');
    jest
      .spyOn(TerminalSessions, 'getClaudeTerminalSessionService')
      .mockReturnValue({ getState: () => undefined } as never);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('admits a message by both chats’ stored approvals, and refuses a wider target', async () => {
    stores(caller, 'full-access');
    stores(target, 'ask');
    const admission = await port().agentMessageAdmission(target, call);
    expect(admission.check(chats.get('wt-target') as never)).toBeUndefined();
    stores(target, 'full-access');
    expect(admission.check(chats.get('wt-target') as never)).toContain(
      'changed while it was checked',
    );
    stores(caller, 'ask');
    await expect(
      port().agentMessageAdmission(target, call),
    ).rejects.toMatchObject({ code: 'authorization_conflict' });
  });

  it('refuses a chat it cannot read, or one a terminal drives', async () => {
    stores(caller, 'full-access');
    await expect(port().agentMessageAdmission(target, call)).rejects.toThrow(
      'archived or no longer open',
    );
    stores(target, 'ask');
    jest
      .mocked(SessionChatScopeReads.readSessionChatScope)
      .mockRejectedValueOnce(new Error('The daemon is gone.'));
    await expect(port().agentMessageAdmission(target, call)).rejects.toThrow(
      'The daemon is gone.',
    );
    stores(target, 'ask');
    const unread = { ...chats.get('wt-target') };
    delete unread.sessionApprovalRules;
    chats.set('wt-target', unread as PersistedChatTab);
    await expect(
      port().agentMessageAdmission(target, call),
    ).rejects.toMatchObject(chatTabFieldUnread('sessionApprovalRules'));
    for (const session of [{ sdkSessionId: 'session-1' }, {}]) {
      stores(target, 'ask', {
        providerType: 'claude',
        model: 'claude-opus-4-6',
        interfaceMode: 'claude-code',
        ...session,
      });
      await expect(
        port().agentMessageAdmission(target, call),
      ).rejects.toMatchObject({ code: 'invalid_target' });
    }
  });

  it('starts a chat by the calling chat’s stored approvals', async () => {
    const task = { workspaceId: 'ws-dominance', worktreeId: 'wt-target' };
    const start = (): Promise<unknown> =>
      port().agentChatStartAdmission(task, true, call);
    stores(caller, 'full-access');
    await expect(start()).resolves.toEqual({ approvalMode: 'auto' });
    await expect(
      port().agentChatStartPrecheck('ws-dominance', call),
    ).resolves.toBeUndefined();
    stores(caller, 'full-access', {
      sessionApprovalRules: [
        {
          id: 'deny-npm-test',
          behavior: 'deny',
          target: { kind: 'command', pattern: 'npm test' },
          createdAt: '2026-01-01T00:00:00.000Z',
          origin: 'prompt',
        },
      ],
    });
    await expect(start()).rejects.toMatchObject({
      code: 'authorization_conflict',
    });
    await expect(
      port().agentChatStartPrecheck('ws-dominance', call),
    ).rejects.toMatchObject({ code: 'authorization_conflict' });
    chats.clear();
    await expect(start()).rejects.toThrow('archived or no longer open');
    await expect(
      port().agentChatStartPrecheck('ws-dominance', call),
    ).rejects.toThrow('archived or no longer open');
  });
});

describe('CAN-7167 an agent asks before writing the chat store backups', () => {
  async function writeOutcome(path: string): Promise<string> {
    const root = await realpath(getDataDir());
    const policy = await effectiveApprovalPolicy({
      projectId: 'ws-dominance',
      worktreeId: 'wt-1',
      mode: 'auto',
      sessionRules: [],
      workspaceRoot: root,
    });
    return evaluateApproval(write(path), {
      mode: 'auto',
      rules: { session: [], project: [], global: [] },
      workspaceRoot: policy?.root ?? root,
      pathCaseInsensitive: policy?.pathCaseInsensitive ?? false,
      protectedFileWritePaths: policy?.protectedFileWritePaths ?? [],
    }).outcome;
  }

  it('asks before writing a backup, its records or a restore set-aside, and not for other data root files', async () => {
    const root = await realpath(getDataDir());
    const backups = join(root, 'backups', 'chat-storage');
    expect(await writeOutcome(join(root, 'notes.txt'))).toBe('allow');
    expect(await writeOutcome(backups)).toBe('prompt');
    expect(
      await writeOutcome(join(backups, 'before-flip', 'records.json')),
    ).toBe('prompt');
    expect(
      await writeOutcome(
        join(
          backups,
          'before-flip',
          'chat_storage_v2',
          'workspaces',
          'ws',
          'chat-storage-v2',
          'scope',
          'transcripts',
          'chat.jsonl',
        ),
      ),
    ).toBe('prompt');
    expect(
      await writeOutcome(
        join(
          backups,
          'before-flip.pre-restore-1',
          'chat_storage_v2',
          'chat-storage-v2',
          'scope',
          'live-index.json',
        ),
      ),
    ).toBe('prompt');
  });
});

describe('standalone native workflow policy withdrawal', () => {
  it.each(['disconnect', 'unreadable'])(
    'the preferences watch withdraws a running host on %s',
    async (change) => {
      const root = await mkdtemp(join(tmpdir(), 'native-policy-withdrawal-'));
      const previous = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = root;
      const cwd = join(root, 'workspace');
      await mkdir(cwd);
      const preferences = join(root, 'preferences.json');
      await writeFile(
        preferences,
        JSON.stringify({
          version: 1,
          preferences: {
            globalApprovalRules: [],
            googleSubscriptionDisconnected: false,
          },
        }),
      );
      let finish: (() => void) | undefined;
      const withdrawn = new Promise<void>((resolve) => {
        finish = resolve;
      });
      jest.mocked(openAntigravityRuntime).mockImplementation((input) => {
        input.signal?.addEventListener('abort', () => finish?.(), {
          once: true,
        });
        return Promise.resolve({
          client: {} as AcpClient,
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
      let timer: NodeJS.Timeout | undefined;
      try {
        await host.open({
          profile: join(root, 'profile'),
          signal: new AbortController().signal,
          mcpServerNames: [],
          onUpdate() {},
          onPermission: (): Promise<'deny'> => Promise.resolve('deny'),
        });
        await writeFile(
          preferences,
          change === 'unreadable'
            ? '{broken'
            : JSON.stringify({
                version: 1,
                preferences: { googleSubscriptionDisconnected: true },
              }),
        );
        await Promise.race([
          withdrawn,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    'Policy withdrawal did not reach the owned runtime',
                  ),
                ),
              5000,
            );
          }),
        ]);
        await expect(host.assertEnabled()).rejects.toThrow();
      } finally {
        clearTimeout(timer);
        await host.dispose?.();
        jest.mocked(openAntigravityRuntime).mockReset();
        if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = previous;
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("a delegate's web research stays within its parent's policy", () => {
  const networkDeny: ApprovalRule = {
    id: 'deny-internal',
    behavior: 'deny',
    target: { kind: 'network', host: 'internal.example.com' },
    createdAt: '2026-12-18T00:00:00.000Z',
    origin: 'prompt',
  };
  const workspaces: string[] = [];

  afterAll(async () => {
    await Promise.all(
      workspaces.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function delegate(
    rules: ApprovalRule[],
    answer: (check: ApprovalCheck) => 'allow' | 'deny' = () => 'allow',
    allowed: () => Promise<boolean> = () => Promise.resolve(true),
    botModeRefusal: string | null = null,
    approvalMode: ApprovalMode = 'ask',
  ): Promise<{
    tools: DelegationNativePolicy;
    asked: ApprovalCheck[];
    cwd: string;
  }> {
    const asked: ApprovalCheck[] = [];
    const decide = (check: ApprovalCheck): string =>
      evaluateApproval(check, {
        mode: approvalMode,
        rules: { session: rules, project: [], global: [] },
      }).outcome;
    const approval: ApprovalSessionHandle = {
      check: (check) => {
        const outcome = decide(check);
        if (outcome !== 'prompt')
          return Promise.resolve({
            decision: outcome === 'allow' ? 'allow' : 'deny',
          });
        asked.push(check);
        return Promise.resolve({ decision: answer(check) });
      },
      evaluate: (check) =>
        Promise.resolve(
          decide(check) === 'deny'
            ? 'deny'
            : decide(check) === 'allow'
              ? 'allow'
              : 'prompt',
        ),
      setMode: () => undefined,
      policyContextKey: () => 'policy',
      reevaluatePendingApprovals: () => Promise.resolve(),
      botModeToolRefusal: () => Promise.resolve(botModeRefusal),
      dispose: () => undefined,
    };
    const cwd = await mkdtemp(join(tmpdir(), 'delegate-web-'));
    workspaces.push(cwd);
    const tools = new DelegationNativePolicy({
      cwd,
      writePaths: [],
      approval,
      mode: (): ApprovalMode => approvalMode,
      allowed,
      signal: new AbortController().signal,
      delegationId: 'delegate-web',
      emit: (): Promise<void> => Promise.resolve(),
    });
    return { tools, asked, cwd };
  }

  it('tells a delegated task how to write a read path it refused', () => {
    for (const file of ['docs ', '~/docs'])
      expect(delegatedToolDenialReason('Grep', { path: file })).toContain(
        'without spaces at either end',
      );
    expect(delegatedToolDenialReason('Grep', { path: 'my docs' })).toBe(
      undefined,
    );
  });

  describe.each<ApprovalMode>(['ask', 'auto', 'full-access'])(
    'read paths of a delegated task in %s mode (CAN-9909)',
    (approvalMode) => {
      const allowReads = ['Read', 'Grep', 'Glob'].map(
        (toolName): ApprovalRule => ({
          id: `allow-${toolName}`,
          behavior: 'allow',
          target: { kind: 'tool', toolName },
          createdAt: '2026-12-28T00:00:00.000Z',
          origin: 'prompt',
        }),
      );
      const inputFor = (tool: string, file: string): Record<string, unknown> =>
        tool === 'Read'
          ? { file_path: file }
          : { pattern: tool === 'Glob' ? '**/*.md' : 'text', path: file };

      async function fixture(rules: ApprovalRule[]): Promise<{
        tools: DelegationNativePolicy;
        asked: ApprovalCheck[];
        cwd: string;
        outside: string;
      }> {
        const made = await delegate(
          rules,
          undefined,
          undefined,
          undefined,
          approvalMode,
        );
        const outside = await mkdtemp(join(tmpdir(), 'delegate-outside-'));
        workspaces.push(outside);
        await mkdir(join(made.cwd, 'my docs'));
        await symlink(outside, join(made.cwd, 'link'), 'junction');
        return { ...made, outside };
      }

      it.each(['Read', 'Grep', 'Glob'])(
        'refuses a %s path that can name another file, without asking',
        async (tool) => {
          for (const rules of [[], allowReads]) {
            const { tools, asked, cwd, outside } = await fixture(rules);
            const paths = [
              join(cwd, 'link'),
              `${join(cwd, 'link')} `,
              'link ',
              `${join(cwd, 'link')}\t`,
              outside,
              ` ${outside}`,
              '~',
              '~/notes',
              ' ~/notes',
              `${join(cwd, 'my docs')} `,
            ];
            const allowed: string[] = [];
            for (const [index, file] of paths.entries())
              if (
                await tools.authorize(tool, inputFor(tool, file), `r-${index}`)
              )
                allowed.push(file);
            expect(allowed).toEqual([]);
            expect(asked).toEqual([]);
          }
        },
      );

      it.each(['Read', 'Grep', 'Glob'])(
        'still allows a plain %s path in the worktree',
        async (tool) => {
          const { tools, cwd } = await fixture(allowReads);
          for (const file of [join(cwd, 'my docs'), 'my docs', cwd])
            await expect(
              tools.authorize(tool, inputFor(tool, file), `plain-${file}`),
            ).resolves.toBe(true);
        },
      );
    },
  );

  it('asks the parent for every host before a search, and any network deny refuses it', async () => {
    const open = await delegate([]);
    await expect(
      open.tools.authorize('WebSearch', { query: 'forecast' }, 'search-1'),
    ).resolves.toBe(true);
    expect(open.asked).toEqual([{ kind: 'network', host: '*', isGrant: true }]);

    const denied = await delegate([networkDeny]);
    await expect(
      denied.tools.authorize('WebSearch', { query: 'forecast' }, 'search-2'),
    ).resolves.toBe(false);
    expect(denied.asked).toEqual([]);
  });

  it('needs every named domain allowed, and asks nothing more once authority is lost', async () => {
    const partial = await delegate([], (check) =>
      check.kind === 'network' && check.host === 'noaa.gov' ? 'deny' : 'allow',
    );
    const bounded = {
      query: 'q',
      allowed_domains: ['weather.gov', 'noaa.gov'],
    };
    await expect(
      partial.tools.authorize('WebSearch', bounded, 'search-3'),
    ).resolves.toBe(false);
    expect(partial.asked).toHaveLength(2);

    let entries = 0;
    const lost = await delegate([], undefined, () =>
      Promise.resolve(++entries <= 1),
    );
    await expect(
      lost.tools.authorize('WebSearch', bounded, 'search-4'),
    ).resolves.toBe(false);
    expect(lost.asked).toHaveLength(1);
  });

  it("turns a Codex child's hosted search off only under a network deny", async () => {
    await expect(
      (await delegate([networkDeny])).tools.codexWebSearchDenied(),
    ).resolves.toBe(true);
    await expect(
      (await delegate([])).tools.codexWebSearchDenied(),
    ).resolves.toBe(false);
  });

  it('refuses web research the root turn holds under Bot mode, Codex hosted search included', async () => {
    const held = await delegate([], undefined, undefined, 'held');
    await expect(
      held.tools.authorize('WebSearch', { query: 'forecast' }, 'search-5'),
    ).resolves.toBe(false);
    await expect(
      held.tools.authorize(
        'WebFetch',
        { url: 'https://example.com/', prompt: 'p' },
        'fetch-1',
      ),
    ).resolves.toBe(false);
    expect(held.asked).toEqual([]);
    await expect(held.tools.codexWebSearchDenied()).resolves.toBe(true);
  });
});

describe('a flattened MCP tool name is approved only as its exact server and tool (CAN-10319)', () => {
  const rule = (
    behavior: 'allow' | 'deny',
    server: string,
    tool?: string,
  ): ApprovalRule => ({
    id: `${behavior}-${server}-${tool ?? 'any'}`,
    behavior,
    target:
      tool === undefined
        ? { kind: 'mcp', server }
        : { kind: 'mcp', server, tool },
    createdAt: '2026-12-21T00:00:00.000Z',
    origin: 'prompt',
  });

  async function claudeChatCall(
    toolName: string,
    servers: {
      configured: string[];
      reported?: string[];
      live?: string[] | 'unreadable';
    },
    rules: ApprovalRule[] = [],
  ): Promise<{ check: ApprovalCheck; outcome: string } | { denied: string }> {
    const session = new ClaudeSessionMcpServers(() => servers.configured);
    session.observeInit({
      type: 'system',
      subtype: 'init',
      mcp_servers: (servers.reported ?? []).map((name) => ({
        name,
        status: 'connected',
      })),
    });
    const live = servers.live;
    const mcpServers = await session.forTool(toolName, {
      mcpServerStatus: () =>
        live === 'unreadable'
          ? Promise.reject(new Error('The session closed.'))
          : Promise.resolve((live ?? []).map((name) => ({ name }))),
    });
    const approval = approvalCheckForClaudeTool(toolName, {}, '/ws', {
      mcpServers,
    });
    if (approval.failClosedReason) return { denied: approval.failClosedReason };
    return {
      check: approval.check,
      outcome: evaluateApproval(approval.check, {
        mode: 'ask',
        rules: { session: rules, project: [], global: [] },
      }).outcome,
    };
  }

  it('asks about a registered tool whose name has "__", as that server and tool', async () => {
    await expect(
      claudeChatCall('mcp__aws-mcp__aws___run_script', {
        configured: ['github'],
        live: ['aws-mcp'],
      }),
    ).resolves.toEqual({
      check: { kind: 'mcp', server: 'aws-mcp', tool: 'aws___run_script' },
      outcome: 'prompt',
    });
    await expect(
      claudeChatCall('mcp__team__docs__search', { configured: ['team__docs'] }),
    ).resolves.toEqual({
      check: { kind: 'mcp', server: 'team__docs', tool: 'search' },
      outcome: 'prompt',
    });
    await expect(
      claudeChatCall('mcp__claude_ai_Gmail__list__threads', {
        configured: [],
        reported: ['claude.ai Gmail'],
      }),
    ).resolves.toEqual({
      check: { kind: 'mcp', server: 'claude_ai_Gmail', tool: 'list__threads' },
      outcome: 'prompt',
    });
    await expect(
      claudeChatCall('mcp__github__create_issue', {
        configured: [],
        live: 'unreadable',
      }),
    ).resolves.toEqual({
      check: { kind: 'mcp', server: 'github', tool: 'create_issue' },
      outcome: 'prompt',
    });
  });

  it('applies saved rules to the exact resolved pair, never to the other reading of the name', async () => {
    const asDocsApi = { configured: ['docs__api'] };
    const asDocs = { configured: ['docs'] };
    for (const saved of [
      rule('allow', 'docs', 'api__search'),
      rule('allow', 'docs'),
    ])
      await expect(
        claudeChatCall('mcp__docs__api__search', asDocsApi, [saved]),
      ).resolves.toMatchObject({ outcome: 'prompt' });
    await expect(
      claudeChatCall('mcp__docs__api__search', asDocsApi, [
        rule('allow', 'docs__api', 'search'),
      ]),
    ).resolves.toMatchObject({ outcome: 'allow' });
    await expect(
      claudeChatCall('mcp__docs__api__search', asDocsApi, [
        rule('deny', 'docs__api'),
        rule('allow', 'docs', 'api__search'),
      ]),
    ).resolves.toMatchObject({ outcome: 'deny' });
    await expect(
      claudeChatCall('mcp__docs__api__search', asDocs, [
        rule('allow', 'docs__api', 'search'),
      ]),
    ).resolves.toEqual({
      check: { kind: 'mcp', server: 'docs', tool: 'api__search' },
      outcome: 'prompt',
    });
  });

  it('denies a colliding, unknown or unlisted name before any rule or prompt, naming the candidates', async () => {
    const reason = async (
      ...args: Parameters<typeof claudeChatCall>
    ): Promise<string | undefined> => {
      const result = await claudeChatCall(...args);
      return 'denied' in result ? result.denied : undefined;
    };
    await expect(
      reason(
        'mcp__docs__api__search',
        { configured: ['docs'], live: ['docs__api'] },
        [rule('allow', 'docs'), rule('allow', 'docs__api')],
      ),
    ).resolves.toMatch(
      /^Couldn't tell which MCP server runs mcp__docs__api__search: it could be server "docs" with tool "api__search" or server "docs__api" with tool "search", and both servers are connected\./,
    );
    await expect(
      reason('mcp__aws-mcp__aws___run_script', { configured: ['github'] }),
    ).resolves.toContain(
      'no connected server is named "aws-mcp", "aws-mcp__aws", or "aws-mcp__aws_"',
    );
    await expect(
      reason(
        'mcp__aws-mcp__aws___run_script',
        { configured: ['aws-mcp'], live: 'unreadable' },
        [rule('allow', 'aws-mcp')],
      ),
    ).resolves.toContain("couldn't list its connected servers");
    await expect(
      reason('mcp__my_api__list__items', {
        configured: ['my.api'],
        reported: ['my_api'],
      }),
    ).resolves.toContain(
      'servers "my.api" and "my_api" both appear as "my_api" in tool calls',
    );
    const stopped = new AbortController();
    stopped.abort();
    await expect(
      new ClaudeSessionMcpServers(() => ['aws-mcp']).forTool(
        'mcp__aws-mcp__aws___run_script',
        { mcpServerStatus: () => new Promise(() => undefined) },
        stopped.signal,
      ),
    ).resolves.toBeUndefined();
    expect(
      approvalCheckForClaudeTool('mcp__docs__api__search', {}, '/ws')
        .failClosedReason,
    ).toMatch(/^Couldn't tell which MCP server runs/);
  });

  describe('in a managed delegation', () => {
    const workspaces: string[] = [];
    afterAll(async () => {
      await Promise.all(
        workspaces.map((dir) => rm(dir, { recursive: true, force: true })),
      );
    });

    async function delegatedCall(
      toolName: string,
      gated: string[],
      selected: string[],
    ): Promise<{ result: boolean | string; asked: ApprovalCheck[] }> {
      const asked: ApprovalCheck[] = [];
      const approval: ApprovalSessionHandle = {
        check: (check) => {
          asked.push(check);
          return Promise.resolve({ decision: 'allow' });
        },
        evaluate: () => Promise.resolve('prompt'),
        setMode: () => undefined,
        policyContextKey: () => 'policy',
        reevaluatePendingApprovals: () => Promise.resolve(),
        botModeToolRefusal: () => Promise.resolve(null),
        dispose: () => undefined,
      };
      const cwd = await mkdtemp(join(tmpdir(), 'delegate-mcp-'));
      workspaces.push(cwd);
      const tools = new DelegationNativePolicy({
        cwd,
        writePaths: [],
        approval,
        mode: (): ApprovalMode => 'ask',
        allowed: (): Promise<boolean> => Promise.resolve(true),
        signal: new AbortController().signal,
        delegationId: 'delegate-mcp',
        mcpServerNames: selected,
        emit: (): Promise<void> => Promise.resolve(),
      });
      const target = gatedClaudeMcpTarget(
        toolName,
        gated,
        await new ClaudeSessionMcpServers(() => selected).forTool(toolName, {
          mcpServerStatus: () =>
            Promise.resolve(selected.map((name) => ({ name }))),
        }),
      );
      if (!target) return { result: 'transport-gated', asked };
      if ('denied' in target) return { result: target.denied, asked };
      return {
        result: await tools.authorizeMcpToolUse(
          target.server,
          target.tool,
          {},
          'toolu_1',
        ),
        asked,
      };
    }

    it('asks the parent about a gated server\'s tool whose name has "__"', async () => {
      await expect(
        delegatedCall(
          'mcp__aws-mcp__aws___run_script',
          ['aws-mcp'],
          ['aws-mcp', 'github'],
        ),
      ).resolves.toEqual({
        result: true,
        asked: [{ kind: 'mcp', server: 'aws-mcp', tool: 'aws___run_script' }],
      });
    });

    it('denies a name that may belong to a gated server without asking, and never falls back to the transport', async () => {
      const colliding = await delegatedCall(
        'mcp__docs__api__search',
        ['docs__api'],
        ['docs', 'docs__api'],
      );
      expect(colliding.result).toMatch(/^Couldn't tell which MCP server runs/);
      expect(colliding.asked).toEqual([]);
      await expect(
        delegatedCall('mcp__docs__api__search', ['github'], ['docs', 'github']),
      ).resolves.toEqual({ result: 'transport-gated', asked: [] });
    });
  });
});

registerApprovalModesMainHostedSuite();
