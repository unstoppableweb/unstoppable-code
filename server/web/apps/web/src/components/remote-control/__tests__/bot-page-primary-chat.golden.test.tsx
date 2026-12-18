/** @jest-environment jsdom */

// A custom Bot's page on a directly controlled computer (CAN-8412): it shows
// the Bot's Primary chat and sends to it, and keeps doing so on a page left
// open while the Primary changes many times. Each change re-reads the
// transcript, and the settled-read history keeps only recent reads.

import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BotsClient,
  BotTriggersRead,
  CanopyClient,
} from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import { BotRecordSchema } from '@canopy/protocol/canopy-core/core';
import {
  useBotsSidebarActions,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import {
  BotSidebarRow,
  BotsSidebarSection,
  botRowMenuItems,
  type BotRowStatus,
  type BotsSidebarSuggestions,
  ReadOnlyBotSettingsDialog,
} from '@canopy/ui-app/bots';
import { WebBotTriggersTab } from '@/components/bots/web-bot-triggers-tab';
import {
  useWebSuggestedBots,
  type WebSuggestedBotsInput,
} from '@/components/bots/use-web-suggested-bots';
import {
  WEB_CORE_CLIENT_DEFINITIONS,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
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

type SuggestedRow = { readonly botId: string; readonly name: string };

/** A paired computer that holds each suggested Bots read until answered. */
function suggestingComputer(): {
  readonly bots: BotsClient;
  readonly reads: {
    readonly request: unknown;
    readonly answer: (rows: readonly SuggestedRow[] | null) => Promise<void>;
  }[];
  readonly cue: () => void;
} {
  const reads: ReturnType<typeof suggestingComputer>['reads'] = [];
  const listeners = new Set<() => void>();
  const bots: Pick<BotsClient, 'suggestedBots' | 'subscribe'> = {
    suggestedBots: (request) =>
      new Promise((resolve) => {
        reads.push({
          request,
          answer: (rows) =>
            act(async () => {
              // A new object per reply, as a decoded one is.
              resolve(rows === null ? null : rows.map((row) => ({ ...row })));
            }),
        });
      }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    bots: bots as BotsClient,
    reads,
    cue: () => act(() => listeners.forEach((listener) => listener())),
  };
}

it("shows the organization's suggested Bots only for the account, organization and computer that answered (CAN-9877)", async () => {
  const docs = { botId: '00000000-0000-4000-8000-00000000e003', name: 'Docs' };
  const notes = {
    botId: '00000000-0000-4000-8000-00000000e002',
    name: 'Notes',
  };
  const acme = { id: 'org-1', name: 'Acme' };
  const first = suggestingComputer();
  const second = suggestingComputer();
  const opened: string[] = [];
  const hides: { method: string; params: unknown }[] = [];
  let hideAnswer: () => Promise<unknown> = () =>
    Promise.resolve({ ok: true, value: {} });
  const webCore = {
    subscribe: () => () => undefined,
    serves: (method: string) => method === 'core.catalog.suggestedBots.hide',
    invoker: {
      request: (method: string, params: unknown) => {
        // As the real client: it sends only what its own table lists, in
        // the operation's shape.
        const definition = WEB_CORE_CLIENT_DEFINITIONS.instructions[method];
        if (definition === undefined)
          return Promise.reject(new Error(`not in the client: ${method}`));
        definition.params.parse(params);
        hides.push({ method, params });
        return hideAnswer();
      },
    },
  } as unknown as WebCoreConnection;
  let shown: BotsSidebarSuggestions | undefined;
  function Probe(props: WebSuggestedBotsInput): null {
    shown = useWebSuggestedBots(props);
    return null;
  }
  let props: WebSuggestedBotsInput = {
    enabled: true,
    bots: first.bots,
    accountId: 'account-1',
    organization: acme,
    webCore,
    openPath: (path) => opened.push(path),
  };
  const render = (change: Partial<WebSuggestedBotsInput> = {}): void => {
    props = { ...props, ...change };
    act(() => root.render(<Probe {...props} />));
  };
  const names = (): string[] | undefined => shown?.bots.map((bot) => bot.name);

  render();
  expect(first.reads[0].request).toEqual({
    organizationId: 'org-1',
    expectedAccountId: 'account-1',
  });
  expect(shown).toBeUndefined();
  // The Bot is added while the list loads: the older answer never shows.
  first.cue();
  await first.reads[0].answer([docs, notes]);
  expect(shown).toBeUndefined();
  await first.reads[1].answer([docs]);
  expect(names()).toEqual(['Docs']);
  expect(shown?.organizationName).toBe('Acme');
  shown?.onTurnOn(docs.botId);
  expect(opened).toEqual([`/portal/bots/${docs.botId}`]);

  // Another organization: the rows go in the same render, and the answer
  // for the one left behind is dropped.
  first.cue();
  render({ organization: { id: 'org-2', name: 'Other' } });
  expect(shown).toBeUndefined();
  await first.reads[2].answer([docs]);
  expect(shown).toBeUndefined();
  await first.reads[3].answer([notes]);
  expect(names()).toEqual(['Notes']);
  // Another computer, then another account, then Personal, then Bots off.
  render({ bots: second.bots });
  expect(shown).toBeUndefined();
  await second.reads[0].answer([docs]);
  expect(names()).toEqual(['Docs']);
  render({ accountId: 'account-2' });
  expect(shown).toBeUndefined();
  render({ organization: null });
  render({ accountId: undefined, organization: acme });
  render({ accountId: 'account-1', enabled: false });
  expect(shown).toBeUndefined();
  expect(second.reads).toHaveLength(2);

  // Hide: the browser's own web core, then the list is read again.
  render({ enabled: true, bots: first.bots });
  await first.reads[4].answer([docs, notes]);
  hideAnswer = () => Promise.reject(new Error('lost'));
  await act(async () => shown?.onHide?.(docs.botId));
  expect(hides).toEqual([
    {
      method: 'core.catalog.suggestedBots.hide',
      params: {
        organizationId: 'org-1',
        botId: docs.botId,
        hidden: true,
        _meta: { idempotencyKey: expect.any(String) },
      },
    },
  ]);
  expect(shown?.hideStateFor?.(docs.botId)).toBe('failed');
  expect(names()).toEqual(['Docs', 'Notes']);
  // The lost Hide had committed: the read after it takes the row away.
  await first.reads[5].answer([notes]);
  expect(names()).toEqual(['Notes']);
  hideAnswer = () => Promise.resolve({ ok: true, value: {} });
  await act(async () => shown?.onHide?.(notes.botId));
  expect(shown).toBeUndefined();
  await first.reads[6].answer([docs]);
  expect(names()).toEqual(['Docs']);
  // The link drops while a read hangs: the newer read, which can't reach the
  // computer, takes the rows away, and the hung one never brings them back.
  first.cue();
  first.cue();
  await first.reads[8].answer(null);
  expect(shown).toBeUndefined();
  await first.reads[7].answer([docs]);
  expect(shown).toBeUndefined();
  // No web core that serves Hide: the row offers only Turn on.
  render({ webCore: null });
  first.cue();
  await first.reads[9].answer([docs]);
  expect(names()).toEqual(['Docs']);
  expect(shown?.onHide).toBeUndefined();
});

it('shows only the actions on a hovered or focused Bot row and keeps its status for assistive tech (CAN-10096)', () => {
  const actions: BotsSidebarActions = {
    writable: true,
    placementWritable: true,
    setPinnedToTop: () => undefined,
    hideFromSidebar: () => undefined,
    archive: null,
    showInSidebar: () => undefined,
    togglePin: () => undefined,
    unpinFromProject: () => undefined,
    pendingBotIds: new Set(),
  };
  const rowId = (suffix: string): string => `bot-row-${BOT_ID}${suffix}`;
  function renderRow(status: BotRowStatus): HTMLElement {
    act(() => {
      root.render(
        <BotSidebarRow
          bot={bot}
          selected={false}
          status={status}
          onOpenBot={() => undefined}
          testIdPrefix="bot-row-"
          touch={false}
          actions={actions}
          onOpenBotSettings={() => undefined}
        />,
      );
    });
    const slot = container.querySelector<HTMLElement>(
      `[data-testid="${rowId('-status-slot')}"]`,
    );
    if (slot === null) throw new Error('no status slot');
    return slot;
  }
  function expectYieldsToActions(slot: HTMLElement): void {
    // At rest the status shows; a hovered or focused row (fine pointer)
    // moves it to sr-only, out of sight but still announced, so only the
    // revealed Settings, Pin and ••• show.
    expect(slot.classList).not.toContain('hidden');
    expect(slot.classList).not.toContain('sr-only');
    expect(slot.classList).toContain(
      'pointer-fine:group-hover/sidebar-item:sr-only',
    );
    expect(slot.classList).toContain(
      'pointer-fine:group-focus-within/sidebar-item:sr-only',
    );
    const row = slot.closest<HTMLElement>('.group\\/sidebar-item');
    if (row === null) throw new Error('no row group');
    // The title keeps clear of the revealed buttons while the status is out
    // of the flow.
    const title = [...row.querySelectorAll('span')].find(
      (span) => span.textContent === 'Helper' && span.children.length === 0,
    );
    expect(title?.classList).toContain(
      'pointer-fine:group-hover/sidebar-item:pr-21.5',
    );
    expect(title?.classList).toContain(
      'pointer-fine:group-focus-within/sidebar-item:pr-21.5',
    );
    const buttons = [
      container.querySelector(`[data-testid="${rowId('-settings-button')}"]`),
      container.querySelector(`[data-testid="${rowId('-pin-button')}"]`),
      row.querySelector('button[aria-label="More actions"]'),
    ];
    for (const button of buttons) {
      // Its tooltip wrapper reveals it on the same hover or focus.
      expect(
        button?.closest(
          '[class*="group-hover/sidebar-item:opacity-100"][class*="group-focus-within/sidebar-item:opacity-100"]',
        ),
      ).not.toBeNull();
    }
  }

  const running = renderRow({ working: true });
  expect(
    running.querySelector(`[data-testid="${rowId('-thinking')}"]`),
  ).not.toBeNull();
  expect(
    running.querySelector('[role="img"]')?.getAttribute('aria-label'),
  ).toBeTruthy();
  expectYieldsToActions(running);

  const unread = renderRow({ hasUnread: true });
  const dot = unread.querySelector(`[data-testid="${rowId('-unread')}"]`);
  expect(dot?.getAttribute('aria-label')).toBe('Unread messages');
  // It opens no preview here, so it is no tab stop that would vanish.
  expect(dot?.hasAttribute('tabindex')).toBe(false);
  expectYieldsToActions(unread);
});

it("offers a web Bot row only what Remote Control serves, and keeps a pinned row's pin on hover (CAN-10099)", () => {
  // The web's Remote Control client serves Archive but no placement writes.
  const archived: string[] = [];
  const actions: BotsSidebarActions = {
    writable: true,
    placementWritable: false,
    setPinnedToTop: () => undefined,
    hideFromSidebar: () => undefined,
    archive: (target) => archived.push(target.botId),
    showInSidebar: () => undefined,
    togglePin: () => undefined,
    unpinFromProject: () => undefined,
    pendingBotIds: new Set(),
  };
  const settingsOpened: string[] = [];
  const pinned = BotRecordSchema.parse({ ...bot, pinnedToTop: true });
  const rowId = (suffix: string): string => `bot-row-${BOT_ID}${suffix}`;
  act(() => {
    root.render(
      <BotSidebarRow
        bot={pinned}
        selected={false}
        status={undefined}
        onOpenBot={() => undefined}
        testIdPrefix="bot-row-"
        touch={false}
        actions={actions}
        onOpenBotSettings={(botId) => settingsOpened.push(botId)}
        canOpenBotSettings={(shown) => shown.kind === 'custom'}
      />,
    );
  });
  const find = (suffix: string): Element | null =>
    container.querySelector(`[data-testid="${rowId(suffix)}"]`);
  // Settings and ••• on hover; no Pin button, since the web can't pin.
  const settings = find('-settings-button');
  expect(settings).not.toBeNull();
  expect(find('-pin-button')).toBeNull();
  expect(
    container.querySelector('button[aria-label="More actions"]'),
  ).not.toBeNull();
  // The pinned Bot keeps its pin: at rest in the row, and on hover as a
  // read-only mark in the Pin slot, never an empty slot.
  expect(find('-pinned')?.classList).toContain(
    'group-hover/sidebar-item:hidden',
  );
  const mark = find('-pinned-slot');
  expect(mark?.getAttribute('aria-label')).toBe('Pinned');
  expect(mark?.classList).toContain('invisible');
  expect(mark?.classList).toContain('group-hover/sidebar-item:visible');
  expect(mark?.classList).toContain('group-focus-within/sidebar-item:visible');
  expect(mark?.tagName).not.toBe('BUTTON');
  act(() => {
    settings?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(settingsOpened).toEqual([BOT_ID]);

  // The menu holds Settings and Archive only: no Pin to top, Pin to project
  // or Hide from sidebar the computer would refuse.
  const items = botRowMenuItems({
    bot: pinned,
    actions,
    projects: [{ id: 'project-1', name: 'Project' }],
    testIdFor: rowId,
    onOpenSettings: () => undefined,
  });
  expect(items.map((item) => item.key)).toEqual(['settings', 'archive']);
  items.find((item) => item.key === 'archive')?.onSelect?.();
  expect(archived).toEqual([BOT_ID]);

  // A host that serves placement writes keeps desktop's full menu.
  expect(
    botRowMenuItems({
      bot: pinned,
      actions: { ...actions, placementWritable: true },
      projects: [{ id: 'project-1', name: 'Project' }],
      testIdFor: rowId,
    }).map((item) => item.key),
  ).toEqual(['pin-to-top', 'pin-to-project', 'hide-from-sidebar', 'archive']);

  // The gate itself: placement follows the client's servesPlacement, which
  // only a host that routes placement writes (desktop) sets.
  const ready = { status: 'ready', bots: [pinned], writable: true } as const;
  function PlacementProbe({ client }: { readonly client: BotsClient }) {
    const shown = useBotsSidebarActions(client, ready);
    return (
      <span data-testid="placement">{`${shown.writable}/${shown.placementWritable}`}</span>
    );
  }
  const remoteBots: Pick<BotsClient, 'list'> = {
    list: () => Promise.resolve(ready),
  };
  const placement = (): string | null | undefined =>
    container.querySelector('[data-testid="placement"]')?.textContent;
  act(() => {
    root.render(<PlacementProbe client={remoteBots as BotsClient} />);
  });
  expect(placement()).toBe('true/false');
  const desktopBots: Pick<BotsClient, 'list' | 'servesPlacement'> = {
    ...remoteBots,
    servesPlacement: true,
  };
  act(() => {
    root.render(<PlacementProbe client={desktopBots as BotsClient} />);
  });
  expect(placement()).toBe('true/true');

  // No settings view and no archive (the default Bot here): no ••• at all.
  act(() => {
    root.render(
      <BotSidebarRow
        bot={pinned}
        selected={false}
        status={undefined}
        onOpenBot={() => undefined}
        testIdPrefix="bot-row-"
        touch={false}
        actions={{ ...actions, archive: null }}
        onOpenBotSettings={() => undefined}
        canOpenBotSettings={() => false}
      />,
    );
  });
  expect(find('-settings-button')).toBeNull();
  expect(
    container.querySelector('button[aria-label="More actions"]'),
  ).toBeNull();
});

it('lists each Bot once in the Bots section and opens it from its row, with no conversation rows beneath it (CAN-10248)', () => {
  const orchestrator = BotRecordSchema.parse({
    ...bot,
    botId: 'app_advisor',
    kind: 'default',
    name: 'Orchestrator',
    primaryChatId: 'chat-orchestrator',
  });
  const opened: string[] = [];
  act(() => {
    root.render(
      <BotsSidebarSection
        snapshot={{
          status: 'ready',
          bots: [orchestrator, bot],
          writable: true,
        }}
        collapsed={false}
        onCollapsedChange={() => undefined}
        selectedBotId={null}
        onOpenBot={(botId) => opened.push(botId)}
      />,
    );
  });
  const rows = container.querySelector('[data-testid="sidebar-bots-rows"]');
  if (rows === null) throw new Error('No Bots rows');
  // One row per Bot, each its own destination, and nothing listed under it.
  expect(
    [...rows.querySelectorAll('[data-testid^="sidebar-bot-"]')]
      .map((row) => row.getAttribute('data-testid'))
      .filter(
        (id) =>
          id === 'sidebar-bot-app_advisor' || id === `sidebar-bot-${BOT_ID}`,
      ),
  ).toEqual(['sidebar-bot-app_advisor', `sidebar-bot-${BOT_ID}`]);
  expect(rows.children).toHaveLength(2);
  for (const wrapper of rows.children) expect(wrapper.children).toHaveLength(1);
  const row = container.querySelector(`[data-testid="sidebar-bot-${BOT_ID}"]`);
  const target =
    row?.querySelector('button, [role="button"], a') ?? row ?? null;
  if (!(target instanceof HTMLElement)) throw new Error('No Bot row');
  act(() => target.click());
  expect(opened).toEqual([BOT_ID]);
});

// CAN-10466: a custom Bot's settings on the web show its triggers read-only,
// in the same sub-tabs as desktop, from what the paired computer stores.
it("shows a custom Bot's triggers read-only, without its webhook URL (CAN-10466)", async () => {
  const replies: ((reply: BotTriggersRead | null) => void)[] = [];
  const asked: string[] = [];
  const read = (botId: string): Promise<BotTriggersRead | null> => {
    asked.push(botId);
    return new Promise((resolve) => replies.push(resolve));
  };
  const okReply: BotTriggersRead = {
    status: 'ok',
    triggers: {
      linear: {
        events: { assigned: true, mentioned: false, labelled: true },
        label: 'Helper Bot',
      },
      github: null,
      webhook: { events: { call: true }, urlSet: true },
    },
  };
  const find = (id: string): HTMLElement | null =>
    document.querySelector(`[data-testid="${id}"]`);
  const click = (id: string): void => {
    const target = find(id);
    if (target === null) throw new Error(`No ${id}`);
    act(() => target.click());
  };
  act(() => {
    root.render(
      <ReadOnlyBotSettingsDialog
        snapshot={{ status: 'ready', bots: [bot], writable: false }}
        botId={BOT_ID}
        projects={[]}
        triggers={(slack) => (
          <WebBotTriggersTab
            read={read}
            botId={BOT_ID}
            botName={bot.name}
            hasPinnedProjects={false}
            repositories={[]}
            slack={slack}
          />
        )}
        onClose={() => undefined}
      />,
    );
  });
  click('bot-settings-settings-tab-triggers');
  expect(asked).toEqual([BOT_ID]);
  expect(find('bot-settings-triggers-skeleton')).not.toBeNull();
  await act(async () => replies[0]?.(okReply));
  // Desktop's sub-tabs in desktop's order (Slack isn't shown here).
  expect(
    [
      ...document.querySelectorAll(
        '[data-testid^="bot-settings-triggers-tab-"]',
      ),
    ].map((tab) => tab.getAttribute('data-testid')),
  ).toEqual([
    'bot-settings-triggers-tab-linear',
    'bot-settings-triggers-tab-github',
    'bot-settings-triggers-tab-webhook',
  ]);
  click('bot-settings-triggers-tab-linear');
  expect(find('bot-settings-triggers-read-only')?.textContent).toContain(
    'Change this Bot’s triggers in the app on your computer.',
  );
  // The stored events, shown but not changed here; no Remove or Change label.
  const assigned = find('bot-settings-triggers-linear-event-assigned');
  const mentioned = find('bot-settings-triggers-linear-event-mentioned');
  expect(assigned?.getAttribute('aria-checked')).toBe('true');
  expect(mentioned?.getAttribute('aria-checked')).toBe('false');
  expect(assigned).toHaveProperty('disabled', true);
  expect(find('bot-settings-triggers-linear-more')).toBeNull();
  // A source not set up says where to set it up, with no button.
  click('bot-settings-triggers-tab-github');
  expect(find('bot-settings-triggers-github-empty')?.textContent).toContain(
    'Set it up in the app on your computer.',
  );
  expect(find('bot-settings-triggers-github-setup')).toBeNull();
  // The webhook says only that its URL is set.
  click('bot-settings-triggers-tab-webhook');
  expect(find('bot-settings-triggers-webhook-url-read-only')?.textContent).toBe(
    'A URL is set. Copy it in the app on your computer.',
  );
  expect(find('bot-settings-triggers-webhook-url')).toBeNull();
  expect(find('bot-settings-triggers-webhook-available-soon')).toBeNull();
  // Focus reads again; a computer with triggers off says so.
  act(() => window.dispatchEvent(new Event('focus')));
  expect(asked).toHaveLength(2);
  await act(async () => replies[1]?.({ status: 'off' }));
  expect(find('bot-settings-triggers-off')?.textContent).toBe(
    'Bot triggers are off on your computer.',
  );
});

it("drops a Bot's triggers read that answers after another Bot shows (CAN-10466)", async () => {
  const replies = new Map<string, (reply: BotTriggersRead | null) => void>();
  const read = (botId: string): Promise<BotTriggersRead | null> =>
    new Promise((resolve) => replies.set(botId, resolve));
  const tab = (botId: string): JSX.Element => (
    <WebBotTriggersTab
      read={read}
      botId={botId}
      botName="Helper"
      hasPinnedProjects={false}
      repositories={[]}
      slack={null}
    />
  );
  act(() => root.render(tab('bot_a')));
  act(() => root.render(tab('bot_b')));
  await act(async () => replies.get('bot_a')?.({ status: 'off' }));
  expect(
    container.querySelector('[data-testid="bot-settings-triggers-off"]'),
  ).toBeNull();
  expect(
    container.querySelector('[data-testid="bot-settings-triggers-skeleton"]'),
  ).not.toBeNull();
  // A computer that can't say shows the read's failure with Retry.
  await act(async () => replies.get('bot_b')?.(null));
  expect(
    container.querySelector('[data-testid="bot-settings-triggers-load-error"]'),
  ).not.toBeNull();
});
