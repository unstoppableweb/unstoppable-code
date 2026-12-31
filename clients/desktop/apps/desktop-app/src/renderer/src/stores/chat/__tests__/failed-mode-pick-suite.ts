import type { ApprovalMode } from '@canopy/desktop-shared/types';
import {
  KEY,
  TARGET,
  waitFor,
  withOpenTabs,
} from '../../../../../main/canopy-runtime/__tests__/scheduled-send-time-window-suite';

type PickTime =
  | 'create sent'
  | 'default being read'
  | 'chat just opened'
  | 'create to be sent again';

interface PickedChat {
  saved: string | undefined;
  shown: ApprovalMode | undefined;
  failed: number;
}

async function pickModes(
  when: PickTime,
  created: ApprovalMode,
  picks: readonly ApprovalMode[],
): Promise<PickedChat> {
  const held = Promise.withResolvers<void>();
  const defaultHeld = Promise.withResolvers<void>();
  let holdDefault = false;
  let losesThisCreate = (): boolean => false;
  let failed = 0;
  let saved: string | undefined;
  let shown: ApprovalMode | undefined;
  await withOpenTabs(
    [],
    async () => {
      if (when === 'create sent') await held.promise;
      if (losesThisCreate()) throw new Error('The background service stopped.');
      return { outcome: 'applied' };
    },
    async ({ useChatStore, sent }) => {
      const store = useChatStore.getState();
      const tabs = (): { id: string; approvalMode?: ApprovalMode }[] =>
        useChatStore.getState().worktreeChats[KEY]?.tabs ?? [];
      const creates = (chatId?: string): { approvalMode?: string }[] =>
        sent.flatMap(({ command }) =>
          command.type === 'chat.create_tab' &&
          (chatId === undefined || command.tabId === chatId)
            ? [command]
            : [],
        );
      holdDefault = when === 'default being read';
      const starterId = tabs()[0]?.id;
      if (when === 'create to be sent again')
        losesThisCreate = (): boolean => {
          const last = sent.at(-1)?.command;
          return (
            last?.type === 'chat.create_tab' &&
            last.tabId !== starterId &&
            creates(last.tabId).length === 1
          );
        };
      const opening =
        when === 'create sent'
          ? store.ensureWorktreeHasChatTab(TARGET, {
              eager: true,
              approvalMode: created,
            })
          : Promise.resolve(store.createTab({ ...TARGET }));
      await waitFor(() => tabs().length > 0);
      const chatId = tabs().at(-1)?.id;
      if (chatId === undefined) throw new Error('No chat opened.');
      if (when === 'create sent' || when === 'create to be sent again')
        await waitFor(() => creates(chatId).length > 0);
      if (when === 'create to be sent again')
        await waitFor(
          () =>
            useChatStore
              .getState()
              .worktreeChats[KEY]?.tabs.find(({ id }) => id === chatId)
              ?.pendingInitialCreation === true,
        );
      for (const mode of picks) {
        const pick = useChatStore
          .getState()
          .setTabApprovalMode({ ...TARGET, chatId }, mode)
          .catch(() => {
            failed += 1;
          });
        held.resolve();
        defaultHeld.resolve();
        await pick;
      }
      await opening;
      saved = creates(chatId).at(-1)?.approvalMode;
      shown = tabs().find(({ id }) => id === chatId)?.approvalMode;
    },
    async (store) => {
      const api: unknown = Reflect.get(globalThis.window, 'api');
      const quiet: unknown = Reflect.get(Object(api), 'approvals');
      const known = {
        setMode: (): Promise<void> =>
          Promise.reject(new Error('The background service stopped.')),
        getResolvedDefault: async (): Promise<ApprovalMode> => {
          if (holdDefault) await defaultHeld.promise;
          return created;
        },
      };
      Reflect.set(
        Object(api),
        'approvals',
        new Proxy(known, {
          get: (target, name): unknown =>
            Reflect.get(target, name) ?? Reflect.get(Object(quiet), name),
        }),
      );
      await store
        .getState()
        .hydrateChatScopeRevisioned(TARGET.projectId, TARGET.worktreeId);
    },
  );
  return { saved, shown, failed };
}

export function registerFailedModePickSuite(): void {
  it('a new chat shows the mode it will run in when the mode picked for it cannot be saved (CAN-9912)', async () => {
    expect(await pickModes('create sent', 'ask', ['full-access'])).toEqual({
      saved: 'ask',
      shown: 'ask',
      failed: 1,
    });
    expect(await pickModes('create sent', 'full-access', ['ask'])).toEqual({
      saved: 'full-access',
      shown: 'ask',
      failed: 1,
    });
  }, 120_000);

  it.each<PickTime>([
    'default being read',
    'chat just opened',
    'create to be sent again',
  ])(
    'a new chat created with the picked mode keeps showing it when saving it again fails: %s (CAN-9912)',
    async (when) => {
      expect(await pickModes(when, 'ask', ['full-access'])).toEqual({
        saved: 'full-access',
        shown: 'full-access',
        failed: 1,
      });
    },
    120_000,
  );

  it('a chat saved with Full access does not show Ask after picks of Ask and Full access both fail (CAN-9912)', async () => {
    expect(
      await pickModes('create sent', 'full-access', ['ask', 'full-access']),
    ).toEqual({ saved: 'full-access', shown: 'full-access', failed: 2 });
  }, 120_000);
}
