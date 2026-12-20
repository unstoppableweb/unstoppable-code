/** @jest-environment jsdom */
/**
 * The shared chat panel that web Remote Control renders for a paired
 * computer's chat (`RemoteControlSharedChatPanel`): a queued row's Steer, Run now or Cancel that the host refuses shows
 * the refusal's text as the queue's notice, as a refused edit does
 * (CAN-8532). Before, the panel dropped the rejection unhandled.
 */
import { act, useEffect, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { useChatStoreApi } from '@canopy/app-state';
import type {
  RemoteControlProviderUsageProjection,
  RemoteControlQueuedMessage,
} from '@canopy/protocol/remote-control/shell';
import { ChatPanel } from '@canopy/ui-app';
import { ProviderQuotaPanel } from '@canopy/ui-app/provider-quotas';
import {
  useDirectProviderUsage,
  type DirectProviderUsageControls,
} from '@/components/chat/use-direct-provider-usage';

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

// The same web Remote Control panel's Usage tab (CAN-9909): a manual Refresh
// that fails after a host cutover is not ignored just because a load that
// began before the cutover applied the retired account meanwhile. It drops
// in-flight loads and reads `providerUsage.get` again, and that read's
// failure clears the retired projection, since usage gets no host push.
it('re-verifies usage when a Refresh fails after a pre-cutover load applied, and clears it when that read fails (CAN-9909)', async () => {
  const usage = (
    updatedAt: string,
    label: string,
  ): RemoteControlProviderUsageProjection => ({
    updatedAt,
    providers: [
      {
        provider: 'codex',
        windows: [],
        accounts: [{ label }],
      } as unknown as RemoteControlProviderUsageProjection['providers'][number],
    ],
  });
  const reads: Array<{
    resolve: (projection: RemoteControlProviderUsageProjection) => void;
    reject: (error: unknown) => void;
  }> = [];
  const child = {
    query: (name: string): Promise<unknown> => {
      expect(name).toBe('providerUsage.get');
      const read =
        Promise.withResolvers<RemoteControlProviderUsageProjection>();
      reads.push(read);
      return read.promise;
    },
  } as unknown as CanopyClient;
  type Usage = DirectProviderUsageControls & {
    readonly projection: RemoteControlProviderUsageProjection | undefined;
  };
  const latest: { current: Usage | null } = { current: null };
  function Probe({ sinkRef }: { readonly sinkRef: typeof latest }): null {
    const value = useDirectProviderUsage({ child, open: true, epoch: 1 });
    useEffect(() => {
      sinkRef.current = value;
    });
    return null;
  }
  const controls = (): Usage => {
    if (!latest.current) throw new Error('hook not rendered');
    return latest.current;
  };
  act(() => root.render(<Probe sinkRef={latest} />));
  await settle();
  expect(reads).toHaveLength(1);
  reads[0]?.resolve(usage('2026-12-18T10:00:00.000Z', 'retired@example.com'));
  await settle();
  expect(controls().projection?.updatedAt).toBe('2026-12-18T10:00:00.000Z');

  // Refresh starts; a load that began before the cutover is in flight.
  const refreshStartedAt = controls().beginRefresh();
  act(() => controls().load());
  await settle();
  expect(reads).toHaveLength(2);
  reads[1]?.resolve(usage('2026-12-18T10:01:00.000Z', 'retired@example.com'));
  await settle();
  expect(controls().projection?.updatedAt).toBe('2026-12-18T10:01:00.000Z');

  // A sibling refresh fails after the cutover: usage is read again.
  act(() =>
    controls().handleRefreshFailure(
      new Error('The account changed.'),
      refreshStartedAt,
    ),
  );
  await settle();
  expect(reads).toHaveLength(3);
  reads[2]?.reject(new Error('Usage is not available for this account.'));
  await settle();
  expect(controls().projection).toBeUndefined();
});

// The Usage tab once a failed read cleared its usage (CAN-9909): Refresh stays,
// so the open panel reads again after the host recovers instead of staying
// unavailable until it is closed and reopened.
it('keeps Refresh on the Usage tab after failed reads cleared the usage, and Refresh reads again (CAN-9909)', async () => {
  const load = jest.fn();
  const capabilities = { providerQuotas: true };
  const base = {
    capabilities,
    capabilitiesFor: (): typeof capabilities => capabilities,
    query: (): Promise<unknown> => Promise.resolve(undefined),
    command: (): Promise<unknown> => Promise.resolve(undefined),
    subscribe: (): (() => void) => () => undefined,
  };
  const client = new Proxy(base, {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : (): Promise<undefined> => Promise.resolve(undefined),
  }) as unknown as CanopyClient;
  act(() =>
    root.render(
      <CanopyClientProvider client={client}>
        <ProviderQuotaPanel
          workspaceLocalId="project"
          isVisible
          projection={undefined}
          onVisible={load}
        />
      </CanopyClientProvider>,
    ),
  );
  await settle();
  expect(load).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain(
    'Usage is not available from this desktop yet.',
  );
  const refresh = container.querySelector<HTMLElement>(
    '[data-testid="usage-refresh"]',
  );
  expect(refresh).not.toBeNull();
  act(() => refresh?.click());
  await settle();
  expect(load).toHaveBeenCalledTimes(2);
});
