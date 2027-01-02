import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import type { SingleRepoSidebarItem } from '@canopy/desktop-shared/types';
import { qualifyId } from '@canopy/protocol/authority-qualified-id';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BotIdentityDirectoryProvider,
  createBotIdentityDirectory,
} from '@canopy/ui-shared/components';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { invalidateAiCreditsUsageCache } from '@/hooks/useAiCreditsUsage';
import { useChatStore } from '@/stores/chatStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { BOT_FIRST_ONBOARDING_MARKER } from '../../onboarding/first-run-marker';
import { HomeSurface } from '../HomeSurface';
import { refreshBotFirstOnboarding, useHomeBotTarget } from '../homeBotTarget';
import {
  installHomeDraftPersistence,
  returnHomeDraft,
} from '../homeDraftPersistence';

const SAVED = 'canopy:home-draft:v1:';
const TEXT = 'Plan the picker';
const ASIDE = 'An earlier thought';
const EARLIER = 'Fix the checkout';
const EARLIER_ASIDE = 'Ask about taxes';
const SENT = 'Ship the banner';
const OTHERS = 'Someone else’s idea';
const FILE = { filename: 'plan.pdf', absolutePath: '/tmp/plan.pdf' };
const MENTION = {
  displayPath: 'docs/plan.md',
  absolutePath: '/repos/shop/docs/plan.md',
  kind: 'file',
  textStart: TEXT.length + 1,
};

const FIRST: SingleRepoSidebarItem = {
  type: 'single-repo',
  id: 'project-docs',
  name: 'Docs',
  repoPath: '/repos/docs',
  color: 'blue',
  worktrees: [],
  collapsed: false,
  order: 0,
};
const CHOSEN: SingleRepoSidebarItem = {
  ...FIRST,
  id: 'project-shop',
  name: 'Shop',
  repoPath: '/repos/shop',
  order: 1,
};

const ORCHESTRATOR = createBotIdentityDirectory([
  {
    botId: APP_ADVISOR_BOT_ID,
    name: 'Orchestrator',
    glyph: { kind: 'default' },
  },
]);

type Owner = string | undefined;
const WITHOUT_ID = 'account:';

const subscribes = (name: string | symbol): boolean =>
  /^(?:on|watch)[A-Z]/.test(String(name));
const noStop = (): (() => void) => () => undefined;
const noAnswer = (): Promise<never> => new Promise(() => undefined);

function group(methods: Record<string, unknown>): object {
  return new Proxy(methods, {
    get: (own, name): unknown =>
      name === 'then'
        ? undefined
        : (Reflect.get(own, name) ?? (subscribes(name) ? noStop : noAnswer)),
  });
}

function bridge(groups: Record<string, unknown>): object {
  return new Proxy(groups, {
    get: (own, name): unknown =>
      Reflect.get(own, name) ??
      new Proxy(subscribes(name) ? noStop : noAnswer, {
        get: (_call, method): unknown =>
          subscribes(method) ? noStop : noAnswer,
      }),
  });
}

const settle = (work: () => void): Promise<void> =>
  act(async () => {
    work();
    for (let turn = 0; turn < 30; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });

function accountOf(owner: Owner): object {
  if (owner === undefined) return { read: 'unavailable', hasApiKey: false };
  if (owner === 'signed-out') return { read: 'ok', hasApiKey: false };
  const [kind, id] = owner.split(':');
  return {
    read: 'ok',
    hasApiKey: true,
    authMode: kind === 'guest' ? 'guest' : 'oauth',
    credentialSource: kind === 'guest' ? 'guest' : 'oauth_desktop',
    ...(id ? { account: { id } } : {}),
  };
}

function SendsTo(): JSX.Element {
  return (
    <output data-testid="sends-to">
      {useHomeBotTarget().selected ? 'bot' : 'project'}
    </output>
  );
}

export function registerNewTaskSignInSuite(): void {
  describe('New task when the account changes', () => {
    const before = {
      chats: useChatStore.getState(),
      context: useWorkspaceContextStore.getState(),
      home: useHomeComposerStore.getState(),
      navigation: useNavigationStore.getState(),
      projects: useProjectsStore.getState(),
    };
    const globals = new Map<string, PropertyDescriptor | undefined>();
    const provide = (key: string, value: unknown): void => {
      globals.set(key, Object.getOwnPropertyDescriptor(window, key));
      Object.defineProperty(window, key, {
        configurable: true,
        writable: true,
        value,
      });
    };
    let signedIn: Owner;
    let unreadable = false;
    let loadAccount: unknown;
    let open: { readonly host: HTMLElement; readonly root: Root } | null = null;

    function becomes(owner: Owner): void {
      signedIn = owner;
      useWorkspaceContextStore.setState((state) => ({
        identityGeneration: (state.identityGeneration ?? 0) + 1,
        accountEpoch: state.accountEpoch + 1,
        messageOwner: owner === WITHOUT_ID ? undefined : owner,
        messageOwnerEnrichedFrom: undefined,
      }));
    }

    async function openHome(): Promise<void> {
      const host = document.body.appendChild(document.createElement('div'));
      const root = createRoot(host);
      open = { host, root };
      await settle(() =>
        root.render(
          <CanopyClientProvider client={ipcCanopyClient}>
            <BotIdentityDirectoryProvider directory={ORCHESTRATOR}>
              <HomeSurface variant="page" />
              <SendsTo />
            </BotIdentityDirectoryProvider>
          </CanopyClientProvider>,
        ),
      );
    }

    async function quit(): Promise<void> {
      if (open === null) return;
      const { host, root } = open;
      open = null;
      window.dispatchEvent(new Event('pagehide'));
      await settle(() => root.unmount());
      host.remove();
      installHomeDraftPersistence()();
      useHomeComposerStore.setState(before.home, true);
    }

    const shown = (testId: string): string => {
      const element = open?.host
        .querySelector(`[data-testid="${testId}"]`)
        ?.cloneNode(true);
      if (!(element instanceof Element)) throw new Error(`No ${testId}`);
      for (const filler of Array.from(
        element.querySelectorAll(
          '[data-slate-placeholder], [data-slate-zero-width]',
        ),
      ))
        filler.remove();
      return (element.textContent ?? '').replace(/\uFEFF/g, '');
    };

    function newTask(): object {
      const state = useHomeComposerStore.getState();
      return {
        inChosenProject: state.workspaceId === CHOSEN.id,
        text: state.text,
        box: shown('home-composer-editor'),
        mentions: state.fileReferences.map((each) => each.absolutePath),
        files: state.attachments.map((each) => each.filename),
        aside: state.keptDrafts.map((each) => each.text),
        sendsTo: shown('sends-to'),
      };
    }

    const CLEARED = {
      inChosenProject: false,
      text: '',
      box: '',
      mentions: [],
      files: [],
      aside: [],
      sendsTo: 'bot',
    };

    const savedFor = (text: string): string[] =>
      Object.keys(window.localStorage)
        .filter((key) => key.startsWith(SAVED))
        .flatMap((key) =>
          (window.localStorage.getItem(key) ?? '')
            .split(text)
            .slice(1)
            .map(() => key.slice(SAVED.length)),
        );

    const saveDraftOf = (owner: string, text: string): void =>
      window.localStorage.setItem(
        `${SAVED}${owner}`,
        JSON.stringify({
          version: 1,
          owner,
          draft: {
            workspaceId: CHOSEN.id,
            mode: 'chat',
            text,
            fileReferences: [],
            attachments: [],
            cloudFileNames: [],
          },
        }),
      );

    const setAside = (): Promise<void> =>
      settle(() =>
        returnHomeDraft({
          workspaceId: CHOSEN.id,
          mode: 'chat',
          text: ASIDE,
          fileReferences: [],
          attachments: [],
        }),
      );

    const everywhere = (): string[] => {
      const { text, keptDrafts } = useHomeComposerStore.getState();
      return [text, ...keptDrafts.map((each) => each.text)]
        .filter((each) => each !== '')
        .sort();
    };

    async function writeMessage(): Promise<void> {
      await settle(() =>
        useHomeComposerStore
          .getState()
          .selectWorkspace(CHOSEN.id, { explicit: true }),
      );
      await settle(() =>
        useNavigationStore.getState().requestHomeComposerText(TEXT),
      );
      expect(newTask()).toEqual({
        ...CLEARED,
        inChosenProject: true,
        text: TEXT,
        box: TEXT,
        sendsTo: 'project',
      });
    }

    beforeEach(() => {
      unreadable = false;
      loadAccount = (): Promise<object> =>
        Promise.resolve(accountOf(unreadable ? undefined : signedIn));
      provide(
        'api',
        bridge({
          approvals: group({
            getResolvedDefault: () => Promise.resolve('ask'),
          }),
          remoteControl: group({ getContext: () => ({ mode: 'local' }) }),
          loadPreferences: () =>
            Promise.resolve({
              onboardingCompleted: [BOT_FIRST_ONBOARDING_MARKER],
            }),
          get loadCanopyCloudAccount(): unknown {
            return loadAccount;
          },
          experiments: {},
        }),
      );
      for (const key of [
        'agents',
        'canopyCore',
        'collections',
        'installedItems',
        'invocableInventory',
        'mcpServers',
        'pipelines',
        'plugins',

        'skillSuggestions',
        'skills',
      ])
        provide(key, group({}));
      provide('canopyClientTransport', {
        invoke: noAnswer,
        send: () => undefined,
        on: noStop,
      });
      provide('matchMedia', () => ({
        matches: false,
        addEventListener: (): void => undefined,
        removeEventListener: (): void => undefined,
      }));
      for (const key of ['IntersectionObserver', 'ResizeObserver'])
        provide(
          key,
          class {
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
          },
        );
      jest
        .spyOn(HTMLCanvasElement.prototype, 'getContext')
        .mockReturnValue(null);
      useProjectsStore.setState({
        projects: [FIRST, CHOSEN],
        hasHydratedProjects: true,
      });
      useNavigationStore.setState({ activePage: 'home' });
      useWorkspaceContextStore.setState({ hydrated: true });
      refreshBotFirstOnboarding();
    });

    afterEach(async () => {
      await quit();
      invalidateAiCreditsUsageCache();
      jest.restoreAllMocks();
      for (const key of Object.keys(window.localStorage))
        if (key.startsWith(SAVED)) window.localStorage.removeItem(key);
      useNavigationStore.setState(before.navigation, true);
      useProjectsStore.setState(before.projects, true);
      useChatStore.setState(before.chats, true);
      useWorkspaceContextStore.setState(
        ({ accountEpoch }) => ({ ...before.context, accountEpoch }),
        true,
      );
      for (const [key, own] of globals)
        if (own) Object.defineProperty(window, key, own);
        else Reflect.deleteProperty(window, key);
      globals.clear();
    });

    it('stays as it was when a signed-out person becomes a guest', async () => {
      becomes('signed-out');
      await openHome();
      await writeMessage();
      const { accountEpoch } = useWorkspaceContextStore.getState();
      const written = newTask();
      await settle(() => becomes('guest:one'));
      expect(newTask()).toEqual(written);
      expect(savedFor(TEXT)).toEqual(['guest:one']);
      expect(useWorkspaceContextStore.getState().accountEpoch).toBeGreaterThan(
        accountEpoch,
      );
    });

    it.each([
      ['signed-out', 'account:one'],
      ['guest:one', 'account:one'],
      ['guest:one', 'guest:two'],
      ['account:one', 'account:two'],
      ['account:one', 'signed-out'],
      ['guest:one', 'signed-out'],
      ['signed-out', undefined],
      [undefined, 'guest:one'],
    ])('is empty when %s becomes %s', async (from, to) => {
      becomes(from);
      await openHome();
      await writeMessage();
      await setAside();
      await settle(() => {
        useHomeComposerStore.setState({ attachments: [FILE] });
      });
      await settle(() => becomes(to));
      expect(newTask()).toEqual(CLEARED);
      expect(savedFor(ASIDE).filter((owner) => owner !== from)).toEqual([]);
    });

    it.each([
      ['had heard of the guest account', true],
      ['had not heard of the guest account yet', false],
    ])(
      'comes back once, with its files, after a restart of an app that %s',
      async (_when, heard) => {
        becomes('signed-out');
        await openHome();
        await writeMessage();
        await settle(() =>
          useHomeComposerStore.getState().restoreDraft({
            workspaceId: CHOSEN.id,
            mode: 'chat',
            text: `${TEXT} ${MENTION.displayPath}`,
            fileReferences: [MENTION],
            attachments: [FILE],
            notice: null,
          }),
        );
        const written = newTask();
        expect(written).toMatchObject({
          inChosenProject: true,
          mentions: [MENTION.absolutePath],
          files: [FILE.filename],
          sendsTo: 'project',
        });
        if (heard) await settle(() => becomes('guest:one'));
        await quit();
        becomes('guest:one');
        await openHome();
        expect(newTask()).toEqual(written);
        expect(savedFor(TEXT)).toEqual(['guest:one']);
      },
    );

    it.each([
      ['signs in while the app is open', true],
      ['is signed in at the next start', false],
    ])(
      'never gives a signed-out person’s messages to a full account that %s',
      async (_when, whileOpen) => {
        becomes('signed-out');
        await openHome();
        await writeMessage();
        await setAside();
        if (whileOpen) await settle(() => becomes('account:one'));
        await quit();
        becomes('account:one');
        await openHome();
        expect(newTask()).toEqual(CLEARED);
        expect([...savedFor(TEXT), ...savedFor(ASIDE)]).toEqual([]);
      },
    );

    it.each([
      ['a message in the box', TEXT, false],
      ['an empty box', '', false],
      ['a message on its way', '', true],
    ])(
      'keeps a message set aside beside %s when a signed-out person becomes a guest',
      async (_beside, text, isSending) => {
        becomes('signed-out');
        await openHome();
        await writeMessage();
        await setAside();
        if (text === '' && !isSending)
          await settle(() =>
            useHomeComposerStore.getState().clearSubmittedDraft(),
          );
        await settle(() => {
          useHomeComposerStore.setState({ isSending });
        });
        await settle(() => becomes('guest:one'));
        expect(newTask()).toMatchObject({ text, box: text, aside: [ASIDE] });
        expect(savedFor(ASIDE)).toEqual(['guest:one']);
      },
    );

    it.each([
      ['a message in the box', 'had heard', TEXT, true],
      ['an empty box', 'had heard', '', true],
      ['a message in the box', 'had not heard', TEXT, false],
      ['an empty box', 'had not heard', '', false],
    ])(
      'brings a message set aside beside %s back once after a restart of an app that %s of the guest account',
      async (_beside, _when, text, heard) => {
        becomes('signed-out');
        await openHome();
        await writeMessage();
        await setAside();
        if (text === '')
          await settle(() =>
            useHomeComposerStore.getState().clearSubmittedDraft(),
          );
        if (heard) await settle(() => becomes('guest:one'));
        await quit();
        becomes('guest:one');
        await openHome();
        expect(everywhere()).toEqual(text === '' ? [ASIDE] : [ASIDE, text]);
        expect(savedFor(ASIDE)).toEqual(['guest:one']);
      },
    );

    it.each([
      ['a message in the box', 'signs in while the app is open', TEXT, true],
      ['an empty box', 'signs in while the app is open', '', true],
      ['a message in the box', 'is signed in at the next start', TEXT, false],
      ['an empty box', 'is signed in at the next start', '', false],
    ])(
      'loses nothing beside %s when the account could not be read at first and a guest with earlier messages %s',
      async (_beside, _when, text, whileOpen) => {
        const earlier = {
          workspaceId: CHOSEN.id,
          mode: 'chat',
          fileReferences: [],
          attachments: [],
          cloudFileNames: [],
        };
        window.localStorage.setItem(
          `${SAVED}guest:one`,
          JSON.stringify({
            version: 1,
            owner: 'guest:one',
            draft: { ...earlier, text: EARLIER },
            kept: [{ ...earlier, id: 'kept', text: EARLIER_ASIDE }],
            outbox: [
              {
                ...earlier,
                id: 'sent',
                userMessageId: 'sent-message',
                text: SENT,
                destination: {
                  projectId: qualifyId({ kind: 'web-core' }, 'cloud-project'),
                  worktreeId: 'cloud-task',
                  chatId: 'cloud-task',
                },
              },
            ],
          }),
        );
        becomes('signed-out');
        unreadable = true;
        await openHome();
        await writeMessage();
        await setAside();
        if (text === '')
          await settle(() =>
            useHomeComposerStore.getState().clearSubmittedDraft(),
          );
        const messages = [ASIDE, EARLIER, EARLIER_ASIDE, text]
          .filter((each) => each !== '')
          .sort();
        const expectEverythingOnce = (): void => {
          expect(everywhere()).toEqual(messages);
          expect(
            useHomeComposerStore
              .getState()
              .outboxCards.map(({ entry }) => entry.text),
          ).toEqual([SENT]);
          expect(
            [...messages, SENT].map((each) => [each, savedFor(each)]),
          ).toEqual([...messages, SENT].map((each) => [each, ['guest:one']]));
        };
        unreadable = false;
        if (whileOpen) {
          await settle(() => becomes('guest:one'));
          expect(shown('home-composer-editor')).toBe(text || EARLIER);
          expectEverythingOnce();
        }
        await quit();
        becomes('guest:one');
        await openHome();
        expectEverythingOnce();
      },
    );

    it.each([
      ['signs in while the app is open', true],
      ['is signed in at the next start', false],
    ])(
      'never shows a guest who %s the messages of a signed-in account without an ID',
      async (_when, whileOpen) => {
        becomes(WITHOUT_ID);
        await openHome();
        await writeMessage();
        await setAside();
        if (whileOpen) {
          await settle(() => becomes('guest:one'));
          expect(newTask()).toEqual(CLEARED);
        }
        await quit();
        becomes('guest:one');
        await openHome();
        expect(newTask()).toEqual(CLEARED);
        expect([...savedFor(TEXT), ...savedFor(ASIDE)]).toEqual([]);
      },
    );

    it('never shows a guest an old signed-out draft once an account without an ID was open', async () => {
      saveDraftOf('signed-out', TEXT);
      becomes(WITHOUT_ID);
      await openHome();
      await quit();
      becomes('guest:one');
      await openHome();
      expect(newTask()).toEqual(CLEARED);
      expect(savedFor(TEXT)).toEqual([]);
    });

    it('never brings an account’s draft back once an account without an ID was open', async () => {
      becomes('account:one');
      await openHome();
      await writeMessage();
      await setAside();
      await settle(() => becomes(WITHOUT_ID));
      await quit();
      becomes('account:one');
      await openHome();
      expect(newTask()).toEqual(CLEARED);
      expect([...savedFor(TEXT), ...savedFor(ASIDE)]).toEqual([]);
    });

    it.each([
      [
        'can’t be read',
        (): Promise<object> =>
          Promise.resolve({ read: 'unavailable', hasApiKey: true }),
      ],
      [
        'fails to load',
        (): Promise<object> => Promise.reject(new Error('No account')),
      ],
      ['can’t be asked for', false],
    ])('deletes no saved draft while the account %s', async (_why, load) => {
      saveDraftOf('signed-out', TEXT);
      saveDraftOf('account:two', OTHERS);
      loadAccount = load;
      becomes(undefined);
      const stop = installHomeDraftPersistence();
      await settle(() => undefined);
      stop();
      expect(savedFor(TEXT)).toEqual(['signed-out']);
      expect(savedFor(OTHERS)).toEqual(['account:two']);
    });

    async function openAsGuestWithFullStorage(
      isFull: () => boolean,
    ): Promise<void> {
      becomes('signed-out');
      await openHome();
      await writeMessage();
      await setAside();
      await quit();
      saveDraftOf('account:two', OTHERS);
      const save = window.localStorage.setItem.bind(window.localStorage);
      jest
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation((key, value) => {
          if (key === `${SAVED}guest:one` && isFull())
            throw new DOMException('Storage is full', 'QuotaExceededError');
          save(key, value);
        });
      becomes('guest:one');
      await openHome();
    }

    it.each([
      ['until the next start', false],
      ['until another account’s draft is gone', true],
    ])(
      'brings a signed-out person’s messages back once when storage is full %s',
      async (_until, makesRoom) => {
        let full = true;
        await openAsGuestWithFullStorage(
          () => full && (!makesRoom || savedFor(OTHERS).length > 0),
        );
        expect(savedFor(OTHERS)).toEqual([]);
        expect(savedFor(TEXT)).toEqual([
          makesRoom ? 'guest:one' : 'signed-out',
        ]);
        expect(everywhere()).toEqual(makesRoom ? [ASIDE, TEXT] : []);
        await quit();
        full = false;
        becomes('guest:one');
        await openHome();
        expect(everywhere()).toEqual([ASIDE, TEXT]);
        expect(savedFor(TEXT)).toEqual(['guest:one']);
        expect(savedFor(ASIDE)).toEqual(['guest:one']);
      },
    );

    it.each([
      ['signs in while the app is open', true],
      ['is signed in at the next start', false],
    ])(
      'never shows a full account that %s what could not be saved for the guest',
      async (_when, whileOpen) => {
        await openAsGuestWithFullStorage(() => true);
        if (whileOpen) await settle(() => becomes('account:one'));
        await quit();
        becomes('account:one');
        await openHome();
        expect(newTask()).toEqual(CLEARED);
        expect([...savedFor(TEXT), ...savedFor(ASIDE)]).toEqual([]);
      },
    );
  });
}
