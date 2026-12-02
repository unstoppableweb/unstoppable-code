/**
 * CAN-7405 golden (BOTS-26 slice 1): the person's New Bot dialog. Main's
 * window route admits only this computer's app window, creates through the
 * registry's one `core.bots.create` path as the person, keyed so a replay
 * after an unknown outcome or after instructions that were not saved never
 * makes a second Bot, writes no instructions for an untouched starter
 * template, saves edited instructions once, passes the registry's refusals on
 * (a name taken in any case, an unknown project) and writes nothing with Bots
 * off.
 */
const gate = { enabled: true };

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));

import type { IpcMainInvokeEvent } from 'electron';
import { newBotDraft, newBotRequest } from '@canopy/app-state/bots';
import type { BotCreateResponse } from '@canopy/desktop-shared/lib/bot-proposals';
import {
  BOT_GRANTS,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { createBotCreateHandler } from '../../ipc/bot-create';
import { renderBotDefaultInstructions as mainTemplate } from '../default-instructions';
import { createBotRegistryStore } from '../registry-store';
import { createBotVisibility } from '../visibility';

const PROJECT = 'workspace-one';

function enoent(): Error {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

interface Home {
  content: string;
  revision: number;
}

type CreateHandler = ReturnType<typeof createBotCreateHandler>;

interface Fixture {
  state: { botWrites: number; instructionSaves: number };
  hooks: { crashAfterBotWrite: boolean; failInstructionSave: boolean };
  homes: Map<string, Home>;
  list: () => Promise<BotRecord[]>;
  handler: (trusted?: boolean) => CreateHandler;
  home: (botId: BotId) => Promise<Home>;
}

function fixture(): Fixture {
  const state = { botWrites: 0, instructionSaves: 0 };
  const hooks = { crashAfterBotWrite: false, failInstructionSave: false };
  let bots: string | undefined;
  const projectExists = (id: string): Promise<boolean> =>
    Promise.resolve(id === PROJECT);
  const registry = createBotRegistryStore({
    filePath: '/s/bots.json',
    now: () => new Date(Date.UTC(2026, 10, 30)),
    isEnabled: () => gate.enabled,
    projectExists,
    log: () => undefined,
    fileSystem: {
      readFile: () =>
        bots === undefined ? Promise.reject(enoent()) : Promise.resolve(bots),
      rename: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      unlink: () => Promise.resolve(),
    },
    writeAtomically: (_path: string, contents: string) => {
      bots = contents;
      state.botWrites += 1;
      return Promise.resolve();
    },
  });
  const visibility = createBotVisibility({
    store: registry,
    isEnabled: () => gate.enabled,
    projectExists,
  });
  const runtime = createDesktopRuntime({
    botsHost: { store: registry, visibility, postCreate: [] },
  });
  type Runtime = ReturnType<typeof createDesktopRuntime>;
  const wrapped: Pick<Runtime, 'instruction'> = {
    instruction: async (operation, input, options) => {
      const result = await runtime.instruction(operation, input, options);
      if (hooks.crashAfterBotWrite) {
        hooks.crashAfterBotWrite = false;
        throw new Error('the reply was lost after the Bot write');
      }
      return result;
    },
  };
  // A Bot home: scaffolded with the template on first read, as bot-home does,
  // and a save must name the revision it read.
  const homes = new Map<string, Home>();
  const person: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [BOT_GRANTS.read, BOT_GRANTS.write],
  };
  const list = async (): Promise<BotRecord[]> =>
    (await runtime.query('core.bots.list', {}, { caller: person })).bots;
  const home = async (botId: BotId): Promise<Home> => {
    const existing = homes.get(botId);
    if (existing !== undefined) return existing;
    const record = (await list()).find((bot) => bot.botId === botId);
    if (record === undefined) throw new Error('no such Bot');
    const scaffolded = { content: mainTemplate(record), revision: 1 };
    homes.set(botId, scaffolded);
    return scaffolded;
  };
  const handler = (trusted = true): CreateHandler =>
    createBotCreateHandler({
      isTrustedSender: () => trusted,
      isEnabled: () => gate.enabled,
      runtime: () => wrapped,
      readInstructions: async (botId) => {
        const current = await home(botId);
        return { content: current.content, revision: String(current.revision) };
      },
      saveInstructions: async (botId, request) => {
        if (hooks.failInstructionSave) {
          hooks.failInstructionSave = false;
          throw new Error('disk full');
        }
        const current = await home(botId);
        if (String(current.revision) !== request.revision)
          throw new Error('The instructions changed.');
        homes.set(botId, {
          content: request.content,
          revision: current.revision + 1,
        });
        state.instructionSaves += 1;
        return String(current.revision + 1);
      },
    });
  return { state, hooks, homes, list, handler, home };
}

const event = {} as IpcMainInvokeEvent;

function custom(bots: readonly BotRecord[]): BotRecord[] {
  return bots.filter((bot) => bot.kind === 'custom');
}

function created(response: BotCreateResponse): BotRecord {
  if (!response.ok) throw new Error(`refused: ${response.reason}`);
  return response.bot;
}

beforeEach(() => {
  gate.enabled = true;
});

describe('New Bot window route', () => {
  it('refuses any sender but this computer’s app window, and an invalid request', async () => {
    const f = fixture();
    const request = newBotRequest(
      newBotDraft('project-triage'),
      'key-untrusted',
    );
    await expect(f.handler(false)(event, request)).rejects.toThrow(
      /app window/,
    );
    await expect(
      f.handler()(event, { ...request, botId: 'bot_x' }),
    ).rejects.toThrow(/Invalid/);
    expect(f.state.botWrites).toBe(0);
  });

  it('creates an untouched starter template through core.bots.create with no instructions write', async () => {
    const f = fixture();
    const draft = { ...newBotDraft('release-coordinator'), pins: [PROJECT] };
    const response = await f.handler()(
      event,
      newBotRequest(draft, 'key-template'),
    );
    const bot = created(response);
    expect(response).toMatchObject({ ok: true, instructionsSaved: true });
    expect(bot).toMatchObject({
      kind: 'custom',
      name: 'Release coordinator',
      description: draft.description,
      glyph: draft.glyph,
    });
    expect(bot.pins.map((pin) => pin.projectId)).toEqual([PROJECT]);
    expect(custom(await f.list())).toHaveLength(1);
    expect(f.state.instructionSaves).toBe(0);
    expect(f.homes.get(bot.botId)).toBeUndefined();
  });

  it('saves edited instructions once, and a replay of the same Create makes no second Bot', async () => {
    const f = fixture();
    const draft = {
      ...newBotDraft(),
      name: 'Docs keeper',
      instructions: 'Keep the docs current.\n',
    };
    const request = newBotRequest(draft, 'key-edited');
    const first = created(await f.handler()(event, request));
    expect(f.homes.get(first.botId)?.content).toBe('Keep the docs current.\n');
    const again = created(await f.handler()(event, request));
    expect(again.botId).toBe(first.botId);
    expect(custom(await f.list())).toHaveLength(1);
    expect(f.state.instructionSaves).toBe(1);
  });

  it('reports instructions that were not saved, and the replay saves them on the same Bot', async () => {
    const f = fixture();
    const request = newBotRequest(
      { ...newBotDraft(), name: 'Night watch', instructions: 'Watch CI.\n' },
      'key-save-fails',
    );
    f.hooks.failInstructionSave = true;
    const response = await f.handler()(event, request);
    expect(response).toMatchObject({ ok: true, instructionsSaved: false });
    const bot = created(response);
    expect((await f.home(bot.botId)).content).toBe(
      mainTemplate({ name: 'Night watch', description: null }),
    );
    const replay = await f.handler()(event, request);
    expect(replay).toMatchObject({ ok: true, instructionsSaved: true });
    expect(created(replay).botId).toBe(bot.botId);
    expect(f.homes.get(bot.botId)?.content).toBe('Watch CI.\n');
    expect(custom(await f.list())).toHaveLength(1);
  });

  it('answers a lost reply as offline, and the keyed replay returns the Bot already created', async () => {
    const f = fixture();
    const request = newBotRequest(
      newBotDraft('project-triage'),
      'key-lost-reply',
    );
    f.hooks.crashAfterBotWrite = true;
    expect(await f.handler()(event, request)).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(custom(await f.list())).toHaveLength(1);
    const replay = created(await f.handler()(event, request));
    expect(custom(await f.list()).map((bot) => bot.botId)).toEqual([
      replay.botId,
    ]);
  });

  it('passes on a name taken in another case and an unknown project, creating nothing', async () => {
    const f = fixture();
    created(
      await f.handler()(
        event,
        newBotRequest(newBotDraft('release-coordinator'), 'key-original'),
      ),
    );
    const writes = f.state.botWrites;
    expect(
      await f.handler()(
        event,
        newBotRequest(
          { ...newBotDraft(), name: 'RELEASE COORDINATOR' },
          'key-same-name',
        ),
      ),
    ).toEqual({ ok: false, reason: 'name_conflict' });
    expect(
      await f.handler()(
        event,
        newBotRequest(
          { ...newBotDraft(), name: 'Pinned', pins: ['gone-project'] },
          'key-gone-project',
        ),
      ),
    ).toEqual({ ok: false, reason: 'unknown_project' });
    expect(custom(await f.list())).toHaveLength(1);
    expect(f.state.botWrites).toBe(writes);
  });

  it('writes nothing with Bots off', async () => {
    const f = fixture();
    gate.enabled = false;
    expect(
      await f.handler()(
        event,
        newBotRequest(
          { ...newBotDraft('project-triage'), instructions: 'x\n' },
          'key-bots-off',
        ),
      ),
    ).toEqual({ ok: false, reason: 'experiment_off' });
    expect(f.state).toEqual({ botWrites: 0, instructionSaves: 0 });
  });
});
