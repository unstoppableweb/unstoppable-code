import * as electron from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import * as featureFlags from '../../feature-flags';
import { registerClaudeModsHandlers } from '../../ipc/claude-mods';
import * as paths from '../../lib/paths';
import * as preferencesStore from '../../lib/preferences-store';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import * as daemonAccess from '../electron-daemon-access';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import { type Device, pair } from './paired-question-answer-route-suite';

type Handler = (event: object, request: unknown) => Promise<unknown>;

const CHAT = { projectId: 'ws-1', worktreeId: 'ws-1', chatId: 'chat-1' };
const FILE = { path: '/work/.codex/config.toml', fingerprint: 'print-1' };
const QUESTION = { files: [{ ...FILE, kind: 'new' }], unsearched: false };
const STATE = {
  enabled: true,
  modsDisabled: false,
  authorityUnreadable: false,
};
const LIST = 'core.catalog.claudeMods.agentSettings.get';
const AGREE = 'core.catalog.claudeMods.agentSettings.agree';
const ASK = { context: CHAT, agentSettings: true };
const YES = { action: 'agree-agent-settings', files: [FILE], context: CHAT };
const AT_COMPUTER = 'on the computer where the project is';

export function registerAgreeAtComputerSuite(): void {
  describe('CAN-10760: changed agent settings are allowed only at the computer itself', () => {
    let handlers: Map<string, Handler>;
    let sent: string[];
    let devices: Device[];

    const call = (
      channel: string,
      sender: { readonly id: number },
      request: unknown,
    ): Promise<unknown> => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No ${channel}.`);
      return handler({ sender }, request);
    };

    const connect = async (kind: 'browser' | 'desktop'): Promise<Device> => {
      const device = await pair(`${kind}-1`, false, false, kind);
      devices.push(device);
      return device;
    };

    beforeEach(() => {
      handlers = new Map();
      sent = [];
      devices = [];
      const health = getElectronDaemonHealth();
      jest.spyOn(health, 'isLatched').mockReturnValue(false);
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined);
      jest
        .spyOn(featureFlags, 'getFeatureFlagService')
        .mockReturnValue({ isEnabled: () => true } as never);
      jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true);
      jest
        .spyOn(preferencesStore, 'syncPreferencesFromAuthority')
        .mockResolvedValue(undefined);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          canonicalDataRoot: '/data',
        });
      const answer = (operation: string): Promise<unknown> => {
        sent.push(operation);
        if (operation === LIST)
          return Promise.resolve({ agentSettings: QUESTION });
        return Promise.resolve(operation === AGREE ? { ok: true } : STATE);
      };
      const client = {
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        query: answer,
        instruction: answer,
      };
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () => Promise.resolve({ client }),
      } as never);
      jest.spyOn(electron.ipcMain, 'handle').mockImplementation(((
        channel: string,
        handler: Handler,
      ) => {
        handlers.set(channel, handler);
      }) as never);
      registerClaudeModsHandlers();
    });
    afterEach(() => {
      for (const device of devices) device.close();
      jest.restoreAllMocks();
    });

    it('lists and allows them in the window of the computer', async () => {
      const window = { id: 1 };
      expect(await call(IPC_CHANNELS.claudeModsGet, window, ASK)).toMatchObject(
        { agentSettings: QUESTION },
      );
      expect(
        await call(IPC_CHANNELS.claudeModsUpdate, window, YES),
      ).toMatchObject({ ok: true });
      expect(sent).toEqual([LIST, AGREE, LIST]);
    });

    describe.each(['browser', 'desktop'] as const)(
      'from a paired %s',
      (kind) => {
        it.each(['open', 'just closed'])(
          'allows nothing while its session is %s, and says where to do it',
          async (session) => {
            const device = await connect(kind);
            if (session === 'just closed') device.close();
            await expect(
              call(IPC_CHANNELS.claudeModsUpdate, device.sender, YES),
            ).rejects.toThrow(AT_COMPUTER);
            expect(sent).toEqual([]);
          },
        );

        it.each(['open', 'just closed'])(
          'gives no file while its session is %s',
          async (session) => {
            const device = await connect(kind);
            if (session === 'just closed') device.close();
            const state = await call(
              IPC_CHANNELS.claudeModsGet,
              device.sender,
              ASK,
            );
            expect(state).toEqual(STATE);
            expect(JSON.stringify(state)).not.toContain(FILE.fingerprint);
            expect(sent).not.toContain(LIST);
          },
        );

        it('still changes and reads the other Claude Mods settings', async () => {
          const device = await connect(kind);
          const off = { action: 'set-mods-disabled', modsDisabled: true };
          await call(IPC_CHANNELS.claudeModsUpdate, device.sender, off);
          expect(sent).toEqual(['core.catalog.claudeMods.update']);
          expect(
            await call(IPC_CHANNELS.claudeModsGet, device.sender, {}),
          ).toEqual(STATE);
        });
      },
    );
  });
}
