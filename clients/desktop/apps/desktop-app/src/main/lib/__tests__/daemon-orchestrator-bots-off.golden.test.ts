import type { DaemonBotTurnOwner } from '../daemon-bots-route';

let mockBotsOn = false;
const mockReadBotToolFacts = jest.fn();

jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<object>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => mockBotsOn,
}));
jest.mock('../../bots/tool-mode-facts', () => ({
  readBotToolFacts: (...args: unknown[]): unknown =>
    mockReadBotToolFacts(...args),
}));

import {
  daemonBotOwnerHandlerForTests,
  provideDaemonBotTurnOwner,
} from '../daemon-bots-route';

const ORCHESTRATOR = 'app-advisor';
const OTHER_BOT = 'bot:0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10';
const FACTS = { mode: 'default' };
const CONTEXT = { systemPromptAppend: 'Be brief.' };

const chatIn = (
  projectId: string,
): { projectId: string; worktreeId: string; chatId: string } => ({
  projectId,
  worktreeId: 'w-1',
  chatId: 'chat-1',
});

const ask = (
  request: object,
): ReturnType<typeof daemonBotOwnerHandlerForTests> =>
  daemonBotOwnerHandlerForTests({ request } as unknown as Parameters<
    typeof daemonBotOwnerHandlerForTests
  >[0]);

const askContext = (projectId: string): ReturnType<typeof ask> =>
  ask({
    action: 'owner.bots.turnContext',
    turn: { chat: chatIn(projectId), messageId: 'm-1', harness: 'claude' },
  });

const askJoin = (projectId: string): ReturnType<typeof ask> =>
  ask({
    action: 'owner.bots.turnContext',
    turn: { joins: true, chat: chatIn(projectId), harness: 'claude' },
  });

const askFacts = (projectId: string): ReturnType<typeof ask> =>
  ask({ action: 'owner.bots.toolFacts', chat: chatIn(projectId) });

describe("core-daemon's questions about a Bot turn", () => {
  beforeEach(() => {
    mockBotsOn = false;
    mockReadBotToolFacts.mockReset().mockResolvedValue(FACTS);
    provideDaemonBotTurnOwner({
      context: () => Promise.resolve(CONTEXT),
      join: () => Promise.resolve({ joinKey: 'join-1' }),
      session: () => Promise.resolve(),
    } as unknown as DaemonBotTurnOwner);
  });

  it('answers for the Orchestrator while Bots are off', async () => {
    expect(await askContext(ORCHESTRATOR)).toMatchObject({
      result: {
        status: 'owner',
        value: { kind: 'bots.turnContext', context: CONTEXT },
      },
    });
    expect(await askJoin(ORCHESTRATOR)).toMatchObject({
      result: { status: 'owner', value: { context: { joinKey: 'join-1' } } },
    });
    expect(await askFacts(ORCHESTRATOR)).toMatchObject({
      result: {
        status: 'owner',
        value: { kind: 'bots.toolFacts', facts: FACTS },
      },
    });
  });

  it('refuses for every other Bot while Bots are off, and answers once they are on', async () => {
    for (const asks of [askContext, askJoin, askFacts])
      expect(await asks(OTHER_BOT)).toMatchObject({
        result: { status: 'failure' },
      });
    expect(mockReadBotToolFacts).not.toHaveBeenCalled();
    mockBotsOn = true;
    for (const asks of [askContext, askJoin, askFacts])
      expect(await asks(OTHER_BOT)).toMatchObject({
        result: { status: 'owner' },
      });
  });
});
