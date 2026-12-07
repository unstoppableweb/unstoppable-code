/**
 * CAN-8754 golden: a Decline that the chat state couldn't settle ends the
 * request through its wait, and its stored record is still removed when the
 * wait's own cleanup fails. Otherwise the next load of the chat would show a
 * secret request nobody can answer or dismiss. Runs the real RequestSecrets
 * wait (requestAnswersFromRenderer), wait lifecycle and chat state service.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { RequestSecretsInput } from '@canopy/agent-actions';
import {
  createChatStateServiceFixture,
  type ChatStateServiceFixture,
} from '../../__tests__/helpers/chat-state-service-fixture';
import { resetDesktopChatWaitsForTest } from '../../chat-waits/desktop-chat-waits';
import { trackSettledChatQuestions } from '../../chat-questions/respond';
import { setChatStateCommandPort } from '../../ipc/chat-state';
import { resetChatStateServiceForTests } from '../../services/chat-state-service';
import {
  ChatSecretStore,
  setChatSecretStoreForTests,
} from '../chat-secret-store';
import {
  DECLINED_RECORD_ATTEMPT_MS,
  declineSecretRequest,
  requestSecrets,
} from '../request-secrets';

const mockAppEvents = new EventEmitter();
jest.mock('electron', (): unknown => ({
  app: {
    on: (event: string, listener: () => void): void => {
      mockAppEvents.on(event, listener);
    },
    removeListener: (event: string, listener: () => void): void => {
      mockAppEvents.removeListener(event, listener);
    },
  },
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
}));
jest.mock('../feature-gate', () => ({
  isAgentSecretRequestsEnabled: (): boolean => true,
  isRunWithSecretsSupported: (): boolean => true,
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): unknown => ({
    observeSteeringInput: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  }),
}));
jest.mock('../../observability/ingest', (): unknown => ({
  getExecutionObservabilityIngest: () => ({
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
    recordSessionDiagnostic: jest.fn(),
  }),
}));
jest.mock('../../services/attention-tracker', (): unknown => ({
  getAttentionTracker: () => ({ mark: jest.fn(), clear: jest.fn() }),
}));

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const CHAT = { ...SCOPE, chatId: 'chat-1' };
const INPUT: RequestSecretsInput = {
  reason: 'Set up the sandbox utility.',
  secrets: [
    { name: 'VERCEL_TOKEN' },
    { name: 'VERCEL_TEAM_ID', required: false },
  ],
};

let fixture: ChatStateServiceFixture;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'decline-cleanup-'));
  setChatSecretStoreForTests(
    new ChatSecretStore({
      filePath: (): string => join(dir, 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'audit.jsonl'),
      now: (): number => Date.now(),
      encryption: {
        available: (): boolean => true,
        encrypt: (text: string): Buffer => Buffer.from(text),
        decrypt: (data: Buffer): string => data.toString(),
      },
    }),
  );
  resetDesktopChatWaitsForTest({ noClientMode: 'wait' });
  trackSettledChatQuestions();
  fixture = createChatStateServiceFixture();
  resetChatStateServiceForTests(fixture.service);
  setChatStateCommandPort(fixture.service);
  await fixture.createChat(SCOPE);
});

afterEach(async () => {
  setChatStateCommandPort(null);
  resetChatStateServiceForTests();
  setChatSecretStoreForTests(null);
  await fixture.dispose();
  rmSync(dir, { recursive: true, force: true });
});

/** The records on disk, as the repository holds them. */
async function storedRequestIds(): Promise<string[]> {
  const state = await fixture.repository.getState(SCOPE);
  return (state.tabsFile.pendingQuestions ?? [])
    .filter((question) => question.chatId === CHAT.chatId)
    .map((question) => question.requestId);
}

/** What a window loading the chat is given. */
async function shownRequestIds(): Promise<string[]> {
  const state = await fixture.service.getState(SCOPE);
  return (state.tabsFile.pendingQuestions ?? []).map(
    (question) => question.requestId,
  );
}

function startRequest(): {
  result: ReturnType<typeof requestSecrets>;
  id: () => string | undefined;
} {
  let requestId: string | undefined;
  const result = requestSecrets(
    {
      scope: CHAT,
      sessionKey: 'session-1',
      getWindow: () => null,
      providerType: 'claude',
      getApprovalMode: () => 'ask',
      onRequestCreated: (id): void => {
        requestId = id;
      },
    },
    INPUT,
  );
  return { result, id: () => requestId };
}

async function until(check: () => Promise<boolean>): Promise<boolean> {
  for (let tries = 0; tries < 150; tries += 1) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

it('removes a declined request whose cleanup failed, so it never comes back', async () => {
  let requestId: string | undefined;
  const result = requestSecrets(
    {
      scope: CHAT,
      sessionKey: 'session-1',
      getWindow: () => null,
      providerType: 'claude',
      getApprovalMode: () => 'ask',
      onRequestCreated: (id): void => {
        requestId = id;
      },
    },
    INPUT,
  );
  expect(await until(async () => (await storedRequestIds()).length === 1)).toBe(
    true,
  );
  if (requestId === undefined) throw new Error('no request id');
  // Loading the chat again (a renderer reload) keeps a request whose wait
  // is live.
  expect(await shownRequestIds()).toEqual([requestId]);

  // The chat state can't commit the answer, and then can't remove the
  // record either: the trouble that made Decline end the wait itself.
  const command = jest
    .spyOn(fixture.service, 'command')
    .mockRejectedValueOnce(new Error('chat state is busy'));
  const consume = jest
    .spyOn(fixture.service, 'consumePendingQuestion')
    .mockRejectedValueOnce(new Error('chat state is busy'));
  expect(await declineSecretRequest(requestId)).toEqual({ accepted: true });
  expect((await result).status).toBe('declined');
  command.mockRestore();

  // The record goes once the chat state can take it, and a fresh load of
  // the chat has nothing left to show.
  expect(await until(async () => (await storedRequestIds()).length === 0)).toBe(
    true,
  );
  expect(consume.mock.calls.length).toBeGreaterThan(1);
  consume.mockRestore();
  const reloaded = await fixture.service.getState(SCOPE);
  expect(reloaded.tabsFile.pendingQuestions ?? []).toEqual([]);
}, 15_000);

it('moves on to the next try when a removal stalls', async () => {
  const { result, id } = startRequest();
  expect(await until(async () => (await storedRequestIds()).length === 1)).toBe(
    true,
  );
  const requestId = id();
  if (requestId === undefined) throw new Error('no request id');
  const command = jest
    .spyOn(fixture.service, 'command')
    .mockRejectedValueOnce(new Error('chat state is busy'));
  // The wait's own cleanup fails, and the first retry's removal never
  // answers, as a stuck chat state would.
  const consume = jest
    .spyOn(fixture.service, 'consumePendingQuestion')
    .mockRejectedValueOnce(new Error('chat state is busy'))
    .mockReturnValueOnce(new Promise(() => undefined));
  // Fake from here, so the retries' waits can be stepped through.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  try {
    expect(await declineSecretRequest(requestId)).toEqual({ accepted: true });
    expect((await result).status).toBe('declined');
    command.mockRestore();
    // The first retry starts and stalls: the record is still stored.
    await jest.advanceTimersByTimeAsync(1_000);
    expect(consume).toHaveBeenCalledTimes(2);
    expect(await storedRequestIds()).toEqual([requestId]);
    // Its time runs out, and the next try, after its wait, removes it.
    await jest.advanceTimersByTimeAsync(DECLINED_RECORD_ATTEMPT_MS);
    expect(consume).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(consume).toHaveBeenCalledTimes(3);
  } finally {
    jest.useRealTimers();
  }
  expect(await until(async () => (await storedRequestIds()).length === 0)).toBe(
    true,
  );
  consume.mockRestore();
}, 15_000);

it('drops a stored secret request that no wait here can answer, and only that', async () => {
  // As after a restart: the records are on disk, and no wait is open.
  await fixture.service.upsertPendingQuestion(SCOPE, {
    requestId: 'orphan-secret',
    chatId: CHAT.chatId,
    questions: [
      {
        id: 'secret-request',
        question: 'Claude needs 2 secrets',
        options: [],
        secret: true,
        secretRequest: {
          reason: INPUT.reason,
          agentName: 'Claude',
          accessMode: 'ask',
          storage: 'encrypted',
          secrets: [{ name: 'VERCEL_TOKEN' }],
        },
      },
    ],
  });
  await fixture.service.upsertPendingQuestion(SCOPE, {
    requestId: 'restored-question',
    chatId: CHAT.chatId,
    questions: [{ question: 'Pick', options: ['Red', 'Blue'] }],
  });
  expect(await shownRequestIds()).toEqual(['restored-question']);
  expect(
    await until(async () => {
      const stored = await storedRequestIds();
      return stored.length === 1 && stored[0] === 'restored-question';
    }),
  ).toBe(true);
});
