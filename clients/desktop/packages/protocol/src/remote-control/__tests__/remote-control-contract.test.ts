import {
  getRemoteChannelDisposition,
  getRemoteChannelDispositions,
} from '@canopy/desktop-shared/remote-control/channel-dispositions';
import {
  DeviceRelayTokenClaimsSchema,
  DeviceRelayServerMessageSchema,
  deviceKindOrDefault,
} from '../../device-relay';
import {
  BROWSER_CONTROLLER_CHANNELS,
  HOSTED_CONTROLLER_CHANNELS,
  MOBILE_CONTROLLER_CHANNELS,
  ONE_WINDOW_CAPABILITIES,
  ONE_WINDOW_CAPABILITY_CHANNELS,
  ONE_WINDOW_CONTROLLER_CHANNELS,
  oneWindowChannelAllowed,
  oneWindowChannelsFor,
  oneWindowControllerProfile,
  oneWindowHostChannels,
  oneWindowInvocationAllowed,
  oneWindowPushAllowed,
  oneWindowSendAllowed,
} from '../channels';
import { buildPairingLink, parsePairingFragment } from '../pairing-link';
import {
  isPortableAgentArtifactTarget,
  serializeAgentArtifactReceipts,
} from '../../agent-artifacts';
import {
  HostedDelegationSchema,
  hostedDelegationSigningBytes,
} from '../security';
import {
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  HelloParamsSchema,
  HelloResultSchema,
  PairRequestParamsSchema,
  REMOTE_PROTOCOL_VERSION,
  WEB_CONTROLLER_MIN_PROTOCOL_VERSION,
  withoutPluginBase,
  withoutSendSteerIntent,
} from '../session';

type Fields = Record<string, unknown>;

const key = Buffer.alloc(32).toString('base64url');
const deviceId = Buffer.alloc(16).toString('base64url');
const version = { protocolVersion: REMOTE_PROTOCOL_VERSION, appVersion: '1' };
const host = { name: 'Host', platform: 'linux', appVersion: '1' };
const features = {
  controllerProfiles: true,
  pairingProof: true,
  hostedDelegation: false,
};

const qualified = (id: string): string =>
  `computer-Mb8kQz3Vh2xN0pRt5LwY7a:${id}`;
const task = { projectId: 'shop', worktreeId: 'release' };
const chat = { ...task, chatId: 'chat-1' };
const realPipelineTask = {
  projectId: 'pipeline-editor',
  worktreeId: 'release',
};
const notATask = [
  ...[
    'app-advisor',
    'bot--01hzy3k5v6w7x8y9z0abcdefgh',
    'standalone-chat',
    'shared-container-viewer',
    'plan-explore-chat',
    'code-review-chat',
    qualified('shop'),
  ].map((projectId) => ({ projectId, worktreeId: 'release' })),
  ...[
    'pipeline-editor',
    'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
    'wf-legacy-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
    'wf-legacy-quarantine-v1',
  ].map((worktreeId) => ({ projectId: 'pipeline-editor', worktreeId })),
];

const without = (request: Fields, field: string): Fields =>
  Object.fromEntries(
    Object.entries(request).filter(([name]) => name !== field),
  );
const allBut = (capability: string): Set<string> =>
  new Set(ONE_WINDOW_CAPABILITIES.filter((name) => name !== capability));

function expectAnswer(
  expected: boolean,
  channel: string,
  args: readonly unknown[],
  capabilities?: ReadonlySet<string>,
): void {
  expect([
    channel,
    args,
    oneWindowInvocationAllowed(channel, args, capabilities),
  ]).toEqual([channel, args, expected]);
}

it('reads hello and relay messages from older versions without granting new features', () => {
  expect(HelloParamsSchema.parse({ version })).toEqual({ version });
  expect(HelloResultSchema.parse(host).features).toBeUndefined();
  const ready = DeviceRelayServerMessageSchema.parse({
    type: 'ready',
    deviceId,
    peers: [],
  });
  expect(ready.type === 'ready' && ready.features).toBeUndefined();
  expect(deviceKindOrDefault({})).toBe('desktop');
  const claims = { v: 1, userId: 'u', deviceId, expiresAt: 1, kind: 'admin' };
  expect(DeviceRelayTokenClaimsSchema.safeParse(claims).success).toBe(false);
  for (const announced of [
    features,
    { ...features, chatSendSteerIntent: true },
    { ...features, oneWindow: { capabilities: [...ONE_WINDOW_CAPABILITIES] } },
  ])
    expect(
      HelloResultSchema.parse({ ...host, features: announced }).features,
    ).toEqual(announced);
});

it('holds web and one-window controllers to their own host floor, not the current protocol', () => {
  expect(WEB_CONTROLLER_MIN_PROTOCOL_VERSION).toBeGreaterThanOrEqual(19);
  expect(DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION).toBeGreaterThanOrEqual(26);
  const web = { minVersion: WEB_CONTROLLER_MIN_PROTOCOL_VERSION };
  for (const controller of [
    { kind: 'browser', ...web },
    { kind: 'hosted', ...web },
    oneWindowControllerProfile(),
  ]) {
    expect(controller.minVersion).toBeLessThanOrEqual(REMOTE_PROTOCOL_VERSION);
    expect(HelloParamsSchema.parse({ version, controller }).controller).toEqual(
      controller,
    );
    expect(
      HelloParamsSchema.safeParse({
        version,
        controller: { ...controller, minVersion: 0 },
      }).success,
    ).toBe(false);
  }
});

it("leaves a send's steer request out for a host that did not announce it, and nothing else", () => {
  const command = { type: 'chat.send_message', chatId: 'chat-1', text: 'Hi' };
  const steer = { sendWhileRunning: 'steer', steerTurnId: 'turn-1' };
  const envelope = { schemaVersion: 1, commandId: 'command-1', ...task };
  const steered = [{ ...envelope, command: { ...command, ...steer } }];
  const before = structuredClone(steered);
  expect(withoutSendSteerIntent('chat:command', steered)).toEqual([
    { ...envelope, command },
  ]);
  expect(steered).toEqual(before);
  expect(
    withoutSendSteerIntent('chat:send-message', [
      { ...command, sendWhileRunning: 'queue' },
    ]),
  ).toEqual([command]);
  for (const [channel, request] of [
    ['chat:command', { ...envelope, command }],
    [
      'chat:command',
      { ...envelope, command: { type: 'chat.steer_queued_message', ...steer } },
    ],
    ['chat:get-state', steer],
  ] as const)
    expect(withoutSendSteerIntent(channel, [request])).toEqual([request]);
});

it('leaves only the plugin list a save started from out for an older host', () => {
  const pluginSelections = { collectionIds: [], skillRefs: [], pluginRefs: [] };
  const command = {
    type: 'chat.patch_tab_settings',
    tabId: 'chat-1',
    patch: { pluginSelections },
  };
  const basedOnChatPlugins = { pluginSelections };
  const envelope = { schemaVersion: 1, commandId: 'command-1', ...task };
  const save = [{ ...envelope, command: { ...command, basedOnChatPlugins } }];
  const before = structuredClone(save);
  expect(withoutPluginBase('chat:command', save)).toEqual([
    { ...envelope, command },
  ]);
  expect(save).toEqual(before);
  const direct = [{ chatId: 'chat-1', basedOnChatPlugins }];
  expect(withoutPluginBase('chat:update-plugins', direct)).toEqual(direct);
  const announced = { ...features, chatPluginBase: true };
  expect(
    HelloResultSchema.parse({ ...host, features: announced }).features,
  ).toEqual(announced);
});

it('opens to a one-window session only what the host announced', () => {
  const channelsOf = (
    capabilities: string[] | undefined,
    protocolVersion = REMOTE_PROTOCOL_VERSION,
  ): ReadonlySet<string> | null =>
    oneWindowHostChannels(
      HelloResultSchema.parse({
        ...host,
        version: { ...version, protocolVersion },
        features: {
          ...features,
          ...(capabilities && { oneWindow: { capabilities } }),
        },
      }),
      version,
    );
  expect(channelsOf(['approvals', 'someday', 'toString'])).toEqual(
    new Set(ONE_WINDOW_CAPABILITY_CHANNELS.approvals),
  );
  expect(channelsOf([...ONE_WINDOW_CAPABILITIES])).toEqual(
    new Set(ONE_WINDOW_CONTROLLER_CHANNELS),
  );
  expect(channelsOf(undefined)).toEqual(
    oneWindowChannelsFor(['approvals', 'chats', 'composer', 'sidebar']),
  );
  expect(channelsOf(undefined, REMOTE_PROTOCOL_VERSION - 1)).toBeNull();
  expect(
    channelsOf(['chats'], DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION - 1),
  ).toBeNull();
});

const each = (field: string, values: readonly unknown[]): Fields[] =>
  values.map((value) => ({ [field]: value }));

const scope = { workspaceLocalId: 'shop' };
const group = { scope, groupId: 'grp-release' };
const badScopes = each('scope', [
  { appAdvisor: true },
  { ...scope, appAdvisor: true },
  { workspaceLocalId: qualified('shop') },
  'shop',
]);
const terminal = {
  ...task,
  terminalId: '4c755ae3-767a-4750-b392-e4461340780d',
};
const size = { cols: 80, rows: 24 };
const badSizes = [0, 1001, 1.5, '80', undefined].flatMap((value) => [
  { cols: value },
  { rows: value },
]);
const outside = [
  '/etc/passwd',
  '\\\\server\\share',
  'C:\\Windows',
  '../secrets',
];
const badPaths = [
  ...outside,
  ...[
    'src/../../x',
    'src\\..\\x',
    'a\0b',
    '',
    'x'.repeat(4097),
    ['src/app.ts'],
  ],
];
const badCounts = [-1, 1.5, '0', Number.MAX_SAFE_INTEGER + 1];
const decision = { behavior: 'allow', scope: 'once' };
const deny = { behavior: 'deny', scope: 'once' };
const approval = { ...chat, requestId: 'request-1' };
const approvedAt = '2026-12-02T10:00:00.000Z';
const longTime = `2026-12-02T10:00:00.${'1'.repeat(45)}Z`;
const planWrite = {
  ...chat,
  planId: 'plan-1',
  initiationSource: 'user',
  reviewStatus: 'approved',
  approvedAt,
  dismissedAt: null,
  expectedRevision: 2,
  expectedSource: 'claude',
  expectedReviewStatus: 'pending',
};
const run = { ...chat, runId: 'wf_9219-run' };
const badRunIds = each('runId', ['task-1', 'wf_../x', 7]);
const delegation = { ...chat, delegationId: 'del-1', runGeneration: 2 };
const target = {
  kind: 'delegation',
  chatId: 'chat-1',
  delegationId: 'del-1',
  runGeneration: 2,
};
const pages = { ...chat, target };
const badTargets = [
  { target: { ...target, chatId: 'chat-2' } },
  { target: { ...target, delegationId: qualified('del-1') } },
  { target: { kind: 'primary', chatId: 'chat-1' } },
  { chatId: qualified('c'), target: { ...target, chatId: qualified('c') } },
  { archivedContainerId: 'release' },
];
const output = {
  version: 1,
  artifactId: `sha256-v1-${'a'.repeat(64)}`,
  byteLength: 4096,
  sha256: 'a'.repeat(64),
  encoding: 'utf-8',
  mediaType: 'text/plain',
};
const visual = {
  ...without(output, 'encoding'),
  visualId: 'vis_0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
  mediaType: 'text/html',
  title: 'Latency by region',
  maxHeight: 480,
  heights: [[720, 360]],
};
const block = { ...chat, messageId: 'message-1' };
const result = { ...block, toolUseId: 'tool-1', offset: 0 };

type Call = [
  channel: string,
  capability: string,
  request: Fields,
  refused?: Fields[],
  allowed?: Fields[],
];

const CALLS: Call[] = [
  [
    'sidebar-item-groups:create',
    'organizeGroups',
    { scope, itemId: 'task' },
    [...badScopes, { name: '' }, { color: 'red' }, { labelHidden: 'no' }],
    [{ name: 'Release', color: 'categorical-2', labelHidden: false }],
  ],
  [
    'sidebar-item-groups:update',
    'organizeGroups',
    { ...group, collapsed: true },
    [
      ...badScopes,
      ...each('name', ['   ', 'a\nb', 'x'.repeat(81), '🚀'.repeat(81)]),
      ...[{ collapsed: undefined }, { groupId: 'release' }, { color: 'red' }],
    ],
    [
      { name: 'Shipped', color: 'categorical-3', keepWhenEmpty: true },
      ...each('name', ['', 'x'.repeat(80), '🚀'.repeat(80)]),
    ],
  ],
  [
    'sidebar-item-groups:ungroup',
    'organize',
    group,
    [...badScopes, { groupId: 'release' }],
  ],
  [
    'sidebar-item-groups:move-item',
    'organize',
    { ...group, itemId: 'task' },
    [...badScopes, ...each('groupId', [undefined, 'release'])],
    [{ groupId: null }],
  ],
  [
    'worktree:set-pinned',
    'organize',
    { ...task, pinned: true },
    [{ pinned: 1 }],
  ],
  [
    'worktree:set-hidden',
    'organize',
    { ...task, hidden: false },
    [{ hidden: 1 }],
  ],
  ['worktree-summary:load', 'activityReads', task],
  ['tracked-plans:list', 'activityReads', task],
  ['activity:list-live-bg-tasks', 'activityReads', task],
  ['worktree-summary:refresh', 'summaryRefresh', task],
  ['github:request-refresh', 'pullRequestReads', task, [{ skipIfFresh: true }]],
  ['github:request-known-pr-fast-refresh', 'pullRequestReads', task],
  [
    'github:request-fast-refresh',
    'pullRequestReads',
    task,
    [{ skipIfFresh: 'yes' }],
    each('skipIfFresh', [true, false]),
  ],
  ['activity:changed-files', 'changes', task],
  [
    'activity:file-diff',
    'changes',
    { ...task, filePath: 'src/app.ts', source: 'combined' },
    [
      ...each('filePath', badPaths),
      ...each('source', ['staged', undefined]),
      ...each('repoId', [qualified('api'), 7]),
    ],
    [
      { source: 'uncommitted', repoId: 'api' },
      { filePath: 'a b/..c/d..ts', source: 'committed' },
    ],
  ],
  [
    'terminal:task-spawn',
    'terminal',
    { ...task, ...size },
    [
      ...badSizes,
      ...each('relativeCwd', badPaths),
      { cwd: '/' },
      { initialCommand: 'id' },
      { managedCommand: { executable: '/bin/sh', args: [] } },
      { terminalProfileId: '/bin/zsh' },
      { selectedRepoId: qualified('api') },
    ],
    [
      { cols: 1000, rows: 1, selectedRepoId: 'api' },
      { relativeCwd: 'packages/web', terminalProfileId: 'zsh' },
    ],
  ],
  [
    'terminal:task-write',
    'terminal',
    { ...terminal, data: 'ls\r' },
    [
      ...each('data', [undefined, 7, 'x'.repeat(64 * 1024 + 1)]),
      { idempotencyKey: '' },
    ],
    [{ data: '', idempotencyKey: 'k-1' }],
  ],
  ['terminal:task-resize', 'terminal', { ...terminal, ...size }, badSizes],
  ['terminal:task-kill', 'terminal', terminal, [{ terminalId: '../x' }]],
  ['terminal:task-list', 'terminal', task],
  [
    'terminal:task-read-output',
    'terminal',
    { ...terminal, fromSeq: 0 },
    each('fromSeq', [undefined, ...badCounts]),
    [{ fromSeq: 2 ** 40 }],
  ],
  ['activity:read-chat-workflow-run', 'workflowRuns', run, badRunIds],
  [
    'activity:read-chat-workflow-agent-transcript',
    'workflowAgentTranscripts',
    { ...run, agentId: 'agent-7_b' },
    [
      ...badRunIds,
      ...each('agentId', ['../agent-1', '', 'a'.repeat(129), 7, undefined]),
    ],
  ],
  [
    'activity:read-task-output',
    'backgroundOutput',
    { ...chat, taskId: 'toolu_01AbC.task-2' },
    [
      ...each('taskId', ['../task-2', '.hidden', 'x'.repeat(129), undefined]),
      ...each('fromOffset', badCounts),
      ...each('generation', ['0123456789ABCDEF', '0123456789abcde', 42]),
    ],
    [{ fromOffset: 4096, generation: '0123456789abcdef' }],
  ],
  [
    'managed-delegation:transcript',
    'delegationReads',
    delegation,
    [{ runGeneration: undefined }, { limit: 10 }],
  ],
  [
    'managed-delegation:transcript-page',
    'delegationReads',
    delegation,
    [
      { runGeneration: 0 },
      ...each('limit', [0, 101]),
      ...each('beforeSequence', badCounts),
      ...each('sinceRevision', badCounts),
    ],
    [
      { beforeSequence: 40, limit: 100, sinceRevision: 3 },
      { runGeneration: undefined },
    ],
  ],
  [
    'chat:read-delegation-page',
    'delegationPages',
    pages,
    badTargets,
    [{ cursor: 'c-1' }],
  ],
  [
    'chat:read-delegation-content',
    'delegationPages',
    {
      ...block,
      target,
      blockOrdinal: 0,
      field: 'output',
      fieldSource: 'logical',
      offset: 0,
      limit: 4096,
    },
    [...badTargets, { limit: 65_537 }, { fieldSource: 'stored' }],
  ],
  [
    'chat:read-delegation-blocks',
    'delegationPages',
    { ...block, target, limit: 16 },
    [...badTargets, { limit: 0 }, { cursor: 'c-1', firstBlockOrdinal: 4 }],
    [{ firstBlockOrdinal: 4 }],
  ],
  [
    'chat:read-tool-output',
    'toolOutput',
    { ...result, requestId: 'r-1', reference: output, limit: 65_536 },
    [
      ...each('reference', [
        'sha256-v1-a',
        { ...output, path: '/Users/demo/out' },
        { version: 1, artifactId: 'sha256-v1-a' },
      ]),
      { requestId: undefined },
      ...each('offset', badCounts),
      ...each('limit', [3, 65_537, '65536']),
    ],
  ],
  [
    'chat:cancel-tool-output',
    'toolOutput',
    { requestId: 'r-1' },
    [{ requestId: 7 }],
  ],
  [
    'chat:read-visual',
    'chatVisuals',
    { ...result, reference: visual, limit: 1_048_576 },
    [
      ...each('reference', [
        { ...visual, path: '/Users/demo/v' },
        { ...visual, mediaType: 'image/svg' },
        { ...visual, visualId: '../v' },
        { ...visual, artifactId: `sha256-v1-${'c'.repeat(64)}` },
      ]),
      ...each('offset', [4097, ...badCounts]),
      ...each('limit', [0, 1_048_577]),
    ],
  ],
  [
    'chat:read-image-block',
    'images',
    { ...block, blockOrdinal: 0 },
    each('blockOrdinal', badCounts),
  ],
  [
    'chat:cancel',
    'send',
    { ...chat, expectedUserMessageId: 'message-1' },
    [{ expectedUserMessageId: undefined }],
  ],
  [
    'chat:model-change',
    'settings',
    { ...chat, model: 'm' },
    [
      ...each('model', [undefined, { id: 'm' }]),
      ...each('providerSwitchConfirmed', [false, 'true']),
      { executionHarness: 7 },
      { chatId: 'c'.repeat(10_000) },
      { lockedHarness: 'claude' },
      { toString: 'x' },
    ],
    [{ executionHarness: 'codex', providerSwitchConfirmed: true }],
  ],
  [
    'approval:dismiss',
    'answerApprovals',
    approval,
    [{ requestId: undefined }, { decision }],
  ],
  [
    'approval:respond',
    'answerApprovals',
    { ...approval, policyRevision: 3, decision },
    [
      { requestId: undefined },
      ...each('policyRevision', [undefined, -1]),
      ...each('decision', [
        undefined,
        { ...decision, scope: 'project' },
        { ...decision, behavior: 'maybe' },
        { ...decision, message: 'Yes' },
        { ...decision, stopTurn: true },
        { ...decision, target: { kind: 'tool', toolName: 'Bash' } },
        { ...deny, scope: 'global' },
        { ...deny, message: 7 },
        { ...deny, stopTurn: 'yes' },
      ]),
    ],
    [
      { decision: { ...decision, scope: 'session' } },
      { decision: { ...deny, message: 'No', stopTurn: true } },
      { decision: deny, policyRevision: undefined },
    ],
  ],
  [
    'tracked-plans:update',
    'planReview',
    planWrite,
    [
      ...each('expectedRevision', [undefined, 0]),
      ...each('expectedSource', ['opencode', 'cursor']),
      ...each('approvedAt', ['yesterday', longTime]),
      { expectedReviewStatus: 'approved' },
      { reviewStatus: 'dismissed' },
      { dismissedAt: approvedAt },
      { initiationSource: 'agent' },
      { content: '# Rewritten' },
    ],
    each('expectedSource', ['codex', 'ollama', 'antigravity']),
  ],
];

const ID_FIELDS =
  'projectId worktreeId chatId messageId toolUseId delegationId terminalId itemId';
const OPAQUE_IDS = ['send', 'settings', 'answerApprovals', 'planReview'];

it.each(CALLS)(
  'serves %s to a paired computer only under %s, held to its own fields',
  (channel, capability, request, refused = [], allowed = []) => {
    expect(oneWindowChannelsFor([capability])).toContain(channel);
    for (const extra of [{}, ...allowed]) {
      const args = [{ ...request, ...extra }];
      expectAnswer(true, channel, args);
      expectAnswer(true, channel, args, new Set([capability]));
      expectAnswer(false, channel, args, allBut(capability));
      expect(oneWindowSendAllowed(channel, args)).toBe(false);
    }
    expectAnswer(false, channel, []);
    expectAnswer(false, channel, [request, request]);
    expectAnswer(false, channel, [{ ...request, path: '/Users/demo/out' }]);
    for (const change of refused) {
      const changed = Object.entries({ ...request, ...change });
      const kept = changed.filter(([, value]) => value !== undefined);
      expectAnswer(false, channel, [Object.fromEntries(kept)]);
    }
    const ownIds = !OPAQUE_IDS.includes(capability);
    for (const field of ID_FIELDS.split(' ')) {
      if (!(field in request)) continue;
      expectAnswer(false, channel, [without(request, field)]);
      for (const id of [7, ...(ownIds ? [qualified('x')] : [])])
        expectAnswer(false, channel, [{ ...request, [field]: id }]);
    }
    if (!ownIds || capability === 'organize' || !('projectId' in request))
      return;
    expectAnswer(true, channel, [{ ...request, ...realPipelineTask }]);
    for (const other of notATask)
      expectAnswer(false, channel, [{ ...request, ...other }]);
  },
);

const selections = { collectionIds: [], skillRefs: [], pluginRefs: [] };
const create = { type: 'chat.create_tab', tabId: 't' };
const patchTab = { type: 'chat.patch_tab_settings', tabId: 't' };
const send = {
  type: 'chat.send_message',
  chatId: 'chat-1',
  userMessageId: 'u-1',
  text: 'Approved',
};
const answer = {
  type: 'chat.answer_question',
  chatId: 'chat-1',
  questionId: 'q',
  answers: [{ question: 'Which?', selectedOptions: ['A'] }],
};
const implementation = {
  planId: 'plan-1',
  revisionNumber: 2,
  userMessageId: 'u-1',
  startedAt: approvedAt,
};
const resolution = {
  pendingPlanExit: null,
  pendingPlanExitRequestId: null,
  planMode: false,
  proposalMode: 'optional',
  trackedPlanReviewStatus: 'approved',
  hasOutstandingProposal: false,
};

it.each<[string, string[], Fields, Fields[], Fields[]?]>([
  [
    'create a chat',
    ['createChat'],
    { ...create, model: 'm', planMode: true },
    [{ planMode: 'yes' }, { tabId: 7 }, { model: 7 }],
  ],
  [
    'create a chat with chosen plugins',
    ['createChat', 'settings'],
    { ...create, pluginSelections: selections },
    [{ pluginSelections: { collectionIds: [] } }],
  ],
  [
    'send a message',
    ['send'],
    send,
    [...each('text', [{ nested: true }, '']), { userMessageId: 7 }],
  ],
  [
    'steer the running turn',
    ['steerIntent', 'send'],
    { ...send, sendWhileRunning: 'steer', steerTurnId: 'turn-1' },
    [{ sendWhileRunning: 'queue' }, { steerTurnId: undefined }],
  ],
  [
    'answer a question',
    ['answerQuestions'],
    answer,
    [{ answers: 'A' }, { type: 'chat.dismiss_question' }],
  ],
  [
    'change chat settings',
    ['settings'],
    { ...patchTab, patch: { modelSelectionMode: null } },
    [
      { tabId: 7 },
      { expectedPendingPlanExitRequestId: 'req-1' },
      ...each('patch', [
        ...[{}, null, [], 'auto'],
        { modelSelectionMode: 'auto' },
        { modelSelectionMode: 'manual' },
        { modelConfig: { thinkingLevel: 'high' }, planMode: true },
        { pluginSelections: { ...selections, mcpHttpAuthPreferences: [] } },
        { pluginSelections: { collectionIds: [] } },
        { customTitle: 'Renamed' },
      ]),
    ],
    each('patch', [{ pluginSelections: selections }]),
  ],
  [
    'change thinking level or speed',
    ['modes'],
    { ...patchTab, patch: { modelConfig: { thinkingLevel: 'high' } } },
    each('patch', [
      { modelConfig: { thinkingLevel: 'high', fastMode: true } },
      { modelConfig: { thinkingLevel: 'most' } },
      { modelConfig: { speed: 'warp' } },
    ]),
    [{ patch: { modelConfig: { speed: 'fast' } } }],
  ],
  [
    'resolve a plan approval',
    ['planResolution'],
    {
      ...patchTab,
      patch: resolution,
      expectedPendingPlanExitRequestId: 'req-1',
    },
    [
      ...each('expectedPendingPlanExitRequestId', [undefined, 7]),
      ...each('patch', [
        { ...resolution, trackedPlanReviewStatus: 'dismissed' },
        { ...resolution, planMode: true },
        { ...resolution, title: 'x' },
      ]),
    ],
  ],
  [
    'start an approved plan',
    ['planReview'],
    { ...send, trackedPlanImplementation: implementation },
    [
      { text: 'Approved, and also delete the repo' },
      ...each('trackedPlanImplementation', [
        { ...implementation, userMessageId: 'u-2' },
        { ...implementation, revisionNumber: 0 },
        { ...implementation, startedAt: 'yesterday' },
        { ...implementation, startedAt: longTime },
        { ...implementation, outcome: 'completed' },
      ]),
    ],
    [{ text: 'Approved. Implement the plan.' }],
  ],
])(
  'lets a paired computer %s only under %j, with the exact fields',
  (_does, needs, command, refused, allowed = []) => {
    const envelope = { schemaVersion: 1, commandId: 'c', ...task, command };
    const args = (change: Fields): unknown[] => [
      { ...envelope, command: { ...command, ...change } },
    ];
    for (const change of [{}, ...allowed]) {
      expectAnswer(true, 'chat:command', args(change));
      expectAnswer(true, 'chat:command', args(change), new Set(needs));
      for (const missing of needs)
        expectAnswer(false, 'chat:command', args(change), allBut(missing));
      expect(oneWindowSendAllowed('chat:command', args(change))).toBe(false);
    }
    for (const change of [...refused, { deferredToolsAllowed: true }])
      expectAnswer(false, 'chat:command', args(change));
    for (const change of [
      { schemaVersion: 2 },
      ...['commandId', 'projectId', 'worktreeId', 'extra'].flatMap((field) =>
        each(field, [7]),
      ),
    ])
      expectAnswer(false, 'chat:command', [{ ...envelope, ...change }]);
  },
);

it("reads a paired computer's plugin catalog for one project id, under its own capability", () => {
  const channel = 'plugin-catalog:list';
  const project = { projectId: 'shop' };
  expect([...oneWindowChannelsFor(['pluginCatalog'])]).toEqual([channel]);
  expect(oneWindowChannelsFor([...allBut('pluginCatalog')]).has(channel)).toBe(
    false,
  );
  expectAnswer(true, channel, [project]);
  for (const args of [
    [],
    [{}],
    [{ ...project, providerType: 'claude' }],
    [{ projectId: 42 }],
    [project, project],
  ])
    expectAnswer(false, channel, args);
});

it("sends a paired computer only its own tasks' updates", () => {
  for (const channel of [
    'worktree-summary:updated',
    'worktree-summary:generating',
    'tracked-plans:updated',
    'activity:live-bg-tasks-changed',
    'github:pr-status-event',
  ]) {
    expectAnswer(false, channel, [task]);
    expect(oneWindowSendAllowed(channel, [task])).toBe(false);
    for (const own of [task, realPipelineTask])
      expect(oneWindowPushAllowed(channel, [{ ...own, status: null }])).toBe(
        true,
      );
    for (const event of [...notATask, 'shop', { worktreeId: 'release' }])
      expect([event, oneWindowPushAllowed(channel, [event])]).toEqual([
        event,
        false,
      ]);
    expect(oneWindowPushAllowed(channel, [])).toBe(false);
  }
  expect(oneWindowPushAllowed('chat:state-changed', [{}])).toBe(true);
});

const channelNames = (names: Record<string, string>): string[] =>
  Object.entries(names).flatMap(([namespace, list]) =>
    list.split(' ').map((name) => `${namespace}:${name}`),
  );

it('opens to controllers only tunnelled channels, and holds every one-window call to a field allowlist', () => {
  const others = [
    ...MOBILE_CONTROLLER_CHANNELS,
    ...BROWSER_CONTROLLER_CHANNELS,
    ...HOSTED_CONTROLLER_CHANNELS,
  ];
  for (const channel of [...others, ...ONE_WINDOW_CONTROLLER_CHANNELS])
    expect([channel, getRemoteChannelDisposition(channel)]).toEqual([
      channel,
      'tunnel',
    ]);
  for (const channel of ONE_WINDOW_CAPABILITY_CHANNELS.terminal)
    expect(others).not.toContain(channel);
  const reads = oneWindowChannelsFor([
    'approvals',
    'chats',
    'composer',
    'sidebar',
  ]);
  for (const channel of ONE_WINDOW_CONTROLLER_CHANNELS)
    if (!reads.has(channel))
      expectAnswer(false, channel, [{ ...task, unreviewed: true }]);
  expect(oneWindowSendAllowed('chat:set-interest', [])).toBe(true);
  for (const channel of channelNames({
    activity:
      'revert-file turn-file-diff stop-bg-process start-output-polling stop-output-polling read-full-output bg-process-output read-workflow-run read-workflow-agent-transcript',
    chat: 'send-message queue-edit',
    github:
      'commit-and-push push-only pull create-pr merge-pr update-pr-base-branch merge-local-branches get-merge-queue set-foreground-worktree rate-limit-event split-pr-plan start-ci-check-fix',
    'managed-delegation': 'stop stop-all message changes',
    script: 'run stop output started complete read-run-log load-worktree-runs',
    'sidebar-item-groups': 'move-group',
    terminal:
      'spawn write resize kill list attach restore load-worktree-state save-worktree-state list-profiles output output-progress spawned exit running-changed',
    'tracked-plans': 'get delete',
    'worktree-summary': 'load-batch',
  })) {
    expect([channel, oneWindowChannelAllowed(channel)]).toEqual([
      channel,
      false,
    ]);
    expectAnswer(false, channel, [task]);
  }
});

it('blocks the channels protocol 34 retired', () => {
  expect(REMOTE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(34);
  for (const channel of channelNames({
    bundles: 'load-index load-bundle save-bundle delete-bundle',
    chat: 'destroy-session deferred-tools-reload-begin deferred-tools-reload-finish',
    'canopy-json': 'read',
    'code-review': 'register',
    'copilot-connection': 'usage',
    'foreign-activity': 'stop',
    'local-memory': 'restore-snapshot',
    'org-projects': 'convert-workspace move-back-to-personal',
    preferences: 'import-claude-memory',
    'standalone-chat':
      'read-summary load-workspace export-project import-project',
    'telemetry-sharing': 'dismiss-opt-in-hint',
    workspace: 'resolve-reference-repo-warning',
  })) {
    expect([channel, getRemoteChannelDisposition(channel)]).toEqual([
      channel,
      'blocked',
    ]);
    expect(getRemoteChannelDispositions().has(channel)).toBe(false);
  }
});

it('accepts only canonical keys, proofs and delegation signatures', () => {
  const signed = {
    rootPublicKey: key,
    sessionPublicKey: key,
    expiresAt: 1,
    signature: Buffer.alloc(64).toString('base64url'),
  };
  const nonCanonical = key.slice(0, -1) + 'B';
  expect(HostedDelegationSchema.parse(signed)).toEqual(signed);
  for (const change of [
    ...['=', `${key}=`, key.slice(1), nonCanonical].flatMap((invalid) => [
      { rootPublicKey: invalid },
      { sessionPublicKey: invalid },
      { signature: invalid },
    ]),
    ...[0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1].map((expiresAt) => ({
      expiresAt,
    })),
  ])
    expect([
      change,
      HostedDelegationSchema.safeParse({ ...signed, ...change }).success,
    ]).toEqual([change, false]);
  for (const proof of [key, nonCanonical])
    expect(
      PairRequestParamsSchema.safeParse({
        name: 'Phone',
        platform: 'linux',
        proof,
      }).success,
    ).toBe(proof === key);
});

it('signs the same delegation bytes in every version', () => {
  expect(
    Buffer.from(hostedDelegationSigningBytes(key, 1700000000000)).toString(
      'hex',
    ),
  ).toBe(
    '63616e6f70792d686f737465642d64656c65676174696f6e2d7631' +
      '00000020' +
      '00'.repeat(32) +
      '0000018bcfe56800',
  );
});

it('keeps pairing secrets in a canonical fragment and rejects ambiguous links', () => {
  const fragment = `#device=${deviceId}&secret=${key}`;
  for (const origin of ['https://example.com', 'http://localhost:3000'])
    expect(buildPairingLink(origin, deviceId, key)).toBe(
      `${origin}/portal/pair${fragment}`,
    );
  expect(parsePairingFragment(fragment)).toEqual({ deviceId, secret: key });
  for (const hash of [
    '',
    '#code=123456',
    `#device=${deviceId}`,
    `#secret=${key}`,
    `${fragment}&secret=${key}`,
    `${fragment}=`,
    `${fragment}&code=1`,
    `${fragment.slice(0, -1)}B`,
  ])
    expect(parsePairingFragment(hash)).toBeNull();
  for (const origin of [
    'https://user@example.com',
    'https://:pw@example.com',
    'https://example.com/app',
    'https://example.com?a=1',
    'http://example.com',
    'ftp://example.com',
  ])
    expect(() => buildPairingLink(origin, deviceId, key)).toThrow();
});

it('opens from another computer only a receipt that names the same item on every computer', () => {
  const pipeline = { kind: 'pipeline_editor', pipelineId: 'release-notes' };
  const entry = {
    type: 'marketplace-plugin',
    marketplaceId: 'team',
    pluginName: 'lint',
  };
  const portable: unknown[] = [
    { kind: 'shared_skill', skillId: 'skill-1' },
    { kind: 'shared_agent', agentId: 'agent-1' },
    { ...pipeline, source: 'shared', sharedRemoteId: 'remote-1' },
    { kind: 'capability_entry', entry },
    { kind: 'external_url', url: 'https://example.com/guide' },
  ];
  const local: unknown[] = [
    { kind: 'installed_skill', sourceId: 'local', skillName: 'deploy' },
    { ...pipeline, source: 'user' },
    { ...pipeline, source: 'user', sharedRemoteId: 'remote-1' },
    { ...pipeline, source: 'shared' },
    { kind: 'worktree_chat', ...task },
    { kind: 'pipeline_execution', executionId: 'run-1', ...task },
    { kind: 'automation_editor', activityId: 'nightly' },
    { kind: 'agent_editor', agentId: 'agent-1' },
    ...[
      'http://example.com/guide',
      'javascript:alert(1)',
      'https://user:pw@example.com/',
      'https://localhost/admin',
      'https://dev.localhost./',
      'https://127.0.0.1:8443/',
      'https://127.1/',
      'https://[::1]/',
      'https://0.0.0.0/',
      'https://[::]/',
      'https://[::ffff:127.0.0.1]/',
    ].map((url) => ({ kind: 'external_url', url })),
    ...['unknown-entry', 'toString', 'constructor'].map((type) => ({
      kind: 'capability_entry',
      entry: { type },
    })),
    { kind: 'shell_command', command: 'rm -rf /' },
    { kind: 'shared_skill' },
    'shared_skill',
    null,
  ];
  expect(
    portable.filter((item) => !isPortableAgentArtifactTarget(item)),
  ).toEqual([]);
  expect(local.filter(isPortableAgentArtifactTarget)).toEqual([]);
});

it("drops a paired computer's malformed receipt without throwing, and keeps the good one", () => {
  const createdAt = '2026-12-07T10:00:00.000Z';
  const automation = {
    version: 1,
    kind: 'automation_run',
    operation: 'run',
    dedupeKey: 'canopy:automation_run:run:run-1',
    createdAt,
    activityId: 'nightly',
    runId: 'run-1',
    name: 'Nightly',
    scheduledFor: createdAt,
    startedAt: createdAt,
    status: 'running',
    trigger: 'manual',
    navigationTarget: {
      kind: 'automation_editor',
      activityId: 'nightly',
      section: 'runs',
      runId: 'run-1',
    },
  };
  const notAString = { toString: null };
  expect(
    serializeAgentArtifactReceipts([
      { ...automation, status: notAString },
      { ...automation, trigger: notAString },
      automation,
    ]),
  ).toEqual([automation]);
});

it('refuses the channels protocol 35 retired, which no catalog or controller names', () => {
  expect(REMOTE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(35);
  const controllers = new Set<string>([
    ...BROWSER_CONTROLLER_CHANNELS,
    ...HOSTED_CONTROLLER_CHANNELS,
    ...MOBILE_CONTROLLER_CHANNELS,
    ...ONE_WINDOW_CONTROLLER_CHANNELS,
  ]);
  for (const channel of [
    'panel-layout:initialize-mode',
    'plan:exit-approve',
    'plan:exit-deny',
    'pipelines:list-actions',
    'pipelines:resolve-action',
    'collections:import-readiness',
  ]) {
    expect(getRemoteChannelDispositions().has(channel)).toBe(false);
    expect(getRemoteChannelDisposition(channel)).toBe('blocked');
    expect(controllers.has(channel)).toBe(false);
  }
});

it('keeps saved panel layouts to computers on one protocol, so 35 and 36 never share a Bot Work tab (CAN-11161)', () => {
  expect(REMOTE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(36);
  const layoutChannels = [...getRemoteChannelDispositions().keys()].filter(
    (channel) => channel.startsWith('panel-layout:'),
  );
  expect(layoutChannels).toContain('panel-layout:load');
  expect(layoutChannels).toContain('panel-layout:save');
  const before = { protocolVersion: 35, appVersion: '0.9' };
  const hello = { name: 'Host', platform: 'linux', appVersion: '1' };
  const features = {
    controllerProfiles: true,
    pairingProof: true,
    hostedDelegation: true,
    oneWindow: { capabilities: [...ONE_WINDOW_CAPABILITIES] },
  };
  for (const [host, controller] of [
    [version, before],
    [before, version],
  ]) {
    const channels = oneWindowHostChannels(
      HelloResultSchema.parse({ ...hello, version: host, features }),
      controller,
    );
    expect(channels?.has('chat:get-state')).toBe(true);
    for (const channel of layoutChannels)
      expect(channels?.has(channel)).toBe(false);
  }
});
