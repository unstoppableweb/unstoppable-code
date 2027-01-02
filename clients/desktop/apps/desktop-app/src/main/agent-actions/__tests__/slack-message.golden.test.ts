import type * as CloudClientModule from '../../canopy-cloud/client';
import type * as BotStoreModule from '../../bots/store-runtime';
import type * as EnvironmentPortModule from '../desktop-environment-port';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  SLACK_MESSAGE_SEND_ERROR_CODES,
  SLACK_MESSAGE_SEND_PATH,
  SlackMessageSendParamsSchema,
} from '@canopy/protocol/canopy-core';
import { classifyBotAction } from '@canopy/desktop-shared/lib/bot-mode-action-classes';
import { createAppAdvisorToolRuntime } from '../../app-advisor/runtime';
import { executeAppAdvisorTool } from '../../app-advisor/tool-executor';
import * as desktopRuntime from '../../canopy-runtime/desktop-runtime';
import * as approvalService from '../../approvals/approval-service';
import { registerApprovalSession } from '../../approvals/approval-session-registry';
import { holdStatedDaemonTurn } from '../../approvals/stated-daemon-turns';
import {
  executeCanopyInjectedTool,
  type CanopyInjectedToolRuntime,
  type CanopyInjectedToolTextResult,
} from '../../canopy-tools/core';
import { executeDesktopAgentActionTool } from '../desktop-surface';

const BOT_ID = `bot_${'a'.repeat(26)}` as const;
const IMAGE_URL = 'https://images.example.test/lens.png';
const SENT = {
  workspaceId: 'T1',
  channelId: 'C1',
  messageTs: '1735570000.000100',
  threadTs: '1735570000.000100',
  replayed: false,
};

const mockRequest = jest.fn<
  Promise<{ status: number; contentType: string; text: string }>,
  [string, { body: string }]
>();
const mockCredential = jest.fn<Promise<unknown>, []>();
const mockBotModes = jest.fn<boolean, []>();
const mockBots = jest.fn<unknown[], []>();

jest.mock('../../canopy-cloud/client', (): unknown => ({
  ...jest.requireActual<typeof CloudClientModule>('../../canopy-cloud/client'),
  requestCanopyCloudRaw: (
    ...call: Parameters<typeof mockRequest>
  ): ReturnType<typeof mockRequest> => mockRequest(...call),
}));
jest.mock('../../canopy-cloud/person-credential', (): unknown => ({
  readPersonCredential: (): Promise<unknown> => mockCredential(),
}));
jest.mock('../../bots/bot-modes-rollout', (): unknown => ({
  isBotModesEnabled: (): boolean => mockBotModes(),
  isBotModesShellEnabled: (): boolean => false,
}));
jest.mock('../../bots/store-runtime', (): unknown => ({
  ...jest.requireActual<typeof BotStoreModule>('../../bots/store-runtime'),
  getBotRegistryStore: (): unknown => ({
    loadForRead: (): Promise<void> => Promise.resolve(),
    snapshot: (): unknown[] => mockBots(),
  }),
}));
jest.mock('../../bots/bot-avatar-cloud', (): unknown => ({
  botAvatarCloud: (): unknown => ({
    onChange: (): (() => void) => () => undefined,
    imageUrlFor: (): Promise<string> => Promise.resolve(IMAGE_URL),
  }),
}));
jest.mock('../desktop-environment-port', (): unknown => ({
  ...jest.requireActual<typeof EnvironmentPortModule>(
    '../desktop-environment-port',
  ),
  resolveDesktopTurnKey: (): Promise<string> => Promise.resolve('chat-1:turn'),
}));
jest.mock('../../lib/main-process-logging', (): unknown => ({
  logMainProcessWarn: jest.fn(),
  logMainProcessError: jest.fn(),
}));

interface Chat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}
type Decision = Awaited<
  ReturnType<approvalService.ApprovalSessionHandle['check']>
>;

const WORKTREE: Chat = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const COWORK: Chat = {
  projectId: 'cowork-1',
  worktreeId: 'entry-1',
  chatId: 'chat-1',
};
const BOT: Chat = {
  projectId: projectIdForBotId(BOT_ID),
  worktreeId: 'entry-2',
  chatId: 'chat-1',
};
const ORCHESTRATOR: Chat = {
  projectId: APP_ADVISOR_PROJECT_ID,
  worktreeId: APP_ADVISOR_WORKTREE_ID,
  chatId: 'chat-1',
};
const LENS = {
  kind: 'bot',
  botId: BOT_ID,
  name: 'Lens',
  imageUrl: IMAGE_URL,
};
const ACTION = {
  type: 'slack.send_message',
  channel: 'release-notes',
  text: 'The build passed.',
};

const check = jest.fn<Promise<Decision>, [unknown, { details: unknown }]>();
let unregister: (() => void) | undefined;

function projectRuntime(chat: Chat): CanopyInjectedToolRuntime {
  return {
    requestUserAnswers: () => Promise.reject(new Error('unexpected question')),
    loadScriptOutput: () => Promise.reject(new Error('unexpected read')),
    worktreeActionRuntime: {
      ...chat,
      cwd: '/wt',
      getWindow: () => null,
      ...(chat === COWORK ? { executionScope: 'directory' as const } : {}),
    } as unknown as CanopyInjectedToolRuntime['worktreeActionRuntime'],
    worktreeWatcherRuntime: { ...chat, chatTurn: true },
  };
}

function botRuntime(
  chat: Chat,
): ReturnType<typeof createAppAdvisorToolRuntime> {
  return createAppAdvisorToolRuntime(
    {
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: jest.fn(),
      ensureAppAdvisorWindow: jest.fn(),
    },
    chat,
  );
}

async function dispatch(
  chat: Chat,
  action: Record<string, unknown> = ACTION,
  toolUseId = 'call-1',
  signal = new AbortController().signal,
): Promise<{ ok: boolean; result?: unknown; error?: unknown }> {
  const context = { toolUseId, signal };
  const answer: CanopyInjectedToolTextResult =
    chat === BOT || chat === ORCHESTRATOR
      ? await executeAppAdvisorTool(
          'dispatch_action',
          { action },
          botRuntime(chat),
          context,
        )
      : await executeCanopyInjectedTool(
          'dispatch_action',
          { action },
          projectRuntime(chat),
          context,
        );
  return JSON.parse(answer.text) as Awaited<ReturnType<typeof dispatch>>;
}

const bodies = (): ReturnType<typeof SlackMessageSendParamsSchema.parse>[] =>
  mockRequest.mock.calls.map(([, init]) =>
    SlackMessageSendParamsSchema.parse(JSON.parse(init.body)),
  );
const answer = (
  status: number,
  body: unknown,
): { status: number; contentType: string; text: string } => ({
  status,
  contentType: 'application/json',
  text: JSON.stringify(body),
});
const refuse = (
  code: keyof typeof SLACK_MESSAGE_SEND_ERROR_CODES,
  extra: Record<string, unknown> = {},
): void => {
  mockRequest.mockResolvedValue(
    answer(412, {
      error: {
        kind: 'failed_precondition',
        message: 'The Slack message was not sent.',
        code: SLACK_MESSAGE_SEND_ERROR_CODES[code],
        retry: { kind: 'never' },
        ...extra,
      },
    }),
  );
};

beforeEach(() => {
  mockRequest.mockReset().mockResolvedValue(answer(200, { result: SENT }));
  mockCredential.mockReset().mockResolvedValue({
    context: { baseUrl: 'https://cloud.example.test', apiKey: 'key' },
    account: 'account-1',
  });
  mockBotModes.mockReset().mockReturnValue(false);
  mockBots.mockReset().mockReturnValue([
    {
      botId: BOT_ID,
      name: 'Lens',
      glyph: { kind: 'image', mediaType: 'image/png', data: 'AAAA' },
    },
  ]);
  check.mockReset().mockResolvedValue({ decision: 'allow' });
  const session = {
    check,
    evaluate: (): Promise<'prompt'> => Promise.resolve('prompt'),
    reevaluatePendingApprovals: (): Promise<void> => Promise.resolve(),
  };
  const releases = [WORKTREE, COWORK].map((chat) =>
    registerApprovalSession(
      chat.projectId,
      chat.worktreeId,
      chat.chatId,
      session,
    ),
  );
  releases.push(
    ...[BOT, ORCHESTRATOR].map((chat) =>
      holdStatedDaemonTurn(chat, 'ask', { kind: 'set', origins: [] }),
    ),
  );
  unregister = (): void => releases.forEach((release) => release());
  jest.spyOn(approvalService, 'createApprovalSession').mockReturnValue({
    ...session,
    dispose: jest.fn(),
  } as unknown as approvalService.ApprovalSessionHandle);
  jest
    .spyOn(desktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
    .mockReturnValue({
      appAdvisorActions: {
        run: async (request: { effect: () => Promise<unknown> }) => ({
          status: 'ran',
          result: await request.effect(),
        }),
        lookup: () => Promise.resolve(null),
      },
    } as unknown as ReturnType<
      typeof desktopRuntime.getActiveDesktopRuntimeIfAccepting
    >);
});

afterEach(() => {
  unregister?.();
  jest.restoreAllMocks();
});

describe('an agent posts to Slack through the app (CAN-11411)', () => {
  it.each([
    ['a worktree chat', WORKTREE, { kind: 'agent' }],
    ['a Cowork chat', COWORK, { kind: 'agent' }],
    ["a Bot's chat", BOT, LENS],
    ['Orchestrator', ORCHESTRATOR, { kind: 'agent' }],
  ])(
    '%s asks once, then posts under its own name',
    async (_place, chat, agent) => {
      await expect(
        dispatch(chat, { ...ACTION, threadTs: '1735570000.000001' }),
      ).resolves.toMatchObject({ ok: true, result: SENT });
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0]?.[0]).toEqual({
        kind: 'tool',
        toolName: 'slack.send_message',
      });
      expect(check.mock.calls[0]?.[1].details).toMatchObject({
        inputSummary:
          'Channel: release-notes\nThread: 1735570000.000001\nMessage:\nThe build passed.',
      });
      expect(mockRequest).toHaveBeenCalledTimes(1);
      expect(mockRequest.mock.calls[0]?.[0]).toBe(SLACK_MESSAGE_SEND_PATH);
      expect(bodies()).toEqual([
        expect.objectContaining({
          channel: 'release-notes',
          text: 'The build passed.',
          threadTs: '1735570000.000001',
          agent,
          source: chat,
        }),
      ]);
    },
  );

  it.each([
    ['a worktree chat', WORKTREE],
    ['a Cowork chat', COWORK],
    ["a Bot's chat", BOT],
  ])('%s posts nothing when the person declines', async (_place, chat) => {
    check.mockResolvedValue({ decision: 'deny' });
    await expect(dispatch(chat)).resolves.toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('posts nothing from a chat that has nowhere to ask', async () => {
    unregister?.();
    await expect(dispatch(WORKTREE)).resolves.toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it("follows a Bot's own rules for sending messages when Bot modes are on", async () => {
    mockBotModes.mockReturnValue(true);
    expect(
      classifyBotAction('dispatch_action', { type: 'slack.send_message' }),
    ).toBe('send-message');
    await expect(dispatch(BOT)).resolves.toMatchObject({
      ok: false,
      error: { code: 'bot_mode_refused', actionClass: 'send-message' },
    });
    expect(mockRequest).not.toHaveBeenCalled();

    await executeDesktopAgentActionTool(
      'dispatch_action',
      { action: ACTION },
      botRuntime(BOT),
      { toolUseId: 'call-1' },
    );
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(check).not.toHaveBeenCalled();
  });

  it('posts nothing when it cannot tell which Bot is sending', async () => {
    mockBots.mockReturnValue([]);
    await expect(dispatch(BOT)).resolves.toMatchObject({
      ok: false,
      error: { code: 'surface_unavailable' },
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('asks nobody and posts nothing while signed out', async () => {
    mockCredential.mockResolvedValue(null);
    await expect(dispatch(WORKTREE)).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'authentication_failed',
        message: expect.stringContaining('Settings → Connections') as string,
      },
    });
    expect(check).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['notLinked', {}, 'Settings → Connections', {}],
    ['appNotInChannel', {}, 'add it to the channel', {}],
    [
      'workspaceRequired',
      { details: { workspaces: [{ id: 'T1', name: 'Acme' }] } },
      'which one to post in',
      { workspaces: [{ id: 'T1', name: 'Acme' }] },
    ],
    [
      'rateLimited',
      { retry: { kind: 'same_idempotency_key', delayMs: 30_500 } },
      'Too many Slack messages',
      { retryAfterSeconds: 31 },
    ],
  ] as const)(
    'tells the agent what to do next when the answer is %s',
    async (code, extra, message, result) => {
      refuse(code, extra);
      await expect(dispatch(WORKTREE)).resolves.toMatchObject({
        ok: false,
        result: { reason: code, ...result },
        error: { message: expect.stringContaining(message) as string },
      });
      expect(mockRequest).toHaveBeenCalledTimes(1);
    },
  );

  it('sends nothing more after the turn is stopped', async () => {
    const turn = new AbortController();
    mockRequest.mockImplementationOnce(() => {
      turn.abort();
      return Promise.reject(new Error('socket hang up'));
    });
    await dispatch(WORKTREE, ACTION, 'call-1', turn.signal);
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it('repeats a request that got no answer under the same key, and says so when it still has none', async () => {
    mockRequest.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(dispatch(WORKTREE)).resolves.toMatchObject({
      ok: true,
      result: SENT,
    });
    mockRequest.mockResolvedValue(answer(502, 'Bad gateway'));
    await expect(dispatch(WORKTREE)).resolves.toMatchObject({
      ok: false,
      result: { reason: 'deliveryUnknown' },
      error: { code: 'timeout' },
    });
    await dispatch(WORKTREE, ACTION, 'call-2');
    const keys = bodies().map((body) => body._meta.idempotencyKey);
    expect(keys).toHaveLength(6);
    expect(new Set(keys.slice(0, 4)).size).toBe(1);
    expect(new Set(keys).size).toBe(2);
  });
});
