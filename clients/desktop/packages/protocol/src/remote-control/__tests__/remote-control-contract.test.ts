import { createHmac } from 'node:crypto';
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
  oneWindowHostChannels,
  oneWindowInvocationAllowed,
  oneWindowSendAllowed,
  ONE_WINDOW_REQUEST_FIELDS,
  ONE_WINDOW_ORGANIZE_CHANNELS,
  ONE_WINDOW_CHANGES_CHANNELS,
  ONE_WINDOW_ACTIVITY_READ_CHANNELS,
  ONE_WINDOW_PULL_REQUEST_READ_CHANNELS,
  oneWindowPushAllowed,
  oneWindowControllerProfile,
} from '../channels';
import { buildPairingLink, parsePairingFragment } from '../pairing-link';
import {
  isPortableAgentArtifactTarget,
  serializeAgentArtifactReceipts,
} from '../../agent-artifacts';
import {
  HostedDelegationSchema,
  decodeCanonicalBase64url,
  hostedDelegationSigningBytes,
  PAIR_PROOF_LABEL,
} from '../security';
import {
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  DESKTOP_ONE_WINDOW_MODE,
  HelloParamsSchema,
  HelloResultSchema,
  PairRequestParamsSchema,
  REMOTE_PROTOCOL_VERSION,
  WEB_CONTROLLER_MIN_PROTOCOL_VERSION,
  withoutSendSteerIntent,
} from '../session';

const key = Buffer.alloc(32).toString('base64url');
const deviceId = Buffer.alloc(16).toString('base64url');
const version = { protocolVersion: REMOTE_PROTOCOL_VERSION, appVersion: '1' };

it('preserves legacy session and relay messages without granting new features', () => {
  expect(HelloParamsSchema.parse({ version })).toEqual({ version });
  expect(
    HelloResultSchema.parse({
      name: 'Host',
      platform: 'linux',
      appVersion: '1',
    }).features,
  ).toBeUndefined();
  const ready = DeviceRelayServerMessageSchema.parse({
    type: 'ready',
    deviceId,
    peers: [],
  });
  expect(ready.type === 'ready' && ready.features).toBeUndefined();
  expect(deviceKindOrDefault({})).toBe('desktop');
  expect(
    HelloParamsSchema.safeParse({
      version,
      controller: { kind: 'browser', minVersion: 0 },
    }).success,
  ).toBe(false);
  expect(
    DeviceRelayTokenClaimsSchema.safeParse({
      v: 1,
      userId: 'u',
      deviceId,
      expiresAt: 1,
      kind: 'admin',
    }).success,
  ).toBe(false);
});

it('preserves the optional typed-steer feature in a host hello (CAN-7350)', () => {
  const features = {
    controllerProfiles: true,
    pairingProof: true,
    hostedDelegation: false,
  };
  const hello = { name: 'Host', platform: 'linux', appVersion: '1' };
  expect(HelloResultSchema.parse({ ...hello, features }).features).toEqual(
    features,
  );
  const withSteer = { ...features, chatSendSteerIntent: true };
  expect(
    HelloResultSchema.parse({ ...hello, features: withSteer }).features,
  ).toEqual(withSteer);
});

it("leaves a send's steer request out for a host that did not announce it, and nothing else (CAN-10289)", () => {
  const command = {
    type: 'chat.send_message',
    chatId: 'chat-1',
    userMessageId: 'message-1',
    text: 'Also check the tests',
  };
  const envelope = {
    schemaVersion: 1,
    commandId: 'command-1',
    projectId: 'project',
    worktreeId: 'worktree',
  };
  const steered = [
    {
      ...envelope,
      command: { ...command, sendWhileRunning: 'steer', steerTurnId: 't-1' },
    },
  ];
  const before = structuredClone(steered);
  expect(withoutSendSteerIntent('chat:command', steered)).toEqual([
    { ...envelope, command },
  ]);
  // The caller's arguments are not changed.
  expect(steered).toEqual(before);
  // Either field alone, and the direct send channel.
  expect(
    withoutSendSteerIntent('chat:command', [
      { ...envelope, command: { ...command, steerTurnId: 't-1' } },
    ]),
  ).toEqual([{ ...envelope, command }]);
  expect(
    withoutSendSteerIntent('chat:send-message', [
      { ...command, sendWhileRunning: 'queue' },
    ]),
  ).toEqual([command]);
  // A plain send, another command and another channel are returned as is.
  const plain = [{ ...envelope, command }];
  expect(withoutSendSteerIntent('chat:command', plain)).toBe(plain);
  const steerRow = [
    {
      ...envelope,
      command: { type: 'chat.steer_queued_message', steerTurnId: 't-1' },
    },
  ];
  expect(withoutSendSteerIntent('chat:command', steerRow)).toBe(steerRow);
  const other = [{ sendWhileRunning: 'steer' }];
  expect(withoutSendSteerIntent('chat:get-state', other)).toBe(other);
});

it('holds web controllers to their own host floor, not the current protocol', () => {
  // Protocol 19 (CAN-6187) is the first host that honors `targetId` on
  // `pipelines:execute`, a browser channel; an older one would run a cloud
  // run locally. The floor never passes this build's protocol, and a hello
  // naming it is well formed.
  expect(WEB_CONTROLLER_MIN_PROTOCOL_VERSION).toBeGreaterThanOrEqual(19);
  expect(WEB_CONTROLLER_MIN_PROTOCOL_VERSION).toBeLessThanOrEqual(
    REMOTE_PROTOCOL_VERSION,
  );
  for (const kind of ['browser', 'hosted'] as const) {
    expect(
      HelloParamsSchema.parse({
        version,
        controller: { kind, minVersion: WEB_CONTROLLER_MIN_PROTOCOL_VERSION },
      }).controller,
    ).toEqual({ kind, minVersion: WEB_CONTROLLER_MIN_PROTOCOL_VERSION });
  }
});

it('holds one-window desktop controllers to their own floor and a reviewed list (CAN-7758)', () => {
  // 26 is the protocol one-window mode ships on; no host below it has the
  // profile. The floor never passes this build's protocol.
  expect(DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION).toBeGreaterThanOrEqual(26);
  expect(DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION).toBeLessThanOrEqual(
    REMOTE_PROTOCOL_VERSION,
  );
  const controller = oneWindowControllerProfile();
  expect(HelloParamsSchema.parse({ version, controller }).controller).toEqual({
    kind: 'desktop',
    minVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
    mode: DESKTOP_ONE_WINDOW_MODE,
  });
  // The host announces its capabilities; older controllers ignore the key.
  const hello = { name: 'Host', platform: 'linux', appVersion: '1' };
  const features = {
    controllerProfiles: true,
    pairingProof: true,
    hostedDelegation: true,
    oneWindow: { capabilities: [...ONE_WINDOW_CAPABILITIES] },
  };
  expect(HelloResultSchema.parse({ ...hello, features }).features).toEqual(
    features,
  );
  // One sorted list without repeats, the union of the capabilities, so it
  // fingerprints the same however the groups are written.
  expect(ONE_WINDOW_CONTROLLER_CHANNELS).toEqual(
    [...new Set(ONE_WINDOW_CONTROLLER_CHANNELS)].sort(),
  );
  expect(oneWindowChannelsFor(ONE_WINDOW_CAPABILITIES)).toEqual(
    new Set(ONE_WINDOW_CONTROLLER_CHANNELS),
  );
  // A capability this build does not know grants nothing.
  expect(oneWindowChannelsFor(['terminals', 'toString'])).toEqual(new Set());
  expect(oneWindowChannelsFor(['approvals'])).toEqual(
    new Set(ONE_WINDOW_CAPABILITY_CHANNELS.approvals),
  );
  for (const channel of ONE_WINDOW_CONTROLLER_CHANNELS) {
    expect(oneWindowChannelAllowed(channel)).toBe(true);
  }
  expect(oneWindowChannelAllowed('terminal:spawn')).toBe(false);
  expect(oneWindowChannelAllowed('')).toBe(false);
});

it("holds a paired computer's group and pin edits to their reviewed shapes (CAN-8093)", () => {
  const scope = { workspaceLocalId: 'shop' };
  const allowed = (channel: string, request: unknown): boolean =>
    oneWindowInvocationAllowed(channel, [request]);
  expect([...ONE_WINDOW_ORGANIZE_CHANNELS].sort()).toEqual([
    'sidebar-item-groups:create',
    'sidebar-item-groups:move-item',
    'sidebar-item-groups:ungroup',
    'sidebar-item-groups:update',
    'worktree:set-hidden',
    'worktree:set-pinned',
  ]);
  // Each edit, as the main window sends it.
  expect(allowed('sidebar-item-groups:create', { scope, itemId: 'task' })).toBe(
    true,
  );
  expect(
    allowed('sidebar-item-groups:create', {
      scope,
      itemId: 'task',
      name: 'Release',
      color: 'categorical-2',
      labelHidden: false,
    }),
  ).toBe(true);
  expect(
    allowed('sidebar-item-groups:update', {
      scope,
      groupId: 'grp-release',
      name: 'Shipped',
      color: 'categorical-3',
      collapsed: true,
    }),
  ).toBe(true);
  expect(
    allowed('sidebar-item-groups:ungroup', { scope, groupId: 'grp-release' }),
  ).toBe(true);
  expect(
    allowed('sidebar-item-groups:move-item', {
      scope,
      itemId: 'task',
      groupId: 'grp-release',
    }),
  ).toBe(true);
  expect(
    allowed('sidebar-item-groups:move-item', {
      scope,
      itemId: 'task',
      groupId: null,
    }),
  ).toBe(true);
  const task = { projectId: 'shop', worktreeId: 'task' };
  expect(allowed('worktree:set-pinned', { ...task, pinned: true })).toBe(true);
  expect(allowed('worktree:set-hidden', { ...task, hidden: false })).toBe(true);

  // Refused: an unknown scope, the App Advisor's, another computer's ids.
  for (const bad of [
    { appAdvisor: true },
    { workspaceLocalId: 'shop', appAdvisor: true },
    { workspaceLocalId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' },
    { projectId: 'shop' },
    'shop',
  ])
    expect(
      allowed('sidebar-item-groups:create', { scope: bad, itemId: 'task' }),
    ).toBe(false);
  // Refused: an over-long, empty or control-character name; an unknown color.
  // A name far past the limit is refused as fast as one just past it: its
  // length is checked before it is split into characters.
  for (const name of ['x'.repeat(81), 'x'.repeat(4_000_000), '   ', 'a\nb'])
    expect(
      allowed('sidebar-item-groups:update', {
        scope,
        groupId: 'grp-release',
        name,
      }),
    ).toBe(false);
  // Allowed: a name at the limit counted in characters, as the host trims
  // it, and a cleared name, which the host turns back into the default.
  for (const name of ['x'.repeat(80), '🚀'.repeat(80), ''])
    expect(
      allowed('sidebar-item-groups:update', {
        scope,
        groupId: 'grp-release',
        name,
      }),
    ).toBe(true);
  expect(
    allowed('sidebar-item-groups:update', {
      scope,
      groupId: 'grp-release',
      name: '🚀'.repeat(81),
    }),
  ).toBe(false);
  // A new group is never created with a cleared name.
  expect(
    allowed('sidebar-item-groups:create', { scope, itemId: 'task', name: '' }),
  ).toBe(false);
  expect(
    allowed('sidebar-item-groups:create', {
      scope,
      itemId: 'task',
      color: 'chartreuse',
    }),
  ).toBe(false);
  // Refused: a group id that isn't one, an update that changes nothing,
  // and any field outside the shape.
  expect(
    allowed('sidebar-item-groups:ungroup', { scope, groupId: 'release' }),
  ).toBe(false);
  expect(
    allowed('sidebar-item-groups:update', { scope, groupId: 'grp-release' }),
  ).toBe(false);
  expect(
    allowed('worktree:set-pinned', { ...task, pinned: true, label: 'x' }),
  ).toBe(false);
  expect(allowed('worktree:set-hidden', { ...task, hidden: 'yes' })).toBe(
    false,
  );
  // Refused: a position. A move appends; a group's order stays that
  // computer's, and whole groups never move from here.
  expect(
    allowed('sidebar-item-groups:move-item', {
      scope,
      itemId: 'task',
      groupId: 'grp-release',
      before: 'other',
    }),
  ).toBe(false);
  expect(
    allowed('sidebar-item-groups:move-item', { scope, itemId: 'task' }),
  ).toBe(false);
  expect(oneWindowChannelAllowed('sidebar-item-groups:move-group')).toBe(false);
  // Edits are invokes, never sends, and take exactly one request.
  expect(
    oneWindowSendAllowed('worktree:set-pinned', [{ ...task, pinned: true }]),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed('worktree:set-pinned', [
      { ...task, pinned: true },
      {},
    ]),
  ).toBe(false);
  // A host that doesn't announce the capability serves none of them.
  expect(oneWindowChannelsFor(['sidebar', 'chats'])).not.toContain(
    'worktree:set-pinned',
  );
  // `organize` alone is exactly #11333's membership, pin and hide edits, so
  // a controller that never reads `organizeGroups` behaves as it did there;
  // creating and editing a group need `organizeGroups` (CAN-8400).
  expect([...oneWindowChannelsFor(['organize'])].sort()).toEqual([
    'sidebar-item-groups:move-item',
    'sidebar-item-groups:ungroup',
    'worktree:set-hidden',
    'worktree:set-pinned',
  ]);
  expect([...oneWindowChannelsFor(['organizeGroups'])].sort()).toEqual([
    'sidebar-item-groups:create',
    'sidebar-item-groups:update',
  ]);
  const organizeOnly = new Set(['organize']);
  const both = new Set(['organize', 'organizeGroups']);
  const create = [{ scope, itemId: 'task' }];
  const update = [{ scope, groupId: 'grp-release', collapsed: true }];
  for (const [channel, args] of [
    ['sidebar-item-groups:create', create],
    ['sidebar-item-groups:update', update],
  ] as const) {
    expect(oneWindowInvocationAllowed(channel, args, organizeOnly)).toBe(false);
    expect(oneWindowInvocationAllowed(channel, args, both)).toBe(true);
  }
  expect(
    oneWindowInvocationAllowed(
      'sidebar-item-groups:ungroup',
      [{ scope, groupId: 'grp-release' }],
      organizeOnly,
    ),
  ).toBe(true);
});

it("reads a paired computer's plugin catalog only under its own capability, for one project id (CAN-8379)", () => {
  expect([...oneWindowChannelsFor(['pluginCatalog'])]).toEqual([
    'plugin-catalog:list',
  ]);
  // A host that announces `settings` without this read never serves it.
  expect(oneWindowChannelsFor(['settings'])).not.toContain(
    'plugin-catalog:list',
  );
  expect(
    oneWindowInvocationAllowed('plugin-catalog:list', [{ projectId: 'shop' }]),
  ).toBe(true);
  for (const args of [
    [],
    [{}],
    [{ projectId: 'shop', worktreeId: 'release' }],
    [{ projectId: 'shop', providerType: 'claude' }],
    [{ projectId: 42 }],
    [{ projectId: 'shop' }, { projectId: 'shop' }],
  ])
    expect(oneWindowInvocationAllowed('plugin-catalog:list', args)).toBe(false);
});

it("reads a paired task's changes only under their own capability, each held to its fields (CAN-7777)", () => {
  expect([...oneWindowChannelsFor(['changes'])]).toEqual([
    'activity:changed-files',
    'activity:file-diff',
  ]);
  // Never reverting a file (CAN-8580), nor a turn's snapshot diff until it is
  // bound to a recorded turn (review 4), and nothing an older host lacks.
  expect(oneWindowChannelAllowed('activity:revert-file')).toBe(false);
  expect(oneWindowChannelAllowed('activity:turn-file-diff')).toBe(false);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'changes'),
  );
  const worktree = { projectId: 'shop', worktreeId: 'release' };
  const diff = { ...worktree, filePath: 'src/app.ts', source: 'combined' };
  const tree = 'a'.repeat(40);
  const turn = {
    ...worktree,
    filePath: 'src/app.ts',
    startTree: tree,
    endTree: 'b'.repeat(64),
  };
  const allowed: Array<[string, Record<string, unknown>]> = [
    ['activity:changed-files', worktree],
    ['activity:file-diff', diff],
    ['activity:file-diff', { ...diff, source: 'uncommitted', repoId: 'api' }],
    ['activity:file-diff', { ...diff, filePath: 'a b/..c/d..ts' }],
  ];
  for (const [channel, request] of allowed) {
    expect(oneWindowInvocationAllowed(channel, [request])).toBe(true);
    expect(oneWindowInvocationAllowed(channel, [request], older)).toBe(false);
    // Invokes only: a send would get no reply.
    expect(oneWindowSendAllowed(channel, [request])).toBe(false);
  }
  const refused: Array<[string, unknown[]]> = [
    ['activity:changed-files', []],
    ['activity:changed-files', [worktree, worktree]],
    ['activity:changed-files', [{ projectId: 'shop' }]],
    ['activity:changed-files', [{ ...worktree, refresh: true }]],
    // Another computer's ids, and this computer's own synthetic workspaces.
    [
      'activity:changed-files',
      [{ ...worktree, projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' }],
    ],
    [
      'activity:changed-files',
      [{ ...worktree, projectId: 'shared-container-viewer' }],
    ],
    ['activity:file-diff', [{ ...diff, projectId: 'code-review-chat' }]],
    // A Bot's home, the default Bot's or a custom one's, on every read: it
    // is not a task (review 2).
    ...[
      'app-advisor',
      'bot--01jq8m2x4y5z6a7b8c9d0e1f2g',
      // The standalone chat's alias resolves to a Cowork folder (review 3).
      'standalone-chat',
    ].flatMap(
      (projectId): Array<[string, unknown[]]> => [
        ['activity:changed-files', [{ ...worktree, projectId }]],
        ['activity:file-diff', [{ ...diff, projectId }]],
      ],
    ),
    // The Pipeline Editor's sentinel pair is not a task (CAN-7777, #11701).
    ...['activity:changed-files', 'activity:file-diff'].map(
      (channel): [string, unknown[]] => [
        channel,
        [
          {
            ...(channel === 'activity:file-diff' ? diff : {}),
            projectId: 'pipeline-editor',
            worktreeId: 'pipeline-editor',
          },
        ],
      ],
    ),
    // A path outside the repository, or one the host can't read.
    ['activity:file-diff', [{ ...diff, filePath: '' }]],
    ['activity:file-diff', [{ ...diff, filePath: '/etc/passwd' }]],
    ['activity:file-diff', [{ ...diff, filePath: '\\\\server\\share' }]],
    ['activity:file-diff', [{ ...diff, filePath: 'C:\\Windows' }]],
    ['activity:file-diff', [{ ...diff, filePath: '../secrets' }]],
    ['activity:file-diff', [{ ...diff, filePath: 'src/../../x' }]],
    ['activity:file-diff', [{ ...diff, filePath: 'src\\..\\x' }]],
    ['activity:file-diff', [{ ...diff, filePath: 'a\0b' }]],
    ['activity:file-diff', [{ ...diff, filePath: 'x'.repeat(4097) }]],
    ['activity:file-diff', [{ ...diff, filePath: ['src/app.ts'] }]],
    ['activity:file-diff', [{ ...diff, source: 'staged' }]],
    ['activity:file-diff', [{ ...worktree, filePath: 'src/app.ts' }]],
    [
      'activity:file-diff',
      [{ ...diff, repoId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:api' }],
    ],
    ['activity:file-diff', [{ ...diff, repoId: 7 }]],
    ['activity:file-diff', [{ ...diff, startTree: tree }]],
    // Even a well-formed turn diff (review 4).
    ['activity:turn-file-diff', [turn]],
  ];
  for (const [channel, args] of refused)
    expect(oneWindowInvocationAllowed(channel, args)).toBe(false);
  // A real project named like the sentinel, with its own worktree id, reads.
  expect(
    oneWindowInvocationAllowed('activity:changed-files', [
      { projectId: 'pipeline-editor', worktreeId: 'release' },
    ]),
  ).toBe(true);
});

it("reads a paired task's summary, plans and live background work only under activityReads, each held to its task's own ids (CAN-7777)", () => {
  expect(ONE_WINDOW_CAPABILITIES).toContain('activityReads');
  expect([...oneWindowChannelsFor(['activityReads'])].sort()).toEqual([
    'activity:list-live-bg-tasks',
    'activity:live-bg-tasks-changed',
    'tracked-plans:list',
    'tracked-plans:updated',
    'worktree-summary:generating',
    'worktree-summary:load',
    'worktree-summary:updated',
  ]);
  expect([...ONE_WINDOW_ACTIVITY_READ_CHANNELS].sort()).toEqual([
    'activity:list-live-bg-tasks',
    'tracked-plans:list',
    'worktree-summary:load',
  ]);
  // Its writes, a plan's own read and output reads stay off the list; the
  // Summary Refresh is summaryRefresh's alone (CAN-8903).
  expect(ONE_WINDOW_CAPABILITY_CHANNELS.activityReads).not.toContain(
    'worktree-summary:refresh',
  );
  for (const channel of [
    'worktree-summary:load-batch',
    'activity:stop-bg-process',
    'tracked-plans:get',
    'tracked-plans:delete',
    'activity:start-output-polling',
    'activity:read-full-output',
  ])
    expect(oneWindowChannelAllowed(channel)).toBe(false);
  // A plan's approval write is planReview's alone (CAN-8569 part 3a-2).
  expect(ONE_WINDOW_CAPABILITY_CHANNELS.activityReads).not.toContain(
    'tracked-plans:update',
  );
  const activityReads = new Set(['activityReads']);
  const task = { projectId: 'shop', worktreeId: 'release' };
  for (const channel of ONE_WINDOW_ACTIVITY_READ_CHANNELS) {
    expect(oneWindowInvocationAllowed(channel, [task])).toBe(true);
    expect(oneWindowInvocationAllowed(channel, [task], activityReads)).toBe(
      true,
    );
    // Only where the host announced it.
    expect(
      oneWindowInvocationAllowed(channel, [task], new Set(['chats'])),
    ).toBe(false);
    // Invokes only: a send would get no reply.
    expect(oneWindowSendAllowed(channel, [task])).toBe(false);
    for (const args of [
      [],
      [{}],
      [task, task],
      ['shop'],
      [{ projectId: 'shop' }],
      [{ worktreeId: 'release' }],
      [{ ...task, chatId: 'chat-1' }],
      [{ ...task, planId: 'plan-1' }],
      [{ projectId: 42, worktreeId: 'release' }],
      // Another computer's ids are never sent to this one.
      [{ projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop', worktreeId: 'w' }],
      [{ projectId: 'shop', worktreeId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:w' }],
      // Synthetic workspaces read this computer's own views.
      [{ projectId: 'shared-container-viewer', worktreeId: 'release' }],
      [{ projectId: 'plan-explore-chat', worktreeId: 'release' }],
      [{ projectId: 'code-review-chat', worktreeId: 'release' }],
      // The Pipeline Editor's sentinel scope is not a task (review 1).
      [{ projectId: 'pipeline-editor', worktreeId: 'pipeline-editor' }],
      // Nor is the legacy standalone alias, which resolves to a Cowork
      // home's records (review 2).
      [{ projectId: 'standalone-chat', worktreeId: 'cowork-1' }],
      // A Bot's home is not a task: the default Bot's and a custom one's.
      [{ projectId: 'app-advisor', worktreeId: 'home' }],
      [{ projectId: 'bot--01hzy3k5v6w7x8y9z0abcdefgh', worktreeId: 'home' }],
    ])
      expect(oneWindowInvocationAllowed(channel, args)).toBe(false);
    // A real project may take the `pipeline-editor` slug: only the
    // sentinel pair is refused (review 2).
    expect(
      oneWindowInvocationAllowed(channel, [
        { projectId: 'pipeline-editor', worktreeId: 'release' },
      ]),
    ).toBe(true);
  }
  // Its pushes are received, never invoked or sent, and reach the
  // controller only for a task's own ids, as the reads do (review 1).
  for (const channel of [
    'worktree-summary:updated',
    'worktree-summary:generating',
    'tracked-plans:updated',
    'activity:live-bg-tasks-changed',
  ]) {
    expect(oneWindowChannelAllowed(channel)).toBe(true);
    expect(oneWindowInvocationAllowed(channel, [task])).toBe(false);
    expect(oneWindowSendAllowed(channel, [task])).toBe(false);
    expect(
      oneWindowPushAllowed(channel, [{ ...task, chatId: 'c', liveTasks: [] }]),
    ).toBe(true);
    for (const args of [
      [],
      ['shop'],
      [{ worktreeId: 'release' }],
      [{ ...task, projectId: 'app-advisor' }],
      [{ ...task, projectId: 'bot--01hzy3k5v6w7x8y9z0abcdefgh' }],
      [{ projectId: 'pipeline-editor', worktreeId: 'pipeline-editor' }],
      [{ projectId: 'standalone-chat', worktreeId: 'cowork-1' }],
      [{ ...task, projectId: 'shared-container-viewer' }],
      [{ ...task, projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' }],
    ])
      expect(oneWindowPushAllowed(channel, args)).toBe(false);
  }
  // Other channels' pushes are unchanged by it.
  expect(oneWindowPushAllowed('chat:state-changed', [{}])).toBe(true);
});

it("refuses a workflow assistant's sealed scope on every guard that names a task, and keeps a real project slugged like the Pipeline Editor (CAN-9469)", () => {
  // A workflow assistant's chat scope, current or legacy, under the Pipeline
  // Editor's project, and a real project that merely took its slug.
  const sealed = [
    'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
    'wf-legacy-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
    'wf-legacy-quarantine-v1',
  ].map((worktreeId) => ({ projectId: 'pipeline-editor', worktreeId }));
  const real = { projectId: 'pipeline-editor', worktreeId: 'release' };
  const terminalId = '4c755ae3-767a-4750-b392-e4461340780d';
  const invokes: [string, Record<string, unknown>][] = [
    ['worktree-summary:load', {}],
    ['tracked-plans:list', {}],
    ['activity:list-live-bg-tasks', {}],
    ['github:request-refresh', {}],
    ['activity:changed-files', {}],
    ['activity:file-diff', { filePath: 'src/app.ts', source: 'combined' }],
    ['terminal:task-list', {}],
    ['terminal:task-write', { terminalId, data: 'ls\r' }],
    [
      'activity:read-chat-workflow-run',
      { chatId: 'chat-1', runId: 'wf_9469-run' },
    ],
    [
      'activity:read-chat-workflow-agent-transcript',
      { chatId: 'chat-1', runId: 'wf_9469-run', agentId: 'agent-7_b' },
    ],
    ['activity:read-task-output', { chatId: 'chat-1', taskId: 'task-9469' }],
  ];
  for (const [channel, rest] of invokes) {
    for (const scope of sealed)
      expect(oneWindowInvocationAllowed(channel, [{ ...scope, ...rest }])).toBe(
        false,
      );
    expect(oneWindowInvocationAllowed(channel, [{ ...real, ...rest }])).toBe(
      true,
    );
  }
  const summaryRefresh = new Set(['summaryRefresh']);
  for (const scope of sealed)
    expect(
      oneWindowInvocationAllowed(
        'worktree-summary:refresh',
        [scope],
        summaryRefresh,
      ),
    ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'worktree-summary:refresh',
      [real],
      summaryRefresh,
    ),
  ).toBe(true);
  for (const channel of [
    'worktree-summary:updated',
    'tracked-plans:updated',
    'activity:live-bg-tasks-changed',
  ]) {
    for (const scope of sealed)
      expect(
        oneWindowPushAllowed(channel, [
          { ...scope, chatId: 'c', liveTasks: [] },
        ]),
      ).toBe(false);
    expect(
      oneWindowPushAllowed(channel, [{ ...real, chatId: 'c', liveTasks: [] }]),
    ).toBe(true);
  }
});

it("serves a paired task's Summary Refresh only under summaryRefresh, as an invoke for its own ids (CAN-8903)", () => {
  expect(ONE_WINDOW_CAPABILITIES).toContain('summaryRefresh');
  expect([...oneWindowChannelsFor(['summaryRefresh'])]).toEqual([
    'worktree-summary:refresh',
  ]);
  const task = { projectId: 'shop', worktreeId: 'release' };
  const summaryRefresh = new Set(['summaryRefresh']);
  expect(
    oneWindowInvocationAllowed(
      'worktree-summary:refresh',
      [task],
      summaryRefresh,
    ),
  ).toBe(true);
  // Not without its capability, nor for another computer's ids, a Bot's
  // home or an extra field, nor as a send.
  expect(
    oneWindowInvocationAllowed(
      'worktree-summary:refresh',
      [task],
      new Set(['activityReads']),
    ),
  ).toBe(false);
  for (const request of [
    { ...task, projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' },
    { ...task, projectId: 'app-advisor' },
    { ...task, mode: 'full' },
  ])
    expect(
      oneWindowInvocationAllowed(
        'worktree-summary:refresh',
        [request],
        summaryRefresh,
      ),
    ).toBe(false);
  expect(oneWindowSendAllowed('worktree-summary:refresh', [task])).toBe(false);
});

it("asks for a paired task's pull request only under pullRequestReads, each refresh and push held to its task's own ids (CAN-7778)", () => {
  expect(ONE_WINDOW_CAPABILITIES).toContain('pullRequestReads');
  expect([...oneWindowChannelsFor(['pullRequestReads'])].sort()).toEqual([
    'github:pr-status-event',
    'github:request-fast-refresh',
    'github:request-known-pr-fast-refresh',
    'github:request-refresh',
  ]);
  expect([...ONE_WINDOW_PULL_REQUEST_READ_CHANNELS].sort()).toEqual([
    'github:request-fast-refresh',
    'github:request-known-pr-fast-refresh',
    'github:request-refresh',
  ]);
  // Every Git and GitHub write, the merge queue read (a repository, not a
  // task), this computer's own polling focus and the account-wide rate
  // limit stay off the list.
  for (const channel of [
    'github:commit-and-push',
    'github:push-only',
    'github:pull',
    'github:create-pr',
    'github:merge-pr',
    'github:update-pr-base-branch',
    'github:merge-local-branches',
    'github:get-merge-queue',
    'github:set-foreground-worktree',
    'github:rate-limit-event',
    'github:split-pr-plan',
    'github:start-ci-check-fix',
  ])
    expect(oneWindowChannelAllowed(channel)).toBe(false);
  const pullRequestReads = new Set(['pullRequestReads']);
  const task = { projectId: 'shop', worktreeId: 'release' };
  for (const channel of ONE_WINDOW_PULL_REQUEST_READ_CHANNELS) {
    expect(oneWindowInvocationAllowed(channel, [task])).toBe(true);
    expect(oneWindowInvocationAllowed(channel, [task], pullRequestReads)).toBe(
      true,
    );
    // Only where the host announced it.
    expect(
      oneWindowInvocationAllowed(channel, [task], new Set(['activityReads'])),
    ).toBe(false);
    for (const args of [
      [],
      [{}],
      [task, task],
      [{ projectId: 'shop' }],
      [{ ...task, repoId: 'web' }],
      [{ ...task, repository: 'octo/other' }],
      [{ projectId: 42, worktreeId: 'release' }],
      [{ projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop', worktreeId: 'w' }],
      [{ projectId: 'shared-container-viewer', worktreeId: 'release' }],
      [{ projectId: 'app-advisor', worktreeId: 'home' }],
      [{ projectId: 'bot--01hzy3k5v6w7x8y9z0abcdefgh', worktreeId: 'home' }],
    ])
      expect(oneWindowInvocationAllowed(channel, args)).toBe(false);
  }
  // A fast refresh may also say to skip a fresh status, as a boolean.
  for (const skipIfFresh of [true, false])
    expect(
      oneWindowInvocationAllowed('github:request-fast-refresh', [
        { ...task, skipIfFresh },
      ]),
    ).toBe(true);
  expect(
    oneWindowInvocationAllowed('github:request-fast-refresh', [
      { ...task, skipIfFresh: 'yes' },
    ]),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed('github:request-refresh', [
      { ...task, skipIfFresh: true },
    ]),
  ).toBe(false);
  // Its status is pushed, never invoked or sent, and reaches the controller
  // only for a task's own ids.
  const push = 'github:pr-status-event';
  expect(oneWindowChannelAllowed(push)).toBe(true);
  expect(oneWindowInvocationAllowed(push, [task])).toBe(false);
  expect(oneWindowSendAllowed(push, [task])).toBe(false);
  expect(oneWindowPushAllowed(push, [{ ...task, status: null }])).toBe(true);
  for (const args of [
    [],
    [{ worktreeId: 'release' }],
    [{ ...task, projectId: 'app-advisor' }],
    [{ ...task, projectId: 'shared-container-viewer' }],
    [{ ...task, projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' }],
  ])
    expect(oneWindowPushAllowed(push, args)).toBe(false);
});

it("opens a paired task's own shells only under terminal, each call held to its fields and the task's ids (CAN-7779)", () => {
  const channels = [
    'terminal:task-spawn',
    'terminal:task-write',
    'terminal:task-resize',
    'terminal:task-kill',
    'terminal:task-list',
    'terminal:task-read-output',
  ];
  expect(ONE_WINDOW_CAPABILITIES).toContain('terminal');
  expect([...ONE_WINDOW_CAPABILITY_CHANNELS.terminal].sort()).toEqual(
    [...channels].sort(),
  );
  for (const channel of channels) {
    expect(getRemoteChannelDisposition(channel)).toBe('tunnel');
    // Never a phone's, a browser's or a hosted controller's.
    for (const list of [
      MOBILE_CONTROLLER_CHANNELS,
      BROWSER_CONTROLLER_CHANNELS,
      HOSTED_CONTROLLER_CHANNELS,
    ])
      expect(list).not.toContain(channel);
  }
  // The classic terminal channels, every terminal push and scripts stay off.
  for (const channel of [
    'terminal:spawn',
    'terminal:write',
    'terminal:resize',
    'terminal:kill',
    'terminal:list',
    'terminal:attach',
    'terminal:restore',
    'terminal:load-worktree-state',
    'terminal:save-worktree-state',
    'terminal:list-profiles',
    'terminal:output',
    'terminal:output-progress',
    'terminal:spawned',
    'terminal:exit',
    'terminal:running-changed',
    'script:run',
    'script:stop',
    'script:output',
    'script:started',
    'script:complete',
    'script:read-run-log',
    'script:load-worktree-runs',
  ])
    expect([channel, oneWindowChannelAllowed(channel)]).toEqual([
      channel,
      false,
    ]);
  // A host announcing it lets the controller call them; an older one doesn't.
  const announced = (
    capabilities: string[],
  ): ReturnType<typeof HelloResultSchema.parse> =>
    HelloResultSchema.parse({
      name: 'Host',
      platform: 'linux',
      appVersion: '1',
      version,
      features: {
        controllerProfiles: true,
        pairingProof: true,
        hostedDelegation: false,
        oneWindow: { capabilities },
      },
    });
  for (const channel of channels) {
    expect(
      oneWindowHostChannels(announced(['terminal']), version)?.has(channel),
    ).toBe(true);
    expect(
      oneWindowHostChannels(announced(['changes']), version)?.has(channel),
    ).toBe(false);
  }
  const task = { projectId: 'shop', worktreeId: 'release' };
  const terminalId = '4c755ae3-767a-4750-b392-e4461340780d';
  const target = { ...task, terminalId };
  const allowed: [string, Record<string, unknown>][] = [
    ['terminal:task-spawn', { ...task, cols: 80, rows: 24 }],
    [
      'terminal:task-spawn',
      {
        ...task,
        cols: 1000,
        rows: 1,
        selectedRepoId: 'api',
        relativeCwd: 'packages/web',
        terminalProfileId: 'zsh',
      },
    ],
    ['terminal:task-write', { ...target, data: 'ls\r' }],
    ['terminal:task-write', { ...target, data: '', idempotencyKey: 'k-1' }],
    ['terminal:task-resize', { ...target, cols: 120, rows: 40 }],
    ['terminal:task-kill', target],
    ['terminal:task-list', task],
    ['terminal:task-read-output', { ...target, fromSeq: 0 }],
    ['terminal:task-read-output', { ...target, fromSeq: 2 ** 40 }],
  ];
  for (const [channel, request] of allowed) {
    expect([
      channel,
      request,
      oneWindowInvocationAllowed(channel, [request]),
    ]).toEqual([channel, request, true]);
    expect(
      oneWindowInvocationAllowed(channel, [request], new Set(['terminal'])),
    ).toBe(true);
    // Only where the host announced it.
    expect(
      oneWindowInvocationAllowed(channel, [request], new Set(['changes'])),
    ).toBe(false);
    // Invokes only: a send would get no reply.
    expect(oneWindowSendAllowed(channel, [request])).toBe(false);
  }
  const spawn = { ...task, cols: 80, rows: 24 };
  const refused: [string, unknown[]][] = [
    ['terminal:task-spawn', []],
    ['terminal:task-spawn', [spawn, spawn]],
    // A command, a path, or any field past its allowlist.
    ['terminal:task-spawn', [{ ...spawn, initialCommand: 'id' }]],
    [
      'terminal:task-spawn',
      [{ ...spawn, managedCommand: { executable: '/bin/sh', args: [] } }],
    ],
    ['terminal:task-spawn', [{ ...spawn, cwd: '/' }]],
    ['terminal:task-spawn', [{ ...spawn, relativeCwd: '../../etc' }]],
    ['terminal:task-spawn', [{ ...spawn, relativeCwd: '/etc' }]],
    ['terminal:task-spawn', [{ ...spawn, terminalProfileId: '/bin/zsh' }]],
    [
      'terminal:task-spawn',
      [{ ...spawn, selectedRepoId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:api' }],
    ],
    // Sizes the worker refuses.
    ['terminal:task-spawn', [{ ...spawn, cols: 0 }]],
    ['terminal:task-spawn', [{ ...spawn, rows: 1001 }]],
    ['terminal:task-spawn', [{ ...spawn, cols: 1.5 }]],
    ['terminal:task-spawn', [{ ...spawn, cols: '80' }]],
    ['terminal:task-spawn', [{ ...task, cols: 80 }]],
    ['terminal:task-resize', [{ ...target, cols: 80, rows: -1 }]],
    ['terminal:task-resize', [{ ...target, cols: 80 }]],
    // Another workspace's, a qualified or a reserved id.
    ['terminal:task-spawn', [{ ...spawn, projectId: 'app-advisor' }]],
    [
      'terminal:task-spawn',
      [{ ...spawn, projectId: 'bot--01hzy3k5v6w7x8y9z0abcdefgh' }],
    ],
    [
      'terminal:task-spawn',
      [{ ...spawn, projectId: 'shared-container-viewer' }],
    ],
    ['terminal:task-spawn', [{ ...spawn, projectId: 'standalone-chat' }]],
    [
      'terminal:task-spawn',
      [
        {
          ...spawn,
          projectId: 'pipeline-editor',
          worktreeId: 'pipeline-editor',
        },
      ],
    ],
    [
      'terminal:task-list',
      [{ ...task, projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' }],
    ],
    [
      'terminal:task-kill',
      [
        {
          ...target,
          terminalId: `computer-Mb8kQz3Vh2xN0pRt5LwY7a:${terminalId}`,
        },
      ],
    ],
    ['terminal:task-kill', [{ ...target, terminalId: '../x' }]],
    ['terminal:task-kill', [task]],
    ['terminal:task-list', [{ ...task, terminalId }]],
    // A write's data and key.
    ['terminal:task-write', [target]],
    ['terminal:task-write', [{ ...target, data: 7 }]],
    ['terminal:task-write', [{ ...target, data: 'x'.repeat(64 * 1024 + 1) }]],
    ['terminal:task-write', [{ ...target, data: 'x', idempotencyKey: '' }]],
    ['terminal:task-write', [{ ...target, data: 'x', chatId: 'chat-1' }]],
    // A read's offset.
    ['terminal:task-read-output', [target]],
    ['terminal:task-read-output', [{ ...target, fromSeq: -1 }]],
    ['terminal:task-read-output', [{ ...target, fromSeq: 1.5 }]],
    ['terminal:task-read-output', [{ ...target, fromSeq: '0' }]],
    [
      'terminal:task-read-output',
      [{ ...target, fromSeq: Number.MAX_SAFE_INTEGER + 1 }],
    ],
  ];
  for (const [channel, args] of refused)
    expect([channel, args, oneWindowInvocationAllowed(channel, args)]).toEqual([
      channel,
      args,
      false,
    ]);
});

it('announces planResolution and planReview, and planResolution admits only the guarded resolution patch (CAN-8569)', () => {
  // A host announces what it serves: the resolution patch, and since part
  // 3a-2 the rest of the approval as planReview, which a controller requires
  // before it offers Approve. Paired computers run different builds, so a
  // host that announces planResolution alone still serves no plan write.
  expect(ONE_WINDOW_CAPABILITIES).toContain('planResolution');
  expect(ONE_WINDOW_CAPABILITIES).toContain('planReview');
  expect(ONE_WINDOW_CAPABILITY_CHANNELS.planResolution).toEqual([
    'chat:command',
  ]);
  const only = new Set(['planResolution']);
  const command = (body: Record<string, unknown>): unknown[] => [
    {
      schemaVersion: 1,
      commandId: 'c',
      projectId: 'p',
      worktreeId: 'w',
      command: body,
    },
  ];
  const resolution = {
    pendingPlanExit: null,
    pendingPlanExitRequestId: null,
    planMode: false,
    proposalMode: 'optional',
    trackedPlanReviewStatus: 'approved',
    hasOutstandingProposal: false,
  };
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      command({
        type: 'chat.patch_tab_settings',
        tabId: 'chat',
        patch: resolution,
        expectedPendingPlanExitRequestId: 'req-1',
      }),
      only,
    ),
  ).toBe(true);
  // Nothing else, however close: no guard, another patch, a send, a plan
  // write.
  for (const [channel, args] of [
    [
      'chat:command',
      command({
        type: 'chat.patch_tab_settings',
        tabId: 'chat',
        patch: resolution,
      }),
    ],
    [
      'chat:command',
      command({
        type: 'chat.patch_tab_settings',
        tabId: 'chat',
        patch: { thinkingLevel: 'high' },
      }),
    ],
    [
      'chat:command',
      command({
        type: 'chat.send_message',
        chatId: 'chat',
        userMessageId: 'u',
        text: 'Approved',
      }),
    ],
    [
      'tracked-plans:update',
      [
        {
          projectId: 'p',
          worktreeId: 'w',
          planId: 'plan-1',
          chatId: 'chat',
          initiationSource: 'user',
          reviewStatus: 'approved',
          approvedAt: '2026-12-01T00:00:00.000Z',
          dismissedAt: null,
        },
      ],
    ],
  ] as const)
    expect(oneWindowInvocationAllowed(channel, [...args], only)).toBe(false);
});

it("serves the rest of a plan approval under planReview only, held to the shared resolvePlanExit's exact write and linked send (CAN-8569 part 3a-2)", () => {
  expect(ONE_WINDOW_CAPABILITY_CHANNELS.planReview).toEqual([
    'tracked-plans:update',
    'chat:command',
  ]);
  const review = new Set(['planReview']);
  const write = (extra: Record<string, unknown> = {}): unknown[] => [
    {
      projectId: 'p',
      worktreeId: 'w',
      planId: 'plan-1',
      chatId: 'chat',
      initiationSource: 'user',
      reviewStatus: 'approved',
      approvedAt: '2026-12-02T10:00:00.000Z',
      dismissedAt: null,
      expectedRevision: 2,
      expectedSource: 'claude',
      expectedReviewStatus: 'pending',
      ...extra,
    },
  ];
  const send = (extra: Record<string, unknown> = {}): unknown[] => [
    {
      schemaVersion: 1,
      commandId: 'c',
      projectId: 'p',
      worktreeId: 'w',
      command: {
        type: 'chat.send_message',
        chatId: 'chat',
        userMessageId: 'u-1',
        text: 'Approved',
        trackedPlanImplementation: {
          planId: 'plan-1',
          revisionNumber: 2,
          userMessageId: 'u-1',
          startedAt: '2026-12-02T10:00:00.000Z',
        },
        ...extra,
      },
    },
  ];
  expect(
    oneWindowInvocationAllowed('tracked-plans:update', write(), review),
  ).toBe(true);
  // Antigravity too, since CAN-8904; a paired window offers it only under
  // planAntigravity.
  for (const source of ['codex', 'ollama', 'antigravity'])
    expect(
      oneWindowInvocationAllowed(
        'tracked-plans:update',
        write({ expectedSource: source }),
        review,
      ),
    ).toBe(true);
  expect(oneWindowInvocationAllowed('chat:command', send(), review)).toBe(true);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      send({ text: 'Approved. Implement the plan.' }),
      review,
    ),
  ).toBe(true);

  // Nothing else, however close. A valid ISO time past the plan schema's
  // 64 characters is refused too.
  const longTime = `2026-12-02T10:00:00.${'1'.repeat(45)}Z`;
  expect(longTime.length).toBeGreaterThan(64);
  const unbound: Record<string, unknown> = { ...(write()[0] as object) };
  delete unbound.expectedRevision;
  for (const args of [
    [unbound],
    write({ expectedRevision: 0 }),
    write({ expectedSource: 'opencode' }),
    // No computer implements a Cursor plan yet (CAN-8962).
    write({ expectedSource: 'cursor' }),
    write({ expectedReviewStatus: 'approved' }),
    write({ reviewStatus: 'dismissed' }),
    write({ dismissedAt: '2026-12-02T10:00:00.000Z' }),
    write({ approvedAt: 'yesterday' }),
    write({ approvedAt: longTime }),
    write({ initiationSource: 'agent' }),
    write({ content: '# Rewritten' }),
    write({ chatId: undefined }),
  ])
    expect(
      oneWindowInvocationAllowed('tracked-plans:update', args, review),
    ).toBe(false);
  for (const args of [
    send({ text: 'Approved, and also delete the repo' }),
    send({
      trackedPlanImplementation: {
        planId: 'plan-1',
        revisionNumber: 2,
        userMessageId: 'u-2',
        startedAt: '2026-12-02T10:00:00.000Z',
      },
    }),
    send({
      trackedPlanImplementation: {
        planId: 'plan-1',
        revisionNumber: 0,
        userMessageId: 'u-1',
        startedAt: '2026-12-02T10:00:00.000Z',
      },
    }),
    send({ planReviewApproval: { planId: 'plan-1', revisionNumber: 2 } }),
    send({
      trackedPlanImplementation: {
        planId: 'plan-1',
        revisionNumber: 2,
        userMessageId: 'u-1',
        startedAt: longTime,
      },
    }),
  ])
    expect(oneWindowInvocationAllowed('chat:command', args, review)).toBe(
      false,
    );

  // Only under planReview: not planResolution, send or settings alone, and
  // a plain send still needs send.
  for (const other of ['planResolution', 'send', 'settings']) {
    const only = new Set([other]);
    expect(
      oneWindowInvocationAllowed('tracked-plans:update', write(), only),
    ).toBe(false);
    expect(oneWindowInvocationAllowed('chat:command', send(), only)).toBe(
      false,
    );
  }
  const plain = send({ trackedPlanImplementation: undefined });
  expect(oneWindowInvocationAllowed('chat:command', plain, review)).toBe(false);
  expect(
    oneWindowInvocationAllowed('chat:command', plain, new Set(['send'])),
  ).toBe(true);
});

it("approves a paired chat's plan only under planResolution, with the shared handler's exact values (CAN-8569)", () => {
  const envelope = (command: Record<string, unknown>): unknown[] => [
    {
      schemaVersion: 1,
      commandId: 'c',
      projectId: 'p',
      worktreeId: 'w',
      command,
    },
  ];
  const patch = {
    pendingPlanExit: null,
    pendingPlanExitRequestId: null,
    planMode: false,
    proposalMode: 'optional',
    trackedPlanReviewStatus: 'approved',
    hasOutstandingProposal: false,
  };
  const decide = (extra: object = {}, patchExtra: object = {}): unknown[] =>
    envelope({
      type: 'chat.patch_tab_settings',
      tabId: 'chat',
      patch: { ...patch, ...patchExtra },
      expectedPendingPlanExitRequestId: 'req-1',
      ...extra,
    });
  const link = { planId: 'plan-1', revisionNumber: 2, userMessageId: 'u' };
  const start = (text: string, implementation: object = {}): unknown[] =>
    envelope({
      type: 'chat.send_message',
      chatId: 'chat',
      userMessageId: 'u',
      text,
      trackedPlanImplementation: {
        ...link,
        startedAt: '2026-12-01T00:00:00.000Z',
        ...implementation,
      },
    });
  const review = {
    projectId: 'p',
    worktreeId: 'w',
    planId: 'plan-1',
    chatId: 'chat',
    initiationSource: 'user',
    reviewStatus: 'approved',
    approvedAt: '2026-12-01T00:00:00.000Z',
    dismissedAt: null,
  };
  const calls: [string, unknown[]][] = [['chat:command', decide()]];
  for (const [channel, args] of calls) {
    expect(oneWindowInvocationAllowed(channel, args)).toBe(true);
    expect(
      oneWindowInvocationAllowed(channel, args, new Set(['planResolution'])),
    ).toBe(true);
    // A host announcing settings and send alone serves none of them.
    expect(
      oneWindowInvocationAllowed(channel, args, new Set(['settings', 'send'])),
    ).toBe(false);
  }
  // The tracked plan's write isn't served yet either: it lands with the
  // source check under the plan lock (CAN-8678, CAN-8569 part 3).
  expect(oneWindowChannelsFor(['planResolution', 'settings'])).not.toContain(
    'tracked-plans:update',
  );
  expect(
    oneWindowInvocationAllowed(
      'tracked-plans:update',
      [review],
      new Set(['planResolution', 'settings', 'send']),
    ),
  ).toBe(false);
  // The implementation send isn't served yet, under any capability: it
  // waits for the host's terminal rule (CAN-8704, CAN-8569 part 3).
  for (const text of ['Approved', 'Approved. Implement the plan.'])
    expect(
      oneWindowInvocationAllowed(
        'chat:command',
        start(text),
        new Set(['planResolution', 'send']),
      ),
    ).toBe(false);
  // Refused: another value, an extra or missing field, a stale-request guard left out.
  for (const [channel, args] of [
    // A dismissal is never this capability's patch, so the one-window wire
    // refuses it.
    ['chat:command', decide({}, { trackedPlanReviewStatus: 'dismissed' })],
    ['chat:command', decide({}, { planMode: true })],
    ['chat:command', decide({}, { title: 'x' })],
    ['chat:command', decide({ expectedPendingPlanExitRequestId: undefined })],
    ['chat:command', decide({ expectedPendingPlanExitRequestId: 7 })],
    ['chat:command', start('Approved, and delete everything')],
    ['chat:command', start('Approved', { userMessageId: 'other' })],
    ['chat:command', start('Approved', { revisionNumber: 0 })],
    ['chat:command', start('Approved', { startedAt: 'yesterday' })],
    ['chat:command', start('Approved', { outcome: 'completed' })],
    ['tracked-plans:update', [{ ...review, reviewStatus: 'dismissed' }]],
    ['tracked-plans:update', [{ ...review, content: '# Plan' }]],
    ['tracked-plans:update', [{ ...review, initiationSource: undefined }]],
    ['tracked-plans:update', [{ ...review, dismissedAt: review.approvedAt }]],
    ['tracked-plans:update', [{ ...review, approvedAt: 7 }]],
  ] as const)
    expect(oneWindowInvocationAllowed(channel, [...args])).toBe(false);
});

it('holds every one-window call that changes something to a field allowlist (CAN-7854)', () => {
  const readOnly = new Set<string>([
    ...ONE_WINDOW_CAPABILITY_CHANNELS.sidebar,
    ...ONE_WINDOW_CAPABILITY_CHANNELS.chats,
    ...ONE_WINDOW_CAPABILITY_CHANNELS.composer,
    ...ONE_WINDOW_CAPABILITY_CHANNELS.approvals,
    ...ONE_WINDOW_CAPABILITY_CHANNELS.pluginCatalog,
  ]);
  for (const channel of ONE_WINDOW_CONTROLLER_CHANNELS) {
    if (readOnly.has(channel)) continue;
    expect(
      channel === 'chat:command' ||
        ONE_WINDOW_REQUEST_FIELDS.has(channel) ||
        ONE_WINDOW_ORGANIZE_CHANNELS.has(channel) ||
        // Reads that name a path are held to their fields too (CAN-7777).
        ONE_WINDOW_CHANGES_CHANNELS.has(channel) ||
        // activityReads: each read held to its task's ids, pushes refused.
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.activityReads).has(
          channel,
        ) ||
        // pullRequestReads likewise (CAN-7778).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.pullRequestReads).has(
          channel,
        ) ||
        // A task's own shells, each held to its fields (CAN-7779).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.terminal).has(channel) ||
        // workflowRuns: each read held to its chat's ids and run id (CAN-8572).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.workflowRuns).has(
          channel,
        ) ||
        // workflowAgentTranscripts: the same ids and a safe agent id (CAN-9219).
        new Set<string>(
          ONE_WINDOW_CAPABILITY_CHANNELS.workflowAgentTranscripts,
        ).has(channel) ||
        // delegationReads: each read held to its delegation's ids (CAN-9185).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.delegationReads).has(
          channel,
        ) ||
        // delegationPages: each read its channel's own schema (CAN-9185).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.delegationPages).has(
          channel,
        ) ||
        // toolOutput: each read held to its tool result's ids (CAN-9186).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.toolOutput).has(
          channel,
        ) ||
        // chatVisuals: each read held to its tool result's ids (CAN-9383).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.chatVisuals).has(
          channel,
        ) ||
        // images: each read held to its block's ids (CAN-9186).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.images).has(channel) ||
        // backgroundOutput: each read held to its task's ids (CAN-8752).
        new Set<string>(ONE_WINDOW_CAPABILITY_CHANNELS.backgroundOutput).has(
          channel,
        ),
    ).toBe(true);
  }
  // Every allowlist names a channel on the list, so none is dead.
  for (const channel of ONE_WINDOW_REQUEST_FIELDS.keys()) {
    expect(oneWindowChannelAllowed(channel)).toBe(true);
  }
  // A call with no allowlist is refused even with no fields at all.
  expect(oneWindowInvocationAllowed('chat:queue-edit', [{}])).toBe(false);
  // Sends ride chat:command, which takes the session from the saved chat;
  // the older send takes it from its caller.
  expect(oneWindowChannelAllowed('chat:send-message')).toBe(false);
  // Approval answers carry the request, its chat and a decision with no
  // rule target: the host builds a session rule from the request (CAN-7865).
  const approval = {
    requestId: 'r',
    projectId: 'p',
    worktreeId: 'w',
    chatId: 'c',
  };
  for (const decision of [
    { behavior: 'allow', scope: 'once' },
    { behavior: 'allow', scope: 'session' },
    { behavior: 'deny', scope: 'once', message: 'No', stopTurn: true },
    { behavior: 'deny', scope: 'session' },
  ]) {
    expect(
      oneWindowInvocationAllowed('approval:respond', [
        { ...approval, decision, policyRevision: 3 },
      ]),
    ).toBe(true);
  }
  for (const request of [
    // A caller's rule target is never taken.
    {
      ...approval,
      decision: {
        behavior: 'allow',
        scope: 'session',
        target: { kind: 'tool', toolName: 'Bash' },
      },
    },
    // Project and global rules are this computer's to make.
    { ...approval, decision: { behavior: 'allow', scope: 'project' } },
    { ...approval, decision: { behavior: 'deny', scope: 'global' } },
    // An Allow carries no message or stop.
    {
      ...approval,
      decision: { behavior: 'allow', scope: 'once', message: 'Yes' },
    },
    { ...approval, decision: { behavior: 'maybe', scope: 'once' } },
    // An Allow names the revision of the card it answers, which the host
    // requires.
    { ...approval, decision: { behavior: 'allow', scope: 'once' } },
    {
      ...approval,
      decision: { behavior: 'allow', scope: 'once' },
      policyRevision: -1,
    },
    { ...approval, decision: { behavior: 'allow', scope: 'once' }, extra: 1 },
    { ...approval, chatId: 7, decision: { behavior: 'allow', scope: 'once' } },
    approval,
  ]) {
    expect(oneWindowInvocationAllowed('approval:respond', [request])).toBe(
      false,
    );
  }
  expect(
    oneWindowInvocationAllowed('approval:respond', [
      { ...approval, decision: { behavior: 'deny', scope: 'once' } },
    ]),
  ).toBe(true);
  // A dismissal is a Deny once and names only the request and its chat.
  expect(oneWindowInvocationAllowed('approval:dismiss', [approval])).toBe(true);
  expect(
    oneWindowInvocationAllowed('approval:dismiss', [
      { ...approval, decision: { behavior: 'deny', scope: 'once' } },
    ]),
  ).toBe(false);
  expect(oneWindowSendAllowed('approval:respond', [approval])).toBe(false);
  // Values are checked, not only names: plugin selections keep the hosted
  // shape, so no MCP credential routing, and a send's text is a string.
  const envelope = (command: Record<string, unknown>): unknown[] => [
    {
      schemaVersion: 1,
      commandId: 'c',
      projectId: 'p',
      worktreeId: 'w',
      command,
    },
  ];
  const selections = { collectionIds: [], skillRefs: [], pluginRefs: [] };
  // A settings patch sets Auto on or off and plugin selections in the
  // hosted shape, at least one, and nothing else (CAN-7868).
  const patchOf = (patch: unknown): unknown[] =>
    envelope({ type: 'chat.patch_tab_settings', tabId: 't', patch });
  for (const patch of [
    { modelSelectionMode: 'auto' },
    { modelSelectionMode: null },
    { pluginSelections: selections },
    { modelSelectionMode: 'auto', pluginSelections: selections },
    // Thinking and speed, one per patch (CAN-8142).
    { modelConfig: { thinkingLevel: 'high' } },
    { modelConfig: { speed: 'fast' } },
  ]) {
    expect(oneWindowInvocationAllowed('chat:command', patchOf(patch))).toBe(
      true,
    );
  }
  for (const patch of [
    {},
    null,
    [],
    'auto',
    { modelSelectionMode: 'manual' },
    { modelSelectionMode: true },
    { planMode: true },
    { planMode: 'on' },
    { modelConfig: { thinkingLevel: 'high', fastMode: true } },
    { modelSelectionMode: 'auto', planMode: true },
    { pluginSelections: { ...selections, mcpHttpAuthPreferences: [] } },
    { pluginSelections: { collectionIds: [] } },
    { customTitle: 'Renamed' },
  ]) {
    expect(oneWindowInvocationAllowed('chat:command', patchOf(patch))).toBe(
      false,
    );
  }
  // A patch names its tab with an ID.
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope({
        type: 'chat.patch_tab_settings',
        tabId: 7,
        patch: { modelSelectionMode: 'auto' },
      }),
    ),
  ).toBe(false);
  // It needs the `settings` capability, which older hosts don't announce;
  // so does a new chat's plugin selections, which a host serving new chats
  // but not settings has no reviewed handling for.
  const createWithSelections = envelope({
    type: 'chat.create_tab',
    tabId: 't',
    pluginSelections: selections,
  });
  const beforeSettings = new Set(['send', 'createChat']);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      patchOf({ modelSelectionMode: 'auto' }),
      beforeSettings,
    ),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      createWithSelections,
      beforeSettings,
    ),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      createWithSelections,
      new Set(['createChat', 'settings']),
    ),
  ).toBe(true);
  // Calls that change something are invokes; only reads may be sent.
  const send = envelope({
    type: 'chat.send_message',
    chatId: 'c',
    userMessageId: 'm',
    text: 'Hello',
  });
  expect(oneWindowInvocationAllowed('chat:command', send)).toBe(true);
  expect(oneWindowSendAllowed('chat:command', send)).toBe(false);
  const create = envelope({
    type: 'chat.create_tab',
    tabId: 't',
    model: 'm',
    planMode: true,
  });
  expect(oneWindowInvocationAllowed('chat:command', create)).toBe(true);
  expect(oneWindowSendAllowed('chat:command', create)).toBe(false);
  // Older hosts announcing only `send` allow send and Stop but refuse create.
  const sendOnlyCapabilities = new Set(['send']);
  expect(
    oneWindowInvocationAllowed('chat:command', send, sendOnlyCapabilities),
  ).toBe(true);
  expect(
    oneWindowInvocationAllowed('chat:command', create, sendOnlyCapabilities),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      create,
      new Set(['send', 'createChat']),
    ),
  ).toBe(true);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope({
        type: 'chat.create_tab',
        tabId: 't',
        deferredToolsAllowed: true,
      }),
    ),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope({ type: 'chat.create_tab', tabId: 't', planMode: 'yes' }),
    ),
  ).toBe(false);
  // A question's answer (CAN-7865) needs the answerQuestions capability; a
  // blocking one commits only while the pairing holds (CAN-7877). Its
  // dismissal stays off.
  const answerCommand = {
    type: 'chat.answer_question',
    chatId: 'c',
    questionId: 'q',
    answers: [{ question: 'Which?', selectedOptions: ['A'] }],
  };
  expect(
    oneWindowInvocationAllowed('chat:command', envelope(answerCommand)),
  ).toBe(true);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope(answerCommand),
      new Set(['answerQuestions']),
    ),
  ).toBe(true);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope(answerCommand),
      new Set(['send', 'createChat']),
    ),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope({ type: 'chat.dismiss_question', chatId: 'c', questionId: 'q' }),
    ),
  ).toBe(false);
  expect(oneWindowSendAllowed('chat:set-interest', [])).toBe(true);
  // A model change (CAN-7868): every required field an ID, each optional
  // one left out or of its type, and no other field. A confirmation is
  // exactly `true`, so a `false` can't look like one.
  const modelChange = {
    projectId: 'p',
    worktreeId: 'w',
    chatId: 'c',
    model: 'm',
  };
  for (const request of [
    modelChange,
    { ...modelChange, executionHarness: 'codex' },
    { ...modelChange, providerSwitchConfirmed: true },
    { ...modelChange, executionHarness: undefined },
  ]) {
    expect(oneWindowInvocationAllowed('chat:model-change', [request])).toBe(
      true,
    );
  }
  const withoutChat = { projectId: 'p', worktreeId: 'w', model: 'm' };
  const withoutModel = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
  for (const request of [
    // A missing required ID.
    withoutChat,
    withoutModel,
    // Wrong types.
    { ...modelChange, chatId: 7 },
    { ...modelChange, model: { id: 'm' } },
    { ...modelChange, executionHarness: 7 },
    { ...modelChange, providerSwitchConfirmed: false },
    { ...modelChange, providerSwitchConfirmed: 'true' },
    { ...modelChange, chatId: 'c'.repeat(10_000) },
    // Unknown fields, the harness lock and a notice included.
    { ...modelChange, lockedHarness: 'claude' },
    { ...modelChange, lockedProvider: 'claude' },
    { ...modelChange, notice: {} },
    { ...modelChange, toString: 'x' },
  ]) {
    expect(oneWindowInvocationAllowed('chat:model-change', [request])).toBe(
      false,
    );
  }
  // One request object, and only from a host that serves settings.
  expect(
    oneWindowInvocationAllowed('chat:model-change', [modelChange, {}]),
  ).toBe(false);
  expect(oneWindowInvocationAllowed('chat:model-change', [])).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:model-change',
      [modelChange],
      new Set(['send', 'createChat']),
    ),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:model-change',
      [modelChange],
      new Set(['settings']),
    ),
  ).toBe(true);
  // Stop names the exact turn; a plain Stop ends whatever turn runs.
  const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
  expect(oneWindowInvocationAllowed('chat:cancel', [scope])).toBe(false);
  expect(
    oneWindowInvocationAllowed('chat:cancel', [
      { ...scope, expectedUserMessageId: 'm' },
    ]),
  ).toBe(true);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope({
        type: 'chat.patch_tab_settings',
        tabId: 't',
        patch: {
          pluginSelections: { ...selections, mcpHttpAuthPreferences: {} },
        },
      }),
    ),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed(
      'chat:command',
      envelope({
        type: 'chat.send_message',
        chatId: 'c',
        userMessageId: 'm',
        text: { nested: true },
      }),
    ),
  ).toBe(false);
  expect(
    oneWindowInvocationAllowed('chat:model-change', [
      { projectId: 'p', worktreeId: 'w', chatId: 'c', model: 'm', notice: {} },
    ]),
  ).toBe(false);
});

it('allows only channels that the host explicitly tunnels', () => {
  for (const channel of [
    ...MOBILE_CONTROLLER_CHANNELS,
    ...BROWSER_CONTROLLER_CHANNELS,
    ...HOSTED_CONTROLLER_CHANNELS,
    ...ONE_WINDOW_CONTROLLER_CHANNELS,
  ]) {
    expect(getRemoteChannelDisposition(channel)).toBe('tunnel');
  }
});

it('accepts canonical keys, MACs and delegation signatures only', () => {
  const delegation = {
    rootPublicKey: key,
    sessionPublicKey: key,
    expiresAt: 1,
    signature: Buffer.alloc(64).toString('base64url'),
  };
  expect(HostedDelegationSchema.parse(delegation)).toEqual(delegation);
  for (const field of ['rootPublicKey', 'sessionPublicKey', 'signature']) {
    for (const invalid of [
      '=',
      key + '=',
      key.slice(1),
      key.slice(0, -1) + 'B',
    ]) {
      expect(
        HostedDelegationSchema.safeParse({ ...delegation, [field]: invalid })
          .success,
      ).toBe(false);
    }
  }
  for (const expiresAt of [0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(
      HostedDelegationSchema.safeParse({ ...delegation, expiresAt }).success,
    ).toBe(false);
  }
  expect(
    PairRequestParamsSchema.safeParse({
      name: 'Phone',
      platform: 'linux',
      proof: key,
    }).success,
  ).toBe(true);
  expect(
    PairRequestParamsSchema.safeParse({
      name: 'Phone',
      platform: 'linux',
      proof: key.slice(0, -1) + 'B',
    }).success,
  ).toBe(false);
});

it('pins canonical delegation signing bytes and pairing MAC domain separation', () => {
  // label || 00000020 || 32 zero key bytes || 0000018bcfe56800 (1700000000000).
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
  const proof = createHmac('sha256', Buffer.alloc(32))
    .update(PAIR_PROOF_LABEL)
    .update(Buffer.alloc(32))
    .digest('base64url');
  expect(decodeCanonicalBase64url(proof, 32)?.byteLength).toBe(32);
});

it('keeps pairing secrets in a canonical fragment and rejects ambiguous inputs', () => {
  expect(buildPairingLink('https://example.com', deviceId, key)).toBe(
    `https://example.com/portal/pair#device=${deviceId}&secret=${key}`,
  );
  expect(parsePairingFragment(`#device=${deviceId}&secret=${key}`)).toEqual({
    deviceId,
    secret: key,
  });
  for (const hash of [
    '',
    '#code=123456',
    `#device=${deviceId}`,
    `#secret=${key}`,
    `#device=${deviceId}&secret=${key}&secret=${key}`,
    `#device=${deviceId}&secret=${key}=`,
    `#device=${deviceId}&secret=${key}&code=1`,
    `#device=${deviceId}&secret=${key.slice(0, -1)}B`,
  ]) {
    expect(parsePairingFragment(hash)).toBeNull();
  }
  expect(() =>
    buildPairingLink('https://user@example.com', deviceId, key),
  ).toThrow();
  expect(() => buildPairingLink('http://example.com', deviceId, key)).toThrow();
});

it("reads a chat's workflow agent's transcript only under its own capability, by ids alone (CAN-9219)", () => {
  const channel = 'activity:read-chat-workflow-agent-transcript';
  expect([...oneWindowChannelsFor(['workflowAgentTranscripts'])]).toEqual([
    channel,
  ]);
  // A host announcing only workflowRuns serves no agent transcript.
  const runsOnly = new Set(
    ONE_WINDOW_CAPABILITIES.filter(
      (name) => name !== 'workflowAgentTranscripts',
    ),
  );
  const read = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    runId: 'wf_9219-run',
    agentId: 'agent-7_b',
  };
  expect(oneWindowInvocationAllowed(channel, [read])).toBe(true);
  expect(oneWindowInvocationAllowed(channel, [read], runsOnly)).toBe(false);
  expect(oneWindowSendAllowed(channel, [read])).toBe(false);
  const refused: unknown[][] = [
    [],
    [read, read],
    [
      {
        ...read,
        transcriptDir:
          '/Users/demo/.claude/projects/shop/s/subagents/workflows/wf_9219-run',
      },
    ],
    [
      {
        projectId: 'shop',
        worktreeId: 'release',
        chatId: 'chat-1',
        runId: 'wf_9219-run',
      },
    ],
    [{ ...read, agentId: '../agent-1' }],
    [{ ...read, agentId: 'agent/1' }],
    [{ ...read, agentId: '' }],
    [{ ...read, agentId: 'a'.repeat(129) }],
    [{ ...read, agentId: 7 }],
    [{ ...read, runId: 'task-1' }],
    [{ ...read, chatId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:chat-1' }],
    [{ ...read, projectId: 'app-advisor' }],
  ];
  for (const args of refused)
    expect(oneWindowInvocationAllowed(channel, args)).toBe(false);
});

it("reads a chat's workflow run only under its own capability, by ids alone (CAN-8572)", () => {
  expect([...oneWindowChannelsFor(['workflowRuns'])]).toEqual([
    'activity:read-chat-workflow-run',
  ]);
  // The path-based read and a run agent's transcript stay off.
  expect(oneWindowChannelAllowed('activity:read-workflow-run')).toBe(false);
  expect(
    oneWindowChannelAllowed('activity:read-workflow-agent-transcript'),
  ).toBe(false);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'workflowRuns'),
  );
  const read = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    runId: 'wf_8572-run',
  };
  expect(
    oneWindowInvocationAllowed('activity:read-chat-workflow-run', [read]),
  ).toBe(true);
  expect(
    oneWindowInvocationAllowed(
      'activity:read-chat-workflow-run',
      [read],
      older,
    ),
  ).toBe(false);
  expect(oneWindowSendAllowed('activity:read-chat-workflow-run', [read])).toBe(
    false,
  );
  const refused: unknown[][] = [
    [],
    [read, read],
    [
      {
        ...read,
        transcriptDir:
          '/Users/demo/.claude/projects/shop/s/subagents/workflows/wf_8572-run',
      },
    ],
    [{ projectId: 'shop', worktreeId: 'release', runId: 'wf_8572-run' }],
    [{ ...read, runId: 'task-1' }],
    [{ ...read, runId: 'wf_../x' }],
    [{ ...read, chatId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:chat-1' }],
    [{ ...read, projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' }],
    [{ ...read, projectId: 'app-advisor' }],
  ];
  for (const args of refused)
    expect(
      oneWindowInvocationAllowed('activity:read-chat-workflow-run', args),
    ).toBe(false);
});

it("reads a background process's output only under its own capability, by its task's ids alone (CAN-8752)", () => {
  const channel = 'activity:read-task-output';
  expect([...oneWindowChannelsFor(['backgroundOutput'])]).toEqual([channel]);
  // The reads that name a path, the polling, the push and Stop stay off
  // (CAN-8580).
  for (const off of [
    'activity:read-full-output',
    'activity:start-output-polling',
    'activity:stop-output-polling',
    'activity:stop-bg-process',
    'activity:bg-process-output',
  ])
    expect(oneWindowChannelAllowed(off)).toBe(false);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'backgroundOutput'),
  );
  const read = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    taskId: 'toolu_01AbC.task-2',
  };
  for (const args of [
    [read],
    [{ ...read, fromOffset: 4096 }],
    // With the output file the offset came from (CAN-9783).
    [{ ...read, fromOffset: 4096, generation: '0123456789abcdef' }],
  ])
    expect(oneWindowInvocationAllowed(channel, args)).toBe(true);
  expect(oneWindowInvocationAllowed(channel, [read], older)).toBe(false);
  expect(oneWindowSendAllowed(channel, [read])).toBe(false);
  const refused: unknown[][] = [
    [],
    [read, read],
    [{ ...read, outputFile: '/private/tmp/claude/tasks/task-2.output' }],
    [{ projectId: 'shop', worktreeId: 'release', taskId: 'task-2' }],
    [{ ...read, taskId: '../task-2' }],
    [{ ...read, taskId: '.hidden' }],
    [{ ...read, taskId: 'x'.repeat(129) }],
    [{ ...read, fromOffset: -1 }],
    [{ ...read, fromOffset: 1.5 }],
    [{ ...read, fromOffset: '0' }],
    [{ ...read, generation: '0123456789ABCDEF' }],
    [{ ...read, generation: '0123456789abcde' }],
    [{ ...read, generation: 42 }],
    [{ ...read, chatId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:chat-1' }],
    [{ ...read, projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:shop' }],
    [{ ...read, projectId: 'app-advisor' }],
  ];
  for (const args of refused)
    expect(oneWindowInvocationAllowed(channel, args)).toBe(false);
});

it("reads a delegated agent's transcript only under its own capability, by ids alone (CAN-9185)", () => {
  expect([...oneWindowChannelsFor(['delegationReads'])]).toEqual([
    'managed-delegation:transcript-page',
    'managed-delegation:transcript',
  ]);
  // Stopping, messaging and the delegate's changes stay off.
  for (const channel of [
    'managed-delegation:stop',
    'managed-delegation:stop-all',
    'managed-delegation:message',
    'managed-delegation:changes',
  ])
    expect(oneWindowChannelAllowed(channel)).toBe(false);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'delegationReads'),
  );
  const read = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    delegationId: 'del-1',
    runGeneration: 2,
  };
  const page = { ...read, beforeSequence: 40, limit: 100, sinceRevision: 3 };
  // A page that names no run reads the latest.
  const latestPage = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    delegationId: 'del-1',
  };
  for (const [channel, args] of [
    ['managed-delegation:transcript', [read]],
    ['managed-delegation:transcript-page', [read]],
    ['managed-delegation:transcript-page', [page]],
    ['managed-delegation:transcript-page', [latestPage]],
  ] as const) {
    expect(oneWindowInvocationAllowed(channel, [...args])).toBe(true);
    expect(oneWindowInvocationAllowed(channel, [...args], older)).toBe(false);
    expect(oneWindowSendAllowed(channel, [...args])).toBe(false);
  }
  const refused: [string, unknown[]][] = [
    ['managed-delegation:transcript', []],
    ['managed-delegation:transcript', [read, read]],
    // No archived or standalone chat's transcript crosses.
    [
      'managed-delegation:transcript',
      [{ ...read, archivedContainerId: 'a-1' }],
    ],
    ['managed-delegation:transcript', [{ ...read, standaloneHistory: true }]],
    // The snapshot names its run; paging fields belong to pages.
    ['managed-delegation:transcript', [latestPage]],
    ['managed-delegation:transcript', [{ ...read, limit: 10 }]],
    ['managed-delegation:transcript-page', [{ ...page, limit: 101 }]],
    ['managed-delegation:transcript-page', [{ ...page, limit: 0 }]],
    ['managed-delegation:transcript-page', [{ ...page, beforeSequence: -1 }]],
    ['managed-delegation:transcript-page', [{ ...page, sinceRevision: 1.5 }]],
    ['managed-delegation:transcript-page', [{ ...read, runGeneration: 0 }]],
    ['managed-delegation:transcript-page', [{ ...read, extra: true }]],
    // Only that computer's own ids, never another's or a Bot's home.
    [
      'managed-delegation:transcript-page',
      [{ ...read, delegationId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:del-1' }],
    ],
    [
      'managed-delegation:transcript',
      [{ ...read, chatId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:chat-1' }],
    ],
    ['managed-delegation:transcript', [{ ...read, projectId: 'app-advisor' }]],
    [
      'managed-delegation:transcript',
      [
        {
          projectId: 'shop',
          worktreeId: 'release',
          delegationId: 'del-1',
          runGeneration: 2,
        },
      ],
    ],
  ];
  for (const [channel, args] of refused)
    expect(oneWindowInvocationAllowed(channel, args)).toBe(false);
});

it("reads a delegated agent's child pages only under their own capability, as that computer's own bounded reads (CAN-9185)", () => {
  expect([...oneWindowChannelsFor(['delegationPages'])]).toEqual([
    'chat:read-delegation-page',
    'chat:read-delegation-content',
    'chat:read-delegation-blocks',
  ]);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'delegationPages'),
  );
  const scope = { projectId: 'shop', worktreeId: 'release', chatId: 'chat-1' };
  const target = {
    kind: 'delegation',
    chatId: 'chat-1',
    delegationId: 'del-1',
    runGeneration: 2,
  };
  const page = { ...scope, target };
  const content = {
    ...page,
    messageId: 'message-1',
    blockOrdinal: 0,
    field: 'output',
    fieldSource: 'logical',
    offset: 0,
    limit: 4096,
  };
  const blocks = { ...page, messageId: 'message-1', limit: 16 };
  const allowed: [string, unknown][] = [
    ['chat:read-delegation-page', page],
    ['chat:read-delegation-page', { ...page, cursor: 'c-1' }],
    ['chat:read-delegation-content', content],
    ['chat:read-delegation-blocks', blocks],
    ['chat:read-delegation-blocks', { ...blocks, firstBlockOrdinal: 4 }],
  ];
  for (const [channel, read] of allowed) {
    expect(oneWindowInvocationAllowed(channel, [read])).toBe(true);
    expect(oneWindowInvocationAllowed(channel, [read], older)).toBe(false);
    expect(oneWindowSendAllowed(channel, [read])).toBe(false);
  }
  const qualified = (id: string): string =>
    `computer-Mb8kQz3Vh2xN0pRt5LwY7a:${id}`;
  const sealed = {
    projectId: 'pipeline-editor',
    worktreeId: 'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
  };
  const refused: [string, unknown[]][] = [
    ['chat:read-delegation-page', []],
    ['chat:read-delegation-page', [page, page]],
    // No archived chat's delegate crosses.
    [
      'chat:read-delegation-page',
      [{ ...page, archivedContainerId: 'release' }],
    ],
    // Only that computer's own task, chat, delegation and child row.
    ['chat:read-delegation-page', [{ ...page, projectId: 'app-advisor' }]],
    ['chat:read-delegation-page', [{ ...page, ...sealed }]],
    [
      'chat:read-delegation-page',
      [
        {
          ...page,
          chatId: qualified('chat-1'),
          target: { ...target, chatId: qualified('chat-1') },
        },
      ],
    ],
    [
      'chat:read-delegation-page',
      [{ ...page, target: { ...target, delegationId: qualified('del-1') } }],
    ],
    [
      'chat:read-delegation-content',
      [{ ...content, messageId: qualified('message-1') }],
    ],
    // Each channel's own schema: its target is the chat's, its fields its own.
    [
      'chat:read-delegation-page',
      [{ ...page, target: { ...target, chatId: 'chat-2' } }],
    ],
    [
      'chat:read-delegation-page',
      [{ ...page, target: { kind: 'primary', chatId: 'chat-1' } }],
    ],
    ['chat:read-delegation-page', [{ ...page, messageId: 'message-1' }]],
    ['chat:read-delegation-content', [{ ...content, limit: 65_537 }]],
    ['chat:read-delegation-content', [{ ...content, fieldSource: 'stored' }]],
    ['chat:read-delegation-blocks', [{ ...blocks, limit: 0 }]],
    [
      'chat:read-delegation-blocks',
      [{ ...blocks, cursor: 'c-1', firstBlockOrdinal: 4 }],
    ],
    ['chat:read-delegation-blocks', [{ ...blocks, projection: 'full' }]],
  ];
  for (const [channel, args] of refused)
    expect(oneWindowInvocationAllowed(channel, args)).toBe(false);
});

it("reads a tool result's full output only under its own capability, by ids and its reference (CAN-9186)", () => {
  expect([...oneWindowChannelsFor(['toolOutput'])].sort()).toEqual([
    'chat:cancel-tool-output',
    'chat:read-tool-output',
  ]);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'toolOutput'),
  );
  const read = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    messageId: 'message-1',
    toolUseId: 'tool-1',
    requestId: 'request-1',
    reference: {
      version: 1,
      artifactId: `sha256-v1-${'a'.repeat(64)}`,
      byteLength: 100_000,
      sha256: 'a'.repeat(64),
      encoding: 'utf-8',
      mediaType: 'text/plain',
    },
    offset: 0,
    limit: 65536,
  };
  expect(oneWindowInvocationAllowed('chat:read-tool-output', [read])).toBe(
    true,
  );
  expect(
    oneWindowInvocationAllowed('chat:cancel-tool-output', [
      { requestId: 'request-1' },
    ]),
  ).toBe(true);
  for (const [channel, args] of [
    ['chat:read-tool-output', [read]],
    ['chat:cancel-tool-output', [{ requestId: 'request-1' }]],
  ] as const) {
    expect(oneWindowInvocationAllowed(channel, args, older)).toBe(false);
    expect(oneWindowSendAllowed(channel, args)).toBe(false);
  }
  const refused: unknown[][] = [
    [],
    [read, read],
    // Archived and standalone history stay off.
    [{ ...read, archivedContainerId: 'archive-1' }],
    [{ ...read, standaloneHistory: true }],
    [{ ...read, path: '/Users/demo/.canopy/output.txt' }],
    [{ ...read, reference: 'sha256-v1-a' }],
    // A reference or page range the host would refuse is refused here too.
    [{ ...read, reference: { ...read.reference, path: '/Users/demo/out' } }],
    [{ ...read, reference: { version: 1, artifactId: 'sha256-v1-a' } }],
    [{ ...read, offset: -1 }],
    [{ ...read, offset: 1.5 }],
    [{ ...read, limit: 3 }],
    [{ ...read, limit: 65_537 }],
    [{ ...read, limit: '65536' }],
    [{ ...read, messageId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:message-1' }],
    [{ ...read, chatId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:chat-1' }],
    [{ ...read, projectId: 'app-advisor' }],
    [{ projectId: 'shop', worktreeId: 'release', chatId: 'chat-1' }],
    // A workflow assistant's sealed scope, current or legacy, isn't a task.
    [
      {
        ...read,
        projectId: 'pipeline-editor',
        worktreeId: 'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
      },
    ],
    [
      {
        ...read,
        projectId: 'pipeline-editor',
        worktreeId: 'wf-legacy-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
      },
    ],
    [
      {
        ...read,
        projectId: 'pipeline-editor',
        worktreeId: 'wf-legacy-quarantine-v1',
      },
    ],
  ];
  for (const args of refused)
    expect(oneWindowInvocationAllowed('chat:read-tool-output', args)).toBe(
      false,
    );
  // A real project named like the sentinel, with its own worktree, reads.
  expect(
    oneWindowInvocationAllowed('chat:read-tool-output', [
      { ...read, projectId: 'pipeline-editor' },
    ]),
  ).toBe(true);
  expect(
    oneWindowInvocationAllowed('chat:cancel-tool-output', [
      { requestId: 'request-1', chatId: 'chat-1' },
    ]),
  ).toBe(false);
});

it("reads a tool result's visual only under its own capability, by ids and its reference (CAN-9383)", () => {
  expect([...oneWindowChannelsFor(['chatVisuals'])]).toEqual([
    'chat:read-visual',
  ]);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'chatVisuals'),
  );
  const read = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    messageId: 'message-1',
    toolUseId: 'tool-1',
    reference: {
      version: 1,
      visualId: 'vis_0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
      artifactId: `sha256-v1-${'b'.repeat(64)}`,
      byteLength: 4096,
      sha256: 'b'.repeat(64),
      mediaType: 'text/html',
      title: 'Latency by region',
      maxHeight: 480,
      heights: [[720, 360]],
    },
    offset: 0,
    limit: 1_048_576,
  };
  expect(oneWindowInvocationAllowed('chat:read-visual', [read])).toBe(true);
  // A host that didn't announce it isn't asked, and it's never a send.
  expect(oneWindowInvocationAllowed('chat:read-visual', [read], older)).toBe(
    false,
  );
  expect(oneWindowSendAllowed('chat:read-visual', [read])).toBe(false);
  const refused: unknown[][] = [
    [],
    [read, read],
    // Archived and standalone history stay off.
    [{ ...read, archivedContainerId: 'archive-1' }],
    [{ ...read, standaloneHistory: true }],
    [{ ...read, path: '/Users/demo/.canopy/visual.html' }],
    // A reference or range the host would refuse is refused here too.
    [{ ...read, reference: { ...read.reference, path: '/Users/demo/v' } }],
    [{ ...read, reference: { ...read.reference, mediaType: 'image/svg' } }],
    [{ ...read, reference: { ...read.reference, visualId: '../v' } }],
    // An artifact id its digest doesn't name, or a range past the visual.
    [{ ...read, reference: { ...read.reference, artifactId: 'sha256-v1-c' } }],
    [{ ...read, offset: 4097 }],
    [{ ...read, offset: -1 }],
    [{ ...read, limit: 0 }],
    [{ ...read, limit: 1_048_577 }],
    [{ ...read, toolUseId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:tool-1' }],
    [{ ...read, projectId: 'app-advisor' }],
    // A workflow assistant's sealed scope isn't a task (CAN-9469).
    [
      {
        ...read,
        projectId: 'pipeline-editor',
        worktreeId: 'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
      },
    ],
  ];
  for (const args of refused)
    expect(oneWindowInvocationAllowed('chat:read-visual', args)).toBe(false);
});

it('lets a chat on another computer open only a receipt that names the same item on every computer, and fails closed (CAN-9383)', () => {
  const portable: unknown[] = [
    { kind: 'shared_skill', skillId: 'skill-1' },
    { kind: 'shared_agent', agentId: 'agent-1' },
    {
      kind: 'pipeline_editor',
      pipelineId: 'release-notes',
      source: 'shared',
      sharedRemoteId: 'remote-1',
    },
    {
      kind: 'capability_entry',
      entry: {
        type: 'marketplace-plugin',
        marketplaceId: 'team',
        pluginName: 'lint',
      },
    },
    { kind: 'external_url', url: 'https://example.com/guide' },
  ];
  for (const target of portable)
    expect([target, isPortableAgentArtifactTarget(target)]).toEqual([
      target,
      true,
    ]);
  const local: unknown[] = [
    // The computer the chat ran on: its own skills, workflows, chats and runs.
    { kind: 'installed_skill', sourceId: 'local', skillName: 'deploy' },
    { kind: 'pipeline_editor', pipelineId: 'release-notes', source: 'user' },
    // A workflow saved on that computer, even one carrying a shared id.
    {
      kind: 'pipeline_editor',
      pipelineId: 'release-notes',
      source: 'user',
      sharedRemoteId: 'remote-1',
    },
    { kind: 'pipeline_editor', pipelineId: 'release-notes', source: 'shared' },
    { kind: 'worktree_chat', projectId: 'shop', worktreeId: 'release' },
    {
      kind: 'pipeline_execution',
      executionId: 'run-1',
      projectId: 'shop',
      worktreeId: 'release',
    },
    { kind: 'automation_editor', activityId: 'nightly' },
    { kind: 'agent_editor', agentId: 'agent-1' },
    // Links that aren't plain https.
    { kind: 'external_url', url: 'http://example.com/guide' },
    { kind: 'external_url', url: 'javascript:alert(1)' },
    { kind: 'external_url', url: 'https://user:pw@example.com/' },
    // A link to a loopback host would open this computer, not that one.
    { kind: 'external_url', url: 'https://localhost/admin' },
    { kind: 'external_url', url: 'https://app.localhost/' },
    { kind: 'external_url', url: 'https://127.0.0.1:8443/' },
    { kind: 'external_url', url: 'https://127.5.6.7/' },
    { kind: 'external_url', url: 'https://[::1]/' },
    { kind: 'external_url', url: 'https://0.0.0.0/' },
    { kind: 'external_url', url: 'https://[::]/' },
    { kind: 'external_url', url: 'https://127.1/' },
    // A fully qualified name (trailing dot) is still loopback.
    { kind: 'external_url', url: 'https://localhost./' },
    { kind: 'external_url', url: 'https://dev.localhost./' },
    { kind: 'external_url', url: 'https://[::ffff:127.0.0.1]/' },
    // Unknown or malformed.
    { kind: 'capability_entry', entry: { type: 'unknown-entry', key: 'x' } },
    // A type naming an inherited property is no entry, and doesn't throw.
    { kind: 'capability_entry', entry: { type: 'toString' } },
    { kind: 'capability_entry', entry: { type: 'constructor' } },
    { kind: 'shell_command', command: 'rm -rf /' },
    { kind: 'shared_skill' },
    'shared_skill',
    null,
  ];
  for (const target of local)
    expect([target, isPortableAgentArtifactTarget(target)]).toEqual([
      target,
      false,
    ]);
});

it("drops a paired computer's receipt whose enum fields aren't strings, without throwing (CAN-9383)", () => {
  // Valid JSON from the wire: an object whose toString is null throws when
  // coerced to a string.
  const notAString = '{"toString":null}';
  const receipts: unknown = JSON.parse(`[
    {
      "version": 1, "kind": "automation_run", "operation": "run",
      "dedupeKey": "canopy:automation_run:run:run-1",
      "createdAt": "2026-12-07T10:00:00.000Z",
      "activityId": "nightly", "runId": "run-1", "name": "Nightly",
      "scheduledFor": "2026-12-07T10:00:00.000Z",
      "startedAt": "2026-12-07T10:00:00.000Z",
      "status": ${notAString}, "trigger": "manual",
      "navigationTarget": { "kind": "automation_editor", "activityId": "nightly", "section": "runs", "runId": "run-1" }
    },
    {
      "version": 1, "kind": "automation_run", "operation": "run",
      "dedupeKey": "canopy:automation_run:run:run-2",
      "createdAt": "2026-12-07T10:00:00.000Z",
      "activityId": "nightly", "runId": "run-2", "name": "Nightly",
      "scheduledFor": "2026-12-07T10:00:00.000Z",
      "startedAt": "2026-12-07T10:00:00.000Z",
      "status": "running", "trigger": ${notAString},
      "navigationTarget": { "kind": "automation_editor", "activityId": "nightly", "section": "runs", "runId": "run-2" }
    },
    {
      "version": 1, "kind": "capability_reference", "operation": "found",
      "dedupeKey": "canopy:capability_reference:skill:deploy-check",
      "createdAt": "2026-12-07T10:00:00.000Z",
      "itemKind": "skill", "name": "Deploy check", "source": "installed",
      "sourceId": "local", "sourceLabel": "Local", "state": ${notAString},
      "relation": "found",
      "navigationTarget": { "kind": "installed_skill", "sourceId": "local", "skillName": "deploy-check" }
    }
  ]`);
  expect(() => serializeAgentArtifactReceipts(receipts)).not.toThrow();
  expect(serializeAgentArtifactReceipts(receipts)).toEqual([]);
});

it("reads a chat's saved image only under its own capability, by ids alone (CAN-9186)", () => {
  expect([...oneWindowChannelsFor(['images'])]).toEqual([
    'chat:read-image-block',
  ]);
  const older = new Set(
    ONE_WINDOW_CAPABILITIES.filter((name) => name !== 'images'),
  );
  const read = {
    projectId: 'shop',
    worktreeId: 'release',
    chatId: 'chat-1',
    messageId: 'message-1',
    blockOrdinal: 0,
  };
  expect(oneWindowInvocationAllowed('chat:read-image-block', [read])).toBe(
    true,
  );
  expect(
    oneWindowInvocationAllowed('chat:read-image-block', [read], older),
  ).toBe(false);
  expect(oneWindowSendAllowed('chat:read-image-block', [read])).toBe(false);
  const refused: unknown[][] = [
    [],
    [read, read],
    [{ ...read, path: '/Users/demo/.codex/generated_images/a.png' }],
    [{ ...read, blockOrdinal: -1 }],
    [{ ...read, blockOrdinal: 1.5 }],
    [{ ...read, blockOrdinal: '0' }],
    [{ ...read, messageId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:message-1' }],
    [{ ...read, chatId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:chat-1' }],
    [{ ...read, projectId: 'app-advisor' }],
    [{ projectId: 'shop', worktreeId: 'release', chatId: 'chat-1' }],
    // A workflow assistant's sealed scope isn't a task (CAN-9469).
    [
      {
        ...read,
        projectId: 'pipeline-editor',
        worktreeId: 'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
      },
    ],
  ];
  for (const args of refused)
    expect(oneWindowInvocationAllowed('chat:read-image-block', args)).toBe(
      false,
    );
});

// Protocol 34 retired these unused channels (CAN-8398): no catalog lists
// them, so main registers no handler and a host refuses them as it does any
// unclassified channel. No controller ever asked for one.
it('refuses the channels protocol 34 retired, which no catalog or controller names', () => {
  expect(REMOTE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(34);
  const controllers = new Set<string>([
    ...BROWSER_CONTROLLER_CHANNELS,
    ...HOSTED_CONTROLLER_CHANNELS,
    ...MOBILE_CONTROLLER_CHANNELS,
    ...ONE_WINDOW_CONTROLLER_CHANNELS,
  ]);
  for (const channel of [
    'code-review:register',
    'copilot-connection:usage',
    'local-memory:restore-snapshot',
    'preferences:import-claude-memory',
    'workspace:resolve-reference-repo-warning',
    'org-projects:convert-workspace',
    'org-projects:move-back-to-personal',
    'foreign-activity:stop',
    'canopy-json:read',
    'bundles:load-index',
    'bundles:load-bundle',
    'bundles:save-bundle',
    'bundles:delete-bundle',
    'chat:destroy-session',
    'chat:deferred-tools-reload-begin',
    'chat:deferred-tools-reload-finish',
    'standalone-chat:read-summary',
    'standalone-chat:load-workspace',
    'standalone-chat:export-project',
    'standalone-chat:import-project',
    // M1: the renderer saves the hint through preferences:save instead.
    'telemetry-sharing:dismiss-opt-in-hint',
  ]) {
    expect(getRemoteChannelDispositions().has(channel)).toBe(false);
    expect(getRemoteChannelDisposition(channel)).toBe('blocked');
    expect(controllers.has(channel)).toBe(false);
  }
});
