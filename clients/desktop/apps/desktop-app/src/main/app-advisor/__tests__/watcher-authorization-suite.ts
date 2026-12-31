import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import {
  arm,
  armChatWatcher,
  armEach,
  chatIn,
  DEFAULTS_PROJECT,
  DEFAULTS_WORKTREE,
  EVERY_TRIGGER,
  everyKind,
  KINDS,
  LOST_ORGANIZATION,
  ORGANIZATION,
  PLACES,
  PROJECT,
  servers,
  storedWatchers,
  TASK,
  TIMEOUT_MS,
  UNREADABLE,
  UNUSABLE_SERVER,
  USABLE_SERVER,
  useDaemonChats,
  WORKTREE,
  type ArmHost,
  type Chat,
  type Scope,
} from './watcher-chat-owners';

type Facts = Partial<PersistedChatTab>;

const CODE_CHATS: Scope = { projectId: PROJECT, worktreeId: WORKTREE };

const DESTINATIONS: ReadonlyArray<
  readonly [string, (host: ArmHost) => Promise<Scope>]
> = [
  [
    "a custom Bot's Work Entry",
    async ({ createBot }) => ({
      projectId: await createBot(),
      worktreeId: TASK,
    }),
  ],
  ['an ordinary worktree', () => Promise.resolve(CODE_CHATS)],
];

const GONE =
  "This Bot chat was deleted or archived, so a watcher can't wake it. Arm the watcher from a Bot chat that is open.";
const TERMINAL =
  "This Bot chat uses the terminal interface, which can't receive watcher messages. Arm the watcher from a Bot chat that uses the chat interface.";
const NOT_AVAILABLE =
  "A selected MCP server is missing or unavailable, so this didn't run. Check the selected capabilities and choose it again.";
const MISSING = "Something this needs is missing, so it didn't run.";
const NO_ACCESS = 'You no longer have access to something this uses.';
const DAMAGED = "This chat's saved settings are damaged.";
const heldFor = (why: string): string =>
  `The chat cannot take the watcher's message yet. ${why}`;
const UNCONFIRMED =
  "Couldn't confirm where something this uses came from, so it didn't run.";

const organizationSkill = (id: string): Facts['pluginSelections'] => ({
  collectionIds: [],
  pluginRefs: [],
  skillRefs: [{ sourceId: `org:${id}`, skillName: 'skill' }],
});

let chats = 0;
async function storeChat(
  { storeChats }: ArmHost,
  scope: Scope,
  facts: Facts = {},
): Promise<Chat> {
  const chatId = `facts-${String((chats += 1))}`;
  await storeChats(scope, { [chatId]: facts });
  return { ...scope, chatId };
}

const rowsOf = async (
  host: ArmHost,
  chat: Chat,
): ReturnType<typeof storedWatchers> =>
  (await storedWatchers(host.watchers)).filter(
    ({ destination }) => destination.chatId === chat.chatId,
  );

async function deliverEach(
  host: ArmHost,
  chat: Chat,
): Promise<Record<string, string>> {
  const answers: Record<string, string> = {};
  for (const row of await rowsOf(host, chat))
    answers[row.trigger] = await host.authorizeWatcherDelivery(row).then(
      () => 'allowed',
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );
  return answers;
}

const everyTrigger = (answer: string): Record<string, string> =>
  Object.fromEntries(EVERY_TRIGGER.map((trigger) => [trigger, answer]));

export function registerWatcherAuthorizationGolden(): void {
  describe('CAN-9905: watchers are authorized from the chat they wake', () => {
    const opened = useDaemonChats();
    const botHome = async ({ createBot }: ArmHost): Promise<Scope> => ({
      projectId: await createBot(),
      worktreeId: BOT_PRIMARY_SCOPE_ID,
    });
    const armFrom = async (
      scope: Scope,
      facts: Facts,
    ): ReturnType<typeof armEach> =>
      armEach(opened().watchers, await storeChat(opened(), scope, facts));

    it.each(PLACES)(
      "refuses every kind from a custom Bot's archived, gone or terminal-backed chat in %s",
      async (_place, worktreeId) => {
        const { watchers, createBot } = opened();
        const projectId = await createBot();
        const armBotChat = (chat: string): ReturnType<typeof armEach> =>
          armEach(watchers, {
            projectId,
            worktreeId,
            chatId: chatIn(worktreeId, chat),
          });
        expect({
          archived: await armBotChat('archived'),
          gone: await armBotChat('gone'),
          terminal: await armBotChat('terminal'),
          auto: await armBotChat('auto'),
        }).toEqual({
          archived: everyKind(GONE),
          gone: everyKind(GONE),
          terminal: everyKind(TERMINAL),
          auto: everyKind(TERMINAL),
        });
        expect(
          (await storedWatchers(watchers)).filter(
            ({ destination }) => destination.projectId === projectId,
          ),
        ).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it.each(DESTINATIONS)(
      'arms every kind from a chat in %s, and allows its delivery',
      async (_name, destination) => {
        const host = opened();
        const chat = await storeChat(host, await destination(host), {
          pluginSelections: servers(USABLE_SERVER),
        });
        expect(await armEach(host.watchers, chat)).toEqual(
          everyKind('created'),
        );
        expect(await deliverEach(host, chat)).toEqual({
          ...everyTrigger('allowed'),
          worktree_pipeline_completion: UNCONFIRMED,
        });
      },
      TIMEOUT_MS,
    );

    it.each(DESTINATIONS)(
      'refuses every kind from a chat in %s whose plugin or Agent may not run',
      async (_name, destination) => {
        const scope = await destination(opened());
        expect({
          plugin: await armFrom(scope, {
            pluginSelections: servers(USABLE_SERVER, UNUSABLE_SERVER),
          }),
          agent: await armFrom(scope, { model: 'agent_model_gone' }),
        }).toEqual({
          plugin: everyKind(NOT_AVAILABLE),
          agent: everyKind(MISSING),
        });
      },
      TIMEOUT_MS,
    );

    it.each(DESTINATIONS)(
      'refuses delivery to a chat in %s that took such a plugin since',
      async (_name, destination) => {
        const host = opened();
        const chat = await storeChat(host, await destination(host));
        expect(await armEach(host.watchers, chat)).toEqual(
          everyKind('created'),
        );
        await host.rewriteChat(chat, {
          pluginSelections: servers(UNUSABLE_SERVER),
        });
        expect(await deliverEach(host, chat)).toEqual(
          everyTrigger(NOT_AVAILABLE),
        );
      },
      TIMEOUT_MS,
    );

    it(
      "holds a chat's own wakeups and commands to its organization, and refuses one whose access is gone",
      async () => {
        const host = opened();
        const scope = await botHome(host);
        const kept = await storeChat(host, scope, {
          executionContext: `org:${ORGANIZATION}`,
          pluginSelections: organizationSkill(ORGANIZATION),
        });
        const personal = await arm(host.watchers, 'pipeline', kept);
        expect(personal).not.toBe('created');
        expect(await armEach(host.watchers, kept)).toEqual({
          ...everyKind(personal),
          wakeup: 'created',
          command: 'created',
        });
        const rows = await rowsOf(host, kept);
        expect(rows.map(({ executionContext }) => executionContext)).toEqual([
          `org:${ORGANIZATION}`,
          `org:${ORGANIZATION}`,
        ]);
        expect(await deliverEach(host, kept)).toEqual({
          scheduled_wakeup: 'allowed',
          command_watch_resolved: 'allowed',
        });
        for (const row of rows)
          await expect(
            host.authorizeWatcherDelivery({
              ...row,
              executionContext: `org:${LOST_ORGANIZATION}`,
            }),
          ).rejects.toThrow(NO_ACCESS);
        expect(
          await armFrom(scope, {
            executionContext: `org:${LOST_ORGANIZATION}`,
          }),
        ).toEqual({
          ...everyKind('created'),
          wakeup: NO_ACCESS,
          command: NO_ACCESS,
        });
      },
      TIMEOUT_MS,
    );

    it(
      'runs a chat watcher in the organization of the chat it watches',
      async () => {
        const host = opened();
        const chat = await storeChat(host, await botHome(host));
        const watch = async (facts: Facts): Promise<string> =>
          armChatWatcher(
            host.watchers,
            chat,
            await storeChat(host, CODE_CHATS, facts),
          );
        expect(await watch({})).toBe('created');
        expect(
          await watch({ executionContext: `org:${LOST_ORGANIZATION}` }),
        ).toBe(NO_ACCESS);
        expect(await watch({ executionContext: `org:${ORGANIZATION}` })).toBe(
          'created',
        );
        expect(
          (await rowsOf(host, chat)).map(
            ({ executionContext }) => executionContext,
          ),
        ).toEqual(['personal', `org:${ORGANIZATION}`]);
      },
      TIMEOUT_MS,
    );

    it(
      "counts the project's default plugins a chat inherits, less the ones it turned off",
      async () => {
        const scope = {
          projectId: DEFAULTS_PROJECT,
          worktreeId: DEFAULTS_WORKTREE,
        };
        expect({
          inherits: await armFrom(scope, { inheritedPluginDefaultsVersion: 1 }),
          turnedOff: await armFrom(scope, {
            inheritedPluginDefaultsVersion: 1,
            disabledGlobalPluginSelections: servers(UNUSABLE_SERVER),
          }),
        }).toEqual({
          inherits: everyKind(NOT_AVAILABLE),
          turnedOff: everyKind('created'),
        });
      },
      TIMEOUT_MS,
    );

    it(
      'never arms after a chat read that failed, whichever read it was',
      async () => {
        const host = opened();
        const chat = await storeChat(host, await botHome(host));
        const activeRows = async (): Promise<string[]> =>
          (await rowsOf(host, chat))
            .filter(({ status }) => status === 'active')
            .map(({ id }) => id);
        for (const kind of ['pipeline', 'wakeup']) {
          const armed = await activeRows();
          let failures = 0;
          for (;;) {
            const lift = host.failRead(chat.projectId, failures + 1);
            const answer = await arm(host.watchers, kind, chat);
            if (!lift()) {
              expect(answer).toBe('created');
              break;
            }
            failures += 1;
            expect(answer).toBe(UNREADABLE);
            expect(await activeRows()).toEqual(armed);
          }
          expect(failures).toBeGreaterThan(4);
        }
      },
      TIMEOUT_MS,
    );

    it.each(DESTINATIONS)(
      'refuses arming from and delivery to a chat in %s while core-daemon is away or has no such read',
      async (_name, destination) => {
        const host = opened();
        const chat = await storeChat(host, await destination(host));
        const fresh = await storeChat(host, chat);
        await armEach(host.watchers, chat);
        expect(await rowsOf(host, chat)).toHaveLength(KINDS.length);
        for (const failure of [new Error('The daemon is away.'), null]) {
          const lift = host.failSessions(failure);
          try {
            const why = failure
              ? 'The daemon is away.'
              : 'This background service has no such read.';
            expect(await armEach(host.watchers, fresh)).toEqual(everyKind(why));
            expect(await deliverEach(host, chat)).toEqual(
              everyTrigger(heldFor(why)),
            );
          } finally {
            lift();
          }
        }
        expect(await rowsOf(host, fresh)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it.each([
      [
        'a damaged list of plugins',
        { pluginSelections: { ...servers(), mcpServerRefs: 'server-off' } },
      ],
      ['damaged plugin opt-outs', { disabledGlobalPluginSelections: 'x' }],
      ['a damaged execution context', { executionContext: { org: 1 } }],
      ['a damaged model', { model: 7 }],
    ])(
      'refuses a chat with %s, never as one without plugins or as Personal',
      async (_name, damage) => {
        const host = opened();
        const armed = await storeChat(host, CODE_CHATS);
        expect(await armEach(host.watchers, armed)).toEqual(
          everyKind('created'),
        );
        const fresh = await storeChat(host, CODE_CHATS);
        for (const chat of [armed, fresh])
          await host.rewriteChat(chat, damage as unknown as Facts);
        expect({
          arming: await armEach(host.watchers, fresh),
          delivery: await deliverEach(host, armed),
        }).toEqual({
          arming: everyKind(DAMAGED),
          delivery: everyTrigger(heldFor(DAMAGED)),
        });
        expect(await rowsOf(host, fresh)).toEqual([]);
      },
      TIMEOUT_MS,
    );
  });
}
