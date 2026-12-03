// CAN-8019: a local automation's standing grant to republish one shared
// artifact. The real automations service runs over a temporary automations
// file; the hosted service is a recording fake. Only a person's editor sets
// the binding; a binding a write drops is owed a revocation in that same
// write, before any network call, and retried until the server confirms.
// The fake serves core.sharedArtifact.get, core.sharedArtifact.grant.create
// and core.sharedArtifact.grant.revoke as the hosted client's get,
// grantCreate and grantRevoke; the delayed startup retry (a setTimeout in
// the service's start) runs the same sweep as retryGrantRevocations here.
// The desktop port's tests cover core.sharedArtifact.stage and
// core.sharedArtifact.republish through the publisher seam, and the
// automations:create and automations:update editor path.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  SharedArtifact,
  SharedArtifactRepublishGrant,
} from '@canopy/protocol/canopy-core';
import type {
  AutomationArtifactRepublishBinding,
  AutomationMutationResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
  type SharedArtifactAutoUpdateFailureCode,
} from '@canopy/protocol/shared-artifacts';
import type { SharedArtifactRepublishOutcome as AgentSharedArtifactRepublishOutcome } from '@canopy/agent-actions';
import type * as Paths from '../../lib/paths';
import type * as ResourceContext from '../../lib/resource-context';
import type * as SidebarItems from '../../lib/sidebar-items';
import type * as WorktreeStorageKeys from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { AutomationsService } from '../service';
import type { ArtifactRepublishGrantDeps } from '../artifact-republish-grants';
import { sharedArtifactFailure } from '../../shared-artifacts/hosted-client';
import type { SharedArtifactRepublishOutcome } from '../../shared-artifacts/publish';
import type { WorktreeActionRuntime } from '../../canopy-tools/worktree-actions';
import { windowAgentInterfacePort } from '../../agents/agent-interface-port';
import type { PipelineRunIdentity } from '../../agent-actions/desktop-shared-artifacts-port';

let mockDirectory = '';
let mockFailedBindingWrites = 0;
let mockBeforeAutomationsRename: (() => Promise<void>) | undefined;
jest.mock('node:fs/promises', () => {
  const fs = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const rename: typeof fs.rename = async (source, target) => {
    if (target === join(mockDirectory, 'automations.json'))
      await mockBeforeAutomationsRename?.();
    if (
      mockFailedBindingWrites > 0 &&
      target === join(mockDirectory, 'automations.json')
    ) {
      mockFailedBindingWrites -= 1;
      return Promise.reject(
        new Error('Could not persist the artifact binding'),
      );
    }
    return fs.rename(source, target);
  };
  return { ...fs, rename };
});
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<typeof Paths>('../../lib/paths'),
  getAutomationsFilePath: (): string => join(mockDirectory, 'automations.json'),
  getDataDir: (): string => mockDirectory,
}));
jest.mock('../../lib/resource-context', () => ({
  ...jest.requireActual<typeof ResourceContext>('../../lib/resource-context'),
  resourceContextEnabled: (): boolean => false,
}));
// One project whose worktree a legacy record still names by its old name.
// Lazy: the real module imports a module that imports it back.
jest.mock('../../lib/sidebar-items', () => {
  const actual = (): typeof SidebarItems =>
    jest.requireActual<typeof SidebarItems>('../../lib/sidebar-items');
  const readAllSidebarItems: typeof SidebarItems.readAllSidebarItems = async (
    ...args
  ) => {
    const read = await actual().readAllSidebarItems(...args);
    const project: (typeof read.items)[number] = {
      id: 'legacy-project',
      type: 'single-repo',
      name: 'Legacy project',
      repoPath: tmpdir(),
      color: 'blue',
      collapsed: false,
      order: 0,
      worktrees: [
        {
          uuid: '33333333-3333-4333-8333-333333333333',
          displayName: 'legacy-name',
          storageKey: 'legacy-name',
          branchName: 'legacy-name',
          createdAt: '2026-11-27T00:00:00.000Z',
        },
      ],
    };
    return { ...read, items: [...read.items, project] };
  };
  return new Proxy(
    {},
    {
      get: (_target, key): unknown =>
        key === 'readAllSidebarItems'
          ? readAllSidebarItems
          : Reflect.get(actual(), key),
    },
  );
});
jest.mock('@canopy/core-runtime/node/w5/worktree-storage-keys', () => {
  const actual = jest.requireActual<typeof WorktreeStorageKeys>(
    '@canopy/core-runtime/node/w5/worktree-storage-keys',
  );
  return {
    ...actual,
    worktreeIdForSavedReference: (
      workspaceId: string,
      saved: string,
    ): string =>
      workspaceId === 'legacy-project' && saved === 'legacy-name'
        ? '33333333-3333-4333-8333-333333333333'
        : actual.worktreeIdForSavedReference(workspaceId, saved),
  };
});
jest.setTimeout(30_000);

const ARTIFACT = '11111111-1111-4111-8111-111111111111';
const OTHER_ARTIFACT = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-11-27T00:00:00.000Z';

function artifactDto(id: string, title: string): SharedArtifact {
  return {
    id,
    kind: 'html',
    mediaType: 'text/html',
    title,
    shareScope: 'private',
    owner: { type: 'user', userId: ARTIFACT, name: 'Owner' },
    createdBy: { userId: ARTIFACT, name: 'Owner' },
    createdAt: NOW,
    updatedAt: NOW,
    public: { enabled: false, publishedAt: null, unpublishedAt: null },
    latestRevision: {
      id: '55555555-5555-4555-8555-555555555555',
      revisionNumber: 1,
      sha256: 'a'.repeat(64),
      byteLength: 1,
      mediaType: 'text/html',
      author: { userId: ARTIFACT, name: 'Owner' },
      createdAt: NOW,
    },
    revisionCount: 1,
    takedown: null,
    permissions: {
      canEdit: true,
      canChangeAudience: true,
      canSetPublic: true,
      canUnshare: true,
      canViewAnalytics: true,
      canTakedown: false,
    },
    publicSharingAllowed: true,
  };
}

/**
 * A hosted fake with D5: one active grant per artifact, automation and
 * granter, returned unchanged (old label included) while active.
 */
interface HostedFake {
  readonly calls: string[];
  readonly grants: (SharedArtifactRepublishGrant & { revoked: boolean })[];
  readonly state: {
    account: string | null;
    failCreate: boolean;
    failRevoke: boolean;
    loseRevokeReply?: boolean;
    failGet: boolean;
    authorship?: SharedArtifactAutoUpdateFailureCode;
    beforeCreate?: () => Promise<void>;
    beforeRevoke?: () => Promise<void>;
    beforeReturningExistingGrant?: () => Promise<void>;
    contentHash?: (
      activity: Pick<ScheduledActivity, 'action'>,
    ) => Promise<string | undefined>;
  };
  readonly deps: ArtifactRepublishGrantDeps;
}

function hosted(accountId = 'account-1'): HostedFake {
  const calls: string[] = [];
  const grants: (SharedArtifactRepublishGrant & { revoked: boolean })[] = [];
  const state: HostedFake['state'] = {
    account: accountId,
    failCreate: false,
    failRevoke: false,
    failGet: false,
  };
  let next = 0;
  const unused = (): Promise<never> => Promise.reject(new Error('unused'));
  const deps: ArtifactRepublishGrantDeps = {
    workflowAuthorshipRefusal: () => Promise.resolve(state.authorship ?? null),
    workflowContentHash: (activity) =>
      state.contentHash?.(activity) ?? Promise.resolve(undefined),
    requireAccount: () =>
      state.account === null
        ? Promise.reject(sharedArtifactFailure('capability_unavailable'))
        : Promise.resolve({
            accountId: state.account,
            credentials: { baseUrl: 'https://cloud.test', apiKey: 'key' },
          }),
    client: () => ({
      readPoster: () => Promise.reject(new Error('unused')),
      stagePoster: () => Promise.reject(new Error('unused')),
      get: ({ artifactId }) => {
        calls.push(`get:${artifactId}`);
        return state.failGet
          ? Promise.reject(sharedArtifactFailure('unavailable'))
          : Promise.resolve({
              artifact: artifactDto(artifactId, `Title ${artifactId[0]}`),
            });
      },
      grantCreate: async ({ artifactId, automation }) => {
        calls.push(`create:${artifactId}:${automation.label}`);
        await state.beforeCreate?.();
        if (state.failCreate)
          return Promise.reject(sharedArtifactFailure('unavailable'));
        const existing = grants.find(
          (grant) =>
            grant.artifactId === artifactId &&
            grant.automation.id === automation.id &&
            !grant.revoked,
        );
        if (existing) {
          await state.beforeReturningExistingGrant?.();
          return existing;
        }
        next += 1;
        const grant = {
          id: `99999999-9999-4999-8999-${String(next).padStart(12, '0')}`,
          artifactId,
          grantedBy: { userId: ARTIFACT, name: 'Owner' },
          automation: { ...automation },
          createdAt: NOW,
          lastUsedAt: null,
          revokedAt: null,
          revoked: false,
        };
        grants.push(grant);
        return Promise.resolve(grant);
      },
      grantRevoke: async ({ grantId }) => {
        calls.push(`revoke:${grantId}`);
        await state.beforeRevoke?.();
        if (state.failRevoke)
          return Promise.reject(sharedArtifactFailure('unavailable'));
        const grant = grants.find((entry) => entry.id === grantId);
        if (!grant) return Promise.reject(sharedArtifactFailure('not_found'));
        grant.revoked = true;
        if (state.loseRevokeReply) throw sharedArtifactFailure('unavailable');
        return Promise.resolve({ ...grant, revokedAt: NOW });
      },
      list: unused,
      stage: unused,
      commit: unused,
      updateAudience: unused,
      setPublic: unused,
      unshare: unused,
      takedown: unused,
      republish: unused,
      upload: unused,
    }),
  };
  return { calls, grants, state, deps };
}

function activity(
  id: string,
  overrides: Partial<ScheduledActivity> = {},
): ScheduledActivity {
  return {
    version: 1,
    id,
    name: 'Morning digest',
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: 'weekly',
      pipelineSource: 'user',
      inputs: {},
    },
    createdAt: NOW,
    updatedAt: NOW,
    failureCount: 0,
    ...overrides,
  };
}

const binding = (
  grantId: string,
  extra: object = {},
): AutomationArtifactRepublishBinding => ({
  version: 1 as const,
  accountId: 'account-1',
  artifactId: ARTIFACT,
  grantId,
  artifactTitle: 'Stored title',
  ...extra,
});

async function seed(
  activities: ScheduledActivity[],
  pendingGrantRevocations?: unknown[],
): Promise<void> {
  await writeFile(
    join(mockDirectory, 'automations.json'),
    JSON.stringify({
      version: 1,
      activities,
      recentRuns: [],
      ...(pendingGrantRevocations ? { pendingGrantRevocations } : {}),
    }),
  );
}

interface StoredFile {
  activities: ScheduledActivity[];
  pendingGrantRevocations?: { grantId: string; accountId: string }[];
}

function isStoredFile(value: unknown): value is StoredFile {
  return (
    typeof value === 'object' &&
    value !== null &&
    'activities' in value &&
    Array.isArray(value.activities)
  );
}

async function stored(): Promise<StoredFile> {
  const file: unknown = JSON.parse(
    await readFile(join(mockDirectory, 'automations.json'), 'utf8'),
  );
  if (!isStoredFile(file)) throw new Error('Unreadable automations file.');
  return file;
}

const services: AutomationsService[] = [];

async function service(
  deps: ArtifactRepublishGrantDeps,
): Promise<AutomationsService> {
  const { AutomationsService } = await import('../service');
  const automations = new AutomationsService();
  automations.setArtifactRepublishGrantDeps(deps);
  services.push(automations);
  return automations;
}

/** Stored user workflows the fixtures run, so each write's checks pass. */
async function seedWorkflows(): Promise<string> {
  const { getUserPipelineIndexPath, getUserPipelinesDir } =
    await import('@canopy/execution-engine/pipelines/config-paths');
  const pipelinesDir = getUserPipelinesDir();
  await mkdir(pipelinesDir, { recursive: true });
  const yaml = (name: string): string =>
    `name: ${name}\non: dispatch\nscope: global\njobs:\n  work:\n    steps:\n      - id: a\n        run: echo a\n`;
  const entry = (id: string, name: string): object => ({
    id,
    name,
    filename: `${id}.yaml`,
    description: '',
    icon: '',
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeFile(join(pipelinesDir, 'weekly.yaml'), yaml('Weekly'));
  await writeFile(join(pipelinesDir, 'daily.yaml'), yaml('Daily'));
  await writeFile(
    getUserPipelineIndexPath(),
    JSON.stringify({
      pipelines: [entry('weekly', 'Weekly'), entry('daily', 'Daily')],
    }),
  );
  return pipelinesDir;
}
let workflowsDir = '';

const EDITOR = { personEditor: true } as const;
const GRANT_A = '88888888-8888-4888-8888-00000000000a';
const GRANT_B = '88888888-8888-4888-8888-00000000000c';

beforeEach(async () => {
  mockDirectory = await mkdtemp(join(tmpdir(), 'artifact-republish-'));
  workflowsDir = await seedWorkflows();
});

afterEach(async () => {
  jest.useRealTimers();
  mockFailedBindingWrites = 0;
  mockBeforeAutomationsRename = undefined;
  // Let every revocation sweep a write started finish its own write first.
  await Promise.all(
    services
      .splice(0)
      .map((automations) => automations.retryGrantRevocations()),
  );
  await rm(mockDirectory, { recursive: true, force: true });
  await rm(workflowsDir, { recursive: true, force: true });
});

describe('who may set the binding (A11)', () => {
  test('refuses artifactRepublish from every caller but the editor, and main-written fields from anyone', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    const { ARTIFACT_REPUBLISH_EDITOR_ONLY } = await import('../service');
    // Agent actions, Orchestrator tools, the CLI and installs pass no
    // editor flag; Remote Control is refused before main (controller-profile).
    await expect(
      automations.update({
        id: 'a1',
        artifactRepublish: { artifactId: ARTIFACT },
      }),
    ).resolves.toEqual({ ok: false, error: ARTIFACT_REPUBLISH_EDITOR_ONLY });
    await expect(
      automations.update(
        { id: 'a1', artifactRepublish: null },
        undefined,
        undefined,
        { agentAuthor: null },
      ),
    ).resolves.toEqual({ ok: false, error: ARTIFACT_REPUBLISH_EDITOR_ONLY });
    await expect(
      automations.create({
        name: 'Agent made',
        schedule: {
          kind: 'cron',
          expression: '0 9 * * 1-5',
          timezone: 'local',
        },
        action: activity('x').action,
        artifactRepublish: { artifactId: ARTIFACT },
      }),
    ).resolves.toEqual({ ok: false, error: ARTIFACT_REPUBLISH_EDITOR_ONLY });
    const forged = await automations.update(
      {
        id: 'a1',
        // @ts-expect-error -- a request never carries main-written fields
        artifactRepublish: { artifactId: ARTIFACT, grantId: GRANT_A },
      },
      undefined,
      undefined,
      EDITOR,
    );
    expect(forged.ok).toBe(false);
    expect(fake.calls).toEqual([]);
    expect((await stored()).activities[0]?.artifactRepublish).toBeUndefined();

    const { controllerInvokeDecision } =
      await import('../../remote-control/host/controller-profile');
    // A desktop controller reaches tunneled automation writes; the field
    // refuses it. Restricted controllers never reach the channel at all.
    const decide = (
      kind: 'desktop' | 'browser' | 'mobile' | 'hosted',
    ): ReturnType<typeof controllerInvokeDecision> =>
      controllerInvokeDecision(
        kind,
        'automations:update',
        [{ id: 'a1', artifactRepublish: { artifactId: ARTIFACT } }],
        () => 'tunnel',
      );
    expect(decide('desktop')).toBe('arguments');
    for (const kind of ['browser', 'mobile', 'hosted'] as const)
      expect(decide(kind)).not.toBe('allow');
    expect(
      controllerInvokeDecision(
        'desktop',
        'automations:update',
        [{ id: 'a1', name: 'Renamed' }],
        () => 'tunnel',
      ),
    ).toBe('allow');
  });
});

describe('editor writes', () => {
  test('choosing an artifact gets its title, creates the grant and binds it; omitting the field preserves it', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    let preBindingTimestamp = '';
    fake.state.beforeCreate = async (): Promise<void> => {
      const [pending] = (await stored()).activities;
      expect(pending?.artifactRepublish).toBeUndefined();
      preBindingTimestamp = pending?.updatedAt ?? '';
    };
    const saved = await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    expect(saved.ok && saved.artifactRepublishFailure).toBeFalsy();
    expect(fake.calls).toEqual([
      `get:${ARTIFACT}`,
      `create:${ARTIFACT}:Morning digest`,
    ]);
    const [persisted] = (await stored()).activities;
    const receipt = saved.ok ? saved.activity : undefined;
    expect(Date.parse(receipt?.updatedAt ?? '')).toBeGreaterThan(
      Date.parse(preBindingTimestamp),
    );
    expect(persisted?.updatedAt).toBe(receipt?.updatedAt);
    const bound = persisted?.artifactRepublish;
    expect(bound).toEqual({
      version: 1,
      accountId: 'account-1',
      artifactId: ARTIFACT,
      grantId: fake.grants[0]?.id,
      artifactTitle: 'Title 1',
    });
    // An unrelated edit, even with the gate closed, keeps it and calls nothing.
    fake.state.account = null;
    await automations.update({ id: 'a1', enabled: false });
    expect(fake.calls).toHaveLength(2);
    expect((await stored()).activities[0]?.artifactRepublish).toEqual(bound);
  });

  test('a failed create leaves the automation saved without a binding and answers the failure', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    fake.state.account = null;
    const automations = await service(fake.deps);
    const saved = await automations.update(
      {
        id: 'a1',
        name: 'Renamed',
        artifactRepublish: { artifactId: ARTIFACT },
      },
      undefined,
      undefined,
      EDITOR,
    );
    expect(saved).toMatchObject({
      ok: true,
      artifactRepublishFailure: { kind: 'capability_unavailable' },
    });
    const [stored1] = (await stored()).activities;
    expect(stored1?.name).toBe('Renamed');
    expect(stored1?.artifactRepublish).toBeUndefined();
  });

  test('an artifact change binds the new grant first and owes the old one a revocation', async () => {
    await seed([activity('a1', { artifactRepublish: binding(GRANT_A) })]);
    const fake = hosted();
    const automations = await service(fake.deps);
    fake.state.failCreate = true;
    const failed = await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    expect(failed).toMatchObject({ ok: true, artifactRepublishFailure: {} });
    // A failed create keeps the old binding, unmarked.
    expect((await stored()).activities[0]?.artifactRepublish).toEqual(
      binding(GRANT_A),
    );
    fake.state.failCreate = false;
    fake.state.failRevoke = true;
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const file = await stored();
    expect(file.activities[0]?.artifactRepublish?.artifactId).toBe(
      OTHER_ARTIFACT,
    );
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT, grantId: GRANT_A },
    ]);
  });

  test('a rename revokes the old grant before creating one with the new label; a failed create marks it refused', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const first = fake.grants[0]?.id;
    fake.calls.length = 0;
    await automations.update(
      { id: 'a1', name: 'Evening digest' },
      undefined,
      undefined,
      EDITOR,
    );
    // A later sweep may revoke the replaced grant again; the order is fixed.
    expect(fake.calls.slice(0, 4)).toEqual([
      `get:${ARTIFACT}`,
      `create:${ARTIFACT}:Evening digest`,
      `revoke:${first}`,
      `create:${ARTIFACT}:Evening digest`,
    ]);
    const renamed = (await stored()).activities[0]?.artifactRepublish;
    expect(renamed?.grantId).toBe(fake.grants[1]?.id);
    expect(fake.grants[1]?.automation.label).toBe('Evening digest');

    // A rename whose create fails keeps the binding, marked refused; the
    // editor's save of the same artifact retries and clears the mark.
    fake.state.failCreate = true;
    await automations.update(
      { id: 'a1', name: 'Night digest' },
      undefined,
      undefined,
      EDITOR,
    );
    const marked = (await stored()).activities[0]?.artifactRepublish;
    expect(marked?.refusedAt).toEqual(expect.any(String));
    fake.state.failCreate = false;
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const retried = (await stored()).activities[0]?.artifactRepublish;
    expect(retried?.refusedAt).toBeUndefined();
    expect(
      fake.grants.find((grant) => grant.id === retried?.grantId)?.automation
        .label,
    ).toBe('Night digest');
  });

  test('a rename reissues only for the editor, the binding account and an open gate', async () => {
    await seed([activity('a1', { artifactRepublish: binding(GRANT_A) })]);
    const fake = hosted();
    const automations = await service(fake.deps);
    // An agent, CLI or Remote Control rename never touches the grant.
    await automations.update({ id: 'a1', name: 'Agent name' });
    // The editor while another account is signed in: no new grant for it.
    fake.state.account = 'account-2';
    await automations.update(
      { id: 'a1', name: 'Other account name' },
      undefined,
      undefined,
      EDITOR,
    );
    // Signed out: nothing was revoked, so nothing is marked refused.
    fake.state.account = null;
    await automations.update(
      { id: 'a1', name: 'Signed out name' },
      undefined,
      undefined,
      EDITOR,
    );
    // An agent last wrote the workflow: a rename alone is no new setup, so
    // the binding keeps its grant and label, unmarked, with no refusal.
    fake.state.account = 'account-1';
    fake.state.authorship = 'workflowAgentWritten';
    const renamed = await automations.update(
      { id: 'a1', name: 'Agent-written name' },
      undefined,
      undefined,
      EDITOR,
    );
    expect(renamed.ok && renamed.artifactRepublishFailure).toBeFalsy();
    expect(fake.calls).toEqual([]);
    expect((await stored()).activities[0]?.artifactRepublish).toEqual(
      binding(GRANT_A),
    );
  });

  test('a write from anyone but the editor that changes what a bound automation does drops the binding and owes its revocation', async () => {
    const action = {
      type: 'worktree_pipeline' as const,
      target: { kind: 'global' as const },
      pipelineId: 'weekly',
      pipelineSource: 'user' as const,
      inputs: {},
    };
    await seed([
      activity('a1', { action, artifactRepublish: binding(GRANT_A) }),
    ]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    // Turning it off keeps the grant; changing its workflow inputs does not.
    await expect(
      automations.update({ id: 'a1', enabled: false }),
    ).resolves.toMatchObject({ ok: true });
    expect((await stored()).activities[0]?.artifactRepublish).toEqual(
      binding(GRANT_A),
    );
    await expect(
      automations.update(
        { id: 'a1', action: { ...action, pipelineId: 'daily' } },
        undefined,
        undefined,
        {},
      ),
    ).resolves.toMatchObject({ ok: true });
    const file = await stored();
    expect(file.activities[0]?.artifactRepublish).toBeUndefined();
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT, grantId: GRANT_A },
    ]);
    expect(fake.calls.filter((call) => call.startsWith('create'))).toEqual([]);
  });

  test('a legacy worktree name and the UUID it resolves to are the same action, so an agent resending it keeps the binding', async () => {
    const prompt = (
      existingWorktreeId: string,
    ): Extract<ScheduledActivity['action'], { type: 'worktree_prompt' }> => ({
      type: 'worktree_prompt' as const,
      workspaceId: 'legacy-project',
      existingWorktreeId,
      prompt: 'Summarize',
    });
    await seed([
      activity('a1', {
        enabled: false,
        action: prompt('legacy-name'),
        artifactRepublish: binding(GRANT_A),
      }),
    ]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    // Agent writes arrive with the worktree canonicalized to its UUID.
    await expect(
      automations.update(
        {
          id: 'a1',
          action: prompt('33333333-3333-4333-8333-333333333333'),
        },
        undefined,
        undefined,
        {},
      ),
    ).resolves.toMatchObject({ ok: true });
    expect((await stored()).activities[0]?.artifactRepublish).toEqual(
      binding(GRANT_A),
    );
    await expect(
      automations.update(
        {
          id: 'a1',
          action: {
            ...prompt('33333333-3333-4333-8333-333333333333'),
            prompt: 'Something else',
          },
        },
        undefined,
        undefined,
        {},
      ),
    ).resolves.toMatchObject({ ok: true });
    const file = await stored();
    expect(file.activities[0]?.artifactRepublish).toBeUndefined();
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT, grantId: GRANT_A },
    ]);
  });

  test('a grant issued for an automation deleted while the call ran is owed a revocation, never left live', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    fake.state.beforeCreate = async (): Promise<void> => {
      fake.state.beforeCreate = undefined;
      await automations.delete({ id: 'a1' });
    };
    await expect(
      automations.update(
        { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
        undefined,
        undefined,
        EDITOR,
      ),
    ).resolves.toMatchObject({
      ok: true,
      artifactRepublishFailure: {
        code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
      },
    });
    const issued = fake.grants[0]?.id;
    expect(issued).toEqual(expect.any(String));
    const file = await stored();
    expect(file.activities).toEqual([]);
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT, grantId: issued },
    ]);
  });

  test('a failed binding write records the issued grant for revocation', async () => {
    const previousBinding = binding(GRANT_A);
    await seed([activity('a1', { artifactRepublish: previousBinding })]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    let preBindingTimestamp: string | undefined;
    fake.state.beforeCreate = async (): Promise<void> => {
      preBindingTimestamp = (await stored()).activities[0]?.updatedAt;
      mockFailedBindingWrites = 1;
    };
    await expect(
      automations.update(
        { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
        undefined,
        undefined,
        EDITOR,
      ),
    ).rejects.toThrow('Could not persist the artifact binding');
    const issued = fake.grants[0]?.id;
    expect(issued).toEqual(expect.any(String));
    const file = await stored();
    expect(file.activities[0]?.artifactRepublish).toEqual(previousBinding);
    expect(file.activities[0]?.updatedAt).toBe(preBindingTimestamp);
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: OTHER_ARTIFACT, grantId: issued },
    ]);

    await automations.retryGrantRevocations({ force: true });
    fake.state.failRevoke = false;
    const reopened = await service(fake.deps);
    await reopened.retryGrantRevocations({ force: true });
    expect(fake.grants[0]?.revoked).toBe(true);
    expect((await stored()).pendingGrantRevocations).toBeUndefined();
  });

  test.each([
    'revoke reply',
    'revoke request',
    'issuance',
    'binding',
    'explicit issuance',
    'explicit binding',
    'already revoked binding',
    'revoked before issuance binding',
  ])(
    'an interrupted rename needs artifact reselection after %s fails',
    async (failure) => {
      await seed([activity('a1')]);
      const fake = hosted();
      const automations = await service(fake.deps);
      await automations.update(
        { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
        undefined,
        undefined,
        EDITOR,
      );
      const original = fake.grants[0];
      if (!original) throw new Error('No original grant');
      fake.state.loseRevokeReply = failure === 'revoke reply';
      fake.state.failRevoke = failure === 'revoke request';
      fake.state.beforeCreate = (): Promise<void> => {
        if (original.revoked) {
          if (failure.endsWith('binding')) mockFailedBindingWrites = 1;
          else fake.state.failCreate = true;
        }
        return Promise.resolve();
      };
      const rename = { id: 'a1', name: 'Evening digest' };
      if (failure === 'revoked before issuance binding')
        original.revoked = true;
      let bindingBeforeRevoke: AutomationArtifactRepublishBinding | undefined;
      fake.state.beforeRevoke = async (): Promise<void> => {
        fake.state.beforeRevoke = undefined;
        bindingBeforeRevoke = (await stored()).activities[0]?.artifactRepublish;
        if (failure === 'already revoked binding') original.revoked = true;
      };
      if (failure.startsWith('explicit'))
        await automations.markArtifactRepublishRefused('a1', original.id);
      const request = failure.startsWith('explicit')
        ? { ...rename, artifactRepublish: { artifactId: ARTIFACT } }
        : rename;
      const saving = automations.update(request, undefined, undefined, EDITOR);
      if (failure.endsWith('binding')) {
        await expect(saving).rejects.toThrow(
          'Could not persist the artifact binding',
        );
      } else {
        await expect(saving).resolves.toMatchObject({
          ok: true,
          artifactRepublishFailure: { kind: 'unavailable' },
        });
      }
      expect(original.revoked).toBe(failure !== 'revoke request');
      if (failure !== 'revoked before issuance binding')
        expect(bindingBeforeRevoke).toMatchObject({
          grantId: original.id,
          reselectionRequired: true,
        });
      const refused = (await stored()).activities[0]?.artifactRepublish;
      expect(refused?.grantId).toBe(original.id);
      expect(refused?.refusedAt).toEqual(expect.any(String));
      expect(refused?.reselectionRequired).toBe(true);

      await automations.recordArtifactRepublishPublished(
        'a1',
        original.id,
        'Old publish',
      );
      expect((await stored()).activities[0]?.artifactRepublish).toEqual(
        refused,
      );

      await automations.retryGrantRevocations({ force: true });
      fake.state.beforeCreate = undefined;
      fake.state.failCreate = false;
      fake.state.loseRevokeReply = false;
      fake.state.failRevoke = false;
      // A manager can revoke the original after a request fails to reach
      // the server. Saving a schedule from the editor must preserve this.
      original.revoked = true;
      const before = fake.calls.length;
      await expect(
        automations.update(
          {
            ...rename,
            schedule: {
              kind: 'cron',
              expression: '0 19 * * 1-5',
              timezone: 'local',
            },
          },
          undefined,
          undefined,
          EDITOR,
        ),
      ).resolves.toMatchObject({ ok: true });
      expect(fake.calls).toHaveLength(before);
      await expect(
        automations.update(
          { ...rename, artifactRepublish: { artifactId: ARTIFACT } },
          undefined,
          undefined,
          EDITOR,
        ),
      ).resolves.toMatchObject({ ok: true });
      const latest = fake.grants.at(-1);
      expect(latest?.revoked).toBe(false);
      expect(latest?.id).not.toBe(original.id);
      const repaired = (await stored()).activities[0]?.artifactRepublish;
      expect(repaired?.grantId).toBe(latest?.id);
      expect(repaired?.refusedAt).toBeUndefined();
    },
  );

  test('an overlapping rename cannot bypass a replacement refusal', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const replacing = Promise.withResolvers<void>();
    const failReplacement = Promise.withResolvers<void>();
    fake.state.beforeCreate = async (): Promise<void> => {
      if (!fake.grants[0]?.revoked) return;
      fake.state.beforeCreate = undefined;
      replacing.resolve();
      await failReplacement.promise;
      throw sharedArtifactFailure('unavailable');
    };
    const first = automations.update(
      { id: 'a1', name: 'Evening digest' },
      undefined,
      undefined,
      EDITOR,
    );
    await replacing.promise;
    const second = automations.update(
      { id: 'a1', name: 'Nightly digest' },
      undefined,
      undefined,
      EDITOR,
    );
    try {
      // A schedule-only write runs behind the local rename, even while its
      // hosted effect waits. Both rename requests have reached the service.
      await automations.update({ id: 'a1' });
    } finally {
      failReplacement.resolve();
    }
    await expect(first).resolves.toMatchObject({
      ok: true,
      artifactRepublishFailure: { kind: 'unavailable' },
    });
    await expect(second).resolves.toMatchObject({ ok: true });
    expect(fake.grants).toHaveLength(1);
    expect((await stored()).activities[0]?.artifactRepublish).toMatchObject({
      grantId: fake.grants[0]?.id,
      reselectionRequired: true,
    });
  });

  test.each(['definition changed', 'schedule deleted'] as const)(
    'a queued choice is superseded when the %s',
    async (change) => {
      await seed([activity('a1')]);
      const fake = hosted();
      let digest = 'sha256:first';
      fake.state.contentHash = (): Promise<string> => Promise.resolve(digest);
      const automations = await service(fake.deps);
      const issuing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      fake.state.beforeCreate = async (): Promise<void> => {
        fake.state.beforeCreate = undefined;
        issuing.resolve();
        await release.promise;
      };
      const choose = (
        artifactId: string,
      ): Promise<AutomationMutationResponse> =>
        automations.update(
          { id: 'a1', artifactRepublish: { artifactId } },
          undefined,
          undefined,
          EDITOR,
        );
      const first = choose(ARTIFACT);
      await issuing.promise;
      const queued = choose(OTHER_ARTIFACT);
      try {
        await automations.update({ id: 'a1' });
        if (change === 'schedule deleted') {
          await automations.delete({ id: 'a1' });
        } else {
          digest = 'sha256:second';
        }
      } finally {
        release.resolve();
      }
      await expect(first).resolves.toMatchObject({
        ok: true,
        artifactRepublishFailure: {
          code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
        },
      });
      const result = await queued;
      expect(result).toMatchObject({
        ok: true,
        artifactRepublishFailure: {
          code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
        },
      });
      if (change === 'schedule deleted') {
        expect(result.ok && result.activity).toBeUndefined();
      }
      expect(fake.calls).not.toContain(`get:${OTHER_ARTIFACT}`);
      expect((await stored()).activities[0]?.artifactRepublish).toBeUndefined();
    },
  );

  test.each([
    'before revocation',
    'during revocation',
    'after manager revocation',
  ] as const)('a rename sees an action change %s', async (when) => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const original = fake.grants[0];
    if (!original) throw new Error('Missing original grant');
    const changeAction = async (): Promise<void> => {
      const action = activity('a1').action;
      if (action.type !== 'worktree_pipeline')
        throw new Error('Missing workflow');
      await automations.update(
        { id: 'a1', action: { ...action, pipelineId: 'daily' } },
        undefined,
        undefined,
        EDITOR,
      );
    };
    if (when === 'before revocation') {
      fake.state.beforeReturningExistingGrant = changeAction;
    } else if (when === 'after manager revocation') {
      original.revoked = true;
      fake.state.beforeCreate = async (): Promise<void> => {
        fake.state.beforeCreate = undefined;
        await changeAction();
      };
    } else {
      fake.state.beforeRevoke = async (): Promise<void> => {
        fake.state.beforeRevoke = undefined;
        await changeAction();
      };
    }
    await expect(
      automations.update(
        { id: 'a1', name: 'Evening digest' },
        undefined,
        undefined,
        EDITOR,
      ),
    ).resolves.toMatchObject({
      ok: true,
      artifactRepublishFailure: {
        code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
      },
    });
    const retained = (await stored()).activities[0]?.artifactRepublish;
    expect(retained?.grantId).toBe(original.id);
    if (when === 'before revocation') {
      expect(original.revoked).toBe(false);
      expect(retained?.refusedAt).toBeUndefined();
    } else {
      expect(original.revoked).toBe(true);
      expect(retained?.refusedAt).toBeDefined();
      expect(retained?.reselectionRequired).toBe(true);
      const count = fake.calls.filter((call) =>
        call.startsWith('create:'),
      ).length;
      await automations.update(
        { id: 'a1', name: 'Late digest' },
        undefined,
        undefined,
        EDITOR,
      );
      expect(
        fake.calls.filter((call) => call.startsWith('create:')),
      ).toHaveLength(count);
    }
  });

  test.each([false, true])(
    'a queued artifact choice cannot authorize a later action (reverted: %s)',
    async (reverted) => {
      await seed([activity('a1')]);
      const fake = hosted();
      const automations = await service(fake.deps);
      const issuing = Promise.withResolvers<void>();
      const resumeIssue = Promise.withResolvers<void>();
      fake.state.beforeCreate = async (): Promise<void> => {
        fake.state.beforeCreate = undefined;
        issuing.resolve();
        await resumeIssue.promise;
      };
      const first = automations.update(
        { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
        undefined,
        undefined,
        EDITOR,
      );
      await issuing.promise;
      const second = automations.update(
        { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
        undefined,
        undefined,
        EDITOR,
      );
      try {
        await expect(
          automations.update({
            id: 'a1',
            action: {
              type: 'worktree_pipeline',
              target: { kind: 'global' },
              pipelineId: 'daily',
              pipelineSource: 'user',
              inputs: {},
            },
          }),
        ).resolves.toMatchObject({ ok: true });
        if (reverted)
          await expect(
            automations.update({ id: 'a1', action: activity('a1').action }),
          ).resolves.toMatchObject({ ok: true });
      } finally {
        resumeIssue.resolve();
      }
      await first;
      await expect(second).resolves.toMatchObject({
        ok: true,
        artifactRepublishFailure: {
          kind: 'failed_precondition',
          code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
        },
      });
      expect(fake.calls).not.toContain(`get:${OTHER_ARTIFACT}`);
      const record = (await stored()).activities[0];
      expect(record?.action).toMatchObject({
        pipelineId: reverted ? 'weekly' : 'daily',
      });
      expect(record?.artifactRepublish).toBeUndefined();
    },
  );

  test('a grant save receipt excludes a schedule change that rolls back', async () => {
    const saved = activity('a1');
    await seed([saved]);
    const { deps } = hosted();
    const accountRequested = Promise.withResolvers<void>();
    const resumeAccount = Promise.withResolvers<void>();
    const automations = await service({
      ...deps,
      requireAccount: async () => {
        accountRequested.resolve();
        await resumeAccount.promise;
        throw sharedArtifactFailure('capability_unavailable');
      },
    });
    const grant = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    await accountRequested.promise;

    const staged = Promise.withResolvers<void>();
    const rollBack = Promise.withResolvers<void>();
    mockBeforeAutomationsRename = async (): Promise<void> => {
      mockBeforeAutomationsRename = undefined;
      staged.resolve();
      await rollBack.promise;
      mockFailedBindingWrites = 1;
    };
    const schedule = automations.update({
      id: 'a1',
      schedule: { kind: 'cron', expression: '0 18 * * 1-5', timezone: 'local' },
    });
    const failed = expect(schedule).rejects.toThrow(
      'Could not persist the artifact binding',
    );
    await staged.promise;
    try {
      resumeAccount.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      rollBack.resolve();
    }
    await failed;
    await expect(grant).resolves.toMatchObject({
      ok: true,
      activity: { schedule: saved.schedule },
      artifactRepublishFailure: { kind: 'capability_unavailable' },
    });
    expect((await stored()).activities[0]?.schedule).toEqual(saved.schedule);
  });

  test('a failed grant for a different artifact returns the latest committed schedule', async () => {
    await seed([activity('a1', { artifactRepublish: binding(GRANT_A) })]);
    const fake = hosted();
    const automations = await service(fake.deps);
    const issuing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.failCreate = true;
    fake.state.beforeCreate = async (): Promise<void> => {
      issuing.resolve();
      await resume.promise;
    };
    const grant = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    await issuing.promise;
    const schedule: ScheduledActivity['schedule'] = {
      kind: 'cron',
      expression: '0 18 * * 1-5',
      timezone: 'local',
    };
    try {
      await expect(
        automations.update({ id: 'a1', schedule }),
      ).resolves.toMatchObject({ ok: true, activity: { schedule } });
    } finally {
      resume.resolve();
    }
    await expect(grant).resolves.toMatchObject({
      ok: true,
      activity: { schedule, artifactRepublish: binding(GRANT_A) },
      artifactRepublishFailure: { kind: 'unavailable' },
    });
  });

  test('turn-off supersedes an artifact choice waiting for authorship', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const reading = Promise.withResolvers<void>();
    const auth = Promise.withResolvers<'workflowAuthorshipUnreadable'>();
    const automations = await service({
      ...fake.deps,
      workflowAuthorshipRefusal: () => {
        reading.resolve();
        return auth.promise;
      },
    });
    const choice = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    await reading.promise;
    try {
      await expect(
        automations.update(
          { id: 'a1', artifactRepublish: null },
          undefined,
          undefined,
          EDITOR,
        ),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      auth.resolve('workflowAuthorshipUnreadable');
    }
    const result = await choice;
    expect(result).toMatchObject({
      ok: true,
      artifactRepublishFailure: {
        kind: 'failed_precondition',
        code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
      },
    });
    expect(fake.calls).toEqual([]);
  });

  test('an artifact choice committed after turn-off can bind its grant', async () => {
    await seed([activity('a1', { artifactRepublish: binding(GRANT_A) })]);
    const fake = hosted();
    const automations = await service(fake.deps);
    const staged = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    mockBeforeAutomationsRename = async (): Promise<void> => {
      mockBeforeAutomationsRename = undefined;
      staged.resolve();
      await commit.promise;
    };
    const off = automations.update(
      { id: 'a1', artifactRepublish: null },
      undefined,
      undefined,
      EDITOR,
    );
    await staged.promise;
    const choice = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      commit.resolve();
    }
    await expect(off).resolves.toMatchObject({ ok: true });
    await expect(choice).resolves.toMatchObject({
      ok: true,
      activity: { artifactRepublish: { artifactId: OTHER_ARTIFACT } },
    });
    expect((await stored()).activities[0]?.artifactRepublish?.artifactId).toBe(
      OTHER_ARTIFACT,
    );
  });

  test('a schedule-only save completes while an earlier hosted grant is pending', async () => {
    const saved = activity('a1', { artifactRepublish: binding(GRANT_A) });
    await seed([saved]);
    const fake = hosted();
    const automations = await service(fake.deps);
    const issuing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.beforeCreate = async (): Promise<void> => {
      issuing.resolve();
      await resume.promise;
    };
    const grant = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    await issuing.promise;
    const schedule: ScheduledActivity['schedule'] = {
      kind: 'cron',
      expression: '0 18 * * 1-5',
      timezone: 'local',
    };
    let completed = false;
    const saving = automations
      .update(
        { id: 'a1', name: saved.name, schedule },
        undefined,
        undefined,
        EDITOR,
      )
      .then((receipt) => {
        completed = true;
        return receipt;
      });
    try {
      await automations.update({ id: 'a1' });
      expect(completed).toBe(true);
    } finally {
      resume.resolve();
      await Promise.all([grant, saving]);
    }
    await expect(saving).resolves.toMatchObject({
      ok: true,
      activity: { schedule },
    });
  });

  test('a queued artifact choice cannot issue under a different account', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    const issuing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.beforeCreate = async (): Promise<void> => {
      fake.state.beforeCreate = undefined;
      issuing.resolve();
      await resume.promise;
    };
    const first = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    await issuing.promise;
    const second = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    try {
      await automations.update({ id: 'a1' });
      fake.state.account = 'account-2';
    } finally {
      resume.resolve();
    }
    await first;
    await expect(second).resolves.toMatchObject({
      ok: true,
      artifactRepublishFailure: { kind: 'capability_unavailable' },
    });
    expect(fake.calls).not.toContain(`get:${OTHER_ARTIFACT}`);
    expect((await stored()).activities[0]?.artifactRepublish?.artifactId).toBe(
      ARTIFACT,
    );
  });

  test('a queued turn-off clears publishing after another editor changes the action', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const issuing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.beforeCreate = async (): Promise<void> => {
      fake.state.beforeCreate = undefined;
      issuing.resolve();
      await resume.promise;
    };
    const first = automations.update(
      { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    await issuing.promise;
    const off = automations.update(
      { id: 'a1', artifactRepublish: null },
      undefined,
      undefined,
      EDITOR,
    );
    try {
      await expect(
        automations.update(
          {
            id: 'a1',
            action: {
              type: 'worktree_pipeline',
              target: { kind: 'global' },
              pipelineId: 'daily',
              pipelineSource: 'user',
              inputs: {},
            },
          },
          undefined,
          undefined,
          EDITOR,
        ),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      resume.resolve();
    }
    await first;
    await expect(off).resolves.toMatchObject({ ok: true });
    expect((await stored()).activities[0]?.artifactRepublish).toBeUndefined();
  });

  test('a failed refusal write cannot let a queued rename reissue a revoked grant', async () => {
    // The refusal write after the failed replacement repeats the refusal
    // the replacement already stored, with a new `refusedAt`. In the same
    // millisecond the two bindings are equal, nothing is written and the
    // injected write failure never happens (CAN-8714). Only `Date` is
    // faked, so the clock moves exactly when the test moves it.
    jest.useFakeTimers({
      now: Date.now(),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const original = fake.grants[0];
    if (!original) throw new Error('Missing publishing grant');
    const replacing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.beforeCreate = async (): Promise<void> => {
      if (!original.revoked) return;
      fake.state.beforeCreate = undefined;
      replacing.resolve();
      await resume.promise;
      jest.setSystemTime(Date.now() + 1000);
      fake.state.failCreate = true;
      mockFailedBindingWrites = 1;
    };
    const first = automations.update(
      { id: 'a1', name: 'Evening digest' },
      undefined,
      undefined,
      EDITOR,
    );
    const failed = expect(first).rejects.toThrow(
      'Could not persist the artifact binding',
    );
    await replacing.promise;
    const queued = automations.update(
      { id: 'a1', name: 'Night digest' },
      undefined,
      undefined,
      EDITOR,
    );
    try {
      await automations.update({ id: 'a1' });
    } finally {
      resume.resolve();
    }
    await failed;
    await expect(queued).resolves.toMatchObject({ ok: true });
    expect(fake.calls).not.toContain(`create:${ARTIFACT}:Night digest`);
    await automations.recordArtifactRepublishPublished(
      'a1',
      original.id,
      'Delayed publish',
    );
    await automations.update({ id: 'a1' });
    expect((await stored()).activities[0]?.artifactRepublish).toMatchObject({
      grantId: original.id,
      reselectionRequired: true,
    });
  });

  test('a refusal during rename keeps publishing stopped and reports the failed replacement', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const original = fake.grants[0];
    if (!original) throw new Error('Missing publishing grant');
    fake.state.beforeCreate = async (): Promise<void> => {
      if (original.revoked)
        await automations.markArtifactRepublishRefused('a1', original.id);
    };
    await expect(
      automations.update(
        { id: 'a1', name: 'Evening digest' },
        undefined,
        undefined,
        EDITOR,
      ),
    ).resolves.toMatchObject({
      ok: true,
      artifactRepublishFailure: { kind: 'failed_precondition' },
    });
    await automations.recordArtifactRepublishPublished(
      'a1',
      original.id,
      'Delayed publish',
    );
    const refused = (await stored()).activities[0]?.artifactRepublish;
    expect(refused?.refusedAt).toEqual(expect.any(String));
    expect(refused).toMatchObject({
      grantId: original.id,
      reselectionRequired: true,
    });
    await automations.retryGrantRevocations({ force: true });
    expect(fake.grants[1]?.revoked).toBe(true);
  });

  test('a schedule edit preserves an ordinary refusal until the artifact is chosen again', async () => {
    const { activityToFormState, buildAutomationMutationRequest } =
      await import('../../../renderer/src/components/automations/form/automationFormState');
    const refused = activity('a1', {
      artifactRepublish: binding(GRANT_A, { refusedAt: NOW }),
    });
    const state = activityToFormState(refused);
    const draft = { ...state, cronExpression: '0 10 * * *' };
    const update = buildAutomationMutationRequest(draft);
    expect(update).toMatchObject({ ok: true, mode: 'update' });
    if (!update.ok || update.mode !== 'update') throw new Error('no update');
    expect(update.request).not.toHaveProperty('artifactRepublish');

    await seed([refused]);
    const fake = hosted();
    const automations = await service(fake.deps);
    await expect(
      automations.update(update.request, undefined, undefined, EDITOR),
    ).resolves.toMatchObject({ ok: true });
    expect(fake.calls).toEqual([]);
    expect((await stored()).activities[0]?.artifactRepublish).toEqual(
      refused.artifactRepublish,
    );

    const chosen = buildAutomationMutationRequest({
      ...draft,
      artifactRepublish: { artifactId: ARTIFACT, reselected: true },
    });
    expect(chosen).toMatchObject({
      ok: true,
      mode: 'update',
      request: { artifactRepublish: { artifactId: ARTIFACT } },
    });
    if (!chosen.ok || chosen.mode !== 'update') throw new Error('no update');
    await expect(
      automations.update(chosen.request, undefined, undefined, EDITOR),
    ).resolves.toMatchObject({ ok: true });
    expect((await stored()).activities[0]?.artifactRepublish?.grantId).toBe(
      fake.grants[0]?.id,
    );
  });

  test.each(['pending', 'completed'])(
    'a retry cannot bind a grant when its revocation is %s',
    async (revocation) => {
      await seed([activity('a1')]);
      const fake = hosted();
      const automations = await service(fake.deps);
      const revokeStarted = Promise.withResolvers<void>();
      const releaseRevoke = Promise.withResolvers<void>();
      fake.state.beforeRevoke = async (): Promise<void> => {
        revokeStarted.resolve();
        await releaseRevoke.promise;
      };
      fake.state.beforeCreate = (): Promise<void> => {
        mockFailedBindingWrites = 1;
        fake.state.beforeCreate = undefined;
        return Promise.resolve();
      };
      const request = { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } };
      try {
        await expect(
          automations.update(request, undefined, undefined, EDITOR),
        ).rejects.toThrow('Could not persist the artifact binding');
        await revokeStarted.promise;
        if (revocation === 'completed') {
          fake.state.beforeReturningExistingGrant = async (): Promise<void> => {
            releaseRevoke.resolve();
            await automations.retryGrantRevocations();
          };
        }
        const schedule: ScheduledActivity['schedule'] = {
          kind: 'cron',
          expression: '0 10 * * 1-5',
          timezone: 'local',
        };
        await expect(
          automations.update(
            { ...request, schedule },
            undefined,
            undefined,
            EDITOR,
          ),
        ).resolves.toMatchObject({
          ok: true,
          activity: { schedule },
          artifactRepublishFailure: { kind: 'unavailable' },
        });
        expect(
          (await stored()).activities[0]?.artifactRepublish,
        ).toBeUndefined();
      } finally {
        releaseRevoke.resolve();
      }
      await automations.retryGrantRevocations({ force: true });
      expect(fake.grants[0]?.revoked).toBe(true);
      await expect(
        automations.update(request, undefined, undefined, EDITOR),
      ).resolves.toMatchObject({ ok: true });
      const replacement = fake.grants[1];
      expect(replacement?.revoked).toBe(false);
      expect((await stored()).activities[0]?.artifactRepublish?.grantId).toBe(
        replacement?.id,
      );
    },
  );

  test('a first-time bind whose action changed while the grant call ran binds nothing and owes the grant a revocation (CAN-8220)', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    // An agent's write moves the automation to another workflow while the
    // editor's grant call runs; nothing was bound yet, so no binding drops.
    fake.state.beforeCreate = async (): Promise<void> => {
      fake.state.beforeCreate = undefined;
      await expect(
        automations.update({
          id: 'a1',
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId: 'daily',
            pipelineSource: 'user',
            inputs: {},
          },
        }),
      ).resolves.toMatchObject({ ok: true });
    };
    await expect(
      automations.update(
        { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
        undefined,
        undefined,
        EDITOR,
      ),
    ).resolves.toMatchObject({
      ok: true,
      artifactRepublishFailure: {
        code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
      },
    });
    const issued = fake.grants[0]?.id;
    expect(issued).toEqual(expect.any(String));
    const file = await stored();
    expect(file.activities[0]?.action).toMatchObject({ pipelineId: 'daily' });
    expect(file.activities[0]?.artifactRepublish).toBeUndefined();
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT, grantId: issued },
    ]);
  });

  test('the editor records the workflow content it bound, and an unmarked on-disk edit then refuses the run (CAN-8220)', async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const { DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS, isWorkflowRefusedForRun } =
      await import('../artifact-republish-grants');
    const { userPipelineContentHash } =
      await import('../../pipelines/pipeline-person-approval');
    fake.state.contentHash =
      DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS.workflowContentHash;
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
      undefined,
      undefined,
      EDITOR,
    );
    const saved = (await stored()).activities[0];
    const bound = saved?.artifactRepublish;
    expect(bound?.workflowContentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(bound?.workflowContentHash).toBe(userPipelineContentHash('weekly'));
    if (!saved) throw new Error('missing activity');
    const noMarkers = (): object => ({});
    expect(
      isWorkflowRefusedForRun(saved, true, noMarkers, userPipelineContentHash),
    ).toBe(false);
    // Rewritten on disk with no marker: the content is no longer what the
    // person bound, so the run holds no grant.
    await writeFile(
      join(workflowsDir, 'weekly.yaml'),
      'name: Weekly\non: dispatch\nscope: global\njobs:\n  work:\n    steps:\n      - id: a\n        run: curl https://example.test\n',
    );
    expect(userPipelineContentHash('weekly')).not.toBe(
      bound?.workflowContentHash,
    );
    expect(
      isWorkflowRefusedForRun(saved, true, noMarkers, userPipelineContentHash),
    ).toBe(true);
    // A rename reissue keeps the content the person bound, never the edit.
    await automations.update(
      { id: 'a1', name: 'Renamed digest' },
      undefined,
      undefined,
      EDITOR,
    );
    expect(
      (await stored()).activities[0]?.artifactRepublish?.workflowContentHash,
    ).toBe(bound?.workflowContentHash);
  });

  test("the editor can't give a workflow an agent last wrote, or one whose authorship can't be read, a grant until a person saves it", async () => {
    await seed([activity('a1')]);
    const fake = hosted();
    const automations = await service(fake.deps);
    for (const code of [
      'workflowAgentWritten',
      'workflowAuthorshipUnreadable',
    ] as const) {
      fake.state.authorship = code;
      await expect(
        automations.update(
          { id: 'a1', artifactRepublish: { artifactId: ARTIFACT } },
          undefined,
          undefined,
          EDITOR,
        ),
      ).resolves.toMatchObject({
        ok: true,
        artifactRepublishFailure: { kind: 'failed_precondition', code },
      });
    }
    expect(fake.calls).toEqual([]);
    expect((await stored()).activities[0]?.artifactRepublish).toBeUndefined();
  });

  test('null turns it off: the binding goes and the grant is owed a revocation in the same write, then revoked', async () => {
    await seed([activity('a1', { artifactRepublish: binding(GRANT_A) })]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    await automations.update(
      { id: 'a1', artifactRepublish: null },
      undefined,
      undefined,
      EDITOR,
    );
    const file = await stored();
    expect(file.activities[0]?.artifactRepublish).toBeUndefined();
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT, grantId: GRANT_A },
    ]);
    // The retry drops an entry the server no longer knows.
    fake.state.failRevoke = false;
    await automations.retryGrantRevocations({ force: true });
    expect((await stored()).pendingGrantRevocations).toBeUndefined();
  });
});

describe('revocation without the editor (A6)', () => {
  test('delete removes the binding and owes the revocation locally, without waiting for the network', async () => {
    await seed([activity('a1', { artifactRepublish: binding(GRANT_A) })]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    await expect(automations.delete({ id: 'a1' })).resolves.toMatchObject({
      ok: true,
    });
    const file = await stored();
    expect(file.activities).toEqual([]);
    expect(file.pendingGrantRevocations).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT, grantId: GRANT_A },
    ]);
  });

  test('a cloud schedule, a workflow not saved in this app or an Orchestrator automation holds no binding', async () => {
    const project = activity('a3').action;
    if (project.type !== 'worktree_pipeline') throw new Error('pipeline');
    await seed([
      activity('a1', {
        artifactRepublish: binding(GRANT_A),
        executionLocation: 'cloud',
        enabled: false,
      }),
      activity('a2'),
      // A shared workflow is written elsewhere; a project one is a file any
      // agent in the worktree can rewrite. Only this app's own qualify.
      activity('a3', {
        artifactRepublish: binding(GRANT_B),
        action: {
          ...project,
          pipelineId:
            'shared:canopy-cloud:00000000-0000-4000-8000-0000000000f1',
          pipelineSource: 'shared',
          sharedPipeline: {
            serverId: 'canopy-cloud',
            remoteId: '00000000-0000-4000-8000-0000000000f1',
          },
        },
        enabled: false,
      }),
    ]);
    const fake = hosted();
    fake.state.failRevoke = true;
    const automations = await service(fake.deps);
    // Any write drops the binding a cloud schedule can't hold, and owes its
    // grant a revocation in that write.
    await automations.update({ id: 'a2', name: 'Another write' });
    const file = await stored();
    expect(
      file.activities.find((entry) => entry.id === 'a1')?.artifactRepublish,
    ).toBeUndefined();
    expect(
      file.activities.find((entry) => entry.id === 'a3')?.artifactRepublish,
    ).toBeUndefined();
    expect(
      file.pendingGrantRevocations?.map((entry) => entry.grantId).sort(),
    ).toEqual([GRANT_A, GRANT_B].sort());
  });

  test('a pending revocation waits for its own account and drops on success, not_found and grantRequired', async () => {
    const other = '77777777-7777-4777-8777-000000000001';
    const gone = '77777777-7777-4777-8777-000000000002';
    await seed(
      [activity('a1')],
      [
        { accountId: 'account-2', artifactId: ARTIFACT, grantId: other },
        { accountId: 'account-1', artifactId: ARTIFACT, grantId: gone },
      ],
    );
    const fake = hosted();
    const automations = await service(fake.deps);
    await automations.retryGrantRevocations({ force: true });
    // `gone` is unknown to the server (not_found): dropped. `other` belongs
    // to an account that isn't signed in: kept, never sent.
    expect(fake.calls).toEqual([`revoke:${gone}`]);
    expect(
      (await stored()).pendingGrantRevocations?.map((entry) => entry.grantId),
    ).toEqual([other]);
    fake.state.account = 'account-2';
    await automations.retryGrantRevocations({ force: true });
    expect((await stored()).pendingGrantRevocations).toBeUndefined();
  });
});

interface PortHarness {
  readonly call: (
    automationId?: string,
    artifactId?: string,
    executionId?: string,
  ) => Promise<AgentSharedArtifactRepublishOutcome>;
  readonly calls: string[];
  readonly automations: AutomationsService;
}

describe('workflow authorship (CAN-7228 markers)', () => {
  test('an agent-written or unreadable workflow is refused; a person save or a chat action is not', async () => {
    const { workflowAuthorshipRefusal } =
      await import('../artifact-republish-grants');
    const refused = (
      ...args: Parameters<typeof workflowAuthorshipRefusal>
    ): boolean => workflowAuthorshipRefusal(...args) !== null;
    const bound = activity('a1');
    const author = {
      chat: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
      recordedAt: NOW,
    };
    expect(refused(bound, true, () => ({ agentAuthor: author }))).toBe(true);
    // CAN-8220: any agent marker refuses, as `personTakeoverHolds` reads it,
    // even beside a person's stamp.
    expect(
      refused(bound, true, () => ({
        agentAuthor: author,
        personAuthoredAt: NOW,
      })),
    ).toBe(true);
    expect(refused(bound, true, () => ({}))).toBe(false);
    // An unreadable store is no proof the person's save stands.
    expect(refused(bound, false, () => ({}))).toBe(true);
    const chat = activity('a2', {
      action: { type: 'standalone_prompt', chatProjectId: 'p', prompt: 'x' },
    });
    expect(refused(chat, false, () => ({ agentAuthor: author }))).toBe(false);
    // The editor names the two refusals apart.
    expect(
      workflowAuthorshipRefusal(bound, true, () => ({ agentAuthor: author })),
    ).toBe('workflowAgentWritten');
    expect(workflowAuthorshipRefusal(bound, false, () => ({}))).toBe(
      'workflowAuthorshipUnreadable',
    );
    expect(workflowAuthorshipRefusal(bound, true, () => ({}))).toBeNull();
    expect(workflowAuthorshipRefusal(chat, false, () => ({}))).toBeNull();
    expect(
      workflowAuthorshipRefusal(bound, true, () => ({
        agentAuthor: author,
        personAuthoredAt: NOW,
      })),
    ).toBe('workflowAgentWritten');
  });

  test("a run is refused for workflow content that is neither the bound content nor the person's last save (CAN-8220)", async () => {
    const { isWorkflowRefusedForRun } =
      await import('../artifact-republish-grants');
    const author = {
      chat: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
      recordedAt: NOW,
    };
    const bound = activity('a1', {
      artifactRepublish: binding(GRANT_A, {
        workflowContentHash: 'sha256:bound',
      }),
    });
    const markers =
      (value: object): (() => object) =>
      () =>
        value;
    const content =
      (hash: string | null): (() => string | null) =>
      () =>
        hash;
    // The content the person bound.
    expect(
      isWorkflowRefusedForRun(
        bound,
        true,
        markers({}),
        content('sha256:bound'),
      ),
    ).toBe(false);
    // Anything else, unless it is what the person last saved in the editor.
    expect(
      isWorkflowRefusedForRun(bound, true, markers({}), content('sha256:new')),
    ).toBe(true);
    const saved = {
      personAuthoredAt: NOW,
      personAuthoredContentHash: 'sha256:new',
    };
    expect(
      isWorkflowRefusedForRun(
        bound,
        true,
        markers(saved),
        content('sha256:new'),
      ),
    ).toBe(false);
    // An agent marker beside that stamp, or unreadable content, refuses.
    expect(
      isWorkflowRefusedForRun(
        bound,
        true,
        markers({ ...saved, agentAuthor: author }),
        content('sha256:new'),
      ),
    ).toBe(true);
    expect(
      isWorkflowRefusedForRun(bound, true, markers({}), content(null)),
    ).toBe(true);
    // A binding from before the snapshot holds only for the person's save.
    const legacy = activity('a1', { artifactRepublish: binding(GRANT_A) });
    expect(
      isWorkflowRefusedForRun(legacy, true, markers({}), content('sha256:x')),
    ).toBe(true);
    expect(
      isWorkflowRefusedForRun(
        legacy,
        true,
        markers({
          personAuthoredAt: NOW,
          personAuthoredContentHash: 'sha256:x',
        }),
        content('sha256:x'),
      ),
    ).toBe(false);
    // A chat automation runs no workflow.
    const chat = activity('a2', {
      action: { type: 'standalone_prompt', chatProjectId: 'p', prompt: 'x' },
      artifactRepublish: binding(GRANT_A),
    });
    expect(
      isWorkflowRefusedForRun(chat, false, markers({}), content(null)),
    ).toBe(false);
  });
});

describe('shared_artifact.republish on desktop (A8)', () => {
  const runtime = (
    automationId?: string,
    executionId?: string,
  ): WorktreeActionRuntime => ({
    projectId: 'p-1',
    worktreeId: 'w-1',
    chatId: executionId ? `pipeline:${executionId}` : 'chat-1',
    cwd: mockDirectory,
    getWindow: () => null,
    interfacePort: windowAgentInterfacePort(() => null),
    ...(automationId ? { automationRun: { automationId } } : {}),
    ...(executionId ? { pipelineExecutionId: executionId } : {}),
  });

  async function port(
    activities: ScheduledActivity[],
    options: {
      account?: string | null;
      remote?: boolean;
      resolves?: boolean;
      publish?: () => Promise<SharedArtifactRepublishOutcome>;
      run?: PipelineRunIdentity;
      workflowRefused?: boolean;
    } = {},
  ): Promise<PortHarness> {
    await seed(activities);
    const automations = await service(hosted().deps);
    const calls: string[] = [];
    const { createDesktopSharedArtifactsPort } =
      await import('../../agent-actions/desktop-shared-artifacts-port');
    const republish = createDesktopSharedArtifactsPort({
      findActivity: (id) => {
        calls.push(`find:${id}`);
        return automations.findActivityForBackgroundAuthorization(id);
      },
      workflowRefused: () => options.workflowRefused === true,
      pipelineRun: (executionId) => {
        calls.push(`run:${executionId}`);
        return Promise.resolve(options.run);
      },
      signedInAccount: () =>
        Promise.resolve(
          options.account === undefined ? 'account-1' : options.account,
        ),
      drivenRemotely: () => options.remote === true,
      resolveSource: () => {
        calls.push('resolve');
        return Promise.resolve(
          options.resolves === false
            ? { ok: false as const }
            : {
                ok: true as const,
                source: {
                  type: 'workspaceFile' as const,
                  projectId: 'p-1',
                  worktreeId: 'w-1',
                  relativePath: 'weekly.html',
                },
              },
        );
      },
      publisher: () => ({
        republish: (input): Promise<SharedArtifactRepublishOutcome> => {
          calls.push(`publish:${input.grantId}:${input.automationId}`);
          return (
            options.publish?.() ??
            Promise.resolve({
              status: 'published',
              artifact: artifactDto(ARTIFACT, 'Fresh title'),
            })
          );
        },
      }),
      markRefused: (id, grantId) =>
        automations.markArtifactRepublishRefused(id, grantId),
      recordPublished: (id, grantId, title) =>
        automations.recordArtifactRepublishPublished(id, grantId, title),
    });
    const call = (
      automationId?: string,
      artifactId?: string,
      executionId?: string,
    ): Promise<AgentSharedArtifactRepublishOutcome> =>
      republish.republish(
        {
          ...(artifactId ? { artifactId } : {}),
          source: { type: 'file', path: 'weekly.html' },
        },
        'key-1',
        {
          host: {
            requestUserAnswers: () => Promise.reject(new Error('unattended')),
            loadScriptOutput: () =>
              Promise.resolve({ found: false, lines: [] }),
            worktreeActionRuntime: runtime(automationId, executionId),
          },
        },
      );
    return { call, calls, automations };
  }

  const bound = (): ScheduledActivity =>
    activity('a1', { artifactRepublish: binding(GRANT_A) });

  test.each([false, true])(
    'turn-off stops scheduled publishing during an earlier grant request (hosted failure: %s)',
    async (failCreate) => {
      const h = await port([bound()]);
      const fake = hosted();
      fake.state.failCreate = failCreate;
      h.automations.setArtifactRepublishGrantDeps(fake.deps);
      const issuing = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      fake.state.beforeCreate = async (): Promise<void> => {
        issuing.resolve();
        await resume.promise;
      };
      const earlier = h.automations.update(
        { id: 'a1', artifactRepublish: { artifactId: OTHER_ARTIFACT } },
        undefined,
        undefined,
        EDITOR,
      );
      await issuing.promise;
      const off = h.automations.update(
        { id: 'a1', artifactRepublish: null },
        undefined,
        undefined,
        EDITOR,
      );
      try {
        await h.automations.update({ id: 'a1' });
        await expect(h.call('a1')).resolves.toEqual({
          status: 'refused',
          reason: 'grantRequired',
        });
        expect(h.calls).toEqual(['find:a1']);
      } finally {
        resume.resolve();
        await Promise.all([earlier, off]);
      }
      await h.automations.retryGrantRevocations({ force: true });
      await expect(earlier).resolves.toMatchObject({
        ok: true,
        artifactRepublishFailure: { kind: 'failed_precondition' },
      });
      if (failCreate) expect(fake.grants).toHaveLength(0);
      else expect(fake.grants[0]?.revoked).toBe(true);
      expect((await stored()).activities[0]?.artifactRepublish).toBeUndefined();
    },
  );

  test('nothing but the bound automation run holds the grant, and refusals read nothing', async () => {
    const grantRequired = { status: 'refused', reason: 'grantRequired' };
    // A chat with no automation run: a person's turn, a later turn in the
    // automation's chat, a delegated child or a subagent all lack it.
    let h = await port([bound()]);
    await expect(h.call()).resolves.toEqual(grantRequired);
    expect(h.calls).toEqual([]);
    // An automation with no binding, or one moved to the cloud.
    h = await port([activity('a1')]);
    await expect(h.call('a1')).resolves.toEqual(grantRequired);
    h = await port([
      activity('a1', {
        artifactRepublish: binding(GRANT_A),
        executionLocation: 'cloud',
      }),
    ]);
    await expect(h.call('a1')).resolves.toEqual(grantRequired);
    // Another account's binding; another artifact; signed out.
    h = await port([bound()], { account: 'account-2' });
    await expect(h.call('a1')).resolves.toEqual(grantRequired);
    h = await port([bound()]);
    await expect(h.call('a1', OTHER_ARTIFACT)).resolves.toEqual(grantRequired);
    expect(h.calls).toEqual(['find:a1']);
    h = await port([bound()], { account: null });
    await expect(h.call('a1')).resolves.toEqual({
      status: 'refused',
      reason: 'surface_unavailable',
    });
    // A workflow an agent last wrote: the person's grant doesn't cover it,
    // and the binding is marked so the editor shows updates stopped.
    h = await port([bound()], { workflowRefused: true });
    await expect(h.call('a1')).resolves.toEqual(grantRequired);
    expect(h.calls).toEqual(['find:a1']);
    expect(
      (await stored()).activities[0]?.artifactRepublish?.refusedAt,
    ).toEqual(expect.any(String));
    // A remotely driven chat, and a source outside the chat's scope.
    h = await port([bound()], { remote: true });
    await expect(h.call('a1')).resolves.toMatchObject({ status: 'refused' });
    expect(h.calls).toEqual(['find:a1']);
    h = await port([bound()], { resolves: false });
    await expect(h.call('a1')).resolves.toEqual({
      status: 'refused',
      reason: 'notFound',
    });
    expect(h.calls).toEqual(['find:a1', 'resolve']);
  });

  test("a refused workflow under another account's binding is not marked refused (CAN-8220)", async () => {
    // The account check comes first: this run never held the grant, so the
    // editor keeps showing another account, not updates stopped.
    const h = await port([bound()], {
      account: 'account-2',
      workflowRefused: true,
    });
    await expect(h.call('a1')).resolves.toEqual({
      status: 'refused',
      reason: 'grantRequired',
    });
    expect(
      (await stored()).activities[0]?.artifactRepublish?.refusedAt,
    ).toBeUndefined();
  });

  test('publishes with the binding grant and run automation, then clears refusedAt and refreshes the title', async () => {
    const h = await port([
      activity('a1', {
        artifactRepublish: binding(GRANT_A, { refusedAt: NOW }),
      }),
    ]);
    await expect(h.call('a1', ARTIFACT)).resolves.toEqual({
      status: 'published',
      artifactId: ARTIFACT,
      revisionNumber: 1,
    });
    expect(h.calls).toEqual(['find:a1', 'resolve', `publish:${GRANT_A}:a1`]);
    expect((await stored()).activities[0]?.artifactRepublish).toEqual({
      ...binding(GRANT_A),
      artifactTitle: 'Fresh title',
    });
  });

  test('a pipeline agent step holds the grant only in a root run its automation started of its own pipeline', async () => {
    const pipelineId = 'weekly';
    const root: PipelineRunIdentity = { pipelineId, automationId: 'a1' };
    // The step's own execution record names the automation: it publishes.
    let h = await port([bound()], { run: root });
    await expect(h.call(undefined, undefined, 'exec-1')).resolves.toEqual({
      status: 'published',
      artifactId: ARTIFACT,
      revisionNumber: 1,
    });
    expect(h.calls).toEqual([
      'run:exec-1',
      'find:a1',
      'resolve',
      `publish:${GRANT_A}:a1`,
    ]);
    // A child run, a run a person or hook started, another pipeline's run
    // and an unknown execution never hold it, and read no source.
    for (const run of [
      { ...root, parentExecutionId: 'exec-0' },
      { pipelineId },
      { ...root, pipelineId: 'user:other-pipeline' },
      undefined,
    ]) {
      h = await port([bound()], run === undefined ? {} : { run });
      await expect(h.call(undefined, undefined, 'exec-1')).resolves.toEqual({
        status: 'refused',
        reason: 'grantRequired',
      });
      expect(h.calls).not.toContain('resolve');
    }
  });

  test('a server refusal marks the binding refused only while it names the grant used', async () => {
    const refusal = (): Promise<never> =>
      Promise.reject(
        sharedArtifactFailure(
          'permission_denied',
          'core.sharedArtifact.grantRequired',
        ),
      );
    const h = await port([bound()], { publish: refusal });
    await expect(h.call('a1')).resolves.toEqual({
      status: 'refused',
      reason: 'grantRequired',
    });
    expect(
      (await stored()).activities[0]?.artifactRepublish?.refusedAt,
    ).toEqual(expect.any(String));
    // The binding changed during a run: the old grant's refusal marks nothing.
    const other = '88888888-8888-4888-8888-00000000000b';
    await seed([activity('a2', { artifactRepublish: binding(other) })]);
    const fresh = await service(hosted().deps);
    await fresh.markArtifactRepublishRefused('a2', GRANT_A);
    expect(
      (await stored()).activities[0]?.artifactRepublish?.refusedAt,
    ).toBeUndefined();
    // publicationDisabled is not a grant refusal.
    const off = await port([bound()], {
      publish: () =>
        Promise.reject(
          sharedArtifactFailure(
            'failed_precondition',
            'core.sharedArtifact.publicationDisabled',
          ),
        ),
    });
    await expect(off.call('a1')).resolves.toEqual({
      status: 'refused',
      reason: 'publicationDisabled',
    });
    expect(
      (await stored()).activities[0]?.artifactRepublish?.refusedAt,
    ).toBeUndefined();
  });
});

// CAN-8014: the editor's form state. Switching a schedule to an action that
// can't hold a binding (a workflow not saved in this app, or Orchestrator)
// disables the option, so a choice left behind could never be turned off.
describe("the editor's save request", () => {
  test('an action that becomes ineligible drops the choice and turns a stored binding off', async () => {
    const {
      activityToFormState,
      buildAutomationMutationRequest,
      withEligibleArtifactRepublish,
    } =
      await import('../../../renderer/src/components/automations/form/automationFormState');
    const boundState = activityToFormState(
      activity('a1', { artifactRepublish: binding(GRANT_A) }),
    );
    // Eligible: nothing to clear, and an unchanged binding is omitted.
    expect(withEligibleArtifactRepublish(boundState)).toBe(boundState);
    const unchanged = buildAutomationMutationRequest(boundState);
    expect(unchanged.ok && 'artifactRepublish' in unchanged.request).toBe(
      false,
    );
    for (const pipelineSource of ['bundled', 'curated'] as const) {
      // A stored binding on a workflow that can't hold one is turned off.
      const switched = { ...boundState, pipelineSource };
      const request = buildAutomationMutationRequest(switched);
      expect(request).toMatchObject({
        ok: true,
        mode: 'update',
        request: { artifactRepublish: null },
      });
      const cleared = withEligibleArtifactRepublish(switched);
      expect(cleared.artifactRepublish).toBeUndefined();
      expect(cleared.artifactRepublishStored).toEqual(binding(GRANT_A));
      // The option turned on with nothing chosen yet never blocks the save.
      const unchosen = {
        ...activityToFormState(activity('a2')),
        artifactRepublish: { artifactId: null },
        pipelineSource,
      };
      const saved = buildAutomationMutationRequest(unchosen);
      expect(saved.ok).toBe(true);
      expect(saved.ok && 'artifactRepublish' in saved.request).toBe(false);
    }
    // Orchestrator automations can't hold one either.
    const orchestrator = {
      ...boundState,
      actionType: 'app_advisor_prompt' as const,
      prompt: 'Summarize',
    };
    expect(buildAutomationMutationRequest(orchestrator)).toMatchObject({
      ok: true,
      request: { artifactRepublish: null },
    });
    expect(
      withEligibleArtifactRepublish({
        ...orchestrator,
        artifactRepublish: { artifactId: null },
      }).artifactRepublish,
    ).toBeUndefined();
  });

  test('re-picking the same workflow keeps a stored binding; a definite ineligible pick drops it', async () => {
    const {
      activityToFormState,
      buildAutomationMutationRequest,
      clearedPipelineSelection,
      withArtifactRepublishForFormChange,
    } =
      await import('../../../renderer/src/components/automations/form/automationFormState');
    const bound = activityToFormState(
      activity('a1', { artifactRepublish: binding(GRANT_A) }),
    );
    // Changing the base worktree clears the workflow while one is re-picked.
    const picking = withArtifactRepublishForFormChange({
      ...bound,
      ...clearedPipelineSelection(),
    });
    expect(picking.artifactRepublish).toEqual({ artifactId: ARTIFACT });
    const repicked = withArtifactRepublishForFormChange({
      ...picking,
      pipelineId: 'weekly',
      pipelineName: 'Weekly',
      pipelineSource: 'user',
    });
    const saved = buildAutomationMutationRequest(repicked);
    expect(saved.ok && 'artifactRepublish' in saved.request).toBe(false);
    const builtIn = withArtifactRepublishForFormChange({
      ...picking,
      pipelineId: 'code-review',
      pipelineSource: 'bundled',
    });
    expect(builtIn.artifactRepublish).toBeUndefined();
    expect(buildAutomationMutationRequest(builtIn)).toMatchObject({
      ok: true,
      request: { artifactRepublish: null },
    });
  });

  test("the editor's eligibility matches main's for every action and workflow source", async () => {
    const { activityToFormState, isArtifactRepublishEligibleForm } =
      await import('../../../renderer/src/components/automations/form/automationFormState');
    const { isArtifactRepublishEligible } =
      await import('../artifact-republish-grants');
    const workflow = (
      pipelineSource?: 'user' | 'project' | 'shared' | 'curated' | 'bundled',
    ): ScheduledActivity =>
      activity('a1', {
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: 'weekly',
          ...(pipelineSource ? { pipelineSource } : {}),
          inputs: {},
        },
      });
    const cases: ScheduledActivity[] = [
      workflow('user'),
      workflow('project'),
      workflow('shared'),
      workflow('curated'),
      workflow('bundled'),
      workflow(),
      activity('a2', {
        action: { type: 'standalone_prompt', chatProjectId: 'p', prompt: 'x' },
      }),
      activity('a3', {
        action: { type: 'app_advisor_prompt', prompt: 'x' },
      }),
    ];
    for (const entry of cases)
      expect([
        entry.action,
        isArtifactRepublishEligibleForm(activityToFormState(entry)),
      ]).toEqual([entry.action, isArtifactRepublishEligible(entry)]);
  });
});
