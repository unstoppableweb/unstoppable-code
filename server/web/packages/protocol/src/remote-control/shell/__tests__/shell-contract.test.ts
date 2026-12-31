import {
  parseClaudeModsGetArgs,
  parseClaudeModsUpdate,
} from '../../../claude-mods';
import * as contract from '../index';
import { openCodeAccountSnapshotSchema } from '../opencode-accounts';
import { ProjectDeletionDiscardDescriptionSchema } from '../project-deletion-discard-schemas';

const { parseChatAgentSentInfo, parseInputDeliveryViews } = contract;

it('keeps the capability names released apps negotiate by', () => {
  expect(contract).toMatchObject({
    REMOTE_CONTROL_CAPABILITY_APP_ADVISOR: 'app_advisor',
    REMOTE_CONTROL_CAPABILITY_CLAUDE_MOD_ADMISSION: 'claude_mod_admission_v1',
    REMOTE_CONTROL_CAPABILITY_CLAUDE_MOD_SURFACE: 'claude_mod_surface_v1',
    REMOTE_CONTROL_CAPABILITY_COLLECTION_MUTATIONS: 'collection_mutations_v1',
    REMOTE_CONTROL_CAPABILITY_COLLECTION_UPDATES: 'collection_updates_v1',
    REMOTE_CONTROL_CAPABILITY_INVOCABLE_INVENTORY: 'invocable_inventory',
    REMOTE_CONTROL_CAPABILITY_PIPELINE_CHAT_FOLLOW_UP:
      'pipeline_chat_follow_up',
    REMOTE_CONTROL_CAPABILITY_PIPELINE_CONTENT: 'pipeline_content',
    REMOTE_CONTROL_CAPABILITY_PIPELINE_DISPATCH: 'pipeline_dispatch',
    REMOTE_CONTROL_CAPABILITY_PIPELINE_RUN_CHAT_LINKS:
      'pipeline_run_chat_links',
    REMOTE_CONTROL_CAPABILITY_PLUGIN_MUTATIONS: 'plugin_mutations',
    REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE: 'provider_usage',
    REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE_LIMITS: 'provider_usage_limits_v1',
    REMOTE_CONTROL_CAPABILITY_SIDEBAR_ITEM_GROUP_NAMES:
      'sidebar_item_group_names_v1',
    REMOTE_CONTROL_CAPABILITY_TASK_REFS: 'task_refs_v1',
    REMOTE_CONTROL_CAPABILITY_WORK_ENTRY_COMMANDS: 'work_entry_commands_v1',
    REMOTE_CONTROL_CAPABILITY_WORKSPACE_ITEMS: 'workspace_items',
    REMOTE_CONTROL_CAPABILITY_WORKTREE_CREATE_FROM: 'worktree_create_from_v1',
    REMOTE_CONTROL_CAPABILITY_WORKTREE_RETENTION: 'worktree_retention',
    REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING: 'explicit-v2',
  });
});

it('exposes only the reviewed parts of App Advisor to remote control', () => {
  const surface = [
    ...contract.REMOTE_CONTROL_COMMAND_TYPES,
    ...contract.REMOTE_CONTROL_EVENT_TYPES,
    ...contract.REMOTE_CONTROL_ENTITY_TYPES,
  ];
  expect(
    surface.filter((entry) => /app[_-]?advisor/i.test(entry)).sort(),
  ).toEqual([
    'app_advisor_chat',
    'app_advisor_item_groups',
    'portal.app_advisor.answer_question',
    'portal.app_advisor.cancel',
    'portal.app_advisor.close_tab',
    'portal.app_advisor.create_tab',
    'portal.app_advisor.dismiss_question',
    'portal.app_advisor.event',
    'portal.app_advisor.send',
    'portal.app_advisor.set_model',
    'portal.app_advisor.settings.get',
    'portal.app_advisor.settings.save',
  ]);
});

it('bounds what one reply carries', () => {
  expect(contract).toMatchObject({
    REMOTE_CONTROL_CATALOG_CONTENT_MAX_BYTES: 256 * 1024,
    REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES: 700 * 1024,
    REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNTS: 50,
    REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_WINDOWS: 20,
  });
  expect(
    contract.REMOTE_CONTROL_PIPELINE_CONTENT_PAGE_MAX_CHARS * 6,
  ).toBeLessThan(contract.REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES);
});

it('can report every reason a task was not created', () => {
  expect(contract.REMOTE_CONTROL_ADAPTER_FAILURE_CODES).toEqual(
    expect.arrayContaining([
      ...contract.REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS,
    ]),
  );
});

it('tells local from remote base branches, reads older saved ones, and refuses revisions', () => {
  const { decodeWorktreeBaseBranch: decode } = contract;
  for (const branchName of ['topic', 'origin/topic', 'refs/heads/topic'])
    for (const isRemote of [false, true]) {
      const saved = contract.encodeWorktreeBaseBranch({ branchName, isRemote });
      expect(saved).toBe(`${isRemote ? 'remote' : 'local'}:${branchName}`);
      expect(decode(saved)).toEqual({ branchName, isRemote });
    }
  for (const branchName of ['topic', 'remotes/origin/topic'])
    expect(decode(branchName)).toEqual({ branchName, isRemote: false });
  expect(decode('origin/topic')).toEqual({
    branchName: 'topic',
    isRemote: true,
  });
  for (const value of [
    '',
    'local:',
    'remote:',
    'other:topic',
    'local:HEAD',
    'remote:topic~1',
    'local:topic^',
    'local:-topic',
    'local:topic\u0000',
    'local:topic\u007f',
    'local:topic foo',
  ])
    expect(decode(value)).toBeNull();
  const supports = contract.supportsRemoteControlWorktreeBaseBranch;
  expect(supports(undefined)).toBe(false);
  expect(supports({ worktree_base_branch_catalog_v1: true })).toBe(false);
  expect(supports({ worktree_base_branch_v2: true })).toBe(true);
});

const ids = { taskId: 'task', chatId: 'chat' };
const code = {
  kind: 'project',
  projectType: 'code',
  projectId: 'project',
  ...ids,
};
const bot = { kind: 'bot', botId: 'app_advisor', ...ids };
const cloud = { kind: 'cloud_chat', projectId: 'project', ...ids };
const step = {
  kind: 'pipeline',
  executionId: 'run',
  pipelineId: 'pipeline',
  stepId: 'notify',
};
const automation = { kind: 'pipeline', automationId: 'nightly' };
const labels = { chatTitle: 'Plan tests', projectLabel: '' };
const row = {
  id: 'row',
  revision: 1,
  state: 'pending',
  text: 'Continue',
  attachmentCount: 0,
  canWithdraw: true,
};

it('shows who sent a message without passing on anything private', () => {
  for (const sender of [
    code,
    { ...code, projectType: 'cowork' },
    bot,
    cloud,
    step,
    automation,
    { ...step, ...automation },
  ]) {
    const agentSent = { ...labels, sender };
    const received = {
      ...agentSent,
      hidden: 'private',
      sender: { ...sender, owner: 'private' },
    };
    expect(parseChatAgentSentInfo(received)).toEqual(agentSent);
    expect(parseInputDeliveryViews([{ ...row, agentSent: received }])).toEqual([
      { ...row, agentSent },
    ]);
  }
});

it('names no sender when the details are incomplete or mix two kinds', () => {
  for (const sender of [
    null,
    {},
    { ...code, projectType: 'personal' },
    { ...code, projectId: '   ' },
    { ...code, taskId: '' },
    { ...code, chatId: '' },
    { ...code, botId: 'app_advisor' },
    { ...bot, projectId: 'project' },
    { ...bot, projectType: 'code' },
    { ...bot, botId: '\n' },
    { ...cloud, botId: 'app_advisor' },
    { ...cloud, projectType: 'code' },
    { ...cloud, chatId: '' },
    { kind: 'pipeline' },
    { ...automation, stepId: 'notify' },
    { ...automation, automationId: '' },
    { ...step, executionId: '  ' },
    { ...step, automationId: '\n' },
    { ...step, projectId: 'project' },
    { ...step, projectType: 'code' },
    { ...step, botId: 'app_advisor' },
    { ...step, chatId: 'chat' },
    { ...step, taskId: 'task' },
  ])
    expect(parseChatAgentSentInfo({ ...labels, sender })).toBeUndefined();
  for (const value of [
    null,
    [],
    { sender: code, chatTitle: 1, projectLabel: '' },
    { sender: code, chatTitle: '', projectLabel: null },
  ])
    expect(parseChatAgentSentInfo(value)).toBeUndefined();
  const [shown] = parseInputDeliveryViews([
    { ...row, agentSent: { ...labels, sender: { ...code, botId: 'x' } } },
  ]);
  expect(shown).toEqual(row);
  expect(shown).not.toHaveProperty('agentSent');
});

it('shows which watchers woke a chat, from the message or its saved copy', () => {
  const watcherFired = {
    kind: 'Multiple watchers fired (2)',
    combinedWatchers: [
      { kind: 'Build', text: 'Build completed' },
      { kind: 'Tests', text: 'Tests passed' },
    ],
  };
  const received = {
    ...watcherFired,
    hidden: 'private',
    combinedWatchers: watcherFired.combinedWatchers.map((watcher) => ({
      ...watcher,
      payload: 'private',
    })),
  };
  const saved = (
    fired: unknown,
  ): ReturnType<typeof contract.readChatWatcherFired> =>
    contract.readChatWatcherFired({
      parts: [
        { kind: 'text', data: { watcherFired: { kind: 'Not provenance' } } },
        {
          kind: 'prompt_source',
          data: { source: 'automated', watcherFired: fired },
        },
      ],
    });
  expect(contract.readChatWatcherFired({ watcherFired })).toEqual(watcherFired);
  expect(saved(received)).toEqual(watcherFired);
  expect(parseInputDeliveryViews([{ ...row, watcherFired: received }])).toEqual(
    [{ ...row, watcherFired }],
  );
  for (const invalid of [
    undefined,
    null,
    'Build',
    { kind: 1 },
    { kind: 'Build', combinedWatchers: [null] },
    { kind: 'Build', combinedWatchers: [{ kind: 'Build', text: 1 }] },
  ]) {
    expect(saved(invalid)).toBeUndefined();
    expect(
      parseInputDeliveryViews([{ ...row, watcherFired: invalid }]),
    ).toEqual([row]);
  }
});

it('drops malformed pending messages and steering facts', () => {
  const full = {
    ...row,
    draft: 'Continue please',
    reason: 'edited',
    editResubmits: true,
    notDelivered: true,
    generated: true,
    editToken: '00000000-0000-4000-8000-000000000001',
  };
  expect(parseInputDeliveryViews([full])).toEqual([full]);
  for (const bad of [
    { id: 1 },
    { text: null },
    { revision: 0 },
    { revision: 1.5 },
    { state: 'unknown' },
    { attachmentCount: -1 },
    { canWithdraw: 'yes' },
    { draft: 1 },
    { reason: 1 },
    { editResubmits: 'yes' },
  ])
    expect(parseInputDeliveryViews([{ ...row, ...bad }])).toEqual([]);
  const steering = {
    provider: 'claude',
    generation: 'generation',
    steer: true,
    withdraw: true,
    interrupt: false,
  };
  const parse = contract.parseSteeringCapabilities;
  expect(parse(steering)).toEqual(steering);
  for (const bad of [
    { provider: 'other' },
    { generation: 1 },
    { steer: 'yes' },
    { withdraw: 'yes' },
    { interrupt: 'yes' },
  ])
    expect(parse({ ...steering, ...bad })).toBeUndefined();
});

it('offers the pipeline inputs a browser can fill in, and says when it cannot', () => {
  const project = contract.projectRemoteControlPipelineDispatchInputs;
  const dispatchInputs = {
    target: { type: 'choice', required: true, options: ['a', 'b'] },
    count: { type: 'number', min: 1, max: 5, default: 2 },
    dry_run: { type: 'boolean', default: false },
    note: { description: 'Free text' },
    project_id: { 'hint-picker': 'project' },
    task_id: { type: 'string', 'hint-picker': 'task' },
  };
  expect(
    project({
      ...dispatchInputs,
      optional: { type: 'json' },
      preset: { type: 'json', required: true, default: { a: 1 } },
    }),
  ).toEqual({ dispatchInputs });
  expect(
    project({
      payload: { type: 'json', required: true },
      later: { 'hint-picker': 'repo' },
      flag: { type: 'boolean', 'hint-picker': 'bot' },
    }),
  ).toEqual({
    dispatchInputs: { later: {}, flag: { type: 'boolean' } },
    dispatchUnsupportedReason: 'json_input',
  });
  expect([project(undefined), project({})]).toEqual([{}, {}]);
  const inputs = {
    project_id: { 'hint-picker': 'project' },
    payload: { type: 'json', 'hint-picker': 'project' },
  };
  const shown = { ...inputs, payload: {} };
  expect(
    contract.projectRemoteControlPipelineMetadata({
      taskReadyInputs: inputs,
      planReadyInputs: inputs,
    }),
  ).toEqual({ taskReadyInputs: shown, planReadyInputs: shown });
});

it('lets a remote device allow or block Claude Mods only for an exact plugin and digest', () => {
  const contentDigest = `sha256:${'a'.repeat(64)}`;
  const pluginId = 'review@market';
  expect(parseClaudeModsGetArgs({ pluginId })).toEqual({ pluginId });
  expect(parseClaudeModsGetArgs({})).toEqual({});
  expect(parseClaudeModsGetArgs({ pluginId: '../x@y' })).toBeNull();
  for (const update of [
    { action: 'allow', pluginId, contentDigest },
    { action: 'disallow', pluginId },
    { action: 'set-mods-disabled', modsDisabled: true },
  ])
    expect(parseClaudeModsUpdate(update)).toEqual(update);
  for (const malformed of [
    { action: 'allow', pluginId },
    { action: 'allow', pluginId, contentDigest: 'sha1:x' },
    { action: 'disallow', pluginId: 'review' },
    { action: 'set-mods-disabled', modsDisabled: 'yes' },
    { action: 'forget', pluginId },
  ])
    expect(parseClaudeModsUpdate(malformed)).toBeNull();
});

it('parses an answer about project servers only with what was shown and one place (CAN-9909)', () => {
  const context = { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' };
  const asking = { projectServers: true, context };
  expect(parseClaudeModsGetArgs(asking)).toEqual(asking);
  const answer = {
    action: 'answer-project-servers',
    pluginId: 'review@market',
    contentDigest: `sha256:${'a'.repeat(64)}`,
    allowed: true,
  };
  for (const where of [{ context }, { folder: '/work' }])
    expect(parseClaudeModsUpdate({ ...answer, ...where })).toEqual({
      ...answer,
      ...where,
    });
  for (const malformed of [
    answer,
    { ...answer, context, folder: '/work' },
    { ...answer, context, allowed: 'yes' },
    { ...answer, context, contentDigest: undefined },
    { ...answer, folder: '' },
  ])
    expect(parseClaudeModsUpdate(malformed)).toBeNull();
});

it('refreshes usage only for supported providers and takes no target', () => {
  expect(
    ['claude', 'codex', 'copilot', 'cursor', 'Codex', '', undefined, 1].filter(
      contract.isRemoteControlProviderUsageProvider,
    ),
  ).toEqual(['claude', 'codex', 'copilot']);
  const payload = contract.RemoteControlProviderUsageLimitsGetPayloadSchema;
  expect(payload.safeParse({}).success).toBe(true);
  for (const bad of [undefined, null, [], { targetId: 'foreign' }])
    expect(payload.safeParse(bad).success).toBe(false);
});

it.each([
  ['https://github.com/cursor/plugins/tree/main/pstack', 'plugins'],
  [' https://github.com/org/repo.git ', 'repo'],
  ['https://user:secret@host/org/repo.git/?token=secret#fragment', 'repo'],
  ['https://host/org/repo.git///', 'repo'],
  ['ssh://git@host/org/repo.git', 'repo'],
  ['git@host:repo.git', 'repo'],
  ['git@host:org/repo.git\\', 'repo'],
  ['/Users/me/source-repo', 'source-repo'],
  ['C:\\source\\repo.git\\', 'repo'],
  ['bare-repo', 'bare-repo'],
  ['   ', 'repository'],
  ['https://', 'repository'],
  ['https://user:secret@host/', 'repository'],
  ['/.git///', 'repository'],
])('names a project cloned from %s %s', (url, name) => {
  expect(contract.repositoryNameFromCloneUrl(url)).toBe(name);
});

it('shows pull request diff counts and refuses impossible ones', () => {
  const pullRequest = {
    repository: 'acme/api',
    number: 218,
    title: 'Unify the work drawer',
    url: 'https://github.com/acme/api/pull/218',
    baseRefName: 'develop',
    state: 'open',
    queue: null,
    observedAt: '2026-11-04T12:00:00Z',
    additions: 128,
    deletions: 42,
  };
  const parse = (
    counts: object,
  ): ReturnType<typeof contract.parseRemoteControlWatcher> =>
    contract.parseRemoteControlWatcher({
      id: 'watcher',
      projectId: 'project',
      worktreeId: 'branch',
      chatId: 'chat',
      trigger: 'worktree_pipeline_completion',
      targetKind: 'worktree_pipeline',
      status: 'active',
      createdAt: '2026-10-27T12:00:00.000Z',
      display: {
        title: 'Build',
        subtitle: 'Workflow completion',
        watching: 'Tests',
        watchingSubtitle: 'Project / branch',
        status: 'Active',
        details: [],
      },
      githubPullRequestProgress: {
        pullRequests: [{ ...pullRequest, ...counts }],
      },
    });
  expect(parse({})?.githubPullRequestProgress?.pullRequests).toEqual([
    pullRequest,
  ]);
  for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(parse({ additions: count })).toBeNull();
    expect(parse({ deletions: count })).toBeNull();
  }
});

it('shows OpenCode usage without account secrets, stale numbers or partial windows', () => {
  const account = {
    label: 'Fixture',
    method: 'key',
    selected: true,
    needsSignIn: false,
  };
  const read = (usage?: object): unknown => {
    const result = openCodeAccountSnapshotSchema.safeParse({
      status: 'ready',
      updatedAt: '2026-11-07T12:00:00.000Z',
      providers: [
        {
          id: 'opencode-go',
          name: 'Go',
          accounts: [{ ...account, ...(usage && { usage }) }],
        },
      ],
    });
    return result.success && result.data.providers[0].accounts[0];
  };
  const ready = {
    status: 'ready',
    plan: 'OpenCode Go',
    checkedAt: '2026-11-07T12:00:00.000Z',
    windows: ['rolling', 'weekly', 'monthly'].map((id) => ({
      id,
      percent: 25,
      resetsAt: '2026-11-08T12:00:00.000Z',
    })),
  };
  expect(read()).toEqual(account);
  expect(read({ ...ready, token: 'x', user: { secret: 'x' } })).toEqual({
    ...account,
    usage: ready,
  });
  expect(read({ ...ready, status: 'unavailable' })).toEqual({
    ...account,
    usage: { status: 'unavailable' },
  });
  const [rolling] = ready.windows;
  expect(read({ status: 'ready' })).toBe(false);
  expect(read({ ...ready, windows: [rolling, rolling, rolling] })).toBe(false);
});

it('confirms leftover project files by exact digest, never by host path', () => {
  const description = {
    version: 1,
    workspaceId: 'project',
    status: 'discardable',
    items: [],
  };
  const pending = {
    operationId: '00000000-0000-4000-8000-000000006479',
    confirmation: 'a'.repeat(64),
  };
  const read = (value: object): unknown =>
    ProjectDeletionDiscardDescriptionSchema.safeParse({
      ...description,
      ...value,
    }).data;
  expect(read({})).toEqual(description);
  expect(
    read({
      path: '/host-only/project',
      pendingRecovery: [{ ...pending, path: '/host-only/recovery' }],
    }),
  ).toEqual({ ...description, pendingRecovery: [pending] });
  for (const pendingRecovery of [
    null,
    [{ ...pending, operationId: '/host-only/recovery' }],
    [{ ...pending, confirmation: 'not-a-reviewed-digest' }],
    [{ operationId: pending.operationId }],
    Array.from({ length: 501 }, () => pending),
  ])
    expect(read({ pendingRecovery })).toBeUndefined();
});

it('keeps why this app is not the owner out of the status other computers and the service get', () => {
  const shared = { state: 'ok', retry: 'idle', sequence: 3, ownLogin: true };
  const status = contract.BackgroundServiceStatusSchema.parse({
    ...shared,
    ownerRefusal: 'another_app',
  });
  const releasedReader = contract.SharedBackgroundServiceStatusSchema;

  expect(releasedReader.safeParse(status).success).toBe(false);
  expect(contract.projectRemoteBackgroundService(status)).toEqual(shared);
  expect(
    releasedReader.safeParse(contract.projectRemoteBackgroundService(status))
      .success,
  ).toBe(true);
});
