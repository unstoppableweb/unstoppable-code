/** @jest-environment jsdom */
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { ConversationV2Persistence } from '@/lib/cloud-client/persistence/conversation-v2-persistence';
import type { createConversationHostBindingResource as CreateResource } from '@/lib/cloud-client/session-v2/host-binding';

// CAN-6863: the page's chat bindings share one conversation cache. A binding
// takes its lease in a commit-phase effect, never during render, so Strict
// Mode's second render or a render React drops leaves no lease behind, and
// the database closes once the last binding is disposed. The binding uses
// the cache only after it has taken its lease.

type ResourceOptions = Parameters<typeof CreateResource>[0];

const events: string[] = [];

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
// As the real resource does: open activates through the cache, dispose
// closes its lease.
jest.mock('@/lib/cloud-client/session-v2/host-binding', () => ({
  createConversationHostBindingResource: (options: ResourceOptions) => ({
    open: async () => {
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
    dispose: () => options.persistence.close(),
  }),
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
    // As the real hook does: open after commit, close on cleanup.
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

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("the page's conversation cache lease (CAN-6863)", () => {
  beforeEach(() => {
    events.length = 0;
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
    // Every open used a taken lease on the one database, activated once.
    expect(events).toEqual(['database opened', 'activated']);
    await act(async () => {
      root.unmount();
      await flush();
    });
    expect(events).toEqual(['database opened', 'activated', 'database closed']);
  });
});
