import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { expandCoworkWorkspace } from './coworkWorkEntryDoneFixture.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
  seedCoworkWorkspace,
  seedWorktreeChat,
  writeJson,
} from './seeders/index.mjs';

const PROJECT = 'garden-cowork';
const IDLE = 'idle';
const BUSY = 'busy';
const SCHEDULED = 'scheduled';
const PICKED = 'picked';
const MODEL = 'sonnet';
const MARKET = 'garden-market';
const PLUGIN = 'garden-kit';
const SKILL = `${PLUGIN}:watering-plan`;
const SKILL_TEXT = 'Water the tomatoes before nine and the ferns after six.';
const INDEX_BYTES = 80 * 1024;
const PICK = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [{ marketplaceId: MARKET, pluginName: PLUGIN }],
};
const FROM_PROJECT = { inheritedPluginDefaultsVersion: 1 };
const FROM_CHAT = { pluginSelections: PICK };
const PLUGIN_OF = {
  [IDLE]: FROM_PROJECT,
  [BUSY]: FROM_PROJECT,
  [SCHEDULED]: FROM_CHAT,
  [PICKED]: FROM_CHAT,
};
const REFUSED = /can.t run in the background service/i;
const HELD_REPLY = 'The long job is finished.';
const LATER_REPLY = 'Nothing else is waiting.';
const TURN = { timeout: 90_000 };

const senderOf = (task) => `${task}-sender`;
const chatOf = (task) => `${task}-chat`;
const newKey = (name) => `Canopy-C${name}${randomBytes(4).toString('hex')}`;
const tagged = (key, tag, text) =>
  `[${key}] [Canopy-Mock-Request:${tag}] ${text}`;
const says = (text) => ({ text, stopReason: 'end_turn' });
const calls = (id, name, input) => ({
  toolCalls: [{ id, name, input }],
  stopReason: 'tool_use',
});

function writeText(file, lines) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join('\n')}\n`);
}

function indexText() {
  const lines = ['# Garden kit', ''];
  let bytes = 0;
  for (let bed = 1; bytes < INDEX_BYTES; bed += 1) {
    const line = `- Bed ${bed}: check the soil, note the light and log the harvest.`;
    lines.push(line);
    bytes += line.length + 1;
  }
  return lines;
}

function seedPlugin(userDataDir) {
  const plugins = path.join(
    userDataDir,
    'provider-state',
    'home',
    '.claude',
    'plugins',
  );
  const market = path.join(plugins, 'marketplaces', MARKET);
  const manifest = path.join(market, '.claude-plugin', 'marketplace.json');
  const folder = path.join(market, PLUGIN);
  const now = new Date().toISOString();
  const facts = {
    name: PLUGIN,
    description: 'Plans the work in a garden.',
    version: '1.0.0',
    sourcePath: `./${PLUGIN}`,
    details: {
      skills: [],
      agents: [],
      commands: [],
      hooks: [],
      mcpServers: [],
      lspServers: [],
      hasReadme: false,
    },
  };
  writeJson(manifest, {
    name: MARKET,
    owner: { name: 'Garden' },
    plugins: [{ name: PLUGIN, source: facts.sourcePath }],
  });
  writeJson(path.join(folder, '.claude-plugin', 'plugin.json'), {
    name: PLUGIN,
    version: facts.version,
  });
  writeText(path.join(folder, 'index.md'), indexText());
  writeText(path.join(folder, 'skills', 'watering-plan', 'SKILL.md'), [
    '---',
    'name: watering-plan',
    'description: Says when to water.',
    '---',
    '',
    SKILL_TEXT,
  ]);
  writeJson(path.join(plugins, 'known_marketplaces.json'), {
    [MARKET]: {
      source: { source: 'directory', path: market },
      installLocation: market,
      lastUpdated: now,
    },
  });
  writeJson(path.join(userDataDir, 'plugins-cache.json'), {
    version: 2,
    lastRefreshed: now,
    lastProviderRefreshAt: now,
    marketplaces: [
      {
        id: MARKET,
        name: MARKET,
        description: 'Plugins for the garden.',
        sourceType: 'directory',
        sourceUrl: market,
        installLocation: market,
        lastUpdated: now,
        pluginCount: 1,
        plugins: [
          {
            ...facts,
            marketplaceId: MARKET,
            providerSupport: { claude: 'native', codex: 'none' },
            facets: {
              claude: {
                ...facts,
                provider: 'claude',
                mode: 'native',
                installLocation: folder,
                marketplacePath: manifest,
              },
            },
          },
        ],
        providerStatus: {
          claude: {
            provider: 'claude',
            state: 'valid',
            accepted: true,
            pluginCount: 1,
            lastCheckedAt: now,
            marketplaceName: MARKET,
            marketplacePath: manifest,
            installLocation: market,
          },
          codex: {
            provider: 'codex',
            state: 'invalid',
            accepted: false,
            pluginCount: 0,
            lastCheckedAt: now,
          },
        },
        validProviders: ['claude'],
      },
    ],
  });
}

function seedProject(userDataDir) {
  const folder = path.join(userDataDir, 'garden');
  writeText(path.join(folder, 'README.md'), ['# Garden notes']);
  writeJson(path.join(userDataDir, 'preferences.json'), {
    version: 1,
    preferences: { onboardingCompleted: ['v1'] },
  });
  seedCoworkWorkspace({
    userDataDir,
    workspaceId: PROJECT,
    name: 'Garden',
    collapsed: false,
    externalPath: folder,
    providerType: 'claude',
    defaultModel: MODEL,
    seedMessage: false,
    defaultPluginSelections: PICK,
  });
  const tasks = [
    IDLE,
    BUSY,
    SCHEDULED,
    PICKED,
    senderOf(IDLE),
    senderOf(BUSY),
    senderOf(PICKED),
  ];
  writeJson(
    path.join(userDataDir, 'workspaces', PROJECT, 'work-entries.json'),
    {
      version: 1,
      entries: tasks.map((id) => ({
        id,
        title: `Garden ${id}`,
        createdAt: '2026-05-01T12:00:00.000Z',
      })),
    },
  );
  for (const task of tasks)
    seedWorktreeChat({
      userDataDir,
      workspaceId: PROJECT,
      worktreeId: task,
      providerType: 'claude',
      tabs: [
        {
          id: chatOf(task),
          title: `Garden ${task}`,
          model: MODEL,
          approvalMode: 'full-access',
          ...PLUGIN_OF[task],
        },
      ],
    });
}

async function mockGet(route, key) {
  const response = await fetch(
    `${DEFAULT_MOCK_BASE_URL}/__mock/${route}?key=${key}`,
  );
  expect(response.ok).toBe(true);
  return response.json();
}

const heldTurns = async (key) =>
  (await mockGet('barrier', key)).barriers.find(({ name }) => name === 'finish')
    ?.waiting ?? 0;

async function releaseHeldTurn(key) {
  const response = await fetch(`${DEFAULT_MOCK_BASE_URL}/__mock/barrier`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, name: 'finish' }),
  });
  expect(response.ok).toBe(true);
}

const lastTurnRequest = async (key, tag) =>
  (await mockGet('requests', key)).requests.findLast(
    (request) => request.toolNames.length > 0 && request.tag === tag,
  );

const toolResult = (request, toolUseId) =>
  request?.body.messages
    .flatMap(({ content }) => (Array.isArray(content) ? content : []))
    .find(
      (block) =>
        block.type === 'tool_result' && block.tool_use_id === toolUseId,
    );

async function registerReceiver(key, reply) {
  await registerScenario(DEFAULT_MOCK_BASE_URL, key, {
    llm: {
      captureRequestBodies: true,
      steps: [says('This request has no scripted answer.')],
      stepsByRequestTag: {
        held: [
          {
            ...says(HELD_REPLY),
            waitFor: 'finish',
            barrierTimeoutMs: 170_000,
          },
        ],
        automatic: [
          calls('toolu_open_skill', 'Skill', { skill: SKILL }),
          says(reply),
        ],
        later: [says(LATER_REPLY)],
      },
    },
  });
}

test.describe('messages that no person sent, in a Cowork project', () => {
  let userDataDir;
  let electronApp;
  let app;
  let window;

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    userDataDir = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'canopy-automatic-messages-')),
    );
    seedProject(userDataDir);
    seedPlugin(userDataDir);
    ({ electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir, sharesClaudeFolderWithCoreDaemon: true }),
    ));
    window = await electronApp.firstWindow();
    app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 60_000 });
    await app.openChatPage();
    await expandCoworkWorkspace(window, PROJECT);
  });

  test.afterAll(async () => {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
    else if (userDataDir) rmSync(userDataDir, { recursive: true, force: true });
  });

  const panelOf = (task) =>
    window.locator(
      `[data-testid="panel-content-chat"][data-panel-id="panel-chat-${chatOf(task)}"]`,
    );
  const shown = (task, text) =>
    panelOf(task)
      .getByTestId('chat-message-list-content')
      .getByText(text, { exact: true });

  async function openTask(task) {
    await window.getByTestId(`sidebar-work-entry-${task}`).click();
    await expect(panelOf(task)).toBeVisible();
  }

  async function sendAsPerson(task, text) {
    await panelOf(task).getByRole('textbox').first().fill(text);
    await panelOf(task).getByRole('button', { name: 'Send message' }).click();
  }

  const saved = (task, role, text) =>
    window.evaluate(
      async ({ scope, chatId, wantedRole, wanted }) => {
        const { messages } = await window.api.chat.getTranscriptPage({
          ...scope,
          chatId,
        });
        return messages.filter(
          (message) =>
            message.role === wantedRole &&
            JSON.stringify(message.blocks).includes(wanted),
        ).length;
      },
      {
        scope: { projectId: PROJECT, worktreeId: task },
        chatId: chatOf(task),
        wantedRole: role,
        wanted: text,
      },
    );

  async function sendAsAgent(task, text) {
    const key = newKey('sender');
    const told = `The ${task} chat has the message.`;
    await registerScenario(DEFAULT_MOCK_BASE_URL, key, {
      llm: {
        captureRequestBodies: true,
        steps: [says('This request has no scripted answer.')],
        stepsByRequestTag: {
          ask: [
            calls('toolu_send', 'mcp__canopy__DispatchAction', {
              action: {
                type: 'projects.send_message',
                projectId: PROJECT,
                taskId: task,
                chatId: chatOf(task),
                text,
              },
            }),
            says(told),
          ],
        },
      },
    });
    await openTask(senderOf(task));
    await sendAsPerson(
      senderOf(task),
      tagged(key, 'ask', `Tell the ${task} chat.`),
    );
    await expect(shown(senderOf(task), told)).toBeVisible(TURN);
    const result = toolResult(await lastTurnRequest(key, 'ask'), 'toolu_send');
    const answer = JSON.stringify(result);
    expect(result, 'the messaging tool answered').toBeTruthy();
    expect(answer).not.toMatch(REFUSED);
    expect(result.is_error ?? false, answer).toBe(false);
  }

  async function expectAnsweredOnce({ task, key, text, reply }) {
    await openTask(task);
    await expect(shown(task, reply).first()).toBeVisible(TURN);
    expect(
      JSON.stringify(
        (await lastTurnRequest(key, 'automatic'))?.body.messages ?? [],
      ),
      'the turn could open the skill of the plugin',
    ).toContain(SKILL_TEXT);

    await sendAsPerson(task, tagged(key, 'later', 'Is anything else waiting?'));
    await expect(shown(task, LATER_REPLY).first()).toBeVisible(TURN);
    await expect(
      panelOf(task).getByRole('button', {
        name: 'Stop generation',
        exact: true,
      }),
    ).toHaveCount(0);

    await expect(shown(task, reply)).toHaveCount(1);
    expect(await saved(task, 'assistant', reply)).toBe(1);
    expect(await saved(task, 'user', text)).toBe(1);
    await expect(panelOf(task).getByText(REFUSED)).toHaveCount(0);
    await expect(
      window.getByTestId('toast-stack-host').getByText(REFUSED),
    ).toHaveCount(0);
  }

  test('an idle chat answers a message from an agent once, with the plugin of its project', async () => {
    test.setTimeout(240_000);
    const key = newKey('idle');
    const reply = 'The idle chat read the plan.';
    const text = tagged(key, 'automatic', 'Read the plan for the ferns.');
    await registerReceiver(key, reply);
    await sendAsAgent(IDLE, text);
    await expectAnsweredOnce({ task: IDLE, key, text, reply });
  });

  test('a busy chat answers a message from an agent once when its turn ends, with the plugin of its project', async () => {
    test.setTimeout(240_000);
    const key = newKey('busy');
    const reply = 'The busy chat read the plan.';
    const text = tagged(key, 'automatic', 'Read the plan for the roses.');
    await registerReceiver(key, reply);
    await openTask(BUSY);
    await sendAsPerson(BUSY, tagged(key, 'held', 'Start the long job.'));
    await expect.poll(() => heldTurns(key), TURN).toBeGreaterThan(0);
    try {
      test.fail(
        true,
        'CAN-11294: the app refuses a message from an agent to a busy chat instead of queueing it',
      );
      await sendAsAgent(BUSY, text);
      expect(await heldTurns(key)).toBeGreaterThan(0);
      expect(await saved(BUSY, 'assistant', reply)).toBe(0);
    } finally {
      await releaseHeldTurn(key);
    }
    await expectAnsweredOnce({ task: BUSY, key, text, reply });
    expect(await saved(BUSY, 'assistant', HELD_REPLY)).toBe(1);
  });

  test('a chat answers a schedule that fires into it once, with the plugin picked in the chat', async () => {
    test.setTimeout(240_000);
    const key = newKey('scheduled');
    const reply = 'The scheduled chat read the plan.';
    const text = tagged(key, 'automatic', 'Read the plan for the herbs.');
    await registerReceiver(key, reply);
    const started = await window.evaluate(
      async (request) => {
        const created = await window.api.automations.create(request);
        return created.ok
          ? window.api.automations.runNow({ id: created.activity.id })
          : created;
      },
      {
        name: 'Garden check',
        enabled: true,
        schedule: { kind: 'cron', expression: '0 0 1 1 *', timezone: 'local' },
        action: {
          type: 'worktree_session_prompt',
          workspaceId: PROJECT,
          worktreeId: SCHEDULED,
          chatId: chatOf(SCHEDULED),
          prompt: text,
        },
      },
    );
    expect(JSON.stringify(started)).not.toMatch(REFUSED);
    expect(started.ok, JSON.stringify(started)).toBe(true);
    await expectAnsweredOnce({ task: SCHEDULED, key, text, reply });
  });

  test('an idle chat with a plugin of its own answers a message from an agent once, with the plugin picked in the chat', async () => {
    test.setTimeout(240_000);
    const key = newKey('picked');
    const reply = 'The picked chat read the plan.';
    const text = tagged(key, 'automatic', 'Read the plan for the moss.');
    await registerReceiver(key, reply);
    await sendAsAgent(PICKED, text);
    await expectAnsweredOnce({ task: PICKED, key, text, reply });
  });
});
