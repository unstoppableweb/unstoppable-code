/** @jest-environment jsdom */

// A custom Bot's page on a directly controlled computer (CAN-8412): it shows
// the Bot's Primary chat and sends to it, and keeps doing so on a page left
// open while the Primary changes many times. Each change re-reads the
// transcript, and the settled-read history keeps only recent reads. An
// empty Primary chat shows the Bot's setup as read (CAN-10615).

import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BotSchedulesRead,
  BotsClient,
  BotTriggersRead,
  CanopyClient,
} from '@canopy/app-core';
import {
  CanopyClientProvider,
  type OrchestratorRemoteSettingsSource,
} from '@canopy/app-state';
import { BotRecordSchema } from '@canopy/protocol/canopy-core/core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  useBotsSidebarActions,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import {
  BOT_EMPTY_STATE_COPY,
  BotEmptyState,
  BotSidebarRow,
  BotsSidebarSection,
  NOTHING_STARTS_BOT,
  botRowMenuItems,
  type BotRowStatus,
  type BotsSidebarSuggestions,
  ReadOnlyBotSettingsDialog,
} from '@canopy/ui-app/bots';
import {
  SettingsHostProvider,
  type SettingsUiHost,
} from '@canopy/ui-app/settings/host';
import {
  SETTINGS_UNCERTAIN_ERROR_COPY,
  settingsActionErrorCopy,
} from '@canopy/ui-app/settings/errors';
import { OrchestratorRemoteSettingsModal } from '@canopy/ui-app/orchestrator/OrchestratorRemoteSettingsModal';
import {
  formatIpcLegacyError,
  IpcAppErrorRejection,
  restoreIpcRejection,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '@canopy/protocol/canopy-core';
import { RemoteTransportDisconnectedError } from '@canopy/protocol/remote-control';
import { DirectControlError } from '@/lib/remote-control-direct/client';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import type { AccountTelegramLinks } from '@canopy/protocol/settings/account-telegram-link';
import { WebBotTriggersTab } from '@/components/bots/web-bot-triggers-tab';
import { WebBotSchedulesTab } from '@/components/bots/web-bot-schedules-tab';
import { WebBotEmptyState } from '@/components/bots/web-bot-empty-state';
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
            deviceId={null}
            onOpenPath={() => undefined}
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
    'bot-settings-triggers-tab-gmail',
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
  // CAN-10507: a computer that sends no Gmail entry leaves Gmail unknown,
  // never "not set up".
  click('bot-settings-triggers-tab-gmail');
  expect(find('bot-settings-triggers-gmail-unknown')?.textContent).toContain(
    'Gmail settings can’t be shown for this computer.',
  );
  expect(find('bot-settings-triggers-gmail-setup')).toBeNull();
  // Gmail set up there: its filter and the computer's status, read only;
  // From addresses stay out of session replay; nothing checks or connects.
  act(() => window.dispatchEvent(new Event('focus')));
  expect(asked).toHaveLength(2);
  await act(async () =>
    replies[1]?.({
      ...okReply,
      triggers: {
        ...okReply.triggers,
        gmail: {
          events: { new_mail: true },
          from: ['billing@example.com', '@example.org'],
          subject: ['invoice'],
          label: null,
        },
      },
      gmailStatus: {
        state: 'checked',
        outcome: { kind: 'not_connected', reason: 'gmail_not_linked' },
        checkedAt: new Date().toISOString(),
        stale: false,
        failing: false,
        skipped: false,
        labelsOverLimit: false,
        searchFailed: false,
      },
    }),
  );
  const from = find('bot-settings-triggers-gmail-from');
  expect(from?.textContent).toBe('billing@example.com, @example.org');
  expect(from?.classList.contains('ph-no-capture')).toBe(true);
  expect(find('bot-settings-triggers-gmail-label')?.textContent).toBe(
    'Not set',
  );
  expect(find('bot-settings-triggers-gmail-event-new_mail')).toHaveProperty(
    'disabled',
    true,
  );
  expect(find('bot-settings-triggers-gmail-status')?.textContent).toContain(
    'Gmail isn’t connected in Claude, or you aren’t logged in to Claude.',
  );
  expect(find('bot-settings-triggers-gmail-check')).toBeNull();
  expect(find('bot-settings-triggers-gmail-connect')).toBeNull();
  expect(find('bot-settings-triggers-gmail-more')).toBeNull();
  // Focus reads again; a computer with triggers off says so.
  act(() => window.dispatchEvent(new Event('focus')));
  expect(asked).toHaveLength(3);
  await act(async () => replies[2]?.({ status: 'off' }));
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
      deviceId={null}
      onOpenPath={() => undefined}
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

// CAN-10513: a custom Bot's settings on the web show its schedules read
// only, in Triggers (CAN-10653: no Schedules tab), from the paired
// computer's read, with times in the computer's zone and no way to change
// them.
it("shows a custom Bot's schedules read-only in Triggers (CAN-10513)", async () => {
  const replies = new Map<string, (reply: BotSchedulesRead | null) => void>();
  const asked: string[] = [];
  const read = (botId: string): Promise<BotSchedulesRead | null> => {
    asked.push(botId);
    return new Promise((resolve) => replies.set(botId, resolve));
  };
  const find = (id: string): HTMLElement | null =>
    document.querySelector(`[data-testid="${id}"]`);
  const tabs = (): (string | null)[] =>
    [
      ...document.querySelectorAll(
        '[data-testid^="bot-settings-settings-tab-"]',
      ),
    ].map((tab) => tab.getAttribute('data-testid'));
  const dialog = (withSchedules: boolean): JSX.Element => (
    <ReadOnlyBotSettingsDialog
      snapshot={{ status: 'ready', bots: [bot], writable: false }}
      botId={BOT_ID}
      projects={[]}
      triggers={() => null}
      {...(withSchedules
        ? {
            schedules: () => <WebBotSchedulesTab read={read} botId={BOT_ID} />,
          }
        : {})}
      onClose={() => undefined}
    />
  );
  // Schedules never get a tab of their own.
  act(() => root.render(dialog(false)));
  expect(tabs()).toEqual([
    'bot-settings-settings-tab-defaults',
    'bot-settings-settings-tab-triggers',
  ]);
  // A host that reads schedules but not triggers still has Triggers.
  act(() =>
    root.render(
      <ReadOnlyBotSettingsDialog
        snapshot={{ status: 'ready', bots: [bot], writable: false }}
        botId={BOT_ID}
        projects={[]}
        schedules={() => null}
        onClose={() => undefined}
      />,
    ),
  );
  expect(tabs()).toContain('bot-settings-settings-tab-triggers');
  act(() => root.render(dialog(true)));
  expect(tabs()).toEqual([
    'bot-settings-settings-tab-defaults',
    'bot-settings-settings-tab-triggers',
  ]);
  expect(asked).toEqual([]);
  act(() => find('bot-settings-settings-tab-triggers')?.click());
  expect(asked).toEqual([BOT_ID]);
  await act(async () =>
    replies.get(BOT_ID)?.({
      status: 'ok',
      timeZone: 'Asia/Tokyo',
      rows: [
        {
          id: 'routine-1',
          name: 'Morning summary',
          kind: 'chat',
          schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
          status: { kind: 'on' },
          nextRunAt: '2099-01-05T00:00:00.000Z',
          local: true,
          switchable: true,
        },
        {
          id: 'routine-2',
          name: 'Shared digest',
          kind: 'chat',
          schedule: { kind: 'cron', expression: '0 8 * * *' },
          status: { kind: 'held', hold: 'shared-bot' },
          local: true,
          switchable: false,
        },
      ],
    }),
  );
  expect(find('bot-settings-schedules-read-only')?.textContent).toContain(
    'Change this Bot’s schedules in the app on your computer.',
  );
  expect(find('bot-settings-schedules-row-routine-1-when')?.textContent).toBe(
    'Every weekday at 09:00',
  );
  // The computer's zone names the time, not this browser's.
  expect(
    find('bot-settings-schedules-row-routine-1-status')?.textContent,
  ).toContain('9:00');
  expect(find('bot-settings-schedules-time-zone')?.textContent).toBe(
    'Times are in Tokyo time (UTC+9).',
  );
  expect(
    find('bot-settings-schedules-row-routine-2-status')?.textContent,
  ).toContain('Came with a shared Bot');
  // Nothing here changes a schedule.
  for (const id of ['routine-1', 'routine-2']) {
    expect(find(`bot-settings-schedules-row-${id}-switch`)).toBeNull();
    expect(find(`bot-settings-schedules-row-${id}-more`)).toBeNull();
    expect(find(`bot-settings-schedules-row-${id}-review`)).toBeNull();
  }
  expect(find('bot-settings-schedules-new')).toBeNull();
  // An older computer says to update; a lost read offers Retry.
  act(() => window.dispatchEvent(new Event('focus')));
  await act(async () => replies.get(BOT_ID)?.({ status: 'unsupported' }));
  expect(find('bot-settings-schedules-unsupported')?.textContent).toBe(
    'Update the app on your computer to see this Bot’s schedules here.',
  );
  act(() => window.dispatchEvent(new Event('focus')));
  await act(async () => replies.get(BOT_ID)?.(null));
  expect(find('bot-settings-schedules-load-error')).not.toBeNull();
  act(() => find('bot-settings-schedules-retry')?.click());
  await act(async () => replies.get(BOT_ID)?.({ status: 'off' }));
  expect(find('bot-settings-schedules-off')?.textContent).toBe(
    'Bots are off on your computer.',
  );
});

it("drops a Bot's schedules read that answers after another Bot shows (CAN-10513)", async () => {
  const replies = new Map<string, (reply: BotSchedulesRead | null) => void>();
  const read = (botId: string): Promise<BotSchedulesRead | null> =>
    new Promise((resolve) => replies.set(botId, resolve));
  act(() => root.render(<WebBotSchedulesTab read={read} botId="bot_a" />));
  act(() => root.render(<WebBotSchedulesTab read={read} botId="bot_b" />));
  await act(async () => replies.get('bot_a')?.({ status: 'off' }));
  expect(
    container.querySelector('[data-testid="bot-settings-schedules-off"]'),
  ).toBeNull();
  await act(async () =>
    replies.get('bot_b')?.({ status: 'ok', timeZone: 'UTC', rows: [] }),
  );
  expect(
    container.querySelector('[data-testid="bot-settings-schedules-empty"]')
      ?.textContent,
  ).toContain('No schedules yet');
});

// CAN-10499: the Telegram tab on the web shows the controlled computer's
// Telegram status and the Bot's Answer Telegram messages switch, read only;
// an older computer that doesn't send the switch reads as unknown, not off.
// CAN-10612 (T6): a link elsewhere shows the setup step read only, with no
// button; Manage in Connections sits beside the ready line, not in it.
it("shows a Bot's Telegram tab read-only against the controlled computer (CAN-10499)", async () => {
  const telegramBot = 'bot_telegram_tab';
  const studio = {
    remoteId: 'remote-studio',
    name: 'Studio Mac',
    online: true,
    deviceId: 'device-studio',
  };
  const laptop = {
    remoteId: 'remote-laptop',
    name: 'Work laptop',
    online: true,
    deviceId: 'device-laptop',
  };
  let linked = studio;
  const links = (): AccountTelegramLinks => ({
    available: true,
    unavailableReason: null,
    botUsername: 'UnstoppableCodeBot',
    links: [
      {
        linkId: 'link-1',
        accountName: '@helper_person',
        computer: linked,
        status: 'active',
        attentionReason: null,
        linkedAt: '2026-12-18T00:00:00.000Z',
      },
    ],
    computers: [studio, laptop],
  });
  const settingsReads: string[] = [];
  const host = {
    client: {
      read: (operation: string) => {
        settingsReads.push(operation);
        return Promise.resolve(links());
      },
    },
  } as unknown as SettingsUiHost;
  let answersTelegram: boolean | undefined = true;
  const read = (): Promise<BotTriggersRead | null> =>
    Promise.resolve({
      status: 'ok',
      triggers: { linear: null, github: null, webhook: null },
      ...(answersTelegram === undefined ? {} : { answersTelegram }),
    });
  const opened: string[] = [];
  const tab = (): JSX.Element => (
    <SettingsHostProvider host={host}>
      <WebBotTriggersTab
        read={read}
        botId={telegramBot}
        botName="Helper"
        hasPinnedProjects={false}
        repositories={[]}
        slack={null}
        deviceId="device-studio"
        onOpenPath={(path) => opened.push(path)}
      />
    </SettingsHostProvider>
  );
  const find = (id: string): HTMLElement | null =>
    container.querySelector(`[data-testid="${id}"]`);
  await act(async () => root.render(tab()));
  expect(settingsReads).toEqual(['account.telegram.link.read']);
  // Telegram follows Slack, before every saved source.
  expect(
    [
      ...container.querySelectorAll(
        '[data-testid^="bot-settings-triggers-tab-"]',
      ),
    ].map((option) => option.getAttribute('data-testid')),
  ).toEqual([
    'bot-settings-triggers-tab-telegram',
    'bot-settings-triggers-tab-linear',
    'bot-settings-triggers-tab-github',
    'bot-settings-triggers-tab-webhook',
    'bot-settings-triggers-tab-gmail',
  ]);
  act(() => find('bot-settings-triggers-tab-telegram')?.click());
  expect(find('bot-settings-triggers-telegram-status')?.textContent).toBe(
    'Connected as @helper_person on Studio Mac.',
  );
  expect(find('bot-settings-triggers-read-only')).not.toBeNull();
  const answers = find('bot-settings-triggers-telegram-answers');
  expect(answers?.getAttribute('aria-checked')).toBe('true');
  expect(answers).toHaveProperty('disabled', true);
  expect(find('bot-settings-triggers-telegram-open-connections')).toBeNull();
  act(() => find('bot-settings-triggers-telegram-manage')?.click());
  expect(opened).toEqual([
    settingsRouteToPath({ scope: 'account', page: 'integrations' }),
  ]);
  // Linked to another computer: the step names both, with no button here.
  linked = laptop;
  await act(async () => window.dispatchEvent(new Event('focus')));
  const elsewhere = find('bot-settings-triggers-telegram-step-elsewhere');
  expect(elsewhere?.textContent).toContain('Telegram goes to Work laptop');
  expect(elsewhere?.textContent).toContain(
    'Helper runs on Studio Mac, so it doesn’t get these messages.',
  );
  expect(find('bot-settings-triggers-telegram-step-action')).toBeNull();
  expect(find('bot-settings-triggers-telegram-answers')).toBeNull();
  // Back on the controlled computer, from an older computer.
  linked = studio;
  answersTelegram = undefined;
  await act(async () => window.dispatchEvent(new Event('focus')));
  // The older computer said nothing about the switch.
  expect(
    find('bot-settings-triggers-telegram-answers')?.getAttribute(
      'aria-checked',
    ),
  ).toBe('false');
  expect(
    find('bot-settings-triggers-telegram-answers-unknown')?.textContent,
  ).toBe('Update the app on your computer to see this here.');
});

// CAN-10646: the default Bot's web settings show its triggers and schedules
// read only, in Triggers with its Slack settings, as a custom Bot's do; it
// has no Telegram switch, so no Telegram tab and no Telegram link read.
it("shows the default Bot's triggers and schedules read-only in its web settings, with no Telegram (CAN-10646)", async () => {
  const settingsReads: string[] = [];
  const host = {
    client: {
      read: (operation: string) => {
        settingsReads.push(operation);
        return Promise.reject(new Error('not asked'));
      },
    },
  } as unknown as SettingsUiHost;
  const asked: string[] = [];
  const read = (botId: string): Promise<BotTriggersRead | null> => {
    asked.push(botId);
    return Promise.resolve({
      status: 'ok',
      triggers: {
        linear: null,
        github: null,
        webhook: { events: { call: true }, urlSet: true },
      },
    });
  };
  const abort = new AbortController();
  const find = (id: string): HTMLElement | null =>
    document.body.querySelector(`[data-testid="${id}"]`);
  const render = async (withTriggers: boolean): Promise<void> => {
    await act(async () =>
      root.render(
        <SettingsHostProvider host={host}>
          <OrchestratorRemoteSettingsModal
            key={String(withTriggers)}
            onClose={jest.fn()}
            brandDisplayName="Canopy"
            onLoad={() => loadedRemoteSettings(abort.signal, jest.fn())}
            {...(withTriggers
              ? {
                  triggers: (slack: ReactNode | null): ReactNode => (
                    <WebBotTriggersTab
                      read={read}
                      botId={APP_ADVISOR_BOT_ID}
                      botName="Orchestrator"
                      hasPinnedProjects={false}
                      repositories={[]}
                      slack={slack}
                      deviceId="device-studio"
                      onOpenPath={(): void => undefined}
                    />
                  ),
                  schedules: (): ReactNode => (
                    <p data-testid="default-bot-schedules">Schedules</p>
                  ),
                }
              : {})}
          />
        </SettingsHostProvider>,
      ),
    );
  };
  // Bots off on the web or the computer: no Triggers tab, as before.
  await render(false);
  expect(find('remote-control-app-advisor-settings-tab-triggers')).toBeNull();
  expect(asked).toEqual([]);
  await render(true);
  const triggersTab = find('remote-control-app-advisor-settings-tab-triggers');
  expect(triggersTab).not.toBeNull();
  await act(async () => triggersTab?.click());
  expect(find('default-bot-schedules')).not.toBeNull();
  expect(asked).toEqual([APP_ADVISOR_BOT_ID]);
  expect(
    [
      ...document.body.querySelectorAll(
        '[data-testid^="bot-settings-triggers-tab-"]',
      ),
    ].map((option) => option.getAttribute('data-testid')),
  ).not.toContain('bot-settings-triggers-tab-telegram');
  expect(find('bot-settings-triggers-tab-webhook')).not.toBeNull();
  expect(settingsReads).not.toContain('account.telegram.link.read');
});

type LoadedRemoteSettings = NonNullable<
  Awaited<ReturnType<OrchestratorRemoteSettingsSource['onLoad']>>
>;

/** The Orchestrator's settings as a paired computer answers them. */
function loadedRemoteSettings(
  signal: AbortSignal,
  save: LoadedRemoteSettings['save'],
): Promise<LoadedRemoteSettings> {
  return Promise.resolve({
    signal,
    save,
    settings: {
      model: 'claude-sonnet',
      thinkingLevel: 'medium',
      pluginSelections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [],
      },
      instructions: '# Initial',
      instructionsRevision: 'rev-1',
      archiveRetentionDays: 7,
      autoArchiveDays: null,
      availableModels: [
        {
          id: 'claude-sonnet',
          label: 'Claude Sonnet',
          provider: 'claude',
          available: true,
          kind: 'model',
          supportedThinkingLevels: ['off', 'medium', 'high'],
        },
      ],
      providerAvailability: { claude: true },
      pluginCatalog: {
        collections: [],
        skills: [],
        plugins: [],
        mcpServers: [],
      },
    },
  });
}

test('OrchestratorRemoteSettingsModal shows refresh-first copy instead of retry after an unconfirmed daemon save (CAN-9910)', async () => {
  // Host-relayed `core.runtime.outcomeUnknown` arrives as a DirectControlError
  // carrying curated `operationFailure: { status: 'unavailable', retry: { kind: 'never' } }`.
  const hostUncertain = new DirectControlError({
    name: 'RpcRemoteError',
    message:
      'The change may have completed. Reload to check before you save again.',
    code: 'app.unexpected',
    operationFailure: { status: 'unavailable', retry: { kind: 'never' } },
  });
  const droppedTransport = new DirectControlError({
    name: 'RemoteTransportDisconnectedError',
    message: 'Connection lost.',
    code: 'remote_transport_disconnected',
    outcome: 'unknown',
  });
  const rpcTimeout = new DirectControlError({
    name: 'RpcRemoteError',
    message: 'The other computer took too long to answer.',
    code: 'timeout',
  });
  const deadlineAfterRefresh = new DirectControlError({
    name: 'RpcRemoteError',
    message: 'The operation timed out.',
    code: 'app.unexpected',
    operationFailure: {
      status: 'deadline_exceeded',
      retry: { kind: 'after_refresh' },
    },
  });
  const capabilityUnavailable = new DirectControlError({
    name: 'RpcRemoteError',
    message: 'Capability unavailable.',
    code: 'app.unexpected',
    operationFailure: {
      status: 'capability_unavailable',
      retry: { kind: 'never' },
    },
  });
  const retryableOutage = new DirectControlError({
    name: 'RpcRemoteError',
    message: 'Service temporarily unavailable.',
    code: 'app.unexpected',
    operationFailure: {
      status: 'unavailable',
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
  });

  expect(
    settingsActionErrorCopy(hostUncertain, { action: 'save settings' }),
  ).toBe(SETTINGS_UNCERTAIN_ERROR_COPY);
  expect(
    settingsActionErrorCopy(droppedTransport, { action: 'save settings' }),
  ).toBe(SETTINGS_UNCERTAIN_ERROR_COPY);
  expect(
    settingsActionErrorCopy(
      new RemoteTransportDisconnectedError('app-advisor:settings-patch'),
      { action: 'save settings' },
    ),
  ).toBe(SETTINGS_UNCERTAIN_ERROR_COPY);
  expect(settingsActionErrorCopy(rpcTimeout, { action: 'save settings' })).toBe(
    SETTINGS_UNCERTAIN_ERROR_COPY,
  );
  expect(
    settingsActionErrorCopy(deadlineAfterRefresh, { action: 'save settings' }),
  ).toBe(SETTINGS_UNCERTAIN_ERROR_COPY);
  expect(
    settingsActionErrorCopy(capabilityUnavailable, { action: 'save settings' }),
  ).toBe("Couldn't save settings. Try again.");
  expect(
    settingsActionErrorCopy(retryableOutage, { action: 'save settings' }),
  ).toBe("Couldn't save settings. Try again.");

  // A stable-restored local IPC carrier keeps curated operationFailure so
  // settingsActionErrorCopy still returns refresh-first copy.
  const localIpcCarrier = new IpcAppErrorRejection(
    'Error: The change may have completed. Reload to check before you save again.',
    undefined,
    new Error('raw /Users/secret/path'),
    {
      status: 'unavailable',
      code: CANOPY_OUTCOME_UNKNOWN_CODE,
      retry: { kind: 'never' },
    },
  );
  let restoredLocalIpc: unknown;
  try {
    restoreIpcRejection(
      new Error(
        formatIpcLegacyError(
          'app-advisor:settings-save',
          `${localIpcCarrier.name}: ${localIpcCarrier.message}`,
        ),
      ),
    );
  } catch (caught) {
    restoredLocalIpc = caught;
  }
  expect(
    settingsActionErrorCopy(restoredLocalIpc, { action: 'save settings' }),
  ).toBe(SETTINGS_UNCERTAIN_ERROR_COPY);

  // Untrusted errors with throwing name/status accessors do not crash copy
  // classification.
  const hostileError = new Error('boom');
  Object.defineProperty(hostileError, 'name', {
    get(): string {
      throw new Error('throwing name getter');
    },
  });
  expect(
    settingsActionErrorCopy(hostileError, { action: 'save settings' }),
  ).toBe("Couldn't save settings. Try again.");

  // Uncertain outcome still wins over a stale browser offline guess.
  const onlineDesc = Object.getOwnPropertyDescriptor(
    window.navigator,
    'onLine',
  );
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => false,
  });
  try {
    expect(
      settingsActionErrorCopy(hostUncertain, { action: 'save settings' }),
    ).toBe(SETTINGS_UNCERTAIN_ERROR_COPY);
  } finally {
    if (onlineDesc) {
      Object.defineProperty(window.navigator, 'onLine', onlineDesc);
    } else {
      Reflect.deleteProperty(window.navigator, 'onLine');
    }
  }

  // Exercise the real rendered OrchestratorRemoteSettingsModal save flow.
  const abort = new AbortController();
  const save = jest.fn().mockRejectedValue(hostUncertain);
  await act(async () => {
    root.render(
      <OrchestratorRemoteSettingsModal
        onClose={jest.fn()}
        brandDisplayName="Canopy"
        onLoad={() => loadedRemoteSettings(abort.signal, save)}
      />,
    );
  });

  const instructionsTab = document.body.querySelector(
    '[data-testid="remote-control-app-advisor-settings-tab-instructions"]',
  );
  if (!(instructionsTab instanceof HTMLElement)) {
    throw new Error('Instructions tab button not found');
  }
  act(() => {
    instructionsTab.click();
  });

  const editor = document.body.querySelector(
    '[data-testid="remote-control-app-advisor-settings-claude-md"]',
  );
  if (!(editor instanceof HTMLTextAreaElement)) {
    throw new Error('Instructions textarea not found');
  }
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  act(() => {
    valueSetter?.call(editor, '# Updated instructions');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });

  const saveButton = document.body.querySelector(
    '[data-testid="remote-control-app-advisor-settings-save"]',
  );
  if (!(saveButton instanceof HTMLButtonElement)) {
    throw new Error('Save button not found');
  }
  await act(async () => {
    saveButton.click();
  });

  expect(save).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain(SETTINGS_UNCERTAIN_ERROR_COPY);
  expect(document.body.textContent).not.toContain(
    "Couldn't save settings. Try again.",
  );
});

it("shows a custom Bot's setup in its empty Primary chat, as read and without pencils (CAN-10615)", async () => {
  const triggersReply: BotTriggersRead = {
    status: 'ok',
    triggers: {
      linear: null,
      github: {
        events: { ci_failed: true, pr_merged: false, review_requested: false },
      },
      webhook: null,
    },
    answersTelegram: true,
  };
  const schedulesReply: BotSchedulesRead = {
    status: 'ok',
    timeZone: 'Asia/Tokyo',
    rows: [
      {
        id: 'routine-1',
        name: 'Morning summary',
        kind: 'chat',
        schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
        status: { kind: 'on' },
        local: true,
        switchable: true,
      },
      {
        id: 'routine-2',
        name: 'Held',
        kind: 'chat',
        schedule: { kind: 'cron', expression: '0 18 * * *' },
        status: { kind: 'held', hold: 'bot-template' },
        local: true,
        switchable: true,
      },
    ],
  };
  const described = BotRecordSchema.parse({
    ...bot,
    description: 'Fixes red CI.',
    pins: [{ projectId: 'p-1', pinnedAt: '2026-11-01T00:00:00.000Z' }],
  });
  act(() =>
    root.render(
      <WebBotEmptyState
        bot={described}
        pinNames={['canopy']}
        triggersRead={async () => triggersReply}
        schedulesRead={async () => schedulesReply}
      />,
    ),
  );
  await settle();
  const tile = (id: string): string =>
    container.querySelector(`[data-testid="bot-empty-tile-${id}"]`)
      ?.textContent ?? '';
  // The job shows once, under the name, not as a tile (CAN-10885).
  expect(
    container.querySelector('[data-testid="bot-empty-job"]')?.textContent,
  ).toBe('Fixes red CI.');
  expect(
    container.querySelector('[data-testid="bot-empty-tile-job"]'),
  ).toBeNull();
  // Only what is on, one line each, named as the Triggers tab names it:
  // the held routine and PR merged don't start the Bot (CAN-10650).
  const startsLines = [
    ...container.querySelectorAll(
      '[data-testid="bot-empty-tile-starts"] [data-testid="bot-starts-when-list"] li',
    ),
  ].map((line) => line.textContent);
  expect(startsLines).toHaveLength(4);
  expect(startsLines[0]).toBe('You message me');
  expect(startsLines[1]).not.toBe('0 9 * * 1-5');
  expect(startsLines.slice(2)).toEqual([
    'CI failed',
    'Answer Telegram messages',
  ]);
  expect(tile('starts')).not.toContain('PR merged');
  expect(tile('starts')).not.toContain('18:00');
  expect(tile('works-in')).toContain('canopy');
  // Telegram is a Starts when line, not a tile of its own.
  expect(
    container.querySelector('[data-testid="bot-empty-tile-answers-on"]'),
  ).toBeNull();
  // The Portal can't change a Bot: no pencils, no Mode.
  expect(container.querySelector('[data-testid$="-change"]')).toBeNull();
  expect(
    container.querySelector('[data-testid="bot-empty-tile-mode"]'),
  ).toBeNull();
});

it("opens a Bot's settings where its job is edited from the pencil after it (CAN-10885)", () => {
  const opened: string[] = [];
  const show = (isDefault: boolean, description: string | null): void => {
    act(() =>
      root.render(
        <BotEmptyState
          avatar={null}
          name="CI fixer"
          isDefault={isDefault}
          description={description}
          pinCount={0}
          pinNames={[]}
          startsWhen={NOTHING_STARTS_BOT}
          triggersTab
          onEdit={(tab): void => {
            opened.push(tab);
          }}
          hint={BOT_EMPTY_STATE_COPY.hint}
        />,
      ),
    );
    const pencil = container.querySelector<HTMLButtonElement>(
      '[data-testid="bot-empty-job-change"]',
    );
    expect(pencil?.getAttribute('aria-label')).toBe(BOT_EMPTY_STATE_COPY.edit);
    act(() => pencil?.click());
  };
  // A Bot's description is on General, so its pencil opens it, also when
  // the Bot isn't described yet; the Orchestrator's job is shaped by its
  // Instructions.
  show(false, 'Fixes red CI.');
  show(false, null);
  expect(
    container.querySelector('[data-testid="bot-empty-job"]')?.textContent,
  ).toBe(BOT_EMPTY_STATE_COPY.noJob);
  show(true, null);
  expect(opened).toEqual(['defaults', 'defaults', 'instructions']);
});
