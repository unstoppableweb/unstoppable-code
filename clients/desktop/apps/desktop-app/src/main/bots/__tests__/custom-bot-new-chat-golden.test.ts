/**
 * CAN-8682 golden: a person starts a new chat in a custom Bot from the docked
 * header's New chat. The window open request names the custom Bot with
 * `newWorkEntry`: main admits it once the Bot is available (fail closed) and
 * its Primary is ready, and sends the new Task on that Bot's `select_bot`, so
 * the Bot renderer makes it in the Bot's own workspace instead of showing the
 * Orchestrator first. The default Bot's New chat keeps its bare `new_entry`.
 * Settings still open without a chat, new or not, and the Bot's archives and
 * prompts are still refused beside a custom Bot.
 *
 * Covers the admission of `app-advisor:window-open`
 * (`IPC_CHANNELS.appAdvisorWindowOpen`, `api.appAdvisor.openWindow`) and
 * where its new Task goes.
 */
import type { AppAdvisorWindowOpenRequest } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  admitBotWindowTarget,
  botWindowLayout,
  botWindowNewEntryPlacement,
  botWindowSelectionProjectId,
  type BotWindowTargetDeps,
} from '../bot-window-target';

const BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac24';

interface Recorded {
  readonly available: string[];
  readonly primaries: BotId[];
}

function deps(recorded: Recorded, available = true): BotWindowTargetDeps {
  return {
    assertBotAvailable: (projectId): Promise<void> => {
      recorded.available.push(projectId);
      return available
        ? Promise.resolve()
        : Promise.reject(new Error('Bot was not found.'));
    },
    ensurePrimary: (botId): Promise<void> => {
      recorded.primaries.push(botId);
      return Promise.resolve();
    },
    readSavedProjectName: (): Promise<null> => Promise.resolve(null),
  };
}

function fresh(): Recorded {
  return { available: [], primaries: [] };
}

describe("a custom Bot's New chat (CAN-8682)", () => {
  it('admits a new Task for a custom Bot, in that Bot, after its availability and Primary', async () => {
    const recorded = fresh();
    const request: AppAdvisorWindowOpenRequest = {
      botId: BOT_ID,
      newWorkEntry: true,
      layout: 'docked',
    };
    const target = await admitBotWindowTarget(request, deps(recorded));
    expect(target).toEqual({ botId: BOT_ID });
    expect(recorded.available).toEqual([projectIdForBotId(BOT_ID)]);
    expect(recorded.primaries).toEqual([BOT_ID]);
    expect(botWindowSelectionProjectId(target)).toBe(projectIdForBotId(BOT_ID));
    // The new Task rides on the Bot's `select_bot`, never a bare command
    // the renderer would run on the Orchestrator.
    expect(botWindowNewEntryPlacement(request, target)).toBe('select');
    // The docked header asks for the dock, and gets it.
    expect(
      botWindowLayout('docked', {
        customBot: true,
        selectsChat: true,
        shown: 'docked',
      }),
    ).toBe('docked');
  });

  it("keeps the Orchestrator's New chat a bare new_entry, named or not", async () => {
    expect(botWindowNewEntryPlacement({ newWorkEntry: true }, null)).toBe(
      'command',
    );
    const recorded = fresh();
    const request: AppAdvisorWindowOpenRequest = {
      botId: APP_ADVISOR_BOT_ID,
      newWorkEntry: true,
    };
    const target = await admitBotWindowTarget(request, deps(recorded));
    expect(botWindowNewEntryPlacement(request, target)).toBe('command');
    // A request with no new chat makes no Task.
    expect(botWindowNewEntryPlacement({ botId: BOT_ID }, target)).toBeNull();
    expect(botWindowNewEntryPlacement(undefined, null)).toBeNull();
  });

  it('refuses a new Task for an unavailable custom Bot, before its Primary', async () => {
    const recorded = fresh();
    await expect(
      admitBotWindowTarget(
        { botId: BOT_ID, newWorkEntry: true },
        deps(recorded, false),
      ),
    ).rejects.toThrow('Bot was not found.');
    expect(recorded.primaries).toEqual([]);
  });

  it("refuses settings that also start a chat, and still the Bot's archives and prompts", async () => {
    const recorded = fresh();
    await expect(
      admitBotWindowTarget(
        { botId: BOT_ID, openSettings: true, newWorkEntry: true },
        deps(recorded),
      ),
    ).rejects.toThrow('Settings open without a chat.');
    await expect(
      admitBotWindowTarget(
        { botId: BOT_ID, newWorkEntry: true, archivedOverview: {} },
        deps(recorded),
      ),
    ).rejects.toThrow('A custom Bot opens only its own chats.');
    await expect(
      admitBotWindowTarget(
        { botId: BOT_ID, newWorkEntry: true, quickPrompt: 'hi' },
        deps(recorded),
      ),
    ).rejects.toThrow('A custom Bot opens only its own chats.');
    expect(recorded.available).toEqual([]);
  });
});
