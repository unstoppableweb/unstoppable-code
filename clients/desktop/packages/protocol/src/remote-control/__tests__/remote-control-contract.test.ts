import { createHmac } from 'node:crypto';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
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
  // Its writes, a plan's own read and output reads stay off the list.
  for (const channel of [
    'worktree-summary:refresh',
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
