import type {
  InspectMcpRemovalResult,
  ForceMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import {
  createReferenceManagedDelegationHost,
  runManagedDelegationConformance,
} from '../managed-delegation';
import { REFERENCE_HOST_PROFILES } from '../profiles';
import { createReferenceHost } from '../reference-host';
import { runAgentActionConformance } from '../suite';
import { loadConformanceWorld } from '../world';
import {
  createInstalledItemsActionFamily,
  type AgentInstalledItemsPort,
} from '../../families/installed-items';
import { createInMemoryAgentActionReceipts } from '../../receipts';
import { AgentPortError } from '../../port/environment-port';
import {
  createSharedArtifactActionFamily,
  type AgentSharedArtifactPublishRequest,
  type AgentSharedArtifactRepublishRequest,
  type AgentSharedArtifactsPort,
  type SharedArtifactPublishOutcome,
  type SharedArtifactRepublishOutcome,
} from '../../families/shared-artifacts';
import { agentActionEffect } from '../../delegated-child';

for (const [profile, capabilities] of Object.entries(REFERENCE_HOST_PROFILES)) {
  describe(`reference host (${profile})`, () => {
    runAgentActionConformance({ describe, it }, (world) =>
      createReferenceHost(world, { capabilities }),
    );
  });
}

describe('reference host (managed delegation)', () => {
  runManagedDelegationConformance({ describe, it }, (world) =>
    createReferenceManagedDelegationHost(world, loadConformanceWorld().brand),
  );
});

describe('shared device MCP repair action forwarding', () => {
  const recoveryId = '11111111-1111-4111-8111-111111111111';
  const host = {};
  function fixture(): {
    port: AgentInstalledItemsPort<typeof host>;
    family: ReturnType<typeof createInstalledItemsActionFamily<typeof host>>;
    inspect: jest.Mock<Promise<InspectMcpRemovalResult>, []>;
    force: jest.Mock<Promise<ForceMcpRemovalResult>, []>;
  } {
    const unexpected = (): Promise<never> =>
      Promise.resolve().then((): never => {
        throw new Error('No ordinary/account fallback');
      });
    const inspect = jest.fn(() =>
      Promise.resolve({
        serverId: 'a1',
        target: 'malformed' as const,
        index: 'valid' as const,
        inspectedState: recoveryId,
        scope: 'preserve-evidence' as const,
        recoveries: [],
      }),
    );
    const force = jest.fn(() =>
      Promise.resolve({
        serverId: 'a1',
        status: 'unresolved' as const,
        recoveryId,
        custody: true,
        credentials: true,
        index: 'unresolved' as const,
      }),
    );
    const port: AgentInstalledItemsPort<typeof host> = {
      listStatus: unexpected,
      setStatus: unexpected,
      uninstall: unexpected,
      inspectMcpRemoval: inspect,
      forceMcpRemoval: force,
    };
    const family = createInstalledItemsActionFamily({
      port,
      receipts: createInMemoryAgentActionReceipts(),
      limits: null,
    });
    return { port, family, inspect, force };
  }
  it('forwards exactly the stronger options and never calls ordinary uninstall for unresolved repair', async () => {
    const { family, inspect, force } = fixture();
    const read = family.parse({
      type: 'installed_items.inspect_mcp_removal',
      serverId: 'a1',
    });
    if (!read?.ok) throw new Error('Expected inspect action');
    await read.dispatch({ host });
    expect(inspect).toHaveBeenCalledWith({ serverId: 'a1' }, { host });
    const request = {
      serverId: 'a1',
      mode: 'preserve-evidence',
      recoveryId,
      finishUninstall: true,
    };
    const parsed = family.parse({
      type: 'installed_items.force_mcp_removal',
      ...request,
    });
    if (!parsed?.ok) throw new Error('Expected forced action');
    expect(await parsed.dispatch({ host })).toMatchObject({
      ok: false,
      result: { status: 'unresolved' },
    });
    expect(force).toHaveBeenCalledWith(request, { host });
  });
  it('lists bounded device removal hints through the shared host without inventory', async () => {
    const { family, port, inspect, force } = fixture();
    const result = {
      candidates: [{ serverId: 'a1', pendingUninstall: true }],
      incomplete: true,
    };
    const list = jest.fn(() => Promise.resolve(result));
    port.listMcpRemovals = list;
    const parsed = family.parse({ type: 'installed_items.list_mcp_removals' });
    if (!parsed?.ok) throw new Error('Expected discovery action');
    expect(await parsed.dispatch({ host })).toMatchObject({ ok: true, result });
    expect(list).toHaveBeenCalledWith({ host });
    expect(inspect).not.toHaveBeenCalled();
    expect(force).not.toHaveBeenCalled();
  });
  it('strictly rejects path options, account targets and ambiguous tokens before calling any host', () => {
    const { family, force } = fixture();
    const request = {
      type: 'installed_items.force_mcp_removal',
      serverId: 'a1',
      mode: 'preserve-evidence',
      recoveryId,
    };
    for (const input of [
      { ...request, path: '/caller/path' },
      { ...request, serverId: 'account:a1' },
      { ...request, inspectedState: recoveryId },
      { ...request, mode: 'delete' },
    ])
      expect(family.parse(input)).toMatchObject({ ok: false });
    expect(force).not.toHaveBeenCalled();
  });
  it('a denied stronger host approval is an error, never an ordinary-delete fallback', async () => {
    const { family, port } = fixture();
    port.forceMcpRemoval = (): Promise<ForceMcpRemovalResult> =>
      Promise.resolve().then((): never => {
        throw new AgentPortError(
          'authorization_conflict',
          'Removal was not approved.',
        );
      });
    const parsed = family.parse({
      type: 'installed_items.force_mcp_removal',
      serverId: 'a1',
      mode: 'preserve-evidence',
      recoveryId,
    });
    if (!parsed?.ok) throw new Error('Expected forced action');
    expect(await parsed.dispatch({ host })).toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
  });
});

// CAN-8019: `shared_artifact.republish` names no automation or grant, keys a
// publication by its tool call and payload, and answers each refusal as a
// typed error with the reason in its result.
describe('shared artifact republish family', () => {
  const host = {};
  function fixture(outcome: SharedArtifactRepublishOutcome): {
    republish: jest.Mock<
      Promise<SharedArtifactRepublishOutcome>,
      [AgentSharedArtifactRepublishRequest, string]
    >;
    family: ReturnType<typeof createSharedArtifactActionFamily<typeof host>>;
  } {
    const republish = jest.fn<
      Promise<SharedArtifactRepublishOutcome>,
      [AgentSharedArtifactRepublishRequest, string]
    >(() => Promise.resolve(outcome));
    const port: AgentSharedArtifactsPort<typeof host> = {
      republish,
      publish: () => Promise.reject(new Error('not called')),
      listAudiences: () => Promise.reject(new Error('not called')),
    };
    return { republish, family: createSharedArtifactActionFamily({ port }) };
  }
  const action = {
    type: 'shared_artifact.republish',
    source: { type: 'file', path: 'reports/weekly.html' },
  };

  it('refuses any trusted field or unknown key before the port', () => {
    const { family, republish } = fixture({
      status: 'unchanged',
      artifactId: '11111111-1111-4111-8111-111111111111',
      revisionNumber: 1,
    });
    for (const input of [
      { ...action, automationId: 'a1' },
      { ...action, grantId: '11111111-1111-4111-8111-111111111111' },
      { ...action, automationDispatch: { version: 1 } },
      { ...action, title: 'Renamed' },
      { ...action, artifactId: 'not-a-uuid' },
      { ...action, source: { type: 'file', path: '' } },
      { ...action, source: { type: 'url', url: 'https://example.com' } },
    ])
      expect(family.parse(input)).toMatchObject({ ok: false });
    expect(republish).not.toHaveBeenCalled();
    expect(agentActionEffect('shared_artifact.republish')).toBe('external');
  });

  it('answers a publication, and keys it by the tool call and payload', async () => {
    const published = {
      status: 'published' as const,
      artifactId: '11111111-1111-4111-8111-111111111111',
      revisionNumber: 4,
    };
    const { family, republish } = fixture(published);
    const parsed = family.parse(action);
    if (!parsed?.ok) throw new Error('Expected a republish action');
    expect(await parsed.dispatch({ host, toolUseId: 'tool-1' })).toMatchObject({
      ok: true,
      result: published,
    });
    await parsed.dispatch({ host, toolUseId: 'tool-1' });
    const other = family.parse({
      ...action,
      source: { type: 'visual', visualId: 'vis_1' },
    });
    if (!other?.ok) throw new Error('Expected a republish action');
    await other.dispatch({ host, toolUseId: 'tool-1' });
    const keys = republish.mock.calls.map(([, key]) => key);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(republish.mock.calls[0]?.[0]).toEqual({ source: action.source });
  });

  it('answers each refusal as a typed error carrying its reason', async () => {
    for (const [reason, code] of [
      ['grantRequired', 'authorization_conflict'],
      ['publicationDisabled', 'surface_unavailable'],
      ['tooLarge', 'validation_failed'],
      ['takenDown', 'invalid_target'],
    ] as const) {
      const { family } = fixture({ status: 'refused', reason });
      const parsed = family.parse(action);
      if (!parsed?.ok) throw new Error('Expected a republish action');
      expect(await parsed.dispatch({ host })).toMatchObject({
        ok: false,
        result: { status: 'refused', reason },
        error: { code },
      });
    }
  });
});

// Headless publish (2026-12-11): the agent names the audience the person
// chose; nothing trusted comes from the payload, and a retried call replays.
describe('shared artifact publish family', () => {
  const host = {};
  const ORG = '22222222-2222-4222-8222-222222222222';
  function fixture(outcome: SharedArtifactPublishOutcome): {
    publish: jest.Mock<
      Promise<SharedArtifactPublishOutcome>,
      [AgentSharedArtifactPublishRequest, string]
    >;
    family: ReturnType<typeof createSharedArtifactActionFamily<typeof host>>;
  } {
    const publish = jest.fn<
      Promise<SharedArtifactPublishOutcome>,
      [AgentSharedArtifactPublishRequest, string]
    >(() => Promise.resolve(outcome));
    const port: AgentSharedArtifactsPort<typeof host> = {
      republish: () => Promise.reject(new Error('not called')),
      publish,
      listAudiences: () =>
        Promise.resolve({
          status: 'listed',
          audiences: [{ scope: 'organization', id: ORG, name: 'Acme' }],
        }),
    };
    return { publish, family: createSharedArtifactActionFamily({ port }) };
  }
  const action = {
    type: 'shared_artifact.publish',
    source: { type: 'file', path: 'reports/ci-cost.html' },
    audience: { scope: 'organization', organizationId: ORG },
  };
  const created = {
    status: 'created' as const,
    artifactId: '11111111-1111-4111-8111-111111111111',
    title: 'CI cost',
    revisionNumber: 1,
    url: 'https://canopy.example/share/artifacts/11111111-1111-4111-8111-111111111111',
    access: { audience: 'organization' as const, id: ORG, name: 'Acme' },
  };

  it('refuses trusted fields and malformed audiences before the port', () => {
    const { family, publish } = fixture(created);
    for (const input of [
      { ...action, artifactId: created.artifactId },
      { ...action, grantId: created.artifactId },
      { ...action, audience: { scope: 'team' } },
      { ...action, audience: { scope: 'organization', organizationId: 'x' } },
      { ...action, audience: { scope: 'public' } },
      { ...action, public: 'yes' },
      { ...action, title: '' },
      { type: 'shared_artifact.publish', audience: action.audience },
    ])
      expect(family.parse(input)).toMatchObject({ ok: false });
    expect(publish).not.toHaveBeenCalled();
    expect(agentActionEffect('shared_artifact.publish')).toBe('external');
  });

  it('passes the chosen audience and answers the link, keyed by the tool call', async () => {
    const { family, publish } = fixture(created);
    const parsed = family.parse({ ...action, public: true });
    if (!parsed?.ok) throw new Error('Expected a publish action');
    expect(await parsed.dispatch({ host, toolUseId: 'tool-1' })).toMatchObject({
      ok: true,
      result: created,
    });
    await parsed.dispatch({ host, toolUseId: 'tool-1' });
    expect(publish.mock.calls[0]?.[0]).toEqual({
      source: action.source,
      audience: action.audience,
      public: true,
    });
    expect(publish.mock.calls[0]?.[1]).toBe(publish.mock.calls[1]?.[1]);
  });

  it('answers audienceRequired as a typed error that tells the agent to ask', async () => {
    const { family } = fixture({
      status: 'refused',
      reason: 'audienceRequired',
    });
    const parsed = family.parse({
      type: 'shared_artifact.publish',
      source: action.source,
    });
    if (!parsed?.ok) throw new Error('Expected a publish action');
    const response = await parsed.dispatch({ host });
    expect(response).toMatchObject({
      ok: false,
      result: { status: 'refused', reason: 'audienceRequired' },
      error: { code: 'validation_failed' },
    });
    expect(JSON.stringify(response)).toContain('Ask the person');
  });

  it('lists the audiences the person can share with', async () => {
    const { family } = fixture(created);
    const parsed = family.parse({ type: 'shared_artifact.list_audiences' });
    if (!parsed?.ok) throw new Error('Expected a list action');
    expect(await parsed.dispatch({ host })).toMatchObject({
      ok: true,
      result: {
        status: 'listed',
        audiences: [{ scope: 'organization', id: ORG, name: 'Acme' }],
      },
    });
  });
});
