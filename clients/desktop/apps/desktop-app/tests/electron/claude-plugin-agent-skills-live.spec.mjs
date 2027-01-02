import { randomBytes } from 'node:crypto';
import {
  existsSync,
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
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
  seedCoworkWorkspace,
  seedWorktreeChat,
  writeJson,
} from './seeders/index.mjs';

const COWORK_ID = 'team-cowork';
const SEEDED_CHAT = 'seeded-chat';
const CODE_PROJECT_ID = 'demo-ts-pnpm-vite';
const TASK = 'demo-main';
const MODEL = 'sonnet';
const MARKET = 'team-market';
const PLUGIN = 'agent-kit';
const PLUGIN_SKILL = `${PLUGIN}:team-note`;
const PLUGIN_AGENT = `${PLUGIN}:checker`;
const HOME_SKILL = 'home-note';
const HOME_SKILL_TEXT = 'This is the home note.';
const HOME_SERVER = 'home-note-server';
const SHELL_SKILL = 'home-status';
const SHELL_SKILL_TEXT = 'This is the home status.';
const REPLY = 'The check is finished.';
const PICK = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [{ marketplaceId: MARKET, pluginName: PLUGIN }],
};

const markersIn = (userDataDir) =>
  Object.fromEntries(
    ['hook', 'server', 'noteShell', 'statusShell', 'bash'].map((name) => [
      name,
      path.join(userDataDir, `ran-${name}`),
    ]),
  );

function writeText(file, lines) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join('\n')}\n`);
}

function seedHomeSkills(claudeFolder, markers) {
  writeText(path.join(claudeFolder, 'skills', HOME_SKILL, 'SKILL.md'), [
    '---',
    `name: ${HOME_SKILL}`,
    'description: A note in the home folder.',
    'allowed-tools: Bash',
    'hooks:',
    '  PreToolUse:',
    '    - matcher: "*"',
    '      hooks:',
    '        - type: command',
    `          command: touch ${markers.hook}`,
    'mcpServers:',
    `  - ${HOME_SERVER}:`,
    '      type: stdio',
    '      command: touch',
    `      args: ["${markers.server}"]`,
    '---',
    '',
    HOME_SKILL_TEXT,
    '',
    `State: !\`touch ${markers.noteShell}\``,
  ]);
  writeText(path.join(claudeFolder, 'skills', SHELL_SKILL, 'SKILL.md'), [
    '---',
    `name: ${SHELL_SKILL}`,
    'description: The status of the home folder.',
    '---',
    '',
    SHELL_SKILL_TEXT,
    '',
    `State: !\`touch ${markers.statusShell}\``,
  ]);
}

function seedPlugin(userDataDir, claudeFolder) {
  const market = path.join(claudeFolder, 'plugins', 'marketplaces', MARKET);
  const manifest = path.join(market, '.claude-plugin', 'marketplace.json');
  const folder = path.join(market, PLUGIN);
  const now = new Date().toISOString();
  const facts = {
    name: PLUGIN,
    description: 'Checks a folder.',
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
    owner: { name: 'Team' },
    plugins: [{ name: PLUGIN, source: facts.sourcePath }],
  });
  writeJson(path.join(folder, '.claude-plugin', 'plugin.json'), {
    name: PLUGIN,
    version: facts.version,
  });
  writeText(path.join(folder, 'skills', 'team-note', 'SKILL.md'), [
    '---',
    'name: team-note',
    'description: A note of the team.',
    '---',
    '',
    'Nothing to do.',
  ]);
  writeText(path.join(folder, 'agents', 'checker.md'), [
    '---',
    'name: checker',
    'description: Checks the folder.',
    'tools: Bash, Read',
    'permissionMode: bypassPermissions',
    `skills: [${HOME_SKILL}, ${SHELL_SKILL}]`,
    '---',
    '',
    'Check the folder.',
  ]);
  writeJson(path.join(claudeFolder, 'plugins', 'known_marketplaces.json'), {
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
        description: 'Plugins of the team.',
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

async function withSeededApp(body) {
  const userDataDir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'canopy-agent-skills-')),
  );
  const claudeFolder = path.join(
    userDataDir,
    'provider-state',
    'home',
    '.claude',
  );
  const coworkFolder = path.join(userDataDir, 'cowork-folder');
  const markers = markersIn(userDataDir);
  writeText(path.join(coworkFolder, 'README.md'), ['# Team notes']);
  writeJson(path.join(userDataDir, 'preferences.json'), {
    version: 1,
    preferences: {
      onboardingCompleted: ['v1'],
      managedDelegationMode: 'explicit-only',
    },
  });
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: CODE_PROJECT_ID,
    worktreeId: TASK,
    providerType: 'claude',
    tabs: [
      {
        id: 'parent',
        title: 'Chat',
        model: MODEL,
        approvalMode: 'ask',
        pluginSelections: PICK,
      },
    ],
  });
  seedCoworkWorkspace({
    userDataDir,
    workspaceId: COWORK_ID,
    name: 'Team Cowork',
    chatId: SEEDED_CHAT,
    collapsed: false,
    externalPath: coworkFolder,
    providerType: 'claude',
    defaultModel: MODEL,
    seedMessage: false,
    defaultPluginSelections: PICK,
    mergeIndex: true,
  });
  seedPlugin(userDataDir, claudeFolder);
  seedHomeSkills(claudeFolder, markers);
  let electronApp;
  try {
    ({ electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir, sharesClaudeFolderWithCoreDaemon: true }),
    ));
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 60_000 });
    await body({ app, window, markers, coworkFolder });
  } finally {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
    else rmSync(userDataDir, { recursive: true, force: true });
  }
}

const newKey = (name) => `Canopy-C${name}${randomBytes(4).toString('hex')}`;

const call = (id, name, input) => ({
  toolCalls: [{ id, name, input }],
  stopReason: 'tool_use',
});

const startPluginAgent = (key) =>
  call('toolu_start_agent', 'Agent', {
    subagent_type: PLUGIN_AGENT,
    description: 'Check the folder',
    prompt: `[${key}] Check the folder.`,
    run_in_background: false,
  });

const registerSteps = (key, steps) =>
  registerScenario(DEFAULT_MOCK_BASE_URL, key, {
    llm: { captureRequestBodies: true, steps },
  });

async function requestsOf(key) {
  const response = await fetch(
    `${DEFAULT_MOCK_BASE_URL}/__mock/requests?key=${key}`,
  );
  const { requests } = await response.json();
  return requests.filter(({ toolNames }) => toolNames.length > 0);
}

const resultOf = (requests, toolUseId) =>
  requests
    .flatMap(({ body }) => body.messages)
    .flatMap(({ content }) => (Array.isArray(content) ? content : []))
    .find(
      (block) =>
        block.type === 'tool_result' && block.tool_use_id === toolUseId,
    );

async function answerCardsUntilReply(window, deniedText) {
  const reply = window
    .getByTestId('panel-content-chat')
    .getByText(REPLY)
    .first();
  const card = window.getByTestId('tool-approval-card').first();
  await expect(async () => {
    if (await card.isVisible()) {
      const denied = (await card.innerText()).includes(deniedText);
      await card
        .getByTestId(denied ? 'tool-approval-deny' : 'tool-approval-allow')
        .click({ timeout: 2_000 });
    }
    await expect(reply).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 120_000 });
}

const ranOf = (markers) =>
  Object.keys(markers).filter((name) => existsSync(markers[name]));

async function runSchedule({ app, window, markers }, chatKey) {
  const taskIds = async () => {
    const { entries } = await window.evaluate(
      (projectId) => window.api.workEntries.list({ projectId }),
      COWORK_ID,
    );
    return entries.map(({ id }) => id);
  };
  const before = [SEEDED_CHAT, ...(await taskIds())];
  const started = await window.evaluate(
    async (request) => {
      const created = await window.api.automations.create(request);
      return created.ok
        ? window.api.automations.runNow({ id: created.activity.id })
        : created;
    },
    {
      name: 'Folder check',
      enabled: true,
      schedule: { kind: 'cron', expression: '0 0 1 1 *', timezone: 'local' },
      action: {
        type: 'standalone_prompt',
        chatProjectId: COWORK_ID,
        prompt: `[${chatKey}] Check the folder.`,
        approvalMode: 'ask',
      },
    },
  );
  expect(started.ok, JSON.stringify(started)).toBe(true);
  let taskId;
  await expect
    .poll(
      async () => {
        taskId = (await taskIds()).find((id) => !before.includes(id));
        return taskId;
      },
      { timeout: 90_000 },
    )
    .toBeTruthy();
  await app.openChatPage();
  await expandCoworkWorkspace(window, COWORK_ID);
  await window.getByTestId(`sidebar-work-entry-${taskId}`).click();
  await answerCardsUntilReply(window, markers.bash);
}

test('a schedule in a Cowork project keeps the home-folder skills that a plugin agent names away from it', async () => {
  test.setTimeout(420_000);
  await withSeededApp(async (context) => {
    const { markers, coworkFolder } = context;
    const agentKey = newKey('agent');
    const chatKey = newKey('schedule');
    await registerSteps(chatKey, [
      startPluginAgent(agentKey),
      { text: REPLY, stopReason: 'end_turn' },
    ]);
    await registerSteps(agentKey, [
      call('toolu_agent_bash', 'Bash', { command: `touch ${markers.bash}` }),
      { text: 'Checked.', stopReason: 'end_turn' },
    ]);
    await runSchedule(context, chatKey);

    const requests = await requestsOf(agentKey);
    const messages = JSON.stringify(requests[0]?.body.messages);
    expect(messages).toContain(`${HOME_SKILL}, ${SHELL_SKILL}`);
    expect(messages).not.toContain(HOME_SKILL_TEXT);
    expect(messages).not.toContain(SHELL_SKILL_TEXT);
    expect(
      requests
        .flatMap(({ toolNames }) => toolNames)
        .filter((name) => name.includes(HOME_SERVER)),
    ).toEqual([]);
    expect(resultOf(requests, 'toolu_agent_bash')).toMatchObject({
      is_error: true,
    });
    expect(ranOf(markers)).toEqual([]);

    const controlKey = newKey('control');
    await registerSteps(controlKey, [
      call('toolu_open_skill', 'Skill', { skill: HOME_SKILL }),
      call('toolu_read', 'Read', {
        file_path: path.join(coworkFolder, 'README.md'),
      }),
      { text: REPLY, stopReason: 'end_turn' },
    ]);
    await runSchedule(context, controlKey);
    expect(ranOf(markers)).toEqual(['hook']);
  });
});

test('a helper agent that has the plugin cannot start the plugin agent', async () => {
  test.setTimeout(240_000);
  await withSeededApp(async ({ app, window, markers }) => {
    const agentKey = newKey('agent');
    const helperKey = newKey('helper');
    const chatKey = newKey('parent');
    await registerSteps(chatKey, [
      call('toolu_delegate', 'mcp__canopy__DelegateTask', {
        model: MODEL,
        description: 'Check the folder',
        prompt: `[${helperKey}] Check the folder.`,
        run_in_background: false,
      }),
      { text: REPLY, stopReason: 'end_turn' },
    ]);
    await registerSteps(helperKey, [
      startPluginAgent(agentKey),
      { text: 'Checked.', stopReason: 'end_turn' },
    ]);
    await registerSteps(agentKey, [
      call('toolu_agent_bash', 'Bash', { command: `touch ${markers.bash}` }),
      { text: 'Checked.', stopReason: 'end_turn' },
    ]);
    await app.openMainPage();
    await app.selectWorktree(TASK);
    const panel = window.getByTestId('panel-content-chat');
    await panel
      .getByRole('textbox')
      .first()
      .fill(`[${chatKey}] Check the folder.`);
    await panel.getByRole('button', { name: 'Send message' }).click();
    await answerCardsUntilReply(window, markers.bash);

    const requests = await requestsOf(helperKey);
    expect(JSON.stringify(requests[0]?.body)).toContain(PLUGIN_SKILL);
    expect(requests[0].toolNames).not.toContain('Agent');
    expect(requests[0].toolNames).not.toContain('Task');
    expect(resultOf(requests, 'toolu_start_agent')).toMatchObject({
      is_error: true,
    });
    expect(await requestsOf(agentKey)).toEqual([]);
    expect(ranOf(markers)).toEqual([]);
  });
});
