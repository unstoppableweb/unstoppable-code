/** @jest-environment jsdom */
/**
 * The shared chat panel that web Remote Control renders for a paired
 * computer's chat (`RemoteControlSharedChatPanel`): a queued row's Steer, Run now or Cancel that the host refuses shows
 * the refusal's text as the queue's notice, as a refused edit does
 * (CAN-8532). Before, the panel dropped the rejection unhandled.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { useChatStoreApi } from '@canopy/app-state';
import type { RemoteControlQueuedMessage } from '@canopy/protocol/remote-control/shell';
import { ChatPanel } from '@canopy/ui-app';

const CHAT_ID = 'chat-1';
/** Each queue command's refusal names it, so each notice is told apart. */
const refusal = (command: string): string =>
  `The queued message changed (${command}). Refresh and try again.`;

const queued = (id: string, text: string): RemoteControlQueuedMessage => ({
  id,
  text,
  origin: 'portal',
  enqueuedAtMs: 1,
  canSteer: true,
});

let container: HTMLDivElement;
let root: Root;
const commands: Array<[string, unknown]> = [];

function fakeClient(): CanopyClient {
  const client = {
    command: (name: string, args: unknown): Promise<unknown> => {
      commands.push([name, args]);
      return name.startsWith('chat.queue.')
        ? Promise.reject(new Error(refusal(name)))
        : Promise.resolve(undefined);
    },
    query: (): Promise<unknown> => Promise.resolve(undefined),
    subscribe: (): (() => void) => () => undefined,
  };
  return new Proxy(client, {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : (): Promise<undefined> => Promise.resolve(undefined),
  }) as unknown as CanopyClient;
}

/** A running turn with two queued rows, as the host reports them. */
function Seed(): null {
  const store = useChatStoreApi();
  store.getState().hydrate(CHAT_ID, [], {
    route: {
      scope: 'worktree',
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
    },
    turnActive: true,
    queuedMessages: [
      queued('row-1', 'First queued'),
      queued('row-2', 'Second queued'),
    ],
    steeringCapabilities: {
      provider: 'claude',
      generation: 'g-1',
      steer: true,
      withdraw: true,
      interrupt: true,
    },
  });
  return null;
}

function Panel(): JSX.Element {
  return (
    <CanopyClientProvider client={fakeClient()}>
      <Seed />
      <ChatPanel chatId={CHAT_ID} queueActionsEnabled />
    </CanopyClientProvider>
  );
}

beforeEach(() => {
  commands.length = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

it("shows the host's refusal of a queued row's cancel, steer or Run now as the queue's notice (CAN-8532)", async () => {
  act(() => root.render(<Panel />));
  await settle();
  const buttons = (testId: string): HTMLElement[] =>
    Array.from(
      container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
    );
  for (const [testId, command] of [
    ['queued-message-cancel', 'chat.queue.cancel'],
    ['queued-message-steer', 'chat.queue.steer'],
    ['queued-message-interrupt', 'chat.queue.force'],
  ] as const) {
    expect(buttons(testId).length).toBeGreaterThan(0);
    act(() => buttons(testId)[0]?.click());
    await settle();
    expect(commands).toContainEqual([
      command,
      {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: CHAT_ID,
        entryId: 'row-1',
      },
    ]);
    expect(container.textContent).toContain(refusal(command));
  }
});
