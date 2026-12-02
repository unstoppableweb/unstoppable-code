/** @jest-environment jsdom */

// A custom Bot's page on a directly controlled computer (CAN-8412): it shows
// the Bot's Primary chat and sends to it, and keeps doing so on a page left
// open while the Primary changes many times. Each change re-reads the
// transcript, and the settled-read history keeps only recent reads.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import { BotRecordSchema } from '@canopy/protocol/canopy-core/core';
import { RemoteControlBotChat } from '../remote-control-bot-chat';
import type { RemoteControlCommandResult } from '../remote-control-panel-stub';
import { EMPTY_REMOTE_CONTROL_SHELL_STATE } from '../remote-control-types';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// The shared chat panel draws the transcript and composer; the Bot page
// decides whether it is loading, what it shows and where a send goes.
jest.mock('../remote-control-shared-chat-panel', () => {
  const actual = jest.requireActual('../remote-control-shared-chat-panel');
  return {
    ...actual,
    RemoteControlSharedChatPanel: (props: {
      readonly snapshotMessages: readonly { readonly text: string }[];
      readonly historyLoading?: boolean;
      readonly onSend?: (text: string, context: object) => void;
    }) => (
      <div>
        {props.historyLoading === true ? (
          <div data-testid="remote-control-chat-history-loading" />
        ) : (
          props.snapshotMessages.map((message, index) => (
            <p key={index}>{message.text}</p>
          ))
        )}
        <button
          type="button"
          data-testid="composer-send"
          disabled={props.onSend === undefined}
          onClick={() => props.onSend?.('Hi there', {})}
        >
          Send
        </button>
      </div>
    ),
  };
});

const BOT_ID = 'bot_01hzzzzzzzzzzzzzzzzzzzzzzz';
const bot = BotRecordSchema.parse({
  botId: BOT_ID,
  kind: 'custom',
  name: 'Helper',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: 'chat-1',
  primaryRevision: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  revision: 1,
  deletedAt: null,
});

/** A paired computer serving the Bot's chats; `change` reports a new reply. */
function fakeComputer(): {
  readonly client: CanopyClient;
  readonly historyReads: () => number;
  readonly change: () => void;
} {
  let version = 1;
  let historyReads = 0;
  const listeners = new Map<string, Set<() => void>>();
  const client = {
    capabilities: { appAdvisorChats: true },
    query: async (operation: string): Promise<unknown> => {
      if (operation === 'appAdvisor.chats') {
        return {
          chats: [
            {
              localId: 'chat-1',
              chatId: 'chat-1',
              title: 'Primary',
              role: 'primary',
              workEntryId: 'we-1',
              messageCount: version,
              lastMessageAt: new Date(
                1_700_000_000_000 + version,
              ).toISOString(),
            },
          ],
        };
      }
      historyReads += 1;
      return {
        messages: [
          {
            messageId: 'm-1',
            chatId: 'chat-1',
            role: 'assistant',
            status: 'complete',
            text: 'Hello from the Bot',
            createdAtMs: 1_700_000_000_000,
          },
        ],
      };
    },
    subscribe: (event: string, listener: () => void): (() => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return (): void => {
        set.delete(listener);
      };
    },
  };
  return {
    client: client as unknown as CanopyClient,
    historyReads: () => historyReads,
    change: (): void => {
      version += 1;
      for (const listener of listeners.get('appAdvisor.changed') ?? []) {
        listener();
      }
    },
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

function expectPrimaryChatShown(container: HTMLElement): void {
  expect(container.textContent).toContain('Hello from the Bot');
  expect(
    container.querySelector(
      '[data-testid="remote-control-chat-history-loading"]',
    ),
  ).toBeNull();
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("keeps a custom Bot's Primary chat and composer after more than 100 transcript reads", async () => {
  const computer = fakeComputer();
  const onSendCommand = jest.fn(
    async (): Promise<RemoteControlCommandResult> => ({
      commandId: 'send-1',
      queuedWhileReconnecting: false,
      ok: true,
    }),
  );
  act(() => {
    root.render(
      <CanopyClientProvider client={computer.client}>
        <RemoteControlBotChat
          bot={bot}
          client={computer.client}
          state={EMPTY_REMOTE_CONTROL_SHELL_STATE}
          sessionId=""
          visibleStatus="active"
          commandsDisabled={false}
          onSendCommand={onSendCommand}
          onClose={(): void => undefined}
          onOpenBotsList={(): void => undefined}
        />
      </CanopyClientProvider>,
    );
  });
  await settle();
  expectPrimaryChatShown(container);

  for (let i = 0; i < 110; i += 1) {
    computer.change();
    await settle();
  }

  expectPrimaryChatShown(container);
  expect(computer.historyReads()).toBeGreaterThan(100);
  const send = container.querySelector<HTMLButtonElement>(
    '[data-testid="composer-send"]',
  );
  expect(send?.disabled).toBe(false);
  act(() => send?.click());
  await settle();
  expect(onSendCommand).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'portal.app_advisor.send',
      payload: expect.objectContaining({ botId: BOT_ID, chatId: 'chat-1' }),
    }),
  );
});
