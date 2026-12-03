/**
 * The activity Memory section's scopes (CAN-8681, BOTS-25 phase 03b). A
 * Bot's page lists the Bot's own memory and then the person's once main
 * lists that Bot; without it (Bots off in Labs) a Bot's page and every other
 * page list what they did before. When the window cannot read the scope
 * list, a Bot's page keeps its own Bot, named by the registry, so the section
 * never reads as if the Bot had no memory; main still checks the Bot again
 * on every read.
 */
import type {
  MemoryPanelScope,
  MemoryScopeBot,
  MemoryScopeBotsState,
} from '@canopy/ui-app/local-memory';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  memorySectionBotName,
  memorySectionKey,
  memorySectionScopes,
} from '../memory-section-scopes';

const USER: MemoryPanelScope = {
  scope: { scope: 'user' },
  label: 'Your memories',
  savedFor: 'every project',
};
const CUSTOM_BOT_PROJECT = 'bot--01jdc4xk2m8q7r9s5t6v3w0yzn';
const CUSTOM_BOT_ID = 'bot_01jdc4xk2m8q7r9s5t6v3w0yzn';

function scopesFor(
  projectId: string,
  botName: string | null,
  privateMemory = false,
): MemoryPanelScope[] {
  return memorySectionScopes({
    projectId,
    projectName: 'Website',
    privateMemory,
    userScope: USER,
    botName,
  });
}

describe('memorySectionScopes (CAN-8681)', () => {
  it("lists a custom Bot's own memory, named by the Bot, then the person's", () => {
    expect(scopesFor(CUSTOM_BOT_PROJECT, 'Writer')).toEqual([
      {
        scope: { scope: 'bot', botId: CUSTOM_BOT_ID },
        label: 'Writer',
        savedFor: 'Writer',
      },
      USER,
    ]);
  });

  it("lists the default Bot's own memory on its page", () => {
    expect(scopesFor(APP_ADVISOR_PROJECT_ID, 'Orchestrator')[0]?.scope).toEqual(
      { scope: 'bot', botId: APP_ADVISOR_BOT_ID },
    );
  });

  it("lists no Bot scope on a Bot's page until main lists that Bot", () => {
    for (const projectId of [CUSTOM_BOT_PROJECT, APP_ADVISOR_PROJECT_ID]) {
      const scopes = scopesFor(projectId, null);
      expect(scopes.some(({ scope }) => scope.scope === 'bot')).toBe(false);
      expect(scopes).toEqual([
        USER,
        {
          scope: { scope: 'workspace', workspaceId: projectId },
          label: 'Website',
          savedFor: 'Website',
        },
      ]);
    }
  });

  it('never lists a Bot scope on a project page, whatever name is passed', () => {
    const workspace = {
      scope: { scope: 'workspace', workspaceId: 'proj-1' },
      label: 'Website',
      savedFor: 'Website',
    };
    expect(scopesFor('proj-1', 'Writer')).toEqual([USER, workspace]);
    expect(scopesFor('proj-1', null, true)).toEqual([workspace]);
    expect(scopesFor(STANDALONE_CHAT_PROJECT_ID, 'Writer')).toEqual([USER]);
  });

  it('gives each scope list its own panel key', () => {
    const keys = [
      scopesFor(CUSTOM_BOT_PROJECT, 'Writer'),
      scopesFor(CUSTOM_BOT_PROJECT, null),
      scopesFor('proj-1', null),
      scopesFor('proj-1', null, true),
      scopesFor(STANDALONE_CHAT_PROJECT_ID, null),
    ].map(memorySectionKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('memorySectionBotName (CAN-8681)', () => {
  const writer: MemoryScopeBot = {
    botId: CUSTOM_BOT_ID,
    kind: 'custom',
    name: 'Writer',
    deletedAt: null,
  };
  const orchestrator: MemoryScopeBot = {
    botId: APP_ADVISOR_BOT_ID,
    kind: 'default',
    name: 'Orchestrator',
    deletedAt: null,
  };
  const name = (
    state: MemoryScopeBotsState,
    projectId = CUSTOM_BOT_PROJECT,
  ): string | null => memorySectionBotName(state, projectId);

  it("names the page's Bot when main lists it", () => {
    expect(name({ status: 'listed', bots: [orchestrator, writer] })).toBe(
      'Writer',
    );
    expect(name({ status: 'listed', bots: [orchestrator] })).toBeNull();
    expect(name({ status: 'none' })).toBeNull();
  });

  it("keeps the page's own Bot, named by the registry, when the scope list cannot be read", () => {
    // The Bot window once refused core.memory.scopes.list, and the section
    // hid the Bot's memory as if it had none.
    const unavailable: MemoryScopeBotsState = {
      status: 'unavailable',
      registry: [orchestrator, writer],
    };
    expect(name(unavailable)).toBe('Writer');
    expect(name(unavailable, APP_ADVISOR_PROJECT_ID)).toBe('Orchestrator');
    const scopes = memorySectionScopes({
      projectId: CUSTOM_BOT_PROJECT,
      projectName: 'Website',
      privateMemory: false,
      userScope: USER,
      botName: name(unavailable),
    });
    expect(scopes[0]?.scope).toEqual({ scope: 'bot', botId: CUSTOM_BOT_ID });
  });

  it('names no Bot without a live registry row, or on a project page', () => {
    expect(
      name({ status: 'unavailable', registry: [orchestrator] }),
    ).toBeNull();
    expect(name({ status: 'unavailable', registry: [] })).toBeNull();
    expect(
      name({
        status: 'unavailable',
        registry: [{ ...writer, deletedAt: 'x' }],
      }),
    ).toBeNull();
    expect(
      name({ status: 'listed', bots: [{ ...writer, deletedAt: 'x' }] }),
    ).toBeNull();
    expect(name({ status: 'listed', bots: [writer] }, 'proj-1')).toBeNull();
    expect(
      name({ status: 'unavailable', registry: [writer] }, 'proj-1'),
    ).toBeNull();
  });
});
