/**
 * CAN-7420 (BOTS-20 slice 2) golden: a person's send reaches the
 * Orchestrator's Primary chat in its Bot-level scope `(app-advisor, home)`
 * only while the Bots experiment is on.
 *
 * Main's own scope check (`assertBotChatScope`) guards every person's send
 * (this computer's windows and Remote Control) and every new tab, over a
 * disposable data directory with the real Bot registry, chat state and Work
 * Entries:
 * - Bots on: a send to the current Primary is admitted.
 * - Any other chat in the Primary scope, a send without a chat and a new tab
 *   there are refused, also before the Primary exists.
 * - Bots off: the named Primary is refused like any other chat there.
 * - The Orchestrator's Work Entries admit sends and new tabs as before.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const gate = { enabled: false };

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));

import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import { assertBotChatScope } from '../bot-chat-scope';
import { captureLocalBotEffectAdmission } from '../bot-effect-admission';
import { ensureBotPrimaryReady } from '../primary-provisioning';
import { getBotRegistryStore } from '../registry-store';
import { getChatStateService } from '../../services/chat-state-service';
import { createWorkEntry } from '../../lib/cowork-work-entries';

const REFUSED = "This Bot's Primary chat is not available here.";

let root = '';
let previousDataDir: string | undefined;

jest.setTimeout(60_000);

beforeEach(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'orchestrator-primary-send-'));
  const dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  await mkdir(join(dataDir, 'app-workspaces', APP_ADVISOR_PROJECT_ID), {
    recursive: true,
  });
  resetResolvedCanopyDataDirForTests();
  gate.enabled = false;
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

/** One Orchestrator Work Entry with one chat, as a person left it. */
async function seedWorkEntry(): Promise<void> {
  await createWorkEntry(APP_ADVISOR_PROJECT_ID, {
    id: 'entry-recent',
    createdAt: '2026-11-01T00:00:00.000Z',
  });
  await getChatStateService().replaceCompatibilityTabs(
    { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'entry-recent' },
    {
      version: 1,
      tabs: [
        createPersistedChatTab({
          id: 'chat-recent',
          createdAt: '2026-11-01T00:00:00.000Z',
        }),
      ],
      activeTabId: 'chat-recent',
    },
    { changedTabIds: ['chat-recent'] },
  );
}

const scopeCheck = (
  target: { worktreeId: string; chatId?: string },
  effect: 'send' | 'create' = 'send',
): Promise<void> =>
  assertBotChatScope({ projectId: APP_ADVISOR_PROJECT_ID, ...target }, effect);

describe("A person sends to the Orchestrator's Primary only with Bots on (CAN-7420, BOTS-20 slice 2)", () => {
  it('admits a send to the current Primary only while Bots are on, and refuses every other chat or new tab in its scope', async () => {
    await seedWorkEntry();
    gate.enabled = true;
    // Before the Primary exists, its scope admits nothing.
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'not-yet-named' }),
    ).rejects.toThrow(REFUSED);

    await ensureBotPrimaryReady(
      APP_ADVISOR_BOT_ID,
      captureLocalBotEffectAdmission(APP_ADVISOR_BOT_ID),
    );
    const store = getBotRegistryStore();
    await store.loadForRead();
    const primaryChatId =
      store.snapshot().find((record) => record.botId === APP_ADVISOR_BOT_ID)
        ?.primaryChatId ?? '';
    expect(primaryChatId).not.toBe('');

    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: primaryChatId }),
    ).resolves.toBeUndefined();
    await expect(
      scopeCheck({ worktreeId: 'entry-recent', chatId: 'chat-recent' }),
    ).resolves.toBeUndefined();
    await expect(
      scopeCheck({ worktreeId: 'entry-recent' }, 'create'),
    ).resolves.toBeUndefined();

    // Any other chat in the Primary scope, and any new tab there, is refused.
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'chat-recent' }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck(
        { worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: primaryChatId },
        'create',
      ),
    ).rejects.toThrow(REFUSED);

    // Bots off: the named Primary is refused like any other chat there, and
    // the Work Entries keep admitting sends.
    gate.enabled = false;
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: primaryChatId }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: 'entry-recent', chatId: 'chat-recent' }),
    ).resolves.toBeUndefined();
  });
});
