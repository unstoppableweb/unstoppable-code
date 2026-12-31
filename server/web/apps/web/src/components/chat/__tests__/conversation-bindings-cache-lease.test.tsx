/** @jest-environment jsdom */
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { ConversationV2Persistence } from '@/lib/cloud-client/persistence/conversation-v2-persistence';
import type { createConversationHostBindingResource as CreateResource } from '@/lib/cloud-client/session-v2/host-binding';
import type { ConversationQueueRoute } from '@/lib/cloud-client/session-v2/store';

type ResourceOptions = Parameters<typeof CreateResource>[0];

const events: string[] = [];
const resources: {
  readonly webCore: boolean;
  opened: boolean;
  disposals: number;
}[] = [];
const threadListeners = new Set<unknown>();

jest.mock('@/lib/cloud-client/persistence/conversation-v2-persistence', () => {
  const actual = jest.requireActual<
    typeof import('@/lib/cloud-client/persistence/conversation-v2-persistence')
  >('@/lib/cloud-client/persistence/conversation-v2-persistence');
  return {
    ...actual,
    createConversationV2Persistence: (): ConversationV2Persistence => {
      events.push('database opened');
      return {
        get: async () => null,
        put: async (record) => record,
        activateAccountGeneration: async () => {
          events.push('activated');
        },
        uncached: () => false,
        revokeAccount: async () => undefined,
        close: () => {
          events.push('database closed');
        },
      };
    },
  };
});
jest.mock('@/lib/cloud-client/session-v2/host-binding', () => ({
  createConversationHostBindingResource: (options: ResourceOptions) => {
    const built = {
      webCore: options.webCoreSession !== undefined,
      opened: false,
      disposals: 0,
    };
    resources.push(built);
    const stops: (() => void)[] = [];
    return {
      open: async () => {
        built.opened = true;
        const session = options.webCoreSession;
        if (session !== undefined && stops.length === 0)
          stops.push(
            session.observe(() => undefined),
            session.notFound?.(() => undefined) ?? (() => undefined),
          );
        await options.persistence.activateAccountGeneration(
          options.identity.accountKey,
          options.identity.authGeneration,
        );
      },
      close: () => undefined,
      getSnapshot: () => ({}),
      subscribe: () => () => undefined,
      subscribeSideEffects: () => () => undefined,
      applyAgentTasks: () => undefined,
      dispose: () => {
        built.disposals += 1;
        for (const stop of stops.splice(0)) stop();
        options.persistence.close();
      },
    };
  },
}));
jest.mock('@/lib/web-core-client/cloud-chat-threads', () => {
  const observe = (_chatKey: string, listener: unknown) => {
    threadListeners.add(listener);
    return () => threadListeners.delete(listener);
  };
  return {
    ...jest.requireActual<
      typeof import('@/lib/web-core-client/cloud-chat-threads')
    >('@/lib/web-core-client/cloud-chat-threads'),
    observeWebCoreCloudChatSession: observe,
    observeWebCoreCloudChatNotFound: observe,
  };
});
jest.mock('../web-core-cloud-chat-thread', () => ({
  ...jest.requireActual<typeof import('../web-core-cloud-chat-thread')>(
    '../web-core-cloud-chat-thread',
  ),
  KeptWebCoreCloudChatThread: () => null,
}));
jest.mock('@/lib/cloud-client/conversation-v2-account-lifecycle', () => ({
  conversationV2AccountLifecycle: { register: () => () => undefined },
}));
jest.mock('@/lib/cloud-client/agent-tasks/cloud-agent-task-reconciler', () => ({
  cloudAgentTaskReconciler: {
    registerSink: () => () => undefined,
    request: () => undefined,
  },
}));
jest.mock('@canopy/app-state/conversation', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const react = require('react') as typeof import('react');
  return {
    useConversationHostBinding: (resource: {
      open(): Promise<void>;
      close(): void;
    }) => {
      react.useEffect(() => {
        void resource.open().catch((error: unknown) => {
          events.push(`open failed: ${String(error)}`);
        });
        return () => resource.close();
      }, [resource]);
      return { attachment: 'detached' };
    },
    createConversationHostClientBridge: () => ({
      apply: () => undefined,
      reset: () => undefined,
    }),
  };
});

// eslint-disable-next-line import/first
import { CloudConversationBindings } from '../cloud-conversation-bindings';
// eslint-disable-next-line import/first
import {
  WebCoreCloudChatsContext,
  type WebCoreCloudChats,
} from '../web-core-cloud-chat-thread';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const identity = (chat: string) => ({
  accountKey: 'acct',
  authGeneration: 'g1',
  localChatId: `cloud:${chat}`,
  externalChatId: chat,
  workspaceLocalId: 'cloud:ws',
  worktreeLocalId: 'cloud:wt',
  sharedRecipient: false,
});

const QUEUE_ROUTE: ConversationQueueRoute = {
  send: () => Promise.reject(new Error('No send here')),
  command: () => Promise.reject(new Error('No command here')),
  editHold: () => Promise.reject(new Error('No hold here')),
  releaseHold: () => Promise.resolve(),
};

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("the page's conversation cache lease (CAN-6863)", () => {
  beforeEach(() => {
    events.length = 0;
    resources.length = 0;
    threadListeners.clear();
  });

  it('closes the database once the last binding unmounts, under Strict Mode', async () => {
    const root = createRoot(document.createElement('div'));
    const noop = (): undefined => undefined;
    const continueSession = (): Promise<void> => Promise.resolve();
    await act(async () => {
      root.render(
        <StrictMode>
          <CloudConversationBindings
            bindings={[identity('chat-1'), identity('chat-2')]}
            queueRoute={QUEUE_ROUTE}
            client={null}
            userMessageIdFor={noop}
            onSnapshot={noop}
            onRemove={noop}
            onSideEffect={noop}
            onTurnAccepted={noop}
            onContinueSession={continueSession}
            onTranscriptReplaced={noop}
            onOpenError={noop}
          />
        </StrictMode>,
      );
      await flush();
    });
    expect(events).toEqual(['database opened', 'activated']);
    await act(async () => {
      root.unmount();
      await flush();
    });
    expect(events).toEqual(['database opened', 'activated', 'database closed']);
  });

  it("disposes a recipient's binding the web core stops serving, and keeps the cache for its replacement (CAN-6924)", async () => {
    const root = createRoot(document.createElement('div'));
    const noop = (): undefined => undefined;
    const continueSession = (): Promise<void> => Promise.resolve();
    const chats = (served: boolean): WebCoreCloudChats => ({
      connection: {} as WebCoreCloudChats['connection'],
      scopeFor: () =>
        served
          ? { workspaceId: 'ws', worktreeId: 'wt', recipient: true }
          : null,
    });
    const render = (served: boolean) =>
      root.render(
        <StrictMode>
          <WebCoreCloudChatsContext.Provider value={chats(served)}>
            <CloudConversationBindings
              bindings={[{ ...identity('chat-1'), sharedRecipient: true }]}
              bindFromWebCoreThreads
              queueRoute={QUEUE_ROUTE}
              client={null}
              userMessageIdFor={noop}
              onSnapshot={noop}
              onRemove={noop}
              onSideEffect={noop}
              onTurnAccepted={noop}
              onContinueSession={continueSession}
              onTranscriptReplaced={noop}
              onOpenError={noop}
            />
          </WebCoreCloudChatsContext.Provider>
        </StrictMode>,
      );
    await act(async () => {
      render(true);
      await flush();
    });
    expect(threadListeners.size).toBe(2);
    await act(async () => {
      render(false);
      await flush();
    });
    expect(threadListeners.size).toBe(0);
    const opened = () => resources.filter((r) => r.opened);
    expect(opened().map((r) => [r.webCore, r.disposals])).toEqual([
      [true, 1],
      [false, 0],
    ]);
    expect(events).toEqual(['database opened', 'activated']);
    await act(async () => {
      root.unmount();
      await flush();
    });
    expect(opened().map((r) => r.disposals)).toEqual([1, 1]);
    expect(events).toEqual(['database opened', 'activated', 'database closed']);
  });
});
