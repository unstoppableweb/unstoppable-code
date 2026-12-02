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
        ONE_WINDOW_ORGANIZE_CHANNELS.has(channel),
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
