import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { ChatPluginsModal } from '../ChatPluginsModal';
import { REMOVE_FROM_NEW_CHATS_LABEL } from '../useNewWorkflowChatPicks';

interface List {
  readonly loading: boolean;
  readonly error: string | null;
  readonly accountConnectionsUnavailableReason?: string;
}
const READY: List = { loading: false, error: null };
const mockLists: Record<'skills' | 'plugins' | 'mcp' | 'collections', List> = {
  skills: READY,
  plugins: READY,
  mcp: READY,
  collections: READY,
};
const mockRefresh = (): Promise<void> => Promise.resolve();
const mockNone: never[] = [];
const mockCache = {
  marketplaces: [
    {
      id: 'market',
      name: 'Market',
      sourceType: 'directory',
      sourceUrl: '/market',
      plugins: [{ marketplaceId: 'market', name: 'other' }],
    },
  ],
};

jest.mock('@/hooks/useSkillList', () => ({
  useSkillList: (): object => ({
    ...mockLists.skills,
    skills: mockNone,
    refresh: mockRefresh,
  }),
}));
jest.mock('@/hooks/useMarketplaceList', () => ({
  ...jest.requireActual<object>('@/hooks/useMarketplaceList'),
  useMarketplaceList: (): object => ({
    ...mockLists.plugins,
    cache: mockCache,
    reload: mockRefresh,
    refresh: mockRefresh,
  }),
}));
jest.mock('@/hooks/useMcpServerList', () => ({
  useMcpServerList: (): object => ({
    ...mockLists.mcp,
    servers: mockNone,
    refresh: mockRefresh,
  }),
}));
jest.mock('@/hooks/useCollectionList', () => ({
  useCollectionList: (): object => ({
    ...mockLists.collections,
    collections: mockNone,
    refresh: mockRefresh,
  }),
}));

const NONE: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};
const GONE: ChatTabPluginSelections = {
  collectionIds: ['old-collection'],
  skillRefs: [{ sourceId: 'mine', skillName: 'charts' }],
  pluginRefs: [{ marketplaceId: 'market', pluginName: 'files' }],
  mcpServerRefs: [
    { serverId: '3f1c2a50-7c1e-4a77-9a56-0d5c0f1e2b34', configId: 'main' },
  ],
};
const NAMES = {
  skills: 'charts',
  plugins: 'files',
  mcp: 'Deleted MCP server',
  collections: 'Collection',
} as const;

export function registerMissingPicksSuite(): void {
  describe('A pick that no longer exists can be taken out of a chat (CAN-9909)', () => {
    let host: HTMLElement;
    let root: Root;
    let saved: ChatTabPluginSelections[];
    let defaults: ChatTabPluginSelections;
    const original = Object.getOwnPropertyDescriptor(window, 'api');
    const account = useWorkspaceContextStore.getState();

    beforeEach(() => {
      for (const list of ['skills', 'plugins', 'mcp', 'collections'] as const)
        mockLists[list] = READY;
      saved = [];
      defaults = NONE;
      useWorkspaceContextStore.setState({
        hydrated: true,
        pendingSwitches: 0,
        accountEpoch: 1,
        mainAccountEpoch: 1,
      });
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          loadPreferences: () =>
            Promise.resolve({ pipelineEditorPluginSelections: defaults }),
          savePreferences: (patch: {
            pipelineEditorPluginSelections: ChatTabPluginSelections;
          }) => {
            expect(Object.keys(patch)).toEqual([
              'pipelineEditorPluginSelections',
            ]);
            defaults = patch.pipelineEditorPluginSelections;
            return Promise.resolve(patch);
          },
        },
      });
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
    });
    afterEach(() => {
      act(() => root.unmount());
      host.remove();
      useWorkspaceContextStore.setState(account);
      if (original) Object.defineProperty(window, 'api', original);
      else Reflect.deleteProperty(window, 'api');
    });

    const show = async (
      initial: ChatTabPluginSelections,
      more: object = { offerNewChatRemoval: true },
    ): Promise<void> => {
      await act(async () => {
        root.render(
          <ChatPluginsModal
            initial={initial}
            effectiveProviderType="claude"
            onSave={(next) => {
              saved.push(next);
            }}
            onClose={() => undefined}
            {...more}
          />,
        );
        await Promise.resolve();
      });
    };
    const button = (name: string): HTMLButtonElement | undefined =>
      Array.from(document.querySelectorAll('button')).find(
        (each) =>
          each.getAttribute('aria-label') === name || each.textContent === name,
      );
    const press = async (name: string): Promise<void> => {
      const found = button(name);
      if (!found) throw new Error(`No button "${name}"`);
      await act(async () => {
        found.click();
        await Promise.resolve();
      });
    };
    const removable = (): string[] =>
      Object.values(NAMES).filter((name) => button(`Remove ${name}`));

    it.each([
      ['skills', 'skillRefs', 'Not found right now'],
      ['plugins', 'pluginRefs', 'Not found right now'],
      ['mcp', 'mcpServerRefs', 'No longer available'],
      ['collections', 'collectionIds', 'Not found right now'],
    ] as const)(
      'removes one of the %s that is missing, calls it deleted only when that is sure, and saves the chat without it',
      async (list, field, label) => {
        await show(GONE);
        expect(removable()).toHaveLength(4);
        expect(
          button(`Remove ${NAMES[list]}`)?.closest('tr')?.textContent,
        ).toContain(label);
        await press(`Remove ${NAMES[list]}`);
        expect(button(`Remove ${NAMES[list]}`)).toBeUndefined();
        await press('Save');
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ ...GONE, [field]: [] });
      },
    );

    it.each([
      ['is still loading', { loading: true, error: null }],
      ['failed to load', { loading: false, error: 'Offline.' }],
    ])('calls nothing missing while its list %s', async (_name, state) => {
      for (const list of ['skills', 'plugins', 'mcp', 'collections'] as const) {
        for (const each of ['skills', 'plugins', 'mcp', 'collections'] as const)
          mockLists[each] = each === list ? state : READY;
        await show(GONE);
        expect([list, removable()]).toEqual([
          list,
          Object.values(NAMES).filter((name) => name !== NAMES[list]),
        ]);
      }
    });

    const ACCOUNT_SERVER = {
      serverId: 'account:1|github',
      configId: 'default',
    };
    const ORGANIZATION_SERVER = {
      serverId: 'shared',
      configId: 'main',
      owner: { type: 'organization' as const, organizationId: 'org-1' },
    };
    const OTHERS: ChatTabPluginSelections = {
      ...NONE,
      skillRefs: [
        {
          sourceId: 'org',
          skillName: 'theirs',
          owner: ORGANIZATION_SERVER.owner,
        },
      ],
      mcpServerRefs: [ACCOUNT_SERVER, ORGANIZATION_SERVER],
    };

    it.each([
      ['an account', 'github', ORGANIZATION_SERVER],
      ['an organization', 'Organization MCP server', ACCOUNT_SERVER],
    ] as const)(
      "turns off a server of %s that isn't found, for this chat only, without calling it deleted",
      async (_whose, name, left) => {
        defaults = OTHERS;
        await show(OTHERS);
        const text = document.body.textContent;
        expect(text).toContain('Not found right now');
        expect(text).not.toContain('No longer available');
        expect(text).not.toContain('Deleted');
        await press(`Turn off for this chat: ${name}`);
        expect(document.body.textContent).not.toContain(
          REMOVE_FROM_NEW_CHATS_LABEL,
        );
        await press('Save');
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ ...OTHERS, mcpServerRefs: [left] });
        expect(defaults).toBe(OTHERS);
      },
    );

    it("leaves an Agent's own picks locked", async () => {
      await show(GONE, { offerNewChatRemoval: true, lockedSelections: GONE });
      expect(removable()).toEqual([]);
    });

    it('takes a removed pick out of new chats only when the person asks', async () => {
      defaults = GONE;
      await show(GONE);
      const box = (): HTMLInputElement | null =>
        document.querySelector(
          `input[aria-label="${REMOVE_FROM_NEW_CHATS_LABEL}"]`,
        );
      expect(box()).toBeNull();
      await press('Remove charts');
      expect(box()?.checked).toBe(false);
      await press('Save');
      expect(defaults).toEqual(GONE);
      await act(async () => {
        box()?.click();
        await Promise.resolve();
      });
      await press('Save');
      expect(defaults).toMatchObject({ ...GONE, skillRefs: [] });
    });

    it('removes one from any other chat, without a word about new Workflow Assistant chats', async () => {
      defaults = GONE;
      await show(GONE, {});
      expect(removable()).toHaveLength(4);
      await press('Remove files');
      expect(document.body.textContent).not.toContain(
        REMOVE_FROM_NEW_CHATS_LABEL,
      );
      await press('Save');
      expect(saved[0]).toMatchObject({ ...GONE, pluginRefs: [] });
      expect(defaults).toBe(GONE);
    });
  });
}
