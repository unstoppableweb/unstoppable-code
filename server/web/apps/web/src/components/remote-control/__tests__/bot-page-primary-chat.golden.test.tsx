/** @jest-environment jsdom */

import { standIn } from '@/test/stand-in';
import { act, type ComponentProps, type JSX, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BotModeRead,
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
import { ChatPanel } from '@canopy/ui-app';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  useBotsSidebarActions,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import {
  BotEmptyState,
  BotSidebarRow,
  BotsSidebarSection,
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
import {
  WebBotTriggersTab,
  type WebBotTriggersTabProps,
} from '@/components/bots/web-bot-triggers-tab';
import { WebBotSchedulesTab } from '@/components/bots/web-bot-schedules-tab';
import {
  WebBotModeLabel,
  WebBotModeContext,
} from '@/components/bots/web-bot-mode-label';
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

jest.mock('../remote-control-shared-chat-panel', () => {
  const actual = jest.requireActual('../remote-control-shared-chat-panel');
  const { useState } = jest.requireActual<typeof ReactModule>('react');
  function SharedChatPanelStandIn(props: {
    readonly snapshotMessages: readonly { readonly text: string }[];
    readonly historyLoading?: boolean;
    readonly emptyState?: ReactNode;
    readonly onSend?: (text: string, context: object) => void | Promise<void>;
  }): JSX.Element {
    const [draft, setDraft] = useState('Hi there');
    const send = (): void => {
      setDraft('');
      void Promise.resolve(props.onSend?.(draft, {})).catch(() =>
        setDraft(draft),
      );
    };
    return (
      <div>
        {props.historyLoading === true ? (
          <div data-testid="remote-control-chat-history-loading" />
        ) : props.snapshotMessages.length === 0 ? (
          props.emptyState
        ) : (
          props.snapshotMessages.map((message, index) => (
            <p key={index}>{message.text}</p>
          ))
        )}
        <button
          type="button"
          data-testid="composer-send"
          disabled={props.onSend === undefined}
          onClick={send}
        >
          Send
        </button>
        <output data-testid="composer-draft">{draft}</output>
      </div>
    );
  }
  return {
    ...actual,
    RemoteControlSharedChatPanel: SharedChatPanelStandIn,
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
const pinnedBot = BotRecordSchema.parse({
  ...bot,
  description: 'Fixes red CI.',
  pins: [{ projectId: 'p-1', pinnedAt: '2026-11-01T00:00:00.000Z' }],
});

function fakeComputer(initialVersion = 1): {
  readonly client: CanopyClient;
  readonly historyReads: () => number;
  readonly change: () => void;
} {
  let version = initialVersion;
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
        ].slice(0, version),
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

const composerPart = (id: string): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

async function openBotChat(
  answer: () => Promise<Partial<RemoteControlCommandResult>>,
  computer = fakeComputer(),
) {
  const onSendCommand = jest.fn(
    async (): Promise<RemoteControlCommandResult> => ({
      commandId: 'send-1',
      queuedWhileReconnecting: false,
      ...(await answer()),
    }),
  );
  act(() => {
    root.render(
      <CanopyClientProvider client={computer.client}>
        <RemoteControlBotChat
          bot={pinnedBot}
          emptyState={<WebBotEmptyState bot={pinnedBot} />}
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
  const send = async (): Promise<string | null | undefined> => {
    act(() => composerPart('composer-send')?.click());
    await settle();
    return composerPart('composer-draft')?.textContent;
  };
  return { computer, onSendCommand, send };
}

it("keeps a custom Bot's Primary chat and composer after more than 100 transcript reads", async () => {
  const { computer, onSendCommand, send } = await openBotChat(
    async () => ({ ok: true }),
    fakeComputer(0),
  );
  const empty = findByTestId('bot-empty-state');
  expect(empty?.textContent).toContain('Helper');
  expect(findByTestId('bot-empty-job')?.textContent).toBe('Fixes red CI.');
  expect(
    empty?.querySelector('button, [data-testid^="bot-empty-tile-"]'),
  ).toBeNull();

  computer.change();
  await settle();
  expect(findByTestId('bot-empty-state')).toBeNull();
  expectPrimaryChatShown(container);

  for (let i = 0; i < 110; i += 1) {
    computer.change();
    await settle();
  }

  expectPrimaryChatShown(container);
  expect(computer.historyReads()).toBeGreaterThan(100);
  expect(composerPart('composer-send')?.disabled).toBe(false);
  expect(await send()).toBe('');
  expect(onSendCommand).toHaveBeenCalledTimes(1);
  expect(onSendCommand).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'portal.app_advisor.send',
      payload: expect.objectContaining({ botId: BOT_ID, chatId: 'chat-1' }),
    }),
  );
});

it.each<[string, () => Promise<Partial<RemoteControlCommandResult>>]>([
  ['fails', () => Promise.reject(new Error('No longer paired.'))],
  ['is answered as refused', async () => ({ ok: false, error: 'Busy.' })],
])(
  'a message to a custom Bot that %s goes back in the composer',
  async (_name, answer) => {
    const { onSendCommand, send } = await openBotChat(answer);
    expect(await send()).toBe('Hi there');
    expect(onSendCommand).toHaveBeenCalledTimes(1);
  },
);

type SuggestedRow = { readonly botId: string; readonly name: string };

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

it("shows the organization's suggested Bots only for the account, organization and computer that answered, and keeps a Bot whose hide failed (CAN-9877)", async () => {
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
  const report = (value: BotsSidebarSuggestions | undefined): void => {
    shown = value;
  };
  function Probe(props: WebSuggestedBotsInput): null {
    report(useWebSuggestedBots(props));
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
  first.cue();
  await first.reads[0].answer([docs, notes]);
  expect(shown).toBeUndefined();
  await first.reads[1].answer([docs]);
  expect(names()).toEqual(['Docs']);
  expect(shown?.organizationName).toBe('Acme');
  shown?.onTurnOn(docs.botId);
  expect(opened).toEqual([`/portal/bots/${docs.botId}`]);

  render({ organization: { id: 'org-2', name: 'Other' } });
  expect(shown).toBeUndefined();
  await first.reads[2].answer([notes]);
  expect(names()).toEqual(['Notes']);
  render({ bots: second.bots });
  expect(shown).toBeUndefined();
  await second.reads[0].answer([docs]);
  expect(names()).toEqual(['Docs']);
  render({ accountId: 'account-2' });
  expect(shown).toBeUndefined();
  render({ accountId: 'account-1', enabled: false });
  expect(shown).toBeUndefined();
  const readsBefore = second.reads.length;
  render({ enabled: true, accountId: undefined });
  render({ accountId: 'account-1', organization: null });
  expect(shown).toBeUndefined();
  expect(second.reads).toHaveLength(readsBefore);

  render({ enabled: true, organization: acme, bots: first.bots });
  await first.reads[3].answer([docs, notes]);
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
  await first.reads[4].answer([notes]);
  expect(names()).toEqual(['Notes']);
  hideAnswer = () => Promise.resolve({ ok: true, value: {} });
  await act(async () => shown?.onHide?.(notes.botId));
  expect(shown).toBeUndefined();
  await first.reads[5].answer([docs]);
  expect(names()).toEqual(['Docs']);
  render({ webCore: null });
  expect(names()).toEqual(['Docs']);
  expect(shown?.onHide).toBeUndefined();
});

it('shows a Bot row’s status and its actions, and offers a web row only what Remote Control serves (CAN-10096, CAN-10099)', () => {
  const archived: string[] = [];
  const settingsOpened: string[] = [];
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
  const pinned = BotRecordSchema.parse({ ...bot, pinnedToTop: true });
  const rowId = (suffix: string): string => `bot-row-${BOT_ID}${suffix}`;
  const find = (suffix: string): Element | null =>
    container.querySelector(`[data-testid="${rowId(suffix)}"]`);
  const renderRow = (
    status: BotRowStatus | undefined,
    using: BotsSidebarActions = actions,
    canOpen: (shown: typeof bot) => boolean = (shown) =>
      shown.kind === 'custom',
  ): void =>
    act(() => {
      root.render(
        <BotSidebarRow
          bot={pinned}
          selected={false}
          status={status}
          onOpenBot={() => undefined}
          testIdPrefix="bot-row-"
          touch={false}
          actions={using}
          onOpenBotSettings={(botId) => settingsOpened.push(botId)}
          canOpenBotSettings={canOpen}
        />,
      );
    });

  renderRow({ working: true });
  expect(find('-thinking')).not.toBeNull();
  expect(
    find('-status-slot')
      ?.querySelector('[role="img"]')
      ?.getAttribute('aria-label'),
  ).toBeTruthy();
  renderRow({ hasUnread: true });
  expect(find('-unread')?.getAttribute('aria-label')).toBe('Unread messages');

  const dotsFor = (
    status: BotRowStatus,
    place: Partial<ComponentProps<typeof BotSidebarRow>>,
  ): { readonly tone: string | undefined; readonly label: string | null }[] => {
    act(() => {
      root.render(
        <BotSidebarRow
          bot={pinned}
          selected={false}
          status={status}
          onOpenBot={() => undefined}
          testIdPrefix="bot-row-"
          touch={false}
          {...place}
        />,
      );
    });
    return [...container.querySelectorAll<HTMLElement>('[data-dot-tone]')].map(
      (dot) => ({
        tone: dot.dataset.dotTone,
        label: dot.closest('[role="img"]')?.getAttribute('aria-label') ?? null,
      }),
    );
  };
  const question = { hasPendingQuestion: true };
  const unread = { hasUnread: true };
  const ownerOnly = {
    waitingDecisions: 2,
    needsLoginSites: ['github.com'],
    updateAvailable: true,
  };
  const states: readonly (readonly [BotRowStatus, string])[] = [
    [question, 'attention'],
    [{ waitingDecisions: 2 }, 'attention'],
    [{ needsLoginSites: ['github.com'] }, 'attention'],
    [unread, 'unread'],
    [{ updateAvailable: true }, 'unread'],
  ];
  for (const tile of [true, false]) {
    const names = states.map(
      ([status]) => dotsFor(status, { tile })[0]?.label ?? '',
    );
    expect(new Set(names).size).toBe(states.length);
    states.forEach(([, tone], cleared) => {
      const left = states
        .slice(cleared)
        .reduce<BotRowStatus>((all, [status]) => ({ ...all, ...status }), {});
      const inOrder = new RegExp(`^${names.slice(cleared).join('\\W+')}$`);
      for (const beside of [{}, { working: true }, { paused: true }])
        expect(dotsFor({ ...left, ...beside }, { tile })).toEqual([
          { tone, label: expect.stringMatching(inOrder) },
        ]);
    });
    expect(dotsFor({}, { tile })).toEqual([]);
    dotsFor({ ...ownerOnly, ...unread, working: true }, { tile });
    expect(find('-thinking')).not.toBeNull();
    expect(dotsFor(unread, { tile, selected: true })).toEqual([]);
    const gone = { tile, unavailable: true };
    expect(dotsFor(ownerOnly, gone)).toEqual([]);
    for (const kept of [question, unread])
      expect(dotsFor({ ...ownerOnly, ...kept }, gone)).toEqual(
        dotsFor(kept, { tile }),
      );
  }

  renderRow(undefined);
  expect(find('-pin-button')).toBeNull();
  expect(
    container.querySelector('button[aria-label="More actions"]'),
  ).not.toBeNull();
  expect(find('-pinned-slot')?.getAttribute('aria-label')).toBe('Pinned');
  act(() => {
    find('-settings-button')?.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    );
  });
  expect(settingsOpened).toEqual([BOT_ID]);

  const menu = (using: BotsSidebarActions, withSettings: boolean) =>
    botRowMenuItems({
      bot: pinned,
      actions: using,
      projects: [{ id: 'project-1', name: 'Project' }],
      testIdFor: rowId,
      ...(withSettings && { onOpenSettings: () => undefined }),
    });
  expect(menu(actions, true).map((item) => item.key)).toEqual([
    'settings',
    'archive',
  ]);
  menu(actions, true)
    .find((item) => item.key === 'archive')
    ?.onSelect?.();
  expect(archived).toEqual([BOT_ID]);
  expect(
    menu({ ...actions, placementWritable: true }, false).map(
      (item) => item.key,
    ),
  ).toEqual(['pin-to-top', 'pin-to-project', 'hide-from-sidebar', 'archive']);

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
    root.render(<PlacementProbe client={standIn(remoteBots)} />);
  });
  expect(placement()).toBe('true/false');
  act(() => {
    root.render(
      <PlacementProbe
        client={standIn({ ...remoteBots, servesPlacement: true })}
      />,
    );
  });
  expect(placement()).toBe('true/true');

  renderRow(undefined, { ...actions, archive: null }, () => false);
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
  expect(rows.children).toHaveLength(2);
  for (const wrapper of rows.children) expect(wrapper.children).toHaveLength(1);
  for (const id of [APP_ADVISOR_BOT_ID, BOT_ID])
    expect(
      rows.querySelectorAll(`[data-testid="sidebar-bot-${id}"]`),
    ).toHaveLength(1);
  const row = container.querySelector(`[data-testid="sidebar-bot-${BOT_ID}"]`);
  const target =
    row?.querySelector('button, [role="button"], a') ?? row ?? null;
  if (!(target instanceof HTMLElement)) throw new Error('No Bot row');
  act(() => target.click());
  expect(opened).toEqual([BOT_ID]);
});

const findByTestId = (id: string): HTMLElement | null =>
  document.querySelector(`[data-testid="${id}"]`);

const click = (id: string): void => {
  const target = findByTestId(id);
  if (target === null) throw new Error(`No ${id}`);
  act(() => target.click());
};

const refocus = (): Promise<void> =>
  act(async () => {
    window.dispatchEvent(new Event('focus'));
  });

const triggersTab = (
  props: Pick<WebBotTriggersTabProps, 'read'> & Partial<WebBotTriggersTabProps>,
): JSX.Element => (
  <WebBotTriggersTab
    botId={BOT_ID}
    botName="Helper"
    hasPinnedProjects={false}
    repositories={[]}
    slack={null}
    deviceId={null}
    onOpenPath={() => undefined}
    {...props}
  />
);

type ScheduleRow = Extract<BotSchedulesRead, { status: 'ok' }>['rows'][number];
const routine = (
  id: string,
  name: string,
  expression: string,
  status: ScheduleRow['status'],
  extra: Partial<ScheduleRow> = {},
): ScheduleRow => ({
  id,
  name,
  kind: 'chat',
  schedule: { kind: 'cron', expression },
  status,
  local: true,
  switchable: true,
  ...extra,
});

it("shows a custom Bot's triggers read-only, without its webhook URL, and drops a read that answers after another Bot shows (CAN-10466)", async () => {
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
  act(() => {
    root.render(
      <ReadOnlyBotSettingsDialog
        snapshot={{ status: 'ready', bots: [pinnedBot], writable: false }}
        botId={BOT_ID}
        projects={[{ id: 'p-1', name: 'canopy' }]}
        triggers={(slack) => triggersTab({ read, slack })}
        onClose={() => undefined}
      />,
    );
  });
  expect(document.body.textContent).toContain('Pinned projects');
  expect(document.body.textContent).toContain('canopy');
  click('bot-settings-settings-tab-triggers');
  expect(asked).toEqual([BOT_ID]);
  expect(findByTestId('bot-settings-triggers-skeleton')).not.toBeNull();
  await act(async () => replies[0]?.(okReply));
  click('bot-settings-triggers-tab-linear');
  expect(
    findByTestId('bot-settings-triggers-read-only')?.textContent,
  ).toContain('Change this Bot’s triggers in the app on your computer.');
  const assigned = findByTestId('bot-settings-triggers-linear-event-assigned');
  expect(assigned?.getAttribute('aria-checked')).toBe('true');
  expect(assigned).toHaveProperty('disabled', true);
  click('bot-settings-triggers-tab-github');
  expect(findByTestId('bot-settings-triggers-github-setup')).toBeNull();
  click('bot-settings-triggers-tab-webhook');
  expect(
    findByTestId('bot-settings-triggers-webhook-url-read-only')?.textContent,
  ).toBe('A URL is set. Copy it in the app on your computer.');
  expect(findByTestId('bot-settings-triggers-webhook-url')).toBeNull();
  click('bot-settings-triggers-tab-gmail');
  expect(
    findByTestId('bot-settings-triggers-gmail-unknown')?.textContent,
  ).toContain('Gmail settings can’t be shown for this computer.');
  await refocus();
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
  const from = findByTestId('bot-settings-triggers-gmail-from');
  expect(from?.textContent).toBe('billing@example.com, @example.org');
  expect(from?.classList.contains('ph-no-capture')).toBe(true);
  expect(
    findByTestId('bot-settings-triggers-gmail-event-new_mail'),
  ).toHaveProperty('disabled', true);
  expect(
    findByTestId('bot-settings-triggers-gmail-status')?.textContent,
  ).toContain(
    'Gmail isn’t connected in Claude, or you aren’t logged in to Claude.',
  );
  for (const action of ['check', 'connect', 'more'])
    expect(findByTestId(`bot-settings-triggers-gmail-${action}`)).toBeNull();
  await refocus();
  await act(async () => replies[2]?.({ status: 'off' }));
  expect(findByTestId('bot-settings-triggers-off')?.textContent).toBe(
    'Bot triggers are off on your computer.',
  );

  const byBot = new Map<string, (reply: BotTriggersRead | null) => void>();
  const tab = (botId: string): JSX.Element =>
    triggersTab({
      read: (id) => new Promise((resolve) => byBot.set(id, resolve)),
      botId,
    });
  act(() => root.render(tab('bot_a')));
  act(() => root.render(tab('bot_b')));
  await act(async () => byBot.get('bot_a')?.({ status: 'off' }));
  expect(findByTestId('bot-settings-triggers-off')).toBeNull();
  await act(async () => byBot.get('bot_b')?.(null));
  expect(findByTestId('bot-settings-triggers-load-error')).not.toBeNull();
});

it("shows a custom Bot's schedules read-only in Triggers, and drops a read that answers after another Bot shows (CAN-10513)", async () => {
  const replies = new Map<string, (reply: BotSchedulesRead | null) => void>();
  const read = (botId: string): Promise<BotSchedulesRead | null> =>
    new Promise((resolve) => replies.set(botId, resolve));
  act(() =>
    root.render(
      <ReadOnlyBotSettingsDialog
        snapshot={{ status: 'ready', bots: [bot], writable: false }}
        botId={BOT_ID}
        projects={[]}
        triggers={() => null}
        schedules={() => <WebBotSchedulesTab read={read} botId={BOT_ID} />}
        onClose={() => undefined}
      />,
    ),
  );
  click('bot-settings-settings-tab-triggers');
  await act(async () =>
    replies.get(BOT_ID)?.({
      status: 'ok',
      timeZone: 'Asia/Tokyo',
      rows: [
        routine(
          'routine-1',
          'Morning summary',
          '0 9 * * 1-5',
          { kind: 'on' },
          { nextRunAt: '2099-01-05T00:00:00.000Z' },
        ),
        routine(
          'routine-2',
          'Shared digest',
          '0 8 * * *',
          { kind: 'held', hold: 'shared-bot' },
          { switchable: false },
        ),
      ],
    }),
  );
  expect(
    findByTestId('bot-settings-schedules-read-only')?.textContent,
  ).toContain('Change this Bot’s schedules in the app on your computer.');
  expect(
    findByTestId('bot-settings-schedules-row-routine-1-when')?.textContent,
  ).toBe('Every weekday at 09:00');
  expect(findByTestId('bot-settings-schedules-time-zone')?.textContent).toBe(
    'Times are in Tokyo time (UTC+9).',
  );
  expect(
    findByTestId('bot-settings-schedules-row-routine-2-status')?.textContent,
  ).toContain('Came with a shared Bot');
  for (const id of ['routine-1', 'routine-2']) {
    expect(findByTestId(`bot-settings-schedules-row-${id}-switch`)).toBeNull();
    expect(findByTestId(`bot-settings-schedules-row-${id}-more`)).toBeNull();
    expect(findByTestId(`bot-settings-schedules-row-${id}-review`)).toBeNull();
  }
  expect(findByTestId('bot-settings-schedules-new')).toBeNull();
  await refocus();
  await act(async () => replies.get(BOT_ID)?.({ status: 'unsupported' }));
  expect(findByTestId('bot-settings-schedules-unsupported')?.textContent).toBe(
    'Update the app on your computer to see this Bot’s schedules here.',
  );
  await refocus();
  await act(async () => replies.get(BOT_ID)?.(null));
  click('bot-settings-schedules-retry');
  await act(async () => replies.get(BOT_ID)?.({ status: 'off' }));
  expect(findByTestId('bot-settings-schedules-off')?.textContent).toBe(
    'Bots are off on your computer.',
  );

  act(() => root.render(<WebBotSchedulesTab read={read} botId="bot_a" />));
  act(() => root.render(<WebBotSchedulesTab read={read} botId="bot_b" />));
  await act(async () => replies.get('bot_a')?.({ status: 'off' }));
  expect(findByTestId('bot-settings-schedules-off')).toBeNull();
  await act(async () =>
    replies.get('bot_b')?.({ status: 'ok', timeZone: 'UTC', rows: [] }),
  );
  expect(findByTestId('bot-settings-schedules-empty')?.textContent).toContain(
    'No schedules yet',
  );
});

it("shows a Bot's Telegram tab read-only against the controlled computer (CAN-10499)", async () => {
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
  const host = standIn<SettingsUiHost>({
    client: {
      read: (operation: string) =>
        operation === 'account.telegram.link.read'
          ? Promise.resolve(links())
          : Promise.reject(new Error(`Unexpected operation: ${operation}`)),
    },
  });
  let answersTelegram: boolean | undefined = true;
  const read = (): Promise<BotTriggersRead | null> =>
    Promise.resolve({
      status: 'ok',
      triggers: { linear: null, github: null, webhook: null },
      ...(answersTelegram === undefined ? {} : { answersTelegram }),
    });
  const opened: string[] = [];
  await act(async () =>
    root.render(
      <SettingsHostProvider host={host}>
        {triggersTab({
          read,
          botId: 'bot_telegram_tab',
          deviceId: 'device-studio',
          onOpenPath: (path) => opened.push(path),
        })}
      </SettingsHostProvider>,
    ),
  );
  click('bot-settings-triggers-tab-telegram');
  expect(
    findByTestId('bot-settings-triggers-telegram-status')?.textContent,
  ).toBe('Connected as @helper_person on Studio Mac.');
  const answers = findByTestId('bot-settings-triggers-telegram-answers');
  expect(answers?.getAttribute('aria-checked')).toBe('true');
  expect(answers).toHaveProperty('disabled', true);
  click('bot-settings-triggers-telegram-manage');
  expect(opened).toEqual([
    settingsRouteToPath({ scope: 'account', page: 'integrations' }),
  ]);
  linked = laptop;
  await refocus();
  const elsewhere = findByTestId(
    'bot-settings-triggers-telegram-step-elsewhere',
  );
  expect(elsewhere?.textContent).toContain('Telegram goes to Work laptop');
  expect(elsewhere?.textContent).toContain(
    'Helper runs on Studio Mac, so it doesn’t get these messages.',
  );
  expect(findByTestId('bot-settings-triggers-telegram-answers')).toBeNull();
  linked = studio;
  answersTelegram = undefined;
  await refocus();
  expect(
    findByTestId('bot-settings-triggers-telegram-answers')?.getAttribute(
      'aria-checked',
    ),
  ).toBe('false');
  expect(
    findByTestId('bot-settings-triggers-telegram-answers-unknown')?.textContent,
  ).toBe('Update the app on your computer to see this here.');
});

type LoadedRemoteSettings = NonNullable<
  Awaited<ReturnType<OrchestratorRemoteSettingsSource['onLoad']>>
>;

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

it("shows the default Bot's triggers read-only in its web settings, with no Telegram (CAN-10646)", async () => {
  const settingsReads: string[] = [];
  const host = standIn<SettingsUiHost>({
    client: {
      read: (operation: string) => {
        settingsReads.push(operation);
        return Promise.reject(new Error('not asked'));
      },
    },
  });
  const read = async (botId: string): Promise<BotTriggersRead | null> => {
    if (botId !== APP_ADVISOR_BOT_ID) return null;
    return {
      status: 'ok',
      triggers: {
        linear: null,
        github: null,
        webhook: { events: { call: true }, urlSet: true },
      },
    };
  };
  const abort = new AbortController();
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
                  triggers: (slack: ReactNode | null): ReactNode =>
                    triggersTab({
                      read,
                      botId: APP_ADVISOR_BOT_ID,
                      botName: 'Orchestrator',
                      slack,
                      deviceId: 'device-studio',
                    }),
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
  await render(false);
  expect(
    findByTestId('remote-control-app-advisor-settings-tab-triggers'),
  ).toBeNull();
  await render(true);
  await act(async () =>
    findByTestId('remote-control-app-advisor-settings-tab-triggers')?.click(),
  );
  expect(findByTestId('default-bot-schedules')).not.toBeNull();
  expect(findByTestId('bot-settings-triggers-tab-webhook')).not.toBeNull();
  expect(findByTestId('bot-settings-triggers-tab-telegram')).toBeNull();
  expect(settingsReads).not.toContain('account.telegram.link.read');
});

describe('settings save errors', () => {
  const rpc = (
    message: string,
    code: string,
    operationFailure?: ConstructorParameters<
      typeof DirectControlError
    >[0]['operationFailure'],
  ): DirectControlError =>
    new DirectControlError({
      name: 'RpcRemoteError',
      message,
      code,
      ...(operationFailure && { operationFailure }),
    });
  const hostUncertain = rpc('May have completed.', 'app.unexpected', {
    status: 'unavailable',
    retry: { kind: 'never' },
  });
  const copy = (error: unknown): string =>
    settingsActionErrorCopy(error, { action: 'save settings' });

  it('tells a save that may have completed to refresh first, and every other failure to try again', () => {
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
    const hostileError = new Error('boom');
    Object.defineProperty(hostileError, 'name', {
      get(): string {
        throw new Error('throwing name getter');
      },
    });
    for (const uncertain of [
      hostUncertain,
      new DirectControlError({
        name: 'RemoteTransportDisconnectedError',
        message: 'Connection lost.',
        code: 'remote_transport_disconnected',
        outcome: 'unknown',
      }),
      new RemoteTransportDisconnectedError('app-advisor:settings-patch'),
      rpc('Too slow.', 'timeout'),
      rpc('Timed out.', 'app.unexpected', {
        status: 'deadline_exceeded',
        retry: { kind: 'after_refresh' },
      }),
      restoredLocalIpc,
    ])
      expect(copy(uncertain)).toBe(SETTINGS_UNCERTAIN_ERROR_COPY);
    for (const certain of [
      rpc('Unavailable.', 'app.unexpected', {
        status: 'capability_unavailable',
        retry: { kind: 'never' },
      }),
      rpc('Outage.', 'app.unexpected', {
        status: 'unavailable',
        retry: { kind: 'same_request', delayMs: 1_000 },
      }),
      hostileError,
    ])
      expect(copy(certain)).toBe("Couldn't save settings. Try again.");
  });

  it('shows refresh-first copy instead of retry after an unconfirmed daemon save (CAN-9910)', async () => {
    const save = jest.fn().mockRejectedValue(hostUncertain);
    await act(async () => {
      root.render(
        <OrchestratorRemoteSettingsModal
          onClose={jest.fn()}
          brandDisplayName="Canopy"
          onLoad={() =>
            loadedRemoteSettings(new AbortController().signal, save)
          }
        />,
      );
    });
    act(() =>
      findByTestId(
        'remote-control-app-advisor-settings-tab-instructions',
      )?.click(),
    );
    const editor = findByTestId(
      'remote-control-app-advisor-settings-claude-md',
    );
    if (!(editor instanceof HTMLTextAreaElement))
      throw new Error('Instructions textarea not found');
    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      valueSetter?.call(editor, '# Updated instructions');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      findByTestId('remote-control-app-advisor-settings-save')?.click(),
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(SETTINGS_UNCERTAIN_ERROR_COPY);
    expect(document.body.textContent).not.toContain(
      "Couldn't save settings. Try again.",
    );
  });
});

it("shows a Bot's mode read only under its composer, and hides it where the computer has Bot modes off", async () => {
  let reply: BotModeRead | null = {
    status: 'ok',
    botMode: {
      mode: 'asks-first',
      source: 'bot',
      cappedByOrg: true,
      org: { name: 'Acme', known: true },
    },
  };
  const asked: string[] = [];
  const source = {
    connected: true,
    read: async (botId: string): Promise<BotModeRead | null> => {
      asked.push(botId);
      return reply;
    },
    subscribe: (): (() => void) => () => undefined,
  };
  const { client } = fakeComputer();
  const show = async (
    next: BotModeRead | null,
    projectId?: string,
  ): Promise<void> => {
    reply = next;
    act(() =>
      root.render(
        <WebBotModeContext.Provider
          key={`${projectId}-${next?.status ?? 'offline'}`}
          value={source}
        >
          <CanopyClientProvider client={client}>
            <ChatPanel
              chatId="chat-1"
              receivingContext={
                projectId === undefined
                  ? { kind: 'bot', botId: bot.botId }
                  : { kind: 'project', projectId }
              }
              renderTranscript={() => null}
              renderComposer={() => <WebBotModeLabel projectId={projectId} />}
            />
          </CanopyClientProvider>
        </WebBotModeContext.Provider>,
      ),
    );
    await settle();
  };
  await show(reply, 'project-1');
  expect(asked).toEqual([]);
  expect(container.textContent).toBe('');
  await show(reply);
  expect(asked).toEqual([BOT_ID]);
  expect(container.textContent).toBe('Asks first');
  await show(reply, projectIdForBotId(bot.botId));
  expect(container.textContent).toBe('Asks first');
  expect(container.querySelector('input, button, [role="radio"]')).toBeNull();
  const explained = (): string | null | undefined => {
    const label = findByTestId('bot-mode-effective');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
      label?.focus();
    });
    expect(document.activeElement).toBe(label);
    return document.querySelector('[role="tooltip"]')?.textContent;
  };
  expect(explained()).toBe(
    'Bot mode, limited by Acme. Change it in the app on your computer',
  );
  for (const status of ['off', 'unsupported'] as const) {
    await show({ status });
    expect(container.textContent).toBe('');
  }
  for (const failed of [null, { status: 'unreadable' }] as const) {
    await show(failed);
    expect(container.textContent).toBe('Couldn’t load Bot modeTry again');
  }
  reply = {
    status: 'ok',
    botMode: {
      mode: 'autopilot',
      source: 'personal-default',
      cappedByOrg: false,
      org: null,
    },
  };
  click('bot-mode-retry');
  await settle();
  expect(container.textContent).toBe('Autopilot');
  expect(explained()).toContain('your default');
});

it.each([
  [false, 'What would you like me to work on?'],
  [true, 'Plans work and runs it across your projects.'],
])(
  "opens a Bot's settings from its empty chat, whatever its mode is doing (the default Bot: %s)",
  (isDefault, job) => {
    const changedMode = jest.fn();
    for (const mode of [
      undefined,
      'loading',
      { label: 'Asks first', onEdit: changedMode },
    ] as const) {
      const opened = jest.fn();
      act(() =>
        root.render(
          <BotEmptyState
            avatar={null}
            name="CI fixer"
            isDefault={isDefault}
            description={null}
            {...(mode === undefined ? {} : { mode })}
            onEdit={opened}
          />,
        ),
      );
      expect(findByTestId('bot-empty-job')?.textContent).toBe(job);
      expect(findByTestId('bot-empty-tile-customize')?.textContent).toContain(
        'CI fixer',
      );
      click('bot-empty-tile-customize');
      expect(opened).toHaveBeenCalledTimes(1);
      expect(changedMode).not.toHaveBeenCalled();
      const change = findByTestId('bot-empty-tile-mode-change');
      expect(change !== null).toBe(typeof mode === 'object');
      if (change) click('bot-empty-tile-mode-change');
      expect(changedMode).toHaveBeenCalledTimes(change ? 1 : 0);
      expect(opened).toHaveBeenCalledTimes(1);
    }
  },
);
