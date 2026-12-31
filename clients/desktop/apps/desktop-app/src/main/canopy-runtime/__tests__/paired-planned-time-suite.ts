import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CHAT,
  describePairedDevice,
  type Fields,
  type Settings,
} from './paired-device-fixture';

const TIME = { runAt: '2099-01-01T09:00:00.000Z' };
const settingsOf = (stored: Fields, unreadable: string[] = []): Settings =>
  ({
    status: 'read',
    stored,
    answered: Object.keys(stored),
    unreadable,
  }) as unknown as Settings;

export function registerPairedPlannedTimeSuite(): void {
  describePairedDevice(
    "a paired device's planned send times, settings and plans (CAN-9910)",
    (device) => {
      const {
        settings,
        send,
        invoke,
        pair,
        publish,
        until,
        firstTab,
        patched,
        patches,
      } = device;

      it.each<[string, Settings]>([
        ['unreadable', settingsOf({}, ['scheduledSendDraft'])],
        ['unreachable', { status: 'unread', kind: 'unavailable' }],
      ])(
        'never sends a message whose planned time is %s, or whose device was unpaired meanwhile',
        async (_why, answer) => {
          await pair('desktop', true);
          const press = (): Promise<unknown> =>
            invoke(IPC_CHANNELS.chatSendMessage, {
              ...CHAT,
              text: 'Ship it',
              inputMode: 'typed',
              userMessageId: 'user-1',
            });
          settings.mockResolvedValue(answer);
          await expect(firstTab()).resolves.not.toHaveProperty(
            'scheduledSendDraft',
          );
          await expect(press()).resolves.toHaveProperty('refusedSend');
          settings.mockResolvedValue(settingsOf({ scheduledSendDraft: TIME }));
          await expect(press()).resolves.toHaveProperty('refusedSend');
          settings.mockImplementationOnce(() => {
            device.authorized = false;
            return Promise.resolve(
              settingsOf({ scheduledSendDraft: undefined }),
            );
          });
          await expect(press()).rejects.toThrow();
          expect(send).not.toHaveBeenCalled();
          device.authorized = true;
          settings.mockResolvedValue(
            settingsOf({ scheduledSendDraft: undefined }),
          );
          await firstTab();
          await press();
          expect(send).toHaveBeenCalledTimes(1);
        },
      );

      const WAITING = {
        pendingPlanExit: { plan: 'Ship it in two steps', source: 'claude' },
        pendingPlanExitRequestId: 'request-1',
        trackedPlanSource: 'claude',
        trackedPlanId: 'plan-1',
        trackedPlanReviewStatus: 'pending',
        latestRevisionNumber: 3,
        hasOutstandingProposal: true,
      };
      const storedPlan = {
        ...WAITING,
        pendingPlanExit: {
          ...WAITING.pendingPlanExit,
          planFilePath: '/Users/host/secret/plan.md',
        },
        pluginSelections: {
          collectionIds: ['a'],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [],
        },
        scheduledSendDraft: TIME,
        sdkSessionId: 'secret-session',
        globalInstructionsSnapshot: 'secret instructions',
      };

      it('gives each device only the settings its window edits, and never says none for one it could not read', async () => {
        settings.mockResolvedValue(settingsOf(storedPlan));
        for (const full of [true, false]) {
          await pair('desktop', full);
          const tab = await firstTab();
          expect(tab).toMatchObject(WAITING);
          expect(tab.pluginSelections).toMatchObject({ collectionIds: ['a'] });
          expect('scheduledSendDraft' in tab).toBe(full);
          expect(JSON.stringify(tab)).not.toContain('secret');
          publish([patched({})]);
          await until(() => device.pushes.length > 0);
          expect(JSON.stringify(device.pushes)).not.toContain('secret');
        }
        await pair('mobile');
        const phone = await firstTab();
        expect(phone).not.toHaveProperty('scheduledSendDraft');
        expect(JSON.stringify(phone)).not.toContain('secret');
        settings.mockResolvedValue({ status: 'unread', kind: 'internal' });
        await pair('desktop', false);
        const unread = await firstTab();
        expect(unread).toMatchObject({
          pluginSelections: 'unread',
          unreadTabFields: expect.arrayContaining([
            'pendingPlanExit',
          ]) as unknown,
        });
        settings.mockImplementation(() => {
          device.authorized = false;
          return Promise.resolve(settingsOf(storedPlan));
        });
        await expect(firstTab()).rejects.toThrow();
      });

      it('never brings back an answered plan, also when an older read is the slower one', async () => {
        const none = Object.fromEntries(
          Object.keys(WAITING).map((field) => [field, undefined]),
        );
        settings.mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return settingsOf(storedPlan);
        });
        settings.mockResolvedValue(settingsOf(none));
        publish([patched({ trackedPlanReviewStatus: 'pending' })]);
        publish([patched({ trackedPlanReviewStatus: 'approved' })]);
        await until(() => patches().length === 4);
        expect(patches()[3]).toMatchObject({
          pendingPlanExit: null,
          pendingPlanExitRequestId: null,
        });
      });
    },
  );
}
