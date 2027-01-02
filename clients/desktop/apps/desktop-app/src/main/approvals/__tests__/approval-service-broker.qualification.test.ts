import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals';
import { CodexAppServerClient } from '@canopy/desktop-shared/node/agent/providers/codex/app-server-client';
import { isPathCaseInsensitiveAt } from '@canopy/desktop-shared/node/approvals/paths';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/approvals/tool-checks';
import {
  FAIL_CLOSED_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
} from '@canopy/protocol/approvals';
import type {
  ApprovalCheck,
  ApprovalMode,
  ApprovalRule,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  HIDDEN_IN_CODEX_SHELL,
  inCodexShell,
  PLAIN_IN_CODEX_SHELL,
} from '../../../../../../packages/core-runtime/src/node/agent/approvals/__tests__/codex-shell-cases';
import type * as DaemonChatSession from '../../canopy-runtime/daemon-chat-session';
import * as receiptRoute from '../../canopy-runtime/daemon-chat-approval-receipt-route';
import { authorizeCopilotNativeTool } from '@canopy/desktop-shared/node/copilot/tool-approval';
import { createWorkspaceClaudeMd } from '../../lib/workspace-claude-md';
import * as constructionGate from '../../services/chat-state-construction-gate';
import {
  AMBIENT_TURN_APPROVAL_DENIAL,
  recordOrchestratorTurn,
} from '../../app-advisor/ambient-turn-policy';
import {
  APPROVAL_REQUEST_RESOLVED,
  createApprovalSession,
  type ApprovalSessionHandle,
  type ApprovalSessionContext,
} from '../approval-service';
import {
  requestApprovalDecision,
  type ApprovalBridgeResult,
} from '../prompt-bridge';
import type * as PromptBridge from '../prompt-bridge';
import { requestChatApproval } from '../approval-session-registry';
import { asksForDaemonTurn, runForDaemonTurn } from '../daemon-turn-requests';
import {
  markApprovalSettled,
  registerPendingApproval,
} from '../pending-approvals';
import {
  guardUnreadSessionRules,
  noteSessionRulesRead,
} from '../unread-session-rules';

jest.mock('../prompt-bridge', (): unknown => {
  const actual: typeof PromptBridge = jest.requireActual('../prompt-bridge');
  return {
    ApprovalRequestEndedError: actual.ApprovalRequestEndedError,
    requestApprovalDecision: jest.fn(),
  };
});

let mockApprovalsFilePath = '';

jest.mock('../../lib/approvals-persistence', (): unknown => ({
  readWorkspaceApprovals: (): Promise<unknown> =>
    Promise.resolve({ version: 1, rules: [] }),
  readWorkspaceApprovalsResult: (): Promise<unknown> =>
    mockWorkspaceRead?.() ??
    Promise.resolve({ file: { version: 1, rules: [] }, status: 'ok' }),
  getWorkspaceApprovalsFilePath: (): string => mockApprovalsFilePath,
}));
jest.mock('../../lib/workspace-approvals-manifest', (): unknown => ({
  readWorkspaceApprovalsManifest: (): Promise<unknown> =>
    Promise.resolve({ rules: [] }),
}));

let mockPreferencesSave: Promise<void> = Promise.resolve();
let mockGlobalApprovalRules: ApprovalRule[] = [];
let mockWorkspaceRead: (() => Promise<unknown>) | null = null;
let mockGlobalReads = 0;

jest.mock('../../lib/preferences-store', (): unknown => ({
  readPreferencesFile: (): Promise<unknown> =>
    Promise.resolve({ globalApprovalRules: [] }),
  readPreferencesFileDetailed: (): Promise<unknown> => {
    mockGlobalReads += 1;
    return Promise.resolve({
      preferences: { globalApprovalRules: mockGlobalApprovalRules },
      authority: 'ok',
    });
  },
  peekPreferencesLoadError: (): null => null,
  updatePreferencesFile: jest.fn(() => mockPreferencesSave),
}));

jest.mock('../../canopy-runtime/daemon-approvals-route', (): unknown => ({
  addApprovalRuleInDaemon: jest.fn(() => mockPreferencesSave),
}));

jest.mock('../../observability', (): unknown => ({
  getObservabilityService: () => ({
    recordApprovalDecision: jest.fn(),
    recordSessionDiagnostic: jest.fn(),
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
  }),
}));

jest.mock('../../observability/ingest', (): unknown => ({
  getExecutionObservabilityIngest: () => ({
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
  }),
}));

jest.mock('../../services/attention-tracker', (): unknown => ({
  getAttentionTracker: () => ({ mark: jest.fn(), clear: jest.fn() }),
}));

jest.mock('../../lib/main-process-logging', (): unknown => ({
  logMainProcessWarn: jest.fn(),
  logMainProcessError: jest.fn(),
}));

let mockChatInstruction: ((params: object) => Promise<unknown>) | null = null;
jest.mock('../../canopy-runtime/daemon-chat-session', (): unknown => {
  const actual = jest.requireActual<typeof DaemonChatSession>(
    '../../canopy-runtime/daemon-chat-session',
  );
  return {
    ...actual,
    openDaemonChatSession: (
      ...args: Parameters<typeof actual.openDaemonChatSession>
    ): Promise<unknown> =>
      mockChatInstruction
        ? Promise.resolve({
            instruction: (_operation: string, params: object) =>
              mockChatInstruction?.(params),
          })
        : actual.openDaemonChatSession(...args),
  };
});

import {
  recordAccountMcpServerAccount,
  forgetAccountMcpServerAccounts,
} from '../../mcp/account-mcp-server-accounts';

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

type ReceiptTab = { messages: PersistedChatMessage[] };
let mockReceiptTab: ReceiptTab = { messages: [] };
jest.mock('../../services/chat-state-service', (): unknown => ({
  getChatStateService: () => ({
    updateCompatibilityTab: (
      _target: unknown,
      _chat: string,
      update: (tab: ReceiptTab) => ReceiptTab | null,
    ): Promise<unknown> => {
      const next = update(mockReceiptTab);
      if (next) mockReceiptTab = next;
      return Promise.resolve({
        updated: next !== null,
        tabsFile: { tabs: [mockReceiptTab] },
      });
    },
  }),
}));

const mockRequestApprovalDecision = jest.mocked(requestApprovalDecision);
const CHECK: ApprovalCheck = { kind: 'tool', toolName: 'NotebookEdit' };
const DISPLAY = {
  title: 'Edit the notebook',
  details: { kind: 'tool', toolName: 'NotebookEdit' } as const,
};
const PROJECT = 'project-1';
const CHAT = {
  projectId: PROJECT,
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const FAIL_CLOSED = { decision: 'deny', message: FAIL_CLOSED_MESSAGE };
const POLICY_DENIED = {
  decision: 'deny',
  message: POLICY_DENIED_FALLBACK_MESSAGE,
};
const ALWAYS_ALLOW: ApprovalBridgeResult = {
  kind: 'decision',
  by: 'client',
  decision: {
    behavior: 'allow',
    scope: 'global',
    target: { kind: 'tool', toolName: 'NotebookEdit' },
  },
};

const previousDataDir = process.env.CANOPY_DATA_DIR;
let root = '';
let workspace = '';
const sessions: ApprovalSessionHandle[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'approvals-')));
  process.env.CANOPY_DATA_DIR = root;
  workspace = join(root, 'workspaces', PROJECT);
  mkdirSync(join(workspace, 'notes'), { recursive: true });
  mockApprovalsFilePath = join(workspace, 'approvals.json');
});
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  mockRequestApprovalDecision.mockReset();
  mockPreferencesSave = Promise.resolve();
  mockGlobalApprovalRules = [];
  mockWorkspaceRead = null;
  mockChatInstruction = null;
  rmSync(root, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
});

const rule = (
  behavior: 'allow' | 'deny',
  target: ApprovalRule['target'],
): ApprovalRule => ({
  id: `${behavior}-${JSON.stringify(target)}`,
  behavior,
  target,
  createdAt: '2026-12-03T00:00:00.000Z',
  origin: 'prompt',
});
const allowWrites = (path: string): ApprovalRule =>
  rule('allow', { kind: 'file-write', path });

function openSession(
  context: Partial<ApprovalSessionContext> = {},
): ApprovalSessionHandle {
  const session = createApprovalSession({
    sessionKey: 'session-1',
    ...CHAT,
    chatTurn: true,
    provider: 'claude',
    workspaceRoot: workspace,
    mode: 'ask',
    sessionRules: [],
    getWindow: () => null,
    trackChatTurn: false,
    ...context,
  });
  sessions.push(session);
  return session;
}
const autoSession = (...sessionRules: ApprovalRule[]): ApprovalSessionHandle =>
  openSession({ mode: 'auto', sessionRules });

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  if (!condition()) throw new Error('condition never held');
}

function bridgeResolves(result: ApprovalBridgeResult): void {
  mockRequestApprovalDecision.mockImplementationOnce(() =>
    Promise.resolve(result),
  );
}

type Outcome = 'asks' | 'allows' | 'denies';
async function outcomeOf(
  run: () => Promise<{ decision: string }>,
): Promise<Outcome | 'other'> {
  mockRequestApprovalDecision.mockReset();
  bridgeResolves({ kind: 'policy_denied' });
  const { decision } = await run();
  const asked = mockRequestApprovalDecision.mock.calls.length;
  if (decision === 'deny' && asked === 1) return 'asks';
  if (decision === 'allow' && asked === 0) return 'allows';
  if (decision === 'deny' && asked === 0) return 'denies';
  return 'other';
}
function decide(
  session: ApprovalSessionHandle,
  target: ApprovalCheck | string,
): Promise<Outcome | 'other'> {
  const check: ApprovalCheck =
    typeof target === 'string' ? { kind: 'file-write', path: target } : target;
  return outcomeOf(() =>
    session.check(check, { title: 'Check', details: check }),
  );
}
async function expectAll(
  outcome: Outcome,
  session: ApprovalSessionHandle,
  ...targets: (ApprovalCheck | string)[]
): Promise<void> {
  for (const target of targets)
    expect([target, await decide(session, target)]).toEqual([target, outcome]);
}

const notes = (name: string): string => join(workspace, 'notes', name);
const claudeMd = (): string => join(workspace, 'CLAUDE.md');
function file(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'text');
  return path;
}
function link(path: string, target: string): string {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  symlinkSync(target, path);
  return path;
}
const read = (toolName: string, readPath: string): ApprovalCheck => ({
  kind: 'tool',
  toolName,
  readPath,
});

describe('asking the owner', () => {
  it('shows each blocked force-push once in the chat when a continued turn reuses its tool id', async () => {
    let continuation = false;
    mockReceiptTab = { messages: [] };
    const inMain = jest
      .spyOn(receiptRoute, 'commitChatApprovalReceipt')
      .mockImplementation((_chat, _receipt, inProcess) => inProcess());
    const session = openSession({
      trackChatTurn: true,
      getTurnUserMessageId: () => 'user-message',
      isContinuation: () => continuation,
    });
    for (const branch of ['main', 'master', 'master']) {
      const check = {
        kind: 'command' as const,
        command: `git push --force origin ${branch}`,
        cwd: '/tmp',
      };
      await expect(
        session.check(check, {
          title: 'Shell',
          details: check,
          toolUseId: 'same-id',
        }),
      ).resolves.toMatchObject({
        message: matching(/force-push/),
      });
      continuation = true;
    }
    expect(
      mockReceiptTab.messages.map((message) => message.blocks[0]),
    ).toMatchObject(
      ['main', 'master'].map((branch) => ({
        type: 'approval_safety_denied_info',
        toolUseId: 'same-id',
        command: `git push --force origin ${branch}`,
      })),
    );
    inMain.mockRestore();
  });

  it('denies without asking when the service cannot record that the turn waits', async () => {
    const pauses: unknown[] = [];
    mockChatInstruction = (params): Promise<unknown> => {
      pauses.push(Reflect.get(params, 'type'));
      return pauses.length === 1
        ? Promise.reject(new Error('not recorded'))
        : Promise.resolve({ committed: true });
    };
    await expect(
      openSession({ trackChatTurn: true }).check(CHECK, DISPLAY),
    ).resolves.toEqual(FAIL_CLOSED);
    expect(pauses).toEqual(['PauseOpened', 'PauseClosed']);
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
  }, 60_000);

  it('denies at once, without asking, while the turn answers someone else’s Slack message', async () => {
    const denied = { decision: 'deny', message: AMBIENT_TURN_APPROVAL_DENIAL };
    const named = openSession({
      getTurnUserMessageId: () => 'ambient-turn-message',
    });
    await expect(named.check(CHECK, DISPLAY)).resolves.toEqual(denied);
    recordOrchestratorTurn(CHAT, 'ambient-turn-message');
    const session = openSession();
    await expect(session.check(CHECK, DISPLAY)).resolves.toEqual(denied);
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    recordOrchestratorTurn(CHAT, 'owner-turn-message');
    bridgeResolves({ kind: 'policy_denied' });
    await expect(session.check(CHECK, DISPLAY)).resolves.toEqual(POLICY_DENIED);
    expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(1);
  });

  it('denies when the question ends without an answer', async () => {
    const { ApprovalRequestEndedError } =
      jest.requireActual<typeof PromptBridge>('../prompt-bridge');
    const session = openSession();
    bridgeResolves({ kind: 'revalidation_failed' });
    await expect(session.check(CHECK, DISPLAY)).resolves.toEqual(FAIL_CLOSED);
    for (const reason of ['turn_cancelled', 'approval_no_client']) {
      mockRequestApprovalDecision.mockImplementationOnce(() =>
        Promise.reject(new ApprovalRequestEndedError(reason)),
      );
      await expect(session.check(CHECK, DISPLAY)).resolves.toEqual(FAIL_CLOSED);
    }
  });

  it('checks the rules again before an answer counts, and refuses it once the session is over', async () => {
    const session = openSession();
    const asked = Promise.withResolvers<() => Promise<ApprovalRevalidation>>();
    const answer = Promise.withResolvers<ApprovalBridgeResult>();
    mockRequestApprovalDecision.mockImplementationOnce((options) => {
      if (options.revalidate) asked.resolve(options.revalidate);
      return answer.promise;
    });
    const checked = session.check(CHECK, DISPLAY);
    const revalidate = await asked.promise;
    await expect(revalidate()).resolves.toBe('prompt');
    session.dispose();
    await expect(revalidate()).resolves.toBe('failed');
    answer.resolve({ kind: 'revalidation_failed' });
    await expect(checked).resolves.toMatchObject({ decision: 'deny' });
  });

  it('runs a remembered allow only after its rule is saved, and denies when the service cannot save it', async () => {
    const session = openSession();
    const saved = Promise.withResolvers<void>();
    mockPreferencesSave = saved.promise;
    bridgeResolves(ALWAYS_ALLOW);
    let outcome: unknown;
    const checked = session.check(CHECK, DISPLAY).then((result) => {
      outcome = result;
      return result;
    });
    await until(() => mockRequestApprovalDecision.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(outcome).toBeUndefined();
    saved.resolve();
    await expect(checked).resolves.toMatchObject({ decision: 'allow' });

    const { addApprovalRuleInDaemon } =
      await import('../../canopy-runtime/daemon-approvals-route');
    const { updatePreferencesFile } =
      await import('../../lib/preferences-store');
    jest.mocked(updatePreferencesFile).mockClear();
    jest.mocked(addApprovalRuleInDaemon).mockRejectedValueOnce(
      Object.assign(new Error('Core daemon is unavailable.'), {
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      }),
    );
    const next = openSession();
    bridgeResolves(ALWAYS_ALLOW);
    await expect(next.check(CHECK, DISPLAY)).resolves.toEqual(FAIL_CLOSED);
    expect(jest.mocked(addApprovalRuleInDaemon).mock.lastCall).toMatchObject([
      {
        scope: 'global',
        rule: {
          behavior: 'allow',
          target: { kind: 'tool', toolName: 'NotebookEdit' },
        },
      },
      {},
    ]);
    expect(updatePreferencesFile).not.toHaveBeenCalled();
  });

  it('still knows which turn of the background service asks', async () => {
    const known: boolean[] = [];
    mockRequestApprovalDecision.mockImplementation(({ event }) => {
      known.push(asksForDaemonTurn(event));
      return Promise.resolve({ kind: 'policy_denied' });
    });
    const session = openSession();
    const checkInTurn = (): Promise<unknown> =>
      runForDaemonTurn(CHAT, () => session.check(CHECK, DISPLAY));
    await Promise.all([checkInTurn(), checkInTurn()]);
    await session.check(CHECK, DISPLAY);
    expect(known).toEqual([true, true, false]);
  });

  it.each(['dispose', 'invalidatePending'] as const)(
    'ends a question that comes up only after %s',
    async (ending) => {
      const session = openSession();
      const abort = new AbortController();
      const requestId = `late-${ending}`;
      mockRequestApprovalDecision.mockImplementationOnce(
        ({ sessionKey, event, getWindow, revalidate, onRegistered }) => {
          session[ending]?.();
          registerPendingApproval({
            requestId,
            sessionKey,
            presentation: event,
            getWindow,
            localWindowOnly: false,
            revalidate,
            redeliver: () => false,
            host: null,
            abort,
          });
          onRegistered?.(requestId);
          return abort.signal.aborted
            ? Promise.reject(new Error('The request ended.'))
            : Promise.resolve({ kind: 'policy_denied' });
        },
      );
      try {
        await expect(session.check(CHECK, DISPLAY)).resolves.toMatchObject({
          decision: 'deny',
        });
        expect(abort.signal.aborted).toBe(true);
      } finally {
        markApprovalSettled(requestId);
      }
    },
  );

  it('names the account a connected tool acts as, and saves the rule for that exact server', async () => {
    forgetAccountMcpServerAccounts();
    const slack = 'appproxy-slack-globex--0123456789abcdef';
    const account = { connector: 'Slack', account: 'globex' };
    recordAccountMcpServerAccount(slack, account);
    const session = openSession();
    for (const [server, shown] of [
      [slack, account],
      ['appproxy-linear--fedcba9876543210', {}],
    ] as const) {
      const target = { kind: 'mcp' as const, server, tool: 'send_message' };
      bridgeResolves({ kind: 'policy_denied' });
      await session.check(target, {
        title: 'Use it',
        details: target,
        suggestedTarget: target,
      });
      const event = mockRequestApprovalDecision.mock.lastCall?.[0].event;
      expect(event?.details).toEqual({ ...target, ...shown });
      expect(event?.suggestedTarget).toEqual(target);
    }
  });
});

describe('which saved rules decide', () => {
  const tool = (toolName: string): ApprovalRule['target'] => ({
    kind: 'tool',
    toolName,
  });
  const outcomeOf = (
    session: ApprovalSessionHandle,
    toolName: string,
  ): Promise<string> => {
    if (session.evaluate === undefined)
      throw new Error('approval session has no evaluate');
    return session.evaluate({ kind: 'tool', toolName });
  };

  it('uses every rule and the mode, but only denials while the workspace rules are unreadable, even in Full Access', async () => {
    mockGlobalApprovalRules = [
      rule('allow', tool('GlobalAllowed')),
      rule('deny', tool('GlobalDenied')),
    ];
    const outcomes = async (
      session: ApprovalSessionHandle,
    ): Promise<string[]> => {
      const found: string[] = [];
      for (const name of [
        'GlobalAllowed',
        'NoRule',
        'GlobalDenied',
        'ProjectAllowed',
        'ProjectDenied',
      ])
        found.push(await outcomeOf(session, name));
      return found;
    };
    const session = openSession();
    await expect(outcomes(session)).resolves.toEqual([
      'allow',
      'prompt',
      'deny',
      'prompt',
      'prompt',
    ]);
    session.setMode('full-access');
    await expect(outcomes(session)).resolves.toEqual([
      'allow',
      'allow',
      'deny',
      'allow',
      'allow',
    ]);
    const rules = [
      rule('allow', tool('ProjectAllowed')),
      rule('deny', tool('ProjectDenied')),
    ];
    mockWorkspaceRead = (): Promise<unknown> =>
      Promise.resolve({ file: { version: 1, rules }, status: 'unreadable' });
    const unreadable = openSession();
    unreadable.setMode('full-access');
    await expect(outcomes(unreadable)).resolves.toEqual([
      'prompt',
      'prompt',
      'deny',
      'prompt',
      'deny',
    ]);
  });

  it('never allows by a rule whose removal started while the check was loading it', async () => {
    const { markGlobalApprovalRulesChanged, trackPreferencesAuthoritySave } =
      await import('../rule-revisions');
    mockGlobalApprovalRules = [rule('allow', tool('NotebookEdit'))];
    const workspaceRead = Promise.withResolvers<void>();
    let workspaceReads = 0;
    mockWorkspaceRead = async (): Promise<unknown> => {
      workspaceReads += 1;
      if (workspaceReads === 1) await workspaceRead.promise;
      return { file: { version: 1, rules: [] }, status: 'ok' };
    };
    mockGlobalReads = 0;
    const outcome = outcomeOf(openSession(), 'NotebookEdit');
    await until(() => workspaceReads === 1 && mockGlobalReads === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const removal = Promise.withResolvers<void>();
    void trackPreferencesAuthoritySave(removal.promise, {
      narrowsFileWrites: true,
    });
    workspaceRead.resolve();
    const early = await Promise.race([
      outcome,
      new Promise<'pending'>((resolve) => {
        setTimeout(() => resolve('pending'), 2_000);
      }),
    ]);
    mockGlobalApprovalRules = [];
    markGlobalApprovalRulesChanged();
    removal.resolve();
    expect(early === 'pending' ? await outcome : early).not.toBe('allow');
  });
});

describe('a chat whose own rules may be unread', () => {
  const PUSH: ApprovalCheck = {
    kind: 'command',
    command: 'git push origin main',
    cwd: '/tmp',
  };
  const PUSH_DISPLAY = {
    title: 'Shell',
    details: PUSH,
    suggestedTarget: { kind: 'command' as const, pattern: 'git push*' },
  };
  const ALLOW = rule('allow', { kind: 'command', pattern: 'git *' });
  const DENY = rule('deny', { kind: 'command', pattern: 'git push *' });
  let gate: jest.SpyInstance;

  beforeEach(() => {
    gate = jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
  });
  afterEach(() => {
    gate.mockRestore();
    noteSessionRulesRead(CHAT, false);
  });

  const open = (
    context: Partial<ApprovalSessionContext> = {},
  ): ApprovalSessionHandle => {
    const session = guardUnreadSessionRules(CHAT, openSession(context));
    sessions.push(session);
    return session;
  };
  const save = (tier: 'project' | 'global', rules: ApprovalRule[]): void => {
    if (tier === 'global') mockGlobalApprovalRules = rules;
    else
      mockWorkspaceRead = (): Promise<unknown> =>
        Promise.resolve({ file: { version: 1, rules }, status: 'ok' });
  };
  const answer = (behavior: 'allow' | 'deny'): ApprovalBridgeResult => ({
    kind: 'decision',
    decision: { behavior, scope: 'once' },
    by: 'client',
  });
  const push = async (session: ApprovalSessionHandle): Promise<string> =>
    (await session.check(PUSH, PUSH_DISPLAY)).decision;

  it.each([
    ['project', 'ask'],
    ['global', 'ask'],
    ['project', 'full-access'],
  ] as const)(
    'denies by its own rule over a %s allow in %s mode, and asks each time while its rules are unread',
    async (tier, mode) => {
      save(tier, [ALLOW]);
      noteSessionRulesRead(CHAT, true);
      const denying = open({ mode, sessionRules: [DENY] });
      expect(await push(denying)).toBe('deny');
      expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
      denying.dispose();

      const session = open({ mode });
      expect(await session.evaluate?.(PUSH)).toBe('allow');
      noteSessionRulesRead(CHAT, false);
      expect(await session.evaluate?.(PUSH)).toBe('prompt');
      for (const behavior of ['deny', 'allow'] as const) {
        bridgeResolves(answer(behavior));
        expect(await push(session)).toBe(behavior);
      }
      expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(2);
      const event = mockRequestApprovalDecision.mock.lastCall?.[0].event;
      expect(event?.details).toEqual(PUSH);
      expect(event).not.toHaveProperty('suggestedTarget');
    },
  );

  it('asks for a check from outside its provider, and denies one a Stop caught reading the rules', async () => {
    save('project', [ALLOW]);
    const session = open();
    bridgeResolves(answer('deny'));
    await expect(
      requestChatApproval(
        CHAT.projectId,
        CHAT.worktreeId,
        CHAT.chatId,
        PUSH,
        PUSH_DISPLAY,
      ),
    ).resolves.toMatchObject({ decision: 'deny' });
    const stopped = push(session);
    session.invalidatePending?.();
    expect(await stopped).toBe('deny');
    expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(1);
    bridgeResolves(answer('allow'));
    expect(await push(session)).toBe('allow');
  });

  it('denies by a project rule saved while the question is up, and then without asking', async () => {
    const session = open();
    const clock = jest.spyOn(Date, 'now');
    mockRequestApprovalDecision.mockImplementationOnce(() => {
      save('project', [DENY]);
      clock.mockReturnValue(Date.now() + 60_000);
      return Promise.resolve(answer('allow'));
    });
    expect(await push(session)).toBe('deny');
    clock.mockRestore();
    expect(await push(open())).toBe('deny');
    expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(1);
  });
});

describe('several requests of one chat, one of them cancelled', () => {
  interface Card {
    readonly title: string;
    readonly closed: () => boolean;
    readonly allow: () => void;
  }
  const cards: Card[] = [];
  const shown = (): string[] =>
    cards.filter(({ closed }) => !closed()).map(({ title }) => title);
  const cancelled: string[] = [];
  const rejections: unknown[] = [];
  const ask = (
    session: ApprovalSessionHandle,
    title: string,
  ): { readonly stop: AbortController; readonly decided: Promise<string> } => {
    const stop = new AbortController();
    return {
      stop,
      decided: session
        .check(CHECK, { ...DISPLAY, title, signal: stop.signal })
        .then(
          ({ decision }) => decision,
          (error: unknown): string => {
            rejections.push({ title, error });
            return 'refused';
          },
        ),
    };
  };
  const settle = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 50));
  const open = (rulesRead: boolean): ApprovalSessionHandle => {
    noteSessionRulesRead(CHAT, rulesRead);
    const session = guardUnreadSessionRules(CHAT, openSession());
    sessions.push(session);
    return session;
  };
  let gate: jest.SpyInstance;

  beforeEach(() => {
    gate = jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    mockRequestApprovalDecision.mockImplementation(
      ({ sessionKey, event, getWindow, revalidate, onRegistered }) =>
        new Promise<ApprovalBridgeResult>((resolve, reject) => {
          const requestId = randomUUID();
          const abort = new AbortController();
          let closed = false;
          const close = (): void => {
            closed = true;
            markApprovalSettled(requestId);
          };
          abort.signal.addEventListener('abort', () => {
            close();
            reject(new Error('The request ended.'));
          });
          registerPendingApproval({
            requestId,
            sessionKey,
            presentation: event,
            getWindow,
            localWindowOnly: false,
            revalidate,
            redeliver: () => false,
            host: null,
            abort,
          });
          cards.push({
            title: event.title,
            closed: () => closed,
            allow: () => {
              close();
              resolve({
                kind: 'decision',
                by: 'client',
                decision: { behavior: 'allow', scope: 'once' },
              });
            },
          });
          onRegistered?.(requestId);
        }),
    );
  });
  afterEach(() => {
    gate.mockRestore();
    noteSessionRulesRead(CHAT, false);
    cards.length = 0;
    expect(rejections.splice(0)).toEqual(
      cancelled.splice(0).map((title): object => ({
        title,
        error: new Error(APPROVAL_REQUEST_RESOLVED),
      })),
    );
  });

  describe.each([
    ['whose rules are read', true],
    ['whose rules are not read yet', false],
  ])('in a chat %s', (_name, rulesRead) => {
    it('closes only the card of the cancelled request, and the next one can be allowed', async () => {
      const session = open(rulesRead);
      const first = ask(session, 'first');
      await until(() => cards.length === 1);
      const second = ask(session, 'second');
      cancelled.push('first');
      first.stop.abort();
      await until(() => cards.length === 2);
      expect(await first.decided).not.toBe('allow');
      expect(shown()).toEqual(['second']);
      cards[1]?.allow();
      expect(await second.decided).toBe('allow');
    });

    it('opens no card for a request cancelled while it waits, and the open one can be allowed', async () => {
      const session = open(rulesRead);
      const first = ask(session, 'first');
      await until(() => cards.length === 1);
      const second = ask(session, 'second');
      const third = ask(session, 'third');
      await settle();
      cancelled.push('second');
      second.stop.abort();
      expect(await second.decided).not.toBe('allow');
      expect(shown()).toEqual(['first']);
      cards[0]?.allow();
      expect(await first.decided).toBe('allow');
      await until(() => cards.length === 2);
      expect(shown()).toEqual(['third']);
      cards[1]?.allow();
      expect(await third.decided).toBe('allow');
    });

    it('opens no card for a request cancelled while its rules are read, and does not allow it', async () => {
      const read = Promise.withResolvers<void>();
      let reads = 0;
      mockWorkspaceRead = async (): Promise<unknown> => {
        reads += 1;
        await read.promise;
        return {
          file: { version: 1, rules: [rule('allow', CHECK)] },
          status: 'ok',
        };
      };
      const only = ask(open(rulesRead), 'only');
      await until(() => reads > 0);
      cancelled.push('only');
      only.stop.abort();
      read.resolve();
      expect(await only.decided).not.toBe('allow');
      await settle();
      expect(cards).toEqual([]);
    });

    it('closes the open card on Stop and opens none of the waiting ones', async () => {
      const session = open(rulesRead);
      const first = ask(session, 'first');
      await until(() => cards.length === 1);
      const others = [ask(session, 'second'), ask(session, 'third')];
      await settle();
      session.invalidatePending?.();
      for (const { decided } of [first, ...others])
        expect(await decided).not.toBe('allow');
      expect(shown()).toEqual([]);
      expect(cards).toHaveLength(1);
    });
  });
});

describe('Auto asks before an agent changes the files that hold its own rules', () => {
  const FILES = [
    ['the approvals file', (): string => mockApprovalsFilePath],
    ['the workspace CLAUDE.md', claudeMd],
  ] as const;

  it('under another spelling or a link to the folder, whatever name the caller claims, but not in a subfolder', async () => {
    link(claudeMd(), file(notes('first.md')));
    const alias = link(join(root, 'alias'), workspace);
    const session = autoSession();
    const caseless = await isPathCaseInsensitiveAt(workspace);
    await expectAll(
      caseless ? 'asks' : 'allows',
      session,
      join(workspace, 'claude.md'),
    );
    await expectAll('asks', session, join(alias, 'CLAUDE.md'));
    await expectAll(
      'allows',
      session,
      join(alias, 'notes', 'plain.md'),
      file(notes('CLAUDE.md')),
      {
        kind: 'file-write',
        path: notes('plain.md'),
        resolvedNamePath: claudeMd(),
      },
    );
    link(claudeMd(), file(notes('second.md')));
    await expectAll('asks', session, {
      kind: 'file-write',
      path: claudeMd(),
      resolvedNamePath: notes('plain.md'),
    });
  });

  it.each(FILES)(
    'at the old and new place when %s is a link pointed elsewhere mid-session',
    async (_name, path) => {
      const [first, second] = ['first.md', 'second.md'].map((name) =>
        file(notes(name)),
      );
      link(path(), first);
      const command = `sed -i s/a/b/ ${path()}`;
      const everyWay: (ApprovalCheck | string)[] = [
        path(),
        first,
        { kind: 'command', command },
        { kind: 'file-write', path: path(), isGrant: true },
      ];
      const session = autoSession(
        rule('allow', { kind: 'command', pattern: command }),
      );
      await expectAll('allows', session, notes('a.md'), second);
      await expectAll('asks', session, ...everyWay);
      link(path(), second);
      await expectAll('asks', session, ...everyWay, second);
      link(path(), path());
      await expectAll('asks', session, path());
      await expectAll('allows', session, notes('a.md'));
    },
  );

  it.each(FILES)(
    'even where a remembered allow covers the place, once %s becomes a link to it',
    async (_name, path) => {
      const outside = file(join(root, 'elsewhere', 'remembered.md'));
      file(path());
      const session = autoSession(allowWrites(outside));
      await expectAll('allows', session, outside);
      link(path(), outside);
      await expectAll('asks', session, path(), outside);
    },
  );

  it('even under a remembered allow for the whole data folder', async () => {
    const session = autoSession(allowWrites(join(root, '**')));
    await expectAll('allows', session, join(root, 'elsewhere', 'free.md'));
    await expectAll(
      'asks',
      session,
      join(root, 'backups', 'preferences', 'some-backup.json'),
      mockApprovalsFilePath,
    );
  });

  it('when the data folder has a literal * in its name', async () => {
    process.env.CANOPY_DATA_DIR = join(root, 'data*star');
    const starred = join(root, 'data*star', 'workspaces', PROJECT);
    const [first, second] = ['first.md', 'second.md'].map((name) =>
      file(join(starred, 'notes', name)),
    );
    const name = link(join(starred, 'CLAUDE.md'), first);
    const session = openSession({ mode: 'auto', workspaceRoot: starred });
    await expectAll('asks', session, name);
    link(name, second);
    await expectAll('asks', session, second);
  });

  const chain = (length: number): string[] => {
    const links = [
      claudeMd(),
      ...Array.from({ length: length - 1 }, (_, i) => notes(`link-${i}.md`)),
    ];
    links.forEach((from, i) => link(from, links[i + 1] ?? notes('end.md')));
    return links;
  };
  it.each<[string, () => string[], string[]?]>([
    [
      'a file that is not there yet',
      (): string[] => [...chain(1), notes('end.md')],
    ],
    ['another link to one', (): string[] => [...chain(2), notes('end.md')]],
    ['one eight links away', (): string[] => [...chain(8), notes('end.md')]],
    [
      'one through a relative link out of a linked folder',
      (): string[] => {
        const real = join(workspace, 'notes', 'deep', 'real');
        link(join(real, 'hop.md'), join('..', 'end.md'));
        link(claudeMd(), join(link(notes('linked'), real), 'hop.md'));
        return [join(real, '..', 'end.md')];
      },
    ],
    [
      'one through .. in a linked folder',
      (): string[] => {
        const real = join(workspace, 'notes', 'deep', 'real');
        mkdirSync(real, { recursive: true });
        link(claudeMd(), `${link(notes('linked'), real)}/../end.md`);
        return [join(real, '..', 'end.md')];
      },
    ],
    [
      'folders that link to each other',
      (): string[] => {
        const [a, b] = [join(root, 'loop-a'), join(root, 'loop-b')];
        link(a, join(b, 'x'));
        link(b, join(a, 'y'));
        return [link(claudeMd(), join(a, 'end.md'))];
      },
    ],
  ])('when CLAUDE.md links to %s', async (_where, arrange) => {
    const targets = arrange();
    await expectAll('asks', autoSession(), ...targets);
  });

  it('by name only, past eight links', async () => {
    chain(9);
    const session = autoSession();
    await expectAll('asks', session, claudeMd());
    await expectAll('allows', session, notes('end.md'));
  });

  it('when the approvals file’s folder is a link pointed elsewhere, then nowhere', async () => {
    const policy = join(root, 'policy');
    const at = (name: string): string => join(root, name, 'approvals.json');
    const target = file(notes('linked-approvals.json'));
    link(at('before'), target);
    file(at('after'));
    link(policy, join(root, 'before'));
    mockApprovalsFilePath = at('policy');
    const session = autoSession(
      ...['policy', 'before', 'after', 'missing'].map((name) =>
        allowWrites(at(name)),
      ),
    );
    await expectAll('allows', session, at('after'), at('missing'));
    link(policy, join(root, 'after'));
    await expectAll('asks', session, at('after'), at('before'), target);
    link(policy, join(root, 'missing'));
    await expectAll('asks', session, at('policy'), at('missing'));
  });

  it('when the workspace folder is a link pointed elsewhere', async () => {
    process.env.CANOPY_DATA_DIR = join(root, 'data');
    const [before, after] = ['before', 'after'].map((name) =>
      file(join(root, name, 'CLAUDE.md')),
    );
    const linked = link(
      join(root, 'data', 'workspaces', PROJECT),
      dirname(before),
    );
    const session = openSession({
      mode: 'auto',
      workspaceRoot: linked,
      sessionRules: [allowWrites(before), allowWrites(after)],
    });
    await expectAll('allows', session, after);
    link(linked, dirname(after));
    await expectAll('asks', session, after, before);
  });

  it('when the workspace folder is renamed, or replaced by a fresh copy', async () => {
    const target = file(join(root, 'elsewhere', 'target.md'));
    link(claudeMd(), target);
    const session = autoSession(allowWrites(join(root, 'elsewhere', '**')));
    await expectAll('allows', session, join(root, 'elsewhere', 'free.md'));
    renameSync(workspace, `${workspace}-renamed`);
    await expectAll('asks', session, target);
    file(claudeMd());
    await expectAll('asks', session, target);
  });

  it('also before a remembered write creates a missing folder CLAUDE.md now links into', async () => {
    const end = join(root, 'missing-folder', 'end.md');
    const session = autoSession(allowWrites(end));
    await expectAll('allows', session, end);
    link(claudeMd(), end);
    await expectAll('asks', session, end);
  });

  it('and before it reads the approvals file, where that file pointed, or a folder holding it', async () => {
    const [first, second] = ['first.md', 'second.md'].map((name) =>
      file(notes(name)),
    );
    link(mockApprovalsFilePath, first);
    const session = autoSession();
    await expectAll('allows', session, read('Read', second));
    rmSync(mockApprovalsFilePath);
    file(mockApprovalsFilePath);
    await expectAll(
      'asks',
      session,
      read('Read', first),
      read('Grep', workspace),
    );
  });

  it('but lets it read CLAUDE.md and AGENTS.md, and search the folder a linked one is in', async () => {
    const target = file(join(root, 'repo', 'CLAUDE.md'));
    link(claudeMd(), target);
    const agentsMd = file(join(workspace, 'AGENTS.md'));
    await expectAll(
      'allows',
      openSession({ mode: 'auto', workspaceRoot: root }),
      read('Read', claudeMd()),
      read('Read', agentsMd),
      read('Glob', dirname(target)),
      read('Grep', dirname(target)),
    );
  });

  it('after a save replaces a linked CLAUDE.md or AGENTS.md with a file', async () => {
    const agentsMd = join(workspace, 'AGENTS.md');
    link(claudeMd(), file(join(root, 'elsewhere', 'claude.md')));
    link(agentsMd, file(join(root, 'elsewhere', 'agents.md')));
    const session = autoSession();
    await expectAll('asks', session, claudeMd(), agentsMd);
    await createWorkspaceClaudeMd(PROJECT, 'saved');
    renameSync(file(`${agentsMd}.tmp`), agentsMd);
    expect(lstatSync(claudeMd()).isSymbolicLink()).toBe(false);
    await expectAll('asks', session, claudeMd(), agentsMd);
  });
});

describe('a tool call is judged by the file the tool will really open', () => {
  const HOME_FILE = '~/canopy-approval-file-target.md';
  const atHome = join(homedir(), HOME_FILE.slice(2));
  let outside = '';
  let held = '';

  beforeEach(() => {
    outside = file(join(root, 'outside.md'));
    held = file(notes('held.md'));
    link(notes('link'), outside);
    link(notes('padded '), outside);
    link(`${held} `, outside);
    link(notes('dangling'), join(root, 'gone', 'x'));
    link(notes('same'), held);
    link(notes('same '), held);
  });

  const copilot = (
    approval: ApprovalSessionHandle,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<Outcome | 'other'> =>
    outcomeOf(() =>
      authorizeCopilotNativeTool(
        {
          sessionId: 's',
          timestamp: new Date(0),
          workingDirectory: workspace,
          toolName,
          toolArgs,
        },
        {
          cwd: workspace,
          approval,
          planMode: false,
          signal: new AbortController().signal,
          toolUseId: 'call-1',
        },
      ),
    );

  it('Auto asks where that differs from the name or is unclear', async () => {
    file(claudeMd());
    const session = autoSession();
    await expectAll(
      'asks',
      session,
      '~',
      HOME_FILE,
      ` ${HOME_FILE}`,
      ` ${outside}`,
      notes('link '),
      notes('padded '),
      `${notes('link')}\u00a0`,
      notes('free.md '),
      notes('dangling '),
      `${claudeMd()} `,
    );
    await expectAll(
      'allows',
      session,
      'notes/plain.md',
      'notes/two words.md',
      '~plain.md',
      'notes/same ',
    );
  });

  it.each(['ask', 'auto', 'full-access'] as const)(
    'a deny rule for the file holds in %s mode, however it is named',
    async (mode) => {
      const session = openSession({
        mode,
        sessionRules: [held, atHome].map((path) =>
          rule('deny', { kind: 'file-write', path }),
        ),
      });
      await expectAll(
        'denies',
        session,
        held,
        `${held} `,
        `\n${held}`,
        HOME_FILE,
      );
      await expectAll(
        mode === 'full-access' ? 'allows' : 'asks',
        session,
        notes('free.md '),
      );
    },
  );

  it('a write can be remembered by its full path, and an unclear name still asks', async () => {
    const { check, suggestedTarget } = approvalCheckForClaudeTool('Write', {
      file_path: HOME_FILE,
    });
    expect(check).toEqual({ kind: 'file-write', path: HOME_FILE });
    const session = autoSession(rule('allow', suggestedTarget));
    await expectAll('allows', session, atHome);
    await expectAll('asks', session, HOME_FILE);
  });

  it.each(['ask', 'auto'] as const)(
    'in %s mode a protected file is read only with a yes, under a saved allow for the tool too',
    async (mode) => {
      const session = openSession({
        mode,
        sessionRules: ['Read', 'Grep', 'Glob'].map((toolName) =>
          rule('allow', { kind: 'tool', toolName }),
        ),
      });
      const secret = file(mockApprovalsFilePath);
      const name = relative(workspace, secret);
      for (const [tool, copilotTool] of [
        ['Read', 'view'],
        ['Grep', 'grep'],
        ['Glob', 'glob'],
      ] as const)
        for (const [path, expected] of [
          [secret, 'asks'],
          [name, 'asks'],
          [`${workspace}/notes/../${name}`, 'asks'],
          ['notes', 'allows'],
        ] as const) {
          const { check, details } = approvalCheckForClaudeTool(
            tool,
            tool === 'Read' ? { file_path: path } : { path, pattern: '*' },
            workspace,
          );
          expect([
            tool,
            path,
            await outcomeOf(() =>
              session.check(check, { title: tool, details }),
            ),
            await copilot(
              session,
              copilotTool,
              tool === 'Read' ? { path } : { pattern: '*', paths: [path] },
            ),
          ]).toEqual([tool, path, expected, expected]);
        }
    },
  );

  it('Copilot’s own tools are judged by the path they were given', async () => {
    const session = autoSession();
    const calls = (path: string): [string, Record<string, unknown>][] => [
      ['view', { path }],
      ['create', { path, file_text: 'x' }],
      ['edit', { path, old_str: 'a', new_str: 'b' }],
      ['grep', { pattern: 'x', paths: [path] }],
      ['glob', { pattern: '*', paths: path }],
    ];
    for (const path of [
      `${notes('link')} `,
      ` ${outside}`,
      HOME_FILE,
      ` ${HOME_FILE}`,
    ])
      for (const [tool, args] of [
        ...calls(path),
        ['create', { path, file_text: 'x', paths: 'notes' }] as const,
      ])
        expect([tool, path, await copilot(session, tool, args)]).toEqual([
          tool,
          path,
          'asks',
        ]);
    for (const [tool, args] of calls(held))
      expect([tool, await copilot(session, tool, args)]).toEqual([
        tool,
        'allows',
      ]);
  });
});

describe('a command that Codex wraps in its own shell', () => {
  const wrapped = (command: string, shell = '/usr/bin/zsh -lc'): string =>
    `${shell} '${command}'`;
  const command = (behavior: 'allow' | 'deny', pattern: string): ApprovalRule =>
    rule(behavior, { kind: 'command', pattern });
  const reply = (decision: 'accept' | 'decline'): object => ({
    id: 7,
    result: { decision },
  });
  const answer = (behavior: 'allow' | 'deny'): void =>
    bridgeResolves({
      kind: 'decision',
      decision: { behavior, scope: 'once' },
      by: 'client',
    });
  const field = (value: unknown, name: string): unknown =>
    typeof value === 'object' && value ? Reflect.get(value, name) : undefined;
  const declines = (answered: unknown): boolean =>
    field(field(answered, 'result'), 'decision') === 'decline';
  const botModeInputs: unknown[] = [];

  function codex(mode: ApprovalMode): (sent: string) => Promise<unknown> {
    const approvals = openSession({ mode });
    const replies: unknown[] = [];
    const client: unknown = Object.create(CodexAppServerClient.prototype, {
      approvalSession: {
        value: {
          check: (
            ...args: Parameters<ApprovalSessionHandle['check']>
          ): ReturnType<ApprovalSessionHandle['check']> =>
            approvals.check(...args),
          botModeToolRefusal: (_tool: string, input: unknown): null => {
            botModeInputs.push(input);
            return null;
          },
        },
      },
      connection: {
        value: {
          completePendingServerRequest: (): boolean => true,
          send: (message: unknown): void => {
            replies.push(message);
          },
        },
      },
    });
    if (!(client instanceof CodexAppServerClient))
      throw new Error('Expected a Codex client.');
    return async (sent) => {
      await client.handleApprovalRequest(
        7,
        'item/commandExecution/requestApproval',
        {
          params: { kind: 'command', itemId: 'i1', command: sent, cwd: '/tmp' },
        },
      );
      return replies.pop();
    };
  }

  it.each(['ask', 'auto'] as const)(
    'is asked about as the command inside, and runs only with an Allow, in %s mode',
    async (mode) => {
      const run = codex(mode);
      for (const [sent, inside] of [
        [wrapped('npm test'), 'npm test'],
        ['/usr/bin/zsh -lc pwd', 'pwd'],
      ]) {
        botModeInputs.length = 0;
        mockRequestApprovalDecision.mockClear();
        answer('allow');
        expect(await run(sent)).toEqual(reply('accept'));
        answer('deny');
        expect(await run(sent)).toEqual(reply('decline'));
        expect(
          mockRequestApprovalDecision.mock.calls.map(([{ event }]) => event),
        ).toMatchObject(
          Array.from({ length: 2 }, () => ({
            details: { kind: 'command', command: inside },
            suggestedTarget: { kind: 'command', pattern: `${inside} *` },
          })),
        );
        expect(
          new Set(botModeInputs.map((input) => JSON.stringify(input))),
        ).toEqual(new Set([JSON.stringify({ command: inside, cwd: '/tmp' })]));
      }
      for (const plain of PLAIN_IN_CODEX_SHELL) {
        answer('allow');
        expect(await run(inCodexShell(plain))).toEqual(reply('accept'));
        expect(
          mockRequestApprovalDecision.mock.lastCall?.[0].event.details,
        ).toMatchObject({ command: plain });
      }
    },
  );

  it.each(['ask', 'auto'] as const)(
    'is declined without asking, whatever is allowed, when it could run more than it shows, in %s mode',
    async (mode) => {
      const ran: string[] = [];
      for (const [hidden, pattern] of HIDDEN_IN_CODEX_SHELL) {
        mockGlobalApprovalRules = [command('allow', pattern)];
        if (!declines(await codex(mode)(inCodexShell(hidden))))
          ran.push(hidden);
      }
      mockGlobalApprovalRules = [command('allow', '*')];
      const run = codex(mode);
      expect(await run(wrapped('npm test'))).toEqual(reply('accept'));
      for (const sent of [
        `/usr/bin/zsh -lc "/usr/bin/zsh -lc 'npm test'"`,
        wrapped('sh -c "npm test"'),
        `${wrapped('npm test')} 'extra'`,
        wrapped('npm test', '/tmp/zsh -lc'),
        wrapped('npm test', 'zsh -lc'),
        "/usr/bin/zsh -lc 'npm test",
        '/usr/bin/zsh -lc "npm $A"',
        '/usr/bin/zsh -lc ls extra',
        '/usr/bin/zsh -lc ',
        wrapped('eval ls'),
        wrapped('echo $(id)'),
        wrapped('rm -rf ~'),
        String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'npm test'`,
      ]) {
        const response = await run(sent);
        if (!declines(response)) ran.push(sent);
        expect(response).toEqual(reply('decline'));
      }
      expect(ran).toEqual([]);
      expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    },
  );

  it('follows the rules saved for the command inside, and an allow for the shell allows nothing', async () => {
    mockGlobalApprovalRules = [
      command('allow', 'npm test *'),
      command('deny', 'npm run *'),
      command('allow', '/bin/zsh *'),
    ];
    const run = codex('ask');
    expect(await run(wrapped('npm test -- a'))).toEqual(reply('accept'));
    expect(await run(wrapped('npm run build'))).toEqual(reply('decline'));
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    answer('deny');
    expect(await run("/bin/zsh -lc 'curl example.com'")).toEqual(
      reply('decline'),
    );
    expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(1);
  });

  it.each(['/bin/zsh *', "/bin/zsh -lc 'curl example.com'", 'curl *'])(
    'is declined by a deny rule for %s, in Full Access too, which otherwise runs any shell',
    async (pattern) => {
      mockGlobalApprovalRules = [command('deny', pattern)];
      for (const mode of ['ask', 'full-access'] as const)
        expect(await codex(mode)("/bin/zsh -lc 'curl example.com'")).toEqual(
          reply('decline'),
        );
      const run = codex('full-access');
      for (const sent of [
        '/usr/bin/zsh -lc ls',
        wrapped('sh -c "npm test"'),
        wrapped('npm test', '/tmp/zsh -lc'),
      ])
        expect(await run(sent)).toEqual(reply('accept'));
      expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    },
  );
});

describe('the app’s own saved state', () => {
  const ARCHIVED = `workspaces/${PROJECT}/archived-containers`;
  const PROTECTED = [
    'storage-records/operation_ledger',
    'storage-records/operation_ledger/owner-flip.json',
    'storage-records/operation_ledger/owner-flip.json.1f2e.tmp',
    'storage-records/pipeline_definitions/owner-flip.json',
    'storage-records/preferences/owner-flip.json',
    'preference-outbox.json',
    'backups/stray.json',
    'backups/work-entries/b1/workspaces/ws-1/work-entries.json',
    'operations',
    'operations/operation-ledger.sqlite',
    'operations/operation-ledger.sqlite-wal',
    'operations/operation-ledger.sqlite-shm',
    'operations/operation-ledger.sqlite-journal',
    'operations/.restore-1f2e.sqlite',
    'chat-approval-records/project/wt-1.json',
    'chat-approval-records/project/nested/deep/x.json',
    'chat-storage-v2/plan-explore-chats-p1/live-index.json',
    'chat-storage-v2/plan-explore-chats-p1/transcripts/delegations/d1.jsonl',
    'chat-storage-manifests/plan-explore-chats-p1.json',
    'plan-explore-chats/p1.json',
    'chat-journals/p1.jsonl',
    'app-workspaces/app-advisor/chat-storage-v2/wt-1/live-index.json',
    'app-workspaces/app-advisor/chats/wt-1.json',
    'app-workspaces/app-advisor/archived-containers/c1/chat-storage-v2/c1/live-index.json',
    'workspaces/ws-2/chat-storage-v2/wt-9/live-index.json',
    'workspaces/ws-2/chats',
    'workspaces/ws-2/chats/wt-1.json',
    ...[
      'CLAUDE.md',
      'AGENTS.md',
      'chat-storage-v2/wt-1',
      'chat-storage-v2/wt-1/live-index.json',
      'chat-storage-v2/wt-1/delta-journal-v2.log',
      'chat-storage-v2/wt-1/transcripts/delegations/d1.jsonl',
      'chat-storage-manifests/wt-1.json',
      'chats',
      'chats/wt-1.json',
      'chats/wt-1.json.bak',
      'chat-archives/wt-1.json',
      'chat-journals/wt-1.jsonl',
      'chat-history/h1/chat-storage-v2/h1/live-index.json',
      'chat-history/h1/chat-storage-manifests/h1.json',
      'chat-history/h1/conversation.json',
      'chat-history/h1/conversation.json.bak',
      'split-recovery/transcripts-a1/chat-storage-v2/source/live-index.json',
      'split-recovery/transcripts-a1/chats/source.json',
    ].map((path) => `workspaces/${PROJECT}/${path}`),
    ...[
      'c1/chat-storage-v2/c1/live-index.json',
      'c1/chat-storage-manifests/c1.json',
      'c1/chats.json',
      'c1/chats.json.bak',
      'c1/chat-archives.json',
      'c1/chat-archives.json.bak',
      'c1/chat-journal.jsonl',
      'c2',
      'c2/chats.json',
    ].map((path) => `${ARCHIVED}/${path}`),
    'ledger-link/operation-ledger.sqlite',
    'record-link',
    'elsewhere/chats',
    'elsewhere/chats/wt-1.json',
    'elsewhere/c2',
    'elsewhere/c2/chats.json',
  ];
  const FREE = [
    'notes/plain.txt',
    `workspaces/${PROJECT}/attachments/wt-1/notes.txt`,
    `workspaces/${PROJECT}/chat-storage-v2-backup/wt-1/live-index.json`,
    'chat-approval-records-archive/project/wt-1.json',
    `workspaces/${PROJECT}/worktrees/wt-1/CLAUDE.md`,
    'repos/multi-one/CLAUDE.md',
  ];

  it('is written only with a yes or in Full Access, even through links and under a grant for the whole data folder', async () => {
    const at = (path: string): string => join(root, ...path.split('/'));
    for (const folder of [
      'storage-records/operation_ledger',
      'operations',
      'app-workspaces/app-advisor',
      'elsewhere/chats',
      'elsewhere/c2',
      `workspaces/${PROJECT}/worktrees/wt-1`,
    ])
      mkdirSync(at(folder), { recursive: true });
    link(at('workspaces/ws-2/chats'), at('elsewhere/chats'));
    link(at(`${ARCHIVED}/c2`), at('elsewhere/c2'));
    link(at('ledger-link'), at('operations'));
    link(at('record-link'), at('storage-records/operation_ledger'));
    const inDataFolder = { workspaceRoot: root };
    const auto = openSession({ ...inDataFolder, mode: 'auto' });
    const granted = openSession({
      ...inDataFolder,
      sessionRules: [allowWrites('**')],
    });
    for (const session of [auto, granted]) {
      await expectAll('asks', session, ...PROTECTED.map(at));
      await expectAll('allows', session, ...FREE.map(at));
    }
    const grant = (path: string): ApprovalCheck => ({
      kind: 'file-write',
      path,
      isGrant: true,
    });
    await expectAll('asks', auto, grant(workspace));
    const worktree = join(workspace, 'worktrees', 'wt-1');
    await expectAll(
      'allows',
      auto,
      grant(worktree),
      grant(join(worktree, '**')),
    );
    await expectAll(
      'allows',
      openSession({ ...inDataFolder, mode: 'full-access' }),
      ...[...PROTECTED, ...FREE].map(at),
    );
  });
});
