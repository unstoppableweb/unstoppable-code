/**
 * CAN-6900: a watcher's background authorization reads local inventories
 * (the plugin catalog, the skill inventory, the agent models file). One that
 * isn't ready is a transient refusal that is retried within a bound; one
 * that won't clear by itself refuses for good with copy naming the cause.
 * Neither is ever a grant, and neither reads as an unknown provenance.
 * CAN-4481: a damaged or newer plugin catalog is read as-is, so it never
 * refuses by itself; a plugin it can't decode is missing.
 * An organization's shared connection is in no local inventory: it is
 * authorized by its organization, so a watcher in that organization arms.
 */
import fs from 'node:fs';
import path from 'node:path';
import type * as WorkspacePersistence from '../../lib/workspace-persistence';
import { getDataDir } from '../../lib/paths';

jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { isEnabled: () => boolean } => ({
    isEnabled: (): boolean => true,
  }),
}));

type SkillsResult = { success: boolean; data?: unknown[]; error?: string };
const loadSkillsMock = jest.fn<SkillsResult, []>();
jest.mock('../../skills/skill-service', () => ({
  loadSkills: (): SkillsResult => loadSkillsMock(),
}));

import { backgroundExecutionDeniedMessage } from '@canopy/desktop-shared/node/background-execution-context';
import {
  decideResourceContext,
  type ResourceContextDecision,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { createBackgroundCapabilityResolver } from '../background-capability-context';
import { authorizeBackgroundExecution } from '../background-execution-context';
import {
  retryTransientAuthorization,
  WATCHER_AUTHORIZATION_RETRY_DELAYS_MS,
} from '../background-authorization-retry';
import { bindHookExecutionContexts } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-bindings';
import type { HookOverrides } from '@canopy/desktop-shared/hooks';
import { bindHookContextsWithCapturedContext } from '../background-execution-context';

const grant = (): Promise<ResourceContextDecision> =>
  Promise.resolve({ allow: true });

function writeData(name: string, content: string): void {
  fs.mkdirSync(getDataDir(), { recursive: true });
  fs.writeFileSync(path.join(getDataDir(), name), content);
}

const pluginSelected = {
  selections: {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [{ marketplaceId: 'market', pluginName: 'plugin' }],
  },
};
const skillSelected = {
  selections: {
    collectionIds: [],
    skillRefs: [{ sourceId: 'local', skillName: 'notes' }],
    pluginRefs: [],
  },
};

const notReady: ResourceContextDecision = {
  allow: false,
  reason: 'unknown-provenance',
  transient: true,
};

beforeEach(() => {
  for (const name of [
    'plugins-cache.json',
    'plugin-cache-index.json',
    'agent-models.json',
  ])
    fs.rmSync(path.join(getDataDir(), name), { force: true });
  loadSkillsMock.mockReset();
  loadSkillsMock.mockReturnValue({ success: true, data: [] });
});

describe('a watcher authorization inventory that is not ready (CAN-6900)', () => {
  const subjectNameMatcher: unknown = expect.any(String);

  it('a damaged catalog is read as-is: a plugin it cannot decode is missing, never a grant', async () => {
    writeData(
      'plugins-cache.json',
      JSON.stringify({
        version: 2,
        lastRefreshed: '2026-11-18T00:00:00Z',
        marketplaces: [null, { id: 'market', plugins: 'wrong' }],
      }),
    );
    await expect(
      createBackgroundCapabilityResolver(grant)(pluginSelected),
    ).resolves.toEqual({
      allow: false,
      reason: 'missing-dependency',
      subject: { kind: 'plugin', name: subjectNameMatcher },
    });
  });

  it('a catalog a newer build wrote is read as-is rather than refused', async () => {
    writeData(
      'plugins-cache.json',
      JSON.stringify({
        version: 3,
        lastRefreshed: '2026-11-18T00:00:00Z',
        marketplaces: [],
      }),
    );
    await expect(
      createBackgroundCapabilityResolver(grant)(pluginSelected),
    ).resolves.toEqual({
      allow: false,
      reason: 'missing-dependency',
      subject: { kind: 'plugin', name: subjectNameMatcher },
    });
  });

  it('a skill inventory that failed to load is retried', async () => {
    loadSkillsMock.mockReturnValue({ success: false, error: 'busy' });
    await expect(
      createBackgroundCapabilityResolver(grant)(skillSelected),
    ).resolves.toEqual(notReady);
  });

  it('an agent models file not written yet, or read mid-write, is retried', async () => {
    const resolve = createBackgroundCapabilityResolver(grant);
    await expect(resolve({ model: 'agent_model_a' })).resolves.toEqual(
      notReady,
    );
    writeData('agent-models.json', '{"version":1,"agents":[');
    await expect(
      createBackgroundCapabilityResolver(grant)({ model: 'agent_model_a' }),
    ).resolves.toEqual(notReady);
  });

  it('reaches the watcher as a transient refusal, not a final unknown provenance', async () => {
    const decision = await authorizeBackgroundExecution(
      undefined,
      [
        {
          owner: undefined,
          requiresHostAuthorization: true,
          capabilities: { model: 'agent_model_a' },
        },
      ],
      { scope: 'global' },
    );
    expect(decision).toEqual(notReady);
  });
});

describe('a watcher authorization inventory that will not clear by itself (CAN-6900)', () => {
  it('a newer-build refusal is not retried', async () => {
    expect(backgroundExecutionDeniedMessage('plugin-catalog-newer')).toBe(
      "The plugin catalog was written by a newer version of the app, so this didn't run. Update the app to run it.",
    );
    const decide = jest.fn(
      (): Promise<ResourceContextDecision> =>
        Promise.resolve({ allow: false, reason: 'plugin-catalog-newer' }),
    );
    const sleep = jest.fn((): Promise<void> => Promise.resolve());
    await expect(retryTransientAuthorization(decide, sleep)).resolves.toEqual({
      allow: false,
      reason: 'plugin-catalog-newer',
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('bounded retries for a watcher authorization (CAN-6900)', () => {
  it('asks again with backoff and takes the answer once the inventory is ready', async () => {
    const answers: ResourceContextDecision[] = [
      notReady,
      notReady,
      { allow: true },
    ];
    const sleeps: number[] = [];
    await expect(
      retryTransientAuthorization(
        () => Promise.resolve(answers.shift() ?? notReady),
        (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      ),
    ).resolves.toEqual({ allow: true });
    expect(sleeps).toEqual(WATCHER_AUTHORIZATION_RETRY_DELAYS_MS.slice(0, 2));
  });

  it('reports the refusal once the budget is spent', async () => {
    const decide = jest.fn(() => Promise.resolve(notReady));
    await expect(
      retryTransientAuthorization(decide, () => Promise.resolve()),
    ).resolves.toEqual(notReady);
    expect(decide).toHaveBeenCalledTimes(
      WATCHER_AUTHORIZATION_RETRY_DELAYS_MS.length + 1,
    );
  });

  it('a catalog still damaged after the budget is damaged, and refuses for good', async () => {
    await expect(
      retryTransientAuthorization(
        () =>
          Promise.resolve({
            allow: false,
            reason: 'plugin-catalog-damaged',
            transient: true,
          }),
        () => Promise.resolve(),
      ),
    ).resolves.toEqual({ allow: false, reason: 'plugin-catalog-damaged' });
    expect(backgroundExecutionDeniedMessage('plugin-catalog-damaged')).toBe(
      "The plugin catalog is damaged, so this didn't run.",
    );
  });
});

describe("an organization's shared connection (CAN-6246)", () => {
  const inContext =
    (
      context:
        | { kind: 'personal' }
        | { kind: 'organization'; organizationId: string },
    ) =>
    (resource: { owner: unknown }): Promise<ResourceContextDecision> =>
      Promise.resolve(
        decideResourceContext({
          resource,
          invocation: { mode: 'background', context },
        }),
      );
  const sharedConnection = {
    selections: {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [
        {
          serverId: 'context7',
          configId: 'org-config',
          owner: { type: 'organization' as const, organizationId: 'org-a' },
        },
      ],
    },
  };

  it('is authorized in its organization without a device or account row', async () => {
    await expect(
      createBackgroundCapabilityResolver(
        inContext({ kind: 'organization', organizationId: 'org-a' }),
      )(sharedConnection),
    ).resolves.toEqual({ allow: true });
  });

  it('is refused in another organization or Personal', async () => {
    for (const context of [
      { kind: 'organization' as const, organizationId: 'org-b' },
      { kind: 'personal' as const },
    ])
      await expect(
        createBackgroundCapabilityResolver(inContext(context))(
          sharedConnection,
        ),
      ).resolves.toEqual({ allow: false, reason: 'context-mismatch' });
  });
});

describe('hook contexts bound by a daemon save (CAN-4413)', () => {
  let readWorkspaceConfigDetailed: jest.SpyInstance;
  beforeEach(() => {
    readWorkspaceConfigDetailed = jest.spyOn(
      jest.requireActual<typeof WorkspacePersistence>(
        '../../lib/workspace-persistence',
      ),
      'readWorkspaceConfigDetailed',
    );
  });
  afterEach(() => {
    readWorkspaceConfigDetailed.mockRestore();
  });

  /**
   * CAN-4413: a hook save the daemon serves binds new chat and pipeline actions
   * to a context Electron main captured and sent. That context grants nothing:
   * a pipeline hook is authorized again at launch against the workspace's
   * persisted owner (hook-pipeline.ts startReservedInvocation), so one bound
   * to another organization never starts. The daemon binds with core-runtime's
   * binder, which must bind exactly as main's does.
   */
  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const ORG_B = '22222222-2222-4222-8222-222222222222';

  /** A bundled pipeline: the system owns it, so only the context decides. */
  const BUNDLED = [{ owner: { type: 'system' as const } }];

  function ownedBy(organizationId: string): unknown {
    return {
      authority: 'ok',
      ownerMalformed: false,
      memoryMalformed: false,
      config: {
        type: 'multi-repo',
        repos: [],
        owner: { type: 'organization', organizationId },
      },
    };
  }

  describe('a bound hook context is authorized again at launch (CAN-4413)', () => {
    beforeEach(() => {
      readWorkspaceConfigDetailed.mockReset();
      readWorkspaceConfigDetailed.mockResolvedValue(ownedBy(ORG_A));
    });

    it('A1 refuses a pipeline hook bound to another organization', async () => {
      await expect(
        authorizeBackgroundExecution(`org:${ORG_B}`, BUNDLED, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        }),
      ).resolves.toEqual({ allow: false, reason: 'context-mismatch' });
    });

    it("A2 refuses one bound to Personal in an organization's project", async () => {
      await expect(
        authorizeBackgroundExecution('personal', BUNDLED, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        }),
      ).resolves.toEqual({ allow: false, reason: 'context-mismatch' });
    });

    it('A3 refuses a context that does not parse', async () => {
      await expect(
        authorizeBackgroundExecution('organization:not-a-uuid', BUNDLED, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        }),
      ).resolves.toEqual({ allow: false, reason: 'unsupported-target' });
    });

    it("A4 passes the owner check when bound to the project's own organization", async () => {
      // The resource policy decides the rest; the owner check is what a bound
      // context can change, and here it neither mismatches nor fails to parse.
      const decision = await authorizeBackgroundExecution(
        `org:${ORG_A}`,
        BUNDLED,
        {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        },
      );
      expect(decision).not.toEqual({
        allow: false,
        reason: 'context-mismatch',
      });
      expect(decision).not.toEqual({
        allow: false,
        reason: 'unsupported-target',
      });
    });
  });

  describe("core-runtime's binder binds as main's does (CAN-4413)", () => {
    const previous: HookOverrides = {
      worktree_created: [
        {
          type: 'pipeline',
          source: 'local',
          id: 'kept',
          executionContext: 'personal',
        },
        { type: 'chat', prompt: ' same prompt ', executionContext: 'personal' },
      ],
    };
    const next = (): HookOverrides => ({
      worktree_created: [
        { type: 'pipeline', source: 'local', id: 'kept' },
        { type: 'pipeline', source: 'project', id: 'kept' },
        {
          type: 'chat',
          prompt: 'same prompt',
          executionContext: `org:${ORG_B}`,
        },
        { type: 'chat', prompt: 'new prompt' },
        { type: 'command', command: 'echo' },
      ],
      pull_request_opened: null,
    });

    it("B1 gives the same result for every context, the caller's context dropped", () => {
      for (const context of [undefined, 'personal', `org:${ORG_A}`])
        expect(bindHookExecutionContexts(next(), previous, context)).toEqual(
          bindHookContextsWithCapturedContext(next(), previous, context),
        );
    });

    it('B2 keeps an enabled action bound and binds only new ones', () => {
      expect(
        bindHookExecutionContexts(next(), previous, `org:${ORG_A}`),
      ).toEqual({
        worktree_created: [
          {
            type: 'pipeline',
            source: 'local',
            id: 'kept',
            executionContext: 'personal',
          },
          {
            type: 'pipeline',
            source: 'project',
            id: 'kept',
            executionContext: `org:${ORG_A}`,
          },
          { type: 'chat', prompt: 'same prompt', executionContext: 'personal' },
          {
            type: 'chat',
            prompt: 'new prompt',
            executionContext: `org:${ORG_A}`,
          },
          { type: 'command', command: 'echo' },
        ],
        pull_request_opened: null,
      });
    });
  });
});
