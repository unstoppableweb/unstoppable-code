import { withWindow } from '../../../../main/canopy-runtime/__tests__/scheduled-send-time-window-suite';
import {
  createCanopyClientTransport,
  type CanopyClientTransportIpc,
} from '../../../../preload/api/canopy-client-transport-api';

const SCOPE = { appAdvisor: true } as const;
const GROUP = {
  id: 'grp-1',
  name: 'Group',
  color: 'blue',
  collapsed: false,
  memberIds: ['entry-1'],
};

const GROUP_EDITS = [
  {
    edit: 'create',
    channel: 'sidebar-item-groups:create',
    request: { scope: SCOPE, itemId: 'entry-1' },
  },
  {
    edit: 'update',
    channel: 'sidebar-item-groups:update',
    request: { scope: SCOPE, groupId: 'grp-1', name: 'Renamed' },
  },
  {
    edit: 'ungroup',
    channel: 'sidebar-item-groups:ungroup',
    request: { scope: SCOPE, groupId: 'grp-1' },
  },
  {
    edit: 'moveItem',
    channel: 'sidebar-item-groups:move-item',
    request: { scope: SCOPE, itemId: 'entry-1', groupId: null },
  },
  {
    edit: 'moveGroup',
    channel: 'sidebar-item-groups:move-group',
    request: { scope: SCOPE, groupId: 'grp-1', before: 'entry-2' },
  },
] as const;

export function registerClientChannelCallersSuite(): void {
  describe('page actions that call the computer by channel name', () => {
    const sent: { channel: string; args: unknown[] }[] = [];
    let answer: (channel: string) => unknown = () => undefined;
    const ipc: CanopyClientTransportIpc = {
      invoke: (channel, ...args) => {
        sent.push({ channel, args });
        return Promise.resolve().then(() => answer(channel));
      },
      on: () => undefined,
      removeListener: () => undefined,
    };
    const inWindow = (run: () => Promise<void>): Promise<void> =>
      withWindow(
        () => Promise.reject(new Error('No chat is open.')),
        async () => {
          sent.length = 0;
          Reflect.set(
            window,
            'canopyClientTransport',
            createCanopyClientTransport(ipc, () => (): void => undefined),
          );
          Reflect.set(window.api, 'sidebarItemGroups', {
            list: () => Promise.resolve([GROUP]),
            onChanged: () => (): void => undefined,
          });
          Reflect.set(window.api, 'workEntries', {
            list: () => Promise.resolve({ entries: [] }),
          });
          await run();
        },
      );

    it.each(GROUP_EDITS)(
      'a sidebar group $edit reaches the computer, and a refusal reaches the person',
      ({ edit, channel, request }) =>
        inWindow(async () => {
          const { useSidebarItemGroupsStore } =
            await import('../sidebarItemGroupsStore');
          const run = (): Promise<unknown> =>
            (
              useSidebarItemGroupsStore.getState()[edit] as (
                value: unknown,
              ) => Promise<unknown>
            )(request);
          answer = (): unknown => (edit === 'create' ? GROUP : undefined);
          await run();
          expect(sent.filter((call) => call.channel === channel)).toEqual([
            { channel, args: [request] },
          ]);
          answer = (): never => {
            throw new Error('The group is locked.');
          };
          await expect(run()).rejects.toThrow('The group is locked.');
        }),
      60_000,
    );

    it(
      'a new project with Cursor rules offers their review, unless they were reviewed',
      () =>
        inWindow(async () => {
          const { offerCursorRulesReview } =
            await import('../../lib/cursorRulesOffer');
          const { useGitHubStore } = await import('../githubStore');
          const before = useGitHubStore.getState().addToast;
          const offered: (string | undefined)[] = [];
          useGitHubStore.setState({
            addToast: (_message, _type, _onClick, meta) => {
              offered.push(meta?.projectId);
            },
          });
          answer = (channel): unknown =>
            channel === 'repo-rules:status'
              ? { enabled: true }
              : { cursorRulesPresent: true };
          await offerCursorRulesReview(
            [{ workspaceId: 'reviewed', displayName: 'Reviewed' }],
            'add-project',
          );
          expect(offered).toEqual([]);
          answer = (channel): unknown =>
            channel === 'repo-rules:status'
              ? { enabled: false }
              : { cursorRulesPresent: true };
          await offerCursorRulesReview(
            [{ workspaceId: 'new', displayName: 'New' }],
            'add-project',
          );
          expect(sent.map(({ channel }) => channel)).toEqual([
            'repo-rules:status',
            'repo-rules:status',
            'editor-setup:presence',
          ]);
          expect(offered).toEqual(['new']);
          useGitHubStore.setState({ addToast: before });
        }),
      60_000,
    );
  });
}
