import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals';
import { isPathCaseInsensitiveAt } from '@canopy/desktop-shared/node/approvals/paths';
import {
  FAIL_CLOSED_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
} from '@canopy/protocol/approvals';
import type {
  ApprovalCheck,
  ApprovalRule,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  createApprovalSession,
  type ApprovalSessionHandle,
  type ApprovalSessionContext,
} from '../approval-service';
import {
  requestApprovalDecision,
  type ApprovalBridgeResult,
} from '../prompt-bridge';
import type * as PromptBridge from '../prompt-bridge';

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
    Promise.resolve({ file: { version: 1, rules: [] }, status: 'ok' }),
  addWorkspaceApprovalRule: jest.fn(() => Promise.resolve()),
  getWorkspaceApprovalsFilePath: (): string => mockApprovalsFilePath,
}));
jest.mock('../../lib/workspace-approvals-manifest', (): unknown => ({
  readWorkspaceApprovalsManifest: (): Promise<unknown> =>
    Promise.resolve({ rules: [] }),
}));

let mockPreferencesSave: Promise<void> = Promise.resolve();

jest.mock('../../lib/preferences-store', (): unknown => ({
  readPreferencesFile: (): Promise<unknown> =>
    Promise.resolve({ globalApprovalRules: [] }),
  readPreferencesFileDetailed: (): Promise<unknown> =>
    Promise.resolve({
      preferences: { globalApprovalRules: [] },
      authority: 'ok',
    }),
  peekPreferencesLoadError: (): null => null,
  updatePreferencesFile: jest.fn(() => mockPreferencesSave),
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
  });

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
      // A remembered rule still names the raw server.
      suggestedTarget: {
        kind: 'mcp',
        server: 'appproxy-slack-globex--0123456789abcdef',
        tool: 'send_message',
      },
    });
    // A server that is someone's only account reads as before.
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

  function autoSession(): ApprovalSessionHandle {
    session = createApprovalSession({
      sessionKey: 'session-claude-md',
      projectId: 'project-claude-md',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      provider: 'claude',
      workspaceRoot: workspace,
      mode: 'auto',
      sessionRules: [],
      getWindow: () => null,
      trackChatTurn: false,
    });
    return session;
  }

  /**
   * What the live session does with the write: asks the person (the card is
   * refused), allows it without asking, or anything else.
   */
  async function decide(
    handle: ApprovalSessionHandle,
    path: string,
    extra: { callerNamePath?: string; isGrant?: true } = {},
  ): Promise<'asks' | 'allows' | 'other'> {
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
    return 'other';
  }

  it('asks for a case variant of the name where the volume ignores case', async () => {
    writeFileSync(join(workspace, 'CLAUDE.md'), 'instructions');
    const handle = autoSession();
    const caseInsensitive = await isPathCaseInsensitiveAt(workspace);
    // A case-sensitive volume holds claude.md as another file, which Auto allows.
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
    // Inside the workspace, where Auto allows an unprotected write.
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

  /** Auto, with optional remembered allows. */
  function autoSession(
    allow?: ApprovalRule['target'] | ApprovalRule['target'][],
    workspaceRoot = workspace,
  ): ApprovalSessionHandle {
    session = createApprovalSession({
      sessionKey: 'session-links',
      projectId: 'project-links',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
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

  /** Asks the person (the card is refused), allows without asking, or other. */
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
      // Outside the workspace Auto alone asks, so an allow there shows the rule matching.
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
    // `..` from inside the linked folder climbs from where it really is.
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
    // Not joined: the `..` must stay in the link's text, after the linked folder.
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
    // Outside the workspace Auto alone asks; each remembered allow shows the
    // rule matching before the folder moves.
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
        // The old folder's file stays protected: a running provider reads the
        // workspace's CLAUDE.md from the folder it started in
        // (claude-worker-session-service.ts, claude-terminal-settings.ts).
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
      // Inside the workspace, where Auto alone allows a write.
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
        // A write creating the file where the dangling link leads.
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

    /** CLAUDE.md and `count - 1` more links, ending at a missing file. */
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
    // A running provider may still read `first`, so it stays protected.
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
    // A dangling link protects the file a write through it would create.
    expect(await decide(handle, write(missing))).toBe('asks');
    relink(claudeMd, claudeMd);
    expect(await decide(handle, write(claudeMd))).toBe('asks');
    expect(await decide(handle, write(join(workspace, 'notes', 'a.md')))).toBe(
      'allows',
    );
  });
});
