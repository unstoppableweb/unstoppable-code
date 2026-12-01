/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { createConversationHostBindingResource as CreateResource } from '@/lib/cloud-client/session-v2/host-binding';

// With `canopy-web-core-client` on, a background chat bound only to learn its
// protocol stops at a v2 discovery answer, with no snapshot fetch (CAN-6092).
// Its binding moves from discovery-only to full in place: rebuilding it would
// reject the chat's binding waiters, or close a full binding mid-start.

type ResourceOptions = Parameters<typeof CreateResource>[0];

const created: string[] = [];
const disposed: string[] = [];
const opened: string[] = [];
let lastOptions: ResourceOptions | undefined;

jest.mock('@/lib/cloud-client/session-v2/host-binding', () => ({
  createConversationHostBindingResource: (options: ResourceOptions) => {
    lastOptions = options;
    created.push(options.identity.localChatId);
    return {
      open: () => {
        opened.push(options.identity.localChatId);
        return Promise.resolve();
      },
      subscribeSideEffects: () => () => undefined,
      applyAgentTasks: () => undefined,
      dispose: () => disposed.push(options.identity.localChatId),
    };
  },
}));
jest.mock('@/lib/cloud-client/persistence/conversation-v2-persistence', () => ({
  createConversationV2Persistence: () => ({}),
  pageSharedConversationV2Persistence: () => ({
    lease: () => ({ acquire: () => undefined }),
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
let bindingView: unknown = { attachment: 'detached' };
jest.mock('@canopy/app-state', () => ({
  ...jest.requireActual('@canopy/app-state'),
  useChatStoreApi: () => null,
}));
jest.mock('@canopy/app-state/conversation', () => ({
  useConversationHostBinding: () => bindingView,
  createConversationHostClientBridge: () => ({
    apply: () => undefined,
    reset: () => undefined,
  }),
}));

/* eslint-disable import/first */
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { CloudConversationBindings } from '../cloud-conversation-bindings';
import { WebCoreCloudChatsContext } from '../web-core-cloud-chat-thread';
/* eslint-enable import/first */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const IDENTITY = {
  accountKey: 'acct',
  authGeneration: 'g1',
  localChatId: 'cloud:chat-1',
  externalChatId: 'chat-1',
  workspaceLocalId: 'cloud:ws',
  worktreeLocalId: 'cloud:wt',
  sharedRecipient: false,
};

describe('discovery-only background bindings (CAN-6092)', () => {
  it('moves a chat between discovery-only and full on one resource, and only one way', async () => {
    const root = createRoot(document.createElement('div'));
    const removed: string[] = [];
    // Stable, as the hook's callbacks are: a changed one rebuilds the resource.
    const noop = (): undefined => undefined;
    const onRemove = (chatId: string): void => {
      removed.push(chatId);
    };
    const continueSession = (): Promise<void> => Promise.resolve();
    const render = async (discoveryOnly: string[]): Promise<void> =>
      act(async () => {
        root.render(
          <CloudConversationBindings
            bindings={[IDENTITY]}
            discoveryOnlyChatIds={new Set(discoveryOnly)}
            onDiscoveredV2={noop}
            client={null}
            userMessageIdFor={noop}
            onSnapshot={noop}
            onRemove={onRemove}
            onSideEffect={noop}
            onTurnAccepted={noop}
            onContinueSession={continueSession}
            onTranscriptReplaced={noop}
            onOpenError={noop}
          />,
        );
        await Promise.resolve();
      });

    await render(['cloud:chat-1']); // a background chat of unknown protocol
    expect(lastOptions?.discoveryOnlyIfV2?.()).toBe(true);
    lastOptions?.onDiscoveredV2?.(); // discovery answered v2: it stopped
    await render([]); // opened, or a command awaits its binding
    expect(lastOptions?.discoveryOnlyIfV2?.()).toBe(false);
    expect(opened).toEqual(['cloud:chat-1']); // reopened, now in full
    await render(['cloud:chat-1']); // left the open set again
    expect(lastOptions?.discoveryOnlyIfV2?.()).toBe(false);

    expect(created).toEqual(['cloud:chat-1']);
    expect(removed).toEqual([]);
    expect(disposed).toEqual([]);
    await act(async () => root.unmount());
  });

  // CAN-6744: the listing names each chat's protocol. A background row binds
  // a listed v1 as listed; a chat open when it binds confirms one by
  // discovery. A listed v2 always binds as listed, and its reads confirm it.
  it('passes a listed v1 session only to a background row, and a listed v2 to every chat', async () => {
    const noop = (): undefined => undefined;
    const continueSession = (): Promise<void> => Promise.resolve();
    const listedOf = async (
      protocolVersion: 1 | 2,
      background: boolean,
    ): Promise<unknown> => {
      const root = createRoot(document.createElement('div'));
      await act(async () => {
        root.render(
          <CloudConversationBindings
            bindings={[
              {
                ...IDENTITY,
                listedSession: { sessionId: 'session-1', protocolVersion },
              },
            ]}
            backgroundChatIds={new Set(background ? ['cloud:chat-1'] : [])}
            client={null}
            userMessageIdFor={noop}
            onSnapshot={noop}
            onRemove={noop}
            onSideEffect={noop}
            onTurnAccepted={noop}
            onContinueSession={continueSession}
            onTranscriptReplaced={noop}
            onOpenError={noop}
          />,
        );
        await Promise.resolve();
      });
      const listed = lastOptions?.listedSession?.();
      await act(async () => root.unmount());
      return listed;
    };
    expect(await listedOf(1, true)).toEqual({
      sessionId: 'session-1',
      protocolVersion: 1,
    });
    expect(await listedOf(1, false)).toBeUndefined();
    for (const background of [true, false])
      expect(await listedOf(2, background)).toEqual({
        sessionId: 'session-1',
        protocolVersion: 2,
      });
  });

  // CAN-7248: offline, a v2 chat's continuation is refused as its sends are,
  // and posts no /fork; online, or for a chat shared with the viewer, it goes.
  it('refuses a v2 continuation while the web core is offline', async () => {
    bindingView = { attachment: 'detached', binding: { protocolVersion: 2 } };
    let snapshot = { state: 'offline', generation: 1, error: null };
    const listeners = new Set<() => void>();
    // The fake implements only what a binding reads.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    const connection = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as WebCoreConnection;
    const forks: string[] = [];
    const noop = (): undefined => undefined;
    // Like the page's continuation: queued behind the chat's earlier
    // operations, it checks offline as it runs, just before the /fork POST.
    let queued = Promise.resolve();
    const continueSession = async (
      chatId: string,
      _source: string,
      _before: () => Promise<void>,
      offline?: () => boolean,
    ): Promise<void> => {
      await queued;
      if (offline?.() === true)
        throw new Error("Cloud chats are offline. Your message wasn't sent.");
      forks.push(chatId);
    };
    const continueOf = async (
      shared: boolean,
      whileQueued?: () => void,
    ): Promise<unknown> => {
      const root = createRoot(document.createElement('div'));
      await act(async () => {
        root.render(
          <WebCoreCloudChatsContext.Provider
            value={{ connection, scopeFor: () => null }}
          >
            <CloudConversationBindings
              bindings={[{ ...IDENTITY, sharedRecipient: shared }]}
              bindFromWebCoreThreads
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
          </WebCoreCloudChatsContext.Provider>,
        );
        await Promise.resolve();
      });
      let release = (): void => {};
      if (whileQueued !== undefined)
        queued = new Promise((resolve) => {
          release = resolve;
        });
      const pending = lastOptions
        ?.continueSession?.('session-1', () => Promise.resolve())
        .then(
          () => 'continued',
          (error: unknown) => (error instanceof Error ? error.message : error),
        );
      whileQueued?.();
      release();
      const outcome = await pending;
      queued = Promise.resolve();
      await act(async () => root.unmount());
      return outcome;
    };
    expect(await continueOf(false)).toBe(
      "Cloud chats are offline. Your message wasn't sent.",
    );
    expect(forks).toEqual([]);
    expect(await continueOf(true)).toBe('continued');
    snapshot = { ...snapshot, state: 'online' };
    expect(await continueOf(false)).toBe('continued');
    expect(forks).toEqual(['cloud:chat-1', 'cloud:chat-1']);
    // Queued while online, it runs after the connection went offline.
    expect(
      await continueOf(false, () => {
        snapshot = { ...snapshot, state: 'offline' };
      }),
    ).toBe("Cloud chats are offline. Your message wasn't sent.");
    expect(forks).toEqual(['cloud:chat-1', 'cloud:chat-1']);
    bindingView = { attachment: 'detached' };
  });

  describe('the binding resource', () => {
    const { createConversationHostBindingResource } = jest.requireActual<{
      createConversationHostBindingResource: typeof CreateResource;
    }>('@/lib/cloud-client/session-v2/host-binding');

    function resourceFor(
      protocolVersion: 1 | 2,
      discoveryOnly: { value: boolean } | undefined,
    ): {
      readonly resource: ReturnType<typeof CreateResource>;
      readonly started: string[];
      readonly discoveredV2: number[];
    } {
      const started: string[] = [];
      const discoveredV2: number[] = [];
      const adapter = (name: string) => () => ({
        protocolVersion,
        start: async () => {
          started.push(name);
        },
        observeTranscriptMessageIds: (ids: ReadonlySet<string>) => {
          started.push(`${name} observed ${[...ids].join(',')}`);
        },
        getSnapshot: () => ({ hostStatus: 'ready' }),
        subscribe: () => () => undefined,
        getDraft: () => '',
        setDraft: () => undefined,
        dispose: () => undefined,
        quarantinedForHandover: () => [],
      });
      const options = {
        identity: IDENTITY,
        persistence: {
          activateAccountGeneration: async () => undefined,
          close: () => undefined,
        },
        legacyAdapter: adapter('v1'),
        conversationV2Adapter: adapter('v2'),
        createTransport: () => ({
          discover: async (
            _chatId: string,
            beforeBind?: (metadata: unknown) => Promise<void>,
          ) => {
            await beforeBind?.({ sessionId: 'session-1', protocolVersion });
            return { chatId: 'chat-1', protocolVersion, bindingGeneration: 1 };
          },
          invalidate: () => undefined,
        }),
        ...(discoveryOnly === undefined
          ? {}
          : {
              discoveryOnlyIfV2: () => discoveryOnly.value,
              onDiscoveredV2: () => discoveredV2.push(1),
            }),
      };
      // The fakes implement only what an open uses.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const resource = createConversationHostBindingResource(
        options as unknown as ResourceOptions,
      );
      return { resource, started, discoveredV2 };
    }

    it('stops a v2 chat at discovery, then opens it in full once it is no longer discovery-only', async () => {
      const discoveryOnly = { value: true };
      const { resource, started, discoveredV2 } = resourceFor(2, discoveryOnly);
      await resource.open();
      expect(started).toEqual([]); // no adapter, no snapshot fetch
      expect(discoveredV2).toHaveLength(1);
      expect(resource.getSnapshot().hostStatus).toBe('closed');
      discoveryOnly.value = false;
      await resource.open();
      expect(started).toEqual(['v2']);
    });

    it('hands transcript ids seen before discovery to the new adapter before it reads its cached outbox (CAN-6509)', async () => {
      const { resource, started } = resourceFor(2, { value: false });
      resource.observeTranscriptMessageIds?.(new Set(['message-1']));
      await resource.open();
      expect(started).toEqual(['v2 observed message-1', 'v2']);
    });

    it('opens a v1 chat as today, and a v2 chat with the flag off', async () => {
      const v1 = resourceFor(1, { value: true });
      await v1.resource.open();
      expect(v1.started).toEqual(['v1']);
      expect(v1.discoveredV2).toHaveLength(0);
      const flagOff = resourceFor(2, undefined);
      await flagOff.resource.open();
      expect(flagOff.started).toEqual(['v2']);
    });
  });
});
