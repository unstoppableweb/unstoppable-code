// The web core saves a cloud project's settings as the REST PATCH does
// (CAN-6114): `core.workspace.update` takes the host fields,
// `core.workspace.cowork.update` the description, default model and start
// page, `core.workspace.instructions.update` the default agent instructions
// and `core.workspace.plugins.update` the default plugins, each through the
// REST route's own parser and refusal mapping.
jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The REST route's refusal mapping brings auth.
jest.mock('@/lib/auth', () => ({}));

import { MAX_DEFAULT_AGENT_INSTRUCTIONS_LENGTH } from '@canopy/protocol';
import {
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS,
  CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_SCHEMA_REVISIONS } from '@/lib/web-core/manifest';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CloudMcpAccountRefError,
  CloudMcpAccountUnusableError,
  CloudWorkspaceDefaultsConflictError,
  CloudWorkspaceDefaultsLimitError,
} from '@/lib/cloud/cloud-errors';
import { cloudWorktreeCombining } from '@/lib/cloud/cloud-worktree-errors';
import { CloudInvalidModelError } from '@/lib/cloud/cloud-service';
import { CloudModelLockedError } from '@/lib/cloud/model-library-error';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import {
  DEFAULT_DEPS,
  updateWebCoreCoworkSettings,
  updateWebCoreInstructions,
  updateWebCorePlugins,
  updateWebCoreWorkspace,
  type WebCoreWorkspaceCommandDeps,
  type WebCoreWorkspaceUpdateResult,
} from '../workspace-commands';
import { webCoreTestSession } from './outcome';

const SESSION = webCoreTestSession(7);
const PROJECT = '00000000-0000-4000-8000-0000000000a2';

const project: WebCoreWorkspaceUpdateResult = {
  workspaceId: PROJECT,
  name: 'Notes',
  kind: 'cowork',
  repositorySources: [],
  settings: {},
  revision: 3,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-11T00:00:00.000Z',
};

function setup(
  write: () => Promise<{ readonly warnings?: readonly string[] }>,
) {
  const updateWorkspace = jest.fn(write);
  const withIdempotency = jest.fn(
    async (
      _session: unknown,
      operation: { readonly result: { parse: (value: unknown) => unknown } },
      _key: unknown,
      _params: unknown,
      run: () => Promise<unknown>,
    ) => operation.result.parse(await run()),
  );
  const deps = {
    ...DEFAULT_DEPS,
    updateWorkspace,
    readWorkspace: async () => project,
    readDefaultPluginSelectionsRevision: async () => 0,
    withIdempotency,
  } as unknown as WebCoreWorkspaceCommandDeps;
  const writes = () =>
    updateWorkspace.mock.calls as unknown as Parameters<
      WebCoreWorkspaceCommandDeps['updateWorkspace']
    >[];
  return { deps, writes, withIdempotency };
}

const meta = (key: string) => ({ idempotencyKey: key });

describe('core.workspace.update takes the REST save host fields (CAN-6114)', () => {
  it('passes host mode, ports and egress hosts as the REST parser reads them, with the session user', async () => {
    const { deps, writes } = setup(async () => ({}));
    const result = await updateWebCoreWorkspace(
      SESSION,
      {
        workspaceId: PROJECT,
        patch: {
          hostModeEnabled: true,
          hostPorts: [3000, 3000, 8080],
          egressAllowedHosts: [' API.Example.com ', 'api.example.com'],
        },
        _meta: meta('host'),
      },
      deps,
    );
    expect(writes()).toEqual([
      [
        SESSION.user,
        PROJECT,
        {
          hostModeEnabled: true,
          hostPorts: [3000, 8080],
          egressAllowedHosts: ['api.example.com'],
        },
        undefined,
      ],
    ]);
    expect(result).not.toHaveProperty('warnings');
    // A null port list clears it, as REST stores it.
    await updateWebCoreWorkspace(
      SESSION,
      {
        workspaceId: PROJECT,
        patch: { hostPorts: null },
        _meta: meta('clear'),
      },
      deps,
    );
    expect(writes()[1]?.[2]).toEqual({ hostPorts: [] });
  });

  it("answers the host-port sync's warnings, as the REST save does", async () => {
    const { deps } = setup(async () => ({
      warnings: ['The sandbox ports did not sync.'],
    }));
    const result = await updateWebCoreWorkspace(
      SESSION,
      {
        workspaceId: PROJECT,
        patch: { hostPorts: [3000] },
        _meta: meta('warn'),
      },
      deps,
    );
    expect(result.warnings).toEqual(['The sandbox ports did not sync.']);
  });

  it("refuses REST's invalid values and the fields it does not save here, before any key", async () => {
    const { deps, writes, withIdempotency } = setup(async () => ({}));
    await expect(
      updateWebCoreWorkspace(
        SESSION,
        {
          workspaceId: PROJECT,
          patch: { hostPorts: [1, 2, 3, 4, 5] },
          _meta: meta('ports'),
        },
        deps,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        message: 'hostPorts allows at most 4 ports',
      },
    });
    await expect(
      updateWebCoreWorkspace(
        SESSION,
        {
          workspaceId: PROJECT,
          patch: { egressAllowedHosts: ['https://example.com'] },
          _meta: meta('egress'),
        },
        deps,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    // The start page is the Cowork settings operation's (A28′(a)).
    for (const patch of [
      { startPage: { kind: 'url' as const, url: 'https://example.com' } },
      { pinned: true },
    ])
      await expect(
        updateWebCoreWorkspace(
          SESSION,
          { workspaceId: PROJECT, patch, _meta: meta('unserved') },
          deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    // The desktop's Cowork precondition (CAN-10226): the cloud has no
    // separate Cowork kind to check, and no web caller sends it.
    await expect(
      updateWebCoreWorkspace(
        SESSION,
        {
          workspaceId: PROJECT,
          requireKind: 'cowork',
          patch: { name: 'Renamed' },
          _meta: meta('kind'),
        },
        deps,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(writes()).toEqual([]);
    expect(withIdempotency).not.toHaveBeenCalled();
  });
});

describe('core.workspace.cowork.update serves every cloud project (CAN-6114)', () => {
  it('passes the description, default model and start page as the REST parser reads them', async () => {
    const { deps, writes } = setup(async () => ({}));
    const result = await updateWebCoreCoworkSettings(
      SESSION,
      {
        workspaceId: PROJECT,
        settings: {
          description: '  Release notes  ',
          defaultModel: 'model-1',
          startPage: { kind: 'file', path: 'README.md' },
        },
        _meta: meta('cowork'),
      },
      deps,
    );
    expect(result).toEqual({ workspaceId: PROJECT });
    expect(writes()).toEqual([
      [
        SESSION.user,
        PROJECT,
        {
          description: 'Release notes',
          defaultModelDefinitionId: 'model-1',
          startPage: { kind: 'file', path: 'README.md' },
        },
        undefined,
      ],
    ]);
    // Null clears the default model; a blank description clears it too.
    await updateWebCoreCoworkSettings(
      SESSION,
      {
        workspaceId: PROJECT,
        settings: { description: ' ', defaultModel: null, startPage: null },
        _meta: meta('clear'),
      },
      deps,
    );
    expect(writes()[1]?.[2]).toEqual({
      description: null,
      defaultModelDefinitionId: null,
      startPage: null,
    });
  });

  it("answers the retried host-port sync's warnings, as the REST save does", async () => {
    // Any save retries a sync that failed before (hostPortsSyncPending).
    const { deps } = setup(async () => ({
      warnings: ['The sandbox ports did not sync.'],
    }));
    await expect(
      updateWebCoreCoworkSettings(
        SESSION,
        {
          workspaceId: PROJECT,
          settings: { description: 'Notes' },
          _meta: meta('warn'),
        },
        deps,
      ),
    ).resolves.toEqual({
      workspaceId: PROJECT,
      warnings: ['The sandbox ports did not sync.'],
    });
  });

  it('refuses the Cowork fields REST does not save and an empty save, before any key', async () => {
    const { deps, writes, withIdempotency } = setup(async () => ({}));
    for (const settings of [
      { presets: [] },
      { defaultPresetId: 'p1' },
      { archiveRetentionDays: 30 },
      { autoArchiveDays: 7 },
      { starterPrompts: [] },
    ])
      await expect(
        updateWebCoreCoworkSettings(
          SESSION,
          { workspaceId: PROJECT, settings, _meta: meta('unserved') },
          deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    await expect(
      updateWebCoreCoworkSettings(
        SESSION,
        { workspaceId: PROJECT, settings: {}, _meta: meta('empty') },
        deps,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        message: 'no settings fields to update',
      },
    });
    expect(writes()).toEqual([]);
    expect(withIdempotency).not.toHaveBeenCalled();
  });

  it("answers the default model's refusals as the REST save does", async () => {
    const save = (error: unknown) =>
      updateWebCoreCoworkSettings(
        SESSION,
        {
          workspaceId: PROJECT,
          settings: { defaultModel: 'model-1' },
          _meta: meta('model'),
        },
        setup(() => Promise.reject(error)).deps,
      );
    await expect(save(new CloudInvalidModelError())).rejects.toMatchObject({
      payload: { kind: 'invalid_argument', message: 'model is not available' },
    });
    await expect(save(new ModelPolicyDeniedError())).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    await expect(save(new CloudModelLockedError())).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    await expect(
      save(
        new WorkOwnerRefusedError({
          status: 'refused',
          code: 'work_owner_not_member',
          message: 'Not a member.',
        }),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    // A Core failure is no refusal of the caller's: it stays internal.
    const core = new CoreApiError(502, 'Core is down');
    await expect(save(core)).rejects.toBe(core);
  });
});

const INSTRUCTIONS_ERROR =
  CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS['core.workspace.instructions.update']
    .error;
const PLUGINS_ERROR =
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS['core.workspace.plugins.update']
    .error;

/** The refusal a call answered, checked against the operation's error schema. */
async function refusal(
  call: Promise<unknown>,
  schema: { safeParse: (value: unknown) => { error?: unknown } },
): Promise<unknown> {
  const error: unknown = await call.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  const payload =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'payload')
      : undefined;
  expect(schema.safeParse(payload).error).toBeUndefined();
  return payload;
}

const SELECTIONS = {
  collectionIds: ['c-1', 'c-1'],
  skillRefs: [],
  pluginRefs: [{ marketplaceId: 'm-1', pluginName: 'p-1' }],
};

describe('core.workspace.instructions.update saves the REST default instructions (CAN-6114)', () => {
  it('passes the content as the REST parser reads it, with the session user; blank clears', async () => {
    const { deps, writes, withIdempotency } = setup(async () => ({}));
    await expect(
      updateWebCoreInstructions(
        SESSION,
        { workspaceId: PROJECT, content: '  Be brief.  ' },
        deps,
      ),
    ).resolves.toEqual({});
    await updateWebCoreInstructions(
      SESSION,
      { workspaceId: PROJECT, content: '   ' },
      deps,
    );
    expect(writes()).toEqual([
      [
        SESSION.user,
        PROJECT,
        { defaultAgentInstructions: 'Be brief.' },
        undefined,
      ],
      [SESSION.user, PROJECT, { defaultAgentInstructions: null }, undefined],
    ]);
    // Inherent: a repeat converges, so no key is taken.
    expect(withIdempotency).not.toHaveBeenCalled();
  });

  it('keeps its closed result when a retried host-port sync warns: the save landed', async () => {
    const { deps } = setup(async () => ({
      warnings: ['The sandbox ports did not sync.'],
    }));
    const result = await updateWebCoreInstructions(
      SESSION,
      { workspaceId: PROJECT, content: 'Be brief.' },
      deps,
    );
    expect(
      CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS[
        'core.workspace.instructions.update'
      ].result.safeParse(result).success,
    ).toBe(true);
  });

  it('answers the warning to a revision 2 caller only, which the web core advertises (CAN-6093)', async () => {
    const warnings = ['The sandbox ports did not sync.'];
    const { deps } = setup(async () => ({ warnings }));
    const result = await updateWebCoreInstructions(
      SESSION,
      { workspaceId: PROJECT, content: 'Be brief.', revision: 2 },
      deps,
    );
    expect(result).toEqual({ warnings });
    expect(
      CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS[
        'core.workspace.instructions.update'
      ].result.safeParse(result).success,
    ).toBe(true);
    await expect(
      updateWebCoreInstructions(
        SESSION,
        { workspaceId: PROJECT, content: 'Be brief.' },
        deps,
      ),
    ).resolves.toEqual({});
    expect(
      WEB_CORE_SCHEMA_REVISIONS['core.workspace.instructions.update'],
    ).toBe(CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION);
  });

  it("refuses REST's over-long content before saving, and answers a missing project inside the operation's error schema", async () => {
    const { deps, writes } = setup(async () => {
      const { CloudNotFoundError } = jest.requireActual<
        typeof import('@/lib/cloud/cloud-service')
      >('@/lib/cloud/cloud-service');
      throw new CloudNotFoundError('workspace not found');
    });
    await expect(
      refusal(
        updateWebCoreInstructions(
          SESSION,
          {
            workspaceId: PROJECT,
            content: 'x'.repeat(MAX_DEFAULT_AGENT_INSTRUCTIONS_LENGTH + 1),
          },
          deps,
        ),
        INSTRUCTIONS_ERROR,
      ),
    ).resolves.toMatchObject({
      kind: 'invalid_argument',
      message: 'defaultAgentInstructions too long',
    });
    expect(writes()).toEqual([]);
    await expect(
      refusal(
        updateWebCoreInstructions(
          SESSION,
          { workspaceId: PROJECT, content: 'Be brief.' },
          deps,
        ),
        INSTRUCTIONS_ERROR,
      ),
    ).resolves.toMatchObject({ kind: 'not_found' });
  });
});

describe('core.workspace.plugins.update saves the REST default plugins (CAN-6114)', () => {
  it("passes the selections and REST's defaults revision as its parser reads them; null clears", async () => {
    const { deps, writes } = setup(async () => ({}));
    await expect(
      updateWebCorePlugins(
        SESSION,
        {
          workspaceId: PROJECT,
          change: {
            kind: 'setDefaults',
            defaultPluginSelections: SELECTIONS,
            expectedDefaultPluginSelectionsRevision: 4,
          },
          _meta: meta('plugins'),
        },
        deps,
      ),
    ).resolves.toEqual({ workspaceId: PROJECT, written: true });
    await updateWebCorePlugins(
      SESSION,
      {
        workspaceId: PROJECT,
        change: { kind: 'setDefaults', defaultPluginSelections: null },
        _meta: meta('clear'),
      },
      deps,
    );
    expect(writes()).toEqual([
      [
        SESSION.user,
        PROJECT,
        {
          defaultPluginSelections: {
            collectionIds: ['c-1'],
            skillRefs: [],
            pluginRefs: [{ marketplaceId: 'm-1', pluginName: 'p-1' }],
            mcpServerRefs: [],
          },
        },
        undefined,
        4,
      ],
      [SESSION.user, PROJECT, { defaultPluginSelections: null }, undefined],
    ]);
  });

  it('answers a stale defaults revision as a revision conflict the caller rereads, as REST answers its 409', async () => {
    const { deps } = setup(async () => {
      throw new CloudWorkspaceDefaultsConflictError(
        'workspace_defaults_changed',
      );
    });
    await expect(
      refusal(
        updateWebCorePlugins(
          SESSION,
          {
            workspaceId: PROJECT,
            change: {
              kind: 'setDefaults',
              defaultPluginSelections: SELECTIONS,
              expectedDefaultPluginSelectionsRevision: 4,
            },
            _meta: meta('stale'),
          },
          deps,
        ),
        PLUGINS_ERROR,
      ),
    ).resolves.toMatchObject({
      kind: 'conflict',
      code: 'core.workspace.revisionConflict',
      details: { cloudCode: 'workspace_defaults_changed' },
      retry: { kind: 'after_refresh' },
    });
  });

  it('serves the guarded account add (CAN-8460 Use here) under a transactional key, never through a REST save', async () => {
    const { deps, writes, withIdempotency } = setup(async () => ({}));
    // The write and its receipt commit in one transaction.
    const tx = { transaction: 'add-account' };
    // Keyed as the store keys it: a repeated key replays its outcome and
    // never runs the write again.
    const outcomes = new Map<unknown, unknown>();
    const withTransactionalIdempotency = jest.fn(
      async (
        _session: unknown,
        operation: { readonly result: { parse: (value: unknown) => unknown } },
        key: unknown,
        _params: unknown,
        run: (client: typeof tx) => Promise<unknown>,
        _claimTtlMs?: number,
        beforeTransaction?: () => Promise<void>,
      ) => {
        if (outcomes.has(key)) return outcomes.get(key);
        await beforeTransaction?.();
        const outcome = operation.result.parse(await run(tx));
        outcomes.set(key, outcome);
        return outcome;
      },
    );
    const addMcpAccount = jest
      .fn<
        ReturnType<WebCoreWorkspaceCommandDeps['addMcpAccount']>,
        Parameters<WebCoreWorkspaceCommandDeps['addMcpAccount']>
      >()
      .mockResolvedValueOnce({ written: true })
      .mockResolvedValueOnce({ written: false, skipped: 'alreadySelected' })
      .mockResolvedValueOnce({ written: false, skipped: 'ownerChanged' })
      .mockRejectedValueOnce(new CloudMcpAccountRefError())
      .mockRejectedValueOnce(new CloudWorkspaceDefaultsLimitError())
      .mockRejectedValueOnce(new CloudMcpAccountUnusableError());
    // A curated account its brand no longer lists is refused for a new key,
    // before the transaction opens.
    const mcpAccountBrandUsable = jest
      .fn<Promise<boolean>, [number, unknown, string]>()
      .mockResolvedValue(true);
    // Before account connections reach the caller, a new add is refused.
    const accountConnectionsAvailable = jest
      .fn<Promise<boolean>, [unknown]>()
      .mockResolvedValue(true);
    const served = {
      ...deps,
      addMcpAccount,
      withTransactionalIdempotency,
      mcpAccountBrandUsable,
      accountConnectionsAvailable,
    } as unknown as WebCoreWorkspaceCommandDeps;
    const add = (
      key: string,
      expectedOwner?: { organizationId: string; projectId?: string },
    ) =>
      updateWebCorePlugins(
        SESSION,
        {
          workspaceId: PROJECT,
          change: {
            kind: 'addMcpAccount',
            ref: { serverId: 'tracker', configId: 'work' },
            replaceConfigIds: ['home'],
            onlyIfNoneSelected: true,
            ...(expectedOwner === undefined ? {} : { expectedOwner }),
          },
          _meta: meta(key),
        },
        served,
      );
    await expect(add('add', { organizationId: 'org-1' })).resolves.toEqual({
      workspaceId: PROJECT,
      written: true,
    });
    expect(addMcpAccount).toHaveBeenLastCalledWith(
      tx,
      SESSION.user.id,
      PROJECT,
      {
        ref: { serverId: 'tracker', configId: 'work' },
        replaceConfigIds: ['home'],
        onlyIfNoneSelected: true,
        expectedOrganizationId: 'org-1',
      },
    );
    // The same key again replays the first outcome without a second write.
    await expect(add('add', { organizationId: 'org-1' })).resolves.toEqual({
      workspaceId: PROJECT,
      written: true,
    });
    expect(addMcpAccount).toHaveBeenCalledTimes(1);
    await expect(add('chosen')).resolves.toEqual({
      workspaceId: PROJECT,
      written: false,
      skipped: 'alreadySelected',
    });
    await expect(add('moved', { organizationId: 'org-1' })).resolves.toEqual({
      workspaceId: PROJECT,
      written: false,
      skipped: 'ownerChanged',
    });
    // Someone else's account, or an organization's connection, is refused.
    await expect(refusal(add('foreign'), PLUGINS_ERROR)).resolves.toMatchObject(
      { kind: 'failed_precondition' },
    );
    // Defaults the add would leave past their read limits are refused.
    await expect(refusal(add('full'), PLUGINS_ERROR)).resolves.toMatchObject({
      kind: 'failed_precondition',
      details: { reason: 'defaults_limit' },
    });
    // An account turned off or signed out since is refused before any write.
    await expect(
      refusal(add('needs-attention'), PLUGINS_ERROR),
    ).resolves.toMatchObject({
      kind: 'failed_precondition',
      details: { reason: 'account_needs_attention' },
    });
    mcpAccountBrandUsable.mockResolvedValueOnce(false);
    await expect(
      refusal(add('retired-brand'), PLUGINS_ERROR),
    ).resolves.toMatchObject({
      kind: 'failed_precondition',
      details: { reason: 'account_needs_attention' },
    });
    expect(mcpAccountBrandUsable).toHaveBeenLastCalledWith(
      SESSION.user.id,
      { serverId: 'tracker', configId: 'work' },
      SESSION.brandId,
    );
    // A retry after a lost reply replays its outcome even when the brand
    // changed since: eligibility is checked for a new key only.
    const checks = mcpAccountBrandUsable.mock.calls.length;
    mcpAccountBrandUsable.mockResolvedValueOnce(false);
    await expect(add('add', { organizationId: 'org-1' })).resolves.toEqual({
      workspaceId: PROJECT,
      written: true,
    });
    expect(mcpAccountBrandUsable).toHaveBeenCalledTimes(checks);
    mcpAccountBrandUsable.mockReset().mockResolvedValue(true);
    accountConnectionsAvailable.mockResolvedValueOnce(false);
    await expect(
      refusal(add('not-rolled-out'), PLUGINS_ERROR),
    ).resolves.toMatchObject({
      kind: 'failed_precondition',
      details: { reason: 'account_connections_unavailable' },
    });
    expect(mcpAccountBrandUsable).not.toHaveBeenCalled();
    expect(withTransactionalIdempotency).toHaveBeenCalledTimes(10);
    expect(withIdempotency).not.toHaveBeenCalled();
    // A cloud workspace isn't a tracked organization project: an expected
    // project is refused before any key or write.
    await expect(
      refusal(
        add('project', { organizationId: 'org-1', projectId: 'p-1' }),
        PLUGINS_ERROR,
      ),
    ).resolves.toMatchObject({ kind: 'capability_unavailable' });
    expect(withTransactionalIdempotency).toHaveBeenCalledTimes(10);
    expect(addMcpAccount).toHaveBeenCalledTimes(6);
    expect(writes()).toEqual([]);
  });

  it('refuses the recommended selections and REST-invalid selections before any key', async () => {
    const { deps, writes, withIdempotency } = setup(async () => ({}));
    await expect(
      refusal(
        updateWebCorePlugins(
          SESSION,
          {
            workspaceId: PROJECT,
            change: {
              kind: 'selectRecommended',
              selections: [],
              optOutKeys: [],
              clearOptOutKeys: [],
            },
            _meta: meta('recommended'),
          },
          deps,
        ),
        PLUGINS_ERROR,
      ),
    ).resolves.toMatchObject({ kind: 'capability_unavailable' });
    await expect(
      refusal(
        updateWebCorePlugins(
          SESSION,
          {
            workspaceId: PROJECT,
            change: {
              kind: 'setDefaults',
              defaultPluginSelections: {
                ...SELECTIONS,
                collectionIds: Array.from({ length: 201 }, (_, i) => `c-${i}`),
              },
            },
            _meta: meta('many'),
          },
          deps,
        ),
        PLUGINS_ERROR,
      ),
    ).resolves.toMatchObject({ kind: 'invalid_argument' });
    expect(writes()).toEqual([]);
    expect(withIdempotency).not.toHaveBeenCalled();
  });

  it("never sends the project revision with a defaults save, which REST's service refuses, so a same-key retry after a failure saves", async () => {
    let attempts = 0;
    const stored = new Map<string, unknown>();
    const updateWorkspace = jest.fn(
      async (
        _user: unknown,
        _workspaceId: string,
        patch: { readonly defaultPluginSelections?: unknown },
        expectedRevision: number | undefined,
      ) => {
        // As updateWorkspaceSettings guards it.
        if (
          expectedRevision !== undefined &&
          patch.defaultPluginSelections !== undefined
        )
          throw new Error(
            'expectedRevision does not apply to plugin defaults.',
          );
        attempts += 1;
        if (attempts === 1)
          throw new CloudWorkspaceDefaultsConflictError(
            'workspace_defaults_chats_busy',
          );
        return {};
      },
    );
    // The keyed store as it keeps a pinned revision and releases a failure.
    const withIdempotency = jest.fn(
      async (
        _session: unknown,
        operation: {
          readonly name: string;
          readonly result: { parse: (value: unknown) => unknown };
        },
        key: string,
        _params: unknown,
        run: () => Promise<unknown>,
      ) => {
        const id = `${operation.name}|${key}`;
        if (stored.has(id)) return stored.get(id);
        const value = operation.result.parse(await run());
        stored.set(id, value);
        return value;
      },
    );
    const deps = {
      ...DEFAULT_DEPS,
      updateWorkspace,
      readWorkspace: async () => project,
      readDefaultPluginSelectionsRevision: async () => 0,
      withIdempotency,
    } as unknown as WebCoreWorkspaceCommandDeps;
    const params = {
      workspaceId: PROJECT,
      change: { kind: 'setDefaults', defaultPluginSelections: SELECTIONS },
      _meta: meta('retry'),
    } as const;
    await expect(
      refusal(updateWebCorePlugins(SESSION, params, deps), PLUGINS_ERROR),
    ).resolves.toMatchObject({
      kind: 'conflict',
      details: { cloudCode: 'workspace_defaults_chats_busy' },
    });
    await expect(updateWebCorePlugins(SESSION, params, deps)).resolves.toEqual({
      workspaceId: PROJECT,
      written: true,
    });
  });

  it('refuses a project revision, which REST cannot check on a defaults save, before any key', async () => {
    const { deps, writes, withIdempotency } = setup(async () => ({}));
    await expect(
      refusal(
        updateWebCorePlugins(
          SESSION,
          {
            workspaceId: PROJECT,
            expectedRevision: 3,
            change: {
              kind: 'setDefaults',
              defaultPluginSelections: SELECTIONS,
            },
            _meta: meta('revision'),
          },
          deps,
        ),
        PLUGINS_ERROR,
      ),
    ).resolves.toMatchObject({ kind: 'capability_unavailable' });
    expect(writes()).toEqual([]);
    expect(withIdempotency).not.toHaveBeenCalled();
  });

  it("answers a running combine's refusal inside the operation's error schema, keeping its refresh", async () => {
    const { deps } = setup(async () => {
      throw cloudWorktreeCombining('combine-1');
    });
    await expect(
      refusal(
        updateWebCorePlugins(
          SESSION,
          {
            workspaceId: PROJECT,
            change: {
              kind: 'setDefaults',
              defaultPluginSelections: SELECTIONS,
            },
            _meta: meta('combine'),
          },
          deps,
        ),
        PLUGINS_ERROR,
      ),
    ).resolves.toMatchObject({
      kind: 'failed_precondition',
      details: { cloudCode: 'cloud-worktree-combining' },
      retry: { kind: 'after_refresh' },
    });
  });

  it('pins the defaults revision across a same-key retry, so a replay after a committed save never overwrites a newer edit', async () => {
    let revision = 0;
    const saves: unknown[] = [];
    const updateWorkspace = jest.fn(
      async (
        _user: unknown,
        _workspaceId: string,
        patch: { readonly defaultPluginSelections?: unknown },
        _expectedRevision: number | undefined,
        expectedDefaults?: number,
      ) => {
        // As REG-3015's defaults write guards and advances it.
        if (expectedDefaults !== undefined && expectedDefaults !== revision)
          throw new CloudWorkspaceDefaultsConflictError(
            'workspace_defaults_changed',
          );
        revision += 1;
        saves.push(patch.defaultPluginSelections);
        return {};
      },
    );
    const stored = new Map<string, unknown>();
    let storeFails = true;
    const withIdempotency = jest.fn(
      async (
        _session: unknown,
        operation: {
          readonly name: string;
          readonly result: { parse: (value: unknown) => unknown };
        },
        key: string,
        _params: unknown,
        run: () => Promise<unknown>,
      ) => {
        const id = `${operation.name}|${key}`;
        if (stored.has(id)) return stored.get(id);
        const value = operation.result.parse(await run());
        // The first save commits, then storing its outcome fails.
        if (!operation.name.includes('#') && storeFails) {
          storeFails = false;
          throw new Error('The outcome could not be stored.');
        }
        stored.set(id, value);
        return value;
      },
    );
    const deps = {
      ...DEFAULT_DEPS,
      updateWorkspace,
      readWorkspace: async () => project,
      readDefaultPluginSelectionsRevision: async () => revision,
      withIdempotency,
    } as unknown as WebCoreWorkspaceCommandDeps;
    const params = {
      workspaceId: PROJECT,
      change: { kind: 'setDefaults', defaultPluginSelections: SELECTIONS },
      _meta: meta('replay'),
    } as const;
    await expect(updateWebCorePlugins(SESSION, params, deps)).rejects.toThrow(
      'The outcome could not be stored.',
    );
    // Another writer changes the defaults before the retry.
    revision += 1;
    await expect(
      refusal(updateWebCorePlugins(SESSION, params, deps), PLUGINS_ERROR),
    ).resolves.toMatchObject({
      kind: 'conflict',
      code: 'core.workspace.revisionConflict',
    });
    expect(saves).toHaveLength(1);
  });
});
