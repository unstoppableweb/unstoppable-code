import {
  CHAT_TAB,
  TARGET,
  waitFor,
  withOpenTabs,
} from './scheduled-send-time-window-suite';

export function registerEmptiedTaskWindowSuite(): void {
  it('a task first seen empty gets a New chat once its last chat is archived elsewhere, and none before', async () => {
    await withOpenTabs(
      [],
      () => Promise.resolve({ outcome: 'applied' }),
      async ({ sent, phase, reread }) => {
        const created = (): number =>
          sent.filter(({ command }) => command.type === 'chat.create_tab')
            .length;
        const settle = (): Promise<void> =>
          new Promise((resolve) => setTimeout(resolve, 200));
        expect(phase()).toBe('live');
        await reread(6);
        await settle();
        expect(created()).toBe(0);
        await reread(7, CHAT_TAB);
        await settle();
        expect(created()).toBe(0);
        await reread(8);
        await waitFor(() => created() > 0);
        await settle();
        expect(created()).toBe(1);
      },
      (store) =>
        store.getState().loadAllWorktreeTabs([TARGET], { forBadges: true }),
    );
  }, 120_000);
}
