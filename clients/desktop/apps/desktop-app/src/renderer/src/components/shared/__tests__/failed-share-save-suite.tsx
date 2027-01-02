import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { SharedRunMetadata } from '@canopy/desktop-shared/types';
import { hydratePersistedChatTab } from '@/lib/chatTabPersistence';
import { getWorktreeChatContext } from '@/stores/chat/context';
import { useChatStore } from '@/stores/chatStore';
import { ShareSessionControl } from '../ShareSessionControl';

const CHAT = { projectId: 'p', worktreeId: 't', chatId: 'c', title: 'Chat' };
const capabilities = ['runs-crud-v1', 'teams-v1'];
const ACCOUNT = { hasApiKey: true, account: { id: 'person' }, capabilities };
const ONE = 'one';
const TWO = 'two';
const TEAMS = [ONE, TWO].map((name) => ({ id: name, name }));
const KEPT = 'This chat is shared with the audience you picked';
const DOWN = 'The share was revoked';
const LEFT = 'This chat may have a page online';
const markOf = (externalId: string): SharedRunMetadata => ({
  externalId,
  shareScope: 'team',
  teamId: ONE,
  sharedAt: '',
});
const gives = (value: unknown) => (): Promise<unknown> =>
  Promise.resolve(value);
const markNow = (): SharedRunMetadata | undefined =>
  getWorktreeChatContext(useChatStore.getState(), CHAT)?.activeTab?.sharedRun;
const find = (id: string): HTMLElement | null =>
  document.querySelector(`:not(p)[data-testid="${id}"]`);
const seen = (): string | undefined =>
  find('share-run-panel')?.dataset.access?.replace('team:', '');
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
async function press(id: string): Promise<void> {
  for (let turn = 0; turn < 50 && !find(id); turn += 1) await settle();
  act(() => find(id)?.click());
  await settle();
}

export function registerFailedShareSaveSuite(): void {
  it.each([
    ['keeps the page it had', 'new', [TWO], { new: TWO }, KEPT, TWO],
    ['keeps a page made here', null, [ONE, TWO], { new: TWO }, KEPT, TWO],
    ['keeps the page once archived', 'new', [TWO], { new: TWO }, KEPT, TWO],
    [
      'keeps the page when already archived',
      'new',
      ['archived', TWO],
      { new: TWO },
      KEPT,
      TWO,
    ],
    ['can still change', 'new', [TWO, 'again', ONE], { new: ONE }, KEPT, ONE],
    [
      'can go back once loaded',
      'new',
      [TWO, 'loaded', ONE],
      { new: ONE },
      KEPT,
      ONE,
    ],
    ['takes a new page down', null, [ONE], {}, DOWN, 'none'],
    ['takes a new page down once archived', null, [ONE], {}, DOWN, 'none'],
    ['takes down the new page only', 'old', [TWO], { old: ONE }, DOWN, ONE],
    ['says that one may be left', null, [TWO], { new: TWO }, LEFT, TWO],
  ])(
    'a share whose status cannot be saved %s',
    async (what, marked, picks, online, said, shown) => {
      const before = useChatStore.getState();
      const names = ['api', 'pipelines'];
      const held = names.map((name) =>
        Object.getOwnPropertyDescriptor(window, name),
      );
      const pages = new Map<string, string>(marked ? [[marked, ONE]] : []);
      const shared = marked ? { sharedRun: markOf(marked) } : {};
      let saves = marked ? 0 : picks.length - 1;
      const archive = (): void =>
        useChatStore.setState({
          worktreeChats: { 'p/t': { tabs: [], activeTabId: '' } },
        });
      const runs = {
        checkShareEligibility: gives({ shareable: true }),
        share: ({ teamId = '' }): Promise<unknown> => {
          pages.set('new', teamId);
          if (what.endsWith('archived')) archive();
          return gives({ ok: true, value: { externalId: 'new' } })();
        },
        unshare: (): Promise<unknown> => {
          if (what.startsWith('says')) return Promise.reject(new Error('No'));
          pages.delete('new');
          return gives({ unshared: true })();
        },
      };
      const api = { loadCanopyCloudAccount: gives(ACCOUNT), runs };
      const listSharedTeams = gives({ success: true, data: { data: TEAMS } });
      Object.defineProperties(window, {
        api: { configurable: true, value: api },
        pipelines: { configurable: true, value: { listSharedTeams } },
      });
      const saved = { id: 'c', title: 'Chat', createdAt: '', messages: [] };
      const tab = { ...hydratePersistedChatTab(saved), ...shared };
      const worktreeChats = { 'p/t': { tabs: [tab], activeTabId: 'c' } };
      useChatStore.setState({
        worktreeChats,
        chatStateSync: { 'p/t': { phase: 'live', revision: 1 } },
        dispatchChatCommand: (): Promise<'accepted' | 'rejected'> => {
          saves -= 1;
          return Promise.resolve(saves >= 0 ? 'accepted' : 'rejected');
        },
      });
      const host = document.body.appendChild(document.createElement('div'));
      const root = createRoot(host);
      const openShare = async (): Promise<void> => {
        if (find('share-run-panel')) await press('share-run-close');
        act(() =>
          root.render(
            <ShareSessionControl
              {...CHAT}
              hasMessages
              busy={false}
              variant="menu-item"
              sharedRun={markNow()}
            />,
          ),
        );
        await press('share-session-control');
      };
      try {
        await openShare();
        for (const step of picks) {
          if (step === 'loaded') useChatStore.setState({ worktreeChats });
          if (step === 'archived') archive();
          else if (step === 'loaded' || step === 'again') await openShare();
          else {
            await press('share-run-general-access');
            await press(`share-run-option-team:${step}`);
          }
        }
        expect(Object.fromEntries(pages)).toEqual(online);
        expect(find('share-run-panel')?.textContent).toContain(said);
        expect(seen()).toBe(shown);
        await openShare();
        const unmarked = said === LEFT || what.endsWith('archived');
        expect(seen()).toBe(unmarked ? 'none' : shown);
      } finally {
        act(() => root.unmount());
        useChatStore.setState(before);
        names.forEach((name, index) => {
          const old = held[index];
          if (old) Object.defineProperty(window, name, old);
          else Reflect.deleteProperty(window, name);
        });
      }
    },
  );
}
