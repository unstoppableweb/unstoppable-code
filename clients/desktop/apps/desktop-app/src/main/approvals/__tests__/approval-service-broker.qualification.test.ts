import { randomUUID } from 'node:crypto';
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
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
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
import { authorizeCopilotNativeTool } from '../../copilot/tool-approval';
import { createWorkspaceClaudeMd } from '../../lib/workspace-claude-md';
import {
  AMBIENT_TURN_APPROVAL_DENIAL,
  recordOrchestratorTurn,
} from '../../app-advisor/ambient-turn-policy';
import {
  createApprovalSession,
  type ApprovalSessionHandle,
  type ApprovalSessionContext,
} from '../approval-service';
import {
  protectedApprovalFileWritePaths,
  protectedApprovalWriteOnlyPaths,
} from '../approval-rule-sources';
import {
  markApprovalSettled,
  registerPendingApproval,
} from '../pending-approvals';
import {
  requestApprovalDecision,
  type ApprovalBridgeResult,
} from '../prompt-bridge';
import type * as PromptBridge from '../prompt-bridge';
import { requestChatApproval } from '../approval-session-registry';
import { asksForDaemonTurn, runForDaemonTurn } from '../daemon-turn-requests';
import {
  guardUnreadSessionRules,
  noteSessionRulesRead,
} from '../unread-session-rules';
import * as daemonChatSession from '../../canopy-runtime/daemon-chat-session';
import * as constructionGate from '../../services/chat-state-construction-gate';
import * as receiptRoute from '../../canopy-runtime/daemon-chat-approval-receipt-route';

jest.mock('../prompt-bridge', (): unknown => {
  const actual: typeof PromptBridge = jest.requireActual('../prompt-bridge');
  return {
    ApprovalRequestEndedError: actual.ApprovalRequestEndedError,
    requestApprovalDecision: jest.fn(),
  };
});

let mockApprovalsFilePath =
  '/tmp/canopy-approval-broker-qualification/.approvals.json';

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

import {
  recordAccountMcpServerAccount,
  forgetAccountMcpServerAccounts,
} from '../../mcp/account-mcp-server-accounts';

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

let session: ApprovalSessionHandle | null = null;

function openSession(
  receiptContext: Pick<
    ApprovalSessionContext,
    'trackChatTurn' | 'getTurnUserMessageId' | 'isContinuation'
  > = {},
): ApprovalSessionHandle {
  session = createApprovalSession({
    sessionKey: 'session-1',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
    chatTurn: true,
    provider: 'claude',
    workspaceRoot: '/tmp/canopy-approval-broker-qualification',
    mode: 'ask',
    sessionRules: [],
    getWindow: () => null,
    trackChatTurn: false,
    ...receiptContext,
  });
  return session;
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!condition()) throw new Error('condition never held');
}

function bridgeResolves(result: ApprovalBridgeResult): void {
  mockRequestApprovalDecision.mockImplementationOnce(() =>
    Promise.resolve(result),
  );
}

describe('approval session over the core broker', () => {
  afterEach(() => {
    session?.dispose();
    session = null;
    mockRequestApprovalDecision.mockReset();
    mockPreferencesSave = Promise.resolve();
  });

  it('records distinct safety denials when a continuation reuses the same tool id', async () => {
    let continuation = false;
    mockReceiptTab = { messages: [] };
    const inMain = jest
      .spyOn(receiptRoute, 'commitChatApprovalReceipt')
      .mockImplementation((_chat, _receipt, inProcess) => inProcess());
    const handle = openSession({
      trackChatTurn: true,
      getTurnUserMessageId: (): string => 'user-message',
      isContinuation: (): boolean => continuation,
    });
    for (const branch of ['main', 'master', 'master']) {
      const command = 'git push --force origin ' + branch;
      const check = { kind: 'command' as const, command, cwd: '/tmp' };
      const result = await handle.check(check, {
        title: 'Shell',
        details: check,
        toolUseId: 'same-id',
      });
      expect(result.message).toMatch(/force-push/);
      continuation = true;
    }
    expect(mockReceiptTab.messages).toHaveLength(2);
    expect(
      mockReceiptTab.messages.map((message) => message.blocks[0]),
    ).toMatchObject(
      ['main', 'master'].map((branch) => ({
        type: 'approval_safety_denied_info',
        toolUseId: 'same-id',
        command: 'git push --force origin ' + branch,
      })),
    );
    inMain.mockRestore();
  });

  it("denies at once, never asking the owner, while the chat's turn answers someone else's Slack message (CAN-9801)", async () => {
    const chat = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
    };
    const handle = openSession({
      getTurnUserMessageId: (): string => 'ambient-turn-message',
    });
    await expect(handle.check(CHECK, DISPLAY)).resolves.toEqual({
      decision: 'deny',
      message: AMBIENT_TURN_APPROVAL_DENIAL,
    });
    handle.dispose();
    recordOrchestratorTurn(chat, 'ambient-turn-message');
    const recorded = openSession();
    await expect(recorded.check(CHECK, DISPLAY)).resolves.toEqual({
      decision: 'deny',
      message: AMBIENT_TURN_APPROVAL_DENIAL,
    });
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    recordOrchestratorTurn(chat, 'owner-turn-message');
    bridgeResolves({ kind: 'policy_denied' });
    await expect(recorded.check(CHECK, DISPLAY)).resolves.toEqual({
      decision: 'deny',
      message: POLICY_DENIED_FALLBACK_MESSAGE,
    });
    expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(1);
  });

  it('CAN-9905: a request still knows which core-daemon turn asks when it is sent', async () => {
    const chat = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
    };
    const known: boolean[] = [];
    mockRequestApprovalDecision.mockImplementation(({ event }) => {
      known.push(asksForDaemonTurn(event));
      return Promise.resolve({ kind: 'policy_denied' });
    });
    const handle = openSession();
    await Promise.all([
      runForDaemonTurn(chat, () => handle.check(CHECK, DISPLAY)),
      runForDaemonTurn(chat, () => handle.check(CHECK, DISPLAY)),
    ]);
    await handle.check(CHECK, DISPLAY);
    expect(known).toEqual([true, true, false]);
  });

  it.each(['dispose', 'invalidatePending'] as const)(
    'CAN-9905: %s ends a request that registers only afterwards',
    async (ending) => {
      const handle = openSession();
      const abort = new AbortController();
      const requestId = randomUUID();
      mockRequestApprovalDecision.mockImplementationOnce(
        ({ sessionKey, event, getWindow, revalidate, onRegistered }) => {
          handle[ending]?.();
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
        await expect(handle.check(CHECK, DISPLAY)).resolves.toMatchObject({
          decision: 'deny',
        });
        expect(abort.signal.aborted).toBe(true);
      } finally {
        markApprovalSettled(requestId);
      }
    },
  );

  it('a broker policy denial denies the check without a user-denied message', async () => {
    const handle = openSession();
    bridgeResolves({ kind: 'policy_denied' });
    await expect(handle.check(CHECK, DISPLAY)).resolves.toEqual({
      decision: 'deny',
      message: POLICY_DENIED_FALLBACK_MESSAGE,
    });

    bridgeResolves({ kind: 'revalidation_failed' });
    await expect(handle.check(CHECK, DISPLAY)).resolves.toEqual({
      decision: 'deny',
      message: FAIL_CLOSED_MESSAGE,
    });
  });

  it('a pause core-daemon cannot record denies the check without asking', async () => {
    const pauses: unknown[] = [];
    const daemon = jest
      .spyOn(daemonChatSession, 'openDaemonChatSession')
      .mockResolvedValue({
        instruction: (_operation: string, params: object): Promise<unknown> => {
          pauses.push(Reflect.get(params, 'type'));
          return pauses.length === 1
            ? Promise.reject(new Error('not recorded'))
            : Promise.resolve({ committed: true });
        },
      } as never);
    const handle = openSession({ trackChatTurn: true });
    await expect(handle.check(CHECK, DISPLAY)).resolves.toEqual({
      decision: 'deny',
      message: FAIL_CLOSED_MESSAGE,
    });
    expect(pauses).toEqual(['PauseOpened', 'PauseClosed']);
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    daemon.mockRestore();
  }, 60_000);

  it('a remembered allow resumes the tool only after its rule is saved', async () => {
    const handle = openSession();
    let finishSave: () => void = () => undefined;
    mockPreferencesSave = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    bridgeResolves({
      kind: 'decision',
      by: 'client',
      decision: {
        behavior: 'allow',
        scope: 'global',
        target: { kind: 'tool', toolName: 'NotebookEdit' },
      },
    });

    let outcome: unknown;
    const checked = handle.check(CHECK, DISPLAY).then((result) => {
      outcome = result;
      return result;
    });
    await until(() => mockRequestApprovalDecision.mock.calls.length === 1);
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(outcome).toBeUndefined();

    finishSave();
    await expect(checked).resolves.toMatchObject({ decision: 'allow' });
  });

  it('a cancelled or failed request resolves the check as denied', async () => {
    const { ApprovalRequestEndedError } =
      jest.requireActual<typeof PromptBridge>('../prompt-bridge');
    const handle = openSession();
    for (const reason of ['turn_cancelled', 'approval_no_client']) {
      mockRequestApprovalDecision.mockImplementationOnce(() =>
        Promise.reject(new ApprovalRequestEndedError(reason)),
      );
      await expect(handle.check(CHECK, DISPLAY)).resolves.toEqual({
        decision: 'deny',
        message: FAIL_CLOSED_MESSAGE,
      });
    }
  });

  it("the session's revalidation re-runs policy and fails after dispose", async () => {
    const handle = openSession();
    let revalidate: (() => Promise<ApprovalRevalidation>) | undefined;
    let release: (result: ApprovalBridgeResult) => void = () => undefined;
    mockRequestApprovalDecision.mockImplementationOnce((options) => {
      revalidate = options.revalidate;
      return new Promise<ApprovalBridgeResult>((resolve) => {
        release = resolve;
      });
    });

    const checked = handle.check(CHECK, DISPLAY);
    await until(() => revalidate !== undefined);
    if (!revalidate) throw new Error('the bridge was never called');

    await expect(revalidate()).resolves.toBe('prompt');
    handle.dispose();
    session = null;
    await expect(revalidate()).resolves.toBe('failed');

    release({ kind: 'revalidation_failed' });
    await expect(checked).resolves.toMatchObject({ decision: 'deny' });
  });

  it('names the account an MCP approval acts as, and still matches the raw server', async () => {
    forgetAccountMcpServerAccounts();
    recordAccountMcpServerAccount('appproxy-slack-globex--0123456789abcdef', {
      connector: 'Slack',
      account: 'globex',
    });
    const handle = openSession();
    const mcp = (
      server: string,
    ): {
      check: ApprovalCheck;
      display: {
        title: string;
        details: { kind: 'mcp'; server: string; tool: string };
        suggestedTarget: { kind: 'mcp'; server: string; tool: string };
      };
    } => ({
      check: { kind: 'mcp', server, tool: 'send_message' },
      display: {
        title: 'Use Slack',
        details: { kind: 'mcp', server, tool: 'send_message' },
        suggestedTarget: { kind: 'mcp', server, tool: 'send_message' },
      },
    });
    const several = mcp('appproxy-slack-globex--0123456789abcdef');
    bridgeResolves({ kind: 'policy_denied' });
    await handle.check(several.check, several.display);
    expect(mockRequestApprovalDecision.mock.calls[0]?.[0].event).toMatchObject({
      details: {
        kind: 'mcp',
        server: 'appproxy-slack-globex--0123456789abcdef',
        tool: 'send_message',
        connector: 'Slack',
        account: 'globex',
      },
      suggestedTarget: {
        kind: 'mcp',
        server: 'appproxy-slack-globex--0123456789abcdef',
        tool: 'send_message',
      },
    });
    const only = mcp('appproxy-linear--fedcba9876543210');
    bridgeResolves({ kind: 'policy_denied' });
    await handle.check(only.check, only.display);
    expect(
      mockRequestApprovalDecision.mock.calls[1]?.[0].event.details,
    ).toEqual(only.display.details);
  });
});

describe('an Auto session asks before an agent writes its workspace CLAUDE.md (CAN-4735)', () => {
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  let root = '';
  let workspace = '';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'approval-claude-md-')));
    process.env.CANOPY_DATA_DIR = root;
    workspace = join(root, 'workspaces', 'project-claude-md');
    mkdirSync(join(workspace, 'notes'), { recursive: true });
  });

  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  afterEach(() => {
    session?.dispose();
    session = null;
    mockRequestApprovalDecision.mockReset();
    rmSync(join(workspace, 'CLAUDE.md'), { force: true });
  });

  const writeRule = (
    behavior: ApprovalRule['behavior'],
    target: ApprovalRule['target'],
  ): ApprovalRule => ({
    id: `${behavior}-write`,
    behavior,
    target,
    createdAt: '2026-12-27T00:00:00.000Z',
    origin: 'prompt',
  });

  function autoSession(
    sessionRules: ApprovalRule[] = [],
    mode: ApprovalMode = 'auto',
  ): ApprovalSessionHandle {
    session?.dispose();
    session = createApprovalSession({
      sessionKey: 'session-claude-md',
      projectId: 'project-claude-md',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      chatTurn: true,
      provider: 'claude',
      workspaceRoot: workspace,
      mode,
      sessionRules,
      getWindow: () => null,
      trackChatTurn: false,
    });
    return session;
  }

  async function decide(
    handle: ApprovalSessionHandle,
    path: string,
    extra: { callerNamePath?: string; isGrant?: true } = {},
  ): Promise<'asks' | 'allows' | 'denies' | 'other'> {
    mockRequestApprovalDecision.mockReset();
    bridgeResolves({ kind: 'policy_denied' });
    const check: ApprovalCheck = {
      kind: 'file-write',
      path,
      ...(extra.callerNamePath === undefined
        ? {}
        : { resolvedNamePath: extra.callerNamePath }),
      ...(extra.isGrant ? { isGrant: true } : {}),
    };
    const outcome = await handle.check(check, {
      title: 'Write a file',
      details: check,
    });
    const asked = mockRequestApprovalDecision.mock.calls.length;
    if (outcome.decision === 'deny' && asked === 1) return 'asks';
    if (outcome.decision === 'allow' && asked === 0) return 'allows';
    if (outcome.decision === 'deny' && asked === 0) return 'denies';
    return 'other';
  }

  describe('a tool call is decided on the file the tool will really open (CAN-9909)', () => {
    const HOME_FILE = '~/canopy-approval-file-target.md';
    let outside = '';
    let held = '';

    beforeAll(() => {
      outside = join(root, 'outside.md');
      held = join(workspace, 'notes', 'held.md');
      writeFileSync(outside, 'outside');
      writeFileSync(held, 'held');
      symlinkSync(outside, join(workspace, 'notes', 'link'));
      symlinkSync(outside, join(workspace, 'notes', 'padded '));
      symlinkSync(outside, `${held} `);
      symlinkSync(
        join(root, 'gone', 'x'),
        join(workspace, 'notes', 'dangling'),
      );
      symlinkSync(held, join(workspace, 'notes', 'same'));
      symlinkSync(held, join(workspace, 'notes', 'same '));
    });

    it('asks in Auto where that file differs or cannot be worked out, and allows plain paths inside', async () => {
      const handle = autoSession();
      for (const path of [
        '~',
        HOME_FILE,
        ` ${HOME_FILE}`,
        ` ${outside}`,
        join(workspace, 'notes', 'link '),
        join(workspace, 'notes', 'padded '),
        `${join(workspace, 'notes', 'link')}\u00a0`,
        join(workspace, 'notes', 'free.md '),
        join(workspace, 'notes', 'dangling '),
      ])
        expect([path, await decide(handle, path)]).toEqual([path, 'asks']);
      writeFileSync(join(workspace, 'CLAUDE.md'), 'instructions');
      expect(await decide(handle, `${join(workspace, 'CLAUDE.md')} `)).toBe(
        'asks',
      );
      for (const path of [
        'notes/plain.md',
        'notes/two words.md',
        '~plain.md',
        'notes/same ',
      ])
        expect([path, await decide(handle, path)]).toEqual([path, 'allows']);
    });

    it.each(['ask', 'auto', 'full-access'] as const)(
      'denies in %s where a rule holds the file',
      async (mode) => {
        const home = join(homedir(), HOME_FILE.slice(2));
        const handle = autoSession(
          [held, home].map((path) =>
            writeRule('deny', { kind: 'file-write', path }),
          ),
          mode,
        );
        for (const path of [held, `${held} `, `\n${held}`, HOME_FILE])
          expect([path, await decide(handle, path)]).toEqual([path, 'denies']);
        expect(await decide(handle, join(workspace, 'notes', 'free.md '))).toBe(
          mode === 'full-access' ? 'allows' : 'asks',
        );
      },
    );

    it('offers to remember the full path of a write, and still asks where the file is unclear', async () => {
      const { check, suggestedTarget } = approvalCheckForClaudeTool('Write', {
        file_path: HOME_FILE,
      });
      expect(check).toEqual({ kind: 'file-write', path: HOME_FILE });
      const handle = autoSession([writeRule('allow', suggestedTarget)]);
      expect(await decide(handle, join(homedir(), HOME_FILE.slice(2)))).toBe(
        'allows',
      );
      expect(await decide(handle, HOME_FILE)).toBe('asks');
    });

    it.each(['ask', 'auto'] as const)(
      'asks in %s before a read of a protected file, however it is named, after an allow was saved',
      async (mode) => {
        writeFileSync(join(workspace, 'CLAUDE.md'), 'instructions');
        const allow = ['Read', 'Grep', 'Glob'].map((toolName) =>
          writeRule('allow', { kind: 'tool', toolName }),
        );
        const handle = autoSession(allow, mode);
        const decision = async (
          tool: string,
          path: string,
          copilot?: string,
        ): Promise<string> => {
          mockRequestApprovalDecision.mockReset();
          bridgeResolves({ kind: 'policy_denied' });
          const input = tool === 'Read' ? { file_path: path } : { path };
          const { check, details } = approvalCheckForClaudeTool(
            tool,
            { ...input, pattern: '*' },
            workspace,
          );
          const outcome = copilot
            ? await authorizeCopilotNativeTool(
                {
                  toolName: copilot,
                  toolArgs:
                    copilot === 'view'
                      ? { path }
                      : { pattern: '*', paths: [path] },
                } as Parameters<typeof authorizeCopilotNativeTool>[0],
                {
                  cwd: workspace,
                  approval: handle,
                  planMode: false,
                  signal: new AbortController().signal,
                  toolUseId: 'call-1',
                },
              )
            : await handle.check(check, { title: tool, details });
          const asked = mockRequestApprovalDecision.mock.calls.length;
          return outcome.decision === 'allow'
            ? 'allows'
            : asked === 1
              ? 'asks'
              : 'other';
        };
        const secret = mockApprovalsFilePath;
        const file = relative(workspace, secret);
        for (const [tool, copilot] of [
          ['Read', 'view'],
          ['Grep', 'grep'],
          ['Glob', 'glob'],
        ] as const) {
          for (const path of [secret, file, `${workspace}/notes/../${file}`])
            for (const name of [undefined, copilot])
              expect([tool, path, await decision(tool, path, name)]).toEqual([
                tool,
                path,
                'asks',
              ]);
          for (const name of [undefined, copilot])
            expect([tool, await decision(tool, 'notes', name)]).toEqual([
              tool,
              'allows',
            ]);
        }
      },
    );

    it('asks for Copilot files and searches on the path the tool was given', async () => {
      const handle = autoSession();
      const copilot = async (
        toolName: string,
        toolArgs: Record<string, unknown>,
      ): Promise<string> => {
        mockRequestApprovalDecision.mockReset();
        bridgeResolves({ kind: 'policy_denied' });
        const { decision } = await authorizeCopilotNativeTool(
          { toolName, toolArgs } as Parameters<
            typeof authorizeCopilotNativeTool
          >[0],
          {
            cwd: workspace,
            approval: handle,
            planMode: false,
            signal: new AbortController().signal,
            toolUseId: 'call-1',
          },
        );
        return decision;
      };
      const link = join(workspace, 'notes', 'link');
      const calls = (path: string): [string, Record<string, unknown>][] => [
        ['view', { path }],
        ['create', { path, file_text: 'x' }],
        ['create', { path, file_text: 'x', paths: 'notes' }],
        ['edit', { path, old_str: 'a', new_str: 'b' }],
        ['grep', { pattern: 'x', paths: [path] }],
        ['glob', { pattern: '*', paths: path }],
      ];
      for (const path of [
        `${link} `,
        ` ${outside}`,
        HOME_FILE,
        ` ${HOME_FILE}`,
      ])
        for (const [tool, args] of calls(path))
          expect([tool, path, await copilot(tool, args)]).toEqual([
            tool,
            path,
            'deny',
          ]);
      for (const [tool, args] of calls(held))
        if (!('paths' in args && tool === 'create'))
          expect([tool, await copilot(tool, args)]).toEqual([tool, 'allow']);
    });
  });

  it('asks for a case variant of the name where the volume ignores case', async () => {
    writeFileSync(join(workspace, 'CLAUDE.md'), 'instructions');
    const handle = autoSession();
    const caseInsensitive = await isPathCaseInsensitiveAt(workspace);
    expect(await decide(handle, join(workspace, 'claude.md'))).toBe(
      caseInsensitive ? 'asks' : 'allows',
    );
    expect(await decide(handle, join(workspace, 'notes', 'plain.md'))).toBe(
      'allows',
    );
  });

  it('asks for a write through a link to the workspace folder', async () => {
    writeFileSync(join(workspace, 'CLAUDE.md'), 'instructions');
    const alias = join(root, 'workspace-alias');
    symlinkSync(workspace, alias);
    const handle = autoSession();
    expect(await decide(handle, join(alias, 'CLAUDE.md'))).toBe('asks');
    expect(await decide(handle, join(alias, 'notes', 'plain.md'))).toBe(
      'allows',
    );
  });

  it('still asks for a write through CLAUDE.md after its link is pointed elsewhere mid-session', async () => {
    const first = join(workspace, 'notes', 'first.md');
    const second = join(workspace, 'notes', 'second.md');
    writeFileSync(first, 'first');
    writeFileSync(second, 'second');
    symlinkSync(first, join(workspace, 'CLAUDE.md'));
    const handle = autoSession();
    expect(await decide(handle, join(workspace, 'CLAUDE.md'))).toBe('asks');
    rmSync(join(workspace, 'CLAUDE.md'));
    symlinkSync(second, join(workspace, 'CLAUDE.md'));
    expect(await decide(handle, join(workspace, 'CLAUDE.md'))).toBe('asks');
  });

  it('still asks for a write grant naming CLAUDE.md after its link is pointed elsewhere mid-session', async () => {
    const first = join(workspace, 'notes', 'first.md');
    const second = join(workspace, 'notes', 'second.md');
    writeFileSync(first, 'first');
    writeFileSync(second, 'second');
    symlinkSync(first, join(workspace, 'CLAUDE.md'));
    const handle = autoSession();
    const claudeMd = join(workspace, 'CLAUDE.md');
    expect(await decide(handle, claudeMd, { isGrant: true })).toBe('asks');
    rmSync(claudeMd);
    symlinkSync(second, claudeMd);
    expect(await decide(handle, claudeMd, { isGrant: true })).toBe('asks');
  });

  it('ignores a caller-supplied link-name path, which can neither add nor remove a match', async () => {
    const first = join(workspace, 'notes', 'first.md');
    const second = join(workspace, 'notes', 'second.md');
    writeFileSync(first, 'first');
    writeFileSync(second, 'second');
    symlinkSync(first, join(workspace, 'CLAUDE.md'));
    const handle = autoSession();
    expect(
      await decide(handle, join(workspace, 'notes', 'plain.md'), {
        callerNamePath: join(workspace, 'CLAUDE.md'),
      }),
    ).toBe('allows');
    rmSync(join(workspace, 'CLAUDE.md'));
    symlinkSync(second, join(workspace, 'CLAUDE.md'));
    expect(
      await decide(handle, join(workspace, 'CLAUDE.md'), {
        callerNamePath: join(workspace, 'notes', 'plain.md'),
      }),
    ).toBe('asks');
  });

  it('allows a CLAUDE.md in a subfolder of the workspace', async () => {
    writeFileSync(join(workspace, 'CLAUDE.md'), 'instructions');
    writeFileSync(join(workspace, 'notes', 'CLAUDE.md'), 'notes');
    const handle = autoSession();
    expect(await decide(handle, join(workspace, 'notes', 'CLAUDE.md'))).toBe(
      'allows',
    );
    expect(await decide(handle, join(workspace, 'CLAUDE.md'))).toBe('asks');
  });
});

describe('an Auto session finds where a protected link points on every check (CAN-8920)', () => {
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  const previousApprovalsFilePath = mockApprovalsFilePath;
  let root = '';
  let workspace = '';
  let first = '';
  let second = '';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'approval-link-targets-')));
    process.env.CANOPY_DATA_DIR = root;
    workspace = join(root, 'workspaces', 'project-links');
    mkdirSync(join(workspace, 'notes'), { recursive: true });
    mockApprovalsFilePath = join(workspace, 'approvals.json');
    first = join(workspace, 'notes', 'first.md');
    second = join(workspace, 'notes', 'second.md');
    writeFileSync(first, 'first');
    writeFileSync(second, 'second');
  });

  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    mockApprovalsFilePath = previousApprovalsFilePath;
    rmSync(root, { recursive: true, force: true });
  });

  afterEach(() => {
    session?.dispose();
    session = null;
    mockRequestApprovalDecision.mockReset();
    rmSync(join(workspace, 'CLAUDE.md'), { force: true });
    rmSync(mockApprovalsFilePath, { force: true });
  });

  const files = [
    { name: 'the approvals file', path: (): string => mockApprovalsFilePath },
    {
      name: 'the workspace CLAUDE.md',
      path: (): string => join(workspace, 'CLAUDE.md'),
    },
  ];

  function autoSession(
    allow?: ApprovalRule['target'] | ApprovalRule['target'][],
    workspaceRoot = workspace,
  ): ApprovalSessionHandle {
    session = createApprovalSession({
      sessionKey: 'session-links',
      projectId: 'project-links',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      chatTurn: true,
      provider: 'claude',
      workspaceRoot,
      mode: 'auto',
      sessionRules: (allow === undefined ? [] : [allow].flat()).map(
        (target, i) => ({
          id: `remembered-allow-${i}`,
          behavior: 'allow',
          target,
          createdAt: '2026-12-03T00:00:00.000Z',
          origin: 'prompt',
        }),
      ),
      getWindow: () => null,
      trackChatTurn: false,
    });
    return session;
  }

  async function decide(
    handle: ApprovalSessionHandle,
    check: ApprovalCheck,
  ): Promise<'asks' | 'allows' | 'other'> {
    mockRequestApprovalDecision.mockReset();
    bridgeResolves({ kind: 'policy_denied' });
    const outcome = await handle.check(check, {
      title: 'Check',
      details: check,
    });
    const asked = mockRequestApprovalDecision.mock.calls.length;
    if (outcome.decision === 'deny' && asked === 1) return 'asks';
    if (outcome.decision === 'allow' && asked === 0) return 'allows';
    return 'other';
  }

  const write = (path: string): ApprovalCheck => ({ kind: 'file-write', path });

  function relink(link: string, target: string): void {
    rmSync(link, { force: true });
    symlinkSync(target, link);
  }

  it.each(files)(
    'asks before a remembered command names $name after its link is pointed elsewhere',
    async ({ path }) => {
      relink(path(), first);
      const command = `sed -i s/a/b/ ${path()}`;
      const handle = autoSession({ kind: 'command', pattern: command });
      expect(
        await decide(handle, write(join(workspace, 'notes', 'a.md'))),
      ).toBe('allows');
      relink(path(), second);
      expect(await decide(handle, { kind: 'command', command })).toBe('asks');
    },
  );

  it.each(files)(
    'asks before a write to where $name points after its link is pointed elsewhere',
    async ({ path }) => {
      relink(path(), first);
      const handle = autoSession();
      expect(await decide(handle, write(path()))).toBe('asks');
      relink(path(), second);
      expect(await decide(handle, write(second))).toBe('asks');
    },
  );

  it('asks before a write through the approvals file once a link there at the start is pointed elsewhere', async () => {
    relink(mockApprovalsFilePath, first);
    const handle = autoSession();
    expect(await decide(handle, write(mockApprovalsFilePath))).toBe('asks');
    relink(mockApprovalsFilePath, second);
    expect(await decide(handle, write(mockApprovalsFilePath))).toBe('asks');
  });

  it.each(files)(
    'asks before a remembered write through $name once a link first replaces it mid-session',
    async ({ path }) => {
      const outside = join(root, 'elsewhere', 'remembered.md');
      mkdirSync(join(root, 'elsewhere'), { recursive: true });
      writeFileSync(outside, 'outside');
      writeFileSync(path(), 'file');
      const handle = autoSession({ kind: 'file-write', path: outside });
      expect(await decide(handle, write(outside))).toBe('allows');
      relink(path(), outside);
      expect(await decide(handle, write(path()))).toBe('asks');
      expect(await decide(handle, write(outside))).toBe('asks');
    },
  );

  it('asks before a write to where CLAUDE.md points under a data folder with a literal * in its name', async () => {
    const starWorkspace = join(
      root,
      'data*star',
      'workspaces',
      'project-links',
    );
    const claudeMd = join(starWorkspace, 'CLAUDE.md');
    const starFirst = join(starWorkspace, 'notes', 'first.md');
    const starSecond = join(starWorkspace, 'notes', 'second.md');
    mkdirSync(join(starWorkspace, 'notes'), { recursive: true });
    writeFileSync(starFirst, 'first');
    writeFileSync(starSecond, 'second');
    relink(claudeMd, starFirst);
    process.env.CANOPY_DATA_DIR = join(root, 'data*star');
    try {
      const handle = autoSession(undefined, starWorkspace);
      expect(await decide(handle, write(claudeMd))).toBe('asks');
      relink(claudeMd, starSecond);
      expect(await decide(handle, write(starSecond))).toBe('asks');
    } finally {
      process.env.CANOPY_DATA_DIR = root;
    }
  });

  describe('a dangling chain of links at CLAUDE.md', () => {
    const hop = (): string => join(workspace, 'notes', 'hop.md');
    const end = (): string => join(workspace, 'notes', 'end.md');

    beforeEach(() => {
      relink(hop(), end());
      relink(join(workspace, 'CLAUDE.md'), hop());
    });

    afterEach(() => {
      rmSync(hop(), { force: true });
    });

    it('asks before a write that creates the file at its end', async () => {
      const handle = autoSession();
      expect(await decide(handle, write(join(workspace, 'CLAUDE.md')))).toBe(
        'asks',
      );
      expect(await decide(handle, write(end()))).toBe('asks');
    });

    it('asks before a write that replaces a link on the way', async () => {
      const handle = autoSession();
      expect(await decide(handle, write(hop()))).toBe('asks');
    });
  });

  it('asks before a write that creates the end of a dangling chain whose relative link climbs out of a linked folder', async () => {
    const deep = join(workspace, 'notes', 'deep', 'real');
    const linked = join(workspace, 'notes', 'linked');
    mkdirSync(deep, { recursive: true });
    relink(linked, deep);
    relink(join(deep, 'hop.md'), join('..', 'end.md'));
    relink(join(workspace, 'CLAUDE.md'), join(linked, 'hop.md'));
    try {
      const handle = autoSession();
      expect(
        await decide(handle, write(join(workspace, 'notes', 'deep', 'end.md'))),
      ).toBe('asks');
    } finally {
      rmSync(linked, { force: true });
      rmSync(join(deep, 'hop.md'), { force: true });
    }
  });

  it('asks before a write that creates the end of a dangling link whose text climbs with .. through a linked folder', async () => {
    const deep = join(workspace, 'notes', 'deep-text', 'real');
    const linked = join(workspace, 'notes', 'linked-text');
    mkdirSync(deep, { recursive: true });
    relink(linked, deep);
    relink(join(workspace, 'CLAUDE.md'), `${linked}/../end.md`);
    try {
      const handle = autoSession();
      expect(
        await decide(
          handle,
          write(join(workspace, 'notes', 'deep-text', 'end.md')),
        ),
      ).toBe('asks');
    } finally {
      rmSync(linked, { force: true });
    }
  });

  describe('a linked parent folder pointed elsewhere mid-session', () => {
    const allow = (path: string): ApprovalRule['target'] => ({
      kind: 'file-write',
      path,
    });

    it('asks before a remembered write to the approvals file under its new folder', async () => {
      const policy = join(root, 'policy');
      const [before, after] = [join(root, 'policy-1'), join(root, 'policy-2')];
      for (const folder of [before, after]) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'approvals.json'), '{}');
      }
      relink(policy, before);
      const saved = mockApprovalsFilePath;
      mockApprovalsFilePath = join(policy, 'approvals.json');
      try {
        const handle = autoSession([
          allow(join(before, 'approvals.json')),
          allow(join(after, 'approvals.json')),
        ]);
        expect(await decide(handle, write(join(after, 'approvals.json')))).toBe(
          'allows',
        );
        relink(policy, after);
        expect(await decide(handle, write(join(after, 'approvals.json')))).toBe(
          'asks',
        );
        expect(
          await decide(handle, write(join(before, 'approvals.json'))),
        ).toBe('asks');
      } finally {
        mockApprovalsFilePath = saved;
        rmSync(policy, { force: true });
      }
    });

    it('asks before a remembered write to CLAUDE.md under the workspace folder it now links to', async () => {
      const data = join(root, 'data-linked');
      const linkedWorkspace = join(data, 'workspaces', 'project-links');
      const [before, after] = [join(root, 'ws-before'), join(root, 'ws-after')];
      for (const folder of [before, after]) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'CLAUDE.md'), 'instructions');
      }
      mkdirSync(dirname(linkedWorkspace), { recursive: true });
      relink(linkedWorkspace, before);
      process.env.CANOPY_DATA_DIR = data;
      try {
        const handle = autoSession(
          [allow(join(before, 'CLAUDE.md')), allow(join(after, 'CLAUDE.md'))],
          linkedWorkspace,
        );
        expect(await decide(handle, write(join(after, 'CLAUDE.md')))).toBe(
          'allows',
        );
        relink(linkedWorkspace, after);
        expect(await decide(handle, write(join(after, 'CLAUDE.md')))).toBe(
          'asks',
        );
        expect(await decide(handle, write(join(before, 'CLAUDE.md')))).toBe(
          'asks',
        );
      } finally {
        process.env.CANOPY_DATA_DIR = root;
      }
    });

    it("asks before a write to where the old folder's approvals file links to", async () => {
      const policy = join(root, 'policy');
      const [before, after] = [join(root, 'policy-3'), join(root, 'policy-4')];
      const target = join(workspace, 'notes', 'linked-approvals.json');
      writeFileSync(target, '{}');
      mkdirSync(before, { recursive: true });
      mkdirSync(after, { recursive: true });
      symlinkSync(target, join(before, 'approvals.json'));
      relink(policy, before);
      const saved = mockApprovalsFilePath;
      mockApprovalsFilePath = join(policy, 'approvals.json');
      try {
        const handle = autoSession();
        expect(await decide(handle, write(second))).toBe('allows');
        relink(policy, after);
        expect(await decide(handle, write(target))).toBe('asks');
      } finally {
        mockApprovalsFilePath = saved;
        rmSync(policy, { force: true });
      }
    });

    it('asks before a remembered write to where CLAUDE.md links once the workspace folder is renamed', async () => {
      const target = join(root, 'elsewhere', 'renamed-target.md');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'instructions');
      symlinkSync(target, join(workspace, 'CLAUDE.md'));
      const handle = autoSession(allow(join(root, 'elsewhere', '**')));
      expect(
        await decide(handle, write(join(root, 'elsewhere', 'free.md'))),
      ).toBe('allows');
      const renamed = `${workspace}-renamed`;
      renameSync(workspace, renamed);
      try {
        expect(await decide(handle, write(target))).toBe('asks');
      } finally {
        renameSync(renamed, workspace);
      }
    });

    it('asks before a remembered write to where CLAUDE.md linked once the workspace is renamed and recreated', async () => {
      const target = join(root, 'elsewhere', 'recreated-target.md');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'instructions');
      symlinkSync(target, join(workspace, 'CLAUDE.md'));
      const handle = autoSession(allow(join(root, 'elsewhere', '**')));
      expect(
        await decide(handle, write(join(root, 'elsewhere', 'free.md'))),
      ).toBe('allows');
      const renamed = `${workspace}-moved`;
      renameSync(workspace, renamed);
      try {
        mkdirSync(join(workspace, 'notes'), { recursive: true });
        writeFileSync(join(workspace, 'CLAUDE.md'), 'a re-clone');
        expect(await decide(handle, write(target))).toBe('asks');
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        renameSync(renamed, workspace);
      }
    });

    it('asks before a remembered write creating where CLAUDE.md links into a missing folder', async () => {
      const end = join(root, 'missing-folder', 'end.md');
      const handle = autoSession(allow(end));
      expect(await decide(handle, write(end))).toBe('allows');
      symlinkSync(end, join(workspace, 'CLAUDE.md'));
      expect(await decide(handle, write(end))).toBe('asks');
    });

    it('asks through CLAUDE.md linked past two dangling folder links into each other', async () => {
      const [a, b] = [join(root, 'loop-a'), join(root, 'loop-b')];
      symlinkSync(join(b, 'x'), a);
      symlinkSync(join(a, 'y'), b);
      try {
        symlinkSync(join(a, 'end.md'), join(workspace, 'CLAUDE.md'));
        const handle = autoSession();
        expect(await decide(handle, write(join(workspace, 'CLAUDE.md')))).toBe(
          'asks',
        );
      } finally {
        rmSync(a, { force: true });
        rmSync(b, { force: true });
      }
    });

    it('asks before a remembered write to a glob-protected backup and the approvals file, with no exempt folder', async () => {
      const handle = autoSession(allow(join(root, '**')));
      expect(
        await decide(handle, write(join(root, 'elsewhere', 'free.md'))),
      ).toBe('allows');
      expect(
        await decide(
          handle,
          write(join(root, 'backups', 'preferences', 'some-backup.json')),
        ),
      ).toBe('asks');
      expect(await decide(handle, write(mockApprovalsFilePath))).toBe('asks');
    });

    it("asks before a remembered write once the approvals file's folder link dangles", async () => {
      const policy = join(root, 'policy');
      const before = join(root, 'policy-5');
      const missing = join(root, 'policy-missing');
      mkdirSync(before, { recursive: true });
      writeFileSync(join(before, 'approvals.json'), '{}');
      relink(policy, before);
      const saved = mockApprovalsFilePath;
      mockApprovalsFilePath = join(policy, 'approvals.json');
      try {
        const handle = autoSession([
          allow(join(policy, 'approvals.json')),
          allow(join(missing, 'approvals.json')),
        ]);
        expect(
          await decide(handle, write(join(missing, 'approvals.json'))),
        ).toBe('allows');
        relink(policy, missing);
        expect(
          await decide(handle, write(join(policy, 'approvals.json'))),
        ).toBe('asks');
        expect(
          await decide(handle, write(join(missing, 'approvals.json'))),
        ).toBe('asks');
      } finally {
        mockApprovalsFilePath = saved;
        rmSync(policy, { force: true });
      }
    });
  });

  describe('a dangling chain at the eight-link limit', () => {
    const chain = (): string => join(workspace, 'notes', 'chain');
    const end = (): string => join(chain(), 'end.md');

    function linkChain(count: number): void {
      rmSync(chain(), { recursive: true, force: true });
      mkdirSync(chain(), { recursive: true });
      const links = [
        join(workspace, 'CLAUDE.md'),
        ...Array.from({ length: count - 1 }, (_, i) =>
          join(chain(), `link-${i + 1}.md`),
        ),
      ];
      links.forEach((link, i) => relink(link, links[i + 1] ?? end()));
    }

    afterEach(() => {
      rmSync(chain(), { recursive: true, force: true });
    });

    it('asks before a write that creates the end of a chain of exactly eight links', async () => {
      linkChain(8);
      const handle = autoSession();
      expect(await decide(handle, write(end()))).toBe('asks');
    });

    it('adds nothing past eight links, while the name still asks', async () => {
      linkChain(9);
      const handle = autoSession();
      expect(await decide(handle, write(join(workspace, 'CLAUDE.md')))).toBe(
        'asks',
      );
      expect(await decide(handle, write(end()))).toBe('allows');
    });
  });

  it('keeps protecting the file a link pointed to before it was pointed elsewhere, as develop does', async () => {
    relink(join(workspace, 'CLAUDE.md'), first);
    const handle = autoSession();
    expect(await decide(handle, write(first))).toBe('asks');
    relink(join(workspace, 'CLAUDE.md'), second);
    expect(await decide(handle, write(first))).toBe('asks');
    expect(await decide(handle, write(second))).toBe('asks');
  });

  it('keeps read-protecting where the approvals file pointed after a save replaces its link', async () => {
    relink(mockApprovalsFilePath, first);
    const handle = autoSession();
    expect(
      await decide(handle, {
        kind: 'tool',
        toolName: 'Read',
        readPath: second,
      }),
    ).toBe('allows');
    rmSync(mockApprovalsFilePath, { force: true });
    writeFileSync(mockApprovalsFilePath, '{}');
    expect(
      await decide(handle, { kind: 'tool', toolName: 'Read', readPath: first }),
    ).toBe('asks');
  });

  it('still asks through the name when a link there cannot be resolved', async () => {
    const claudeMd = join(workspace, 'CLAUDE.md');
    const missing = join(workspace, 'notes', 'missing.md');
    relink(claudeMd, missing);
    const handle = autoSession();
    expect(await decide(handle, write(claudeMd))).toBe('asks');
    expect(await decide(handle, write(missing))).toBe('asks');
    relink(claudeMd, claudeMd);
    expect(await decide(handle, write(claudeMd))).toBe('asks');
    expect(await decide(handle, write(join(workspace, 'notes', 'a.md')))).toBe(
      'allows',
    );
  });
});

interface StorageWrite {
  name: string;
  path: () => string;
  resolvedPath?: () => string;
}

interface ProtectedSets {
  write: string[];
  writeOnly: string[];
}

let storageRoot = '';
let storageSets: ProtectedSets = { write: [], writeOnly: [] };

const under = (...segments: string[]): string => join(storageRoot, ...segments);

const storageWrites = (paths: Record<string, string>): StorageWrite[] =>
  Object.entries(paths).map(([name, path]) => ({
    name,
    path: () => under(...path.split('/')),
  }));

const plainFile: StorageWrite = {
  name: 'an unprotected file',
  path: () => under('notes', 'plain.txt'),
};

const dataFolderGrant: ApprovalRule = {
  id: 'allow-data-folder',
  behavior: 'allow',
  target: { kind: 'file-write', path: '**' },
  createdAt: '2026-11-29T00:00:00.000Z',
  origin: 'prompt',
};

async function protectedSets(workspaceId: string): Promise<ProtectedSets> {
  const [write, writeOnly] = await Promise.all([
    protectedApprovalFileWritePaths(workspaceId, storageRoot),
    protectedApprovalWriteOnlyPaths(workspaceId, storageRoot),
  ]);
  return { write, writeOnly };
}

function storageOutcome(
  write: StorageWrite,
  mode: ApprovalMode,
  sessionRules: ApprovalRule[] = [],
): string {
  return evaluateApproval(
    {
      kind: 'file-write',
      path: write.path(),
      resolvedPath: (write.resolvedPath ?? write.path)(),
    },
    {
      mode,
      rules: { session: sessionRules, project: [], global: [] },
      workspaceRoot: storageRoot,
      protectedFileWritePaths: storageSets.write,
      protectedFileWriteOnlyPaths: storageSets.writeOnly,
    },
  ).outcome;
}

function outcomeWith(
  paths: ProtectedSets,
  path: string,
  check: ApprovalCheck = { kind: 'file-write', path, resolvedPath: path },
): string {
  return evaluateApproval(check, {
    mode: 'auto',
    rules: { session: [dataFolderGrant], project: [], global: [] },
    workspaceRoot: storageRoot,
    protectedFileWritePaths: paths.write,
    protectedFileWriteOnlyPaths: paths.writeOnly,
  }).outcome;
}

const readCheck = (toolName: string, path: string): ApprovalCheck => ({
  kind: 'tool',
  toolName,
  readPath: path,
  resolvedReadPath: path,
});

function useProtectedStorage(): void {
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  const previousApprovalsFilePath = mockApprovalsFilePath;

  beforeAll(async () => {
    storageRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'protected-storage-')),
    );
    process.env.CANOPY_DATA_DIR = storageRoot;
    mockApprovalsFilePath = under('workspaces', 'ws-1', 'approvals.json');
    for (const folder of [
      'storage-records/operation_ledger',
      'storage-records/pipeline_definitions',
      'storage-records/preferences',
      'backups/preferences',
      'backups/work-entries/b1/workspaces/ws-1',
      'notes',
      'workspaces/ws-1/worktrees/wt-1',
      'workspaces/ws-1/archived-containers',
      'workspaces/ws-2',
      'app-workspaces/app-advisor',
      'elsewhere/chats',
      'elsewhere/c2',
    ]) {
      mkdirSync(under(...folder.split('/')), { recursive: true });
    }
    symlinkSync(
      under('elsewhere', 'chats'),
      under('workspaces', 'ws-2', 'chats'),
    );
    symlinkSync(
      under('elsewhere', 'c2'),
      under('workspaces', 'ws-1', 'archived-containers', 'c2'),
    );
    symlinkSync(
      under('storage-records', 'operation_ledger'),
      under('link-elsewhere'),
    );
    storageSets = await protectedSets('ws-1');
  });

  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    mockApprovalsFilePath = previousApprovalsFilePath;
    rmSync(storageRoot, { recursive: true, force: true });
  });
}

describe('protected storage: the preferences owner records and backups are agent-protected (CAN-7984)', () => {
  useProtectedStorage();

  const protectedWrites: StorageWrite[] = [
    ...storageWrites({
      'the operation ledger’s owner record':
        'storage-records/operation_ledger/owner-flip.json',
      'the operation ledger’s owner record’s temporary file': `storage-records/operation_ledger/owner-flip.json.${randomUUID()}.tmp`,
      'the operation ledger’s records folder':
        'storage-records/operation_ledger',
    }),
    {
      name: 'the operation ledger’s records folder through a link',
      path: () => under('link-elsewhere'),
      resolvedPath: () => realpathSync(under('link-elsewhere')),
    },
    ...storageWrites({
      'a file directly in backups': 'backups/stray.json',
      'a backup copy five levels down':
        'backups/work-entries/b1/workspaces/ws-1/work-entries.json',
      'the pipeline definitions row’s owner record':
        'storage-records/pipeline_definitions/owner-flip.json',
      'the preference outbox': 'preference-outbox.json',
    }),
  ];

  const preferencesRecord: StorageWrite = {
    name: 'the preferences owner record',
    path: () => under('storage-records', 'preferences', 'owner-flip.json'),
  };

  it.each(protectedWrites)('Auto asks before writing $name', (write) => {
    expect(storageOutcome(write, 'auto')).toBe('prompt');
  });

  it('Auto still asks for the preferences owner record and allows an unprotected file', () => {
    expect(storageOutcome(preferencesRecord, 'auto')).toBe('prompt');
    expect(storageOutcome(plainFile, 'auto')).toBe('allow');
  });

  it('Full Access allows every one of them', () => {
    for (const write of [...protectedWrites, preferencesRecord, plainFile]) {
      expect(storageOutcome(write, 'full-access')).toBe('allow');
    }
  });
});

describe('protected storage: the live operation ledger and its side files are agent-protected', () => {
  useProtectedStorage();

  beforeAll(() => {
    mkdirSync(under('operations'), { recursive: true });
    symlinkSync(under('operations'), under('ledger-link'));
  });

  const ledgerWrites: StorageWrite[] = [
    ...storageWrites({
      'the live operation ledger’s folder': 'operations',
      'the live operation ledger': 'operations/operation-ledger.sqlite',
      'the live operation ledger’s write-ahead log':
        'operations/operation-ledger.sqlite-wal',
      'the live operation ledger’s shared-memory file':
        'operations/operation-ledger.sqlite-shm',
      'the live operation ledger’s rollback journal':
        'operations/operation-ledger.sqlite-journal',
      'a restore’s staging copy beside the live operation ledger': `operations/.restore-${randomUUID()}.sqlite`,
    }),
    {
      name: 'the live operation ledger through a link',
      path: () => under('ledger-link', 'operation-ledger.sqlite'),
      resolvedPath: () =>
        join(realpathSync(under('ledger-link')), 'operation-ledger.sqlite'),
    },
  ];

  it.each(ledgerWrites)(
    'Auto asks before writing $name, and Full Access allows it',
    (write) => {
      expect(storageOutcome(write, 'auto')).toBe('prompt');
      expect(storageOutcome(write, 'full-access')).toBe('allow');
    },
  );
});

describe('protected storage: a session grant over the data folder does not cover a chat tab’s saved approval state (CAN-8301)', () => {
  useProtectedStorage();

  const chatStateWrites: StorageWrite[] = [
    ...storageWrites({
      'a tab’s live index in chat-storage-v2':
        'workspaces/ws-1/chat-storage-v2/wt-1/live-index.json',
      'a tab’s delta journal in chat-storage-v2':
        'workspaces/ws-1/chat-storage-v2/wt-1/delta-journal-v2.log',
      'a scope folder in chat-storage-v2':
        'workspaces/ws-1/chat-storage-v2/wt-1',
      'a scope’s authority manifest in chat-storage-manifests':
        'workspaces/ws-1/chat-storage-manifests/wt-1.json',
      'the legacy chats/<worktreeId>.json': 'workspaces/ws-1/chats/wt-1.json',
      'the legacy chats/<worktreeId>.json backup':
        'workspaces/ws-1/chats/wt-1.json.bak',
      'the legacy chat archive': 'workspaces/ws-1/chat-archives/wt-1.json',
      'the legacy chat journal': 'workspaces/ws-1/chat-journals/wt-1.jsonl',
      'an app-managed workspace’s chat-storage-v2':
        'app-workspaces/app-advisor/chat-storage-v2/wt-1/live-index.json',
      'an app-managed workspace’s legacy chats file':
        'app-workspaces/app-advisor/chats/wt-1.json',
      'a data-root scope in chat-storage-v2':
        'chat-storage-v2/plan-explore-chats-p1/live-index.json',
      'a data-root authority manifest':
        'chat-storage-manifests/plan-explore-chats-p1.json',
      'the legacy plan-explore chats file': 'plan-explore-chats/p1.json',
      'the legacy plan-explore chat journal': 'chat-journals/p1.jsonl',
      'another workspace’s chat-storage-v2':
        'workspaces/ws-2/chat-storage-v2/wt-9/live-index.json',
      'a file three levels down a scope in chat-storage-v2':
        'workspaces/ws-1/chat-storage-v2/wt-1/transcripts/delegations/d1.jsonl',
      'a file three levels down a data-root scope in chat-storage-v2':
        'chat-storage-v2/plan-explore-chats-p1/transcripts/delegations/d1.jsonl',
      'the app’s approval record for a chat scope':
        'chat-approval-records/project/wt-1.json',
      'a file three levels down the approval records':
        'chat-approval-records/project/nested/deep/x.json',
      'an archived container’s chat-storage-v2':
        'workspaces/ws-1/archived-containers/c1/chat-storage-v2/c1/live-index.json',
      'an archived container’s authority manifest':
        'workspaces/ws-1/archived-containers/c1/chat-storage-manifests/c1.json',
      'an archived container’s legacy chats file':
        'workspaces/ws-1/archived-containers/c1/chats.json',
      'an archived container’s legacy chat archives':
        'workspaces/ws-1/archived-containers/c1/chat-archives.json',
      'an archived container’s legacy chats backup':
        'workspaces/ws-1/archived-containers/c1/chats.json.bak',
      'an archived container’s legacy chat archives backup':
        'workspaces/ws-1/archived-containers/c1/chat-archives.json.bak',
      'an archived container’s legacy chat journal':
        'workspaces/ws-1/archived-containers/c1/chat-journal.jsonl',
      'a history chat’s chat-storage-v2':
        'workspaces/ws-1/chat-history/h1/chat-storage-v2/h1/live-index.json',
      'a history chat’s authority manifest':
        'workspaces/ws-1/chat-history/h1/chat-storage-manifests/h1.json',
      'a history chat’s legacy conversation':
        'workspaces/ws-1/chat-history/h1/conversation.json',
      'a history chat’s legacy conversation backup':
        'workspaces/ws-1/chat-history/h1/conversation.json.bak',
      'a split recovery backup’s chat-storage-v2':
        'workspaces/ws-1/split-recovery/transcripts-a1/chat-storage-v2/source/live-index.json',
      'a split recovery backup’s legacy chats file':
        'workspaces/ws-1/split-recovery/transcripts-a1/chats/source.json',
    }),
    {
      name: 'a file in a chats folder linked elsewhere',
      path: () => under('workspaces', 'ws-2', 'chats', 'wt-1.json'),
      resolvedPath: () =>
        join(realpathSync(under('elsewhere', 'chats')), 'wt-1.json'),
    },
    {
      name: 'a workspace’s chats folder itself',
      path: () => under('workspaces', 'ws-1', 'chats'),
    },
    {
      name: 'a linked archived container’s legacy chats file',
      path: () =>
        under('workspaces', 'ws-1', 'archived-containers', 'c2', 'chats.json'),
      resolvedPath: () =>
        join(realpathSync(under('elsewhere', 'c2')), 'chats.json'),
    },
    {
      name: 'a linked chats folder at its target',
      path: () => under('workspaces', 'ws-2', 'chats'),
      resolvedPath: () => realpathSync(under('elsewhere', 'chats')),
    },
    {
      name: 'a linked archived container at its target',
      path: () => under('workspaces', 'ws-1', 'archived-containers', 'c2'),
      resolvedPath: () => realpathSync(under('elsewhere', 'c2')),
    },
    ...storageWrites({
      'an archived container’s folder itself':
        'workspaces/ws-1/archived-containers/c2',
      'an app-managed workspace’s archived container chat-storage-v2':
        'app-workspaces/app-advisor/archived-containers/c1/chat-storage-v2/c1/live-index.json',
    }),
  ];

  const chatStoreNeighbour: StorageWrite = {
    name: 'a worktree attachment beside the chat stores',
    path: () => under('workspaces', 'ws-1', 'attachments', 'wt-1', 'notes.txt'),
  };

  it('a session grant over the data folder does not cover a tab’s saved state', () => {
    expect(
      chatStateWrites
        .filter(
          (write) =>
            storageOutcome(write, 'ask', [dataFolderGrant]) !== 'prompt',
        )
        .map((write) => write.name),
    ).toEqual([]);
  });

  it('that session grant still covers an unprotected file', () => {
    expect(storageOutcome(plainFile, 'ask', [dataFolderGrant])).toBe('allow');
    expect(storageOutcome(chatStoreNeighbour, 'ask', [dataFolderGrant])).toBe(
      'allow',
    );
  });

  const chatStoreSiblings: StorageWrite[] = storageWrites({
    'a sibling folder named like chat-storage-v2':
      'workspaces/ws-1/chat-storage-v2-backup/wt-1/live-index.json',
    'a sibling folder named like chat-approval-records':
      'chat-approval-records-archive/project/wt-1.json',
  });

  it.each(chatStateWrites)('Auto asks before writing $name', (write) => {
    expect(storageOutcome(write, 'auto')).toBe('prompt');
  });

  it('Auto still allows a file beside the chat stores and an unprotected file', () => {
    expect(storageOutcome(chatStoreNeighbour, 'auto')).toBe('allow');
    expect(storageOutcome(plainFile, 'auto')).toBe('allow');
  });

  it.each(chatStoreSiblings)('Auto still allows $name', (write) => {
    expect(storageOutcome(write, 'auto')).toBe('allow');
  });

  it('Full Access allows every one of them', () => {
    for (const write of [...chatStateWrites, chatStoreNeighbour]) {
      expect(storageOutcome(write, 'full-access')).toBe('allow');
    }
  });
});

describe('protected storage: an Auto write grant over a whole workspace folder still asks (CAN-8301)', () => {
  useProtectedStorage();

  function grantOutcome(path: string): string {
    return evaluateApproval(
      { kind: 'file-write', path, resolvedPath: path, isGrant: true },
      {
        mode: 'auto',
        rules: { session: [], project: [], global: [] },
        workspaceRoot: storageRoot,
        protectedFileWritePaths: storageSets.write,
        protectedFileWriteOnlyPaths: storageSets.writeOnly,
      },
    ).outcome;
  }

  it('Auto still allows a write grant for a worktree beside the chat stores', () => {
    expect(grantOutcome(under('workspaces', 'ws-1', 'worktrees', 'wt-1'))).toBe(
      'allow',
    );
    expect(
      grantOutcome(under('workspaces', 'ws-1', 'worktrees', 'wt-1', '**')),
    ).toBe('allow');
  });

  it('Auto asks before a write grant over a whole workspace folder', () => {
    expect(grantOutcome(under('workspaces', 'ws-1'))).toBe('prompt');
  });
});

describe('protected storage: agent protected paths cover the workspace’s own CLAUDE.md and AGENTS.md (CAN-4735)', () => {
  useProtectedStorage();

  const claudeMdWrites: StorageWrite[] = storageWrites({
    'the workspace’s own CLAUDE.md': 'workspaces/ws-1/CLAUDE.md',
    'the workspace’s own AGENTS.md': 'workspaces/ws-1/AGENTS.md',
  });

  const claudeMdNeighbours: StorageWrite[] = storageWrites({
    'a CLAUDE.md in one of its worktrees':
      'workspaces/ws-1/worktrees/wt-1/CLAUDE.md',
    'a repository’s CLAUDE.md': 'repos/multi-one/CLAUDE.md',
  });

  it.each(claudeMdWrites)('Auto asks before writing $name', (write) => {
    expect(storageOutcome(write, 'auto')).toBe('prompt');
  });

  it.each(claudeMdNeighbours)('Auto still allows $name', (write) => {
    expect(storageOutcome(write, 'auto')).toBe('allow');
  });

  it('Full Access allows every one of them', () => {
    for (const write of [...claudeMdWrites, ...claudeMdNeighbours]) {
      expect(storageOutcome(write, 'full-access')).toBe('allow');
    }
  });

  it('Auto asks before writing a CLAUDE.md that is a dangling link', async () => {
    mkdirSync(under('workspaces', 'ws-4'), { recursive: true });
    const claudeMd = under('workspaces', 'ws-4', 'CLAUDE.md');
    symlinkSync(under('elsewhere', 'missing.md'), claudeMd);
    const paths = await protectedSets('ws-4');
    expect(outcomeWith(paths, claudeMd)).toBe('prompt');
  });

  it.each(claudeMdWrites)('Auto lets an agent read $name', async (write) => {
    const paths = await protectedSets('ws-1');
    expect(
      outcomeWith(paths, write.path(), readCheck('Read', write.path())),
    ).toBe('allow');
  });

  it('Auto still asks before a remembered command names the workspace’s own CLAUDE.md', async () => {
    const paths = await protectedSets('ws-1');
    const claudeMd = under('workspaces', 'ws-1', 'CLAUDE.md');
    const command = `sed -i s/a/b/ ${claudeMd}`;
    const run = (sets: ProtectedSets): string =>
      evaluateApproval(
        { kind: 'command', command, resolvedPaths: [claudeMd] },
        {
          mode: 'auto',
          rules: {
            session: [
              {
                id: 'allow-sed',
                behavior: 'allow',
                target: { kind: 'command', pattern: command },
                createdAt: '2026-12-03T00:00:00.000Z',
                origin: 'prompt',
              },
            ],
            project: [],
            global: [],
          },
          workspaceRoot: storageRoot,
          protectedFileWritePaths: sets.write,
          protectedFileWriteOnlyPaths: sets.writeOnly,
        },
      ).outcome;
    expect(run({ write: [], writeOnly: [] })).toBe('allow');
    expect(run(paths)).toBe('prompt');
  });
});

describe('protected storage: a save that replaces a linked workspace CLAUDE.md or AGENTS.md still asks (CAN-4735)', () => {
  useProtectedStorage();

  it('Auto still asks once a save replaces a linked CLAUDE.md with a file', async () => {
    mkdirSync(under('workspaces', 'ws-3'), { recursive: true });
    writeFileSync(under('elsewhere', 'claude-target.md'), 'linked');
    const claudeMd = under('workspaces', 'ws-3', 'CLAUDE.md');
    symlinkSync(under('elsewhere', 'claude-target.md'), claudeMd);
    const paths = await protectedSets('ws-3');
    await createWorkspaceClaudeMd('ws-3', 'saved');
    expect(lstatSync(claudeMd).isSymbolicLink()).toBe(false);
    expect(outcomeWith(paths, claudeMd)).toBe('prompt');
  });

  it('Auto still asks once a linked AGENTS.md is replaced with a file', async () => {
    mkdirSync(under('workspaces', 'ws-5'), { recursive: true });
    writeFileSync(under('elsewhere', 'agents-target.md'), 'linked');
    const agentsMd = under('workspaces', 'ws-5', 'AGENTS.md');
    symlinkSync(under('elsewhere', 'agents-target.md'), agentsMd);
    const paths = await protectedSets('ws-5');
    writeFileSync(`${agentsMd}.tmp`, 'saved');
    renameSync(`${agentsMd}.tmp`, agentsMd);
    expect(outcomeWith(paths, agentsMd)).toBe('prompt');
  });
});

describe('protected storage: a search over the workspace folder still asks, while one into a linked CLAUDE.md’s folder does not (CAN-4735)', () => {
  useProtectedStorage();

  it('Auto still asks before a search over the workspace folder, which holds its approvals file', async () => {
    const paths = await protectedSets('ws-1');
    const folder = under('workspaces', 'ws-1');
    expect(outcomeWith(paths, folder, readCheck('Grep', folder))).toBe(
      'prompt',
    );
  });

  it.each(['Glob', 'Grep'])(
    'Auto lets an agent %s the folder a linked CLAUDE.md points into',
    async (toolName) => {
      const workspaceId = `ws-linked-${toolName}`;
      const folder = under(`linked-repo-${toolName}`);
      mkdirSync(under('workspaces', workspaceId), { recursive: true });
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'CLAUDE.md'), 'linked');
      symlinkSync(
        join(folder, 'CLAUDE.md'),
        under('workspaces', workspaceId, 'CLAUDE.md'),
      );
      const paths = await protectedSets(workspaceId);
      expect(outcomeWith(paths, folder, readCheck(toolName, folder))).toBe(
        'allow',
      );
    },
  );
});

describe('a rule save that starts while a check loads its rules (CAN-9909)', () => {
  afterEach(() => {
    session?.dispose();
    session = null;
    mockGlobalApprovalRules = [];
    mockWorkspaceRead = null;
  });

  it('never returns an allow from a global rule whose removal is in flight', async () => {
    const { markGlobalApprovalRulesChanged, trackPreferencesAuthoritySave } =
      await import('../rule-revisions');
    mockGlobalApprovalRules = [
      {
        id: 'in-flight-allow',
        behavior: 'allow',
        target: { kind: 'tool', toolName: 'NotebookEdit' },
        createdAt: '2026-12-12T00:00:00.000Z',
        origin: 'settings',
      },
    ];
    let releaseWorkspaceRead: () => void = () => undefined;
    const workspaceReadHeld = new Promise<void>((resolve) => {
      releaseWorkspaceRead = resolve;
    });
    let workspaceReads = 0;
    mockWorkspaceRead = async (): Promise<unknown> => {
      workspaceReads += 1;
      if (workspaceReads === 1) await workspaceReadHeld;
      return { file: { version: 1, rules: [] }, status: 'ok' };
    };
    mockGlobalReads = 0;
    const handle = openSession();
    if (handle.evaluate === undefined)
      throw new Error('approval session has no evaluate');
    const outcome = handle.evaluate(CHECK);
    await until(() => workspaceReads === 1 && mockGlobalReads === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    let commitRemoval: () => void = () => undefined;
    const removal = new Promise<void>((resolve) => {
      commitRemoval = resolve;
    });
    void trackPreferencesAuthoritySave(removal, { narrowsFileWrites: true });
    releaseWorkspaceRead();
    const early = await Promise.race([
      outcome,
      new Promise<'pending'>((resolve) => {
        setTimeout(() => resolve('pending'), 2_000);
      }),
    ]);
    mockGlobalApprovalRules = [];
    markGlobalApprovalRulesChanged();
    commitRemoval();
    expect(early === 'pending' ? await outcome : early).not.toBe('allow');
  });
});

describe('which saved rules and mode decide a check (CAN-10760)', () => {
  const rule = (
    behavior: 'allow' | 'deny',
    toolName: string,
  ): ApprovalRule => ({
    id: `${behavior}-${toolName}`,
    behavior,
    target: { kind: 'tool', toolName },
    createdAt: '2026-12-24T00:00:00.000Z',
    origin: 'settings',
  });
  const outcomeOf = (
    handle: ApprovalSessionHandle,
    toolName: string,
  ): Promise<string> => {
    if (handle.evaluate === undefined)
      throw new Error('approval session has no evaluate');
    return handle.evaluate({ kind: 'tool', toolName });
  };

  beforeEach(() => {
    mockGlobalApprovalRules = [
      rule('allow', 'GlobalAllowed'),
      rule('deny', 'GlobalDenied'),
    ];
  });
  afterEach(() => {
    session?.dispose();
    session = null;
    mockGlobalApprovalRules = [];
    mockWorkspaceRead = null;
  });

  it('keeps only deny rules and asks, even in Full Access, while the workspace rules are unreadable', async () => {
    mockWorkspaceRead = (): Promise<unknown> =>
      Promise.resolve({
        file: {
          version: 1,
          rules: [
            rule('allow', 'ProjectAllowed'),
            rule('deny', 'ProjectDenied'),
          ],
        },
        status: 'unreadable',
      });
    const handle = openSession();
    handle.setMode('full-access');
    await expect(outcomeOf(handle, 'GlobalAllowed')).resolves.toBe('prompt');
    await expect(outcomeOf(handle, 'ProjectAllowed')).resolves.toBe('prompt');
    await expect(outcomeOf(handle, 'NoRule')).resolves.toBe('prompt');
    await expect(outcomeOf(handle, 'GlobalDenied')).resolves.toBe('deny');
    await expect(outcomeOf(handle, 'ProjectDenied')).resolves.toBe('deny');
  });

  it('uses every rule and the session mode while the rules are readable', async () => {
    const handle = openSession();
    await expect(outcomeOf(handle, 'GlobalAllowed')).resolves.toBe('allow');
    await expect(outcomeOf(handle, 'GlobalDenied')).resolves.toBe('deny');
    await expect(outcomeOf(handle, 'NoRule')).resolves.toBe('prompt');
    handle.setMode('full-access');
    await expect(outcomeOf(handle, 'NoRule')).resolves.toBe('allow');
    await expect(outcomeOf(handle, 'GlobalDenied')).resolves.toBe('deny');
  });
});

describe('a remembered global allow while the daemon cannot take it (CAN-9909)', () => {
  afterEach(() => {
    session?.dispose();
    session = null;
    mockRequestApprovalDecision.mockReset();
  });

  it('refuses the rule save and denies the check: the allow is never queued', async () => {
    const { addApprovalRuleInDaemon } =
      await import('../../canopy-runtime/daemon-approvals-route');
    const { updatePreferencesFile } =
      await import('../../lib/preferences-store');
    jest.mocked(addApprovalRuleInDaemon).mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error('Core daemon is unavailable.'), {
          payload: { kind: 'unavailable', retry: { kind: 'never' } },
        }),
      ),
    );
    jest.mocked(updatePreferencesFile).mockClear();
    const handle = openSession();
    bridgeResolves({
      kind: 'decision',
      by: 'client',
      decision: {
        behavior: 'allow',
        scope: 'global',
        target: { kind: 'tool', toolName: 'NotebookEdit' },
      },
    });
    await expect(handle.check(CHECK, DISPLAY)).resolves.toEqual({
      decision: 'deny',
      message: FAIL_CLOSED_MESSAGE,
    });
    const [request, sender] = jest.mocked(addApprovalRuleInDaemon).mock
      .lastCall ?? [undefined, undefined];
    expect(request).toMatchObject({
      scope: 'global',
      rule: {
        behavior: 'allow',
        target: { kind: 'tool', toolName: 'NotebookEdit' },
      },
    });
    expect(sender).toEqual({});
    expect(jest.mocked(updatePreferencesFile)).not.toHaveBeenCalled();
  });
});

describe('several requests of one chat, one of them cancelled', () => {
  const chat = {
    projectId: 'project-cancelled',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };
  interface Card {
    readonly title: string;
    readonly closed: () => boolean;
    readonly allow: () => void;
  }
  const cards: Card[] = [];
  const shown = (): string[] =>
    cards.filter(({ closed }) => !closed()).map(({ title }) => title);
  const ask = (
    handle: ApprovalSessionHandle,
    title: string,
  ): { readonly stop: AbortController; readonly decided: Promise<string> } => {
    const stop = new AbortController();
    return {
      stop,
      decided: handle
        .check(CHECK, { ...DISPLAY, title, signal: stop.signal })
        .then(
          ({ decision }) => decision,
          () => 'refused',
        ),
    };
  };
  let gate: jest.SpyInstance;

  function open(rulesRead: boolean): ApprovalSessionHandle {
    noteSessionRulesRead(chat, rulesRead);
    session = guardUnreadSessionRules(
      chat,
      createApprovalSession({
        ...chat,
        sessionKey: 'session-cancelled',
        chatTurn: true,
        provider: 'claude',
        workspaceRoot: '/tmp/canopy-approval-broker-qualification',
        mode: 'ask',
        sessionRules: [],
        getWindow: () => null,
        trackChatTurn: false,
      }),
    );
    return session;
  }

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
    session?.dispose();
    session = null;
    gate.mockRestore();
    noteSessionRulesRead(chat, false);
    mockGlobalApprovalRules = [];
    mockWorkspaceRead = null;
    mockRequestApprovalDecision.mockReset();
    cards.length = 0;
  });

  describe.each([
    ['whose rules are read', true],
    ['whose rules are not read yet', false],
  ])('in a chat %s', (_name, rulesRead) => {
    it('closes only the card of the cancelled request, and the next one can be allowed', async () => {
      const handle = open(rulesRead);
      const first = ask(handle, 'first');
      await until(() => cards.length === 1);
      const second = ask(handle, 'second');
      first.stop.abort();
      await until(() => cards.length === 2);
      expect(await first.decided).not.toBe('allow');
      expect(shown()).toEqual(['second']);
      cards[1]?.allow();
      expect(await second.decided).toBe('allow');
    });

    it('a request cancelled while it waits opens no card, and the open one can be allowed', async () => {
      const handle = open(rulesRead);
      const first = ask(handle, 'first');
      await until(() => cards.length === 1);
      const second = ask(handle, 'second');
      const third = ask(handle, 'third');
      await new Promise((resolve) => setTimeout(resolve, 50));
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

    it('a request cancelled while its rules are read opens no card and is not allowed', async () => {
      let readRules: () => void = () => undefined;
      let reads = 0;
      const read = new Promise<void>((resolve) => {
        readRules = resolve;
      });
      mockWorkspaceRead = async (): Promise<unknown> => {
        reads += 1;
        await read;
        return {
          file: {
            version: 1,
            rules: [
              {
                id: 'allow-notebook',
                behavior: 'allow',
                target: { kind: 'tool', toolName: 'NotebookEdit' },
                createdAt: '2026-12-29T00:00:00.000Z',
                origin: 'settings',
              },
            ],
          },
          status: 'ok',
        };
      };
      const only = ask(open(rulesRead), 'only');
      await until(() => reads > 0);
      only.stop.abort();
      readRules();
      expect(await only.decided).not.toBe('allow');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(cards).toEqual([]);
    });

    it('Stop closes the open card and opens none of the waiting ones', async () => {
      const handle = open(rulesRead);
      const first = ask(handle, 'first');
      await until(() => cards.length === 1);
      const others = [ask(handle, 'second'), ask(handle, 'third')];
      await new Promise((resolve) => setTimeout(resolve, 50));
      handle.invalidatePending?.();
      for (const { decided } of [first, ...others])
        expect(await decided).not.toBe('allow');
      expect(shown()).toEqual([]);
      expect(cards).toHaveLength(1);
    });
  });
});

describe("a chat's own deny against project and global allows (CAN-9908)", () => {
  const chat = {
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };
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
  const rule = (
    behavior: ApprovalRule['behavior'],
    pattern: string,
  ): ApprovalRule => ({
    id: `${behavior}-${pattern}`,
    behavior,
    target: { kind: 'command', pattern },
    createdAt: '2026-12-21T00:00:00.000Z',
    origin: 'settings',
  });
  let gate: jest.SpyInstance;

  function open(
    sessionRules: ApprovalRule[] = [],
    mode: ApprovalMode = 'ask',
  ): ApprovalSessionHandle {
    session = guardUnreadSessionRules(
      chat,
      createApprovalSession({
        ...chat,
        sessionKey: 'session-1',
        chatTurn: true,
        provider: 'claude',
        workspaceRoot: '/tmp/canopy-approval-broker-qualification',
        mode,
        sessionRules,
        getWindow: () => null,
        trackChatTurn: false,
      }),
    );
    return session;
  }
  function allowIn(tier: 'project' | 'global', rules: ApprovalRule[]): void {
    if (tier === 'global') mockGlobalApprovalRules = rules;
    else
      mockWorkspaceRead = (): Promise<unknown> =>
        Promise.resolve({ file: { version: 1, rules }, status: 'ok' });
  }
  const answer = (behavior: 'allow' | 'deny'): void =>
    bridgeResolves({
      kind: 'decision',
      decision: { behavior, scope: 'once' },
      by: 'client',
    });

  beforeEach(() => {
    gate = jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    noteSessionRulesRead(chat, false);
  });
  afterEach(() => {
    session?.dispose();
    session = null;
    gate.mockRestore();
    noteSessionRulesRead(chat, false);
    mockGlobalApprovalRules = [];
    mockWorkspaceRead = null;
    mockRequestApprovalDecision.mockReset();
  });

  it.each(['project', 'global'] as const)(
    "a chat's deny it can read beats a %s allow",
    async (tier) => {
      allowIn(tier, [rule('allow', 'git *')]);
      noteSessionRulesRead(chat, true);
      const handle = open([rule('deny', 'git push *')]);
      await expect(handle.check(PUSH, PUSH_DISPLAY)).resolves.toMatchObject({
        decision: 'deny',
      });
      expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['project', 'ask'],
    ['global', 'ask'],
    ['project', 'full-access'],
  ] as const)(
    'with unread chat rules a %s allow asks instead (%s)',
    async (tier, mode) => {
      allowIn(tier, [rule('allow', 'git *')]);
      const handle = open([], mode);
      noteSessionRulesRead(chat, true);
      await expect(handle.evaluate?.(PUSH)).resolves.toBe('allow');
      noteSessionRulesRead(chat, false);
      await expect(handle.evaluate?.(PUSH)).resolves.toBe('prompt');
      answer('deny');
      await expect(handle.check(PUSH, PUSH_DISPLAY)).resolves.toMatchObject({
        decision: 'deny',
      });
      answer('allow');
      await expect(handle.check(PUSH, PUSH_DISPLAY)).resolves.toMatchObject({
        decision: 'allow',
      });
      expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(2);
      const event = mockRequestApprovalDecision.mock.calls[0]?.[0].event;
      expect(event?.details).toEqual(PUSH);
      expect(event).not.toHaveProperty('suggestedTarget');
    },
  );

  it('with unread chat rules a project deny still denies without a card', async () => {
    allowIn('project', [rule('deny', 'git push *')]);
    await expect(open().check(PUSH, PUSH_DISPLAY)).resolves.toMatchObject({
      decision: 'deny',
    });
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
  });

  it('asks for a check raised outside the provider too', async () => {
    allowIn('project', [rule('allow', 'git *')]);
    open();
    answer('deny');
    await expect(
      requestChatApproval(
        chat.projectId,
        chat.worktreeId,
        chat.chatId,
        PUSH,
        PUSH_DISPLAY,
      ),
    ).resolves.toMatchObject({ decision: 'deny' });
    expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(1);
  });

  it('a Stop denies a check that is still reading the rules', async () => {
    const handle = open();
    const waiting = handle.check(PUSH, PUSH_DISPLAY);
    handle.invalidatePending?.();
    await expect(waiting).resolves.toMatchObject({ decision: 'deny' });
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    answer('allow');
    await expect(handle.check(PUSH, PUSH_DISPLAY)).resolves.toMatchObject({
      decision: 'allow',
    });
  });

  it('a deny saved while the card is up still wins', async () => {
    const handle = open();
    const clock = jest.spyOn(Date, 'now');
    mockRequestApprovalDecision.mockImplementationOnce(() => {
      allowIn('project', [rule('deny', 'git push *')]);
      clock.mockReturnValue(Date.now() + 60_000);
      return Promise.resolve({
        kind: 'decision',
        decision: { behavior: 'allow', scope: 'once' },
        by: 'client',
      });
    });
    await expect(handle.check(PUSH, PUSH_DISPLAY)).resolves.toMatchObject({
      decision: 'deny',
    });
    clock.mockRestore();
  });
});

describe('a command in the shell Codex adds, in a turn the app runs (CAN-9909)', () => {
  const wrapped = (command: string, shell = '/usr/bin/zsh -lc'): string =>
    `${shell} '${command}'`;
  const rule = (
    behavior: ApprovalRule['behavior'],
    pattern: string,
  ): ApprovalRule => ({
    id: `${behavior}-${pattern}`,
    behavior,
    target: { kind: 'command', pattern },
    createdAt: '2026-12-26T00:00:00.000Z',
    origin: 'settings',
  });
  const botModeInputs: unknown[] = [];

  function codex(mode: ApprovalMode): (command: string) => Promise<unknown> {
    const approvals = openSession();
    approvals.setMode(mode);
    const sent: unknown[] = [];
    const client = Object.create(CodexAppServerClient.prototype, {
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
            sent.push(message);
          },
        },
      },
    }) as CodexAppServerClient;
    return async (command) => {
      const params = { kind: 'command', itemId: 'i1', command, cwd: '/tmp' };
      await client.handleApprovalRequest(
        7,
        'item/commandExecution/requestApproval',
        { params },
      );
      return sent.pop();
    };
  }
  const reply = (decision: 'accept' | 'decline'): unknown => ({
    id: 7,
    result: { decision },
  });
  const answer = (behavior: 'allow' | 'deny'): void =>
    bridgeResolves({
      kind: 'decision',
      decision: { behavior, scope: 'once' },
      by: 'client',
    });

  afterEach(() => {
    session?.dispose();
    session = null;
    mockGlobalApprovalRules = [];
    mockRequestApprovalDecision.mockReset();
    botModeInputs.length = 0;
  });

  it.each(['ask', 'auto'] as const)(
    '%s: asks about the command inside the shell, and only an allow runs it',
    async (mode) => {
      const run = codex(mode);
      for (const [sent, command] of [
        [wrapped('npm test'), 'npm test'],
        ['/usr/bin/zsh -lc pwd', 'pwd'],
      ] as const) {
        mockRequestApprovalDecision.mockClear();
        botModeInputs.length = 0;
        answer('allow');
        await expect(run(sent)).resolves.toEqual(reply('accept'));
        answer('deny');
        await expect(run(sent)).resolves.toEqual(reply('decline'));
        expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(2);
        for (const [{ event }] of mockRequestApprovalDecision.mock.calls)
          expect(event).toMatchObject({
            details: { kind: 'command', command },
            suggestedTarget: { kind: 'command', pattern: `${command} *` },
          });
        expect(botModeInputs.length).toBeGreaterThan(0);
        for (const input of botModeInputs)
          expect(input).toEqual({ command, cwd: '/tmp' });
      }
    },
  );

  it('a rule saved for the command decides it with no card', async () => {
    mockGlobalApprovalRules = [
      rule('allow', 'npm test *'),
      rule('deny', 'npm run *'),
    ];
    const run = codex('ask');
    await expect(run(wrapped('npm test -- a'))).resolves.toEqual(
      reply('accept'),
    );
    await expect(run(wrapped('npm run build'))).resolves.toEqual(
      reply('decline'),
    );
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
  });

  it.each(['ask', 'auto'] as const)(
    '%s: declines, with no card and whatever a rule allows, any other shell and an unsafe command inside it',
    async (mode) => {
      mockGlobalApprovalRules = [rule('allow', '*')];
      const run = codex(mode);
      await expect(run(wrapped('npm test'))).resolves.toEqual(reply('accept'));
      for (const command of [
        `/usr/bin/zsh -lc "/usr/bin/zsh -lc 'npm test'"`,
        wrapped('sh -c "npm test"'),
        `${wrapped('npm test')} 'extra'`,
        wrapped('npm test', '/tmp/zsh -lc'),
        wrapped('npm test', 'zsh -lc'),
        "/usr/bin/zsh -lc 'npm test",
        "/usr/bin/zsh -lc 'npm 'test",
        '/usr/bin/zsh -lc "npm $A"',
        ...['-x', '+x', 'ls extra', '~', '*', '$HOME', 'a=b', ''].map(
          (word) => `/usr/bin/zsh -lc ${word}`,
        ),
        wrapped('eval ls'),
        wrapped('echo $(id)'),
        wrapped('rm -rf ~'),
        `/usr/bin/zsh -lc "ls # it's\nrm -rf ~"`,
        String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'npm test'`,
      ])
        await expect(run(command)).resolves.toEqual(reply('decline'));
      expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    },
  );

  it.each(['ask', 'auto'] as const)(
    '%s: declines a command that would run more in the shell than it shows, also with a rule that allows it',
    async (mode) => {
      const ran: string[] = [];
      for (const [command, pattern] of HIDDEN_IN_CODEX_SHELL) {
        mockGlobalApprovalRules = [rule('allow', pattern)];
        const { result } = (await codex(mode)(inCodexShell(command))) as {
          result: { decision: string };
        };
        if (result.decision !== 'decline') ran.push(command);
      }
      expect(ran).toEqual([]);
      expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    },
  );

  it('asks about ordinary quotes, braces and variables in the shell, as the person reads them', async () => {
    const run = codex('ask');
    for (const command of PLAIN_IN_CODEX_SHELL) {
      answer('allow');
      await expect(run(inCodexShell(command))).resolves.toEqual(
        reply('accept'),
      );
      expect(
        mockRequestApprovalDecision.mock.lastCall?.[0].event.details,
      ).toMatchObject({ command });
    }
  });

  it.each(['/bin/zsh *', "/bin/zsh -lc 'curl example.com'", 'curl *'])(
    'a deny rule for %s declines it in Ask and in Full access',
    async (pattern) => {
      mockGlobalApprovalRules = [rule('deny', pattern)];
      for (const mode of ['ask', 'full-access'] as const)
        await expect(
          codex(mode)("/bin/zsh -lc 'curl example.com'"),
        ).resolves.toEqual(reply('decline'));
      expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
    },
  );

  it('a rule that allows the shell allows nothing in it', async () => {
    mockGlobalApprovalRules = [rule('allow', '/bin/zsh *')];
    answer('deny');
    await expect(
      codex('ask')("/bin/zsh -lc 'curl example.com'"),
    ).resolves.toEqual(reply('decline'));
    expect(mockRequestApprovalDecision).toHaveBeenCalledTimes(1);
  });

  it('Full access runs it without asking, and a deny rule still declines it', async () => {
    mockGlobalApprovalRules = [rule('deny', 'curl *'), rule('deny', 'pwd')];
    const run = codex('full-access');
    for (const command of [
      '/usr/bin/zsh -lc ls',
      wrapped('npm test'),
      wrapped('sh -c "npm test"'),
      wrapped('npm test', '/tmp/zsh -lc'),
    ])
      await expect(run(command)).resolves.toEqual(reply('accept'));
    for (const command of [wrapped('curl example.com'), '/usr/bin/zsh -lc pwd'])
      await expect(run(command)).resolves.toEqual(reply('decline'));
    expect(mockRequestApprovalDecision).not.toHaveBeenCalled();
  });
});
