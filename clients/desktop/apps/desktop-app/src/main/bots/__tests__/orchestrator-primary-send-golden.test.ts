/**
 * CAN-7420 (BOTS-20 slice 2) golden: a person's send reaches the
 * Orchestrator's Primary chat in its Bot-level scope `(app-advisor, home)`
 * only while the Bots experiment is on.
 *
 * Main's own scope check (`assertBotChatScope`) guards every person's send
 * (this computer's windows and Remote Control) and every new tab, over a
 * disposable data directory with the real Bot registry, chat state and Work
 * Entries:
 * - Bots on: a send to the current Primary is admitted, and so are a new
 *   chat tab beside it and a send to that live tab (owner decision
 *   2026-12-03, CAN-8872).
 * - A chat ID with no tab in the Primary scope, a file tab there and a send
 *   without a chat are refused; before the Primary exists, a new tab is too.
 * - Bots off: the named Primary and the tabs beside it are refused.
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
import {
  createPersistedChatTab,
  createPersistedFileTab,
} from '@canopy/desktop-shared/persisted-chat-state';
import { assertBotChatScope } from '../bot-chat-scope';
import { captureLocalBotEffectAdmission } from '../bot-effect-admission';
import { ensureBotPrimaryReady } from '../primary-provisioning';
import { getBotRegistryStore } from '../registry-store';
import { getChatStateService } from '../../services/chat-state-service';
import { createWorkEntry } from '../../lib/cowork-work-entries';
import { readChatTabsFile } from '../../lib/chat-tabs-reader';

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
  it('admits the current Primary and live chat tabs beside it only while Bots are on, and refuses a chat with no tab there', async () => {
    await seedWorkEntry();
    gate.enabled = true;
    // Before the Primary exists, its scope admits nothing, not even a new tab.
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'not-yet-named' }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID }, 'create'),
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

    // A new chat tab beside the Primary is admitted (+ or Cmd/Ctrl+T), and
    // once it is written, a send to it is too (CAN-8872).
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID }, 'create'),
    ).resolves.toBeUndefined();
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'chat-extra' }),
    ).rejects.toThrow(REFUSED);
    const home = await readChatTabsFile(
      APP_ADVISOR_PROJECT_ID,
      BOT_PRIMARY_SCOPE_ID,
    );
    await getChatStateService().replaceCompatibilityTabs(
      { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: BOT_PRIMARY_SCOPE_ID },
      {
        version: 1,
        tabs: [
          ...home.tabs,
          createPersistedChatTab({
            id: 'chat-extra',
            createdAt: '2026-12-03T00:00:00.000Z',
          }),
          createPersistedFileTab({
            id: 'file-extra',
            filePath: 'notes.md',
            createdAt: '2026-12-03T00:00:00.000Z',
          }),
        ],
        activeTabId: 'chat-extra',
      },
      { changedTabIds: ['chat-extra', 'file-extra'] },
    );
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'chat-extra' }),
    ).resolves.toBeUndefined();

    // A chat with no tab in the Primary scope (another scope's chat), a file
    // tab there and a send without a chat are refused.
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'chat-recent' }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'file-extra' }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID }),
    ).rejects.toThrow(REFUSED);

    // Bots off: the named Primary and the tab beside it are refused, no new
    // tab is admitted there, and the Work Entries keep admitting sends.
    gate.enabled = false;
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: primaryChatId }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID, chatId: 'chat-extra' }),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: BOT_PRIMARY_SCOPE_ID }, 'create'),
    ).rejects.toThrow(REFUSED);
    await expect(
      scopeCheck({ worktreeId: 'entry-recent', chatId: 'chat-recent' }),
    ).resolves.toBeUndefined();
  });
});
