import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  spawnProviderProcessDirect,
  type ProviderProcess,
} from '../../provider-process/spawn';
import type * as AuthConfig from '../auth-config';
import {
  forkOpenCodeCapabilityBinding,
  saveOpenCodeCapabilitySnapshot,
  type OpenCodeCapabilityBinding,
} from '../capability-snapshot';
import {
  runOpenCodeTurn,
  type OpenCodeTurnHost,
  type OpenCodeTurnRequest,
} from '../turn-driver';

jest.mock(
  require.resolve('@agentclientprotocol/sdk/unstable', {
    paths: [`${__dirname}/../../acp`],
  }),
  (): unknown =>
    process.getBuiltinModule('node:module').createRequire(__filename)(
      require.resolve('@agentclientprotocol/sdk/unstable', {
        paths: [`${__dirname}/../../acp`],
      }),
    ),
);

jest.mock('../auth-config', () => ({
  ...jest.requireActual<typeof AuthConfig>('../auth-config'),
  assertOpenCodeSystemConfigSafe: (): Promise<void> => Promise.resolve(),
}));

const AGENT = join(__dirname, 'fake-agent.mjs');
const NEW_SESSION = 'opencode-fixture';
const SAVED_SESSION = 'saved-session';
const LOST_SESSION = 'missing';
const IN_A_CHAT = {
  resumePolicy: 'recover',
  capabilityChanges: 'announce',
} as const;
const REFUSED = { isError: true, requestRejected: true };

describe('OpenCode turns', () => {
  let cwd: string;
  let profileDir: string;
  let turnEnd: AbortController;
  let started: {
    database: string | undefined;
    state: string | undefined;
    updatesOff: string | undefined;
  }[];
  let running: Set<ProviderProcess>;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'opencode-turn-'));
    profileDir = join(cwd, 'profile');
    turnEnd = new AbortController();
    started = [];
    running = new Set();
  });

  afterEach(async () => {
    turnEnd.abort();
    await Promise.all([...running].map((agent) => agent.stop()));
    await rm(cwd, { recursive: true, force: true });
  });

  async function run(
    request: Partial<OpenCodeTurnRequest>,
    agentEnv: Record<string, string> = {},
    host: Partial<OpenCodeTurnHost> = {},
  ): Promise<{
    result: Awaited<ReturnType<typeof runOpenCodeTurn>>;
    shown: string;
    notices: string;
    asked: string[];
  }> {
    const log = join(cwd, 'lifecycle.jsonl');
    await writeFile(log, '');
    const events: Record<string, unknown>[] = [];
    const home = join(cwd, 'home');
    const result = await runOpenCodeTurn(
      {
        executable: process.execPath,
        prefix: [AGENT],
        spawnProcess: (spawned) => {
          started.push({
            database: spawned.env.OPENCODE_DB,
            state: spawned.env.XDG_STATE_HOME,
            updatesOff: spawned.env.OPENCODE_DISABLE_AUTOUPDATE,
          });
          const agent = spawnProviderProcessDirect(spawned);
          running.add(agent);
          agent.once('close', () => {
            running.delete(agent);
          });
          return agent;
        },
        processOwner: { kind: 'turn', id: 'golden' },
        rawModelId: 'fixture/model',
        prompt: 'hello',
        signal: turnEnd.signal,
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          XDG_DATA_HOME: join(cwd, 'data'),
          OPENCODE_AUTH_CONTENT: '{}',
          OPENCODE_FIXTURE_LIFECYCLE_LOG: log,
          ...agentEnv,
        },
        profileDir,
        ...request,
      },
      {
        authorize: () => Promise.resolve({ decision: 'deny' }),
        emit: (event) => {
          events.push(event);
        },
        ...host,
      },
    );
    expect(running.size).toBe(0);
    const calls = await readFile(log, 'utf8');
    return {
      result,
      shown: JSON.stringify(events),
      notices: JSON.stringify(events.filter(({ role }) => role === 'system')),
      asked: [...calls.matchAll(/"(session\/(?:new|load|prompt))"/g)].map(
        ([, method = '']) => method,
      ),
    };
  }

  async function saveSession(
    sessionId = SAVED_SESSION,
    request: Partial<OpenCodeTurnRequest> = {},
    host: Partial<OpenCodeTurnHost> = {},
  ): Promise<void> {
    const { result } = await run(
      request,
      { OPENCODE_FIXTURE_SESSION_ID: sessionId },
      host,
    );
    expect(result).toMatchObject({ isError: false, sessionId });
  }

  it('continues the saved session after its account is renamed, without showing old messages again', async () => {
    await saveSession();
    const { result, shown, asked } = await run(
      { sessionId: SAVED_SESSION },
      { OPENCODE_FIXTURE_CONNECTION_LABEL: 'Renamed account' },
    );
    expect(result).toMatchObject({ isError: false, sessionId: SAVED_SESSION });
    expect(asked).toEqual(['session/load', 'session/prompt']);
    expect(shown).toContain('OpenCode fixture reply.');
    expect(shown).not.toContain('Replayed history');
    const nativeDatabase = join(cwd, 'data', 'opencode', 'opencode.db');
    expect(started.map(({ database }) => database)).toEqual([
      nativeDatabase,
      nativeDatabase,
    ]);
  });

  it('sends nothing through another account, from a saved session or a copy of it', async () => {
    await saveSession();
    const copy = { sessionId: 'copied-session', profileDir: join(cwd, 'copy') };
    await forkOpenCodeCapabilityBinding(
      profileDir,
      SAVED_SESSION,
      copy.profileDir,
      copy.sessionId,
      turnEnd.signal,
    );
    expect((await run(copy)).asked).toEqual(['session/load', 'session/prompt']);

    for (const session of [{ sessionId: SAVED_SESSION }, copy]) {
      const { result, asked } = await run(
        { ...session, ...IN_A_CHAT },
        { OPENCODE_FIXTURE_CONNECTION_ID: 'cred_another' },
      );
      expect(result).toMatchObject(REFUSED);
      expect(asked).toEqual(['session/load']);
    }
  });

  it('sends nothing when the account changes while the message is being prepared', async () => {
    const file = join(cwd, 'connection.json');
    const account = (id: string): Promise<void> =>
      writeFile(
        file,
        JSON.stringify({
          type: 'credential',
          id,
          method: 'oauth',
          label: 'Fixture',
        }),
      );
    await account('cred_before');
    let changed = false;
    const { result, asked } = await run(
      {},
      { OPENCODE_FIXTURE_CONNECTION_FILE: file },
      {
        beforePrompt: async () => {
          await account('cred_after');
          changed = true;
        },
      },
    );
    expect(changed).toBe(true);
    expect(result).toMatchObject(REFUSED);
    expect(asked).toEqual(['session/new']);
  });

  it('refuses a session saved without its account before OpenCode starts', async () => {
    await saveOpenCodeCapabilitySnapshot(
      profileDir,
      SAVED_SESSION,
      {
        version: 1,
        runtime: {},
        contextDigest: 'a'.repeat(64),
        providerSettingsDigest: 'b'.repeat(64),
        files: {},
        mcp: [],
      },
      undefined,
      turnEnd.signal,
    );
    const { result } = await run({ sessionId: SAVED_SESSION, ...IN_A_CHAT });
    expect(result).toMatchObject(REFUSED);
    expect(started).toEqual([]);
  });

  it('starts over in a chat whose session OpenCode lost, and says so', async () => {
    await saveSession(LOST_SESSION);
    const onSessionCleared = jest.fn();
    const { result, notices, asked } = await run(
      { sessionId: LOST_SESSION, ...IN_A_CHAT },
      {},
      { onSessionCleared },
    );
    expect(result).toMatchObject({ isError: false, sessionId: NEW_SESSION });
    expect(asked).toEqual(['session/load', 'session/new', 'session/prompt']);
    expect(onSessionCleared).toHaveBeenCalledTimes(1);
    expect(notices).toContain('previous session');
    expect(notices).not.toContain('capabilities changed');
  });

  it('starts over in a chat with no record of its session, and says so', async () => {
    const onSessionCleared = jest.fn();
    const { result, notices, asked } = await run(
      { sessionId: 'never-saved', ...IN_A_CHAT },
      {},
      { onSessionCleared },
    );
    expect(result).toMatchObject({ isError: false, sessionId: NEW_SESSION });
    expect(asked).toEqual(['session/new', 'session/prompt']);
    expect(onSessionCleared).toHaveBeenCalledTimes(1);
    expect(notices).toContain('previous session');
  });

  it('refuses to start over outside a chat', async () => {
    const unknown = await run({ sessionId: 'never-saved' });
    expect(unknown.result).toMatchObject(REFUSED);
    expect(started).toEqual([]);

    await saveSession(LOST_SESSION);
    const lost = await run({ sessionId: LOST_SESSION });
    expect(lost.result).toMatchObject(REFUSED);
    expect(lost.asked).toEqual(['session/load']);
  });

  it.each(['a skill', 'a tool server', 'an instruction'])(
    'says in a chat that something changed when %s did, and refuses to go on outside one',
    async (what) => {
      const skills = join(cwd, 'skills');
      const skill = join(skills, 'SKILL.md');
      await mkdir(skills);
      await writeFile(skill, 'Review the change.');
      const bindings: OpenCodeCapabilityBinding[] = [];
      const host: Partial<OpenCodeTurnHost> = {
        onSession: (_sessionId, binding) => {
          bindings.push(binding);
        },
      };
      const before = {
        capabilityRoots: [skills],
        capabilityContext: { instructions: 'Be brief.' },
      };
      await saveSession(SAVED_SESSION, before, host);
      const same = await run(
        { ...before, sessionId: SAVED_SESSION, ...IN_A_CHAT },
        {},
        host,
      );
      expect(same.result.isError).toBe(false);
      expect(same.notices).toBe('[]');

      if (what === 'a skill') await writeFile(skill, 'Approve the change.');
      const after = {
        ...before,
        sessionId: SAVED_SESSION,
        ...(what === 'a tool server' && {
          mcpSnapshot: [{ name: 'docs', identity: 'docs', tools: [] }],
        }),
        ...(what === 'an instruction' && {
          capabilityContext: { instructions: 'Be thorough.' },
        }),
      };
      const outside = await run(after, {}, host);
      expect(outside.result).toMatchObject(REFUSED);
      expect(outside.asked).toEqual(['session/load']);

      const inChat = await run({ ...after, ...IN_A_CHAT }, {}, host);
      expect(inChat.result.isError).toBe(false);
      expect(inChat.asked).toEqual(['session/load', 'session/prompt']);
      expect(inChat.notices).toContain('capabilities changed');
      expect(inChat.notices).not.toContain('previous session');
      expect(bindings.map(({ generation }) => generation)).toEqual([1, 1, 2]);
    },
  );

  it.each([
    [
      'a model OpenCode does not offer',
      { rawModelId: 'fixture/other' },
      'select',
    ],
    [
      'a thinking level OpenCode ignored',
      { thinkingLevel: 'high' },
      'mismatch',
    ],
    [
      'a thinking level that changed the model',
      { thinkingLevel: 'high' },
      'snap-model',
    ],
  ] as const)('sends nothing with %s', async (_what, choice, effort) => {
    const { result, asked } = await run(choice, {
      OPENCODE_FIXTURE_EFFORT: effort,
    });
    expect(result).toMatchObject(REFUSED);
    expect(asked).toEqual(['session/new']);
  });

  it('sends the message on the chosen model and thinking level', async () => {
    const { result } = await run(
      { prompt: 'SELECTED', thinkingLevel: 'high' },
      {
        OPENCODE_FIXTURE_EFFORT: 'select',
        OPENCODE_FIXTURE_INITIAL_MODEL: 'fixture/initial',
      },
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.responseText)).toEqual({
      selected: 'fixture/model',
      effort: 'high',
    });
  });

  it('ends OpenCode before a stopped turn returns', async () => {
    const { result, asked } = await run(
      { prompt: 'HOLD' },
      { OPENCODE_FIXTURE_OUTLIVES_INPUT: 'yes' },
      {
        emit: (event) => {
          if (JSON.stringify(event).includes('Waiting.')) turnEnd.abort();
        },
      },
    );
    expect(asked).toEqual(['session/new', 'session/prompt']);
    expect(result).toMatchObject({ cancelled: true, isError: false });
  });

  it("keeps OpenCode's state in the app's folder and its own updates off", async () => {
    const { result } = await run(
      {},
      {
        XDG_STATE_HOME: join(cwd, 'state-of-the-person'),
        OPENCODE_DISABLE_AUTOUPDATE: 'false',
      },
    );
    expect(result.isError).toBe(false);
    expect(started).toMatchObject([
      { state: join(profileDir, 'state'), updatesOff: 'true' },
    ]);
  });

  it('ends the turn when OpenCode reports a finished tool nobody approved', async () => {
    const { result, asked } = await run({ prompt: 'UNAPPROVED' });
    expect(asked).toEqual(['session/new', 'session/prompt']);
    expect(result).toMatchObject({ isError: true, cancelled: false });
  });

  it('removes its private folder when OpenCode cannot start', async () => {
    const privateFolders = (): string[] =>
      readdirSync(profileDir).filter((name) => name.startsWith('turn-'));
    let atStart: string[] = [];
    const { result } = await run({
      spawnProcess: () => {
        atStart = privateFolders();
        throw new Error('spawn refused');
      },
    });
    expect(result.isError).toBe(true);
    expect(atStart).toHaveLength(1);
    expect(privateFolders()).toEqual([]);
  });
});
